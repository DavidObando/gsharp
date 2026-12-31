// <copyright file="ProjectState.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.Linq
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import SystemObject = System.Object
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Text
import System.Collections.Immutable
import System.Security.Cryptography
import System.Text
import System.Threading

/// Represents the state of a single GSharp project, holding all source files
/// and producing a unified (cref:Compilation) from them.
open class ProjectState {
    private let compilationLock object = SystemObject()
    private let syntaxTrees ConcurrentDictionary[string, SyntaxTree] = ConcurrentDictionary[string, SyntaxTree](
        StringComparer.OrdinalIgnoreCase
    )
    private let timeProvider TimeProvider
    private let ownerWorkspace WorkspaceState?

    private var compilation Compilation?
    private var compilationHolder RetirableCompilation?
    // Tracks superseded cached compilations and throwaway snapshot compilations so eviction and
    // project retirement dispose their Compilation.semanticModels tables once active leases end
    // (issue #6326).
    private let trackedCompilations List[RetirableCompilation] = List[RetirableCompilation]()
    // ADR-0212 §8: the lifetime token of `compilation`. The project cancels it when a successor replaces the
    // compilation, which releases every waiter on a build nobody wants.
    private var compilationLifetime CancellationTokenSource?
    private var isDirty bool = true
    private var references IReadOnlyList[string] = Array.Empty[string]()
    private var targetingPacks IReadOnlyList[string] = Array.Empty[string]()
    private var bootstrappedTargetingPacks IReadOnlyList[string] = Array.Empty[string]()
    private var targetingPackManifestStamps IReadOnlyList[string] = Array.Empty[string]()
    private var referenceSourcePath string?
    private var referenceSourceMtimeUtc DateTime = DateTime.MinValue
    private var conditionalSymbols HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private var trimAnalyzer bool = false
    private var windowsInteropTarget bool = false
    private var nextReferenceDiscoveryUtc DateTime = DateTime.MinValue
    private var assemblyName string?
    private var cachedResolver RetirableReferenceResolver?
    private var resolverReferences IReadOnlyList[string]?
    private var resolverTargetingPacks IReadOnlyList[string]?
    private var retired bool
    private var activeLeases int64 = 0
    private var hasBoundStateHint int32 = 0
    private var lastAccessTimestamp int64
    private var lastAccessOrder int64
    private var gsAnalyzerSourceMtimeUtc DateTime = DateTime.MinValue
    // ADR-0227 D2: the built-in code-fix providers and the providers of the project's analyzer
    // assemblies, loaded with the analyzers.
    private var cachedCodeFixRegistry CodeFixRegistry?
    private var cachedGsAnalyzers ImmutableArray[GSharpDiagnosticAnalyzer] = ImmutableArray[
        GSharpDiagnosticAnalyzer
    ].Empty
    private var gsAnalyzerLoadDiagnostics ImmutableArray[GSharp.Core.CodeAnalysis.Diagnostic] = ImmutableArray[
        GSharp.Core.CodeAnalysis.Diagnostic
    ].Empty
    private var gsAnalyzerSeverityOptions DiagnosticSeverityOptions = DiagnosticSeverityOptions.Default

    /// Initializes a new instance of the (cref:ProjectState) class.
    /// @param projectFilePath Absolute path to the `.gsproj` file.
    init(projectFilePath string) {
        ProjectFilePath = projectFilePath ?? throw ArgumentNullException("projectFilePath")
        ProjectDirectory = Path.GetDirectoryName(Path.GetFullPath(projectFilePath)) ?? string.Empty
        timeProvider = TimeProvider.System
        ownerWorkspace = nil
        lastAccessTimestamp = timeProvider.GetTimestamp()
        lastAccessOrder = NextAccessOrder()
    }

    internal init(projectFilePath string, timeProvider TimeProvider?, ownerWorkspace WorkspaceState?) {
        ProjectFilePath = projectFilePath ?? throw ArgumentNullException("projectFilePath")
        ProjectDirectory = Path.GetDirectoryName(Path.GetFullPath(projectFilePath)) ?? string.Empty
        this.timeProvider = timeProvider ?? TimeProvider.System
        this.ownerWorkspace = ownerWorkspace
        lastAccessTimestamp = this.timeProvider.GetTimestamp()
        lastAccessOrder = NextAccessOrder()
    }

    /// Gets the absolute path to the `.gsproj` file.
    prop ProjectFilePath string {
        get;
    }

    /// Gets the directory containing the project file.
    prop ProjectDirectory string {
        get;
    }

    /// Gets or sets the project's effective `AssemblyName` — the basename
    /// (without extension) of the output DLL the SDK emits for this project.
    /// Defaults to `null` for projects constructed without discovery (e.g.
    /// the implicit project for loose files and most unit-test scaffolding);
    /// (cref:WorkspaceInitializer) populates it for every project parsed
    /// out of a `.gsproj`. Cross-project Go-to-Definition consults this
    /// via (cref:WorkspaceState.TryGetProjectByOutputAssembly). Every
    /// (cref:Compilation) this project builds carries it as
    /// (cref:Compilation.AssemblyName), so `InternalsVisibleTo` friendship is
    /// evaluated against the same consumer name `gsc` receives (ADR-0212 S6b).
    /// A null, empty, or whitespace name leaves the compilation's name unset,
    /// which grants no friendship. Changing the name rebuilds the compilation.
    prop AssemblyName string? {
        get -> assemblyName
        set {
            var detached RetirableReferenceResolver? = nil
            lock compilationLock {
                if !string.Equals(assemblyName, value, StringComparison.Ordinal) {
                    assemblyName = value
                    Invalidate()
                    // The resolver carries the consumer name for friend checks, and a successor copies its
                    // predecessor's name. So a new name retires the cached compilation (the next GetCompilation
                    // binds from scratch, even when the project has no references and so no resolver) and
                    // retires the resolver (issue #6325).
                    DetachCurrentCompilation_NoLock()
                    detached = DetachResolver_NoLock()
                }
            }
            detached?.Retire()
        }
    }

    /// Gets a value indicating whether this project has been retired from its workspace.
    internal prop IsRetired bool -> Volatile.Read(&retired)

    /// Gets the number of active compilation leases currently pinning this project.
    internal prop ActiveLeases int64 -> Interlocked.Read(&activeLeases)

    /// Gets a value indicating whether at least one compilation lease is currently active.
    internal prop HasActiveLeases bool -> Interlocked.Read(&activeLeases) > 0

    /// Gets the monotonic clock timestamp of the most recent access to this project.
    internal prop LastAccessTimestamp int64 -> Interlocked.Read(&lastAccessTimestamp)

    /// Gets the monotonic sequence number of the most recent access for deterministic LRU ordering.
    internal prop LastAccessOrder int64 -> Interlocked.Read(&lastAccessOrder)

    /// Gets a value indicating whether this project currently retains bound compilation,
    /// reference-resolver, or analyzer state (issue #6326).
    internal prop HasBoundState bool {
        get {
            lock compilationLock {
                return HasBoundState_NoLock()
            }
        }
    }

