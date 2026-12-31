---
title: "Source generator host (gsgen)"
description: "Run Roslyn source generators and translate generated C# into G# partial declarations with gsgen."
---

# Source generator host (`gsgen`)

`gsgen` is the out-of-process source-generator host shipped with `Gsharp.NET.Sdk`. It runs Roslyn C# source generators without pulling Roslyn into `gsc`, projects G# declarations to C# stubs for generator analysis, translates generated C# back to G# `.g.gs` partial declarations, and also translates stray `.cs` compile items produced by MSBuild targets.

## How the pipeline works

1. `gsgen` discovers Roslyn incremental and source generators in the supplied `/analyzer:` assemblies (loading each in a collectible assembly load context).
2. If no generators and no `/csfile:` inputs are present, `gsgen` cleans stale orphan files, writes an empty manifest, and exits immediately without parsing G# source or loading references.
3. When generators are present, `gsgen` binds the supplied `.gs` declarations, projects them into C# stubs, runs the Roslyn generator driver with any `/additionalfile:` and `/globaloption:` inputs, and translates the generated C# sources back to G#. When `/csfile:` inputs are present, `gsgen` translates those C# files to G# as a separate step; a run with both inputs does both.
4. Generated `.g.gs` files are written deterministically into `/out:<dir>`, orphan files from previous runs are removed, and an optional `/manifest:<path>` records the owned output list.

```mermaid
flowchart TD
    accTitle: Steps of the source generator tool
    discover["Discover generators in the /analyzer: assemblies"] --> generators{"Generators found?"}
    generators -- Yes --> project["Bind the .gs declarations and project them into C# stubs"]
    project --> run["Run the Roslyn generator driver"]
    run --> translate["Translate the generated C# back to G#"]
    translate --> foreign{"/csfile: inputs?"}
    generators -- No --> foreign
    foreign -- Yes --> csharp["Translate the /csfile: C# files to G#"] --> write
    foreign -- No --> write["Write .g.gs files to /out:, remove orphans, and write the manifest (empty when nothing was generated)"] --> done([Exit])
```

The host pins Roslyn 5.12 for .NET 11 targeting-pack generators, which reference Roslyn 5.11. All generator packages still need a Roslyn API version no newer than the host. A loader failure reports GS9203 with the analyzer path, Roslyn failure code, and exception detail when available. Method bodies in the declaration projection are elided. Invocation-driven generators, such as the ASP.NET Core RequestDelegateGenerator, see supported calls through the invocation projection and intercept them with `[InterceptsLocation]`. A minimal API whose `MapGet` handlers are typed delegates publishes with NativeAOT without IL2026 or IL3050.

## Basic usage

`gsgen` is typically invoked automatically by `Gsharp.NET.Sdk` before `CoreCompile` (or by `gsc` when `/analyzer:` is passed directly). You can also invoke it directly with command-line flags or a UTF-8 `@file.rsp` response file:

```bash
dotnet path/to/gsgen.dll @gsgen.rsp
```

```text title="gsgen.rsp"
/gs:Program.gs
/r:/path/to/System.Runtime.dll
/analyzer:/path/to/System.Text.RegularExpressions.Generator.dll
/out:obj/gsgen
/manifest:obj/gsgen/gsgen.manifest.txt
/rootnamespace:MyApp
/globaloption:RootNamespace=MyApp
```

## Command-line options

