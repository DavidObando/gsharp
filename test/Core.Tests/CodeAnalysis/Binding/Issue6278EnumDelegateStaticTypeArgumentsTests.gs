// <copyright file="Issue6278EnumDelegateStaticTypeArgumentsTests.gs" company="GSharp">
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

/// Issues #6278, #6284, #6279, and #6281:
/// - Type arguments on enum conversions (#6278) and named delegate constructions (#6284) report
///   GS0643 (or GS0148 when a reachable generic namesake exists), not silent acceptance.
/// - Type arguments on a non-generic static-member receiver (#6279) report GS0149 (matching type
///   positions per #6281), or GS0148 when the receiver is generic or has a generic namesake,
///   instead of cascading GS0125 errors.
open class Issue6278EnumDelegateStaticTypeArgumentsTests {
    @Theory
    @InlineData("let c = Color[int32](0)", "[int32]", "Color")
    @InlineData("let c = Color[int32, string](0)", "[int32, string]", "Color")
    @InlineData("let c = Color[int32]()", "[int32]", "Color")
    @InlineData("let c = ColorAlias[int32](0)", "[int32]", "ColorAlias")
    @InlineData("let c = DayOfWeek[int32](0)", "[int32]", "DayOfWeek")
    @InlineData("let c = System.DayOfWeek[int32](0)", "[int32]", "DayOfWeek")
    @InlineData("let a = D[int32](Id)", "[int32]", "D")
    @InlineData("let b = D[int32, int32, int32](Id)", "[int32, int32, int32]", "D")
    @InlineData("let a = D[int32]()", "[int32]", "D")
    @InlineData("let a = DAlias[int32](Id)", "[int32]", "DAlias")
    @InlineData("let a = ClosedDel[int32](Id)", "[int32]", "ClosedDel")
    @InlineData("let a = DelOpAlias[int32, int32](Id)", "[int32, int32]", "DelOpAlias")
    @InlineData(
        "let a = UnhandledExceptionEventHandler[int32](OnUnhandled)",
        "[int32]",
        "UnhandledExceptionEventHandler"
    )
    @InlineData(
        "let a = System.UnhandledExceptionEventHandler[int32](OnUnhandled)",
        "[int32]",
        "UnhandledExceptionEventHandler"
    )
    func TypeArgumentsOnNonGenericEnumOrDelegate_ReportGS0643(statement string, span string, name string) {
        AssertSingleError(
            statement,
            "GS0643",
            span,
            "'" + name + "' is not generic and cannot be used with type arguments."
        )
    }

    @Theory
    @InlineData("let a = DelOp[int32, int32](Id)", "[int32, int32]", "DelOp", int32(1))
    @InlineData("let a = DelOp[int32, int32]()", "[int32, int32]", "DelOp", int32(1))
    @InlineData("let c = EnumOp[int32, int32](0)", "[int32, int32]", "EnumOp", int32(1))
    @InlineData("let a = EventHandler[int32, int32, int32](OnEvent)", "[int32, int32, int32]", "EventHandler", int32(1))
    @InlineData(
        "let a = System.EventHandler[int32, int32, int32](OnEvent)",
        "[int32, int32, int32]",
        "EventHandler",
        int32(1)
    )
    func TypeArgumentsOnEnumOrDelegateWithGenericNamesake_ReportGS0148(
        statement string,
        span string,
        name string,
        expectedCount int32
    ) {
        AssertSingleError(statement, "GS0148", span, WrongCountMessage(name, expectedCount, span))
    }

