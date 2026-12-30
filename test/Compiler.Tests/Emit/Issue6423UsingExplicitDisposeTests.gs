// <copyright file="Issue6423UsingExplicitDisposeTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Text
import Xunit

/// Issue #6423: `using` and `await using` over types whose `IDisposable` or
/// `IAsyncDisposable` implementation is explicit must dispatch through the
/// interface method (`callvirt IDisposable::Dispose` / `constrained. T; callvirt`
/// for value types and type parameters) instead of calling a private explicit
/// method directly or boxing a value type.
open class Issue6423UsingExplicitDisposeTests {
    @Fact
    func UsingLet_SameAssemblyClassExplicitIDisposable_DisposesViaInterface() {
        let source = `package Repro
import System

public class Resource : IDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("disposed;")
    }
}

public class DualResource : IDisposable {
    public func Dispose() {
        Console.Write("wrong-public;")
    }

    public func (IDisposable) Dispose() {
        Console.Write("explicit-iface;")
    }
}

public shared class Program {
    public func Main(args []string) int32 {
        {
            using let r = Resource()
            Console.Write("body1;")
        }
        {
            using var r2 = Resource()
            Console.Write("body2;")
        }
        {
            using let d = DualResource()
            Console.Write("body3;")
        }
        return 0
    }
}`
        let output = CompileAndRun(source)
        Assert.Equal(
            Encoding.UTF8.GetBytes("body1;disposed;body2;disposed;body3;explicit-iface;"),
            Encoding.UTF8.GetBytes(output)
        )
    }

    @Fact
    func UsingLet_StructExplicitIDisposable_UsesConstrainedWithoutBoxing() {
        let source = `package Probe
import System

public struct CounterStruct : IDisposable {
    public var DisposedCount int32

    public func (IDisposable) Dispose() {
        this.DisposedCount = this.DisposedCount + 1
        Console.Write("s-disposed:" + this.DisposedCount.ToString() + ";")
    }
}

public shared class Program {
    public func DisposeLocal() {
        using let s = CounterStruct{}
        Console.Write("local-body;")
    }

    public func ObserveMutatedStorage() Func[int32] {
        using let s = CounterStruct{}
        Console.Write("captured-body;")
        return () -> s.DisposedCount
    }

    public func Main(args []string) int32 {
        DisposeLocal()
        let read = ObserveMutatedStorage()
        Console.Write("count=" + read().ToString() + ";")
        return 0
    }
}`
        let (dllPath, output) = CompileVerifyAndRun(source)
        try {
            Assert.Equal(
                Encoding.UTF8.GetBytes("local-body;s-disposed:1;captured-body;s-disposed:1;count=1;"),
                Encoding.UTF8.GetBytes(output)
            )
            // Verify IL of DisposeLocal emits `constrained.` (0xFE 0x16) and never `box` (0x8C).
            let ilBytes = ReadMethodIlBytes(dllPath, "Program", "DisposeLocal")
            Assert.True(ContainsConstrainedOpcode(ilBytes), "Expected constrained. prefix in Program.DisposeLocal IL.")
            Assert.False(ContainsBoxOpcode(ilBytes), "Did not expect box opcode in Program.DisposeLocal IL.")
        } finally {
            TryDeleteParentDir(dllPath)
        }
    }

