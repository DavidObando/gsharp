// <copyright file="Issue6419ConcreteNullableRefToObjectEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #6419: driver, ILVerify, and runtime verification for concrete
/// nullable reference rejections into non-null `object`/`Delegate`/`IEnumerable`
/// and their valid remedies (`object?`, `!!`, `cast[object]`, `T!`, `int32?`).
open class Issue6419ConcreteNullableRefToObjectEmitTests {
    @Fact
    func Driver_RejectsConcreteNullableReferenceToNonNullObjectDelegateAndEnumerable() {
        const csSource = `#nullable enable
using System;
namespace Imported6419 {
    public static class Arrays {
        public static Func<string?[]>? GetArrayFunc() => null;
        public static Func<string?[,]>? GetRectFunc() => null;
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "Imported6419", deterministic: true)
        let source = `package Probe6419Reject
import System
import System.Collections
import System.Collections.Generic
import Imported6419

delegate D6419[T]() T;
func Take(o object) {}
func ReturnString(s string?) object -> s
func ReturnObj(x object?) object -> x
func ReturnDel(a Action?) Delegate -> a
func ReturnEnum(xs IEnumerable[int32]?) IEnumerable -> xs
func CallArg(s string?) { Take(s) }
func AssignSlice(xs []?string) object { let o object = xs return o }
func AssignArrowDelegate(f ((int32) -> int32)?) Delegate { let d Delegate = f return d }
func EraseFuncReturn(f (() -> string?)?) Func[object] -> cast[Func[object]](f)
func EraseActionParam(a ((object) -> void)?) Action[string?] -> cast[Action[string?]](a)
func EraseMixedFuncReturn(f ((object) -> string?)?) Func[string, string] -> cast[Func[string, string]](f)
func EraseNestedFuncReturn(f ((object) -> Func[string?])?) Func[string, Func[string]] -> cast[Func[string, Func[string]]](f)
func EraseNestedMixedReturn(f (() -> Func[object, string?])?) Func[Func[string, string]] -> cast[Func[Func[string, string]]](f)
func EraseNestedContra(a ((Func[string]) -> void)?) Action[Func[string?]] -> cast[Action[Func[string?]]](a)
func EraseNestedEnum(f (() -> IEnumerable[string?])?) Func[IEnumerable[string]] -> cast[Func[IEnumerable[string]]](f)
func EraseNestedList(f (() -> List[string?])?) Func[List[string]] -> cast[Func[List[string]]](f)
func EraseImportedArray() Func[[]string] -> cast[Func[[]string]](Arrays.GetArrayFunc())
func EraseImportedRect() Func[[,]string] -> cast[Func[[,]string]](Arrays.GetRectFunc())
func AliasRect(f Func[[,]string]?) Func[[,]string?] -> cast[Func[[,]string?]](f)
func EraseNamedDelegate(f D6419[string?]?) D6419[string] -> cast[D6419[string]](f)
`
        let (exitCode, output) = TryCompileLibrary(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exitCode)
        Assert.Contains("(9,40,9,41): error GS0156:", output)
        Assert.Contains("(10,37,10,38): error GS0155:", output)
        Assert.Contains("(11,39,11,40): error GS0156:", output)
        Assert.Contains("(12,56,12,58): error GS0156:", output)
        Assert.Contains("(13,32,13,33): error GS0154:", output)
        Assert.Contains("(14,56,14,58): error GS0156:", output)
        Assert.Contains("(15,77,15,78): error GS0156:", output)
        Assert.Contains("(16,77,16,78): error GS0155:", output)
        Assert.Contains("(17,87,17,88): error GS0155:", output)
        Assert.Contains("(18,104,18,105): error GS0155:", output)
        Assert.Contains("(19,123,19,124): error GS0155:", output)
        Assert.Contains("(20,126,20,127): error GS0155:", output)
        Assert.Contains("(21,106,21,107): error GS0155:", output)
        Assert.Contains("(22,116,22,117): error GS0155:", output)
        Assert.Contains("(23,95,23,96): error GS0155:", output)
        Assert.Contains("(24,66,24,87): error GS0155:", output)
        Assert.Contains("(25,67,25,87): error GS0155:", output)
        Assert.Contains("(26,79,26,80): error GS0155:", output)
        Assert.Contains("(27,81,27,82): error GS0155:", output)
    }

    @Fact
    func Driver_CompilesVerifiesAndRunsRemediesValueBoxingAndPlatformCheck() {
        const csSource = `#nullable disable
namespace Oblivious6419 {
    public static class Api {
        public static string Get(bool present) => present ? "ok" : null;
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "Oblivious6419", deterministic: true)
        let gsSource = `package Probe6419Run
import System
import System.Collections
import System.Collections.Generic
import Oblivious6419

class OuterRun6419[T] {
    public interface IView[out U] {
        func Read() U;
    }
}

class StringView6419 : OuterRun6419[int32].IView[string] {
    public func Read() string -> "nested-view"
}

func BoxNullableInt(n int32?) object -> n
func WidenToNullableObject(s string?) object? -> s
func AssertToObject(s string?) object -> s!!
func CastToObject(s string?) object -> cast[object](s)
func CastSliceStr(xs []?string) object -> cast[object](xs)
func CastSliceInt(xs []?int32) object -> cast[object](xs)
func CastArrowDelegate(f ((int32) -> int32)?) Delegate -> cast[Delegate](f)
func CastArrowMulticast(f ((int32) -> int32)?) MulticastDelegate -> cast[MulticastDelegate](f)
func CastNullableReturnFunc(f Func[string?]?) Func[object?] -> cast[Func[object?]](f)
func CastMixedReturnFunc(f Func[object, string?]?) Func[string, string?] -> cast[Func[string, string?]](f)
func CastTupleWideningFunc(f Func[object, IEnumerable[(int32, string)]]?) Func[string, IEnumerable[(int32, string?)]] -> cast[Func[string, IEnumerable[(int32, string?)]]](f)
func CastNestedInterfaceFunc(f Func[OuterRun6419[int32].IView[string]]?) Func[OuterRun6419[int32].IView[object]] -> cast[Func[OuterRun6419[int32].IView[object]]](f)
func CastBoundedFunc[T List[string]](f Func[T]?) Func[IEnumerable[string]] -> cast[Func[IEnumerable[string]]](f)
func CastArrowCloneable(f ((int32) -> int32)?) ICloneable -> cast[ICloneable](f)
func CastSeq(seq (sequence[int32])?) IEnumerable -> cast[IEnumerable](seq)
func WidenAction(a Action?) Delegate? -> a
func WidenEnum(xs IEnumerable[int32]?) IEnumerable? -> xs
func CoercePlatform(present bool) object -> Api.Get(present)

func Main() {
    let someStr string? = "hi"
    let nilStr string? = nil
    let someInt int32? = 42
    let nilInt int32? = nil
    let nilAct Action? = nil
    let nilSeq IEnumerable[int32]? = nil
    let someStrs []?string = []string{"a", "b"}
    let nilStrs []?string = nil
    let someNums []?int32 = []int32{7, 8}
    let nilNums []?int32 = nil
    let someFn ((int32) -> int32)? = (x int32) -> x + 1
    let nilFn ((int32) -> int32)? = nil
    let someNullRetFn Func[string?]? = () -> cast[string?](nil)
    let nilNullRetFn Func[string?]? = nil
    let someMixedFn Func[object, string?]? = (o object) -> o.ToString()
    let nilMixedFn Func[object, string?]? = nil
    let someTupleFn Func[object, IEnumerable[(int32, string)]]? = (o object) -> [](int32, string){(1, o.ToString() ?? "")}
    let someNestedIfaceFn Func[OuterRun6419[int32].IView[string]]? = () -> StringView6419()
    let someListFn Func[List[string]]? = () -> List[string]{"bound-ok"}
    let someSeq (sequence[int32])? = []int32{9}
    let nilSeqAlias (sequence[int32])? = nil

    Console.WriteLine(WidenToNullableObject(someStr) ?? "none")
    Console.WriteLine(WidenToNullableObject(nilStr) ?? "none")
    Console.WriteLine(AssertToObject(someStr))
    Console.WriteLine(CastToObject(nilStr) == nil)
    Console.WriteLine((cast[[]string](CastSliceStr(someStrs))).Length)
    Console.WriteLine(CastSliceStr(nilStrs) == nil)
    Console.WriteLine((cast[[]int32](CastSliceInt(someNums)))[1])
    Console.WriteLine(CastSliceInt(nilNums) == nil)
    Console.WriteLine(CastArrowDelegate(someFn).DynamicInvoke(41))
    Console.WriteLine(CastArrowDelegate(nilFn) == nil)
    Console.WriteLine(CastArrowMulticast(someFn).DynamicInvoke(4))
    Console.WriteLine(CastArrowMulticast(nilFn) == nil)
    Console.WriteLine(CastNullableReturnFunc(someNullRetFn)() == nil)
    Console.WriteLine(CastNullableReturnFunc(nilNullRetFn) == nil)
    Console.WriteLine(CastMixedReturnFunc(someMixedFn)("ok") ?? "none")
    Console.WriteLine(CastMixedReturnFunc(nilMixedFn) == nil)
    for item in CastTupleWideningFunc(someTupleFn)("tw") {
        Console.WriteLine(item.1 ?? "none")
    }
    Console.WriteLine(CastNestedInterfaceFunc(someNestedIfaceFn)().Read())
    for item in CastBoundedFunc[List[string]](someListFn)() {
        Console.WriteLine(item)
    }
    Console.WriteLine(CastArrowCloneable(someFn).Clone() is Delegate)
    Console.WriteLine(CastArrowCloneable(nilFn) == nil)
    Console.WriteLine(CastSeq(someSeq) != nil)
    Console.WriteLine(CastSeq(nilSeqAlias) == nil)
    Console.WriteLine(BoxNullableInt(someInt))
    Console.WriteLine(BoxNullableInt(nilInt) == nil)
    Console.WriteLine(WidenAction(nilAct) == nil)
    Console.WriteLine(WidenEnum(nilSeq) == nil)
    Console.WriteLine(CoercePlatform(true))
    try {
        let _ = CoercePlatform(false)
        Console.WriteLine("no-throw")
    } catch (ex NullReferenceException) {
        Console.WriteLine("platform-nre")
    }
}
`
        let output = CompileVerifyAndRun(gsSource, fixture.AssemblyPath)
        Assert.Equal(
            string.Join(
                Environment.NewLine,
                "hi",
                "none",
                "hi",
                "True",
                "2",
                "True",
                "8",
                "True",
                "42",
                "True",
                "5",
                "True",
                "True",
                "True",
                "ok",
                "True",
                "tw",
                "nested-view",
                "bound-ok",
                "True",
                "True",
                "True",
                "True",
                "42",
                "True",
                "True",
                "True",
                "ok",
                "platform-nre"
            ) +
                Environment.NewLine,
            output
        )
    }

    shared {
        private func TryCompileLibrary(source string, referencePath string? = nil)(ExitCode int32, Output string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_6419_neg_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = if referencePath != nil {
                    []string{
                        "/out:" + dllPath,
                        "/target:library",
                        "/targetframework:net10.0",
                        "/reference:" + referencePath,
                        srcPath
                    }
                } else {
                    []string{"/out:" + dllPath, "/target:library", "/targetframework:net10.0", srcPath}
                }
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                return (compileExit, stdoutWriter.ToString() + stderrWriter.ToString())
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func CompileVerifyAndRun(source string, referencePath string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6419_run_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                let copiedRef = Path.Combine(tempDir, Path.GetFileName(referencePath))
                File.Copy(referencePath, copiedRef, overwrite: true)
                File.WriteAllText(srcPath, source)
                let args = []string{
                    "/out:" + dllPath,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/reference:" + copiedRef,
                    srcPath
                }
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, "gsc failed:\nstdout:\n$stdoutWriter\nstderr:\n$stderrWriter")
                IlVerifier.Verify(dllPath, []string{copiedRef})
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdoutTask = proc.StandardOutput.ReadToEndAsync()
                let stderrTask = proc.StandardError.ReadToEndAsync()
                if !proc.WaitForExit(30_000) {
                    try {
                        proc.Kill(entireProcessTree: true)
                    } catch {
                        /* The timed-out child may exit before cleanup can terminate it. */
                    }
                    Assert.Fail("dotnet exec timed out after 30s")
                }
                Assert.True(stdoutTask.Wait(5_000), "timed out draining stdout")
                Assert.True(stderrTask.Wait(5_000), "timed out draining stderr")
                let stdout = stdoutTask.Result
                let stderr = stderrTask.Result
                Assert.True(proc.ExitCode == 0, "exited ${proc.ExitCode}\nstdout:\n$stdout\nstderr:\n$stderr")
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }
}
