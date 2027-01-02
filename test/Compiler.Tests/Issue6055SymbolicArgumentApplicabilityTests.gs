package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Text
import Xunit

class Issue6055SymbolicArgumentApplicabilityTests {
    @Fact
    func ImportedNullableArgumentsSurviveOuterWidening() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(NullableArgumentsContract, "NullableArguments7178")
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import System.Threading.Tasks
import NullableArguments7178

func Take(items List[Item?]?) int32 {
    if let present = items { return present.Count }
    return -1
}

func ReturnTask() Task[Item?]? -> Api.Fetch()

async func (task Task[T]?) FetchValue[T]() T {
    return await task!!
}

async func Main() Task {
    let task Task[Item?]? = Api.Fetch()
    let result = await ReturnTask()!!.FetchValue[Item?]()
    Console.WriteLine(result == nil)
    if let resultTask = task { Console.WriteLine(await resultTask.FetchValue[Item?]() == nil) }
    Console.WriteLine(Take(Api.FetchList()))
    let valueTask ValueTask[Item]? = Api.FetchValueTask()
    Console.WriteLine(valueTask != nil)
}
`, "nullable-arguments-widen", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("True\nTrue\n1\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func ImportedNullableArgumentsKeepGenericReceiverWhenResultIsUnused() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(NullableArgumentsContract, "NullableArguments7178")
        let dll = fixture.Compile(`import System
import System.Threading.Tasks
import NullableArguments7178

async func (task Task) Choose() {
    await task
    Console.WriteLine("base")
}

async func (task Task[T]?) Choose[T]() T {
    let result = await task!!
    Console.WriteLine("generic")
    return result
}

async func Main() Task {
    await Api.Fetch().Choose()
}
`, "nullable-arguments-unused-result", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("generic\n", fixture.Run(dll))
    }

    @Fact
    func CallableCarriersRetainNominalTypeArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let shapes = []string{
            "@T@",
            "[](@T@)",
            "[2](@T@)",
            "[][](@T@)",
            "[,](@T@)",
            "[]?(@T@)",
            "map[string, (@T@)]",
            "sequence[(@T@)]",
            "chan[(@T@)]",
            "((@T@), int32)",
            "List[[](@T@)]",
            "[]List[(@T@)]",
            "Dictionary[string, [](@T@)]",
            "IEnumerable[[](@T@)]",
            "Func[[](@T@)]"
        }
        let header = `import System
import System.Collections.Generic
class Item {}
`
        let pairs = [](Source string, Target string, Compatible bool){
            ("() -> List[Item]", "() -> List[Item]", true),
            ("() -> List[object]", "() -> List[Item]", false),
            ("(List[Item]) -> int64", "(List[object]) -> int64", false),
            ("() -> List[object]", "() -> List[string]", false)
        }
        for var p = 0; p < pairs.Length; p++ {
            let pair = pairs[p]
            let name = "callable-carriers-${p}"
            let source = StringBuilder(header)
            for var i = 0; i < shapes.Length; i++ {
                let fromType = shapes[i].Replace("@T@", pair.Source)
                let toType = shapes[i].Replace("@T@", pair.Target)
                source.AppendLine("func Case${i}(x ${fromType}) { let y ${toType} = x }")
            }
            let (code, diagnostics) = fixture.TryCompile(source.ToString(), name, executable: false)
            if pair.Compatible {
                Assert.True(code == 0, diagnostics)
            } else {
                Assert.NotEqual(0, code)
                let errors = diagnostics.Split(": error ")
                Assert.Equal(shapes.Length, errors.Length - 1)
                for var i = 0; i < shapes.Length; i++ {
                    Assert.Contains("${name}.gs(${i + 4},", errors[i])
                    Assert.Matches("^(GS015[56]: Cannot convert type|GS0490: Cannot project type)", errors[i + 1])
                }
            }
        }
    }

    @Fact
    func CallableSliceConversionsRejectMismatchesInEveryAssignmentContext() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System.Collections.Generic
class Item {}
class Slots {
    var Field []() -> List[Item] = []() -> List[Item]{}
    prop this[i int32] []() -> List[Item] {
        get { return Field }
        set { Field = value }
    }
}
func Take(x []() -> List[Item]) {}
func Let(x []() -> List[object]) { let y []() -> List[Item] = x }
func Return(x []() -> List[object]) []() -> List[Item] -> x
func Argument(x []() -> List[object]) { Take(x) }
func StoreField(x []() -> List[object], s Slots) { s.Field = x }
func StoreIndex(x []() -> List[object], s Slots) { s[0] = x }
func Tuple(x []() -> List[object]) { let y ([]() -> List[Item], int32) = (x, 0) }
func Lambda(x []() -> List[object]) { let y () -> []() -> List[Item] = () -> x }
func If(x []() -> List[object], flag bool) { let y []() -> List[Item] = if flag { x } else { []() -> List[Item]{} } }
func Nested(x [][]() -> List[object]) { let y [][]() -> List[Item] = x }
func Parameter(x [](List[Item]) -> int64) [](List[object]) -> int64 -> x
func Open[T](x []() -> List[object]) []() -> List[T] -> x
func FixedLength(x []sequence[[2]int32]) { let y []sequence[[3]int32] = x }
`
        let (code, diagnostics) = fixture.TryCompile(source, "callable-slice-contexts", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(12, diagnostics.Split(": error ").Length - 1)
        for var line = 11; line <= 21; line++ {
            let id = if line == 13 { "GS0154" } else { "GS0156" }
            Assert.Matches("callable-slice-contexts\\.gs\\(${line},[0-9]+,${line},[0-9]+\\): error ${id}:", diagnostics)
        }
        Assert.Contains("callable-slice-contexts.gs(22,73,22,74): error GS0155:", diagnostics)
    }

    @Fact
    func CallableSlicesPreserveMatchingDelegatesAndCheckExplicitCasts() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
class Item { var Value int32 = 42 }
func Echo[T](f []() -> List[T]) []() -> List[T] -> f
func CastParameters(x [](List[Item]) -> int64) [](List[object]) -> int64 -> cast[[](List[object]) -> int64](x)
let values = []() -> List[Item]{() -> List[Item]{Item()}}
let delegates []Func[List[Item]] = values
let again []() -> List[Item] = delegates
Console.WriteLine(Echo[Item](again)[0]()[0].Value)
let other = []() -> List[object]{() -> List[object]{"other"}}
try { Console.WriteLine(cast[[]() -> List[Item]](other).Length) }
catch (ex InvalidCastException) { Console.WriteLine("checked return") }
let parameters = [](List[Item]) -> int64{(items List[Item]) -> int64(items.Count)}
try { Console.WriteLine(CastParameters(parameters).Length) }
catch (ex InvalidCastException) { Console.WriteLine("checked parameter") }
Console.WriteLine(List[List[Item]]{List[Item]{Item()}}[0][0].Value)
Console.WriteLine(Dictionary[string, List[Item]]{"key": List[Item]{Item()}}["key"][0].Value)
let readers = []in chan[Item]{}
Console.WriteLine(List[IEnumerable[in chan[Item]]]{readers}.Count)
`, "matching-callable-carriers", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("42\nchecked return\nchecked parameter\n42\n42\n1\n", fixture.Run(dll))
    }

    @Fact
    func CollectionInitializersDoNotFallBackToUntypedCollectionSlots() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(`import System.Collections.Generic
class Item {}
class Other {}
func InList() { let values = List[List[Item]]{List[Other]()} }
func InDictionary() { let values = Dictionary[string, List[Item]]{"key": List[Other]()} }
func InChannels(x []chan[Item]) { let values = List[IEnumerable[in chan[Item]]]{x} }
`, "reject-untyped-initializers", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(3, diagnostics.Split(": error ").Length - 1)
        Assert.Contains("reject-untyped-initializers.gs(4,47,4,60): error GS0154:", diagnostics)
        Assert.Contains("reject-untyped-initializers.gs(5,74,5,87): error GS0154:", diagnostics)
        Assert.Contains("reject-untyped-initializers.gs(6,81,6,82): error GS0155:", diagnostics)
    }

    @Fact
    func ArrayCallsUseTypedMethodsRatherThanExplicitListSlots() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions
struct Pt : IEquatable[Pt] {
    var X int32
    var Tag string
    func Equals(other Pt) bool -> other.X == X
}
enum Kind { One, Two }
let first = Pt{X: 1, Tag: "a"}
let second = Pt{X: 2, Tag: "b"}
let equal = Pt{X: 2, Tag: "different"}
let items = []Pt{first, second}
let fixedItems = [2]Pt{first, second}
Console.WriteLine(items.Contains(equal))
Console.WriteLine(items.IndexOf(equal))
Console.WriteLine(fixedItems.Contains(equal))
Console.WriteLine(fixedItems.IndexOf(equal))
let tree Expression[Func[Pt, bool]] = (value Pt) -> items.Contains(value)
let call = cast[MethodCallExpression](tree.Body)
Console.WriteLine(call.Method.DeclaringType?.Name)
Console.WriteLine(tree.Compile()(equal))
let contains Func[Pt, bool] = items.Contains
Console.WriteLine(contains(equal))
let kinds = []Kind?{Kind.One, Kind.Two}
let hasKind Func[Kind?, bool] = kinds.Contains
Console.WriteLine(hasKind(Kind.Two))
let typed IList[Pt] = items
Console.WriteLine(typed.Contains(equal))
Console.WriteLine(typed.IndexOf(equal))
Console.WriteLine(typed.Count)
Console.WriteLine(items.Count)
Console.WriteLine(List[Pt]{equal}.IsReadOnly)
`, "array-typed-collection-dispatch", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\n1\nTrue\n1\nEnumerable\nTrue\nTrue\nTrue\nTrue\n1\n2\n2\nFalse\n", fixture.Run(dll))

