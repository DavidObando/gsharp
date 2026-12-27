// <copyright file="Issue6190FailedConversionOperandTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6190: the operand of a failed implicit conversion keeps its symbol and type in the
/// semantic model without changing diagnostics or emitting an image.
open class Issue6190FailedConversionOperandTests {
    @Theory
    @InlineData(`let f = () -> { Console.WriteLine(value)
return nil }`)
    @InlineData(`let f object = () -> { Console.WriteLine(value)
return nil }`)
    @InlineData(`let f () -> object = () -> () -> { Console.WriteLine(value)
return nil }`)
    @InlineData(`func T(f () -> object) {}
T(() -> () -> { Console.WriteLine(value)
return nil })`)
    func NilLambdaDiagnosticKeepsTheBodyInTheSemanticModel(statement string) {
        let source = "import System\nlet value = 1\n" + statement
        let tree = SyntaxTree.Parse(SourceText.From(source, "open_nil_lambda.gs"))
        using let compilation = Compilation(tree)
        let error = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        Assert.Equal("GS0362", error.Id)
        let reference = Assert.Single(Names(tree, "value"))
        let symbol = Assert.IsAssignableFrom[VariableSymbol](
            compilation.GetSemanticModel(tree).GetSymbolInfo(reference).Symbol
        )
        Assert.Equal("value", symbol.Name)
    }

    @Fact
    func OriginalRepro_OperandsAnswerSymbolAndType_WithUnchangedDiagnosticsAndNoEmit() {
        let source = `package P

import System

func F(d Func[int32, int32], l (int32) -> int32) {
    let y int32 = d
    let k = l(d)
    let s = l("s")
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6190_repro.gs"))
        let compilation = Compilation(tree)
        let diagnosticsBefore = RenderErrors(source, compilation)
        Assert.Equal(
            []string{
                "GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "GS0155 \"s\": Cannot convert type 'string' to 'int32'."
            },
            diagnosticsBefore
        )

        let model = compilation.GetSemanticModel(tree)
        let ds = Names(tree, "d")
        Assert.Equal(2, ds.Length)
        for reference in ds {
            let parameter = Assert.IsType[ParameterSymbol](model.GetSymbolInfo(reference).Symbol)
            Assert.Equal("d", parameter.Name)
            Assert.Equal("System.Func[int32, int32]", model.GetTypeInfo(reference).Type?.ToString())
        }

        let stringLiteral = tree
            .Root
            .DescendantNodes()
            .OfType[LiteralExpressionSyntax]()
            .Single((lit LiteralExpressionSyntax) -> lit.LiteralToken.Text == "\"s\"")
        Assert.Same(TypeSymbol.String, model.GetTypeInfo(stringLiteral).Type)

        // Callees and calls stay intact.
        let calls = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((c CallExpressionSyntax) -> c.Identifier.ValueText == "l")
            .ToArray()
        Assert.Equal(2, calls.Length)
        for call in calls {
            let callee = Assert.IsType[ParameterSymbol](model.GetSymbolInfo(call.Identifier).Symbol)
            Assert.Equal("l", callee.Name)
            Assert.Equal("(int32) -> int32", model.GetTypeInfo(call.Identifier).Type?.ToString())
            Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(call).Type)
        }

        // Semantic model construction does not change diagnostics, and invalid source emits no image.
        Assert.Equal(diagnosticsBefore, RenderErrors(source, compilation))
        let peStream = MemoryStream()
        let emitResult = compilation.Emit(peStream)
        Assert.False(emitResult.Success)
        Assert.Equal(0, peStream.Length)
    }

    @Fact
    func NamedFunctionCallAndValidConversionControls_AreUnchanged() {
        let source = `package P

import System

func Use(v int32) int32 -> v

func F(d Func[int32, int32], l (int32) -> int32, n int32) {
    let bad = Use(d)
    let ok1 int64 = n
    let ok2 = l(n)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6190_controls.gs"))
        let compilation = Compilation(tree)
        let errors = RenderErrors(source, compilation)
        Assert.Equal(
            []string{
                "GS0154 d: Parameter 'v' requires a value of type 'int32' but was given a value of type 'System.Func[int32, int32]'."
            },
            errors
        )

        let model = compilation.GetSemanticModel(tree)
        let dRef = Assert.Single(Names(tree, "d"))
        let dParam = Assert.IsType[ParameterSymbol](model.GetSymbolInfo(dRef).Symbol)
        Assert.Equal("d", dParam.Name)
        Assert.Equal("System.Func[int32, int32]", model.GetTypeInfo(dRef).Type?.ToString())

        let nRefs = Names(tree, "n")
        Assert.Equal(2, nRefs.Length)
        for nRef in nRefs {
            let nParam = Assert.IsType[ParameterSymbol](model.GetSymbolInfo(nRef).Symbol)
            Assert.Equal("n", nParam.Name)
            Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(nRef).Type)
        }
    }

