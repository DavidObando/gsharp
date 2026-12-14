---
title: "Introduction to G#"
description: "Meet G#: expressive syntax, explicit nullable types, and structured concurrency on the .NET runtime."
sidebar_position: 1
---

# Introduction to G#

G# is a programming language for .NET with expressive data types, explicit nullability, and structured concurrency. It brings clean ideas from Go, Kotlin, and Swift directly to the .NET runtime and library ecosystem.

Start with a small program and grow into full multi-project solutions. G# compiles to ordinary managed assemblies that interoperate seamlessly with C# and F#.

## Explore the docs

<DocCards>
  <DocCard eyebrow="01 / Get started">
    ### [Install G#](getting-started/install.md)

    Install the templates and SDK, then run your first program with [Hello, G#](getting-started/quickstart.md).
  </DocCard>
  <DocCard eyebrow="02 / 15-minute tour">
    ### [A Tour of G#](tour/index.md)

    Walk through variables, data classes, nullability, concurrency, and .NET interop one short program at a time.
  </DocCard>
  <DocCard eyebrow="03 / Language guide">
    ### [Effective G#](guide/effective-gsharp.md)

    Learn idiomatic G# style, [types and values](guide/types-and-values.md), and [structured concurrency](guide/concurrency.md).
  </DocCard>
  <DocCard eyebrow="04 / Real project">
    ### [Build Trail](tutorials/trail.md)

    Assemble a concurrent workspace-inventory CLI using channels, bounded worker pools, and .NET JSON & hashing APIs.
  </DocCard>
  <DocCard eyebrow="05 / Bring your background">
    ### Coming from another language?

    Compare concepts directly: [C#](bridges/gsharp-for-csharp-developers.md), [Go](bridges/gsharp-for-go-developers.md), [Kotlin](bridges/gsharp-for-kotlin-developers.md), or [Swift](bridges/gsharp-for-swift-developers.md).
  </DocCard>
  <DocCard eyebrow="06 / Lookup">
    ### [Concept quick reference](ref/quick-reference.md)

    Jump to concise rules, the [language specification](ref/spec.md), [CLR interop](ref/clr-interop.md), or [diagnostics](ref/diagnostics.md).
  </DocCard>
</DocCards>

## Who G# is for

- **.NET & C# developers:** Keep your libraries, NuGet packages, and `dotnet` workflow while writing lighter, data-first syntax with explicit nullability.
- **Go developers:** Keep packages, `func`, `defer`, `go`, channels, and `select`—paired with .NET generics, nullable types, and CLR libraries.
- **Kotlin & Swift developers:** Bring your intuition for `data class`, `if let`, and value semantics to the .NET runtime.

G# is pre-1.0 and actively evolving. Check the [feature matrix](ref/feature-matrix.md) and [release notes](release-notes.md) for current capabilities and upgrade details.

## How G# runs

Use `dotnet build`, `dotnet run`, and an SDK-style `.gsproj` for everyday project work (`Gsharp.NET.Sdk` plugs the G# compiler directly into MSBuild).

For quick experiments, run a single file directly with `gsc` or explore interactively in the `gsi` REPL. The compiler runs on .NET 10, while application target frameworks are configurable independently—see [SDK and project files](tooling/sdk-projects.md) for cross-targeting details.