        let (code, output) = fixture.TryCompile(`import System
class Item {}
func Add(items []Item) { items.Add(Item()) }
func Remove(items []Item) { items.Remove(Item()) }
func Insert(items [1]Item) { items.Insert(0, Item()) }
`, "array-explicit-collection-members", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(3, output.Split(": error GS0577:").Length - 1)
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func NullableArrayAndSpanConversionsRejectDifferentElementTypes(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(`import System
import System.Collections.Generic
class A {}
struct Entry { var N int32 }
enum Tag { First, Second }
class Holder { var Slot []?List[A] = nil }
func Take(x []?List[A]) {}
func Return(x []List[object]) []?List[A] { return x }
func Let(x []List[object]) { let y []?List[A] = x }
func Field(x []List[object], holder Holder) { holder.Slot = x }
func Argument(x []List[object]) { Take(x) }
func StructArray(x []List[object]) []?List[Entry] { return x }
func EnumArray(x []List[int32]) []?List[Tag] { return x }
func SpanConstructor(x []List[object]) { let span = ReadOnlySpan[List[A]](x) }
`, "nullable-array-element", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(7, diagnostics.Split(": error ").Length - 1)
        for var line = 8; line <= 14; line++ {
            let id = if line == 11 { "GS0154" } else { "GS0155" }
            Assert.Matches("nullable-array-element\\.gs\\(${line},[0-9]+,${line},[0-9]+\\): error ${id}:", diagnostics)
        }
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func NullableArrayAndSpanConversionsKeepMatchingElementTypes(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
class A { var N int32 = 42 }
func Lift(x []List[A]) []?List[A] { return x }
func Empty() []?List[A] { return nil }
let items = []List[A]{List[A]{A()}}
Console.WriteLine(Lift(items)!![0][0].N)
Console.WriteLine(Empty() == nil)
Console.WriteLine(ReadOnlySpan[List[A]](items)[0][0].N)
Console.WriteLine(Memory[List[A]](items).Span[0][0].N)
`, "matching-nullable-array-element", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("42\nTrue\n42\n42\n", fixture.Run(dll))
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func CompositeArrayIndexOfUsesTheApplicableExtension(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Linq
class Id : IEquatable[Id] {
    var X int32
    func Equals(other Id?) bool -> other != nil && other.X == X
}
func Find(items [](Id, int32), value (Id, int32)) int32 -> items.IndexOf(value)
func FindNested(items [][]Id, value []Id) int32 -> items.IndexOf(value)
let items = [](Id, int32){(Id{X: 1}, 1)}
let equal = (Id{X: 1}, 1)
Console.WriteLine(items.Contains(equal))
Console.WriteLine(Find(items, equal))
let inner = []Id{Id{X: 1}}
Console.WriteLine(FindNested([][]Id{inner}, inner))
`, "tuple-array-index", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\n0\n0\n", fixture.Run(dll))
        Assert.Equal(typeof(MemoryExtensions), Assert.Single(ReadNamedCalls(dll, "Find", "IndexOf")).DeclaringType)
        Assert.Equal(
            typeof(MemoryExtensions),
            Assert.Single(ReadNamedCalls(dll, "FindNested", "IndexOf")).DeclaringType
        )
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ArrayCallsRejectArgumentsThatDoNotFitTheRealElementType(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(`import System
import System.Linq
class Item {}
class Other {}
func Check(items [](Item, int32), numbers []int32) {
    items.IndexOf((Other(), 1))
    items.IndexOf(nil)
    numbers.IndexOf(nil)
    items.Add((Item(), 1))
    items.Remove((Item(), 1))
    items.Insert(0, (Item(), 1))
}
`, "array-rejected-arguments", false, fixture.ReferencePackArguments(true))
        Assert.NotEqual(0, code)
        Assert.Equal(6, diagnostics.Split(": error ").Length - 1)
        for var line = 6; line <= 11; line++ {
            Assert.Contains("array-rejected-arguments.gs(${line},", diagnostics)
        }
        Assert.DoesNotContain("GS9998", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ArrayExtensionInfersTheNominalSourceDelegate(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Linq
class Item {}
delegate D(value Item) Item;
func Contains(values []D, candidate D) bool -> values.Contains(candidate)
let first D = (value Item) -> value
let other D = (value Item) -> Item()
Console.WriteLine(Contains([]D{first}, first))
Console.WriteLine(Contains([]D{first}, other))
`, "array-nominal-delegate", true, fixture.ReferencePackArguments(true))
        IlVerifier.Verify(dll)
        Assert.Equal("True\nFalse\n", fixture.Run(dll))
        let call = Assert.Single(ReadNamedCalls(dll, "Contains", "Contains"))
        Assert.Equal("D", Assert.Single(call.GetGenericArguments()).Name)
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ExpressionTreeCollectionInitializersUseNominalAdd(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Linq.Expressions
class C { var N int32 }
func BuildTrees() List[Expression[Func[C, bool]]] ->
    List[Expression[Func[C, bool]]]{ (c C) -> c.N == 1, (c) -> c.N == 2 }
let one = C{N: 1}
let two = C{N: 2}
let trees = BuildTrees()
Console.WriteLine(trees[0].Compile()(one))
Console.WriteLine(trees[1].Compile()(one))
let compare = List[Expression[Func[C, int32, bool]]]{
    (c C, n int32) -> c.N == n,
    (c, n) -> c.N > n
}
Console.WriteLine(compare[0].Compile()(two, 2))
Console.WriteLine(compare[1].Compile()(one, 2))
let nested = List[List[Expression[Func[C, bool]]]]{
    BuildTrees(),
    List[Expression[Func[C, bool]]]{ (c) -> c.N == 2 }
}
Console.WriteLine(nested[1][0].Compile()(two))
let collection = Collection[Expression[Func[C, bool]]]{
    (c C) -> c.N == 2,
    (c) -> c.N == 1
}
Console.WriteLine(collection[0].Compile()(one))
Console.WriteLine(collection[1].Compile()(one))
`, "expression-tree-collection-add", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nFalse\nTrue\nFalse\nTrue\nFalse\nTrue\n", fixture.Run(dll))
        let adds = ReadNamedCalls(dll, "BuildTrees", "Add")
        Assert.Equal(2, adds.Length)
        for add in adds {
            Assert.Equal(typeof(List[_]), add.DeclaringType!!.GetGenericTypeDefinition())
        }
    }

    @Fact
    func ImportedBaseAndConvenienceInitializersPreserveReferenceStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace RefBases;
public class PlainRef { protected PlainRef(ref int seed) { Console.WriteLine(++seed); } }
public class RefBase<T> { protected RefBase(ref T seed) { Console.WriteLine(seed); } }
public class OutBase<T> {
    protected OutBase(out T seed, T value) { seed = value; Console.WriteLine(seed); }
}
public class InBase<T> { protected InBase(in T seed) { Console.WriteLine(seed); } }
public class ReadonlyBase<T> { protected ReadonlyBase(ref readonly T seed) { Console.WriteLine(seed); } }
`, "ByRefBaseSlots")
        let dll = fixture.Compile(`import System
import RefBases
class Item { override func ToString() string -> "item" }
class Plain : PlainRef { init(ref seed int32) : base(&seed) {} }
class ByRef[T] : RefBase[T] {
    init(ref seed T) : base(ref seed) {}
    convenience init(ref seed T, marker int32) { init(&seed) }
}
class ByOut[T] : OutBase[T] {
    init(ref seed T, value T) : base(out seed, value) {}
}
class ChainedOut[T] {
    init(out seed T, value T) { seed = value }
    convenience init(out seed T, value T, marker int32) { init(out seed, value) }
}
class ByIn[T] : InBase[T] {
    init(in seed T) : base(in seed) {}
    convenience init(in seed T, marker int32) { init(in seed) }
}
class ByReadonly[T] : ReadonlyBase[T] {
    init(in seed T) : base(in seed) {}
    convenience init(in seed T, marker int32) { init(in seed) }
}
var number = 41
let _ = Plain(&number)
Console.WriteLine(number)
var item = Item()
var assigned Item
let _ = ByRef[Item](ref item, 0)
let _ = ByOut[Item](ref item, item)
let _ = ChainedOut[Item](out assigned, item, 0)
let _ = ByIn[Item](in assigned, 0)
let _ = ByReadonly[Item](in assigned, 0)
`, "byref-base-and-convenience", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("42\n42\nitem\nitem\nitem\nitem\n", fixture.Run(dll))

        let (code, output) = fixture.TryCompile(`import RefBases
open class B {}
class D : B {}
class WrongBase : RefBase[D] { init(ref seed B) : base(&seed) {} }
class WrongConvenience {
    init(ref seed D) {}
    convenience init(ref seed B, marker int32) { init(ref seed) }
    convenience init(in seed D, marker string) { init(in seed) }
}
`, "incompatible-reference-base-and-convenience", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Equal(
            2,
            output
                .Split("GS0154: Parameter 'seed' requires a value of type 'D' but was given a value of type 'B'.")
                .Length - 1
        )
        Assert.Contains(
            "GS0235: Argument 1 (parameter 'seed') passes with ref-kind 'in' but the parameter is declared 'ref'.",
            output
        )
    }

    @Fact
    func SourceCallsValidateConstructedAndInferredParameterTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
open class Box[T] { func Put(value T) {} }
struct Pair[T] { func Put(value T) {} }
class Derived[T] : Box[IEnumerable[T]] {}
func ClassOwner[E](b Box[IEnumerable[E]], x []object) { b.Put(x) }
func StructOwner[E](b Pair[IEnumerable[E]], x []object) { b.Put(x) }
func BaseOwner[E](b Derived[E], x []object) { b.Put(x) }
func Take[T](x IEnumerable[T], e T) {}
func Inferred[E](x []object, e E) { Take(x, e) }
func Id[T](x T) T -> x
func FunctionValue[E](f (E) -> E) []E -> Id[[]E](f)
`, "source-substituted-call-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("source-substituted-call-slots.gs(5,63,5,64): error GS0154:", output)
        Assert.Contains("source-substituted-call-slots.gs(6,65,6,66): error GS0154:", output)
        Assert.Contains("source-substituted-call-slots.gs(7,53,7,54): error GS0154:", output)
        Assert.Contains("source-substituted-call-slots.gs(9,42,9,43): error GS0154:", output)
        Assert.Contains("source-substituted-call-slots.gs(11,50,11,51): error GS0154:", output)
        Assert.Contains("IEnumerable[E]", output)
        Assert.Contains("[]object", output)
    }

    @Fact
    func SourceExtensionChecksOpenSubstitutedArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
class A {}
func (r A) Pull[T](value T) T -> value
func Bad[E](x []object) IEnumerable[E] -> A().Pull[IEnumerable[E]](value: x)
`, "open-source-extension", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("open-source-extension.gs(4,68,4,76): error GS0154:", output)
        Assert.Contains("[]object", output)
        Assert.Contains("IEnumerable[E]", output)

        let dll = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq
class A {}
func (r A) Pull[T](value T) T -> value
func Good[E](x []E) IEnumerable[E] -> A().Pull[IEnumerable[E]](value: x)
func Echo[T](x T) T -> x
func ThroughGroup[E](x E) E {
    let f = A().Pull[(E) -> E](Echo)
    return f(x)
}
Console.WriteLine(Good[int32]([]int32{42}).Single())
Console.WriteLine(ThroughGroup[int32](43))
`, "valid-open-source-extension", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("42\n43\n", fixture.Run(dll))
    }

    @Fact
    func SourceVariadicsCheckOpenSubstitutedElements() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`func Pack[T](values ...T) T -> values[0]
class Box[T] { func Pack(values ...T) T -> values[0] }
func BadFree[E](x object) E -> Pack[E](x)
func BadMethod[E](x object, ok E) E -> Box[E]().Pack(ok, x)
`, "open-source-variadics", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("open-source-variadics.gs(3,40,3,41): error GS0154:", output)
        Assert.Contains("open-source-variadics.gs(4,58,4,59): error GS0154:", output)
        Assert.Contains("requires a value of type 'E' but was given a value of type 'object'", output)

        let dll = fixture.Compile(`import System
func Pack[T](values ...T) T -> values[0]
class Box[T] { func Pack(values ...T) T -> values[1] }
func Good[E](a E, b E) E -> Box[E]().Pack(Pack[E](a), b)
Console.WriteLine(Good[int32](41, 42))
`, "valid-open-source-variadics", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("42\n", fixture.Run(dll))
    }

    @Fact
    func ImportedBaseConstructorChecksSubstitutedArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace BaseSlots;
public class Base<T> {
    public Base(T value) { Value = value; }
    public T Value { get; }
}`, "SubstitutedBaseSlots")
        let (code, output) = fixture.TryCompile(`import BaseSlots
import System.Threading.Channels
class Bad[E] : Base[ChannelWriter[object]] { init(x ChannelWriter[E]) : base(x) {} }
`, "substituted-base-argument", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains("substituted-base-argument.gs(3,78,3,79): error GS0155:", output)
        Assert.Contains("ChannelWriter[E]", output)
        Assert.Contains("ChannelWriter[object]", output)

        let dll = fixture.Compile(`import BaseSlots
import System
import System.Threading.Channels
class Good[E] : Base[ChannelWriter[E]] { init(x ChannelWriter[E]) : base(x) {} }
let channel = Channel.CreateUnbounded[int32]()
let value = Good[int32](channel.Writer)
Console.WriteLine(value.Value.TryWrite(42))
if channel.Reader.TryRead(out var result) { Console.WriteLine(result) }
`, "valid-substituted-base-argument", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("True\n42\n", fixture.Run(dll))
    }

    @Fact
    func CollectionClassCallsCannotUseUntypedInterfaceMembers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(
            "namespace TypedSlots; public class Bag<T> : System.Collections.Generic.List<T> {}",
            "TypedCollectionSlots"
        )
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
import TypedSlots
class A {}
class B {}
func Bad() {
    Bag[List[A]]().Insert(0, List[B]())
    Bag[List[A]]().Remove(List[B]())
    Bag[List[A]]().Contains(List[B]())
    Bag[List[A]]().IndexOf(List[B]())
}
`, "typed-collection-call", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains("typed-collection-call.gs(6,30,6,39): error GS0154:", output)
        Assert.Contains("typed-collection-call.gs(7,27,7,36): error GS0154:", output)
        Assert.Contains("typed-collection-call.gs(8,29,8,38): error GS0154:", output)
        Assert.Contains("typed-collection-call.gs(9,28,9,37): error GS0154:", output)
        Assert.Contains("List[A]", output)
        Assert.Contains("List[B]", output)

        let dll = fixture.Compile(`import System
import System.Collections
import System.Collections.Generic
import TypedSlots
class A {}
let list = Bag[List[A]]()
let value = List[A]{A()}
list.Insert(0, value)
Console.WriteLine(list.Contains(value))
Console.WriteLine(list.IndexOf(value))
Console.WriteLine(cast[IList](list).Contains(value))
Console.WriteLine(list.Remove(value))
`, "valid-typed-collection-call", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("True\n0\nTrue\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func ImportedCallsValidateConstructedParameterTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace Contracts6055;
public class Slot<T> {
    public Slot(int n, T value) {}
    public static void Store(T value) {}
    public static T Load(T value) => value;
}`, "SubstitutedCallSlots")
        let (code, output) = fixture.TryCompile(`import Contracts6055
import System
import System.Collections.Generic
import System.Threading.Channels
struct W { var Value int32 }
class Values : List[W] {}
func Static[E](x object) { Slot[E].Store(x) }
func Construct(x Values) { let _ = Slot[IEnumerable[object]](1, x) }
func ListMember(x Values, values List[IEnumerable[object]]) { values.Add(x) }
func DictMember(x Values, values Dictionary[string, IEnumerable[object]]) { values.Add("k", x) }
func ListInit(x Values) { let _ = List[IEnumerable[object]]{x} }
func DictInit(x Values) { let _ = Dictionary[string, IEnumerable[object]]{"k": x} }
func ChannelArray(x []chan[int32]) { Slot[IEnumerable[in chan[int32]]].Store(x) }
func DelegateSlot(x (W) -> W) { Slot[Func[object, object]].Store(x) }
func MapSlot(x map[string, W]) { Slot[map[string, object]].Store(x) }
func WriterSlot[E](x ChannelWriter[E]) { Slot[ChannelWriter[object]].Store(x) }
func ArrayEntry[E](x (E) -> E) { let _ = Dictionary[string, []W]{"k": x} }
func DelegateEntry[E](x (object) -> object) { let _ = Dictionary[string, Func[E, E]]{"k": x} }
func DelegateElement[E](x (object) -> object) { let _ = List[Func[E, E]]{x} }
`, "imported-substituted-call-slots", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains("imported-substituted-call-slots.gs(7,42,7,43): error GS0156:", output)
        Assert.Contains("imported-substituted-call-slots.gs(8,65,8,66): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(9,74,9,75): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(10,93,10,94): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(11,61,11,62): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(12,80,12,81): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(13,78,13,79): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(14,66,14,67): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(15,66,15,67): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(16,76,16,77): error GS0490:", output)
        Assert.Contains("imported-substituted-call-slots.gs(17,71,17,72): error GS0154:", output)
        Assert.Contains("imported-substituted-call-slots.gs(18,91,18,92): error GS0155:", output)
        Assert.Contains("imported-substituted-call-slots.gs(19,74,19,75): error GS0155:", output)

        let dll = fixture.Compile(`import Contracts6055
import System
import System.Collections.Generic
import System.Linq
import System.Threading.Channels
open class Box[T] { func Echo(value T) T -> value }
class Sub[T] : Box[IEnumerable[T]] {}
struct W { var Value int32 }
class Values : List[W] {}
open class Root {}
class Leaf : Root {}
func Relay[T](value IEnumerable[T], e T) IEnumerable[T] -> value
func Use[E](value []E, e E) IEnumerable[E] -> Relay(Sub[E]().Echo(value), e)
func Forward[E](x E) E -> Slot[E].Load(x)
func AddNonNil(value Leaf?, entries HashSet[Root]) {
    if value != nil { entries.Add(value) }
}
let value = W{Value: 42}
let values = Values()
values.Add(value)
let sequenceView IEnumerable[W] = Forward[IEnumerable[W]](values)
Console.WriteLine(sequenceView.Single().Value)
Console.WriteLine(Use([]W{value}, value).Single().Value)
let build Func[W, W] = (x W) -> W{Value: x.Value + 1}
Console.WriteLine(Slot[Func[W, W]].Load(build)(value).Value)
let items = map[string, W]{"k": value}
Console.WriteLine(Slot[map[string, W]].Load(items)["k"].Value)
let ch = chan[int32](1)
let read in chan[int32] = ch
let readers = []in chan[int32]{read}
let projected = Slot[IEnumerable[in chan[int32]]].Load(readers)
Console.WriteLine(object.ReferenceEquals(readers, projected))
let writer = Channel.CreateUnbounded[int32]().Writer
Console.WriteLine(Forward[ChannelWriter[int32]](writer).TryWrite(42))
let roots = HashSet[Root]()
AddNonNil(Leaf(), roots)
Console.WriteLine(roots.Count)
`, "valid-substituted-call-slots", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("42\n42\n43\n42\nTrue\nTrue\n1\n", fixture.Run(dll))
    }

    @Fact
    func ClosedSourceTypeArgumentsDoNotFallBackToUntypedCollectionStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
class A {}
class B {}
func AddDirect(a List[B]) { List[List[A]]().Add(a) }
func AddView(a List[B]) { List[IEnumerable[A]]().Add(a) }
func AddDictionary(a List[B]) { Dictionary[string, List[A]]().Add("k", a) }
func ListEntry(a List[B]) { let _ = List[List[A]]{a} }
func MapEntry(a List[B]) { let _ = Dictionary[string, List[A]]{"k": a} }
func AddClass(a B) { List[A]().Add(a) }
func AddClassValue(a B) { Dictionary[string, A]().Add("k", a) }
`, "closed-source-collection-slot", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("closed-source-collection-slot.gs(4,49,4,50): error GS0154:", output)
        Assert.Contains("closed-source-collection-slot.gs(5,54,5,55): error GS0154:", output)
        Assert.Contains("closed-source-collection-slot.gs(6,72,6,73): error GS0154:", output)
        Assert.Contains("closed-source-collection-slot.gs(7,51,7,52): error GS0154:", output)
        Assert.Contains("closed-source-collection-slot.gs(8,69,8,70): error GS0154:", output)
        Assert.Contains("closed-source-collection-slot.gs(9,36,9,37): error GS0155:", output)
        Assert.Contains("closed-source-collection-slot.gs(10,60,10,61): error GS0155:", output)
        Assert.Contains("Cannot convert type 'B' to 'A'", output)
        Assert.Contains("List[A]", output)
        Assert.Contains("List[B]", output)
    }

    @Fact
    func ChannelArraysCannotUseUntypedCollectionStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
class D {}
func Read(x []chan[D], l List[IEnumerable[in chan[D]]]) { l.Add(x) }
func Write(x []chan[D], l List[IEnumerable[out chan[D]]]) { l.Add(x) }
func Index(x []chan[D], l List[IReadOnlyList[in chan[D]]]) { l.Add(x) }
func Init(x []chan[D]) List[IEnumerable[in chan[D]]] -> List[IEnumerable[in chan[D]]]{x}
`, "channel-array-collection-slot", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("channel-array-collection-slot.gs(3,65,3,66): error GS0155:", output)
        Assert.Contains("channel-array-collection-slot.gs(4,67,4,68): error GS0155:", output)
        Assert.Contains("channel-array-collection-slot.gs(5,68,5,69): error GS0155:", output)
        Assert.Contains("channel-array-collection-slot.gs(6,87,6,88): error GS0155:", output)
        Assert.Contains("[]chan[D]", output)
        Assert.Contains("IEnumerable[in chan[D]]", output)
        Assert.Contains("IEnumerable[out chan[D]]", output)
        Assert.Contains("IReadOnlyList[in chan[D]]", output)
    }

    @Fact
    func TupleLiteralResultsCannotUseUntypedCollectionStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
class A {}
class B {}
func Literal[E]() { let _ = List[(Func[int32, E], int32)]{((x int32) -> "s", 1)} }
func ListCall(list List[(Func[int32, A], int32)]) { list.Add(((x int32) -> B(), 1)) }
func MapCall(items Dictionary[string, (Func[int32, A], int32)]) { items.Add("k", ((x int32) -> B(), 1)) }
`, "tuple-lambda-collection-slot", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("tuple-lambda-collection-slot.gs(5,73,5,76): error GS0155:", output)
        Assert.Contains("tuple-lambda-collection-slot.gs(6,76,6,79): error GS0155:", output)
        Assert.Contains("tuple-lambda-collection-slot.gs(7,96,7,99): error GS0155:", output)
        Assert.Contains("Cannot convert type 'string' to 'E'", output)
        Assert.Contains("Cannot convert type 'B' to 'A'", output)

        let dll = fixture.Compile(`import System
import System.Collections.Generic
func Run[E](result E, other E) E {
    let list = List[(Func[int32, E], int32)]{((x int32) -> result, 1)}
    let dict = Dictionary[string, (Func[int32, E], int32)]()
    dict.Add("k", ((x int32) -> other, 2))
    let (f, n) = list[0]
    let (g, k) = dict["k"]
    Console.WriteLine(f(n))
    return g(k)
}
Console.WriteLine(Run[int32](42, 43))
`, "valid-tuple-lambda-collection-slot", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("42\n43\n", fixture.Run(dll))
    }

    @Fact
    func CheckedInterfaceCastsTestTheConstructedRuntimeType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
class D {}
func CastDelegate[E](x IList[Func[object]]) IList[Func[E]] -> cast[IList[Func[E]]](x)
func CastSequence[E](x IList[IEnumerable[object]]) IList[IEnumerable[E]] -> cast[IList[IEnumerable[E]]](x)
func CastDictionary[E](x IReadOnlyDictionary[string, IReadOnlyList[object]]) IReadOnlyDictionary[string, IReadOnlyList[E]] ->
    cast[IReadOnlyDictionary[string, IReadOnlyList[E]]](x)
func CastClosed(x IList[Func[object]]) IList[Func[D]] -> cast[IList[Func[D]]](x)
let make Func[object] = () -> "hello"
let delegates = List[Func[object]]{make}
let values IEnumerable[object] = []object{"hello"}
let sequences = List[IEnumerable[object]]{values}
let items IReadOnlyList[object] = []object{"hello"}
let dictionary = Dictionary[string, IReadOnlyList[object]]{"k": items}
Console.WriteLine(object.ReferenceEquals(delegates, CastDelegate[object](delegates)))
Console.WriteLine(object.ReferenceEquals(sequences, CastSequence[object](sequences)))
Console.WriteLine(object.ReferenceEquals(dictionary, CastDictionary[object](dictionary)))
try { let _ = CastDelegate[string](delegates) } catch (ex InvalidCastException) { Console.WriteLine("delegate") }
try { let _ = CastSequence[string](sequences) } catch (ex InvalidCastException) { Console.WriteLine("sequence") }
try { let _ = CastDictionary[string](dictionary) } catch (ex InvalidCastException) { Console.WriteLine("dictionary") }
try { let _ = CastClosed(delegates) } catch (ex InvalidCastException) { Console.WriteLine("closed") }
`, "checked-constructed-interface", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nTrue\nTrue\ndelegate\nsequence\ndictionary\nclosed\n", fixture.Run(dll))
    }

    @Fact
    func OverloadedConstructorContextuallyLiftsAnOpenValueLambdaResult() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
class Box[R] {
    var Value string = ""
    init() {}
    init(f Func[int32, R]) { Value = "${f(3)}" }
}
func Run[T struct](value T) string -> Box[T?]((x int32) -> value).Value
Console.WriteLine(Run[int32](5))
`, "overloaded-nullable-lambda", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("5\n", fixture.Run(dll))
    }

    @Fact
    func SymbolicReferenceArraysKeepApplicableOverloadsOrdered() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace ArrayContracts;
public static class Picks {
    public static string Span<T>(ReadOnlySpan<T> items) => "span";
    public static string Span(object[] items) => "array";
    public static string Write<T>(Span<T> items) => $"write:{items.Length}";
    public static string Write(object[] items) => "array";
    public static string Params<T>(ReadOnlySpan<T> items) => "span";
    public static string Params(params object[] items) => "params";
    public static string Format(string sep, params object[] items) => "array";
    public static string Format(string sep, params ReadOnlySpan<object> items) => $"format:{items.Length}";
    public static string Format<T>(string sep, System.Collections.Generic.IEnumerable<T> items) => "enumerable";
    public static string Picky(params string[] items) => "strings";
    public static string Picky(params ReadOnlySpan<object> items) => $"picky:{items.Length}";
    public static string Extend<T>(this Picker picker, Span<T> items) => $"extend:{items.Length}";
    public static string Extend(this Picker picker, object[] items) => "array";
    public static string Compare<T>(this Span<T> left, ReadOnlySpan<T> right) => $"compare:{left.Length + right.Length}";
    public static string Compare<T>(this System.Collections.Generic.IEnumerable<T> left,
        System.Collections.Generic.IEnumerable<T> right) => "enumerable";
    public static string SelectReceiver<T>(this System.Collections.Generic.IEnumerable<T> items) => "sequence";
    public static string SelectReceiver(this object[] items) => "array";
    public static string SelectReceiver(this ReadOnlySpan<object> items) => "span";
    public static string Fixed<T>(T[] items) => "typed";
    public static string Fixed(object[] items) => "object";
    public static string ArrayBase(Array items) => $"base:{items.Length}";
    public static string ArrayBase(object items) => "object";
}
public class Picker {
    public string Pick<T>(Span<T> items) => $"pick:{items.Length}";
    public string Pick<T>(ReadOnlySpan<T> items) => $"readonly:{items.Length}";
}`, "SymbolicArrayContracts")
        let dll = fixture.Compile(`import ArrayContracts
import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions
import System.Text
class B { override func ToString() string -> "B" }
struct S { var Value int32 }
func FromVariadic(items ...B) string -> String.Join(",", items)
func FromOpen[T class](items []T) string -> String.Join(",", items)
func OpenReceiver[T](items []T) string -> items.SelectReceiver()
let items = []B{B(), B()}
let nested = [][]B{items}
let lists = []List[B]{List[B]{B()}}
let delegates = []Func[B]{() -> B()}
let fixedItems = [2]B{B(), B()}
Console.WriteLine(String.Join(",", items))
Console.WriteLine(String.Join(',', items))
Console.WriteLine(String.Concat(items))
Console.WriteLine(StringBuilder().AppendJoin(",", items).ToString())
Console.WriteLine(FromVariadic(items))
Console.WriteLine(FromOpen[B](items))
Console.WriteLine(String.Join(",", items.Select((item B) -> item).ToArray()))
Console.WriteLine(Picks.Span(nested))
Console.WriteLine(Picks.Span(lists))
Console.WriteLine(Picks.Params(nested))
Console.WriteLine(Picks.Params(lists))
Console.WriteLine(Picks.Write(nested))
Console.WriteLine(Picks.Write(lists))
Console.WriteLine(Picks.Write(delegates))
Console.WriteLine(Picks.Write(fixedItems))
Console.WriteLine(Picks.Format(",", items))
Console.WriteLine(Picks.Format(",", nested))
Console.WriteLine(Picks.Format(",", lists))
Console.WriteLine(Picks.Format(",", delegates))
Console.WriteLine(Picks.Format(",", fixedItems))
Console.WriteLine(Picks.Picky([]object{B()}))
Console.WriteLine(Picker().Pick(delegates))
Console.WriteLine(Picker().Extend(nested))
Console.WriteLine(nested.Compare(nested))
let strings = []string{"a", "b"}
Console.WriteLine(strings.SequenceEqual(strings, StringComparer.Ordinal))
Console.WriteLine(OpenReceiver[int32]([]int32{42}))
Console.WriteLine(fixedItems.SelectReceiver())
let expression Expression[Func[string?]] = () -> Picks.Write(nested)
Console.WriteLine(expression.Compile()())
Console.WriteLine(Picks.Fixed(fixedItems))
Console.WriteLine(Picks.ArrayBase(fixedItems))
let source = []S{S{Value: 42}}
let destination = []S{S{Value: 0}}
source.CopyTo(destination, 0)
Console.WriteLine(destination[0].Value)
let pairs = [](int32, B){(42, items[0])}
Console.WriteLine(pairs.Contains(pairs[0]))
let nullableItems = []B?{B(), nil}
for value in nullableItems.Reverse() { Console.WriteLine(value?.ToString() ?? "nil") }
Console.WriteLine(fixedItems.Reverse().Count())
let joinTree Expression[Func[string]] = () -> String.Join(",", items)
let concatTree Expression[Func[string]] = () -> String.Concat(items)
Console.WriteLine(joinTree.Compile()())
Console.WriteLine(concatTree.Compile()())
`, "symbolic-array-overloads", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal(
            "B,B\nB,B\nBB\nB,B\nB,B\nB,B\nB,B\nspan\nspan\nspan\nspan\n" +
                "write:1\nwrite:1\nwrite:1\nwrite:2\nformat:2\nformat:1\nformat:1\nformat:1\nformat:2\npicky:1\n" +
                "readonly:1\nextend:1\ncompare:2\nTrue\nsequence\nspan\narray\ntyped\nbase:2\n42\nTrue\nnil\nB\n2\nB,B\nBB\n",
            fixture.Run(dll)
        )
    }

    @Fact
    func ImportedArgumentsKeepRefKindsAndStatedNonNullableSlots() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
namespace RefSlots;
public delegate void Writer(ref int value);
public delegate void Reader(in int value);
public static class Api {
    public static void Write(Writer action) {}
    public static void Read(Reader action) {}
}`, "StoredRefKindSlots")
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
import System.Threading.Tasks
import RefSlots
class B {}
func Ref(callback Action[int32]) { Api.Write(callback) }
func In(callback Action[int32]) { Api.Read(callback) }
func TaskValue(x B?) { let _ = Task.FromResult[B](x) }
func TupleValue(x B?) { let _ = Tuple.Create[B, int32](x, 1) }
func OpenValue[E class](x E?) { let _ = Task.FromResult[E](x) }
func BadLambda(xs List[Action[B]]) { xs.Add((a B, b B) -> {}) }
`, "stored-ref-kinds-and-nullability", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains("to 'RefSlots.Writer'", output)
        Assert.Contains("to 'RefSlots.Reader'", output)
        Assert.Equal(2, output.Split("Cannot convert type 'B?' to 'B'").Length - 1)
        Assert.Contains("Cannot convert type 'E?' to 'E'", output)
        Assert.Contains("error GS0144: Function 'lambda' requires 1 arguments but was given 2", output)
        Assert.Equal(6, output.Split(": error ").Length - 1)
    }

    @Fact
    func InvariantNativeCarriersDoNotGainAnErasedCheckedReferenceConversion() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
class A {}
class B {}
func MapCast(v map[string, B]) map[string, A] -> cast[map[string, A]](v)
func DictionaryCast(v map[string, B]) Dictionary[string, A] -> cast[Dictionary[string, A]](v)
func ChanCast(v chan[A]) chan[B] -> cast[chan[B]](v)
func MapAs(v map[string, B]) map[string, A]? -> v as map[string, A]
`, "invariant-native-cast", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("invariant-native-cast.gs(4,71,4,72): error GS0155:", output)
        Assert.Contains("invariant-native-cast.gs(5,92,5,93): error GS0155:", output)
        Assert.Contains("invariant-native-cast.gs(6,51,6,52): error GS0155:", output)
        Assert.Contains("invariant-native-cast.gs(7,49,7,68): error GS0637:", output)
    }

    @Fact
    func CheckedDelegateCastsAndAnnotatedGenericInputsRetainMainBehavior() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections
import System.Collections.Generic
import System.Threading.Tasks
class D {}
struct W { var Value int32 }
func Annotated[E](v List[E]?) Task[List[E]] -> Task.FromResult[List[E]](v)
func CastClass(f Func[D]) Func[IEnumerable] -> cast[Func[IEnumerable]](f)
func CastStruct(f Func[W]) Func[IEnumerable] -> cast[Func[IEnumerable]](f)
func Checked(f []Action[D]) []?Action[object] -> f as []Action[object]
func Run() {
    let n List[int32]? = nil
    Console.WriteLine(object.ReferenceEquals(Annotated[int32](n).Result, nil))
    let c Func[D] = () -> D()
    let s Func[W] = () -> W{Value: 42}
    try { let _ = CastClass(c) } catch (ex InvalidCastException) { Console.WriteLine("class checked") }
    try { let _ = CastStruct(s) } catch (ex InvalidCastException) { Console.WriteLine("struct checked") }
    let acceptsObject Action[object] = (v object) -> Console.WriteLine(v)
    let actual = []Action[object]{acceptsObject}
    let widened = cast[[]Action[D]](actual)
    Console.WriteLine(object.ReferenceEquals(Checked(widened), actual))
    let acceptsD Action[D] = (v D) -> Console.WriteLine(v)
    Console.WriteLine(Checked([]Action[D]{acceptsD}) == nil)
}
Run()`, "checked-delegate-and-annotated-slot", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nclass checked\nstruct checked\nTrue\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func ImportedCollectionDoesNotTreatChannelProjectionAsArrayCovariance() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
class D {}
func Insert(xs []chan[D]) {
    let values = List[IEnumerable[in chan[D]]]()
    values.Add(xs)
}
func Literal(xs []chan[D]) {
    let values = List[IEnumerable[in chan[D]]]{xs}
}`, "channel-array-view", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("channel-array-view.gs(5,16,5,18): error GS0155:", output)
        Assert.Contains("channel-array-view.gs(8,48,8,50): error GS0155:", output)
        Assert.Contains("[]chan[D]", output)
        Assert.Contains("IEnumerable[in chan[D]]", output)
    }

    @Fact
    func OrdinaryConversionsRejectDifferentSymbolicTypeArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
func LazyReturn[E](value Lazy[object]) Lazy[E] -> value
func SequenceReturn[E](value []object) IEnumerable[E] -> value
func NestedReturn[E](value List[List[object]]) List[List[E]] -> value
func InterfaceReturn[E](value IEnumerable[object]) IEnumerable[E] -> value
func SetIndex[E](target IList[IEnumerable[E]], value []object) { target[0] = value }
func Add[E](target List[IEnumerable[object]], value IEnumerable[E]) { target.Add(value) }
func AddTuple[E](target ICollection[(IEnumerable[E], int32)], value []object) { target.Add((value, 1)) }
func AddLambda[E](target ICollection[Func[IEnumerable[E]]], value []object) { target.Add(() -> value) }
class D {}
func NoCopy() List[D] -> List[int32]{42}`, "symbolic-type-arguments", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("symbolic-type-arguments.gs(3,51,3,56): error GS0155:", output)
        Assert.Contains("symbolic-type-arguments.gs(4,58,4,63): error GS0156:", output)
        Assert.Contains("symbolic-type-arguments.gs(5,65,5,70): error GS0490:", output)
        Assert.Contains("symbolic-type-arguments.gs(6,70,6,75): error GS0155:", output)
        Assert.Contains("symbolic-type-arguments.gs(7,78,7,83): error GS0156:", output)
        Assert.Contains("symbolic-type-arguments.gs(8,82,8,87): error GS0154:", output)
        Assert.Contains("symbolic-type-arguments.gs(9,92,9,102): error GS0154:", output)
        Assert.Contains("symbolic-type-arguments.gs(10,96,10,101): error GS0156:", output)
        Assert.Contains("symbolic-type-arguments.gs(12,26,12,41): error GS0490:", output)
    }

    @Fact
    func NullableInterfaceBoxingAndArrayArgumentsRequireNominalProof() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
import System.Collections.Immutable
class D {}
func Segment[E](x ArraySegment[E]) IEnumerable[D]? -> x
func Immutable[E](x ImmutableArray[E]) IEnumerable[D]? -> x
func AddArray[E](x []E, values List[[]object]) { values.Add(x) }
func AddNestedArray[E](x [][]E, values List[[][]object]) { values.Add(x) }
func ElementArray[E](x []E) { let values = List[[]object]{x} }
func ElementSequence[E](x IEnumerable[E]) { let values = List[IEnumerable[D]?]{x} }`, "symbolic-boxing-and-arrays", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("symbolic-boxing-and-arrays.gs(5,55,5,56): error GS0155:", output)
        Assert.Contains("symbolic-boxing-and-arrays.gs(6,59,6,60): error GS0155:", output)
        Assert.Contains("symbolic-boxing-and-arrays.gs(7,61,7,62): error GS0154:", output)
        Assert.Contains("symbolic-boxing-and-arrays.gs(8,71,8,72): error GS0154:", output)
        Assert.Contains("symbolic-boxing-and-arrays.gs(9,59,9,60): error GS0154:", output)
        Assert.Contains("symbolic-boxing-and-arrays.gs(10,80,10,81): error GS0154:", output)
    }

