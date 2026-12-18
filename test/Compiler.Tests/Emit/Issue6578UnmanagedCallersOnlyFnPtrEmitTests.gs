// <copyright file="Issue6578UnmanagedCallersOnlyFnPtrEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import Xunit

/// Issue #6578: end-to-end emit, verification, determinism, and execution
/// coverage for passing `&Method` on `@UnmanagedCallersOnly` static methods
/// directly to G# and imported C# unmanaged function-pointer parameters.
open class Issue6578UnmanagedCallersOnlyFnPtrEmitTests {
    @Fact
    func ImportedMethodPointer_ByRefSignatures_PreserveAndInvoke() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System

unsafe func Main() {
    Console.Write("${RefBridge.InvokeManagedRef(&RefBridge.ManagedRef)},")
    Console.Write("${RefBridge.InvokeManagedIn(&RefBridge.ManagedIn)},")
    Console.Write("${RefBridge.InvokeManagedOut(&RefBridge.ManagedOut)},")
    Console.Write("${RefBridge.InvokeManagedReturn(&RefBridge.ManagedReturn)},")
    Console.Write("${RefBridge.InvokeManagedReadOnly(&RefBridge.ManagedReadOnly)},")
    Console.Write("${RefBridge.InvokeManagedRef(&GenericRef[int32].ManagedRef)},")
    Console.Write("${RefBridge.InvokeManagedIn(&GenericRef[int32].ManagedIn)},")
    Console.Write("${RefBridge.InvokeManagedOut(&GenericRef[int32].ManagedOut)},")
    Console.Write("${RefBridge.InvokeManagedReturn(&GenericRef[int32].ManagedReturn)},")
    Console.Write("${RefBridge.InvokeManagedReadOnly(&GenericRef[int32].ManagedReadOnly)},")
    var value = 5
    let direct = &RefBridge.ManagedRef
    Console.Write("${direct(ref value)},")
    let directIn = &RefBridge.ManagedIn
    let directOut = &RefBridge.ManagedOut
    var outValue = 0
    let inResult = directIn(in value)
    let outResult = directOut(out outValue)
    Console.Write("${inResult},${outResult},${outValue},${value}")
}
`
        let compiled = Compile(fixture.DirectoryPath, "ByRefConsumer", source, fixture.AssemblyPath)
        Assert.True(compiled.Code == 0, compiled.Diagnostics)
        try {
            IlVerifier.Verify(compiled.Path, []string{fixture.AssemblyPath}, UnsafeIlVerifyIgnored)
        } catch (ex Exception) when ex.Message.Contains("ImportCalli not implemented", StringComparison.Ordinal) { }
        Assert.Equal("6,8,9,10,5,6,8,9,10,5,6,9,9,9,6", Run(compiled.Path))
    }

    @Fact
    func ImportedUnmanagedMethodPointer_ByRefSignatures_PreserveMetadata() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        // The CLR rejects these callbacks at runtime; #6590 tracks the missing declaration diagnostic.
        // This synthetic library tests imported signature handling only.
        const callbacks = `package Callbacks
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

public class NativeRefHost {
    shared {
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeRef(ref x int32) int32 {
            x++
            return x
        }
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeIn(in x int32) int32 { return x + 3 }
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeOut(out x int32) int32 {
            x = 9
            return x
        }
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeReturn(ref x int32) ref int32 { return ref x }
    }
}
public class GenericNativeRef[T] {
    shared {
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeRef(ref x int32) int32 {
            x++
            return x
        }
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeIn(in x int32) int32 { return x + 3 }
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeOut(out x int32) int32 {
            x = 9
            return x
        }
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        public func NativeReturn(ref x int32) ref int32 { return ref x }
    }
}
`
        let library = Compile(fixture.DirectoryPath, "Callbacks", callbacks, fixture.AssemblyPath, executable: false)
        Assert.True(library.Code == 0, library.Diagnostics)
        const source = `package Probe
import Callbacks
import Contracts
import System

unsafe func Main() {
    Console.Write("${RefBridge.InvokeNativeRef(&NativeRefHost.NativeRef)},")
    Console.Write("${RefBridge.InvokeNativeIn(&NativeRefHost.NativeIn)},")
    Console.Write("${RefBridge.InvokeNativeOut(&NativeRefHost.NativeOut)},")
    Console.Write("${RefBridge.InvokeNativeReturn(&NativeRefHost.NativeReturn)},")
    Console.Write("${RefBridge.InvokeNativeRef(&GenericNativeRef[int32].NativeRef)},")
    Console.Write("${RefBridge.InvokeNativeIn(&GenericNativeRef[int32].NativeIn)},")
    Console.Write("${RefBridge.InvokeNativeOut(&GenericNativeRef[int32].NativeOut)},")
    Console.Write("${RefBridge.InvokeNativeReturn(&GenericNativeRef[int32].NativeReturn)}")
}
`
        let compiled = Compile(
            fixture.DirectoryPath,
            "NativeByRefConsumer",
            source,
            fixture.AssemblyPath,
            extraReference: library.Path
        )
        Assert.True(compiled.Code == 0, compiled.Diagnostics)
        IlVerifier.Verify(compiled.Path, []string{fixture.AssemblyPath, library.Path}, UnsafeIlVerifyIgnored)
    }

    @Fact
    func UnmanagedCallersOnly_DirectAndImportedInvocation_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(Contract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
unsafe func CdeclCallback(x int32) int32 {
    return x + 10
}

@UnmanagedCallersOnly
unsafe func PlatformCallback(x int32) int32 {
    return x + 20
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl), typeof(CallConvSuppressGCTransition)})
unsafe func CombinedForward(x int32) int32 {
    return x + 30
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvSuppressGCTransition), typeof(CallConvCdecl)})
unsafe func CombinedReverse(x int32) int32 {
    return x + 40
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvStdcall)})
unsafe func StdcallCallback(x int32) int32 {
    return x + 50
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvFastcall)})
unsafe func FastcallCallback(x int32) int32 {
    return x + 60
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvMemberFunction)})
unsafe func MemberCallback(x int32) int32 {
    return x + 80
}

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvThiscall)})
unsafe func ThiscallCallback(x int32) int32 {
    return x + 70
}

class Host {
    shared {
        @UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
        unsafe func SharedCdecl(x int32) int32 {
            return x * 3
        }
    }
}

@DllImport("nonexistent_probe_lib")
func NativeRegister(cb unmanaged[Cdecl] (int32) -> int32) void;

unsafe func CallLocalCdecl(cb unmanaged[Cdecl] (int32) -> int32, x int32) int32 {
    return cb(x)
}

unsafe func CallLocalPlatform(cb unmanaged (int32) -> int32, x int32) int32 {
    return cb(x)
}

unsafe func CallLocalCombined(cb unmanaged[Cdecl, SuppressGCTransition] (int32) -> int32, x int32) int32 {
    return cb(x)
}

unsafe func TouchDllImport(register bool) {
    if register {
        NativeRegister(&CdeclCallback)
    }
}

unsafe func Main() {
    TouchDllImport(false)
    let r1 = CallLocalCdecl(&CdeclCallback, 5)
    let r2 = UnmanagedBridge.InvokeCdecl(&CdeclCallback, 5)
    let r3 = UnmanagedBridge.InvokeCdecl(&Host.SharedCdecl, 7)
    let r4 = CallLocalPlatform(&PlatformCallback, 5)
    let r5 = UnmanagedBridge.InvokePlatform(&PlatformCallback, 5)
    let r6 = UnmanagedBridge.EchoCombined(&CombinedForward) != nint(0)
    let r7 = UnmanagedBridge.EchoCombined(&CombinedReverse) != nint(0)
    let imported = &UnmanagedBridge.ImportedCallback
    let r8 = UnmanagedBridge.InvokeCdecl(imported, 5)
    let r10 = UnmanagedBridge.InvokeStdcall(&StdcallCallback, 5)
    let fastOk = UnmanagedBridge.EchoFastcall(&FastcallCallback) != nint(0)
    let thisOk = UnmanagedBridge.EchoThiscall(&ThiscallCallback) != nint(0)
    let nintSame = nint(&CdeclCallback) == UnmanagedBridge.EchoCdecl(&CdeclCallback)
    let memberOk = UnmanagedBridge.EchoMember(&MemberCallback) != nint(0)
    let importedCombined = UnmanagedBridge.EchoCombined(&UnmanagedBridge.ImportedCombined) != nint(0)
    Console.Write("${r1},${r2},${r3},${r4},${r5},${r6},${r7},${r8},${r10},${fastOk},${thisOk},${nintSame},${memberOk},${importedCombined}")
}
`
        let first = Compile(fixture.DirectoryPath, "Consumer", source, fixture.AssemblyPath)
        Assert.True(first.Code == 0, first.Diagnostics)
        let firstBytes = File.ReadAllBytes(first.Path)
        let repeat = Compile(fixture.DirectoryPath, "Consumer", source, fixture.AssemblyPath)
        Assert.True(repeat.Code == 0, repeat.Diagnostics)
        Assert.Equal(firstBytes, File.ReadAllBytes(repeat.Path))
        try {
            IlVerifier.Verify(first.Path, []string{fixture.AssemblyPath}, UnsafeIlVerifyIgnored)
        } catch (ex Exception) when ex.Message.Contains("ImportCalli not implemented", StringComparison.Ordinal) {
            // Known dotnet-ilverify limitation for `calli`; the no-calli test below runs strict IlVerifier.

        }
        let output = Run(first.Path)
        Assert.Equal("15,15,21,25,25,True,True,105,55,True,True,True,True,True", output)
    }

    @Fact
    func UnmanagedCallersOnly_PassedToImportedCSharpWithoutCalli_PassesStrictIlVerifyAndRuns() {
        using let fixture = CSharpFixture(Contract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
unsafe func DoubleIt(x int32) int32 {
    return x * 2
}

unsafe func Main() {
    Console.Write(UnmanagedBridge.InvokeCdecl(&DoubleIt, 21))
}
`
        let compiled = Compile(fixture.DirectoryPath, "StrictConsumer", source, fixture.AssemblyPath)
        Assert.True(compiled.Code == 0, compiled.Diagnostics)
        IlVerifier.Verify(compiled.Path, []string{fixture.AssemblyPath}, UnsafeIlVerifyIgnored)
        Assert.Equal("42", Run(compiled.Path))
    }

    @Theory
    @InlineData("MissingAttributeClr", "GS0159")
    @InlineData("WrongCallConvClr", "GS0159")
    @InlineData("UnmanagedToManagedClr", "GS0159")
    @InlineData("OverloadedMismatchClr", "GS0159")
    @InlineData("MissingAttributeDllImport", "GS0154")
    @InlineData("WrongCallConvAssignment", "GS0156")
    @InlineData("ImportedWrongCallConv", "GS0156")
    @InlineData("ImportedToDelegate", "GS0155")
    func UnmanagedCallersOnly_RejectedCases_ReportExpectedDiagnostic(scenario string, expectedId string) {
        using let fixture = CSharpFixture(Contract, allowUnsafe: true)
        let source = switch scenario {
            case "MissingAttributeClr": `package Probe
import Contracts
import System

unsafe func Plain(x int32) int32 {
    return x + 1
}

unsafe func Main() {
    let _ = UnmanagedBridge.InvokeCdecl(&Plain, 1)
}
`
            case "WrongCallConvClr": `package Probe
import Contracts
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvStdcall)})
unsafe func Wrong(x int32) int32 {
    return x + 1
}

