// <copyright file="WorkspaceState.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Threading
import SystemObject = System.Object

/// Manages all projects in the workspace and provides file-to-project mapping.
open class WorkspaceState {
    /// Default LRU cap on warm unopened projects retained in memory (issue #6326).
    internal const DefaultMaxWarmUnopenedProjects int32 = 4

    private let projects ConcurrentDictionary[string, ProjectState] = ConcurrentDictionary[string, ProjectState](
        StringComparer.OrdinalIgnoreCase
    )
    private let fileToProject ConcurrentDictionary[string, string] = ConcurrentDictionary[string, string](
        StringComparer.OrdinalIgnoreCase
    )
    private let openBuffers ConcurrentDictionary[string, string] = ConcurrentDictionary[string, string](
        StringComparer.OrdinalIgnoreCase
    )
    private let timeProvider TimeProvider
    private let trimLock object = SystemObject()
    private var maxWarmUnopenedProjects int32 = DefaultMaxWarmUnopenedProjects
    private var idleEvictionTimeoutTicks int64 = TimeSpan.FromMinutes(5).Ticks

    /// Initializes a new instance of the (cref:WorkspaceState) class.
    init() {
        timeProvider = TimeProvider.System
    }

    internal init(timeProvider TimeProvider) {
        this.timeProvider = timeProvider ?? throw ArgumentNullException("timeProvider")
    }

    /// Gets or sets the workspace root path.
    prop RootPath string?

    /// Gets or sets the maximum number of unopened projects whose bound compilation state is
    /// retained before least-recently-used unopened projects are evicted (issue #6326).
    prop MaxWarmUnopenedProjects int32 {
        get -> Volatile.Read(&maxWarmUnopenedProjects)
        set {
            if value < 0 {
                throw ArgumentOutOfRangeException("value", "MaxWarmUnopenedProjects cannot be negative.")
            }
            Volatile.Write(&maxWarmUnopenedProjects, value)
        }
    }

    /// Gets or sets the idle duration after which an unopened project's bound compilation state
    /// becomes eligible for eviction (issue #6326). Set to (cref:Timeout.InfiniteTimeSpan) to
    /// disable time-based idle eviction while retaining LRU cap eviction.
    prop IdleEvictionTimeout TimeSpan {
        get -> TimeSpan.FromTicks(Interlocked.Read(&idleEvictionTimeoutTicks))
        set {
            if value < TimeSpan.Zero && value != Timeout.InfiniteTimeSpan {
                throw ArgumentOutOfRangeException(
                    "value",
                    "IdleEvictionTimeout must be non-negative or Timeout.InfiniteTimeSpan."
                )
            }
            Interlocked.Exchange(&idleEvictionTimeoutTicks, value.Ticks)
        }
    }

    internal prop TimeProvider TimeProvider -> timeProvider

    /// Gets all projects in the workspace.
    prop Projects IReadOnlyCollection[ProjectState] -> projects.Values.ToList()

    /// Adds a project to the workspace.
    /// @param projectFilePath Absolute path to the `.gsproj` file.
    /// @returns The created (cref:ProjectState).
    func AddProject(projectFilePath string) ProjectState {
        let normalized = Path.GetFullPath(projectFilePath)
        let project = ProjectState(normalized, timeProvider, this)
        while true {
            if projects.TryGetValue(normalized, out var existing) {
                if projects.TryUpdate(normalized, project, existing) {
                    RemoveFileMappingsForProject(existing.ProjectFilePath)
                    existing.Retire()
                    break
                }
            } else if projects.TryAdd(normalized, project) {
                break
            }
        }
        return project
    }

    /// Removes a project from the workspace and retires its compilation and reference resolver
    /// (issue #6325).
    /// @param projectFilePath Absolute path to the `.gsproj` file.
    /// @returns True if the project was found and removed.
    func RemoveProject(projectFilePath string) bool {
        let normalized = Path.GetFullPath(projectFilePath)
        if projects.TryRemove(normalized, out var project) {
            RemoveFileMappingsForProject(project.ProjectFilePath)
            project.Retire()
            return true
        }
        return false
    }

