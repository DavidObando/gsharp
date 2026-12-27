// <copyright file="Issue5144HostImageSetCachingAndSymbolsConformanceTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Runtime
import System.Runtime.CompilerServices
import System.Runtime.Loader
import System.Text
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

/// ADR-0209 PR 6i (#5144): host `ReferenceImageSet` caching, disposal ownership (`ownsImageSet`),
/// `SymbolDisplay.gs` 0-`.ClrType` guard, and handle-backed `SymbolDisplay` / `ByteStringTypes` conformance tests.
open class Issue5144HostImageSetCachingAndSymbolsConformanceTests {
    @Fact
    func No_ClrType_References_In_SymbolDisplay_And_ByteStringTypes() {
        let guarded = []string{
            "src/Core/CodeAnalysis/Symbols/Display/SymbolDisplay.gs",
            "src/Core/CodeAnalysis/Symbols/ByteStringTypes.gs"
        }
        Assert.NotEmpty(guarded)
        let offenders = List[string]()
        for relative in guarded {
            let fullPath = Path.Combine(TestSource.Root, relative)
            Assert.True(File.Exists(fullPath), "Expected guarded file to exist: $relative")
            ScanFileForClrType(fullPath, offenders)
        }
        Assert.True(
            offenders.Count == 0,
            "ADR-0209 PR 6i regression: found ${offenders.Count} `.ClrType` code reference(s):\n" +
                string.Join("\n", offenders)
        )
    }

