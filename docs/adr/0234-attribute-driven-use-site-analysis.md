# ADR-0234: Attribute-driven use-site analysis

- **Status**: Accepted
- **Date**: 2026-12-18
- **Phase**: Tooling parity
- **Related**: ADR-0027, ADR-0169, ADR-0175, ADR-0209, #6576, #6579

## Context

Roslyn `DiagnosticAnalyzer` implementations receive Roslyn syntax, symbols, and semantic models. G# has a distinct compiler model, so those analyzers cannot execute directly on G# source. A Roslyn shim would either lose language-specific facts or duplicate most of the compiler.

The high-value Roslyn rules reported by trim, AOT, and API-preview scenarios are driven by stable CLR attributes. G# already has a binder use-site path for `ObsoleteAttribute` and normal severity suppression infrastructure.

## Decision

Use one semantic bound-tree walker to inspect each finalized member selection before lowering.
Declaration type uses remain deferred until attributes and lexical declaration contexts are complete.
Both paths share attribute decoding, suppression, severity, and deterministic reporting.
Compilation supplies diagnostic policy separately from incremental body-cache options, including native-protocol passes.
Synthetic functions retain their enclosing function for lexical annotation and suppression queries.
Declaration contexts are built by one shared collector and installed in every body-pass scope, including property and event accessors, delegates, enums, and enum members.
Rich anonymous-object methods run the same walk and retain the results with their cached bodies.
The walker inspects retained members for patterns, range loops, composite construction and stores, default-interface accesses, and both base-initializer representations.
Using, deconstruction, collection population, imported clones, conversions, and index or range access already bind their selected member operations.
For custom awaiters, asynchronous enumeration, and interpolated-string handlers, the walker uses the same member queries as lowering.
Range rewrites retain the selected enumeration operations and replace the bound receiver if it changes.
Deferred attribute applications retain the constructor and named members, including setters and file-level applications.
Use-site selection follows imported projections and resolves event backing fields to their events for reads and writes.
Deferred use-site reports preserve the selected candidate's incremental binding premise.
Attribute decoding follows substituted fields, methods, and properties to their original definitions.
The analyzer does not add unsupported language protocols, such as selecting a custom `CollectionBuilder` factory or translating query comprehensions into LINQ calls.

G# reports the following from source-bound and imported symbols:

- `ExperimentalAttribute` uses its `DiagnosticId` as an error. A caller in a matching experimental scope, including assembly and module scope, receives no diagnostic. `UrlFormat`, `NoWarn`, editorconfig severity, and scoped suppression use existing diagnostic paths.
- `RequiresUnreferencedCodeAttribute` reports IL2026 when `EnableTrimAnalyzer` is enabled.
- `RequiresDynamicCodeAttribute` reports IL3050 when `EnableAotAnalyzer` is enabled.
- `RequiresAssemblyFilesAttribute` reports IL3002 when `EnableSingleFileAnalyzer` is enabled.

The SDK infers these switches after project properties, using the same publish properties as the C# SDK. Explicit `false` values take precedence. A caller marked with the same `Requires*` attribute does not warn. `UnconditionalSuppressMessageAttribute` suppresses the corresponding use site.
Assembly and module suppressions require a matching `member` or `type` scope and documentation-ID target.
A check ID can include the optional `:description` suffix.
Property, indexer, and event uses inspect only the selected accessor, not unused accessors.
Attribute messages are literal format arguments.

`ObsoleteAttribute` retains GS0204 and warning severity unless `IsError` is true.
Custom `DiagnosticId` and `UrlFormat` values override the default ID and help link. `NoWarn` and explicit severity overrides also apply to declaration uses.
The embedded-reference compatibility marker on imported by-ref-like types is not a deprecation.

Imported metadata uses direct metadata readers in handle mode and `CustomAttributeData` in reflection mode. This includes type, member, and assembly attributes.

The SDK still forwards Roslyn analyzer packages to gsgen for source generators. It does not execute their `DiagnosticAnalyzer` rules against G# source. When such analyzer references exist, the SDK emits one high-importance informational message. `GsharpSuppressRoslynAnalyzerNotice=true` opts out.

## Consequences

This covers the trim/AOT diagnostics requested by #6576 and the complete `ExperimentalAttribute` use-site behavior requested by #6579 without a second analyzer model.

General Roslyn rules such as NetAnalyzers policy and xUnit analyzer rules remain out of scope. Follow-up issue #6609 owns a faithful G# execution or porting bridge.

The diagnostics reference, SDK guide, and tooling analyzer guide describe the boundary and controls.

## Alternatives considered

### Run Roslyn analyzers on a C# projection

Rejected. A syntax projection cannot represent G# semantics faithfully and would produce missing or incorrect diagnostics.

### Link Roslyn into gsc

Rejected by ADR-0027. It would couple the compiler to one Roslyn version and still require a semantic-model bridge.

### Add checks to each overload-resolution branch

Rejected. Independent source, imported, constrained, and accessor paths can miss individual callbacks.
The shared semantic walker observes finalized selections without repeating overload resolution.
