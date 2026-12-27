// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Linq
import Xunit

class Issue6967ExpressionTreeRuntimeTests {
    @Theory
    @InlineData(`let direct Expression[Func[int32, int32]] = (row int32) -> Calls.Apply(() -> row)`, "() -> row")
    @InlineData(`Tuple((1, (row int32) -> Calls.Apply(() -> row)))`, "() -> row")
    @InlineData(`Factory(() -> (row int32) -> Calls.Apply(() -> row))`, "() -> row")
    @InlineData(`TupleFactory((1, () -> (row int32) -> Calls.Apply(() -> row)))`, "() -> row")
    @InlineData(
        `let direct Expression[Func[int32, int32]] = (row int32) -> Calls.ApplyTree(() -> () -> row)`,
        "() -> () -> row"
    )
    func TreeParameterCapturesDiagnoseOnceThroughNestedTargets(statement string, offending string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Repro
import System
import System.Linq.Expressions

class Calls {
    shared {
        func Apply(value Func[int32]) int32 -> value()
        func ApplyTree(value Func[Expression[Func[int32]]]) int32 -> value().Compile()()
    }
}
func Tuple(value (int32, Expression[Func[int32, int32]])) {}
func Factory(value Func[Expression[Func[int32, int32]]]) {}
func TupleFactory(value (int32, Func[Expression[Func[int32, int32]]])) {}
func Main() {
` + statement + "\n}\n", "NestedTreeParameterCapture", true)
        let column = statement.IndexOf(offending, StringComparison.Ordinal) + 1
        Assert.NotEqual(0, code)
        Assert.Matches("\\.gs\\(15,$column,15,\\d+\\): error GS0473: .*expression-tree parameter 'row'", output)
        Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains("error GS0473:", StringComparison.Ordinal))
        )
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func VoidTreesMayDiscardTheValueOfACall() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

class Service {
    func Do(value int32) int32 {
        Console.WriteLine(value)
        return value + 1
    }
}

func Enqueue(job Expression[Action]) { job.Compile()() }

class Scheduler {
    func Run(job Expression[Action[Service]], service Service, marker int32 = 8) {
        job.Compile()(service)
        Console.WriteLine(marker)
    }
    shared {
        func RunShared(job Expression[Action[Service]], service Service) { job.Compile()(service) }
    }
}

func Pick(job Expression[Action[Service]]) string -> "action"
func Pick(job Expression[Func[Service, int32]]) string -> "func"

func Main() {
    let s = Service()
    Enqueue(() -> s.Do(1))
    Scheduler().Run((service Service) -> service.Do(2), s)
    Scheduler.RunShared((service Service) -> service.Do(3), s)
    Console.WriteLine(Pick((service Service) -> service.Do(4)))
}`, "VoidTreeArguments", true)
        IlVerifier.Verify(program)
        Assert.Equal("1\n2\n8\n3\nfunc\n", fixture.Run(program))
    }