unsafe func Main() {
    let _ = UnmanagedBridge.InvokeCdecl(&Wrong, 1)
}
`
            case "UnmanagedToManagedClr": `package Probe
import Contracts
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvCdecl)})
unsafe func Native(x int32) int32 {
    return x + 1
}

unsafe func Main() {
    let _ = UnmanagedBridge.InvokeManaged(&Native, 1)
}
`
            case "MissingAttributeDllImport": `package Probe
import System.Runtime.InteropServices

@DllImport("nonexistent_probe_lib")
func NativeRegister(cb unmanaged[Cdecl] (int32) -> int32) void;

unsafe func Plain(x int32) int32 {
    return x + 1
}

unsafe func Main() {
    NativeRegister(&Plain)
}
`
            case "ImportedWrongCallConv": `package Probe
import Contracts

unsafe func Main() {
    let cb unmanaged[Stdcall] (int32) -> int32 = &UnmanagedBridge.ImportedCallback
    let _ = cb
}
`
            case "ImportedToDelegate": `package Probe
import Contracts

delegate Callback(x int32) int32;

unsafe func Main() {
    let cb Callback = &UnmanagedBridge.ImportedCallback
    let _ = cb
}
`
            case "WrongCallConvAssignment": `package Probe
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@UnmanagedCallersOnly(CallConvs = []Type{typeof(CallConvStdcall)})
unsafe func Wrong(x int32) int32 {
    return x + 1
}

