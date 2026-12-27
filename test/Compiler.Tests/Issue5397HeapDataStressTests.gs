// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import Gsharp.Values
import System
import System.Diagnostics
import System.Reflection
import System.Runtime
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import Xunit

/// Issue #5397: deterministic, bounded stress tests for heap-backed G# value
/// abstractions (`managed[T]`, `readonly managed[T]`, `slice[T]`,
/// `readonly slice[T]`, and `bytestring`) across forced GC compactions,
/// concurrent multi-threaded access, reslicing, reallocation, and lifetime
/// boundaries.
class Issue5397HeapDataStressTests {
    @Fact
    func ManagedReferences_AcrossForcedGcCompactionAndConcurrentAccess_PreserveTargetsAndIdentity() {
        const SlotCount = 64
        const WorkerCount = 4
        const IterationsPerWorker = 200
        // ADR-0154 behavioral discrimination: a broken managed-reference selector that ignores the
        // element offset (aliasing slot 0 instead of slot `i`) must fail the stress harness.
        Assert.ThrowsAny[Exception](
            () -> VerifyManagedReferenceCompactionStress(
                8,
                2,
                10,
                (s Slice[int64], _ int32) -> s.AsReadOnly().GetReadOnlyManagedReference(0)
            )
        )
        VerifyManagedReferenceCompactionStress(
            SlotCount,
            WorkerCount,
            IterationsPerWorker,
            (s Slice[int64], i int32) -> s.AsReadOnly().GetReadOnlyManagedReference(i)
        )
    }

    private func VerifyManagedReferenceCompactionStress(
        slotCount int32,
        workerCount int32,
        iterationsPerWorker int32,
        selectReadOnly(Slice[int64], int32) -> readonly managed[int64]
    ) {
        let backing = [slotCount]int64
        let mutableRefs = [slotCount]managed[int64]?
        let readOnlyRefs = [slotCount]readonly managed[int64]?
        let initialKeys = [slotCount]ManagedLocationKey
        let sliceView = Slice[int64].FromArray(backing)
        for var i = 0; i < slotCount; i++ {
            backing[i] = EncodeTaggedSlotValue(i, 0)
            mutableRefs[i] = sliceView.GetManagedReference(i)
            readOnlyRefs[i] = selectReadOnly(sliceView, i)
            initialKeys[i] = mutableRefs[i]!!.GetLocation()
            Assert.True(mutableRefs[i]!!.SameLocation(readOnlyRefs[i]!!))
        }
        RunDedicatedWorkers(
            workerCount,
            (worker int32) -> {
                for var iter = 0; iter < iterationsPerWorker; iter++ {
                    // Allocate ephemeral heap garbage so forced compactions move surrounding objects.
                    let churn = [64]uint8
                    churn[0] = uint8(iter & 0xFF)
                    GC.KeepAlive(churn)
                    if worker < 2 {
                        for var slot = worker; slot < slotCount; slot += 2 {
                            let m = mutableRefs[slot]!!
                            let nextValue = EncodeTaggedSlotValue(slot, iter + 1)
                            Volatile.Write(ref m.Borrow(), nextValue)
                        }
                    } else {
                        for var slot = 0; slot < slotCount; slot++ {
                            let m = mutableRefs[slot]!!
                            let ro = readOnlyRefs[slot]!!
                            let observed = Volatile.Read(in Unsafe.AsRef(in ro.Borrow()))
                            Assert.True(
                                IsValidTaggedSlotValue(slot, iterationsPerWorker, observed),
                                "slot $slot observed torn or invalid value $observed"
                            )
                            Assert.Same(initialKeys[slot], m.GetLocation())
                            Assert.Equal(initialKeys[slot], ro.GetLocation())
                            Assert.True(m.SameLocation(ro))
                        }
                    }
                    if worker == 0 && (iter % 40) == 0 {
                        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
                    }
                }
            }
        )
        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
        for var i = 0; i < slotCount; i++ {
            let expected = EncodeTaggedSlotValue(i, iterationsPerWorker)
            Assert.Equal(expected, backing[i])
            Assert.Equal(expected, mutableRefs[i]!!.Borrow())
            Assert.Equal(expected, readOnlyRefs[i]!!.Borrow())
            Assert.Same(initialKeys[i], mutableRefs[i]!!.GetLocation())
        }
    }

    @Fact
    func SlicesAndReadOnlySlices_AcrossCompactionReslicingAndReallocation_IsolateViewsAndPreserveElements() {
        const ElementCount = 48
        const SharedWindowLength = 24
        const PublishedVersions = 6
        let initialNodes = [ElementCount]StressNode
        for var i = 0; i < ElementCount; i++ {
            initialNodes[i] = StressNode(i, "node-$i-v0")
        }
        let publishedPool = [SharedWindowLength, PublishedVersions]StressNode
        for var idx = 0; idx < SharedWindowLength; idx++ {
            let id = 12 + idx
            publishedPool[idx, 0] = initialNodes[id]
            for var v = 1; v < PublishedVersions; v++ {
                publishedPool[idx, v] = StressNode(id, "node-$id-v$v")
            }
        }
        let baseSlice = Slice[StressNode].FromArray(initialNodes)
        let window = baseSlice.Subslice(8, 40, 40)
        let readOnlyWindow = window.AsReadOnly().Subslice(4, 28)
        let pinnedRef = window.GetManagedReference(4)
        let readOnlyRef = readOnlyWindow.GetReadOnlyManagedReference(0)
        Assert.True(pinnedRef.SameLocation(readOnlyRef))
        // Capacity-limited append must allocate a new backing array while leaving
        // `window`, `readOnlyWindow`, `pinnedRef`, and `readOnlyRef` attached to `initialNodes`.
        var reallocated = window.Subslice(0, 16, 16).Append(StressNode(999, "appended"))
        reallocated[0] = StressNode(-1, "reallocated-head")
        Assert.Equal("node-8-v0", window[0].Label)
        RunDedicatedWorkers(
            4,
            (worker int32) -> {
                for var step = 0; step < 150; step++ {
                    let temp = [128]int32
                    temp[0] = step
                    GC.KeepAlive(temp)
                    if worker < 2 {
                        for var idx = worker; idx < SharedWindowLength; idx += 2 {
                            let version = (step + 1) % PublishedVersions
                            let candidate = publishedPool[idx, version]
                            let slotRef = window.GetManagedReference(4 + idx)
                            Volatile.Write(ref slotRef.Borrow(), candidate)
                        }
                    } else {
                        for var idx = 0; idx < SharedWindowLength; idx++ {
                            let sub = readOnlyWindow.Subslice(idx, idx + 1)
                            let node = Volatile.Read(in Unsafe.AsRef(in sub.GetReadOnlyManagedReference(0).Borrow()))
                            Assert.NotNull(node)
                            Assert.Equal(12 + idx, node.Id)
                            Assert.True(
                                IsPublishedNode(publishedPool, idx, PublishedVersions, node),
                                "observed unpublished or corrupted StressNode at index $idx"
                            )
                        }
                    }
                    if worker == 0 && (step % 30) == 0 {
                        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
                    }
                }
            }
        )
        let replacement = StressNode(777, "replaced-after-gc")
        pinnedRef.Borrow() = replacement
        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
        Assert.Same(replacement, readOnlyRef.Borrow())
        Assert.Same(replacement, readOnlyWindow[0])
        Assert.Same(replacement, initialNodes[12])
        Assert.Equal("node-12-v0", reallocated[4].Label)
        Assert.Equal("appended", reallocated[16].Label)
    }

    @Fact
    func LifetimeBoundaries_UnreferencedSliceOwnersCollectWhileSubsliceRetainsOwner() {
        // ADR-0154 behavioral discrimination: losing the retained backing owner must fail the
        // lifetime-boundary assertion after GC compaction.
        Assert.ThrowsAny[Exception](() -> VerifyLifetimeBoundaries(retainOwner: false))
        VerifyLifetimeBoundaries(retainOwner: true)
    }

    private func VerifyLifetimeBoundaries(retainOwner bool) {
        let (
            retainedSubslice,
            retainedRef,
            sliceAliveOwner,
            refAliveOwner,
            deadSliceOwner,
            deadRefOwner
        ) = CreateLifetimeBoundaryProbes(retainOwner)
        for var round = 0; round < 4; round++ {
            let pressure = [1024]uint8
            pressure[0] = uint8(round)
            GC.KeepAlive(pressure)
            GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
            GC.WaitForPendingFinalizers()
        }
        Assert.True(sliceAliveOwner.IsAlive)
        Assert.True(refAliveOwner.IsAlive)
        Assert.False(deadSliceOwner.IsAlive)
        Assert.False(deadRefOwner.IsAlive)
        Assert.Equal(42, retainedSubslice[0])
        Assert.Equal(84, retainedRef.Borrow())
        GC.KeepAlive(retainedSubslice)
        GC.KeepAlive(retainedRef)
    }

