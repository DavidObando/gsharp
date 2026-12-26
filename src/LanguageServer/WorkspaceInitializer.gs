// <copyright file="WorkspaceInitializer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import System
import System.Collections.Generic
import System.Linq
import System.Threading
import System.Threading.Tasks

/// Handles workspace initialization by discovering projects and loading source files.
shared class WorkspaceInitializer {
    /// Default cap on concurrent project warm-ups during workspace initialization (issue #6326).
    internal const DefaultMaxWarmUpConcurrency int32 = 2

    private class WarmUpCursor {
        private var current int32 = -1

        func Next() int32 -> Interlocked.Increment(&current)
    }

    /// Discovers projects under the workspace root and loads their source files into state.
    /// @param workspaceState (cref:WorkspaceState) instance.
    /// @param rootPath The workspace root path, or null for a single-file session without a workspace.
    /// @param cancellationToken Cancelled when the server shuts down mid-load.
    /// @param tryGetOpenBuffer Returns the client's current buffer text for a file
    /// path if the client already has it open, or null. When the caller races this method
    /// against didOpen/didChange (the LSP server does), this ensures the client's buffer
    /// always wins over disk text. Callers that run single-threaded (tests) can omit it.
    /// @param withGate Runs a single file's registration under the same gate used by
    /// didOpen/didChange/didSave, so registration and buffer edits never interleave and
    /// clobber each other. Callers that run single-threaded (tests) can omit it.
    /// @param waitForWarmUp Waits for project binding warm-up before returning.
    /// @param maxWarmUpConcurrency Optional cap on simultaneous project warm-ups; zero uses the default.
    /// @param maxWarmUnopenedProjects Optional cap on unopened projects warmed eagerly; negative uses
    /// (cref:WorkspaceState.MaxWarmUnopenedProjects).
    func Initialize(
        workspaceState WorkspaceState,
        rootPath string?,
        cancellationToken CancellationToken = default(CancellationToken),
        tryGetOpenBuffer((string) -> string?)? = nil,
        withGate((() -> void) -> void)? = nil,
        waitForWarmUp bool = false,
        maxWarmUpConcurrency int32 = 0,
        maxWarmUnopenedProjects int32 = -1
    ) {
        InitializeCore(
            workspaceState,
            rootPath,
            cancellationToken,
            tryGetOpenBuffer,
            withGate,
            waitForWarmUp,
            maxWarmUpConcurrency,
            maxWarmUnopenedProjects,
            onWarmUpProject: nil
        )
    }

    internal func InitializeWithWarmUpObserver(
        workspaceState WorkspaceState,
        rootPath string?,
        cancellationToken CancellationToken = default(CancellationToken),
        tryGetOpenBuffer((string) -> string?)? = nil,
        withGate((() -> void) -> void)? = nil,
        waitForWarmUp bool = false,
        maxWarmUpConcurrency int32 = 0,
        maxWarmUnopenedProjects int32 = -1,
        onWarmUpProject((ProjectState, () -> void) -> void)? = nil
    ) {
        InitializeCore(
            workspaceState,
            rootPath,
            cancellationToken,
            tryGetOpenBuffer,
            withGate,
            waitForWarmUp,
            maxWarmUpConcurrency,
            maxWarmUnopenedProjects,
            onWarmUpProject
        )
    }

    private func InitializeCore(
        workspaceState WorkspaceState,
        rootPath string?,
        cancellationToken CancellationToken,
        tryGetOpenBuffer((string) -> string?)?,
        withGate((() -> void) -> void)?,
        waitForWarmUp bool,
        maxWarmUpConcurrency int32,
        maxWarmUnopenedProjects int32,
        onWarmUpProject((ProjectState, () -> void) -> void)?
    ) {
        if string.IsNullOrEmpty(rootPath) {
            return
        }
        workspaceState.RootPath = rootPath
        let discovered = ProjectDiscovery
            .DiscoverProjects(rootPath)
            .OrderBy((p DiscoveredProject) -> p.ProjectFilePath, StringComparer.OrdinalIgnoreCase)
            .ThenBy((p DiscoveredProject) -> p.ProjectFilePath, StringComparer.Ordinal)
            .ToList()
        let registeredProjects = List[ProjectState](discovered.Count)
        let openProjectsFromCallback = HashSet[ProjectState](ReferenceEqualityComparer.Instance)
        for disc in discovered {
            cancellationToken.ThrowIfCancellationRequested()
            let project = workspaceState.AddProject(disc.ProjectFilePath)
            project.AssemblyName = disc.AssemblyName
            project.TargetFramework = disc.TargetFramework
            project.RootNamespace = disc.RootNamespace
            project.ProjectReferences = disc.ProjectReferences
            project.ReferenceSourcePath = disc.ReferenceSourcePath
            project.References = disc.References
            project.TargetingPacks = disc.TargetingPacks
            registeredProjects.Add(project)
            for sourceFile in disc.SourceFiles {
                cancellationToken.ThrowIfCancellationRequested()
                let RegisterFile = func() {
                    // Issue #1786 follow-up (B1): prefer the client's open buffer over disk so a
                    // didOpen/didChange that raced ahead of discovery is never clobbered with
                    // stale disk text.
                    let openText string? = tryGetOpenBuffer?(sourceFile)
                    if openText != nil {
                        openProjectsFromCallback.Add(project)
                        project.UpdateFile(sourceFile, openText)
                    } else {
                        project.AddFileFromDisk(sourceFile)
                    }
                    workspaceState.RegisterFile(sourceFile, project)
                }
                if withGate != nil {
                    withGate(RegisterFile)
                } else {
                    RegisterFile()
                }
            }
        }
        // Issue #6326: warm open projects first and bound both concurrency and the number of
        // unopened projects warmed eagerly so large multi-project workspaces do not spike peak
        // RSS or retain bound compilations indefinitely for every unopened project.
        let workspaceBudget = workspaceState.MaxWarmUnopenedProjects
        let effectiveUnopenedBudget = if maxWarmUnopenedProjects >= 0 {
            Math.Min(maxWarmUnopenedProjects, workspaceBudget)
        } else {
            workspaceBudget
        }
        let projectsToWarm = SelectProjectsToWarmUp(
            workspaceState,
            registeredProjects,
            openProjectsFromCallback,
            effectiveUnopenedBudget
        )
        if projectsToWarm.Count == 0 || cancellationToken.IsCancellationRequested {
            return
        }
        let defaultConcurrency = Math.Min(DefaultMaxWarmUpConcurrency, Math.Max(1, Environment.ProcessorCount))
        let concurrency = if maxWarmUpConcurrency > 0 { maxWarmUpConcurrency } else { defaultConcurrency }
        let workerCount = Math.Min(concurrency, projectsToWarm.Count)
        let queue = projectsToWarm.ToArray()
        let cursor = WarmUpCursor()
        let workers = [workerCount]Task
        for var i = 0; i < workerCount; i++ {
            workers[i] = Task.Run(
                () -> {
                    while !cancellationToken.IsCancellationRequested {
                        let idx = cursor.Next()
                        if idx >= queue.Length {
                            break
                        }
                        let project = queue[idx]
                        let runWarmUp = () -> WarmUpProject(project, cancellationToken)
                        try {
                            if onWarmUpProject != nil {
                                onWarmUpProject(project, runWarmUp)
                            } else {
                                runWarmUp()
                            }
                        } catch {
                            /* Failed warm-up does not prevent the workspace from initializing. */
                        }
                    }
                }
            )
        }
        if waitForWarmUp {
            Task.WaitAll(workers, cancellationToken)
        }
    }

    private func SelectProjectsToWarmUp(
        workspaceState WorkspaceState,
        registeredProjects List[ProjectState],
        openFromCallback HashSet[ProjectState],
        maxUnopened int32
    ) List[ProjectState] {
        let openSet = workspaceState.CollectOpenProjects(openFromCallback)
        let selected = List[ProjectState]()
        let seen = HashSet[ProjectState](ReferenceEqualityComparer.Instance)
        let openProjects = List[ProjectState]()

        // Priority 1: projects with open documents are always warmed first.
        for project in registeredProjects {
            if openSet.Contains(project) && seen.Add(project) {
                openProjects.Add(project)
                selected.Add(project)
            }
        }

        if maxUnopened <= 0 {
            return selected
        }

        var unopenedAdded = 0

        // Priority 2: unopened projects referenced by open projects.
        let pending = Queue[ProjectState](openProjects)
        while pending.Count > 0 && unopenedAdded < maxUnopened {
            let current = pending.Dequeue()
            let referenced = workspaceState
                .GetReferencedProjects(current)
                .OrderBy((p ProjectState) -> p.ProjectFilePath, StringComparer.OrdinalIgnoreCase)
                .ThenBy((p ProjectState) -> p.ProjectFilePath, StringComparer.Ordinal)
            for refProject in referenced {
                if !seen.Add(refProject) {
                    continue
                }
                selected.Add(refProject)
                unopenedAdded++
                pending.Enqueue(refProject)
                if unopenedAdded >= maxUnopened {
                    break
                }
            }
        }

        // Priority 3: remaining unopened projects in deterministic path order up to budget.
        for project in registeredProjects {
            if unopenedAdded >= maxUnopened {
                break
            }
            if seen.Add(project) {
                selected.Add(project)
                unopenedAdded++
            }
        }

        return selected
    }

    private func WarmUpProject(project ProjectState, cancellationToken CancellationToken) {
        if cancellationToken.IsCancellationRequested || project.IsRetired {
            return
        }
        using let lease = project.AcquireCompilation()
        let compilation = lease.Compilation
        // ADR-0212 §7a: the diagnostics query is the warm-up; it binds the
        // declarations and the bodies and keeps the answer.
        let _ = compilation.GetDiagnostics(cancellationToken)
        // Pre-build the LSP SemanticModel + references index so the
        // first CodeLens / hover / FindReferences request after open
        // hits a warm cache instead of paying ~500ms of tree walks.
        SemanticLookup.WarmUp(compilation)
    }
}
