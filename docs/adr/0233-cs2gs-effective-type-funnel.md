# ADR-0233: `cs2gs` effective-type funnel and `GSA0010` enforcement

- **Status**: Implemented
- **Date**: 2026-12-10
- **Phase**: `cs2gs` translator architecture
- **Issue**: [#4570](https://github.com/DavidObando/gsharp/issues/4570)
- **Related**: [ADR-0115](0115-csharp-to-gsharp-migration-tool.md) (`cs2gs` migration tool),
  [ADR-0132](0132-nullable-array-element-spelling.md) (`[]T?` vs `[]?T` element spelling),
  [ADR-0169](0169-gsharp-analyzer-framework.md) (G# analyzer framework and `RoslynAnalyzerApiMap`),
  [ADR-0186](0186-platform-types-for-oblivious-clr-interop.md) (platform types `T!` for oblivious CLR interop),
  [ADR-0193](0193-nullability-queries-are-type-level-and-funnelled.md) (nullability query funnel, `NullabilityImportAdapter`, and `GSA0007`–`GSA0009` precedent),
  [ADR-0224](0224-source-nullable-type-parameter-kind-constraints.md) (source nullable type-parameter kind constraints);
  issues [#4570](https://github.com/DavidObando/gsharp/issues/4570),
  [#4363](https://github.com/DavidObando/gsharp/issues/4363),
  [#5508](https://github.com/DavidObando/gsharp/issues/5508),
  [#5541](https://github.com/DavidObando/gsharp/issues/5541),
  [#5962](https://github.com/DavidObando/gsharp/issues/5962),
  [#6053](https://github.com/DavidObando/gsharp/issues/6053),
  [#6264](https://github.com/DavidObando/gsharp/issues/6264);
  PRs [#4545](https://github.com/DavidObando/gsharp/pull/4545) and
  [#6265](https://github.com/DavidObando/gsharp/pull/6265)

## Context

### The defect class

In `cs2gs`, Roslyn's semantic model describes the **input C# program**, not the **emitted G# program**.
During translation, `Cs2Gs.Translator` legitimately projects C# types onto different G# storage and expression types for seven independent reasons (managed-reference array element promotion, declaration nullability widening, oblivious container/sequence storage widening, strictly-local array repairs, `params` array storage vs variadic element spelling, shared `StrongBox[T]` capture cells, and ADR-0169 analyzer API remapping).

Today there is **no single source of truth** answering *"what is the effective G# type of this symbol or expression, and was it projected away from its Roslyn type?"*.
Instead, every translator consumer reads Roslyn's unprojected `SemanticModel.GetTypeInfo(...)` or `IOperation.Type` directly and then stitches together whichever subset of the 16+ side tables and per-shape projection helpers its author remembered.

This is the exact translator-side analogue of the defect class [ADR-0193](0193-nullability-queries-are-type-level-and-funnelled.md) closed for nullability queries:

- **PR #4545 (managed-reference array migration, ~130 review threads).** Each syntactic shape — identifier reads, `var` locals, `foreach` bindings, LINQ query range variables, pattern designations, collection expressions, conditionals, switches, `await`, member accesses, element accesses, and generic calls — had to re-derive managed-reference projection independently. Every review round surfaced another consumer still reading raw `GetTypeInfo(...).Type` or missing one shape.
- **#6053 (`ComputeSharedCaptureCellElementType`, `CSharpToGSharpTranslator.Constructors.gs:4518-4558`).** To emit the element type `T` of a lifted `StrongBox[T]` capture cell, one 41-line method manually stitches together seven separate projection mechanisms: `EmittedParameterTypes` (with a fallback re-running `PromoteIfUsedAsNullable` and `PromoteDelegateParameterInvokedWithNull` while skipping `params`), `GetEnumerateOnlyNullableElementArrayTargetType`, `PatternBindingStorageType`, `EmittedLocalStorageAcceptsNil`, four disjunctive nullability predicates (`ShouldPromoteToNullableReference`, `LocalInitializerMakesStorageNullable`, `ObliviousFlowLocalHasNullableTopLevel`, `InferredLocalDeclarationIsNullable`), `PromoteObliviousContainerStorage`, and `PromoteStoredValueContract` — while omitting `ManagedReferenceArrayProjectedLocalType` and `EmittedLocalGSharpNullability`.
- **#6351 / #6352 (`LocalArrayRepairs.gs:540-550`).** To ask a single question — *"is this array argument's effective G# element type already nullable?"* — `CSharpToGSharpTranslator.LocalArrayRepairs.gs` stacks four independent queries in an `||` chain: `NullabilityImportAdapter.IsElementDeclaredNullable(sourceArray)`, `ArrayExpressionHasNullableElement(argument.Expression)`, `ObliviousValuePositions(argument.Expression)?.Nullable.Contains("0")`, and `NullabilityImportAdapter.IsElementDeclaredNullable(GetManagedReferenceArrayProjectedExpressionType(argument.Expression) as IArrayTypeSymbol)`.
- **#6264 / PR #6265 (strict generic container inner nullability invariance).** Once `gsc` stopped erasing inner reference nullability in `Conversion.ClassifyCore`, pre-existing sites where `cs2gs` widened an inner initializer (`[,]object?{{nil}}`, `List[(string?, int32)]`) without widening its enclosing container or variable (`[,]object`, `List[List[(string, int32)]]`) broke immediately because declaration sites and expression sites consulted different projection paths.
- **#5962 (uncached expression/non-array-local projection results & whole-translation allocation budget).** Although `CSharpToGSharpTranslator.Expressions.gs:1940-1988, 2045-2080` already perform raw alias-path compression (`GetRawProjectedInitializerTerminal`) so direct alias-chain queries scale linearly (`tools/cs2gs/Cs2Gs.Tests/Issue5962ProjectionAliasTests.gs:193-250`), `GetManagedReferenceArrayProjectedExpressionType` (`CSharpToGSharpTranslator.Expressions.gs:2162-2200`) still caches only positive `IArrayTypeSymbol` local projections in `ManagedReferenceArrayProjectedLocalType` — leaving non-array `var` locals and negative (`nil`) expression results uncached across repeated consumer queries. Issue `#5962` separately tracks remaining superlinear whole-translation allocations on 128/256/512-link scalar alias chains without claiming a single root cause; adding completed-result memoization closes the missing projection cache and is benchmarked against `#5962` rather than asserted as its sole cause.

### Empirical census at `32448875d`

All counts below were measured directly on `origin/main` commit `32448875d60292fad59d9c9e04470b092afeb225` across all **56 `.gs` files (155,775 lines)** in `tools/cs2gs/Cs2Gs.Translator/` (excluding `//` line comments).
As in [ADR-0193](0193-nullability-queries-are-type-level-and-funnelled.md), syntactic counts establish the pre-triage baseline; Phase 3's bound-tree analyzer (`GSA0010`) produces the authoritative worklist.

#### Layer 0 — Raw Roslyn semantic type reads

| Door / read pattern | Occurrences | Files | Notes |
| --- | ---: | ---: | --- |
| `.GetTypeInfo(` (total) | **636** | 23 | **519** via `context.GetTypeInfo(...)` + **117** directly on a `SemanticModel` (including the 1-line forwarding wrapper `TranslationContext.GetTypeInfo` at `TranslationContext.gs:517`). **13** of the 636 are passed directly into `NullabilityImportAdapter.IsFlow*` / `HasFlowState`. |
| Inline `.GetTypeInfo(...).Type` | **457** | 21 | Plus **22** `*typeInfo.Type` reads on local `TypeInfo` variables. |
| Inline `.GetTypeInfo(...).ConvertedType` | **81** | 12 | Plus **27** `*typeInfo.ConvertedType` reads on local `TypeInfo` variables. |
| `.GetOperation(` (total) | **225** | 16 | Includes **~31** syntactic `IOperation.Type` reads across 6 files (and additional typed `I*Operation` property reads that `GSA0010` catches semantically). |

Top files by raw `GetTypeInfo` / `GetOperation` reads and Layer 2 managed-reference projection calls:

| File (`tools/cs2gs/Cs2Gs.Translator/`) | Lines | `GetTypeInfo` | `GetOperation` | `MRAExpr` | `MRAArg` | `MRAMethod` | `MRAColl` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `CSharpToGSharpTranslator.Expressions.gs` | 27,946 | 169 | 34 | 15 | 0 | 5 | 1 |
| `CSharpToGSharpTranslator.Invocations.gs` | 14,546 | 90 | 47 | 10 | 10 | 6 | 0 |
| `CSharpToGSharpTranslator.ObliviousContainerStorage.gs` | 11,852 | 54 | 43 | 0 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.Patterns.gs` | 7,618 | 55 | 18 | 4 | 3 | 0 | 2 |
| `CSharpToGSharpTranslator.Statements.gs` | 9,308 | 55 | 6 | 2 | 1 | 0 | 0 |
| `ObliviousNullabilityAnalyzer.gs` | 15,193 | 36 | 16 | 0 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.Nullability.gs` | 12,900 | 12 | 29 | 1 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.Types.gs` | 4,913 | 28 | 3 | 3 | 1 | 1 | 0 |
| `CSharpToGSharpTranslator.Deconstruction.gs` | 5,435 | 15 | 8 | 0 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.Constructors.gs` | 6,294 | 15 | 7 | 1 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.LocalArrayRepairs.gs` | 1,993 | 20 | 2 | 2 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.Analyzers.gs` | 2,721 | 18 | 0 | 0 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.PatternVariables.gs` | 1,808 | 16 | 2 | 6 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.ControlFlow.gs` | 3,257 | 15 | 2 | 0 | 0 | 0 | 0 |
| `CSharpToGSharpTranslator.ObliviousSequenceRepairs.gs` | 1,399 | 11 | 4 | 0 | 0 | 0 | 0 |
| Remaining 8 files (`CSharpTypeMapper.gs`, `GenericStoreBridges.gs`, `IfLet.gs`, `AssignmentNarrowing.gs`, `EmittedNameAllocator.gs`, `Members.gs`, `TranslationContext.gs`, `Analyzers/AnalyzerProjectDetector.gs`) | 15,670 | 27 | 4 | 0 | 0 | 0 | 0 |
| **Total** | **142,853** (23 files) | **636** | **225** | **44** | **15** | **12** | **3** |

*(In the table above, `MRA*` columns include both declarations and call sites; exact declaration vs call-site splits appear in Layer 2.)*

#### Layer 1 — Splintered declaration-storage projection tables

There is **no unified `EmittedLocalTypes` table** on `main` at `32448875d`.
Instead, emitted storage facts for locals, parameters, members, and bindings are scattered across **16+ independent tables** with incompatible value representations (`ITypeSymbol`, `GTypeReference`, `bool`, `HashSet[string]` dotted paths, `SharedCaptureCellInfo`):

| Table | Location | Key -> Value | Scope / Projection family |
| --- | --- | --- | --- |
| `ManagedReferenceArrayProjectedLocalType` | `ManagedReferenceArrayNullableState.gs:56` | `ILocalSymbol -> ITypeSymbol?` | Managed-reference array local projection (`#4525`) |
| `ManagedReferenceArrayProjectedCompositeType` | `ManagedReferenceArrayNullableState.gs:33` | `ExpressionSyntax -> ITypeSymbol?` | Conditional / switch arm projection (`#4525`) |
| `ManagedReferenceArrayProjectedMethodByCall` | `ManagedReferenceArrayNullableState.gs:45` | `ExpressionSyntax -> IMethodSymbol?` | Generic call / ctor projection (`#4525`) |
| `MappedArrayElementByElementType` | `ManagedReferenceArrayNullableState.gs:39` | `ITypeSymbol -> GTypeReference?` | Cached `CSharpTypeMapper` array element shape (`#4556`) |
| `ProjectedBaseIndex` | `ManagedReferenceArrayNullableState.gs:65` | `INamedTypeSymbol -> replacements` | Compilation-wide projected base-type index (`#4525`) |
| `ProjectedCallableParameterType` | `DocumentTranslationState.gs:221` | `IParameterSymbol -> ITypeSymbol` | Lambda parameter projected from delegate `Invoke` |
| `ProjectedQueryBindingType` | `DocumentTranslationState.gs:186` | `ISymbol -> ITypeSymbol` | LINQ query range-variable effective type |
| `EmittedParameterTypes` | `DocumentTranslationState.gs:662` | `IParameterSymbol -> GTypeReference` | Parameter emitted storage (`params` array vs variadic) |
| `EmittedLocalGSharpNullability` | `DocumentTranslationState.gs:495` | `ILocalSymbol -> bool` | ADR-0169 analyzer-API nullable local (`#4356`) |
| `EmittedLocalStorageAcceptsNil` | `DocumentTranslationState.gs:504` | `ILocalSymbol -> bool` | Local emitted storage nil acceptance (`#5561`, `#5605`) |
| `EmittedLocalTypeClauses` | `DocumentTranslationState.gs:521` | `HashSet[ILocalSymbol]` | Locals with an explicit emitted type clause (`#5602`) |
| `NilableOnlyInEmittedGSharpLocals` / `Nodes` | `DocumentTranslationState.gs:540, 545` | `ILocalSymbol` / `SyntaxNode -> bool` | Values `T?` only in emitted G# (`#5582`) |
| `FreshLocalArrayPromotedToNullableElement` | `DocumentTranslationState.gs:356` | `ILocalSymbol -> bool` | Rule (a) fresh 1D local array repair (`#6351`) |
| `EnumerateOnlyNullableElementArrayLocal` | `DocumentTranslationState.gs:360` | `ILocalSymbol -> bool` | Rule (b) enumerate-only local array repair (`#6352`) |
| `SharedCaptureCells` | `DocumentTranslationState.gs:658` | `ISymbol -> SharedCaptureCellInfo` (`ElementType GTypeReference?`) | Lifted `StrongBox[T]` capture storage (`#6053`) |
| `NullableForEachBindings` / `HoistedNullableGuardLocals` / `CollectionElementSlots` / `GSharpNullablePatternReceivers` | `DocumentTranslationState.gs:180, 173, 464, 433` | Mixed (`ISymbol`, `SyntaxNode`, `GExpression`) | `foreach`, guarded pattern hoists, collection slots (`#4612`), pattern receivers (`#4356`) |
| `ObliviousContainerFlow` (`Destinations`, `Inferred`, `LambdaParameters`, `AnonymousShapePositions`, `FrozenParams`) | `CSharpToGSharpTranslator.ObliviousContainerStorage.gs:158-235` | `ISymbol` / `SyntaxNode` / shape key -> dotted position paths | Nested container / sequence storage widening (`#5541`, `#6409`) |
| `ObliviousNullabilityAnalyzer` taint & null-argument graphs | `ObliviousNullabilityAnalyzer.gs` + `Nullability.gs:1731, 2383` | `ISymbol -> bool` (`ShouldPromoteToNullableReference`, `IsTranslatorWidenedDeclaration`) | Declaration top-level `T -> T?` widening (`#1072`, `#2113`, `#5508`) |

#### Layer 2 — Expression-level projection helpers and the false-claim contract flaw

The six `ManagedReferenceArrayProjected*` helpers account for **80 occurrences** (**6 declarations + 74 call sites**) across 9 files at `32448875d`:

| Helper | Declaration | Call sites | Files calling it |
| --- | --- | ---: | ---: |
| `GetManagedReferenceArrayProjectedExpressionType` | `CSharpToGSharpTranslator.Expressions.gs:2103` | 43 | 9 |
| `GetManagedReferenceArrayProjectedArgumentType` | `CSharpToGSharpTranslator.Invocations.gs:6810` | 14 | 4 |
| `TryGetManagedReferenceArrayProjectedMethod` | `CSharpToGSharpTranslator.Invocations.gs:4973` | 11 | 3 |
| `GetManagedReferenceArrayProjectedInitializerType` | `CSharpToGSharpTranslator.Expressions.gs:2045` | 2 | 1 |
| `GetManagedReferenceArrayProjectedCompositeType` | `CSharpToGSharpTranslator.Expressions.gs:2626` | 2 | 1 |
| `GetManagedReferenceArrayProjectedCollectionType` | `CSharpToGSharpTranslator.Patterns.gs:6083` | 2 | 2 |

**Verified contract flaw (still live at `32448875d`).**
Callers treat a non-`nil` return from `GetManagedReferenceArrayProjectedExpressionType` as proof that projection occurred (for example `ValueFitsProjectedBaseTarget` at `CSharpToGSharpTranslator.Invocations.gs:9917`: `return this.GetManagedReferenceArrayProjectedExpressionType(valueExpression) == nil && ...`).
In reality, the contract is broken in **five verified places**:

1. **`GetManagedReferenceArrayProjectedArgumentType` (`CSharpToGSharpTranslator.Invocations.gs:6810-6828`) never returns `nil` for any typed expression.** When `GetManagedReferenceArrayProjectedExpressionType(argument)` returns `nil`, lines `6817-6827` unconditionally fall back to `this.context.GetTypeInfo(argument).Type ?? this.context.GetTypeInfo(argument).ConvertedType` (optionally wrapped via `WithDeclaredNullable`). Callers cannot tell whether the returned `ITypeSymbol` was projected or is the unprojected Roslyn type.
2. **`GetManagedReferenceArrayProjectedExpressionType` array arm (`CSharpToGSharpTranslator.Expressions.gs:2276-2293`) claims a projection for every array with a nullable mapped element.** Its guard is:
   ```gs
   this.ArrayExpressionHasNullableElement(expression) ||
       !SymbolEqualityComparer.IncludeNullability.Equals(array.ElementType, projectedArrayElement)
   ```
   For a C# `string?[]` that was **already** declared with a nullable element in C#, `GetMappedArrayElement` (`CSharpToGSharpTranslator.Patterns.gs:4356-4408`) returns `IsNullable == true`, so `ArrayExpressionHasNullableElement` (`Patterns.gs:4320-4334`) returns `true` even though `SymbolEqualityComparer.IncludeNullability.Equals(array.ElementType, projectedArrayElement)` is `true`. The helper synthesizes and returns a non-`nil` `IArrayTypeSymbol` identical to `array`, falsely reporting a projection.
3. **Collection-expression arm (`CSharpToGSharpTranslator.Expressions.gs:2308-2315`) delegates directly to `GetManagedReferenceArrayProjectedCollectionType` (`CSharpToGSharpTranslator.Patterns.gs:6083-6265`).** That callee returns non-nullable `INamedTypeSymbol` and returns `target` unchanged on every early exit (`Patterns.gs:6088, 6158, 6179, 6187, 6191, 6265`). Consequently, `GetManagedReferenceArrayProjectedExpressionType` returns non-`nil` for *every* `CollectionExpressionSyntax` with an `INamedTypeSymbol` target, even when zero elements were projected.
4. **Anonymous-type member access arm (`CSharpToGSharpTranslator.Expressions.gs:2119-2143`).** Both return paths return `this.ApplyMappedArrayElementShape(anonymousProperty.Type, ...)` unconditionally — non-`nil` even when `ApplyMappedArrayElementShape` returns `anonymousProperty.Type` unchanged.
5. **Source-declared array-returning method arm (`CSharpToGSharpTranslator.Expressions.gs:2414-2442`).** Tests `mappedReturn is ArrayTypeReference && mappedReturn.ElementType.IsNullable == true` without checking whether `returnArray.ElementType` was already declared nullable, returning a non-`nil` array symbol even for an unprojected `string?[] M()`.

> **Progress note (#4570):**
> - Strict delta fixes (PR #6471): all five false-claim arms were fixed ahead of Phase 1 (`Issue4570ProjectedTypeStrictDeltaTests`).
> - Phases 1 & 2: `EffectiveType`, `EffectiveTypeProjectionKind`, `DeclarationTypeView`, `RawRoslynTypeReason`, `ProjectedCallable`, `[EffectiveTypeFunnel]`, audited `TranslationContext.GetRawCSharp*Type` escape hatches, pure inspection-only `CSharpTypeMapper.MapForInspection` / `RunForInspection`, overlay-epoch-versioned `EffectiveTypeResolver` memoization (`SymbolEqualityComparer.IncludeNullability` declaration keys + body-scoped expression caches), migration of all Layer 2 `GetManagedReferenceArrayProjected*` / `GetEffectiveArgumentType` consumer call sites across all 9 translator files, and unification of `ComputeSharedCaptureCellElementType`, `LocalArrayRepairs` element-nullability checks, and `MapInferredLocalDeclarationType` are implemented (covered by `Adr0233EffectiveTypeFunnelTests`).
> - Phase 3 (`GSA0010` live analyzer + atomic burn-down): `EffectiveTypeFunnelAnalyzer.gs` (`GSA0010`, `TranslatorEffectiveTypeFunnelBypass`) is live on `Cs2Gs.Translator.gsproj` with unit tests in `test/InternalAnalyzers.Tests/EffectiveTypeFunnelAnalyzerTests.gs`. All **3,295** raw `GetTypeInfo` / `TypeInfo.Type` / `TypeInfo.ConvertedType` / `IOperation.Type` / raw declaration `.Type`/`.ReturnType` / direct projection-table sites across all **30** files in `tools/cs2gs/Cs2Gs.Translator/` are burned down to **0 `GSA0010` warnings** with zero allowlists and zero suppressions, guarded by `Adr0233EffectiveTypeFunnelMembersTests` (108 pinned `[EffectiveTypeFunnel]` members strictly on `EffectiveTypeResolver`, `DeclarationVisitor`, `ObliviousContainerFlow`, and `TranslationContext`). Closes `#4570`.

#### Layer 3 — The seven distinct projection families and cross-family disagreements

`Cs2Gs.Translator` currently applies seven distinct projection families, each owned by different files and queried with different predicates:

| # | Projection family | Primary owner(s) | Representation | Example mismatch on `main` |
| --- | --- | --- | --- | --- |
| 1 | **Managed-reference array element promotion** (`#4525`, `#4545`) | `Expressions.gs`, `Invocations.gs`, `Patterns.gs`, `ManagedReferenceArrayNullableState.gs`, `CSharpTypeMapper.gs` | `ITypeSymbol` (`NullableAnnotation.Annotated`) + `MapProjectedSignatureType` (`CSharpTypeMapper.gs:982`) | False-claim non-`nil` on plain `string?[]` / collection expressions; ignored by `ComputeSharedCaptureCellElementType`. |
| 2 | **Declaration nullability widening** (`#1072`, `#2113`, `#5508`) | `ObliviousNullabilityAnalyzer.gs`, `Nullability.gs:1731, 2383` | `bool` (`ShouldPromoteToNullableReference`, `IsTranslatorWidenedDeclaration`) | Invisible to `GetManagedReferenceArrayProjectedExpressionType` (so `Expressions.gs` re-checks `IsTranslatorWidenedDeclaration` 17 times separately). |
| 3 | **Oblivious container & sequence storage widening** (`#5541`, `#6409`, `#6264`) | `ObliviousContainerStorage.gs`, `ObliviousSequenceRepairs.gs` | Dotted path sets (`ObliviousPositionSet`) applied to `GTypeReference` | Tracked on `GTypeReference` paths rather than `ITypeSymbol`, forcing `LocalArrayRepairs.gs:544` and `Constructors.gs:4552` to probe `ObliviousValuePositions` / `PromoteObliviousContainerStorage` separately. |
| 4 | **Strictly-local array repairs** (`#6351`, `#6352`) | `LocalArrayRepairs.gs:26, 305, 317` | `Dictionary[ILocalSymbol, bool]` | `GetMappedArrayElement` (`Patterns.gs:4402`) checks rule (a) `IsFreshLocalArrayPromotedToNullableElement`, while `ComputeSharedCaptureCellElementType` (`Constructors.gs:4531`) checks rule (b) `GetEnumerateOnlyNullableElementArrayTargetType`. |
| 5 | **`params` array storage vs variadic element** | `Constructors.gs:1012-1020`, `Types.gs:675-682`, `Nullability.gs` | `EmittedParameterTypes` (`GTypeReference`, wrapped as `ArrayTypeReference(type, 1)`) | Parameter declaration renders variadic `...T`, while body reads/captures use `[]T`; `IsTranslatorWidenedDeclaration` (`Nullability.gs:1733`) explicitly skips variadic carriers. |
| 6 | **Shared capture-cell storage** (`#6053`) | `Constructors.gs:4518-4558`, `DocumentTranslationState.gs:658` | `SharedCaptureCellInfo.ElementType` (`GTypeReference?`) | Re-derives the element type from seven other tables at capture-cell planning time, risking drift from the original declaration (`Statements.gs:812` `MapInferredLocalDeclarationType`). |
| 7 | **ADR-0169 analyzer API type remapping** (`#4356`) | `RoslynAnalyzerApiMap.gs`, `EmittedLocalGSharpNullability` (`DocumentTranslationState.gs:495`), `GSharpNullablePatternReceivers` (`:433`) | `bool` / `HashSet[GExpression]` | A Roslyn value type (`SyntaxToken`) becomes a nullable reference (`SyntaxToken?`) in G# — a shape that **cannot** be represented by `ITypeSymbol.WithNullableAnnotation` alone (`WithNullableAnnotation` on a non-`Nullable<T>` struct does not turn it into a reference `T?`). |

## Decision

Introduce a single canonical **Effective Type Funnel** (`EffectiveTypeResolver` returning an `EffectiveType` value) in `Cs2Gs.Translator`, composed cleanly on top of [ADR-0193](0193-nullability-queries-are-type-level-and-funnelled.md) Phase 5's `NullabilityImportAdapter`, and enforce its use across `Cs2Gs.Translator` with a live G# compiler analyzer (**`GSA0010`**) in `src/Analyzers/InternalAnalyzers`.

### D1 — Canonical `EffectiveType` representation and `EffectiveTypeResolver` API

Replace ad-hoc `ITypeSymbol?` returns (where `nil` conflated *"no Roslyn type"* with *"not projected"*) with an explicit immutable value record that carries both the raw Roslyn type and the effective projected type together with structured provenance:

```gs
package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp.Syntax
import System

@Flags
internal enum EffectiveTypeProjectionKind {
    None = 0
    ManagedReferenceArrayElement = 1 << 0
    DeclarationNullabilityWidening = 1 << 1
    ObliviousContainerStorage = 1 << 2
    LocalArrayRepair = 1 << 3
    ParamsArrayStorage = 1 << 4
    SharedCaptureCell = 1 << 5
    AnalyzerApiRemapping = 1 << 6
    ProjectedCallableSignature = 1 << 7
}

internal struct EffectiveType {
    /// Roslyn's unprojected natural type (from GetTypeInfo.Type / symbol declaration), or nil
    /// for target-typed expressions (e.g., `[1, 2]`, `new()`, bare `null`, lambdas, method groups).
    prop RawRoslynType ITypeSymbol? { get; }

    /// Unprojected Roslyn baseline for strict-delta comparison:
    /// - For natural expression/declaration queries (`GetExpressionType`, `GetArgumentType`,
    ///   `GetDeclarationType`): `RawRoslynType ?? rawConvertedType` (the natural type when present,
    ///   otherwise Roslyn's unprojected converted target for target-typed expressions).
    /// - For converted-target queries (`GetConvertedType`): Roslyn's unprojected `ConvertedType`
    ///   (e.g., `long` for `long x = 1`, while `RawRoslynType` retains the natural type `int`).
    prop BaselineRoslynType ITypeSymbol? { get; }

    /// Effective Roslyn-domain type after all Roslyn-representable projections
    /// (managed-reference array element, declaration widening, container/local array
    /// nullability, projected callable/query/pattern bindings). Equal to BaselineRoslynType
    /// when no Roslyn-domain projection applies.
    prop EffectiveRoslynType ITypeSymbol? { get; }

    /// Exact emitted G# type reference when already materialized or when a projection
    /// cannot be expressed as a Roslyn ITypeSymbol (e.g., ADR-0169 `SyntaxToken -> SyntaxToken?`,
    /// `params` array storage, `SharedCaptureCells` element type, or nested `ObliviousPositionSet`
    /// paths on GTypeReference). Materialized lazily via an inspection-only mapper without
    /// mutating imports or anonymous-type registration state (#4556) until emission.
    prop EmittedGSharpType GTypeReference? { get; }

    /// Bitmask of every projection family that actually changed the type relative to
    /// BaselineRoslynType. Guaranteed to be `None` when the effective type equals BaselineRoslynType
    /// with no G#-only structural delta.
    prop ProjectionKinds EffectiveTypeProjectionKind { get; }

    /// True if and only if at least one projection family changed the type relative to
    /// BaselineRoslynType (structurally impossible to set on an unchanged `string?[]` or
    /// unprojected `List<int> xs = [1, 2]` collection expression).
    prop WasProjected bool -> this.ProjectionKinds != EffectiveTypeProjectionKind.None

    /// Convenience queries so consumers do not re-derive common predicates.
    prop AcceptsNilInEmittedGSharp bool { get; }
    prop ElementAcceptsNilInEmittedGSharp bool { get; }
}
```

#### Structural fix for the false-claim contract flaw

`EffectiveType` construction goes through a single factory `EffectiveType.Create(raw, baseline, effectiveRoslyn, emittedGSharp, candidateKinds)` — where `baseline` is `raw ?? rawConvertedType` for natural expression/declaration queries and `rawConvertedType` for `GetConvertedType` (so an unchanged conversion like `long x = 1` compares `long` against `baseline = long` while preserving `raw = int`) — that enforces the **strict delta invariant** by normalizing Roslyn-domain and G#-only flags **independently** (so mixed-family candidates such as `DeclarationNullabilityWidening | SharedCaptureCell` cannot leak stale flags):

- **Roslyn-domain subset** (`ManagedReferenceArrayElement`, `DeclarationNullabilityWidening`, `LocalArrayRepair`, `ProjectedCallableSignature`, plus Roslyn-representable `ObliviousContainerStorage` contributions): compare `baseline` and `effectiveRoslyn` using `SymbolEqualityComparer.IncludeNullability`. Whenever they are equal, strip every Roslyn-domain-only flag (and clear the Roslyn-domain contribution of `ObliviousContainerStorage`) — regardless of whether G#-only flags are also present.
- **G#-only structural subset** (`AnalyzerApiRemapping`, `ParamsArrayStorage`, `SharedCaptureCell`, plus G#-only nested `ObliviousContainerStorage` paths not representable on `baseline`): retain each G#-only flag (and the G#-only contribution of `ObliviousContainerStorage`) only when `emittedGSharp` differs structurally from the unprojected inspection-only mapping of `baseline`; otherwise strip them. The shared `ObliviousContainerStorage` flag survives if and only if *either* its Roslyn-representable contribution or its G#-only structural contribution produces an actual delta (stripping it for a no-op candidate on an already-nullable `List<string?>`).
- Consequently, `string?[]`, unprojected target-typed `List<int> xs = [1, 2]` (`raw == nil`, `baseline == List<int>`), unprojected implicit conversions like `long x = 1` under `GetConvertedType` (`raw == int`, `baseline == long`), no-op oblivious-storage candidates on `List<string?>`, unprojected anonymous-type members, unprojected `string?[] M()` calls, and mixed-family no-op compositions all produce `ProjectionKinds == None` and `WasProjected == false` — closing all five verified false-claim arms by construction.

#### `EffectiveTypeResolver` entry points

`EffectiveTypeResolver` (owned per `DeclarationVisitor` / `DocumentTranslationState`) exposes a small, complete query surface:

| Entry point | Question answered | Replaces |
| --- | --- | --- |
| `GetDeclarationType(ISymbol symbol, DeclarationTypeView view = Storage)` | Effective G# storage/contract type of a local, parameter (`Storage` = `[]T` for `params`, `Signature` = `...T`), field, property, event, range variable, captured cell, or **`IMethodSymbol` effective declared return type** (used by `MapReturnType` at `CSharpToGSharpTranslator.Constructors.gs:1149` even for uncalled methods, and shared with `GetProjectedCallable` at call sites). | Direct reads of `EmittedParameterTypes`, `ManagedReferenceArrayProjectedLocalType`, `EmittedLocalStorageAcceptsNil`, `EmittedLocalGSharpNullability`, `ProjectedCallableParameterType`, `ProjectedQueryBindingType`, `SharedCaptureCells`, `FreshLocalArrayPromotedToNullableElement`, `EnumerateOnlyNullableElementArrayLocal`, `IsTranslatorWidenedDeclaration`, `ObliviousContainerFlow`, and raw declaration `.Type` / `IMethodSymbol.ReturnType` reads. |
| `GetExpressionType(ExpressionSyntax expression)` | Effective value type of an expression in emitted G# (the natural type of the expression itself). | `GetManagedReferenceArrayProjectedExpressionType`, raw `GetTypeInfo(expr).Type`, `IOperation.Type`, `ArrayExpressionHasNullableElement`, `ObliviousValuePositions` top-level/element checks. |
| `GetConvertedType(ExpressionSyntax expression)` | Effective target/converted type when Roslyn converts `expression` (e.g., `CollectionExpressionSyntax`, implicit array, target-typed `new()`, lambda/method-group target). | Raw `GetTypeInfo(expr).ConvertedType`, `GetManagedReferenceArrayProjectedCollectionType`. |
| `GetArgumentType(ExpressionSyntax argument)` | Effective value type of a call/collection/assignment argument (always returns `EffectiveType` with honest `WasProjected`; never conflates fallback with projection). | `GetManagedReferenceArrayProjectedArgumentType`. |
| `GetProjectedCallable(ExpressionSyntax call)` | Returns a `ProjectedCallable` value (`ProjectedMethod IMethodSymbol?`, `EffectiveReturnType EffectiveType`, `EffectiveParameterTypes`, `WasProjected bool`) for an invocation or object creation after managed-reference and receiver projection. | `TryGetManagedReferenceArrayProjectedMethod` and raw `IMethodSymbol.ReturnType` / `IParameterSymbol.Type` reads on call results. |
| `GetRawCSharpExpressionType(SyntaxNode, RawRoslynTypeReason)` / `GetRawCSharpConvertedType(...)` / `GetRawCSharpDeclarationType(ISymbol, RawRoslynTypeReason)` / `GetRawCSharpOperationType(IOperation, RawRoslynTypeReason)` | Audited escape hatches returning `ITypeSymbol?` directly (never raw `TypeInfo`) when a pass genuinely needs pre-translation C# semantics (analogous to ADR-0193's `FromClrTypeWithoutNullability`). | Unaudited `GetTypeInfo(...).Type/.ConvertedType`, `IOperation.Type`, and raw symbol `.Type`/`.ReturnType` reads. |

### D2 — Compositional semantics across syntactic shapes

`EffectiveTypeResolver` defines **one** recursive composition over expression syntax, applying the seven projection families in a fixed, deterministic order so families compose instead of competing:

1. **Base Roslyn type** (`raw`): read once via the funnel's internal `[EffectiveTypeFunnel]` helper (`GetTypeInfo` / `GetOperation` / symbol declaration type), with declared nullability classified exclusively via `NullabilityImportAdapter` (D4).
2. **Declaration-level storage overlays** (for identifiers, member reads, range variables, pattern/foreach/deconstruction bindings):
   - Apply declaration nullability widening (`#1072`/`#2113`/`#5508`), oblivious container/sequence positions (`#5541`/`#6409`), strictly-local array repairs (`#6351`/`#6352`), managed-reference local/callable/query/base-type projection (`#4525`), `params` storage vs signature view, shared capture cell element type (`#6053`), and ADR-0169 analyzer API remapping (`#4356`).
3. **Syntactic composition rules**:

| Syntactic shape | Compositional rule in `EffectiveTypeResolver` |
| --- | --- |
| Parentheses `(e)` | Transparent: delegates to `GetExpressionType(e)`. |
| Postfix null-forgiving `e!` | Takes `GetExpressionType(e)`, strips top-level declared nullability via `NullabilityImportAdapter.WithDeclaredNonNull` (and clears top-level `IsNullable` on `EmittedGSharpType` if materialized), and re-runs `EffectiveType.Create` against `e!`'s own raw Roslyn type so only projection deltas that actually remain (such as inner/element projections) stay in `ProjectionKinds` and `WasProjected`. If `e` was widened only from `T` to `T?`, `e!` restores `T` matching its raw Roslyn type and reports `WasProjected == false`. |
| Identifier (`local`, `param`, `field`, `prop`, `rangeVar`, `patternVar`, `foreachVar`) | Looks up the shared declaration storage via `GetDeclarationType(symbol, DeclarationTypeView.Storage)` (plus implicit-`this` projected base-type substitution when `HasProjectedBaseType(enclosingType)`), and then applies proven G# use-site flow narrowing (`IsGSharpFlowNarrowedLocal`, `CSharpToGSharpTranslator.Expressions.gs:15092`; e.g., a guarded parameter read in `tools/cs2gs/Cs2Gs.Tests/Issue5609AuthorSuppressionTests.gs:64-67`) so reads inside an active null guard accurately report `AcceptsNilInEmittedGSharp == false` while unnarrowed reads match declaration storage identically. |
| Array creation / implicit array / array-typed expression | Computes effective element type from initializer elements + `CSharpTypeMapper` element mapping + `ObliviousContainerFlow` + `LocalArrayRepairs` + managed-reference element promotion; sets `WasProjected` only when the resulting element/array differs from `raw`. |
| Collection expression `[e1, ..e2]` | Resolves the unprojected converted-target baseline (`baseline = rawConvertedType`, e.g. `List<int>` for `List<int> xs = [1, 2]` where `RawRoslynType == nil`), collects element `GetArgumentType` / spread element `EffectiveType`, projects target type parameters, and runs `EffectiveType.Create(raw: nil, baseline, ...)` so `WasProjected` is `true` only when the projected target differs from `baseline` (`SymbolEqualityComparer.IncludeNullability`). |
| Element access `a[i]` / conditional `a?[i]` | Reads `GetExpressionType(a)`. For `IArrayTypeSymbol`, returns the projected element type (lifted for `?[i]`); for named indexers, substitutes through the projected receiver type. |
| Member access `r.M` / conditional `r?.M` | Reads `GetExpressionType(r)` (including anonymous-type shapes and ADR-0169 remapped members), resolves `M` on the projected receiver, substitutes containing type parameters, and lifts top-level nullability for `?.`. |
| Invocation `r.M(args)` & object creation `new T(args)` | Resolves `GetProjectedCallable(call)`: covers `Enumerable`/`Queryable` generic return propagation, non-generic methods on projected receivers, source-declared array-returning methods (with strict delta check!), projected generic methods/constructors, and projected delegate invocations. |
| `await expr` | Reads `GetExpressionType(expr)`; for `Task[T]` / `ValueTask[T]`, unwraps `GetEffectiveTypeArgument(..., 0)` preserving inner projections and `ObliviousContainerFlow` awaited-return positions. |
| Conditional `c ? a : b` & `switch` expression | Recursively calls `GetExpressionType` on each arm, computes the common projected type (handling `null` arms and composite destination compatibility), and marks `WasProjected` only when the joined result differs from `raw`. |
| Null-coalescing `a ?? b` | Composes `GetExpressionType(a)` and `GetExpressionType(b)`: strips top-level nullability from `a` while preserving inner/element projections, and takes top-level nullability from `b` (matching `gsc`'s ADR-0193 `CoalesceReferenceNullability`). |
| Cast `(T)e` / `e as T` | Uses the cast target's effective type (applying `As` nullable lifting), preserving nested projection only where the cast target accepts it. |
| Deconstruction `(a, b) = e` & pattern bindings (`is T x`, recursive/positional/slice patterns) | Registers each bound `ILocalSymbol`'s declaration `EffectiveType` directly from `GetExpressionType(scrutinee)` / `GetExpressionType(right)` and projected `Deconstruct`/tuple/member/slice element types, eliminating separate `PatternVariables.gs` re-derivation. |
| LINQ query clauses (`from`, `let`, `select`, `join`, `group`) | Records each `IRangeVariableSymbol`'s `EffectiveType` from `GetExpressionType(source/expr)`, read uniformly through `GetDeclarationType(rangeVariable)`. |
| Lambdas & method groups | Derives parameter `EffectiveType` from the projected target delegate `Invoke` signature (`GetConvertedType` / `GetProjectedCallable`), and derives return `EffectiveType` from the joined `GetExpressionType` of return expressions. |

### D3 — Memoization, lifetime, and re-entrancy discipline

To prevent `#5962`-class superlinear re-walks and maintain deterministic compilation output:

1. **Positive AND negative caching with nullability- and view-aware keys.** `EffectiveTypeResolver` caches **every** completed `GetDeclarationType(symbol, view)` and `GetExpressionType(expr)` result — including `WasProjected == false` results. Declaration results are keyed by `(symbol, view)` comparing `symbol` with **`SymbolEqualityComparer.IncludeNullability`** (not `Default`, because constructed members such as `Box<string>.Value` and `Box<string?>.Value` differ only in type-argument nullability and must retain independent contracts, as pinned by `tools/cs2gs/Cs2Gs.Tests/Issue4726RefAliasNullabilityTests.gs:2349-2365`) and `DeclarationTypeView` by value (or using separate per-view maps) so a `params` symbol queried under `Signature` (`...T`) and `Storage` (`[]T`) never aliases or becomes query-order dependent. Expression results are keyed by `ReferenceEqualityComparer.Instance` on syntax nodes. Within a stable overlay epoch, repeated queries over the same expression or local resolve in $O(1)$ without re-running expression projection.
2. **Explicit cache lifetimes:**
   - *Compilation-scoped pre-pass inputs* (`ObliviousNullabilityAnalyzer`, `ObliviousContainerFlow`, `ProjectedBaseCompilationIndex`): immutable/sealed once computed per compilation; `EffectiveTypeResolver` treats them as read-only inputs.
   - *Document-scoped declaration cache*: cleared on document exit; holds cross-body member/parameter/type declaration `EffectiveType` entries keyed by `(symbol, view)`.
   - *Body-scoped expression & local cache*: allocated/cleared when entering/leaving each method/accessor/constructor/top-level body scope (`CurrentBodyScope`), bounding peak memory on large generated files and preventing cross-body retention.
3. **Overlay mutation versioning and scoped invalidation.** Dynamic projection overlays can be installed, updated, and removed *during* a single body's translation — `tools/cs2gs/Cs2Gs.Tests/Issue5962ProjectionAliasTests.gs:138-189` (`RawTerminal_RechecksBoundaryValuesWithoutChangingKeys`) requires the same expression to reflect updates and removal of `ProjectedQueryBindingType` and `ManagedReferenceArrayProjectedLocalType` entries, and `CSharpToGSharpTranslator.Types.gs:642, 422` installs and removes `ProjectedCallableParameterType` around lambda bodies. Speculative-call rollback alone does not cover these mutations. Therefore:
   - Every dynamic overlay mutation (installing, updating, or removing a local, query-binding, lambda-parameter, or capture-cell overlay) flows exclusively through `EffectiveTypeResolver` mutation/scoped-frame APIs (never raw dictionary writes).
   - `EffectiveTypeResolver` maintains a monotonic **overlay epoch** (and/or lexical overlay stack with per-symbol dependency invalidation): any overlay write or scope-exit removal bumps the epoch (or invalidates affected cached entries), so re-querying the same expression immediately reflects overlay changes while repeated queries within a stable epoch remain $O(1)$.
4. **Transactional speculative scopes.** When resolving a cyclic or speculative generic call projection (`GetProjectedCallable`), `EffectiveTypeResolver` opens a nested speculative transaction (replacing `ManagedReferenceArrayProjectedCallsInProgress`, `ManagedReferenceArrayProjectionParentByCall`, and `ManagedReferenceArrayProjectionChildrenByCall`). Any cycle hits an in-progress guard and returns `raw` (`WasProjected = false`) without committing; if a speculative receiver projection fails, only that transaction's speculative entries roll back cleanly and restore the prior overlay epoch.
5. **Pure inspection-only queries (no import-tracking or anonymous-shape registration side effects).** Reading `EffectiveType` must never mutate `CSharpTypeMapper.ShortenedNamespaces`, `anonymousTypeRegistry`, `declaredAnonymousShapes`, or `pendingAnonymousDataClasses`. Because `MapWithoutImportTracking` (`CSharpTypeMapper.gs:379-385`) suppresses import tracking only — `Map` still invokes `GetOrCreateAnonymousDataClass` (`CSharpTypeMapper.gs:2029-2030`), which registers the shape and appends to `pendingAnonymousDataClasses` (`CSharpTypeMapper.gs:1543-1548`) — `EffectiveTypeResolver` requires an **inspection-only mapping mode** (suppressing both import tracking and anonymous data-class registration) when materializing `EmittedGSharpType`, deferring import recording and anonymous declaration emission until an emission site actually prints the type (`#4556`).
6. **Determinism.** No cache iteration order ever affects emitted names, metadata order, or diagnostics.

### D4 — Composition with ADR-0193 Phase 5 (`NullabilityImportAdapter` / `GSA0009`)

ADR-0193 Phase 5 (`1e11c3349`) established `NullabilityImportAdapter` and live analyzer `GSA0009` in `Cs2Gs.Translator.gsproj` (35 pinned `[NullabilityImportAdapterMember]` members, zero `GSA0009` diagnostics or suppressions).
`EffectiveTypeResolver` **composes cleanly above** `NullabilityImportAdapter` with a strict layer boundary:

```text
  Cs2Gs.Translator consumers (Expressions, Invocations, Statements, Patterns, ...)
        │   enforced by GSA0010 (this ADR)
        ▼
  EffectiveTypeResolver  (computes EffectiveType across all 7 projection families)
        │   enforced by GSA0009 (ADR-0193 Phase 5)
        ▼
  NullabilityImportAdapter  (single Roslyn NullableAnnotation <-> NullabilityImportRule choke point)
        │
        ▼
  Roslyn SemanticModel / ITypeSymbol  +  GSharp.Core.CodeAnalysis.Symbols.NullabilityImportRule
```

- `EffectiveTypeResolver` is **not** exempt from `GSA0009`. Every declared-nullability query (`IsDeclaredNullable`, `IsElementDeclaredNullable`, `IsFlowNullable`, etc.) and every Roslyn symbol nullability transform (`WithDeclaredNullable`, `WithDeclaredNonNull`, `CreateArrayTypeSymbol`, `ConstructWithArgumentNullability`, `GetEffectiveTypeArgument`, etc.) inside `EffectiveTypeResolver` calls `NullabilityImportAdapter`.
- `NullabilityImportAdapter` remains focused exclusively on *interpreting Roslyn nullability annotations and applying `NullabilityImportRule`*. It gains zero knowledge of translator projection families.
- `EffectiveTypeResolver` owns *what G# type a symbol or expression actually has after translator projections*. The two analyzers (`GSA0009` and `GSA0010`) police orthogonal invariants and never overlap in exemptions.

### D5 — Enforcement (`GSA0010`) in `src/Analyzers/InternalAnalyzers`

Following the exact architecture of `GSA0007`, `GSA0008`, and `GSA0009` (`src/Analyzers/InternalAnalyzers/NullabilityImportAdapterAnalyzer.gs`), add a live G# compiler analyzer **`EffectiveTypeFunnelAnalyzer.gs`** reporting **`GSA0010`** (`TranslatorEffectiveTypeFunnelBypass`).
`tools/cs2gs/Cs2Gs.Translator/Cs2Gs.Translator.gsproj` already references `InternalAnalyzers.gsproj` via `OutputItemType="GsharpCodeAnalyzer"`, and the repository builds with `TreatWarningsAsErrors`, so any bypass fails every local and CI build immediately.

Confirmed unused diagnostic ID at `32448875d`: `DiagnosticDescriptors.gs` and `AnalyzerReleases.Unshipped.md` currently define `GSA0004`–`GSA0009`; **`GSA0010`** is the next free ID.

#### What `GSA0010` reports in `Cs2Gs.Translator.*`

Inside any symbol in namespace `Cs2Gs.Translator` (or its sub-namespaces) whose owning member does **not** carry `[EffectiveTypeFunnel(reason)]`:

1. **Direct Roslyn `TypeInfo` doors:** any invocation (static or reduced extension-method form) or method-group reference to `Microsoft.CodeAnalysis.ModelExtensions.GetTypeInfo`, `Microsoft.CodeAnalysis.CSharp.CSharpExtensions.GetTypeInfo` (the extension-method owners to which `SemanticModel.GetTypeInfo(...)` calls actually bind), or `Cs2Gs.Translator.TranslationContext.GetTypeInfo`, and any read of `Microsoft.CodeAnalysis.TypeInfo.Type` or `Microsoft.CodeAnalysis.TypeInfo.ConvertedType`.
2. **Direct `IOperation.Type` reads:** any property read of `Microsoft.CodeAnalysis.IOperation.Type` (including through derived `I*Operation` interfaces such as `IConversionOperation`, `ICollectionExpressionOperation`, `IArrayCreationOperation`). *(Subject to Open Question 2.)*
3. **Direct raw declaration-symbol type reads:** any property read of `ILocalSymbol.Type`, `IParameterSymbol.Type`, `IFieldSymbol.Type`, `IPropertySymbol.Type`, `IEventSymbol.Type`, or `IMethodSymbol.ReturnType` — the Roslyn declaration types that Layer 1 storage projections can widen or remap (for example, `MapInferredLocalDeclarationType` mapping `local.Type` directly in `CSharpToGSharpTranslator.Statements.gs:821-825`). Consumers instead read `GetDeclarationType(symbol, view)` or `GetProjectedCallable(call).EffectiveReturnType` / `.EffectiveParameterTypes` (returning `EffectiveType` rather than forcing callers to inspect raw `IMethodSymbol.ReturnType` on a projected symbol). Roslyn type-structure inspection on an already-resolved `ITypeSymbol` (such as `IArrayTypeSymbol.ElementType` or `INamedTypeSymbol.TypeArguments`) remains allowed.
4. **Direct projection-table bypasses:** any read or write of internal raw projection state outside the funnel — `ManagedReferenceArrayNullableState` tables, `DocumentTranslationState.ProjectedCallableParameterType`, `ProjectedQueryBindingType`, `EmittedParameterTypes`, `EmittedLocalStorageAcceptsNil`, `EmittedLocalGSharpNullability`, `FreshLocalArrayPromotedToNullableElement`, `EnumerateOnlyNullableElementArrayLocal`, `ObliviousContainerFlow` position maps, and `NilableOnlyInEmittedGSharpLocals`/`Nodes`.
5. **Named direct-`ITypeSymbol` escape hatches:** `TranslationContext.GetRawCSharpExpressionType(SyntaxNode, RawRoslynTypeReason)`, `GetRawCSharpConvertedType(SyntaxNode, RawRoslynTypeReason)`, `GetRawCSharpDeclarationType(ISymbol, RawRoslynTypeReason)`, and `GetRawCSharpOperationType(IOperation, RawRoslynTypeReason)` are `[EffectiveTypeFunnel]` members returning `ITypeSymbol?` directly — **never** `Microsoft.CodeAnalysis.TypeInfo` — so rules 1–3 hold unconditionally outside attributed members without any contradiction or `TypeInfo` forwarding loophole. Each call requires a `RawRoslynTypeReason` enum argument (`OverloadResolution`, `CSharpConversionClassification`, `SyntaxDispatch`, `CoverageInventory`, `DiagnosticReporting`, `InteropMetadata`, `PrePassAnalysis`), mirroring ADR-0193's `FromClrTypeWithoutNullability(Type, NullabilityFreeReason)`. Every non-funnel raw read must state why C#'s unprojected type — not G#'s emitted type — is the right answer.

#### Exemption and anti-regression rules (matching `GSA0007`–`GSA0009`)

- **Per-member exemptions only — never per-type.** `[EffectiveTypeFunnel(reason)]` marks individual methods/properties inside `EffectiveTypeResolver` (and the sealed pre-pass builders, per Open Question 4). Unmarked members on the same class remain checked.
- **Zero path allowlists, zero unfinished-file lists, zero suppressions.** No `#pragma warning disable GSA0010` or `@SuppressDiagnostic("GSA0010")` is permitted in `Cs2Gs.Translator`.
- **Pinned member-list test.** Mirroring `Adr0193NullabilityImportAdapterMembersTests`, a `Cs2Gs.Tests` guard enumerates every `[EffectiveTypeFunnel]` member via reflection and fails if an unreviewed exemption is added, and parses `tools/cs2gs/Cs2Gs.Translator` through `DiagnosticSuppressionMap` to confirm zero `GSA0010` suppressions.
- **N-1 compatibility.** `EffectiveTypeFunnelAnalyzer.gs` is written against the pinned `GSharp.Core` analyzer API (`GSharpDiagnosticAnalyzer`, `RegisterBoundBodyAction`, `RegisterSymbolAction`), obeying the `CONTRIBUTING.md` N-1 rule.

### D6 — Phased Implementation Plan

Three sequentially landable, green PRs (matching ADR-0193's phased discipline):

#### Phase 1 — `EffectiveType` value type, false-claim bug fix, and differential agreement test

- Add `EffectiveType`, `EffectiveTypeProjectionKind`, `DeclarationTypeView`, `RawRoslynTypeReason`, and the initial `EffectiveTypeResolver` facade in `tools/cs2gs/Cs2Gs.Translator/`.
- Fix all **five** verified false-claim / never-null arms in `GetManagedReferenceArrayProjectedExpressionType`, `GetManagedReferenceArrayProjectedArgumentType`, and `GetManagedReferenceArrayProjectedCollectionType` by routing them through `EffectiveType.Create`'s strict delta invariant.
- Add a focused **differential agreement test suite** in `tools/cs2gs/Cs2Gs.Tests/` asserting that:
  - Plain C# `string?[]`, unprojected collection expressions `List<int> xs = [1, 2]`, unprojected implicit conversions (`long x = 1` via `GetConvertedType`), no-op `ObliviousContainerStorage` candidates on an already-nullable `List<string?>`, unprojected anonymous-type members, and unprojected `string?[] M()` report `WasProjected == false`.
  - For every one of the 7 projection families (and cross-family combinations such as a captured `params` parameter, a captured local array repair, a managed-reference array in an oblivious container, and an ADR-0169 remapped `SyntaxToken` local), `GetDeclarationType(symbol)` and `GetExpressionType(identifierUse)` produce identical `EffectiveType` results at unnarrowed reads, while guarded reads (`tools/cs2gs/Cs2Gs.Tests/Issue5609AuthorSuppressionTests.gs:64-67`) reflect G# flow narrowing (`AcceptsNilInEmittedGSharp == false`) without mutating the declaration's nullable storage.
  - Per ADR-0154, each regression test is witnessed RED against `32448875d` before the fix and GREEN after.
- No analyzer yet (`GSA0010` lands in Phase 3 once consumers are ready for atomic migration).

#### Phase 2 — Unify Layer 1 tables & Layer 2 helpers behind `EffectiveTypeResolver` + memoization

- Move the 16+ splintered Layer 1 declaration-storage tables and the 6 Layer 2 `ManagedReferenceArrayProjected*` helpers behind `EffectiveTypeResolver` as private/funnel-internal state.
- Replace ad-hoc multi-table stitches (including `ComputeSharedCaptureCellElementType` at `Constructors.gs:4518`, `LocalArrayRepairs.gs:540-550`, and `MapInferredLocalDeclarationType` at `Statements.gs:812`) with single `EffectiveTypeResolver` queries.
- Enable body-scoped positive + negative memoization and transactional speculative scopes (D3).
- Validate:
  - Full `Cs2Gs.Tests` (including `LargeScalarAliases` from `#5962`, measuring and recording before/after allocated bytes on 128/256/512 links and switch hubs).
  - Container inner-nullability invariance cases from `#6264`.
  - Byte-identical or strictly improved translated output on `cs2gs-corpus`.

#### Phase 3 — Add `GSA0010` and atomic consumer migration across `Cs2Gs.Translator`

- Add `GSA0010` (`TranslatorEffectiveTypeFunnelBypass`) to `src/Analyzers/InternalAnalyzers/DiagnosticDescriptors.gs`, `AnalyzerReleases.Unshipped.md`, and `EffectiveTypeFunnelAnalyzer.gs`, with unit tests in `test/InternalAnalyzers.Tests/EffectiveTypeFunnelAnalyzerTests.gs` (including historical regression witnesses from PR `#4545`, `#6053`, and `#6264`).
- Add `[EffectiveTypeFunnel(reason)]` and the direct `ITypeSymbol?`-returning escape hatches (`GetRawCSharpExpressionType`, `GetRawCSharpConvertedType`, `GetRawCSharpDeclarationType`, `GetRawCSharpOperationType`), and migrate every remaining raw `GetTypeInfo` / `IOperation.Type` / declaration-symbol `.Type`/`.ReturnType` / projection-table consumer across `Cs2Gs.Translator` atomically in one PR (mirroring ADR-0193 Phase 3 and Phase 5).
- Add `Adr0233EffectiveTypeFunnelMembersTests` pinning every `[EffectiveTypeFunnel]` member and asserting zero `GSA0010` suppressions.
- Validate with full `Cs2Gs.Tests`, `InternalAnalyzers.Tests`, `cs2gs-corpus`, and a `cs2gs-apps-nightly` run verifying zero regressions across all banked applications in `tools/cs2gs/apps-nightly-banked.json`.

## Open Questions for Maintainer Approval

1. **`EffectiveType` representation (`ITypeSymbol` vs `GTypeReference` vs dual).**
   - *Option A (`ITypeSymbol`-only):* simpler, but cannot represent ADR-0169 `SyntaxToken -> SyntaxToken?` (a Roslyn struct mapped to a nullable G# reference), `params` storage vs variadic spelling, or nested `ObliviousContainerFlow` `GTypeReference` positions without re-attaching side tables.
   - *Option B (`GTypeReference`-only):* exact for emission, but loses Roslyn symbol identity needed by generic inference, overload/conversion checks, and `SymbolEqualityComparer.IncludeNullability` delta checks, and risks triggering `CSharpTypeMapper` import-tracking side effects (`#4556`).
   - *Option C (Dual `(ITypeSymbol? EffectiveRoslynType, GTypeReference? EmittedGSharpType)` with lazy inspection-only `GTypeReference` materialization suppressing import tracking and anonymous-shape registration — **recommended**):* preserves exact Roslyn semantics for inference/delta checks while representing every G#-only projection cleanly in one value without side tables.
2. **`GSA0010` door scope (`IOperation.Type` and flow-only `GetTypeInfo` reads).**
   - Should `GSA0010` gate `IOperation.Type` reads (~31 syntactic sites across 6 files) alongside `GetTypeInfo(...).Type/.ConvertedType` from Day 1? (**Recommended: yes**, because `ICollectionExpressionOperation.Type` and `IConversionOperation.Type` are already used as fallback doors, e.g. `Expressions.gs:2312`.)
   - Should the 13 flow-only `NullabilityImportAdapter.IsFlow*(context.GetTypeInfo(expr))` calls move to `NullabilityImportAdapter.IsFlow*(context, expr)` (or `EffectiveTypeResolver.GetFlowNullability(expr)`) so `GetTypeInfo` itself is a single uniform forbidden door with zero call-shape special cases in `GSA0010`? (**Recommended: yes**, matching `GSA0007`'s door-first rule.)
3. **Diagnostic ID confirmation.**
   - Confirm **`GSA0010`** as the descriptor ID in `src/Analyzers/InternalAnalyzers/DiagnosticDescriptors.gs` and `AnalyzerReleases.Unshipped.md` (verified next free ID after `GSA0009` on `32448875d`).
4. **Pre-pass exemption boundary (`ObliviousNullabilityAnalyzer.gs` and `ObliviousContainerStorage.gs`).**
   - Those two whole-compilation fixpoint analyzers run *before* document translation to produce the sealed input tables that `EffectiveTypeResolver` reads (36 and 54 `GetTypeInfo` calls respectively). Should their Roslyn-reading helper methods carry per-member `[EffectiveTypeFunnel("Whole-compilation pre-pass feeding EffectiveTypeResolver")]` attributes (pinned by the member-list test, keeping zero namespace/file allowlists), or should they read raw Roslyn types through `GetRawCSharp*Type(..., RawRoslynTypeReason.PrePassAnalysis)`? (**Recommended:** `GetRawCSharp*Type` with `PrePassAnalysis` where raw C# types are genuinely intended, and `[EffectiveTypeFunnel]` only on members that build/read projected effective types, keeping the attributed set minimal.)

## Consequences

### Positive

- **Eliminates the PR #4545 defect class structurally.** A consumer can no longer silently read Roslyn's unprojected `GetTypeInfo(...).Type` or forget one of seven projection families without triggering a build-failing `GSA0010` error.
- **Fixes the false-claim bug by construction.** `EffectiveType.WasProjected` is backed by a strict delta invariant, eliminating false positives on `string?[]`, collection expressions, anonymous members, and array-returning methods.
- **Unblocks `#6264` container inner-nullability invariance fixes.** Declaration sites and expression/initializer sites consult the exact same `EffectiveTypeResolver`, preventing `[]object` vs `[]object?` and nested-container disagreements.
- **Closes the uncached expression/non-array-local projection gap.** Positive and negative body-scoped memoization (versioned by overlay epoch) avoids repeated expression-projection recomputation across consumers and is benchmarked directly against `#5962`'s allocation suite.
- **Zero overlap with ADR-0193 `GSA0009`.** `EffectiveTypeResolver` builds cleanly on `NullabilityImportAdapter` without re-exposing `NullableAnnotation` or `ClrNullabilityState`.

### Negative

- **Phase 3 is a large, atomic PR.** Migrating ~636 `GetTypeInfo` sites and ~225 `GetOperation` consumers across 23 files in `Cs2Gs.Translator` touches nearly every translator partial file and should not run concurrently with other broad `cs2gs` refactors (same trade-off as ADR-0193 Phase 3 and Phase 5).
- **Dual `EffectiveType` representation adds a small abstraction layer** between Roslyn symbols and `GTypeReference` AST nodes, requiring an inspection-only `CSharpTypeMapper` mode that suppresses both import tracking and anonymous-type registration until emit time (`#4556`, `CSharpTypeMapper.gs:379-385, 1543-1548, 2029-2030`).

### Neutral

- Whole-compilation pre-passes (`ObliviousNullabilityAnalyzer`, `ObliviousContainerFlow`, `ProjectedBaseCompilationIndex`) keep their existing fixpoint algorithms; this ADR unifies how translation consumes their results rather than rewriting the pre-passes themselves.
- No changes to `gsc` (`src/Core`), the G# language specification, or the N-1 SDK pin.

## Alternatives considered

- **Keep fixing per-shape projection misses via code review and point patches.** Rejected. PR `#4545` required ~130 review threads, and subsequent features (`#6053` shared capture cells, `#6264`/`#6265` strict inner nullability, `#6351`/`#6352` local array repairs) continued adding new side tables and `||`-stacked consumer checks. ADR-0193 demonstrated that only a single choke point plus a live build analyzer stops recurrence.
- **Patch only `GetManagedReferenceArrayProjected*` to return `nil` when unchanged, without a unified funnel or analyzer.** Rejected. Fixing the five false-claim arms is necessary (Phase 1), but leaves the other six projection families splintered across 16+ tables and leaves all 636 raw `GetTypeInfo` sites unchecked.
- **Merge effective-type projection into `NullabilityImportAdapter` (`GSA0009`).** Rejected. `NullabilityImportAdapter` is a narrow 35-member adapter enforcing parity with `gsc`'s `NullabilityImportRule` over Roslyn's `NullableAnnotation`. Folding stateful, body-scoped translator projections (capture cells, local array repairs, `params` storage, ADR-0169 remapping) into it would bloat its `[NullabilityImportAdapterMember]` surface and conflate two distinct invariants.
- **Enforce the funnel via a source-scanning regex test instead of a live `GSharpDiagnosticAnalyzer` (`GSA0010`).** Rejected, for the same reason ADR-0193 §3 rejected it: regex scans miss chained calls, typed `TypeInfo`/`IOperation` locals, method groups, and `IOperation.Type` accessed through derived interfaces, and provide no IDE feedback. `Cs2Gs.Translator.gsproj` already runs `InternalAnalyzers` on every build.
- **Allow per-file allowlists or `#pragma` suppressions during gradual migration.** Rejected, matching ADR-0193 owner decision 4: allowlists calcify into permanent debt. Phasing the work (Phase 1 data model + bug fix, Phase 2 table consolidation, Phase 3 atomic `GSA0010` + consumer burn-down) keeps every PR green without allowlists.
