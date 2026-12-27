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

    @Theory
    @InlineData("", "", "value int32")
    @InlineData("[T]", "[int32]", "value int32")
    @InlineData("", "", "value int32 = 3")
    @InlineData("[T]", "[int32]", "value int32 = 3")
    func EmptyPrimaryListKeepsOnlyTheAuthoredConstructor(
        genericDeclaration string,
        genericUse string,
        parameter string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile((`open class BaseDECL {
    var V int32
    init(PARAMETER) { V = value }
}
class Child() : BaseTYPE {
    init(value int32) : base(value) { }
}
System.Console.WriteLine(Child(9).V)
System.Console.WriteLine(typeof(Child).GetConstructors().Length)
`)
            .Replace("DECL", genericDeclaration)
            .Replace("TYPE", genericUse)
            .Replace("PARAMETER", parameter), "authored-constructor", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("9\n1\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
    }

    @Fact
    func EmptyPrimaryListUsesAuthoredParameterlessConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`class Node() {
    var V int32
    init() { V = 3 }
}
System.Console.WriteLine(Node().V)
System.Console.WriteLine(Node{}.V)
`, "authored-parameterless", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("3\n3\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
    }

    @Theory
    @InlineData("class")
    @InlineData("data class")
    func EmptyPrimaryListRunsFieldInitializerBeforeLiteralEntry(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`func Trace(message string) int32 {
    System.Console.WriteLine(message)
    return 42
}
` + kind + ` P() { var V int32 = Trace("field") }
let p = P{V: Trace("entry")}
System.Console.WriteLine(p.V)
`, "empty-primary-order", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("field\nentry\n42\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
    }

    @Fact
    func EmptyPrimaryListDoesNotSupplyAnAttributeConstructor() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`class TagAttribute() : System.Attribute {
    public init(value int32) { }
}
@Tag(9)
class Valid { }
@Tag
class Invalid { }
`, "missing-attribute-constructor", false)
        Assert.NotEqual(0, code)
        Assert.Contains("missing-attribute-constructor.gs(6,1,6,5): error GS0583:", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "missing-attribute-constructor.dll")))
    }

    @Theory
    @InlineData("()")
    @InlineData("{Value: 42}")
    func EmptyPrimaryListCannotSupplyAnAuthoredRequiredParameter(construction string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`class Node() {
    var Value int32
    init(value int32) { Value = value }
}
let value = Node` + construction, "missing-empty-primary", true)
        Assert.NotEqual(0, code)
        Assert.Contains("missing-empty-primary.gs(5,13,5,17): error GS0144:", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "missing-empty-primary.dll")))
    }

    @Theory
    @InlineData("open class B(V int32) : A(3) { }\nclass E : B { }", "(5,7,5,8)")
    @InlineData("open class B(V int32) : A() { }\nclass E : B { init() { } }", "(5,15,5,19)")
    @InlineData("open class B[T](V T) : A(3) { }\nclass E : B[int32] { }", "(5,7,5,8)")
    @InlineData("open class B(V int32) : System.Exception(\"m\") { }\nclass E : B { }", "(5,7,5,8)")
    @InlineData("open class B(V int32) : A { }\nclass E : B { }", "(5,7,5,8)")
    func ImplicitBaseCallRejectsRequiredForwardingConstructor(declarations string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "open class A {\n    init(value int32 = 3) { }\n}\n" + declarations + "\nlet value = E()",
            "missing-base-constructor",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("missing-base-constructor.gs" + span + ": error GS0214:", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "missing-base-constructor.dll")))
    }

    @Fact
    func ImplicitBaseCallsForwardOptionalArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`class C : B
open class A {
    var X int32
    init(value int32 = 3) { X = value }
}
open class B(V int32 = 9) : A
class D : B { init() { } }
class EmptyPrimary() : A
System.Console.WriteLine(C().V + C().X)
System.Console.WriteLine(D().V + D().X)
System.Console.WriteLine(EmptyPrimary().X)
`, "optional-base-constructor", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("12\n12\n3\n".ReplaceLineEndings()), fixture.RunBytes(assembly))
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
