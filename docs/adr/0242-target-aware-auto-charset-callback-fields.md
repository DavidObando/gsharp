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

Validate the signature under the runtime-marshalling mode of the assembly that declares the callback. A deployment contract does not change its mode.

### 1. Target-OS compilation input

1. Add `/targetos:windows|any`, with `any` as the default for a direct compiler invocation. The SDK forwards the evaluated `GSharpTargetOS` property; an empty property means `any`. Normalize casing and surrounding whitespace. Do not infer Windows from RIDs or the TFM.
2. For `GSharpTargetOS=windows`, reject a non-empty `TargetPlatformIdentifier` other than `windows`, a non-empty `RuntimeIdentifier` other than `win`, `win-x86`, `win-x64`, or `win-arm64`, or any non-empty entry outside that list in semicolon-delimited `RuntimeIdentifiers`. Apply all three checks to each inner build, even when a singular RID is set. Trim entries, ignore empty entries, and compare case-insensitively. An unqualified TFM and empty RID properties do not conflict. Use SDK error `GSDK0001` for an invalid `GSharpTargetOS` value or a conflict; name the property and offending value. Check before an incremental compile can skip and before a design-time build publishes options. The direct compiler rejects any `/targetos` value other than `windows` or `any` as an invalid command-line value.
3. `ClassifyUnmanagedCallbackField` gets the target OS through the compilation options. Under `CharSet.Auto`, this rule accepts an unannotated `char` field only when the target is `windows`. It does not override explicit field marshalling, layout, or other callback restrictions.
4. Add the value to `BindingOptionsSnapshot` capture and comparison in `Compilation.gs`, and copy it in `CreateSuccessor`. Include the normalized value in `_GsharpCoreCompileInputsToHash` and pass it from the SDK target to `BuildTask`, which writes it into the compiler response file. Use that same switch in direct and worker invocations.
5. Publish the validated value in the project response options, including for design-time builds. When validation fails, invalidate the previous options for that inner build before reporting `GSDK0001`; do not leave an old `windows` contract available. In the language server, parse it in `ProjectDiscovery`, refresh it in `ProjectState.RefreshResponseFile_NoLock`, and set it in `NewCompilation_NoLock`. A change invalidates the cached compilation; a missing or invalid response option fails closed to `any`. Do not obtain the value by parsing a raw property that might be conditional or imported.

### 2. Assembly-wide `DisableRuntimeMarshalling`

Under disabled runtime marshalling, keep accepting previously blittable types except for the explicit framework `DateTime`/`DateTimeOffset` rejection in ADR-0243 §2. This proposal also accepts non-generic, non-by-ref-like unmanaged structs with verified Sequential or Explicit layout and no Auto or unknown inline layout at any depth. This includes plain `bool` (one byte) and `char` (two bytes), not only the motivating `Auto` char. The runtime ignores field `MarshalAs` and charset; native callers must match the managed layout. For `&Method` on an imported `@UnmanagedCallersOnly` method, read the attribute from the assembly that declares that method, not the consumer or the assembly defining an imported struct. Reject raw pointers to Auto-layout structs as specified by ADR-0244, even in disabled mode.

This part depends on the `DisableRuntimeMarshalling` detection that [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md) adds. Slice 0 must verify this branch before implementation.

For otherwise valid single-field structs, the table specifies every combination of charset, descriptor, Windows contract and marshalling mode. Each cell applies to both Sequential and Explicit layout with valid offsets. `Reject` means GS0648 or GS0405, as appropriate.

| Field | Charset | Descriptor | Enabled: `any` | Enabled: `windows` | Disabled: either target |
| --- | --- | --- | --- | --- | --- |
| `char` | Unicode | none | Accept | Accept | Accept |
| `char` | Auto | none | Reject | Accept | Accept |
| `char` | Ansi or unspecified | none | Reject | Reject | Accept |
| `char` | any | I2 or U2 | Accept | Accept | Accept |
| `char` | any | U1 | Reject | Reject | Accept (descriptor ignored) |
| `bool` | any | none | Reject | Reject | Accept |
| Managed field, Auto layout, or unknown layout on a newly admitted shape | any | any | Reject | Reject | Reject |

