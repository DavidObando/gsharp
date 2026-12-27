// <copyright file="Issue5570SwitchCommonTypeOrderEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issue #5570: end-to-end compile, ILVerify, and runtime verification for order-independent switch common types.
open class Issue5570SwitchCommonTypeOrderEmitTests {
    @Fact
    func EndToEnd_NumericAndTuplePermutations_VerifyAndRunIdentically() {
        let source = `package Probe
import System

func S1(i int32) (string, int64) {
    let x = switch i {
        case 0: 1
        default: int64(2)
    }
    let boxed object = x
    return (boxed.GetType().FullName ?? "", x)
}

func S2(i int32) (string, int64) {
    let x = switch i {
        case 0: int64(2)
        default: 1
    }
    let boxed object = x
    return (boxed.GetType().FullName ?? "", x)
}

func T1(i int32) (string?, int64, string) {
    let t = switch i {
        case 0: (nil, 1)
        case 1: (nil, 2)
        default: ("x", int64(3))
    }
    let boxed object = t.Item2
    return (t.Item1, t.Item2, boxed.GetType().FullName ?? "")
}

func T2(i int32) (string?, int64, string) {
    let t = switch i {
        case 0: ("x", int64(3))
        case 1: (nil, 1)
        default: (nil, 2)
    }
    let boxed object = t.Item2
    return (t.Item1, t.Item2, boxed.GetType().FullName ?? "")
}

func WithThrow(i int32) int64 {
    let x = switch i {
        case 0: throw InvalidOperationException("boom")
        case 1: 10
        default: int64(20)
    }
    return x
}

func Main() {
    let a = S1(0)
    let b = S1(1)
    let c = S2(0)
    let d = S2(1)
    Console.WriteLine("scalar ${a.Item1}:${a.Item2} ${b.Item1}:${b.Item2} ${c.Item1}:${c.Item2} ${d.Item1}:${d.Item2}")
    let t1a = T1(0)
    let t1c = T1(2)
    let t2a = T2(0)
    let t2b = T2(1)
    Console.WriteLine("tuple ${t1a.Item1 == nil}:${t1a.Item2}:${t1a.Item3} ${t1c.Item1}:${t1c.Item2}:${t1c.Item3} ${t2a.Item1}:${t2a.Item2}:${t2a.Item3} ${t2b.Item1 == nil}:${t2b.Item2}:${t2b.Item3}")
    Console.WriteLine("throw ${WithThrow(1)} ${WithThrow(2)}")
}`
        let output = CompileVerifyAndRun(source)
        Assert.Contains("scalar System.Int64:1 System.Int64:2 System.Int64:2 System.Int64:1", output)
        Assert.Contains("tuple True:1:System.Int64 x:3:System.Int64 x:3:System.Int64 True:1:System.Int64", output)
        Assert.Contains("throw 10 20", output)
    }

