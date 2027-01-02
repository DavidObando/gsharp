The #6662 rewrite-safe markers change 52 of the 165 sample hashes. Only
`CustomAttribute` digests change: the compiler emits name-keyed type and
collection markers alongside the legacy ones. Method bodies, all other tracked
tables, the sample inventory, and the known-null entries remain unchanged.

The #6597 marshalling metadata correction changes only `samples/PInvokeMarshalAs.gs`
out of the 165-entry inventory. The shared descriptor emitter moves three
`FieldMarshal` blob references and their blob-heap placement. Descriptor values,
parameter flags, imports, and complete method bodies remain unchanged. Restoring
the previous descriptor insertion order reproduces the committed pre-fix hash
`50DB6835ED76C4460085734D311F0F75226C239A820E9762C1E0C7C68D505560` exactly.
The corrected hash is
`A5AE074343CDB7DDDF512F0074E4D2571678B13CFCB52C6FF1EA392059D78067`.
The digest now tracks `Param`, `FieldMarshal`, `ClassLayout`, `FieldLayout`,
and `ImplMap`. `FieldMarshal` includes blob offsets and descriptor bytes, so
this relocation no longer appears as an unattributed digest gap. All previously
tracked table digests remain unchanged. The inventory and hashing policy remain
unchanged. Regenerate under `.NET 11` with `DOTNET_ROLL_FORWARD=LatestMajor`.

The #6423 `using`/`await using` interface-dispatch fix changes only
`samples/Defer.gs` out of the 163-entry sample inventory. Its
`using let writer = StringWriter()` cleanup now dispatches through
`System.IDisposable::Dispose()` instead of `System.IO.TextWriter::Dispose()`
(matching C# / `csc`). That adds one `TypeRef` row (`System.IDisposable`,
`rows=8` to `rows=9`), retargets the `Dispose` `MemberRef` row (`rows=9`), and
reindexes `CustomAttribute` parent tokens (`rows=3`) while keeping
`MethodBodies` (`rows=3`), all other tables, and runtime output identical. The
other 162 entries, five known-null entries, inventory, and hashing policy are
unchanged.

The #6361 C# 15 closed-hierarchy emit interop changes only
`samples/DiscriminatedUnion.gs` out of the 163-entry sample inventory. Its
desugared payload-enum base class `Shape` is now emitted `abstract` with a
`family` constructor and, when targeting `net11.0` where
`System.Runtime.CompilerServices.IsClosedTypeAttribute` exists in the target
reference pack, carries `[IsClosedType(DerivedTypes = [Circle, Empty, Square])]`
on `Shape` and `[CompilerFeatureRequired("ClosedClasses")]` on `Shape..ctor()`.
That adds two `TypeRef` rows, two `MemberRef` rows, and two `CustomAttribute`
rows, relocating method-body member tokens with identical runtime output. The
other 162 entries, five known-null entries, inventory, and hashing policy are
unchanged.

The #5765 move of default CI to .NET 11 and version-base bump to `0.6` updates
all 158 compiled sample hashes and their `AssemblyRef` digests: BCL references
move from `10.0.0.0` to `11.0.0.0` because `SampleReferences.CreateResolver()`
binds against the host runtime's `Microsoft.NETCore.App.Ref` pack (`net11.0`),
and `Gsharp.Runtime.Channels` and `Gsharp.Runtime.Values` move from `0.5.0.0`
to `0.6.0.0`. All other metadata table digests (`TypeRef`, `TypeDef`,
`MemberRef`, `MethodDef`, `FieldDef`) and all `MethodBodies` digests remain
byte-identical. The complete 163-entry sample inventory, five known-null
entries, hashing policy, and reference-selection policy remain unchanged.

The 0.6.73 bootstrap SDK update changes only the
`samples/WebsiteReleaseContracts.gs` hash and its `AssemblyRef` digest.
The bundled `Gsharp.Extensions` reference changes from `0.5.803.0` to
`0.6.73.0`. The test's extension DLL is byte-identical to the published SDK
package copy. All other reference rows and table digests, including complete
method bodies, are unchanged. The complete sample inventory, null entries,
hashing policy, and reference-selection policy remain unchanged.

The 0.6.174 bootstrap SDK update also changes only the
`samples/WebsiteReleaseContracts.gs` hash and its `AssemblyRef` digest.
The bundled `Gsharp.Extensions` reference changes from `0.6.73.0` to
`0.6.174.0`. All other reference rows and table digests, including complete
method bodies, are unchanged.

