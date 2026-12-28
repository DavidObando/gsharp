// <copyright file="Issue6326WarmUpAndEvictionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.LanguageServer
import GSharp.LanguageServer.Protocol
import GSharp.LanguageServer.Server
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.Linq
import System.Runtime.CompilerServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

/// Issue #6326: verifies bounded workspace warm-up concurrency, open/referenced project
/// warm-up prioritization, idle and LRU eviction of unopened projects, preservation of
/// active/leased projects, transparent lazy re-hydration, and clean timer shutdown.
open class Issue6326WarmUpAndEvictionTests {
    private class FakeTimeProvider : TimeProvider {
        private var currentTicks int64 = TimeSpan.FromHours(1).Ticks

        override prop TimestampFrequency int64 -> TimeSpan.TicksPerSecond

        override func GetTimestamp() int64 -> Interlocked.Read(&currentTicks)

        func Advance(delta TimeSpan) {
            Interlocked.Add(&currentTicks, delta.Ticks)
        }
    }

    private class ConcurrencyTracker {
        private var active int32 = 0
        private var maxActive int32 = 0

        prop MaxActive int32 -> Volatile.Read(&maxActive)

        func Enter() int32 {
            let current = Interlocked.Increment(&active)
            while true {
                let observed = Volatile.Read(&maxActive)
                if current <= observed {
                    break
                }
                if Interlocked.CompareExchange(&maxActive, current, observed) == observed {
                    break
                }
            }
            return current
        }

        func Exit() {
            Interlocked.Decrement(&active)
        }
    }

    private class TrackedEvictionLifetime {
        init(holder RetirableReferenceResolver, weakCompilation WeakReference, weakResolver WeakReference) {
            Holder = holder
            WeakCompilation = weakCompilation
            WeakResolver = weakResolver
        }

        prop Holder RetirableReferenceResolver {
            get;
        }

        prop WeakCompilation WeakReference {
            get;
        }

        prop WeakResolver WeakReference {
            get;
        }
    }

    private class TrackedMultiFileEvictionLifetime {
        init(
            holder RetirableReferenceResolver,
            weakSuperseded WeakReference,
            weakSnapshot WeakReference,
            weakLatest WeakReference,
            weakResolver WeakReference
        ) {
            Holder = holder
            WeakSuperseded = weakSuperseded
            WeakSnapshot = weakSnapshot
            WeakLatest = weakLatest
            WeakResolver = weakResolver
        }

        prop Holder RetirableReferenceResolver {
            get;
        }

        prop WeakSuperseded WeakReference {
            get;
        }

        prop WeakSnapshot WeakReference {
            get;
        }

        prop WeakLatest WeakReference {
            get;
        }

        prop WeakResolver WeakReference {
            get;
        }
    }

    @Fact
    func WarmUp_BoundsConcurrencyAndPrioritizesOpenAndReferencedProjects() {
        let root = CreateMultiProjectWorkspace(out let projectDirs)
        try {
            let workspace = WorkspaceState()
            let openFile = Path.Combine(projectDirs["P06_OpenApp"], "Main.gs")
            workspace.SetOpenBuffer(openFile, File.ReadAllText(openFile))

            let tracker = ConcurrencyTracker()
            let warmedNames = ConcurrentQueue[string]()
            using let firstEntered = ManualResetEventSlim(false)
            using let secondEntered = ManualResetEventSlim(false)

            WorkspaceInitializer.InitializeWithWarmUpObserver(
                workspace,
                root,
                waitForWarmUp: true,
                maxWarmUpConcurrency: 2,
                maxWarmUnopenedProjects: 2,
                onWarmUpProject: (project ProjectState, run() -> void) -> {
                    let count = tracker.Enter()
                    try {
                        warmedNames.Enqueue(project.AssemblyName ?? string.Empty)
                        if count == 1 {
                            firstEntered.Set()
                            let _ = secondEntered.Wait(TimeSpan.FromSeconds(5))
                        } else if count == 2 {
                            secondEntered.Set()
                            let _ = firstEntered.Wait(TimeSpan.FromSeconds(5))
                        }
                        run()
                    } finally {
                        tracker.Exit()
                    }
                }
            )

            // Concurrency must utilize up to the cap (2) and never exceed it.
            Assert.Equal(2, tracker.MaxActive)

            // All 6 projects are discovered and registered, but only 1 open + 2 unopened are warmed.
            Assert.Equal(6, workspace.Projects.Count)
            let warmedSet = warmedNames.ToHashSet(StringComparer.Ordinal)
            Assert.Equal(3, warmedSet.Count)
            Assert.Contains("P06_OpenApp", warmedSet)
            Assert.Contains("P05_RefLib", warmedSet)
            Assert.Contains("P01", warmedSet)

            Assert.True(GetProjectByName(workspace, "P06_OpenApp").HasBoundState)
            Assert.True(GetProjectByName(workspace, "P05_RefLib").HasBoundState)
            Assert.True(GetProjectByName(workspace, "P01").HasBoundState)

            // Remaining unopened projects stay cold until needed, with discovery metadata intact.
            for coldName in[]string{"P02", "P03", "P04"} {
                let cold = GetProjectByName(workspace, coldName)
                Assert.False(cold.HasBoundState)
                Assert.NotEmpty(cold.SourceFiles)
            }

            workspace.RetireAllProjects()
        } finally {
            DeleteDirectoryBestEffort(root)
        }
    }

