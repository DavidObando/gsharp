// <copyright file="AnalyzerTestHelper.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers.Tests

import GSharp.CodeAnalysis.Analyzers.Testing
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

internal shared class AnalyzerTestHelper {
    func AssertDiagnosticsAsync(analyzer GSharpDiagnosticAnalyzer, source string, diagnosticIds ...string) Task {
        GSharpAnalyzerVerifier.VerifyAnalyzer(analyzer, source, diagnosticIds)
        return Task.CompletedTask
    }

    /// Runs [`analyzer`](paramref) over [`source`](paramref) compiled against the .NET reference pack, so
    /// framework types load through a MetadataLoadContext as in a real build. The packaged verifier compiles
    /// against the host runtime only. It emits first, as gsc does, because emitting changes the bound
    /// initializers of the fields. A `UnitSeparator` line starts a new compilation unit.
    /// @returns The source text of each produced diagnostic's span, prefixed by its ID, in span order. Put the
    /// reported code in one unit.
    func RunWithReferencePack(analyzer GSharpDiagnosticAnalyzer, source string) []string {
        using let references = ReferenceResolver.ForReferencePack("net" + Environment.Version.ToString(2))
        let trees = source
            .Split(GSharpAnalyzerVerifier.UnitSeparator)
            .Select((unit string, index int32) -> SyntaxTree.Parse(SourceText.From(unit, "test$index.gs")))
            .ToArray()
        using let compilation = Compilation(references, trees)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.IsError)
            .Select((d Diagnostic) -> d.ToString())
        Assert.Empty(errors)
        let emitted = compilation.Emit(Stream.Null)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        return GSharpAnalyzerDriver
            .Run(compilation, ImmutableArray.Create(analyzer))
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .Select((d Diagnostic) -> d.Id + " " + d.Location.Text!!.ToString(d.Location.Span))
            .ToArray()
    }
}