    @Fact
    func Default_ReusesCachedHostImageSet_SurvivesDisposal_AndIsThreadSafe() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)

        let def1 = ReferenceResolver.Default()
        let def2 = ReferenceResolver.Default()
        let set1 = def1.ImageSet!!
        let set2 = def2.ImageSet!!

        Assert.Same(set1, set2)

        // Disposing one Default() resolver clears its own reference without invalidating the shared host set.
        def1.Dispose()
        Assert.Null(def1.ImageSet)
        Assert.Same(set1, def2.ImageSet)
        Assert.True(def2.TryResolveTypeSymbol("System.Collections.Generic.List`1", out var listSym))
        Assert.IsType[MetadataTypeSymbol](listSym)

        def2.Dispose()

        using let def3 = ReferenceResolver.Default()
        Assert.Same(set1, def3.ImageSet)
        Assert.True(def3.TryResolveTypeSymbol("System.String", out var stringSym))
        Assert.IsType[MetadataTypeSymbol](stringSym)

        // Cold-start parallel Default() calls all publish and share one exact ReferenceImageSet instance.
        ReferenceResolver.ClearAllProcessCaches()
        const workerCount = 16
        let tasks = [workerCount]Task[(ReferenceResolver, ReferenceImageSet)]
        for var i = 0; i < workerCount; i++ {
            tasks[i] = Task.Run(
                () -> {
                    let r = ReferenceResolver.Default()
                    return (r, r.ImageSet!!)
                }
            )
        }
        let results = Task.WhenAll(tasks).GetAwaiter().GetResult()
        Assert.NotEmpty(results)
        let expected = results[0].Item2
        for entry in results {
            Assert.Same(expected, entry.Item2)
            entry.Item1.Dispose()
        }
        using let postDispose = ReferenceResolver.Default()
        Assert.Same(expected, postDispose.ImageSet)
        Assert.True(postDispose.TryResolveTypeSymbol("System.Object", out _))
    }

    @Fact
    func WithReferences_DisposingResolver_ReleasesUnsharedSetForGC_WhileEscapedSymbolKeepsReaderPinnedAcrossCompactingGC() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)

        // Part A: when no symbols escape, disposing an unshared WithReferences resolver allows GC to reclaim its set.
        let weakUnshared = CreateAndDisposeWithReferencesSet([]string{typeof(ReferenceResolver).Assembly.Location})
        CollectUntilDead(weakUnshared, maxAttempts: 20)
        Assert.False(weakUnshared.IsAlive, "Unshared WithReferences ReferenceImageSet was retained after disposal")

        // Part B (ADR-0209 §11): when a MetadataTypeSymbol escapes past resolver.Dispose(), the PEReader pin stays
        // alive across a compacting GC so deferred metadata reads (BaseType, Methods, Fields) succeed safely.
        using let fixture = CSharpFixture(
            "namespace N5144Escape { public class BaseAnchor { public int Value; } public class DerivedEscaped : BaseAnchor { public string Tag = \"\"; public int Compute(int x) => x + 1; } }",
            assemblyName: "EscapedLifetime5144"
        )
        let escaped = ResolveEscapedSymbolAndDisposeResolver(fixture.AssemblyPath)
        for var i = 0; i < 4; i++ {
            GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
            GC.WaitForPendingFinalizers()
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        }
        let baseType = Assert.IsType[MetadataTypeSymbol](escaped.BaseType)
        Assert.Equal("N5144Escape.BaseAnchor", baseType.FullName)
        Assert.Contains(escaped.Fields, (f MetadataFieldSymbol) -> f.Name == "Tag")
        Assert.Contains(escaped.Methods, (m MetadataMethodSymbol) -> m.Name == "Compute")

        // Part C: empty WithReferences falls back to Default() and shares the cached host set across disposal.
        var fallbackSet ReferenceImageSet? = nil
        {
            using let fallback = ReferenceResolver.WithReferences(Array.Empty[string]())
            fallbackSet = fallback.ImageSet!!
        }
        using let afterFallback = ReferenceResolver.Default()
        Assert.Same(fallbackSet, afterFallback.ImageSet)
        Assert.True(afterFallback.TryResolveTypeSymbol("System.Object", out _))
    }

    @Fact
    func Default_RepeatedConstructWithClearedWrappersAndDispose_ReclaimsDeadCompositesOnSharedHostSet() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)

        var sharedSet ReferenceImageSet
        var listDef MetadataTypeSymbol
        var modifierType MetadataTypeSymbol
        {
            using let prime = ReferenceResolver.Default()
            sharedSet = prime.ImageSet!!
            listDef = RequireCoreLibType(sharedSet, "System.Collections.Generic.List`1")
            modifierType = RequireCoreLibType(sharedSet, "System.Runtime.CompilerServices.IsVolatile")
        }

        // Permanent composite over built-in TypeSymbol.Int32 stays alive with the shared set across Dispose + GC.
        let listOfIntHash = CreatePermanentListOfIntHash(sharedSet, listDef)

        // ADR-0209 §11 / #5228: repeated Default() -> Dispose() cycles preserve canonical identity for
        // built-in wrappers (single object, zero churn).
        let canonicalNullable = NullableTypeSymbol.Get(TypeSymbol.String)
        let canonicalListOfNullable = sharedSet.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](canonicalNullable)
        )
        {
            using let cycleResolver = ReferenceResolver.Default()
            Assert.Same(sharedSet, cycleResolver.ImageSet)
        }
        Assert.Same(canonicalNullable, NullableTypeSymbol.Get(TypeSymbol.String))
        Assert.Same(
            canonicalListOfNullable,
            sharedSet.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](canonicalNullable))
        )

        // When NullableTypeSymbol.ClearCache() explicitly evicts the built-in fallback wrapper between
        // cycles, ephemeron tables on the shared ReferenceImageSet reclaim every dropped wrapper and composite.
        const iterations = 48
        let tracked = List[WeakReference]()
        for var i = 0; i < iterations; i++ {
            NullableTypeSymbol.ClearCache()
            RunSingleDefaultNullableCompositeCycle(sharedSet, listDef, modifierType, tracked)
        }
        NullableTypeSymbol.ClearCache()
        Assert.NotEmpty(tracked)

        CollectAllUntilDead(tracked, maxAttempts: 20)
        Assert.All(
            tracked,
            (wr WeakReference) -> Assert.False(
                wr.IsAlive,
                "Cached host ReferenceImageSet retained an evicted fallback wrapper or composite across ClearCache()."
            )
        )

        // Permanent List[int32] survived every Dispose() + GC cycle with identical identity on the shared set.
        using let after = ReferenceResolver.Default()
        Assert.Same(sharedSet, after.ImageSet)
        let listOfIntAfter = sharedSet.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Equal(listOfIntHash, RuntimeHelpers.GetHashCode(listOfIntAfter))
        GC.KeepAlive(sharedSet)
        GC.KeepAlive(listOfIntAfter)
    }

    @Fact
    func ReferenceImageSet_Interning_DeepArrayChainAndSharedGenericDag_RunsInLinearTime() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let kvpDef = RequireCoreLibType(set, "System.Collections.Generic.KeyValuePair`2")

        // 1. 30-level shared Pair[P, P] DAG (2^30 = 1B logical leaves): O(1) cached IsPermanentForSet
        // keeps construction strictly linear for both permanent and wrapper-bearing leaves.
        // ADR-0238: the permanence walk is counted; it stays bounded by the fixed leaves, not the depth.
        let counters = CompilerEventRecorder.Measure(
            "host-image-set-permanence",
            () -> {
                var permanentDag TypeSymbol = TypeSymbol.Int32
                var weakDag TypeSymbol = NullableTypeSymbol.Get(TypeSymbol.String)
                for var i = 0; i < 30; i++ {
                    let pNode = set.GetConstructed(
                        kvpDef,
                        ImmutableArray.Create[TypeSymbol](permanentDag, permanentDag)
                    )
                    Assert.True(pNode.IsPermanentForSet)
                    permanentDag = pNode

                    let wNode = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](weakDag, weakDag))
                    Assert.False(wNode.IsPermanentForSet)
                    weakDag = wNode
                }

                // 2. 4,000-level nested MetadataArrayTypeSymbol chain (permanent and wrapper-bearing):
                // O(1) cached IsPermanentForSet avoids quadratic O(N^2) descendant re-traversal.
                var permanentArr TypeSymbol = TypeSymbol.Int32
                var weakArr TypeSymbol = NullableTypeSymbol.Get(TypeSymbol.String)
                for var i = 0; i < 4000; i++ {
                    let pArr = set.GetArray(permanentArr)
                    Assert.True(pArr.IsPermanentForSet)
                    permanentArr = pArr

                    let wArr = set.GetArray(weakArr)
                    Assert.False(wArr.IsPermanentForSet)
                    weakArr = wArr
                }
            }
        )
        let permanenceVisits = if counters.TryGetValue("types.permanence-visits", out var visits) { visits } else { 0 }
        Assert.True(permanenceVisits <= 64, "Interning walked $permanenceVisits nodes for permanence.")
    }

    @Fact
    func WithRuntimeReferences_CachesIdenticalExtraPaths_InvalidatesOnOverwrite_AndDoesNotPinDisposedFixtures() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        let directory = Path.Combine(AppContext.BaseDirectory, "host-cache-5144", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let primaryPath = Path.Combine(directory, "RuntimeCachePrimary5144.dll")
            let otherPath = Path.Combine(directory, "RuntimeCacheOther5144.dll")
            using let fixtureV1 = CSharpFixture(
                "namespace N5144HostCache { public class Alpha { public int A; } }",
                assemblyName: "RuntimeCachePrimary5144"
            )
            using let fixtureV2 = CSharpFixture(
                "namespace N5144HostCache { public class Gamma { public string G = \"\"; } }",
                assemblyName: "RuntimeCachePrimary5144"
            )
            using let fixtureOther = CSharpFixture(
                "namespace N5144HostCache { public class Beta { public int B; } }",
                assemblyName: "RuntimeCacheOther5144"
            )
            File.Copy(fixtureV1.AssemblyPath, primaryPath)
            File.Copy(fixtureOther.AssemblyPath, otherPath)
            let originalTimestamp = File.GetLastWriteTimeUtc(primaryPath)

            // Repeated calls with the same unchanged runtime path reuse one shared ReferenceImageSet
            // and survive disposal of the first resolver.
            let rt1 = ReferenceResolver.WithRuntimeReferences([]string{primaryPath})
            let rt2 = ReferenceResolver.WithRuntimeReferences([]string{primaryPath})
            let set1 = rt1.ImageSet!!
            let set2 = rt2.ImageSet!!
            Assert.Same(set1, set2)

            rt1.Dispose()
            Assert.True(rt2.TryResolveTypeSymbol("N5144HostCache.Alpha", out _))

            // Different extra path never collides with the first set.
            using let rtOther = ReferenceResolver.WithRuntimeReferences([]string{otherPath})
            Assert.NotSame(set1, rtOther.ImageSet)
            Assert.True(rtOther.TryResolveTypeSymbol("N5144HostCache.Beta", out _))

            rt2.Dispose()

            // Overwriting the DLL on disk — even preserving the exact LastWriteTimeUtc — must invalidate
            // the cache and expose the updated type definitions.
            File.Copy(fixtureV2.AssemblyPath, primaryPath, overwrite: true)
            File.SetLastWriteTimeUtc(primaryPath, originalTimestamp)
            using let rtUpdated = ReferenceResolver.WithRuntimeReferences([]string{primaryPath})
            let updatedSet = rtUpdated.ImageSet!!
            Assert.NotSame(set1, updatedSet)
            Assert.True(rtUpdated.TryResolveTypeSymbol("N5144HostCache.Gamma", out _))
            Assert.False(rtUpdated.TryResolveTypeSymbol("N5144HostCache.Alpha", out _))

            // Transient runtime fixture sets use weak caching and are collected once all resolvers dispose.
            let transientPath = Path.Combine(directory, "RuntimeCacheTransient5144.dll")
            File.Copy(fixtureOther.AssemblyPath, transientPath)
            let weakTransient = CreateAndDisposeRuntimeFixtureSet(transientPath)
            CollectUntilDead(weakTransient, maxAttempts: 20)
            Assert.False(weakTransient.IsAlive, "Transient WithRuntimeReferences ReferenceImageSet was pinned by cache")
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func SymbolDisplay_ByteString_HandleBackedMetadataType_FormatsAsBytestring_AndRejectsSpoof() {
        using let authentic = CSharpFixture(
            "namespace Gsharp.Values { public readonly struct ByteString { public int Length => 0; } }",
            assemblyName: NativeSliceTypes.AssemblyName
        )
        using let spoof = CSharpFixture(
            "namespace Gsharp.Values { public readonly struct ByteString { public int Length => 0; } }",
            assemblyName: "SpoofValues5144"
        )
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let authenticResolver = ReferenceResolver.WithReferences([]string{authentic.AssemblyPath})
        using let spoofResolver = ReferenceResolver.WithReferences([]string{spoof.AssemblyPath})

        let authenticSet = authenticResolver.ImageSet!!
        let authenticMod = authenticSet.FindModule(NativeSliceTypes.AssemblyName)!!
        Assert.True(authenticMod.TryGetDefinition("Gsharp.Values.ByteString", out var authHandle))
        let authSym = authenticMod.GetTypeSymbol(authHandle)
        Assert.Null(authSym.ClrType)

        let modifier = MetadataCustomModifier(RequireCoreLibType(authenticSet, "System.Object"), isRequired: false)
        let modifiedAuth = MetadataModifiedTypeSymbol(
            authSym,
            ImmutableArray.Create[MetadataCustomModifier](modifier),
            ownerImageSet: authenticSet
        )
        let annotatedAuth = NullabilityAnnotatedTypeSymbol(authSym, ImmutableArray.Create[uint8](uint8(0)))

        Assert.True(ByteStringTypes.IsDefinition(authSym))
        Assert.True(ByteStringTypes.IsDefinition(modifiedAuth))
        Assert.True(ByteStringTypes.IsDefinition(annotatedAuth))
        Assert.Equal("bytestring", SymbolDisplay.ToTypeDisplayString(authSym))
        Assert.Equal("bytestring", SymbolDisplay.ToTypeDisplayString(modifiedAuth))
        Assert.Equal("bytestring", SymbolDisplay.ToTypeDisplayString(annotatedAuth))

        let spoofMod = spoofResolver.ImageSet!!.FindModule("SpoofValues5144")!!
        Assert.True(spoofMod.TryGetDefinition("Gsharp.Values.ByteString", out var spoofHandle))
        let spoofSym = spoofMod.GetTypeSymbol(spoofHandle)
        Assert.Null(spoofSym.ClrType)
        Assert.False(ByteStringTypes.IsDefinition(spoofSym))
        Assert.Equal("Gsharp.Values.ByteString", SymbolDisplay.ToTypeDisplayString(spoofSym))
    }

    @Fact
    func SymbolDisplay_HandleBackedNullabilityAnnotatedGeneric_PreservesPlatformAndInnerNullability_ParityWithLegacy() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!

        let listDef = RequireCoreLibType(set, "System.Collections.Generic.List`1")
        let dictDef = RequireCoreLibType(set, "System.Collections.Generic.Dictionary`2")

        let handleList = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let handleDict = set.GetConstructed(
            dictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.String)
        )
        Assert.Null(handleList.ClrType)
        Assert.Null(handleDict.ClrType)

        let legacyList = ImportedTypeSymbol.GetWithoutNullability(
            typeof(List[string]),
            NullabilityFreeReason.TypeStructure
        )
        let legacyDict = ImportedTypeSymbol.GetWithoutNullability(
            typeof(Dictionary[string, string]),
            NullabilityFreeReason.TypeStructure
        )

        let listPlatformFlags = ImmutableArray.Create[uint8](uint8(1), uint8(0))
        let handleAnnotatedList = NullabilityAnnotatedTypeSymbol(handleList, listPlatformFlags)
        let legacyAnnotatedList = NullabilityAnnotatedTypeSymbol(legacyList, listPlatformFlags)
        Assert.Equal("System.Collections.Generic.List[string!]", SymbolDisplay.ToTypeDisplayString(handleAnnotatedList))
        Assert.Equal(
            SymbolDisplay.ToTypeDisplayString(legacyAnnotatedList),
            SymbolDisplay.ToTypeDisplayString(handleAnnotatedList)
        )

        let dictMixedFlags = ImmutableArray.Create[uint8](uint8(1), uint8(2), uint8(0))
        let handleAnnotatedDict = NullabilityAnnotatedTypeSymbol(handleDict, dictMixedFlags)
        let legacyAnnotatedDict = NullabilityAnnotatedTypeSymbol(legacyDict, dictMixedFlags)
        Assert.Equal(
            "System.Collections.Generic.Dictionary[string, string!]",
            SymbolDisplay.ToTypeDisplayString(handleAnnotatedDict)
        )
        Assert.Equal(
            SymbolDisplay.ToTypeDisplayString(legacyAnnotatedDict),
            SymbolDisplay.ToTypeDisplayString(handleAnnotatedDict)
        )
        Assert.Equal(
            "System.Collections.Generic.Dictionary[string?, string!]",
            SymbolDisplay.FormatTypeWithInnerNullability(handleAnnotatedDict)
        )
        Assert.Equal(
            SymbolDisplay.FormatTypeWithInnerNullability(legacyAnnotatedDict),
            SymbolDisplay.FormatTypeWithInnerNullability(handleAnnotatedDict)
        )
    }

    @Fact
    func SymbolDisplay_HandleBackedNullabilityAnnotatedArray_PreservesAdr0132PositionalSpelling_ParityWithLegacy() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!

        let handleVec = set.GetArray(TypeSymbol.String)
        let handleNonVec = set.GetNonVectorArray(TypeSymbol.String)
        Assert.Null(handleVec.ClrType)
        Assert.Null(handleNonVec.ClrType)

        let legacyVec = ImportedTypeSymbol.GetWithoutNullability(typeof([]string), NullabilityFreeReason.TypeStructure)

        let nullableArrayFlags = ImmutableArray.Create[uint8](uint8(2), uint8(0))
        let handleNullableVec = NullableTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(handleVec, nullableArrayFlags))
        let legacyNullableVec = NullableTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(legacyVec, nullableArrayFlags))
        Assert.Equal("[]?string!", SymbolDisplay.ToTypeDisplayString(handleNullableVec))
        Assert.Equal(
            SymbolDisplay.ToTypeDisplayString(legacyNullableVec),
            SymbolDisplay.ToTypeDisplayString(handleNullableVec)
        )

        let platformArrayFlags = ImmutableArray.Create[uint8](uint8(0), uint8(0))
        let handlePlatformVec = PlatformTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(handleVec, platformArrayFlags))
        let legacyPlatformVec = PlatformTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(legacyVec, platformArrayFlags))
        Assert.Equal("[]!string!", SymbolDisplay.ToTypeDisplayString(handlePlatformVec))
        Assert.Equal(
            SymbolDisplay.ToTypeDisplayString(legacyPlatformVec),
            SymbolDisplay.ToTypeDisplayString(handlePlatformVec)
        )

        let handlePlatformNonVec = PlatformTypeSymbol.Get(
            NullabilityAnnotatedTypeSymbol(handleNonVec, platformArrayFlags)
        )
        Assert.Equal("[*]!string!", SymbolDisplay.ToTypeDisplayString(handlePlatformNonVec))

        let nonNullArrayOfPlatformFlags = ImmutableArray.Create[uint8](uint8(1), uint8(0))
        let handleNonNullVecOfPlatform = NullabilityAnnotatedTypeSymbol(handleVec, nonNullArrayOfPlatformFlags)
        let legacyNonNullVecOfPlatform = NullabilityAnnotatedTypeSymbol(legacyVec, nonNullArrayOfPlatformFlags)
        Assert.Equal("[]string!", SymbolDisplay.ToTypeDisplayString(handleNonNullVecOfPlatform))
        Assert.Equal(
            SymbolDisplay.ToTypeDisplayString(legacyNonNullVecOfPlatform),
            SymbolDisplay.ToTypeDisplayString(handleNonNullVecOfPlatform)
        )
    }

    @Fact
    func WithRuntimeReferences_UpdatedBytesAtTpaPath_DoNotReuseStaleCachedSet() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        let tpaPath = Path.GetFullPath(ReferenceResolver.HostTrustedPlatformAssemblyPaths().First())
        using let fixtureV1 = CSharpFixture(
            "namespace N5144TpaOverride { public class V1Type { public int A; } }",
            assemblyName: "TpaOverride5144"
        )
        using let fixtureV2 = CSharpFixture(
            "namespace N5144TpaOverride { public class V2Type { public string B = \"\"; } }",
            assemblyName: "TpaOverride5144"
        )
        let bytesV1 = File.ReadAllBytes(fixtureV1.AssemblyPath)
        let bytesV2 = File.ReadAllBytes(fixtureV2.AssemblyPath)

        let alc1 = AssemblyLoadContext(nil, true)
        let alc2 = AssemblyLoadContext(nil, true)
        try {
            let asmV1 = alc1.LoadFromStream(MemoryStream(bytesV1, writable: false))
            let asmV2 = alc2.LoadFromStream(MemoryStream(bytesV2, writable: false))
            Assert.True(ReferenceResolver.RegisterAssemblyImage(asmV1, bytesV1))
            ReferenceResolver.RegisterAssemblyOriginalPath(asmV1, tpaPath)
            Assert.True(ReferenceResolver.RegisterAssemblyImage(asmV2, bytesV2))
            ReferenceResolver.RegisterAssemblyOriginalPath(asmV2, tpaPath)

            // Keep r1 alive so its cached set remains reachable while r2 loads updated bytes at the same TPA path.
            using let r1 = ReferenceResolver.WithRuntimeReferences(
                Array.Empty[string](),
                ImmutableArray.Create[Assembly](typeof(object).Assembly, asmV1)
            )
            using let r2 = ReferenceResolver.WithRuntimeReferences(
                Array.Empty[string](),
                ImmutableArray.Create[Assembly](typeof(object).Assembly, asmV2)
            )
            Assert.NotNull(r1.ImageSet)
            Assert.NotNull(r2.ImageSet)
            Assert.NotSame(r1.ImageSet, r2.ImageSet)
            Assert.True(r1.TryResolveTypeSymbol("N5144TpaOverride.V1Type", out _))
            Assert.False(r1.TryResolveTypeSymbol("N5144TpaOverride.V2Type", out _))
            Assert.True(r2.TryResolveTypeSymbol("N5144TpaOverride.V2Type", out _))
            Assert.False(r2.TryResolveTypeSymbol("N5144TpaOverride.V1Type", out _))
        } finally {
            alc1.Unload()
            alc2.Unload()
        }
    }

    @Fact
    func WithRuntimeReferences_RepeatedEmptyHostSnapshot_DoesNotGrowPureHostOrderQueue() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        ReferenceResolver.ClearAllProcessCaches()
        Assert.Equal(0, ReferenceResolver.GetPureHostImageSetOrderCountForTest())

        for var i = 0; i < 64; i++ {
            using let resolver = ReferenceResolver.WithRuntimeReferences(nil, ImmutableArray[Assembly].Empty)
            Assert.Null(resolver.ImageSet)
        }

        Assert.Equal(0, ReferenceResolver.GetPureHostImageSetOrderCountForTest())
    }

    @Fact
    func WithRuntimeReferences_PureHostEqualLengthSameTimestampOverwrite_InvalidatesCachedSet() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        let directory = Path.Combine(AppContext.BaseDirectory, "host-eqlen-5144", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let dllPath = Path.Combine(directory, "EqLenNonTpa5144.dll")
            using let fixtureV1 = CSharpFixture(
                "namespace N5144EqLen { public class TypeAlpha { public int A; } }",
                assemblyName: "EqLenNonTpa5144"
            )
            using let fixtureV2 = CSharpFixture(
                "namespace N5144EqLen { public class TypeBravo { public int B; } }",
                assemblyName: "EqLenNonTpa5144"
            )
            let bytesV1 = File.ReadAllBytes(fixtureV1.AssemblyPath)
            let bytesV2 = File.ReadAllBytes(fixtureV2.AssemblyPath)
            Assert.Equal(bytesV1.Length, bytesV2.Length)

            File.WriteAllBytes(dllPath, bytesV1)
            let originalTimestamp = File.GetLastWriteTimeUtc(dllPath)

            // Non-collectible ALC loaded from stream avoids Windows file locks while still exercising
            // TryBuildPureHostImageSetKey's disk-backed non-TPA path (no AssemblyImages registration).
            let alc1 = AssemblyLoadContext(nil, false)
            let asm1 = alc1.LoadFromStream(MemoryStream(bytesV1, writable: false))
            ReferenceResolver.RegisterAssemblyOriginalPath(asm1, dllPath)
            using let r1 = ReferenceResolver.WithRuntimeReferences(
                nil,
                ImmutableArray.Create[Assembly](typeof(object).Assembly, asm1)
            )
            let set1 = r1.ImageSet!!
            Assert.True(r1.TryResolveTypeSymbol("N5144EqLen.TypeAlpha", out _))
            Assert.False(r1.TryResolveTypeSymbol("N5144EqLen.TypeBravo", out _))

            // Overwrite with equal-length bytes and identical LastWriteTimeUtc.
            File.WriteAllBytes(dllPath, bytesV2)
            File.SetLastWriteTimeUtc(dllPath, originalTimestamp)
            let updatedInfo = FileInfo(dllPath)
            Assert.Equal(int64(bytesV1.Length), updatedInfo.Length)
            Assert.Equal(originalTimestamp, updatedInfo.LastWriteTimeUtc)

            let alc2 = AssemblyLoadContext(nil, false)
            let asm2 = alc2.LoadFromStream(MemoryStream(bytesV2, writable: false))
            ReferenceResolver.RegisterAssemblyOriginalPath(asm2, dllPath)
            using let r2 = ReferenceResolver.WithRuntimeReferences(
                nil,
                ImmutableArray.Create[Assembly](typeof(object).Assembly, asm2)
            )
            let set2 = r2.ImageSet!!
            Assert.NotSame(set1, set2)
            Assert.True(r2.TryResolveTypeSymbol("N5144EqLen.TypeBravo", out _))
            Assert.False(r2.TryResolveTypeSymbol("N5144EqLen.TypeAlpha", out _))
        } finally {
            try {
                if Directory.Exists(directory) {
                    Directory.Delete(directory, recursive: true)
                }
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func PureHostCache_FileModifiedBetweenKeyAndBuild_NeverPublishesV2UnderV1Key() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        let directory = Path.Combine(AppContext.BaseDirectory, "host-toctou-5144", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let dllPath = Path.Combine(directory, "ToctouNonTpa5144.dll")
            using let fixtureV1 = CSharpFixture(
                "namespace N5144Toctou { public class TypeAlpha { public int A; } }",
                assemblyName: "ToctouNonTpa5144"
            )
            using let fixtureV2 = CSharpFixture(
                "namespace N5144Toctou { public class TypeBravo { public int B; } }",
                assemblyName: "ToctouNonTpa5144"
            )
            let bytesV1 = File.ReadAllBytes(fixtureV1.AssemblyPath)
            let bytesV2 = File.ReadAllBytes(fixtureV2.AssemblyPath)
            File.WriteAllBytes(dllPath, bytesV1)

            let alc = AssemblyLoadContext(nil, false)
            let asm = alc.LoadFromStream(MemoryStream(bytesV1, writable: false))
            ReferenceResolver.RegisterAssemblyOriginalPath(asm, dllPath)
            let snapshot = ImmutableArray.Create[Assembly](typeof(object).Assembly, asm)

            ReferenceResolver.ClearAllProcessCaches()
            // Overwrite dllPath with V2 after key hashing has captured V1 bytes, before the set is built.
            let builtSet = ReferenceResolver.GetOrBuildPureHostImageSetForTest(
                snapshot,
                beforeBuild: () -> File.WriteAllBytes(dllPath, bytesV2)
            )!!
            Assert.NotNull(builtSet.TryResolveName("N5144Toctou.TypeAlpha"))
            Assert.Null(builtSet.TryResolveName("N5144Toctou.TypeBravo"))

            // Restoring V1 on disk hits V1's cached set and MUST still resolve TypeAlpha (never V2's TypeBravo).
            File.WriteAllBytes(dllPath, bytesV1)
            using let restored = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
            Assert.Same(builtSet, restored.ImageSet)
            Assert.True(restored.TryResolveTypeSymbol("N5144Toctou.TypeAlpha", out _))
            Assert.False(restored.TryResolveTypeSymbol("N5144Toctou.TypeBravo", out _))
        } finally {
            try {
                if Directory.Exists(directory) {
                    Directory.Delete(directory, recursive: true)
                }
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    @Fact
    func SymbolDisplay_ImportedStaticMethod_WithHandleBackedConstructedReceiver_PreservesSymbolicDeclaringType() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144DisplayStatic {",
                    "    public class Box<T> { public static T Echo(T value) => value; }",
                    "    public class StructBox<T> where T : struct { public static T Echo(T value) => value; }",
                    "    public class PairBox<T, U> { public static T First(T left, U right) => left; }",
                    "}"
                }
            ),
            assemblyName: "DisplayStatic5144"
        )
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("DisplayStatic5144")!!
        Assert.True(module.TryGetDefinition("N5144DisplayStatic.Box`1", out var boxHandle))
        Assert.True(module.TryGetDefinition("N5144DisplayStatic.StructBox`1", out var structBoxHandle))
        let boxDef = module.GetTypeSymbol(boxHandle)
        let structBoxDef = module.GetTypeSymbol(structBoxHandle)

        let tree = SyntaxTree.Parse(SourceText.From("package P5144Display\nstruct LocalItem { var Id int32 }\n"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        let localItem = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "LocalItem")
        let importContext = compilation.GetImportContext()!!

        // Unconstrained Box[LocalItem] erases to System.Object in the reflected owner.
        let handleReceiver = importContext.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](localItem))
        Assert.Null(handleReceiver.ClrType)
        Assert.True(resolver.TryResolveType("N5144DisplayStatic.Box`1", out var openClrBox))
        let erasedClrBox = openClrBox.MakeGenericType(resolver.GetCoreType("System.Object"))
        let echoMethod = erasedClrBox.GetMethod("Echo")!!
        let importedClass = ImportedClassSymbol(erasedClrBox, nil)
        let importedFn = ImportedFunctionSymbol("Echo", importedClass, echoMethod, nil, localItem){
            SignatureReceiverType = handleReceiver
        }
        Assert.Equal(
            "func (N5144DisplayStatic.Box[LocalItem]) Echo(value LocalItem) LocalItem",
            SymbolDisplay.ToDisplayString(importedFn, SymbolDisplayFormat.Hover)
        )

        // Struct-constrained StructBox[LocalItem] erases to System.Int32 in the reflected owner.
        let structHandleReceiver = importContext.GetConstructed(
            structBoxDef,
            ImmutableArray.Create[TypeSymbol](localItem)
        )
        Assert.Null(structHandleReceiver.ClrType)
        Assert.True(resolver.TryResolveType("N5144DisplayStatic.StructBox`1", out var openClrStructBox))
        let erasedClrStructBox = openClrStructBox.MakeGenericType(resolver.GetCoreType("System.Int32"))
        let structEchoMethod = erasedClrStructBox.GetMethod("Echo")!!
        let importedStructClass = ImportedClassSymbol(erasedClrStructBox, nil)
        let importedStructFn = ImportedFunctionSymbol("Echo", importedStructClass, structEchoMethod, nil, localItem){
            SignatureReceiverType = structHandleReceiver
        }
        Assert.Equal(
            "func (N5144DisplayStatic.StructBox[LocalItem]) Echo(value LocalItem) LocalItem",
            SymbolDisplay.ToDisplayString(importedStructFn, SymbolDisplayFormat.Hover)
        )

        // A non-placeholder concrete owner (StructBox<int64>) must not be conflated with StructBox[LocalItem].
        let mismatchedClrStructBox = openClrStructBox.MakeGenericType(resolver.GetCoreType("System.Int64"))
        let mismatchedEchoMethod = mismatchedClrStructBox.GetMethod("Echo")!!
        let mismatchedClass = ImportedClassSymbol(mismatchedClrStructBox, nil)
        let mismatchedFn = ImportedFunctionSymbol("Echo", mismatchedClass, mismatchedEchoMethod, nil, localItem){
            SignatureReceiverType = structHandleReceiver
        }
        Assert.Equal(
            "func (N5144DisplayStatic.StructBox[int64]) Echo(value LocalItem) LocalItem",
            SymbolDisplay.ToDisplayString(mismatchedFn, SymbolDisplayFormat.Hover)
        )

        // Nested constructed arguments: Box[List[LocalItem]] projects to Box<List<object>>.
        let listDef = RequireCoreLibType(set, "System.Collections.Generic.List`1")
        let listOfLocal = importContext.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](localItem))
        let nestedListReceiver = importContext.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](listOfLocal))
        Assert.Null(nestedListReceiver.ClrType)
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var openClrList))
        let erasedClrList = openClrList.MakeGenericType(resolver.GetCoreType("System.Object"))
        let erasedNestedBox = openClrBox.MakeGenericType(erasedClrList)
        let nestedEchoMethod = erasedNestedBox.GetMethod("Echo")!!
        let nestedClass = ImportedClassSymbol(erasedNestedBox, nil)
        let nestedFn = ImportedFunctionSymbol("Echo", nestedClass, nestedEchoMethod, nil, listOfLocal){
            SignatureReceiverType = nestedListReceiver
        }
        Assert.Equal(
            "func (N5144DisplayStatic.Box[System.Collections.Generic.List[LocalItem]]) Echo(value System.Collections.Generic.List[LocalItem]) System.Collections.Generic.List[LocalItem]",
            SymbolDisplay.ToDisplayString(nestedFn, SymbolDisplayFormat.Hover)
        )

        // Nested struct-constrained argument: Box[StructBox[LocalItem]] projects to Box<StructBox<int32>>.
        let nestedStructReceiver = importContext.GetConstructed(
            boxDef,
            ImmutableArray.Create[TypeSymbol](structHandleReceiver)
        )
        let erasedNestedStructBox = openClrBox.MakeGenericType(erasedClrStructBox)
        let nestedStructEchoMethod = erasedNestedStructBox.GetMethod("Echo")!!
        let nestedStructClass = ImportedClassSymbol(erasedNestedStructBox, nil)
        let nestedStructFn = ImportedFunctionSymbol(
            "Echo",
            nestedStructClass,
            nestedStructEchoMethod,
            nil,
            structHandleReceiver
        ){SignatureReceiverType = nestedStructReceiver}
        Assert.Equal(
            "func (N5144DisplayStatic.Box[N5144DisplayStatic.StructBox[LocalItem]]) Echo(value N5144DisplayStatic.StructBox[LocalItem]) N5144DisplayStatic.StructBox[LocalItem]",
            SymbolDisplay.ToDisplayString(nestedStructFn, SymbolDisplayFormat.Hover)
        )

        // Nested negative check: PairBox[LocalItem, List[int64]] requires symbolic projection (via LocalItem),
        // exercising DeclaringSymbolMatchesStaticMethodOwner, which must reject List[int64] against List<object>.
        Assert.True(module.TryGetDefinition("N5144DisplayStatic.PairBox`2", out var pairBoxHandle))
        let pairBoxDef = module.GetTypeSymbol(pairBoxHandle)
        let listOfInt64 = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64))
        let pairReceiver = importContext.GetConstructed(
            pairBoxDef,
            ImmutableArray.Create[TypeSymbol](localItem, listOfInt64)
        )
        Assert.True(resolver.TryResolveType("N5144DisplayStatic.PairBox`2", out var openClrPairBox))
        let mismatchedClrPairBox = openClrPairBox.MakeGenericType(resolver.GetCoreType("System.Object"), erasedClrList)
        let pairFirstMethod = mismatchedClrPairBox.GetMethod("First")!!
        let mismatchedPairClass = ImportedClassSymbol(mismatchedClrPairBox, nil)
        let mismatchedPairFn = ImportedFunctionSymbol("First", mismatchedPairClass, pairFirstMethod, nil, localItem){
            SignatureReceiverType = pairReceiver
        }
        Assert.Equal(
            "func (N5144DisplayStatic.PairBox[object, System.Collections.Generic.List[object]]) First(left LocalItem, right System.Collections.Generic.List[object]) LocalItem",
            SymbolDisplay.ToDisplayString(mismatchedPairFn, SymbolDisplayFormat.Hover)
        )
    }

    @Fact
    func WithRuntimeReferences_HostReusedBesideTarget_CorruptedOrReplacedOnDisk_DoesNotPoisonProbeCacheAndResolvesLiveMetadata() {
        let directory = Path.Combine(AppContext.BaseDirectory, "host-probe-6543", Guid.NewGuid().ToString("N"))
        let besideDir = Directory.CreateDirectory(Path.Combine(directory, "beside")).FullName
        try {
            // Part 1 fixtures: Target6543 <- Middle6543 <- Outer6543 (2-hop) and Target6543 <- SingleFacade6543 (1-hop).
            using let targetFixture = CSharpFixture(
                "namespace N6543 { public static class CorruptTargetApi { public static int Tag() => 7; } }",
                assemblyName: "Target6543"
            )
            using let middleStubFixture = CSharpFixture(
                "namespace N6543 { public static class CorruptTargetApi { public static int Tag() => 7; } }",
                assemblyName: "Middle6543"
            )
            using let middleForwarderFixture = CSharpFixture(
                "using System.Runtime.CompilerServices; [assembly: TypeForwardedTo(typeof(N6543.CorruptTargetApi))]",
                []Microsoft
                    .CodeAnalysis
                    .MetadataReference{
                        Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(targetFixture.AssemblyPath)
                    },
                assemblyName: "Middle6543"
            )
            using let singleFacadeFixture = CSharpFixture(
                "using System.Runtime.CompilerServices; [assembly: TypeForwardedTo(typeof(N6543.CorruptTargetApi))]",
                []Microsoft
                    .CodeAnalysis
                    .MetadataReference{
                        Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(targetFixture.AssemblyPath)
                    },
                assemblyName: "SingleFacade6543"
            )
            using let outerFacadeFixture = CSharpFixture(
                "using System.Runtime.CompilerServices; [assembly: TypeForwardedTo(typeof(N6543.CorruptTargetApi))]",
                []Microsoft
                    .CodeAnalysis
                    .MetadataReference{
                        Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(middleStubFixture.AssemblyPath)
                    },
                assemblyName: "Outer6543"
            )

            // Part 2 fixtures: ReplaceTarget6543 V1 loaded in Default, then replaced on disk with valid PE V2.
            using let replaceV1Fixture = CSharpFixture(
                "namespace N6543 { public static class LiveV1Api { public static int Tag() => 1; } }",
                assemblyName: "ReplaceTarget6543"
            )
            using let replaceV2Fixture = CSharpFixture(
                "namespace N6543 { public static class ReplacedV2Api { public static int Tag() => 2; } }",
                assemblyName: "ReplaceTarget6543"
            )
            using let replaceFacadeFixture = CSharpFixture(
                "using System.Runtime.CompilerServices; [assembly: TypeForwardedTo(typeof(N6543.LiveV1Api))]",
                []Microsoft
                    .CodeAnalysis
                    .MetadataReference{
                        Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(replaceV1Fixture.AssemblyPath)
                    },
                assemblyName: "ReplaceFacade6543"
            )

            let targetPath = Path.Combine(besideDir, "Target6543.dll")
            let middlePath = Path.Combine(besideDir, "Middle6543.dll")
            let singleFacadePath = Path.Combine(besideDir, "SingleFacade6543.dll")
            let outerPath = Path.Combine(besideDir, "Outer6543.dll")
            let replaceTargetPath = Path.Combine(besideDir, "ReplaceTarget6543.dll")
            let replaceV2SourcePath = Path.Combine(directory, "ReplaceTarget6543.v2.dll")
            let replaceFacadePath = Path.Combine(besideDir, "ReplaceFacade6543.dll")

            File.Copy(targetFixture.AssemblyPath, targetPath)
            File.Copy(middleForwarderFixture.AssemblyPath, middlePath)
            File.Copy(singleFacadeFixture.AssemblyPath, singleFacadePath)
            File.Copy(outerFacadeFixture.AssemblyPath, outerPath)
            File.Copy(replaceV1Fixture.AssemblyPath, replaceTargetPath)
            File.Copy(replaceV2Fixture.AssemblyPath, replaceV2SourcePath)
            File.Copy(replaceFacadeFixture.AssemblyPath, replaceFacadePath)

            let program = `
using System;
using System.IO;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

static void ReplaceFile(string path, byte[] replacementBytes) {
    var staged = path + ".staged";
    File.WriteAllBytes(staged, replacementBytes);
    if (OperatingSystem.IsWindows()) {
        File.Move(path, path + ".live");
    }
    File.Move(staged, path, overwrite: true);
}

var snapshot = ReferenceResolver.CaptureHostAssemblies();
var loadedTarget = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
var loadedMiddle = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[1]);
var loadedReplace = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[4]);
if (loadedTarget == null || loadedMiddle == null || loadedReplace == null) return 2;

ReplaceFile(args[0], new byte[] { 0x00, 0x01, 0x02, 0x03 });
ReplaceFile(args[1], new byte[] { 0x00, 0x01, 0x02, 0x03 });
ReplaceFile(args[4], File.ReadAllBytes(args[5]));

using (var singleResolver = ReferenceResolver.WithRuntimeReferences(new[] { args[2] }, snapshot)) {
    if (!singleResolver.TryResolveType("N6543.CorruptTargetApi", out var clr) || clr == null) {
        Console.WriteLine("SINGLE_CLR_MISS");
        return 3;
    }
    if (!singleResolver.TryResolveTypeSymbol("N6543.CorruptTargetApi", out var sym) || sym == null) {
        Console.WriteLine("SINGLE_SYM_MISS");
        return 4;
    }
    Console.WriteLine("SINGLE_OK:" + clr.FullName + ":" + sym.GetType().Name);
}

using (var twoHopResolver = ReferenceResolver.WithRuntimeReferences(new[] { args[3] }, snapshot)) {
    if (!twoHopResolver.TryResolveType("N6543.CorruptTargetApi", out var clr) || clr == null) {
        Console.WriteLine("TWOHOP_CLR_MISS");
        return 5;
    }
    if (!twoHopResolver.TryResolveTypeSymbol("N6543.CorruptTargetApi", out var sym) || sym == null) {
        Console.WriteLine("TWOHOP_SYM_MISS");
        return 6;
    }
    Console.WriteLine("TWOHOP_OK:" + clr.FullName + ":" + sym.GetType().Name);
}

using (var replaceResolver = ReferenceResolver.WithRuntimeReferences(new[] { args[6] }, snapshot)) {
    if (!replaceResolver.TryResolveType("N6543.LiveV1Api", out var clr) || clr == null) {
        Console.WriteLine("REPLACE_CLR_MISS");
        return 7;
    }
    if (!replaceResolver.TryResolveTypeSymbol("N6543.LiveV1Api", out var v1Sym) || v1Sym == null) {
        Console.WriteLine("REPLACE_V1_SYM_MISS");
        return 8;
    }
    if (replaceResolver.TryResolveTypeSymbol("N6543.ReplacedV2Api", out _)) {
        Console.WriteLine("REPLACE_V2_LEAK");
        return 9;
    }
    Console.WriteLine("REPLACE_OK:" + clr.FullName + ":" + v1Sym.GetType().Name);
}
return 0;
`
            let runnerDll = Path.Combine(directory, "Issue6543ProbeRunner.dll")
            let references = CSharpFixture.HostReferences.Add(
                Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(typeof(ReferenceResolver).Assembly.Location)
            )
            let compilation = Microsoft
                .CodeAnalysis
                .CSharp
                .CSharpCompilation
                .Create(
                    "Issue6543ProbeRunner",
                    []Microsoft
                        .CodeAnalysis
                        .SyntaxTree{Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree.ParseText(program)},
                    references,
                    Microsoft
                        .CodeAnalysis
                        .CSharp
                        .CSharpCompilationOptions(Microsoft.CodeAnalysis.OutputKind.ConsoleApplication)
                )
            {
                using let stream = File.Create(runnerDll)
                let emitted = compilation.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }

            let testAssembly = typeof(Issue5144HostImageSetCachingAndSymbolsConformanceTests).Assembly.Location
            let depsFile = Path.ChangeExtension(testAssembly, ".deps.json")
            let runtimeConfig = Path.ChangeExtension(testAssembly, ".runtimeconfig.json")
            let dotnet = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"
            let psi = ProcessStartInfo(dotnet){
                WorkingDirectory = directory,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            }
            psi.Environment["GSHARP_METADATA_MODEL"] = "handles"
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add("--depsfile")
            psi.ArgumentList.Add(depsFile)
            psi.ArgumentList.Add("--runtimeconfig")
            psi.ArgumentList.Add(runtimeConfig)
            psi.ArgumentList.Add(runnerDll)
            psi.ArgumentList.Add(targetPath)
            psi.ArgumentList.Add(middlePath)
            psi.ArgumentList.Add(singleFacadePath)
            psi.ArgumentList.Add(outerPath)
            psi.ArgumentList.Add(replaceTargetPath)
            psi.ArgumentList.Add(replaceV2SourcePath)
            psi.ArgumentList.Add(replaceFacadePath)

            using let process = Process.Start(psi)!!
            let stdoutTask = process.StandardOutput.ReadToEndAsync()
            let stderrTask = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(30_000) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch {
                    /* The timed-out child may exit before cleanup can terminate it. */
                }
                Assert.Fail("Issue #6543 probe child timed out")
            }
            let output = stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult()
            Assert.True(process.ExitCode == 0, output)
            Assert.Contains("SINGLE_OK:N6543.CorruptTargetApi:MetadataTypeSymbol", output, StringComparison.Ordinal)
            Assert.Contains("TWOHOP_OK:N6543.CorruptTargetApi:MetadataTypeSymbol", output, StringComparison.Ordinal)
            Assert.Contains("REPLACE_OK:N6543.LiveV1Api:MetadataTypeSymbol", output, StringComparison.Ordinal)
        } finally {
            try {
                if Directory.Exists(directory) {
                    Directory.Delete(directory, recursive: true)
                }
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }
    }

    shared {
        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateAndDisposeRuntimeFixtureSet(path string) WeakReference {
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{path})
            let set = resolver.ImageSet!!
            return WeakReference(set)
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateAndDisposeWithReferencesSet(paths []string) WeakReference {
            using let resolver = ReferenceResolver.WithReferences(paths)
            let set = resolver.ImageSet!!
            Assert.NotEmpty(set.Modules)
            return WeakReference(set)
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func ResolveEscapedSymbolAndDisposeResolver(assemblyPath string) MetadataTypeSymbol {
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            let module = resolver.ImageSet!!.FindModule("EscapedLifetime5144")!!
            Assert.True(module.TryGetDefinition("N5144Escape.DerivedEscaped", out var handle))
            // Intentionally do NOT read BaseType, Fields, or Methods before resolver.Dispose().
            return module.GetTypeSymbol(handle)
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreatePermanentListOfIntHash(set ReferenceImageSet, listDef MetadataTypeSymbol) int32 {
            let listOfInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            return RuntimeHelpers.GetHashCode(listOfInt)
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func RunSingleDefaultNullableCompositeCycle(
            expectedSet ReferenceImageSet,
            listDef MetadataTypeSymbol,
            modifierType MetadataTypeSymbol,
            tracked List[WeakReference]
        ) {
            using let resolver = ReferenceResolver.Default()
            Assert.Same(expectedSet, resolver.ImageSet)
            let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
            let listOfNullable = expectedSet.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableString))
            let vecOfNullable = expectedSet.GetArray(nullableString)
            let nonVecOfNullable = expectedSet.GetNonVectorArray(nullableString)
            let modifiedOfNullable = expectedSet.GetModified(
                nullableString,
                ImmutableArray.Create[MetadataCustomModifier](MetadataCustomModifier(modifierType, false))
            )
            let fnPtrOfNullable = expectedSet.GetFunctionPointer(
                SignatureHeader(uint8(0)),
                1,
                nullableString,
                ImmutableArray.Create[TypeSymbol](nullableString)
            )
            tracked.Add(WeakReference(nullableString))
            tracked.Add(WeakReference(listOfNullable))
            tracked.Add(WeakReference(vecOfNullable))
            tracked.Add(WeakReference(nonVecOfNullable))
            tracked.Add(WeakReference(modifiedOfNullable))
            tracked.Add(WeakReference(fnPtrOfNullable))
        }

        private func CollectAllUntilDead(references List[WeakReference], maxAttempts int32) {
            for var attempt = 0; attempt < maxAttempts; attempt++ {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                if references.All((r WeakReference) -> !r.IsAlive) {
                    return
                }
            }
        }

        private func CollectUntilDead(reference WeakReference, maxAttempts int32) {
            for var attempt = 0; attempt < maxAttempts; attempt++ {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                if !reference.IsAlive {
                    return
                }
            }
        }

        private func RequireCoreLibType(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
            for mod_ in set.Modules {
                if mod_.IsCoreLibrary && mod_.TryGetDefinition(fullName, out var handle) {
                    return mod_.GetTypeSymbol(handle)
                }
            }
            throw InvalidOperationException("Core library type '$fullName' not found in ReferenceImageSet.")
        }

        private func ScanFileForClrType(filePath string, offenders List[string]) {
            let lines = File.ReadAllLines(filePath)
            let relative = Path.GetRelativePath(TestSource.Root, filePath)
            let rx = Regex("(\\.ClrType\\b|\\bClrType\\s*:)")
            for var i = 0; i < lines.Length; i++ {
                let stripped = StripLineCommentAndStrings(lines[i])
                if rx.IsMatch(stripped) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripLineCommentAndStrings(line string) string {
            let sb = StringBuilder(line.Length)
            var inString = false
            var escaped = false
            for var i = 0; i < line.Length; i++ {
                let ch = line[i]
                if inString {
                    if escaped {
                        escaped = false
                    } else if ch == '\\' {
                        escaped = true
                    } else if ch == '"' {
                        inString = false
                    }
                    continue
                }
                if ch == '/' && i + 1 < line.Length && line[i + 1] == '/' {
                    break
                }
                if ch == '"' {
                    inString = true
                    continue
                }
                sb.Append(ch)
            }
            return sb.ToString()
        }
    }
}
