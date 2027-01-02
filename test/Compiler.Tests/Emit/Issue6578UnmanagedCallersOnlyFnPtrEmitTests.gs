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
import System.Runtime.InteropServices
import System.Text
import System.Text.RegularExpressions
import Xunit

/// Issue #6578: end-to-end emit, verification, determinism, and execution
/// coverage for passing `&Method` on `@UnmanagedCallersOnly` static methods
/// directly to G# and imported C# unmanaged function-pointer parameters.
open class Issue6578UnmanagedCallersOnlyFnPtrEmitTests {
    @Theory
    @InlineData("handles")
    @InlineData("mlc")
    func DisabledMarshallingCallbacksAcceptDecimalAndRejectNestedWideFields(mode string) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            using let fixture = CSharpFixture(`using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
[assembly: DisableRuntimeMarshalling]
namespace Contracts {
    public struct Inner { public Int128 Value; }
    public struct Outer { public Inner Value; }
    public static unsafe class Bridge {
        public static int Call(delegate* unmanaged<decimal, decimal> callback) => (int)callback(21m);
        [UnmanagedCallersOnly] public static int Wide(Outer value) => 0;
    }
}
`, allowUnsafe: true)
            const header = `import Contracts
import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
@assembly: DisableRuntimeMarshalling
`
            let supported = Compile(fixture.DirectoryPath, "DecimalCallback", header + `
@UnmanagedCallersOnly
func Twice(value decimal) decimal -> value * 2m
unsafe {
    Console.WriteLine(Bridge.Call(&Twice))
}
`, fixture.AssemblyPath)
            Assert.True(supported.Code == 0, supported.Diagnostics)
            Assert.Equal("42" + Environment.NewLine, Run(supported.Path))
            let rejected = Compile(fixture.DirectoryPath, "WideCallback", header + `
struct InnerWide { var Value Int128 }
struct OuterWide { var Value InnerWide }
@UnmanagedCallersOnly
func LocalWide(value OuterWide) int32 -> 0
unsafe func Address() nint -> nint(&Bridge.Wide)
`, fixture.AssemblyPath, executable: false)
            Assert.NotEqual(0, rejected.Code)
            Assert.Contains("GS0648", rejected.Diagnostics)
            Assert.Contains("GS0405", rejected.Diagnostics)
            Assert.Contains("Int128", rejected.Diagnostics)
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    @Theory
    @InlineData("", false, false)
    @InlineData("any", false, false)
    @InlineData(" Windows ", false, true)
    @InlineData("any", true, true)
    func AutoCharsetUsesOnlyTheDeclaredDeploymentContract(targetOS string, disabled bool, expected bool) {
        using let fixture = CSharpFixture("public struct Dependency { public int Value; }")
        let header = "import System.Runtime.CompilerServices\nimport System.Runtime.InteropServices\n"
        let source = header + (if disabled { "@assembly: DisableRuntimeMarshalling\n" } else { "" }) + `
@StructLayout(LayoutKind.Sequential, CharSet: CharSet.Auto)
struct Entry { var Code char }
@UnmanagedCallersOnly
func Callback(value Entry) int32 -> int32(value.Code)
`
        let result = Compile(
            fixture.DirectoryPath,
            "TargetAwareCallback",
            source,
            fixture.AssemblyPath,
            executable: false,
            targetOS
        )
        if expected {
            Assert.True(result.Code == 0, result.Diagnostics)
            IlVerifier.Verify(result.Path)
        } else {
            Assert.NotEqual(0, result.Code)
            Assert.Contains("GS0648", result.Diagnostics)
        }
    }

    @Theory
    @InlineData("handles", true)
    @InlineData("handles", false)
    @InlineData("mlc", true)
    @InlineData("mlc", false)
    func ImportedCallbackUsesItsDeclaringAssembliesMarshallingMode(mode string, producerDisabled bool) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            let prefix = "using System.Runtime.CompilerServices;\nusing System.Runtime.InteropServices;\n"
            using let fixture = CSharpFixture(
                prefix + (if producerDisabled { "[assembly: DisableRuntimeMarshalling]\n" } else { "" }) + `
namespace Contracts {
    public struct Entry { public bool Flag; }
    public static class Host {
        [UnmanagedCallersOnly]
        public static int Callback(Entry value) => value.Flag ? 1 : 0;
    }
}
`
            )
            let source = "import Contracts\nimport System.Runtime.CompilerServices\n" +
                (if producerDisabled { "" } else { "@assembly: DisableRuntimeMarshalling\n" }) +
                "unsafe func Address() nint -> nint(&Host.Callback)\n"
            let result = Compile(
                fixture.DirectoryPath,
                "ImportedCallbackMode",
                source,
                fixture.AssemblyPath,
                executable: false
            )
            if producerDisabled {
                Assert.True(result.Code == 0, result.Diagnostics)
            } else {
                Assert.NotEqual(0, result.Code)
                Assert.Contains("GS0405", result.Diagnostics)
            }
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    @Fact
    func ImportedCallbackCannotHideAutoLayoutBehindPointer() {
        using let fixture = CSharpFixture(`using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
[assembly: DisableRuntimeMarshalling]
namespace Contracts {
    [StructLayout(LayoutKind.Auto)]
    public struct Entry { public bool Flag; }
    public static unsafe class Host {
        [UnmanagedCallersOnly]
        public static int Callback(Entry** value) => 0;
    }
}
`, allowUnsafe: true)
        let result = Compile(fixture.DirectoryPath, "ImportedAutoPointer", `
import Contracts
unsafe func Address() nint -> nint(&Host.Callback)
`, fixture.AssemblyPath, executable: false)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0405", result.Diagnostics)
        Assert.Contains("Auto layout", result.Diagnostics)
    }

