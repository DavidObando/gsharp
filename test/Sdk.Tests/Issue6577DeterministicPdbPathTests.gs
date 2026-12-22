// <copyright file="Issue6577DeterministicPdbPathTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Sdk.Tests

import Gsharp.NET.Sdk.Tools
import Microsoft.Build.Framework
import Microsoft.Build.Utilities
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Security
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Xml.Linq
import Xunit

/// Issue #6577: verifies that clean Release builds across different absolute
/// directories with `ContinuousIntegrationBuild=true` emit byte-identical PE,
/// Portable PDB, and reference assemblies with directory-independent CodeView
/// and PDB document paths, while local builds preserve absolute local paths.
class Issue6577DeterministicPdbPathTests : IDisposable {
    private let root string = Path.Combine(RepoRoot.Path, "out", "6577", Guid.NewGuid().ToString("N"))

    init() {
        Directory.CreateDirectory(this.root)
        File.WriteAllText(Path.Combine(this.root, "Directory.Build.props"), "<Project />")
        File.WriteAllText(Path.Combine(this.root, "Directory.Build.targets"), "<Project />")
        File.WriteAllText(Path.Combine(this.root, "global.json"), "{}")
    }

    func Dispose() {
        if !Directory.Exists(this.root) {
            return
        }
        // Git writes object files read-only, and Directory.Delete does not remove them on Windows.
        for file in Directory.EnumerateFiles(this.root, "*", SearchOption.AllDirectories) {
            File.SetAttributes(file, FileAttributes.Normal)
        }
        Directory.Delete(this.root, recursive: true)
    }

