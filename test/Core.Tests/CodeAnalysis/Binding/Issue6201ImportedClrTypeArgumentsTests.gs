// <copyright file="Issue6201ImportedClrTypeArgumentsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Linq
import Xunit

/// Issue #6201: type arguments on a non-generic (or wrong-arity generic) imported CLR method or
/// constructor report GS0643 (GS0148 for a wrong-arity generic, #6203) instead of GS0159, keep call
/// arguments in SemanticModel, and preserve GS0159 when no method of that name exists.
open class Issue6201ImportedClrTypeArgumentsTests {
    @Theory
    @InlineData("Console.WriteLine[int32](x)", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData(
        "Console.WriteLine[int32, string](x)",
        "GS0643",
        "is not generic and cannot be used with type arguments"
    )
    @InlineData("let s = \"a\".Trim[int32]()", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("xs.Add[int32](x)", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("let s = d.ToString[int32]()", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("d.Dispose[int32]()", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("let s = user.ToString[int32]()", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("let b = e.HasFlag[int32](e)", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("let ys = xs.ToList[int32, string]()", "GS0148", "requires 1 type arguments but was given 2")
    @InlineData("let span = \"a\".AsSpan[int32]()", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData("let sb = StringBuilder[int32](x)", "GS0643", "is not generic and cannot be used with type arguments")
    @InlineData(
        "let sb = System.Text.StringBuilder[int32](x)",
        "GS0643",
        "is not generic and cannot be used with type arguments"
    )
    @InlineData("let ys = List[int32, string](x)", "GS0148", "requires 1 type arguments but was given 2")
    @InlineData(
        "let ys = System.Collections.Generic.List[int32, string](x)",
        "GS0148",
        "requires 1 type arguments but was given 2"
    )
    @InlineData(
        "let ce = System.Text.StringBuilder.ChunkEnumerator[int32]()",
        "GS0643",
        "is not generic and cannot be used with type arguments"
    )
    @InlineData("Console.MissingMethod[int32](x)", "GS0159", "Cannot find function MissingMethod.")
    @InlineData("let s = \"a\".MissingMethod[int32](x)", "GS0159", "Cannot find function MissingMethod.")
    @InlineData("let ys = user.ToList[int32, int32]()", "GS0159", "Cannot find function ToList.")
    @InlineData("let ys = seq.ToList[int32, int32]()", "GS0148", "requires 1 type arguments but was given 2")
    func ImportedClrCallsWithWrongTypeArguments_ReportExpectedDiagnosticAndKeepArguments(
        statement string,
        expectedId string,
        expectedFragment string
    ) {
        let source = Template(statement)
        let (model, tree, compilation) = CreateModel(source)
        let error = Assert.Single(
            compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        )
        Assert.Equal(expectedId, error.Id)
        Assert.Contains(expectedFragment, error.Message, StringComparison.Ordinal)
        for arg in tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "x") {
            Assert.Equal("x", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(arg).Symbol).Name)
            Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(arg).Type)
        }
    }

    @Fact
    func TypeParameterConstrainedImportedClrMethodsWithTypeArguments_ReportGS0643() {
        let source = `package P
import System

func TpToString[T](v T) string -> v.ToString[int32]()
func TpDispose[T IDisposable](v T) {
    v.Dispose[int32]()
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source, "issue6201_tp.gs")))
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Equal(2, errors.Length)
        Assert.All(
            errors,
            (d Diagnostic) -> {
                Assert.Equal("GS0643", d.Id)
                Assert.Contains(
                    "is not generic and cannot be used with type arguments",
                    d.Message,
                    StringComparison.Ordinal
                )
            }
        )
    }

    @Fact
    func UsingStaticNonGenericClrMethodWithTypeArguments_ReportsGS0643() {
        let source = `package P
import System.Console

func F(x int32) {
    WriteLine[int32](x)
}
`
        let (model, tree, compilation) = CreateModel(source)
        let error = Assert.Single(
            compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        )
        Assert.Equal("GS0643", error.Id)
        Assert.Contains(
            "is not generic and cannot be used with type arguments",
            error.Message,
            StringComparison.Ordinal
        )
        let arg = Assert.Single(
            tree
                .Root
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Where((n NameExpressionSyntax) -> n.IdentifierToken.Text == "x")
        )
        Assert.Equal("x", Assert.IsAssignableFrom[VariableSymbol](model.GetSymbolInfo(arg).Symbol).Name)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(arg).Type)
    }

    @Fact
    func GenericExtensionOverNonGenericInstanceMethod_StillResolvesAndExecutes() {
        // String.Contains is non-generic, while Enumerable.Contains[T] is generic: `"a".Contains[char]('a')`
        // must still resolve through the generic extension method.
        let result = EmittedOracle.Evaluate(`package P
import System
import System.Linq

func Run() bool {
    return "abc".Contains[char]('b')
}
Run()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(true, result.Value)
    }

    @Fact
    func ImportedInterfaceGenericObjectMethod_ReportsInterfaceArity_NotObjectFallbackArity() {
        using let fixture = GSharp.Core.Tests.CSharpFixture(`namespace WeirdInterface6201;
public interface IWeirdToString {
    string ToString<A, B>();
}`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `package P
import WeirdInterface6201

func F1(w IWeirdToString) string -> w.ToString[int32]()
func F2(w IWeirdToString) string -> w.ToString[Nope, int32]()
func F3[T IWeirdToString](w T) string -> w.ToString[int32]()
func F4[T IWeirdToString](w T) string -> w.ToString[Nope, int32]()
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201_weird_iface.gs"))
        let compilation = Compilation(resolver, tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .Select((d Diagnostic) -> d.Id + " " + d.Message)
            .ToArray()
        Assert.Equal(
            []string{
                "GS0148 Generic function 'ToString' requires 2 type arguments but was given 1.",
                "GS0113 Type 'Nope' doesn't exist.",
                "GS0148 Generic function 'ToString' requires 2 type arguments but was given 1.",
                "GS0113 Type 'Nope' doesn't exist."
            },
            errors
        )
    }

    @Fact
    func NullableConstrainedGenericMethodCall_ReportsNilableReceiverNotMissingFunction() {
        using let fixture = GSharp.Core.Tests.CSharpFixture(`namespace NullableConstrained6201;
public interface IApi {
    U Echo<U>(U value);
}`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `package P
import NullableConstrained6201

func F[T IApi class](v T?) {
    let _ = v.Echo[int32](1)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201_nullable_tp.gs"))
        let compilation = Compilation(resolver, tree)
        let error = Assert.Single(
            compilation.GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        )
        Assert.Equal("GS0159", error.Id)
        Assert.Contains("may be nil", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func NestedGenericClrConstructorWithMatchingArityFailure_DoesNotSuppressDiagnostics() {
        using let fixture = GSharp.Core.Tests.CSharpFixture(`namespace NestedGeneric6201;
public class Outer {
    public class Inner<T> {
        private Inner() {}
    }
}`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `package P
import NestedGeneric6201

func F() {
    let _ = Outer.Inner[int32]()
    let _ = Outer.Inner[int32, string]()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201_nested_generic.gs"))
        let compilation = Compilation(resolver, tree)
        let errorIds = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .Select((d Diagnostic) -> d.Id)
            .ToArray()
        Assert.Equal([]string{"GS0267", "GS0148"}, errorIds)
    }

    @Fact
    func SourceEnumReceiver_ExcludesErasureOnlyIntExtensionMethods_ForTypeArgumentDiagnostics() {
        using let fixture = GSharp.Core.Tests.CSharpFixture(`namespace EnumExt6201;
public static class IntExtensions {
    public static int IntOnly<T>(this int value) => value;
    public static int GenericExt<T>(this T value) => 0;
}`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `package P
import EnumExt6201

enum E {
    A = 1
}

func F1(e E) {
    let _ = e.IntOnly[Nope]()
}
func F2(e E) {
    let _ = e.IntOnly[int32, int32]()
}
func F3(n int32) {
    let _ = n.IntOnly[int32, int32]()
}
func F4(e E) {
    let _ = e.GenericExt[int32, int32]()
}
func F5(e E) {
    let _ = e.GenericExt[Nope]()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201_enum_ext.gs"))
        let compilation = Compilation(resolver, tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .Select((d Diagnostic) -> d.Id + " " + d.Message)
            .ToArray()
        Assert.Equal(
            []string{
                "GS0113 Type 'Nope' doesn't exist.",
                "GS0159 Cannot find function IntOnly.",
                "GS0159 Cannot find function IntOnly.",
                "GS0148 Generic function 'IntOnly' requires 1 type arguments but was given 2.",
                "GS0148 Generic function 'GenericExt' requires 1 type arguments but was given 2.",
                "GS0113 Type 'Nope' doesn't exist."
            },
            errors
        )
    }

    @Fact
    func StaticImportGenericMethodShadowingSameNamedClrClass_ResolvesAndDiagnosesCorrectly() {
        using let fixture = GSharp.Core.Tests.CSharpFixture(`namespace StaticImportHomonym6201;
public class Build { }
public static class Api {
    public static T Build<T>() => default(T)!;
}`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `package P
import StaticImportHomonym6201
import StaticImportHomonym6201.Api

func F1() int32 -> Build[int32]()
func F2() {
    let _ = Build[int32, int32]()
}
func F3() {
    let _ = Build[Nope]()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201_static_homonym.gs"))
        let compilation = Compilation(resolver, tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .Select((d Diagnostic) -> d.Id + " " + d.Message)
            .ToArray()
        Assert.Equal(
            []string{
                "GS0148 Generic function 'Build' requires 1 type arguments but was given 2.",
                "GS0113 Type 'Nope' doesn't exist."
            },
            errors
        )
    }

    @Fact
    func BoxingCompatibleClassConstrainedExtension_AcceptsValueTypeReceiverForTypeArgumentDiagnostics() {
        using let fixture = GSharp.Core.Tests.CSharpFixture(`namespace BoxingExt6201;
public static class ObjectExtensions {
    public static T Ext<T>(this T value) where T : class => value;
}`)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let source = `package P
import System
import BoxingExt6201

func F1(x int32) object -> x.Ext[object]()
func F2(x int32) {
    let _ = x.Ext[Nope]()
}
func F3(x int32) {
    let _ = x.Ext[int32, int32]()
}
func F4(x int32) {
    let _ = x.Ext[string]()
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201_boxing_ext.gs"))
        let compilation = Compilation(resolver, tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .Select((d Diagnostic) -> d.Id + " " + d.Message)
            .ToArray()
        Assert.Equal(
            []string{
                "GS0113 Type 'Nope' doesn't exist.",
                "GS0148 Generic function 'Ext' requires 1 type arguments but was given 2.",
                "GS0159 Cannot find function Ext."
            },
            errors
        )
    }

    shared {
        private func Template(statement string) string -> `package P
import System
import System.Collections.Generic
import System.Linq
import System.Text

class User {
    var V int32 = 1
}

class MySeq : IEnumerable[int32] {
    public func GetEnumerator() IEnumerator[int32] -> List[int32]{1}.GetEnumerator()
    private func (System.Collections.IEnumerable) GetEnumerator() System.Collections.IEnumerator -> GetEnumerator()
}

enum E {
    A = 1
}

func F(xs List[int32], d IDisposable, user User, seq MySeq, e E) {
    let x = 1
    ` + statement + `
}
`

        private func CreateModel(source string)(SemanticModel, SyntaxTree, Compilation) {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6201.gs"))
            let compilation = Compilation(tree)
            return (compilation.GetSemanticModel(tree), tree, compilation)
        }
    }
}