    @Fact
    func ByteStrings_AcrossCompactionSlicingConcatAndConcurrentDecoding_RemainImmutable() {
        let rawBytes = []uint8{0xFF, 0x41, 0x42, 0x43, 0xC3, 0xA9, 0xF0, 0x9F, 0x98, 0x80, 0x31, 0x32, 0x33, 0xFE}
        let sourceSlice = Slice[uint8].FromArray(rawBytes)
        let trimmed = ByteString.CopyFrom(sourceSlice.Subslice(1, 13).AsReadOnly())
        // Mutating the source array/slice after construction must not affect the ByteString.
        for var i = 0; i < rawBytes.Length; i++ {
            rawBytes[i] = 0
        }
        let prefix = trimmed.Subslice(0, 5).Detach()
        let suffix = trimmed.Subslice(5, trimmed.Length).Detach()
        let rebuilt = prefix.Concat(suffix)
        let expectedCodePoints = []int32{0x41, 0x42, 0x43, 0xE9, 0x1F600, 0x31, 0x32, 0x33}
        let expectedHash = trimmed.GetHashCode()
        Parallel.For(
            0,
            4,
            (worker int32) -> {
                for var iter = 0; iter < 150; iter++ {
                    let scratch = ByteString.FromCodePoints(
                        ReadOnlySlice[int32].FromArray([]int32{65 + (worker % 26), 48 + (iter % 10)}),
                        CodePointEncoding.Strict
                    )
                    Assert.Equal(2, scratch.Length)
                    Assert.Equal(trimmed, rebuilt)
                    Assert.Equal(expectedHash, rebuilt.GetHashCode())
                    let decoded = rebuilt.DecodeCodePoints(Utf8Decoding.Strict)
                    Assert.Equal(expectedCodePoints, decoded.ToArray())
                    if worker == 0 && (iter % 35) == 0 {
                        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
                    }
                }
            }
        )
        GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
        Assert.Equal(expectedCodePoints, rebuilt.DecodeCodePoints(Utf8Decoding.Strict).ToArray())
    }

