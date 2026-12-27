// <copyright file="Issue6714XunitAnalyzerLanguageServerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Analyzers.Xunit
import GSharp.LanguageServer
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6714: the language server reports the G#-native xUnit1001 at the function name when the
/// project's response file loads the analyzer, and honors `@SuppressDiagnostic`.
class Issue6714XunitAnalyzerLanguageServerTests : IDisposable {
    private let directory DirectoryInfo = Directory.CreateTempSubdirectory("gs-ls-6714-")

    @Fact
    func Xunit1001_SurfacesAtTheFunctionName() {
        let report = Assert.Single(Xunit1001Reports(nil))
        Assert.Equal(13, report.Range.Start.Line)
        Assert.Equal(9, report.Range.Start.Character)
        Assert.Equal(12, report.Range.End.Character)
        Assert.Equal(GSharp.LanguageServer.Protocol.DiagnosticSeverity.Error, report.Severity)
    }

    // #6800 review: the editor applies the build's severity switches (editorconfig is lowered to
    // /gsdiag: in the rsp) to the native xUnit rule, the same way gsc does.
    @Fact
    func Xunit1001_UsesTheProjectSeverity() {
        let demoted = Assert.Single(Xunit1001Reports("/gsdiag:xUnit1001=warning"))
        Assert.Equal(GSharp.LanguageServer.Protocol.DiagnosticSeverity.Warning, demoted.Severity)
        Assert.Empty(Xunit1001Reports("/gsdiag:xUnit1001=none"))
    }

    private func Xunit1001Reports(severityLine string?) List[GSharp.LanguageServer.Protocol.Diagnostic] {
        let sourcePath = Path.Combine(directory.FullName, "main.gs")
        File.WriteAllText(sourcePath, Source)
        let rspPath = Path.Combine(directory.FullName, "App.rsp")
        let lines = List[string]{
            "/r:${typeof(FactAttribute).Assembly.Location}",
            "/r:${typeof(Xunit.Abstractions.ITest).Assembly.Location}",
            "/gsanalyzer:${typeof(FactMethodMustNotHaveParametersAnalyzer).Assembly.Location}"
        }
        if severityLine != nil {
            lines.Add(severityLine)
        }
        File.WriteAllLines(rspPath, lines)
        let project = ProjectState(Path.Combine(directory.FullName, "App.gsproj")){ReferenceSourcePath = rspPath}
        project.UpdateFile(sourcePath, Source)
        return DocumentSyncHandler
            .ComputeDiagnostics(Source, skipBinding: false, project, sourcePath)
            .Diagnostics
            .Where((d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "xUnit1001")
            .ToList()
    }

    func Dispose() {
        try {
            directory.Delete(recursive: true)
        } catch (IOException) {
            /* Failure to remove the scratch directory must not replace the test result. */
        }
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
