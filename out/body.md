<!-- Keep it short. Measured evidence (tables, counts, hashes) beats prose claims. -->

Fixes #6711
Fixes #6721

## Summary

- #6711 root cause: the emitter hoists every non-root `stackalloc` to the start of its statement. The root classification counted only the whole value of an expression statement, a `return`, a local declaration initializer, or an assignment right-hand side, so `let p *int32 = { let n = 1\n stackalloc [n]int32 }` was hoisted ahead of `let n = 1` and allocated with a still-zero count (null pointer, `NullReferenceException`).
- Fix (narrowed after review): the root classification now carries through the parts that are still evaluated at an empty stack — the trailing value of a block expression, the arms of a conditional (the condition is consumed by the branch) and a conversion applied to the result. Those stackallocs stay where they are, so the allocation runs after the block prefix and only on the taken arm. Nothing else about lowering changes.
  - The classification previously existed twice (`RootStackAllocCollector` and the fused planner pass), and only the fused copy was live. Both now share one method, so they cannot disagree again.
  - An assignment through a ref alias is no longer treated as a root: the destination address is pushed before the value.
- Fail-closed for every other nested position: a `stackalloc` whose count or initializer is not hoistable (reads state the statement writes, or calls anything) in a position that is not at an empty stack now reports the new error **GS0702** — "'stackalloc' in this position is evaluated out of order; move it to its own statement" — instead of being hoisted ahead of earlier side effects. It is reported in binding, so every diagnostic consumer sees it, and is documented in both diagnostics references.
- #6721: `cast[T](x)` gives `T` to context-dependent operands, using the same rule a call argument uses for its parameter type. One helper classifies the operand, looking through parentheses and `checked`/`unchecked`, and the contextual lambda/delegate path runs before natural-type binding. The explicit conversion itself is bound in the **cast site's** overflow context, while the operand keeps its own, so `unchecked(cast[uint8](checked({ let y = x; y })))` does not throw for 256.

### Review follow-up (the general-spiller approach was reverted)

Three review rounds each found a new evaluation-order defect in the general stackalloc spiller, because that design has to re-solve every ordering rule. Per the conductor's decision this PR reverts `SpillSequenceSpiller`, `InterpolatedStringHandlerLowerer` and `Lowerer` to `main` and ships the narrow fix above. The reverted positions are either unchanged original hoisting (safe operands) or rejected by GS0702.

Two defects found during that work reproduce with `await` on `main`, independently of `stackalloc`, and are filed separately rather than carried here:

- #6781 — `checked(n + await F())` silently wraps (`SpillBinary` drops `IsChecked`).
- #6782 — `c.Bump(await F())` mutates a copy of an addressable struct receiver.

A third candidate (map-literal entry order) did **not** reproduce with `await`: `map[string,int32]{"a": Log(…), "b": await One()}` already evaluates in source order on `main`, so no issue was filed.

GS0701 (`stackalloc` in a catch filter, catch body or finally body; ECMA-335 III.3.47 forbids `localloc` there, as C# does with CS0255) is kept, with documentation in both references.

## Verification

- `dotnet build GSharp.slnx -c Release -v:q --disable-build-servers`: 0 warnings, 0 errors (after merging origin/main 651f3c50).
- `python3 build/selfhost-fixpoint.py`: `GSharp.Core.dll: OK`, `gsc.dll: OK`.
- gsfmt built from merged main, `-w` on the touched files run twice: the second run produced no diff, and `--check` passed.
- `GSHARP_METADATA_MODEL=reflection dotnet test test/Compiler.Tests -c Release --no-build --filter "FullyQualifiedName~Issue1522StackAllocArgEmitTests"`: 17/17. Same filter with `GSHARP_METADATA_MODEL=handles`: 17/17.
- `GSHARP_METADATA_MODEL=reflection dotnet test test/Compiler.Tests -c Release --no-build --filter "FullyQualifiedName~StackAlloc|FullyQualifiedName~Issue6711|FullyQualifiedName~Issue6721|FullyQualifiedName~NativeSlice"`: 102/102.
- `GSHARP_METADATA_MODEL=reflection dotnet test test/Compiler.Tests -c Release --no-build` (whole suite): 13896 passed, 24 failed. All 24 are the known local environment failures — 21 runtime-async `*Net11` tests (ilverify `MissingMethod AsyncHelpers.*` against the local .NET 11 runtime) and 3 NETStandard targeting-pack tests. They are left to CI.
- `dotnet test test/Core.Tests -c Release --no-build` (whole suite): 17455 passed, 4 failed — the 2 NETStandard targeting-pack tests, `Samples_EmittedPE_Match_Baseline`, and `RejectedByValueRefStructEscapes_ReportGS0219(field-initializer-stackalloc-store)`. The last one was a real regression from GS0702 (a field initializer has no enclosing statement) and is fixed; `dotnet test test/Core.Tests --filter "FullyQualifiedName~Issue6393ByValueRefStructEscapeTests"` is now 181/181.
- `dotnet test test/Core.Tests -c Release --no-build --filter "FullyQualifiedName~PublicApi|FullyQualifiedName~DiagnosticId|FullyQualifiedName~StackAlloc"`: 56/56 after regenerating the public API snapshot for the new `ReportStackAllocEvaluatedOutOfOrder` reporter (`GSHARP_UPDATE_GOLDENS=1`, reviewed as an additive ABI change).
- Witness (ADR-0154), same tests against the pre-fix root classification in this branch: `BlockExpressionValue_AllocatesAfterPrefixStatements` and `CastInBlockExpressionValue_AllocatesAfterPrefixStatements` fail with `NullReferenceException`, `ConditionalArms_AllocateOnlyTheTakenArm` fails with `Stack overflow` (the untaken arm's negative count was evaluated), and `ExplicitCast_TargetTypesContextDependentOperands` fails with GS0155. All pass with the fix.
- Runtime tests run the program and ILVerify. Only the inherent `localloc`/unmanaged-pointer codes are ignored; `LocallocStackNotEmpty` is still gated.
- Awaited repros for #6781 and #6782 were run against `gsc` built from the merge base: `no throw: -2147483648` and `V=0`.

## Checklist

- [x] Behavioral tests carry a witness of discrimination (ADR-0154): each new/changed test fails on the pre-change code (pre-fix commit, reverted hunk, or an applied product mutant) and passes with it.
- [x] Self-review verdict recorded when one was run (MERGEABLE / BLOCKER / SHOULD-FIX / NIT), with residuals filed as issues rather than dropped: MERGEABLE, with #6781 and #6782 filed for the independent await defects.
