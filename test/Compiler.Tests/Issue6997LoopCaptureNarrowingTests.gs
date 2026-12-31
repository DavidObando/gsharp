// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import Xunit

class Issue6997LoopCaptureNarrowingTests {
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
