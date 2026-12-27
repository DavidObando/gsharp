// <copyright file="Issue6802CompilerDiagnosticSeverityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.LanguageServer
import GSharp.LanguageServer.Protocol
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6802: the editor applies the project's /gsdiag, /nowarn and /warnaserror to compiler
/// diagnostics, keyed on the diagnostic's own id, as gsc does; that id is also the wire code (#6816).
class Issue6802CompilerDiagnosticSeverityTests : IDisposable {
    private let directory DirectoryInfo = Directory.CreateTempSubdirectory("gs-ls-6802-")

    @Theory
    @InlineData(true)
    @InlineData(false)
    func CompilerWarning_UsesTheProjectSeverity(skipBinding bool) {
        let warning = Assert.Single(Deprecated(skipBinding, nil))
        Assert.Equal(DiagnosticSeverity.Warning, warning.Severity)
        Assert.Equal("GS0303", warning.Code!!.Value)
        Assert.Equal("Syntax", warning.Data?.Phase)
        let promoted = Assert.Single(Deprecated(skipBinding, "/warnaserror+"))
        Assert.Equal(DiagnosticSeverity.Error, promoted.Severity)
        Assert.Equal("GS0303", promoted.Code!!.Value)
        Assert.Equal("Syntax", promoted.Data?.Phase)
        Assert.Equal(DiagnosticSeverity.Error, Assert.Single(Deprecated(skipBinding, "/warnaserror:GS0303")).Severity)
        Assert.Empty(Deprecated(skipBinding, "/nowarn:GS0303"))
        Assert.Empty(Deprecated(skipBinding, "/gsdiag:GS0303=none"))
    }

    private func Deprecated(skipBinding bool, severityLine string?) List[Diagnostic] {
        let sourcePath = Path.Combine(directory.FullName, "main.gs")
        File.WriteAllText(sourcePath, Source)
        let rspPath = Path.Combine(directory.FullName, "App.rsp")
        File.WriteAllLines(rspPath, if severityLine != nil { []string{severityLine} } else { []string{} })
        let project = ProjectState(Path.Combine(directory.FullName, "App.gsproj")){ReferenceSourcePath = rspPath}
        project.UpdateFile(sourcePath, Source)
        return DocumentSyncHandler
            .ComputeDiagnostics(Source, skipBinding, project, sourcePath)
            .Diagnostics
            .Where((d Diagnostic) -> d.Message.Contains("is deprecated", StringComparison.Ordinal))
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
        private const Source string = "package App\n\nfunc Loud(cb func(int32) int32) int32 -> cb(1)\n"
    }
}
