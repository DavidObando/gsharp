// <copyright file="Compilation.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Compilation

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Threading
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Diagnostics
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Lowering.Iterators
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import Binder = GSharp.Core.CodeAnalysis.Binding.Binder
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import System.Globalization
import System.Runtime.CompilerServices

/// Represents a G# compilation over a fixed set of syntax trees and references.
/// @remarks Concurrency contract (#6273, ADR-0212 §8, ADR-0223 D5): configure compilation options
/// before the first semantic query. After configuration, read-only queries — (cref:GetDiagnostics),
/// (cref:GetDeclarationDiagnostics), (cref:GetBodyDiagnostics), (cref:GetTypeByMetadataName),
/// (cref:GetSemanticModel), (cref:GlobalScope), (cref:BoundProgram), and every read-only query on
/// its (cref:SemanticModel) instances — are safe for concurrent use from multiple threads. Lazy
/// binds run single-flight under the build gate. Concurrent (cref:Emit()) calls on one compilation
/// are not supported.
///
/// Ownership and lifetime (#6275): call (cref:Dispose) when finished with a compilation to release
/// its bound global scope, bound program, diagnostics, and semantic model caches. A caller-supplied
/// (cref:ReferenceResolver) is borrowed by default and stays usable after (cref:Dispose); pass
/// `ownsReferences: true` to transfer resolver disposal to the compilation.
open class Compilation : IDisposable {
    private let semanticModels ConditionalWeakTable[SyntaxTree, SemanticModel] = ConditionalWeakTable[
        SyntaxTree,
        SemanticModel
    ]()
    private let ownsReferences bool
    private var globalScope BoundGlobalScope?
    private var boundProgram BoundProgram?
    private var diagnosticSuppressions DiagnosticSuppressionMap?
    private var preprocessorSymbols ImmutableHashSet[string] = ImmutableHashSet[string].Empty
    private var assemblyName string?
    private var bindingGeneration int64 = 0
    private var debugInformation DebugInformationOptions = DebugInformationOptions()
    // ADR-0212 §8: one gate serialises the lazy builds (single flight) and the repoint that
    // ReplaceSyntaxTree performs on the symbols. Compilations that share symbols share the gate. Waiters take it with their
    // request token; the build itself runs under WorkBudget.CancellationToken only.
    private var buildGate SemaphoreSlim = SemaphoreSlim(1, 1)
    private var bodyCache BoundBodyCache?
    private var incrementalBodyReuse bool
    // Set when ReplaceSyntaxTree re-points this compilation's symbols at a successor's tree.
    // A second re-point would map the wrong declarations, so a retired compilation never reuses.
    private var retired bool
    private var disposed bool
    internal let FailedCalls ConcurrentDictionary[SyntaxNode, BoundErrorExpression] = ConcurrentDictionary[
        SyntaxNode,
        BoundErrorExpression
    ](ReferenceEqualityComparer.Instance)
    // ADR-0212 §7a: each diagnostics query publishes once, under the build gate. A cancelled
    // build publishes nothing.
    private var declarationDiagnostics DiagnosticList?
    private var bodyDiagnostics DiagnosticList?
    private var allDiagnostics DiagnosticList?
    private var interception InterceptionResult?
    private var incrementalReuse IncrementalReuseReport?
    private var symbolOverlay SymbolMemberOverlay?
    private var forkBaseCompilation Compilation?
    private var forkBaseProgram BoundProgram?
    private var reusedBaseProgram BoundProgram?
    private var forkOriginScope BoundGlobalScope?
    private var forkOriginCompilation Compilation?
    private var forkOriginOldTreeByNewTree Dictionary[SyntaxTree, SyntaxTree]?
    private var isForkCompilation bool
    private var isBodyOnlyReuse bool
    private var dirtyMembersOnly bool
    private var isFreshEmitCompilation bool
    // Set when a non-retiring fork shares this compilation's symbol graph; prevents later
    // ReplaceSyntaxTree calls from mutating shared symbols in place (#6269).
    private var sharedWithForks bool
    private var dirtyBodyMembers ImmutableHashSet[FunctionSymbol]?
    private var relocatedBodyDiagnostics ImmutableArray[RelocatedMemberDiagnostics]
    private var boundGlobalScopeOptions BindingOptionsSnapshot?
    private var boundProgramOptions BindingOptionsSnapshot?
    private var reusedGlobalScopeOptions BindingOptionsSnapshot?
    private var reusedBaseProgramOptions BindingOptionsSnapshot?
    private var identifierBodyIndex IdentifierBodyIndex?
    private var importContext CompilationImportContext?

    private sealed class BindingOptionsSnapshot {
        internal init(
            explicitReferences ReferenceResolver?,
            resolvedReferences ReferenceResolver?,
            implicitSystemImport bool,
            nullability NullabilityMode,
            platformNilChecks bool,
            isLibrary bool,
            optimize bool,
            runtimeAsync bool,
            windowsInteropTarget bool,
            enableTrimAnalyzer bool,
            enableAotAnalyzer bool,
            enableSingleFileAnalyzer bool,
            severityOptions DiagnosticSeverityOptions?,
            warnOnMissingDocumentation bool,
            submission SubmissionBindingOptions?,
            recordMemberGroups bool,
            assemblyName string?,
            preprocessorSymbols ImmutableHashSet[string]?,
            pathMap ImmutableArray[KeyValuePair[string, string]]
        ) {
            ExplicitReferences = explicitReferences
            ResolvedReferences = resolvedReferences
            ImplicitSystemImport = implicitSystemImport
            Nullability = nullability
            PlatformNilChecks = platformNilChecks
            IsLibrary = isLibrary
            Optimize = optimize
            RuntimeAsync = runtimeAsync
            WindowsInteropTarget = windowsInteropTarget
            EnableTrimAnalyzer = enableTrimAnalyzer
            EnableAotAnalyzer = enableAotAnalyzer
            EnableSingleFileAnalyzer = enableSingleFileAnalyzer
            SeverityOptions = severityOptions
            WarnOnMissingDocumentation = warnOnMissingDocumentation
            Submission = submission
            RecordMemberGroups = recordMemberGroups
            AssemblyName = assemblyName
            PreprocessorSymbols = preprocessorSymbols
            PathMap = pathMap
        }

        internal prop ExplicitReferences ReferenceResolver? {
            get;
        }
        internal prop ResolvedReferences ReferenceResolver? {
            get;
        }
        internal prop ImplicitSystemImport bool {
            get;
        }
        internal prop Nullability NullabilityMode {
            get;
        }
        internal prop PlatformNilChecks bool {
            get;
        }
        internal prop IsLibrary bool {
            get;
        }
        internal prop Optimize bool {
            get;
        }
        internal prop RuntimeAsync bool {
            get;
        }
        internal prop WindowsInteropTarget bool {
            get;
        }
        internal prop EnableTrimAnalyzer bool {
            get;
        }
        internal prop EnableAotAnalyzer bool {
            get;
        }
        internal prop EnableSingleFileAnalyzer bool {
            get;
        }
        internal prop SeverityOptions DiagnosticSeverityOptions? {
            get;
        }
        internal prop WarnOnMissingDocumentation bool {
            get;
        }
        internal prop Submission SubmissionBindingOptions? {
            get;
        }
        internal prop RecordMemberGroups bool {
            get;
        }
        internal prop AssemblyName string? {
            get;
        }
        internal prop PreprocessorSymbols ImmutableHashSet[string]? {
            get;
        }
        internal prop PathMap ImmutableArray[KeyValuePair[string, string]] {
            get;
        }

        internal func Matches(target Compilation) bool {
            let sameRefs = if ExplicitReferences == nil && target.References == nil {
                true
            } else {
                let leftRef = ExplicitReferences ?? ResolvedReferences
                let rightRef = target.References ?? target.PublishedGlobalScope?.References
                object.ReferenceEquals(leftRef, rightRef)
            }
            return sameRefs &&
                ImplicitSystemImport == target.ImplicitSystemImport &&
                Nullability == target.Nullability &&
                PlatformNilChecks == target.PlatformNilChecks &&
                IsLibrary == target.IsLibrary &&
                Optimize == target.Optimize &&
                RuntimeAsync == target.RuntimeAsync &&
                WindowsInteropTarget == target.WindowsInteropTarget &&
                EnableTrimAnalyzer == target.EnableTrimAnalyzer &&
                EnableAotAnalyzer == target.EnableAotAnalyzer &&
                EnableSingleFileAnalyzer == target.EnableSingleFileAnalyzer &&
                object.ReferenceEquals(SeverityOptions, target.SeverityOptions) &&
                WarnOnMissingDocumentation == target.WarnOnMissingDocumentation &&
                object.ReferenceEquals(Submission, target.Submission) &&
                RecordMemberGroups == target.RecordMemberGroups &&
                string.Equals(AssemblyName, target.assemblyName, StringComparison.Ordinal) &&
                target.SamePreprocessorSymbols(PreprocessorSymbols, target.PreprocessorSymbols) &&
                PathMap.SequenceEqual(target.debugInformation.PathMap)
        }
    }

