// <copyright file="Adr0170EscapedIdentifierTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

/// ADR-0170 / issue #3610: escaped identifiers. `$name` spells an
/// ordinary identifier whose semantic name is the characters after the
/// `$` — never keyword-classified, byte-identical metadata to the
/// unescaped name, legal (and redundant) on non-keywords, accepted in every
/// name position including package segments and member access.
open class Adr0170EscapedIdentifierTests {
    @Fact
    func Lexer_EscapedIdentifier_KeepsSourceTextAndCarriesName() {
        let tokens = SyntaxTree.ParseTokens("$$defer")
        let token = Assert.Single(tokens.Where((t SyntaxToken) -> t.Kind != SyntaxKind.EndOfFileToken))
        Assert.Equal(SyntaxKind.IdentifierToken, token.Kind)
        Assert.Equal("$$defer", token.Text)
        Assert.Equal("defer", token.ValueText)
    }

    @Fact
    func Lexer_BareDollar_ReportsBadCharacter() {
        let tree = SyntaxTree.Parse(SourceText.From("var x = $$ 1"))
        Assert.Contains(tree.Diagnostics, (d Diagnostic) -> d.Message.Contains("$$", StringComparison.Ordinal))
    }

    @Fact
    func KeywordNamedClass_DeclaresConstructsAndEmitsUnescapedMetadataName() {
        const source = `
package P
import System

class $defer {
    prop Value int32 -> 19
}

let d = $defer{}
Console.WriteLine(d.Value)
`
        let (output, assembly) = CompileLoadRun(source, "Adr0170-Class")
        Assert.Equal("19", output.Trim())
        // ADR-0170 §Metadata: the emitted type's name is the UNESCAPED name.
        Assert.Contains(assembly, (name string) -> name == "defer")
    }

    @Fact
    func EscapedAndPlainSpellings_DenoteTheSameName() {
        const source = (`
package P
import System

class Widget {
    prop Value int32 -> 7
}

// ` + "`" + `$Widget` + "`" + ` ≡ ` + "`" + `Widget` + "`" + `: escaping a non-keyword is legal and redundant.
let w = $Widget{}
Console.WriteLine(w.$Value)
`)
        let (output, _) = CompileLoadRun(source, "Adr0170-Equivalence")
        Assert.Equal("7", output.Trim())
    }

    @Fact
    func KeywordNamedParameterAndLocal_Work() {
        const source = `
package P
import System

func describe($params string) string {
    let $type = $params + "!"
    return $type
}

Console.WriteLine(describe("go"))
`
        let (output, _) = CompileLoadRun(source, "Adr0170-ParamLocal")
        Assert.Equal("go!", output.Trim())
    }

    @Fact
    func KeywordNamedPackageSegment_DeclaresAndEmits() {
        const source = `
package $class.Inner
import System

class Marker {
    prop Value int32 -> 3
}

let m = Marker{}
Console.WriteLine(m.Value)
`
        let (output, _) = CompileLoadRun(source, "Adr0170-Package")
        Assert.Equal("3", output.Trim())
    }

    @Fact
    func KeywordNamedMemberAccess_ResolvesThroughEscape() {
        const source = `
package P
import System

class Bag {
    prop $func int32 -> 11
    func $defer() int32 {
        return this.$func + 1
    }
}

let b = Bag{}
Console.WriteLine(b.$defer())
`
        let (output, assembly) = CompileLoadRun(source, "Adr0170-Members")
        Assert.Equal("12", output.Trim())
        Assert.Contains(assembly, (name string) -> name == "Bag")
    }

    @Fact
    func Interpolation_ResolvesEscapedDeclaredVariableByName() {
        const source = `
package P
import System

var $defer = 41
Console.WriteLine("value=${$defer + 1}")
`
        let (output, _) = CompileLoadRun(source, "Adr0170-Interpolation")
        Assert.Equal("value=42", output.Trim())
    }

