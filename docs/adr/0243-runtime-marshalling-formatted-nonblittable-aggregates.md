# ADR-0243: Runtime marshalling for formatted non-blittable aggregates

- **Status**: Proposed
- **Date**: 2026-12-24
- **Phase**: P/Invoke and callback marshalling
- **Issue**: [#6600](https://github.com/DavidObando/gsharp/issues/6600)
- **Related**: [ADR-0086](0086-pinvoke-native-interop.md), [ADR-0092](0092-libraryimport-pinvoke-source-generator.md), [ADR-0093](0093-pinvoke-struct-marshalling.md), [ADR-0094](0094-pinvoke-ref-out-in-parameters.md), [ADR-0095](0095-pinvoke-function-pointer-marshalling.md), [ADR-0096](0096-pinvoke-marshalas-custom-marshallers.md), [ADR-0154](0154-test-oracle-strength.md), [ADR-0209](0209-handle-backed-imported-symbols.md), [ADR-0226](0226-pinvoke-return-marshalling-overrides.md), [ADR-0242](0242-target-aware-auto-charset-callback-fields.md), #6597, #6603

> Maintainer acceptance is needed before implementation. The maintainer decided on 2026-12-24 to pursue #6600; this ADR proposes how.

## Context

ADR-0093 §2 requires a blittable struct in a P/Invoke signature. The current `PInvokeBinder` reports GS0349 for a non-blittable struct both by value and behind `ref`, `out` or `in`. GS0352 covers other unsupported by-reference pointees. ADR-0096 §5 defers support for field-level marshalling in signatures.

PR #6606 (#6597) now emits `CharSet` flags and `FieldMarshal` rows for struct fields. It also treats a field with a marshalling attribute as non-blittable. The metadata is therefore correct, but the compiler still rejects the signature.

CoreCLR's built-in runtime marshaller supports some formatted (Sequential or Explicit) structs for `[DllImport]`. Field conversions depend on the managed field type and the marshal descriptor; charset matters for character and string fields, not Boolean fields. A formatted layout alone does not establish that a struct can be marshalled. For example, CoreCLR's `int32` marshalling rule rejects `UnmanagedType.U1`, the motivating annotation in #6600. A .NET 11 macOS probe confirmed that `Marshal.SizeOf` rejects that field but computes a native size for the corresponding Boolean form below.

### Failing example

```gsharp
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Sequential)
struct Options {
    @MarshalAs(UnmanagedType.U1)
    var Verbose bool
    var Level int32
}

@DllImport("native")
func configure(o Options) int32;          // GS0349
@DllImport("native")
func read_options(ref o Options) int32;   // GS0349
```

### C# comparison

C# can compile both declarations. With runtime marshalling enabled, `MarshalAs(U1)` selects a one-byte native Boolean. With `[assembly: DisableRuntimeMarshalling]`, the runtime ignores field `MarshalAs` and does not support `ref`, `out` or `in` in P/Invoke signatures. The by-value `Options` is unmanaged and does not require a field conversion under the disabled rules; its Boolean then uses the unmanaged one-byte representation independently of `MarshalAs`. Slice 0 records the compiler, analyzer and runtime outcomes separately.

## Decision

### 1. Scope: `@DllImport` with runtime marshalling

The compiler accepts a formatted, non-blittable aggregate in a `@DllImport` signature when:

1. The aggregate is a non-generic, non-by-ref-like struct with Sequential or Explicit layout. Existing formatted class rules in ADR-0093 §4 do not change.
2. Each field is one of these:
   - blittable under ADR-0093 §2;
   - a primitive with a verified default runtime representation or an explicit field `@MarshalAs` verified for that managed type and layout;
   - a `string` with a verified field representation, starting with inline `ByValTStr` with `SizeConst`; `ByValArray` similarly requires a verified element form and `SizeConst`;
   - a nested aggregate that meets these rules (checked recursively, with cycle detection). Auto layout at any depth stays rejected (ADR-0244).
3. The assembly does not have `@assembly: DisableRuntimeMarshalling` (§4).

Use ADR-0096 §3 as an inventory, not as a field compatibility table. A descriptor valid on a parameter need not be valid on a field. Admit each type, descriptor, layout and direction combination only after slice 0 verifies it. Keep the existing rejection otherwise, and name the first unsupported field and the reason.

### 2. One shared classifier

One function classifies an aggregate as blittable, runtime-marshallable or rejected. All three symbol sources use it:

| Source | Layout | Field marshalling | CharSet |
| --- | --- | --- | --- |
| G# source | `StructLayoutBinder` | `KnownAttributes.FindMarshalAs` | source `@StructLayout` |
| MetadataLoadContext imports | `StructLayoutAttribute` | `FieldAttributes.HasFieldMarshal` and the marshal blob | `StructLayoutAttribute.CharSet` |
| Handle-backed imports (ADR-0209) | `TypeAttributes.LayoutMask` and `ClassLayout` if present | `FieldMarshal` row | `TypeAttributes.StringFormatMask` |

The parity test in the evidence plan checks that the three sources give the same result for the same type.

`BlittableDetector.IsBlittable` keeps its meaning. Callbacks and other positions that need a blittable type do not change.

### 3. By-value and by-reference

- **By value**: verify that the callee sees the expected native representation.
- **`ref`, `out`, `in`**: verify the emitted parameter flags and copy direction against C# and the runtime. Prove both what the native side initially sees and which changes reach the caller. `@In` and `@Out` keep their CLR meaning. This amends the ADR-0094 pointee rule for verified aggregates.
- **Return values**: a non-blittable aggregate return is accepted only when the runtime supports it for the shape. Slice 0 records which shapes it supports. Other shapes keep GS0349.
- **Ownership**: do not admit pointer-backed fields until the runtime's allocation, ownership and cleanup rules are verified for that direction. Do not assume that a by-value or by-reference copy transfers ownership.

### 4. `DisableRuntimeMarshalling`

The compiler detects `@assembly: System.Runtime.CompilerServices.DisableRuntimeMarshalling` on the current compilation. With the attribute, it applies the .NET rules:

- An aggregate is accepted under the disabled rules only when it is unmanaged and has no Auto layout at any depth. Field `@MarshalAs` is ignored by the runtime. Warn when its descriptor has no effect.
- `ref`, `out` and `in` parameters are rejected.
- `SetLastError = true` is unsupported with runtime marshalling disabled. Slice 0 verifies the complete set of affected `@DllImport` options.

The attribute applies to the assembly that declares the P/Invoke, not the assembly defining the struct. An imported P/Invoke declaration is not re-emitted under the consuming assembly's marshalling policy.

### 5. Out of scope

- `@LibraryImport` remains unsupported for these aggregates under ADR-0092. This proposal does not change its classifier or diagnostics. A later ADR can add generated marshallers.
- `@UnmanagedCallersOnly` and unmanaged function-pointer callbacks keep GS0648 and GS0405, because callbacks cannot use runtime marshalling.
- Custom marshallers and `ICustomMarshaler` stay as defined by ADR-0096.
- Other P/Invoke signature types are covered by #6603.

### Amendments

When accepted, this ADR amends ADR-0093 §2 and §3, ADR-0094 (the pointee rule) and ADR-0096 §5. Those ADRs get a pointer to this one when it is accepted.

## Slice plan

| Slice | Content | Acceptance criteria |
| --- | --- | --- |
| 0 | Runtime evidence | C# probes record which by-value, `ref`, `out`, `in` and return shapes CoreCLR marshals on Linux and Windows, with and without `DisableRuntimeMarshalling`. |
| 1 | Shared classifier | The classifier returns the same result for each type in the matrix from source, MetadataLoadContext and handle-backed imports. No existing GS0349 test changes result for a blittable or rejected shape. |
| 2 | By-value `@DllImport` | The failing example's `configure` compiles. A native round-trip test shows the native function receives `Verbose` as one byte and `Level` at the C offset. The emitted `FieldMarshal` and `ClassLayout` rows match Roslyn's. |
| 3 | `ref`, `out`, `in` | `read_options` compiles. Native round-trip tests show copy-in and copy-out behavior for each mode. |
| 4 | `char`, `string` and nested aggregates | Round-trip tests for `CharSet.Ansi` and `Unicode`, `ByValTStr` and nested structs. |
| 5 | `DisableRuntimeMarshalling` | With the attribute, `ref` is rejected and field `@MarshalAs` produces the warning. Accepted cases agree with the CLR ABI; rejection need not use the same diagnostic as C#. |

## Evidence plan

Evidence uses counts and parity, not timing:

- A matrix of field kinds × {by value, `ref`, `out`, `in`, return} × {with, without `DisableRuntimeMarshalling`} × {source, MetadataLoadContext, handle-backed}. The test counts accepted, rejected and warning cells, and compares each with the C# result from slice 0.
- Metadata parity: `FieldMarshal`, `ClassLayout` and `TypeAttributes` rows match the Roslyn output for the same C# declaration.
- Native round-trip tests run on the CI OSes and assert the field values that the native side reads and writes.
- Each new test has an ADR-0154 red/green witness.

## Consequences

### Positive

- Common native APIs whose structs contain `bool`, `char` or `string` fields can be called from G#.
- Imported and source structs follow one set of rules.

### Negative

- Runtime marshalling has a cost on each call. The compiler does not hide it, and the docs will recommend blittable structs or `@LibraryImport` where performance matters.
- More shapes are accepted, so the diagnostic matrix and the tests grow.

## Alternatives considered

### Generated marshallers for `@LibraryImport` first

Deferred. It works with NativeAOT and `DisableRuntimeMarshalling`, but it needs generated code for each field kind and ownership rule. Runtime marshalling uses an existing, tested runtime path. Generated marshallers can come later.

### Treat fields with `@MarshalAs` as blittable

Rejected. Equal field size does not establish blittability. A `bool` field with `MarshalAs(U1)` is already one byte in managed storage but still follows the runtime's Boolean conversion rules when marshalling is enabled.

### Keep the rejection

Rejected because the maintainer chose to pursue #6600.

## References

- `src/Core/CodeAnalysis/Binding/BlittableDetector.gs`: aggregate blittability.
- `src/Core/CodeAnalysis/Binding/PInvokeBinder.gs`: aggregate signature and by-reference checks.
- `src/Core/CodeAnalysis/Symbols/MetadataStructLayout.gs`: metadata layout and field classification.
- [Disabled runtime marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/disabled-marshalling).
- [Type marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/type-marshalling).
