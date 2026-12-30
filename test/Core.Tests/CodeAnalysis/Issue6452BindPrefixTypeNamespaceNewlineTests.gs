// <copyright file="Issue6452BindPrefixTypeNamespaceNewlineTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import Xunit

/// Issue #6452 / ADR-0225 D3: a type, namespace, or alias receiver that ends at the last source
/// token before the cut can still be continued by a leading-dot member access on the next line, so
/// its standalone-value diagnostic is `FutureDependent` (`rest-of-statement`) in both
/// `KeepDeclarations` and `Nothing` modes whether the cut is before or after the newline.
open class Issue6452BindPrefixTypeNamespaceNewlineTests {
    @Fact
    func InIf_TypeReceiver_BeforeAndAfterNewline_IsFutureDependentRestOfStatement() {
        const source = `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        if v == 0 ||
            T
                .IsOk(v) {
            return true
        }
        return false
    }
}
`
        AssertCompleteHasNoDiagnostics(source)
        for marker in[]string{"            T", "            T\n"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0125")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func InLet_TypeReceiver_BeforeAndAfterNewline_IsFutureDependentRestOfStatement() {
        const source = `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        let ok = T
            .IsOk(v)
        return ok
    }
}
`
        AssertCompleteHasNoDiagnostics(source)
        for marker in[]string{"let ok = T", "let ok = T\n"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0125")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func NamespaceAndPackageReceivers_BeforeAndAfterNewline_AreFutureDependentRestOfStatement() {
        let cases = [](Name string, Source string, BeforeMarker string, AfterMarker string){
            ("clr-namespace-unimported", `package Repro

public class C {
    func M(v int32) int32 {
        let a = System
            .Math.Abs(v)
        return a
    }
}
`, "let a = System", "let a = System\n"),
            ("clr-namespace-imported", `package Repro

import System

public class C {
    func M(v int32) int32 {
        let a = System
            .Math.Abs(v)
        return a
    }
}
`, "let a = System", "let a = System\n"),
            ("source-package-root", `package MyPkg.Sub

public shared class Helper {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        let ok = MyPkg
            .Sub.Helper.IsOk(v)
        return ok
    }
}
`, "let ok = MyPkg", "let ok = MyPkg\n")
        }
        for testCase in cases {
            AssertCompleteHasNoDiagnostics(testCase.Source)
            for marker in[]string{testCase.BeforeMarker, testCase.AfterMarker} {
                for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                    let result = BindAfterMarker(testCase.Source, marker, remainder)
                    let diagnostic = AssertSingleDiagnostic(result, "GS0125")
                    Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                    Assert.Equal("rest-of-statement", diagnostic.Reason)
                }
            }
        }
    }

    @Fact
    func AliasImportedTypeNestedTypeTypeParamPrimitiveAndGenericType_AfterNewline_AreFutureDependentRestOfStatement() {
        let cases = [](Name string, Source string, BeforeMarker string, AfterMarker string){
            ("clr-type-alias", `package Repro

import Foo = System.Math

public class C {
    func M(v int32) int32 {
        let a = Foo
            .Abs(v)
        return a
    }
}
`, "let a = Foo", "let a = Foo\n"),
            ("clr-namespace-alias", `package Repro

import Sys = System

public class C {
    func M(v int32) int32 {
        let a = Sys
            .Math.Abs(v)
        return a
    }
}
`, "let a = Sys", "let a = Sys\n"),
            ("source-type-alias", `package Repro

import Bar = Repro.T

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        let ok = Bar
            .IsOk(v)
        return ok
    }
}
`, "let ok = Bar", "let ok = Bar\n"),
            ("imported-clr-type", `package Repro

import System

public class C {
    func M(v int32) int32 {
        let a = Math
            .Abs(v)
        return a
    }
}
`, "let a = Math", "let a = Math\n"),
            ("type-parameter", `package Repro

public interface ICheck {
    shared {
        func IsOk(x int32) bool;
    }
}

public class C {
    func M[TP ICheck](v int32) bool {
        let ok = TP
            .IsOk(v)
        return ok
    }
}
`, "let ok = TP", "let ok = TP\n"),
            ("lexical-nested-type", `package Repro

public class Outer {
    public shared class Inner {
        public func IsOk(x int32) bool {
            return x > 0
        }
    }

    func M(v int32) bool {
        let ok = Inner
            .IsOk(v)
        return ok
    }
}
`, "let ok = Inner", "let ok = Inner\n"),
            ("predefined-primitive-alias", `package Repro

public class C {
    func M() string {
        let s = string
            .Empty
        return s
    }
}
`, "let s = string", "let s = string\n"),
            ("constructed-generic-type", `package Repro

public class Box[U] {
    shared {
        public func Default() int32 {
            return 0
        }
    }
}

public class C {
    func M() int32 {
        let a = Box[int32]
            .Default()
        return a
    }
}
`, "let a = Box[int32]", "let a = Box[int32]\n")
        }
        for testCase in cases {
            AssertCompleteHasNoDiagnostics(testCase.Source)
            for marker in[]string{testCase.BeforeMarker, testCase.AfterMarker} {
                for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                    let result = BindAfterMarker(testCase.Source, marker, remainder)
                    let valueErrors = result
                        .Diagnostics
                        .Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0125")
                        .ToList()
                    Assert.NotEmpty(valueErrors)
                    Assert.All(
                        valueErrors,
                        (d ClassifiedDiagnostic) -> {
                            Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                            Assert.Equal("rest-of-statement", d.Reason)
                        }
                    )
                    Assert.DoesNotContain(
                        result.Diagnostics,
                        (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                    )
                }
            }
        }
    }

    @Fact
    func QualifiedTypeAndNamespaceReceivers_BeforeAndAfterNewline_AreFutureDependentRestOfStatement() {
        let cases = [](Name string, Source string, BeforeMarker string, AfterMarker string){
            ("qualified-clr-type-unimported", `package Repro

public class C {
    func M(v int32) int32 {
        let a = System.Math
            .Abs(v)
        return a
    }
}
`, "let a = System.Math", "let a = System.Math\n"),
            ("qualified-clr-type-imported", `package Repro

import System

public class C {
    func M(v int32) int32 {
        let a = System.Math
            .Abs(v)
        return a
    }
}
`, "let a = System.Math", "let a = System.Math\n"),
            ("qualified-clr-namespace", `package Repro

public class C {
    func M() int32 {
        let list = System.Collections
            .Generic.List[int32]()
        return list.Count
    }
}
`, "let list = System.Collections", "let list = System.Collections\n"),
            ("qualified-source-nested-type", `package Repro

public class Outer {
    public shared class Inner {
        public func IsOk(x int32) bool {
            return x > 0
        }
    }
}

public class C {
    func M(v int32) bool {
        let ok = Outer.Inner
            .IsOk(v)
        return ok
    }
}
`, "let ok = Outer.Inner", "let ok = Outer.Inner\n"),
            ("package-qualified-source-type", `package MyPkg

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        let ok = MyPkg.T
            .IsOk(v)
        return ok
    }
}
`, "let ok = MyPkg.T", "let ok = MyPkg.T\n"),
            ("nested-clr-enum", `package Repro

public class C {
    func M() System.Environment.SpecialFolder {
        let f = System.Environment.SpecialFolder
            .UserProfile
        return f
    }
}
`, "let f = System.Environment.SpecialFolder", "let f = System.Environment.SpecialFolder\n")
        }
        for testCase in cases {
            AssertCompleteHasNoDiagnostics(testCase.Source)
            for marker in[]string{testCase.BeforeMarker, testCase.AfterMarker} {
                for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                    let result = BindAfterMarker(testCase.Source, marker, remainder)
                    let receiverErrors = result
                        .Diagnostics
                        .Where(
                            (d ClassifiedDiagnostic) -> d.Diagnostic.Id == "GS0157" ||
                                d.Diagnostic.Id == "GS0158" ||
                                d.Diagnostic.Id == "GS0125" ||
                                d.Diagnostic.Id == "GS0124"
                        )
                        .ToList()
                    Assert.True(
                        receiverErrors.Count > 0,
                        "${testCase.Name} (${remainder}, marker '${marker.Replace("\n", "\\n")}'): diagnostics = ${string.Join("; ", result.Diagnostics)}"
                    )
                    Assert.All(
                        receiverErrors,
                        (d ClassifiedDiagnostic) -> {
                            Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                            Assert.Equal("rest-of-statement", d.Reason)
                        }
                    )
                    Assert.DoesNotContain(
                        result.Diagnostics,
                        (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                    )
                }
            }
        }
    }

    @Fact
    func OtherExpressionContextsAndTrailingTrivia_AfterNewline_AreFutureDependentRestOfStatement() {
        let cases = [](Name string, Source string){("return-expression", `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        return T
/*CUT*/            .IsOk(v)
    }
}
`), ("assignment-rhs", `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        var ok = false
        ok = T
/*CUT*/            .IsOk(v)
        return ok
    }
}
`), ("open-call-argument", `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func Take(b bool) {
    }

    func M(v int32) {
        this.Take(
            T
/*CUT*/                .IsOk(v)
        )
    }
}
`), ("expression-statement", `package Repro

public shared class T {
    public func Ping() {
    }
}

public class C {
    func M() {
        T
/*CUT*/            .Ping()
    }
}
`), ("trailing-line-comment-and-blank-lines", `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        let ok = T // trailing comment

/*CUT*/            .IsOk(v)
        return ok
    }
}
`), ("trailing-block-comment", `package Repro

public shared class T {
    public func IsOk(x int32) bool {
        return x > 0
    }
}

public class C {
    func M(v int32) bool {
        let ok = T /* comment */
/*CUT*/            .IsOk(v)
        return ok
    }
}
`)}
        for testCase in cases {
            AssertCompleteHasNoDiagnostics(testCase.Source.Replace("/*CUT*/", string.Empty))
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAtCut(testCase.Source, remainder)
                let diagnostic = AssertSingleDiagnostic(result, "GS0125")
                Assert.Equal(DiagnosticFinality.FutureDependent, diagnostic.Finality)
                Assert.Equal("rest-of-statement", diagnostic.Reason)
            }
        }
    }

