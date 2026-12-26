// <copyright file="Issue6715NetAnalyzersOptInTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Sdk.Tests

import Gsharp.NET.Sdk.Tools
import System
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading.Tasks
import System.Xml.Linq
import Xunit

/// Issue #6715: `GsharpEnableNetAnalyzers=true` adds the packed G#-native .NET analyzer (CA) rule ports to the
/// `GsharpCodeAnalyzer` items; without it, no analyzer is added.
class Issue6715NetAnalyzersOptInTests : IDisposable {
    private let root DirectoryInfo = Directory.CreateTempSubdirectory("gsharp-6715-")

    @Theory
    @InlineData(nil, false)
    @InlineData("false", false)
    @InlineData("true", true)
    func OptIn_AddsThePackedAnalyzer(value string?, expected bool) {
        let properties = XElement(XName?("PropertyGroup")!!, XElement(XName?("TargetFramework")!!, "net10.0"))
        if value != nil {
            properties.Add(XElement(XName?("GsharpEnableNetAnalyzers")!!, value))
        }
        let sdk = Path.Combine(RepoRoot.Path, "src", "Sdk", "Gsharp.NET.Sdk", "Sdk")
        let project = Path.Combine(this.root.FullName, "Probe.gsproj")
        XDocument(
            XElement(
                XName?("Project")!!,
                XElement(XName?("Import")!!, XAttribute(XName?("Project")!!, Path.Combine(sdk, "Sdk.props"))),
                properties,
                XElement(XName?("Import")!!, XAttribute(XName?("Project")!!, Path.Combine(sdk, "Sdk.targets")))
            )
        ).Save(project)
        let output = MSBuild(project, "-getItem:GsharpCodeAnalyzer")
        using let result = JsonDocument.Parse(output)
        var analyzers JsonElement = default(JsonElement)
        let found = result.RootElement.GetProperty("Items").TryGetProperty("GsharpCodeAnalyzer", out analyzers)
        if !expected {
            Assert.True(!found || analyzers.GetArrayLength() == 0, output)
            return
        }
        Assert.True(found, output)
        Assert.Equal(1, analyzers.GetArrayLength())
        let path = analyzers[0].GetProperty("FullPath").GetString()!!
        Assert.EndsWith(
            Path.Combine("tools", "analyzers", "GSharp.Analyzers.NetAnalyzers.dll"),
            path.Replace('\\', Path.DirectorySeparatorChar),
            StringComparison.Ordinal
        )
    }

    /// Toggling the opt-in must change the CoreCompile input hash: removing the analyzer only drops
    /// a CoreCompile input, which would otherwise leave the previous (analyzed) build up to date.
    @Fact
    func Toggle_ChangesTheCoreCompileInputsHash() {
        let sdk = Path.Combine(RepoRoot.Path, "src", "Sdk", "Gsharp.NET.Sdk", "Sdk")
        let project = Path.Combine(this.root.FullName, "Probe.gsproj")
        File.WriteAllText(
            project,
            "<Project><Import Project=\"${Path.Combine(sdk, "Sdk.props")}\" />" +
                "<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>" +
                "<Import Project=\"${Path.Combine(sdk, "Sdk.targets")}\" /></Project>"
        )
        let cache = Path.Combine(this.root.FullName, "obj", "Debug", "net10.0", "Probe.CoreCompileInputs.cache")
        let hash = (value string) -> {
            MSBuild(
                project,
                "-t:_GsharpCreateCoreCompileInputsCache",
                "-p:GsharpEnableNetAnalyzers=$value",
                "-p:GsharpToolFullPath=${typeof(BuildTask).Assembly.Location}"
            )
            return File.ReadAllText(cache)
        }
        let off = hash("false")
        let on = hash("true")
        Assert.NotEqual(off, on)
        Assert.Equal(on, hash("true"))
        Assert.Equal(off, hash("false"))
    }

    private func MSBuild(project string, arguments ...string) string {
        let start = ProcessStartInfo("dotnet"){
            WorkingDirectory = this.root.FullName,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }
        for argument in[]string{"msbuild", project, "-nologo", "-nr:false"} {
            start.ArgumentList.Add(argument)
        }
        for argument in arguments {
            start.ArgumentList.Add(argument)
        }
        using let process = Process.Start(start) ?? throw InvalidOperationException("Cannot evaluate the probe.")
        let stdout = process.StandardOutput.ReadToEndAsync()
        let stderr = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(120_000) {
            process.Kill(entireProcessTree: true)
            process.WaitForExit()
            throw TimeoutException("The MSBuild probe timed out.")
        }
        Task.WaitAll(stdout, stderr)
        Assert.True(process.ExitCode == 0, stdout.Result + stderr.Result)
        return stdout.Result
    }

    func Dispose() {
        if this.root.Exists {
            this.root.Delete(recursive: true)
        }
    }
}
