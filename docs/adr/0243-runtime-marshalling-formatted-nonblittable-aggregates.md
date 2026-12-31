# ADR-0243: Runtime marshalling for formatted non-blittable aggregates

- **Status**: Accepted
- **Date**: 2026-12-24
- **Phase**: P/Invoke and callback marshalling
- **Issue**: [#6600](https://github.com/DavidObando/gsharp/issues/6600)
- **Related**: [ADR-0086](0086-pinvoke-native-interop.md), [ADR-0092](0092-libraryimport-pinvoke-source-generator.md), [ADR-0093](0093-pinvoke-struct-marshalling.md), [ADR-0094](0094-pinvoke-ref-out-in-parameters.md), [ADR-0095](0095-pinvoke-function-pointer-marshalling.md), [ADR-0096](0096-pinvoke-marshalas-custom-marshallers.md), [ADR-0154](0154-test-oracle-strength.md), [ADR-0209](0209-handle-backed-imported-symbols.md), [ADR-0226](0226-pinvoke-return-marshalling-overrides.md), [ADR-0242](0242-target-aware-auto-charset-callback-fields.md), #6597, #6603, [#6920](https://github.com/DavidObando/gsharp/issues/6920)

> The maintainer accepted this decision on 2026-12-30 in [#6920](https://github.com/DavidObando/gsharp/issues/6920).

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

This branch applies only when the declaring assembly has runtime marshalling enabled. The disabled branch is §4. In the enabled branch, the compiler accepts a formatted, non-blittable aggregate in a `@DllImport` signature when:

1. The aggregate is a non-generic, non-by-ref-like struct with Sequential or Explicit layout. Existing formatted class rules in ADR-0093 §4 do not change.
2. Each field is one of these:
   - blittable under ADR-0093 §2;
   - a primitive with a verified default runtime representation or an explicit field `@MarshalAs` verified for that managed type and layout;
   - a `string` with the verified inline `ByValTStr` representation and a positive `SizeConst`;
   - a nested aggregate that meets these rules (checked recursively, with cycle detection). Auto layout at any depth stays rejected (ADR-0244).

Use ADR-0096 §3 as an inventory, not as a field compatibility table. A descriptor valid on a parameter need not be valid on a field. The §3 table is an allowlist: a position or field form without a verified acceptance row keeps GS0349. Name the first unsupported field and the reason.

### 2. One shared classifier

One function classifies an aggregate as blittable, runtime-marshallable or rejected. All three symbol sources use it:

| Source | Layout | Field marshalling | CharSet |
| --- | --- | --- | --- |
| G# source | `StructLayoutBinder` | `KnownAttributes.FindMarshalAs` | source `@StructLayout` |
| MetadataLoadContext imports | `StructLayoutAttribute` | `FieldAttributes.HasFieldMarshal` and the marshal blob | `StructLayoutAttribute.CharSet` |
| Handle-backed imports (ADR-0209) | `TypeAttributes.LayoutMask` and `ClassLayout` if present | `FieldMarshal` row | `TypeAttributes.StringFormatMask` |

Import parity alone is not enough. For newly admitted aggregates and the new managed pointer rule in ADR-0244, an instance field named `_dummyPrimitive`, `_dummy`, or `_dummyIntPtr` in a reference assembly makes the layout unknown, including when nested. Reject the new shape rather than infer layout from the placeholder. Detect reference assemblies by `ReferenceAssemblyAttribute`, not by path.

Keep the existing blittable path unchanged except for `System.DateTime` and `System.DateTimeOffset` from the framework, which are explicitly rejected, including when nested. Identify the framework types by symbol identity, not by name alone. The .NET 10 reference pack marks them Sequential, but their CoreLib implementations are Auto. Both import readers must reject both representations. Keep `Guid` and `CLong` as positive controls: their reference shapes also contain placeholders, but their existing blittable signatures continue to work.

### 3. By-value and by-reference

This table proposes the launch scope and distinguishes ABI expectations from evidence. For admitted fields, `ref` uses the CLR's input/output marshalling and `out` does not require the previous managed value. `in` does not guarantee a copy: the CLR may pin compatible storage, making native writes visible to managed code even without a copy-back step. G# follows the CLR and does not add a defensive copy. `@In` and `@Out` keep their CLR meaning; unverified direction overrides remain rejected.

The C# probe in `build/native-abi/issue6600.py` compares the native argument address with the managed storage address, then checks the fields after a native write. On macOS arm64, the addresses matched and the write was visible for both Sequential and Explicit `in` parameters with Unicode `char` or `I2`/`U2` `char` fields. The addresses differed and the write was not visible for the ANSI `char` and `U1` Boolean controls.

The [Linux](https://github.com/DavidObando/gsharp/actions/runs/52949078459/job/163933892892) and [Windows](https://github.com/DavidObando/gsharp/actions/runs/52949078459/job/163933892624) C# probes also observed the writes for Unicode `char` and `I2`/`U2` `char`. For `CharSet.Auto`, Windows observed the writes and Linux did not.

| Field or shape | Proposed disposition with runtime marshalling enabled | Evidence so far |
| --- | --- | --- |
| `bool` without `MarshalAs` | Verify by value and `ref`/`in`/`out` using 4-byte native `BOOL`, not C `_Bool`. Returns stay rejected at launch. | CoreCLR's default field marshaler uses `WINBOOL` on every OS. |
| `bool` with `I1` or `U1` | Verify by value and `ref`/`in`/`out` using a one-byte native Boolean. Verify returns with `U1` only. | macOS arm64 CoreCLR round trips verified `U1` for all positions, including no copy-back for `in`. |
| Unannotated `char`, Sequential or Explicit | Verify by value and `ref`/`in`/`out` with `CharSet.Ansi`/unspecified, `Unicode`, and `Auto`. Match the runtime field ABI on each OS, including the per-OS choice with `Auto`, without a Windows deployment contract. Returns stay rejected at launch. | Source confirms the charset-dependent field path; require native size and field-value checks on each OS. |
| `char` with `I2` or `U2` | Verify by value and `ref`/`in`/`out` using a two-byte native value. Returns stay rejected at launch. | CoreCLR selects a two-byte field representation. |
| Inline `ByValTStr` with positive `SizeConst` | Verify by value, `ref`/`in`/`out`, and returns using the containing charset. | macOS arm64 CoreCLR return verified. |
| Inline `ByValArray`, other descriptors, pointer-backed `string` (including defaults, `LPStr`, `LPWStr`, `LPUTF8Str`, or `BStr`) | Reject at launch with GS0349. Do not allocate, transfer, replace or free pointer-backed strings: allocator and ownership differ by descriptor and direction. | Not in launch scope. |
| `int32` with `U1`, Auto layout, unknown layout | Reject with GS0349. | `int32`/`U1` rejected on macOS and in CoreCLR's field marshaler. |
| Aggregates with nested structs or more than one field that needs runtime conversion | Verify by value and `ref`/`in`/`out` only, with no rejected fields; returns stay rejected at launch. The `bool`/`U1` and `ByValTStr` return rows describe otherwise-blittable flat structs with one field that needs conversion. | Require native offset, padding and direction tests; one verified field does not verify the containing ABI. |

### 4. `DisableRuntimeMarshalling`

The compiler detects `@assembly: System.Runtime.CompilerServices.DisableRuntimeMarshalling` on the declaring compilation. This is a separate no-conversion branch, not the §3 allowlist. It also closes the declaration-validation gap tracked by [#6920](https://github.com/DavidObando/gsharp/issues/6920), including the inner P/Invoke of `@LibraryImport`.

| Shape with runtime marshalling disabled | Decision |
| --- | --- |
| Supported unmanaged scalar or pointer, without an interop rejection in ADR-0244 | Allow by value or return under the documented no-conversion ABI; `bool` is one byte and `char` is two bytes. |
| A type already accepted as blittable | Keep accepting the type by value or return, subject to the existing position rules and the explicit framework `DateTime`/`DateTimeOffset` rejection in §2. Other disabled-signature restrictions below still apply. |
| Non-generic, non-by-ref-like unmanaged struct with verified Sequential or Explicit layout, recursively including its inline fields | Allow by value or return in `@DllImport`; field `MarshalAs` and charset no longer select the field ABI. Warn at the signature use when a field descriptor is ignored (proposed GS0710), including for an imported struct; retain the metadata for consumers that use runtime marshalling. |
| Aggregate with a managed field, Auto/unknown layout, or otherwise ineligible under the preceding row | GS0349; keep GS0351 for class returns. |
| `string`, arrays/slices, delegates, handle wrappers, or another managed non-aggregate parameter/return | GS0323 when the inner P/Invoke still has a managed type. An existing `@LibraryImport` string parameter or return with explicit UTF-8 or UTF-16 marshalling is valid: the managed wrapper converts it to a pointer without using the CLR marshaller. |
| Any `ref`, `out` or `in`, even for `int32` | GS0352 with a disabled-marshalling-specific message. |
| `SetLastError: true`, `PreserveSig: false`, `@LCIDConversion`, or a variadic signature | GS0326 at the option or declaration, with a disabled-marshalling-specific reason. Reject `PreserveSig: false` conservatively because it requests a signature transformation. `BestFitMapping` and `ThrowOnUnmappableChar` do not invalidate otherwise supported signatures. |
| Parameter or return `MarshalAs` requiring a conversion | GS0360 at the descriptor. Same-width integer descriptors, including `Error` for a 32-bit HRESULT and descriptors for the underlying type of an enum, do not require a conversion. Signedness alone does not disqualify an integer descriptor. |
| `@LibraryImport` with an aggregate accepted only by this ADR | GS0349. Existing supported, non-converting signatures may continue, but both the declaration and the actual generated inner P/Invoke must pass the disabled-branch validation. |

The attribute applies to the assembly that declares the P/Invoke, not the assembly defining the struct. An imported P/Invoke declaration is not re-emitted under the consuming assembly's marshalling policy.

### 5. Out of scope

- No new aggregate marshaller for `@LibraryImport`. Validate existing stubs under §4; do not change their marshalling eligibility when runtime marshalling is enabled.
- No runtime conversions for `@UnmanagedCallersOnly` or unmanaged function-pointer callbacks. Keep GS0648 and GS0405 except where [ADR-0242 §2](0242-target-aware-auto-charset-callback-fields.md#2-assembly-wide-disableruntimemarshalling) accepts an unmanaged aggregate without conversions.
- Custom marshallers and `ICustomMarshaler` stay as defined by ADR-0096.
- Other P/Invoke signature types are covered by #6603.

### Amendments

When accepted, this ADR amends ADR-0093 §2 and §3 (including correcting the default `bool` field representation to a four-byte `BOOL` on Unix as well as Windows), ADR-0094 (the pointee rule), ADR-0096 §5, and ADR-0092's disabled-marshalling stub validation. Those ADRs get a pointer to this one when it is accepted.

### Accepted constraints

- Restrict launch support to verified table rows, with no pointer-backed string fields, inline arrays, or unverified return or direction overrides.
- Fail closed on placeholder layouts only for newly admitted shapes. Breaking change: reject the framework's `DateTime` and `DateTimeOffset` where the current reference-assembly blittable path can accept them.
- Under disabled marshalling, validate the actual `@LibraryImport` inner signature after the existing explicit string conversion. Do not add new generated conversions.

## Slice plan

| Slice | Content | Acceptance criteria |
| --- | --- | --- |
| 0 | Runtime evidence | Probe CoreCLR on Linux, Windows and macOS with and without `DisableRuntimeMarshalling`. Update the §3 table in this ADR with a final accept/reject disposition per field, layout, position and platform before slice 1. Reject unverified cases; do not infer support from import parity or another platform. |
| 1 | Shared classifier | Verify source and both import paths. Preserve existing results except for the explicit framework `DateTime`/`DateTimeOffset` rejection. Test `Guid` by value and `ref` with runtime marshalling enabled, `Guid` by value under both modes, and `CLong` parameter and return under both modes. |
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

Deferred. Generated marshalling can expand `@LibraryImport` support, but it needs code for each field kind and ownership rule. It is not a prerequisite for NativeAOT: preliminary macOS NativeAOT probes passed `@DllImport` by value, `ref`, `out`, and return. This ADR's acceptance evidence targets CoreCLR; NativeAOT and Mono parity are not claimed.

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