    @Theory
    @InlineData("public int Value;", "LayoutKind.Sequential", true)
    @InlineData("public int Value; public static bool Flag;", "LayoutKind.Sequential", true)
    @InlineData("[MarshalAs(UnmanagedType.I4)] public int Value;", "LayoutKind.Sequential", true)
    @InlineData("[MarshalAs(UnmanagedType.U1)] public int Value;", "LayoutKind.Sequential", false)
    @InlineData("[MarshalAs(UnmanagedType.U4)] public int Value;", "LayoutKind.Sequential", true)
    @InlineData("[MarshalAs(UnmanagedType.R4)] public int Value;", "LayoutKind.Sequential", false)
    @InlineData("public bool Value;", "LayoutKind.Sequential", false)
    @InlineData("[MarshalAs(UnmanagedType.U1)] public bool Value;", "LayoutKind.Sequential", false)
    @InlineData("public char Value;", "LayoutKind.Sequential, CharSet = CharSet.Ansi", false)
    @InlineData("public char Value;", "LayoutKind.Sequential, CharSet = CharSet.Unicode", true)
    @InlineData("public char Value;", "LayoutKind.Sequential, CharSet = CharSet.Auto", false)
    @InlineData("[MarshalAs(UnmanagedType.U2)] public char Value;", "LayoutKind.Sequential", true)
    @InlineData(
        "[MarshalAs(UnmanagedType.U2)] public char Value;",
        "LayoutKind.Sequential, CharSet = CharSet.Auto",
        true
    )
    @InlineData("[MarshalAs(UnmanagedType.I1)] public char Value;", "LayoutKind.Sequential", false)
    @InlineData("public NestedBool Value;", "LayoutKind.Sequential", false)
    @InlineData("public NestedBadMarshal Value;", "LayoutKind.Sequential", false)
    @InlineData("public NestedGoodMarshal Value;", "LayoutKind.Sequential", true)
    @InlineData("public decimal Value;", "LayoutKind.Sequential", false)
    @InlineData("public Guid Value;", "LayoutKind.Sequential", true)
    @InlineData("public NestedDecimal Value;", "LayoutKind.Sequential", false)
    @InlineData("public NestedAuto Value;", "LayoutKind.Sequential", false)
    @InlineData("public int* Value;", "LayoutKind.Sequential", true)
    @InlineData("[MarshalAs(UnmanagedType.I8)] public int* Value;", "LayoutKind.Sequential", false)
    @InlineData("public NestedEnum Value;", "LayoutKind.Sequential", true)
    @InlineData("public NestedEnum? Value;", "LayoutKind.Sequential", false)
    @InlineData("[MarshalAs(UnmanagedType.U1)] public NestedEnum Value;", "LayoutKind.Sequential", false)
    @InlineData("[MarshalAs(UnmanagedType.Struct)] public NestedInt Value;", "LayoutKind.Sequential", true)
    @InlineData("[MarshalAs(UnmanagedType.I4)] public NestedInt Value;", "LayoutKind.Sequential", false)
    @InlineData("public fixed int Value[4];", "LayoutKind.Sequential", true)
    @InlineData("public fixed bool Value[4];", "LayoutKind.Sequential", false)
    @InlineData("public fixed char Value[4];", "LayoutKind.Sequential, CharSet = CharSet.Ansi", false)
    @InlineData("public fixed char Value[4];", "LayoutKind.Sequential, CharSet = CharSet.Unicode", true)
    @InlineData("public int Value;", "LayoutKind.Auto", false)
    func CallbackStructFields_MatchCoreClr(fields string, layout string, accepted bool) {
        let contract = `using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
namespace Contracts {
    public struct NestedBool { public bool Value; }
    public struct NestedBadMarshal { [MarshalAs(UnmanagedType.U1)] public int Value; }
    public struct NestedGoodMarshal { [MarshalAs(UnmanagedType.I4)] public int Value; }
    public struct NestedDecimal { public decimal Value; }
    [StructLayout(LayoutKind.Auto)] public struct NestedAuto { public int Value; }
    public struct NestedInt { public int Value; }
    public enum NestedEnum : int { Zero }
    [StructLayout(` + layout + `)] public unsafe struct Payload { ` + fields + ` }
    public static unsafe class Callbacks {
        private static int seen;
        [UnmanagedCallersOnly] public static int Param(Payload value) => 7;
        [UnmanagedCallersOnly] public static Payload Return(int value) { seen = value; return default; }
        [MethodImpl(MethodImplOptions.NoInlining)]
        private static int ProbeParamCore() { delegate* unmanaged<Payload, int> p = &Param; return p(default); }
        [MethodImpl(MethodImplOptions.NoInlining)]
        private static int ProbeReturnCore() { delegate* unmanaged<int, Payload> p = &Return; _ = p(7); return seen; }
        public static string ProbeParam() { try { return ProbeParamCore() == 7 ? "ok" : "wrong"; } catch (Exception e) { return e.GetType().Name; } }
        public static string ProbeReturn() { try { return ProbeReturnCore() == 7 ? "ok" : "wrong"; } catch (Exception e) { return e.GetType().Name; } }
        public static void SetSeen(int value) => seen = value;
        public static int Seen() => seen;
        public static int Invoke(delegate* unmanaged<Payload, int> p, delegate* unmanaged<int, Payload> r) {
            seen = 0;
            _ = r(7);
            return p(default) + seen;
        }
    }
}`
        using let fixture = CSharpFixture(contract, allowUnsafe: true)
        let callbacks = fixture.Load().GetType("Contracts.Callbacks")!!
        let runtimeAccepts = accepted ||
            (
                layout == "LayoutKind.Sequential, CharSet = CharSet.Auto" &&
                    RuntimeInformation.IsOSPlatform(OSPlatform.Windows)
            )
        for probe in[]string{"ProbeParam", "ProbeReturn"} {
            let outcome = callbacks.GetMethod(probe)!!.Invoke(nil, nil)
            if runtimeAccepts {
                Assert.Equal("ok", outcome)
            } else {
                Assert.True(
                    outcome is "InvalidProgramException" or "TypeLoadException" or "MarshalDirectiveException",
                    "${probe} should reject the callback signature; got ${outcome}"
                )
            }
        }
        let imported = `package Probe
import Contracts
unsafe func Probe() {
    let _ = &Callbacks.Param
    let _ = &Callbacks.Return
}
`
        let importedResult = Compile(fixture.DirectoryPath, "ImportedLayout", imported, fixture.AssemblyPath, false)
        if accepted {
            Assert.True(importedResult.Code == 0, importedResult.Diagnostics)
        } else {
            Assert.NotEqual(0, importedResult.Code)
            Assert.Equal(2, Regex.Matches(importedResult.Diagnostics, "error GS0405:").Count)
        }
        let source = `package Probe
import Contracts
import System
import System.Runtime.InteropServices
@UnmanagedCallersOnly func Param(value Payload) int32 { return 7 }
@UnmanagedCallersOnly func Return(value int32) Payload {
    Callbacks.SetSeen(value)
    return default(Payload)
}
unsafe func Main() {
    let importedParam = &Callbacks.Param
    let importedReturn = &Callbacks.Return
    let _ = importedReturn(7)
    Console.Write("${importedParam(default(Payload))},${Callbacks.Seen()},${Callbacks.Invoke(&Param, &Return)}")
}
`
        let sourceResult = Compile(fixture.DirectoryPath, "SourceLayout", source, fixture.AssemblyPath)
        if accepted {
            Assert.True(sourceResult.Code == 0, sourceResult.Diagnostics)
            Assert.Equal("7,7,14", Run(sourceResult.Path))
        } else {
            Assert.NotEqual(0, sourceResult.Code)
            Assert.Equal(2, Regex.Matches(sourceResult.Diagnostics, "error GS0648:").Count)
        }
    }

