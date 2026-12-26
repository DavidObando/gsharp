# ADR-0244: Explicit `StructLayout(LayoutKind.Auto)`

- **Status**: Proposed
- **Date**: 2026-12-24
- **Phase**: Type layout and interop
- **Issue**: [#6601](https://github.com/DavidObando/gsharp/issues/6601)
- **Related**: [ADR-0093](0093-pinvoke-struct-marshalling.md), [ADR-0122](0122-unsafe-context-unmanaged-pointers.md), [ADR-0125](0125-fixed-pinned-statement.md), [ADR-0135](0135-unmanaged-constraint-and-sizeof.md), [ADR-0154](0154-test-oracle-strength.md), [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md), #6597

> Maintainer acceptance is needed before implementation. The maintainer decided on 2026-12-24 to pursue #6601; this ADR proposes how.

## Context

ADR-0093 §1 accepts only `LayoutKind.Sequential` and `LayoutKind.Explicit`. `@StructLayout(LayoutKind.Auto)` is rejected with GS0346 in `StructLayoutBinder`. Structs default to Sequential and classes default to Auto, as in C#.

C# accepts `[StructLayout(LayoutKind.Auto)]` on structs. Programs use it to let the runtime reorder fields and reduce padding. When cs2gs keeps the attribute, the G# output fails with GS0346. When the attribute is removed, the layout changes to Sequential.

### Failing example

```gsharp
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Auto)   // GS0346
struct Entry {
    var Flag bool
    var Value int64
    var Small int16
}
```

### C# comparison

C# compiles `Entry` and emits `TypeAttributes.AutoLayout`, so `typeof(Entry).StructLayoutAttribute.Value` is `LayoutKind.Auto`. The runtime may reorder the fields. The C# compiler and the CLR reject different uses:

- `[FieldOffset]` on a field of a type without Explicit layout (CS0636).
- A `[DllImport]` declaration can compile with an Auto-layout struct. CoreCLR can reject the call with `MarshalDirectiveException`, as observed with an otherwise unmanaged Auto-layout struct on macOS. Use slice 0 to record the results for each signature and runtime.

An unmanaged Auto-layout struct with a fixed-size buffer compiled and ran on macOS with .NET 11. The probe used `sizeof`, pointer indexing, `stackalloc`, and an `unmanaged` constraint. Slice 0 extends that comparison to the other supported platforms and operations:

- `sizeof(Entry)` and pointers to `Entry` are allowed in unsafe code when the struct is unmanaged; the runtime computes the size.
- A fixed-size buffer is allowed in an Auto-layout struct.
- `Entry` satisfies the `unmanaged` constraint.

## Decision

### 1. Language and metadata

1. `@StructLayout(LayoutKind.Auto)` is accepted on structs and classes. GS0346 remains for values that are not `LayoutKind` members.
2. The emitter writes `TypeAttributes.AutoLayout`. A `ClassLayout` row is written only when `Pack` or `Size` is given, as in C#; slice 0 confirms the C# behavior for `Pack` and `Size` with Auto.
3. On a class, explicit Auto preserves the default layout kind. Explicit `CharSet`, `Pack` and `Size` are separate metadata inputs; do not infer from `AutoLayout` that those inputs can be discarded. Slice 0 verifies their metadata and runtime behavior.
4. `@FieldOffset` on a field of an Auto-layout type keeps GS0348.
5. Reflection reports `LayoutKind.Auto`, and the G# metadata reader reads the layout back from both MetadataLoadContext and handle-backed imports.

### 2. Layout-sensitive operations

| Operation | Decision |
| --- | --- |
| `sizeof(T)` | Allowed where C# allows it. The compiler emits the `sizeof` opcode and never folds a constant for an Auto-layout type. |
| Pointer `*T`, pointer arithmetic, `stackalloc` | Allowed where C# allows it. The stride uses the `sizeof` opcode (the same path as #6766). |
| `fixed` statement over a field | Allowed, as for other structs (ADR-0125). |
| Fixed-size buffer field | Follows C# after slice 0 verification. |
| `unmanaged` constraint | Follows C# after slice 0 verification. ADR-0135's `IsUnmanaged` query does not change unless slice 0 shows C# differs. |
| `Unsafe.SizeOf[T]()` | No compiler change; the runtime computes it. |

### 3. Interop boundaries stay rejected

For G# interop validation, reject an Auto-layout aggregate even when all its fields are unmanaged. Keep these positions out of scope:

- a `@DllImport` or `@LibraryImport` parameter, return, or `ref`, `out` or `in` pointee (use the applicable interop diagnostic; for example GS0349 for a non-blittable struct in `@DllImport`);
- an `@UnmanagedCallersOnly` parameter or return, or an unmanaged function-pointer callback (GS0648 or GS0405);
- a field of an aggregate that reaches any of the positions above, checked recursively;
- the runtime-marshalled aggregates of [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md), also when runtime marshalling is disabled. The `CharSet.Auto` proposal in [ADR-0242](0242-target-aware-auto-charset-callback-fields.md) does not change these layout restrictions.

The GS0349 message for this case says that the type has Auto layout and that Sequential or Explicit is needed.

### 4. cs2gs

cs2gs keeps `@StructLayout(LayoutKind.Auto)` when the C# source has it, and the output then compiles. A cs2gs corpus test confirms this.

### Amendment

When accepted, this ADR amends ADR-0093 §1. ADR-0093 gets a pointer to this one when it is accepted.

## Slice plan

| Slice | Content | Acceptance criteria |
| --- | --- | --- |
| 0 | C# evidence | C# probes record the diagnostics and runtime results for `sizeof`, pointers, fixed buffers, `unmanaged`, `Pack`/`Size` with Auto, and P/Invoke use. Rows in §2 that differ from the probes are corrected before slice 1. |
| 1 | Binder and emit | The failing example compiles. `typeof(Entry).StructLayoutAttribute.Value` is `Auto` at run time. The `TypeDef` flags and `ClassLayout` rows match Roslyn's for the same declaration. |
| 2 | Layout-sensitive operations | `sizeof`, pointer and `stackalloc` tests run and pass ILVerify. IL tests show the `sizeof` opcode, not a constant. |
| 3 | Interop rejection | Each position in §3 reports its diagnostic for a direct and a nested Auto-layout struct, from source and from both import paths. |
| 4 | cs2gs | A corpus test translates a C# struct with `LayoutKind.Auto` and the G# output keeps the attribute and compiles. |

## Evidence plan

Evidence uses counts and parity, not timing:

- Metadata parity with Roslyn: `TypeAttributes` layout bits and `ClassLayout` rows for {struct, class} × {no `Pack`/`Size`, `Pack`, `Size`}.
- A diagnostic matrix for the §2 and §3 positions, with counts of accepted and rejected cells compared with the C# results from slice 0.
- IL counts: the number of `sizeof` opcodes and constant strides for Auto-layout pointer arithmetic.
- Each new test has an ADR-0154 red/green witness.

## Consequences

### Positive

- C# code that uses `LayoutKind.Auto` translates without errors or layout changes.
- Reflection reports the declared layout.

### Negative

- Users may expect an Auto-layout struct to work with P/Invoke because its fields are blittable. The GS0349 message must explain this.

## Alternatives considered

### Keep the rejection

Rejected because the maintainer chose to pursue #6601.

### Accept the attribute and emit Sequential

Rejected. Reflection would report a layout that the source does not state, and the runtime could not reorder fields.

### Accept only on classes

Rejected. Classes already default to Auto, so this adds nothing for the C# code that needs it, which is structs.

## References

- `src/Core/CodeAnalysis/Binding/StructLayoutBinder.gs`: the GS0346 rejection.
- `src/Core/CodeAnalysis/Symbols/StructLayoutMetadata.gs`: the documented rejection.
- `src/Core/CodeAnalysis/Binding/BlittableDetector.gs`: blittability classification.
- [StructLayoutAttribute](https://learn.microsoft.com/dotnet/api/system.runtime.interopservices.structlayoutattribute).
