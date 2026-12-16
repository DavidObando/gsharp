// <copyright file="Issue5289ParentIndexTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Linq
import System.Threading.Tasks
import Xunit

/// Issue #5289: verifies SyntaxTree parent lookup across shallow span search, deep iterative
/// fallback, lazy full-tree indexing, concurrent queries, and parent-index avoidance in hot
/// compiler binding and SemanticModel index paths.
open class Issue5289ParentIndexTests {
    @Fact
    func Parent_MatchesChildWalkOracle_AcrossSpanLookupAndFullIndex_IncludingDeepTree() {
        let openParens = string.Join("", Enumerable.Repeat("(", 80))
        let closeParens = string.Join("", Enumerable.Repeat(")", 80))
        let source = "package P\nfunc Deep(x int32) int32 { return " + openParens + "x + 1" + closeParens + " }\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "deep.gs"))
        let expected = BuildExpectedParents(tree.Root)
        Assert.True(expected.Count > 150, "expected deep tree with >150 entries, got ${expected.Count}")

        using let measurements = CompilationMeasurements.Start("issue5289-deep")
        Assert.Null(tree.Root.Parent)
        Assert.Null(tree.GetParent(tree.Root))
        Assert.Empty(tree.Root.Ancestors())

        let deepLiteral = tree.Root.DescendantNodes().OfType[LiteralExpressionSyntax]().Single()
        let deepToken SyntaxNode = deepLiteral.LiteralToken
        // First 16 lookups use the zero-allocation span-guided search (and iterative fallback past depth 64).
        Assert.Same(expected[cast[SyntaxNode](deepLiteral)], deepLiteral.Parent)
        Assert.Same(expected[deepToken], deepToken.Parent)
        Assert.Equal(0L, measurements.GetCounter("syntax.parent-index-builds"))

        let deepFunc = deepLiteral.FirstAncestorOrSelf[FunctionDeclarationSyntax]()
        Assert.NotNull(deepFunc)
        Assert.Equal("Deep", deepFunc.Identifier.ValueText)
        // Walking >80 ancestors builds the full parent index once.
        Assert.Equal(1L, measurements.GetCounter("syntax.parent-index-builds"))

        // Every node and token in the tree must agree with the child-walk oracle without rebuilding.
        for pair in expected {
            Assert.Same(pair.Value, pair.Key.Parent)
        }
        Assert.Equal(1L, measurements.GetCounter("syntax.parent-index-builds"))
    }