    @Fact
    func SiblingConversionFailurePaths_PreserveOperandSymbolAndType() {
        let source = `package P

import System
import System.Collections.Generic

delegate NamedDel(v int32) int32;
delegate RefDel(ref v int32) int32;

struct Src {
    var X string = ""
}

struct Dst {
    var X int32 = 0
}

func TakeRef(ref v int32) { }

func TakeList(items List[string]) { }

func Use(v int32) int32 -> v

func F(
    d Func[int32, int32],
    l (int32) -> int32,
    nd NamedDel,
    xs []int32,
    sp Span[int32],
    src Src,
    nullableItems List[string?],
    s string
) {
    var sVar = s
    let a = nd(d)
    let b = (l)(d)
    let c = d(d)
    let sliceBad []string = xs
    let spanBox object = sp
    let refDelBad RefDel = l
    let projBad Dst = src
    TakeRef(&sVar)
    TakeRef(d)
    let mgBad (string) -> int32 = Use
    let mgNonDel int32 = Use
    let listBad List[string] = nullableItems
    TakeList(nullableItems)
    let targetList = List[string]()
    targetList.AddRange(nullableItems)
    let lambdaTuple () -> (int32, int32) = () -> d
    let castBad = cast[int32](d)
    var outVar = s
    let _ = int32.TryParse("1", out outVar)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6190_siblings.gs"))
        let compilation = Compilation(tree)
        let diagnosticsBefore = RenderErrorsWithLines(tree, compilation)
        Assert.Equal(
            []string{
                "L34 GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "L35 GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "L36 GS0131 d: 'd' is not a function.",
                "L37 GS0155 xs: Cannot convert type '[]int32' to '[]string'.",
                "L38 GS0219 sp: By-ref-like type 'System.Span[int32]' is a `ref struct` and cannot be boxed or converted to the reference type 'object'.",
                "L39 GS0155 l: Cannot convert type '(int32) -> int32' to 'RefDel'.",
                "L40 GS0490 src: Cannot project type 'Src' to 'Dst': Source member 'X' of type 'string' is not implicitly convertible to 'int32'.",
                "L41 GS0154 &sVar: Parameter 'v' requires a value of type 'int32' but was given a value of type 'string'.",
                "L42 GS0235 d: Argument 1 (parameter 'v') passes with ref-kind 'none' but the parameter is declared 'ref'.",
                "L43 GS0155 Use: Cannot convert type '(int32) -> int32' to '(string) -> int32'.",
                "L44 GS0582 Use: The user method group 'Use' cannot be used as a value without a target delegate type. Invoke it with '(...)' or convert it to a delegate.",
                "L45 GS0155 nullableItems: Cannot convert type 'System.Collections.Generic.List[string?]' to 'System.Collections.Generic.List[string]'. 'List' is invariant in its type argument's nullability, and inner values of 'System.Collections.Generic.List[string?]' may be 'nil'. Declare the source as 'System.Collections.Generic.List[string]', copy into a new 'System.Collections.Generic.List[string]', or accept 'System.Collections.Generic.List[string?]'.",
                "L46 GS0154 nullableItems: Parameter 'items' requires a value of type 'System.Collections.Generic.List[string]' but was given a value of type 'System.Collections.Generic.List[string?]'. 'List' is invariant in its type argument's nullability, and inner values of 'System.Collections.Generic.List[string?]' may be 'nil'. Declare the source as 'System.Collections.Generic.List[string]', copy into a new 'System.Collections.Generic.List[string]', or accept 'System.Collections.Generic.List[string?]'.",
                "L48 GS0154 nullableItems: Parameter 'collection' requires a value of type 'System.Collections.Generic.IEnumerable[string]' but was given a value of type 'System.Collections.Generic.List[string?]'.",
                "L49 GS0155 d: Cannot convert type 'System.Func[int32, int32]' to '(int32, int32)'.",
                "L50 GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "L52 GS0154 out outVar: Parameter 'result' requires a value of type 'int32' but was given a value of type 'string'."
            },
            diagnosticsBefore
        )

        let model = compilation.GetSemanticModel(tree)

        // Native slice incompatible elements: `xs` in `let sliceBad []string = xs`
        let xsRef = Assert.Single(Names(tree, "xs"))
        Assert.Equal("xs", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(xsRef).Symbol).Name)
        Assert.Equal("[]int32", model.GetTypeInfo(xsRef).Type?.ToString())

        // By-ref-like boxing: `sp` in `let spanBox object = sp`
        let spRef = Assert.Single(Names(tree, "sp"))
        Assert.Equal("sp", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(spRef).Symbol).Name)
        Assert.Equal("System.Span[int32]", model.GetTypeInfo(spRef).Type?.ToString())

        // Delegate parameter ref-kind mismatch: `l` in `let refDelBad RefDel = l`
        let lRefs = Names(tree, "l")
        Assert.Equal(2, lRefs.Length)
        for lRef in lRefs {
            Assert.Equal("l", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(lRef).Symbol).Name)
            Assert.Equal("(int32) -> int32", model.GetTypeInfo(lRef).Type?.ToString())
        }

        // Structural projection failure: `src` in `let projBad Dst = src`
        let srcRef = Assert.Single(Names(tree, "src"))
        Assert.Equal("src", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(srcRef).Symbol).Name)
        Assert.Equal("Src", model.GetTypeInfo(srcRef).Type?.ToString())

        // By-ref storage mismatch and plain value at ref parameter: `sVar` in `TakeRef(&sVar)` and `d` in `TakeRef(d)`
        let sVarRef = Assert.Single(Names(tree, "sVar"))
        Assert.Equal("sVar", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(sVarRef).Symbol).Name)
        Assert.Same(TypeSymbol.String, model.GetTypeInfo(sVarRef).Type)

        // All `d` operand references: nd(d), (l)(d), d(d), TakeRef(d), () -> d, and cast[int32](d)
        let dRefs = Names(tree, "d")
        Assert.Equal(6, dRefs.Length)
        for dRef in dRefs {
            Assert.Equal("d", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(dRef).Symbol).Name)
            Assert.Equal("System.Func[int32, int32]", model.GetTypeInfo(dRef).Type?.ToString())
        }
        let dCall = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((call CallExpressionSyntax) -> call.Identifier.ValueText == "d")
        Assert.Equal("d", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(dCall.Identifier).Symbol).Name)
        Assert.Equal("System.Func[int32, int32]", model.GetTypeInfo(dCall.Identifier).Type?.ToString())

        // Method group conversion failures: `Use` in `let mgBad (string) -> int32 = Use` and `let mgNonDel int32 = Use`
        let useRefs = Names(tree, "Use")
        Assert.Equal(2, useRefs.Length)
        for useRef in useRefs {
            Assert.Equal("Use", Assert.IsType[FunctionSymbol](model.GetSymbolInfo(useRef).Symbol).Name)
        }

        // Container inner-nullability mismatch: `nullableItems` in assignment, source call, and imported CLR call
        let listRefs = Names(tree, "nullableItems")
        Assert.Equal(3, listRefs.Length)
        for listRef in listRefs {
            Assert.Equal("nullableItems", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(listRef).Symbol).Name)
            Assert.Equal("System.Collections.Generic.List[string?]", model.GetTypeInfo(listRef).Type?.ToString())
        }

        // Imported CLR by-ref storage mismatch: `outVar` in `int32.TryParse("1", out outVar)`
        let outVarRef = Assert.Single(Names(tree, "outVar"))
        Assert.Equal("outVar", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(outVarRef).Symbol).Name)
        Assert.Same(TypeSymbol.String, model.GetTypeInfo(outVarRef).Type)

        // Semantic model construction does not change diagnostics, and invalid source emits no image.
        Assert.Equal(diagnosticsBefore, RenderErrorsWithLines(tree, compilation))
        let peStream = MemoryStream()
        Assert.False(compilation.Emit(peStream).Success)
        Assert.Equal(0, peStream.Length)
    }

    @Fact
    func DirectStatementAndExpressionConversionFailures_PreserveOperands() {
        let source = `package P

import System

func RefBad(ref s string) ref int32 {
    return ref s
}

func F(s string, optObj object?, flag bool) {
    var sVar = s
    var ref r int32 = sVar
    if flag {
        throw s
    }
    let te = flag ? 1 : throw s
    lock optObj { }
    try {
    } catch (e Exception) when s { /* This handler leaves the tested state unchanged. */
    }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6190_direct.gs"))
        let compilation = Compilation(tree)
        let diagnosticsBefore = RenderErrors(source, compilation)
        Assert.Equal(
            []string{
                "GS0155 s: Cannot convert type 'string' to 'int32'.",
                "GS0155 sVar: Cannot convert type 'string' to 'int32'.",
                "GS0155 s: Cannot convert type 'string' to 'System.Exception'.",
                "GS0155 s: Cannot convert type 'string' to 'System.Exception'.",
                "GS0155 optObj: Cannot convert type 'object?' to 'object'.",
                "GS0155 s: Cannot convert type 'string' to 'bool'."
            },
            diagnosticsBefore
        )

        let model = compilation.GetSemanticModel(tree)
        let sRefs = Names(tree, "s")
        Assert.Equal(5, sRefs.Length)
        for sRef in sRefs {
            Assert.Equal("s", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(sRef).Symbol).Name)
            Assert.Same(TypeSymbol.String, model.GetTypeInfo(sRef).Type)
        }

        let sVarRef = Assert.Single(Names(tree, "sVar"))
        Assert.Equal("sVar", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(sVarRef).Symbol).Name)
        Assert.Same(TypeSymbol.String, model.GetTypeInfo(sVarRef).Type)

