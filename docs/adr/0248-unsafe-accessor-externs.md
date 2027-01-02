# ADR-0248: Runtime-implemented UnsafeAccessor declarations

- **Status**: Accepted
- **Date**: 2026-12-31
- **Phase**: Compiler/runtime interoperability
- **Related**: #7304

## Context

The .NET `UnsafeAccessorAttribute` lets a static method access a non-public member without emitting a managed body. Source generators use it for init-only JSON setters and positional data-class constructors. G# currently treats its body-less declarations like ordinary functions and reports GS0325. Treating them as P/Invoke methods would add an incorrect native-library mapping.

The compiler must preserve the attribute and the declared signature, skip body analysis, and emit a runtime-implemented method without an IL body. It must recognize the platform attribute by runtime type identity so a user-defined type with the same name cannot claim runtime behavior.

## Decision

A top-level function or class `shared` method marked with the platform `UnsafeAccessorAttribute` and terminated by `;` is a runtime-implemented extern function. It must be static, non-async, and have no body. The compiler retains the attribute and signature, emits the standard `IL | Managed` implementation flags with no method body or P/Invoke `ImplMap`. The CLR resolves the target member when the accessor runs.

Reject body-bearing, instance, async/suspending, interface, and mixed P/Invoke declarations with GS0326. Do not resolve the target member during G# compilation; the runtime's `UnsafeAccessor` rules remain authoritative.

Use one `IsExtern` classification for body binding, analyses, and lowering. Keep `IsPInvoke` specific to native imports.

## Consequences

- Generated JSON code can set init-only properties and positional data-class values.
- Hand-written G# accessors can call private members while keeping the same runtime and Native AOT behavior as C#.
- Invalid source shapes receive a diagnostic instead of producing an unusable method.
- The runtime attribute remains in emitted metadata; the compiler does not synthesize an IL stub or native import row.

## Alternatives considered

- Rewrite init-only members as settable properties: rejected because it changes the model contract and makes JSON source generation unusable for common types.
- Emit an empty IL body: rejected because it would return default values or skip writes instead of accessing the target member.
- Reuse the P/Invoke emitter: rejected because `UnsafeAccessor` has no native library, entry point, or `ImplMap`.
