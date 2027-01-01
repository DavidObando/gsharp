package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7093DefaultBranchEmitTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func NilWithATypedArmKeepsNaturalLambdaInference(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq
import System.Threading.Tasks
var no = false
func U[T](f () -> T) T -> f()
func F(f () -> int64?) string -> "long"
func F(f () -> object?) string -> "object"
func N(f () -> int64) string -> "long"
func N(f () -> object) string -> "object"
Console.WriteLine(Task.Run(() -> { return if no { 7 } else { nil } }).Result == nil)
let xs = []int32{7}
for y in xs.Select(x -> { return if no { x } else { nil } }) { Console.WriteLine(y == nil) }
Console.WriteLine(U(() -> { return if no { 7 } else { nil } }) == nil)
Console.WriteLine(F(() -> if no { 7 } else { nil }))
Console.WriteLine(F(() -> { return if no { 7 } else { nil } }))
Console.WriteLine(N(() -> if no { 7 } else { nil }))
`, "NaturalNilBranchInference", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("True\nTrue\nTrue\nobject\nobject\nobject\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ExpressionAndBlockLambdaResultsShareTheBranchTarget(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
func Fl(f () -> int32?) bool -> f() == nil
var no = false
Console.WriteLine(Fl(() -> if no { nil } else if no { 7 } else { default }))
Console.WriteLine(Fl(() -> { return if no { nil } else if no { 7 } else { default } }))
Console.WriteLine(Fl(() -> if no { 7 } else if no { nil } else { default }))
Console.WriteLine(Fl(() -> { return if no { 7 } else if no { nil } else { default } }))
`, "SharedLambdaBranchTarget", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("True\nTrue\nTrue\nTrue\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func PendingMixedReturnDoesNotChangeOverloadRanking(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
func F(f Func[int32?]) string -> "int"
func F(f Func[object?]) string -> "object"
func R(f Func[object?]) string -> "object"
func R(f Func[int32?]) string -> "int"
var no = false
Console.WriteLine(F(() -> { return if no { 7 } else { default } }))
Console.WriteLine(R(() -> { return if no { 7 } else { default } }))
`, "PendingMixedReturnRanking", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("int\nint\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func PendingElseIfAndWholeTupleAssignmentUseTheDestination(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
var no = false
let result int32? = if no { 7 } else if no { nil } else { default }
var pair (int32?, int32) = (nil, 1)
pair = (if no { 7 } else { default }, 2)
Console.WriteLine(result == nil)
Console.WriteLine(pair.Item1 == nil)
Console.WriteLine(pair.Item2)
`, "PendingElseIfAndTupleTarget", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("True\nTrue\n2\n", fixture.Run(program))
    }

    @Fact
    func NestedPendingSwitchAndIfLetReuseTheBoundArms() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        var switchValue = "7"
        var ifLetValue = "7"
        var conditionalValue = "7"
        for var depth = 0; depth < 8; depth++ {
            switchValue = "G(switch Check() { case true: ${switchValue} default: default })"
            ifLetValue = "G(if let p = Get() { ${ifLetValue} } else { default })"
            conditionalValue = "G(if Check() { ${conditionalValue} } else if no { default } else { default })"
        }
        let program = fixture.Compile(`import System
func Check() bool {
    effects++
    return no
}
func Get() int32? {
    effects++
    return nil
}
func G(x int32) int32 -> x
var effects = 0
var no = false
` + "Console.WriteLine(${switchValue})\nConsole.WriteLine(${ifLetValue})\n" + "Console.WriteLine(${conditionalValue})\nConsole.WriteLine(effects)\n", "NestedPendingArms", true)
        IlVerifier.Verify(program)
        Assert.Equal("0\n0\n0\n3\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func BlockReturnsCanWaitForADelegateTarget(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading.Tasks
func F(f Func[string?]) string? -> f()
func A(f Func[Task[string?]]) string? -> f().Result
func G[T](f Func[T], value T) T -> f()
var no = false
let opt int32? = nil
Console.WriteLine(F(() -> { return if no { nil } else { default } }) == nil)
Console.WriteLine(F(() -> { return if no { throw InvalidOperationException() } else { default } }) == nil)
Console.WriteLine(F(() -> { return if no { default } else { default } }) == nil)
Console.WriteLine(F(() -> { return if let i = opt { nil } else { default } }) == nil)
Console.WriteLine(F(() -> { return switch no { case true: nil default: default } }) == nil)
Console.WriteLine(A(async () -> { return if no { nil } else { default } }) == nil)
Console.WriteLine(G[string?](() -> { return if no { nil } else { default } }, "anchor") == nil)
let natural = () -> { return if no { 7 } else { default } }
Console.WriteLine(natural())
`, "DeferredBlockReturns", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("True\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\n0\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func AssignmentKeepsTheContextOfWrappedDefaultBranches(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
var no = false
var value int32? = 1
value = (if no { 7 } else { default })
Console.WriteLine(value == nil)
value = checked(if no { 7 } else { default })
Console.WriteLine(value == nil)
var boxed object? = 1
boxed = (switch no { case true: 7 default: default })
Console.WriteLine(boxed == nil)
var pair (int32?, int32) = (1, 2)
pair.Item1 = (if no { 7 } else { default })
Console.WriteLine(pair.Item1 == nil)
`, "DefaultNestedAssignmentTargets", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("True\nTrue\nTrue\nTrue\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ParenthesesCheckedLambdasAndYieldsKeepTheDefaultTarget(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
var no = false
let b int32? = (if no { 7 } else { default })
let c int32? = checked(if no { 7 } else { default })
let d int32? = (switch no { case true: 7 default: default })
let boxed object? = (if no { 7 } else { default })
let fn Func[int32?] = () -> if no { 7 } else { default }
func Eval(f Func[int32?]) bool -> f() == nil
func Y() sequence[int32?] { yield if no { 7 } else { default } }
Console.WriteLine(b == nil)
Console.WriteLine(c == nil)
Console.WriteLine(d == nil)
Console.WriteLine(boxed == nil)
Console.WriteLine(fn() == nil)
Console.WriteLine(Eval(() -> if no { 7 } else { default }))
for value in Y() { Console.WriteLine(value == nil) }
`, "DefaultNestedTargets", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("True\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func BareDefaultsUseTheContextOrAnotherArm(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
func IsNil(x int32?) bool -> x == nil
var c = false
var effects = 0
Console.WriteLine(IsNil(if c { 7 } else {
    effects++
    default
}))
Console.WriteLine(IsNil(switch c { case true: 7 default: default }))
let i = if c { 7 } else { default }
let s = switch c { case true: 7 default: default }
let pair (int32?, int32?) = (if c { 7 } else { default }, default)
Console.WriteLine(i)
Console.WriteLine(s)
Console.WriteLine(pair.Item1 == nil && pair.Item2 == nil)
Console.WriteLine(effects)
`, "DefaultBranchTargets", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes("True\nTrue\n0\n0\nTrue\n1\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Theory
    @InlineData("if c { default } else { default }")
    @InlineData("switch c { case true: default default: default }")
    @InlineData("(default, 1)")
    @InlineData("() -> { return if c { nil } else { default } }")
    func ADefaultWithNoTargetReportsAnOrdinaryError(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(
            "var c = true\nlet value = " + expression,
            "UntargetedDefault",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0362", diagnostics)
        Assert.DoesNotContain("GS9998", diagnostics)
    }
}