    @Fact
    func CompiledGSharpHeapAbstractions_UnderCompactionAndConcurrency_VerifyAndRunCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package HeapStress
import System
import System.Threading
import System.Threading.Tasks
import Gsharp.Values

class BoxedItem {
    prop Id int32
    prop Tag string
    init(id int32, tag string) {
        Id = id
        Tag = tag
    }
}

func Main() {
    var items = slice[BoxedItem]{
        BoxedItem(10, "a"),
        BoxedItem(20, "b"),
        BoxedItem(30, "c"),
        BoxedItem(40, "d")
    }
    let window = items.Subslice(1, 3, 3)
    let roWindow readonly slice[BoxedItem] = window
    let m managed[BoxedItem] = managed(window[0])
    let ro readonly managed[BoxedItem] = readonly managed(window[0])
    var detached = window.Append(BoxedItem(50, "e"))
    detached[0] = BoxedItem(99, "detached")

    var counters = []int32{1, 2, 3, 4, 5, 6, 7, 8}
    let counterSlice = Slice[int32].FromArray(counters)[2..6]
    let counterRef managed[int32] = managed(counterSlice[1])
    let counterReadOnly readonly managed[int32] = readonly managed(counterSlice[1])

    let text bytestring = b"prefix:hello-gsharp-heap:suffix"[7..24]
    let candidateA = items[1]
    let candidateB = BoxedItem(77, "updated")
    using let barrier = Barrier(4)
    var threads = [4]Thread
    var failures = [4]Exception?
    for var workerIndex = 0; workerIndex < 4; workerIndex++ {
        let w = workerIndex
        threads[w] = Thread(ThreadStart(() -> {
            try {
                if !barrier.SignalAndWait(TimeSpan.FromSeconds(30)) {
                    throw TimeoutException("barrier timed out")
                }
                for var i = 0; i < 120; i++ {
                    let sub = text[6..12]
                    if sub != b"gsharp" {
                        throw InvalidOperationException("bytestring slice mismatch")
                    }
                    if w == 0 {
                        *m = if (i % 2) == 0 { candidateB } else { candidateA }
                        *counterRef = if (i % 2) == 0 { 444 } else { 222 }
                        if (i % 25) == 0 {
                            GC.Collect(2, GCCollectionMode.Forced, true, true)
                        }
                    } else {
                        let currentItem = *ro
                        if !object.ReferenceEquals(currentItem, candidateA) && !object.ReferenceEquals(currentItem, candidateB) {
                            throw InvalidOperationException("unexpected item identity")
                        }
                        if (currentItem.Id != 20 || currentItem.Tag != "b") &&
                            (currentItem.Id != 77 || currentItem.Tag != "updated") {
                            throw InvalidOperationException("unexpected item state")
                        }
                        let currentCounter = *counterReadOnly
                        if currentCounter != 4 && currentCounter != 222 && currentCounter != 444 {
                            throw InvalidOperationException("unexpected counter value")
                        }
                    }
                }
            } catch (ex Exception) {
                failures[w] = ex
            }
        })){IsBackground = true}
        threads[w].Start()
    }
    for var workerIndex = 0; workerIndex < 4; workerIndex++ {
        if !threads[workerIndex].Join(TimeSpan.FromSeconds(30)) {
            throw TimeoutException("worker join timed out")
        }
    }
    for var workerIndex = 0; workerIndex < 4; workerIndex++ {
        if failures[workerIndex] is {} ex {
            throw ex
        }
    }

    *m = candidateB
    *counterRef = 444
    GC.Collect(2, GCCollectionMode.Forced, true, true)

    Console.WriteLine((*ro).Id)
    Console.WriteLine(items[1].Tag)
    Console.WriteLine(detached[0].Tag)
    Console.WriteLine(detached[2].Id)
    Console.WriteLine(*counterReadOnly)
    Console.WriteLine(counters[3])
    Console.WriteLine(text == b"hello-gsharp-heap")
}
`, "heap-stress", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("77\nupdated\ndetached\n50\n444\n444\nTrue\n", fixture.Run(assembly))
    }

    @Fact
    func SlicesAndReadOnlySlices_UnsynchronizedSharedSlotTearingAndLohCompaction_RemainMemorySafe() {
        const SmallLen = 2
        const LargeTotal = 512
        const LargeOffset = 256
        const LargeLen = 256
        const Iterations = 2500
        let smallInts = [SmallLen]int64
        for var i = 0; i < SmallLen; i++ {
            smallInts[i] = EncodeTearingIntTag(1, i)
        }
        let largeInts = [LargeTotal]int64
        for var i = 0; i < LargeTotal; i++ {
            largeInts[i] = EncodeTearingIntTag(2, i)
        }
        let appendSmallInts = [SmallLen]int64
        for var i = 0; i < SmallLen; i++ {
            appendSmallInts[i] = EncodeTearingIntTag(1, i)
        }
        let appendLargeInts = [LargeTotal]int64
        for var i = 0; i < LargeTotal; i++ {
            appendLargeInts[i] = EncodeTearingIntTag(2, i)
        }
        let smallNodes = [SmallLen]StressNode
        for var i = 0; i < SmallLen; i++ {
            smallNodes[i] = StressNode(1000 + i, "small-$i")
        }
        let largeNodes = [LargeTotal]StressNode
        for var i = 0; i < LargeTotal; i++ {
            largeNodes[i] = StressNode(2000 + i, "large-$i")
        }
        let appendTag = EncodeTearingIntTag(3, 0)
        let smallIntSlice = Slice[int64].FromArray(smallInts)
        let largeIntSlice = Slice[int64].FromArray(largeInts).Subslice(LargeOffset, LargeTotal, LargeTotal)
        let appendSmallSlice = Slice[int64].FromArray(appendSmallInts)
        let appendLargeSlice = Slice[int64].FromArray(appendLargeInts).Subslice(LargeOffset, LargeTotal, LargeTotal)
        let smallNodeSlice = Slice[StressNode].FromArray(smallNodes)
        let largeNodeSlice = Slice[StressNode].FromArray(largeNodes).Subslice(LargeOffset, LargeTotal, LargeTotal)
        // ADR-0154 behavioral discrimination: the slice tearing harness must reject a corrupted
        // value-type element and an unpublished reference-type node.
        Assert.ThrowsAny[Exception](
            () -> ExercisePotentiallyTornIntSlice(
                Slice[int64].FromArray([]int64{0x123456789ABCDEF0L}),
                Slice[int64].FromArray([4]int64),
                appendTag,
                allowAppended: true
            )
        )
        Assert.ThrowsAny[Exception](
            () -> ExercisePotentiallyTornNodeSlice(
                Slice[StressNode].FromArray([]StressNode{StressNode(9999, "corrupt")}),
                Slice[StressNode].FromArray([4]StressNode),
                smallNodes,
                largeNodes
            )
        )
        let box = TearingSlotBox(
            smallIntSlice,
            smallIntSlice.AsReadOnly(),
            appendSmallSlice,
            smallNodeSlice,
            smallNodeSlice.AsReadOnly()
        )
        let intCopyTargets = []Slice[int64]{
            Slice[int64].FromArray([LargeLen]int64),
            Slice[int64].FromArray([LargeLen]int64)
        }
        let nodeCopyTargets = []Slice[StressNode]{
            Slice[StressNode].FromArray([LargeLen]StressNode),
            Slice[StressNode].FromArray([LargeLen]StressNode)
        }
        RunOverlappingPublishReadStress(
            writerCount: 2,
            readerCount: 2,
            minWriterIterations: Iterations,
            readerIterations: Iterations,
            (worker int32, iter int32) -> {
                let useLarge = ((iter + worker) & 1) == 0
                if useLarge {
                    box.IntSlice = largeIntSlice
                    box.IntSliceArray[0] = largeIntSlice
                    box.ReadOnlyIntSlice = largeIntSlice.AsReadOnly()
                    box.AppendIntSlice = appendLargeSlice
                    box.NodeSlice = largeNodeSlice
                    box.NodeSliceArray[0] = largeNodeSlice
                    box.ReadOnlyNodeSlice = largeNodeSlice.AsReadOnly()
                } else {
                    box.IntSlice = smallIntSlice
                    box.IntSliceArray[0] = smallIntSlice
                    box.ReadOnlyIntSlice = smallIntSlice.AsReadOnly()
                    box.AppendIntSlice = appendSmallSlice
                    box.NodeSlice = smallNodeSlice
                    box.NodeSliceArray[0] = smallNodeSlice
                    box.ReadOnlyNodeSlice = smallNodeSlice.AsReadOnly()
                }
            },
            (readerIndex int32) -> {
                let intCopyTarget = intCopyTargets[readerIndex]
                let nodeCopyTarget = nodeCopyTargets[readerIndex]
                ExercisePotentiallyTornIntSlice(box.IntSlice, intCopyTarget, appendTag, allowAppended: false)
                ExercisePotentiallyTornIntSlice(box.IntSliceArray[0], intCopyTarget, appendTag, allowAppended: false)
                ExercisePotentiallyTornReadOnlyIntSlice(box.ReadOnlyIntSlice, intCopyTarget)
                ExercisePotentiallyTornIntAppend(box.AppendIntSlice, appendTag)
                ExercisePotentiallyTornNodeSlice(box.NodeSlice, nodeCopyTarget, smallNodes, largeNodes)
                ExercisePotentiallyTornNodeSlice(box.NodeSliceArray[0], nodeCopyTarget, smallNodes, largeNodes)
                ExercisePotentiallyTornReadOnlyNodeSlice(box.ReadOnlyNodeSlice, nodeCopyTarget, smallNodes, largeNodes)
            }
        )
        // Primary backing arrays must remain untouched (zero out-of-bounds or stray writes).
        for var i = 0; i < SmallLen; i++ {
            Assert.Equal(EncodeTearingIntTag(1, i), smallInts[i])
            Assert.Equal(1000 + i, smallNodes[i].Id)
            Assert.Equal("small-$i", smallNodes[i].Label)
        }
        for var i = 0; i < LargeTotal; i++ {
            Assert.Equal(EncodeTearingIntTag(2, i), largeInts[i])
            Assert.Equal(2000 + i, largeNodes[i].Id)
            Assert.Equal("large-$i", largeNodes[i].Label)
        }
    }

    @Fact
    func SynthesizedTornDescriptors_SliceReadOnlySliceAndByteString_AlwaysFailWithManagedBoundsExceptions() {
        let smallInts = []int64{EncodeTearingIntTag(1, 0), EncodeTearingIntTag(1, 1)}
        let largeInts = [512]int64
        for var i = 0; i < largeInts.Length; i++ {
            largeInts[i] = EncodeTearingIntTag(2, i)
        }
        let smallNodes = []StressNode{StressNode(1000, "small-0"), StressNode(1001, "small-1")}
        let destInts = Slice[int64].FromArray([300]int64)
        let destNodes = Slice[StressNode].FromArray([300]StressNode)
        let validSlice = Slice[int64].FromArray(smallInts)
        // ADR-0154 behavioral discrimination: a valid (non-torn) descriptor succeeds on every
        // operation while synthesized torn descriptors fail with managed bounds exceptions.
        Assert.Equal(smallInts[0], validSlice[0])
        Assert.Equal(smallInts, validSlice.ToArray())
        Assert.Equal(2, validSlice.AsSpan().Length)
        Assert.Equal(2, validSlice.AsMemory().Length)

        let tornIntCases = []Slice[int64]{
            CreateTornSlice[int64](smallInts, 256, 256, 256),
            CreateTornSlice[int64](nil, 256, 256, 256),
            CreateTornSlice[int64](smallInts, int32.MaxValue - 1, 8, 8)
        }
        for torn in tornIntCases {
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn[0]
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.GetManagedReference(0)
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.GetReadOnlyManagedReference(0)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.AsSpan().Length
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.AsMemory().Length
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.ToArray()
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.CopyTo(destInts)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](() -> torn.Clear())
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.Append(EncodeTearingIntTag(3, 0))
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.AppendRange(validSlice)
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let sub = torn.Subslice(0, 2)
                    let _ = sub[0]
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    var e = torn.GetEnumerator()
                    Assert.True(e.MoveNext())
                    let _ = e.Current
                }
            )
            let ro = torn.AsReadOnly()
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = ro[0]
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = ro.GetReadOnlyManagedReference(0)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = ro.AsSpan().Length
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = ro.AsMemory().Length
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = ro.ToArray()
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = ro.CopyTo(destInts)
                }
            )
        }

        // Torn slice with small owner and offset=0 but inflated length/capacity:
        // indices 0..1 stay inside the small owner; index 2 and range operations throw safely.
        let prefixTorn = CreateTornSlice[int64](smallInts, 0, 256, 256)
        Assert.Equal(smallInts[0], prefixTorn[0])
        Assert.Equal(smallInts[1], prefixTorn[1])
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let _ = prefixTorn[2]
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = prefixTorn.AsSpan().Length
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = prefixTorn.ToArray()
            }
        )
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let withRoom = CreateTornSlice[int64](smallInts, 0, 2, 256)
                let _ = withRoom.Append(EncodeTearingIntTag(3, 0))
            }
        )

        // Torn slice with large owner and valid (offset, length) but torn smaller capacity:
        // Subslice beyond torn capacity rejects safely; Append reallocates cleanly.
        let smallCapTorn = CreateTornSlice[int64](largeInts, 256, 256, 2)
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = smallCapTorn.Subslice(0, 256)
            }
        )
        let grown = smallCapTorn.Append(EncodeTearingIntTag(3, 0))
        Assert.Equal(257, grown.Length)
        Assert.Equal(EncodeTearingIntTag(2, 256), grown[0])
        Assert.Equal(EncodeTearingIntTag(3, 0), grown[256])

        // Signed offset + lo wraparound via Subslice produces a negative offset that CLR bounds
        // checks still reject on every access path.
        let wrappedSliceSub = CreateTornSlice[int64](smallInts, int32.MaxValue - 1, 8, 8).Subslice(2, 6)
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let _ = wrappedSliceSub[0]
            }
        )
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let _ = wrappedSliceSub.GetManagedReference(0)
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = wrappedSliceSub.AsSpan().Length
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = wrappedSliceSub.AsMemory().Length
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = wrappedSliceSub.ToArray()
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = wrappedSliceSub.CopyTo(destInts)
            }
        )

        // Torn reference-type slice never bypasses CLR bounds or type safety.
        let tornNodeSlice = CreateTornSlice[StressNode](smallNodes, 256, 256, 256)
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let _ = tornNodeSlice[0]
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = tornNodeSlice.AsSpan().Length
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = tornNodeSlice.CopyTo(destNodes)
            }
        )
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let _ = tornNodeSlice.AsReadOnly()[0]
            }
        )

        // Torn ByteString cases: every operation fails with managed bounds exceptions.
        let smallRaw = []uint8{65, 66}
        let validBytes = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray(smallRaw))
        Assert.Equal(uint8(65), validBytes[0])
        Assert.Equal("AB", validBytes.DecodeUtf8(Utf8Decoding.Strict))
        let sameLen256 = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray(MakeFilledBytes(256, 88, 89)))
        let sameLen8 = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray(MakeFilledBytes(8, 88, 89)))
        let destBytes = Slice[uint8].FromArray([300]uint8)
        let tornByteCases = [](Descriptor ByteString, Peer ByteString){
            (CreateTornByteString(smallRaw, 256, 256), sameLen256),
            (CreateTornByteString(nil, 256, 256), sameLen256),
            (CreateTornByteString(smallRaw, int32.MaxValue - 1, 8), sameLen8)
        }
        for pair in tornByteCases {
            let torn = pair.Descriptor
            let peer = pair.Peer
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn[0]
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let sub = torn.Subslice(0, 4)
                    let _ = sub[0]
                }
            )
            Assert.ThrowsAny[ArgumentException](
                () -> {
                    let _ = torn.Concat(validBytes)
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.Equals(peer)
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.GetHashCode()
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.CompareTo(peer)
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.StartsWith(validBytes)
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.EndsWith(validBytes)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.IndexOf(validBytes)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](() -> torn.CopyTo(destBytes))
            Assert.ThrowsAny[ArgumentException](
                () -> {
                    let _ = torn.ToArray()
                }
            )
            Assert.ThrowsAny[ArgumentException](
                () -> {
                    let _ = torn.ToSlice()
                }
            )
            Assert.ThrowsAny[ArgumentException](
                () -> {
                    let _ = torn.Detach()
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.DecodeUtf8(Utf8Decoding.Strict)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    let _ = torn.DecodeCodePoints(Utf8Decoding.Strict)
                }
            )
            Assert.Throws[ArgumentOutOfRangeException](
                () -> {
                    var e = torn.DecodeUtf8Scalars(Utf8Decoding.Strict).GetEnumerator()
                    let _ = e.MoveNext()
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    let _ = torn.ToString()
                }
            )
            Assert.Throws[IndexOutOfRangeException](
                () -> {
                    var e = torn.GetEnumerator()
                    Assert.True(e.MoveNext())
                    let _ = e.Current
                }
            )
        }
        let wrappedByteSub = CreateTornByteString(smallRaw, int32.MaxValue - 1, 8).Subslice(2, 6)
        Assert.Throws[IndexOutOfRangeException](
            () -> {
                let _ = wrappedByteSub[0]
            }
        )
        Assert.ThrowsAny[ArgumentException](
            () -> {
                let _ = wrappedByteSub.Concat(validBytes)
            }
        )
        Assert.ThrowsAny[ArgumentException](
            () -> {
                let _ = wrappedByteSub.ToArray()
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = wrappedByteSub.IndexOf(validBytes)
            }
        )
        Assert.Throws[ArgumentOutOfRangeException](
            () -> {
                let _ = wrappedByteSub.DecodeUtf8(Utf8Decoding.Strict)
            }
        )
    }

    @Fact
    func ByteStrings_UnsynchronizedSharedSlotTearingAndGcCompaction_RemainMemorySafe() {
        const Iterations = 2500
        let smallBytes = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray([]uint8{65, 66}))
        let largeBacking = MakeFilledBytes(512, 120, 121)
        let largeFull = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray(largeBacking))
        let largeBytes = largeFull.Subslice(256, 512)
        let needle = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray([]uint8{120}))
        let suffix = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray([]uint8{90}))
        // ADR-0154 behavioral discrimination: the bytestring tearing harness must reject foreign bytes.
        Assert.ThrowsAny[Exception](
            () -> ExercisePotentiallyTornByteString(
                ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray([]uint8{0x00, 0xFF})),
                smallBytes,
                largeBytes,
                needle,
                suffix,
                Slice[uint8].FromArray([8]uint8)
            )
        )
        let box = ByteStringTearingBox(smallBytes)
        let copyDests = []Slice[uint8]{Slice[uint8].FromArray([512]uint8), Slice[uint8].FromArray([512]uint8)}

        RunOverlappingPublishReadStress(
            writerCount: 2,
            readerCount: 2,
            minWriterIterations: Iterations,
            readerIterations: Iterations,
            (worker int32, iter int32) -> {
                let candidate = if ((iter + worker) & 1) == 0 { largeBytes } else { smallBytes }
                box.Shared = candidate
                box.SharedArray[0] = candidate
            },
            (readerIndex int32) -> {
                let copyDest = copyDests[readerIndex]
                ExercisePotentiallyTornByteString(box.Shared, smallBytes, largeBytes, needle, suffix, copyDest)
                ExercisePotentiallyTornByteString(box.SharedArray[0], smallBytes, largeBytes, needle, suffix, copyDest)
            }
        )
        Assert.Equal("AB", smallBytes.DecodeUtf8(Utf8Decoding.Strict))
        Assert.Equal(256, largeBytes.Length)
        for var i = 0; i < largeBytes.Length; i++ {
            Assert.Equal(largeBacking[256 + i], largeBytes[i])
        }
    }

    @Fact
    func ManagedReferences_UnsynchronizedSharedSlotSwapUnderGcCompaction_AreAtomicAndTearFree() {
        const TargetCount = 4
        const Iterations = 3000
        let intTargets = [TargetCount]managed[int64]?
        let roIntTargets = [TargetCount]readonly managed[int64]?
        let intKeys = [TargetCount]ManagedLocationKey
        let intExpected = [TargetCount]int64
        let nodeTargets = [TargetCount]managed[StressNode]?
        let roNodeTargets = [TargetCount]readonly managed[StressNode]?
        let nodeKeys = [TargetCount]ManagedLocationKey
        let nodeExpected = [TargetCount]StressNode
        for var i = 0; i < TargetCount; i++ {
            let backingInts = []int64{EncodeTearingIntTag(1, i), EncodeTearingIntTag(2, i)}
            let backingNodes = []StressNode{StressNode(3000 + i, "target-$i")}
            let mInt = Slice[int64].FromArray(backingInts).GetManagedReference(i % 2)
            let roInt = Slice[int64].FromArray(backingInts).AsReadOnly().GetReadOnlyManagedReference(i % 2)
            let mNode = Slice[StressNode].FromArray(backingNodes).GetManagedReference(0)
            let roNode = Slice[StressNode].FromArray(backingNodes).AsReadOnly().GetReadOnlyManagedReference(0)
            intTargets[i] = mInt
            roIntTargets[i] = roInt
            intKeys[i] = mInt.GetLocation()
            intExpected[i] = backingInts[i % 2]
            nodeTargets[i] = mNode
            roNodeTargets[i] = roNode
            nodeKeys[i] = mNode.GetLocation()
            nodeExpected[i] = backingNodes[0]
        }
        // ADR-0154 behavioral discrimination: mismatched (location, value) pairs must be rejected.
        Assert.ThrowsAny[Exception](
            () -> AssertMatchingIntTarget(intTargets[0]!!, intExpected[1], intKeys, intExpected)
        )
        Assert.ThrowsAny[Exception](
            () -> AssertMatchingNodeTarget(nodeTargets[0]!!, nodeExpected[1], nodeKeys, nodeExpected)
        )
        let box = ManagedRefSwapBox(intTargets[0]!!, roIntTargets[0]!!, nodeTargets[0]!!, roNodeTargets[0]!!)
        RunOverlappingPublishReadStress(
            writerCount: 2,
            readerCount: 2,
            minWriterIterations: Iterations,
            readerIterations: Iterations,
            (worker int32, iter int32) -> {
                let idx = (iter + worker) % TargetCount
                box.IntRef = intTargets[idx]!!
                box.IntRefArray[0] = intTargets[idx]!!
                box.ReadOnlyIntRef = roIntTargets[idx]!!
                box.NodeRef = nodeTargets[idx]!!
                box.NodeRefArray[0] = nodeTargets[idx]!!
                box.ReadOnlyNodeRef = roNodeTargets[idx]!!
            },
            (_ int32) -> {
                let mInt = box.IntRef
                AssertMatchingIntTarget(mInt, mInt.Borrow(), intKeys, intExpected)
                let mIntArr = box.IntRefArray[0]
                AssertMatchingIntTarget(mIntArr, mIntArr.Borrow(), intKeys, intExpected)
                let roInt = box.ReadOnlyIntRef
                AssertMatchingIntTarget(roInt, roInt.Borrow(), intKeys, intExpected)
                let mNode = box.NodeRef
                AssertMatchingNodeTarget(mNode, mNode.Borrow(), nodeKeys, nodeExpected)
                let mNodeArr = box.NodeRefArray[0]
                AssertMatchingNodeTarget(mNodeArr, mNodeArr.Borrow(), nodeKeys, nodeExpected)
                let roNode = box.ReadOnlyNodeRef
                AssertMatchingNodeTarget(roNode, roNode.Borrow(), nodeKeys, nodeExpected)
            }
        )
    }

    @Fact
    func CompiledGSharpHeapAbstractions_AcrossAsyncSuspensionClosuresAndUnsynchronizedRaces_VerifyAndRunCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package HeapAsyncTearingStress
import System
import System.Diagnostics
import System.Runtime
import System.Threading
import System.Threading.Tasks
import Gsharp.Values

class Holder {
    var Value int64
    init(value int64) {
        Value = value
    }
}

class SharedSlots {
    var ActiveSlice slice[int64]
    var ActiveReadOnly readonly slice[int64]
    var ActiveBytes bytestring
    var ActiveRef managed[int64]
    var ActiveReadOnlyRef readonly managed[int64]
    var WriterActive int32
    var ReaderDone int32
    var WriterIterations int32
    var ReadsDuringPublish int32
    var ReadOnlyReads int32
    var ReaderSawPublicationProgress int32

    init(
        activeSlice slice[int64],
        activeBytes bytestring,
        activeRef managed[int64],
        activeReadOnlyRef readonly managed[int64]
    ) {
        ActiveSlice = activeSlice
        ActiveReadOnly = activeSlice
        ActiveBytes = activeBytes
        ActiveRef = activeRef
        ActiveReadOnlyRef = activeReadOnlyRef
    }
}

func IsValidTag(v int64) bool {
    return (v >= 1000 && v < 1002) || (v >= 2000 && v < 2512)
}

func ForceCompaction() {
    let loh = [120000]uint8
    loh[0] = 7
    GC.KeepAlive(loh)
    GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce
    GC.Collect(2, GCCollectionMode.Forced, true, true)
}

async func SuspendAcrossCompactions(
    handle managed[int64],
    roHandle readonly managed[int64],
    view slice[int64],
    text bytestring
) int64 {
    let beforeKey = handle.GetLocation()
    let localSlice = view[0..2]
    let localBytes = text[0..2]
    let closure = () -> *roHandle + localSlice[0] + int64(localBytes[0])
    let beforeSum = closure()
    await Task.Yield()
    ForceCompaction()
    await Task.Delay(1)
    ForceCompaction()
    if !handle.SameLocation(roHandle) || !beforeKey.Equals(handle.GetLocation()) {
        throw InvalidOperationException("managed location identity changed across async suspension")
    }
    let afterSum = closure()
    if beforeSum != afterSum {
        throw InvalidOperationException("captured heap values changed across async suspension")
    }
    return afterSum
}

func Main() {
    let smallArr = []int64{1000, 1001}
    let largeArr = [512]int64
    for var i = 0; i < 512; i++ {
        largeArr[i] = 2000 + int64(i)
    }
    let smallSlice = Slice[int64].FromArray(smallArr)
    let largeSlice = Slice[int64].FromArray(largeArr)[256..512]
    let smallBytes bytestring = b"AB"
    let largeRaw = [512]uint8
    for var i = 0; i < 512; i++ {
        largeRaw[i] = if (i % 2) == 0 { uint8(120) } else { uint8(121) }
    }
    let largeBytes = ByteString.CopyFrom(ReadOnlySlice[uint8].FromArray(largeRaw))[256..512]

    let holderA = Holder(1000)
    let holderB = Holder(2256)
    let refA managed[int64] = managed(holderA.Value)
    let refB managed[int64] = managed(holderB.Value)
    let roRefA readonly managed[int64] = readonly managed(holderA.Value)
    let roRefB readonly managed[int64] = readonly managed(holderB.Value)

    let shared = SharedSlots(smallSlice, smallBytes, refA, roRefA)
    using let writerStarted = ManualResetEventSlim(false)

    let writerTask = Task.Factory.StartNew(
        Action(() -> {
            Volatile.Write(ref shared.WriterActive, 1)
            writerStarted.Set()
            try {
                let deadline = Stopwatch.StartNew()
                var i = 0
                var compactions = 0
                while (Volatile.Read(in shared.ReaderDone) == 0 || i < 1500) &&
                    deadline.Elapsed < TimeSpan.FromMinutes(5) {
                    if (i % 2) == 0 {
                        shared.ActiveSlice = largeSlice
                        shared.ActiveReadOnly = largeSlice
                        shared.ActiveBytes = largeBytes
                        shared.ActiveRef = refB
                        shared.ActiveReadOnlyRef = roRefB
                    } else {
                        shared.ActiveSlice = smallSlice
                        shared.ActiveReadOnly = smallSlice
                        shared.ActiveBytes = smallBytes
                        shared.ActiveRef = refA
                        shared.ActiveReadOnlyRef = roRefA
                    }
                    if compactions < 4 && (i % 500) == 0 {
                        compactions++
                        ForceCompaction()
                    }
                    i++
                    Volatile.Write(ref shared.WriterIterations, i)
                    if i >= 200000 && Volatile.Read(in shared.ReaderDone) == 0 {
                        Thread.Yield()
                    }
                }
                if Volatile.Read(in shared.ReaderDone) == 0 || i < 1500 {
                    throw TimeoutException("writer timed out before reader finished and minimum publication quota was met")
                }
            } finally {
                Volatile.Write(ref shared.WriterActive, 0)
            }
        }),
        CancellationToken.None,
        TaskCreationOptions.LongRunning,
        TaskScheduler.Default
    )

    let readerTask = Task.Factory.StartNew(
        Action(() -> {
            try {
                if !writerStarted.Wait(TimeSpan.FromSeconds(15)) {
                    throw TimeoutException("writer did not start publishing")
                }
                let startWriterIter = Volatile.Read(in shared.WriterIterations)
                let readerDeadline = Stopwatch.StartNew()
                var readsDuringPublish = 0
                var readOnlyReads = 0
                var i = 0
                while (i < 1500 || Volatile.Read(in shared.WriterIterations) <= startWriterIter) &&
                    readerDeadline.Elapsed < TimeSpan.FromMinutes(5) {
                    let wasPublishing = Volatile.Read(in shared.WriterActive) != 0
                    let s = shared.ActiveSlice
                    try {
                        if s.Length > 0 {
                            let v0 = s[0]
                            let vLast = s[s.Length - 1]
                            if !IsValidTag(v0) || !IsValidTag(vLast) {
                                throw InvalidOperationException("unexpected slice tag")
                            }
                            let span = s.AsSpan()
                            if !IsValidTag(span[0]) {
                                throw InvalidOperationException("unexpected span tag")
                            }
                        }
                    } catch (IndexOutOfRangeException) { /* This handler leaves the tested state unchanged. */
                    } catch (ArgumentOutOfRangeException) { /* This handler leaves the tested state unchanged. */
                    }

                    let ros = shared.ActiveReadOnly
                    try {
                        if ros.Length > 0 {
                            let rv0 = ros[0]
                            let rvLast = ros[ros.Length - 1]
                            if !IsValidTag(rv0) || !IsValidTag(rvLast) {
                                throw InvalidOperationException("unexpected readonly slice tag")
                            }
                            let roSpan = ros.AsSpan()
                            if !IsValidTag(roSpan[0]) {
                                throw InvalidOperationException("unexpected readonly span tag")
                            }
                            readOnlyReads++
                        }
                    } catch (IndexOutOfRangeException) { /* This handler leaves the tested state unchanged. */
                    } catch (ArgumentOutOfRangeException) { /* This handler leaves the tested state unchanged. */
                    }

                    let bs = shared.ActiveBytes
                    try {
                        if bs.Length > 0 {
                            let b0 = bs[0]
                            if b0 != 65 && b0 != 66 && b0 != 120 && b0 != 121 {
                                throw InvalidOperationException("unexpected byte")
                            }
                        }
                    } catch (IndexOutOfRangeException) { /* This handler leaves the tested state unchanged. */
                    } catch (ArgumentException) { /* This handler leaves the tested state unchanged. */
                    }

                    let m = shared.ActiveRef
                    let ro = shared.ActiveReadOnlyRef
                    let mv = *m
                    let rv = *ro
                    if (mv != 1000 && mv != 2256) || (rv != 1000 && rv != 2256) {
                        throw InvalidOperationException("unexpected managed ref value")
                    }
                    if (mv == 1000 && !m.SameLocation(roRefA)) || (mv == 2256 && !m.SameLocation(roRefB)) {
                        throw InvalidOperationException("managed ref identity mismatch")
                    }

                    if wasPublishing && Volatile.Read(in shared.WriterActive) != 0 {
                        readsDuringPublish++
                    }
                    i++
                    if i >= 1500 && Volatile.Read(in shared.WriterIterations) <= startWriterIter {
                        Thread.Yield()
                    }
                }
                let endWriterIter = Volatile.Read(in shared.WriterIterations)
                if i < 1500 || endWriterIter <= startWriterIter {
                    throw TimeoutException("reader timed out before meeting minimum read quota and observing publication progress")
                }
                Volatile.Write(ref shared.ReaderSawPublicationProgress, 1)
                Volatile.Write(ref shared.ReadsDuringPublish, readsDuringPublish)
                Volatile.Write(ref shared.ReadOnlyReads, readOnlyReads)
            } finally {
                Volatile.Write(ref shared.ReaderDone, 1)
            }
        }),
        CancellationToken.None,
        TaskCreationOptions.LongRunning,
        TaskScheduler.Default
    )

    let asyncResult = SuspendAcrossCompactions(refB, roRefB, largeSlice, largeBytes).GetAwaiter().GetResult()
    if !Task.WaitAll([]Task{writerTask, readerTask}, TimeSpan.FromSeconds(30)) {
        throw TimeoutException("race tasks timed out")
    }
    if Volatile.Read(in shared.WriterIterations) <= 0 {
        throw InvalidOperationException("writer performed no iterations")
    }
    if Volatile.Read(in shared.ReadsDuringPublish) <= 0 {
        throw InvalidOperationException("reader observed no iterations during active publication")
    }
    if Volatile.Read(in shared.ReaderSawPublicationProgress) == 0 {
        throw InvalidOperationException("writer made no publication progress during reader sampling")
    }
    if Volatile.Read(in shared.ReadOnlyReads) <= 0 {
        throw InvalidOperationException("reader validated no readonly slice snapshots")
    }

    Console.WriteLine(asyncResult)
    Console.WriteLine(smallArr[0])
    Console.WriteLine(largeArr[256])
    Console.WriteLine(smallBytes == b"AB")
}
`, "heap-async-tearing-stress", true)
        IlVerifier.Verify(assembly)
        // 2256 (*roRefB) + 2256 (largeSlice[0]) + 120 ('x') = 4632
        Assert.Equal("4632\n1000\n2256\nTrue\n", fixture.Run(assembly))
    }

    shared {
        private func EncodeTearingIntTag(writerTag int32, index int32) int64 {
            let payload = uint32((writerTag << 24) | (index & 0xFFFFFF))
            let high = uint64(payload ^ 0x55AA33CCu) << 32
            let low = uint64(payload ^ 0xAA55CC33u)
            return int64(high | low)
        }

        private func AssertValidTearingIntTag(observed int64, allowAppended bool) {
            let bits = uint64(observed)
            let highPayload = uint32(bits >> 32) ^ 0x55AA33CCu
            let lowPayload = uint32(bits) ^ 0xAA55CC33u
            Assert.Equal(highPayload, lowPayload)
            let writerTag = int32(highPayload >> 24)
            let index = int32(highPayload & 0xFFFFFFu)
            let valid = (writerTag == 1 && index >= 0 && index < 2) ||
                (writerTag == 2 && index >= 0 && index < 512) ||
                (allowAppended && writerTag == 3 && index == 0)
            Assert.True(valid, "observed unexpected tearing int64 tag (writer=$writerTag, index=$index)")
        }

        private func AssertValidTearingNode(smallNodes []StressNode, largeNodes []StressNode, observed StressNode) {
            Assert.NotNull(observed)
            if observed.Id >= 1000 && observed.Id < 1000 + smallNodes.Length {
                let idx = observed.Id - 1000
                Assert.Same(smallNodes[idx], observed)
                Assert.Equal("small-$idx", observed.Label)
                return
            }
            if observed.Id >= 2000 && observed.Id < 2000 + largeNodes.Length {
                let idx = observed.Id - 2000
                Assert.Same(largeNodes[idx], observed)
                Assert.Equal("large-$idx", observed.Label)
                return
            }
            throw InvalidOperationException(
                "Observed unexpected StressNode (id=${observed.Id}, label=${observed.Label})."
            )
        }

        private func AssertValidTearingByte(b uint8) {
            let valid = b == 65 || b == 66 || b == 120 || b == 121
            Assert.True(valid, "observed unexpected tearing byte $b")
        }

        private func AssertMatchingIntTarget(
            location ManagedLocation[int64],
            observedValue int64,
            keys []ManagedLocationKey,
            expected []int64
        ) {
            let actualKey = location.GetLocation()
            for var i = 0; i < keys.Length; i++ {
                if actualKey.Equals(keys[i]) {
                    Assert.Equal(expected[i], observedValue)
                    return
                }
            }
            throw InvalidOperationException("Observed unrecognized int64 ManagedLocationKey.")
        }

        private func AssertMatchingNodeTarget(
            location ManagedLocation[StressNode],
            observedValue StressNode,
            keys []ManagedLocationKey,
            expected []StressNode
        ) {
            Assert.NotNull(observedValue)
            let actualKey = location.GetLocation()
            for var i = 0; i < keys.Length; i++ {
                if actualKey.Equals(keys[i]) {
                    Assert.Same(expected[i], observedValue)
                    return
                }
            }
            throw InvalidOperationException("Observed unrecognized StressNode ManagedLocationKey.")
        }

        private func TriggerLohAndGen2Compaction(seed int32) {
            let loh = [120000]uint8
            loh[0] = uint8(seed & 0xFF)
            GC.KeepAlive(loh)
            GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce
            GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true)
        }

        private func ExercisePotentiallyTornIntSlice(
            s Slice[int64],
            copyTarget Slice[int64],
            appendTag int64,
            allowAppended bool
        ) {
            let len = s.Length
            if len > 0 {
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        AssertValidTearingIntTag(s[0], allowAppended)
                        AssertValidTearingIntTag(s[len - 1], allowAppended)
                    }
                )
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        let m = s.GetManagedReference(0)
                        AssertValidTearingIntTag(m.Borrow(), allowAppended)
                    }
                )
            }
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let span = s.AsSpan()
                    if span.Length > 0 {
                        AssertValidTearingIntTag(span[0], allowAppended)
                        AssertValidTearingIntTag(span[span.Length - 1], allowAppended)
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let mem = s.AsMemory()
                    if mem.Length > 0 {
                        AssertValidTearingIntTag(mem.Span[0], allowAppended)
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let subLen = Math.Min(len, 2)
                    let sub = s.Subslice(0, subLen, subLen)
                    if sub.Length > 0 {
                        AssertValidTearingIntTag(sub[0], allowAppended)
                    }
                    let appended = sub.Append(appendTag)
                    Assert.Equal(sub.Length + 1, appended.Length)
                    Assert.Equal(appendTag, appended[sub.Length])
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let arr = s.ToArray()
                    if arr.Length > 0 {
                        AssertValidTearingIntTag(arr[0], allowAppended)
                        AssertValidTearingIntTag(arr[arr.Length - 1], allowAppended)
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let copied = s.CopyTo(copyTarget)
                    if copied > 0 {
                        AssertValidTearingIntTag(copyTarget[0], allowAppended)
                        AssertValidTearingIntTag(copyTarget[copied - 1], allowAppended)
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    var seen = 0
                    for item in s {
                        AssertValidTearingIntTag(item, allowAppended)
                        seen++
                        if seen >= 4 {
                            break
                        }
                    }
                }
            )
        }

        private func ExercisePotentiallyTornIntAppend(s Slice[int64], appendTag int64) {
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let appended = s.Append(appendTag)
                    if appended.Length > 0 {
                        AssertValidTearingIntTag(appended[0], allowAppended: true)
                        AssertValidTearingIntTag(appended[appended.Length - 1], allowAppended: true)
                    }
                }
            )
        }

        private func ExercisePotentiallyTornReadOnlyIntSlice(ro ReadOnlySlice[int64], copyTarget Slice[int64]) {
            let len = ro.Length
            if len > 0 {
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        AssertValidTearingIntTag(ro[0], allowAppended: false)
                        AssertValidTearingIntTag(ro[len - 1], allowAppended: false)
                    }
                )
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        let m = ro.GetReadOnlyManagedReference(0)
                        AssertValidTearingIntTag(m.Borrow(), allowAppended: false)
                    }
                )
            }
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let span = ro.AsSpan()
                    if span.Length > 0 {
                        AssertValidTearingIntTag(span[0], allowAppended: false)
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let mem = ro.AsMemory()
                    if mem.Length > 0 {
                        AssertValidTearingIntTag(mem.Span[0], allowAppended: false)
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let copied = ro.CopyTo(copyTarget)
                    if copied > 0 {
                        AssertValidTearingIntTag(copyTarget[0], allowAppended: false)
                    }
                }
            )
        }

        private func ExercisePotentiallyTornNodeSlice(
            s Slice[StressNode],
            copyTarget Slice[StressNode],
            smallNodes []StressNode,
            largeNodes []StressNode
        ) {
            let len = s.Length
            if len > 0 {
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        AssertValidTearingNode(smallNodes, largeNodes, s[0])
                        AssertValidTearingNode(smallNodes, largeNodes, s[len - 1])
                    }
                )
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        let m = s.GetManagedReference(0)
                        AssertValidTearingNode(smallNodes, largeNodes, m.Borrow())
                    }
                )
            }
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let span = s.AsSpan()
                    if span.Length > 0 {
                        AssertValidTearingNode(smallNodes, largeNodes, span[0])
                        AssertValidTearingNode(smallNodes, largeNodes, span[span.Length - 1])
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let subLen = Math.Min(len, 2)
                    let sub = s.Subslice(0, subLen, subLen)
                    if sub.Length > 0 {
                        AssertValidTearingNode(smallNodes, largeNodes, sub[0])
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let arr = s.ToArray()
                    if arr.Length > 0 {
                        AssertValidTearingNode(smallNodes, largeNodes, arr[0])
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let copied = s.CopyTo(copyTarget)
                    if copied > 0 {
                        AssertValidTearingNode(smallNodes, largeNodes, copyTarget[0])
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    var seen = 0
                    for item in s {
                        AssertValidTearingNode(smallNodes, largeNodes, item)
                        seen++
                        if seen >= 4 {
                            break
                        }
                    }
                }
            )
        }

        private func ExercisePotentiallyTornReadOnlyNodeSlice(
            ro ReadOnlySlice[StressNode],
            copyTarget Slice[StressNode],
            smallNodes []StressNode,
            largeNodes []StressNode
        ) {
            let len = ro.Length
            if len > 0 {
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        AssertValidTearingNode(smallNodes, largeNodes, ro[0])
                        AssertValidTearingNode(smallNodes, largeNodes, ro[len - 1])
                    }
                )
                RunAllowingSliceBoundsExceptions(
                    () -> {
                        let m = ro.GetReadOnlyManagedReference(0)
                        AssertValidTearingNode(smallNodes, largeNodes, m.Borrow())
                    }
                )
            }
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let span = ro.AsSpan()
                    if span.Length > 0 {
                        AssertValidTearingNode(smallNodes, largeNodes, span[0])
                    }
                }
            )
            RunAllowingSliceBoundsExceptions(
                () -> {
                    let copied = ro.CopyTo(copyTarget)
                    if copied > 0 {
                        AssertValidTearingNode(smallNodes, largeNodes, copyTarget[0])
                    }
                }
            )
        }

        private func ExercisePotentiallyTornByteString(
            bs ByteString,
            smallBytes ByteString,
            largeBytes ByteString,
            needle ByteString,
            suffix ByteString,
            copyDest Slice[uint8]
        ) {
            let len = bs.Length
            if len > 0 {
                RunAllowingByteStringBoundsExceptions(
                    () -> {
                        AssertValidTearingByte(bs[0])
                        AssertValidTearingByte(bs[len - 1])
                    }
                )
            }
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let subLen = Math.Min(len, 2)
                    let sub = bs.Subslice(0, subLen)
                    if sub.Length > 0 {
                        AssertValidTearingByte(sub[0])
                    }
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let combined = bs.Concat(suffix)
                    if combined.Length > 1 {
                        AssertValidTearingByte(combined[0])
                    }
                    Assert.Equal(uint8(90), combined[combined.Length - 1])
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let _ = bs.Equals(smallBytes)
                    let _ = bs.Equals(largeBytes)
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let _ = bs.GetHashCode()
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let _ = bs.CompareTo(smallBytes)
                    let _ = bs.CompareTo(largeBytes)
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let _ = bs.IndexOf(needle)
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    if bs.Length <= copyDest.Length {
                        bs.CopyTo(copyDest)
                        if bs.Length > 0 {
                            AssertValidTearingByte(copyDest[0])
                        }
                    }
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let decoded = bs.DecodeUtf8(Utf8Decoding.Strict)
                    if decoded.Length > 0 {
                        AssertValidTearingByte(uint8(decoded[0]))
                    }
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    let preview = bs.ToString()
                    Assert.StartsWith("b\"", preview, StringComparison.Ordinal)
                }
            )
            RunAllowingByteStringBoundsExceptions(
                () -> {
                    var seen = 0
                    for b in bs {
                        AssertValidTearingByte(b)
                        seen++
                        if seen >= 4 {
                            break
                        }
                    }
                }
            )
        }

        private func RunAllowingSliceBoundsExceptions(action() -> void) {
            try {
                action()
            } catch (IndexOutOfRangeException) {
                /* An out-of-bounds access is expected. */
            } catch (ArgumentOutOfRangeException) {
                /* An out-of-bounds access is expected. */
            }
        }

        private func RunAllowingByteStringBoundsExceptions(action() -> void) {
            try {
                action()
            } catch (IndexOutOfRangeException) {
                /* An out-of-bounds access is expected. */
            } catch (ArgumentException) {
                /* An invalid slice range is expected. */
            }
        }

        private func CreateTornSlice[T](owner []?T, offset int32, length int32, capacity int32) Slice[T] {
            let boxed object = default(Slice[T])
            let sliceType = typeof(Slice[T])
            FindStructField(sliceType, "owner").SetValue(boxed, cast[object?](owner))
            FindStructField(sliceType, "offset").SetValue(boxed, offset)
            FindStructField(sliceType, "Length").SetValue(boxed, length)
            FindStructField(sliceType, "Capacity").SetValue(boxed, capacity)
            return cast[Slice[T]](boxed)
        }

        private func CreateTornByteString(owner []?uint8, offset int32, length int32) ByteString {
            let boxed object = default(ByteString)
            let bsType = typeof(ByteString)
            FindStructField(bsType, "owner").SetValue(boxed, owner)
            FindStructField(bsType, "offset").SetValue(boxed, offset)
            FindStructField(bsType, "Length").SetValue(boxed, length)
            return cast[ByteString](boxed)
        }

        private func FindStructField(type Type, logicalName string) FieldInfo {
            let fields = type.GetFields(BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public)
            for field in fields {
                if field.Name == logicalName || field.Name == "<$logicalName>k__BackingField" {
                    return field
                }
            }
            throw InvalidOperationException("Field '$logicalName' not found on ${type.FullName}.")
        }

        private func MakeFilledBytes(count int32, even uint8, odd uint8) []uint8 {
            let data = [count]uint8
            for var i = 0; i < count; i++ {
                data[i] = if (i % 2) == 0 { even } else { odd }
            }
            return data
        }

        private func RunOverlappingPublishReadStress(
            writerCount int32,
            readerCount int32,
            minWriterIterations int32,
            readerIterations int32,
            publish(int32, int32) -> void,
            read(int32) -> void
        ) {
            let state = OverlapCoordinator(writerCount, readerCount)
            using let writersReady = CountdownEvent(writerCount)
            RunDedicatedWorkers(
                writerCount + readerCount,
                (worker int32) -> {
                    if worker < writerCount {
                        Interlocked.Increment(ref state.ActiveWriters)
                        writersReady.Signal()
                        try {
                            let deadline = Stopwatch.StartNew()
                            var iter = 0
                            var compactions = 0
                            while (Volatile.Read(in state.RemainingReaders) > 0 || iter < minWriterIterations) &&
                                deadline.Elapsed < TimeSpan.FromMinutes(5) {
                                publish(worker, iter)
                                Volatile.Write(ref state.WriterPublishes[worker], int64(iter + 1))
                                if worker == 0 && compactions < 4 && (iter % 650) == 0 {
                                    compactions++
                                    TriggerLohAndGen2Compaction(iter)
                                }
                                iter++
                                if iter >= 200000 && Volatile.Read(in state.RemainingReaders) > 0 {
                                    Thread.Yield()
                                }
                            }
                            if Volatile.Read(in state.RemainingReaders) > 0 || iter < minWriterIterations {
                                throw TimeoutException(
                                    "Stress writer timed out before readers finished and minimum publication quota was met."
                                )
                            }
                        } finally {
                            Interlocked.Decrement(ref state.ActiveWriters)
                        }
                    } else {
                        let readerIndex = worker - writerCount
                        try {
                            if !writersReady.Wait(TimeSpan.FromSeconds(15)) {
                                throw TimeoutException("Timed out waiting for stress writers to start publishing.")
                            }
                            let startPublishes = state.ReadTotalPublishes()
                            let readerDeadline = Stopwatch.StartNew()
                            var localOverlapReads = 0
                            var iter = 0
                            while (iter < readerIterations || state.ReadTotalPublishes() <= startPublishes) &&
                                readerDeadline.Elapsed < TimeSpan.FromMinutes(5) {
                                let activeBefore = Volatile.Read(in state.ActiveWriters)
                                read(readerIndex)
                                let activeAfter = Volatile.Read(in state.ActiveWriters)
                                if activeBefore > 0 && activeAfter > 0 {
                                    localOverlapReads++
                                }
                                iter++
                                if iter >= readerIterations && state.ReadTotalPublishes() <= startPublishes {
                                    Thread.Yield()
                                }
                            }
                            let endPublishes = state.ReadTotalPublishes()
                            if iter < readerIterations || endPublishes <= startPublishes {
                                throw TimeoutException(
                                    "Stress reader timed out before meeting minimum read quota and observing publication progress."
                                )
                            }
                            Interlocked.Add(ref state.ReadsDuringPublish, localOverlapReads)
                            Interlocked.Increment(ref state.ReadersSeeingProgress)
                        } finally {
                            Interlocked.Decrement(ref state.RemainingReaders)
                        }
                    }
                }
            )
            Assert.True(
                state.ReadTotalPublishes() >= int64(writerCount) * int64(minWriterIterations),
                "Writers did not complete minimum publication iterations."
            )
            Assert.True(
                Volatile.Read(in state.ReadsDuringPublish) > 0,
                "Readers observed zero iterations while writers were actively publishing."
            )
            Assert.True(
                Volatile.Read(in state.ReadersSeeingProgress) > 0,
                "Writers made no publication progress while readers were sampling shared slots."
            )
        }

        private func RunDedicatedWorkers(workerCount int32, body(int32) -> void) {
            using let barrier = Barrier(workerCount)
            let threads = [workerCount]Thread
            let failures = [workerCount]Exception?
            for var w = 0; w < workerCount; w++ {
                let worker = w
                threads[w] = Thread(
                    ThreadStart(
                        () -> {
                            try {
                                if !barrier.SignalAndWait(TimeSpan.FromSeconds(30)) {
                                    throw TimeoutException("Timed out waiting for stress worker barrier.")
                                }
                                body(worker)
                            } catch (ex Exception) {
                                failures[worker] = ex
                            }
                        }
                    )
                ){IsBackground = true}
                threads[w].Start()
            }
            for var w = 0; w < workerCount; w++ {
                Assert.True(threads[w].Join(TimeSpan.FromSeconds(30)), "Stress worker $w timed out.")
            }
            for var w = 0; w < workerCount; w++ {
                if failures[w] is {} ex {
                    throw InvalidOperationException("Stress worker $w failed: ${ex.Message}", ex)
                }
            }
        }

        private func EncodeTaggedSlotValue(slot int32, iteration int32) int64 {
            let payload = uint32(((slot + 1) << 20) | (iteration & 0xFFFFF))
            let high = uint64(payload ^ 0xA5A55A5Au) << 32
            let low = uint64(payload ^ 0x5A5AA5A5u)
            return int64(high | low)
        }

        private func IsValidTaggedSlotValue(slot int32, maxIteration int32, observed int64) bool {
            let bits = uint64(observed)
            let highPayload = uint32(bits >> 32) ^ 0xA5A55A5Au
            let lowPayload = uint32(bits) ^ 0x5A5AA5A5u
            if highPayload != lowPayload {
                return false
            }
            let observedSlot = int32(highPayload >> 20)
            let iteration = int32(highPayload & 0xFFFFFu)
            return observedSlot == slot + 1 && iteration >= 0 && iteration <= maxIteration
        }

        private func IsPublishedNode(pool [,]StressNode, slot int32, versionCount int32, observed StressNode) bool {
            for var v = 0; v < versionCount; v++ {
                let candidate = pool[slot, v]
                if object.ReferenceEquals(candidate, observed) {
                    return observed.Label == "node-${12 + slot}-v$v"
                }
            }
            return false
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func CreateLifetimeBoundaryProbes(retainOwner bool)(
            RetainedSlice ReadOnlySlice[int32],
            RetainedRef readonly managed[int32],
            SliceAliveOwner WeakReference,
            RefAliveOwner WeakReference,
            DeadSliceOwner WeakReference,
            DeadRefOwner WeakReference
        ) {
            let sliceRetainedBacking = []int32{10, 42, 99}
            let refRetainedBacking = []int32{7, 84, 100}
            let transientSliceBacking = []int32{1, 2, 3, 4}
            let transientRefBacking = []int32{5, 6, 7, 8}
            let retainedSlice = if retainOwner {
                Slice[int32].FromArray(sliceRetainedBacking).Subslice(1, 2).AsReadOnly()
            } else {
                Slice[int32].FromArray([]int32{42}).AsReadOnly()
            }
            let retainedRef = if retainOwner {
                Slice[int32].FromArray(refRetainedBacking).Subslice(1, 2).AsReadOnly().GetReadOnlyManagedReference(0)
            } else {
                Slice[int32].FromArray([]int32{84}).AsReadOnly().GetReadOnlyManagedReference(0)
            }
            let transientSlice = Slice[int32].FromArray(transientSliceBacking).Subslice(0, 2)
            let transientRef = Slice[int32].FromArray(transientRefBacking).GetReadOnlyManagedReference(0)
            Assert.Equal(1, transientSlice[0])
            Assert.Equal(5, transientRef.Borrow())
            return (
                retainedSlice,
                retainedRef,
                WeakReference(sliceRetainedBacking),
                WeakReference(refRetainedBacking),
                WeakReference(transientSliceBacking),
                WeakReference(transientRefBacking)
            )
        }
    }
}