    @Theory
    @InlineData("let c = Color[Nope](0)", "Color")
    @InlineData("let a = D[Nope](Id)", "D")
    func UnresolvedTypeArgumentOnNonGenericEnumOrDelegate_ReportsGS0113AndGS0643(statement string, name string) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6278.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Equal("GS0113", errors[0].Id)
        Assert.Equal("Nope", source.Substring(errors[0].Location.Span.Start, errors[0].Location.Span.Length))
        Assert.Equal("GS0643", errors[1].Id)
        Assert.Equal("[Nope]", source.Substring(errors[1].Location.Span.Start, errors[1].Location.Span.Length))
        Assert.Equal("'" + name + "' is not generic and cannot be used with type arguments.", errors[1].Message)
    }

    @Theory
    @InlineData(
        "let c = Q.Color[int32](0)",
        "[int32]",
        "GS0643",
        "'Color' is not generic and cannot be used with type arguments."
    )
    @InlineData(
        "let a = Q.D[int32](Id)",
        "[int32]",
        "GS0643",
        "'D' is not generic and cannot be used with type arguments."
    )
    @InlineData(
        "let a = Q.DelOp[int32, int32](Id)",
        "[int32, int32]",
        "GS0148",
        "Generic function 'DelOp' requires 1 type arguments but was given 2."
    )
    @InlineData("let x = Q.Plain[int32].Make()", "Plain", "GS0149", "Type 'Plain' is not generic.")
    @InlineData(
        "let x = Q.Box[int32, int32].Make()",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Box' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let x = Q.Op[int32, int32].Make()",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Op' requires 1 type arguments but was given 2."
    )
    func QualifiedPackageEnumDelegateAndStaticReceivers_ReportExpectedDiagnostic(
        statement string,
        span string,
        id string,
        message string
    ) {
        let source = "package R\n\nfunc Id(x int32) int32 -> x\n\nfunc F() {\n    " + statement + "\n}\n"
        let libTree = SyntaxTree.Parse(SourceText.From(PackageQLibrary, "q.gs"))
        let tree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
        let error = Assert.Single(
            Compilation(libTree, tree).GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        )
        Assert.Equal(id, error.Id)
        Assert.Equal("r.gs", error.Location.FileName)
        Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
        Assert.Equal(message, error.Message)
    }

    @Theory
    @InlineData("let x = Plain[int32].Make()", "Plain")
    @InlineData("let x = Plain[int32?].Make()", "Plain")
    @InlineData("let x = Plain[int32, string].Make()", "Plain")
    @InlineData("Plain[int32].Field = 1", "Plain")
    @InlineData("Plain[int32].Field += 1", "Plain")
    @InlineData("let x = Color[int32].Red", "Color")
    @InlineData("let x = String[int32].IsNullOrEmpty(\"a\")", "String")
    @InlineData("let x = System.String[int32].IsNullOrEmpty(\"a\")", "String")
    @InlineData("let x = int32[int32].MaxValue", "int32")
    @InlineData("let x = OpAlias[int32].Make()", "OpAlias")
    @InlineData("let x = ClosedBox[int32].Make()", "ClosedBox")
    @InlineData("let x = Host.Inner[int32].Make()", "Inner")
    @InlineData("let x = Host.Kind[int32].First", "Kind")
    func TypeArgumentsOnNonGenericStaticReceiver_ReportGS0149(statement string, span string) {
        AssertSingleError(statement, "GS0149", span, "Type '" + span + "' is not generic.")
    }

    @Theory
    @InlineData("let x = Box[int32, int32].Make()", "[int32, int32]", "Box", int32(1))
    @InlineData("let x = Pair[int32].Make()", "[int32]", "Pair", int32(2))
    @InlineData("let x = Op[int32, int32].Make()", "[int32, int32]", "Op", int32(1))
    @InlineData("let x = Task[int32, int32].CompletedTask", "[int32, int32]", "Task", int32(1))
    @InlineData("let x = System.Threading.Tasks.Task[int32, int32].CompletedTask", "[int32, int32]", "Task", int32(1))
    @InlineData("let x = List[int32, string].Equals(nil, nil)", "[int32, string]", "List", int32(1))
    @InlineData(
        "let x = System.Collections.Generic.List[int32, string].Equals(nil, nil)",
        "[int32, string]",
        "List",
        int32(1)
    )
    @InlineData("let x = Host.Twin[int32, int32].Make()", "[int32, int32]", "Twin", int32(1))
    func WrongTypeArgumentCountOnGenericStaticReceiver_ReportsGS0148(
        statement string,
        span string,
        name string,
        expectedCount int32
    ) {
        AssertSingleError(statement, "GS0148", span, WrongCountMessage(name, expectedCount, span))
    }

    @Fact
    func ValidGenericDelegatesStaticReceiversAndIndexing_StillCompile() {
        let source = Declarations + `
func Valid(arr[]int32) {
    let a = DelOp(Id)
    let b = DelOp[int32](Id)
    let c = Box[int32].Make()
    let d = Box[int32?].Make()
    let e = Pair[int32, string].Make()
    let f = arr[0].ToString()
    let Plain = []int32{1, 2}
    let g = Plain[0].ToString()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "valid.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Empty(errors)
    }

    @Fact
    func ValidQualifiedPackageDelegatesAndGenericStaticReceivers_StillCompile() {
        let source = `package R

func Id(x int32) int32 -> x

func Valid() {
    let a = Q.D(Id)
    let b = Q.DelOp[int32](Id)
    let c = Q.Box[int32].Make()
}
`
        let libTree = SyntaxTree.Parse(SourceText.From(PackageQLibrary, "q.gs"))
        let tree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
        let errors = Compilation(libTree, tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Empty(errors)
    }

    @Fact
    func UnknownNameWithBracketsBeforeMemberAccess_DoesNotReportGS0149() {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    let x = Unknown[int32].Make()\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "unknown.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.NotEmpty(errors)
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0149" || d.Id == "GS0643")
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0125")
    }

    @Theory
    @InlineData("let c = Color[int32](missing)", "GS0643")
    @InlineData("let a = D[int32](missing)", "GS0643")
    @InlineData("let a = DelOp[int32, int32](missing)", "GS0148")
    @InlineData("let c = Color[int32](0, missing)", "GS0643")
    @InlineData("let a = D[int32](Id, missing)", "GS0643")
    @InlineData("let c = Color[int32](value: missing)", "GS0643")
    @InlineData("let c = Color[int32](ref missing)", "GS0643")
    @InlineData("let a = D[int32](out missing)", "GS0643")
    @InlineData("let a = D[int32]((v int32) -> missing)", "GS0643")
    func RejectedEnumOrDelegateCall_StillDiagnosesArguments(statement string, expectedTypeArgErrorId string) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6278_recovery.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == expectedTypeArgErrorId)
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
    }

    @Theory
    @InlineData("let c = Color[int32](argValue)", "GS0643")
    @InlineData("let c = Color[int32](value: argValue)", "GS0643")
    @InlineData("let c = Color[int32](ref argValue)", "GS0643")
    @InlineData("let c = Color[int32](out argValue)", "GS0643")
    @InlineData("let c = Color[int32](0, argValue)", "GS0643")
    @InlineData("let a = D[int32]((v int32) -> argValue)", "GS0643")
    @InlineData("let a = D[int32]((v) -> argValue)", "GS0643")
    @InlineData("let a = DelOp[int32, int32]((v int32) -> argValue)", "GS0148")
    func RejectedEnumOrDelegateCall_PreservesArgumentSemanticsInSemanticModel(
        statement string,
        expectedTypeArgErrorId string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    var argValue = 1\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6278_model.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == expectedTypeArgErrorId)
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let argRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "argValue")
        )
        Assert.Equal("argValue", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(argRef).Type)
    }

    @Fact
    func RejectedEnumCallWithInlineOutDeclaration_PreservesOutVariableSemantics() {
        let source = Declarations +
            "\nfunc F(arr[]int32) {\n    let c = Color[int32](out var y int32)\n    let z = y\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6278_inline_out.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0643")
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0125")
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let yRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "y")
        )
        Assert.Equal("y", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(yRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(yRef).Type)
    }

    @Theory
    @InlineData("let x = Plain[Nope].Make()", "GS0149", "Plain")
    @InlineData("let x = Plain[Nope?].Make()", "GS0149", "Plain")
    @InlineData("let x = Plain[Nope, int32].Make()", "GS0149", "Plain")
    @InlineData("let x = Box[Nope, int32].Make()", "GS0148", "[Nope, int32]")
    @InlineData("let x = Pair[Nope].Make()", "GS0148", "[Nope]")
    @InlineData("let x = System.String[Nope].IsNullOrEmpty(\"a\")", "GS0149", "String")
    @InlineData("let x = System.Threading.Tasks.Task[Nope, int32].CompletedTask", "GS0148", "[Nope, int32]")
    func UnresolvedTypeArgumentOnStaticReceiver_ReportsGS0113AndReceiverError(
        statement string,
        expectedReceiverErrorId string,
        expectedReceiverSpan string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_unresolved_ta.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Equal("GS0113", errors[0].Id)
        Assert.Equal("Nope", source.Substring(errors[0].Location.Span.Start, errors[0].Location.Span.Length))
        Assert.Equal(expectedReceiverErrorId, errors[1].Id)
        Assert.Equal(
            expectedReceiverSpan,
            source.Substring(errors[1].Location.Span.Start, errors[1].Location.Span.Length)
        )
    }

    @Theory
    @InlineData("let x = Plain[int32].Make(missing)", "GS0149")
    @InlineData("let x = Plain[int32, string].Make(missing)", "GS0149")
    @InlineData("let x = Box[int32, int32].Make(missing)", "GS0148")
    @InlineData("let x = Plain[int32].Make(x: missing)", "GS0149")
    @InlineData("let x = Plain[int32].Make(ref missing)", "GS0149")
    @InlineData("let x = Plain[int32].Make((v int32) -> missing)", "GS0149")
    @InlineData("let x = Host.Inner[int32].Make(missing)", "GS0149")
    @InlineData("let x = System.String[int32].IsNullOrEmpty(missing)", "GS0149")
    @InlineData("Plain[int32].Field = missing", "GS0149")
    @InlineData("Plain[int32, string].Field = missing", "GS0149")
    @InlineData("Plain[int32].Field += missing", "GS0149")
    @InlineData("Plain[int32, string].Field += missing", "GS0149")
    func RejectedStaticReceiverCallOrWrite_StillDiagnosesDependentExpressions(
        statement string,
        expectedReceiverErrorId string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_recovery.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == expectedReceiverErrorId)
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
    }

    @Theory
    @InlineData("let x = Plain[int32].Make(argValue)", "GS0149")
    @InlineData("let x = Plain[int32, string].Make(argValue)", "GS0149")
    @InlineData("let x = Box[int32, int32].Make(argValue)", "GS0148")
    @InlineData("let x = Plain[int32].Make((v int32) -> argValue)", "GS0149")
    @InlineData("let x = Host.Inner[int32].Make(argValue)", "GS0149")
    @InlineData("let x = System.String[int32].IsNullOrEmpty(argValue)", "GS0149")
    @InlineData("Plain[int32].Field = argValue", "GS0149")
    @InlineData("Plain[int32].Field += argValue", "GS0149")
    func RejectedStaticReceiverCallOrWrite_PreservesDependentSemanticsInSemanticModel(
        statement string,
        expectedReceiverErrorId string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    var argValue = 1\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_model.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == expectedReceiverErrorId)
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let argRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "argValue")
        )
        Assert.Equal("argValue", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(argRef).Type)
    }

    @Fact
    func RejectedQualifiedPackageStaticReceiver_DiagnosesAndPreservesArguments() {
        let source = `package R

func F() {
    let argValue = 1
    let a = Q.Plain[Nope].Make(missing)
    let b = Q.Plain[int32].Make(argValue)
}
`
        let libTree = SyntaxTree.Parse(SourceText.From(PackageQLibrary, "q.gs"))
        let tree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
        let compilation = Compilation(libTree, tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0113")
        Assert.Equal(2, errors.Count((d Diagnostic) -> d.Id == "GS0149"))
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let argRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "argValue")
        )
        Assert.Equal("argValue", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(argRef).Type)
    }

    @Theory
    @InlineData("let x = Host.Inner[Nope].Make(missing)", "GS0149", "Inner")
    @InlineData("let x = Host.Twin[Nope, int32].Make(missing)", "GS0148", "[Nope, int32]")
    func UnresolvedNestedStaticReceiver_PreservesTypeArgDiagnosticsAndRecoversTail(
        statement string,
        expectedReceiverErrorId string,
        expectedReceiverSpan string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_nested_unresolved.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        let nopeError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0113")
        Assert.Equal("Nope", source.Substring(nopeError.Location.Span.Start, nopeError.Location.Span.Length))
        let receiverError = Assert.Single(errors, (d Diagnostic) -> d.Id == expectedReceiverErrorId)
        Assert.Equal(
            expectedReceiverSpan,
            source.Substring(receiverError.Location.Span.Start, receiverError.Location.Span.Length)
        )
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
    }

    @Fact
    func UnresolvedNestedStaticReceiver_PreservesArgumentSemanticsAndHandlesMatchingArity() {
        let source = Declarations + `
func F(arr[]int32) {
    let argValue = 1
    let a = Host.Inner[Nope].Make(argValue)
    let b = Host.Twin[Nope].Make(missing)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_nested_model.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Equal(2, errors.Count((d Diagnostic) -> d.Id == "GS0113"))
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0149")
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0148")
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let argRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "argValue")
        )
        Assert.Equal("argValue", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(argRef).Type)
    }

    @Theory
    @InlineData("System.String[int32].Empty = missing", "GS0149")
    @InlineData("Plain[int32].Field.Other = missing", "GS0149")
    @InlineData("System.String[int32].Empty += missing", "GS0149")
    @InlineData("Plain[int32].Field.Other += missing", "GS0149")
    func FailedAssignmentAndCompoundWriteReceivers_DiagnoseRhs(statement string, expectedReceiverErrorId string) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_assign_recv_diag.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == expectedReceiverErrorId)
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
    }

    @Theory
    @InlineData("System.String[int32].Empty = argValue", "GS0149")
    @InlineData("Plain[int32].Field.Other = argValue", "GS0149")
    @InlineData("System.String[int32].Empty += argValue", "GS0149")
    @InlineData("Plain[int32].Field.Other += argValue", "GS0149")
    func FailedAssignmentAndCompoundWriteReceivers_PreserveRhsSemanticsInSemanticModel(
        statement string,
        expectedReceiverErrorId string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    var argValue = 1\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_assign_recv_model.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Contains(errors, (d Diagnostic) -> d.Id == expectedReceiverErrorId)
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let argRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "argValue")
        )
        Assert.Equal("argValue", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(argRef).Type)
    }

    @Theory
    @InlineData("let x = Plain[MissingA, MissingB].Make()", "GS0149", "Plain")
    @InlineData("let x = Box[MissingA, MissingB].Make()", "GS0148", "[MissingA, MissingB]")
    @InlineData("let x = Host.Inner[MissingA, MissingB].Make()", "GS0149", "Inner")
    @InlineData("let x = Host.Twin[MissingA, MissingB].Make()", "GS0148", "[MissingA, MissingB]")
    @InlineData("let x = System.String[MissingA, MissingB].IsNullOrEmpty(\"a\")", "GS0149", "String")
    @InlineData(
        "let x = System.Threading.Tasks.Task[MissingA, MissingB].CompletedTask",
        "GS0148",
        "[MissingA, MissingB]"
    )
    @InlineData("let c = Color[MissingA, MissingB](0)", "GS0643", "[MissingA, MissingB]")
    @InlineData("let a = D[MissingA, MissingB](Id)", "GS0643", "[MissingA, MissingB]")
    func MultipleUnresolvedTypeArgumentsOnRejectedReceivers_DiagnoseEveryTypeArgument(
        statement string,
        expectedErrorId string,
        expectedErrorSpan string
    ) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_multi_missing_ta.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        let missingErrors = errors.Where((d Diagnostic) -> d.Id == "GS0113").ToArray()
        Assert.Equal(2, missingErrors.Length)
        Assert.Equal(
            "MissingA",
            source.Substring(missingErrors[0].Location.Span.Start, missingErrors[0].Location.Span.Length)
        )
        Assert.Equal(
            "MissingB",
            source.Substring(missingErrors[1].Location.Span.Start, missingErrors[1].Location.Span.Length)
        )
        let primaryError = Assert.Single(errors, (d Diagnostic) -> d.Id == expectedErrorId)
        Assert.Equal(
            expectedErrorSpan,
            source.Substring(primaryError.Location.Span.Start, primaryError.Location.Span.Length)
        )
    }

    @Theory
    @InlineData("let x = Plain[int32].Inner{X: missing}")
    @InlineData("let x = Plain[int32].Inner{...missing}")
    @InlineData("let x = Plain[int32].Inner{X: 1, ...missing}")
    @InlineData("let x = Plain[int32].Inner{X: 1, missing}")
    @InlineData("let x = Plain[int32].Inner{missing}")
    func RejectedStaticReceiverWithStructLiteralTail_DiagnosesSpreadAndElements(statement string) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_struct_literal_tail.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0149")
        let missingError = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.Equal("missing", source.Substring(missingError.Location.Span.Start, missingError.Location.Span.Length))
    }

    @Fact
    func RejectedStaticReceiverWithGenericStructLiteralTail_DiagnosesTypeArgsSpreadAndValues() {
        let source = Declarations +
            "\nfunc F(arr[]int32) {\n    let x = Plain[int32].Inner[MissingA, MissingB]{...missingSpread, X: missingVal}\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_generic_struct_literal_tail.gs"))
        let errors = Compilation(tree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0149")
        let typeArgErrors = errors.Where((d Diagnostic) -> d.Id == "GS0113").ToArray()
        Assert.Equal(2, typeArgErrors.Length)
        Assert.Equal(
            "MissingA",
            source.Substring(typeArgErrors[0].Location.Span.Start, typeArgErrors[0].Location.Span.Length)
        )
        Assert.Equal(
            "MissingB",
            source.Substring(typeArgErrors[1].Location.Span.Start, typeArgErrors[1].Location.Span.Length)
        )
        let missingErrors = errors.Where((d Diagnostic) -> d.Id == "GS0125").ToArray()
        Assert.Equal(2, missingErrors.Length)
        Assert.Equal(
            "missingSpread",
            source.Substring(missingErrors[0].Location.Span.Start, missingErrors[0].Location.Span.Length)
        )
        Assert.Equal(
            "missingVal",
            source.Substring(missingErrors[1].Location.Span.Start, missingErrors[1].Location.Span.Length)
        )
    }

    @Theory
    @InlineData("let x = Plain[int32].Inner{X: argValue}")
    @InlineData("let x = Plain[int32].Inner{...argValue}")
    func RejectedStaticReceiverWithStructLiteralTail_PreservesSemanticsInSemanticModel(statement string) {
        let source = Declarations + "\nfunc F(arr[]int32) {\n    let argValue = 1\n    " + statement + "\n}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6279_struct_literal_model.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0149")
        let fBody = tree.Root.DescendantNodes().OfType[FunctionDeclarationSyntax]().Last()
        let argRef = Assert.Single(
            fBody
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "argValue")
        )
        Assert.Equal("argValue", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(argRef).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(argRef).Type)
    }

    shared {
        private func WrongCountMessage(name string, expectedCount int32, span string) string {
            let givenCount = span.Split(',').Length
            return "Generic function '" +
                name +
                "' requires " +
                expectedCount.ToString() +
                " type arguments but was given " +
                givenCount.ToString() +
                "."
        }

        private func AssertSingleError(statement string, id string, span string, message string) {
            let source = Declarations + "\nfunc F(arr[]int32) {\n    " + statement + "\n}\n"
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6278.gs"))
            let error = Assert.Single(
                Compilation(tree).GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            )
            Assert.Equal(id, error.Id)
            Assert.Equal(
                source.IndexOf(statement, StringComparison.Ordinal) + statement.IndexOf(span, StringComparison.Ordinal),
                error.Location.Span.Start
            )
            Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
            Assert.Equal(message, error.Message)
        }

        private let PackageQLibrary string = `package Q

enum Color { Red, Green }

delegate D(x int32) int32;
delegate DelOp(x int32) int32;
delegate DelOp[T](x T) T;

class Plain {
    shared {
        func Make() int32 -> 1
    }
}

class Box[T] {
    shared {
        func Make() int32 -> 1
    }
}

class Op {
    shared {
        func Make() int32 -> 1
    }
}

class Op[T] {
    shared {
        func Make() int32 -> 1
    }
}
`

        private let Declarations string = `package P

import System
import System.Collections.Generic
import System.Threading.Tasks

enum Color { Red, Green }
type ColorAlias = Color

enum EnumOp { First }
class EnumOp[T] {
    init() {}
}

delegate D(x int32) int32;
type DAlias = D

delegate DelOp(x int32) int32;
delegate DelOp[T](x T) T;
type DelOpAlias = DelOp
type ClosedDel = DelOp[int32]

func Id(x int32) int32 -> x
func OnEvent(sender object?, e EventArgs) {}
func OnUnhandled(sender object, e UnhandledExceptionEventArgs) {}

class Plain {
    struct Inner {
        var X int32
    }
    shared {
        var Field int32 = 0
        func Make() int32 -> 1
    }
}

class Box[T] {
    shared {
        func Make() int32 -> 1
    }
}

type ClosedBox = Box[int32]

class Pair[A, B] {
    shared {
        func Make() int32 -> 1
    }
}

class Op {
    shared {
        func Make() int32 -> 1
    }
}

class Op[T] {
    shared {
        func Make() int32 -> 1
    }
}

type OpAlias = Op

class Host {
    enum Kind { First }
    class Inner {
        shared {
            func Make() int32 -> 1
        }
    }
    class Twin {
        shared {
            func Make() int32 -> 1
        }
    }
    class Twin[T] {
        shared {
            func Make() int32 -> 1
        }
    }
}
`
    }
}