    @Fact
    func UsingLet_CrossAssemblyGSharpAndCSharpExplicitIDisposable_ClassAndStruct() {
        let gsLibSource = `package GsLib
import System

public open class ExplicitBase : IDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("gslib-base;")
    }
}

public class ExplicitClass : IDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("gslib-class;")
    }
}

public struct ExplicitStruct : IDisposable {
    public var Count int32

    public func (IDisposable) Dispose() {
        this.Count = this.Count + 1
        Console.Write("gslib-struct:" + this.Count.ToString() + ";")
    }
}`
        let csLibSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace CsLib
{
    public class ExplicitCsClass : IDisposable, IAsyncDisposable
    {
        void IDisposable.Dispose() => Console.Write("cslib-class;");
        ValueTask IAsyncDisposable.DisposeAsync()
        {
            Console.Write("cslib-class-async;");
            return ValueTask.CompletedTask;
        }
    }

    public struct ExplicitCsStruct : IDisposable, IAsyncDisposable
    {
        public int Count;
        void IDisposable.Dispose()
        {
            Count++;
            Console.Write($"cslib-struct:{Count};");
        }
        ValueTask IAsyncDisposable.DisposeAsync()
        {
            Count++;
            Console.Write($"cslib-struct-async:{Count};");
            return ValueTask.CompletedTask;
        }
    }
}`
        let appSource = `package Consumer
import System
import System.Threading.Tasks
import GsLib
import CsLib

class DerivedFromGsBase : ExplicitBase {}

func ObserveGsStruct() Func[int32] {
    using let s = ExplicitStruct{}
    return () -> s.Count
}

func ObserveCsStruct() Func[int32] {
    using let s = ExplicitCsStruct{}
    return () -> s.Count
}

async func ExerciseAsync() {
    {
        await using let c = ExplicitCsClass()
    }
    {
        await using let s = ExplicitCsStruct{}
    }
}

public shared class Program {
    public func Main(args []string) int32 {
        {
            using let c = ExplicitClass()
        }
        {
            using let d = DerivedFromGsBase()
        }
        let gsRead = ObserveGsStruct()
        Console.Write("gs=" + gsRead().ToString() + ";")
        {
            using let cc = ExplicitCsClass()
        }
        let csRead = ObserveCsStruct()
        Console.Write("cs=" + csRead().ToString() + ";")
        ExerciseAsync().GetAwaiter().GetResult()
        return 0
    }
}`
        let output = CompileAndRunCrossAssembly(gsLibSource, csLibSource, appSource)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "gslib-class;gslib-base;gslib-struct:1;gs=1;cslib-class;cslib-struct:1;cs=1;cslib-class-async;cslib-struct-async:1;"
            ),
            Encoding.UTF8.GetBytes(output)
        )
    }

    @Fact
    func UsingLet_GenericClassStructTypeParamDerivedAndInterfaceExplicitIDisposable() {
        let source = `package Probe
import System

public interface IMyResource : IDisposable {}

public open class ExplicitBase : IDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("base-disp;")
    }
}

public class DerivedRes : ExplicitBase {}

public class IfaceRes : IMyResource {
    public func (IDisposable) Dispose() {
        Console.Write("iface-disp;")
    }
}

public class GenClass[T] : IDisposable {
    public let Tag T

    public init(tag T) {
        this.Tag = tag
    }

    public func (IDisposable) Dispose() {
        Console.Write("gclass:" + this.Tag.ToString() + ";")
    }
}

public struct GenStruct[T] : IDisposable {
    public var Tag T
    public var Count int32

    public func (IDisposable) Dispose() {
        this.Count = this.Count + 1
        Console.Write("gstruct:" + this.Tag.ToString() + ":" + this.Count.ToString() + ";")
    }
}

public shared class Program {
    public func UseGenericClass[T](value T) {
        using let c = GenClass[T](value)
    }

    public func UseGenericStruct[T](value T) {
        using let s = GenStruct[T]{Tag: value}
    }

    public func UseTypeParam[T IDisposable](value T) {
        using let r = value
    }

    public func UseInterface(res IMyResource) {
        using let r = res
    }

    public func Main(args []string) int32 {
        {
            using let d = DerivedRes()
        }
        UseInterface(IfaceRes())
        {
            using let gc = GenClass[int32](7)
        }
        {
            using let gs = GenStruct[string]{Tag: "ok"}
        }
        UseGenericClass[int32](9)
        UseGenericStruct[string]("open")
        UseTypeParam[DerivedRes](DerivedRes())
        UseTypeParam[GenStruct[int32]](GenStruct[int32]{Tag: 4})
        return 0
    }
}`
        let output = CompileAndRun(source)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "base-disp;iface-disp;gclass:7;gstruct:ok:1;gclass:9;gstruct:open:1;base-disp;gstruct:4:1;"
            ),
            Encoding.UTF8.GetBytes(output)
        )
    }

    @Fact
    func UsingAndAwaitUsing_NullableClassAndNullableStruct_ExplicitIDisposableAndIAsyncDisposable() {
        let source = `package Probe