    @Fact
    func CleanReleaseBuilds_AcrossDifferentDirectories_WithContinuousIntegrationBuild_AreByteIdentical() {
        let dirA = Path.Combine(this.root, "dirA", "ReproLib")
        let dirB = Path.Combine(this.root, "dirB-much-longer-checkout-path", "ReproLib")
        let projA = WriteStandaloneProject(dirA, enableSourceControl: false)
        let projB = WriteStandaloneProject(dirB, enableSourceControl: false)

        let resA = RunDotnet(
            dirA,
            "build",
            projA,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(resA.ExitCode == 0, resA.Output)
        let resB = RunDotnet(
            dirB,
            "build",
            projB,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(resB.ExitCode == 0, resB.Output)

        let tfm = TargetFrameworkName()
        let dllA = File.ReadAllBytes(Path.Combine(dirA, "bin", "Release", tfm, "ReproLib.dll"))
        let dllB = File.ReadAllBytes(Path.Combine(dirB, "bin", "Release", tfm, "ReproLib.dll"))
        let pdbA = File.ReadAllBytes(Path.Combine(dirA, "bin", "Release", tfm, "ReproLib.pdb"))
        let pdbB = File.ReadAllBytes(Path.Combine(dirB, "bin", "Release", tfm, "ReproLib.pdb"))
        let refA = File.ReadAllBytes(Path.Combine(dirA, "obj", "Release", tfm, "ref", "ReproLib.dll"))
        let refB = File.ReadAllBytes(Path.Combine(dirB, "obj", "Release", tfm, "ref", "ReproLib.dll"))

        Assert.Equal(Sha256Hex(dllA), Sha256Hex(dllB))
        Assert.Equal(Sha256Hex(pdbA), Sha256Hex(pdbB))
        Assert.Equal(Sha256Hex(refA), Sha256Hex(refB))

        let (codeViewPath, hasReproducible) = ReadPeDebugInfo(dllA)
        Assert.True(hasReproducible, "Expected Reproducible debug directory entry.")
        Assert.Equal("ReproLib.pdb", codeViewPath)
        Assert.False(Path.IsPathRooted(codeViewPath))

        let docs = ReadDocumentNames(pdbA)
        Assert.NotEmpty(docs)
        Assert.Contains(docs, (name string) -> name == "/_src/Lib.gs")
        for doc in docs {
            Assert.StartsWith("/_src/", doc, StringComparison.Ordinal)
            Assert.DoesNotContain("dirA", doc, StringComparison.OrdinalIgnoreCase)
            Assert.DoesNotContain("dirB", doc, StringComparison.OrdinalIgnoreCase)
        }
    }

    @Fact
    func CleanReleaseBuilds_MapsIntermediateDocumentsOutsideCoveredSourceRoot() {
        let dirA = Path.Combine(this.root, "intermediate-a", "ReproLib")
        let dirB = Path.Combine(this.root, "intermediate-b-longer", "ReproLib")
        let intermediateA = Path.Combine(this.root, "external-obj-a") + Path.DirectorySeparatorChar.ToString()
        let intermediateB = Path.Combine(this.root, "external-obj-b-longer") + Path.DirectorySeparatorChar.ToString()
        Directory.CreateDirectory(intermediateA)
        Directory.CreateDirectory(intermediateB)
        let generatedSource = `package ReproLib

class Generated {
    func Value() int32 -> 1
}
`
        File.WriteAllText(Path.Combine(intermediateA, "Generated.gs"), generatedSource)
        File.WriteAllText(Path.Combine(intermediateB, "Generated.gs"), generatedSource)
        let projA = WriteStandaloneProject(
            dirA,
            enableSourceControl: false,
            includeSourceRoot: true,
            includeIntermediateSource: true
        )
        let projB = WriteStandaloneProject(
            dirB,
            enableSourceControl: false,
            includeSourceRoot: true,
            includeIntermediateSource: true
        )

        let resA = RunDotnet(
            dirA,
            "build",
            projA,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true",
            "-p:IntermediateOutputPath=${intermediateA}"
        )
        Assert.True(resA.ExitCode == 0, resA.Output)
        let resB = RunDotnet(
            dirB,
            "build",
            projB,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true",
            "-p:IntermediateOutputPath=${intermediateB}"
        )
        Assert.True(resB.ExitCode == 0, resB.Output)

        let tfm = TargetFrameworkName()
        let dllA = File.ReadAllBytes(Path.Combine(dirA, "bin", "Release", tfm, "ReproLib.dll"))
        let dllB = File.ReadAllBytes(Path.Combine(dirB, "bin", "Release", tfm, "ReproLib.dll"))
        let pdbA = File.ReadAllBytes(Path.Combine(dirA, "bin", "Release", tfm, "ReproLib.pdb"))
        let pdbB = File.ReadAllBytes(Path.Combine(dirB, "bin", "Release", tfm, "ReproLib.pdb"))
        Assert.Equal(Sha256Hex(dllA), Sha256Hex(dllB))
        Assert.Equal(Sha256Hex(pdbA), Sha256Hex(pdbB))

        let docs = ReadDocumentNames(pdbA)
        let libDoc = Assert.Single(docs, (name string) -> name.EndsWith("/Lib.gs", StringComparison.Ordinal))
        Assert.StartsWith("/_", libDoc, StringComparison.Ordinal)
        Assert.Contains("/_obj/Generated.gs", docs)
        for doc in docs {
            Assert.DoesNotContain("intermediate-a", doc, StringComparison.OrdinalIgnoreCase)
            Assert.DoesNotContain("intermediate-b", doc, StringComparison.OrdinalIgnoreCase)
            Assert.DoesNotContain("external-obj", doc, StringComparison.OrdinalIgnoreCase)
        }
    }

    @Fact
    func CleanReleaseBuilds_AcrossDifferentGitClones_WithContinuousIntegrationBuild_AreByteIdenticalWithSourceLink() {
        let originDir = Path.Combine(this.root, "origin-repo")
        let cloneA = Path.Combine(this.root, "git-a")
        let cloneB = Path.Combine(this.root, "git-beta-different-length")
        Directory.CreateDirectory(originDir)
        let _ = WriteStandaloneProject(originDir, enableSourceControl: true, publishRepositoryUrl: true)

        AssertGitSuccess(originDir, "init", "-b", "main")
        AssertGitSuccess(originDir, "config", "user.name", "GSharp Test")
        AssertGitSuccess(originDir, "config", "user.email", "test@example.invalid")
        AssertGitSuccess(originDir, "remote", "add", "origin", "https://github.com/DavidObando/gsharp.git")
        AssertGitSuccess(originDir, "add", ".")
        AssertGitSuccess(originDir, "commit", "-m", "Initial commit")

        AssertGitSuccess(this.root, "clone", "--quiet", originDir, cloneA)
        AssertGitSuccess(cloneA, "remote", "set-url", "origin", "https://github.com/DavidObando/gsharp.git")
        AssertGitSuccess(this.root, "clone", "--quiet", originDir, cloneB)
        AssertGitSuccess(cloneB, "remote", "set-url", "origin", "https://github.com/DavidObando/gsharp.git")

        let projA = Path.Combine(cloneA, "ReproLib.gsproj")
        let projB = Path.Combine(cloneB, "ReproLib.gsproj")
        let resA = RunDotnet(
            cloneA,
            "build",
            projA,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(resA.ExitCode == 0, resA.Output)
        let resB = RunDotnet(
            cloneB,
            "build",
            projB,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(resB.ExitCode == 0, resB.Output)

        let tfm = TargetFrameworkName()
        let dllA = File.ReadAllBytes(Path.Combine(cloneA, "bin", "Release", tfm, "ReproLib.dll"))
        let dllB = File.ReadAllBytes(Path.Combine(cloneB, "bin", "Release", tfm, "ReproLib.dll"))
        let pdbA = File.ReadAllBytes(Path.Combine(cloneA, "bin", "Release", tfm, "ReproLib.pdb"))
        let pdbB = File.ReadAllBytes(Path.Combine(cloneB, "bin", "Release", tfm, "ReproLib.pdb"))

        Assert.Equal(Sha256Hex(dllA), Sha256Hex(dllB))
        Assert.Equal(Sha256Hex(pdbA), Sha256Hex(pdbB))
        Assert.Equal("ReproLib.pdb", ReadPeDebugInfo(dllA).CodeViewPath)

        let docs = ReadDocumentNames(pdbA)
        Assert.NotEmpty(docs)
        let libDoc = Assert.Single(docs, (name string) -> name.EndsWith("/Lib.gs", StringComparison.Ordinal))
        Assert.StartsWith("/_", libDoc, StringComparison.Ordinal)
        Assert.DoesNotContain("git-a", libDoc, StringComparison.OrdinalIgnoreCase)
        Assert.DoesNotContain("git-beta", libDoc, StringComparison.OrdinalIgnoreCase)
        let sourceLinkJson = ReadSourceLinkJson(pdbA)
        Assert.NotNull(sourceLinkJson)
        let mappedPrefix = libDoc.Substring(0, libDoc.Length - "Lib.gs".Length)
        Assert.Contains("\"${mappedPrefix}*\"", sourceLinkJson!!, StringComparison.Ordinal)
        Assert.DoesNotContain("git-a", sourceLinkJson!!, StringComparison.OrdinalIgnoreCase)
        Assert.DoesNotContain("git-beta", sourceLinkJson!!, StringComparison.OrdinalIgnoreCase)
    }

    @Fact
    func LocalBuild_PreservesAbsolutePaths_AndIncrementalBuildInvalidatesWhenContinuousIntegrationBuildChanges() {
        let dir = Path.Combine(this.root, "local-incremental", "ReproLib")
        let proj = WriteStandaloneProject(dir, enableSourceControl: false)
        let tfm = TargetFrameworkName()
        let dllPath = Path.Combine(dir, "bin", "Release", tfm, "ReproLib.dll")
        let pdbPath = Path.Combine(dir, "bin", "Release", tfm, "ReproLib.pdb")

        // 1. Local build (no ContinuousIntegrationBuild, no PathMap) preserves absolute paths.
        let localRes = RunDotnet(dir, "build", proj, "-c", "Release", "-nr:false", "-v:q")
        Assert.True(localRes.ExitCode == 0, localRes.Output)
        let localCodeView = ReadPeDebugInfo(File.ReadAllBytes(dllPath)).CodeViewPath
        Assert.True(Path.IsPathRooted(localCodeView), "Expected rooted local CodeView path, got: $localCodeView")
        let localDocs = ReadDocumentNames(File.ReadAllBytes(pdbPath))
        Assert.Contains(
            localDocs,
            (name string) -> Path.IsPathRooted(name) && name.EndsWith("Lib.gs", StringComparison.Ordinal)
        )

        // 2. Incremental build toggling ContinuousIntegrationBuild=true must invalidate CoreCompile.
        let ciRes = RunDotnet(
            dir,
            "build",
            proj,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(ciRes.ExitCode == 0, ciRes.Output)
        Assert.Equal("ReproLib.pdb", ReadPeDebugInfo(File.ReadAllBytes(dllPath)).CodeViewPath)
        let ciDocs = ReadDocumentNames(File.ReadAllBytes(pdbPath))
        Assert.Contains("/_src/Lib.gs", ciDocs)
    }

    @Theory
    @InlineData("/_custom/,", "/_custom/Lib.gs")
    @InlineData("/_custom,,", "/_custom,/Lib.gs")
    @InlineData("/_custom,,,", "/_custom,/Lib.gs")
    func IntermediateFallback_PreservesPathMapEscapes(mapping string, expected string) {
        let dir = Path.Combine(this.root, "custom-map")
        let project = WriteStandaloneProject(dir, enableSourceControl: false)
        let xml = XDocument.Load(project)
        xml.Root!!.Element("PropertyGroup")!!.SetElementValue("PathMap", dir + "/=" + mapping)
        xml.Save(project)
        let result = RunDotnet(
            dir,
            "build",
            project,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(result.ExitCode == 0, result.Output)
        let pdb = File.ReadAllBytes(Path.Combine(dir, "bin", "Release", TargetFrameworkName(), "ReproLib.pdb"))
        Assert.Contains(expected, ReadDocumentNames(pdb))
    }

    @Fact
    func SharedCompilerWorker_DoesNotBleedDeterministicSourcePathsOrPathMapAcrossRequests() {
        let dirA = Path.Combine(this.root, "worker-ci", "ReproLib")
        let dirB = Path.Combine(this.root, "worker-local", "ReproLib")
        let projA = WriteStandaloneProject(dirA, enableSourceControl: false, useSharedCompilation: true)
        let projB = WriteStandaloneProject(dirB, enableSourceControl: false, useSharedCompilation: true)
        let tfm = TargetFrameworkName()

        // Run both builds inside one MSBuild node (-m:1) so both requests share
        // the same GSharp.CompilerWorker process back-to-back.
        let traversal = Path.Combine(this.root, "worker-traversal.proj")
        File.WriteAllText(traversal, `<Project DefaultTargets="BuildBoth">
  <Target Name="BuildBoth">
    <MSBuild Projects="__PROJA__" Targets="Restore;Build" Properties="Configuration=Release;ContinuousIntegrationBuild=true" BuildInParallel="false" />
    <MSBuild Projects="__PROJB__" Targets="Restore;Build" Properties="Configuration=Release;ContinuousIntegrationBuild=false" BuildInParallel="false" />
  </Target>
</Project>`.Replace("__PROJA__", SecurityElement.Escape(projA)).Replace("__PROJB__", SecurityElement.Escape(projB)))
        let res = RunDotnet(this.root, "msbuild", traversal, "-m:1", "-nr:false", "-v:q")
        Assert.True(res.ExitCode == 0, res.Output)

        Assert.Equal(
            "ReproLib.pdb",
            ReadPeDebugInfo(File.ReadAllBytes(Path.Combine(dirA, "bin", "Release", tfm, "ReproLib.dll"))).CodeViewPath
        )
        let ciDocs = ReadDocumentNames(File.ReadAllBytes(Path.Combine(dirA, "bin", "Release", tfm, "ReproLib.pdb")))
        Assert.Contains("/_src/Lib.gs", ciDocs)

        let localCodeView = ReadPeDebugInfo(
            File.ReadAllBytes(Path.Combine(dirB, "bin", "Release", tfm, "ReproLib.dll"))
        ).CodeViewPath
        Assert.True(Path.IsPathRooted(localCodeView), "Worker bled CI flag into local build: $localCodeView")
        let localDocs = ReadDocumentNames(File.ReadAllBytes(Path.Combine(dirB, "bin", "Release", tfm, "ReproLib.pdb")))
        Assert.Contains(
            localDocs,
            (name string) -> Path.IsPathRooted(name) && name.EndsWith("Lib.gs", StringComparison.Ordinal)
        )
    }

    @Theory
    @InlineData("src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets")
    @InlineData("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets")
    func Targets_ForwardAndHashDeterministicSourcePathProperties(relativePath string) {
        let targets = XDocument.Load(Path.Combine(RepoRoot.Path, relativePath))
        let buildTasks = targets.Descendants().Where((e XElement) -> e.Name.LocalName == "BuildTask").ToList()
        Assert.NotEmpty(buildTasks)
        Assert.Contains(
            buildTasks,
            (task XElement) -> string(
                task.Attribute(XName?("ContinuousIntegrationBuild")!!)
            ) == "$$(ContinuousIntegrationBuild)" &&
                string(task.Attribute(XName?("DeterministicSourcePaths")!!)) == "$$(DeterministicSourcePaths)" &&
                string(task.Attribute(XName?("PathMap")!!)) == "$$(PathMap)"
        )
        let hashItems = targets
            .Descendants()
            .Where((e XElement) -> e.Name.LocalName == "_GsharpCoreCompileInputsToHash")
            .Select((item XElement) -> string(item.Attribute(XName?("Include")!!)))
            .ToList()
        Assert.Contains("ContinuousIntegrationBuild=$$(ContinuousIntegrationBuild)", hashItems)
        Assert.Contains("DeterministicSourcePaths=$$(DeterministicSourcePaths)", hashItems)
        Assert.Contains("PathMap=$$(PathMap)", hashItems)
    }

    @Theory
    @InlineData("/", "/")
    @InlineData("", "/")
    @InlineData("/", "")
    @InlineData("/", "/sub/../")
    func DuplicateSourceRoots_AreMergedDuringProjectBuild(first string, second string) {
        let dir = Path.Combine(this.root, "duplicate-root", "ReproLib")
        let project = WriteStandaloneProject(dir, enableSourceControl: false)
        let source = File.ReadAllText(project).Replace("</Project>", `<ItemGroup>
    <SourceRoot Include="$(MSBuildProjectDirectory)__FIRST__"><RevisionId>first</RevisionId></SourceRoot>
    <SourceRoot Include="$(MSBuildProjectDirectory)__SECOND__"><RevisionId>second</RevisionId><RepositoryUrl>example</RepositoryUrl></SourceRoot>
  </ItemGroup>
  <Target Name="CheckRootMetadata" AfterTargets="InitializeSourceRootMappedPaths">
    <Message Importance="high" Text="RootMetadata=@(SourceRoot->'%(RevisionId)|%(RepositoryUrl)', ';')" />
  </Target></Project>`.Replace("__FIRST__", first).Replace("__SECOND__", second))
        File.WriteAllText(project, source)
        let result = RunDotnet(
            dir,
            "build",
            project,
            "-c",
            "Release",
            "-nr:false",
            "-v:m",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.Contains("first|example", result.Output)
        let pdb = File.ReadAllBytes(Path.Combine(dir, "bin", "Release", TargetFrameworkName(), "ReproLib.pdb"))
        let docs = ReadDocumentNames(pdb)
        Assert.Contains(
            docs,
            (name string) -> name.StartsWith("/_", StringComparison.Ordinal) &&
                name.EndsWith("/Lib.gs", StringComparison.Ordinal)
        )
    }

    @Theory
    @InlineData(",", "/_user/")
    @InlineData(",", "/_user,,/")
    func LeadingEmptyPathMap_ComposesWithSourceRoots(prefix string, destination string) {
        let dir = Path.Combine(this.root, "map,with=escapes", "ReproLib")
        let project = WriteStandaloneProject(dir, enableSourceControl: false)
        let otherRoot = Path.Combine(this.root, "other-root")
        Directory.CreateDirectory(otherRoot)
        File.WriteAllText(
            project,
            File
                .ReadAllText(project)
                .Replace(
                    "</Project>",
                    `<ItemGroup><SourceRoot Include="__ROOT__/" /></ItemGroup></Project>`.Replace(
                        "__ROOT__",
                        SecurityElement.Escape(otherRoot)
                    )
                )
        )
        let escapedDir = dir.Replace(",", ",,").Replace("=", "==")
        let xml = XDocument.Load(project)
        xml.Root!!.Element("PropertyGroup")!!.SetElementValue("PathMap", prefix + escapedDir + "/=" + destination)
        xml.Save(project)
        let result = RunDotnet(
            dir,
            "build",
            project,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(result.ExitCode == 0, result.Output)
        let pdb = File.ReadAllBytes(Path.Combine(dir, "bin", "Release", TargetFrameworkName(), "ReproLib.pdb"))
        Assert.Contains(destination.Replace(",,", ",") + "Lib.gs", ReadDocumentNames(pdb))

        xml.Root!!.Element("PropertyGroup")!!.SetElementValue(
            "PathMap",
            ",,unrelated=/unused/," + escapedDir + "/=" + destination
        )
        xml.Save(project)
        let escapedResult = RunDotnet(
            dir,
            "build",
            project,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.True(escapedResult.ExitCode == 0, escapedResult.Output)
        Assert.Contains(
            destination.Replace(",,", ",") + "Lib.gs",
            ReadDocumentNames(
                File.ReadAllBytes(Path.Combine(dir, "bin", "Release", TargetFrameworkName(), "ReproLib.pdb"))
            )
        )

        xml.Root!!.Element("PropertyGroup")!!.SetElementValue("PathMap", ",=/invalid/")
        xml.Save(project)
        let invalidResult = RunDotnet(
            dir,
            "build",
            project,
            "-c",
            "Release",
            "-nr:false",
            "-v:q",
            "-p:ContinuousIntegrationBuild=true"
        )
        Assert.NotEqual(0, invalidResult.ExitCode)
        Assert.Contains("/pathmap", invalidResult.Output)
    }

    @Fact
    func MapGsharpSourceRootsTask_AssignsDeterministicAndLocalMappedPaths() {
        let top1 = TaskItem("/repo/main")
        let top1Dup = TaskItem("/repo/main/")
        top1Dup.SetMetadata("RevisionId", "abc123")
        let top2 = TaskItem("/repo/other")
        let nested = TaskItem("/repo/main/sub")
        nested.SetMetadata("NestedRoot", "sub")
        nested.SetMetadata("ContainingRoot", "/repo/main")

        let detTask = MapGsharpSourceRootsTask{
            SourceRoots: cast[[]ITaskItem]([]TaskItem{top1, top1Dup, top2, nested}),
            Deterministic: true
        }
        Assert.True(detTask.Execute())
        Assert.Equal(3, detTask.MappedSourceRoots.Length)
        Assert.Equal("/_/", detTask.MappedSourceRoots[0].GetMetadata("MappedPath"))
        Assert.Equal("abc123", detTask.MappedSourceRoots[0].GetMetadata("RevisionId"))
        Assert.Equal("/_1/", detTask.MappedSourceRoots[1].GetMetadata("MappedPath"))
        Assert.Equal("/_/sub/", detTask.MappedSourceRoots[2].GetMetadata("MappedPath"))

        let intermediateTask = MapGsharpSourceRootsTask{
            SourceRoots: cast[[]ITaskItem]([]TaskItem{TaskItem("/repo/main")}),
            Deterministic: true,
            ProjectDirectory: "/repo/main/project",
            IntermediateDirectory: "../../obj"
        }
        Assert.True(intermediateTask.Execute())
        Assert.True(intermediateTask.ProjectDirectoryCovered)
        Assert.False(intermediateTask.IntermediateDirectoryCovered)

        let localTask = MapGsharpSourceRootsTask{
            SourceRoots: cast[[]ITaskItem]([]TaskItem{TaskItem("/repo/main")}),
            Deterministic: false
        }
        Assert.True(localTask.Execute())
        let localMapped = Assert.Single(localTask.MappedSourceRoots)
        Assert.Equal(
            Path.GetFullPath("/repo/main") + Path.DirectorySeparatorChar.ToString(),
            localMapped.GetMetadata("MappedPath")
        )
    }

    private func WriteStandaloneProject(
        directory string,
        enableSourceControl bool,
        publishRepositoryUrl bool = false,
        useSharedCompilation bool = false,
        includeSourceRoot bool = false,
        includeIntermediateSource bool = false
    ) string {
        Directory.CreateDirectory(directory)
        let targetFramework = TargetFrameworkName()
        let targets = SecurityElement.Escape(
            Path.Combine(RepoRoot.SdkSourceDir, "build", "Gsharp.NET.Current.Sdk.targets")
        )
        let tool = SecurityElement.Escape(typeof(BuildTask).Assembly.Location)
        let compiler = SecurityElement.Escape(typeof(GSharp.Compiler.Program).Assembly.Location)
        let projPath = Path.Combine(directory, "ReproLib.gsproj")
        File.WriteAllText(projPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>__TFM__</TargetFramework>
    <Language>Gsharp</Language>
    <LanguageTargets>__TARGETS__</LanguageTargets>
    <GsharpToolFullPath>__TOOL__</GsharpToolFullPath>
    <GsharpCompilerFullPath>__COMPILER__</GsharpCompilerFullPath>
    <GSharpUseSharedCompilation>__SHARED__</GSharpUseSharedCompilation>
    <GsharpRunSourceGenerators>false</GsharpRunSourceGenerators>
    <ProduceReferenceAssembly>true</ProduceReferenceAssembly>
    <DebugType>portable</DebugType>
    <Deterministic>true</Deterministic>
    <GenerateDocumentationFile>false</GenerateDocumentationFile>
    <GenerateAssemblyInfo>true</GenerateAssemblyInfo>
    <GenerateTargetFrameworkAttribute>false</GenerateTargetFrameworkAttribute>
    <IncludeSourceRevisionInInformationalVersion>false</IncludeSourceRevisionInInformationalVersion>
    <EnableSourceControlManagerQueries>__SCM__</EnableSourceControlManagerQueries>
    <PublishRepositoryUrl>__PUBURL__</PublishRepositoryUrl>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <NuGetAudit>false</NuGetAudit>
  </PropertyGroup>
  <ItemGroup><Compile Include="Lib.gs" /></ItemGroup>
  <ItemGroup Condition="'__SOURCE_ROOT__' == 'true'"><SourceRoot Include="$(MSBuildProjectDirectory)" /></ItemGroup>
  <ItemGroup Condition="'__INTERMEDIATE_SOURCE__' == 'true'"><Compile Include="$(IntermediateOutputPath)Generated.gs" /></ItemGroup>
</Project>`.Replace(
                    "__TFM__",
                    targetFramework
                ).Replace(
                    "__TARGETS__",
                    targets
                ).Replace(
                    "__TOOL__",
                    tool
                ).Replace(
                    "__COMPILER__",
                    compiler
                ).Replace(
                    "__SHARED__",
                    if useSharedCompilation {
                        "true"
                    } else {
                        "false"
                    }
                ).Replace(
                    "__SCM__",
                    if enableSourceControl {
                        "true"
                    } else {
                        "false"
                    }
                ).Replace(
                    "__PUBURL__",
                    if publishRepositoryUrl {
                        "true"
                    } else {
                        "false"
                    }
                ).Replace(
                    "__SOURCE_ROOT__",
                    if includeSourceRoot {
                        "true"
                    } else {
                        "false"
                    }
                ).Replace(
                    "__INTERMEDIATE_SOURCE__",
                    if includeIntermediateSource {
                        "true"
                    } else {
                        "false"
                    }
                ))
        File.WriteAllText(Path.Combine(directory, "Lib.gs"), `package ReproLib
import System
import System.Runtime.CompilerServices

protocol Marker { }
class Probe {
    shared {
        func Path(@CallerFilePath file string? = nil) string -> file ?? "missing"
    }
}
open class Parent {
    var File string
    init(@CallerFilePath file string? = nil) { File = file ?? "missing" }
}
class LocationAttribute : Attribute {
    init(@CallerFilePath file string? = nil) { }
}
@Location()
class Calculator : Parent {
    var Field string = Probe.Path()
    prop Value string { get { return Probe.Path() } }
    init() : base() { }
    func Read() string {
        let local = func() string { return Probe.Path() }
        let lambda () -> string = () -> Probe.Path()
        return local() + lambda() + Probe.Path()
    }
}
`)
        return projPath
    }

    private func RunDotnet(workingDirectory string, arguments ...string)(ExitCode int32, Output string) -> RunProcess(
        "dotnet",
        workingDirectory,
        arguments
    )

    private func AssertGitSuccess(workingDirectory string, arguments ...string) {
        let result = RunProcess("git", workingDirectory, arguments)
        Assert.True(result.ExitCode == 0, "git ${string.Join(" ", arguments)} failed:\n${result.Output}")
    }

    private func RunProcess(fileName string, workingDirectory string, arguments []string)(
        ExitCode int32,
        Output string
    ) {
        let start = ProcessStartInfo(fileName){
            WorkingDirectory = workingDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        }
        start.Environment["MSBUILDDISABLENODEREUSE"] = "1"
        for argument in arguments {
            start.ArgumentList.Add(argument)
        }
        using let process = Process.Start(start)!!
        let stdoutTask = process.StandardOutput.ReadToEndAsync()
        let stderrTask = process.StandardError.ReadToEndAsync()
        process.WaitForExit()
        return (process.ExitCode, stdoutTask.Result + stderrTask.Result)
    }

    shared {
        private let SourceLinkKind Guid = Guid("CC110556-A091-4D38-9FEC-25AB9A351A6A")

        private func TargetFrameworkName() string -> "net${Environment.Version.Major}.0"

        private func Sha256Hex(bytes []uint8) string -> Convert.ToHexString(SHA256.HashData(bytes))

        private func ReadPeDebugInfo(peBytes []uint8)(CodeViewPath string, HasReproducible bool) {
            using let reader = PEReader(MemoryStream(peBytes))
            let entries = reader.ReadDebugDirectory()
            let cv = entries.Single((e DebugDirectoryEntry) -> e.Type == DebugDirectoryEntryType.CodeView)
            let hasRepro = entries.Any((e DebugDirectoryEntry) -> e.Type == DebugDirectoryEntryType.Reproducible)
            return (reader.ReadCodeViewDebugDirectoryData(cv).Path, hasRepro)
        }

        private func ReadDocumentNames(pdbBytes []uint8) []string {
            using let provider = MetadataReaderProvider.FromPortablePdbStream(MemoryStream(pdbBytes))
            let reader = provider.GetMetadataReader()
            let names = List[string]()
            for handle in reader.Documents {
                names.Add(reader.GetString(reader.GetDocument(handle).Name))
            }
            return names.ToArray()
        }

        private func ReadSourceLinkJson(pdbBytes []uint8) string? {
            using let provider = MetadataReaderProvider.FromPortablePdbStream(MemoryStream(pdbBytes))
            let reader = provider.GetMetadataReader()
            for handle in reader.CustomDebugInformation {
                let cdi = reader.GetCustomDebugInformation(handle)
                if reader.GetGuid(cdi.Kind) == SourceLinkKind {
                    return Encoding.UTF8.GetString(reader.GetBlobBytes(cdi.Value))
                }
            }
            return nil
        }
    }
}
