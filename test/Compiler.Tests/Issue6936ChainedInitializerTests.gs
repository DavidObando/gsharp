// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import System.Text
import Xunit

class Issue6936ChainedInitializerTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func ClassLiteralSelectsParameterlessConstructorInEitherOrder(defaultFirst bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const initWithArgument = "init(value int32) { CtorValue = value }"
        const defaultInit = "init() { CtorValue = 7 }"
        let constructors = if defaultFirst {
            defaultInit + "\n    " + initWithArgument
        } else {
            initWithArgument + "\n    " + defaultInit
        }
        let assembly = fixture.Compile((`class Node {
    var Next Node?
    var Value int32
    var CtorValue int32
    CTORS
}

struct Root { var Next Node }

let direct = Node{Value: 42}
System.Console.WriteLine(direct.Value + direct.CtorValue)
let x = Root{Next: Node(100)}
x.Next.Next = Node{Value: 42}
let chained = x.Next.Next!!
System.Console.WriteLine(chained.Value + chained.CtorValue)
`).Replace("CTORS", constructors, StringComparison.Ordinal), "chained-initializer", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("49\n49\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
    }

    @Theory
    @InlineData("init(value int32) { Value = value }", "GS0144")
    @InlineData("private init() { }", "GS0472")
    func ClassLiteralRejectsMissingOrInaccessibleConstructor(constructor string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "class Node {\n    var Value int32\n    " + constructor + "\n}\nlet x = Node{Value: 42}",
            "constructor-error",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("constructor-error.gs(5,9,5,13): error " + diagnostic + ":", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "constructor-error.dll")))
    }

    @Theory
    @InlineData("init(value int32 = 7) { CtorValue = value }", "49")
    @InlineData("init(values ...int32) { CtorValue = values.Length }", "42")
    func ClassLiteralUsesOrdinaryOptionalOrVariadicArguments(constructor string, expected string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(
            "class Node {\n    var Value int32\n    var CtorValue int32\n    " +
                constructor +
                "\n}\nlet x = Node{Value: 42}\nSystem.Console.WriteLine(x.Value + x.CtorValue)",
            "omitted-arguments",
            true
        )
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes(expected + Environment.NewLine), fixture.RunBytes(assembly))
    }

    @Fact
    func ImplicitGenericBaseChainDoesNotUseParameterizedPrimaryConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`open class Base[T](Value T)
class DefaultChild : Base[int32]
class ArgumentChild : Base[int32](42)
System.Console.WriteLine(DefaultChild{}.Value)
System.Console.WriteLine(ArgumentChild{}.Value)
`, "generic-base-constructors", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("0\n42\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
    }

    @Fact
    func EmptyPrimaryConstructorDoesNotUseBodyOverload() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`class Node() {
    var Value int32
    init(value int32) { Value = value }
}
System.Console.WriteLine(Node{Value: 42}.Value)
System.Console.WriteLine(Node(7).Value)
`, "empty-primary-constructor", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("42\n7\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
    }

    @Fact
    func ConvenienceConstructorDelegatesWithoutRequiringParameterlessBase() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`open class Base {
    var Value int32
    protected init(value int32) { Value = value }
}
class Child : Base {
    init(value int32) : base(value) { }
    convenience init() { init(42) }
}
System.Console.WriteLine(Child{}.Value)
`, "convenience-constructor", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("42" + Environment.NewLine), fixture.RunBytes(assembly))
    }
}
