---
title: "Compiler library (GSharp.Core)"
description: "Embed the G# compiler as a library for parsing, semantic analysis, diagnostics, code fixes, and emission."
---

# Compiler library (`GSharp.Core`)

`GSharp.Core` exposes the G# front end, semantic model, code-fix backend, analyzer runner, and PE/PDB emitter as a managed .NET library. The `gsc` CLI, the `gsi` REPL, the language server, and external tools all build on the same `GSharp.Core` surface.

## Packaging and references

`GSharp.Core` is published as the `Gsharp.Compiler` NuGet package alongside `Gsharp.NET.Sdk` with matching version numbers. Add it as a normal package reference in a .NET 10 host project:

```xml title="MyHost.gsproj"
<ItemGroup>
  <PackageReference Include="Gsharp.Compiler" Version="0.6.85" />
</ItemGroup>
```

The package supplies `lib/net10.0/GSharp.Core.dll`, its XML documentation, its managed dependencies (`System.Reflection.MetadataLoadContext`, `Microsoft.VisualStudio.Validation`, and related packages), and the matching G# runtime assemblies (`Gsharp.Extensions.dll`, `Gsharp.Runtime.Channels.dll`, and `Gsharp.Runtime.Values.dll`) under `runtimes/gsharp/`.

## Parsing and compiling in memory

Create immutable `SourceText` and `SyntaxTree` objects, build a `ReferenceResolver`, and construct a `Compilation`:

```gsharp
package CompilerHost

import System
import System.IO
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text

let source = SourceText.From("package Demo\nimport System\nConsole.WriteLine(40 + 2)\n", "Program.gs")
let tree = SyntaxTree.Parse(source)

using let references = ReferenceResolver.ForReferencePack("net10.0")
using let compilation = Compilation(references, tree)
compilation.AssemblyName = "Demo"
compilation.IsLibrary = false

let diagnostics = compilation.GetDiagnostics()
if diagnostics.IsEmpty {
    let entryDiagnostics = compilation.GetMissingEntryPointDiagnostics()
    if entryDiagnostics.IsEmpty {
        using let peStream = MemoryStream()
        let emitResult = compilation.Emit(peStream)
        Console.WriteLine("Emit succeeded: ${emitResult.Success}")
    }
}
```

`EmitResult.Diagnostics` includes the diagnostics returned by `GetDiagnostics()`, so inspect one list rather than reporting both.

Each `SyntaxTree` is parsed from one `SourceText`. A `Compilation` holds one or more syntax trees and uses a `ReferenceResolver`, which several compilations can share. The compilation gives you a `SemanticModel` for each tree, an `EmitResult` from `Emit`, and a `CompilationWithAnalyzers` from `WithAnalyzers`:

```mermaid
classDiagram
    accTitle: Main types of the compiler library and how they relate
    direction LR
    class SourceText {
        +From(text, fileName)$ SourceText
    }
    class SyntaxTree {
        +Parse(text)$ SyntaxTree
    }
    class ReferenceResolver {
        +ForReferencePack(targetFramework)$ ReferenceResolver
        +Dispose()
    }
    class Compilation {
        +AssemblyName string?
        +IsLibrary bool
        +GetDiagnostics() ImmutableArray~Diagnostic~
        +GetSemanticModel(syntaxTree) SemanticModel
        +Emit(peStream) EmitResult
        +Fork(oldTree, newTree) Compilation
        +WithAnalyzers(...) CompilationWithAnalyzers
        +Dispose()
    }
    class SemanticModel {
        +GetSymbolInfo(node) SymbolInfo
        +GetTypeInfo(node) TypeInfo
    }
    class EmitResult {
        +Success bool
        +Diagnostics ImmutableArray~Diagnostic~
    }
    class CompilationWithAnalyzers {
        +GetAnalyzerDiagnostics() ImmutableArray~Diagnostic~
    }
    SyntaxTree --> SourceText : parsed from
    Compilation o-- "1..*" SyntaxTree : syntax trees
    Compilation --> ReferenceResolver : shared references
    Compilation ..> SemanticModel : creates
    Compilation ..> EmitResult : returns
    Compilation ..> CompilationWithAnalyzers : creates
```

## Reference resolution and bundled runtimes

Choose a `ReferenceResolver` factory based on how strictly your host needs to isolate referenced assemblies from the host process:

| Factory | Reference source | Recommended use |
| --- | --- | --- |
| `ReferenceResolver.ForReferencePack(targetFramework, packRoot?, runtimeDirectory?)` | Resolves `Microsoft.NETCore.App.Ref/<version>/ref/<tfm>` under `DOTNET_ROOT` (or `dotnet` on `PATH`) plus bundled G# runtimes. Never falls back to host-loaded assemblies. | Hermetic checking, test harnesses, and cross-targeting hosts. |
| `ReferenceResolver.WithReferences(paths)` | Supplied assembly paths, filtering out nonexistent paths, supplementing with host BCL fallback paths when needed, and falling back to `Default()` if no valid paths remain. Does not automatically append G# runtimes; pass the output of `ResolveDriverReferencePaths` if you want them included. | MSBuild/SDK-style builds supplying a complete `/r:` closure (for strict isolation without host-framework fallback, prefer `ForReferencePack`). |
| `ReferenceResolver.WithRuntimeReferences(paths)` / `CaptureHostAssemblies()` | Builds references from host-loaded runtime assemblies plus explicit paths. Call `CaptureHostAssemblies()` once at startup to snapshot the host set. | Lightweight scripts or hosts mirroring `gsc`'s fallback behavior. |
| `ReferenceResolver.Default(runtimeDirectory?)` | Host-loaded runtime assemblies plus bundled G# runtimes (replacing host copies when `runtimeDirectory` is supplied). | Quick interactive tooling and prototyping. |

