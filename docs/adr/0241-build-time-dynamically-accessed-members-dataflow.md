# ADR-0241: Build-time `DynamicallyAccessedMembers` dataflow warnings

- **Status**: Accepted (approved by the maintainer, 2026-12-24)
- **Date**: 2026-12-23
- **Phase**: Tooling parity
- **Issue**: [#6717](https://github.com/DavidObando/gsharp/issues/6717) (slice 6 of [ADR-0239](0239-roslyn-analyzer-compatibility.md)); prerequisite [#6818](https://github.com/DavidObando/gsharp/issues/6818)
- **Related**: [ADR-0175](0175-scoped-diagnostic-suppression.md), [ADR-0234](0234-attribute-driven-use-site-analysis.md), [ADR-0238](0238-compiler-event-source-for-test-measurements.md), [ADR-0239](0239-roslyn-analyzer-compatibility.md)

## Context

ADR-0239 slice 6 asks for one trim/AOT dataflow gap beyond ADR-0234 to be scoped with a failing example and a comparison of publish-time ILLink against build-time results. The gap may be implemented only if correctness, cost, and deduplication with ILLink are demonstrated, and ILLink remains the authority at publish. This ADR is the scoping deliverable. It selects a gap and the evidence gates. Each implementation slice must pass the evidence gates before it merges.

ADR-0234 reports IL2026, IL3050 and IL3002 at uses of `Requires*` members. It does not track `System.Type` values into locations annotated with `DynamicallyAccessedMembersAttribute` (DAM). In C#, the Roslyn ILLink analyzer (`EnableTrimAnalyzer`) reports those mismatches at build time and in the editor. ILLink reports them again at publish.

### Experiment

One program, written in G# and in C#. The SDKs are .NET SDK 11.0.101 and `Gsharp.NET.Sdk` 0.6.174. The target is `net10.0` with `PublishTrimmed`, `SelfContained` and osx-arm64; ILLink is 10.0.16.

```gs
class Widget {
    func Ping() string -> "ping"
}

func Create(t Type) object? -> Activator.CreateInstance(t)        // IL2067
func Methods(t Type) []MethodInfo -> t.GetMethods()                // IL2070
func Pick() Type -> typeof(Widget)
func CreatePicked() object? -> Activator.CreateInstance(Pick())    // IL2072
func PickedMethods() []MethodInfo -> Pick().GetMethods()           // IL2075
func CreateAnnotated(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type
) object? -> Activator.CreateInstance(t)                           // no warning
func ByName(name string) Type? -> Type.GetType(name)               // IL2057
```

| Configuration | Warnings |
| --- | --- |
| C# `dotnet build` (Roslyn ILLink analyzer) | IL2067, IL2070, IL2072, IL2075, IL2057 |
| C# `dotnet publish` (ILLink) | the same five |
| C# clean `dotnet publish` | each of the five **twice**: once from the analyzer during build, once from ILLink, with the same ID and line |
| G# `dotnet build` | none |
| G# `dotnet publish` (default) | **none**: ILLink runs with `--warn 0` (#6818) |
| G# `dotnet publish -p:ILLinkWarningLevel=5` | IL2067, IL2070, IL2072, IL2075, IL2057, at the matching `main.gs` lines |

The run gives three findings:

1. **The largest gap is #6818, not dataflow.** The G# SDK leaves `EffectiveAnalysisLevel` empty, so `Microsoft.NET.ILLink.targets` sets `ILLinkWarningLevel` to 0. A trimmed G# publish then prints no IL2xxx warning at all, including the IL2026 that ILLink would report for uses that ADR-0234 does not see. Until #6818 is fixed, ILLink can't serve as the authority ADR-0239 relies on, and no build-to-publish comparison in the default configuration means anything.
2. **ILLink already understands G# output.** With the level restored, ILLink reports the same IDs as for C#. It maps them through the portable PDB to `.gs` files and lines; the column is the statement's sequence point, not the argument. So publish-time feedback needs no G# work beyond #6818.
3. **The remaining gap is early feedback only.** G# lacks the build-time and editor copy of these warnings. C# itself does not deduplicate the two copies.

## Decision

### Prerequisite

Fix #6818 first, as an ordinary P1 SDK defect outside this ADR. Add an e2e test in which a trimmed G# publish reports IL2067. The rest of this ADR depends on that fix.

### Scope of the gap

Report, at build time and in the language server, a subset of ILLink's DAM mismatch warnings for `System.Type` values, with ILLink's IDs and message arguments:

| ID | Source value | Target |
| --- | --- | --- |
| IL2067 | parameter | DAM-annotated parameter |
| IL2070 | parameter | DAM-annotated `this` (an annotated instance method on `Type`) |
| IL2072 | return value of a method | DAM-annotated parameter |
| IL2075 | return value of a method | DAM-annotated `this` |

The source requirement comes from the DAM annotation on the source parameter or the source method's return (none means `None`). The target requirement comes from the annotation on the target parameter, or on the target method for `this`. Report a warning when the target's member types are not a subset of the source's. `typeof(T)` for a closed type is a known type and satisfies every requirement; `nil` satisfies every requirement. The analysis reads all annotations from metadata or source attributes and keeps no hand-written API table.

Classify only **direct operands**: the argument or receiver is a parameter reference, or a call whose return is the value. Every other operand reports nothing. This includes locals, fields, conditionals, `??`, casts, captured variables, generic arguments, `MakeGenericType`, `Type.GetType(string)` and other ILLink intrinsics. So the build-time set must be a **subset** of ILLink's set (by ID and line) for the same program. Under-reporting is permitted; reporting a warning that ILLink does not report is a defect.

### Policy (shared with ADR-0234)

- **Gate:** `EnableTrimAnalyzer`, which the SDK already infers from `PublishTrimmed`, `PublishAot`, `IsTrimmable` and `IsAotCompatible`. The check doesn't run otherwise.
- **Suppression:**
  - A caller in a `RequiresUnreferencedCode` scope reports nothing, as with ILLink.
  - `UnconditionalSuppressMessage` uses ADR-0234's targets. It is in the IL, so it also silences ILLink.
  - `@SuppressDiagnostic` (ADR-0175), `/nowarn`, editorconfig severity and `/gsdiag` silence only the build-time copy, as C# `#pragma` does. ILLink still reports at publish, because ILLink remains the authority.
- **Location:** the argument or receiver span in G# source, the node that Roslyn's analyzer uses for C#. ILLink reports at the sequence point on the same line. Comparisons use ID and line, not column.
- **Determinism:** report in source order through the existing deterministic diagnostic path.
- **Deduplication:** keep C#'s behavior, with one copy from build and one from publish, under the same ID. Users suppress both with the same attribute. Don't filter ILLink output, because publish stays authoritative.

### Evidence gates for each implementation slice

1. **Correctness:** a checked-in parity corpus (the program above plus generic, local and suppression cases) runs both `gsc` and ILLink. A test asserts:
   - the build-time {ID, line} set is a subset of ILLink's set for each file;
   - the four direct cases are equal to ILLink's set.

   The corpus is `e2etests/illink-parity/`, and `e2etests/illink-parity-e2e.sh` runs it in the CI `e2e` job. Each line records its expected warnings with `// illink: ID` and `// build: ID` markers. A slice that enables a case adds the `build:` marker next to the `illink:` marker. A build-time warning that ILLink doesn't report needs a `// build-only: ID #issue` marker. The harness fails once ILLink reports it, so the marker is removed with the fix.
2. **Cost:** with the gate off, the compiler event counters (ADR-0238) show zero additional work. With it on, the work is one visit per bound call whose target or `this` has a DAM annotation, counted by an event, not timed. The language server does the same work per document.
3. **Deduplication:** the e2e shows the same ID and line from build and from publish, and shows that `UnconditionalSuppressMessage` silences both.

### Slices (each one PR)

0. #6818: restore the ILLink warning level in the SDK, with an e2e test. This is independent of acceptance.
1. #6829: the parity corpus and comparison harness (gate 1), with no new diagnostics. The comparison runs ILLink only in CI e2e, not in unit tests.
2. #6830: IL2067 and IL2070 (parameter sources), gated and suppressible, with gates 1 to 3.
3. #6831: IL2072 and IL2075 (return sources).
4. #6832: reassess. Locals, fields and generic parameters (IL2087/IL2091 and similar) need real intraprocedural dataflow, so propose them only with demand and a separate cost estimate.

## Consequences

- G# users get the early DAM feedback that C# users get for the most common shapes. The feedback is advisory: a clean build does not mean a clean publish, and documentation must say so.
- DAM analysis keeps no API table, so new annotated BCL APIs need no maintenance. Intrinsic dataflow diagnostics stay publish-only. The separate ADR-0234 use-site check skips IL2026 on direct calls to intrinsics that replace it. It keeps IL2026 for method groups.
- Each warning shows twice, once at build and once at publish, as in C#.
- Without #6818, none of this helps: publish shows nothing. #6818 has the highest value per line of code in this area.

The use-site exception list matches the RUC-annotated signatures in ILLink's
[`Intrinsics.cs`](https://github.com/dotnet/runtime/blob/v11.0.0/src/tools/illink/src/ILLink.Shared/TrimAnalysis/Intrinsics.cs)
and [`HandleCallAction.cs`](https://github.com/dotnet/runtime/blob/v11.0.0/src/tools/illink/src/ILLink.Shared/TrimAnalysis/HandleCallAction.cs)
for the pinned SDK's .NET 11 linker. The parity corpus also targets .NET 10 and uses
[`Intrinsics.cs`](https://github.com/dotnet/runtime/blob/v10.0.16/src/tools/illink/src/ILLink.Shared/TrimAnalysis/Intrinsics.cs)
and [`HandleCallAction.cs`](https://github.com/dotnet/runtime/blob/v10.0.16/src/tools/illink/src/ILLink.Shared/TrimAnalysis/HandleCallAction.cs)
from the .NET 10.0.16 linker selected by the .NET 11.0.101 SDK.
For the .NET 11 reference contract, a direct case-sensitive `Assembly.GetType`
lookup with a known `typeof(...).Assembly` receiver and constant name leaves
the warning to ILLink. The SDK selects the linker for the target framework,
not the host. ILLink 11.0.x handles this lookup, but ILLink 10.0.16 does not.
G# keeps IL2026 when the target contract or either operand is unknown, including
array-backed slices and nullable value-type operands of `typeof` (#6942).

## Alternatives considered

### Do nothing after #6818

Publish-time ILLink then reports everything with correct `.gs` lines. This has the lowest cost. It loses editor feedback, and IL2026-style use-site warnings already exist at build time without their DAM counterparts. This is the fallback if the evidence gates fail.

### Run ILLink at build time

This means trimming the whole application on every build. It's too slow for the language server, needs a self-contained publish context, and duplicates publish. ADR-0239 option (c) rejects a parallel IL analyzer in this slice.

### Full ILLink dataflow parity

ILLink's dataflow covers locals, branches, generics, intrinsics and compiler-generated state machines. Porting it is a large ongoing maintenance cost, and ADR-0239 rules out blanket analyzer parity.

### Run the Roslyn ILLink analyzer over a C# projection

ADR-0239 rejects this: there's no Roslyn bridge.

## Amendment (2026-12-31, issue #7200): `BindingFlags` intrinsics on `System.Type`

ILLink does not use the metadata annotation for `this` on the `System.Type` reflection intrinsics that take `BindingFlags`: `GetConstructors`, `GetMethods`, `GetFields`, `GetProperties`, `GetEvents`, `GetNestedTypes`, `GetMembers`, and the single-member forms `GetConstructor`, `GetMethod`, `GetField`, `GetProperty`, `GetEvent`, `GetNestedType` and `GetMember`. It derives the requirement from the flags argument (`GetDynamicallyAccessedMemberTypesFromBindingFlagsFor*` in `HandleCallAction.cs`). The metadata annotation requires the public and the non-public member types, so the build reported IL2070 and IL2075 that ILLink does not report, for example for `t.GetConstructors(BindingFlags.Public)`.

For these calls, the build now uses ILLink's rules in `TrimBindingFlagsIntrinsic`. This is the only hand-written API table of the analysis, and it is limited to ILLink's intrinsic list.

- A constant flags value gives the requirement: `Public` gives the public member types and `NonPublic` gives the non-public member types. Flags without `Public` and `NonPublic` give no requirement. Flags outside ILLink's supported set give both. A method without a flags parameter uses ILLink's default flags.
- `GetConstructor` requires only `PublicParameterlessConstructor`, as in ILLink, when the `Type[]` argument is empty for certain: an array that the call creates with no elements, `Type.EmptyTypes`, or `Array.Empty[Type]()`. Every other array keeps `PublicConstructors`.
- One query finds the constant value. It accepts literals, enum members, `const` locals, fields and globals, and `|`, `&`, `^` and `~` of constants. ILLink does not fold `ldc; ldc; or` (#7199), so it can report a warning that the build does not report. That is permitted.
- Before the query, the analysis finds the value source of each argument. A read-only (`let`) local holds the value of its initializer. A named argument that the binder moves into a temporary local, to keep the source evaluation order, is such a local; the scaffold block of the call declares it. So `t.GetMethod(bindingAttr: BindingFlags.NonPublic, name: "M")` has the same requirement as `t.GetMethod("M", BindingFlags.NonPublic)`.
- A flags parameter has an unknown value for ILLink, so the build requires both halves.
- For every other value that the analysis cannot prove, for example a mutable (`var`) local or the result of a call, the method is not handled as an intrinsic and the metadata annotation of `this` applies. ILLink can know some of these values (it follows stores to locals and propagates the constant result of a simple method), so the build can report an IL2070 that ILLink does not report (#7218). This over-report is accepted: the build must not miss a warning that the analysis cannot exclude.

The parity corpus file `e2etests/illink-parity/BindingFlags.gs` covers each method.
