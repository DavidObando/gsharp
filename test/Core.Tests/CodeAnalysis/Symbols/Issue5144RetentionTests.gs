// <copyright file="Issue5144RetentionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import Xunit

/// ADR-0209 PR 2d (#5144): section 11 GC retention test and section 7c consumer-independent vs
/// consumer-dependent construction partition (`CompilationImportContext`).
open class Issue5144RetentionTests {
    @Fact
    func DroppingFirstCompilation_CollectsSourceStructAndConsumerDependentSymbols_WhileKeepingSetAndListOfIntAlive() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
        let listDef = coreLib.GetTypeSymbol(listHandle)

        // First compilation creates a source StructSymbol, List[MySourceType], MetadataArrayTypeSymbol(MySourceType)
        // produced by substituting List<T>.ToArray(), NullableTypeSymbol(MySourceType), and a shared List[int32].
        let (weakStruct, weakListOfSource, weakArrayOfSource, weakNullableOfSource, listOfIntHash) =
        RunFirstCompilation(resolver, listDef)

        // Second compilation over the SAME ReferenceImageSet sees the exact same shared List[int32] construction.
        let tree2 = SyntaxTree.Parse(SourceText.From("package P2\nstruct SecondType { var Y int32 }\n"))
        using let compilation2 = Compilation(resolver, ownsReferences: false, tree2)
        let context2 = compilation2.GetImportContext()!!
        let listOfInt2 = context2.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Equal(listOfIntHash, RuntimeHelpers.GetHashCode(listOfInt2))
        Assert.Same(set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)), listOfInt2)

        // Collect bounded times: all four first-compilation objects must die while set + List<int32> stay alive.
        CollectUntilDead(
            []WeakReference{weakStruct, weakListOfSource, weakArrayOfSource, weakNullableOfSource},
            maxAttempts: 20
        )

        Assert.False(weakStruct.IsAlive, "source StructSymbol from first compilation was retained")
        Assert.False(weakListOfSource.IsAlive, "List[MySourceType] construction was retained by ReferenceImageSet")
        Assert.False(
            weakArrayOfSource.IsAlive,
            "MetadataArrayTypeSymbol(MySourceType) from substituting T[] was retained by ReferenceImageSet"
        )
        Assert.False(weakNullableOfSource.IsAlive, "NullableTypeSymbol(MySourceType) was retained")

        // Keep the shared set and consumer-independent List<int32> alive past GC and verify identity.
        Assert.Same(listOfInt2, set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)))
        GC.KeepAlive(set)
        GC.KeepAlive(listOfInt2)
    }

    @Fact
    func Partition_InternsConsumerIndependentOnSet_AndConsumerDependentPerCompilation() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
        let listDef = coreLib.GetTypeSymbol(listHandle)

        let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct LocalItem { var Id int32 }\n"))
        using let compilationA = Compilation(resolver, ownsReferences: false, tree)
        using let compilationB = Compilation(resolver, ownsReferences: false, tree)
        let structA = compilationA.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "LocalItem")
        let ctxA = compilationA.GetImportContext()!!
        let ctxB = compilationB.GetImportContext()!!

        // Consumer-independent constructions and arrays are shared on the set across compilations.
        Assert.True(set.IsConsumerIndependent(TypeSymbol.Int32))
        Assert.True(set.IsConsumerIndependent(listDef))
        Assert.True(set.IsConsumerIndependent(listDef.TypeParameters[0]))
        Assert.Same(
            ctxA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
            ctxB.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        )
        Assert.Same(ctxA.GetArray(TypeSymbol.Int32), ctxB.GetArray(TypeSymbol.Int32))

        // Consumer-dependent symbols (source types, source type parameters) stay in CompilationImportContext.
        let sourceParam = TypeParameterSymbol("TSrc", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        Assert.False(set.IsConsumerIndependent(structA))
        Assert.False(set.IsConsumerIndependent(sourceParam))

        let listA1 = ctxA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
        let listA2 = ctxA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
        let listB = ctxB.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
        Assert.Same(listA1, listA2)
        Assert.NotSame(listA1, listB)

        let arrA1 = ctxA.GetArray(structA)
        let arrA2 = ctxA.GetArray(structA)
        let arrB = ctxB.GetArray(structA)
        Assert.Same(arrA1, arrA2)
        Assert.NotSame(arrA1, arrB)

        // Direct set interning rejects compilation-owned source symbols structurally (ADR-0209 section 7c).
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
            }
        )
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetArray(structA)
            }
        )
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceParam))
            }
        )
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetArray(sourceParam)
            }
        )
    }

    @Fact
    func SourceTypeParameterSymbol_IsRejectedBySet_AndCollectedAfterCompilationDisposal() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
        let listDef = coreLib.GetTypeSymbol(listHandle)

        let (weakBox, weakParam, weakListOfParam, weakArrayOfParam) = RunGenericSourceCompilation(resolver, listDef)

        CollectUntilDead([]WeakReference{weakBox, weakParam, weakListOfParam, weakArrayOfParam}, maxAttempts: 20)

        Assert.False(weakBox.IsAlive, "generic source StructSymbol was retained")
        Assert.False(weakParam.IsAlive, "source TypeParameterSymbol was retained")
        Assert.False(weakListOfParam.IsAlive, "List[T] over source TypeParameterSymbol was retained")
        Assert.False(weakArrayOfParam.IsAlive, "T[] over source TypeParameterSymbol was retained")
        GC.KeepAlive(set)
    }

    @Fact
    func DroppingReferenceImageSetWithoutDispose_CollectsSetAndAllWrapperConstructions() {
        let tracked = CreateSetAndAllWrappersWithoutDispose([]string{typeof(ReferenceResolver).Assembly.Location})
        Assert.NotEmpty(tracked)

        CollectUntilDead(tracked.ToArray(), maxAttempts: 20)

        for wr in tracked {
            Assert.False(
                wr.IsAlive,
                "ReferenceImageSet or set-owned wrapper symbol was retained after drop without Dispose()"
            )
        }
    }

    @Fact
    func UnrelatedResolverDispose_PreservesCanonicalIdentityForAllLiveWrappers() {
        let corePath = typeof(ReferenceResolver).Assembly.Location
        using let resolverA = HandleResolver([]string{corePath})
        using let resolverC = HandleResolver([]string{corePath})
        let setA = resolverA.ImageSet!!
        let setC = resolverC.ImageSet!!
        let coreLibA = setA.FindModule("System.Private.CoreLib")!!
        let coreLibC = setC.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLibA.TryGetDefinition("System.Text.StringBuilder", out var sbHandleA))
        Assert.True(coreLibA.TryGetDefinition("System.Collections.Generic.List`1", out var listHandleA))
        Assert.True(coreLibC.TryGetDefinition("System.Text.StringBuilder", out var sbHandleC))
        let sbA = coreLibA.GetTypeSymbol(sbHandleA)
        let listDefA = coreLibA.GetTypeSymbol(listHandleA)
        let sbC = coreLibC.GetTypeSymbol(sbHandleC)

        let treeA = SyntaxTree.Parse(SourceText.From("package PA\nstruct LocalRec { var V int32 }\n"))
        using let compilationA = Compilation(resolverA, ownsReferences: false, treeA)
        let localRec = compilationA.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "LocalRec")

        // 1. Set-owned wrappers (every kind) live on setA.
        let ptrA = PointerTypeSymbol.Get(sbA)
        let byRefA = ByRefTypeSymbol.Get(sbA)
        let rectA = RectangularArrayTypeSymbol.Get(sbA, 2)
        let fixedA = ArrayTypeSymbol.Get(sbA, 4)
        let sliceA = SliceTypeSymbol.Get(sbA)
        let seqA = SequenceTypeSymbol.Get(sbA)
        let asyncSeqA = AsyncSequenceTypeSymbol.Get(sbA)
        let chanA = ChannelTypeSymbol.Get(sbA, ChannelDirection.In)
        let nullableA = NullableTypeSymbol.Get(sbA)
        let platformA = PlatformTypeSymbol.Get(sbA)
        let mapA = MapTypeSymbol.Get(TypeSymbol.String, sbA)
        let tupleA = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sbA),
            ImmutableArray.Create[string?]("id", "sb")
        )
        let funcA = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sbA), TypeSymbol.Void)
        let fnPtrManagedA = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](sbA),
            TypeSymbol.Int32
        )
        let fnPtrCdeclA = FunctionPointerTypeSymbol.Get(
            CallingConvention.Cdecl,
            ImmutableArray.Create[TypeSymbol](sbA),
            TypeSymbol.Void
        )
        let fnPtrExtA = FunctionPointerTypeSymbol.GetUnmanagedExtended(
            ImmutableArray.Create[string]("Cdecl"),
            ImmutableArray[Type].Empty,
            ImmutableArray.Create[TypeSymbol](sbA),
            TypeSymbol.Void
        )
        let listOfNullableA = setA.GetConstructed(listDefA, ImmutableArray.Create[TypeSymbol](nullableA))
        let listOfSbA = setA.GetConstructed(listDefA, ImmutableArray.Create[TypeSymbol](sbA))

        // Every set-owned wrapper records setA as its owner and propagates non-permanent ownership to composites
        // so unreachable generated shapes can be reclaimed on cached host sets while definitions remain permanent.
        Assert.Same(setA, ptrA.OwnerImageSet)
        Assert.Same(setA, byRefA.OwnerImageSet)
        Assert.Same(setA, rectA.OwnerImageSet)
        Assert.Same(setA, fixedA.OwnerImageSet)
        Assert.Same(setA, sliceA.OwnerImageSet)
        Assert.Same(setA, seqA.OwnerImageSet)
        Assert.Same(setA, asyncSeqA.OwnerImageSet)
        Assert.Same(setA, chanA.OwnerImageSet)
        Assert.Same(setA, nullableA.OwnerImageSet)
        Assert.Same(setA, platformA.OwnerImageSet)
        Assert.Same(setA, mapA.OwnerImageSet)
        Assert.Same(setA, tupleA.OwnerImageSet)
        Assert.Same(setA, funcA.OwnerImageSet)
        Assert.Same(setA, fnPtrManagedA.OwnerImageSet)
        Assert.Same(setA, fnPtrCdeclA.OwnerImageSet)
        Assert.Same(setA, fnPtrExtA.OwnerImageSet)
        Assert.Same(setA, listOfNullableA.OwnerImageSet)
        Assert.False(listOfNullableA.IsPermanentForSet)
        Assert.True(listOfSbA.IsPermanentForSet)

        // 2. Built-in-only, source-owned, and cross-set wrappers remain canonical too.
        let builtInNullable = NullableTypeSymbol.Get(TypeSymbol.String)
        let sourceNullable = NullableTypeSymbol.Get(localRec)
        let crossSetMap = MapTypeSymbol.Get(sbA, sbC)
        Assert.Null(builtInNullable.OwnerImageSet)
        Assert.True(builtInNullable.IsBuiltInOnlyOwnership)
        Assert.Null(sourceNullable.OwnerImageSet)
        Assert.False(sourceNullable.IsBuiltInOnlyOwnership)
        Assert.Null(crossSetMap.OwnerImageSet)
        Assert.False(crossSetMap.IsBuiltInOnlyOwnership)

        // Dispose unrelated resolvers (WithReferences in handles mode, plus Default in both modes).
        {
            using let unrelatedWithRefs = HandleResolver([]string{corePath})
            using let unrelatedDefaultMlc = ReferenceResolver.Default()
            Assert.NotNull(unrelatedWithRefs.ImageSet)
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            using let unrelatedDefaultHandles = ReferenceResolver.Default()
            Assert.NotNull(unrelatedDefaultHandles.ImageSet)
        }

        // Canonical identity MUST survive unrelated resolver disposal across all wrapper categories.
        Assert.Same(ptrA, PointerTypeSymbol.Get(sbA))
        Assert.Same(byRefA, ByRefTypeSymbol.Get(sbA))
        Assert.Same(rectA, RectangularArrayTypeSymbol.Get(sbA, 2))
        Assert.Same(fixedA, ArrayTypeSymbol.Get(sbA, 4))
        Assert.Same(sliceA, SliceTypeSymbol.Get(sbA))
        Assert.Same(seqA, SequenceTypeSymbol.Get(sbA))
        Assert.Same(asyncSeqA, AsyncSequenceTypeSymbol.Get(sbA))
        Assert.Same(chanA, ChannelTypeSymbol.Get(sbA, ChannelDirection.In))
        Assert.Same(nullableA, NullableTypeSymbol.Get(sbA))
        Assert.Same(platformA, PlatformTypeSymbol.Get(sbA))
        Assert.Same(mapA, MapTypeSymbol.Get(TypeSymbol.String, sbA))
        Assert.Same(
            tupleA,
            TupleTypeSymbol.Get(
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sbA),
                ImmutableArray.Create[string?]("id", "sb")
            )
        )
        Assert.Same(
            funcA,
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sbA), TypeSymbol.Void)
        )
        Assert.Same(
            fnPtrManagedA,
            FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](sbA), TypeSymbol.Int32)
        )
        Assert.Same(
            fnPtrCdeclA,
            FunctionPointerTypeSymbol.Get(
                CallingConvention.Cdecl,
                ImmutableArray.Create[TypeSymbol](sbA),
                TypeSymbol.Void
            )
        )
        Assert.Same(
            fnPtrExtA,
            FunctionPointerTypeSymbol.GetUnmanagedExtended(
                ImmutableArray.Create[string]("Cdecl"),
                ImmutableArray[Type].Empty,
                ImmutableArray.Create[TypeSymbol](sbA),
                TypeSymbol.Void
            )
        )
        Assert.Same(listOfNullableA, setA.GetConstructed(listDefA, ImmutableArray.Create[TypeSymbol](nullableA)))
        Assert.Same(builtInNullable, NullableTypeSymbol.Get(TypeSymbol.String))
        Assert.Same(sourceNullable, NullableTypeSymbol.Get(localRec))
        Assert.Same(crossSetMap, MapTypeSymbol.Get(sbA, sbC))
    }

    @Fact
    func SetOwnedWrappers_SurviveStaticClearCache_RunLinearOnDeepDags_AndRejectForeignMissingTypes() {
        let corePath = typeof(ReferenceResolver).Assembly.Location
        using let resolverA = HandleResolver([]string{corePath})
        using let resolverB = HandleResolver([]string{corePath})
        let setA = resolverA.ImageSet!!
        let setB = resolverB.ImageSet!!
        let coreLibA = setA.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLibA.TryGetDefinition("System.Text.StringBuilder", out var sbHandle))
        let sbA = coreLibA.GetTypeSymbol(sbHandle)

        let ptrBefore = PointerTypeSymbol.Get(sbA)
        let byRefBefore = ByRefTypeSymbol.Get(sbA)
        let nullableBefore = NullableTypeSymbol.Get(sbA)
        let tupleBefore = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sbA))

        // Static fallback ClearCache() must NOT evict set-owned wrappers living on setA.
        PointerTypeSymbol.ClearCache()
        ByRefTypeSymbol.ClearCache()
        NullableTypeSymbol.ClearCache()
        TupleTypeSymbol.ClearCache()

        Assert.Same(ptrBefore, PointerTypeSymbol.Get(sbA))
        Assert.Same(byRefBefore, ByRefTypeSymbol.Get(sbA))
        Assert.Same(nullableBefore, NullableTypeSymbol.Get(sbA))
        Assert.Same(tupleBefore, TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sbA)))

        // Foreign MissingTypeSymbol belongs to setB and is not consumer-independent for setA.
        let missingFromB = setB.GetMissing(nil, "Foreign.MissingType")
        Assert.Same(setB, missingFromB.OwnerImageSet)
        Assert.False(setA.IsConsumerIndependent(missingFromB))
        Assert.True(setB.IsConsumerIndependent(missingFromB))

        // O(1) ownership classification stays strictly linear on a 30-level shared generic+wrapper DAG
        // (2^30 logical leaves) and a 4,000-level nested PointerTypeSymbol chain.
        Assert.True(coreLibA.TryGetDefinition("System.Collections.Generic.KeyValuePair`2", out var kvpHandle))
        let kvpDef = coreLibA.GetTypeSymbol(kvpHandle)
        // ADR-0238: set-owned symbols are classified without any ownership walk.
        let counters = CompilerEventRecorder.Measure(
            "retention-ownership-dag",
            () -> {
                var dag TypeSymbol = sbA
                for var i = 0; i < 30; i++ {
                    let wrapped = NullableTypeSymbol.Get(dag)
                    Assert.Same(setA, wrapped.OwnerImageSet)
                    let next = setA.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](wrapped, wrapped))
                    Assert.Same(setA, next.OwnerImageSet)
                    Assert.False(next.IsPermanentForSet)
                    Assert.True(setA.IsConsumerIndependent(next))
                    dag = next
                }
                var ptrChain TypeSymbol = sbA
                for var i = 0; i < 4000; i++ {
                    let next = PointerTypeSymbol.Get(ptrChain)
                    Assert.Same(setA, next.OwnerImageSet)
                    Assert.True(setA.IsConsumerIndependent(next))
                    ptrChain = next
                }
            }
        )
        Assert.False(counters.ContainsKey("types.ownership-visits"), "Set-owned symbols were walked for ownership.")
    }

    @Fact
    func CrossSetWrapper_CollectsBothImageSetsWhenDroppedWithoutDispose() {
        let tracked = CreateCrossSetMapAndDrop([]string{typeof(ReferenceResolver).Assembly.Location})
        Assert.NotEmpty(tracked)

        CollectUntilDead(tracked.ToArray(), maxAttempts: 20)

        for wr in tracked {
            Assert.False(wr.IsAlive, "Cross-set wrapper retained a dropped ReferenceImageSet")
        }
    }

    @Fact
    func VaryingLengthBuiltInArraysAndNestedWrappers_CollectWithoutExplicitClear_AndPruneDeadSlots() {
        // Keep one live built-in fixed array anchored to confirm canonical identity stays intact
        // while unreachable varying-length shapes and their nested unary wrappers are collected.
        let liveAnchor = ArrayTypeSymbol.Get(TypeSymbol.Int32, 77777)
        let tracked = CreateVaryingBuiltInArraysAndWrappers(baseLength: 20000, count: 128)
        Assert.NotEmpty(tracked)

        CollectUntilDead(tracked.ToArray(), maxAttempts: 20)

        for wr in tracked {
            Assert.False(
                wr.IsAlive,
                "Built-in fallback wrapper cache retained a dropped [N]int32 or nested unary wrapper without ClearCache()"
            )
        }
        Assert.Same(liveAnchor, ArrayTypeSymbol.Get(TypeSymbol.Int32, 77777))

        // Trigger dead-entry pruning in WeakTypeInternTable.IntValues across another wave of misses.
        let secondWave = CreateVaryingBuiltInArraysAndWrappers(baseLength: 30000, count: 128)
        Assert.NotEmpty(secondWave)
        CollectUntilDead(secondWave.ToArray(), maxAttempts: 20)
        for wr in secondWave {
            Assert.False(wr.IsAlive, "Second wave of [N]int32 fallback entries was retained")
        }
        // One more wave (> 128 writes) crosses the geometric prune threshold once secondWave entries are dead.
        let thirdWave = CreateVaryingBuiltInArraysAndWrappers(baseLength: 40000, count: 130)
        Assert.NotEmpty(thirdWave)
        let bucketCount = ArrayTypeSymbol.GetFallbackBucketCountForTest(TypeSymbol.Int32)
        Assert.True(
            bucketCount < 160,
            "Expected dead [N]int32 fallback dictionary entries to be pruned; observed $bucketCount entries after 386 distinct lengths."
        )
        GC.KeepAlive(liveAnchor)
    }

    @Fact
    func DefaultResolverDispose_ClearsMemberLookupNegativeProbesOnPermanentHostTypes() {
        let cacheField = typeof(MemberLookup).GetField(
            "methodsIncludingSelfAndInterfacesCache",
            BindingFlags.Static | BindingFlags.NonPublic
        )
        Assert.NotNull(cacheField)

        {
            using let resolver = ReferenceResolver.Default()
            for var i = 0; i < 64; i++ {
                let missing = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(
                    typeof(object),
                    "UnresolvedProbe_5228_$i"
                )
                Assert.Empty(missing)
            }
            let liveTable = cast[ConditionalWeakTable[Type, ConcurrentDictionary[string, IReadOnlyList[MethodInfo]]]](
                cacheField!!.GetValue(nil)!!
            )
            Assert.True(liveTable.TryGetValue(typeof(object), out var liveBucket))
            Assert.True(liveBucket.Count >= 64)
            GC.KeepAlive(resolver)
        }

        let afterTable = cast[ConditionalWeakTable[Type, ConcurrentDictionary[string, IReadOnlyList[MethodInfo]]]](
            cacheField!!.GetValue(nil)!!
        )
        Assert.False(
            afterTable.TryGetValue(typeof(object), out _),
            "Default resolver disposal must clear MemberLookup's reflection method cache so unresolved probes on typeof(object) do not accumulate."
        )
    }

    @Fact
    func CachedHostImageSet_VaryingLengthArraysAndNestedComposites_CollectWithoutExplicitClear() {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        var hostSet ReferenceImageSet
        var sb MetadataTypeSymbol
        var listDef MetadataTypeSymbol
        {
            using let prime = ReferenceResolver.Default()
            hostSet = prime.ImageSet!!
            let coreLib = hostSet.FindModule("System.Private.CoreLib")!!
            Assert.True(coreLib.TryGetDefinition("System.Text.StringBuilder", out var sbHandle))
            Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
            sb = coreLib.GetTypeSymbol(sbHandle)
            listDef = coreLib.GetTypeSymbol(listHandle)
        }

        // Keep one live anchor on the cached host set to verify canonical identity while dropped shapes collect.
        let liveAnchor = ArrayTypeSymbol.Get(sb, 77777)
        Assert.Same(hostSet, liveAnchor.OwnerImageSet)
        Assert.False(liveAnchor.IsPermanentForOwnerSet)

        let firstWave = CreateVaryingHostSetArraysAndComposites(hostSet, sb, listDef, baseLength: 21000, count: 128)
        Assert.NotEmpty(firstWave)
        CollectUntilDead(firstWave.ToArray(), maxAttempts: 20)
        for wr in firstWave {
            Assert.False(
                wr.IsAlive,
                "Cached host ReferenceImageSet retained a dropped [N]StringBuilder, nested wrapper, or List[[N]StringBuilder] composite."
            )
        }
        Assert.Same(liveAnchor, ArrayTypeSymbol.Get(sb, 77777))

        // Trigger amortized dead-entry pruning on hostSet.fixedArrays without calling any ClearCache().
        let secondWave = CreateVaryingHostSetArraysAndComposites(hostSet, sb, listDef, baseLength: 31000, count: 128)
        Assert.NotEmpty(secondWave)
        CollectUntilDead(secondWave.ToArray(), maxAttempts: 20)
        let thirdWave = CreateVaryingHostSetArraysAndComposites(hostSet, sb, listDef, baseLength: 41000, count: 130)
        Assert.NotEmpty(thirdWave)
        let bucketCount = hostSet.GetFixedArrayBucketCountForTest(sb)
        Assert.True(
            bucketCount < 160,
            "Expected dead [N]StringBuilder slots on cached host ReferenceImageSet to be pruned; observed $bucketCount entries after 386 distinct lengths."
        )
        GC.KeepAlive(hostSet)
        GC.KeepAlive(liveAnchor)
    }

    @Fact
    func BuiltInOnlyVaryingSignatures_ReclaimUnusedTrieBranches_WithoutExplicitClear() {
        // Live anchors use Int32 / Bool roots so canonical identity is verified simultaneously.
        let liveTuple = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
        let liveFunc = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Bool)
        let liveFnPtr = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.Bool
        )

        // Dropped varying signatures use UInt8 roots so every trie node on their branches has no live anchor.
        let (trackedSymbols, trackedNodes) = CreateVaryingBuiltInSignaturesAndNodes(count: 64)
        Assert.NotEmpty(trackedSymbols)
        Assert.NotEmpty(trackedNodes)

        CollectUntilDead(trackedSymbols.ToArray(), maxAttempts: 20)
        CollectUntilDead(trackedNodes.ToArray(), maxAttempts: 20)

        for wr in trackedSymbols {
            Assert.False(wr.IsAlive, "Built-in-only varying signature symbol was retained without ClearCache()")
        }
        for wr in trackedNodes {
            Assert.False(wr.IsAlive, "Unused WeakTypeInternTable trie Node under immortal built-in key was retained")
        }

        // Live anchors retain canonical identity across GC without any cache clear.
        Assert.Same(
            liveTuple,
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
        )
        Assert.Same(
            liveFunc,
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Bool)
        )
        Assert.Same(
            liveFnPtr,
            FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Bool)
        )
    }

    @Fact
    func InterningManyDistinctLiveFixedArrayLengths_ScalesLinearly() {
        // Use an isolated fallback-keyed element symbol so this test never races with parallel tests
        // while exercising the exact WeakTypeInternTable.GetOrAddInt fallback path for 8,192 live lengths.
        let element = TypeParameterSymbol(
            "LinearScaleAnchor5228",
            0,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )
        const count = 8192
        let live = List[ArrayTypeSymbol](count)
        for var i = 1; i <= count; i++ {
            live.Add(ArrayTypeSymbol.Get(element, i))
        }
        let pruneVisits = ArrayTypeSymbol.GetFallbackPruneVisitsForTest(element)
        // Geometric prune threshold scaling visits <= 2 * count entries total (vs 528,256 for fixed-64 scans).
        Assert.True(
            pruneVisits <= int64(count * 2),
            "Expected amortized linear O(N) pruning visits for $count live [N]T shapes, observed $pruneVisits."
        )
        Assert.Same(live[0], ArrayTypeSymbol.Get(element, 1))
        Assert.Same(live[count - 1], ArrayTypeSymbol.Get(element, count))
        GC.KeepAlive(live)
    }

    shared {
        @MethodImpl(MethodImplOptions.NoInlining)
        private func RunFirstCompilation(resolver ReferenceResolver, listDef MetadataTypeSymbol)(
            SourceStruct WeakReference,
            ListOfSource WeakReference,
            ArrayOfSource WeakReference,
            NullableOfSource WeakReference,
            ListOfIntHash int32
        ) {
            let tree1 = SyntaxTree.Parse(SourceText.From("package P1\nstruct MySourceType { var Value int32 }\n"))
            using let compilation1 = Compilation(resolver, ownsReferences: false, tree1)
            let sourceStruct = compilation1.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "MySourceType")
            let context1 = compilation1.GetImportContext()!!

            // 1. Consumer-independent construction stays on the shared ReferenceImageSet.
            let listOfInt = context1.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            Assert.Same(
                resolver.ImageSet!!.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
                listOfInt
            )
            let listOfIntHash = RuntimeHelpers.GetHashCode(listOfInt)

            // 2. Consumer-dependent List[MySourceType] construction lives only in CompilationImportContext.
            let listOfSource = context1.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceStruct))

            // 3. Substitute imported List<T>.ToArray() (`T[]`) over [MySourceType] -> MetadataArrayTypeSymbol(MySourceType).
            let toArray = listDef.Methods.First((m MetadataMethodSymbol) -> m.Name == "ToArray")
            let substituted = context1.SubstituteType(
                toArray.Signature.ReturnType,
                listDef,
                ImmutableArray.Create[TypeSymbol](sourceStruct)
            )
            let arrayOfSource = Assert.IsType[MetadataArrayTypeSymbol](substituted)
            Assert.Same(sourceStruct, arrayOfSource.ElementType)
            Assert.Same(arrayOfSource, context1.GetArray(sourceStruct))

            // 4. NullableTypeSymbol over the source struct.
            let nullableOfSource = NullableTypeSymbol.Get(sourceStruct)

            return (
                WeakReference(sourceStruct),
                WeakReference(listOfSource),
                WeakReference(arrayOfSource),
                WeakReference(nullableOfSource),
                listOfIntHash
            )
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func RunGenericSourceCompilation(resolver ReferenceResolver, listDef MetadataTypeSymbol)(
            SourceBox WeakReference,
            SourceParam WeakReference,
            ListOfParam WeakReference,
            ArrayOfParam WeakReference
        ) {
            let tree = SyntaxTree.Parse(SourceText.From("package PG\nstruct GenericBox[T] { var Value T }\n"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            let box = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "GenericBox")
            let sourceParam = Assert.Single(box.TypeParameters)
            let set = resolver.ImageSet!!
            Assert.False(set.IsConsumerIndependent(sourceParam))
            Assert.Throws[InvalidOperationException](
                () -> {
                    let _ = set.GetArray(sourceParam)
                }
            )
            Assert.Throws[InvalidOperationException](
                () -> {
                    let _ = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceParam))
                }
            )

            let context = compilation.GetImportContext()!!
            let listOfParam = context.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceParam))
            let arrayOfParam = context.GetArray(sourceParam)
            return (
                WeakReference(box),
                WeakReference(sourceParam),
                WeakReference(listOfParam),
                WeakReference(arrayOfParam)
            )
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateSetAndAllWrappersWithoutDispose(paths []string) List[WeakReference] {
            let resolver = HandleResolver(paths)
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            Assert.True(coreLib.TryGetDefinition("System.Text.StringBuilder", out var sbHandle))
            Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
            let sb = coreLib.GetTypeSymbol(sbHandle)
            let listDef = coreLib.GetTypeSymbol(listHandle)

            let ptr = PointerTypeSymbol.Get(sb)
            let byRef = ByRefTypeSymbol.Get(sb)
            let rect = RectangularArrayTypeSymbol.Get(sb, 2)
            let fixedArr = ArrayTypeSymbol.Get(sb, 4)
            let slice = SliceTypeSymbol.Get(sb)
            let seq = SequenceTypeSymbol.Get(sb)
            let asyncSeq = AsyncSequenceTypeSymbol.Get(sb)
            let channelSym = ChannelTypeSymbol.Get(sb, ChannelDirection.Out)
            let nullable = NullableTypeSymbol.Get(sb)
            let platform = PlatformTypeSymbol.Get(sb)
            let mapSym = MapTypeSymbol.Get(TypeSymbol.String, sb)
            let tupleSym = TupleTypeSymbol.Get(
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sb),
                ImmutableArray.Create[string?]("k", "v")
            )
            let fnSym = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sb), TypeSymbol.Void)
            let fpManaged = FunctionPointerTypeSymbol.GetManaged(
                ImmutableArray.Create[TypeSymbol](sb),
                TypeSymbol.Int32
            )
            let fpCdecl = FunctionPointerTypeSymbol.Get(
                CallingConvention.Cdecl,
                ImmutableArray.Create[TypeSymbol](sb),
                TypeSymbol.Void
            )
            let fpExt = FunctionPointerTypeSymbol.GetUnmanagedExtended(
                ImmutableArray.Create[string]("Cdecl"),
                ImmutableArray[Type].Empty,
                ImmutableArray.Create[TypeSymbol](sb),
                TypeSymbol.Void
            )
            let nestedPtr = PointerTypeSymbol.Get(nullable)
            let listOfNullable = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullable))
            let listOfPtr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](ptr))

            return List[WeakReference]{
                WeakReference(resolver),
                WeakReference(set),
                WeakReference(coreLib),
                WeakReference(sb),
                WeakReference(ptr),
                WeakReference(byRef),
                WeakReference(rect),
                WeakReference(fixedArr),
                WeakReference(slice),
                WeakReference(seq),
                WeakReference(asyncSeq),
                WeakReference(channelSym),
                WeakReference(nullable),
                WeakReference(platform),
                WeakReference(mapSym),
                WeakReference(tupleSym),
                WeakReference(fnSym),
                WeakReference(fpManaged),
                WeakReference(fpCdecl),
                WeakReference(fpExt),
                WeakReference(nestedPtr),
                WeakReference(listOfNullable),
                WeakReference(listOfPtr)
            }
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateCrossSetMapAndDrop(paths []string) List[WeakReference] {
            let resolver1 = HandleResolver(paths)
            let resolver2 = HandleResolver(paths)
            let set1 = resolver1.ImageSet!!
            let set2 = resolver2.ImageSet!!
            let coreLib1 = set1.FindModule("System.Private.CoreLib")!!
            let coreLib2 = set2.FindModule("System.Private.CoreLib")!!
            Assert.True(coreLib1.TryGetDefinition("System.Text.StringBuilder", out var h1))
            Assert.True(coreLib2.TryGetDefinition("System.Text.StringBuilder", out var h2))
            let sb1 = coreLib1.GetTypeSymbol(h1)
            let sb2 = coreLib2.GetTypeSymbol(h2)
            let crossMap = MapTypeSymbol.Get(sb1, sb2)
            Assert.Null(crossMap.OwnerImageSet)
            return List[WeakReference]{
                WeakReference(set1),
                WeakReference(set2),
                WeakReference(sb1),
                WeakReference(sb2),
                WeakReference(crossMap)
            }
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateVaryingBuiltInArraysAndWrappers(baseLength int32, count int32) List[WeakReference] {
            let tracked = List[WeakReference](count * 5)
            for var i = 0; i < count; i++ {
                let arr = ArrayTypeSymbol.Get(TypeSymbol.Int32, baseLength + i)
                let nullableArr = NullableTypeSymbol.Get(arr)
                let ptrArr = PointerTypeSymbol.Get(arr)
                let byRefArr = ByRefTypeSymbol.Get(arr)
                let sliceArr = SliceTypeSymbol.Get(arr)
                tracked.Add(WeakReference(arr))
                tracked.Add(WeakReference(nullableArr))
                tracked.Add(WeakReference(ptrArr))
                tracked.Add(WeakReference(byRefArr))
                tracked.Add(WeakReference(sliceArr))
            }
            return tracked
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateVaryingHostSetArraysAndComposites(
            hostSet ReferenceImageSet,
            sb MetadataTypeSymbol,
            listDef MetadataTypeSymbol,
            baseLength int32,
            count int32
        ) List[WeakReference] {
            let tracked = List[WeakReference](count * 6)
            using let resolver = ReferenceResolver.Default()
            Assert.Same(hostSet, resolver.ImageSet)
            for var i = 0; i < count; i++ {
                let arr = ArrayTypeSymbol.Get(sb, baseLength + i)
                Assert.Same(hostSet, arr.OwnerImageSet)
                let nullableArr = NullableTypeSymbol.Get(arr)
                let ptrArr = PointerTypeSymbol.Get(arr)
                let byRefArr = ByRefTypeSymbol.Get(arr)
                let sliceArr = SliceTypeSymbol.Get(arr)
                let listOfArr = hostSet.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](arr))
                Assert.Same(hostSet, nullableArr.OwnerImageSet)
                Assert.Same(hostSet, listOfArr.OwnerImageSet)
                Assert.False(listOfArr.IsPermanentForSet)
                tracked.Add(WeakReference(arr))
                tracked.Add(WeakReference(nullableArr))
                tracked.Add(WeakReference(ptrArr))
                tracked.Add(WeakReference(byRefArr))
                tracked.Add(WeakReference(sliceArr))
                tracked.Add(WeakReference(listOfArr))
            }
            return tracked
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateVaryingBuiltInSignaturesAndNodes(count int32)(
            Symbols List[WeakReference],
            Nodes List[WeakReference]
        ) {
            let alphabet = []TypeSymbol{
                TypeSymbol.Int32,
                TypeSymbol.String,
                TypeSymbol.Bool,
                TypeSymbol.Float64,
                TypeSymbol.Int64,
                TypeSymbol.Char
            }
            let symbols = List[WeakReference](count * 3)
            let nodes = List[WeakReference](count * 12)
            for var i = 0; i < count; i++ {
                let b1 = alphabet[i % alphabet.Length]
                let b2 = alphabet[(i / alphabet.Length) % alphabet.Length]
                let b3 = alphabet[(i / (alphabet.Length * alphabet.Length)) % alphabet.Length]
                let tupleElems = ImmutableArray.Create[TypeSymbol](TypeSymbol.UInt8, b1, b2, b3)
                let tupleSym = TupleTypeSymbol.Get(tupleElems)
                let fnParams = ImmutableArray.Create[TypeSymbol](b1, b2, b3)
                let fnSym = FunctionTypeSymbol.Get(fnParams, TypeSymbol.UInt8)
                let fpSym = FunctionPointerTypeSymbol.GetManaged(fnParams, TypeSymbol.UInt8)

                symbols.Add(WeakReference(tupleSym))
                symbols.Add(WeakReference(fnSym))
                symbols.Add(WeakReference(fpSym))
                nodes.AddRange(TupleTypeSymbol.GetFallbackBranchNodeWeakRefsForTest(tupleSym))
                nodes.AddRange(FunctionTypeSymbol.GetFallbackBranchNodeWeakRefsForTest(fnSym))
                nodes.AddRange(FunctionPointerTypeSymbol.GetFallbackBranchNodeWeakRefsForTest(fpSym))
            }
            return (symbols, nodes)
        }

        private func CollectUntilDead(references []WeakReference, maxAttempts int32) {
            for var attempt = 0; attempt < maxAttempts; attempt++ {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                if references.All((r WeakReference) -> !r.IsAlive) {
                    return
                }
            }
        }

        private func HandleResolver(paths []string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }
    }
}
