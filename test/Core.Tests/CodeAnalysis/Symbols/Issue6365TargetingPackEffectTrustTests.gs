// <copyright file="Issue6365TargetingPackEffectTrustTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #6365 and ADR-0208: framework effect trust comes from the targeting pack that the build resolved.
/// @remarks The fixture pack has the NuGet layout, and no host .NET install contains its images. Each test
/// compiles a narrowed out parameter that `object.ReferenceEquals` keeps narrowed only under a trusted
/// framework effect model.
open class Issue6365TargetingPackEffectTrustTests {
    @Fact
    func PackReferencesWithoutThePack_AreNotTrustedByHostDiscovery() {
        using let pack = Issue6365TargetingPackFixture()
        let diagnostics = Compile(ReferenceResolver.WithReferences(pack.ReferencePaths))
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func PackReferencesWithTheResolvedPack_KeepTheNarrowing() {
        using let pack = Issue6365TargetingPackFixture()
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(pack.ReferencePaths, []string{pack.PackRoot})
        )
        Assert.DoesNotContain(diagnostics, (diagnostic Diagnostic) -> diagnostic.IsError)
    }

    @Fact
    func ResolvedPack_ReplacesHostDiscoveryForItsResolver() {
        // The host runtime images are trusted by host discovery. The resolved pack does not list them, so
        // the result must not depend on the host install.
        using let pack = Issue6365TargetingPackFixture()
        using let control = ReferenceResolver.WithReferences(pack.HostReferencePaths)
        Assert.DoesNotContain(Compile(control), (diagnostic Diagnostic) -> diagnostic.IsError)
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(pack.HostReferencePaths, []string{pack.PackRoot})
        )
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func ResolvedPack_TrustsOnlyTheAssembliesItsManifestLists() {
        using let pack = Issue6365TargetingPackFixture([]string{"System.Runtime"})
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(pack.ReferencePaths, []string{pack.PackRoot})
        )
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func ResolvedPack_DoesNotTrustAnUnlistedImageWithAListedName() {
        // The manifest lists the names, but at another folder of the same pack. The copies are not at a
        // listed path, so they get no trust.
        using let pack = Issue6365TargetingPackFixture(listedFolder: "ref/other")
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(pack.ReferencePaths, []string{pack.PackRoot})
        )
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func ResolvedPacks_DoNotPoolNamesAcrossPacks() {
        // The first pack lists only System.Runtime. A second pack lists System.Private.CoreLib but has no
        // image for it, so the unlisted copy in the first pack gets no trust.
        using let pack = Issue6365TargetingPackFixture([]string{"System.Runtime"})
        let other = System.IO.Path.Combine(pack.Root, "other-pack")
        Issue6365TargetingPackFixture.WriteManifest(
            other,
            Issue6365TargetingPackFixture.CopiedNames,
            "ref/net${Environment.Version.Major}.0"
        )
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(pack.ReferencePaths, []string{pack.PackRoot, other})
        )
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func ResolvedPack_WithoutAManifest_GivesNoTrust() {
        using let pack = Issue6365TargetingPackFixture()
        System.IO.File.Delete(System.IO.Path.Combine(pack.PackRoot, "data", "FrameworkList.xml"))
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(pack.ReferencePaths, []string{pack.PackRoot})
        )
        AssertNarrowingLost(diagnostics)
    }

    @Fact
    func WithTargetingPackReferences_IsPublicOnReferenceResolver() {
        let method = typeof(ReferenceResolver).GetMethod(
            "WithTargetingPackReferences",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static
        )
        Assert.NotNull(method)
    }

    @Fact
    func WithTargetingPackReferences_NullEmptyOrWhitespacePacks_UseHostDiscovery() {
        using let pack = Issue6365TargetingPackFixture()
        for packs in[]IEnumerable[string]? {nil, Array.Empty[string](), []string{"", "   "}} {
            let diagnostics = Compile(ReferenceResolver.WithTargetingPackReferences(pack.HostReferencePaths, packs))
            Assert.DoesNotContain(diagnostics, (diagnostic Diagnostic) -> diagnostic.IsError)
        }
    }

    @Fact
    func WithTargetingPackReferences_RelativeDuplicateAndMultiplePacks_KeepTheNarrowing() {
        using let pack = Issue6365TargetingPackFixture()
        let missing = System.IO.Path.Combine(pack.Root, "missing-pack")
        let relative = System.IO.Path.GetRelativePath(System.IO.Directory.GetCurrentDirectory(), pack.PackRoot)
        let diagnostics = Compile(
            ReferenceResolver.WithTargetingPackReferences(
                pack.ReferencePaths,
                []string{missing, relative, pack.PackRoot}
            )
        )
        Assert.DoesNotContain(diagnostics, (diagnostic Diagnostic) -> diagnostic.IsError)
    }

    @Fact
    func WithTargetingPackReferences_NullOrEmptyReferencesWithPacks_PreservesPackPolicy() {
        // PR #6436 review: when referencePaths is null or empty, non-empty targetingPacks must still govern
        // trust over default references instead of silently falling back to host discovery.
        using let pack = Issue6365TargetingPackFixture()
        for references in[]IEnumerable[string]? {nil, Array.Empty[string]()} {
            let diagnostics = Compile(
                ReferenceResolver.WithTargetingPackReferences(references, []string{pack.PackRoot})
            )
            AssertNarrowingLost(diagnostics)
        }
        // Positive control: a pack that lists the actual host runtime images trusts them.
        let hostPackRoot = System.IO.Path.Combine(pack.Root, "host-pack")
        let hostRefFolder = "ref/net${Environment.Version.Major}.0"
        let hostRefDir = System.IO.Path.Combine(hostPackRoot, hostRefFolder)
        System.IO.Directory.CreateDirectory(hostRefDir)
        for source in pack.HostReferencePaths {
            System.IO.File.Copy(source, System.IO.Path.Combine(hostRefDir, System.IO.Path.GetFileName(source)))
        }
        Issue6365TargetingPackFixture.WriteManifest(
            hostPackRoot,
            Issue6365TargetingPackFixture.CopiedNames,
            hostRefFolder
        )
        let trusted = Compile(ReferenceResolver.WithTargetingPackReferences(nil, []string{hostPackRoot}))
        Assert.DoesNotContain(trusted, (diagnostic Diagnostic) -> diagnostic.IsError)
    }

    @Fact
    func WithReferences_EmptyReferencesAndEmptyHostPathsWithPacks_PreservesPackPolicy() {
        // PR #6436 R4: with empty referencePaths AND empty hostPaths, the true empty-host branch preserves
        // default host references under the explicit pack policy and fails closed for already-loaded host
        // assemblies that lack verified load-time full-PE provenance (never hashing Assembly.Location from disk).
        using let pack = Issue6365TargetingPackFixture()
        let untrusted = ReferenceResolver.WithReferences(
            Array.Empty[string](),
            Array.Empty[string](),
            []string{pack.PackRoot}
        )
        Assert.Contains(typeof(object).Assembly, untrusted.Assemblies)
        AssertNarrowingLost(Compile(untrusted))

        // Even a pack listing the current on-disk bytes of typeof(object).Assembly.Location must NOT
        // authorize an already-loaded host assembly that has no verified load-time PE fingerprint.
        let hostPackRoot = System.IO.Path.Combine(pack.Root, "empty-host-disk-pack")
        let hostRefFolder = "ref/net${Environment.Version.Major}.0"
        let hostRefDir = System.IO.Path.Combine(hostPackRoot, hostRefFolder)
        System.IO.Directory.CreateDirectory(hostRefDir)
        for source in pack.HostReferencePaths {
            System.IO.File.Copy(source, System.IO.Path.Combine(hostRefDir, System.IO.Path.GetFileName(source)))
        }
        Issue6365TargetingPackFixture.WriteManifest(
            hostPackRoot,
            Issue6365TargetingPackFixture.CopiedNames,
            hostRefFolder
        )
        let withoutLoadProvenance = ReferenceResolver.WithReferences(
            Array.Empty[string](),
            Array.Empty[string](),
            []string{hostPackRoot}
        )
        Assert.Contains(typeof(object).Assembly, withoutLoadProvenance.Assemblies)
        AssertNarrowingLost(Compile(withoutLoadProvenance))

        // Positive control: loading host BCL into MLC captures immutable load-time PE bytes, so the same
        // hostPackRoot authorizes them.
        let withMlcProvenance = ReferenceResolver.WithTargetingPackReferences(nil, []string{hostPackRoot})
        Assert.DoesNotContain(Compile(withMlcProvenance), (diagnostic Diagnostic) -> diagnostic.IsError)
    }

    @Fact
    func AssignedRootsCollector_UntrustedPack_DoesNotDeferHostLinqCallbackWrite() {
        // PR #6436 R4: callback analysis in AssignedRootsCollector must consult the compilation's resolver
        // so host Enumerable.Select is not treated as deferred under an untrusted targeting-pack policy.
        const source = `package Repro6371Callback

import System.Diagnostics.CodeAnalysis
import System.Linq

class Box {
    var Name string = ""
}

class Probe {
    shared {
        func TryGet(@NotNullWhen(true) out node Box?) bool {
            node = Box()
            return true
        }
        func Check(arr []Box?, @NotNullWhen(true) out node Box?) bool {
            if TryGet(out node) {
                let _ = Enumerable.Select([]int32{1}, (i int32) -> {
                    arr[0] = nil
                    return i
                })
                return node.Name == ""
            }
            return false
        }
    }
}
`
        using let pack = Issue6365TargetingPackFixture()
        let selectMethod = typeof(Enumerable)
            .GetMethods()
            .First((m System.Reflection.MethodInfo) -> m.Name == "Select" && m.GetParameters().Length == 2)
        using let defaultResolver = ReferenceResolver.Default()
        Assert.True(
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .StatementBinder
                .DefersImportedCallbackArguments(selectMethod, defaultResolver)
        )
        using let untrustedResolver = ReferenceResolver.WithReferences(
            Array.Empty[string](),
            Array.Empty[string](),
            []string{pack.PackRoot}
        )
        Assert.False(
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .StatementBinder
                .DefersImportedCallbackArguments(selectMethod, untrustedResolver)
        )

        using let controlCompilation = Compilation(defaultResolver, SyntaxTree.Parse(source))
        Assert.DoesNotContain(controlCompilation.GetDiagnostics(), (d Diagnostic) -> d.IsError)

        using let untrustedCompilation = Compilation(untrustedResolver, SyntaxTree.Parse(source))
        let errors = untrustedCompilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0158", error.Id)
    }

    shared {
        private func Compile(references ReferenceResolver) IReadOnlyList[Diagnostic] {
            using let compilation = Compilation(
                references,
                ownsReferences: true,
                SyntaxTree.Parse(Issue6365TargetingPackFixture.Source)
            )
            return compilation.GetDiagnostics().ToArray()
        }

        private func AssertNarrowingLost(diagnostics IReadOnlyList[Diagnostic]) {
            let errors = diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError).ToArray()
            let error = Assert.Single(errors)
            Assert.Equal("GS0158", error.Id)
            Assert.Equal(Issue6365TargetingPackFixture.DereferenceLine - 1, error.Location.StartLine)
        }
    }
}
