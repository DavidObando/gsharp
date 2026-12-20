# ADR-0236: Imported required members

- **Status**: Accepted
- **Date**: 2026-12-19
- **Phase**: CLR interop
- **Related**: ADR-0117, ADR-0209, #6623

## Context

C# APIs can require callers to initialize marked fields and properties. Their constructors carry compatibility attributes that older compilers reject. Rejecting every such constructor blocks correctly initialized objects, including source-generated ASP.NET endpoints. Ignoring the attributes without enforcing the contract would permit incorrect programs.

## Decision

For imported object construction, collect the actual fields and properties assigned by the initializer and check the required members of the type and its base classes. An override and its inherited virtual slot are one requirement, reported using the most-derived marked override; an unrelated member with the same name does not satisfy it. Collection population is not assignment. Report GS0651 for each missing required member. Constructors marked `SetsRequiredMembers` fulfill the contract themselves. Explicit zero construction of an imported value type is checked; `default(T)` remains zero initialization.

Apply the same contract to composite literals, object-initializer suffixes, collection initializers, and structural projections. A constructor's `RequiredMembers` compiler-feature marker is recognized only for a readable contract that is checked. Other required features remain unsupported. Suppress Roslyn's accompanying error-obsolete compatibility marker only when its required-member contract and marker identify it; retain ordinary obsolete diagnostics. Unsupported uses outside these construction paths, including base-constructor selection, retain GS0644.

Types whose required members cannot be guaranteed by an accessible parameterless constructor do not satisfy `init()` or `new()` constraints, including on imported generic methods and when compatibility markers are absent. Both imported metadata modes follow the same rules. If the required-member metadata cannot be read, construction fails closed.

## Consequences

Correctly initialized imported required-member objects can be constructed without suppressing unrelated feature or obsolete diagnostics. Programs omitting a member receive a specific error instead of a generic unsupported-feature error. Implicit base-constructor enforcement and declared G# required members are not introduced by this decision.

## Alternatives considered

### Ignore the compatibility attributes

Rejected: it silently accepts constructors that leave required members uninitialized.

### Reject all required-member constructors

Rejected: it prevents valid object initializers and generated code even when every member is supplied.
