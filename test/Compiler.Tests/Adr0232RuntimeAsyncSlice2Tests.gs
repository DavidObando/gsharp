// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Lowering.Async
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text
import Xunit

/// End-to-end verification tests for ADR-0232 Slice 2 (#6355):
/// full Runtime Async lowering parity, by-value struct receiver snapshots,
/// closures and local functions, generics, virtual/interface dispatch, base calls,
/// channels/select/scope, and Portable PDB verification.
@Collection("ConsoleCapture")
public class Adr0232RuntimeAsyncSlice2Tests {
    private const MethodImplAsyncFlag int32 = 0x2000

    @Fact
    func TryCatchFinallyUsingAwaitUsingDefer_LiftHandlerAwaitsAndPreserveOrder_AndExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Slice2.Exh

import System
import System.Collections.Generic
import System.Text
import System.Threading.Tasks

class SyncResource : IDisposable {
    private let log StringBuilder
    private let tag string

    public init(log StringBuilder, tag string) {
        this.log = log
        this.tag = tag
    }

    public func Dispose() {
        this.log.Append("sync-disp:" + this.tag + ";")
    }
}

class AsyncResource : IAsyncDisposable {
    private let log StringBuilder
    private let tag string

    public init(log StringBuilder, tag string) {
        this.log = log
        this.tag = tag
    }

    public async func DisposeAsync() ValueTask {
        await Task.Yield()
        this.log.Append("async-disp:" + this.tag + ";")
    }
}

async func ReturnInsideTryWithSyncFinallyAsync(log StringBuilder, fail bool) int32 {
    try {
        await Task.Yield()
        if fail {
            throw InvalidOperationException("boom")
        }
        return 41
    } finally {
        log.Append("sync-fin;")
    }
}

async func ReturnVoidInsideTryAsync(log StringBuilder) {
    try {
        await Task.Yield()
        log.Append("void-try;")
        return
    } finally {
        log.Append("void-fin;")
    }
}

async func ValueTaskReturnInsideTryAsync(log StringBuilder) ValueTask[int32] {
    try {
        await Task.Yield()
        return 7
    } finally {
        log.Append("vt-fin;")
    }
}

async func AwaitInCatchWithSyncFinallyAsync(log StringBuilder) int32 {
    try {
        await Task.Yield()
        throw InvalidOperationException("caught")
    } catch (ex InvalidOperationException) {
        await Task.Yield()
        log.Append("catch:" + ex.Message + ";")
        return 19
    } finally {
        log.Append("after-catch-fin;")
    }
}

async func AwaitInFinallyWithEarlyReturnAsync(log StringBuilder) int32 {
    try {
        await Task.Yield()
        log.Append("try-ret;")
        return 23
    } finally {
        await Task.Yield()
        log.Append("async-fin;")
    }
}

func RecordDefer(log StringBuilder) {
    log.Append("defer;")
}

async func UsingAwaitUsingAndDeferAsync(log StringBuilder) int32 {
    defer RecordDefer(log)
    using let s = SyncResource(log, "s1")
    await using let a = AsyncResource(log, "a1")
    await Task.Yield()
    log.Append("body;")
    return 5
}

public async func Main() int32 {
    let log = StringBuilder()
    let r1 = await ReturnInsideTryWithSyncFinallyAsync(log, false)
    var caughtBoom = false
    try {
        await ReturnInsideTryWithSyncFinallyAsync(log, true)
    } catch (InvalidOperationException) {
        caughtBoom = true
    }
    await ReturnVoidInsideTryAsync(log)
    let r2 = await ValueTaskReturnInsideTryAsync(log)
    let r3 = await AwaitInCatchWithSyncFinallyAsync(log)
    let r4 = await AwaitInFinallyWithEarlyReturnAsync(log)
    let r5 = await UsingAwaitUsingAndDeferAsync(log)
    Console.WriteLine("$r1,$caughtBoom,$r2,$r3,$r4,$r5|" + log.ToString())
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.Exh.dll", "Exh.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "AsyncResource", "DisposeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ReturnInsideTryWithSyncFinallyAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ReturnVoidInsideTryAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ValueTaskReturnInsideTryAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "AwaitInCatchWithSyncFinallyAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "AwaitInFinallyWithEarlyReturnAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "UsingAwaitUsingAndDeferAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "System.Runtime.CompilerServices.AsyncStateMachineAttribute"))

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "DisposeAsync|ReturnInsideTryWithSyncFinallyAsync|ReturnVoidInsideTryAsync|ValueTaskReturnInsideTryAsync|AwaitInCatchWithSyncFinallyAsync|AwaitInFinallyWithEarlyReturnAsync|UsingAwaitUsingAndDeferAsync|\\.Main$"
        )

        let expectedLog = "sync-fin;sync-fin;void-try;void-fin;vt-fin;catch:caught;after-catch-fin;try-ret;async-fin;body;async-disp:a1;sync-disp:s1;defer;"
        Assert.Equal("41,True,7,19,23,5|" + expectedLog + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))

        // Verify native CLR try/finally is preserved (no ExceptionDispatchInfo lift) when finally has no await.
        let syncOnlySource = `package Probe.Slice2.NativeFinally

import System.Threading.Tasks

public async func SyncFinallyOnlyAsync() int32 {
    var x = 0
    try {
        await Task.Yield()
        x = 10
        return x
    } finally {
        x = x + 1
    }
}`
        let libPath = work.CompileLibrary(
            "Probe.Slice2.NativeFinally.dll",
            "NativeFinally.gs",
            syncOnlySource,
            runtimeAsync: true
        )
        AssertHasRuntimeAsyncFlag(libPath, "<Program>", "SyncFinallyOnlyAsync", expected: true)
        Assert.DoesNotContain(
            "System.Runtime.ExceptionServices.ExceptionDispatchInfo::Capture",
            MemberRefNames(libPath)
        )
    }

    @Fact
    func CompoundExpressionAwaits_PreserveEvalOrderAndDirectTwoCallAdjacency_AndExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Slice2.Compound

import System
import System.Text
import System.Threading.Tasks

struct Acc {
    public var Seed int32

    public func Combine(a int32, b int32) int32 {
        return this.Seed + a * 10 + b
    }
}

async func StepAsync(log StringBuilder, tag string, value int32) int32 {
    await Task.Yield()
    log.Append(tag)
    return value
}

async func AddAsync(a int32, b int32) int32 {
    await Task.Yield()
    return a + b
}

async func BoolAsync(log StringBuilder, tag string, value bool) bool {
    await Task.Yield()
    log.Append(tag)
    return value
}

async func NullStrAsync(log StringBuilder, tag string, value string?) string? {
    await Task.Yield()
    log.Append(tag)
    return value
}

async func DirectAdjacencyAsync(log StringBuilder) int32 {
    let first = await StepAsync(log, "D1,", 10)
    return await AddAsync(first, 5)
}