    @Fact
    func UndefinedNameControl_AfterNewline_IsFinalInKeepDeclarationsAndLaterDeclarationInNothing() {
        const source = `package Repro

public class C {
    func M(v int32) bool {
        let ok = Undefined
            .IsOk(v)
        return ok
    }
}
`
        let beforeKeep = BindAfterMarker(source, "let ok = Undefined", PrefixRemainder.KeepDeclarations)
        let beforeKeepDiag = AssertSingleDiagnostic(beforeKeep, "GS0125")
        Assert.Equal(DiagnosticFinality.FutureDependent, beforeKeepDiag.Finality)
        Assert.Equal("rest-of-statement", beforeKeepDiag.Reason)

        let afterKeep = BindAfterMarker(source, "let ok = Undefined\n", PrefixRemainder.KeepDeclarations)
        let afterKeepDiag = AssertSingleDiagnostic(afterKeep, "GS0125")
        Assert.Equal(DiagnosticFinality.Final, afterKeepDiag.Finality)
        Assert.Equal(string.Empty, afterKeepDiag.Reason)

        let afterNothing = BindAfterMarker(source, "let ok = Undefined\n", PrefixRemainder.Nothing)
        let afterNothingDiag = AssertSingleDiagnostic(afterNothing, "GS0125")
        Assert.Equal(DiagnosticFinality.FutureDependent, afterNothingDiag.Finality)
        Assert.Equal("later-declaration", afterNothingDiag.Reason)
    }