    @Fact
    func EndToEnd_SubInterfaceInheritedInterfaceAndInterfaceArms_VerifyAndDispatchInBothOrders() {
        let source = `package Probe
import System

interface IBase { func BaseM() int32; }
interface ISub : IBase { func SubM() int32; }
class BaseFirstSub : IBase, ISub {
    public func BaseM() int32 -> 10
    public func SubM() int32 -> 11
}
class SubOnly : ISub {
    public func BaseM() int32 -> 20
    public func SubM() int32 -> 21
}

interface ICommon { func Common() int32; }
open class Base1 : ICommon {
    public func Common() int32 -> 31
}
class Derived1 : Base1 { }
open class Base2 : ICommon {
    public func Common() int32 -> 32
}
class Derived2 : Base2 { }

interface IRoot { func Root() int32; }
interface IDiamondLeft : IRoot { func DL() int32; }
interface IDiamondRight : IRoot { func DR() int32; }
class OnlyLeft : IDiamondLeft {
    public func Root() int32 -> 41
    public func DL() int32 -> 42
}
class OnlyRight : IDiamondRight {
    public func Root() int32 -> 51
    public func DR() int32 -> 52
}

func SubAB(i int32) int32 {
    let x = switch i {
        case 0: BaseFirstSub()
        default: SubOnly()
    }
    return x.SubM()
}

func SubBA(i int32) int32 {
    let x = switch i {
        case 0: SubOnly()
        default: BaseFirstSub()
    }
    return x.SubM()
}

func InheritedAB(i int32) int32 {
    let x = switch i {
        case 0: Derived1()
        default: Derived2()
    }
    return x.Common()
}

func InheritedBA(i int32) int32 {
    let x = switch i {
        case 0: Derived2()
        default: Derived1()
    }
    return x.Common()
}

func IfaceArmsAB(i int32, l IDiamondLeft, r IDiamondRight) int32 {
    let x = switch i {
        case 0: l
        default: r
    }
    return x.Root()
}

func IfaceArmsBA(i int32, l IDiamondLeft, r IDiamondRight) int32 {
    let x = switch i {
        case 0: r
        default: l
    }
    return x.Root()
}

func Main() {
    Console.WriteLine("sub ${SubAB(0)} ${SubAB(1)} ${SubBA(0)} ${SubBA(1)}")
    Console.WriteLine("inh ${InheritedAB(0)} ${InheritedAB(1)} ${InheritedBA(0)} ${InheritedBA(1)}")
    let l IDiamondLeft = OnlyLeft()
    let r IDiamondRight = OnlyRight()
    Console.WriteLine("iface ${IfaceArmsAB(0, l, r)} ${IfaceArmsAB(1, l, r)} ${IfaceArmsBA(0, l, r)} ${IfaceArmsBA(1, l, r)}")
}`
        let output = CompileVerifyAndRun(source)
        Assert.Contains("sub 11 21 21 11", output)
        Assert.Contains("inh 31 32 32 31", output)
        Assert.Contains("iface 41 51 51 41", output)
    }

    @Theory
    @InlineData("case 0: A()\n default: B()")
    @InlineData("case 0: B()\n default: A()")
    func EndToEnd_IncomparableCommonInterfaces_UntargetedRejectsWithGS0179(arms string) {
        let source = `package Probe

interface ILeft { func Left() int32; }
interface IRight { func Right() int32; }
class A : ILeft, IRight {
    public func Left() int32 -> 1
    public func Right() int32 -> 2
}
class B : IRight, ILeft {
    public func Left() int32 -> 3
    public func Right() int32 -> 4
}

func Main() {
    let x = switch 0 {
        ` + arms + `
    }
}`
        let (exit, output) = CompileOnly(source)
        Assert.NotEqual(0, exit)
        Assert.Contains("GS0179", output, StringComparison.Ordinal)
    }

