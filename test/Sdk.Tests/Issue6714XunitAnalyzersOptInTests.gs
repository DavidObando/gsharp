// <copyright file="Issue6714XunitAnalyzersOptInTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Sdk.Tests

import System
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading.Tasks
import System.Xml.Linq
import Xunit

/// Issue #6714: `GsharpEnableXunitAnalyzers=true` adds the packed G#-native xUnit rule ports to the
/// `GsharpCodeAnalyzer` items; without it, no analyzer is added.
class Issue6714XunitAnalyzersOptInTests : IDisposable {
    private let root DirectoryInfo = Directory.CreateTempSubdirectory("gsharp-6714-")

    @Theory
    @InlineData(nil, false)
    @InlineData("false", false)
    @InlineData("true", true)
    func OptIn_AddsThePackedAnalyzer(value string?, expected bool) {
        let properties = XElement(XName?("PropertyGroup")!!, XElement(XName?("TargetFramework")!!, "net10.0"))
        if value != nil {
            properties.Add(XElement(XName?("GsharpEnableXunitAnalyzers")!!, value))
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
        let start = ProcessStartInfo("dotnet"){
            WorkingDirectory = this.root.FullName,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }
        for argument in[]string{"msbuild", project, "-nologo", "-nr:false", "-getItem:GsharpCodeAnalyzer"} {
            start.ArgumentList.Add(argument)
        }
        using let process = Process.Start(start) ?? throw InvalidOperationException("Cannot evaluate the probe.")
        let stdout = process.StandardOutput.ReadToEndAsync()
        let stderr = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(60_000) {
            process.Kill(entireProcessTree: true)
            process.WaitForExit()
            throw TimeoutException("Analyzer item evaluation timed out.")
        }
        Task.WaitAll(stdout, stderr)
        Assert.True(process.ExitCode == 0, stdout.Result + stderr.Result)
        using let result = JsonDocument.Parse(stdout.Result)
        var analyzers JsonElement = default(JsonElement)
        let found = result.RootElement.GetProperty("Items").TryGetProperty("GsharpCodeAnalyzer", out analyzers)
        if !expected {
            Assert.True(!found || analyzers.GetArrayLength() == 0, stdout.Result)
            return
        }
        Assert.True(found, stdout.Result)
        Assert.Equal(1, analyzers.GetArrayLength())
        let path = analyzers[0].GetProperty("FullPath").GetString()!!
        Assert.EndsWith(
            Path.Combine("tools", "analyzers", "GSharp.Analyzers.Xunit.dll"),
            path.Replace('\\', Path.DirectorySeparatorChar),
            StringComparison.Ordinal
        )
    }

    func Dispose() {
        if this.root.Exists {
            this.root.Delete(recursive: true)
        }
    }
}