    @Fact
    func VariableReceiverControl_HasNoFinalDiagnosticsAtAnyCut() {
        const source = `package Repro

public class C {
    let name string = "hello"

    func M() int32 {
        let n = this.name
            .Length
        return n
    }
}
`
        AssertCompleteHasNoDiagnostics(source)
        for marker in[]string{"let n = this.name", "let n = this.name\n"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let gs0100 = Assert.Single(result.Diagnostics)
                Assert.Equal("GS0100", gs0100.Diagnostic.Id)
                Assert.Equal(DiagnosticFinality.FutureDependent, gs0100.Finality)
                Assert.Equal("rest-of-body", gs0100.Reason)
            }
        }
    }

    @Fact
    func NegativeGuards_TokensAfterNameBeforeCutOrInvalidQualifiedMembers_RemainFinal() {
        let gs0125Cases = [](Name string, Source string){("explicit-semicolon", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func M() {
        let ok = T;
/*CUT*/
    }
}
`), ("next-statement-before-cut", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func M() {
        let ok = T
        let y = 1
/*CUT*/
    }
}
`), ("binary-operator-after-type", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func M() {
        let ok = T + 1
/*CUT*/
    }
}
`), ("parenthesized-type", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func M() {
        let ok = (T)
/*CUT*/
    }
}
`), ("closed-call-argument", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func Take(x bool) {}
    func M() {
        this.Take(T)
/*CUT*/
    }
}
`), ("comma-after-argument", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func Take(x bool, y int32) {}
    func M() {
        this.Take(T,
/*CUT*/
            1)
    }
}
`), ("open-brace-closes-if-condition", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func M(v int32) bool {
        if v == 0 || T {
/*CUT*/
            return true
        }
        return false
    }
}
`), ("closed-method-body", `package Repro
public shared class T { public func IsOk(x int32) bool { return x > 0 } }
public class C {
    func M() {
        let ok = T
    }
/*CUT*/
}
`)}
        for testCase in gs0125Cases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepDiag = AssertSingleDiagnostic(keepResult, "GS0125")
            Assert.Equal(DiagnosticFinality.Final, keepDiag.Finality)
            Assert.Equal(string.Empty, keepDiag.Reason)
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            let nothingDiag = AssertSingleDiagnostic(nothingResult, "GS0125")
            Assert.NotEqual("rest-of-statement", nothingDiag.Reason)
        }

        let qualifiedNegativeCases = [](Name string, Source string, ExpectedId string){
            ("unknown-static-member-on-clr-type", `package Repro
