// <copyright file="Issue6371TargetingPackLanguageServerTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import CoreDiagnostic = GSharp.Core.CodeAnalysis.Diagnostic
import GSharp.LanguageServer
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6371 and ADR-0208 A5: the language server parses `/targetingpack:` from the project's MSBuild
/// response file and uses `ReferenceResolver.WithTargetingPackReferences` so diagnostics match `gsc`.
open class Issue6371TargetingPackLanguageServerTests {
    @Fact
    func ParseTargetingPacksFromResponseFile_HandlesQuotedDashAndEqualsForms() {
        let dir = Path.Combine(AppContext.BaseDirectory, "issue6371-parse-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let rspPath = Path.Combine(dir, "Sample.rsp")
            File.WriteAllLines(
                rspPath,
                []string{
                    "/r:/some/System.Runtime.dll",
                    "/targetingpack:/pack/one",
                    "\"/targetingpack:/pack with spaces/two\"",
                    "/targetingpack:\"/pack/three\"",
                    "-targetingpack:/pack/four",
                    "--targetingpack:/pack/five",
                    "--targetingpack=/pack/six",
                    "/targetingpack:",
                    "\"\"",
                    "not-a-switch"
                }
            )
            let packs = ProjectDiscovery.ParseTargetingPacksFromResponseFile(rspPath)
            Assert.Equal(
                []string{"/pack/one", "/pack with spaces/two", "/pack/three", "/pack/four", "/pack/five", "/pack/six"},
                packs
            )
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            }
        }
    }

    @Fact
    func DiscoverProject_ReadsTargetingPacksFromResponseFile() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let discovered DiscoveredProject? = ProjectDiscovery.DiscoverProject(projectPath)
        Assert.NotNull(discovered)
        Assert.Equal([]string{pack.PackRoot}, discovered!!.TargetingPacks)
    }

    @Fact
    func Workspace_WithoutTargetingPack_ReportsNarrowingError() {
        // Control: proves the fixture pack images are not trusted by host discovery in the language server.
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: false)
        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, Path.GetDirectoryName(projectPath))
        let project = workspace.GetProject(projectPath)!!
        let diagnostics = project.GetCompilation().GetDiagnostics().ToArray()
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func Workspace_WithTargetingPackFromResponseFile_KeepsNarrowing() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, Path.GetDirectoryName(projectPath))
        let project = workspace.GetProject(projectPath)!!
        let diagnostics = project.GetCompilation().GetDiagnostics().ToArray()
        Assert.DoesNotContain(diagnostics, (diagnostic CoreDiagnostic) -> diagnostic.IsError)
    }

    @Fact
    func ProjectState_ResponseFileTargetingPackChange_InvalidatesCachedResolver() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, rspPath) = CreateProjectWithRsp(pack, includeTargetingPack: false)
        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, Path.GetDirectoryName(projectPath))
        let project = workspace.GetProject(projectPath)!!

        let before = project.GetCompilation()
        AssertNarrowingLost(before.GetDiagnostics().ToArray())

        WriteRsp(rspPath, pack, includeTargetingPack: true)
        File.SetLastWriteTimeUtc(rspPath, DateTime.UtcNow.AddSeconds(2.0))
        let withPack = project.GetCompilation()
        Assert.NotSame(before, withPack)
        Assert.DoesNotContain(withPack.GetDiagnostics(), (diagnostic CoreDiagnostic) -> diagnostic.IsError)

        WriteRsp(rspPath, pack, includeTargetingPack: false)
        File.SetLastWriteTimeUtc(rspPath, DateTime.UtcNow.AddSeconds(4.0))
        let removed = project.GetCompilation()
        Assert.NotSame(withPack, removed)
        AssertNarrowingLost(removed.GetDiagnostics().ToArray())
    }

    @Fact
    func ProjectState_TargetingPackManifestChange_InvalidatesCachedResolver() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, Path.GetDirectoryName(projectPath))
        let project = workspace.GetProject(projectPath)!!

        let initial = project.GetCompilation()
        Assert.DoesNotContain(initial.GetDiagnostics(), (diagnostic CoreDiagnostic) -> diagnostic.IsError)

        // Delete the manifest without touching the .rsp file.
        let manifestPath = Path.Combine(pack.PackRoot, "data", "FrameworkList.xml")
        File.Delete(manifestPath)
        let afterDelete = project.GetCompilation()
        Assert.NotSame(initial, afterDelete)
        AssertNarrowingLost(afterDelete.GetDiagnostics().ToArray())

        // Restore the manifest without touching the .rsp file.
        Issue6365TargetingPackFixture.WriteManifest(
            pack.PackRoot,
            Issue6365TargetingPackFixture.CopiedNames,
            "ref/net${Environment.Version.Major}.0"
        )
        let afterRestore = project.GetCompilation()
        Assert.NotSame(afterDelete, afterRestore)
        Assert.DoesNotContain(afterRestore.GetDiagnostics(), (diagnostic CoreDiagnostic) -> diagnostic.IsError)
    }

    @Fact
    func ProjectState_SettingIdenticalTargetingPacks_PreservesCompilation() {
        using let pack = Issue6365TargetingPackFixture()
        let projectDir = Path.Combine(pack.Root, "proj")
        Directory.CreateDirectory(projectDir)
        let project = ProjectState(Path.Combine(projectDir, "Sample.gsproj"))
        project.UpdateFile(Path.Combine(projectDir, "Program.gs"), Issue6365TargetingPackFixture.Source)
        project.References = pack.ReferencePaths
        project.TargetingPacks = []string{pack.PackRoot}
        let first = project.GetCompilation()
        Assert.DoesNotContain(first.GetDiagnostics(), (diagnostic CoreDiagnostic) -> diagnostic.IsError)
        project.TargetingPacks = []string{pack.PackRoot}
        let second = project.GetCompilation()
        Assert.Same(first, second)
    }

    @Fact
    func ParseTargetingPacksFromResponseFile_MatchesGscTokenization() {
        let dir = Path.Combine(AppContext.BaseDirectory, "issue6371-tok-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let rspPath = Path.Combine(dir, "Sample.rsp")
            File.WriteAllLines(
                rspPath,
                []string{
                    "# /targetingpack:/commented-out",
                    "/r:\"/a b/Ref.dll\" /targetingpack:\"/pack one\" --targetingpack=\"/pack \"\"quoted\"\"/two\"",
                    "\"/targetingpack:/pack trailing \" /targetingpack:\"/second trailing  \""
                }
            )
            let packs = ProjectDiscovery.ParseTargetingPacksFromResponseFile(rspPath)
            Assert.Equal([]string{"/pack one", "/pack \"quoted\"/two", "/pack trailing ", "/second trailing  "}, packs)
            let refs = ProjectDiscovery.ParseReferencesFromResponseFile(rspPath)
            Assert.Equal([]string{"/a b/Ref.dll"}, refs)
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            }
        }
    }

    @Fact
    func DiscoverProject_RelativeTargetingPackPath_ResolvesAgainstProjectDirectory() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, rspPath) = CreateProjectWithRsp(pack, includeTargetingPack: false)
        let projectDir = Path.GetDirectoryName(projectPath)!!
        let relativePack = Path.GetRelativePath(projectDir, pack.PackRoot)
        Assert.False(Path.IsPathRooted(relativePack))
        // Confirm server cwd differs from projectDir without mutating process-wide cwd.
        Assert.NotEqual(Path.GetFullPath(pack.PackRoot), Path.GetFullPath(relativePack))
        let lines = List[string]()
        for reference in pack.ReferencePaths {
            lines.Add("\"/r:" + reference + "\"")
        }
        lines.Add("\"/targetingpack:" + relativePack + "\"")
        File.WriteAllLines(rspPath, lines)

        let discovered DiscoveredProject? = ProjectDiscovery.DiscoverProject(projectPath)
        Assert.NotNull(discovered)
        Assert.Equal([]string{Path.GetFullPath(pack.PackRoot)}, discovered!!.TargetingPacks)

        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, projectDir)
        let project = workspace.GetProject(projectPath)!!
        let diagnostics = project.GetCompilation().GetDiagnostics().ToArray()
        Assert.DoesNotContain(diagnostics, (diagnostic CoreDiagnostic) -> diagnostic.IsError)
    }

    @Fact
    func DiscoverProject_WhitespaceOnlyTargetingPack_IsIgnoredAndUsesHostDiscovery() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, rspPath) = CreateProjectWithRsp(pack, includeTargetingPack: false)
        let projectDir = Path.GetDirectoryName(projectPath)!!
        let lines = List[string]()
        for reference in pack.HostReferencePaths {
            lines.Add("\"/r:" + reference + "\"")
        }
        lines.Add("/targetingpack:\"   \"")
        File.WriteAllLines(rspPath, lines)

        let discovered DiscoveredProject? = ProjectDiscovery.DiscoverProject(projectPath)
        Assert.NotNull(discovered)
        Assert.Empty(discovered!!.TargetingPacks)

        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, projectDir)
        let project = workspace.GetProject(projectPath)!!
        let diagnostics = project.GetCompilation().GetDiagnostics().ToArray()
        Assert.DoesNotContain(diagnostics, (diagnostic CoreDiagnostic) -> diagnostic.IsError)
    }

    @Fact
    func ProjectState_PackOnlyWithoutReferences_PreservesPackPolicy() {
        using let pack = Issue6365TargetingPackFixture()
        // 1) Response file containing only /targetingpack: and no /r: entries.
        let (projectPath, _, rspPath) = CreateProjectWithRsp(pack, includeTargetingPack: false)
        let projectDir = Path.GetDirectoryName(projectPath)!!
        File.WriteAllLines(rspPath, []string{"\"/targetingpack:" + pack.PackRoot + "\""})

        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, projectDir)
        let project = workspace.GetProject(projectPath)!!
        Assert.Empty(project.References)
        Assert.Equal([]string{pack.PackRoot}, project.TargetingPacks)
        AssertNarrowingLost(project.GetCompilation().GetDiagnostics().ToArray())

        // 2) Programmatic ProjectState with TargetingPacks set and no References.
        let programmaticDir = Path.Combine(pack.Root, "pack-only-programmatic")
        Directory.CreateDirectory(programmaticDir)
        let programmatic = ProjectState(Path.Combine(programmaticDir, "Sample.gsproj"))
        programmatic.UpdateFile(Path.Combine(programmaticDir, "Program.gs"), Issue6365TargetingPackFixture.Source)
        programmatic.TargetingPacks = []string{pack.PackRoot}
        AssertNarrowingLost(programmatic.GetCompilation().GetDiagnostics().ToArray())
    }

    @Fact
    func ProjectState_WarmCacheThenPackOnlyRsp_DoesNotInheritStaleCachedReferences() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, rspPath) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let projectDir = Path.GetDirectoryName(projectPath)!!

        // Warm .lscache with the full reference + targeting-pack .rsp.
        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, projectDir)
        let project = workspace.GetProject(projectPath)!!
        Assert.DoesNotContain(project.GetCompilation().GetDiagnostics(), (d CoreDiagnostic) -> d.IsError)

        // Rewrite the existing .rsp to keep only /targetingpack: (removing all /r: lines).
        // ProjectState must NOT bootstrap stale references back out of .lscache.
        File.WriteAllLines(rspPath, []string{"\"/targetingpack:" + pack.PackRoot + "\""})
        File.SetLastWriteTimeUtc(rspPath, DateTime.UtcNow.AddSeconds(2.0))
        AssertNarrowingLost(project.GetCompilation().GetDiagnostics().ToArray())
    }

    @Fact
    func ColdStartCache_ReloadAfterClean_RestoresTargetingPackTrust() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let projectDir = Path.GetDirectoryName(projectPath)!!

        // Warm the project with the .rsp present so .gsproj.lscache is written.
        let initialWorkspace = WorkspaceState()
        WorkspaceInitializer.Initialize(initialWorkspace, projectDir)
        let initialProject = initialWorkspace.GetProject(projectPath)!!
        Assert.DoesNotContain(initialProject.GetCompilation().GetDiagnostics(), (d CoreDiagnostic) -> d.IsError)

        // Simulate `dotnet clean` by removing obj/ (and its .rsp).
        Directory.Delete(Path.Combine(projectDir, "obj"), recursive: true)

        // Reload into a fresh workspace; .lscache must restore both references and targeting packs.
        let reloadedWorkspace = WorkspaceState()
        WorkspaceInitializer.Initialize(reloadedWorkspace, projectDir)
        let reloadedProject = reloadedWorkspace.GetProject(projectPath)!!
        let diagnostics = reloadedProject.GetCompilation().GetDiagnostics().ToArray()
        Assert.DoesNotContain(diagnostics, (diagnostic CoreDiagnostic) -> diagnostic.IsError)

        // Old v2 .lscache descriptors without [targetingPacks] must be rejected cleanly.
        let cachePath = ColdStartCache.DescriptorPath(projectPath, "Sample")
        let v2Text = File.ReadAllText(cachePath).Replace("version=3", "version=2")
        File.WriteAllText(cachePath, v2Text)
        Assert.Null(ColdStartCache.TryBootstrapProject(projectPath, "Sample"))
    }

    @Fact
    func ColdStartCache_CorruptedTargetingPackRow_IsRejected() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let projectDir = Path.GetDirectoryName(projectPath)!!

        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, projectDir)
        let project = workspace.GetProject(projectPath)!!
        Assert.DoesNotContain(project.GetCompilation().GetDiagnostics(), (d CoreDiagnostic) -> d.IsError)

        let cachePath = ColdStartCache.DescriptorPath(projectPath, "Sample")
        let original = File.ReadAllText(cachePath)

        // Corrupt the pack row's `|` separator: bootstrap must fail closed instead of returning 0 packs.
        let corruptedRow = original.Replace(pack.PackRoot + "|", pack.PackRoot + " ")
        Assert.NotEqual(original, corruptedRow)
        File.WriteAllText(cachePath, corruptedRow)
        Assert.Null(ColdStartCache.TryBootstrapProject(projectPath, "Sample"))

        // Remove the [targetingPacks] section entirely: bootstrap must fail closed.
        let sectionStart = original.IndexOf("[targetingPacks]", StringComparison.Ordinal)
        let nextSection = original.IndexOf("[metadataIndex]", StringComparison.Ordinal)
        Assert.True(sectionStart > 0 && nextSection > sectionStart)
        let missingSection = original.Substring(0, sectionStart) + original.Substring(nextSection)
        File.WriteAllText(cachePath, missingSection)
        Assert.Null(ColdStartCache.TryBootstrapProject(projectPath, "Sample"))
    }

    @Fact
    func ColdStartCache_ManifestRemovalThenRestoreAfterClean_RecoversAndPreservesPackPolicy() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let projectDir = Path.GetDirectoryName(projectPath)!!

        let initialWorkspace = WorkspaceState()
        WorkspaceInitializer.Initialize(initialWorkspace, projectDir)
        Assert.DoesNotContain(
            initialWorkspace.GetProject(projectPath)!!.GetCompilation().GetDiagnostics(),
            (d CoreDiagnostic) -> d.IsError
        )

        // Clean obj/ and reload from .lscache.
        Directory.Delete(Path.Combine(projectDir, "obj"), recursive: true)
        let reloadedWorkspace = WorkspaceState()
        WorkspaceInitializer.Initialize(reloadedWorkspace, projectDir)
        let project = reloadedWorkspace.GetProject(projectPath)!!
        Assert.DoesNotContain(project.GetCompilation().GetDiagnostics(), (d CoreDiagnostic) -> d.IsError)

        // Remove manifest and request compilation TWICE: pack policy must stay active (GS0158, never host trust).
        let manifestPath = Path.Combine(pack.PackRoot, "data", "FrameworkList.xml")
        let originalManifest = File.ReadAllText(manifestPath)
        File.Delete(manifestPath)
        let firstMissing = project.GetCompilation()
        AssertNarrowingLost(firstMissing.GetDiagnostics().ToArray())
        let secondMissing = project.GetCompilation()
        AssertNarrowingLost(secondMissing.GetDiagnostics().ToArray())

        // Restore the manifest: ProjectState must notice the change and recover without edits or reload.
        File.WriteAllText(manifestPath, originalManifest)
        let restored = project.GetCompilation()
        Assert.NotSame(secondMissing, restored)
        Assert.DoesNotContain(restored.GetDiagnostics(), (d CoreDiagnostic) -> d.IsError)
    }

    @Fact
    func ColdStartCache_ManifestUpdateAfterClean_PreservesPackPolicy() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let projectDir = Path.GetDirectoryName(projectPath)!!

        let initialWorkspace = WorkspaceState()
        WorkspaceInitializer.Initialize(initialWorkspace, projectDir)
        Assert.DoesNotContain(
            initialWorkspace.GetProject(projectPath)!!.GetCompilation().GetDiagnostics(),
            (d CoreDiagnostic) -> d.IsError
        )

        Directory.Delete(Path.Combine(projectDir, "obj"), recursive: true)
        let reloadedWorkspace = WorkspaceState()
        WorkspaceInitializer.Initialize(reloadedWorkspace, projectDir)
        let project = reloadedWorkspace.GetProject(projectPath)!!
        Assert.DoesNotContain(project.GetCompilation().GetDiagnostics(), (d CoreDiagnostic) -> d.IsError)

        // Same-size, same-timestamp replacement removing System.Private.CoreLib after clean.
        let manifestPath = Path.Combine(pack.PackRoot, "data", "FrameworkList.xml")
        let originalMtime = File.GetLastWriteTimeUtc(manifestPath)
        File.WriteAllText(
            manifestPath,
            File.ReadAllText(manifestPath).Replace("System.Private.CoreLib", "System.Private.XoreLib")
        )
        File.SetLastWriteTimeUtc(manifestPath, originalMtime)

        let updated = project.GetCompilation()
        AssertNarrowingLost(updated.GetDiagnostics().ToArray())
    }

    @Fact
    func ProjectState_SameSizeSameTimestampManifestReplacement_InvalidatesCachedResolver() {
        using let pack = Issue6365TargetingPackFixture()
        let (projectPath, _, _) = CreateProjectWithRsp(pack, includeTargetingPack: true)
        let workspace = WorkspaceState()
        WorkspaceInitializer.Initialize(workspace, Path.GetDirectoryName(projectPath))
        let project = workspace.GetProject(projectPath)!!

        let initial = project.GetCompilation()
        Assert.DoesNotContain(initial.GetDiagnostics(), (diagnostic CoreDiagnostic) -> diagnostic.IsError)

        let manifestPath = Path.Combine(pack.PackRoot, "data", "FrameworkList.xml")
        let originalBytes = File.ReadAllBytes(manifestPath)
        let originalMtime = File.GetLastWriteTimeUtc(manifestPath)
        let originalText = File.ReadAllText(manifestPath)
        let replacedText = originalText.Replace("System.Private.CoreLib", "System.Private.XoreLib")
        Assert.NotEqual(originalText, replacedText)
        File.WriteAllText(manifestPath, replacedText)
        File.SetLastWriteTimeUtc(manifestPath, originalMtime)
        Assert.Equal(originalBytes.Length, File.ReadAllBytes(manifestPath).Length)
        Assert.Equal(originalMtime, File.GetLastWriteTimeUtc(manifestPath))

        let afterReplace = project.GetCompilation()
        Assert.NotSame(initial, afterReplace)
        AssertNarrowingLost(afterReplace.GetDiagnostics().ToArray())
    }

    shared {
        private func CreateProjectWithRsp(pack Issue6365TargetingPackFixture, includeTargetingPack bool)(
            ProjectPath string,
            SourcePath string,
            RspPath string
        ) {
            let projectDir = Path.Combine(pack.Root, "app")
            let rspDir = Path.Combine(projectDir, "obj", "Debug", "net${Environment.Version.Major}.0")
            Directory.CreateDirectory(rspDir)
            let projectPath = Path.Combine(projectDir, "Sample.gsproj")
            let sourcePath = Path.Combine(projectDir, "Program.gs")
            let rspPath = Path.Combine(rspDir, "Sample.rsp")
            File.WriteAllText(projectPath, "<Project Sdk=\"Gsharp.NET.Sdk\" />")
            File.WriteAllText(sourcePath, Issue6365TargetingPackFixture.Source)
            WriteRsp(rspPath, pack, includeTargetingPack)
            return (projectPath, sourcePath, rspPath)
        }

        private func WriteRsp(rspPath string, pack Issue6365TargetingPackFixture, includeTargetingPack bool) {
            let lines = List[string]()
            for reference in pack.ReferencePaths {
                lines.Add("\"/r:" + reference + "\"")
            }
            if includeTargetingPack {
                lines.Add("\"/targetingpack:" + pack.PackRoot + "\"")
            }
            File.WriteAllLines(rspPath, lines)
        }

        private func AssertNarrowingLost(diagnostics IReadOnlyList[CoreDiagnostic]) {
            let errors = diagnostics.Where((diagnostic CoreDiagnostic) -> diagnostic.IsError).ToArray()
            let error = Assert.Single(errors)
            Assert.Equal("GS0158", error.Id)
            Assert.Equal(Issue6365TargetingPackFixture.DereferenceLine - 1, error.Location.StartLine)
        }
    }
}
