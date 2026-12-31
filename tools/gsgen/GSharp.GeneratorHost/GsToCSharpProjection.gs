// <copyright file="GsToCSharpProjection.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.GeneratorHost

import Compilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Binding
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic

/// ADR-0145 §B facade: binds a G# (cref:Compilation)'s global scope and
/// renders the C# stub and invocation witnesses the generator host feeds to Roslyn.
///
/// Projection tolerates unresolved references in bodies and initializers.
/// See ADR-0235 for invocation projection.
shared class GsToCSharpProjection {
    /// Projects the user-declared types of [`compilation`](paramref) to a
    /// single C# stub compilation unit with invocation witnesses.
    /// @param compilation The G# compilation to project.
    /// @returns A C# compilation-unit string prefixed with `#nullable enable`.
    func ProjectToCSharp(compilation Compilation) string {
        return ProjectToCSharp(compilation, out _)
    }

    /// Projects the user-declared types of [`compilation`](paramref) to a
    /// single declaration-only C# stub compilation unit, exposing the renderer
    /// so callers can inspect type-spelling fallbacks (`GS9204`) and notes.
    /// @param compilation The G# compilation to project.
    /// @param renderer The renderer that produced the stub, for fallback/note inspection.
    /// @returns A C# compilation-unit string prefixed with `#nullable enable`.
    func ProjectToCSharp(compilation Compilation, out renderer GsStubRenderer) string {
        let stub = ProjectDeclarations(compilation, out renderer)
        return InvocationProjection.Append(compilation, stub)
    }

    /// Projects [`compilation`](paramref) and keeps only the invocation witnesses that Roslyn,
    /// with [`references`](paramref), resolves to the methods G# bound.
    /// @param compilation The G# compilation to project.
    /// @param references The metadata references the generators bind against.
    /// @param renderer The renderer that produced the stub, for fallback/note inspection.
    /// @param diagnostics GS9211 notes for calls without a witness.
    /// @returns A C# compilation-unit string prefixed with `#nullable enable`.
    func ProjectToCSharp(
        compilation Compilation,
        references IReadOnlyList[MetadataReference],
        out renderer GsStubRenderer,
        out diagnostics IReadOnlyList[GeneratorHostDiagnostic]
    ) string {
        ArgumentNullException.ThrowIfNull(references, paramName: "references")
        let stub = ProjectDeclarations(compilation, out renderer)
        let notes = List[GeneratorHostDiagnostic]()
        diagnostics = notes
        using let witnesses = CompilationMeasurements.BeginPhase("generator.witnesses")
        return InvocationProjection.Append(compilation, stub, references, notes)
    }

    internal func ProjectDeclarations(compilation Compilation, out renderer GsStubRenderer) string {
        ArgumentNullException.ThrowIfNull(compilation, paramName: "compilation")
        let scope_ = compilation.GlobalScope
        using let render = CompilationMeasurements.BeginPhase("generator.stub_render")
        renderer = GsStubRenderer()
        return renderer.RenderStub(scope_)
    }
}