    @Fact
    func ConstructedDelegateArgumentsUseDeclaredReferenceVariance() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
struct V {}
class D {}
enum K { A }
func StructResult(g Func[int32, string]) Func[int32, V] -> g
func ClassResult(g Func[int32, string]) Func[int32, D] -> g
func EnumResult(g Func[int32, string]) Func[int32, K] -> g
func NullableResult(g Func[int32, string]) Func[int32, V?] -> g
func StructArgument(g Func[object, string]) Func[V, string] -> g
func ClassArgument(g Func[object, string]) Func[D, string] -> g
func EnumArgument(g Func[object, string]) Func[K, string] -> g
func NullableArgument(g Func[object, string]) Func[V?, string] -> g
func Take[T](g Func[int32, T]) {}
func ExplicitCall(g Func[int32, string]) { Take[V](g) }
func OpenResult[T](g Func[int32, string]) Func[int32, T] -> g`, "constructed-delegate-variance", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("constructed-delegate-variance.gs(5,60,5,61): error GS0155:", output)
        Assert.Contains("constructed-delegate-variance.gs(6,59,6,60): error GS0155:", output)
        Assert.Contains("constructed-delegate-variance.gs(7,58,7,59): error GS0155:", output)
        Assert.Contains("constructed-delegate-variance.gs(8,63,8,64): error GS0155:", output)
        Assert.Contains("constructed-delegate-variance.gs(9,64,9,65): error GS0155:", output)
        Assert.DoesNotContain("constructed-delegate-variance.gs(10,", output)
        Assert.Contains("constructed-delegate-variance.gs(11,62,11,63): error GS0155:", output)
        Assert.Contains("constructed-delegate-variance.gs(12,67,12,68): error GS0155:", output)
        Assert.Contains("constructed-delegate-variance.gs(14,52,14,53): error GS0154:", output)
        Assert.Contains("constructed-delegate-variance.gs(15,61,15,62): error GS0155:", output)
    }

    @Fact
    func ProjectionCannotDiscardImportedCollectionElements() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
class D {}
func OpenCopy[E](values HashSet[int32]) List[E] -> values
func ClosedCopy(values HashSet[int32]) List[D] -> values
func AddFactory[E](values ICollection[Func[List[E]]], items List[int32]) { values.Add(() -> items) }
func SameElement() List[int32] -> HashSet[int32]{42}
func Legacy() List[D] -> System.Collections.ArrayList(){D()}`, "lossy-symbolic-collection-projection", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("lossy-symbolic-collection-projection.gs(4,52,4,58): error GS0490:", output)
        Assert.Contains("lossy-symbolic-collection-projection.gs(5,51,5,57): error GS0490:", output)
        Assert.Contains("lossy-symbolic-collection-projection.gs(6,93,6,98): error GS0490:", output)
        Assert.Contains("lossy-symbolic-collection-projection.gs(7,35,7,53): error GS0490:", output)
        Assert.Contains("lossy-symbolic-collection-projection.gs(8,26,8,61): error GS0490:", output)
        Assert.Contains("would discard collection elements", output)
    }

    @Fact
    func ExplicitSourceSlotsAndImportedArrayArgumentsRejectErasedMatches() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
