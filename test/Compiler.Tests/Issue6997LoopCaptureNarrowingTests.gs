// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import Xunit

class Issue6997LoopCaptureNarrowingTests {
    @Fact
    func DiscoveryCopiesNestedNarrowingFrames() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const source = `import System
import System.Collections.Generic
class Person {
    let Name string?
    init(value string?) { this.Name = value }
}
func Total(guarded string?, conditional string?, target object, person Person) int32 {
    var total = 0
    if guarded == nil { return 0 }
    if conditional != nil {
        if target is string matched {
            if person.Name != nil {
                let memberLength = person.Name.Length
                for k in []int32{1, 2} {
                    List[int32]{1, 2}.ForEach(x -> { total += x * k })
                }
                total += guarded.Length + conditional.Length + matched.Length + memberLength
            }
        }
    }
    return total
}
Console.WriteLine(Total("a", "bc", "def", Person("ghij")))
`
        let (code, log) = fixture.TryCompile(source, "probe-frames", true, fixture.ReferencePackArguments(true))
        Assert.True(code == 0, log)
        Assert.Equal("19\n", fixture.Run("probe-frames.dll"))
    }

    @Theory
    @InlineData("func() { n *= Operand() }", "if n != nil { g()\n            Console.WriteLine(Read(n)) }")
    @InlineData(
        "() -> { n *= Operand() }",
        "let run = () -> { if n != nil { g()\n            Console.WriteLine(Read(n)) } }\n        run()"
    )
    func ACallInAnotherLiteralSeesTheSameLoopFacts(store string, read string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const template = `import System
func Operand() int32? -> nil
func Read(x int32) int32 -> x
func Main() {
    var n int32? = 4
    var g () -> void = () -> { /* no initial write */ }
    for i in []int32{0, 1} {
        READ
        let late = STORE
        g = late
    }
}
`
        let source = template.Replace("READ", read).Replace("STORE", store)
        let (code, log) = fixture.TryCompile(source, "lexical-loop-capture", true, fixture.ReferencePackArguments(true))
        Assert.NotEqual(0, code)
        Assert.Contains("(9,36,9,37): error GS0154:", log)
        Assert.DoesNotContain("GS9998", log)
    }

    @Theory
    @InlineData("", "f()", "int32?", "nil", true)
    @InlineData("repeat: ", "f()", "int32?", "nil", true)
    @InlineData("", "Touch()", "int32?", "nil", true)
    @InlineData("", "f()", "int32", "2", false)
    func ACallBeforeALateCaptureUsesTheConvertedStoreEffect(
        label string,
        call string,
        operandType string,
        operand string,
        rejects bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
func Operand() TYPE -> VALUE
func Read(x int32) int32 -> x
func Touch() { /* no effects */ }
func Main() {
    var n int32? = 4
    var f () -> void = () -> { /* no initial write */ }
    LABELfor i in []int32{0, 1} {
        if n != nil {
            CALLBACK
            Console.WriteLine(Read(n))
        }
        f = () -> { n *= Operand() }
    }
}
`.Replace("TYPE", operandType).Replace("VALUE", operand).Replace("LABEL", label).Replace("CALLBACK", call)
        let (code, log) = fixture.TryCompile(source, "late-capture", true, fixture.ReferencePackArguments(true))
        if rejects {
            Assert.NotEqual(0, code)
            Assert.Contains("(11,36,11,37): error GS0154:", log)
        } else {
            Assert.True(code == 0, log)
            Assert.Equal("4\n8\n", fixture.Run("late-capture.dll"))
        }
    }
}
