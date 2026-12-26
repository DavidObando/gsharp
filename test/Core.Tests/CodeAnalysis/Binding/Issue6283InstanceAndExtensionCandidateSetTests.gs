// <copyright file="Issue6283InstanceAndExtensionCandidateSetTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6283: extension methods whose receiver type matches participate in overload resolution
/// alongside instance methods and callable members on source classes, structs, interfaces, and
/// constrained type parameters, while applicable instance members keep precedence.
open class Issue6283InstanceAndExtensionCandidateSetTests {
    @Fact
    func SourceClassAndStructInstanceMethod_ConsidersSamePackageExtension() {
        const source = `package P

class C {
    init() {}
    func M(x int32) int32 -> x + 1
}

struct S {
    var V int32
    func M(x int32) int32 -> x + V
}

func (c C) M[T](x T) T -> x
func (s S) M[T](x T) T -> x

func Main() {
    let c = C()
    let ci int32 = c.M(1)
    let cs string = c.M("a")
    let cg int32 = c.M[int32](1)

    let s = S{V: 2}
    let si int32 = s.M(1)
    let ss string = s.M("b")
    let sg int32 = s.M[int32](1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "repro.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let calls = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
            .ToArray()
        Assert.Equal(6, calls.Length)

        // c.M(1) -> instance method; c.M("a") and c.M[int32](1) -> extension function.
        let symCi = Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[0]).Symbol)
        Assert.False(symCi.IsExtension)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[0]).Type)

        let symCs = Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[1]).Symbol)
        Assert.True(symCs.IsExtension)
        Assert.Equal(TypeSymbol.String, model.GetTypeInfo(calls[1]).Type)

        let symCg = Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[2]).Symbol)
        Assert.True(symCg.IsExtension)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[2]).Type)

        // s.M(1) -> struct instance method; s.M("b") and s.M[int32](1) -> struct extension.
        let symSi = Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[3]).Symbol)
        Assert.False(symSi.IsExtension)
        let symSs = Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[4]).Symbol)
        Assert.True(symSs.IsExtension)
        let symSg = Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[5]).Symbol)
        Assert.True(symSg.IsExtension)
    }

    @Fact
    func SourceClassInstanceMethod_ConsidersImportedPackageExtension() {
        const lib = `package ExtPkg

public class Box {
    public init() {}
    public func M(x int32) int32 -> x + 1
}

public func (b Box) M[T](x T) T -> x
`
        const app = `package AppPkg
import ExtPkg

func Use() {
    let b = Box()
    let a int32 = b.M(1)
    let s string = b.M("ok")
    let g int32 = b.M[int32](2)
}
`
        let trees = []SyntaxTree{
            SyntaxTree.Parse(SourceText.From(lib, "ext.gs")),
            SyntaxTree.Parse(SourceText.From(app, "app.gs"))
        }
        let compilation = Compilation(trees)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(trees[1])
        let calls = trees[1]
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
            .ToArray()
        Assert.Equal(3, calls.Length)
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[0]).Symbol).IsExtension)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[1]).Symbol).IsExtension)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[2]).Symbol).IsExtension)
    }

    @Fact
    func SourceInterfaceGenericInterfaceBaseClassAndTypeParameter_ConsiderExtensions() {
        const source = `package P

interface IBase {
    func M(x int32) int32;
}

interface IDerived : IBase {}

interface IGen[T] {
    func M(x T) T;
}

interface IDefault {
    func M(x int32) int32 {
        return x + 10
    }
}

open class Base {
    init() {}
    open func M(x int32) int32 -> x + 1
}

class Derived : Base, IDerived {
    init() {}
}

class DefaultOnly : IDefault {
    init() {}
}

func (i IBase) M[T](x T) T -> x
func (g IGen[int32]) M[U](x U) U -> x
func (d IDefault) M[T](x T) T -> x

func UseInterface(i IBase, d IDerived, g IGen[int32], def DefaultOnly) {
    let i1 int32 = i.M(1)
    let i2 string = i.M("a")
    let i3 int32 = i.M[int32](1)

    let d1 int32 = d.M(1)
    let d2 string = d.M("b")
    let d3 int32 = d.M[int32](1)

    let g1 int32 = g.M(1)
    let g2 string = g.M("c")
    let g3 int32 = g.M[int32](1)

    let def1 int32 = def.M(1)
    let def2 string = def.M("d")
    let def3 int32 = def.M[int32](1)
}

func UseTypeParamIface[T IBase](x T) {
    let a int32 = x.M(1)
    let b string = x.M("e")
    let c int32 = x.M[int32](1)
}

func UseTypeParamBase[T Derived](x T) {
    let a int32 = x.M(1)
    let b string = x.M("f")
    let c int32 = x.M[int32](1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "ifaces.gs"))
        Assert.Empty(ErrorsOf(Compilation(tree)))
    }

