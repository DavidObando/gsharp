// <copyright file="Adr0169SemanticModelTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

/// Covers the ADR-0169 (cref:SemanticModel) (syntax→symbol,
/// syntax→bound-node, syntax→type queries), (cref:Symbol.DeclaringSyntaxNodes),
/// and (cref:GSharpSyntaxWalker).
open class Adr0169SemanticModelTests {
    @Theory
    @InlineData("ByValue(a, b)", "a")
    @InlineData("ByValue(x: a, y: b)", "a")
    @InlineData("ByValue(y: b, x: a)", "a")
    @InlineData("ByValue(y: b, x: a)", "b")
    @InlineData("ByValue(y: F(), x: Top)", "Top")
    @InlineData("ByIn(y: F(), x: Top)", "Top")
    @InlineData("ByIn(y: b, x: a)", "a")
    func NamedArgumentOrderDoesNotChangeReferencedSymbol(call string, name string) {
        let source = `package Query
const Top int32 = 3
func F() int32 -> 4
func ByValue(x int32, y int32) {}
func ByIn(in x int32, y int32) {}
func Run(a int32, b int32) {
    CALL
}
`.Replace("CALL", call)
        let (_, model, tree) = CreateQualifierModel(source)
        let read = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.Text == name)
        let symbol = if name == "Top" {
            model.GetDeclaredSymbol(tree.Root.DescendantNodes().OfType[VariableDeclarationSyntax]().Single())
        } else {
            let parameter = tree
                .Root
                .DescendantNodes()
                .OfType[ParameterSyntax]()
                .Single((p ParameterSyntax) -> p.Identifier?.Text == name)
            model.GetDeclaredSymbol(parameter)
        }
        Assert.NotNull(symbol)
        Assert.Same(symbol, model.GetSymbolInfo(read).Symbol)
        Assert.Same(symbol, model.GetSymbolInfo(read.IdentifierToken).Symbol)
    }

    // #7312: the value of `o["k"] = ...` converts through `JsonNode`'s `op_Implicit`, which the
    // user did not write. The identifier under it still answers, as the reference search needs.
    @Theory
    @InlineData("Auto")
    @InlineData("Stored")
    @InlineData("Static")
    @InlineData("ToUnixTimeSeconds")
    @InlineData("Qualified")
    func IdentifierUnderAnImplicitOperatorCallKeepsItsSymbol(name string) {
        let source = `package Query
import System
import System.Text.Json.Nodes

class C {
    shared {
        prop Static string { get; set; }
    }

    prop Auto string { get; set; }
    var Stored string
    prop When DateTimeOffset { get; set; }
    prop Qualified string { get; set; }

    func Run() {
        let o = JsonObject()
        o["a"] = Auto
        o["b"] = Stored
        o["c"] = Static
        o["d"] = When.ToUnixTimeSeconds()
        o["e"] = this.Qualified
    }
}
`
        let (_, model, tree) = CreateQualifierModel(source)
        let token = tree
            .Root
            .DescendantTokens()
            .Last((t SyntaxToken) -> t.Kind == SyntaxKind.IdentifierToken && t.Text == name)

        let symbol = model.GetSymbolInfo(token).Symbol
        Assert.NotNull(symbol)
        Assert.Equal(name, symbol!!.Name)
    }

    @Theory
    @InlineData("N(y: F(), x: arr[a])", "arr", true)
    @InlineData("Rf(y: F(), x: ref arr[a])", "arr", true)
    @InlineData("Rf(x: ref arr[a], y: F())", "arr", true)
    @InlineData("ByIn(y: F(), x: in c.F)", "c", false)
    @InlineData("Rf(y: F(), x: ref c.F)", "c", false)
    @InlineData("Rf(x: ref c.F, y: F())", "c", false)
    func ReorderedArgumentsKeepTheirSourceReceiver(call string, name string, isIndex bool) {
        let source = `package Query
class C { var F int32 }
func F() int32 -> 4
func N(x int32, y int32) {}
func ByIn(in x int32, y int32) {}
func Rf(ref x int32, y int32) {}
func Run(arr []int32, a int32, c C) {
    CALL
}
`.Replace("CALL", call)
        let (_, model, tree) = CreateQualifierModel(source)
        let parameter = tree
            .Root
            .DescendantNodes()
            .OfType[ParameterSyntax]()
            .Single((p ParameterSyntax) -> p.Identifier?.Text == name)
        let symbol = model.GetDeclaredSymbol(parameter)
        Assert.NotNull(symbol)
        let read = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.Text == name)
        Assert.Same(symbol, model.GetSymbolInfo(read.IdentifierToken).Symbol)
        if isIndex {
            let access = tree.Root.DescendantNodes().OfType[IndexExpressionSyntax]().Single()
            Assert.Null(model.GetSymbolInfo(access).Symbol)
        }
    }

    @Fact
    func DeferCompletion_PublishesSelectedCallUnderFinallyInInferredCaller() {
        const source = `package Query
suspend func Cleanup() {}
func Run() {
    defer Cleanup()
    defer Gsharp.Concurrency.Blocking.Wait(System.Threading.Tasks.ValueTask())
}
`
        let (compilation, _, tree) = CreateQualifierModel(source)
        let run = compilation.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "Run")
        Assert.Equal("Inferred", run.SuspendingKind.ToString())
        let body = compilation.BoundProgram.Functions[run]
        let selected = body
            .DescendantsAndSelf()
            .OfType[BoundCallExpression]()
            .Single((call BoundCallExpression) -> call.Function.Name == "Cleanup")
        let syntax = tree.Root.DescendantNodes().OfType[DeferStatementSyntax]().First().Expression
        Assert.Same(syntax, selected.Syntax)
        let completed = Assert.Single(body.DescendantsAndSelf().OfType[BoundAwaitExpression]())
        Assert.Same(selected, completed.Expression)
        Assert.Same(selected, completed.LogicalCompletionOperand)
        Assert.Same(syntax, completed.Syntax)
        Assert.Contains(
            body.DescendantsAndSelf().OfType[BoundTryStatement](),
            (t BoundTryStatement) -> t.FinallyBlock?.DescendantsAndSelf().Contains(completed) == true
        )
        let authored = Assert.Single(
            body
                .DescendantsAndSelf()
                .OfType[BoundImportedCallExpression]()
                .Where(
                    (c BoundImportedCallExpression) -> c.Function.Method.DeclaringType?.FullName ==
                    "Gsharp.Concurrency.Blocking" && c.Function.Method.Name == "Wait"
                )
        )
        Assert.Null(authored.LogicalCompletionOperand)
        Assert.IsType[BoundVariableExpression](authored.Arguments[0])
    }

    /// A constant at an `in` parameter is copied to a temporary of the binder. The
    /// queries answer with the constant that the source names, not with the copy.
    /// @param argument The argument of the call.
    /// @param name The constant that the argument names.
    @Theory
    @InlineData("in c ? a : Top", "Top")
    @InlineData("in c ? Local : a", "Local")
    @InlineData("in c ? a : Limits.Max", "Max")
    @InlineData("in c ? a : (d ? Top : a)", "Top")
    @InlineData("in Top", "Top")
    @InlineData("in Limits.Max", "Max")
    @InlineData("Top", "Top")
    @InlineData("Local", "Local")
    func InArgument_CopiedConstant_AnswersTheConstant(argument string, name string) {
        let (model, tree) = CreateModel(`package Query
class Limits {
    shared {
        const Max = 5
    }
}
const Top = 1
func Show(in x int32) {}
func Run(c bool, d bool, a int32) {
    const Local = 2
    Show(ARGUMENT)
}
`.Replace("ARGUMENT", argument))
        let read = NodesOfType[NameExpressionSyntax](tree).Single(
            (node NameExpressionSyntax) -> node.IdentifierToken.Text == name
        )
        let symbol = model.GetSymbolInfo(read).Symbol
        Assert.Equal(name, symbol?.Name)
        Assert.Same(symbol, model.GetSymbolInfo(read.IdentifierToken).Symbol)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(read).Type)
    }

    /// Every value that an `in` parameter gets through a temporary answers itself:
    /// a call its function, a narrowed local its variable, a lambda its literal.
    @Fact
    func InArgument_CopiedValue_AnswersTheValue() {
        let (model, tree) = CreateModel(`package Query
func Number() int32 -> 3
func Show(in x int32) {}
func Apply(in f (int32) -> int32) {}
func Run(n int32?) {
    Show(Number())
    if n != nil {
        Show(n)
    }
    Apply((v int32) -> v + 1)
}
`)
        let call = NodesOfType[CallExpressionSyntax](tree).Single(
            (node CallExpressionSyntax) -> node.Identifier.Text == "Number"
        )
        Assert.Equal("Number", model.GetSymbolInfo(call).Symbol?.Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(call).Type)
        let local = NodesOfType[NameExpressionSyntax](tree).Last(
            (node NameExpressionSyntax) -> node.IdentifierToken.Text == "n"
        )
        Assert.Equal("n", model.GetSymbolInfo(local).Symbol?.Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(local).Type)
        let lambda = NodesOfType[LambdaExpressionSyntax](tree).Single()
        Assert.IsType[BoundFunctionLiteralExpression](model.GetBoundNode(lambda))
    }

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    func ImplicitConversion_PropertyAndCompletionCopies_RetainExactReceiver(mode int32) {
        let receiver = switch mode {
            case 0: "Text"
            case 1: "(this.Text)"
            default: "Make()"
        }
        let source = `package Query
suspend func Make() string -> "text"
func (value object) Tag() int32 -> 0
class Holder {
    prop Text string { get; set; }
    CALLERfunc Run() {
        scope {
            let first = RECEIVER.Tag()
            let authored = cast[object](RECEIVER).Tag()
        }
    }
}
`.Replace("RECEIVER", receiver).Replace("CALLER", if mode == 2 { "async " } else { "" })
        let (compilation, model, tree) = CreateQualifierModel(source)
        let owner = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Holder")
        let syntax = QualifierInitializer(tree, "first")
        let call = Assert.IsType[BoundCallExpression](model.GetBoundNode(syntax))
        let conversion = Assert.IsType[BoundConversionExpression](call.Arguments[0])
        let value = conversion.Expression
        Assert.Same(syntax.RightPart, call.Syntax)
        Assert.Same(TypeSymbol.String, value.Type)
        if mode == 2 {
            let completion = Assert.IsType[BoundAwaitExpression](value)
            let selected = Assert.IsType[BoundCallExpression](completion.Expression)
            Assert.Same(selected, completion.LogicalCompletionOperand)
            Assert.Same(syntax.LeftPart, selected.Syntax)
            Assert.Equal("Make", selected.Function.Name)
            let context = compilation
                .BoundProgram
                .Functions[owner.Methods.Single((f FunctionSymbol) -> f.Name == "Run")]
                .DescendantsAndSelf()
                .OfType[BoundVariableDeclaration]()
                .Single((d BoundVariableDeclaration) -> d.Variable.Name == "ctx")
                .Variable
            Assert.Same(context, Assert.IsType[BoundVariableExpression](Assert.Single(selected.Arguments)).Variable)
        } else {
            let field = Assert.IsType[BoundFieldAccessExpression](value)
            let property = owner.Properties.Single((p PropertySymbol) -> p.Name == "Text")
            Assert.Same(property.BackingField, field.Field)
            Assert.Same(property, TypeMemberModel.PropertyForBackingField(field.StructType, field.Field))
        }
        Assert.Same(value, conversion.ImplicitConversionOperand)
        let authoredSyntax = QualifierInitializer(tree, "authored")
        let authored = Assert.IsType[BoundConversionExpression](
            Assert.IsType[BoundCallExpression](model.GetBoundNode(authoredSyntax)).Arguments[0]
        )
        Assert.Null(authored.ImplicitConversionOperand)
        Assert.Same(TypeSymbol.Object, model.GetTypeInfo(authoredSyntax.LeftPart).Type)
        Assert.Same(call.Function, model.GetSymbolInfo(syntax).Symbol)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(syntax).Type)
    }

    @Fact
    func ImplicitConversion_EquivalentOperandProof_RejectsForeignStorageAndChangedCompletion() {
        const source = `package Query
class Box { prop Text string { get; set; } prop Other string { get; set; } }
class Foreign { prop Text string { get; set; } }
func (value object) Tag() int32 -> 0
func Read(box Box) { let propertyRead = box.Text.Tag() }
suspend func Make() string -> "text"
suspend func Other() string -> "other"
async func Run() { scope { let completed = Make().Tag() let other = Other().Tag() } }
`
        let (compilation, model, tree) = CreateQualifierModel(source)
        let conversion = Assert.IsType[BoundConversionExpression](
            Assert
                .IsType[BoundCallExpression](model.GetBoundNode(QualifierInitializer(tree, "propertyRead")))
                .Arguments[0]
        )
        let property = Assert.IsType[BoundPropertyAccessExpression](conversion.Expression)
        let box = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let foreign = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Foreign")
        let storage = BoundFieldAccessExpression(
            property.Syntax,
            property.Receiver,
            property.StructType,
            property.Property.BackingField!!
        )
        let copied = Assert.IsType[BoundConversionExpression](
            CompletionOperandReplacementRewriter(property, storage).Apply(conversion)
        )
        Assert.Same(storage, copied.ImplicitConversionOperand)
        let replacements = []BoundExpression{
            BoundFieldAccessExpression(
                property.Syntax,
                property.Receiver,
                box,
                box.Properties.Single((p PropertySymbol) -> p.Name == "Other").BackingField!!
            ),
            BoundFieldAccessExpression(
                property.Syntax,
                property.Receiver,
                foreign,
                foreign.Properties.Single((p PropertySymbol) -> p.Name == "Text").BackingField!!
            )
        }
        for replacement in replacements {
            let changed = Assert.IsType[BoundConversionExpression](
                CompletionOperandReplacementRewriter(property, replacement).Apply(conversion)
            )
            Assert.Null(changed.ImplicitConversionOperand)
        }
        let completed = Assert.IsType[BoundConversionExpression](
            Assert.IsType[BoundCallExpression](model.GetBoundNode(QualifierInitializer(tree, "completed"))).Arguments[0]
        )
        let awaited = Assert.IsType[BoundAwaitExpression](completed.Expression)
        let selected = Assert.IsType[BoundCallExpression](awaited.Expression)
        let other = Assert.IsType[BoundCallExpression](
            Assert
                .IsType[BoundAwaitExpression](
                    Assert
                        .IsType[BoundConversionExpression](
                            Assert
                                .IsType[BoundCallExpression](model.GetBoundNode(QualifierInitializer(tree, "other")))
                                .Arguments[0]
                        )
                        .Expression
                )
                .Expression
        )
        let different = BoundCallExpression(selected.Syntax, other.Function, selected.Arguments, selected.ReturnType)
        let changed = Assert.IsType[BoundConversionExpression](
            CompletionOperandReplacementRewriter(selected, different).Apply(completed)
        )
        Assert.Null(Assert.IsType[BoundAwaitExpression](changed.Expression).LogicalCompletionOperand)
        Assert.Null(changed.ImplicitConversionOperand)
    }

    @Fact
    func ImplicitConversion_LoweredExtensionReceiver_KeepsOriginalOperandAndPublicQueries() {
        const source = `package Query
func Make(value int32) string -> "text"
func (value object) Tag() int32 -> 0
class Holder {
    prop Value int32 { get; set; }
    func Run() {
        let first = Make(this.Value).Tag()
        let authored = cast[object](Make(this.Value)).Tag()
    }
}
`
        let (compilation, model, tree) = CreateQualifierModel(source)
        let owner = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Holder")
        let backing = owner.Properties.Single((p PropertySymbol) -> p.Name == "Value").BackingField
        for name in[]string{"first", "authored"} {
            let syntax = QualifierInitializer(tree, name)
            let extension = Assert.IsType[BoundCallExpression](model.GetBoundNode(syntax))
            let conversion = Assert.IsType[BoundConversionExpression](extension.Arguments[0])
            let selected = Assert.IsType[BoundCallExpression](conversion.Expression)
            Assert.Same(syntax.RightPart, extension.Syntax)
            Assert.NotSame(extension.Syntax, selected.Syntax)
            Assert.Same(backing, Assert.IsType[BoundFieldAccessExpression](selected.Arguments[0]).Field)
            Assert.Equal("Make", selected.Function.Name)
            Assert.Same(TypeSymbol.Object, conversion.Type)
            Assert.Same(TypeSymbol.String, selected.Type)
            Assert.Same(selected.Function, model.GetSymbolInfo(selected.Syntax!!).Symbol)
            Assert.Same(TypeSymbol.String, model.GetTypeInfo(selected.Syntax!!).Type)
            Assert.Same(extension.Function, model.GetSymbolInfo(syntax).Symbol)
            Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(syntax).Type)
            if name == "authored" {
                Assert.Null(conversion.ImplicitConversionOperand)
                Assert.Same(syntax.LeftPart, conversion.Syntax)
                Assert.Same(TypeSymbol.Object, model.GetTypeInfo(syntax.LeftPart).Type)
            } else {
                Assert.Same(syntax.LeftPart, selected.Syntax)
                Assert.Same(selected, conversion.ImplicitConversionOperand)
            }
        }
    }

    @Fact
    func ImplicitConversion_CopyRejectsDifferentForeignAndNilCallOperands() {
        const source = `package Query
func Make(value int32) string -> "text"
func Other(value int32) string -> "other"
func (value object) Tag() int32 -> 0
let first = Make(1).Tag()
let foreign = Make(2).Tag()
let different = Other(3).Tag()
let authored = cast[object](Make(4)).Tag()
`
        let (_, model, tree) = CreateQualifierModel(source)
        let original = Assert.IsType[BoundConversionExpression](
            Assert.IsType[BoundCallExpression](model.GetBoundNode(QualifierInitializer(tree, "first"))).Arguments[0]
        )
        let operand = Assert.IsType[BoundCallExpression](original.Expression)
        Assert.Same(operand, original.ImplicitConversionOperand)
        let positive = Assert.IsType[BoundConversionExpression](QualifierChildRewriter().Apply(original))
        Assert.NotSame(original, positive)
        Assert.NotSame(operand, positive.Expression)
        Assert.Same(operand.Syntax, positive.Expression.Syntax)
        Assert.Same(positive.Expression, positive.ImplicitConversionOperand)
        let foreignSyntax = QualifierInitializer(tree, "foreign").LeftPart
        let other = Assert.IsType[BoundCallExpression](
            Assert
                .IsType[BoundConversionExpression](
                    Assert
                        .IsType[BoundCallExpression](model.GetBoundNode(QualifierInitializer(tree, "different")))
                        .Arguments[0]
                )
                .Expression
        )
        let replacements = []BoundExpression{
            BoundCallExpression(operand.Syntax, other.Function, operand.Arguments, operand.ReturnType),
            BoundCallExpression(foreignSyntax, operand.Function, operand.Arguments, operand.ReturnType),
            BoundCallExpression(nil, operand.Function, operand.Arguments, operand.ReturnType)
        }
        for replacement in replacements {
            Assert.Same(operand.Type, replacement.Type)
            let changed = Assert.IsType[BoundConversionExpression](
                CompletionOperandReplacementRewriter(operand, replacement).Apply(original)
            )
            Assert.Same(replacement, changed.Expression)
            Assert.Null(changed.ImplicitConversionOperand)
        }
        let authored = Assert.IsType[BoundConversionExpression](
            Assert.IsType[BoundCallExpression](model.GetBoundNode(QualifierInitializer(tree, "authored"))).Arguments[0]
        )
        let copiedAuthored = Assert.IsType[BoundConversionExpression](QualifierChildRewriter().Apply(authored))
        Assert.NotSame(authored, copiedAuthored)
        Assert.Null(authored.ImplicitConversionOperand)
        Assert.Null(copiedAuthored.ImplicitConversionOperand)
        Assert.Same(authored.Syntax, copiedAuthored.Syntax)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedStaticContextInjection_KeepsCanonicalReadAndAuthoredContext(asyncCaller bool) {
        let root = Path.Combine(
            Directory.GetCurrentDirectory(),
            "issue5035-static-context-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(root)
        try {
            let runtime = typeof(Gsharp.Concurrency.SuspendingAttribute).Assembly.Location
            let assemblyPath = Path.Combine(root, "StaticContextContracts.dll")
            let references = []string{
                typeof(object).Assembly.Location,
                Path.Combine(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "System.Runtime.dll"),
                runtime
            }
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Select((path string) -> Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(path))
            let fixture = Microsoft
                .CodeAnalysis
                .CSharp
                .CSharpCompilation
                .Create(
                    "StaticContextContracts",
                    []Microsoft.CodeAnalysis.SyntaxTree{Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree.ParseText(`using System.Threading.Tasks;
using Gsharp.Concurrency;
namespace StaticContextContracts {
    public static class Api<T> {
        [Suspending] public static ValueTask<string> Read<U>(int value, Context ctx5035 = default) => new("selected");
        [Suspending] public static ValueTask<string> Written(int value, Context authored) => new("written");
        [Suspending] public static ValueTask<string> Other(int value, Context authored) => new("other");
    }
}`)},
                    references,
                    Microsoft
                        .CodeAnalysis
                        .CSharp
                        .CSharpCompilationOptions(Microsoft.CodeAnalysis.OutputKind.DynamicallyLinkedLibrary)
                )
            {
                using let stream = File.Create(assemblyPath)
                let emitted = fixture.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }
            // Roslyn cannot spell the CLR-only hidden parameter name. Match the
            // existing cross-assembly fixture technique and verify its metadata.
            let bytes = File.ReadAllBytes(assemblyPath)
            let from = System.Text.Encoding.UTF8.GetBytes("ctx5035\u0000")
            let to = System.Text.Encoding.UTF8.GetBytes("<>ctx\u0000")
            let offset = Assert.Single(
                Enumerable
                    .Range(0, bytes.Length - from.Length + 1)
                    .Where((i int32) -> bytes.AsSpan(i, from.Length).SequenceEqual(from))
            )
            Array.Clear(bytes, offset, from.Length)
            to.CopyTo(bytes, offset)
            File.WriteAllBytes(assemblyPath, bytes)
            let source = `package Query
CALLERfunc Run(explicitContext Gsharp.Concurrency.Context) {
    scope {
        let first = StaticContextContracts.Api[int32].Read[bool](1)
        let authored = StaticContextContracts.Api[int32].Written(2, explicitContext)
        let other = StaticContextContracts.Api[int32].Other(3, explicitContext)
    }
}
`.Replace("CALLER", if asyncCaller { "async " } else { "suspend " })
            let tree = SyntaxTree.Parse(SourceText.From(source, Path.Combine(root, "Consumer.gs")))
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath, runtime})
            let compilation = Compilation(resolver, tree)
            Assert.Empty(compilation.GlobalScope.Diagnostics)
            Assert.Empty(compilation.BoundProgram.Diagnostics)
            let model = compilation.GetSemanticModel(tree)
            let run = compilation.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "Run")
            let body = compilation.BoundProgram.Functions[run]
            let context = body
                .DescendantsAndSelf()
                .OfType[BoundVariableDeclaration]()
                .Single((v BoundVariableDeclaration) -> v.Variable.Name == "ctx")
                .Variable
            let first = QualifierInitializer(tree, "first")
            let callSyntax = Assert.IsType[CallExpressionSyntax](
                Assert.IsType[AccessorExpressionSyntax](first.RightPart).RightPart
            )
            let completion = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(first))
            let physical = Assert.IsType[BoundImportedCallExpression](completion.LogicalCompletionOperand)
            Assert.Same(callSyntax, physical.Syntax)
            Assert.True(ImportedFunctionSymbol.HasHiddenContextParameter(physical.Function.Method))
            Assert.Equal("<>ctx", physical.Function.Method.GetParameters()[^1].Name)
            Assert.Same(context, Assert.IsType[BoundVariableExpression](physical.Arguments[^1]).Variable)
            Assert.Equal(2, physical.Arguments.Length)
            Assert.Equal("System.Boolean", Assert.Single(physical.Function.Method.GetGenericArguments()).FullName)
            Assert.Equal(
                "System.Int32",
                Assert.Single(physical.Function.Method.DeclaringType!!.GetGenericArguments()).FullName
            )
            for name in[]string{"authored", "other"} {
                let written = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(QualifierInitializer(tree, name)))
                let selected = Assert.IsType[BoundImportedCallExpression](written.LogicalCompletionOperand)
                Assert.Same(run.Parameters[0], Assert.IsType[BoundVariableExpression](selected.Arguments[^1]).Variable)
                Assert.NotSame(context, Assert.IsType[BoundVariableExpression](selected.Arguments[^1]).Variable)
            }
            Assert.True(
                model.TryGetStaticTypeQualifier(
                    first,
                    callSyntax,
                    out var owner,
                    out var qualifier,
                    out var selectedRead
                )
            )
            Assert.Same(physical, selectedRead)
            Assert.Same(physical.StaticQualifierType, owner)
            Assert.Same(physical.StaticQualifierSyntax, qualifier)
            Assert.Same(callSyntax, physical.StaticMemberSyntax)
            Assert.Equal(
                "StaticContextContracts.Api`1",
                physical.Function.Method.DeclaringType?.GetGenericTypeDefinition().FullName
            )
            Assert.Same(completion.Type, model.GetTypeInfo(callSyntax).Type)
            Assert.Same(physical.Function, model.GetSymbolInfo(callSyntax).Symbol)
            Assert.NotSame(completion.Type, physical.Type)
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func LogicalCompletion_PublicCallAndAccessorQueries_KeepSourceTypeAndSymbol(array bool) {
        let source = `package Query
class Holder {
    shared {
        suspend func Read() RESULT_TYPE -> RESULT
        suspend func Number() int32 -> 1
    }
}
async func Run() {
    let first = Holder.Read()
    let converted = cast[object](Holder.Number())
    let authored = await System.Threading.Tasks.Task.FromResult("authored")
}
`
            .Replace("RESULT_TYPE", if array { "[]string" } else { "string" })
            .Replace("RESULT", if array { "[]string{\"value\"}" } else { "\"value\"" })
        let (compilation, model, tree) = CreateQualifierModel(source)
        let expected = compilation
            .GlobalScope
            .Structs
            .Single((s StructSymbol) -> s.Name == "Holder")
            .StaticMethods
            .Single((f FunctionSymbol) -> f.Name == "Read")
        let root = QualifierInitializer(tree, "first")
        let call = Assert.IsType[CallExpressionSyntax](root.RightPart)
        let completion = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(root))
        let physical = Assert.IsType[BoundCallExpression](completion.LogicalCompletionOperand)
        Assert.Same(call, physical.Syntax)
        Assert.NotSame(physical.Type, completion.Type)
        Assert.Same(completion.Type, model.GetTypeInfo(call).Type)
        Assert.Same(completion.Type, model.GetTypeInfo(root).Type)
        Assert.Same(expected, model.GetSymbolInfo(call).Symbol)
        Assert.Same(expected, model.GetSymbolInfo(root).Symbol)
        Assert.True(model.TryGetStaticTypeQualifier(root, call, out _, out _, out var selected))
        Assert.Same(physical, selected)
        let converted = tree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "converted")
            .Initializer
        let conversion = Assert.IsType[BoundConversionExpression](model.GetBoundNode(converted!!))
        Assert.Same(TypeSymbol.Object, conversion.Type)
        Assert.Same(TypeSymbol.Object, model.GetTypeInfo(converted!!).Type)
        Assert.Same(conversion, model.GetBoundNode(converted!!))
        let authoredSyntax = tree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "authored")
            .Initializer
        let authored = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(authoredSyntax!!))
        Assert.Null(authored.LogicalCompletionOperand)
        Assert.Same(TypeSymbol.String, model.GetTypeInfo(authoredSyntax!!).Type)
        Assert.NotSame(
            TypeSymbol.String,
            model.GetTypeInfo(Assert.IsType[AwaitExpressionSyntax](authoredSyntax).Expression).Type
        )
        Assert.Null(model.GetSymbolInfo(authoredSyntax!!).Symbol)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func CompletionCallSite_ReceiverRoutes_KeepOriginalCallBeforeLowering(extension bool) {
        let source = `package Query
class Holder {
    prop Value int32 { get; set; }
    INSTANCE
    func Run() { let first = this.Read(this.Value)[^1] }
}
EXTENSION
`
            .Replace("INSTANCE", if extension { "" } else { "suspend func Read(value int32) string -> \"selected\"" })
            .Replace(
                "EXTENSION",
                if extension { "suspend func (receiver Holder) Read(value int32) string -> \"selected\"" } else { "" }
            )
        let (compilation, model, tree) = CreateQualifierModel(source)
        let owner = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Holder")
        let run = owner.Methods.Single((f FunctionSymbol) -> f.Name == "Run")
        Assert.Equal("Inferred", run.SuspendingKind.ToString())
        let syntax = Assert.IsType[CallExpressionSyntax](
            Assert.IsType[IndexExpressionSyntax](QualifierInitializer(tree, "first").RightPart).Target
        )
        let completed = Assert.IsType[BoundAwaitExpression](CompletionInitializer(model, tree, "first"))
        let selected = Assert.IsAssignableFrom[BoundCallOperationExpression](completed.Expression)
        Assert.Same(syntax, selected.Syntax)
        Assert.Same(selected, completed.LogicalCompletionOperand)
        let argument = selected.Arguments[if extension { 1 } else { 0 }]
        Assert.Same(
            owner.Properties.Single((p PropertySymbol) -> p.Name == "Value").BackingField,
            Assert.IsType[BoundFieldAccessExpression](argument).Field
        )
        Assert.Same(TypeSymbol.String, completed.Type)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    func CompletionCallSite_BeforePropertyLowering_PreservesAwaitAndExactOrigin(asyncCaller bool, generic bool) {
        let source = `package Query
class HolderOWNER_GENERIC {
    prop Value int32 { get; set; }
    shared {
        func Read(value string) string -> "decoy"
        suspend func ReadMETHOD_GENERIC(value int32) string -> "selected"
    }
    CALLERfunc Run() {
        let first = TARGET.ReadCALL_GENERIC(this.Value)[^1]
    }
}
`
            .Replace("OWNER_GENERIC", if generic { "[T]" } else { "" })
            .Replace("METHOD_GENERIC", if generic { "[U]" } else { "" })
            .Replace("CALL_GENERIC", if generic { "[bool]" } else { "" })
            .Replace("TARGET", if generic { "Holder[int32]" } else { "Holder" })
            .Replace("CALLER", if asyncCaller { "async " } else { "" })
        let (compilation, model, tree) = CreateQualifierModel(source)
        let owner = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Holder")
        let run = owner.Methods.Single((f FunctionSymbol) -> f.Name == "Run")
        Assert.Equal(asyncCaller, run.IsAsync)
        if !asyncCaller {
            Assert.Equal("Inferred", run.SuspendingKind.ToString())
            Assert.True(run.IsSuspending)
        }
        let root = QualifierInitializer(tree, "first")
        let completion = Assert.IsType[BoundAwaitExpression](CompletionInitializer(model, tree, "first"))
        Assert.DoesNotContain(
            compilation.BoundProgram.Functions[run].DescendantsAndSelf().OfType[BoundImportedCallExpression](),
            (c BoundImportedCallExpression) -> c.Function.Method.DeclaringType?.FullName ==
            "Gsharp.Concurrency.Blocking" && c.Function.Method.Name == "Wait"
        )
        let call = Assert.IsType[BoundCallExpression](completion.Expression)
        let syntax = Assert.IsType[CallExpressionSyntax](Assert.IsType[IndexExpressionSyntax](root.RightPart).Target)
        Assert.Same(syntax, call.Syntax)
        Assert.Same(call, completion.LogicalCompletionOperand)
        Assert.Same(owner.StaticMethods.Single((f FunctionSymbol) -> f.Name == "Read" && f.IsSuspending), call.Function)
        let lowered = Assert.IsType[BoundFieldAccessExpression](call.Arguments[0])
        Assert.Same(owner.Properties.Single((p PropertySymbol) -> p.Name == "Value").BackingField, lowered.Field)
        Assert.True(model.TryGetStaticTypeQualifier(root, syntax, out var qualifierType, out _, out var selected))
        Assert.Same(call, selected)
        if generic {
            Assert.Same(TypeSymbol.Int32, Assert.Single(Assert.IsType[StructSymbol](qualifierType).TypeArguments))
            Assert.Same(TypeSymbol.Bool, Assert.Single(call.MethodTypeArguments))
        }
        Assert.Same(TypeSymbol.String, completion.Type)
        Assert.NotSame(completion.Type, call.Type)
        let copied = Assert.IsType[BoundAwaitExpression](QualifierChildRewriter().Apply(completion))
        Assert.Same(syntax, Assert.IsType[BoundCallExpression](copied.Expression).Syntax)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func CompletionReceipt_NilSyntaxReplacement_DoesNotMatchNilOrigin(blocking bool) {
        const source = `package Query
class Holder { shared { suspend func Read(value int32) string -> "value" } }
let first = Holder.Read(1)[^1]
`
        let (_, model, tree) = CreateQualifierModel(source)
        let actual = Assert.IsType[BoundImportedCallExpression](CompletionInitializer(model, tree, "first"))
        let selected = Assert.IsType[BoundCallExpression](actual.LogicalCompletionOperand)
        let origin = BoundCallExpression(nil, selected.Function, selected.Arguments, selected.ReturnType)
        let replacement = BoundCallExpression(nil, selected.Function, selected.Arguments, selected.ReturnType)
        let wrapper BoundExpression = if blocking {
            BoundImportedCallExpression(
                nil,
                actual.Function,
                System.Collections.Immutable.ImmutableArray.Create[BoundExpression](origin)
            )
        } else {
            BoundAwaitExpression(nil, origin, actual.Type)
        }
        wrapper.RecordLogicalCompletion(origin)
        Assert.Same(origin, wrapper.LogicalCompletionOperand)
        Assert.Same(origin.Type, replacement.Type)
        let changed = CompletionOperandReplacementRewriter(origin, replacement).Apply(wrapper)
        Assert.Null(changed.LogicalCompletionOperand)
        Assert.Same(origin, wrapper.LogicalCompletionOperand)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    func CompletionReceipt_RejectsUnrelatedVirtualOperandReplacement(blocking bool, sameSelected bool) {
        let source = `package Query
class Holder {
    shared {
        suspend func First(value int32) string -> "first"
        suspend func Second(value int32) string -> "second"
    }
}
CALLER_OPEN
    let first = Holder.First(1)[^1]
    let second = Holder.Second(2)[^1]
CALLER_CLOSE
`
            .Replace("CALLER_OPEN", if blocking { "" } else { "suspend func Run() {" })
            .Replace("CALLER_CLOSE", if blocking { "" } else { "}" })
        let (_, model, tree) = CreateQualifierModel(source)
        let original = CompletionInitializer(model, tree, "first")
        let other = CompletionInitializer(model, tree, "second")
        let operand = Assert.IsType[BoundCallExpression](original.LogicalCompletionOperand)
        let otherCall = Assert.IsType[BoundCallExpression](other.LogicalCompletionOperand)
        Assert.Same(operand.Type, otherCall.Type)
        let positive = QualifierChildRewriter().Apply(original)
        Assert.NotSame(original, positive)
        Assert.NotNull(positive.LogicalCompletionOperand)
        let replacement = BoundCallExpression(
            if sameSelected { otherCall.Syntax } else { operand.Syntax },
            if sameSelected { operand.Function } else { otherCall.Function },
            operand.Arguments,
            operand.ReturnType,
            operand.IsConditionalElided
        ){
            StaticGenericOwnerType = operand.StaticGenericOwnerType,
            StaticGenericInterfaceOwnerType = operand.StaticGenericInterfaceOwnerType,
            MethodTypeArguments = operand.MethodTypeArguments
        }
        Assert.Same(operand.Type, replacement.Type)
        let changed = CompletionOperandReplacementRewriter(operand, replacement).Apply(original)
        Assert.NotSame(original, changed)
        Assert.Null(changed.LogicalCompletionOperand)
        Assert.Same(operand, original.LogicalCompletionOperand)
    }

    @Fact
    func CompletionReceipt_ActualNestedAwaitSpill_RetainsExactReturnedCall() {
        const source = `package Query
class Holder {
    shared {
        suspend func Inner(value int32) string -> "inner"
        suspend func Outer(value string) string -> value
    }
}
suspend func Run() {
    let result = Holder.Outer(Holder.Inner(1))
}
`
        let (compilation, _, _) = CreateQualifierModel(source)
        let body = compilation
            .BoundProgram
            .Functions
            .Single((entry KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> entry.Key.Name == "Run")
            .Value
        let original = body
            .DescendantsAndSelf()
            .OfType[BoundAwaitExpression]()
            .Single((a BoundAwaitExpression) -> a.Expression is BoundCallExpression{Function: {Name: "Outer"}})
        let originalCall = Assert.IsType[BoundCallExpression](original.LogicalCompletionOperand)
        let spilled = SpillSequenceSpiller.Rewrite(body)
        let completion = spilled
            .DescendantsAndSelf()
            .OfType[BoundAwaitExpression]()
            .Single((a BoundAwaitExpression) -> a.Expression is BoundCallExpression{Function: {Name: "Outer"}})
        let returned = Assert.IsType[BoundCallExpression](completion.Expression)
        Assert.NotSame(originalCall, returned)
        Assert.Same(originalCall.Function, returned.Function)
        Assert.IsType[BoundVariableExpression](returned.Arguments[0])
        Assert.Same(returned, completion.LogicalCompletionOperand)
        Assert.Same(originalCall, original.LogicalCompletionOperand)
    }

    @Fact
    func BareConstantFold_RetainsNameAnchorWithoutInventingStaticQualifier() {
        const source = `package Query
class Holder {
    shared {
        const Value int32 = 1
        func Run() { let first = Value.ToString() }
    }
}
`
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let call = Assert.IsType[BoundImportedInstanceCallExpression](model.GetBoundNode(root))
        let literal = Assert.IsType[BoundLiteralExpression](call.Receiver)
        Assert.Same(root.LeftPart, literal.Syntax)
        Assert.Same(literal, model.GetBoundNode(root.LeftPart))
        Assert.Null(literal.StaticQualifierType)
        Assert.Null(literal.StaticMemberSyntax)
    }

    private func CompletionInitializer(model SemanticModel, tree SyntaxTree, name string) BoundExpression {
        let plan = Assert.IsType[BoundBlockExpression](model.GetBoundNode(QualifierInitializer(tree, name)))
        return Assert.IsAssignableFrom[BoundExpression](
            Assert.IsType[BoundVariableDeclaration](plan.Statements[0]).Initializer
        )
    }

    private class CompletionOperandReplacementRewriter : BoundTreeRewriter {
        private let target BoundExpression
        private let replacement BoundExpression

        init(target BoundExpression, replacement BoundExpression) {
            this.target = target
            this.replacement = replacement
        }

        func Apply(node BoundExpression) BoundExpression -> RewriteExpression(node)

        protected override func RewriteExpression(node BoundExpression) BoundExpression ->
        if object.ReferenceEquals(node, target) { replacement } else { base.RewriteExpression(node) }
    }

    @Fact
    func AuthoredBlockingWait_InAsyncCaller_RemainsTheSelectedRuntimeCall() {
        const source = `package Query
class Holder {
    shared {
        func Value(value string) string -> "decoy"
        suspend func Value(value int32) string -> "fixture"
    }
}
let completed = Holder.Value(1)[^1]
async func Run() {
    let authored = Gsharp.Concurrency.Blocking.Wait[string](
        System.Threading.Tasks.ValueTask[string]("authored"))
}
`
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "completed")
        let member = Assert.IsType[CallExpressionSyntax](Assert.IsType[IndexExpressionSyntax](root.RightPart).Target)
        Assert.True(model.TryGetStaticTypeQualifier(root, member, out var owner, out var qualifier, out var selected))
        let original = Assert.IsType[BoundCallExpression](selected)
        Assert.Same(root.LeftPart, qualifier)
        Assert.Same(
            Assert
                .IsType[StructSymbol](owner)
                .StaticMethods
                .Single((f FunctionSymbol) -> f.Name == "Value" && f.IsSuspending),
            original.Function
        )
        Assert.Same(owner, original.StaticQualifierType)
        let plan = Assert.IsType[BoundBlockExpression](model.GetBoundNode(root))
        let bridge = Assert.IsType[BoundImportedCallExpression](
            Assert.IsType[BoundVariableDeclaration](plan.Statements[0]).Initializer
        )
        Assert.Same(original, Assert.Single(bridge.Arguments))
        let syntax = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((c CallExpressionSyntax) -> c.Identifier.Text == "Wait")
        let call = Assert.IsType[BoundImportedCallExpression](model.GetBoundNode(syntax))
        Assert.Same(call.Function, model.GetSymbolInfo(syntax).Symbol)
        Assert.Equal("Gsharp.Concurrency.Blocking", call.Function.Method.DeclaringType?.FullName)
        Assert.Same(TypeSymbol.String, call.Type)
    }

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    func ImplicitNamedMember_PreservesAnchorAcrossSelectionAndNarrowing(mode int32) {
        let source = `package Query
class Box {
    SHARED_OPEN
    DECLARATION
    func Run() {
        GUARD_OPEN
        let first = Address.ToString()
        GUARD_CLOSE
    }
    SHARED_CLOSE
}
`
            .Replace(
                "DECLARATION",
                if mode == 0 {
                    "prop Address System.Uri? { get; }"
                } else if mode == 1 {
                    "var Address System.Uri = System.Uri(\"https://example.test/path\")"
                } else {
                    "prop Address System.Uri -> System.Uri(\"https://example.test/path\")"
                }
            )
            .Replace("SHARED_OPEN", if mode > 0 { "shared {" } else { "" })
            .Replace("SHARED_CLOSE", if mode > 0 { "}" } else { "" })
            .Replace("GUARD_OPEN", if mode == 0 { "if Address != nil {" } else { "" })
            .Replace("GUARD_CLOSE", if mode == 0 { "}" } else { "" })
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let call = Assert.IsType[BoundImportedInstanceCallExpression](model.GetBoundNode(root))
        Assert.Same(root.LeftPart, call.Receiver.Syntax)
        Assert.Same(call.Receiver, model.GetBoundNode(root.LeftPart))
        Assert.False(call.Receiver.Type is NullableTypeSymbol)
        Assert.Equal(typeof(System.Uri), call.Receiver.Type.ClrType)
    }

    @Fact
    func InstancePropertyLowering_KeepsClosedLogicalTypeAndFollowingReadAnchor() {
        const source = `package Query
class Box[T] {
    prop Items []T { get; set; }
    func Run(other Box[string]) {
        let first = other.Items[0].Length
    }
}
`
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let following = Assert.IsType[BoundClrPropertyAccessExpression](model.GetBoundNode(root))
        Assert.Same(root, following.Syntax)
        Assert.Equal(typeof(string).GetProperty("Length"), following.Member)
        let index = Assert.IsType[BoundIndexExpression](following.Receiver)
        let physical = Assert.IsType[BoundFieldAccessExpression](index.Target)
        let owner = Assert.IsType[StructSymbol](physical.StructType)
        let property = owner.Properties.Single((p PropertySymbol) -> p.Name == "Items")
        Assert.Same(TypeSymbol.String, Assert.Single(owner.TypeArguments))
        Assert.Same(property.BackingField, physical.Field)
        Assert.Same(property.Type, physical.Type)
        Assert.NotSame(physical.Field.Type, physical.Type)
        Assert.Same(following, model.GetBoundNode(root))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImplicitFieldRead_RetainsOriginalNameAnchorThroughNarrowing(narrowed bool) {
        let source = `package Query
class Box {
    FIELD_KIND Address System.UriNULLABLE = System.Uri("https://example.test/path")
    func Run() {
        GUARD_OPEN
        let first = Address.ToString()
        GUARD_CLOSE
    }
}
`
            .Replace("NULLABLE", if narrowed { "?" } else { "" })
            .Replace("FIELD_KIND", if narrowed { "let" } else { "var" })
            .Replace("GUARD_OPEN", if narrowed { "if Address != nil {" } else { "" })
            .Replace("GUARD_CLOSE", if narrowed { "}" } else { "" })
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let call = Assert.IsType[BoundImportedInstanceCallExpression](model.GetBoundNode(root))
        let field = Assert.IsType[BoundFieldAccessExpression](call.Receiver)
        Assert.Same(root.LeftPart, field.Syntax)
        Assert.Same(field, model.GetBoundNode(root.LeftPart))
        Assert.Equal(narrowed, field.Field.Type is NullableTypeSymbol)
        Assert.False(field.Type is NullableTypeSymbol)
        let copy = Assert.IsType[BoundFieldAccessExpression](FieldReceiverCopyRewriter().Apply(field))
        Assert.NotSame(field, copy)
        Assert.Same(field.Syntax, copy.Syntax)
        Assert.Same(field.Field, copy.Field)
        Assert.Same(field.NarrowedType, copy.NarrowedType)
        Assert.Same(field, model.GetBoundNode(root.LeftPart))
    }

    private class FieldReceiverCopyRewriter : BoundTreeRewriter {
        func Apply(node BoundExpression) BoundExpression -> RewriteExpression(node)

        protected override func RewriteVariableExpression(node BoundVariableExpression) BoundExpression ->
        BoundVariableExpression(node.Syntax, node.Variable, node.NarrowedType)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StaticQualifierQuery_DeclaredSuspension_MarksOnlyImplicitCompletion(asyncCaller bool) {
        let source = `package Query
class Box {
    shared {
        suspend func Values(ch in chan[string]) string { return <-ch }
    }
}
CALLER func Run(ch chan[string]) {
    let first = Box.Values(ch)
    let authored = await System.Threading.Tasks.Task.FromResult("authored")
}
`.Replace("CALLER", if asyncCaller { "async" } else { "suspend" })
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let (_, _, selected) = QueryQualifier(model, root)
        let call = Assert.IsType[BoundCallExpression](selected)
        Assert.True(call.Function.IsSuspending)
        let completion = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(root))
        Assert.Same(call, completion.Expression)
        Assert.Same(call, completion.ImplicitCompletionOperand)
        Assert.Same(TypeSymbol.String, completion.Type)
        Assert.NotSame(completion.Type, call.Type)
        let authoredSyntax = tree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((v VariableDeclarationSyntax) -> v.Identifier.Text == "authored")
            .Initializer
        let authored = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(authoredSyntax!!))
        Assert.Null(authored.ImplicitCompletionOperand)
        let copied = Assert.IsType[BoundAwaitExpression](QualifierChildRewriter().Apply(completion))
        Assert.Same(copied.Expression, copied.ImplicitCompletionOperand)
        Assert.Same(call, completion.ImplicitCompletionOperand)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StaticQualifierQuery_ImplicitCompletionAndSharedProperty_KeepSemanticSelection(property bool) {
        let source = if property {
            `package Query
class Box {
    shared {
        prop Value int32 { get; set; }
        prop Other int32 { get; set; }
    }
    func Run() { let first = Box.Value }
}
`
        } else {
            `package Query
class Box {
    shared {
        func Values(ch in chan[string]) []string {
            let value = <-ch
            return []string{value}
        }
    }
}
func Run(ch chan[string]) { let first = Box.Values(ch) }
`
        }
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let (owner, qualifier, read) = QueryQualifier(model, root)
        let box = Assert.IsType[StructSymbol](owner)
        if property {
            let expected = box.StaticProperties.Single((p PropertySymbol) -> p.Name == "Value")
            let selected = Assert.IsType[BoundPropertyAccessExpression](read)
            Assert.Same(expected, selected.Property)
            Assert.Same(box, selected.StructType)
            Assert.NotNull(expected.BackingField)
            Assert.DoesNotContain(box.Properties, (p PropertySymbol) -> object.ReferenceEquals(p, expected))
        } else {
            let physical = Assert.IsType[BoundCallExpression](read)
            Assert.True(physical.Function.IsSuspending)
            Assert.Same(box.StaticMethods.Single((f FunctionSymbol) -> f.Name == "Values"), physical.Function)
            let logical = Assert.IsType[BoundAwaitExpression](model.GetBoundNode(root))
            Assert.Same(physical, logical.Expression)
            Assert.NotSame(physical.Type, logical.Type)
            Assert.Equal(typeof([]string), logical.Type.ClrType)
            let authored = BoundAwaitExpression(logical.Syntax, physical, logical.Type)
            physical.CopyStaticQualifierTo(authored)
            Assert.Null(authored.StaticQualifierType)
        }
        Assert.Same(root.LeftPart, qualifier)
        let (_, _, unchanged) = QueryQualifier(model, root)
        Assert.Same(read, unchanged)
    }

    @Fact
    func StaticQualifierQuery_EnumMembers_KeepDistinctEqualValuedDecisions() {
        const source = `package Query
enum First { Item }
enum Second { Item }
func Run() {
    let first = First.Item
    let second = Second.Item
}
`
        let (_, model, tree) = CreateQualifierModel(source)
        let root = QualifierInitializer(tree, "first")
        let (owner, qualifier, read) = QueryQualifier(model, root)
        let (otherOwner, _, otherRead) = QueryQualifier(model, QualifierInitializer(tree, "second"))
        let literal = Assert.IsType[BoundLiteralExpression](read)
        let other = Assert.IsType[BoundLiteralExpression](otherRead)
        Assert.Equal(literal.Value, other.Value)
        Assert.NotSame(owner, otherOwner)
        Assert.Same(owner, literal.Type)
        Assert.Same(otherOwner, other.Type)
        Assert.NotSame(read.StaticMemberSyntax, other.StaticMemberSyntax)
        let authored = BoundLiteralExpression(literal.Syntax, literal.Value, literal.Type)
        literal.CopyStaticQualifierTo(authored)
        Assert.Null(authored.StaticQualifierType)
        Assert.Same(root.LeftPart, qualifier)
        let (_, _, unchanged) = QueryQualifier(model, root)
        Assert.Same(read, unchanged)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StaticQualifierQuery_FoldedFieldsAndConstrainedCopies_RetainActualDecision(constrained bool) {
        let source = if constrained {
            `package Query
interface IFactory[U] { shared { func Make(value int32) string; } }
func Run[T IFactory[int32?]]() { let first = T.Make(1) }
func Other[T IFactory[int32?]]() { let second = T.Make(2) }
`
        } else {
            `package Query
class Box[T] {
    shared {
        const Value int32 = 1
        const Other int32 = 1
    }
}
func Run() {
    let first = Box[int32?].Value
    let second = Box[int32?].Other
}
`
        }
        let (_, model, tree) = CreateQualifierModel(source)
        let first = QualifierInitializer(tree, "first")
        let (owner, qualifier, read) = QueryQualifier(model, first)
        let (_, _, other) = QueryQualifier(model, QualifierInitializer(tree, "second"))
        Assert.Same(first.LeftPart, qualifier)
        if constrained {
            let call = Assert.IsType[BoundConstrainedStaticCallExpression](read)
            Assert.Same(owner, call.TypeParameter)
            let contract = Assert.IsType[InterfaceSymbol](call.TypeParameter.InterfaceConstraint)
            Assert.Same(contract.StaticMethods.Single((m FunctionSymbol) -> m.Name == "Make"), call.InterfaceMethod)
            Assert.Same(
                TypeSymbol.Int32,
                Assert.IsType[NullableTypeSymbol](Assert.Single(contract.TypeArguments)).UnderlyingType
            )
            let copied = Assert.IsType[BoundConstrainedStaticCallExpression](QualifierChildRewriter().Apply(read))
            Assert.NotSame(read, copied)
            Assert.Same(owner, copied.StaticQualifierType)
            Assert.Same(qualifier, copied.StaticQualifierSyntax)
            Assert.Same(read.StaticMemberSyntax, copied.StaticMemberSyntax)
            Assert.Same(call.InterfaceMethod, copied.InterfaceMethod)
            Assert.Same(call.TypeParameter, copied.TypeParameter)
            let unrelated = BoundConstrainedStaticCallExpression(
                read.Syntax,
                Assert.IsType[BoundConstrainedStaticCallExpression](other).TypeParameter,
                call.InterfaceMethod!!,
                call.Arguments,
                call.ReturnType
            )
            read.CopyStaticQualifierTo(unrelated)
            Assert.Null(unrelated.StaticQualifierType)
        } else {
            let literal = Assert.IsType[BoundLiteralExpression](read)
            Assert.Equal(literal.Value, Assert.IsType[BoundLiteralExpression](other).Value)
            Assert.NotSame(read, other)
            Assert.NotSame(read.StaticMemberSyntax, other.StaticMemberSyntax)
            let closed = Assert.IsType[StructSymbol](owner)
            Assert.Same(
                TypeSymbol.Int32,
                Assert.IsType[NullableTypeSymbol](Assert.Single(closed.TypeArguments)).UnderlyingType
            )
            let unrelated = BoundLiteralExpression(other.Syntax, literal.Value, literal.Type)
            read.CopyStaticQualifierTo(unrelated)
            Assert.Null(unrelated.StaticQualifierType)
        }
        let (_, _, unchanged) = QueryQualifier(model, first)
        Assert.Same(read, unchanged)
    }

    @Theory
    @InlineData(false, true, true)
    @InlineData(true, true, true)
    @InlineData(false, false, true)
    @InlineData(false, true, false)
    func StaticQualifierRewrite_PreservesOnlyTheSameSelectedRead(imported bool, sameMember bool, sameSyntax bool) {
        let source = `package Query
import M = System.Math
class Box[T] {
    shared {
        func Pick[U](value U) string -> "first"
        func Other(value int32) string -> "second"
    }
}
func Run() {
    let first = FIRST
    let second = SECOND
}
`
            .Replace("FIRST", if imported { "M.Abs(1)" } else { "Box[int32?].Pick[int32](1)" })
            .Replace("SECOND", if imported { "M.Sign(1)" } else { "Box[int32?].Other(1)" })
        let (_, model, tree) = CreateQualifierModel(source)
        let (_, qualifier, read) = QueryQualifier(model, QualifierInitializer(tree, "first"))
        let (_, _, other) = QueryQualifier(model, QualifierInitializer(tree, "second"))
        let syntax = if sameSyntax { read.Syntax } else { other.Syntax }
        var replacement BoundExpression
        if read is BoundCallExpression call {
            Assert.Same(TypeSymbol.Int32, Assert.Single(call.MethodTypeArguments))
            Assert.Same(
                TypeSymbol.Int32,
                Assert
                    .IsType[NullableTypeSymbol](Assert.Single(call.StaticGenericOwnerType!!.TypeArguments))
                    .UnderlyingType
            )
            replacement = BoundCallExpression(
                syntax,
                if sameMember { call.Function } else { Assert.IsType[BoundCallExpression](other).Function },
                call.Arguments,
                call.ReturnType,
                call.IsConditionalElided
            ){
                StaticGenericOwnerType = call.StaticGenericOwnerType,
                StaticGenericInterfaceOwnerType = call.StaticGenericInterfaceOwnerType,
                MethodTypeArguments = call.MethodTypeArguments
            }
        } else {
            let call = Assert.IsType[BoundImportedCallExpression](read)
            replacement = BoundImportedCallExpression(
                syntax,
                if sameMember { call.Function } else { Assert.IsType[BoundImportedCallExpression](other).Function },
                call.Arguments,
                call.ArgumentRefKinds,
                call.TypeArgumentSymbols,
                call.StaticContainerType
            )
        }
        let result = if sameMember && sameSyntax {
            QualifierChildRewriter().Apply(read)
        } else {
            QualifierReplacementRewriter(replacement).Apply(read)
        }
        if sameMember && sameSyntax {
            Assert.NotSame(read, result)
            Assert.Same(read.StaticQualifierType, result.StaticQualifierType)
            Assert.Same(qualifier, result.StaticQualifierSyntax)
            Assert.Same(read.StaticMemberSyntax, result.StaticMemberSyntax)
        } else {
            Assert.Same(replacement, result)
            Assert.Null(result.StaticQualifierType)
            Assert.Null(result.StaticMemberSyntax)
        }
        Assert.Same(qualifier, read.StaticQualifierSyntax)
        let (_, _, unchanged) = QueryQualifier(model, QualifierInitializer(tree, "first"))
        Assert.Same(read, unchanged)
    }

    private class QualifierChildRewriter : BoundTreeRewriter {
        func Apply(node BoundExpression) BoundExpression -> RewriteExpression(node)

        protected override func RewriteLiteralExpression(node BoundLiteralExpression) BoundExpression ->
        BoundLiteralExpression(node.Syntax, node.Value, node.Type)
    }

    private class QualifierReplacementRewriter : BoundTreeRewriter {
        private let replacement BoundExpression

        init(replacement BoundExpression) {
            this.replacement = replacement
        }

        func Apply(node BoundExpression) BoundExpression -> RewriteExpression(node)

        protected override func RewriteCallExpression(node BoundCallExpression) BoundExpression -> replacement

        protected override func RewriteImportedCallExpression(
            node BoundImportedCallExpression
        ) BoundExpression -> replacement
    }

    @Fact
    func StaticQualifierQuery_UsesCanonicalPrimitiveAliasAndClosedOwner() {
        const source = `package Query
import D = System.Decimal
class Box[T] {
    shared {
        prop Items []string -> []string{"one"}
        func Select[U](value U) []string -> []string{"selected"}
    }
}
func Run() {
    let primitive = decimal.Zero
    let alias = D.Zero
    let alternate = byte.MaxValue
    let generic = Box[int32?].Items
    let genericCall = Box[int32?].Select[string]("value")
}
`
        let (compilation, model, tree) = CreateQualifierModel(source)
        for name in[]string{"primitive", "alias", "alternate"} {
            let root = QualifierInitializer(tree, name)
            let (type, qualifier, read) = QueryQualifier(model, root)
            Assert.Same(root.LeftPart, qualifier)
            let literal = Assert.IsType[BoundLiteralExpression](read)
            Assert.Same(if name == "alternate" { TypeSymbol.UInt8 } else { TypeSymbol.Decimal }, literal.Type)
            Assert.Equal(
                if name == "alternate" { cast[object](byte.MaxValue) } else { cast[object](0m) },
                literal.Value
            )
            Assert.Equal(if name == "alternate" { typeof(byte) } else { typeof(decimal) }, type.ClrType)
        }
        let genericRoot = QualifierInitializer(tree, "generic")
        let (closedType, syntax, selected) = QueryQualifier(model, genericRoot)
        let property = Assert.IsType[BoundPropertyAccessExpression](selected)
        Assert.Same(property.StructType, closedType)
        Assert.Same(genericRoot.LeftPart, syntax)
        let closed = Assert.IsType[StructSymbol](closedType)
        Assert.Same(
            compilation.GlobalScope.Structs.Single((type StructSymbol) -> type.Name == "Box"),
            closed.Definition
        )
        Assert.Same(
            TypeSymbol.Int32,
            Assert.IsType[NullableTypeSymbol](Assert.Single(closed.TypeArguments)).UnderlyingType
        )
        let (callType, _, callRead) = QueryQualifier(model, QualifierInitializer(tree, "genericCall"))
        let call = Assert.IsType[BoundCallExpression](callRead)
        Assert.Same(callType, call.StaticGenericOwnerType)
        Assert.Same(TypeSymbol.String, Assert.Single(call.MethodTypeArguments))
    }

    @Fact
    func GetSymbolInfo_OnSharedInterfacePropertyRead_ResolvesPropertySymbol() {
        const source = `package Query
interface IData {
    shared {
        prop Name string { get -> "value" }
    }
}
interface IBox[T] {
    shared {
        prop Value T { get -> default(T) }
    }
}
func Run() {
    let plain = IData.Name
    let generic = IBox[int32?].Value
}
`
        let (compilation, model, tree) = CreateQualifierModel(source)
        let iface = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IData")
        let nameProp = iface.Properties.Single((p PropertySymbol) -> p.Name == "Name")
        let boxIface = compilation.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IBox")
        let valueProp = boxIface.Properties.Single((p PropertySymbol) -> p.Name == "Value")
        let plainAccessor = QualifierInitializer(tree, "plain")
        let plainName = Assert.IsType[NameExpressionSyntax](plainAccessor.RightPart)
        Assert.Same(nameProp, model.GetSymbolInfo(plainAccessor).Symbol)
        Assert.Same(nameProp, model.GetSymbolInfo(plainName.IdentifierToken).Symbol)
        let genericAccessor = QualifierInitializer(tree, "generic")
        let genericName = Assert.IsType[NameExpressionSyntax](genericAccessor.RightPart)
        let resolvedGeneric = Assert.IsType[PropertySymbol](model.GetSymbolInfo(genericName.IdentifierToken).Symbol)
        Assert.Same(valueProp.Declaration, resolvedGeneric.Declaration)
        Assert.Same(TypeSymbol.Int32, Assert.IsType[NullableTypeSymbol](resolvedGeneric.Type).UnderlyingType)
        Assert.Same(
            valueProp.Declaration,
            Assert.IsType[PropertySymbol](model.GetSymbolInfo(genericAccessor).Symbol).Declaration
        )
    }

    @Fact
    func GetSymbolInfo_OnSystemIndexSetterWrite_KeepsSetterAccessorInsteadOfVoidProperty() {
        const source = `package Query
class Buffer {
    prop this[index System.Index] int32 {
        get -> 0
        set { }
    }
}
func Write(buffer Buffer) {
    buffer[^1] = 9
}
`
        let (compilation, model, tree) = CreateQualifierModel(source)
        let bufferType = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Buffer")
        let indexer = bufferType.Properties.Single((p PropertySymbol) -> p.IsIndexer)
        let writeStmt = tree.Root.DescendantNodes().OfType[IndexAssignmentExpressionSyntax]().Single()
        let symbol = model.GetSymbolInfo(writeStmt).Symbol
        Assert.Same(indexer.SetterSymbol, symbol)
    }

    @Fact
    func StaticQualifierQuery_PreservesTypeParametersShadowingAndColorColor() {
        const source = `package Query
class Box[T] {
    shared { prop Items []string -> []string{"one"} }
}
class Instance { prop Items []string -> []string{"instance"} }
class Palette {
    func Tag(value string) string -> value
    shared { func Tag(value int32) string -> "static" }
}
func Generic[T]() { let generic = Box[T].Items }
func Shadow(Box []Instance) { let value = Box[0].Items }
func Color(Palette Palette) {
    let staticCall = Palette.Tag(1)
    let instanceCall = Palette.Tag("instance")
}
`
        let (compilation, model, tree) = CreateQualifierModel(source)
        let (type, _, _) = QueryQualifier(model, QualifierInitializer(tree, "generic"))
        let genericFunction = compilation
            .GlobalScope
            .Functions
            .Single((function FunctionSymbol) -> function.Name == "Generic")
        Assert.Same(
            Assert.Single(genericFunction.TypeParameters),
            Assert.Single(Assert.IsType[StructSymbol](type).TypeArguments)
        )
        let shadow = QualifierInitializer(tree, "value")
        Assert.False(model.TryGetStaticTypeQualifier(shadow, shadow.RightPart, out _, out _, out _))
        let staticRoot = QualifierInitializer(tree, "staticCall")
        let (owner, _, selected) = QueryQualifier(model, staticRoot)
        let call = Assert.IsType[BoundCallExpression](selected)
        Assert.True(call.Function.IsStatic)
        Assert.Same(TypeSymbol.Int32, Assert.Single(call.Function.Parameters).Type)
        Assert.Same(call.Function.StaticOwnerType, owner)
        let instanceRoot = QualifierInitializer(tree, "instanceCall")
        Assert.False(model.TryGetStaticTypeQualifier(instanceRoot, instanceRoot.RightPart, out _, out _, out _))
    }

    @Fact
    func StaticQualifierQuery_IsConcurrentReadOnlyAndSnapshotScoped() {
        const source = `package Query
class Box[T] {
    shared { prop Items []string -> []string{"one"} }
}
func Run() { let result = Box[ARGUMENT].Items }
`
        let (oldCompilation, oldModel, oldTree) = CreateQualifierModel(source.Replace("ARGUMENT", "int32"))
        let (_, newModel, newTree) = CreateQualifierModel(source.Replace("ARGUMENT", "int32?"))
        let oldRoot = QualifierInitializer(oldTree, "result")
        let newRoot = QualifierInitializer(newTree, "result")
        let nodes = oldTree.Root.DescendantNodesAndSelf().ToArray()
        let parents = nodes.Select((node SyntaxNode) -> node.Parent).ToArray()
        let program = oldCompilation.BoundProgram
        let (oldType, oldQualifier, oldRead) = QueryQualifier(oldModel, oldRoot)
        let (newType, _, _) = QueryQualifier(newModel, newRoot)
        Parallel.For(
            0,
            16,
            (i int32) -> {
                let (found, qualifier, read) = QueryQualifier(oldModel, oldRoot)
                Assert.Same(oldType, found)
                Assert.Same(oldQualifier, qualifier)
                Assert.Same(oldRead, read)
                Assert.Same(TypeSymbol.Int32, Assert.Single(Assert.IsType[StructSymbol](found).TypeArguments))
                let (current, _, _) = QueryQualifier(newModel, newRoot)
                Assert.Same(newType, current)
                Assert.IsType[NullableTypeSymbol](Assert.Single(Assert.IsType[StructSymbol](current).TypeArguments))
            }
        )
        Assert.Same(program, oldCompilation.BoundProgram)
        Assert.False(newModel.TryGetStaticTypeQualifier(oldRoot, oldRoot.RightPart, out _, out _, out _))
        for var i = 0; i < nodes.Length; i++ {
            Assert.Same(oldTree, nodes[i].SyntaxTree)
            Assert.Same(parents[i], nodes[i].Parent)
        }
    }

    private func CreateQualifierModel(source string)(Compilation, SemanticModel, SyntaxTree) {
        let tree = SyntaxTree.Parse(SourceText.From(source, "qualifier-query.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(compilation.GlobalScope.Diagnostics)
        Assert.Empty(compilation.BoundProgram.Diagnostics)
        return (compilation, compilation.GetSemanticModel(tree), tree)
    }

    private func QualifierInitializer(tree SyntaxTree, name string) AccessorExpressionSyntax ->
    Assert.IsType[AccessorExpressionSyntax](
        tree
            .Root
            .DescendantNodes()
            .OfType[VariableDeclarationSyntax]()
            .Single((declaration VariableDeclarationSyntax) -> declaration.Identifier.Text == name)
            .Initializer
    )

    private func QueryQualifier(model SemanticModel, root AccessorExpressionSyntax)(
        TypeSymbol,
        ExpressionSyntax,
        BoundExpression
    ) {
        Assert.True(
            model.TryGetStaticTypeQualifier(root, root.RightPart, out var type, out var qualifier, out var read)
        )
        return (type, qualifier, read)
    }

    @Fact
    func GetDeclaredSymbol_OnFunctionDeclaration_ReturnsFunctionSymbol() {
        let (model, tree) = CreateModel(Source)
        let declaration = NodesOfType[FunctionDeclarationSyntax](tree).First(
            (f FunctionDeclarationSyntax) -> f.Identifier.Text == "Add"
        )
        let symbol Symbol? = model.GetDeclaredSymbol(declaration)
        let function = Assert.IsType[FunctionSymbol](symbol)
        Assert.Equal("Add", function.Name)
        Assert.Contains(declaration, function.DeclaringSyntaxNodes)
    }

    @Fact
    func GetSymbolInfo_OnCallExpression_ResolvesInvokedFunction() {
        let (model, tree) = CreateModel(Source)
        let call = NodesOfType[CallExpressionSyntax](tree).First((c CallExpressionSyntax) -> c.Identifier.Text == "Add")
        let info = model.GetSymbolInfo(call)
        let function = Assert.IsType[FunctionSymbol](info.Symbol)
        Assert.Equal("Add", function.Name)
    }

    @Fact
    func GetTypeInfo_OnCallExpression_ReturnsInt32() {
        let (model, tree) = CreateModel(Source)
        let call = NodesOfType[CallExpressionSyntax](tree).First((c CallExpressionSyntax) -> c.Identifier.Text == "Add")
        let info = model.GetTypeInfo(call)
        Assert.NotNull(info.Type)
        Assert.Equal("int32", info.Type!!.Name)
    }

    @Fact
    func GetBoundNode_OnStatement_ReturnsBoundCounterpart() {
        let (model, tree) = CreateModel(Source)
        let declaration = NodesOfType[FunctionDeclarationSyntax](tree).First(
            (f FunctionDeclarationSyntax) -> f.Identifier.Text == "Add"
        )
        let call = NodesOfType[CallExpressionSyntax](tree).First((c CallExpressionSyntax) -> c.Identifier.Text == "Add")
        // The binder anchors call expressions; nodes it does not anchor (or
        // tokens) legitimately have no bound counterpart.
        Assert.NotNull(model.GetBoundNode(call))
        Assert.Null(model.GetBoundNode(declaration.Identifier))
    }

    @Fact
    func GetSymbolInfo_OnTheCallNodeOfAQualifiedCall_ResolvesTheInvokedFunction() {
        let (model, tree) = CreateModel(QualifiedCallSource)
        for name in[]string{"Wrap", "Twice", "Bare"} {
            let call = NodesOfType[CallExpressionSyntax](tree).Single(
                (c CallExpressionSyntax) -> c.Identifier.Text == name
            )
            let symbol Symbol? = model.GetSymbolInfo(call).Symbol
            // Each call node resolves to its OWN function: the qualified ones
            // must not collapse onto an enclosing call's symbol.
            let function = Assert.IsType[FunctionSymbol](symbol)
            Assert.Equal(name, function.Name)
            Assert.NotEmpty(function.DeclaringSyntaxNodes)
        }
    }

    @Fact
    func GetTypeInfo_AndGetBoundNode_AgreeOnBothCallShapes() {
        let (model, tree) = CreateModel(QualifiedCallSource)
        let qualified = NodesOfType[CallExpressionSyntax](tree).Single(
            (c CallExpressionSyntax) -> c.Identifier.Text == "Wrap"
        )
        let unqualified = NodesOfType[CallExpressionSyntax](tree).Single(
            (c CallExpressionSyntax) -> c.Identifier.Text == "Bare"
        )
        Assert.NotNull(model.GetBoundNode(qualified))
        Assert.NotNull(model.GetBoundNode(unqualified))
        Assert.Equal("int32", model.GetTypeInfo(qualified).Type?.Name)
        Assert.Equal("int32", model.GetTypeInfo(unqualified).Type?.Name)
        // The qualified call node borrows the answer of the accessor that
        // encloses it, and only of that accessor: the accessor's LEFT part is
        // a different node and keeps its own (absent) answer.
        let accessor = NodesOfType[AccessorExpressionSyntax](tree).Single(
            (a AccessorExpressionSyntax) -> object.ReferenceEquals(a.RightPart, qualified)
        )
        Assert.Same(model.GetBoundNode(accessor), model.GetBoundNode(qualified))
        Assert.Null(model.GetBoundNode(accessor.LeftPart))
    }

    @Fact
    func GetBoundNode_DoesNotInventAnAnswerForUnanchoredNodes() {
        // The guard rail for the qualified-call fallback: it is miss-only and
        // shape-specific, so nodes the binder does not anchor stay unanchored.
        let (model, tree) = CreateModel(QualifiedCallSource)
        for node in AllNodes(tree).OfType[TypeClauseSyntax]() {
            Assert.Null(model.GetBoundNode(node))
        }
        let declaration = NodesOfType[FunctionDeclarationSyntax](tree).First(
            (f FunctionDeclarationSyntax) -> f.Identifier.Text == "Use"
        )
        Assert.Null(model.GetBoundNode(declaration.Identifier))
    }

    @Fact
    func GetSemanticModel_CachesPerTree_AndRejectsForeignTrees() {
        let tree = SyntaxTree.Parse(SourceText.From(Source, "app.gs"))
        let compilation = Compilation(tree)
        let foreign = SyntaxTree.Parse(SourceText.From(Source, "foreign.gs"))
        Assert.Same(compilation.GetSemanticModel(tree), compilation.GetSemanticModel(tree))
        Assert.Throws[ArgumentException](
            func() object? {
                return compilation.GetSemanticModel(foreign)
            }
        )
    }

    @Fact
    func GetDeclaredSymbol_OnLocalDeclaration_ReturnsVariableSymbol() {
        let (model, tree) = CreateModel(Source)
        let declaredSymbols = AllNodes(tree)
            .Select((node SyntaxNode) -> model.GetDeclaredSymbol(node))
            .Where((symbol Symbol) -> symbol is VariableSymbol)
            .Cast[VariableSymbol]()
            .ToList()
        Assert.Contains(declaredSymbols, (v VariableSymbol) -> v.Name == "total")
        Assert.Contains(declaredSymbols, (v VariableSymbol) -> v.Name == "left")
    }

    @Fact
    func SyntaxWalker_VisitsEveryNodeDepthFirst() {
        let tree = SyntaxTree.Parse(SourceText.From(Source, "app.gs"))
        let collector = CollectingWalker()
        collector.Visit(tree.Root)
        Assert.Contains(collector.Nodes, (n SyntaxNode) -> n is CallExpressionSyntax)
        Assert.Contains(collector.Nodes, (n SyntaxNode) -> n is FunctionDeclarationSyntax)
        Assert.True(collector.TokenCount > 0)
        // Depth-first: a function declaration is visited before the call inside it.
        let declarationIndex = collector.Nodes.FindIndex((n SyntaxNode) -> n is FunctionDeclarationSyntax)
        let callIndex = collector.Nodes.FindIndex((n SyntaxNode) -> n is CallExpressionSyntax)
        Assert.True(declarationIndex < callIndex)
    }

    private class CollectingWalker : GSharpSyntaxWalker {
        init() {
            Nodes = List[SyntaxNode]()
        }

        prop Nodes List[SyntaxNode] {
            get;
        }

        prop TokenCount int32 {
            get;
            private set;
        }

        override func Visit(node SyntaxNode) {
            if node != nil && !(node is SyntaxToken) {
                Nodes.Add(node)
            }
            base.Visit(node)
        }

        override func VisitToken(token SyntaxToken) {
            TokenCount++
        }
    }

    @Fact
    func MultiTreeSemanticModel_BuildsCompilationPartitionOnce_AndInvalidatesOnReplaceSyntaxTree() {
        let tree0 = SyntaxTree.Parse(SourceText.From(`package Multi
partial class Widget {
    func First() int32 -> 1
}
`, "widget0.gs"))
        let tree1 = SyntaxTree.Parse(SourceText.From(`package Multi
partial class Widget {
    func Second(value int32) int32 -> value + 1
}
`, "widget1.gs"))
        let tree2 = SyntaxTree.Parse(SourceText.From(`package Multi
import System
func Helper(item Widget) int32 -> item.First() + item.Second(2)
`, "helper.gs"))
        let compilation = Compilation(tree0, tree1, tree2)
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        using let measurements = CompilationMeasurements.Start("test")
        let model0 = compilation.GetSemanticModel(tree0)
        let model1 = compilation.GetSemanticModel(tree1)
        let model2 = compilation.GetSemanticModel(tree2)

        let part0 = tree0.Root.DescendantNodes().OfType[StructDeclarationSyntax]().Single()
        let part1 = tree1.Root.DescendantNodes().OfType[StructDeclarationSyntax]().Single()
        let helper = tree2.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Single()
        let paramType = helper.Parameters[0].Type!!

        let widget0 = Assert.IsType[StructSymbol](model0.GetDeclaredSymbol(part0))
        let widget1 = Assert.IsType[StructSymbol](model1.GetDeclaredSymbol(part1))
        Assert.Same(widget0, widget1)
        Assert.Equal("Helper", Assert.IsType[FunctionSymbol](model2.GetDeclaredSymbol(helper)).Name)
        Assert.Same(widget0, model2.GetSymbolInfo(paramType.Identifier).Symbol)
        Assert.Equal(1L, measurements.GetCounter("semantic-model.partition-builds"))

        let bodyOnlyTree2 = SyntaxTree.Parse(SourceText.From(`package Multi
import System
func Helper(item Widget) int32 -> item.First() + item.Second(3)
`, "helper.gs"))
        let bodyOnlySuccessor = compilation.ReplaceSyntaxTree(tree2, bodyOnlyTree2)
        Assert.Same(compilation.GlobalScope, bodyOnlySuccessor.GlobalScope)
        Assert.Empty(bodyOnlySuccessor.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let bodyOnlyModel = bodyOnlySuccessor.GetSemanticModel(bodyOnlyTree2)
        let updatedHelper = bodyOnlyTree2
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Helper")
        let updatedHelperSymbol = Assert.IsType[FunctionSymbol](bodyOnlyModel.GetDeclaredSymbol(updatedHelper))
        Assert.Equal("Helper", updatedHelperSymbol.Name)
        let updatedLiteral = bodyOnlyTree2.Root.DescendantNodes().OfType[LiteralExpressionSyntax]().Single()
        Assert.Equal(TypeSymbol.Int32, bodyOnlyModel.GetTypeInfo(updatedLiteral).Type)
        Assert.Null(model2.GetDeclaredSymbol(updatedHelper))
        Assert.Null(model2.GetTypeInfo(updatedLiteral).Type)
        Assert.Throws[ArgumentException](
            func() object? {
                return compilation.GetSemanticModel(bodyOnlyTree2)
            }
        )
        Assert.Equal(2L, measurements.GetCounter("semantic-model.partition-builds"))

        let structuralTree0 = SyntaxTree.Parse(SourceText.From(`package Multi
partial class Widget {
    func First() int32 -> 2
    func Extra() int32 -> 3
}
`, "widget0.gs"))
        let successor = bodyOnlySuccessor.ReplaceSyntaxTree(tree0, structuralTree0)
        Assert.NotSame(bodyOnlySuccessor.GlobalScope, successor.GlobalScope)
        Assert.Empty(successor.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let updatedExtra = structuralTree0
            .Root
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .Single((f FunctionDeclarationSyntax) -> f.Identifier.Text == "Extra")
        let extraSymbol = Assert.IsType[FunctionSymbol](
            successor.GetSemanticModel(structuralTree0).GetDeclaredSymbol(updatedExtra)
        )
        Assert.Equal("Extra", extraSymbol.Name)
        Assert.Equal(3L, measurements.GetCounter("semantic-model.partition-builds"))
    }

    shared {
        private const Source string = `package App
import System

func Add(left int32, right int32) int32 {
    return left + right
}

func Main() {
    var total = Add(1, 2)
    Console.WriteLine(total)
}
`

        /// A qualified call and an unqualified call to the same functions, so one
        /// model answers both shapes. G# splits `Form.Wrap(x)` across an
        /// (cref:AccessorExpressionSyntax) (which the binder anchors) and a
        /// nested (cref:CallExpressionSyntax) (which it does not); Roslyn
        /// has a single `InvocationExpressionSyntax` for both shapes, so an
        /// analyzer that walks for call nodes must get the same answer either way
        /// (issue #3822).
        private const QualifiedCallSource string = `package App

class Form {
    shared {
        func Wrap(value int32) int32 {
            return value + 1
        }

        func Twice(value int32) int32 {
            return value * 2
        }
    }
}

func Bare(value int32) int32 {
    return value
}

func Use(value int32) int32 {
    return Form.Twice(Form.Wrap(Bare(value)))
}
`

        private func CreateModel(source string)(Model SemanticModel, Tree SyntaxTree) {
            let tree = SyntaxTree.Parse(SourceText.From(source, "app.gs"))
            let compilation = Compilation(tree)
            Assert.Empty(compilation.GlobalScope.Diagnostics.Where((d Diagnostic) -> d.IsError))
            Assert.Empty(compilation.BoundProgram.Diagnostics.Where((d Diagnostic) -> d.IsError))
            return (compilation.GetSemanticModel(tree), tree)
        }

        private func NodesOfType[T SyntaxNode](tree SyntaxTree) IEnumerable[T] {
            let collector = CollectingWalker()
            collector.Visit(tree.Root)
            return collector.Nodes.OfType[T]()
        }

        private func AllNodes(tree SyntaxTree) sequence[SyntaxNode] {
            let pending = Stack[SyntaxNode]()
            pending.Push(tree.Root)
            while pending.Count > 0 {
                let node = pending.Pop()
                yield node
                for child in node.GetChildren() {
                    pending.Push(child)
                }
            }
        }
    }
}