    /// Removes and retires every project in the workspace during server shutdown.
    internal func RetireAllProjects() {
        for key in projects.Keys.ToArray() {
            if projects.TryRemove(key, out var project) {
                RemoveFileMappingsForProject(project.ProjectFilePath)
                project.Retire()
            }
        }
    }

    private func RemoveFileMappingsForProject(projectFilePath string) {
        lock trimLock {
            for pair in fileToProject.ToArray() {
                if string.Equals(pair.Value, projectFilePath, StringComparison.OrdinalIgnoreCase) {
                    fileToProject.TryRemove(KeyValuePair[string, string](pair.Key, pair.Value))
                }
            }
        }
    }

    /// Gets the project that owns the given file.
    /// @param filePath Absolute path to a `.gs` file.
    /// @returns The owning (cref:ProjectState), or null if not found.
    func GetProjectForFile(filePath string) ProjectState? {
        let normalized = Path.GetFullPath(filePath)
        if fileToProject.TryGetValue(normalized, out var projectPath) && projects.TryGetValue(
            projectPath,
            out var project
        ) {
            return project
        }
        // Fallback: prefer the nearest containing project when nested projects both
        // include the same file through recursive default globs.
        let found ProjectState? = projects
            .Values
            .Where((p ProjectState) -> p.ContainsFile(normalized))
            .OrderByDescending((p ProjectState) -> ProjectSpecificity(normalized, p.ProjectFilePath))
            .FirstOrDefault()
        if found != nil {
            fileToProject[normalized] = found.ProjectFilePath
        }
        return found
    }

    /// Gets a project by its project file path.
    /// @param projectFilePath Absolute path to the `.gsproj` file.
    /// @returns The (cref:ProjectState), or null if not found.
    func GetProject(projectFilePath string) ProjectState? {
        let normalized = Path.GetFullPath(projectFilePath)
        return if projects.TryGetValue(normalized, out var project) {
            project
        } else {
            default(ProjectState?)
        }
    }

    /// Registers a file-to-project mapping.
    /// Synchronized under (cref:trimLock) so a concurrent trim sweep cannot evict a project while
    /// an already-open unmapped file is being attached to it (issue #6326).
    /// @param filePath Absolute path to the `.gs` file.
    /// @param project The owning project.
    func RegisterFile(filePath string, project ProjectState) {
        let normalized = Path.GetFullPath(filePath)
        lock trimLock {
            fileToProject.AddOrUpdate(
                normalized,
                project.ProjectFilePath,
                (_ string, existing string) -> if ProjectSpecificity(
                    normalized,
                    project.ProjectFilePath
                ) > ProjectSpecificity(normalized, existing) {
                    project.ProjectFilePath
                } else {
                    existing
                }
            )
            if openBuffers.ContainsKey(normalized) {
                project.MarkAccessed()
            }
        }
    }

    /// Unregisters a file from the workspace mapping.
    /// Synchronized under (cref:trimLock) so unmapping an open file refreshes the owning project's
    /// access timestamp before removing ownership (issue #6326).
    /// @param filePath Absolute path to the `.gs` file.
    func UnregisterFile(filePath string) {
        let normalized = Path.GetFullPath(filePath)
        lock trimLock {
            if openBuffers.ContainsKey(normalized) && fileToProject.TryGetValue(normalized, out var existingPath) &&
                projects.TryGetValue(existingPath, out var existingProject) {
                existingProject.MarkAccessed()
            }
            fileToProject.TryRemove(normalized, out _)
        }
    }

    /// Records the client's current in-memory buffer for a file (didOpen/didChange/didSave).
    /// Issue #1786 follow-up: the background workspace loader consults this so a file the
    /// client already has open is always registered with the client's buffer text, never
    /// stale disk text, regardless of how the two race.
    /// Synchronized under (cref:trimLock) so a concurrent trim sweep cannot miss a newly opened
    /// project between snapshotting pins and capturing candidate access orders (issue #6326).
    /// @param filePath Absolute path to the `.gs` file.
    /// @param text The client's current buffer text.
    func SetOpenBuffer(filePath string, text string) {
        let normalized = Path.GetFullPath(filePath)
        lock trimLock {
            openBuffers[normalized] = text
        }
    }

