# ADR-0232: .NET 11 Runtime Async opt-in emission

- **Status**: Accepted (2026-12-02)
- **Date**: 2026-12-02
- **Phase**: Emit pipeline / .NET 11 runtime interop
- **Issue**: [#6332](https://github.com/DavidObando/gsharp/issues/6332) (Part of [#5765](https://github.com/DavidObando/gsharp/issues/5765))
- **Related**: [ADR-0023](0023-async-state-machine.md),
  [ADR-0048](0048-portable-pdb-emit.md),
  [ADR-0084](0084-gsharp-extensions-optional-sequences.md),
  [ADR-0125](0125-fixed-pinned-statement.md),
  [ADR-0154](0154-test-oracle-strength.md),
  [ADR-0174](0174-goroutines-and-channels-wave-2.md),
  [emit pipeline](../emit-pipeline.md),
  [ECMA-335 Runtime-async draft](https://github.com/dotnet/runtime/blob/main/docs/design/specs/runtime-async.md)

## Context

G# currently lowers every `async func`, async lambda, and suspending function to a compiler-generated `IAsyncStateMachine` struct via `AsyncStateMachineRewriter` ([ADR-0023](0023-async-state-machine.md), [ADR-0174](0174-goroutines-and-channels-wave-2.md)). That design is required for `.NET 8`–`.NET 10`, `async ... void`, async iterators (`IAsyncEnumerable[T]`), and custom task-like builders, but it carries structural costs:

- Every async method adds a nested `<...>d__N` struct, a kickoff stub, `[AsyncStateMachine]` / `[DebuggerStepThrough]` metadata, and a `MoveNext` dispatch switch.
- Hoisted locals become fields on the state machine, which prevents the JIT from keeping them in registers across synchronous fast paths and forces `BaseCallForwarderRewriter` to synthesize `<>n__N` forwarders for `base.M()` calls.
- Stack traces and debuggers rely on synthetic `MoveNext` frame rewriting and `AsyncMethodSteppingInformation` PDB blobs.

.NET 11 ships **Runtime Async** directly in CoreCLR, ReadyToRun (`crossgen2`), and NativeAOT, and compiles the `.NET 11` BCL with `runtime-async=on` (101 `MethodImplAttributes.Async` methods in `System.Private.CoreLib.dll` 11.0.0 alone). In this model, the compiler emits the method body directly with `MethodImplAttributes.Async` (`0x2000`), leaves suspension frame layout and continuation allocation to the runtime, and lowers each `await` to a call on `System.Runtime.CompilerServices.AsyncHelpers`.

### Empirical contract verified against .NET 11.0.100

Inspection of the shipped `.NET 11.0.100` SDK (`Microsoft.NETCore.App.Ref/11.0.0/ref/net11.0/System.Runtime.dll`, `shared/Microsoft.NETCore.App/11.0.0/System.Private.CoreLib.dll`, and Roslyn `11.0.100`) established three facts that directly bound this design:

1. **`RuntimeFeature.Async` is not present in .NET 11.0.0.** Although the ECMA-335 draft (`runtime-async.md` §I.8.4.5) specifies probing `RuntimeFeature.Async` (see [dotnet/runtime#138668](https://github.com/dotnet/runtime/issues/138668)), `System.Runtime.CompilerServices.RuntimeFeature` in shipped `.NET 11.0.0` declares no `Async` field and `RuntimeFeature.IsSupported("Async")` returns `false`. Roslyn `11.0.100` (`AssemblySymbol.get_RuntimeSupportsAsyncMethods`) instead checks the target corlib for the static class `System.Runtime.CompilerServices.AsyncHelpers`.
2. **Exact public `AsyncHelpers` surface in `.NET 11.0.0`.** `System.Runtime.CompilerServices.AsyncHelpers` (`public abstract sealed`) exposes 12 public static methods:
   - `void AwaitAwaiter<TAwaiter>(TAwaiter awaiter) where TAwaiter : INotifyCompletion` (by-value parameter, not `ref`)
   - `void UnsafeAwaitAwaiter<TAwaiter>(TAwaiter awaiter) where TAwaiter : ICriticalNotifyCompletion` (by-value parameter, not `ref`)
   - `void Await(Task task)` and `T Await<T>(Task<T> task)`
   - `void Await(ValueTask task)` and `T Await<T>(ValueTask<T> task)`
   - `void Await(ConfiguredTaskAwaitable configuredAwaitable)` and `T Await<T>(ConfiguredTaskAwaitable<T> configuredAwaitable)`
   - `void Await(ConfiguredValueTaskAwaitable configuredAwaitable)` and `T Await<T>(ConfiguredValueTaskAwaitable<T> configuredAwaitable)`
   - `void HandleAsyncEntryPoint(Task task)` and `int HandleAsyncEntryPoint(Task<int> task)`
   `MethodImplOptions.Async` and `MethodImplAttributes.Async` both have value `0x2000`.
3. **`dotnet-ilverify 10.0.8` rejects runtime-async `ret` instructions.** The repo-pinned `dotnet-ilverify` (`10.0.8` in `.config/dotnet-tools.json`) validates `ret` against the declared `Task`/`ValueTask` return type rather than the unwrapped runtime-async return type, reporting `ReturnMissing` (non-generic) and `StackUnexpected` (generic) even on Roslyn's own `runtime-async=on` assemblies.

This ADR defines an **opt-in** `.NET 11` Runtime Async emission mode for `gsc` that coexists cleanly with [ADR-0023](0023-async-state-machine.md) and preserves bit-for-bit identical output when disabled.

## Decision

### D1 — Opt-in switch, compilation API, and corlib capability gating

Runtime Async emission is **disabled by default** in Phase 1 and enabled through an explicit emit option:

| Layer | Surface | Values / Default |
| --- | --- | --- |
| `Compilation` API (`src/Core/CodeAnalysis/Compilation/Compilation.gs`) | `prop RuntimeAsync bool` | `false` by default; preserved by `Compilation.Fork` and `ReplaceSyntaxTree`. |
| `gsc` CLI (`src/Compiler/Program.gs`) | `/runtime-async[+|-]` (also accepts `--runtime-async`, `--runtime-async=on\|off` via `ParseCommandLine`) | Off by default. |
| MSBuild SDK (`Gsharp.NET.Core.Sdk.targets`, `BuildTask.gs`) | `<GSharpRuntimeAsync>true\|false</GSharpRuntimeAsync>` (canonical) and `<Features>...runtime-async=on...</Features>` (Roslyn parity) | Off by default. When both are set, `<GSharpRuntimeAsync>` wins over `<Features>`. |

SDK plumbing requirements:

- Forward the resolved boolean from `Gsharp.NET.Core.Sdk.targets` to `BuildTask.RuntimeAsync`, which emits `/runtime-async+` into the `.rsp` file only when enabled.
- Add `RuntimeAsync=$(GSharpRuntimeAsync)` and `Features=$(Features)` (or the resolved `_GsharpRuntimeAsync` property) to `_GsharpCreateCoreCompileInputsCache` so toggling the switch triggers incremental rebuilds.
- `Compilation.RuntimeAsync` is an **emit-only** option. It does not change syntax, name resolution, overload resolution, nullability, or `SemanticModel` results.

#### Capability probe (corlib-driven, never TFM-string-driven)

When `Compilation.RuntimeAsync` is `true`, `LowerForEmit` probes the target compilation's `ReferenceResolver` (never the host runtime and never by string-matching `/targetframework:`) for a `RuntimeAsyncCapabilities` descriptor requiring:

1. `System.Runtime.CompilerServices.AsyncHelpers` resolved from the target references (never via host-runtime fallback) as a non-experimental (`![Experimental]`) `abstract sealed` (static) class. (`.NET 10` reference packs ship `AsyncHelpers` marked `[Experimental("SYSLIB5007")]` without GA runtime support; `.NET 11` removes `[Experimental]`.)
2. All 10 public static suspension methods on `AsyncHelpers`:
   - `Await(Task)`, `Await<T>(Task<T>)`
   - `Await(ValueTask)`, `Await<T>(ValueTask<T>)`
   - `Await(ConfiguredTaskAwaitable)`, `Await<T>(ConfiguredTaskAwaitable<T>)`
   - `Await(ConfiguredValueTaskAwaitable)`, `Await<T>(ConfiguredValueTaskAwaitable<T>)`
   - `AwaitAwaiter<TAwaiter>(TAwaiter)` and `UnsafeAwaitAwaiter<TAwaiter>(TAwaiter)`
3. `System.Runtime.CompilerServices.MethodImplOptions` defining `Async = 0x2000` (corroborating that the target reference pack declares the ECMA-335 `0x2000` bit).

`AsyncHelpers.HandleAsyncEntryPoint` is probed separately as optional: when present, async entry points use it; otherwise the entry-point wrapper falls back to `.GetAwaiter().GetResult()`.

G# does **not** gate on `RuntimeFeature.Async` because `.NET 11.0.0` does not ship that field. If a future runtime or ECMA-335 revision adds `RuntimeFeature.Async`, the `AsyncHelpers` probe remains valid because `AsyncHelpers` is strictly required to emit suspension calls.

#### Diagnostic on incapable target corlib

If the user explicitly enables Runtime Async (`Compilation.RuntimeAsync == true`) against a target reference set that lacks the required `AsyncHelpers` surface (for example `net10.0`, `net8.0`, or a custom minimal corlib), `LowerForEmit` reports a compile-time **error** diagnostic (`GS0645`, `RuntimeAsyncUnsupportedByTargetFramework`) and aborts emit. Explicit opt-in fails loudly rather than silently emitting state machines, so multi-targeted builds and benchmarks cannot misreport mode. A future default-on `auto` mode (D6 Slice 4) will probe capability and select Runtime Async only when the target corlib supports it. (`GS0644` was taken by `UnsupportedCompilerFeatureRequired` in PR #6337.)

#### Reject manual `@MethodImpl(MethodImplOptions.Async)`

`FunctionEmitter.EmitMethodDefinition` currently ORs user `@MethodImpl(MethodImplOptions.…)` bits directly into `MethodImplAttributes`. The binder (`DeclarationBinder.Attributes` / `KnownAttributes`) must reject any user-applied `MethodImplOptions.Async` (`0x2000`) with a compile-time error (`GS0646`, `MethodImplAsyncNotAllowed`), matching ECMA-335 and Roslyn. Only the compiler's Runtime Async emitter may set `0x2000`.

### D2 — Method eligibility and fallback matrix

When `Compilation.RuntimeAsync` is `true` and the target corlib passes D1's capability probe, each async function is classified by a single shared predicate (`RuntimeAsyncEligibility.IsEligible`) into either **Runtime Async** or **ADR-0023 state-machine fallback**. Fallback is silent, per-method, and sound: the compiler never emits invalid runtime-async IL.

| Method shape | Mode | Rationale |
| --- | --- | --- |
| `async func` (free, instance/shared method, extension, local function, async lambda, DIM, override, explicit interface impl) returning `Task`, `Task[T]`, `ValueTask`, or `ValueTask[T]` | **Runtime Async** | Supported directly by ECMA-335 §I.8.4.5 and `FunctionSymbol.AsyncReturnsValueTask`. |
| Authored `async func Main(...)` (class- or package-scoped, `Declaration != nil`) | **Runtime Async `Main` + separate `<Main>$` PE entry stub** | Preserves the authored method's exact name, visibility, and `Task`/`Task<T>` (or `ValueTask`/`ValueTask<T>`) callable ABI (`Issue3883AsyncMainMetadataTests`, issue #3883). Emit `Main` itself with `MethodImplAttributes.Async`; for executables, extend `ReflectionMetadataEmitter.EntryPointNeedsSeparateStub` to emit a sibling synchronous `<Main>$` stub on the same declaring type (`Program` or `<Program>`) as the PE entry point, calling `Main(...)` and driving its return via `AsyncHelpers.HandleAsyncEntryPoint` (or `.GetAwaiter().GetResult()` for `uint32`, `ValueTask`, or missing helper). Under `/target:library`, emit only the authored runtime-async `Main` with no `<Main>$` stub. |
| Synthesized top-level `await` body (`Declaration == nil`) | **Private Runtime Async helper + `<Main>$` PE entry wrapper** | No authored `Main` declaration exists to preserve (issue #1904). Emit the top-level body as a private `MethodImplAttributes.Async` helper on `<Program>` returning `Task`/`Task<int32>`, and emit the synchronous PE entry point `<Main>$` on `<Program>` calling that helper via `AsyncHelpers.HandleAsyncEntryPoint` (or `.GetAwaiter().GetResult()` when unavailable). |
| `async ... void` (`FunctionSymbol.IsAsyncVoid`) | **State machine** | ECMA-335 limits `MethodImplAttributes.Async` to `Task`, `Task<T>`, `ValueTask`, `ValueTask<T>`. |
| Async iterators (`async sequence[T]` / `IAsyncEnumerable[T]` / `IAsyncEnumerator[T]`) | **State machine** (`AsyncIteratorRewriter`) | Not a supported runtime-async return type; needs `IAsyncEnumerator<T>`/`IValueTaskSource<bool>` object. |
| Method or return type carrying a custom `[AsyncMethodBuilder(...)]` override | **State machine** | Runtime Async bypasses custom builders. |
| Method carrying `@MethodImpl(MethodImplOptions.Synchronized)` (`0x0020`) | **State machine** | ECMA-335 §I.8.4.5 forbids combining `Async` with `Synchronized`. |
| Method body containing `BoundStackAllocExpression` (`ILOpCode.Localloc`) | **State machine** | ECMA-335 currently forbids `localloc` in runtime-async methods. |
| Method body emitting `tail.` prefix (`ILOpCode.Tailcall`) or vararg signature | **State machine** | Forbidden by ECMA-335 §I.8.4.5. (G# does not emit `tail.` today; guard kept defensively.) |
| Method with `byref` or `ref-like` return type | **Rejected / State machine** | Already disallowed on `async func`; stated for ECMA-335 completeness. |
| `suspend func` and inferred-suspending functions (`FunctionSymbol.IsSuspending`, ADR-0174 D4) and `go` goroutine bodies | **State machine (Phase 1)** | Decoupled in Phase 1; see ADR-0174 interaction below. |

#### By-ref, `ref struct`, and pinned locals across suspension points

ECMA-335 §I.8.4.5 specifies that by-ref variables, byref-like structs, and pinning locals are **never** hoisted across suspension points and are cleared to `null`/`default` after any suspension call — even if the awaited task completed synchronously. G# already enforces this invariant at bind and lowering time:

- `RefStructAsyncLivenessAnalyzer` rejects any `ref struct` local or native `let ref`/`var ref` alias live across an `await` or channel suspension with `GS0219`.
- [ADR-0125](0125-fixed-pinned-statement.md) forbids `await` inside `fixed` blocks, and `ChannelOperationRewriter.RewriteFixedStatement` keeps channel operations inside `fixed` blocking.
- `RefInitializationHoister` decomposes addressable `ref` locals that span suspension points into recomputable address expressions over ordinary hoisted temporaries.
- If a future construct introduces an unhoistable byref or pinned local live across an `await`, `RuntimeAsyncEligibility` falls back to the state machine or rejects it; it never relies on silent zeroing.

#### Interaction with `suspend func` and ADR-0174 goroutines

In Phase 1, Runtime Async applies **only** to explicit `async` functions and `async` lambdas (`function.IsAsync && !function.IsSuspending`). Inferred-suspending functions, `suspend func` declarations, and `go` goroutine bodies stay on ADR-0174 D4's `PoolingAsyncValueTaskMethodBuilder` state-machine path.

Two constraints justify keeping them decoupled in Phase 1:

1. ADR-0174 D4 uses `PoolingAsyncValueTaskMethodBuilder` specifically for amortized zero-allocation parking (~0 B steady-state reuse, ~384 B shallow frame) gated by D11 comparative Go benchmarks.
2. Runtime Async replaces builder allocation with runtime continuation objects (`AsyncHelpers.AllocContinuation*` / `CreateRuntimeAsyncValueTask`); `.NET 11` showed allocation regressions when converting pooled `ValueTask` builders (`dotnet/runtime#129004`).

ADR-0174 explicitly identified D4's inference layer as the seam to revisit once `.NET 11` Runtime Async matured. Evaluating `suspend func` under Runtime Async is scoped to D6 Slice 3, gated on D11 rendezvous, channel-throughput, and 200k-parked-goroutine memory benchmarks.

### D3 — Lowering pipeline reuse and changes

`Compilation.LowerForEmit` and `src/Core/CodeAnalysis/Lowering/Async/` split into a shared front-end preparation stage and two emission backends selected per method by `RuntimeAsyncEligibility`:

| Pass | State-machine method (ADR-0023) | Runtime-async method (ADR-0232) | Why |
| --- | --- | --- | --- |
| `BaseCallForwarderRewriter` | Runs | **Skipped** for direct method bodies; still runs for lambdas/`go` inside the method | `this` stays in `arg 0` (not hoisted to `<>4__this`), so `call Base::M` verifies directly without a `<>n__N` forwarder. |
| `ChannelOperationRewriter` | Runs | **Runs** | `<-ch`, `ch <- v`, `select`, `scope` exit, and `async let` cleanup inside an `async func` still lower to awaited `ValueTask` calls (except inside `lock`/`fixed`). |
| `AsyncExceptionHandlerRewriter` | Runs | **Runs** | ECMA-335 §I.8.4.5 permanently forbids suspension points inside `catch`, `filter`, `finally`, and `fault` handlers (suspension inside protected `try` blocks is permitted). |
| `SpillSequenceSpiller` | Runs | **Runs** (with direct-call adjacency preserved) | Preserves left-to-right operand evaluation order in compound expressions, short-circuit `&&`/`||`, `switch` guards, and `?.`, and prevents byref addresses (`ldloca`/`ldflda`/`ldelema`) from sitting on the evaluation stack across a suspension call. |
| `RefInitializationHoister` | Runs | **Runs** | Eliminates addressable `ref` locals live across suspension points so ECMA-335's suspension-point byref clearing cannot zero them. |
| `AsyncCaptureWalker`, `AsyncStateMachineTypeBuilder`, `AsyncStateMachineFieldMap`, `ResumableStateAllocator`, `TryDispatchPlanner`, `KickoffBodyBuilder`, `MoveNextBodyBuilder`, `MoveNextBodyRewriter` | Runs | **Bypassed** | The .NET 11 runtime/JIT computes live state across suspension points and generates continuation frames. |
| `AsyncEmitPrecheck` | Requires `StateMachineType != nil` | Accepts runtime-async plan without `StateMachineType` | Prevents spurious `GS0190` on methods lowered via Runtime Async. |

#### Preserving direct-call adjacency in `SpillSequenceSpiller`

The ECMA-335 draft recommends emitting the call that produces an awaitable immediately before `call AsyncHelpers.Await(...)` so the JIT can recognize and optimize the async-to-async call boundary without materializing intermediate `Task` instances on synchronous or runtime-async paths. When `SpillSequenceSpiller` runs for a runtime-async method, it must **not** split a direct `BoundAwaitExpression(callExpr)` into `let tmp = callExpr; await tmp` unless an outer compound expression actually requires lifting the whole `BoundAwaitExpression` itself. Lifting `let res = await callExpr()` keeps `callExpr()` directly inside the `BoundAwaitExpression`, producing adjacent `call` instructions at emit time.

#### Lowering representation

Extend `AsyncStateMachineRewriteResult` (or wrap it in an `AsyncLoweringResult`) to carry two collections:

- `StateMachines ImmutableArray[AsyncStateMachinePlan]` — unchanged ADR-0023 plans.
- `RuntimeAsyncMethods ImmutableArray[RuntimeAsyncMethodPlan]` — each holding `(FunctionSymbol Function, BoundBlockStatement LoweredBody, TypeSymbol PhysicalReturnType, bool UsesValueTask)`.

`FunctionSymbol` records an explicit `IsRuntimeAsyncEmitted bool` (or plan lookup in `ReflectionMetadataEmitter`) so `AsyncEmitPrecheck`, `BaseCallForwarderRewriter`, `FunctionEmitter`, `MemberDefEmitter`, `InterfaceImplEmitter`, `ClosureEmitter`, and `PortablePdbEmitter` all share one authoritative decision.

### D4 — IL and metadata emission contract

#### 1. MethodDef flags, signature, and custom attributes

For every method in `RuntimeAsyncMethods`:

- **ImplAttributes**: `MethodImplAttributes.IL | MethodImplAttributes.Managed | MethodImplAttributes.Async` (`0x2000`), combined with any legal user `MethodImplOptions` (for example `NoInlining` or `AggressiveOptimization`).
- **Signature**: The declared CLR return type remains the observable wrapper — `Task`, `Task<T>`, `ValueTask`, or `ValueTask<T>` — encoded via the same physical-return helper shared with `ReflectionMetadataEmitter.EncodeAsyncReturnType`, `GetAsyncReturnTypeSymbol`, and `GetAsyncReturnNullableFlags`. Parameter and return `[Nullable]` / `[NullableContext]` metadata matches ADR-0023 identically.
- **Omitted state-machine attributes**: Emit **neither** `[AsyncStateMachine(typeof(...))]` **nor** `[DebuggerStepThrough]`. Emit no nested `<...>d__N` type definition.

#### 2. Method body and `ret` discipline

The body emits directly through `MethodBodyEmitter` (not `StateMachineEmitter`):

- **Receivers (`this`)**:
  - For **class** instance methods, `this` remains `arg 0`.
  - For **struct** (value-type) instance methods, `arg 0` is a managed pointer (`T&`), which both points at caller storage and is cleared to `null` at every suspension point under ECMA-335 §I.8.4.5. In ADR-0023 (`StateMachineEmitter.gs:2216-2226`), the kickoff stub copies `*this` (`ldarg.0; ldobj T; stfld <>4__this`), so mutations inside an async struct method affect only the copy — even before the first `await`. Runtime Async **must preserve identical by-value semantics**: emit a prologue snapshot (`ldarg.0; ldobj T; stloc thisCopy`) into an ordinary value-type IL local before any body statement runs, and bind all `this` reads, writes, and receiver addresses in the body to `thisCopy` (`ldloc` / `ldloca`) rather than `arg 0`. Until this by-value receiver lowering (and tests covering struct mutation both before and after suspension) is implemented, struct instance methods remain on the ADR-0023 state-machine fallback.
- User parameters occupy their normal argument slots; user and spill locals occupy ordinary IL local slots.
- **`ret` convention (ECMA-335 §I.8.4.5)**:
  - For `Task` and `ValueTask` (`function.Type == TypeSymbol.Void`): `ret` with an **empty** evaluation stack, with `alwaysAppendRet: true` on fall-through.
  - For `Task<T>` and `ValueTask<T>`: evaluate the return expression of unwrapped type `T`, then `ret` with `T` on the evaluation stack.
- **`return` inside a protected `try` block**: ECMA-335 forbids `ret` directly inside a `try` region. In ADR-0023, `MoveNextBodyRewriter` translated `return` into `SetResult` + `leave`. For runtime-async bodies (and any normal method with `return` inside `try`), `MethodBodyEmitter` must store any non-void return value into a method-level return local and emit `leave` to an epilogue outside all protected regions that loads the return local and executes `ret`. (This reuses the exact `fixedReturnSlot` / `fixedReturnLabel` epilogue mechanism already in `MethodBodyEmitter.gs:352-358`, generalized to all protected regions in runtime-async bodies.)

#### 3. Per-await IL lowering (`EmitRuntimeAsyncAwaitExpression`)

`MethodBodyEmitter` gains a `BoundAwaitExpression` handler active only when emitting a runtime-async body. Given `node.Expression` with resolved CLR type `awaitableType`:

**Fast path — specialized `AsyncHelpers.Await` overloads:**
When `awaitableType` is one of the eight BCL types below and binds to its built-in `GetAwaiter()` (no custom shadowing extension `GetAwaiter`), emit `node.Expression` directly followed immediately by `call`:

| `awaitableType` | Emitted suspension call | Stack effect |
| --- | --- | --- |
| `System.Threading.Tasks.Task` | `call void AsyncHelpers::Await(Task)` | `Task -> empty` |
| `System.Threading.Tasks.Task<T>` | `call !!0 AsyncHelpers::Await<T>(Task<T>)` (`MethodSpec`) | `Task<T> -> T` |
| `System.Threading.Tasks.ValueTask` | `call void AsyncHelpers::Await(ValueTask)` | `ValueTask -> empty` |
| `System.Threading.Tasks.ValueTask<T>` | `call !!0 AsyncHelpers::Await<T>(ValueTask<T>)` (`MethodSpec`) | `ValueTask<T> -> T` |
| `System.Runtime.CompilerServices.ConfiguredTaskAwaitable` | `call void AsyncHelpers::Await(ConfiguredTaskAwaitable)` | `ConfiguredTaskAwaitable -> empty` |
| `System.Runtime.CompilerServices.ConfiguredTaskAwaitable<T>` | `call !!0 AsyncHelpers::Await<T>(ConfiguredTaskAwaitable<T>)` (`MethodSpec`) | `ConfiguredTaskAwaitable<T> -> T` |
| `System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable` | `call void AsyncHelpers::Await(ConfiguredValueTaskAwaitable)` | `ConfiguredValueTaskAwaitable -> empty` |
| `System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable<T>` | `call !!0 AsyncHelpers::Await<T>(ConfiguredValueTaskAwaitable<T>)` (`MethodSpec`) | `ConfiguredValueTaskAwaitable<T> -> T` |

Generic `MethodSpec` arguments must be encoded from the symbolic G# result `TypeSymbol` (never an object-erased `ClrType`), preserving generic type parameters (`!0`/`!!0`), same-compilation user types, and value types accurately.

**General path — duck-typed awaiters (`AwaitableShape`):**
For any other awaitable type (such as `Task.Yield()`'s `YieldAwaitable`, user awaitables, or extension `GetAwaiter()`):

```text
  <emit awaitable receiver>
  call/callvirt GetAwaiter()          // store into fresh local `awaiter` of type TAwaiter
  stloc awaiter
  ldloca/ldloc awaiter                // constrained. if TAwaiter is a generic parameter
  call/callvirt get_IsCompleted()
  brtrue.s L_completed
  ldloc awaiter                       // by value (ECMA-335 / .NET 11 signature)
  call void AsyncHelpers::UnsafeAwaitAwaiter<TAwaiter>(!!0)  // if ICriticalNotifyCompletion
  // OR call void AsyncHelpers::AwaitAwaiter<TAwaiter>(!!0)  // if INotifyCompletion only
L_completed:
  ldloca/ldloc awaiter
  call/callvirt GetResult()           // leaves ResultType on stack, or empty for void
```

For value-type awaiters inside loops, clear the awaiter slot with `ldloca awaiter; initobj TAwaiter` after `GetResult()` so completed awaiters do not retain references across unrelated loop iterations.

#### 4. Closures and async lambdas

`ClosureEmitter` continues to synthesize display classes (`<>c__DisplayClass*`) for captured variables and static/cached methods for non-capturing lambdas. `StateMachineEmitter.SynthesizeAsyncLambdaStateMachines` skips lambdas that satisfy `RuntimeAsyncEligibility.IsEligible`. Instead, the lambda's `Invoke` method (on the display class or host type) runs through the shared Runtime Async preparation passes (`ChannelOperationRewriter`, `AsyncExceptionHandlerRewriter`, `SpillSequenceSpiller`, `RefInitializationHoister`) and emits directly with `MethodImplAttributes.Async` (`0x2000`) and no nested `<...>d__N` struct.

#### 5. Virtual dispatch, overrides, interfaces, generics, delegates, and cross-assembly interop

- **ABI transparency at call sites**: `MethodImplAttributes.Async` is an implementation attribute on a concrete `MethodDef`, not a calling-convention modifier. Virtual/interface/abstract declarations keep their ordinary `Task`/`ValueTask` signatures with `MethodImplAttributes.IL | Managed` (never `Async` on bodyless abstract slots).
- **Mixed hierarchies**: A runtime-async override may override a state-machine base method or implement an interface declared in a `net10.0` assembly, and a state-machine derived class may override a runtime-async base method. Delegates (`Func[T, Task[R]]`) bind to runtime-async methods via ordinary `ldftn`/`ldvirtftn`. The `.NET 11` runtime bridges sync and runtime-async callers automatically.
- **Generic types and methods**: Generic type parameters (`Var`/`MVar`) remain directly in scope on the runtime-async method with no state-machine reification or `GetAsyncKickoffTypeParametersInScope` remapping.
- **Downlevel execution boundary**: An assembly containing `MethodImplAttributes.Async` methods requires a `.NET 11+` runtime to execute. D1's corlib probe prevents emitting such methods when targeting `net10.0` or older frameworks.
- **Consuming `.NET 11` runtime-async BCL assemblies**: Inspection of `src/Core/CodeAnalysis/Symbols/` and `src/Core/CodeAnalysis/Binding/` confirms that `gsc`'s metadata importer and binder do not reject or special-case `MethodImplAttributes.Async` (`0x2000`). Calling runtime-async methods in the `.NET 11` BCL requires **no** importer or binder changes.

### D5 — Debugging, Portable PDB, ILVerify, determinism, and AOT/R2R

#### Portable PDB (`PortablePdbEmitter.gs`)

- Runtime-async methods emit standard `MethodDebugInformation` sequence points and `LocalScope`/`LocalVariable` rows via the normal `MethodBodyEmitter` capture path.
- Do **not** emit `AsyncMethodSteppingInformation` (`54FD2AC5-E925-401A-9C2A-F94F171072F8`) for runtime-async methods; keep it strictly for ADR-0023 `MoveNext` bodies.
- Emit a `("runtime-async", "on")` key-value pair in the module's `CompilationOptions` `CustomDebugInformation` blob when `Compilation.RuntimeAsync` is `true`, leaving the blob byte-identical when `false`.

#### ILVerify (`test/Compiler.Tests/IlVerifier.gs`, `build/run-ilverify.sh`, `.config/dotnet-tools.json`)

`.config/dotnet-tools.json` pins `dotnet-ilverify 11.0.0` (#6345), which validates `ret` inside `MethodImplAttributes.Async` (`0x2000`) methods against the unwrapped runtime-async return type. The temporary `IlVerifier.KnownIssues.RuntimeAsync` suppression scope used under `10.0.8` has been removed, and runtime-async tests now run strict unsuppressed IL verification paired with live execution on `.NET 11` CoreCLR.

#### Determinism, N-1 self-hosting, and AOT/R2R

- When `Compilation.RuntimeAsync` is `false` (default), PE and Portable PDB output are **bit-for-bit identical** to current output.
- When `true`, deterministic temp naming in `AsyncExceptionHandlerRewriter`, `SpillSequenceSpiller`, and `RefInitializationHoister`, combined with eliminating state-machine struct synthesis, preserves deterministic emission with no hash-order dependence.
- Under the N-1 rule, `gsc` continues building with the released compiler pinned in `global.json`. Runtime Async is an emitted-target feature; compiler source itself does not require SDK 11 or Runtime Async to build.
- `.NET 11` ReadyToRun (`crossgen2`, including inlining) and NativeAOT consume `MethodImplAttributes.Async` methods directly; no G#-specific R2R/AOT emitter workaround is needed.

### D6 — Phased rollout plan and graduation criteria

Implement across four scoped slices:

1. **Slice 1 — Opt-in plumbing, capability probe, and safe core emission**:
   - Add `Compilation.RuntimeAsync`, `gsc /runtime-async[+|-]`, SDK `<GSharpRuntimeAsync>` / `<Features>runtime-async=on</Features>`, `BuildTask`, and `_GsharpCreateCoreCompileInputsCache` hashing.
   - Implement `RuntimeAsyncCapabilities` corlib probe (`AsyncHelpers` + `MethodImplOptions.Async`), `GS0645` (unsupported target corlib), and `GS0646` (disallowed manual `@MethodImpl(MethodImplOptions.Async)`).
   - Implement `RuntimeAsyncEligibility`, `WellKnownReferences` lookup for all `AsyncHelpers` entry points, and `MethodBodyEmitter` emission for `Task`, `Task[T]`, `ValueTask`, `ValueTask[T]`, `Configured*Awaitable[*]`, duck-typed `AwaitAwaiter`/`UnsafeAwaitAwaiter`, and async entry-point driving (`EntryPointNeedsSeparateStub` preserving authored `Main`'s Task-returning ABI per `Issue3883AsyncMainMetadataTests`, private helper only for synthesized top-level `await`, and `HandleAsyncEntryPoint` on `<Main>$`).
   - **Slice 1 safety boundary (no invalid IL in intermediate slices)**: restrict Slice 1 Runtime Async eligibility to bodies supported without the Slice 2 lowering passes — specifically free, `shared`, and class instance `async func` methods whose awaits appear at statement/declaration/return top level without `try`/`catch`/`finally` regions, channel/`select`/`scope` suspension rewrites, addressable `ref` locals spanning `await`, or `base.` calls. Retain automatic ADR-0023 state-machine fallback for struct instance methods (pending by-value `*this` snapshot lowering), async lambdas/local functions, and all bodies requiring Slice 2 preparation passes.
   - ADR-0154 witnesses: metadata assertions (`MethodImplAttributes.Async` set, no `<...>d__N` struct, no `[AsyncStateMachine]`, and `Issue3883AsyncMainMetadataTests`-equivalent ABI preservation for class/package authored `async func Main` vs `<Main>$` PE entry stub), fallback assertions for both permanent fallbacks (`async void`, async iterators, `stackalloc`, `Synchronized`, `suspend func`) and Slice 1 temporary fallbacks (`await` in `catch`/`finally`, struct instance methods, compound-expression `await`), `GS0645`/`GS0646` rejections, and live `.NET 11` execution tests.
2. **Slice 2 — Full lowering parity, struct receivers, closures, generics, and PDB**:
   - Wire `ChannelOperationRewriter`, `AsyncExceptionHandlerRewriter`, `SpillSequenceSpiller` (preserving direct two-call adjacency), `RefInitializationHoister`, `return`-inside-`try` epilogue lowering, and `BaseCallForwarderRewriter` bypass for direct runtime-async bodies, lifting the Slice 1 preparation fallbacks.
   - Implement by-value struct receiver snapshot lowering (`ldarg.0; ldobj T; stloc thisCopy` in prologue, rewriting `this` accesses to `thisCopy`) with ADR-0154 witnesses proving caller struct storage is not mutated before or after suspension, then lift the struct-receiver fallback.
   - Support async lambdas (display class + `Async` body), local functions, generic types/methods, virtual/override/DIM/explicit interface methods, and Portable PDB verification (sequence points, locals, no `AsyncMethodSteppingInformation`, `CompilationOptions` entry).
   - Verify byte-identical output when `/runtime-async` is off.
3. **Slice 3 — CI validation, ILVerify 11.x, and ADR-0174 evaluation** (completed via [#6345](https://github.com/DavidObando/gsharp/issues/6345) and [#6400](https://github.com/DavidObando/gsharp/issues/6400)):
   - Add a `.NET 11` CI leg (`runtime-async-conformance` in `.github/workflows/build.yml`) running the async/await conformance suites and async golden samples with opt-in Runtime Async enabled (`GSHARP_TEST_RUNTIME_ASYNC=1`).
   - Upgrade `dotnet-ilverify` to 11.x and remove any temporary `IlVerifier.KnownIssues.RuntimeAsync` scope ([#6345](https://github.com/DavidObando/gsharp/issues/6345)).
   - Run async throughput, allocation, and PE-size benchmarks comparing ADR-0023 vs ADR-0232 on `.NET 11`, and run ADR-0174 D11 benchmarks to decide in a follow-up ADR whether `suspend func` should move onto Runtime Async (recorded below).
4. **Slice 4 — Graduation from opt-in to default on capable targets (future ADR amendment)**:
   Defaulting `net11.0+` builds to Runtime Async (with `/runtime-async-` opt-out) requires maintainer approval and all five gates:
   - 100% pass rate of the async conformance suite and `cs2gs-corpus` under Runtime Async on `.NET 11+`.
   - Strict `dotnet-ilverify` 11.x pass with zero runtime-async suppressions.
   - Passing Portable PDB stepping/stack-trace tests and NativeAOT/R2R smoke tests.
   - Measured neutral-or-better allocations, throughput, and binary size across async benchmarks.
   - Verified deterministic output across repeated builds and self-host fixpoint.

## Consequences

**Positive:**

- Eliminates `<...>d__N` structs, kickoff stubs, `[AsyncStateMachine]` metadata, and `<>n__N` base-call forwarders for eligible `async func` methods and async lambdas on `.NET 11+`.
- Enables CoreCLR JIT's direct runtime-async call optimization (adjacent `call` + `AsyncHelpers.Await`), improved stack traces, and simpler Portable PDB output.
- Reuses `ChannelOperationRewriter`, `AsyncExceptionHandlerRewriter`, `SpillSequenceSpiller`, `RefInitializationHoister`, and `RefStructAsyncLivenessAnalyzer`, avoiding duplicated exception-lifting or liveness machinery.
- Zero regression risk for `net8.0`–`net10.0` targets or default builds while opt-in.

**Negative / Neutral:**

- `gsc` must maintain both ADR-0023 state-machine emission and ADR-0232 runtime-async emission indefinitely (because `async void`, async iterators, custom builders, `localloc`, `Synchronized`, and pre-`net11.0` targets still require state machines).
- Until a `.NET 11` `dotnet-ilverify` release ships, runtime-async verification relies on method-scoped `IlVerifier` exclusions paired with CoreCLR `.NET 11` JIT execution.
- `suspend func` / ADR-0174 goroutines do not gain Runtime Async benefits in Phase 1 until Slice 3 benchmarks clear D11 budgets.

## Alternatives considered

- **Gate capability on `RuntimeFeature.Async` or TFM string (`net11.0+`):** Rejected. Verified empirically that `.NET 11.0.0` does not ship `RuntimeFeature.Async`, so gating on it would fail on `.NET 11.0.0` GA. String-matching `/targetframework:` fails when custom or downlevel reference packs are supplied directly to `gsc /r:`. Probing `AsyncHelpers` and `MethodImplOptions.Async` in `ReferenceResolver` matches Roslyn `11.0.100` and is sound across all reference sets.
- **Silently fall back to state machines when `/runtime-async+` targets an incapable corlib:** Rejected. Silent downgrade hides misconfigured multi-targeting and invalidates benchmark comparisons. Explicit opt-in must fail loudly (`GS0645`); automatic selection belongs to a future `auto`/default mode.
- **Make Runtime Async default immediately on `net11.0`:** Rejected. `dotnet-ilverify` 10.0.8 cannot verify runtime-async `ret` shapes yet, and shipping opt-in first (matching Roslyn's `runtime-async=on` rollout) lets CI conformance and benchmarks validate parity before changing defaults.
- **Move `suspend func` and ADR-0174 goroutines onto Runtime Async in Phase 1:** Rejected. `suspend func` relies on `PoolingAsyncValueTaskMethodBuilder` for amortized zero-allocation goroutine parking, which had known allocation regressions under Runtime Async in `.NET 11` (`dotnet/runtime#129004`). Re-evaluating D4 belongs in Slice 3 behind D11 benchmark gates.
- **Skip `SpillSequenceSpiller` and `RefInitializationHoister` for runtime-async methods:** Rejected. ECMA-335 §I.8.4.5 clears by-ref locals and forbids live byref evaluation-stack values across suspension points; skipping these passes would silently zero ref locals or emit unverifiable IL for compound expressions containing `await`.
- **Replace `AsyncStateMachineRewriter` entirely:** Rejected. Pre-`net11.0` targets, `async ... void`, async iterators, custom `[AsyncMethodBuilder]` types, `localloc`, and `Synchronized` methods remain outside ECMA-335 Runtime Async scope.

## Slice 3 Benchmarks & ADR-0174 Evaluation

### Methodology & environment

Measured on **2026-12-04** via `bench/runtime-async/run-bench.py` (`bench/runtime-async/AsyncBench.gs`), compiled in `Release` mode (`/optimize+ /deterministic+ /debug:portable /targetframework:net11.0`) with `/runtime-async-` (ADR-0023) vs `/runtime-async+` (ADR-0232) against the shipped `.NET 11.0.0` reference pack (`Microsoft.NETCore.App.Ref/11.0.0/ref/net11.0`).

- **Hardware / OS**: Apple M5 Max (18 cores, arm64), macOS 27.2.1 (`macOS-27.2.1-arm64-arm-64bit-Mach-O`)
- **Toolchain / Runtime**: .NET SDK `11.0.100`, `Microsoft.NETCore.App 11.0.0`
- **JIT policy (matching ADR-0174 D11)**: `DOTNET_TieredCompilation=1`, `DOTNET_TieredPGO=1`, `DOTNET_TC_CallCountingDelayMs=0`, `DOTNET_TC_CallCountThreshold=30`, `DOTNET_ROLL_FORWARD=LatestMinor` (validating `.NET 11` runtime major on every launch), 240 call-counted warmup rounds per scenario (including bounded 128-receiver warmups for all four `parked-*` scenarios) followed by a 50 ms tier-promotion settle pause, 5 interleaved process launches (alternating `adr0023`/`adr0232` launch order), exact checksum parity enforced across all launches (with parked sinks pre-initialized to a `-1` sentinel and every slot validated post-drain).
- **Exact command**:

```sh
python3 bench/runtime-async/run-bench.py --launches 5 --json out/bench-runtime-async/results.json
```

### Emitted PE, Portable PDB, and metadata footprint (`AsyncBench.gs`)

| Metric | ADR-0023 (`/runtime-async-`) | ADR-0232 (`/runtime-async+`) | Delta |
| --- | ---: | ---: | ---: |
| Emitted PE size (`AsyncBench.dll`) | 61,440 B | **30,208 B** | **−50.8%** (−31,232 B) |
| Emitted Portable PDB size (`AsyncBench.pdb`) | 12,092 B | **7,812 B** | **−35.4%** (−4,280 B) |
| Total `TypeDef` rows | 64 | **28** | **−56.3%** |
| State-machine `<...>d__N` structs | 46 (36 `async` + 10 `suspend`/`go`) | **10** (0 `async` + 10 `suspend`/`go`) | **−78.3%** (100% of `async` SMs removed) |
| Total `MethodDef` rows (`MethodImplAttributes.Async`) | 165 (0) | **93** (36) | **−43.6%** |

### Async call-chain throughput and heap allocations (`async func`)

All medians are over 5 interleaved launches; `bytes_per_op` measures exact process-wide allocated bytes via `GC.GetTotalAllocatedBytes(precise: true)`.

| Scenario (3-deep `@MethodImpl(NoInlining)` chain) | ADR-0023 ns/op | ADR-0232 ns/op | Speedup | ADR-0023 B/op | ADR-0232 B/op |
| --- | ---: | ---: | ---: | ---: | ---: |
| `task-chain-sync` (`Task[int32]`, sync fast path) | 32.45 | **6.52** | **4.98×** | 216.0 | **0.0** (−100%) |
| `valuetask-chain-sync` (`ValueTask[int32]`, sync fast path) | 17.49 | **5.22** | **3.35×** | 0.0 | **0.0** |
| `task-chain-yield` (`Task[int32]`, `await Task.Yield()`) | 801.33 | **333.55** | **2.40×** | 300.3 | **184.0** (−38.7%) |
| `valuetask-chain-yield` (`ValueTask[int32]`, `await Task.Yield()`) | 797.49 | **358.73** | **2.22×** | 327.7 | **184.0** (−43.9%) |
| `task-chain-tcs` (`Task[int32]`, pending `TCS`) | 445.73 | **416.24** | **1.07×** | 432.0 | 488.0 (+13.0%) |

Key observations for `async func`:

- **Synchronous fast paths**: CoreCLR's direct runtime-async calling convention eliminates all three intermediate `Task<int32>` allocations (`216 B/op -> 0 B/op`) and accelerates 3-deep `Task` chains by **4.98×** and `ValueTask` chains by **3.35×**.
- **Yielding / suspending paths**: `Task.Yield()` chains run **2.22×–2.40×** faster with **38.7%–43.9%** lower heap allocation per operation. Pending `TaskCompletionSource` chains are **1.07×** faster with slightly higher per-op allocation (+56 B/op for continuation frame headers).

### ADR-0174 D11 channel & parked-goroutine evaluation (`async func` vs `suspend func`)

To evaluate whether ADR-0174 D4 `suspend func` and `go` goroutines should move from `PoolingAsyncValueTaskMethodBuilder` state machines onto Runtime Async, `AsyncBench.gs` pairs explicit `async func ... ValueTask` channel workloads (which switch between ADR-0023 `AsyncValueTaskMethodBuilder` and ADR-0232 Runtime Async) against identical ADR-0174 `suspend func` / `go` controls (`PoolingAsyncValueTaskMethodBuilder`, which stay on D4 in both builds). For the `parked-200k-*` rows, `B/op` reports retained live-heap bytes per parked receiver (`GC.GetTotalMemory(forceFullCollection: true)` delta across 200,000 simultaneously parked receivers), while the park/drain stopwatch pauses across the settling sleep and forced full-GC heap snapshot so `ns/op` isolates parking and draining work.

| Scenario | ADR-0023 ns/op | ADR-0232 ns/op | Speedup | ADR-0023 B/op | ADR-0232 B/op |
| --- | ---: | ---: | ---: | ---: | ---: |
| `chan-buf64-async` (`chan[int32](64)`, `async func ValueTask` loop) | 54.63 | 66.09 | 0.83× | 0.0 | 0.0 |
| `chan-buf64-suspend` (`chan[int32](64)`, ADR-0174 `suspend`/`go` control) | 70.46 | 66.81 | 1.05× | 0.0 | 0.0 |
| `chan-rendezvous-async` (`chan[int32](0)`, `async func ValueTask` loop) | **63.93** | 73.07 | **0.87×** | 0.0 | 0.0 |
| `chan-rendezvous-suspend` (`chan[int32](0)`, ADR-0174 `suspend`/`go` control) | 70.82 | 68.27 | 1.04× | 0.0 | 0.0 |
| `chan-call-rendezvous-async` (`chan[int32](0)`, per-op `async ValueTask` call) | 102.33 | **91.58** | 1.12× | 144.0 | **64.0** |
| `chan-call-rendezvous-suspend` (`chan[int32](0)`, per-op `suspend func` call) | 104.33 | 99.06 | 1.05× | **0.0** | **0.0** |
| `parked-200k-d1-async` (200k parked `ValueTask`, depth 1) | **445.19** | 780.41 | **0.57×** | **288.0** | 416.0 |
| `parked-200k-d4-async` (200k parked `ValueTask`, depth 4) | 1,288.81 | **935.75** | **1.38×** | 648.0 | **584.0** |
| `parked-200k-d1-suspend` (200k parked `go`+`scope`, depth 1 control) | 1,313.62 | 1,378.32 | 0.95× | 618.5 | 618.5 |
| `parked-200k-d4-suspend` (200k parked `go`+`scope`, depth 4 control) | 1,884.64 | 2,579.90 | 0.73× | 1,021.2 | 1,021.3 |

### ADR-0174 evaluation recommendation

**Keep `suspend func`, inferred-suspending functions, and `go` goroutines on ADR-0174 D4's `PoolingAsyncValueTaskMethodBuilder` state-machine model in `.NET 11`. Do not propose moving `suspend func` onto Runtime Async yet.**

Three measured regressions against ADR-0174 D11's budgets drive this decision:

1. **Steady-state zero-allocation parking (`chan-call-rendezvous`)**: ADR-0174 D4's `PoolingAsyncValueTaskMethodBuilder` sustains **0.0 B/op** across per-call suspending rendezvous helpers (`chan-call-rendezvous-suspend`), whereas `.NET 11` Runtime Async still allocates **64.0 B/op** (`chan-call-rendezvous-async`, confirming `dotnet/runtime#129004` — CoreCLR Runtime Async does not pool `ValueTask` continuations).
2. **Depth-1 parked-receiver memory and park/drain latency (`parked-200k-d1-async`)**: At suspension depth 1 (ADR-0174 D11's primary memory row), Runtime Async retains **416 B/receiver** vs **288 B/receiver** for ADR-0023 (**+44.4% live heap**) and is **1.75× slower** (`780.4 ns/op` vs `445.2 ns/op`). Runtime Async only wins on parked memory and park/drain latency at deeper call stacks (depth 4: **584 B** vs **648 B**, −9.9%; **1.38×** faster).
3. **Loop-inline rendezvous hand-off throughput (`chan-rendezvous-async`)**: Continuous per-iteration suspension inside a loop is **14.3% slower** under Runtime Async (`73.1 ns/op` vs `63.9 ns/op`, **0.87×**) than resuming a single already-boxed state machine.

**Revisit criterion**: Re-open a follow-up ADR for `suspend func` on `.NET 12+` if CoreCLR adds pooled/reusable continuation allocation for `ValueTask` runtime-async methods that matches `PoolingAsyncValueTaskMethodBuilder`'s 0 B/op steady-state budget and depth-1 parked footprint. Conversely, for explicit `async func` methods, the measured **3.35–4.98×** sync-path speedups, **2.22–2.40×** yield-path speedups, **−50.8%** PE size reduction, strict unsuppressed `dotnet-ilverify 11.0.0` verification (#6345), and zero remaining async conformance failures strongly support proceeding toward Slice 4 graduation once `cs2gs-corpus` and NativeAOT/R2R gates clear.