    @Theory
    @InlineData("var value int32", true)
    @InlineData("fixed value [4]int32", true)
    @InlineData("var value bool", false)
    @InlineData("var value char", false)
    @InlineData("var value System.Decimal", false)
    @InlineData("var value System.DayOfWeek", true)
    @InlineData("var value System.DayOfWeek?", false)
    @InlineData("fixed value [4]char", false)
    func SourceCallbackStructFields_MatchCoreClr(field string, accepted bool) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `package Probe
import System
import System.Runtime.InteropServices
unsafe struct Payload { ` + field + ` }
@UnmanagedCallersOnly func Param(value Payload) int32 { return 7 }
@UnmanagedCallersOnly func Return(value int32) Payload { return Payload{} }
unsafe func Main() {
    let param = &Param
    let result = &Return
    let _ = result(7)
    Console.Write(param(Payload{}))
}
`
        let result = Compile(fixture.DirectoryPath, "SourceStructLayout", source, fixture.AssemblyPath)
        if accepted {
            Assert.True(result.Code == 0, result.Diagnostics)
            Assert.Equal("7", Run(result.Path))
        } else {
            Assert.NotEqual(0, result.Code)
            Assert.Equal(2, Regex.Matches(result.Diagnostics, "error GS0648:").Count)
        }
    }

    @Theory
    @InlineData(
        "[MarshalAs(UnmanagedType.U1)] public int Value;",
        "@MarshalAs(UnmanagedType.U1) var Value int32",
        "Ansi",
        false
    )
    @InlineData(
        "[MarshalAs(UnmanagedType.I4)] public int Value;",
        "@MarshalAs(UnmanagedType.I4) var Value int32",
        "Ansi",
        true
    )
    @InlineData("public char Value;", "var Value char", "Unicode", true)
    @InlineData("public char Value;", "var Value char", "Ansi", false)
    @InlineData(
        "[MarshalAs(UnmanagedType.U2)] public char Value;",
        "@MarshalAs(UnmanagedType.U2) var Value char",
        "Ansi",
        true
    )
    func SourceAndImportedCallbackFields_Agree(csField string, gsField string, charSet string, accepted bool) {
        let contract = `using System.Runtime.InteropServices;
namespace Contracts {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.` + charSet + `)]
    public struct Payload { ` + csField + ` }
}`
        using let fixture = CSharpFixture(contract, allowUnsafe: true)
        let imported = `import System.Runtime.InteropServices
@UnmanagedCallersOnly func Param(value Contracts.Payload) int32 { return 7 }
@UnmanagedCallersOnly func Return(value int32) Contracts.Payload { return default(Contracts.Payload) }
`
        let source = `import System.Runtime.InteropServices
@StructLayout(LayoutKind.Sequential, CharSet: CharSet.` + charSet + `)
struct Payload { ` + gsField + ` }
@UnmanagedCallersOnly func Param(value Payload) int32 { return 7 }
@UnmanagedCallersOnly func Return(value int32) Payload { return default(Payload) }
`
        let importedResult = Compile(
            fixture.DirectoryPath,
            "CallbackImportedParity",
            imported,
            fixture.AssemblyPath,
            false
        )
        let sourceResult = Compile(fixture.DirectoryPath, "CallbackSourceParity", source, fixture.AssemblyPath, false)
        if accepted {
            Assert.True(importedResult.Code == 0, importedResult.Diagnostics)
            Assert.True(sourceResult.Code == 0, sourceResult.Diagnostics)
        } else {
            Assert.NotEqual(0, importedResult.Code)
            Assert.NotEqual(0, sourceResult.Code)
            Assert.Equal(2, Regex.Matches(importedResult.Diagnostics, "error GS0648:").Count)
            Assert.Equal(2, Regex.Matches(sourceResult.Diagnostics, "error GS0648:").Count)
        }
    }

    @Theory
    @InlineData("int32", false)
    @InlineData("float64", true)
    func GenericCallbackFieldMarshal_UsesDefinitionAndSubstitutedType(type string, accepted bool) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `import System.Runtime.InteropServices
struct Box[T] { @MarshalAs(UnmanagedType.R8) var Value T }
@UnmanagedCallersOnly func Param(value Box[` + type + `]) int32 { return 7 }
@UnmanagedCallersOnly func Return(value int32) Box[` + type + `] { return default(Box[` + type + `]) }
`
        let result = Compile(fixture.DirectoryPath, "GenericCallbackMarshal", source, fixture.AssemblyPath, false)
        if accepted {
            Assert.True(result.Code == 0, result.Diagnostics)
        } else {
            Assert.NotEqual(0, result.Code)
            Assert.Equal(2, Regex.Matches(result.Diagnostics, "error GS0648:").Count)
        }
    }

    @Fact
    func GenericPInvokeFieldMarshal_IsNotBlittable() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `import System.Runtime.InteropServices
struct Box[T] { @MarshalAs(UnmanagedType.R8) var Value T }
struct Payload { var Field Box[int32] }
@DllImport("native") func Param(value Payload) int32;
`
        let result = Compile(fixture.DirectoryPath, "GenericPInvokeMarshal", source, fixture.AssemblyPath, false)
        Assert.NotEqual(0, result.Code)
        Assert.True(Regex.Matches(result.Diagnostics, "error GS0349:").Count == 1, result.Diagnostics)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func GenericUnicodeLayout_SourceAndImportedAgree(callback bool, nested bool) {
        using let fixture = CSharpFixture(`using System.Runtime.InteropServices;
namespace Contracts {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct Box<T> { public char C; public T V; }
    public struct Payload { public Box<int> Value; }
}`, allowUnsafe: true)
        let source = `import System.Runtime.InteropServices
@StructLayout(LayoutKind.Sequential, CharSet: CharSet.Unicode)
struct Box[T] {
    var C char
    var V T
}
struct Payload { var Value Box[int32] }
`
        let type = if nested { "Payload" } else { "Box[int32]" }
        let annotation = if callback { "@UnmanagedCallersOnly" } else { "@DllImport(\"native\")" }
        let body = if callback { " { return 7 }" } else { ";" }
        let local = source + annotation + " func Probe(value " + type + ") int32" + body
        let imported = "import System.Runtime.InteropServices\n" +
            annotation +
            " func Probe(value Contracts." +
            type +
            ") int32" +
            body
        let localResult = Compile(fixture.DirectoryPath, "GenericUnicodeSource", local, fixture.AssemblyPath, false)
        let importedResult = Compile(
            fixture.DirectoryPath,
            "GenericUnicodeImported",
            imported,
            fixture.AssemblyPath,
            false
        )
        if callback {
            Assert.True(localResult.Code == 0, localResult.Diagnostics)
            Assert.True(importedResult.Code == 0, importedResult.Diagnostics)
        } else {
            Assert.NotEqual(0, localResult.Code)
            Assert.NotEqual(0, importedResult.Code)
            let diagnostic = if nested { "GS0349" } else { "GS0323" }
            Assert.Contains("error " + diagnostic + ":", localResult.Diagnostics)
            Assert.Contains("error " + diagnostic + ":", importedResult.Diagnostics)
            Assert.Equal(1, Regex.Matches(localResult.Diagnostics, "error GS[0-9]+:").Count)
            Assert.Equal(1, Regex.Matches(importedResult.Diagnostics, "error GS[0-9]+:").Count)
        }
    }

    @Theory
    @InlineData("Pass")
    @InlineData("RefBridge.PassUnscoped")
    func FunctionPointer_OutRefReturn_CannotEscapeLocal(target string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `package Probe
import Contracts
import System.Diagnostics.CodeAnalysis
func Pass(@UnscopedRef out value int32) ref int32 {
    value = 42
    return ref value
}
unsafe func Bad() ref int32 {
    var value = 0
    let pointer = &` + target + `
    return ref pointer(out value)
}
`
        let result = Compile(fixture.DirectoryPath, "PointerOutEscape", source, fixture.AssemblyPath, executable: false)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0254", result.Diagnostics)
        Assert.Contains("PointerOutEscape.gs(11,", result.Diagnostics)
    }

    @Fact
    func FunctionPointer_NullConditionalRefReturn_LiftsValue() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
