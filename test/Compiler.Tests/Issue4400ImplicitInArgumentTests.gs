// <copyright file="Issue4400ImplicitInArgumentTests.cs" company="GSharp">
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
import System.Reflection
import System.Runtime.Loader
import System.Text
import Xunit

/// Issue #4400: an argument written WITHOUT `in` at an `in`
/// parameter — the normal C# idiom, and what cs2gs emits — is passed by
/// readonly reference exactly as C# does it: the address of an addressable
/// lvalue (local, parameter, field, array element), otherwise the address of
/// a readonly temp holding the value (a literal, a call result, an operator
/// result, or an lvalue that needed an implicit conversion first).
/// @remarks <b>The defect.</b> The member-call path (`this.In(9)`,
/// `base.In(9)`, a call inside a lambda) converted the argument as if the
/// parameter were by-value and handed the VALUE to the emitter, which pushed
/// it where the callee expected an address: ilverify `StackUnexpected
/// [found Int32][expected address of Int32]`, and
/// `InvalidProgramException` at run time. Every imported CLR method,
/// constructor and extension with an `in` parameter had the same
/// defect (the emitter's "spill to a temp" fallback never existed), the
/// imported `in` indexer was rejected with GS0155, and the free-function,
/// delegate and constructor paths rejected the call outright with GS0242.
/// Each row below was red on the parent commit.
///
/// <b>Aliasing.</b> C# passes the lvalue itself, so a callee that
/// observes the storage after it changes sees the new value; an argument that
/// needed a conversion, or an rvalue, is a private copy.
/// (cref:Aliasing_MatchesCSharp) compiles the C# twin with Roslyn and
/// requires the G# program to print exactly what it prints.
open class Issue4400ImplicitInArgumentTests {
    /// Each G#-declared call form binds an omitted-`in` argument, IL-verifies
    /// and prints the C#-equivalent result.
    /// @param name The case name.
    /// @param source The G# program.
    /// @param expectedLines The expected stdout lines.
    @Theory
    @MemberData("SourceCallForms")
    func SourceDeclaredInParameter_OmittedModifier_CompilesVerifiesAndRuns(
        name string,
        source string,
        expectedLines []string
    ) {
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_").FullName
        try {
            let appPath = Path.Combine(tempDir, name + ".dll")
            let log = Compile(tempDir, source, appPath)
            Assert.True(File.Exists(appPath), (`'` + "$name" + `' must compile. Log:
` + "$log"))
            IlVerifier.Verify(appPath)
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, (`'` + "$name" + `' must run. Exit ` + "$exit" + `:
` + "$output"))
            Assert.Equal(expectedLines, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Imported C# methods, constructors, a base constructor, an indexer, an
    /// extension and generic methods with `in` parameters, all called
    /// from G# without `in`.
    @Fact
    func ImportedInParameter_OmittedModifier_CompilesVerifiesAndRuns() {
        const source = `package P
import System
import InLib

struct Pt {
    var X int32
    init(x int32) { X = x }
}

class ClrDerived : InBase {
    init() : base(33) { }
}

class Log {
    var Text string = ""
    func Mark(tag string, v int32) int32 {
        Text = Text + tag
        return v
    }
}

func Fwd64(in x int64) int64 -> Api.S(x)
func Twice(x int32) int32 -> x * 2

var v int64 = 5
Console.WriteLine(Api.S(v))
Console.WriteLine(Api.S(7))
let api = Api()
var b = Big{A: 1, B: 2, C: 3}
Console.WriteLine(api.I(b))
Console.WriteLine(api.I(Big{A: 4}))
Console.WriteLine(Api(9).Seed)
let seed = 11
let seeded = Api(seed)
Console.WriteLine(seeded.Seed)
Console.WriteLine(api[4])
Console.WriteLine(api[seed])
Console.WriteLine(seeded.Ext(4))
Console.WriteLine(seeded.Ext(seed))
Console.WriteLine(ClrDerived().V)
let p = Pt(6)
Console.WriteLine(Api.Id(p).X)
Console.WriteLine(Api.Gen(12))
Console.WriteLine(Fwd64(40))
Console.WriteLine(Api.S(default))
Console.WriteLine(Api.F((x int32) -> x * 5))
var oVar = 3
Console.WriteLine("${Api.O(default)} ${Api.O(oVar)} ${Api.O(5)} ${Api.O(ref oVar)}")
let log = Log()
let named = Api.Named(b: log.Mark("B", 2), a: log.Mark("A", 1))
Console.WriteLine("${named} ${log.Text}")
Console.WriteLine(Api.Len(nil))
Console.WriteLine(Api.Len("abc"))
Console.WriteLine(Api.F(Twice))`
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_imp_").FullName
        try {
            let libPath = CompileCSharp(tempDir, "InLib", LibrarySource)
            let appPath = Path.Combine(tempDir, "App.dll")
            let log = Compile(tempDir, source, appPath, "/reference:" + libPath)
            Assert.True(File.Exists(appPath), (`the app must compile. Log:
` + "$log"))
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, (`the app must run. Exit ` + "$exit" + `:
` + "$output"))
            Assert.Equal(
                []string{
                    "6",
                    "8",
                    "6",
                    "4",
                    "9",
                    "11",
                    "8",
                    "22",
                    "15",
                    "22",
                    "33",
                    "6",
                    "12",
                    "41",
                    "1",
                    "10",
                    "value value value ref",
                    "12 BA",
                    "-1",
                    "3",
                    "4"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Imported GENERIC members whose `in T` slot the closed reflection
    /// shape erases to `object&` — over an open `T` and over a
    /// same-compilation struct — spill/address at the symbolic `!0`, the
    /// type the emitted MemberRef actually takes: instance and static methods,
    /// a constructor, an interface slot, and a `: base(...)` initializer
    /// into a generic CLR base.
    @Fact
    func GenericImportedInParameter_OmittedModifier_UsesTheSymbolicPointee() {
        const source = `package P
import System
import InLib

struct Pt {
    var X int32
    override func ToString() string -> "Pt(${X})"
}

class Derived[T] : GenBase[T] {
    init(x T) : base(x) { }
}

class DerivedPt : GenBase[Pt] {
    init(p Pt) : base(p) { }
}

class DerivedS : GenBase[string?] {
    init(s string?) : base(s) { }
}

func Open[T](b GenBox[T], v T) T -> b.Take(v)
func OpenStatic[T](v T) T -> GenBox[T].STake(v)
func OpenCtor[T](v T) T -> GenHolder[T](v).Value
func OpenIface[T](g IGenPick[T], v T) T -> g.Pick(v)

let p = Pt{X: 5}
Console.WriteLine(Open(GenBox[int32](), 3))
Console.WriteLine(Open(GenBox[Pt](), p).X)
Console.WriteLine(GenBox[Pt]().Take(p).X)
Console.WriteLine(GenBox[Pt].STake(p).X)
Console.WriteLine(GenBox[int32].STake(4))
Console.WriteLine(OpenStatic(p).X)
Console.WriteLine(OpenCtor(p).X)
Console.WriteLine(GenHolder[Pt](p).Value.X)
Console.WriteLine(Derived[Pt](p).Describe())
Console.WriteLine(Derived[int32](6).Describe())
Console.WriteLine(DerivedPt(p).Describe())
Console.WriteLine(OpenIface(GenPick[Pt](), p).X)
let maybe string? = "q"
Console.WriteLine(DerivedS(maybe).Describe())`
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_gen_").FullName
        try {
            let libPath = CompileCSharp(tempDir, "InLib", LibrarySource)
            let appPath = Path.Combine(tempDir, "Generic.dll")
            let log = Compile(tempDir, source, appPath, "/reference:" + libPath)
            Assert.True(File.Exists(appPath), (`the app must compile. Log:
` + "$log"))
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, (`the app must run. Exit ` + "$exit" + `:
` + "$output"))
            Assert.Equal(
                []string{"3", "5", "5", "5", "4", "5", "5", "5", "Pt(5)", "6", "Pt(5)", "5", "q"},
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Interface-constrained calls — an instance slot and a static-abstract
    /// slot — bind their arguments on paths that skip the general CLR
    /// conversion pass for a non-generic method; an omitted `in` must
    /// still become a readonly reference there.
    @Fact
    func ConstrainedInterfaceInParameter_OmittedModifier_CompilesVerifiesAndRuns() {
        const source = `package P
import System
import InLib

func InstanceCaller[T IHasIn](t T) int32 {
    var local = 2
    return t.M(5) + t.M(local)
}

func StaticCaller[T IStaticIn]() int32 {
    var local = 2
    return T.SM(5) + T.SM(local)
}

Console.WriteLine(InstanceCaller(HasIn()))
Console.WriteLine(StaticCaller[StaticIn]())`
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_constrained_").FullName
        try {
            let libPath = CompileCSharp(tempDir, "InLib", LibrarySource)
            let appPath = Path.Combine(tempDir, "Constrained.dll")
            let log = Compile(tempDir, source, appPath, "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), (`the app must compile. Log:
` + "$log"))
            // Only the static-abstract caller carries ilverify's known
            // pre-C# 11 static-virtual false positives; everything else,
            // including StackUnexpected inside it, is verified strictly.
            IlVerifier.Verify(
                appPath,
                []string{libPath},
                IlVerifier.KnownIssues.StaticVirtualInterface,
                ignoredErrorScope: "StaticCaller"
            )
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, (`the app must run. Exit ` + "$exit" + `:
` + "$output"))
            Assert.Equal([]string{"21", "35"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Reordered named arguments select an `in` argument's storage in SOURCE
    /// order, as C# does, even when a later argument reassigns the field
    /// receiver or the array/index that selects it; a `ref` local keeps
    /// aliasing the storage it was bound to. Checked against the C# twin.
    @Fact
    func NamedArgumentStorageSelection_MatchesCSharp() {
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_order_").FullName
        try {
            let twinPath = CompileCSharp(tempDir, "OrderTwin", NamedOrderTwinSource)
            let context = AssemblyLoadContext("gs_4400_order_twin", isCollectible: true)
            var expected string?
            try {
                using let twinImage = MemoryStream(File.ReadAllBytes(twinPath))
                let twin = context.LoadFromStream(twinImage)
                let run = twin.GetType("OrderTwin", throwOnError: true)!!.GetMethod(
                    "Run",
                    BindingFlags.Public | BindingFlags.Static
                )!!
                expected = cast[string](run.Invoke(nil, nil))
            } finally {
                context.Unload()
            }
            Assert.Equal("501 1002 9903 804 1205 3306", expected)
            let appPath = Path.Combine(tempDir, "Order.dll")
            let log = Compile(tempDir, NamedOrderSource, appPath)
            Assert.True(File.Exists(appPath), (`the ordering program must compile. Log:
` + "$log"))
            IlVerifier.Verify(appPath)
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, (`the ordering program must run. Exit ` + "$exit" + `:
` + "$output"))
            Assert.Equal(expected, output.Trim())
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// A callee that reads its `in` parameter after the caller's storage
    /// changes observes exactly what the C# twin observes: fields, array
    /// elements and (captured) locals alias; a converted or rvalue argument is
    /// a private copy.
    @Fact
    func Aliasing_MatchesCSharp() {
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_alias_").FullName
        try {
            let twinPath = CompileCSharp(tempDir, "Twin", AliasingTwinSource)
            let context = AssemblyLoadContext("gs_4400_twin", isCollectible: true)
            var expected string?
            try {
                // Load from bytes so no file handle outlives the collectible
                // context's asynchronous unload (the directory is deleted below).
                using let twinImage = MemoryStream(File.ReadAllBytes(twinPath))
                let twin = context.LoadFromStream(twinImage)
                let run = twin.GetType("Twin", throwOnError: true)!!.GetMethod(
                    "Run",
                    BindingFlags.Public | BindingFlags.Static
                )!!
                expected = cast[string](run.Invoke(nil, nil))
            } finally {
                context.Unload()
            }
            // Pinned so a drift in either compiler is noticed, not averaged.
            Assert.Equal("99 77 42 1 5", expected)
            let appPath = Path.Combine(tempDir, "Alias.dll")
            let log = Compile(tempDir, AliasingSource, appPath)
            Assert.True(File.Exists(appPath), (`the aliasing program must compile. Log:
` + "$log"))
            IlVerifier.Verify(appPath)
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, (`the aliasing program must run. Exit ` + "$exit" + `:
` + "$output"))
            Assert.Equal(expected, output.Trim())
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Arguments C# would also reject keep a diagnostic (never unverifiable IL
    /// and never an internal error).
    /// @param name The case name.
    /// @param body The G# declarations and statements.
    /// @param expectedId The expected diagnostic id.
    @Theory
    @MemberData("RejectedArguments")
    func UnconvertibleOrRefArgument_StillReportsDiagnostic(name string, body string, expectedId string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_diag_").FullName
        try {
            let appPath = Path.Combine(tempDir, name + ".dll")
            let log = Compile(tempDir, "package P\n" + body + "\n", appPath, "/target:library")
            Assert.Contains(expectedId, log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0242", log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.False(File.Exists(appPath), (`'` + "$name" + `' must not compile. Log:
` + "$log"))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Issue #4421: a G#-declared user indexer with an `in` parameter emits a
    /// by-ref parameter carrying `ParameterAttributes.In` and
    /// `IsReadOnlyAttribute` on both `PropertyDef` and `get_Item`/`set_Item`,
    /// so Roslyn sees `this[in int]` rather than `this[int]` and a
    /// cross-assembly consumer can call and implement the `in` indexer.
    @Fact
    func UserDeclaredInIndexer_MetadataAndCSharpConsumer_VerifyAndRun() {
        const gsLibSource = `package GsInIdx

public interface IInIndexer {
    prop this[in k int32] int32 { get; set; }
}

public class GsIndexer : IInIndexer {
    private var store []int32 = []int32{10, 20, 30}

    public prop this[in k int32] int32 {
        get { return store[k] }
        set { store[k] = value }
    }
}`
        const gsConsumerSource = `package GsConsumer
import System
import GsInIdx

class CrossImpl : IInIndexer {
    private var v int32 = 100
    public prop this[in k int32] int32 {
        get { return v + k }
        set { v = value - k }
    }
}

let g = GsIndexer()
var idx = 1
g[in idx] = 55
g[2] += 5
let a = g[in idx] + g[2]
let iface IInIndexer = CrossImpl()
iface[in idx] = 70
iface[2] += 3
let b = iface[in idx]
Console.WriteLine("${a} ${b}")`
        let tempDir = Directory.CreateTempSubdirectory("gs_4421_meta_").FullName
        try {
            let gsLibPath = Path.Combine(tempDir, "GsInIdx.dll")
            let log = Compile(tempDir, gsLibSource, gsLibPath, "/target:library")
            Assert.True(File.Exists(gsLibPath), "GsInIdx must compile. Log:\n$log")
            IlVerifier.Verify(gsLibPath)

            let gsAppPath = Path.Combine(tempDir, "GsConsumer.dll")
            let appLog = Compile(tempDir, gsConsumerSource, gsAppPath, "/reference:" + gsLibPath)
            Assert.True(File.Exists(gsAppPath), "GsConsumer must compile. Log:\n$appLog")
            IlVerifier.Verify(gsAppPath, []string{gsLibPath})
            let (exit, output) = RunDotnet(gsAppPath)
            Assert.True(exit == 0, "GsConsumer must run. Exit $exit:\n$output")
            Assert.Equal("90 73", output.Trim())

            let tpa = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!!))
                .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
                .Select((p string) -> cast[MetadataReference](MetadataReference.CreateFromFile(p)))
                .Append(MetadataReference.CreateFromFile(gsLibPath))
            let csCompilation = CSharpCompilation.Create(
                "Inspect",
                syntaxTrees: nil,
                references: tpa,
                options: CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            for typeName in[]string{"GsInIdx.GsIndexer", "GsInIdx.IInIndexer"} {
                let csType = csCompilation.GetTypeByMetadataName(typeName)!!
                let csIndexer = csType.GetMembers("this[]").OfType[IPropertySymbol]().Single()
                Assert.Single(csIndexer.Parameters)
                Assert.Equal(Microsoft.CodeAnalysis.RefKind.In, csIndexer.Parameters[0].RefKind)
            }

            let context = AssemblyLoadContext("gs_4421_meta", isCollectible: true)
            try {
                using let gsStream = MemoryStream(File.ReadAllBytes(gsLibPath))
                let gsAsm = context.LoadFromStream(gsStream)

                for typeName in[]string{"GsInIdx.GsIndexer", "GsInIdx.IInIndexer"} {
                    let gsType = gsAsm.GetType(typeName, throwOnError: true)!!
                    let prop = gsType.GetProperty("Item")!!
                    let propParams = prop.GetIndexParameters()
                    Assert.Single(propParams)
                    Assert.True(propParams[0].ParameterType.IsByRef)
                    Assert.True(propParams[0].IsIn)
                    Assert.Contains(
                        propParams[0].GetRequiredCustomModifiers(),
                        (t Type) -> t.FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                    )

                    let getterParams = prop.GetMethod!!.GetParameters()
                    Assert.Single(getterParams)
                    Assert.True(getterParams[0].ParameterType.IsByRef)
                    Assert.True(getterParams[0].IsIn)
                    Assert.Contains(
                        getterParams[0].CustomAttributes,
                        (a CustomAttributeData) -> a
                            .AttributeType
                            .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                    )

                    let setterParams = prop.SetMethod!!.GetParameters()
                    Assert.Equal(2, setterParams.Length)
                    Assert.True(setterParams[0].ParameterType.IsByRef)
                    Assert.True(setterParams[0].IsIn)
                    Assert.Contains(
                        setterParams[0].CustomAttributes,
                        (a CustomAttributeData) -> a
                            .AttributeType
                            .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                    )
                }
            } finally {
                context.Unload()
            }
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Issue #4421 review: imported pointer-valued indexers (`this[int*]` and
    /// `this[in int*, int]`) keep their pointer layer, and imported generic
    /// indexers overloaded by `this[T]` vs `this[in T]` resolve explicit `in`
    /// to `this[in T]` and omitted `in` to `this[T]` for a same-compilation `T`.
    @Fact
    func ImportedPointerAndGenericInOverloadedIndexers_VerifyAndRun() {
        const csLibSource = `namespace InIdxReviewLib;

public unsafe class PtrIdx
{
    public int Last;

    public int this[int* p]
    {
        set => Last = p == null ? -1 : *p;
    }

    public int this[in int* p, int bias] => (p == null ? 0 : *p) + bias;
}

public interface IA { }
public interface IB { }

public class UnrelatedIfaceIdx
{
    public int this[in IA x] => 1;
    public int this[IB x] => 2;
}

public class SetOnlyUnrelatedIfaceArityIdx
{
    public int Last;

    public int this[in IA x]
    {
        set => Last = value + 10;
    }

    public int this[IB x, int y = 0]
    {
        set => Last = value + 20 + y;
    }
}

public class ImportedInIdxSource
{
    public int Stored;

    public int this[in int k]
    {
        get => Stored + k;
        set => Stored = k * 10 + value;
    }
}

public static class MixedInOverloads
{
    public static int M(in int a, long b) => 1;
    public static int M(long a, in int b) => 2;
}

public class SetOnlyArityOverloads
{
    public int Last;

    public int this[in int x]
    {
        set => Last = x + 100 + value;
    }

    public int this[int x, int y = 0]
    {
        set => Last = x + 10 + y + value;
    }
}

public class OverloadedGenIdx<T>
{
    public string Last = "";

    public string this[T k]
    {
        get => "val:" + k;
        set => Last = "val:" + k + "=" + value;
    }

    public string this[in T k]
    {
        get => "in:" + k;
        set => Last = "in:" + k + "=" + value;
    }
}`
        const gsAppSource = `package P
import System
import InIdxReviewLib

struct Key {
    var Id int32
    override func ToString() string -> "K(${Id})"
}

interface IGsInIdx {
    prop this[in k int32] int32 {
        get
        set
    }
}

unsafe func UsePointers() string {
    let pIdx = PtrIdx()
    pIdx[nil] = 9
    let nullWrite = pIdx.Last
    var cell = 40
    pIdx[&cell] = 5
    let addrWrite = pIdx.Last
    cell = 50
    var ptr *int32 = &cell
    pIdx[ptr] = 1
    let valWrite = pIdx.Last
    let readInPtr = pIdx[in ptr, 2]
    let readOmittedInPtr = pIdx[ptr, 3]
    let readAddrInPtr = pIdx[&cell, 4]
    return "${nullWrite} ${addrWrite} ${valWrite} ${readInPtr} ${readOmittedInPtr} ${readAddrInPtr}"
}

let sOnly = SetOnlyArityOverloads()
var sIdx = 5
sOnly[sIdx] = 6
let sOnlyRes = sOnly.Last
let gsAdapted = adapt[IGsInIdx](ImportedInIdxSource())
var adaptKey = 3
gsAdapted[in adaptKey] = 4
let gsAdaptedRead = gsAdapted[adaptKey]
let g = OverloadedGenIdx[Key]()
var key = Key{Id: 7}
let rVal = g[key]
let rIn = g[in key]
g[key] = "A"
let wVal = g.Last
g[in key] = "B"
let wIn = g.Last
Console.WriteLine("${UsePointers()} | ${sOnlyRes} | ${gsAdaptedRead} | ${rVal} ${rIn} ${wVal} ${wIn}")`
        let tempDir = Directory.CreateTempSubdirectory("gs_4421_rev_").FullName
        try {
            let csLibPath = CompileCSharpUnsafe(tempDir, "InIdxReviewLib", csLibSource)
            let appPath = Path.Combine(tempDir, "App.dll")
            let log = Compile(tempDir, gsAppSource, appPath, "/reference:" + csLibPath)
            Assert.True(File.Exists(appPath), "App must compile. Log:\n$log")
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, "App must run. Exit $exit:\n$output")
            Assert.Equal("-1 40 50 52 53 54 | 111 | 37 | val:K(7) in:K(7) val:K(7)=A in:K(7)=B", output.Trim())

            let ambigIfaceLog = Compile(tempDir, `package P
import InIdxReviewLib
class Both : IA, IB { }
let u = UnrelatedIfaceIdx()
let b = Both()
let _ = u[b]`, Path.Combine(tempDir, "AmbigIface.dll"), "/target:library", "/reference:" + csLibPath)
            Assert.Contains("GS0266", ambigIfaceLog, StringComparison.Ordinal)

            let ambigSetOnlyIfaceLog = Compile(tempDir, `package P
import InIdxReviewLib
class Both : IA, IB { }
let u = SetOnlyUnrelatedIfaceArityIdx()
let b = Both()
u[b] = 1`, Path.Combine(tempDir, "AmbigSetOnlyIface.dll"), "/target:library", "/reference:" + csLibPath)
            Assert.Contains("GS0266", ambigSetOnlyIfaceLog, StringComparison.Ordinal)

            let ambigMethodLog = Compile(tempDir, `package P
import InIdxReviewLib
let _ = MixedInOverloads.M(1, 2)`, Path.Combine(
                        tempDir,
                        "AmbigMethod.dll"
                    ), "/target:library", "/reference:" + csLibPath)
            Assert.Contains("GS0160", ambigMethodLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Issue #6466: the omitted-`in` tie-break applies only when candidate
    /// conversion vectors tie, never across incomparable conversions.
    @Fact
    func Issue6466_UserOmittedInOverloadResolution_IncomparableReportsGS0266_TiedPrefersByValue() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6466_").FullName
        try {
            let tiedPath = Path.Combine(tempDir, "Tied.dll")
            let tiedLog = Compile(tempDir, `package P
import System

func H(a string, in b string) int32 -> 1
func H(a string, b string) int32 -> 2

var s = "b"
Console.WriteLine("${H("a", "b")} ${H("a", in s)}")`, tiedPath)
            Assert.True(File.Exists(tiedPath), "Tied program must compile. Log:\n$tiedLog")
            IlVerifier.Verify(tiedPath)
            let (exit, output) = RunDotnet(tiedPath)
            Assert.True(exit == 0, "Tied program must run. Exit $exit:\n$output")
            Assert.Equal("2 1", output.Trim())

            let reproPath = Path.Combine(tempDir, "Repro.dll")
            let reproLog = Compile(tempDir, `package P
func F(a string, in b object, c int32 = 0) int32 -> 1
func F[T](a object, b T) int32 -> 2
func Use() int32 -> F("a", "b")`, reproPath, "/target:library")
            Assert.Contains("GS0266", reproLog, StringComparison.Ordinal)
            Assert.False(File.Exists(reproPath), "Repro must not compile. Log:\n$reproLog")

            let pairPath = Path.Combine(tempDir, "Pair.dll")
            let pairLog = Compile(tempDir, `package P
func G(a string, in b object) int32 -> 1
func G(a object, b string) int32 -> 2
func Use() int32 -> G("a", "b")`, pairPath, "/target:library")
            Assert.Contains("GS0266", pairLog, StringComparison.Ordinal)
            Assert.False(File.Exists(pairPath), "Pair must not compile. Log:\n$pairLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        private const RunTimeout int32 = 60_000

        private const LibrarySource string = `namespace InLib;

public struct Big
{
    public long A;
    public long B;
    public long C;
}

public class Api
{
    public int Seed;

    public Api()
    {
    }

    public Api(in int seed)
    {
        Seed = seed;
    }

    public int this[in int i] => i * 2;

    public static long S(in long x) => x + 1;

    public static int F(in System.Func<int, int> f) => f(2);

    public static int Named(in int a, int b) => (a * 10) + b;

#nullable enable
    public static int Len(in string? s) => s?.Length ?? -1;
#nullable restore

    public static string O(int x) => "value";

    public static string O(ref int x) => "ref";

    public static T Id<T>(in T x) => x;

    public static string Gen<T>(in T x) => x?.ToString() ?? "null";

    public long I(in Big b) => b.A + b.B + b.C;
}

public static class ApiExt
{
    public static int Ext(this Api a, in int x) => x + a.Seed;
}

public interface IHasIn
{
    int M(in int x);
}

public class HasIn : IHasIn
{
    public int M(in int x) => x * 3;
}

public interface IStaticIn
{
    static abstract int SM(in int x);
}

public class StaticIn : IStaticIn
{
    public static int SM(in int x) => x * 5;
}

public class GenBox<T>
{
    public static T STake(in T x) => x;

    public T Take(in T x) => x;
}

public class GenHolder<T>
{
    public T Value;

    public GenHolder(in T x)
    {
        Value = x;
    }
}

public class GenBase<T>
{
    public T Value;

    public GenBase(in T x)
    {
        Value = x;
    }

    public string Describe() => Value.ToString();
}

public interface IGenPick<T>
{
    T Pick(in T x);
}

public class GenPick<T> : IGenPick<T>
{
    public T Pick(in T x) => x;
}

public class InBase
{
    public int V;

    public InBase(in int v)
    {
        V = v;
    }
}`

        private const AliasingTwinSource string = `using System;

public static class Twin
{
    private sealed class Holder
    {
        public int F;
        public int[] Arr = new int[] { 1 };

        public int ReadAfter(in int x, Action poke)
        {
            poke();
            return x;
        }

        public long ReadLongAfter(in long x, Action poke)
        {
            poke();
            return x;
        }
    }

    public static string Run()
    {
        var h = new Holder();
        h.F = 1;
        int a = h.ReadAfter(h.F, () => h.F = 99);
        int b = h.ReadAfter(h.Arr[0], () => h.Arr[0] = 77);
        int v = 1;
        int c = h.ReadAfter(v, () => v = 42);
        int w = 1;
        long d = h.ReadLongAfter(w, () => w = 5);
        int e = h.ReadAfter(w + 0, () => w = 6);
        return $"{a} {b} {c} {d} {e}";
    }
}`

        private const NamedOrderTwinSource string = `public static class OrderTwin
{
    private sealed class H
    {
        public int F;

        public H(int f)
        {
            F = f;
        }
    }

    private struct Cell
    {
        public int Value;
    }

    private sealed class Box
    {
        public Cell Cell = new Cell { Value = 11 };
    }

    private sealed class S
    {
        public Box box = new Box();
        public int[,] grid = { { 1, 2 }, { 3, 4 } };
        public H h = new H(5);
        public int[] xs = { 10, 20 };
        public int i;
        public int[] arr = { 1, 2 };
        public int v = 3;
    }

    private static int Consume(int b, in int a) => (a * 100) + b;

    private static int Reassign(S s)
    {
        s.h = new H(7);
        return 1;
    }

    private static int Bump(S s)
    {
        s.i = 1;
        s.xs = new[] { 30, 40 };
        return 2;
    }

    private static int Swap(S s)
    {
        s.arr[0] = 99;
        s.arr = new[] { 50, 60 };
        return 3;
    }

    private static int SetV(S s)
    {
        s.v = 8;
        return 4;
    }

    private static int MutateBox(S s)
    {
        s.box.Cell.Value = 12;
        return 5;
    }

    private static int MutateGrid(S s)
    {
        s.grid[1, 0] = 33;
        return 6;
    }

    public static string Run()
    {
        var s = new S();
        int r1 = Consume(a: s.h.F, b: Reassign(s));
        int r2 = Consume(a: s.xs[s.i], b: Bump(s));
        ref int r = ref s.arr[0];
        int r3 = Consume(a: r, b: Swap(s));
        int r4 = Consume(a: s.v, b: SetV(s));
        int r5 = Consume(a: s.box.Cell.Value, b: MutateBox(s));
        int r6 = Consume(a: s.grid[1, 0], b: MutateGrid(s));
        return $"{r1} {r2} {r3} {r4} {r5} {r6}";
    }
}`

        private const NamedOrderSource string = `package P
import System

class H {
    var F int32 = 0
    init(f int32) { F = f }
}

struct Cell {
    var Value int32
}

class Box {
    var Cell Cell = Cell{Value: 11}
}

class S {
    var box Box = Box()
    var grid [,]int32 = [2, 2]int32{1, 2, 3, 4}
    var h H = H(5)
    var xs []int32 = []int32{10, 20}
    var i int32 = 0
    var arr []int32 = []int32{1, 2}
    var v int32 = 3
}

func Consume(b int32, in a int32) int32 -> a * 100 + b

func Reassign(s S) int32 {
    s.h = H(7)
    return 1
}

func Bump(s S) int32 {
    s.i = 1
    s.xs = []int32{30, 40}
    return 2
}

func Swap(s S) int32 {
    s.arr[0] = 99
    s.arr = []int32{50, 60}
    return 3
}

func SetV(s S) int32 {
    s.v = 8
    return 4
}

func MutateBox(s S) int32 {
    s.box.Cell.Value = 12
    return 5
}

func MutateGrid(s S) int32 {
    s.grid[1, 0] = 33
    return 6
}

func Run() string {
    let s = S()
    let r1 = Consume(a: s.h.F, b: Reassign(s))
    let r2 = Consume(a: s.xs[s.i], b: Bump(s))
    var ref r = s.arr[0]
    let r3 = Consume(a: r, b: Swap(s))
    let r4 = Consume(a: s.v, b: SetV(s))
    let r5 = Consume(a: s.box.Cell.Value, b: MutateBox(s))
    let r6 = Consume(a: s.grid[1, 0], b: MutateGrid(s))
    return "${r1} ${r2} ${r3} ${r4} ${r5} ${r6}"
}

Console.WriteLine(Run())`

        private const AliasingSource string = `package P
import System

class Holder {
    var F int32 = 0
    var Arr []int32 = []int32{1}
    func ReadAfter(in x int32, poke () -> void) int32 {
        poke()
        return x
    }
    func ReadLongAfter(in x int64, poke () -> void) int64 {
        poke()
        return x
    }
}

let h = Holder()
h.F = 1
let a = h.ReadAfter(h.F, () -> { h.F = 99 })
let b = h.ReadAfter(h.Arr[0], () -> { h.Arr[0] = 77 })
var v int32 = 1
let c = h.ReadAfter(v, () -> { v = 42 })
var w int32 = 1
let d = h.ReadLongAfter(w, () -> { w = 5 })
let e = h.ReadAfter(w + 0, () -> { w = 6 })
Console.WriteLine("${a} ${b} ${c} ${d} ${e}")`

        /// Gets the G#-to-G# call forms, each with its expected stdout.
        func SourceCallForms() sequence[[]object] {
            // The issue's own shape, plus base., lambda, field, readonly field,
            // array element, static, and an implicit int32 -> int64 conversion.
            yield []object{"instance-base-lambda-static", `package P
import System

open class Base {
    open func In(in x int32) int32 -> x + 1
}

class C : Base {
    var field int32 = 40
    let roField int32 = 41
    const K int32 = 2

    override func In(in x int32) int32 -> x + 100
    func In64(in x int64) int64 -> x + 1

    shared {
        func SIn(in x int32) int32 -> x * 2
    }

    func Go() string {
        var local int32 = 5
        let arr = [3]int32{7, 8, 9}
        let a = this.In(9)
        let b = base.In(9)
        let c = this.In(local)
        let d = this.In(field)
        let e = this.In(roField)
        let f = this.In(arr[1])
        let g = this.In64(local)
        let h = this.In64(3)
        let i = C.SIn(local + 1)
        let lam = () -> this.In(local) + base.In(3)
        let j = lam()
        let k = this.In(K)
        return "${a} ${b} ${c} ${d} ${e} ${f} ${g} ${h} ${i} ${j} ${k}"
    }
}

Console.WriteLine(C().Go())`, []string{"109 10 105 140 141 108 6 4 12 109 102"}}
            // Free functions (formerly GS0242), a generic `in T`, and a named
            // delegate invoke (formerly GS0242).
            yield []object{"function-generic-delegate", `package P
import System

func Top(in x int32) int32 -> x + 1
func TopG[T](in x T) string -> "${x}"

delegate InF(in value int32) int32;
var callback InF = (in value int32) -> value * 3
var naturalIn = (in value int32) -> value + 1

var local = 3
Console.WriteLine(Top(3))
Console.WriteLine(Top(local))
Console.WriteLine(TopG(local))
Console.WriteLine(TopG("s"))
Console.WriteLine(callback(local))
Console.WriteLine(callback(4) + naturalIn(local) + naturalIn(in local))`, []string{"4", "4", "3", "s", "9", "20"}}
            // Constructors: direct, convenience-init chaining, `: base(...)`; an
            // extension; a struct passing `this` and its own readonly field; a
            // user indexer with `in` parameters (#4421); and a call inside an
            // async function.
            yield []object{"constructor-extension-struct-async", `package P
import System
import System.Threading.Tasks

struct Pt {
    var X int32
    let Y int32
    init(x int32, y int32) {
        X = x
        Y = y
    }
    func Read(in p Pt) int32 -> p.X + p.Y
    func Self() int32 -> this.Read(this)
    func FromField() int32 -> Take(Y) + Take(X)
}

class Idx {
    var scale int32 = 10
    prop this[in i int32] int32 {
        get { return i * scale }
        set { scale = value + i }
    }
    prop this[in r int32, c int32 = 2] int32 {
        get { return r * 10 + c }
        set { scale = r + c + value }
    }
}

func Take(in x int32) int32 -> x

open class GBase {
    var V int32 = 0
    init(in v int32) { V = v }
}

class GDerived : GBase {
    init(k int32) : base(k + 1) { }
}

class Chained {
    var V int32 = 0
    init(in v int32) { V = v }
    convenience init() {
        init(20 + 1)
    }
}

func (p Pt) Ext(in k int32) int32 -> p.X + k

async func Later() int32 {
    await Task.Yield()
    return Take(await Task.FromResult(8)) + Take(2)
}

let p = Pt(1, 2)
var i = 4
let idx = Idx()
idx[3] = 7
idx[in i] += 2
Console.WriteLine(p.Self())
Console.WriteLine(p.FromField())
Console.WriteLine(GDerived(4).V)
Console.WriteLine(Chained().V)
Console.WriteLine(GBase(i).V)
Console.WriteLine(p.Ext(5))
Console.WriteLine(p.Ext(i))
Console.WriteLine(Later().Result)
Console.WriteLine(idx[in i] + idx[2] + idx[i, 3])`, []string{"3", "3", "5", "21", "4", "6", "5", "10", "319"}}
            // Forwarding storage that is ALREADY a reference: an `in`, `ref` or
            // `out` parameter and a `ref`/`ref readonly` alias local pass their
            // existing address (the slot's own `T&`, never the address of it).
            // The explicit `Inner(in x)` beside the implicit one is the control.
            yield []object{"forward-existing-reference", `package P
import System

func Inner(in x int32) int32 -> x + 1
func Outer(in x int32) int32 -> Inner(x) + Inner(in x)
func ViaRef(ref x int32) int32 -> Inner(x)
func ViaOut(out x int32) int32 {
    x = 4
    return Inner(x)
}
func Locals(seed int32) int32 {
    var v = seed
    var ref r = v
    let ref readonly ro = v
    return Inner(r) + Inner(ro)
}
func WithConst() int32 {
    const k = 3
    return Inner(k)
}

struct S {
    var V int32
    func Me(in s S) int32 -> s.V
    func Fwd(in s S) int32 -> Me(s)
}

var v = 10
var o = 0
Console.WriteLine(Outer(v))
Console.WriteLine(Locals(v))
Console.WriteLine(ViaRef(&v))
Console.WriteLine(ViaOut(out o))
Console.WriteLine(S{V: 7}.Fwd(S{V: 9}))
Console.WriteLine(WithConst())`, []string{"22", "22", "11", "5", "9", "4"}}
            // Arguments bound on the side paths that skip the ref-kind check: an
            // untyped lambda target-bound late (free function and constructor), a
            // method group through a convenience-init chain, a typed lambda through
            // a generic method's function-literal adapter, an open type parameter
            // passed through a generic method, and an untyped `default`.
            yield []object{"lambda-group-generic-default", `package P
import System

func Top(in x int32) int32 -> x + 1
func UseF(in f (int32) -> int32) int32 -> f(4)
func UseFunc(in f Func[int32, int32]) int32 -> f(5)
func Twice(x int32) int32 -> x * 2

class K {
    var V int32 = 0
    init(in f Func[int32, int32]) { V = f(6) }
    convenience init() {
        init(Twice)
    }
    func M(in x int32) int32 -> x + 7
    func Take[T](in x T) T -> x
    func TakeF[T](in f (T) -> T, v T) T -> f(v)
}

func G[U](k K, u U) U -> k.Take(u)

let k = K()
Console.WriteLine(UseF((x) -> x * 2))
Console.WriteLine(UseFunc((x) -> x * 3))
Console.WriteLine(K((x) -> x * 4).V)
Console.WriteLine(k.V)
Console.WriteLine(k.TakeF((x int32) -> x + 1, 8))
Console.WriteLine(G(k, 6))
Console.WriteLine(Top(default))
Console.WriteLine(k.M(default))`, []string{"8", "15", "24", "12", "9", "6", "1", "7"}}
            // The `shared` (static) user-call path's side branches: a generic
            // function-literal adapter, an untyped lambda at a non-generic `in`
            // delegate parameter, and an open type parameter passed through; plus
            // the same lambda shapes on instance and extension calls.
            yield []object{"shared-static-lambdas", `package P
import System

class S {
    shared {
        func Use[T](in f (T) -> T, v T) T -> f(v)
        func UseN(in f (int32) -> int32) int32 -> f(3)
        func Pass[T](in x T) T -> x
    }
    func M(in f (int32) -> int32) int32 -> f(4)
    func MG[T](in f (T) -> T, v T) T -> f(v)
}

struct Q {
    var X int32
}

func (q Q) Ext(in f (int32) -> int32) int32 -> f(q.X)

func G[U](u U) U -> S.Pass(u)

Console.WriteLine(S.Use((x int32) -> x + 1, 1))
Console.WriteLine(S.UseN((x) -> x * 2))
Console.WriteLine(S().M((x) -> x * 3))
Console.WriteLine(S().MG((x int32) -> x * 4, 2))
Console.WriteLine(Q{X: 5}.Ext((x int32) -> x * 5))
Console.WriteLine(G(9))
Console.WriteLine(S.Pass(10))`, []string{"2", "6", "12", "8", "25", "9", "10"}}
            // Special argument conversions ahead of the by-ref handling: an
            // interpolated string re-lowered to `IFormattable` (function and
            // constructor; the temp takes the slot type, not `FormattableString`),
            // a reordered named `nil`, and an untyped lambda through a named
            // delegate's `in` function parameter.
            yield []object{"formattable-nil-delegate", `package P
import System

func F(in x IFormattable) string -> x.ToString(nil, nil)

class K {
    var S string = ""
    init(in x IFormattable) { S = x.ToString(nil, nil) }
}

func Opt(in s string?, b int32) string -> "${s ?? "nil"}${b}"
func FN(b int32, in x IFormattable) string -> "${b}:${x.ToString(nil, nil)}"

delegate D(in f (int32) -> int32) int32;

let n = 5
Console.WriteLine(F("n=${n}"))
Console.WriteLine(K("k=${n}").S)
Console.WriteLine(Opt(b: 2, s: nil))
var d D = (in f (int32) -> int32) -> f(3)
Console.WriteLine(d((x) -> x * 7))
Console.WriteLine(FN(x: "n=${n}", b: 1))`, []string{"n=5", "k=5", "nil2", "21", "1:n=5"}}
            // Named arguments keep lexical evaluation order when an omitted-`in`
            // rvalue is reordered into its parameter slot (free function, instance
            // method, constructor); a side-effect-free lvalue stays in its slot.
            yield []object{"named-argument-order", `package P
import System

class Holder {
    var F int32 = 5
}

class Log {
    var Text string = ""
    let H Holder = Holder()
    func Mark(tag string, v int32) int32 {
        Text = Text + tag
        return v
    }
    func Hold() Holder {
        Text = Text + "H"
        return H
    }
}

class Sink {
    var V int32 = 0
    init() { }
    init(in a int32, b int32) { V = a * 10 + b }
    func Take(in a int32, b int32) int32 -> a * 10 + b
}

func Consume(in a int32, b int32) int32 -> a * 10 + b
func Consume2(a int32, in b int32) int32 -> a * 10 + b

let l1 = Log()
Console.WriteLine(Consume(b: l1.Mark("B", 2), a: l1.Mark("A", 1)))
Console.WriteLine(l1.Text)
let l2 = Log()
Console.WriteLine(Consume2(b: l2.Mark("B", 2), a: l2.Mark("A", 1)))
Console.WriteLine(l2.Text)
let l3 = Log()
Console.WriteLine(Sink().Take(b: l3.Mark("B", 2), a: l3.Mark("A", 1)))
Console.WriteLine(l3.Text)
let l4 = Log()
Console.WriteLine(Sink(b: l4.Mark("B", 2), a: l4.Mark("A", 1)).V)
Console.WriteLine(l4.Text)
var x = 7
let l5 = Log()
Console.WriteLine(Consume(b: l5.Mark("B", 2), a: x))
Console.WriteLine(l5.Text)
let l6 = Log()
Console.WriteLine(Consume(b: l6.Mark("B", 2), a: l6.Hold().F))
Console.WriteLine(l6.Text)
let l7 = Log()
Console.WriteLine(Consume(b: l7.Mark("B", 2), a: in l7.Hold().F))
Console.WriteLine(l7.Text)`, []string{
                    "12",
                    "BA",
                    "12",
                    "BA",
                    "12",
                    "BA",
                    "12",
                    "BA",
                    "72",
                    "B",
                    "52",
                    "BH",
                    "52",
                    "BH"
                }}
        }

        /// Gets argument shapes that must still be rejected, with the expected diagnostic.
        func RejectedArguments() sequence[[]object] {
            // No implicit conversion: the ordinary by-value diagnostic, on every path.
            yield []object{"member-no-conversion", `class C {
    func In(in x int32) int32 -> x
    func Go() int32 -> this.In("s")
}`, "GS0154"}
            yield []object{"function-no-conversion", "func Top(in x int32) int32 -> x\nlet r = Top(\"s\")", "GS0154"}
            yield []object{"constructor-no-conversion", `class C {
    init(in x int32) { }
}
let c = C("s")`, "GS0154"}
            // A `ref` parameter still requires the modifier; before the fix the
            // member path emitted the value unverifiably instead.
            yield []object{"member-ref-without-modifier", `class C {
    func R(ref x int32) { x = x + 1 }
    func Go() {
        var v = 1
        this.R(v)
    }
}`, "GS0235"}
            // The same through the early-bound branches that skip the ref-kind
            // check: an open type parameter passed through a generic instance,
            // `shared` or extension method, and a function literal adapted for a
            // generic `ref` delegate parameter.
            yield []object{"generic-instance-ref-without-modifier", `class C {
    func R[T](ref x T) { }
}
func G[U](c C, u U) {
    c.R(u)
}`, "GS0235"}
            yield []object{"generic-shared-ref-without-modifier", `class C {
    shared {
        func R[T](ref x T) { }
    }
}
func G[U](u U) {
    C.R(u)
}`, "GS0235"}
            yield []object{"generic-extension-out-without-modifier", `struct Q {
    var X int32
}
func (q Q) R[T](out x T) { x = default }
func G[U](q Q, u U) {
    q.R(u)
}`, "GS0235"}
            yield []object{"generic-function-literal-ref-without-modifier", `class C {
    func F[T](ref f (T) -> T, v T) T -> f(v)
}
let r = C().F((x int32) -> x + 1, 2)`, "GS0235"}
        }

        private func SplitLines(output string) []string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func CompileCSharp(tempDir string, assemblyName string, source string) string -> CompileCSharpWithRef(
            tempDir,
            assemblyName,
            source,
            allowUnsafe: false
        )

        private func CompileCSharpUnsafe(
            tempDir string,
            assemblyName string,
            source string
        ) string -> CompileCSharpWithRef(tempDir, assemblyName, source, allowUnsafe: true)

        private func CompileCSharpWithRef(
            tempDir string,
            assemblyName string,
            source string,
            allowUnsafe bool = false,
            extraRefs ...string
        ) string {
            let references = TrustedPlatformAssemblies()
                .Concat(extraRefs)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: allowUnsafe)
            )
            let path = Path.Combine(tempDir, assemblyName + ".dll")
            let result = compilation.Emit(path)
            Assert.True(
                result.Success,
                "the C# source must compile:\n" +
                    string.Join(
                        "\n",
                        result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                    )
            )
            return path
        }

        private func Compile(dir string, source string, outPath string, extra ...string) string {
            let srcPath = Path.Combine(dir, Path.GetFileNameWithoutExtension(outPath) + ".gs")
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/targetframework:net10.0"}
            if !extra.Any((argument string) -> argument.StartsWith("/target:", StringComparison.Ordinal)) {
                args.Add("/target:exe")
            }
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

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Enumerable.Empty[string]()
            }
            return tpa.Split(Path.PathSeparator).Where(File.Exists)
        }
    }
}