    @Fact
    func WarmUp_SingleWorker_ExecutesOpenThenReferencedThenPathOrderDeterministically() {
        let root = CreateMultiProjectWorkspace(out let projectDirs)
        try {
            let workspace = WorkspaceState()
            let openFile = Path.Combine(projectDirs["P06_OpenApp"], "Main.gs")
            workspace.SetOpenBuffer(openFile, File.ReadAllText(openFile))

            let tracker = ConcurrencyTracker()
            let order = List[string]()

            WorkspaceInitializer.InitializeWithWarmUpObserver(
                workspace,
                root,
                waitForWarmUp: true,
                maxWarmUpConcurrency: 1,
                maxWarmUnopenedProjects: 2,
                onWarmUpProject: (project ProjectState, run() -> void) -> {
                    let _ = tracker.Enter()
                    try {
                        order.Add(project.AssemblyName ?? string.Empty)
                        run()
                    } finally {
                        tracker.Exit()
                    }
                }
            )

            Assert.Equal(1, tracker.MaxActive)
            Assert.Equal([]string{"P06_OpenApp", "P05_RefLib", "P01"}, order.ToArray())
            workspace.RetireAllProjects()
        } finally {
            DeleteDirectoryBestEffort(root)
        }
    }

    @Fact
    func IdleEviction_RetiresBoundStateAndAllowsGcCollectionWhilePreservingMetadata() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)
        let projPath = "/test/issue6326-idle/IdleLib.gsproj"
        let filePath = "/test/issue6326-idle/Lib.gs"
        let project = workspace.AddProject(projPath)
        project.AssemblyName = "IdleLib"
        project.References = []string{typeof(object).Assembly.Location, typeof(Uri).Assembly.Location}
        project.UpdateFile(filePath, "import System\nfunc MakeUri() Uri -> Uri(\"https://example.com\")\n")
        workspace.RegisterFile(filePath, project)

        let tracked = WarmAndTrackProject(project)

        Assert.True(project.HasBoundState)
        Assert.False(tracked.Holder.IsRetired)
        Assert.False(tracked.Holder.IsDisposed)

        // Before the idle threshold elapses, trimming must keep the project warm.
        clock.Advance(TimeSpan.FromMinutes(4))
        Assert.Equal(0, workspace.TrimIdleProjects())
        Assert.True(project.HasBoundState)
        Assert.False(tracked.Holder.IsDisposed)

        // Once the idle threshold elapses, trimming evicts the compilation and retires/disposes the resolver.
        clock.Advance(TimeSpan.FromMinutes(2))
        Assert.Equal(1, workspace.TrimIdleProjects())
        Assert.False(project.HasBoundState)
        Assert.Null(project.CurrentResolverHolder)
        Assert.True(tracked.Holder.IsRetired)
        Assert.True(tracked.Holder.IsDisposed)
        Assert.Equal(0L, tracked.Holder.ActiveLeases)

        AssertCollected(tracked.WeakCompilation, "evicted Compilation")
        AssertCollected(tracked.WeakResolver, "evicted ReferenceResolver")

        // Project discovery metadata and source trees remain intact for lazy re-hydration.
        Assert.False(project.IsRetired)
        Assert.Same(project, workspace.GetProject(projPath))
        Assert.Equal("IdleLib", project.AssemblyName)
        Assert.True(project.ContainsFile(filePath))
        Assert.Equal(2, project.References.Count)

        workspace.RetireAllProjects()
    }

    @Fact
    async func IdleEviction_NeverEvictsProjectsWithOpenDocumentsOrActiveLeases() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6326-pins-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let clock = FakeTimeProvider()
            let workspace = WorkspaceState(clock)
            workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)
            let documents = DocumentContentService()
            using let server = LspServer(documents, workspace, logger: nil, idleSweepInterval: Timeout.InfiniteTimeSpan)

            let openProj = AddDiskProject(workspace, root, "OpenProj", "func OpenFn() int32 -> 1\n", out let openFile)
            let leasedProj = AddDiskProject(workspace, root, "LeasedProj", "func LeasedFn() int32 -> 2\n", out _)
            let idleProj = AddDiskProject(workspace, root, "IdleProj", "func IdleFn() int32 -> 3\n", out _)

            let openUri = DocumentUri.FromFileSystemPath(openFile)!!
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{
                    TextDocument: TextDocumentItem{Uri: openUri, Text: File.ReadAllText(openFile)}
                }
            )

            {
                using let _ = openProj.AcquireCompilation()
                using let _ = idleProj.AcquireCompilation()
            }
            let activeLease = leasedProj.AcquireCompilation()

            Assert.True(openProj.HasBoundState)
            Assert.True(leasedProj.HasBoundState)
            Assert.True(idleProj.HasBoundState)
            Assert.Equal(1L, leasedProj.ActiveLeases)

            // Advance past the idle timeout: only the unopened, unleased project may be evicted.
            clock.Advance(TimeSpan.FromMinutes(10))
            Assert.Equal(1, server.TrimIdleProjects())
            Assert.False(idleProj.HasBoundState)
            Assert.True(openProj.HasBoundState)
            Assert.True(leasedProj.HasBoundState)

            // Once the active lease is released, the unopened project becomes eligible for eviction.
            activeLease.Dispose()
            Assert.Equal(0L, leasedProj.ActiveLeases)
            Assert.Equal(1, server.TrimIdleProjects())
            Assert.False(leasedProj.HasBoundState)
            Assert.True(openProj.HasBoundState)

            // Closing the last open document records a fresh access timestamp, giving a grace period
            // before the now-unopened project is evicted.
            await server.DidCloseAsync(DidCloseTextDocumentParams{TextDocument: TextDocumentIdentifier{Uri: openUri}})
            Assert.Equal(0, server.TrimIdleProjects())
            Assert.True(openProj.HasBoundState)

            clock.Advance(TimeSpan.FromMinutes(6))
            Assert.Equal(1, server.TrimIdleProjects())
            Assert.False(openProj.HasBoundState)
        } finally {
            DeleteDirectoryBestEffort(root)
        }
    }

    @Fact
    func LruBudget_EvictsLeastRecentlyUsedUnopenedProjectsWithoutEvictingOpenProjects() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = Timeout.InfiniteTimeSpan
        workspace.MaxWarmUnopenedProjects = 2

        let openProj = AddInMemoryProject(workspace, "/test/lru/Open/Open.gsproj", "Open", out let openFile)
        workspace.SetOpenBuffer(openFile, "func Open() int32 -> 0\n")

        let u1 = AddInMemoryProject(workspace, "/test/lru/U1/U1.gsproj", "U1", out _)
        let u2 = AddInMemoryProject(workspace, "/test/lru/U2/U2.gsproj", "U2", out _)
        let u3 = AddInMemoryProject(workspace, "/test/lru/U3/U3.gsproj", "U3", out _)

        // Warm the open project plus 2 unopened projects (within budget).
        {
            using let _ = openProj.AcquireCompilation()
        }
        clock.Advance(TimeSpan.FromSeconds(1))
        {
            using let _ = u1.AcquireCompilation()
        }
        clock.Advance(TimeSpan.FromSeconds(1))
        {
            using let _ = u2.AcquireCompilation()
        }
        Assert.True(openProj.HasBoundState)
        Assert.True(u1.HasBoundState)
        Assert.True(u2.HasBoundState)

        // Touch U1 so U2 becomes the least-recently-used unopened project.
        clock.Advance(TimeSpan.FromSeconds(1))
        {
            using let _ = u1.AcquireCompilation()
        }

        // Hydrating U3 pushes warm unopened projects to 3 (> budget 2) and must evict U2 only.
        clock.Advance(TimeSpan.FromSeconds(1))
        {
            using let _ = u3.AcquireCompilation()
        }

        Assert.True(openProj.HasBoundState)
        Assert.True(u1.HasBoundState)
        Assert.False(u2.HasBoundState)
        Assert.True(u3.HasBoundState)

        workspace.RetireAllProjects()
    }

    @Fact
    func EvictedProject_RehydratesTransparentlyForCompilationAndCrossAssemblyLookup() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(2)

        let target = typeof(StringBuilder)
        Assert.True(ReferenceResolver.Default().TryResolveTypeSymbol("System.Text.StringBuilder", out var targetSymbol))
        let siblingName = Path.GetFileNameWithoutExtension(target.Assembly.Location)
        let sibling = workspace.AddProject("/test/rehydrate/$siblingName/$siblingName.gsproj")
        sibling.AssemblyName = siblingName
        sibling.References = []string{typeof(object).Assembly.Location}
        let sourcePath = "/test/rehydrate/$siblingName/StringBuilder.gs"
        sibling.UpdateFile(sourcePath, "package System.Text\n\nclass StringBuilder { }\n")
        workspace.RegisterFile(sourcePath, sibling)

        Assert.True(CrossAssemblyDefinitionResolver.TryResolveType(workspace, targetSymbol, out var beforeLocation))
        Assert.NotNull(beforeLocation)
        Assert.Contains("StringBuilder.gs", beforeLocation.Uri!!.GetFileSystemPath())
        let firstHolder = sibling.CurrentResolverHolder
        Assert.NotNull(firstHolder)

        clock.Advance(TimeSpan.FromMinutes(5))
        Assert.Equal(1, workspace.TrimIdleProjects())
        Assert.False(sibling.HasBoundState)
        Assert.True(firstHolder!!.IsDisposed)

        // Cross-assembly Go-to-Definition must re-hydrate the evicted project transparently.
        clock.Advance(TimeSpan.FromSeconds(10))
        let stampBeforeRehydrate = sibling.LastAccessTimestamp
        Assert.True(CrossAssemblyDefinitionResolver.TryResolveType(workspace, targetSymbol, out var afterLocation))
        Assert.NotNull(afterLocation)
        Assert.Contains("StringBuilder.gs", afterLocation.Uri!!.GetFileSystemPath())
        Assert.True(sibling.HasBoundState)
        Assert.True(sibling.LastAccessTimestamp > stampBeforeRehydrate)
        let secondHolder = sibling.CurrentResolverHolder
        Assert.NotNull(secondHolder)
        Assert.NotSame(firstHolder, secondHolder)
        Assert.False(secondHolder!!.IsDisposed)

        // Fresh compilation after re-hydration binds cleanly with references intact.
        using let lease = sibling.AcquireCompilation()
        Assert.NotNull(lease.Compilation.References)
        Assert.Empty(lease.Compilation.GetDiagnostics())

        workspace.RetireAllProjects()
    }

    @Fact
    async func LspServer_PeriodicIdleSweepTimer_EvictsIdleProjectAndDisposesCleanly() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(1)
        let project = AddInMemoryProject(workspace, "/test/timer/TimerProj.gsproj", "TimerProj", out _)
        {
            using let _ = project.AcquireCompilation()
        }
        Assert.True(project.HasBoundState)

        clock.Advance(TimeSpan.FromMinutes(2))
        let tickObserved = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let server = LspServer(
            DocumentContentService(),
            workspace,
            logger: nil,
            idleSweepInterval: TimeSpan.FromMilliseconds(25)
        )
        server.TestOnIdleTrimTick = () -> tickObserved.TrySetResult(true)

        Assert.False(server.IsIdleTrimTimerActive)
        await server.InitializeAsync(InitializeParams{})
        using let doc = JsonDocument.Parse("{}")
        server.Initialized(doc.RootElement.Clone())
        Assert.True(server.IsIdleTrimTimerActive)

        await tickObserved.Task.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.False(project.HasBoundState)

        server.Shutdown()
        Assert.False(server.IsIdleTrimTimerActive)
        // Dispose after Shutdown must be idempotent.
        server.Dispose()
        Assert.False(server.IsIdleTrimTimerActive)

        // Direct Dispose without Shutdown must also stop the timer and retire workspace projects.
        let workspace2 = WorkspaceState(clock)
        let project2 = AddInMemoryProject(workspace2, "/test/timer2/TimerProj2.gsproj", "TimerProj2", out _)
        let server2 = LspServer(
            DocumentContentService(),
            workspace2,
            logger: nil,
            idleSweepInterval: TimeSpan.FromMilliseconds(25)
        )
        await server2.InitializeAsync(InitializeParams{})
        using let doc2 = JsonDocument.Parse("{}")
        server2.Initialized(doc2.RootElement.Clone())
        Assert.True(server2.IsIdleTrimTimerActive)
        server2.Dispose()
        Assert.False(server2.IsIdleTrimTimerActive)
        Assert.True(project2.IsRetired)
    }

    @Fact
    func IdleEviction_MultiFileEditAndSnapshot_CollectsSupersededSnapshotAndLatestCompilations() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)
        let projPath = "/test/issue6326-multifile/Multi.gsproj"
        let fileA = "/test/issue6326-multifile/FileA.gs"
        let fileB = "/test/issue6326-multifile/FileB.gs"
        let project = workspace.AddProject(projPath)
        project.AssemblyName = "Multi"
        project.References = []string{typeof(object).Assembly.Location, typeof(Uri).Assembly.Location}
        project.UpdateFile(fileA, "package Multi\nimport System\nfunc A() int32 -> B()\n")
        project.UpdateFile(fileB, "package Multi\nimport System\nfunc B() int32 -> 42\n")
        workspace.RegisterFile(fileA, project)
        workspace.RegisterFile(fileB, project)

        let tracked = WarmEditSnapshotAndTrackMultiFileProject(project, fileA, fileB)
        Assert.True(project.HasBoundState)
        Assert.False(tracked.Holder.IsDisposed)

        clock.Advance(TimeSpan.FromMinutes(6))
        Assert.Equal(1, workspace.TrimIdleProjects())
        Assert.False(project.HasBoundState)
        Assert.True(tracked.Holder.IsRetired)
        Assert.True(tracked.Holder.IsDisposed)

        AssertCollected(tracked.WeakSuperseded, "superseded Compilation after single-file edit")
        AssertCollected(tracked.WeakSnapshot, "throwaway snapshot Compilation")
        AssertCollected(tracked.WeakLatest, "latest Compilation")
        AssertCollected(tracked.WeakResolver, "evicted ReferenceResolver")

        // Unchanged and edited trees remain intact and re-hydrate cleanly after eviction.
        Assert.False(project.IsRetired)
        Assert.True(project.ContainsFile(fileA))
        Assert.True(project.ContainsFile(fileB))
        using let rehydrated = project.AcquireCompilation()
        Assert.Equal(2, rehydrated.Compilation.SyntaxTrees.Length)
        Assert.Empty(rehydrated.Compilation.GetDiagnostics())

        workspace.RetireAllProjects()
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    async func DidOpen_InterleavedWithTrimAfterPinSnapshot_NeverEvictsNewlyOpenedProject(hydrationTriggered bool) {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6326-interleave-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let clock = FakeTimeProvider()
            let workspace = WorkspaceState(clock)
            workspace.IdleEvictionTimeout = Timeout.InfiniteTimeSpan
            workspace.MaxWarmUnopenedProjects = 0

            let targetProj = AddDiskProject(
                workspace,
                root,
                "TargetProj",
                "package TargetProj\nfunc Value() int32 -> 1\n",
                out let targetFile
            )
            let triggerProj = AddDiskProject(
                workspace,
                root,
                "TriggerProj",
                "package TriggerProj\nfunc Other() int32 -> 2\n",
                out _
            )

            // Warm TargetProj while it is still unopened.
            {
                using let _ = targetProj.AcquireCompilation()
            }
            Assert.True(targetProj.HasBoundState)

            using let reachedPinSnapshot = ManualResetEventSlim(false)
            using let releaseTrim = ManualResetEventSlim(false)
            let hookArmed = ConcurrencyTracker()
            workspace.TestAfterPinSnapshot = () -> {
                if hookArmed.Enter() == 1 {
                    reachedPinSnapshot.Set()
                    releaseTrim.Wait()
                }
            }

            let sweepInterval = if hydrationTriggered {
                Timeout.InfiniteTimeSpan
            } else {
                TimeSpan.FromMilliseconds(20)
            }
            let documents = DocumentContentService()
            using let server = LspServer(documents, workspace, logger: nil, idleSweepInterval: sweepInterval)
            let tickDone = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            server.TestOnIdleTrimTick = () -> tickDone.TrySetResult(true)

            var trimTask Task? = nil
            var openTask Task? = nil
            try {
                let activeTrimTask Task = if hydrationTriggered {
                    Task.Run(
                        () -> {
                            using let _ = triggerProj.AcquireCompilation()
                        }
                    )
                } else {
                    await server.InitializeAsync(InitializeParams{})
                    using let doc = JsonDocument.Parse("{}")
                    server.Initialized(doc.RootElement.Clone())
                    tickDone.Task
                }
                trimTask = activeTrimTask

                // Wait until the trim has snapshotted pinned open projects (before TargetProj is open).
                Assert.True(reachedPinSnapshot.Wait(TimeSpan.FromSeconds(5)))

                let targetUri = DocumentUri.FromFileSystemPath(targetFile)!!
                let openText = File.ReadAllText(targetFile)
                let activeOpenTask = Task.Run(
                    async () -> {
                        await server.DidOpenAsync(
                            DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: targetUri, Text: openText}}
                        )
                    }
                )
                openTask = activeOpenTask

                // SetOpenBuffer must serialize on trimLock rather than completing before the trim captures
                // candidate access orders and evicting the newly opened project.
                let completed = await Task.WhenAny(activeOpenTask, Task.Delay(100))
                Assert.False(
                    object.ReferenceEquals(completed, activeOpenTask),
                    "didOpen must block on trimLock while a trim sweep is between pin snapshot and eviction."
                )

                releaseTrim.Set()
                await activeTrimTask.WaitAsync(TimeSpan.FromSeconds(5))
                await activeOpenTask.WaitAsync(TimeSpan.FromSeconds(5))
                workspace.TestAfterPinSnapshot = nil
            } finally {
                workspace.TestAfterPinSnapshot = nil
                releaseTrim.Set()
                if trimTask != nil {
                    try {
                        let _ = trimTask.Wait(TimeSpan.FromSeconds(5))
                    } catch {
                        /* The trim task runs during cleanup; the race assertion has already completed. */
                    }
                }
                if openTask != nil {
                    try {
                        let _ = openTask.Wait(TimeSpan.FromSeconds(5))
                    } catch {
                        /* The document-open task runs during cleanup; the race assertion has already completed. */
                    }
                }
            }

            // TargetProj is open and must remain warm and usable after both operations complete.
            Assert.True(targetProj.HasBoundState)
            using let lease = targetProj.AcquireCompilation()
            Assert.Empty(lease.Compilation.GetDiagnostics())
        } finally {
            DeleteDirectoryBestEffort(root)
        }
    }

    @Fact
    func ProjectRetire_DefersCompilationDisposalUntilInFlightLeaseCompletes() {
        let project = ProjectState("/test/issue6326-retire-lease/App.gsproj")
        let filePath = "/test/issue6326-retire-lease/Main.gs"
        project.References = []string{typeof(object).Assembly.Location}
        project.UpdateFile(filePath, "package App\nfunc Value() int32 -> 7\n")

        let lease = project.AcquireCompilation()
        let _ = lease.Compilation.GetDiagnostics()

        // Retiring the project while a lease is active must not dispose the compilation mid-request.
        project.Retire()
        Assert.Empty(lease.Compilation.GetDiagnostics())

        // Once the lease completes, the retired compilation is disposed deterministically.
        lease.Dispose()
        Assert.Throws[ObjectDisposedException](() -> lease.Compilation.GetDiagnostics())
    }

    @Fact
    async func TrimIdleProjects_SkipsBusyProjectWithoutBlockingSetOpenBuffer() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)

        let busyProj = AddInMemoryProject(workspace, "/test/busy/Busy/Busy.gsproj", "Busy", out _)
        let idleProj = AddInMemoryProject(workspace, "/test/busy/Idle/Idle.gsproj", "Idle", out _)
        let otherProj = AddInMemoryProject(workspace, "/test/busy/Other/Other.gsproj", "Other", out let otherFile)

        {
            using let _ = busyProj.AcquireCompilation()
            using let _ = idleProj.AcquireCompilation()
        }
        clock.Advance(TimeSpan.FromMinutes(10))

        using let lockHeld = ManualResetEventSlim(false)
        using let releaseLock = ManualResetEventSlim(false)
        let holderTask = Task.Run(() -> busyProj.HoldCompilationLockForTest(lockHeld, releaseLock))
        try {
            Assert.True(lockHeld.Wait(TimeSpan.FromSeconds(5)))

            // TrimIdleProjects must skip busyProj without blocking trimLock so SetOpenBuffer on an
            // unrelated project completes promptly and idleProj is still evicted.
            let trimTask = Task.Run(() -> workspace.TrimIdleProjects())
            let evicted = await trimTask.WaitAsync(TimeSpan.FromSeconds(2))
            Assert.Equal(1, evicted)
            Assert.False(idleProj.HasBoundState)

            let openTask = Task.Run(() -> workspace.SetOpenBuffer(otherFile, "func F() int32 -> 2\n"))
            await openTask.WaitAsync(TimeSpan.FromSeconds(2))
            Assert.True(workspace.TryGetOpenBuffer(otherFile, out _))
        } finally {
            releaseLock.Set()
        }
        await holderTask.WaitAsync(TimeSpan.FromSeconds(5))

        // Once busyProj finishes its work, a subsequent trim evicts it cleanly.
        Assert.True(busyProj.HasBoundState)
        Assert.Equal(1, workspace.TrimIdleProjects())
        Assert.False(busyProj.HasBoundState)
        Assert.False(otherProj.IsRetired)
        workspace.RetireAllProjects()
    }

    @Fact
    func ClearOpenBuffer_MarksAccessedInsideTrimLock_PreservesCloseGracePeriod() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)

        let project = AddInMemoryProject(workspace, "/test/close-grace/App.gsproj", "App", out let filePath)
        workspace.SetOpenBuffer(filePath, "func F() int32 -> 1\n")
        {
            using let _ = project.AcquireCompilation()
        }
        Assert.True(project.HasBoundState)

        // Advance well past the idle timeout while the document remains open.
        clock.Advance(TimeSpan.FromMinutes(10))
        Assert.Equal(0, workspace.TrimIdleProjects())

        // ClearOpenBuffer alone (before any caller-side post-close work) must record a fresh
        // access timestamp inside trimLock so an immediate sweep respects the grace period.
        workspace.ClearOpenBuffer(filePath)
        Assert.Equal(0, workspace.TrimIdleProjects())
        Assert.True(project.HasBoundState)

        // After the grace period elapses, trimming evicts the now-idle unopened project.
        clock.Advance(TimeSpan.FromMinutes(6))
        Assert.Equal(1, workspace.TrimIdleProjects())
        Assert.False(project.HasBoundState)
        workspace.RetireAllProjects()
    }

    @Fact
    func TrimIdleProjects_ReadsAccessOrderBeforeTimestamp_DoesNotEvictConcurrentlyAccessedProject() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)

        let project = AddInMemoryProject(workspace, "/test/order-race/App.gsproj", "App", out _)
        {
            using let _ = project.AcquireCompilation()
        }
        Assert.True(project.HasBoundState)

        // Make the initial access appear expired, then simulate a request acquiring and releasing
        // a compilation lease right between reading LastAccessOrder and LastAccessTimestamp.
        clock.Advance(TimeSpan.FromMinutes(10))
        var intercepted = false
        workspace.TestAfterCaptureAccessOrder = (candidate ProjectState) -> {
            if !intercepted && object.ReferenceEquals(candidate, project) {
                intercepted = true
                using let _ = candidate.AcquireCompilation()
            }
        }

        Assert.Equal(0, workspace.TrimIdleProjects())
        workspace.TestAfterCaptureAccessOrder = nil
        Assert.True(intercepted)
        Assert.True(project.HasBoundState)

        // Once truly idle again after that intervening access, trimming evicts normally.
        clock.Advance(TimeSpan.FromMinutes(6))
        Assert.Equal(1, workspace.TrimIdleProjects())
        Assert.False(project.HasBoundState)
        workspace.RetireAllProjects()
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    async func WatchedFileCreated_ForAlreadyOpenUnmappedFile_InterleavedWithTrim_NeverEvictsOwningProject(
        hydrationTriggered bool
    ) {
        let root = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6326-watcher-interleave-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(root)
        try {
            let clock = FakeTimeProvider()
            let workspace = WorkspaceState(clock)
            workspace.IdleEvictionTimeout = Timeout.InfiniteTimeSpan
            workspace.MaxWarmUnopenedProjects = 0

            let targetProj = AddDiskProject(
                workspace,
                root,
                "TargetProj",
                "package TargetProj\nfunc Existing() int32 -> 1\n",
                out _
            )
            let triggerProj = AddDiskProject(
                workspace,
                root,
                "TriggerProj",
                "package TriggerProj\nfunc Other() int32 -> 2\n",
                out _
            )

            // Warm TargetProj while unopened and retain its resolver holder to verify no eviction occurs.
            {
                using let _ = targetProj.AcquireCompilation()
            }
            Assert.True(targetProj.HasBoundState)
            let holderBefore = targetProj.CurrentResolverHolder
            Assert.NotNull(holderBefore)

            let sweepInterval = if hydrationTriggered {
                Timeout.InfiniteTimeSpan
            } else {
                TimeSpan.FromMilliseconds(20)
            }
            let documents = DocumentContentService()
            using let server = LspServer(documents, workspace, logger: nil, idleSweepInterval: sweepInterval)

            // Open a brand-new file inside TargetProj's directory before the watcher has registered it.
            let newFilePath = Path.Combine(targetProj.ProjectDirectory, "NewFile.gs")
            const newFileText = "package TargetProj\nfunc Added() int32 -> Existing() + 1\n"
            let newFileUri = DocumentUri.FromFileSystemPath(newFilePath)!!
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: newFileUri, Text: newFileText}}
            )
            Assert.True(workspace.TryGetOpenBuffer(newFilePath, out _))
            Assert.Null(workspace.GetProjectForFile(newFilePath))
            Assert.False(targetProj.ContainsFile(newFilePath))

            using let reachedPinSnapshot = ManualResetEventSlim(false)
            using let releaseTrim = ManualResetEventSlim(false)
            let hookArmed = ConcurrencyTracker()
            workspace.TestAfterPinSnapshot = () -> {
                if hookArmed.Enter() == 1 {
                    reachedPinSnapshot.Set()
                    releaseTrim.Wait()
                }
            }

            let tickDone = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            server.TestOnIdleTrimTick = () -> tickDone.TrySetResult(true)

            var trimTask Task? = nil
            var watcherTask Task? = nil
            try {
                let activeTrimTask Task = if hydrationTriggered {
                    Task.Run(
                        () -> {
                            using let _ = triggerProj.AcquireCompilation()
                        }
                    )
                } else {
                    await server.InitializeAsync(InitializeParams{})
                    using let doc = JsonDocument.Parse("{}")
                    server.Initialized(doc.RootElement.Clone())
                    tickDone.Task
                }
                trimTask = activeTrimTask

                // Wait until the trim has snapshotted pinned projects (TargetProj is not yet pinned).
                Assert.True(reachedPinSnapshot.Wait(TimeSpan.FromSeconds(5)))

                // Fire the file watcher for the already-open unmapped file while the trim holds trimLock.
                let activeWatcherTask = Task.Run(
                    async () -> {
                        await server.DidChangeWatchedFilesAsync(
                            DidChangeWatchedFilesParams{
                                Changes: List[FileEvent]{FileEvent{Uri: newFileUri, Type: FileChangeType.Created}}
                            }
                        )
                    }
                )
                watcherTask = activeWatcherTask

                // Wait until HandleSourceFileChange has inserted NewFile.gs into TargetProj and reached RegisterFile.
                let deadline = DateTime.UtcNow.AddSeconds(5)
                while !targetProj.ContainsFile(newFilePath) && DateTime.UtcNow < deadline {
                    await Task.Delay(5)
                }
                Assert.True(targetProj.ContainsFile(newFilePath))

                // RegisterFile must serialize on trimLock rather than completing before the trim finishes.
                let completed = await Task.WhenAny(activeWatcherTask, Task.Delay(100))
                Assert.False(
                    object.ReferenceEquals(completed, activeWatcherTask),
                    "RegisterFile must serialize on trimLock while a trim sweep holds the lock."
                )

                releaseTrim.Set()
                await activeTrimTask.WaitAsync(TimeSpan.FromSeconds(5))
                await activeWatcherTask.WaitAsync(TimeSpan.FromSeconds(5))
                workspace.TestAfterPinSnapshot = nil
            } finally {
                workspace.TestAfterPinSnapshot = nil
                releaseTrim.Set()
                if trimTask != nil {
                    try {
                        let _ = trimTask.Wait(TimeSpan.FromSeconds(5))
                    } catch {
                        /* The trim task runs during cleanup; the race assertion has already completed. */
                    }
                }
                if watcherTask != nil {
                    try {
                        let _ = watcherTask.Wait(TimeSpan.FromSeconds(5))
                    } catch {
                        /* The watcher task runs during cleanup; the race assertion has already completed. */
                    }
                }
            }

            // TargetProj now owns the open file and must NOT have been evicted by the racing trim.
            Assert.Same(targetProj, workspace.GetProjectForFile(newFilePath))
            Assert.True(targetProj.HasBoundState)
            Assert.False(holderBefore!!.IsRetired)
            Assert.False(holderBefore!!.IsDisposed)
            using let lease = targetProj.AcquireCompilation()
            Assert.Equal(2, lease.Compilation.SyntaxTrees.Length)
            Assert.Empty(lease.Compilation.GetDiagnostics())
        } finally {
            DeleteDirectoryBestEffort(root)
        }
    }

    @Fact
    async func PeriodicIdleTrimTimer_DropsOverlappingTicksWithoutBlockingTrimLock() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)
        let project = AddInMemoryProject(workspace, "/test/issue6350-overlap/Overlap.gsproj", "Overlap", out _)
        {
            using let _ = project.AcquireCompilation()
        }
        Assert.True(project.HasBoundState)

        using let server = LspServer(
            DocumentContentService(),
            workspace,
            logger: nil,
            idleSweepInterval: TimeSpan.FromMilliseconds(15)
        )
        using let enteredPinSnapshot = ManualResetEventSlim(false)
        using let releaseTrim = ManualResetEventSlim(false)
        let firstTickDone = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let hookEntries = ConcurrencyTracker()
        workspace.TestAfterPinSnapshot = () -> {
            if hookEntries.Enter() == 1 {
                enteredPinSnapshot.Set()
                releaseTrim.Wait()
            }
        }
        server.TestOnIdleTrimTick = () -> firstTickDone.TrySetResult(true)

        var overlappingTick Task[bool]? = nil
        try {
            await server.InitializeAsync(InitializeParams{})
            using let doc = JsonDocument.Parse("{}")
            server.Initialized(doc.RootElement.Clone())

            Assert.True(enteredPinSnapshot.Wait(TimeSpan.FromSeconds(5)))

            // Overlapping periodic ticks must return immediately instead of blocking on trimLock.
            let activeOverlap = Task.Run(() -> server.OnIdleTrimTick())
            overlappingTick = activeOverlap
            let ranOverlap = await activeOverlap.WaitAsync(TimeSpan.FromSeconds(2))
            Assert.False(ranOverlap)

            // Keep trimLock held across several periodic timer intervals and confirm the ThreadPool stays responsive.
            for var step = 0; step < 5; step++ {
                await Task.Delay(25)
                let hopped = await Task.Run(() -> true).WaitAsync(TimeSpan.FromSeconds(2))
                Assert.True(hopped)
            }
            Assert.Equal(1, hookEntries.MaxActive)

            releaseTrim.Set()
            await firstTickDone.Task.WaitAsync(TimeSpan.FromSeconds(5))
            workspace.TestAfterPinSnapshot = nil

            // After the active tick completes, subsequent periodic ticks resume and evict expired projects.
            clock.Advance(TimeSpan.FromMinutes(6))
            let evictionTickDone = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            server.TestOnIdleTrimTick = () -> {
                if !project.HasBoundState {
                    evictionTickDone.TrySetResult(true)
                }
            }
            await evictionTickDone.Task.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.False(project.HasBoundState)
        } finally {
            workspace.TestAfterPinSnapshot = nil
            releaseTrim.Set()
            if overlappingTick != nil {
                try {
                    let _ = overlappingTick.Wait(TimeSpan.FromSeconds(5))
                } catch {
                    /* The overlapping tick is joined only to finish cleanup of the race test. */
                }
            }
            try {
                let _ = firstTickDone.Task.Wait(TimeSpan.FromSeconds(5))
            } catch {
                /* The first tick is joined only to finish cleanup of the race test. */
            }
        }
    }

    @Fact
    func OnIdleTrimTick_ResetsGateAfterExceptionAndStopsAfterShutdown() {
        let clock = FakeTimeProvider()
        let workspace = WorkspaceState(clock)
        workspace.IdleEvictionTimeout = TimeSpan.FromMinutes(5)
        let project = AddInMemoryProject(workspace, "/test/issue6350-reset/Reset.gsproj", "Reset", out _)
        {
            using let _ = project.AcquireCompilation()
        }
        Assert.True(project.HasBoundState)

        using let server = LspServer(
            DocumentContentService(),
            workspace,
            logger: nil,
            idleSweepInterval: Timeout.InfiniteTimeSpan
        )
        let completedTicks = ConcurrencyTracker()
        server.TestOnIdleTrimTick = () -> {
            let _ = completedTicks.Enter()
        }

        clock.Advance(TimeSpan.FromMinutes(6))
        workspace.TestAfterPinSnapshot = () -> throw InvalidOperationException("simulated trim sweep failure")
        try {
            Assert.True(server.OnIdleTrimTick())
            Assert.Equal(0, completedTicks.MaxActive)
            Assert.True(project.HasBoundState)
        } finally {
            workspace.TestAfterPinSnapshot = nil
        }

        // The non-reentrancy gate must reset after an exception so the next tick evicts normally.
        Assert.True(server.OnIdleTrimTick())
        Assert.Equal(1, completedTicks.MaxActive)
        Assert.False(project.HasBoundState)

        // Shutdown must stop future ticks from running.
        server.Shutdown()
        Assert.False(server.OnIdleTrimTick())
        Assert.Equal(1, completedTicks.MaxActive)
        Assert.True(project.IsRetired)
    }

    shared {
        @MethodImpl(MethodImplOptions.NoInlining)
        private func WarmAndTrackProject(project ProjectState) TrackedEvictionLifetime {
            using let lease = project.AcquireCompilation()
            let _ = lease.Compilation.GetDiagnostics()
            SemanticLookup.WarmUp(lease.Compilation)
            let weakCompilation = WeakReference(lease.Compilation)
            let weakResolver = WeakReference(lease.Compilation.References!!)
            let holder = project.CurrentResolverHolder!!
            return TrackedEvictionLifetime(holder, weakCompilation, weakResolver)
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func WarmEditSnapshotAndTrackMultiFileProject(
            project ProjectState,
            fileA string,
            fileB string
        ) TrackedMultiFileEvictionLifetime {
            var weakSuperseded WeakReference
            var weakSnapshot WeakReference
            var weakLatest WeakReference
            var weakResolver WeakReference
            var holder RetirableReferenceResolver
            {
                using let firstLease = project.AcquireCompilation()
                let _ = firstLease.Compilation.GetDiagnostics()
                SemanticLookup.WarmUp(firstLease.Compilation)
                weakSuperseded = WeakReference(firstLease.Compilation)
            }
            // Edit only FileA so FileB's SyntaxTree instance remains unchanged across compilations.
            project.UpdateFile(fileA, "package Multi\nimport System\nfunc A() int32 -> B() + 1\n")
            {
                let snapshotTree = SyntaxTree.Parse(
                    SourceText.From("package Multi\nimport System\nfunc A() int32 -> B() + 99\n", fileA)
                )
                using let snapshotLease = project.AcquireCompilationForSnapshot(fileA, snapshotTree)
                let _ = snapshotLease.Compilation.GetDiagnostics()
                Assert.True(project.TryGetSyntaxTree(fileB, out var unchangedTreeB))
                let _ = snapshotLease.Compilation.GetSemanticModel(unchangedTreeB)
                weakSnapshot = WeakReference(snapshotLease.Compilation)
            }
            {
                using let latestLease = project.AcquireCompilation()
                let _ = latestLease.Compilation.GetDiagnostics()
                SemanticLookup.WarmUp(latestLease.Compilation)
                weakLatest = WeakReference(latestLease.Compilation)
                weakResolver = WeakReference(latestLease.Compilation.References!!)
                holder = project.CurrentResolverHolder!!
            }
            return TrackedMultiFileEvictionLifetime(holder, weakSuperseded, weakSnapshot, weakLatest, weakResolver)
        }

        private func CreateMultiProjectWorkspace(out projectDirs Dictionary[string, string]) string {
            let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6326-ws-" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(root)
            projectDirs = Dictionary[string, string](StringComparer.Ordinal)

            for name in[]string{"P01", "P02", "P03", "P04", "P05_RefLib"} {
                let dir = Path.Combine(root, name)
                Directory.CreateDirectory(dir)
                projectDirs[name] = dir
                File.WriteAllText(
                    Path.Combine(dir, "$name.gsproj"),
                    "<Project Sdk=\"Gsharp.NET.Sdk\">\n" +
                        "  <PropertyGroup><OutputType>Library</OutputType><TargetFramework>net10.0</TargetFramework><AssemblyName>" +
                        name +
                        "</AssemblyName></PropertyGroup>\n" +
                        "</Project>\n"
                )
                File.WriteAllText(Path.Combine(dir, "File.gs"), "package " + name + "\nfunc Value() int32 -> 1\n")
            }

            let openDir = Path.Combine(root, "P06_OpenApp")
            Directory.CreateDirectory(openDir)
            projectDirs["P06_OpenApp"] = openDir
            File.WriteAllText(Path.Combine(openDir, "P06_OpenApp.gsproj"), `<Project Sdk="Gsharp.NET.Sdk">
  <PropertyGroup><OutputType>Library</OutputType><TargetFramework>net10.0</TargetFramework><AssemblyName>P06_OpenApp</AssemblyName></PropertyGroup>
  <ItemGroup><ProjectReference Include="../P05_RefLib/P05_RefLib.gsproj" /></ItemGroup>
</Project>
`)
            File.WriteAllText(Path.Combine(openDir, "Main.gs"), "package P06_OpenApp\nfunc Entry() int32 -> 42\n")
            return root
        }

        private func AddDiskProject(
            workspace WorkspaceState,
            root string,
            name string,
            source string,
            out filePath string
        ) ProjectState {
            let dir = Path.Combine(root, name)
            Directory.CreateDirectory(dir)
            let projPath = Path.Combine(dir, "$name.gsproj")
            filePath = Path.Combine(dir, "Main.gs")
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(filePath, source)
            let project = workspace.AddProject(projPath)
            project.AssemblyName = name
            project.References = []string{typeof(object).Assembly.Location}
            project.AddFileFromDisk(filePath)
            workspace.RegisterFile(filePath, project)
            return project
        }

        private func AddInMemoryProject(
            workspace WorkspaceState,
            projPath string,
            name string,
            out filePath string
        ) ProjectState {
            let project = workspace.AddProject(projPath)
            project.AssemblyName = name
            project.References = []string{typeof(object).Assembly.Location}
            filePath = Path.Combine(Path.GetDirectoryName(projPath)!!, "Main.gs")
            project.UpdateFile(filePath, "func F() int32 -> 1\n")
            workspace.RegisterFile(filePath, project)
            return project
        }

        private func GetProjectByName(workspace WorkspaceState, assemblyName string) ProjectState -> workspace
            .Projects
            .Single((p ProjectState) -> string.Equals(p.AssemblyName, assemblyName, StringComparison.Ordinal))

        private func AssertCollected(reference WeakReference, label string) {
            for var attempt = 0; attempt < 20; attempt++ {
                if !reference.IsAlive {
                    return
                }
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
            }
            Assert.False(reference.IsAlive, "Expected $label to be collected after eviction.")
        }

        private func DeleteDirectoryBestEffort(path string) {
            try {
                if Directory.Exists(path) {
                    Directory.Delete(path, recursive: true)
                }
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            }
        }
    }
}