import System
import System.Threading.Tasks

public class ExplicitRef : IDisposable, IAsyncDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("ref-sync;")
    }

    public async func (IAsyncDisposable) DisposeAsync() ValueTask {
        await Task.Yield()
        Console.Write("ref-async;")
    }
}

public struct ExplicitVal : IDisposable, IAsyncDisposable {
    public var Tag int32

    public func (IDisposable) Dispose() {
        Console.Write("val-sync:" + this.Tag.ToString() + ";")
    }

    public async func (IAsyncDisposable) DisposeAsync() ValueTask {
        await Task.Yield()
        Console.Write("val-async:" + this.Tag.ToString() + ";")
    }
}

func MakeRef(present bool) ExplicitRef? {
    return if present { ExplicitRef() } else { nil }
}

func MakeVal(present bool, tag int32) ExplicitVal? {
    return if present { ExplicitVal{Tag: tag} } else { nil }
}

func SyncRun(present bool) {
    using let r = MakeRef(present)
    using let v = MakeVal(present, 11)
    Console.Write("sync:" + present.ToString() + ";")
}

async func AsyncRun(present bool) {
    await using let r = MakeRef(present)
    await using let v = MakeVal(present, 22)
    await Task.Yield()
    Console.Write("async:" + present.ToString() + ";")
}

SyncRun(true)
SyncRun(false)
AsyncRun(true).GetAwaiter().GetResult()
AsyncRun(false).GetAwaiter().GetResult()`
        let output = CompileAndRun(source)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "sync:True;val-sync:11;ref-sync;sync:False;async:True;val-async:22;ref-async;async:False;"
            ),
            Encoding.UTF8.GetBytes(output)
        )
    }

    @Fact
    func AwaitUsing_ExplicitIAsyncDisposable_StateMachineAndIteratorsAndTypeParam() {
        let source = `package Probe
import System
import System.Threading.Tasks

public open class BaseAsyncRes : IAsyncDisposable {
    public async func (IAsyncDisposable) DisposeAsync() ValueTask {
        await Task.Yield()
        Console.Write("base-async;")
    }
}

public class DerivedAsyncRes : BaseAsyncRes {}

public class SyncRes : IDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("sync-in-iter;")
    }
}

public struct AsyncStruct : IAsyncDisposable {
    public var Count int32

    public func (IAsyncDisposable) DisposeAsync() ValueTask {
        this.Count = this.Count + 1
        Console.Write("astruct:" + this.Count.ToString() + ";")
        return ValueTask.CompletedTask
    }
}

public class GenAsyncClass[T] : IAsyncDisposable {
    public let Tag T

    public init(tag T) {
        this.Tag = tag
    }

    public async func (IAsyncDisposable) DisposeAsync() ValueTask {
        await Task.Yield()
        Console.Write("gasync:" + this.Tag.ToString() + ";")
    }
}

func SyncIter() sequence[int32] {
    using let r = SyncRes()
    yield 1
    yield 2
}

async func AsyncIter() async sequence[int32] {
    await using let r = DerivedAsyncRes()
    yield 10
    await Task.Yield()
    yield 20
}

async func UseAsyncTypeParam[T IAsyncDisposable](value T) {
    await using let r = value
    await Task.Yield()
}

async func ObserveAsyncStruct() Func[int32] {
    await using let s = AsyncStruct{}
    await Task.Yield()
    return () -> s.Count
}

async func RunAll() {
    for x in SyncIter() {
        Console.Write("si:" + x.ToString() + ";")
    }
    await for y in AsyncIter() {
        Console.Write("ai:" + y.ToString() + ";")
    }
    {
        await using let g = GenAsyncClass[int32](5)
    }
    await UseAsyncTypeParam[DerivedAsyncRes](DerivedAsyncRes())
    await UseAsyncTypeParam[AsyncStruct](AsyncStruct{})
    let read = await ObserveAsyncStruct()
    Console.Write("ascount=" + read().ToString() + ";")
}