    /// Clears the recorded buffer for a file once the client closes it (didClose).
    /// Records the close access timestamp under (cref:trimLock) before removing the buffer so a
    /// concurrent trim sweep cannot observe an unpinned project with a stale pre-close timestamp
    /// (issue #6326).
    /// @param filePath Absolute path to the `.gs` file.
    func ClearOpenBuffer(filePath string) {
        let normalized = Path.GetFullPath(filePath)
        lock trimLock {
            let project ProjectState? = GetProjectForFile(normalized)
            project?.MarkAccessed()
            openBuffers.TryRemove(normalized, out _)
        }
    }

    /// Gets the client's current buffer text for a file, if the client has it open.
    /// @param filePath Absolute path to the `.gs` file.
    /// @param text The buffer text, if present.
    /// @returns True if the file is currently open with a recorded buffer.
    func TryGetOpenBuffer(filePath string, out text string?) bool {
        return openBuffers.TryGetValue(Path.GetFullPath(filePath), out text)
    }

    /// Gets the fallback project for files not in any discovered project.
    /// Creates an implicit project if needed when no `.gsproj` exists.
    /// @returns An implicit project for loose files, or null if real projects exist.
    func GetOrCreateImplicitProject() ProjectState? {
        const implicitKey = "<implicit>"
        if projects.TryGetValue(implicitKey, out var existing) {
            return existing
        }
        if projects.IsEmpty {
            let project = ProjectState(implicitKey, timeProvider, this)
            projects[implicitKey] = project
            return project
        }
        return nil
    }

    /// Evicts heavy bound state from unopened projects that have exceeded
    /// (cref:IdleEvictionTimeout) or exceed (cref:MaxWarmUnopenedProjects) in LRU order
    /// (issue #6326). Projects with open documents or active compilation leases are never evicted.
    /// @param additionalPinnedProjects Optional extra projects to treat as pinned (for example,
    /// projects referenced by open documents in (cref:DocumentContentService)).
    /// @returns The number of projects whose bound state was evicted.
    func TrimIdleProjects(additionalPinnedProjects IReadOnlyCollection[ProjectState]? = nil) int32 {
        return TrimProjectsCore(additionalPinnedProjects, excluding: nil, evictIdleExpired: true)
    }

    internal func OnProjectHydrated(project ProjectState) {
        let _ = TrimProjectsCore(additionalPinnedProjects: nil, excluding: project, evictIdleExpired: false)
    }

    internal func CollectOpenProjects(additionalPinnedProjects IReadOnlyCollection[ProjectState]? = nil) HashSet[
        ProjectState
    ] {
        let openProjects = HashSet[ProjectState](ReferenceEqualityComparer.Instance)
        if additionalPinnedProjects != nil {
            for project in additionalPinnedProjects {
                openProjects.Add(project)
            }
        }
        for filePath in openBuffers.Keys {
            let project ProjectState? = GetProjectForFile(filePath)
            if project != nil {
                openProjects.Add(project)
            }
        }
        return openProjects
    }

    internal var TestAfterPinSnapshot(() -> void)?
    internal var TestAfterCaptureAccessOrder((ProjectState) -> void)?