### Bundled runtime directory lookup

`ReferenceResolver.Default(runtimeDirectory)`, `ReferenceResolver.ForReferencePack(..., runtimeDirectory)`, and `ReferenceResolver.ResolveDriverReferencePaths(referencePaths, runtimeDirectory)` locate the G# runtime assemblies (`Gsharp.Extensions.dll`, `Gsharp.Runtime.Channels.dll`, `Gsharp.Runtime.Values.dll`) in this order:

1. The explicit `runtimeDirectory` argument (checking `extensions/`, `channels/`, and `values/` subdirectories first, then the directory root such as the `Gsharp.Compiler` package's `runtimes/gsharp/` layout).
2. The folder beside the running application.
3. The `GSHARP_SDK_TOOLS_DIR` environment variable.

Prefer passing `runtimeDirectory` explicitly rather than setting `GSHARP_SDK_TOOLS_DIR`, so multiple hosts in one process do not share mutable environment state.

## Diagnostics, phases, and error reporting

- **`Compilation.GetMissingEntryPointDiagnostics()`** returns `GS0634` when `IsLibrary` is `false`, the compilation is not a REPL submission, and neither top-level statements nor a `Main` function exists. Call it after verifying that `GetDiagnostics()` has no errors.
- **`Compilation.CreateInternalErrorDiagnostic(exception)`** converts an escaping compiler exception into a `Diagnostic` (preserving explicit diagnostic IDs and source anchors from an `EmitDiagnosticException`, or producing `GS9998` otherwise) so hosts can report failures consistently with `gsc`.
- **`Diagnostic.Phase`** identifies which pipeline produced each diagnostic via `DiagnosticPhase` (`Parse`, `Declaration`, `Body`, `Emit`, or `Unknown` for host/analyzer-created diagnostics).

## Incremental updates, prefix binding, and analyzers

- **Non-retiring forks:** call `Compilation.Fork(oldTree, newTree)` (or the multi-tree overload) to create an incremental successor without mutating or retiring the base compilation. Inspect `Compilation.IncrementalReuse` to observe whether `BodyOnlyReuse`, `MemberLevelReuse`, or `FullRebind` was selected.
- **Incomplete source analysis:** call `Compilation.BindPrefix(tree, cut, options)` with `cut` as a UTF-16 character offset into `SourceText` (`0..SourceText.Length`, not a UTF-8 byte offset) to bind source up to that position and receive `ClassifiedDiagnostic` results tagged as `Final`, `FutureDependent`, or `Artifact`, along with open constructs and optional in-scope symbols.
- **In-process analyzers and code fixes:** use `Compilation.WithAnalyzers` (`CompilationWithAnalyzers`) to run `GSharpDiagnosticAnalyzer` assemblies with build-equivalent severity options, and use `SyntaxEditor` / `TextChange` with code-fix providers to apply deterministic source edits and measure diagnostic deltas.

## Thread safety and lifetime contracts

Hosts embedding `GSharp.Core` must follow these rules:

- **Configure before querying:** set `AssemblyName`, `IsLibrary`, `RuntimeAsync`, and other compilation options before the first semantic query.
- **Concurrent read-only queries:** after configuration, multiple threads can concurrently call `GetDiagnostics`, `GetDeclarationDiagnostics`, `GetBodyDiagnostics`, `GetTypeByMetadataName`, `GetSemanticModel`, `GlobalScope`, `BoundProgram`, and all read-only `SemanticModel` methods on the same `Compilation`. Do not call `Emit`, `Dispose`, or mutate compilation options concurrently with semantic queries.
- **Immutable syntax inputs:** `SourceText` and `SyntaxTree` are immutable after creation and can be shared safely across compilations and threads.
- **Shared `ReferenceResolver`:** multiple concurrent `Compilation` instances (including compilations with different `AssemblyName` values) can share one `ReferenceResolver`. Do not mutate `CurrentAssemblyName` or call `TryUseMetadataIndex` while compilations use the resolver.
- **Disposal:** the caller that creates a `ReferenceResolver` owns its lifetime (or transfers ownership via `Compilation(references, ownsReferences: true, syntaxTrees)`). Call `Compilation.Dispose()` to release bound trees and semantic caches while keeping a shared resolver open. Never call `ReferenceResolver.Dispose()` while any compilation is active in the process. Long-lived hosts can call `Compilation.ClearProcessCaches()` when idle to release bounded process-wide reference caches.
- **Process environment:** do not mutate `GSHARP_SDK_TOOLS_DIR` or similar process-wide environment variables while compilations are running.

See [Compiler architecture](compiler-architecture.md) for pipeline internals and performance baselines.
