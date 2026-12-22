// <copyright file="Issue6365TargetingPackForwardingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Sdk.Tests

import Gsharp.NET.Sdk.Tools
import Microsoft.Build.Framework
import Microsoft.Build.Utilities
import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Security
import System.Xml.Linq
import Xunit
import Xunit.Abstractions

/// Issue #6365 and ADR-0208: the SDK gives gsc the Microsoft.NETCore.App targeting pack that MSBuild
/// resolved, as `/targetingpack:<dir>`. gsc takes framework effect trust from that pack.
class Issue6365TargetingPackForwardingTests : IDisposable {
    private let directory string = Path.Combine(RepoRoot.Path, "out", "6365", Guid.NewGuid().ToString("N"))
    private let log ITestOutputHelper

    init(log ITestOutputHelper) {
        this.log = log
        Directory.CreateDirectory(directory)
        File.WriteAllText(Path.Combine(directory, "Directory.Build.props"), "<Project />")
        File.WriteAllText(Path.Combine(directory, "Directory.Build.targets"), "<Project />")
        File.WriteAllText(Path.Combine(directory, "global.json"), "{}")
    }

    func Dispose() -> Directory.Delete(directory, recursive: true)

    @Fact
    func BuildTask_ForwardsTargetingPacksSortedAndDistinct() {
        let task = BuildTask{
            GsharpCompilerFullPath: "missing-gsc.dll",
            OutputPath: ".",
            OutputName: "TargetingPackForwarding",
            TempOutputPath: ".",
            TargetFramework: "net10.0",
            BasePath: ".",
            OutputType: "Library",
            Compile: cast[[]ITaskItem]([]TaskItem{TaskItem("Program.gs")}),
            References: cast[[]ITaskItem](Array.Empty[TaskItem]()),
            TargetingPacks: cast[[]ITaskItem]([]TaskItem{TaskItem("pack-b"), TaskItem("pack-a"), TaskItem("pack-b")}),
            ResponseFilePath: Path.Combine(directory, "forwarding.rsp"),
            SkipCompilerExecution: "true",
            ProvideCommandLineArgs: "true"
        }
        Assert.True(task.Execute())
        let packs = task
            .CommandLineArgs
            .Select((item ITaskItem) -> item.ItemSpec!!)
            .Where((argument string) -> argument.StartsWith("/targetingpack:", StringComparison.Ordinal))
            .ToArray()
        Assert.Equal([]string{"/targetingpack:pack-a", "/targetingpack:pack-b"}, packs)
    }

