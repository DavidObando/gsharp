// <copyright file="Issue6324And6325LspLifecycleTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.LanguageServer
import GSharp.LanguageServer.Protocol
import GSharp.LanguageServer.Server
import Range = GSharp.LanguageServer.Protocol.Range
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.Linq
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import Xunit

open class Issue6324And6325LspLifecycleTests {
    @Fact
    async func DidClose_WithUnsavedBreakingEdit_RestoresDiskContentAndRecoversCrossFileDiagnostics() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6324-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let libPath = Path.Combine(root, "Lib.gs")
            let consumerPath = Path.Combine(root, "Consumer.gs")
            const diskLib = `package Demo

func Value() int32 {
    return 42
}
`
            const brokenLib = `package Demo

func Value() string {
    return "broken"
}
`
            const consumerSource = `package Demo

func Use() int32 {
    return Value()
}
`
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(libPath, diskLib)
            File.WriteAllText(consumerPath, consumerSource)

            let workspace = WorkspaceState()
            let project = workspace.AddProject(projPath)
            project.AddFileFromDisk(libPath)
            project.AddFileFromDisk(consumerPath)
            workspace.RegisterFile(libPath, project)
            workspace.RegisterFile(consumerPath, project)

            let documents = DocumentContentService()
            let server = LspServer(documents, workspace)
            await server.InitializeAsync(
                InitializeParams{
                    Capabilities: System
                        .Text
                        .Json
                        .JsonDocument
                        .Parse("{\"textDocument\":{\"diagnostic\":{}}}")
                        .RootElement
                        .Clone()
                }
            )

