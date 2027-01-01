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
    /// A constant has no address, so a branch of a conditional `in` argument
    /// that names one passes a temporary, as the plain `in` form does. Every
    /// other branch keeps its own storage.
    /// @param name The case name.
    /// @param source The G# program.
    /// @param expectedLines The expected stdout lines.
    @Theory
    @MemberData("ConditionalBranches")
    func ConditionalInArgument_BranchStorage_CompilesVerifiesAndRuns(
        name string,
        source string,
        expectedLines []string
    ) {
        AssertVerifiesAndPrints(name, source, expectedLines)
    }

    /// A branch that keeps its own storage can be returned by reference, also
    /// when it is narrowed, and the reference sees a later write; the row
    /// `conditional-constant-escapes` shows that a temporary cannot be
    /// returned. ILVerify cannot prove that a reference which came in as a
    /// parameter outlives the call, so that error is ignored.
    @Fact
    func ConditionalInArgument_BranchStorage_CanBeReturned() {
        AssertVerifiesAndPrints("returned-branch", `package Returned

import System

func Same[T](in x T) ref readonly T {
    return ref x
}
func Narrowed(c bool, in a object, in o object) ref readonly object {
    if o is string {
        return ref Same[object](in c ? a : o)
    }
    return ref a
}
func Number(c bool, in a int32, in b int32) ref readonly int32 {
    return ref Same[int32](in c ? a : b)
}
func Show[T](in x T, ref y T, value T) {
    y = value
    Console.WriteLine(x)
}
func Run() {
    var text object = "old"
    Show[object](in Narrowed(false, "a", text), ref text, "new")
    var number = 2
    Show[int32](in Number(false, 1, number), ref number, 5)
}
Run()`, []string{"new", "5"}, []string{"ReturnPtrToStack"})
    }

    /// Issue #6930: the address of an imported static initonly field is not
    /// verifiable, so a branch of a conditional `in` argument that reads one, or
    /// a part of its value, passes a copy, as the plain `in` form does.
    @Fact
    func ConditionalInArgument_ImportedReadOnlyStaticBranch_VerifiesAndRuns() {
        const librarySource = `namespace Fixed
{
    public struct Box { public int Value; }

    public static class Limits
    {
        public static readonly int Number = 6;
        public static readonly Box Boxed = new Box { Value = 7 };
        public static readonly (int, int) Pair = (8, 9);
    }
}`
        const source = `package ReadOnlyBranches
import System
import Fixed

func Length(in text string) int32 -> text.Length
func Show(in x int32) {
    Console.WriteLine(x)
}
func Same(in x Guid) bool -> x == Guid.Empty
func Run(c bool, d bool, text string, value Guid, a int32) {
    Console.WriteLine(Length(in c ? text : String.Empty))
    Console.WriteLine(Length(in c ? String.Empty : text))
    Console.WriteLine(Same(in c ? value : Guid.Empty))
    Show(in c ? a : Limits.Number)
    Show(in c ? a : Limits.Boxed.Value)
    Show(in c ? a : Limits.Pair.Item2)
    Show(in c ? a : (d ? Limits.Number : a))
    Show(in c ? a : (if d {
        Console.WriteLine("block")
        Limits.Number
    } else {
        a
    }))
    Show(in Limits.Boxed.Value)
}
Run(true, true, "abc", Guid.NewGuid(), 1)
Run(false, true, "abc", Guid.NewGuid(), 1)`
        let tempDir = Directory.CreateTempSubdirectory("gs_6930_").FullName
        try {
            let libPath = CompileCSharp(tempDir, "Fixed", librarySource)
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
                    "3",
                    "0",
                    "False",
                    "1",
                    "1",
                    "1",
                    "1",
                    "1",
                    "7",
                    "0",
                    "3",
                    "True",
                    "6",
                    "7",
                    "9",
                    "6",
                    "block",
                    "6",
                    "7"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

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
        AssertVerifiesAndPrints(name, source, expectedLines)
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

    @Fact
    func ExplicitInOfNarrowedValue_PrefersLiveStorageAndKeepsNarrowedCopy() {
        const source = `package P
import System

func Observe(in value object?, ref alias object?) string {
    alias = "changed"
    return "${value}"
}
func Select(in value object?) string -> "object"
func Select(in value string) string -> "string"
func WithOther(in value object?, second object) string -> "object"
func WithOther(in value string, second string) string -> "string"
func DeclaredOnly(in left object?, in right object?) string -> "${left}:${right}"
func DeclaredOnly(in left int32, in right int32) string -> "wrong"
func Copy(ref alias object?, in value string) string {
    alias = 42
    return value
}
func Generic[T](in value T) string -> "${typeof(T).Name}:${value}"
func Read(in value object?) string -> "${value}"
func Neighbors(n object?, other object?) {
    if n is string {
        Console.WriteLine(Read(n))
        Console.WriteLine(Read(in true ? n : other))
    }
}
func Run(first object?, boxed object?) {
    var n = first
    Console.WriteLine(Observe(in n, ref n))
    n = first
    if n is string {
        Console.WriteLine(Select(in n))
        Console.WriteLine(WithOther(in n, "q"))
        Console.WriteLine(Generic(in n))
        Console.WriteLine(DeclaredOnly(in n, in n))
        Console.WriteLine(Observe(in n, ref n))
    }
    n = first
    if n is string {
        Console.WriteLine(Copy(value: in n, alias: ref n))
    }
    if boxed is int32 {
        Console.WriteLine(Read(in boxed))
    }
}
Run("original", 42)
Neighbors("original", nil)
`
        let tempDir = Directory.CreateTempSubdirectory("gs_6979_").FullName
        try {
            let appPath = Path.Combine(tempDir, "NarrowedIn.dll")
            let log = Compile(tempDir, source, appPath)
            Assert.True(File.Exists(appPath), log)
            IlVerifier.Verify(appPath)
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, output)
            Assert.Equal(
                string.Join(
                    Environment.NewLine,
                    []string{
                        "changed",
                        "string",
                        "string",
                        "String:original",
                        "original:original",
                        "changed",
                        "original",
                        "42",
                        "original",
                        "original",
                        ""
                    }
                ),
                output
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func ExplicitInPreservesNarrowedInferenceAndImportedOverloads() {
        const library = `using System;
namespace InRetry;
public static class Imported {
    public static string Pick(in string x, string other) => "string";
    public static string Pick(in object x, object other) => "object";
    public static string Generic<T>(in T x) where T : IComparable => typeof(T).Name;
    public static string Storage(in object x) => $"{x}";
    public static string Storage(in int x) => "wrong";
    public static string Mix(in string first, in object second) => $"{first}:{second}";
    public static int Apply(in object x, Func<int, int> f) => f(5);
    public static string Same<T>(in T x, System.Collections.Generic.List<T> values) => typeof(T).Name;
}

public class ImportedSlots {
    public string Value;
    public ImportedSlots(in string x, string y) => Value = "string";
    public ImportedSlots(in object x, object y) => Value = "object";
    public string this[in string x, string y] => "string";
    public string this[in object x, object y] => "object";
    public string ExtensionFirst(in object x) => "instance";
    public string MemberStorage(in object x) => $"{x}";
    public string MemberMix(in string first, in object second) => $"{first}:{second}";
}`
        const source = `package P
import System
import System.Collections.Generic
import InRetry

func Id[T](in x T) T -> x
class RetryOwner {
    shared {
        func Same[T](in first T, second T) string -> typeof(T).Name
        func Reference[T class](in x T) string -> typeof(T).Name
    }
    func Mixed(in first string, in second object?, f (int32) -> int32) int32 -> f(5)
}
func (receiver RetryOwner) Same[T](in first T, second T) string -> typeof(T).Name
func (receiver RetryOwner) Reference[T class](in x T) string -> typeof(T).Name
func (receiver RetryOwner) MixedExtension(in first string, in second object?, f (int32) -> int32) int32 -> f(5)
func MoreRetryShapes(value object, other object?, boxed object) {
    let receiver = RetryOwner()
    if value is string && other is string {
        Console.WriteLine(RetryOwner.Same(in value, boxed))
        Console.WriteLine(receiver.Same(second: boxed, first: in value))
        Console.WriteLine(receiver.Mixed(in value, in other, (q) -> q + 1))
        Console.WriteLine(receiver.MixedExtension(in value, in other, (q) -> q + 1))
    }
    if boxed is int32 {
        Console.WriteLine(RetryOwner.Reference(in boxed))
        Console.WriteLine(receiver.Reference(in boxed))
    }
}
func Pick[T](in x T) string -> "generic"
func Pick(in x string) string -> "nongeneric"
func Optional(in x object, second int32 = 0) string -> "optional"
func Optional(in x string) string -> "string"
func Variadic(in x object, second ...int32) string -> "variadic"
func Variadic(in x string) string -> "string"
func Constrained[T IComparable](in x T) string -> typeof(T).Name
func Count[T](in x List[T]) int32 -> x.Count
func Two[T](in x List[T], other List[T]) int32 -> x.Count + other.Count
class Slots {
    let Value string
    init(in x string, y string) { Value = "string" }
    init(in x object, y object) { Value = "object" }
    func Pick(in x string, y string) string -> "string"
    func Pick(in x object, y object) string -> "object"
    func Apply(in x object, f (int32) -> int32) int32 -> f(5)
    prop this[in x string, y string] string { get { return "string" } }
    prop this[in x object, y object] string { get { return "object" } }
}
func (r Slots) Extension(in x string, y string) string -> "string"
func (r Slots) Extension(in x object, y object) string -> "object"
func (r ImportedSlots) ExtensionFirst(in x string) string -> "extension"
open class A {}
class D : A {}
func Derived(in x D, y int32) string -> "derived"
func Derived(in x A, y object) string -> "base"
func TryDerived(value A) {
    if value is D { Console.WriteLine(Derived(in value, 1)) }
}
func Same[T](in x T, second T) string -> typeof(T).Name
func Reference[T class](in x T) string -> typeof(T).Name
func Mix(in first string, in second object) string -> "${first}:${second}"
class Bx[T] {
    let Value string
    init(in first T, second T) { Value = typeof(T).Name }
}
func RetryShapes(value object, other object, boxed object) {
    if value is string && other is string {
        Console.WriteLine(Mix(in value, in other))
        Console.WriteLine(Imported.Mix(in value, in other))
        Console.WriteLine(ImportedSlots(value, other).MemberMix(in value, in other))
        Console.WriteLine(Imported.Apply(in value, (q) -> q + 1))
        Console.WriteLine(Slots(value, other).Apply(in value, (q) -> q + 1))
        Console.WriteLine(Same(in value, boxed))
        Console.WriteLine(Imported.Same(in value, List[object]()))
        Console.WriteLine(Bx(in value, boxed).Value)
    }
    if boxed is int32 {
        Console.WriteLine(Reference(in boxed))
    }
}
func Run(value object, listValue object, stringsValue object) {
    if value is string {
        let s string = Id(in value)
        Console.WriteLine(s)
        Console.WriteLine(Pick(in value))
        Console.WriteLine(Optional(in value))
        Console.WriteLine(Variadic(in value))
        Console.WriteLine(Constrained(in value))
        Console.WriteLine(Imported.Generic(in value))
        Console.WriteLine(Imported.Pick(in value, "q"))
        Console.WriteLine(Imported.Storage(in value))
        let slots = Slots(in value, "q")
        Console.WriteLine(slots.Value)
        Console.WriteLine(slots.Pick(in value, "q"))
        Console.WriteLine(slots[in value, "q"])
        Console.WriteLine(slots.Extension(in value, "q"))
        let imported = ImportedSlots(in value, "q")
        Console.WriteLine(imported.Value)
        Console.WriteLine(imported[in value, "q"])
        Console.WriteLine(imported.ExtensionFirst(in value))
        Console.WriteLine(imported.MemberStorage(in value))
    }
    if listValue is List[int32] {
        Console.WriteLine(Count(in listValue))
    }
    if stringsValue is List[string] {
        Console.WriteLine(Two(in stringsValue, List[string]()))
    }
}
Run("s", List[int32](), List[string]())
TryDerived(D())
RetryShapes("a", "b", 42)
MoreRetryShapes("a", "b", 42)
`
        let tempDir = Directory.CreateTempSubdirectory("gs_6979_retry_").FullName
        try {
            let reference = CompileCSharp(tempDir, "InRetry", library)
            let appPath = Path.Combine(tempDir, "Retry.dll")
            let log = Compile(tempDir, source, appPath, "/reference:" + reference)
            Assert.True(File.Exists(appPath), log)
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, output)
            Assert.Equal(
                []string{
                    "s",
                    "nongeneric",
                    "string",
                    "string",
                    "String",
                    "String",
                    "string",
                    "s",
                    "string",
                    "string",
                    "string",
                    "string",
                    "string",
                    "string",
                    "extension",
                    "s",
                    "0",
                    "0",
                    "derived",
                    "a:b",
                    "a:b",
                    "a:b",
                    "6",
                    "6",
                    "Object",
                    "Object",
                    "Object",
                    "Object",
                    "Object",
                    "Object",
                    "6",
                    "6",
                    "Object",
                    "Object"
                },
                SplitLines(output)
            )
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Theory
    @InlineData("5", "(5,17,5,18): error GS0154")
    @InlineData("undefinedName", "(5,17,5,30): error GS0125")
    func ExplicitInRetryReportsOnlyTheInvalidArgument(argument string, expected string) {
        let source = `package P
func O(in first object, second string) {}
func Run(n object) {
    if n is string {
        O(in n, ARGUMENT)
    }
}
`.Replace("ARGUMENT", argument)
        let tempDir = Directory.CreateTempSubdirectory("gs_6979_diagnostic_").FullName
        try {
            let log = Compile(tempDir, source, Path.Combine(tempDir, "Invalid.dll"), "/target:library")
            let errorLine = Assert.Single(SplitLines(log).Where((line string) -> line.Contains(": error GS")))
            Assert.Contains(expected, errorLine)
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
                let run = twin
                    .GetType("OrderTwin", throwOnError: true)!!
                    .GetMethod("Run", BindingFlags.Public | BindingFlags.Static)!!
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
                let run = twin
                    .GetType("Twin", throwOnError: true)!!
                    .GetMethod("Run", BindingFlags.Public | BindingFlags.Static)!!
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
    /// @param expectedId The expected id of the only error, which can follow its position.
    @Theory
    @MemberData("RejectedArguments")
    func UnconvertibleOrRefArgument_StillReportsDiagnostic(name string, body string, expectedId string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_4400_diag_").FullName
        try {
            let appPath = Path.Combine(tempDir, name + ".dll")
            let log = Compile(tempDir, "package P\n" + body + "\n", appPath, "/target:library")
            Assert.Contains(expectedId, log, StringComparison.Ordinal)
            Assert.Equal(2, log.Split("error GS").Length)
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
            Assert.Contains("GS0160", ambigIfaceLog, StringComparison.Ordinal)

            let ambigSetOnlyIfaceLog = Compile(tempDir, `package P
import InIdxReviewLib
class Both : IA, IB { }
let u = SetOnlyUnrelatedIfaceArityIdx()
let b = Both()
u[b] = 1`, Path.Combine(tempDir, "AmbigSetOnlyIface.dll"), "/target:library", "/reference:" + csLibPath)
            Assert.Contains("GS0160", ambigSetOnlyIfaceLog, StringComparison.Ordinal)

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
    func Issue6466_UserOmittedInOverloadResolution_IncomparableReportsGS0160_TiedPrefersByValue() {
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
            Assert.Contains("GS0160", reproLog, StringComparison.Ordinal)
            Assert.False(File.Exists(reproPath), "Repro must not compile. Log:\n$reproLog")

            let pairPath = Path.Combine(tempDir, "Pair.dll")
            let pairLog = Compile(tempDir, `package P
func G(a string, in b object) int32 -> 1
func G(a object, b string) int32 -> 2
func Use() int32 -> G("a", "b")`, pairPath, "/target:library")
            Assert.Contains("GS0160", pairLog, StringComparison.Ordinal)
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

        /// Compiles the program, verifies its IL, runs it and compares its output.
        private func AssertVerifiesAndPrints(
            name string,
            source string,
            expectedLines []string,
            ignoredErrorCodes IEnumerable[string]? = nil
        ) {
            let tempDir = Directory.CreateTempSubdirectory("gs_4400_").FullName
            try {
                let appPath = Path.Combine(tempDir, name + ".dll")
                let log = Compile(tempDir, source, appPath)
                Assert.True(File.Exists(appPath), (`'` + "$name" + `' must compile. Log:
` + "$log"))
                IlVerifier.Verify(appPath, ignoredErrorCodes: ignoredErrorCodes)
                let (exit, output) = RunDotnet(appPath)
                Assert.True(exit == 0, (`'` + "$name" + `' must run. Exit ` + "$exit" + `:
` + "$output"))
                Assert.Equal(expectedLines, SplitLines(output))
            } finally {
                Directory.Delete(tempDir, recursive: true)
            }
        }

        /// Gets programs for the storage that each kind of branch of a
        /// conditional `in` argument passes, each with its expected stdout.
        func ConditionalBranches() sequence[[]object] {
            yield []object{"constant-places", `package Places

import System

class Limits {
    shared {
        const Max = 5
    }
}
func Show(in x int32) {
    Console.WriteLine(x)
}
func Run(c bool, d bool, a int32, b int32) {
    const Local = 2
    Show(in c ? a : Top)
    Show(in c ? Local : a)
    Show(in c ? Limits.Max : Top)
    Show(in c ? in a : in Limits.Max)
    Show(in (c ? a : d ? b : Local))
}
const Top = 1
Run(true, true, 8, 9)
Run(false, true, 8, 9)
Run(false, false, 8, 9)`, []string{"8", "2", "5", "8", "8", "1", "8", "1", "5", "9", "1", "8", "1", "5", "2"}}
            yield []object{"constructor-method-lambda", `package Calls

import System

class Reader {
    init(in x string) {
        Console.WriteLine(x)
    }
    func Read(in x string) {
        Console.WriteLine(x)
    }
}
func Run(c bool, a string) {
    let reader = Reader(in c ? a : Name)
    reader.Read(in c ? a : Name)
    let action = () -> reader.Read(in c ? Name : a)
    action()
}
const Name = "constant"
Run(false, "variable")`, []string{"constant", "constant", "variable"}}
            yield []object{"await-in-condition", `package Awaits

import System
import System.Threading.Tasks

func Show(in x int32, y int32) {
    Console.WriteLine(x + y)
}
async func Yes(value bool) bool {
    await Task.Yield()
    return value
}
async func Ten() int32 {
    await Task.Yield()
    return 10
}
async func Run(c bool) {
    var a = 5
    Show(in (await Yes(c)) ? a : Top, await Ten())
}
const Top = 1
Run(true).Wait()
Run(false).Wait()`, []string{"15", "11"}}
            yield []object{"variable-is-not-copied", `package Alias

import System

class Counter {
    shared {
        var A int32 = 1
        var B int32 = 2
    }
}
func Show(in x int32) {
    Counter.A = 10
    Counter.B = 20
    Console.WriteLine(x)
}
Show(in true ? Counter.A : Counter.B)
Show(in false ? Counter.A : Counter.B)`, []string{"10", "20"}}
            yield []object{"narrowed-object-is-not-copied", `package AliasNarrowedText

import System

func Show(in x object, ref y object) {
    y = "new"
    Console.WriteLine(x)
}
func Run(c bool, a object, start object) {
    var o = start
    if o is string {
        Show(in c ? a : o, ref o)
    }
}
Run(false, "a", "old")`, []string{"new"}}
            yield []object{"narrowed-class-is-not-copied", `package AliasClass

import System

open class Animal(Name string) {
}
class Dog(Name string) : Animal(Name) {
}
func Show(in x Animal, ref y Animal) {
    y = Animal("new")
    Console.WriteLine(x.Name)
}
func Run(c bool, a Animal, start Animal) {
    var b = start
    if b is Dog {
        Show(in c ? a : b, ref b)
    }
}
Run(false, Animal("a"), Dog("old"))`, []string{"new"}}
            yield []object{"places-are-not-copied", `package AliasPlaces

import System

struct Pair {
    var X int32
    var Y int32
}
func Show[T](in x T, ref y T, value T) {
    y = value
    Console.WriteLine(x)
}
func Run(c bool) {
    var a = 1
    let items = []int32{2, 3}
    var pair = Pair{X: 4, Y: 5}
    Show(in c ? a : items[1], ref items[1], 13)
    Show(in c ? a : pair.Y, ref pair.Y, 15)
    var tuple = (6, 7)
    Show(in c ? a : tuple.Item2, ref tuple.Item2, 17)
    var span = Span[int32](items)
    Show(in c ? a : span[0], ref span[0], 12)
    Show(in c ? items[0] : (c ? items[1] : a), ref a, 21)
}
Run(false)`, []string{"13", "15", "17", "12", "21"}}
            yield []object{"narrowed-type-parameter-is-not-copied", `package NarrowedTypeParameter

import System

func Show[T](in x T, ref y T, value T) {
    y = value
    Console.WriteLine(x)
}
func Run[T](c bool, a T, start T, value T) {
    var b = start
    if b is string {
        Show[T](in c ? a : b, ref b, value)
    }
}
Run(false, "a", "old", "new")`, []string{"new"}}
            yield []object{"narrowed-field", `package NarrowedField

import System

class Holder {
    let Value object = 5
}
func Show(in x object) {
    Console.WriteLine(x)
}
func Run(c bool, a object, h Holder) {
    if h.Value is int32 {
        Show(in c ? a : h.Value)
    }
}
Run(false, "a", Holder())`, []string{"5"}}
            yield []object{"narrowed-to-interface", `package NarrowedInterface

import System

interface IPet {
    func Name() string;
}
open class Animal {
}
class Dog : Animal, IPet {
    func Name() string -> "dog"
}
func Show(in x Animal) {
    Console.WriteLine(x is Dog)
}
func Run(c bool, b Animal, a Animal) {
    if a is IPet {
        Show(in c ? b : a)
    }
}
Run(false, Animal(), Dog())`, []string{"True"}}
            yield []object{"constant-forms", `package ConstantForms

import System

class Limits {
    const Max = 5
    const Name string? = "limit"
    shared {
        const Min = 1
    }
    func Run(c bool, a int32, text string?) {
        Show(in c ? a : Max)
        Show(in c ? a : (Min))
        Show(in c ? a : Day)
        ShowText(in c ? text : Name)
    }
}
func Show(in x int32) {
    Console.WriteLine(x)
}
func ShowText(in x string?) {
    Console.WriteLine(x)
}
const Day = 7
Limits().Run(false, 2, "text")`, []string{"5", "1", "7", "limit"}}
            yield []object{"iterator", `package Iterates

import System

func Twice(in x int32) int32 -> x * 2
func Values(c bool, a int32) sequence[int32] {
    yield Twice(in c ? a : Top)
    yield Twice(in c ? Top : a)
}
const Top = 5
for value in Values(false, 3) {
    Console.WriteLine(value)
}`, []string{"10", "6"}}
            yield []object{"constant-ends-block", `package BlockBranches

import System

func Show(in x int32) {
    Console.WriteLine(x)
}
func Number() int32 -> 3
func Run(c bool, d bool, a int32) {
    Show(in c ? a : (if d {
        Console.WriteLine("block")
        Top
    } else {
        a
    }))
    Show(in c ? a : (if var n = Number(); n > 2 {
        Top
    } else {
        a
    }))
}
const Top = 1
Run(false, true, 8)
Run(false, false, 8)
Run(true, true, 8)`, []string{"block", "1", "1", "8", "1", "8", "8"}}
            yield []object{"narrowed-variable-ends-block", `package BlockKeepsStorage

import System

func Show(in x object, ref y object) {
    y = "new"
    Console.WriteLine(x)
}
func Run(c bool, d bool, a object, start object) {
    var o = start
    if o is string && a is string {
        Show(in c ? a : (if d {
            Console.WriteLine("block")
            o
        } else {
            a
        }), ref o)
    }
}
Run(false, true, "a", "old")`, []string{"block", "new"}}
            yield []object{"nullable-constant", `package NullableConstant

import System

func Show(in x int32?) {
    Console.WriteLine(x!!)
}
func Text(in x string?) {
    Console.WriteLine(x!!)
}
func Run(c bool, a int32?, t string?) {
    const N int32? = 5
    const S string? = "s"
    if N != nil {
        Show(in c ? a : N)
    }
    if S != nil {
        Text(in c ? t : S)
    }
}
Run(false, 1, "t")`, []string{"5", "s"}}
            // The constant is nil, so the narrowed calls never run; they must still compile.
            yield []object{"narrowed-constant", `package NarrowedConstant

import System

func Show(in x object?) {
    Console.WriteLine(x ?? "nil")
}
func ShowNumber(in x int32) {
    Console.WriteLine(x)
}
func Run(c bool, a object?, i int32) {
    const N object? = nil
    Show(in c ? a : N)
    if N is string {
        Show(in c ? a : N)
        Show(in c ? N : N)
        Show(in c ? a : (c ? N : a))
    }
    if N is int32 {
        ShowNumber(in c ? i : N)
    }
}
Run(true, "a", 1)
Run(false, "a", 1)`, []string{"a", "nil"}}
            yield []object{"named-arguments-await-and-base-initializer", `package NamedArguments

import System
import System.Threading.Tasks

open class Base {
    init(in x int32, y int32) {
        Console.WriteLine(x + y)
    }
}
class Derived : Base {
    shared {
        const Low = 1
    }
    init(c bool, a int32) : base(in c ? a : Low, 100) {
    }
}
func Show(in x int32, y int32) {
    Console.WriteLine(x + y)
}
func Trace(value int32) int32 {
    Console.WriteLine(value)
    return value
}
async func Ten() int32 {
    await Task.Yield()
    return 10
}
async func Run(c bool, a int32) {
    var b = a
    Show(y: Trace(20), x: in c ? b : Top)
    Show(y: await Ten(), x: in c ? b : Top)
    Show(in c ? b : Top, y: await Ten())
}
const Top = 1
Run(false, 5).Wait()
Run(true, 5).Wait()
Derived(false, 5)
Derived(true, 5)`, []string{"20", "21", "11", "11", "20", "25", "15", "15", "101", "105"}}
            yield []object{"narrowed-fields-are-not-copied", `package AliasStructFields

import System

struct Slots {
    var Any object
    var Text string?
    var Number int32?
}
func ShowAny(in x object, ref y object) {
    y = "new"
    Console.WriteLine(x)
}
func ShowText(in x string, ref y string?) {
    y = "new"
    Console.WriteLine(x)
}
func ShowNumber(in x int32?, ref y int32?) {
    y = 7
    Console.WriteLine(x!!)
}
func Run(c bool, any object, text string, number int32?) {
    var s = Slots{Any: "old", Text: "old", Number: 2}
    if s.Any is string {
        ShowAny(in c ? any : s.Any, ref s.Any)
    }
    if s.Text != nil {
        ShowText(in c ? text : s.Text, ref s.Text)
    }
    if s.Number != nil {
        ShowNumber(in c ? number : s.Number, ref s.Number)
    }
}
Run(false, "a", "a", 1)`, []string{"new", "new", "7"}}
            yield []object{"narrowed-nullable-number", `package NarrowedNumber

import System

func Show(in x int32?) {
    Console.WriteLine(x!!)
}
func Run(c bool, a int32?, b int32?) {
    if b != nil {
        Show(in c ? a : b)
    }
}
Run(true, 1, 2)
Run(false, 1, 2)`, []string{"1", "2"}}
            yield []object{"narrowed-object-to-number", `package UnboxedNumber

import System

func Show(in x int32) {
    Console.WriteLine(x)
}
func Run(c bool, a int32, o object) {
    if o is int32 {
        Show(in c ? a : o)
    }
}
Run(true, 1, 2)
Run(false, 1, 2)`, []string{"1", "2"}}
            yield []object{"narrowed-object-to-string", `package NarrowedText

import System

func Show(in x object) {
    Console.WriteLine(x)
}
func Run(c bool, a object, o object) {
    if o is string {
        Show(in c ? a : o)
    }
}
Run(true, "a", "o")
Run(false, "a", "o")`, []string{"a", "o"}}
            yield []object{"narrowed-nullable-string", `package NarrowedString

import System

func Show(in x string) {
    Console.WriteLine(x)
}
func Run(c bool, a string, b string?) {
    if b != nil {
        Show(in c ? a : b)
    }
}
Run(true, "a", "b")
Run(false, "a", "b")`, []string{"a", "b"}}
            yield []object{"class-receiver", `package Receiver

import System

class Node(Name string) {
    func Print(c bool, other Node) {
        PrintName(in c ? this : other)
    }
}
func PrintName(in node Node) {
    Console.WriteLine(node.Name)
}
Node("one").Print(true, Node("two"))
Node("one").Print(false, Node("two"))`, []string{"one", "two"}}
        }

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
            // The temporary of a constant branch must not leave the function.
            yield []object{"conditional-constant-escapes", `func Same(in x int32) ref readonly int32 {
    return ref x
}
func Run(c bool, in a int32) ref readonly int32 {
    const Top = 1
    return ref Same(in c ? a : Top)
}`, "(7,16,7,36): error GS0254"}
            // Nor does the copy of an imported static initonly branch.
            yield []object{"conditional-readonly-static-escapes", `import System

func Same(in x string) ref readonly string {
    return ref x
}
func Run(c bool, in a string) ref readonly string {
    return ref Same(in c ? a : String.Empty)
}`, "error GS0254"}
            yield []object{
                "function-no-conversion",
                "func Top(in x int32) int32 -> x\nfunc Use() { let r = Top(\"s\") }",
                "GS0154"
            }
            yield []object{"constructor-no-conversion", `class C {
    init(in x int32) { }
}
func Use() { let c = C("s") }`, "GS0154"}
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
func Use() { let r = C().F((x int32) -> x + 1, 2) }`, "GS0235"}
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
