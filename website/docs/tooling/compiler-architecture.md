---
title: "Compiler architecture"
sidebar_position: 6
draft: false
description: "Understand the compiler pipeline and source layout."
---

# Compiler architecture

G# has a shared front end and one execution backend: the emit pipeline used by every command-line driver, including the interactive REPL.

## End-to-end pipeline

```mermaid
flowchart LR
    accTitle: Compiler pipeline from source text to the emit backend
    source[".gs source"] --> lexer[Lexer] --> parser[Parser] --> tree[Syntax tree]
    tree --> binder[Binder] --> bound[BoundProgram] --> lowerer[Lowerer] --> backend[Emit backend]
```

The front end lives under `src/Core/CodeAnalysis`. The lexer and parser produce syntax trees, the binder resolves names and types into symbols and bound nodes, and lowering rewrites higher-level constructs into forms that the backends can execute or emit.

## Emit backend

The production compiler path writes managed PE metadata directly with `ReflectionMetadataEmitter` and `System.Reflection.Metadata.Ecma335`. When debug information is enabled, the emitter works with `PortablePdbEmitter`, which writes a sidecar or embedded Portable PDB.

```mermaid
flowchart LR
    accTitle: Emit backend that writes the assembly and the debug symbols
    program["BoundProgram (lowered)"] --> emitter[ReflectionMetadataEmitter] --> assembly[PE assembly]
    emitter --> pdbEmitter[PortablePdbEmitter] --> pdb[Sidecar or embedded PDB]
```

`gsc` owns command-line parsing, response-file expansion, output stream creation, optional reference-assembly output, Portable PDB stream selection, and `.runtimeconfig.json` generation for executable outputs. `Gsharp.NET.Sdk` wraps the same driver from MSBuild by building a response file and invoking `dotnet gsc.dll` during `CoreCompile`.

## The compiler is written in G#

From 0.5, `gsc`, the language server, the formatter and the other G# tools are written in G#. An earlier released version of the G# compiler compiles each new version. The Visual Studio extension is written in C#.

## No Roslyn dependency in the emit path

G# stays on the bespoke emitter and does not use Roslyn to write assemblies at runtime. The motivation is practical: NuGet-distributable assemblies and cross-language debugging require standard ECMA-335 metadata and Portable PDBs, and those are available directly through `System.Reflection.Metadata`.

Roslyn is used only by sibling tooling. `cs2gs` uses Roslyn to read C# projects for migration, and `gsgen` hosts Roslyn source generators out of process, projects G# declarations to C# stubs, translates generator output back to G#, and then hands generated `.g.gs` files to `gsc`. The compiler process itself remains Roslyn-free.

## Unified emitted execution

Every command-line driver uses the emitter, including the interactive `gsi` REPL. `/out:<path>` controls whether `gsc` saves the assembly or runs the emitted program immediately. The legacy tree-walking evaluator, its `Compilation.Evaluate` API, and the `--engine evaluator` / `GSI_ENGINE=evaluator` escape hatches have been removed.

## Lowering and generated code

Lowering prepares language constructs for execution and emit. Examples include top-level entry-point synthesis, `defer` and cleanup lowering, `for in` patterns, async state machines, .NET 11 Runtime Async emission, and sync/async iterator state machines. Async and iterator lowering synthesize state-machine types and hidden scaffolding while preserving source sequence points for debugging.

When targeting `.NET 11` with Runtime Async enabled (`/runtime-async+`, `<GSharpRuntimeAsync>true</GSharpRuntimeAsync>`, or `<Features>runtime-async=on</Features>`), eligible `async` methods skip `IAsyncStateMachine` synthesis and emit their body directly with `MethodImplAttributes.Async` (`0x2000`), lowering `await` expressions to `System.Runtime.CompilerServices.AsyncHelpers` calls. Ineligible shapes (such as `async void`, async iterators, or custom task-like builders) fall back cleanly to compiler-generated state machines.

Top-level statements are lowered to a synthesized entry point unless an explicit `func Main()` takes precedence. Mixing explicit and synthesized entry points is diagnosed.

## Flow-state narrowing

Type and nullability narrowing is tracked as an explicit flow state in the binder rather than ad-hoc syntax checks. Control-flow branches, logical operators, `if let`/`guard let`/`while let`, pattern matches, early exits, loops, and backward jumps join and invalidate narrowing state deterministically, and both binding and semantic-model queries read the same narrowing state.

## Prefix-bind diagnostic finality

