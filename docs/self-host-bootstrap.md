# Self-host bootstrap: stage 0, stage 1, stage 2

Issue [#4631](https://github.com/DavidObando/gsharp/issues/4631). The compiler is written in G# source since the 0.5 cut-over (see [`self-migration-cutover.md`](self-migration-cutover.md)).
Bootstrapping it takes three compilers:

| Stage | Compiler | Built from | Built by |
|---|---|---|---|
| 0 | the `Gsharp.NET.Sdk` release pinned in `global.json` (at the cut-over, the C#-built `0.4.1270`; since then a G#-built 0.5.x release) | the source of that release | the release before it (csc for the 0.4 line) |
| 1 | stage-1 `Gsharp.NET.Sdk` | the repository's G# source | stage 0 |
| 2 | the same G# tree rebuilt | the same G# tree | stage 1 |

The cut-over required stage 2 to reproduce stage 1, and was certified that way
(see [`self-migration-cutover.md`](self-migration-cutover.md)). The
certification contract is defined by
[ADR-0198](adr/0198-isolated-stage-2-self-host-certification.md). It requires
immutable isolated source and build trees, controller-owned evidence, graph and
toolchain revalidation at each build/test boundary, and complete-PE equality
except for the exact validated `Module.Mvid` GUID slot. Draft PR #4693 was an
in-place prototype and discrimination inventory; it was closed without landing.

How the cut-over was bootstrapped and certified (owner decision recorded in
#4631):

- **Stage 1 (bootstrap):** the G# source compiled by the published
  `Gsharp.NET.Sdk` **0.4.1270**, the final C#-built SDK, pinned once in the
  repository's `global.json` `msbuild-sdks`.
- **Stage 2 (certification):** the G# source compiled again by the stage-1
  compiler. The cut-over was accepted only when stage 1 and stage 2 produced
  identical PE bytes for `GSharp.Core.dll` and `gsc.dll`, except the
  structurally validated 16-byte `Module.Mvid` GUID slot, and
  `RefactoringBaselineTests`, Core.Tests and Compiler.Tests passed under
  stage 2.
- The pin then moved from 0.4.1270 to 0.5.7, a 0.5 release. Since then, each
  release is the repository built by an earlier G# release, as described
  below.

Where the C# source went, and the N-1 rule for repository source, are in
[`CONTRIBUTING.md`](../CONTRIBUTING.md).

After the cut-over, every release is the repository built by the previous pin,
so a release is stage 1 of its tag. A pin-move PR builds `main` with that
release, which makes its green CI the stage-2 verification. The controller below
is optional, owner-run evidence; it is not a merge or publish requirement.
A cheap two-build fixpoint comparison in CI is tracked in
[#4925](https://github.com/DavidObando/gsharp/issues/4925).

The replacement controller is `build/selfhost-stage2.py`. It creates a new
controller-owned work root, freezes one source snapshot, derives separate stage
trees, runs graph discovery, restore, build, pack, test, and output acceptance
inside restricted command boundaries, and writes evidence outside both build
trees. The work path must not exist before the run.

Use `--migrated-tree` instead of `--tree` to certify a pre-migrated directory without Git metadata.
`--freeze-migrated-tree TREE SNAPSHOT` creates a read-only snapshot for inspection.
The caller and snapshot roots must be disjoint, including through symbolic-link aliases.
The controller rejects overlapping roots before it changes either tree.
The migrated-tree manifest records directory paths, including empty directories.
Freezing preserves these directories in the snapshot and both derived stage trees.
Verification rejects added, removed, or renamed directories in the caller or snapshot.
Directory rows use `kind: "directory"`, size `0`, and an empty `sha256` value.
Regular-file rows keep their existing schema and toolchain identities remain unchanged.
Root directory rows use path `.`.
`callerTreeSha256` binds the caller's original permission bits, independently of the normalized read-only snapshot identity.
Caller verification detects `chmod` changes to files, directories, and the root.
Archive extraction and digest failures return controlled errors, including truncated streams and decompression failures.
All archive readers share the same error boundary, including delegated package verification.
It handles encrypted or unsupported ZIP members, malformed UTF-8 names and hash files, and available codec failures.
Certification writes `certified: false` in its failure report when the report directory is writable.
Tar and ZIP readers validate the complete member tree before payload hashing or extraction.
They reject duplicate paths, normalized aliases, case-folded or Unicode-equivalent aliases, and file/directory prefix collisions.
The same validation applies to package caches, SDK resolution, payload verification, and bootstrap package rewriting.
The caller archive and default toolchain archive snapshot must be disjoint, including through path aliases.
Only explicit controller-owned, read-only snapshots support same-path reuse, and their hashes still require approval.
Invalid member trees cannot replace an existing extracted package cache.
Valid single paths with repeated separators remain supported, and valid package payload hashes retain their existing encoding.

```sh
python3 build/selfhost-stage2.py \
  --tree <prepared-migrated-tree> \
  --bootstrap <stage-0-Gsharp.NET.Sdk.nupkg> \
  --work <new-controller-root-under-cache> \
  --project src/Core/Core.gsproj \
  --project src/Compiler/Compiler.gsproj \
  --assembly Core/GSharp.Core.dll \
  --assembly Compiler/gsc.dll \
  --test 'test/Core.Tests/Core.Tests.gsproj::<filter>' \
  --test-env GSHARP_SKIP_ILVERIFY=1 \
  --test-adapter-sha256 c5ac41b36fac0fcef9714fb80fea0175913530fb53dd7bb8e5e1470339667100 \
  --test-adapter-sha256 194458c816e0ea9ff0c5eac8896c52133fe9205661833b3d0f57e85a4e66936b \
  --test-adapter-sha256 ec705ad62e33f31fc46ad5800c9b1694c02d0ec4e1ee704712da9f24ebbea22e \
  --test-adapter-sha256 3166dc70323fb30ccf1cedb0fe86f2ad122c46d254542342d90386efc4c9285c
```

Tests run from a verified disposable copy of the accepted stage-2 outputs,
because suites write scratch files next to their own assembly. The copy is
checked against the accepted hashes before the run, and the certified outputs
stay read-only and are re-verified afterwards. The test host gets
`CS2GS_TEST_SOURCE_ROOT` (the immutable stage tree) and only the allowlisted
`--test-env GSHARP_SKIP_ILVERIFY=1` (shown above, required because the
sandbox has no `dotnet-ilverify`), which is recorded in the report. Tests that cannot run outside the repository
layout fail identically under stage 1 and are excluded by name in
`build/selfhost/stage2-env-bound-tests.json` until
[#4873](https://github.com/DavidObando/gsharp/issues/4873) is fixed.

When `CS2GS_TEST_SOURCE_ROOT` selects a source tree, cs2gs stages local SDK and RID compiler packages in
`AppContext.BaseDirectory/.cs2gs-local-feed`. Compilation and test projects read that feed through generated NuGet configuration.
This directory is in the writable test workspace. The immutable source tree stays unchanged.
Newest-version and exact-version discovery also search this staging feed.
Existing source `.nugs` lookup and build-output precedence remain unchanged.

The controller supports a reproducible, machine-independent toolchain trust
anchor pinned by official Microsoft release-metadata SHA-512 digests in
`build/selfhost/dotnet-sdk-manifest.json` (keyed by RID, matching
`global.json`'s `sdk.version` `11.0.100`, plus the verified `net10.0`
supplementary runtime and targeting-pack archive `10.0.405` / `10.0.16`
overlaid strictly into `shared/` and `packs/` with collision rejection so
`net10.0` projects and controller helpers build and run offline inside the
isolated sandbox).

- Acquire and verify both pinned archives into controller-owned paths (reuses
  already-verified cached archives offline without network access):

  ```sh
  python3 build/selfhost-stage2.py --acquire-dotnet-archive ~/.cache/stage2-sdk/dotnet-sdk-11.0.100.tar.gz
  python3 build/selfhost-stage2.py --acquire-dotnet-extra-archive net10.0 ~/.cache/stage2-sdk/dotnet-sdk-10.0.405.tar.gz
  python3 build/selfhost-stage2.py --probe-toolchain \
    --dotnet-archive ~/.cache/stage2-sdk/dotnet-sdk-11.0.100.tar.gz \
    --dotnet-extra-archive ~/.cache/stage2-sdk/dotnet-sdk-10.0.405.tar.gz
  ```

- Run certification directly against the G# Git tree (`--tree .`, no C#
  migration leg required) using either offline pre-acquired archives
  (`--dotnet-archive` + `--dotnet-extra-archive`, automatically verified
  against `build/selfhost/dotnet-sdk-manifest.json`) or controller-managed
  acquisition (`--fetch-dotnet-archive`, which fetches both the primary SDK
  and all declared supplementary archives, optionally with
  `--dotnet-archive-cache DIR` and `--dotnet-rid RID`):

  ```sh
  python3 build/selfhost-stage2.py \
    --tree . \
    --bootstrap ~/.nuget/packages/gsharp.net.sdk/<pin>/gsharp.net.sdk.<pin>.nupkg \
    --dotnet-archive ~/.cache/stage2-sdk/dotnet-sdk-11.0.100.tar.gz \
    --dotnet-extra-archive ~/.cache/stage2-sdk/dotnet-sdk-10.0.405.tar.gz \
    --work ~/.cache/stage2-run \
    --project src/Core/Core.gsproj \
    --project src/Compiler/Compiler.gsproj \
    --assembly Core/GSharp.Core.dll \
    --assembly Compiler/gsc.dll \
    --test 'test/Core.Tests/Core.Tests.gsproj::<filter>' \
    --test-env GSHARP_SKIP_ILVERIFY=1 \
    --test-adapter-sha256 c5ac41b36fac0fcef9714fb80fea0175913530fb53dd7bb8e5e1470339667100 \
    --test-adapter-sha256 194458c816e0ea9ff0c5eac8896c52133fe9205661833b3d0f57e85a4e66936b \
    --test-adapter-sha256 ec705ad62e33f31fc46ad5800c9b1694c02d0ec4e1ee704712da9f24ebbea22e \
    --test-adapter-sha256 3166dc70323fb30ccf1cedb0fe86f2ad122c46d254542342d90386efc4c9285c
  ```

- Explicit hash pins (`--dotnet-archive-sha256` / `--dotnet-archive-sha512`,
  plus `--dotnet-extra-archive-sha256` / `--dotnet-extra-archive-sha512`)
  and `--verify-dotnet-archive ARCHIVE <sha256|sha512|manifest> DESTINATION`
  remain supported for custom or offline archive inspection.
- Migration and certification can still use separate jobs through
  `--migrated-tree`.
- On-demand hosted CI certification is available via the manual
  `workflow_dispatch`-only workflow `.github/workflows/selfhost-stage2.yml`
  (defaulting to `ubuntu-latest`, disabling AppArmor userns restrictions before
  probing `bwrap`, and running directly against `--tree .`); it is not a
  pull-request or scheduled check.
- `python3 build/selfhost-stage2.py --probe-toolchain` reports in seconds
  whether a local host installation qualifies (or pass `--dotnet-archive` and
  `--dotnet-extra-archive` to validate pinned archives).
- `build/verify-stage2-report.py` rejects a report unless it is a real
  `certified: true` with equal `GSharp.Core.dll` and `gsc.dll`, positive
  passing tests, and (whenever `dotnetArchive` is recorded or
  `--require-dotnet-archive` is passed) symlink-free controller-owned archive
  and supplementary-archive snapshots rehashed against the pinned manifest.
  When `--require-dotnet-archive` is passed without `--dotnet-archive-sha256`
  or `--dotnet-archive-sha512`, self-asserted `explicit-hash` reports are
  rejected and `pinned-manifest` verification is mandatory. When verifying an
  `explicit-hash` report that records `supplementaryArchives`, each overlay
  must also be independently authenticated against `dotnet-sdk-manifest.json`
  or caller-supplied `--dotnet-extra-archive-sha256` /
  `--dotnet-extra-archive-sha512` digests.

Recorded runs on the 0.4.13xx line certified with
both assemblies byte-identical (the MVID slot happened to match too), with 11229
Core.Tests and 6990 Compiler.Tests passing under stage 2. Those counts are the
selected tests: the environment-bound exclusions above are not included.

Stage-2 v1 rejects symbolic links, hard links, dirty Git inputs, versioned
project SDK overrides, multitargeting, context-changing or build-disabled
references, secret-bearing restore configuration, and unmodeled project targets
or tasks. The current-closure hash allowlist contains the
`Gsharp.Extensions` compile-item reset, SDK packing targets, bootstrap imported
targets and task declaration, plus exact definitions from the pinned
Nerdbank.GitVersioning, Microsoft.SourceLink, Microsoft.Build.Tasks.Git,
Microsoft.NET.Test.Sdk, Microsoft.CodeAnalysis.Analyzers, and coverlet.collector
packages, and Microsoft.CodeCoverage and Microsoft.Extensions.Logging.Abstractions
and Microsoft.Extensions.Options packages.
Restore is offline inside the restricted boundary; required packages must
already be available from the frozen local inputs.

## Packing stage 1

```sh
python3 build/selfhost-pack-stage1.py \
  --tree <migrated-tree> \
  --bootstrap <Gsharp.NET.Sdk.<v>.nupkg> \
  --out <dir> [--version <stage1-version>] [--work <dir>]
```

The script changes the tree in place, idempotently, and records every change in `<work>/stage1-report.json`:

- It stages the stage-0 nupkg, plus its `GSharp.CodeAnalysis.Analyzers.Testing` sibling, into the tree's `.nugs` feed.
- It pins `Gsharp.NET.Sdk` once, under `msbuild-sdks` in `global.json`. The file is rewritten as plain JSON, so comments and formatting are not kept (the repository's `global.json` has none). A BOM is kept. A tree migrated with `cs2gs migrate --sdk-pin global-json` is already bare. In a per-project tree, the generated pin is the one on `src/Core/Core.gsproj`, and it is rewritten to the bare name wherever it appears. Pins on samples and templates are intentional and are left alone.
- MSBuild lets a versioned `Sdk` attribute silently override `global.json`, so the script fails if a toolchain project still carries one.

It restores the projects that the SDK's `Pack*` targets build through nested `<MSBuild>` calls, then runs `dotnet pack` on the SDK project.
Nerdbank.GitVersioning ignores `-p:PackageVersion` (and outside git it packs as `<major>.<minor>.0-g`), so the script stamps
the stage-1 version (default `<major.minor.patch>-stage1`) into the nuspec of the package and its `.snupkg` afterwards. That version must differ from the
bootstrap version, because NuGet package caches are keyed by id and version.

The package is verified before the script succeeds:

- Its `tools/`, `Sdk/` and `build/` payload must contain everything the stage-0 package does. Missing XML documentation files are reported, not fatal.
- `tools/compiler/gsc` and `tools/compiler/GSharp.Core` must have been compiled from `.gs` sources: their portable PDBs name `.gs` documents and no `.cs` ones.

Measured on the nightly 36930275716 tree (main `6c4824cbc`):

- Stage-1 pack (the migrated tree compiled and packed with stage 0): 25 minutes.
- Package payload: 150 entries.
- Extras over stage 0: G#-built executables also ship `Gsharp.Extensions`, `Gsharp.Runtime.Channels` and `Gsharp.Runtime.Values`.
- Missing docs: the XML documentation of the three executables.