unsafe func Main() {
    let cb unmanaged[Cdecl] (int32) -> int32 = &Wrong
    let _ = cb
}
`
            default: `package Probe
import Contracts
import System

unsafe func Plain(x int32) int32 {
    return x + 1
}

unsafe func Main() {
    let _ = UnmanagedBridge.Overloaded(&Plain, 1)
}
`
        }
        let result = Compile(
            fixture.DirectoryPath,
            "Rejected_" + scenario,
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.NotEqual(0, result.Code)
        Assert.False(File.Exists(result.Path))
        let errors = Regex.Matches(result.Diagnostics, `\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)
        Assert.True(errors.Count >= 1, result.Diagnostics)
        Assert.Contains(errors.Cast[Match](), (m Match) -> m.Groups[5].Value == expectedId)
    }

    shared {
        private let UnsafeIlVerifyIgnored[]string = []string{
            "UnmanagedPointer",
            "StackUnexpected",
            "StackByRef",
            "ExpectedPtr",
            "StackUnexpectedArrayType"
        }

        private const ByRefContract string = `using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
namespace Contracts {
    public static unsafe class RefBridge {
        public static int ManagedRef(ref int x) => ++x;
        public static int ManagedIn(in int x) => x + 3;
        public static int ManagedOut(out int x) { x = 9; return x; }
        public static ref int ManagedReturn(ref int x) => ref x;
        public static ref readonly int ManagedReadOnly(in int x) => ref x;
        public static int InvokeManagedRef(delegate*<ref int, int> p) { int x = 5; return p(ref x); }
        public static int InvokeManagedIn(delegate*<in int, int> p) { int x = 5; return p(in x); }
        public static int InvokeManagedOut(delegate*<out int, int> p) { int x; return p(out x); }
        public static int InvokeManagedReturn(delegate*<ref int, ref int> p) { int x = 5; p(ref x) = 10; return x; }
        public static int InvokeManagedReadOnly(delegate*<in int, ref readonly int> p) { int x = 5; return p(in x); }
        public static int InvokeNativeRef(delegate* unmanaged[Cdecl]<ref int, int> p) { int x = 5; return p(ref x); }
        public static int InvokeNativeIn(delegate* unmanaged[Cdecl]<in int, int> p) { int x = 5; return p(in x); }
        public static int InvokeNativeOut(delegate* unmanaged[Cdecl]<out int, int> p) { int x; return p(out x); }
        public static int InvokeNativeReturn(delegate* unmanaged[Cdecl]<ref int, ref int> p) { int x = 5; p(ref x) = 10; return x; }
    }
    public static class GenericRef<T> {
        public static int ManagedRef(ref int x) => ++x;
        public static int ManagedIn(in int x) => x + 3;
        public static int ManagedOut(out int x) { x = 9; return x; }
        public static ref int ManagedReturn(ref int x) => ref x;
        public static ref readonly int ManagedReadOnly(in int x) => ref x;
    }
}`

        private const Contract string = `using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
namespace Contracts {
    public static unsafe class UnmanagedBridge {
        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
        public static int ImportedCallback(int x) => x + 100;
        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvSuppressGCTransition), typeof(CallConvCdecl) })]
        public static int ImportedCombined(int x) => x;
        public static int InvokeCdecl(delegate* unmanaged[Cdecl]<int, int> cb, int x) => cb(x);
        public static int InvokePlatform(delegate* unmanaged<int, int> cb, int x) => cb(x);
        public static int InvokeCombined(delegate* unmanaged[Cdecl, SuppressGCTransition]<int, int> cb, int x) => cb(x);
        public static nint EchoCombined(delegate* unmanaged[Cdecl, SuppressGCTransition]<int, int> cb) => (nint)cb;
        public static nint EchoMember(delegate* unmanaged[MemberFunction]<int, int> cb) => (nint)cb;
        public static int InvokeStdcall(delegate* unmanaged[Stdcall]<int, int> cb, int x) => cb(x);
        public static int InvokeManaged(delegate*<int, int> cb, int x) => cb(x);
        public static nint EchoCdecl(delegate* unmanaged[Cdecl]<int, int> cb) => (nint)cb;
        public static nint EchoFastcall(delegate* unmanaged[Fastcall]<int, int> cb) => (nint)cb;
        public static nint EchoThiscall(delegate* unmanaged[Thiscall]<int, int> cb) => (nint)cb;
        public static int Overloaded(delegate* unmanaged[Cdecl]<int, int> cb, int x) => cb(x);
        public static int Overloaded(delegate* unmanaged[Stdcall]<int, int> cb, int x) => cb(x);
    }
}`

        private func Compile(
            directory string,
            name string,
            source string,
            reference string,
            executable bool = true,
            extraReference string? = nil
        )(Code int32, Diagnostics string, Path string) {
            let sourcePath = Path.Combine(directory, name + ".gs")
            let outputPath = Path.Combine(directory, name + ".dll")
            File.WriteAllText(sourcePath, source)
            let arguments = List[string]{
                if executable {
                    "/target:exe"
                } else {
                    "/target:library"
                },
                "/targetframework:net10.0",
                "/deterministic+",
                "/debug:none",
                "/out:" + outputPath,
                "/reference:" + reference,
                sourcePath
            }
            if extraReference != nil {
                arguments.Add("/reference:" + extraReference)
            }
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let originalOut = Console.Out
            let originalError = Console.Error
            var code int32
            try {
                Console.SetOut(stdout)
                Console.SetError(stderr)
                code = Program.Main(arguments.ToArray())
            } finally {
                Console.SetOut(originalOut)
                Console.SetError(originalError)
            }
            return (code, stdout.ToString() + stderr.ToString(), outputPath)
        }

        private func Run(assembly string) string {
            let start = ProcessStartInfo("dotnet"){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                WorkingDirectory = Path.GetDirectoryName(assembly)!!
            }
            start.ArgumentList.Add(assembly)
            using let process = Process.Start(start)!!
            let stderr = process.StandardError.ReadToEndAsync()
            let stdout = process.StandardOutput.ReadToEndAsync()
            if !process.WaitForExit(30_000) {
                process.Kill(entireProcessTree: true)
                process.WaitForExit()
                Assert.Fail("Issue6578 consumer timed out")
            }
            let errText = stderr.GetAwaiter().GetResult()
            Assert.True(process.ExitCode == 0, errText)
            return stdout.GetAwaiter().GetResult()
        }
    }
}