    /// Gets the active resolver holder for lifetime verification tests.
    internal prop CurrentResolverHolder RetirableReferenceResolver? {
        get {
            lock compilationLock {
                return cachedResolver
            }
        }
    }

    /// Gets or sets the project's effective `RootNamespace` (ADR-0142,
    /// issue #2200), parsed from the `.gsproj` by (cref:ProjectDiscovery)
    /// (falling back to (cref:AssemblyName) when undeclared, matching
    /// MSBuild). Used as the base namespace when the language server regenerates
    /// a `.resx`'s codebehind class on save.
    prop RootNamespace string?

    /// Gets or sets the project's target framework moniker (e.g. `net10.0`),
    /// parsed from the `.gsproj` by (cref:ProjectDiscovery). Surfaced to
    /// the VS Code Test Explorer so discovered tests can be grouped under a
    /// `<project> (<tfm>)` node. May be `null` or empty when the
    /// project was constructed without discovery or declares no target framework.
    prop TargetFramework string?

    /// Gets the set of source file paths currently in this project.
    prop SourceFiles IReadOnlyCollection[string] -> syntaxTrees.Keys.ToList()

    /// Gets or sets the list of referenced project file paths.
    private var _projectReferences IReadOnlyList[string] = Array.Empty[string]()

    prop ProjectReferences IReadOnlyList[string] {
        get {
            return _projectReferences
        }
        set {
            _projectReferences = value
        }
    }

    /// Gets or sets the list of assembly reference paths (NuGet packages,
    /// transitive dependencies, and the ref-assemblies of non-G# project
    /// references) that imports in this project's sources resolve against.
    /// Typically populated from the MSBuild-emitted `.rsp` file via
    /// (cref:ProjectDiscovery.DiscoverProject(string)).
    prop References IReadOnlyList[string] {
        get -> references
        set {
            let next = value ?? Array.Empty[string]()
            var detached RetirableReferenceResolver? = nil
            lock compilationLock {
                if !ReferenceListsEqual(references, next) {
                    references = next
                    Invalidate()
                    DetachCurrentCompilation_NoLock()
                    detached = DetachResolver_NoLock()
                }
            }
            detached?.Retire()
        }
    }

    /// Gets or sets the targeting-pack roots (`/targetingpack:`) that MSBuild resolved
    /// for this project (ADR-0208 A5, #6371).
    prop TargetingPacks IReadOnlyList[string] {
        get -> targetingPacks
        set {
            let next = value ?? Array.Empty[string]()
            var detached RetirableReferenceResolver? = nil
            lock compilationLock {
                if !ReferenceListsEqual(targetingPacks, next) {
                    targetingPacks = next
                    bootstrappedTargetingPacks = Array.Empty[string]()
                    targetingPackManifestStamps = ComputeTargetingPackManifestStamps(next)
                    Invalidate()
                    DetachCurrentCompilation_NoLock()
                    detached = DetachResolver_NoLock()
                }
            }
            detached?.Retire()
        }
    }

    /// Gets or sets the absolute path to the `.rsp` file the references
    /// were parsed from. The file's last-write time is polled on each
    /// (cref:GetCompilation) call so that a fresh build invalidates the
    /// cached (cref:ReferenceResolver) automatically.
    prop ReferenceSourcePath string? {
        get -> referenceSourcePath
        set {
            lock compilationLock {
                if !string.Equals(referenceSourcePath, value, StringComparison.Ordinal) {
                    SetConditionalSymbols_NoLock(HashSet[string](StringComparer.Ordinal))
                    SetTrimAnalyzer_NoLock(false)
                    SetWindowsInteropTarget_NoLock(false)
                }
                referenceSourcePath = value
                referenceSourceMtimeUtc = DateTime.MinValue
            }
        }
    }

    /// Adds or updates a source file in the project. When the supplied text is
    /// byte-identical to the cached tree's source, the call is a no-op and
    /// returns the existing tree; this preserves the cached
    /// (cref:Compilation) (and its lazily-bound `GlobalScope` /
    /// `BoundProgram`) across LSP requests that re-issue the same
    /// in-memory buffer (e.g. successive diagnostic / hover pulls).
    /// @param filePath Absolute path to the `.gs` file.
    /// @param text The current text content of the file.
    /// @param rawBytes Original file bytes, when loaded from disk rather than an editor buffer.
    /// @returns The parsed (cref:SyntaxTree).
    func UpdateFile(filePath string, text string, rawBytes []?uint8 = nil) SyntaxTree {
        lock compilationLock {
            MarkAccessed()
            let key = NormalizePath(filePath)
            if syntaxTrees.TryGetValue(key, out var existing) &&
                existing.Text?.FileName == filePath &&
                existing.Text.ToString() == text &&
                (
                    if rawBytes == nil {
                        !HasRawByteEncodingDiagnostic(existing) || existing.Text.RawBytes == nil
                    } else {
                        existing.Text.RawBytes is {} existingRaw && rawBytes.SequenceEqual(existingRaw)
                    }
                ) {
                return existing
            }
            let sourceText = SourceText.From(text, filePath, rawBytes)
            let tree = SyntaxTree.Parse(sourceText)
            syntaxTrees[key] = tree
            Invalidate()
            return tree
        }
    }

    /// Adds a source file by reading it from disk.
    /// @param filePath Absolute path to the `.gs` file.
    /// @returns The parsed (cref:SyntaxTree), or null if the file could not be read.
    func AddFileFromDisk(filePath string) SyntaxTree? {
        try {
            let source = SourceText.Load(filePath)
            lock compilationLock {
                let key = NormalizePath(filePath)
                if syntaxTrees.TryGetValue(key, out var existing) &&
                    existing.Text?.FileName == filePath &&
                    existing.Text.ToString() == source.ToString() &&
                    existing.Text.RawBytes is {} existingRaw &&
                    source.RawBytes is {} incomingRaw &&
                    incomingRaw.SequenceEqual(existingRaw) {
                    return existing
                }
                let tree = SyntaxTree.Parse(source)
                syntaxTrees[key] = tree
                Invalidate()
                return tree
            }
        } catch (IOException) {
            return nil
        } catch (UnauthorizedAccessException) {
            // An unreadable file (permissions) shouldn't abort loading the rest of the project.
            return nil
        }
    }

    /// Removes a source file from the project.
    /// @param filePath Absolute path to the `.gs` file.
    /// @returns True if the file was found and removed.
    func RemoveFile(filePath string) bool {
        lock compilationLock {
            if syntaxTrees.TryRemove(NormalizePath(filePath), out _) {
                Invalidate()
                return true
            }
            return false
        }
    }

