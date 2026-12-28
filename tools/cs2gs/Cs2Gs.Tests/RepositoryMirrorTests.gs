// <copyright file="RepositoryMirrorTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading.Tasks
import System.Xml.Linq
import Cs2Gs.Pipeline
import Xunit

/// Tests repository discovery and exact file mirroring.
class RepositoryMirrorTests {
    @Fact
    async func LinkedSourceWithDifferentNullableContexts_ReportsTheCompileItem() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let lib = Path.Combine(source, "Lib")
        let app = Path.Combine(source, "App")
        let artifacts = Path.Combine(scratch.Path, "artifacts")
        Directory.CreateDirectory(lib)
        Directory.CreateDirectory(app)
        GsharpTestProjectRunner.WriteIsolationBoundary(source)
        Assert.Equal(0, (await ProcessRunner.RunAsync("git", []string{"init", "--quiet"}, source)).ExitCode)
        File.WriteAllText(Path.Combine(lib, "Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup>
</Project>`)
        File.WriteAllText(Path.Combine(app, "App.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><Nullable>disable</Nullable></PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../Lib/Lib.csproj" />
    <Compile Include="../Lib/Shared.cs" Link="Shared.cs" />
  </ItemGroup>
</Project>`)
        File.WriteAllText(Path.Combine(app, "Program.cs"), `
using System;
using System.Threading.Tasks;
using Lib;
Console.WriteLine(await Task.FromResult(43).Checked());
`)
        File.WriteAllText(Path.Combine(lib, "Shared.cs"), `
using System;
using System.Threading.Tasks;
namespace Lib;
internal static class Shared {
    public static async Task<T> Checked<T>(this Task<T> task) {
        if (task == null) throw new ArgumentNullException(nameof(task));
        return await task;
    }
}`)
        let compiler = GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)
        Assert.NotNull(compiler)
        let result = await ProcessRunner.RunAsync(
            "dotnet",
            []string{
                typeof(Cs2Gs.Cli.Program).Assembly.Location,
                "migrate",
                "--corpus",
                source,
                "--out",
                Path.Combine(scratch.Path, "destination"),
                "--artifacts",
                artifacts,
                "--sdk-version",
                SdkPin.ReadGlobalJsonPin(IlVerifyRunner().RepoRoot)!!,
                "--sdk-pin",
                "global-json",
                "--config",
                "Release",
                "--gsc",
                compiler!!,
                "--translate-only"
            },
            source,
            TimeSpan.FromMinutes(2)
        )
        Assert.False(result.TimedOut, result.Output)
        Assert.NotEqual(0, result.ExitCode)
        let reports = Directory.GetFiles(artifacts, "translate-*.json", SearchOption.AllDirectories)
        Assert.True(reports.Length == 1, result.Output)
        using let json = JsonDocument.Parse(File.ReadAllText(reports[0]))
        let root = json.RootElement
        Assert.Equal("translation-unsupported", root.GetProperty("category").GetString())
        let diagnostic = root.GetProperty("diagnostic")
        Assert.Equal("CS2GS-LINKED-SOURCE", diagnostic.GetProperty("id").GetString())
        let message = diagnostic.GetProperty("message").GetString()
        Assert.Contains("Lib.csproj' (Nullable=Enable)", message)
        Assert.Contains("App.csproj' (Nullable=Disable)", message)
        let location = root.GetProperty("sourceLocation")
        // The reported path can go through a resolved symlink (macOS: /var is /private/var).
        Assert.EndsWith(Path.Combine("source", "App", "App.csproj"), location.GetProperty("csFile").GetString()!!)
        Assert.Equal(5, location.GetProperty("csLine").GetInt32())
        Assert.Equal(6, location.GetProperty("csColumn").GetInt32())
        Assert.DoesNotContain("pipeline-crash", result.Output)
    }

    @Fact
    async func Migrate_ExcludedSiblingKeepsIncludedProjectAndSource() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let shared = Path.Combine(source, "shared")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(shared)
        GsharpTestProjectRunner.WriteIsolationBoundary(source)
        let initialized = await ProcessRunner.RunAsync("git", []string{"init", "--quiet"}, source)
        Assert.Equal(0, initialized.ExitCode)
        for name in[]string{"Included", "Excluded"} {
            File.WriteAllText(
                Path.Combine(shared, name + ".csproj"),
                "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework>" +
                    "<EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>" +
                    "<ItemGroup><Compile Include=\"" +
                    name +
                    ".cs\" /></ItemGroup></Project>"
            )
            File.WriteAllText(Path.Combine(shared, name + ".cs"), "public class " + name + " {}")
        }
        File.WriteAllBytes(Path.Combine(shared, "asset.bin"), []byte{0, 255, 13, 10})
        Directory.CreateDirectory(Path.Combine(source, "build", "__pycache__"))
        File.WriteAllBytes(
            Path.Combine(source, "build", "__pycache__", "check-selfmig-stage-floor.cpython-314.pyc"),
            []byte{66, 13, 13, 10}
        )
        File.WriteAllBytes(Path.Combine(source, "build", "stray.pyc"), []byte{66, 13, 13, 10})
        // Use the loaded driver, not the C# source tree selected by CS2GS_TEST_SOURCE_ROOT.
        let cli = typeof(Cs2Gs.Cli.Program).Assembly.Location
        let compiler string? = GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)
        Assert.NotNull(compiler)
        let result = await ProcessRunner.RunAsync(
            "dotnet",
            []string{
                cli,
                "migrate",
                "--corpus",
                source,
                "--out",
                destination,
                "--artifacts",
                Path.Combine(scratch.Path, "artifacts"),
                "--sdk-pin",
                "global-json",
                "--config",
                "Release",
                "--gsc",
                compiler!!,
                "--translate-only",
                "--exclude",
                "shared/Excluded.csproj"
            },
            source,
            TimeSpan.FromMinutes(2)
        )
        Assert.False(result.TimedOut, result.Output)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.Equal(
            Encoding.UTF8.GetBytes("open class Included { }\n"),
            File.ReadAllBytes(Path.Combine(destination, "shared", "Included.gs"))
        )
        let project = "\uFEFF<?xml version=\"1.0\" encoding=\"utf-8\"?><Project Sdk=\"Gsharp.NET.Sdk\">" +
            "<PropertyGroup><TargetFramework>net10.0</TargetFramework>" +
            "<EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>" +
            "<ItemGroup><Compile Include=\"Included.gs\" /></ItemGroup></Project>"
        Assert.Equal(
            Encoding.UTF8.GetBytes(project),
            File.ReadAllBytes(Path.Combine(destination, "shared", "Included.gsproj"))
        )
        Assert.Equal([]byte{0, 255, 13, 10}, File.ReadAllBytes(Path.Combine(destination, "shared", "asset.bin")))
        Assert.False(File.Exists(Path.Combine(destination, "shared", "Excluded.gsproj")))
        Assert.False(File.Exists(Path.Combine(destination, "shared", "Excluded.csproj")))
        Assert.False(File.Exists(Path.Combine(destination, "shared", "Excluded.gs")))
        Assert.False(File.Exists(Path.Combine(destination, "shared", "Excluded.cs")))
        Assert.False(Directory.Exists(Path.Combine(destination, "build", "__pycache__")))
        Assert.False(File.Exists(Path.Combine(destination, "build", "stray.pyc")))
    }

    @Theory
    @InlineData("..cache", true)
    @InlineData("../cache", false)
    func ExcludedScope_CoversOnlyProjectsInsideTheRepository(directory string, expected bool) {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let excluded = Path.GetFullPath(Path.Combine(source, directory, "Excluded.csproj"))
        Directory.CreateDirectory(Path.GetDirectoryName(excluded)!!)
        File.WriteAllText(excluded, "<Project />")
        let scope_ = RepositoryExcludedScope.Compute(source, []string{excluded})
        Assert.Equal(expected, scope_.IsExcluded(RepositoryPaths.PathOf("$directory/A.cs")))
    }

    @Fact
    func ValidateCompleted_ExcludedSiblingKeepsIncludedProjectRequiredAndRejectsUnownedProjects() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        let excluded = Path.Combine(source, "shared", "Excluded.csproj")
        Directory.CreateDirectory(Path.GetDirectoryName(excluded)!!)
        Directory.CreateDirectory(Path.Combine(destination, "shared"))
        File.WriteAllText(excluded, "<Project />")
        File.WriteAllText(Path.Combine(destination, "Product.slnx"), "<Solution />")
        let files = RepositoryPathTexts.Of("Product.slnx", "shared/Excluded.csproj", "shared/Included.csproj")
        let scope_ = RepositoryExcludedScope.Compute(source, []string{excluded})
        let missing = Assert.Throws[InvalidOperationException](
            () -> RepositoryMirror.ValidateCompleted(source, destination, files, excludedScope: scope_)
        )
        Assert.Contains("expected file 'shared/Included.gsproj'", missing.Message, StringComparison.Ordinal)
        File.WriteAllText(Path.Combine(destination, "shared", "Included.gsproj"), "<Project />")
        RepositoryMirror.ValidateCompleted(source, destination, files, excludedScope: scope_)
        File.WriteAllText(Path.Combine(destination, "shared", "Unowned.gsproj"), "<Project />")
        let unexpected = Assert.Throws[InvalidOperationException](
            () -> RepositoryMirror.ValidateCompleted(source, destination, files, excludedScope: scope_)
        )
        Assert.Equal("Repository migration produced unexpected file 'shared/Unowned.gsproj'.", unexpected.Message)
    }

    @Fact
    func Prepare_CopiesAssetsAndExcludesBuildOutputs() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(Path.Combine(source, "src", "App"))
        Directory.CreateDirectory(Path.Combine(source, "src", "App", "bin"))
        Directory.CreateDirectory(Path.Combine(source, "tests", "App.Tests", "TestResults"))
        File.WriteAllText(Path.Combine(source, "README.md"), "unchanged")
        File.WriteAllText(Path.Combine(source, "src", "App", "Program.cs"), "class Program {}")
        File.WriteAllText(Path.Combine(source, "src", "App", "App.csproj"), "<Project />")
        File.WriteAllText(Path.Combine(source, "src", "App", "asset.json"), "{}")
        File.WriteAllText(Path.Combine(source, "src", "App", "bin", "App.dll"), "ignored")
        File.WriteAllText(Path.Combine(source, "tests", "App.Tests", "TestResults", "result.trx"), "ignored")
        RepositoryMirror.Prepare(source, destination)
        Assert.Equal("unchanged", File.ReadAllText(Path.Combine(destination, "README.md")))
        Assert.Equal("{}", File.ReadAllText(Path.Combine(destination, "src", "App", "asset.json")))
        Assert.False(File.Exists(Path.Combine(destination, "src", "App", "Program.cs")))
        Assert.False(File.Exists(Path.Combine(destination, "src", "App", "App.csproj")))
        Assert.False(Directory.Exists(Path.Combine(destination, "src", "App", "bin")))
        Assert.False(Directory.Exists(Path.Combine(destination, "tests", "App.Tests", "TestResults")))
    }

    @Fact
    func Prepare_CollidingExtensionMappingsFailBeforeDestinationCreation() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(source)
        File.WriteAllText(Path.Combine(source, "Program.cs"), "class Program {}")
        File.WriteAllText(Path.Combine(source, "Program.gs"), "func main() {}")
        let exception = Assert.Throws[InvalidOperationException](
            func() object? {
                return RepositoryMirror.Prepare(source, destination)
            }
        )
        Assert.Contains("collision", exception.Message, StringComparison.OrdinalIgnoreCase)
        Assert.False(Directory.Exists(destination))
    }

    @Fact
    func Prepare_UpgradesNerdbankGitVersioningInSharedProps() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(source)
        File.WriteAllText(Path.Combine(source, "Directory.Packages.props"), `<Project>
  <ItemGroup>
    <PackageVersion Include="Nerdbank.GitVersioning" Version="3.7.115" />
  </ItemGroup>
</Project>`)
        RepositoryMirror.Prepare(source, destination)
        let copied = File.ReadAllText(Path.Combine(destination, "Directory.Packages.props"))
        Assert.Contains("Version=\"3.11.13-beta\"", copied)
        Assert.DoesNotContain("3.7.115", copied)
    }

    @Fact
    func Prepare_RetargetsGsharpPropsProjectHandlesInMigrationSet() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        let props = Path.Combine(source, "build", "gsharp.props")
        Directory.CreateDirectory(Path.GetDirectoryName(props)!!)
        File.WriteAllText(props, `<Project>
  <PropertyGroup>
    <GsharpRepoRoot>$(MSBuildThisFileDirectory)..</GsharpRepoRoot>
  </PropertyGroup>
  <ItemGroup>
    <GsharpCore Include="$(GsharpRepoRoot)\src\Core\Core.csproj" />
    <GsharpCompiler Include="$(GsharpRepoRoot)\src\Compiler\Compiler.csproj" />
    <GsharpFormatting Include="$(GsharpRepoRoot)\src\Formatting\Formatting.csproj" />
    <GsharpFormatterCli Include="$(GsharpRepoRoot)\src\Formatting\FormatterCli.csproj" />
    <GsharpRepl Include="$(GsharpRepoRoot)\src\Repl\Repl.csproj" />
    <GsharpLanguageServer Include="$(GsharpRepoRoot)\src\LanguageServer\LanguageServer.csproj" />
    <GsharpAll Include="@(GsharpCore)" />
  </ItemGroup>
</Project>`)
        let generated = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
        for project in[]string{"Core", "Compiler", "Repl", "LanguageServer"} {
            generated[Path.Combine(source, "src", project, project + ".csproj")] = Path.Combine(
                destination,
                "src",
                project,
                project + ".gsproj"
            )
        }
        RepositoryMirror.Prepare(source, destination, generated)
        let mirrored = XDocument.Load(Path.Combine(destination, "build", "gsharp.props"))
        Assert.Equal(
            []string{
                "$$(GsharpRepoRoot)/src/Core/Core.gsproj",
                "$$(GsharpRepoRoot)/src/Compiler/Compiler.gsproj",
                "$$(GsharpRepoRoot)/src/Repl/Repl.gsproj",
                "$$(GsharpRepoRoot)/src/LanguageServer/LanguageServer.gsproj"
            },
            []string{"GsharpCore", "GsharpCompiler", "GsharpRepl", "GsharpLanguageServer"}
                .Select((name string) -> mirrored.Descendants(name).Single().Attribute(XName?("Include")!!)?.Value)
                .ToArray()
        )
        Assert.Equal(
            "$$(GsharpRepoRoot)\\src\\Formatting\\Formatting.csproj",
            mirrored.Descendants("GsharpFormatting").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "$$(GsharpRepoRoot)\\src\\Formatting\\FormatterCli.csproj",
            mirrored.Descendants("GsharpFormatterCli").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal("@(GsharpCore)", mirrored.Descendants("GsharpAll").Single().Attribute(XName?("Include")!!)?.Value)
    }

    @Theory
    @InlineData(".props")
    @InlineData(".targets")
    func Prepare_RetargetsOnlyMigratedProjectItemPaths(extension string) {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        let buildDirectory = Path.Combine(source, "build")
        let sharedBuildFile = Path.Combine(buildDirectory, "shared" + extension)
        let sourceProject = Path.Combine(source, "src", "Core", "Core.csproj")
        let generatedProject = Path.Combine(destination, "src", "Core", "Core.gsproj")
        Directory.CreateDirectory(buildDirectory)
        File.WriteAllText(sharedBuildFile, `<Project>
  <PropertyGroup>
    <RepoRoot>$(MSBuildThisFileDirectory)..</RepoRoot>
  </PropertyGroup>
  <ItemGroup>
    <LiteralProject Include="../src/Core/Core.csproj" />
    <PropertyProject Include="$(RepoRoot)\src\Core\Core.csproj" />
    <UnknownPropertyProject Include="$(ExternalRoot)\src\Core\Core.csproj" />
    <ImportingProjectPath Include="$(MSBuildProjectDirectory)\..\src\Core\Core.csproj" />
    <ComputedProject Include="$(RepoRoot)\src\$(ProjectName)\Core.csproj" />
    <ExternalProject Include="../external/External.csproj" />
    <Compile Include="../src/Core/Core.cs" />
  </ItemGroup>
  <Target Name="Report">
    <Message Text="src/Core/Core.csproj" />
  </Target>
</Project>`)
        RepositoryMirror.Prepare(
            source,
            destination,
            Dictionary[string, string](StringComparer.OrdinalIgnoreCase){[sourceProject] = generatedProject}
        )
        let mirrored = XDocument.Load(Path.Combine(destination, "build", "shared" + extension))
        Assert.Equal(
            "../src/Core/Core.gsproj",
            mirrored.Descendants("LiteralProject").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "$$(RepoRoot)/src/Core/Core.gsproj",
            mirrored.Descendants("PropertyProject").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "$$(ExternalRoot)\\src\\Core\\Core.csproj",
            mirrored.Descendants("UnknownPropertyProject").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "$$(MSBuildProjectDirectory)\\..\\src\\Core\\Core.csproj",
            mirrored.Descendants("ImportingProjectPath").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "$$(RepoRoot)\\src\\$$(ProjectName)\\Core.csproj",
            mirrored.Descendants("ComputedProject").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "../external/External.csproj",
            mirrored.Descendants("ExternalProject").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "../src/Core/Core.cs",
            mirrored.Descendants("Compile").Single().Attribute(XName?("Include")!!)?.Value
        )
        Assert.Equal(
            "src/Core/Core.csproj",
            mirrored.Descendants("Message").Single().Attribute(XName?("Text")!!)?.Value
        )
    }

    @Fact
    func ValidateCompleted_RejectsUnexpectedOutput() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(source)
        Directory.CreateDirectory(destination)
        File.WriteAllText(Path.Combine(source, "Product.slnx"), "<Solution />")
        File.WriteAllText(Path.Combine(destination, "Product.slnx"), "<Solution />")
        File.WriteAllText(Path.Combine(destination, "Unexpected.gs"), "func unexpected() {}")
        let exception = Assert.Throws[InvalidOperationException](
            () -> RepositoryMirror.ValidateCompleted(source, destination, RepositoryPathTexts.Of("Product.slnx"))
        )
        Assert.Contains("unexpected file 'Unexpected.gs'", exception.Message, StringComparison.Ordinal)
    }

    @Fact
    func ValidateCompleted_AcceptsTranslatedLinkedOutputExcludedByAnotherProject() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        let sharedSource = Path.Combine(source, "test", "Shared", "GoldenFile.cs")
        let excludedProject = Path.Combine(source, "test", "Core.Tests", "Core.Tests.csproj")
        Directory.CreateDirectory(Path.GetDirectoryName(sharedSource)!!)
        Directory.CreateDirectory(Path.GetDirectoryName(excludedProject)!!)
        Directory.CreateDirectory(Path.Combine(destination, "test", "Shared"))
        File.WriteAllText(Path.Combine(source, "Product.slnx"), "<Solution />")
        File.WriteAllText(sharedSource, "internal static class GoldenFile {}")
        File.WriteAllText(excludedProject, `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <Compile Include="..\Shared\GoldenFile.cs" Link="GoldenFile.cs" />
  </ItemGroup>
</Project>`)
        File.WriteAllText(Path.Combine(destination, "Product.slnx"), "<Solution />")
        File.WriteAllText(Path.Combine(destination, "test", "Shared", "GoldenFile.gs"), "internal class GoldenFile {}")
        let scope_ = RepositoryExcludedScope.Compute(source, []string{excludedProject})
        RepositoryMirror.ValidateCompleted(
            source,
            destination,
            RepositoryPathTexts.Of("Product.slnx", "test/Core.Tests/Core.Tests.csproj", "test/Shared/GoldenFile.cs"),
            additionalFiles: RepositoryPathTexts.Of(
                "out/obj/Core/Debug/net10.0/ProducerDeclaration.Native_Other.gs",
                "src/Core/obj/Debug/net10.0/ProducerDeclaration.Native_Other.gs"
            ),
            excludedScope: scope_,
            translatedSourceFiles: []string{sharedSource, Path.Combine(source, "out", "obj", "Core", "Generated.cs")}
        )
        let missingSplit = Assert.Throws[InvalidOperationException](
            () -> RepositoryMirror.ValidateCompleted(
                source,
                destination,
                RepositoryPathTexts.Of(
                    "Product.slnx",
                    "test/Core.Tests/Core.Tests.csproj",
                    "test/Shared/GoldenFile.cs"
                ),
                additionalFiles: RepositoryPathTexts.Of("test/Shared/GoldenFile.Other.gs"),
                excludedScope: scope_,
                translatedSourceFiles: []string{sharedSource}
            )
        )
        Assert.Contains(
            "expected file 'test/Shared/GoldenFile.Other.gs'",
            missingSplit.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ValidateCompleted_IgnoresPycacheAndPythonBytecodeFiles() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(source)
        Directory.CreateDirectory(Path.Combine(destination, "build", "__pycache__"))
        File.WriteAllText(Path.Combine(source, "Product.slnx"), "<Solution />")
        File.WriteAllText(Path.Combine(destination, "Product.slnx"), "<Solution />")
        File.WriteAllBytes(
            Path.Combine(destination, "build", "__pycache__", "check-selfmig-stage-floor.cpython-314.pyc"),
            []byte{66, 13, 13, 10}
        )
        File.WriteAllBytes(Path.Combine(destination, "build", "stray.pyc"), []byte{66, 13, 13, 10})
        File.WriteAllBytes(Path.Combine(destination, "build", "stray.pyo"), []byte{66, 13, 13, 10})
        RepositoryMirror.ValidateCompleted(source, destination, RepositoryPathTexts.Of("Product.slnx"))
        File.WriteAllText(Path.Combine(destination, "build", "Unexpected.py"), "print(1)")
        let exception = Assert.Throws[InvalidOperationException](
            () -> RepositoryMirror.ValidateCompleted(source, destination, RepositoryPathTexts.Of("Product.slnx"))
        )
        Assert.Contains("unexpected file 'build/Unexpected.py'", exception.Message, StringComparison.Ordinal)
    }

    @Fact
    func Prepare_ExcludesPycacheAndPythonBytecodeFiles() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        Directory.CreateDirectory(Path.Combine(source, "build", "__pycache__"))
        File.WriteAllText(Path.Combine(source, "README.md"), "unchanged")
        File.WriteAllText(Path.Combine(source, "build", "check-selfmig-stage-floor.py"), "STAGE_ORDER = ()\n")
        File.WriteAllBytes(
            Path.Combine(source, "build", "__pycache__", "check-selfmig-stage-floor.cpython-314.pyc"),
            []byte{66, 13, 13, 10}
        )
        File.WriteAllBytes(Path.Combine(source, "build", "stray.pyc"), []byte{66, 13, 13, 10})
        let files = RepositoryMirror.Prepare(source, destination)
        Assert.Equal([]string{"README.md", "build/check-selfmig-stage-floor.py"}, RepositoryPathTexts.Values(files))
        Assert.True(File.Exists(Path.Combine(destination, "build", "check-selfmig-stage-floor.py")))
        Assert.False(Directory.Exists(Path.Combine(destination, "build", "__pycache__")))
        Assert.False(File.Exists(Path.Combine(destination, "build", "stray.pyc")))
    }

    @Fact
    func RepositoryDiscovery_IncludesTestsAndUsesRelativeProjectPaths() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let app = Path.Combine(source, "src", "App", "App.csproj")
        let tests = Path.Combine(source, "tests", "App.Tests", "App.Tests.csproj")
        Directory.CreateDirectory(Path.GetDirectoryName(app)!!)
        Directory.CreateDirectory(Path.GetDirectoryName(tests)!!)
        File.WriteAllText(app, "<Project><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>")
        File.WriteAllText(tests, "<Project />")
        let projects = RepositoryDiscovery.Discover(source).ToArray()
        Assert.Equal(
            []string{"src/App/App.csproj", "tests/App.Tests/App.Tests.csproj"},
            projects.Select((project CorpusApp) -> project.Id).ToArray()
        )
        Assert.Equal(TargetKind.Exe, projects[0].TargetKind)
        Assert.Equal(TargetKind.Library, projects[1].TargetKind)
    }

    @Fact
    func RepositoryDiscovery_InGitRepository_ReturnsPlatformProjectPaths() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let app = Path.Combine(scratch.Path, "src", "App", "App.csproj")
        Directory.CreateDirectory(Path.GetDirectoryName(app)!!)
        File.WriteAllText(app, "<Project />")
        let initialized = ProcessRunner.Run("git", []string{"init", "--quiet"}, scratch.Path, TimeSpan.FromSeconds(30))
        Assert.Equal(0, initialized.ExitCode)
        let project = RepositoryDiscovery.Discover(scratch.Path).Single()
        Assert.Equal("src/App/App.csproj", project.Id)
        Assert.Equal(app, project.ProjectPath)
        Assert.Equal("src/App/App.csproj", project.RelativeProjectPath!!.Value)
    }

    @Fact
    func Enumerate_WithoutGit_SeparatesPathsBySlash() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let program = Path.Combine(scratch.Path, "src", "App", "Program.cs")
        Directory.CreateDirectory(Path.GetDirectoryName(program)!!)
        File.WriteAllText(program, "class Program {}")
        Assert.Equal(
            []string{"src/App/Program.cs"},
            RepositoryPathTexts.Values(RepositoryFileInventory.Enumerate(scratch.Path))
        )
    }

    @Fact
    func RebindMirroredSdkFiles_ExcludedProjectKeepsItsSdkPin() {
        using let scratch = RepositoryMirrorTests.ScratchDirectory()
        let source = Path.Combine(scratch.Path, "source")
        let destination = Path.Combine(scratch.Path, "destination")
        let excluded = Path.Combine(source, "src", "Extensions", "Extensions.csproj")
        let mirrored = Path.Combine(destination, "src", "Extensions", "Extensions.gsproj")
        Directory.CreateDirectory(Path.GetDirectoryName(excluded)!!)
        Directory.CreateDirectory(Path.GetDirectoryName(mirrored)!!)
        File.WriteAllText(excluded, "<Project />")
        File.WriteAllText(mirrored, `<Project Sdk="Gsharp.NET.Sdk/0.1.0" />`)
        let scope_ = RepositoryExcludedScope.Compute(source, []string{excluded})
        RepositoryMirror.RebindMirroredSdkFiles(destination, "Gsharp.NET.Sdk/0.2.0", scope_)
        Assert.Equal("Gsharp.NET.Sdk/0.1.0", XDocument.Load(mirrored).Root!!.Attribute(XName?("Sdk")!!)!!.Value)
    }

    private class ScratchDirectory : IDisposable {
        init() {
            this.Path = Path.Combine(Path.GetTempPath(), "repository-mirror-tests", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(this.Path)
        }

        prop Path string {
            get;
        }

        func Dispose() {
            Directory.Delete(this.Path, recursive: true)
        }
    }
}