struct S {}
func Id[T](x T) T -> x
func Consume[T](x IEnumerable[T]) {}
class Receiver { func Id[T](x T) T -> x }
func Free[E](x []object) IEnumerable[E] -> Id[IEnumerable[E]](x)
func Instance[E](a Receiver, x []object) IEnumerable[E] -> a.Id[IEnumerable[E]](x)
func Explicit[E](x []object) { Consume[E](x) }
func AddArray(l List[[]object], x []S) { l.Add(x) }
func AddReadOnly(l List[IReadOnlyList[object]], x []S) { l.Add(x) }
func AddList(x []S) { let values = List[[]object]{x} }
func AddDictionary(x []S) { let values = Dictionary[string, []object]{"k": x} }`, "symbolic-source-and-imported-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("symbolic-source-and-imported-slots.gs(6,63,6,64): error GS0154:", output)
        Assert.Contains("symbolic-source-and-imported-slots.gs(7,81,7,82): error GS0154:", output)
        Assert.Contains("symbolic-source-and-imported-slots.gs(8,43,8,44): error GS0154:", output)
        Assert.Contains("symbolic-source-and-imported-slots.gs(9,48,9,49): error GS0154:", output)
        Assert.Contains("symbolic-source-and-imported-slots.gs(10,64,10,65): error GS0154:", output)
        Assert.Contains("symbolic-source-and-imported-slots.gs(11,51,11,52): error GS0154:", output)
        Assert.Contains("symbolic-source-and-imported-slots.gs(12,76,12,77): error GS0154:", output)
    }

    @Fact
    func ObliviousImportedSlotsKeepMatchingNullableGenericReferences() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let lib = fixture.CompileCSharp(`#nullable disable
