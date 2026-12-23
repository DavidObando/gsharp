# ADR-0240: Ranking-only array covariance for imported params carriers

- **Status**: Proposed
- **Date**: 2026-12-23
- **Phase**: CLR interop parity
- **Issue**: [#6708](https://github.com/DavidObando/gsharp/issues/6708), [#6672](https://github.com/DavidObando/gsharp/issues/6672)
- **Related**: [#2516](https://github.com/DavidObando/gsharp/issues/2516), [#6618](https://github.com/DavidObando/gsharp/issues/6618), [#6729](https://github.com/DavidObando/gsharp/issues/6729)

## Context

An imported method group can contain two params overloads whose carriers are arrays of different reference element types. Examples are `M<T>(params IEnumerable<T>[] xs)` with `M<T>(params List<T>[] xs)`, and `M(params object[][] xs)` with `M(params string[][] xs)`. For an empty call, or for any call where the leading parameters tie, C# 13 ranks the expanded forms by the better conversion between the carrier types. The CLR has array covariance for reference elements: `List<T>[]` converts implicitly to `IEnumerable<T>[]`, and `string[][]` converts to `object[][]`. Roslyn therefore selects `List<T>[]` and `string[][]`. Before this decision, G# reported GS0160 (ambiguous) for both calls.

G# deliberately has no array covariance conversion: `[]Derived` does not convert to `[]Base` (#2516). The general symbolic betterness comparison therefore cannot decide between these carriers. Adding array covariance as a conversion would change the language and would admit stores that throw `ArrayTypeMismatchException`.

## Decision

`ClrOverloadResolution.PreferExpandedCarrier` ranks two imported array carriers with reference element types by **nominal reference compatibility of their element types**. This is the CLR array covariance relation:

- The element types must be reference types. Value-type elements (for example `Cell[]` against `IComparable[]`), type-parameter elements, pointers and by-refs are excluded, because CLR array covariance does not apply to them.
- The comparison uses `Conversion.IsVarianceArgumentCompatible`. This predicate accepts reference identity, inheritance, interface implementation and recursion through nested arrays. `Conversion.IsCovariantArrayUpcast` uses the same predicate. Projection, boxing, nullable, numeric and user-defined conversions never relate the elements. For example, `Channel<int>[]` and `ChannelReader<int>[]` remain ambiguous, as in C# (CS0121).
- One carrier is better only when its element relates to the other's and the reverse does not.

This rule is used **only for ranking imported overloads**, and it matches C#'s better-conversion rules for these carriers. It does not change the conversion rules:

- G# arrays stay invariant (#2516). Assignment, argument conversion and normal-form applicability do not gain array covariance.
- The rule does not make any candidate applicable. It only orders candidates that are already applicable.
- Normal-form versus expanded-form applicability is unchanged. A container-nullability mismatch keeps the normal form, with a diagnostic, and does not fall back to the expanded form. Roslyn also binds the normal form there, with CS8620.

Non-array carriers (span, `List<T>` and the five collection interfaces) keep their existing rules. Span carriers are preferred over arrays and over the interfaces when the element types are identical. Other carriers are compared by implicit conversion between them.

## Consequences

- Imported APIs with overloaded array-of-collection params carriers bind as in C#. Before, they reported GS0160.
- G# source keeps array invariance. A G# declaration can't cause this rule to change which conversions exist.
- Any later array covariance support in G# conversions would need its own ADR. That ADR would have to reconcile with #2516.
