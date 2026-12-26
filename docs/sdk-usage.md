# Gsharp.NET.Sdk usage

`Gsharp.NET.Sdk` is the MSBuild SDK that teaches `dotnet build` how to compile `.gs` source files into managed .NET assemblies. With it, a GSharp project is just a regular .NET project that happens to declare `Sdk="Gsharp.NET.Sdk"`.

This document walks through the three supported authoring styles, the target frameworks the SDK supports, and how to side-load a locally built SDK package for development of the SDK itself. The published [`Gsharp.NET.Sdk`](https://www.nuget.org/packages/Gsharp.NET.Sdk/) and [`Gsharp.Templates`](https://www.nuget.org/packages/Gsharp.Templates/) packages are available on NuGet, so most users do not need the side-loading workflow.

## Scaffolding with `dotnet new`

The fastest way to start is the [`Gsharp.Templates`](../src/Sdk/Gsharp.Templates) package:

```sh
dotnet new install Gsharp.Templates
dotnet new gsharp-console -n MyApp
cd MyApp
dotnet build
dotnet run
# -> Hello from GSharp!
```

The template scaffolds a four-file project:

| File | Purpose |
| --- | --- |
| `MyApp.gsproj` | Project file referencing `Gsharp.NET.Sdk/<version>` and declaring `OutputType=Exe` + `TargetFramework=net10.0`. |
| `Program.gs` | A one-line GSharp Hello World. |
| `NuGet.config` | Adds `./packages/` as a local NuGet source so a locally built SDK can be side-loaded without modifying machine-wide config. |
| `README.md` | Build/run instructions and notes on the optional side-load workflow. |

The template engine substitutes the project name everywhere `GsharpConsoleApp` appears, including the directory, project file name, and `RootNamespace`. The exact `Gsharp.NET.Sdk` version is pinned at template-pack time, so a scaffolded project always references the SDK version it was generated against.

## Authoring a project by hand

A `.gsproj` file is a standard MSBuild project with `Sdk="Gsharp.NET.Sdk"` at the top:

```xml
<Project Sdk="Gsharp.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <RootNamespace>HelloWorld</RootNamespace>
  </PropertyGroup>
</Project>
```

`.gs` source files are picked up automatically (the SDK sets `EnableDefaultCompileItems=true` and declares `.gs` as the default language extension). You only need explicit `<Compile Include="..." />` items when including sources from outside the project directory; doing so for files already inside the project directory triggers `NETSDK1022`.

If you prefer to pin the SDK version per project rather than via `Sdk="Gsharp.NET.Sdk/<version>"`, use a `global.json` next to the project:

```json
{
  "msbuild-sdks": {
    "Gsharp.NET.Sdk": "0.6.174"
  }
}
```

## Target frameworks

The SDK supports any modern .NET target framework. The end-to-end test sweep in [`e2etests/multitarget-e2e.sh`](../e2etests/multitarget-e2e.sh) currently covers `net8.0` and `net10.0`; adding more is a one-line array change. Cross-targeting works because the compiler loads the user-supplied reference assemblies through an isolated `MetadataLoadContext` so emitted type references carry the target's BCL identities rather than the gsc host's runtime version. See [`emit-pipeline.md`](emit-pipeline.md) for details.

When `ProduceReferenceAssembly=true`, `dotnet pack` places reference assemblies under `ref/<tfm>/`, matching runtime assemblies under `lib/<tfm>/`. These paths use the effective framework identity computed by the .NET SDK, including the platform version for aliases such as `net10.0-android`. Each target in a multi-target project uses its own identity. `SupportedOSPlatformVersion` sets the minimum supported OS version; it does not select the package directory's platform version.

The SDK's MSBuild task DLL is published as `netstandard2.0` so it loads in any MSBuild host (full-framework MSBuild, `dotnet build`, IDEs). The bundled `gsc.dll` compiler is `net10.0` and is invoked via `dotnet gsc.dll`, so it runs on any host that has the .NET 10 runtime installed.

## Shared compilation

`GSharpUseSharedCompilation` defaults to `true`, reusing a bounded compiler
worker within one MSBuild node and build. Set
`<GSharpUseSharedCompilation>false</GSharpUseSharedCompilation>` or pass
`-p:GSharpUseSharedCompilation=false` to opt out to one-shot standalone
`dotnet gsc.dll` compilation. Workers do not load Roslyn or retain compilation
results.

Each node owns at most one compiler worker, with one active request. MSBuild
still schedules projects. A compile or generator task yields its node while
the tool runs, so the node can build another project meanwhile. A task that
finds the worker busy logs this and uses the standalone path instead of
waiting. MSBuild starts no further project when the projects that run or have
yielded, plus the extra cores granted through `GSharpMaxWorkers`, reach a
limit: one for a single node, three for two nodes, and the node count plus two
otherwise. A higher `GSharpMaxWorkers` can therefore leave a yielded node idle.
`GSharpWorkerGrant` supplies the per-request CPU
grant (default `1`); the initial worker compiles serially even with a larger
grant. The request carries the working directory, arguments, and environment.
Workers cache only consumer-independent reference state (loaded images,
`MetadataLoadContext`, handle-backed image sets, and type/namespace/arity
indexes) in a bounded LRU cache keyed by ordered reference path, size,
timestamp, and SHA-256 content fingerprint; compilation-owned state
(`CurrentAssemblyName`, `InternalsVisibleTo` visibility lookups,
`semanticAggregateCache`, and speculative misses) stays request-local and is
never shared across requests. Requests still run every configured
G# diagnostic analyzer; clean opt-in analyzers reuse their load context, while
unmarked or non-reusable analyzers retire the worker. Roslyn source generators
continue to run in the separate generator tool.

Workers retire after 64 requests, after 60 idle seconds, or when a full
collection reports at least 256 MiB of retained managed memory, or the
post-request working set reaches 1 GiB. These are
retained-memory and request-count bounds, not limits on a compilation's
peak memory or native working set. The build disposes its workers on exit.
Cancellation kills the worker process tree; the next request starts a new
worker. Replacing the tool payload also starts a new worker.
The SDK serializes idle retirement with request dispatch. The server does
not independently expire while a request is being submitted.
An owner-input reader stays active during compilation. Closing the owner
pipe terminates the worker and its ordinary descendants through an owned
Unix process group or Windows job. If containment cannot be established,
the handshake fails and the SDK logs its standalone fallback.
Normal retirement also terminates that containment after flushing the result.
Live descendants force retirement rather than entering another request.
Changing `Console.In`, `Console.Out`, `Console.Error`, `Console.InputEncoding`
or `Console.OutputEncoding` also forces retirement, even when the replacement
is framework-owned and generator load contexts unload. Eligibility is checked
after collection, finalizers and unload probes. Saved encodings are restored
before completion/cleanup, but changed writers/readers are not reset in an
attempt to continue reuse: public setters also change private console state.
Reusable tools must leave these process-wide console channels unchanged.
This is a serial reuse boundary, not a sandbox for arbitrary process globals.
Windows jobs terminate children when the worker's job handle closes; on Unix
the SDK also cleans the verified worker group if the root has already exited.

The SDK logs unavailable transport or an incompatible handshake before
falling back to standalone compilation. Transport loss after sending a
request fails the build without retrying it. A compiler diagnostic or
nonzero compiler exit never triggers fallback. One finalization path terminates
the owned worker tree and performs a bounded drain of captured stdout/stderr,
including unterminated diagnostic tails, before disposal. Accepted-request
failures retain their original exception even if diagnostic logging fails.
Pre-acceptance output is logged as startup information, not compiler errors,
so an explicitly permitted standalone fallback remains distinguishable.
This preserves crash messages without treating a failed request as success.
Worker startup passes the tool,
switch and pipe name as typed process arguments, preserving spaces, Unicode
and valid filename quotes without reparsing a command line. Its Windows console
creation flags match standalone compilation; it does not force a new encoding.
MSBuild hosts
without build-lifetime task objects, typed process arguments or process-tree
cancellation use the standalone path and log that decision.

`gsc --compiler-worker <private-pipe>` is a private, versioned SDK transport,
not an interactive compiler command. Protocol responses use a separate
current-user pipe, never OS stdout or stderr. Both OS streams remain
diagnostics, including inherited helper output. Per-request fences drain
both streams before reporting completion without changing their logical lines.
Worker requests require output mode (`/out`);
in-process evaluation always uses the standalone driver. Requests also require
explicit references, as normal SDK builds supply. The standalone driver's
implicit host-reference mode is not reused: its reference surface depends on
which assemblies the host has loaded.

The private transport limits request frames to 16 MiB and each request's
diagnostic stream, including its completion fence, to 16,777,216 UTF-16 code
units. Exceeding a transport limit fails the request
explicitly; it does not truncate diagnostics or return successful fallback output.

## `dotnet watch` and hot reload

`net10.0` projects launched by `dotnet watch` enable G# hot reload:

```sh
dotnet watch --project MyApp.gsproj
```

The SDK satisfies the managed `CompileDesignTime` contract used by
`dotnet-watch`, reruns the normal reference and `gsgen` pipelines after each
edit, emits a candidate assembly, and applies System.Reflection.Metadata EnC
deltas to the running module. Method-body edits include changed control flow,
string literals, locals, existing member calls, referenced G# projects, and
generated sources whose metadata shape stays stable.

Edits that add/remove types or members, change signatures, or introduce new
metadata references are rejected explicitly as `GSHR1001` with “Restart
required”; the SDK never silently reports such an edit as applied. An edit
that changes whether a function *suspends* (adding a channel operation or a
call to a suspending function to a plain `func`, or removing the last one)
is a signature change in disguise — the method compiles to a `ValueTask`
state machine instead of a plain method — and is rejected as `GSHR1002`
naming the function (ADR-0174). Press
<kbd>Ctrl</kbd>+<kbd>R</kbd> to restart. Set
`<GsharpEnableHotReload>false</GsharpEnableHotReload>` to disable it, or set
the property explicitly to `true` for another supported host.

After each applied update, the running process calls the
`[assembly: MetadataUpdateHandler(typeof(T))]` handlers of its loaded
assemblies, as `dotnet watch` does for C#. Every static
`ClearCache(Type[]?)` runs before any static `UpdateApplication(Type[]?)`,
and handlers in a referenced assembly run before those of the assemblies that
reference it. Both receive the types the update changed: the type of each
edited method and the types that contain it, top-level types first. A handler
that throws, or a handler type whose methods do not have that static
`void (Type[]?)` shape, is reported as `GSHR1005`; the other handlers still
run.

```go
@assembly: MetadataUpdateHandler(typeof(ReloadHandler))

internal class ReloadHandler {
    shared {
        func ClearCache(updatedTypes []?Type) { }
        func UpdateApplication(updatedTypes []?Type) {
            Console.WriteLine("updated")
        }
    }
}
```

G# currently emits metadata and IL deltas, but not Portable PDB deltas.
Updated code executes without restarting; existing breakpoint and stepping
locations remain bound to the baseline PDB. Restart after edits that move
sequence points or change local-variable layout when debugger accuracy matters.

## Side-loading a locally built SDK

`Gsharp.NET.Sdk` and `Gsharp.Templates` are published on NuGet, so a normal `dotnet build` resolves the SDK from the public feed without any extra configuration. The side-loading workflow below is only needed when you are developing the SDK itself and want a project to resolve a locally built `.nupkg`. The scaffolded `NuGet.config` adds `./packages/` to the project's source list, so the workflow is:

```sh
mkdir -p packages
cp /path/to/Gsharp.NET.Sdk.<version>.nupkg packages/
dotnet build
```

To resolve only published packages instead, delete the project's `NuGet.config` (or remove the `./packages/` entry) and the SDK will resolve from NuGet normally.

## Reference projects

| Location | What it shows |
| --- | --- |
| [`samples/HelloWorld`](../samples/HelloWorld) | Minimal Hello World project using the SDK via `global.json`. |
| [`samples/HotReload`](../samples/HotReload) | Local, transitive project-reference, and Avalonia-style generated `gsgen` hot-reload scenarios. |
| [`src/Sdk/Gsharp.Templates/content/gsharp-console`](../src/Sdk/Gsharp.Templates/content/gsharp-console) | The template generated by `dotnet new gsharp-console`. |
| [`e2etests/sdk-e2e.sh`](../e2etests/sdk-e2e.sh) | End-to-end pack → build → run for the SDK. |
| [`e2etests/templates-e2e.sh`](../e2etests/templates-e2e.sh) | End-to-end install → scaffold → build → run for the templates package. |
| [`e2etests/multitarget-e2e.sh`](../e2etests/multitarget-e2e.sh) | Cross-TFM build + run sweep. |

## See also

* [`debug-info.md`](debug-info.md) — Portable PDB / debug-info contract,
  `gsc` compiler flags (`/debug:*`, `/pdb:`, `/sourcelink:`, `/embed`,
  `/deterministic`), and the matching `<DebugType>` / `<DebugSymbols>` /
  `<PdbFile>` / `<EmbedAllSources>` / `<SourceLink>` / `<Deterministic>`
  SDK properties.
* [`emit-pipeline.md`](emit-pipeline.md) — the underlying emit pipeline,
  including how `ReflectionMetadataEmitter` and `PortablePdbEmitter`
  collaborate.

## Attribute-driven build diagnostics

`Gsharp.NET.Sdk` enables native use-site checks for trim, AOT, and single-file attributes through `EnableTrimAnalyzer`, `EnableAotAnalyzer`, and `EnableSingleFileAnalyzer`. Defaults follow the corresponding C# publish properties. The SDK evaluates defaults after project properties. Explicit `false` values override inferred analyzer settings. `PublishTrimmed` publishes also report the ILLink dataflow warnings (for example `IL2067` and `IL2075`) at `.gs` lines. As in C#, `AnalysisLevel` defaults from the target framework and sets the default `ILLinkWarningLevel`; set `ILLinkWarningLevel` or `AnalysisLevel` to change it. Roslyn `DiagnosticAnalyzer` rules are not executed over G# syntax; source generators remain supported. `GsharpSuppressRoslynAnalyzerNotice=true` hides the informational notice about that limitation. [Roslyn analyzer rules](roslyn-analyzer-rules.md) lists the upstream `CA*` and xUnit rules and how each one is classified. Set `GsharpEnableNetAnalyzers=true` to run the SDK's G#-native versions of selected .NET code-analysis (CA) rules, such as CA1018. Set `GsharpEnableXunitAnalyzers=true` to run the SDK's G#-native versions of selected xunit.analyzers rules, such as xUnit1001.
