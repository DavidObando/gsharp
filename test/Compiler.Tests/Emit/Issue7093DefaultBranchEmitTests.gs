package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7093DefaultBranchEmitTests {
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
