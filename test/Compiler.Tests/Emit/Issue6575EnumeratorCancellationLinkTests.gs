// <copyright file="Issue6575EnumeratorCancellationLinkTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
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
        await for _ in Stream(directCts.Token).WithCancellation(withCts.Token) { }
    } catch (OperationCanceledException) {
        directCanceled = 1
    }

    using let directCts2 = CancellationTokenSource()
    using let withCts2 = CancellationTokenSource()
    withCts2.Cancel()
    try {
        await for _ in Stream(directCts2.Token).WithCancellation(withCts2.Token) { }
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
    } catch (OperationCanceledException) { }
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

    shared {
        private func GetCurrentField(stateMachine object) object? {
            let field FieldInfo? = stateMachine.GetType().GetField(
                "<>2__current",
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
            )
            Assert.NotNull(field)
            return field!!.GetValue(stateMachine)
        }

        private func GetCombinedTokens(enumerator object) CancellationTokenSource? {
            let field FieldInfo? = enumerator.GetType().GetField(
                "<>x__combinedTokens",
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
            )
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
            let outPath = CompileToFile(source, target: "exe")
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
                "Compiled entry-point did not complete within " + timeoutMs.ToString() +
                    " ms — possible incomplete async-iterator promise."
            )
            if captured != nil {
                throw InvalidOperationException("Compiled entry-point threw.", captured)
            }
        }

        private func CompileLibrary(source string) Assembly {
            let outPath = CompileToFile(source, target: "library")
            return EmittedFixture.Load(outPath)
        }

        private func CompileToFile(source string, target string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6575_").FullName
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var compileExit int32
            try {
                compileExit = Program.Main(
                    []string{"/out:" + outPath, "/target:" + target, "/targetframework:net10.0", srcPath}
                )
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
            IlVerifier.Verify(outPath)
            return outPath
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