    @Fact
    func EscapedSpelling_CannotMintADistinctName() {
        // `$foo` and `foo` declare the SAME name (C#'s @foo rule): the second
        // declaration collides, and the escape never reaches metadata.
        const source = `
package P

var $foo = 1
var foo = 2
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let compilation = Compilation(tree)
        let result = compilation.Emit(MemoryStream())
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Message.Contains("foo", StringComparison.Ordinal) &&
                d.Message.Contains("already declared", StringComparison.Ordinal)
        )
    }

    @Fact
    func NameOf_EscapedIdentifier_YieldsUnescapedName() {
        // Matches C#: `nameof(@class)` is "class" — the escape is a spelling,
        // not part of the name. Covers the type, member, and local forms.
        const source = `
package P
import System

class $class {
    prop $defer int32 -> 1
}

let $type = 5
Console.WriteLine(nameof($class))
Console.WriteLine(nameof($class.$defer))
Console.WriteLine(nameof($type))
`
        let (output, _) = CompileLoadRun(source, "Adr0170-NameOf")
        Assert.Equal(string.Join(Environment.NewLine, "class", "defer", "type"), output.Trim())
    }

    /// A diagnostic names the type, not the spelling of one of its parts.
    @Theory
    @InlineData("class $$Part { }\npartial class Part { }", "GS0475")
    @InlineData("interface $$Part { }\npartial interface Part { }", "GS0475")
    @InlineData("partial class $$Part[T] { }\npartial class Part[U] { }", "GS0480")
    func PartialTypeDiagnostics_NameTheTypeWithoutTheEscape(declarations string, id string) {
        let result = Compilation(SyntaxTree.Parse(SourceText.From("package P\n" + declarations))).Emit(MemoryStream())
        let diagnostic = Assert.Single(result.Diagnostics)
        Assert.Equal(id, diagnostic.Id)
        Assert.Contains("'Part'", diagnostic.Message, StringComparison.Ordinal)
    }

    /// The token of a base type covers the written name, and its value is the name.
    @Theory
    @InlineData("$$Base", "Base")
    @InlineData("Outer.$$Base", "Outer.Base")
    func BaseTypeToken_CoversTheWrittenName(written string, name string) {
        let tree = SyntaxTree.Parse(SourceText.From("package P\nclass D : $written, $written { }"))
        let declaration = tree.Root.DescendantNodes().OfType[StructDeclarationSyntax]().Single()
        for token in[]SyntaxToken? {
            declaration.BaseTypeIdentifier,
            declaration.AdditionalBaseTypeIdentifiers.Single()
        } {
            Assert.Equal(written, tree.Text.ToString(token!!.Span))
            Assert.Equal(name, token?.ValueText)
        }
    }

    /// Every declaration and every write stores the name without its `$`, so the uses find it in either spelling.
    @Theory
    @InlineData(`
func F(o object) string { if o is var $class { return "is ${$class}" } return "" }
Console.WriteLine(F("a"))`, "is a")
    @InlineData(`
func F(o object) int32 { if o is string $class { return $class.Length } return 0 }
Console.WriteLine(F("abc"))`, "3")
    @InlineData(`
func F(o object) int32 { if o is string $text { return text.Length } return 0 }
Console.WriteLine(F("abc"))`, "3")
    @InlineData(`
func F(o object) int32 { return switch o { case string{Length: var $defer}: $defer default: 0 } }
Console.WriteLine(F("abc"))`, "3")
    @InlineData(`
if Int32.TryParse("12", out let $defer) { Console.WriteLine($defer) }`, "12")
    @InlineData(`
if Int32.TryParse("13", out var number) { Console.WriteLine($number) }`, "13")
    @InlineData(`
class Box { var N int32 }
func Run() {
    let $class = Box()
    $class.N = 4
    Console.WriteLine($class.N)
}
Run()`, "4")
    @InlineData(`
class $event { shared { var N int32 } }
$event.N = 5
Console.WriteLine($event.N)`, "5")
    @InlineData(`
async func One() int32 { return 1 }
async func Run() {
    scope {
        async let $class = One()
        Console.WriteLine(await $class)
    }
}
Run().Wait()`, "1")
    @InlineData(`
partial class $Part { func A() int32 { return 1 } }
partial class Part { func B() int32 { return 2 } }
Console.WriteLine(Part().A() + Part().B())`, "3")
    @InlineData(`
class Outer {
    partial class $Part { func A() int32 { return 1 } }
    partial class Part { func B() int32 { return 2 } }
}
Console.WriteLine(Outer.Part().A() + Outer.Part().B())`, "3")
    @InlineData(`
class Box {
    shared { let Source object = "abc" }
    var text string = ""
    var length int32 = switch Box.Source { case string{} $text: text.Length default: 0 }
}
Console.WriteLine(Box().length)`, "3")
    @InlineData(`
class Box {
    shared { let Source object = "abc" }
    var text string = ""
    var copy object = switch Box.Source { case var $text: text }
}
Console.WriteLine(Box().copy)`, "abc")
    @InlineData(`
class Box {
    var text int32 = 1
    var sum () -> int32 = () -> {
        let ($text, other) = (4, 5)
        return text + other
    }
}
Console.WriteLine(Box().sum())`, "9")
    @InlineData(`
class Box {
    var text int32 = 1
    var sum () -> int32 = () -> {
        var total = 0
        for ($text, other) in [](int32, int32){(4, 1), (5, 2)} { total += text }
        return total
    }
}
Console.WriteLine(Box().sum())`, "9")
    @InlineData(`
partial interface $Part { func A() int32; }
partial interface Part { func B() int32; }
class Both : Part {
    func A() int32 { return 1 }
    func B() int32 { return 2 }
}
let part Part = Both()
Console.WriteLine(part.A() + part.B())`, "3")
    @InlineData(`
open class Base { func A() int32 { return 3 } }
interface I { }
partial class D : $Base { }
partial class D : Base, I { }
Console.WriteLine(D().A())`, "3")
    @InlineData(`
interface I { func A() int32; }
partial class D : $I { func A() int32 { return 3 } }
partial class D : I { }
Console.WriteLine(D().A())`, "3")
    @InlineData(`
partial class A[$T] { func One() int32 { return 1 } }
partial class A[T] { func Two() int32 { return 2 } }
Console.WriteLine(A[int32]().One() + A[int32]().Two())`, "3")
    @InlineData(`
partial interface P[$T] { func One() int32; }
partial interface P[T] { func Two() int32; }
class Both : P[string] {
    func One() int32 { return 1 }
    func Two() int32 { return 2 }
}
let both P[string] = Both()
Console.WriteLine(both.One() + both.Two())`, "3")
    func EscapedDeclarationsAndReceivers_AreFoundByName(body string, expected string) {
        let (output, _) = CompileLoadRun("package P\nimport System\n" + body, "Adr0170-Names")
        Assert.Equal(expected, output.Trim())
    }

    @Theory
    @InlineData("struct S { var $$class int32 }")
    @InlineData("struct S($$class int32) { }")
    func ExplicitLayout_ReportsAMissingOffsetAtTheEscapedField(declaration string) {
        let source = "import System.Runtime.InteropServices\n@StructLayout(LayoutKind.Explicit)\n" + declaration
        let diagnostic = Assert.Single(
            Compilation(SyntaxTree.Parse(SourceText.From(source))).Emit(MemoryStream()).Diagnostics
        )
        Assert.Equal("$$class", source.Substring(diagnostic.Location.Span.Start, diagnostic.Location.Span.Length))
    }

    shared {
        private func CompileLoadRun(source string, contextName string)(Output string, TypeNames[]string) {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            Assert.Empty(tree.Diagnostics)
            using let peStream = MemoryStream()
            let compilation = Compilation(tree)
            let result = compilation.Emit(peStream)
            Assert.True(
                result.Success,
                "compilation should succeed: " +
                    string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.Message))
            )
            peStream.Position = 0
            let loadContext = AssemblyLoadContext(contextName, isCollectible: true)
            try {
                let asm = loadContext.LoadFromStream(peStream)
                let typeNames = asm.GetTypes().Select((t Type) -> t.Name).ToArray()
                let programType Type? = asm.GetTypes().FirstOrDefault((t Type) -> t.Name == "<Program>")
                Assert.NotNull(programType)
                let entry MethodInfo? = programType!!.GetMethod(
                    "<Main>$$",
                    BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
                )
                Assert.NotNull(entry)
                let stdout = Console.Out
                let captured = StringWriter()
                Console.SetOut(captured)
                try {
                    entry!!.Invoke(
                        nil,
                        if entry!!.GetParameters().Length == 0 {
                            default([]?object?)
                        } else {
                            []object? {Array.Empty[string]()}
                        }
                    )
                } finally {
                    Console.SetOut(stdout)
                }
                return (captured.ToString(), typeNames)
            } finally {
                loadContext.Unload()
            }
        }
    }
}
