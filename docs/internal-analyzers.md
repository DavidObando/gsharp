# Internal analyzers

`GSharp.InternalAnalyzers` (`src/Analyzers/InternalAnalyzers`) is a set of Roslyn
analyzers. At the cut-over the project is translated to G# with the rest of the
repository, like the other analyzers cs2gs migrates
([cs2gs analyzer translation](cs2gs-analyzer-translation.md)).

## Status: GSA0001-GSA0003 retired at the cut-over

Owner decision (2026-10-09): GSA0001-GSA0003 are retired. They are not ported.
The project defines live G# compiler analyzers `GSA0004`–`GSA0012`:

- `GSA0004` (`EmitCacheKeyRemapScopeAnalyzer`): Emit-layer symbol-keyed metadata caches must include `RemapScope`.
- `GSA0005` (`RewriterClonePreservationAnalyzer`): `BoundTreeRewriter` overrides must preserve every member the base rewriter preserves.
- `GSA0006` (`BaseClassCycleUnsafeWalkAnalyzer`): walk `StructSymbol.BaseClass` through `GetHierarchy()`.
- `GSA0007` (`NullabilityFunnelAnalyzer`, ADR-0193): route CLR type conversions through the nullability funnel.
- `GSA0008` (`NullabilityRepresentationAnalyzer`, ADR-0193): query nullability through `TypeSymbol` instead of testing wrapper types directly.
- `GSA0009` (`NullabilityImportAdapterAnalyzer`, ADR-0193 Phase 5): route `Cs2Gs.Translator` `NullableAnnotation` and `ClrNullabilityState` reads through `NullabilityImportAdapter`.
- `GSA0010` (`EffectiveTypeFunnelAnalyzer`, ADR-0233 Phase 3): route `Cs2Gs.Translator` Roslyn type reads (`GetTypeInfo`, `TypeInfo.Type`/`ConvertedType`, `IOperation.Type`, raw declaration `.Type`/`.ReturnType`) and internal projection-table accesses through `EffectiveTypeResolver` or audited `TranslationContext.GetRawCSharp*Type` escape hatches outside `[EffectiveTypeFunnel]` members.
- `GSA0011` (`ProgramOutputNormalizationAnalyzer`, #6769): in test projects, normalize raw program output (`EmittedOracleResult.Output`/`ErrorOutput`, a property or a method marked `@RawProgramOutput` from `test/Shared/RawProgramOutputAttribute.gs`, `Process.StandardOutput`/`StandardError` `ReadToEnd[Async]()`, their `Trim*` forms, and locals holding only these) with `ProgramOutput.Text(...)` before an xUnit `Assert.Equal`/`NotEqual`/`StartsWith`/`EndsWith`/`Contains`/`DoesNotContain` against a constant string that holds `\n`. A code fix applies the normalization where the project links `test/Shared/ProgramOutput.gs`. `test/Directory.Build.targets` wires the analyzer into every test project and suppresses GSA0004–GSA0010 there. Limitation: output returned from an unmarked helper method or captured through `Console.SetOut` is not tracked, and the attribute is read only from members of the same compilation.
- `GSA0012` (`ProgramOutputNormalizationAnalyzer`): write newlines in the text of tests as `\n`. It reports the expected argument of the assertions of `GSA0011` when it holds `Environment.NewLine` (alone, concatenated, interpolated, in `string.Join`, `string.Concat` or `GetBytes`, through `ReplaceLineEndings()` of a text that can hold a newline, in an arm of a conditional or `switch` expression, through an assignment of a local that can reach the assertion, or in the initializer of a field or of a package-level variable), and each conversion with `ReplaceLineEndings(Environment.NewLine)` or `Replace("\n", Environment.NewLine)`. It is a warning that does not fail the build in `Core.Tests` and `Compiler.Tests` until their older tests are changed, and it is off in the other test projects (`test/Directory.Build.targets`) and in `Cs2Gs.Translator`. In `src/Core` it is an error, because the compiler writes newlines as `\n` too. Limitation: an expectation that a helper takes as a parameter or returns is not seen.

**Retirement was done by hand in the cut-over commit.** The three analyzers, their
descriptors, their release-tracking rows and their tests were deleted from
`src/Analyzers/InternalAnalyzers` and `test/InternalAnalyzers.Tests`. The project and the
reference in `src/Core/Core.gsproj` stay, with GSA0004-GSA0007. The C# history of the
retired rules is on the tag `v0.4.1270` and the branch `cs2gs/csharp-0.4`.

**Enforcement gap.** The three rules below are **not enforced by the
build**. They stay as written conventions for compiler source and must be checked
in review. Violating GSA0001 or GSA0002 produced real bugs (the GS0155/0158/0159
clusters); GSA0003 caused CI out-of-memory failures. If one of them regresses,
that is the signal to port it as a G# analyzer.

## GSA0001: Struct field token reads

Catches direct value reads of `StructFieldDefs[field]` outside `ResolveFieldToken` and `ResolveInterfaceFieldToken`. Field tokens emitted into IL must go through those resolver methods so generic self-instantiated structs get the right MemberRef/TypeSpec token. Writes that populate the cache are allowed.

Use:

```gs
let token = this.outer.ResolveFieldToken(structSymbol, field)
```

## GSA0002: imported CLR Type reference comparisons

Within the compiler metadata namespaces (`GSharp.Core.CodeAnalysis.Emit`, `.Symbols`, and `.Binding`), flags the high-confidence cross-load-context bug shape where a `System.Type` / `System.Reflection.TypeInfo` value is compared by reference to a `typeof(...)` literal using `==`, `!=`, or `ReferenceEquals`. A metadata-loaded type and a host-runtime `typeof(...)` value can represent the same identity without being the same object.

Use `ClrTypeUtilities.AreSame(a, b)` or `a.IsSameAs(b)` for those `typeof(...)` comparisons. Null checks are allowed, and `ClrTypeUtilities` / `TypeIdentityComparer` are exempt because they implement the sanctioned comparison.

Non-goal: GSA0002 does not flag general `Type == Type` or `ReferenceEquals(typeA, typeB)` comparisons. Within one emit pass, `ClrType` instances are canonical and reference equality is sometimes the intended exact check (for example, deciding whether an IL conversion can be skipped).

## GSA0003: strong static reflection caches

Flags static `Dictionary[K, V]` / `ConcurrentDictionary[K, V]` fields in compiler metadata areas when `K` is reflection `Type`, `Assembly`, or `Module`. Strong static keys can pin `MetadataLoadContext` instances. Use `ConditionalWeakTable[K, V]` or keep the cache on a short-lived resolver/reference instance.

## Suppressions

Avoid suppressions. If an intentional exception is unavoidable, suppress only the exact member or statement with `@SuppressDiagnostic` (ADR-0175) and include a one-line reason:

```gs
@SuppressDiagnostic("GSA0002") // Symbols are canonical within this emit pass; CLR Type identity is not involved.
```
