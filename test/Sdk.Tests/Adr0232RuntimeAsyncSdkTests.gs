// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Sdk.Tests

import System
import System.Diagnostics
import System.Text.Json
import Task = System.Threading.Tasks.Task
import System.IO
import System.Linq
import System.Xml.Linq
import GSharp.Tests
import Gsharp.NET.Sdk.Tools
import Microsoft.Build.Framework
import Microsoft.Build.Utilities
import Xunit

/// ADR-0232 D1 (#6340): verifies SDK plumbing for GSharpRuntimeAsync and Features=runtime-async=on,
/// property precedence, and _GsharpCreateCoreCompileInputsCache hashing.
class Adr0232RuntimeAsyncSdkTests : IDisposable {
    private let root DirectoryInfo = Directory.CreateDirectory(
        Path.Combine(AppContext.BaseDirectory, "sdk-attribute-tests", Guid.NewGuid().ToString("N"))
    )

    @Fact
    func BuildTask_ForwardsGSharpRuntimeAsyncTrue_AsRuntimeAsyncPlus() {
        let arguments = this.Arguments(runtimeAsync: "true", features: nil)
        Assert.Contains("/runtime-async+", arguments)
    }

    @Fact
    func BuildTask_ForwardsFeaturesRuntimeAsyncOn_AsRuntimeAsyncPlus() {
        let arguments = this.Arguments(runtimeAsync: nil, features: "strict;runtime-async=on,other=1")
        Assert.Contains("/runtime-async+", arguments)
    }

    @Fact
    func BuildTask_GSharpRuntimeAsyncFalse_OverridesFeaturesRuntimeAsyncOn() {
        let arguments = this.Arguments(runtimeAsync: "false", features: "runtime-async=on")
        Assert.DoesNotContain("/runtime-async+", arguments)
    }

    @Fact
    func BuildTask_GSharpRuntimeAsyncTrue_OverridesFeaturesRuntimeAsyncOff() {
        let arguments = this.Arguments(runtimeAsync: "true", features: "runtime-async=off")
        Assert.Contains("/runtime-async+", arguments)
    }

    @Fact
    func BuildTask_OmitsSwitch_WhenUnsetOrDisabled() {
        let unset = this.Arguments(runtimeAsync: nil, features: nil)
        Assert.DoesNotContain(unset, (a string) -> a.Contains("runtime-async", StringComparison.OrdinalIgnoreCase))

        let off = this.Arguments(runtimeAsync: nil, features: "runtime-async=off")
        Assert.DoesNotContain(off, (a string) -> a.Contains("runtime-async", StringComparison.OrdinalIgnoreCase))
    }

    @Fact
    func BuildTask_ForwardsAttributeAnalyzerGates() {
        let task = BuildTask{
            GsharpCompilerFullPath: "missing-gsc.dll",
            OutputPath: ".",
            OutputName: "AnalyzerProbe",
            TempOutputPath: ".",
            TargetFramework: "net11.0",
            BasePath: this.root.FullName,
            OutputType: "Library",
            EnableTrimAnalyzer: "true",
            EnableAotAnalyzer: "true",
            EnableSingleFileAnalyzer: "true",
            Compile: cast[[]ITaskItem]([]TaskItem{TaskItem("Program.gs")}),
            References: cast[[]ITaskItem](Array.Empty[TaskItem]()),
            ResponseFilePath: Path.Combine(this.root.FullName, "analyzers.rsp"),
            SkipCompilerExecution: "true",
            ProvideCommandLineArgs: "true"
        }
        Assert.True(task.Execute())
        let arguments = task.CommandLineArgs.Select((item ITaskItem) -> item.ItemSpec).ToArray()
        Assert.Contains("/trim-analyzer+", arguments)
        Assert.Contains("/aot-analyzer+", arguments)
        Assert.Contains("/single-file-analyzer+", arguments)
    }

    @Theory
    @InlineData("src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets")
    @InlineData("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets")
    func Targets_PassRuntimeAsyncAndFeatures_AndHashBothIntoCoreCompileInputs(relativePath string) {
        let targets = XDocument.Load(Path.Combine(Adr0232RuntimeAsyncSdkTests.RepoRoot(), relativePath))
        let buildTasks = targets.Descendants().Where((e XElement) -> e.Name.LocalName == "BuildTask").ToList()
        Assert.NotEmpty(buildTasks)
        Assert.Contains(
            buildTasks,
            (task XElement) -> string(task.Attribute(XName?("RuntimeAsync")!!)) == "$$(GSharpRuntimeAsync)" &&
                string(task.Attribute(XName?("Features")!!)) == "$$(Features)" &&
                string(task.Attribute(XName?("EnableTrimAnalyzer")!!)) == "$$(EnableTrimAnalyzer)" &&
                string(task.Attribute(XName?("EnableAotAnalyzer")!!)) == "$$(EnableAotAnalyzer)" &&
                string(task.Attribute(XName?("EnableSingleFileAnalyzer")!!)) == "$$(EnableSingleFileAnalyzer)"
        )
        let hashItems = targets
            .Descendants()
            .Where((e XElement) -> e.Name.LocalName == "_GsharpCoreCompileInputsToHash")
            .Select((item XElement) -> string(item.Attribute(XName?("Include")!!)))
            .ToList()
        Assert.Contains("GSharpRuntimeAsync=$$(GSharpRuntimeAsync)", hashItems)
        Assert.Contains("Features=$$(Features)", hashItems)
        Assert.Contains("EnableTrimAnalyzer=$$(EnableTrimAnalyzer)", hashItems)
        Assert.Contains("EnableAotAnalyzer=$$(EnableAotAnalyzer)", hashItems)
        Assert.Contains("EnableSingleFileAnalyzer=$$(EnableSingleFileAnalyzer)", hashItems)
    }

