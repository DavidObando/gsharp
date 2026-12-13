---
title: "Try G#"
draft: false
description: "Try G# locally in under a minute using the .NET templates, the gsi REPL, or single-file gsc execution, plus browser-playground status."
---

# Try G#

You can go from zero to running G# on your machine in under a minute using the standard .NET SDK.

## 1. Create a project with `dotnet new`

Install the published G# templates and run a starter console app:

```bash
dotnet new install Gsharp.Templates::0.5.767
dotnet new gsharp-console -n MyApp
cd MyApp
dotnet run
```

See the [installation guide](getting-started/install.md) for prerequisites and editor setup, then follow the [15-minute Tour](tour/index.md).

## 2. Launch in GitHub Codespaces

Prefer to try G# in a cloud workspace without installing anything locally? Open a preconfigured container with the .NET SDK, G# templates, and VS Code extension ready to go:

[Open G# in GitHub Codespaces →](https://codespaces.new/DavidObando/gsharp)

## 3. Explore interactively with `gsi`

Want to test an expression, nullable binding, or .NET API without creating a project? Use the interactive REPL (`gsi`):

- Evaluate statements and expressions line by line.
- Run standalone `.gs` scripts directly.
- See [REPL and scripts](tooling/repl.md) for setup and commands.

## 4. Compile and run a single file with `gsc`

For focused compiler experiments without a `.gsproj`, invoke `gsc` directly on a single `.gs` file. See the [Compiler CLI reference](tooling/gsc.md) for options and examples.

## Browser playground status

A hosted browser playground is not yet available because this documentation site is static on GitHub Pages, while executing G# requires an isolated .NET worker running `gsc` with strict CPU, memory, wall-clock, filesystem, and network sandboxing.

<details>
<summary>Planned architecture for a future browser playground</summary>

```text
Browser editor on GitHub Pages → HTTPS API → sandboxed .NET worker → gsc → stdout/stderr/diagnostics
```

A future hosted playground would keep the docs static and add a separately deployed, container-isolated execution backend (for example on Azure Container Apps or Fly.io) with per-request resource budgets, rate limiting, and optional snippet sharing.

</details>
