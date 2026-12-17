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
        // assembly (and every private managed dependency) has zero P/Invoke imports and
        // references only pure-analysis types and members (#5138).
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
                for handle in reader.TypeReferences {
                    if !TryResolveOutermostTypeReference(reader, handle, out var ns, out var name) ||
                        !IsAllowedPureAnalysisType(ns, name) {
                        return false
                    }
                }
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
                    if !IsAllowedPureAnalysisMember(ns, typeName, reader.GetString(memberRef.Name)) {
                        return false
                    }
                }
                return true
            } catch (BadImageFormatException) {
                return false
            } catch (IOException) {
                return false
            }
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
            if ns == "System.Reflection" && typeName == "Assembly" {
                return memberName == "GetName" ||
                    memberName == "GetTypes" ||
                    memberName == "GetExportedTypes" ||
                    memberName == "GetType" ||
                    memberName == "GetCustomAttributes" ||
                    memberName == "GetCustomAttributesData" ||
                    memberName == "get_FullName" ||
                    memberName == "get_Location" ||
                    memberName == "get_ManifestModule" ||
                    memberName == "get_Modules" ||
                    memberName == "GetReferencedAssemblies" ||
                    memberName == "GetExecutingAssembly" ||
                    memberName == "GetCallingAssembly" ||
                    memberName == "GetEntryAssembly"
            }
            if ns == "System" && typeName == "Type" {
                return memberName != "GetType" && memberName != "InvokeMember" && memberName != "ReflectionOnlyGetType"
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
                ns == "System.Text" ||
                ns == "System.Text.RegularExpressions" ||
                ns == "System.Buffers" ||
                ns == "System.Numerics" ||
                ns == "System.CodeDom.Compiler" ||
                ns == "System.Diagnostics.CodeAnalysis" ||
                ns == "System.Runtime.Versioning" ||
                ns == "System.Globalization" {
                return true
            }
            if ns == "System.Diagnostics" {
                return name == "DebuggableAttribute" ||
                    name == "DebuggerDisplayAttribute" ||
                    name == "DebuggerBrowsableAttribute" ||
                    name == "DebuggerBrowsableState" ||
                    name == "DebuggerHiddenAttribute" ||
                    name == "DebuggerNonUserCodeAttribute" ||
                    name == "DebuggerStepThroughAttribute" ||
                    name == "ConditionalAttribute" ||
                    name == "Debug" ||
                    name == "Stopwatch"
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
                    name == "CancellationTokenRegistration" ||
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
                    name == "MemberTypes" ||
                    name == "TypeInfo" ||
                    name == "MethodBase" ||
                    name == "MethodInfo" ||
                    name == "MethodAttributes" ||
                    name == "PropertyInfo" ||
                    name == "FieldInfo" ||
                    name == "EventInfo" ||
                    name == "ParameterInfo" ||
                    name == "ConstructorInfo" ||
                    name == "CustomAttributeData" ||
                    name == "CustomAttributeExtensions" ||
                    name == "AssemblyName" ||
                    name == "Assembly"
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
                name == "Version" ||
                name == "Random" {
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
