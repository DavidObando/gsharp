---
title: "Release notes"
draft: false
description: "Review G# release highlights, compatibility changes, and links to full GitHub changelogs."
---

# Release notes

G# is pre-1.0 and evolving rapidly. Each release below summarizes the user-facing highlights and breaking changes; for the complete categorized pull-request log, see [GitHub Releases](https://github.com/DavidObando/gsharp/releases).

## Reading these notes

The published **0.6** documentation snapshot and all current installation/download examples target **0.6.174**. Older **0.4** and **0.3** snapshots retain their own commands. Select **Next** only for development features.

## Unreleased

In-development changes on `main` are tracked directly through [merged pull requests](https://github.com/DavidObando/gsharp/pulls?q=is%3Apr+is%3Amerged) and [GitHub Releases](https://github.com/DavidObando/gsharp/releases). Editorial highlights for each release are generated automatically when a tag is published.

## 0.6.174 (December 18, 2026)

This snapshot is grounded in [`v0.6.174`](https://github.com/DavidObando/gsharp/releases/tag/v0.6.174), commit `27ab61bf63ca5bb205b391569205c31a0049fa2b`, published December 18, 2026 at 22:40:26 UTC.

### Highlights

- Extend script member-body declaration reuse to Fork, root BindPrefix, and Nothing remainder (#6178)
- Report GS0155/GS0156 for explicitly typed lambda parameter mismatches on extension and generic calls (#6405)
- ci: install .NET 10.0.x targeting pack in cs2gs-nightly workflow (#6449)
- cs2gs: shared StrongBox capture cells for suspending and nested-closure lifted helpers
- Fix imported CLR override slot identity, unreadable generic constraints, and identity-keyed inference bounds (#5174, #5176, #5175)
- perf: fuse per-body BodyFacts, unify purity predicates, convert collectors to BoundTreeWalker, and extend lambda lowering reuse (#5131)
- Stress-test heap descriptor tearing, atomic managed ref swaps, and async compaction (#5397)
- Complete ADR-0193 Phase 3: TypeSymbol nullability query API, GSA0008, and full src/Core migration

Full categorized changelog: [GitHub Release `v0.6.174`](https://github.com/DavidObando/gsharp/releases/tag/v0.6.174).

## 0.6.85 (December 10, 2026)

This snapshot is grounded in [`v0.6.85`](https://github.com/DavidObando/gsharp/releases/tag/v0.6.85), commit `7f51679f823a84550e312543c46c6c6ed11a7783`, published December 10, 2026 at 00:48:23 UTC.

### Highlights

- fix(cs2gs): preserve non-null anonymous projected storage under #nullable enable
- test(cs2gs): verify params method-group conversions (#6001)
- ADR-0225 follow-ups: overload/argument finality (#6078), prefix-bind reuse and library-host queries (#6079)
- docs: publish the v0.5.767 documentation snapshot
- build: pin bootstrap compiler to published SDK 0.5.767
- ADR-0227 follow-ups: bind-order-independent call-effect summaries, body-local analyzers, plain placeholders
- Semantic model: answers in function literal bodies, and for the arguments and receiver of a call that fails to bind
- Lower interpolated-string-handler arguments in cs2gs (#5965)

Full categorized changelog: [GitHub Release `v0.6.85`](https://github.com/DavidObando/gsharp/releases/tag/v0.6.85).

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
