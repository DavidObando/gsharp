---
title: "Release notes"
draft: false
description: "Review G# release highlights, compatibility changes, and links to full GitHub changelogs."
---

# Release notes

G# is pre-1.0 and evolving rapidly. Each release below summarizes the user-facing highlights and breaking changes; for the complete categorized pull-request log, see [GitHub Releases](https://github.com/DavidObando/gsharp/releases).

## Reading these notes

The published **0.7** documentation snapshot and all current installation/download examples target **0.7.78**. Older **0.4** and **0.3** snapshots retain their own commands. Select **Next** only for development features.

## Unreleased

In-development changes on `main` are tracked directly through [merged pull requests](https://github.com/DavidObando/gsharp/pulls?q=is%3Apr+is%3Amerged) and [GitHub Releases](https://github.com/DavidObando/gsharp/releases). Editorial highlights for each release are generated automatically when a tag is published.

## 0.7.78 (January 2, 2027)

This snapshot is grounded in [`v0.7.78`](https://github.com/DavidObando/gsharp/releases/tag/v0.7.78), commit `5dc34fa294a939465e5a90687bd90c52d87546ab`, published January 2, 2027 at 04:58:01 UTC.

### Breaking changes

- Emit oblivious property metadata without changing source types
- Preserve nominal array and constructor selection
- Use accessor nullable context for imported index parameters
- Keep symbolic generic arguments in expression-tree lambda probes
- Preserve return-only borrows through out parameters
- Reject temporary struct setters and warn on let receiver mutations
- Apply typed nil capture effects throughout loops
- Check inferred nullable receivers in disabled files
- Prefer compatible stored delegates over object in imported overloads
- Preserve guarded query and local list result types in cs2gs
- Reject writes through copied nullable struct receivers
- Fix awaited coalescing and constructor, event, and delegate interop
- fix: prefer Task for nil results in imported async overloads
- Prefer reusable stored delegates with closed framework arguments
- Keep compound indexer writes through by-value parameters
- Check arithmetic at the result width of small integers
- Preserve C# receiver, getter, and explicit conversion semantics
- Preserve conditional out joins and diagnose nested quoted delegates
- Preserve anonymous identity and qualified delegate migration
- feat(interop): support verified formatted aggregate marshalling
- Reject incompatible core library references at use sites
- Preserve struct reads, enum behavior, and quoted conversions in cs2gs

### Highlights

- perf(gsgen): skip invocation witnesses for audited generators
- Avoid a crash in imported generic nil-lambda probes
- Reject borrows of implicit in temporaries outside their blocks
- Emit verifiable IL for nil coalescing into tuples
- Fix argument binding and out assignment in imported base constructors
- fix: support enum and explicitly marshalled object P/Invoke signatures
- fix(gsgen): preserve constructed types in typeof attribute arguments
- fix: reject P/Invoke conversions with runtime marshalling disabled

Full categorized changelog: [GitHub Release `v0.7.78`](https://github.com/DavidObando/gsharp/releases/tag/v0.7.78).

## 0.6.385 (December 31, 2026)

This snapshot is grounded in [`v0.6.385`](https://github.com/DavidObando/gsharp/releases/tag/v0.6.385), commit `40de9b0da6b557f2142a729d6a7b31985286dec6`, published December 31, 2026 at 01:18:28 UTC.

### Highlights

- **Trimmed publishing works again.** Publishing with `PublishTrimmed` no longer crashes the IL linker on the debug symbols that the compiler writes.
- **Safer generics.** The compiler now rejects unrelated generic conversions, for example `List[Own]` to `List[object]`. Earlier versions could accept them and read wrong memory or crash at run time.
- **Correct maps and channels of your own types.** `map[string, List[MyClass]]` and `chan[List[MyClass]]` now use your type in the compiled library.
- **Better .NET interop.** You can call C# `params` collection methods (`Span`, `List`, `IEnumerable` and more), use expression trees in more places, and call libraries with nullable annotations more reliably.
- **Multi-targeting.** A project can list several frameworks in `TargetFrameworks`, for building and for packing.
- **Trim warnings while you build.** The compiler reports the direct IL2067, IL2070, IL2072 and IL2075 reflection warnings at build time, not only when you publish.
- **Many cs2gs fixes.** Translated C# keeps its evaluation order, numeric behavior and null checks in many more cases.

### Breaking changes

- **`_` is reserved for discards.** It can no longer be the name of a variable you read, a function, a field or a type. Write `$_` for a real name. You can now write `_ = expression` to discard a value.
- **Rebuild libraries together.** If a library exposes a `map` or `chan` that contains a generic type of its own classes, such as `map[string, List[MyClass]]`, rebuild the library and its consumers with this version.
- **Overloads that take `Func[T]` and `Func[Task[T]]`.** `Run(() -> Work())`, where `Work` returns a `Task`, now calls the `Func[Task[T]]` version, as C# does. `Run(async () -> 5)` does not change. Check your own retry and wrapper helpers.
- **String arrays in format calls.** `Console.WriteLine("{0}", names)` with a `[]string` now prints the first element, as C# does, not `System.String[]`.
- **Array conversions inside functions and list literals are explicit.** A `Func[[]string]` no longer converts to `Func[[]object]`, and `List[[]object]{names}` needs a converted array.
- **More code gives an error.** Examples are a `catch` type that is not an exception, a conversion between unrelated types in `??`, and calls that are ambiguous in C# too.
- **New warning GS0702** for empty `if`, `else`, `for`, `while`, `catch` and `finally` blocks. Add a comment that says why the block is empty.
- **Intel Macs are no longer supported.** G# is not built, tested or released for macOS on x64. The SDK falls back to the portable compiler there.

### Known issue

- Builds can take longer than with 0.6.174, because the source generator step analyzes the code a second time ([#7180](https://github.com/DavidObando/gsharp/issues/7180)). If your project does not use source generators, set `GsharpRunSourceGenerators` to `false`.

Full categorized changelog: [GitHub Release `v0.6.385`](https://github.com/DavidObando/gsharp/releases/tag/v0.6.385).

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