    /// Reconciles a source file in this project with its on-disk content (issue #6324).
    /// Reloads the file when on-disk text or raw bytes differ from the cached tree, or removes it
    /// when the file does not exist on disk.
    /// @param filePath Absolute path to the `.gs` file.
    /// @param removed True when the file was removed because it does not exist on disk.
    /// @returns True when the project's syntax tree set changed.
    func ReconcileFileWithDisk(filePath string, out removed bool) bool {
        removed = false
        let key = NormalizePath(filePath)
        lock compilationLock {
            if Volatile.Read(&retired) || !syntaxTrees.ContainsKey(key) {
                return false
            }
        }
        // Read disk outside compilationLock so file I/O does not block concurrent readers.
        var loaded SourceText? = nil
        var missingOnDisk = false
        try {
            loaded = SourceText.Load(filePath)
        } catch (FileNotFoundException) {
            missingOnDisk = true
        } catch (DirectoryNotFoundException) {
            missingOnDisk = true
        } catch (IOException) {
            if !File.Exists(filePath) {
                missingOnDisk = true
            } else {
                return false
            }
        } catch (UnauthorizedAccessException) {
            if !File.Exists(filePath) {
                missingOnDisk = true
            } else {
                return false
            }
        }
        lock compilationLock {
            if Volatile.Read(&retired) || !syntaxTrees.TryGetValue(key, out var existing) {
                return false
            }
            if missingOnDisk {
                if syntaxTrees.TryRemove(key, out _) {
                    DetachCurrentCompilation_NoLock()
                    Invalidate()
                    removed = true
                    return true
                }
                return false
            }
            let loadedSource SourceText? = loaded
            if loadedSource == nil {
                return false
            }
            let text = loadedSource.ToString()
            let rawBytes = loadedSource.RawBytes
            if existing.Text?.FileName == filePath &&
                existing.Text.ToString() == text &&
                (
                    if rawBytes == nil {
                        existing.Text.RawBytes == nil || !HasRawByteEncodingDiagnostic(existing)
                    } else {
                        existing.Text.RawBytes != nil && rawBytes.SequenceEqual(existing.Text.RawBytes)
                    }
                ) {
                return false
            }
            syntaxTrees[key] = SyntaxTree.Parse(loadedSource)
            // Drop the cached compilation immediately so unsaved syntax trees and bound state
            // are not retained after didClose.
            DetachCurrentCompilation_NoLock()
            Invalidate()
            return true
        }
    }

    /// Retires this project, dropping its cached compilation, trees, and analyzers and scheduling
    /// safe disposal of its (cref:Compilation)s and (cref:ReferenceResolver) once in-flight leases
    /// complete (issues #6325, #6326).
    func Retire() {
        var compilationsToRetire List[RetirableCompilation] = List[RetirableCompilation]()
        var detached RetirableReferenceResolver? = nil
        lock compilationLock {
            Volatile.Write(&retired, true)
            RetireCompilation_NoLock()
            compilationsToRetire = DrainCompilationsToRetire_NoLock()
            detached = DetachResolver_NoLock()
            bootstrappedTargetingPacks = Array.Empty[string]()
            targetingPackManifestStamps = Array.Empty[string]()
            cachedCodeFixRegistry = nil
            cachedGsAnalyzers = ImmutableArray[GSharpDiagnosticAnalyzer].Empty
            gsAnalyzerLoadDiagnostics = ImmutableArray[GSharp.Core.CodeAnalysis.Diagnostic].Empty
            gsAnalyzerSeverityOptions = DiagnosticSeverityOptions.Default
            gsAnalyzerSourceMtimeUtc = DateTime.MinValue
            syntaxTrees.Clear()
            isDirty = true
            Volatile.Write(&hasBoundStateHint, 0)
        }
        RetireCompilations(compilationsToRetire)
        detached?.Retire()
    }

    /// Records an access to this project so idle and LRU eviction track recent activity
    /// (issue #6326). Publishes a monotonically non-decreasing timestamp before advancing the
    /// access order so readers that capture order then timestamp never pair a stale timestamp
    /// with a newer order.
    internal func MarkAccessed() {
        let now = timeProvider.GetTimestamp()
        while true {
            let current = Interlocked.Read(&lastAccessTimestamp)
            if now <= current {
                break
            }
            if Interlocked.CompareExchange(&lastAccessTimestamp, now, current) == current {
                break
            }
        }
        Interlocked.Exchange(&lastAccessOrder, NextAccessOrder())
    }

    internal func ReleaseLease() {
        Interlocked.Decrement(&activeLeases)
    }

    /// Nonblocking check for whether this project currently retains bound state (issue #6326).
    /// When `compilationLock` is held by another thread, returns `false` immediately without
    /// blocking and populates [`hasBoundState`](paramref) with the last published hint so callers
    /// can skip busy projects without stalling `trimLock`.
    internal func TryGetBoundStateNonBlocking(out hasBoundState bool) bool {
        if !Monitor.TryEnter(compilationLock) {
            hasBoundState = !Volatile.Read(&retired) && Volatile.Read(&hasBoundStateHint) != 0
            return false
        }
        try {
            hasBoundState = !Volatile.Read(&retired) && HasBoundState_NoLock()
            Volatile.Write(&hasBoundStateHint, if hasBoundState { 1 } else { 0 })
            return true
        } finally {
            Monitor.Exit(compilationLock)
        }
    }

    /// Evicts cached bound compilation, reference-resolver, and analyzer state while keeping
    /// lightweight project metadata and syntax trees so the project re-hydrates transparently
    /// on the next request (issue #6326).
    /// @param expectedAccessOrder When supplied, cancels eviction if the project was accessed
    /// more recently than the caller's snapshot.
    /// @returns True when bound state was evicted; false when the project is retired, has
    /// active compilation leases, was accessed more recently, or holds no bound state.
    internal func TryEvictBoundState(expectedAccessOrder int64? = nil) bool {
        let compilationsToRetire = List[RetirableCompilation]()
        let resolversToRetire = List[RetirableReferenceResolver]()
        let evicted = TryDetachBoundStateForEviction(
            expectedAccessOrder,
            nonBlocking: false,
            compilationsToRetire,
            resolversToRetire
        )
        if evicted {
            RetireCompilations(compilationsToRetire)
            RetireResolvers(resolversToRetire)
        }
        return evicted
    }

    /// Nonblocking counterpart to (cref:TryEvictBoundState) used by workspace trim sweeps so
    /// busy projects are skipped without blocking `trimLock`, and callers can run disposal
    /// outside `trimLock` (issue #6326).
    /// @param expectedAccessOrder When supplied, cancels eviction if the project was accessed
    /// more recently than the caller's snapshot.
    /// @param shouldSkipEviction Optional lock-free predicate re-evaluated under `compilationLock`
    /// before detaching bound state (for example, to detect an already-open file whose tree was
    /// inserted concurrently before ownership registration completed).
    /// @param compilationsToRetire Receives detached compilations to retire after releasing locks.
    /// @param resolversToRetire Receives detached resolvers to retire after releasing locks.
    internal func TryDetachBoundStateForEvictionNonBlocking(
        expectedAccessOrder int64?,
        compilationsToRetire List[RetirableCompilation],
        resolversToRetire List[RetirableReferenceResolver],
        shouldSkipEviction(() -> bool)? = nil
    ) bool -> TryDetachBoundStateForEviction(
        expectedAccessOrder,
        nonBlocking: true,
        compilationsToRetire,
        resolversToRetire,
        shouldSkipEviction
    )