            let libUri = DocumentUri.FromFileSystemPath(libPath)!!
            let consumerUri = DocumentUri.FromFileSystemPath(consumerPath)!!
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: libUri, Text: diskLib}}
            )
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: consumerUri, Text: consumerSource}}
            )

            let cleanReport = Assert.IsType[FullDocumentDiagnosticReport](
                await server.DocumentDiagnosticAsync(
                    DocumentDiagnosticParams{TextDocument: TextDocumentIdentifier{Uri: consumerUri}},
                    CancellationToken.None
                )
            )
            Assert.Empty(cleanReport.Items)

            await server.DidChangeAsync(
                DidChangeTextDocumentParams{
                    TextDocument: VersionedTextDocumentIdentifier{Uri: libUri, Version: 2},
                    ContentChanges: List[TextDocumentContentChangeEvent]{
                        TextDocumentContentChangeEvent{Text: brokenLib}
                    }
                }
            )
            Assert.True(project.TryGetSyntaxTree(libPath, out var dirtyTree))
            Assert.Equal(brokenLib, dirtyTree.Text.ToString())

            let brokenReport = Assert.IsType[FullDocumentDiagnosticReport](
                await server.DocumentDiagnosticAsync(
                    DocumentDiagnosticParams{TextDocument: TextDocumentIdentifier{Uri: consumerUri}},
                    CancellationToken.None
                )
            )
            Assert.NotEmpty(brokenReport.Items)

            // Close without saving: ProjectState must reconcile back to disk and cross-file diagnostics must recover.
            await server.DidCloseAsync(DidCloseTextDocumentParams{TextDocument: TextDocumentIdentifier{Uri: libUri}})

            Assert.False(workspace.TryGetOpenBuffer(libPath, out _))
            Assert.False(documents.TryGet(libUri.ToString(), out _))
            Assert.True(project.TryGetSyntaxTree(libPath, out var restoredTree))
            Assert.Equal(diskLib, restoredTree.Text.ToString())

            let recoveredReport = Assert.IsType[FullDocumentDiagnosticReport](
                await server.DocumentDiagnosticAsync(
                    DocumentDiagnosticParams{TextDocument: TextDocumentIdentifier{Uri: consumerUri}},
                    CancellationToken.None
                )
            )
            Assert.Empty(recoveredReport.Items)
            server.Shutdown()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    async func DidClose_PushMode_ClearsClosedDiagnosticsAndRefreshesRelatedOpenDocument() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6324-push-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let libPath = Path.Combine(root, "Lib.gs")
            let consumerPath = Path.Combine(root, "Consumer.gs")
            const diskLib = "package Demo\nfunc Value() int32 -> 42\n"
            const brokenLib = "package Demo\nfunc Value() string -> \"broken\"\n"
            const consumerSource = "package Demo\nfunc Use() int32 -> Value()\n"
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(libPath, diskLib)
            File.WriteAllText(consumerPath, consumerSource)

            let workspace = WorkspaceState()
            let project = workspace.AddProject(projPath)
            project.AddFileFromDisk(libPath)
            project.AddFileFromDisk(consumerPath)
            workspace.RegisterFile(libPath, project)
            workspace.RegisterFile(consumerPath, project)

            let documents = DocumentContentService()
            let server = LspServer(documents, workspace)
            server.TestPushBindDelay = async (_ CancellationToken) -> {
                await Task.CompletedTask
            }
            let libUri = DocumentUri.FromFileSystemPath(libPath)!!
            let consumerUri = DocumentUri.FromFileSystemPath(consumerPath)!!
            let publishes = ConcurrentDictionary[string, IReadOnlyList[Diagnostic]]()
            server.TestOnPublish = (u DocumentUri, diagnostics IReadOnlyList[Diagnostic]) -> {
                publishes[u.ToString()] = diagnostics
            }

            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: libUri, Text: diskLib}}
            )
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: consumerUri, Text: consumerSource}}
            )

            await server.DidChangeAsync(
                DidChangeTextDocumentParams{
                    TextDocument: VersionedTextDocumentIdentifier{Uri: libUri, Version: 2},
                    ContentChanges: List[TextDocumentContentChangeEvent]{
                        TextDocumentContentChangeEvent{Text: brokenLib}
                    }
                }
            )
            await WaitForAsync(() -> publishes.TryGetValue(consumerUri.ToString(), out var diags) && diags.Count > 0)

            await server.DidCloseAsync(DidCloseTextDocumentParams{TextDocument: TextDocumentIdentifier{Uri: libUri}})

            Assert.True(publishes.TryGetValue(libUri.ToString(), out var closedDiags))
            Assert.Empty(closedDiags)
            await WaitForAsync(() -> publishes.TryGetValue(consumerUri.ToString(), out var diags) && diags.Count == 0)
            server.Shutdown()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    async func DidClose_MissingDiskFile_RemovesTreeFromProjectAndRefreshesDiagnostics() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6324-missing-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let keepPath = Path.Combine(root, "Keep.gs")
            let unsavedPath = Path.Combine(root, "UnsavedOnly.gs")
            const keepSource = "package Demo\nfunc Use() int32 -> TempHelper()\n"
            const tempSource = "package Demo\nfunc TempHelper() int32 -> 7\n"
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(keepPath, keepSource)

            let workspace = WorkspaceState()
            let project = workspace.AddProject(projPath)
            project.AddFileFromDisk(keepPath)
            project.UpdateFile(unsavedPath, tempSource)
            workspace.RegisterFile(keepPath, project)
            workspace.RegisterFile(unsavedPath, project)

            let documents = DocumentContentService()
            let server = LspServer(documents, workspace)
            await server.InitializeAsync(
                InitializeParams{
                    Capabilities: System
                        .Text
                        .Json
                        .JsonDocument
                        .Parse("{\"textDocument\":{\"diagnostic\":{}}}")
                        .RootElement
                        .Clone()
                }
            )

            let keepUri = DocumentUri.FromFileSystemPath(keepPath)!!
            let unsavedUri = DocumentUri.FromFileSystemPath(unsavedPath)!!
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: keepUri, Text: keepSource}}
            )
            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: unsavedUri, Text: tempSource}}
            )

            let beforeClose = Assert.IsType[FullDocumentDiagnosticReport](
                await server.DocumentDiagnosticAsync(
                    DocumentDiagnosticParams{TextDocument: TextDocumentIdentifier{Uri: keepUri}},
                    CancellationToken.None
                )
            )
            Assert.Empty(beforeClose.Items)

            await server.DidCloseAsync(
                DidCloseTextDocumentParams{TextDocument: TextDocumentIdentifier{Uri: unsavedUri}}
            )

            Assert.False(project.ContainsFile(unsavedPath))
            Assert.Null(workspace.GetProjectForFile(unsavedPath))

            let afterClose = Assert.IsType[FullDocumentDiagnosticReport](
                await server.DocumentDiagnosticAsync(
                    DocumentDiagnosticParams{TextDocument: TextDocumentIdentifier{Uri: keepUri}},
                    CancellationToken.None
                )
            )
            Assert.NotEmpty(afterClose.Items)
            server.Shutdown()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    async func DidClose_FollowedImmediatelyByDidOpen_PreservesReopenedBuffer() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6324-reopen-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let filePath = Path.Combine(root, "File.gs")
            const diskText = "package Demo\nfunc Value() int32 -> 1\n"
            const editedText = "package Demo\nfunc Value() int32 -> 2\n"
            const reopenedText = "package Demo\nfunc Value() int32 -> 3\n"
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(filePath, diskText)

            let workspace = WorkspaceState()
            let project = workspace.AddProject(projPath)
            project.AddFileFromDisk(filePath)
            workspace.RegisterFile(filePath, project)

            let documents = DocumentContentService()
            let server = LspServer(documents, workspace)
            let uri = DocumentUri.FromFileSystemPath(filePath)!!

            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: uri, Text: editedText}}
            )
            let closeTask = server.DidCloseAsync(
                DidCloseTextDocumentParams{TextDocument: TextDocumentIdentifier{Uri: uri}}
            )
            let reopenTask = server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: uri, Text: reopenedText}}
            )
            await Task.WhenAll(closeTask, reopenTask)

            Assert.True(project.TryGetSyntaxTree(filePath, out var tree))
            Assert.Equal(reopenedText, tree.Text.ToString())
            Assert.True(documents.TryGet(uri.ToString(), out var content))
            Assert.Equal(reopenedText, content.SyntaxTree.Text.ToString())
            server.Shutdown()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func ReferencesChange_DefersResolverDisposalUntilInFlightLeaseCompletes() {
        let project = ProjectState("/test/issue6325/App.gsproj")
        let filePath = "/test/issue6325/Program.gs"
        project.UpdateFile(filePath, "import System\nlet u = Uri(\"https://example.com\")\n")
        let refsA = []string{typeof(object).Assembly.Location, typeof(Uri).Assembly.Location}
        let refsB = []string{typeof(object).Assembly.Location}
        project.References = refsA

        let lease1 = project.AcquireCompilation()
        let snapshotTree = GSharp
            .Core
            .CodeAnalysis
            .Syntax
            .SyntaxTree
            .Parse(
                GSharp
                    .Core
                    .CodeAnalysis
                    .Text
                    .SourceText
                    .From("import System\nlet u = Uri(\"https://example.org\")\n", filePath)
            )
        let snapshotLease = project.AcquireCompilationForSnapshot(filePath, snapshotTree)
        let maybeHolder1 = project.CurrentResolverHolder
        Assert.NotNull(maybeHolder1)
        let holder1 = maybeHolder1!!
        Assert.Equal(2L, holder1.ActiveLeases)
        Assert.False(holder1.IsRetired)
        Assert.False(holder1.IsDisposed)

        // Replace references while both leases are still in flight.
        project.References = refsB

        Assert.True(holder1.IsRetired)
        Assert.False(holder1.IsDisposed)
        Assert.Equal(2L, holder1.ActiveLeases)

        // In-flight leases must continue resolving types and binding without ObjectDisposedException.
        Assert.NotNull(lease1.Compilation.References)
        Assert.True(lease1.Compilation.References!!.TryResolveType("System.Uri", out var resolvedUri))
        Assert.NotNull(resolvedUri)
        Assert.Empty(snapshotLease.Compilation.GetDiagnostics())

        // Disposing one lease decrements active count but must keep the resolver alive for the remaining lease.
        lease1.Dispose()
        Assert.False(holder1.IsDisposed)
        Assert.Equal(1L, holder1.ActiveLeases)
        Assert.True(snapshotLease.Compilation.References!!.TryResolveType("System.Uri", out var stillResolved))
        Assert.NotNull(stillResolved)

        // Disposing the last active lease disposes the retired resolver deterministically.
        snapshotLease.Dispose()
        Assert.True(holder1.IsDisposed)
        Assert.Equal(0L, holder1.ActiveLeases)

        using let lease2 = project.AcquireCompilation()
        let maybeHolder2 = project.CurrentResolverHolder
        Assert.NotNull(maybeHolder2)
        let holder2 = maybeHolder2!!
        Assert.NotSame(holder1, holder2)
        Assert.False(holder2.IsDisposed)

        project.Retire()
        Assert.True(holder2.IsRetired)
        Assert.False(holder2.IsDisposed)
        lease2.Dispose()
        Assert.True(holder2.IsDisposed)
    }

    @Fact
    async func ConcurrentReferenceReloadsAndLeasedCompilations_NeverUseAfterDispose() {
        let project = ProjectState("/test/issue6325-concurrent/App.gsproj")
        let filePath = "/test/issue6325-concurrent/Program.gs"
        project.UpdateFile(filePath, "import System\nfunc F() object -> \"ok\"\n")
        let refsA = []string{typeof(object).Assembly.Location}
        let refsB = []string{typeof(object).Assembly.Location, typeof(Uri).Assembly.Location}
        project.References = refsA

        let observedHolders = ConcurrentDictionary[RetirableReferenceResolver, uint8](
            ReferenceEqualityComparer.Instance
        )
        let errors = ConcurrentQueue[Exception]()
        using let cts = CancellationTokenSource()
        let token = cts.Token

        let readers = Enumerable
            .Range(0, 4)
            .Select(
                (_ int32) -> Task.Run(
                    () -> {
                        try {
                            while !token.IsCancellationRequested {
                                using let lease = project.AcquireCompilation()
                                let holder = project.CurrentResolverHolder
                                if holder != nil {
                                    observedHolders.TryAdd(holder, 0)
                                }
                                let resolver ReferenceResolver? = lease.Compilation.References
                                if resolver != nil {
                                    let _ = resolver.TryResolveType("System.Object", out _)
                                }
                                let _ = lease.Compilation.GetDiagnostics()
                            }
                        } catch (OperationCanceledException) {
                            /* Cancellation is expected when the concurrent lease loop is stopped. */
                        } catch (ex Exception) {
                            errors.Enqueue(ex)
                        }
                    }
                )
            )
            .ToArray()

        let writer = Task.Run(
            () -> {
                try {
                    for var i = 0; i < 20; i++ {
                        let holder = project.CurrentResolverHolder
                        if holder != nil {
                            observedHolders.TryAdd(holder, 0)
                        }
                        project.References = if (i % 2) == 0 { refsB } else { refsA }
                        using let lease = project.AcquireCompilation()
                        let nextHolder = project.CurrentResolverHolder
                        if nextHolder != nil {
                            observedHolders.TryAdd(nextHolder, 0)
                        }
                        let _ = lease.Compilation.References?.TryResolveType("System.Object", out _)
                    }
                } catch (ex Exception) {
                    errors.Enqueue(ex)
                }
            }
        )

        await writer
        cts.Cancel()
        await Task.WhenAll(readers)

        Assert.Empty(errors)
        Assert.NotEmpty(observedHolders)

        project.Retire()
        for holder in observedHolders.Keys {
            Assert.True(holder.IsRetired)
            Assert.True(holder.IsDisposed)
            Assert.Equal(0L, holder.ActiveLeases)
        }
    }

    @Fact
    async func RemoveProject_RetiresResolverDetachesOpenDocumentAndAllowsGcCollection() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6325-gc-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let filePath = Path.Combine(root, "Program.gs")
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(filePath, "import System\nfunc Greet() string -> \"hi\"\n")

            let workspace = WorkspaceState()
            let documents = DocumentContentService()
            let server = LspServer(documents, workspace)
            let uri = DocumentUri.FromFileSystemPath(filePath)!!

            let tracked = await CreateOpenAndRemoveProjectAsync(server, workspace, projPath, filePath, uri)

            Assert.True(tracked.Holder.IsRetired)
            Assert.True(tracked.Holder.IsDisposed)
            Assert.Equal(0L, tracked.Holder.ActiveLeases)

            // The document stays open in DocumentContentService, but must no longer pin the removed project.
            Assert.True(documents.TryGet(uri.ToString(), out var openContent))
            Assert.Null(openContent.Project)

            AssertCollected(tracked.WeakProject, "removed ProjectState")
            AssertCollected(tracked.WeakCompilation, "removed Compilation")
            AssertCollected(tracked.WeakResolver, "retired ReferenceResolver")
            server.Shutdown()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    async func RecreateProject_ReassociatesOpenDocumentToNewProjectState() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6325-recreate-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let filePath = Path.Combine(root, "Program.gs")
            const source = "package Demo\nfunc Answer() int32 -> 42\n"
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(filePath, source)

            let workspace = WorkspaceState()
            let initialProject = workspace.AddProject(projPath)
            initialProject.AddFileFromDisk(filePath)
            workspace.RegisterFile(filePath, initialProject)

            let documents = DocumentContentService()
            let server = LspServer(documents, workspace)
            let projUri = DocumentUri.FromFileSystemPath(projPath)!!
            let fileUri = DocumentUri.FromFileSystemPath(filePath)!!

            await server.DidOpenAsync(
                DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: fileUri, Text: source}}
            )
            Assert.True(documents.TryGet(fileUri.ToString(), out var openBefore))
            Assert.Same(initialProject, openBefore.Project)

            await server.DidChangeWatchedFilesAsync(
                DidChangeWatchedFilesParams{
                    Changes: List[FileEvent]{FileEvent{Uri: projUri, Type: FileChangeType.Deleted}}
                }
            )
            Assert.True(initialProject.IsRetired)
            Assert.True(documents.TryGet(fileUri.ToString(), out var openAfterDelete))
            Assert.Null(openAfterDelete.Project)

            await server.DidChangeWatchedFilesAsync(
                DidChangeWatchedFilesParams{
                    Changes: List[FileEvent]{FileEvent{Uri: projUri, Type: FileChangeType.Created}}
                }
            )
            let recreatedProject = workspace.GetProject(projPath)
            Assert.NotNull(recreatedProject)
            Assert.NotSame(initialProject, recreatedProject)
            Assert.True(documents.TryGet(fileUri.ToString(), out var openAfterRecreate))
            Assert.Same(recreatedProject, openAfterRecreate.Project)
            server.Shutdown()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    async func DidClose_StandaloneDocument_RemovesBufferAndClearsPushDiagnostics() {
        let workspace = WorkspaceState()
        let documents = DocumentContentService()
        let server = LspServer(documents, workspace)
        let uri = DocumentUri.From("file:///standalone-issue6324.gs")!!
        var lastPublished IReadOnlyList[Diagnostic]? = nil
        server.TestOnPublish = (_ DocumentUri, diagnostics IReadOnlyList[Diagnostic]) -> {
            lastPublished = diagnostics
        }

        await server.DidOpenAsync(
            DidOpenTextDocumentParams{TextDocument: TextDocumentItem{Uri: uri, Text: "func Broken( {\n"}}
        )
        Assert.NotNull(lastPublished)
        Assert.NotEmpty(lastPublished!!)

        await server.DidCloseAsync(DidCloseTextDocumentParams{TextDocument: TextDocumentIdentifier{Uri: uri}})

        Assert.False(documents.TryGet(uri.ToString(), out _))
        Assert.False(workspace.TryGetOpenBuffer(uri.GetFileSystemPath(), out _))
        Assert.NotNull(lastPublished)
        Assert.Empty(lastPublished!!)
        server.Shutdown()
    }

    @Fact
    func ResolveCodeAction_InvalidatesCachedActionWhenResponseFileChanges() {
        let root = Path.Combine(Path.GetTempPath(), "gsharp-issue6325-rsp-resolve-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let rspPath = Path.Combine(root, "App.rsp")
            let filePath = Path.Combine(root, "Main.gs")
            const source = "func f() object? {\n    return null\n}\n"
            let bclPath = typeof(object).Assembly.Location
            File.WriteAllText(projPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllLines(rspPath, []string{"/r:" + bclPath, "/define:DEBUG"})
            File.WriteAllText(filePath, source)

            let project = ProjectState(projPath)
            project.ReferenceSourcePath = rspPath
            project.References = []string{bclPath}
            let tree = project.UpdateFile(filePath, source)
            let lines = List[int32]()
            for var i = 0; i < source.Length; i++ {
                if source[i] == '\n' {
                    lines.Add(i)
                }
            }
            let content = DocumentContent(tree, lines, project, nil, 1)
            let uri = DocumentUri.FromFileSystemPath(filePath)!!
            let at = LanguageServerTestHelpers.PositionOf(source, "null")
            let client = CodeActionClientOptions{SupportsResolveEdit: true}

            let listed = CodeActionComputer
                .ComputeCodeActions(uri, content, Range(at, at), nil, client)
                .Single((a CommandOrCodeAction) -> a.CodeAction.Title == "Use 'nil'")
                .CodeAction
            Assert.Null(listed.Edit)
            let maybeOldHolder = project.CurrentResolverHolder
            Assert.NotNull(maybeOldHolder)
            let oldHolder = maybeOldHolder!!

            // Rewrite the response file with new references and conditional symbols without touching the buffer.
            File.WriteAllLines(
                rspPath,
                []string{"/r:" + bclPath, "/r:" + typeof(Uri).Assembly.Location, "/define:RELEASE"}
            )
            File.SetLastWriteTimeUtc(rspPath, File.GetLastWriteTimeUtc(rspPath).AddSeconds(2.0))

            let resolved = CodeActionComputer.ResolveCodeAction(listed, content, client)
            Assert.Null(resolved.Edit)
            Assert.True(oldHolder.IsRetired)
            Assert.True(oldHolder.IsDisposed)

            // A freshly listed action against the updated response file resolves cleanly.
            let freshListed = CodeActionComputer
                .ComputeCodeActions(uri, content, Range(at, at), nil, client)
                .Single((a CommandOrCodeAction) -> a.CodeAction.Title == "Use 'nil'")
                .CodeAction
            Assert.NotNull(CodeActionComputer.ResolveCodeAction(freshListed, content, client).Edit)
            project.Retire()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func BootstrappedResolver_SnapshotCompilationAfterCacheDeletion_NeverReturnsDisposedResolver() {
        let root = Path.Combine(
            AppContext.BaseDirectory,
            "TestArtifacts",
            "issue5134-bootstrap-snapshot-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(root)
        try {
            let projPath = Path.Combine(root, "App.gsproj")
            let filePath = Path.Combine(root, "Program.gs")
            let corePath = typeof(ReferenceResolver).Assembly.Location
            const source = "import System\nfunc Greet() string -> \"hi\"\n"
            File.WriteAllText(
                projPath,
                "<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"
            )
            File.WriteAllText(filePath, source)

            // Seed the cold-start cache with a normal reference-backed project.
            let seeder = ProjectState(projPath){AssemblyName = "App", References = []string{corePath}}
            seeder.AddFileFromDisk(filePath)
            {
                using let seedLease = seeder.AcquireCompilation()
                let _ = seedLease.Compilation.GetDiagnostics()
            }
            seeder.Retire()
            let cachePath = ColdStartCache.DescriptorPath(projPath, "App")
            Assert.True(File.Exists(cachePath))

            // Bootstrap a fresh project without a response file or explicit references.
            let project = ProjectState(projPath){AssemblyName = "App"}
            project.AddFileFromDisk(filePath)
            var holder RetirableReferenceResolver
            {
                using let initialLease = project.AcquireCompilation()
                Assert.NotNull(initialLease.Compilation.References)
                let maybeHolder = project.CurrentResolverHolder
                Assert.NotNull(maybeHolder)
                holder = maybeHolder!!
                Assert.False(holder.IsRetired)
                Assert.False(holder.IsDisposed)
            }

            // Delete the cache file on disk, then acquire a snapshot compilation.
            File.Delete(cachePath)
            let snapshotTree = GSharp
                .Core
                .CodeAnalysis
                .Syntax
                .SyntaxTree
                .Parse(
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Text
                        .SourceText
                        .From("import System\nfunc Greet() string -> \"updated\"\n", filePath)
                )
            let snapshotLease = project.AcquireCompilationForSnapshot(filePath, snapshotTree)
            Assert.False(holder.IsRetired)
            Assert.False(holder.IsDisposed)
            Assert.Equal(1L, holder.ActiveLeases)
            Assert.NotNull(snapshotLease.Compilation.References)
            Assert.True(snapshotLease.Compilation.References!!.TryResolveType("System.String", out var strType))
            Assert.NotNull(strType)

            // Replacing references while the snapshot lease is active must defer disposal until release.
            project.References = []string{typeof(object).Assembly.Location}
            Assert.True(holder.IsRetired)
            Assert.False(holder.IsDisposed)
            snapshotLease.Dispose()
            Assert.True(holder.IsDisposed)
            Assert.Equal(0L, holder.ActiveLeases)
            project.Retire()
        } finally {
            try {
                Directory.Delete(root, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    private class TrackedProjectLifetime {
        init(
            holder RetirableReferenceResolver,
            weakProject WeakReference,
            weakCompilation WeakReference,
            weakResolver WeakReference
        ) {
            Holder = holder
            WeakProject = weakProject
            WeakCompilation = weakCompilation
            WeakResolver = weakResolver
        }

        prop Holder RetirableReferenceResolver {
            get;
        }

        prop WeakProject WeakReference {
            get;
        }

        prop WeakCompilation WeakReference {
            get;
        }

        prop WeakResolver WeakReference {
            get;
        }
    }

    shared {
        @MethodImpl(MethodImplOptions.NoInlining)
        private async func CreateOpenAndRemoveProjectAsync(
            server LspServer,
            workspace WorkspaceState,
            projPath string,
            filePath string,
            fileUri DocumentUri
        ) TrackedProjectLifetime {
            let project = workspace.AddProject(projPath)
            project.References = []string{typeof(object).Assembly.Location}
            project.AddFileFromDisk(filePath)
            workspace.RegisterFile(filePath, project)

            await server.DidOpenAsync(
                DidOpenTextDocumentParams{
                    TextDocument: TextDocumentItem{Uri: fileUri, Text: File.ReadAllText(filePath)}
                }
            )
            var weakCompilation WeakReference
            var weakResolver WeakReference
            var holder RetirableReferenceResolver
            {
                using let lease = project.AcquireCompilation()
                let _ = lease.Compilation.GetDiagnostics()
                weakCompilation = WeakReference(lease.Compilation)
                weakResolver = WeakReference(lease.Compilation.References!!)
                holder = project.CurrentResolverHolder!!
            }
            let weakProject = WeakReference(project)
            let projUri = DocumentUri.FromFileSystemPath(projPath)!!
            await server.DidChangeWatchedFilesAsync(
                DidChangeWatchedFilesParams{
                    Changes: List[FileEvent]{FileEvent{Uri: projUri, Type: FileChangeType.Deleted}}
                }
            )
            return TrackedProjectLifetime(holder, weakProject, weakCompilation, weakResolver)
        }

        private func AssertCollected(reference WeakReference, label string) {
            for var attempt = 0; attempt < 20; attempt++ {
                if !reference.IsAlive {
                    return
                }
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
            }
            Assert.False(reference.IsAlive, "Expected $label to be collected after project removal.")
        }

        private async func WaitForAsync(predicate() -> bool, timeoutMilliseconds int32 = 5000) {
            let deadline = DateTime.UtcNow.AddMilliseconds(timeoutMilliseconds)
            while DateTime.UtcNow < deadline {
                if predicate() {
                    return
                }
                await Task.Delay(25)
            }
            Assert.True(predicate(), "Timed out waiting for condition.")
        }
    }
}
