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
- On other operating systems, `CharSet.Auto` means ANSI, so the field is a 1-byte unit and the struct needs marshalling.

A callback (`@UnmanagedCallersOnly`, or an unmanaged function pointer that refers to a G# method) can use only types that need no marshalling. CoreCLR therefore accepts the same callback on Windows and rejects it on Linux and macOS. The same AnyCPU assembly can run on both.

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

C# compiles this shape without a diagnostic. The defect then appears only when the program runs on a non-Windows OS: the runtime reports an `InvalidProgramException` or a marshalling error when the callback is invoked or when its address is taken. G# reports errors at compile time for P/Invoke shapes that it can prove are invalid (ADR-0093, ADR-0095), so it cannot use the C# behavior unchanged.

### Constraints

- The compiler has no target-OS input now. The SDK passes `RuntimeIdentifier` to package-asset resolution, not to `gsc`.
- The build host OS must never decide the result. A decision from the host OS makes the same source produce different results on different build machines. It also lets a Windows build emit a callback that fails on Linux.
- The compiler must never silently emit a callback that is invalid on an OS where the assembly can run.

## Decision

The proposal has three parts. The compiler accepts a `CharSet.Auto` char field in a callback position only when one of the first two parts proves that the field has a 2-byte native form on every OS where the assembly can run.

### 1. Target-OS compilation input

1. Add a compiler option `/targetos:<value>`. The values are `windows`, `linux`, `osx`, other RID OS names, and `any`. The default is `any`.
2. The SDK derives the value from the project:
   - When `RuntimeIdentifier` is set, use the OS part of the RID (`win-x64` gives `windows`).
   - When `RuntimeIdentifiers` (plural) is set, pass `windows` only if every RID is a Windows RID. Otherwise pass `any`.
   - Otherwise, when `TargetPlatformIdentifier` is `windows` (for example `net10.0-windows`), pass `windows`.
   - Otherwise pass `any`.
3. `ClassifyUnmanagedCallbackField` gets the target OS through the compilation options. Under `CharSet.Auto`, it classifies a `char` field as Unicode only when the target OS is `windows`. Under any other value, it keeps the existing rejection.
4. The value is part of the incremental-compilation key and of the compiler worker's cache key. It is also recorded in the deterministic build inputs, so two builds with the same inputs produce the same output.

### 2. Assembly-wide `DisableRuntimeMarshalling`

When the compilation has `[assembly: DisableRuntimeMarshalling]`, the runtime treats `char` as `char16_t` on every OS, and `CharSet` has no effect. The field then has the same 2-byte form everywhere, and the compiler accepts it without a target-OS input.

This part depends on the `DisableRuntimeMarshalling` detection that [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md) adds. Slice 0 must verify on Linux and on Windows that CoreCLR applies `DisableRuntimeMarshalling` to `@UnmanagedCallersOnly` entry points. If it does not, this part is removed and only part 1 applies.

### 3. Diagnostic and code fix

When neither part applies, the compiler keeps GS0648 or GS0405. The message adds a remediation:

> 'KeyEvent.Ch' uses CharSet.Auto, which is ANSI on non-Windows systems. Use 'CharSet.Unicode', '@MarshalAs(UnmanagedType.U2)', or build for a Windows target only.

A code fix offers two source rewrites: change the struct's `CharSet` to `Unicode`, or add `@MarshalAs(UnmanagedType.U2)` to the field. The user picks one, and the source then states the native form for every OS.

### Unchanged

- The compiler never uses the build host OS.
- The compiler never adds a `CharSet` or `MarshalAs` that the source does not contain.
- P/Invoke parameters (not callbacks) keep their current behavior. The runtime marshals non-blittable structs at a P/Invoke boundary, and [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md) covers that case.

## Slice plan

| Slice | Content | Acceptance criteria |
| --- | --- | --- |
| 0 | Runtime evidence | A C# probe on Linux and on Windows runs a callback struct with an Auto char field, with and without `DisableRuntimeMarshalling`. The record shows which combinations the runtime accepts. Part 2 is kept or removed according to the result. |
| 1 | `/targetos` option and classifier | `gsc /targetos:windows` accepts the failing example. `gsc` without the option and `gsc /targetos:linux` keep GS0648. The emitted assembly is byte-identical across two builds on different host OSes with the same options. |
| 2 | SDK derivation | MSBuild tests cover `RuntimeIdentifier=win-x64` (`windows`), `RuntimeIdentifier=linux-x64` (`linux`), `RuntimeIdentifiers=win-x64;linux-x64` (`any`), `net10.0-windows` (`windows`), and no value (`any`). |
| 3 | `DisableRuntimeMarshalling` acceptance (if slice 0 keeps it) | The failing example with the assembly attribute compiles with `/targetos:any` and runs on Linux and Windows CI. |
| 4 | Diagnostic text and code fix | The code fix produces source that compiles with `/targetos:any`, and the GS0648 text names the field. |

## Evidence plan

Evidence uses counts and parity, not timing:

- A matrix test with {Sequential, Explicit} × {Ansi, Unicode, Auto, none} × {no MarshalAs, I2, U2, U1} × {`any`, `windows`, `linux`} × {with, without `DisableRuntimeMarshalling`}. It counts accepted and rejected cells and compares each accepted cell with the runtime result from slice 0.
- Every accepted cell runs on the CI OSes where the target allows it.
- A determinism test builds the same input with the same options twice and compares the output bytes.
- Each new test has an ADR-0154 red/green witness: it fails when the classifier ignores the target OS.

## Consequences

### Positive

- Windows-only programs can use `CharSet.Auto` callback structs.
- Cross-platform builds keep a compile-time error, and the error message gives the fix.
- The result never depends on the build machine.

### Negative

- This adds a compiler option and an SDK mapping that must stay in sync with RID names.
- A project that sets no RID and no Windows TFM keeps the error, although it may in practice run only on Windows. The user must state the target.

## Alternatives considered

### Decide from the build host OS

Rejected. The same source produces different results on different machines, which breaks deterministic builds. A Windows build machine would emit a callback that fails on Linux.

### Silently emit an explicit `CharSet` or rewrite the field

Rejected. Emitting `CharSet.Unicode` or `MarshalAs(U2)` that the user did not write changes the declared ABI. Reflection and other consumers would read a different contract from the one in the source.

### `[SupportedOSPlatform("windows")]` as the only gate

Rejected as the only mechanism. The attribute is advisory, and the platform analyzer reports only warnings. An assembly marked Windows-only can still be loaded on Linux. A later slice can add it as an additional signal on top of `/targetos`.

### Runtime check

Rejected. A check in the emitted code moves the failure to run time, which is what the compiler is designed to prevent.

### Keep the current rejection

Rejected as the full answer because the maintainer chose to pursue #6598. It remains the behavior when no target is given.

## References

- `src/Core/CodeAnalysis/Symbols/MetadataStructLayout.gs`: `ClassifyUnmanagedCallbackSourceField` and `ClassifyUnmanagedCallbackField`.
- `src/Core/CodeAnalysis/Binding/BlittableDetector.gs`: `IsUnmanagedCallbackValue` and `GetUnmanagedCallbackPositionError`.
- [Disabled runtime marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/disabled-marshalling).
- [Charsets and marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/charset).