unsafe func Main() {
    var value = 42
    let pointer = &RefBridge.ManagedReturn
    var empty = &RefBridge.ManagedReturn
    empty = nil
    Console.Write("${pointer?(ref value) ?? 0},${empty?(ref value) ?? 0}")
}
`
        let result = Compile(fixture.DirectoryPath, "NullablePointerRefReturn", source, fixture.AssemblyPath)
        Assert.True(result.Code == 0, result.Diagnostics)
        Assert.Equal("42,0", Run(result.Path))
    }

    @Fact
    func ImportedMethodPointer_DuplicateBaseConvention_IsRejected() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
unsafe func Main() { let _ = &RefBridge.DuplicateConvention }
`
        let result = Compile(fixture.DirectoryPath, "DuplicateConvention", source, fixture.AssemblyPath)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0405", result.Diagnostics)
    }

    @Fact
    func FunctionPointer_ImplicitInUnmanagedAddress_Runs() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import System
unsafe func Read(in p *int32) int32 { return *p }
unsafe func Main() {
    var cell = 42
    let fp = &Read
    Console.Write(fp(&cell))
}
`
        let result = Compile(fixture.DirectoryPath, "ImplicitInAddress", source, fixture.AssemblyPath)
        Assert.True(result.Code == 0, result.Diagnostics)
        Assert.Equal("42", Run(result.Path))
    }

    @Fact
    func FunctionPointer_RefReturn_InitializesRefLocal() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
unsafe func Main() {
    var value = 5
    var ref alias = Forward(ref value)
    alias = 12
    Console.Write(value)
}
unsafe func Forward(ref value int32) ref int32 {
    let p = &RefBridge.ManagedReturn
    return ref p(ref value)
}
`
        let result = Compile(fixture.DirectoryPath, "PointerRefLocal", source, fixture.AssemblyPath)
        Assert.True(result.Code == 0, result.Diagnostics)
        Assert.Equal("12", Run(result.Path))
    }

    @Theory
    @InlineData("&RefBridge.ManagedRefReadonly")
    @InlineData("RefBridge.RefReadonlyPointer()")
    func FunctionPointer_RefReadonlyParameter_Runs(expression string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `package Probe
import Contracts
import System
unsafe func Main() {
    var value = 42
    let p = ` + expression + `
    Console.Write("${p(in value)},${p(ref value)},${p(value)},${RefBridge.InvokeManagedRefReadonly(p)}")
}
`
        let result = Compile(fixture.DirectoryPath, "RefReadonlyPointer", source, fixture.AssemblyPath)
        Assert.True(result.Code == 0, result.Diagnostics)
        Assert.Equal("42,42,42,5", Run(result.Path))
    }

    @Fact
    func FunctionPointer_RefReturn_CannotEscapeLocal() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
