// <copyright file="Issue6714XunitAnalyzerLanguageServerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Analyzers.Xunit
import GSharp.LanguageServer
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6714: the language server reports the G#-native xUnit1001 at the function name when the
/// project's response file loads the analyzer, and honors `@SuppressDiagnostic`.
class Issue6714XunitAnalyzerLanguageServerTests : IDisposable {
    private let directory DirectoryInfo = Directory.CreateTempSubdirectory("gs-ls-6714-")

    @Fact
    func Xunit1001_SurfacesAtTheFunctionName() {
        let sourcePath = Path.Combine(directory.FullName, "main.gs")
        File.WriteAllText(sourcePath, Source)
        let rspPath = Path.Combine(directory.FullName, "App.rsp")
        File.WriteAllLines(
            rspPath,
            []string{
                "/r:${typeof(FactAttribute).Assembly.Location}",
                "/r:${typeof(Xunit.Abstractions.ITest).Assembly.Location}",
                "/gsanalyzer:${typeof(FactMethodMustNotHaveParametersAnalyzer).Assembly.Location}"
            }
        )
        let project = ProjectState(Path.Combine(directory.FullName, "App.gsproj")){ReferenceSourcePath = rspPath}
        project.UpdateFile(sourcePath, Source)
        let reports = DocumentSyncHandler
            .ComputeDiagnostics(Source, skipBinding: false, project, sourcePath)
            .Diagnostics
            .Where((d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "xUnit1001")
            .ToList()
        let report = Assert.Single(reports)
        Assert.Equal(13, report.Range.Start.Line)
        Assert.Equal(9, report.Range.Start.Character)
        Assert.Equal(12, report.Range.End.Character)
    }

    func Dispose() {
        try {
            directory.Delete(recursive: true)
        } catch (IOException) { }
    }

    shared {
        private const Source string = `package App

import Xunit

class Tests {
    @Theory
    func T(p string) { }

    @Fact
    @SuppressDiagnostic("xUnit1001")
    func Suppressed(p string) { }

    @Fact
    func Bad(p string) { }
}
`
    }
}
