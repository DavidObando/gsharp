# ADR-0239: Selective compatibility with Roslyn analyzer rules

- **Status**: Accepted
- **Date**: 2026-12-20
- **Phase**: Tooling parity
- **Issue**: [#6609](https://github.com/DavidObando/gsharp/issues/6609)
- **Related**: [ADR-0145](0145-source-generator-host-native-gsharp.md), [ADR-0169](0169-gsharp-analyzer-framework.md), [ADR-0175](0175-scoped-diagnostic-suppression.md), [ADR-0234](0234-attribute-driven-use-site-analysis.md), [ADR-0237](0237-generator-invocation-interception.md)

## Context

.NET packages commonly supply Roslyn `DiagnosticAnalyzer` assemblies. G# users can receive these packages without receiving their diagnostics. This matters for API correctness, test validity, and deployment. It does not follow that every C# rule has a meaningful G# equivalent, or that a diagnostic-free build proves compatibility.

Roslyn's [analysis context](https://github.com/dotnet/roslyn/blob/73470d978c7389401c92365a7161ebe6efef58ba/src/Compilers/Core/Portable/DiagnosticAnalyzer/DiagnosticAnalysisContext.cs) supports compilation and compilation-start/end, symbol, syntax-tree/node, semantic-model, operation, and operation-block actions, among others. A symbol or operation registration is not by itself language-neutral: callbacks can inspect C# syntax, control-flow graphs, semantic models, and Roslyn-specific representations. For example, [CA1825](https://github.com/dotnet/sdk/blob/8cb73f9103d817fba5ef6473dd199226310ea9c9/src/Microsoft.CodeAnalysis.NetAnalyzers/src/Microsoft.CodeAnalysis.NetAnalyzers/Microsoft.NetCore.Analyzers/Runtime/AvoidZeroLengthArrayAllocations.cs) registers an array-creation operation, uses compilation and symbol information, and reports on operation syntax. Its shape does not establish a percentage of portable CA rules. xUnit's [xUnit1001](https://github.com/xunit/xunit.analyzers/blob/32feda5a20e4f69ccbb8800f67e900dc99c47ff0/src/xunit.analyzers/X1000/FactMethodMustNotHaveParameters.cs) registers a method-symbol action; its [assertion base](https://github.com/xunit/xunit.analyzers/blob/32feda5a20e4f69ccbb8800f67e900dc99c47ff0/src/xunit.analyzers/Utility/AssertUsageAnalyzerBase.cs) registers invocation operations. Both depend on Roslyn symbols and the former declares C# as its analyzer language. These examples are not a complete inventory.

### Current G# boundary

- [ADR-0145](0145-source-generator-host-native-gsharp.md) puts Roslyn outside gsc in `tools/gsgen/GSharp.GeneratorHost`. `GsToCSharpProjection` renders declarations, attributes, and signatures, with elided bodies, degraded type spellings and `#line` mappings. [ADR-0237](0237-generator-invocation-interception.md) adds selected static invocation witnesses and identity mapping for interceptors. These witnesses are not executable method bodies, complete control flow, or a general semantic projection; some calls and initializers are deliberately omitted.
- `/analyzer:` forwards Roslyn assembly paths to gsgen. `GeneratorRunner` discovers C# generators, not diagnostic analyzers, and translates their generated C# to G#. The SDK emits one high-importance informational message whenever `@(GsharpAnalyzer)` is nonempty, including generator-only references. `GsharpSuppressRoslynAnalyzerNotice=true` hides it. This is not a per-assembly or per-rule compatibility test. `/gsanalyzer:` instead loads G# native analyzers.
- [ADR-0169](0169-gsharp-analyzer-framework.md) supplies a G#-native analyzer driver with syntax, symbols, and bound operations. `src/Analyzers/InternalAnalyzers` uses it for repository invariants; it is not binary-compatible with Roslyn analyzers. The language server loads G# analyzers from project response files and includes their diagnostics in the debounced bind phase, with a per-analyzer time budget. gsgen has a separate generator sidecar.
- The SDK's `EditorConfigSeverityReader` lowers project-directory `.editorconfig` `dotnet_diagnostic.<ID>.severity` settings for recognized G# sections to `/gsdiag:`. It maps `suggestion` to `info` and `silent` to `hidden`. This is not a claim of full Roslyn per-file glob, category, global-config, or arbitrary analyzer-option parity. gsc also supports `/nowarn` and severity promotion. [ADR-0175](0175-scoped-diagnostic-suppression.md) provides declaration and block `@SuppressDiagnostic` scopes, not C# preprocessor directives; translated non-GSA pragmas are generally dropped. Compiler errors and analyzer-policy diagnostics have different suppression rules.
- [ADR-0234](0234-attribute-driven-use-site-analysis.md) already reports `IL2026` for selected uses of `RequiresUnreferencedCode`, `IL3050` for `RequiresDynamicCode`, and `IL3002` for `RequiresAssemblyFiles`, gated respectively by the trim, AOT, and single-file analyzer switches. It observes finalized bound uses and selected accessors, respects matching annotated caller scopes and supported `UnconditionalSuppressMessage` targets, and applies existing severity policy. It is not the whole ILLink Roslyn analyzer.

## Decision

**Propose selective, tested G#-native rule implementations, not general execution of arbitrary Roslyn analyzer binaries.** Do not run diagnostic analyzers against gsgen's projection or add a Roslyn facade to gsc. The decision is subject to maintainer approval; this ADR does not authorize implementation before approval. Existing `/analyzer:` and `/gsanalyzer:` meanings remain distinct. No upstream rule is supported merely because its package loads or because it uses symbol or operation callbacks.

Prioritize a small opt-in set of high-value rules with G# semantics, source locations, and documented parity. A rule is supported only after positive, negative, location, suppression, configuration, and build/LSP tests pass. Document its ID, upstream version and differences; do not imply that other rules in its assembly run. Preserve upstream IDs only where the documented semantics and configuration are sufficiently equivalent; use a distinct G# ID for materially different behavior. Resolve collision and duplicate reporting before enabling a port. Use existing G# analysis infrastructure and compiler use-site funnels instead of parallel implementations of the same diagnostic.

### Family assessment and recommendation

Coverage and costs below are qualitative estimates, **not measured percentages**. A candidate may span categories. Implementation cost includes semantic and parity testing; maintenance includes tracking upstream changes, and performance includes both build and interactive work. No family has blanket compatibility.

| Family or category | Value and realistic coverage | Initial / ongoing cost | Build / LSP cost; recommendation |
| --- | --- | --- | --- |
| CA design | Public API and CLR contract mistakes are useful; selected declaration/symbol rules can transfer. C# declaration-shape assumptions do not automatically transfer. | Medium / medium: compare G#-emitted API and upstream revisions. | Low to medium symbol walks; **go**, selected rules. |
| CA globalization | Culture-sensitive API and format usage matters; selected resolved calls are candidates, not all syntax or dataflow rules. | Medium / medium for overload and locale semantics. | Medium body walks; **go**, selected rules. |
| CA interop | P/Invoke and marshalling mistakes matter; some symbol and attribute checks transfer, not C#-specific syntax or unsupported protocols. | Medium to high / high as runtime contracts change. | Low to medium; **go**, only proven checks. |
| CA performance | Allocation and API-use hints can help; operation rules such as CA1825 still depend on synthesized operations and source anchoring. | Medium to high / high as compiler lowering and upstream heuristics evolve. | Medium to high for body/flow analysis; **go**, only measured high-value rules. |
| CA reliability | Disposal, exceptions, and contracts matter; straightforward symbol/call rules are plausible, while ownership and flow analyses require substantial fidelity. | Medium to high / high for dataflow and library changes. | Medium to high; **go**, simple rules first, defer whole-program or complex flow. |
| CA security | Unsafe API use and input handling matter; selected symbol/call rules may transfer, but taint and configuration analysis cannot be assumed complete. Absence of warnings is not a security guarantee. | High / high for security semantics, configuration and updates. | Potentially high for dataflow; **conditional go** only after rule-specific review and tests. |
| CA usage | Correct framework API and argument usage are valuable; selected bound calls, attributes and symbols transfer, not every syntactic pattern. | Medium / medium. | Medium for operation walks; **go**, selected rules. |
| CA naming | CLR-facing naming guidance can help API consistency, but G# naming conventions and compiler-generated names differ. | Low to medium / medium for configuration and exceptions. | Low symbol walks; **conditional go** for explicit policy opt-in. |
| CA maintainability | Selected semantic complexity or unused-member checks may help; C# structure, trivia and generated-code assumptions do not directly carry over. | Medium to high / medium to high. | Medium to high for body/flow scans; **defer** pending evidence. |
| CA documentation | Not applicable (amended 2026-12-24). The category's only rule at the pinned version, CA1200, is a C# syntax rule over `cref` attributes in C# documentation comments. | None. | None; **no**, not applicable to G#. |
| xunit.analyzers | Test declaration/attribute mistakes such as xUnit1001 and selected assertion calls are valuable. Symbol and invocation rules are candidates; syntax-based rules, suppressors and framework-version-specific behavior are not automatic. | Medium per rule / high for xUnit v2/v3 and upstream rule changes. | Low to medium on test projects, potentially high for body rules; **go**, start with one declaration rule, then reassess. |
| Trim, AOT, single-file | Early source feedback complements publish. ADR-0234 covers the three gated attribute use-site warnings above, not all `IL2xxx`/`IL3xxx`: e.g. `DynamicallyAccessedMembers` dataflow, reflection, and annotation consistency remain gaps. | High for sound flow / high as runtime annotations and warning semantics change. | Potentially high for dataflow in build and LSP; **go** for a separately scoped, high-value native gap after evidence; **no** blanket analyzer parity. |
| StyleCop and IDE* | Most are tailored to C# syntax, trivia, formatting, or C# IDE behavior; G# has different syntax and tooling. A few semantic IDE rules may be meaningful individually. | High to reproduce / high upstream churn. | Potentially high on every edit; **no** package compatibility, consider isolated native rules only on demand. |
| Meziantou and similar third-party packs | Some semantic API checks could help, but mixes of symbol, operation, syntax, and fixes vary by package and version. | Medium to high per rule / high across releases and packages. | Variable, potentially high for flow and LSP; **defer** except individually justified native rules. |

[Microsoft's trimming documentation](https://github.com/dotnet/docs/blob/2d34b400015cabfe3d235bea13c7bbb4cf009506/docs/core/deploying/trimming/trimming-options.md) distinguishes the limited build-time Roslyn analyzer from ILLink's publish-time analysis over emitted IL and the reachable application/dependencies. Native AOT publishing also performs deployment analysis. Their warnings depend on publish configuration, roots, and reachability; publish cannot supply the same early, source-wide editor feedback and may not see unreachable code. Conversely, source analysis cannot replace whole-application publish analysis. `IL3xxx` includes single-file as well as AOT warnings; do not label all `IL3xxx` AOT. Neither a clean build nor a clean publish proves universal trim or AOT safety.

### Shared fidelity, policy, and execution contract

- A native port reports the original G# source span for the relevant symbol or operation, including generated G# where appropriate. Preserve additional locations when meaningful. If a location or semantic fact cannot be represented faithfully, skip that case with a documented limitation rather than report against a fabricated C# witness.
- Apply `@SuppressDiagnostic` at the primary source location using ADR-0175. Do not promise `#pragma` syntax or silently widen translated pragma regions. For compatible ports, support `[SuppressMessage]` and assembly-level `GlobalSuppressions` targets only once their category, ID, scope and documentation-ID matching are implemented and tested; until then document them as unsupported, not silently honored. ADR-0234's existing `UnconditionalSuppressMessage` behavior remains separate. Apply `NoWarn`, severity promotion and `dotnet_diagnostic.<ID>.severity` consistently in build and LSP; document existing editorconfig limits and improve them in a separate slice before claiming Roslyn parity. Do not duplicate suppression policy in individual rules.
- Run on the final G# compilation, including successfully generated G# sources, with explicit generated-code policy. Do not run analyzers on C# stubs or let analyzers participate in generator rounds. Document unsupported generated mappings; do not report the same source issue twice through use-site and ported checks.
- Stable source identities, deterministic traversal, stable diagnostic ordering and deterministic tie-breaks are required for identical inputs, including with concurrency. Test repeated builds and LSP snapshots. Report failures or incomplete runs rather than treating missing diagnostics as a clean analysis.
- Reuse the LSP diagnostic pipeline and common policy; support cancellation, snapshot invalidation and bounded work. An interactive timeout or failure must remain visible as incomplete, not be cached as clean. Measure clean/incremental build time, allocations and LSP edit latency against an analyzer-disabled baseline before enabling each rule by default. Retain opt-out and budget controls; do not invent performance numbers before measurement.

### Discoverability and non-goals

Keep the current SDK notice, including its opt-out, while `/analyzer:` rules remain unsupported. It is intentionally broad: it cannot prove an assembly contains a non-generator analyzer, identify individual rule applicability, or promise a diagnostic for every skipped rule. Publish a versioned support matrix with supported IDs, limitations, upstream version, options, source location and suppression behavior. If a future slice can reliably inspect mixed assemblies without executing arbitrary analyzer code, it may refine the notice to name unsupported analyzers; unknown discovery or load failure must be visible, not reported as full coverage. CLI and LSP should link to the same matrix where their existing notification mechanisms permit it. Do not claim a rule is inapplicable solely because it produced no diagnostics.

Non-goals are transparent execution of arbitrary `DiagnosticAnalyzer` binaries; Roslyn syntax-tree/node and trivia analyzers; Roslyn code fixes and refactorings; C#-only constructs; dependencies on Roslyn internals or C#-specific operation shapes; blanket support for diagnostic suppressors or third-party configuration; and analyzer/generator feedback loops. Existing G#-native code fixes are unaffected. A native equivalent may be proposed independently, but is not compatibility with the original extension.

### Phased follow-up slices

Each numbered item is a separately reviewable PR and follow-up issue, contingent on approval and results of prior slices:

1. Inventory a pinned set of upstream CA and xUnit rules against G# constructs, actions, versions, options, and expected benefit; publish the support matrix and limitations. Keep the existing broad notice. No rules enabled.
2. Add and test shared policy needed by one candidate: source locations, deterministic reporting, build/LSP severity and scoped suppression; explicitly test unsupported attribute suppression. Avoid a general bridge.
3. Port one symbol-based xUnit declaration rule such as xUnit1001, with upstream comparison, v2/v3 cases, and opt-in configuration; record measurements and limitations.
4. Port one independent CA symbol or operation rule with comparable parity and performance evidence. Add further CA rules only in individually scoped PRs.
5. If users need it, implement and test `SuppressMessage` and global targets as shared policy, including negative targets and generated code. Do not claim support before this lands.
6. Scope one trim/AOT dataflow gap using a failing example and publish-vs-build comparison; implement only if correctness, cost, and deduplication are demonstrated. ILLink remains the publish authority.
7. Reassess coverage, costs, and demand before any larger compatibility proposal. A separate ADR and maintainer approval are required for a Roslyn bridge or expanded language semantics.

## Amendment 2026-12-24: CA documentation category is not applicable (#6712)

The original family table did not assess the NetAnalyzers Documentation category. The maintainer classified it as not applicable to G#. Its only rule at the pinned version, CA1200 ("Avoid using cref tags with a prefix"), registers only a C# syntax-node action over `cref` attributes in C# documentation comments. It is C#-syntax-only, so it is a non-goal under this ADR, and a G# rule with the same intent would be a separate rule, not compatibility. The family table and the generated support matrix (`build/roslyn-rule-inventory.json`) record this classification.

## Consequences

Users get incremental, explicit compatibility and source-correct diagnostics without introducing Roslyn into gsc. Native ports can honor G# semantics and reuse existing infrastructure. They also incur per-rule implementation, upstream tracking and testing costs, so the set will be small and can lag upstream. Existing packages will continue to lack most rules; documentation and the notice must make that clear. An approved port cannot replace publish-time deployment checks. No compatibility or speed claim is inferred from this proposal alone.

## Alternatives considered

### Roslyn facade or C# projection bridge

A facade exposing Roslyn `Compilation`, `SemanticModel`, `ISymbol`, and `IOperation` over G# bound trees could reuse analyzer binaries in principle. In practice Roslyn APIs, drivers, syntax assumptions, language registrations, internal invariants, control-flow graphs, and version coupling make a faithful implementation a compiler-scale investment. A pinned, isolated host would still need full mapping, policy, failure isolation and upstream tracking; a fabricated facade cannot assert binary compatibility. An opt-in prototype might measure a limited subset, but this decision does not approve shipping it.

Running analyzers on the existing projection is cheaper but unsound for general diagnostics: elided bodies, synthetic invocation witnesses, omitted calls, degraded types, and `#line` declaration mappings do not preserve operations or control flow. A diagnostic may point at a witness rather than its G# cause, and missing diagnostics would look like success. ADR-0234 already rejects this as a general solution. Neither model removes suppression, editorconfig, deterministic ordering, LSP latency, or generated-code integration costs.

### G#-native selected ports

Chosen above. Bound-tree and symbol access provides G# locations and semantics and shares the existing host, but each rule must be implemented, tested, and tracked. Unlike a facade, this does not execute the upstream binary. It can cover neither every C# syntax rule nor every upstream release automatically.

### IL or metadata post-compile analysis

ILLink and other post-compile tools can analyze emitted CLR shape and reachable code without a Roslyn bridge. Metadata-only design checks are possible, but source-only facts, local scopes, editorconfig context and exact source spans may be lost; PDB mapping is conditional and generated or optimized IL can be ambiguous. Deterministic output, suppression attributes, severity and diagnostics ordering require explicit integration. Such a tool runs after emit, adds build/publish cost, and cannot replace responsive per-edit LSP diagnostics. Keep ILLink for publish; do not build a parallel generic IL analyzer in this slice.

### No additional support

This has the lowest implementation and maintenance cost and preserves the existing notice, native use-site warnings and ILLink publish checks. It leaves meaningful xUnit and CA feedback absent during development. Reject as the long-term default, but prefer it to a speculative or unsound bridge; defer any rule whose value and fidelity are not established.

## Amendment 2026-12-24: packaging, opt-in and IDs of native ports (#6714, #6715)

**Status**: Accepted (approved by the maintainer, 2026-12-24).

The Decision section does not say how ported rules ship or which IDs and severities they use. The maintainer approved this policy for every native port:

- **Packaging.** Ported rules ship inside `Gsharp.NET.Sdk` (under `tools/analyzers/`), not as separate NuGet packages.
- **Opt-in.** Each upstream family has one MSBuild property that adds its ported rules to `@(GsharpCodeAnalyzer)`, such as `GsharpEnableXunitAnalyzers` for xunit.analyzers. The default is off.
- **IDs.** A port keeps the upstream ID where the semantics are equivalent, as the Decision section requires. A port whose behavior differs materially uses a distinct G# ID.
- **Severity.** A port keeps the upstream default severity.
