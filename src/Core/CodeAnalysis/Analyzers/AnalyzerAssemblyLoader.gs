// <copyright file="AnalyzerAssemblyLoader.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Analyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import System.Runtime.Loader
import System.Security.Cryptography
import System.Text
import System.Threading
import SystemObject = System.Object

/// Loads G# analyzer assemblies in reusable collectible (cref:AssemblyLoadContext) instances
/// (issues #5138, #6277).
/// @remarks Thread-safe for concurrent callers. Each canonical assembly path is cached with its
/// file length, UTC last-write timestamp, and SHA-256 content hash so repeated calls reuse the
/// same load context, (cref:Assembly), and discovered type metadata while creating isolated
/// analyzer and code-fix provider instances per load. When an assembly file changes on disk, the
/// stale context is unloaded and the updated bytes are loaded cleanly. Assemblies are loaded from
/// in-memory bytes so on-disk DLLs stay unlocked for rebuilds. Call (cref:Clear) or (cref:Dispose)
/// to unload cached contexts.
class AnalyzerAssemblyLoader : IDisposable {
    internal const MaxCachedAssemblies int32 = 64
    private let gate object = SystemObject()
    private let cache Dictionary[string, CachedEntry] = Dictionary[string, CachedEntry](PathComparer)
    private let deferredUnloads List[CachedEntry] = List[CachedEntry]()
    private let pendingUnloads List[WeakReference] = List[WeakReference]()
    private var nextAccessSequence int64
    private var retirementCapabilityLoadCount int64
    private var disposed bool

    /// Initializes a new instance of the (cref:AnalyzerAssemblyLoader) class.
    init() { }

    /// Gets the number of currently cached analyzer assemblies.
    prop CachedAssemblyCount int32 {
        get {
            lock gate {
                return cache.Count
            }
        }
    }

    // Gets the number of evicted load contexts that have not unloaded yet.
    internal prop PendingUnloadCount int32 {
        get {
            FlushDeferredUnloads()
            lock gate {
                return deferredUnloads.Count + PrunePendingUnloadsLocked()
            }
        }
    }

    // Gets the total count of contexts that loaded native libraries or process-state capabilities (#5138).
    internal prop RetirementCapabilityLoadCount int64 -> Interlocked.Read(&retirementCapabilityLoadCount)

    // Reports whether any cached analyzer for the given paths requires worker retirement (#5138).
    internal func RequiresWorkerRetirement(analyzerPaths IReadOnlyList[string]) bool {
        ArgumentNullException.ThrowIfNull(analyzerPaths, paramName: "analyzerPaths")
        lock gate {
            for path in analyzerPaths {
                let fullPath = Path.GetFullPath(path)
                if cache.TryGetValue(fullPath, out var existing) && existing.LoadContext.RequiresWorkerRetirement {
                    return true
                }
            }
            return false
        }
    }

    // Reports whether every evicted collectible load context has finished unloading (#5138).
    internal func AllEvictedContextsUnloaded() bool {
        FlushDeferredUnloads()
        lock gate {
            return deferredUnloads.Count == 0 && PrunePendingUnloadsLocked() == 0
        }
    }

    // Releases active analyzer consumers so any deferred capacity evictions unload immediately (#5138).
    internal func ReleaseConsumers(instances IReadOnlyList[GSharpDiagnosticAnalyzer]) {
        if instances.Count == 0 {
            return
        }
        var toUnload List[AnalyzerLoadContext]? = nil
        lock gate {
            for entry in cache.Values {
                entry.ReleaseConsumers(instances)
            }
            var remaining = 0
            for var i = 0; i < deferredUnloads.Count; i++ {
                let entry = deferredUnloads[i]
                entry.ReleaseConsumers(instances)
                if entry.HasLiveConsumers() {
                    deferredUnloads[remaining] = entry
                    remaining++
                } else {
                    TrackPendingUnloadLocked(entry.LoadContext)
                    toUnload = AddStaleContext(toUnload, entry.LoadContext)
                }
            }
            if remaining < deferredUnloads.Count {
                deferredUnloads.RemoveRange(remaining, deferredUnloads.Count - remaining)
            }
        }
        if toUnload != nil {
            for context in toUnload {
                TryUnload(context)
            }
        }
    }

    // Evicts and unloads the cached load contexts for the given analyzer paths (#5138).
    internal func Evict(analyzerPaths IReadOnlyList[string]) {
        ArgumentNullException.ThrowIfNull(analyzerPaths, paramName: "analyzerPaths")
        var toUnload List[AnalyzerLoadContext]? = nil
        lock gate {
            for path in analyzerPaths {
                let fullPath = Path.GetFullPath(path)
                if cache.TryGetValue(fullPath, out var existing) {
                    cache.Remove(fullPath)
                    TrackPendingUnloadLocked(existing.LoadContext)
                    toUnload = AddStaleContext(toUnload, existing.LoadContext)
                }
            }
        }
        if toUnload != nil {
            for context in toUnload {
                TryUnload(context)
            }
        }
    }

    /// Loads or reuses the analyzer assembly at [`analyzerPath`](paramref).
    /// @param analyzerPath Path to the analyzer assembly.
    /// @returns The loaded assembly from the cached collectible load context.
    func LoadAssembly(analyzerPath string) Assembly {
        ArgumentNullException.ThrowIfNull(analyzerPath, paramName: "analyzerPath")
        return GetOrLoadEntry(analyzerPath, retainAssembly: true).Assembly
    }

