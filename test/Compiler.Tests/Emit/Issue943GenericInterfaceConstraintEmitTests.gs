// <copyright file="Issue943GenericInterfaceConstraintEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit
import Xunit.Sdk

/// Issue #943 end-to-end coverage: a type-parameter constraint that names a
/// constructed generic CLR interface — e.g. `func Max[T IComparable[T]](...)`
/// — now parses, binds (so instance members of the constrained interface are
/// available on values of `T`), and emits verifiable IL with a
/// `constrained.`-prefixed `callvirt` plus a matching
/// `GenericParamConstraint` row. These tests round-trip each scenario
/// through compile → IL-verify → run, and assert the constraint is actually
/// enforced (a non-satisfying type argument is a binding error, GS0152).
open class Issue943GenericInterfaceConstraintEmitTests {
    @Fact
    func NonGenericSupertypesRetainNominalConversionsFromSymbolicTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections
import System.Collections.Generic
import System.Runtime.Serialization
import System.Threading.Tasks

class User {}
class Users : List[User] {}
class UsersByName : Dictionary[string, User] {}
interface IUsers[T] : IReadOnlyCollection[T] {}
class Cursor : IEnumerator[User] {
    prop Current User -> User()
    prop (IEnumerator) Current object? -> this.Current
    func MoveNext() bool -> false
    func Reset() {}
    func Dispose() {}
}

func ListViews(users Users, e IEqualityComparer[IEnumerable], c IEqualityComparer[ICollection], l IEqualityComparer[IList]) int32 {
    let en IEnumerable = users
    let co ICollection = users
    let li IList = users
    return e.GetHashCode(users) + c.GetHashCode(users) + l.GetHashCode(users)
}
func DictionaryViews(users UsersByName, d IEqualityComparer[IDictionary], s IEqualityComparer[ISerializable]) int32 {
    let di IDictionary = users
    let se ISerializable = users
    return d.GetHashCode(users) + s.GetHashCode(users)
}
func InterfaceView[T](users IUsers[T], e IEqualityComparer[IEnumerable]) int32 {
    let en IEnumerable = users
    return e.GetHashCode(users)
}
func CursorViews(cursor Cursor, d IEqualityComparer[IDisposable], e IEqualityComparer[IEnumerator]) int32 {
    let di IDisposable = cursor
    let en IEnumerator = cursor
    return d.GetHashCode(cursor) + e.GetHashCode(cursor)
}
func TaskView(tasks IEnumerable[Task[User]], e IEqualityComparer[IEnumerable[Task]]) int32 {
    let en IEnumerable[Task] = tasks
    return e.GetHashCode(tasks)
}
func NestedViews[E](list List[List[E]], array []List[E], e IEqualityComparer[IEnumerable[IEnumerable]]) int32 {
    let li IEnumerable[IEnumerable] = list
    let ar IEnumerable[IEnumerable] = array
    return e.GetHashCode(list) + e.GetHashCode(array)
}
func DelegateView[E](f Func[List[E]], e IEqualityComparer[Func[IEnumerable]]) int32 {
    let fn Func[IEnumerable] = f
    return e.GetHashCode(f)
}`, "nongeneric-symbolic-supertypes", executable: false)
        IlVerifier.Verify(dll)
    }

    @Fact
    func Max_With_IComparableConstraint_Roundtrips_Int32() {
        let source = `package P
import System

func Max[T IComparable[T]](a T, b T) T {
    if a.CompareTo(b) > 0 { return a }
    return b
}

Console.WriteLine(Max[int32](3, 7))
Console.WriteLine(Max[int32](10, 2))`
        let output = CompileAndRun(source)
        Assert.Equal("7${Environment.NewLine}10${Environment.NewLine}", output)
    }

    @Fact
    func Max_With_IComparableConstraint_Roundtrips_String() {
        let source = `package P
import System

func Max[T IComparable[T]](a T, b T) T {
    if a.CompareTo(b) > 0 { return a }
    return b
}

Console.WriteLine(Max[string]("apple", "banana"))
Console.WriteLine(Max[string]("zebra", "yak"))`
        let output = CompileAndRun(source)
        Assert.Equal("banana${Environment.NewLine}zebra${Environment.NewLine}", output)
    }

    @Fact
    func AreEqual_With_IEquatableConstraint_Roundtrips() {
        let source = `package P
import System

func AreEqual[T IEquatable[T]](a T, b T) bool {
    return a.Equals(b)
}

Console.WriteLine(AreEqual[int32](5, 5))
Console.WriteLine(AreEqual[int32](5, 6))
Console.WriteLine(AreEqual[string]("hi", "hi"))`
        let output = CompileAndRun(source)
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}True${Environment.NewLine}", output)
    }

    @Fact
    func Max_With_NonComparableTypeArgument_IsBindingError() {
        let source = `package P
import System

struct Box {
    var value int32
}

func Max[T IComparable[T]](a T, b T) T {
    if a.CompareTo(b) > 0 { return a }
    return b
}

var x = Box{value: 1}
var y = Box{value: 2}
var z = Max[Box](x, y)`
        let diagnostics = CompileExpectingFailure(source)
        Assert.Contains("GS0152", diagnostics)
        Assert.Contains("does not satisfy", diagnostics)
    }

    @Fact
    func InheritedImportedMethodUsesTheSameSlotOnBothReceiverKinds() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package P
import System

interface IFirst[T] : IComparable[T], IFormattable {}
interface ISecond[T] : IFirst[T] {}
interface IThird[T] : ISecond[T] {
    func ToString(n int32) string;
}

struct Value : IThird[Value] {
    public func CompareTo(other Value) int32 -> 7
    public func ToString(n int32) string -> "source"
    public func ToString(format string?, provider IFormatProvider?) string -> format ?? "none"
}

func FromParameter[T IThird[T]](item T) string -> item.ToString("constraint", nil)
func FromInterface(item IThird[Value]) string -> item.ToString("interface", nil)
func Compare[T IThird[T]](item T) int32 -> item.CompareTo(item)
func FromNullable(item IThird[Value]?) string? -> item?.ToString("nullable", nil)
func Main() {
    let item = Value{}
    Console.WriteLine(FromParameter[Value](item))
    Console.WriteLine(FromInterface(item))
    Console.WriteLine(Compare[Value](item))
    Console.WriteLine(FromNullable(item))
    Console.WriteLine(FromNullable(nil) ?? "none")
    let surface IThird[Value] = item
    Console.WriteLine(surface.ToString(3))
}`
        let dll = fixture.Compile(source, "inherited-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("constraint\ninterface\n7\nnullable\nnone\nsource\n", fixture.Run(dll))
    }