RunAll().GetAwaiter().GetResult()`
        let output = CompileAndRun(source)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "si:1;si:2;sync-in-iter;ai:10;ai:20;base-async;gasync:5;base-async;astruct:1;astruct:1;ascount=1;"
            ),
            Encoding.UTF8.GetBytes(output)
        )
    }

    @Fact
    func AwaitUsing_ExplicitIAsyncDisposable_RuntimeAsync_Net11() {
        let source = `package Probe.RtAsync6423

import System
import System.Threading.Tasks

public class ExplicitAsyncClass : IAsyncDisposable {
    public async func (IAsyncDisposable) DisposeAsync() ValueTask {
        await Task.Yield()
        Console.Write("rt-class-async;")
    }
}

public struct ExplicitAsyncStruct : IAsyncDisposable {
    public var Tag int32

    public async func (IAsyncDisposable) DisposeAsync() ValueTask {
        await Task.Yield()
        Console.Write("rt-struct-async:" + this.Tag.ToString() + ";")
    }
}

public class ExplicitSyncClass : IDisposable {
    public func (IDisposable) Dispose() {
        Console.Write("rt-sync;")
    }
}

async func ExerciseAsync() int32 {
    using let sc = ExplicitSyncClass()
    await using let ac = ExplicitAsyncClass()
    await using let st = ExplicitAsyncStruct{Tag: 3}
    await Task.Yield()
    Console.Write("rt-body;")
    return 0
}

public async func Main() int32 {
    return await ExerciseAsync()
}`
        let output = CompileVerifyAndRunNet11RuntimeAsync(source)
        Assert.Equal(
            Encoding.UTF8.GetBytes("rt-body;rt-struct-async:3;rt-class-async;rt-sync;"),
            Encoding.UTF8.GetBytes(output)
        )
    }

    @Fact
    func UsingLet_PatternRefStructDispose_PreservedAndNonDisposableRejected() {
        let source = `package Probe
import System

ref struct RefResource {
    public func Dispose() {
        Console.Write("ref-struct-disposed;")
    }
}

func Run() {
    using let r = RefResource{}
    Console.Write("body;")
}

Run()`
        let output = CompileAndRun(source)
        Assert.Equal(Encoding.UTF8.GetBytes("body;ref-struct-disposed;"), Encoding.UTF8.GetBytes(output))

        let badSource = `package Probe
import System

class Plain {}

