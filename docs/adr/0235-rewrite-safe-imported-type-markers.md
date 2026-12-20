# ADR-0235: Rewrite-safe imported type markers

- **Status**: Accepted
- **Date**: 2026-12-19
- **Related**: [#6662](https://github.com/DavidObando/gsharp/issues/6662), ADR-0078, ADR-0218

## Context

G# records data semantics, inheritance rules, and collection storage shapes in assembly metadata.
The legacy payloads identify types and primary storage fields by row token.
A CLR assembly rewriter can change these rows without changing the strings that contain the tokens.
The compiler can then read the metadata of a different type.

## Decision

Emit `GSharp.TypeSemantics.v2:` and `GSharp.MagicCollectionFields.v2:` assembly metadata keys with the declaring CLR definition name as the suffix.
Use declared metadata field names for primary storage in the new type payload.
Both import models use the new format when the assembly has it.
They do not fall back to legacy rows for individual types in that assembly.

Keep emitting the legacy markers for older consumers.
Continue to read them for assemblies that have only that format.

## Consequences

Changing only metadata row order does not change these G# semantics.
Older consumers still require the old row numbers.
Rebuild or remap legacy assemblies before using them after a rewrite that changes row numbers.
Tools that rename types or fields must update the corresponding name-keyed payloads.

## Alternatives considered

Type- and field-level custom attributes could also follow the metadata rows.
The new assembly metadata keys reuse the existing attribute and avoid adding new attribute types to every assembly.
