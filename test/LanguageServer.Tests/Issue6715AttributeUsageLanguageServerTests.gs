// <copyright file="Issue6715AttributeUsageLanguageServerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Analyzers.NetAnalyzers
import GSharp.LanguageServer
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6715: the language server reports the G#-native CA1018 at the class name when the
/// project's response file loads the analyzer, at its default Info severity, and honors
/// `@SuppressDiagnostic`.
class Issue6715AttributeUsageLanguageServerTests : IDisposable {
    private let directory DirectoryInfo = Directory.CreateTempSubdirectory("gs-ls-6715-")

    @Fact
    func Ca1018_SurfacesAtTheClassName() {
        let sourcePath = Path.Combine(directory.FullName, "main.gs")
        File.WriteAllText(sourcePath, Source)
        let rspPath = Path.Combine(directory.FullName, "App.rsp")
        File.WriteAllLines(
            rspPath,
            []string{"/gsanalyzer:${typeof(MarkAttributesWithAttributeUsageAnalyzer).Assembly.Location}"}
        )
        let project = ProjectState(Path.Combine(directory.FullName, "App.gsproj")){ReferenceSourcePath = rspPath}
        project.UpdateFile(sourcePath, Source)
        let report = Assert.Single(
            DocumentSyncHandler.ComputeDiagnostics(Source, skipBinding: false, project, sourcePath).Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "CA1018"
        )
        Assert.Equal(7, report.Range.Start.Line)
        Assert.Equal(6, report.Range.Start.Character)
        Assert.Equal(9, report.Range.End.Character)
        Assert.Equal(GSharp.LanguageServer.Protocol.DiagnosticSeverity.Information, report.Severity)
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

import System

@SuppressDiagnostic("CA1018")
class Suppressed : Attribute { }

class Bad : Attribute { }
`
    }
}