public class C {
    func M() {
        let a = System.Math.NoSuchMember
/*CUT*/
    }
}
`, "GS0158"),
            ("unknown-type-in-clr-namespace", `package Repro
public class C {
    func M() {
        let a = System.NoSuchType
/*CUT*/
    }
}
`, "GS0157"),
            ("unknown-member-on-source-type", `package Repro
public class Outer {
    public shared class Inner {}
}
public class C {
    func M() {
        let a = Outer.NoSuchMember
/*CUT*/
    }
}
`, "GS0158"),
            ("local-shadows-namespace", `package Repro
public class C {
    func M() {
        let System = 1
        let a = System.Math
/*CUT*/
    }
}
`, "GS0158")
        }
        for testCase in qualifiedNegativeCases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepDiag = AssertSingleDiagnostic(keepResult, testCase.ExpectedId)
            Assert.Equal(DiagnosticFinality.Final, keepDiag.Finality)
            Assert.Equal(string.Empty, keepDiag.Reason)
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            let nothingDiag = AssertSingleDiagnostic(nothingResult, testCase.ExpectedId)
            Assert.NotEqual("rest-of-statement", nothingDiag.Reason)
        }
    }

    @Fact
    func InaccessibleIntermediateNestedType_StaysFinalAfterNewline() {
        const source = `package Repro

public class Outer {
    private interface Hidden {
        public shared class Child {
            public func IsOk() bool {
                return true
            }
        }
    }
}

public class C {
    func M() bool {
        let x = Outer.Hidden.Child
/*CUT*/            .IsOk()
        return x
    }
}
`
        let keepResult = BindAtCut(source, PrefixRemainder.KeepDeclarations)
        let keepDiag = AssertSingleDiagnostic(keepResult, "GS0472")
        Assert.Equal(DiagnosticFinality.Final, keepDiag.Finality)
        Assert.Equal(string.Empty, keepDiag.Reason)
        let nothingResult = BindAtCut(source, PrefixRemainder.Nothing)
        let nothingDiag = AssertSingleDiagnostic(nothingResult, "GS0472")
        Assert.NotEqual("rest-of-statement", nothingDiag.Reason)
    }

    @Fact
    func ConstructedGenericNestedSourceType_AfterNewline_IsFutureDependentRestOfStatement() {
        const source = `package Repro

public class Outer[T] {
    public class Inner[U] {
        shared {
            public func Read() int32 {
                return 1
            }
        }
    }
}

