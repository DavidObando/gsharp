# Self-host compiler benchmark: G#-built gsc vs C#-built gsc

Issue [#4631](https://github.com/DavidObando/gsharp/issues/4631) (C6). The owner's budget for the compiler built from G#
source is at most **1.5x** the C#-built compiler's compile time and peak memory; 1:1 is the aspiration.

```sh
python3 build/selfhost-bench.py \
  --rsp <tree>/out/obj/Core/Release/GSharp.Core.rsp --cwd <tree>/src/Core \
  --native <stage-0 package>/tools/compiler/gsc.dll \
  --migrated <stage-1 package>/tools/compiler/gsc.dll \
  --runs 5 --warmup 1 --budget 1.5 --work <dir>
```

- **Same input for both compilers.** Each compiles the same response file, the one an SDK build of the migrated tree's `src/Core` writes (692 `.gs` files, 173 references, the G# internal analyzers, `/optimize+ /deterministic+ /debug:portable`). The packages come from build/selfhost-pack-stage1.py (#4669).
- **Output.** Output options are redirected into the work directory.
- **Interleaving.** Runs alternate which compiler goes first, so load on a shared machine affects both.
- **Measurement.** Each run is measured with GNU time: wall seconds, user+system CPU seconds, maximum RSS.
- **Verdict.** It compares medians. Exit 1 when any migrated/native median ratio exceeds the budget; exit 2 on a failed compile.

`build/test-selfhost-bench.py` is the unit and gate test. It uses stand-in compilers: an equal one passes, while a 3x slower one and a 10x memory-hungry one fail the gate.

## Measured (2026-10-01)

- Tree: nightly 36930275716 at `6c4824cbc`, with polish deltas.
- Native compiler: `Gsharp.NET.Sdk 0.4.1129-g6c4824cbc0` (stage 0, C#-built).
- Migrated compiler: `0.4.1129-stage1` (packed from the migrated tree with stage 0).
- Runs: 1 warmup and 3 measured runs per compiler, on a 20-core Linux host shared with other jobs. The load average was 30.3 / 19.7 / 16.2 at the start and 5.4 / 7.1 / 9.1 at the end.

| Metric (median) | C#-built gsc | G#-built gsc | Ratio |
|---|---|---|---|
| Wall time | 293.6 s (288.6-309.2) | 306.6 s (282.3-323.1) | 1.044 |
| CPU time | 306.0 s | 318.5 s | 1.041 |
| Peak RSS | 887.2 MB | 900.4 MB | 1.015 |

Verdict: **within budget**, close to 1:1. The G#-built `GSharp.Core.dll` is larger on disk than the C#-built one (4.9 MB vs 3.2 MB), but neither compile time nor peak memory follows that difference.

## Before/after benchmark for compiler changes: `build/compiler-bench.py`

Issue [#5127](https://github.com/DavidObando/gsharp/issues/5127) (Q9). A performance change to the compiler needs the same
evidence each time. The script runs a baseline compiler and a candidate compiler interleaved on the same inputs and
checks that their outputs match. It reuses the measurement helpers of `build/selfhost-bench.py`. It is a developer tool,
not a CI gate.

```sh
python3 build/compiler-bench.py \
  --baseline ~/.nuget/packages/gsharp.net.sdk/<pin>/tools/compiler/gsc.dll \
  --candidate out/bin/Release/Compiler/gsc.dll \
  --cell core out/obj/Core/Release/GSharp.Core.rsp src/Core \
  --cell coretests out/obj/Core.Tests/Release/GSharp.Core.Tests.rsp tests/Core.Tests \
  --hello hello.gs --runs 5 --warmup 1
```

- **Cells.** Each `--cell NAME RSP CWD` is a response file and the project directory its relative paths resolve against. `--hello FILE.gs` adds a hello-world cell that reuses the first cell's options with `FILE.gs` as the only source.
- **Response files** are read as `utf-8-sig`, because the SDK writes a BOM.
- **N-1 narrowing changes.** A built compiler can report redundant `!!` in source that still needs those assertions under the released pin.
  For an approved narrowing comparison, add `GS0536` to `/nowarn` in temporary response-file copies only.
  Keep the source-file set, `/warnaserror`, repository project options, and SDK pin unchanged.
  Compare the original strict diagnostics first, and require zero non-`GS0536` diagnostics.
  Record the suppression and newly redundant assertion sites in the PR body.
  The post-release pin-move PR removes those assertions; see [ADR-0208 §15](adr/0208-narrowing-as-flow-state-with-a-query.md)
  and [#5808](https://github.com/DavidObando/gsharp/issues/5808).
- **Work root.** Output options are redirected into a staging directory under `~/.cache/q9-bench/run-<time>` (override with `--work`). Every run stages to the same path, so the path embedded in the PDB, and the content hash derived from it, is the same for all runs. A work root under `/tmp` is refused unless `--allow-tmp` is given. Large outputs are deleted after each run; `compiler-bench-report.json` stays, and `--keep` keeps everything. The work root must not exist or must be empty, and cell names must be plain names (letters, digits, dot, underscore, hyphen). After a failed compile the run's `compile.log` is kept.
- **Interleaving.** Runs alternate which compiler goes first.
- **Measurements.** Per cell: wall, CPU and peak RSS as median (min-max), and the `GSHARP_MEASURE_PHASES` phases aggregated by name (count, median wall milliseconds) with the counters. The script sets `GSHARP_MEASURE_PHASES` for each run. Samples are small and the host is shared, so the numbers rank costs; they are not confidence intervals.
- **Parity.** Every file the compiler writes into the staging directory (reference assembly, PDB, XML documentation, and any sidecar such as `runtimeconfig.json`) must be present in both runs and byte-identical. The diagnostics stream is compared as raw bytes, with no decoding or newline translation; only the run directory path is replaced. Every measured candidate run is compared with the first baseline run.
- **Implementation DLL exemptions.** The DLL is compared as raw bytes except for values a deterministic build derives from the rest of the file, reported by name when they differ: `timestamp` (COFF TimeDateStamp), `checksum` (PE checksum), `mvid` (located by `build/selfhost_pe.py`), `debug-directory` (the 4-byte TimeDateStamp of each debug directory entry), and `debug-payload` (the GUID of the CodeView entry and the hash of the PdbChecksum entry). Everything else must match, including debug directory types, sizes and pointers, the CodeView age and path, and the EmbeddedPortablePdb payload (the whole compressed PDB with `/debug:embedded`). A size difference always fails, and a tolerated difference only says that nothing outside those fields moved.
- **Control.** Every later baseline run is a strict control with no exemptions: because all runs stage to one path it must be byte-identical, and any difference means the baseline is not deterministic.
- **Exit status.** 0 outputs match, 1 an unexpected output difference, 2 a tool error (a compile failed, GNU time is missing, or the work root is under `/tmp`).

`/sourcelink` is an input file, so the script leaves it alone. The script does not collect `dotnet-counters` or `dotnet-trace` data; run those by hand as in the study's reproduction section.

`build/test-compiler-bench.py` uses stand-in compilers. It checks that identical outputs pass, that a difference in the PDB, reference assembly, XML documentation, diagnostics or an implementation DLL method body fails, that a difference only in the checksum and debug payload passes and is reported, that a nondeterministic baseline fails through the control, and that `--inprocess-bind` rows aggregate wall time and peak managed memory and fail on count or error parity drift.

## In-process full bind benchmark row (`src/Core`, #6274)

Issue [#6274](https://github.com/DavidObando/gsharp/issues/6274). Library hosts such as Oats load `GSharp.Core` in process and bind projects without emitting PE outputs. `build/compiler-bench.py` tracks this workload over releases via `--inprocess-bind`, which invokes `gsc.dll --bench-inprocess-bind --report <json> @<rsp>` against the project's real response file (`out/obj/Core/Release/GSharp.Core.rsp`, 833 `.gs` files, 176 references, 13,781 methods):

```sh
python3 build/compiler-bench.py \
  --baseline ~/.nuget/packages/gsharp.net.sdk/<prev>/tools/compiler/gsc.dll \
  --candidate out/bin/Release/Compiler/gsc.dll \
  --inprocess-bind core-inprocess-bind out/obj/Core/Release/GSharp.Core.rsp src/Core \
  --runs 3 --warmup 1
```

For a single-release per-structure retained-memory profile (forcing full GC at each phase boundary to attribute `ReferenceResolver`, `SyntaxTree`, `BoundGlobalScope`, and `BoundProgram` live bytes), run `gsc.dll --bench-inprocess-bind --memory-profile` directly from `src/Core`:

```sh
mkdir -p ~/.cache/core-bind
cd src/Core
GSHARP_MEASURE_PHASES=~/.cache/core-bind/phases.json \
  dotnet ../../out/bin/Release/Compiler/gsc.dll \
  --bench-inprocess-bind --memory-profile \
  --report ~/.cache/core-bind/report.json \
  @../../out/obj/Core/Release/GSharp.Core.rsp
```

- **Metrics tracked per release.** Process wall time (`wallSeconds`), in-process bind wall time (`bindWallSeconds`, excluding startup and post-bind GC probes), CPU time (`cpuSeconds`), peak RSS (`maxRssMb`), peak managed heap (`peakManagedMb` and `peakGcHeapMb`, sampled every 10 ms on a background thread plus phase boundaries; `peakSampleIntervalMs` and `peakSampleCount` are recorded in the JSON report — transient spikes collected between 10 ms ticks are bounded by the sampling interval, and `peakGcHeapMb` reflects the maximum observed `GC.GetGCMemoryInfo().HeapSizeBytes` after completed GCs rather than a hardware high-water mark), live retained managed heap after bind (`liveManagedMb`), total allocated managed memory (`allocatedMb`), live managed heap after `Compilation.Dispose()` (`afterCompilationDisposeManagedBytes`, measured while the resolver remains open) and after resolver disposal (`afterFullDisposeManagedBytes` / `afterDisposeManagedMb`), per-phase wall/allocation breakdown (`references`, `parse`, `declarations`, `bodies`, `dispose`), and `GSHARP_MEASURE_PHASES` internal phases and counters.
- **Parity.** Every run must produce zero compiler errors (`errorCount == 0`), and `sourceCount`, `referenceCount`, `methodCount`, `errorCount`, and `warningCount` must match across baseline, candidate, and control runs.

### Release tracking table (`core-inprocess-bind`, `src/Core`)

| Release / commit | Host / runtime | Workers / JIT | Sources / refs / methods | Bind wall s | Peak managed MiB | Live retained MiB | Allocated GiB | After dispose MiB |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| `0.6.11+90f9f5ff7a` (2026-12-01) | macOS arm64 18-core, .NET 10.0.15 | 1w, `TieredPGO=0` (`gsc` default) | 833 / 176 / 13,781 | 22.59 | 1,295.6 | 1,164.6 | 19.23 | 257.1 |
| `0.6.11+90f9f5ff7a` (2026-12-01) | macOS arm64 18-core, .NET 10.0.15 | 1w, `TieredPGO=1` (host default) | 833 / 176 / 13,781 | 29.37 | 1,289.7 | 1,162.1 | 18.83 | 256.0 |
| `0.6.11+90f9f5ff7a` (2026-12-01) | macOS arm64 18-core, .NET 10.0.15 | 4w, `TieredPGO=0` | 833 / 176 / 13,781 | 21.28 | 1,260.9 | 1,160.5 | 19.19 | 256.8 |
| `0.6.11+90f9f5ff7a` (2026-12-01) | macOS arm64 18-core, .NET 10.0.15 | 1w warm JIT + reused resolver | 833 / 176 / 13,781 | 17.17 | 1,206.3 | 1,149.9 | 18.39 | 306.5 (resolver open) |

See [section 12 of the compiler architecture and performance study](compiler-architecture-and-performance-study.md#12-in-process-full-bind-of-srccore-6274) for the full phase/memory attribution, roadmap overlap (`#5131`, `#5141`, `#5167`, `#5134`, `#5144`), reduction targets, and host reuse guidance.