internal sealed class StressNode {
    prop Id int32 {
        get;
    }

    prop Label string {
        get;
    }

    init(id int32, label string) {
        Id = id
        Label = label
    }
}

internal sealed class TearingSlotBox {
    var IntSlice Slice[int64]
    var ReadOnlyIntSlice ReadOnlySlice[int64]
    var AppendIntSlice Slice[int64]
    var NodeSlice Slice[StressNode]
    var ReadOnlyNodeSlice ReadOnlySlice[StressNode]
    let IntSliceArray []Slice[int64]
    let NodeSliceArray []Slice[StressNode]

    init(
        intSlice Slice[int64],
        readOnlyIntSlice ReadOnlySlice[int64],
        appendIntSlice Slice[int64],
        nodeSlice Slice[StressNode],
        readOnlyNodeSlice ReadOnlySlice[StressNode]
    ) {
        IntSlice = intSlice
        ReadOnlyIntSlice = readOnlyIntSlice
        AppendIntSlice = appendIntSlice
        NodeSlice = nodeSlice
        ReadOnlyNodeSlice = readOnlyNodeSlice
        IntSliceArray = []Slice[int64]{intSlice}
        NodeSliceArray = []Slice[StressNode]{nodeSlice}
    }
}

internal sealed class ByteStringTearingBox {
    var Shared ByteString
    let SharedArray []ByteString

