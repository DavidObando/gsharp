# ADR-0169: G# code analyzer framework

- **Status**: Accepted
- **Date**: 2026-08-18
- **Phase**: Tooling parity
- **Related**: ADR-0027 (Roslyn fork decision), ADR-0145 (source generator host), ADR-0147 (internal source analyzers), ADR-0154 (test oracle strength), `docs/cs2gs-analyzer-translation.md`

## Context

G# has no user-facing code-analyzer system: the only extensible diagnostics today
are the fixed binder passes (definite assignment, exhaustiveness, ref-struct
liveness), and the only analyzer precedent in the repo — `GSharp.InternalAnalyzers`
(ADR-0147) — is a Roslyn suite that analyzes the compiler's **C#** source. Two
pressures make an analyzer framework necessary now:

1. **Self-migration.** The compiler self-migrates to G# via cs2gs. The five GSA
   analyzers (GSA0001–GSA0005) encode hard-won emit-pipeline invariants; once
   `src/Core` is G#, those invariants go unguarded unless functionally
   equivalent analyzers can run over G# source.
2. **Ecosystem parity.** C# projects migrating to G# commonly carry Roslyn
   analyzers. cs2gs can only translate them into something if a G#-side target
   exists.

Constraints that bound the solution space:

- ADR-0027 bars Roslyn from linking into `gsc`; analyzers therefore cannot be
  Roslyn analyzers pointed at G# code.
- The G# object model (syntax trees, `Symbol`s, `BoundNode`s) lives in
  `GSharp.Core` and is not serializable across a process boundary without a
  wire model that would dwarf the framework itself.
- cs2gs translation of existing Roslyn analyzers must be as mechanical as
  possible: every gratuitous shape difference between the G# API and
  `Microsoft.CodeAnalysis.Diagnostics` becomes a hand-written translation rule.
- `gsc /analyzer:` is already taken: per ADR-0145 it names a *source generator*
  assembly and spawns gsgen.

## Decision

Add a Roslyn-shaped analyzer framework to `GSharp.Core`, hosted in-process by
`gsc`, with the following contour:

### API surface (namespace `GSharp.Core.CodeAnalysis.Analyzers`)

The namespace deliberately mirrors `Microsoft.CodeAnalysis.Diagnostics` member
for member wherever the G# compiler model permits, so that cs2gs translation is
predominantly a namespace-and-kind rewrite. It lives inside `GSharp.Core` (no
separate assembly): analyzers must reference Core anyway for `SyntaxNode`,
`Symbol`, and `Compilation`, and Roslyn's own `DiagnosticAnalyzer` living in
`Microsoft.CodeAnalysis.dll` is exactly what makes the `using` rewrite trivial.
(`GSharp.Core.CodeAnalysis.Diagnostics` was unavailable — it is the logging
namespace.)

- `GSharpDiagnosticAnalyzer` — abstract base with
  `SupportedDiagnostics : ImmutableArray<DiagnosticDescriptor>` and
  `Initialize(AnalysisContext)`. Concrete analyzers carry the
  `[GSharpDiagnosticAnalyzer]` class attribute (no language argument — there is
  only one language).
- Contexts named as in Roslyn: `AnalysisContext`,
  `CompilationStartAnalysisContext`, `SyntaxTreeAnalysisContext`,
  `SyntaxNodeAnalysisContext`, `SymbolAnalysisContext`,
  `SemanticModelAnalysisContext`, `CompilationAnalysisContext` — plus
  `BoundNodeAnalysisContext`, the `IOperation` analogue (below).
- Registrations: `RegisterSyntaxNodeAction(action, params SyntaxKind[])`,
  `RegisterSymbolAction(action, params SymbolKind[])`,
  `RegisterBoundNodeAction(action, params BoundNodeKind[])`,
  `RegisterSyntaxTreeAction`, `RegisterSemanticModelAction`,
  `RegisterCompilationStartAction`, `RegisterCompilationAction`.