    /// Loads every assembly in [`analyzerPaths`](paramref) and returns fresh instances of their
    /// discovered analyzers while reusing cached load contexts and type metadata.
    /// Load failures surface as GS9301; Core version mismatches as GS9303.
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param hostDiagnostics GS9301 and GS9303 diagnostics produced while loading.
    /// @returns The discovered analyzers in path order, then full type name order.
    func LoadAnalyzers(
        analyzerPaths IReadOnlyList[string],
        out hostDiagnostics ImmutableArray[Diagnostic]
    ) ImmutableArray[GSharpDiagnosticAnalyzer] {
        ArgumentNullException.ThrowIfNull(analyzerPaths, paramName: "analyzerPaths")
        ThrowIfDisposed()
        let diagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
        let analyzers = ImmutableArray.CreateBuilder[GSharpDiagnosticAnalyzer]()
        let seen = HashSet[string](PathComparer)
        for path in analyzerPaths {
            try {
                let fullPath = Path.GetFullPath(path)
                if !seen.Add(fullPath) {
                    continue
                }
                let entry = GetOrLoadEntry(fullPath, reserveActivation: true)
                try {
                    diagnostics.AddRange(entry.CoreVersionDiagnostics)
                    for type in entry.AnalyzerTypes {
                        try {
                            // `!!`: discovery admits only non-abstract reference types.
                            let instance = cast[GSharpDiagnosticAnalyzer](Activator.CreateInstance(type)!!)
                            TrackConsumer(entry, instance)
                            analyzers.Add(instance)
                        } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
                            diagnostics.Add(
                                Diagnostic.Create(
                                    DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                                    default(TextLocation),
                                    path,
                                    "the analyzer '${type.FullName}' could not be created: ${DescribeLoadException(ex)}"
                                )
                            )
                        }
                    }
                    if entry.ZeroDiscoveryMessage != nil {
                        diagnostics.Add(
                            Diagnostic.Create(
                                DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                                default(TextLocation),
                                path,
                                entry.ZeroDiscoveryMessage
                            )
                        )
                    }
                } finally {
                    ReleaseActivationReservation(entry)
                }
            } catch (ex Exception) when !(ex is OutOfMemoryException) &&
                !(ex is StackOverflowException) &&
                !(ex is ObjectDisposedException) {
                diagnostics.Add(
                    Diagnostic.Create(
                        DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                        default(TextLocation),
                        path,
                        DescribeLoadException(ex)
                    )
                )
            }
        }
        hostDiagnostics = diagnostics.ToImmutable()
        return analyzers.ToImmutable()
    }

    /// Loads every assembly in [`analyzerPaths`](paramref) and returns fresh instances of their
    /// discovered code-fix providers (ADR-0227 D2), reusing cached load contexts and type metadata.
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param hostDiagnostics GS9301 and GS9303 diagnostics produced while loading.
    /// @returns The discovered providers in path order, then full type name order.
    func LoadCodeFixProviders(
        analyzerPaths IReadOnlyList[string],
        out hostDiagnostics ImmutableArray[Diagnostic]
    ) ImmutableArray[GSharpCodeFixProvider] {
        ArgumentNullException.ThrowIfNull(analyzerPaths, paramName: "analyzerPaths")
        ThrowIfDisposed()
        let diagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
        let providers = ImmutableArray.CreateBuilder[GSharpCodeFixProvider]()
        let seen = HashSet[string](PathComparer)
        for path in analyzerPaths {
            try {
                let fullPath = Path.GetFullPath(path)
                if !seen.Add(fullPath) {
                    continue
                }
                let entry = GetOrLoadEntry(fullPath, reserveActivation: true)
                try {
                    diagnostics.AddRange(entry.CoreVersionDiagnostics)
                    for type in entry.CodeFixProviderTypes {
                        try {
                            // `!!`: discovery admits only non-abstract reference types.
                            let instance = cast[GSharpCodeFixProvider](Activator.CreateInstance(type)!!)
                            TrackConsumer(entry, instance)
                            providers.Add(instance)
                        } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
                            diagnostics.Add(
                                Diagnostic.Create(
                                    DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                                    default(TextLocation),
                                    path,
                                    "the code-fix provider '${type.FullName}' could not be created: ${DescribeLoadException(ex)}"
                                )
                            )
                        }
                    }
                } finally {
                    ReleaseActivationReservation(entry)
                }
            } catch (ex Exception) when !(ex is OutOfMemoryException) &&
                !(ex is StackOverflowException) &&
                !(ex is ObjectDisposedException) {
                diagnostics.Add(
                    Diagnostic.Create(
                        DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                        default(TextLocation),
                        path,
                        DescribeLoadException(ex)
                    )
                )
            }
        }
        hostDiagnostics = diagnostics.ToImmutable()
        return providers.ToImmutable()
    }

    /// Builds a registry of the built-in providers and the providers discovered from [`analyzerPaths`](paramref).
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param hostDiagnostics GS9301 and GS9303 diagnostics produced while loading and registering.
    /// @returns The code-fix registry.
    func LoadCodeFixRegistry(
        analyzerPaths IReadOnlyList[string],
        out hostDiagnostics ImmutableArray[Diagnostic]
    ) CodeFixRegistry {
        ArgumentNullException.ThrowIfNull(analyzerPaths, paramName: "analyzerPaths")
        ThrowIfDisposed()
        let registry = CodeFixRegistry.CreateDefault()
        let diagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
        let seen = HashSet[string](PathComparer)
        for path in analyzerPaths {
            try {
                let fullPath = Path.GetFullPath(path)
                if !seen.Add(fullPath) {
                    continue
                }
                let entry = GetOrLoadEntry(fullPath, reserveActivation: true)
                try {
                    diagnostics.AddRange(entry.CoreVersionDiagnostics)
                    for type in entry.CodeFixProviderTypes {
                        var provider GSharpCodeFixProvider? = nil
                        try {
                            // `!!`: discovery admits only non-abstract reference types.
                            provider = cast[GSharpCodeFixProvider](Activator.CreateInstance(type)!!)
                        } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
                            diagnostics.Add(
                                Diagnostic.Create(
                                    DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                                    default(TextLocation),
                                    entry.FullPath,
                                    "the code-fix provider '${type.FullName}' could not be created: ${DescribeLoadException(ex)}"
                                )
                            )
                            continue
                        }
                        try {
                            registry.Add(provider)
                            TrackConsumer(entry, provider)
                        } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
                            diagnostics.Add(
                                Diagnostic.Create(
                                    DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                                    default(TextLocation),
                                    entry.FullPath,
                                    "the code-fix provider '${provider.GetType().FullName}' was rejected: ${ex.Message}"
                                )
                            )
                        }
                    }
                } finally {
                    ReleaseActivationReservation(entry)
                }
            } catch (ex Exception) when !(ex is OutOfMemoryException) &&
                !(ex is StackOverflowException) &&
                !(ex is ObjectDisposedException) {
                diagnostics.Add(
                    Diagnostic.Create(
                        DiagnosticDescriptors.AnalyzerAssemblyLoadFailure,
                        default(TextLocation),
                        path,
                        DescribeLoadException(ex)
                    )
                )
            }
        }
        hostDiagnostics = diagnostics.ToImmutable()
        return registry
    }

    /// Unloads and removes all cached analyzer load contexts.
    /// The loader remains usable after this call.
    func Clear() {
        var toUnload List[AnalyzerLoadContext]? = nil
        lock gate {
            for entry in cache.Values {
                TrackPendingUnloadLocked(entry.LoadContext)
                toUnload = AddStaleContext(toUnload, entry.LoadContext)
            }
            cache.Clear()
            for entry in deferredUnloads {
                TrackPendingUnloadLocked(entry.LoadContext)
                toUnload = AddStaleContext(toUnload, entry.LoadContext)
            }
            deferredUnloads.Clear()
        }
        if toUnload != nil {
            for context in toUnload {
                TryUnload(context)
            }
        }
    }

    /// Unloads all cached analyzer load contexts and marks this loader as disposed.
    func Dispose() {
        var toUnload List[AnalyzerLoadContext]? = nil
        lock gate {
            if disposed {
                return
            }
            disposed = true
            for entry in cache.Values {
                TrackPendingUnloadLocked(entry.LoadContext)
                toUnload = AddStaleContext(toUnload, entry.LoadContext)
            }
            cache.Clear()
            for entry in deferredUnloads {
                TrackPendingUnloadLocked(entry.LoadContext)
                toUnload = AddStaleContext(toUnload, entry.LoadContext)
            }
            deferredUnloads.Clear()
        }
        if toUnload != nil {
            for context in toUnload {
                TryUnload(context)
            }
        }
    }

    private func ThrowIfDisposed() {
        lock gate {
            if disposed {
                throw ObjectDisposedException("AnalyzerAssemblyLoader")
            }
        }
    }

    private func TrackConsumer(entry CachedEntry, consumer object) {
        lock gate {
            entry.TrackConsumer(consumer)
        }
    }

    private func ReleaseActivationReservation(entry CachedEntry) {
        var toUnload AnalyzerLoadContext? = nil
        lock gate {
            entry.PendingActivations--
            if !entry.HasLiveConsumers() {
                for var i = 0; i < deferredUnloads.Count; i++ {
                    if object.ReferenceEquals(deferredUnloads[i], entry) {
                        deferredUnloads.RemoveAt(i)
                        TrackPendingUnloadLocked(entry.LoadContext)
                        toUnload = entry.LoadContext
                        break
                    }
                }
            }
        }
        if toUnload != nil {
            TryUnload(toUnload)
        }
    }

    private func FlushDeferredUnloads() {
        var toUnload List[AnalyzerLoadContext]? = nil
        lock gate {
            var remaining = 0
            for var i = 0; i < deferredUnloads.Count; i++ {
                let entry = deferredUnloads[i]
                if entry.HasLiveConsumers() {
                    deferredUnloads[remaining] = entry
                    remaining++
                } else {
                    TrackPendingUnloadLocked(entry.LoadContext)
                    toUnload = AddStaleContext(toUnload, entry.LoadContext)
                }
            }
            if remaining < deferredUnloads.Count {
                deferredUnloads.RemoveRange(remaining, deferredUnloads.Count - remaining)
            }
        }
        if toUnload != nil {
            for context in toUnload {
                TryUnload(context)
            }
        }
    }

    private func PrunePendingUnloadsLocked() int32 {
        var remaining = 0
        for var i = 0; i < pendingUnloads.Count; i++ {
            if pendingUnloads[i].IsAlive {
                pendingUnloads[remaining] = pendingUnloads[i]
                remaining++
            }
        }
        if remaining < pendingUnloads.Count {
            pendingUnloads.RemoveRange(remaining, pendingUnloads.Count - remaining)
        }
        return remaining
    }

    private func TrackPendingUnloadLocked(context AnalyzerLoadContext) {
        let _ = PrunePendingUnloadsLocked()
        pendingUnloads.Add(WeakReference(context, trackResurrection: true))
    }

    private func RecordRetirementCapabilityLoaded() {
        let _ = Interlocked.Increment(&retirementCapabilityLoadCount)
    }

    private func GetOrLoadEntry(path string, reserveActivation bool = false, retainAssembly bool = false) CachedEntry {
        let fullPath = Path.GetFullPath(path)
        var staleContexts List[AnalyzerLoadContext]? = nil
        var result CachedEntry? = nil
        try {
            lock gate {
                if disposed {
                    throw ObjectDisposedException("AnalyzerAssemblyLoader")
                }
                var deferredRemaining = 0
                for var i = 0; i < deferredUnloads.Count; i++ {
                    let deferred = deferredUnloads[i]
                    if deferred.HasLiveConsumers() {
                        deferredUnloads[deferredRemaining] = deferred
                        deferredRemaining++
                    } else {
                        TrackPendingUnloadLocked(deferred.LoadContext)
                        staleContexts = AddStaleContext(staleContexts, deferred.LoadContext)
                    }
                }
                if deferredRemaining < deferredUnloads.Count {
                    deferredUnloads.RemoveRange(deferredRemaining, deferredUnloads.Count - deferredRemaining)
                }
                let info = FileInfo(fullPath)
                if !info.Exists {
                    if cache.TryGetValue(fullPath, out var existing) {
                        cache.Remove(fullPath)
                        TrackPendingUnloadLocked(existing.LoadContext)
                        staleContexts = AddStaleContext(staleContexts, existing.LoadContext)
                    }
                } else {
                    let length = info.Length
                    let mtimeTicks = info.LastWriteTimeUtc.Ticks
                    if cache.TryGetValue(fullPath, out var existing) {
                        if existing.FileLength == length &&
                            existing.LastWriteTimeUtcTicks == mtimeTicks &&
                            existing.MatchesContentHash(fullPath) &&
                            existing.LoadContext.AllLoadedDependenciesMatchDisk() {
                            nextAccessSequence++
                            existing.LastAccessSequence = nextAccessSequence
                            if reserveActivation {
                                existing.PendingActivations++
                            }
                            if retainAssembly {
                                existing.RetainedByLoadAssembly = true
                            }
                            result = existing
                        } else {
                            cache.Remove(fullPath)
                            TrackPendingUnloadLocked(existing.LoadContext)
                            staleContexts = AddStaleContext(staleContexts, existing.LoadContext)
                        }
                    }
                    if result == nil {
                        let loaded = LoadEntryCore(fullPath, length, mtimeTicks)
                        if cache.Count >= MaxCachedAssemblies {
                            var oldestIdle CachedEntry? = nil
                            var oldestAny CachedEntry? = nil
                            for candidate in cache.Values {
                                if oldestAny == nil || candidate.LastAccessSequence < oldestAny.LastAccessSequence {
                                    oldestAny = candidate
                                }
                                if !candidate.HasLiveConsumers() &&
                                    (
                                    oldestIdle == nil || candidate.LastAccessSequence < oldestIdle.LastAccessSequence
                                ) {
                                    oldestIdle = candidate
                                }
                            }
                            let victim = oldestIdle ?? oldestAny
                            if victim != nil {
                                cache.Remove(victim.FullPath)
                                if victim.HasLiveConsumers() {
                                    // Defer unloading until active analyzer, provider, or LoadAssembly consumers finish (#5138).
                                    deferredUnloads.Add(victim)
                                } else {
                                    TrackPendingUnloadLocked(victim.LoadContext)
                                    staleContexts = AddStaleContext(staleContexts, victim.LoadContext)
                                }
                            }
                        }
                        nextAccessSequence++
                        loaded.LastAccessSequence = nextAccessSequence
                        if reserveActivation {
                            loaded.PendingActivations++
                        }
                        if retainAssembly {
                            loaded.RetainedByLoadAssembly = true
                        }
                        cache[fullPath] = loaded
                        result = loaded
                    }
                }
            }
        } finally {
            if staleContexts != nil {
                for staleContext in staleContexts {
                    TryUnload(staleContext)
                }
            }
        }
        return result ?? throw FileNotFoundException("Analyzer assembly not found.", fullPath)
    }

    private func LoadEntryCore(fullPath string, fileLength int64, lastWriteTimeUtcTicks int64) CachedEntry {
        let loadContext = AnalyzerLoadContext(fullPath, RecordRetirementCapabilityLoaded)
        try {
            let assembly = loadContext.LoadFromFileBytes(fullPath, out var contentHash)
            let versionDiagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
            CheckCoreVersion(assembly, fullPath, versionDiagnostics)
            let exportedTypes = assembly.GetExportedTypes()
            let analyzerTypes = exportedTypes
                .Where(
                (type Type) -> !type.IsAbstract && typeof(GSharpDiagnosticAnalyzer).IsAssignableFrom(type) &&
                    type.GetCustomAttribute[GSharpDiagnosticAnalyzerAttribute]() != nil
            )
                .OrderBy((type Type) -> type.FullName, StringComparer.Ordinal)
                .ToImmutableArray()
            let providerTypes = exportedTypes
                .Where(
                (type Type) -> !type.IsAbstract && typeof(GSharpCodeFixProvider).IsAssignableFrom(type) &&
                    type.GetCustomAttribute[GSharpCodeFixProviderAttribute]() != nil
            )
                .OrderBy((type Type) -> type.FullName, StringComparer.Ordinal)
                .ToImmutableArray()
            let zeroDiscovery string? = if analyzerTypes.Length == 0 && providerTypes.Length == 0 {
                "the assembly contains no [GSharpDiagnosticAnalyzer] types deriving from GSharpDiagnosticAnalyzer. " +
                    DescribeZeroDiscovery(assembly, fullPath, exportedTypes)
            } else {
                nil
            }
            return CachedEntry(
                fullPath,
                fileLength,
                lastWriteTimeUtcTicks,
                contentHash,
                loadContext,
                assembly,
                analyzerTypes,
                providerTypes,
                versionDiagnostics.ToImmutable(),
                zeroDiscovery
            )
        } catch {
            TrackPendingUnloadLocked(loadContext)
            TryUnload(loadContext)
            rethrow
        }
    }

    private class CachedEntry {
        init(
            fullPath string,
            fileLength int64,
            lastWriteTimeUtcTicks int64,
            contentHash[]uint8,
            loadContext AnalyzerLoadContext,
            assembly Assembly,
            analyzerTypes ImmutableArray[Type],
            codeFixProviderTypes ImmutableArray[Type],
            coreVersionDiagnostics ImmutableArray[Diagnostic],
            zeroDiscoveryMessage string?
        ) {
            FullPath = fullPath
            FileLength = fileLength
            LastWriteTimeUtcTicks = lastWriteTimeUtcTicks
            ContentHash = contentHash
            LoadContext = loadContext
            Assembly = assembly
            AnalyzerTypes = analyzerTypes
            CodeFixProviderTypes = codeFixProviderTypes
            CoreVersionDiagnostics = coreVersionDiagnostics
            ZeroDiscoveryMessage = zeroDiscoveryMessage
        }

        prop FullPath string {
            get;
        }

        prop FileLength int64 {
            get;
        }

        prop LastWriteTimeUtcTicks int64 {
            get;
        }

        prop ContentHash[]uint8 {
            get;
        }

        var LastAccessSequence int64

        prop LoadContext AnalyzerLoadContext {
            get;
        }

        prop Assembly Assembly {
            get;
        }

        prop AnalyzerTypes ImmutableArray[Type] {
            get;
        }

        prop CodeFixProviderTypes ImmutableArray[Type] {
            get;
        }

        prop CoreVersionDiagnostics ImmutableArray[Diagnostic] {
            get;
        }

        prop ZeroDiscoveryMessage string? {
            get;
        }

        private let activeConsumers List[WeakReference] = List[WeakReference]()

        var PendingActivations int32
        var RetainedByLoadAssembly bool

        func TrackConsumer(consumer object) {
            PruneDeadConsumers()
            activeConsumers.Add(WeakReference(consumer))
        }

        func HasLiveConsumers() bool {
            PruneDeadConsumers()
            return RetainedByLoadAssembly || PendingActivations > 0 || activeConsumers.Count > 0
        }

        func ReleaseConsumers(instances IReadOnlyList[GSharpDiagnosticAnalyzer]) {
            var remaining = 0
            for var i = 0; i < activeConsumers.Count; i++ {
                let target = activeConsumers[i].Target
                if target == nil {
                    continue
                }
                var released = false
                for instance in instances {
                    if object.ReferenceEquals(target, instance) {
                        released = true
                        break
                    }
                }
                if !released {
                    activeConsumers[remaining] = activeConsumers[i]
                    remaining++
                }
            }
            if remaining < activeConsumers.Count {
                activeConsumers.RemoveRange(remaining, activeConsumers.Count - remaining)
            }
        }

        private func PruneDeadConsumers() {
            var remaining = 0
            for var i = 0; i < activeConsumers.Count; i++ {
                if activeConsumers[i].IsAlive {
                    activeConsumers[remaining] = activeConsumers[i]
                    remaining++
                }
            }
            if remaining < activeConsumers.Count {
                activeConsumers.RemoveRange(remaining, activeConsumers.Count - remaining)
            }
        }

        func MatchesContentHash(fullPath string) bool -> FileContentHashMatches(fullPath, ContentHash)
    }

    private class DependencyFileStamp {
        internal init(fullPath string, fileLength int64, lastWriteTimeUtcTicks int64, contentHash[]uint8) {
            FullPath = fullPath
            FileLength = fileLength
            LastWriteTimeUtcTicks = lastWriteTimeUtcTicks
            ContentHash = contentHash
        }

        internal prop FullPath string {
            get;
        }

        internal prop FileLength int64 {
            get;
        }

        internal prop LastWriteTimeUtcTicks int64 {
            get;
        }

        internal prop ContentHash[]uint8 {
            get;
        }

        internal func MatchesDisk() bool {
            let info = FileInfo(FullPath)
            return info.Exists &&
                info.Length == FileLength &&
                info.LastWriteTimeUtc.Ticks == LastWriteTimeUtcTicks &&
                FileContentHashMatches(FullPath, ContentHash)
        }
    }

    /// A collectible load context that resolves host-owned assemblies (`GSharp.Core` and its
    /// siblings) to the host's copy and probes beside the analyzer for private managed and
    /// unmanaged dependencies.
    private class AnalyzerLoadContext : AssemblyLoadContext {
        private let analyzerDirectory string
        private let dependencyResolver AssemblyDependencyResolver?
        private let onRetirementCapabilityLoaded() -> void
        private let dependencyGate object = SystemObject()
        private let loadedDependencies Dictionary[string, DependencyFileStamp] = Dictionary[
            string,
            DependencyFileStamp
        ](PathComparer)
        private var requiresWorkerRetirement bool

        init(analyzerPath string, onRetirementCapabilityLoaded() -> void) : base(
            "gsanalyzer:${Path.GetFileName(analyzerPath)}",
            true
        ) {
            analyzerDirectory = Path.GetDirectoryName(analyzerPath) ?? string.Empty
            dependencyResolver = TryCreateDependencyResolver(analyzerPath)
            this.onRetirementCapabilityLoaded = onRetirementCapabilityLoaded
        }

        internal prop RequiresWorkerRetirement bool {
            get {
                lock dependencyGate {
                    return requiresWorkerRetirement
                }
            }
        }

        internal func LoadFromFileBytes(fullPath string, out contentHash[]uint8) Assembly {
            let bytes = File.ReadAllBytes(fullPath)
            contentHash = SHA256.HashData(bytes)
            let provenIsolated = AssemblyIsProvenIsolatedForWorkerReuse(bytes)
            using let stream = MemoryStream(bytes, writable: false)
            let loaded = LoadFromStream(stream)
            if !provenIsolated {
                lock dependencyGate {
                    requiresWorkerRetirement = true
                }
                onRetirementCapabilityLoaded()
            }
            return loaded
        }

        internal func AllLoadedDependenciesMatchDisk() bool {
            var snapshot[]DependencyFileStamp
            lock dependencyGate {
                if loadedDependencies.Count == 0 {
                    return true
                }
                snapshot = loadedDependencies.Values.ToArray()
            }
            for stamp in snapshot {
                if !stamp.MatchesDisk() {
                    return false
                }
            }
            return true
        }

        protected override func Load(assemblyName AssemblyName) Assembly? {
            // Issue #3617: resolve host-owned assemblies first so analyzer base types match the driver's.
            let hostAssembly = typeof(GSharpDiagnosticAnalyzer).Assembly
            if string.Equals(hostAssembly.GetName().Name, assemblyName.Name, StringComparison.OrdinalIgnoreCase) {
                return hostAssembly
            }
            let hostContext AssemblyLoadContext? = AssemblyLoadContext.GetLoadContext(hostAssembly)
            if hostContext != nil && hostContext != this {
                for loaded in hostContext.Assemblies {
                    if string.Equals(loaded.GetName().Name, assemblyName.Name, StringComparison.OrdinalIgnoreCase) {
                        return loaded
                    }
                }
            }
            if hostContext != AssemblyLoadContext.Default {
                for loaded in AssemblyLoadContext.Default.Assemblies {
                    if string.Equals(loaded.GetName().Name, assemblyName.Name, StringComparison.OrdinalIgnoreCase) {
                        return loaded
                    }
                }
            }
            let candidate = Path.Combine(analyzerDirectory, assemblyName.Name + ".dll")
            let candidateInfo = FileInfo(candidate)
            if candidateInfo.Exists {
                let fullCandidate = candidateInfo.FullName
                let length = candidateInfo.Length
                let mtimeTicks = candidateInfo.LastWriteTimeUtc.Ticks
                let loaded = LoadFromFileBytes(fullCandidate, out var contentHash)
                lock dependencyGate {
                    loadedDependencies[fullCandidate] = DependencyFileStamp(
                        fullCandidate,
                        length,
                        mtimeTicks,
                        contentHash
                    )
                }
                return loaded
            }
            return nil
        }

        protected override func LoadUnmanagedDll(unmanagedDllName string) IntPtr {
            // Stream-loaded assemblies have no file location; probe the analyzer's original directory
            // and .deps.json dependency resolver so adjacent native libraries keep working.
            let resolved string? = ResolveUnmanagedLibraryPath(analyzerDirectory, unmanagedDllName, dependencyResolver)
            if resolved != nil {
                let info = FileInfo(resolved)
                if info.Exists {
                    let fullNativePath = info.FullName
                    let length = info.Length
                    let mtimeTicks = info.LastWriteTimeUtc.Ticks
                    let contentHash = ComputeFileContentHash(fullNativePath)
                    let handle = LoadUnmanagedDllFromPath(fullNativePath)
                    if handle != IntPtr.Zero {
                        lock dependencyGate {
                            requiresWorkerRetirement = true
                            loadedDependencies[fullNativePath] = DependencyFileStamp(
                                fullNativePath,
                                length,
                                mtimeTicks,
                                contentHash
                            )
                        }
                        onRetirementCapabilityLoaded()
                    }
                    return handle
                }
            }
            return IntPtr.Zero
        }
    }

    shared {
        // Preserve case-sensitive path identity on macOS (supports case-sensitive volumes) and Linux.
        internal let PathComparer StringComparer = if OperatingSystem.IsWindows() {
            StringComparer.OrdinalIgnoreCase
        } else {
            StringComparer.Ordinal
        }

        /// Gets the process-wide shared loader used by (cref:GSharpAnalyzerHost) and
        /// callers that reuse analyzer load contexts across compilations.
        let Shared AnalyzerAssemblyLoader = AnalyzerAssemblyLoader()

        private func TryCreateDependencyResolver(analyzerPath string) AssemblyDependencyResolver? {
            try {
                if File.Exists(analyzerPath) {
                    return AssemblyDependencyResolver(analyzerPath)
                }
            } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) { }
            return nil
        }

        internal func ResolveUnmanagedLibraryPath(
            analyzerDirectory string,
            unmanagedDllName string,
            resolver AssemblyDependencyResolver? = nil
        ) string? {
            if string.IsNullOrWhiteSpace(unmanagedDllName) {
                return nil
            }
            if resolver != nil {
                let fromDeps string? = resolver.ResolveUnmanagedDllToPath(unmanagedDllName)
                if !string.IsNullOrEmpty(fromDeps) && File.Exists(fromDeps) {
                    return Path.GetFullPath(fromDeps)
                }
            }
            return ResolveAdjacentUnmanagedLibraryPath(
                analyzerDirectory,
                unmanagedDllName,
                OperatingSystem.IsWindows(),
                OperatingSystem.IsMacOS()
            )
        }

        internal func ResolveAdjacentUnmanagedLibraryPath(
            analyzerDirectory string,
            unmanagedDllName string,
            isWindows bool,
            isMacOS bool
        ) string? {
            if string.IsNullOrWhiteSpace(analyzerDirectory) || string.IsNullOrWhiteSpace(unmanagedDllName) {
                return nil
            }
            for candidateName in EnumerateUnmanagedLibraryCandidateNames(unmanagedDllName, isWindows, isMacOS) {
                let candidatePath = Path.Combine(analyzerDirectory, candidateName)
                if File.Exists(candidatePath) {
                    return Path.GetFullPath(candidatePath)
                }
            }
            return nil
        }

        private func EnumerateUnmanagedLibraryCandidateNames(
            unmanagedDllName string,
            isWindows bool,
            isMacOS bool
        ) sequence[string] {
            yield unmanagedDllName
            let dir = Path.GetDirectoryName(unmanagedDllName)
            let fileName = Path.GetFileName(unmanagedDllName)
            if string.IsNullOrEmpty(fileName) {
                yield break
            }
            let prefix = if string.IsNullOrEmpty(dir) {
                string.Empty
            } else {
                dir + Path.DirectorySeparatorChar.ToString()
            }
            if isWindows {
                if !fileName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase) {
                    yield prefix + fileName + ".dll"
                }
            } else if isMacOS {
                let hasExt = fileName.EndsWith(".dylib", StringComparison.OrdinalIgnoreCase)
                let hasLib = fileName.StartsWith("lib", StringComparison.Ordinal)
                if !hasLib && !hasExt {
                    yield prefix + "lib" + fileName + ".dylib"
                }
                if !hasExt {
                    yield prefix + fileName + ".dylib"
                }
                if !hasLib && hasExt {
                    yield prefix + "lib" + fileName
                }
            } else {
                let hasExt = fileName.EndsWith(".so", StringComparison.OrdinalIgnoreCase) || fileName.Contains(
                    ".so.",
                    StringComparison.OrdinalIgnoreCase
                )
                let hasLib = fileName.StartsWith("lib", StringComparison.Ordinal)
                if !hasLib && !hasExt {
                    yield prefix + "lib" + fileName + ".so"
                }
                if !hasExt {
                    yield prefix + fileName + ".so"
                }
                if !hasLib && hasExt {
                    yield prefix + "lib" + fileName
                }
            }
        }

        private func AddStaleContext(list List[AnalyzerLoadContext]?, context AnalyzerLoadContext) List[
            AnalyzerLoadContext
        ] {
            let target = list ?? List[AnalyzerLoadContext]()
            target.Add(context)
            return target
        }

        // Fail-closed positive allowlist: allows compiler worker reuse only when an analyzer
        // assembly (and every private managed dependency) has zero P/Invoke imports, zero
        // mutable static state, and references only pure-analysis types and members (#5138).
        private func AssemblyIsProvenIsolatedForWorkerReuse(bytes[]uint8) bool {
            try {
                using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(bytes))
                if !pe.HasMetadata {
                    return false
                }
                let reader = pe.GetMetadataReader()
                if reader.GetTableRowCount(TableIndex.ImplMap) > 0 {
                    return false
                }
                if !AllStaticFieldsAreImmutable(reader) {
                    return false
                }
                for handle in reader.TypeReferences {
                    if !TryResolveOutermostTypeReference(reader, handle, out var ns, out var name) ||
                        !IsAllowedPureAnalysisType(ns, name) {
                        return false
                    }
                }
                var usesScopedReflection = false
                let scopedLookupTokens = HashSet[int32]()
                for handle in reader.MemberReferences {
                    let memberRef = reader.GetMemberReference(handle)
                    if memberRef.Parent.Kind != HandleKind.TypeReference {
                        continue
                    }
                    if !TryResolveOutermostTypeReference(
                        reader,
                        cast[TypeReferenceHandle](memberRef.Parent),
                        out var ns,
                        out var typeName
                    ) {
                        return false
                    }
                    let memberName = reader.GetString(memberRef.Name)
                    if ns == "System" &&
                        typeName == "Type" &&
                        (memberName == "GetMethod" || memberName == "GetProperty") {
                        usesScopedReflection = true
                        let _ = scopedLookupTokens.Add(MetadataTokens.GetToken(handle))
                        continue
                    }
                    if (ns == "System.Reflection" && typeName == "MethodBase" && memberName == "Invoke") ||
                        (ns == "System.Reflection" && typeName == "PropertyInfo" && memberName == "GetValue") {
                        usesScopedReflection = true
                        continue
                    }
                    if !IsAllowedPureAnalysisMember(ns, typeName, memberName) {
                        return false
                    }
                }
                if usesScopedReflection && !VerifyScopedCoreMetadataReflection(pe, reader, scopedLookupTokens) {
                    return false
                }
                return true
            } catch (BadImageFormatException) {
                return false
            } catch (IOException) {
                return false
            }
        }

        private func AllStaticFieldsAreImmutable(reader MetadataReader) bool {
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                let typeNs = reader.GetString(typeDef.Namespace)
                let typeName = reader.GetString(typeDef.Name)
                for fieldHandle in typeDef.GetFields() {
                    let fieldDef = reader.GetFieldDefinition(fieldHandle)
                    if (fieldDef.Attributes & FieldAttributes.Static) == FieldAttributes(0) {
                        continue
                    }
                    if (fieldDef.Attributes & FieldAttributes.Literal) != FieldAttributes(0) {
                        continue
                    }
                    let fieldName = reader.GetString(fieldDef.Name)
                    var blob = reader.GetBlobReader(fieldDef.Signature)
                    if blob.RemainingBytes < 2 || blob.ReadByte() != uint8(0x06) {
                        return false
                    }
                    if (fieldDef.Attributes & FieldAttributes.InitOnly) == FieldAttributes(0) {
                        if !IsStatelessLambdaCacheField(reader, typeDef, typeNs, typeName, fieldName, &blob) {
                            return false
                        }
                        continue
                    }
                    if !IsImmutableFieldSignatureType(reader, &blob, 0) {
                        return false
                    }
                }
            }
            return true
        }

        private func IsStatelessLambdaCacheField(
            reader MetadataReader,
            typeDef TypeDefinition,
            typeNs string,
            typeName string,
            fieldName string,
            ref blob BlobReader
        ) bool {
            let isLambdaHost = string.IsNullOrEmpty(typeNs) &&
                (
                typeName.StartsWith("<lambda_host_", StringComparison.Ordinal) ||
                    typeName == "<>c" ||
                    typeName.StartsWith("<>c__", StringComparison.Ordinal)
            )
            if !isLambdaHost || !fieldName.StartsWith("<>9", StringComparison.Ordinal) {
                return false
            }
            for hostFieldHandle in typeDef.GetFields() {
                let hostField = reader.GetFieldDefinition(hostFieldHandle)
                if (hostField.Attributes & FieldAttributes.Static) == FieldAttributes(0) {
                    return false
                }
            }
            return IsDelegateFieldSignatureType(reader, &blob)
        }

        private func IsDelegateFieldSignatureType(reader MetadataReader, ref blob BlobReader) bool {
            SkipCustomModifiers(&blob)
            if blob.RemainingBytes == 0 {
                return false
            }
            let code = blob.ReadByte()
            if code == uint8(0x12) {
                let handle = blob.ReadTypeHandle()
                return TryResolveTypeName(reader, handle, out var ns, out var name) &&
                    ns == "System" &&
                    name == "Action"
            }
            if code == uint8(0x15) {
                if blob.RemainingBytes == 0 {
                    return false
                }
                let kind = blob.ReadByte()
                if kind != uint8(0x12) {
                    return false
                }
                let handle = blob.ReadTypeHandle()
                return TryResolveTypeName(reader, handle, out var ns, out var name) &&
                    ns == "System" &&
                    (
                    name.StartsWith("Func`", StringComparison.Ordinal) || name.StartsWith(
                        "Action`",
                        StringComparison.Ordinal
                    )
                )
            }
            return false
        }

        private func IsImmutableFieldSignatureType(reader MetadataReader, ref blob BlobReader, depth int32) bool {
            if depth > 8 {
                return false
            }
            SkipCustomModifiers(&blob)
            if blob.RemainingBytes == 0 {
                return false
            }
            let code = blob.ReadByte()
            // Primitive scalars and System.String (ECMA-335 ELEMENT_TYPE_BOOLEAN..STRING, I, U).
            if (code >= uint8(0x02) && code <= uint8(0x0E)) || code == uint8(0x18) || code == uint8(0x19) {
                return true
            }
            if code == uint8(0x11) {
                let handle = blob.ReadTypeHandle()
                return IsImmutableValueType(reader, handle)
            }
            if code == uint8(0x12) {
                let handle = blob.ReadTypeHandle()
                return IsImmutableReferenceType(reader, handle)
            }
            if code == uint8(0x15) {
                if blob.RemainingBytes == 0 {
                    return false
                }
                let kind = blob.ReadByte()
                if kind != uint8(0x11) && kind != uint8(0x12) {
                    return false
                }
                let genericDef = blob.ReadTypeHandle()
                let argCount = blob.ReadCompressedInteger()
                if !IsImmutableGenericContainer(reader, genericDef) {
                    return false
                }
                for var i = 0; i < argCount; i++ {
                    if !IsImmutableFieldSignatureType(reader, &blob, depth + 1) {
                        return false
                    }
                }
                return true
            }
            return false
        }

        private func SkipCustomModifiers(ref blob BlobReader) {
            while blob.RemainingBytes > 0 {
                let next = blob.ReadByte()
                if next == uint8(0x1F) || next == uint8(0x20) {
                    let _ = blob.ReadTypeHandle()
                } else {
                    blob.Offset = blob.Offset - 1
                    break
                }
            }
        }

        private func IsImmutableValueType(reader MetadataReader, handle EntityHandle) bool {
            if handle.Kind == HandleKind.TypeDefinition {
                let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](handle))
                return td.BaseType.Kind == HandleKind.TypeReference &&
                    TryResolveOutermostTypeReference(
                    reader,
                    cast[TypeReferenceHandle](td.BaseType),
                    out var bns,
                    out var bname
                ) &&
                    bns == "System" &&
                    bname == "Enum"
            }
            if !TryResolveTypeName(reader, handle, out var ns, out var name) {
                return false
            }
            if ns == "System" {
                return name == "DateTime" ||
                    name == "DateTimeOffset" ||
                    name == "DateOnly" ||
                    name == "TimeOnly" ||
                    name == "TimeSpan" ||
                    name == "Guid" ||
                    name == "Decimal" ||
                    name == "Half" ||
                    name == "Index" ||
                    name == "Range" ||
                    name == "DateTimeKind" ||
                    name == "StringComparison" ||
                    name == "StringSplitOptions"
            }
            if ns == "GSharp.Core.CodeAnalysis.Text" {
                return name == "TextSpan" || name == "TextLocation"
            }
            if ns == "GSharp.Core.CodeAnalysis" {
                return name == "DiagnosticSeverity"
            }
            if ns == "GSharp.Core.CodeAnalysis.Syntax" {
                return name == "SyntaxKind"
            }
            if ns == "GSharp.Core.CodeAnalysis.Symbols" {
                return name == "SymbolKind"
            }
            if ns == "GSharp.Core.CodeAnalysis.Analyzers" {
                return name == "AnalyzerScope" || name == "GeneratedCodeAnalysisFlags"
            }
            return false
        }

        private func IsImmutableReferenceType(reader MetadataReader, handle EntityHandle) bool {
            if !TryResolveTypeName(reader, handle, out var ns, out var name) {
                return false
            }
            if ns == "GSharp.Core.CodeAnalysis" && name == "DiagnosticDescriptor" {
                return true
            }
            if ns == "System" {
                return name == "StringComparer" || name == "Version" || name == "Uri"
            }
            if ns == "System.Text.RegularExpressions" && name == "Regex" {
                return true
            }
            if ns == "System.Reflection" && (name == "PropertyInfo" || name == "MethodInfo") {
                return true
            }
            return false
        }

        private func IsImmutableGenericContainer(reader MetadataReader, handle EntityHandle) bool {
            if !TryResolveTypeName(reader, handle, out var ns, out var name) {
                return false
            }
            if ns == "System.Collections.Immutable" {
                return name == "ImmutableArray`1" ||
                    name == "ImmutableHashSet`1" ||
                    name == "ImmutableList`1" ||
                    name == "ImmutableDictionary`2" ||
                    name == "ImmutableSortedSet`1" ||
                    name == "ImmutableSortedDictionary`2"
            }
            if ns == "System.Collections.Frozen" {
                return name == "FrozenSet`1" || name == "FrozenDictionary`2"
            }
            if ns == "System" && name == "Nullable`1" {
                return true
            }
            return false
        }

        private func TryResolveTypeName(
            reader MetadataReader,
            handle EntityHandle,
            out ns string,
            out name string
        ) bool {
            if handle.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(cast[TypeReferenceHandle](handle))
                // Reject nested TypeReferences (such as ImmutableArray<T>.Builder) so a mutable
                // nested type is never mistaken for its immutable enclosing type (#5138).
                if tr.ResolutionScope.Kind == HandleKind.TypeReference {
                    ns = string.Empty
                    name = string.Empty
                    return false
                }
                ns = reader.GetString(tr.Namespace)
                name = reader.GetString(tr.Name)
                return true
            }
            ns = string.Empty
            name = string.Empty
            return false
        }

        // Permits Type.GetProperty/GetMethod and PropertyInfo.GetValue/MethodBase.Invoke only when
        // every lookup occurs inside a .cctor on a compile-time GSharp.Core.CodeAnalysis.Binding/Symbols
        // type token stored directly into an InitOnly static field (#5138).
        private func VerifyScopedCoreMetadataReflection(
            pe PEReader,
            reader MetadataReader,
            scopedLookupTokens HashSet[int32]
        ) bool {
            if scopedLookupTokens.Count == 0 {
                return false
            }
            var getTypeFromHandleToken = 0
            for mh in reader.MemberReferences {
                let mr = reader.GetMemberReference(mh)
                if mr.Parent.Kind == HandleKind.TypeReference &&
                    TryResolveOutermostTypeReference(
                    reader,
                    cast[TypeReferenceHandle](mr.Parent),
                    out var ns,
                    out var tname
                ) &&
                    ns == "System" &&
                    tname == "Type" &&
                    reader.GetString(mr.Name) == "GetTypeFromHandle" {
                    getTypeFromHandleToken = MetadataTokens.GetToken(mh)
                    break
                }
            }
            if getTypeFromHandleToken == 0 {
                return false
            }
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if methodDef.RelativeVirtualAddress == 0 {
                        continue
                    }
                    let methodName = reader.GetString(methodDef.Name)
                    let body = pe.GetMethodBody(methodDef.RelativeVirtualAddress)
                    let il = body.GetILBytes()
                    if il == nil {
                        return false
                    }
                    if !VerifyMethodReflectionCalls(
                        reader,
                        il,
                        methodName == ".cctor",
                        getTypeFromHandleToken,
                        scopedLookupTokens
                    ) {
                        return false
                    }
                }
            }
            return true
        }

        private func VerifyMethodReflectionCalls(
            reader MetadataReader,
            il[]uint8,
            isStaticConstructor bool,
            getTypeFromHandleToken int32,
            scopedLookupTokens HashSet[int32]
        ) bool {
            var stage = 0
            var offset = 0
            while offset < il.Length {
                let op = il[offset]
                if !TryReadInstructionLength(il, offset, out var length) {
                    return false
                }
                if (op == uint8(0x28) || op == uint8(0x6F)) && length == 5 {
                    let token = ReadInt32LittleEndian(il, offset + 1)
                    if scopedLookupTokens.Contains(token) {
                        if !isStaticConstructor || (stage != 3 && stage != 4) {
                            return false
                        }
                        let nextOffset = offset + length
                        if nextOffset + 5 > il.Length || il[nextOffset] != uint8(0x80) {
                            return false
                        }
                        let fieldToken = ReadInt32LittleEndian(il, nextOffset + 1)
                        let fieldHandle = MetadataTokens.EntityHandle(fieldToken)
                        if fieldHandle.Kind != HandleKind.FieldDefinition {
                            return false
                        }
                        let fd = reader.GetFieldDefinition(cast[FieldDefinitionHandle](fieldHandle))
                        if (fd.Attributes & (FieldAttributes.Static | FieldAttributes.InitOnly)) !=
                        (FieldAttributes.Static | FieldAttributes.InitOnly) {
                            return false
                        }
                        stage = 0
                    } else if op == uint8(0x28) && token == getTypeFromHandleToken && stage == 1 {
                        stage = 2
                    } else {
                        stage = 0
                    }
                } else if op == uint8(0xD0) && length == 5 {
                    let token = ReadInt32LittleEndian(il, offset + 1)
                    let tokenHandle = MetadataTokens.EntityHandle(token)
                    stage = if isStaticConstructor &&
                        tokenHandle.Kind == HandleKind.TypeReference &&
                        TryResolveOutermostTypeReference(
                        reader,
                        cast[TypeReferenceHandle](tokenHandle),
                        out var ns,
                        out var _
                    ) &&
                        (
                        ns == "GSharp.Core.CodeAnalysis.Binding" || ns.StartsWith(
                            "GSharp.Core.CodeAnalysis.Binding.",
                            StringComparison.Ordinal
                        ) ||
                            ns == "GSharp.Core.CodeAnalysis.Symbols" ||
                            ns.StartsWith("GSharp.Core.CodeAnalysis.Symbols.", StringComparison.Ordinal)
                    ) {
                        1
                    } else {
                        0
                    }
                } else if op == uint8(0x72) && stage == 2 {
                    stage = 3
                } else if (stage == 3 || stage == 4) &&
                    ((op >= uint8(0x15) && op <= uint8(0x20)) || op == uint8(0x60)) {
                    stage = 4
                } else {
                    stage = 0
                }
                offset += length
            }
            return true
        }

        private func ReadInt32LittleEndian(bytes[]uint8, offset int32) int32 -> int32(bytes[offset]) |
        (int32(bytes[offset + 1]) << 8) |
        (int32(bytes[offset + 2]) << 16) |
        (int32(bytes[offset + 3]) << 24)

        // Returns the exact ECMA-335 IL instruction byte length at offset, or false if malformed.
        private func TryReadInstructionLength(il[]uint8, offset int32, out length int32) bool {
            let op = il[offset]
            if op == uint8(0xFE) {
                if offset + 1 >= il.Length {
                    length = 0
                    return false
                }
                let op2 = il[offset + 1]
                if op2 == uint8(0x09) ||
                    op2 == uint8(0x0A) ||
                    op2 == uint8(0x0B) ||
                    op2 == uint8(0x0C) ||
                    op2 == uint8(0x0D) ||
                    op2 == uint8(0x0E) {
                    length = 4
                } else if op2 == uint8(0x06) ||
                    op2 == uint8(0x07) ||
                    op2 == uint8(0x15) ||
                    op2 == uint8(0x16) ||
                    op2 == uint8(0x1C) {
                    length = 6
                } else if op2 == uint8(0x12) {
                    length = 3
                } else {
                    length = 2
                }
                return offset + length <= il.Length
            }
            if op == uint8(0x45) {
                if offset + 5 > il.Length {
                    length = 0
                    return false
                }
                let count = ReadInt32LittleEndian(il, offset + 1)
                if count < 0 || int64(offset) + 5L + int64(count) * 4L > int64(il.Length) {
                    length = 0
                    return false
                }
                length = 5 + count * 4
                return true
            }
            if (op >= uint8(0x0E) && op <= uint8(0x13)) ||
                op == uint8(0x1F) ||
                (op >= uint8(0x2B) && op <= uint8(0x37)) ||
                op == uint8(0xDE) {
                length = 2
            } else if op == uint8(0x20) ||
                op == uint8(0x22) ||
                op == uint8(0x27) ||
                op == uint8(0x28) ||
                op == uint8(0x29) ||
                (op >= uint8(0x38) && op <= uint8(0x44)) ||
                op == uint8(0x6F) ||
                op == uint8(0x70) ||
                op == uint8(0x71) ||
                op == uint8(0x72) ||
                op == uint8(0x73) ||
                op == uint8(0x74) ||
                op == uint8(0x75) ||
                op == uint8(0x79) ||
                (op >= uint8(0x7B) && op <= uint8(0x81)) ||
                op == uint8(0x8C) ||
                op == uint8(0x8D) ||
                op == uint8(0x8F) ||
                op == uint8(0xA3) ||
                op == uint8(0xA4) ||
                op == uint8(0xA5) ||
                op == uint8(0xC2) ||
                op == uint8(0xC6) ||
                op == uint8(0xD0) ||
                op == uint8(0xDD) {
                length = 5
            } else if op == uint8(0x21) || op == uint8(0x23) {
                length = 9
            } else {
                length = 1
            }
            return offset + length <= il.Length
        }

        private func TryResolveOutermostTypeReference(
            reader MetadataReader,
            handle TypeReferenceHandle,
            out ns string,
            out name string
        ) bool {
            var current = reader.GetTypeReference(handle)
            var depth = 0
            while current.ResolutionScope.Kind == HandleKind.TypeReference {
                depth++
                if depth > 16 {
                    ns = string.Empty
                    name = string.Empty
                    return false
                }
                current = reader.GetTypeReference(cast[TypeReferenceHandle](current.ResolutionScope))
            }
            ns = reader.GetString(current.Namespace)
            name = reader.GetString(current.Name)
            return true
        }

        private func IsAllowedPureAnalysisMember(ns string, typeName string, memberName string) bool {
            if ns == "System" && typeName == "Type" {
                return memberName == "GetTypeFromHandle" ||
                    memberName == "op_Equality" ||
                    memberName == "op_Inequality" ||
                    memberName == "get_FullName" ||
                    memberName == "get_Name" ||
                    memberName == "get_Namespace" ||
                    memberName == "get_BaseType" ||
                    memberName == "get_IsAbstract" ||
                    memberName == "get_IsInterface" ||
                    memberName == "get_IsValueType" ||
                    memberName == "get_IsEnum" ||
                    memberName == "get_IsPrimitive" ||
                    memberName == "get_IsArray" ||
                    memberName == "get_IsGenericType" ||
                    memberName == "get_IsGenericTypeDefinition" ||
                    memberName == "get_IsByRef" ||
                    memberName == "get_IsPointer" ||
                    memberName == "get_HasElementType" ||
                    memberName == "GetElementType" ||
                    memberName == "GetGenericArguments" ||
                    memberName == "GetGenericTypeDefinition" ||
                    memberName == "GetInterfaces" ||
                    memberName == "IsAssignableFrom" ||
                    memberName == "IsAssignableTo"
            }
            if ns == "System.Reflection" && typeName == "MemberInfo" {
                return memberName == "get_Name" || memberName == "get_DeclaringType"
            }
            if ns == "System.Reflection" &&
                (
                typeName == "MethodBase" ||
                    typeName == "MethodInfo" ||
                    typeName == "PropertyInfo" ||
                    typeName == "EventInfo"
            ) {
                return memberName == "get_Name" || memberName == "get_DeclaringType"
            }
            if ns == "System.Text" && typeName == "Encoding" {
                return memberName == "get_UTF8" ||
                    memberName == "get_ASCII" ||
                    memberName == "get_Unicode" ||
                    memberName == "get_BigEndianUnicode" ||
                    memberName == "get_UTF32" ||
                    memberName == "get_Latin1" ||
                    memberName == "get_Default" ||
                    memberName == "get_WebName" ||
                    memberName == "get_EncodingName" ||
                    memberName == "get_CodePage" ||
                    memberName == "GetBytes" ||
                    memberName == "GetChars" ||
                    memberName == "GetString" ||
                    memberName == "GetByteCount" ||
                    memberName == "GetCharCount" ||
                    memberName == "GetMaxByteCount" ||
                    memberName == "GetMaxCharCount" ||
                    memberName == "GetPreamble" ||
                    memberName == "GetDecoder" ||
                    memberName == "GetEncoder" ||
                    memberName == "TryGetBytes" ||
                    memberName == "TryGetChars"
            }
            if ns == "System.Globalization" && typeName == "CultureInfo" {
                return memberName == ".ctor" ||
                    memberName == "get_CurrentCulture" ||
                    memberName == "set_CurrentCulture" ||
                    memberName == "get_CurrentUICulture" ||
                    memberName == "set_CurrentUICulture" ||
                    memberName == "get_InvariantCulture" ||
                    memberName == "get_Name" ||
                    memberName == "get_TwoLetterISOLanguageName" ||
                    memberName == "get_NumberFormat" ||
                    memberName == "get_DateTimeFormat" ||
                    memberName == "get_CompareInfo" ||
                    memberName == "get_TextInfo" ||
                    memberName == "GetCultureInfo" ||
                    memberName == "GetFormat"
            }
            if ns == "System.Runtime.CompilerServices" && typeName == "RuntimeHelpers" {
                return memberName == "GetHashCode" ||
                    memberName == "InitializeArray" ||
                    memberName == "IsReferenceOrContainsReferences" ||
                    memberName == "GetSubArray" ||
                    memberName == "OffsetToStringData"
            }
            if ns == "System.Threading" && typeName == "CancellationToken" {
                return memberName == "get_IsCancellationRequested" ||
                    memberName == "ThrowIfCancellationRequested" ||
                    memberName == "get_CanBeCanceled" ||
                    memberName == "get_None" ||
                    memberName == "Equals" ||
                    memberName == "GetHashCode" ||
                    memberName == "op_Equality" ||
                    memberName == "op_Inequality"
            }
            if ns == "System.IO" && typeName == "Path" {
                return memberName == "GetFileName" ||
                    memberName == "GetFileNameWithoutExtension" ||
                    memberName == "GetExtension" ||
                    memberName == "GetDirectoryName" ||
                    memberName == "Combine" ||
                    memberName == "Join" ||
                    memberName == "ChangeExtension" ||
                    memberName == "HasExtension" ||
                    memberName == "IsPathRooted" ||
                    memberName == "IsPathFullyQualified" ||
                    memberName == "GetPathRoot" ||
                    memberName == "TrimEndingDirectorySeparator" ||
                    memberName == "EndsInDirectorySeparator" ||
                    memberName == "DirectorySeparatorChar" ||
                    memberName == "AltDirectorySeparatorChar" ||
                    memberName == "PathSeparator" ||
                    memberName == "VolumeSeparatorChar" ||
                    memberName == "GetInvalidFileNameChars" ||
                    memberName == "GetInvalidPathChars"
            }
            if ns == "System" && (typeName == "DateTime" || typeName == "DateTimeOffset") {
                return memberName != "get_Now" && memberName != "get_UtcNow" && memberName != "get_Today"
            }
            if ns == "System" && typeName == "Guid" {
                return memberName != "NewGuid" && memberName != "CreateVersion7"
            }
            if ns == "System.Text.RegularExpressions" && typeName == "Regex" {
                return memberName != "set_CacheSize"
            }
            return true
        }

        private func IsAllowedPureAnalysisType(ns string, name string) bool {
            if ns == "GSharp.Core.CodeAnalysis" ||
                (
                ns.StartsWith("GSharp.Core.CodeAnalysis.", StringComparison.Ordinal) && !ns.StartsWith(
                    "GSharp.Core.CodeAnalysis.Execution",
                    StringComparison.Ordinal
                )
            ) {
                return true
            }
            if ns == "System.Collections" ||
                ns == "System.Collections.Generic" ||
                ns == "System.Collections.Immutable" ||
                ns == "System.Collections.ObjectModel" ||
                ns == "System.Collections.Frozen" ||
                ns == "System.Collections.Concurrent" ||
                ns == "System.Linq" ||
                ns == "System.Buffers" ||
                ns == "System.Numerics" ||
                ns == "System.CodeDom.Compiler" ||
                ns == "System.Diagnostics.CodeAnalysis" ||
                ns == "System.Runtime.Versioning" {
                return true
            }
            if ns == "System.Text" {
                return name == "StringBuilder" ||
                    name == "Rune" ||
                    name == "CompositeFormat" ||
                    name == "Encoding" ||
                    name == "UTF8Encoding" ||
                    name == "ASCIIEncoding" ||
                    name == "UnicodeEncoding" ||
                    name == "UTF32Encoding"
            }
            if ns == "System.Text.RegularExpressions" {
                return name == "Regex" ||
                    name == "RegexOptions" ||
                    name == "Match" ||
                    name == "MatchCollection" ||
                    name == "Group" ||
                    name == "GroupCollection" ||
                    name == "Capture" ||
                    name == "CaptureCollection"
            }
            if ns == "System.Globalization" {
                return name == "CultureInfo" ||
                    name == "CompareInfo" ||
                    name == "CompareOptions" ||
                    name == "NumberFormatInfo" ||
                    name == "DateTimeFormatInfo" ||
                    name == "NumberStyles" ||
                    name == "DateTimeStyles" ||
                    name == "TextInfo" ||
                    name == "StringInfo" ||
                    name == "CharUnicodeInfo" ||
                    name == "UnicodeCategory" ||
                    name == "Calendar" ||
                    name == "GregorianCalendar"
            }
            if ns == "System.Diagnostics" {
                return name == "DebuggableAttribute" ||
                    name == "DebuggerDisplayAttribute" ||
                    name == "DebuggerBrowsableAttribute" ||
                    name == "DebuggerBrowsableState" ||
                    name == "DebuggerHiddenAttribute" ||
                    name == "DebuggerNonUserCodeAttribute" ||
                    name == "DebuggerStepThroughAttribute" ||
                    name == "ConditionalAttribute"
            }
            if ns == "System.Runtime.CompilerServices" {
                return name == "NullableAttribute" ||
                    name == "NullableContextAttribute" ||
                    name == "NullablePublicOnlyAttribute" ||
                    name == "DefaultInterpolatedStringHandler" ||
                    name == "InterpolatedStringHandlerAttribute" ||
                    name == "InterpolatedStringHandlerArgumentAttribute" ||
                    name == "CompilerGeneratedAttribute" ||
                    name == "ExtensionAttribute" ||
                    name == "IsReadOnlyAttribute" ||
                    name == "IsByRefLikeAttribute" ||
                    name == "RefSafetyRulesAttribute" ||
                    name == "RequiredMemberAttribute" ||
                    name == "SetsRequiredMembersAttribute" ||
                    name == "IsExternalInit" ||
                    name == "ParamCollectionAttribute" ||
                    name == "RuntimeHelpers" ||
                    name == "TupleElementNamesAttribute" ||
                    name == "DynamicAttribute" ||
                    name == "MethodImplAttribute" ||
                    name == "MethodImplOptions" ||
                    name == "CallerFilePathAttribute" ||
                    name == "CallerLineNumberAttribute" ||
                    name == "CallerMemberNameAttribute" ||
                    name == "CallerArgumentExpressionAttribute" ||
                    name == "ScopedRefAttribute" ||
                    name == "InlineArrayAttribute" ||
                    name == "CollectionBuilderAttribute" ||
                    name == "OverloadResolutionPriorityAttribute" ||
                    name == "IteratorStateMachineAttribute" ||
                    name == "ConditionalWeakTable`2"
            }
            if ns == "System.IO" {
                return name == "Path" ||
                    name == "MemoryStream" ||
                    name == "StringReader" ||
                    name == "StringWriter" ||
                    name == "TextReader" ||
                    name == "TextWriter" ||
                    name == "Stream" ||
                    name == "BinaryReader" ||
                    name == "BinaryWriter" ||
                    name == "IOException" ||
                    name == "EndOfStreamException" ||
                    name == "InvalidDataException" ||
                    name == "SearchOption"
            }
            if ns == "System.Threading" {
                return name == "CancellationToken" ||
                    name == "Interlocked" ||
                    name == "Volatile" ||
                    name == "Monitor" ||
                    name == "Lock" ||
                    name == "SpinLock" ||
                    name == "SpinWait" ||
                    name == "LazyThreadSafetyMode"
            }
            if ns == "System.Reflection" {
                return name == "AssemblyCompanyAttribute" ||
                    name == "AssemblyConfigurationAttribute" ||
                    name == "AssemblyCopyrightAttribute" ||
                    name == "AssemblyDescriptionAttribute" ||
                    name == "AssemblyFileVersionAttribute" ||
                    name == "AssemblyInformationalVersionAttribute" ||
                    name == "AssemblyMetadataAttribute" ||
                    name == "AssemblyProductAttribute" ||
                    name == "AssemblyTitleAttribute" ||
                    name == "AssemblyVersionAttribute" ||
                    name == "AssemblyTrademarkAttribute" ||
                    name == "AssemblyCultureAttribute" ||
                    name == "DefaultMemberAttribute" ||
                    name == "ObfuscationAttribute" ||
                    name == "BindingFlags" ||
                    name == "MemberInfo" ||
                    name == "MethodBase" ||
                    name == "MethodInfo" ||
                    name == "PropertyInfo" ||
                    name == "EventInfo"
            }
            if ns == "System" {
                return IsAllowedSystemType(name)
            }
            return false
        }

        private func IsAllowedSystemType(name string) bool {
            if name == "Object" ||
                name == "ValueType" ||
                name == "Enum" ||
                name == "Void" ||
                name == "String" ||
                name == "Char" ||
                name == "Boolean" ||
                name == "Byte" ||
                name == "SByte" ||
                name == "Int16" ||
                name == "UInt16" ||
                name == "Int32" ||
                name == "UInt32" ||
                name == "Int64" ||
                name == "UInt64" ||
                name == "IntPtr" ||
                name == "UIntPtr" ||
                name == "Half" ||
                name == "Single" ||
                name == "Double" ||
                name == "Decimal" ||
                name == "Guid" ||
                name == "DateTime" ||
                name == "DateTimeKind" ||
                name == "DateTimeOffset" ||
                name == "DateOnly" ||
                name == "TimeOnly" ||
                name == "TimeSpan" ||
                name == "Array" ||
                name == "ArraySegment`1" ||
                name == "Span`1" ||
                name == "ReadOnlySpan`1" ||
                name == "Memory`1" ||
                name == "ReadOnlyMemory`1" ||
                name == "Range" ||
                name == "Index" ||
                name == "Nullable`1" ||
                name == "Nullable" ||
                name == "EventArgs" ||
                name == "EventHandler" ||
                name == "EventHandler`1" ||
                name == "MulticastDelegate" ||
                name == "Predicate`1" ||
                name == "Comparison`1" ||
                name == "Converter`2" ||
                name == "Attribute" ||
                name == "AttributeUsageAttribute" ||
                name == "AttributeTargets" ||
                name == "FlagsAttribute" ||
                name == "ObsoleteAttribute" ||
                name == "ParamArrayAttribute" ||
                name == "SerializableAttribute" ||
                name == "NonSerializedAttribute" ||
                name == "CLSCompliantAttribute" ||
                name == "IDisposable" ||
                name == "IAsyncDisposable" ||
                name == "IEquatable`1" ||
                name == "IComparable" ||
                name == "IComparable`1" ||
                name == "ICloneable" ||
                name == "IFormattable" ||
                name == "ISpanFormattable" ||
                name == "IUtf8SpanFormattable" ||
                name == "IFormatProvider" ||
                name == "IConvertible" ||
                name == "StringComparer" ||
                name == "StringComparison" ||
                name == "StringSplitOptions" ||
                name == "MidpointRounding" ||
                name == "Math" ||
                name == "MathF" ||
                name == "Convert" ||
                name == "BitConverter" ||
                name == "HashCode" ||
                name == "MemoryExtensions" ||
                name == "Type" ||
                name == "TypeCode" ||
                name == "RuntimeTypeHandle" ||
                name == "RuntimeFieldHandle" ||
                name == "RuntimeMethodHandle" ||
                name == "Lazy`1" ||
                name == "WeakReference" ||
                name == "WeakReference`1" ||
                name == "Uri" ||
                name == "UriKind" ||
                name == "Version" {
                return true
            }
            if name.StartsWith("Func`", StringComparison.Ordinal) || name == "Action" || name.StartsWith(
                "Action`",
                StringComparison.Ordinal
            ) ||
                name == "Tuple" ||
                name.StartsWith("Tuple`", StringComparison.Ordinal) || name == "ValueTuple" || name.StartsWith(
                "ValueTuple`",
                StringComparison.Ordinal
            ) {
                return true
            }
            return name == "Exception" ||
                name == "SystemException" ||
                name == "ArgumentException" ||
                name == "ArgumentNullException" ||
                name == "ArgumentOutOfRangeException" ||
                name == "InvalidOperationException" ||
                name == "NotSupportedException" ||
                name == "NotImplementedException" ||
                name == "NullReferenceException" ||
                name == "IndexOutOfRangeException" ||
                name == "FormatException" ||
                name == "OverflowException" ||
                name == "ArithmeticException" ||
                name == "DivideByZeroException" ||
                name == "InvalidCastException" ||
                name == "ObjectDisposedException" ||
                name == "OperationCanceledException" ||
                name == "TimeoutException" ||
                name == "AggregateException" ||
                name == "RankException" ||
                name == "ArrayTypeMismatchException" ||
                name == "OutOfMemoryException" ||
                name == "StackOverflowException"
        }

        private func ComputeFileContentHash(fullPath string)[]uint8 {
            try {
                using let stream = File.OpenRead(fullPath)
                return SHA256.HashData(stream)
            } catch (IOException) {
                return Array.Empty[uint8]()
            } catch (UnauthorizedAccessException) {
                return Array.Empty[uint8]()
            }
        }

        private func FileContentHashMatches(fullPath string, expectedHash[]uint8) bool {
            if expectedHash.Length == 0 {
                return false
            }
            let actual = ComputeFileContentHash(fullPath)
            if actual.Length != expectedHash.Length {
                return false
            }
            for var i = 0; i < actual.Length; i++ {
                if actual[i] != expectedHash[i] {
                    return false
                }
            }
            return true
        }

        private func TryUnload(context AnalyzerLoadContext) {
            try {
                context.Unload()
            } catch (InvalidOperationException) { }
        }

        private func DescribeZeroDiscovery(assembly Assembly, fullPath string, exportedTypes[]Type) string {
            let sb = StringBuilder()
            try {
                let hostBase = typeof(GSharpDiagnosticAnalyzer)
                sb.Append("Forensics: exportedTypes=").Append(exportedTypes.Length)
                let fileInfo = FileInfo(fullPath)
                sb
                    .Append("; file(size=")
                    .Append(
                    if fileInfo.Exists {
                        fileInfo.Length
                    } else {
                        int64(-1)
                    }
                )
                    .Append(", mvid=")
                    .Append(assembly.ManifestModule.ModuleVersionId)
                    .Append(')')
                let referencedCore = assembly.GetReferencedAssemblies().FirstOrDefault(
                    (name AssemblyName) -> string.Equals(
                        name.Name,
                        hostBase.Assembly.GetName().Name,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                sb
                    .Append("; referencedCore=")
                    .Append(referencedCore?.Version?.ToString() ?? "<none>")
                    .Append("; hostCore(version=")
                    .Append(hostBase.Assembly.GetName().Version)
                    .Append(", location=")
                    .Append(hostBase.Assembly.Location)
                    .Append(", mvid=")
                    .Append(hostBase.Assembly.ManifestModule.ModuleVersionId)
                    .Append(')')
                for type in exportedTypes {
                    let namedAttribute = type.GetCustomAttributesData().Any(
                        (attribute CustomAttributeData) -> attribute
                            .AttributeType
                            .Name == "GSharpDiagnosticAnalyzerAttribute"
                    )
                    let analyzerBase Type? = FindAnalyzerBase(type, hostBase.FullName)
                    if !namedAttribute && analyzerBase == nil {
                        continue
                    }
                    sb
                        .Append("; candidate ")
                        .Append(type.FullName)
                        .Append("(abstract=")
                        .Append(type.IsAbstract)
                        .Append(", namedAttr=")
                        .Append(namedAttribute)
                        .Append(", assignable=")
                        .Append(hostBase.IsAssignableFrom(type))
                    if analyzerBase != nil {
                        sb
                            .Append(", baseAssembly=")
                            .Append(analyzerBase.Assembly.GetName().Version)
                            .Append('@')
                            .Append(analyzerBase.Assembly.Location)
                            .Append(", baseMvid=")
                            .Append(analyzerBase.Assembly.ManifestModule.ModuleVersionId)
                            .Append(", baseIsHost=")
                            .Append(object.ReferenceEquals(analyzerBase.Assembly, hostBase.Assembly))
                    }
                    sb.Append(')')
                }
            } catch (forensics Exception) when !(forensics is OutOfMemoryException) &&
                !(forensics is StackOverflowException) {
                sb
                    .Append("; forensics-failed: ")
                    .Append(forensics.GetType().Name)
                    .Append(": ")
                    .Append(forensics.Message)
            }
            return sb.ToString()
        }

        private func FindAnalyzerBase(type Type, analyzerBaseFullName string?) Type? {
            for var current Type? = type.BaseType; current != nil; current = current!!.BaseType {
                if current.FullName == analyzerBaseFullName {
                    return current
                }
            }
            return nil
        }

        private func DescribeLoadException(ex Exception) string {
            let sb = StringBuilder()
            sb.Append(ex.GetType().Name).Append(": ").Append(ex.Message)
            if ex is ReflectionTypeLoadException typeLoad {
                for loaderException in typeLoad.LoaderExceptions.Take(5) {
                    if loaderException != nil {
                        sb
                            .Append(" | loader: ")
                            .Append(loaderException.GetType().Name)
                            .Append(": ")
                            .Append(loaderException.Message)
                    }
                }
            }
            for var inner Exception? = ex.InnerException; inner != nil; inner = inner!!.InnerException {
                sb.Append(" | inner: ").Append(inner.GetType().Name).Append(": ").Append(inner.Message)
            }
            return sb.ToString()
        }

        private func CheckCoreVersion(
            assembly Assembly,
            path string,
            hostDiagnostics ImmutableArray[Diagnostic].Builder
        ) {
            let hostCore = typeof(GSharpDiagnosticAnalyzer).Assembly.GetName()
            let referencedCore = assembly.GetReferencedAssemblies().FirstOrDefault(
                (name AssemblyName) -> string.Equals(name.Name, hostCore.Name, StringComparison.OrdinalIgnoreCase)
            )
            if referencedCore?.Version is {} referencedVersion &&
                hostCore.Version is {} hostVersion &&
                referencedVersion != hostVersion {
                hostDiagnostics.Add(
                    Diagnostic.Create(
                        DiagnosticDescriptors.AnalyzerCoreVersionMismatch,
                        default(TextLocation),
                        path,
                        referencedVersion,
                        hostVersion
                    )
                )
            }
        }
    }
}
