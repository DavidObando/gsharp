<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/gsharp-icon-dark.svg?raw=true" />
  <source media="(prefers-color-scheme: light)" srcset="assets/gsharp-icon.svg?raw=true" />
  <img src="assets/gsharp-icon.svg?raw=true" alt="G# logo" width="160" />
</picture>

# G#

**A modern, simple, and accessible programming language for .NET.**

Kotlin- and Swift-style semantics, Go- and Python-inspired syntax — on the CLR you already know.

[![build](https://github.com/DavidObando/gsharp/actions/workflows/build.yml/badge.svg)](https://github.com/DavidObando/gsharp/actions/workflows/build.yml)
[![docs](https://github.com/DavidObando/gsharp/actions/workflows/pages.yml/badge.svg)](https://davidobando.github.io/gsharp/)
[![NuGet](https://img.shields.io/nuget/v/Gsharp.NET.Sdk.svg?label=Gsharp.NET.Sdk)](https://www.nuget.org/packages/Gsharp.NET.Sdk/)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Documentation](https://davidobando.github.io/gsharp/) ·
[A Tour of G#](https://davidobando.github.io/gsharp/docs/tour/) ·
[Getting started](#getting-started) ·
[Editor support](#editor-support) ·
[Contributing](#contributing)

</div>

---

<!-- G# samples use a theme-aware ANSI palette inspired by Synthwave Light.
     Keywords: ESC[35m. Types: ESC[36m. Strings: ESC[91m.
     Numbers: ESC[32m. Comments: ESC[34m.
     Use the literal ESC byte (0x1B). End each colored span with ESC[0m. -->

```ansi
[35mpackage[0m hello

[35mimport[0m System

[35mdata[0m [35mclass[0m [36mPoint[0m(X [36mint32[0m, Y [36mint32[0m)

[35mfunc[0m describe(p [36mPoint[0m?) [36mstring[0m {
    [35mif[0m [35mlet[0m q = p {
        [35mreturn[0m [91m"point at (${[0mq.X[91m}, ${[0mq.Y[91m})"[0m
    }
    [35mreturn[0m [91m"nowhere"[0m
}

[35mlet[0m origin = [36mPoint[0m([32m0[0m, [32m0[0m)
[35mlet[0m moved = origin [35mwith[0m { X = [32m3[0m }

[36mConsole[0m.WriteLine(describe(moved))       [34m// point at (3, 0)[0m
[36mConsole[0m.WriteLine(moved == [36mPoint[0m([32m3[0m, [32m0[0m))  [34m// True — structural equality[0m
[36mConsole[0m.WriteLine(describe([35mnil[0m))         [34m// nowhere[0m
```

Every sample in this README compiles and runs with the current compiler.

## Why G#?

- **Small, predictable syntax.** Type-after-name declarations, no semicolons,
  no ceremony. Top-level statements are the entry point; a one-file program is
  a real program.
- **Null safety by design.** `T?` is a distinct type. `if let`, `guard let`,
  `while let`, `?.`, and `??` make the absent case explicit — the compiler
  won't let you forget it.
- **Data modeling that pulls its weight.** `data class` / `data struct` give
  you structural equality, `with`-copy, and deconstruction from a single line.
- **Structured concurrency.** `chan`, `go`, and `scope { }` blocks bring
  Go-style channels and goroutine-shaped tasks to .NET, with child work joined
  and failures observed before control leaves the scope.
- **The whole .NET ecosystem.** Every BCL type, every NuGet package, LINQ,
  P/Invoke, events — callable directly, no bindings or wrappers. G# assemblies
  are ordinary .NET assemblies consumable from C# and F#.
- **First-class tooling.** An MSBuild SDK (`dotnet build`/`run`/`pack` just
  work), a language server with VS Code and Visual Studio extensions, a REPL,
  code analyzers, and a C#→G# migration tool.

## Built with G#

G# is used in desktop apps, libraries, frameworks, and its own compiler:

| Project | What it does |
| --- | --- |
| [Oahu](https://github.com/DavidObando/Oahu) | Audiobook manager with desktop and command-line interfaces; migrated from C# with `cs2gs`. |
| [Waikiki](https://github.com/DavidObando/Waikiki) | Turns local audiobooks and music into playlists for Yoto players. |
| [Gloop](https://github.com/obselate/gloop) | Keyboard-first file manager for Linux and Wayland. |
| [Goo](https://github.com/obselate/goo) | Declarative .NET UI framework rendered with Vulkan, with widget and animation libraries. |
| [sharptui](https://github.com/obselate/sharptui) | Retained-tree terminal UI framework. |
| [Cider](https://github.com/DavidObando/Cider) · [Hyperplane](https://github.com/DavidObando/Hyperplane) | Typed decision-model libraries for .NET. |
| [Vortex](https://github.com/Aneesh495/vortex) | Distributed event log and stream-processing platform. |
| [G# itself](https://github.com/DavidObando/gsharp) | The compiler, language server, formatter, and migration tool are written in G#. |

These are independent projects, not endorsements or compatibility guarantees.
[Read their stories and explore more G# projects](https://davidobando.github.io/gsharp/showcase/).

## Getting started

You need the [.NET 10 SDK](https://dotnet.microsoft.com/download). Then:

```sh
dotnet new install Gsharp.Templates
dotnet new gsharp-console -n MyApp
cd MyApp && dotnet run
# Hello from GSharp!
```

A `.gsproj` is a regular SDK-style .NET project that happens to compile
`.gs` files:

```xml
<Project Sdk="Gsharp.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <RootNamespace>MyApp</RootNamespace>
  </PropertyGroup>
</Project>
```

Templates for libraries, xUnit test projects, and web apps ship in the same
package: `gsharp-lib`, `gsharp-xunit`, `gsharp-web`.

## A taste of G#

### Channels and structured concurrency

```ansi
[35mpackage[0m pipeline

[35mimport[0m System

[35mfunc[0m produce(ch [35mout[0m [35mchan[0m[[36mint32[0m]) [36mint32[0m {
    [35mfor[0m [35mvar[0m n = [32m1[0m; n <= [32m3[0m; n = n + [32m1[0m {
        ch <- n * [32m10[0m
    }
    [35mreturn[0m [32m0[0m
}

[35mlet[0m ch = [35mchan[0m[[36mint32[0m]([32m3[0m)

[35mscope[0m {
    [35mgo[0m produce(ch)

    [35mfor[0m [35mvar[0m i = [32m0[0m; i < [32m3[0m; i = i + [32m1[0m {
        [36mConsole[0m.WriteLine([91m"got ${[0m<-ch[91m}"[0m)
    }
}

[36mConsole[0m.WriteLine([91m"pipeline drained"[0m)
```

`scope { }` guarantees the goroutines it spawns finish (and surface their
failures) before the block exits. See the
[concurrency guide](https://davidobando.github.io/gsharp/docs/extensions/go-concurrency)
for `select`-style patterns, buffered channels, and `close` semantics.

### Seamless .NET interop

```ansi
[35mpackage[0m interop

[35mimport[0m System
[35mimport[0m System.Collections.Generic
[35mimport[0m System.Linq

[35mlet[0m nums = [36mList[0m[[36mint32[0m]()
nums.Add([32m1[0m)
nums.Add([32m2[0m)
nums.Add([32m3[0m)

[35mlet[0m doubled = nums.Select((x [36mint32[0m) -> x * [32m2[0m).Sum()
[36mConsole[0m.WriteLine([91m"sum of doubles: $[0mdoubled[91m"[0m)   [34m// 12[0m
```

CLR generics use G#'s bracket spelling (`List[int32]`), lambdas flow into
LINQ, and `@DllImport` functions bind as P/Invoke stubs. The full story —
events, delegates, ref/out, function pointers, struct marshalling — is in the
[CLR interop reference](https://davidobando.github.io/gsharp/docs/ref/clr-interop).

Want more? The [Tour of G#](https://davidobando.github.io/gsharp/docs/tour/)
walks through pattern matching, interfaces, extension functions, error
handling, generics, and the rest of the language.

## Editor support

<table>
<tr><td><b>VS Code</b></td><td>

[`gsharplang.vscode-gsharp`](https://marketplace.visualstudio.com/items?itemName=gsharplang.vscode-gsharp)
— syntax highlighting, completion, hover, diagnostics, formatting, build/run
commands, and debugging. `code --install-extension gsharplang.vscode-gsharp`

</td></tr>
<tr><td><b>Visual&nbsp;Studio</b></td><td>

The [G# extension for Visual Studio 2022/2026](src/vs-gsharp/README.md) adds
native projects, NuGet, managed debugging, Test Explorer, templates, and six
G# themes on top of the same language server.

</td></tr>
<tr><td><b>REPL</b></td><td>

`dotnet tool install --global Gsharp.Repl` gives you `gsi`, an interactive
REPL and `.gs` file runner.

</td></tr>
</table>

## Tooling

| Tool | What it does |
| --- | --- |
| [`Gsharp.NET.Sdk`](https://www.nuget.org/packages/Gsharp.NET.Sdk/) | MSBuild SDK — `dotnet build`, `run`, `test`, and `pack` for `.gsproj` projects, including Roslyn source-generator hosting and code analyzers. |
| [`Gsharp.Templates`](https://www.nuget.org/packages/Gsharp.Templates/) | `dotnet new` templates: console, library, xUnit, web. |
| [`Gsharp.Repl`](https://www.nuget.org/packages/Gsharp.Repl/) | `gsi` — interactive REPL and file runner. |
| [`Gsharp.Gsfmt`](https://www.nuget.org/packages/Gsharp.Gsfmt/) | `gsfmt` — the option-free canonical G# formatter used by editors, CI, the SDK, and `cs2gs`. |
| [`Gsharp.Cs2Gs`](https://www.nuget.org/packages/Gsharp.Cs2Gs/) | `cs2gs` — migrates C# projects to G#, including Roslyn analyzers and their tests. |

`cs2gs` doubles as the compiler's quality gate: every C# syntax construct is
classified in a machine-checked coverage inventory, a per-construct
conformance corpus is translated, compiled, IL-verified, and byte-compared
against its C# baseline on every PR, and newly discovered gaps are
automatically filed as issues (see [`tools/cs2gs/README.md`](tools/cs2gs/README.md)).

## Documentation

The [documentation site](https://davidobando.github.io/gsharp/) hosts the
language tour, tutorials, the language guide, the specification, and the
tooling reference; its source lives in [`website/`](website/). Design history
is recorded as [Architecture Decision Records](docs/adr/).

## Repository layout

```
src/
  Core/               # Compiler front-end: syntax, binder, lowering, symbols, emit
  Compiler/           # gsc — command-line compiler driver
  Formatting/         # GSharp.Formatting library and gsfmt CLI
  Repl/               # gsi — interactive REPL
  LanguageServer/     # LSP server backing the editor experience
  Sdk/                # MSBuild SDK, templates, and Gsharp.Extensions
  vs-gsharp/          # Visual Studio extension
tools/cs2gs/          # C# → G# migration tool and conformance corpus
e2etests/             # End-to-end smoke tests
test/                 # xUnit suites covering the compiler, SDK, and tooling
website/              # Docusaurus documentation site
```

## Contributing

Contributions are welcome — read [`CONTRIBUTING.md`](CONTRIBUTING.md) for
build, test, and pull-request guidance. Compatibility commitments are
documented in
[`docs/compatibility-and-stability.md`](docs/compatibility-and-stability.md),
and vulnerabilities can be reported privately through
[`SECURITY.md`](SECURITY.md).

## License

G# is open source under the [MIT license](LICENSE).