    @Fact
    func Parent_ConcurrentReads_MatchOracleWithoutError() {
        let source = `package P

class Box {
    var Value int32

    init(value int32) {
        Value = value
    }

    func Compute(a int32, b int32) int32 {
        var total = Value
        for var i = 0; i < a; i++ {
            total += b + i
        }
        return total
    }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "concurrent.gs"))
        let expected = BuildExpectedParents(tree.Root)
        let nodes = expected.Keys.ToArray()
        Assert.NotEmpty(nodes)

        let tasks = [8]Task
        for var t = 0; t < tasks.Length; t++ {
            let worker = t
            tasks[t] = Task.Run(
                () -> {
                    for var i = 0; i < nodes.Length; i++ {
                        let node = nodes[(i + worker * 7) % nodes.Length]
                        Assert.Same(expected[node], node.Parent)
                    }
                    let method = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Single()
                    for stmt in method.Body!!.Statements {
                        Assert.Same(method, stmt.FirstAncestorOrSelf[FunctionDeclarationSyntax]())
                    }
                }
            )
        }
        Task.WaitAll(tasks)
    }

    @Fact
    func Compilation_AndSemanticModel_TriggerZeroParentIndexBuilds_ForRichProgram() {
        let sourceA = `package P

import System
import System.Collections.Generic

enum Color {
    Red,
    Green,
    Blue
}

class Helper {
    shared {
        func Make(v int32, tag string = "ok") int32 -> LocalScale(v)

        func LocalScale(v int32) int32 -> v * 2
    }
}

func (c Color) Label() string -> switch c {
    case Color.Red: "r"
    case Color.Green: "g"
    default: "b"
}
`
        let sourceB = `package P

import System
import System.Collections.Generic

class Runner {
    var Count int32

    func Run(input object?, items List[int32], pairs List[(int32, int32)], flag bool) int32 {
        var acc = Helper.Make(v: (3), tag: "run")
        acc += Color.Red.Label().Length
        let arr = []int32{1, 2, 3}
        arr[0] += acc
        let mapper = (n int32) -> n + 1
        acc += mapper(arr[0])

        if input is string s && s.Length > 0 {
            acc += s.Length
        } else if input is int32 n {
            acc += if n is > 0 { n } else { 0 }
        }
        let ternary = input is string t ? t.Length : 0
        acc += ternary

        for item in items {
            acc += item
        }
        for (a, b) in pairs {
            acc += a + b
        }
        var k = 0
        while k < 3 {
            k++
            acc += k
        }
        try {
            acc += items.Count
        } catch (ex Exception) when flag {
            acc += ex.Message.Length
        }
        Count = acc
        return acc
    }
}
`
        let treeA = SyntaxTree.Parse(SourceText.From(sourceA, "a.gs"))
        let treeB = SyntaxTree.Parse(SourceText.From(sourceB, "b.gs"))

        using let measurements = CompilationMeasurements.Start("issue5289-compile")
        let compilation = Compilation(treeA, treeB)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Empty(errors)

        let modelA = compilation.GetSemanticModel(treeA)
        let modelB = compilation.GetSemanticModel(treeB)
        let runDecl = treeB.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Single()
        Assert.NotNull(modelB.GetDeclaredSymbol(runDecl))
        let enumDecl = treeA.Root.DescendantNodes().OfType[EnumDeclarationSyntax]().Single()
        Assert.NotNull(modelA.GetDeclaredSymbol(enumDecl))

        Assert.Equal(0L, measurements.GetCounter("syntax.parent-index-builds"))
    }

    @Fact
    func FailedCallArguments_AndStaticQualifiers_PreserveSemanticModelAnswers() {
        let source = `package P

enum Color {
    Red
}

class Box {
    shared {
        func Make(a int32) int32 -> a
    }
}

func Test(x int32, y int32) {
    let c = Color.Red
    let ok = Box.Make(1)
    let bad = Box.Make(a: (x), a: y)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "failed.gs"))
        let compilation = Compilation(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.NotEmpty(errors)

        let model = compilation.GetSemanticModel(tree)
        let xName = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "x")
        let yName = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "y")
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(xName).Type)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(yName).Type)

        let redName = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "Red")
        Assert.IsType[EnumMemberSymbol](model.GetSymbolInfo(redName).Symbol)

        let boxNames = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Where((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "Box")
            .ToArray()
        Assert.Equal(2, boxNames.Length)
        Assert.All(boxNames, (n NameExpressionSyntax) -> Assert.IsType[StructSymbol](model.GetSymbolInfo(n).Symbol))
    }

    @Fact
    func FailedBaseClassCall_PreservesArgumentSymbolsAndTypesInSemanticModel() {
        let source = `package P

open class Base {
    open func M(a int32) int32 -> a
}

class Derived : Base {
    override func M(a int32) int32 {
        let _ = base.M(a, a)
        return a
    }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "base_call.gs"))
        let compilation = Compilation(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.NotEmpty(errors)

        let model = compilation.GetSemanticModel(tree)
        let baseCall = tree.Root.DescendantNodes().OfType[BaseClassCallExpressionSyntax]().Single()
        let argNames = baseCall.Call.Arguments.OfType[NameExpressionSyntax]().ToArray()
        Assert.Equal(2, argNames.Length)
        for arg in argNames {
            let param = Assert.IsType[ParameterSymbol](model.GetSymbolInfo(arg).Symbol)
            Assert.Equal("a", param.Name)
            Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(arg).Type)
        }
    }

    @Fact
    func FailedStaticCallFollowedByMemberAccess_PreservesArgumentSymbolsAndTypesInSemanticModel() {
        let source = `package P

class Box {
    shared {
        func Make(a int32) string -> ""
    }
}

func Run(x int32) {
    let _ = Box.Make(x, x).Length
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "static_chain.gs"))
        let compilation = Compilation(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.NotEmpty(errors)

        let model = compilation.GetSemanticModel(tree)
        let xArgs = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Where((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "x")
            .ToArray()
        Assert.Equal(2, xArgs.Length)
        for arg in xArgs {
            let param = Assert.IsType[ParameterSymbol](model.GetSymbolInfo(arg).Symbol)
            Assert.Equal("x", param.Name)
            Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(arg).Type)
        }
    }

    @Fact
    func EarlyExitPatternVariable_InBlockExpression_DoesNotLeakAfterBlockEnds() {
        let source = `package P

func Run(input object?) int32 {
    let inner = {
        if !(input is string s) {
            return 0
        }
        s.Length
    }
    let after = inner
    return after
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "block_expr_pattern.gs"))
        let compilation = Compilation(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Empty(errors)

        let model = compilation.GetSemanticModel(tree)
        let insidePos = source.IndexOf("s.Length", StringComparison.Ordinal)
        Assert.True(insidePos > 0)
        Assert.Contains(model.LookupSymbols(insidePos), (sym Symbol) -> sym.Name == "s")

        let afterPos = source.IndexOf("let after = inner", StringComparison.Ordinal)
        Assert.True(afterPos > insidePos)
        Assert.DoesNotContain(model.LookupSymbols(afterPos), (sym Symbol) -> sym.Name == "s")
    }

    @Fact
    func EarlyExitPatternVariable_InMergedTopLevelFiles_IsVisibleAfterGuardInSecondFile() {
        let source1 = "let first = 1\n"
        let source2 = `let x object? = "hi"
if !(x is string s) {
    return
}
let n = s.Length
`
        let tree1 = SyntaxTree.Parse(SourceText.From(source1, "first.gs"))
        let tree2 = SyntaxTree.Parse(SourceText.From(source2, "second.gs"))

        using let measurements = CompilationMeasurements.Start("issue5289-merged-tls")
        let compilation = Compilation(tree1, tree2)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Empty(errors)

        let model2 = compilation.GetSemanticModel(tree2)
        Assert.Equal(0L, measurements.GetCounter("syntax.parent-index-builds"))
        let pos = source2.IndexOf("s.Length", StringComparison.Ordinal)
        Assert.True(pos > 0)
        Assert.Contains(model2.LookupSymbols(pos), (sym Symbol) -> sym.Name == "s")
    }

    private func BuildExpectedParents(root SyntaxNode) Dictionary[SyntaxNode, SyntaxNode] {
        let expected = Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance)
        let pending = Stack[SyntaxNode]()
        pending.Push(root)
        while pending.Count > 0 {
            let current = pending.Pop()
            let count = current.ChildCount
            for var i = 0; i < count; i++ {
                let child = current.GetChild(i)
                expected[child] = current
                if !(child is SyntaxToken) {
                    pending.Push(child)
                }
            }
        }
        return expected
    }
}