        let optObjRef = Assert.Single(Names(tree, "optObj"))
        Assert.Equal("optObj", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(optObjRef).Symbol).Name)
        Assert.Equal("object?", model.GetTypeInfo(optObjRef).Type?.ToString())

        Assert.Equal(diagnosticsBefore, RenderErrors(source, compilation))
        let peStream = MemoryStream()
        Assert.False(compilation.Emit(peStream).Success)
        Assert.Equal(0, peStream.Length)
    }

    @Fact
    func InvalidCatchFilter_PreservesOperandAndUnfilteredCatchReachabilityGS0573() {
        let source = `package P

import System

func F(s string, flag bool) {
    try {
    } catch (e Exception) when 1 { /* This handler leaves the tested state unchanged. */
    } catch (e FormatException) { /* This handler leaves the tested state unchanged. */
    }
    try {
    } catch (e Exception) when s { /* This handler leaves the tested state unchanged. */
    } catch (e Exception) { /* This handler leaves the tested state unchanged. */
    }
    try {
    } catch (e Exception) when flag { /* This handler leaves the tested state unchanged. */
    } catch (e FormatException) { /* This handler leaves the tested state unchanged. */
    }
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6190_catch_reachability.gs"))
        let compilation = Compilation(tree)
        let diagnosticsBefore = RenderErrors(source, compilation)
        Assert.Equal(
            []string{
                "GS0155 1: Cannot convert type 'int32' to 'bool'.",
                "GS0573 FormatException: This 'catch' clause is unreachable: an earlier clause catches 'System.Exception', which already covers 'System.FormatException'. Reorder the clauses so the more specific one comes first, or give this one a 'when' filter.",
                "GS0155 s: Cannot convert type 'string' to 'bool'.",
                "GS0573 Exception: This 'catch' clause is unreachable: an earlier clause catches 'System.Exception', which already covers 'System.Exception'. Reorder the clauses so the more specific one comes first, or give this one a 'when' filter."
            },
            diagnosticsBefore
        )

        let model = compilation.GetSemanticModel(tree)
        let oneLiteral = tree
            .Root
            .DescendantNodes()
            .OfType[LiteralExpressionSyntax]()
            .Single((lit LiteralExpressionSyntax) -> lit.LiteralToken.Text == "1")
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(oneLiteral).Type)

        let sRef = Assert.Single(Names(tree, "s"))
        Assert.Equal("s", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(sRef).Symbol).Name)
        Assert.Same(TypeSymbol.String, model.GetTypeInfo(sRef).Type)

        let flagRef = Assert.Single(Names(tree, "flag"))
        Assert.Equal("flag", Assert.IsType[ParameterSymbol](model.GetSymbolInfo(flagRef).Symbol).Name)
        Assert.Same(TypeSymbol.Bool, model.GetTypeInfo(flagRef).Type)

        Assert.Equal(diagnosticsBefore, RenderErrors(source, compilation))
        let peStream = MemoryStream()
        Assert.False(compilation.Emit(peStream).Success)
        Assert.Equal(0, peStream.Length)
    }

    @Fact
    func InvalidCatchFilter_InAsyncRefStructFunction_PreservesReachabilityAndAvoidsSpuriousGS0219() {
        let invalidFilterSource = `package P

import System
import System.Threading.Tasks

async func F(arr []int32) Task[int32] {
    var s ReadOnlySpan[int32] = arr
    try {
        await Task.Yield()
    } catch (e Exception) when 1 { /* This handler leaves the tested state unchanged. */
    } catch (e FormatException) {
        return s.Length
    }
    return 0
}
`
        let invalidTree = SyntaxTree.Parse(SourceText.From(invalidFilterSource, "issue6190_async_invalid_filter.gs"))
        let invalidCompilation = Compilation(invalidTree)
        let invalidErrors = RenderErrors(invalidFilterSource, invalidCompilation)
        Assert.Equal(
            []string{
                "GS0155 1: Cannot convert type 'int32' to 'bool'.",
                "GS0573 FormatException: This 'catch' clause is unreachable: an earlier clause catches 'System.Exception', which already covers 'System.FormatException'. Reorder the clauses so the more specific one comes first, or give this one a 'when' filter."
            },
            invalidErrors
        )
        let invalidModel = invalidCompilation.GetSemanticModel(invalidTree)
        let oneLiteral = invalidTree
            .Root
            .DescendantNodes()
            .OfType[LiteralExpressionSyntax]()
            .Single((lit LiteralExpressionSyntax) -> lit.LiteralToken.Text == "1")
        Assert.Same(TypeSymbol.Int32, invalidModel.GetTypeInfo(oneLiteral).Type)
        Assert.Equal(invalidErrors, RenderErrors(invalidFilterSource, invalidCompilation))
        let peStream = MemoryStream()
        Assert.False(invalidCompilation.Emit(peStream).Success)
        Assert.Equal(0, peStream.Length)

        // Control: a valid `when flag` filter leaves the second catch reachable, so `s` across `await` reports GS0219.
        let validFilterSource = `package P

import System
import System.Threading.Tasks

async func F(arr []int32, flag bool) Task[int32] {
    var s ReadOnlySpan[int32] = arr
    try {
        await Task.Yield()
    } catch (e Exception) when flag { /* This handler leaves the tested state unchanged. */
    } catch (e FormatException) {
        return s.Length
    }
    return 0
}
`
        let validTree = SyntaxTree.Parse(SourceText.From(validFilterSource, "issue6190_async_valid_filter.gs"))
        let validCompilation = Compilation(validTree)
        Assert.Equal(
            []string{
                "L7 GS0219 s: By-ref-like type 'System.ReadOnlySpan[int32]' is a `ref struct` and cannot be declared as a local in an async function and remain live across an 'await' suspension point (variable 's'); restructure the code so its value is no longer needed after the 'await'."
            },
            RenderErrorsWithLines(validTree, validCompilation)
        )
    }

    @Fact
    func CodeFixProviders_RespectRecoveredOperandTypesWithoutInvalidFixes() {
        let source = `package P

import System

class C {
    var Xs []int32 = []int32{}
}

struct S {
    var V int32
}

func Make() C -> C()

func GetBox() C? -> nil

func F(d Func[int32, int32], l (int32) -> int32, n int64) {
    let y int32 = d
    let k = l(d)
    let s = l("s")
    let m int32 = n
    let sliceBad []string = GetBox().Xs
    let badNewClass int32 = new C()
    let badNewStruct int32 = new S(1)
    let badNewCall int32 = new Make()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6190_codefix.gs"))
        let compilation = Compilation(tree)
        let service = CodeFixService(CodeFixRegistry.CreateDefault())

        Assert.Equal(
            []string{
                "L18 GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "L19 GS0155 d: Cannot convert type 'System.Func[int32, int32]' to 'int32'.",
                "L20 GS0155 \"s\": Cannot convert type 'string' to 'int32'.",
                "L21 GS0156 n: Cannot convert type 'int64' to 'int32'. An explicit conversion exists (are you missing a cast?)",
                "L22 GS0158 Xs: Cannot access member Xs because receiver 'GetBox()' may be nil. Use '?.' for null-safe access, '!!' to assert non-nil, or narrow it with 'if let' or a nil check.",
                "L23 GS0125 new: Variable 'new' doesn't exist.",
                "L24 GS0125 new: Variable 'new' doesn't exist.",
                "L24 GS0155 1: Cannot convert type 'int32' to 'S'.",
                "L25 GS0125 new: Variable 'new' doesn't exist."
            },
            RenderErrorsWithLines(tree, compilation)
        )

        // Non-nullable GS0155 conversions must not receive fixes.
        let gs0155s = compilation.GetDiagnostics().Where((diag Diagnostic) -> diag.Id == "GS0155").ToArray()
        Assert.Equal(4, gs0155s.Length)
        for diag in gs0155s {
            Assert.Empty(service.GetFixes(compilation, diag))
        }

        // GS0156 numeric conversion fix remains intact.
        let gs0156 = Assert.Single(compilation.GetDiagnostics().Where((diag Diagnostic) -> diag.Id == "GS0156"))
        let numFix = Assert.Single(service.GetFixes(compilation, gs0156))
        Assert.Equal("Convert to 'int32'", numFix.Title)
        Assert.Contains("let m int32 = checked(cast[int32](n))", Assert.Single(service.Apply(numFix)).Text.ToString())

        // GS0158 inside a failed slice conversion on a non-name receiver gets '?.' only when the
        // failed conversion retains its operand in the semantic model.
        let gs0158 = Assert.Single(compilation.GetDiagnostics().Where((diag Diagnostic) -> diag.Id == "GS0158"))
        let nullFix = Assert.Single(
            service
                .GetFixes(compilation, gs0158)
                .Where((f CodeFix) -> f.ProviderId == "GSharp.CodeFixes.NullConditionalAccess")
        )
        Assert.Contains("let sliceBad []string = GetBox()?.Xs", Assert.Single(service.Apply(nullFix)).Text.ToString())

        // DropNew fixes only `new C()`, and declines `new S(1)` and `new Make()` even when outer conversion fails.
        let gs0125s = compilation.GetDiagnostics().Where((diag Diagnostic) -> diag.Id == "GS0125").ToArray()
        Assert.Equal(3, gs0125s.Length)
        let dropNewFixes = gs0125s.SelectMany((diag Diagnostic) -> service.GetFixes(compilation, diag)).ToArray()
        let dropFix = Assert.Single(dropNewFixes)
        Assert.Equal("Remove 'new'", dropFix.Title)
        Assert.Contains("let badNewClass int32 = C()", Assert.Single(service.Apply(dropFix)).Text.ToString())
    }

    shared {
        private func RenderErrorsWithLines(tree SyntaxTree, compilation Compilation) []string {
            let text = tree.Text
            return compilation
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .Select(
                    (d Diagnostic) -> "L" +
                        (text.GetLineIndex(d.Location.Span.Start) + 1).ToString() +
                        " " +
                        d.Id +
                        " " +
                        text.ToString(d.Location.Span) +
                        ": " +
                        d.Message
                )
                .ToArray()
        }

        private func RenderErrors(source string, compilation Compilation) []string -> compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .Select(
                (d Diagnostic) -> d.Id +
                    " " +
                    source.Substring(d.Location.Span.Start, d.Location.Span.Length) +
                    ": " +
                    d.Message
            )
            .ToArray()

        private func Names(tree SyntaxTree, name string) []NameExpressionSyntax -> tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == name)
            .ToArray()
    }
}