public class C {
    func M() int32 {
        let a = Outer[int32].Inner[string]
            .Read()
        return a
    }
}
`
        AssertCompleteHasNoDiagnostics(source)
        for marker in[]string{"let a = Outer[int32].Inner[string]", "let a = Outer[int32].Inner[string]\n"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let receiverErrors = result
                    .Diagnostics
                    .Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id != "GS0100")
                    .ToList()
                Assert.NotEmpty(receiverErrors)
                Assert.All(
                    receiverErrors,
                    (d ClassifiedDiagnostic) -> {
                        Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                        Assert.Equal("rest-of-statement", d.Reason)
                    }
                )
                Assert.DoesNotContain(
                    result.Diagnostics,
                    (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                )
            }
        }
    }

    @Fact
    func ImportedNestedTypeOnConstructedGenericReceiver_AfterNewline_IsFutureDependentRestOfStatement() {
        let directory = CreateEmptyTestDirectory()
        try {
            let libraryPath = Path.Combine(directory, "glib.dll")
            EmitImportedGenericNestedLibrary(libraryPath)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            const source = `package consumer

public class C {
    func M() glib.Outer[int32].Color {
        let c = glib.Outer[int32].Color
            .Green
        return c
    }
}
`
            let completeTree = SyntaxTree.Parse(SourceText.From(source, "repro.gs"))
            let completeCompilation = Compilation(resolver, completeTree){IsLibrary = true}
            Assert.Empty(completeCompilation.GetDiagnostics())
            for marker in[]string{"let c = glib.Outer[int32].Color", "let c = glib.Outer[int32].Color\n"} {
                let index = source.IndexOf(marker, StringComparison.Ordinal)
                Assert.True(index >= 0)
                let cut = index + marker.Length
                for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                    let tree = SyntaxTree.Parse(SourceText.From(source, "repro.gs"))
                    let compilation = Compilation(resolver, tree){IsLibrary = true}
                    let result = compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
                    let receiverErrors = result
                        .Diagnostics
                        .Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id != "GS0100")
                        .ToList()
                    Assert.NotEmpty(receiverErrors)
                    Assert.All(
                        receiverErrors,
                        (d ClassifiedDiagnostic) -> {
                            Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                            Assert.Equal("rest-of-statement", d.Reason)
                        }
                    )
                    Assert.DoesNotContain(
                        result.Diagnostics,
                        (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                    )
                }
            }
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func InvalidQualifiedGenericConstraint_StaysFinalAfterNewline() {
        const source = `package Repro

public class C {
    func M() {
        let a = System.Nullable[string]
/*CUT*/
    }
}
`
        let keepResult = BindAtCut(source, PrefixRemainder.KeepDeclarations)
        let keepFinal = keepResult
            .Diagnostics
            .Where((d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final)
            .ToList()
        Assert.NotEmpty(keepFinal)
        let nothingResult = BindAtCut(source, PrefixRemainder.Nothing)
        Assert.DoesNotContain(nothingResult.Diagnostics, (d ClassifiedDiagnostic) -> d.Reason == "rest-of-statement")
    }

    @Fact
    func InvalidEnclosingConstraintOnNestedEnum_StaysFinalAfterNewline() {
        let cases = [](Name string, Source string){("unqualified-outer-invalid-constraint-nested-enum", `package Repro

public class Outer[T struct] {
    public enum Color {
        Green
    }
}

public class C {
    func M() {
        let c = Outer[string].Color
/*CUT*/
    }
}
`), ("package-qualified-outer-invalid-constraint-nested-enum", `package Repro

public class Outer[T struct] {
    public enum Color {
        Green
    }
}

public class C {
    func M() {
        let c = Repro.Outer[string].Color
/*CUT*/
    }
}
`)}
        for testCase in cases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepFinal = keepResult
                .Diagnostics
                .Where((d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final)
                .ToList()
            Assert.True(
                keepFinal.Count > 0,
                "${testCase.Name} (KeepDeclarations): expected Final diagnostic, got ${string.Join("; ", keepResult.Diagnostics)}"
            )
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            Assert.DoesNotContain(
                nothingResult.Diagnostics,
                (d ClassifiedDiagnostic) -> d.Reason == "rest-of-statement"
            )
        }
    }

    @Fact
    func NestedTypeArgumentConstraintViolation_UnqualifiedAndQualified_StayFinalAfterNewline() {
        let cases = [](Name string, Source string){("unqualified-comparer-bad-nested-arg", `package Repro