namespace Probe;
public static class Mk {
    public static bool IsNil<T>(T v) => v is null;
    public static T Id<T>(T v) => v;
    public static int Count<T>(System.Collections.Generic.IDictionary<string, T> v) => v.Count;
}`, "ObliviousSlots")
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import Probe
class Entry {}
func A[E](v List[E]?) bool -> Mk.IsNil[List[E]](v)
func B[E](o object) bool -> Mk.IsNil[List[E]](o as List[E])
func C[E](v List[E]?) List[E]? -> Mk.Id[List[E]](v)
func Count[E](v Dictionary[string, E]) int32 -> Mk.Count(v)
Console.WriteLine(A[int32](nil))
Console.WriteLine(B[int32]("other"))
Console.WriteLine(C[int32](nil) == nil)
Console.WriteLine(Count[Entry](Dictionary[string, Entry]{"k": Entry()}))
Console.WriteLine(Mk.Count(map[string, Entry]{"k": Entry()}))`, "oblivious-generic-slots", executable: true, "/r:" +
            lib)
        IlVerifier.Verify(dll, []string{lib})
        Assert.Equal("True\nTrue\nTrue\n1\n1\n", fixture.Run(dll))
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ExplicitObliviousNestedArgumentsUseNominalSubstitution(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let lib = fixture.CompileCSharp(`#nullable disable
using System;
using System.Collections.Generic;
namespace NestedOblivious;
public static class Api {
    public static int Count<T>(List<List<T>> x) => x.Count;
    public static int Arrays<T>(List<T[]> x) => x.Count;
    public static int Factories<T>(List<Func<T>> x) => x.Count;
    public static int Entries<T>(List<KeyValuePair<string, T>> x) => x.Count;
    public static int LazyValues<T>(List<Lazy<T>> x) => x.Count;
#nullable enable
    public static int Strict<T>(List<List<T>> x) => x.Count;
}`, "NestedOblivious")
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import NestedOblivious
enum Kind { First }
class Entry {}
class EntryList : List[Entry] {}
let values = List[List[Kind]]{List[Kind]{Kind.First}}
Console.WriteLine(Api.Count[Kind](values))
Console.WriteLine(Api.Count(values))
Console.WriteLine(Api.Arrays[Kind](List[[]Kind]()))
Console.WriteLine(Api.Factories[Kind](List[() -> Kind]()))
Console.WriteLine(Api.Entries[EntryList](List[KeyValuePair[string, EntryList]]()))
Console.WriteLine(Api.LazyValues[[]Entry](List[Lazy[[]Entry]]()))
Console.WriteLine(Api.Count[chan[Entry]](List[List[chan[Entry]]]()))
`, "compatible-oblivious-nested-arguments", executable: true, "/r:" + lib)
        IlVerifier.Verify(dll, []string{lib})
        Assert.Equal("1\n1\n0\n0\n0\n0\n0\n", fixture.Run(dll))

        let (code, diagnostics) = fixture.TryCompile(`import System.Collections.Generic
import NestedOblivious
enum Kind { First }
enum Other { First }
class Entry {}
func WrongEnum(x List[List[Other]]) { Api.Count[Kind](x) }
func WrongArray(x List[[]Other]) { Api.Arrays[Kind](x) }
func WrongNullContract(x List[List[Entry]?]) { Api.Strict[Entry](x) }
`, "incompatible-oblivious-nested-arguments", executable: false, "/r:" + lib)
        Assert.NotEqual(0, code)
        Assert.Equal(3, diagnostics.Split(": error ").Length - 1)
        for var line = 6; line <= 8; line++ {
            Assert.Matches(
                "incompatible-oblivious-nested-arguments\\.gs\\(${line},[0-9]+,${line},[0-9]+\\): error GS015[459]:",
                diagnostics
            )
        }
    }

    @Fact
    func ClrParamsArraysRejectMismatchedSymbolicCallableElements() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace CallableParams;
public class Box<T> {
    public T Value { get; }
    public Box() { Value = default!; }
    public Box(params Func<T>[] values) { Value = values[0](); }
    public T Read(params Func<T>[] values) => values[0]();
}
public static class Api {
    public static T First<T>(params Func<T>[] values) => values[0]();
}`, "CallableParamsContracts")
        let (code, output) = fixture.TryCompile(`import CallableParams
class Item {}
func Static(x []() -> object) Item -> Api.First[Item](x)
func Instance(box Box[Item], x []() -> object) Item -> box.Read(x)
func Constructor(x []() -> object) Box[Item] -> Box[Item](x)
`, "mismatched-clr-params-callables", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Equal(3, output.Split(": error ").Length - 1)
        Assert.Contains("mismatched-clr-params-callables.gs(3,", output)
        Assert.Equal(2, output.Split(": error GS0156:").Length - 1)
        Assert.Contains("mismatched-clr-params-callables.gs(4,", output)
        Assert.Contains("error GS0154:", output)
        Assert.Contains("mismatched-clr-params-callables.gs(5,", output)
        Assert.Contains("System.Func[Item]", output)

        let dll = fixture.Compile(`import System
import CallableParams
class Item { var Value int32 = 42 }
let items = []() -> Item{() -> Item()}
Console.WriteLine(Api.First[Item](items).Value)
Console.WriteLine(Box[Item]().Read(items).Value)
Console.WriteLine(Box[Item](items).Value.Value)
`, "matching-clr-params-callables", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("42\n42\n42\n", fixture.Run(dll))
    }

    @Fact
    func ExplicitInterfaceMethodGroupsYieldOnlyToApplicableExtensions() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace ExplicitGroups;
public interface IOperations {
    string Name();
    string Name(int value);
}
public class Receiver : IOperations {
    string IOperations.Name() => "interface";
    string IOperations.Name(int value) => "hidden";
}
public class ReceiverWithOwn : Receiver {
    public string Name(string value) => "own";
}
public class ReceiverWithExtension : ReceiverWithOwn {}
public interface IZero { string Name(); }
public class ReceiverWithZero : IZero { string IZero.Name() => "zero"; }
public static class Extensions {
    public static string Name(this Receiver receiver, int value) => "extension";
    public static string Name(this ReceiverWithExtension receiver, string value) => "not selected";
    public static string Name(this ReceiverWithZero receiver, int value) => "extension argument";
}
public static class Api {
    public static string Take(Func<int, string> fn) => fn(1);
    public static T Infer<T>(Func<int, T> fn) => fn(1);
}`, "ExplicitGroupContracts")
        let dll = fixture.Compile(`import System
import ExplicitGroups
let receiver = Receiver()
let extension (int32) -> string = receiver.Name
let fallback () -> string = receiver.Name
let own (string) -> string = ReceiverWithExtension().Name
let inheritedExtension (int32) -> string = ReceiverWithExtension().Name
let inheritedFallback () -> string = ReceiverWithOwn().Name
Console.WriteLine(extension(1))
Console.WriteLine(fallback())
Console.WriteLine(own(""))
Console.WriteLine(inheritedExtension(1))
Console.WriteLine(inheritedFallback())
Console.WriteLine(Api.Take(ReceiverWithZero().Name))
Console.WriteLine(Api.Infer(ReceiverWithZero().Name))
Console.WriteLine(Api.Infer[string](ReceiverWithZero().Name))
`, "explicit-interface-method-group-precedence", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal(
            "extension\ninterface\nown\nextension\ninterface\nextension argument\nextension argument\nextension argument\n",
            fixture.Run(dll)
        )
    }

    @Fact
    func ConstructorSpellingKeepsConstructionSeparateFromCheckedCasts() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Collections.Generic
func BadList[E](value IEnumerable[E]) List[object] -> List[object](value)
func BadStack[E](value IEnumerable[E]) Stack[object] -> Stack[object](value)
func BadDictionary[E](value IDictionary[string, E]) Dictionary[string, object] -> Dictionary[string, object](value)
`, "reject-erased-constructor-slots", executable: false)
        Assert.NotEqual(0, code)
        Assert.Equal(3, output.Split(": error GS0154:").Length - 1)
        let dll = fixture.Compile(`import System
import System.Collections.Generic
open class Root {}
class Leaf : Root {}
func OpenCast[E](value IEnumerable[E]) List[object] -> cast[List[object]](value)
func ClosedCast(value IEnumerable[int64]) List[object] -> List[object](value)
func Copy[E](value IEnumerable[E]) List[E] -> List[E](value)
func ClassCopy[E class](value IEnumerable[E]) List[object] -> List[object](value)
func BaseCopy[E Root](value IEnumerable[E]) List[object] -> List[object](value)
func CreateLazy[E Root](factory Func[E]) Lazy[Root] -> Lazy[Root](factory)
func TestShape[E](value object) bool -> value is List[E]
func AsShape[E](value object) List[E]? -> value as List[E]
let source = List[object]{"value"}
let copy = Copy[object](source)
copy.Add("separate")
Console.WriteLine(source.Count)
Console.WriteLine(copy.Count)
Console.WriteLine(ClassCopy[string](List[string]{"other"}).Count)
Console.WriteLine(BaseCopy[Leaf](List[Leaf]{Leaf()}).Count)
Console.WriteLine(CreateLazy[Leaf](() -> Leaf()).Value is Leaf)
Console.WriteLine(object.ReferenceEquals(source, OpenCast[object](source)))
try { let bad = OpenCast[int64]([]int64{1}) } catch (ex InvalidCastException) { Console.WriteLine("open checked") }
try { let bad = ClosedCast([]int64{1}) } catch (ex InvalidCastException) { Console.WriteLine("closed checked") }
Console.WriteLine(TestShape[int64](source))
Console.WriteLine(AsShape[int64](source) == nil)
Console.WriteLine(object.ReferenceEquals(AsShape[object](source), source))`, "checked-symbolic-cast", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("1\n2\n1\n1\nTrue\nTrue\nopen checked\nclosed checked\nFalse\nTrue\nTrue\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ProjectedConstructorMismatchDoesNotBecomeACast(mode MetadataModelMode) {
        using let model = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharpAgainst(`using System.Collections.Generic;
namespace ConstructorSlots;
public class R<T> { public R(IEnumerable<List<T>> items) { Count = new List<List<T>>(items).Count; }
    public int Count { get; }
}`, "ProjectedConstructor", ReferenceClosure.RefPackAssemblies())
        let references = fixture.ReferencePackArguments(true).Concat([]string{"/r:" + contract}).ToArray()
        let (code, diagnostics) = fixture.TryCompile(`import System.Collections.Generic
import ConstructorSlots
class Item {}
func Make(items IEnumerable[List[Item]]) R[List[Item]] -> R[List[Item]](items)
func FromList(items IList[List[Item]]) R[List[Item]] -> R[List[Item]](items)
func FromCollection(items ICollection[List[Item]]) R[List[Item]] -> R[List[Item]](items)
func FromReadOnly(items IReadOnlyList[List[Item]]) R[List[Item]] -> R[List[Item]](items)
`, "reject-projected-constructor-cast", false, references)
        Assert.NotEqual(0, code)
        Assert.Equal(4, diagnostics.Split(": error GS0154:").Length - 1)
        Assert.Matches(
            `IEnumerable\[(?:System\.Collections\.Generic\.)?List\[(?:System\.Collections\.Generic\.)?List\[Item\]\]\]`,
            diagnostics
        )
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import ConstructorSlots
class Item {}
let values = List[List[List[Item]]]{List[List[Item]]()}
let result = R[List[Item]](values)
let boxed object = result
Console.WriteLine(cast[R[List[Item]]](boxed).Count)
`, "construct-and-cast-explicitly", true, references)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("1\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func LazyConstructorKeepsFactoryForSymbolicOwnerSlots(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cases = [](Type string, Value string){
            ("map[string, List[A]]", `map[string, List[A]]{"key": List[A]{A()}}`),
            ("map[string, List[A]]?", "nil"),
            ("map[string, A]", `map[string, A]{"key": A()}`),
            ("chan[List[A]]", "chan[List[A]](1)"),
            ("chan[A]", "chan[A](1)"),
            ("[]A", "[]A{A()}"),
            ("[1]A", "[1]A{A()}"),
            ("List[A]", "List[A]{A()}"),
            ("A", "A()"),
            ("map[string, List[A]?]", `map[string, List[A]?]{"key": nil}`),
            ("chan[List[A]]?", "nil"),
            ("[]A?", "[]A?{nil}"),
            ("[1]A?", "[1]A?{nil}"),
            ("List[A]?", "nil"),
            ("A?", "nil")
        }
        let source = StringBuilder(`import System
import System.Collections.Generic
class A {}
`)
        for var i = 0; i < cases.Length; i++ {
            let (typeName, value) = cases[i]
            source.AppendLine(`func Check@INDEX@() {
    let value @TYPE@ = @VALUE@
    var calls = 0
    let factory () -> @TYPE@ = () -> {
        calls += 1
        return value
    }
    let inline = Lazy[@TYPE@](() -> {
        calls += 1
        return value
    })
    let stored = Lazy[@TYPE@](factory)
    let deferred = !inline.IsValueCreated && !stored.IsValueCreated && calls == 0
    let inlineMatches = object.ReferenceEquals(inline.Value, value)
    let storedMatches = object.ReferenceEquals(stored.Value, value)
    Console.Write(deferred && inlineMatches && storedMatches && calls == 2)
    Console.Write(";")
}
`.Replace("@INDEX@", i.ToString()).Replace("@TYPE@", typeName).Replace("@VALUE@", value))
        }
        for var i = 0; i < cases.Length; i++ {
            source.AppendLine("Check${i}()")
        }
        let assembly = fixture.Compile(source.ToString(), "lazy-symbolic-owner-slots", executable: true)
        IlVerifier.Verify(assembly)
        Assert.Equal(
            Encoding.UTF8.GetBytes(string.Concat(Enumerable.Repeat("True;", cases.Length))),
            fixture.RunBytes(assembly)
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericMemberDelegatesKeepSymbolicCollectionParameters(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cases = [](Type string, Value string){
            ("map[string, List[A]]", `map[string, List[A]]{"key": List[A]{A()}}`),
            ("map[string, List[A]]?", "nil"),
            ("map[string, A]", `map[string, A]{"key": A()}`),
            ("chan[List[A]]", "chan[List[A]](1)"),
            ("[]A", "[]A{A()}")
        }
        let source = StringBuilder(`import System
import System.Collections.Generic
import System.Threading
class A {}
class ImmediateContext : SynchronizationContext {
    override func Post(callback SendOrPostCallback, state object?) { callback(state) }
}
`)
        for var i = 0; i < cases.Length; i++ {
            let (typeName, value) = cases[i]
            source.AppendLine(`func Check@INDEX@() {
    let value @TYPE@ = @VALUE@
    var hits = 0
    let record (@TYPE@) -> void = (q @TYPE@) -> {
        if object.ReferenceEquals(value, q) { hits += 1 }
    }
    let list = List[@TYPE@]{value}
    list.ForEach((q) -> record(q))
    list.ForEach((q @TYPE@) -> record(q))
    list.ForEach(record)
    let inferred = Progress[@TYPE@]((q) -> record(q))
    let explicit = Progress[@TYPE@]((q @TYPE@) -> record(q))
    let stored = Progress[@TYPE@](record)
    cast[IProgress[@TYPE@]](inferred).Report(value)
    cast[IProgress[@TYPE@]](explicit).Report(value)
    cast[IProgress[@TYPE@]](stored).Report(value)
    Console.Write(hits)
    Console.Write(";")
}
`.Replace("@INDEX@", i.ToString()).Replace("@TYPE@", typeName).Replace("@VALUE@", value))
        }
        source.AppendLine("SynchronizationContext.SetSynchronizationContext(ImmediateContext())")
        for var i = 0; i < cases.Length; i++ {
            source.AppendLine("Check${i}()")
        }
        let assembly = fixture.Compile(source.ToString(), "symbolic-collection-delegate-parameters", executable: true)
        IlVerifier.Verify(assembly)
        Assert.Equal(
            Encoding.UTF8.GetBytes(string.Concat(Enumerable.Repeat("6;", cases.Length))),
            fixture.RunBytes(assembly)
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func StoredFactoriesSelectConstructorsInGenericCode(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
import System.Collections.Generic
import System.Threading.Tasks

interface I {}
class C : I {}
class Holder[T] {
    var Value T
    init(value T) { this.Value = value }
    init(factory Func[T]) { this.Value = factory() }
}
class Box[T] {
    let make () -> T
    init(factory () -> T) { make = factory }
    func Stored() T -> Lazy[T](make).Value
    func Inline() T -> Lazy[T](() -> make()).Value
}

func L[T class](f () -> T) T -> Lazy[T](f).Value
func Any[T](f () -> T) T -> Lazy[T](f).Value
func Value[T struct](f () -> T) T -> Lazy[T](f).Value
func Unmanaged[T unmanaged](f () -> T) T -> Lazy[T](f).Value
func Interface[T I](f () -> T) T -> Lazy[T](f).Value
func Own[T](f () -> T) T -> Holder[T](f).Value
func OwnValue[T](value T) T -> Holder[T](value).Value
func RunTask[T](f () -> T) T {
    let task = Task[T](f)
    task.RunSynchronously()
    return task.Result
}
func Find[T](items List[T], predicate (T) -> bool) int32 -> items.FindAll(predicate).Count
func FirstSorted[T](items List[T], compare (T, T) -> int32) T {
    items.Sort(compare)
    return items[0]
}

let item = C()
let create () -> C = () -> item
let integer () -> int32 = () -> 42
Console.WriteLine(object.ReferenceEquals(L[C](create), item))
Console.WriteLine(Any[string](() -> "s"))
Console.WriteLine(Any[int32](integer))
Console.WriteLine(Value[int32](integer))
Console.WriteLine(Unmanaged[int32](integer))
Console.WriteLine(object.ReferenceEquals(Interface[C](create), item))
Console.WriteLine(Box[string](() -> "b").Stored())
Console.WriteLine(Box[int32](integer).Inline())
Console.WriteLine(object.ReferenceEquals(Own[C](create), item))
Console.WriteLine(Own[int32](integer))
Console.WriteLine(OwnValue[int32](42))
Console.WriteLine(object.ReferenceEquals(RunTask[C](create), item))
Console.WriteLine(RunTask[int32](integer))
let numbers = List[int32]{3, 1, 2}
let predicate (int32) -> bool = (n int32) -> n > 1
let compare (int32, int32) -> int32 = (x int32, y int32) -> x - y
Console.WriteLine(Find[int32](numbers, predicate))
Console.WriteLine(FirstSorted[int32](numbers, compare))`, "stored-generic-factories", executable: true)
        IlVerifier.Verify(assembly)
        Assert.Equal("True\ns\n42\n42\n42\nTrue\nb\n42\nTrue\n42\n42\nTrue\n42\n2\n1\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func NullableMapKeepsItsReferenceShapeInConstructorArguments(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
import System.Collections.Generic
class A {}
let mapValue = map[string, List[A]]{"key": List[A]{A()}}
let items = []map[string, List[A]]?{mapValue, nil}
let lazy = Lazy[map[string, List[A]]?](() -> mapValue)
let list = List[map[string, List[A]]?](items)
let queue = Queue[map[string, List[A]]?](items)
Console.WriteLine(lazy.Value?.Count ?? -1)
Console.WriteLine(list.Count)
Console.WriteLine(queue.Count)`, "nullable-map-constructor-arguments", executable: true)
        IlVerifier.Verify(assembly)
        Assert.Equal("1\n2\n2\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func StoredFunctionsKeepTheirResultsAndNestedCollectionParameters(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`using System;
using System.Collections.Generic;
namespace Delegates;
public class Calls<T> {
    public string Pick(T value, Action<T> f) => "Action";
    public int Pick(T value, Func<T, int> f) => f(value);
    public void Nested(T value, Action<List<T>> f) => f(new List<T> { value });
}
public class CopySlot<T> {
    public string Tag { get; }
    public CopySlot(T value) => Tag = "value";
    public CopySlot(IEnumerable<T> values) => Tag = "sequence";
}
public static class Methods {
    public static string Pick<T>(T seed, T arg) => "value";
    public static string Pick<T>(T seed, Func<T> arg) => "factory";
    public static string Pick<T>(T seed, object arg) => "object";
    public static string Pick<T>(T seed, params T[] arg) => "params";
    public static string Extend<T>(this T seed, object arg) => "object";
    public static string Extend<T>(this T seed, Func<T> arg) => "factory";
}`, "DelegateOverloads")
        let assembly = fixture.Compile(`import System
import System.Collections.Generic
import Delegates
class A {}
func Copy[T](items []T) string -> CopySlot[T](items).Tag
func Check[T](value T, factory () -> T) {
    Console.WriteLine(Methods.Pick[T](value, factory))
    Console.WriteLine(Methods.Pick[T](value, (text string) -> text))
    Console.WriteLine(value.Extend(factory))
}
let values = []List[A]{List[A]{A()}}
let length ([]List[A]) -> int32 = (v []List[A]) -> v.Length + v[0].Count
Console.WriteLine(Calls[[]List[A]]().Pick(values, length))
let m = map[string, List[A]]{"key": List[A]{A()}}
let c chan[List[A]] = chan[List[A]](1)
let maps (List[map[string, List[A]]]) -> void = (v List[map[string, List[A]]]) -> {
    Console.WriteLine(object.ReferenceEquals(v[0], m))
}
let channels (List[chan[List[A]]]) -> void = (v List[chan[List[A]]]) -> {
    Console.WriteLine(object.ReferenceEquals(v[0], c))
}
Calls[map[string, List[A]]]().Nested(m, maps)
Calls[chan[List[A]]]().Nested(c, channels)
Console.WriteLine(Copy[int32]([]int32{1, 2}))
Check[int32](42, () -> 42)`, "stored-nested-delegates", executable: true, "/r:" + library)
        IlVerifier.Verify(assembly, []string{library})
        Assert.Equal("2\nTrue\nTrue\nsequence\nfactory\nobject\nfactory\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func StoredVariantFunctionsAndForwardedBoundsStayApplicable(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
import System.Collections.Generic
class A {}
delegate Dg(x int32) int32;
interface I { func Get() int32; }
struct V : I { func Get() int32 -> 3 }

func ThroughBound[T I, U T](value U) int32 {
    let items = List[I]()
    items.Insert(0, value)
    return items[0].Get()
}

let visit (IEnumerable[A]) -> void = (_ IEnumerable[A]) -> { Console.Write("wide|") }
let items = List[List[A]]{List[A]{A()}}
items.ForEach(visit)
Array.ForEach[List[A]](items.ToArray(), visit)
let actions = List[Action[List[A]]]()
actions.Add(visit)
actions[0](items[0])
let count (IEnumerable[A]) -> int32 = (_ IEnumerable[A]) -> 7
let functions = Dictionary[string, Func[List[A], int32]]()
functions.Add("key", count)
Console.Write(functions["key"](items[0]))
Console.Write("|")
let increment Dg = (x int32) -> x + 1
let lazy = Lazy[Dg](() -> increment)
let fromLazy = lazy.Value
Console.Write(fromLazy(1))
Console.Write("|")
Console.Write(ThroughBound[V, V](V{}))`, "stored-variance-and-forwarded-bounds", executable: true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("wide|wide|wide|7|2|3"), fixture.RunBytes(assembly))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func OverloadsKeepSymbolicDelegateAndEnumerableRanking(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
using System.Collections.Generic;
namespace Variance;

public class Slots<T> {
    public string Pick(T value, Action<T> f) => "Action";
    public string Pick(T value, Func<T, int> f) => "Func:" + f(value);
    public string Wide(Action<List<T>> f) => "List";
    public string Wide(object f) => "object";
    public string Result(Func<List<T>, object> f) => "object-result";
    public string Result(Func<List<T>, T> f) => "T-result";
}

public class Copy<T> {
    public string Tag { get; }
    public Copy(T value) => Tag = "value";
    public Copy(IEnumerable<T> values) => Tag = "sequence";
}`, "VariantDelegateOverloads")
        let assembly = fixture.Compile(`import System
import System.Collections.Generic
import Variance
class A {}
struct V { var X int32 }
enum K { One }

func Pick[T](value T) string -> Slots[T]().Pick(value, (q) -> 5)
func Wide[T](value T) string {
    let f (IEnumerable[T]) -> void = (_ IEnumerable[T]) -> {}
    return Slots[T]().Wide(f)
}

let objectResult (List[A]) -> object = (_ List[A]) -> A()
let typedResult (List[A]) -> A = (_ List[A]) -> A()
Console.Write(Pick[int32](1) + "|")
Console.Write(Wide[A](A()) + "|")
Console.Write(Slots[A]().Result(objectResult) + "|")
Console.Write(Slots[A]().Result(typedResult) + "|")
Console.Write(Copy[V](List[V]{V{X: 1}}).Tag + "|")
Console.Write(Copy[K](List[K]{K.One}).Tag)`, "symbolic-delegate-overloads", executable: true, "/r:" + contract)
        IlVerifier.Verify(assembly, []string{contract})
        // #7183: a stored delegate selects Action<List<T>> over object, as in C#.
        Assert.Equal(
            Encoding.UTF8.GetBytes("Func:5|List|object-result|T-result|sequence|sequence"),
            fixture.RunBytes(assembly)
        )
    }

    @Fact
    func ImmutableArrayWhereAcceptsAVariantStoredPredicate() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
import System.Collections.Immutable
import System.Linq
open class Base {}
class Item : Base {}
let items = ImmutableArray.Create[Item](Item())
let keep (Base) -> bool = (_ Base) -> true
for item in items.Where(keep) { Console.Write(item is Item) }`, "variant-immutable-array-predicate", executable: true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("True"), fixture.RunBytes(assembly))
    }

    @Fact
    func StringArraysConvertToImportedReadOnlySpanParameters() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace ImportedSpan;
