// <copyright file="Issue6354NonGenericClrMethodGroupNullabilityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #6354: ordinary non-generic CLR method-group conversions must enforce
/// declaration-aware return and parameter nullability through canonical ADR-0193
/// readers, adapt oblivious (`T!`) slots with runtime platform nil checks per
/// ADR-0186, preserve owner nullability during natural method-group inference,
/// and keep the approved nullable extension-receiver policy intact.
class Issue6354NonGenericClrMethodGroupNullabilityTests {
    @Theory
    @MemberData("RejectedCases")
    func RejectedNullabilityContract_ReportsSingleGs0218AtExactSpan(
        caseName string,
        useObliviousProducer bool,
        source string,
        expectedSpanPrefix string
    ) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_rej_${caseName}_").FullName
        try {
            let libPath = if useObliviousProducer {
                CompileCSharpObliviousProducer(tempDir)
            } else {
                CompileCSharpProducer(tempDir)
            }
            let fileName = "$caseName.gs"
            let outPath = Path.Combine(tempDir, "$caseName.dll")
            let log = Compile(tempDir, fileName, source, outPath, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(outPath), "$caseName must not emit. Log:\n$log")
            Assert.True(
                log.Contains(expectedSpanPrefix, StringComparison.Ordinal),
                "Expected '$expectedSpanPrefix' for $caseName. Log:\n$log"
            )
            let errorCount = SplitLines(log).Count(
                (line string) -> line.Contains(": error GS", StringComparison.Ordinal)
            )
            Assert.True(errorCount == 1, "Expected 1 error for $caseName, got $errorCount. Log:\n$log")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NativeRoslynControls_MatchRejectedStaticContracts() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_roslyn_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let references = BuildRoslynReferences(libPath)
            let csErrors = Dictionary[string, ReportDiagnostic]()
            csErrors["CS8619"] = ReportDiagnostic.Error
            csErrors["CS8621"] = ReportDiagnostic.Error
            csErrors["CS8622"] = ReportDiagnostic.Error
            let csOptions = CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
                .WithNullableContextOptions(NullableContextOptions.Enable)
                .WithSpecificDiagnosticOptions(csErrors)

            let badRetCs = CSharpCompilation.Create(
                "NativeBadReturn",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using NonGenericNullabilityControl;
public static class Probe
{
    public static Func<string, string> Bad() => Api.NonGenericEcho;
}
`)},
                references,
                csOptions
            )
            let badRetResult = badRetCs.Emit(Path.Combine(tempDir, "NativeBadReturn.dll"))
            Assert.False(badRetResult.Success)
            Assert.Contains(badRetResult.Diagnostics, (d Diagnostic) -> d.Id == "CS8619" || d.Id == "CS8621")

            let badParamCs = CSharpCompilation.Create(
                "NativeBadParam",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using NonGenericNullabilityControl;
public static class Probe
{
    public static Func<string?, string?> Bad() => Api.NonGenericEcho;
}
`)},
                references,
                csOptions
            )
            let badParamResult = badParamCs.Emit(Path.Combine(tempDir, "NativeBadParam.dll"))
            Assert.False(badParamResult.Success)
            Assert.Contains(badParamResult.Diagnostics, (d Diagnostic) -> d.Id == "CS8622")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func StaticAndOverloadPositiveControls_CompileVerifyAndRun() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_pos_static_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodStatic.dll")
            let goodLog = Compile(tempDir, "GoodStatic.gs", `package P
import System
import NonGenericNullabilityControl

let ok Func[string, string?] = Api.NonGenericEcho
let okFn (string) -> string? = Api.NonGenericEcho
let contravariant Func[string, string] = Api.TakeNullable
let overloadPick Func[string?, string] = Api.Overloaded
let paramsFn Func[[]string, int32] = Api.JoinNonNullParams
let defaultFn Func[string, string] = Api.WithNonNullDefault
Console.WriteLine((ok("x") == nil).ToString())
Console.WriteLine((okFn("y") == nil).ToString())
Console.WriteLine(contravariant("ok"))
Console.WriteLine(overloadPick(nil))
Console.WriteLine(paramsFn([]string{"a", "bb"}).ToString())
Console.WriteLine(defaultFn("def"))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Positive static contracts must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodStatic must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"True", "True", "ok", "obj:nil", "3", "def"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InstanceAndConstructedGenericPositiveControls_CompileVerifyAndRun() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_pos_instance_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodInstanceAndBox.dll")
            let goodLog = Compile(tempDir, "GoodInstanceAndBox.gs", `package P
import System
import NonGenericNullabilityControl

let holder = PlainHolder()
let getPlain Func[string?] = holder.GetMaybe
let takePlain Action[string] = holder.AcceptNonNull
let nullableBox = Box[string?](nil)
let getNullable Func[string?] = nullableBox.Get
let getNullableObj Func[object?] = nullableBox.Get
let setNullable Action[string] = nullableBox.Take
let nonNullBox = Box[string]("init")
let getNonNull Func[string] = nonNullBox.Get
let setNonNull Action[string] = nonNullBox.Take
let makeNullable Func[string?, string?] = Box[string?].Make
let makeNonNull Func[string, string] = Box[string].Make

takePlain("p")
setNullable("n")
setNonNull("s")
Console.WriteLine((getPlain() == nil).ToString())
Console.WriteLine(getNullable() ?? "<nil>")
Console.WriteLine((getNullableObj() ?? "<nil>").ToString())
Console.WriteLine(getNonNull())
Console.WriteLine((makeNullable(nil) == nil).ToString())
Console.WriteLine(makeNonNull("m"))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Positive instance/box contracts must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodInstanceAndBox must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"True", "n", "n", "s", "True", "m"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InnerByRefAndExtensionPositiveControls_CompileVerifyAndRun() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_pos_inner_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GoodInnerAndRef.dll")
            let goodLog = Compile(tempDir, "GoodInnerAndRef.gs", `package P
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

let getList Func[List[string?]] = Api.GetNullableList
let takeList Action[List[string]] = Api.TakeNonNullList
let mutate MutateNullableRef = Api.MutateNullable
let readIn ReadNonNullIn = Api.ReadNonNullIn
let produceOut ProduceNullableOut = Api.ProduceNullableOut
let extNullable Func[string?] = "hi".MaybeSuffix
let maybeNums List[int32]? = List[int32]{1, 2, 3}
let countFn Func[int32] = maybeNums.Count

let items = getList()
takeList(List[string]{"a"})
var slot string? = "before"
mutate(&slot)
let nonNullInput = "in-ok"
let inLen = readIn(in nonNullInput)
var outSlot string? = "before-out"
produceOut(out outSlot)
Console.WriteLine(items.Count.ToString())
Console.WriteLine((slot == nil).ToString())
Console.WriteLine(inLen.ToString())
Console.WriteLine((outSlot == nil).ToString())
Console.WriteLine((extNullable() == nil).ToString())
Console.WriteLine(countFn().ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Positive inner/ref/extension controls must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodInnerAndRef must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"1", "True", "5", "True", "True", "3"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ObliviousExtensionAndOrdinaryMethods_EnforcePlatformNilCheckAtRuntime() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_oblivious_nil_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ObliviousRuntimeChecks.dll")
            let log = Compile(tempDir, "ObliviousRuntimeChecks.gs", `package P
import System
import System.Collections.Generic
import NonGenericNullabilityControl
import ObliviousNonGenericControl

func CheckThrows(name string, action () -> void) {
    try {
        action()
        Console.WriteLine(name + ":NO_THROW")
    } catch (ex NullReferenceException) {
        Console.WriteLine(name + ":NRE")
    }
}

let extNull Func[string] = "seed".Legacy
let extOk Func[string] = "seed".LegacyNonNull
let staticNull Func[string, string] = LegacyApi.ObliviousNull
let staticOk Func[string, string] = LegacyApi.ObliviousEcho
let staticNullable Func[string?, string?] = LegacyApi.ObliviousEcho
let legacyHolder = LegacyHolder()
let instNull Func[string] = legacyHolder.GetNull
let instOk Func[string] = legacyHolder.GetOk
let legacyList Func[List[string?]] = LegacyApi.GetLegacyList
let legacyDel LegacyEchoDelegate = Api.StrictEcho

CheckThrows("ext-null", () -> {
    let _ = extNull()
})
Console.WriteLine("ext-ok:" + extOk())
CheckThrows("static-null", () -> {
    let _ = staticNull("x")
})
Console.WriteLine("static-ok:" + staticOk("oblivious"))
Console.WriteLine("static-nullable:" + (staticNullable("ok") ?? "<nil>"))
CheckThrows("inst-null", () -> {
    let _ = instNull()
})
Console.WriteLine("inst-ok:" + instOk())
Console.WriteLine("legacy-list:" + legacyList().Count.ToString())
CheckThrows("legacy-del-param-null", () -> {
    let _ = legacyDel(nil)
})
Console.WriteLine("legacy-del-ok:" + legacyDel("hi"))
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ObliviousRuntimeChecks must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ObliviousRuntimeChecks must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "ext-null:NRE",
                    "ext-ok:ok:seed",
                    "static-null:NRE",
                    "static-ok:oblivious",
                    "static-nullable:ok",
                    "inst-null:NRE",
                    "inst-ok:inst-ok",
                    "legacy-list:1",
                    "legacy-del-param-null:NRE",
                    "legacy-del-ok:strict:hi"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NaturalMethodGroupInterpolation_PreservesOwnerNullability() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_natural_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "NaturalMethodGroup.dll")
            let log = Compile(tempDir, "NaturalMethodGroup.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let box = Box[string?](nil)
let interpGet = "${box.Get}"
let interpTake = "${box.Take}"
let interpMake = "${Box[string?].Make}"
let interpLegacy = "${LegacyApi.ObliviousEcho}"

Console.WriteLine((interpGet.Length > 0).ToString())
Console.WriteLine((interpTake.Length > 0).ToString())
Console.WriteLine((interpMake.Length > 0).ToString())
Console.WriteLine((interpLegacy.Length > 0).ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "NaturalMethodGroup must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "NaturalMethodGroup must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"True", "True", "True", "True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ObliviousEventSubscription_StaticAndInstanceHandlers_PreserveDelegateEqualityAndNilChecks() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_events_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ObliviousEventEquality.dll")
            let log = Compile(tempDir, "ObliviousEventEquality.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

func MakeStaticHandler() LegacyEventHandler -> Api.HandleNonNull

func UnsubscribeStatic() {
    LegacyEventSource.OnText -= Api.HandleNonNull
}

func MakeInstanceHandler(holder PlainHolder) LegacyEventHandler -> holder.HandleInstanceNonNull

func UnsubscribeInstance(src LegacyEventInstance, holder PlainHolder) {
    src.OnText -= holder.HandleInstanceNonNull
}

func CheckThrows(name string, action () -> void) {
    try {
        action()
        Console.WriteLine(name + ":NO_THROW")
    } catch (ex NullReferenceException) {
        Console.WriteLine(name + ":NRE")
    }
}

let s1 LegacyEventHandler = Api.HandleNonNull
let s2 LegacyEventHandler = MakeStaticHandler()
Console.WriteLine("static-eq:" + s1.Equals(s2).ToString())

LegacyEventSource.OnText += Api.HandleNonNull
LegacyEventSource.Raise("abc")
Console.WriteLine("static-hits-1:" + Api.StaticEventHits.ToString())
CheckThrows("static-nil", () -> {
    LegacyEventSource.Raise(nil)
})
UnsubscribeStatic()
LegacyEventSource.Raise("zzzz")
Console.WriteLine("static-hits-2:" + Api.StaticEventHits.ToString())

let holder1 = PlainHolder()
let holder2 = PlainHolder()
let i1 LegacyEventHandler = holder1.HandleInstanceNonNull
let i2 LegacyEventHandler = MakeInstanceHandler(holder1)
let i3 LegacyEventHandler = holder2.HandleInstanceNonNull
Console.WriteLine("inst-eq-same:" + i1.Equals(i2).ToString())
Console.WriteLine("inst-eq-diff:" + i1.Equals(i3).ToString())

let ev = LegacyEventInstance()
ev.OnText += holder1.HandleInstanceNonNull
ev.Raise("hi")
Console.WriteLine("inst-hits-1:" + holder1.InstanceHits.ToString())
CheckThrows("inst-nil", () -> {
    ev.Raise(nil)
})
UnsubscribeInstance(ev, holder1)
ev.Raise("zzzz")
Console.WriteLine("inst-hits-2:" + holder1.InstanceHits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ObliviousEventEquality must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ObliviousEventEquality must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "static-eq:True",
                    "static-hits-1:3",
                    "static-nil:NRE",
                    "static-hits-2:3",
                    "inst-eq-same:True",
                    "inst-eq-diff:False",
                    "inst-hits-1:2",
                    "inst-nil:NRE",
                    "inst-hits-2:2"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func AllowNullMethodGroupInput_AcceptsNullableAndObliviousDelegatesWithoutThrowing() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_allownull_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "AllowNullInputs.dll")
            let log = Compile(tempDir, "AllowNullInputs.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let nullableStatic Func[string?, string] = Api.AcceptAllowNull
let obliviousStatic LegacyAllowNullDelegate = Api.AcceptAllowNull
let holder = PlainHolder()
let nullableInst Func[string?, string] = holder.AcceptInstanceAllowNull
let obliviousInst LegacyAllowNullDelegate = holder.AcceptInstanceAllowNull
let interpAllowNull = "${Api.AcceptAllowNull}"

Console.WriteLine(nullableStatic(nil))
Console.WriteLine(nullableStatic("hi"))
Console.WriteLine(obliviousStatic(nil))
Console.WriteLine(obliviousStatic("ok"))
Console.WriteLine(nullableInst(nil))
Console.WriteLine(obliviousInst(nil))
Console.WriteLine((interpAllowNull.Length > 0).ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "AllowNullInputs must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "AllowNullInputs must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"<allow-null>", "hi", "<allow-null>", "ok", "<inst-allow-null>", "<inst-allow-null>", "True"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func CanonicalAdapterKey_DistinctPackagesSameTypeName_DoNotCollide() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_pkgkey_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let fileA = Path.Combine(tempDir, "PkgA.gs")
            let fileB = Path.Combine(tempDir, "PkgB.gs")
            let mainFile = Path.Combine(tempDir, "Main.gs")
            File.WriteAllText(fileA, `package PkgA
public class Foo {
    public func Label() string -> "A"
}
`)
            File.WriteAllText(fileB, `package PkgB
public class Foo {
    public func Label() string -> "B"
}
`)
            File.WriteAllText(mainFile, `package App
import System
import ObliviousNonGenericControl

let a = PkgA.Foo()
let b = PkgB.Foo()
let fa Func[string] = a.LegacyNonNull
let fb Func[string] = b.LegacyNonNull
Console.WriteLine(fa())
Console.WriteLine(fb())
`)
            let exePath = Path.Combine(tempDir, "PkgKeyApp.dll")
            let args = List[string]{
                "/out:" + exePath,
                "/target:exe",
                "/targetframework:net10.0",
                "/reference:" + obliviousLibPath
            }
            for reference in TrustedPlatformAssemblies() {
                args.Add("/reference:" + reference)
            }
            args.Add(fileA)
            args.Add(fileB)
            args.Add(mainFile)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            let log = compileOut.ToString() + compileErr.ToString()
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "PkgKeyApp must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "PkgKeyApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:PkgA.Foo", "ok:PkgB.Foo"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ReceiverViewIndependence_DerivedAndBaseViews_EqualAndUnsubscribe() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_view_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ReceiverViewEquality.dll")
            let log = Compile(tempDir, "ReceiverViewEquality.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let derived = DerivedHandler()
let baseRef BaseHandler = derived
let d1 LegacyEventHandler = derived.HandleBase
let d2 LegacyEventHandler = baseRef.HandleBase
Console.WriteLine("eq:" + d1.Equals(d2).ToString())

let ev = LegacyEventInstance()
ev.OnText += derived.HandleBase
ev.Raise("abc")
Console.WriteLine("hits-1:" + derived.BaseHits.ToString())
ev.OnText -= baseRef.HandleBase
ev.Raise("zzzz")
Console.WriteLine("hits-2:" + derived.BaseHits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ReceiverViewEquality must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ReceiverViewEquality must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "hits-1:3", "hits-2:3"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClosedFirstArgument_InterpolationAndCapturedLocal_LowerAndBoxCleanly() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_lower_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ClosedArgLower.dll")
            let log = Compile(tempDir, "ClosedArgLower.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

var tag = "v1"
let bump () -> void = () -> {
    tag = "v2"
}
bump()
let makeDirect () -> LegacyEventHandler = () -> PlainHolder.Make("tag:$tag").HandleInstanceNonNull
let h = makeDirect()
h("ok")
let h2 LegacyEventHandler = PlainHolder.Make("direct:$tag").HandleInstanceNonNull
h2("yes")
Console.WriteLine(PlainHolder.LastTag)
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ClosedArgLower must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ClosedArgLower must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"direct:v2:yes"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ProtectedClrBaseMethod_InSubclass_EmitsVerifiableAdapterAndPreservesEquality() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_protected_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ProtectedAdapter.dll")
            let log = Compile(tempDir, "ProtectedAdapter.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

class SubHandler : ProtectedBase {
    func Run() {
        let a LegacyEventHandler = this.HandleProtected
        let b LegacyEventHandler = this.HandleProtected
        Console.WriteLine("prot-inst-eq:" + a.Equals(b).ToString())

        let ev = LegacyEventInstance()
        ev.OnText += this.HandleProtected
        ev.Raise("abc")
        Console.WriteLine("prot-inst-hits-1:" + this.ProtectedHits.ToString())
        try {
            ev.Raise(nil)
            Console.WriteLine("prot-inst-nil:NO_THROW")
        } catch (ex NullReferenceException) {
            Console.WriteLine("prot-inst-nil:NRE")
        }
        ev.OnText -= this.HandleProtected
        ev.Raise("zzzz")
        Console.WriteLine("prot-inst-hits-2:" + this.ProtectedHits.ToString())

        let s1 LegacyEventHandler = ProtectedBase.HandleProtectedStatic
        let s2 LegacyEventHandler = ProtectedBase.HandleProtectedStatic
        Console.WriteLine("prot-stat-eq:" + s1.Equals(s2).ToString())
        LegacyEventSource.OnText += ProtectedBase.HandleProtectedStatic
        LegacyEventSource.Raise("hi")
        Console.WriteLine("prot-stat-hits-1:" + ProtectedBase.ProtectedStaticHits.ToString())
        LegacyEventSource.OnText -= ProtectedBase.HandleProtectedStatic
        LegacyEventSource.Raise("zzzz")
        Console.WriteLine("prot-stat-hits-2:" + ProtectedBase.ProtectedStaticHits.ToString())
    }
}

SubHandler().Run()
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ProtectedAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ProtectedAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "prot-inst-eq:True",
                    "prot-inst-hits-1:3",
                    "prot-inst-nil:NRE",
                    "prot-inst-hits-2:3",
                    "prot-stat-eq:True",
                    "prot-stat-hits-1:2",
                    "prot-stat-hits-2:2"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func AllowNullOnDelegateInvokeParameter_RejectsStrictMethodAndAcceptsNullableOrAllowNull() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_del_allownull_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)

            let badNonGenericPath = Path.Combine(tempDir, "BadAllowNullDel.dll")
            let badNonGenericLog = Compile(tempDir, "BadAllowNullDel.gs", `import NonGenericNullabilityControl

let bad AllowNullInvokeDelegate = Api.HandleNonNull
`, badNonGenericPath, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(badNonGenericPath),
                "AllowNullInvokeDelegate must reject strict method. Log:\n$badNonGenericLog"
            )
            Assert.Contains("(3,35,3,52): error GS0218:", badNonGenericLog, StringComparison.Ordinal)

            let badGenericPath = Path.Combine(tempDir, "BadGenericAllowNullDel.dll")
            let badGenericLog = Compile(tempDir, "BadGenericAllowNullDel.gs", `import NonGenericNullabilityControl

let bad GenericAllowNullInvokeDelegate[string] = Api.HandleNonNull
`, badGenericPath, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(badGenericPath),
                "GenericAllowNullInvokeDelegate must reject strict method. Log:\n$badGenericLog"
            )
            Assert.Contains("(3,50,3,67): error GS0218:", badGenericLog, StringComparison.Ordinal)

            let goodPath = Path.Combine(tempDir, "GoodAllowNullDel.dll")
            let goodLog = Compile(tempDir, "GoodAllowNullDel.gs", `package P
import System
import NonGenericNullabilityControl

let loose AllowNullInvokeDelegate = Api.TakeNullableVoid
let marked AllowNullInvokeDelegate = Api.AcceptAllowNullVoid
let gLoose GenericAllowNullInvokeDelegate[string] = Api.TakeNullableVoid
let gMarked GenericAllowNullInvokeDelegate[string] = Api.AcceptAllowNullVoid

loose(nil)
marked(nil)
gLoose("ok")
gMarked(nil)
Console.WriteLine(Api.LastVoidValue)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "GoodAllowNullDel must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodAllowNullDel must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"allow-null-void:<nil>"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClosedFirstArgument_UnassignedOutReceiver_ReportsGS0239() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_defassign_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let outPath = Path.Combine(tempDir, "UnassignedReceiver.dll")
            let log = Compile(tempDir, "UnassignedReceiver.gs", `package P
import System
import ObliviousNonGenericControl

func Bad(out value string) Func[string] {
    let h Func[string] = value.LegacyNonNull
    value = "assigned-later"
    return h
}
`, outPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.False(File.Exists(outPath), "Unassigned out receiver must not emit. Log:\n$log")
            Assert.True(
                log.Contains("error GS0239:", StringComparison.Ordinal),
                "Expected GS0239 for unassigned out receiver. Log:\n$log"
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClosedFirstArgument_AwaitedReceiver_CompilesUnderLegacyAsyncAndRuns() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_awaitrecv_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "AwaitedReceiverLegacyAsync.dll")
            let log = Compile(tempDir, "AwaitedReceiverLegacyAsync.gs", `package P
import System
import System.Threading.Tasks
import NonGenericNullabilityControl
import ObliviousNonGenericControl

async func GetHolderAsync() Task[PlainHolder] {
    await Task.Yield()
    return PlainHolder.Make("awaited")
}

async func RunAsync() Task[string] {
    let h LegacyEventHandler = (await GetHolderAsync()).HandleInstanceNonNull
    h("ok")
    return PlainHolder.LastTag
}

Console.WriteLine(RunAsync().GetAwaiter().GetResult())
`, exePath, "/target:exe", "/runtime-async-", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "AwaitedReceiverLegacyAsync must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "AwaitedReceiverLegacyAsync must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"awaited:ok"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func VirtualOverride_DerivedAndBaseViews_EqualUnsubscribeAndDispatchVirtually() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_voverride_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "VirtualOverrideEquality.dll")
            let log = Compile(tempDir, "VirtualOverrideEquality.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let derived = DerivedHandler()
let baseRef BaseHandler = derived
let d1 LegacyEventHandler = derived.HandleVirtual
let d2 LegacyEventHandler = baseRef.HandleVirtual
Console.WriteLine("veq:" + d1.Equals(d2).ToString())

let ev = LegacyEventInstance()
ev.OnText += derived.HandleVirtual
ev.Raise("abc")
Console.WriteLine("vhits-1:" + derived.VirtualHits.ToString())
ev.OnText -= baseRef.HandleVirtual
ev.Raise("zzzz")
Console.WriteLine("vhits-2:" + derived.VirtualHits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "VirtualOverrideEquality must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "VirtualOverrideEquality must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"veq:True", "vhits-1:103", "vhits-2:103"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericProtectedSubclass_InstanceAndStaticHandlers_VerifyEqualAndUnsubscribe() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_genprot_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericProtectedAdapter.dll")
            let log = Compile(tempDir, "GenericProtectedAdapter.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

class GenericSubHandler[T] : ProtectedBase {
    func Run() {
        let a LegacyEventHandler = this.HandleProtected
        let b LegacyEventHandler = this.HandleProtected
        Console.WriteLine("gprot-inst-eq:" + a.Equals(b).ToString())

        let ev = LegacyEventInstance()
        ev.OnText += this.HandleProtected
        ev.Raise("abc")
        Console.WriteLine("gprot-inst-hits-1:" + this.ProtectedHits.ToString())
        try {
            ev.Raise(nil)
            Console.WriteLine("gprot-inst-nil:NO_THROW")
        } catch (ex NullReferenceException) {
            Console.WriteLine("gprot-inst-nil:NRE")
        }
        ev.OnText -= this.HandleProtected
        ev.Raise("zzzz")
        Console.WriteLine("gprot-inst-hits-2:" + this.ProtectedHits.ToString())

        let s1 LegacyEventHandler = ProtectedBase.HandleProtectedStatic
        let s2 LegacyEventHandler = ProtectedBase.HandleProtectedStatic
        Console.WriteLine("gprot-stat-eq:" + s1.Equals(s2).ToString())
        LegacyEventSource.OnText += ProtectedBase.HandleProtectedStatic
        LegacyEventSource.Raise("hi")
        Console.WriteLine("gprot-stat-hits-1:" + ProtectedBase.ProtectedStaticHits.ToString())
        LegacyEventSource.OnText -= ProtectedBase.HandleProtectedStatic
        LegacyEventSource.Raise("zzzz")
        Console.WriteLine("gprot-stat-hits-2:" + ProtectedBase.ProtectedStaticHits.ToString())
    }
}

GenericSubHandler[int32]().Run()
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericProtectedAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericProtectedAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "gprot-inst-eq:True",
                    "gprot-inst-hits-1:3",
                    "gprot-inst-nil:NRE",
                    "gprot-inst-hits-2:3",
                    "gprot-stat-eq:True",
                    "gprot-stat-hits-1:2",
                    "gprot-stat-hits-2:2"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func CanonicalAdapterKey_NestedTypesWithDistinctEnclosingTypeArgs_DoNotCollide() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_enclosing_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "EnclosingTypeArgsKey.dll")
            let log = Compile(tempDir, "EnclosingTypeArgsKey.gs", `package P
import System
import ObliviousNonGenericControl

class Outer[T] {
    public class Inner {
    }
}

let a = Outer[int32].Inner()
let b = Outer[string].Inner()
let fa Func[string] = a.LegacyNonNull
let fb Func[string] = b.LegacyNonNull
Console.WriteLine(fa())
Console.WriteLine(fb())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "EnclosingTypeArgsKey must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "EnclosingTypeArgsKey must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"ok:P.Outer`1+Inner[System.Int32]", "ok:P.Outer`1+Inner[System.String]"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClosedFirstArgument_GoOperandEvaluationOrderAndExceptionSite() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_goorder_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GoOrder.dll")
            let log = Compile(tempDir, "GoOrder.gs", `package P
import System
import System.Threading
import ObliviousNonGenericControl

let done = ManualResetEventSlim(false)

func MakeLegacyHolder(fail bool) LegacyHolder {
    Console.WriteLine("1:make")
    if fail {
        throw InvalidOperationException("spawner-boom")
    }
    return LegacyHolder()
}

func Next() int32 {
    Console.WriteLine("2:next")
    return 42
}

func Use(get () -> string, n int32) {
    Console.WriteLine("3:child:" + get() + ":" + n.ToString())
    done.Set()
}

go Use(MakeLegacyHolder(false).GetOk, Next())
done.Wait(5000)

try {
    go Use(MakeLegacyHolder(true).GetOk, Next())
    Console.WriteLine("4:no-throw")
} catch (ex InvalidOperationException) {
    Console.WriteLine("4:caught:" + ex.Message)
}
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GoOrder must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GoOrder must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"1:make", "2:next", "3:child:inst-ok:42", "1:make", "4:caught:spawner-boom"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClosedFirstArgument_ReAdaptedCovarianceAfterCast_PreservesArityAndClosedReceiver() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_recast_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "RecastAdapter.dll")
            let log = Compile(tempDir, "RecastAdapter.gs", `package P
import System
import ObliviousNonGenericControl

let holder = LegacyHolder()
let f () -> object = cast[() -> string](holder.GetOk)
Console.WriteLine("ok:" + f().ToString())

let bad () -> object = cast[() -> string](holder.GetNull)
try {
    let _ = bad()
    Console.WriteLine("nil:NO_THROW")
} catch (ex NullReferenceException) {
    Console.WriteLine("nil:NRE")
}
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "RecastAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "RecastAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:inst-ok", "nil:NRE"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericProtectedSubclass_GenericMethodAdapter_VerifiesAndRuns() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_genprotm_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericProtectedMethodAdapter.dll")
            let log = Compile(tempDir, "GenericProtectedMethodAdapter.gs", `package P
import System
import ObliviousNonGenericControl

class Sub[T] : ObliviousProtectedBase {
    func Make[U](sample U, nullSample U) {
        let f1 Func[U, string] = this.Echo
        let f2 Func[U, string] = this.Echo
        Console.WriteLine("eq:" + f1.Equals(f2).ToString())
        Console.WriteLine("val:" + f1(sample))
        try {
            let _ = f1(nullSample)
            Console.WriteLine("nil:NO_THROW")
        } catch (ex NullReferenceException) {
            Console.WriteLine("nil:NRE")
        }
    }
}

Sub[int32]().Make[string]("hello", "RETURN_NULL")
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericProtectedMethodAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericProtectedMethodAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "val:echo:hello", "nil:NRE"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InterfaceAndClassViews_EqualUnsubscribeAndEnforceNilChecks() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_ifaceview_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "InterfaceViewAdapter.dll")
            let log = Compile(tempDir, "InterfaceViewAdapter.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let h = InterfaceHandler()
let iface IHandler = h
let a LegacyEventHandler = h.Handle
let b LegacyEventHandler = iface.Handle
Console.WriteLine("ieq:" + a.Equals(b).ToString())

let ev = LegacyEventInstance()
ev.OnText += h.Handle
ev.Raise("abc")
Console.WriteLine("ihits-1:" + h.Hits.ToString())
try {
    ev.Raise(nil)
    Console.WriteLine("inil:NO_THROW")
} catch (ex NullReferenceException) {
    Console.WriteLine("inil:NRE")
}
ev.OnText -= iface.Handle
ev.Raise("zzzz")
Console.WriteLine("ihits-2:" + h.Hits.ToString())

ev.OnText += iface.Handle
ev.Raise("hi")
Console.WriteLine("ihits-3:" + h.Hits.ToString())
ev.OnText -= h.Handle
ev.Raise("zzzz")
Console.WriteLine("ihits-4:" + h.Hits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "InterfaceViewAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "InterfaceViewAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"ieq:True", "ihits-1:3", "inil:NRE", "ihits-2:3", "ihits-3:5", "ihits-4:5"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ProtectedNestedTypeStaticMethod_InSubclass_VerifiesAndRuns() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_protnested_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ProtectedNestedType.dll")
            let log = Compile(tempDir, "ProtectedNestedType.gs", `package P
import System
import ObliviousNonGenericControl

class SubNested : NestedOwnerBase {
    func Run() {
        let f1 Func[string] = NestedOwnerBase.Secret.Get
        let f2 Func[string] = NestedOwnerBase.Secret.Get
        Console.WriteLine("eq:" + f1.Equals(f2).ToString())
        Console.WriteLine("val:" + f1())
        let bad Func[string] = NestedOwnerBase.Secret.GetNull
        try {
            let _ = bad()
            Console.WriteLine("nil:NO_THROW")
        } catch (ex NullReferenceException) {
            Console.WriteLine("nil:NRE")
        }
    }
}

SubNested().Run()
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ProtectedNestedType must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ProtectedNestedType must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "val:secret-ok", "nil:NRE"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func BaseAndDerivedExplicitInterfaceReimplementation_PreservesDistinctDispatchAndBaseDerivedEquality() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_reimpl_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ExplicitReimpl.dll")
            let log = Compile(tempDir, "ExplicitReimpl.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let d = ReimplDerived()
let b ReimplBase = d
let i IHandler = d
let db LegacyEventHandler = b.Handle
let dd LegacyEventHandler = d.Handle
let di LegacyEventHandler = i.Handle
Console.WriteLine("bd-eq:" + db.Equals(dd).ToString())
Console.WriteLine("bi-eq:" + db.Equals(di).ToString())

db("abc")
di("xy")
Console.WriteLine("counts:" + d.ClassHits.ToString() + ":" + d.ExplicitHits.ToString())

let ev = LegacyEventInstance()
ev.OnText += b.Handle
ev.OnText += i.Handle
ev.Raise("hi")
Console.WriteLine("both:" + d.ClassHits.ToString() + ":" + d.ExplicitHits.ToString())
ev.OnText -= d.Handle
ev.Raise("hi")
Console.WriteLine("after-class-unsub:" + d.ClassHits.ToString() + ":" + d.ExplicitHits.ToString())
ev.OnText -= i.Handle
ev.Raise("hi")
Console.WriteLine("after-iface-unsub:" + d.ClassHits.ToString() + ":" + d.ExplicitHits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ExplicitReimpl must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ExplicitReimpl must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "bd-eq:True",
                    "bi-eq:False",
                    "counts:3:2",
                    "both:5:4",
                    "after-class-unsub:5:6",
                    "after-iface-unsub:5:6"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func SealedClassPublicIFooAndExplicitIBar_PreservesExactViewIdentity() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_sealeddual_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "SealedDualView.dll")
            let log = Compile(tempDir, "SealedDualView.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let s = SealedDual()
let f IFoo = s
let b IBar = s
let ds LegacyEventHandler = s.Handle
let df LegacyEventHandler = f.Handle
let db LegacyEventHandler = b.Handle
Console.WriteLine("sf-eq:" + ds.Equals(df).ToString())
Console.WriteLine("sb-eq:" + ds.Equals(db).ToString())

let ev = LegacyEventInstance()
ev.OnText += s.Handle
ev.Raise("abc")
Console.WriteLine("h1:" + s.PublicHits.ToString() + ":" + s.BarHits.ToString())
ev.OnText -= f.Handle
ev.Raise("abc")
Console.WriteLine("h2:" + s.PublicHits.ToString() + ":" + s.BarHits.ToString())

ev.OnText += b.Handle
ev.Raise("xy")
Console.WriteLine("h3:" + s.PublicHits.ToString() + ":" + s.BarHits.ToString())
try {
    ev.Raise(nil)
    Console.WriteLine("nil:NO_THROW")
} catch (ex NullReferenceException) {
    Console.WriteLine("nil:NRE")
}
ev.OnText -= b.Handle
ev.Raise("xy")
Console.WriteLine("h4:" + s.PublicHits.ToString() + ":" + s.BarHits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "SealedDualView must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "SealedDualView must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"sf-eq:True", "sb-eq:False", "h1:3:0", "h2:3:0", "h3:3:2", "nil:NRE", "h4:3:2"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func TwoInterfacesSamePublicImpl_AndDistinctExplicitDual_PreserveEqualityAndDispatch() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_twoiface_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "TwoInterfaces.dll")
            let log = Compile(tempDir, "TwoInterfaces.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let shared_ = SharedDual()
let sf IFoo = shared_
let sb IBar = shared_
let dClass LegacyEventHandler = shared_.Handle
let dFoo LegacyEventHandler = sf.Handle
let dBar LegacyEventHandler = sb.Handle
Console.WriteLine("shared-cf:" + dClass.Equals(dFoo).ToString())
Console.WriteLine("shared-fb:" + dFoo.Equals(dBar).ToString())

let ev = LegacyEventInstance()
ev.OnText += sf.Handle
ev.Raise("abc")
Console.WriteLine("s1:" + shared_.Hits.ToString())
ev.OnText -= sb.Handle
ev.Raise("abc")
Console.WriteLine("s2:" + shared_.Hits.ToString())

ev.OnText += shared_.Handle
ev.Raise("hi")
Console.WriteLine("s3:" + shared_.Hits.ToString())
ev.OnText -= sb.Handle
ev.Raise("hi")
Console.WriteLine("s4:" + shared_.Hits.ToString())

let dual = ExplicitDual()
let ef IFoo = dual
let eb IBar = dual
let def_ LegacyEventHandler = ef.Handle
let deb LegacyEventHandler = eb.Handle
Console.WriteLine("dual-fb:" + def_.Equals(deb).ToString())
def_("abc")
deb("xy")
Console.WriteLine("dual-hits:" + dual.FooHits.ToString() + ":" + dual.BarHits.ToString())
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "TwoInterfaces must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "TwoInterfaces must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "shared-cf:True",
                    "shared-fb:True",
                    "s1:3",
                    "s2:3",
                    "s3:5",
                    "s4:5",
                    "dual-fb:False",
                    "dual-hits:3:2"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func CrossPackageSameOffsetGenericMethods_WithDifferentConstraints_DoNotCollide() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_crossgen_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let pkgAPath = Path.Combine(tempDir, "PkgA.gs")
            let pkgBPath = Path.Combine(tempDir, "PkgB.gs")
            // Deliberately keep identical byte offsets for `Build` in both files.
            File.WriteAllText(pkgAPath, `package PkgA
import System
import ObliviousNonGenericControl

public func Build[T class]() Func[T, string] {
    return LegacyApi.ObliviousEchoObj
}

public func RunA() string -> Build[string]()("hello")
`)
            File.WriteAllText(pkgBPath, `package PkgB
import System
import ObliviousNonGenericControl

public func Build[T struct]() Func[T, string] {
    return LegacyApi.ObliviousEchoObj
}

public func RunB() string -> Build[int32]()(42)
`)
            let exePath = Path.Combine(tempDir, "CrossPkgGen.dll")
            let log = Compile(tempDir, "Main.gs", `package Main
import System
import PkgA
import PkgB

Console.WriteLine(RunA())
Console.WriteLine(RunB())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath, pkgAPath, pkgBPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "CrossPkgGen must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "CrossPkgGen must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"obj:hello", "obj:42"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func SharedGenericMethodAdapter_AcrossDistinctGenericMethods_EqualsAndUnsubscribes() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_sharedgen_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "SharedGenAdapter.dll")
            let log = Compile(tempDir, "SharedGenAdapter.gs", `package P
import System
import ObliviousNonGenericControl

func MakeA[A, U](h LegacyHolder) Func[U, string] {
    return h.EchoObj
}

func MakeB[V](h LegacyHolder) Func[V, string] {
    return h.EchoObj
}

func Add[A, U](ev LegacyGenericEvent[U], h LegacyHolder) {
    ev.OnVal += h.EchoObj
}

func Remove[V](ev LegacyGenericEvent[V], h LegacyHolder) {
    ev.OnVal -= h.EchoObj
}

let h = LegacyHolder()
let d1 = MakeA[int32, string](h)
let d2 = MakeB[string](h)
Console.WriteLine("eq:" + d1.Equals(d2).ToString())
Console.WriteLine("call:" + d1("abc"))

let ev = LegacyGenericEvent[string]()
Add[int32, string](ev, h)
Console.WriteLine("r1:" + (ev.Raise("hi") ?? "<nil>"))
Remove[string](ev, h)
Console.WriteLine("r2:" + (ev.Raise("hi") ?? "<nil>"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "SharedGenAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "SharedGenAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "call:inst-obj:abc", "r1:inst-obj:hi", "r2:<nil>"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericCastReAdaptedMethodGroup_PreservesCanonicalEqualityAcrossSites() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_gencast_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericCastAdapter.dll")
            let log = Compile(tempDir, "GenericCastAdapter.gs", `package P
import System
import ObliviousNonGenericControl

func CastOne[A, U](h LegacyHolder) (U) -> object {
    let f (U) -> object = cast[Func[U, string]](h.EchoObj)
    return f
}

func CastTwo[V](h LegacyHolder) (V) -> object {
    let f (V) -> object = cast[Func[V, string]](h.EchoObj)
    return f
}

let h = LegacyHolder()
let c1 = CastOne[int32, string](h)
let c2 = CastTwo[string](h)
Console.WriteLine("eq:" + c1.Equals(c2).ToString())
Console.WriteLine("val:" + c1("ok").ToString())
try {
    let _ = c1("RETURN_NULL")
    Console.WriteLine("nil:NO_THROW")
} catch (ex NullReferenceException) {
    Console.WriteLine("nil:NRE")
}
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericCastAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericCastAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "val:inst-obj:ok", "nil:NRE"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InstanceByRefParameter_InnerDelegatePeelsByRefAndEnforcesNilCheck() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_instref_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "InstanceByRefAdapter.dll")
            let log = Compile(tempDir, "InstanceByRefAdapter.gs", `package P
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let h = LegacyHolder()
let d1 RefIntToString = h.ReadRef
let d2 RefIntToString = h.ReadRef
Console.WriteLine("eq:" + d1.Equals(d2).ToString())

var n = 5
Console.WriteLine(d1(ref n))
Console.WriteLine("n:" + n.ToString())

var neg = -20
try {
    let _ = d1(ref neg)
    Console.WriteLine("nil:NO_THROW")
} catch (ex NullReferenceException) {
    Console.WriteLine("nil:NRE")
}
`, exePath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "InstanceByRefAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "InstanceByRefAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "ref:15", "n:15", "nil:NRE"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExpressionTree_ClosedReceiverMethodGroupAdapter_ReportsUnsupportedNotGS9998() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_exprtree_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ExprTreeMethodGroup.dll")
            let log = Compile(tempDir, "ExprTreeMethodGroup.gs", `package P
import System
import System.Linq.Expressions
import ObliviousNonGenericControl

let expr Expression[Func[LegacyHolder, Func[string]]] = (h LegacyHolder) -> cast[Func[string]](h.GetOk)
Console.WriteLine(expr.ToString())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.False(File.Exists(exePath), "ExpressionTreeMethodGroup must not emit. Log:\n$log")
            Assert.Contains("error GS0473:", log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NonProtectedGenericClass_EventSubscriptionAcrossMethods_EqualsAndUnsubscribes() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_gencls_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericClassSub.dll")
            let log = Compile(tempDir, "GenericClassSub.gs", `package P
import System
import ObliviousNonGenericControl

class Subscription[T] {
    func Add(ev LegacyGenericEvent[T], h LegacyHolder) {
        ev.OnVal += h.EchoObj
    }

    func Remove(ev LegacyGenericEvent[T], h LegacyHolder) {
        ev.OnVal -= h.EchoObj
    }
}

let sub = Subscription[string]()
let ev = LegacyGenericEvent[string]()
let h = LegacyHolder()
sub.Add(ev, h)
Console.WriteLine("r1:" + (ev.Raise("hi") ?? "<nil>"))
sub.Remove(ev, h)
Console.WriteLine("r2:" + (ev.Raise("hi") ?? "<nil>"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericClassSub must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericClassSub must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"r1:inst-obj:hi", "r2:<nil>"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ErasedOuterLambda_RewritesInnerClosedFirstArgumentParameter() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_outerlam_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ErasedOuterLambda.dll")
            let log = Compile(tempDir, "ErasedOuterLambda.gs", `package P
import System
import ObliviousNonGenericControl

let a Action[string] = (msg object) -> {
    let get Func[string] = msg.LegacyNonNull
    Console.WriteLine(get())
}
a("hello")
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ErasedOuterLambda must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ErasedOuterLambda must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:hello"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func RecursiveAndExpandingGenericDelegates_DoNotStackOverflow() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_recdel_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "RecursiveDelegateAdapter.dll")
            let log = Compile(tempDir, "RecursiveDelegateAdapter.gs", `package P
import System
import ObliviousNonGenericControl

delegate Callback(other Callback) Callback;
delegate BoxCb[T](other BoxCb[[]T]) T;

func SelfCb(other Callback) Callback -> other
func IntBoxCb(other BoxCb[[]int32]) int32 -> 1

let f1 Func[Callback, string] = LegacyApi.ObliviousEchoObj
let f2 Func[BoxCb[int32], string] = LegacyApi.ObliviousEchoObj
let r1 = f1(SelfCb)
let r2 = f2(IntBoxCb)
Console.WriteLine("cb:" + r1.StartsWith("obj:").ToString())
Console.WriteLine("box:" + r2.StartsWith("obj:").ToString())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "RecursiveDelegateAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "RecursiveDelegateAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"cb:True", "box:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func DependentGenericMethodConstraints_ExpandTransitiveTypeParameters_VerifyAndDeduplicate() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_depgen_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "DependentGenConstraints.dll")
            let log = Compile(tempDir, "DependentGenConstraints.gs", `package P
import System
import ObliviousNonGenericControl

func MakeA[T class, A, U T](h LegacyHolder) Func[U, string] {
    return h.EchoObj
}

func MakeB[T class, U T](h LegacyHolder) Func[U, string] {
    return h.EchoObj
}

let h = LegacyHolder()
let d1 = MakeA[object, int32, string](h)
let d2 = MakeB[object, string](h)
Console.WriteLine("eq:" + d1.Equals(d2).ToString())
Console.WriteLine("val:" + d1("dep"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "DependentGenConstraints must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "DependentGenConstraints must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "val:inst-obj:dep"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func PrivateNestedClassReceiver_AndEnclosingGenericTypeArg_PlaceAdapterInLexicalOwner() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_privnested_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "PrivateNestedAdapter.dll")
            let log = Compile(tempDir, "PrivateNestedAdapter.gs", `package P
import System
import ObliviousNonGenericControl

public class Outer[T] {
    public class Inner {
        override func ToString() string -> "inner"
    }
}

public class Owner {
    private class Hidden {
        override func ToString() string -> "hidden"
    }

    public func Run() string {
        let ext Func[string] = Hidden().LegacyNonNull
        let inner Func[Outer[Hidden].Inner, string] = LegacyApi.ObliviousEchoObj
        return ext() + "|" + inner(Outer[Hidden].Inner())
    }
}

Console.WriteLine(Owner().Run())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "PrivateNestedAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "PrivateNestedAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:hidden|obj:inner"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericClrHolder_InstanceObliviousGetter_PreservesSymbolicDeclaringOwner() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_genholder_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericHolderAdapter.dll")
            let log = Compile(tempDir, "GenericHolderAdapter.gs", `package P
import System
import ObliviousNonGenericControl

func Make[T](h LegacyGenericHolder[T]) Func[string] {
    return h.Get
}

let fInt = Make[int32](LegacyGenericHolder[int32](42))
let fStr = Make[string](LegacyGenericHolder[string]("hi"))
Console.WriteLine(fInt())
Console.WriteLine(fStr())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericHolderAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericHolderAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"holder:42", "holder:hi"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericByRefMethodGroup_CrossHelperAddRemove_SharesSynthesizedRefDelegate() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_genref_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericByRefAddRemove.dll")
            let log = Compile(tempDir, "GenericByRefAddRemove.gs", `package P
import System
import ObliviousNonGenericControl

func Add[T](ev LegacyGenericRefEvent[T], h LegacyGenericHolder[T]) {
    ev.OnRef += h.Read
}

func Remove[U](ev LegacyGenericRefEvent[U], h LegacyGenericHolder[U]) {
    ev.OnRef -= h.Read
}

let ev = LegacyGenericRefEvent[int32]()
let h = LegacyGenericHolder[int32](0)
Add[int32](ev, h)
var n int32 = 7
Console.WriteLine("before:" + (ev.Raise(ref n) ?? "none"))
Remove[int32](ev, h)
Console.WriteLine("after:" + (ev.Raise(ref n) ?? "none"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericByRefAddRemove must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericByRefAddRemove must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"before:gref:7", "after:none"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ReorderedGenericParameters_CrossHelperEventRemoval_ProducesEqualCanonicalDelegates() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_reordered_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ReorderedGenericParams.dll")
            let log = Compile(tempDir, "ReorderedGenericParams.gs", `package P
import System
import ObliviousNonGenericControl

func MakeA[A, B](h LegacyHolder) Func[A, B, string] {
    return h.EchoTwoObj
}

func MakeB[X, Y](h LegacyHolder) Func[Y, X, string] {
    return h.EchoTwoObj
}

let ev = LegacyGenericPairEvent[string, int32]()
let h = LegacyHolder()
let d1 = MakeA[string, int32](h)
let d2 = MakeB[int32, string](h)
Console.WriteLine("eq:" + d1.Equals(d2).ToString())
ev.OnPair += d1
Console.WriteLine("before:" + (ev.Raise("hi", 7) ?? "none"))
ev.OnPair -= d2
Console.WriteLine("after:" + (ev.Raise("hi", 7) ?? "none"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ReorderedGenericParams must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ReorderedGenericParams must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "before:two:hi:7", "after:none"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NestedLambdaInsideGenericMethod_AdaptsObliviousMethodGroup_SharesCanonicalAdapter() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_nestedgen_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "NestedGenericAdapter.dll")
            let log = Compile(tempDir, "NestedGenericAdapter.gs", `package P
import System
import ObliviousNonGenericControl

func MakeOuter[T](h LegacyHolder) Func[Func[T, string]] {
    return () -> h.EchoObj
}

func MakeDirect[U](h LegacyHolder) Func[U, string] {
    return h.EchoObj
}

let h = LegacyHolder()
let d1 = MakeOuter[string](h)()
let d2 = MakeDirect[string](h)
Console.WriteLine("eq:" + d1.Equals(d2).ToString())
Console.WriteLine("val:" + d1("nest"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "NestedGenericAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "NestedGenericAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True", "val:inst-obj:nest"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func DelegateInterner_PrunesOlderDeadEntriesWhenNewestEntryMatches() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_prune_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "InternerPruning.dll")
            let log = Compile(tempDir, "InternerPruning.gs", `package P
import System
import System.Collections.Generic
import System.Reflection
import System.Runtime.CompilerServices
import ObliviousNonGenericControl

@MethodImpl(MethodImplOptions.NoInlining)
func PopulateTransient(h LegacyHolder) {
    let d1 Func[string] = h.M1
    let d2 Func[string] = h.M2
    let d3 Func[string] = h.M3
    let d4 Func[string] = h.M4
    let d5 Func[string] = h.M5
    let d6 Func[string] = h.M6
    let d7 Func[string] = h.M7
    let d8 Func[string] = h.M8
    let d9 Func[string] = h.M9
    let d10 Func[string] = h.M10
    let d11 Func[string] = h.M11
    let d12 Func[string] = h.M12
    GC.KeepAlive(d1)
    GC.KeepAlive(d2)
    GC.KeepAlive(d3)
    GC.KeepAlive(d4)
    GC.KeepAlive(d5)
    GC.KeepAlive(d6)
    GC.KeepAlive(d7)
    GC.KeepAlive(d8)
    GC.KeepAlive(d9)
    GC.KeepAlive(d10)
    GC.KeepAlive(d11)
    GC.KeepAlive(d12)
}

let h = LegacyHolder()
PopulateTransient(h)
let keepAlive Func[string] = h.GetOk
GC.Collect()
GC.WaitForPendingFinalizers()
GC.Collect()
let again Func[string] = h.GetOk
let same = keepAlive.Equals(again)
let interner = Assembly.GetExecutingAssembly().GetType("<GSharp_DelegateInterner>")!!
let tableField = interner.GetField("s_table", BindingFlags.NonPublic | BindingFlags.Static)!!
let table = cast[ConditionalWeakTable[object, List[WeakReference[Delegate]]]](tableField.GetValue(nil)!!)
let found = table.TryGetValue(h, out var list)
Console.WriteLine("same:" + same.ToString())
Console.WriteLine("found:" + found.ToString())
Console.WriteLine("count:" + list!!.Count.ToString())
Console.WriteLine("trimmed:" + (list!!.Capacity <= 8).ToString())
GC.KeepAlive(keepAlive)
GC.KeepAlive(again)
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "InternerPruning must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "InternerPruning must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"same:True", "found:True", "count:1", "trimmed:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func StaticGenericClrOwner_ObliviousMethodGroup_PreservesTypeArgumentAtRuntime() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_statgen_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "StaticGenericOwner.dll")
            let log = Compile(tempDir, "StaticGenericOwner.gs", `package P
import System
import ObliviousNonGenericControl

func Make[T]() Func[string] {
    return LegacyStaticBox[T].Get
}

func MakeInt() Func[string] {
    return LegacyStaticBox[int32].Get
}

Console.WriteLine("gen-int:" + Make[int32]()())
Console.WriteLine("gen-str:" + Make[string]()())
Console.WriteLine("con-int:" + MakeInt()())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "StaticGenericOwner must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "StaticGenericOwner must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"gen-int:Int32", "gen-str:String", "con-int:Int32"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InstanceGenericVsConcrete_AdaptedDelegates_EqualAndUnsubscribe() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_instgencon_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "InstanceGenVsConcrete.dll")
            let log = Compile(tempDir, "InstanceGenVsConcrete.gs", `package P
import System
import ObliviousNonGenericControl

func Make[T](h LegacyHolder) Func[T, string] {
    return h.EchoObj
}

let h = LegacyHolder()
let ev = LegacyGenericEvent[string]()
let dGen = Make[string](h)
let dCon Func[string, string] = h.EchoObj
Console.WriteLine("str-eq:" + dGen.Equals(dCon).ToString())
ev.OnVal += dGen
Console.WriteLine("before:" + (ev.Raise("hi") ?? "none"))
ev.OnVal -= dCon
Console.WriteLine("after:" + (ev.Raise("hi") ?? "none"))

let dGenInt = Make[int32](h)
let dConInt Func[int32, string] = h.EchoObj
Console.WriteLine("int-eq:" + dGenInt.Equals(dConInt).ToString())
Console.WriteLine("int-val:" + dGenInt(9))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "InstanceGenVsConcrete must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "InstanceGenVsConcrete must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"str-eq:True", "before:inst-obj:hi", "after:none", "int-eq:True", "int-val:inst-obj:9"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func StaticGenericVsConcrete_AdaptedDelegates_EqualAndUnsubscribe_AndDistinctContractsStaySeparate() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_statgencon_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "StaticGenVsConcrete.dll")
            let log = Compile(tempDir, "StaticGenVsConcrete.gs", `package P
import System
import ObliviousNonGenericControl

func MakeStatic[T]() Func[T, string] {
    return LegacyApi.ObliviousEchoObj
}

let ev = LegacyGenericEvent[string]()
let dGen = MakeStatic[string]()
let dCon Func[string, string] = LegacyApi.ObliviousEchoObj
Console.WriteLine("static-eq:" + dGen.Equals(dCon).ToString())
ev.OnVal += dGen
Console.WriteLine("before:" + (ev.Raise("hi") ?? "none"))
ev.OnVal -= dCon
Console.WriteLine("after:" + (ev.Raise("hi") ?? "none"))

let h = LegacyHolder()
let dStrict Func[string, string] = h.EchoObj
let dNullable Func[string, string?] = h.EchoObj
Console.WriteLine("diff-contract-eq:" + dStrict.Equals(dNullable).ToString())
var threw = false
try {
    let _ = dStrict("RETURN_NULL")
} catch (NullReferenceException) {
    threw = true
}
Console.WriteLine("strict-threw:" + threw.ToString())
let nullableRes = dNullable("RETURN_NULL")
Console.WriteLine("nullable-nil:" + (nullableRes == nil).ToString())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "StaticGenVsConcrete must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "StaticGenVsConcrete must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "static-eq:True",
                    "before:obj:hi",
                    "after:none",
                    "diff-contract-eq:False",
                    "strict-threw:True",
                    "nullable-nil:True"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func SynthesizedRefDelegateCache_SameNamedImportedGenericsFromDifferentAssemblies_DoNotCollide() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_refasm_").FullName
        try {
            let tpa = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let libAPath = Path.Combine(tempDir, "RefLibA.dll")
            let libBPath = Path.Combine(tempDir, "RefLibB.dll")
            let compA = CSharpCompilation.Create("RefLibA", []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable disable
namespace SharedNs
{
    public sealed class Carrier<T>
    {
        public T Val;
        public Carrier(T val) => Val = val;
    }
}
namespace LibA
{
    public sealed class ReaderA<T>
    {
        public string Read(ref SharedNs.Carrier<T> c) => c == null ? null : "A:" + c.Val;
    }
    public delegate string DelA<T>(ref SharedNs.Carrier<T> c);
}
`)}, tpa, CSharpCompilationOptions(
                OutputKind.DynamicallyLinkedLibrary
            ).WithNullableContextOptions(NullableContextOptions.Disable))
            Assert.True(compA.Emit(libAPath).Success)
            let compB = CSharpCompilation.Create("RefLibB", []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable disable
namespace SharedNs
{
    public sealed class Carrier<T>
    {
        public T Val;
        public Carrier(T val) => Val = val;
    }
}
namespace LibB
{
    public sealed class ReaderB<T>
    {
        public string Read(ref SharedNs.Carrier<T> c) => c == null ? null : "B:" + c.Val;
    }
    public delegate string DelB<T>(ref SharedNs.Carrier<T> c);
}
`)}, tpa, CSharpCompilationOptions(
                OutputKind.DynamicallyLinkedLibrary
            ).WithNullableContextOptions(NullableContextOptions.Disable))
            Assert.True(compB.Emit(libBPath).Success)
            let exePath = Path.Combine(tempDir, "CrossAsmRefDelegate.dll")
            let log = Compile(tempDir, "CrossAsmRefDelegate.gs", `package P
import System
import LibA
import LibB

func MakeA[T](r ReaderA[T]) DelA[T] {
    return r.Read
}

func MakeB[T](r ReaderB[T]) DelB[T] {
    return r.Read
}

let fa = MakeA[int32](ReaderA[int32]())
let fb = MakeB[string](ReaderB[string]())
Console.WriteLine("compiled:" + (fa != nil && fb != nil).ToString())
`, exePath, "/target:exe", "/reference:" + libAPath, "/reference:" + libBPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "CrossAsmRefDelegate must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libAPath, libBPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "CrossAsmRefDelegate must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"compiled:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ReAdaptedCastToObliviousDelegate_EnforcesInputPlatformNilCheck() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_readapt_nil_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ReAdaptedInputNilCheck.dll")
            let log = Compile(tempDir, "ReAdaptedInputNilCheck.gs", `package P
import System
import ObliviousNonGenericControl

let h = LegacyHolder()
let d LegacyEchoDelegate = cast[(string) -> string](h.EchoObj)
Console.WriteLine("ok:" + d("hi"))
var threw = false
try {
    let _ = d(nil)
} catch (NullReferenceException) {
    threw = true
}
Console.WriteLine("nil-threw:" + threw.ToString())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ReAdaptedInputNilCheck must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ReAdaptedInputNilCheck must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:inst-obj:hi", "nil-threw:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func RuntimeAffectingErasedConversions_DistinctBoxedReturnTypes_DoNotCollideInEitherOrder() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_boxorder_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "ErasedBoxedReturnOrder.dll")
            let log = Compile(tempDir, "ErasedBoxedReturnOrder.gs", `package P
import System
import ObliviousNonGenericControl

let h1 = LegacyHolder()
let a1 (string) -> object = cast[(string) -> int32](h1.ReadInt)
let b1 (string) -> object = cast[(string) -> int64](cast[(string) -> int32](h1.ReadInt))
Console.WriteLine("o1:" + a1("x").GetType().Name + ":" + b1("x").GetType().Name + ":" + a1.Equals(b1).ToString())

let h2 = LegacyHolder()
let b2 (string) -> object = cast[(string) -> int64](cast[(string) -> int32](h2.ReadInt))
let a2 (string) -> object = cast[(string) -> int32](h2.ReadInt)
Console.WriteLine("o2:" + b2("x").GetType().Name + ":" + a2("x").GetType().Name + ":" + b2.Equals(a2).ToString())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ErasedBoxedReturnOrder must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ErasedBoxedReturnOrder must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"o1:Int32:Int64:False", "o2:Int64:Int32:False"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func StaticGenericClrOwner_GenericVsConcrete_EqualAndUnsubscribe() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_statowner_eq_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "StaticGenericOwnerEq.dll")
            let log = Compile(tempDir, "StaticGenericOwnerEq.gs", `package P
import System
import ObliviousNonGenericControl

func Make[T]() Func[string] {
    return LegacyStaticBox[T].Get
}

let ev = LegacyFuncEvent()
let dGen = Make[int32]()
let dCon Func[string] = LegacyStaticBox[int32].Get
let dStr = Make[string]()
Console.WriteLine("int-eq:" + dGen.Equals(dCon).ToString())
Console.WriteLine("diff-eq:" + dGen.Equals(dStr).ToString())
ev.OnGet += dGen
Console.WriteLine("before:" + (ev.Raise() ?? "none"))
ev.OnGet -= dCon
Console.WriteLine("after:" + (ev.Raise() ?? "none"))
Console.WriteLine("str:" + dStr())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "StaticGenericOwnerEq must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "StaticGenericOwnerEq must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"int-eq:True", "diff-eq:False", "before:Int32", "after:none", "str:String"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericByRefMethodGroup_GenericSubscribeAndConcreteRemove_Unsubscribes() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_genref_con_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "GenericByRefConcreteRemove.dll")
            let log = Compile(tempDir, "GenericByRefConcreteRemove.gs", `package P
import System
import ObliviousNonGenericControl

func Add[T](ev LegacyGenericRefEvent[T], h LegacyGenericHolder[T]) {
    ev.OnRef += h.Read
}

func Remove[U](ev LegacyGenericRefEvent[U], h LegacyGenericHolder[U]) {
    ev.OnRef -= h.Read
}

let ev = LegacyGenericRefEvent[int32]()
let h = LegacyGenericHolder[int32](0)
Add[int32](ev, h)
var n int32 = 7
Console.WriteLine("b1:" + (ev.Raise(ref n) ?? "none"))
ev.OnRef -= h.Read
Console.WriteLine("a1:" + (ev.Raise(ref n) ?? "none"))
ev.OnRef += h.Read
Console.WriteLine("b2:" + (ev.Raise(ref n) ?? "none"))
Remove[int32](ev, h)
Console.WriteLine("a2:" + (ev.Raise(ref n) ?? "none"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "GenericByRefConcreteRemove must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "GenericByRefConcreteRemove must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"b1:gref:7", "a1:none", "b2:gref:7", "a2:none"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func VariantInterfaceDefaultMethod_PromotedMethodGroupAdapter_StripsVarianceAndVerifies() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_variface_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "VariantIfaceAdapter.dll")
            let log = Compile(tempDir, "VariantIfaceAdapter.gs", `package P
import System
import ObliviousNonGenericControl

interface Owner[out T class] {
    func Make() Func[T] {
        return LegacyStaticBox[T].GetValue
    }
}

class StringOwner : Owner[string] {}

let o Owner[string] = StringOwner()
let f = o.Make()
Console.WriteLine("val:" + f())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "VariantIfaceAdapter must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "VariantIfaceAdapter must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"val:variant-ok"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func StaticGenericAdapter_CollectibleTypeArgumentAlc_UnloadsWithoutSubsequentConversion() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_alcalive_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let tpa = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let tagPath = Path.Combine(tempDir, "CollectibleTag.dll")
            let tagComp = CSharpCompilation.Create(
                "CollectibleTag",
                []SyntaxTree{CSharpSyntaxTree.ParseText("namespace TagNs { public sealed class Tag {} }")},
                tpa,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            Assert.True(tagComp.Emit(tagPath).Success)
            let exePath = Path.Combine(tempDir, "CollectibleStaticUnload.dll")
            let escapedTagPath = tagPath.Replace("\\", "\\\\")
            let log = Compile(tempDir, "CollectibleStaticUnload.gs", `package P
import System
import System.IO
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.Loader
import ObliviousNonGenericControl

public class StaticFactory {
    shared {
        public func Make[T]() Func[string] {
            return LegacyStaticBox[T].Get
        }
    }
}

@MethodImpl(MethodImplOptions.NoInlining)
func RunInCollectibleAlc(tagDllPath string) (WeakRef WeakReference, Result string) {
    let alc = AssemblyLoadContext("TagAlc", isCollectible: true)
    let weak = WeakReference(alc, trackResurrection: true)
    let bytes = File.ReadAllBytes(tagDllPath)
    using let ms = MemoryStream(bytes)
    let asm = alc.LoadFromStream(ms)
    let tagType = asm.GetType("TagNs.Tag")!!
    let makeMethod = typeof(StaticFactory).GetMethod("Make")!!.MakeGenericMethod([]Type{tagType})
    let del = cast[Func[string]](makeMethod.Invoke(nil, nil)!!)
    let res = del()
    alc.Unload()
    return (weak, res)
}

let (weakAlc, res) = RunInCollectibleAlc("` + escapedTagPath + `")
for var i = 0; i < 20 && weakAlc.IsAlive; i++ {
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
}
Console.WriteLine("res:" + res)
Console.WriteLine("unloaded:" + (!weakAlc.IsAlive).ToString())
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "CollectibleStaticUnload must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "CollectibleStaticUnload must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"res:Tag", "unloaded:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InheritedStaticGenericMethod_BaseAndDerivedViews_EqualAndUnsubscribe() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_statinh_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "InheritedStaticOwner.dll")
            let log = Compile(tempDir, "InheritedStaticOwner.gs", `package P
import System
import ObliviousNonGenericControl

func MakeBase[T]() Func[string] {
    return LegacyStaticBase[T].GetBase
}

func MakeDerived[T]() Func[string] {
    return LegacyStaticDerived[T].GetBase
}

let ev = LegacyFuncEvent()
let dBase = MakeBase[int32]()
let dDerived = MakeDerived[int32]()
let dConcrete Func[string] = LegacyStaticBase[int32].GetBase
Console.WriteLine("bd-eq:" + dBase.Equals(dDerived).ToString())
Console.WriteLine("dc-eq:" + dDerived.Equals(dConcrete).ToString())
ev.OnGet += dDerived
Console.WriteLine("before:" + (ev.Raise() ?? "none"))
ev.OnGet -= dBase
Console.WriteLine("after:" + (ev.Raise() ?? "none"))
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "InheritedStaticOwner must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "InheritedStaticOwner must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"bd-eq:True", "dc-eq:True", "before:base:Int32", "after:none"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ChannelProjectionErasedConversions_ChannelVsReaderWriter_DoNotCollideInEitherOrder() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_chanproj_").FullName
        try {
            let channelsPath = typeof(System.Threading.Channels.Channel).Assembly.Location
            let chanLibPath = Path.Combine(tempDir, "ChanInternLib.dll")
            let tpa = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .Append(cast[MetadataReference](MetadataReference.CreateFromFile(channelsPath)))
                .ToArray()
            let chanComp = CSharpCompilation.Create(
                "ChanInternLib",
                []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable disable
using System.Threading.Channels;
namespace ChanInternTest;
public sealed class ChanHolder
{
    public Channel<int> MakeChannel(object x) => Channel.CreateUnbounded<int>();
}`)},
                tpa,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            let emitRes = chanComp.Emit(chanLibPath)
            Assert.True(emitRes.Success, string.Join("\n", emitRes.Diagnostics))
            let exePath = Path.Combine(tempDir, "ChanProjectionIntern.dll")
            let log = Compile(tempDir, "ChanProjectionIntern.gs", `package P
import System
import System.Threading.Channels
import ChanInternTest

let h1 = ChanHolder()
let ch1 (string) -> object = cast[(string) -> Channel[int32]](h1.MakeChannel)
let rd1 (string) -> object = cast[(string) -> ChannelReader[int32]](cast[(string) -> Channel[int32]](h1.MakeChannel))
let wr1 (string) -> object = cast[(string) -> ChannelWriter[int32]](cast[(string) -> Channel[int32]](h1.MakeChannel))
Console.WriteLine(
    "o1:" +
        (ch1("a") is Channel[int32]).ToString() +
        ":" +
        (rd1("a") is ChannelReader[int32]).ToString() +
        ":" +
        (wr1("a") is ChannelWriter[int32]).ToString() +
        ":" +
        ch1.Equals(rd1).ToString() +
        ":" +
        ch1.Equals(wr1).ToString() +
        ":" +
        rd1.Equals(wr1).ToString()
)

let h2 = ChanHolder()
let rd2 (string) -> object = cast[(string) -> ChannelReader[int32]](cast[(string) -> Channel[int32]](h2.MakeChannel))
let wr2 (string) -> object = cast[(string) -> ChannelWriter[int32]](cast[(string) -> Channel[int32]](h2.MakeChannel))
let ch2 (string) -> object = cast[(string) -> Channel[int32]](h2.MakeChannel)
Console.WriteLine(
    "o2:" +
        (ch2("a") is Channel[int32]).ToString() +
        ":" +
        (rd2("a") is ChannelReader[int32]).ToString() +
        ":" +
        (wr2("a") is ChannelWriter[int32]).ToString() +
        ":" +
        ch2.Equals(rd2).ToString() +
        ":" +
        ch2.Equals(wr2).ToString() +
        ":" +
        rd2.Equals(wr2).ToString()
)
`, exePath, "/target:exe", "/reference:" + channelsPath, "/reference:" + chanLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "ChanProjectionIntern must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{channelsPath, chanLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "ChanProjectionIntern must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"o1:True:True:True:False:False:False", "o2:True:True:True:False:False:False"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func LinqSelect_PathGetDirectoryName_InfersNullableResultAndOfTypeFiltersNulls() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_getdir_").FullName
        try {
            let exePath = Path.Combine(tempDir, "SelectGetDir.dll")
            let log = Compile(tempDir, "SelectGetDir.gs", `package P
import System
import System.Collections.Generic
import System.IO
import System.Linq

let paths = Dictionary[string, int32]()
paths["/"] = 1
paths["/alpha/beta.gs"] = 2
let dirs IEnumerable[string] = paths.Keys
    .Select(Path.GetDirectoryName)
    .OfType[string]()
let list = dirs.ToList()
Console.WriteLine("count:" + list.Count.ToString())
for d in list {
    Console.WriteLine("dir:" + d.Replace('\\', '/'))
}
`, exePath, "/target:exe")
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "SelectGetDir must compile. Log:\n$log")
            IlVerifier.Verify(exePath)
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "SelectGetDir must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"count:1", "dir:/alpha"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func LinqSelect_PathGetFileNameWithoutExtension_NarrowsNonNullInputViaNotNullIfNotNull() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_fname_").FullName
        try {
            let exePath = Path.Combine(tempDir, "SelectFileName.dll")
            let log = Compile(tempDir, "SelectFileName.gs", `package P
import System
import System.Collections.Generic
import System.IO
import System.Linq

let files = []string{"/a/Core.gs", "/b/Binder.gs"}
let names IEnumerable[string] = files.Select(Path.GetFileNameWithoutExtension)
for n in names {
    Console.WriteLine("name:" + n)
}
`, exePath, "/target:exe")
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "SelectFileName must compile. Log:\n$log")
            IlVerifier.Verify(exePath)
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "SelectFileName must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"name:Core", "name:Binder"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func LinqSelect_PathGetFileNameWithoutExtension_NullableInputStaysNullableAndRejectsNonNullSink() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_fnamenull_").FullName
        try {
            let badPath = Path.Combine(tempDir, "BadNullableSelect.dll")
            let badLog = Compile(tempDir, "BadNullableSelect.gs", `package P
import System.Collections.Generic
import System.IO
import System.Linq

let files = []string?{"/a/Core.gs", nil}
let bad IEnumerable[string] = files.Select(Path.GetFileNameWithoutExtension)
`, badPath, "/target:exe")
            Assert.Contains("error GS0155:", badLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badPath),
                "Nullable input Select(Path.GetFileNameWithoutExtension) must not assign to IEnumerable[string]."
            )

            let goodPath = Path.Combine(tempDir, "GoodNullableSelect.dll")
            let goodLog = Compile(tempDir, "GoodNullableSelect.gs", `package P
import System
import System.Collections.Generic
import System.IO
import System.Linq

let files = []string?{"/a/Core.gs", nil}
let names IEnumerable[string?] = files.Select(Path.GetFileNameWithoutExtension)
for n in names {
    Console.WriteLine(n ?? "<nil>")
}
`, goodPath, "/target:exe")
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "GoodNullableSelect must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath)
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodNullableSelect must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"Core", "<nil>"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func DirectMethodGroup_NotNullIfNotNull_AcceptsNonNullAndRejectsNullableAndObliviousInput() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_ninn_dir_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "DirectNinnGood.dll")
            let goodLog = Compile(tempDir, "DirectNinnGood.gs", `package P
import System
import System.IO

let fn Func[string, string] = Path.GetFileNameWithoutExtension
let widen Func[string, string?] = Path.GetFileNameWithoutExtension
Console.WriteLine(fn("/tmp/demo.gs"))
Console.WriteLine(widen("/tmp/other.gs") ?? "<nil>")
`, goodPath, "/target:exe")
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "DirectNinnGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath)
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "DirectNinnGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"demo", "other"}, SplitLines(output))

            let badNullablePath = Path.Combine(tempDir, "DirectNinnBadNull.dll")
            let badNullableLog = Compile(tempDir, "DirectNinnBadNull.gs", `package P
import System
import System.IO

let bad Func[string?, string] = Path.GetFileNameWithoutExtension
`, badNullablePath, "/target:exe")
            Assert.Contains("error GS0218:", badNullableLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badNullablePath),
                "Func[string?, string] = Path.GetFileNameWithoutExtension must be rejected."
            )

            // An oblivious (string!) element in List[string!] may be null at runtime and
            // Path.GetFileNameWithoutExtension accepts string? without throwing, so narrowing
            // TResult to non-null string would leak null into IEnumerable[string].
            let badOblivPath = Path.Combine(tempDir, "DirectNinnBadObliv.dll")
            let badOblivLog = Compile(tempDir, "DirectNinnBadObliv.gs", `package P
import System.Collections.Generic
import System.IO
import System.Linq
import ObliviousNonGenericControl

let badObliv IEnumerable[string] = LegacyApi.GetLegacyList().Select(Path.GetFileNameWithoutExtension)
`, badOblivPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.Contains("error GS0155:", badOblivLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badOblivPath),
                "Oblivious-input Select(Path.GetFileNameWithoutExtension) must not narrow to IEnumerable[string]."
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ReducedExtensionMethodGroup_NotNullIfNotNull_NarrowsNonNullReceiverAndRejectsNullableReceiver() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_extninn_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "ExtNinnGood.dll")
            let goodLog = Compile(tempDir, "ExtNinnGood.gs", `package P
import System
import NonGenericNullabilityControl

let ok Func[string] = "hi".ConditionalEcho
let maybe string? = nil
let okNull Func[string?] = maybe.ConditionalEcho
Console.WriteLine(ok())
Console.WriteLine(okNull() ?? "<nil>")
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "ExtNinnGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "ExtNinnGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"echo:hi", "<nil>"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "ExtNinnBad.dll")
            let badLog = Compile(tempDir, "ExtNinnBad.gs", `package P
import System
import NonGenericNullabilityControl

let maybe string? = nil
let bad Func[string] = maybe.ConditionalEcho
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0218:", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "Nullable receiver must not satisfy [NotNullIfNotNull] non-null return.")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func LinqSelect_InstanceClrMethodGroupReturningNullable_InfersNullableSequenceAndUserGenericMapMatches() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_instsel_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "InstSelectGood.dll")
            let goodLog = Compile(tempDir, "InstSelectGood.gs", `package P
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

func UserMap[T, R](xs IEnumerable[T], f (T) -> R) IEnumerable[R] {
    let outList = List[R]()
    for x in xs {
        outList.Add(f(x))
    }
    return outList
}

let h = PlainHolder()
let input = []string{"a", "skip", "b"}
let clrSeq IEnumerable[string] = input.Select(h.MaybeTransform).OfType[string]()
let userSeq IEnumerable[string] = UserMap(input, h.MaybeTransform).OfType[string]()
Console.WriteLine("clr:" + string.Join(",", clrSeq))
Console.WriteLine("usr:" + string.Join(",", userSeq))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "InstSelectGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "InstSelectGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"clr:ok:a,ok:b", "usr:ok:a,ok:b"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "InstSelectBad.dll")
            let badLog = Compile(tempDir, "InstSelectBad.gs", `package P
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

let h = PlainHolder()
let input = []string{"a", "skip"}
let bad IEnumerable[string] = input.Select(h.MaybeTransform)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0155:", badLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badPath),
                "Instance nullable method group in Select must infer IEnumerable[string?], rejecting IEnumerable[string]."
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func FunctionPointerArrayAdapter_CdeclVsStdcall_DoNotCollideInCanonicalKey() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_fnptrkey_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let exePath = Path.Combine(tempDir, "FnPtrArrayKey.dll")
            let log = Compile(tempDir, "FnPtrArrayKey.gs", `package P
import System
import ObliviousNonGenericControl

unsafe func Run() {
    let h = LegacyHolder()
    let cdeclFn Func[[]unmanaged[Cdecl] (int32) -> int32, string] = h.EchoObj
    let stdcallFn Func[[]unmanaged[Stdcall] (int32) -> int32, string] = h.EchoObj
    let cdeclArr = []unmanaged[Cdecl] (int32) -> int32{}
    let stdcallArr = []unmanaged[Stdcall] (int32) -> int32{}
    Console.WriteLine("cdecl:" + cdeclFn(cdeclArr).StartsWith("inst-obj:").ToString())
    Console.WriteLine("stdcall:" + stdcallFn(stdcallArr).StartsWith("inst-obj:").ToString())
}

Run()
`, exePath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "FnPtrArrayKey must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "FnPtrArrayKey must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"cdecl:True", "stdcall:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExpandedParamsDelegateArray_PreservesInnerNullableParamAnnotation_AndDoesNotOverNarrowNotNullIfNotNull() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_exp_params_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let badPath = Path.Combine(tempDir, "ExpandedParamsBad.dll")
            let badLog = Compile(tempDir, "ExpandedParamsBad.gs", `package P
import System.IO
import NonGenericNullabilityControl

let bad string = Api.RunParams("a", Path.GetFileNameWithoutExtension)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0155:", badLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badPath),
                "Expanded params Func<string?, R>[] must keep R as string?, rejecting assignment to string."
            )

            let goodPath = Path.Combine(tempDir, "ExpandedParamsGood.dll")
            let goodLog = Compile(tempDir, "ExpandedParamsGood.gs", `package P
import System
import System.IO
import NonGenericNullabilityControl

let ok string? = Api.RunParams("a", Path.GetFileNameWithoutExtension)
Console.WriteLine(ok ?? "<nil>")
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "ExpandedParamsGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "ExpandedParamsGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"<nil>"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func NotNullIfNotNull_NullableValueTypeReturn_DoesNotNarrowToNonNullableValueType() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_ninn_val_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let badPath = Path.Combine(tempDir, "NinnValBad.dll")
            let badLog = Compile(tempDir, "NinnValBad.gs", `package P
import System
import NonGenericNullabilityControl

let bad Func[string, int32] = Api.MaybeLength
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0218:", badLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badPath),
                "[NotNullIfNotNull] must not unwrap Nullable<int> to int32 in method-group conversion."
            )

            let goodPath = Path.Combine(tempDir, "NinnValGood.dll")
            let goodLog = Compile(tempDir, "NinnValGood.gs", `package P
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

let ok Func[string, int32?] = Api.MaybeLength
let okObj Func[string, object?] = Api.MaybeLength
let seq IEnumerable[int32?] = []string{"abc"}.Select(Api.MaybeLength)
Console.WriteLine((ok("abc") ?? -1).ToString())
Console.WriteLine((okObj("abcd") ?? -1).ToString())
Console.WriteLine((seq.First() ?? -1).ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "NinnValGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "NinnValGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"3", "4", "3"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func OverloadedClrMethodGroup_InferenceUsesSymbolicNullability_MatchesFinalBinding() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_ovl_infer_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let exePath = Path.Combine(tempDir, "OvlNullInfer.dll")
            let log = Compile(tempDir, "OvlNullInfer.gs", `package P
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

func UserMap[T, R](xs IEnumerable[T], f (T) -> R) IEnumerable[R] {
    let outList = List[R]()
    for x in xs {
        outList.Add(f(x))
    }
    return outList
}

let nullableXs = []string?{"a", nil}
let strictXs = []string{"a"}
let pickClr IEnumerable[string?] = nullableXs.Select(Api.PickByNullability)
let pickUsr IEnumerable[string?] = UserMap(nullableXs, Api.PickByNullability)
let ovlClr IEnumerable[string] = nullableXs.Select(Api.Overloaded)
let ovlUsr IEnumerable[string] = UserMap(nullableXs, Api.Overloaded)
let strictClr IEnumerable[string] = strictXs.Select(Api.PickByNullability)
Console.WriteLine("pickClr:" + string.Join(",", pickClr.Select((s string?) -> s ?? "<nil>")))
Console.WriteLine("pickUsr:" + string.Join(",", pickUsr.Select((s string?) -> s ?? "<nil>")))
Console.WriteLine("ovlClr:" + string.Join(",", ovlClr))
Console.WriteLine("ovlUsr:" + string.Join(",", ovlUsr))
Console.WriteLine("strictClr:" + string.Join(",", strictClr))
`, exePath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(exePath), "OvlNullInfer must compile. Log:\n$log")
            IlVerifier.Verify(exePath, []string{libPath})
            let (exitCode, output) = RunDotnet(exePath)
            Assert.True(exitCode == 0, "OvlNullInfer must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{
                    "pickClr:obj:a,<nil>",
                    "pickUsr:obj:a,<nil>",
                    "ovlClr:obj:a,obj:nil",
                    "ovlUsr:obj:a,obj:nil",
                    "strictClr:strict:a"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericHelper_InScopeTypeParameterNullableDelegateParam_RejectsNonNullClrParameterWithGS0218() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_genparam_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let badListPath = Path.Combine(tempDir, "BadGenericListParam.dll")
            let badListLog = Compile(tempDir, "BadGenericListParam.gs", `package P
import System
import System.Collections.Generic
import NonGenericNullabilityControl

func BadList[T](box Box[T]) {
    let bad Action[List[T]?] = box.TakeList
}
`, badListPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0218:", badListLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badListPath),
                "Action[List[T]?] = box.TakeList inside generic helper must fail with GS0218."
            )

            let badObjPath = Path.Combine(tempDir, "BadGenericObjParam.dll")
            let badObjLog = Compile(tempDir, "BadGenericObjParam.gs", `package P
import System
import NonGenericNullabilityControl

func BadObj[T class]() {
    let bad Action[T?] = Api.TakeNonNullObj
}
`, badObjPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0218:", badObjLog, StringComparison.Ordinal)
            Assert.False(
                File.Exists(badObjPath),
                "Action[T?] = Api.TakeNonNullObj inside generic helper must fail with GS0218."
            )

            let goodPath = Path.Combine(tempDir, "GoodGenericParams.dll")
            let goodLog = Compile(tempDir, "GoodGenericParams.gs", `package P
import System
import System.Collections.Generic
import NonGenericNullabilityControl

func Good[T class](box Box[T], item T) {
    let ok1 Action[List[T]] = box.TakeList
    let ok2 Action[T] = Api.TakeNonNullObj
    ok1(List[T]{item})
    ok2(item)
}

Good(Box[string]("x"), "ok")
Console.WriteLine("good-ok")
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "GoodGenericParams must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodGenericParams must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"good-ok"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func UserGenericInference_ByRefInstanceClrMethodGroup_PreservesRefKindsAndInfersReturn() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_refinfer_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "RefInferGood.dll")
            let goodLog = Compile(tempDir, "RefInferGood.gs", `package P
import System
import NonGenericNullabilityControl

func RunRef[R](ref seed int32, f (ref int32) -> R) R -> f(&seed)

let h = PlainHolder()
var n = 5
let r1 string? = RunRef(&n, h.ReadRefMaybe)
var z = -1
let r2 string? = RunRef(&z, h.ReadRefMaybe)
Console.WriteLine((r1 ?? "<nil>") + ":" + n.ToString())
Console.WriteLine((r2 ?? "<nil>") + ":" + z.ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "RefInferGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "RefInferGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ref:15:15", "<nil>:9"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "RefInferBad.dll")
            let badLog = Compile(tempDir, "RefInferBad.gs", `package P
import NonGenericNullabilityControl

func RunRef[R](ref seed int32, f (ref int32) -> R) R -> f(&seed)

let h = PlainHolder()
var n = 5
let bad string = RunRef(&n, h.ReadRefMaybe)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS0155:", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "RefInferBad must keep inferred R as string?, rejecting string.")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func CrossAssembly_SeparateLibraryAndConsumer_UnsubscribeStaticInstanceInterfaceAndByRefHandlers() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_xasm_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let gsLibPath = Path.Combine(tempDir, "SubLib.dll")
            let gsLibLog = Compile(tempDir, "GSharpSubscriberLib.gs", `package SubLib
import NonGenericNullabilityControl
import ObliviousNonGenericControl

public class SubscriberLib {
    shared {
        public func SubscribeAll(
            instEv LegacyEventInstance,
            handler InterfaceHandler,
            refEv LegacyGenericRefEvent[int32],
            refHolder LegacyGenericHolder[int32]
        ) {
            LegacyEventSource.OnText += Api.HandleNonNull
            instEv.OnText += handler.Handle
            refEv.OnRef += refHolder.Read
        }
    }
}
`, gsLibPath, "/target:library", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", gsLibLog, StringComparison.Ordinal)
            Assert.True(File.Exists(gsLibPath), "GSharpSubscriberLib must compile. Log:\n$gsLibLog")
            IlVerifier.Verify(gsLibPath, []string{libPath, obliviousLibPath})

            let appPath = Path.Combine(tempDir, "GSharpConsumerApp.dll")
            let appLog = Compile(tempDir, "GSharpConsumerApp.gs", `package ConsumerApp
import System
import NonGenericNullabilityControl
import ObliviousNonGenericControl
import SubLib

let instEv = LegacyEventInstance()
let handler = InterfaceHandler()
let refEv = LegacyGenericRefEvent[int32]()
let refHolder = LegacyGenericHolder[int32](7)

SubscriberLib.SubscribeAll(instEv, handler, refEv, refHolder)

Api.StaticEventHits = 0
LegacyEventSource.Raise("abc")
instEv.Raise("abcd")
var rv = 7
let beforeRef = refEv.Raise(&rv) ?? "none"
Console.WriteLine("before:" + Api.StaticEventHits.ToString() + ":" + handler.Hits.ToString() + ":" + beforeRef)

LegacyEventSource.OnText -= Api.HandleNonNull
let iface IHandler = handler
instEv.OnText -= iface.Handle
refEv.OnRef -= refHolder.Read

LegacyEventSource.Raise("abc")
instEv.Raise("abcd")
let afterRef = refEv.Raise(&rv) ?? "none"
Console.WriteLine("after:" + Api.StaticEventHits.ToString() + ":" + handler.Hits.ToString() + ":" + afterRef)
`, appPath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath, "/reference:" + gsLibPath)
            Assert.DoesNotContain("error GS", appLog, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "GSharpConsumerApp must compile. Log:\n$appLog")
            IlVerifier.Verify(appPath, []string{libPath, obliviousLibPath, gsLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "GSharpConsumerApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"before:3:4:gref:7", "after:3:4:none"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func TwoAssemblyLoadContexts_OrdinaryNonGenericStaticAdapter_DoNotMergeAcrossContexts() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-two-alc-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let prodSrc = `#nullable disable
namespace AlcStaticProducer
{
    public static class CounterApi
    {
        public static string Tag = "unset";
        public static string GetTag() => Tag;
    }
}
`
            let prodComp = CSharpCompilation.Create(
                "AlcStaticProducer",
                []SyntaxTree{CSharpSyntaxTree.ParseText(prodSrc)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let prodPath = Path.Combine(tempDir, "AlcStaticProducer.dll")
            let emitRes = prodComp.Emit(prodPath)
            Assert.True(emitRes.Success)

            let factoryPath = Path.Combine(tempDir, "AlcFactoryLib.dll")
            let factoryLog = Compile(tempDir, "AlcFactoryLib.gs", `package AlcFactory
import System
import AlcStaticProducer

public class Factory {
    shared {
        public func SetTag(v string) {
            CounterApi.Tag = v
        }

        public func MakeGetter() Func[string] -> CounterApi.GetTag
    }
}
`, factoryPath, "/target:library", "/reference:" + prodPath)
            Assert.DoesNotContain("error GS", factoryLog, StringComparison.Ordinal)
            Assert.True(File.Exists(factoryPath), "AlcFactoryLib must compile. Log:\n$factoryLog")
            IlVerifier.Verify(factoryPath, []string{prodPath})

            let appPath = Path.Combine(tempDir, "TwoAlcApp.dll")
            let escapedProd = prodPath.Replace("\\", "\\\\")
            let escapedFactory = factoryPath.Replace("\\", "\\\\")
            let appLog = Compile(tempDir, "TwoAlcApp.gs", `package TwoAlcApp
import System
import System.Runtime.Loader

class IsolatedContext : AssemblyLoadContext {
    private let _prodPath string

    public init(name string, prodPath string) : base(name, true) {
        this._prodPath = prodPath
    }

    protected override func Load(assemblyName System.Reflection.AssemblyName) System.Reflection.Assembly? {
        if assemblyName.Name == "AlcStaticProducer" {
            return this.LoadFromAssemblyPath(this._prodPath)
        }
        return nil
    }
}

let alc1 = IsolatedContext("ctx1", "` + escapedProd + `")
let alc2 = IsolatedContext("ctx2", "` + escapedProd + `")
let fAsm1 = alc1.LoadFromAssemblyPath("` + escapedFactory + `")
let fAsm2 = alc2.LoadFromAssemblyPath("` + escapedFactory + `")
let t1 = fAsm1.GetType("AlcFactory.Factory")!!
let t2 = fAsm2.GetType("AlcFactory.Factory")!!
t1.GetMethod("SetTag")!!.Invoke(nil, []object?{"ctx-one"})
t2.GetMethod("SetTag")!!.Invoke(nil, []object?{"ctx-two"})
let g1 = cast[Func[string]](t1.GetMethod("MakeGetter")!!.Invoke(nil, nil)!!)
let g2 = cast[Func[string]](t2.GetMethod("MakeGetter")!!.Invoke(nil, nil)!!)
let g1Again = cast[Func[string]](t1.GetMethod("MakeGetter")!!.Invoke(nil, nil)!!)
Console.WriteLine("v1:" + g1() + "|v2:" + g2() + "|diff:" + (!object.Equals(g1, g2)).ToString() + "|same1:" + object.Equals(g1, g1Again).ToString())
`, appPath, "/target:exe")
            Assert.DoesNotContain("error GS", appLog, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "TwoAlcApp must compile. Log:\n$appLog")
            IlVerifier.Verify(appPath)
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "TwoAlcApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"v1:ctx-one|v2:ctx-two|diff:True|same1:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func MulticastActionExtensionReceiver_DistinctInvocationLists_DoNotMergeAdapters() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-multicast-ext-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let appPath = Path.Combine(tempDir, "MulticastExtApp.dll")
            let log = Compile(tempDir, "MulticastExtApp.gs", `package MulticastExtApp
import System
import System.Collections.Generic
import ObliviousNonGenericControl

let events = List[string]()
let a Action = () -> { events.Add("A") }
let b Action = () -> { events.Add("B") }
let common Action = () -> { events.Add("C") }
let aPlus Action = cast[Action](Delegate.Combine(a, common)!!)
let bPlus Action = cast[Action](Delegate.Combine(b, common)!!)

let f1 Func[string] = aPlus.RunAction
let f2 Func[string] = bPlus.RunAction
let f1Again Func[string] = aPlus.RunAction
let r1 = f1()
let r2 = f2()
Console.WriteLine(r1 + ":" + r2 + "|" + string.Join(",", events) + "|diff:" + (!object.Equals(f1, f2)).ToString() + "|same1:" + object.Equals(f1, f1Again).ToString())
`, appPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "MulticastExtApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "MulticastExtApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:ok|A,C,B,C|diff:True|same1:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func MixedPlatformNilCheckAssemblies_BothLoadOrders_PreservePerAssemblyCheckContract() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-mixed-nilcheck-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)

            let offLibPath = Path.Combine(tempDir, "OffCheckPkg.dll")
            let offLog = Compile(tempDir, "OffCheckPkg.gs", `package OffCheckPkg
import System
import ObliviousNonGenericControl

public class OffFactory {
    shared {
        public func Make() Func[string, string] -> LegacyApi.ObliviousNull
    }
}
`, offLibPath, "/target:library", "/platform-nil-checks:off", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", offLog, StringComparison.Ordinal)
            Assert.True(File.Exists(offLibPath), "OffCheckPkg must compile. Log:\n$offLog")
            IlVerifier.Verify(offLibPath, []string{obliviousLibPath})

            let onLibPath = Path.Combine(tempDir, "OnCheckPkg.dll")
            let onLog = Compile(tempDir, "OnCheckPkg.gs", `package OnCheckPkg
import System
import ObliviousNonGenericControl

public class OnFactory {
    shared {
        public func Make() Func[string, string] -> LegacyApi.ObliviousNull
    }
}
`, onLibPath, "/target:library", "/platform-nil-checks:on", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", onLog, StringComparison.Ordinal)
            Assert.True(File.Exists(onLibPath), "OnCheckLib must compile. Log:\n$onLog")
            IlVerifier.Verify(onLibPath, []string{obliviousLibPath})

            let offFirstPath = Path.Combine(tempDir, "OffFirstApp.dll")
            let offFirstLog = Compile(tempDir, "OffFirstApp.gs", `package OffFirstApp
import System
import OffCheckPkg
import OnCheckPkg

let offFn = OffFactory.Make()
let onFn = OnFactory.Make()
let offVal string? = offFn("x")
var onThrew = false
try {
    let _ = onFn("x")
} catch (ex NullReferenceException) {
    onThrew = true
}
Console.WriteLine("off:" + (offVal == nil).ToString() + "|onThrew:" + onThrew.ToString() + "|diff:" + (!object.Equals(offFn, onFn)).ToString())
`, offFirstPath, "/target:exe", "/reference:" + obliviousLibPath, "/reference:" + offLibPath, "/reference:" + onLibPath)
            Assert.DoesNotContain("error GS", offFirstLog, StringComparison.Ordinal)
            Assert.True(File.Exists(offFirstPath), "OffFirstApp must compile. Log:\n$offFirstLog")
            IlVerifier.Verify(offFirstPath, []string{obliviousLibPath, offLibPath, onLibPath})
            let (exit1, out1) = RunDotnet(offFirstPath)
            Assert.True(exit1 == 0, "OffFirstApp must run cleanly. Exit $exit1:\n$out1")
            Assert.Equal([]string{"off:True|onThrew:True|diff:True"}, SplitLines(out1))

            let onFirstPath = Path.Combine(tempDir, "OnFirstApp.dll")
            let onFirstLog = Compile(tempDir, "OnFirstApp.gs", `package OnFirstApp
import System
import OffCheckPkg
import OnCheckPkg

let onFn = OnFactory.Make()
let offFn = OffFactory.Make()
var onThrew = false
try {
    let _ = onFn("x")
} catch (ex NullReferenceException) {
    onThrew = true
}
let offVal string? = offFn("x")
Console.WriteLine("off:" + (offVal == nil).ToString() + "|onThrew:" + onThrew.ToString() + "|diff:" + (!object.Equals(offFn, onFn)).ToString())
`, onFirstPath, "/target:exe", "/reference:" + obliviousLibPath, "/reference:" + offLibPath, "/reference:" + onLibPath)
            Assert.DoesNotContain("error GS", onFirstLog, StringComparison.Ordinal)
            Assert.True(File.Exists(onFirstPath), "OnFirstApp must compile. Log:\n$onFirstLog")
            IlVerifier.Verify(onFirstPath, []string{obliviousLibPath, offLibPath, onLibPath})
            let (exit2, out2) = RunDotnet(onFirstPath)
            Assert.True(exit2 == 0, "OnFirstApp must run cleanly. Exit $exit2:\n$out2")
            Assert.Equal([]string{"off:True|onThrew:True|diff:True"}, SplitLines(out2))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func UserGenericInference_ByRefBetterMemberRanking_SelectsMoreSpecificOverload() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-byref-rank-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "ByRefRankGood.dll")
            let goodLog = Compile(tempDir, "ByRefRankGood.gs", `package ByRefRankGood
import System
import NonGenericNullabilityControl

func RunRef2[R](ref seed int32, text string, f (ref int32, string) -> R) R -> f(&seed, text)

let h = PlainHolder()
var n = 5
let r1 string? = RunRef2(&n, "hi", h.PickByRef)
let r2 string? = RunRef2(&n, "skip", h.PickByRef)
Console.WriteLine((r1 ?? "<nil>") + "|" + (r2 ?? "<nil>") + "|" + n.ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "ByRefRankGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "ByRefRankGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"str:6:hi|<nil>|7"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "ByRefRankBad.dll")
            let badLog = Compile(tempDir, "ByRefRankBad.gs", `package ByRefRankBad
import System
import NonGenericNullabilityControl

func RunRef2[R](ref seed int32, text string, f (ref int32, string) -> R) R -> f(&seed, text)

let h = PlainHolder()
var n = 5
let bad string = RunRef2(&n, "hi", h.PickByRef)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "ByRefRankBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func UserGenericInference_ByRefExtensionOverloads_FiltersUnrelatedReceiverTypes() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-byref-ext-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "ByRefExtGood.dll")
            let goodLog = Compile(tempDir, "ByRefExtGood.gs", `package ByRefExtGood
import System
import NonGenericNullabilityControl

func RunRef[R](ref seed int32, f (ref int32) -> R) R -> f(&seed)

let alpha = AlphaReceiver()
var n = 5
let r1 string? = RunRef(&n, alpha.ReadRefExt)
var z = -1
let r2 string? = RunRef(&z, alpha.ReadRefExt)
Console.WriteLine((r1 ?? "<nil>") + "|" + (r2 ?? "<nil>") + "|" + n.ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "ByRefExtGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "ByRefExtGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"alpha:6|<nil>|6"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "ByRefExtBad.dll")
            let badLog = Compile(tempDir, "ByRefExtBad.gs", `package ByRefExtBad
import System
import NonGenericNullabilityControl

func RunRef[R](ref seed int32, f (ref int32) -> R) R -> f(&seed)

let alpha = AlphaReceiver()
var n = 5
let bad string = RunRef(&n, alpha.ReadRefExt)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "ByRefExtBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func UserGenericInference_UnboundByRefInputParameter_PeelsByRefAndInfersPointeeType() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-unbound-byref-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "UnboundByRefApp.dll")
            let log = Compile(tempDir, "UnboundByRefApp.gs", `package UnboundByRefApp
import System
import NonGenericNullabilityControl

delegate RefReader[T](ref value T) string?;

func AcceptRef[T](f RefReader[T]) RefReader[T] -> f

let h = PlainHolder()
let fInt = AcceptRef(h.ReadRefMaybe)
var n = 5
let r1 = fInt(&n) ?? "<nil>"
let fStr = AcceptRef(h.ReadRefNullableString)
var s string? = "hi"
let r2 = fStr(&s) ?? "<nil>"
var nilStr string? = nil
let r3 = fStr(&nilStr) ?? "<nil>"
Console.WriteLine(r1 + "|" + n.ToString() + "|" + r2 + "|" + r3)
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "UnboundByRefApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "UnboundByRefApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ref:15|15|hi|<nil>"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func VoidByRefDelegateTarget_OverloadResolution_FiltersByRefKindWithoutFalseAmbiguity() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-void-byref-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "VoidByRefApp.dll")
            let log = Compile(tempDir, "VoidByRefApp.gs", `package VoidByRefApp
import System
import NonGenericNullabilityControl

delegate VoidRefPair(ref n int32, text string);

func Dispatch(f VoidRefPair, ref n int32) {
    f(&n, "abcd")
}

func Dispatch(x int32, ref n int32) {
    n += x
}

let ov = VoidByRefOverloads()
var n = 5
Dispatch(ov.Apply, &n)
Console.WriteLine("n:" + n.ToString())
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "VoidByRefApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "VoidByRefApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"n:9"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ClonedAdaptedDelegate_SurvivesOriginalGC_AndUnsubscribesViaConcreteMethodGroup() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-clone-gc-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let appPath = Path.Combine(tempDir, "CloneGcApp.dll")
            let log = Compile(tempDir, "CloneGcApp.gs", `package CloneGcApp
import System
import System.Runtime.CompilerServices
import ObliviousNonGenericControl

func MakeGeneric[T](h LegacyHolder) Func[T, string] -> h.EchoObj

@MethodImpl(MethodImplOptions.NoInlining)
func SubscribeCloned(ev LegacyGenericEvent[string], h LegacyHolder) WeakReference {
    let orig = MakeGeneric[string](h)
    let cloned = cast[Func[string, string]](orig.Clone())
    ev.OnVal += cloned
    return WeakReference(orig)
}

let ev = LegacyGenericEvent[string]()
let holder = LegacyHolder()
let origRef = SubscribeCloned(ev, holder)
GC.Collect()
GC.WaitForPendingFinalizers()
GC.Collect()

let before = ev.Raise("hi") ?? "none"
let concrete Func[string, string] = holder.EchoObj
ev.OnVal -= concrete
let after = ev.Raise("hi") ?? "none"
Console.WriteLine("origAlive:" + origRef.IsAlive.ToString() + "|before:" + before + "|after:" + after)
`, appPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "CloneGcApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "CloneGcApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"origAlive:False|before:inst-obj:hi|after:none"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExpandedNamedParams_ReordersFixedAndParamsArgs_ForCallbackNullabilityNarrowing() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-named-params-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "NamedParamsGood.dll")
            let goodLog = Compile(tempDir, "NamedParamsGood.gs", `package NamedParamsGood
import System
import System.IO
import NonGenericNullabilityControl

let text string = "notes.txt"
let maybeMarker string? = nil
let stem string = Api.RunNamedParams(marker: maybeMarker, value: text, callbacks: Path.GetFileNameWithoutExtension)
Console.WriteLine("stem:" + stem)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "NamedParamsGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "NamedParamsGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"stem:notes"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "NamedParamsBad.dll")
            let badLog = Compile(tempDir, "NamedParamsBad.gs", `package NamedParamsBad
import System
import System.IO
import NonGenericNullabilityControl

let maybe string? = nil
let nonNullMarker string = "m"
let bad string = Api.RunNamedParams(marker: nonNullMarker, value: maybe, callbacks: Path.GetFileNameWithoutExtension)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "NamedParamsBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func UserGenericInference_GenericClrMethodAndExtensionReturn_PreservesRecoveredSymbolicNullability() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-gen-return-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "GenReturnGood.dll")
            let goodLog = Compile(tempDir, "GenReturnGood.gs", `package GenReturnGood
import System
import System.Collections.Generic
import NonGenericNullabilityControl

func RunMap[T, R](x T, f (T) -> R) R -> f(x)

let maybe string? = nil
let list1 List[string?] = RunMap(maybe, Api.WrapList)
let alpha = AlphaReceiver()
let list2 List[string?] = RunMap(maybe, alpha.WrapExt)
Console.WriteLine(list1.Count.ToString() + ":" + (list1[0] == nil).ToString() + "|" + list2.Count.ToString() + ":" + (list2[0] == nil).ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "GenReturnGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GenReturnGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"1:True|1:True"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "GenReturnBad.dll")
            let badLog = Compile(tempDir, "GenReturnBad.gs", `package GenReturnBad
import System
import System.Collections.Generic
import NonGenericNullabilityControl

func RunMap[T, R](x T, f (T) -> R) R -> f(x)

let maybe string? = nil
let bad List[string] = RunMap(maybe, Api.WrapList)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "GenReturnBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func VoidByRefDelegateTarget_GenericClrMethodDefinition_InfersAndSelectsOverload() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-gen-void-byref-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "GenVoidByRefApp.dll")
            let log = Compile(tempDir, "GenVoidByRefApp.gs", `package GenVoidByRefApp
import System
import NonGenericNullabilityControl

delegate RefIntAction(ref n int32);

func RunAction(f RefIntAction, ref n int32) {
    f(&n)
}

func RunAction(x int32, ref n int32) {
    n += x
}

var n = 42
RunAction(Api.ClearValue, &n)
Console.WriteLine("n:" + n.ToString())
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "GenVoidByRefApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "GenVoidByRefApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"n:0"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func StaticAndClosedStaticClonedAdapters_SurviveOriginalGC_AndUnsubscribeViaConcreteMethodGroup() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-static-clone-gc-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let appPath = Path.Combine(tempDir, "StaticCloneGcApp.dll")
            let log = Compile(tempDir, "StaticCloneGcApp.gs", `package StaticCloneGcApp
import System
import System.Runtime.CompilerServices
import ObliviousNonGenericControl

func MakeStatic[T]() Func[T, string] -> LegacyApi.ObliviousEchoObj

func MakeClosedStatic[T](s string) Func[T, string] -> s.LegacyExtObj

@MethodImpl(MethodImplOptions.NoInlining)
func SubscribeStaticClone(ev LegacyGenericEvent[string]) WeakReference {
    let orig = MakeStatic[string]()
    // Open static delegates in CoreCLR point their internal _target at this,
    // so MemberwiseClone() retains orig; rebinding via CreateDelegate produces
    // an equal independent delegate copy so orig is actually collected.
    let copy = cast[Func[string, string]](Delegate.CreateDelegate(orig.GetType(), orig.Method))
    ev.OnVal += copy
    return WeakReference(orig)
}

@MethodImpl(MethodImplOptions.NoInlining)
func SubscribeClosedStaticClone(ev LegacyGenericEvent[string], s string) WeakReference {
    let orig = MakeClosedStatic[string](s)
    let cloned = cast[Func[string, string]](orig.Clone())
    ev.OnVal += cloned
    return WeakReference(orig)
}

let ev1 = LegacyGenericEvent[string]()
let origRef1 = SubscribeStaticClone(ev1)
let ev2 = LegacyGenericEvent[string]()
let recv = "hello"
let origRef2 = SubscribeClosedStaticClone(ev2, recv)

for var i = 0; i < 10 && (origRef1.IsAlive || origRef2.IsAlive); i++ {
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
}

let before1 = ev1.Raise("hi") ?? "none"
let concrete1 Func[string, string] = LegacyApi.ObliviousEchoObj
ev1.OnVal -= concrete1
let after1 = ev1.Raise("hi") ?? "none"

let before2 = ev2.Raise("world") ?? "none"
let concrete2 Func[string, string] = recv.LegacyExtObj
ev2.OnVal -= concrete2
let after2 = ev2.Raise("world") ?? "none"

Console.WriteLine(
    "sOrig:" + origRef1.IsAlive.ToString() + "|sBefore:" + before1 + "|sAfter:" + after1 +
        "|csOrig:" + origRef2.IsAlive.ToString() + "|csBefore:" + before2 + "|csAfter:" + after2
)
`, appPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "StaticCloneGcApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "StaticCloneGcApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"sOrig:False|sBefore:obj:hi|sAfter:none|csOrig:False|csBefore:hello:world|csAfter:none"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func CollectibleLibraryAdapter_UnloadsEvenWhenSurvivingHostAdapterSharesInnerDelegate() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_libunload_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let pluginPath = Path.Combine(tempDir, "CollectibleAdapterPlugin.dll")
            let pluginLog = Compile(tempDir, "CollectibleAdapterPlugin.gs", `package CollectibleAdapterPlugin
import System
import ObliviousNonGenericControl

public class PluginFactory {
    shared {
        public func InvokeOnce(holder LegacyHolder) string {
            let f Func[string, string] = holder.EchoObj
            return f("from-plugin")
        }
    }
}
`, pluginPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", pluginLog, StringComparison.Ordinal)
            Assert.True(File.Exists(pluginPath), "CollectibleAdapterPlugin must compile. Log:\n$pluginLog")
            IlVerifier.Verify(pluginPath, []string{obliviousLibPath})

            let hostPath = Path.Combine(tempDir, "HostSurvivingInnerApp.dll")
            let escapedPluginPath = pluginPath.Replace("\\", "\\\\")
            let hostLog = Compile(tempDir, "HostSurvivingInnerApp.gs", `package HostSurvivingInnerApp
import System
import System.IO
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.Loader
import ObliviousNonGenericControl

delegate HostEchoDelegate(s string) string;

@MethodImpl(MethodImplOptions.NoInlining)
func RunPluginInCollectibleAlc(pluginDllPath string, holder LegacyHolder) (WeakRef WeakReference, Result string) {
    let alc = AssemblyLoadContext("PluginAlc", isCollectible: true)
    let weak = WeakReference(alc, trackResurrection: true)
    let bytes = File.ReadAllBytes(pluginDllPath)
    using let ms = MemoryStream(bytes)
    let asm = alc.LoadFromStream(ms)
    let factoryType = asm.GetType("CollectibleAdapterPlugin.PluginFactory")!!
    let invokeMethod = factoryType.GetMethod("InvokeOnce")!!
    let res = cast[string](invokeMethod.Invoke(nil, []object?{holder})!!)
    alc.Unload()
    return (weak, res)
}

let holder = LegacyHolder()
let hostDel HostEchoDelegate = holder.EchoObj
let (weakAlc, pluginRes) = RunPluginInCollectibleAlc("` + escapedPluginPath + `", holder)
for var i = 0; i < 20 && weakAlc.IsAlive; i++ {
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
}
let hostRes = hostDel("from-host")
Console.WriteLine("plugin:" + pluginRes + "|host:" + hostRes + "|unloaded:" + (!weakAlc.IsAlive).ToString())
`, hostPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", hostLog, StringComparison.Ordinal)
            Assert.True(File.Exists(hostPath), "HostSurvivingInnerApp must compile. Log:\n$hostLog")
            IlVerifier.Verify(hostPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(hostPath)
            Assert.True(exitCode == 0, "HostSurvivingInnerApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal(
                []string{"plugin:inst-obj:from-plugin|host:inst-obj:from-host|unloaded:True"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func OverloadResolution_CompetingObjectReturnDelegates_RejectsNullableToNonNullWithoutAmbiguity() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-obj-ret-overload-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "ObjRetOverloadApp.dll")
            let log = Compile(tempDir, "ObjRetOverloadApp.gs", `package ObjRetOverloadApp
import System
import NonGenericNullabilityControl

delegate NonNullObjectCallback(s string) object;
delegate NullableObjectCallback(s string) object?;

func Pick(f NonNullObjectCallback) string -> "non-null:" + f("x").ToString()
func Pick(f NullableObjectCallback) string -> "nullable:" + (f("x") == nil).ToString()

Console.WriteLine(Pick(Api.NonGenericEcho))
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "ObjRetOverloadApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "ObjRetOverloadApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"nullable:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func SingleSignatureFallback_SkipsOpenGenericMethodDefinition_AndInfersConcreteOverload() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-single-sig-gen-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "SingleSigGenApp.dll")
            let log = Compile(tempDir, "SingleSigGenApp.gs", `package SingleSigGenApp
import System
import NonGenericNullabilityControl

func Keep[T, R](f (T) -> R) (T) -> R -> f

let fn = Keep(Api.MixOverload)
Console.WriteLine("len:" + fn("abcd").ToString())
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "SingleSigGenApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "SingleSigGenApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"len:4"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ByRefReturnClrMethodGroup_PeelsPointeeTypeAndValidatesReturnRefKindDuringInference() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-byref-ret-infer-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "ByRefRetInferGood.dll")
            let goodLog = Compile(tempDir, "ByRefRetInferGood.gs", `package ByRefRetInferGood
import System
import NonGenericNullabilityControl

func InvokeRefGetter[R](idx int32, f RefReturnGetter[R]) R -> f(idx)

let value string = InvokeRefGetter(0, Api.GetRefSlot)
Console.WriteLine("slot:" + value)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "ByRefRetInferGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "ByRefRetInferGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"slot:slot0"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "ByRefRetInferBad.dll")
            let badLog = Compile(tempDir, "ByRefRetInferBad.gs", `package ByRefRetInferBad
import System
import NonGenericNullabilityControl

func InvokeValueGetter[R](idx int32, f Func[int32, R]) R -> f(idx)

let bad = InvokeValueGetter(0, Api.GetRefSlot)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "ByRefRetInferBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func RichAnonymousObjectMethod_SoleCaptureAdaptedClrMethodGroup_PreservesReceiverCapture() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-rich-anon-cap-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let appPath = Path.Combine(tempDir, "RichAnonSoleCaptureApp.dll")
            let log = Compile(tempDir, "RichAnonSoleCaptureApp.gs", `package RichAnonSoleCaptureApp
import System
import ObliviousNonGenericControl

interface IGetterFactory {
    func Make() Func[string];
}

func BuildFactory(holder LegacyHolder) IGetterFactory -> object : IGetterFactory {
    func Make() Func[string] -> holder.GetOk
}

let factory = BuildFactory(LegacyHolder())
let getter = factory.Make()
Console.WriteLine("got:" + getter())
`, appPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "RichAnonSoleCaptureApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "RichAnonSoleCaptureApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"got:inst-ok"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func TargetlessConditional_ByRefClrMethodGroupAdapters_MaterializesSynthesizedRefDelegate() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-cond-byref-adapt-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let appPath = Path.Combine(tempDir, "CondByRefAdaptApp.dll")
            let log = Compile(tempDir, "CondByRefAdaptApp.gs", `package CondByRefAdaptApp
import System
import ObliviousNonGenericControl

func Pick(flag bool, h1 LegacyHolder, h2 LegacyHolder) string {
    let f = if flag {
        cast[(ref int32) -> string](h1.ReadRef)
    } else {
        cast[(ref int32) -> string](h2.ReadRef)
    }
    var n = 5
    let r = f(&n)
    return r + ":" + n.ToString()
}

let h1 = LegacyHolder()
let h2 = LegacyHolder()
Console.WriteLine(Pick(true, h1, h2) + "|" + Pick(false, h1, h2))
`, appPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "CondByRefAdaptApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "CondByRefAdaptApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ref:15:15|ref:15:15"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func OverloadResolution_ReturnRefKindFilteredBeforeRanking_SelectsValueOverloadOverExactRefOverload() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-ret-refkind-filter-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "RetRefKindFilterApp.dll")
            let log = Compile(tempDir, "RetRefKindFilterApp.gs", `package RetRefKindFilterApp
import System
import NonGenericNullabilityControl

func RunVal[T, R](x T, f Func[T, R]) R -> f(x)

let result string = RunVal("hi", Api.PickRefOrVal)
Console.WriteLine("val:" + result)
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "RetRefKindFilterApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "RetRefKindFilterApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"val:val:hi"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func OverloadResolution_ByRefReturnDelegates_RequireInvariantPointeeTypeWithoutAmbiguity() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-byref-ret-inv-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "ByRefRetInvApp.dll")
            let log = Compile(tempDir, "ByRefRetInvApp.gs", `package ByRefRetInvApp
import System
import NonGenericNullabilityControl

func Choose(f RefReturnGetter[object]) string -> "obj:" + f(0).ToString()
func Choose(f RefReturnGetter[string]) string -> "str:" + f(0)

Console.WriteLine(Choose(Api.GetRefSlot))
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "ByRefRetInvApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "ByRefRetInvApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"str:slot0"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func TwoCollectibleAlcs_LiveAdapterModuleDoesNotPinCollectibleTypeArgAlc() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_two_col_alc_").FullName
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let tpa = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let tagPath = Path.Combine(tempDir, "CollectibleArgTag.dll")
            let tagComp = CSharpCompilation.Create(
                "CollectibleArgTag",
                []SyntaxTree{CSharpSyntaxTree.ParseText("namespace TagNs2 { public sealed class Tag2 {} }")},
                tpa,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            Assert.True(tagComp.Emit(tagPath).Success)

            let pluginPath = Path.Combine(tempDir, "CollectibleGenericPlugin.dll")
            let pluginLog = Compile(tempDir, "CollectibleGenericPlugin.gs", `package CollectibleGenericPlugin
import System
import ObliviousNonGenericControl

public class GenericPluginFactory {
    shared {
        public func Make[T]() Func[string] -> LegacyStaticBox[T].Get
    }
}
`, pluginPath, "/target:library", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", pluginLog, StringComparison.Ordinal)
            Assert.True(File.Exists(pluginPath), "CollectibleGenericPlugin must compile. Log:\n$pluginLog")
            IlVerifier.Verify(pluginPath, []string{obliviousLibPath})

            let hostPath = Path.Combine(tempDir, "TwoColAlcHost.dll")
            let escapedPluginPath = pluginPath.Replace("\\", "\\\\")
            let escapedTagPath = tagPath.Replace("\\", "\\\\")
            let hostLog = Compile(tempDir, "TwoColAlcHost.gs", `package TwoColAlcHost
import System
import System.IO
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.Loader
import ObliviousNonGenericControl

@MethodImpl(MethodImplOptions.NoInlining)
func InvokeWithCollectibleTag(factoryType Type, tagDllPath string) (WeakTag WeakReference, Result string) {
    let tagAlc = AssemblyLoadContext("TagAlc2", isCollectible: true)
    let weakTag = WeakReference(tagAlc, trackResurrection: true)
    let tagBytes = File.ReadAllBytes(tagDllPath)
    using let ms = MemoryStream(tagBytes)
    let tagAsm = tagAlc.LoadFromStream(ms)
    let tagType = tagAsm.GetType("TagNs2.Tag2")!!
    let makeMethod = factoryType.GetMethod("Make")!!.MakeGenericMethod([]Type{tagType})
    let del = cast[Func[string]](makeMethod.Invoke(nil, nil)!!)
    let res = del()
    tagAlc.Unload()
    return (weakTag, res)
}

let pluginAlc = AssemblyLoadContext("LivePluginAlc", isCollectible: true)
let pluginBytes = File.ReadAllBytes("` + escapedPluginPath + `")
using let pms = MemoryStream(pluginBytes)
let pluginAsm = pluginAlc.LoadFromStream(pms)
let factoryType = pluginAsm.GetType("CollectibleGenericPlugin.GenericPluginFactory")!!

let (weakTag, res) = InvokeWithCollectibleTag(factoryType, "` + escapedTagPath + `")
for var i = 0; i < 20 && weakTag.IsAlive; i++ {
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
}
// Keep live collectible plugin assembly alive across the GC assertions.
let pluginStillAlive = factoryType.Name == "GenericPluginFactory"
Console.WriteLine("res:" + res + "|tagUnloaded:" + (!weakTag.IsAlive).ToString() + "|pluginLive:" + pluginStillAlive.ToString())
`, hostPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", hostLog, StringComparison.Ordinal)
            Assert.True(File.Exists(hostPath), "TwoColAlcHost must compile. Log:\n$hostLog")
            IlVerifier.Verify(hostPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(hostPath)
            Assert.True(exitCode == 0, "TwoColAlcHost must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"res:Tag2|tagUnloaded:True|pluginLive:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func SamePackageGenericAndNonGenericLexicalOwners_ProtectedNestedClrMethod_BothDiscoveryOrders_DoNotCollide() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-lexical-arity-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let order1Path = Path.Combine(tempDir, "OrderGenericFirst.dll")
            let order1Log = Compile(tempDir, "OrderGenericFirst.gs", `package OrderGenericFirst
import System
import ObliviousNonGenericControl

class Sub[T] : NestedOwnerBase {
    public func GetFunc() Func[string] -> NestedOwnerBase.Secret.Get
}

class Sub : NestedOwnerBase {
    public func GetFunc() Func[string] -> NestedOwnerBase.Secret.Get
}

let f1 = Sub[int32]().GetFunc()
let f2 = Sub().GetFunc()
Console.WriteLine(f1() + "|" + f2())
`, order1Path, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", order1Log, StringComparison.Ordinal)
            Assert.True(File.Exists(order1Path), "OrderGenericFirst must compile. Log:\n$order1Log")
            IlVerifier.Verify(order1Path, []string{obliviousLibPath})
            let (exit1, out1) = RunDotnet(order1Path)
            Assert.True(exit1 == 0, "OrderGenericFirst must run cleanly. Exit $exit1:\n$out1")
            Assert.Equal([]string{"secret-ok|secret-ok"}, SplitLines(out1))

            let order2Path = Path.Combine(tempDir, "OrderNonGenericFirst.dll")
            let order2Log = Compile(tempDir, "OrderNonGenericFirst.gs", `package OrderNonGenericFirst
import System
import ObliviousNonGenericControl

class Sub : NestedOwnerBase {
    public func GetFunc() Func[string] -> NestedOwnerBase.Secret.Get
}

class Sub[T] : NestedOwnerBase {
    public func GetFunc() Func[string] -> NestedOwnerBase.Secret.Get
}

let f1 = Sub().GetFunc()
let f2 = Sub[int32]().GetFunc()
Console.WriteLine(f1() + "|" + f2())
`, order2Path, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", order2Log, StringComparison.Ordinal)
            Assert.True(File.Exists(order2Path), "OrderNonGenericFirst must compile. Log:\n$order2Log")
            IlVerifier.Verify(order2Path, []string{obliviousLibPath})
            let (exit2, out2) = RunDotnet(order2Path)
            Assert.True(exit2 == 0, "OrderNonGenericFirst must run cleanly. Exit $exit2:\n$out2")
            Assert.Equal([]string{"secret-ok|secret-ok"}, SplitLines(out2))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ConstructedGenericOwner_InstanceGenericMethod_PropagatesOwnerNullabilityToCallbackNarrowing() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-mapper-owner-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "MapperOwnerGood.dll")
            let goodLog = Compile(tempDir, "MapperOwnerGood.gs", `package MapperOwnerGood
import System
import System.IO
import NonGenericNullabilityControl

let nonNullMapper = Mapper[string]("notes.txt")
let stem string = nonNullMapper.Map(Path.GetFileNameWithoutExtension)

let nullableMapper = Mapper[string?](nil)
let maybeStem string? = nullableMapper.Map(Path.GetFileNameWithoutExtension)

Console.WriteLine("stem:" + stem + "|nil:" + (maybeStem == nil).ToString())
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "MapperOwnerGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "MapperOwnerGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"stem:notes|nil:True"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "MapperOwnerBad.dll")
            let badLog = Compile(tempDir, "MapperOwnerBad.gs", `package MapperOwnerBad
import System
import System.IO
import NonGenericNullabilityControl

let nullableMapper = Mapper[string?](nil)
let bad string = nullableMapper.Map(Path.GetFileNameWithoutExtension)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "MapperOwnerBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func DeepGenericDagType_StaticGenericAdapter_AnchorsInLinearTimeWithoutHanging() {
        let tempDir = Path.Combine(Path.GetTempPath(), "gsharp-issue6354-deep-dag-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let appPath = Path.Combine(tempDir, "DeepDagApp.dll")
            let log = Compile(tempDir, "DeepDagApp.gs", `package DeepDagApp
import System
import System.Reflection
import ObliviousNonGenericControl

public class Pair[A, B] {}

public class DagFactory {
    shared {
        public func Make[T]() Func[string] -> LegacyStaticBox[T].Get
    }
}

var cur Type = typeof(int32)
let pairDef = typeof(Pair[int32, int32]).GetGenericTypeDefinition()
for var i = 0; i < 28; i++ {
    cur = pairDef.MakeGenericType([]Type{cur, cur})
}
let makeMethod = typeof(DagFactory).GetMethod("Make")!!.MakeGenericMethod([]Type{cur})
let del = cast[Func[string]](makeMethod.Invoke(nil, nil)!!)
let res = del()
Console.WriteLine("ok:" + res.StartsWith("Pair", StringComparison.Ordinal).ToString())
`, appPath, "/target:exe", "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "DeepDagApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{obliviousLibPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "DeepDagApp must run cleanly in linear time. Exit $exitCode:\n$output")
            Assert.Equal([]string{"ok:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericHelper_SelectGenericClrMethodGroup_PreservesInScopeTypeParameterAndNullability() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-inscope-tp-select-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "InScopeTpSelectGood.dll")
            let goodLog = Compile(tempDir, "InScopeTpSelectGood.gs", `package InScopeTpSelectGood
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

func Wrap[T](xs IEnumerable[T]) IEnumerable[List[T]] -> xs.Select(Api.WrapList)

func WrapNullable[T class](xs IEnumerable[T?]) IEnumerable[List[T?]] -> xs.Select(Api.WrapList)

let wrapped1 = Wrap([]string{"a", "b"}).ToList()
let wrapped2 = WrapNullable[string]([]string?{"c", nil}).ToList()
Console.WriteLine(
    wrapped1.Count.ToString() + ":" + wrapped1[0][0] + "|" +
        wrapped2.Count.ToString() + ":" + (wrapped2[1][0] == nil).ToString()
)
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "InScopeTpSelectGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "InScopeTpSelectGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"2:a|2:True"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "InScopeTpSelectBad.dll")
            let badLog = Compile(tempDir, "InScopeTpSelectBad.gs", `package InScopeTpSelectBad
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl

func BadWrap[T class](xs IEnumerable[T?]) IEnumerable[List[T]] -> xs.Select(Api.WrapList)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "InScopeTpSelectBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericHelper_AllowNullExtensionOnUnconstrainedTypeParameter_Int32AndString_VerifiesAndRuns() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-allownull-ext-tp-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "AllowNullExtTpApp.dll")
            let log = Compile(tempDir, "AllowNullExtTpApp.gs", `package AllowNullExtTpApp
import System
import NonGenericNullabilityControl

func MakeDescriber[T](value T) Func[string] -> value.Describe

let fInt = MakeDescriber(42)
let fStr = MakeDescriber("hi")
Console.WriteLine(fInt() + "|" + fStr())
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "AllowNullExtTpApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "AllowNullExtTpApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"val:42|val:hi"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func GenericHelper_ReferenceConstrainedAllowNullExtension_PreservesDelegateEqualityAndUnsubscribes() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-ref-tp-equality-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, "RefTpEqualityApp.dll")
            let log = Compile(tempDir, "RefTpEqualityApp.gs", `package RefTpEqualityApp
import System
import NonGenericNullabilityControl

func MakeDescriber[T class](value T?) Func[string] -> value.Describe

var sink Func[string]? = nil
let d1 = MakeDescriber[string]("hi")
let d2 = MakeDescriber[string]("hi")
let dNil1 = MakeDescriber[string](nil)
let dNil2 = MakeDescriber[string](nil)
sink = cast[Func[string]?](Delegate.Combine(sink, d1))
let before = sink!!()
sink = cast[Func[string]?](Delegate.Remove(sink, d2))
let removed = sink == nil
Console.WriteLine("eq:" + (d1 == d2).ToString() + "|nilEq:" + (dNil1 == dNil2).ToString() + "|before:" + before + "|nil:" + dNil1() + "|removed:" + removed.ToString())
`, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "RefTpEqualityApp must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exitCode, output) = RunDotnet(appPath)
            Assert.True(exitCode == 0, "RefTpEqualityApp must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"eq:True|nilEq:True|before:val:hi|nil:nil|removed:True"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ConstructedGenericOwner_StaticGenericMethod_PropagatesOwnerNullabilityToCallbackNarrowing() {
        let tempDir = Path.Combine(
            Path.GetTempPath(),
            "gsharp-issue6354-static-mapper-owner-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)
            let goodPath = Path.Combine(tempDir, "StaticMapperOwnerGood.dll")
            let goodLog = Compile(tempDir, "StaticMapperOwnerGood.gs", `package StaticMapperOwnerGood
import System
import System.IO
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let stem string = Mapper[string].StaticMap("dir/notes.txt", Path.GetFileNameWithoutExtension)
let obStem string = ObliviousMapper[string].StaticMap("dir/ob.txt", Path.GetFileNameWithoutExtension)
let maybeStem string? = Mapper[string?].StaticMap("dir/maybe.txt", Path.GetFileNameWithoutExtension)
let nilStem string? = Mapper[string?].StaticMap(nil, Path.GetFileNameWithoutExtension)
Console.WriteLine(stem + "|" + obStem + "|" + (maybeStem ?? "<null>") + "|" + (nilStem ?? "<null>"))
`, goodPath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "StaticMapperOwnerGood must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "StaticMapperOwnerGood must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"notes|ob|maybe|<null>"}, SplitLines(output))

            let badPath = Path.Combine(tempDir, "StaticMapperOwnerBad.dll")
            let badLog = Compile(tempDir, "StaticMapperOwnerBad.gs", `package StaticMapperOwnerBad
import System
import System.IO
import NonGenericNullabilityControl

let bad string = Mapper[string?].StaticMap("dir/notes.txt", Path.GetFileNameWithoutExtension)
Console.WriteLine(bad)
`, badPath, "/target:exe", "/reference:" + libPath)
            Assert.Contains("error GS", badLog, StringComparison.Ordinal)
            Assert.False(File.Exists(badPath), "StaticMapperOwnerBad must fail compilation. Log:\n$badLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        private const RunTimeout int32 = 30000

        func RejectedCases() TheoryData[string, bool, string, string] {
            let data = TheoryData[string, bool, string, string]()
            data.Add("StaticNullableReturn_ToFuncNonNull", false, `import System
import NonGenericNullabilityControl

let bad Func[string, string] = Api.NonGenericEcho
`, "(4,32,4,50): error GS0218:")
            data.Add("StaticNullableReturn_ToNativeFnNonNull", false, `import NonGenericNullabilityControl

let bad (string) -> string = Api.NonGenericEcho
`, "(3,30,3,48): error GS0218:")
            data.Add("StaticNullableReturn_ToImportedDelegateNonNull", false, `import NonGenericNullabilityControl

let bad NonNullCsDelegate = Api.NonGenericEcho
`, "(3,29,3,47): error GS0218:")
            data.Add("StaticNullableReturn_ToObjectNonNull", false, `import System
import NonGenericNullabilityControl

let bad Func[string, object] = Api.NonGenericEcho
`, "(4,32,4,50): error GS0218:")
            data.Add("StaticNonNullParam_FromFuncNullable", false, `import System
import NonGenericNullabilityControl

let bad Func[string?, string?] = Api.NonGenericEcho
`, "(4,34,4,52): error GS0218:")
            data.Add("StaticOverloadSelection_PicksMoreSpecificThenRejectsNullableReturn", false, `import System
import NonGenericNullabilityControl

let bad Func[string, string] = Api.Overloaded
`, "(4,32,4,46): error GS0218:")
            data.Add("PlainInstanceNullableReturn_ToFuncNonNull", false, `import System
import NonGenericNullabilityControl

let holder = PlainHolder()
let bad Func[string] = holder.GetMaybe
`, "(5,24,5,39): error GS0218:")
            data.Add("PlainInstanceNonNullParam_FromActionNullable", false, `import System
import NonGenericNullabilityControl

let holder = PlainHolder()
let bad Action[string?] = holder.AcceptNonNull
`, "(5,27,5,47): error GS0218:")
            data.Add("ConstructedGenericInstance_NullableReturn_ToFuncNonNull", false, `import System
import NonGenericNullabilityControl

let box = Box[string?](nil)
let bad Func[string] = box.Get
`, "(5,24,5,31): error GS0218:")
            data.Add("ConstructedGenericInstance_NonNullParam_FromActionNullable", false, `import System
import NonGenericNullabilityControl

let box = Box[string]("seed")
let bad Action[string?] = box.Take
`, "(5,27,5,35): error GS0218:")
            data.Add("ConstructedGenericStatic_NullableReturn_ToFuncNonNull", false, `import System
import NonGenericNullabilityControl

let bad Func[string?, string] = Box[string?].Make
`, "(4,33,4,50): error GS0218:")
            data.Add("ConstructedGenericStatic_NonNullParam_FromFuncNullable", false, `import System
import NonGenericNullabilityControl

let bad Func[string?, string] = Box[string].Make
`, "(4,33,4,49): error GS0218:")
            data.Add("InnerContainer_NullableReturn_ToNonNullList", false, `import System
import System.Collections.Generic
import NonGenericNullabilityControl

let bad Func[List[string]] = Api.GetNullableList
`, "(5,30,5,49): error GS0218:")
            data.Add("InnerContainer_NonNullParam_FromNullableList", false, `import System
import System.Collections.Generic
import NonGenericNullabilityControl

let bad Action[List[string?]] = Api.TakeNonNullList
`, "(5,33,5,52): error GS0218:")
            data.Add("ByRefParam_RefNonNullDelegate_ToRefNullableMethod", false, `import NonGenericNullabilityControl

let bad MutateNonNull = Api.MutateNullable
`, "(3,25,3,43): error GS0218:")
            data.Add("ByRefParam_InNullableDelegate_ToInNonNullMethod", false, `import NonGenericNullabilityControl

let bad ReadNullableIn = Api.ReadNonNullIn
`, "(3,26,3,43): error GS0218:")
            data.Add("ByRefParam_OutNonNullDelegate_ToOutNullableMethod", false, `import NonGenericNullabilityControl

let bad ProduceNonNullOut = Api.ProduceNullableOut
`, "(3,29,3,51): error GS0218:")
            data.Add("ParamsMethod_NullableArrayDelegate_ToNonNullParamsMethod", false, `import System
import NonGenericNullabilityControl

let bad Func[[]string?, int32] = Api.JoinNonNullParams
`, "(4,34,4,55): error GS0218:")
            data.Add("OptionalDefaultParam_NullableDelegate_ToNonNullDefaultParam", false, `import System
import NonGenericNullabilityControl

let bad Func[string?, string] = Api.WithNonNullDefault
`, "(4,33,4,55): error GS0218:")
            data.Add("NonGenericExtension_NullableReturn_ToFuncNonNull", false, `import System
import NonGenericNullabilityControl

let bad Func[string] = "hi".MaybeSuffix
`, "(4,24,4,40): error GS0218:")
            data.Add("ObliviousInnerContainer_ToNonNullList", true, `import System
import System.Collections.Generic
import ObliviousNonGenericControl

let bad Func[List[string]] = LegacyApi.GetLegacyList
`, "(5,30,5,53): error GS0218:")
            return data
        }

        private const EnabledProducerSource string = `#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

namespace NonGenericNullabilityControl;

public delegate string NonNullCsDelegate(string value);

public delegate ref R RefReturnGetter<R>(int index);

public delegate string RefIntToString(ref int value);

public delegate void MutateNonNull(ref string value);

public delegate void MutateNullableRef(ref string? value);

public delegate int ReadNonNullIn(in string value);

public delegate int ReadNullableIn(in string? value);

public delegate void ProduceNonNullOut(out string value);

public delegate void ProduceNullableOut(out string? value);

public delegate void AllowNullInvokeDelegate([AllowNull] string value);

public delegate void GenericAllowNullInvokeDelegate<T>([AllowNull] T value);

public static class Api
{
    public static int StaticEventHits;

    public static string LastVoidValue = "";

    public static string? NonGenericEcho(string value) => null;

    public static string StrictEcho(string value) => "strict:" + value;

    public static void HandleNonNull(string value) => StaticEventHits += value.Length;

    public static string AcceptAllowNull([AllowNull] string value) => value ?? "<allow-null>";

    public static void TakeNullableVoid(string? value) => LastVoidValue = "nullable-void:" + (value ?? "<nil>");

    public static void AcceptAllowNullVoid([AllowNull] string value) => LastVoidValue = "allow-null-void:" + (value ?? "<nil>");

    public static string TakeNullable(string? value) => value ?? "<nil>";

    public static string? Overloaded(string value) => null;

    public static string Overloaded(object? value) => value == null ? "obj:nil" : "obj:" + value;

    public static List<string?> GetNullableList() => new List<string?> { null };

    public static R RunNamedParams<T, R>(T value, string? marker, params Func<T, R>[] callbacks) => callbacks[0](value);

    public static List<T> WrapList<T>(T value) => new List<T> { value };

    public static void ClearValue<T>(ref T value) => value = default!;

    public static int MixOverload(string value) => value.Length;

    public static U MixOverload<U>(U value) => value;

    private static string s_slot0 = "slot0";

    public static ref string GetRefSlot(int index) => ref s_slot0;

    public static ref string PickRefOrVal(string value) => ref s_slot0;

    public static string PickRefOrVal(object value) => "val:" + value;

    public static void TakeNonNullList(List<string> items) { }

    public static void MutateNullable(ref string? value) => value = null;

    public static int ReadNonNullIn(in string value) => value.Length;

    public static void ProduceNullableOut(out string? value) => value = null;

    public static int JoinNonNullParams(params string[] values)
    {
        int sum = 0;
        foreach (var v in values) sum += v.Length;
        return sum;
    }

    public static string WithNonNullDefault(string value = "fallback") => value;

    public static R RunParams<R>(string value, params Func<string?, R>[] callbacks) => callbacks[0](null);

    [return: NotNullIfNotNull(nameof(value))]
    public static int? MaybeLength(string? value) => value?.Length;

    public static string PickByNullability(string value) => "strict:" + value;

    public static string? PickByNullability(object? value) => value == null ? null : "obj:" + value;

    public static void TakeNonNullObj(object value) { }
}

public static class StringExtensions
{
    public static string Describe<T>([AllowNull] this T value) => value == null ? "nil" : "val:" + value;

    public static string? MaybeSuffix(this string value) => null;

    [return: NotNullIfNotNull(nameof(self))]
    public static string? ConditionalEcho(this string? self) => self == null ? null : "echo:" + self;
}

public sealed class PlainHolder
{
    public static string LastTag = "";

    private readonly string _tag;

    public int InstanceHits;

    public PlainHolder() => _tag = "";

    private PlainHolder(string tag) => _tag = tag;

    public static PlainHolder Make(string tag) => new PlainHolder(tag);

    public string? GetMaybe() => null;

    public string? MaybeTransform(string value) => value == "skip" ? null : "ok:" + value;

    public string? ReadRefMaybe(ref int value)
    {
        value += 10;
        return value > 10 ? "ref:" + value : null;
    }

    public string? ReadRefNullableString(ref string? value) => value;

    public string? PickByRef(ref int value, string text)
    {
        value += 1;
        return text == "skip" ? null : "str:" + value + ":" + text;
    }

    public string? PickByRef(ref int value, object obj)
    {
        value += 100;
        return "obj:" + value;
    }

    public void AcceptNonNull(string value) { }

    public void HandleInstanceNonNull(string value)
    {
        InstanceHits += value.Length;
        LastTag = _tag + ":" + value;
    }

    public string AcceptInstanceAllowNull([AllowNull] string value) => value ?? "<inst-allow-null>";
}

public class BaseHandler
{
    public int BaseHits;

    public int VirtualHits;

    public void HandleBase(string value) => BaseHits += value.Length;

    public virtual void HandleVirtual(string value) => VirtualHits += value.Length;
}

public sealed class DerivedHandler : BaseHandler
{
    public override void HandleVirtual(string value) => VirtualHits += 100 + value.Length;
}

public interface IHandler
{
    void Handle(string value);
}

public sealed class InterfaceHandler : IHandler
{
    public int Hits;

    public void Handle(string value) => Hits += value.Length;
}

public sealed class AlphaReceiver { }

public sealed class BetaReceiver { }

public sealed class VoidByRefOverloads
{
    public void Apply(ref int value, object obj) => value += obj.ToString()!.Length;

    public void Apply(int value, System.IComparable comparable) { }

    public void Apply(int value, System.ICloneable cloneable) { }
}

public static class ByRefReceiverExtensions
{
    public static string? ReadRefExt(this AlphaReceiver receiver, ref int value)
    {
        value += 1;
        return value > 0 ? "alpha:" + value : null;
    }

    public static string? ReadRefExt(this BetaReceiver receiver, ref int value)
    {
        value += 100;
        return "beta:" + value;
    }

    public static List<T> WrapExt<T>(this AlphaReceiver receiver, T value) => new List<T> { value };
}

public class ReimplBase : IHandler
{
    public int ClassHits;

    public virtual void Handle(string value) => ClassHits += value.Length;
}

public sealed class ReimplDerived : ReimplBase, IHandler
{
    public int ExplicitHits;

    public override void Handle(string value) => ClassHits += value.Length;

    void IHandler.Handle(string value) => ExplicitHits += value.Length;
}

public interface IFoo
{
    void Handle(string value);
}

public interface IBar
{
    void Handle(string value);
}

public sealed class SealedDual : IFoo, IBar
{
    public int PublicHits;

    public int BarHits;

    public void Handle(string value) => PublicHits += value.Length;

    void IBar.Handle(string value) => BarHits += value.Length;
}

public sealed class SharedDual : IFoo, IBar
{
    public int Hits;

    public void Handle(string value) => Hits += value.Length;
}

public sealed class ExplicitDual : IFoo, IBar
{
    public int FooHits;

    public int BarHits;

    void IFoo.Handle(string value) => FooHits += value.Length;

    void IBar.Handle(string value) => BarHits += value.Length;
}

public class ProtectedBase
{
    public int ProtectedHits;

    public static int ProtectedStaticHits;

    protected void HandleProtected(string value) => ProtectedHits += value.Length;

    protected static void HandleProtectedStatic(string value) => ProtectedStaticHits += value.Length;
}

public sealed class Mapper<T>
{
    private readonly T _value;

    public Mapper(T value) => _value = value;

    public R Map<R>(Func<T, R> f) => f(_value);

    public static R StaticMap<R>(T value, Func<T, R> f) => f(value);
}

public sealed class Box<T>
{
    private T _value;

    public Box(T value) => _value = value;

    public T Get() => _value;

    public void Take(T value) => _value = value;

    public void TakeList(List<T> value) { }

    public static T Make(T value) => value;
}
`

        private const ObliviousProducerSource string = `#nullable disable
using System;
using System.Collections.Generic;

namespace ObliviousNonGenericControl;

public sealed class ObliviousMapper<T>
{
    public static R StaticMap<R>(T value, Func<T, R> f) => f(value);
}

public delegate string LegacyEchoDelegate(string value);

public delegate string LegacyAllowNullDelegate(string value);

public delegate void LegacyEventHandler(string value);

public static class LegacyEventSource
{
    public static event LegacyEventHandler OnText;

    public static void Raise(string value) => OnText?.Invoke(value);
}

public sealed class LegacyEventInstance
{
    public event LegacyEventHandler OnText;

    public void Raise(string value) => OnText?.Invoke(value);
}

public static class LegacyApi
{
    public static string ObliviousEcho(string value) => value;

    public static string ObliviousEchoObj(object value) => value?.ToString() == "RETURN_NULL" ? null : "obj:" + value;

    public static string ObliviousNull(string value) => null;

    public static List<string> GetLegacyList() => new List<string> { "legacy" };
}

public static class LegacyExtensions
{
    public static string Legacy<T>(this T value) => null;

    public static string LegacyNonNull<T>(this T value) => "ok:" + value;

    public static string LegacyExtObj(this string receiver, object value) => value == null ? null : receiver + ":" + value;
}

public sealed class LegacyHolder
{
    public string GetNull() => null;

    public string GetOk() => "inst-ok";

    public string EchoObj(object value) => value?.ToString() == "RETURN_NULL" ? null : "inst-obj:" + value;

    public string EchoTwoObj(object a, object b) => a == null || b == null ? null : "two:" + a + ":" + b;

    public string ReadRef(ref int value)
    {
        value += 10;
        return value > 0 ? "ref:" + value : null;
    }

    public int ReadInt(object x) => x == null ? 0 : 7;

    public string M1() => "1";
    public string M2() => "2";
    public string M3() => "3";
    public string M4() => "4";
    public string M5() => "5";
    public string M6() => "6";
    public string M7() => "7";
    public string M8() => "8";
    public string M9() => "9";
    public string M10() => "10";
    public string M11() => "11";
    public string M12() => "12";
}

public sealed class LegacyGenericHolder<T>
{
    private T _value;

    public LegacyGenericHolder(T value) => _value = value;

    public string Get() => "holder:" + _value;

    public string Read(ref T value) => value == null ? null : "gref:" + value;
}

public static class LegacyStaticBox<T>
{
    public static string Get() => typeof(T).Name;

    public static T GetValue() => (T)(object)"variant-ok";
}

public class LegacyStaticBase<T>
{
    public static string GetBase() => "base:" + typeof(T).Name;
}

public class LegacyStaticDerived<T> : LegacyStaticBase<T>
{
}

public sealed class LegacyFuncEvent
{
    public event System.Func<string> OnGet;

    public string Raise() => OnGet != null ? OnGet() : null;
}

public delegate string GenericRefHandler<T>(ref T value);

public sealed class LegacyGenericRefEvent<T>
{
    public event GenericRefHandler<T> OnRef;

    public string Raise(ref T value) => OnRef != null ? OnRef(ref value) : null;
}

public sealed class LegacyGenericPairEvent<A, B>
{
    public event System.Func<A, B, string> OnPair;

    public string Raise(A a, B b) => OnPair != null ? OnPair(a, b) : null;
}

public sealed class LegacyGenericEvent<T>
{
    public event System.Func<T, string> OnVal;

    public string Raise(T value) => OnVal != null ? OnVal(value) : null;
}

public class NestedOwnerBase
{
    protected static class Secret
    {
        public static string Get() => "secret-ok";

        public static string GetNull() => null;
    }
}

public class ObliviousProtectedBase
{
    protected string Echo(object value) => value?.ToString() == "RETURN_NULL" ? null : "echo:" + value;
}

public static class ObliviousActionExtensions
{
    public static string RunAction(this System.Action action)
    {
        action();
        return "ok";
    }
}
`

        private func CompileCSharpProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let compilation = CSharpCompilation.Create(
                "NonGenericNullabilityControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(EnabledProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libPath = Path.Combine(tempDir, "NonGenericNullabilityControl.dll")
            let emitResult = compilation.Emit(libPath)
            Assert.True(
                emitResult.Success,
                string.Join(Environment.NewLine, emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString()))
            )
            return libPath
        }

        private func CompileCSharpObliviousProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let compilation = CSharpCompilation.Create(
                "ObliviousNonGenericControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ObliviousProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let libPath = Path.Combine(tempDir, "ObliviousNonGenericControl.dll")
            let emitResult = compilation.Emit(libPath)
            Assert.True(
                emitResult.Success,
                string.Join(Environment.NewLine, emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString()))
            )
            return libPath
        }

        private func BuildRoslynReferences(libPath string) List[MetadataReference] {
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            return references
        }

        private func Compile(dir string, fileName string, source string, outPath string, extra ...string) string {
            let srcPath = Path.Combine(dir, fileName)
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/targetframework:net10.0"}
            args.AddRange(extra)
            for reference in TrustedPlatformAssemblies() {
                args.Add("/reference:" + reference)
            }
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return compileOut.ToString() + compileErr.ToString()
        }

        private func RunDotnet(assemblyPath string)(Exit int32, Output string) {
            let psi = ProcessStartInfo("dotnet", "\"$assemblyPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(assemblyPath) ?? "."
            }
            using let process = Process.Start(psi) ?? throw InvalidOperationException("could not start dotnet")
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(RunTimeout) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) {
                    // The process exited between the timeout and the kill.
                }
                return (-1, "timed out after ${RunTimeout / 1000}s.")
            }
            let output = StringBuilder()
            output.Append(stdout.GetAwaiter().GetResult())
            output.Append(stderr.GetAwaiter().GetResult())
            return (process.ExitCode, output.ToString())
        }

        private func SplitLines(output string) []string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Enumerable.Empty[string]()
            }
            return tpa.Split(Path.PathSeparator).Where(File.Exists)
        }
    }
}
