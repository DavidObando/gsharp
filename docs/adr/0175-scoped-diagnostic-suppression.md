# ADR-0175: Scoped diagnostic suppression (`@SuppressDiagnostic`)

- **Status**: Accepted (amendments for issues #6648, #6665 and #6641 accepted 2026-12-24)
- **Date**: 2026-09-02
- **Related**: issue #3820 (the corpus-wide selfmig wall), issue #3824 (cs2gs drops `#pragma warning`), issue #3809 (made the translated analyzers effective), ADR-0169 (G# analyzer framework), ADR-0047 (annotations), ADR-0115 (cs2gs).

## Context

ADR-0169 gave G# analyzers and three ways to turn a diagnostic off:
`/nowarn:<ids>`, `/gsdiag:<ID>=<severity>`, and `.editorconfig`
`dotnet_diagnostic.<ID>.severity` (lowered to `/gsdiag:` by `BuildTask`).
All three are **whole-compilation**. G# had no way to say "this
diagnostic is wrong *here*, and only here".

C# has had one since 1.0: `#pragma warning disable/restore <ids>`.
`cs2gs` has never translated it — grep the translator for `PragmaWarning`
and there are zero hits; `AttachSourceComments` keeps the justifying
comment beside a suppression and drops the suppression itself. That was
invisible until #3809 populated `Symbol.ContainingType` on the semantic
model and the translated ADR-0169 analyzers started reporting. The
compiler's own deliberate `GSA0005` suppressions then fired in the
migrated tree, `migrated/src/Core` stopped compiling, and every app that
project-references it went red — a banked `greenApps` regression, gate
run `33636317883` at 29/52 against a floor of 43.

### Measured scope

562 `#pragma warning` occurrences across 130 files in the corpus, by
identifier family:

| family | occurrences | runs on G#? |
|---|---|---|
| `SA####` (StyleCop) | 474 | no |
| `CS####` (C# compiler) | 52 | no |
| **`GSA####` (G# analyzers)** | **20 (10 disable/restore pairs)** | **yes** |
| `IDE####` | 6 | no |
| `VSTHRD###` | 4 | no |
| `CA####` | 4 | no |
| `RS####` | 2 | no |

Only the `GSA` rows matter. The other 542 name analyzers that do not run
on G# at all, so translating them would emit annotations that suppress
nothing.

The ten `GSA0005` regions:

| file | lines | covers |
|---|---|---|
| `src/Core/CodeAnalysis/Lowering/SideEffectSpiller.cs` | 399–437 | `RewriteFieldAssignmentExpression` |
| `src/Core/CodeAnalysis/Binding/LambdaBinder.cs` | 2561–2582 | `RewriteFieldAssignmentExpression` |
| `src/Core/CodeAnalysis/Binding/LambdaBinder.cs` | 2588–2606 | `RewriteIndexAssignmentExpression` |
| `src/Core/CodeAnalysis/Binding/LambdaBinder.cs` | 2664–2698 | `RewriteReturnStatement` |
| `src/Core/CodeAnalysis/Lowering/Iterators/HoistedFieldRewriter.cs` | 176–191 | `RewriteIndexAssignmentExpression` |
| `src/Core/CodeAnalysis/Lowering/Iterators/HoistedFieldRewriter.cs` | 197–215 | `RewriteClrIndexAssignmentExpression` |
| `src/Core/CodeAnalysis/Lowering/CaptureBoxingRewriter.cs` | 645–672 | `RewriteFieldAssignmentExpression` |
| `src/Core/CodeAnalysis/Lowering/CaptureBoxingRewriter.cs` | 678–705 | `RewriteIndexAssignmentExpression` |
| `src/Core/CodeAnalysis/Lowering/CaptureBoxingRewriter.cs` | 710–758 | `RewriteClrIndexAssignmentExpression` |
| `src/Core/CodeAnalysis/Lowering/CaptureBoxingRewriter.cs` | 989–1024 | `RewriteVariableDeclaration` |

**Every one of the ten opens immediately before a method declaration and
closes immediately after that method's closing brace.** Not one is a
partial statement range. Declaration-level scope is therefore *exactly*
equivalent for the whole corpus — there is no fidelity/simplicity
trade-off to make here, and no `GSA0005` coverage is lost anywhere else
in those five files.

## Decision

G# grows **`@SuppressDiagnostic("ID", …)`**, an ADR-0047 annotation with
two positions:

1. **On any declaration an annotation may already precede** — type,
   function, property, field, event, enum member, parameter, local
   `var`/`let`/`const`. Scope: that declaration's span.

2. **On a block statement**, `@SuppressDiagnostic("ID") { … }`. Scope:
   the block's `{`..`}`. This gives a suppression a range narrower than a
   declaration, the direct analogue of a `#pragma` region inside a method
   body.

A diagnostic is dropped when its primary location falls inside a scope
naming its identifier. The check lives in `GSharpAnalyzerDriver.Report`
— the single funnel every analyzer diagnostic passes through — so `gsc`,
the language server, and `GSharpAnalyzerVerifier` honour identical
scoping without three implementations.

### It is compiler-intrinsic, not a CLR attribute

`@SuppressDiagnostic` names no type. It is recognised by source spelling
(`SuppressDiagnostic` or `SuppressDiagnosticAttribute`), consumed
straight from the syntax tree, and never written to metadata.

The alternative — a real attribute class — was rejected because G# has
no always-referenced runtime assembly (unlike Kotlin's `kotlin-stdlib`,
which is where `@Suppress` lives). A `SuppressDiagnosticAttribute` in
`GSharp.Core` would be unusable from any project that does not reference
`GSharp.Core`, which is most of them. Reusing
`System.Diagnostics.CodeAnalysis.SuppressMessageAttribute` was also
rejected: it demands a `Category` argument a `#pragma` cannot supply, its
`CheckId` convention is `"ID:Title"` rather than a bare identifier, and
it cannot annotate a block.

`DeclarationBinder.BindAttribute` intercepts the name before type
resolution and returns without producing a `BoundAttribute`;
`StatementBinder.BindBlockStatement` does the same for the block form.

### Grammar

The parser already reads leading annotations in statement position
(ADR-0047 §2 / issue #187) and then either attaches them to a
`var`/`let`/`const` declaration or reports GS0206. The block form adds
one branch: if the token after the annotations is `{`, parse a block and
attach.

- **Ambiguity: none.** One token of lookahead suffices. Before this ADR an
  `@` in statement position admitted only `const`/`let`/`var`, so a
  following `{` was always an error — the production is new, not
  reinterpreted.
- **Against the `{ … } + x` expression-continuation shape (#3355):**
  annotations *commit* the brace to a statement block. That shape is
  reachable only from a bare leading `{`, never through an annotation, so
  the `NestedBraceStartsContinuedExpression` probe is not consulted on
  the annotated path.
- **Against object/composite initializers:** those `{ … }` forms are
  parsed as expressions in expression position; an annotated block is
  only ever recognised in *statement* position, where a `{` is already a
  block.
- The block's annotations are excluded from its children
  (`[SyntaxChildIgnore]`) so its span stays exactly `{`..`}` — the span
  *is* the suppression scope, and a diagnostic reported on the annotation
  itself must not fall inside it.

### Semantics

- **Nesting**: scopes compose by union. An inner block adds its
  identifiers to whatever the enclosing scopes already suppress.
- **No re-enabling.** An inner scope cannot un-suppress an identifier an
  outer one suppressed. C#'s `restore` is a *position*, not a scope, so it
  can re-enable; a scoped model has no coherent way to express "re-enable
  within" without a second annotation form, and no corpus case wants one.
  If a narrower region needs the diagnostic live, move the suppression
  inward — the block form exists so that is always possible.
- **Multiple identifiers per annotation** are allowed:
  `@SuppressDiagnostic("GSA0005", "GSA0007")`, matching `#pragma`'s
  comma-separated list. Repeating the annotation is equivalent.
- **Identifier matching is case-insensitive** and keyed on the bare
  identifier, consistently with `/nowarn` and `/gsdiag:`.
- **Malformed identifier: diagnosed, not ignored** — new **GS9305**
  (Error). An argument must be a constant string shaped like a diagnostic
  identifier (an ASCII identifier of letters, digits and underscores
  that does not start with a digit: `GS0157`, `GSA0005`, `PROBE001`,
  `FEATURE_PREVIEW`). An empty argument list is likewise GS9305. A suppression
  that silently does nothing is precisely the failure mode this ADR
  exists to close, so the shape is checked at bind time.

### Deliberately deferred

- **Unknown-identifier reporting.** "`GSA0006` is not a diagnostic anyone
  declares" cannot be answered honestly per-project: an identifier may
  belong to an analyzer this project simply does not reference, and
  warning there would punish correct code. It needs a diagnostic-identifier
  registry spanning `gsc`'s descriptors and every loaded analyzer's
  `SupportedDiagnostics`, plus a rule for the unreferenced case.
- **Unused-suppression reporting.** Dead suppressions do accumulate
  (Roslyn's IDE0079 exists for this), and the driver already has the
  information — it knows which scopes matched. Deferred as a separate,
  opt-in diagnostic rather than bundled into the fix for a red gate.
- **Compiler (`GS####`) diagnostics.** *(Taken for warnings by the
  2026-09-25 amendment below.)* The scope check runs in the
  analyzer driver, so today `@SuppressDiagnostic` covers analyzer
  diagnostics only. Extending it to `gsc`'s own diagnostics is a
  mechanical follow-up (the same map, consulted in
  `Program.ApplySuppressPromote`), deliberately not taken here to keep the
  blast radius of a gate fix small.

### cs2gs

`AttachPragmaSuppressions` runs beside `AttachSourceComments` on each
translated member. A `#pragma warning disable X … restore X` region
covering a declaration's *entire* span contributes
`@SuppressDiagnostic("X")` on the migrated declaration. Identifiers not
starting with `GSA` are dropped, as is a bare `#pragma warning disable`
with no identifier list (it names everything and has no faithful scoped
spelling).

A region that *cuts across* a declaration contributes nothing rather than
widening to the declaration — a widened suppression would hide violations
the C# source still reports, which is the one failure this ADR must not
introduce. No corpus region does this today; if one appears it surfaces
as a diagnostic rather than as silence. Translating a mid-body statement
range into the block form is a follow-up, unexercised by the corpus.

## Consequences

- The ten `GSA0005` suppressions in `src/Core` survive migration with the
  identical scope they had in C#: one method each, nothing wider.
- `gsc` gains GS9305. Both `docs/diagnostics.md` and
  `website/docs/ref/diagnostics.md` are updated.
- `BlockStatementSyntax` gains an `Annotations` list; `Parser.Statements`
  gains one branch; `GSharpAnalyzerDriver` gains one filter.
- The remaining ~542 non-`GSA` pragmas keep being dropped — now
  deliberately and documented, rather than by omission.

## Amendment (2026-09-25): compiler warnings (issue #4422)

The "Compiler (`GS####`) diagnostics" item deferred above is now taken.
Issue #4422 made a by-reference argument whose storage differs from the
parameter only in reference nullability (`&base.runstack`, `int[]?` at
`ref []int32`) legal with a new warning, GS0612, as C# does. C# code often
silences that warning with `!` (`ref base.runstack!`, which the
`[GeneratedRegex]` generator emits), and G# has no spelling for `!` on a
variable, so the migrated call needed a way to carry the author's
suppression.

- **Where the check lives.** Not in `Program.ApplySuppressPromote`, as this
  ADR first suggested: that would have been a gsc-only copy. The map is built
  once per compilation (`Compilation.DiagnosticSuppressions`) and applied by
  `Compilation.ApplySourceSuppressions`, which every `EmitResult` passes
  through. The language server, which assembles diagnostics from
  `GlobalScope` and `BoundProgram` itself, calls the same method, and the
  analyzer driver now reads the same map instead of building its own. gsc,
  the language server, the emitted-program host and the test oracles
  therefore share one implementation.
- **Warnings only.** A compiler diagnostic whose severity is `Error` is never
  suppressed, matching C#'s `#pragma warning disable`, which cannot hide
  errors either. (Analyzer diagnostics keep the original rule: `GSA0005` is an
  error and stays suppressible, because an analyzer's severity is a policy
  choice, not a language rule.) The severity tested is the descriptor's own,
  before `/gsdiag` or `/warnaserror` promotion, so a suppressed warning stays
  suppressed under warnings-as-errors.
- **Missing names.** The same method leaves out what the binder reports at the
  place of a name or literal that the source lacks. That place already has a
  syntax error, GS0005 in most cases, and a second error would quote an empty
  name ("Cannot find type ."). This is not a
  suppression: no annotation asks for it. A report at another place stays, such
  as GS0187 on a class whose interface has a method without a name. A report that
  the binder gives once for a compilation or a file waits when its place is a
  missing name: after a stray `}` in a library, GS0285 for a later top-level
  statement appears when the `}` is removed.
- **cs2gs.** When cs2gs drops a C# `!` from a `ref`/`out`/`in` argument, and
  Roslyn shows the storage and parameter types differ (including
  nullability), it emits `@SuppressDiagnostic("GS0612")` with the scope of
  the one statement the `!` covered: the block form around an ordinary
  statement; the annotation on a local declaration, since a block would hide
  the local from later statements; the member annotation for an
  expression-bodied member, whose body is that one expression; a block around
  the `init(args)` call a `: this(...)` initializer prints as. The suppression
  is emitted only at a G#-translated (source) callee: gsc never reports GS0612
  at an imported one. A statement is left unsuppressed rather than widened or
  broken when a block would change its meaning: it declares a variable
  visible after it (an `out var`, a pattern variable, a deconstruction, a
  label, a local function), it is a `using` declaration (gsc takes no
  annotation there, and a block would dispose early) or a `defer`, or it is a
  `: base(...)` initializer, which stays in the constructor header. The same
  suppression covers a `ref`/`in` argument without `!` (issue #6036). It
  applies when Roslyn's flow state proves a nullable local or parameter
  non-null at the call, but gsc does not narrow it there. For example, the
  guard can use a user-defined `==` (`key == null` on `System.Type`), whose
  dispatch the translation keeps. The callee must be a G# callee, and its
  parameter must be a non-null reference. csc does not warn on this
  argument, and G# cannot spell the proof on a variable, so the translation
  keeps C#'s behavior. It does not add a copy-in/copy-out temporary, and it
  does not change the guard. In
  addition, a `#pragma warning disable` region naming `CS8600`, `CS8601`,
  `CS8604` or `CS8620` (the csc nullability warnings a by-reference argument
  raises) that
  covers a whole declaration translates to `@SuppressDiagnostic("GS0612")`,
  through the same `AttachPragmaSuppressions` rule as `GSA` identifiers. No
  other `CS` identifier maps: gsc's other nullability checks are errors.

## Amendment (issue #6648): identifier-form IDs

**Status**: Accepted (approved by the maintainer, 2026-12-24).

The original identifier rule (ASCII letters, then digits) rejected IDs that
C# accepts in `#pragma warning disable` and in attributes, such as the
`[Experimental("FEATURE_PREVIEW")]` ID. gsc reports such an attribute's
diagnostic under that ID, so the old rule left no way to suppress it.

- **New rule.** An argument is well formed when it is a non-empty ASCII
  identifier: letters, digits and underscores, not starting with a digit.
  Every ID that the old rule accepted still matches. A digit-first string,
  punctuation, whitespace and an empty string still report GS9305.
- **cs2gs.** A C# pragma that names an identifier-form ID used by an
  attribute in its region translates to `@SuppressDiagnostic` with that ID,
  through the same rules as the other attribute-defined IDs.

## Amendment (issues #6665 and #6641): emitted use sites

**Status**: Accepted (approved by the maintainer, 2026-12-24).

cs2gs used to place `@SuppressDiagnostic` and report coverage according to
C# source spans. Lowering moves code, so a C# span and its emitted location
can differ. The translator now uses the emitted location of each use that
Roslyn suppressed:

- **Moved initializers.** A get-only auto-property initializer moves into
  each instance constructor. A suppressed initializer is emitted in each
  constructor inside a block that carries the suppression. A constructor
  annotation is removed for an ID when an unsuppressed initializer that
  moves into that constructor has a diagnostic with that ID.
- **Backing fields and accessors.** A region that covers a property also
  covers the members that the translator emits for it, such as its backing
  field.
- **Custom IDs.** An `[Obsolete(DiagnosticId = ...)]` or `[Experimental]` ID
  is carried verbatim, also when it has the same spelling as a C# code such
  as `CS0618` or `CS8600`. The nullability codes map to `GS0612` only at
  declaration scope. Elsewhere they match attribute uses only.
- **Implicit base-constructor calls.** Roslyn reports a suppressed implicit
  base-constructor use at the start of the class declaration. The narrowest
  emitted member that contains the call is the parameterless constructor.
  The suppression goes on that constructor. cs2gs makes the constructor
  explicit when the class has none. The constructor is `protected` in an
  abstract class. The type is annotated only when the region covers the
  whole declaration, because a type annotation would otherwise also hide
  unsuppressed uses in its other members. For a partial class, one part
  owns the constructor: the first declaring part with a property
  initializer that cs2gs moves into the constructor (when partial parts are
  preserved), otherwise the first declaring part. The owner collects the
  suppressed implicit base uses of every part. cs2gs never synthesizes the
  constructor in more than one part.
  The base constructor is the one that Roslyn binds for an explicit
  `base()` call; cs2gs does not resolve overloads itself. A use belongs
  only to the class that declares it, not to an enclosing class. The use
  starts where Roslyn reports it: at the start of the declaration,
  attribute lists included. A pragma after `[Serializable]` therefore
  does not suppress it in C#, and the G# warning also stays visible. The
  type annotation replaces the constructor annotation only when the type
  keeps that annotation under the widening-safety rule.
- **One inventory.** The translator makes one list of uses for each syntax
  tree. Each entry has its exact use site, the C# ID, the emitted G# ID,
  and whether the C# source disabled it. The entries come from the Roslyn
  diagnostics and from the attributes on the target symbol that G# reads:
  the member itself, the getter or setter that the access selects, the
  implicit base constructor, and the clone method of a `with` expression.
  Roslyn does not report all of these. The obsolete codes `CS0612` and
  `CS0618` both become `GS0204`, except a custom `DiagnosticId`. An
  obsolete error is never disabled.
- **Widening safety.** When no narrower annotation target exists, cs2gs
  can put the annotation on the enclosing member. It does this only if no
  other use in the member's emitted scope has the same emitted ID and is
  not disabled. The emitted scope includes the initializers that move into
  a constructor. Otherwise cs2gs keeps the diagnostic visible and reports
  `CS2GS-PRAGMA-DROPPED`. One result of this rule: a `CS0618` region no
  longer hides an unsuppressed `CS0612` use in the same member through the
  shared `GS0204` ID.
- **Coverage.** `CS2GS-PRAGMA-DROPPED` reads the same inventory. A use counts
  only when the translation unit emits it: an owned declaration or a
  top-level statement of the package being translated, or a merged part of
  a partial type. Uses in other packages and in unrelated types of a merged
  part's file are reported by the translation that emits them.

## Alternatives considered

- **Project-level `NoWarn` / `dotnet_diagnostic.GSA0005.severity = none`
  in the migrated tree.** Rejected. It unblocks the gate by deleting the
  analyzer's coverage across whole projects, so the gate would go green
  while the property it measures got weaker. `GSA0005` is also reported
  as an error, which `/nowarn` does not suppress.
- **A `#pragma`-equivalent directive.** Rejected. G# has no preprocessor
  and no directive trivia at all; this would be the first, for one
  feature. It buys exact positional parity with C#'s *restore*
  re-enabling, which nothing in the corpus uses, at the cost of new lexer
  and trivia infrastructure. Kotlin and Swift both express this as an
  annotation, and ADR-0047 already gives G# the grammar for one.
- **Declaration-level attribute only, no block form.** Sufficient for
  100% of today's corpus (all ten regions are whole-declaration). Rejected
  as a language decision: the moment a suppression is needed for three
  statements in a long method, the only options would be widening it over
  the whole method or splitting the method, and the widening is silent.
