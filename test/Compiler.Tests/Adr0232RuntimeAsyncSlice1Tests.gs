// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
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

/// ADR-0232 Slice 1 (#6340): end-to-end driver, metadata, Portable PDB, ILVerify,
/// fallback, diagnostic, and live .NET 11 execution tests for opt-in Runtime Async.
open class Adr0232RuntimeAsyncSlice1Tests {
    private const MethodImplAsyncFlag int32 = 0x2000

    @Fact
    func CommandLine_RuntimeAsyncFlagForms_ParseCorrectly() {
        Assert.False(Program.ParseCommandLine([]string{"a.gs"}).RuntimeAsync)
        Assert.True(Program.ParseCommandLine([]string{"/runtime-async", "a.gs"}).RuntimeAsync)
        Assert.True(Program.ParseCommandLine([]string{"/runtime-async+", "a.gs"}).RuntimeAsync)
        Assert.False(Program.ParseCommandLine([]string{"/runtime-async-", "a.gs"}).RuntimeAsync)
        Assert.True(Program.ParseCommandLine([]string{"--runtime-async", "a.gs"}).RuntimeAsync)
        Assert.True(Program.ParseCommandLine([]string{"--runtime-async=on", "a.gs"}).RuntimeAsync)
        Assert.False(Program.ParseCommandLine([]string{"--runtime-async=off", "a.gs"}).RuntimeAsync)
        Assert.False(Program.ParseCommandLine([]string{"/runtime-async+", "/runtime-async-", "a.gs"}).RuntimeAsync)
    }

    @Fact
    func CoreTaskAndValueTaskMethods_EmitRuntimeAsyncMetadata_AndExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Core

import System
import System.Threading.Tasks

class Worker {
    var seed int32 = 10

    public async func InstanceTaskAsync(delta int32) int32 {
        await Task.Yield()
        let fast = await Task.FromResult(delta + 1)
        let configured = await Task.FromResult(fast * 2).ConfigureAwait(false)
        return this.seed + configured
    }

    public async func InstanceValueTaskAsync(x int32) ValueTask[int32] {
        await Task.Delay(1).ConfigureAwait(false)
        let vt = await ValueTask[int32](x + 5)
        let configuredVt = await ValueTask[int32](vt * 3).ConfigureAwait(false)
        return configuredVt
    }