    private func TrimProjectsCore(
        additionalPinnedProjects IReadOnlyCollection[ProjectState]?,
        excluding ProjectState?,
        evictIdleExpired bool
    ) int32 {
        let retiredCompilations = List[RetirableCompilation]()
        let retiredResolvers = List[RetirableReferenceResolver]()
        var evictedCount = 0
        try {
            lock trimLock {
                let pinned = CollectOpenProjects(additionalPinnedProjects)
                TestAfterPinSnapshot?()
                let now = timeProvider.GetTimestamp()
                let timeout = TimeSpan.FromTicks(Interlocked.Read(&idleEvictionTimeoutTicks))
                let checkIdle = evictIdleExpired && timeout != Timeout.InfiniteTimeSpan
                let budget = Volatile.Read(&maxWarmUnopenedProjects)

                let warmUnopened = List[(Project ProjectState, Timestamp int64, Order int64, Path string)]()
                var busyWarmCount = 0
                for project in projects.Values {
                    if project.IsRetired || pinned.Contains(project) || OwnsAnyOpenBuffer_UnderTrimLock(project) {
                        continue
                    }
                    // Issue #6326: never block trimLock waiting on a project's compilationLock
                    // (which background hydration may hold across reference discovery or cache I/O).
                    // Skip busy projects cleanly while still counting warm ones toward the budget.
                    if !project.TryGetBoundStateNonBlocking(out var hasBoundState) {
                        if hasBoundState {
                            busyWarmCount++
                        }
                        continue
                    }
                    if !hasBoundState {
                        continue
                    }
                    // Read access order BEFORE timestamp (matching MarkAccessed's timestamp-then-order
                    // publication) so any intervening access invalidates the expectedAccessOrder guard
                    // instead of pairing a stale timestamp with the newer order.
                    let accessOrder = project.LastAccessOrder
                    TestAfterCaptureAccessOrder?(project)
                    let accessTimestamp = project.LastAccessTimestamp
                    warmUnopened.Add((project, accessTimestamp, accessOrder, project.ProjectFilePath))
                }
                if warmUnopened.Count == 0 {
                    return 0
                }

                warmUnopened.Sort(
                    (
                        a(Project ProjectState, Timestamp int64, Order int64, Path string),
                        b(Project ProjectState, Timestamp int64, Order int64, Path string)
                    ) -> {
                        let cmpTime = a.Timestamp.CompareTo(b.Timestamp)
                        if cmpTime != 0 {
                            return cmpTime
                        }
                        let cmpOrder = a.Order.CompareTo(b.Order)
                        if cmpOrder != 0 {
                            return cmpOrder
                        }
                        let cmpPath = StringComparer.OrdinalIgnoreCase.Compare(a.Path, b.Path)
                        return if cmpPath != 0 {
                            cmpPath
                        } else {
                            StringComparer.Ordinal.Compare(a.Path, b.Path)
                        }
                    }
                )

                var remainingWarm = warmUnopened.Count + busyWarmCount
                let remainingCandidates = List[(Project ProjectState, Order int64)]()

                for entry in warmUnopened {
                    let project = entry.Project
                    let canEvict = !object.ReferenceEquals(project, excluding) && !project.HasActiveLeases
                    if !canEvict {
                        continue
                    }
                    if checkIdle && timeProvider.GetElapsedTime(entry.Timestamp, now) >= timeout {
                        if project.TryDetachBoundStateForEvictionNonBlocking(
                            entry.Order,
                            retiredCompilations,
                            retiredResolvers,
                            shouldSkipEviction: () -> OwnsAnyOpenBuffer_UnderTrimLock(project)
                        ) {
                            evictedCount++
                            remainingWarm--
                        }
                        continue
                    }
                    remainingCandidates.Add((project, entry.Order))
                }

                if remainingWarm > budget {
                    let excess = remainingWarm - budget
                    var evictedForBudget = 0
                    for candidate in remainingCandidates {
                        if evictedForBudget >= excess {
                            break
                        }
                        let project = candidate.Project
                        if project.TryDetachBoundStateForEvictionNonBlocking(
                            candidate.Order,
                            retiredCompilations,
                            retiredResolvers,
                            shouldSkipEviction: () -> OwnsAnyOpenBuffer_UnderTrimLock(project)
                        ) {
                            evictedCount++
                            evictedForBudget++
                        }
                    }
                }
            }
        } finally {
            for compHolder in retiredCompilations {
                compHolder.Retire()
            }
            for resHolder in retiredResolvers {
                resHolder.Retire()
            }
        }
        return evictedCount
    }