Hosts that analyze incomplete source (for example, editor completion or incremental code generation) can call `Compilation.BindPrefix` with a cut offset instead of synthesizing closing delimiters by hand. The compiler binds the prefix and classifies each reported `ClassifiedDiagnostic` as `Final` (every completion will still report it), `FutureDependent` (a later declaration, member, overload, type, or statement could satisfy it), or `Artifact` (caused by the cut itself), alongside the stack of open constructs and optional in-scope symbols.

## Code-fix transformation backend

`GSharp.Core` includes an in-process code-fix and span-edit transformation backend (`SyntaxEditor`, `TextChange`, and `@GSharpCodeFixProvider`) with no Roslyn dependency. Built-in and analyzer-supplied code-fix providers register deterministic text edits against source spans, and hosts — including the language server's `textDocument/codeAction` handler and library hosts — can apply fixes and compute the resulting diagnostic delta directly on an immutable `SyntaxTree` and `Compilation`.

## Packages, namespaces, and assemblies

G# `package` declarations map to CLR namespaces. G# uses a .NET-style multi-package-per-project model: one `.gsproj` produces one assembly, and that assembly may contain multiple packages/namespaces. The assembly name comes from project metadata such as `AssemblyName`, `RootNamespace`, or the project file name, not from whichever source file the compiler sees first.

The emitter produces separate namespace/type metadata for each package. The package containing top-level statements owns the synthesized entry point for executable assemblies.

## References and target frameworks

`gsc` can run on .NET 10 while emitting for other target frameworks (such as `net8.0`, `net10.0`, and `net11.0`). By default, the compiler routes user and SDK references through `ReferenceResolver` and an isolated `System.Reflection.MetadataLoadContext` (`MetadataModelMode.Mlc`). An opt-in handle-backed imported-symbol model (`MetadataModule`, `MetadataTypeSymbol`, and companion ECMA-335 metadata readers over `System.Reflection.Metadata`) is available as an opt-in migration path (`handles` / `compare` modes) to decode imported types, signatures, nullability annotations, generic constraints, and custom attributes directly from PE metadata handles. User-supplied target-framework reference assemblies shadow the compiler host assemblies, so emitted type references carry the target framework's identity.

This is why SDK builds pass the complete reference assembly closure through `/r:<path>` arguments and why direct `gsc` usage should do the same for non-trivial projects.

## Thread safety and lifetime for library hosts

See the [compiler library guide](compiler-library.md) for the full `GSharp.Core` embedding walkthrough. A host that uses `GSharp.Core` as a library must obey these rules:

