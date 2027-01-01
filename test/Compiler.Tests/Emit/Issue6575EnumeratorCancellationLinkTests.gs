// <copyright file="Issue6575EnumeratorCancellationLinkTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import System.Reflection
import System.Threading
import System.Threading.Tasks
import Xunit

/// Issue #6575: async iterators with `@EnumeratorCancellation` must link the
/// kickoff token and the `GetAsyncEnumerator(CancellationToken)` token when both
/// are cancellable and distinct, avoid allocating a linked `CancellationTokenSource`
/// otherwise, preserve the kickoff token across re-enumeration, and dispose the
/// linked `CancellationTokenSource` after user `finally` blocks complete.
open class Issue6575EnumeratorCancellationLinkTests {
    @Fact
    func DualTokens_DirectTokenCanceled_MidIteration_CancelsLinkedToken() {
        let source = `package Issue6575DirectMid
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Stream(@EnumeratorCancellation ct CancellationToken) sequence[int32] {
    yield 1
    await Task.Delay(300, ct)
    yield 2
}

public var yielded = 0
public var canceled = 0
public var withStillAlive = 0

async func Run() {
    using let directCts = CancellationTokenSource()
    using let withCts = CancellationTokenSource()
    try {
        await for n in Stream(directCts.Token).WithCancellation(withCts.Token) {
            yielded = yielded + n
            directCts.Cancel()
        }
    } catch (OperationCanceledException) {
        canceled = 1
    }
    if !withCts.IsCancellationRequested {
        withStillAlive = 1
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(1, GetIntField(assembly, "yielded"))
        Assert.Equal(1, GetIntField(assembly, "canceled"))
        Assert.Equal(1, GetIntField(assembly, "withStillAlive"))
    }

    @Fact
    func DualTokens_WithCancellationTokenCanceled_MidIteration_CancelsLinkedToken() {
        let source = `package Issue6575WithMid
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Stream(@EnumeratorCancellation ct CancellationToken) sequence[int32] {
    yield 1
    await Task.Delay(300, ct)
    yield 2
}

public var yielded = 0
public var canceled = 0
public var linkedTokenDistinct = 0
public var directStillAlive = 0

async func Run() {
    using let directCts = CancellationTokenSource()
    using let withCts = CancellationTokenSource()
    try {
        await for n in Stream(directCts.Token).WithCancellation(withCts.Token) {
            yielded = yielded + n
            withCts.Cancel()
        }
    } catch (ex OperationCanceledException) {
        canceled = 1
        if ex.CancellationToken.CanBeCanceled &&
            !ex.CancellationToken.Equals(directCts.Token) &&
            !ex.CancellationToken.Equals(withCts.Token) {
            linkedTokenDistinct = 1
        }
    }
    if !directCts.IsCancellationRequested {
        directStillAlive = 1
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(1, GetIntField(assembly, "yielded"))
        Assert.Equal(1, GetIntField(assembly, "canceled"))
        Assert.Equal(1, GetIntField(assembly, "linkedTokenDistinct"))
        Assert.Equal(1, GetIntField(assembly, "directStillAlive"))
    }

    @Fact
    func DualTokens_AlreadyCanceled_BeforeMoveNext_ImmediatelyObserved() {
        let source = `package Issue6575PreCanceled
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Stream(@EnumeratorCancellation ct CancellationToken) sequence[int32] {
    ct.ThrowIfCancellationRequested()
    yield 1
}

public var directCanceled = 0
public var withCanceled = 0

async func Run() {
    using let directCts = CancellationTokenSource()
    using let withCts = CancellationTokenSource()
    directCts.Cancel()
    try {
        await for _ in Stream(directCts.Token).WithCancellation(withCts.Token) { /* The loop header is under test. */ }
    } catch (OperationCanceledException) {
        directCanceled = 1
    }

    using let directCts2 = CancellationTokenSource()
    using let withCts2 = CancellationTokenSource()
    withCts2.Cancel()
    try {
        await for _ in Stream(directCts2.Token).WithCancellation(withCts2.Token) { /* The loop header is under test. */ }
    } catch (OperationCanceledException) {
        withCanceled = 1
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(1, GetIntField(assembly, "directCanceled"))
        Assert.Equal(1, GetIntField(assembly, "withCanceled"))
    }

    @Fact
    async func SingleTokenOrEqualTokens_AvoidsLinkedTokenSourceAllocation() {
        let source = `package Issue6575NoAlloc
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Stream(@EnumeratorCancellation ct CancellationToken) IAsyncEnumerable[int32] {
    yield 1
    await Task.Delay(300, ct)
    yield 2
}`
        let assembly = CompileLibrary(source)
        let program = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
        let streamMethod = program.GetMethod(
            "Stream",
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
        )!!

        // Case 1: direct cancellable, passed default -> no linked CTS.
        using let directOnly = CancellationTokenSource()
        let seq1 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {directOnly.Token}))
        let enum1 = seq1.GetAsyncEnumerator(default(CancellationToken))
        try {
            Assert.Null(GetCombinedTokens(enum1))
            Assert.True(await enum1.MoveNextAsync())
            Assert.Equal(1, enum1.Current)
            directOnly.Cancel()
            await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> await enum1.MoveNextAsync())
        } finally {
            await enum1.DisposeAsync()
        }

        // Case 2: direct default, passed cancellable -> no linked CTS.
        using let withOnly = CancellationTokenSource()
        let seq2 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {default(CancellationToken)}))
        let enum2 = seq2.GetAsyncEnumerator(withOnly.Token)
        try {
            Assert.Null(GetCombinedTokens(enum2))
            Assert.True(await enum2.MoveNextAsync())
            Assert.Equal(1, enum2.Current)
            withOnly.Cancel()
            await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> await enum2.MoveNextAsync())
        } finally {
            await enum2.DisposeAsync()
        }

        // Case 3: both cancellable and equal -> no linked CTS.
        using let sharedCts = CancellationTokenSource()
        let seq3 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {sharedCts.Token}))
        let enum3 = seq3.GetAsyncEnumerator(sharedCts.Token)
        try {
            Assert.Null(GetCombinedTokens(enum3))
            Assert.True(await enum3.MoveNextAsync())
            Assert.Equal(1, enum3.Current)
            sharedCts.Cancel()
            await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> await enum3.MoveNextAsync())
        } finally {
            await enum3.DisposeAsync()
        }

        // Case 4: both cancellable and distinct -> allocates linked CTS.
        using let c4Direct = CancellationTokenSource()
        using let c4With = CancellationTokenSource()
        let seq4 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {c4Direct.Token}))
        let enum4 = seq4.GetAsyncEnumerator(c4With.Token)
        let linked = GetCombinedTokens(enum4)
        Assert.NotNull(linked)
        await enum4.DisposeAsync()
        Assert.Null(GetCombinedTokens(enum4))
        AssertCtsDisposed(linked!!)
    }

    @Fact
    async func DualTokens_LinkedTokenSource_DisposedOnCompletion_EarlyBreak_Exception_And_ImmediateDispose() {
        let source = `package Issue6575Disposal
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Stream(failOnSecond bool, @EnumeratorCancellation ct CancellationToken) IAsyncEnumerable[int32] {
    yield 1
    if failOnSecond {
        ct.ThrowIfCancellationRequested()
        throw InvalidOperationException("boom")
    }
    await Task.Yield()
    yield 2
}`
        let assembly = CompileLibrary(source)
        let program = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
        let streamMethod = program.GetMethod(
            "Stream",
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
        )!!

        // 1. Normal completion.
        using let d1 = CancellationTokenSource()
        using let w1 = CancellationTokenSource()
        let seq1 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {false, d1.Token}))
        let e1 = seq1.GetAsyncEnumerator(w1.Token)
        let linked1 = GetCombinedTokens(e1)
        Assert.NotNull(linked1)
        Assert.True(await e1.MoveNextAsync())
        Assert.Equal(1, e1.Current)
        Assert.True(await e1.MoveNextAsync())
        Assert.Equal(2, e1.Current)
        Assert.False(await e1.MoveNextAsync())
        Assert.Null(GetCombinedTokens(e1))
        AssertCtsDisposed(linked1!!)
        await e1.DisposeAsync()
        // Double DisposeAsync is idempotent.
        await e1.DisposeAsync()

        // 2. Early break (DisposeAsync while suspended at yield).
        using let d2 = CancellationTokenSource()
        using let w2 = CancellationTokenSource()
        let seq2 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {false, d2.Token}))
        let e2 = seq2.GetAsyncEnumerator(w2.Token)
        let linked2 = GetCombinedTokens(e2)
        Assert.NotNull(linked2)
        Assert.True(await e2.MoveNextAsync())
        Assert.Equal(1, e2.Current)
        // Still live while suspended.
        Assert.False(linked2!!.Token.IsCancellationRequested)
        await e2.DisposeAsync()
        Assert.Null(GetCombinedTokens(e2))
        AssertCtsDisposed(linked2!!)
        await e2.DisposeAsync()

        // 3. Exception path.
        using let d3 = CancellationTokenSource()
        using let w3 = CancellationTokenSource()
        let seq3 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {true, d3.Token}))
        let e3 = seq3.GetAsyncEnumerator(w3.Token)
        let linked3 = GetCombinedTokens(e3)
        Assert.NotNull(linked3)
        Assert.True(await e3.MoveNextAsync())
        await Assert.ThrowsAsync[InvalidOperationException](async () -> await e3.MoveNextAsync())
        Assert.Null(GetCombinedTokens(e3))
        AssertCtsDisposed(linked3!!)
        await e3.DisposeAsync()

        // 4. Immediate DisposeAsync before first MoveNextAsync.
        using let d4 = CancellationTokenSource()
        using let w4 = CancellationTokenSource()
        let seq4 = cast[IAsyncEnumerable[int32]](streamMethod.Invoke(nil, []object? {false, d4.Token}))
        let e4 = seq4.GetAsyncEnumerator(w4.Token)
        let linked4 = GetCombinedTokens(e4)
        Assert.NotNull(linked4)
        await e4.DisposeAsync()
        Assert.Null(GetCombinedTokens(e4))
        AssertCtsDisposed(linked4!!)
    }

    @Fact
    func DualTokens_AsyncFinallyBlock_ObservesLinkedToken_BeforeDisposal() {
        let source = `package Issue6575Finally
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

public var breakFinallyLiveAndCanceled = 0
public var faultFinallyLiveAndCanceled = 0
public var breakDisposedAfter = 0
public var faultDisposedAfter = 0
public var capturedBreakToken CancellationToken = default(CancellationToken)
public var capturedFaultToken CancellationToken = default(CancellationToken)

async func Stream(isBreakCase bool, @EnumeratorCancellation ct CancellationToken) sequence[int32] {
    try {
        yield 1
        await Task.Delay(300, ct)
        yield 2
    } finally {
        await Task.Yield()
        // Reading WaitHandle throws ObjectDisposedException if the linked source was already disposed.
        let handle = ct.WaitHandle
        if handle != nil && ct.IsCancellationRequested {
            if isBreakCase {
                capturedBreakToken = ct
                breakFinallyLiveAndCanceled = 1
            } else {
                capturedFaultToken = ct
                faultFinallyLiveAndCanceled = 1
            }
        }
    }
}

async func Run() {
    // 1. Early break after direct token is canceled: linked source stays live across async finally, then disposes.
    using let d1 = CancellationTokenSource()
    using let w1 = CancellationTokenSource()
    await for _ in Stream(true, d1.Token).WithCancellation(w1.Token) {
        d1.Cancel()
        break
    }
    try {
        let _ = capturedBreakToken.WaitHandle
    } catch (ObjectDisposedException) {
        breakDisposedAfter = 1
    }

    // 2. Exception via direct cancellation: linked source stays live across async finally, then disposes.
    using let d2 = CancellationTokenSource()
    using let w2 = CancellationTokenSource()
    try {
        await for _ in Stream(false, d2.Token).WithCancellation(w2.Token) {
            d2.Cancel()
        }
    } catch (OperationCanceledException) { /* This handler leaves the tested state unchanged. */ }
    try {
        let _ = capturedFaultToken.WaitHandle
    } catch (ObjectDisposedException) {
        faultDisposedAfter = 1
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(1, GetIntField(assembly, "breakFinallyLiveAndCanceled"))
        Assert.Equal(1, GetIntField(assembly, "faultFinallyLiveAndCanceled"))
        Assert.Equal(1, GetIntField(assembly, "breakDisposedAfter"))
        Assert.Equal(1, GetIntField(assembly, "faultDisposedAfter"))
    }

    @Fact
    func ReEnumeration_PreservesOriginalDirectToken_And_SupportsConcurrentEnumerators() {
        let source = `package Issue6575ReEnum
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

public var lastObservedToken CancellationToken = default(CancellationToken)

async func Stream(start int32, @EnumeratorCancellation ct CancellationToken) sequence[int32] {
    lastObservedToken = ct
    var v = start
    yield v
    v = v + 10
    await Task.Delay(300, ct)
    yield v
}

public var firstSum = 0
public var secondYielded = 0
public var secondCanceled = 0
public var concurrentTokensDistinct = 0
public var concurrentE1Canceled = 0
public var concurrentE2TokenAliveAfterWA = 0
public var concurrentE2TokenCanceledByDirect = 0
public var concurrentE2CanceledByDirect = 0

async func Run() {
    using let directCts = CancellationTokenSource()
    using let w1 = CancellationTokenSource()
    using let w2 = CancellationTokenSource()
    let seq = Stream(5, directCts.Token)

    // Enumeration 1: completes normally and disposes its linked CTS.
    await for n in seq.WithCancellation(w1.Token) {
        firstSum = firstSum + n
    }

    // Enumeration 2 on the SAME sequence with a different WithCancellation token:
    // directCts must still be linked and not clobbered by enumeration 1.
    try {
        await for n in seq.WithCancellation(w2.Token) {
            secondYielded = secondYielded + n
            directCts.Cancel()
        }
    } catch (OperationCanceledException) {
        secondCanceled = 1
    }

    // Concurrent enumeration of a single sequence with distinct WithCancellation tokens.
    using let direct2 = CancellationTokenSource()
    using let wA = CancellationTokenSource()
    using let wB = CancellationTokenSource()
    let seq2 = Stream(1, direct2.Token)
    let e1 = seq2.GetAsyncEnumerator(wA.Token)
    let e2 = seq2.GetAsyncEnumerator(wB.Token)
    try {
        let _ = await e1.MoveNextAsync()
        let e1ObservedToken = lastObservedToken
        let _ = await e2.MoveNextAsync()
        let e2ObservedToken = lastObservedToken
        if !e1ObservedToken.Equals(e2ObservedToken) {
            concurrentTokensDistinct = 1
        }
        wA.Cancel()
        try {
            let _ = await e1.MoveNextAsync()
        } catch (OperationCanceledException) {
            concurrentE1Canceled = 1
        }
        // Canceling wA must not cancel the token actually observed by e2.
        if !e2ObservedToken.IsCancellationRequested {
            concurrentE2TokenAliveAfterWA = 1
        }
        direct2.Cancel()
        if e2ObservedToken.IsCancellationRequested {
            concurrentE2TokenCanceledByDirect = 1
        }
        try {
            let _ = await e2.MoveNextAsync()
        } catch (OperationCanceledException) {
            concurrentE2CanceledByDirect = 1
        }
    } finally {
        await e1.DisposeAsync()
        await e2.DisposeAsync()
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(20, GetIntField(assembly, "firstSum"))
        Assert.Equal(5, GetIntField(assembly, "secondYielded"))
        Assert.Equal(1, GetIntField(assembly, "secondCanceled"))
        Assert.Equal(1, GetIntField(assembly, "concurrentTokensDistinct"))
        Assert.Equal(1, GetIntField(assembly, "concurrentE1Canceled"))
        Assert.Equal(1, GetIntField(assembly, "concurrentE2TokenAliveAfterWA"))
        Assert.Equal(1, GetIntField(assembly, "concurrentE2TokenCanceledByDirect"))
        Assert.Equal(1, GetIntField(assembly, "concurrentE2CanceledByDirect"))
    }

    @Fact
    func Shapes_InstanceMethod_GenericMethod_And_DisposeModeParamName_LinkDualTokens() {
        let source = `package Issue6575Shapes
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

class Issue6575Producer {
    private let scale int32

    init(scale int32) {
        this.scale = scale
    }

    async func Scaled(disposeMode bool, @EnumeratorCancellation ct CancellationToken) sequence[int32] {
        yield if disposeMode { this.scale * 2 } else { this.scale }
        await Task.Delay(300, ct)
        yield this.scale * 3
    }

    async func Echo[T any](items []T, @EnumeratorCancellation ct CancellationToken) sequence[T] {
        for item in items {
            yield item
            await Task.Delay(300, ct)
        }
    }
}

public var instanceSum = 0
public var instanceReEnumCanceled = 0
public var genericYielded = ""
public var genericCanceled = 0

async func Run() {
    let producer = Issue6575Producer(7)
    using let d1 = CancellationTokenSource()
    using let w1 = CancellationTokenSource()
    using let w2 = CancellationTokenSource()
    let seq = producer.Scaled(true, d1.Token)
    await for n in seq.WithCancellation(w1.Token) {
        instanceSum = instanceSum + n
    }
    try {
        await for _ in seq.WithCancellation(w2.Token) {
            d1.Cancel()
        }
    } catch (OperationCanceledException) {
        instanceReEnumCanceled = 1
    }

    using let d2 = CancellationTokenSource()
    using let w3 = CancellationTokenSource()
    try {
        await for s in producer.Echo[string]([]string{"alpha", "beta"}, d2.Token).WithCancellation(w3.Token) {
            genericYielded = genericYielded + s
            d2.Cancel()
        }
    } catch (OperationCanceledException) {
        genericCanceled = 1
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(35, GetIntField(assembly, "instanceSum"))
        Assert.Equal(1, GetIntField(assembly, "instanceReEnumCanceled"))
        Assert.Equal("alpha", GetStringField(assembly, "genericYielded"))
        Assert.Equal(1, GetIntField(assembly, "genericCanceled"))
    }

    @Fact
    func Shapes_GenericClass_StaticMethod_And_CrossThread_LinkDualTokens() {
        let source = `package Issue6575GenericAndCrossThread
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

class Issue6575Box[U any] {
    private let tag U

    init(tag U) {
        this.tag = tag
    }

    async func Items[V any](values []V, @EnumeratorCancellation ct CancellationToken) async sequence[V] {
        let _ = this.tag
        for v in values {
            yield v
            await Task.Delay(300, ct)
        }
    }

    shared {
        async func StaticItems(@EnumeratorCancellation ct CancellationToken) async sequence[int32] {
            yield 42
            await Task.Delay(300, ct)
            yield 99
        }
    }
}

public var genericClassYielded = 0
public var genericClassCanceled = 0
public var crossThreadCloned = 0
public var kickoffThreadReused = 0
public var secondKickoffCallCloned = 0
public var crossThreadYielded = 0
public var crossThreadCanceled = 0

async func Run() {
    let box = Issue6575Box[string]("ok")
    using let d1 = CancellationTokenSource()
    using let w1 = CancellationTokenSource()
    try {
        await for n in box.Items[int32]([]int32{11, 22}, d1.Token).WithCancellation(w1.Token) {
            genericClassYielded = genericClassYielded + n
            d1.Cancel()
        }
    } catch (OperationCanceledException) {
        genericClassCanceled = 1
    }

    // Kick off on this thread, obtain enumerator on a dedicated worker thread:
    // worker must receive a clone, while the first kickoff-thread call still reuses this,
    // and a second kickoff-thread call clones.
    using let d2 = CancellationTokenSource()
    using let w2 = CancellationTokenSource()
    using let w3 = CancellationTokenSource()
    let crossSeq = Issue6575Box[string].StaticItems(d2.Token)
    var foreign IAsyncEnumerator[int32]? = nil
    var workerEx Exception? = nil
    let worker = Thread(
        ThreadStart(
            () -> {
                try {
                    foreign = crossSeq.GetAsyncEnumerator(w2.Token)
                } catch (ex Exception) {
                    workerEx = ex
                }
            }
        )
    )
    worker.IsBackground = true
    worker.Start()
    if !worker.Join(10_000) {
        throw TimeoutException("Worker thread did not finish GetAsyncEnumerator within 10000 ms.")
    }
    if workerEx != nil {
        throw InvalidOperationException("Worker thread GetAsyncEnumerator threw.", workerEx)
    }
    if foreign != nil && !object.ReferenceEquals(crossSeq, foreign) {
        crossThreadCloned = 1
    }
    let sameThreadEnum = crossSeq.GetAsyncEnumerator(w3.Token)
    if object.ReferenceEquals(crossSeq, sameThreadEnum) {
        kickoffThreadReused = 1
    }
    let secondEnum = crossSeq.GetAsyncEnumerator(w3.Token)
    if !object.ReferenceEquals(crossSeq, secondEnum) {
        secondKickoffCallCloned = 1
    }
    try {
        if foreign != nil {
            if await foreign!!.MoveNextAsync() {
                crossThreadYielded = foreign!!.Current
            }
            d2.Cancel()
            try {
                let _ = await foreign!!.MoveNextAsync()
            } catch (OperationCanceledException) {
                crossThreadCanceled = 1
            }
        }
    } finally {
        if foreign != nil {
            await foreign!!.DisposeAsync()
        }
        await sameThreadEnum.DisposeAsync()
        await secondEnum.DisposeAsync()
    }
}

Run().GetAwaiter().GetResult()`
        let assembly = CompileAndRun(source)
        Assert.Equal(11, GetIntField(assembly, "genericClassYielded"))
        Assert.Equal(1, GetIntField(assembly, "genericClassCanceled"))
        Assert.Equal(1, GetIntField(assembly, "crossThreadCloned"))
        Assert.Equal(1, GetIntField(assembly, "kickoffThreadReused"))
        Assert.Equal(1, GetIntField(assembly, "secondKickoffCallCloned"))
        Assert.Equal(42, GetIntField(assembly, "crossThreadYielded"))
        Assert.Equal(1, GetIntField(assembly, "crossThreadCanceled"))
    }

    @Fact
    async func TerminalExitPaths_ClearCurrent_ToPreventObjectRetention() {
        let source = `package Issue6575ClearCurrent
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Words(failAfterFirst bool, @EnumeratorCancellation ct CancellationToken) IAsyncEnumerable[string] {
    yield "first-payload"
    if failAfterFirst {
        throw InvalidOperationException("boom")
    }
    await Task.Yield()
    yield "last-payload"
}`
        let assembly = CompileLibrary(source)
        let program = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
        let wordsMethod = program.GetMethod(
            "Words",
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
        )!!

        // 1. Normal completion on reused kickoff object: <>2__current is cleared so seq does not retain last item.
        using let d1 = CancellationTokenSource()
        using let w1 = CancellationTokenSource()
        let seq1 = cast[IAsyncEnumerable[string]](wordsMethod.Invoke(nil, []object? {false, d1.Token}))
        let e1 = seq1.GetAsyncEnumerator(w1.Token)
        Assert.Same(seq1, e1)
        Assert.True(await e1.MoveNextAsync())
        Assert.Equal("first-payload", e1.Current)
        Assert.True(await e1.MoveNextAsync())
        Assert.Equal("last-payload", e1.Current)
        Assert.False(await e1.MoveNextAsync())
        Assert.Null(e1.Current)
        Assert.Null(GetCurrentField(seq1))
        await e1.DisposeAsync()

        // 2. Early break / DisposeAsync while suspended at yield: catch path clears <>2__current.
        using let d2 = CancellationTokenSource()
        using let w2 = CancellationTokenSource()
        let seq2 = cast[IAsyncEnumerable[string]](wordsMethod.Invoke(nil, []object? {false, d2.Token}))
        let e2 = seq2.GetAsyncEnumerator(w2.Token)
        Assert.Same(seq2, e2)
        Assert.True(await e2.MoveNextAsync())
        Assert.Equal("first-payload", e2.Current)
        await e2.DisposeAsync()
        Assert.Null(e2.Current)
        Assert.Null(GetCurrentField(seq2))

        // 3. Exception path: catch path clears <>2__current.
        using let d3 = CancellationTokenSource()
        using let w3 = CancellationTokenSource()
        let seq3 = cast[IAsyncEnumerable[string]](wordsMethod.Invoke(nil, []object? {true, d3.Token}))
        let e3 = seq3.GetAsyncEnumerator(w3.Token)
        Assert.Same(seq3, e3)
        Assert.True(await e3.MoveNextAsync())
        Assert.Equal("first-payload", e3.Current)
        await Assert.ThrowsAsync[InvalidOperationException](async () -> await e3.MoveNextAsync())
        Assert.Null(e3.Current)
        Assert.Null(GetCurrentField(seq3))
        await e3.DisposeAsync()
    }

    @Theory
    @InlineData("complete")
    @InlineData("fault")
    @InlineData("cancel")
    @InlineData("dispose-before-first")
    @InlineData("dispose-at-yield")
    @InlineData("dispose-after-await")
    @InlineData("dispose-finally-fault")
    @InlineData("dispose-during-await")
    @InlineData("dispose-during-first-await")
    @InlineData("abandon-before-first")
    @InlineData("abandon-after-await")
    func LifetimeAndCallerRegistrations_MatchRoslyn(scenario string) {
        AssertLifetimeOracle("Stream", "Probe", scenario)
    }

    @Fact
    func DisposeAfterAwaitResumes_RejectsRunningMove_LikeRoslyn() {
        AssertLifetimeOracle("RunWhileResumed", "ProbeRunningDispose", "")
    }

    @Fact
    func ConsumedFault_DoesNotStayOnKickoffAfterLaterEnumeration() {
        AssertLifetimeOracle("FailOnce", "ProbeConsumedFault", "")
    }

    @Theory
    @InlineData("KeepLocal", "complete")
    @InlineData("KeepLocal", "fault")
    @InlineData("KeepLocal", "dispose")
    @InlineData("KeepTuple", "complete")
    @InlineData("KeepTuple", "fault")
    @InlineData("KeepTuple", "dispose")
    @InlineData("KeepCapture", "complete")
    @InlineData("KeepCapture", "fault")
    @InlineData("KeepCapture", "dispose")
    func TerminalPaths_ReleaseHoistedReferences_AndPreserveReplay(methodName string, scenario string) {
        AssertLifetimeOracle(
            methodName,
            if methodName == "KeepCapture" { "ProbeCapturedLocal" } else { "ProbeHoistedLocal" },
            scenario
        )
    }

    @Theory
    @InlineData("complete")
    @InlineData("fault")
    @InlineData("cancel")
    @InlineData("dispose-before-first")
    @InlineData("dispose-at-yield")
    @InlineData("dispose-after-await")
    @InlineData("dispose-finally-fault")
    func TerminalPaths_ClearEveryWorkingReference_AndPreserveReplay(scenario string) {
        let method = LifetimeEmitted.Value.GetMethod(
            "WorkingFields",
            BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.Static
        )!!
        let result = LifetimeNative.Value.GetMethod("ProbeWorkingFields")!!.Invoke(nil, []object? {method, scenario})
        Assert.Equal("working fields cleared; replay and escaped captures preserved", cast[string](result!!))
    }

    @Fact
    func DirectEnumerator_DisposeBeforeFirstMove_ClearsArgument() {
        let method = LifetimeEmitted.Value.GetMethod(
            "DirectEnumerator",
            BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.Static
        )!!
        let result = LifetimeNative.Value.GetMethod("ProbeDirectEnumerator")!!.Invoke(nil, []object? {method})
        Assert.Equal("direct enumerator working argument cleared", cast[string](result!!))
    }

    shared {
        private let LifetimeNative Lazy[Type] = Lazy[Type](() -> CompileLifetimeNative())
        private let LifetimeEmitted Lazy[Type] = Lazy[Type](
            () -> CompileLibrary(LifetimeStream).GetTypes().Single((t Type) -> t.Name == "<Program>")
        )

        private func CompileLifetimeNative() Type {
            using let fixture = NativeSliceLanguageTests.Fixture()
            return EmittedFixture
                .Load(fixture.CompileCSharp(LifetimeOracle, "LifetimeOracle6575"))
                .GetType("LifetimeOracle6575")!!
        }

        private func AssertLifetimeOracle(methodName string, probeName string, scenario string) {
            let native = LifetimeNative.Value
            let emitted = LifetimeEmitted.Value.GetMethod(
                methodName,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
            )!!
            let probe = native.GetMethod(probeName)!!
            var expected string
            try {
                expected = cast[string](probe.Invoke(nil, []object? {native.GetMethod(methodName)!!, scenario})!!)
            } catch (error Exception) {
                throw InvalidOperationException("Roslyn oracle failed.", error)
            }
            let actual = cast[string](probe.Invoke(nil, []object? {emitted, scenario})!!)
            Assert.Equal(expected, actual)
        }

        private let LifetimeStream string = `import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

async func Stream(@EnumeratorCancellation ct CancellationToken, gate Task, mode int32) IAsyncEnumerable[int32] {
    try {
        if mode == 3 {
            await gate
        }
        yield 1
        await gate
        ct.ThrowIfCancellationRequested()
        if mode == 1 {
            throw InvalidOperationException("body")
        }
        yield 2
    } finally {
        if mode == 2 {
            throw InvalidOperationException("finally")
        }
    }
}

async func RunWhileResumed(@EnumeratorCancellation ct CancellationToken, gate Task, onResume Action) IAsyncEnumerable[int32] {
    yield 1
    await gate
    onResume.Invoke()
    yield 2
}

async func FailOnce(factory Func[Exception?]) IAsyncEnumerable[int32] {
    yield 1
    let error = factory.Invoke()
    if error != nil {
        throw error
    }
}

async func KeepLocal(make Func[object], cleaned Action, mode int32) IAsyncEnumerable[int32] {
    let held = make.Invoke()
    try {
        yield 1
        await Task.CompletedTask
        if mode == 1 { throw InvalidOperationException("body") }
    } finally {
        if held == nil { throw InvalidOperationException("held cleared before finally") }
        cleaned.Invoke()
    }
}

async func KeepTuple(make Func[object], cleaned Action, mode int32) IAsyncEnumerable[int32] {
    let held = (make.Invoke(), 1)
    try {
        yield 1
        await Task.CompletedTask
        if mode == 1 { throw InvalidOperationException("body") }
    } finally {
        if held.Item1 == nil { throw InvalidOperationException("tuple cleared before finally") }
        cleaned.Invoke()
    }
}

async func DirectEnumerator(payload object) IAsyncEnumerator[object] {
    yield payload
}

struct WorkingReceiver {
    var Value object?

    async func Iterate(make Func[object], verify Action[object?], @EnumeratorCancellation ct CancellationToken, mode int32) IAsyncEnumerable[Func[object]] {
        Value = make.Invoke()
        let held = make.Invoke()
        let captured = make.Invoke()
        let read Func[object] = func() object {
            if !ct.CanBeCanceled { throw InvalidOperationException("captured token cleared") }
            if Value == nil { throw InvalidOperationException("captured receiver cleared") }
            return captured
        }
        try {
            yield read
            await Task.Yield()
            ct.ThrowIfCancellationRequested()
            if mode == 1 { throw InvalidOperationException("body") }
            yield read
        } finally {
            verify.Invoke(Value)
            verify.Invoke(held)
            if mode == 2 { throw InvalidOperationException("finally") }
        }
    }
}

func WorkingFields(make Func[object], verify Action[object?], ct CancellationToken, mode int32, seed object) IAsyncEnumerable[Func[object]] {
    var receiver = WorkingReceiver{Value: seed}
    return receiver.Iterate(make, verify, ct, mode)
}

async func KeepCapture(make Func[object], mode int32) IAsyncEnumerable[Func[object]] {
    let held = make.Invoke()
    let read Func[object] = func() object { return held }
    yield read
    await Task.CompletedTask
    if mode == 1 { throw InvalidOperationException("body") }
}`

        private let LifetimeOracle string = `using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;

public static class LifetimeOracle6575 {
    const BindingFlags Fields = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    static readonly AsyncLocal<object?> Marker = new();

    public static async IAsyncEnumerable<int> Stream(
        [EnumeratorCancellation] CancellationToken ct, Task gate, int mode) {
        try {
            if (mode == 3) await gate;
            yield return 1;
            await gate;
            ct.ThrowIfCancellationRequested();
            if (mode == 1) throw new InvalidOperationException("body");
            yield return 2;
        } finally {
            if (mode == 2) throw new InvalidOperationException("finally");
        }
    }

    public static async IAsyncEnumerable<int> RunWhileResumed(
        [EnumeratorCancellation] CancellationToken ct, Task gate, Action onResume) {
        yield return 1;
        await gate;
        onResume();
        yield return 2;
    }

    public static async IAsyncEnumerable<int> FailOnce(Func<Exception?> factory) {
        yield return 1;
        var error = factory();
        if (error != null) throw error;
    }

    public static async IAsyncEnumerable<int> KeepLocal(Func<object> make, Action cleaned, int mode) {
        var held = make();
        try {
            yield return 1;
            await Task.CompletedTask;
            if (mode == 1) throw new InvalidOperationException("body");
        } finally {
            Check(held != null, "held cleared before finally");
            cleaned();
        }
    }

    public static async IAsyncEnumerable<int> KeepTuple(Func<object> make, Action cleaned, int mode) {
        var held = (make(), 1);
        try {
            yield return 1;
            await Task.CompletedTask;
            if (mode == 1) throw new InvalidOperationException("body");
        } finally {
            Check(held.Item1 != null, "tuple cleared before finally");
            cleaned();
        }
    }

    public static string ProbeRunningDispose(MethodInfo method, string unused) {
        using var direct = new CancellationTokenSource();
        using var caller = new CancellationTokenSource();
        var gate = new TaskCompletionSource();
        IAsyncEnumerator<int>? enumerator = null;
        string result = "not resumed";
        Action onResume = () => {
            Check((int)Field(enumerator!, "<>1__state")! == -1, "Expected the running state after await");
            try { Dispose(enumerator!); result = "accepted"; }
            catch (NotSupportedException) { result = "rejected"; }
        };
        var sequence = (IAsyncEnumerable<int>)method.Invoke(null, new object[] { direct.Token, gate.Task, onResume })!;
        enumerator = sequence.GetAsyncEnumerator(caller.Token);
        Check((int)Field(enumerator, "<>1__state")! < -2, "New enumerator must be idle");
        Check(Move(enumerator), "First yield");
        var sync = new ControlledContext();
        var previous = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(sync);
        ValueTask<bool> pending;
        try { pending = enumerator.MoveNextAsync(); }
        finally { SynchronizationContext.SetSynchronizationContext(previous); }
        Check(!pending.IsCompleted, "Expected pending move");
        gate.SetResult();
        sync.RunOne();
        Check(pending.GetAwaiter().GetResult(), "Second yield");
        Dispose(enumerator);
        Check(Registrations(direct) == 0 && Registrations(caller) == 0, "Terminal registrations");
        return result;
    }

    sealed class Retention {
        public WeakReference Error = new(null);
        public WeakReference First = new(null);
        public int Allocations;
        public int Cleaned;
    }

    sealed class PayloadException : Exception {
        public readonly object Payload = new();
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static Exception? MakeError(Retention state) {
        if (state.Allocations++ != 0) return null;
        var error = new PayloadException();
        state.Error = new(error);
        state.First = new(error.Payload);
        return error;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void ConsumeFault(IAsyncEnumerable<int> sequence) {
        var enumerator = sequence.GetAsyncEnumerator();
        Check(Move(enumerator), "First yield");
        var pending = enumerator.MoveNextAsync();
        short token = (short)Field(pending, "_token")!;
        try {
            ((System.Threading.Tasks.Sources.IValueTaskSource<bool>)enumerator).GetResult(unchecked((short)(token + 1)));
            throw new Exception("A stale token must be rejected");
        } catch (Exception error) when (error is InvalidOperationException || error is PayloadException) { }
        try {
            pending.GetAwaiter().GetResult();
            throw new Exception("Expected the iterator fault");
        } catch (PayloadException) { }
        Dispose(enumerator);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void Consume(IAsyncEnumerable<int> sequence, string scenario) {
        var enumerator = sequence.GetAsyncEnumerator();
        Check(Move(enumerator), "First yield");
        if (scenario != "dispose") {
            try {
                Check(!Move(enumerator), "Expected terminal move");
                Check(scenario != "fault", "Expected body exception");
            } catch (InvalidOperationException ex) when (scenario == "fault" && ex.Message == "body") { }
        }
        Dispose(enumerator);
    }

    public static string ProbeConsumedFault(MethodInfo method, string unused) {
        var state = new Retention();
        Func<Exception?> make = () => MakeError(state);
        var sequence = (IAsyncEnumerable<int>)method.Invoke(null, new object[] { make })!;
        ConsumeFault(sequence);
        Consume(sequence, "complete");
        Collect();
        Check(!Alive(state.Error) && !Alive(state.First), "Kickoff retained the consumed fault after later enumeration");
        GC.KeepAlive(sequence);
        return "fault and payload collected; stale token rejected";
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static object MakeLocal(Retention state) {
        var held = new object();
        if (state.Allocations++ == 0) state.First = new(held);
        return held;
    }

    public static string ProbeHoistedLocal(MethodInfo method, string scenario) {
        var state = new Retention();
        Func<object> make = () => MakeLocal(state);
        Action cleaned = () => state.Cleaned++;
        var sequence = (IAsyncEnumerable<int>)method.Invoke(null, new object[] { make, cleaned, scenario == "fault" ? 1 : 0 })!;
        Consume(sequence, scenario);
        Consume(sequence, scenario);
        Check(state.Allocations == 2 && state.Cleaned == 2, "Replay parameters and user cleanup must survive");
        Collect();
        Check(!Alive(state.First), "Kickoff retained a hoisted reference after terminal cleanup");
        GC.KeepAlive(sequence);
        return "hoisted reference collected; replay and cleanup preserved";
    }

    public static async IAsyncEnumerable<Func<object>> KeepCapture(Func<object> make, int mode) {
        var held = make();
        Func<object> read = () => held;
        yield return read;
        await Task.CompletedTask;
        if (mode == 1) throw new InvalidOperationException("body");
    }

    public static string ProbeCapturedLocal(MethodInfo method, string scenario) {
        var expected = new object();
        Func<object> make = () => expected;
        var sequence = (IAsyncEnumerable<Func<object>>)method.Invoke(null, new object[] { make, scenario == "fault" ? 1 : 0 })!;
        var enumerator = sequence.GetAsyncEnumerator();
        Check(enumerator.MoveNextAsync().GetAwaiter().GetResult(), "Expected captured delegate");
        var read = enumerator.Current;
        if (scenario != "dispose") {
            try {
                Check(!enumerator.MoveNextAsync().GetAwaiter().GetResult(), "Expected terminal move");
                Check(scenario != "fault", "Expected body exception");
            } catch (InvalidOperationException ex) when (scenario == "fault" && ex.Message == "body") { }
        }
        enumerator.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
        Check(ReferenceEquals(expected, read()), "Terminal cleanup changed an escaped capture");
        GC.KeepAlive(sequence);
        return "escaped capture preserved";
    }

    static IEnumerable<string> ReferenceFields(Type type, object? value, string path) {
        if (value == null || type.IsPrimitive || type.IsEnum || type.IsPointer) yield break;
        if (!type.IsValueType) { yield return path; yield break; }
        foreach (var field in type.GetFields(Fields))
            foreach (var reference in ReferenceFields(field.FieldType, field.GetValue(value), path + "." + field.Name))
                yield return reference;
    }

    static void CheckWorkingFields(object enumerator, bool preserveReplay = true) {
        var fields = enumerator.GetType().GetFields(Fields);
        Check(fields.Length > 0, "Expected state-machine fields");
        var remaining = fields.Where(field => !preserveReplay || !field.Name.StartsWith("<>3__", StringComparison.Ordinal))
            .SelectMany(field => ReferenceFields(field.FieldType, field.GetValue(enumerator), field.Name)).ToArray();
        Check(remaining.Length == 0, "Retained working references: " + string.Join(", ", remaining));
    }

    public static string ProbeDirectEnumerator(MethodInfo method) {
        var payload = new object();
        var enumerator = (IAsyncEnumerator<object>)method.Invoke(null, new object[] { payload })!;
        Check(enumerator is not IAsyncEnumerable<object>, "Expected a directly returned enumerator");
        var argument = enumerator.GetType().GetField("<>3__payload", Fields);
        Check(argument != null && ReferenceEquals(payload, argument.GetValue(enumerator)), "Expected a populated working argument field");
        enumerator.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
        Check(argument!.GetValue(enumerator) == null, "Direct enumerator retained its working argument");
        CheckWorkingFields(enumerator, preserveReplay: false);
        Check(!enumerator.MoveNextAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult(), "Disposed enumerator moved");
        return "direct enumerator working argument cleared";
    }

    public static string ProbeWorkingFields(MethodInfo method, string scenario) {
        using var direct = new CancellationTokenSource();
        int cleaned = 0;
        Func<object> make = () => new object();
        Action<object?> verify = value => {
            Check(value != null, "Working reference cleared before finally");
            cleaned++;
        };
        int mode = scenario == "fault" ? 1 : scenario == "dispose-finally-fault" ? 2 : 0;
        var sequence = (IAsyncEnumerable<Func<object>>)method.Invoke(null, new object[] { make, verify, direct.Token, mode, new object() })!;
        var replay = sequence.GetType().GetFields(Fields)
            .Where(field => field.Name.StartsWith("<>3__", StringComparison.Ordinal))
            .ToDictionary(field => field, field => field.GetValue(sequence));
        Check(replay.Count > 0 && replay.Keys.Any(field => field.Name == "<>3__<>4__this"), "Receiver replay fields");
        for (int iteration = 0; iteration < 2; iteration++) {
            using var caller = new CancellationTokenSource();
            var enumerator = sequence.GetAsyncEnumerator(caller.Token);
            Check(ReferenceEquals(sequence, enumerator) == (iteration == 0), "Kickoff then clone");
            Func<object>? read = null;
            object? captured = null;
            try {
                if (scenario != "dispose-before-first") {
                    Check(enumerator.MoveNextAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult(), "First yield");
                    read = enumerator.Current;
                    captured = read();
                    if (scenario != "dispose-at-yield" && scenario != "dispose-finally-fault") {
                        if (scenario == "cancel") caller.Cancel();
                        var sync = new ControlledContext();
                        var previous = SynchronizationContext.Current;
                        SynchronizationContext.SetSynchronizationContext(sync);
                        ValueTask<bool> pending;
                        try { pending = enumerator.MoveNextAsync(); }
                        finally { SynchronizationContext.SetSynchronizationContext(previous); }
                        Check(!pending.IsCompleted, "Second move must suspend for iteration " + iteration);
                        sync.RunOne();
                        Check(pending.AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult(), "Second yield");
                        if (scenario == "complete")
                            Check(!enumerator.MoveNextAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult(), "Completion");
                    }
                }
                enumerator.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
                Check(scenario != "fault" && scenario != "cancel" && scenario != "dispose-finally-fault", "Expected terminal exception");
            } catch (OperationCanceledException) when (scenario == "cancel") { }
              catch (InvalidOperationException error) when (error.Message == (mode == 2 ? "finally" : "body") && mode != 0) { }
            Check(Registrations(caller) == 0 && Registrations(direct) == 0, "Terminal token registrations");
            CheckWorkingFields(enumerator);
            CheckWorkingFields(sequence);
            foreach (var entry in replay)
                Check(Equals(entry.Value, entry.Key.GetValue(sequence)), "Changed replay field: " + entry.Key.Name);
            if (read != null) Check(ReferenceEquals(captured, read()), "Terminal cleanup changed an escaped capture");
        }
        Check(cleaned == (scenario == "dispose-before-first" ? 0 : 4), "User finally count");
        return "working fields cleared; replay and escaped captures preserved";
    }

    sealed class ControlledContext : SynchronizationContext {
        readonly Queue<(SendOrPostCallback Callback, object? State)> callbacks = new();
        public override void Post(SendOrPostCallback callback, object? state) {
            callbacks.Enqueue((callback, state));
        }
        [MethodImpl(MethodImplOptions.NoInlining)]
        public void RunOne() {
            Check(callbacks.Count == 1, "Expected one queued gate continuation");
            var work = callbacks.Dequeue();
            var previous = Current;
            SetSynchronizationContext(this);
            try { work.Callback(work.State); }
            finally { SetSynchronizationContext(previous); }
            Check(callbacks.Count == 0, "Gate continuation did not finish");
        }
    }

    sealed class State {
        public IAsyncEnumerator<int>? Enumerator;
        public CancellationTokenSource? Linked;
        public WeakReference Context = new(null);
        public WeakReference Sync = new(null);
        public string PendingDispose = "none";
    }

    static void Check(bool value, string message) {
        if (!value) throw new Exception(message);
    }

    static object? Field(object value, string name) {
        var field = value.GetType().GetField(name, Fields);
        Check(field != null, "Missing runtime field: " + name);
        return field!.GetValue(value);
    }

    static int Registrations(CancellationTokenSource source) {
        var registrations = Field(source, "_registrations");
        if (registrations == null) return 0;
        int count = 0;
        for (var node = Field(registrations, "Callbacks"); node != null; node = Field(node, "Next"))
            count++;
        return count;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool Alive(WeakReference weak) => weak.IsAlive;

    static void Collect() {
        for (int i = 0; i < 3; i++) {
            GC.Collect();
            GC.WaitForPendingFinalizers();
        }
    }

    static bool Move(IAsyncEnumerator<int> enumerator) =>
        enumerator.MoveNextAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();

    static void Dispose(IAsyncEnumerator<int> enumerator) =>
        enumerator.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void CrossAwait(State state, TaskCompletionSource gate, string scenario, CancellationTokenSource direct) {
        object payload = new();
        var sync = new ControlledContext();
        state.Context = new(payload);
        state.Sync = new(sync);
        var previous = SynchronizationContext.Current;
        Marker.Value = payload;
        SynchronizationContext.SetSynchronizationContext(sync);
        ValueTask<bool> pending;
        try {
            pending = state.Enumerator!.MoveNextAsync();
        } finally {
            Marker.Value = null;
            SynchronizationContext.SetSynchronizationContext(previous);
        }
        Check(!pending.IsCompleted, "Expected a suspended await");
        try {
            if (scenario == "cancel") direct.Cancel();
            if (scenario.StartsWith("dispose-during")) {
                try {
                    Dispose(state.Enumerator!);
                    state.PendingDispose = "accepted";
                } catch (Exception ex) {
                    state.PendingDispose = ex.GetType().Name;
                }
            }
        } finally {
            gate.SetResult();
            sync.RunOne();
        }
        try {
            Check(pending.AsTask().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult(), "Yield after await");
            Check(scenario != "fault" && scenario != "cancel", "Expected terminal exception");
        } catch (OperationCanceledException) when (scenario == "cancel") { }
          catch (InvalidOperationException ex) when (scenario == "fault" && ex.Message == "body") { }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static State Exercise(MethodInfo method, string scenario, CancellationTokenSource direct, CancellationTokenSource caller) {
        var gate = new TaskCompletionSource();
        int mode = scenario == "fault" ? 1 : scenario == "dispose-finally-fault" ? 2 : scenario == "dispose-during-first-await" ? 3 : 0;
        var sequence = (IAsyncEnumerable<int>)method.Invoke(null, new object[] { direct.Token, gate.Task, mode })!;
        var enumerator = sequence.GetAsyncEnumerator(caller.Token);
        var state = new State { Enumerator = enumerator, Linked = (CancellationTokenSource)Field(enumerator, "<>x__combinedTokens")! };
        Check(state.Linked != null, "Linked token source");
        Check(Registrations(direct) == 1 && Registrations(caller) == 1, "Both callers must have one registration");
        if (scenario.EndsWith("before-first")) {
            if (scenario.StartsWith("dispose")) Dispose(enumerator);
            return state;
        }
        if (mode != 3) Check(Move(enumerator), "First yield");
        if (scenario == "dispose-at-yield" || scenario == "dispose-finally-fault") {
            try {
                Dispose(enumerator);
                Check(mode != 2, "Expected finally exception");
            } catch (InvalidOperationException ex) when (mode == 2 && ex.Message == "finally") { }
        } else {
            CrossAwait(state, gate, scenario, direct);
            if (scenario == "complete") Check(!Move(enumerator), "Completion");
            else if (!scenario.StartsWith("abandon") && scenario != "fault" && scenario != "cancel") Dispose(enumerator);
        }
        return state;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static (WeakReference Enumerator, WeakReference Linked) Release(State state) {
        var result = (new WeakReference(state.Enumerator), new WeakReference(state.Linked));
        state.Enumerator = null;
        state.Linked = null;
        return result;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool IsDisposed(State state) {
        try { _ = state.Linked!.Token; return false; }
        catch (ObjectDisposedException) { return true; }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static string Inspect(State state, string scenario, CancellationTokenSource direct, CancellationTokenSource caller) {
        bool abandoned = scenario.StartsWith("abandon");
        bool nulled = Field(state.Enumerator!, "<>x__combinedTokens") == null;
        bool disposed = IsDisposed(state);
        Check(nulled == !abandoned && disposed == !abandoned, "Terminal linked CTS cleanup");
        Check(Registrations(caller) == (abandoned ? 1 : 0), "Caller registration cleanup");
        if (scenario != "cancel") Check(Registrations(direct) == (abandoned ? 1 : 0), "Direct registration cleanup");
        Collect();
        bool contextAlive = Alive(state.Context);
        bool syncAlive = Alive(state.Sync);
        return $"null={nulled};disposed={disposed};context={contextAlive};sync={syncAlive};pendingDispose={state.PendingDispose}";
    }

    public static string Probe(MethodInfo method, string scenario) {
        using var direct = new CancellationTokenSource();
        using var caller = new CancellationTokenSource();
        var state = Exercise(method, scenario, direct, caller);
        bool abandoned = scenario.StartsWith("abandon");
        var summary = Inspect(state, scenario, direct, caller);
        var weak = Release(state);
        Collect();
        Check(!Alive(weak.Enumerator), "Enumerator retained after caller drops it");
        Check(!Alive(state.Context) && !Alive(state.Sync), "Captured contexts retained after caller drops the enumerator");
        Check(Alive(weak.Linked) == abandoned, "Linked CTS collectability with callers alive");
        if (abandoned) {
            direct.Dispose();
            caller.Dispose();
            Collect();
            Check(!Alive(weak.Linked), "Linked CTS retained after callers are disposed");
        }
        GC.KeepAlive(direct);
        GC.KeepAlive(caller);
        return summary;
    }
}`

        private func GetCurrentField(stateMachine object) object? {
            let field FieldInfo? = stateMachine
                .GetType()
                .GetField("<>2__current", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            Assert.NotNull(field)
            return field!!.GetValue(stateMachine)
        }

        private func GetCombinedTokens(enumerator object) CancellationTokenSource? {
            let field FieldInfo? = enumerator
                .GetType()
                .GetField("<>x__combinedTokens", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            Assert.NotNull(field)
            return cast[CancellationTokenSource](field!!.GetValue(enumerator))
        }

        private func AssertCtsDisposed(cts CancellationTokenSource) {
            Assert.Throws[ObjectDisposedException](
                () -> {
                    let _ = cts.Token
                }
            )
        }

        private func CompileAndRun(source string) Assembly {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let outPath = fixture.Compile(source, "Issue6575Executable", executable: true)
            IlVerifier.Verify(outPath)
            let assembly = EmittedFixture.Load(outPath)
            let program = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
            let entry MethodInfo? = program.GetMethod(
                "<Main>$$",
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
            )
            InvokeWithHangGuard(entry!!)
            return assembly
        }

        private func InvokeWithHangGuard(entry MethodInfo, timeoutMs int32 = 10_000) {
            var captured Exception? = nil
            let thread = Thread(
                () -> {
                    try {
                        entry.Invoke(
                            nil,
                            if entry.GetParameters().Length == 0 {
                                default([]?object?)
                            } else {
                                []object? {Array.Empty[string]()}
                            }
                        )
                    } catch (ex Exception) {
                        captured = ex
                    }
                }
            )
            thread.IsBackground = true
            thread.Start()
            let finished = thread.Join(timeoutMs)
            Assert.True(
                finished,
                "Compiled entry-point did not complete within " +
                    timeoutMs.ToString() +
                    " ms — possible incomplete async-iterator promise."
            )
            if captured != nil {
                throw InvalidOperationException("Compiled entry-point threw.", captured)
            }
        }

        private func CompileLibrary(source string) Assembly {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let outPath = fixture.Compile(source, "Issue6575Library", executable: false)
            IlVerifier.Verify(outPath)
            return EmittedFixture.Load(outPath)
        }

        private func GetIntField(assembly Assembly, name string) int32 {
            let program = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
            let field FieldInfo? = program.GetField(name, BindingFlags.Public | BindingFlags.Static)
            return int32(field!!.GetValue(nil)!!)
        }

        private func GetStringField(assembly Assembly, name string) string? {
            let program = assembly.GetTypes().Single((t Type) -> t.Name == "<Program>")
            let field FieldInfo? = program.GetField(name, BindingFlags.Public | BindingFlags.Static)
            return cast[string](field!!.GetValue(nil)!!)
        }
    }
}