    init(initial ByteString) {
        Shared = initial
        SharedArray = []ByteString{initial}
    }
}

internal sealed class ManagedRefSwapBox {
    var IntRef managed[int64]
    var ReadOnlyIntRef readonly managed[int64]
    var NodeRef managed[StressNode]
    var ReadOnlyNodeRef readonly managed[StressNode]
    let IntRefArray []managed[int64]
    let NodeRefArray []managed[StressNode]

    init(
        intRef managed[int64],
        readOnlyIntRef readonly managed[int64],
        nodeRef managed[StressNode],
        readOnlyNodeRef readonly managed[StressNode]
    ) {
        IntRef = intRef
        ReadOnlyIntRef = readOnlyIntRef
        NodeRef = nodeRef
        ReadOnlyNodeRef = readOnlyNodeRef
        IntRefArray = []managed[int64]{intRef}
        NodeRefArray = []managed[StressNode]{nodeRef}
    }
}

internal sealed class OverlapCoordinator {
    var ActiveWriters int32
    var RemainingReaders int32
    var ReadsDuringPublish int32
    var ReadersSeeingProgress int32
    let WriterPublishes []int64

    init(writerCount int32, readerCount int32) {
        RemainingReaders = readerCount
        WriterPublishes = [writerCount]int64
    }

    func ReadTotalPublishes() int64 {
        var total = 0L
        for var i = 0; i < WriterPublishes.Length; i++ {
            total += Volatile.Read(in WriterPublishes[i])
        }
        return total
    }
}