async func CompoundAllAsync(log StringBuilder) int32 {
    let sum = await StepAsync(log, "A,", 2) + await StepAsync(log, "B,", 3)
    var acc = Acc{Seed: 100}
    let fromStruct = acc.Combine(
        await StepAsync(log, "C,", 4),
        {
            let x = await StepAsync(log, "D,", 5)
            x + 1
        }
    )
    let sc1 = await BoolAsync(log, "E,", false) && await BoolAsync(log, "SKIP1,", true)
    let sc2 = await BoolAsync(log, "F,", true) || await BoolAsync(log, "SKIP2,", false)
    let cond = if sc2 && !sc1 {
        await StepAsync(log, "G,", 7)
    } else {
        await StepAsync(log, "SKIP3,", 999)
    }
    let coal = await NullStrAsync(log, "H,", nil) ?? await NullStrAsync(log, "I,", "ok")
    let nested = await AddAsync(await StepAsync(log, "J,", 8), await StepAsync(log, "K,", 9))
    let adj = await DirectAdjacencyAsync(log)
    if coal == "ok" {
        return sum + fromStruct + cond + nested + adj
    }
    return -1
}

public async func Main() int32 {
    let log = StringBuilder()
    let total = await CompoundAllAsync(log)
    Console.WriteLine("$total|" + log.ToString())
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.Compound.dll", "Compound.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "DirectAdjacencyAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "CompoundAllAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "System.Runtime.CompilerServices.AsyncStateMachineAttribute"))

        // Verify direct two-call adjacency in DirectAdjacencyAsync:
        // call StepAsync immediately followed by call AsyncHelpers::Await,
        // and call AddAsync immediately followed by call AsyncHelpers::Await.
        let calls = AdjacentCallPairsInMethod(appPath, "<Program>", "DirectAdjacencyAsync")
        Assert.Contains(("StepAsync", "AsyncHelpers::Await"), calls)
        Assert.Contains(("AddAsync", "AsyncHelpers::Await"), calls)

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "StepAsync|AddAsync|BoolAsync|NullStrAsync|DirectAdjacencyAsync|CompoundAllAsync|\\.Main$"
        )

        // sum=5, fromStruct=100+40+6=146, cond=7, nested=17, adj=15 => total=190
        Assert.Equal("190|A,B,C,D,E,F,G,H,I,J,K,D1," + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func RefAndByRefLocals_HoistedAcrossAwait_AndFixedBeforeAwait_ExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Slice2.RefHoist

import System
import System.Threading.Tasks

async func AddressOfAndReseatAcrossAwaitAsync() int32 {
    var a = 10
    var b = 20
    var p = &a
    await Task.Yield()
    *p = *p + 5
    p = &b
    await Task.Yield()
    *p = *p + 7
    return a + b
}

async func ArrayElementRefWithSideEffectIndexAsync() int32 {
    let arr = []int32{100, 200, 300}
    var idxCalls = 0
    let pickIndex = () -> {
        idxCalls = idxCalls + 1
        return 1
    }
    var elem = &arr[pickIndex()]
    await Task.Yield()
    *elem = *elem + 50
    return arr[1] + idxCalls * 1000
}

unsafe async func FixedBeforeAwaitAsync() int32 {
    let arr = []int32{3, 4, 5}
    var sum = 0
    fixed ptr *int32 = arr {
        sum = *ptr + *(ptr + 1) + *(ptr + 2)
    }
    await Task.Yield()
    return sum
}

public async func Main() int32 {
    let r1 = await AddressOfAndReseatAcrossAwaitAsync()
    let r2 = await ArrayElementRefWithSideEffectIndexAsync()
    let r3 = await FixedBeforeAwaitAsync()
    Console.WriteLine("$r1,$r2,$r3")
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.RefHoist.dll", "RefHoist.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "AddressOfAndReseatAcrossAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ArrayElementRefWithSideEffectIndexAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "FixedBeforeAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))

        // Verify safe ref-hoisting methods strictly with IlVerifier (unsafe fixed pointer IL is unverifiable by design).
        let safeSource = `package Probe.Slice2.RefHoistSafe

import System
import System.Threading.Tasks

async func AddressOfAndReseatAcrossAwaitAsync() int32 {
    var a = 10
    var b = 20
    var p = &a
    await Task.Yield()
    *p = *p + 5
    p = &b
    await Task.Yield()
    *p = *p + 7
    return a + b
}

async func ArrayElementRefWithSideEffectIndexAsync() int32 {
    let arr = []int32{100, 200, 300}
    var idxCalls = 0
    let pickIndex = () -> {
        idxCalls = idxCalls + 1
        return 1
    }
    var elem = &arr[pickIndex()]
    await Task.Yield()
    *elem = *elem + 50
    return arr[1] + idxCalls * 1000
}

public async func Main() int32 {
    let r1 = await AddressOfAndReseatAcrossAwaitAsync()
    let r2 = await ArrayElementRefWithSideEffectIndexAsync()
    Console.WriteLine("$r1,$r2")
    return 0
}`
        let safePath = work.CompileApp(
            "Probe.Slice2.RefHoistSafe.dll",
            "RefHoistSafe.gs",
            safeSource,
            runtimeAsync: true
        )
        AssertHasRuntimeAsyncFlag(safePath, "<Program>", "AddressOfAndReseatAcrossAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(safePath, "<Program>", "ArrayElementRefWithSideEffectIndexAsync", expected: true)
        AssertHasRuntimeAsyncFlag(safePath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(safePath))
        IlVerifier.Verify(
            safePath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "AddressOfAndReseatAcrossAwaitAsync|ArrayElementRefWithSideEffectIndexAsync|\\.Main$"
        )

        // r1 = 15 + 27 = 42; r2 = 250 + 1000 = 1250; r3 = 12 (live .NET 11 proves fixed-before-await works)
        Assert.Equal("42,1250,12" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))

        // Confirm RefStructAsyncLivenessAnalyzer still rejects ref struct locals spanning await with GS0219.
        let refStructFail = `package Probe.Slice2.RefStructFail

import System
import System.Threading.Tasks

async func BadAsync() int32 {
    let s = Span[int32]([]int32{1, 2})
    await Task.Yield()
    return s.Length
}`
        let (exitCode, output) = work.TryCompile(
            "Probe.Slice2.RefStructFail.dll",
            "RefStructFail.gs",
            refStructFail,
            "/target:library",
            runtimeAsync: true
        )
        Assert.NotEqual(0, exitCode)
        Assert.Contains("GS0219", output)
    }

    @Fact
    func ChannelSelectScopeAndAsyncLet_InRuntimeAsyncFunc_ExecuteOnNet11() {
        using let work = Workspace()
        let channelsRuntime = Path.Combine(AppContext.BaseDirectory, "Gsharp.Runtime.Channels.dll")
        Assert.True(File.Exists(channelsRuntime), "Missing Gsharp.Runtime.Channels.dll at $channelsRuntime")
        let localChannels = Path.Combine(work.Root, "Gsharp.Runtime.Channels.dll")
        File.Copy(channelsRuntime, localChannels, overwrite: true)

        let source = `package Probe.Slice2.Channels

import System
import System.Threading.Tasks

async func ProduceAsync(ch chan[int32]) {
    await Task.Yield()
    ch <- 10
    await Task.Yield()
    ch <- 20
    ch.Close()
}

async func ConsumeChannelAndSelectAsync() int32 {
    let ch = chan[int32](1)
    let producer = ProduceAsync(ch)
    let first = <-ch
    let (second, ok2) = <-ch
    let (_, ok3) = <-ch
    await producer

    let left = chan[int32](1)
    let right = chan[int32](1)
    right <- 7
    var picked = 0
    select {
        case let v = <-left {
            picked = v
        }
        case let v = <-right {
            picked = v
        }
    }

    var scopedSum = 0
    scope {
        async let x = Task.Run(() -> 3)
        async let y = Task.Run(() -> 4)
        scopedSum = await x + await y
    }

    if ok2 && !ok3 {
        return first + second + picked + scopedSum
    }
    return -1
}

public async func Main() int32 {
    let r = await ConsumeChannelAndSelectAsync()
    Console.WriteLine(r)
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.Slice2.Channels.dll",
            "Channels.gs",
            source,
            runtimeAsync: true,
            extraReferences: []string{localChannels}
        )
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ProduceAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ConsumeChannelAndSelectAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))

        IlVerifier.Verify(
            appPath,
            []string{localChannels},
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "ProduceAsync|ConsumeChannelAndSelectAsync|\\.Main$"
        )

        // 10 + 20 + 7 + 7 = 44
        Assert.Equal("44" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func StructInstanceMethods_NonGenericAndGeneric_SnapshotThisByValueBeforeAndAfterAwait_AndDoNotMutateCaller() {
        using let work = Workspace()
        let source = `package Probe.Slice2.Structs

import System
import System.Threading.Tasks

struct Counter {
    public var Value int32

    public async func MutateBeforeAndAfterAwaitAsync(gate Task) int32 {
        this.Value = this.Value + 10
        let before = this.Value
        await gate
        let after = this.Value
        this.Value = this.Value + 100
        return before * 1000 + after * 10 + (this.Value - after)
    }

    public async func MutateBeforeSyncReturnAsync() int32 {
        this.Value = 999
        return this.Value
    }

    public async func MutateViaHelperCallAsync() int32 {
        this.AddInPlace(70)
        await Task.Yield()
        this.AddInPlace(2)
        return this.Value
    }

    private func AddInPlace(delta int32) {
        this.Value = this.Value + delta
    }

    public async func MutateViaRefFieldAcrossAwaitAsync() int32 {
        var p = &this.Value
        *p = *p + 5
        await Task.Yield()
        *p = *p + 6
        return this.Value
    }

    public async func CaptureThisInLambdaAsync() int32 {
        this.Value = this.Value + 3
        let read = () -> this.Value
        await Task.Yield()
        return read()
    }
}

struct Box[T] {
    public var Item T
    public var Tag int32

    public async func SwapAndReadAsync(replacement T) (Item T, Tag int32) {
        this.Item = replacement
        this.Tag = this.Tag + 1
        await Task.Yield()
        return (this.Item, this.Tag)
    }
}

public async func Main() int32 {
    let tcs = TaskCompletionSource[int32]()
    var c = Counter{Value: 5}
    // Start async call: pre-await mutation runs immediately before first suspension.
    let pending = c.MutateBeforeAndAfterAwaitAsync(tcs.Task)
    let callerBeforeResume = c.Value
    tcs.SetResult(0)
    let r1 = await pending
    let callerAfterResume = c.Value

    let r2 = await c.MutateBeforeSyncReturnAsync()
    let callerAfterSync = c.Value

    let r3 = await c.MutateViaHelperCallAsync()
    let callerAfterHelper = c.Value

    let r4 = await c.MutateViaRefFieldAcrossAwaitAsync()
    let callerAfterRef = c.Value

    let r5 = await c.CaptureThisInLambdaAsync()
    let callerAfterLambda = c.Value

    var bi = Box[int32]{Item: 10, Tag: 1}
    let (biItem, biTag) = await bi.SwapAndReadAsync(99)

    var bs = Box[string]{Item: "orig", Tag: 2}
    let (bsItem, bsTag) = await bs.SwapAndReadAsync("next")

    Console.WriteLine("$r1:$callerBeforeResume:$callerAfterResume|$r2:$callerAfterSync|$r3:$callerAfterHelper|$r4:$callerAfterRef|$r5:$callerAfterLambda|$biItem,$biTag,${bi.Item},${bi.Tag}|$bsItem,$bsTag,${bs.Item},${bs.Tag}")
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.Structs.dll", "Structs.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "Counter", "MutateBeforeAndAfterAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Counter", "MutateBeforeSyncReturnAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Counter", "MutateViaHelperCallAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Counter", "MutateViaRefFieldAcrossAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Counter", "CaptureThisInLambdaAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Box`1", "SwapAndReadAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "System.Runtime.CompilerServices.AsyncStateMachineAttribute"))

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "MutateBeforeAndAfterAwaitAsync|MutateBeforeSyncReturnAsync|MutateViaHelperCallAsync|MutateViaRefFieldAcrossAwaitAsync|CaptureThisInLambdaAsync|SwapAndReadAsync|\\.Main$"
        )

        // r1: before=15, after=15, delta=100 => 15000 + 150 + 100 = 15250; caller stays 5 throughout.
        // r2=999 (caller 5); r3=77 (caller 5); r4=16 (caller 5); r5=8 (caller 5).
        // bi: (99, 2), caller stays (10, 1); bs: ("next", 3), caller stays ("orig", 2).
        Assert.Equal(
            "15250:5:5|999:5|77:5|16:5|8:5|99,2,10,1|next,3,orig,2" + Environment.NewLine,
            work.Run(appPath, expectedExitCode: 0)
        )
    }

    @Fact
    func AsyncLambdasAndLocalFunctions_CapturingNonCapturingAndGeneric_EmitRuntimeAsyncWithoutStateMachines() {
        using let work = Workspace()
        let source = `package Probe.Slice2.Lambdas

import System
import System.Threading.Tasks

class GenericHost[T] {
    private let item T

    public init(item T) {
        this.item = item
    }

    public async func RunNestedAsync(prefix string) string {
        let nonCap = async func () string {
            await Task.Yield()
            return "nc"
        }
        let cap = async func () string {
            await Task.Yield()
            return prefix + ":" + (this.item?.ToString() ?? "")
        }
        let a = await nonCap()
        let b = await cap()
        return a + "|" + b
    }
}

async func TopLevelLambdaAndLocalHostAsync() string {
    let topNonCap = async func (x int32) int32 {
        await Task.Yield()
        return x * 2
    }
    var captured = 10
    let capturing = async func (delta int32) int32 {
        try {
            let v = await Task.FromResult(captured) + await Task.FromResult(delta)
            captured = v
            return v
        } catch (Exception) {
            return -1
        }
    }
    let localVt = async func (v int32) ValueTask[int32] {
        await Task.Yield()
        return v + 1
    }
    let LocalNonCapAsync = async func (n int32) int32 {
        await Task.Yield()
        return n + 5
    }
    let LocalCapAsync = async func (n int32) int32 {
        await Task.Yield()
        return captured + n
    }
    let LocalGenericAsync[U] = async func (value U) U {
        await Task.Yield()
        return value
    }

    let r1 = await topNonCap(6)
    let r2 = await capturing(4)
    let r3 = await localVt(9)
    let r4 = await LocalNonCapAsync(3)
    let r5 = await LocalCapAsync(2)
    let r6 = await LocalGenericAsync[string]("gen")
    let host = GenericHost[int32](42)
    let r7 = await host.RunNestedAsync("p")
    return "$r1,$r2,$captured,$r3,$r4,$r5,$r6,$r7"
}

public async func Main() int32 {
    let res = await TopLevelLambdaAndLocalHostAsync()
    Console.WriteLine(res)
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.Lambdas.dll", "Lambdas.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "GenericHost`1", "RunNestedAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "TopLevelLambdaAndLocalHostAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        // Zero ADR-0023 state-machine structs anywhere in the assembly — every lambda & local function is Runtime Async.
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "System.Runtime.CompilerServices.AsyncStateMachineAttribute"))

        let asyncMethods = RuntimeAsyncMethodFullNames(appPath)
        Assert.True(
            asyncMethods.Count >= 9,
            "Expected >= 9 Runtime Async methods (hosts + lambdas + local functions), got ${asyncMethods.Count}."
        )
        Assert.Contains(asyncMethods, (name string) -> name.Contains("Invoke"))

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "RunNestedAsync|TopLevelLambdaAndLocalHostAsync|\\.Main$|Invoke|lambda|Local"
        )

        // r1=12, r2=14, captured=14, r3=10, r4=8, r5=16, r6=gen, r7=nc|p:42
        Assert.Equal("12,14,14,10,8,16,gen,nc|p:42" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))

        // Verify an async void lambda still falls back cleanly while sibling Task lambdas use Runtime Async.
        let mixedLambdaSource = `package Probe.Slice2.MixedLambda

import System
import System.Threading.Tasks

public async func Main() int32 {
    let tcs = TaskCompletionSource[int32]()
    let fire Action = async func () void {
        await Task.Yield()
        tcs.SetResult(31)
    }
    let workFunc = async func () int32 {
        await Task.Yield()
        return 11
    }
    fire()
    let a = await tcs.Task
    let b = await workFunc()
    Console.WriteLine(a + b)
    return 0
}`
        let mixedPath = work.CompileApp(
            "Probe.Slice2.MixedLambda.dll",
            "MixedLambda.gs",
            mixedLambdaSource,
            runtimeAsync: true
        )
        AssertHasRuntimeAsyncFlag(mixedPath, "<Program>", "Main", expected: true)
        Assert.NotEmpty(StateMachineTypeNames(mixedPath))
        Assert.Equal("42" + Environment.NewLine, work.Run(mixedPath, expectedExitCode: 0))
    }

    @Fact
    func VirtualOverrideDimExplicitInterfaceBaseCallsAndDelegates_MixedHierarchies_EmitRuntimeAsyncWithoutBaseForwarders() {
        using let work = Workspace()
        let source = `package Probe.Slice2.Hierarchy

import System
import System.Runtime.CompilerServices
import System.Threading.Tasks

async func DefaultWorkHelperAsync(worker IWorker, x int32) int32 {
    let inner = await worker.AbstractWorkAsync(x)
    return inner + 100
}

async func StaticWorkHelperAsync(x int32) int32 {
    await Task.Yield()
    return x * 3
}

interface IWorker {
    func AbstractWorkAsync(x int32) Task[int32];

    func DefaultWorkAsync(x int32) Task[int32] {
        return DefaultWorkHelperAsync(this, x)
    }

    shared {
        func StaticWorkAsync(x int32) Task[int32] {
            return StaticWorkHelperAsync(x)
        }
    }
}

interface IExplicit {
    func ExplicitAsync(x int32) Task[int32];
}

open class BaseWorker : IWorker, IExplicit {
    public open async func AbstractWorkAsync(x int32) int32 {
        await Task.Yield()
        return x + 1
    }

    public open async func ComputeAsync(x int32) int32 {
        await Task.Yield()
        return x + 10
    }

    @MethodImpl(MethodImplOptions.Synchronized)
    public open async func SyncBaseAsync(x int32) int32 {
        await Task.Yield()
        return x + 50
    }

    async func (IExplicit) ExplicitAsync(x int32) int32 {
        await Task.Yield()
        return x + 200
    }
}

class DirectBaseCallDerived : BaseWorker {
    public override async func ComputeAsync(x int32) int32 {
        let baseVal = await base.ComputeAsync(x)
        return baseVal + 2
    }

    public override async func SyncBaseAsync(x int32) int32 {
        let baseVal = await base.SyncBaseAsync(x)
        return baseVal + 3
    }
}

class LambdaBaseCallDerived : BaseWorker {
    public override async func ComputeAsync(x int32) int32 {
        let f = async func () int32 {
            return await base.ComputeAsync(x)
        }
        return await f() + 4
    }
}

class SyncFallbackDerived : BaseWorker {
    @MethodImpl(MethodImplOptions.Synchronized)
    public override async func ComputeAsync(x int32) int32 {
        let baseVal = await base.ComputeAsync(x)
        return baseVal + 5
    }
}

async func CallStaticIfaceAsync[T IWorker](x int32) int32 {
    return await T.StaticWorkAsync(x)
}

public async func Main() int32 {
    let direct BaseWorker = DirectBaseCallDerived{}
    let r1 = await direct.ComputeAsync(5)
    let r2 = await direct.SyncBaseAsync(5)

    let lam BaseWorker = LambdaBaseCallDerived{}
    let r3 = await lam.ComputeAsync(5)

    let fb BaseWorker = SyncFallbackDerived{}
    let r4 = await fb.ComputeAsync(5)

    let worker IWorker = direct
    let r5 = await worker.DefaultWorkAsync(5)
    let exp IExplicit = direct
    let r6 = await exp.ExplicitAsync(5)
    let r7 = await CallStaticIfaceAsync[DirectBaseCallDerived](4)

    let del Func[int32, Task[int32]] = direct.ComputeAsync
    let r8 = await del(6)

    Console.WriteLine("$r1,$r2,$r3,$r4,$r5,$r6,$r7,$r8")
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.Hierarchy.dll", "Hierarchy.gs", source, runtimeAsync: true)

        // Abstract interface slot must NOT carry MethodImplAttributes.Async; concrete implementations DO.
        AssertHasRuntimeAsyncFlag(appPath, "IWorker", "AbstractWorkAsync", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "BaseWorker", "AbstractWorkAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "BaseWorker", "ComputeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "BaseWorker", "SyncBaseAsync", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "DirectBaseCallDerived", "ComputeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "DirectBaseCallDerived", "SyncBaseAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "LambdaBaseCallDerived", "ComputeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "SyncFallbackDerived", "ComputeAsync", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "CallStaticIfaceAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)

        // DirectBaseCallDerived has direct `base.` calls inside Runtime Async overrides -> ZERO `<>n__` forwarders!
        let directMethods = MethodNamesOfType(appPath, "DirectBaseCallDerived")
        Assert.DoesNotContain(directMethods, (name string) -> name.StartsWith("<>n__", StringComparison.Ordinal))

        // LambdaBaseCallDerived calls `base.` inside a nested lambda -> MUST still emit a `<>n__` forwarder!
        let lambdaDerivedMethods = MethodNamesOfType(appPath, "LambdaBaseCallDerived")
        Assert.Contains(lambdaDerivedMethods, (name string) -> name.StartsWith("<>n__", StringComparison.Ordinal))

        // Explicit interface implementation on BaseWorker carries MethodImplAttributes.Async.
        let explicitImplMethod = MethodNamesOfType(appPath, "BaseWorker").Single(
            (name string) -> name.EndsWith("ExplicitAsync", StringComparison.Ordinal)
        )
        AssertHasRuntimeAsyncFlag(appPath, "BaseWorker", explicitImplMethod, expected: true)

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "DefaultWorkHelperAsync|StaticWorkHelperAsync|AbstractWorkAsync|ComputeAsync|SyncBaseAsync|ExplicitAsync|CallStaticIfaceAsync|Invoke|\\.Main$"
        )

        // r1=17, r2=58, r3=19, r4=20, r5=106, r6=205, r7=12, r8=18
        Assert.Equal("17,58,19,20,106,205,12,18" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func PortablePdb_RuntimeAsyncMethodsStructAndLambdas_VsFallback_AndOffModeByteIdentical() {
        using let work = Workspace()
        let source = `package Probe.Slice2.Pdb

import System
import System.Runtime.CompilerServices
import System.Threading.Tasks

public struct PdbStruct {
    public var Count int32

    public async func StructStepAsync(delta int32) int32 {
        let localDelta = delta + 1
        this.Count = this.Count + localDelta
        await Task.Yield()
        return this.Count
    }
}

public class PdbHost {
    public async func TryStepAsync(x int32) int32 {
        let captured = x + 2
        let lam = async func (y int32) int32 {
            let lamLocal = captured + y
            await Task.Yield()
            return lamLocal
        }
        try {
            let r = await lam(3)
            return r
        } catch (Exception) {
            return -1
        }
    }

    @MethodImpl(MethodImplOptions.Synchronized)
    public async func FallbackStepAsync(x int32) int32 {
        let fbLocal = x + 10
        await Task.Yield()
        return fbLocal
    }
}`
        let onLib = work.CompileLibrary(
            "Probe.Slice2.PdbOn.dll",
            "PdbOn.gs",
            source,
            runtimeAsync: true,
            extraArgs: []string{"/debug:portable", "/deterministic+"}
        )
        let onPdb = Path.ChangeExtension(onLib, ".pdb")
        Assert.True(File.Exists(onPdb))

        let asyncSteppingGuid = Guid("54FD2AC5-E925-401A-9C2A-F94F171072F8")
        let compilationOptionsGuid = Guid("B5FEEC05-8CD0-4A83-96DA-466284BB4BD8")

        let structToken = TokenOf(onLib, "PdbStruct", "StructStepAsync")
        let tryToken = TokenOf(onLib, "PdbHost", "TryStepAsync")
        let lambdaInvokeToken = FindClosureInvokeToken(onLib)

        using let pdbStream = File.OpenRead(onPdb)
        using let provider = MetadataReaderProvider.FromPortablePdbStream(pdbStream)
        let pdbReader = provider.GetMetadataReader()

        // 1. Runtime Async struct method: sequence points, 'localDelta' local, NO spurious 'this' local.
        let structHandle = cast[MethodDefinitionHandle](MetadataTokens.EntityHandle(structToken))
        Assert.NotEmpty(pdbReader.GetMethodDebugInformation(structHandle).GetSequencePoints())
        let structLocals = PdbLocalNames(pdbReader, structHandle)
        Assert.Contains("localDelta", structLocals)
        Assert.DoesNotContain("this", structLocals)

        // 2. Runtime Async class method with try/catch & lambda: sequence points + 'captured' local.
        let tryHandle = cast[MethodDefinitionHandle](MetadataTokens.EntityHandle(tryToken))
        Assert.NotEmpty(pdbReader.GetMethodDebugInformation(tryHandle).GetSequencePoints())
        Assert.Contains("captured", PdbLocalNames(pdbReader, tryHandle))

        // 3. Runtime Async lambda Invoke method: sequence points + 'lamLocal' local.
        let lambdaHandle = cast[MethodDefinitionHandle](MetadataTokens.EntityHandle(lambdaInvokeToken))
        Assert.NotEmpty(pdbReader.GetMethodDebugInformation(lambdaHandle).GetSequencePoints())
        Assert.Contains("lamLocal", PdbLocalNames(pdbReader, lambdaHandle))

        // 4. AsyncMethodSteppingInformation appears ONLY on the ADR-0023 fallback MoveNext, NEVER on Runtime Async methods.
        var steppingParents = List[EntityHandle]()
        var sawRuntimeAsyncOption = false
        for cdiHandle in pdbReader.CustomDebugInformation {
            let cdi = pdbReader.GetCustomDebugInformation(cdiHandle)
            let kind = pdbReader.GetGuid(cdi.Kind)
            if kind == asyncSteppingGuid {
                steppingParents.Add(cdi.Parent)
            } else if kind == compilationOptionsGuid {
                let text = Encoding.UTF8.GetString(pdbReader.GetBlobBytes(cdi.Value))
                if text.Contains("runtime-async\0on\0", StringComparison.Ordinal) {
                    sawRuntimeAsyncOption = true
                }
            }
        }
        Assert.True(sawRuntimeAsyncOption, "Expected runtime-async=on in CompilationOptions.")
        Assert.NotEmpty(steppingParents)
        Assert.DoesNotContain(cast[EntityHandle](structHandle), steppingParents)
        Assert.DoesNotContain(cast[EntityHandle](tryHandle), steppingParents)
        Assert.DoesNotContain(cast[EntityHandle](lambdaHandle), steppingParents)

        // 5. Default (off) vs explicit /runtime-async- produce bit-for-bit identical PE AND Portable PDB bytes.
        let defaultLib = work.CompileLibrary(
            "Probe.Slice2.PdbOff.dll",
            "PdbOff.gs",
            source,
            runtimeAsync: false,
            extraArgs: []string{"/debug:portable", "/deterministic+"}
        )
        let defaultPeBytes = File.ReadAllBytes(defaultLib)
        let defaultPdbBytes = File.ReadAllBytes(Path.ChangeExtension(defaultLib, ".pdb"))
        let explicitOffLib = work.CompileLibrary(
            "Probe.Slice2.PdbOff.dll",
            "PdbOff.gs",
            source,
            runtimeAsync: false,
            extraArgs: []string{"/runtime-async-", "/debug:portable", "/deterministic+"}
        )
        Assert.Equal(defaultPeBytes, File.ReadAllBytes(explicitOffLib))
        Assert.Equal(defaultPdbBytes, File.ReadAllBytes(Path.ChangeExtension(explicitOffLib, ".pdb")))
    }

    @Fact
    func NonRuntimeAsync_RefReturnInsideFixed_KeepsByRefReturnSlot_AndExecutesCleanly() {
        using let work = Workspace()
        let source = `package Probe.Slice2.RefFixed

import System

unsafe func PickSlot(arr []int32) ref int32 {
    fixed ptr *int32 = arr {
        if *ptr >= 0 {
            return ref arr[1]
        }
    }
    return ref arr[0]
}

public func Main() int32 {
    let arr = []int32{10, 20, 30}
    var ref slot = PickSlot(arr)
    slot = 99
    Console.WriteLine("${arr[0]},${arr[1]},${arr[2]}")
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.RefFixed.dll", "RefFixed.gs", source, runtimeAsync: false)
        // Verify strictly that only unsafe-pointer rules trigger and NO StackUnexpected/Return type mismatch occurs.
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: []string{"UnmanagedPointer", "StackByRef"},
            ignoredErrorScope: "PickSlot"
        )
        Assert.Equal("10,99,30" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func MixedCatchHandlers_SynchronousCatchThrowsOrRethrowsAlongsideAwaitedSibling_RunsLiftedFinallyAndPropagates() {
        using let work = Workspace()
        let source = `package Probe.Slice2.MixedCatch

import System
import System.Text
import System.Threading.Tasks

async func ThrowFromSyncCatchAsync(log StringBuilder, doRethrow bool) int32 {
    try {
        await Task.Yield()
        throw ArgumentException("orig-arg")
    } catch (ex ArgumentException) {
        log.Append("sync-catch:" + ex.Message + ";")
        if doRethrow {
            rethrow
        }
        throw InvalidOperationException("from-sync-catch")
    } catch (ex FormatException) {
        await Task.Yield()
        log.Append("async-catch:" + ex.Message + ";")
        return 1
    } finally {
        log.Append("lifted-fin;")
    }
}

public async func Main() int32 {
    let log = StringBuilder()
    var msg1 = ""
    try {
        await ThrowFromSyncCatchAsync(log, false)
    } catch (ex InvalidOperationException) {
        msg1 = ex.Message
    }
    var msg2 = ""
    try {
        await ThrowFromSyncCatchAsync(log, true)
    } catch (ex ArgumentException) {
        msg2 = ex.Message
    }
    Console.WriteLine("$msg1|$msg2|" + log.ToString())
    return 0
}`
        let appPath = work.CompileApp("Probe.Slice2.MixedCatch.dll", "MixedCatch.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "ThrowFromSyncCatchAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "ThrowFromSyncCatchAsync|\\.Main$"
        )
        Assert.Equal(
            "from-sync-catch|orig-arg|sync-catch:orig-arg;lifted-fin;sync-catch:orig-arg;lifted-fin;" +
                Environment.NewLine,
            work.Run(appPath, expectedExitCode: 0)
        )
    }

    @Fact
    func RuntimeAsyncBaseCallWithAwaitedArgument_PreservesThisReceiverWithoutForwarder_IlVerifiesAndExecutesOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Slice2.BaseAwaitedArg

import System
import System.Threading.Tasks

open class BaseCalc {
    public open async func ComputeAsync(a int32, b int32) int32 {
        await Task.Yield()
        return a * 10 + b
    }
}

class DerivedCalc : BaseCalc {
    private async func GetArgumentAsync(seed int32) int32 {
        await Task.Yield()
        return seed + 3
    }

    public override async func ComputeAsync(a int32, b int32) int32 {
        return await base.ComputeAsync(await this.GetArgumentAsync(a), await this.GetArgumentAsync(b))
    }
}

public async func Main() int32 {
    let calc BaseCalc = DerivedCalc{}
    let result = await calc.ComputeAsync(2, 4)
    Console.WriteLine(result)
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.Slice2.BaseAwaitedArg.dll",
            "BaseAwaitedArg.gs",
            source,
            runtimeAsync: true
        )
        AssertHasRuntimeAsyncFlag(appPath, "BaseCalc", "ComputeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "DerivedCalc", "GetArgumentAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "DerivedCalc", "ComputeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))

        // Direct base call with awaited arguments must not synthesize a <>n__ forwarder
        // and must preserve `ldarg.0` so ILVerify passes with zero ThisMismatch errors.
        let derivedMethods = MethodNamesOfType(appPath, "DerivedCalc")
        Assert.DoesNotContain(derivedMethods, (name string) -> name.StartsWith("<>n__", StringComparison.Ordinal))

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "ComputeAsync|GetArgumentAsync|\\.Main$"
        )

        // (2 + 3) * 10 + (4 + 3) = 57
        Assert.Equal("57" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func RefStructAsyncReceiver_CrossingAwaitReportsGS0219_AndBeforeAwaitOnlyExecutesOnNet11() {
        using let work = Workspace()

        // 1. Direct read of `this` after await reports GS0219.
        let readAfterAwait = `package Probe.Slice2.RefStructCross

import System.Threading.Tasks

ref struct RefCounter {
    public var Value int32

    public async func CrossAwaitAsync() int32 {
        await Task.Yield()
        return this.Value
    }
}`
        let (rc1, out1) = work.TryCompile(
            "Probe.Slice2.RefStructCross.dll",
            "RefStructCross.gs",
            readAfterAwait,
            "/target:library",
            runtimeAsync: true
        )
        Assert.NotEqual(0, rc1)
        Assert.Contains("GS0219", out1)

        // 2. Post-await field mutation on `this` and RHS compound read of `this` after await also report GS0219.
        let writeAndCompound = `package Probe.Slice2.RefStructCross2

import System.Threading.Tasks

ref struct RefCounter {
    public var Value int32

    public async func WriteAfterAwaitAsync() int32 {
        await Task.Yield()
        this.Value = 1
        return 0
    }

    public async func CompoundAfterAwaitAsync() int32 {
        return await Task.FromResult(1) + this.Value
    }
}`
        let (rc2, out2) = work.TryCompile(
            "Probe.Slice2.RefStructCross2.dll",
            "RefStructCross2.gs",
            writeAndCompound,
            "/target:library",
            runtimeAsync: true
        )
        Assert.NotEqual(0, rc2)
        Assert.Equal(2, out2.Split("error GS0219:", StringSplitOptions.None).Length - 1)

        // 3. Using `this` only before suspension is legal under Runtime Async: `thisCopy` is dead at await,
        // does not mutate caller storage, verifies cleanly, and executes on live .NET 11.
        let beforeAwaitOnly = `package Probe.Slice2.RefStructBeforeAwait

import System
import System.Threading.Tasks

ref struct RefCounter {
    public var Value int32

    public async func ReadBeforeAwaitAsync() int32 {
        this.Value = this.Value + 10
        let captured = this.Value
        await Task.Yield()
        return captured + 5
    }
}

public async func Main() int32 {
    var rc = RefCounter{Value: 7}
    let task = rc.ReadBeforeAwaitAsync()
    let callerAfterStart = rc.Value
    let result = await task
    Console.WriteLine("$result,$callerAfterStart")
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.Slice2.RefStructBeforeAwait.dll",
            "RefStructBeforeAwait.gs",
            beforeAwaitOnly,
            runtimeAsync: true
        )
        AssertHasRuntimeAsyncFlag(appPath, "RefCounter", "ReadBeforeAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "ReadBeforeAwaitAsync|\\.Main$"
        )
        // result = (7 + 10) + 5 = 22; caller rc.Value stays 7 (by-value snapshot preserved).
        Assert.Equal("22,7" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    private class Workspace : IDisposable {
        internal let Root string = Directory.CreateTempSubdirectory("gs_adr0232_s2_").FullName

        func CompileLibrary(
            outputName string,
            fileName string,
            source string,
            runtimeAsync bool,
            extraReferences IReadOnlyList[string]? = nil,
            extraArgs IReadOnlyList[string]? = nil
        ) string {
            let (exitCode, output) = this.TryCompile(
                outputName,
                fileName,
                source,
                "/target:library",
                runtimeAsync,
                extraReferences,
                extraArgs
            )
            Assert.True(exitCode == 0, "gsc failed for $outputName:\n$output")
            return Path.Combine(this.Root, outputName)
        }

        func CompileApp(
            outputName string,
            fileName string,
            source string,
            runtimeAsync bool,
            extraReferences IReadOnlyList[string]? = nil,
            extraArgs IReadOnlyList[string]? = nil
        ) string {
            let (exitCode, output) = this.TryCompile(
                outputName,
                fileName,
                source,
                "/target:exe",
                runtimeAsync,
                extraReferences,
                extraArgs
            )
            Assert.True(exitCode == 0, "gsc failed for $outputName:\n$output")
            return Path.Combine(this.Root, outputName)
        }

        func TryCompile(
            outputName string,
            fileName string,
            source string,
            targetSwitch string,
            runtimeAsync bool,
            extraReferences IReadOnlyList[string]? = nil,
            extraArgs IReadOnlyList[string]? = nil
        )(ExitCode int32, Output string) {
            let refs = List[string]()
            for r in LocateNet11ReferencePaths() {
                refs.Add(r)
            }
            if extraReferences != nil {
                for r in extraReferences {
                    refs.Add(r)
                }
            }
            let sourcePath = Path.Combine(this.Root, fileName)
            let outputPath = Path.Combine(this.Root, outputName)
            File.WriteAllText(sourcePath, source)
            let args = List[string]{"/out:" + outputPath, targetSwitch, "/targetframework:net11.0", "/nowarn:GS9100"}
            if runtimeAsync {
                args.Add("/runtime-async+")
            }
            if extraArgs != nil {
                for arg in extraArgs {
                    args.Add(arg)
                }
            }
            for reference in refs {
                args.Add("/reference:" + reference)
            }
            args.Add(sourcePath)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let previousOut = Console.Out
            let previousError = Console.Error
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exitCode int32
            try {
                exitCode = Program.Main(args.ToArray())
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            return (exitCode, stdout.ToString() + stderr.ToString())
        }

        func Run(appPath string, expectedExitCode int32) string {
            let dotnetExe = LocateNet11DotnetHost()
            let psi = ProcessStartInfo(dotnetExe){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = this.Root
            }
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add("--runtimeconfig")
            psi.ArgumentList.Add(Path.ChangeExtension(appPath, ".runtimeconfig.json"))
            psi.ArgumentList.Add(appPath)
            using let process = Process.Start(psi) ?? throw InvalidOperationException("failed to start dotnet exec")
            let stdoutTask = process.StandardOutput.ReadToEndAsync()
            let stderrTask = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(60_000) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) { } catch (System.ComponentModel.Win32Exception) { }
                Assert.Fail("dotnet exec timed out after 60s for $appPath")
            }
            let stdout = stdoutTask.GetAwaiter().GetResult()
            let stderr = stderrTask.GetAwaiter().GetResult()
            Assert.True(
                process.ExitCode == expectedExitCode,
                "expected exit $expectedExitCode, got ${process.ExitCode}\nstdout:\n$stdout\nstderr:\n$stderr"
            )
            return stdout.ReplaceLineEndings(Environment.NewLine)
        }

        func Dispose() {
            try {
                Directory.Delete(this.Root, recursive: true)
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    shared {
        private func AssertHasRuntimeAsyncFlag(assemblyPath string, typeName string, methodName string, expected bool) {
            let implFlags = ImplFlagsOf(assemblyPath, typeName, methodName)
            let actual = (int32(implFlags) & MethodImplAsyncFlag) != 0
            Assert.True(
                actual == expected,
                "Expected MethodImplAttributes.Async ($expected) on $typeName.$methodName, got flags 0x${int32(implFlags):X4}."
            )
        }

        private func ImplFlagsOf(assemblyPath string, typeName string, methodName string) MethodImplAttributes {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(typeDef.Name) != typeName {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if reader.GetString(methodDef.Name) == methodName {
                        return methodDef.ImplAttributes
                    }
                }
            }
            throw InvalidOperationException("Method $typeName.$methodName not found in $assemblyPath")
        }

        private func TokenOf(assemblyPath string, typeName string, methodName string) int32 {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(typeDef.Name) != typeName {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if reader.GetString(methodDef.Name) == methodName {
                        return MetadataTokens.GetToken(methodHandle)
                    }
                }
            }
            throw InvalidOperationException("Method $typeName.$methodName not found in $assemblyPath")
        }

        private func FindClosureInvokeToken(assemblyPath string) int32 {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                let name = reader.GetString(typeDef.Name)
                if !name.Contains("closure", StringComparison.Ordinal) && !name.Contains(
                    "lambda",
                    StringComparison.Ordinal
                ) {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if reader.GetString(methodDef.Name) == "Invoke" {
                        return MetadataTokens.GetToken(methodHandle)
                    }
                }
            }
            throw InvalidOperationException("Closure Invoke method not found in $assemblyPath")
        }

        private func MethodNamesOfType(assemblyPath string, typeName string) List[string] {
            let names = List[string]()
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(typeDef.Name) != typeName {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    names.Add(reader.GetString(reader.GetMethodDefinition(methodHandle).Name))
                }
            }
            return names
        }

        private func RuntimeAsyncMethodFullNames(assemblyPath string) List[string] {
            let names = List[string]()
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                let typeName = reader.GetString(typeDef.Name)
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if (int32(methodDef.ImplAttributes) & MethodImplAsyncFlag) != 0 {
                        names.Add(typeName + "." + reader.GetString(methodDef.Name))
                    }
                }
            }
            return names
        }

        private func StateMachineTypeNames(assemblyPath string) List[string] {
            let names = List[string]()
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let name = reader.GetString(reader.GetTypeDefinition(typeHandle).Name)
                if name.Contains(">d__", StringComparison.Ordinal) {
                    names.Add(name)
                }
            }
            return names
        }

        private func HasCustomAttribute(assemblyPath string, attributeTypeName string) bool {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for attrHandle in reader.CustomAttributes {
                let attr = reader.GetCustomAttribute(attrHandle)
                var parent = default(EntityHandle)
                if attr.Constructor.Kind == HandleKind.MemberReference {
                    parent = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor)).Parent
                } else if attr.Constructor.Kind == HandleKind.MethodDefinition {
                    parent = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attr.Constructor))
                        .GetDeclaringType()
                }
                if parent.Kind == HandleKind.TypeReference {
                    let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](parent))
                    let fullName = reader.GetString(typeRef.Namespace) + "." + reader.GetString(typeRef.Name)
                    if fullName == attributeTypeName {
                        return true
                    }
                }
            }
            return false
        }

        private func MemberRefNames(assemblyPath string) HashSet[string] {
            let names = HashSet[string](StringComparer.Ordinal)
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for handle in reader.MemberReferences {
                let memberRef = reader.GetMemberReference(handle)
                let memberName = reader.GetString(memberRef.Name)
                if memberRef.Parent.Kind == HandleKind.TypeReference {
                    let tr = reader.GetTypeReference(cast[TypeReferenceHandle](memberRef.Parent))
                    names.Add(reader.GetString(tr.Namespace) + "." + reader.GetString(tr.Name) + "::" + memberName)
                }
            }
            return names
        }

        private func PdbLocalNames(pdbReader MetadataReader, methodHandle MethodDefinitionHandle) HashSet[string] {
            let result = HashSet[string](StringComparer.Ordinal)
            for scopeHandle in pdbReader.GetLocalScopes(methodHandle) {
                let localScope = pdbReader.GetLocalScope(scopeHandle)
                for localHandle in localScope.GetLocalVariables() {
                    result.Add(pdbReader.GetString(pdbReader.GetLocalVariable(localHandle).Name))
                }
            }
            return result
        }

        /// Scans a method's IL stream for immediately adjacent `call` instructions (0x28 token followed
        /// directly by 0x28 token) and returns `(FirstCallee, SecondCallee)` name pairs.
        private func AdjacentCallPairsInMethod(assemblyPath string, typeName string, methodName string) List[
            (string, string)
        ] {
            let pairs = List[(string, string)]()
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let typeDef = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(typeDef.Name) != typeName {
                    continue
                }
                for methodHandle in typeDef.GetMethods() {
                    let methodDef = reader.GetMethodDefinition(methodHandle)
                    if reader.GetString(methodDef.Name) != methodName {
                        continue
                    }
                    let body = pe.GetMethodBody(methodDef.RelativeVirtualAddress)
                    let bytes = body.GetILBytes()!!
                    // Look for consecutive 5-byte `call <token>` instructions (opcode 0x28).
                    for var i = 0; i + 9 < bytes.Length; i++ {
                        if bytes[i] == 0x28 && bytes[i + 5] == 0x28 {
                            let tok1 = BitConverter.ToInt32(bytes, i + 1)
                            let tok2 = BitConverter.ToInt32(bytes, i + 6)
                            let name1 = TryDescribeCallToken(reader, tok1)
                            let name2 = TryDescribeCallToken(reader, tok2)
                            if name1 != nil && name2 != nil {
                                pairs.Add((name1, name2))
                            }
                        }
                    }
                }
            }
            return pairs
        }

        private func TryDescribeCallToken(reader MetadataReader, token int32) string? {
            let handle = MetadataTokens.EntityHandle(token)
            if handle.Kind == HandleKind.MethodDefinition {
                let row = MetadataTokens.GetRowNumber(handle)
                if row < 1 || row > reader.GetTableRowCount(TableIndex.MethodDef) {
                    return nil
                }
                return reader.GetString(reader.GetMethodDefinition(cast[MethodDefinitionHandle](handle)).Name)
            }
            if handle.Kind == HandleKind.MethodSpecification {
                let row = MetadataTokens.GetRowNumber(handle)
                if row < 1 || row > reader.GetTableRowCount(TableIndex.MethodSpec) {
                    return nil
                }
                let spec = reader.GetMethodSpecification(cast[MethodSpecificationHandle](handle))
                return TryDescribeCallToken(reader, MetadataTokens.GetToken(spec.Method))
            }
            if handle.Kind == HandleKind.MemberReference {
                let row = MetadataTokens.GetRowNumber(handle)
                if row < 1 || row > reader.GetTableRowCount(TableIndex.MemberRef) {
                    return nil
                }
                let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](handle))
                let memberName = reader.GetString(memberRef.Name)
                if memberRef.Parent.Kind == HandleKind.TypeReference {
                    let tr = reader.GetTypeReference(cast[TypeReferenceHandle](memberRef.Parent))
                    return reader.GetString(tr.Name) + "::" + memberName
                }
                return memberName
            }
            return nil
        }

        private func LocateNet11DotnetHost() string {
            let candidates = []string{
                Path.Combine(Environment.GetEnvironmentVariable("DOTNET_ROOT") ?? string.Empty, "dotnet"),
                "/opt/homebrew/opt/dotnet/bin/dotnet",
                "/opt/homebrew/bin/dotnet",
                "/usr/local/share/dotnet/dotnet",
                "/usr/share/dotnet/dotnet"
            }
            for candidate in candidates {
                if !string.IsNullOrEmpty(candidate) && File.Exists(candidate) {
                    return candidate
                }
            }
            return "dotnet"
        }

        private func LocateNet11ReferencePaths()[]string {
            let roots = List[string]()
            if Environment.GetEnvironmentVariable("DOTNET_ROOT") is {} envRoot && !string.IsNullOrWhiteSpace(envRoot) {
                roots.Add(envRoot)
            }
            roots.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
            roots.Add("/opt/homebrew/opt/dotnet/libexec")
            roots.Add("/usr/local/share/dotnet")
            roots.Add("/usr/share/dotnet")
            for root in roots {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                let versions = Directory
                    .GetDirectories(packRoot, "11.*")
                    .OrderByDescending((d string) -> d, StringComparer.Ordinal)
                    .ToArray()
                for versionDir in versions {
                    let refDir = Path.Combine(versionDir, "ref", "net11.0")
                    if Directory.Exists(refDir) {
                        let dlls = Directory.GetFiles(refDir, "*.dll")
                        Array.Sort(dlls, StringComparer.Ordinal)
                        if dlls.Length > 0 {
                            return dlls
                        }
                    }
                }
            }
            throw InvalidOperationException(
                "Could not locate .NET 11 reference pack (packs/Microsoft.NETCore.App.Ref/11.*/ref/net11.0)."
            )
        }
    }
}
