---
title: "Release notes"
draft: false
description: "Review G# release highlights, compatibility changes, and links to full GitHub changelogs."
---

# Release notes

G# is pre-1.0 and evolving rapidly. Each release below summarizes the user-facing highlights and breaking changes; for the complete categorized pull-request log, see [GitHub Releases](https://github.com/DavidObando/gsharp/releases).

## Reading these notes

The published **0.5** documentation snapshot and all current installation/download examples target **0.5.767**. Older **0.4** and **0.3** snapshots retain their own commands. Select **Next** only for development features.

## Unreleased

In-development changes on `main` are tracked directly through [merged pull requests](https://github.com/DavidObando/gsharp/pulls?q=is%3Apr+is%3Amerged) and [GitHub Releases](https://github.com/DavidObando/gsharp/releases). Editorial highlights for each release are generated automatically when a tag is published.

## 0.5.767 (November 21, 2026)

This snapshot is grounded in [`v0.5.767`](https://github.com/DavidObando/gsharp/releases/tag/v0.5.767), commit `30dcc01a948ce5f876e73f715461a6896bc950d3`, published November 21, 2026 at 20:36:46 UTC.

### Highlights

- **Code-fix service and editor quick fixes:** Added `GSharp.Core.CodeAnalysis.CodeFixes` (plus the `GSharp.CodeAnalysis.Transformations` NuGet package) with FixAll support, diagnostic-delta gating, snippet placeholders, and built-in fixes for common C#-isms (`null` → `nil`, `new T(...)` → `T(...)`, `let` → `var`, numeric casts, and nullability fixes).
- **Library-host packaging (`Gsharp.Compiler`):** Shipped `Gsharp.Compiler` for programmatic compiler hosts alongside hermetic reference sets (`ReferenceResolver.ForReferencePack`) and thread-safe shared `ReferenceResolver` instances across concurrent compilations.
- **Stronger type & nullability safety:** Enforced `T?` kind constraints on source type parameters (`GS0641`), improved flow narrowing across `?.` nil comparisons and `??=` assignments, added mutable tuple-element and addressable tuple-element support, and emitted relationship-level nullability metadata (`class?`, `notnull`, base/interface arguments).
- **Broader .NET & C# interop:** Added P/Invoke return marshalling overrides, `decimal` optional defaults, named arguments on same-compilation custom attributes, constructed interface `base[...]` calls, and continuous `cs2gs` translation parity improvements.

### Breaking changes

- **Source nullable type parameters require a known kind (`GS0641`):** Source `T?` annotations now require constraints proving reference kind (`class`/`class?`/base class) or non-nullable value kind (`struct`/`unmanaged`). Use bare `T` when callers supply a complete nullable argument such as `Id[int32?]`.

Full categorized changelog: [GitHub Release `v0.5.767`](https://github.com/DavidObando/gsharp/releases/tag/v0.5.767).
