// <copyright file="Adr0169LanguageServerAnalyzerTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.LanguageServer
import GSharp.LanguageServer.Protocol
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// ADR-0169: the language server runs the project's G# analyzers in the
/// bind-inclusive diagnostics phase. The analyzer set comes from the
/// MSBuild-emitted `.rsp` (`/gsanalyzer:` lines) and is cached on
/// (cref:ProjectState) until the rsp changes.
open class Adr0169LanguageServerAnalyzerTests {
    @Fact
    func AnalyzerDiagnostics_SurfaceInBindPhase_NotInParseOnlyPhase() {
        using let workspace = TempProject(Source, includeAnalyzer: true)
        let bound = DocumentSyncHandler.ComputeDiagnostics(
            Source,
            skipBinding: false,
            workspace.Project,
            workspace.SourcePath
        )
        let parseOnly = DocumentSyncHandler.ComputeDiagnostics(
            Source,
            skipBinding: true,
            workspace.Project,
            workspace.SourcePath
        )
        Assert.Contains(
            bound.Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "TESTLSA01"
        )
        Assert.DoesNotContain(
            parseOnly.Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "TESTLSA01"
        )
    }

    @Fact
    func MissingAnalyzerAssembly_SurfacesGs9301() {
        using let workspace = TempProject(
            Source,
            includeAnalyzer: false,
            extraRspLines: []string{"/gsanalyzer:/nonexistent/analyzer.dll"}
        )
        let bound = DocumentSyncHandler.ComputeDiagnostics(
            Source,
            skipBinding: false,
            workspace.Project,
            workspace.SourcePath
        )
        Assert.Contains(
            bound.Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "GS9301"
        )
    }