func Run() {
    using let p = Plain()
}`
        let errors = CompileExpectingErrors(badSource)
        Assert.Contains(errors, (e string) -> e.Contains("GS0119"))
    }

    shared {
        private func CompileAndRun(source string) string {
            let (dllPath, output) = CompileVerifyAndRun(source)
            TryDeleteParentDir(dllPath)
            return output
        }

        private func CompileVerifyAndRun(source string)(DllPath string, Output string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue6423_").FullName
            var succeeded = false
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                let (exitCode, compileOutput) = InvokeGsc(args)
                Assert.True(exitCode == 0, "gsc failed:\n$compileOutput")
                IlVerifier.Verify(outPath)
                let output = RunDotnetExec(tempDir, outPath, "dotnet")
                succeeded = true
                return (outPath, output)
            } finally {
                if !succeeded {
                    TryDeleteDir(tempDir)
                }
            }
        }

        private func CompileAndRunCrossAssembly(gsLibSource string, csLibSource string, appSource string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue6423_xasm_").FullName
            try {
                // 1. Compile G# library.
                let gsLibSrc = Path.Combine(tempDir, "GsLib.gs")
                let gsLibDll = Path.Combine(tempDir, "GsLib.dll")
                File.WriteAllText(gsLibSrc, gsLibSource)
                let (gsLibExit, gsLibOut) = InvokeGsc(
                    []string{"/out:" + gsLibDll, "/target:library", "/targetframework:net10.0", gsLibSrc}
                )
                Assert.True(gsLibExit == 0, "gsc failed for GsLib:\n$gsLibOut")
                IlVerifier.Verify(gsLibDll)

                // 2. Compile C# library.
                let csDir = Path.Combine(tempDir, "cslib")
                Directory.CreateDirectory(csDir)
                File.WriteAllText(Path.Combine(csDir, "CsLib.cs"), csLibSource)
                DefaultInterfaceMethodsEmitTests.WriteIsolatedCsProject(
                    Path.Combine(csDir, "CsLib.csproj"),
                    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Library</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <AssemblyName>CsLib</AssemblyName>
  </PropertyGroup>
</Project>`
                )
                RunDotnetCli(csDir, []string{"restore"})
                RunDotnetCli(csDir, []string{"build", "-c", "Release", "--nologo", "--no-restore"})
                let csLibBuiltDll = Path.Combine(csDir, "bin", "Release", "net10.0", "CsLib.dll")
                let csLibDll = Path.Combine(tempDir, "CsLib.dll")
                File.Copy(csLibBuiltDll, csLibDll, overwrite: true)

                // 3. Compile consumer G# app referencing both libraries.
                let appSrc = Path.Combine(tempDir, "App.gs")
                let appDll = Path.Combine(tempDir, "App.dll")
                File.WriteAllText(appSrc, appSource)
                let args = List[string]{
                    "/out:" + appDll,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/reference:" + gsLibDll,
                    "/reference:" + csLibDll
                }
                for reference in TrustedPlatformAssemblies() {
                    args.Add("/reference:" + reference)
                }
                args.Add(appSrc)
                let (appExit, appOut) = InvokeGsc(args.ToArray())
                Assert.True(appExit == 0, "gsc failed for App:\n$appOut")
                IlVerifier.Verify(appDll, additionalReferences: []string{gsLibDll, csLibDll})
                return RunDotnetExec(tempDir, appDll, "dotnet")
            } finally {
                TryDeleteDir(tempDir)
            }
        }

        private func CompileVerifyAndRunNet11RuntimeAsync(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue6423_rtasync_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "RtAsync.gs")
                let outPath = Path.Combine(tempDir, "RtAsync.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{
                    "/out:" + outPath,
                    "/target:exe",
                    "/targetframework:net11.0",
                    "/runtime-async+",
                    "/nowarn:GS9100"
                }
                for reference in LocateNet11ReferencePaths() {
                    args.Add("/reference:" + reference)
                }
                args.Add(srcPath)
                let (exitCode, compileOutput) = InvokeGsc(args.ToArray())
                Assert.True(exitCode == 0, "gsc (/runtime-async+) failed:\n$compileOutput")
                IlVerifier.Verify(outPath, Array.Empty[string]())
                // Confirm ExerciseAsync carries MethodImplAttributes.Async (0x2000).
                using let stream = File.OpenRead(outPath)
                using let pe = PEReader(stream)
                let reader = pe.GetMetadataReader()
                var foundExercise = false
                for typeHandle in reader.TypeDefinitions {
                    let td = reader.GetTypeDefinition(typeHandle)
                    if reader.GetString(td.Name) != "<Program>" {
                        continue
                    }
                    for mh in td.GetMethods() {
                        let md = reader.GetMethodDefinition(mh)
                        if reader.GetString(md.Name) == "ExerciseAsync" {
                            foundExercise = true
                            Assert.True((int32(md.ImplAttributes) & 0x2000) != 0, "Expected RuntimeAsync flag.")
                        }
                    }
                }
                Assert.True(foundExercise, "Expected <Program>.ExerciseAsync method.")
                return RunDotnetExec(tempDir, outPath, LocateNet11DotnetHost())
            } finally {
                TryDeleteDir(tempDir)
            }
        }

        private func CompileExpectingErrors(source string) List[string] {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue6423_err_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let (exitCode, combined) = InvokeGsc(
                    []string{"/out:" + outPath, "/target:library", "/targetframework:net10.0", srcPath}
                )
                Assert.True(exitCode != 0, "expected gsc to report errors but it succeeded")
                return combined.Split(Environment.NewLine).Where((l string) -> !string.IsNullOrWhiteSpace(l)).ToList()
            } finally {
                TryDeleteDir(tempDir)
            }
        }

        private func InvokeGsc(args []string)(ExitCode int32, Output string) {
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var exitCode int32
            try {
                exitCode = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return (exitCode, compileOut.ToString() + compileErr.ToString())
        }

        private func RunDotnetExec(workingDir string, dllPath string, dotnetExe string) string {
            let (exitCode, stdout, stderr) = RunProcess(
                workingDir,
                dotnetExe,
                []string{"exec", "--runtimeconfig", Path.ChangeExtension(dllPath, ".runtimeconfig.json"), dllPath},
                timeoutMs: 30_000
            )
            Assert.True(exitCode == 0, "exited $exitCode\nstdout:\n$stdout\nstderr:\n$stderr")
            return stdout.ReplaceLineEndings(Environment.NewLine)
        }

        private func RunDotnetCli(workingDir string, args []string) {
            let (exitCode, stdout, stderr) = RunProcess(workingDir, "dotnet", args, timeoutMs: 60_000)
            Assert.True(exitCode == 0, "dotnet failed ($exitCode):\n$stdout\n$stderr")
        }

        private func RunProcess(workingDir string, fileName string, args []string, timeoutMs int32)(
            ExitCode int32,
            Stdout string,
            Stderr string
        ) {
            let psi = ProcessStartInfo(fileName){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = workingDir
            }
            for arg in args {
                psi.ArgumentList.Add(arg)
            }
            using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start $fileName")
            let stdoutTask = proc.StandardOutput.ReadToEndAsync()
            let stderrTask = proc.StandardError.ReadToEndAsync()
            if !proc.WaitForExit(timeoutMs) {
                try {
                    proc.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) {
                    /* The timed-out child may exit before cleanup can terminate it. */
                } catch (System.ComponentModel.Win32Exception) {
                    /* The timed-out child may exit before cleanup can terminate it. */
                }
                try {
                    proc.WaitForExit()
                } catch (InvalidOperationException) {
                    /* The process may already be unavailable when cleanup waits for it. */
                } catch (System.ComponentModel.Win32Exception) {
                    /* The process may already be unavailable when cleanup waits for it. */
                }
                let partialOut = stdoutTask.GetAwaiter().GetResult()
                let partialErr = stderrTask.GetAwaiter().GetResult()
                Assert.Fail("$fileName timed out after ${timeoutMs}ms\nstdout:\n$partialOut\nstderr:\n$partialErr")
            }
            proc.WaitForExit()
            return (proc.ExitCode, stdoutTask.GetAwaiter().GetResult(), stderrTask.GetAwaiter().GetResult())
        }

        private func ReadMethodIlBytes(assemblyPath string, typeName string, methodName string) []uint8 {
            using let stream = File.OpenRead(assemblyPath)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            for typeHandle in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(typeHandle)
                if reader.GetString(td.Name) != typeName {
                    continue
                }
                for mh in td.GetMethods() {
                    let md = reader.GetMethodDefinition(mh)
                    if reader.GetString(md.Name) == methodName {
                        let body = pe.GetMethodBody(md.RelativeVirtualAddress)
                        return body.GetILBytes() ?? Array.Empty[uint8]()
                    }
                }
            }
            throw InvalidOperationException("Method $typeName.$methodName not found in $assemblyPath")
        }

        private func ContainsConstrainedOpcode(il []uint8) bool {
            for var i = 0; i + 1 < il.Length; i++ {
                if il[i] == 0xFE && il[i + 1] == 0x16 {
                    return true
                }
            }
            return false
        }

        private func ContainsBoxOpcode(il []uint8) bool {
            // Walk instructions safely enough to spot top-level 0x8C (`box`) opcode.
            // Specifically verify no `box` precedes `callvirt` in DisposeLocal, which has
            // only simple locals and no 4-byte token operands matching 0x8C accidentally
            // when we inspect actual opcodes via a lightweight IL walker.
            var i = 0
            while i < il.Length {
                let op = il[i]
                i++
                if op == 0xFE {
                    if i >= il.Length {
                        break
                    }
                    let op2 = il[i]
                    i++
                    if op2 == 0x16 {
                        // constrained. <token>
                        i = i + 4
                    } else if op2 == 0x15 || op2 == 0x12 || op2 == 0x0C || op2 == 0x0D || op2 == 0x0E {
                        // initobj / unaligned / ldloc / ldloca / stloc (2 or 4 bytes; initobj is 4)
                        i = i + (if op2 == 0x15 { 4 } else if op2 == 0x12 { 1 } else { 2 })
                    }
                    continue
                }
                if op == 0x8C {
                    return true
                }
                // Advance past operand bytes for common opcodes emitted in DisposeLocal.
                switch op {
                    case 0x11,
                    0x12,
                    0x13,
                    0x0E,
                    0x0F,
                    0x10,
                    0x1F,
                    0x2B,
                    0x2C,
                    0x2D,
                    0x2E,
                    0x2F,
                    0x30,
                    0x31,
                    0x32,
                    0x33,
                    0x34,
                    0x35,
                    0x36,
                    0x37,
                    0xDE {
                        i = i + 1
                    }
                    case 0x20,
                    0x28,
                    0x6F,
                    0x72,
                    0x73,
                    0x74,
                    0x75,
                    0x7B,
                    0x7C,
                    0x7D,
                    0x7E,
                    0x7F,
                    0x80,
                    0x38,
                    0x39,
                    0x3A,
                    0x3B,
                    0x3C,
                    0x3D,
                    0x3E,
                    0x3F,
                    0x40,
                    0x41,
                    0x42,
                    0x43,
                    0x44,
                    0xDD {
                        i = i + 4
                    }
                    case 0x21, 0x23 {
                        i = i + 8
                    }
                    case 0x22 {
                        i = i + 4
                    }
                    default { }
                }
            }
            return false
        }

        private func TrustedPlatformAssemblies() []string {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string ?? ""
            return tpa.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
        }

        private func DotnetRootCandidates() List[string] {
            let roots = List[string]()
            if Environment.GetEnvironmentVariable("DOTNET_ROOT") is {} envRoot && !string.IsNullOrWhiteSpace(envRoot) {
                roots.Add(envRoot)
            }
            if Environment.ProcessPath is {} processPath &&
                Path.GetDirectoryName(processPath) is {} processDir &&
                !string.IsNullOrEmpty(processDir) {
                roots.Add(processDir)
            }
            let userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
            if !string.IsNullOrEmpty(userProfile) {
                roots.Add(Path.Combine(userProfile, ".dotnet"))
            }
            let programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)
            if !string.IsNullOrEmpty(programFiles) {
                roots.Add(Path.Combine(programFiles, "dotnet"))
            }
            roots.Add("/usr/local/share/dotnet")
            roots.Add("/opt/homebrew/opt/dotnet/libexec")
            roots.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
            roots.Add("/usr/share/dotnet")
            return roots
        }

        private func LocateNet11DotnetHost() string {
            let exeName = if OperatingSystem.IsWindows() { "dotnet.exe" } else { "dotnet" }
            for root in DotnetRootCandidates() {
                let candidate = Path.Combine(root, exeName)
                let sharedDir = Path.Combine(root, "shared", "Microsoft.NETCore.App")
                if File.Exists(candidate) &&
                    Directory.Exists(sharedDir) &&
                    Directory.GetDirectories(sharedDir, "11.*").Length > 0 {
                    return candidate
                }
            }
            for root in DotnetRootCandidates() {
                let candidate = Path.Combine(root, exeName)
                if File.Exists(candidate) {
                    return candidate
                }
            }
            return "dotnet"
        }

        private func LocateNet11ReferencePaths() []string {
            for root in DotnetRootCandidates() {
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
            if Environment.Version.Major >= 11 {
                return ReferenceClosure.TrustedPlatformAssemblies().ToArray()
            }
            throw InvalidOperationException(
                "Could not locate .NET 11 reference pack (packs/Microsoft.NETCore.App.Ref/11.*/ref/net11.0)."
            )
        }

        private func TryDeleteParentDir(filePath string) {
            if Path.GetDirectoryName(filePath) is {} dir {
                TryDeleteDir(dir)
            }
        }

        private func TryDeleteDir(dir string) {
            try {
                Directory.Delete(dir, recursive: true)
            } catch {
                /* The test caller can continue if the directory cannot be removed. */
            }
        }
    }
}