    @Fact
    func EndToEnd_IncomparableCommonInterfaces_ExplicitTargetVerifiesAndRunsInBothOrders() {
        let source = `package Probe
import System

interface ILeft { func Left() int32; }
interface IRight { func Right() int32; }
class A : ILeft, IRight {
    public func Left() int32 -> 1
    public func Right() int32 -> 2
}
class B : IRight, ILeft {
    public func Left() int32 -> 3
    public func Right() int32 -> 4
}

func Main() {
    let ab ILeft = switch 0 { case 0: A() default: B() }
    let ba ILeft = switch 1 { case 0: B() default: A() }
    let r1 IRight = switch 0 { case 0: A() default: B() }
    let r2 IRight = switch 0 { case 0: B() default: A() }
    Console.WriteLine("${ab.Left()} ${ba.Left()} ${r1.Right()} ${r2.Right()}")
}`
        let output = CompileVerifyAndRun(source)
        Assert.Equal("1 1 2 4${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_PlatformAndNullableJoins_OrderIndependent() {
        let tempDir = Directory.CreateTempSubdirectory("gs_5570_platform_").FullName
        try {
            let libPath = EmitObliviousLibrary(tempDir)
            let source = `package Probe
import System
import Issue5570.Oblivious.Library

func TakeNonNull(s string) string -> s

func Main() {
    let p1 = switch 0 { case 0: Ob.Text default: "ok" }
    let p2 = switch 1 { case 0: "ok" default: Ob.Text }
    let n1 = switch 0 { case 0: Ob.Text case 1: nil default: "ok" }
    let n2 = switch 1 { case 0: "ok" case 1: Ob.Text default: nil }
    let q1 = switch 0 { case 0: Ob.Text default: default(string?) }
    let q2 = switch 1 { case 0: default(string?) default: Ob.Text }
    let t1 = switch 0 { case 0: (Ob.Text, 1) default: ("ok", 2) }
    let t2 = switch 1 { case 0: ("ok", 2) default: (Ob.Text, 1) }
    let tw1 = switch 0 { case 0: (Ob.Text, 1) default: ("ok", int64(2)) }
    let tw2 = switch 1 { case 0: ("ok", int64(2)) default: (Ob.Text, 1) }
    let nested1 = switch 0 { case 0: (inner: (a: Ob.Text, b: 1), left: 3) default: (inner: (a: "ok", b: int64(2)), right: 4) }
    let nested2 = switch 1 { case 0: (inner: (a: "ok", b: int64(2)), right: 4) default: (inner: (a: Ob.Text, b: 1), left: 3) }
    Console.WriteLine("${TakeNonNull(p1)} ${TakeNonNull(p2)} ${TakeNonNull(n1)} ${TakeNonNull(n2)} ${q1 ?? "nil"} ${q2 ?? "nil"}")
    Console.WriteLine("${TakeNonNull(t1.Item1)}:${t1.Item2} ${TakeNonNull(t2.Item1)}:${t2.Item2} ${TakeNonNull(tw1.Item1)}:${tw1.Item2} ${TakeNonNull(tw2.Item1)}:${tw2.Item2} ${TakeNonNull(nested1.inner.a)}:${nested1.inner.b} ${TakeNonNull(nested2.inner.a)}:${nested2.inner.b}")
}`
            let output = CompileVerifyAndRun(source, extraRef: libPath)
            Assert.Contains("ob ob ob ob ob ob", output)
            Assert.Contains("ob:1 ob:1 ob:1 ob:1 ob:1 ob:1", output)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func EndToEnd_EquivalentTuplesNestedNamesAndCallables_VerifyAndRunInBothOrders() {
        let source = `package Probe
import System
import System.Collections.Generic

func MapTupleAB(i int32, m map[string, int32], d Dictionary[string, int32]) int32 {
    let x = switch i {
        case 0: (m, 1)
        default: (d, 2)
    }
    return x.Item1["k"] + x.Item2
}

func MapTupleBA(i int32, m map[string, int32], d Dictionary[string, int32]) int32 {
    let x = switch i {
        case 0: (d, 2)
        default: (m, 1)
    }
    return x.Item1["k"] + x.Item2
}

func DefaultLambdaAB(i int32) int32 {
    let a = (x int32 = 1) -> x
    let b = (x int32 = 1) -> x + 10
    let f = switch i {
        case 0: a
        default: b
    }
    return f() + f(5)
}

func DefaultLambdaBA(i int32) int32 {
    let a = (x int32 = 1) -> x
    let b = (x int32 = 1) -> x + 10
    let f = switch i {
        case 0: b
        default: a
    }
    return f() + f(5)
}

func ContravariantRefAB(i int32) int32 {
    let f = switch i {
        case 0: (in n int32, x object) -> n + 1
        default: (in n int32, x string) -> n + x.Length
    }
    return f(4, "ef")
}

func ContravariantRefBA(i int32) int32 {
    let f = switch i {
        case 0: (in n int32, x string) -> n + x.Length
        default: (in n int32, x object) -> n + 1
    }
    return f(4, "ef")
}

func NestedTupleAB(i int32) int32 {
    let x = switch i {
        case 0: (inner: (a: 1, b: 2), left: 3)
        default: (inner: (a: 4, b: 5), right: 6)
    }
    return x.inner.a * 100 + x.inner.b * 10 + x.Item2
}

func NestedTupleBA(i int32) int32 {
    let x = switch i {
        case 0: (inner: (a: 4, b: 5), right: 6)
        default: (inner: (a: 1, b: 2), left: 3)
    }
    return x.inner.a * 100 + x.inner.b * 10 + x.Item2
}

func CallableTupleAB(i int32) int32 {
    let f = switch i {
        case 0: (x int32 = 0) -> (keep: x, left: 1)
        default: (x int32 = 0) -> (keep: x, right: 2)
    }
    return f().keep * 10 + f(5).keep + f().Item2
}

func CallableTupleBA(i int32) int32 {
    let f = switch i {
        case 0: (x int32 = 0) -> (keep: x, right: 2)
        default: (x int32 = 0) -> (keep: x, left: 1)
    }
    return f().keep * 10 + f(5).keep + f().Item2
}

func SwappedParamsAB(i int32) int32 {
    let f = switch i {
        case 0: (a int32 = 1, b int32 = 2) -> a + b
        default: (b int32 = 1, a int32 = 2) -> a + b
    }
    return f(b: 3)
}

func SwappedParamsBA(i int32) int32 {
    let f = switch i {
        case 0: (b int32 = 1, a int32 = 2) -> a + b
        default: (a int32 = 1, b int32 = 2) -> a + b
    }
    return f(b: 3)
}

func Main() {
    let m = map[string, int32]{"k": 10}
    let d = Dictionary[string, int32]()
    d["k"] = 20
    Console.WriteLine("map ${MapTupleAB(0, m, d)} ${MapTupleAB(1, m, d)} ${MapTupleBA(0, m, d)} ${MapTupleBA(1, m, d)}")
    Console.WriteLine("def ${DefaultLambdaAB(0)} ${DefaultLambdaAB(1)} ${DefaultLambdaBA(0)} ${DefaultLambdaBA(1)}")
    Console.WriteLine("ref ${ContravariantRefAB(0)} ${ContravariantRefAB(1)} ${ContravariantRefBA(0)} ${ContravariantRefBA(1)}")
    Console.WriteLine("nest ${NestedTupleAB(0)} ${NestedTupleAB(1)} ${NestedTupleBA(0)} ${NestedTupleBA(1)}")
    Console.WriteLine("ctup ${CallableTupleAB(0)} ${CallableTupleAB(1)} ${CallableTupleBA(0)} ${CallableTupleBA(1)}")
    Console.WriteLine("swap ${SwappedParamsAB(0)} ${SwappedParamsAB(1)} ${SwappedParamsBA(0)} ${SwappedParamsBA(1)}")
}`
        let output = CompileVerifyAndRun(source)
        Assert.Contains("map 11 22 22 11", output)
        Assert.Contains("def 6 26 26 6", output)
        Assert.Contains("ref 5 6 6 5", output)
        Assert.Contains("nest 123 456 456 123", output)
        Assert.Contains("ctup 6 7 7 6", output)
        Assert.Contains("swap 4 4 4 4", output)
    }

    @Fact
    func EndToEnd_SameShapeSiblingUnionCases_KeepEachArmValueInAllForms() {
        // Issue #6663: each arm keeps its own case at run time instead of being projected into its sibling.
        let source = `package Probe
import System

enum Reply {
    Request(Value int32);
    Response(Value int32)
}

enum Wide {
    Small(Value int32);
    Big(Value int64)
}

interface ICommon { }
data class Target(Value int32) : ICommon
data class Source(Value int32, Extra int32) : ICommon {
    shared {
        public func operator implicit(s Source) Target -> Target(s.Value + 100)
    }
}

interface ILhs { }
interface IRhs { }
data class Narrow(Value int32) : ILhs, IRhs
data class Broad(Value int64) : ILhs, IRhs

func Name(r object) string -> r.GetType().Name

func TargetedSwitch(i int32) ILhs {
    let r ILhs = switch i {
        case 0: Narrow(1)
        default: Broad(2)
    }
    return r
}

func TargetedIf(i int32) ILhs {
    let r ILhs = if i == 0 { Narrow(1) } else { Broad(2) }
    return r
}

func TargetedCond(i int32) ILhs {
    let r ILhs = i == 0 ? Broad(2) : Narrow(1)
    return r
}

func WideIf(i int32) Wide {
    let r = if i == 0 { Small(1) } else { Big(2) }
    return r
}

func WideCond(i int32) Wide {
    let r = i == 0 ? Big(2) : Small(1)
    return r
}

func TupleAB(i int32) Reply {
    let t = i == 0 ? (Request(1), 0) : (Response(2), 0)
    return t.Item1
}

func TupleBA(i int32) Reply {
    let t = i == 0 ? (Response(2), 0) : (Request(1), 0)
    return t.Item1
}

func OperatorSwitch(i int32) int32 {
    let r = switch i {
        case 0: Source(1, 2)
        default: Target(3)
    }
    return r.Value
}

func SwitchAB(i int32) Reply {
    let r = switch i {
        case 0: Request(1)
        default: Response(2)
    }
    return r
}

func SwitchBA(i int32) Reply {
    let r = switch i {
        case 0: Response(2)
        default: Request(1)
    }
    return r
}

func IfAB(i int32) Reply {
    let r = if i == 0 { Request(1) } else { Response(2) }
    return r
}

func CondBA(i int32) Reply {
    let r = i == 0 ? Response(2) : Request(1)
    return r
}

func Main() {
    Console.WriteLine("switch ${Name(SwitchAB(0))} ${Name(SwitchAB(1))} ${Name(SwitchBA(0))} ${Name(SwitchBA(1))}")
    Console.WriteLine("if ${Name(IfAB(0))} ${Name(IfAB(1))} ${Name(CondBA(0))} ${Name(CondBA(1))}")
    Console.WriteLine("wide ${Name(WideIf(0))} ${Name(WideIf(1))} ${Name(WideCond(0))} ${Name(WideCond(1))}")
    Console.WriteLine("tuple ${Name(TupleAB(0))} ${Name(TupleAB(1))} ${Name(TupleBA(0))} ${Name(TupleBA(1))}")
    Console.WriteLine("operator ${OperatorSwitch(0)} ${OperatorSwitch(1)}")
    Console.WriteLine("targeted ${Name(TargetedSwitch(0))} ${Name(TargetedSwitch(1))} ${Name(TargetedIf(0))} ${Name(TargetedIf(1))} ${Name(TargetedCond(0))} ${Name(TargetedCond(1))}")
}`
        let output = CompileVerifyAndRun(source)
        Assert.Contains("switch Request Response Response Request", output)
        Assert.Contains("if Request Response Response Request", output)
        Assert.Contains("wide Small Big Big Small", output)
        Assert.Contains("tuple Request Response Response Request", output)
        Assert.Contains("operator 101 3", output)
        Assert.Contains("targeted Narrow Broad Narrow Broad Broad Narrow", output)
    }

    shared {
        private func CompileOnly(source string)(int32, string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_5570_err_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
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
                return (compileExit, "$stdoutWriter" + "\n" + "$stderrWriter")
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func CompileVerifyAndRun(source string, extraRef string? = nil) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_5570_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = if extraRef != nil {
                    []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", "/r:" + extraRef, srcPath}
                } else {
                    []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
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
                Assert.True(compileExit == 0, "gsc failed:\n$stdoutWriter\n$stderrWriter")
                if extraRef != nil {
                    let copiedRef = Path.Combine(tempDir, Path.GetFileName(extraRef))
                    File.Copy(extraRef, copiedRef, overwrite: true)
                    IlVerifier.Verify(dllPath, additionalReferences: []string{copiedRef})
                } else {
                    IlVerifier.Verify(dllPath)
                }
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
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                Assert.True(proc.ExitCode == 0, "exited ${proc.ExitCode}\n$stdout\n$stderr")
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func EmitObliviousLibrary(directory string) string {
            const source = `namespace Issue5570.Oblivious.Library;

public static class Ob
{
    public static string Text = "ob";
}`
            let references = (
                (AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string)?.Split(Path.PathSeparator) ??
                    Array.Empty[string]()
            )
                .Where((path string) -> path.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
                .Select((path string) -> MetadataReference.CreateFromFile(path))
                .ToImmutableArray()
            let compilation = CSharpCompilation.Create(
                "Issue5570.Oblivious.Library",
                []SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            let path = Path.Combine(directory, "Issue5570.Oblivious.Library.dll")
            let result = compilation.Emit(path)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            return path
        }
    }
}
