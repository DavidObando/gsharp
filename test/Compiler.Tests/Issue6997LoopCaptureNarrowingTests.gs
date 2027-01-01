// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import System.Linq
import Xunit

class Issue6997LoopCaptureNarrowingTests {
    @Theory
    @InlineData("let _ = b.P", "int32?", "nil", true)
    @InlineData("b.P = 3", "int32?", "nil", true)
    @InlineData("b.P += 1", "int32?", "nil", true)
    @InlineData(`let _ = "$b"`, "int32?", "nil", true)
    @InlineData("if b.P > 0 { /* done */ }", "int32?", "nil", true)
    @InlineData("let _ = []int32{b.P}", "int32?", "nil", true)
    @InlineData("let _ = b.Auto", "int32?", "nil", false)
    @InlineData("b.Auto = 3", "int32?", "nil", false)
    @InlineData("let _ = b.P", "int32", "2", false)
    func ImplicitCallsUseTheExistingUserCodeRule(effect string, operandType string, operand string, rejects bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
func Operand() OPERAND_TYPE -> STORED_VALUE
func Read(x int32) int32 -> x
class Hook { shared { var Call () -> void = () -> { /* no initial write */ } } }
class Box {
    prop Auto int32 { get; set; }
    prop P int32 {
        get { Hook.Call()
            return 1 }
        set { Hook.Call() }
    }
    override func ToString() string {
        Hook.Call()
        return ""
    }
}
func Main() {
    var n int32? = 4
    let b = Box()
    for i in []int32{0, 1} {
        if n != nil {
            EFFECT
            Console.WriteLine(Read(n))
        }
        Hook.Call = () -> { n *= Operand() }
    }
}
`.Replace("OPERAND_TYPE", operandType).Replace("STORED_VALUE", operand).Replace("EFFECT", effect)
        let (code, log) = fixture.TryCompile(source, "implicit-loop-call", true, fixture.ReferencePackArguments(true))
        if rejects {
            Assert.NotEqual(0, code)
            Assert.Contains("(23,36,23,37): error GS0154:", log)
            Assert.DoesNotContain("GS9998", log)
        } else {
            Assert.True(code == 0, log)
            Assert.Equal(if operand == "2" { "4\n8\n" } else { "4\n4\n" }, fixture.Run("implicit-loop-call.dll"))
        }
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ImportedAccessorKillsTheSameCaptureFact(mode string) {
        using let model = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`using System;
namespace Imported;
public class Box {
    public static Action? Callback;
    public int P { get { Callback?.Invoke(); return 1; } }
}
`, "LoopImportedAccessor", explicitReferences: true)
        let (code, log) = fixture.TryCompile(`import System
import Imported
func Null() int32? -> nil
func Read(x int32) int32 -> x
func Main() {
    var n int32? = 4
    let b = Box()
    for i in []int32{0, 1} {
        if n != nil {
            let _ = b.P
            Console.WriteLine(Read(n))
        }
        Box.Callback = () -> { n *= Null() }
    }
}
`, "imported-loop-call", true, fixture.ReferencePackArguments(true).Append("/r:" + library).ToArray())
        Assert.NotEqual(0, code)
        Assert.Contains("(11,36,11,37): error GS0154:", log)
        Assert.DoesNotContain("GS9998", log)
    }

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