unsafe func Bad() ref int32 {
    var value = 5
    let p = &RefBridge.ManagedReturn
    return ref p(ref value)
}
`
        let result = Compile(fixture.DirectoryPath, "PointerRefEscape", source, fixture.AssemblyPath, executable: false)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0254", result.Diagnostics)
    }

    @Fact
    func FunctionPointer_ReadonlyReturn_CanInitializeReadonlyAlias() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
unsafe func Main() {
    var value = 42
    let p = &RefBridge.ManagedReadOnlyRef
    let ref readonly alias = p(ref value)
    Console.Write(alias)
}
`
        let result = Compile(fixture.DirectoryPath, "PointerReadonlyAlias", source, fixture.AssemblyPath)
        Assert.True(result.Code == 0, result.Diagnostics)
        Assert.Equal("42", Run(result.Path))
    }

    @Theory
    @InlineData("RefBridge.InvokeManagedRef(&RefBridge.ManagedRefReadonly)")
    @InlineData("RefBridge.InvokeManagedIn(&RefBridge.ManagedRefReadonly)")
    @InlineData("RefBridge.InvokeManagedRef(RefBridge.RefReadonlyPointer())")
    @InlineData("RefBridge.InvokeManagedIn(RefBridge.RefReadonlyPointer())")
    func FunctionPointer_RefReadonlyContract_DoesNotConvert(expression string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\nunsafe func Bad() { let _ = " + expression + " }\n"
        let result = Compile(
            fixture.DirectoryPath,
            "PointerRefReadonlyMismatch",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.NotEqual(0, result.Code)
    }

    @Fact
    func FunctionPointer_RefReadonly_UnassignedRead_IsRejected() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
unsafe func Bad(out value int32) {
    let p = &RefBridge.ManagedRefReadonly
    let _ = p(in value)
    value = 1
}
`
        let result = Compile(
            fixture.DirectoryPath,
            "PointerReadonlyUnassigned",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0239", result.Diagnostics)
    }

    @Fact
    func FunctionPointer_RefReadonly_OutArgument_IsRejected() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
unsafe func Bad() {
    var value = 0
    let p = &RefBridge.ManagedRefReadonly
    let _ = p(out value)
}
`
        let result = Compile(
            fixture.DirectoryPath,
            "PointerReadonlyOut",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0235", result.Diagnostics)
    }

    @Theory
    @InlineData("async func Bad() int32 { return 1 }")
    @InlineData("suspend func Bad() int32 { return 1 }")
    @InlineData("func Bad() int32 { let ch = chan[int32](1)\nreturn <-ch }")
    func UnmanagedCallersOnly_AsyncOrSuspending_IsRejected(declaration string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport System.Runtime.InteropServices\n@UnmanagedCallersOnly " + declaration
        let result = Compile(fixture.DirectoryPath, "AsyncCallback", source, fixture.AssemblyPath, executable: false)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0648", result.Diagnostics)
    }

    @Theory
    @InlineData("async func Work() int32 { return 42 }")
    @InlineData("suspend func Work() int32 { return 42 }")
    @InlineData("func Work() int32 { let ch = chan[int32](1)\nch <- 42\nreturn <-ch }")
    func FunctionPointer_AsyncOrSuspendingTarget_IsRejected(declaration string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\n" + declaration + "\nunsafe func Main() { let p = &Work\nlet _ = p() }\n"
        let result = Compile(fixture.DirectoryPath, "SuspendingPointer", source, fixture.AssemblyPath)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0405", result.Diagnostics)
    }

    @Theory
    @InlineData("&RefBridge.BoolCallback", "")
    @InlineData("&I.M", "sealed interface I { shared { func M() int32; } }")
    func MethodPointer_InvalidTarget_IsRejected(expression string, declaration string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\n" +
            declaration +
            "\nunsafe func Main() { let _ = " +
            expression +
            " }\n"
        let result = Compile(fixture.DirectoryPath, "InvalidPointerTarget", source, fixture.AssemblyPath)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0405", result.Diagnostics)
    }

    @Theory
    @InlineData("let _ = p(out x)")
    @InlineData("let _ = 1 + p(out x)")
    func FunctionPointer_OutForwarding_AssignsOutput(call string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `package Probe
import Contracts
import System
unsafe func Forward(out x int32) {
    let p = &RefBridge.ManagedOut
    ` + call + `
}
unsafe func Main() {
    var x = 0
    Forward(out x)
    Console.Write(x)
}
`
        let result = Compile(fixture.DirectoryPath, "PointerOutForward", source, fixture.AssemblyPath)
        Assert.Equal(0, result.Code)
        Assert.Equal("9", Run(result.Path))
    }

    @Fact
    func FunctionPointer_InlineOutAndDiscard_AreBound() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
unsafe func Main() {
    let p = &RefBridge.ManagedOut
    let _ = p(out var value)
    let _ = p(out _)
    Console.Write(value)
}
`
        let result = Compile(fixture.DirectoryPath, "PointerOutVar", source, fixture.AssemblyPath)
        Assert.True(result.Code == 0, result.Diagnostics)
        Assert.Equal("9", Run(result.Path))
    }

    @Theory
    @InlineData("ManagedRef", "ref", "GS0239")
    @InlineData("ManagedIn", "in", "GS0239")
    func FunctionPointer_UnassignedRead_IsRejected(method string, modifier string, diagnostic string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `package Probe
import Contracts
unsafe func Bad(out x int32) {
    let p = &RefBridge.` + method + `
    let _ = p(` + modifier + ` x)
    x = 1
}
`
        let result = Compile(
            fixture.DirectoryPath,
            "PointerUnassigned",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.NotEqual(0, result.Code)
        Assert.Contains(diagnostic, result.Diagnostics)
    }

    @Theory
    @InlineData("var x int64 = 1", "p(ref x)")
    @InlineData("let x = 1", "p(ref x)")
    @InlineData("var x = 1", "p(value: ref x)")
    @InlineData("var x = 1", "p()")
    @InlineData("var x = 1", "p(ref x, ref x)")
    func FunctionPointer_InvalidArguments_AreRejected(declaration string, call string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\nunsafe func Bad() {\nlet p = &RefBridge.ManagedRef\n" +
            declaration +
            "\nlet _ = " +
            call +
            "\n}\n"
        let result = Compile(
            fixture.DirectoryPath,
            "InvalidPointerArguments",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.True(result.Code != 0, result.Diagnostics)
    }

    @Fact
    func FunctionPointer_NamedArguments_AreRejected() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
unsafe func Target(value int32) int32 { return value }
unsafe func Bad() {
    let p = &Target
    let _ = p(value: 1)
}
`
        let result = Compile(
            fixture.DirectoryPath,
            "NamedPointerArgument",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0246", result.Diagnostics)
    }

    @Fact
    func FunctionPointer_InArgument_PreservesNullableNarrowing() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
unsafe func Read(in value string?) { }
unsafe func Use(value string?) int32 {
    var text = value
    if text != nil {
        let p = &Read
        p(in text)
        return text.Length
    }
    return 0
}
`
        let result = Compile(
            fixture.DirectoryPath,
            "InPointerNarrowing",
            source,
            fixture.AssemblyPath,
            executable: false
        )
        Assert.True(result.Code == 0, result.Diagnostics)
    }

    @Theory
    @InlineData("@UnmanagedCallersOnly func Bad(x (int32, int32)) void {}")
    @InlineData("@UnmanagedCallersOnly func Bad() (int32, int32) { return (1, 2) }")
    @InlineData("@UnmanagedCallersOnly func Bad(x Payload) void {} struct Payload { var pair (int32, int32) }")
    @InlineData("@UnmanagedCallersOnly func Bad(x GenericHolder[(int32, int32)]) void {}")
    func UnmanagedCallersOnly_AutoLayoutTuple_IsRejected(declaration string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\nimport System.Runtime.InteropServices\n" + declaration
        let result = Compile(fixture.DirectoryPath, "TupleCallback", source, fixture.AssemblyPath, executable: false)
        Assert.NotEqual(0, result.Code)
        Assert.Contains("GS0648", result.Diagnostics)
    }

    @Theory
    @InlineData("RefBridge.InvokeManagedRef(&RefBridge.ManagedIn)")
    @InlineData("RefBridge.InvokeManagedIn(&RefBridge.ManagedRef)")
    @InlineData("RefBridge.InvokeManagedRef(&RefBridge.ManagedOut)")
    @InlineData("RefBridge.InvokeManagedOut(&RefBridge.ManagedRef)")
    @InlineData("RefBridge.InvokeManagedReturn(&RefBridge.ManagedReadOnlyRef)")
    @InlineData("RefBridge.InvokeManagedReadonlyReturn(&RefBridge.ManagedReturn)")
    func ImportedMethodPointer_MismatchedRefContracts_AreRejected(expression string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\nunsafe func Main() { let _ = " + expression + " }\n"
        let result = Compile(fixture.DirectoryPath, "WrongRefContract", source, fixture.AssemblyPath)
        Assert.True(result.Code != 0, result.Diagnostics)
        Assert.True(result.Diagnostics.Contains("GS0159") || result.Diagnostics.Contains("GS0154"), result.Diagnostics)
    }

    @Theory
    @InlineData("ManagedIn", "ref")
    @InlineData("ManagedOut", "in")
    @InlineData("ManagedRef", "out")
    func ImportedMethodPointer_MismatchedInvocationRefKind_IsRejected(method string, modifier string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\nunsafe func Main() {\nvar x = 1\nlet p = &RefBridge." +
            method +
            "\nlet _ = p(" +
            modifier +
            " x)\n}\n"
        let result = Compile(fixture.DirectoryPath, "WrongRefInvocation", source, fixture.AssemblyPath)
        Assert.True(result.Code != 0, result.Diagnostics)
    }

    @Theory
    @InlineData("RefBridge.ManagedVarargs")
    @InlineData("IAbstract.Static")
    @InlineData("IAbstract.Virtual")
    func ImportedMethodPointer_AbstractOrVarargs_AreRejected(method string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = "package Probe\nimport Contracts\nunsafe func Main() { let _ = &" + method + " }\n"
        let result = Compile(fixture.DirectoryPath, "InvalidAddress", source, fixture.AssemblyPath)
        Assert.True(result.Code != 0, result.Diagnostics)
        Assert.Contains("GS0405", result.Diagnostics)
    }

    @Theory
    @InlineData("p(ref x) = 2")
    @InlineData("var ref alias = p(ref x)")
    func ImportedMethodPointer_ReadonlyReturn_CannotBeWritten(write string) {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        let source = `package Probe
import Contracts
unsafe func Main() {
    var x = 1
    let p = &RefBridge.ManagedReadOnlyRef
    ` + write + `
}
`
        let result = Compile(fixture.DirectoryPath, "ReadonlyResult", source, fixture.AssemblyPath)
        Assert.True(result.Code != 0, result.Diagnostics)
    }

    @Fact
    func SourceMethodPointer_RefKinds_PreserveAndInvoke() {
        using let fixture = CSharpFixture(ByRefContract, allowUnsafe: true)
        const source = `package Probe
import Contracts
import System
func Input(in x int32) int32 { return x + 3 }
func Output(out x int32) int32 {
    x = 9
    return x
}
func Writable(ref x int32) int32 {
    x++
    return x
}
func View(ref x int32) ref readonly int32 { return ref x }
unsafe func Main() {
    Console.Write("${RefBridge.InvokeManagedIn(&Input)},")
    Console.Write("${RefBridge.InvokeManagedOut(&Output)},")
    Console.Write("${RefBridge.InvokeManagedRef(&Writable)},")
    Console.Write("${RefBridge.InvokeManagedReadonlyReturn(&View)}")
}
`
        let compiled = Compile(fixture.DirectoryPath, "SourceByRef", source, fixture.AssemblyPath)
        Assert.True(compiled.Code == 0, compiled.Diagnostics)
        // ILVerify rejects even a valid `ldarg; ret` byref forwarder; scope that exception to View.
        IlVerifier.Verify(
            compiled.Path,
            []string{fixture.AssemblyPath},
            UnsafeIlVerifyIgnored.Concat([]string{"ReturnPtrToStack"}),
            ignoredErrorScope: "View$$"
        )
        Assert.Equal("8,9,6,5", Run(compiled.Path))
    }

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
    Console.Write("${RefBridge.InvokeManagedReadonlyReturn(&RefBridge.ManagedReadOnlyRef)},")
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
        } catch (ex Exception) when ex.Message.Contains("ImportCalli not implemented", StringComparison.Ordinal) {
            /* The invocation assertions still apply when ILVerify is unavailable. */
        }
        Assert.Equal("6,8,9,10,5,5,6,8,9,10,5,6,9,9,9,6", Run(compiled.Path))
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

@UnmanagedCallersOnly
unsafe func DecimalCallback(x System.Decimal) System.Decimal {
    return x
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
    let decimalOk = UnmanagedBridge.InvokeDecimal(&DecimalCallback)
    Console.Write("${r1},${r2},${r3},${r4},${r5},${r6},${r7},${r8},${r10},${fastOk},${thisOk},${nintSame},${memberOk},${importedCombined},${decimalOk}")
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
        Assert.Equal("15,15,21,25,25,True,True,105,55,True,True,True,True,True,True", output)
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
    @InlineData("MissingAttributeClr", "GS0154")
    @InlineData("WrongCallConvClr", "GS0154")
    @InlineData("UnmanagedToManagedClr", "GS0154")
    @InlineData("OverloadedMismatchClr", "GS0267")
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
        private let UnsafeIlVerifyIgnored []string = []string{
            "UnmanagedPointer",
            "StackUnexpected",
            "StackByRef",
            "ExpectedPtr",
            "StackUnexpectedArrayType"
        }

        private const ByRefContract string = `using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
namespace Contracts {
    public struct GenericHolder<T> where T : unmanaged { public T Value; }
    public static unsafe class RefBridge {
        public static ref int PassUnscoped([UnscopedRef] out int value) { value = 42; return ref value; }
        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl), typeof(CallConvCdecl) })]
        public static int DuplicateConvention(int value) => value;
        [UnmanagedCallersOnly] public static bool BoolCallback(bool value) => value;
        public static int ManagedRef(ref int x) => ++x;
        public static int ManagedIn(in int x) => x + 3;
        public static int ManagedOut(out int x) { x = 9; return x; }
        public static ref int ManagedReturn(ref int x) => ref x;
        public static ref readonly int ManagedReadOnly(in int x) => ref x;
        public static ref readonly int ManagedReadOnlyRef(ref int x) => ref x;
        public static int ManagedRefReadonly(ref readonly int x) => x;
        public static delegate*<ref readonly int, int> RefReadonlyPointer() => &ManagedRefReadonly;
        public static int ManagedVarargs(int x, __arglist) => x;
        public static int InvokeManagedRef(delegate*<ref int, int> p) { int x = 5; return p(ref x); }
        public static int InvokeManagedIn(delegate*<in int, int> p) { int x = 5; return p(in x); }
        public static int InvokeManagedRefReadonly(delegate*<ref readonly int, int> p) { int x = 5; return p(in x); }
        public static int InvokeManagedOut(delegate*<out int, int> p) { int x; return p(out x); }
        public static int InvokeManagedReturn(delegate*<ref int, ref int> p) { int x = 5; p(ref x) = 10; return x; }
        public static int InvokeManagedReadOnly(delegate*<in int, ref readonly int> p) { int x = 5; return p(in x); }
        public static int InvokeManagedReadonlyReturn(delegate*<ref int, ref readonly int> p) { int x = 5; return p(ref x); }
    }
    public static class GenericRef<T> {
        public static int ManagedRef(ref int x) => ++x;
        public static int ManagedIn(in int x) => x + 3;
        public static int ManagedOut(out int x) { x = 9; return x; }
        public static ref int ManagedReturn(ref int x) => ref x;
        public static ref readonly int ManagedReadOnly(in int x) => ref x;
    }
    public interface IAbstract {
        static abstract int Static(int x);
        static virtual int Virtual(int x) => x;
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
        public static bool InvokeDecimal(delegate* unmanaged<decimal, decimal> cb) => cb(12.5m) == 12.5m;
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
            targetOS string = ""
        )(Code int32, Diagnostics string, Path string) {
            let sourcePath = Path.Combine(directory, name + ".gs")
            let outputPath = Path.Combine(directory, name + ".dll")
            File.WriteAllText(sourcePath, source)
            let arguments = List[string]{
                if executable { "/target:exe" } else { "/target:library" },
                "/targetframework:net10.0",
                "/deterministic+",
                "/debug:none",
                "/out:" + outputPath,
                "/reference:" + reference,
                sourcePath
            }
            if targetOS.Length != 0 {
                arguments.Add("/targetos:" + targetOS)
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