    private func TryDetachBoundStateForEviction(
        expectedAccessOrder int64?,
        nonBlocking bool,
        compilationsToRetire List[RetirableCompilation],
        resolversToRetire List[RetirableReferenceResolver],
        shouldSkipEviction(() -> bool)? = nil
    ) bool {
        if nonBlocking {
            if !Monitor.TryEnter(compilationLock) {
                return false
            }
        } else {
            Monitor.Enter(compilationLock)
        }
        try {
            if Volatile.Read(&retired) || Interlocked.Read(&activeLeases) > 0 {
                return false
            }
            if expectedAccessOrder is int64 expected && Interlocked.Read(&lastAccessOrder) != expected {
                return false
            }
            if shouldSkipEviction != nil && shouldSkipEviction() {
                return false
            }
            if !HasBoundState_NoLock() {
                Volatile.Write(&hasBoundStateHint, 0)
                return false
            }
            RetireCompilation_NoLock()
            let drained = DrainCompilationsToRetire_NoLock()
            for holder in drained {
                compilationsToRetire.Add(holder)
            }
            CollectDetachedResolver_NoLock(resolversToRetire)
            cachedCodeFixRegistry = nil
            cachedGsAnalyzers = ImmutableArray[GSharpDiagnosticAnalyzer].Empty
            gsAnalyzerLoadDiagnostics = ImmutableArray[GSharp.Core.CodeAnalysis.Diagnostic].Empty
            gsAnalyzerSeverityOptions = DiagnosticSeverityOptions.Default
            gsAnalyzerSourceMtimeUtc = DateTime.MinValue
            isDirty = true
            Volatile.Write(&hasBoundStateHint, 0)
            return true
        } finally {
            Monitor.Exit(compilationLock)
        }
    }

    /// Returns whether the project contains the given file.
    /// @param filePath Absolute path to check.
    /// @returns True if the file is part of this project.
    func ContainsFile(filePath string) bool {
        return syntaxTrees.ContainsKey(NormalizePath(filePath))
    }

    /// Gets the (cref:SyntaxTree) for a given file in this project.
    /// @param filePath Absolute path to the `.gs` file.
    /// @param tree The syntax tree if found.
    /// @returns True if the file exists in the project.
    func TryGetSyntaxTree(filePath string, out tree SyntaxTree?) bool {
        return syntaxTrees.TryGetValue(NormalizePath(filePath), out tree)
    }

    /// Acquires a (cref:CompilationLease) for the project-level (cref:Compilation), pinning its
    /// (cref:ReferenceResolver) against disposal until the lease is disposed (issue #6325).
    /// @returns A lease wrapping the current compilation.
    func AcquireCompilation() CompilationLease {
        var hydrated = false
        var lease CompilationLease? = nil
        let retiredResolvers = List[RetirableReferenceResolver]()
        try {
            lock compilationLock {
                let wasCold = !HasBoundState_NoLock()
                lease = AcquireCompilation_NoLock(retiredResolvers)
                hydrated = wasCold && HasBoundState_NoLock()
            }
        } finally {
            RetireResolvers(retiredResolvers)
        }
        if hydrated {
            ownerWorkspace?.OnProjectHydrated(this)
        }
        return lease!!
    }

    /// Gets the project-level (cref:Compilation) built from all source trees.
    /// The compilation is cached and only rebuilt when a file has changed.
    /// @returns The current compilation.
    func GetCompilation() Compilation {
        using let lease = AcquireCompilation()
        return lease.Compilation
    }

    /// Acquires a (cref:CompilationLease) for a caller-supplied [`snapshotTree`](paramref)
    /// without mutating this project's cached trees or compilation, pinning its
    /// (cref:ReferenceResolver) against disposal until the lease is disposed (issue #6325).
    /// @param filePath Absolute path to the `.gs` file the snapshot belongs to.
    /// @param snapshotTree The already-parsed snapshot tree to bind.
    /// @returns A lease wrapping a compilation reflecting [`snapshotTree`](paramref).
    func AcquireCompilationForSnapshot(filePath string, snapshotTree SyntaxTree) CompilationLease {
        let key = NormalizePath(filePath)
        var hydrated = false
        var lease CompilationLease? = nil
        let retiredResolvers = List[RetirableReferenceResolver]()
        try {
            lock compilationLock {
                if Volatile.Read(&retired) {
                    return CompilationLease.Unmanaged(NewCompilation_NoLock(nil, false, snapshotTree))
                }
                let wasCold = !HasBoundState_NoLock()
                if syntaxTrees.TryGetValue(key, out var current) && object.ReferenceEquals(current, snapshotTree) {
                    lease = AcquireCompilation_NoLock(retiredResolvers)
                    hydrated = wasCold && HasBoundState_NoLock()
                } else {
                    MarkAccessed()
                    RefreshReferencesFromSourceFile_NoLock(retiredResolvers)
                    let holder RetirableReferenceResolver? = GetOrBuildResolver_NoLock(retiredResolvers)
                    let resolver ReferenceResolver? = holder?.Resolver
                    var trees = syntaxTrees.Values.ToArray()
                    var replaced = false
                    for var i = 0; i < trees.Length; i++ {
                        let treePath = trees[i].Text?.FileName
                        if ServerPathIdentity.AreSame(treePath, key) {
                            trees[i] = snapshotTree
                            replaced = true
                            break
                        }
                    }
                    if !replaced {
                        trees = trees.Append(snapshotTree).ToArray()
                    }
                    // Never GetCompilation() here: that would re-point symbols off the write gate. A clean cached
                    // compilation answers through the one-shot factory; otherwise bind a throwaway one (ADR-0212 §8).
                    var snapshotCompilation Compilation? = nil
                    if !isDirty && compilation != nil && object.ReferenceEquals(compilation!!.References, resolver) {
                        for tree in compilation!!.SyntaxTrees {
                            let treePath = tree.Text?.FileName
                            if ServerPathIdentity.AreSame(treePath, key) {
                                snapshotCompilation = compilation!!.WithReplacedSyntaxTree(tree, snapshotTree)
                                break
                            }
                        }
                    }
                    let result = snapshotCompilation ?? NewCompilation_NoLock(resolver, false, trees)
                    let snapshotHolder = TrackSnapshotCompilation_NoLock(result)
                    let leasedCompHolder RetirableCompilation? = if snapshotHolder.TryAcquire() {
                        snapshotHolder
                    } else {
                        default(RetirableCompilation?)
                    }
                    let leasedHolder RetirableReferenceResolver? = if holder != nil && holder.TryAcquire() {
                        holder
                    } else {
                        default(RetirableReferenceResolver?)
                    }
                    Interlocked.Increment(&activeLeases)
                    lease = CompilationLease(result, leasedHolder, this, leasedCompHolder)
                    hydrated = wasCold && HasBoundState_NoLock()
                }
            }
        } finally {
            RetireResolvers(retiredResolvers)
        }
        if hydrated {
            ownerWorkspace?.OnProjectHydrated(this)
        }
        return lease!!
    }