import System.Collections.Generic

public class Bad[T struct] {
}

public class C {
    func M() {
        let a = Comparer[Bad[string]]
/*CUT*/
    }
}
`), ("qualified-clr-comparer-bad-nested-arg", `package Repro

public class Bad[T struct] {
}

public class C {
    func M() {
        let a = System.Collections.Generic.Comparer[Bad[string]]
/*CUT*/
    }
}
`), ("package-qualified-source-bad-nested-arg", `package Repro

public class Bad[T struct] {
}

public class Outer[T] {
    public shared class Inner {
        public func Read() int32 {
            return 1
        }
    }
}

public class C {
    func M() {
        let a = Repro.Outer[Bad[string]].Inner
/*CUT*/
    }
}
`), ("unqualified-source-invalid-constraint", `package Repro

public class Bad[T struct] {
    shared {
        public func Read() int32 {
            return 1
        }
    }
}

public class C {
    func M() {
        let a = Bad[string]
/*CUT*/
    }
}
`)}
        for testCase in cases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepFinal = keepResult
                .Diagnostics
                .Where((d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final)
                .ToList()
            Assert.True(
                keepFinal.Count > 0,
                "${testCase.Name} (KeepDeclarations): expected Final diagnostic, got ${string.Join("; ", keepResult.Diagnostics)}"
            )
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            Assert.DoesNotContain(
                nothingResult.Diagnostics,
                (d ClassifiedDiagnostic) -> d.Reason == "rest-of-statement"
            )
        }
    }

    @Fact
    func PackageQualifiedConstructedGenericNestedSourceType_AfterNewline_IsFutureDependentRestOfStatement() {
        let positiveCases = [](Name string, Source string, BeforeMarker string, AfterMarker string){
            ("package-qualified-outer-generic-nested-nongeneric", `package Repro

public class Outer[T] {
    public shared class Inner {
        public func Read() int32 {
            return 1
        }
    }
}

public class C {
    func M() int32 {
        let a = Repro.Outer[int32].Inner
            .Read()
        return a
    }
}
`, "let a = Repro.Outer[int32].Inner", "let a = Repro.Outer[int32].Inner\n"),
            ("package-qualified-outer-generic-nested-generic", `package Repro

public class Outer[T] {
    public class Inner[U] {
        shared {
            public func Read() int32 {
                return 1
            }
        }
    }
}

public class C {
    func M() int32 {
        let a = Repro.Outer[int32].Inner[string]
            .Read()
        return a
    }
}
`, "let a = Repro.Outer[int32].Inner[string]", "let a = Repro.Outer[int32].Inner[string]\n")
        }
        for testCase in positiveCases {
            AssertCompleteHasNoDiagnostics(testCase.Source)
            for marker in[]string{testCase.BeforeMarker, testCase.AfterMarker} {
                for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                    let result = BindAfterMarker(testCase.Source, marker, remainder)
                    let receiverErrors = result
                        .Diagnostics
                        .Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id != "GS0100")
                        .ToList()
                    Assert.NotEmpty(receiverErrors)
                    Assert.All(
                        receiverErrors,
                        (d ClassifiedDiagnostic) -> {
                            Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                            Assert.Equal("rest-of-statement", d.Reason)
                        }
                    )
                    Assert.DoesNotContain(
                        result.Diagnostics,
                        (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                    )
                }
            }
        }

        const inaccessibleQualifiedSource = `package Repro

public class Outer[T] {
    private interface Hidden {
        public shared class Child {
            public func Read() int32 {
                return 1
            }
        }
    }
}

