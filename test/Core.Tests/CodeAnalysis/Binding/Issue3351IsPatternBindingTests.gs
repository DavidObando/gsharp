// <copyright file="Issue3351IsPatternBindingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Binder and bound-tree coverage for issue #3351.
class Issue3351IsPatternBindingTests {
    @Theory
    @InlineData("Missing.TextInput{}")
    @InlineData("Missing.TextInput()")
    func InvalidQualifiedConstruction_DoesNotResolveByFinalName(construction string) {
        let source = `package Repro
class TextInput { }
let item = ` + construction
        let diagnostic = Assert.Single(Bind(source))
        Assert.Equal("GS0157", diagnostic.Id)
        Assert.Equal("Missing", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.Equal(source.IndexOf("Missing", StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal(7, diagnostic.Location.Span.Length)
    }

    @Theory
    @InlineData("let matched = value is Role.TextInput text", "Role")
    @InlineData("let matched = value is Role.TextInput {}", "Role")
    @InlineData("let matched = value is Missing.TextInput text", "Missing")
    @InlineData("let item Missing.TextInput = TextInput{}", "Missing")
    func InvalidQualifiedType_DoesNotResolveByFinalName(statement string, qualifier string) {
        let source = `package Repro
enum Role { TextInput, Other }
class TextInput { }
let value object = TextInput{}
` + statement
        let diagnostic = Assert.Single(Bind(source))
        Assert.Equal("GS0113", diagnostic.Id)
        Assert.Equal(qualifier, diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.Equal(source.LastIndexOf(qualifier, StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal(qualifier.Length, diagnostic.Location.Span.Length)
    }

    @Fact
    func IsExpression_BindsThroughPatternBinderWithBooleanResult() {
        const Source = "let value object = \"hello\"\nlet matched = value is string { Length: > 0 } and not nil"
        let program = BindProgram(Source)
        Assert.Empty(program.Diagnostics)
        let declaration = program.Statement.Statements.OfType[BoundVariableDeclaration]().Last()
        let expression = Assert.IsType[BoundIsExpression](declaration.Initializer)
        let andPattern = Assert.IsType[BoundBinaryPattern](expression.Pattern)
        let typePattern = Assert.IsType[BoundTypePattern](andPattern.Left)
        Assert.Same(TypeSymbol.Bool, expression.Type)
        Assert.False(typePattern.HasBinding)
        Assert.NotNull(typePattern.PropertyPattern)
        Assert.Same(typePattern.Variable, andPattern.RightInputVariable)
        Assert.IsType[BoundNotPattern](andPattern.Right)
    }

    @Fact
    func TypePropertyPattern_NarrowsIsExpressionReceiverInThenBody() {
        let diagnostics = Bind(`func Length(value object) int32 {
    if value is string { Length: > 0 } {
        return value.Length
    }
    return 0
}`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func AndPattern_BindsRightPropertyAgainstNarrowedTypeInSwitch() {
        let diagnostics = Bind(`open class Animal { }
class Dog : Animal {
    prop Name string { get; init; }
    func Bark() string { return Name }
}
func Speak(value Animal) string {
    return switch value {
        case Dog and { Name: "Rex" }: value.Bark()
        default: "other"
    }
}`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func IsExpressionSwitchSpellingBinding_ReportsGS0525AtBindingName() {
        // ADR-0166: the designation spelling (`value is string text`) and the
        // slice capture (`[..rest]`) now bind pattern variables; only the switch
        // spelling `name is Type` keeps GS0525 in boolean position.
        const Source = `let value object = "hello"
if value is text is string { /* Only the pattern binding is under test. */ }
let values = []int32{1, 2}
if values is [..rest] { /* Only the pattern binding is under test. */ }`
        let diagnostics = Bind(Source).Where((diagnostic Diagnostic) -> diagnostic.Id == "GS0525").ToArray()
        let diagnostic = Assert.Single(diagnostics)
        Assert.Equal("text", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        Assert.Contains("'is Type text'", diagnostic.Message, StringComparison.Ordinal)
    }

    @Fact
    func IfLet_RemainsBindingAlternative() {
        let diagnostics = Bind(`let maybe string? = "hello"
if let text = maybe {
    let length = text.Length
}`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func GeneralPatternIsExpression_IsRejectedInsideExpressionTreeWithoutCrashingLowering() {
        let diagnostics = Bind(`import System
import System.Linq.Expressions
let expression Expression[Func[int32, bool]] = (value int32) -> value is 1 or 2`)
        Assert.Contains(
            diagnostics,
            (diagnostic Diagnostic) -> diagnostic.Id == "GS0473" &&
                diagnostic.Message.Contains("general pattern 'is' expression", StringComparison.Ordinal)
        )
    }

    @Fact
    func BareTypeAndEnumConstPatterns_CoexistWithoutSwitchRegression() {
        let diagnostics = Bind(`enum Color { Red, Green }
const limit = 5
let color = Color.Red
let value object = "hello"
let enumLabel = switch color {
    case Color.Red: "red"
    case Color.Green: "green"
    default: "other"
}
let constLabel = switch 5 {
    case limit: "limit"
    default: "other"
}
let typeLabel = switch value {
    case string: "string"
    default: "other"
}`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func LocalConstSwitchPattern_RemainsValuePattern() {
        let diagnostics = Bind(`func Match(value int32) string {
    const limit = 5
    return switch value {
        case limit: "limit"
        default: "other"
    }
}`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func BareTypePatternsParticipateInSealedExhaustiveness() {
        let diagnostics = Bind(`sealed interface Shape { }
class Circle : Shape { }
class Square : Shape { }
func Name(shape Shape) string {
    return switch shape {
        case Circle: "circle"
        case Square: "square"
    }
}`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func ValueTypeAndNotNil_IsAcceptedOnlyInBooleanPatternPosition() {
        Assert.Empty(Bind(`func Match(value object) bool {
    return value is int32 and not nil
}`))
        let switchDiagnostic = Assert.Single(Bind(`func Match(value int32) string {
    return switch value {
        case not nil: "present"
        default: "other"
    }
}`))
        Assert.Equal("GS0171", switchDiagnostic.Id)
        Assert.Equal(
            "Switch case value of type 'nil' is incompatible with switch expression of type 'int32'.",
            switchDiagnostic.Message
        )
        Assert.Equal("nil", switchDiagnostic.Location.Text!!.ToString(switchDiagnostic.Location.Span))
    }

    @Theory
    @InlineData("let value object = 1\nlet matched = value is somethingMisspelled", "somethingMisspelled")
    @InlineData(`enum Color { Red, Green }
let color = Color.Red
let matched = color is Red`, "Red")
    func UnresolvedTypeOrValueNameInIs_ReportsValueDiagnostic(source string, unresolvedName string) {
        let diagnostic = Assert.Single(Bind(source))
        Assert.Equal("GS0125", diagnostic.Id)
        Assert.Equal("Variable '$unresolvedName' doesn't exist.", diagnostic.Message)
        Assert.Equal(unresolvedName, diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func QualifiedEnumConstantAndValidTypeFirstName_StillBind() {
        let diagnostics = Bind(`enum Color { Red, Green }
const string = 5
let color = Color.Red
let value object = "hello"
let enumMatch = color is Color.Red
let typeMatch = value is string`)
        Assert.Empty(diagnostics)
    }

    @Fact
    func PackageQualifiedSourceConstruction_TrailingMemberAndIndexAccess_BindsWithoutGS0157() {
        const source = `package QualifiedCalls5267.Sub
import System

data struct Stamp(Value int32) {
    func Twice() int32 -> Value * 2
}
class Box[T](Value T) {
    prop this[index int32] T {
        get -> Value
    }
}

func Main() {
    let a = QualifiedCalls5267.Sub.Stamp(8).Value
    let b = QualifiedCalls5267.Sub.Stamp{Value: 9}.Value
    let c = QualifiedCalls5267.Sub.Stamp(8).Twice()
    let d = QualifiedCalls5267.Sub.Box[int32](10).Value
    let e = QualifiedCalls5267.Sub.Box[int32]{Value: 11}.Value
    let f = QualifiedCalls5267.Sub.Box[int32](12)[0]
    let g = QualifiedCalls5267.Sub.Box[string]("ok")[0].Length
    let h = QualifiedCalls5267.Sub.Box[(int32) -> int32]((x int32) -> x + 5)[0](3)
    Console.Write(a + b + c + d + e + f + g + h)
}`
        Assert.Empty(Bind(source))
    }

    @Fact
    func DeclaredTypeAlias_TargetingSameCompilationSourceTypes_BindsAndPreservesPackageQualification() {
        const validSource = `package Demo
open class Item {
    var Value int32 = 3
}
struct Payload {
    var Count int32
}
interface IReader {
    func Read() int32;
}
enum Mode { Fast, Safe }
delegate Step(x int32) int32;

type Renamed = Item
type ForwardClass = LaterItem
type PayloadAlias = Payload
type ReaderAlias = IReader
type ModeAlias = Mode
type StepAlias = Step

class LaterItem : Item {}

func Use(r Renamed, f Demo.ForwardClass, p PayloadAlias, rdr ReaderAlias, m ModeAlias, s StepAlias) int32 {
    let local Renamed = Item{}
    let viaAlias Demo.Renamed = Renamed{}
    return r.Value + f.Value + local.Value + viaAlias.Value + p.Count + rdr.Read() + s(1)
}
let item Renamed = Item{}`
        Assert.Empty(Bind(validSource))

        let badPackageDiagnostic = Assert.Single(Bind(`package Demo
class Item {}
type Renamed = Item
let item Other.Renamed = Item{}`))
        Assert.Equal("GS0113", badPackageDiagnostic.Id)
        Assert.Equal("Type 'Other.Renamed' doesn't exist.", badPackageDiagnostic.Message)
        Assert.Equal("Other", badPackageDiagnostic.Location.Text!!.ToString(badPackageDiagnostic.Location.Span))

        const attributeAliasSource = `package Demo
import System
type Mark = ObsoleteAttribute

@Mark
interface I {}

@Mark
enum E {
    @Mark
    A
}

class Outer {
    @Mark
    interface NestedInterface {}

    @Mark
    enum NestedEnum {
        @Mark
        B
    }
}`
        Assert.Empty(Bind(attributeAliasSource))

        let obsoleteTargetDiagnostics = Bind(`package Demo
import System

class EarlyHolder {
    var NullableField OldClass?
    var ArrayField []OldClass
    var ConstructedField OldBox[int32]
}

@Obsolete("old-interface", true)
interface IOld {}

@Obsolete("old-class", true)
class OldClass {}

@Obsolete("old-box", true)
class OldBox[T] {}

type AliasI = IOld
type AliasC = OldClass`).Where((d Diagnostic) -> d.Id == "GS0204").ToArray()
        Assert.Equal(5, obsoleteTargetDiagnostics.Length)

        let invalidNestedAliasQualification = Assert.Single(Bind(`package Demo
import InnerAlias = Demo.Outer.Inner

class Outer {
    public class Inner {}
}

type Renamed = InnerAlias

let invalid Outer.Renamed = Outer.Inner{}`))
        Assert.Equal("GS0113", invalidNestedAliasQualification.Id)

        let crossPackageTree1 = SyntaxTree.Parse(SourceText.From(`package App1
import Lib1
type Parent = Base1
class Derived1 : Parent {
    override func First() int32 -> 10
}`, "app1.gs"))
        let crossPackageTree2 = SyntaxTree.Parse(SourceText.From(`package App2
import Lib2
type Parent = Base2
class Derived2 : Parent {
    override func Second() int32 -> 20
}`, "app2.gs"))
        let crossPackageLib1 = SyntaxTree.Parse(SourceText.From(`package Lib1
public open class Base1 {
    public open func First() int32 -> 1
}`, "lib1.gs"))
        let crossPackageLib2 = SyntaxTree.Parse(SourceText.From(`package Lib2
public open class Base2 {
    public open func Second() int32 -> 2
}`, "lib2.gs"))
        let crossPackageScope = Binder.BindGlobalScope(
            previous: nil,
            ImmutableArray.Create(crossPackageTree1, crossPackageTree2, crossPackageLib1, crossPackageLib2)
        )
        Assert.Empty(crossPackageScope.Diagnostics)

        const derivedFirstNestedBaseAliasSource = `package Demo
import NestedInClass = Demo.ClassContainer.NestedBase
import NestedInStruct = Demo.StructContainer.NestedStructBase

type BaseFromClass = NestedInClass
type BaseFromStruct = NestedInStruct

class DerivedFromClass : BaseFromClass {
    override func Value() int32 -> 10
}

class DerivedFromStruct : BaseFromStruct {
    override func Value() int32 -> 20
}

class ClassContainer {
    public open class NestedBase {
        public open func Value() int32 -> 1
    }
}

struct StructContainer {
    public open class NestedStructBase {
        public open func Value() int32 -> 2
    }
}`
        Assert.Empty(Bind(derivedFirstNestedBaseAliasSource))
    }

    shared {
        private func Bind(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            if tree.Diagnostics.Any() {
                return tree.Diagnostics
            }
            let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            if globalScope.Diagnostics.Any() {
                return globalScope.Diagnostics
            }
            return Binder.BindProgram(globalScope).Diagnostics
        }

        private func BindProgram(source string) BoundProgram {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            Assert.Empty(tree.Diagnostics)
            let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            Assert.Empty(globalScope.Diagnostics)
            return Binder.BindProgram(globalScope)
        }
    }
}
