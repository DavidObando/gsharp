---
title: "Visual Studio extension"
description: "Develop, build, debug, and test G# projects in Visual Studio 2026 and later."
---

# Visual Studio extension

The G# Visual Studio extension (`vs-gsharp`) integrates `.gs` source files and `.gsproj` projects directly into Visual Studio 2026 and later on Windows. It bundles the G# Language Server and layers first-class Common Project System (CPS) support on top of `Gsharp.NET.Sdk`.

## Requirements

- Visual Studio 2026 or later on Windows.
- The .NET 10 runtime, required by the bundled G# Language Server and `Gsharp.NET.Sdk` projects.

## Features

- **`.gs` editing through LSP:** diagnostics while typing, hover, go-to-definition, type definition, implementation and reference navigation, document and workspace symbols, completion, signature help, rename, code actions, CodeLens reference counts, semantic tokens, inlay hints, and canonical formatting via `gsfmt`.
- **First-class `.gsproj` CPS support:** open `.gsproj` projects and solutions containing mixed G# and C# projects with native Solution Explorer integration, NuGet restore, and package management.
- **Native build, run, and debugging:** build, run (`F5`), attach, and step through managed code with Portable PDBs using Visual Studio's standard commands and launch profiles (`Properties/launchSettings.json`).
- **Native Test Explorer:** discover, run, and debug tests in G# test projects using xUnit, NUnit, and MSTest adapters.
- **Project and item templates:** create console apps, class libraries, web apps, xUnit test solutions, and individual class, data class, interface, and package items directly from Visual Studio's New Project and Add New Item dialogs.
- **Themes and snippets:** includes all six G# color themes (`GSharp Ember`, `GSharp Magma`, and `GSharp Synthwave`, each in Dark and Light variants) plus G# code snippets synchronized with the [VS Code extension](vscode.md).

## Settings

Configure the extension under **Tools > Options > G#**:

| Category | Setting | Default | Meaning |
| --- | --- | --- | --- |
| Language Server | Server path | empty | Optional path to `GSharp.LanguageServer.dll`. Leave empty to use the bundled server. |
| Language Server | Enable server log | `false` | Write a detailed language-server protocol log. |
| Language Server | Wait for debugger | `false` | Wait for a debugger to attach when starting the language server. |
| Language Server | Server log path | empty | Optional language-server log file path. |
| Language Server | Cold-start cache | `true` | Persist per-project metadata to speed up language-server startup. |
| Diagnostics | Diagnostics while typing | `true` | Update diagnostics live while typing rather than only on open or save. |
| Completion | Trigger completion on dot | `true` | Show completion automatically after typing `.`. Manual completion remains available. |
| CodeLens | Reference counts | `true` | Show reference-count CodeLens entries on declarations. |
| Inlay Hints | Parameter names | `true` | Show parameter-name hints at call sites. |
| Inlay Hints | Inferred types | `true` | Show inferred types for variables without explicit type clauses. |

Changes to language-feature options take effect after running **Tools > G# > Restart Language Server**.

## Commands

The **Tools > G#** menu provides extension-specific lifecycle and diagnostics commands:

- **Restart Language Server** — restarts the bundled `GSharp.LanguageServer` process.
- **Show Output** — opens the G# output pane containing server transitions, active project status, and logs.
- **Report Issue** — opens the repository issue tracker.

Build, restore, run, debug, and test workflows use Visual Studio's native commands and shortcuts. Server lifecycle transitions and the active project are also displayed transiently in the Visual Studio status bar.

## Related tooling

- [SDK and project files](sdk-projects.md) for `.gsproj` properties and MSBuild targets.
- [Language Server (LSP)](lsp.md) for the underlying protocol capabilities and diagnostics lifecycle.
- [Debugging](debugging.md) for Portable PDB and managed debugger details.
- [VS Code extension](vscode.md) for cross-platform editing in VS Code.