For a multi-field struct, all fields and the complete signature must qualify. Other field forms keep the existing enabled-mode rules; the disabled branch checks `IsUnmanaged` and layout, not the enabled-mode field descriptor table.

### 3. Diagnostic and code fix

When neither part applies, the compiler keeps GS0648 or GS0405. The message adds a remediation:

> 'KeyEvent.Ch' uses CharSet.Auto, which makes this char field non-blittable on Unix. Specify the matching native representation explicitly or declare a Windows-only deployment.

A code fix can offer `@MarshalAs(UnmanagedType.U2)` for the field or `CharSet.Unicode` for the struct. These are ABI changes, not equivalent cleanups: the user must confirm the native representation. Changing the struct's charset can also change the marshalling of other fields.

### Unchanged

- The compiler never uses the build host OS.
- The compiler never adds a `CharSet` or `MarshalAs` that the source does not contain.
- This proposal does not make non-blittable P/Invoke signatures legal. [ADR-0243](0243-runtime-marshalling-formatted-nonblittable-aggregates.md) separately proposes calling the runtime marshaller for eligible `@DllImport` signatures.

### Decisions to confirm at acceptance

- Require an explicit Windows deployment contract. Reject conflicting RID or platform inputs rather than deriving the contract from them.
- Use the CLR's no-conversion aggregate rule for the whole disabled-marshalling callback, not an exception limited to Auto `char`.
- Require CoreCLR validation. Preliminary macOS NativeAOT accepted the Auto-char callback even with runtime marshalling enabled; that is not a reason to relax portable G# validation. Do not claim Mono or NativeAOT parity.

## Slice plan

| Slice | Content | Acceptance criteria |
| --- | --- | --- |
| 0 | Runtime evidence | C# probes on Linux, Windows and macOS establish the applicable CoreCLR ABI and results for the table, including plain `bool`. Record each result and reconcile any difference in this ADR before implementation. |
| 1 | Target option and classifier | An explicit `windows` target accepts the example. The default and explicit `any` keep GS0648. With equivalent deterministic inputs, the two build hosts emit identical bytes. |
| 2 | SDK and editor forwarding | Test invalid values, each conflicting property, a mixed RID list with a Windows singular RID, and non-inference. Change only the contract, check build invalidation, then check the same GS0648 result in the editor after options refresh. |
| 3 | `DisableRuntimeMarshalling` acceptance | The example and the plain `bool` case compile for `any` and run on Linux, Windows and macOS. The rejection rows keep their diagnostics. |
| 4 | Diagnostic text and code fix | The GS0648 text names the field and the code fix produces source that compiles for `any` when it selects the verified native representation. |

## Evidence plan

Evidence uses counts and parity, not timing:

- Test all cases in the §2 table, including grouped charset and descriptor values. Count accepted and rejected cells and verify the declared ABI for accepted cases.
- Every accepted cell runs on the CI OSes where the target allows it.
- A determinism test builds the same input with the same options twice and compares the output bytes.
- Test an existing `Guid` callback parameter in both marshalling modes and an imported callback in each direction of declaring-assembly versus consuming-assembly attribute mismatch.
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
- `src/Core/CodeAnalysis/Compilation/Compilation.gs`: `BindingOptionsSnapshot`, `CaptureCurrentBindingOptions`, and `CreateSuccessor`.
- `src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets`: `_GsharpCoreCompileInputsToHash` and the compiler task invocation.
- `src/Sdk/Gsharp.NET.Sdk/BuildTask.gs`: compiler response-file generation.
- `src/LanguageServer/ProjectDiscovery.gs` and `src/LanguageServer/ProjectState.gs`: project response options and compilation refresh.
- [Disabled runtime marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/disabled-marshalling).
- [Charsets and marshalling](https://learn.microsoft.com/dotnet/standard/native-interop/charset).
