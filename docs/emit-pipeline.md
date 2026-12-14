# Emit pipeline

GSharp has one execution backend. The emit pipeline produces managed PEs — written to disk by `dotnet build`/`gsc /out:`, or loaded straight from memory by the in-process drivers ([ADR-0156](adr/0156-gsi-emit-to-memory-execution.md)) — and it is the execution path for every driver, including the interactive REPL. ADR-0156 Phase 3c removed the legacy tree-walking evaluator and `Compilation.Evaluate`.

```
.gs source ──► Lexer ──► Parser ──► Syntax tree
                                       │
                                       ▼
                                     Binder ──► BoundProgram
                                       │
                                       ▼
                                    Lowerer ──► BoundProgram (lowered)
                                       │
                                       ▼
                          ReflectionMetadataEmitter ──► PE stream
                                       │
                                       ▼
                          gsc.dll writes <name>.dll + .runtimeconfig.json
                                       │
                                       ▼
                          MSBuild (via Gsharp.NET.Sdk) wraps the whole thing
```

## Components

| Layer | Type | Responsibility |
| --- | --- | --- |
| Syntax | `GSharp.Core.CodeAnalysis.Syntax.*` | Tokenization + parsing into a tree of `SyntaxNode`s. |
| Binding | `Binder`, `BoundScope`, `BoundProgram` | Resolve names, type-check, lower, synthesize a top-level entry-point method (C# 9-style). |
| Emit | `ReflectionMetadataEmitter` | Walk the lowered `BoundProgram` and write a PE using `System.Reflection.Metadata.Ecma335` directly — no Roslyn dependency at runtime. |
| Compiler driver | `gsc` (`src/Compiler`) | Parse command-line args (`/out`, `/r`, `/target`, `/targetframework`, response files), produce the PE, and write `<name>.runtimeconfig.json` for executable outputs. |
| MSBuild SDK | `Gsharp.NET.Sdk` | Wire `CoreCompile` into `Microsoft.NET.Sdk` so `.gsproj` files participate in the standard build pipeline. The SDK's task DLL is `netstandard2.0`; the compiler payload is `net10.0` invoked as `dotnet gsc.dll`. |

Field planning reserves each aggregate field's token before any method body is emitted.
Early interface bodies can therefore reference fields on later types without changing metadata order.
Reserved tokens stay separate from emitted fields so backing-field emission still identifies duplicate storage.
Generic field references retain their constructed `TypeSpec` owner (ADR-0087).

## Side-effect spilling

The general `SideEffectSpiller` lowering pass (`src/Core/CodeAnalysis/Lowering/SideEffectSpiller.gs`) runs after interpolated-string lowering and before the async / iterator state-machine rewriters. For each bound-tree context that the emit pipeline historically re-evaluated more than once — currently `BoundIndexAssignmentExpression`, `BoundClrIndexAssignmentExpression`, `BoundPropertyAssignmentExpression`, and `BoundClrPropertyAssignmentExpression` — it spills every side-effecting sub-expression (per `SideEffectAnalyzer.HasObservableSideEffect`) into a fresh local inside a `BoundBlockExpression` wrapper, then substitutes a variable read for the original sub-expression. The emit phase therefore sees only `BoundVariableExpression` reads in the duplicating positions, eliminating an entire class of bugs (issue #452 — covers P0-1, P1-1, P1-2, P1-12). Expressions classified as pure (literals, variable reads, conversions of pure operands, pure binary / unary, field / tuple access of pure receivers, `len`/`cap` of pure operands) are left untouched; everything else is conservatively spilled.

## Async / iterator lowering pipeline

Async methods, async lambdas, sync iterators (`sequence[T]`), and async iterators (`IAsyncEnumerable[T]`) require a state-machine transformation before IL emission. This lowering runs inside `Compilation.LowerForEmit`, after binding and before `EmitAssembly`. The entry point is `AsyncStateMachineRewriter.Rewrite` (for async methods/lambdas) or the sibling `IteratorRewriter` / `AsyncIteratorRewriter` (for sync/async iterators respectively).

### Pass ordering (async methods and async lambdas)

Inside `AsyncStateMachineRewriter.Rewrite`, the bound body is transformed through a fixed sequence of passes:

1. **`AsyncExceptionHandlerRewriter`** — rewrites `try`/`catch`/`finally` blocks containing `await` into a form the state machine can resume into (spec §8).
2. **`SpillSequenceSpiller`** — lifts `await` expressions out of compound sub-expressions into spill-sequence temporaries, ensuring each await is at statement level.
3. **`RefInitializationHoister`** — decomposes `ref` locals that span await points into addressable fields.
4. **`AsyncCaptureWalker`** — walks the rewritten body to compute the hoist set (locals and parameters that live across await points).
5. **State-machine rewriter** — synthesizes the `IAsyncStateMachine` struct, builder field, state field, hoisted-local fields, and the `MoveNext()` body. The **MoveNext body rewriter** is a sub-pass that converts each `await` into a yield/resume pair with state transitions, and inserts sequence-point markers.

Method-wide cleanup creates nested protected regions before this pipeline.
Definite-assignment analysis reuses diagnostics-free region probes through its
per-analysis cache (#5287). This also prevents exponential work for many
method-wide `using` bindings (#5258); it does not flatten their cleanup scopes.
Opt-in `CompilationMeasurements` counters `definite-assignment.region-analyses`
and `definite-assignment.region-replays` distinguish actual analyses from reused probes.

Task-observable functions use `AsyncTaskMethodBuilder` (generic when needed). An explicit `async func ... void` uses `AsyncVoidMethodBuilder`, emits a CLR `void` kickoff method, and has no builder `Task` property; omitted-return `async func ...` continues to emit `Task`.

### Sync and async iterators

`IteratorRewriter` (sync) and `AsyncIteratorRewriter` (async) run as siblings of the async-state-machine rewriter in `LowerForEmit`. They produce **class** state machines (not structs) because the iterator object serves as both `IEnumerable[T]` and `IEnumerator[T]` for the first enumeration. Each `yield` statement becomes a `current = value; state = K; return true` transition in the generated `MoveNext()`.

### Sequence-point markers

The MoveNext body rewriter inserts `AwaitYieldPoint` (before suspending) and `AwaitResumePoint` (at the resume label) markers. Today these emit as single `nop` IL bytes — placeholders for a future PDB writer that will map them to source-level sequence points for debugger step-through.

### Nested-type layout

All synthesized state-machine types nest privately inside their kickoff method's declaring type, following the Roslyn convention for debugger and reflection discovery:

- Top-level functions: state machine nests inside `<Program>`.
- Lambdas with captures: state machine nests inside the closure class.

The typedef ordering within the module is:

```
<Module>
├── Interfaces
├── Classes
│   ├── <Program>
│   │   └── <async-method-SM>d__N (struct, nested)
│   ├── SyncIterator_SM (class, nested in declaring type)
│   └── AsyncIterator_SM (class, nested in declaring type)
├── Structs
│   └── (async-lambda struct SMs nested in closure class)
└── Nested SMs follow their enclosing type's row
```

### Design references

- [ADR-0023](adr/0023-async-state-machine.md) — async state-machine strategy and implementation summary.
- [ADR-0040](adr/0040-sequence-type-and-yield.md) — `sequence[T]` type alias and `yield` statement.
- [ADR-0232](adr/0232-runtime-async-emission.md) — proposed opt-in `.NET 11` Runtime Async emission design (`MethodImplAttributes.Async` / `AsyncHelpers`).

## Portable PDB / debug-info pipeline

When `/debug` is on, `ReflectionMetadataEmitter` collaborates with a sibling
`PortablePdbEmitter` (`src/Core/CodeAnalysis/Emit/PortablePdbEmitter.gs`) to
produce standards-conformant [Portable PDB](https://github.com/dotnet/runtime/blob/main/docs/design/specs/PortablePdb-Metadata.md)
symbols alongside the PE. Both emitters share the same `MetadataBuilder`
contract, so the PE and PDB tables stay token-synchronised without an
intermediate model.

```
BoundProgram (lowered) ─► ReflectionMetadataEmitter ─┐
                                                     ├─► PE stream
                                                     │   + DebugDirectory
                                                     ▼   (CodeView + PdbChecksum + Reproducible + EmbeddedPortablePdb)
                          PortablePdbEmitter ──► PDB stream (sidecar or embedded)
```

The PDB writer is invoked by `Compilation.EmitAssembly` whenever
`DebugInformation.Format` is `Portable` or `Embedded`:

1. **Document table** — `PortablePdbEmitter.GetOrAddDocument(SyntaxTree)`
   deduplicates `Document` rows by normalised path and stamps each one with
   GSharp's language GUID (`4F4D7B6A-0E33-4C2E-A3D7-2E5F8B7F9C00`) and a
   SHA-256 of the source bytes.
2. **MethodDebugInformation** — `RecordMethod` captures per-method sequence
   points, the local-variable list (with compiler-generated locals tagged
   `DebuggerHidden`), the IL uint8-size, and the `StandAloneSignature` token
   for the local signature.
3. **LocalScope / LocalVariable / ImportScope** — emitted from the per-method
   data captured above. Today the lowering flattens nested blocks, so each
   method gets a single root `LocalScope` covering its full IL length;
   per-`import` scopes follow once the binder exposes the resolved import
   set on the symbol model.
4. **CustomDebugInformation** — `EmbeddedSource`, `SourceLink`, and
   `CompilationOptions` rows are emitted according to the `/embed`,
   `/sourcelink:` and (always-on) compilation-options policies documented in
   [`debug-info.md`](debug-info.md).
5. **Serialize** — `PortablePdbEmitter.Serialize` returns the assembled PDB
   blob and its `BlobContentId`. `ReflectionMetadataEmitter` wires that
   `ContentId` into the PE's `IMAGE_DIRECTORY_ENTRY_DEBUG` via
   `DebugDirectoryBuilder` so the in-PE `CodeView.Guid` matches the PDB
   metadata header's `Id` field.

The full surface — language GUID, `CustomDebugInformation` kinds, sequence-
point semantics, PE debug-directory entries, compiler flags, and SDK
property mapping — is the subject of [`docs/debug-info.md`](debug-info.md).
The end-to-end policy decisions (embed-by-default, SHA-256, deterministic
content id) are recorded in
[ADR-0048](adr/0048-portable-pdb-emit.md).

## Entry-point synthesis

GSharp supports C# 9-style top-level statements. The binder lowers a file's top-level statements into a single hidden `MethodSymbol` (logically `<TopLevel>$.<Main>$(string[] args)`). The emitter marks that method as the assembly entry point. An explicit `func Main()` is supported and takes precedence; mixing both in the same compilation is an error. See [`Gsharp-design-v0.1.md`](../design/Gsharp-design-v0.1.md) for the language-level contract.

## Cross-TFM emit

The emitter is hosted in `gsc.dll`, which itself targets `net10.0`. Without special care, every emitted assembly would reference `System.Private.CoreLib, Version=10.0.0.0` regardless of the requested `TargetFramework`, and any non-net10.0 output would fail to load with `FileNotFoundException`.

To produce assemblies that match the requested TFM, the compiler routes reference assemblies through `ReferenceResolver`:

- `ReferenceResolver.WithReferences(paths)` loads the user-supplied reference assemblies into an isolated `System.Reflection.MetadataLoadContext`. The gsc host's trusted-platform-assembly list is appended as a *fallback* — user paths come first in the `PathAssemblyResolver`, so target-ref-pack BCL assemblies (`System.Runtime.dll`, `System.Console.dll`, etc.) shadow the host copies.
- `Type` instances handed back from the resolver carry the target framework's assembly identities (e.g. `System.Console, Version=8.0.0.0` for a `net8.0` build).
- `ReferenceResolver.GetCoreType("System.Object")` / `"System.String"` is the entry-point the emitter uses to seed primitive type references, rather than calling `typeof(object)` / `typeof(string)` which would bind to the gsc host's `System.Private.CoreLib`.
- `ClrTypeUtilities.AreSame` and `ClrTypeUtilities.IsAssignableByName` compare `Type`s by `FullName` so the binder and emitter work even when types come from different reflection contexts. Reference-equality (`==`) and `Type.IsAssignableFrom` only work within a single context.

The end-to-end correctness of this pipeline is gated by [`e2etests/multitarget-e2e.sh`](../e2etests/multitarget-e2e.sh), which builds and runs the HelloWorld sample for every TFM in `TARGET_FRAMEWORKS` and asserts the expected stdout.

## Where Roslyn fits in

The compiler is itself written in G# and builds with the previous released compiler (see [`self-host-bootstrap.md`](self-host-bootstrap.md)). The emit path does **not** depend on Roslyn — `ReflectionMetadataEmitter` writes PE bytes directly via `System.Reflection.Metadata`, and v1.0 ships on this path. [ADR-0027](adr/0027-roslyn-fork-decision.md) records the decision to close the Roslyn-fork track (issue #51) as `wontfix` for v1.0; NuGet-distributable libraries and full cross-language debugger support (Portable PDB, Source Link, embedded sources) are delivered by extending the bespoke emitter rather than by adopting Roslyn. The vendored Roslyn submodule that previously lived at `src/Roslyn` and the dependent `src/CodeAnalysis/` stub project were removed in the follow-up PR called out by ADR-0027; the fork repo (`DavidObando/gsharp-roslyn`) is preserved out-of-tree in case any of the four triggers in issue #51 (analyzer `ISymbol` interop, shared Roslyn workspaces, in-GSharp source generators, shared metadata-import at scale) materialises post-v1.0.

## Unified emitted execution

Since [ADR-0156](adr/0156-gsi-emit-to-memory-execution.md), the emitted pipeline has become the execution backend for every driver — `gsc`, `gsi <file>` (Phase 1), and the interactive REPL (Phases 2–3a). Phase 3c deleted the in-process evaluator, its command-line escape hatch, and `Compilation.Evaluate`; all execution now continues from the shared `Binder`, `BoundProgram`, and lowering stages into the emitter.

## File map

| Path | What lives there |
| --- | --- |
| `src/Core/CodeAnalysis/Emit/ReflectionMetadataEmitter.gs` | PE emitter. |
| `src/Core/CodeAnalysis/Emit/PortablePdbEmitter.gs` | Portable PDB emitter (Document, MethodDebugInformation, LocalScope, CustomDebugInformation). |
| `src/Core/CodeAnalysis/Symbols/ReferenceResolver.gs` | Reference-assembly loading + core-type lookup. |
| `src/Core/CodeAnalysis/Symbols/ClrTypeUtilities.gs` | Cross-context `Type` comparison helpers. |
| `src/Core/CodeAnalysis/Compilation/Compilation.gs` | Threads the resolver from `Compilation` through to the emitter. |
| `src/Compiler/Program.gs` | `gsc` command-line driver, response-file expansion, runtimeconfig.json generation. |
| `src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets` | MSBuild `CoreCompile` override that invokes `gsc.dll` via the SDK's build task. |
| `src/Sdk/Gsharp.NET.Sdk/BuildTask.gs` | MSBuild task that materializes a response file and shells out to `dotnet gsc.dll`. |

## IL verification gate (Compiler.Tests)

`Compiler.Tests` runs every test-emitted assembly through `dotnet-ilverify`
immediately after `gsc` writes the PE. This catches IL-correctness regressions
(callvirt-on-value-type, stack-type mismatches, init-only writes, ref-struct
escapes, …) at unit-test granularity instead of waiting for a runtime
`InvalidProgramException` or a JIT failure.

The integration lives in
[`test/Compiler.Tests/IlVerifier.gs`](../test/Compiler.Tests/IlVerifier.gs).
Every test compile helper calls
`IlVerifier.Verify(outPath, ignoredErrorCodes: …)` right after asserting that
`gsc` exited successfully, so a verification failure is attributed to the
specific test that emitted the bad IL.

- The tool is declared in [`.config/dotnet-tools.json`](../.config/dotnet-tools.json)
  and is restored in CI via `dotnet tool restore` (see
  [`.github/workflows/build.yml`](../.github/workflows/build.yml)).
- `IlVerifier.KnownIssues` enumerates compiler bugs that currently produce
  non-strict-conforming IL (async lowering, generic value-type dispatch,
  ref-struct emission). Tests that exercise those paths opt in to the
  matching ignore list; the goal is to **shrink** these lists as the
  underlying bugs are fixed.
- To bypass the gate while iterating locally, set
  `GSHARP_SKIP_ILVERIFY=1` in the environment. CI must run with the gate
  enabled — there is no opt-out in `build.yml`.

## Compiler source invariants (enforced by internal analyzers)

Three recurring bug classes in the emitter/symbol layer were enforced at
build time by the internal Roslyn analyzers in
[`src/Analyzers/InternalAnalyzers`](../src/Analyzers/InternalAnalyzers) while
the compiler was C#. GSA0001-GSA0003 were retired at the cut-over by owner
decision and are review conventions until G# equivalents exist; the other analyzers in the project stay. See [internal-analyzers.md](./internal-analyzers.md) and
[ADR-0147](./adr/0147-internal-source-analyzers.md) for the full rules and
suppression guidance.

- **Field-token resolution (`GSA0001`).** Never read
  `cache.StructFieldDefs[field]` directly to obtain a token for emission —
  a generic self-instantiated type needs a `TypeSpec` `MemberRef`, not a bare
  `FieldDef`. Route every field-token lookup through
  `ReflectionMetadataEmitter.ResolveFieldToken` /
  `ResolveInterfaceFieldToken`, which are the only sanctioned readers of the
  cache. (`StructFieldDefs` writes that *populate* the cache in
  `TypeDefEmitter` are fine.)
- **Imported type identity (`GSA0002`).** Compare imported CLR
  `System.Type` values with `ClrTypeUtilities.AreSame` / `IsSameAs`, and key
  `Type`-dictionaries with `TypeIdentityComparer.Instance` — never
  `ReferenceEquals`, `==`, or `== typeof(...)`. The same metadata `Type`
  reached via a qualified name versus an import is not reference-equal, and
  splitting its identity produced the GS0155/0158/0159 clusters.
  Reference-equality on *compiler symbols* (e.g. `ThisParameter`) is
  unaffected and remains correct.
- **Reflection-keyed cache lifetime (`GSA0003`).** Static caches keyed by
  `System.Type`/`Assembly`/`Module` pin per-compilation
  `MetadataLoadContext`s and OOM CI. Use `ConditionalWeakTable` or scope the
  cache to a `ReferenceResolver` instance. Caches keyed by compiler
  `TypeSymbol`s are safe and unaffected.