    @Fact
    func Targets_Explain_UnexecutedRoslynAnalyzers_WithOptOut() {
        let targets = XDocument.Load(
            Path.Combine(RepoRoot(), "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets")
        )
        let notice = targets
            .Descendants()
            .Single(
                (e XElement) -> e.Name.LocalName == "Target" &&
                    string(e.Attribute(XName?("Name"))) == "_GsharpReportUnsupportedRoslynAnalyzers"
            )
        Assert.Contains("GsharpSuppressRoslynAnalyzerNotice", string(notice.Attribute(XName?("Condition"))))
        Assert.Contains("Roslyn DiagnosticAnalyzer", string(notice.Descendants().Single().Attribute(XName?("Text"))))
    }

    @Theory
    @InlineData("PublishTrimmed", "true", false, "true", "", "")
    @InlineData("IsTrimmable", "true", false, "true", "", "")
    @InlineData("PublishAot", "true", false, "true", "true", "true")
    @InlineData("IsAotCompatible", "true", false, "true", "true", "true")
    @InlineData("PublishSingleFile", "true", false, "", "", "true")
    @InlineData("PublishTrimmed", "false", false, "", "", "")
    @InlineData("PublishAot", "true", true, "false", "false", "false")
    func Targets_InferAnalyzerGatesAfterProjectProperties(
        property string,
        value string,
        disable bool,
        trim string,
        aot string,
        singleFile string
    ) {
        let properties = XElement(
            XName?("PropertyGroup")!!,
            XElement(XName?("TargetFramework")!!, "net11.0"),
            XElement(XName?(property)!!, value)
        )
        if disable {
            for name in[]string{"EnableTrimAnalyzer", "EnableAotAnalyzer", "EnableSingleFileAnalyzer"} {
                properties.Add(XElement(XName?(name)!!, "false"))
            }
        }
        let sdk = Path.Combine(RepoRoot(), "src", "Sdk", "Gsharp.NET.Sdk", "Sdk")
        let project = Path.Combine(this.root.FullName, "Probe.gsproj")
        XDocument(
            XElement(
                XName?("Project")!!,
                XElement(XName?("Import")!!, XAttribute(XName?("Project")!!, Path.Combine(sdk, "Sdk.props"))),
                properties,
                XElement(XName?("Import")!!, XAttribute(XName?("Project")!!, Path.Combine(sdk, "Sdk.targets")))
            )
        ).Save(project)
        let start = ProcessStartInfo("dotnet"){
            WorkingDirectory = this.root.FullName,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }
        for argument in[]string{
            "msbuild",
            project,
            "-nologo",
            "-nr:false",
            "-getProperty:EnableTrimAnalyzer,EnableAotAnalyzer,EnableSingleFileAnalyzer"
        } {
            start.ArgumentList.Add(argument)
        }
        using let process = Process.Start(start) ??
            throw InvalidOperationException("Cannot evaluate analyzer defaults.")
        let stdout = process.StandardOutput.ReadToEndAsync()
        let stderr = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(60_000) {
            process.Kill(entireProcessTree: true)
            process.WaitForExit()
            throw TimeoutException("Analyzer property evaluation timed out.")
        }
        Task.WaitAll(stdout, stderr)
        Assert.True(process.ExitCode == 0, stdout.Result + stderr.Result)
        using let result = JsonDocument.Parse(stdout.Result)
        let evaluated = result.RootElement.GetProperty("Properties")
        Assert.Equal(trim, evaluated.GetProperty("EnableTrimAnalyzer").GetString())
        Assert.Equal(aot, evaluated.GetProperty("EnableAotAnalyzer").GetString())
        Assert.Equal(singleFile, evaluated.GetProperty("EnableSingleFileAnalyzer").GetString())
    }

    func Dispose() {
        if this.root.Exists {
            this.root.Delete(recursive: true)
        }
    }

    private func Arguments(runtimeAsync string?, features string?) []string? {
        let task = BuildTask{
            GsharpCompilerFullPath: "missing-gsc.dll",
            OutputPath: ".",
            OutputName: "RuntimeAsyncProbe",
            TempOutputPath: ".",
            TargetFramework: "net11.0",
            BasePath: this.root.FullName,
            OutputType: "Library",
            RuntimeAsync: runtimeAsync,
            Features: features,
            Compile: cast[[]ITaskItem]([]TaskItem{TaskItem("Program.gs")}),
            References: cast[[]ITaskItem](Array.Empty[TaskItem]()),
            ResponseFilePath: Path.Combine(this.root.FullName, "probe.rsp"),
            SkipCompilerExecution: "true",
            ProvideCommandLineArgs: "true"
        }
        Assert.True(task.Execute())
        return task.CommandLineArgs.Select((item ITaskItem) -> item.ItemSpec).ToArray()
    }

    shared {
        private func RepoRoot() string {
            var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while directory != nil && !RepositoryRootMarker.IsRoot(directory.FullName) {
                directory = directory.Parent
            }
            Assert.NotNull(directory)
            return directory!!.FullName
        }
    }
}