- Compatibility shims so mechanically translated analyzers compile unchanged:
  `EnableConcurrentExecution()` (recorded no-op — execution is sequential in
  v1) and `ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags)` (the
  driver skips generated (`.g.gs`) trees unless the `Analyze` flag is set).

### `BoundNode` as the `IOperation` analogue

Operation-style analysis registers on `BoundNodeKind` and receives the bound
node, whose `Syntax`, `Type`-carrying members, and symbol references supply
what `IOperation` supplies in Roslyn. Stability posture: **kind-level, not
member-level** — `BoundNodeKind` values are stable once shipped, but bound-node
member shapes may evolve with the language, the same posture Roslyn took with
early `IOperation`.

**One Roslyn operation is several G# bound nodes (issue #3920).** G# splits a
construct by PROVENANCE where Roslyn does not: `a == b` binds to
`BoundBinaryExpression` for a built-in operator and to
`BoundClrBinaryOperatorExpression` when it resolves to an `op_Equality` method,
and a call binds to `BoundCallExpression`, `BoundImportedCallExpression`, or
`BoundImportedInstanceCallExpression` by where the callee lives. The split is a
codegen distinction, so an analyzer must not have to know it: the nodes in each
family derive from a shared analyzer-facing base —
`BoundBinaryOperationExpression` (`Left`, `Right`, `BinaryOperatorKind`) and
`BoundCallOperationExpression` (`CalledFunction`, `Arguments`) — and a rule
registers every `BoundNodeKind` in the family. "Every" is literal: the call
family spans same-compilation static and instance, imported static and
instance, constrained static-virtual, base-interface and raw CLR static, and
leaving out the instance case alone made `receiver.Method()` invisible to every
migrated invocation rule. Registering one is a rule that
silently sees a fraction of the program; it is how the migrated GSA0002
observed none of the reflection-`Type` code it exists to police, since imported
operands are exactly the ones it cares about.

### Operation-block surface (issue #4436)

The ADR-0193 funnel rules (GSA0007 now, GSA0008 in its Phase 3) look at a
whole body at once and read signature-level facts off symbols, so the covered
API grew by one registration and the members those rules reach. Everything
below is mapped in `RoslynAnalyzerApiMap` and pinned by the funnel-surface
parity tests (`Adr0169FunnelSurfaceParityTests`: Roslyn over a C# corpus
against the translated analyzer over the translated corpus) or, where a parity
corpus cannot reach a row, by a snippet translation test.

- `RegisterOperationBlockAction` → `RegisterBoundBodyAction`, receiving a
  `BoundBodyAnalysisContext` (`OwningSymbol`, `OwningFunction`, `Bodies`,
  `Compilation`, `ReportDiagnostic`). The driver dispatches it once per bound
  function body and once per field initializer (owned by the field, as a
  Roslyn field-initializer block is); lambdas and local functions are nested
  in their enclosing body, as Roslyn nests them in the operation block. A
  property accessor, which has no declaration of its own, takes its
  property's source tree for generated-code skipping.
