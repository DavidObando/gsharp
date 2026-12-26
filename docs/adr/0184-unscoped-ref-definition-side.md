# ADR-0184: Definition-side `@UnscopedRef` — ref-safe-context of `this` in struct members

- **Status**: Proposed (flips to Accepted on merge; the decisions below were
  approved through the design-and-decision process that produced this ADR)
- **Date**: 2026-09-17
- **Amended**: 2026-09-28 for issue #4292 — interface members and
  override/interface implementations now use a CS9102-compatible slot contract,
  including projected symbolic interface slots.
- **Amends**: [ADR-0058](0058-ref-safe-to-escape.md) §4 — corrects its
  "Follow-ups (completed): ✅ Full RSTE for `ref` returns and `[UnscopedRef]`
  enforcement" claim. Only a narrow `IsScoped`-clearing sliver had actually
  shipped; the ref-return half of the feature was never wired up. Also corrects
  ADR-0058's "Breaking changes" claim that `return this;` by value from a
  `ref struct` member matches C#'s default behaviour — it does not.
- **Related**: [ADR-0039](0039-byref-pointers-and-clr-interop.md) (by-ref
  pointers), [ADR-0056](0056-span-consumption-v1.md) (Span consumption),
  [ADR-0060](0060-ref-out-in-parameters.md) (`ref`/`out`/`in` parameters),
  [ADR-0181](0181-readonly-managed-reference-contracts.md) (readonly managed
  reference contracts), [ADR-0047](0047-attribute-syntax-and-declaration.md)
  (annotation syntax and attribute declaration),
  [ADR-0084](0084-gsharp-extensions-optional-sequences.md) §L5 (the
  type-identity-over-string-matching rule `KnownAttributes` cites for every
  recogniser in it; issue #835),
  [ADR-0182](0182-receiver-clause-is-always-extension.md) (every receiver clause
  is an extension); issues/PRs #376, #4265, #4288, #4294, #4523

## Context

G# has advertised `@UnscopedRef` as language surface since ADR-0058. It never
worked.

What ADR-0058 actually shipped was one line in `Binder.cs`: for a `ref struct`
instance method, set `ThisParameter.IsScoped = true` **unless** the declaration
carries an annotation whose text is `UnscopedRef`. That has three problems, each
independently fatal:

1. **It governs the wrong scope.** `IsScoped` restricts a value's
   *safe-to-escape* (the by-value GS0219 check). The thing `@UnscopedRef` exists
   to relax is the *ref-safe-context* of `this` — whether `return ref this.Total`
   is allowed. That check, `HasFunctionLocalRefScope`, read
   `p.IsScoped || p.RefKind == RefKind.None`, and a receiver's `RefKind` is
   always `None`, so the second disjunct was unconditionally `true`. Setting or
   clearing `IsScoped` changed nothing for a ref return. `@UnscopedRef` was inert
   for its entire stated purpose.

2. **Recognition was by spelling, not by type identity.** `HasUnscopedRefAnnotation`
   string-matched over the raw annotation syntax, which ADR-0084 §L5 exists to
   forbid: a user type named `UnscopedRef` would have been honoured, an alias
   would not, and — the observable symptom — the relaxation fired without
   `import System.Diagnostics.CodeAnalysis`, so the binder believed the member was
   annotated while the emitter wrote no `CustomAttribute` row at all. The
   existing test `RefSafeEscapeTests.RefStructMethod_WithUnscopedRef_ReturnsThis_IsLegal`
   was written that way and had been quietly producing GS0198 (`AttributeTypeNotFound`)
   for its entire life; its single `DoesNotContain(GS0219)` assertion could not
   see it.

3. **It was structurally unreachable for accessors.** Property and indexer
   accessors are constructed with `declaration: null` and never receive an
   attribute list of their own — only the `PropertySymbol` does — so a syntactic
   check over `function.Declaration.Annotations` returned `false` for every
   accessor that has ever existed. There was no property/indexer spelling.

Meanwhile the *consumer* side was already precise: issue #4265 added
`RefCapabilities.IsUnscopedRefIndexerGetter`, which reads
`System.Diagnostics.CodeAnalysis.UnscopedRefAttribute` off imported CLR metadata
(on the property row or the getter — C# emits it in either place) and correctly
refuses to forward such a member through a by-value receiver, matching C#'s
CS8166. Its own source comment names the gap: it exists to mirror "the same
intent `@UnscopedRef` signals for a native G# member" — a member gsc could not
actually express.

The gap surfaced concretely during self-migration. PR #4288 hit
`test/Core.Tests/Fixtures/UnscopedRefIndexerFixture.cs`, a C# `ref struct` whose
indexer getter returns `ref` into its own field. cs2gs translated it faithfully
and gsc rejected the result with GS0253, so `test/Core.Tests` went red on the
migration gate. With no way to close the language gap at the time, that PR
deleted the fixture file and re-created its source as a raw-string constant
compiled through Roslyn at test time. That kept the gate green, but it removed a
real `.cs` file from the migrated corpus to avoid a compiler limitation —
exactly the shape of workaround the self-migration policy tells contributors not
to reach for.

Two further findings from building this, which the pre-implementation design did
not anticipate:

- **The accessor-attribute drop was not the only cause.** cs2gs does silently
  drop C# accessor-level attributes (`PropertyAccessor` has no attribute slot at
  all), which is why the getter-level fixture lost its `[UnscopedRef]`. But the
  sibling fixture with `[UnscopedRef]` on the *property* translated the
  attribute correctly and gsc still rejected it — because of problem (1) above.
  Fixing cs2gs alone would not have restored the fixture.

- **The reported diagnostic was GS0253, not GS0254.** `this` is a
  `ParameterSymbol` whose `IsReadOnly` is derived from its `RefKind`, and a
  receiver's `RefKind` is `None`, so `RefCapabilities.IsReadOnlyStorage`
  classified every `this` as read-only storage. `return ref this.Total` therefore
  failed the *lvalue/readonly* gate and never reached the escape-scope check at
  all — the user got "the operand of 'return ref' must be an lvalue", which is
  both wrong (the CLR passes a struct's `this` as `ref S`; it is the most
  writable storage a member has) and unactionable.

## Decision

Implement definition-side `@UnscopedRef` properly, in nine parts, plus one
conformance fix.

### 1. Type-identity recognition, and the `import` that comes with it

`KnownAttributes` gains `IsUnscopedRef(Type?)`, `IsUnscopedRef(BoundAttribute?)`
and `HasUnscopedRef(ImmutableArray<BoundAttribute>)`, all comparing against
`typeof(System.Diagnostics.CodeAnalysis.UnscopedRefAttribute)` through
`ClrTypeUtilities.IsSameAs` like every other recogniser in that file.
`DeclarationBinder.HasUnscopedRefAnnotation` is deleted.

`@UnscopedRef` is now a real, type-resolved CLR attribute — not a
compiler-intrinsic name-only marker like `@SuppressDiagnostic` — so it requires
`import System.Diagnostics.CodeAnalysis` (or the fully-qualified spelling).
Without it the binder reports GS0198 and the member is not un-scoped. This is
the cost of the change and it is deliberate: it is also what makes the attribute
reach metadata.

### 2. `FunctionSymbol.HasUnscopedRef`

A computed property over the symbol's bound attribute list, not a stored flag.
The binder's ordering is `bind attributes → construct symbol → mutate flags →
SetAttributes`, and one call site only calls `SetAttributes` when the list is
non-empty, so anything eager is fragile. Computing also means the flag survives
every symbol-cloning site that copies `Attributes` (nullable-sequence iterator
specializations, lambda adapters, generic substitution) with no per-site change.

### 3. Implicit `scoped this`, widened to all structs

`Binder.cs` sets the receiver's implicit scoping for **every** struct receiver,
not only byref-like ones — matching C#, where every struct instance member's
`this` is `scoped ref S`. Two distinct facts are carried on two distinct flags:

- `ParameterSymbol.IsScoped` — the receiver's VALUE scope. Set when the member
  is not annotated, exactly as before.
- `ParameterSymbol.IsUnscopedRefReceiver` — the receiver's REF scope. Set when it
  is annotated, and read by `HasFunctionLocalRefScope`, whose parameter case
  becomes `p.IsScoped || (p.RefKind == RefKind.None && !p.IsUnscopedRefReceiver)`.

A dedicated flag rather than promoting the receiver's `RefKind` to `Ref`: the
latter would make every lambda inside a struct member trip GS9010 ("a `ref`
parameter cannot be captured by a closure"), which has nothing to do with this
feature.

The widening is a semantic no-op under this mechanism, and that is checked
rather than assumed: `IsScoped` on a receiver is read in exactly two places
(`HasFunctionLocalReferentScope` and `RefCapabilities.SelectEscapeArguments`),
both of which only ever look at byref-like values, and the third reader
(`HasFunctionLocalEscapeScope`) excludes the receiver outright under D1 below.

### 4. `this` is writable storage in every struct instance member (D2)

`RefCapabilities.IsReadOnlyStorage` exempts a value-type receiver parameter from
the read-only classification. This is not conditional on `@UnscopedRef` — the
CLR passes a struct's `this` as `ref S` in every instance member, annotated or
not. The assignment binder already carried this exemption for member writes
(`ExpressionBinder.ReceiverVariableIsThis`, issue #947); this makes the same fact
available to the static ref-capability classifiers, which have no
enclosing-function context and so need it on the symbol. A reference-type
receiver is deliberately not exempted: `IsReadOnlyValueReceiver` already
short-circuits on it, and exempting it would only widen `&receiver` on the
parameter slot for no reason.

After this, `@UnscopedRef` controls the escape-scope question and nothing else —
exactly C#'s split between "is this an lvalue at all" and "does the reference
escape too far". A genuinely read-only field (`let`) still fails the lvalue gate
with GS0253 whether the member is annotated or not.

### 5. GS0589, the CS8170 analogue

`return ref <expr>` whose reference is rooted at the enclosing member's own
receiver, from a member that is not annotated, reports a dedicated diagnostic
naming the remedy, rather than the generic GS0254 — the storage in question
belongs to the *caller*. A reference rooted at a local still gets GS0254.

The design brief specified ordering this *before* the lvalue/readonly check so
the generic GS0253 could not mask it. That ordering is unnecessary once decision
4 lands: `this.<field>` then passes the readonly gate on its own and falls
through to the escape check naturally. GS0589 is therefore reported from inside
the escape-scope branch, and GS0253 is left alone so `return ref this.<letField>`
still reports the accurate readonly error.

### 6. GS0590, placement and slot-contract validation (D4, amended by #4292)

`@UnscopedRef` is rejected, with a specific reason, on: a class member; a
`shared` (static) member or property; a receiver-clause function (ADR-0182 makes
every receiver clause an extension, whose receiver is an ordinary by-value
parameter — un-scoping it would hand out a reference into the extension's own
stack copy); and a free function. There is deliberately no constructor or
`init` arm: a G# constructor binds no annotations at all, and an `init` accessor
— like every property accessor — has no attribute list of its own, so neither
shape can reach the check carrying the annotation. One descriptor with a
free-text reason, following the GS0360 (`@MarshalAs`) / GS9306
(`@ExtensionOwner`) convention.

Virtual interface instance members may carry the annotation; private interface
helpers cannot supply an implementation slot and are rejected, matching C#'s
CS9101 placement rule. An interface implementation may carry it only when the
matched slot does too; otherwise GS0590 reports the mismatch at the
implementation's annotation, matching C#'s CS9102 direction and explicitly
naming the missing `@UnscopedRef` contract. This interface rule is
unconditional: C# checks the attribute identity separately from its scoped
ref-safety relevance predicate, including ordinary by-value methods and
property accessors. The reverse is legal: an implementation may omit
`@UnscopedRef` from an annotated slot and keep its own receiver scoped.

Overrides use G#'s implementation of C#'s narrower ref-safety relevance gate.
A mismatch is immediately relevant for a byref-like `ref` parameter whose
effective ref scope is not function-local, or a byref-like `out` parameter
whose effective ref scope is function-local. The latter includes an ordinary
`out` parameter under the updated rules; it is not limited to an explicitly
`scoped out` spelling. Otherwise relevance requires both a potential
ref-safety source and enough additional parameters: one `ref`/`in`/`out`
parameter (or one by-value byref-like parameter) when the receiver or return is
byref-like or the return is by reference; two such by-reference parameters
when the trigger is a `ref`/`out` byref-like parameter. This reproduces the
observed `CheckValidScopedOverride` outcomes without claiming that G# exposes
Roslyn's internal `ScopedKind` model directly. Thus an ordinary value-returning
struct override such as `ToString`, and a ref-returning override with no
additional parameter, may carry the otherwise inert attribute.

Override checks reuse the base slot already selected by override resolution.
Source generic property and indexer contracts are evaluated after substituting
the implemented interface's constructed type arguments, while retaining the
slot accessor's ref/scoped modifiers.
Imported interface checks prefer the source member explicitly linked to the
current CLR slot, including the erased accessor slot of a symbolic generic
interface. An explicit candidate must match both the slot definition and its
exact constructed interface owner; `IBase[A].Slot` cannot satisfy
`IBase[B].Slot` merely because the slot signature omits `T`. Signature fallback
considers only members with no explicit-interface clause or linkage. Exact
explicit lookup walks the source base hierarchy before that fallback, because a
base class's explicit implementation remains the interface dispatch target when
a derived class repeats the interface. Symbolic
slot matching uses the open member definition for identity, the projected
constructed owner for generic substitution (including reordered inherited
arguments such as `IChild[T, U] : IBase[U, T]`), and the complete member
signature. For properties and indexers that signature includes every index
parameter's type and ref-kind; a same-name, same-result property cannot mask a
different indexer slot.
Compiler-recognized covariant interface bridges carry that same slot-and-owner linkage,
so they remain valid explicit dispatch members rather than falling through as
implicit candidates. The
contract therefore follows actual
interface dispatch even when a same-signature plain member appears first in
source, and an explicit implementation of an unrelated interface cannot mask a
default body. A default interface body makes the implementation optional, but if a
source member replaces that default its contract is validated identically to
an abstract slot. That traversal includes inherited default properties and
their getter/setter slots, not only ordinary interface methods. Imported CLR
slots are read from their real `UnscopedRefAttribute` metadata. `ScopedRef`
relevance likewise recognizes only the runtime attribute identity, so a
same-named attribute from another assembly cannot alter the safety decision.
This closes the original declaration-time gap:
an implicit implementation is diagnosed after interface satisfaction resolves
it, rather than guessed from its name before the interface contract is known.

`@UnscopedRef` also requires no `unsafe` context (D3). It expresses a lifetime
contract the compiler then enforces; it does not weaken any check.

### 7. Real CLR attribute emission, both spellings

No emitter change is needed, and none was made. `EmitUserAttributes` writes
every bound attribute whose target matches to a `CustomAttribute` row, with no
allow-list and only six pseudo-custom attributes filtered — `UnscopedRefAttribute`
is not among them. The `func` spelling lands on the MethodDef, the `prop`/indexer
spelling on the PropertyDef. The IL is likewise already correct:
`TryLoadVariableAddress`'s `structThisParameter` case emits `ldarg.0` (not
`ldarga.0`) for a struct receiver, so `return ref this.Total` compiles to the
same `ldarg.0; ldflda; ret` sequence csc produces for
`[UnscopedRef] public ref int Slot() => ref this.total;`. Both facts are pinned
by a new emit test that reads the compiled assembly's metadata and IL back,
rather than trusting that the binder accepted the source. (`ldarga.0` here would
yield a pointer to the receiver's pointer slot — it would still compile and
still verify, and the returned reference would be garbage; that is why the test
asserts opcodes rather than "it compiled".)

### 8. Property and indexer spelling

G# spells the annotation once, on the property or indexer. The binder pushes it
down onto `GetterSymbol`/`SetterSymbol` after the property's attributes are
bound (which runs after the accessors are constructed), because accessors have
no attribute list of their own. This matches C#, which accepts `[UnscopedRef]`
on the property, getter, or setter and treats them as the corresponding accessor
contract. Imported contract lookup therefore reads the property row and either
accessor row, including setter-only properties.
Auto-properties participate by their declared getter/setter/init flags even
though their accessor symbols do not exist yet; setter/init relevance includes
the synthesized `value` parameter.

### 9. cs2gs accessor-attribute hoist

When translating a C# property or indexer whose accessor carries
`[UnscopedRef]`, and the member itself does not, cs2gs lifts it to the
member-level `@UnscopedRef`. Only `[UnscopedRef]` is hoisted — it is the one
attribute C# itself treats as equivalent in both placements. Any other
accessor-level attribute would mean something different on the property, so
those continue to be dropped.

Issues #4294 and #4523 close the silent-drop gap for property and indexer `get`,
`set`, and `init` accessors and for explicit-event `add` and `remove` accessors
without inventing broader mappings. Every other attribute on those accessors now
produces the non-fatal `CS2GS-ACCESSOR-ATTRIBUTE-DROPPED` translation warning at
the attribute's C# location. The Translate stage writes the warning to stderr
and the per-app `translate.log`, while leaving the app green and the
unsupported-gap ledger unchanged. A `get`-level `[UnscopedRef]` remains the sole
hoist because it is the only established accessor-to-member equivalence; the
equivalent member-level plus getter-level spelling is not warned, while
`set`/`init` and event `add`/`remove` placements are.

Issue #6763 adds one exact mapping: when every accessor of a non-partial
property or indexer carries the same attribute (no target or a `method:`
target), cs2gs emits it once as the member-level `@method:` annotation, which
G# applies to every accessor. That placement means the same thing as the C#
source. An attribute on only some accessors still produces the warning.

### D1 (additional): GS0219 conformance fix

`return this;` **by value** from a `ref struct` instance method is legal, with or
without `@UnscopedRef`. ADR-0058 asserted the opposite and claimed it matched C#;
it does not. C# gives `this` a *ref*-safe-context that is function-local by
default and a *safe-to-escape* that is the caller's context — the value the
receiver holds was produced by, and outlives, the call. `HasFunctionLocalEscapeScope`
therefore excludes the receiver parameter from its `IsScoped` test.

This changes the expected outcome of two existing tests, and they are updated to
assert the correct rule rather than preserve the old one. A genuinely `scoped`
source is unaffected: returning a `scoped` parameter, or a local seeded from
one, is still GS0219, inside a struct member exactly as at top level.

### Caller-side: the defensively copied receiver (amendment)

**This section originally read "No caller-side changes" and claimed the existing
caller-side treatment was "unchanged and still correct". That claim was false
and is retracted here.** It was true only of the case it named — issue #4265's
`IsUnscopedRefIndexerGetter` guard for a BY-VALUE receiver, which does read the
attribute off metadata that native G# members now carry. It was not true of the
READ-ONLY-REFERENCE receiver, which this ADR's definition-side work made
reachable for the first time and which nothing checked at all.

**The witness.** On the definition-side tip, this compiled with zero
diagnostics:

```gs
import System.Diagnostics.CodeAnalysis

struct Acc {
    var Total int32

    @UnscopedRef
    func Slot() ref int32 { return ref this.Total }
}

func Leak(in a Acc) ref readonly int32 { return ref a.Slot() }
```

Stored value 7; read back through the returned reference after one intervening
call, across two builds of the same source: `-1048597222`, `-1083017767`,
`-1040415262`. Three different values, so this was genuinely reused stack
memory, not a stale-but-stable copy. Real csc rejects the C# analogue with
CS8156.

**Root cause: the emitter and the binder disagreed.** The emitter defensively
COPIES a value-type receiver into a function-local temp whenever the receiver is
a read-only reference — an `in` parameter, a `ref readonly` alias, a `ref
readonly` call or property result — and the called member is not itself a
`readonly` member. Three sites encode that rule:

- `MethodBodyEmitter.EmitInstanceReceiver` (with an `isReadOnlyCall` opt-out),
- `MethodBodyEmitter.EmitConstrainedTypeParameterReceiver` (no opt-out: a
  `constrained.`-prefixed receiver is addressed through a temp regardless),
- `ReflectionMetadataEmitter.NeedsRvalueReceiverSpill`.

`StatementBinder.HasFunctionLocalRefScope` modelled none of them. It gave such a
receiver caller scope — correct for the storage the author wrote, wrong for the
temp the emitter substituted. The binder was unsound *relative to what the
emitter actually does*, which is why nothing about the source looked wrong.

The rule now lives in exactly one place,
`RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy`, which all three emitter
sites and the binder's new `IsDefensivelyCopiedReceiverForwarding` consult.
Three independently drifting copies of a rule, plus a fourth consumer that had
no copy at all, is how this got in; one shared predicate is what keeps it out.

**GS0591** is reported in place of the generic GS0254 whenever a `return ref`
forwards through such a receiver. It gets its own identity for the same reason
GS0589 did earlier in this ADR: the defensive copy has no spelling in the
source, so generic GS0254 would not identify it. GS0591 names the copy and the
remedy — take the receiver by `ref` rather than `in`, or return the value.

One consequence is correct but non-obvious, and is pinned by a test on purpose —
with the reason spelled out, because the obvious reason is the wrong one:

```gs
struct Acc { func Pick(ref x int32) ref int32 { return ref x } }
func k(in a Acc, ref y int32) ref readonly int32 { return ref a.Pick(ref y) }   // GS0591
```

The reference ultimately comes from `y`, the caller's own storage. **Real csc
ACCEPTS the C# analogue** — verified directly against csc, in the same file
where it rejects the `Slot()` shape above with CS8156. C# gives a
non-`[UnscopedRef]` struct method's `this` a `scoped ref` ref-safe-context and
therefore EXCLUDES the receiver from the result's scope entirely; the result's
scope is `ref y`'s alone. So this is *not* the CS8156 case, and the amendment
must not be read as claiming it is.

G# rejects it because G#'s escape walk includes a call's receiver
unconditionally, whether or not the callee is `@UnscopedRef`. That is
pre-existing behaviour, not introduced by this amendment: the by-VALUE receiver
spelling of the same shape already reported GS0254 before it (verified against
the pre-fix compiler). The defensive copy makes an `in` receiver function-local
too, so the `in` spelling now joins it, consistently. The result is strictly
more conservative than C#, never less — see the matching bullet under "What it
does NOT address". Making the receiver's contribution conditional on
`@UnscopedRef`, the way C# does, is a separate and deliberate precision change
to that rule, not a repair to this one.

**The Span-shaped CLR-indexer branch is deliberately NOT extended, and this
must not be "simplified away".** `IsDefensivelyCopiedReceiverForwarding` mirrors
only the OWN-STORAGE arm of the `BoundClrIndexExpression` case. A
`Span[T]`/`ReadOnlySpan[T]` indexer returns a reference into the ENCAPSULATED
BUFFER the value merely wraps, not into the receiver's own storage: copying the
receiver copies its pointer and length, and leaves the pointee untouched. So
`func first(in s Span[int32]) ref readonly int32 { return ref s[0] }` is sound
and stays legal. The exclusion lapses exactly when the CLR author marked the
indexer `[UnscopedRef]`, which declares the opposite — and that variant, over an
`in` parameter, was an independently pre-existing hole (issue #4265 closed only
the by-value spelling) with the same root cause, closed here by the same hook.

**The ref-local-alias launder** — `let ref readonly t = a.Slot(); return ref t`
— is closed by the existing machinery rather than by a new check:
`StatementBinder.Narrowing.cs` already seeds `localVar.IsScoped` from
`HasFunctionLocalRefScope(initializer)`, so the new hooks reach it transitively.
It reports GS0254 rather than GS0591, which is accurate: by the time the
`return` is bound, the operand really is a scoped local.

## Amendment: implicit parameter ref scopes (issue #4293)

Parameter ref scope and value scope are now computed separately on
`ParameterSymbol`; the explicit `IsScoped` bit is only one input to those
effective contracts:

- an `out` parameter has function-local ref scope by default;
- every `ref` or `in` parameter has return-only ref scope by default, matching
  Roslyn's `GetParameterRefEscape` rule rather than making that ref scope depend
  on whether the pointee type is a `ref struct`;
- `@UnscopedRef` widens those defaults to return-only for `out` and caller
  scope for `ref`/`in`; and
- an explicit `scoped` modifier remains function-local and cannot be combined
  with `@UnscopedRef`.

For value escape, a `ref` parameter whose type is a `ref struct` has
function-local safe-to-escape scope by default. Returning that parameter by
value, or returning a local derived from it, reports GS0219. `@UnscopedRef`
widens that value scope to the caller and is the explicit escape hatch. Other
parameters retain their existing value-scope behavior unless explicitly
`scoped`.

The distinction is required for C# ref-escape parity. In particular, a `ref`
parameter may still be returned directly by reference; its default ref escape
is the return-only boundary, not caller scope. Conversely, an ordinary `out T`
cannot be returned by reference unless its parameter carries `@UnscopedRef`.
At call sites, an implicitly scoped `out` argument does not constrain a
ref-returning call, while an `@UnscopedRef out` argument does.

The value rule is deliberately separate from the reference rule:
`return ref value` from a `ref Acc` parameter remains legal at the return-only
ref boundary, while `return value` is rejected by the function-local value
boundary. G# still does not expose Roslyn's full `ScopedKind`/MAMM assignment
model, so this amendment does not claim parity for every multi-argument
ref-struct mixing shape.

Imported parameters use these implicit defaults only when their declaring
module carries `RefSafetyRulesAttribute(11)`. A module with no marker, or an
unrecognized marker version, uses the legacy contract: an otherwise
unannotated by-reference parameter is caller-scoped. Explicit `ScopedRef`
remains function-local in either mode. Explicit `UnscopedRef` remains
unscoped; for an updated-rules `out` parameter that means return-only, while a
legacy `out` parameter retains caller scope. The decision is made once when
the imported `ParameterSymbol` is created and is preserved by every clone and
substitution.

## Consequences

**What this unlocks**

- A G# struct or `ref struct` can expose a reference into its own instance
  state — `func`, `prop`, or indexer — which is the standard C# buffer/accessor
  idiom and was previously inexpressible.
- `test/Core.Tests/Fixtures/UnscopedRefIndexerFixture.cs` is restored as a real
  `.cs` file. It translates through cs2gs, the translated G# compiles, and the
  test project migrates — the workaround PR #4288 introduced is reverted, and
  the fixture goes back to being ordinary migrated corpus rather than a
  Roslyn-compiled string constant.

  **#4664 follow-up:** The restoration above records the ADR-0184 milestone.
  Its CLR import contract now lives as embedded C# source data in
  `test/Core.Tests/TestData/NativeMetadataContracts.cs.txt`, compiled by the
  existing Roslyn `CSharpFixture` helper and passed to importer tests as an
  explicit physical native assembly. This preserves the native metadata oracle
  when the test harness migrates; the ADR's UnscopedRef and escape rules are
  unchanged.
- Struct members that legitimately need a writable `this` no longer hit
  spurious read-only-storage rejections.
- The ADR-0084 §L5 violation is gone: recognition is by CLR type identity, and
  a migrated C# `[UnscopedRef]` round-trips through cs2gs, gsc and back out to
  metadata.

**What it costs**

- `@UnscopedRef` now requires `import System.Diagnostics.CodeAnalysis`. Source
  that relied on the bare spelling silently "working" gets GS0198 — which it was
  already getting; the difference is that the annotation no longer has any
  effect while unresolved, so the error now matters.
- Two existing tests change their expected outcome (the D1 conformance fix).
- `@UnscopedRef` on a shape where it means nothing is now an error (GS0590)
  rather than silently ignored.

**What it does NOT address**

- **Ref-struct value mixing remains less precise than Roslyn's.** Issue #4293
  closes the ref-escape half: `out` is function-local, `ref`/`in` is
  return-only, and parameter-level `@UnscopedRef` widens those defaults.
  Roslyn's separate scoped-value analysis for a `ref`-to-`ref struct`
  parameter is not represented by G#'s existing `IsScoped` value bit.
- **Parameter-level scoped-contract mismatches remain unchecked.** This
  amendment governs the member-level `UnscopedRefAttribute` contract only; it
  does not yet compare `scoped`/unscoped parameter contracts across override or
  interface slots.
- **Interface-to-interface redeclaration remains unchecked.** The contract is
  enforced when a concrete member implements an interface slot, not when one
  interface redeclares a member inherited from another interface.
- No `unsafe` gate (D3), by decision, not by omission.
- ~~**A call's receiver contributes to the result's ref-safe-context
  unconditionally**~~ — **resolved by ADR-0187 / issue #4350.** C# is more
  precise: a non-`[UnscopedRef]` struct method's `this` is `scoped ref` and is
  excluded from the result's scope, so csc accepts
  `func k(in a Acc, ref y int32) ref readonly int32 { return ref a.Pick(ref y) }`.
  The soundness argument is this ADR's own callee-side rule: a struct member
  can only return a reference into its receiver when it is `@UnscopedRef`
  (GS0589), so when the receiver's static type is a concrete struct and the
  member is not `@UnscopedRef`, the receiver cannot be the reference's source.
  `RefCapabilities.ReceiverContributesRefScope` now encodes that rule and is
  consulted by `HasFunctionLocalRefScope`, `IsDefensivelyCopiedReceiverForwarding`,
  the #4224 read-only-storage classifier, and the ref-getter write-through
  check. Interface implementations can no longer add `@UnscopedRef` behind an
  unannotated slot; the helper nevertheless remains conservative for interface,
  type-parameter, imported, and other indirect receiver shapes until those
  bound-node paths expose the same member fact directly. A ref struct receiver's
  VALUE scope still contributes, exactly like a by-value byref-like argument.
- **G# has no `readonly` MEMBER concept.** C# exempts a `readonly` struct member
  from the defensive copy on a read-only receiver; G# has no `readonly func`, so
  every native instance member forces the copy. Since ADR-0187 that copy only
  matters for an `@UnscopedRef` member, and forwarding a reference out of such
  a member through a read-only receiver is GS0591. That is strictly
  more conservative than C#, never less — it rejects some code csc would accept,
  and accepts nothing csc rejects. `RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy`
  already takes an `isReadOnlyMember` flag for the CLR-metadata case; a future
  `readonly func` feature MUST thread it through the binder's
  `IsDefensivelyCopiedReceiverForwarding` too, or the annotation will be
  honoured by the emitter and ignored by the escape check — which is precisely
  the emitter/binder disagreement this amendment exists to fix.

## Alternatives considered

**Keep PR #4288's `CSharpFixture` workaround.** Rejected. It keeps the gate
green by removing a real `.cs` file from the migrated corpus, which is the
"exclude the file to get green" move the self-migration policy explicitly calls
out as turning a visible failure into an invisible one. It also leaves the
language gap in place for every user, not just this fixture — and the gap is not
exotic: returning a reference into a struct's own storage is a routine C#
pattern with no G# equivalent.

**A new keyword instead of an attribute.** Rejected. The CLR contract *is*
`System.Diagnostics.CodeAnalysis.UnscopedRefAttribute` — it has to reach
metadata for a C# consumer (and for gsc's own `IsUnscopedRefIndexerGetter`) to
see it. A keyword would need lowering to that attribute anyway, would not
round-trip through cs2gs without a bespoke mapping, and would add surface for no
expressive gain. ADR-0047's model — a CLR-defined contract is spelled as an
annotation naming the real attribute type — already settles this.

**Give `ThisParameter` `RefKind.Ref` instead of a dedicated flag.** Rejected.
It is the more "honest" model of the CLR — a struct's `this` really is `ref S` —
but `RefKind.Ref` is load-bearing elsewhere: GS9010 rejects capturing a `ref`
parameter in a closure, so every lambda inside every struct instance method
would start failing. The dedicated `IsUnscopedRefReceiver` flag has zero blast
radius outside the one check that reads it.

**Gate `@UnscopedRef` behind `unsafe`.** Rejected (D3). It expresses a lifetime
contract the compiler then *enforces* — every use is still checked by the same
ref-safety analysis. C# requires no `unsafe` either. Requiring it would push
ordinary, safe accessor code into an unsafe context and devalue what `unsafe`
signals.

**New accessor-level annotation syntax (`get @UnscopedRef { ... }`).** Rejected.
It would mean new parser surface, a new slot on `PropertyAccessor` in both the
compiler and the cs2gs code model, and a new printer form — all to express
something C# already treats as equivalent to the member-level placement. The
member-level spelling plus a push-down to the accessors gets the same semantics
and the same metadata for none of that.

**Keep string-based recognition to avoid requiring the `import`.** Rejected.
It is precisely the ADR-0084 §L5 failure mode: a user type named `UnscopedRef`
would be honoured, an alias would not, and the binder and the emitter would
disagree about whether the member is annotated — the binder relaxing its checks
while no attribute reaches metadata, so a C# consumer of the assembly sees a
member with no contract at all. That divergence is worse than an `import` line.
