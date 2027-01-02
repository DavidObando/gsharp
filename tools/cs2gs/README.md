# cs2gs — C#→G# migration tool & gap-discovery pipeline

`cs2gs` translates idiomatic C# into **canonical G#**, then drives the result
through a four-stage verification pipeline and produces distributable
HTML + JSON reports. It serves **two objectives** (issue #914):

1. **Migrate** real C# applications to faithful, canonical G# (Roslyn-based
   front end → G# code model → printer).
2. **Discover G# compiler gaps** — every construct that fails to translate,
   compile, IL-verify, or reach test parity is captured as a structured,
   deduplicated triage record that can be filed as a compiler issue.

The full design contract lives in
[`docs/adr/0115-csharp-to-gsharp-migration-tool.md`](../../docs/adr/0115-csharp-to-gsharp-migration-tool.md)
(§B canonical translation rules, §C pipeline, §D triage schema, §E corpus &
oracle, §F reporting). This README is the operational quick start.

## Architecture

| Project | Responsibility |
| --- | --- |
| `Cs2Gs.CodeModel` | The G# code model (AST under `Ast/`) and the canonical `GSharpPrinter` (golden-tested), independent of Roslyn. |
| `Cs2Gs.Translator` | Roslyn C# front end. `CSharpToGSharpTranslator` + `CSharpTypeMapper` map C# syntax/semantics to the code model (the only project that references `Microsoft.CodeAnalysis.CSharp`). |
| `Cs2Gs.Pipeline` | The four ordered, short-circuiting migration stages, the triage builder + fingerprint, corpus discovery, and the `gsc` invoker. |
| `Cs2Gs.Report` | Aggregates a run into a self-contained `report.html` + `summary.json`. |
| `Cs2Gs.Cli` | The `cs2gs` command-line front end (`migrate` / `validate` / `report` verbs). |
| `Cs2Gs.Tests` | Unit + golden + live tests for all of the above. |
| `corpus/` | The curated C# **input** corpus (L1–L5) plus xUnit oracles. Isolated from `GSharp.sln`; see [`corpus/README.md`](corpus/README.md). |

Why Roslyn here does not contradict ADR-0027 (no Roslyn *in the compiler*):
`cs2gs` uses Roslyn as an **external, offline C# reader** in a separate process;
`gsc` gains no Roslyn dependency. See ADR-0115 §A.

Named arguments on delegate invocations and claimed recursive local functions
are normalized to parameter slots, with omitted defaults supplied explicitly.
When that reorders operands, call-local spills preserve receiver evaluation,
argument reads, implicit conversions, and `ref`/`out`/`in` aliases in C# source
order. Spills stay inside conditional calls and repeated loop conditions.
Storage for reordered `out` declarations stays in its enclosing statement or
function body, independently of the guarded argument evaluation.
For a conditional `out var` call, reads after the `if` need no assertion when
the call's success and the failure arm both prove a non-null value. The
failure-arm analysis recognizes simple assignments and nested `if` statements.
Top-level reference spills use an immediately invoked function so managed
references stay on the stack rather than becoming static fields.
Ordinary method calls retain their native G# named arguments.

Reassigned setter `value` parameters use a mutable local, like reassigned
method parameters. A null literal stored by deconstruction into an oblivious
reference property uses `default(T)` when its emitted setter requires `T`.
This does not change the property's signature or metadata.
Plain assignments to imported indexers in nullable-disabled code also use
`default(T)` for null literals when the emitted setter requires `T`.
Nullable setter values and dictionary initializers keep `nil`.

LINQ query syntax uses anonymous scope objects when the selected operator
quotes its selectors. A `let` reference member can infer its nullable type
from the emitted expression. In nullable-disabled code, a `Queryable.Where`
null comparison can narrow a `let` member in later clauses of the same query
body. Query continuations keep their existing type handling. Operators that
take delegates keep the tuple lowering even inside an expression tree.
An inferred selector that returns a nullable anonymous member declares a
nullable result.
A nested lambda passed to a delegate parameter inside a quoted expression
produces a `CS2GS-QUOTED-DELEGATE` warning when G# emits a delegate constant.
Compiled trees and in-memory queries can invoke that delegate. Providers that
translate the tree, such as EF, can fail because the shape differs from C#.
#6960 tracks preserving the lambda node. Capturing an enclosing tree parameter
remains an error. A nested `Expression<TDelegate>` argument otherwise keeps
its quote.

When a call can infer a delegate from an assignment or increment/decrement
lambda body, cs2gs uses an explicit `return` to retain the C# value-delegate
overload. Void delegates still discard the result.

C# numeric operators retain Roslyn's promoted operand and result types.
For example, `byte + byte` emits an `int32` operand so G# computes an
`int32` result. Unchecked arithmetic that stores only the same low bits can
keep a narrow operation. A literal shift widens a narrow count explicitly
to keep the left operand's width. Updates that need the promoted value
preserve the target and convert the result back to the storage type. If
the right side awaits, the update keeps the receiver and indices, not a
managed reference, across suspension. A value-type receiver keeps its
storage; a reference-type receiver keeps the object selected before the update.
Numeric increments and decrements also capture unstable generic receivers once.
Narrow C# enum arithmetic also converts back through the C# underlying type;
G# enum declarations themselves are still `int32`-backed.
Lifted enum compound assignments preserve a missing value and evaluate the
right operand once. Lifted updates of `uint`, `long`, or `ulong` enums report
`CS2GS-WIDE-ENUM-UPDATE` when the result can exceed G#'s enum storage.
Numeric casts from `uint`-backed enums reinterpret the stored bits before
converting. Enum constants without a bit-preserving `int32` representation block
migration with `CS2GS-WIDE-ENUM-VALUE`.
Lifted increments and decrements keep an absent value absent.
Calling `ToString()` on an absent nullable enum produces
the empty string. A nullable enum `ToString` method group boxes the current
value when it creates the delegate, including C#'s nil-receiver check.

Generic local recursion graphs use original declaration identity; constructed
type arguments remain on calls. Generic/ref/variadic/ref-kind exclusions keep
their entire cycles on the existing lift fallback. G# now supports consecutive
non-capturing generic declaration regions, but this milestone does not retire
those translator fallbacks or enable ref-returning literals. See
[`generic-local-recursion.md`](../../docs/generic-local-recursion.md) for exact
visibility, overload rules and exclusions.

Outside quoted expressions, `==` and `!=` between anonymous objects compare
their references, while `Equals` compares members. Anonymous types emitted
in different namespaces still use separate generated declarations.

## Null-flow widening

Authored `null` and `null!` can widen translated-source declarations to nullable
references, including positional constructor parameters and their generated
properties, and collection elements (`List<T>` → `List<T?>`). Collection-element
ownership is independent of whether the collection reference is nullable.

An inferred oblivious selector can pass null through when its consumers
accept nullable results. A sequence passed to a parameter with a fixed
non-null element type keeps the selector's existing assertion when G# cannot
pass the sequence without checking its elements.

For an inferred single-element array of lists or a local `Func<List<T>>`,
cs2gs can keep nullable elements from an inferred LINQ `Select` without a
cast or copy when all reads test the list elements for null in the same
method. An inferred sequence local must feed only that materializer.
A typed null or default can use an explicit nullable selector result.
If any result cannot use the nullable type, both the selector and the list
retain their original types.
A fixed local result that keeps an assertion on a selector proved nullable reports
`CS2GS-FIXED-SELECTOR-NULL` at the selector.

The remaining cases include `foreach` bodies that check their element for
null, explicit scalar locals such as `string v = q.First()`, reads through a
local such as `z.Value`, and projected lists passed to methods. Factory and
task cases still include `ConditionalWeakTable.GetValue` and `Task.WhenAll`.
Reading `Task.Run(...).Result` into an explicitly typed oblivious local can
also retain the lambda assertion.

In a `#nullable disable` file of an enabled project, an inferred local can
keep a nullable call result. cs2gs checks it at an unguarded dereference,
not when it stores the value. Extension receivers stay nullable unless an
emitted non-null receiver parameter requires a check.

A single `CanWiden` decision requires complete source-scope discovery and a
compatible consumer for every read. Scalar and element keys use the same full
run traversal and parameter/contract aliases, including setter `value` reads.
A write-only scalar field/property seeded only by its own null initializer has
no observed nullable consumer and keeps its declared contract and existing value
bridges. Parameter-forwarded stores, positional aliases and source hierarchies
still join the closure.
An oblivious getter whose external contract fixes the reference type can
return null without asserting it. This includes computed indexers and
nullable results from conditional access, conditional expressions, and
switch expressions.
Collection storage and propagation consult that same decision; local aliases and
indexers cannot independently widen an unapproved null-flow position. Approved
null-flow seeds and established CLR/provider/covariant projections are separate
contributions, unioned in the declaration/value flow. An unseeded position is not
a pinned position: pre-existing repairs survive unless this closure explicitly
rejects the connected position. Literal-null local initializers already projected
on main remain legacy seeds; they still join and respect any new producer alias
closure. Conditional, switch and coalescing inputs connect
every branch producer before the closure is decided. New reference-element
widening is limited to exact BCL `List<T>`, one-dimensional arrays and
`IEnumerable<T>`, with source-owned incoming producers. Custom collection runtime
types and imported container inputs pin the closure, even in nullable-enabled C#.
Source-only virtual/override/interface hierarchies widen all-or-none through the
same decision; any imported member pins the connected hierarchy. Local-function
parameters participate through their own bodies; opaque captures still pin. Guard-dominated
reads retain main's non-null forwarding behavior. Imported or fixed contracts,
and unclassified reads such as enumeration,
patterns and opaque captures, pin the connected declarations. This may leave an
explicit null argument as a compile error; adding a throwing G# `!!` is not a
substitute for C# null pass-through. Deconstructed collection elements pin until
their consumers are classified, and initializer conversions must satisfy the
conversion operator's input contract. Authored expression-tree suppressions
retain the emitted-member rule rather than the injected-bridge exemption.
Built-in string concatenation (`+` and `+=`) accepts nil as empty, so C# `!`
operand suppressions do not become throwing G# checks at that sink.
Non-string reference operands and generic operands that can be null use `string.Concat(object?)`.
Interpolated strings keep their native format holes, which also render null as empty.

Collection initializers and collection expressions lowered to `Add` calls use
the selected parameter types to preserve constant numeric conversions and array
covariance. An array cast keeps the original array instance.

Object initializers keep the literal form when it runs the same construction.
If a literal would skip the selected parameterless constructor, cs2gs emits
`T() { Member = value }` so the constructor runs before the member writes.
In control-flow heads and exception filters, parentheses separate exposed
braces from the body. For implicit parameterless construction of a
primary-constructor struct, the translator keeps equivalent literals. If a
literal would run member initializers that C# skips, the translation starts
from `default(T)` and applies the member writes. This also skips boxing,
nullable wrapping, and user-defined conversions of primary parameters.

An instance call or indexer read snapshots a struct read from its class's
by-value auto-property before arguments can replace it. The snapshot local
takes the camel-case member name, such as `current` for `Current`. If that
name is a keyword or appears in the receiver expression, the local adds
`Value`, such as `currentValue`. If neither name is usable, cs2gs reports the
receiver as unsupported. Field and local receivers that are C# variables
retain storage semantics. The defensive copies for get-only or init-only
properties, and for `Deconstruct` on a property value, use the same names.

Calls and initializers pin an integer constant to the C# parameter type
when a narrower G# overload could change selection, including where a different
argument makes the narrower overload competitive. If the other call arguments
can match their parameter types with literal suffixes, those suffixes keep the
wide constant unchanged. A reference conversion preserves the original integer
type when the value is boxed, including when an expanded `params object[]`
overload competes with an `object?` parameter.

Coordinated interpolated-string handlers use the translated call or constructor
type arguments for captured parameters and the handler. Where a forwarded
class-constrained `T?[]` retains `?` but an unconstrained handler constructor
slot erases it, the handler uses a nullable argument at that slot. Boxing an
absent nullable value for an `object?` constructor parameter passes nil.
Explicit handler construction keeps its selected constructor and arguments.
The call adapts the resulting value when the coordinated parameter differs
only in reference annotations that erase to the same CLR type.

## Build

```sh
dotnet build GSharp.slnx -c Release -graph --no-restore
```

This builds the compiler (`gsc`) and all `cs2gs` projects. Produced assemblies:

- CLI: `out/bin/Release/Cs2Gs.Cli/cs2gs.dll` (AssemblyName `cs2gs`)
- Compiler: `out/bin/Release/Compiler/gsc.dll` (AssemblyName `gsc`)

IL verification (stage 3) uses the repo's local `ilverify` tool — restore it
once with `dotnet tool restore` at the repo root.

## Install as a .NET tool

`cs2gs` ships as the `Gsharp.Cs2Gs` package (exposes the `cs2gs` command). A
.NET 10 runtime is required.

```sh
dotnet tool install --global Gsharp.Cs2Gs
cs2gs migrate --help
```

## Run

### `migrate` — create and verify a mirrored G# repository

Build the C# repository in the same configuration before migration to use its
reference assemblies. If MSBuild loads a project reference from source instead,
`CS2GS-SOURCE-REFERENCE-FALLBACK` names the assembly in stderr and `translate.log`.
Translation can continue, but its output can differ from a built checkout even
when there are no C# binding errors.

```sh
dotnet out/bin/Release/Cs2Gs.Cli/cs2gs.dll migrate \
  --corpus /path/to/csharp-repository \
  --out /path/to/gsharp-repository \
  --config Release
```

| Option | Meaning |
| --- | --- |
| `--corpus <dir>` | Source repository root (default `tools/cs2gs/corpus`). |
| `--out <dir>` | Empty destination repository (required by default). |
| `--artifacts <dir>` | Validation runs root (default `<out>.cs2gs-runs`). |
| `--diagnostic-run` | Preserve the historical timestamped corpus/CI layout. |
| `--app <id>` | Diagnostic-run only; migrate one app (repeatable). |
| `--gsc <path>` | Override `gsc.dll` (default `out/bin/<Config>/Compiler/gsc.dll`). |
| `--config <name>` | Build config used to locate `gsc` (default `Release`). |
| `--translate-only` | Repository mode: run stage 1 only, then stop (see `validate`). |
| `--stop-after <stage>` | Run the stages up to and including `translate`, `compile`, `ilverify` or `test-parity` (default). `compile` includes the redundant-`!!` polish, so the migrated tree is final without running test parity (issue #4853). `--translate-only` selects the same stages as `--stop-after translate` but keeps its own reporting: it does not mark apps unverified, because the nightly pairs it with `cs2gs validate` shards. |
| `--sdk-version <v>` | Repository mode: pin `Gsharp.NET.Sdk` to exactly `<v>` (default: the newest local nupkg). A local nupkg of `<v>` is staged into `.nugs`; otherwise `<v>` must be on nuget.org, such as a published release; the mirror's generated `nuget.config` lists only nuget.org and the local `.nugs` feed (issue #4631). |
| `--sdk-pin <where>` | Repository mode: `project` (default) writes `Sdk="Gsharp.NET.Sdk/<v>"` into every generated project; `global-json` writes the version under `msbuild-sdks` in the root and nested `global.json` files and leaves every `Sdk` attribute bare. |

**SDK pinning (issue #4631).** MSBuild lets a versioned `Sdk="Name/Version"`
attribute silently override a `global.json` `msbuild-sdks` pin, so the two
modes never mix: under `--sdk-pin global-json` every mirrored project, including
an excluded project rebound onto the SDK, gets the bare name. Every nested
`global.json` is updated with the same SDK pin because MSBuild uses the nearest
file; all other settings in each file are preserved. A source
`global.json` that already pins `Gsharp.NET.Sdk`, at the root or in a non-template
nested scope, is an error in `project` mode during migration or validation.
Rebinding and validation recognize each entry in a multi-SDK `Sdk` attribute,
top-level `<Sdk Name="..." Version="...">` elements, and SDK `<Import>` elements.
Translated, excluded, and copied native projects, plus shared `.props`,
`.targets`, and other MSBuild `*proj` files, use the same pin and retain
unrelated SDK declarations and their order. .NET template payloads and
project- and item-template payloads referenced by Visual Studio `.vstemplate` files remain unchanged,
including their `global.json` files, and are excluded from pin writing and validation.
Explicit SDK elements and imports keep their declaration style rather than gaining
a second implicit SDK import. Global-json migration replaces an old root G# pin,
including malformed versions or case-variant duplicates, just as it does for nested files.
`validate` takes the pin from the migrated tree: the `global.json` pin, or
else the one version its buildable MSBuild files record. Project mode rejects every
unversioned G# SDK declaration, including explicit SDK elements and imports;
only global-json mode permits bare declarations. A tree that pins in both
places, or a disagreeing `validate --sdk-version`, is an error rather than a
tie-break. An excluded project that already builds with `Gsharp.NET.Sdk` is
rebound to the run's pin too.
The resolved version also pins isolated stage-4 library parity projects. If its
exact nupkg is unavailable locally, parity restore may use the configured NuGet
sources rather than switching to a newer SDK or silently skipping the pin.

Repository mode preserves relative directories, copies non-C# files, translates
checked-in `.cs` files to `.gs`, and transforms `.csproj` files to `.gsproj`.
The mirror is a repository, not a bag of projects (issue #3772): every `.sln`
is mirrored under its own name with its project paths retargeted — the
repository's own sources anchor the repository root by that file name — and the
`.slnx` conversion is written beside it, because only the XML format can
type-tag a `.gsproj`. A project `--exclude` removed from the run keeps its
project file too when it has no `.cs` sources of its own (it was already G#, so
the mirror carries its complete source set); dropping it would leave a project
directory whose consumers reference a project that is not there. Such a project
is rebound onto the same pinned `Gsharp.NET.Sdk` as every other mirrored
project — a mirror has no in-tree bootstrap toolchain to resolve — and a
`ProjectReference` the run did not translate becomes
`ReferenceOutputAssembly="false"`: the reference exists to get the project
BUILT, while the assembly the consumer compiles against comes from the SDK. As
a compatibility rewrite, literal
Nerdbank.GitVersioning versions below `3.11.13-beta` are upgraded in projects
and shared MSBuild props. Build outputs, logs, triage records,
`run.json`, `report.html`, and `summary.json` stay outside the destination under
the artifacts root.

Compiler-gap CI uses the legacy layout explicitly:

```sh
cs2gs migrate --diagnostic-run \
  --corpus tools/cs2gs/corpus \
  --out cs2gs-runs
```

### `validate` — run stages 2–4 for a subset of an already-migrated tree

The self-migration gate outgrew a single CI job (issue #3668): once a cascade
clears, apps stop short-circuiting at translate and start paying for compile +
ILVerify + test-parity. `migrate --translate-only` plus N `validate` shards is
the same work split across runners.

```sh
# One whole-repository translate pass.
cs2gs migrate --corpus "$repo" --out /tmp/migrated --artifacts /tmp/runs \
  --config Release --translate-only --exclude ...

# N independent shards over the SAME migrated tree.
# Run capture and validation on the SAME runner (issues #4633 and #5443).
cs2gs capture-test-oracle --corpus "$repo" --out /tmp/shard1/csharp-tests \
  --app test/Example.Tests/Example.Tests.csproj --exclude ...
cs2gs validate --corpus "$repo" --migrated /tmp/migrated \
  --artifacts /tmp/shard1 --manifests /tmp/runs/<runId> \
  --csharp-test-oracle /tmp/shard1/csharp-tests \
  --config Release --exclude ... --app test/Example.Tests/Example.Tests.csproj
```

Each shard captures only its selected apps. An existing non-test app needs no
oracle; an unknown app ID is an error. Capture failure leaves no oracle for
that app, so validation fails closed. Do not copy test-name oracles between
runners: installed targeting packs can change environment-dependent theory rows.
The comparator retains exact names and duplicate counts.

`validate` refuses to run without `--csharp-test-oracle`, unless
`--count-only-test-parity` says explicitly that per-test-name parity is being
skipped (see below).

Two invariants make this safe, and both are load-bearing:

* **Translation stays ONE whole-repository pass.** Linked sources (e.g.
  `test/Shared/EmittedOracle.gs`) are compiled into several projects, and
  `TranslateStage` cross-checks that such a file translates identically in all
  of them. When the translations differ, `CS2GS-LINKED-SOURCE` names the
  projects and their nullable settings, shows the first difference, and
  points to the linked `Compile` item when it can locate the item in a project
  file. That guard only exists when every project translates in the same
  run, so `validate` never runs the translate stage — it is absent from the
  shard's stage list by construction, not skipped at runtime.
* **`--exclude` is never a sharding mechanism.** It defines the *discovered*
  app set, and every job must pass the identical list; excluding a project that
  another app project-references breaks reference resolution and manufactures
  phantom cascades. `--app` / `--shard` narrow what is *executed*.

Each shard writes a partial `run.json`; `build/merge-selfmig-runs.py` merges
them with the translate pass's results back into a single whole-run shape.
See `build/run-cs2gs-selfmig-{migrate,validate,gate}.sh` and
`.github/workflows/cs2gs-apps-nightly.yml`; `build/run-cs2gs-selfmig.sh`
remains the equivalent single-job reference path for local proofs.
Both migration entrypoints select `--sdk-pin global-json`
to create a shared G# SDK pin in the migrated repository. The checked-in root
`global.json` selects only the .NET SDK; migration preserves that selection and
updates buildable nested G# SDK scopes to the resolved local package version.
Validation shards follow the migrated tree's recorded pin.

Validation manifests retain original source provenance (ADR-0196, issue #4801).
Authored sources, including inventoried checked-in generated code, must hydrate
from the authoritative `--corpus` tree and fail if missing or outside that root.
Retained compilation inputs under non-inventoried `bin`/`obj` build directories
instead carry their actual producing syntax-tree text, SHA-256 and project
ownership in `generatedSource`. A clean Release validator can replay a Debug
producer without reading stale producer paths or regenerating different source.
The original source-declared Fact count and budget policy are unchanged.
Old manifests without generated evidence still fail on absent intermediates;
they must be produced again, not repaired by guessing historical contents.

### The PR-time translation guard (retired, issue #3836)

The PR-time translation guard was retired at the
cut-over: `main` is G# source and CI compiles it directly, so there is no C# to translate
per PR. The nightly `cs2gs-apps-nightly` workflow translates the C# line
(`cs2gs/csharp-0.4`), Oahu and Code Exploder instead. The history is in git (v0.4.1270).

#### Banked nightly applications

`apps-nightly-banked.json` records application legs that have passed the complete
nightly pipeline. Use the result file's `app` identity, not a project path.
Each identity protects all projects in that application leg.

Bank an application only after every project has `succeeded: true`,
`unverified: false`, and all four stages have passed.
Keep the run, source commit, and verified project inventory in the banking PR.
A translate-only result is not complete validation, even if its summary says green.

The gate files regressions on `main` with one `P0` label for banked applications.
Other failed applications get `P1`.
An existing issue keeps its higher priority.
Banking does not change project selection, stage floors, or required PR checks.

### `report` — regenerate a report from an existing run

```sh
dotnet out/bin/Release/Cs2Gs.Cli/cs2gs.dll report --run /tmp/cs2gs-run/<runId>
```

`--out <dir>` overrides the output location (defaults to the run dir).

## The four-stage pipeline (ADR-0115 §C)

Stages run in order and short-circuit: a failure stops that app and records a
triage artifact; later stages are reported as `skip`.

1. **Translate** — C#→G# via Roslyn; round-trips the printed G# back through the
   parser. Failures → category `translation-unsupported`.
2. **Compile** — invokes `gsc` (`/target:exe|library /out: /reference:`).
   Failures → `compile-error`.
3. **IlVerify** — runs `ilverify` over the emitted assembly (ports the repo's
   `IlVerifier` recipe, with two cited false-positive ignore bundles).
   Failures → `ilverify-failure`.
4. **TestParity** — for executables, byte-compares stdout against the captured
   C# baseline; for libraries, builds a G# xUnit test project (local
   `Gsharp.NET.Sdk`) and compares the passing/failing test set against the C#
   xUnit oracle. Failures → `test-parity-failure`.

#### The self-migration stage floor (`selfmig-baseline.json`, #4058)

`greenFloor` and `greenApps` protect the fully-green set. `stageFloor` protects
each remaining red app from silently moving backward within the fixed pipeline:

```json
"stageFloor": {
  "test/Core.Tests/Core.Tests.csproj": "compile"
}
```

The value is the **furthest attempted stage**, not the furthest passed stage.
Both `passed` and `failed` prove that a stage was reached; `skipped` and
`not-applicable` do not. Thus a red app that fails at `test-parity` has a
`test-parity` floor, while a run in which it fails at `compile` is a regression.
Missing, duplicate, out-of-order, or unknown stage rows fail closed.

Advancement is advisory so the PR that earns a win can pass: the gate prints
the old and new stages to bank in `stageFloor`. When an app becomes fully
green, move it from `stageFloor` to `greenApps` and advance `greenFloor` in the
same verified re-baseline. New red apps are reported until their observed
stage is added. Removed apps fail while still named by either identity ratchet;
remove them only in the corpus-changing PR.

The gate never lowers or deletes a floor automatically. A deliberate new gap
therefore requires an explicit re-baseline, with the evidence and reason added
to the top-level `comment` string. JSON comments are not valid baseline
metadata.

#### The test-parity failure allow-list (`selfmig-test-allowlist.json`, #3885)

Some migrated tests cannot pass, and should not be made to. A test that asserts
on its **own repository's source layout** is spelling-coupled to the toolchain
that produced it: `test/Sdk.Tests` reads `Gsharp.NET.Sdk.csproj` and matches
`Contains("SemaphoreSlim updateGate")`. The mirror correctly holds `.gsproj` and
G# syntax, so those assertions fail there — and relaxing them would weaken a
real guard in the *unmigrated* repository. That is a policy question, not a
defect.

`tools/cs2gs/selfmig-test-allowlist.json` names those tests individually. An app
whose mirrored failures are a **subset** of its entries reports green; the run
still names every allow-listed failure it excused. The rules are enforced by
`Cs2Gs.Pipeline/TestParityAllowList.cs`, not merely written down:

* an entry names **one test** (`Class.Method` at minimum, no wildcards), and
  matching is anchored at the method — a namespace or class prefix matches
  nothing, so allow-listing a whole app or class is *not expressible*;
* `reason` is **mandatory** and substantive; `issue` must be `#<number>` when
  present. An unexplained entry fails the load, it is not silently honoured;
* a failure **not** on the list still fails the app, even alongside allow-listed
  ones — and a run whose named failures do not account for every failure its own
  summary counts refuses the allow-list outright;
* the #3872/#3869 evidence that tests actually **ran** is never waived: an app
  executing zero tests, or fewer than its C# original's `[Fact]` count, fails
  whatever is listed;
* an entry whose test **starts passing** is reported as stale (`no longer
  failing — remove from the allow-list`) by the gate, advisory rather than fatal
  so that fixing a test is never punished with a red gate.

It is deliberately a separate file from `selfmig-baseline.json`: that one is a
ratchet (`greenFloor`, `greenApps`, the ceilings) edited when a run banks a win;
this is a policy register edited when a test's premise stops holding. Real
defects under investigation do **not** belong here.

#### Per-test-name parity (`selfmig-test-name-baseline.json`, #4633)

A mirrored test project passes only when it runs the same test cases as its C#
original, name for name. A count was not enough: the old check asked for exit 0
and at least as many cases as the original had `[Fact]` methods, so `[Theory]`
rows were never counted and `test/Core.Tests` could lose 2,371 of its 10,920
cases and stay green.

* **The oracle** is the C# original's xUnit *discovery*, not a second run:
  `cs2gs capture-test-oracle` builds each test project (Release) and records
  `dotnet test --list-tests` as `<sanitized app id>-<hash>.csharp-tests.json`. The nightly does
  this once, after translation, and ships the files to every shard.
* **The comparison** reads the migrated run's TRX. Both sides pass
  `-- xUnit.MethodDisplay=ClassAndMethod`, which overrides the repository's
  `methodDisplay: method`, so every name is fully qualified
  (`Ns.Class.Method(args)`). Names are a multiset, and the #2833 record
  `ToString` normalization applies. A theory xUnit does not pre-enumerate
  (non-serializable data) is one bare name in discovery and a result per row in
  execution; its rows satisfy the bare name, and that is the only case whose
  row count is not checked.
* **Fails closed.** A configured oracle directory without a file for the app
  (`TEST-ORACLE-MISSING`), an unreadable oracle or TRX, and zero migrated
  results all fail the app. The failure allow-list excuses a failing case, never
  a missing one.
* **The baseline** names each understood difference: `missing` (one C# name,
  optionally `count` times), `extra` (one migrated name), `rows` (one theory
  method whose rows render differently but pair up by argument names), or
  `renamed-argument` (one theory method whose parameter `argument` is named
  `renamedTo` in the migrated build; a row is excused only when that rename
  alone turns it into a migrated row). `reason` and `issue` are mandatory, and an
  entry that stops matching is reported as stale. A difference caused by a
  cs2gs or gsc defect is a P0 self-migration bug, and its entry cites that issue.
* **Auditable.** Every completed mirrored run records `testNameParity` (mode,
  C# and migrated case counts, matched, missing, extra, explained) in
  `run.json` and the merged run, PASS or FAIL. The full lists are in the app's
  `test-name-parity.json`.

A fifth category cuts across all four: a stage that throws an unhandled
exception is a defect in `cs2gs` itself, not a property of the code being
migrated, and is recorded as `pipeline-crash` (issue #3804) with the C# file
the stage was working on and the stack trace in the run log. It is deliberately
*not* filed as `translation-unsupported`: a tool bug dressed up as a language
gap reads as already-triaged.

### Native while-pattern bindings

Positive single-binder C# while patterns use G# `while let` when translation
is faithful:

```csharp
while (Next() is string text && text.Length > 0) { Use(text); }
```

```gs
while let text = Next() as string {
    if !(text.Length > 0) { break }
    Use(text)
}
```

This removes L1's unconditional loop-condition hoist for common declaration
and type patterns. Complex patterns, reassigned binders, ref-like targets, and
spill-requiring receiver/guard expressions keep the conservative `while true`
body-hoist fallback.

### ILVerify exception policy

Static interface dispatch through a type parameter emits `constrained. T` before
`call` for both methods and property getters. ILVerify 11.0.0 and 11.0.1 report
`CallAbstract` and `Constrained` for this valid IL in both C# and G# assemblies.
The corpus globally ignores these diagnostic codes until a released ILVerify
includes [the upstream correction](https://github.com/dotnet/runtime/pull/132944).

Stage 3 does not treat green CI or an application that happens to run as proof
that invalid non-unsafe IL is acceptable. The Avalonia exception in #2671
is method- and diagnostic-scoped and requires a matching C#-built baseline.
It applies to Avalonia 11.2.7 XamlIl-generated
`XamlClosure_N::Build_N(IServiceProvider)` methods. The filter requires all of:

- `StackUnexpected`;
- the exact generated closure/method/signature convention; and
- XamlIl's exact object-slot mismatch, `found ref 'object'` to an expected
  reference type.

Other errors in the same assembly and other errors in a matching method remain
gating failures.

The proof used Oahu commit
`200e3b4c26c781368f74bbef098caea89bac8754` and its C# release artifact
`8365085850`. Both the original C# build and migrated G# build contain these
six identical diagnostics (paths normalized), hash
`d467dfc517fa448a1cff59f934afc11bbcebf5901910629db36ad63e8264bf50`:

| Method | Offsets | Triage fingerprint |
| --- | --- | --- |
| `BookLibraryView+XamlClosure_1::Build_1` | `0x1B`, `0x20`, `0xB1` | `sha256:9d0322446fc5a1cc4b78e2a66d5d83354b6e527fcd49d9f907fe63ccbb034a53` |
| `ConversionView+XamlClosure_2::Build_1` | `0x1B`, `0x20`, `0xD7` | `sha256:94a053bb50ec2721c8600fe77dd02aa29a401f95bf174b39b459218f5dfea5a7` |

Token-resolved ILSpy method disassemblies are identical after removing only
the RVA comment: BookLibrary
`d79a21c01d54baa12c9c7f689d1beba1b1dcd814160cfecf7048100f3f90cae4`;
Conversion
`66d3ea09ffba550e5d034135c085d9010c9ee85a6e003a2417132697e25ceeba`.
The raw IL streams have the same sizes/maxstack (183/9 and 221/9) but different
hashes because metadata row tokens differ between csc and gsc assemblies:

| Method | Original raw IL SHA-256 | Migrated raw IL SHA-256 |
| --- | --- | --- |
| BookLibrary `Build_1` | `9af2771d7ae3e81889e17959afe409fc31bd8bbb33a827ddc156e6ffd43bbfdc` | `91db5378181a2bbcc720ad9d5018034cb960df3ef04cf827b73aba885d05b679` |
| Conversion `Build_1` | `ef14249dfeb99e2455b14a06459735e5312fdfad05402724c69185234ffe6e1d` | `d81df7df85024b9ff4c5e5dd36fc3303d541687e75abcc57ba8917a0b723bfa7` |

Ownership is also observable before verification. Neither compiler's
`obj/Release/net10.0/Oahu.UI.dll` contains `XamlClosure` types. Avalonia's
`CompileAvaloniaXamlTask` writes
`obj/Release/net10.0/Avalonia/Oahu.UI.dll`; only that post-processed assembly
contains them, and it is byte-identical to the copied `bin` assembly. The
original pre/post hashes are `0f0d5e80…`/`f26eeb88…`; the migrated hashes are
`86f7e159…`/`f534dc90…`. The relevant checks are:

```sh
sha256sum obj/Release/net10.0/{,Avalonia/}Oahu.UI.dll \
  bin/Release/net10.0/Oahu.UI.dll
ilspycmd -l c obj/Release/net10.0/Oahu.UI.dll | grep XamlClosure
ilspycmd -l c obj/Release/net10.0/Avalonia/Oahu.UI.dll | grep XamlClosure
runtime=$(dotnet --list-runtimes | awk \
  '$1=="Microsoft.NETCore.App" && $2~/^10[.]/{gsub(/[][]/,"",$3); p=$3"/"$2} END{print p}')
ilverify bin/Release/net10.0/Oahu.UI.dll -s System.Private.CoreLib \
  $(find "$runtime" -maxdepth 1 -name '*.dll' -exec printf -- '-r %s ' {} \;) \
  $(find bin/Release/net10.0 -maxdepth 1 -name '*.dll' \
    ! -name Oahu.UI.dll -exec printf -- '-r %s ' {} \;)
ilspycmd -il bin/Release/net10.0/Oahu.UI.dll > proof.il
```

Invoking both exact methods from each assembly returns `TextBlock` and
`ProgressBar`, respectively. This establishes an upstream, runtime-valid
verifier exception; it does not excuse unrelated Avalonia or gsc diagnostics.
Applying the narrowed filter to either complete nine-error Oahu log leaves the
same `AboutView.!XamlIlPopulate` `DelegateCtor` error gating. That separate
diagnostic remains unsuppressed and is tracked by #2672.

## Construct coverage (ADR-0138)

The authoritative statement of C# 14 coverage is
[`coverage/csharp-construct-inventory.json`](coverage/csharp-construct-inventory.json):
one row per Roslyn node `SyntaxKind` with a status of `Translated`, `Lowered`,
`UnsupportedByDesign` (+rationale), `Gap` (+issue), or `Unclassified` (capped
by a never-raise ratchet). The human-readable rollup is generated into
[`docs/cs2gs-coverage-matrix.md`](../../docs/cs2gs-coverage-matrix.md).

- `cs2gs coverage` — report drift (exit 1) between the inventory, the
  Roslyn-surface golden, and the docs matrix.
- `cs2gs coverage --write` — after a Roslyn bump: append `Unclassified`
  skeleton rows for new kinds, canonicalize, regenerate golden + docs.

`ConstructInventoryGoldenTests` enforces all of it in CI; the
`UnsupportedByDesign` registry (consulted by every translator rejection)
must stay equal to the inventory's unsupported rows
(`TranslatorExhaustivenessTests`), so an accidental fallthrough is minted
`CS2GS-GAP` instead of hiding behind `CS2GS-UNSUPPORTED`.

G# cannot declare CLR `ref` fields, even in `ref struct` types. cs2gs
reports `CS2GS-GAP` at these declarations instead of emitting value fields.
It also rejects reference reassignment (`alias = ref value`). For `ref` and
`ref readonly` iteration it borrows each element from the original span or
from a directly callable ref enumerator, and reports a gap for other enumerator
patterns. An entry point with a ref loop keeps an explicit `Main`, so the
reference remains local. An iterator can read array-backed spans by value
when the loop body cannot observe a difference; other ref loops in iterators
report a gap. A `scoped ref` local keeps its alias and scope.

The `corpus/grid/G01…G14` apps are the per-construct differential fixtures:
one construct per `Constructs/<SyntaxKind>.cs`, executable, stdout
byte-compared C#-vs-G# in stage 4.

## Triage workflow & CI gate (ADR-0138)

The checked-in gap ledger [`triage/gaps.json`](triage/gaps.json) is both the
fingerprint↔issue map and the CI baseline:

```sh
# classify a run against the ledger (read-only)
cs2gs triage list --run cs2gs-runs/<runId>

# file issues for NEW fingerprints (dry-run by default; --file creates them,
# clustered by root cause, capped via --limit)
cs2gs triage file-issues --run cs2gs-runs/<runId> --file

# reconcile ledger statuses with GitHub (closed issue -> resolved; requires an
# Issue<N>* regression test or --no-test-reason)
cs2gs triage sync --write
```

`cs2gs migrate --diagnostic-run --baseline tools/cs2gs/triage/gaps.json`
gates on the ledger:
**NEW** or **REGRESSED** fingerprints fail; **KNOWN** open gaps are tolerated;
**STALE** entries warn (fail with `--baseline-strict`, the nightly mode); an
**unverified** app (skipped stage, no artifact) must be acknowledged in the
ledger's `unverifiedApps`. The `cs2gs` job in `.github/workflows/build.yml`
runs this on every PR; `.github/workflows/cs2gs-nightly.yml` runs strict mode
and auto-files issues for new gaps, opening a ledger-update PR.

## Triage & fingerprinting (ADR-0115 §D)

Every gap is written as a JSON triage artifact with a stable **fingerprint**:

```
fingerprint = sha256(category | stage | diagnostic.id | construct.kind | normalizedShape)
```

The fingerprint deliberately **excludes** `runId`, `appId`, and source positions
so the *same* gap deduplicates across apps and runs. The report groups
occurrences by fingerprint, so one compiler gap surfaced by three apps shows as a
single entry with three occurrences.

## Reports (ADR-0115 §F)

- `report.html` — a single self-contained file (no external CSS/JS/network
  references), deterministic, HTML-encoded; the per-app matrix plus gaps grouped
  by fingerprint.
- `summary.json` — the machine-readable aggregate (`run.json` + triage records).

## Corpus & how to add an app

The corpus (`corpus/`) is ordinary, idiomatic C# — the migration **input** — and
is intentionally ordered by increasing complexity (L1 simplest first) so the
smallest possible gap is isolated first. It is **isolated** from `GSharp.sln`
(its own self-contained `Directory.Build.props`), so changing it does not affect
the product build. To add an app:

1. Add a C# project under `corpus/<Level>-<Name>/`.
2. For executables, capture the stdout baseline; for libraries, capture the
   xUnit oracle into `<App>.Tests/baseline.tests.json` (see
   `corpus/capture-baselines.sh` / `corpus/trx-to-baseline.py`).
3. Re-run `migrate` to translate and verify it.

See [`corpus/README.md`](corpus/README.md) for the level matrix and oracle
details.

## Current migration matrix

| App | translate | compile | ilverify | test-parity |
| --- | --- | --- | --- | --- |
| `corpus/L1-Console` | PASS | PASS | PASS | PASS |
| `corpus/L2-Library` | PASS | PASS | PASS | PASS |
| `corpus/L3-Library` | PASS | PASS | PASS | PASS |
| `corpus/L4-Console` | PASS | PASS | PASS | PASS |
| `corpus/L5-Console` | PASS | PASS | PASS | PASS |
| `corpus/grid/G01…G14` (14 apps) | PASS | PASS | PASS | PASS |
| `corpus/CompileGap-Library` | PASS | FAIL (deliberate, ledgered wontfix) | skip | skip |

With `--baseline tools/cs2gs/triage/gaps.json` the run above gates green
(`1 known, 0 new, 0 regressed, 0 stale`): the single residual failure is the
deliberate `corpus/CompileGap-Library` fixture. G07's C# 14 `operator +=`
declaration stopped being a gap once #2834 gave it a canonical G# spelling
(`public func operator +=(amount int32)`), which in turn exposed and fixed
#2835 (source-declared delegate types were erased to structural arrow form).

The grid build-out filed the coverage backlog as
issues [#1879–#1934](https://github.com/DavidObando/gsharp/issues?q=label%3A%22gap%3Atranslate%22%2C%22gap%3Acompile%22%2C%22gap%3Ailverify%22%2C%22gap%3Aparity%22)
(37 translator gaps, 17 gsc gaps, 1 pipeline policy), each with a quarantined
fixture next to its grid app.

L1, L2, L4, and L5 migrate fully green end-to-end. L2 went green when #973/#974 were
fixed. L4 emits the **canonical** forms for an interpolated `: base(...)` argument,
a `struct` interface clause, and an inline BCL `out var x` now that #975/#976/#977
are fixed. L3 translates in full but is blocked at **compile** by a residual gap
(#985: `IEnumerable[T]` needs two `GetEnumerator` overloads differing only by
return type — GS0264 + GS0187). L3's `Advanced.cs` translates and compiles
standalone. L5 (inheritance/polymorphism, `is`/`switch` pattern matching, a
`yield return` iterator → `sequence[T]`, generic constraints) reaches **full
parity** by using only the canonical/compiling forms, and surfaces the next batch
of gaps (#986…#994) — captured as verified triage records (the constructs with
no canonical form, or that ICE/mis-compile, are held out of L5). As gaps are fixed
the frontier advances automatically — #938–#944 moved L3 to `translate PASS`, and
#973–#977 took L2 green and let L4 use the canonical forms.

## Discovered compiler gaps (objective 2)

| Issue | Construct | Diagnostic | Status |
| --- | --- | --- | --- |
| [#938](https://github.com/DavidObando/gsharp/issues/938) | Owned-`struct` methods (receiver-clause warning) | GS0314 (retired by ADR-0182) | resolved |
| [#939](https://github.com/DavidObando/gsharp/issues/939) | `for…in List[userType]` erases element type | GS0158 | resolved |
| [#940](https://github.com/DavidObando/gsharp/issues/940) | Static (`shared`) method overloads don't resolve by arity | GS0144 | resolved |
| [#941](https://github.com/DavidObando/gsharp/issues/941) | Binary `??` operator unsupported (only `??=` existed) | GS0005 | resolved |
| [#942](https://github.com/DavidObando/gsharp/issues/942) | `expr[i].Member` mis-parses `[i]` as type arguments | GS0005 | resolved |
| [#943](https://github.com/DavidObando/gsharp/issues/943) | Generic-interface constraint `[T IComparable[T]]` won't parse | GS0005 | resolved |
| [#944](https://github.com/DavidObando/gsharp/issues/944) | No user-indexer declaration form; attempts crash | GS9998 | resolved |
| [#973](https://github.com/DavidObando/gsharp/issues/973) | A `class` with a user `struct`/`data struct` field — emit ICE | GS9998 | resolved (L2 green) |
| [#974](https://github.com/DavidObando/gsharp/issues/974) | Generic-interface impl: method returning a constructed generic over `T` (e.g. `IEnumerator[T]`) fails satisfaction | GS0187 | resolved |
| [#975](https://github.com/DavidObando/gsharp/issues/975) | Interpolated string in a `: base(...)` constructor-arg position — emit ICE | GS9998 | resolved (emitted directly) |
| [#976](https://github.com/DavidObando/gsharp/issues/976) | A `struct` cannot declare a base / interface clause (`struct S : I {…}`) | GS0005 | resolved (interface clause parses; class base → GS0382) |
| [#977](https://github.com/DavidObando/gsharp/issues/977) | BCL method with an inline `out var x` declaration fails overload resolution | GS0159 | resolved (inline `out var` binds) |
| #985 | Implementing `IEnumerable[T]` needs two `GetEnumerator` overloads differing only by return type | GS0264 + GS0187 | open (blocks L3-`Generics`) |
| #986 | `base.Method()` virtual base-class call has no canonical G# form | GS0157 / GS0338 | open (translation-unsupported) |
| #987 | An `abstract` (no-body) method on an `open class` crashes the emitter | GS9998 (NRE) | open |
| #988 | `new T()` construction under a `new()` constraint has no canonical G# form | GS0125 / GS0130 / GS0157 | open (translation-unsupported) |
| #989 | A generic auto-property over `T` (`prop Value T`) cannot be member-accessed | GS0158 | resolved (construction substitutes the property table like fields) |
| #990 | A user reference-type iterator (`sequence[UserClass]`) crashes the emitter | GS9998 | resolved (user reference- and value-type element iterators emit, ilverify, and run) |
| #991 | A `when` guard on a `switch` arm won't parse | GS0005 | open (translation-unsupported) |
| #992 | `and`/`or` binary patterns (`> 0 and < 10`) won't parse | GS0005 | open (translation-unsupported) |
| #993 | An `is`/`case` type pattern **with** a binder (`x is T t`) leaves the binder unbound | GS0125 | open |
| #994 | `yield break` has no canonical G# form | GS0005 | open (translation-unsupported) |

Gaps #975/#976/#977 — discovered by L4 — are now **resolved**, so the translator
emits the canonical forms directly: the interpolated `: base("…$n…")` argument, the
`struct Money(Cents int32) : IEquatable[Money]` interface clause, and the inline
BCL `out var x`. The residual L3 gap and the L5 batch (#986…#994) are each a
verified minimal repro (with a contrasting passing control) documented in
ADR-0115 §G for the compiler backlog. L5 also drove two **translator faithfulness
fixes** (no compiler change): an `int` literal implicitly promoted to a `double`
parameter is emitted as a float literal (avoiding an `ilverify` `StackUnexpected`),
and a parameterless constructor that initializes a **property** keeps its explicit
`init()` body (G# has no property member initializer).

## Conventions

The printer checks adjacent statements and member bodies against the G# parser.
It adds parentheses only if the parser would consume part of the next item as
an initializer, conversion, or trailing function literal. The same rule applies
to source blocks and generated spill blocks.

A constrained call or setter uses writable receiver storage when its type
parameter can be a value type. Mutating calls and getters use a separate copy
when C# reads a value but the translated receiver could alias storage. The translator
applies the same rule to a `?.` receiver, including fields of a readonly
struct receiver. It captures each enclosing conditional receiver before it
copies readonly storage inside the continuation, including get-only and init-only auto-properties.
Other by-value property results already hold a copy. During field initialization, it uses
`Unsafe.AsRef` for a conditional call or property write that C# permits to
mutate the readonly field. A generic static field or property initializer
also uses `Unsafe.AsRef` when available. Without it (for example, on
netstandard2.0), the translator emits a direct access: a mutating struct
used as the type argument can then mutate a copy rather than the field.
Expression trees and quoted query clauses keep
their original form.
Definite reference receivers keep their argument evaluation order and deferred
null check. Property writes and promoted numeric updates use the same storage
decision. Readonly async and iterator struct methods mutate their own copy of `this`.
Implicit deconstruction also reads the struct value before calling a mutating
`Deconstruct`. Calls through get-only or init-only struct auto-properties and
fields of `foreach` or `using` bindings do not mutate the original storage.
Calls with a source body that proves it cannot write through the receiver do
not need a defensive copy.
An initialized field-like event uses a backing field at its original
initialization position. Its generated accessors use compare-exchange loops;
raises in the declaring type read the backing field.
Reflection does not find this generated field under the original C# event name.
Subscriptions inside closures keep an explicit receiver. In nullable-disabled
code, interlocked exchanges of the backing field keep the declared result type
without rejecting a nil previous value.
Taking a managed reference to an initialized source-delegate event requires
`System.Runtime.CompilerServices.Unsafe` in the input reference set.

Non-test `cs2gs` projects enforce StyleCop + `TreatWarningsAsErrors`
(`AssemblyName` → `GSharp.<Project>`, `Nullable=disable`, `ImplicitUsings`):
copyright headers, XML docs on public members, SA1201 member ordering, SA1649
(filename = first type), and `this.` qualification are required. The solution
must build with **0 warnings / 0 errors**. The corpus and the local NuGet feeds
(`.nugs/`, `out/bin/Release/nupkgs/`) are kept clean and out of `GSharp.sln`.