- `IOperation.ChildOperations` → `BoundNode.ChildNodes` (built once per
  node), and `Descendants()` / `DescendantsAndSelf()` (lazy, pre-order, over
  the cached child lists). They follow Roslyn's operation
  tree where the compiler walker does not: a function literal's body is
  inside it (the walker leaves the literal opaque), an assignment's
  children are its target and then its value (G# stores the target as a
  symbol), and a plain `x is T` has only its operand under it. Node-action
  dispatch does not yet enter lambda bodies or assignment targets (#4457).
- `IMethodReferenceOperation` / `IPropertyReferenceOperation` map onto two new
  analyzer-facing bases in the style of #3920,
  `BoundMethodReferenceOperationExpression` (`Method`, `Instance`) and
  `BoundPropertyReferenceOperationExpression` (`ReferencedProperty`, `Instance`;
  Roslyn's `Property` maps to `ReferencedProperty`, so that the user node keeps
  its own narrower `Property` without a covariant-return override, #4493), each
  spanning the user and CLR provenance of the method group or property access;
  the operation kinds dispatch to both nodes. An imported field read shares
  the CLR property node (Roslyn's `FieldReference`), with a nil `ReferencedProperty`,
  so cs2gs wraps a `PropertyReference` handler in a guard that drops it (as
  it drops a pattern `is` from `IsType`, and an empty group from
  `MethodReference`).
- `ILocalReferenceOperation.Local` → `BoundVariableExpression.Variable`;
  `ISimpleAssignmentOperation.{Target,Value}` → `BoundAssignmentExpression`;
  `IVariableDeclaratorOperation` → `BoundVariableDeclaration` (the initializer
  wrapper collapses — G# has no `IVariableInitializerOperation`);
  `IForEachLoopOperation.{Locals,Collection}` → `BoundForRangeStatement`;
  an inline `out var` (`IDeclarationExpressionOperation`) is
  `BoundAddressOfExpression` over the declared local.
- The type-test surface: `IIsTypeOperation.{TypeOperand,ValueOperand}` →
  `BoundIsExpression.{TypeOperand,Expression}` (`TypeOperand` is set only for
  a plain type test, so the pattern of `x is T` is not also dispatched as a
  type pattern). G# binds a pattern `is` (`x is T v`) to the same node, which
  Roslyn sends to `IsPattern` instead, so cs2gs wraps an `IsType` handler in
  a guard that drops those nodes; the type, declaration and recursive patterns →
  `BoundTypePattern.TargetType`; `ITypeOfOperation.TypeOperand` →
  `BoundTypeOfExpression.OperandType`. Three Roslyn pattern kinds reach one
  G# kind, so the registry de-duplicates kinds and a rule naming all three
  still runs once per pattern.
- Symbols: `ISymbol.GetAttributes()` → `Symbol.GetAttributes()` (with
  `AttributeData.AttributeClass` → `BoundAttribute.AttributeClass`),
  `IMethodSymbol.AssociatedSymbol` and `MethodKind` (`Ordinary`,
  `AnonymousFunction`, `LocalFunction`, `PropertyGet`, `PropertySet`,
  `StaticConstructor`) on `FunctionSymbol`, and `ILocalSymbol` →
  `VariableSymbol`.

### Supporting infrastructure promoted into Core

- `DiagnosticDescriptor` becomes public and Roslyn-shaped
  (`Id`, `Title`, `MessageFormat`, `Category`, `DefaultSeverity`,
  `IsEnabledByDefault`, `Description`, `HelpLinkUri`), with a compatibility
  constructor preserving the existing 392 compiler descriptors verbatim.
- `Diagnostic` gains `Descriptor`, `AdditionalLocations`, `Properties`, and
  static `Create` factories; `DiagnosticSeverity` gains `Hidden` (Roslyn
  ordering `Hidden < Info < Warning < Error`); `DiagnosticBag` gains a public
  `Report(Diagnostic)`.
- A public `SemanticModel` (`Compilation.GetSemanticModel(SyntaxTree)`) with
  `GetDeclaredSymbol`, `GetSymbolInfo`, `GetTypeInfo`, and `GetBoundNode`,
  extracted from the language server's `SemanticLookup` (which now delegates to
  it). `Symbol` gains `DeclaringSyntaxNodes`.
- A public `GSharpSyntaxWalker` over the cached reflective `GetChildren()`,
  and `SyntaxNode.Parent` (backed by a lazily built per-tree parent index) —
  the Roslyn `Parent` idiom analyzers pattern-match with.

### Internal static-qualifier query (issue #5035)

`SemanticModel.TryGetStaticTypeQualifier` is an **internal** Core/LS query,
not an addition to the public analyzer API. Given an original accessor root
and exact member syntax boundary, it returns the binder's closed qualifier
type, original qualifier syntax boundary and selected bound read, or unknown.
The query never interprets type-argument brackets as value indexing.

The normal binder records this small, non-child provenance on the selected
static read at its existing static-dispatch boundary. Thus the query reuses
the **actual** canonical receiver/type-value decision, including primitive
aliases, imports, lexical values, color-color overload decisions, enclosing
and method type parameters, and constructed arguments/nullability. It does not
rebuild scope, reparse type strings, maintain another primitive/type resolver,
or reselect the member. Consumers retain the actual callable, closed owner
and method type arguments; an open generic definition is not a substitute
for its construction.

Pre-publication child rewriting may replace a selected call. The common
same-selected-call copy boundary retains its original provenance on the fresh
copy, including the exact callable, closed owner and method arguments.
Arbitrary virtual replacements, changed members and unrelated authored nodes
do not inherit that authority. Original nodes and published snapshots are not
repaired or mutated by copying or querying.

Inference reconstruction of a callee marked suspending uses that same checked
selected-call association, including its actual function identity and closed
arguments. Compiler-created completion awaits carry an explicit operand
identity; ownership traversal may cross only those marked wrappers without a
receiver step. Authored awaits remain opaque. Logical type queries retain the
completion's source result type rather than exposing its physical ValueTask.

Bind-time known-suspending calls, inference-time completions, and implicit
channel-operation completions use the same internal marked-await factory.
Verified base/spill copies preserve an existing exact-operand marker. Ordinary
authored awaits and synthesized control-flow/disposal awaits are not marked
merely because they have no syntax or contain a call.

Implicit instance-field reads keep their original name anchor through narrowing
and verified field copies; the synthesized `this` remains synthetic. Auto-property
storage reads resolve the unique exact canonical `PropertySymbol.BackingField`
association in their effective closed owner, not a backing-field spelling.
Declared/substituted member signatures remain separate from flow-narrowed read types.
Property-to-storage lowering retains the selected property's logical substituted
type and syntax; fresh same-member field/property/call copies keep their original
syntax identity when rewriting a receiver.

The shared fill-once syntax anchoring operation also covers implicit property
and bare shared-member prefixes before narrowing; narrowed-read factories retain
the original read's anchor. Compiler-created await and blocking completions share
one exact-operand receipt, retained only across verified same-selected-operation
copies. Readers/inference cross that receipt without a logical receiver step;
authored calls to the same runtime wait API receive no receipt or reclassification.

Completion receipt transfer also verifies the operand: it must be unchanged or a
same-selected-operation copy at the original syntax, with its actual callable,
closed owner and method arguments retained. The outer completion's identity alone
does not prove this. The closed spill producer may separately retain a receipt on
the exact value returned by spilling the recorded operand, alongside that result's
own locals/effects; generic copies never scan blocks or follow arbitrary variables.
Constant folding preserves the field read's syntax even without static qualifiers.

Source-call factories assign the genuine member call syntax before completion
creation and per-member lowering, including qualified/generic static, extension
and instance call routes. Late inherited syntax anchoring is not a substitute:
same-operation completion copies continue to reject nil-syntax replacements.
The existing semantic-model qualified/call-shape alias remains bidirectional on
exact syntax nodes, miss-only, so retaining the genuine early call anchor does not
erase an established outer expression/conversion query.
Receiver type normalization recognizes the binder's exact implicit-conversion
operand receipt with the original queried syntax; early call anchors must not
turn an argument conversion into the receiver's logical type or peel authored casts.
Conversion copies retain that receipt only for its exact direct operand or a
verified same-selected-operation copy at the original non-nil call syntax,
preserving source/target types, checkedness and the conversion's own syntax.
Authored casts and different, foreign-syntax or nil-syntax replacement calls
gain no conversion provenance.
The same checked equivalent-operation decision recognizes a property-to-storage
copy only through the canonical exact property/backing-field association, with
the original receiver, effective owner, read type and syntax. An implicit
completion copy must retain both direct-operand receipts, logical type and
wrapper syntax, and recursively prove its original selected operand; synthetic
nil wrapper syntax is not authority for a nil-syntax call or an authored await.

Defer capture may separately retain a compiler completion receipt at its closed
capture producer: the original recorded operand is the exact initializer of the
new capture declaration, whose exact variable is the returned captured read.
The deferred completion retains its original syntax and awaits that read after
inference. Generic copy validation never follows variables or scans blocks to
infer this association; authored waits acquire no receipt.

Public bound/type queries promote an exact physical completion operand to its
verified logical completion, including a direct physical syntax-index hit.
Already-indexed outer conversion/flow nodes remain themselves. Public symbol
traversal may follow the same receipt across the call/accessor boundary; authored
waits/awaits have no such edge. Canonical qualifier queries retain the separate
exact selected physical-read index. Imported instance producers and verified
base-call copies retain their actual original call syntax before lowering.

Representation-changing constant folding retains the actual selected source
field read (its `FieldSymbol` and effective closed owner), not just a literal
value or member name. A verified fold carries that semantic association to
the new literal; unrelated literals do not acquire it. Constrained static
dispatch likewise records the exact receiver type parameter and its selected
constraint owner/slot, retaining those identities through argument copies.
These are internal, non-child provenance references fixed before publication.

Source enum literals similarly retain the actual selected `EnumMemberSymbol`
and its owning enum at normal lookup, never recover membership from a numeric
value. Runtime capture ownership may finish at any independently anchored
prefix read with exact bound-node/syntax identity; namespace/type segments are
not runtime receivers. For an imported constraint, the selected closed
declaring owner may be inherited: its exact slot must belong to the original
constraint's canonical interface family, while the original type parameter,
symbolic owner/type arguments and metadata identity remain unchanged.

The existing per-tree lazy semantic index harvests these binding-time
decisions. They are fixed before the bound program is published; a query
does not modify project, compilation, bound or syntax state, including
parent/tree identities. Index publication follows the existing thread-safe
semantic-model contract. Concurrent/reentrant queries use only their own
compilation snapshot; foreign-tree boundaries, traversal through an index
argument, missing provenance and ambiguous reads return unknown rather than
guessing. Existing compiler identity/type-import funnels remain authoritative;
this adds no CLR signature-nullability producer or language/parser change.

### Execution: `GSharpAnalyzerDriver`, in-process in `gsc`

A driver runs after binding over the same `Compilation` used for emit
(`BoundProgram` is cached, so no duplicate binding): syntax-tree actions and a
kind-bucketed syntax walk per tree, symbol actions over declared symbols, a
bound-tree walk per function body, semantic-model actions, then
compilation-end actions. Sequential, cancellation checked at tree/symbol/body
boundaries.

Hosting is **in-process**: `gsc` loads each analyzer assembly in a collectible
`AssemblyLoadContext` whose `Load` override unifies `GSharp.Core` (and
framework assemblies) to the host's copies. Out-of-process hosting (the gsgen
model) exists because a second pinned Roslyn cannot coexist with MSBuild's and
because gsgen re-parses C# independently; neither reason applies here, and the
object model cannot cross a process boundary. Analyzer crash containment is
per-analyzer, Roslyn-AD0001-style (below), not per-process.

Discovery: exported, non-abstract subclasses of `GSharpDiagnosticAnalyzer`
carrying `[GSharpDiagnosticAnalyzer]`, instantiated via parameterless
constructor. No MEF.

### Command line and MSBuild

- `/gsanalyzer:<path>` (repeatable) — analyzer assemblies. `/analyzer:` keeps
  its ADR-0145 generator meaning.
- `/gsdiag:<ID>=<none|hidden|info|warning|error>` — per-diagnostic severity
  override, applied in the same post-hoc pass as `/nowarn`/`/warnaserror`
  (which work for analyzer IDs unchanged, since they key on ID). `none`
  suppresses; promoting a `Hidden` diagnostic surfaces it. `Hidden`
  diagnostics are never printed unless promoted.
- SDK: a `@(GsharpCodeAnalyzer)` item (package asset folder `analyzers/gsharp/`
  via a `_GsharpResolveCodeAnalyzers` target, or
  `ProjectReference` with `OutputItemType="GsharpCodeAnalyzer"`), forwarded to
  the rsp as `/gsanalyzer:` lines by `BuildTask`. Diagnostics reach MSBuild
  through the existing stdout relogging.

### Host diagnostics (GS9300–GS9319 reserved)

| ID | Severity | Meaning |
|----|----------|---------|
| GS9300 | Warning | Analyzer threw; it is disabled for the rest of the compilation (AD0001 parity). |
| GS9301 | Error | Analyzer assembly failed to load or contains no analyzers. |
| GS9302 | Info | Analyzer exceeded its time budget and was disabled (language-server hosting). |
| GS9303 | Warning | Analyzer built against a mismatched `GSharp.Core` version; load attempted anyway. |
| GS9304 | Warning | Analyzer reported a diagnostic not declared in `SupportedDiagnostics`; the diagnostic is suppressed. |

### Testing surface

`e2etests/gsanalyzer-e2e.sh` builds a C# analyzer with a reference to GSharp.Core.
Use physical project paths so MSBuild can resolve the reference when the
temporary project is under `/var`, which is a symlink on macOS.

A packable `GSharp.CodeAnalysis.Analyzers.Testing` library provides
`GSharpAnalyzerVerifier<TAnalyzer>` using the `[|...|]` span-marker convention
already used by `test/InternalAnalyzers.Tests`, compiling G# source and
running the driver — deliberately shaped like the internal
`AnalyzerTestHelper` so cs2gs can translate existing Roslyn analyzer tests
mechanically.

Amended 2026-09-01 (issue #3686, M5): the same library also exposes the
non-generic `GSharpAnalyzerVerifier.VerifyAnalyzer(analyzer, markedSource,
ids…)`. A translated harness holds an analyzer *value* — its parameter is
`GSharpDiagnosticAnalyzer` and the concrete analyzer is chosen at the call
site — so the generic, `new()`-constrained form cannot receive it without
turning an argument into a type argument. Hand-written G# analyzer tests keep
using the generic form; the instance overload exists so the cs2gs harness
rewrite is a body substitution rather than a call-site rewrite.

## Consequences

- The five GSA analyzers gain a migration target: their cs2gs translation is
  specified in `docs/cs2gs-analyzer-translation.md`, and the framework
  satisfies that document's REQ contract (bound-node actions, declaring-syntax
  access, symbol display, semantic-model idioms, marker-based test host).
- `GSharp.Core`'s public surface grows: enriched diagnostics types,
  `SemanticModel`, `GSharpSyntaxWalker`, the analyzer namespace, and de facto
  exposure of `BoundNode`/`BoundNodeKind`. From this ADR on, changes to these
  surfaces follow an additive policy; bound-node stability is kind-level only.
- The language server can host the same driver in its debounced bind phase
  with per-analyzer time budgets (GS9302) — planned as the next milestone, not
  part of the initial change.
- Deferred, in dependency order: `.editorconfig` severity support (the SDK can
  lower `dotnet_diagnostic.*` entries to `/gsdiag:` rsp lines without touching
  `gsc`), concurrent action dispatch (`EnableConcurrentExecution` becomes
  honest), a code-fix framework (the language server's `CodeActionComputer` is
  the natural hook), and out-of-process isolation if in-proc crash containment
  proves insufficient.

## Alternatives considered

- **Author G# analyzers as Roslyn analyzers over a C# projection** (extend the
  gsgen stub projection): rejected — the projection elides bodies, so only
  declaration-level rules could fire, and ADR-0027 keeps Roslyn out of gsc.
- **Separate `GSharp.CodeAnalysis.Analyzers` assembly**: rejected for now — it
  creates a version-skew pair and an `InternalsVisibleTo` wall for the driver
  while buying nothing; type-forwarding keeps the option open later.
- **Out-of-process analyzer host (gsgen model)**: rejected as the default —
  requires a serializable projection of syntax/bound/symbol models far larger
  than the framework, and weakens the semantic surface. Revisit only if
  in-proc containment fails in practice.
- **A G#-specific, non-Roslyn-shaped API** ("design the API we'd want from
  scratch"): rejected — every divergence from Roslyn's shape is a hand-written
  cs2gs adaptation rule and a porting hazard for the GSA suite; parity with a
  proven design is worth more than novelty here.
