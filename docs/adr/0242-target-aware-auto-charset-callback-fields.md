# ADR-0242: Target-aware `CharSet.Auto` char fields in callback structs

- **Status**: Proposed
- **Date**: 2026-12-24
- **Phase**: P/Invoke and callback marshalling
- **Issue**: [#6598](https://github.com/DavidObando/gsharp/issues/6598)
- **Related**: [ADR-0093](0093-pinvoke-struct-marshalling.md), [ADR-0095](0095-pinvoke-function-pointer-marshalling.md), [ADR-0096](0096-pinvoke-marshalas-custom-marshallers.md), [ADR-0122](0122-unsafe-context-unmanaged-pointers.md), [ADR-0154](0154-test-oracle-strength.md), [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md), #6588, #6597

> Maintainer acceptance is needed before implementation. The maintainer decided on 2026-12-24 to pursue #6598; this ADR proposes how.

## Context

CoreCLR decides the native form of a `char` field in a `@StructLayout(LayoutKind.Sequential, CharSet: CharSet.Auto)` struct when the program runs:

- On Windows, `CharSet.Auto` means Unicode, so the field is a 2-byte UTF-16 unit and the struct can be blittable.
- In the Unix CoreCLR field-blittability check, `CharSet.Auto` selects the ANSI field path. An unannotated `char` field is then non-blittable. This is a field-layout rule, not the rule for marshalling a P/Invoke string under `CharSet.Auto`.

A callback (`@UnmanagedCallersOnly`, or an unmanaged function pointer that refers to a G# method) can use only types that need no marshalling. For this field shape, the CoreCLR checks permit the callback on Windows but not on Unix when runtime marshalling is enabled. Other fields can still make the struct invalid. The same AnyCPU assembly can run on both.

PR #6588 put the CoreCLR field rules in `MetadataStructLayout.ClassifyUnmanagedCallbackField`. The `SpecialType.Char` case accepts a char field only when it has `@MarshalAs(I2)` or `@MarshalAs(U2)`, or when its struct uses `CharSet.Unicode`. A `CharSet.Auto` char field is rejected on every OS with GS0648 (for `@UnmanagedCallersOnly`) or GS0405 (for `&Method`). This is safe, but it rejects programs that are valid when the program runs only on Windows.

### Failing example

```gsharp
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Sequential, CharSet: CharSet.Auto)
struct KeyEvent {
    var Code int32
    var Ch char
}

@UnmanagedCallersOnly
func OnKey(e KeyEvent) int32 -> e.Code
// GS0648: Invalid '@UnmanagedCallersOnly' declaration: ... 'KeyEvent' ...
```

The program is correct for a Windows-only application and incorrect for a cross-platform application.

### C# comparison

C# can compile this declaration; compilation does not establish that a callback is valid on every OS. A .NET 11 macOS probe of an unmanaged function pointer to the C# equivalent threw `InvalidProgramException` with runtime marshalling enabled and returned the expected value with it disabled. Slice 0 records the compiler, analyzer and runtime outcomes for each callback form, including Linux and Windows. G# keeps its compile-time validation (ADR-0093, ADR-0095).

### Constraints

- The compiler has no target-OS input now. The SDK passes `RuntimeIdentifier` to package-asset resolution, not to `gsc`.
- The build host OS must never decide the result. A decision from the host OS makes the same source produce different results on different build machines. It also lets a Windows build emit a callback that fails on Linux.
- Without an explicit deployment contract, the compiler must preserve portability. A target input states where the artifact may be used; it does not make the CLR reject the assembly on other operating systems.

## Decision

The proposal has three parts. The compiler accepts a `CharSet.Auto` char field in a callback position only when one of the first two parts proves that the field has a 2-byte native form on every OS where the assembly can run.

### 1. Target-OS compilation input

1. Add a compiler option (proposed spelling: `--target-os`) with `windows` and `any` as its initial values. The default is `any`.
2. The SDK forwards an explicit Windows-only deployment contract from the project. A RID can select native assets, a plural RID list can describe restore inputs, and a Windows TFM can express API availability. None alone prevents the managed artifact from loading on Unix. Do not infer the contract from any of these properties. Reject an explicit Windows contract that conflicts with a known non-Windows deployment target.
3. `ClassifyUnmanagedCallbackField` gets the target OS through the compilation options. Under `CharSet.Auto`, this rule accepts an unannotated `char` field only when the target is `windows`. It does not override explicit field marshalling, layout, or other callback restrictions.
4. The value is part of the incremental-compilation key and of the compiler worker's cache key. It is also recorded in the deterministic build inputs, so two builds with the same inputs produce the same output.

### 2. Assembly-wide `DisableRuntimeMarshalling`

Under the documented disabled runtime marshalling rules, `char` has a 2-byte representation and customized struct marshalling is ignored. The relevant assembly is the one declaring the callback, not an imported struct's assembly. The proposal would accept the struct without a Windows contract only if the entire callback signature satisfies those rules. This is not an exception for Auto-layout aggregates (ADR-0244).

This part depends on the `DisableRuntimeMarshalling` detection that [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md) adds. Slice 0 must verify on Linux and on Windows that CoreCLR applies `DisableRuntimeMarshalling` to `@UnmanagedCallersOnly` entry points. If it does not, this part is removed and only part 1 applies.

### 3. Diagnostic and code fix

When neither part applies, the compiler keeps GS0648 or GS0405. The message adds a remediation:

> 'KeyEvent.Ch' uses CharSet.Auto, which makes this char field non-blittable on Unix. Specify the matching native representation explicitly or declare a Windows-only deployment.

A code fix can offer `@MarshalAs(UnmanagedType.U2)` for the field or `CharSet.Unicode` for the struct. These are ABI changes, not equivalent cleanups: the user must confirm the native representation. Changing the struct's charset can also change the marshalling of other fields.

### Unchanged

- The compiler never uses the build host OS.
- The compiler never adds a `CharSet` or `MarshalAs` that the source does not contain.
- This proposal does not make non-blittable P/Invoke signatures legal. [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md) separately proposes calling the runtime marshaller for eligible `@DllImport` signatures.

## Slice plan

| Slice | Content | Acceptance criteria |
| --- | --- | --- |
| 0 | Runtime evidence | A C# probe on Linux and on Windows runs a callback struct with an Auto char field, with and without `DisableRuntimeMarshalling`. The record shows which combinations the runtime accepts. Part 2 is kept or removed according to the result. |
| 1 | Target option and classifier | An explicit `windows` target accepts the example. The default and explicit `any` keep GS0648. With equivalent deterministic inputs, the two build hosts emit identical bytes. |
| 2 | SDK forwarding | MSBuild tests cover explicit Windows deployment, a conflicting deployment target, and non-inference from RID, RID list and TFM. |
| 3 | `DisableRuntimeMarshalling` acceptance (if slice 0 keeps it) | The example with the assembly attribute compiles for `any` and runs on Linux and Windows CI. |
| 4 | Diagnostic text and code fix | The GS0648 text names the field and the code fix produces source that compiles for `any` when it selects the verified native representation. |

## Evidence plan

Evidence uses counts and parity, not timing:

- A matrix test with {Sequential, Explicit} × {Ansi, Unicode, Auto, none} × {no MarshalAs, I2, U2, U1} × {`any`, `windows`} × {with, without `DisableRuntimeMarshalling`}. It counts accepted and rejected cells and compares each accepted cell with the runtime result from slice 0.
- Every accepted cell runs on the CI OSes where the target allows it.
- A determinism test builds the same input with the same options twice and compares the output bytes.
- Each new test has an ADR-0154 red/green witness: it fails when the classifier ignores the target OS.

## Consequences

### Positive

- Windows-only programs can use `CharSet.Auto` callback structs.
- Cross-platform builds keep a compile-time error, and the error message gives the fix.
- The result never depends on the build machine.

### Negative

- This adds a compiler option and an SDK property. The user must state the deployment contract and distribute the output accordingly.

## Alternatives considered

### Decide from the build host OS

Rejected. The same source produces different results on different machines, which breaks deterministic builds. A Windows build machine would emit a callback that fails on Linux.

### Silently emit an explicit `CharSet` or rewrite the field

Rejected. Emitting `CharSet.Unicode` or `MarshalAs(U2)` that the user did not write changes the declared ABI. Reflection and other consumers would read a different contract from the one in the source.

### `[SupportedOSPlatform("windows")]` as the only gate

Rejected as a deployment guarantee. The attribute is advisory and an assembly with it can still be loaded on Linux.

### Runtime check

Rejected. A check in the emitted code moves the failure to run time, which is what the compiler is designed to prevent.

### Keep the current rejection

Rejected as the full answer because the maintainer chose to pursue #6598. It remains the behavior when no target is given.

## References

- `src/Core/CodeAnalysis/Symbols/MetadataStructLayout.gs`: `ClassifyUnmanagedCallbackSourceField` and `ClassifyUnmanagedCallbackField`.
- `src/Core/CodeAnalysis/Binding/BlittableDetector.gs`: `IsUnmanagedCallbackValue` and `GetUnmanagedCallbackPositionError`.
- [Disabled runtime marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/disabled-marshalling).
- [Charsets and marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/charset).