    // Lock-free ownership check executed under trimLock (and re-checked under compilationLock during
    // eviction) so a project that just received an already-open unmapped file's tree (for example
    // from HandleSourceFileChange or HandleProjectFileChange before RegisterFile acquires trimLock)
    // is never evicted.
    private func OwnsAnyOpenBuffer_UnderTrimLock(project ProjectState) bool {
        for openFile in openBuffers.Keys {
            if fileToProject.TryGetValue(openFile, out var mappedProjectPath) {
                if string.Equals(mappedProjectPath, project.ProjectFilePath, StringComparison.OrdinalIgnoreCase) {
                    return true
                }
            } else if project.ContainsFile(openFile) {
                return true
            }
        }
        return false
    }

    /// Gets the referenced projects for a given project, resolving `ProjectReference` paths.
    /// @param project The project to get references for.
    /// @returns The list of referenced (cref:ProjectState) instances.
    func GetReferencedProjects(project ProjectState?) IReadOnlyList[ProjectState] {
        if project?.ProjectReferences == nil || project.ProjectReferences.Count == 0 {
            return Array.Empty[ProjectState]()
        }
        let result = List[ProjectState]()
        for refPath in project.ProjectReferences {
            let refProject ProjectState? = GetProject(refPath)
            if refProject != nil {
                result.Add(refProject)
            }
        }
        return result
    }

    /// Maps an imported assembly's file path back to the sibling G# project
    /// that produced it, if any. Cross-project Go-to-Definition uses this to
    /// jump from an `Imported*Symbol` loaded out of `obj/.../Lib.dll`
    /// (or `obj/.../refint/Lib.dll`) into the originating `.gsproj`
    /// project's syntax trees without having to read the PDB.
    /// @remarks Matching is by basename (case-insensitive on Windows): the SDK names the
    /// emitted DLL after `$(AssemblyName)`, which defaults to
    /// `$(TargetName)`, which in turn defaults to the project file's base
    /// name. Each (cref:ProjectState.AssemblyName) is populated by
    /// (cref:WorkspaceInitializer.Initialize) from
    /// (cref:ProjectDiscovery.DiscoverProject(string)); projects added
    /// outside of discovery (test scaffolding, the implicit project for loose
    /// files) fall through and return `false`.
    /// @param assemblyFilePath Absolute path to the imported assembly,
    /// as it appears in a
    /// (cref:GSharp.Core.CodeAnalysis.Symbols.ReferenceResolver)
    /// reference list.
    /// @param project The matching sibling project on success.
    /// @returns `true` when a sibling G# project matched.
    func TryGetProjectByOutputAssembly(assemblyFilePath string, @NotNullWhen(true) out project ProjectState?) bool {
        project = nil
        if string.IsNullOrEmpty(assemblyFilePath) {
            return false
        }
        let assemblyName = Path.GetFileNameWithoutExtension(assemblyFilePath)
        if string.IsNullOrEmpty(assemblyName) {
            return false
        }
        for candidate in projects.Values {
            let candidateName = candidate.AssemblyName
            if string.IsNullOrEmpty(candidateName) {
                continue
            }
            if string.Equals(candidateName, assemblyName, StringComparison.OrdinalIgnoreCase) {
                project = candidate
                return true
            }
        }
        return false
    }

    shared {
        internal prop DefaultIdleEvictionTimeout TimeSpan -> TimeSpan.FromMinutes(5)

        private func ProjectSpecificity(filePath string, projectFilePath string) int32 {
            let projectDirectory = Path.GetDirectoryName(projectFilePath)
            if string.IsNullOrEmpty(projectDirectory) {
                return -1
            }
            let relative = Path.GetRelativePath(projectDirectory, filePath)
            return if relative == ".." || relative.StartsWith(
                ".." + Path.DirectorySeparatorChar,
                StringComparison.Ordinal
            ) ||
                Path.IsPathRooted(relative) {
                -1
            } else {
                projectDirectory.Length
            }
        }
    }
}