public class C {
    func M() int32 {
        let a = Repro.Outer[int32].Hidden.Child
/*CUT*/            .Read()
        return a
    }
}
`
        let keepResult = BindAtCut(inaccessibleQualifiedSource, PrefixRemainder.KeepDeclarations)
        let keepDiag = AssertSingleDiagnostic(keepResult, "GS0472")
        Assert.Equal(DiagnosticFinality.Final, keepDiag.Finality)
        Assert.Equal(string.Empty, keepDiag.Reason)
        let nothingResult = BindAtCut(inaccessibleQualifiedSource, PrefixRemainder.Nothing)
        let nothingDiag = AssertSingleDiagnostic(nothingResult, "GS0472")
        Assert.NotEqual("rest-of-statement", nothingDiag.Reason)
    }

    @Fact
    func AmbiguousImportedTypeReceiver_StaysFinalAfterNewline() {
        let directory = CreateEmptyTestDirectory()
        try {
            let libAPath = Path.Combine(directory, "alib.dll")
            let libBPath = Path.Combine(directory, "blib.dll")
            EmitSimpleLibrary(libAPath, "alib", `package A

public class Outer {
    public shared class Inner {
        public func Read() int32 {
            return 1
        }
    }
}
`)
            EmitSimpleLibrary(libBPath, "blib", `package B

public class Outer {
}
`)
            using let resolver = ReferenceResolver.WithReferences([]string{libAPath, libBPath})
            const source = `package consumer

import A
import B

public class C {
    func M() int32 {
        let x = Outer.Inner
/*CUT*/            .Read()
        return x
    }
}
`
            let cut = source.IndexOf("/*CUT*/", StringComparison.Ordinal)
            Assert.True(cut >= 0)
            let cleanSource = source.Replace("/*CUT*/", string.Empty)
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let tree = SyntaxTree.Parse(SourceText.From(cleanSource, "repro.gs"))
                let compilation = Compilation(resolver, tree){IsLibrary = true}
                let result = compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
                let gs0547 = AssertSingleDiagnostic(result, "GS0547")
                if remainder == PrefixRemainder.KeepDeclarations {
                    Assert.Equal(DiagnosticFinality.Final, gs0547.Finality)
                    Assert.Equal(string.Empty, gs0547.Reason)
                } else {
                    Assert.NotEqual("rest-of-statement", gs0547.Reason)
                }
            }
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func SourceGenericOuterWithNestedEnum_AfterNewline_IsFutureDependentRestOfStatement() {
        const source = `package Repro

public class Outer[T] {
    public enum Color {
        Green
    }
}

public class C {
    func M() Outer[int32].Color {
        let c = Outer[int32].Color
            .Green
        return c
    }
}
`
        AssertCompleteHasNoDiagnostics(source)
        for marker in[]string{"let c = Outer[int32].Color", "let c = Outer[int32].Color\n"} {
            for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
                let result = BindAfterMarker(source, marker, remainder)
                let receiverErrors = result
                    .Diagnostics
                    .Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id != "GS0100")
                    .ToList()
                Assert.NotEmpty(receiverErrors)
                Assert.All(
                    receiverErrors,
                    (d ClassifiedDiagnostic) -> {
                        Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                        Assert.Equal("rest-of-statement", d.Reason)
                    }
                )
                Assert.DoesNotContain(
                    result.Diagnostics,
                    (d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final
                )
            }
        }
    }

    @Fact
    func InvalidInterfaceGenericConstraint_StaysFinalAfterNewline() {
        let cases = [](Name string, Source string){("unqualified-interface-invalid-constraint", `package Repro

public interface Bad[T struct] {
}

public class C {
    func M() {
        let a = Bad[string]
/*CUT*/
    }
}
`), ("package-qualified-interface-invalid-constraint", `package Repro

public interface Bad[T struct] {
}

public class C {
    func M() {
        let a = Repro.Bad[string]
/*CUT*/
    }
}
`)}
        for testCase in cases {
            let keepResult = BindAtCut(testCase.Source, PrefixRemainder.KeepDeclarations)
            let keepFinal = keepResult
                .Diagnostics
                .Where((d ClassifiedDiagnostic) -> d.Finality == DiagnosticFinality.Final)
                .ToList()
            Assert.True(
                keepFinal.Count > 0,
                "${testCase.Name} (KeepDeclarations): expected Final diagnostic, got ${string.Join("; ", keepResult.Diagnostics)}"
            )
            let nothingResult = BindAtCut(testCase.Source, PrefixRemainder.Nothing)
            Assert.DoesNotContain(
                nothingResult.Diagnostics,
                (d ClassifiedDiagnostic) -> d.Reason == "rest-of-statement"
            )
        }
    }

    @Fact
    func ObsoleteTypeArgumentWarning_StaysFinalWhileStandaloneReceiverErrorIsRestOfStatement() {
        const source = `package Repro

