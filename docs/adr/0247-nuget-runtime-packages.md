# ADR-0247: Publish the G# runtime assemblies as NuGet packages

- **Status**: Proposed
- **Date**: 2026-12-31
- **Issue**: [#6950](https://github.com/DavidObando/gsharp/issues/6950)

## Context

The G# SDK adds Channels, Values, and Extensions as file references to DLLs inside the SDK package. An ordinary C# SDK does not inherit these references through a G# project reference. A G# library that exposes a channel in a public signature can therefore compile, but its C# consumer gets CS0012. A packed G# library must describe the same dependency to NuGet, rather than point into the SDK installation.

## Decision

- Publish `Gsharp.Runtime.Channels`, `Gsharp.Runtime.Values`, and `Gsharp.Extensions` as ordinary managed NuGet packages starting with an SDK release in the `0.7.x` line. Preserve assembly names, signing identities, supported target frameworks, and the existing assembly-version policy. Publish compile and implementation assets in their standard NuGet asset groups, with any actual package dependencies. Do not copy compiler tools or SDK targets into these packages.
- Give each G# SDK project the three normal transitive `PackageReference` items at restore, honoring the existing opt-outs. Default to the SDK's own package version, including any prerelease suffix, as the minimum dependency. Use the same resolved assets for the compiler, design-time build, and publish. Remove the corresponding SDK-file references and project payload copies together.
- Keep all three restore references so a source edit does not need to change the project. During `dotnet pack`, omit a runtime dependency for a target framework only if neither the compiled reference surface nor the compiled implementation references that assembly. Retain the dependency if either artifact references it or an artifact cannot be inspected. Assess each target framework separately. Do not embed the runtime DLLs in the G# library package.
- Let ordinary NuGet restore carry the dependencies to C# and G# consumers. For a `ProjectReference`, the C# project receives compile/runtime assets through the G# library's restore graph. For a `PackageReference`, the packed library supplies the applicable dependencies for the selected target framework. A C# project not using a G# library gets no implicit references and can opt into a runtime package explicitly.

### Versions and upgrades

An application built with SDK `0.7.x` may use a library from `0.7.y` where `y > x`. Let NuGet resolve the newer runtime package. An SDK-added lower minimum must not turn a compatible patch upgrade into a direct-dependency downgrade. Preserve the assembly major/minor within the release line and do not require a matching package patch to bind. At compile time, the SDK rejects a resolved runtime from a newer assembly major/minor than it supports; the diagnostic names the runtime and asks the user to upgrade the SDK or align the dependencies. Apply the check to the resolved compiler references, so a lock file or a transitive dependency cannot bypass it.

Do not change existing SDK pins. When a `0.7` G# application consumes a `0.6` G# library, keep the newer compatible package asset as the single reference and copy-local implementation. Recognize and suppress the old SDK's file copy of that same runtime; do not suppress unrelated assemblies or conflicting identities. Verify the old library binds to the package assembly and the C# consumer sees neither duplicate copies nor CS1704.

Upgrade instructions must tell users that restore adds three runtime package entries to `packages.lock.json` for each applicable target framework. Regenerate the lock file once outside locked mode and review and commit it before resuming locked restores. Offline builds must mirror or cache the three matching runtime packages alongside the SDK. With Central Package Management, supply the SDK minimum for implicit references through CPM-compatible metadata, honor compatible central versions, and report a lower version instead of silently overriding it. Do not require projects to repeat the three references.

### Release and acceptance

Add the three packages to the versioned artifact manifest and package-content checks. Build and prerelease-test the exact artifacts in the existing staged feed. Add `publish-nuget-runtime` after `publish-verify`; let it run alongside compiler publication and make `publish-nuget-sdk` wait for both. Configure NuGet Trusted Publishing for each new ID, verify the runtime packages are visible before the dependent SDK, and update the post-release website package lists and SDK usage docs.

Bank a minimal Channels public-signature project reproducing CS0012 on the old pin. In PR CI, build and run C# consumers through both reference routes using an isolated feed. Inspect package dependency groups for no usage, implementation-only usage, and public-surface usage. Test all three runtimes, patch roll-forward, future-line rejection, mixed SDK pins, cached locked restore, CPM, trimming, and NativeAOT. Preserve required trim roots and assert one resolved runtime copy and no new trim or AOT diagnostics for supported signatures.

## Consequences

The G# SDK no longer needs to inject SDK-local project references to these DLLs, and applications can restore one runtime graph with both C# and G# projects. Publishing the SDK now depends on publishing all three runtimes. Projects pinned to older SDKs retain their current file-reference behavior.