The SDK `0.6.385` and version-base `0.7` updates change 17 of the
160 compiled samples. Only `AssemblyRef` rows change: in-tree
`Gsharp.Runtime.Channels` and `Gsharp.Runtime.Values` move from `0.6.0.0`
to `0.7.0.0`, and `WebsiteReleaseContracts.gs` now references the bundled
`Gsharp.Extensions` `0.6.385.0` instead of `0.6.174.0`. All other table
digests, including `MethodBodies`, are unchanged.

The SDK `0.7.78` bootstrap update changes only the
`samples/WebsiteReleaseContracts.gs` hash and its `AssemblyRef` digest.
The bundled `Gsharp.Extensions` reference changes from `0.6.385.0` to
`0.7.78.0`. All other reference rows and table digests, including complete
method bodies, are unchanged.

This directory holds `refactoring-baseline.json`, the committed SHA-256 digest
for every fixture compiled by
`test/Core.Tests/CodeAnalysis/Emit/RefactoringBaselineTests.gs`.

The gate exists for the Binder/Emitter decomposition work (see the PR-0
plan): every extraction PR is supposed to be behavior-preserving, so the
emitted PE for the curated sample set must hash to exactly the same value
as it did before the extraction. Any diff blocks the PR.

## What the test does

For each `samples/*.gs` and `samples/refactoring-baseline/*.gs`:

1. Parses the source and constructs a `Compilation` over an explicit reference set (the `Microsoft.NETCore.App.Ref` pack plus the bundled G# runtime assemblies, as the SDK passes to gsc), never `ReferenceResolver.Default()`, so the hash does not depend on which assemblies the test host loaded (#4665).
2. Sets `DebugInformation.Deterministic = true`.
3. Calls `compilation.Emit(...)` with a fixed assembly name + version.
4. Hashes the parts of the PE that the gate pins:
   - the metadata stream, with the MVID GUID bytes zeroed,
   - every method body's IL bytes in MethodDef table order.
   The PE wrapper itself (headers, section layout, debug directory, PE
   checksum, COFF `TimeDateStamp`) is deliberately excluded because those
   regions are derived from content hashes that can drift orthogonally to
   actual emit changes.
5. Serializes the complete sorted hash map and compares it to
   `refactoring-baseline.json` through the shared `GoldenFile` snapshot helper.
   Drift writes `refactoring-baseline.json.actual` with the first differing
   line reported.

Entries with a `null` hash are intentionally skipped. One category exists
today:

- **Compile failures on `main`** — recorded with a `null` hash so the
  gate doesn't fail on a missing fixture. The per-sample rationale lives
  in `samples/refactoring-baseline/README.md`. The list lives in
  `RefactoringBaselineTests.KnownCompileFailureSamples`.

## Triaging a mismatch

`refactoring-baseline-tables.json` holds, per sample, the full `AssemblyRef`
list and a row count plus digest for `TypeRef`, `TypeDef`, `MemberRef`,
`MethodDef`, `FieldDef` and `MethodBodies`. When the hash gate fails, the
message lists which tables moved. Treat this
as a triage hint, not proof: a change confined to
`AssemblyRef`/`TypeRef`/`MemberRef` with identical `MethodBodies` is likely a
reference-set difference, but a metadata-only emitter change can retarget those
rows too, so inspect the changed rows. A `MethodBodies` change usually means codegen, but token allocation can also move with the reference set (two samples' bodies differ only in `MethodSpec` tokens between reference sets, #4845), so inspect it too. If the
hash changed but no table is listed, the digest has a gap and needs a column. Regenerate both
files together with `GSHARP_UPDATE_GOLDENS=1`.

## When to regenerate

**Almost never** during the decomposition. The whole point is that
extractions preserve emitted IL — if the gate fires, find the divergence
in the extraction, do not regenerate.

You should only regenerate when a PR has **explicitly and intentionally**
changed emitted metadata or IL (e.g. a Wave-3 bug fix that lands after the
decomposition is complete). In that case:

1. Run the gate normally and inspect
   `test/Core.Tests/Baselines/refactoring-baseline.json.actual`. Confirm every
   changed hash belongs to the intended emit change.
2. From the repo root, rerun the same gate with shared golden update mode:
   ```
   GSHARP_UPDATE_GOLDENS=1 \
   dotnet test test/Core.Tests/Core.Tests.gsproj \
     --filter "FullyQualifiedName~Samples_EmittedPE_Match_Baseline" \
     --no-restore --nologo
   ```
3. The shared helper rewrites
   `test/Core.Tests/Baselines/refactoring-baseline.json` in place. If any
   sample failed to compile, the fact fails and lists it before updating the
   snapshot; update `samples/refactoring-baseline/README.md` when adding a
   deliberate compile-failure exception.
4. Commit the reviewed regenerated JSON.

If you also added new samples, they will appear in the regenerated JSON
automatically — both `samples/*.gs` and `samples/refactoring-baseline/*.gs`
are scanned.

The #5023 tuple-storage repair intentionally changes `TupleSequenceIterators`.
Its five `int32.ToString()` receivers now use tuple-field addresses instead of
scalar copies: five `ldfld`/`stloc.s`/`ldloca.s` sequences become `ldflda`,
five temporary locals disappear (13 locals become eight), and branch offsets
adjust. Only the entry-point body and its local signature change; the other
20 method bodies and their local signatures are identical. Genuine before/after
images produce byte-identical stdout and pass unsuppressed ILVerify. The sample
inventory, existing compile-failure entries, and hashing policy are unchanged.

The approved #5425 metadata extension intentionally changes three sample hashes:

- `PrimaryCtorVariadic.gs`: `Names` primary storage changes from
  `prefix:0,items:0` to `prefix:67108867,items:67108868`.
  Type `33554435` gains the existing collection marker
  `33554435|<items>k__BackingField:slice`.
  The existing `Ids` marker keeps its payload and moves one custom-attribute row.
- `WebsiteData.gs`: `Point` primary storage changes from `X:0,Y:0` to
  `X:67108865,Y:67108866`.
- `WebsiteKotlin.gs`: `Developer` primary storage changes from `Name:0,Years:0`
  to `Name:67108865,Years:67108866`.

All 67 complete method bodies, signatures, parameters, fields, and properties
remain identical. All non-attribute metadata tables and blob contents remain
identical. String and user-string heaps remain identical.
The GUID heaps remain identical after MVID normalization.
Genuine base/current images pass unsuppressed ILVerify and produce identical
stdout. Repeated old and new compilations preserve complete PE bytes.

The existing table summary omits custom-attribute values.
These changes therefore expose its diagnostic gap, not reference-set drift.
Issue [#5515](https://github.com/DavidObando/gsharp/issues/5515) tracks that P2 gap
separately. The complete emitted-content assertion and diagnostic assertions
remain unchanged. Regeneration changes only these three hashes; the existing
per-table snapshot remains byte-identical.

The #5325 storage repair intentionally changes six samples: `AllowsRefStruct`,
`AsyncLet`, `FanInMerge`, `Pipeline`, `ScopeAll`, and `WorkerPool`.
Their eight async `MoveNext` methods remove eleven unused trailing receiver locals.
The canonical source-field addressability query aligns scratch-local planning with actual receiver emission.
Executable IL bytes, exception regions, maximum stacks, and retained local slots are unchanged.
Both genuine compiler images produce the independently expected stdout for all six samples and pass unsuppressed ILVerify.
Only the paired sample hashes and `MethodBodies` digests change; inventory and hashing rules remain unchanged.

The #5037 cleanup fix changes exactly `TupleSequenceIterators` and
`YieldInTryFinally`. The tuple sample's two generated iterators now preserve
enumerator cleanup through yields, with an `IDisposable.Dispose` reference and
protected `MoveNext` and `Dispose` bodies. `YieldInTryFinally.Dispose` now places
the suspension guard inside the cleanup handler, following the nested-finally
disposal plan. The other 158 hash-map entries, including five existing null
entries, and the other 153 per-table entries remain unchanged. Both emitted
programs match the expected stdout and pass unsuppressed ILVerify. Hashing and
reference-set policies are unchanged.

The hierarchy-mode transport in PR #4808 intentionally changes 48 of the
160 existing hashes. All 107 other emitted hashes and five existing `null`
entries remain unchanged. A complete comparison against the genuine previous
compiler establishes that the changes are class semantics markers (including
synthesized capture cells), appended attribute-constructor references, and
inheritance-mode extensions to existing markers. Method contracts and bodies,
fields, slots, locals, exception regions, and existing reference rows are
unchanged. Some unrelated assembly metadata attributes now reference an
equivalent duplicate constructor row; its declaring scope, name, signature,
and attribute payload are unchanged. These are reviewed metadata changes,
not a reason to exclude attributes or normalize additional tokens in this gate.

The composition of PR #4715's explicit abstract-property and record repairs
with main at `6296ff2c` derives all 160 entries from the combined compiler's
actual emitted PEs, retaining the same five `null` entries. Fresh builds of both
parents establish 48 hierarchy-transport-only differences from the #4715
producer, with identical methods, slots, fields and resources. Against main,
the existing #4715 record repair changes typed `Equals` flags in 11 samples
and preserves whole-value data-struct copy bodies in two of those samples.
The fresh #4715 parent also exposes four stale pre-composition hashes; the
combined baseline records the actual preserved behavior instead of selecting
either parent's snapshot. Nonempty public/private resource controls retain
their payloads and runtime result. No additional token normalization, compile
exceptions or production behavior change is part of this composition.

The ADR-0190 native-slice implementation adds `samples/NativeSlices.gs` with a
non-null baseline. Its reviewed diff adds only that sample; every pre-existing
hash remains unchanged. The emitted stereo witness also independently verifies
caller-visible value-frame writes and zero allocations in its warmed-up loop.

The reviewed #4776/#4796 update changes only `samples/WebsiteData.gs`: its
`with` expression now calls the existing typed clone once before updating `X`,
instead of reconstructing a parameterless instance and rewriting untouched
members. `Issue4776WebsiteDataCopyEmitTests` pins the real gsc/native C# clone
calls, strict IL verification, unchanged output and original/copy identity and
values. No hashing or baseline-acceptance policy changes accompany that update.

The bounded follow-up updates only `samples/WebsiteKotlin.gs` for the same
typed-clone correction. `Issue4776WebsiteKotlinCopyEmitTests` uses the actual
sample and native Developer contract to pin one clone before the Years update,
unchanged Name storage, original/copy identity and values, and nullable-label
output. Together these corrections replace exactly two hashes; every other
baseline byte remains unchanged.

The value-copy follow-up changes only `samples/DataStructErgonomics.gs` and
`samples/WebsiteSwift.gs` in the complete 160-entry inventory. Their copies now
load existing `Point` storage instead of reconstructing it with `initobj`.
Only the entry-point IL and its larger local signature substantively change;
shifted metadata blob indices still reference identical signatures and
attributes. `Issue4776ValueCopySampleEmitTests` uses both actual samples and
explicitly Roslyn-compiled native record structs to pin fresh-construction
counts, strict whole-image IL verification, output and original/copy state.
The unchanged test DLL fails precisely on the extra constructions with the
pre-copy-fix compiler and passes after restoration. All other 158 entries,
including the five existing null entries, and the hashing policy remain
unchanged.

The bounded composition of #4776 with the reviewed #4808 hierarchy metadata
derives the complete 160-entry map from newly built genuine parent and combined
compilers. The combined map differs from the value-copy parent in its 48
hierarchy-metadata hashes and from the hierarchy parent only in
`DataStructErgonomics` and `WebsiteSwift`; these two combined hashes match
neither parent's standalone output. All 155 emitted samples retain the
value-copy parent's method contracts and bodies, locals, exception regions,
field/type layout and managed resources. Only the intended hierarchy markers
and their attribute-constructor references compose with the two existing
storage-copy entry points. The five null entries and hash policy are unchanged.

The #4777/#4675 data-equality repair intentionally changes eleven existing
sample hashes. Compiler-owned typed equality has a virtual self slot (final for
value data and non-extensible classes), parameters are named `other` and `obj`,
and the nullable reference parameter contracts are emitted. Value-data self
parameters remain values. Class equality operators dispatch through that self
slot rather than repeating field comparisons; this preserves most-derived
equality through inherited calls.

The reviewed before/after images reproduce the original and new gate hashes.
All method counts and decoded signatures, including init modifiers, are
unchanged. Outside the class operators, instruction changes are only metadata
token relocation from the added nullable attribute references. All eleven
samples execute with identical stdout, and both image banks pass unsuppressed
IL verification. Only those eleven hashes changed; the byte-identical gate,
sample inventory and existing null entries are unchanged. This sample-baseline
acceptance does not update the Core public-API golden or certify Core ABI parity.

The #4778 composition with #4808 retains both intentional changes. Fresh full
160-entry banks reproduce each parent's baseline through the existing
enumerator, hash and serializer. The combined bank changes 48 hashes from the
equality parent and eleven from the hierarchy parent, preserving all 155
compiled samples and five known-null entries. Against the equality parent,
every decoded type, field, interface, method signature, slot owner, instruction,
local and exception region is unchanged; the hierarchy metadata matches the
hierarchy parent. Against that parent, the eleven equality changes are exactly
the contracts and operator dispatch described above. The complete golden is
regenerated by the existing baseline fact, without new exclusions or
normalization. This composition does not establish full Core ABI parity.

The #4776 integration with that combined baseline regenerates only the three
conflicted entries. `DataStruct` keeps the equality parent's hash.
`DataStructErgonomics` and `WebsiteSwift` compose the equality and hierarchy
metadata with the existing whole-value copy bodies. The other 157 entries,
five null entries, inventory, and hashing policy are unchanged.

The #4961 statement alignment changes only `samples/IfLetGuardLet.gs` in the
160-entry map. Its multi-binding statement with an `else` uses forward
conditional gotos instead of a short-circuit block-expression condition, so
flow analysis sees every initializer's assignments. Only its `MethodBodies`
digest changes; all metadata-table digests and the other 159 sample entries
remain unchanged. The nullable-binding emit tests verify the control flow,
stdout and IL. The sample inventory and hashing policy are unchanged.

The #5274 field-typed equality and hashing repair changes eleven of the 163
sample hashes: `DataStruct`, `DataStructErgonomics`, `PatternSwitch`,
`PrimaryCtorVariadic`, `Records`, `ReifiedGenerics`, `SliceLinqUntypedLambda`,
`SwitchExpression`, `WebsiteData`, `WebsiteKotlin`, and `WebsiteSwift`.
Genuine before/after compiler images reproduce the old and new hashes.
Only their 22 synthesized typed `Equals` and `GetHashCode` bodies change:
field comparisons use `EqualityComparer[T].Default`, and `HashCode.Combine`
is specialized to the ordered field types rather than `object`.
Existing reference identities and all method contracts are unchanged; the
other 149 decoded methods, their locals and exception regions are identical.
The added references identify the canonical comparer owner in
`System.Collections`; generic fields retain their `!0` type argument.
Changed body sizes also relocate subsequent method RVAs. Both image banks
are full-PE deterministic across repeated emissions, produce the independently
expected stdout, and pass unsuppressed ILVerify. The other 152 hash entries,
including five known-null entries, and the other 147 per-table entries remain
unchanged. Neither sample inventory nor golden acceptance rules change.

The #5274 operator-consistency follow-up changes eight of those eleven
sample hashes. Their sixteen struct equality/inequality operators now call
the existing typed `Equals` once, with inequality negating its result.
The 22 typed equality/hash bodies and the other 133 decoded methods are
unchanged by this follow-up; the complete repair changes 38 of 171 methods
against main. Generic operators retain their self-instantiated receiver
and parameter signatures. No reference identities are added: four samples
drop the now-unused static `object.Equals(object, object)` member reference;
the remaining reference changes only reorder existing rows.
All eleven final images repeat full-PE-identically, match independent literal
stdout, and pass unsuppressed ILVerify. The other 155 hash entries, including
five known-null entries, and 150 per-table entries are unchanged by this
follow-up. Inventory, digest policy, and acceptance rules are unchanged.

The #5260 function-pointer nullability layout changes only
`samples/PInvokeFunctionPointer.gs`. The canonical flag builder now includes
the function-pointer boundary's oblivious byte, so `native_dlsym` has a return
parameter carrying `NullableAttribute(0)`. Its new attribute TypeRef and
constructor MemberRef relocate later tokens; the return Param row also moves
later MethodDef parameter-list starts. These account for all four changed
companion fingerprints, including the raw method-body bytes.

All seven method signature blobs remain identical, including `native_dlsym`'s
unmanaged Cdecl function-pointer return. Resolved instructions, locals, stack
limits, exception regions, P/Invoke contracts and the delegate's Cdecl
attribute are unchanged. Reviewed old and new images repeat byte-for-byte,
pass unsuppressed IL verification and print the same `1`, `-1`, `0` lines
without invoking either native declaration. The other sample entries,
known-null entries, inventory and hashing policy are unchanged.

The #5591 `go` operand evaluation fix intentionally changes the nine samples
that spawn goroutines with non-literal call arguments: `ChannelOwnership`,
`FanInMerge`, `GoScope`, `Pipeline`, `PortScan`, `ScopeAll`, `Select`,
`WebsiteConcurrency`, and `WorkerPool`. `StatementBinder.BindGoStatement` now
spills each non-literal call operand into a read-only local (`$go$arg$N`) on
the spawning goroutine before queueing the work item (ADR-0174 D5), and the
synthesized `<go_N>` display class captures those locals. The other 154 sample
entries, including the five known-null entries, and the hashing policy are
unchanged.