    @Fact
    func Build_ForwardsTheResolvedNetCoreTargetingPack() {
        let targetFramework = "net${Environment.Version.Major}.0"
        let project = Path.Combine(directory, "Consumer")
        Directory.CreateDirectory(project)
        let targets = SecurityElement.Escape(
            Path.Combine(RepoRoot.SdkSourceDir, "build", "Gsharp.NET.Current.Sdk.targets")
        )
        let tool = SecurityElement.Escape(typeof(BuildTask).Assembly.Location)
        let compiler = SecurityElement.Escape(typeof(GSharp.Compiler.Program).Assembly.Location)
        File.WriteAllText(Path.Combine(project, "Consumer.gsproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>__TFM__</TargetFramework>
    <LanguageTargets>__TARGETS__</LanguageTargets>
    <GsharpToolFullPath>__TOOL__</GsharpToolFullPath>
    <GsharpCompilerFullPath>__COMPILER__</GsharpCompilerFullPath>
    <GSharpUseSharedCompilation>false</GSharpUseSharedCompilation>
    <GsharpRunSourceGenerators>false</GsharpRunSourceGenerators>
    <GenerateAssemblyInfo>false</GenerateAssemblyInfo>
    <GenerateTargetFrameworkAttribute>false</GenerateTargetFrameworkAttribute>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <NuGetAudit>false</NuGetAudit>
  </PropertyGroup>
  <ItemGroup><Compile Include="Consumer.gs" /></ItemGroup>
</Project>`.Replace(
                    "__TFM__",
                    targetFramework
                ).Replace("__TARGETS__", targets).Replace("__TOOL__", tool).Replace("__COMPILER__", compiler))
        File.WriteAllText(Path.Combine(project, "Consumer.gs"), "package Consumer\n\nclass Consumer { }\n")
        let result = Run("build", Path.Combine(project, "Consumer.gsproj"), "-c", "Release", "-nr:false", "-v:q")
        Assert.True(result.ExitCode == 0, result.Output)
        let responsePath = Path.Combine(project, "obj", "Release", targetFramework, "Consumer.rsp")
        let response = File
            .ReadAllLines(responsePath)
            .SelectMany((line string) -> GSharp.Compiler.Program.TokenizeResponseFileLine(line))
            .ToArray()
        let packs = response
            .Where((argument string) -> argument.StartsWith("/targetingpack:", StringComparison.Ordinal))
            .Select((argument string) -> argument.Substring("/targetingpack:".Length))
            .ToArray()
        let pack = Assert.Single(packs)
        let manifest = XDocument.Load(Path.Combine(pack, "data", "FrameworkList.xml"))
        Assert.Equal("Microsoft.NETCore.App", manifest.Root?.Attribute("FrameworkName")?.Value)
        let runtimeReference = Assert.Single(
            response,
            (argument string) -> argument.StartsWith("/r:", StringComparison.Ordinal) && Path.GetFileName(argument) ==
            "System.Runtime.dll"
        )
        Assert.StartsWith(
            Path.GetFullPath(pack),
            Path.GetFullPath(runtimeReference.Substring(3)),
            StringComparison.Ordinal
        )
    }

    @Fact
    func CoreCompileTarget_PassesOnlyTheNetCoreTargetingPack() {
        let targets = File.ReadAllText(Path.Combine(RepoRoot.SdkSourceDir, "build", "Gsharp.NET.Core.Sdk.targets"))
        Assert.Contains("TargetingPacks=\"@(_GsharpTargetingPack)\"", targets, StringComparison.Ordinal)
        Assert.Contains(
            "'%(ResolvedTargetingPack.Identity)' == 'Microsoft.NETCore.App'",
            targets,
            StringComparison.Ordinal
        )
    }

    @Fact
    func CoreCompileTarget_TracksTheTargetingPacksAsIncrementalInputs() {
        // The packs and their manifests change diagnostics, so a change to either must rerun CoreCompile.
        let targets = File.ReadAllText(Path.Combine(RepoRoot.SdkSourceDir, "build", "Gsharp.NET.Core.Sdk.targets"))
        Assert.Contains(
            "<_GsharpCoreCompileInputsToHash Include=\"@(_GsharpTargetingPack->'TargetingPack=%(FullPath)')\" />",
            targets,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "<_GsharpTargetingPackManifest Include=\"@(_GsharpTargetingPack->'%(FullPath)/data/FrameworkList.xml')\" />",
            targets,
            StringComparison.Ordinal
        )
        let coreCompile = targets.Substring(targets.IndexOf("<Target Name=\"CoreCompile\"", StringComparison.Ordinal))
        let inputs = coreCompile.Substring(0, coreCompile.IndexOf("Outputs=", StringComparison.Ordinal))
        Assert.Contains("@(_GsharpTargetingPackManifest);", inputs, StringComparison.Ordinal)
        let cacheTarget = targets.IndexOf(
            "<Target Name=\"_GsharpCreateCoreCompileInputsCache\"",
            StringComparison.Ordinal
        )
        let coreCompileTarget = targets.IndexOf("<Target Name=\"CoreCompile\"", StringComparison.Ordinal)
        let packItems = targets.IndexOf("<_GsharpTargetingPack Include=", StringComparison.Ordinal)
        Assert.True(cacheTarget >= 0 && coreCompileTarget > cacheTarget)
        Assert.True(
            packItems > cacheTarget && packItems < coreCompileTarget,
            "The pack items must exist before the CoreCompile up-to-date check."
        )
    }

    private func Run(arguments ...string)(ExitCode int32, Output string) {
        let start = ProcessStartInfo("dotnet"){
            WorkingDirectory = directory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        }
        for argument in arguments {
            start.ArgumentList.Add(argument)
        }
        log.WriteLine("argv: dotnet " + string.Join(" ", arguments))
        using let process = Process.Start(start) ?? throw InvalidOperationException("Cannot start the SDK fixture.")
        let stdout = process.StandardOutput.ReadToEndAsync()
        let stderr = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(120000) {
            process.Kill(entireProcessTree: true)
            process.WaitForExit()
            throw TimeoutException("The SDK fixture did not finish.")
        }
        System.Threading.Tasks.Task.WaitAll(stdout, stderr)
        log.WriteLine("exit: " + process.ExitCode.ToString())
        log.WriteLine("stdout:\n" + stdout.Result)
        log.WriteLine("stderr:\n" + stderr.Result)
        return (process.ExitCode, stdout.Result + stderr.Result)
    }
}