    /// Builds a (cref:Compilation) against a caller-supplied [`snapshotTree`](paramref)
    /// for [`filePath`](paramref) WITHOUT mutating this project's cached trees, cached
    /// compilation, or dirty flag. This is the read-only counterpart to
    /// (cref:UpdateFile) + (cref:GetCompilation): non-mutating LSP requests (e.g.
    /// the textDocument/diagnostic pull handler) that run off the write gate must never call
    /// (cref:UpdateFile), because a request holding a stale (pre-edit) snapshot could
    /// otherwise race a concurrent didChange and overwrite a newer tree with the stale one
    /// (issue #1657). When [`snapshotTree`](paramref) is reference-equal to the tree
    /// already cached for [`filePath`](paramref) — the overwhelmingly common case, since
    /// (cref:UpdateFile) keeps the two in sync on every didOpen/didChange under the gate
    /// — this reuses the normal cached (cref:GetCompilation) path. Otherwise (a pull
    /// racing a not-yet-applied or already-superseded edit) it builds a throwaway compilation
    /// from the current tree set with this file's tree swapped for the snapshot, so the returned
    /// diagnostics always reflect exactly the requested text without disturbing project state.
    /// @param filePath Absolute path to the `.gs` file the snapshot belongs to.
    /// @param snapshotTree The already-parsed snapshot tree to bind.
    /// @returns A (cref:Compilation) reflecting exactly [`snapshotTree`](paramref).
    func GetCompilationForSnapshot(filePath string, snapshotTree SyntaxTree) Compilation {
        using let lease = AcquireCompilationForSnapshot(filePath, snapshotTree)
        return lease.Compilation
    }

    private func AcquireCompilation_NoLock(retiredResolvers List[RetirableReferenceResolver]) CompilationLease {
        if Volatile.Read(&retired) {
            return CompilationLease.Unmanaged(NewCompilation_NoLock(nil, false, SyntaxTree.Parse(string.Empty)))
        }
        MarkAccessed()
        RefreshReferencesFromSourceFile_NoLock(retiredResolvers)
        if !isDirty && compilation != nil {
            let holder = cachedResolver
            let leasedHolder RetirableReferenceResolver? = if holder != nil && holder.TryAcquire() {
                holder
            } else {
                default(RetirableReferenceResolver?)
            }
            let compHolder = compilationHolder
            let leasedCompHolder RetirableCompilation? = if compHolder != nil && compHolder.TryAcquire() {
                compHolder
            } else {
                default(RetirableCompilation?)
            }
            Interlocked.Increment(&activeLeases)
            return CompilationLease(compilation!!, leasedHolder, this, leasedCompHolder)
        }
        let trees = syntaxTrees.Values.ToArray()
        let holder RetirableReferenceResolver? = GetOrBuildResolver_NoLock(retiredResolvers)
        let resolver ReferenceResolver? = holder?.Resolver
        // Cancel the superseded compilation first, so the successor factory never waits for its build.
        RetireCompilation_NoLock()
        // ADR-0105 (Phase 2): when a single file changed, ask the previous compilation for its
        // successor. A body-only edit reuses the previous global scope and re-binds only the
        // edited file; any other edit binds from scratch (ADR-0212 §7a).
        let incremental Compilation? = TryBuildSuccessor_NoLock(trees, resolver)
        TrackCurrentCompilation_NoLock()
        let created = if incremental != nil {
            AttachLifetime_NoLock(incremental)
        } else if trees.Length == 0 {
            AttachLifetime_NoLock(NewCompilation_NoLock(resolver, true, SyntaxTree.Parse(string.Empty)))
        } else {
            AttachLifetime_NoLock(NewCompilation_NoLock(resolver, true, trees))
        }
        SetCurrentCompilation_NoLock(created)
        isDirty = false
        let leasedHolder RetirableReferenceResolver? = if holder != nil && holder.TryAcquire() {
            holder
        } else {
            default(RetirableReferenceResolver?)
        }
        let compHolder = compilationHolder
        let leasedCompHolder RetirableCompilation? = if compHolder != nil && compHolder.TryAcquire() {
            compHolder
        } else {
            default(RetirableCompilation?)
        }
        Interlocked.Increment(&activeLeases)
        return CompilationLease(compilation!!, leasedHolder, this, leasedCompHolder)
    }

    private func HasBoundState_NoLock() bool -> compilation != nil ||
        cachedResolver != nil ||
        cachedCodeFixRegistry != nil ||
        !cachedGsAnalyzers.IsEmpty ||
        HasLiveTrackedCompilations_NoLock()

    private func SetCurrentCompilation_NoLock(created Compilation) {
        compilation = created
        compilationHolder = RetirableCompilation(created)
        Volatile.Write(&hasBoundStateHint, 1)
    }

    private func DetachCurrentCompilation_NoLock() {
        RetireCompilation_NoLock()
        TrackCurrentCompilation_NoLock()
        compilation = nil
        UpdateBoundStateHint_NoLock()
    }

    private func TrackCurrentCompilation_NoLock() {
        let existing RetirableCompilation? = compilationHolder
        compilationHolder = nil
        if existing != nil {
            PruneDeadTrackedCompilations_NoLock()
            trackedCompilations.Add(existing)
        }
    }

    private func TrackSnapshotCompilation_NoLock(snapshot Compilation) RetirableCompilation {
        let holder = RetirableCompilation(snapshot)
        PruneDeadTrackedCompilations_NoLock()
        trackedCompilations.Add(holder)
        Volatile.Write(&hasBoundStateHint, 1)
        return holder
    }

    private func UpdateBoundStateHint_NoLock() {
        Volatile.Write(&hasBoundStateHint, if HasBoundState_NoLock() { 1 } else { 0 })
    }

    private func HasLiveTrackedCompilations_NoLock() bool {
        PruneDeadTrackedCompilations_NoLock()
        return trackedCompilations.Count > 0
    }

    private func PruneDeadTrackedCompilations_NoLock() {
        for var i = trackedCompilations.Count - 1; i >= 0; i-- {
            if trackedCompilations[i].IsCollectableOrDisposed {
                trackedCompilations.RemoveAt(i)
            }
        }
    }

    private func DrainCompilationsToRetire_NoLock() List[RetirableCompilation] {
        let toRetire = List[RetirableCompilation](trackedCompilations.Count + 1)
        if compilationHolder != nil {
            toRetire.Add(compilationHolder!!)
            compilationHolder = nil
        }
        compilation = nil
        for holder in trackedCompilations {
            if !holder.IsCollectableOrDisposed {
                toRetire.Add(holder)
            }
        }
        trackedCompilations.Clear()
        return toRetire
    }

    private func RetireCompilations(compilations List[RetirableCompilation]) {
        for holder in compilations {
            holder.Retire()
        }
    }

    /// Gets the project's G# analyzer set (ADR-0169), parsed from the same
    /// MSBuild-emitted `.rsp` the references come from
    /// (`/gsanalyzer:` lines) and re-loaded only when the rsp changes.
    /// Analyzer instances are cached so registration and load costs are paid
    /// once per build, not per keystroke.
    /// @param loadDiagnostics GS9301/GS9303 diagnostics produced while loading the current set.
    /// @returns The loaded analyzers, possibly empty.
    func GetGsAnalyzers(out loadDiagnostics ImmutableArray[GSharp.Core.CodeAnalysis.Diagnostic]) ImmutableArray[
        GSharpDiagnosticAnalyzer
    ] -> GetGsAnalyzers(out loadDiagnostics, out _)