    // ADR-0239 (#6713): the editor applies the build's severity switches (editorconfig is lowered to
    // /gsdiag: in the rsp) to analyzer diagnostics.
    @Fact
    func AnalyzerDiagnostics_UseRspSeverity() {
        using let promoted = TempProject(
            Source,
            includeAnalyzer: true,
            extraRspLines: []string{"/gsdiag:TESTLSA01=error"}
        )
        let errors = DocumentSyncHandler
            .ComputeDiagnostics(Source, skipBinding: false, promoted.Project, promoted.SourcePath)
            .Diagnostics
            .Where((d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "TESTLSA01")
        Assert.NotEmpty(errors)
        Assert.All(
            errors,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> Assert.Equal(
                GSharp.LanguageServer.Protocol.DiagnosticSeverity.Error,
                d.Severity
            )
        )
        using let disabled = TempProject(
            Source,
            includeAnalyzer: true,
            extraRspLines: []string{"/gsdiag:TESTLSA01=none"}
        )
        Assert.DoesNotContain(
            DocumentSyncHandler
                .ComputeDiagnostics(Source, skipBinding: false, disabled.Project, disabled.SourcePath)
                .Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "TESTLSA01"
        )
    }

    // #6790 review: analyzer-load diagnostics take the same severity policy as gsc.
    @Fact
    func AnalyzerLoadDiagnostics_UseRspSeverity() {
        using let disabled = TempProject(
            Source,
            includeAnalyzer: false,
            extraRspLines: []string{"/gsanalyzer:/nonexistent/analyzer.dll", "/gsdiag:GS9301=none"}
        )
        Assert.DoesNotContain(
            DocumentSyncHandler
                .ComputeDiagnostics(Source, skipBinding: false, disabled.Project, disabled.SourcePath)
                .Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "GS9301"
        )
        using let promoted = TempProject(Source, includeAnalyzer: false)
        let mismatched = WriteCoreVersionMismatchAssembly(Path.GetDirectoryName(promoted.RspPath)!!)
        File.WriteAllLines(promoted.RspPath, []string{"/gsanalyzer:$mismatched", "/warnaserror"})
        let gs9303 = Assert.Single(
            DocumentSyncHandler
                .ComputeDiagnostics(Source, skipBinding: false, promoted.Project, promoted.SourcePath)
                .Diagnostics,
            (d GSharp.LanguageServer.Protocol.Diagnostic) -> d.Code?.Value?.ToString() == "GS9303"
        )
        Assert.Equal(GSharp.LanguageServer.Protocol.DiagnosticSeverity.Error, gs9303.Severity)
    }

    // #6790 review: an unreadable rsp takes the response-file reader's policy (no switches) instead
    // of failing the diagnostics computation.
    @Fact
    func UnreadableRsp_YieldsNoAnalyzersInsteadOfThrowing() {
        if OperatingSystem.IsWindows() {
            return
        }
        using let workspace = TempProject(Source, includeAnalyzer: true, extraRspLines: []string{"/warnaserror"})
        File.SetUnixFileMode(workspace.RspPath, UnixFileMode.None)
        try {
            Assert.Empty(workspace.Project.GetGsAnalyzers(out var loadDiagnostics, out var severityOptions))
            Assert.Empty(loadDiagnostics)
            Assert.False(severityOptions.TreatWarningsAsErrors)
        } finally {
            File.SetUnixFileMode(workspace.RspPath, UnixFileMode.UserRead | UnixFileMode.UserWrite)
        }
    }

    // A library that references GSharp.Core at a version the host doesn't have, which gives GS9303.
    private func WriteCoreVersionMismatchAssembly(directory string) string {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString("Gs9303Probe.dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            GuidHandle(),
            GuidHandle()
        )
        metadata.AddAssembly(
            metadata.GetOrAddString("Gs9303Probe"),
            Version(1, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        metadata.AddAssemblyReference(
            metadata.GetOrAddString(typeof(GSharpDiagnosticAnalyzer).Assembly.GetName().Name!!),
            Version(0, 0, 0, 1),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            BlobHandle()
        )
        metadata.AddTypeDefinition(
            cast[TypeAttributes](0),
            StringHandle(),
            metadata.GetOrAddString("<Module>"),
            EntityHandle(),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let image = BlobBuilder()
        ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder()).Serialize(
            image
        )
        let path = Path.Combine(directory, "Gs9303Probe.dll")
        File.WriteAllBytes(path, image.ToArray())
        return path
    }

    @Fact
    func GetGsAnalyzers_CachesUntilRspChanges() {
        using let workspace = TempProject(Source, includeAnalyzer: true)
        let first = workspace.Project.GetGsAnalyzers(out _)
        let second = workspace.Project.GetGsAnalyzers(out _)
        Assert.Single(first)
        Assert.Same(first[0], second[0])
        // Rewrite the rsp without the analyzer and backdate-proof via mtime bump.
        File.WriteAllText(workspace.RspPath, string.Empty)
        File.SetLastWriteTimeUtc(workspace.RspPath, DateTime.UtcNow.AddSeconds(5.0))
        let third = workspace.Project.GetGsAnalyzers(out _)
        Assert.Empty(third)
    }

    private class TempProject : IDisposable {
        private let directory DirectoryInfo

        init(source string, includeAnalyzer bool, extraRspLines []?string = nil) {
            directory = Directory.CreateTempSubdirectory("gs-ls-analyzer-tests")
            SourcePath = Path.Combine(directory.FullName, "main.gs")
            File.WriteAllText(SourcePath, source)
            RspPath = Path.Combine(directory.FullName, "App.rsp")
            let lines = extraRspLines?.ToList() ?? List[string]()
            if includeAnalyzer {
                lines.Add("/gsanalyzer:${typeof(Adr0169LanguageServerProbeAnalyzer).Assembly.Location}")
            }
            File.WriteAllLines(RspPath, lines)
            Project = ProjectState(Path.Combine(directory.FullName, "App.gsproj")){ReferenceSourcePath = RspPath}
            Project.UpdateFile(SourcePath, source)
        }

        prop SourcePath string {
            get;
        }

        prop RspPath string {
            get;
        }

        prop Project ProjectState {
            get;
        }

        func Dispose() {
            try {
                directory.Delete(recursive: true)
            } catch (IOException) {
                /* Failure to remove the scratch directory must not replace the test result. */
            }
        }
    }

    shared {
        private const Source string = `package App
import System

func Greet() {
    Console.WriteLine("hi")
}

func Main() {
    Greet()
}
`
    }
}

/// The probe analyzer the language server discovers from this test assembly:
/// warns TESTLSA01 on every call expression.
@GSharpDiagnosticAnalyzer
class Adr0169LanguageServerProbeAnalyzer : GSharpDiagnosticAnalyzer {
    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override func Initialize(context AnalysisContext) {
        context.RegisterSyntaxNodeAction(
            (ctx SyntaxNodeAnalysisContext) -> ctx.ReportDiagnostic(
                GSharp.Core.CodeAnalysis.Diagnostic.Create(Rule, ctx.Node.Location)
            ),
            SyntaxKind.CallExpression
        )
    }

    shared {
        private let Rule DiagnosticDescriptor = DiagnosticDescriptor(
            "TESTLSA01",
            "LS probe",
            "Probe saw a call expression.",
            "Testing",
            GSharp.Core.CodeAnalysis.DiagnosticSeverity.Warning,
            isEnabledByDefault: true
        )
    }
}
