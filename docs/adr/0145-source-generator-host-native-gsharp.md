# ADR-0145: Roslyn source-generator host for native G# projects (`gsgen`)

- **Status**: Accepted (implemented — build-time; see Implementation status)
- **Date**: 2026-07-06
- **Phase**: Phase 9 — ecosystem interop
- **Related**: ADR-0027 (no Roslyn in the compiler; Roslyn in sibling tools), ADR-0115 (cs2gs translator — reused core), ADR-0142 (resx generator — LS wiring precedent), ADR-0092 (`@LibraryImport`), ADR-0143 (cs2gs generator handling — companion), ADR-0144 (partial types — hard dependency), issues [#2201](https://github.com/DavidObando/gsharp/issues/2201), [#2215](https://github.com/DavidObando/gsharp/issues/2215) (gsc-triggers-gsgen for non-MSBuild callers)

## Context

A greenfield **native** G# project (`.gsproj`) that references a NuGet package
containing a Roslyn source generator must work as a C# developer would expect:
reference `CommunityToolkit.Mvvm`, annotate a field with `@ObservableProperty`,
and the generated property exists at build time and in the editor. ADR-0143
solves the **migration** direction (cs2gs runs the C# project's generators once
and freezes their output as translated G#); this ADR solves the **ongoing,
native** direction.

The obstacle is structural: Roslyn generators consume C# **syntax trees and
semantic models** and emit C# **source**, and ADR-0027 forbids Roslyn inside
gsc. ADR-0027 explicitly permits Roslyn in *sibling tools* (cs2gs is the
precedent), so the generators must run **outside** the compiler, against a C#
**projection** of the G# program, with their output translated back to G# and
fed to gsc as ordinary source.

Two facts make this tractable:

1. **Signature/body separation (verified).** `Compilation.GlobalScope` binds
   declaration signatures and attributes (`BoundAttribute` carries the resolved
   attribute type and constant arguments) **separately** from `BindProgram`,
   which binds bodies. So a C# stub carrying only declarations — the exact input
   an attribute-driven incremental generator
   (`ForAttributeWithMetadataName`) needs — can be projected from the bound
   global scope without binding any body. User bodies that reference
   not-yet-generated members produce diagnostics *in the global scope*, so the
   projection must consume the symbol tables and **ignore** non-fatal
   diagnostics.
2. **Reusable translation core.** `Cs2Gs.Translator.TranslateDocument` already
   takes an in-memory `LoadedDocument(path, SyntaxTree, SemanticModel)` with no
   MSBuildWorkspace dependency, and `Cs2Gs.CodeModel` already references
   `src/Core` across the tools/src boundary — so translating generated C# back
   to G# reuses existing, tested code.

The generated G# parts augment user types, which requires **ADR-0144 partial
types** — a hard dependency.

## Decision

Ship a Roslyn generator **host**, `gsgen`, in the G# SDK. It projects the G#
project to C# stubs, runs the project's real Roslyn generators against them,
translates the generated C# back to G# `partial` parts under `obj/gsgen/`, and
feeds them to gsc. The same host runs at build time (MSBuild target) and, as a
persistent sidecar, in the language server.

### A. A generator host outside gsc

A new library `GSharp.GeneratorHost` (`src/GeneratorHost/`) and console tool
`gsgen` (`gsgen @file.rsp` one-shot for builds; `gsgen serve` stdio JSON-RPC for
the LS). It is published into the SDK NuGet package under `tools/gsgen/`,
mirroring how the compiler ships under `tools/compiler/`. gsc stays Roslyn-free;
all Roslyn lives in `gsgen`.

### B. Stub projection from the bound global scope

`gsgen` parses and binds the project's `.gs` `@(Compile)` items to
`BoundGlobalScope` using the project's own `ReferenceResolver` (the same
references gsc receives), then renders one C# stub document per `.gs` file:

- **Namespaces** from packages; **types** by kind (`class`/`struct`/`interface`/
  `enum`/named delegate) with accessibility, base clause, and implemented
  interfaces.
- A type is emitted `partial` in the stub **iff the user declared it `partial`
  in G# (ADR-0144)** — deliberately, so a generator's "the type must be partial"
  diagnostic reaches the developer verbatim rather than being masked.
- **Member signatures** (methods, constructors, fields, properties, events,
  indexers, generics + constraints) with **bodies elided** (`=> throw null!`).
- **Attributes** on every symbol, spelled by **fully-qualified CLR metadata
  name** (`[global::CommunityToolkit.Mvvm.ComponentModel.ObservableProperty]`),
  positional/named constant arguments rendered from bound constant values —
  this is precisely what `ForAttributeWithMetadataName` matches on. Imported
  attribute types spell from `TypeSymbol.ClrType`; user-declared types spell
  from their package + name (a new `GsToCSharpTypeSpeller` — the reverse of
  cs2gs's `CSharpTypeMapper`, which does not exist yet).
- `#nullable enable` and `#line` directives mapping each declaration back to its
  `.gs` source, so generator diagnostics resolve to G# locations for free.

G#-only surface with no C# declaration equivalent projects to its **emitted CLR
shape** (`sequence[T]` → `IEnumerable<T>`, receiver-clause extensions → static
extension containers, top-level `func`s → members of the emitted module type). A
signature type that cannot be spelled (because it references a not-yet-generated
type — the single-pass boundary, §H) degrades to `object` with a `GS9204` info.

**Tolerance rule:** projection reads the global-scope symbol tables only, never
`BindProgram`; global-scope diagnostics (including unresolved references in
bodies and initializers) are ignored. Only parse-fatal input aborts, as
`GS9201`. Every stub must re-parse error-free before generator execution; a stub
that does not is a **host bug** (`GS9202`), never a user error.

### C. Shared translation core via a translator split

`Cs2Gs.Translator` is split: the MSBuildWorkspace/`Build.Locator`-dependent
`Loading/` moves to a new `Cs2Gs.ProjectLoading` project; the pure translator
(Roslyn `SyntaxTree` → `Cs2Gs.CodeModel`, no workspace dependency) stays and is
referenced by both `Cs2Gs.Pipeline` and `GSharp.GeneratorHost`. Back-translation
of each generated C# document reuses this core, including ADR-0143's
partial-member handling (elide unimplemented hooks; keep only implementing
parts). Generated documents translate to G# `partial` parts (ADR-0144).

### D. Generated output is G# `partial` parts under `obj/gsgen/`

One deterministic `.g.gs` per generated document, named
`{GeneratorAssembly}/{GeneratorType}/{hintName}.g.gs` (sanitized, ordered by
generator FQN then hint name). These are added to `@(Compile)` for gsc and
augment user types via ADR-0144 partials. They are written only when content
differs, so timestamps — and gsc's up-to-date check — do not churn.

### E. Analyzer resolution in the Gsharp SDK

**Verified gap:** `@(Analyzer)` is never populated for a Gsharp project. NuGet's
`ResolvePackageAssets` selects analyzer assets by `ProjectLanguage`, which the
SDK sets to `Gsharp`, so `analyzers/dotnet/cs` assets are skipped; and the
`analyzers/dotnet/roslynX.Y/cs` folder multiplexing that packages like
CommunityToolkit.Mvvm rely on is driven by `$(CompilerApiVersion)`, set only by
`Microsoft.Managed.Core.targets`, which a Gsharp project never imports. Two new
SDK pieces fill the gap:

- `_GsharpResolveAnalyzers` re-invokes the SDK's own `ResolvePackageAssets` with
  `ProjectLanguage="C#"` and `CompilerApiVersion="$(GsharpCompilerApiVersion)"`
  (pinned in props to gsgen's embedded Roslyn, e.g. `roslyn4.14`) against a
  **distinct** assets-cache file, capturing its `Analyzers` output into
  `@(GsharpAnalyzer)` (unioned with user `@(Analyzer)` and ProjectReference
  analyzers). This reuses battle-tested SDK code for both asset selection and
  the `roslynX.Y` multiplexing.
- `_GsharpGenerateAnalyzerConfig` replicates the SDK's
  `GenerateMSBuildEditorConfigFile`: an `is_global` editorconfig of
  `build_property.X = value` from `@(CompilerVisibleProperty)`, seeded with the
  standard set (`RootNamespace`, `ProjectDir`, `TargetFramework`, …). Packages'
  own `CompilerVisibleProperty` items (MVVM feature switches) flow automatically.

### F. Build wiring

`_GsharpRunSourceGenerators` (`BeforeTargets="CoreCompile"`, skipped when
`@(GsharpAnalyzer)` is empty — zero cost for the currently universal
no-generator project) runs a new `GsgenTask` modeled on the existing `BuildTask`:
it writes a `.gsgen.rsp` (`/gs:`, `/analyzer:`, `/r:`, `/additionalfile:`,
`/analyzerconfig:`, `/out:`, `/rootnamespace:`) and launches `dotnet
tools/gsgen/gsgen.dll @rsp`, relaying `gsgen`'s structured diagnostic lines
through the MSBuild logger via the same regex convention `BuildTask` uses. A
stamp manifest lists every written `.g.gs`; the target's `Inputs`/`Outputs` plus
the `CoreCompileInputs.cache` idiom give correct incrementality, and `gsgen`
deletes orphaned outputs from the previous stamp. The generated files are
injected into `@(Compile)`, which `CoreCompile` picks up because target inputs
evaluate at execution time.

**Foreign `.cs` `Compile` items (issue [#2214](https://github.com/DavidObando/gsharp/issues/2214)).**
The same translation core also handles C# files that land in `@(Compile)` by
means *other* than a source generator — e.g. Nerdbank.GitVersioning's
generated `ThisAssembly.cs`. A `_GsharpPartitionForeignCompile` step (run via
`DependsOnTargets` before `_GsharpRunSourceGenerators`, so it sees items added
by earlier targets such as NBGV's) pulls every `.cs`-extension item out of
`@(Compile)` into `@(_GsharpForeignCompile)` and forwards it to `GsgenTask` as
a new `/csfile:` arg. `gsgen` treats each as a standalone "generated" document
— no C# stub, no generator run — and feeds it straight into the existing
`GeneratedDocTranslator`, which is otherwise unchanged. The resulting `.g.gs`
is folded into `@(Compile)` by the same `_GsharpIncludeGeneratedCompile` step
already used for generator output. This is the generalized alternative called
for in #2214, applying §C's shared translation core to *any* stray `.cs` file
rather than adding a narrower gsc-native `ThisAssembly` synthesis path (the
ADR-0143 §C alternative). Gated by the same `$(GsharpRunSourceGenerators)`
switch as the rest of gsgen; a no-op — same fast path as zero analyzers — when
a project has no stray `.cs` items (the common case).

**Process model — separate console tool, not an in-proc MSBuild task.** The task
assembly is `netstandard2.0` and runs inside MSBuild, where a second
version-pinned `Microsoft.CodeAnalysis` cannot safely coexist with MSBuild's own
copy, and controllable `AssemblyLoadContext`s for generator isolation are
unavailable. A separate process gives crash isolation (a hostile generator kills
only `gsgen`, surfaced as `GS9200`), matches how gsc itself runs, and shares one
binary with the LS.

**Bounded build-time reuse (issue #5039).** `GSharpUseSharedCompilation=true`
opts the SDK into a serial worker registered for one MSBuild node and build.
The default stays one-shot. The compiler and generator host share a versioned
transport, not a process or Roslyn dependency. Requests carry their working
directory, environment, arguments, and resource grant. Cancellation kills the
worker tree; only startup failures, pre-execution rejection and a busy or
stopping worker permit fallback. A worker can be busy because both tasks yield
their MSBuild node while a tool runs, so the node can start another request.
Protocol responses use a private named pipe, while ordinary stdout and stderr
retain managed, finalizer, and inherited helper diagnostics. The SDK drains
request-specific completion fences on both diagnostic streams before consuming
completion. A generator that leaves helpers running forces retirement; normal
retirement terminates the owned process group or job after flushing the
completion packet. Owner loss terminates it immediately, including during a
blocked request.

Each generation request loads fresh generators in collectible contexts and
uses a fresh driver. Immutable, content-hashed metadata images have a fixed
cache ceiling. The host reuses Roslyn input and generated trees during
back-translation, but never reuses the pre-generator G# scope as the final
scope. An empty output manifest does not bypass generation or diagnostics.
The worker checks analyzer unload probes after collection and retires if any
remain alive. Request count, idle time, retained managed memory, and working
set also bound worker lifetime. Console channel and encoding changes, including
those made by finalizers, force retirement: public writer replacement cannot
reset the runtime's private redirection state safely for another request.

### G. Language-server integration — a persistent `gsgen serve` sidecar

The LS spawns `gsgen serve` lazily per workspace (out-of-proc, chosen over
in-proc so the LS stays Roslyn-free, memory-capped, and crash-isolated). It
discovers analyzers/additional-files/config by polling the `.gsgen.rsp` next to
the existing gsc-rsp polling (`ProjectState.ReferenceSourcePath` pattern). On a
`.gs` `didChange`, `ProjectState` marks generated docs dirty and the sidecar
client schedules a **debounced (~500 ms trailing)** regeneration from the
in-memory buffers; on completion it swaps the generated-tree layer into the
project compilation, invalidates, and fires the existing diagnostic-refresh.
Completion, hover, and go-to-definition see generated members because the
generated trees are ordinary members of the compilation; the files are also
written to `obj/gsgen/` so navigation targets exist on disk (the resx
`HandleResxFileChange` precedent). Staleness is **last-good-wins** (matching
Roslyn IDE behavior); a failed run keeps the previous output and never degrades
user-code diagnostics. The sidecar restarts with backoff; three strikes disable
generators for the session with a status notification.

### H. Single-pass semantics and the fidelity boundary

Generators see only user declarations (as stubs) — never each other's output,
exactly as in csc. Generated G# augments user types via ADR-0144 partials; user
**bodies** referencing generated members bind only in gsc's final compile. The
one divergence from csc: a user **signature** referencing a generated *type*
degrades in the stub (§B) and may reduce what attribute-driven generators match
— documented via `GS9204`.

- **Works (v1 contract):** attribute-driven, declaration-based incremental
  generators — CommunityToolkit.Mvvm, System.Text.Json source generation,
  `GeneratedRegex`, `LibraryImport` (complementing ADR-0092), strongly-typed-ID
  and mapper generators. This is the dominant modern pattern.
- **Degraded / unsupported:** generators inspecting method **bodies** or
  C#-syntax trivia (stubs have no bodies), generators keying on C#-only syntax
  shapes, interceptors and other csc-only hooks, VB generators.
- **Discoverability:** `gsgen` was to emit a per-build summary (generators
  discovered, run, skipped, crashed, documents produced), plus `GS9206` info
  when a generator produced zero output while its triggering attribute appears
  in user code, and per-document back-translation gaps (reusing cs2gs triage
  records). Host/generator diagnostics use `GS9200`–`GS9219` (verified free).
  As built (2026-09-24):
  - emitted: `GS9200` non-structured exit, `GS9203` generator threw or failed
    to load, `GS9204` unspellable signature type, `GS9207` a note about the
    invocation (an ignored or malformed argument), and `GS9208` a generated
    implementing part that cannot take its declaring part's header (see the
    2026-09-24 amendment);
  - reserved, not emitted: `GS9201` parse-fatal input, `GS9202` stub re-parse
    failure (host bug), `GS9205` analyzer load failure (reported as `GS9203`),
    `GS9206` generator matched nothing.

  The per-build summary and a back-translation-gap diagnostic are not
  implemented; a back-translation gap surfaces as a gsc error in the
  generated `.g.gs`. The diagnostics references (`docs/diagnostics.md`) list
  the same assignments.

### I. Determinism contract

Stub rendering, hint-name mapping, and translation are pure functions of the
bound scope; outputs are byte-identical run to run and written only when
changed. In `serve` mode the `GeneratorDriver` is retained between runs so
Roslyn's incremental caching applies when per-file stub trees are unchanged
(stubs are rendered per file to preserve this).

### J. Non-MSBuild callers: gsc's own `/analyzer:` flag (issue #2215)

§F's `_GsharpRunSourceGenerators` only fires from MSBuild, so any caller that
invokes gsc directly — the cs2gs migration pipeline's compile stage, tests, a
hand-rolled build script — got no generator output at all, even when it already
knew the project's resolved analyzer assembly paths. Rather than teach every
such caller to shell out to `gsgen` itself and stitch the result into its own
gsc invocation, gsc grew a repeatable `/analyzer:<path>` flag: when one or more
are supplied, gsc — still Roslyn-free itself, per ADR-0027 — spawns `gsgen` as
a sibling process (mirroring exactly what `GsgenTask` does: a `.gsgen.rsp` +
`dotnet gsgen.dll @rsp`), waits for it to write its `.g.gs` set, and folds that
output into the same compilation as the user's own `.gs` files. An optional
`/gsgentool:<path>` pins the `gsgen.dll` to invoke (falls back to
`../gsgen/gsgen.dll` relative to the running `gsc.dll`'s directory — no `PATH`
lookup); this matters for a dev-tree layout where `gsc.dll` and `gsgen.dll` are
not sibling build outputs, unlike the packaged SDK layout under `tools/`. `/analyzer:` is
gsc's only new input; **resolving** which analyzers apply (§E's `ProjectLanguage=C#`
NuGet dance) is still the caller's job — the caller passes already-resolved
paths, gsc's job is only "spawn gsgen against these, then compile the result."
When `/analyzer:` is absent (the overwhelmingly common case — every existing
gsc invocation), gsc does not spawn a process at all: a single flag check before
its normal compile path, the same fast-path-guard discipline as §F's
`@(GsharpAnalyzer)`-empty skip and #2214's stray-`.cs` skip.

This also fixed a latent gap in `gsgen` itself, exposed only once a caller other
than the SDK's fully-resolved-reference-closure `GsgenTask` invoked it: the C#
stub compilation `GsgenProgram.BuildMetadataReferences` builds for generator
execution (§B) had no fallback to the host's trusted-platform-assembly set when
`/r:` was sparse or absent, unlike `ReferenceResolver.WithReferences` (used for
G# binding), which already falls back. A minimal `/analyzer:`-only gsc
invocation therefore produced a stub with too few — sometimes zero — references,
silently breaking every `ForAttributeWithMetadataName` match (even
`System.ObsoleteAttribute` failed to resolve). Fixed by exposing
`ReferenceResolver.HostTrustedPlatformAssemblyPaths()` and using it as the same
fallback in `BuildMetadataReferences`.

**cs2gs wiring.** `Cs2Gs.ProjectLoading.CSharpProjectLoader` now also resolves a
loaded project's own `<Analyzer>` reference paths
(`Project.AnalyzerReferences`), and `TranslateStage` forwards the **primary**
app's own paths (not a referenced sibling project's — a sibling's generators
already ran in its own migration run) into `StageExecutionContext`, which
`CompileStage` passes to `GscInvoker.Compile` as `/analyzer:`/`/gsgentool:`.
Two subtleties fell out of wiring this up against a real generator, both fixed
in the shared `Cs2Gs.Translator` core (so they benefit every caller, not just
this one):

- `CSharpProjectLoader.BuildDocuments` already excludes a generator-produced C#
  document from translation (it recognizes the standard `<auto-generated>`
  header / `obj`-directory location — the same heuristic that already skips
  Designer.cs-style codegen). But the **symbol-level** partial-parts merge
  `CSharpToGSharpTranslator` performs for issue #1910 (merging every C#
  `partial` fragment of a type into one G# declaration) walks
  `INamedTypeSymbol.DeclaringSyntaxReferences` across the **whole compilation**,
  which still includes that excluded document's syntax — so the excluded
  generator's members were silently merged in anyway, duplicating whatever
  gsc's own `/analyzer:`-triggered gsgen run adds afterward (`GS0102`). Fixed by
  a new optional `retainedFilePaths` filter on `CSharpToGSharpTranslator`: when
  supplied (cs2gs passes the project's own kept `Documents`), only declaring
  parts from files still in that set are merged; a type left with fewer than
  two eligible parts is no longer treated as "partial" for merge purposes.
- The merged G# type's `partial` modifier itself is dropped by the default
  cs2gs merge policy (issue #1910: cs2gs owns every fragment, so the merged
  result is a complete, non-partial type). That is wrong when a *real*
  additional fragment is still coming from gsc's own gsgen run: gsc requires
  every fragment of a merged type to carry `partial` (exactly as C#/G# do), so
  the translated type must stay `partial` too. Fixed by a new
  `markMergedTypePartial` flag, set only when the project has analyzer
  references, so every other translation is byte-for-byte unchanged.

At issue #2215's delivery, both were opt-in (null/`false` by default) and
exercised only when a project had analyzer references, so the ADR-0143
cs2gs-migration default behavior for no-generator projects was untouched.

Issue #3410 later made `preservePartialParts` the cs2gs default for all
projects: each retained source file now emits its own G# `partial` declaration,
and the compiler merges those declarations. `retainedFilePaths` still excludes
generator-produced declarations from source-part ownership decisions;
`markMergedTypePartial` remains available only to callers that explicitly
select the legacy `preservePartialParts: false` merge mode.

## Implementation status


Delivered (build-time path proven end-to-end with a real `dotnet build` — a
`.gsproj` referencing CommunityToolkit.Mvvm resolves the generator, runs it, and
gsc consumes the emitted `.g.gs`):

- **Engine** — `tools/gsgen/GSharp.GeneratorHost`: `GsToCSharpTypeSpeller` +
  `GsStubRenderer`/`GsToCSharpProjection` (§B), `GeneratorRunner` driving
  `CSharpGeneratorDriver` with crash isolation and an `AnalyzerFileReference`
  loader (§H), `GeneratedDocTranslator` back-translation, and the
  `GeneratorHostRunner` facade. The reused translator gained a
  `preservePartialParts` mode so each generated part becomes a standalone G#
  `partial` part, plus partial-**method** elision (ADR-0143 §D) for hook methods
  G# cannot express.
- **`gsgen` CLI** (§A) — `tools/gsgen/Gsgen.Cli` (`gsgen @file.rsp`), diagnostics
  in gsc's line format.
- **SDK wiring** (§E/§F) — `GsgenTask`, `_GsharpResolveAnalyzers` (the
  `ResolvePackageAssets` re-invocation with `ProjectLanguage=C#` +
  `$(GsharpCompilerApiVersion)` — the fix that makes a `.gsproj`'s generators
  resolve at all), `_GsharpRunSourceGenerators` before `CoreCompile`, and
  `PackGsgen` packaging under `tools/gsgen/`.
- **Translator split** (§C) — `Cs2Gs.ProjectLoading` extracted so the shipped
  tool doesn't carry MSBuildWorkspace/Build.Locator.
- **Language server** (§G, partial) — generated `obj/**/gsgen/*.g.gs` are
  surfaced to the LS compilation and watched, so generated members resolve in the
  editor after a build.
- **Foreign `.cs` translation** (§F, issue #2214) — `_GsharpPartitionForeignCompile`,
  `GsgenTask.ForeignCompile`/`/csfile:`, and `GsgenProgram.TranslateForeignCSharp`
  route any stray `.cs` `Compile` item (e.g. Nerdbank.GitVersioning's
  `ThisAssembly.cs`) through the same translator, verified end-to-end via
  `e2etests/foreign-cs-e2e.sh` against `samples/ForeignCompile`.
- **Non-MSBuild callers** (§J, issue #2215) — gsc's `/analyzer:`/`/gsgentool:`
  flags and sibling-process `gsgen` invocation, the `BuildMetadataReferences`
  host-TPA-fallback fix, and the cs2gs `TranslateStage`/`CompileStage`/
  `GscInvoker` wiring (with the two `CSharpToGSharpTranslator` fixes —
  `retainedFilePaths` and `markMergedTypePartial` — needed to avoid duplicating
  a generator's output), verified via `test/Compiler.Tests/Issue2215AnalyzerFlagTests.cs`
  and `tools/cs2gs/Cs2Gs.Tests/Issue2215AnalyzerReferenceTests.cs`.
- **`AdditionalText` + `AnalyzerConfigOptions` forwarding** (§C, issue #2223) —
  file/options-driven generators (Avalonia's XAML name generator that
  materializes `InitializeComponent` from `.axaml`, the archetype) now receive
  their non-source inputs and MSBuild options. `GeneratorRunner`/
  `GeneratorHostRunner` pass an `AdditionalText` set and an
  `AnalyzerConfigOptionsProvider` (`HostAdditionalText` +
  `HostAnalyzerConfigOptionsProvider`, surfacing per-file
  `build_metadata.AdditionalFiles.*` — e.g. `SourceItemGroup=AvaloniaXaml` — and
  project-wide `build_property.*`) to `CSharpGeneratorDriver.Create`. Plumbed
  through the `gsgen` CLI (`/additionalfile:<path[;key=value]>`,
  `/globaloption:<key>=<value>`), gsc's forwarding of the same flags into its
  `SpawnGsgen` response file, the SDK's `GsgenTask`/targets (forwarding
  `@(AdditionalFiles)` + a `build_property.*` global-option set), and the cs2gs
  migrate path (`CSharpProjectLoader` discovers `@(AdditionalFiles)` + `.axaml`;
  `TranslateStage`/`CompileStage`/`GscInvoker` forward them). Generator-agnostic:
  Avalonia is merely the first consumer. Verified via
  `tools/gsgen/GSharp.GeneratorHost.Tests/AdditionalTextGeneratorTests.cs` and
  `GsgenArgsAdditionalFilesTests.cs`.
- **`@(AdditionalFiles)` population for a native `.gsproj`** (issue #2294) —
  the §C forwarding above assumes `@(AdditionalFiles)` is already populated by
  the time `_GsharpRunSourceGenerators` runs, which csc-oriented packages don't
  all guarantee the same way. `CompilerVisibleProperty`/`CompilerVisibleItemMetadata`
  are plain `ItemGroup`s and work unconditionally (CommunityToolkit.Mvvm's
  feature-switch wiring), but `Avalonia.Generators.props`' `_InjectAdditionalFiles`
  target — the step that actually copies `@(AvaloniaXaml)` into
  `@(AdditionalFiles)` — is declared `BeforeTargets="GenerateMSBuildEditorConfigFileShouldRun"`,
  a target only defined by `Microsoft.Managed.Core.targets` (imported solely by
  C#/VB `Microsoft.NET.Sdk` projects, never by Gsharp's). MSBuild silently
  no-ops a `BeforeTargets` reference to a nonexistent target name, so that
  injection never ran for a `.gsproj` and `@(AdditionalFiles)` reached gsgen
  empty — even though every other link (§C's `HostAdditionalText`/
  `HostAnalyzerConfigOptionsProvider`, `SourceItemGroup` propagation) was
  already correct and tested. Fixed generically, not as an Avalonia special
  case: `Gsharp.NET.Core.Sdk.targets` now declares a no-op
  `GenerateMSBuildEditorConfigFileShouldRun` target and adds it to
  `_GsharpRunSourceGenerators`'s `DependsOnTargets`, so *any* package using this
  common csc extensibility point to inject `@(AdditionalFiles)` now works under
  the Gsharp SDK too. Pinned by
  `test/Sdk.Tests/SdkLayoutTests.cs::Core_Targets_Declares_GenerateMSBuildEditorConfigFileShouldRun_Hook`.
  This is the first instance of a broader pattern worth watching: packages that
  hook standard `Microsoft.Managed.Core.targets`/`Microsoft.Common.CurrentVersion.targets`
  target names (rather than plain properties/items) silently no-op under a
  from-scratch SDK unless that target name is also defined here. The
  Nerdbank.GitVersioning gap below is the same family of issue from the other
  direction (a `$(Language)` property gate instead of a missing target name).
- **Avalonia runtime XAML (`CompileAvaloniaXaml`)** — the post-compile IL-rewrite
  task that makes compiled XAML load at runtime needs *no* new host/SDK code: the
  G# SDK imports `Microsoft.NET.Sdk` and its `CoreCompile` emits the assembly at
  the standard `$(IntermediateOutputPath)$(TargetName)$(TargetExt)`
  (`@(IntermediateAssembly)`) path, so Avalonia's package targets — which hook the
  standard `AfterCompile`/`AfterTargets="CoreCompile"` chain and operate on the
  emitted PE + `@(AvaloniaResource)` items via Mono.Cecil — run against gsc's
  output exactly as they would against csc's. Requires validation against the
  real Oahu Avalonia corpus.

Follow-ups (not in the initial delivery):

- **Back-translation fidelity for CommunityToolkit.Mvvm** — its generated code
  currently trips genuine cs2gs/gsc gaps, filed as: gsc static access through a
  fully-qualified generic type (`GS0157`,
  [#2209](https://github.com/DavidObando/gsharp/issues/2209)); gsc unqualified
  call to a method inherited from an imported base (`GS0130`,
  [#2210](https://github.com/DavidObando/gsharp/issues/2210)); cs2gs
  back-translation emitting short type/enum names without imports
  (`GS0113`/`GS0157`/`GS0202`,
  [#2211](https://github.com/DavidObando/gsharp/issues/2211)). These are the §H
  fidelity boundary; generators whose output gsc can already compile (verified
  via the host's end-to-end test) work fully.
- **Live in-editor regeneration** — the out-of-proc `gsgen serve` sidecar that
  re-runs generators on keystroke (§G). The delivered LS slice covers post-build
  visibility; `serve` mode is deferred.
- **Real Nerdbank.GitVersioning wiring** — NBGV's own MSBuild target
  (`GenerateAssemblyNBGVVersionInfo`) only fires when `$(Language)` is a
  language it recognizes (`C#`, `VB`, `F#`); a `.gsproj`'s `<Language>Gsharp</Language>`
  doesn't match, so NBGV emits no `ThisAssembly.cs` at all in a native G#
  project today — a separate, pre-existing NBGV/SDK gap, not fixed here.
  #2214's translation mechanism is verified against a synthetic stand-in file
  (`samples/ForeignCompile/ThisAssembly.cs`) with NBGV's exact shape; making
  NBGV itself fire for `Language=Gsharp` needs its own follow-up.

### Amendment (2026-09-24): generated partial-method implementing parts

ADR-0192 follow-on 2 makes gsgen supply the implementing part of a G#
partial method whose declaring part the user wrote, such as
`@GeneratedRegex(...) private partial func Digits() Regex;` in a `shared`
block. Three rules extend §B–§D:

- **Implementing parts.** The stub renders a lone G# declaring part as a C#
  partial method definition. A generated implementation of it translates to a
  G# implementing part (`partial func` with its body, cs2gs's
  `emitGeneratedImplementingParts`), which gsc pairs with the declaring part
  (ADR-0192).
- **One unit per namespace.** A generated document that declares several
  namespaces is split into one `.g.gs` per namespace, the way `cs2gs migrate`'s
  repository layout splits a source file (`TranslateStage`, `packageFilter`).
  The first unit, with the fewest dots in its namespace, keeps the hint-name
  file. It also takes the document's global-namespace declarations (and any
  top-level statements), which the unsplit translation hoisted into a package
  too; without that they would match no unit and vanish. Each other unit is
  written to `{hint}.{Package_With_Underscores}.g.gs`. When a generator hint
  name already owns that file, the split unit gets a `.split` marker instead
  (`{hint}.{Package}.split.g.gs`), so the plain name never depends on write
  order.
  Translated as one unit, the Regex generator's file put its helper types
  (`Digits_0`, `Utilities`, `RunnerFactory`, the `IndexOfAny*` extension
  funcs) in the user's package, where a user type named `Utilities` collided
  with them (GS0102). Split, they stay in
  `System.Text.RegularExpressions.Generated`, and the user-package unit reaches
  them through an ordinary import. The generator declares them `file` types.
  G# has no file scope, so they become `internal` types of that separate
  package: invisible outside the assembly and out of the user's namespace.
  Several user packages that use the generator share one helper package,
  because the generator emits one `Generated` namespace. The split also
  applies to foreign C# `Compile` items (issue #2214).
- **Header copying.** gsc pairs the parts by comparing header text (GS0611,
  and the parameter-type grouping key), but the implementing part is spelled
  from the generated C#: `Regex` where the user wrote
  `System.Text.RegularExpressions.Regex`, `int32` where the user wrote `int`.
  So gsgen re-spells each implementing part's header with its declaring
  part's own text, from the first modifier through the return type. The
  renderer records each lone declaring part it offered, and
  `ImplementingPartHeaders` finds both headers with gsc's own parser. The two
  parts are matched by package, top-level type, name and parameter count.
  Method annotations and the body are kept, because gsc unions annotations
  and each part keeps its own. The user file's namespace imports, and any
  alias import the header names, are added to the `.g.gs` so the copied
  header binds.

  The header is left as generated, and `GS9208` is reported at the declaring
  part, when:
  - a parameter name differs, because the body refers to the generated
    names and copying the header would rebind it to other parameters; or
  - an alias the header needs is already bound to a different target in the
    `.g.gs`: by the generated code, or by another user file whose declaring
    part's header was copied into the same `.g.gs`. A partial class split
    across files that alias one name differently hits this, because a `.g.gs`
    has one import scope. The message names both sources.

  gsc then reports the two parts as mismatched, so nothing pairs silently.

  Limits:
  - Overloads with the same name and parameter count in one type are not told
    apart, so their headers stay as generated.
  - A copied namespace import can make a name in the generated body
    ambiguous. gsc reports that as an error; it is never silently bound.
  - Conflicting aliases across a partial class's files are reported, not
    resolved (for example by qualifying the alias target in the copied
    header).

## Consequences

- Positive: native `.gsproj` projects get the C# generator experience — build
  and editor — for the dominant attribute-driven generator category, with no
  per-generator code.
- Positive: one host binary backs both builds and the LS, so their behavior is
  definitionally identical, and it reuses the cs2gs translator and ADR-0143
  partial-member rules rather than duplicating them.
- Neutral: generated output lives under `obj/gsgen/` (gitignored by convention),
  navigable but not user-edited.
- Negative: the SDK gains a second `ResolvePackageAssets` invocation with a
  divergent `ProjectLanguage` — unconventional and exposed to SDK-version drift;
  it must be e2e-covered on every SDK bump. `gsgen`'s pinned Roslyn version
  bounds which generator packages can load (a load failure is `GS9203`).
  For .NET 11 targeting-pack generators, pin a Roslyn assembly version at least
  as new as the pack's references; the .NET 11 ASP.NET Core generators reference
  Microsoft.CodeAnalysis 5.11 (issue #6593). The host uses Roslyn
  5.12 to load those assemblies. Keep this pin in gsgen and its direct test
  consumers; standalone cs2gs keeps its Roslyn 5.6 contract. Roslyn 5.12
  adds a `params ImmutableArray<TKind>` registration overload, which cs2gs
  does not classify as a params array. This fixes discovery only; the declaration
  projection elides method bodies. ADR-0237 adds the invocation projection that
  lets invocation-driven generators see `MapGet` calls (issue #6605).
- Negative: LS regeneration rebuilds the stub compilation per debounced edit;
  large projects may need save-only triggering if per-keystroke is too hot.
- Constraint: depends on ADR-0144 partial types (generated parts augment user
  types) and ADR-0143 (shared partial-member handling); the e2e fixture cannot
  land until both do.

## Scope limitation (explicitly out of scope)

Generators inspecting method bodies, C#-syntax shapes, or csc-only hooks
(interceptors) are not supported — the stub carries declarations only. This is a
deliberate boundary: a generator that needs more fails loudly, through its own
diagnostics, `GS9203`, or gsc errors in the generated `.g.gs`, not through a
silent degradation.

## Alternatives considered

- **In-proc MSBuild task hosting Roslyn.** Rejected: cannot safely load a
  second pinned `Microsoft.CodeAnalysis` beside MSBuild's, lacks controllable
  ALCs on netstandard2.0, and a generator crash would take down the build node.
- **Bespoke `project.assets.json` analyzer walker.** Rejected in favor of
  re-invoking the SDK's `ResolvePackageAssets`: more code, and it would drift
  from NuGet's asset-selection and `roslynX.Y`-multiplexing semantics.
- **In-proc LS generator hosting.** Rejected: adds Roslyn + the translator to
  the LS working set (fighting ADR-0107 cold-start goals) and couples a
  generator crash to every LS feature. The out-of-proc sidecar is restartable
  and memory-capped.
- **Teach gsc to run generators directly.** Rejected: violates ADR-0027's "no
  Roslyn in the compiler" boundary outright.
- **Compile a C# shadow assembly and reference it.** Rejected for
  member-augmenting generators: MVVM's generated members belong *on the user's
  types*, which a separate metadata assembly cannot provide — the same reason
  ADR-0143 translates rather than referencing metadata.