public sealed class Carrier {
    public string Value { get; }
    public Carrier() => Value = "";
    public Carrier(ReadOnlySpan<string> values) => Value = values[0];
    public static int Count(ReadOnlySpan<string> values) => values.Length;
    public string Last(ReadOnlySpan<string> values) => values[values.Length - 1];
}`, "ImportedSpanContracts")
        let dll = fixture.Compile(`import System
import ImportedSpan
let strings = []string{"first", "last"}
Console.WriteLine(Carrier.Count(strings))
Console.WriteLine(Carrier().Last(strings))
Console.WriteLine(Carrier(strings).Value)
`, "string-array-to-read-only-span", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("2\nlast\nfirst\n", fixture.Run(dll))
    }

    @Fact
    func ExactArrayOverloadsIgnoreReferenceAnnotationsForRanking() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
using System;
namespace ArrayRank;
public static class Api {
    public static string Pick(params string?[]? values) => "array";
    public static string Pick(params ReadOnlySpan<string?> values) => "span";
    public static void Set(string?[] values) { values[0] = null; }
}
public class CharCarrier {
    public string Pick { get; }
    public CharCarrier(char[]? value) { Pick = "array ctor"; }
    public CharCarrier(ReadOnlySpan<char> value) { Pick = "span ctor"; }
}
`, "AnnotatedArrayRank")
        let dll = fixture.Compile(`import System
import ArrayRank
let strings = []string{"first", "second"}
let objects = []object{"first", "second"}
Console.WriteLine(Api.Pick(strings))
Console.WriteLine(CharCarrier([]char{'a'}).Pick)
Console.WriteLine(String.Format("{0}", strings))
Console.WriteLine(String.Format("{0}", objects))
Console.WriteLine("{0}", strings)
Console.WriteLine("{0}", objects)
let missing = default([]string)
try { Console.WriteLine(String.Join(",", missing)) } catch (ex ArgumentNullException) { Console.WriteLine("join null") }
try { Console.WriteLine(String.Concat(missing)) } catch (ex ArgumentNullException) { Console.WriteLine("concat null") }
`, "exact-annotated-array-rank", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        Assert.Equal("array\narray ctor\nfirst\nfirst\nfirst\nfirst\njoin null\nconcat null\n", fixture.Run(dll))
        let (code, output) = fixture.TryCompile(`import ArrayRank
func Check(items []string) { Api.Set(items) }
`, "ordinary-clr-array-nullability", executable: false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0154:", output)
    }

    @Fact
    func CheckedArrayInterfaceConversionsUseSubstitutedRuntimeTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
class D {}
func CastArray[E class](a IEnumerable[E]) []object -> cast[[]object](a)
func CastNullableArray(a IEnumerable[D]?) []object -> cast[[]object](a)
func CastInterface[E class](a []object) IEnumerable[E] -> cast[IEnumerable[E]](a)
func CastNullableInterface(a []object) IEnumerable[D]? -> cast[IEnumerable[D]?](a)
func AsArray[E struct](a IEnumerable[E]) []?object -> a as []object
func AsNullableArray(a IEnumerable[D]?) []?object -> a as []object
func AsInterface[E struct](a []object) IEnumerable[E]? -> a as IEnumerable[E]
let source = []D{D()}
let view = CastArray[D](source)
Console.WriteLine(object.ReferenceEquals(source, CastNullableArray(source)))
Console.WriteLine(object.ReferenceEquals(source, CastInterface[D](view)))
Console.WriteLine(object.ReferenceEquals(source, CastNullableInterface(view)))
Console.WriteLine(object.ReferenceEquals(source, AsNullableArray(source)))
Console.WriteLine(AsArray[int64]([]int64{1}) == nil)
Console.WriteLine(AsInterface[int64]([]object{"x"}) == nil)
try { let bad = CastInterface[D]([]object{"x"}) } catch (ex InvalidCastException) { Console.WriteLine("checked") }`, "checked-array-interface", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nTrue\nTrue\nTrue\nTrue\nTrue\nchecked\n", fixture.Run(dll))
    }

    @Fact
    func CheckedNestedArrayAndBoxedInterfaceViewsUseExactRuntimeTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import System.Collections.Immutable
class D {}
func FromArrays(value [][]object) IEnumerable[IEnumerable[D]] -> cast[IEnumerable[IEnumerable[D]]](value)
func ToArrays(value IEnumerable[IEnumerable[D]]) [][]object -> cast[[][]object](value)
func AsSegment[F struct](value ArraySegment[string]) IEnumerable[F]? -> value as IEnumerable[F]
func AsImmutable[F struct](value ImmutableArray[string]) IEnumerable[F]? -> value as IEnumerable[F]
func CastDictionaryView[E](value IReadOnlyList[IReadOnlyDictionary[string, E]]) []IReadOnlyDictionary[string, object] ->
    cast[[]IReadOnlyDictionary[string, object]](value)
let source = [][]D{[]D{D()}}
let view = cast[[][]object](source)
let sequenceView IEnumerable[IEnumerable[D]] = source
Console.WriteLine(object.ReferenceEquals(source, FromArrays(view)))
Console.WriteLine(object.ReferenceEquals(source, ToArrays(sequenceView)))
try { let wrong = FromArrays([][]object{[]object{"x"}}) } catch (ex InvalidCastException) { Console.WriteLine("checked") }
Console.WriteLine(AsSegment[int64](ArraySegment[string]([]string{"s"})) == nil)
Console.WriteLine(AsImmutable[int64](ImmutableArray.Create[string]("s")) == nil)
let dictionaries = []IReadOnlyDictionary[string, object]{Dictionary[string, object]()}
Console.WriteLine(object.ReferenceEquals(dictionaries, CastDictionaryView[object](dictionaries)))`, "nested-checked-array", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("True\nTrue\nchecked\nTrue\nTrue\nTrue\n", fixture.Run(dll))
    }

    @Fact
    func ClosedSourceArguments_UseSymbolicConversionsAcrossErasureSurrogates() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource, "Contract6055")
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import Contracts6055
internal enum Failure { Suspension, NestedClosure }
class Values : Dictionary[string, Failure] {}
func ReadNullable(values Values?) int32 -> Sink[Failure].Read(values)
class State {
    init() { Failures = Dictionary[string, Failure](StringComparer.Ordinal) }
    prop Failures Dictionary[string, Failure] { get; }
    var Reads int32
    prop Snapshot Dictionary[string, Failure] {
        get {
            Reads++
            return Failures
        }
    }
}
let state = State()
let empty = Dictionary[string, Failure](state.Failures, StringComparer.Ordinal)
Console.WriteLine(empty.Count)
state.Failures.Add("failure", Failure.NestedClosure)
let copy = Dictionary[string, Failure](state.Snapshot, StringComparer.Ordinal)
let local = Dictionary[string, Failure](StringComparer.Ordinal)
local.Add("failure", Failure.Suspension)
let localCopy = Dictionary[string, Failure](local, StringComparer.Ordinal)
Console.WriteLine(copy["failure"] == Failure.NestedClosure)
Console.WriteLine(localCopy["failure"] == Failure.Suspension)
Console.WriteLine(state.Reads)
Console.WriteLine(Sink[Failure](state.Failures).Count)
Console.WriteLine(Sink[Failure].Read(state.Failures))
Console.WriteLine(Sink[Failure](local).Count)
Console.WriteLine(Sink[Failure].Read(local))
Console.WriteLine(Exact[Failure](state.Failures).Count)
Console.WriteLine(Sink[Failure].Read(nil))
Console.WriteLine(ReadNullable(nil))
Console.WriteLine(ReadNullable(Values()))
var optional Failure? = Failure.Suspension
Console.WriteLine(Sink[Failure].Read(optional))
Console.WriteLine(object.ReferenceEquals(copy.Comparer, StringComparer.Ordinal))
copy.Clear()
Console.WriteLine(state.Failures.Count)
var writable Dictionary[string, Failure] = state.Failures
Sink[Failure].Clear(&writable)
Console.WriteLine(state.Failures.Count)
`, "Source6055", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        let native = fixture.CompileCSharpExecutable(`using System;
using System.Collections.Generic;
internal enum Failure { Suspension, NestedClosure }
class Values : Dictionary<string, Failure> {}
class State {
    public Dictionary<string, Failure> Failures { get; } = new(StringComparer.Ordinal);
    public int Reads;
    public Dictionary<string, Failure> Snapshot { get { Reads++; return Failures; } }
}
class P {
    static int ReadNullable(Values? values) => Sink<Failure>.Read(values);
    static void Main() {
        var state = new State();
        var empty = new Dictionary<string, Failure>(state.Failures, StringComparer.Ordinal);
        Console.WriteLine(empty.Count);
        state.Failures.Add("failure", Failure.NestedClosure);
        var copy = new Dictionary<string, Failure>(state.Snapshot, StringComparer.Ordinal);
        var local = new Dictionary<string, Failure>(StringComparer.Ordinal);
        local.Add("failure", Failure.Suspension);
        var localCopy = new Dictionary<string, Failure>(local, StringComparer.Ordinal);
        Console.WriteLine(copy["failure"] == Failure.NestedClosure);
        Console.WriteLine(localCopy["failure"] == Failure.Suspension);
        Console.WriteLine(state.Reads);
        Console.WriteLine(new Sink<Failure>(state.Failures).Count);
        Console.WriteLine(Sink<Failure>.Read(state.Failures));
        Console.WriteLine(new Sink<Failure>(local).Count);
        Console.WriteLine(Sink<Failure>.Read(local));
        Console.WriteLine(new Exact<Failure>(state.Failures).Count);
        Console.WriteLine(Sink<Failure>.Read(null));
        Console.WriteLine(ReadNullable(null));
        Console.WriteLine(ReadNullable(new Values()));
        Failure? optional = Failure.Suspension;
        Console.WriteLine(Sink<Failure>.Read(optional));
        Console.WriteLine(ReferenceEquals(copy.Comparer, StringComparer.Ordinal));
        copy.Clear();
        Console.WriteLine(state.Failures.Count);
        Dictionary<string, Failure> writable = state.Failures;
        Sink<Failure>.Clear(ref writable);
        Console.WriteLine(state.Failures.Count);
    }
}
public sealed class Sink<T> {
    public Sink(IDictionary<string, T>? values) { Count = values?.Count ?? 99; }
    public Sink(object? values) { Count = -1; }
    public int Count { get; }
    public static int Read(IDictionary<string, T>? values) => values?.Count ?? 99;
    public static int Read(object? values) => -1;
    public static void Clear(ref Dictionary<string, T> values) => values.Clear();
}
public sealed class Exact<T> {
    public Exact(Dictionary<string, T>? values) { Count = values?.Count ?? 99; }
    public Exact(params Dictionary<string, T>[] values) { Count = values.Length; }
    public int Count { get; }
}`, "Native6055")
        IlVerifier.Verify(native)
        File.Copy(Path.ChangeExtension(dll, ".runtimeconfig.json"), Path.ChangeExtension(native, ".runtimeconfig.json"))
        let expected = Encoding.UTF8.GetBytes(
            "0\nTrue\nTrue\n1\n1\n1\n1\n1\n1\n99\n99\n0\n-1\nTrue\n1\n0\n".Replace("\n", Environment.NewLine)
        )
        Assert.Equal(expected, fixture.RunBytes(native))
        Assert.Equal(expected, fixture.RunBytes(dll))
        for target in[]string{"Other", "object", "int32"} {
            let (code, diagnostics) = fixture.TryCompile(`import System