    /// Gets the project's G# analyzer set as (cref:GetGsAnalyzers) does, with the severity options of the
    /// same `.rsp`, so the editor applies the build's severity policy (ADR-0239).
    /// @param loadDiagnostics GS9301/GS9303 diagnostics produced while loading the current set.
    /// @param severityOptions The `/gsdiag`, `/nowarn` and `/warnaserror` options of the rsp.
    /// @returns The loaded analyzers, possibly empty.
    func GetGsAnalyzers(
        out loadDiagnostics ImmutableArray[GSharp.Core.CodeAnalysis.Diagnostic],
        out severityOptions DiagnosticSeverityOptions
    ) ImmutableArray[GSharpDiagnosticAnalyzer] {
        lock compilationLock {
            let rspPath = referenceSourcePath
            if string.IsNullOrEmpty(rspPath) || !File.Exists(rspPath) {
                // No analyzer configuration: forget the providers of the removed assemblies, and
                // reload when the response file comes back.
                cachedCodeFixRegistry = nil
                gsAnalyzerSourceMtimeUtc = DateTime.MinValue
                UpdateBoundStateHint_NoLock()
                gsAnalyzerSeverityOptions = DiagnosticSeverityOptions.Default
                loadDiagnostics = ImmutableArray[GSharp.Core.CodeAnalysis.Diagnostic].Empty
                severityOptions = gsAnalyzerSeverityOptions
                return ImmutableArray[GSharpDiagnosticAnalyzer].Empty
            }
            var mtime DateTime
            try {
                mtime = File.GetLastWriteTimeUtc(rspPath)
            } catch (ex Exception) when ex is IOException || ex is UnauthorizedAccessException {
                loadDiagnostics = gsAnalyzerLoadDiagnostics
                severityOptions = gsAnalyzerSeverityOptions
                return cachedGsAnalyzers
            }
            if mtime != gsAnalyzerSourceMtimeUtc {
                let paths = ProjectDiscovery.ParseGsAnalyzersFromResponseFile(rspPath)
                cachedGsAnalyzers = GSharpAnalyzerHost.Load(paths, out var analyzerDiagnostics)
                // ADR-0239: the same /gsdiag (lowered editorconfig), /nowarn and /warnaserror the build reads.
                gsAnalyzerSeverityOptions = ProjectDiscovery.ParseSeverityOptionsFromResponseFile(rspPath)
                // A rejected code-fix provider is reported with the load diagnostics; it does not
                // stop the analyzers or the other providers.
                cachedCodeFixRegistry = GSharpAnalyzerHost.LoadCodeFixRegistry(paths, out var fixDiagnostics)
                gsAnalyzerLoadDiagnostics = analyzerDiagnostics.AddRange(
                    fixDiagnostics.Where(
                        (d GSharp.Core.CodeAnalysis.Diagnostic) -> !analyzerDiagnostics.Any(
                            (a GSharp.Core.CodeAnalysis.Diagnostic) -> a.Message == d.Message
                        )
                    )
                )
                gsAnalyzerSourceMtimeUtc = mtime
                UpdateBoundStateHint_NoLock()
            }
            loadDiagnostics = gsAnalyzerLoadDiagnostics
            severityOptions = gsAnalyzerSeverityOptions
            return cachedGsAnalyzers
        }
    }

    /// Gets the code-fix providers of the project: the built-in providers, then the providers of
    /// its analyzer assemblies (ADR-0227 D2).
    /// @returns The registry.
    func GetCodeFixRegistry() CodeFixRegistry {
        GetGsAnalyzers(out _)
        lock compilationLock {
            if cachedCodeFixRegistry == nil {
                cachedCodeFixRegistry = CodeFixRegistry.CreateDefault()
                Volatile.Write(&hasBoundStateHint, 1)
            }
            return cachedCodeFixRegistry!!
        }
    }

    internal func HoldCompilationLockForTest(entered ManualResetEventSlim, release ManualResetEventSlim) {
        lock compilationLock {
            entered.Set()
            let _ = release.Wait(TimeSpan.FromSeconds(10))
        }
    }

    // Cancels the lifetime token of the cached compilation. A dead compilation never builds again; readers that
    // hold it see OperationCanceledException for state it has not built (ADR-0212 §8, Q7).
    // The source is not disposed: it has no timer and no registration, and readers keep copies of its token.
    private func RetireCompilation_NoLock() {
        compilationLifetime?.Cancel()
        compilationLifetime = nil
    }

    // Gives a compilation of the cached chain its own lifetime token. Snapshot compilations keep the default
    // budget: they are one request and nothing cancels them.
    private func AttachLifetime_NoLock(created Compilation) Compilation {
        let source = CancellationTokenSource()
        compilationLifetime = source
        created.WorkBudget = CompilationWorkBudget(cancellationToken: source.Token)
        return created
    }

    // The server keeps no body cache and no reused scope of its own: IncrementalBodyReuse makes the
    // compilation chain own them (ADR-0212 §8).
    private func NewCompilation_NoLock(
        resolver ReferenceResolver?,
        incrementalBodyReuse bool,
        trees ...SyntaxTree
    ) Compilation {
        let created = if resolver != nil { Compilation(resolver, trees) } else { Compilation(trees) }
        created.PreprocessorSymbols = conditionalSymbols.ToImmutableHashSet(StringComparer.Ordinal)
        created.EnableTrimAnalyzer = trimAnalyzer
        created.WindowsInteropTarget = windowsInteropTarget
        // Before the first GlobalScope read: imported visibility is cached per consumer name (ADR-0212 S6b).
        // Successors copy the name from their predecessor, so this is the only place the server sets it.
        if !string.IsNullOrWhiteSpace(assemblyName) {
            created.AssemblyName = assemblyName
        }
        created.IncrementalBodyReuse = incrementalBodyReuse
        created.RecordMemberGroups = true
        return created
    }

    /// ADR-0105 (Phase 2): asks the previous (cref:Compilation) for its successor when the only change
    /// since then is one replaced file. Returns `null` for every other edit shape (add or remove, several
    /// files changed, or a reference change), which forces the caller's full rebuild. Must be called
    /// under (cref:compilationLock).
    /// @param trees The current set of syntax trees.
    /// @param resolver The current reference resolver (may be null).
    /// @returns The successor compilation, or `null` to fall back.
    private func TryBuildSuccessor_NoLock(trees []SyntaxTree, resolver ReferenceResolver?) Compilation? {
        let previous Compilation? = compilation
        if previous == nil || trees.Length == 0 {
            return nil
        }
        // A reference (.rsp) change is project-wide — fall back. Comparing the
        // resolver instance is sufficient: GetOrBuildResolver_NoLock returns the
        // same cached instance until references change, when it is rebuilt.
        if !object.ReferenceEquals(previous.References, resolver) {
            return nil
        }
        // Pair the previous and current trees by file path. Any added or removed
        // file makes this not a single-file edit.
        let previousTrees = previous.SyntaxTrees
        if previousTrees.Length != trees.Length {
            return nil
        }
        let previousByPath = Dictionary[string, SyntaxTree](previousTrees.Length, StringComparer.OrdinalIgnoreCase)
        for tree in previousTrees {
            let name = tree.Text?.FileName
            if string.IsNullOrEmpty(name) {
                return nil
            }
            previousByPath[NormalizePath(name)] = tree
        }
        var changedPrevious SyntaxTree? = nil
        var changedUpdated SyntaxTree? = nil
        for tree in trees {
            let name = tree.Text?.FileName
            if string.IsNullOrEmpty(name) || !previousByPath.TryGetValue(NormalizePath(name), out var prevTree) {
                return nil
            }
            if object.ReferenceEquals(prevTree, tree) {
                continue
            }
            if changedUpdated != nil {
                // More than one file changed — fall back.
                return nil
            }
            changedPrevious = prevTree
            changedUpdated = tree
        }
        if changedPrevious == nil || changedUpdated == nil {
            // Nothing actually changed (should not happen when dirty), but if so
            // there is nothing to rebind — let the caller reuse normally.
            return nil
        }
        // Not every replaced file is a body-only edit: the factory binds from scratch when it is not,
        // and the successor still shares the body cache. Order follows the previous compilation, which
        // is the order of the project's trees because only one value changed.
        return previous.ReplaceSyntaxTree(changedPrevious, changedUpdated)
    }

