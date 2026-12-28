// <copyright file="Issue2130ExpressionTreeEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

/// Issue #2130: end-to-end emit coverage for lambda-to-expression-tree
/// conversions.
open class Issue2130ExpressionTreeEmitTests {
    @Fact
    func ExpressionTree_CompilesAndExecutesSimplePropertySelector() {
        const Source = `package ExprSimple
import System
import System.Linq.Expressions

class Book(Id int32)

func main() int32 {
    let selector Expression[Func[Book, int32]] = (b Book) -> b.Id + 1
    let compiled = selector.Compile()
    return compiled(Book(41))
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_CompilesAndExecutesSimplePropertySelector")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_CapturedLocalSeesLatestValueThroughBox() {
        const Source = `package ExprCapture
import System
import System.Linq.Expressions

func main() int32 {
    var factor = 2
    let expr Expression[Func[int32, int32]] = (x int32) -> x * factor
    factor = 3
    let compiled = expr.Compile()
    return compiled(14)
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_CapturedLocalSeesLatestValueThroughBox")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_MutableGlobalSeesWritesInDirectAndQuotedTrees() {
        const Source = `package ExprGlobalCapture
import System
import System.Linq
import System.Linq.Expressions

class Helpers {
    shared {
        func Apply(f Expression[Func[int32, int32]], value int32) int32 {
            return f.Compile()(value)
        }
    }
}

var k = 0
let offset = 40
k = 1
let direct Expression[Func[int32, int32]] = (a int32) -> a + k
let quoted Expression[Func[int32, int32]] = (a int32) -> Helpers.Apply((b int32) -> b + k, a)
let get Func[int32] = () -> k
let first = direct.Compile()
let second = quoted.Compile()
let query = ([]int32{offset}).AsQueryable().Select(direct)
let before = "${first(offset)},${second(offset)},${query.Single()},${get()}"
k = 2
let result = "$before;${first(offset)},${second(offset)},${query.Single()},${get()}"
`
        using let references = SampleReferences.CreateResolver()
        let (asm, ctx) = CompileToAssembly(
            Source,
            "ExpressionTree_MutableGlobalSeesWritesInDirectAndQuotedTrees",
            references
        )
        try {
            asm.EntryPoint!!.Invoke(nil, []object? {Array.Empty[string]()})
            let field = asm
                .GetType("ExprGlobalCapture.<Program>")!!
                .GetField("result", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)
            Assert.Equal("41,41,41,1;42,42,42,2", field!!.GetValue(nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_GenericHelperAcceptsBookSelector() {
        const Source = `package ExprCallArg
import System
import System.Linq.Expressions

func useSelector(selector Expression[Func[int32, int32]], value int32) int32 {
    let compiled = selector.Compile()
    let result = compiled(value)
    return result
}

func main() int32 {
    let selector Expression[Func[int32, int32]] = (x int32) -> x + 1
    return useSelector(selector, 41)
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_GenericHelperAcceptsBookSelector")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_MethodParameter_AcceptsDirectBookLambda() {
        const Source = `package ExprDirectBookArg
import System
import System.Linq.Expressions

class Book(Id int32)

func selectValue(selector Expression[Func[Book, int32]], value Book) int32 {
    let compiled = selector.Compile()
    return compiled(value)
}

func main() int32 {
    return selectValue((b Book) -> b.Id, Book(42))
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_MethodParameter_AcceptsDirectBookLambda")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_ImportedMethodCalls_AreRepresentedAndExecuted() {
        const Source = `package ExprImportedCall
import System
import System.Linq.Expressions

func main() int32 {
    let expr Expression[Func[string, int32]] = (s string) -> s.Trim().Length
    let compiled = expr.Compile()
    return compiled("  hi  ")
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_ImportedMethodCalls_AreRepresentedAndExecuted")
        try {
            Assert.Equal(2, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_ConditionalOperator_IsRepresentedAndExecuted() {
        const Source = `package ExprConditional
import System
import System.Linq.Expressions

func main() int32 {
    let expr Expression[Func[int32, int32]] = (x int32) -> x > 0 ? x : -x
    let compiled = expr.Compile()
    return compiled(-42)
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_ConditionalOperator_IsRepresentedAndExecuted")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_UsesClosedLinqMethodsAndTypedDelegateArguments() {
        const Source = `package ExprClosedLinq
import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions

class Word(Text string)

class Helpers {
    shared {
        func Echo[T](x T) T -> x
        func Choose(x int64, add int32 = 2) int64 -> x + add
        func Choose(x object) int64 -> 99
        func Variadic(values ...int32) int32 -> values[0] * 10 + values[1]
        func Nullable(x int32?) int32 -> x ?? 7
    }
}

class Counter[T](value T) {
    func Echo[U](x U) U -> x
    func Value() T -> this.value
}

func Contains[T](values []T, key T) bool {
    let tree Expression[Func[bool]] = () -> values.Contains(key)
    return tree.Compile()()
}

func run() string {
    let words = List[Word]()
    let word = Word("word")
    words.Add(word)
    let strings = List[string]()
    strings.Add("word")
    let ints = []int32{1, 2, 3}
    let q = words.AsQueryable()
    let predicate Expression[Func[Word, bool]] = (item Word) -> strings.Any() && words.Any() && q.Any()
    let filtered = q.Where(predicate).Count()
    let count Expression[Func[int32]] = () -> strings.Count() + words.Count() + q.Count() + ints.Count()
    let sums Expression[Func[int32]] = () -> strings.Select((s string) -> s.Length).Sum() +
        words.Select((w Word) -> w.Text.Length).Sum() + q.Select((w Word) -> w.Text.Length).Sum() +
        ints.Select((x int32) -> x + 1).Sum()
    let counter = Counter[int32](2)
    let calls Expression[Func[int32, int64]] = (x int32) -> Helpers.Choose(int64(x)) + Helpers.Variadic(x, 2) +
        Helpers.Nullable(nil) + Helpers.Echo[int32](counter.Echo[int32](counter.Value()))
    return "$filtered,${count.Compile()()},${sums.Compile()()},${Contains[int32](ints, 2)},${Contains[Word]([]Word{word}, word)},${calls.Compile()(1)}"
}
`
        using let references = SampleReferences.CreateResolver()
        let (asm, ctx) = CompileToAssembly(
            Source,
            "ExpressionTree_UsesClosedLinqMethodsAndTypedDelegateArguments",
            references
        )
        try {
            Assert.Equal("1,6,21,True,True,24", GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_LowersNestedTreesInRuntimeDelegatesAndFieldInitializers() {
        const Source = `package ExprNestedInitializer
import System
import System.Linq.Expressions

class Helpers {
    shared {
        func Apply(f Func[int32]) int32 -> f()
        func ApplyTree(f Func[Expression[Func[int32]]]) int32 -> f().Compile()()
        func Value[T]() int32 -> typeof(T) == typeof(int32) ? 2 : 0
    }
}

class Holder {
    public let Tree Expression[Func[int32]] = () -> Helpers.Apply(() -> 40)
}

func nested[T]() int32 {
    let tree Expression[Func[int32]] = () -> Helpers.ApplyTree(() -> () -> Helpers.Value[T]())
    return tree.Compile()()
}

func run() int32 {
    return Holder().Tree.Compile()() + nested[int32]()
}
`
        let (asm, ctx) = CompileToAssembly(
            Source,
            "ExpressionTree_LowersNestedTreesInRuntimeDelegatesAndFieldInitializers"
        )
        try {
            Assert.Equal(42, GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_UsesExactStringAndConstrainedCalls() {
        const Source = `package ExprConstrainedCalls
import System
import System.Linq.Expressions

class Item[K IEquatable[K]](Id K)

func Match[K IEquatable[K]](id K) Expression[Func[Item[K], bool]] -> (e Item[K]) -> e.Id.Equals(id)
func Equal(b string) Expression[Func[string, bool]] -> (x string) -> x.Equals(b)
func Compare[T IComparable]() Expression[Func[T, bool]] -> (x T) -> x.CompareTo(3) == 0
func IsNil[T IEquatable[T] class]() Expression[Func[T, bool]] -> (x T) -> x.Equals(nil)
func Format[T IFormattable]() Expression[Func[T, string]] -> (x T) -> x.ToString("000", nil)

func run() string {
    let match = Match[string]("id").Compile()(Item[string]("id"))
    let equal = Equal("id").Compile()("id")
    let compare = Compare[int32]().Compile()(3)
    let isNil = IsNil[string]().Compile()("id")
    let formatted = Format[int32]().Compile()(3)
    return "$match,$equal,$compare,$isNil,$formatted"
}
`
        using let references = SampleReferences.CreateResolver()
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_UsesExactStringAndConstrainedCalls", references)
        try {
            Assert.Equal("True,True,True,False,003", GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_SubstitutesUserMethodAndOwnerParameters() {
        const Source = `package ExprUserMethodParameters
import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions

class H {
    shared {
        func Cnt[T](xs IEnumerable[T]) int32 -> xs.Count()
        func Read[T](xs IReadOnlyList[T]) int32 -> xs.Count
        func Lam[T](f Func[T, T], x T) T -> f(x)
        func Get[T](f Func[T]) T -> f()
        func AnyOf[T](xs IEnumerable[T], value T) bool -> xs.Contains(value)
    }
}

class Rp[T] {
    func Add(xs IEnumerable[T]) int32 -> xs.Count()
    func Cnt[U](xs IEnumerable[U], unused T) int32 -> xs.Count()
}

class User(Name string)

func Open[T](xs List[T], value T) int32 {
    let tree Expression[Func[int32]] = () -> H.Cnt[T](xs) + Rp[T]().Cnt[T](xs, value)
    return tree.Compile()()
}

func run() string {
    let names = List[string]()
    names.Add("ok")
    let f Func[string] = () -> "func"
    let identity Expression[Func[int32]] = () -> H.Cnt(names)
    let variant Expression[Func[int32]] = () -> H.Cnt[object](names)
    let list Expression[Func[int32]] = () -> H.Read(names)
    let lambda Expression[Func[int32]] = () -> H.Lam[int32]((x int32) -> x + 1, 3)
    let delegateValue Expression[Func[string]] = () -> H.Get(f)
    let instance Expression[Func[int32]] = () -> Rp[string]().Add(names)
    let users = ([]User{User("ok"), User("no")}).AsQueryable()
    let matches = users.Where((user User) -> H.AnyOf(names, user.Name)).Count()
    let openCount = Open[string](names, "ok")
    return "${identity.Compile()()},${variant.Compile()()},${list.Compile()()},${lambda.Compile()()},${delegateValue.Compile()()},${instance.Compile()()},$matches,$openCount"
}
`
        using let references = SampleReferences.CreateResolver()
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_SubstitutesUserMethodAndOwnerParameters", references)
        try {
            Assert.Equal("1,1,1,4,func,1,1,2", GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_UsesConstructedIndexerParameterTypes() {
        const Source = `package ExprConstructedIndexer
import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions

enum Color { Red, Blue }
data struct Key(Value int32)
class Row(C Color)

func Index[K notnull, V](d Dictionary[K, V], k K) V {
    let tree Expression[Func[V]] = () -> d[k]
    return tree.Compile()()
}

func InterfaceIndex[K notnull](d IDictionary[K, string], k K) string {
    let tree Expression[Func[string]] = () -> d[k]
    return tree.Compile()()
}

func run() string {
    let colors = Dictionary[Color, string]()
    colors.Add(Color.Red, "red")
    let points = Dictionary[Key, string]()
    points.Add(Key(4), "point")
    let code = Dictionary[Color, int32]()
    code.Add(Color.Red, 5)
    let color Expression[Func[string]] = () -> colors[Color.Red]
    let point Expression[Func[string]] = () -> points[Key(4)]
    let selected = ([]Row{Row(Color.Red)}).AsQueryable().Where((row Row) -> code[row.C] == 5)
    return "${color.Compile()()},${point.Compile()()},${selected.Count()},${Index[Color, string](colors, Color.Red)},${InterfaceIndex[Key](points, Key(4))}"
}
`
        using let references = SampleReferences.CreateResolver()
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_UsesConstructedIndexerParameterTypes", references)
        try {
            Assert.Equal("red,point,1,red,point", GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_UsesConstructedImportedDeclaringTypes() {
        const Source = `package ExprConstructedImported
import System
import System.Collections.Generic
import System.Linq.Expressions
import System.Numerics

func run() string {
    let compare Comparison[int32] = (x int32, y int32) -> x - y
    let equal Func[string, string, bool] = (x string, y string) -> x == y
    let hash Func[string, int32] = (x string) -> x.Length
    let comparison Expression[Func[int32]] = () -> Comparer[int32].Create(compare).Compare(3, 2)
    let equality Expression[Func[bool]] = () -> EqualityComparer[string].Create(equal, hash).Equals("a", "a")
    let defaultComparer Expression[Func[bool]] = () -> EqualityComparer[int32].Default.Equals(1, 1)
    let zero Expression[Func[int32]] = () -> Vector[int32].Zero[0]
    return "${comparison.Compile()()},${equality.Compile()()},${defaultComparer.Compile()()},${zero.Compile()()}"
}
`
        using let references = SampleReferences.CreateResolver()
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_UsesConstructedImportedDeclaringTypes", references)
        try {
            Assert.Equal("1,True,True,0", GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_GenericReceiverUsesItsCurrentInstantiation() {
        const Source = `package ExprGenericReceiver
import System
import System.Linq.Expressions

class Holder[T](Value T) {
    public prop Item T -> this.Value
    func Get() T -> this.Value

    func FieldTree() Expression[Func[T]] -> () -> this.Value
    func PropertyTree() Expression[Func[T]] -> () -> this.Item
    func MethodTree() Expression[Func[T]] -> () -> this.Get()
}

func run() int32 {
    let holder = Holder[int32](14)
    return holder.FieldTree().Compile()() + holder.PropertyTree().Compile()() + holder.MethodTree().Compile()()
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_GenericReceiverUsesItsCurrentInstantiation")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_GenericCallTargetsTheReturnedLambda() {
        const Source = `package ExprGenericDelegateReturn
import System
import System.Linq.Expressions

class Helpers {
    shared {
        func Run[T](build Func[Expression[Func[T]]]) T -> build().Compile()()
    }
}

func Run[T](value T) T -> Helpers.Run[T](() -> () -> value)
func run() int32 -> Run[int32](42)
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_GenericCallTargetsTheReturnedLambda")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_PlainStructLiteralInitializesItsFields() {
        const Source = `package ExprPlainStructLiteral
import System
import System.Linq.Expressions

struct Dto {
    public var Value int32
}

func run() int32 {
    let tree Expression[Func[Dto]] = () -> Dto{Value: 42}
    return tree.Compile()().Value
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_PlainStructLiteralInitializesItsFields")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "run").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_Indexers_AreRepresentedAndExecuted() {
        const Source = `package ExprIndexers
import System
import System.Linq.Expressions
import System.Collections.Generic

class Repo(data [3]int32) {
    prop this[index int32] int32 -> this.data[index]
}

func main() int32 {
    let expr Expression[Func[int32]] = () -> [3]int32{ 40, 1, 1 }[0] + Repo([3]int32{ 1, 2, 3 })[1]
    let compiled = expr.Compile()
    return compiled()
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_Indexers_AreRepresentedAndExecuted")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_ObjectConstructionAndArrayCreation_AreRepresentedAndExecuted() {
        const Source = `package ExprNewArray
import System
import System.Linq.Expressions

class Book(Id int32)

func main() int32 {
    let expr Expression[Func[int32]] = () -> Book(40).Id + [2]int32{ 1, 2 }.Length
    let compiled = expr.Compile()
    return compiled()
}
`
        let (asm, ctx) = CompileToAssembly(
            Source,
            "ExpressionTree_ObjectConstructionAndArrayCreation_AreRepresentedAndExecuted"
        )
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_ObjectInitializer_IsRepresentedAndExecuted() {
        const Source = `package ExprObjectInit
import System
import System.Linq.Expressions

class Box {
    prop Width int32
    prop Height int32
    init() { }
}

func main() int32 {
    let expr Expression[Func[int32]] = () -> Box() { Width = 40, Height = 2 }.Width
    let compiled = expr.Compile()
    return compiled()
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_ObjectInitializer_IsRepresentedAndExecuted")
        try {
            Assert.Equal(40, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_TypeTests_AreRepresentedAndExecuted() {
        const Source = `package ExprTypeTests
import System
import System.Linq.Expressions

func main() int32 {
    let expr Expression[Func[object, int32]] = (value object) -> (value is string) ? (value as string)!!.Length : 0
    let compiled = expr.Compile()
    return compiled("forty-two") + compiled(0)
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_TypeTests_AreRepresentedAndExecuted")
        try {
            Assert.Equal(9, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_NestedLambdaArgument_ForDelegateParameter_Executes() {
        const Source = `package ExprNestedDelegate
import System
import System.Linq.Expressions

class Helpers {
    shared {
        func ApplyDelegate(f (int32) -> int32, value int32) int32 {
            return f(value)
        }
    }
}

func main() int32 {
    let expr Expression[Func[int32, int32]] = (x int32) -> Helpers.ApplyDelegate((y int32) -> y + 2, x)
    let compiled = expr.Compile()
    return compiled(40)
}
`
        let (asm, ctx) = CompileToAssembly(Source, "ExpressionTree_NestedLambdaArgument_ForDelegateParameter_Executes")
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    @Fact
    func ExpressionTree_NestedLambdaArgument_ForExpressionParameter_Executes() {
        const Source = `package ExprNestedExpression
import System
import System.Linq.Expressions

class Helpers {
    shared {
        func ApplyExpression(f Expression[(int32) -> int32], value int32) int32 {
            let compiled = f.Compile()
            return compiled(value)
        }
    }
}

func main() int32 {
    let expr Expression[Func[int32, int32]] = (x int32) -> Helpers.ApplyExpression((y int32) -> y + 2, x)
    let compiled = expr.Compile()
    return compiled(40)
}
`
        let (asm, ctx) = CompileToAssembly(
            Source,
            "ExpressionTree_NestedLambdaArgument_ForExpressionParameter_Executes"
        )
        try {
            Assert.Equal(42, GetProgramMethod(asm, "main").Invoke(nil, nil))
        } finally {
            ctx.Unload()
        }
    }

    shared {
        private func GetProgramMethod(asm Assembly, name string) MethodInfo {
            let programType Type? = asm.GetTypes().FirstOrDefault((t Type) -> t.Name == "<Program>")
            Assert.NotNull(programType)
            let method MethodInfo? = programType!!.GetMethod(
                name,
                BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
            )
            Assert.NotNull(method)
            return method!!
        }

        private func CompileToAssembly(source string, contextName string, references ReferenceResolver? = nil)(
            asm Assembly,
            ctx AssemblyLoadContext
        ) {
            using let peStream = MemoryStream()
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let compilation = Compilation(references, tree)
            let result = compilation.Emit(peStream)
            Assert.True(
                result.Success,
                "compilation should succeed: " +
                    string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.Id + ":" + d.Message))
            )
            peStream.Position = 0
            let loadContext = AssemblyLoadContext(contextName, isCollectible: true)
            let asm = loadContext.LoadFromStream(peStream)
            return (asm, loadContext)
        }
    }
}