    @Fact
    func FunctionTypedFieldAndProperty_PreferMemberWhenApplicableAndFallBackToExtension() {
        const source = `package P

class WithField {
    var M (int32) -> int32
    init() {
        M = (x int32) -> x + 100
    }
}

class WithProp {
    prop M (int32) -> int32 -> (x int32) -> x + 200
    init() {}
}

func (c WithField) M[T](x T) T -> x
func (c WithProp) M[T](x T) T -> x

func Use() {
    let f = WithField()
    let fn (int32) -> int32 = f.M
    let f1 int32 = f.M(1)
    let f2 string = f.M("a")
    let f3 int32 = f.M[int32](1)

    let p = WithProp()
    let pn (int32) -> int32 = p.M
    let p1 int32 = p.M(1)
    let p2 string = p.M("b")
    let p3 int32 = p.M[int32](1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "callable.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let calls = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
            .ToArray()
        Assert.Equal(6, calls.Length)

        // Field calls: f.M(1) -> FieldSymbol, f.M("a") and f.M[int32](1) -> extension FunctionSymbol.
        Assert.IsType[FieldSymbol](model.GetSymbolInfo(calls[0].Identifier).Symbol)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[0]).Type)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[1]).Symbol).IsExtension)
        Assert.Equal(TypeSymbol.String, model.GetTypeInfo(calls[1]).Type)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[2]).Symbol).IsExtension)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[2]).Type)

        // Property calls: p.M(1) -> PropertySymbol, p.M("b") and p.M[int32](1) -> extension FunctionSymbol.
        Assert.IsType[PropertySymbol](model.GetSymbolInfo(calls[3].Identifier).Symbol)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[3]).Type)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[4]).Symbol).IsExtension)
        Assert.Equal(TypeSymbol.String, model.GetTypeInfo(calls[4]).Type)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[5]).Symbol).IsExtension)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[5]).Type)
    }

    @Fact
    func InstanceMethod_WinsOverEquallyOrMoreSpecificExtensionWithoutAmbiguity() {
        const source = `package P

class C {
    init() {}
    func Exact(x int32) int32 -> 1
    func Wide(x int64) int64 -> 2
}

func (c C) Exact(x int32) int32 -> 99
func (c C) Wide(x int32) int32 -> 88

func Use() {
    let c = C()
    let a = c.Exact(1)
    let b = c.Wide(1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "precedence.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let exactCall = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "Exact")
        let wideCall = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "Wide")
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(exactCall).Symbol).IsExtension)
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(wideCall).Symbol).IsExtension)
        Assert.Equal(TypeSymbol.Int64, model.GetTypeInfo(wideCall).Type)
    }

    @Theory
    @InlineData(
        "let a = c.M[int32, int32](1)",
        "GS0148",
        "[int32, int32]",
        "Generic function 'M' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let a = i.M[int32, int32](1)",
        "GS0148",
        "[int32, int32]",
        "Generic function 'M' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let a = f.M[int32, int32](1)",
        "GS0148",
        "[int32, int32]",
        "Generic function 'M' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let a = p.M[int32, int32](1)",
        "GS0148",
        "[int32, int32]",
        "Generic function 'M' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let a = c.NonGen[int32](1)",
        "GS0643",
        "[int32]",
        "'NonGen' is not generic and cannot be used with type arguments."
    )
    func ExplicitTypeArgumentDiagnostics_ReportExpectedArityOrNonGeneric(
        statement string,
        expectedId string,
        expectedSpan string,
        expectedMessage string
    ) {
        let source = DiagnosticDeclarations +
            "\nfunc Use(c C, i I, f WithField, p WithProp) {\n    " +
            statement +
            "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "diag.gs"))
        let error = Assert.Single(ErrorsOf(Compilation(tree)))
        Assert.Equal(expectedId, error.Id)
        Assert.Equal(expectedSpan, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
        Assert.Equal(expectedMessage, error.Message)
    }

    @Fact
    func ErrorRecovery_DoesNotDoubleBindTypeOrValueArguments() {
        let source = DiagnosticDeclarations + `
func Use(c C, f WithField) {
    let a = c.M(missingA)
    let b = c.M[NopeB](missingB)
    let d = c.M[int32, NopeD](missingD)
    let e = f.M[NopeE](missingE)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "recovery.gs"))
        let errors = ErrorsOf(Compilation(tree)).ToArray()
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingA")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0113" && d.Message.Contains("NopeB")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingB")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0113" && d.Message.Contains("NopeD")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingD")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0148"))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0113" && d.Message.Contains("NopeE")))
        Assert.Equal(1, errors.Count((d Diagnostic) -> d.Id == "GS0125" && d.Message.Contains("missingE")))
        Assert.Equal(8, errors.Length)
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0643" || d.Id == "GS0159")
    }

    @Fact
    func NullableReceiverCallToExtensionOverload_ReportsNilableReceiver() {
        let source = DiagnosticDeclarations + `
func Use(c C?) {
    let a = c.M("a")
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "nullable.gs"))
        let error = Assert.Single(ErrorsOf(Compilation(tree)))
        Assert.Equal("GS0159", error.Id)
        Assert.Contains("may be nil", error.Message)
    }

    @Fact
    func CallableFieldWithLambdaParameter_PrefersFieldOverExtensionAndTargetTypesLambda() {
        const source = `package P

class C1 {
    var M ((int32) -> int32) -> int32
    init() {
        M = (f (int32) -> int32) -> f(1)
    }
}

class C2 {
    var M ((int32) -> int32) -> int32
    init() {
        M = (f (int32) -> int32) -> f(2)
    }
}

class C3 {
    var M (int32) -> int32
    init() {
        M = (x int32) -> x + 1
    }
}

func (c C1) M(f (string) -> string) string -> f("ext")
func (c C2) M(x int32) int32 -> x
func (c C3) M(f (string) -> string) string -> f("ext3")

func Use() {
    let c1 = C1()
    let r1 int32 = c1.M(x -> x)
    let c2 = C2()
    let r2 int32 = c2.M(x -> x)
    let c3 = C3()
    let r3 string = c3.M(x -> x)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "callable_lambda.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let calls = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
            .ToArray()
        Assert.Equal(3, calls.Length)
        Assert.IsType[FieldSymbol](model.GetSymbolInfo(calls[0].Identifier).Symbol)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[0]).Type)
        Assert.IsType[FieldSymbol](model.GetSymbolInfo(calls[1].Identifier).Symbol)
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(calls[1]).Type)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[2]).Symbol).IsExtension)
        Assert.Equal(TypeSymbol.String, model.GetTypeInfo(calls[2]).Type)
    }

    @Fact
    func GenericInstanceMethod_WithMethodGroupInference_WinsOverNonGenericExtension() {
        const source = `package P
import System

class Mapper {
    init() {}
    func Map[T](value int32, f Func[int32, T]) T -> f(value)
}

func (m Mapper) Map(value int32, f Func[int32, string]) string -> "ext"

func Use() {
    let m = Mapper()
    let s string = m.Map(9, Convert.ToString)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "method_group_infer.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let call = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "Map")
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(call).Symbol).IsExtension)
    }

    @Fact
    func ImportedClrDelegateField_WithNamedInvokeArgument_WinsOverSameNamedExtension() {
        const source = `package P
import System

class Holder {
    var M Func[int32, int32]
    init() {
        M = (x int32) -> x + 1
    }
}

func (h Holder) M(arg int32) int32 -> 99

func Use() {
    let h = Holder()
    let r int32 = h.M(arg: 1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "clr_delegate_named.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let call = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
        Assert.IsType[FieldSymbol](model.GetSymbolInfo(call.Identifier).Symbol)
    }

    @Fact
    func InScopeGenericTypeParameter_InContextualLambdaTarget_InfersParameterType() {
        const source = `package P

interface I[T] {
    func M(f (T) -> T) T;
}

class Box[T] {
    let Value T
    init(v T) { Value = v }
    func M(f (T) -> T) T -> f(Value)
}

func Use[T](i I[T], b Box[T]) T {
    let a T = i.M((x) -> x)
    let c T = b.M((x) -> x)
    return c
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "in_scope_tp.gs"))
        Assert.Empty(ErrorsOf(Compilation(tree)))
    }

    @Fact
    func InapplicableInstanceMethod_DoesNotCommitWrongLambdaTargetBeforeExtension() {
        const source = `package P

class C {
    init() {}
    func M(x int32, f (int32) -> int32) int32 -> f(x)
}

func (c C) M(x string, f (string) -> int32) int32 -> f(x)

func Use() {
    let c = C()
    let a int32 = c.M(5, n -> n + 1)
    let b int32 = c.M("hello", s -> s.Length)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "other_arg_filter.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let calls = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
            .ToArray()
        Assert.Equal(2, calls.Length)
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[0]).Symbol).IsExtension)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[1]).Symbol).IsExtension)
    }

    @Fact
    func DeferredBlockArgument_RejectsIncompatibleCallableFieldAndBindsExtension() {
        const source = `package P

class C {
    var M (int32) -> int32
    init() {
        M = (x int32) -> x + 1
    }
}

func (c C) M(f (int32) -> int32) int32 -> f(41)

func Use() {
    let c = C()
    let r int32 = c.M({ (x) -> x })
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "deferred_block.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let call = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(call).Symbol).IsExtension)
    }

    @Fact
    func ExternalAmbiguousInstanceMethodsWithPrivateExactOverloadAndExtension_ReportAmbiguity() {
        const source = `package P

interface I1 {}
interface I2 {}
class D : I1, I2 {
    init() {}
}

class Host {
    init() {}
    public func M(x I1) int32 -> 1
    public func M(x I2) int32 -> 2
    private func M(x D) int32 -> 3
}

func (h Host) M(x string) int32 -> 4

func Use(h Host, d D) {
    let r = h.M(d)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "ambig_private.gs"))
        let error = Assert.Single(ErrorsOf(Compilation(tree)))
        Assert.Equal("GS0160", error.Id)
    }

    @Fact
    func InapplicableInstanceAndExtensionWithDeferredBlockPlaceholder_ReportsDiagnostic() {
        const source = `package P

class C {
    init() {}
    func M(x int32) int32 -> x
}

func (c C) M(x string) string -> x

func Use(c C) {
    let r = c.M({ (x) -> x })
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "deferred_block_fail.gs"))
        let errors = ErrorsOf(Compilation(tree))
        Assert.NotEmpty(errors)
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0267")
    }

    @Fact
    func VariadicInstanceMethod_ChecksTailBeforeBlockingExtension() {
        const source = `package P

class C {
    init() {}
    func M(xs ...int32) int32 -> xs.Length
}

class Box[T] {
    init() {}
    func M(xs ...T) int32 -> xs.Length
}

class FnVar {
    init() {}
    func M(fs ...((int32) -> int32)) int32 -> fs.Length
}

func (c C) M(x string) string -> x
func (b Box[T]) M[T](x string) string -> x
func (f FnVar) M(x int32) int32 -> x

func Use[T](c C, b Box[T], fv FnVar, arr []int32) {
    let a string = c.M("a")
    let i1 int32 = c.M(1, 2)
    let i2 int32 = c.M(arr)
    let bs string = b.M("a")
    let f1 int32 = fv.M(x -> x + 1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "variadic_tail.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let calls = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Where((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
            .ToArray()
        Assert.Equal(5, calls.Length)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[0]).Symbol).IsExtension)
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[1]).Symbol).IsExtension)
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[2]).Symbol).IsExtension)
        Assert.True(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[3]).Symbol).IsExtension)
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(calls[4]).Symbol).IsExtension)
    }

    @Fact
    func CallableFieldWithOptionalBeforeRequiredParameter_WinsOverExtensionForNamedCall() {
        const source = `package P

class Holder[T] {
    var M T
    init(m T) { M = m }
}

func MakeHolder[T](m T) Holder[T] -> Holder[T](m)
func (h Holder[T]) M[T](y int32) int32 -> 99

func Use() {
    let h = MakeHolder((x int32 = 7, y int32) -> x + y)
    let r int32 = h.M(y: 3)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "opt_before_req.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let call = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "M")
        Assert.IsType[FieldSymbol](model.GetSymbolInfo(call.Identifier).Symbol)
    }

    @Fact
    func GenericMethodWithReturnOnlyTypeParameter_InfersLambdaInputTypeWithoutGS0304() {
        const source = `package P

class Mapper {
    init() {}
    func Map[T](f (int32) -> T) T -> f(1)
}

func Use() {
    let m = Mapper()
    let r int32 = m.Map(x -> x + 1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "return_only_tp.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let call = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "Map")
        Assert.Equal(TypeSymbol.Int32, model.GetTypeInfo(call).Type)
    }

    @Fact
    func SourceGenericEnumerableReceiver_SelectWithExplicitBlockAndUntypedLambda_PreservesElementType() {
        // Reproduces PartialMethodMerger.gs:102: a source generic class implementing IEnumerable[T]
        // calling Enumerable.Select with an explicitly-typed block lambda (and an untyped lambda)
        // must preserve the source element type rather than erasing it to object.
        const source = `package P
import System
import System.Collections
import System.Collections.Generic
import System.Linq

class ParamItem {
    let Name string
    init(name string) { Name = name }
}

class SourceList[T] : IEnumerable[T] {
    private let items List[T]
    init(items List[T]) { this.items = items }
    func GetEnumerator() IEnumerator[T] -> items.GetEnumerator()
    func (IEnumerable) GetEnumerator() IEnumerator -> items.GetEnumerator()
}

func Use(list SourceList[ParamItem]) string {
    let explicitJoined = string.Join(
        ",",
        list.Select(
            (parameter ParamItem) -> {
                let text = parameter.Name
                return text
            }
        )
    )
    let untypedJoined = string.Join(",", list.Select(parameter -> parameter.Name))
    return explicitJoined + ":" + untypedJoined
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "source_enumerable_select.gs"))
        Assert.Empty(ErrorsOf(Compilation(tree)))
    }

    @Fact
    func SourceClassWithImportedBaseAndInterface_ProbesImplementedInterfaceForImportedExtensionLambda() {
        const source = `package P
import System
import System.Collections
import System.Collections.Generic
import System.Linq

class ParamItem {
    let Name string
    init(name string) { Name = name }
}

class BaseAndEnumerable : Exception, IEnumerable[ParamItem] {
    private let items List[ParamItem]
    init(items List[ParamItem]) { this.items = items }
    func Select(label string) string -> label
    func GetEnumerator() IEnumerator[ParamItem] -> items.GetEnumerator()
    func (IEnumerable) GetEnumerator() IEnumerator -> items.GetEnumerator()
}

func Use(c BaseAndEnumerable) string {
    let inst string = c.Select("ok")
    let projected = string.Join(",", c.Select(p -> p.Name))
    return inst + ":" + projected
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "base_and_iface_lambda.gs"))
        Assert.Empty(ErrorsOf(Compilation(tree)))
    }

    @Fact
    func AllowNullInstanceParameter_AcceptsNullableArgumentAndWinsOverSameNamedExtension() {
        const source = `package P
import System.Diagnostics.CodeAnalysis

class Holder {
    init() {}
    func Keep(@AllowNull value string) int32 -> 1
}

func (self Holder) Keep(value string?) int32 -> 2

func Use(h Holder, s string?) {
    let r int32 = h.Keep(s)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "allow_null_inst.gs"))
        let compilation = Compilation(tree)
        Assert.Empty(ErrorsOf(compilation))

        let model = compilation.GetSemanticModel(tree)
        let call = tree
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .Single((ce CallExpressionSyntax) -> ce.Identifier.ValueText == "Keep")
        Assert.False(Assert.IsType[FunctionSymbol](model.GetSymbolInfo(call).Symbol).IsExtension)
    }

    shared {
        private func ErrorsOf(compilation Compilation) []Diagnostic -> compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()

        private const DiagnosticDeclarations string = `package P

class C {
    init() {}
    func M(x int32) int32 -> x
    func NonGen(x int32) int32 -> x
}

interface I {
    func M(x int32) int32;
}

class WithField {
    var M (int32) -> int32
    init() { M = (x int32) -> x }
}

class WithProp {
    prop M (int32) -> int32 -> (x int32) -> x
    init() {}
}

func (c C) M[T](x T) T -> x
func (c C) NonGen(x string) string -> x
func (i I) M[T](x T) T -> x
func (f WithField) M[T](x T) T -> x
func (p WithProp) M[T](x T) T -> x
`
    }
}