    @Fact
    func ImportedConstraintApplicabilityUsesSubstitutedValueAndStorageTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let control = fixture.Compile(`package P
import System
import System.Collections.Generic

func Copy[E, T IList[E]](items T, destination []E) { items.CopyTo(destination, 0) }
func Read[T IDictionary[string, int32]](items T) int32 {
    var value int32 = 0
    items.TryGetValue("key", out value)
    return value
}
func Find[T IList[int32?]](items T) int32 -> items.IndexOf(nil)
func Main() {
    let items = List[int32]{4}
    let destination = []int32{0}
    Copy[int32, List[int32]](items, destination)
    Console.WriteLine(destination[0])
    Console.WriteLine(Read[Dictionary[string, int32]](Dictionary[string, int32]{"key": 5}))
    Console.WriteLine(Find[List[int32?]](List[int32?]{nil}))
}`, "substituted-slots", executable: true)
        IlVerifier.Verify(control)
        Assert.Equal("4\n5\n0\n", fixture.Run(control))

        let (code, output) = fixture.TryCompile(`package P
import System.Collections.Generic
func Copy[E, T IList[E]](items T, destination []object) { items.CopyTo(destination, 0) }
func Read[E, T IDictionary[string, E]](items T) {
    var value object = "wrong"
    items.TryGetValue("key", out value)
}
interface IStore[E] : ICollection[List[E]] {}
func Store[E, T IStore[E]](items T, value List[object]) { items.Add(value) }
interface IRead[E] : IDictionary[string, E] {}
func ReadInherited[E, T IRead[E]](items T) {
    var value object = "wrong"
    items.TryGetValue("key", out value)
}`, "wrong-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("wrong-slots.gs(3,65,3,87): error GS0159:", output)
        Assert.Contains("wrong-slots.gs(6,11,6,40): error GS0159:", output)
        Assert.Contains("wrong-slots.gs(9,69,9,74): error GS0154:", output)
        Assert.Contains("wrong-slots.gs(13,11,13,40): error GS0159:", output)
    }