import System.Collections.Generic
enum Failure { Suspension }
enum Other { Suspension }
class State {
    init() { Values = Dictionary[string, Failure]() }
    prop Values Dictionary[string, Failure] { get; }
}
let copy = Dictionary[string, TARGET](State().Values, StringComparer.Ordinal)
`.Replace("TARGET", target), "Reject6055", executable: true)
            Assert.True(code != 0, target + ": " + diagnostics)
            Assert.Contains("Reject6055.gs(9,12,9,22): error GS0267", diagnostics)
            AssertNativeRejects(
                "Dictionary<string, " + (if target == "int32" { "int" } else { target }) + ">",
                "new State().Values, StringComparer.Ordinal",
                contract
            )
        }
    }

    @Theory
    @InlineData("State().Values")
    @InlineData("State().Values, State().Values")
    func ErasedClrIdentity_DoesNotAdmitInvariantArguments(arguments string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource, "Contract6056")
        let (code, diagnostics) = fixture.TryCompile(`import Contracts6055
import System.Collections.Generic
enum Failure { Suspension }
class State {
    init() { Values = Dictionary[string, Failure]() }
    prop Values Dictionary[string, Failure] { get; }
}
let copy = Exact[int32](ARGUMENTS)
`.Replace("ARGUMENTS", arguments), "Reject6056", executable: true, "/r:" + contract)
        Assert.True(code != 0, diagnostics)
        Assert.Contains("Reject6056.gs(8,12,8,17): error GS0267", diagnostics)
        AssertNativeRejects("Exact<int>", arguments.Replace("State()", "new State()"), contract)
    }

    @Fact
    func GenericArrayArgument_RetainsIdentityRankAcrossImportedAnnotations() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
import System.Collections.Immutable
class Item {}
let items = []Item{Item(), Item()}
let values = ImmutableArray.Create(items)
Console.WriteLine(values.Length)
Console.WriteLine(values[0].GetType().Name)
`, "Bulk6056", executable: true)
        let native = fixture.CompileCSharpExecutable(`using System;
using System.Collections.Immutable;
class Item {}
class P {
    static void Main() {
        var items = new Item[] { new(), new() };
        var values = ImmutableArray.Create(items);
        Console.WriteLine(values.Length);
        Console.WriteLine(values[0].GetType().Name);
    }
}`, "NativeBulk6056")
        IlVerifier.Verify(dll)
        IlVerifier.Verify(native)
        File.Copy(Path.ChangeExtension(dll, ".runtimeconfig.json"), Path.ChangeExtension(native, ".runtimeconfig.json"))
        let expected = Encoding.UTF8.GetBytes("2\nItem\n".Replace("\n", Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(native))
        Assert.Equal(expected, fixture.RunBytes(dll))
    }

    @Fact
    func UnrelatedImplicitOperator_DoesNotVetoContextualProjection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource, "ProjectionContract6056")
        let dll = fixture.Compile(`import System
import Contracts6055
class PtSource {
    var x int32
    var y int32
    func operator implicit(value PtSource) int32 -> -1
}
Console.WriteLine(Projection.Read(PtSource{x: 3, y: 4}))
Console.WriteLine(Projection.ReadMany(PtSource{x: 3, y: 4}, PtSource{x: 5, y: 6}))
Console.WriteLine(object.Equals(default(PtSource?), nil))
`, "Projection6056", executable: true, "/r:" + contract)
        let native = fixture.CompileCSharpExecutable(ContractSource + `
class PtSource { public static implicit operator int(PtSource value) => -1; }
class P {
    static void Main() {
        System.Console.WriteLine(Projection.Read(new Point(3, 4)));
        System.Console.WriteLine(Projection.ReadMany(new Point(3, 4), new Point(5, 6)));
        System.Console.WriteLine(object.Equals(default(PtSource), null));
    }
}`, "NativeProjection6056")
        IlVerifier.Verify(dll, []string{contract})
        IlVerifier.Verify(native)
        File.Copy(Path.ChangeExtension(dll, ".runtimeconfig.json"), Path.ChangeExtension(native, ".runtimeconfig.json"))
        let expected = Encoding.UTF8.GetBytes("7\n18\nTrue\n".Replace("\n", Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(native))
        Assert.Equal(expected, fixture.RunBytes(dll))
    }

    @Fact
    func ImportedGenericParamsConstructors_AcceptSymbolicAndSameClosedArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource + ExtraContractSource, "ParamsContract6061")
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import Contracts6055
enum Failure { Suspension, NestedClosure }
struct BoxVal {
    var Value int32
    init(value int32) { Value = value }
    override func ToString() string -> Value.ToString()
}
class BoxRef {
    var Name string
    init(name string) { Name = name }
    override func ToString() string -> Name
}
class State {
    init() {
        Values = Dictionary[string, Failure](StringComparer.Ordinal)
        Values.Add("k", Failure.Suspension)
    }
    prop Values Dictionary[string, Failure] { get; }
}
let s = State()
let two = Exact[Failure](s.Values, s.Values)
let normal = Exact[Failure]([]Dictionary[string, Failure]{ s.Values, s.Values })
let zero = Exact[Failure]()
let single = Exact[Failure](s.Values)
let nilSingle = Exact[Failure](cast[Dictionary[string, Failure]?](nil))
let enumParams = ParamsBox[Failure](Failure.Suspension, Failure.NestedClosure)
let structParams = ParamsBox[BoxVal](BoxVal(11), BoxVal(22))
let refParams = ParamsBox[BoxRef](BoxRef("a"), BoxRef("b"))
let nullableRefParams = NullableParamsBox[BoxRef](nil, BoxRef("ok"))
let taggedParams = TaggedParamsBox[Failure](7, s.Values, s.Values)
let methodCount = Exact[Failure].CountAll(s.Values, s.Values)
Console.WriteLine(two.Count)
Console.WriteLine(normal.Count)
Console.WriteLine(zero.Count)
Console.WriteLine(single.Count)
Console.WriteLine(nilSingle.Count)
Console.WriteLine("${enumParams.Count}:${enumParams.Describe()}")
Console.WriteLine("${structParams.Count}:${structParams.Describe()}")
Console.WriteLine("${refParams.Count}:${refParams.Describe()}")
Console.WriteLine("${nullableRefParams.Count}:${nullableRefParams.Describe()}")
Console.WriteLine("${taggedParams.Tag}:${taggedParams.Count}")
Console.WriteLine(methodCount)
`, "Params6061", executable: true, "/r:" + contract)
        IlVerifier.Verify(dll, []string{contract})
        let native = fixture.CompileCSharpExecutable(`using System;