| Option | Required | Behavior |
| --- | --- | --- |
| `/gs:<path>` | Yes (when `/analyzer:` or `/csfile:` is supplied, or when no existing manifest needs cleanup) | Input G# source file to project into C# stubs. May be repeated. |
| `/r:<path>` | No | Metadata reference assembly path supplied to Roslyn and the G# projection step. May be repeated. |
| `/analyzer:<path>` | No | Analyzer/generator assembly path to scan for Roslyn source generators. May be repeated. |
| `/csfile:<path>` | No | Foreign `.cs` source file (for example, MSBuild-generated `ThisAssembly.cs`) to translate directly into G# without running generators over it. May be repeated. |
| `/additionalfile:<path>[;key=value...]` | No | Non-source input forwarded to generators as Roslyn `AdditionalText` (for example, Avalonia `.axaml` files). Optional `;key=value` pairs become `build_metadata.AdditionalFiles.<key>` options. May be repeated. |
| `/globaloption:<key>=<value>` | No | Project-wide analyzer config option forwarded as `build_property.<key>` (the `build_property.` prefix is added automatically if omitted). May be repeated. |
| `/out:<dir>` | Yes | Output directory where deterministic `.g.gs` files are written. |
| `/rootnamespace:<ns>` | No | Project root namespace metadata. |
| `/manifest:<path>` | No | Path to write the newline-separated list of owned generated `.g.gs` files. |
| `--workers:<n>` | No | Worker count from `1` to `32` (default `1`). |
| `--worker-memory-mib:<n>` | No | Concurrent workspace memory budget in MiB (minimum `256`, default `1024`). |
| `--generator-worker <pipe>` | Internal | Starts a persistent serial generator worker connected to the named pipe used by MSBuild when `GSharpUseSharedCompilation=true`. |

Unknown flags emit informational `GS9207` notes and are ignored for SDK forward compatibility.

## MSBuild and SDK integration

In a `.gsproj` project, `Gsharp.NET.Sdk` runs `gsgen` automatically before `CoreCompile` whenever package references contribute C# analyzers or other MSBuild targets emit `.cs` compile items. Key properties:

- `<GsharpRunSourceGenerators>false</GsharpRunSourceGenerators>` disables the `gsgen` pass.
- `<GsgenToolFullPath>` overrides the path to `gsgen.dll` (when invoking `gsc` directly, use `/gsgentool:<path>`, `GSHARP_GSGEN_TOOL`, or `/sdktoolsdir:<dir>`).
- `<GSharpUseSharedCompilation>true</GSharpUseSharedCompilation>` (the default) reuses one serial persistent worker per MSBuild node with bounded content-hashed metadata reuse. A request that finds the worker busy runs one-shot instead. Set `<GSharpUseSharedCompilation>false</GSharpUseSharedCompilation>` to opt out to one-shot execution.
- `GSHARP_MEASURE_PHASES=/path/to/phases-{pid}-{id}.json` records opt-in JSON phase timings (`discovery`, metadata setup, projection, execution, translation, and output) without altering diagnostic output.

See [SDK and project files](sdk-projects.md#gsgen-source-generator-host) for full worker retirement rules, staging/manifest publication guarantees, and partial-method examples such as `@GeneratedRegex`.

## Diagnostics and troubleshooting

`gsgen` writes diagnostics to `stdout` in `gsc`'s canonical format (`file(line,col): severity CODE: message`) and never dumps an unhandled stack trace. Exit code `0` indicates success (warnings may still be emitted); exit code `1` indicates a host, translation, or generator error.

| Code | Severity | Cause and remedy |
| --- | --- | --- |
| `GS9200` | Error | Missing required arguments (`/out:` or `/gs:`), missing input file, or unexpected host failure. Verify paths in the response file or `.gsproj`. |
| `GS9203` | Warning | Non-fatal warning reported during generator discovery or translation. |
| `GS9204` | Info | Informational host status message. |
| `GS9207` | Info | Unrecognized flag or malformed `/globaloption:` argument ignored by `gsgen`. Check flag spelling and `key=value` formatting. |
| `GS9208` | Error | Generated implementing partial method could not be paired with your declaring `partial func` (for example, mismatched parameter names). Match the parameter names expected by the generator. |
| `GS9209` | Error | A generator declared a positional parameter list on a `partial data class` or `partial data struct` that already has one (`gsc` also reports `GS0482`). Only one part of a data type may declare the positional list; remove your positional parameter list if the generator is meant to supply it. |

For details on `GS9200`–`GS9209` and other compiler diagnostics, see the [diagnostics reference](../ref/diagnostics.md).