    @Fact
    func SubstitutedInterfaceSlotAcceptsNominalSourceUpcast() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic

open class Base {}
class Derived : Base {}
func Add(values ISet[Base]) bool -> values.Add(Derived())
Console.WriteLine(Add(HashSet[Base]()))`, "nominal-source-upcast", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\n", fixture.Run(dll))
    }

    @Fact
    func InheritedEquatableChoosesTheSlotThatAcceptsTheArgument() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System

enum E { A }
interface IEquality : IEquatable[[]E] {}
class Eq : IEquality {
    private func (IEquatable[[]E]) Equals(values []?E) bool -> false
    public override func Equals(value object?) bool -> true
    public override func GetHashCode() int32 -> 0
}

func Call[T IEquality](item T, value object, expected []E) {
    Console.WriteLine(item.Equals(value))
    Console.WriteLine(item.Equals(expected))
}
func Main() { Call[Eq](Eq(), "x", []E{E.A}) }`, "equatable-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nFalse\n", fixture.Run(dll))
    }

    @Fact
    func ImportedGenericMethodsAndDefaultOverloadsUseTheirDeclaringInterface() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contracts = fixture.CompileCSharp(`namespace Slots;
public interface IContract<T> {
    U Echo<U>(U value);
    string Pick(int value) => "number";
    string Pick(string value) => "text";
}`, "Slots")
        let dll = fixture.Compile(`package P
import System
import Slots

interface ILocal : IContract[int32] {}
class Local : ILocal {
    private func (IContract[int32]) Echo[U](value U) U -> value
}

func Read[T ILocal](item T) int32 -> item.Echo[int32](3)
func Pick[T ILocal](item T) string -> item.Pick(3) + item.Pick("x")
func ReadInterface(item ILocal) int32 -> item.Echo[int32](5)
func Main() {
    let item = Local()
    Console.WriteLine(Read[Local](item))
    Console.WriteLine(Pick[Local](item))
    Console.WriteLine(ReadInterface(item))
}`, "generic-slots", executable: true, "/r:" + contracts)
        IlVerifier.Verify(dll, []string{contracts})
        Assert.Equal("3\nnumbertext\n5\n", fixture.Run(dll))
    }

    @Fact
    func DiamondUsesOneConstructedEnumeratorSlot() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic

interface ILeft[E] : IEnumerable[E] {}
interface IRight[E] : IEnumerable[E] {}
interface IDiamond[E] : ILeft[E], IRight[E] {}
class Values : List[int32], IDiamond[int32] {}

func Enumerate[E, T IDiamond[E]](value T) IEnumerator[E] -> value.GetEnumerator()
func Main() {
    let values = Values()
    values.Add(6)
    let enumerator = Enumerate[int32, Values](values)
    enumerator.MoveNext()
    Console.WriteLine(enumerator.Current)
}`, "diamond-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("6\n", fixture.Run(dll))
    }

    @Fact
    func ConcreteImportedSlotsRejectArgumentsThatOnlyFitAfterErasure() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package P
import System
import System.Collections.Generic
interface IArray : IComparable[[]object] {}
func Array[E](probe IArray, value []E) int32 -> probe.CompareTo(value)
func ListArg[E](probe IComparable[List[object]], value List[E]) int32 -> probe.CompareTo(value)
func SequenceArg[E, T ICollection[IEnumerable[object]]](probe T, value IEnumerable[E]) { probe.Add(value) }
func DelegateArg[E, T ICollection[Action[object]]](probe T, value Action[E]) { probe.Add(value) }
func ClassArg[E, T List[List[object]]](probe T, value List[E]) { probe.Add(value) }
func Reverse[E, T ICollection[IEnumerable[E]]](probe T, value []object) { probe.Add(value) }`, "concrete-erased-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("concrete-erased-slots.gs(5,55,5,71): error GS0159:", output)
        Assert.Contains("concrete-erased-slots.gs(6,90,6,95): error GS0154:", output)
        Assert.Contains("concrete-erased-slots.gs(7,100,7,105): error GS0154:", output)
        Assert.Contains("concrete-erased-slots.gs(8,90,8,95): error GS0154:", output)
        Assert.Contains("concrete-erased-slots.gs(9,76,9,81): error GS0154:", output)
        Assert.Contains("concrete-erased-slots.gs(10,85,10,90): error GS0154:", output)
    }

    @Fact
    func ArrayArgumentsKeepTheirNullableSequenceInterfaceConversions() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic
enum K { A }
class D {}
func Compare[E](c IComparer[IEnumerable[E]], a []E, b []E) int32 -> c.Compare(a, b)
func Equal[E](c IEqualityComparer[IReadOnlyList[E]], a []E, b []E) bool -> c.Equals(a, b)
func EnumEqual(c IEqualityComparer[IEnumerable[K]], a []K, b []K) bool -> c.Equals(a, b)
func Optional(c ICollection[IEnumerable[D]?], a []D) { c.Add(a) }
func Write[E, T IDictionary[string, IEnumerable[E]?]](c T, a []E) { c.Add("a", a) }
func Main() {
    let a = []int32{1}
    let k = []K{K.A}
    let d = []D{D()}
    let c = List[IEnumerable[D]?]()
    Optional(c, d)
    let m = Dictionary[string, IEnumerable[int32]?]()
    Write[int32, Dictionary[string, IEnumerable[int32]?]](m, a)
    Console.WriteLine(c.Count)
    Console.WriteLine(m.Count)
    Console.WriteLine(Equal[int32](EqualityComparer[IReadOnlyList[int32]].Default, a, a))
    Console.WriteLine(EnumEqual(EqualityComparer[IEnumerable[K]].Default, k, k))
}`, "nullable-sequence-arguments", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("1\n1\nTrue\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func SubstitutedSlotsRejectErasedNestedArraysAndSameDefinitionProjections() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package P
import System
import System.Collections.Generic
class D {}
func Nested[E](x IEqualityComparer[[][]IEnumerable[E]], a [][][]object) int32 -> x.GetHashCode(a)
func DelegateElement[E](x IEqualityComparer[[]Func[IEnumerable[E]]], a []Func[[]object]) int32 -> x.GetHashCode(a)
func NoCopy[E](x ICollection[List[E]]) { x.Add(List[int32]{42}) }
func NoCopyClosed(x ICollection[List[D]]) { x.Add(List[int32]{42}) }
func TupleElement[E](x ICollection[(Func[E], int32)], a (Func[object], int32)) { x.Add(a) }`, "nominal-substituted-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(5, output.Split("error GS0154:").Length - 1)
        Assert.Contains("nominal-substituted-slots.gs(5,96,5,97): error GS0154:", output)
    }

    @Fact
    func ConstrainedComparersUseNominalArrayCovariance() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic
open class B {}
class D : B {}
class Comparer : IComparer[[]B] {
    public func Compare(a []?B, b []?B) int32 -> object.ReferenceEquals(a, b) ? 1 : 0
}
class NullableComparer : IComparer[[]?B] {
    public func Compare(a []?B, b []?B) int32 -> object.ReferenceEquals(a, b) ? 1 : 0
}
func Compare[T IComparer[[]B]](c T, a []D) int32 -> c.Compare(a, a)
func CompareNullable[T IComparer[[]?B]](c T, a []D) int32 -> c.Compare(a, a)
let comparer = Comparer()
let values = []D{D()}
Console.WriteLine(Compare[Comparer](comparer, values))
Console.WriteLine(CompareNullable[NullableComparer](NullableComparer(), values))`, "nominal-array-covariance", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("1\n1\n", fixture.Run(dll))

        let (code, output) = fixture.TryCompile(`package P
import System.Collections.Generic
class D {}
func Nested[E](c IComparer[[]IEnumerable[E]], a [][]string) int32 -> c.Compare(a, a)
func NullableNested[E](c IComparer[[]?IEnumerable[E]], a [][]object) int32 -> c.Compare(a, a)
func ListElement[E](c IComparer[[]IEnumerable[E]], a []List[object]) int32 -> c.Compare(a, a)
func Closed(c IComparer[[]IEnumerable[D]], a [][]object) int32 -> c.Compare(a, a)`, "no-erased-array-covariance", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(8, output.Split("error GS0154:").Length - 1)
        Assert.Contains("no-erased-array-covariance.gs(4,80,4,81): error GS0154:", output)
    }

    @Fact
    func RejectedArrayAndValueTypeViewsReportEveryBadArgument() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package P
import System
import System.Collections.Generic
import System.Collections.Immutable
func Nested[E](c ICollection[IEnumerable[IEnumerable[E]]], values [][]object) { c.Add(values) }
func Segment[E](c ICollection[IEnumerable[object]?], values ArraySegment[E]) { c.Add(values) }
func Immutable[E](c ICollection[IEnumerable[object]?], values ImmutableArray[E]) { c.Add(values) }
func Compare[E](c IComparer[E], a object, b object) int32 -> c.Compare(a, b)
func Set[E, T IDictionary[E, E]](c T, a object, b object) { c.Add(a, b) }`, "rejected-sequence-arguments", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(7, output.Split("error GS0154:").Length - 1)
        Assert.Contains("rejected-sequence-arguments.gs(5,87,5,93): error GS0154:", output)
        Assert.Contains("rejected-sequence-arguments.gs(6,86,6,92): error GS0154:", output)
        Assert.Contains("rejected-sequence-arguments.gs(7,90,7,96): error GS0154:", output)
        Assert.Contains("requires a value of type 'E!' but was given a value of type 'object'", output)
    }

    @Fact
    func SubstitutedSlotsRetainBoxingAndNullableLifting() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic
interface IShape { func Number() int32; }
struct Square : IShape { public func Number() int32 -> 7 }
enum Kind { First, Second }
func Add[T IShape](items ICollection[IShape], value T) { items.Add(value) }
func AddKind(items IList[Kind?], value Kind) { items.Add(value) }
func Main() {
    let shapes = List[IShape]()
    Add[Square](shapes, Square{})
    Console.WriteLine(shapes[0].Number())
    let kinds = List[Kind?]()
    AddKind(kinds, Kind.Second)
    Console.WriteLine(kinds[0] == Kind.Second)
}`, "boxing-and-nullable", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("7\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func SubstitutedConstraintSlotsRetainArrayUpcastsAndForwardedBounds() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic
open class Base {}
class Derived : Base {}
enum Kind { First, Second }
func Array[T ICollection[[]Base]](probe T, value []Derived) { probe.Add(value) }
func Forward[F, E F, T ICollection[F]](probe T, value E) { probe.Add(value) }
func Zero[T ICollection[Kind]](probe T) { probe.Add(0) }
func Main() {
    let arrays = List[[]Base]()
    let source = []Derived{Derived()}
    Array[List[[]Base]](arrays, source)
    Console.WriteLine(object.ReferenceEquals(source, arrays[0]))
    let values = List[Base]()
    let value = Derived()
    Forward[Base, Derived, List[Base]](values, value)
    Console.WriteLine(object.ReferenceEquals(value, values[0]))
    let kinds = List[Kind]()
    Zero[List[Kind]](kinds)
    Console.WriteLine(kinds[0] == Kind.First)
}`, "constraint-conversions", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nTrue\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func OverlappingErasedSlotsAreTestedBeforeTheyAreDeduplicated() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
open class D1 {}
class D2 : D1 {}
interface IBoth : IEquatable[D1], IEquatable[D2] {}
class Both : IBoth {
    private func (IEquatable[D1]) Equals(value D1?) bool -> true
    private func (IEquatable[D2]) Equals(value D2?) bool -> false
    public override func Equals(value object?) bool -> value is string
    public override func GetHashCode() int32 -> 0
}
func Check[T IBoth](receiver T, value object) {
    Console.WriteLine(receiver.Equals(value))
    Console.WriteLine(receiver.Equals(D1()))
    Console.WriteLine(receiver.Equals(D2()))
}
func Main() { Check[Both](Both(), "object") }`, "collapsed-owners", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nTrue\nFalse\n", fixture.Run(dll))
    }

    @Fact
    func ConcreteEquatableSlotsDoNotHideObjectEqualsAfterErasure() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package P
import System
import System.Collections.Generic
enum K { A }
interface IProbe : IEquatable[List[object]], IEquatable[IEnumerable[object]], IEquatable[int32] {}
class Probe : IProbe {
    private func (IEquatable[List[object]]) Equals(value List[object]?) bool -> false
    private func (IEquatable[IEnumerable[object]]) Equals(value IEnumerable[object]?) bool -> false
    private func (IEquatable[int32]) Equals(value int32) bool -> false
    public override func Equals(value object?) bool -> true
    public override func GetHashCode() int32 -> 0
}
func Check[E](receiver IProbe, list List[E], array []E) {
    Console.WriteLine(receiver.Equals(list))
    Console.WriteLine(receiver.Equals(array))
    Console.WriteLine(receiver.Equals(K.A))
    Console.WriteLine(receiver.Equals(1))
}
func Main() { Check[int32](Probe(), List[int32]{1}, []int32{2}) }`, "concrete-equals-slots", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nTrue\nTrue\nFalse\n", fixture.Run(dll))
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue943_emit_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(
                        []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                    )
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, "compile failed ($compileExit): $compileOut$compileErr")
                IlVerifier.Verify(outPath)
                let runtimeConfigPath = Path.ChangeExtension(outPath, "runtimeconfig.json")
                File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                let psi = ProcessStartInfo("dotnet", "exec \"" + outPath + "\""){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false
                }
                using let proc = Process.Start(psi)!!
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                proc.WaitForExit()
                if proc.ExitCode != 0 {
                    throw XunitException("exited " + proc.ExitCode.ToString() + `
stdout:
` + stdout + `
stderr:
` + stderr)
                }
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    // Best-effort cleanup; ignore.
                }
            }
        }

        private func CompileExpectingFailure(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue943_err_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(
                        []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                    )
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                let combined = compileOut.ToString() + compileErr.ToString()
                Assert.True(compileExit != 0, "expected compile to fail but it succeeded: $combined")
                return combined
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    // Best-effort cleanup; ignore.
                }
            }
        }
    }
}