    private func RefreshReferencesFromSourceFile_NoLock(retiredResolvers List[RetirableReferenceResolver]) {
        RefreshResponseFile_NoLock(retiredResolvers)
        RefreshTargetingPackManifests_NoLock(retiredResolvers)
    }

    private func RefreshResponseFile_NoLock(retiredResolvers List[RetirableReferenceResolver]) {
        if string.IsNullOrEmpty(referenceSourcePath) {
            let now = DateTime.UtcNow
            if now < nextReferenceDiscoveryUtc {
                return
            }
            nextReferenceDiscoveryUtc = now.AddSeconds(1.0)
            let discovered = ProjectDiscovery.DiscoverReferences(ProjectFilePath, ProjectDirectory)
            if string.IsNullOrEmpty(discovered.ReferenceSourcePath) {
                return
            }
            referenceSourcePath = discovered.ReferenceSourcePath
            references = discovered.References
            targetingPacks = discovered.TargetingPacks
            targetingPackManifestStamps = ComputeTargetingPackManifestStamps(targetingPacks)
            referenceSourceMtimeUtc = DateTime.MinValue
            DetachCurrentCompilation_NoLock()
            CollectDetachedResolver_NoLock(retiredResolvers)
            Invalidate()
        }
        var currentMtime DateTime
        try {
            if !File.Exists(referenceSourcePath) {
                referenceSourceMtimeUtc = DateTime.MinValue
                SetConditionalSymbols_NoLock(HashSet[string](StringComparer.Ordinal))
                SetTrimAnalyzer_NoLock(false)
                SetWindowsInteropTarget_NoLock(false)
                return
            }
            currentMtime = File.GetLastWriteTimeUtc(referenceSourcePath!!)
        } catch (IOException) {
            return
        }
        if currentMtime == referenceSourceMtimeUtc {
            return
        }
        // The .rsp was rewritten by a build — reparse so completion/hover see
        // any newly added or removed PackageReference / ProjectReference / targeting pack.
        let freshRefs = ProjectDiscovery.ParseReferencesFromResponseFile(referenceSourcePath!!)
        let freshTargetingPacks = ProjectDiscovery.ParseTargetingPacksFromResponseFile(
            referenceSourcePath!!,
            ProjectDirectory
        )
        let freshSymbols = ProjectDiscovery.ParseConditionalSymbolsFromResponseFile(referenceSourcePath!!)
        referenceSourceMtimeUtc = currentMtime
        SetConditionalSymbols_NoLock(freshSymbols)
        if referenceSourcePath is {} rsp {
            SetTrimAnalyzer_NoLock(ProjectDiscovery.ParseTrimAnalyzerFromResponseFile(rsp))
            SetWindowsInteropTarget_NoLock(ProjectDiscovery.ParseWindowsInteropTargetFromResponseFile(rsp))
        }
        let refsChanged = !ReferenceListsEqual(references, freshRefs)
        let packsChanged = !ReferenceListsEqual(targetingPacks, freshTargetingPacks)
        if refsChanged || packsChanged {
            references = freshRefs
            targetingPacks = freshTargetingPacks
            bootstrappedTargetingPacks = Array.Empty[string]()
            targetingPackManifestStamps = ComputeTargetingPackManifestStamps(targetingPacks)
            DetachCurrentCompilation_NoLock()
            CollectDetachedResolver_NoLock(retiredResolvers)
            Invalidate()
        }
    }

    private func RefreshTargetingPackManifests_NoLock(retiredResolvers List[RetirableReferenceResolver]) {
        let activePacks = if targetingPacks.Count > 0 { targetingPacks } else { bootstrappedTargetingPacks }
        let currentStamps = ComputeTargetingPackManifestStamps(activePacks)
        if !ReferenceListsEqual(targetingPackManifestStamps, currentStamps) {
            targetingPackManifestStamps = currentStamps
            DetachCurrentCompilation_NoLock()
            CollectDetachedResolver_NoLock(retiredResolvers)
            Invalidate()
        }
    }

    // The build's /trim-analyzer switch gates IL2067/IL2070 here too (ADR-0241).
    private func SetTrimAnalyzer_NoLock(enabled bool) {
        if trimAnalyzer != enabled {
            trimAnalyzer = enabled
            DetachCurrentCompilation_NoLock()
            Invalidate()
        }
    }

    private func SetWindowsInteropTarget_NoLock(enabled bool) {
        if windowsInteropTarget != enabled {
            windowsInteropTarget = enabled
            DetachCurrentCompilation_NoLock()
            Invalidate()
        }
    }

    private func SetConditionalSymbols_NoLock(symbols HashSet[string]) {
        if !conditionalSymbols.SetEquals(symbols) {
            conditionalSymbols = symbols
            DetachCurrentCompilation_NoLock()
            Invalidate()
        }
    }