    internal prop CurrentSymbolOverlay SymbolMemberOverlay? -> Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)

    /// Initializes a new instance of the (cref:Compilation) class.
    /// @param syntaxTrees The syntax trees.
    convenience init(syntaxTrees ...SyntaxTree) {
        init(nil, ownsReferences: false, syntaxTrees)
    }

    /// Initializes a new instance of the (cref:Compilation) class with
    /// a borrowed (cref:ReferenceResolver).
    /// @remarks The caller retains ownership of [`references`](paramref): calling (cref:Dispose)
    /// releases this compilation's caches and leaves [`references`](paramref) open so other
    /// compilations can share it (#6275).
    /// @param references The reference resolver to use for imported CLR type lookups.
    /// @param syntaxTrees The syntax trees.
    convenience init(references ReferenceResolver?, syntaxTrees ...SyntaxTree) {
        init(references, ownsReferences: false, syntaxTrees)
    }

    /// Initializes a new instance of the (cref:Compilation) class with an explicit
    /// (cref:ReferenceResolver) and ownership choice (#6275).
    /// @remarks When [`ownsReferences`](paramref) is `true`, calling (cref:Dispose) on this
    /// compilation also disposes [`references`](paramref). Successor compilations created from
    /// this compilation borrow [`references`](paramref) and never dispose it.
    /// @param references The reference resolver to use for imported CLR type lookups.
    /// @param ownsReferences `true` to dispose [`references`](paramref) when this compilation is disposed;
    /// `false` when the caller owns and shares [`references`](paramref).
    /// @param syntaxTrees The syntax trees.
    init(references ReferenceResolver?, ownsReferences bool, syntaxTrees ...SyntaxTree) {
        SyntaxTrees = syntaxTrees.ToImmutableArray()
        References = references
        this.ownsReferences = ownsReferences
        ImplicitSystemImport = true
        EmbeddedResources = ImmutableArray[(Name string, Data[]uint8, IsPublic bool)].Empty
        debugInformation = CloneDebugInformation(nil)
    }

    /// Releases compilation-owned caches, bound trees, diagnostics, and semantic models (#6275).
    /// @remarks Safe to call more than once. Disposes (cref:References) only when this
    /// compilation was created with `ownsReferences: true`; a borrowed shared resolver stays
    /// usable for other compilations. Do not call while another thread queries this compilation.
    func Dispose() {
        var shouldDisposeReferences = false
        buildGate.Wait()
        try {
            if Volatile.Read(&disposed) {
                return
            }
            Volatile.Write(&disposed, true)
            Volatile.Write(&this.bindingGeneration, this.bindingGeneration + 1)
            Volatile.Write[BoundGlobalScope?](&this.globalScope, nil)
            Volatile.Write[BoundProgram?](&this.boundProgram, nil)
            ReusedGlobalScope = nil
            DirtyBodyTrees = nil
            dirtyBodyMembers = nil
            Volatile.Write[SymbolMemberOverlay?](&this.symbolOverlay, nil)
            Volatile.Write[BoundProgram?](&this.forkBaseProgram, nil)
            Volatile.Write[BoundProgram?](&this.reusedBaseProgram, nil)
            Volatile.Write[Compilation?](&this.forkBaseCompilation, nil)
            Volatile.Write[BoundGlobalScope?](&this.forkOriginScope, nil)
            Volatile.Write[Compilation?](&this.forkOriginCompilation, nil)
            forkOriginOldTreeByNewTree = nil
            Volatile.Write[IdentifierBodyIndex?](&this.identifierBodyIndex, nil)
            Volatile.Write[CompilationImportContext?](&this.importContext, nil)
            isForkCompilation = false
            isBodyOnlyReuse = false
            dirtyMembersOnly = false
            relocatedBodyDiagnostics = default(ImmutableArray[RelocatedMemberDiagnostics])
            Volatile.Write[BindingOptionsSnapshot?](&this.boundGlobalScopeOptions, nil)
            Volatile.Write[BindingOptionsSnapshot?](&this.boundProgramOptions, nil)
            Volatile.Write[BindingOptionsSnapshot?](&this.reusedGlobalScopeOptions, nil)
            Volatile.Write[BindingOptionsSnapshot?](&this.reusedBaseProgramOptions, nil)
            Volatile.Write[DiagnosticSuppressionMap?](&this.diagnosticSuppressions, nil)
            Volatile.Write[DiagnosticList?](&this.declarationDiagnostics, nil)
            Volatile.Write[DiagnosticList?](&this.bodyDiagnostics, nil)
            Volatile.Write[DiagnosticList?](&this.allDiagnostics, nil)
            Volatile.Write[InterceptionResult?](&this.interception, nil)
            Interlocked.Exchange(&conditionalCompilation, nil)
            FailedCalls.Clear()
            semanticModels.Clear()
            bodyCache = nil
            shouldDisposeReferences = ownsReferences
        } finally {
            buildGate.Release()
        }
        if shouldDisposeReferences {
            References?.Dispose()
        }
    }

    internal func ThrowIfDisposed() {
        if Volatile.Read(&disposed) {
            throw ObjectDisposedException("Compilation")
        }
    }

    /// Creates a (cref:CompilationWithAnalyzers) that runs [`analyzers`](paramref) against this
    /// compilation with optional driver and build-equivalent severity settings (issue #6277).
    /// @param analyzers The analyzers to run.
    /// @param options Optional driver and severity options; `null` uses defaults.
    /// @returns A (cref:CompilationWithAnalyzers) bound to this compilation.
    func WithAnalyzers(
        analyzers ImmutableArray[GSharpDiagnosticAnalyzer],
        options CompilationWithAnalyzersOptions? = nil
    ) CompilationWithAnalyzers {
        ThrowIfDisposed()
        return CompilationWithAnalyzers(this, analyzers, options)
    }

    /// Gets the syntax trees.
    prop SyntaxTrees ImmutableArray[SyntaxTree] {
        get;
    }

    /// Gets the reference resolver used to look up imported CLR types.
    prop References ReferenceResolver? {
        get;
    }

    /// Gets or creates the compilation-scoped import context for consumer-dependent handle-backed
    /// constructions, or `null` when the resolver carries no (cref:ReferenceImageSet) (ADR-0209 section 11).
    internal func GetImportContext() CompilationImportContext? {
        ThrowIfDisposed()
        let existing = Volatile.Read[CompilationImportContext?](&this.importContext)
        if existing != nil {
            return existing
        }
        let set = References?.ImageSet
        if set == nil {
            return nil
        }
        let created = CompilationImportContext(set, EffectiveConsumerAssemblyName)
        return Interlocked.CompareExchange(&this.importContext, created, nil) ?? created
    }

    /// Gets or sets the managed resources embedded in the runtime assembly.
    prop EmbeddedResources ImmutableArray[(Name string, Data[]uint8, IsPublic bool)]

    /// Gets or sets a value indicating whether an implicit `import System`
    /// should be seeded before user imports are processed. Defaults to
    /// `true`.
    prop ImplicitSystemImport bool

    /// Gets or sets the nullability mode of this compilation (ADR-0186,
    /// `--nullability=<mode>`). Defaults to
    /// (cref:NullabilityMode.PlatformTypes): an oblivious imported reference
    /// position is the platform type `T!`, and source declarations are
    /// nullability-enabled by default. (cref:NullabilityMode.Oblivious)
    /// additionally makes unadorned source reference declarations `T!`.
    /// @remarks The default is read from `NullabilityOptions.DefaultMode`, which
    /// the `GSHARP_NULLABILITY` environment variable can set to
    /// (cref:NullabilityMode.Oblivious). An embedder that sets this
    /// property always wins over it.
    private var _nullability NullabilityMode = NullabilityOptions.DefaultMode

    prop Nullability NullabilityMode {
        get {
            return _nullability
        }
        set {
            _nullability = value
        }
    }

    /// Gets or sets a value indicating whether ADR-0186 §4's runtime nil check
    /// is inserted wherever a platform value `T!` is coerced into a
    /// non-null reference destination. Defaults to `true`.
    /// @remarks Only observable under (cref:NullabilityMode.PlatformTypes) —
    /// nothing constructs a `PlatformTypeSymbol` otherwise, so no such
    /// coercion exists to check. Turning it off
    /// (`--platform-nil-checks=off`) is a measurement and escape-hatch
    /// switch and is <b>strictly weaker than either the old or the new
    /// model</b>, not a supported mode: today many of the silenced sites are
    /// compile errors, and with checks off they are neither an error nor a
    /// check.
    private var _platformNilChecks bool = true

    prop PlatformNilChecks bool {
        get {
            return _platformNilChecks
        }
        set {
            _platformNilChecks = value
        }
    }

    /// Gets or sets a value indicating whether this compilation produces a
    /// library (a `.dll` with no entry point) as opposed to an
    /// executable. When `true`, top-level statements are an
    /// error (ADR-0066 deferred decision D4 — mirrors C#'s CS8805), since
    /// the synthesized `<Main>$` would never run from a library
    /// assembly. Defaults to `false`.
    private var _isLibrary bool = false

    prop IsLibrary bool {
        get {
            return _isLibrary
        }
        set {
            _isLibrary = value
        }
    }

    /// Gets or sets a value indicating whether emitted runtime assemblies
    /// allow JIT optimization. Defaults to `true`.
    private var _optimize bool = true

    prop Optimize bool {
        get {
            return _optimize
        }
        set {
            _optimize = value
        }
    }

    /// Gets or sets whether eligible async methods emit .NET 11 Runtime Async IL (ADR-0232, #6340).
    /// Defaults to `false`.
    private var _runtimeAsync bool = false

    /// Gets or sets whether the artifact has a Windows-only interop contract.
    prop WindowsInteropTarget bool

    prop RuntimeAsync bool {
        get {
            return _runtimeAsync
        }
        set {
            _runtimeAsync = value
        }
    }

    /// Gets or sets whether build-time trimming use-site diagnostics are enabled.
    prop EnableTrimAnalyzer bool

    /// Gets or sets whether build-time AOT use-site diagnostics are enabled.
    prop EnableAotAnalyzer bool

    /// Gets or sets whether build-time single-file use-site diagnostics are enabled.
    prop EnableSingleFileAnalyzer bool

    /// Gets or sets the diagnostic severity policy used before emit.
    prop SeverityOptions DiagnosticSeverityOptions?

    /// Gets or sets the base symbols for scoped queries, inclusion, and conditional call-site elision (ADRs 0230 and 0231).
    /// A call to a function marked
    /// `[Conditional("SYMBOL")]` is elided when *none* of the named
    /// symbols is in this set; if any named symbol is present, the call is
    /// emitted normally. Defaults to (cref:ImmutableHashSet{T}.Empty)
    /// — equivalent to "no preprocessor symbols defined" — so
    /// conditional methods are elided by default unless the embedder opts
    /// in. Setting `null` is normalised to the empty set.
    @AllowNull
    prop PreprocessorSymbols ImmutableHashSet[string]? {
        get -> preprocessorSymbols
        set {
            let normalized = (value ?? ImmutableHashSet[string].Empty).WithComparer(StringComparer.Ordinal)
            buildGate.Wait()
            try {
                if preprocessorSymbols != nil && preprocessorSymbols.SetEquals(normalized) {
                    return
                }
                preprocessorSymbols = normalized
                Interlocked.Exchange(&conditionalCompilation, ConditionalCompilationMap(normalized))
                ResetConsumerBindingState_Locked()
            } finally {
                buildGate.Release()
            }
        }
    }

    private var conditionalCompilation ConditionalCompilationMap?

    internal prop ConditionalCompilation ConditionalCompilationMap {
        get {
            let current = Volatile.Read(&conditionalCompilation)
            if current != nil {
                return current
            }
            let created = ConditionalCompilationMap(Volatile.Read(&preprocessorSymbols))
            return Interlocked.CompareExchange(&conditionalCompilation, created, nil) ?? created
        }
    }

    /// Tests whether syntax participates in this compilation's semantic model.
    /// @param syntax The original, unmodified syntax node.
    /// @returns False for syntax excluded by a conditional-inclusion annotation.
    func IsActive(syntax SyntaxNode) bool -> ConditionalCompilation.IsActive(syntax)

    /// Gets or sets the PDB-related emit options. Defaults to a fresh
    /// (cref:DebugInformationOptions) instance with
    /// (cref:DebugInformationOptions.Format) set to
    /// (cref:DebugInformationFormat.None), so callers that do not
    /// opt in produce bit-for-bit identical PE output. Setting
    /// `null` is normalised to a fresh default instance.
    @AllowNull
    prop DebugInformation DebugInformationOptions? {
        get -> debugInformation
        set -> debugInformation = value ?? DebugInformationOptions()
    }

    /// Gets or sets a value indicating whether public source symbols missing
    /// documentation comments should produce GS0228 diagnostics during emit.
    /// Defaults to `false`.
    prop WarnOnMissingDocumentation bool

    /// Gets or sets the optional (cref:ILogger) instance used for
    /// host-level diagnostic logging. Defaults to (cref:NullLogger)
    /// so there is zero overhead when the host does not configure one.
    private var _logger ILogger = NullLogger.Instance

    prop Logger ILogger {
        get {
            return _logger
        }
        set {
            _logger = value
        }
    }

    /// Gets or sets a value indicating whether this compilation chain keeps a body cache so that
    /// successors built by (cref:ReplaceSyntaxTree) reuse unchanged member bodies (ADR-0105,
    /// ADR-0212). Defaults to `false`, which is the batch path: no cache, no reuse. Set it before
    /// the first query, like every other option. A successor copies the flag and shares the cache of
    /// its predecessor; (cref:WithReplacedSyntaxTree) never does.
    prop IncrementalBodyReuse bool {
        get -> incrementalBodyReuse
        set {
            incrementalBodyReuse = value
            bodyCache = if value { bodyCache ?? BoundBodyCache() } else { default(BoundBodyCache?) }
        }
    }

    /// Gets the body cache of this compilation chain, or `null` when (cref:IncrementalBodyReuse) is off.
    /// Internal for tests (ADR-0212 §9).
    internal prop BodyCache BoundBodyCache? -> bodyCache

    /// Gets or sets the shared budget for independent parse, binding, and emit work. Defaults to sequential execution.
    private var workBudget CompilationWorkBudget = CompilationWorkBudget()

    prop WorkBudget CompilationWorkBudget {
        get -> workBudget
        set -> workBudget = value
    }

    /// Gets or sets a pre-bound (cref:BoundGlobalScope) to reuse instead of re-binding from the
    /// syntax trees (ADR-0105 Phase 2). Only (cref:ReplaceSyntaxTree) sets it, after it has
    /// re-pointed the edited file's symbols at the new syntax. Internal for tests (ADR-0212 §9).
    internal prop ReusedGlobalScope BoundGlobalScope?

    /// Gets or sets the set of syntax trees whose member bodies must be re-bound from source rather
    /// than served from the body cache (ADR-0105 Phase 2). For a body-only edit this is the single
    /// re-parsed file: its unchanged-but-shifted members would otherwise cache-hit and return bodies
    /// bound at stale spans. Defaults to `null` (no forced re-bind). Internal for tests (ADR-0212 §9).
    internal prop DirtyBodyTrees ImmutableHashSet[SyntaxTree]?

    /// Runs inside the body bind while the build gate is held. Tests use it to hold a build open.
    internal prop BodyBindProbe Action?

    /// Gets or sets the assembly-identity override (e.g. from MSBuild's
    /// `AssemblyName` or the SDK). Binding-time internal-visibility checks
    /// ((cref:Symbols.ImportedAssemblySemantics.GrantsInternalAccessTo)) read
    /// this per-compilation name without mutating the shared
    /// (cref:ReferenceResolver). Callers that know the target assembly name up
    /// front (the gsc CLI, the language server) should set this before touching
    /// (cref:GlobalScope) or (cref:Diagnostics).
    prop AssemblyName string? {
        get -> assemblyName
        set {
            if string.Equals(assemblyName, value, StringComparison.Ordinal) {
                return
            }
            buildGate.Wait()
            try {
                assemblyName = value
                ResetConsumerBindingState_Locked()
            } finally {
                buildGate.Release()
            }
        }
    }

    internal prop EffectiveConsumerAssemblyName string? -> assemblyName ?? References?.CurrentAssemblyName

    internal prop BindingGeneration int64 -> Volatile.Read(&this.bindingGeneration)

    private func ResetConsumerBindingState_Locked() {
        Volatile.Write(&this.bindingGeneration, this.bindingGeneration + 1)
        globalScope = nil
        boundProgram = nil
        ReusedGlobalScope = nil
        DirtyBodyTrees = nil
        dirtyBodyMembers = nil
        Volatile.Write[SymbolMemberOverlay?](&this.symbolOverlay, nil)
        Volatile.Write[BoundProgram?](&this.forkBaseProgram, nil)
        Volatile.Write[BoundProgram?](&this.reusedBaseProgram, nil)
        Volatile.Write[Compilation?](&this.forkBaseCompilation, nil)
        Volatile.Write[BoundGlobalScope?](&this.forkOriginScope, nil)
        Volatile.Write[Compilation?](&this.forkOriginCompilation, nil)
        forkOriginOldTreeByNewTree = nil
        Volatile.Write[IdentifierBodyIndex?](&this.identifierBodyIndex, nil)
        isForkCompilation = false
        isBodyOnlyReuse = false
        dirtyMembersOnly = false
        relocatedBodyDiagnostics = default(ImmutableArray[RelocatedMemberDiagnostics])
        Volatile.Write[BindingOptionsSnapshot?](&this.boundGlobalScopeOptions, nil)
        Volatile.Write[BindingOptionsSnapshot?](&this.boundProgramOptions, nil)
        Volatile.Write[BindingOptionsSnapshot?](&this.reusedGlobalScopeOptions, nil)
        Volatile.Write[BindingOptionsSnapshot?](&this.reusedBaseProgramOptions, nil)
        Volatile.Write[DiagnosticSuppressionMap?](&this.diagnosticSuppressions, nil)
        declarationDiagnostics = nil
        bodyDiagnostics = nil
        allDiagnostics = nil
        interception = nil
        FailedCalls.Clear()
        semanticModels.Clear()
        bodyCache = if incrementalBodyReuse { BoundBodyCache() } else { default(BoundBodyCache?) }
    }

    /// Gets or sets the interactive submission options (ADR-0156 Phase 2).
    /// When set, the compilation binds as one REPL submission: prior
    /// submissions' functions, globals, and types resolve as metadata-backed
    /// imports over their emitted assemblies, syntax trees without a
    /// `package` declaration fall into the submission's own package,
    /// session imports are replayed, and the trailing expression value is
    /// captured into the synthesized
    /// (cref:SubmissionImports.ResultFieldName) global for the cell
    /// echo. Defaults to `null` (ordinary compilation).
    prop Submission SubmissionBindingOptions?

    /// Gets the ADR-0175 `@SuppressDiagnostic` scopes declared in this
    /// compilation's syntax trees, built once. The analyzer driver filters
    /// analyzer diagnostics through it, and
    /// (cref:ApplySourceSuppressions) filters the compiler's own.
    prop DiagnosticSuppressions DiagnosticSuppressionMap {
        get {
            ThrowIfDisposed()
            let existing = Volatile.Read(&diagnosticSuppressions)
            if existing != nil {
                return existing
            }
            let created = DiagnosticSuppressionMap.Build(SyntaxTrees)
            return Interlocked.CompareExchange(&diagnosticSuppressions, created, nil) ?? created
        }
    }

    /// Gets the global scope.
    /// @remarks The first read binds the declarations; concurrent first readers wait for that one
    /// bind instead of binding again (ADR-0212 §8).
    prop GlobalScope BoundGlobalScope -> GetGlobalScope(default(CancellationToken))

    /// Gets the fully-bound program — all function/method bodies and top-level
    /// statements, plus any diagnostics surfaced during binding.
    /// @remarks Like (cref:GlobalScope) this is lazily computed and cached on
    /// the compilation. (cref:BoundProgram) is a pure function of
    /// (cref:GlobalScope) and (cref:References); because both
    /// are immutable on a given (cref:Compilation) instance, the cache
    /// invalidates naturally whenever a new (cref:Compilation) is
    /// constructed (e.g. when the language server replaces its cached
    /// compilation after a file edit). Hot paths such as the language server's
    /// per-keystroke diagnostics, hover, definition, and semantic-token
    /// requests should reuse this cached instance rather than re-invoking
    /// (cref:Binder.BindProgram(BoundGlobalScope, Symbols.ReferenceResolver)), which can take hundreds of
    /// milliseconds on projects with large reference graphs.
    prop BoundProgram BoundProgram -> GetBoundProgram(default(CancellationToken))

    /// Returns the global scope, binding it first when no caller has.
    /// @param cancellationToken Cancels this caller's wait for a build in flight. It never cancels the build,
    /// which runs under (cref:WorkBudget)'s token (ADR-0212 §8).
    internal func GetGlobalScope(cancellationToken CancellationToken) BoundGlobalScope {
        ThrowIfDisposed()
        let published = Volatile.Read[BoundGlobalScope?](&this.globalScope)
        if published != nil && HasCurrentPathMap() {
            return published
        }
        buildGate.Wait(cancellationToken)
        try {
            return BuildGlobalScope_Locked()
        } finally {
            buildGate.Release()
        }
    }

    /// Gets or sets whether the body bind records the candidates of each call, for
    /// (cref:SemanticModel.GetMemberGroup) (ADR-0212 slice S4). Set it before the compilation binds; changing it afterwards throws, because bound bodies are reused. Only a
    /// compilation made for the semantic model or the language server sets it; `gsc` leaves it off so
    /// that recording costs a compile nothing.
    prop RecordMemberGroups bool {
        get {
            return recordMemberGroups
        }
        set {
            // Bodies and scopes bound without recording would stay without groups, and successors reuse them.
            if value != recordMemberGroups && (globalScope != nil || boundProgram != nil) {
                throw InvalidOperationException("RecordMemberGroups must be set before the compilation binds.")
            }
            recordMemberGroups = value
        }
    }

    private var recordMemberGroups bool

    /// Gets the incremental reuse report when this compilation was created by
    /// (cref:Fork(SyntaxTree, SyntaxTree)),
    /// (cref:Fork(ImmutableArray{SyntaxTree}, ImmutableArray{SyntaxTree})), or
    /// (cref:ReplaceSyntaxTree), or `null` for a root compilation (#6269, #6270).
    prop IncrementalReuse IncrementalReuseReport? -> Volatile.Read[IncrementalReuseReport?](&this.incrementalReuse)

    /// Enters this compilation's non-mutating symbol overlay scope for the current logical call (#6269).
    internal func EnterSymbolOverlay() SymbolMemberOverlayContext.Scope -> SymbolMemberOverlayContext.Enter(
        Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)
    )

    /// Returns a compilation-bound symbol view for public queries so returned symbols keep the fork's
    /// overlaid declaration and member lists after the query exits (#6269, #6270).
    internal func MaterializeSymbolForCaller(symbol Symbol?) Symbol? {
        if symbol == nil {
            return nil
        }
        let overlay = Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)
        return if overlay != nil { overlay.MaterializeSymbol(symbol) } else { symbol }
    }

    internal func MaterializeTypeForCaller(type TypeSymbol?) TypeSymbol? {
        if type == nil {
            return nil
        }
        let overlay = Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)
        return if overlay != nil { overlay.MaterializeType(type) } else { type }
    }

    internal func MaterializeBoundNodeForCaller(node BoundNode?) BoundNode? {
        if node == nil {
            return nil
        }
        let overlay = Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)
        return if overlay != nil { overlay.MaterializeBoundNode(node) } else { node }
    }

    internal func MaterializeSymbolsForCaller(symbols ImmutableArray[Symbol]) ImmutableArray[Symbol] {
        let overlay = Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)
        return if overlay != nil { overlay.MaterializeSymbols(symbols) } else { symbols }
    }

    internal func UnwrapTypeForLookup(type TypeSymbol) TypeSymbol {
        let overlay = Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay)
        return if overlay != nil { overlay.UnwrapType(type) } else { type }
    }

    /// Lazily builds and caches the immutable identifier-to-body index used by member-level reuse (#6270).
    internal func GetOrBuildIdentifierBodyIndex(declarations BoundGlobalScope) IdentifierBodyIndex {
        let existing = Volatile.Read[IdentifierBodyIndex?](&this.identifierBodyIndex)
        if existing != nil {
            return existing
        }
        using let overlayScope = EnterSymbolOverlay()
        let built = IdentifierBodyIndex.Build(SyntaxTrees, declarations)
        return Interlocked.CompareExchange(&this.identifierBodyIndex, built, nil) ?? built
    }

    internal func TryGetBoundProgramForFork(cancellationToken CancellationToken) BoundProgram? {
        let published = Volatile.Read[BoundProgram?](&this.boundProgram)
        if published != nil {
            return published
        }
        if Volatile.Read(&disposed) || retired || WorkBudget.CancellationToken.IsCancellationRequested {
            return nil
        }
        using let suspendOverlay = SymbolMemberOverlayContext.Enter(nil)
        try {
            return GetBoundProgram(cancellationToken)
        } catch (ObjectDisposedException) {
            return nil
        } catch (OperationCanceledException) {
            return nil
        }
    }

    /// Returns the bound program, binding it first when no caller has.
    /// @param cancellationToken Cancels this caller's wait for a build in flight, never the build itself.
    internal func GetBoundProgram(cancellationToken CancellationToken) BoundProgram {
        while true {
            ThrowIfDisposed()
            let published = Volatile.Read[BoundProgram?](&this.boundProgram)
            if published != nil && HasCurrentPathMap() {
                return published
            }
            let generation = Volatile.Read(&this.bindingGeneration)
            // The declaration bind takes the gate itself, so it must finish before this thread holds it.
            let declarations = GetGlobalScope(cancellationToken)
            let forkBase = Volatile.Read[BoundProgram?](&this.forkBaseProgram)
            let reusedBase = Volatile.Read[BoundProgram?](&this.reusedBaseProgram)
            var baseProgram BoundProgram? = forkBase ??
                (
                    if reusedBase != nil &&
                        Volatile.Read[BindingOptionsSnapshot?](&this.reusedBaseProgramOptions) is {} reusedProgOpts &&
                        reusedProgOpts.Matches(this) {
                        reusedBase
                    } else {
                        default(BoundProgram?)
                    }
                )
            if isForkCompilation && Volatile.Read[Compilation?](&this.forkBaseCompilation) is {} baseComp {
                if baseProgram != nil {
                    if !baseComp.MatchesBoundProgramOptions(this) {
                        baseProgram = nil
                    }
                } else if baseComp.CanReuseBoundStateFor(this) {
                    let candidateProgram = baseComp.TryGetBoundProgramForFork(cancellationToken)
                    if candidateProgram != nil && baseComp.MatchesBoundProgramOptions(this) {
                        baseProgram = candidateProgram
                    }
                }
            }
            buildGate.Wait(cancellationToken)
            try {
                if Volatile.Read(&this.bindingGeneration) != generation {
                    continue
                }
                if boundProgram != nil {
                    return boundProgram!!
                }
                using let measurement = CompilationMeasurements.BeginPhase("bodies")
                using let overlayScope = EnterSymbolOverlay()
                // ADR-0186: body binding reads imported member signatures too.
                using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
                using let interopTarget = InteropTarget.Enter(WindowsInteropTarget)
                using let recordingScope = CallCandidateRecorder.Enter(RecordMemberGroups, FailedCalls)
                using let pathMapScope = CallerInfo.PathMapScope(debugInformation.PathMap)
                using let prefixScope = PrefixBindingContext.Enter(FindPrefixCut())
                ThrowIfCannotBuild_Locked()
                BodyBindProbe?.Invoke()
                let reuseCounter = if Volatile.Read[IncrementalReuseReport?](&this.incrementalReuse) != nil {
                    ForkBodyReuseCounter()
                } else {
                    default(ForkBodyReuseCounter?)
                }
                let bp = Binder.BindProgram(
                    declarations,
                    References,
                    BodyBindingOptions(
                        BodyCache,
                        DirtyBodyTrees,
                        baseProgram,
                        dirtyBodyMembers,
                        isForkCompilation,
                        reuseCounter,
                        IsBodyOnlyDelta: isBodyOnlyReuse,
                        DirtyMembersOnly: dirtyMembersOnly,
                        RelocatedBodyDiagnostics: relocatedBodyDiagnostics,
                        EnableTrimAnalyzer: EnableTrimAnalyzer,
                        EnableAotAnalyzer: EnableAotAnalyzer,
                        EnableSingleFileAnalyzer: EnableSingleFileAnalyzer,
                        SeverityOptions: SeverityOptions,
                        DiagnosticSuppressions: DiagnosticSuppressions,
                        AssemblyAttributes: declarations.AssemblyAttributes,
                        ModuleAttributes: declarations.ModuleAttributes
                    ),
                    WorkBudget
                )
                CompilationMeasurements.Count("input.methods", bp.Functions.Count)
                // A cancelled build publishes nothing: the compilation is dead (ADR-0212 §8).
                WorkBudget.CancellationToken.ThrowIfCancellationRequested()
                if reuseCounter != nil && Volatile.Read[IncrementalReuseReport?](&this.incrementalReuse) is {} report {
                    Volatile.Write[IncrementalReuseReport?](
                        &this.incrementalReuse,
                        report.WithBodyCounts(reuseCounter.ReusedCount, reuseCounter.ReboundCount)
                    )
                }
                // #6177: the body bind reports these; a diagnostic of the declarations keeps its phase.
                Diagnostic.StampPhase(bp.Diagnostics, DiagnosticPhase.Body)
                Volatile.Write[BindingOptionsSnapshot?](
                    &this.boundProgramOptions,
                    CaptureCurrentBindingOptions(declarations.References)
                )
                Volatile.Write[BoundProgram?](&this.boundProgram, bp)
                Volatile.Write[BoundProgram?](&this.forkBaseProgram, nil)
                Volatile.Write[BoundProgram?](&this.reusedBaseProgram, nil)
                Volatile.Write[Compilation?](&this.forkBaseCompilation, nil)
                return bp
            } finally {
                buildGate.Release()
            }
        }
    }

    private func HasCurrentPathMap() bool {
        let options = Volatile.Read[BindingOptionsSnapshot?](&this.boundGlobalScopeOptions)
        return options != nil && options.PathMap.SequenceEqual(debugInformation.PathMap)
    }

    // Must run while the build gate is held.
    private func BuildGlobalScope_Locked() BoundGlobalScope {
        if globalScope != nil {
            if HasCurrentPathMap() {
                return globalScope!!
            }
            // CallerFilePath constants can occur in declarations as well as method bodies.
            ResetConsumerBindingState_Locked()
        }
        ThrowIfCannotBuild_Locked()
        let forkBaseForReuse = Volatile.Read[Compilation?](&this.forkBaseCompilation)
        let pendingScopeOpts = Volatile.Read[BindingOptionsSnapshot?](&this.reusedGlobalScopeOptions)
        let forkBaseOptionsValid = (forkBaseForReuse == nil || forkBaseForReuse.CanReuseBoundStateFor(this)) &&
            (pendingScopeOpts == nil || pendingScopeOpts.Matches(this))
        let reused = if forkBaseOptionsValid &&
            ReusedGlobalScope is {} candidate &&
            !candidate.HasNativeProtocols &&
            (
                !candidate.HasExplicitConsumerAssemblyName ||
                    string.Equals(
                        candidate.ConsumerAssemblyName,
                        EffectiveConsumerAssemblyName,
                        StringComparison.Ordinal
                    )
            ) {
            candidate
        } else {
            default(BoundGlobalScope?)
        }
        if ReusedGlobalScope != nil && reused == nil {
            ReusedGlobalScope = nil
            DirtyBodyTrees = nil
            dirtyBodyMembers = nil
            dirtyMembersOnly = false
            relocatedBodyDiagnostics = default(ImmutableArray[RelocatedMemberDiagnostics])
            isForkCompilation = false
            isBodyOnlyReuse = false
            Volatile.Write[SymbolMemberOverlay?](&this.symbolOverlay, nil)
            Volatile.Write[BoundProgram?](&this.forkBaseProgram, nil)
            Volatile.Write[BoundProgram?](&this.reusedBaseProgram, nil)
            Volatile.Write[Compilation?](&this.forkBaseCompilation, nil)
            Volatile.Write[BindingOptionsSnapshot?](&this.reusedGlobalScopeOptions, nil)
            Volatile.Write[BindingOptionsSnapshot?](&this.reusedBaseProgramOptions, nil)
            bodyCache = if incrementalBodyReuse { BoundBodyCache() } else { default(BoundBodyCache?) }
        }
        using let measurement = CompilationMeasurements.BeginPhase("declarations", reused == nil)
        if reused != nil {
            CompilationMeasurements.Count("declarations.reuses")
        }
        using let overlayScope = EnterSymbolOverlay()
        // ADR-0186: metadata import happens under this bind, and the
        // reader that decides what an oblivious byte means is a static
        // leaf with no Compilation in reach.
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        using let interopTarget = InteropTarget.Enter(WindowsInteropTarget)
        using let recordingScope = CallCandidateRecorder.Enter(RecordMemberGroups, FailedCalls)
        using let pathMapScope = CallerInfo.PathMapScope(debugInformation.PathMap)
        using let prefixScope = PrefixBindingContext.Enter(FindPrefixCut())
        var bound BoundGlobalScope
        if reused != nil {
            CallCandidateRecorder.ReplayFailedCalls(reused.FailedCalls)
            bound = reused
        } else {
            let scopeFailedCalls = CallCandidateRecorder.BeginBody()
            var recordedFailedCalls = ImmutableArray[BoundErrorExpression].Empty
            try {
                bound = Binder.BindGlobalScopeForCompilation(
                    EmbeddedAttributeSource.AddEmbeddedAttributes(
                        SyntaxTrees,
                        References,
                        EffectiveConsumerAssemblyName,
                        hasExplicitConsumerAssemblyName: true,
                        activeCode: ConditionalCompilation
                    ),
                    References,
                    ImplicitSystemImport,
                    PreprocessorSymbols,
                    IsLibrary,
                    Submission,
                    EffectiveConsumerAssemblyName,
                    ConditionalCompilation,
                    BodyBindingOptions(
                        nil,
                        nil,
                        EnableTrimAnalyzer: EnableTrimAnalyzer,
                        EnableAotAnalyzer: EnableAotAnalyzer,
                        EnableSingleFileAnalyzer: EnableSingleFileAnalyzer,
                        SeverityOptions: SeverityOptions,
                        DiagnosticSuppressions: DiagnosticSuppressions
                    )
                )
            } finally {
                recordedFailedCalls = CallCandidateRecorder.EndBody(scopeFailedCalls)
            }
            bound.FailedCalls = recordedFailedCalls
        }
        WorkBudget.CancellationToken.ThrowIfCancellationRequested()
        if reused == nil {
            // #6322: a full declaration bind mints fresh symbols, so no prior cache entry can match.
            bodyCache?.Clear()
        }
        // #6177: the declaration bind reports these. A reused scope keeps the phase of its first bind.
        Diagnostic.StampPhase(bound.Diagnostics, DiagnosticPhase.Declaration)
        Volatile.Write[BindingOptionsSnapshot?](
            &this.boundGlobalScopeOptions,
            CaptureCurrentBindingOptions(bound.References)
        )
        Volatile.Write[BoundGlobalScope?](&this.globalScope, bound)
        return bound
    }

    // Must run while the build gate is held. A build needs a live lifetime token and a compilation
    // that no successor re-pointed: both cases throw (ADR-0212 §8, Q7).
    private func ThrowIfCannotBuild_Locked() {
        ThrowIfDisposed()
        WorkBudget.CancellationToken.ThrowIfCancellationRequested()
        if retired {
            throw OperationCanceledException("A successor compilation retired this compilation.")
        }
    }

    // Holds the build gate for state that is built from this compilation's symbols, such as the
    // index of a semantic model, so that a re-point never overlaps it (ADR-0212 §8).
    internal func EnterBuildGate(cancellationToken CancellationToken) {
        buildGate.Wait(cancellationToken)
        var entered = false
        try {
            ThrowIfCannotBuild_Locked()
            entered = true
        } finally {
            if !entered {
                buildGate.Release()
            }
        }
    }

    internal func ExitBuildGate() {
        buildGate.Release()
    }

    /// Holds the build gate like (cref:EnterBuildGate), or returns `false` when this compilation
    /// cannot build: a successor retired it or its lifetime token is cancelled (ADR-0227 D4).
    internal func TryEnterBuildGate(cancellationToken CancellationToken) bool {
        buildGate.Wait(cancellationToken)
        if Volatile.Read(&disposed) || retired || WorkBudget.CancellationToken.IsCancellationRequested {
            buildGate.Release()
            return false
        }
        return true
    }

    /// Returns the documentation diagnostics of this compilation's trees for the members of
    /// [`program`](paramref), with source suppressions applied: the pass of (cref:GetDiagnostics),
    /// which the body-local delta runs over the program of the compilation before the edit
    /// (ADR-0227 D4, issue #6128).
    internal func GetDocumentationDiagnostics(program BoundProgram) ImmutableArray[Diagnostic] ->
    ApplySourceSuppressions(ValidateDocumentation(program).ToImmutableArray())

    /// Gets the diagnostics of the documentation pass over [`program`](paramref) before source
    /// suppressions apply (the body-local check of ADR-0227 D4 relocates them first).
    internal func ValidateDocumentationUnsuppressed(program BoundProgram) ImmutableArray[Diagnostic] ->
    ValidateDocumentation(program).ToImmutableArray()

    /// Gets the global scope when a caller has bound it, else `null`.
    internal prop PublishedGlobalScope BoundGlobalScope? -> Volatile.Read[BoundGlobalScope?](&this.globalScope)

    /// Gets the bound program when a caller has bound it, else `null`.
    internal prop PublishedBoundProgram BoundProgram? -> Volatile.Read[BoundProgram?](&this.boundProgram)

    /// Returns the diagnostics of the declarations: every tree's parse diagnostics in tree order,
    /// then the global scope's diagnostics, with source suppressions applied (ADR-0212 §7a).
    /// @remarks The result is built once and cached. It forces the declaration bind, not the body bind.
    /// @param cancellationToken Cancels this caller's wait for a build in flight, never the build.
    /// @returns The diagnostics, or an empty array.
    func GetDeclarationDiagnostics(cancellationToken CancellationToken = default(CancellationToken)) ImmutableArray[
        Diagnostic
    ] {
        while true {
            ThrowIfDisposed()
            let published = Volatile.Read[DiagnosticList?](&this.declarationDiagnostics)
            if published != nil {
                return published.Items
            }
            let generation = Volatile.Read(&this.bindingGeneration)
            let declarations = GetGlobalScope(cancellationToken)
            buildGate.Wait(cancellationToken)
            try {
                if Volatile.Read(&this.bindingGeneration) != generation {
                    continue
                }
                if declarationDiagnostics != nil {
                    return declarationDiagnostics!!.Items
                }
                ThrowIfCannotBuild_Locked()
                let parse = SyntaxTrees.SelectMany((st SyntaxTree) -> st.Diagnostics.AsEnumerable())
                let items = DeduplicateIncompatibleCoreLibraries(
                    ApplySourceSuppressions(parse.Concat(declarations.Diagnostics).ToImmutableArray())
                )
                WorkBudget.CancellationToken.ThrowIfCancellationRequested()
                Volatile.Write[DiagnosticList?](&this.declarationDiagnostics, DiagnosticList(items))
                return items
            } finally {
                buildGate.Release()
            }
        }
    }

    /// Returns the diagnostics of the member bodies and top-level statements, with source
    /// suppressions applied (ADR-0212 §7a).
    /// @remarks The result is built once and cached. It forces the body bind.
    /// @param cancellationToken Cancels this caller's wait for a build in flight, never the build.
    /// @returns The diagnostics, or an empty array.
    func GetBodyDiagnostics(cancellationToken CancellationToken = default(CancellationToken)) ImmutableArray[
        Diagnostic
    ] {
        while true {
            ThrowIfDisposed()
            let published = Volatile.Read[DiagnosticList?](&this.bodyDiagnostics)
            if published != nil {
                return published.Items
            }
            let generation = Volatile.Read(&this.bindingGeneration)
            let program = GetBoundProgram(cancellationToken)
            buildGate.Wait(cancellationToken)
            try {
                if Volatile.Read(&this.bindingGeneration) != generation {
                    continue
                }
                if bodyDiagnostics != nil {
                    return bodyDiagnostics!!.Items
                }
                ThrowIfCannotBuild_Locked()
                let items = DeduplicateIncompatibleCoreLibraries(ApplySourceSuppressions(program.Diagnostics))
                WorkBudget.CancellationToken.ThrowIfCancellationRequested()
                Volatile.Write[DiagnosticList?](&this.bodyDiagnostics, DiagnosticList(items))
                return items
            } finally {
                buildGate.Release()
            }
        }
    }

    /// Returns the diagnostics `Emit` reports before it lowers the program, with source suppressions
    /// applied (ADR-0212 §7a): the declaration diagnostics, then the body diagnostics, then, when
    /// neither holds an error, the interceptor diagnostics (GS0650), then, when still no error, the
    /// documentation diagnostics. The documentation rule is the one `gsc`
    /// follows: a project with an error reports no documentation warning (ADR-0212 Q14).
    /// @remarks The result is built once and cached. It forces the declaration and the body bind.
    /// @param cancellationToken Cancels this caller's wait for a build in flight, never the build.
    /// @returns The diagnostics, or an empty array.
    func GetDiagnostics(cancellationToken CancellationToken = default(CancellationToken)) ImmutableArray[Diagnostic] {
        while true {
            ThrowIfDisposed()
            let published = Volatile.Read[DiagnosticList?](&this.allDiagnostics)
            if published != nil {
                return published.Items
            }
            let generation = Volatile.Read(&this.bindingGeneration)
            let declaration = GetDeclarationDiagnostics(cancellationToken)
            let body = GetBodyDiagnostics(cancellationToken)
            let program = GetBoundProgram(cancellationToken)
            buildGate.Wait(cancellationToken)
            try {
                if Volatile.Read(&this.bindingGeneration) != generation {
                    continue
                }
                if allDiagnostics != nil {
                    return allDiagnostics!!.Items
                }
                ThrowIfCannotBuild_Locked()
                var items = DeduplicateIncompatibleCoreLibraries(declaration.AddRange(body))
                if !items.Any((d Diagnostic) -> d.IsError) {
                    items = items.AddRange(Intercept(program).Diagnostics)
                }

                if !items.Any((d Diagnostic) -> d.IsError) {
                    let documentation = ValidateDocumentation(program)
                    items = items.AddRange(ApplySourceSuppressions(documentation.ToImmutableArray()))
                }
                WorkBudget.CancellationToken.ThrowIfCancellationRequested()
                Volatile.Write[DiagnosticList?](&this.allDiagnostics, DiagnosticList(items))
                return items
            } finally {
                buildGate.Release()
            }
        }
    }

    private func DeduplicateIncompatibleCoreLibraries(diagnostics ImmutableArray[Diagnostic]) ImmutableArray[
        Diagnostic
    ] {
        if !diagnostics.Any(
            (diagnostic Diagnostic) -> diagnostic.Id == DiagnosticDescriptors.IncompatibleCoreLibrary.Id
        ) {
            return diagnostics
        }
        let first = Dictionary[string, Diagnostic](StringComparer.OrdinalIgnoreCase)
        for diagnostic in diagnostics {
            if diagnostic.Id == DiagnosticDescriptors.IncompatibleCoreLibrary.Id {
                let library = diagnostic.MessageArguments[0]
                if !first.TryGetValue(library, out var earlier) || diagnostic.Location.CompareTo(earlier.Location) < 0 {
                    first[library] = diagnostic
                }
            }
        }
        let seen = HashSet[string](StringComparer.OrdinalIgnoreCase)
        return diagnostics
            .Where(
                (diagnostic Diagnostic) -> diagnostic.Id != DiagnosticDescriptors.IncompatibleCoreLibrary.Id ||
                    (
                        object.ReferenceEquals(first[diagnostic.MessageArguments[0]], diagnostic) &&
                            seen.Add(diagnostic.MessageArguments[0])
                    )
            )
            .ToImmutableArray()
    }

    /// Issue #5623: gets GS0634 when an executable has no entry point.
    /// Call this function only when the output is an executable and no other error stops the output.
    /// (cref:IsLibrary) is `false` by default, so a host that does not know the output kind must not call it.
    /// Public for library hosts (ADR-0223 D1).
    /// A function whose name differs from `Main` only in case gets a hint and the diagnostic location.
    /// @returns GS0634, or an empty array when the program has an entry point.
    func GetMissingEntryPointDiagnostics() ImmutableArray[Diagnostic] {
        if IsLibrary || Submission != nil || SyntaxTrees.IsDefaultOrEmpty {
            return ImmutableArray[Diagnostic].Empty
        }
        using let overlayScope = EnterSymbolOverlay()
        let bound = GlobalScope
        if bound.EntryPoint != nil {
            return ImmutableArray[Diagnostic].Empty
        }
        let nearMiss FunctionSymbol? = Binder
            .GetEntryPointCandidates(bound.Functions, bound.Structs)
            .FirstOrDefault(
                (f FunctionSymbol) -> f.Declaration != nil &&
                    f.Name != "Main" &&
                    string.Equals(f.Name, "Main", StringComparison.OrdinalIgnoreCase)
            )
        let location = if nearMiss?.Declaration is {} declaration {
            declaration.Identifier.Location
        } else {
            TextLocation(SyntaxTrees[0].Text, TextSpan(0, 0))
        }
        let diagnostics = DiagnosticBag()
        diagnostics.ReportExecutableWithoutEntryPoint(location, nearMiss?.Name)
        let reported = diagnostics.ToImmutableArray()
        Diagnostic.StampPhase(reported, DiagnosticPhase.Declaration)
        return reported
    }

    // The documentation pass of Emit and of GetDiagnostics: one rule (ADR-0212 §7a).
    private func ValidateDocumentation(program BoundProgram) DiagnosticBag {
        using let overlayScope = EnterSymbolOverlay()
        let documentationDiagnostics = DiagnosticBag()
        using let documentationValidationPhase = CompilationMeasurements.BeginPhase("documentation.validation")
        if (PublishedGlobalScope ?? ReusedGlobalScope) is {} activeScope &&
            !activeScope.HasNativeProtocols &&
            (!isForkCompilation || isBodyOnlyReuse) {
            DocumentationValidator.ValidateActiveIncremental(
                SyntaxTrees,
                if isBodyOnlyReuse { DirtyBodyTrees } else { default(ImmutableHashSet[SyntaxTree]?) },
                activeScope,
                program,
                documentationDiagnostics,
                WarnOnMissingDocumentation,
                ConditionalCompilation
            )
        } else {
            DocumentationValidator.ValidateActive(
                SyntaxTrees,
                program.Functions.Keys.ToImmutableArray(),
                program.Structs,
                documentationDiagnostics,
                WarnOnMissingDocumentation,
                ConditionalCompilation
            )
        }
        // #6177: documentation comments are checked with the declarations.
        Diagnostic.StampPhase(documentationDiagnostics.ToImmutableArray(), DiagnosticPhase.Declaration)
        return documentationDiagnostics
    }

    // #6696: GetDiagnostics and Emit share one interceptor validation (GS0650) of the bound program.
    private func Intercept(program BoundProgram) InterceptionResult {
        if Volatile.Read[InterceptionResult?](&this.interception) is {} cached &&
            object.ReferenceEquals(cached.Source, program) {
            return cached
        }
        using let overlayScope = EnterSymbolOverlay()
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        let priorDiagnosticCount = program.Diagnostics.Length
        let intercepted = InvocationInterceptorLowerer.Lower(program, GlobalScope.Functions, FindPrefixCut() != nil)
        let diagnostics = intercepted.Diagnostics.Skip(priorDiagnosticCount).ToImmutableArray()
        // Stamped before publication, so a later Emit cannot change a result a query already returned.
        Diagnostic.StampPhase(diagnostics, DiagnosticPhase.Emit)
        let result = InterceptionResult(program, intercepted, diagnostics)
        Volatile.Write[InterceptionResult?](&this.interception, result)
        return result
    }

    private class InterceptionResult {
        internal init(source BoundProgram, program BoundProgram, diagnostics ImmutableArray[Diagnostic]) {
            Source = source
            Program = program
            Diagnostics = diagnostics
        }

        internal prop Source BoundProgram {
            get;
        }

        internal prop Program BoundProgram {
            get;
        }

        internal prop Diagnostics ImmutableArray[Diagnostic] {
            get;
        }
    }

    private class DiagnosticList {
        internal init(items ImmutableArray[Diagnostic]) {
            Items = items
        }

        internal prop Items ImmutableArray[Diagnostic] {
            get;
        }
    }

    /// Returns a successor compilation in which [`newTree`](paramref) replaces [`oldTree`](paramref)
    /// (ADR-0212 §7a). The successor copies every option of this compilation except
    /// (cref:WorkBudget), which the host sets before the first query because it owns the token.
    /// @remarks When the edit changes only member bodies of one file, the successor reuses this
    /// compilation's global scope and binds only the edited file's bodies. This **retires** the
    /// predecessor: its symbols are re-pointed at [`newTree`](paramref) in place. The factory takes
    /// the build gate first, so the re-point never overlaps a build of this compilation. When
    /// (cref:IncrementalBodyReuse) is set the successor shares this compilation's body cache.
    /// Any other edit binds from scratch.
    /// @param oldTree A tree of this compilation.
    /// @param newTree The tree that replaces it.
    /// @returns The successor compilation.
    func ReplaceSyntaxTree(oldTree SyntaxTree, newTree SyntaxTree) Compilation -> ReplaceSyntaxTreeCore(
        oldTree,
        newTree,
        allowPartialInPlaceRepoint: false
    )

    private func ReplaceSyntaxTreeCore(
        oldTree SyntaxTree,
        newTree SyntaxTree,
        allowPartialInPlaceRepoint bool
    ) Compilation {
        ThrowIfDisposed()
        ArgumentNullException.ThrowIfNull(oldTree, paramName: "oldTree")
        ArgumentNullException.ThrowIfNull(newTree, paramName: "newTree")
        let index = SyntaxTrees.IndexOf(oldTree)
        if index < 0 {
            throw ArgumentException("The syntax tree is not part of this compilation.", "oldTree")
        }
        let successor = CreateSuccessor(SyntaxTrees.SetItem(index, newTree), shareBodyCache: true)
        // The re-point mutates this compilation's symbols, so no build may be running (ADR-0212 §8).
        // The host cancels the token of a compilation it retires; a dead compilation cannot bind, so
        // the successor then binds from scratch.
        buildGate.Wait()
        var declarationsForFork BoundGlobalScope? = nil
        var shouldTryForkReuse = false
        var originScopeForChainedFork BoundGlobalScope? = nil
        var originCompilationForChainedFork Compilation? = nil
        var originOldTreeForChainedFork SyntaxTree? = nil
        var immediateMiss IncrementalReuseReport? = nil
        try {
            if Submission != nil {
                immediateMiss = IncrementalReuseReport(
                    IncrementalReuseKind.FullRebind,
                    IncrementalReuseMissReason.SubmissionCompilation,
                    "Interactive submission compilations always bind from scratch.",
                    changedTreeCount: 1,
                    changedMemberCount: 0,
                    dependentBodyCount: 0
                )
            } else if retired {
                immediateMiss = IncrementalReuseReport(
                    IncrementalReuseKind.FullRebind,
                    IncrementalReuseMissReason.BaseRetired,
                    "A prior replacement retired the base compilation.",
                    changedTreeCount: 1,
                    changedMemberCount: 0,
                    dependentBodyCount: 0
                )
            } else {
                // A predecessor that was itself re-pointed holds the shared scope as ReusedGlobalScope until its first query.
                var declarations BoundGlobalScope? = globalScope ??
                    (
                        if ReusedGlobalScope is {} pendingScope && !pendingScope.HasNativeProtocols {
                            pendingScope
                        } else {
                            default(BoundGlobalScope?)
                        }
                    )
                if declarations == nil && !WorkBudget.CancellationToken.IsCancellationRequested {
                    declarations = BuildGlobalScope_Locked()
                }
                // PR #6864 review: a call-site key hashes the whole file text, so an
                // edited file that contains an interceptor target must take the same
                // decision here as in the fork planner. Reusing it in place would keep
                // the initializer trees of its type symbols pointing at the old text,
                // where a stale `@InterceptsLocation` still matches.
                let editedTreeHasInterceptorTarget = declarations is {} scopeForInterceptors &&
                    IncrementalForkPlanner.TreesHaveInterceptorTarget(
                        scopeForInterceptors,
                        []SyntaxTree{oldTree, newTree}
                    )
                if !isForkCompilation &&
                    !sharedWithForks &&
                    !editedTreeHasInterceptorTarget &&
                    CanReuseBoundStateFor(successor) &&
                    IncrementalGlobalScopeReuse.TryRepointBodyOnlyEdit(
                        declarations,
                        oldTree,
                        newTree,
                        allowPartialTypes: allowPartialInPlaceRepoint
                    ) {
                    successor.ReusedGlobalScope = declarations
                    // The successor shares this compilation's mutable symbols, so one gate must order
                    // every build and re-point over them, whichever compilation starts it.
                    successor.buildGate = buildGate
                    // A tree edited by an earlier successor whose bodies were never bound is still
                    // dirty: its unchanged members sit at shifted spans in the cache.
                    var dirty = ImmutableHashSet.Create(newTree)
                    if boundProgram == nil && DirtyBodyTrees is {} pending {
                        dirty = pending.Remove(oldTree).Add(newTree)
                    }
                    successor.DirtyBodyTrees = dirty
                    successor.isBodyOnlyReuse = true
                    let carriedBaseProgram = boundProgram ?? Volatile.Read[BoundProgram?](&this.reusedBaseProgram)
                    successor.reusedBaseProgram = carriedBaseProgram
                    successor.reusedGlobalScopeOptions = Volatile.Read[BindingOptionsSnapshot?](
                        &this.boundGlobalScopeOptions
                    ) ??
                        Volatile.Read[BindingOptionsSnapshot?](&this.reusedGlobalScopeOptions)
                    successor.reusedBaseProgramOptions = if boundProgram != nil {
                        Volatile.Read[BindingOptionsSnapshot?](&this.boundProgramOptions)
                    } else if carriedBaseProgram != nil {
                        Volatile.Read[BindingOptionsSnapshot?](&this.reusedBaseProgramOptions)
                    } else {
                        default(BindingOptionsSnapshot?)
                    }
                    successor.incrementalReuse = IncrementalReuseReport(
                        IncrementalReuseKind.BodyOnlyReuse,
                        IncrementalReuseMissReason.None,
                        missDetail: nil,
                        changedTreeCount: 1,
                        changedMemberCount: 0,
                        dependentBodyCount: 0
                    )
                    retired = true
                } else if declarations == nil {
                    immediateMiss = IncrementalReuseReport(
                        IncrementalReuseKind.FullRebind,
                        IncrementalReuseMissReason.BaseNotBound,
                        "The base compilation could not bind its declarations.",
                        changedTreeCount: 1,
                        changedMemberCount: 0,
                        dependentBodyCount: 0
                    )
                } else if !isForkCompilation {
                    sharedWithForks = true
                    declarationsForFork = declarations
                    shouldTryForkReuse = true
                } else if isBodyOnlyReuse &&
                    Volatile.Read[BoundGlobalScope?](&this.forkOriginScope) is {} savedOriginScope &&
                    forkOriginOldTreeByNewTree is {} savedOriginMap &&
                    savedOriginMap.Count == 1 &&
                    savedOriginMap.TryGetValue(oldTree, out var savedOriginOldTree) {
                    originScopeForChainedFork = savedOriginScope
                    originCompilationForChainedFork = Volatile.Read[Compilation?](&this.forkOriginCompilation)
                    originOldTreeForChainedFork = savedOriginOldTree
                } else {
                    immediateMiss = IncrementalReuseReport(
                        IncrementalReuseKind.FullRebind,
                        IncrementalReuseMissReason.OverlayMappingFailed,
                        "Incremental replacement after a non-retiring fork binds from scratch.",
                        changedTreeCount: 1,
                        changedMemberCount: 0,
                        dependentBodyCount: 0
                    )
                }
            }
        } finally {
            buildGate.Release()
        }
        if immediateMiss != nil {
            successor.incrementalReuse = immediateMiss
        } else if shouldTryForkReuse {
            ApplyForkPlan(
                successor,
                declarationsForFork,
                ImmutableArray.Create(oldTree),
                ImmutableArray.Create(newTree)
            )
        } else if originScopeForChainedFork != nil && originOldTreeForChainedFork != nil {
            ApplyForkPlanFromOrigin(
                successor,
                originScopeForChainedFork,
                originCompilationForChainedFork,
                originOldTreeForChainedFork,
                newTree
            )
        }
        return successor
    }

    /// Returns a non-retiring incremental successor compilation in which [`newTree`](paramref) replaces
    /// [`oldTree`](paramref) (#6269, #6270).
    /// @remarks Unlike (cref:ReplaceSyntaxTree), this method never mutates or retires the base
    /// compilation. Multiple sequential or concurrent forks can share one base compilation while
    /// keeping the base compilation's diagnostics, semantic models, and emitted output byte-identical.
    ///
    /// Reuse applies in two tiers and is reported through (cref:IncrementalReuse):
    /// - (cref:IncrementalReuseKind.BodyOnlyReuse): applies when every edited tree keeps the same
    ///   non-body declaration skeleton (including partial types and files with declaration-level
    ///   warnings). Only bodies in the edited trees bind again; unchanged bodies are served read-only
    ///   from the base compilation.
    /// - (cref:IncrementalReuseKind.MemberLevelReuse): applies when edits add, remove, or change
    ///   signatures of ordinary methods or top-level functions while keeping package, imports, type
    ///   headers, fields, properties, events, constructors, and hierarchy contracts unchanged. Only
    ///   changed declarations, edited trees, and dependent bodies bind again.
    /// - (cref:IncrementalReuseKind.FullRebind): applies otherwise, with (cref:IncrementalReuseReport.MissReason)
    ///   and (cref:IncrementalReuseReport.MissDetail) explaining the fallback.
    /// @param oldTree A syntax tree of this compilation.
    /// @param newTree The syntax tree that replaces it.
    /// @returns The forked successor compilation.
    func Fork(oldTree SyntaxTree, newTree SyntaxTree) Compilation {
        ThrowIfDisposed()
        ArgumentNullException.ThrowIfNull(oldTree, paramName: "oldTree")
        ArgumentNullException.ThrowIfNull(newTree, paramName: "newTree")
        return Fork(ImmutableArray.Create(oldTree), ImmutableArray.Create(newTree))
    }

    /// Returns a non-retiring incremental successor compilation in which each tree of
    /// [`oldTrees`](paramref) is replaced by the tree at the same index of [`newTrees`](paramref)
    /// (#6269, #6270).
    /// @remarks Leaves this compilation unmutated and usable for additional sequential or concurrent
    /// forks. Inspect (cref:IncrementalReuse) on the returned compilation to determine whether
    /// body-only reuse, member-level reuse, or a full rebind occurred.
    /// @param oldTrees Distinct syntax trees of this compilation.
    /// @param newTrees Replacement syntax trees, one for each old tree.
    /// @returns The forked successor compilation.
    func Fork(oldTrees ImmutableArray[SyntaxTree], newTrees ImmutableArray[SyntaxTree]) Compilation {
        ThrowIfDisposed()
        if oldTrees.IsDefault || newTrees.IsDefault || oldTrees.Length != newTrees.Length {
            throw ArgumentException("Give one new tree for each old tree.", "newTrees")
        }
        var next = SyntaxTrees
        let seen = HashSet[SyntaxTree]()
        for var i = 0; i < oldTrees.Length; i++ {
            let oldTree = oldTrees[i]
            let newTree = newTrees[i]
            ArgumentNullException.ThrowIfNull(oldTree, paramName: "oldTrees")
            ArgumentNullException.ThrowIfNull(newTree, paramName: "newTrees")
            let index = SyntaxTrees.IndexOf(oldTree)
            if index < 0 || !seen.Add(oldTree) {
                throw ArgumentException("A syntax tree is not part of this compilation or is given twice.", "oldTrees")
            }
            next = next.SetItem(index, newTree)
        }
        let successor = CreateSuccessor(next, shareBodyCache: false)
        if Submission != nil {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.SubmissionCompilation,
                "Interactive submission compilations always bind from scratch.",
                changedTreeCount: oldTrees.Length,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return successor
        }
        if retired {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.BaseRetired,
                "A prior replacement retired the base compilation.",
                changedTreeCount: oldTrees.Length,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return successor
        }
        if isForkCompilation {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.OverlayMappingFailed,
                "Forking from an existing fork requires a full rebind; fork from the base compilation.",
                changedTreeCount: oldTrees.Length,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return successor
        }
        // Take the build gate so marking `sharedWithForks` is serialized against any concurrent
        // `ReplaceSyntaxTree` repoint on this base compilation (#6269).
        var declarations BoundGlobalScope? = nil
        var baseRetired = false
        buildGate.Wait()
        try {
            if retired {
                baseRetired = true
            } else {
                declarations = globalScope ??
                    (
                        if ReusedGlobalScope is {} pendingScope && !pendingScope.HasNativeProtocols {
                            pendingScope
                        } else {
                            default(BoundGlobalScope?)
                        }
                    )
                if declarations == nil && !WorkBudget.CancellationToken.IsCancellationRequested {
                    try {
                        declarations = BuildGlobalScope_Locked()
                    } catch (OperationCanceledException) {
                        declarations = nil
                    }
                }
                if declarations != nil {
                    sharedWithForks = true
                }
            }
        } finally {
            buildGate.Release()
        }
        if baseRetired {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.BaseRetired,
                "A prior replacement retired the base compilation.",
                changedTreeCount: oldTrees.Length,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return successor
        }
        if declarations == nil {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.BaseNotBound,
                "The base compilation could not bind its declarations.",
                changedTreeCount: oldTrees.Length,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return successor
        }
        ApplyForkPlan(successor, declarations, oldTrees, newTrees)
        return successor
    }

    /// True when this compilation's per-tree declaration index matches its active syntax trees
    /// (non-fork compilations and body-only forks with mapped tree aliases; false for member-level forks) (#6426).
    internal prop CanUseTreeIndexFastPath bool -> !isForkCompilation ||
        (PublishedGlobalScope ?? ReusedGlobalScope)?.HasMappedTreeIndex == true

    private func ApplyForkPlan(
        successor Compilation,
        baseScope BoundGlobalScope?,
        oldTrees ImmutableArray[SyntaxTree],
        newTrees ImmutableArray[SyntaxTree],
        computeDirtyMembers bool = true
    ) {
        if !CanReuseBoundStateFor(successor) {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.OverlayMappingFailed,
                "Compilation options changed since the base compilation was bound.",
                changedTreeCount: oldTrees.Length,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return
        }
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        using let interopTarget = InteropTarget.Enter(WindowsInteropTarget)
        let plan = IncrementalForkPlanner.TryPlan(this, baseScope, oldTrees, newTrees)
        if plan.Succeeded {
            let hasMappedIndex = plan.ForkGlobalScope?.HasMappedTreeIndex == true
            successor.isForkCompilation = true
            successor.isBodyOnlyReuse = plan.Report.Kind == IncrementalReuseKind.BodyOnlyReuse && hasMappedIndex
            successor.ReusedGlobalScope = plan.ForkGlobalScope
            successor.symbolOverlay = plan.Overlay
            successor.DirtyBodyTrees = plan.DirtyTrees
            successor.dirtyBodyMembers = plan.DirtyMembers
            successor.forkBaseCompilation = this
            let baseProgram = PublishedBoundProgram
            successor.forkBaseProgram = baseProgram
            if successor.isBodyOnlyReuse && baseScope != nil {
                successor.forkOriginScope = baseScope
                successor.forkOriginCompilation = this
                let originMap = Dictionary[SyntaxTree, SyntaxTree](oldTrees.Length, ReferenceEqualityComparer.Instance)
                for var i = 0; i < oldTrees.Length; i++ {
                    originMap[newTrees[i]] = oldTrees[i]
                }
                successor.forkOriginOldTreeByNewTree = originMap
                if computeDirtyMembers && plan.ForkGlobalScope is {} forkScope && baseProgram != nil {
                    if Binder.ComputeDirtyBodyOnlyMembers(
                        forkScope,
                        oldTrees,
                        newTrees,
                        CurrentSymbolOverlay,
                        plan.Overlay,
                        baseProgram,
                        RecordMemberGroups,
                        out var relocated
                    ) is {} dirtyMembers {
                        successor.dirtyBodyMembers = dirtyMembers
                        successor.dirtyMembersOnly = true
                        successor.relocatedBodyDiagnostics = relocated
                    }
                }
            }
        }
        successor.incrementalReuse = plan.Report
    }

    /// Re-plans a single-level body-only fork directly from the unmutated origin scope (#6426, #6442).
    private func ApplyForkPlanFromOrigin(
        successor Compilation,
        originScope BoundGlobalScope,
        originCompilation Compilation?,
        originOldTree SyntaxTree,
        newTree SyntaxTree,
        explicitBaseCompilation Compilation? = nil,
        explicitBaseProgram BoundProgram? = nil,
        copyPrevOverlay bool = true
    ) {
        let baseSource = explicitBaseCompilation ?? this
        if !baseSource.CanReuseBoundStateFor(successor) ||
            (originCompilation != nil && !originCompilation.CanReuseBoundStateFor(successor)) {
            successor.incrementalReuse = IncrementalReuseReport(
                IncrementalReuseKind.FullRebind,
                IncrementalReuseMissReason.OverlayMappingFailed,
                "Compilation options changed since the base compilation was bound.",
                changedTreeCount: 1,
                changedMemberCount: 0,
                dependentBodyCount: 0
            )
            return
        }
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        using let interopTarget = InteropTarget.Enter(WindowsInteropTarget)
        let plan = IncrementalForkPlanner.TryPlanBodyOnlyFromOrigin(
            originScope,
            References,
            ImmutableArray.Create(originOldTree),
            ImmutableArray.Create(newTree)
        )
        if plan.Succeeded {
            if copyPrevOverlay &&
                plan.Overlay is {} nextOverlay &&
                Volatile.Read[SymbolMemberOverlay?](&this.symbolOverlay) is {} prevOverlay {
                nextOverlay.CopyBoundStateFrom(prevOverlay)
            }
            successor.isForkCompilation = true
            successor.isBodyOnlyReuse = true
            successor.ReusedGlobalScope = plan.ForkGlobalScope
            successor.symbolOverlay = plan.Overlay
            successor.DirtyBodyTrees = plan.DirtyTrees
            successor.dirtyBodyMembers = plan.DirtyMembers
            successor.forkBaseCompilation = explicitBaseCompilation ?? this
            successor.forkBaseProgram = explicitBaseProgram ?? PublishedBoundProgram
            successor.forkOriginScope = originScope
            successor.forkOriginCompilation = originCompilation
            let originMap = Dictionary[SyntaxTree, SyntaxTree](1, ReferenceEqualityComparer.Instance)
            originMap[newTree] = originOldTree
            successor.forkOriginOldTreeByNewTree = originMap
            successor.incrementalReuse = plan.Report
            return
        }
        if originCompilation != nil {
            let memberPlan = IncrementalForkPlanner.TryPlan(
                originCompilation,
                originScope,
                ImmutableArray.Create(originOldTree),
                ImmutableArray.Create(newTree)
            )
            if memberPlan.Succeeded {
                let hasMappedIndex = memberPlan.ForkGlobalScope?.HasMappedTreeIndex == true
                successor.isForkCompilation = true
                successor.isBodyOnlyReuse = memberPlan.Report.Kind == IncrementalReuseKind.BodyOnlyReuse &&
                    hasMappedIndex
                successor.ReusedGlobalScope = memberPlan.ForkGlobalScope
                successor.symbolOverlay = memberPlan.Overlay
                successor.DirtyBodyTrees = memberPlan.DirtyTrees
                successor.dirtyBodyMembers = memberPlan.DirtyMembers
                successor.forkBaseCompilation = originCompilation
                successor.forkBaseProgram = originCompilation.PublishedBoundProgram
                if successor.isBodyOnlyReuse {
                    successor.forkOriginScope = originScope
                    successor.forkOriginCompilation = originCompilation
                    let originMap = Dictionary[SyntaxTree, SyntaxTree](1, ReferenceEqualityComparer.Instance)
                    originMap[newTree] = originOldTree
                    successor.forkOriginOldTreeByNewTree = originMap
                }
                successor.incrementalReuse = memberPlan.Report
                return
            }
        }
        successor.incrementalReuse = plan.Report
    }

    /// Returns a successor compilation with [`trees`](paramref) added. It binds from scratch and
    /// shares this compilation's body cache when (cref:IncrementalBodyReuse) is set. This compilation
    /// is not changed.
    /// @param trees The trees to add. None may already be part of this compilation.
    /// @returns The successor compilation.
    func AddSyntaxTrees(trees ...SyntaxTree) Compilation {
        ThrowIfDisposed()
        ArgumentNullException.ThrowIfNull(trees, paramName: "trees")
        var next = SyntaxTrees
        for tree in trees {
            ArgumentNullException.ThrowIfNull(tree, paramName: "trees")
            if next.Contains(tree) {
                throw ArgumentException("The syntax tree is already part of this compilation.", "trees")
            }
            next = next.Add(tree)
        }
        return CreateSuccessor(next, shareBodyCache: true)
    }

    /// Returns a successor compilation with [`trees`](paramref) removed. It binds from scratch and
    /// shares this compilation's body cache when (cref:IncrementalBodyReuse) is set. This compilation
    /// is not changed.
    /// @param trees The trees to remove. All must be part of this compilation.
    /// @returns The successor compilation.
    func RemoveSyntaxTrees(trees ...SyntaxTree) Compilation {
        ThrowIfDisposed()
        ArgumentNullException.ThrowIfNull(trees, paramName: "trees")
        var next = SyntaxTrees
        for tree in trees {
            ArgumentNullException.ThrowIfNull(tree, paramName: "trees")
            let index = next.IndexOf(tree)
            if index < 0 {
                throw ArgumentException("The syntax tree is not part of this compilation.", "trees")
            }
            next = next.RemoveAt(index)
        }
        return CreateSuccessor(next, shareBodyCache: true)
    }

    /// Returns a one-shot compilation in which [`newTree`](paramref) replaces [`oldTree`](paramref),
    /// for a buffer that is not saved (ADR-0212 §7a). It binds from scratch, never re-points this
    /// compilation's symbols, and has no body cache, so it cannot evict this chain's cache entries.
    /// When this compilation has no explicit (cref:References) and has bound its declarations, the
    /// snapshot uses the resolver that that bind chose (ADR-0227 D4).
    /// @param oldTree A tree of this compilation.
    /// @param newTree The tree that replaces it.
    /// @returns The snapshot compilation.
    func WithReplacedSyntaxTree(oldTree SyntaxTree, newTree SyntaxTree) Compilation {
        ThrowIfDisposed()
        ArgumentNullException.ThrowIfNull(oldTree, paramName: "oldTree")
        ArgumentNullException.ThrowIfNull(newTree, paramName: "newTree")
        let index = SyntaxTrees.IndexOf(oldTree)
        if index < 0 {
            throw ArgumentException("The syntax tree is not part of this compilation.", "oldTree")
        }
        return CreateSuccessor(SyntaxTrees.SetItem(index, newTree), shareBodyCache: false)
    }

    /// Returns a one-shot compilation in which each tree of [`oldTrees`](paramref) is replaced by the
    /// tree at the same index of [`newTrees`](paramref) (ADR-0227 D4). Like
    /// (cref:WithReplacedSyntaxTree), it binds from scratch, never re-points this compilation's
    /// symbols, has no body cache, and uses this compilation's resolver when it has no explicit
    /// references. The tree order of this compilation does not change.
    /// @param oldTrees Distinct trees of this compilation.
    /// @param newTrees The replacements, one for each old tree.
    /// @returns The snapshot compilation.
    func WithReplacedSyntaxTrees(oldTrees ImmutableArray[SyntaxTree], newTrees ImmutableArray[SyntaxTree]) Compilation {
        ThrowIfDisposed()
        if oldTrees.IsDefault || newTrees.IsDefault || oldTrees.Length != newTrees.Length {
            throw ArgumentException("Give one new tree for each old tree.", "newTrees")
        }
        var next = SyntaxTrees
        let seen = HashSet[SyntaxTree]()
        for var i = 0; i < oldTrees.Length; i++ {
            let oldTree = oldTrees[i]
            let newTree = newTrees[i]
            ArgumentNullException.ThrowIfNull(oldTree, paramName: "oldTrees")
            ArgumentNullException.ThrowIfNull(newTree, paramName: "newTrees")
            let index = SyntaxTrees.IndexOf(oldTree)
            if index < 0 || !seen.Add(oldTree) {
                throw ArgumentException("A syntax tree is not part of this compilation or is given twice.", "oldTrees")
            }
            next = next.SetItem(index, newTree)
        }
        return CreateSuccessor(next, shareBodyCache: false)
    }

    /// Returns the declared type whose metadata name is [`fullyQualifiedMetadataName`](paramref), or
    /// `null` (ADR-0212 §7a). The name is the one the emitter writes: the package, a dot, then the
    /// type name with its own generic arity (`Box`1`); a nested type follows its enclosing type after
    /// `+`. A type without a package has no prefix.
    /// @param fullyQualifiedMetadataName The metadata name, for example `Shapes.Outer+Inner`.
    /// @param cancellationToken Cancels this caller's wait for the declaration bind, never the bind.
    /// @returns The type symbol, or `null` when this compilation declares no such type.
    func GetTypeByMetadataName(
        fullyQualifiedMetadataName string,
        cancellationToken CancellationToken = default(CancellationToken)
    ) TypeSymbol? {
        ArgumentNullException.ThrowIfNull(fullyQualifiedMetadataName, paramName: "fullyQualifiedMetadataName")
        using let overlayScope = EnterSymbolOverlay()
        let declarations = GetGlobalScope(cancellationToken)
        for candidate in declarations.Structs {
            if MetadataNameMatches(candidate, fullyQualifiedMetadataName) {
                return MaterializeTypeForCaller(candidate)
            }
        }
        for candidate in declarations.Enums {
            if MetadataNameMatches(candidate, fullyQualifiedMetadataName) {
                return MaterializeTypeForCaller(candidate)
            }
        }
        for candidate in declarations.Interfaces {
            if MetadataNameMatches(candidate, fullyQualifiedMetadataName) {
                return MaterializeTypeForCaller(candidate)
            }
        }
        for candidate in declarations.Delegates {
            if MetadataNameMatches(candidate, fullyQualifiedMetadataName) {
                return MaterializeTypeForCaller(candidate)
            }
        }
        return nil
    }

    /// Binds [`tree`](paramref) as if its text ended at [`cut`](paramref), and classifies each diagnostic as
    /// final, future-dependent or an artifact of the cut (ADR-0225). The host writes no seal: the parser
    /// closes each delimiter that is open at the cut.
    /// @remarks This compilation does not change. The result holds a new compilation, built as by
    /// (cref:WithReplacedSyntaxTree), that contains the prefix tree. A complete program never gets a
    /// classification, so (cref:GetDiagnostics) of a compilation without a prefix tree does not change.
    /// @param tree A tree of this compilation. Its text can end at the cut or continue after it.
    /// @param cut A character offset into the text of [`tree`](paramref).
    /// @param options What follows the cut, and whether the result contains the scope at the cut.
    /// @param cancellationToken Cancels this caller's wait for the binds.
    /// @returns The classified diagnostics, the open constructs and the scope at the cut.
    func BindPrefix(
        tree SyntaxTree,
        cut int32,
        options PrefixBindOptions,
        cancellationToken CancellationToken = default(CancellationToken)
    ) PrefixBindResult -> BindPrefix(tree, cut, options, nil, cancellationToken)

    /// Binds [`tree`](paramref) as if its text ended at [`cut`](paramref), as
    /// (cref:BindPrefix(SyntaxTree, int32, PrefixBindOptions, CancellationToken)) does, and reuses the
    /// declarations that [`previous`](paramref) bound when only the body of the open member differs
    /// (ADR-0225 D6.6). The classified diagnostics, the scope and the open constructs are the same as
    /// without [`previous`](paramref).
    /// @remarks Reuse needs a previous result of a compilation with the same options, the same
    /// reference resolver and the same other trees, and a prefix tree whose declarations are the same as
    /// the previous prefix tree's: successive cuts in one member body, or a text that grew after the cut.
    /// Reuse **retires** [`previous`](paramref)'s compilation: its symbols then belong to the new result
    /// (ADR-0212 §7a). Otherwise the bind starts from scratch and does not change [`previous`](paramref).
    /// A body that the result reuses keeps the syntax of the previous prefix tree, so a semantic query on
    /// the result's compilation can answer nothing for a node in a member body other than the open one.
    /// @param tree A tree of this compilation. Its text can end at the cut or continue after it.
    /// @param cut A character offset into the text of [`tree`](paramref).
    /// @param options What follows the cut, and whether the result contains the scope at the cut.
    /// @param previous The result of the previous cut, or `null`.
    /// @param cancellationToken Cancels this caller's wait for the binds.
    /// @returns The classified diagnostics, the open constructs and the scope at the cut.
    func BindPrefix(
        tree SyntaxTree,
        cut int32,
        options PrefixBindOptions,
        previous PrefixBindResult?,
        cancellationToken CancellationToken = default(CancellationToken)
    ) PrefixBindResult {
        ThrowIfDisposed()
        ArgumentNullException.ThrowIfNull(tree, paramName: "tree")
        ArgumentNullException.ThrowIfNull(options, paramName: "options")
        let index = SyntaxTrees.IndexOf(tree)
        if index < 0 {
            throw ArgumentException("The syntax tree is not part of this compilation.", "tree")
        }
        if cut < 0 || cut > tree.Text.Length {
            throw ArgumentOutOfRangeException("cut", cut, "The cut must be in the text of the tree.")
        }
        let prefixTree = SyntaxTree.ParsePrefix(tree, cut, options.Remainder)
        let prefixCut = Invariant.Required(
            prefixTree.Prefix,
            "a prefix parse records its cut",
            expression: "prefixTree.Prefix"
        )
        var successor Compilation
        if previous != nil && CanReusePrefixBind(previous, index, options) {
            let prevComp = previous.Compilation
            let prevProgram = prevComp.PublishedBoundProgram
            let prevScope = prevComp.PublishedGlobalScope ?? prevComp.ReusedGlobalScope
            let prevBodySpans = Binder.SnapshotPrefixBodySpans(
                prevScope,
                previous.SyntaxTree,
                prevComp.CurrentSymbolOverlay,
                prevProgram
            )
            // The successor reuses the previous declarations when the prefix trees differ only in
            // member bodies, and binds from scratch otherwise.
            successor = prevComp.ReplaceSyntaxTreeCore(
                previous.SyntaxTree,
                prefixTree,
                allowPartialInPlaceRepoint: true
            )
            if successor.ReusedGlobalScope != nil &&
                previous.SyntaxTree.Prefix is {} prevPrefixCut &&
                prevPrefixCut.HasAnyRecordedFacts {
                let prevScan = SyntaxTreeDeclarationScan.Get(previous.SyntaxTree)
                let newScan = SyntaxTreeDeclarationScan.Get(prefixTree)
                prefixCut.CopyNonBodyRecordsFrom(
                    prevPrefixCut,
                    previous.SyntaxTree,
                    prefixTree,
                    prevScan.OuterBodySpans,
                    newScan.OuterBodySpans
                )
            }
            if successor.isBodyOnlyReuse && successor.ReusedGlobalScope is {} reusedScope && prevProgram != nil {
                if Binder.ComputeDirtyPrefixMembers(
                    reusedScope,
                    previous.SyntaxTree,
                    prefixTree,
                    prevBodySpans,
                    successor.CurrentSymbolOverlay,
                    prevProgram,
                    RecordMemberGroups,
                    out var relocated
                ) is {} dirtyMembers {
                    successor.dirtyBodyMembers = dirtyMembers
                    successor.dirtyMembersOnly = true
                    successor.relocatedBodyDiagnostics = relocated
                }
            }
            // Fallback for chains that cannot use the delta program snapshot (e.g. native protocols):
            // keep the legacy body-cache reuse path intact.
            if successor.reusedBaseProgram == nil && successor.forkBaseProgram == nil {
                if !successor.isForkCompilation &&
                    successor.ReusedGlobalScope != nil &&
                    object.ReferenceEquals(previous.SyntaxTree.Text, prefixTree.Text) &&
                    successor.DirtyBodyTrees is {} dirty {
                    successor.DirtyBodyTrees = dirty.Remove(prefixTree)
                }
                if !successor.IncrementalBodyReuse {
                    successor.IncrementalBodyReuse = true
                }
            }
        } else {
            successor = TryCreateFirstPrefixBindSuccessor(tree, index, prefixTree, prefixCut, options) ??
                CreateSuccessor(SyntaxTrees.SetItem(index, prefixTree), shareBodyCache: false)
        }
        let diagnostics = successor.GetDiagnostics(cancellationToken)
        let classified = ImmutableArray.CreateBuilder[ClassifiedDiagnostic](diagnostics.Length)
        let classifier = PrefixDiagnosticClassifier(
            this,
            tree,
            prefixTree,
            prefixCut,
            successor.ConditionalCompilation,
            cancellationToken
        )
        for diagnostic in diagnostics {
            classified.Add(classifier.Classify(diagnostic))
        }
        var model SemanticModel? = nil
        let getModel = () -> {
            if model == nil {
                model = successor.GetSemanticModel(prefixTree)
            }
            return model
        }
        let openConstructs = ImmutableArray.CreateBuilder[OpenConstruct]()
        for token in prefixCut.SealedTokens {
            if GetOpenConstruct(
                successor,
                prefixTree,
                getModel,
                token,
                allowFastLookup: !options.IncludeScope,
                cancellationToken
            ) is {} construct {
                openConstructs.Add(construct)
            }
        }
        let symbolsInScope = if options.IncludeScope {
            getModel().LookupSymbols(cut, cancellationToken: cancellationToken)
        } else {
            ImmutableArray[Symbol].Empty
        }
        return PrefixBindResult(
            classified.MoveToImmutable(),
            openConstructs.ToImmutable(),
            symbolsInScope,
            successor,
            prefixTree,
            this,
            index,
            options.Remainder
        )
    }

    // Reuses an already-bound base compilation for the root BindPrefix check (previous == nil) when
    // KeepDeclarations keeps every declaration intact and the cut lies inside a member body (#6442).
    // Never mutates or retires this compilation or its base.
    private func TryCreateFirstPrefixBindSuccessor(
        tree SyntaxTree,
        index int32,
        prefixTree SyntaxTree,
        prefixCut PrefixCut,
        options PrefixBindOptions
    ) Compilation? {
        if options.Remainder != PrefixRemainder.KeepDeclarations ||
            prefixCut.LaterDeclarationsPossible ||
            prefixCut.LaterOverloadsPossible ||
            prefixCut.OpenMemberStart < 0 ||
            Submission != nil ||
            tree.Prefix != nil {
            return nil
        }

        if isBodyOnlyReuse &&
            Volatile.Read[BoundGlobalScope?](&this.forkOriginScope) is {} originScope &&
            Volatile.Read[Compilation?](&this.forkOriginCompilation) is {} originComp &&
            forkOriginOldTreeByNewTree is {} originMap &&
            originMap.Count == 1 &&
            originMap.TryGetValue(tree, out var originOldTree) &&
            originOldTree.Prefix == nil {
            // Pair originScope/originOldTree strictly with originComp's BoundProgram, never an
            // intermediate fork's forkBaseProgram whose bodies may diverge from originOldTree (#6442).
            let originProgram = originComp.PublishedBoundProgram ??
                (
                    if object.ReferenceEquals(Volatile.Read[Compilation?](&this.forkBaseCompilation), originComp) {
                        Volatile.Read[BoundProgram?](&this.forkBaseProgram)
                    } else {
                        default(BoundProgram?)
                    }
                )
            if originProgram != nil &&
                (!RecordMemberGroups || originProgram.RecordedMemberGroups) &&
                originComp.MatchesBoundProgramOptions(this) {
                let candidate = CreateSuccessor(SyntaxTrees.SetItem(index, prefixTree), shareBodyCache: false)
                ApplyForkPlanFromOrigin(
                    candidate,
                    originScope,
                    originComp,
                    originOldTree,
                    prefixTree,
                    explicitBaseCompilation: originComp,
                    explicitBaseProgram: originProgram,
                    copyPrevOverlay: false
                )
                if candidate.isBodyOnlyReuse && candidate.ReusedGlobalScope is {} reusedScope {
                    let originBodySpans = Binder.SnapshotPrefixBodySpans(originScope, originOldTree, nil, originProgram)
                    if Binder.ComputeDirtyPrefixMembers(
                        reusedScope,
                        originOldTree,
                        prefixTree,
                        originBodySpans,
                        candidate.CurrentSymbolOverlay,
                        originProgram,
                        RecordMemberGroups,
                        out var relocated
                    ) is {} dirtyMembers {
                        candidate.dirtyBodyMembers = dirtyMembers
                        candidate.dirtyMembersOnly = true
                        candidate.relocatedBodyDiagnostics = relocated
                        return candidate
                    }
                }
            }
            return nil
        }

        if !isForkCompilation {
            var baseScope BoundGlobalScope? = nil
            var baseProgram BoundProgram? = nil
            buildGate.Wait()
            try {
                if !retired &&
                    globalScope is {} boundScope &&
                    !boundScope.HasNativeProtocols &&
                    boundProgram is {} boundProg &&
                    (!RecordMemberGroups || boundProg.RecordedMemberGroups) &&
                    MatchesBoundProgramOptions(this) {
                    baseScope = boundScope
                    baseProgram = boundProg
                    sharedWithForks = true
                }
            } finally {
                buildGate.Release()
            }
            if baseScope != nil && baseProgram != nil {
                let candidate = CreateSuccessor(SyntaxTrees.SetItem(index, prefixTree), shareBodyCache: false)
                ApplyForkPlan(
                    candidate,
                    baseScope,
                    ImmutableArray.Create(tree),
                    ImmutableArray.Create(prefixTree),
                    computeDirtyMembers: false
                )
                if candidate.isBodyOnlyReuse && candidate.ReusedGlobalScope is {} reusedScope {
                    let baseBodySpans = Binder.SnapshotPrefixBodySpans(baseScope, tree, nil, baseProgram)
                    if Binder.ComputeDirtyPrefixMembers(
                        reusedScope,
                        tree,
                        prefixTree,
                        baseBodySpans,
                        candidate.CurrentSymbolOverlay,
                        baseProgram,
                        RecordMemberGroups,
                        out var relocated
                    ) is {} dirtyMembers {
                        candidate.dirtyBodyMembers = dirtyMembers
                        candidate.dirtyMembersOnly = true
                        candidate.relocatedBodyDiagnostics = relocated
                        return candidate
                    }
                }
            }
        }
        return nil
    }

    private func CaptureCurrentBindingOptions(resolvedReferences ReferenceResolver?) BindingOptionsSnapshot ->
    BindingOptionsSnapshot(
        References,
        References ?? resolvedReferences,
        ImplicitSystemImport,
        Nullability,
        PlatformNilChecks,
        IsLibrary,
        Optimize,
        RuntimeAsync,
        WindowsInteropTarget,
        EnableTrimAnalyzer,
        EnableAotAnalyzer,
        EnableSingleFileAnalyzer,
        SeverityOptions,
        WarnOnMissingDocumentation,
        Submission,
        RecordMemberGroups,
        assemblyName,
        PreprocessorSymbols,
        debugInformation.PathMap
    )

    private func CanReuseBoundStateFor(target Compilation) bool {
        let scopeOpts = Volatile.Read[BindingOptionsSnapshot?](&this.boundGlobalScopeOptions) ??
            Volatile.Read[BindingOptionsSnapshot?](&this.reusedGlobalScopeOptions)
        if scopeOpts != nil && !scopeOpts.Matches(target) {
            return false
        }
        if PublishedBoundProgram != nil && !MatchesBoundProgramOptions(target) {
            return false
        }
        if Volatile.Read[BoundProgram?](&this.reusedBaseProgram) != nil {
            let reusedProgOpts = Volatile.Read[BindingOptionsSnapshot?](&this.reusedBaseProgramOptions)
            if reusedProgOpts == nil || !reusedProgOpts.Matches(target) {
                return false
            }
        }
        return true
    }

    private func MatchesBoundProgramOptions(target Compilation) bool {
        let scopeOpts = Volatile.Read[BindingOptionsSnapshot?](&this.boundGlobalScopeOptions)
        let progOpts = Volatile.Read[BindingOptionsSnapshot?](&this.boundProgramOptions)
        if scopeOpts == nil || progOpts == nil {
            return false
        }
        return scopeOpts.Matches(target) && progOpts.Matches(target)
    }

    // ADR-0225 D6.6: the previous prefix compilation binds like a successor of this compilation when
    // it holds the same other trees, the same resolver and the same options. Only the prefix tree differs.
    private func CanReusePrefixBind(previous PrefixBindResult, index int32, options PrefixBindOptions) bool {
        let host = previous.Host
        if host == nil || previous.Remainder != options.Remainder || previous.HostIndex != index {
            return false
        }
        let previousTrees = previous.Compilation.SyntaxTrees
        if previousTrees.Length != SyntaxTrees.Length ||
            !object.ReferenceEquals(previousTrees[index], previous.SyntaxTree) {
            return false
        }
        for var i = 0; i < SyntaxTrees.Length; i++ {
            if i != index && !object.ReferenceEquals(previousTrees[i], SyntaxTrees[i]) {
                return false
            }
        }
        // The previous prefix compilation holds the options that its bind used; the host can have changed
        // its own since then.
        let bound = previous.Compilation
        if bound.PublishedBoundProgram != nil && !bound.MatchesBoundProgramOptions(this) {
            return false
        }
        return object.ReferenceEquals(host.References, References) &&
            bound.ImplicitSystemImport == ImplicitSystemImport &&
            bound.Nullability == Nullability &&
            bound.PlatformNilChecks == PlatformNilChecks &&
            bound.IsLibrary == IsLibrary &&
            bound.Optimize == Optimize &&
            bound.RuntimeAsync == RuntimeAsync &&
            bound.WindowsInteropTarget == WindowsInteropTarget &&
            bound.EnableTrimAnalyzer == EnableTrimAnalyzer &&
            bound.EnableAotAnalyzer == EnableAotAnalyzer &&
            bound.EnableSingleFileAnalyzer == EnableSingleFileAnalyzer &&
            object.ReferenceEquals(bound.SeverityOptions, SeverityOptions) &&
            bound.WarnOnMissingDocumentation == WarnOnMissingDocumentation &&
            bound.Submission == nil &&
            Submission == nil &&
            bound.RecordMemberGroups == RecordMemberGroups &&
            string.Equals(bound.assemblyName, assemblyName, StringComparison.Ordinal) &&
            SamePreprocessorSymbols(bound.PreprocessorSymbols, PreprocessorSymbols) &&
            bound.debugInformation.PathMap.SequenceEqual(debugInformation.PathMap)
    }

    private func SamePreprocessorSymbols(left ImmutableHashSet[string]?, right ImmutableHashSet[string]?) bool {
        if left == nil || right == nil {
            return left == nil && right == nil
        }
        return left.SetEquals(right)
    }

    // ADR-0225: the cut of the prefix tree that this compilation binds, or null.
    internal func FindPrefixCut() PrefixCut? {
        for tree in SyntaxTrees {
            if tree.Prefix is {} prefixCut {
                // #6179: a report in any tree can read a global of another tree.
                for other in SyntaxTrees {
                    prefixCut.AddTree(other)
                }
                prefixCut.ActiveCode = ConditionalCompilation
                prefixCut.DefaultPackageName = Submission?.DefaultPackageName ?? "Default"
                return prefixCut
            }
        }
        return nil
    }

    // ADR-0225: the construct that a sealed token closes. A body of a declaration reports the declaration.
    private func GetOpenConstruct(
        prefixCompilation Compilation,
        prefixTree SyntaxTree,
        getModel() -> SemanticModel,
        token SyntaxToken,
        allowFastLookup bool,
        cancellationToken CancellationToken
    ) OpenConstruct? {
        var owner = prefixTree.GetParent(token)
        if owner == nil {
            return nil
        }
        if owner is BlockStatementSyntax && prefixTree.GetParent(owner) is {} parent {
            if parent is FunctionLiteralExpressionSyntax || parent is LambdaExpressionSyntax {
                let model = getModel()
                // The semantic model does not index a function literal. A literal that initializes a local
                // gets its function and return type from the bound declaration; another literal gets neither.
                var literalReturn TypeSymbol? = nil
                var literalFunction Symbol? = nil
                if prefixTree.GetParent(parent) is VariableDeclarationSyntax declaration &&
                    model.GetBoundNode(declaration, cancellationToken) is BoundVariableDeclaration bound {
                    if bound.Initializer is BoundFunctionLiteralExpression boundLiteral {
                        literalFunction = boundLiteral.Function
                    }
                    if bound.Variable.Type is FunctionTypeSymbol functionType {
                        literalReturn = functionType.ReturnType
                    }
                }
                return OpenConstruct(parent.Kind, literalFunction, literalReturn)
            }
            if allowFastLookup &&
                TryLookupOpenConstructSymbolFast(
                    prefixCompilation,
                    prefixTree,
                    parent,
                    cancellationToken,
                    out var fastParentSymbol
                ) {
                if fastParentSymbol != nil {
                    let parentExpectedType = if fastParentSymbol is FunctionSymbol parentFn {
                        parentFn.Type
                    } else {
                        default(TypeSymbol?)
                    }
                    return OpenConstruct(parent.Kind, fastParentSymbol, parentExpectedType)
                }
            } else if getModel().GetDeclaredSymbol(parent, cancellationToken) is {} parentSymbol {
                let parentExpectedType = if parentSymbol is FunctionSymbol parentFn {
                    parentFn.Type
                } else {
                    default(TypeSymbol?)
                }
                return OpenConstruct(parent.Kind, parentSymbol, parentExpectedType)
            }
        }
        var symbol Symbol?
        if allowFastLookup &&
            TryLookupOpenConstructSymbolFast(
                prefixCompilation,
                prefixTree,
                owner,
                cancellationToken,
                out var fastOwnerSymbol
            ) {
            symbol = fastOwnerSymbol
        } else {
            symbol = getModel().GetDeclaredSymbol(owner, cancellationToken)
        }
        let expectedType = if symbol is FunctionSymbol function { function.Type } else { default(TypeSymbol?) }
        return OpenConstruct(owner.Kind, symbol, expectedType)
    }

    // Resolves the declared symbol for a member or type declaration in [`prefixTree`](paramref) without
    // building a full SemanticModel index when `IncludeScope` is false (#6426).
    private func TryLookupOpenConstructSymbolFast(
        prefixCompilation Compilation,
        prefixTree SyntaxTree,
        node SyntaxNode,
        cancellationToken CancellationToken,
        out symbol Symbol?
    ) bool {
        symbol = nil
        if !(
            node is FunctionDeclarationSyntax or
                StructDeclarationSyntax or
                InterfaceDeclarationSyntax or
                ConstructorDeclarationSyntax or
                DeinitDeclarationSyntax or
                PropertyDeclarationSyntax
        ) {
            return false
        }
        if !prefixCompilation.IsActive(node) {
            return true
        }
        if !prefixCompilation.CanUseTreeIndexFastPath {
            return false
        }
        let declarations = prefixCompilation.GetGlobalScope(cancellationToken)
        let treeIndex = declarations.GetOrBuildTreeIndex()
        let members = declarations.GetTreeMembers(prefixTree)
        using let overlayScope = prefixCompilation.EnterSymbolOverlay()
        if node is FunctionDeclarationSyntax fnDecl {
            for fn in members.Functions {
                if object.ReferenceEquals(fn.Declaration, fnDecl) {
                    symbol = prefixCompilation.MaterializeSymbolForCaller(fn)
                    return true
                }
            }
            return true
        }
        if node is StructDeclarationSyntax structDecl {
            if treeIndex.TryGetStructForPart(structDecl, out var structSym) && structSym != nil {
                symbol = prefixCompilation.MaterializeSymbolForCaller(structSym)
                return true
            }
            for s in members.Structs {
                if s.Declaration is {} decl &&
                    (
                        object.ReferenceEquals(decl, structDecl) ||
                            object.ReferenceEquals(decl.Identifier, structDecl.Identifier)
                    ) {
                    symbol = prefixCompilation.MaterializeSymbolForCaller(s)
                    return true
                }
            }
            return false
        }
        if node is InterfaceDeclarationSyntax ifaceDecl {
            if treeIndex.TryGetInterfaceForPart(ifaceDecl, out var ifaceSym) && ifaceSym != nil {
                symbol = prefixCompilation.MaterializeSymbolForCaller(ifaceSym)
                return true
            }
            for i in members.Interfaces {
                if object.ReferenceEquals(i.Declaration, ifaceDecl) ||
                    object.ReferenceEquals(i.Declaration.Identifier, ifaceDecl.Identifier) {
                    symbol = prefixCompilation.MaterializeSymbolForCaller(i)
                    return true
                }
            }
            return false
        }
        return false
    }

    // Builds a compilation over [`trees`](paramref) with this compilation's options (ADR-0212 §8).
    private func CreateSuccessor(trees ImmutableArray[SyntaxTree], shareBodyCache bool) Compilation {
        // ADR-0227 D4: a one-shot snapshot of a compilation without explicit references binds against
        // the resolver that this compilation's bind chose. A default resolver depends on the assemblies
        // that the process has loaded when it is made, so a snapshot that made its own could report
        // differently from this compilation for text that did not change, and a diagnostic delta would
        // then compare unlike things.
        var references = References
        if references == nil && !shareBodyCache {
            references = Volatile.Read[BoundGlobalScope?](&this.globalScope)?.References
        }
        let successor = Compilation(references, trees.ToArray())
        successor.ImplicitSystemImport = ImplicitSystemImport
        successor.Nullability = Nullability
        successor.PlatformNilChecks = PlatformNilChecks
        successor.IsLibrary = IsLibrary
        successor.Optimize = Optimize
        successor.RuntimeAsync = RuntimeAsync
        successor.WindowsInteropTarget = WindowsInteropTarget
        successor.EnableTrimAnalyzer = EnableTrimAnalyzer
        successor.EnableAotAnalyzer = EnableAotAnalyzer
        successor.EnableSingleFileAnalyzer = EnableSingleFileAnalyzer
        successor.SeverityOptions = SeverityOptions
        successor.PreprocessorSymbols = PreprocessorSymbols
        successor.DebugInformation = CloneDebugInformation(DebugInformation)
        successor.WarnOnMissingDocumentation = WarnOnMissingDocumentation
        successor.Logger = Logger
        successor.Submission = Submission
        successor.RecordMemberGroups = RecordMemberGroups
        successor.EmbeddedResources = EmbeddedResources
        if assemblyName != nil {
            successor.AssemblyName = assemblyName
        }
        if shareBodyCache && incrementalBodyReuse {
            successor.incrementalBodyReuse = true
            successor.bodyCache = bodyCache
        }
        return successor
    }

    /// ADR-0175 amendment (issue #4422): removes the compiler warnings that a
    /// source `@SuppressDiagnostic("GS####")` scope covers. Every
    /// (cref:EmitResult) this compilation produces is already filtered;
    /// a host that assembles diagnostics from (cref:GlobalScope) and
    /// (cref:BoundProgram) itself (the language server) calls this so it
    /// reports exactly what gsc does. A scope never suppresses an ordinary compiler error.
    /// The binder's reports on a name that the source lacks are left out too, because
    /// the parser already reports the missing name.
    /// @param diagnostics Diagnostics produced for this compilation.
    /// @returns The diagnostics that remain visible.
    func ApplySourceSuppressions(diagnostics ImmutableArray[Diagnostic]) ImmutableArray[Diagnostic] {
        if diagnostics.IsDefaultOrEmpty {
            return diagnostics
        }
        let written = WithoutMissingNameReports(diagnostics)
        var hasNonError = false
        for diagnostic in written {
            if !diagnostic.IsError || diagnostic.Descriptor?.Category == "AttributeUseSite" {
                hasNonError = true
                break
            }
        }
        if !hasNonError {
            return written
        }
        let configured = ImmutableArray.CreateBuilder[Diagnostic]()
        for diagnostic in written {
            if diagnostic.Descriptor?.Category == "AttributeUseSite" && SeverityOptions is {} options {
                if options.Apply(diagnostic) is {} effective {
                    configured.Add(effective)
                }
            } else {
                configured.Add(diagnostic)
            }
        }
        return DiagnosticSuppressions.FilterCompilerDiagnostics(configured.ToImmutable())
    }

    // Removes the binder's reports located at a name or literal that the source lacks. The place already has a syntax
    // error (GS0005 in most cases), and the parser supplies a missing token, whose empty text the binder looks up:
    // "Cannot find type .". A report on the declaration of a missing name, such as a missing `return`, waits until
    // the name is written.
    // A missing token with a fixed text (`)`, `}`) is not a name, so the reports there stay, unless a name is
    // missing at the same place, as in `f(1 + }`.
    // The parser's own reports stay as well: at the end of a file, the span of GS0005 is empty too.
    // The rule is here and not in the bag, because the binder counts its reports to choose between two bindings.
    // O(n + t) time and O(s) space for n diagnostics, s syntax diagnostics and missing names, and t nodes of the
    // files with a syntax diagnostic.
    private func WithoutMissingNameReports(diagnostics ImmutableArray[Diagnostic]) ImmutableArray[Diagnostic] {
        let syntax = HashSet[Diagnostic](SyntaxTrees.SelectMany((tree SyntaxTree) -> tree.Diagnostics.AsEnumerable()))
        let missingNames = SyntaxTrees
            .Where((tree SyntaxTree) -> !tree.Diagnostics.IsEmpty)
            .SelectMany((tree SyntaxTree) -> tree.Root.DescendantTokens())
            .Where((token SyntaxToken) -> token.IsMissing && SyntaxFacts.GetText(token.Kind) == nil)
            .Select((token SyntaxToken) -> (token.Location.Text, token.Location.Span))
            .ToHashSet()
        return diagnostics.RemoveAll(
            (d Diagnostic) -> missingNames.Contains((d.Location.Text, d.Location.Span)) && !syntax.Contains(d)
        )
    }

    /// Returns a (cref:SemanticModel) answering semantic queries for
    /// [`syntaxTree`](paramref) (ADR-0169). Models are cached per tree;
    /// the first query forces (cref:BoundProgram) and builds a lazy
    /// syntax→bound index, so repeated queries are dictionary lookups.
    /// @param syntaxTree A tree belonging to this compilation.
    /// @returns The semantic model for the tree.
    func GetSemanticModel(syntaxTree SyntaxTree) SemanticModel {
        ThrowIfDisposed()
        if !SyntaxTrees.Contains(syntaxTree) {
            throw ArgumentException("The syntax tree is not part of this compilation.", "syntaxTree")
        }
        return semanticModels.GetValue(syntaxTree, (tree SyntaxTree) -> SemanticModel(this, tree))
    }

    /// Emits a tree for this program to the specified writer.
    /// @param writer The writer.
    func EmitTree(writer TextWriter) {
        ThrowIfDisposed()
        let program = BoundProgram
        if program.Statement.Statements.Any() {
            BoundNodePrinter.WriteTo(program.Statement, writer)
        } else {
            for functionBody in program.Functions {
                if !GlobalScope.Functions.Contains(functionBody.Key) {
                    continue
                }
                functionBody.Key.WriteTo(writer)
                BoundNodePrinter.WriteTo(functionBody.Value, writer)
            }
        }
    }

    /// Compiles the current syntax tree into a compilation result. The
    /// resulting assembly is written to `{PackageName}.dll` in the
    /// current working directory.
    /// @returns An emit result.
    func Emit() EmitResult {
        ThrowIfDisposed()
        if TryCreateFreshEmitCompilation() is {} freshEmit {
            using let ownedFresh = freshEmit
            using let clearOverlay = SymbolMemberOverlayContext.Enter(nil)
            return ownedFresh.Emit()
        }
        using let overlayScope = EnterSymbolOverlay()
        // ADR-0186: see the stream-based overload.
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        let (lowered, program, diagnostics) = PrepareForEmit()
        if lowered == nil {
            return CreateEmitResult(success: false, diagnostics)
        }
        try {
            using let staged = MemoryStream()
            EmitAssembly(
                program,
                staged,
                References,
                asyncRewriteResult: lowered.AsyncRewriteResult,
                iteratorRewriteResult: lowered.IteratorRewriteResult,
                asyncIteratorRewriteResult: lowered.AsyncIteratorRewriteResult,
                debugInformation: DebugInformation,
                pdbStream: nil,
                embeddedResources: EmbeddedResources
            )
            let incompatible = CheckEmittedCoreLibraryReferences(staged)
            if !incompatible.IsEmpty {
                return CreateEmitResult(success: false, diagnostics.AddRange(incompatible))
            }
            WorkBudget.CancellationToken.ThrowIfCancellationRequested()
            using let stream = File.Create(program.PackageName + ".dll")
            staged.Position = 0
            staged.CopyTo(stream)
        } catch (ex Exception) when !(ex is OutOfMemoryException) &&
            !(ex is StackOverflowException) &&
            !(ex is OperationCanceledException) {
            if Environment.GetEnvironmentVariable("GS_DEBUG_STACK") != nil {
                Console.Error.WriteLine(ex.ToString())
            }
            let diagnostic = CreateInternalErrorDiagnostic(ex)
            let combined = diagnostics.Add(diagnostic)
            return CreateEmitResult(success: false, combined)
        }
        return CreateEmitResult(success: true, diagnostics)
    }

    /// Compiles the current syntax tree and writes the resulting assembly to
    /// [`peStream`](paramref). Useful for tests that don't want to touch
    /// the filesystem.
    /// @param peStream Destination stream for the PE bytes.
    /// @returns An emit result.
    func Emit(peStream Stream) EmitResult -> Emit(
        peStream,
        pdbStream: nil,
        refStream: nil,
        docStream: nil,
        assemblyName: nil
    )

    /// Compiles the current syntax tree and writes the resulting assembly to
    /// [`peStream`](paramref), optionally writing a Portable PDB stream
    /// to [`pdbStream`](paramref) when (cref:DebugInformation)
    /// requests a sidecar format. When [`refStream`](paramref) is
    /// supplied, also writes a metadata-only sibling assembly to it.
    /// @param peStream Destination stream for the PE bytes. May be `null` when only a reference assembly is
    /// desired.
    /// @param pdbStream Destination stream for the Portable PDB sidecar. Only consumed when
    /// (cref:DebugInformation)'s (cref:DebugInformationOptions.Format) is
    /// (cref:DebugInformationFormat.Portable). May be `null` in all other cases.
    /// @param refStream Optional destination stream for the metadata-only reference assembly.
    /// @param assemblyName Optional override for the assembly identity. When null, the entry-point package
    /// name is used.
    /// @param assemblyVersion Optional informational version string stamped as
    /// `AssemblyInformationalVersionAttribute`.
    /// @returns An emit result.
    func Emit(
        peStream Stream,
        pdbStream Stream?,
        refStream Stream?,
        assemblyName string? = nil,
        assemblyVersion string? = nil
    ) EmitResult -> Emit(peStream, pdbStream, refStream, docStream: nil, assemblyName, assemblyVersion)

    /// Compiles the current syntax tree and writes the resulting assembly to
    /// [`peStream`](paramref), optionally writing a Portable PDB stream
    /// to [`pdbStream`](paramref), a metadata-only sibling assembly to
    /// [`refStream`](paramref), and an XML documentation file to
    /// [`docStream`](paramref).
    /// @param peStream Destination stream for the PE bytes. May be `null` when only non-PE sidecars are
    /// desired.
    /// @param pdbStream Destination stream for the Portable PDB sidecar. Only consumed when
    /// (cref:DebugInformation)'s (cref:DebugInformationOptions.Format) is
    /// (cref:DebugInformationFormat.Portable).
    /// @param refStream Optional destination stream for the metadata-only reference assembly.
    /// @param docStream Optional destination stream for the XML documentation file.
    /// @param assemblyName Optional override for the assembly identity. When null, the entry-point package
    /// name is used.
    /// @param assemblyVersion Optional informational version string stamped as
    /// `AssemblyInformationalVersionAttribute`.
    /// @param targetFrameworkMoniker Optional long target framework moniker stamped as
    /// `TargetFrameworkAttribute`.
    /// @returns An emit result.
    func Emit(
        peStream Stream?,
        pdbStream Stream?,
        refStream Stream?,
        docStream Stream?,
        assemblyName string? = nil,
        assemblyVersion string? = nil,
        targetFrameworkMoniker string? = nil
    ) EmitResult {
        ThrowIfDisposed()
        let effectiveAssemblyName = assemblyName ?? AssemblyName
        AssemblyName = effectiveAssemblyName
        if TryCreateFreshEmitCompilation() is {} freshEmit {
            using let ownedFresh = freshEmit
            using let clearOverlay = SymbolMemberOverlayContext.Enter(nil)
            return ownedFresh.Emit(
                peStream,
                pdbStream,
                refStream,
                docStream,
                effectiveAssemblyName,
                assemblyVersion,
                targetFrameworkMoniker
            )
        }
        using let overlayScope = EnterSymbolOverlay()
        // ADR-0186: emit re-reads declaration nullability through
        // `NullableFlagsBuilder`, so the mode must still be installed here and
        // not only around the lazy binding properties above.
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        let (lowered, program, diagnostics) = PrepareForEmit()
        if lowered == nil {
            return CreateEmitResult(success: false, diagnostics)
        }
        try {
            using let stagedPe = MemoryStream()
            using let stagedPdb = MemoryStream()
            using let stagedReference = MemoryStream()
            using let stagedDocumentation = MemoryStream()
            if peStream != nil {
                using let measurement = CompilationMeasurements.BeginPhase("emit.implementation")
                EmitAssembly(
                    program,
                    stagedPe,
                    References,
                    effectiveAssemblyName,
                    assemblyVersion,
                    metadataOnly: false,
                    asyncRewriteResult: lowered.AsyncRewriteResult,
                    iteratorRewriteResult: lowered.IteratorRewriteResult,
                    asyncIteratorRewriteResult: lowered.AsyncIteratorRewriteResult,
                    debugInformation: DebugInformation,
                    pdbStream: if pdbStream == nil { nil } else { stagedPdb },
                    targetFrameworkMoniker: targetFrameworkMoniker,
                    embeddedResources: EmbeddedResources
                )
            }
            if refStream != nil {
                using let measurement = CompilationMeasurements.BeginPhase("emit.reference")
                // Reference assemblies never carry debug info — pass an explicit
                // None override so we don't accidentally write a CodeView entry
                // pointing at a sidecar that doesn't describe this PE.
                EmitAssembly(
                    program,
                    stagedReference,
                    References,
                    effectiveAssemblyName,
                    assemblyVersion,
                    metadataOnly: true,
                    asyncRewriteResult: lowered.AsyncRewriteResult,
                    iteratorRewriteResult: lowered.IteratorRewriteResult,
                    asyncIteratorRewriteResult: lowered.AsyncIteratorRewriteResult,
                    debugInformation: nil,
                    pdbStream: nil,
                    targetFrameworkMoniker: targetFrameworkMoniker
                )
            }
            let incompatible = CheckEmittedCoreLibraryReferences(stagedPe).AddRange(
                CheckEmittedCoreLibraryReferences(stagedReference)
            )
            if !incompatible.IsEmpty {
                return CreateEmitResult(
                    success: false,
                    diagnostics.AddRange(DeduplicateIncompatibleCoreLibraries(incompatible))
                )
            }
            if docStream != nil {
                using let measurement = CompilationMeasurements.BeginPhase("documentation.emit")
                DocumentationFileEmitter.Emit(
                    stagedDocumentation,
                    effectiveAssemblyName ?? program.PackageName,
                    program
                )
            }
            WorkBudget.CancellationToken.ThrowIfCancellationRequested()
            using let publication = CompilationMeasurements.BeginPhase("emit.publication")
            PublishArtifact(stagedPe, peStream)
            PublishArtifact(stagedPdb, pdbStream)
            PublishArtifact(stagedReference, refStream)
            PublishArtifact(stagedDocumentation, docStream)
        } catch (ex Exception) when !(ex is OutOfMemoryException) &&
            !(ex is StackOverflowException) &&
            !(ex is OperationCanceledException) {
            // 6.2 SilentEmitFailure invariant: widen the catch to all non-fatal
            // exceptions so that any emit-time failure (regardless of exception
            // type) produces a structured GS9998 diagnostic anchored at the
            // offending source construct. Previously this only caught
            // NotSupportedException and InvalidOperationException (#519).
            if Environment.GetEnvironmentVariable("GS_DEBUG_STACK") != nil {
                Console.Error.WriteLine(ex.ToString())
            }
            let diagnostic = CreateInternalErrorDiagnostic(ex)
            let combined = diagnostics.Add(diagnostic)
            return CreateEmitResult(success: false, combined)
        }
        return CreateEmitResult(success: true, diagnostics)
    }

    /// Compiles the current syntax tree and writes the resulting assembly to
    /// [`peStream`](paramref). When [`refStream`](paramref) is
    /// supplied, also writes a metadata-only sibling assembly (a reference
    /// assembly) to it.
    /// @param peStream Destination stream for the PE bytes. May be `null` when only a reference assembly is
    /// desired.
    /// @param refStream Optional destination stream for the metadata-only reference assembly.
    /// @returns An emit result.
    func Emit(peStream Stream, refStream Stream?) EmitResult -> Emit(
        peStream,
        pdbStream: nil,
        refStream,
        docStream: nil,
        assemblyName: nil
    )

    // When this compilation retains any member body or static initializer anchored to an older syntax
    // tree, bind and emit on a clean isolated successor so location-sensitive metadata/messages
    // (`PlatformCheckMessage`, sequence points, document checksums), suspension rewrites, and
    // structural adapters match a fresh compilation identically without mutating this compilation or
    // its base (#6442).
    private func TryCreateFreshEmitCompilation() Compilation? {
        if isFreshEmitCompilation || (!isForkCompilation && !isBodyOnlyReuse && ReusedGlobalScope == nil) {
            return nil
        }
        using let overlayScope = EnterSymbolOverlay()
        using let nullabilityScope = NullabilityOptions.Enter(Nullability, PlatformNilChecks)
        let program = BoundProgram
        if !Binder.HasStaleTreeBodiesForEmit(GlobalScope, program, SyntaxTrees) {
            return nil
        }
        let fresh = CreateSuccessor(SyntaxTrees, shareBodyCache: false)
        fresh.WorkBudget = WorkBudget
        fresh.isFreshEmitCompilation = true
        return fresh
    }

    // A missing lowering result marks a preparation failure.
    private func PrepareForEmit()(
        Lowered LoweredProgram?,
        Program BoundProgram,
        Diagnostics ImmutableArray[Diagnostic]
    ) {
        let parseDiagnostics = SyntaxTrees.SelectMany((st SyntaxTree) -> st.Diagnostics.AsEnumerable())
        let syntaxDiagnostics = parseDiagnostics.Concat(GlobalScope.Diagnostics).ToImmutableArray()
        var program = BoundProgram
        let allDiagnostics = DeduplicateIncompatibleCoreLibraries(
            ApplySourceSuppressions(syntaxDiagnostics.Concat(program.Diagnostics).ToImmutableArray())
        )
        if allDiagnostics.Any((d Diagnostic) -> d.IsError) {
            return (nil, program, allDiagnostics)
        }
        let interception = Intercept(program)
        program = interception.Program
        let interceptionDiagnostics = interception.Diagnostics
        let configuredDiagnostics = allDiagnostics.AddRange(interceptionDiagnostics)
        if interceptionDiagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError) {
            return (nil, program, configuredDiagnostics)
        }
        let documentationDiagnostics = ValidateDocumentation(program)
        // Issue #5767: fold each conversion of a constant floating operand to its literal before
        // capture boxing and the async and iterator rewriters replace a `const` local read with a
        // box-cell or state-machine field read that is no longer constant.
        // #6631: the type symbols hold the initializer trees the emitter reads, so the interceptor
        // replacement for them happens here, on the emit path, next to the other pass that rewrites
        // the same trees. The validation above already reported these call sites.
        InvocationInterceptorLowerer.LowerSymbolInitializers(program, GlobalScope.Functions)
        using let constantConversionPhase = CompilationMeasurements.BeginPhase("lowering.constant-conversions")
        program = ConstantConversionFolder.Lower(program)
        constantConversionPhase?.Dispose()
        // ADR-0055 / issue #368: lower interpolated strings to the
        // DefaultInterpolatedStringHandler pattern on the emit path only, before
        // the async/iterator rewriters and IL emission. The interpreter path is
        // untouched and renders the interpolation node directly.
        let effectiveReferences = References ?? GlobalScope.References ?? ReferenceResolver.Default()
        using let interpolationPhase = CompilationMeasurements.BeginPhase("lowering.interpolated-strings")
        program = InterpolatedStringHandlerLowerer.Lower(program, effectiveReferences)
        interpolationPhase?.Dispose()
        // Issue #3730: the lowering above resolves the handler surface from the
        // compilation's reference closure. Keep its targeted GS0545 safety gate
        // for an unusable resolved handler shape; a missing handler now takes
        // #3769's target-compatible String.Format fallback.
        // Deliberately scoped to GS0545: GS0519's surfacing is long-established
        // and tested, and widening this to "any error" would change it.
        if program.Diagnostics.Any(
            (d Diagnostic) -> d.Id == DiagnosticDescriptors.InterpolatedStringHandlerUnavailable.Id
        ) {
            return (nil, program, syntaxDiagnostics.Concat(program.Diagnostics).ToImmutableArray())
        }
        // Issue #452: spill side-effecting sub-expressions that sit in
        // emit-pipeline contexts which historically re-emitted them more
        // than once (compound index / property assignments, etc.). Run
        // after interpolated-string lowering and before the async /
        // iterator state machine rewriters so the spilled temps
        // participate in hoist-set computation.
        using let initializationPhase = CompilationMeasurements.BeginPhase("lowering.initialization")
        program = InitializationPlanner.Prepare(program)
        initializationPhase?.Dispose()
        using let spillPhase = CompilationMeasurements.BeginPhase("lowering.side-effects")
        program = SideEffectSpiller.Lower(program)
        spillPhase?.Dispose()
        // Issue #523: hoist captured locals/parameters into per-variable
        // box classes so function literals see writes to the variable cell
        // (Go/C# closure semantics). On the emit path, this must run after
        // side-effect spilling and before the async / iterator state-machine
        // lowerers so they see boxed captures rather than snapshots.
        // Issue #2037: thread the MLC cross-reflection-context projector so
        // box classes hoisting an imported constructed generic over an
        // enclosing type parameter don't erase it under cs2gs.
        using let capturePhase = CompilationMeasurements.BeginPhase("lowering.capture-boxing")
        program = CaptureBoxingRewriter.Lower(
            program,
            effectiveReferences.GetTypeProjector(EffectiveConsumerAssemblyName)
        )
        capturePhase?.Dispose()
        using let managedReferencePhase = CompilationMeasurements.BeginPhase("lowering.managed-references")
        program = ManagedReferenceLowerer.Lower(program, effectiveReferences)
        managedReferencePhase?.Dispose()
        // Issue #2130: after capture-boxing has introduced the closure cells
        // expression trees must reference, rewrite lambda-to-expression-tree
        // conversions into ordinary bound calls to System.Linq.Expressions
        // factory methods.
        using let expressionTreePhase = CompilationMeasurements.BeginPhase("lowering.expression-trees")
        program = ExpressionTreeLowerer.Lower(
            program,
            effectiveReferences.GetTypeProjector(EffectiveConsumerAssemblyName)
        )
        expressionTreePhase?.Dispose()
        let (lowered, loweredProgram, lowerDiagnostics) = LowerForEmit(
            program,
            effectiveReferences,
            RuntimeAsync,
            EffectiveConsumerAssemblyName,
            SyntaxTrees
        )
        if lowerDiagnostics.Any((d Diagnostic) -> d.IsError) {
            return (nil, program, lowerDiagnostics)
        }
        program = loweredProgram
        let allWarnings = configuredDiagnostics
            .Concat(documentationDiagnostics)
            .Concat(lowerDiagnostics)
            .Where((d Diagnostic) -> !d.IsError)
            .ToImmutableArray()
        return (lowered, program, allWarnings)
    }

    private func EmitAssembly(
        program BoundProgram,
        peStream Stream,
        references ReferenceResolver?,
        assemblyName string? = nil,
        assemblyVersion string? = nil,
        metadataOnly bool = false,
        asyncRewriteResult AsyncStateMachineRewriteResult? = nil,
        iteratorRewriteResult IteratorRewriteResult? = nil,
        asyncIteratorRewriteResult AsyncIteratorRewriteResult? = nil,
        debugInformation DebugInformationOptions? = nil,
        pdbStream Stream? = nil,
        targetFrameworkMoniker string? = nil,
        embeddedResources IReadOnlyList[(Name string, Data[]uint8, IsPublic bool)]? = nil
    ) {
        // Emit asks the native protocol feature-marker question once per member
        // and type; declarations are complete here, so answer each type once.
        // Every Emit overload funnels through this method.
        NativeProtocolSafety.BeginMemo()
        try {
            ReflectionMetadataEmitter.Emit(
                program,
                peStream,
                references,
                assemblyName,
                metadataOnly,
                asyncRewriteResult,
                iteratorRewriteResult,
                asyncIteratorRewriteResult,
                debugInformation,
                pdbStream,
                assemblyVersion,
                targetFrameworkMoniker,
                embeddedResources,
                Optimize,
                WorkBudget,
                RuntimeAsync
            )
        } finally {
            NativeProtocolSafety.EndMemo()
        }
    }

    // Catch assembly references emitted without a selected source symbol.
    private func CheckEmittedCoreLibraryReferences(staged MemoryStream) ImmutableArray[Diagnostic] {
        if staged.Length == 0 ||
            (References ?? GlobalScope.References) is not{ChecksImplementationCoreReferences: true} references {
            return ImmutableArray[Diagnostic].Empty
        }
        staged.Position = 0
        using let pe = PEReader(staged, PEStreamOptions.LeaveOpen)
        let reader = pe.GetMetadataReader()
        let diagnostics = DiagnosticBag()
        for handle in reader.AssemblyReferences {
            let name = reader.GetString(reader.GetAssemblyReference(handle).Name)
            if references.GetIncompatibleCoreLibrary(name, EffectiveConsumerAssemblyName) is {} library {
                diagnostics.ReportIncompatibleCoreLibrary(default(TextLocation), library)
            }
        }
        return diagnostics.ToImmutableArray()
    }

    private func CreateEmitResult(success bool, diagnostics ImmutableArray[Diagnostic]) EmitResult {
        // #6177: a diagnostic that no earlier pipeline stamped comes from lowering or emit.
        Diagnostic.StampPhase(diagnostics, DiagnosticPhase.Emit)
        return EmitResult(success, ApplySourceSuppressions(diagnostics))
    }

    private func PublishArtifact(staged MemoryStream, destination Stream?) {
        if destination != nil && staged.Length > 0 {
            staged.Position = 0
            staged.CopyTo(destination)
        }
    }

    /// Bundle holding the results of the lowering pipeline passes.
    private class LoweredProgram {
        init(
            asyncRewriteResult AsyncStateMachineRewriteResult,
            iteratorRewriteResult IteratorRewriteResult,
            asyncIteratorRewriteResult AsyncIteratorRewriteResult
        ) {
            AsyncRewriteResult = asyncRewriteResult
            IteratorRewriteResult = iteratorRewriteResult
            AsyncIteratorRewriteResult = asyncIteratorRewriteResult
        }

        prop AsyncRewriteResult AsyncStateMachineRewriteResult {
            get;
        }

        prop IteratorRewriteResult IteratorRewriteResult {
            get;
        }

        prop AsyncIteratorRewriteResult AsyncIteratorRewriteResult {
            get;
        }
    }

    shared {
        /// Clears process-wide symbol, metadata, reflection, and reference-index caches (#6275).
        /// @remarks Most hosts do not need this method because weak symbol and reflection caches
        /// reclaim entries automatically when compilations and resolvers are dropped. Call it only
        /// when no compilation or (cref:SemanticModel) is actively running to reclaim bounded
        /// process-wide reference byte and index caches.
        func ClearProcessCaches() {
            ReferenceResolver.ClearAllProcessCaches()
        }

        /// Creates a GS9998 diagnostic for an unexpected compiler exception.
        /// @param ex The exception that escaped the compiler pipeline.
        /// @returns A diagnostic anchored at an (cref:EmitDiagnosticException) source
        /// node when available; otherwise a location-less diagnostic.
        func CreateInternalErrorDiagnostic(ex Exception) Diagnostic {
            ArgumentNullException.ThrowIfNull(ex, paramName: "ex")
            var anchoredException EmitDiagnosticException? = nil
            var rootEx = ex
            var current Exception? = ex
            while current != nil {
                rootEx = current
                if current is EmitDiagnosticException{Anchor: not nil} emitException {
                    anchoredException = emitException
                }
                current = current.InnerException
            }
            let anchor SyntaxNode? = anchoredException?.Anchor
            let location = if anchor == nil {
                default(TextLocation)
            } else {
                TextLocation(anchor.SyntaxTree.Text, anchor.Span)
            }
            // Issue #3755: an emit failure that already knows which diagnostic it
            // is — today only GS0546, "the referenced target framework does not
            // declare a member this construct lowers onto" — reports as itself.
            // Dressing a property of the user's reference closure up as GS9998
            // ("internal compiler error") would tell the user to file a bug when
            // the actionable fix is to reference the framework or package that
            // declares the member. The scan walks the whole inner chain because
            // the emit pipeline wraps failures as it unwinds.
            var withId Exception? = ex
            while withId != nil {
                if withId is EmitDiagnosticException{DiagnosticId: {} id} identified {
                    let identifiedLocation = if identified.Anchor == nil {
                        location
                    } else {
                        TextLocation(identified.Anchor.SyntaxTree.Text, identified.Anchor.Span)
                    }
                    return Diagnostic(identifiedLocation, id, DiagnosticSeverity.Error, identified.Message)
                }
                withId = withId.InnerException
            }
            let typeName = rootEx.GetType().Name
            let message = "$typeName: ${rootEx.Message}"
            return Diagnostic(location, "GS9998", DiagnosticSeverity.Error, message)
        }

        /// The canonical async/iterator lowering pipeline. Runs all rewriter
        /// passes in the correct order and gates unsupported constructs via
        /// (cref:Lowering.Async.AsyncEmitPrecheck).
        /// @remarks Ordering: the rewriters run first because
        /// (cref:Lowering.Async.AsyncEmitPrecheck.Check) inspects
        /// (cref:FunctionSymbol.StateMachineType) which is populated by
        /// (cref:Lowering.Async.AsyncStateMachineRewriter.Rewrite). The
        /// precheck cannot move before the rewriters without losing the ability
        /// to distinguish successfully-lowered async methods from those that
        /// failed builder resolution.
        private func LowerForEmit(
            program BoundProgram,
            references ReferenceResolver?,
            runtimeAsync bool,
            consumerAssemblyName string?,
            syntaxTrees ImmutableArray[SyntaxTree]
        )(Lowered LoweredProgram, Program BoundProgram, Diagnostics ImmutableArray[Diagnostic]) {
            var program = program
            var runtimeAsyncCapabilities RuntimeAsyncCapabilities? = nil
            if runtimeAsync {
                runtimeAsyncCapabilities = RuntimeAsyncCapabilities.TryProbe(references, consumerAssemblyName)
                if runtimeAsyncCapabilities == nil {
                    let location = FindRuntimeAsyncDiagnosticLocation(program, syntaxTrees)
                    let bag = DiagnosticBag()
                    bag.ReportRuntimeAsyncUnsupportedByTargetFramework(location)
                    let emptyLowered = LoweredProgram(
                        AsyncStateMachineRewriteResult(program, ImmutableArray[AsyncStateMachinePlan].Empty),
                        IteratorRewriteResult(program, ImmutableArray[IteratorStateMachinePlan].Empty),
                        AsyncIteratorRewriteResult(program, ImmutableArray[AsyncIteratorPlan].Empty)
                    )
                    return (emptyLowered, program, bag.ToImmutableArray())
                }
            }
            // Run the rewriter passes.
            // Issue #1467: route base.M() calls inside async/iterator bodies through
            // synthesized non-virtual forwarders BEFORE the state-machine rewriters,
            // so the hoisted `<>4__this` receiver never reaches a non-virtual base
            // call (ilverify ThisMismatch).
            using let baseCallPhase = CompilationMeasurements.BeginPhase("lowering.base-calls")
            program = BaseCallForwarderRewriter.Rewrite(program, runtimeAsyncCapabilities)
            baseCallPhase?.Dispose()
            using let asyncPhase = CompilationMeasurements.BeginPhase("lowering.async")
            let asyncRewriteResult = AsyncStateMachineRewriter.Rewrite(program, references, runtimeAsyncCapabilities)
            asyncPhase?.Dispose()
            using let iteratorPhase = CompilationMeasurements.BeginPhase("lowering.iterators")
            let iteratorRewriteResult = IteratorRewriter.Rewrite(program)
            iteratorPhase?.Dispose()
            using let asyncIteratorPhase = CompilationMeasurements.BeginPhase("lowering.async-iterators")
            let asyncIteratorRewriteResult = AsyncIteratorRewriter.Rewrite(program, references)
            asyncIteratorPhase?.Dispose()
            let signatureDiagnostics = DiagnosticBag()
            for plan in asyncRewriteResult.StateMachines {
                AsyncEmitPrecheck.CheckStateMachineSignature(plan.KickoffMethod, signatureDiagnostics)
            }
            for plan in iteratorRewriteResult.Plans {
                AsyncEmitPrecheck.CheckStateMachineSignature(plan.Function, signatureDiagnostics)
            }
            for plan in asyncIteratorRewriteResult.Plans {
                AsyncEmitPrecheck.CheckStateMachineSignature(plan.Function, signatureDiagnostics)
            }
            AsyncEmitPrecheck.CheckAsyncLiteralSignatures(program, signatureDiagnostics)
            // Gate: fail fast on unsupported async constructs after lowering.
            // This runs after the rewriters because it inspects StateMachineType
            // which is set during AsyncStateMachineRewriter.Rewrite.
            // Binder errors return before lowering; only lowerer-added errors can reach this gate.
            let diagnostics = program
                .Diagnostics
                .Where((d Diagnostic) -> d.IsError)
                .Concat(AsyncEmitPrecheck.Check(program))
                .Concat(signatureDiagnostics.ToImmutableArray())
                .ToImmutableArray()
            let lowered = LoweredProgram(asyncRewriteResult, iteratorRewriteResult, asyncIteratorRewriteResult)
            return (lowered, program, diagnostics)
        }

        private func FindRuntimeAsyncDiagnosticLocation(
            program BoundProgram,
            syntaxTrees ImmutableArray[SyntaxTree]
        ) TextLocation {
            for pair in BoundProgramOrder.Functions(program) {
                if pair.Key.IsAsync && pair.Key.Declaration is {} decl {
                    return decl.AsyncModifier?.Location ?? decl.Identifier.Location
                }
            }
            if !syntaxTrees.IsDefaultOrEmpty {
                return TextLocation(syntaxTrees[0].Text, TextSpan(0, 0))
            }
            return default(TextLocation)
        }

        // The metadata name the emitter gives a declared type (TypeDefEmitter): package and dot, or the
        // enclosing type's name and `+`, then the name with the arity the type declares itself.
        private func MetadataNameMatches(symbol TypeSymbol, name string) bool -> string.Equals(
            GetMetadataName(symbol),
            name,
            StringComparison.Ordinal
        )

        private func GetMetadataName(symbol TypeSymbol) string? {
            var packageName string? = nil
            var simpleName string? = nil
            if symbol is StructSymbol declaredStruct {
                packageName = declaredStruct.PackageName
                let ownArity = if declaredStruct.Declaration == nil {
                    declaredStruct.TypeParameters.Length
                } else {
                    declaredStruct.Declaration!!.TypeParameterList?.Parameters.Count ?? 0
                }
                simpleName = if ownArity == 0 {
                    declaredStruct.Name
                } else {
                    declaredStruct.Name + "`" + ownArity.ToString(CultureInfo.InvariantCulture)
                }
            } else if symbol is EnumSymbol declaredEnum {
                packageName = declaredEnum.PackageName
                // The emitter writes an enum's plain name even inside a generic type.
                simpleName = declaredEnum.Name
            } else if symbol is InterfaceSymbol declaredInterface {
                packageName = declaredInterface.PackageName
                simpleName = TypeDefEmitter.MangleGenericName(declaredInterface.Name, declaredInterface.TypeParameters)
            } else if symbol is DelegateTypeSymbol declaredDelegate {
                packageName = declaredDelegate.PackageName
                simpleName = TypeDefEmitter.MangleGenericName(declaredDelegate.Name, declaredDelegate.TypeParameters)
            }
            if simpleName == nil {
                return nil
            }
            if symbol.ContainingType is {} enclosing {
                let enclosingName = GetMetadataName(enclosing)
                return if enclosingName == nil { default(string?) } else { enclosingName + "+" + simpleName }
            }
            return if string.IsNullOrEmpty(packageName) { simpleName } else { packageName + "." + simpleName }
        }

        private func CloneDebugInformation(source DebugInformationOptions?) DebugInformationOptions {
            if source == nil {
                return DebugInformationOptions()
            }
            return DebugInformationOptions{
                Format: source.Format,
                PdbFilePath: source.PdbFilePath,
                SourceLinkFilePath: source.SourceLinkFilePath,
                Deterministic: source.Deterministic,
                DeterministicSourcePaths: source.DeterministicSourcePaths,
                PathMap: source.PathMap,
                EmbedAllSources: source.EmbedAllSources
            }
        }
    }
}
