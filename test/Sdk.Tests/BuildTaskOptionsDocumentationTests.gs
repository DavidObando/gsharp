// <copyright file="BuildTaskOptionsDocumentationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Sdk.Tests

import GSharp.Compiler
import GSharp.Tests
import Gsharp.NET.Sdk.Tools
import Microsoft.Build.Framework
import Microsoft.Build.Utilities
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6529: every switch that `BuildTask` passes to gsc is an entry of the gsc option table, and each
/// property in the "Debug and symbol properties" table of `tooling/sdk-projects.md` gives the switch
/// that the table names.
class BuildTaskOptionsDocumentationTests : IDisposable {
    private let root DirectoryInfo = Directory.CreateTempSubdirectory("gsharp-sdk-options-")

    @Fact
    func EverySwitchThatBuildTaskEmits_IsAGscEntry() {
        let switches = Arguments(AllForwardedProperties()).Where(
            (argument string) -> argument.StartsWith("/", StringComparison.Ordinal)
        )
        Assert.NotEmpty(switches)
        for argument in switches {
            Assert.True(
                CompilerOptions.Table.Resolve(SwitchName(argument)) != nil,
                "BuildTask passes $argument, which gsc does not accept."
            )
        }
    }

    @Fact
    func EveryDocumentedProperty_GivesItsDocumentedSwitch() {
        let rows = DocumentationOptionTable.Rows("tooling/sdk-projects.md", "## Debug and symbol properties")
        var checkedRows = 0
        for cells in rows {
            let documentedSwitches = DocumentationOptionTable
                .CodeSpans(cells[1])
                .Where((form string) -> form.StartsWith("/", StringComparison.Ordinal))
                .Select(SwitchName)
                .ToArray()
            for property in DocumentationOptionTable.CodeSpans(cells[0]).Where(IsTaskProperty) {
                let emitted = Arguments(Set(BaseTask(), property, "true")).Select(SwitchName).ToHashSet()
                for name in documentedSwitches {
                    Assert.True(
                        emitted.Contains(name),
                        "$property is documented as /$name, but BuildTask does not pass it."
                    )
                }
                checkedRows += 1
            }
        }
        Assert.True(checkedRows >= 8, "Only $checkedRows documented properties were checked.")
    }

    func Dispose() {
        this.root.Delete(recursive: true)
    }

    /// The switch name of an argument such as `/warnaserror+:GS0001`, with its `+` or `-` suffix.
    private func SwitchName(argument string) string {
        let body = argument.Trim('"').TrimStart('/')
        let end = body.IndexOfAny([]char{':', '='})
        return (
            if end < 0 {
                body
            } else {
                body.Substring(0, end)
            }
        ).ToLowerInvariant()
    }

    private func IsTaskProperty(name string) bool -> typeof(BuildTask).GetProperty(name)?.PropertyType == typeof(string)

    private func Set(task BuildTask, property string, value string) BuildTask {
        typeof(BuildTask).GetProperty(property)!!.SetValue(task, value)
        return task
    }

    /// A task with every string property that `BuildTask` forwards to gsc set to a value it forwards.
    private func AllForwardedProperties() BuildTask {
        let task = BaseTask()
        for property in[]string{
            "DebugType",
            "PdbFile",
            "SourceLink",
            "EmbedAllSources",
            "Deterministic",
            "Version",
            "RefAssembly",
            "DocumentationFile",
            "NoWarn",
            "DefineConstants",
            "WarningsAsErrors",
            "TreatWarningsAsErrors",
            "WarningsNotAsErrors",
            "SdkToolsDirectory",
            "RuntimeAsync"
        } {
            Set(task, property, "true")
        }
        return task
    }

    private func BaseTask() BuildTask -> BuildTask{
        GsharpCompilerFullPath: "missing-gsc.dll",
        OutputPath: ".",
        OutputName: "OptionsProbe",
        TempOutputPath: ".",
        TargetFramework: "net11.0",
        BasePath: this.root.FullName,
        OutputType: "Exe",
        Optimization: "true",
        Compile: cast[[]ITaskItem]([]TaskItem{TaskItem("Program.gs")}),
        References: cast[[]ITaskItem]([]TaskItem{TaskItem("System.Runtime.dll")}),
        ResponseFilePath: Path.Combine(this.root.FullName, "probe.rsp"),
        SkipCompilerExecution: "true",
        ProvideCommandLineArgs: "true"
    }

    private func Arguments(task BuildTask)[]string {
        Assert.True(task.Execute())
        return task.CommandLineArgs.Select[ITaskItem, string]((item ITaskItem) -> item.ItemSpec).ToArray()
    }
}
