// <copyright file="Issue1521NestedTypeInGenericEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #1521 — a type declared as a nested type inside a <b>generic</b> user
/// type (`struct Tag` inside `struct Box[T any]`) emitted
/// unverifiable IL. Referencing/constructing the nested type from a
/// <em>constructed</em> context (e.g. `b.MakeTag().Name` where
/// `b : Box[int32]`) parented the member reference at the <b>open</b>
/// self-instantiation `Box`1+Tag`1<!0>` instead of the constructed
/// `Box`1+Tag`1<int32>`, so ilverify reported
/// `StackUnexpected` and the runtime threw a type-load error.
///
/// The fix threads the enclosing construction's type arguments onto the nested
/// type as (cref:GSharp.Core.CodeAnalysis.Symbols.StructSymbol.EnclosingTypeArguments):
/// from a constructed context the nested reference/slot encodes the concrete
/// enclosing arguments (`<int32>`); from within the enclosing
/// generic's own members it stays the open self-instantiation
/// (`<!0>`). The same threading is applied by the binder both for a
/// nested type surfaced from a constructed enclosing member (return of
/// `Box[int32].MakeTag()`) and for an external per-segment nested
/// type-clause (`Box[int32].Tag`, issue #1506 syntax), so the two
/// representations are reference-equal and interconvertible.
///
/// Each test uses a UNIQUE package/type name because the in-process
/// `FunctionTypeSymbol` cache is name-keyed and not cleared between tests.
open class Issue1521NestedTypeInGenericEmitTests {
    @Fact
    func EndToEnd_BaseRepro_NestedStructInSingleParamGeneric_VerifiesAndRuns() {
        // The exact issue repro: `b.MakeTag().Name` (nested type surfaced from a
        // constructed enclosing member) PLUS the external `Box[int32].Tag`
        // per-segment type-clause used in local/parameter positions.
        const source = `package Issue1521BaseRepro
import System

struct Issue1521Box[T any] {
    var Value T
    struct TagBase { var Name string }
    func MakeTag() TagBase { return TagBase{Name: "hi"} }
}

func Issue1521GrabBase(t Issue1521Box[int32].TagBase) string { return t.Name }

func Main() {
    var b = Issue1521Box[int32]{Value: 5}
    System.Console.WriteLine(b.MakeTag().Name)
    var t Issue1521Box[int32].TagBase = b.MakeTag()
    System.Console.WriteLine(Issue1521GrabBase(t))
}`
        let output = CompileAndRun(source)
        Assert.Equal("hi${Environment.NewLine}hi${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_MultiArity_NestedStructInTwoParamGeneric_VerifiesAndRuns() {
        // Generalization: a nested type of a MULTI-parameter generic must thread
        // the full flattened enclosing vector (`Pair`2+Tag`2<int32, string>`),
        // both internally (return of MakeTag) and externally (type-clause).
        const source = `package Issue1521MultiArity
import System

struct Issue1521Pair[K any, V any] {
    var A K
    var B V
    struct TagPair { var Name string }
    func MakeTag() TagPair { return TagPair{Name: "pair"} }
}

func Issue1521GrabPair(t Issue1521Pair[int32, string].TagPair) string { return t.Name }

func Main() {
    var p = Issue1521Pair[int32, string]{A: 1, B: "x"}
    System.Console.WriteLine(p.MakeTag().Name)
    var t Issue1521Pair[int32, string].TagPair = p.MakeTag()
    System.Console.WriteLine(Issue1521GrabPair(t))
}`
        let output = CompileAndRun(source)
        Assert.Equal("pair${Environment.NewLine}pair${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_NestedTypeAsFieldParamReturnLocal_VerifiesAndRuns() {
        // Generalization: the nested type used as a FIELD of the enclosing
        // generic, a PARAMETER and LOCAL of its members, and a RETURN — every
        // signature/slot position that previously risked encoding `<!0>` in a
        // constructed context.
        const source = `package Issue1521FieldParamLocal
import System

struct Issue1521BoxFPL[T any] {
    var Value T
    struct TagFPL { var Name string }
    var Marker TagFPL
    func Init() { Marker = TagFPL{Name: "field"} }
    func Combine(a TagFPL) string {
        var local TagFPL = a
        return local.Name
    }
    func MakeTag() TagFPL { return TagFPL{Name: "ret"} }
}

func Main() {
    var b = Issue1521BoxFPL[int32]{Value: 5}
    b.Init()
    System.Console.WriteLine(b.Combine(b.Marker))
    System.Console.WriteLine(b.MakeTag().Name)
}`
        let output = CompileAndRun(source)
        Assert.Equal("field${Environment.NewLine}ret${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_NestedMemberUsesOuterTypeParameter_VerifiesAndRuns() {
        // Generalization: the nested type's OWN member references the enclosing
        // type parameter (`TagT.V : T`). On a constructed context this must
        // surface `T` as `int32` (both in the field signature and in the
        // `newobj`/field-access token), which is impossible with the open
        // `<!0>` self-instantiation.
        const source = `package Issue1521OuterTypeParam
import System

struct Issue1521BoxT[T any] {
    var Value T
    struct TagT { var V T }
    func MakeTag() TagT { return TagT{V: Value} }
}

func Main() {
    var b = Issue1521BoxT[int32]{Value: 7}
    System.Console.WriteLine(b.MakeTag().V)
}`
        let output = CompileAndRun(source)
        Assert.Equal("7${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_NestedEnumInGeneric_VerifiesAndRuns() {
        // Generalization: a nested ENUM inside a generic (a non-generic nested
        // type) must reference/emit cleanly from a constructed context.
        const source = `package Issue1521NestedEnum
import System

struct Issue1521BoxEnum[T any] {
    var Value T
    enum KindEnum { A, B, C }
    func MakeKind() KindEnum { return KindEnum.B }
}

func Main() {
    var b = Issue1521BoxEnum[int32]{Value: 5}
    System.Console.WriteLine(b.MakeKind().ToString())
}`
        let output = CompileAndRun(source)
        Assert.Equal("B${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_NestedInterfaceInGeneric_VerifiesAndRuns() {
        // Generalization: a nested INTERFACE and a nested struct implementing it
        // inside a generic must reference/emit cleanly from a constructed
        // context.
        const source = `package Issue1521NestedInterface
import System

struct Issue1521BoxIface[T any] {
    var Value T
    interface GreeterIface { func Greet() string; }
    struct ImplIface : GreeterIface { func Greet() string { return "hello" } }
    func MakeGreeter() GreeterIface { return ImplIface{} }
}

func Main() {
    var b = Issue1521BoxIface[int32]{Value: 5}
    var g = b.MakeGreeter()
    System.Console.WriteLine(g.Greet())
}`
        let output = CompileAndRun(source)
        Assert.Equal("hello${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_NonGenericNestedControl_StillVerifiesAndRuns() {
        // Control: the SAME nested-type shape inside a NON-generic enclosing type
        // verified clean before the fix and must remain clean after it.
        const source = `package Issue1521NonGenericControl
import System

struct Issue1521Outer {
    struct TagCtl { var Name string }
    func Make() TagCtl { return TagCtl{Name: "ctl"} }
}

func Main() {
    var o = Issue1521Outer{}
    System.Console.WriteLine(o.Make().Name)
    var t Issue1521Outer.TagCtl = o.Make()
    System.Console.WriteLine(t.Name)
}`
        let output = CompileAndRun(source)
        Assert.Equal("ctl${Environment.NewLine}ctl${Environment.NewLine}", output)
    }

    @Fact
    func Issue4774_UnclosedGenericEnclosingNestedStruct_RejectedAtBindWhileConstructedOwnerRuns() {
        const invalidSource = `package UnqualifiedNested4774
import System
class Outer[T] {
    public struct Inner(Value int32) {
        private var Seed int32 = 5
        public func Read() int32 -> Seed
    }
}
func Main() {
    let item = Inner{Value: 7}
    Console.WriteLine(item.Read())
}`
        let tempDir = Directory.CreateTempSubdirectory("gs_4774_neg_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let dllPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, invalidSource)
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
            let combined = stdoutWriter.ToString() + stderrWriter.ToString()
            Assert.NotEqual(0, compileExit)
            Assert.False(File.Exists(dllPath))
            Assert.Contains("error GS0157: Cannot find type Inner", combined, StringComparison.Ordinal)
            Assert.Contains("(10,16,10,21)", combined, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }

        const validSource = `package QualifiedNested4774
import System
import System.Reflection
@Attribute
class TypeTagAttribute(First Type, Second Type) { }
class Outer[T] {
    public struct Inner(Value int32) {
        private var Seed int32 = 5
        public func Read() int32 -> Seed + Value
    }
    public class Middle[U] {
        public struct Leaf(Value int32) {
            public func Read() int32 -> Value
        }
    }
    public interface IPlain {
        prop Tag T { get; }
        func ReadPlain(seed T) T;
        func EchoInner(x Inner) Inner;
    }
    public interface IMarker {
        func Code() int32;
    }
    public interface IGeneric[U] : IComparable[U] {
        func ReadGeneric(seed T, suffix U) string;
    }
    public enum Kind { A, B }
    public func EchoIface(x IPlain) Outer[T].IPlain -> x
    public func UseMiddleLeaf(leaf Middle[string].Leaf) int32 {
        let localLeaf = Middle[string].Leaf{Value: 3}
        return leaf.Read() + localLeaf.Read()
    }
    public func ReadScoped() int32 {
        let scopedItem = Inner{Value: 4}
        return scopedItem.Read()
    }
}
class Left {
    public class Item { }
}
class Right {
    public class Item { }
}
@TypeTag(typeof(Outer.Kind), typeof(Kind))
class EnumOpenTagHolder { }
@TypeTag(typeof(Outer[string].IPlain), typeof(Outer[string].IGeneric[int32]))
class PlainImpl : Outer[string].IPlain, Outer[string].IGeneric[int32], Outer[string].IGeneric[PlainImpl], Outer[string].IMarker, Outer[int32].IMarker, Outer[Left.Item].IMarker, Outer[Right.Item].IMarker, Outer[in chan[int32]].IMarker, Outer[out chan[int32]].IMarker, Outer[(Left.Item) -> void].IMarker, Outer[(Right.Item) -> void].IMarker {
    public prop Tag string -> "tag"
    public func ReadPlain(seed string) string -> seed + ":" + Tag + ":21"
    public func EchoInner(x Outer[string].Inner) Outer[string].Inner -> x
    public func ReadGeneric(seed string, suffix int32) string -> seed + ":" + suffix.ToString()
    public func ReadGeneric(seed string, suffix PlainImpl) string -> seed + ":" + suffix.Tag
    public func CompareTo(other int32) int32 -> other
    public func CompareTo(other PlainImpl?) int32 -> 0
    private func (Outer[string].IMarker) Code() int32 -> 101
    private func (Outer[int32].IMarker) Code() int32 -> 202
    private func (Outer[Left.Item].IMarker) Code() int32 -> 303
    private func (Outer[Right.Item].IMarker) Code() int32 -> 404
    private func (Outer[in chan[int32]].IMarker) Code() int32 -> 505
    private func (Outer[out chan[int32]].IMarker) Code() int32 -> 606
    private func (Outer[(Left.Item) -> void].IMarker) Code() int32 -> 707
    private func (Outer[(Right.Item) -> void].IMarker) Code() int32 -> 808
}
func UseSelfRef[T Outer[string].IGeneric[T]](x T) string -> x.ReadGeneric("self", x)
class SelfOwnerImpl : Outer[SelfOwnerImpl].IPlain, Outer[SelfOwnerImpl].IGeneric[SelfOwnerImpl] {
    public prop Tag SelfOwnerImpl -> this
    public func ReadPlain(seed SelfOwnerImpl) SelfOwnerImpl -> seed
    public func EchoInner(x Outer[SelfOwnerImpl].Inner) Outer[SelfOwnerImpl].Inner -> x
    public func ReadGeneric(seed SelfOwnerImpl, suffix SelfOwnerImpl) string -> "self-enclosing"
    public func CompareTo(other SelfOwnerImpl?) int32 -> 0
}
func UseSelfEnclosing[T Outer[T].IGeneric[T]](x T) string -> x.ReadGeneric(x, x)
func UseSelfEnclosingPlain[T Outer[T].IPlain](x T) T -> x.ReadPlain(x)
func UsePlain(p Outer[string].IPlain, item Outer[string].Inner) string -> p.ReadPlain("p") + ":" + p.EchoInner(item).Read().ToString()
func UseGeneric(g Outer[string].IGeneric[int32]) string -> g.ReadGeneric("g", 8)
func UseMarkerString(m Outer[string].IMarker) int32 -> m.Code()
func UseMarkerInt(m Outer[int32].IMarker) int32 -> m.Code()
func UseMarkerLeft(m Outer[Left.Item].IMarker) int32 -> m.Code()
func UseMarkerRight(m Outer[Right.Item].IMarker) int32 -> m.Code()
func UseMarkerInChan(m Outer[in chan[int32]].IMarker) int32 -> m.Code()
func UseMarkerOutChan(m Outer[out chan[int32]].IMarker) int32 -> m.Code()
func UseMarkerLeftFn(m Outer[(Left.Item) -> void].IMarker) int32 -> m.Code()
func UseMarkerRightFn(m Outer[(Right.Item) -> void].IMarker) int32 -> m.Code()
func Main() {
    let item = Outer[string].Inner{Value: 7}
    let owner = Outer[string]{}
    let leaf = Outer[string].Middle[string].Leaf{Value: 4}
    let impl = PlainImpl{}
    let selfOwner = UseSelfEnclosingPlain(SelfOwnerImpl{})
    let tag = cast[TypeTagAttribute](typeof(PlainImpl).GetCustomAttributes(typeof(TypeTagAttribute), false)[0])
    let enumTag = cast[TypeTagAttribute](typeof(EnumOpenTagHolder).GetCustomAttributes(typeof(TypeTagAttribute), false)[0])
    let baseIface = typeof(Outer[string].IGeneric[int32]).GetInterfaces()[0]
    let strMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[string].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let intMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[int32].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let leftMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[QualifiedNested4774.Left.Item].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let rightMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[QualifiedNested4774.Right.Item].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let inChanMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[in chan[int32]].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let outChanMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[out chan[int32]].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let leftFnMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[(QualifiedNested4774.Left.Item) -> void].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    let rightFnMarkerMethod = typeof(PlainImpl).GetMethod("QualifiedNested4774.Outer[(QualifiedNested4774.Right.Item) -> void].IMarker.Code", BindingFlags.Instance | BindingFlags.NonPublic)
    Console.WriteLine(item.Read())
    Console.WriteLine(owner.ReadScoped() + owner.UseMiddleLeaf(leaf))
    Console.WriteLine(UsePlain(owner.EchoIface(impl), item))
    Console.WriteLine(UseGeneric(impl) + ":" + UseSelfRef(impl) + ":" + UseSelfEnclosing(selfOwner))
    Console.WriteLine(tag.First == typeof(Outer[string].IPlain) && tag.Second == typeof(Outer[string].IGeneric[int32]) && enumTag.First == typeof(Outer.Kind) && enumTag.Second == typeof(Kind) && enumTag.First.IsGenericTypeDefinition)
    Console.WriteLine(baseIface == typeof(IComparable[int32]))
    Console.WriteLine(UseMarkerString(impl).ToString() + ":" + UseMarkerInt(impl).ToString() + ":" + UseMarkerLeft(impl).ToString() + ":" + UseMarkerRight(impl).ToString() + ":" + UseMarkerInChan(impl).ToString() + ":" + UseMarkerOutChan(impl).ToString() + ":" + UseMarkerLeftFn(impl).ToString() + ":" + UseMarkerRightFn(impl).ToString() + ":" + (strMarkerMethod != nil && intMarkerMethod != nil && leftMarkerMethod != nil && rightMarkerMethod != nil && inChanMarkerMethod != nil && outChanMarkerMethod != nil && leftFnMarkerMethod != nil && rightFnMarkerMethod != nil && inChanMarkerMethod != outChanMarkerMethod && leftFnMarkerMethod != rightFnMarkerMethod).ToString())
}`
        let output = CompileAndRun(validSource)
        Assert.Equal(
            "12${Environment.NewLine}16${Environment.NewLine}p:tag:21:12${Environment.NewLine}g:8:self:tag:self-enclosing${Environment.NewLine}True${Environment.NewLine}True${Environment.NewLine}101:202:303:404:505:606:707:808:True${Environment.NewLine}",
            output
        )

        let nullableDir = Directory.CreateTempSubdirectory("gs_4774_null_").FullName
        try {
            let libSrc = Path.Combine(nullableDir, "lib.gs")
            let libDll = Path.Combine(nullableDir, "lib.dll")
            let libRefDll = Path.Combine(nullableDir, "lib.ref.dll")
            File.WriteAllText(libSrc, `package NullableNestedIface4774
public class Outer[T] {
    public interface IPlain {
        func Get() T;
        func Format(prefix string) string {
            let fn = (value T) -> prefix + ":" + (value?.ToString() ?? "nil")
            return fn(Get())
        }
    }
}
public class Api {
    shared {
        public func GetNullable(x Outer[string?].IPlain) Outer[string?].IPlain -> x
    }
}`)
            let libExit = Program.Main(
                []string{
                    "/out:" + libDll,
                    "/refout:" + libRefDll,
                    "/target:library",
                    "/targetframework:net10.0",
                    libSrc
                }
            )
            Assert.Equal(0, libExit)
            IlVerifier.Verify(libDll)
            IlVerifier.Verify(libRefDll)

            let consumerSrc = Path.Combine(nullableDir, "consumer.gs")
            let consumerDll = Path.Combine(nullableDir, "consumer.dll")
            File.WriteAllText(consumerSrc, `package NullableNestedIfaceConsumer4774
import NullableNestedIface4774
func Bad(x Outer[string?].IPlain) string -> Api.GetNullable(x).Get()`)
            using let outWriter = StringWriter()
            using let errWriter = StringWriter()
            let savedOut = Console.Out
            let savedErr = Console.Error
            Console.SetOut(outWriter)
            Console.SetError(errWriter)
            var consumerExit int32
            try {
                consumerExit = Program.Main(
                    []string{
                        "/out:" + consumerDll,
                        "/target:library",
                        "/targetframework:net10.0",
                        "/r:" + libDll,
                        consumerSrc
                    }
                )
            } finally {
                Console.SetOut(savedOut)
                Console.SetError(savedErr)
            }
            let consumerOutput = outWriter.ToString() + errWriter.ToString()
            Assert.NotEqual(0, consumerExit)
            Assert.Contains("GS0155", consumerOutput, StringComparison.Ordinal)
            Assert.Contains("string?", consumerOutput, StringComparison.Ordinal)
        } finally {
            try {
                Directory.Delete(nullableDir, recursive: true)
            } catch {
                /* The test result does not depend on removing the fixture files. */
            }
        }
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_1521_exe_").FullName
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
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
                IlVerifier.Verify(dllPath)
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
                Assert.True(proc.ExitCode == 0, (`exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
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