- **Concurrent read-only queries on `Compilation` and `SemanticModel`.** Configure compilation options before the first semantic query. After configuration, concurrent threads can call `GetDiagnostics`, `GetDeclarationDiagnostics`, `GetBodyDiagnostics`, `GetTypeByMetadataName`, `GetSemanticModel`, `GlobalScope`, `BoundProgram`, and every read-only `SemanticModel` query (`GetSymbolInfo`, `GetTypeInfo`, `GetDeclaredSymbol`, `GetBoundNode`, `GetEnclosingSymbol`, `LookupSymbols`, `LookupMembers`, `GetMemberGroup`, `GetReceiverTypeInfo`, `GetReferencedExpression`, `GetExpectedType`, `GetSpeculativeTypeInfo`) on the same compilation and its semantic models. First-use declaration binding, body binding, and semantic-model index construction run single-flight under the compilation build gate; lazy symbol substitution caches (`StructSymbol`, `InterfaceSymbol`, `DelegateTypeSymbol`) and `SyntaxTree` indexes publish atomically. Do not call `Emit`, `Dispose`, or mutate compilation options concurrently with semantic queries.
- **Immutable syntax inputs.** `SyntaxTree` and `SourceText` objects do not change after `Parse` and `From`. Threads can share them across compilations.
- **Shared `ReferenceResolver` concurrency.** Concurrent `Compilation` objects — including compilations with different `AssemblyName` values — can share one `ReferenceResolver`. Each compilation passes its own consumer assembly name explicitly into binding and emit instead of mutating `ReferenceResolver.CurrentAssemblyName`. Do not mutate `CurrentAssemblyName` or call `TryUseMetadataIndex` while compilations use the resolver.
- **Ownership and disposal of `ReferenceResolver`.** The caller that invokes `ReferenceResolver.WithReferences`, `ReferenceResolver.ForReferencePack`, `ReferenceResolver.WithRuntimeReferences`, or `ReferenceResolver.Default(runtimeDirectory)` owns the returned resolver and its backing PE metadata readers and load contexts. Share one resolver across compilations with the same reference closure and call `ReferenceResolver.Dispose()` when finished. Alternatively, pass `ownsReferences: true` to `Compilation(references, ownsReferences: true, syntaxTrees)` to transfer resolver disposal to that compilation. Do not call `ReferenceResolver.Dispose()` while any compilation uses the resolver or runs in the process.
- **Compilation disposal and process-wide caches.** `Compilation` implements `IDisposable`. Call `Compilation.Dispose()` to release bound trees, diagnostics, and semantic model caches immediately; a borrowed resolver stays open and usable for subsequent compilations. Type-symbol interning caches and CLR reflection/conversion caches are weakly keyed (`ConditionalWeakTable` / weak intern tries), so dropped or disposed compilations release their symbols and syntax trees automatically without clearing a shared `ReferenceResolver`. Long-lived hosts can also call `Compilation.ClearProcessCaches()` when no compilation is active to release bounded process-wide reference byte and metadata-name index caches.
- **Process-wide environment.** Do not change process-wide state, such as the `GSHARP_SDK_TOOLS_DIR` variable, while a compilation runs.
- **In-process analyzer execution and load-context reuse.** `CompilationWithAnalyzers` (`Compilation.WithAnalyzers`, `CompilationWithAnalyzers.FromAnalyzerPaths`, `CompilationWithAnalyzers.FromProjectConfiguration`) runs configured `GSharpDiagnosticAnalyzer` instances against an in-memory `Compilation` with build-equivalent `DiagnosticSeverityOptions` (`.editorconfig`, `/gsdiag:`, `/nowarn:`, `/warnaserror`, `/warnaserror+:`, `/warnaserror-:`). `GetAnalyzerDiagnostics` and `GetAllDiagnostics` are safe for concurrent read-only calls across threads and return deterministically ordered diagnostics. `AnalyzerAssemblyLoader` caches collectible `AssemblyLoadContext` instances per canonical path, file size, and UTC last-write timestamp (loading from memory bytes so on-disk DLLs stay unlocked for rebuilds); call `Clear()` or `Dispose()` to unload cached contexts.
- **Non-retiring incremental forks and member-level reuse.** `Compilation.Fork(oldTree, newTree)` and `Compilation.Fork(oldTrees, newTrees)` create incremental successor compilations without mutating or retiring the base compilation. Multiple sequential or concurrent forks can share one base compilation while keeping the base's diagnostics, semantic models, and emitted output byte-identical, and disposing a fork leaves the base and any shared `ReferenceResolver` intact. Inspect `Compilation.IncrementalReuse` (`IncrementalReuseReport`) on any forked or `ReplaceSyntaxTree` successor to observe the selected tier (`BodyOnlyReuse`, `MemberLevelReuse`, or `FullRebind`), exact fallback reason (`IncrementalReuseMissReason` and `MissDetail`), and reused versus rebound body counts. `BodyOnlyReuse` supports single- and multi-file body edits across ordinary and `partial` types as well as files carrying declaration-level warnings (relocating warning spans automatically; only declaration-level errors disqualify reuse). `MemberLevelReuse` supports adding, removing, or changing signatures of ordinary instance/static methods and top-level functions (binding only the changed member signatures, edited trees, and dependent bodies — scoped to the owning type and its partial/nested parts for `private` members, or using a lazy base-owned identifier index for non-private members — while falling back cleanly to `FullRebind` for package/import changes, type-hierarchy or field/layout changes, interface/override/extension/operator changes, or edits referenced by external declaration initializers).

## In-process bind performance and host reuse

For large in-process hosts (such as binding `src/Core`: 833 files, 176 references, 13,781 methods), the compiler performance suite tracks a dedicated `core-inprocess-bind` benchmark row in `build/compiler-bench.py --inprocess-bind` backed by `gsc.dll --bench-inprocess-bind`.

