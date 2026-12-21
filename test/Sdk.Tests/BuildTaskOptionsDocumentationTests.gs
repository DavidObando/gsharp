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
        let switches = Arguments(AllForwardedProperties()).Where(IsSwitchArgument).ToArray()
        Assert.NotEmpty(switches)
        let names = switches.Select(SwitchName).ToHashSet()
        for expected in[]string{
            "out",
            "pdb",
            "deterministic-source-paths+",
            "pathmap",
            "workers",
            "worker-memory-mib",
            "targetingpack",
            "gsanalyzer",
            "resource",
            "gsdiag"
        } {
            Assert.Contains(expected, names)
        }
        Assert.Contains(switches, (argument string) -> argument.StartsWith("\"", StringComparison.Ordinal))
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
                let sample = if property == "Features" {
                    "runtime-async=on"
                } else {
                    "true"
                }
                let emitted = Arguments(Set(BaseTask(), property, sample)).Select(SwitchName).ToHashSet()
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

    private func IsSwitchArgument(argument string) bool {
        let unquoted = argument.Trim('"')
        return unquoted.StartsWith("/", StringComparison.Ordinal) || unquoted.StartsWith("-", StringComparison.Ordinal)
    }

    /// The switch name of an argument such as `/warnaserror+:GS0001` or `--workers:1`, with its `+` or `-` suffix.
    private func SwitchName(argument string) string {
        let unquoted = argument.Trim('"')
        let body = if unquoted.StartsWith("--", StringComparison.Ordinal) {
            unquoted.Substring(2)
        } else if unquoted.StartsWith("/", StringComparison.Ordinal) || unquoted.StartsWith(
            "-",
            StringComparison.Ordinal
        ) {
            unquoted.Substring(1)
        } else {
            unquoted
        }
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

    /// A task with every property, item group, and `.editorconfig` entry that `BuildTask` forwards to gsc populated.
    private func AllForwardedProperties() BuildTask {
        File.WriteAllText(
            Path.Combine(this.root.FullName, ".editorconfig"),
            "root = true\n\n[*.gs]\ndotnet_diagnostic.GS0001.severity = warning\n"
        )
        let task = BaseTask()
        for property in[]string{
            "DebugType",
            "PdbFile",
            "SourceLink",
            "EmbedAllSources",
            "Deterministic",
            "ContinuousIntegrationBuild",
            "DeterministicSourcePaths",
            "PathMap",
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
        task.PdbFile = "out dir/probe.pdb"
        task.TargetingPacks = cast[[]ITaskItem]([]TaskItem{TaskItem("packs/net11.0")})
        task.GsAnalyzers = cast[[]ITaskItem]([]TaskItem{TaskItem("analyzers/GSharp.Analyzers.dll")})
        task.Resources = cast[[]ITaskItem]([]TaskItem{TaskItem("strings.resources")})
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

    private func Arguments(task BuildTask) []string {
        Assert.True(task.Execute())
        return task.CommandLineArgs.Select[ITaskItem, string]((item ITaskItem) -> item.ItemSpec).ToArray()
    }
}