import System

@Obsolete("old")
public class OldArg {
}

public class Outer[T] {
    public shared class Inner {
        public func Read() int32 {
            return 1
        }
    }
}

public class C {
    func M() int32 {
        let a = Outer[OldArg].Inner
/*CUT*/            .Read()
        return a
    }
}
`
        for remainder in[]PrefixRemainder{PrefixRemainder.KeepDeclarations, PrefixRemainder.Nothing} {
            let result = BindAtCut(source, remainder)
            let obsolete = AssertSingleDiagnostic(result, "GS0204")
            if remainder == PrefixRemainder.KeepDeclarations {
                Assert.Equal(DiagnosticFinality.Final, obsolete.Finality)
                Assert.Equal(string.Empty, obsolete.Reason)
            } else {
                Assert.NotEqual("rest-of-statement", obsolete.Reason)
            }
            let receiverErrors = result
                .Diagnostics
                .Where((d ClassifiedDiagnostic) -> d.Diagnostic.IsError && d.Diagnostic.Id != "GS0100")
                .ToList()
            Assert.NotEmpty(receiverErrors)
            Assert.All(
                receiverErrors,
                (d ClassifiedDiagnostic) -> {
                    Assert.Equal(DiagnosticFinality.FutureDependent, d.Finality)
                    Assert.Equal("rest-of-statement", d.Reason)
                }
            )
        }
    }

    shared {
        private func EmitSimpleLibrary(outputPath string, assemblyName string, source string) {
            let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source))){IsLibrary = true}
            using let output = File.Create(outputPath)
            let result = compilation.Emit(output, pdbStream: nil, refStream: nil, assemblyName: assemblyName)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        }

        private func EmitImportedGenericNestedLibrary(outputPath string) {
            let compilation = Compilation(SyntaxTree.Parse(SourceText.From(`package glib

public struct Outer[T] {
    public enum Color { Red = 4, Green = 5, Blue = 6 }

    public struct Mid {
        public enum Tone { Red = 7, Green = 8, Blue = 9 }
    }
}`))){IsLibrary = true}
            using let output = File.Create(outputPath)
            let result = compilation.Emit(output, pdbStream: nil, refStream: nil, assemblyName: "glib")
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        }

        private func CreateEmptyTestDirectory() string {
            let root = Path.Combine(Environment.CurrentDirectory, "TestArtifacts")
            Directory.CreateDirectory(root)
            let path = Path.Combine(root, "Issue6452-${Guid.NewGuid():N}")
            Directory.CreateDirectory(path)
            return path
        }

        private func AssertCompleteHasNoDiagnostics(source string) {
            let tree = SyntaxTree.Parse(SourceText.From(source, "repro.gs"))
            let compilation = Compilation(tree)
            compilation.IsLibrary = true
            Assert.Empty(compilation.GetDiagnostics())
        }

        private func BindAfterMarker(source string, marker string, remainder PrefixRemainder) PrefixBindResult {
            let index = source.IndexOf(marker, StringComparison.Ordinal)
            Assert.True(index >= 0, "Marker not found: ${marker}")
            let cut = index + marker.Length
            let tree = SyntaxTree.Parse(SourceText.From(source, "repro.gs"))
            let compilation = Compilation(tree)
            compilation.IsLibrary = true
            return compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
        }

        private func BindAtCut(source string, remainder PrefixRemainder) PrefixBindResult {
            let cut = source.IndexOf("/*CUT*/", StringComparison.Ordinal)
            Assert.True(cut >= 0)
            let tree = SyntaxTree.Parse(SourceText.From(source.Replace("/*CUT*/", string.Empty), "repro.gs"))
            let compilation = Compilation(tree)
            compilation.IsLibrary = true
            return compilation.BindPrefix(tree, cut, PrefixBindOptions(remainder, includeScope: false))
        }

        private func AssertSingleDiagnostic(result PrefixBindResult, id string) ClassifiedDiagnostic {
            let matching = result.Diagnostics.Where((d ClassifiedDiagnostic) -> d.Diagnostic.Id == id).ToList()
            Assert.Single(matching)
            return matching[0]
        }
    }
}