- **Baseline profile (`0.6.11`):** One full in-process bind of `src/Core` took ~22.6 s cold (1 worker, `TieredPGO=0`) / ~29.4 s cold (1 worker, host default `TieredPGO=1`) / ~17.2 s warm (reused resolver) and retained ~1,149 MiB live managed heap (~1,296 MiB peak managed): ~493 MiB in `SyntaxTree`s (42.9%), ~426 MiB in `BoundProgram` (37.1%), ~138 MiB in `BoundGlobalScope` (12.0%), and ~91 MiB in `ReferenceResolver` (7.9%). Body binding accounted for ~80% of wall time (~18 s) and ~84% of allocations (~16.5 GiB).
- **Reduction targets:** Near-term targets are `<= 8 s` cold / `<= 6 s` warm full bind at 4 workers (driven by opt-in body workers, walker fusion, and the handle-backed metadata model) and `<= 650 MiB` live retained managed memory per compilation (long-term `<= 450 MiB` via syntax compaction and on-demand body binding).
- **Host reuse today:** Share one `ReferenceResolver` across compilations with the same reference closure, call `Compilation.Dispose()` when done, share one `Compilation` across concurrent read-only threads, use `Compilation.Fork` and `Compilation.IncrementalReuse` for body-only and member-level incremental rebinding, prefer `GlobalScope` / `GetDeclarationDiagnostics()` when bodies are not required, and consider `<TieredPGO>false</TieredPGO>` in dedicated compiler hosts (-23% cold bind wall time). For upstream project references in multi-project hosts, pass deterministic `/refout:` reference assemblies rather than re-binding upstream bodies.
- **Cross-process reuse and planned declaration snapshots:** `ReferenceResolver.ExportMetadataIndex` / `TryUseMetadataIndex` persists reference type-name indexes across processes today (used by the language server's `.gsproj.lscache`). Separate from that existing metadata-name cache, cross-process `BoundGlobalScope` declaration snapshots are **planned (not yet implemented)** on top of member-level incremental reuse and the handle-backed metadata migration, using fail-closed content-fingerprinted keys over compiler version, compilation options, ordered reference fingerprints, and ordered source hashes. See [section 12 of the compiler architecture and performance study](https://github.com/DavidObando/gsharp/blob/main/docs/compiler-architecture-and-performance-study.md#12-in-process-full-bind-of-srccore-6274) for full tables and reproduction commands.

## Portable PDBs

When debug information is enabled, `ReflectionMetadataEmitter` collaborates with `PortablePdbEmitter`. The PDB records document rows, SHA-256 hashes of raw source bytes, sequence points, local scopes, local variables, embedded source, Source Link, compilation options, and PE debug-directory data.

## Reified generics model

G# generics are emitted as **CLR reified generics**, end-to-end. A user-declared generic type (`data struct Box[T]`, `class Pair[A, B]`, etc.) becomes a `TypeDef` with `GenericParam` rows; backtick-arity is part of the name (`Box`\``1`). Generic methods carry their own `MVar` slots; field, parameter, return, and local signatures over an in-scope `T` encode `Var(idx)` / `MVar(idx)`. Closed CLR generics that mention an in-scope type parameter (`List[T]`, `Dictionary[string, T]`) emit as honest `GenericInstantiation` blobs. Open-bearing delegate shapes (`func(T) U`) emit as a constructed `Func<!T, !U>` (or `Action<…>`) and dispatch through normal `callvirt Func`N::Invoke` MemberRefs parented at the constructed `TypeSpec`.

Constraints (`any`, `comparable`, sealed-interface bounds) round-trip as `GenericParamConstraint` rows. Variance markers (`in`/`out`) on interface type parameters are emitted as the matching `GenericParam` variance flags. C# / F# consumers see the same shape they would see from a C#-defined equivalent: `GetGenericArguments()` returns the type parameters, `GetField("Value").FieldType` returns the parameter type, and there is no `box`/`unbox.any` boundary at member access.

<span id="contributor-file-map"></span>

## Source layout

| Area | Representative paths |
| --- | --- |
| CLI driver | `src/Compiler/Program.gs` |
| Lexer/parser/syntax | `src/Core/CodeAnalysis/Syntax/` |
| Binding and symbols | `src/Core/CodeAnalysis/Binding/`, `src/Core/CodeAnalysis/Symbols/` |
| Lowering | `src/Core/CodeAnalysis/Lowering/` |
| Interactive emitted sessions | `src/Repl/Engine/EmittedSessionEngine.gs`, `src/Repl/` (gsi REPL host) |
| PE emit | `src/Core/CodeAnalysis/Emit/ReflectionMetadataEmitter.gs` |
| Portable PDB emit | `src/Core/CodeAnalysis/Emit/PortablePdbEmitter.gs` |
| SDK integration | `src/Sdk/Gsharp.NET.Sdk/` |
| Source-generator host | `src/GeneratorHost/`, `tools/gsgen/` |
| C# migration tooling | `tools/cs2gs/` |
| Language server | `src/LanguageServer/` |