    @Fact
    func UserCallsTargetTypeTupleElementsBeforeEmit() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq.Expressions

class H[T] {
    func Instance(t (Expression[Func[T]], int32)) T -> t.Item1.Compile()()
    shared {
        func Static(t (Expression[Func[T]], int32)) T -> t.Item1.Compile()()
    }
}

func Run[T](t (Expression[Func[T]], int32)) T -> t.Item1.Compile()()
func Nested[T](t ((Expression[Func[T]], int32), int32)) T -> t.Item1.Item1.Compile()()
func Factory[T](t (int32, Func[Expression[Func[T]]])) T -> t.Item2().Compile()()

func Go[T](v T) {
    Console.WriteLine(Run[T]((() -> v, 1)))
    Console.WriteLine(Nested[T](((() -> v, 1), 2)))
    Console.WriteLine(Factory[T]((1, () -> () -> v)))
}

func Main() {
    Console.WriteLine(H[int32].Static((() -> 7, 1)))
    Console.WriteLine(H[int32]().Instance((() -> 7, 1)))
    Go[int32](7)
}`, "TupleTreeArguments", true)
        IlVerifier.Verify(program)
        Assert.Equal("7\n7\n7\n7\n7\n", fixture.Run(program))
    }

    @Fact
    func MaterializedTupleCannotReinterpretADelegateAsATree() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Repro
import System
import System.Linq.Expressions
func Run[T](t (Expression[Func[T]], int32)) T -> t.Item1.Compile()()
func Go[T](v T) T {
    let value = (() -> v, 1)
    return Run[T](value)
}
`, "MaterializedTuple", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(7,19,7,24): error GS0155:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func EmitRejectsMaterializedTupleAtASubstitutedParameter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Repro
import System
import System.Linq.Expressions
func Identity[T](value T) T -> value
func Go[T](v T) (Expression[Func[T]], int32) {
    let value = (() -> v, 1)
    return Identity[(Expression[Func[T]], int32)](value)
}
`, "MaterializedTupleAtSubstitutedParameter", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(7,51,7,56): error GS0155:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func TreeReturningDelegatesRunInASeparateProcess() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq
import System.Linq.Expressions
import System.Threading.Tasks

func Direct[T](f Func[Expression[Func[T]]]) T -> f().Compile()()
func Deep[T](f Func[Func[Expression[Func[T]]]]) T -> f()().Compile()()
func Tuple[T](f Func[(Expression[Func[T]], int32)]) T {
    let (tree, _) = f()
    return tree.Compile()()
}
func Async[T](f Func[Task[Expression[Func[T]]]]) T -> f().GetAwaiter().GetResult().Compile()()
func Go[T](v T) {
    Console.WriteLine(Direct[T](() -> () -> v))
    Console.WriteLine(Deep[T](() -> () -> () -> v))
    Console.WriteLine(Tuple[T](() -> (() -> v, 1)))
    Console.WriteLine(Async[T](async () -> () -> v))
}
func Main() {
    Go[int32](7)
    let xs = []int32{7}
    Console.WriteLine(xs.Select[int32, Expression[Func[int32]]]((i int32) -> () -> i).First().Compile()())
}`, "TreeReturningDelegates", true, "/r:" + typeof(Enumerable).Assembly.Location)
        IlVerifier.Verify(program)
        Assert.Equal("7\n7\n7\n7\n7\n", fixture.Run(program))
    }

    @Fact
    func InvalidTreeReturnsAndMissingNamesAreDiagnosedAtTheBody() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Repro
import System
import System.Linq.Expressions
func Direct[T](f Func[Expression[Func[T]]]) T -> f().Compile()()
func Generic[T]() T -> Direct[T](() -> () -> "s")
func Closed() Expression[Func[int32]] -> () -> "s"
func Missing[T]() T -> Direct[T](() -> () -> missing)
`, "InvalidTreeReturns", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(5,46,5,49): error GS0155:", output, StringComparison.Ordinal)
        Assert.Contains("(6,48,6,51): error GS0155:", output, StringComparison.Ordinal)
        Assert.Contains("(7,46,7,53): error GS0125:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains("error GS0125:", StringComparison.Ordinal))
        )
    }

    @Fact
    func TreeProjectionsUseExactFieldsAndProviderVisibleConstruction() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package Repro
import System
import System.Linq
import System.Linq.Expressions

class User(Id int32, Name string)
class Am(key int32) {
    public var Key int32 = key
    func Tree() Expression[Func[int32]] -> () -> this.Key
}

struct Pt {
    public var X int32
    public var Y string?
    init() {
        Console.WriteLine("must not run")
        this.X = 1
    }
    init(x int32, y string?) {
        this.X = x
        this.Y = y
    }
}

struct ReadOnly {
    public let X int32
    public var Y int32
    init() {
        this.X = 1
        this.Y = 2
    }
}

data class Pc(X int32, Y string)

func Main() {
    let users = ([]User{User(7, "a")}).AsQueryable()
    let point Expression[Func[User, Pt]] = (u User) -> Pt{X: u.Id, Y: u.Name}
    let partial Expression[Func[User, Pt]] = (u User) -> Pt{Y: u.Name}
    let readonly Expression[Func[User, ReadOnly]] = (u User) -> ReadOnly{X: u.Id}
    let record Expression[Func[User, Pc]] = (u User) -> Pc{X: u.Id, Y: u.Name}
    let reversed Expression[Func[User, Pc]] = (u User) -> Pc{Y: u.Name, X: u.Id}
    Console.WriteLine(Am(7).Tree().Compile()())
    Console.WriteLine("${point.Body.NodeType},${partial.Body.NodeType},${record.Body.NodeType},${reversed.Body.NodeType}")
    let full = users.Select(point).Single()
    let read = users.Select(readonly).Single()
    Console.WriteLine("${full.X},${full.Y},${users.Select(partial).Single().X},${read.X},${read.Y},${users.Select(record).Single().Y}")
}`, "ExactProjection", true, "/r:" + typeof(Enumerable).Assembly.Location, "/r:" + typeof(Queryable).Assembly.Location)
        IlVerifier.Verify(program)
        Assert.Equal("7\nMemberInit,Block,New,Block\n7,a,0,7,0,a\n", fixture.Run(program))
    }
}
