# ADR-0243: Runtime marshalling for formatted non-blittable aggregates

- **Status**: Proposed
- **Date**: 2026-12-24
- **Phase**: P/Invoke and callback marshalling
- **Issue**: [#6600](https://github.com/DavidObando/gsharp/issues/6600)
- **Related**: [ADR-0086](0086-pinvoke-native-interop.md), [ADR-0092](0092-libraryimport-pinvoke-source-generator.md), [ADR-0093](0093-pinvoke-struct-marshalling.md), [ADR-0094](0094-pinvoke-ref-out-in-parameters.md), [ADR-0095](0095-pinvoke-function-pointer-marshalling.md), [ADR-0096](0096-pinvoke-marshalas-custom-marshallers.md), [ADR-0154](0154-test-oracle-strength.md), [ADR-0209](0209-handle-backed-imported-symbols.md), [ADR-0226](0226-pinvoke-return-marshalling-overrides.md), [ADR-0242](0242-target-aware-auto-charset-callback-fields.md), #6597, #6603

> Maintainer acceptance is needed before implementation. The maintainer decided on 2026-12-24 to pursue #6600; this ADR proposes how.

## Context

ADR-0093 §2 accepts a struct in a P/Invoke signature only when it is blittable. A struct that contains `bool`, `char` or `string`, or a field with `@MarshalAs`, is rejected with GS0349. ADR-0094 rejects the same structs as `ref`, `out` and `in` pointees with GS0352. ADR-0096 §5 defers field-level `@MarshalAs` to a later ADR.

PR #6606 (#6597) now emits `CharSet` flags and `FieldMarshal` rows for struct fields. It also treats a field with a marshalling attribute as non-blittable. The metadata is therefore correct, but the compiler still rejects the signature.

CoreCLR's built-in runtime marshalling can marshal these structs for `[DllImport]`. It copies a formatted (Sequential or Explicit) struct to a native buffer, converting each field according to its type, `MarshalAs` and the struct's `CharSet`. C# depends on this behavior.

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
func read_options(ref o Options) int32;   // GS0352
```

### C# comparison

C# compiles both declarations. The runtime marshals `Options` by value and by reference, using `MarshalAs(U1)` for `Verbose`. With `[assembly: DisableRuntimeMarshalling]`, the runtime ignores field `MarshalAs`, does not support `ref`, `out` and `in` parameters, and rejects such calls. Slice 0 records whether C# or its interop analyzers report these cases at compile time.

## Decision

### 1. Scope: `@DllImport` with runtime marshalling

The compiler accepts a formatted, non-blittable aggregate in a `@DllImport` signature when:

1. The aggregate is a struct, or a class with an explicit Sequential or Explicit layout (ADR-0093 §4). The layout must be Sequential or Explicit, and the type must not be generic or by-ref-like.
2. Each field is one of these:
   - blittable under ADR-0093 §2;
   - `bool`, `char` or `string`, with the native form set by the struct's `CharSet` or by a field `@MarshalAs`;
   - a primitive or `string` field with an `@MarshalAs` that is valid for the field under the ADR-0096 §3 table, extended for field-only values (`ByValTStr` with `SizeConst`, and `ByValArray` with `SizeConst` for fixed-size arrays);
   - a nested aggregate that meets these rules (checked recursively, with cycle detection).
3. The assembly does not have `[assembly: DisableRuntimeMarshalling]` (§4).

All other shapes keep GS0349 or GS0352. A new diagnostic text names the first rejected field and the reason.

### 2. One shared classifier

One function classifies an aggregate as blittable, runtime-marshallable or rejected. All three symbol sources use it:

| Source | Layout | Field marshalling | CharSet |
| --- | --- | --- | --- |
| G# source | `StructLayoutBinder` | `KnownAttributes.FindMarshalAs` | source `@StructLayout` |
| MetadataLoadContext imports | `StructLayoutAttribute` | `FieldAttributes.HasFieldMarshal` and the marshal blob | `StructLayoutAttribute.CharSet` |
| Handle-backed imports (ADR-0209) | `ClassLayout` row and `TypeAttributes` | `FieldMarshal` row | `TypeAttributes.StringFormatMask` |

The parity test in the evidence plan checks that the three sources give the same result for the same type.

`BlittableDetector.IsBlittable` keeps its meaning. Callbacks and other positions that need a blittable type do not change.

### 3. By-value and by-reference

- **By value**: the runtime copies the struct to native memory and frees the native copy after the call. A `string` field is not owned by the callee, unless the callee documents otherwise.
- **`ref`**: the runtime copies in and copies out. This amends the ADR-0094 pointee rule for these aggregates.
- **`out`**: the runtime copies out only.
- **`in`**: the runtime copies in only. `@In` and `@Out` on a `ref` parameter keep their CLR meaning.
- **Return values**: a non-blittable aggregate return is accepted only when the runtime supports it for the shape. Slice 0 records which shapes it supports. Other shapes keep GS0349.
- **Classes**: classes remain by-reference only, and a class return remains GS0351 (ADR-0093 §4).

### 4. `DisableRuntimeMarshalling`

The compiler detects `[assembly: System.Runtime.CompilerServices.DisableRuntimeMarshalling]` on the current compilation. With the attribute, it applies the .NET rules:

- An aggregate is accepted only when it is unmanaged and has no Auto-layout fields. Field `@MarshalAs` is ignored, and the compiler reports a warning that it has no effect.
- `ref`, `out` and `in` parameters are rejected.
- `SetLastError` and the other disabled `@DllImport` options are rejected.

The attribute applies to the assembly that declares the P/Invoke, so the compiler checks the declaring assembly for imported P/Invoke declarations too.

### 5. Out of scope

- `@LibraryImport` keeps GS0349. A later ADR can add generated marshallers for these aggregates.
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
| 5 | `DisableRuntimeMarshalling` | With the attribute, `ref` is rejected and field `@MarshalAs` produces the warning. Diagnostics match the C# result for each matrix cell. |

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

Rejected. A `bool` field with `MarshalAs(U1)` has a different native size from its managed size, so passing it without marshalling corrupts memory.

### Keep the rejection

Rejected because the maintainer chose to pursue #6600.

## References

- `src/Core/CodeAnalysis/Binding/BlittableDetector.gs`: `IsBlittableStruct`, `IsImportedValueType` and `ClassifyImpl`.
- `src/Core/CodeAnalysis/Binding/PInvokeBinder.gs`: `IsSupportedMarshallingType`.
- `src/Core/CodeAnalysis/Symbols/MetadataAttributes.gs`: handle-backed `CharSet`.
- [Disabled runtime marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/disabled-marshalling).
- [Type marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/type-marshalling).