    private func GetOrBuildResolver_NoLock(
        retiredResolvers List[RetirableReferenceResolver]
    ) RetirableReferenceResolver? {
        // The resolver cache is keyed on the project's own `references` and
        // `targetingPacks` identities (the `.rsp`-derived lists, or the stable
        // empty instances when there is no `.rsp`). Check the cache before
        // bootstrapping from disk so a cached bootstrapped resolver is neither
        // re-read nor detached while the current compilation still references it (issue #5134).
        if cachedResolver != nil &&
            object.ReferenceEquals(resolverReferences, references) &&
            object.ReferenceEquals(resolverTargetingPacks, targetingPacks) {
            return cachedResolver!!
        }
        var effectiveReferences = references
        var effectiveTargetingPacks = targetingPacks
        var usedBootstrappedPacks = false
        let hasResponseFile = !string.IsNullOrEmpty(referenceSourcePath) && File.Exists(referenceSourcePath)
        if effectiveReferences.Count == 0 && effectiveTargetingPacks.Count == 0 && !hasResponseFile {
            // ADR-0107: no `.rsp` (fresh clone, or after `dotnet clean` — the
            // `.rsp` lives in the gitignored `obj/`). Try to bootstrap the
            // reference set and targeting packs from a previously-written `.lscache`
            // so the LSP can resolve imported types and framework effect trust without
            // first building. Every DLL and pack manifest is re-validated before use.
            let bootstrapped = ColdStartCache.TryBootstrapProject(ProjectFilePath, AssemblyName ?? string.Empty)
            if bootstrapped != nil && bootstrapped.References.Count > 0 {
                effectiveReferences = bootstrapped.References
                if bootstrapped.TargetingPacks.Count > 0 {
                    effectiveTargetingPacks = bootstrapped.TargetingPacks
                    usedBootstrappedPacks = true
                }
            }
        }
        if effectiveReferences.Count == 0 && effectiveTargetingPacks.Count == 0 {
            if cachedResolver != nil {
                DetachCurrentCompilation_NoLock()
                CollectDetachedResolver_NoLock(retiredResolvers)
                Invalidate()
            }
            return nil
        }
        CollectDetachedResolver_NoLock(retiredResolvers)
        if usedBootstrappedPacks {
            bootstrappedTargetingPacks = effectiveTargetingPacks
            targetingPackManifestStamps = ComputeTargetingPackManifestStamps(effectiveTargetingPacks)
        } else {
            bootstrappedTargetingPacks = Array.Empty[string]()
        }
        let built = ReferenceResolver.WithTargetingPackReferences(effectiveReferences, effectiveTargetingPacks)
        if effectiveReferences.Count > 0 {
            WarmOrSeedColdStartCache_NoLock(built, effectiveReferences, effectiveTargetingPacks)
        }
        cachedResolver = RetirableReferenceResolver(built)
        resolverReferences = references
        resolverTargetingPacks = targetingPacks
        Volatile.Write(&hasBoundStateHint, 1)
        return cachedResolver!!
    }

    private func DetachResolver_NoLock() RetirableReferenceResolver? {
        let detached = cachedResolver
        cachedResolver = nil
        resolverReferences = nil
        resolverTargetingPacks = nil
        UpdateBoundStateHint_NoLock()
        return detached
    }

    private func CollectDetachedResolver_NoLock(retiredResolvers List[RetirableReferenceResolver]) {
        let detached = DetachResolver_NoLock()
        if detached != nil {
            retiredResolvers.Add(detached)
        }
    }

    private func RetireResolvers(resolvers List[RetirableReferenceResolver]) {
        for holder in resolvers {
            holder.Retire()
        }
    }

    // ADR-0107: load the persisted reference-metadata index for this project, or
    // build and persist a fresh one. On a fingerprint-matching cache hit the
    // resolver adopts the index and skips the ~120ms GetTypes() enumeration of the
    // whole reference closure on this cold start. On any miss/mismatch/corruption
    // the resolver stays cold: we build the index once (work the cold path needs
    // anyway), adopt it for this session, and write it for next time. The
    // fingerprint is `.rsp`-independent (reference set + targeting packs + source
    // fingerprint + TFM + versions), so a cache written from a bootstrapped reference
    // set is itself reusable. Every step is best-effort — a cache error must never
    // disturb the LSP, so the resolver simply falls back to its eager type-name index.
    private func WarmOrSeedColdStartCache_NoLock(
        resolver ReferenceResolver?,
        effectiveReferences IReadOnlyList[string],
        effectiveTargetingPacks IReadOnlyList[string]
    ) {
        if resolver == nil || ColdStartCache.Disabled {
            return
        }
        try {
            let sourceFingerprint = ComputeSourceFingerprint_NoLock()
            let targetFramework = ProjectDiscovery.ResolveTargetFramework(ProjectFilePath)
            let cached ReferenceMetadataIndex? = ColdStartCache.TryLoad(
                ProjectFilePath,
                AssemblyName ?? string.Empty,
                effectiveReferences,
                referenceSourcePath ?? string.Empty,
                sourceFingerprint,
                TargetFramework ?? string.Empty,
                effectiveTargetingPacks
            )
            if cached != nil && resolver.TryUseMetadataIndex(cached) {
                return
            }
            let fresh = resolver.ExportMetadataIndex()
            resolver.TryUseMetadataIndex(fresh)
            ColdStartCache.Save(
                ProjectFilePath,
                AssemblyName ?? string.Empty,
                effectiveReferences,
                referenceSourcePath,
                sourceFingerprint,
                TargetFramework,
                fresh,
                effectiveTargetingPacks
            )
        } catch (Exception) {
            // Defence in depth: the cache is a performance optimization only. On
            // any unexpected error leave the resolver on its eager cold path.
        }
    }

    // ADR-0107: a content hash over the project's current source set — each file's
    // project-relative path plus its in-memory text — folded into the cold-start
    // cache fingerprint. Project-relative paths keep the hash portable across
    // clones (so a committed `.lscache` validates on another checkout of the same
    // sources). Any edit to any source flips the hash, conservatively invalidating
    // the cache. Best-effort: returns an empty string on any error.
    private func ComputeSourceFingerprint_NoLock() string {
        try {
            let entries = List[string](syntaxTrees.Count)
            for pair in syntaxTrees {
                let content = pair.Value?.Text?.ToString() ?? string.Empty
                var relative = pair.Key
                try {
                    if !string.IsNullOrEmpty(ProjectDirectory) {
                        relative = Path
                            .GetRelativePath(ProjectDirectory, pair.Key)
                            .Replace(Path.DirectorySeparatorChar, '/')
                    }
                } catch (ArgumentException) {
                    relative = pair.Key
                }
                entries.Add(relative + "\u0000" + content)
            }
            entries.Sort(StringComparer.Ordinal)
            let sb = StringBuilder()
            for entry in entries {
                sb.Append(entry).Append('\n')
            }
            let hash = SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString()))
            return Convert.ToHexString(hash).ToLowerInvariant()
        } catch (Exception) {
            return string.Empty
        }
    }

    private func Invalidate() {
        isDirty = true
    }

    shared {
        private var nextAccessOrder int64 = 0

        private func NextAccessOrder() int64 -> Interlocked.Increment(&nextAccessOrder)

        private func ReferenceListsEqual(a IReadOnlyList[string]?, b IReadOnlyList[string]?) bool {
            if object.ReferenceEquals(a, b) {
                return true
            }
            if a == nil || b == nil {
                return false
            }
            if a.Count != b.Count {
                return false
            }
            for var i = 0; i < a.Count; i++ {
                if !string.Equals(a[i], b[i], StringComparison.Ordinal) {
                    return false
                }
            }
            return true
        }

        private func ComputeTargetingPackManifestStamps(packs IReadOnlyList[string]) IReadOnlyList[string] {
            if packs.Count == 0 {
                return Array.Empty[string]()
            }
            let stamps = [packs.Count]string
            for var i = 0; i < packs.Count; i++ {
                stamps[i] = ColdStartCache.ComputeTargetingPackManifestStamp(packs[i])
            }
            return stamps
        }

        private func HasRawByteEncodingDiagnostic(tree SyntaxTree) bool -> tree.Diagnostics.Any(
            (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0628" || d.Id == "GS0632"
        )

        private func NormalizePath(path string) string {
            return ServerPathIdentity.Normalize(path)
        }
    }
}
