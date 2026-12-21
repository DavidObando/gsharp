// Copyright (C) GSharp Authors. All rights reserved.
//
// ADR-0232 Slice 3 (#6400): empirical benchmark comparing ADR-0023
// (/runtime-async-) vs ADR-0232 (/runtime-async+) on .NET 11 across async call
// chains, heap allocations, emitted metadata/PE size, and ADR-0174 D11 channel
// and parked-receiver workloads.

package GSharp.Bench.RuntimeAsync

import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

shared class BenchConfig {
    const WarmupRounds int32 = 240
    const WarmupSyncOps int32 = 1000
    const WarmupYieldOps int32 = 100
    const WarmupChanOps int32 = 1000
    const WarmupParkedOps int32 = 128
    const ParkedSinkSentinel int64 = -1

    const SyncChainOps int32 = 2_000_000
    const YieldChainOps int32 = 200_000
    const TcsChainOps int32 = 200_000
    const ChanBufOps int32 = 1_000_000
    const ChanRendezvousOps int32 = 500_000
    const ParkedCount int32 = 200_000
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskLeafSync(x int32) int32 {
    return x + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskMidSync(x int32) int32 {
    let a = await TaskLeafSync(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskTopSync(x int32) int32 {
    let a = await TaskMidSync(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ValueTaskLeafSync(x int32) ValueTask[int32] {
    return x + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ValueTaskMidSync(x int32) ValueTask[int32] {
    let a = await ValueTaskLeafSync(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ValueTaskTopSync(x int32) ValueTask[int32] {
    let a = await ValueTaskMidSync(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskLeafYield(x int32) int32 {
    await Task.Yield()
    return x + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskMidYield(x int32) int32 {
    let a = await TaskLeafYield(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskTopYield(x int32) int32 {
    let a = await TaskMidYield(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ValueTaskLeafYield(x int32) ValueTask[int32] {
    await Task.Yield()
    return x + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ValueTaskMidYield(x int32) ValueTask[int32] {
    let a = await ValueTaskLeafYield(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ValueTaskTopYield(x int32) ValueTask[int32] {
    let a = await ValueTaskMidYield(x)
    return a + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskLeafTcs(tcs TaskCompletionSource[int32]) int32 {
    let v = await tcs.Task
    return v + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskMidTcs(tcs TaskCompletionSource[int32]) int32 {
    let v = await TaskLeafTcs(tcs)
    return v + 1
}

@MethodImpl(MethodImplOptions.NoInlining)
async func TaskTopTcs(tcs TaskCompletionSource[int32]) int32 {
    let v = await TaskMidTcs(tcs)
    return v + 1
}

async func MeasureTaskChainSync(count int32)(TimeSpan, int64, int64) {
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    for var i = 0; i < count; i++ {
        sum = sum + int64(await TaskTopSync(i))
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

async func MeasureValueTaskChainSync(count int32)(TimeSpan, int64, int64) {
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    for var i = 0; i < count; i++ {
        sum = sum + int64(await ValueTaskTopSync(i))
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

async func MeasureTaskChainYield(count int32)(TimeSpan, int64, int64) {
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    for var i = 0; i < count; i++ {
        sum = sum + int64(await TaskTopYield(i))
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

async func MeasureValueTaskChainYield(count int32)(TimeSpan, int64, int64) {
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    for var i = 0; i < count; i++ {
        sum = sum + int64(await ValueTaskTopYield(i))
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

async func MeasureTaskChainTcs(count int32)(TimeSpan, int64, int64) {
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    for var i = 0; i < count; i++ {
        let tcs = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = TaskTopTcs(tcs)
        tcs.SetResult(i)
        sum = sum + int64(await pending)
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

// --- ADR-0174 channel workloads: async func (ValueTask) vs suspend func (PoolingAsyncValueTaskMethodBuilder) ---

async func ProduceAsync(ch out chan[int32], count int32) ValueTask {
    for var i = 0; i < count; i++ {
        ch <- i
    }
    ch.Close()
}

async func ConsumeAsync(ch in chan[int32]) ValueTask[int64] {
    var sum int64 = 0
    for v in ch {
        sum = sum + int64(v)
    }
    return sum
}

async func MeasureChanAsync(capacity int32, count int32)(TimeSpan, int64, int64) {
    let ch = chan[int32](capacity)
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    let producer = Task.Run(
        async func() {
            await ProduceAsync(ch, count)
        }
    )
    let sum = await ConsumeAsync(ch)
    await producer
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

func ProduceSuspend(ch out chan[int32], count int32) {
    for var i = 0; i < count; i++ {
        ch <- i
    }
    ch.Close()
}

func MeasureChanSuspend(capacity int32, count int32)(TimeSpan, int64, int64) {
    let ch = chan[int32](capacity)
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    scope {
        go ProduceSuspend(ch, count)
        for v in ch {
            sum = sum + int64(v)
        }
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

@MethodImpl(MethodImplOptions.NoInlining)
async func SendOneAsync(ch out chan[int32], v int32) ValueTask {
    ch <- v
}

@MethodImpl(MethodImplOptions.NoInlining)
async func RecvOneAsync(ch in chan[int32]) ValueTask[int32] {
    let (v, _) = <-ch
    return v
}

async func MeasureChanCallAsync(count int32)(TimeSpan, int64, int64) {
    let ch = chan[int32](0)
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    let producer = Task.Run(
        async func() {
            for var i = 0; i < count; i++ {
                await SendOneAsync(ch, i)
            }
            ch.Close()
        }
    )
    var sum int64 = 0
    for var i = 0; i < count; i++ {
        sum = sum + int64(await RecvOneAsync(ch))
    }
    await producer
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

@MethodImpl(MethodImplOptions.NoInlining)
suspend func SendOneSuspend(ch out chan[int32], v int32) {
    ch <- v
}

@MethodImpl(MethodImplOptions.NoInlining)
suspend func RecvOneSuspend(ch in chan[int32]) int32 {
    let (v, _) = <-ch
    return v
}

func MeasureChanCallSuspend(count int32)(TimeSpan, int64, int64) {
    let ch = chan[int32](0)
    let allocBefore = GC.GetTotalAllocatedBytes(precise: true)
    let sw = Stopwatch.StartNew()
    var sum int64 = 0
    scope {
        go {
            for var i = 0; i < count; i++ {
                SendOneSuspend(ch, i)
            }
            ch.Close()
        }
        for var i = 0; i < count; i++ {
            sum = sum + int64(RecvOneSuspend(ch))
        }
    }
    sw.Stop()
    let allocAfter = GC.GetTotalAllocatedBytes(precise: true)
    return (sw.Elapsed, allocAfter - allocBefore, sum)
}

// --- 200k parked receivers: depth 1 and depth 4, async ValueTask vs ADR-0174 suspend func ---

func InitializeParkedSink(count int32) []int64 {
    let sink = [count]int64
    for var i = 0; i < count; i++ {
        sink[i] = BenchConfig.ParkedSinkSentinel
    }
    return sink
}

func ValidateAndChecksumParkedSink(sink []int64) int64 {
    var checksum int64 = 0
    for var i = 0; i < sink.Length; i++ {
        let expected = int64(i) + 1
        let actual = sink[i]
        if actual != expected {
            throw InvalidOperationException(
                "Parked receiver sink mismatch at index " +
                    i.ToString(CultureInfo.InvariantCulture) +
                    ": expected " +
                    expected.ToString(CultureInfo.InvariantCulture) +
                    ", got " +
                    actual.ToString(CultureInfo.InvariantCulture)
            )
        }
        checksum = checksum + actual
    }
    return checksum
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ParkAsyncD1(ch in chan[int32], sink []int64, idx int32) ValueTask {
    let (v, ok) = <-ch
    sink[idx] = if ok {
        int64(v)
    } else {
        int64(idx) + 1
    }
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ParkAsyncD4L3(ch in chan[int32], sink []int64, idx int32) ValueTask {
    await ParkAsyncD1(ch, sink, idx)
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ParkAsyncD4L2(ch in chan[int32], sink []int64, idx int32) ValueTask {
    await ParkAsyncD4L3(ch, sink, idx)
}

@MethodImpl(MethodImplOptions.NoInlining)
async func ParkAsyncD4(ch in chan[int32], sink []int64, idx int32) ValueTask {
    await ParkAsyncD4L2(ch, sink, idx)
}

async func MeasureParkedAsync(depth int32, count int32, measureHeap bool = true)(TimeSpan, int64, int64) {
    let ch = chan[int32](0)
    let sink = InitializeParkedSink(count)
    let tasks = [count]ValueTask
    var heapBefore int64 = 0
    var heapParked int64 = 0
    if measureHeap {
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        heapBefore = GC.GetTotalMemory(forceFullCollection: true)
    }
    let sw = Stopwatch.StartNew()
    if depth == 1 {
        for var i = 0; i < count; i++ {
            tasks[i] = ParkAsyncD1(ch, sink, i)
        }
    } else {
        for var i = 0; i < count; i++ {
            tasks[i] = ParkAsyncD4(ch, sink, i)
        }
    }
    sw.Stop()
    if measureHeap {
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        heapParked = GC.GetTotalMemory(forceFullCollection: true)
    }
    sw.Start()
    ch.Close()
    for var i = 0; i < count; i++ {
        await tasks[i]
    }
    sw.Stop()
    let checksum = ValidateAndChecksumParkedSink(sink)
    return (sw.Elapsed, heapParked - heapBefore, checksum)
}

class ParkCounter {
    public var Entered int32
}

@MethodImpl(MethodImplOptions.NoInlining)
suspend func ParkSuspendD1(ch in chan[int32], sink []int64, idx int32, counter ParkCounter) {
    Interlocked.Increment(&counter.Entered)
    let (v, ok) = <-ch
    sink[idx] = if ok {
        int64(v)
    } else {
        int64(idx) + 1
    }
}

@MethodImpl(MethodImplOptions.NoInlining)
suspend func ParkSuspendD4L3(ch in chan[int32], sink []int64, idx int32, counter ParkCounter) {
    ParkSuspendD1(ch, sink, idx, counter)
}

@MethodImpl(MethodImplOptions.NoInlining)
suspend func ParkSuspendD4L2(ch in chan[int32], sink []int64, idx int32, counter ParkCounter) {
    ParkSuspendD4L3(ch, sink, idx, counter)
}

@MethodImpl(MethodImplOptions.NoInlining)
suspend func ParkSuspendD4(ch in chan[int32], sink []int64, idx int32, counter ParkCounter) {
    ParkSuspendD4L2(ch, sink, idx, counter)
}

func MeasureParkedSuspend(depth int32, count int32, measureHeap bool = true)(TimeSpan, int64, int64) {
    let ch = chan[int32](0)
    let sink = InitializeParkedSink(count)
    let counter = ParkCounter{}
    var heapBefore int64 = 0
    var heapParked int64 = 0
    if measureHeap {
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        heapBefore = GC.GetTotalMemory(forceFullCollection: true)
    }
    let sw = Stopwatch.StartNew()
    scope {
        if depth == 1 {
            for var i = 0; i < count; i++ {
                let idx = i
                go ParkSuspendD1(ch, sink, idx, counter)
            }
        } else {
            for var i = 0; i < count; i++ {
                let idx = i
                go ParkSuspendD4(ch, sink, idx, counter)
            }
        }
        while Volatile.Read(&counter.Entered) < count {
            Thread.Yield()
        }
        sw.Stop()
        if measureHeap {
            Thread.Sleep(50)
            GC.Collect()
            GC.WaitForPendingFinalizers()
            GC.Collect()
            heapParked = GC.GetTotalMemory(forceFullCollection: true)
        }
        sw.Start()
        ch.Close()
    }
    sw.Stop()
    let checksum = ValidateAndChecksumParkedSink(sink)
    return (sw.Elapsed, heapParked - heapBefore, checksum)
}

func InspectSelfMetadata(dllPath string) {
    using let stream = File.OpenRead(dllPath)
    using let pe = PEReader(stream)
    let reader = pe.GetMetadataReader()
    var stateMachines = 0
    var runtimeAsyncMethods = 0
    var totalTypes = 0
    var totalMethods = 0
    for typeHandle in reader.TypeDefinitions {
        totalTypes++
        let typeDef = reader.GetTypeDefinition(typeHandle)
        let name = reader.GetString(typeDef.Name)
        if name.Contains(">d__", StringComparison.Ordinal) {
            stateMachines++
        }
    }
    for methodHandle in reader.MethodDefinitions {
        totalMethods++
        let methodDef = reader.GetMethodDefinition(methodHandle)
        if (int32(methodDef.ImplAttributes) & 0x2000) != 0 {
            runtimeAsyncMethods++
        }
    }
    Console.WriteLine(
        "metadata types " +
            totalTypes.ToString(CultureInfo.InvariantCulture) +
            " methods " +
            totalMethods.ToString(CultureInfo.InvariantCulture) +
            " state_machines " +
            stateMachines.ToString(CultureInfo.InvariantCulture) +
            " runtime_async_methods " +
            runtimeAsyncMethods.ToString(CultureInfo.InvariantCulture)
    )
}

func Report(name string, elapsed TimeSpan, bytes int64, count int32, checksum int64) {
    let nsPerOp = elapsed.TotalNanoseconds / float64(count)
    let bytesPerOp = float64(bytes) / float64(count)
    Console.WriteLine(
        name +
            " ns_per_op " +
            nsPerOp.ToString("F2", CultureInfo.InvariantCulture) +
            " bytes_per_op " +
            bytesPerOp.ToString("F1", CultureInfo.InvariantCulture) +
            " ms " +
            elapsed.TotalMilliseconds.ToString("F1", CultureInfo.InvariantCulture) +
            " checksum " +
            checksum.ToString(CultureInfo.InvariantCulture)
    )
}

async func Warmup(scenario string) {
    for var r = 0; r < BenchConfig.WarmupRounds; r++ {
        switch scenario {
            case "task-chain-sync" {
                let _ = await MeasureTaskChainSync(BenchConfig.WarmupSyncOps)
            }
            case "valuetask-chain-sync" {
                let _ = await MeasureValueTaskChainSync(BenchConfig.WarmupSyncOps)
            }
            case "task-chain-yield" {
                let _ = await MeasureTaskChainYield(BenchConfig.WarmupYieldOps)
            }
            case "valuetask-chain-yield" {
                let _ = await MeasureValueTaskChainYield(BenchConfig.WarmupYieldOps)
            }
            case "task-chain-tcs" {
                let _ = await MeasureTaskChainTcs(BenchConfig.WarmupYieldOps)
            }
            case "chan-buf64-async" {
                let _ = await MeasureChanAsync(64, BenchConfig.WarmupChanOps)
            }
            case "chan-buf64-suspend" {
                let _ = MeasureChanSuspend(64, BenchConfig.WarmupChanOps)
            }
            case "chan-rendezvous-async" {
                let _ = await MeasureChanAsync(0, BenchConfig.WarmupYieldOps)
            }
            case "chan-rendezvous-suspend" {
                let _ = MeasureChanSuspend(0, BenchConfig.WarmupYieldOps)
            }
            case "chan-call-rendezvous-async" {
                let _ = await MeasureChanCallAsync(BenchConfig.WarmupYieldOps)
            }
            case "chan-call-rendezvous-suspend" {
                let _ = MeasureChanCallSuspend(BenchConfig.WarmupYieldOps)
            }
            case "parked-200k-d1-async" {
                let _ = await MeasureParkedAsync(1, BenchConfig.WarmupParkedOps, measureHeap: false)
            }
            case "parked-200k-d4-async" {
                let _ = await MeasureParkedAsync(4, BenchConfig.WarmupParkedOps, measureHeap: false)
            }
            case "parked-200k-d1-suspend" {
                let _ = MeasureParkedSuspend(1, BenchConfig.WarmupParkedOps, measureHeap: false)
            }
            case "parked-200k-d4-suspend" {
                let _ = MeasureParkedSuspend(4, BenchConfig.WarmupParkedOps, measureHeap: false)
            }
        }
    }
    Thread.Sleep(50)
}

async func RunOne(scenario string) {
    await Warmup(scenario)
    switch scenario {
        case "task-chain-sync" {
            let (e, b, c) = await MeasureTaskChainSync(BenchConfig.SyncChainOps)
            Report(scenario, e, b, BenchConfig.SyncChainOps, c)
        }
        case "valuetask-chain-sync" {
            let (e, b, c) = await MeasureValueTaskChainSync(BenchConfig.SyncChainOps)
            Report(scenario, e, b, BenchConfig.SyncChainOps, c)
        }
        case "task-chain-yield" {
            let (e, b, c) = await MeasureTaskChainYield(BenchConfig.YieldChainOps)
            Report(scenario, e, b, BenchConfig.YieldChainOps, c)
        }
        case "valuetask-chain-yield" {
            let (e, b, c) = await MeasureValueTaskChainYield(BenchConfig.YieldChainOps)
            Report(scenario, e, b, BenchConfig.YieldChainOps, c)
        }
        case "task-chain-tcs" {
            let (e, b, c) = await MeasureTaskChainTcs(BenchConfig.TcsChainOps)
            Report(scenario, e, b, BenchConfig.TcsChainOps, c)
        }
        case "chan-buf64-async" {
            let (e, b, c) = await MeasureChanAsync(64, BenchConfig.ChanBufOps)
            Report(scenario, e, b, BenchConfig.ChanBufOps, c)
        }
        case "chan-buf64-suspend" {
            let (e, b, c) = MeasureChanSuspend(64, BenchConfig.ChanBufOps)
            Report(scenario, e, b, BenchConfig.ChanBufOps, c)
        }
        case "chan-rendezvous-async" {
            let (e, b, c) = await MeasureChanAsync(0, BenchConfig.ChanRendezvousOps)
            Report(scenario, e, b, BenchConfig.ChanRendezvousOps, c)
        }
        case "chan-rendezvous-suspend" {
            let (e, b, c) = MeasureChanSuspend(0, BenchConfig.ChanRendezvousOps)
            Report(scenario, e, b, BenchConfig.ChanRendezvousOps, c)
        }
        case "chan-call-rendezvous-async" {
            let (e, b, c) = await MeasureChanCallAsync(BenchConfig.ChanRendezvousOps)
            Report(scenario, e, b, BenchConfig.ChanRendezvousOps, c)
        }
        case "chan-call-rendezvous-suspend" {
            let (e, b, c) = MeasureChanCallSuspend(BenchConfig.ChanRendezvousOps)
            Report(scenario, e, b, BenchConfig.ChanRendezvousOps, c)
        }
        case "parked-200k-d1-async" {
            let (e, b, c) = await MeasureParkedAsync(1, BenchConfig.ParkedCount)
            Report(scenario, e, b, BenchConfig.ParkedCount, c)
        }
        case "parked-200k-d4-async" {
            let (e, b, c) = await MeasureParkedAsync(4, BenchConfig.ParkedCount)
            Report(scenario, e, b, BenchConfig.ParkedCount, c)
        }
        case "parked-200k-d1-suspend" {
            let (e, b, c) = MeasureParkedSuspend(1, BenchConfig.ParkedCount)
            Report(scenario, e, b, BenchConfig.ParkedCount, c)
        }
        case "parked-200k-d4-suspend" {
            let (e, b, c) = MeasureParkedSuspend(4, BenchConfig.ParkedCount)
            Report(scenario, e, b, BenchConfig.ParkedCount, c)
        }
        default {
            Console.Error.WriteLine("Unknown scenario: " + scenario)
        }
    }
}

public async func Main(args []string) int32 {
    if args.Length == 2 && args[0] == "--inspect" {
        InspectSelfMetadata(args[1])
        return 0
    }
    Console.WriteLine(
        "runtime " +
            Environment.Version.ToString() +
            " cores " +
            Environment.ProcessorCount.ToString(CultureInfo.InvariantCulture)
    )
    let selected = if args.Length > 0 {
        args
    } else {
        []string{
            "task-chain-sync",
            "valuetask-chain-sync",
            "task-chain-yield",
            "valuetask-chain-yield",
            "task-chain-tcs",
            "chan-buf64-async",
            "chan-buf64-suspend",
            "chan-rendezvous-async",
            "chan-rendezvous-suspend",
            "parked-200k-d1-async",
            "parked-200k-d4-async",
            "parked-200k-d1-suspend",
            "parked-200k-d4-suspend"
        }
    }
    for s in selected {
        await RunOne(s)
    }
    return 0
}
