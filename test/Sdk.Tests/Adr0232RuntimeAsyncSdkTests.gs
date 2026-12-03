// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Sdk.Tests

import System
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
        Path.Combine(Path.GetTempPath(), "gs-6340-sdk-" + Guid.NewGuid().ToString("N"))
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
                string(task.Attribute(XName?("Features")!!)) == "$$(Features)"
        )
        let hashItems = targets
            .Descendants()
            .Where((e XElement) -> e.Name.LocalName == "_GsharpCoreCompileInputsToHash")
            .Select((item XElement) -> string(item.Attribute(XName?("Include")!!)))
            .ToList()
        Assert.Contains("GSharpRuntimeAsync=$$(GSharpRuntimeAsync)", hashItems)
        Assert.Contains("Features=$$(Features)", hashItems)
    }

    func Dispose() {
        if this.root.Exists {
            this.root.Delete(recursive: true)
        }
    }

    private func Arguments(runtimeAsync string?, features string?)[]string? {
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