    shared {
        public async func SharedVoidTaskAsync(tcs TaskCompletionSource[int32]) {
            await Task.Yield()
            tcs.SetResult(77)
        }

        public async func SharedVoidValueTaskAsync() ValueTask {
            await ValueTask.CompletedTask
            await ValueTask.CompletedTask.ConfigureAwait(false)
        }
    }
}

async func FreeComputeAsync(n int32) int32 {
    var sum = 0
    for var i = 1; i <= n; i++ {
        await Task.Yield()
        if i % 2 == 0 {
            let part = await Task.FromResult(i * 10)
            sum = sum + part
        } else {
            sum = sum + i
        }
    }
    return sum
}

public async func Main() int32 {
    let w = Worker{}
    let a = await w.InstanceTaskAsync(4)
    let b = await w.InstanceValueTaskAsync(2)
    let tcs = TaskCompletionSource[int32]()
    let bg = Worker.SharedVoidTaskAsync(tcs)
    let c = await tcs.Task
    await bg
    await Worker.SharedVoidValueTaskAsync()
    let d = await FreeComputeAsync(4)
    Console.WriteLine("$a,$b,$c,$d")
    return 0
}`
        let appPath = work.CompileApp("Probe.Core.dll", "Core.gs", source, runtimeAsync: true)

        // Metadata assertions: MethodImplAttributes.Async set, no state-machine structs, no [AsyncStateMachine].
        AssertHasRuntimeAsyncFlag(appPath, "Worker", "InstanceTaskAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Worker", "InstanceValueTaskAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Worker", "SharedVoidTaskAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Worker", "SharedVoidValueTaskAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "FreeComputeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "<Main>$$", expected: false)
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "AsyncStateMachineAttribute"))
        Assert.Equal("System.Threading.Tasks.Task`1<Int32>", ReturnTypeOf(appPath, "Worker", "InstanceTaskAsync"))
        Assert.Equal(
            "System.Threading.Tasks.ValueTask`1<Int32>",
            ReturnTypeOf(appPath, "Worker", "InstanceValueTaskAsync")
        )
        Assert.Equal("System.Threading.Tasks.Task", ReturnTypeOf(appPath, "Worker", "SharedVoidTaskAsync"))
        Assert.Equal("System.Threading.Tasks.ValueTask", ReturnTypeOf(appPath, "Worker", "SharedVoidValueTaskAsync"))
        Assert.Equal("System.Threading.Tasks.Task`1<Int32>", ReturnTypeOf(appPath, "<Program>", "Main"))
        Assert.Equal("Int32", ReturnTypeOf(appPath, "<Program>", "<Main>$$"))
        Assert.Equal(TokenOf(appPath, "<Program>", "<Main>$$"), EntryPointToken(appPath))
        Assert.Contains("AsyncHelpers::HandleAsyncEntryPoint", MemberRefNames(appPath))

        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "InstanceTaskAsync|InstanceValueTaskAsync|SharedVoidTaskAsync|SharedVoidValueTaskAsync|FreeComputeAsync|\\.Main$"
        )

        // 10 + (4+1)*2 = 20; (2+5)*3 = 21; 77; 1 + 20 + 3 + 40 = 64
        let stdout = work.Run(appPath, expectedExitCode: 0)
        Assert.Equal("20,21,77,64" + Environment.NewLine, stdout)
    }

    @Fact
    func DuckTypedAwaiters_NotifyAndCriticalNotify_SyncAsyncAndLoops_ExecuteOnNet11() {
        using let work = Workspace()
        using let fixture = CSharpFixture(`using System;
using System.Runtime.CompilerServices;
using System.Threading;

namespace CustomAwaiters;

public readonly struct NotifyOnlyAwaitable
{
    private readonly int _value;
    private readonly bool _completeSync;
    public NotifyOnlyAwaitable(int value, bool completeSync) { _value = value; _completeSync = completeSync; }
    public NotifyOnlyAwaiter GetAwaiter() => new NotifyOnlyAwaiter(_value, _completeSync);
}

public struct NotifyOnlyAwaiter : INotifyCompletion
{
    private readonly int _value;
    private readonly bool _completeSync;
    public NotifyOnlyAwaiter(int value, bool completeSync) { _value = value; _completeSync = completeSync; }
    public bool IsCompleted => _completeSync;
    public void OnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
    public int GetResult() => _value;
}

public readonly struct CriticalAwaitable
{
    private readonly int _value;
    private readonly bool _completeSync;
    public CriticalAwaitable(int value, bool completeSync) { _value = value; _completeSync = completeSync; }
    public CriticalAwaiter GetAwaiter() => new CriticalAwaiter(_value, _completeSync);
}

public struct CriticalAwaiter : ICriticalNotifyCompletion
{
    private readonly int _value;
    private readonly bool _completeSync;
    public CriticalAwaiter(int value, bool completeSync) { _value = value; _completeSync = completeSync; }
    public bool IsCompleted => _completeSync;
    public void OnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
    public void UnsafeOnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
    public int GetResult() => _value;
}

public sealed class RefAwaitable
{
    private readonly string _text;
    public RefAwaitable(string text) { _text = text; }
    public RefAwaiter GetAwaiter() => new RefAwaiter(_text);
}

public sealed class RefAwaiter : INotifyCompletion
{
    private readonly string _text;
    public RefAwaiter(string text) { _text = text; }
    public bool IsCompleted => false;
    public void OnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
    public string GetResult() => _text;
}`, assemblyName: "CustomAwaitersFixture")

        let source = `package Probe.Duck

import System
import System.Threading.Tasks
import CustomAwaiters

async func RunCustomAsync() string {
    var total = 0
    for var i = 1; i <= 3; i++ {
        let a = await NotifyOnlyAwaitable(i, completeSync: false)
        let b = await NotifyOnlyAwaitable(i * 10, completeSync: true)
        let c = await CriticalAwaitable(i * 100, completeSync: false)
        let d = await CriticalAwaitable(i * 1000, completeSync: true)
        total = total + a + b + c + d
    }
    let text = await RefAwaitable("ok")
    return "$text:$total"
}

public async func Main() int32 {
    let result = await RunCustomAsync()
    Console.WriteLine(result)
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.Duck.dll",
            "Duck.gs",
            source,
            runtimeAsync: true,
            extraReferences: []string{fixture.AssemblyPath}
        )
        File.Copy(
            fixture.AssemblyPath,
            Path.Combine(work.Root, Path.GetFileName(fixture.AssemblyPath)),
            overwrite: true
        )

        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "RunCustomAsync", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        let refs = MemberRefNames(appPath)
        Assert.Contains("AsyncHelpers::AwaitAwaiter", refs)
        Assert.Contains("AsyncHelpers::UnsafeAwaitAwaiter", refs)
        IlVerifier.Verify(
            appPath,
            []string{fixture.AssemblyPath},
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "RunCustomAsync|\\.Main$"
        )

        // (1+2+3) * (1 + 10 + 100 + 1000) = 6 * 1111 = 6666
        let stdout = work.Run(appPath, expectedExitCode: 0)
        Assert.Equal("ok:6666" + Environment.NewLine, stdout)
    }

    @Fact
    func StructAwaitableAndAwaiter_WithExplicitInterfaceMembers_EmitConstrainedCallvirt_AndExecuteOnNet11() {
        using let work = Workspace()
        using let fixture = CSharpFixture(`using System;
using System.Runtime.CompilerServices;
using System.Threading;

namespace ExplicitInterfaceAwaiters;

public interface IExplicitAwaiter : ICriticalNotifyCompletion
{
    bool IsCompleted { get; }
    int GetResult();
}

public interface IExplicitAwaitable
{
    ExplicitStructAwaiter GetAwaiter();
}

public struct ExplicitStructAwaiter : IExplicitAwaiter
{
    private readonly int _value;
    private readonly bool _completeSync;
    public ExplicitStructAwaiter(int value, bool completeSync) { _value = value; _completeSync = completeSync; }
    bool IExplicitAwaiter.IsCompleted => _completeSync;
    void INotifyCompletion.OnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
    void ICriticalNotifyCompletion.UnsafeOnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
    int IExplicitAwaiter.GetResult() => _value;
}

public readonly struct ExplicitStructAwaitable : IExplicitAwaitable
{
    private readonly int _value;
    private readonly bool _completeSync;
    public ExplicitStructAwaitable(int value, bool completeSync) { _value = value; _completeSync = completeSync; }
    ExplicitStructAwaiter IExplicitAwaitable.GetAwaiter() => new ExplicitStructAwaiter(_value, _completeSync);
}`, assemblyName: "ExplicitInterfaceAwaitersFixture")

        let source = `package Probe.ExplicitIface

import System
import ExplicitInterfaceAwaiters

async func RunExplicitAsync() int32 {
    let a = await ExplicitStructAwaitable(17, completeSync: false)
    let b = await ExplicitStructAwaitable(25, completeSync: true)
    return a + b
}

public async func Main() int32 {
    let total = await RunExplicitAsync()
    Console.WriteLine(total)
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.ExplicitIface.dll",
            "ExplicitIface.gs",
            source,
            runtimeAsync: true,
            extraReferences: []string{fixture.AssemblyPath}
        )
        File.Copy(
            fixture.AssemblyPath,
            Path.Combine(work.Root, Path.GetFileName(fixture.AssemblyPath)),
            overwrite: true
        )

        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "RunExplicitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        IlVerifier.Verify(
            appPath,
            []string{fixture.AssemblyPath},
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "RunExplicitAsync|\\.Main$"
        )
        Assert.Equal("42" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func AwaitInsideExpressionBlock_EmitsRuntimeAsync_AndPreservesStructReceiverSafety() {
        using let work = Workspace()
        let source = `package Probe.ExprBlock

import System
import System.Threading.Tasks

struct Adder {
    public var Base int32

    public func Add(delta int32) int32 {
        return this.Base + delta
    }
}

async func StructArgBlockExpressionAsync(pending Task[int32]) int32 {
    var s = Adder{Base: 10}
    return s.Add({
        let x = await pending
        x + 5
    })
}

async func TopLevelBlockExpressionAsync(pending Task[int32]) int32 {
    let value = {
        let x = await pending
        x * 2
    }
    return value
}

async func PendingAsync(v int32) int32 {
    await Task.Yield()
    return v
}

public async func Main() int32 {
    let t1 = PendingAsync(7)
    let t2 = PendingAsync(9)
    let r1 = await StructArgBlockExpressionAsync(t1)
    let r2 = await TopLevelBlockExpressionAsync(t2)
    Console.WriteLine("$r1,$r2")
    return 0
}`
        let appPath = work.CompileApp("Probe.ExprBlock.dll", "ExprBlock.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "StructArgBlockExpressionAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "TopLevelBlockExpressionAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "PendingAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "System.Runtime.CompilerServices.AsyncStateMachineAttribute"))
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "StructArgBlockExpressionAsync|TopLevelBlockExpressionAsync|PendingAsync|\\.Main$"
        )
        Assert.Equal("22,18" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func ByRefTypeSymbolLocal_AddressOfAcrossAwait_EmitsRuntimeAsync_AndReturnsCorrectValue() {
        using let work = Workspace()
        let source = `package Probe.ByRefLocal

import System
import System.Threading.Tasks

async func AddressOfLocalAcrossAwaitAsync() int32 {
    var x = 42
    var p = &x
    await Task.Delay(1)
    return *p
}

public async func Main() int32 {
    let v = await AddressOfLocalAcrossAwaitAsync()
    Console.WriteLine(v)
    return 0
}`
        let appPath = work.CompileApp("Probe.ByRefLocal.dll", "ByRefLocal.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "AddressOfLocalAcrossAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        Assert.False(HasCustomAttribute(appPath, "System.Runtime.CompilerServices.AsyncStateMachineAttribute"))
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "AddressOfLocalAcrossAwaitAsync|\\.Main$"
        )
        Assert.Equal("42" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func NonCorlibAwaitableNamesake_FallsBackToGenericAwaitAwaiter_InsteadOfSpecializedHelper() {
        using let work = Workspace()
        let namesakeLibPath = work.CompileNet11CSharpLibrary("FakeAwaitableNamesake", `using System;
using System.Runtime.CompilerServices;
using System.Threading;

namespace System.Runtime.CompilerServices
{
    public readonly struct ConfiguredTaskAwaitable
    {
        private readonly int _value;
        public ConfiguredTaskAwaitable(int value) { _value = value; }
        public FakeAwaiter GetAwaiter() => new FakeAwaiter(_value);

        public struct FakeAwaiter : INotifyCompletion
        {
            private readonly int _value;
            public FakeAwaiter(int value) { _value = value; }
            public bool IsCompleted => false;
            public void OnCompleted(Action continuation) => ThreadPool.QueueUserWorkItem(_ => continuation());
            public int GetResult() => _value;
        }
    }
}

namespace NamesakeFactory
{
    public static class AwaitableFactory
    {
        public static global::System.Runtime.CompilerServices.ConfiguredTaskAwaitable Create(int value)
            => new global::System.Runtime.CompilerServices.ConfiguredTaskAwaitable(value);
    }
}`)
        let source = `package Probe.NamesakeAwaitable

import System
import NamesakeFactory

async func RunNamesakeAsync() int32 {
    let result = await AwaitableFactory.Create(42)
    return result
}

public async func Main() int32 {
    let value = await RunNamesakeAsync()
    Console.WriteLine(value)
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.NamesakeAwaitable.dll",
            "NamesakeAwaitable.gs",
            source,
            runtimeAsync: true,
            extraReferences: []string{namesakeLibPath}
        )
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "RunNamesakeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        let refs = MemberRefNames(appPath)
        Assert.Contains("AsyncHelpers::AwaitAwaiter", refs)
        IlVerifier.Verify(
            appPath,
            []string{namesakeLibPath},
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "RunNamesakeAsync|\\.Main$"
        )
        Assert.Equal("42" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func InheritedInterfaceBridges_OnConstructedGenericBase_WithRuntimeAsyncMethods_VerifyAndExecuteOnNet11() {
        using let work = Workspace()
        let csharpLibPath = work.CompileNet11CSharpLibrary("GenericStaticBridgeFixture", `using System.Threading.Tasks;

namespace GenericStaticBridge;

public interface IClrStaticAsyncProvider<T>
{
    static abstract Task<T> MakeAsync(T value);
    static abstract ValueTask<T> MakeValueAsync(T value);
}`)
        let source = `package Probe.GenericBridge

import System
import System.Threading.Tasks
import GenericStaticBridge

interface IAsyncProvider[T] {
    func GetAsync() Task[T];
    func GetValueAsync() ValueTask[T];
}

open class BaseProvider[T] : IAsyncProvider[T] {
    var seed T

    public init(seed T) {
        this.seed = seed
    }

    public async func GetAsync() T {
        await Task.Yield()
        return this.seed
    }

    public async func GetValueAsync() ValueTask[T] {
        await Task.Yield()
        return this.seed
    }

    shared {
        public async func MakeAsync(value T) T {
            await Task.Yield()
            return value
        }

        public async func MakeValueAsync(value T) ValueTask[T] {
            await Task.Yield()
            return value
        }
    }
}

open class MiddleProvider[T] : BaseProvider[T] {
    var bonus T

    public init(seed T, bonus T) : base(seed) {
        this.bonus = bonus
    }

    public async func GetAsync() T {
        await Task.Yield()
        return this.bonus
    }

    public async func GetValueAsync() ValueTask[T] {
        await Task.Yield()
        return this.bonus
    }
}

// Re-lists IAsyncProvider[int32] and implements imported IClrStaticAsyncProvider[int32]:
// exercises both inherited instance reimplementation bridges (MiddleProvider[int32].GetAsync/GetValueAsync)
// and inherited static virtual bridges (BaseProvider[int32].MakeAsync/MakeValueAsync) on constructed generic bases.
class IntProvider : MiddleProvider[int32], IAsyncProvider[int32], IClrStaticAsyncProvider[int32] {
    public init(seed int32, bonus int32) : base(seed, bonus) { }
}

async func CallStaticAsync[P IClrStaticAsyncProvider[int32]](x int32) int32 {
    return await P.MakeAsync(x)
}

async func CallStaticValueAsync[P IClrStaticAsyncProvider[int32]](x int32) int32 {
    return await P.MakeValueAsync(x)
}

public async func Main() int32 {
    let provider IAsyncProvider[int32] = IntProvider(11, 19)
    let a = await provider.GetAsync()
    let b = await provider.GetValueAsync()
    let c = await CallStaticAsync[IntProvider](23)
    let d = await CallStaticValueAsync[IntProvider](29)
    Console.WriteLine("$a,$b,$c,$d")
    return 0
}`
        let appPath = work.CompileApp(
            "Probe.GenericBridge.dll",
            "GenericBridge.gs",
            source,
            runtimeAsync: true,
            extraReferences: []string{csharpLibPath}
        )
        AssertHasRuntimeAsyncFlag(appPath, "BaseProvider`1", "GetAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "BaseProvider`1", "GetValueAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "BaseProvider`1", "MakeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "BaseProvider`1", "MakeValueAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "MiddleProvider`1", "GetAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "MiddleProvider`1", "GetValueAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "CallStaticAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "CallStaticValueAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        IlVerifier.Verify(
            appPath,
            []string{csharpLibPath},
            ignoredErrorCodes: IlVerifier
                .KnownIssues
                .RuntimeAsync
                .Concat(IlVerifier.KnownIssues.StaticVirtualInterface),
            ignoredErrorScope: "BaseProvider`1\\.GetAsync|BaseProvider`1\\.GetValueAsync|BaseProvider`1\\.MakeAsync|BaseProvider`1\\.MakeValueAsync|MiddleProvider`1\\.GetAsync|MiddleProvider`1\\.GetValueAsync|CallStaticAsync|CallStaticValueAsync|\\.Main$"
        )
        Assert.Equal("19,19,23,29" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func ExceptionPropagationAcrossSuspension_ExecutesCleanlyOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Ex

import System
import System.Threading.Tasks

async func FailAfterYieldAsync() int32 {
    await Task.Yield()
    throw InvalidOperationException("boom-runtime-async")
}

func Main() int32 {
    try {
        let _ = FailAfterYieldAsync().GetAwaiter().GetResult()
        Console.WriteLine("unexpected")
        return 1
    } catch (ex InvalidOperationException) {
        Console.WriteLine(ex.Message)
        return 0
    }
}`
        let appPath = work.CompileApp("Probe.Ex.dll", "Ex.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "FailAfterYieldAsync", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))

        let stdout = work.Run(appPath, expectedExitCode: 0)
        Assert.Equal("boom-runtime-async" + Environment.NewLine, stdout)
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "FailAfterYieldAsync"
        )
    }

    @Fact
    func GenericClassAndMethod_EmitRuntimeAsync_AndExecuteOnNet11() {
        using let work = Workspace()
        let source = `package Probe.Generics

import System
import System.Threading.Tasks

class Box[T] {
    var item T

    public init(item T) {
        this.item = item
    }

    public async func ReadAsync() T {
        await Task.Yield()
        let t = Task.FromResult(this.item)
        return await t
    }
}

async func EchoAsync[T](value T) T {
    await Task.Yield()
    let task = Task.FromResult(value)
    return await task
}

public async func Main() int32 {
    let b = Box[string]("hello")
    let s = await b.ReadAsync()
    let n = await EchoAsync[int32](42)
    Console.WriteLine("$s:$n")
    return 0
}`
        let appPath = work.CompileApp("Probe.Generics.dll", "Generics.gs", source, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(appPath, "Box`1", "ReadAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "EchoAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        Assert.Empty(StateMachineTypeNames(appPath))
        IlVerifier.Verify(
            appPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "ReadAsync|EchoAsync|\\.Main$"
        )
        Assert.Equal("hello:42" + Environment.NewLine, work.Run(appPath, expectedExitCode: 0))
    }

    @Fact
    func AuthoredClassAsyncMain_InLibraryAndExe_AndTopLevelAwait_MatchAdr0232Contract() {
        using let work = Workspace()

        // 1. Library: authored async Main keeps Task<Int32> + Async bit, no <Main>$ stub, awaitable cross-assembly.
        let libSource = `package Probe.RtLib

import System.Threading.Tasks

class Runner {
    shared {
        public async func Main() int32 {
            await Task.Yield()
            return 41
        }
    }
}`
        let libPath = work.CompileLibrary("Probe.RtLib.dll", "RtLib.gs", libSource, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(libPath, "Runner", "Main", expected: true)
        Assert.Equal("System.Threading.Tasks.Task`1<Int32>", ReturnTypeOf(libPath, "Runner", "Main"))
        Assert.Equal(0, EntryPointToken(libPath))
        Assert.DoesNotContain("<Main>$$", MethodNames(libPath), StringComparer.Ordinal)
        Assert.Empty(StateMachineTypeNames(libPath))

        let consumerSource = `package Probe.RtConsumer

import System
import Probe.RtLib

async func SumAsync() int32 {
    let value = await Runner.Main().ConfigureAwait(false)
    return value + 1
}

Console.WriteLine(SumAsync().GetAwaiter().GetResult())`
        let consumerPath = work.CompileApp(
            "Probe.RtConsumer.dll",
            "RtConsumer.gs",
            consumerSource,
            runtimeAsync: true,
            extraReferences: []string{libPath}
        )
        Assert.Equal("42" + Environment.NewLine, work.Run(consumerPath, expectedExitCode: 0))

        // 2. Class-scoped authored async Main in exe: Main keeps Task<Int32> + Async, sibling <Main>$ is PE entry point.
        let clsExeSource = `package Probe.RtClsExe

import System
import System.Threading.Tasks

class Program {
    shared {
        public async func Main() int32 {
            await Task.Yield()
            Console.WriteLine("cls-rt-main")
            return 5
        }
    }
}`
        let clsExePath = work.CompileApp("Probe.RtClsExe.dll", "RtClsExe.gs", clsExeSource, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(clsExePath, "Program", "Main", expected: true)
        AssertHasRuntimeAsyncFlag(clsExePath, "Program", "<Main>$$", expected: false)
        Assert.Equal("System.Threading.Tasks.Task`1<Int32>", ReturnTypeOf(clsExePath, "Program", "Main"))
        Assert.Equal("Int32", ReturnTypeOf(clsExePath, "Program", "<Main>$$"))
        Assert.Equal(TokenOf(clsExePath, "Program", "<Main>$$"), EntryPointToken(clsExePath))
        Assert.Empty(StateMachineTypeNames(clsExePath))
        Assert.Contains("AsyncHelpers::HandleAsyncEntryPoint", MemberRefNames(clsExePath))
        Assert.Equal("cls-rt-main" + Environment.NewLine, work.Run(clsExePath, expectedExitCode: 5))
        IlVerifier.Verify(
            clsExePath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "\\.Main$"
        )

        // 3. Synthesized top-level await: private <Main>$Async with Async flag + public sync <Main>$ PE entry point.
        let tlsSource = `package Probe.RtTls

import System
import System.Threading.Tasks

await Task.Yield()
let v = await Task.FromResult(99)
Console.WriteLine("tls-$v")`
        let tlsPath = work.CompileApp("Probe.RtTls.dll", "RtTls.gs", tlsSource, runtimeAsync: true)
        AssertHasRuntimeAsyncFlag(tlsPath, "<Program>", "<Main>$$Async", expected: true)
        AssertHasRuntimeAsyncFlag(tlsPath, "<Program>", "<Main>$$", expected: false)
        Assert.Equal("System.Threading.Tasks.Task", ReturnTypeOf(tlsPath, "<Program>", "<Main>$$Async"))
        Assert.Equal("Void", ReturnTypeOf(tlsPath, "<Program>", "<Main>$$"))
        Assert.Equal(TokenOf(tlsPath, "<Program>", "<Main>$$"), EntryPointToken(tlsPath))
        Assert.Empty(StateMachineTypeNames(tlsPath))
        Assert.Contains("AsyncHelpers::HandleAsyncEntryPoint", MemberRefNames(tlsPath))
        Assert.Equal("tls-99" + Environment.NewLine, work.Run(tlsPath, expectedExitCode: 0))
        IlVerifier.Verify(
            tlsPath,
            Array.Empty[string](),
            ignoredErrorCodes: IlVerifier.KnownIssues.RuntimeAsync,
            ignoredErrorScope: "<Main>\\$$Async"
        )
    }

    @Fact
    func PermanentFallbacks_FallBackSilentlyToStateMachines_AndCoexistWithRuntimeAsync() {
        using let work = Workspace()
        let source = `package Probe.Fallbacks

import System
import System.Runtime.CompilerServices
import System.Threading.Tasks

struct CounterStruct {
    public var Value int32

    public async func StructInstanceAsync() int32 {
        this.Value = this.Value + 10
        await Task.Yield()
        return this.Value
    }
}

class Mixed {
    public async func EligibleRuntimeAsync(x int32) int32 {
        await Task.Yield()
        let v = await Task.FromResult(x + 1)
        return v
    }

    public async func TryCatchAsync() int32 {
        try {
            await Task.Yield()
            return 11
        } catch (Exception) {
            return -1
        }
    }

    public async func CompoundAwaitAsync() int32 {
        return await Task.FromResult(20) + await Task.FromResult(22)
    }

    @MethodImpl(MethodImplOptions.Synchronized)
    public async func SynchronizedFallbackAsync() int32 {
        await Task.Yield()
        return 33
    }

    public async func StackAllocFallbackAsync() int32 {
        let buf = stackalloc [4]int32
        buf[0] = 44
        let first = buf[0]
        await Task.Yield()
        return first
    }

    public async func AsyncVoidFallback(tcs TaskCompletionSource[int32]) void {
        await Task.Yield()
        tcs.SetResult(55)
    }

    public async func AsyncIteratorFallback() async sequence[int32] {
        await Task.Yield()
        yield 66
    }

    public async func AsyncLambdaHostAsync() int32 {
        let f = async func () int32 {
            await Task.Yield()
            return 77
        }
        return await f()
    }

    public suspend func SuspendFuncFallback() int32 {
        await Task.Yield()
        return 88
    }
}

public async func Main() int32 {
    let m = Mixed{}
    var s = CounterStruct{Value: 5}
    let r0 = await m.EligibleRuntimeAsync(9)
    let r1 = await s.StructInstanceAsync()
    let r2 = await m.TryCatchAsync()
    let r3 = await m.CompoundAwaitAsync()
    let r4 = await m.SynchronizedFallbackAsync()
    let r5 = await m.StackAllocFallbackAsync()
    let tcs = TaskCompletionSource[int32]()
    m.AsyncVoidFallback(tcs)
    let r6 = await tcs.Task
    var r7 = 0
    await for item in m.AsyncIteratorFallback() {
        r7 = item
    }
    let r8 = await m.AsyncLambdaHostAsync()
    let r9 = m.SuspendFuncFallback()
    Console.WriteLine("$r0,$r1,${s.Value},$r2,$r3,$r4,$r5,$r6,$r7,$r8,$r9")
    return 0
}`
        let appPath = work.CompileApp("Probe.Fallbacks.dll", "Fallbacks.gs", source, runtimeAsync: true)

        // Eligible methods (including Slice 2 promoted shapes) use Runtime Async; permanent fallbacks stay on ADR-0023.
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "EligibleRuntimeAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "CounterStruct", "StructInstanceAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "TryCatchAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "CompoundAwaitAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "AsyncLambdaHostAsync", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "<Program>", "Main", expected: true)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "SynchronizedFallbackAsync", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "StackAllocFallbackAsync", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "AsyncVoidFallback", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "AsyncIteratorFallback", expected: false)
        AssertHasRuntimeAsyncFlag(appPath, "Mixed", "SuspendFuncFallback", expected: false)
        Assert.NotEmpty(StateMachineTypeNames(appPath))

        let stdout = work.Run(appPath, expectedExitCode: 0)
        // r0=10, r1=15, s.Value=5 (struct copy semantics preserved), r2=11, r3=42, r4=33, r5=44, r6=55, r7=66, r8=77, r9=88
        Assert.Equal("10,15,5,11,42,33,44,55,66,77,88" + Environment.NewLine, stdout)
    }

    @Fact
    func PortablePdb_RuntimeAsyncMethod_HasSequencePointsLocalsCompilationOption_AndNoAsyncSteppingBlob() {
        using let work = Workspace()
        let source = `package Probe.Pdb

import System.Threading.Tasks

public async func StepTargetAsync(x int32) int32 {
    let doubled = x * 2
    let next = await Task.FromResult(doubled + 1)
    return next
}`
        let libPath = work.CompileLibrary(
            "Probe.Pdb.dll",
            "Pdb.gs",
            source,
            runtimeAsync: true,
            extraArgs: []string{"/debug:portable", "/deterministic+"}
        )
        let pdbPath = Path.ChangeExtension(libPath, ".pdb")
        Assert.True(File.Exists(pdbPath))

        let asyncSteppingGuid = Guid("54FD2AC5-E925-401A-9C2A-F94F171072F8")
        let compilationOptionsGuid = Guid("B5FEEC05-8CD0-4A83-96DA-466284BB4BD8")
        let stepToken = TokenOf(libPath, "<Program>", "StepTargetAsync")
        let stepHandle = cast[MethodDefinitionHandle](MetadataTokens.EntityHandle(stepToken))

        using let pdbStream = File.OpenRead(pdbPath)
        using let provider = MetadataReaderProvider.FromPortablePdbStream(pdbStream)
        let pdbReader = provider.GetMetadataReader()

        let debugInfo = pdbReader.GetMethodDebugInformation(stepHandle)
        Assert.NotEmpty(debugInfo.GetSequencePoints())

        var sawLocal = false
        for scopeHandle in pdbReader.GetLocalScopes(stepHandle) {
            let localScope = pdbReader.GetLocalScope(scopeHandle)
            for localHandle in localScope.GetLocalVariables() {
                let local = pdbReader.GetLocalVariable(localHandle)
                if pdbReader.GetString(local.Name) == "doubled" {
                    sawLocal = true
                }
            }
        }
        Assert.True(sawLocal, "Expected local 'doubled' in Portable PDB LocalVariable table.")

        var sawRuntimeAsyncOption = false
        var sawAsyncStepping = false
        for cdiHandle in pdbReader.CustomDebugInformation {
            let cdi = pdbReader.GetCustomDebugInformation(cdiHandle)
            let kind = pdbReader.GetGuid(cdi.Kind)
            if kind == asyncSteppingGuid {
                sawAsyncStepping = true
            } else if kind == compilationOptionsGuid {
                let text = Encoding.UTF8.GetString(pdbReader.GetBlobBytes(cdi.Value))
                if text.Contains("runtime-async\0on\0", StringComparison.Ordinal) {
                    sawRuntimeAsyncOption = true
                }
            }
        }
        Assert.False(sawAsyncStepping, "Runtime Async methods must not emit AsyncMethodSteppingInformation.")
        Assert.True(sawRuntimeAsyncOption, "Expected runtime-async=on in PDB CompilationOptions.")
    }

    @Fact
    func Driver_ReportsGS0645_AgainstNet10References_AndGS0646_OnManualMethodImplAsync() {
        using let work = Workspace()
        let manualSource = `package Probe.Diag
import System.Runtime.CompilerServices
@MethodImpl(MethodImplOptions.Async)
func Manual() { }`
        let (manualExit, manualOutput) = work.TryCompile(
            "Probe.Manual.dll",
            "Manual.gs",
            manualSource,
            "/target:library",
            runtimeAsync: false
        )
        Assert.NotEqual(0, manualExit)
        Assert.Contains("GS0646", manualOutput)

        let net10Refs = TryLocateNet10ReferencePaths()
        if net10Refs != nil {
            let asyncSource = `package Probe.Net10
import System.Threading.Tasks
async func Work() {
    await Task.CompletedTask
}`
            let (net10Exit, net10Output) = work.TryCompileWithReferences(
                "Probe.Net10.dll",
                "Net10.gs",
                asyncSource,
                "/target:library",
                "/targetframework:net10.0",
                runtimeAsync: true,
                net10Refs
            )
            Assert.NotEqual(0, net10Exit)
            Assert.Contains("GS0645", net10Output)
        }
    }

    @Fact
    func DefaultRuntimeAsyncOff_MatchesExplicitRuntimeAsyncMinus_ByteForByte() {
        using let work = Workspace()
        let source = `package Probe.Bytes
import System.Threading.Tasks
public async func Work(x int32) int32 {
    await Task.Yield()
    return x + 1
}`
        let defaultPath = work.CompileLibrary(
            "ProbeBytes.dll",
            "Default.gs",
            source,
            runtimeAsync: false,
            extraArgs: []string{"/assemblyname:ProbeBytes", "/debug:portable", "/deterministic+"}
        )
        let defaultPe = File.ReadAllBytes(defaultPath)
        let defaultPdb = File.ReadAllBytes(Path.ChangeExtension(defaultPath, ".pdb"))
        let explicitOffPath = work.CompileLibrary(
            "ProbeBytes.dll",
            "Default.gs",
            source,
            runtimeAsync: false,
            extraArgs: []string{"/assemblyname:ProbeBytes", "/runtime-async-", "/debug:portable", "/deterministic+"}
        )
        Assert.Equal(defaultPe, File.ReadAllBytes(explicitOffPath))
        Assert.Equal(defaultPdb, File.ReadAllBytes(Path.ChangeExtension(explicitOffPath, ".pdb")))
        AssertHasRuntimeAsyncFlag(explicitOffPath, "<Program>", "Work", expected: false)
        Assert.NotEmpty(StateMachineTypeNames(explicitOffPath))
    }

    private class SignatureNames : ISignatureTypeProvider[string, object] {
        func GetArrayType(elementType string, shape ArrayShape) string -> elementType + "[]"

        func GetByReferenceType(elementType string) string -> elementType + "&"

        func GetFunctionPointerType(signature MethodSignature[string]) string -> "fnptr"

        func GetGenericInstantiation(genericType string, typeArguments ImmutableArray[string]) string -> genericType +
            "<" +
            string.Join(",", typeArguments) + ">"

        func GetGenericMethodParameter(genericContext object, index int32) string -> "!!" + index.ToString()

        func GetGenericTypeParameter(genericContext object, index int32) string -> "!" + index.ToString()

        func GetModifiedType(modifier string, unmodifiedType string, isRequired bool) string -> unmodifiedType

        func GetPinnedType(elementType string) string -> elementType

        func GetPointerType(elementType string) string -> elementType + "*"

        func GetPrimitiveType(typeCode PrimitiveTypeCode) string -> typeCode.ToString()

        func GetSZArrayType(elementType string) string -> elementType + "[]"

        func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) string {
            let d = reader.GetTypeDefinition(handle)
            let ns = reader.GetString(d.Namespace)
            let name = reader.GetString(d.Name)
            return if ns.Length == 0 {
                name
            } else {
                ns + "." + name
            }
        }

        func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) string {
            let r = reader.GetTypeReference(handle)
            let ns = reader.GetString(r.Namespace)
            let name = reader.GetString(r.Name)
            return if ns.Length == 0 {
                name
            } else {
                ns + "." + name
            }
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext object,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) string -> reader
            .GetTypeSpecification(handle).DecodeSignature(this, genericContext)

        shared {
            internal let Instance SignatureNames = SignatureNames()
        }
    }

    private class Workspace : IDisposable {
        internal let Root string = Directory.CreateTempSubdirectory("gs_adr0232_").FullName

        func CompileNet11CSharpLibrary(assemblyName string, source string) string {
            let outputPath = Path.Combine(this.Root, assemblyName + ".dll")
            let refs = LocateNet11ReferencePaths().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToArray()
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                refs,
                CSharpCompilationOptions(
                    OutputKind.DynamicallyLinkedLibrary,
                    optimizationLevel: OptimizationLevel.Release
                )
            )
            using let stream = File.Create(outputPath)
            let result = compilation.Emit(stream)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return outputPath
        }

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
            return this.TryCompileWithReferences(
                outputName,
                fileName,
                source,
                targetSwitch,
                "/targetframework:net11.0",
                runtimeAsync,
                refs,
                extraArgs
            )
        }

        func TryCompileWithReferences(
            outputName string,
            fileName string,
            source string,
            targetSwitch string,
            tfmSwitch string,
            runtimeAsync bool,
            references IReadOnlyList[string],
            extraArgs IReadOnlyList[string]? = nil
        )(ExitCode int32, Output string) {
            let sourcePath = Path.Combine(this.Root, fileName)
            let outputPath = Path.Combine(this.Root, outputName)
            File.WriteAllText(sourcePath, source)
            let args = List[string]{"/out:" + outputPath, targetSwitch, tfmSwitch, "/nowarn:GS9100"}
            if runtimeAsync {
                args.Add("/runtime-async+")
            }
            if extraArgs != nil {
                for arg in extraArgs {
                    args.Add(arg)
                }
            }
            for reference in references {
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

        private func ReturnTypeOf(assemblyPath string, typeName string, methodName string) string {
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
                        return methodDef.DecodeSignature(SignatureNames.Instance, genericContext: "").ReturnType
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

        private func EntryPointToken(assemblyPath string) int32 {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            return pe.PEHeaders.CorHeader!!.EntryPointTokenOrRelativeVirtualAddress
        }

        private func MethodNames(assemblyPath string) List[string] {
            let names = List[string]()
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for handle in reader.MethodDefinitions {
                names.Add(reader.GetString(reader.GetMethodDefinition(handle).Name))
            }
            return names
        }

        private func StateMachineTypeNames(assemblyPath string) List[string] {
            let names = List[string]()
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for handle in reader.TypeDefinitions {
                let name = reader.GetString(reader.GetTypeDefinition(handle).Name)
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
            for handle in reader.CustomAttributes {
                let attr = reader.GetCustomAttribute(handle)
                if attr.Constructor.Kind == HandleKind.MemberReference {
                    let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor))
                    if memberRef.Parent.Kind == HandleKind.TypeReference {
                        let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](memberRef.Parent))
                        if reader.GetString(typeRef.Name) == attributeTypeName {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func MemberRefNames(assemblyPath string) HashSet[string] {
            let result = HashSet[string](StringComparer.Ordinal)
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for handle in reader.MemberReferences {
                let mr = reader.GetMemberReference(handle)
                let memberName = reader.GetString(mr.Name)
                if mr.Parent.Kind == HandleKind.TypeReference {
                    let tr = reader.GetTypeReference(cast[TypeReferenceHandle](mr.Parent))
                    result.Add(reader.GetString(tr.Name) + "::" + memberName)
                }
            }
            return result
        }

        private func LocateNet11DotnetHost() string {
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) && string.Equals(
                Path.GetFileNameWithoutExtension(processPath),
                "dotnet",
                StringComparison.OrdinalIgnoreCase
            ) {
                return processPath
            }
            return "dotnet"
        }

        private func LocateNet11ReferencePaths()[]string {
            let candidates = List[string]()
            let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
            if !string.IsNullOrEmpty(dotnetRoot) {
                candidates.Add(dotnetRoot)
            }
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) {
                let processDir = Path.GetDirectoryName(processPath)
                if !string.IsNullOrEmpty(processDir) {
                    candidates.Add(processDir)
                }
            }
            candidates.Add("/usr/local/share/dotnet")
            candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
            candidates.Add("/usr/share/dotnet")
            for root in candidates {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                for dir in Directory.GetDirectories(packRoot, "11.*").OrderByDescending(
                    (d string) -> d,
                    StringComparer.Ordinal
                ) {
                    let refDir = Path.Combine(dir, "ref", "net11.0")
                    if Directory.Exists(refDir) {
                        return Directory.GetFiles(refDir, "*.dll")
                    }
                }
            }
            if Environment.Version.Major >= 11 {
                return ReferenceClosure.TrustedPlatformAssemblies().ToArray()
            }
            throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
        }

        private func TryLocateNet10ReferencePaths()([]string)? {
            let candidates = List[string]()
            let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
            if !string.IsNullOrEmpty(dotnetRoot) {
                candidates.Add(dotnetRoot)
            }
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) {
                let processDir = Path.GetDirectoryName(processPath)
                if !string.IsNullOrEmpty(processDir) {
                    candidates.Add(processDir)
                }
            }
            candidates.Add("/usr/local/share/dotnet")
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dotnet"))
            candidates.Add("/usr/share/dotnet")
            for root in candidates {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                for dir in Directory.GetDirectories(packRoot, "10.*").OrderByDescending(
                    (d string) -> d,
                    StringComparer.Ordinal
                ) {
                    let refDir = Path.Combine(dir, "ref", "net10.0")
                    if Directory.Exists(refDir) {
                        return Directory.GetFiles(refDir, "*.dll")
                    }
                }
            }
            return nil
        }
    }
}