using System.Collections.Generic;
` + ContractSource.Replace("using System.Collections.Generic;\nnamespace Contracts6055;", "") + ExtraContractSource + `
enum Failure { Suspension, NestedClosure }
struct BoxVal {
    public int Value;
    public BoxVal(int value) { Value = value; }
    public override string ToString() => Value.ToString();
}
class BoxRef {
    public string Name;
    public BoxRef(string name) { Name = name; }
    public override string ToString() => Name;
}
class State {
    public Dictionary<string, Failure> Values { get; } = new(StringComparer.Ordinal) { ["k"] = Failure.Suspension };
}
class P {
    static void Main() {
        var s = new State();
        var two = new Exact<Failure>(s.Values, s.Values);
        var normal = new Exact<Failure>(new Dictionary<string, Failure>[] { s.Values, s.Values });
        var zero = new Exact<Failure>();
        var single = new Exact<Failure>(s.Values);
        var nilSingle = new Exact<Failure>((Dictionary<string, Failure>?)null);
        var enumParams = new ParamsBox<Failure>(Failure.Suspension, Failure.NestedClosure);
        var structParams = new ParamsBox<BoxVal>(new BoxVal(11), new BoxVal(22));
        var refParams = new ParamsBox<BoxRef>(new BoxRef("a"), new BoxRef("b"));
        var nullableRefParams = new NullableParamsBox<BoxRef>(null, new BoxRef("ok"));
        var taggedParams = new TaggedParamsBox<Failure>(7, s.Values, s.Values);
        var methodCount = Exact<Failure>.CountAll(s.Values, s.Values);
        Console.WriteLine(two.Count);
        Console.WriteLine(normal.Count);
        Console.WriteLine(zero.Count);
        Console.WriteLine(single.Count);
        Console.WriteLine(nilSingle.Count);
        Console.WriteLine($"{enumParams.Count}:{enumParams.Describe()}");
        Console.WriteLine($"{structParams.Count}:{structParams.Describe()}");
        Console.WriteLine($"{refParams.Count}:{refParams.Describe()}");
        Console.WriteLine($"{nullableRefParams.Count}:{nullableRefParams.Describe()}");
        Console.WriteLine($"{taggedParams.Tag}:{taggedParams.Count}");
        Console.WriteLine(methodCount);
    }
}`, "NativeParams6061")
        IlVerifier.Verify(native)
        File.Copy(Path.ChangeExtension(dll, ".runtimeconfig.json"), Path.ChangeExtension(native, ".runtimeconfig.json"))
        let expected = Encoding.UTF8.GetBytes(
            "2\n2\n0\n1\n99\n2:Suspension,NestedClosure\n2:11,22\n2:a,b\n2:null,ok\n7:2\n2\n".Replace(
                "\n",
                Environment.NewLine
            )
        )
        Assert.Equal(expected, fixture.RunBytes(native))
        Assert.Equal(expected, fixture.RunBytes(dll))
    }

    @Theory
    @InlineData("Exact[Other](State().Values, State().Values)")
    @InlineData("Exact[Other]([]Dictionary[string, Failure]{ State().Values })")
    @InlineData("Exact[int32]([]Dictionary[string, Failure]{ State().Values })")
    @InlineData("Exact[Failure]([]Dictionary[string, int32]{ Dictionary[string, int32]() })")
    func ImportedGenericParamsConstructors_RejectInvariantSymbolicMismatches(callExpr string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource, "RejectParamsContract6061")
        let (code, diagnostics) = fixture.TryCompile(`import Contracts6055
import System.Collections.Generic
enum Failure { Suspension }
enum Other { Suspension }
class State {
    init() { Values = Dictionary[string, Failure]() }
    prop Values Dictionary[string, Failure] { get; }
}
let copy = CALL_EXPR
`.Replace("CALL_EXPR", callExpr), "RejectParams6061", executable: true, "/r:" + contract)
        Assert.True(code != 0, diagnostics)
        Assert.True(
            diagnostics.Contains("error GS0267", StringComparison.Ordinal) ||
                diagnostics.Contains("error GS0155", StringComparison.Ordinal),
            diagnostics
        )
    }

    @Fact
    func ImportedNullableGenericConstructors_AcceptNilAndEnforceNullabilityContracts() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource + ExtraContractSource, "NullableCtorContract6059")
        let obliviousContract = fixture.CompileCSharp(ObliviousContractSource, "ObliviousCtorContract6059")
        let dll = fixture.Compile(`import System
import System.Collections.Generic
import Contracts6055
enum Failure { Suspension }
class BoxRef {
    var Name string
    init(name string) { Name = name }
}
func MakeClass[U class]() string -> OpenSlotBox[U](nil).Tag
let nilBox = NullableBox[Failure](nil)
let defaultBox = NullableBox[Failure](default(List[Failure]?))
let items = List[Failure]()
items.Add(Failure.Suspension)
let nonNullBox = NullableBox[Failure](items)
let objBox = NullableBox[Failure]("hello")
let nestedNil = Outer[Failure].Inner[BoxRef](nil, nil)
let nestedNonNull = Outer[Failure].Inner[BoxRef](items, List[BoxRef]())
let valNil = ValueNullableBox[Failure](nil)
let valSet = ValueNullableBox[Failure](Failure.Suspension)
let openRefStr = OpenSlotBox[string](nil)
let openRefUser = OpenSlotBox[BoxRef](nil)
let openRefGeneric = MakeClass[BoxRef]()
let obliviousNil = ObliviousBox[Failure](nil)
Console.WriteLine(nilBox.Tag)
Console.WriteLine(defaultBox.Tag)
Console.WriteLine(nonNullBox.Tag)
Console.WriteLine(objBox.Tag)
Console.WriteLine(nestedNil.Tag)
Console.WriteLine(nestedNonNull.Tag)
Console.WriteLine("${valNil.HasValue}:${valSet.HasValue}:${valSet.Value}")
Console.WriteLine("${openRefStr.Tag}:${openRefUser.Tag}:${openRefGeneric}")
Console.WriteLine(obliviousNil.Tag)
`, "NullableCtor6059", executable: true, "/r:" + contract, "/r:" + obliviousContract)
        IlVerifier.Verify(dll, []string{contract, obliviousContract})
        let native = fixture.CompileCSharpExecutable(`using System;
using System.Collections.Generic;
` + ContractSource.Replace(
            "using System.Collections.Generic;\nnamespace Contracts6055;",
            ""
        ) + ExtraContractSource + "\n" + ObliviousContractSource
            .Replace("#nullable disable", "")
            .Replace("using System.Collections.Generic;", "")
            .Replace("namespace Contracts6055;", "") + `
enum Failure { Suspension }
class BoxRef {
    public string Name;
    public BoxRef(string name) { Name = name; }
}
class P {
    static string MakeClass<U>() where U : class => new OpenSlotBox<U>(null).Tag;
    static void Main() {
        var nilBox = new NullableBox<Failure>(null);
        var defaultBox = new NullableBox<Failure>(default(List<Failure>?));
        var items = new List<Failure> { Failure.Suspension };
        var nonNullBox = new NullableBox<Failure>(items);
        var objBox = new NullableBox<Failure>("hello");
        var nestedNil = new Outer<Failure>.Inner<BoxRef>(null, null);
        var nestedNonNull = new Outer<Failure>.Inner<BoxRef>(items, new List<BoxRef>());
        var valNil = new ValueNullableBox<Failure>(null);
        var valSet = new ValueNullableBox<Failure>(Failure.Suspension);
        var openRefStr = new OpenSlotBox<string>(null);
        var openRefUser = new OpenSlotBox<BoxRef>(null);
        var openRefGeneric = MakeClass<BoxRef>();
        var obliviousNil = new ObliviousBox<Failure>(null);
        Console.WriteLine(nilBox.Tag);
        Console.WriteLine(defaultBox.Tag);
        Console.WriteLine(nonNullBox.Tag);
        Console.WriteLine(objBox.Tag);
        Console.WriteLine(nestedNil.Tag);
        Console.WriteLine(nestedNonNull.Tag);
        Console.WriteLine($"{valNil.HasValue}:{valSet.HasValue}:{valSet.Value}");
        Console.WriteLine($"{openRefStr.Tag}:{openRefUser.Tag}:{openRefGeneric}");
        Console.WriteLine(obliviousNil.Tag);
    }
}`, "NativeNullableCtor6059")
        IlVerifier.Verify(native)
        File.Copy(Path.ChangeExtension(dll, ".runtimeconfig.json"), Path.ChangeExtension(native, ".runtimeconfig.json"))
        let expected = Encoding.UTF8.GetBytes(
            "list:null\nlist:null\nlist:1\nobject\nnull,null\n1,0\nFalse:True:Suspension\nnull:null:null\nob-null\n"
                .Replace("\n", Environment.NewLine)
        )
        Assert.Equal(expected, fixture.RunBytes(native))
        Assert.Equal(expected, fixture.RunBytes(dll))
    }

    @Theory
    @InlineData("let b = StrictBox[Failure](nil)")
    @InlineData("let b = OpenSlotBox[Failure](nil)")
    @InlineData("let b = OpenSlotBox[int32](nil)")
    @InlineData("func bad[U]() -> OpenSlotBox[U](nil)")
    @InlineData("class R {}\nlet b = ParamsBox[R](nil)")
    func ImportedNonNullableGenericConstructors_RejectNil(body string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(ContractSource + ExtraContractSource, "RejectNullableCtor6059")
        let (code, diagnostics) = fixture.TryCompile(`import Contracts6055
import System.Collections.Generic
enum Failure { Suspension }
` + body, "RejectNullableCtorCase6059", executable: false, "/r:" + contract)
        Assert.True(code != 0, diagnostics)
        Assert.True(
            diagnostics.Contains("error GS0155", StringComparison.Ordinal) ||
                diagnostics.Contains("error GS0267", StringComparison.Ordinal),
            diagnostics
        )
    }

    shared {
        private func ReadNamedCalls(path string, methodName string, calleeName string) []MethodBase {
            let method = EmittedFixture
                .Load(path)
                .GetTypes()
                .SelectMany(
                    (t Type) -> t.GetMethods(BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)
                )
                .Single((m MethodInfo) -> m.Name == methodName)
            let calls = List[MethodBase]()
            for instruction in IlInstructionReader.Read(method.GetMethodBody()!!.GetILAsByteArray()) {
                if instruction.MetadataToken is {} token &&
                    (instruction.OpCode == OpCodes.Call || instruction.OpCode == OpCodes.Callvirt) &&
                    method.Module.ResolveMethod(token) is {} call &&
                    call.Name == calleeName {
                    calls.Add(call)
                }
            }
            return calls.ToArray()
        }

        private func AssertNativeRejects(target string, arguments string, contract string) {
            let source = `using System;
using System.Collections.Generic;
using Contracts6055;
enum Failure { Suspension }
enum Other { Suspension }
class State {
    public Dictionary<string, Failure> Values { get; } = new();
}
class Check { static void Main() { var copy = new TARGET(ARGUMENTS); } }
`.Replace("TARGET", target).Replace("ARGUMENTS", arguments)
            let references = cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES"))
                .Split(Path.PathSeparator)
                .Append(contract)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            let compilation = CSharpCompilation.Create(
                "NativeRejected6056",
                []SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication)
            )
            let errors = compilation
                .GetDiagnostics()
                .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
                .ToArray()
            Assert.NotEmpty(errors)
            Assert.All(errors, (diagnostic Diagnostic) -> Assert.Equal("CS1503", diagnostic.Id))
        }

        private const NullableArgumentsContract string = `#nullable enable
using System.Collections.Generic;
using System.Threading.Tasks;
namespace NullableArguments7178;
public sealed class Item {}
public static class Api {
    public static Task<Item?> Fetch() => Task.FromResult<Item?>(null);
    public static List<Item?> FetchList() => new() { null };
#nullable disable
    public static ValueTask<Item> FetchValueTask() => default;
#nullable restore
}`

        private const ContractSource string = `using System.Collections.Generic;
namespace Contracts6055;
public sealed class Sink<T> {
    public Sink(IDictionary<string, T>? values) { Count = values?.Count ?? 99; }
    public Sink(object? values) { Count = -1; }
    public int Count { get; }
    public static int Read(IDictionary<string, T>? values) => values?.Count ?? 99;
    public static int Read(object? values) => -1;
    public static void Clear(ref Dictionary<string, T> values) => values.Clear();
}
public sealed class Exact<T> {
    public Exact(Dictionary<string, T>? values) { Count = values?.Count ?? 99; }
    public Exact(params Dictionary<string, T>[] values) { Count = values.Length; }
    public int Count { get; }
    public static int CountAll(params Dictionary<string, T>[] values) => values.Length;
}
public sealed class Point {
    public Point(int x, int y) { X = x; Y = y; }
    public int X { get; }
    public int Y { get; }
}
public static class Projection {
    public static int Read(Point value) => value.X + value.Y;
    public static int ReadMany(params Point[] values) {
        int total = 0;
        foreach (var value in values) total += Read(value);
        return total;
    }
}`

        private const ExtraContractSource string = `
public sealed class ParamsBox<T> {
    private readonly T[] _values;
    public ParamsBox(params T[] values) { _values = values; }
    public int Count => _values.Length;
    public string Describe() => string.Join(",", System.Array.ConvertAll(_values, v => v?.ToString() ?? "null"));
}
public sealed class NullableParamsBox<T> {
    private readonly T?[] _values;
    public NullableParamsBox(params T?[] values) { _values = values; }
    public int Count => _values.Length;
    public string Describe() => string.Join(",", System.Array.ConvertAll(_values, v => v?.ToString() ?? "null"));
}
public sealed class TaggedParamsBox<T> {
    public TaggedParamsBox(int tag, params Dictionary<string, T>[] values) { Tag = tag; Count = values.Length; }
    public int Tag { get; }
    public int Count { get; }
}
public sealed class NullableBox<T> {
    public NullableBox(List<T>? values) { Tag = values == null ? "list:null" : "list:" + values.Count; }
    public NullableBox(object? values) { Tag = "object"; }
    public string Tag { get; }
}
public sealed class StrictBox<T> {
    public StrictBox(List<T> values) { Count = values.Count; }
    public int Count { get; }
}
public sealed class OpenSlotBox<T> {
    public OpenSlotBox(T? value) { Tag = value == null ? "null" : "nonnull"; }
    public string Tag { get; }
}
public sealed class ValueNullableBox<T> where T : struct {
    public ValueNullableBox(T? value) { HasValue = value.HasValue; Value = value.GetValueOrDefault(); }
    public bool HasValue { get; }
    public T Value { get; }
}
public static class Outer<T> {
    public sealed class Inner<U> {
        public Inner(List<T>? left, List<U>? right) {
            Tag = (left?.Count.ToString() ?? "null") + "," + (right?.Count.ToString() ?? "null");
        }
        public string Tag { get; }
    }
}`

        private const ObliviousContractSource string = `#nullable disable
using System.Collections.Generic;
namespace Contracts6055;
public sealed class ObliviousBox<T> {
    public ObliviousBox(List<T> values) { Tag = values == null ? "ob-null" : "ob:" + values.Count; }
    public string Tag { get; }
}`
    }
}
