// <copyright file="Issue6405LambdaParameterMismatchDiagnosticTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import GSharp.Core.Tests.CodeAnalysis.Symbols
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// Issue #6405: when an explicitly typed lambda parameter does not accept the
/// inferred delegate parameter type on imported extension methods, generic
/// instance methods, generic static methods, or user-defined generic/extension
/// methods, report GS0155/GS0156 on the lambda parameter type instead of only
/// GS0159 ("Cannot find function") or GS0267 ("No applicable overload").
class Issue6405LambdaParameterMismatchDiagnosticTests {
    @Theory
    @InlineData("extension-single", "List[string]().Single((s int32) -> true)", "GS0155", "int32")
    @InlineData("extension-where", "List[int64]().Where((v string) -> v == \"a\")", "GS0155", "string")
    @InlineData(
        "generic-instance-convertall",
        "List[string]().ConvertAll((s int32) -> s.ToString())",
        "GS0155",
        "int32"
    )
    @InlineData(
        "generic-instance-convertall-explicit",
        "List[string]().ConvertAll[string]((s int32) -> s.ToString())",
        "GS0155",
        "int32"
    )
    @InlineData("generic-static-findindex", "Array.FindIndex([]string{\"a\"}, (s int32) -> true)", "GS0155", "int32")
    @InlineData("extension-select-open-return", "List[string]().Select((s int32) -> s + 1)", "GS0155", "int32")
    @InlineData("extension-where-arity2", "List[string]().Where((s int32, i int32) -> true)", "GS0155", "int32")
    @InlineData("slice-extension-single", "[]string{\"a\"}.Single((s int32) -> true)", "GS0155", "int32")
    @InlineData("static-extension-single", "Enumerable.Single(List[string](), (s int32) -> true)", "GS0155", "int32")
    @InlineData(
        "generic-static-convertall",
        "Array.ConvertAll([]string{\"a\"}, (s int32) -> s.ToString())",
        "GS0155",
        "int32"
    )
    @InlineData(
        "reordered-named-convertall",
        "Array.ConvertAll(converter: (s int32) -> s.ToString(), array: []string{\"a\"})",
        "GS0155",
        "int32"
    )
    @InlineData(
        "reordered-named-findindex",
        "Array.FindIndex(match: (s int32) -> true, array: []string{\"a\"})",
        "GS0155",
        "int32"
    )
    @InlineData("nullable-value-element-single", "List[int32?]().Single((n int32) -> true)", "GS0156", "int32")
    @InlineData(
        "nullable-ref-element-findindex",
        "Array.FindIndex([]string?{\"a\"}, (s int32) -> true)",
        "GS0155",
        "int32"
    )
    @InlineData(
        "tuple-extension-single",
        "List[(int32, string)]().Single((p (int32, int32)) -> true)",
        "GS0155",
        "(int32, int32)"
    )
    func ImportedCall_ExplicitLambdaParameterMismatch_ReportsMismatchWithoutGS0159(
        name string,
        call string,
        expectedId string,
        expectedSnippet string
    ) {
        let source = "import System\nimport System.Collections.Generic\nimport System.Linq\n\nfunc Check() {\n    let r = " +
            call +
            "\n}\n"
        let (errors, tree, compilation) = BindWithModel(source, "issue6405_" + name + ".gs")
        let error = Assert.Single(errors)
        Assert.Equal(expectedId, error.Id)
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.Equal(expectedSnippet, Snippet(source, error))

        // SemanticModel queries over the invalid call and lambda must produce sound, clean answers.
        let model = compilation.GetSemanticModel(tree)
        let calls = Descendants(tree.Root).OfType[CallExpressionSyntax]().ToArray()
        Assert.NotEmpty(calls)
        for c in calls {
            let symbolInfo = model.GetSymbolInfo(c)
            let typeInfo = model.GetTypeInfo(c)
            if typeInfo.Type != nil {
                Assert.True(symbolInfo.Symbol != nil || typeInfo.Type == TypeSymbol.Error)
            }
        }
        let lambdas = Descendants(tree.Root).OfType[LambdaExpressionSyntax]().ToArray()
        Assert.NotEmpty(lambdas)
        for l in lambdas {
            let lambdaType = model.GetTypeInfo(l).Type
            Assert.IsAssignableFrom[FunctionTypeSymbol](lambdaType)
            Assert.Equal(l.Parameters.Count, cast[FunctionTypeSymbol](lambdaType!!).Arity)
            let lambdaSymbol = Assert.IsAssignableFrom[FunctionSymbol](model.GetSymbolInfo(l).Symbol)
            Assert.Equal(l.Parameters.Count, lambdaSymbol.Parameters.Length)
        }
    }

    @Fact
    func Issue6405ExactFourLineRepro_ReportsFourGS0155AndZeroGS0159() {
        const source = `import System
import System.Collections.Generic
import System.Linq

func Check() {
    let a = List[string]().Single((s int32) -> true)
    let b = List[int64]().Where((v string) -> v == "a")
    let c = List[string]().ConvertAll((s int32) -> s.ToString())
    let d = Array.FindIndex([]string{"a"}, (s int32) -> true)
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_repro.gs")
        Assert.Equal(4, errors.Length)
        Assert.All(errors, (d Diagnostic) -> Assert.Equal("GS0155", d.Id))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0159")
        let snippets = errors.Select((d Diagnostic) -> Snippet(source, d)).ToArray()
        Assert.Equal([]string{"int32", "string", "int32", "int32"}, snippets)
    }

    @Fact
    func UserDefinedGenericAndExtensionOverloads_ReportGS0155WithoutGS0160OrGS0267() {
        const source = `import System
import System.Collections.Generic

class Box[T] {
    init() {}
    func Apply(f (T) -> bool) bool -> false
    func Apply(f (T, int32) -> bool) bool -> false
}

func (xs List[T]) MyWhere[T](pred (T) -> bool) bool -> false
func (xs List[T]) MyWhere[T](pred (T, int32) -> bool) bool -> false

func MyFind[T](xs []T, pred (T) -> bool) int32 -> 0
func MyFind[T](xs []T, pred (T, int32) -> bool) int32 -> 0

func Check() {
    let a = Box[string]().Apply((s int32) -> true)
    let b = List[string]().MyWhere((s int32) -> true)
    let c = MyFind([]string{"a"}, (s int32) -> true)
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_user_generics.gs")
        let actualSummary = string.Join(
            " | ",
            errors.Select((d Diagnostic) -> d.Id + " (" + Snippet(source, d) + "): " + d.Message)
        )
        Assert.True(errors.Length == 3, actualSummary)
        Assert.All(errors, (d Diagnostic) -> Assert.Equal("GS0155", d.Id))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0159" || d.Id == "GS0160" || d.Id == "GS0267")
        Assert.All(errors, (d Diagnostic) -> Assert.Equal("int32", Snippet(source, d)))
    }

    @Fact
    func SourceEnumerable_ImportedExtensionSingle_ReportsGS0155WithoutGS0159() {
        const source = `import System
import System.Collections
import System.Collections.Generic
import System.Linq

class StringSeq : IEnumerable[string] {
    init() {}
    func GetEnumerator() IEnumerator[string] -> List[string]().GetEnumerator()
    private func (IEnumerable) GetEnumerator() IEnumerator -> GetEnumerator()
}

func Check() {
    let r = StringSeq().Single((s int32) -> true)
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_source_enumerable.gs")
        let error = Assert.Single(errors)
        Assert.Equal("GS0155", error.Id)
        Assert.Equal("int32", Snippet(source, error))
    }

    @Fact
    func ValidOverloadSelection_SecondOverloadMatchingExplicitLambda_SucceedsWithZeroErrors() {
        const source = `import System
import System.Collections.Generic
import System.Linq

class Picker {
    init() {}
    func Choose(f (string) -> bool) int32 -> 1
    func Choose(f (int32) -> bool) int32 -> 2
}

func Pick(f (string) -> bool) int32 -> 1
func Pick(f (int32) -> bool) int32 -> 2

func Check() {
    let a = Picker().Choose((n int32) -> n > 0)
    let b = Picker().Choose((s string) -> s.Length > 0)
    let c = Pick((n int32) -> n > 0)
    let d = Pick((s string) -> s.Length > 0)
    let e = List[string]().Single((s string) -> s == "a")
    let f = List[int64]().Where((v int64) -> v > 0)
    let g = List[string]().ConvertAll((s string) -> s.Length)
    let h = Array.FindIndex([]string{"a"}, (s string) -> s == "a")
    let i = List[string?]().Single((s string) -> true)
    let j = System.Collections.Concurrent.ConcurrentDictionary[string, int64]().AddOrUpdate[int64](
        "k",
        (key string, delta int64) -> delta,
        (key string, value int64, delta int64) -> value + delta,
        1
    )
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_valid_overloads.gs")
        Assert.Empty(errors)
    }

    @Theory
    @InlineData("misspelled-extension", "List[string]().Singl((s int32) -> true)", "GS0159")
    @InlineData("wrong-lambda-arity", "List[string]().Single((s int32, t int32) -> true)", "GS0159")
    @InlineData("wrong-non-lambda-arg", "Array.FindIndex(123, (s int32) -> true)", "GS0159")
    @InlineData("return-type-mismatch-only", "List[string]().Single((s string) -> 123)", "GS0159")
    func NonLambdaParameterMismatch_KeepsGS0159(name string, call string, expectedId string) {
        let source = "import System\nimport System.Collections.Generic\nimport System.Linq\n\nfunc Check() {\n    let r = " +
            call +
            "\n}\n"
        let (errors, _, _) = BindWithModel(source, "issue6405_control_" + name + ".gs")
        let error = Assert.Single(errors)
        Assert.Equal(expectedId, error.Id)
    }

    @Fact
    func AmbiguousSameArityOverloads_DoNotReportMisleadingMismatch() {
        const source = `import System

class Picker {
    init() {}
    func Choose(f (string) -> bool) int32 -> 1
    func Choose(f (int32) -> bool) int32 -> 2
}

func Check() {
    let a = Picker().Choose((d float64) -> d > 0.0)
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_ambiguous_same_arity.gs")
        let error = Assert.Single(errors)
        Assert.Equal("GS0160", error.Id)
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func EnclosingMissingCall_KeepsItsGS0159() {
        const source = `import System
import System.Collections.Generic
import System.Linq

func Check() {
    let r = "".Fnd(List[string]().Single((s int32) -> true))
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_enclosing.gs")
        let summary = errors
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .Select((d Diagnostic) -> d.Id + " " + Snippet(source, d))
            .ToArray()
        Assert.Equal([]string{"GS0159 Fnd(List[string]().Single((s int32) -> true))", "GS0155 int32"}, summary)
    }

    @Fact
    func LambdaWithBodyErrorAndParameterMismatch_DoesNotDuplicateBodyDiagnostic() {
        const source = `import System
import System.Collections.Generic
import System.Linq

func Check() {
    let r = List[string]().Single((s int32) -> s.NoSuchProp)
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_no_dup_body.gs")
        let ids = errors.Select((d Diagnostic) -> d.Id).ToArray()
        Assert.Equal(1, ids.Count((id string) -> id == "GS0158"))
        Assert.Equal(1, ids.Count((id string) -> id == "GS0155"))
        Assert.DoesNotContain("GS0159", ids)
    }

    @Theory
    @InlineData(
        "explicit-type-args-wrong-array-convertall",
        "Array.ConvertAll[int32, string]([]string{\"a\"}, (s int32) -> s.ToString())"
    )
    @InlineData(
        "explicit-type-args-wrong-array-findindex",
        "Array.FindIndex[int32]([]string{\"a\"}, (s int64) -> true)"
    )
    @InlineData("ref-kind-mismatch-not-type-conversion", "List[int32]().Single((ref n int64) -> true)")
    @InlineData("nil-start-index-findindex", "Array.FindIndex([]string{\"a\"}, nil, (n int32) -> true)")
    func InapplicableNonLambdaOrRefKindMismatch_DoesNotBlameLambdaParameter(name string, call string) {
        let source = "import System\nimport System.Collections.Generic\nimport System.Linq\n\nfunc Check() {\n    let r = " +
            call +
            "\n}\n"
        let (errors, _, _) = BindWithModel(source, "issue6405_r1_guard_" + name + ".gs")
        let error = Assert.Single(errors)
        Assert.Equal("GS0159", error.Id)
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func ImportedConstraintsAndMissingRequiredArgument_DoNotReportSpuriousLambdaMismatch() {
        const csSource = `
#nullable enable
using System;
namespace Contract6405 {
    public static class ConstrainedHost {
        public static TOut RunStruct<T, TOut>(T value, Func<T, TOut> f) where T : struct => f(value);
        public static TOut RunRequired<T, TOut>(T value, Func<T, TOut> f, int required) => f(value);
        public static TOut RunSibling<T, U, TOut>(T value, U other, Func<T, TOut> f) where T : U => f(value);
        public static TOut RunIntArg<TOut>(int count, Func<string, TOut> f) => f("");
        public static TOut RunNonNullArg<TOut>(string text, Func<string, TOut> f) => f(text);
        public static TOut RunRefArg<TOut>(ref string text, Func<string, TOut> f) => f(text);
        public static TOut RunValArg<TOut>(string text, Func<string, TOut> f) => f(text);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "Contract6405Constraints")
        const gsSource = `import System
import Contract6405

func Check(maybeText string?) {
    var mutText = "hi"
    let roText = "hi"
    let a = ConstrainedHost.RunStruct[string, int32]("hi", (n int32) -> n)
    let b = ConstrainedHost.RunRequired("hi", (n int32) -> n)
    let c = ConstrainedHost.RunSibling[string, int32, int32]("hi", 1, (n int32) -> n)
    let d = ConstrainedHost.RunIntArg(nil, (n int32) -> n)
    let e = ConstrainedHost.RunNonNullArg(maybeText, (n int32) -> n)
    let f = ConstrainedHost.RunRefArg(mutText, (n int32) -> n)
    let g = ConstrainedHost.RunRefArg(out mutText, (n int32) -> n)
    let h = ConstrainedHost.RunRefArg(ref roText, (n int32) -> n)
    let i = ConstrainedHost.RunValArg(ref mutText, (n int32) -> n)
    let j = ConstrainedHost.RunRefArg[int32](out mutText, (n int32) -> n)
    let k = ConstrainedHost.RunNonNullArg[int32](maybeText, (n int32) -> n)
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r1_constraints.gs", []string{fixture.AssemblyPath})
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
        Assert.Equal(10, errors.Count((d Diagnostic) -> d.Id == "GS0159"))
        Assert.True(errors.Length >= 11)

        // Control: when `ref` storage and modifier ARE valid (inferred or explicit type arg), the lambda mismatch IS reported.
        const validRefSource = `import System
import Contract6405

func Check() {
    var mutText = "hi"
    let okRef = ConstrainedHost.RunRefArg(ref mutText, (n int32) -> n)
    let okExplicitRef = ConstrainedHost.RunRefArg[int32](ref mutText, (n int32) -> n)
}
`
        let (validRefErrors, _, _) = BindWithModel(
            validRefSource,
            "issue6405_r2_valid_ref.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal(2, validRefErrors.Length)
        Assert.All(
            validRefErrors,
            (d Diagnostic) -> {
                Assert.Equal("GS0155", d.Id)
                Assert.Equal("int32", Snippet(validRefSource, d))
            }
        )
    }

    @Fact
    func AllowNullExtensionReceiver_StaticExtensionInferredConstraint_AndSourceInterfaceConstraint_AreHandledCleanly() {
        const csSource = `
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
namespace Contract6405R3 {
    public interface IFoo6405 {}
    public class GenericBox6405<T> {}
    public delegate R RefMap6405<T, R>(ref T x);
    public delegate R InMap6405<T, R>(in T x);
    public static class Extensions6405 {
        public static TOut MapAllowNull<TOut>([AllowNull] this string source, Func<string, TOut> f) => f(source ?? "");
        public static TOut RunFoo<T, TOut>(T value, Func<T, TOut> f) where T : IFoo6405 => f(value);
        public static TOut PickUninferable<R, TOut>(R value, Func<string, TOut> f) => f("");
        public static R PickSharedReturn<R>(R value, Func<string, R> f) => f("");
        public static R MapOptional<R>(Func<string, R> f, R other = default!) => f("");
        public static R OnlyStruct<R>(Func<string, R> f) where R : struct => f("");
        public static T OnlyClrDep<T, U>(U u, Func<string, T> f) where U : T => f("");
        public static TOut MutateRef<TOut>(this ref long x, Func<string, TOut> f) => f("");
        public static TOut ParamsAllowNull<TOut>(Func<string, TOut> f, [AllowNull] params string[] items) => f("");
        public static int MapOverloaded<T>(T seed, Func<string, int> f) => f("");
        public static bool MapOverloaded<T>(T seed, Func<string, bool> f) => f("");
        public static int MapInArg<T>(in T seed, Func<string, int> f) => f("");
        public static bool MapInArg<T>(in T seed, Func<string, bool> f) => f("");
        public static int MapGenericInput<T>(T seed, Func<T, int> f) => f(seed);
        public static bool MapGenericInput<T>(T seed, Func<T, bool> f) => f(seed);
        public static int MapObjOrInt<T>(T seed, Func<T, int> f) => f(seed);
        public static bool MapObjOrInt<T>(T seed, Func<T, bool> f) => f(seed);
        public static int MapObjOrInt<T>(int seed, Func<string, int> f) => f("");
        public static R MapByRef<T, R>(T seed, RefMap6405<T, R> f) => f(ref seed);
        public static R MapByRef<T, R>(T seed, InMap6405<T, R> f) => f(in seed);
        extension<T>(GenericBox6405<T>) {
            public static TOut MakeConstrained<R, TOut>(R extra, Func<T, TOut> f) where R : struct => f(default!);
            public static bool PickStaticUninferable<R>(R extra, Func<T, bool> f) => f(default!);
            public static R MapExtByRef<R>(RefMap6405<T, R> f) { T v = default!; return f(ref v); }
            public static R MapExtByRef<R>(InMap6405<T, R> f) { T v = default!; return f(in v); }
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r3-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(dir, "Contract6405R3", csSource)
            const gsSource = `import System
import Contract6405R3

class MyFoo : IFoo6405 {
    init() {}
}

func Check(maybe string?) {
    var narrow int32 = 1
    let roLong int64 = 1
    var rwLong int64 = 1
    let a = maybe.MapAllowNull((n int32) -> n)
    let b = Extensions6405.RunFoo(MyFoo(), (n int32) -> n)
    let c = GenericBox6405[string].MakeConstrained("not-struct", (n int32) -> n)
    let d = Extensions6405.PickUninferable(nil, (n int32) -> n)
    let e = GenericBox6405[string].PickStaticUninferable(nil, (n int32) -> true)
    let f = Extensions6405.PickSharedReturn(nil, (n int32) -> true)
    let g = Extensions6405.PickSharedReturn("hi", (n int32) -> "ok")
    let h = Extensions6405.MapOptional((n int32) -> n)
    let i = Extensions6405.MapOptional((n int32) -> true, nil)
    let j = Extensions6405.OnlyStruct((n int32) -> "hi")
    let k = Extensions6405.OnlyClrDep("hi", (n int32) -> 1)
    let l = narrow.MutateRef((s int32) -> s)
    let m = roLong.MutateRef((s int32) -> s)
    let n = rwLong.MutateRef((s int32) -> s)
    let p = Extensions6405.ParamsAllowNull((n int32) -> n, maybe)
    let q = Extensions6405.ParamsAllowNull((n int32) -> n, nil)
    let okExplicitPartial = Extensions6405.MapOverloaded[int32](1, s -> s.Length)
    let okExplicitByte = Extensions6405.MapOverloaded[uint8](1, s -> s.Length)
    let okExplicitIn = Extensions6405.MapInArg[int32](in narrow, s -> s.Length)
    let okExplicitObj = Extensions6405.MapObjOrInt[object]("x", a -> 1)
    let okExplicitLong = Extensions6405.MapGenericInput[int64](1, a -> 1)
    let okRefMap = Extensions6405.MapByRef(1, (in n) -> n + 1)
    let okExtRefMap = GenericBox6405[int32].MapExtByRef((in n) -> n + 1)
}
`
            let (errors, _, _) = BindWithModel(gsSource, "issue6405_r3_steering.gs", []string{assemblyPath})
            let ids = errors.Select((d Diagnostic) -> d.Id).ToArray()
            Assert.Equal(
                []string{
                    "GS0155",
                    "GS0155",
                    "GS0159",
                    "GS0159",
                    "GS0159",
                    "GS0159",
                    "GS0155",
                    "GS0155",
                    "GS0159",
                    "GS0159",
                    "GS0159",
                    "GS0159",
                    "GS0159",
                    "GS0155",
                    "GS0159",
                    "GS0155"
                },
                ids
            )
        } finally {
            if Directory.Exists(dir) {
                Directory.Delete(dir, recursive: true)
            }
        }
    }

    @Fact
    func UninferableOrConstrainedSourceGenericOverloads_DeclineRecoveryAndKeepOverloadDiagnostic() {
        const source = `import System

func PickSource[R](f (string) -> bool) int32 -> 1
func PickSource[R](f (string, int32) -> bool) int32 -> 2

func OnlySourceStruct[R struct](f (string) -> R) R -> f("")
func OnlySourceStruct[R struct](f (string, int32) -> R) R -> f("", 0)

func PickSourceShared[R](value R, f (string) -> R) R -> f("")
func PickSourceShared[R](value R, f (string, int32) -> R) R -> f("", 0)

func OnlySourceDep[T, U T](u U, f (string) -> T) T -> f("")
func OnlySourceDep[T, U T](u U, f (string, int32) -> T) T -> f("", 0)

func Check() {
    let a = PickSource((n int32) -> true)
    let b = OnlySourceStruct((n int32) -> "hi")
    let c = OnlySourceStruct((n int32) -> throw Exception())
    let d = PickSourceShared(nil, (n int32) -> true)
    let e = PickSourceShared(nil, (n int32) -> throw Exception())
    let f = OnlySourceDep("hi", (n int32) -> throw Exception())
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_r6_source_generic.gs")
        let ids = errors.Select((d Diagnostic) -> d.Id).ToArray()
        Assert.Equal([]string{"GS0160", "GS0152", "GS0160", "GS0154", "GS0155", "GS0160", "GS0160"}, ids)
        Assert.Equal("n", Snippet(source, errors[4]))

        // Control: omitted optional parameter typed by R does NOT disqualify unconstrained return-only R.
        const optSource = `import System

func PickOpt[R](f (string) -> R, other R = default(R)) R -> f("")
func PickOpt[R](f (string, int32) -> R, other R = default(R)) R -> f("", 0)

func Check() {
    let ok = PickOpt((n int32) -> throw Exception())
}
`
        let (optErrors, _, _) = BindWithModel(optSource, "issue6405_r6_source_optional.gs")
        let optErr = Assert.Single(optErrors)
        Assert.Equal("GS0155", optErr.Id)
        Assert.Equal("int32", Snippet(optSource, optErr))

        // Control (PRRT_kwDOCzQNb87BQYIk): ordinary untyped lambda inference ignores ref-kind disagreement
        // across overloads so the matching by-value overload is selected without GS0304.
        const refPredSource = `import System

delegate RefPred6405(ref n int32) bool;

class RefPicker6405 {
    init() {}
    func Choose(f RefPred6405) int32 -> 1
    func Choose(f (int32) -> bool) int32 -> 2
}

func Check() {
    let ok = RefPicker6405().Choose(n -> n > 0)
}
`
        let (refPredErrors, _, _) = BindWithModel(refPredSource, "issue6405_r8_refpred_untyped.gs")
        Assert.Empty(refPredErrors)
    }

    @Fact
    func ImportedPartialRecovery_PreservesCanonicalDeclarationNullability() {
        const csSource = `
#nullable enable
using System;
namespace Contract6405Null {
    public static class AnnotatedHost {
        public static TOut TransformNullable<TOut>(Func<string?, TOut> f) => f(null);
        public static TOut TransformNonNull<TOut>(Func<string, TOut> f) => f("");
    }
}
#nullable disable
namespace Contract6405Null {
    public static class ObliviousHost {
        public static TOut TransformOblivious<TOut>(Func<string, TOut> f) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "Contract6405Nullability")
        const gsSource = `import System
import Contract6405Null

func Check() {
    let a = AnnotatedHost.TransformNullable((n int32) -> n)
    let b = AnnotatedHost.TransformNonNull((n int32) -> n)
    let c = ObliviousHost.TransformOblivious((n int32) -> n)
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r1_nullability.gs", []string{fixture.AssemblyPath})
        Assert.Equal(3, errors.Length)
        Assert.All(errors, (d Diagnostic) -> Assert.Equal("GS0155", d.Id))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.Contains("string?", errors[0].Message, StringComparison.Ordinal)
        Assert.Contains("'string'", errors[1].Message, StringComparison.Ordinal)
        Assert.Contains("string!", errors[2].Message, StringComparison.Ordinal)
    }

    @Fact
    func ExplicitlyTypedAsyncLambda_OverloadedUserMethod_ReportsGS0155WithoutGS0160OrGS0267() {
        const source = `import System
import System.Threading.Tasks

class AsyncPicker {
    init() {}
    func Choose(f (string) -> Task[bool]) int32 -> 1
    func Choose(f (string, int32) -> Task[bool]) int32 -> 2
}

func Check() {
    let ok = AsyncPicker().Choose(async (s string) -> true)
    let bad = AsyncPicker().Choose(async (n int32) -> true)
}
`
        let (errors, _, _) = BindWithModel(source, "issue6405_r1_async.gs")
        let error = Assert.Single(errors)
        Assert.Equal("GS0155", error.Id)
        Assert.Equal("int32", Snippet(source, error))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0160" || d.Id == "GS0267")
    }

    @Fact
    func RecoveryControls_AnalyzerDriverAndBindPrefix_RemainSoundOnInvalidCall() {
        const source = `import System
import System.Collections.Generic
import System.Linq

func Check() {
    let a = List[string]().Single((s int32) -> true)
    let b = Array.ConvertAll(converter: (s int32) -> s.ToString(), array: []string{"a"})
}
`
        using let references = ReferenceResolver.WithReferences(HostRuntime.Assemblies())
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6405_r1_controls.gs"))
        let compilation = Compilation(references, tree)
        let errors = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToImmutableArray()
        Assert.Equal(2, errors.Length)
        Assert.All(errors, (d Diagnostic) -> Assert.Equal("GS0155", d.Id))

        // Analyzer driver executes real syntax and bound-node callbacks cleanly without crashing.
        let probe = RecoveryProbeAnalyzer()
        let analyzerDiagnostics = GSharpAnalyzerDriver.Run(
            compilation,
            ImmutableArray.Create[GSharpDiagnosticAnalyzer](probe)
        )
        Assert.DoesNotContain(analyzerDiagnostics, (d Diagnostic) -> d.Id == "GS9300")
        Assert.True(probe.SyntaxCallCount >= 2)
        Assert.True(probe.SyntaxLambdaCount >= 2)
        Assert.True(probe.BoundNodeCount >= 2)

        // BindPrefix reports the exact same GS0155 diagnostics cleanly without GS0159.
        let prefix = compilation.BindPrefix(tree, source.Length, PrefixBindOptions(PrefixRemainder.Nothing))
        let prefixErrors = prefix
            .Diagnostics
            .Where((d ClassifiedDiagnostic) -> d.Diagnostic.Severity == DiagnosticSeverity.Error)
            .Select((d ClassifiedDiagnostic) -> d.Diagnostic)
            .ToArray()
        Assert.Equal(2, prefixErrors.Length)
        Assert.All(prefixErrors, (d Diagnostic) -> Assert.Equal("GS0155", d.Id))
        Assert.DoesNotContain(prefixErrors, (d Diagnostic) -> d.Id == "GS0159")
    }

    @Fact
    func OptionalExtensions_ClassVsStructConstrainedNullableReceivers_BindValidBlockAndExpressionLambdas() {
        const csSource = `#nullable enable
using System;

namespace OptionalExt6405 {
    public static class OptionalExtensions {
        public static void IfPresent<T>(this T? value, Action<T> action) where T : class {
            if (value is not null) action(value);
        }
        public static void IfPresent<T>(this T? value, Action<T> action) where T : struct {
            if (value.HasValue) action(value.Value);
        }
        public static U? Map<T, U>(this T? value, Func<T, U> f) where T : class where U : class =>
            value is null ? null : f(value);
        public static U? Map<T, U>(this T? value, Func<T, U> f) where T : struct where U : struct =>
            value.HasValue ? f(value.Value) : null;
        public static U? FlatMap<T, U>(this T? value, Func<T, U?> f) where T : class where U : class =>
            value is null ? null : f(value);
        public static U? FlatMap<T, U>(this T? value, Func<T, U?> f) where T : struct where U : struct =>
            value.HasValue ? f(value.Value) : null;
        public static T? Filter<T>(this T? value, Func<T, bool> predicate) where T : class =>
            value is not null && predicate(value) ? value : null;
        public static T? Filter<T>(this T? value, Func<T, bool> predicate) where T : struct =>
            value.HasValue && predicate(value.Value) ? value : null;
        public static T OrCompute<T>(this T? value, Func<T> fallback) where T : class =>
            value ?? fallback();
        public static T OrCompute<T>(this T? value, Func<T> fallback) where T : struct =>
            value ?? fallback();
        public static T OrElse<T>(this T? value, T fallback) where T : class =>
            value ?? fallback;
        public static T OrElse<T>(this T? value, T fallback) where T : struct =>
            value ?? fallback;
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "OptionalExt6405")
        const gsValid = `import System
import OptionalExt6405

func CheckImported() {
    let v int32? = 7
    var captured = -1
    v.IfPresent(
        (n int32) -> {
            captured = n
        }
    )
    let noneVal int32? = nil
    var called = false
    noneVal.IfPresent(
        (_ int32) -> {
            called = true
        }
    )
    let mapped = v.Map((n int32) -> n * 2)
    let mappedUntyped = v.Map(n -> n * 2)
    let flatMapped = v.FlatMap(
        (n int32) -> {
            return if n > 0 { int32?(n) } else { default(int32?) }
        }
    )
    let filtered = v.Filter((n int32) -> n > 0)
    let computed = noneVal.OrCompute(
        () -> {
            return 99
        }
    )
    let fallback = noneVal.OrElse(42)

    let s string? = "abc"
    var seen = ""
    s.IfPresent(
        (x string) -> {
            seen = x
        }
    )
    let sm = s.Map((x string) -> x.ToUpper())
    let smUntyped = s.Map(x -> x.ToUpper())
    let sf = s.Filter((x string) -> x.Length > 0)
    let so = s.OrElse("default")
}
`
        let (validErrors, _, _) = BindWithModel(
            gsValid,
            "issue6405_optional_imported_valid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validErrors)

        const gsMismatch = `import System
import OptionalExt6405

func CheckImportedMismatch() {
    let v int32? = 7
    v.IfPresent(
        (s string) -> {
            let _ = s.Length
        }
    )
    let _ = v.Filter((s string) -> s.Length > 0)
}
`
        let (mismatchErrors, _, _) = BindWithModel(
            gsMismatch,
            "issue6405_optional_imported_mismatch.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal(2, mismatchErrors.Length)
        Assert.All(mismatchErrors, (d Diagnostic) -> Assert.Equal("GS0155", d.Id))
        Assert.DoesNotContain(mismatchErrors, (d Diagnostic) -> d.Id == "GS0159")

        const gsSourceExt = `import System

func (self T?) IfPresentSrc[T class](action (T) -> void) {
    if self != nil {
        action(self)
    }
}

func (self T?) IfPresentSrc[T struct](action (T) -> void) {
    if self.HasValue {
        action(self.Value)
    }
}

func CheckSource() {
    let v int32? = 7
    var captured = -1
    v.IfPresentSrc(
        (n int32) -> {
            captured = n
        }
    )
    let noneVal int32? = nil
    var called = false
    noneVal.IfPresentSrc(
        (_ int32) -> {
            called = true
        }
    )
    let s string? = "ok"
    var seen = ""
    s.IfPresentSrc(
        (x string) -> {
            seen = x
        }
    )
}
`
        let (srcErrors, _, _) = BindWithModel(gsSourceExt, "issue6405_optional_source_valid.gs")
        Assert.Empty(srcErrors)
    }

    @Fact
    func ExplicitTypeArgs_FormattableStringInterpolation_BindsCleanly() {
        const csSource = `#nullable enable
using System;

namespace OrdinaryFormattable6405 {
    public static class FormattableHost {
        public static int Map<T>(FormattableString text, Func<string, int> f) => f(text.Format);
        public static bool Map<T>(FormattableString text, Func<string, bool> f) => f(text.Format);
        public static int MapIn<T>(in FormattableString text, Func<string, int> f) => f(text.Format);
        public static bool MapIn<T>(in FormattableString text, Func<string, bool> f) => f(text.Format);
        public static int MapIFormattable<T>(IFormattable text, Func<string, int> f) => f(text.ToString(null, null));
        public static bool MapIFormattable<T>(IFormattable text, Func<string, bool> f) => f(text.ToString(null, null));
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "OrdinaryFormattable6405")
        const gsSource = `import System
import OrdinaryFormattable6405

func CheckValid() {
    let n = 42
    let a = FormattableHost.Map[int32]("n=${n}", s -> s.Length)
    let b = FormattableHost.Map[int32]("n=${n}", s -> s.Length > 0)
    let c = FormattableHost.MapIn[int32]("n=${n}", s -> s.Length)
    let d = FormattableHost.MapIFormattable[int32]("n=${n}", s -> s.Length)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r13_formattable_valid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_DependentConstraintReferencingDeferredLambdaReturnTypeParameter_BindsCleanly() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace OrdinaryDepConstraint6405 {
    public static class DependentConstraintHost {
        public static U ProjectItems<T, U>(T items, Func<T, U> f) where T : IEnumerable<U> => f(items);
        public static U ProjectEquatable<T, U>(T item, Func<T, U> f) where T : IEquatable<U> => f(item);
        public static U ProjectDerived<T, U>(T item, Func<T, U> f) where T : U => f(item);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "OrdinaryDepConstraint6405")
        const gsValid = `import System
import System.Collections.Generic
import OrdinaryDepConstraint6405

func CheckValid() {
    let a = DependentConstraintHost.ProjectItems(List[string](), xs -> xs[0])
    let b = DependentConstraintHost.ProjectEquatable("hi", s -> s.ToUpper())
    let c = DependentConstraintHost.ProjectDerived("hi", s -> cast[object](s))
}
`
        let (validErrors, _, _) = BindWithModel(
            gsValid,
            "issue6405_r13_dependent_valid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validErrors)

        const gsInvalidConstraint = `import System
import System.Collections.Generic
import OrdinaryDepConstraint6405

func CheckInvalidConstraint() {
    let _ = DependentConstraintHost.ProjectItems(List[string](), xs -> xs.Count)
}
`
        let (invalidErrors, _, _) = BindWithModel(
            gsInvalidConstraint,
            "issue6405_r13_dependent_invalid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.NotEmpty(invalidErrors)
        Assert.DoesNotContain(invalidErrors, (d Diagnostic) -> d.Id == "GS0304")
    }

    @Fact
    func PartialInference_ProvablyUnsatisfiableOpenGenericConstraint_IsPrunedWithoutPoisoningOverloads() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace PartialShape6405 {
    public static class OverloadHost {
        public static U Choose<T, U>(T items, Func<string, U> f) where T : IEnumerable<U> => f("");
        public static U Choose<U>(object item, Func<int, U> f) => f(1);

        public static U ChooseDict<T, U>(T map, Func<string, U> f) where T : IDictionary<string, U> => f("");
        public static U ChooseDict<U>(object map, Func<int, U> f) => f(1);

        public static U ProjectDict<T, U>(T map, Func<string, U> f) where T : IDictionary<string, U> => f("");
        public static U ProjectItems<T, U>(T items, Func<T, U> f) where T : IEnumerable<U> => f(items);
        public static U AcceptComparer<T, U>(T cmp, Func<string, U> f) where T : IComparer<IEnumerable<U>> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "PartialShape6405")
        const gsValid = `import System
import System.Collections.Generic
import PartialShape6405

class PlainItem {
    init() {}
}

func OuterUnconstrained[A](x A) {
    let _ = OverloadHost.Choose(x, n -> n + 1)
}

func OuterConstrained[A IEnumerable[string]](x A) {
    let _ = OverloadHost.ProjectItems(x, xs -> "ok")
}

func CheckValid() {
    let a = OverloadHost.Choose(cast[object](1), x -> x + 1)
    let b = OverloadHost.Choose(PlainItem(), x -> x + 1)
    let c = OverloadHost.ChooseDict(Dictionary[int32, string](), x -> x + 1)
    let d = OverloadHost.ProjectDict(Dictionary[string, int32](), s -> s.Length)
    let e = OverloadHost.ProjectItems(List[string](), xs -> xs[0])
    let f = OverloadHost.ProjectItems([]string{"a"}, xs -> xs[0])
    let g = OverloadHost.ProjectItems(List[PlainItem](), xs -> xs[0])
    let h = OverloadHost.ProjectItems([1]string{"a"}, xs -> xs[0])
    let i = OverloadHost.AcceptComparer(Comparer[object].Default, s -> s.Length)
}
`
        let (validErrors, _, _) = BindWithModel(
            gsValid,
            "issue6405_r14_partial_shape_valid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validErrors)

        const gsInvalidOuter = `import System
import System.Collections.Generic
import PartialShape6405

func OuterInvalid[A](x A) {
    let _ = OverloadHost.ProjectItems[A, string](x, xs -> "ok")
}
`
        let (invalidOuterErrors, _, _) = BindWithModel(
            gsInvalidOuter,
            "issue6405_r14_outer_final_invalid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.NotEmpty(invalidOuterErrors)
        Assert.DoesNotContain(invalidOuterErrors, (d Diagnostic) -> d.Id == "GS0304")
    }

    @Fact
    func PartialInference_OpenConstraintVariance_ContravariantArrayAndInvariantNesting() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace PartialVariance6405 {
    public static class VarianceHost {
        public static U MapArrayCmp<T, U>(T cmp, Func<string, U> f) where T : IComparer<U[]> => f("");

        public static U AcceptCovariantNested<T, U>(T seq, Func<string, U> f)
            where T : IEnumerable<IComparer<IEnumerable<U>>> => f("");

        public static U AcceptInvariantNested<T, U>(T list, Func<string, U> f)
            where T : IList<IComparer<IEnumerable<U>>> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "PartialVariance6405")
        const gsValid = `import System
import System.Collections.Generic
import PartialVariance6405

func CheckValid() {
    let a = VarianceHost.MapArrayCmp(Comparer[Array].Default, s -> s.Length)
    let b = VarianceHost.MapArrayCmp(Comparer[object].Default, s -> s.Length)
    let c = VarianceHost.AcceptCovariantNested(List[IComparer[object]](), s -> s.Length)
}
`
        let (validErrors, _, _) = BindWithModel(
            gsValid,
            "issue6405_r15_variance_valid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validErrors)

        const gsInvalidArrayCmp = `import System
import System.Collections.Generic
import PartialVariance6405

func CheckInvalid() {
    let _ = VarianceHost.MapArrayCmp(Comparer[string].Default, (s string) -> s.Length)
    let _ = VarianceHost.AcceptInvariantNested(List[IComparer[object]](), (s string) -> s.Length)
}
`
        let (invalidErrors, _, _) = BindWithModel(
            gsInvalidArrayCmp,
            "issue6405_r15_variance_invalid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal(2, invalidErrors.Length)
        Assert.DoesNotContain(invalidErrors, (d Diagnostic) -> d.Id == "GS0304")
    }

    @Fact
    func PartialInference_OpenConstraintVariance_SymbolicInvariantNestingAndDoubleContravariance() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace PartialVarianceR16 {
    public static class DeepVarianceHost {
        public static U AcceptDoubleContra<T, U>(T cmp, Func<string, U> f)
            where T : IComparer<IComparer<IEnumerable<U>>> => f("");

        public static U AcceptInvariantNested<T, U>(T list, Func<string, U> f)
            where T : IList<IComparer<IEnumerable<U>>> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "PartialVarianceR16")
        const gsValid = `import System
import System.Collections.Generic
import PartialVarianceR16

class Item {
    init() {}
}

class MyItemList : List[Item] {
    init() {}
}

func CheckValid() {
    let c = DeepVarianceHost.AcceptDoubleContra(Comparer[IComparer[List[string]]].Default, s -> s)
    let d = DeepVarianceHost.AcceptDoubleContra(Comparer[object].Default, s -> s.Length)
    let e = DeepVarianceHost.AcceptDoubleContra(Comparer[IComparer[MyItemList]].Default, s -> Item())
    let f = DeepVarianceHost.AcceptInvariantNested(List[IComparer[IEnumerable[Item]]](), s -> Item())
}
`
        let (validErrors, _, _) = BindWithModel(
            gsValid,
            "issue6405_r16_deep_variance_valid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validErrors)

        const gsInvalid = `import System
import System.Collections.Generic
import PartialVarianceR16

class Item {
    init() {}
}

func CheckInvalid() {
    let _ = DeepVarianceHost.AcceptInvariantNested(List[IComparer[Item]](), (s string) -> s)
    let _ = DeepVarianceHost.AcceptDoubleContra(Comparer[IComparer[int32]].Default, (s string) -> s)
}
`
        let (invalidErrors, _, _) = BindWithModel(
            gsInvalid,
            "issue6405_r16_deep_variance_invalid.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal(2, invalidErrors.Length)
        Assert.DoesNotContain(invalidErrors, (d Diagnostic) -> d.Id == "GS0304")
    }

    @Fact
    func PartialInference_R17_UnsafePointersSymbolicTuplesRepeatedInvariantAndValueArray() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace PartialR17Host {
    public static unsafe class Host {
        public static int MapPtr<T>(int* p, Func<string, int> f) => f("");
        public static bool MapPtr<T>(int* p, Func<string, bool> f) => f("");

        public static int MapInPtr<T>(in int* p, Func<string, int> f) => f("");
        public static bool MapInPtr<T>(in int* p, Func<string, bool> f) => f("");

        public static U MapTuple<T, U>(T items, Func<string, U> f)
            where T : IList<(U, int)> => f("");

        public static U MapLongTuple<T, U>(T items, Func<string, U> f)
            where T : IList<(U, int, int, int, int, int, int, string)> => f("");

        public static U AcceptSameDict<T, U>(T map, Func<string, U> f)
            where T : IDictionary<U, U> => f("");

        public static U AcceptValueArray<T, U>(T items, Func<string, U> f)
            where T : IList<IComparable<U>> => f("");

        public static U AcceptRefArrayCovariant<T, U>(T items, Func<string, U> f)
            where T : IEnumerable<IEnumerable<U>> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "PartialR17Host", allowUnsafe: true)
        const gsValid = `import System
import System.Collections.Generic
import PartialR17Host

class Item {
    init() {}
}

unsafe func CheckUnsafe() {
    var n int32 = 1
    let a = Host.MapPtr[int32](&n, (s) -> s.Length)
    let b = Host.MapInPtr[int32](&n, (s) -> s.Length)
}

func CheckValid() {
    let c = Host.MapTuple(List[(Item, int32)](), s -> Item())
    let d = Host.MapLongTuple(List[(Item, int32, int32, int32, int32, int32, int32, string)](), s -> Item())
    let h = Host.AcceptSameDict(Dictionary[string, string](), s -> s)
    let i = Host.AcceptSameDict(Dictionary[Item, Item](), s -> Item())
    let l = Host.AcceptRefArrayCovariant([]List[string]{List[string]()}, s -> s)
}
`
        let (validErrors, _, _) = BindWithModel(gsValid, "issue6405_r17_valid.gs", []string{fixture.AssemblyPath})
        Assert.Empty(validErrors)

        const gsInvalid = `import System
import System.Collections.Generic
import PartialR17Host

class Item {
    init() {}
}

func CheckInvalid() {
    let _ = Host.MapTuple(List[(Item, string)](), (s string) -> Item())
    let _ = Host.AcceptSameDict(Dictionary[string, Item](), (s string) -> s)
    let _ = Host.AcceptSameDict(Dictionary[string, int32](), (s string) -> s)
    let _ = Host.AcceptValueArray([]int32{1}, (s string) -> s.Length)
}
`
        let (invalidErrors, _, _) = BindWithModel(gsInvalid, "issue6405_r17_invalid.gs", []string{fixture.AssemblyPath})
        Assert.Equal(4, invalidErrors.Length)
        Assert.DoesNotContain(invalidErrors, (d Diagnostic) -> d.Id == "GS0304")
    }

    @Fact
    func StaticExtension_CrossedArityDeferredLambdas_PreservesGS0159WithoutGS0155() {
        const csSource = `#nullable enable
using System;

namespace StaticExtCrossedArity6405 {
    public sealed class Box<T> {}
    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static R Pick<R>(Func<T, R> f1, Func<T, T, R> f2) => f1(default!);
            public static R Pick<R>(Func<T, T, R> f1, Func<T, R> f2) => f2(default!);
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r18-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "StaticExtCrossedArity6405",
                csSource
            )
            const gsSource = `import System
import StaticExtCrossedArity6405

func Check() {
    let _ = Box[string].Pick((x int32) -> true, (y int32) -> true)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r18_crossed_arity_static_ext.gs",
                []string{assemblyPath}
            )
            Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0159")
            Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
        } finally {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (Exception) {
                /* Failure to remove the scratch directory must not replace the test result. */
            }
        }
    }

    @Fact
    func UserOverloads_AmbiguousObjectCandidatesWithIncompatibleDelegateSibling_PreservesGS0160WithoutGS0155() {
        const gsSource = `func Pick(f object, x int32, y int64) int32 -> 1
func Pick(f object, x int64, y int32) int32 -> 2
func Pick(f (string) -> bool, x int64, y int64) int32 -> 3

func Check() {
    let _ = Pick((n int32) -> true, 1, 1)
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r18_ambiguous_object_overloads.gs")
        let error = Assert.Single(errors)
        Assert.Equal("GS0160", error.Id)
    }

    @Fact
    func PartialInference_OpenSlotDeferral_NullablePairAndNullableValueListBindCleanly() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace PartialOpenDeferral6405 {
    public interface IPair<T1, T2> {}
    public sealed class Pair<T1, T2> : IPair<T1, T2> {}
    public interface IBox<T> {}
    public sealed class DualBox : IBox<string>, IBox<int> {}

    public static class DeferHost {
        public static U MapPair<T, U>(T pair, Func<string, U> f) where T : IPair<U?, U> where U : class => f("");
        public static U MapNullableStructList<T, U>(T list, Func<string, U> f) where T : IList<U?> where U : struct => f("");
        public static U MapDual<T, U>(T box, Func<string, U> f) where T : IBox<U> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "PartialOpenDeferral6405")
        const gsValid = `import System
import System.Collections.Generic
import PartialOpenDeferral6405

class Item {
    init() {}
}

struct ValueItem {
    var V int32
}

func CheckValid() {
    let a = DeferHost.MapPair(Pair[Item?, Item](), s -> Item())
    let b = DeferHost.MapNullableStructList(List[ValueItem?](), s -> ValueItem{V: s.Length})
    let c = DeferHost.MapDual(DualBox(), s -> s)
    let d = DeferHost.MapDual(DualBox(), s -> s.Length)
}
`
        let (validErrors, _, _) = BindWithModel(
            gsValid,
            "issue6405_r18_open_slot_deferral.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validErrors)
    }

    @Fact
    func StaticGenericCall_SourceStructViolatingClassConstraint_PreservesGS0159WithoutGS0155() {
        const csSource = `#nullable enable
using System;

namespace R19ClassConstraint6405 {
    public static class Host {
        public static R Map<T, R>(T value, Func<T, R> f) where T : class => f(value);
        public static int Run<T>(T value, Func<T, int> f) where T : class => f(value);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R19ClassConstraint6405")
        const gsSource = `import R19ClassConstraint6405

struct ValueItem {
    var V int32
}

func Main() {
    let _ = Host.Map[ValueItem, int32](ValueItem{}, (n int32) -> n)
    let _ = Host.Run(ValueItem{}, (n int32) -> n)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r19_struct_class_constraint.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.NotEmpty(errors)
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0159")
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerByValueRefAndIn_BindsLambdaCleanly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R19Handler6405 {
    public static class HandlerHost {
        public static int MapVal<T>(DefaultInterpolatedStringHandler text, Func<string, int> f) => f(text.ToStringAndClear());
        public static bool MapVal<T>(DefaultInterpolatedStringHandler text, Func<string, bool> f) => f(text.ToStringAndClear());

        public static int MapRef<T>(ref DefaultInterpolatedStringHandler text, Func<string, int> f) => f(text.ToStringAndClear());
        public static bool MapRef<T>(ref DefaultInterpolatedStringHandler text, Func<string, bool> f) => f(text.ToStringAndClear());

        public static int MapIn<T>(in DefaultInterpolatedStringHandler text, Func<string, int> f) => f(text.ToString());
        public static bool MapIn<T>(in DefaultInterpolatedStringHandler text, Func<string, bool> f) => f(text.ToString());
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R19Handler6405")
        const gsSource = `import R19Handler6405

func Main() {
    let n = 42
    let a = HandlerHost.MapVal[int32]("n=${n}", s -> s.Length)
    let b = HandlerHost.MapRef[int32]("n=${n}", s -> s.Length)
    let c = HandlerHost.MapIn[int32]("n=${n}", s -> s.Length)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r19_interpolated_handler.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func StaticExtension_SiblingObjectOrExpressionLambdaSlot_ReportsGS0155WithoutGS0159() {
        const csSource = `#nullable enable
using System;
using System.Linq.Expressions;

namespace R19StaticExtSibling6405 {
    public sealed class Box<T> {}

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static R PickObj<R>(object extra, Func<T, R> f) => default!;
            public static R PickExpr<R>(Expression<Func<T, R>> expr, Func<T, R> f) => default!;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r19-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R19StaticExtSibling6405",
                csSource
            )
            const gsObj = `import R19StaticExtSibling6405

func Main() {
    let _ = Box[string].PickObj((x int32) -> true, (y int32) -> true)
}
`
            let (objErrors, _, _) = BindWithModel(gsObj, "issue6405_r19_static_ext_obj.gs", []string{assemblyPath})
            Assert.Contains(objErrors, (d Diagnostic) -> d.Id == "GS0155")
            Assert.DoesNotContain(objErrors, (d Diagnostic) -> d.Id == "GS0159")

            const gsExpr = `import R19StaticExtSibling6405

func Main() {
    let _ = Box[string].PickExpr((x int32) -> true, (y int32) -> true)
}
`
            let (exprErrors, _, _) = BindWithModel(gsExpr, "issue6405_r19_static_ext_expr.gs", []string{assemblyPath})
            Assert.Contains(exprErrors, (d Diagnostic) -> d.Id == "GS0155")
            Assert.DoesNotContain(exprErrors, (d Diagnostic) -> d.Id == "GS0159")
        } finally {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (Exception) {
                /* Failure to remove the scratch directory must not replace the test result. */
            }
        }
    }

    @Fact
    func PartialInference_ClosedSlotNullabilityMismatch_PrunesImpossibleCandidateWithoutPoisoningOverloads() {
        const csSource = `#nullable enable
using System;

namespace R19ClosedSlotNullability6405 {
    public interface IPair<T1, T2> {}
    public sealed class Pair<T1, T2> : IPair<T1, T2> {}

    public static class NullSlotHost {
        public static U Choose<T, U>(T pair, Func<string, U> f) where T : IPair<string, U> => f("");
        public static U Choose<U>(object pair, Func<int, U> f) => f(1);
        public static U ChooseNonNull<T, U>(T pair, Func<string, U> f) where T : IPair<string, U> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R19ClosedSlotNullability6405")
        const gsSource = `import R19ClosedSlotNullability6405

func Check(ifacePair IPair[string?, int32]) {
    let a = NullSlotHost.Choose(Pair[string?, int32](), n -> n + 1)
    let b = NullSlotHost.Choose(ifacePair, n -> n + 1)
    let c = NullSlotHost.ChooseNonNull(Pair[string, int32](), s -> s.Length)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r19_closed_slot_nullability.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_RefinableLambdaReturnBoundInConstraint_AllowsWidening() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace R20RefinableReturn6405 {
    public class BaseItem {}
    public sealed class DerivedItem : BaseItem {}

    public static class WidenHost {
        public static R Map<T, R>(T items, R seed, Func<string, R> f) where T : IEnumerable<R> => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R20RefinableReturn6405")
        const gsSource = `import System.Collections.Generic
import R20RefinableReturn6405

func Main() {
    let x = WidenHost.Map(List[object](), "seed", s -> cast[object](s))
    let y = WidenHost.Map(List[BaseItem](), DerivedItem(), s -> BaseItem())
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r20_refinable_return_widen.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_ImportedSzArrayCharArray_MatchesEnumerableConstraint() {
        const csSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace R20ImportedSzArray6405 {
    public static class SeqHost {
        public static U MapSeq<T, U>(T items, Func<string, U> f) where T : IEnumerable<U> => f("x");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R20ImportedSzArray6405")
        const gsSource = `import System.Collections.Generic
import R20ImportedSzArray6405

func Main() {
    let a = SeqHost.MapSeq("abc".ToCharArray(), s -> s.ToCharArray()[0])
    let b = SeqHost.MapSeq(List[string]().ToArray(), s -> s)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r20_imported_sz_array.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func StaticExtension_SubstitutedGenericSiblingSlot_PreservesGS0159WithoutGS0155() {
        const csSource = `#nullable enable
using System;

namespace R20StaticExtSubstitutedSibling6405 {
    public sealed class Box<T> {}

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static R Pick<R>(T extra, Func<string, R> f) => default!;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r20-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R20StaticExtSubstitutedSibling6405",
                csSource
            )
            const gsString = `import R20StaticExtSubstitutedSibling6405

func Main() {
    let _ = Box[string].Pick((x int32) -> true, (y int32) -> true)
}
`
            let (stringErrors, _, _) = BindWithModel(
                gsString,
                "issue6405_r20_static_ext_substituted_string.gs",
                []string{assemblyPath}
            )
            Assert.Contains(stringErrors, (d Diagnostic) -> d.Id == "GS0159")
            Assert.DoesNotContain(stringErrors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")

            const gsObject = `import R20StaticExtSubstitutedSibling6405

func Main() {
    let _ = Box[object].Pick((x int32) -> true, (y int32) -> true)
}
`
            let (objectErrors, _, _) = BindWithModel(
                gsObject,
                "issue6405_r20_static_ext_substituted_object.gs",
                []string{assemblyPath}
            )
            Assert.Contains(objectErrors, (d Diagnostic) -> d.Id == "GS0155")
            Assert.DoesNotContain(objectErrors, (d Diagnostic) -> d.Id == "GS0159")
        } finally {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (Exception) {
                /* Failure to remove the scratch directory must not replace the test result. */
            }
        }
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerValidationAndExpandedParams() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R20HandlerValidation6405 {
    [InterpolatedStringHandler]
    public struct MissingCtorHandler {
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    [InterpolatedStringHandler]
    public struct MissingAppendHandler {
        public MissingAppendHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
    }

    [InterpolatedStringHandler]
    public struct ValidCustomHandler {
        public ValidCustomHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    public static class HandlerValidationHost {
        public static int MapMissingCtor<T>(MissingCtorHandler h, Func<string, int> f) => f("");
        public static bool MapMissingCtor<T>(MissingCtorHandler h, Func<string, bool> f) => f("");
        public static int MapMissingAppend<T>(MissingAppendHandler h, Func<string, int> f) => f("");
        public static bool MapMissingAppend<T>(MissingAppendHandler h, Func<string, bool> f) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R20HandlerValidation6405")
        const gsInvalid = `import R20HandlerValidation6405

func Main() {
    let n = 42
    let _ = HandlerValidationHost.MapMissingCtor[int32]("n=${n}", (x int32) -> x)
    let _ = HandlerValidationHost.MapMissingAppend[int32]("n=${n}", (x int32) -> x)
}
`
        let (invalidErrors, _, _) = BindWithModel(
            gsInvalid,
            "issue6405_r20_invalid_handler.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.NotEmpty(invalidErrors)
        Assert.DoesNotContain(invalidErrors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func PartialInference_ExpandedParamsInterpolatedStringHandler_BindsLambdaCleanly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R20ParamsHandler6405 {
    [InterpolatedStringHandler]
    public struct ValidCustomHandler {
        public ValidCustomHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    public static class ParamsHandlerHost {
        public static int MapParams<T>(Func<string, int> f, params ValidCustomHandler[] texts) => f("");
        public static bool MapParams<T>(Func<string, bool> f, params ValidCustomHandler[] texts) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R20ParamsHandler6405")
        const gsValidParams = `import R20ParamsHandler6405

func Main() {
    let n = 42
    let a = ParamsHandlerHost.MapParams[int32](s -> s.Length, "n=${n}")
}
`
        let (validParamsErrors, _, _) = BindWithModel(
            gsValidParams,
            "issue6405_r20_params_handler.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(validParamsErrors)
    }

    @Fact
    func PartialInference_NullableParamsArrayWithNullableElement_BindsLambdaCleanly() {
        const csSource = `#nullable enable
using System;

namespace R21NullableParams6405 {
    public static class NullableParamsHost {
        public static int Map<T>(Func<string, int> f, params string?[]? items) => f("");
        public static bool Map<T>(Func<string, bool> f, params string?[]? items) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R21NullableParams6405")
        const gsSource = `import R21NullableParams6405

func Check(maybeText string?) {
    let a = NullableParamsHost.Map[int32](s -> s.Length, maybeText)
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r21_nullable_params.gs", []string{fixture.AssemblyPath})
        Assert.Empty(errors)
    }

    @Fact
    func Recovery_InterpolatedStringHandlerForwardedArgumentTypeMismatch_PreservesGS0159WithoutGS0155() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R21ForwardedHandler6405 {
    [InterpolatedStringHandler]
    public struct StringLevelHandler {
        public StringLevelHandler(int literalLength, int formattedCount, string level) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    [InterpolatedStringHandler]
    public struct IntLevelHandler {
        public IntLevelHandler(int literalLength, int formattedCount, int level) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    public static class ForwardedHandlerHost {
        public static R MapBad<R>(
            int level,
            [InterpolatedStringHandlerArgument("level")] StringLevelHandler text,
            Func<string, R> f
        ) => f("");

        public static int MapGood<T>(
            int level,
            [InterpolatedStringHandlerArgument("level")] IntLevelHandler text,
            Func<string, int> f
        ) => f("");
        public static bool MapGood<T>(
            int level,
            [InterpolatedStringHandlerArgument("level")] IntLevelHandler text,
            Func<string, bool> f
        ) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R21ForwardedHandler6405")
        const gsBad = `import R21ForwardedHandler6405

func Main() {
    let n = 42
    let _ = ForwardedHandlerHost.MapBad(1, "n=${n}", (x int32) -> x)
}
`
        let (badErrors, _, _) = BindWithModel(
            gsBad,
            "issue6405_r21_forwarded_handler_bad.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Contains(badErrors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.DoesNotContain(badErrors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")

        const gsGood = `import R21ForwardedHandler6405

func Main() {
    let n = 42
    let a = ForwardedHandlerHost.MapGood[int32](1, "n=${n}", s -> s.Length)
}
`
        let (goodErrors, _, _) = BindWithModel(
            gsGood,
            "issue6405_r21_forwarded_handler_good.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(goodErrors)
    }

    @Fact
    func PartialInference_ExactByRefReturnBound_StillEnforcesConstraintsWithoutPoisoningOverloads() {
        const csSource = `#nullable enable
using System;

namespace R21ExactRefBound6405 {
    public static class ExactRefHost {
        public static R Choose<R>(ref R slot, Func<string, R> f) where R : struct => f("");
        public static R Choose<R>(ref string slot, Func<int, R> f) => f(1);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R21ExactRefBound6405")
        const gsSource = `import R21ExactRefBound6405

func Main() {
    var text = "hi"
    let a = ExactRefHost.Choose(ref text, n -> n + 1)
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r21_exact_ref_bound.gs", []string{fixture.AssemblyPath})
        Assert.Empty(errors)
    }

    @Fact
    func StaticExtension_SubstitutedGenericDelegateSlot_BindsUntypedLambdaCleanly() {
        const csSource = `#nullable enable
using System;

namespace R21StaticExtDelegateSlot6405 {
    public sealed class Box<T> {}

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Apply(T fn) => 0;
            public static R ApplyWithSeed<R>(T fn, R seed) => seed;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r21-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R21StaticExtDelegateSlot6405",
                csSource
            )
            const gsSource = `import System
import R21StaticExtDelegateSlot6405

class Item {
    var V int32
    init(v int32) { V = v }
}

func Main() {
    let a = Box[Func[Item, int32]].Apply((x) -> x.V)
    let b = Box[Func[int32, int32]].ApplyWithSeed((x) -> x + 1, "hi")
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r21_static_ext_delegate_slot.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (Exception) {
                /* Failure to remove the scratch directory must not replace the test result. */
            }
        }
    }

    @Fact
    func PartialInference_MultipleExpandedParamsHandlers_BindsLambdaCleanly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R21MultiExpandedParams6405 {
    [InterpolatedStringHandler]
    public struct ValidCustomHandler {
        public ValidCustomHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    public static class MultiParamsHost {
        public static int MapMulti<T>(Func<string, int> f, params ValidCustomHandler[] texts) => f("");
        public static bool MapMulti<T>(Func<string, bool> f, params ValidCustomHandler[] texts) => f("");

        public static int MapMultiStrings<T>(Func<string, int> f, params string?[]? items) => f("");
        public static bool MapMultiStrings<T>(Func<string, bool> f, params string?[]? items) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R21MultiExpandedParams6405")
        const gsSource = `import R21MultiExpandedParams6405

func Check(maybeText string?) {
    let n = 42
    let a = MultiParamsHost.MapMulti[int32](s -> s.Length, "a=${n}", "b=${n}")
    let b = MultiParamsHost.MapMultiStrings[int32](s -> s.Length, maybeText, nil)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r21_multi_expanded_params.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func StaticExtension_OrdinaryInference_ObjectSiblingWithTypedLambdaAndUntypedSymbolicLambda_BindsCleanly() {
        const csSource = `#nullable enable
using System;

namespace R22StaticExtObjOrdinary6405 {
    public sealed class Box<T> {}

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static R PickObj<R>(object extra, Func<T, R> f) => default!;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r22-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R22StaticExtObjOrdinary6405",
                csSource
            )
            const gsSource = `import R22StaticExtObjOrdinary6405

class Item {
    var V int32
    init(v int32) { V = v }
}

func Main() {
    let a = Box[Item].PickObj((x int32) -> true, y -> y.V)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r22_static_ext_obj_ordinary.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (Exception) {
                /* Failure to remove the scratch directory must not replace the test result. */
            }
        }
    }

    @Fact
    func PartialInference_GenericRefInterpolatedStringHandler_AppendsClosedTypeParameter() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R22GenericRefHandler6405 {
    [InterpolatedStringHandler]
    public struct TypedHandler<T> {
        public TypedHandler(int literalLength, int formattedCount) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted(T value) {}
    }

    public static class GenericHandlerHost {
        public static int Map<T>(ref TypedHandler<T> text, Func<string, int> f) => f("");
        public static bool Map<T>(ref TypedHandler<T> text, Func<string, bool> f) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R22GenericRefHandler6405")
        const gsSource = `import R22GenericRefHandler6405

func Main() {
    let n = 42
    let a = GenericHandlerHost.Map[int32]("n=${n}", s -> s.Length)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r22_generic_ref_handler.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerForwardingDeferredLambdaPlaceholder_BindsCleanly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R22ForwardLambdaHandler6405 {
    [InterpolatedStringHandler]
    public struct ObjForwardHandler {
        public ObjForwardHandler(int literalLength, int formattedCount, object f) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    [InterpolatedStringHandler]
    public struct IntForwardHandler {
        public IntForwardHandler(int literalLength, int formattedCount, int f) {}
        public void AppendLiteral(string s) {}
        public void AppendFormatted<T>(T value) {}
    }

    public static class ForwardLambdaHost {
        public static int Map<T>(
            Func<string, int> f,
            [InterpolatedStringHandlerArgument("f")] ObjForwardHandler h
        ) => f("");
        public static bool Map<T>(
            Func<string, bool> f,
            [InterpolatedStringHandlerArgument("f")] ObjForwardHandler h
        ) => f("");

        public static int MapBad<T>(
            Func<string, int> f,
            [InterpolatedStringHandlerArgument("f")] IntForwardHandler h
        ) => f("");
        public static bool MapBad<T>(
            Func<string, bool> f,
            [InterpolatedStringHandlerArgument("f")] IntForwardHandler h
        ) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R22ForwardLambdaHandler6405")
        const gsGood = `import R22ForwardLambdaHandler6405

func Main() {
    let n = 42
    let a = ForwardLambdaHost.Map[int32](s -> s.Length, "n=${n}")
}
`
        let (goodErrors, _, _) = BindWithModel(
            gsGood,
            "issue6405_r22_forward_lambda_good.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(goodErrors)

        const gsBad = `import R22ForwardLambdaHandler6405

func Main() {
    let n = 42
    let _ = ForwardLambdaHost.MapBad[int32]((x int32) -> x, "n=${n}")
}
`
        let (badErrors, _, _) = BindWithModel(
            gsBad,
            "issue6405_r22_forward_lambda_bad.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Contains(badErrors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.DoesNotContain(badErrors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func PartialInference_ExpandedParams_InfersElementTypeTargetsLambdasAndPrunesIncompatibleOverload() {
        const csSource = `#nullable enable
using System;

namespace R22ExpandedParams6405 {
    public static class ExpandedParamsHost {
        public static R MapAll<T, R>(Func<T, R> f, params T[] items) => f(items[0]);
        public static int ApplyAll<T>(T seed, params Func<T, int>[] funcs) => funcs[0](seed);

        public static R Choose<R>(Func<string, R> f, params int[] items) => f("");
        public static R Choose<R>(Func<int, R> f, params string[] items) => f(1);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R22ExpandedParams6405")
        const gsSource = `import R22ExpandedParams6405

func Main() {
    let a = ExpandedParamsHost.MapAll(x -> x.ToString(), "a", cast[object]("b"))
    let b = ExpandedParamsHost.MapAll(x -> x.Length, "a", "b")
    let c = ExpandedParamsHost.ApplyAll("hi", s -> s.Length, s -> s.Length + 1)
    let d = ExpandedParamsHost.Choose(n -> n + 1, "a", "b")
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r22_expanded_params.gs", []string{fixture.AssemblyPath})
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_ExpandedParams_SymbolicInferenceUsesAllElementsAndSourceTypes() {
        const csSource = `#nullable enable
using System;

namespace R23ExpandedSymbolic6405 {
    public static class ExpandedSymbolicHost {
        public static R MapAll<T, R>(Func<T, R> f, params T[] items) => f(items[0]);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R23ExpandedSymbolic6405")
        const gsSource = `import R23ExpandedSymbolic6405

class Item {
    public prop V int32 -> 42
}

func Main() {
    let a = ExpandedSymbolicHost.MapAll(x -> x.ToString(), []string{"a"}, cast[object]("b"))
    let b = ExpandedSymbolicHost.MapAll(x -> x.V, Item(), Item())
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r23_expanded_symbolic.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerForwardingClosedGenericDelegate_BindsCleanly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R23ClosedForwardedDelegate6405 {
    [InterpolatedStringHandler]
    public ref struct FuncStringIntHandler {
        public FuncStringIntHandler(int literalLength, int formattedCount, Func<string, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class ClosedForwardHost {
        public static T MapOut<T>(
            Func<string, T> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h
        ) => f("");
        public static bool MapOut<T>(
            Func<int, bool> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h
        ) => false;

        public static int MapIn<T>(
            Func<T, int> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h
        ) => 0;
        public static bool MapIn<T>(
            Func<T, bool> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h
        ) => false;

        public static T MapOnlyInt<T>(
            Func<string, T> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h
        ) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R23ClosedForwardedDelegate6405")
        const gsGood = `import R23ClosedForwardedDelegate6405

func Main() {
    let n = 42
    let a = ClosedForwardHost.MapOut[int32](s -> s.Length, "n=${n}")
    let b = ClosedForwardHost.MapIn[string](s -> s.Length, "n=${n}")
}
`
        let (goodErrors, _, _) = BindWithModel(
            gsGood,
            "issue6405_r23_closed_forward_good.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(goodErrors)

        const gsBad = `import R23ClosedForwardedDelegate6405

func Main() {
    let n = 42
    let _ = ClosedForwardHost.MapOnlyInt[bool]((x int32) -> true, "n=${n}")
}
`
        let (badErrors, _, _) = BindWithModel(
            gsBad,
            "issue6405_r23_closed_forward_bad.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Contains(badErrors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.DoesNotContain(badErrors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func PartialInference_ExpandedParamsJaggedArray_SingleArrayArgUsesExpandedForm() {
        const csSource = `#nullable enable
using System;

namespace R23JaggedParams6405 {
    public static class JaggedParamsHost {
        public static R MapJagged<T, R>(Func<T, R> f, params T[][] items) => f(items[0][0]);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R23JaggedParams6405")
        const gsSource = `import R23JaggedParams6405

class Item {
    public prop V int32 -> 42
}

func Main() {
    let a = JaggedParamsHost.MapJagged(x -> x.Length, []string{"a"})
    let b = JaggedParamsHost.MapJagged(x -> x.V, []Item{Item()})
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r23_jagged_params.gs", []string{fixture.AssemblyPath})
        Assert.Empty(errors)
    }

    @Fact
    func Recovery_ExpandedParamsDelegateArray_ReturnOnlyTypeParameterReportsGS0155WithoutGS0159() {
        const csSource = `#nullable enable
using System;

namespace R24ParamsDelegateRecovery6405 {
    public static class ParamsDelegateHost {
        public static R Map<T, R>(T seed, params Func<T, R>[] funcs) => funcs[0](seed);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R24ParamsDelegateRecovery6405")
        const gsSource = `import R24ParamsDelegateRecovery6405

func Main() {
    let _ = ParamsDelegateHost.Map("hi", (n int32) -> n)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r24_params_delegate_recovery.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0155")
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0159")
    }

    @Fact
    func StaticExtension_OrdinaryInference_UnresolvedGenericSiblingSlotWithTypedLambda_BindsCleanly() {
        const csSource = `#nullable enable
using System;

namespace R24StaticExtGenericSibling6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<T, int> f) => 0;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r24-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R24StaticExtGenericSibling6405",
                csSource
            )
            const gsSource = `import R24StaticExtGenericSibling6405

class Item {
    public prop V int32 -> 42
}

func Main() {
    let n = Box[Item].Pick((x int32) -> true, y -> y.V)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r24_static_ext_generic_sibling.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerForwardingOpenGenericDelegateWithExpandedParams_BindsCleanly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R24OpenForwardedDelegateParams6405 {
    [InterpolatedStringHandler]
    public ref struct FuncStringIntHandler {
        public FuncStringIntHandler(int literalLength, int formattedCount, Func<string, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    [InterpolatedStringHandler]
    public ref struct FuncIntIntHandler {
        public FuncIntIntHandler(int literalLength, int formattedCount, Func<int, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class OpenForwardParamsHost {
        public static R Map<R>(
            Func<string, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h,
            params int[] items
        ) => f("");
        public static R Map<R>(
            Func<int, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringIntHandler h,
            params int[] items
        ) => f(0);

        public static R MapBad<R>(
            Func<string, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncIntIntHandler h,
            params int[] items
        ) => f("");
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R24OpenForwardedDelegateParams6405")
        const gsGood = `import R24OpenForwardedDelegateParams6405

func Main() {
    let n = 42
    let a = OpenForwardParamsHost.Map(s -> s.Length, "n=${n}", 1)
}
`
        let (goodErrors, _, _) = BindWithModel(
            gsGood,
            "issue6405_r24_open_forward_params_good.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(goodErrors)

        const gsBad = `import R24OpenForwardedDelegateParams6405

func Main() {
    let n = 42
    let _ = OpenForwardParamsHost.MapBad((x int32) -> x, "n=${n}", 1)
}
`
        let (badErrors, _, _) = BindWithModel(
            gsBad,
            "issue6405_r24_open_forward_params_bad.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Contains(badErrors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.DoesNotContain(badErrors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func PartialInference_ParamsClassConstraintWithValueArray_RetriesExpandedForm() {
        const csSource = `#nullable enable
using System;

namespace R24ParamsClassConstraint6405 {
    public static class ParamsClassHost {
        public static R MapClass<T, R>(Func<T, R> f, params T[] items) where T : class => f(items[0]);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R24ParamsClassConstraint6405")
        const gsSource = `import R24ParamsClassConstraint6405

func Main() {
    let n = ParamsClassHost.MapClass(x -> x.Length, []int32{1, 2})
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r24_params_class_constraint.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func Recovery_ExpandedParamsDelegateArrayWithInvalidTrailingSibling_PreservesGS0159WithoutGS0155() {
        const csSource = `#nullable enable
using System;

namespace R25ParamsDelegateSibling6405 {
    public static class ParamsDelegateSiblingHost {
        public static R Map<T, R>(T seed, params Func<T, R>[] funcs) => funcs[0](seed);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R25ParamsDelegateSibling6405")
        const gsSource = `import R25ParamsDelegateSibling6405

func Main() {
    let _ = ParamsDelegateSiblingHost.Map("hi", (n int32) -> n, 123)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r25_params_delegate_invalid_sibling.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Contains(errors, (d Diagnostic) -> d.Id == "GS0159")
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155" || d.Id == "GS0156")
    }

    @Fact
    func StaticExtension_OrdinaryInference_ConstrainedGenericSiblingPrunedInFavorOfValidOverload() {
        const csSource = `#nullable enable
using System;

namespace R25StaticExtConstrainedSibling6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<string, int> f) where R : IDisposable => 0;
            public static int Pick<R>(R extra, Func<T, int> f) => 1;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r25-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R25StaticExtConstrainedSibling6405",
                csSource
            )
            const gsSource = `import R25StaticExtConstrainedSibling6405

class Item {
    public prop V int32 -> 42
}

func Main() {
    let n = Box[Item].Pick((x int32) -> true, y -> y.V)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r25_static_ext_constrained_sibling.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerForwardingOpenDelegate_RejectsNumericWideningVariance() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R25HandlerNumericVariance6405 {
    [InterpolatedStringHandler]
    public ref struct FuncIntIntHandler {
        public FuncIntIntHandler(int literalLength, int formattedCount, Func<int, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class HandlerNumericVarianceHost {
        public static R Map<R>(
            Func<long, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncIntIntHandler h,
            params int[] items
        ) => f(0);
        public static R Map<R>(
            Func<int, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncIntIntHandler h,
            params int[] items
        ) => f(0);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R25HandlerNumericVariance6405")
        const gsSource = `import R25HandlerNumericVariance6405

func Main() {
    let n = 42
    let a = HandlerNumericVarianceHost.Map(x -> x + 1, "n=${n}", 1)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r25_handler_numeric_variance.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func StaticExtension_OrdinaryInference_TypeParamConstrainedToKnownOwnerTypePruned() {
        const csSource = `#nullable enable
using System;

namespace R26StaticExtKnownTypeConstraint6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<int, int> f) where R : T => 0;
            public static int Pick<R>(R extra, Func<T, int> f) => 1;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r26-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R26StaticExtKnownTypeConstraint6405",
                csSource
            )
            const gsSource = `import R26StaticExtKnownTypeConstraint6405

class Item {
    public prop V int32 -> 42
}

func Main() {
    let a = Box[Item].Pick((x int32) -> true, y -> y.V)
    let b = Box[string].Pick((x int32) -> true, y -> y.Length)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r26_static_ext_known_constraint.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerForwardingOpenDelegate_UsesClrReferenceVarianceOnly() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R26HandlerRefVariance6405 {
    public sealed class FromItem {
        public int Tag => 7;
    }

    public sealed class ToItem {
        public static implicit operator ToItem(FromItem f) => new ToItem();
    }

    [InterpolatedStringHandler]
    public ref struct FuncFromIntHandler {
        public FuncFromIntHandler(int literalLength, int formattedCount, Func<FromItem, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    [InterpolatedStringHandler]
    public ref struct FuncStringArrIntHandler {
        public FuncStringArrIntHandler(int literalLength, int formattedCount, Func<string[], int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class HandlerRefVarianceHost {
        public static R MapOp<R>(
            Func<ToItem, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncFromIntHandler h,
            params int[] items
        ) => f(new ToItem());
        public static R MapOp<R>(
            Func<FromItem, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncFromIntHandler h,
            params int[] items
        ) => f(new FromItem());

        public static R MapArr<R>(
            Func<object[], R> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringArrIntHandler h,
            params int[] items
        ) => f(Array.Empty<object>());
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R26HandlerRefVariance6405")
        const gsSource = `import R26HandlerRefVariance6405

func Main() {
    let n = 42
    let a = HandlerRefVarianceHost.MapOp(x -> x.Tag, "n=${n}", 1)
    let b = HandlerRefVarianceHost.MapArr(arr -> arr.Length, "n=${n}", 1)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r26_handler_ref_variance.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func PartialInference_ParamsNormalFormWithImplicitArrayConversion_BindsLambdaCleanly() {
        const csSource = `#nullable enable
using System;

namespace R26ParamsImplicitArray6405 {
    public sealed class StringArrayWrapper {
        public static implicit operator string[](StringArrayWrapper w) => Array.Empty<string>();
    }

    public static class ParamsImplicitArrayHost {
        public static R MapWrap<R>(Func<string, R> f, params string[] items) => f("");
        public static R MapWrap<R>(Func<int, R> f, params int[] items) => f(0);
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R26ParamsImplicitArray6405")
        const gsSource = `import R26ParamsImplicitArray6405

func Main() {
    let a = ParamsImplicitArrayHost.MapWrap(s -> s.Length, StringArrayWrapper())
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r26_params_implicit_array.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func InterpolatedStringHandler_ExistingExpressionTreeForwardedToDifferentExpressionType_IsRejected() {
        const csSource = `#nullable enable
using System;
using System.Linq.Expressions;
using System.Runtime.CompilerServices;

namespace R27InvariantExprHandler6405 {
    [InterpolatedStringHandler]
    public ref struct ExprObjHandler {
        public ExprObjHandler(int literalLength, int formattedCount, Expression<Func<object>> expr) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class ExprHandlerHost {
        public static int UseExpr(
            Expression<Func<string>> expr,
            [InterpolatedStringHandlerArgument("expr")] ExprObjHandler h
        ) => 0;
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R27InvariantExprHandler6405")
        const gsSource = `import System
import System.Linq.Expressions
import R27InvariantExprHandler6405

func Main() {
    let e Expression[Func[string]] = () -> "a"
    let _ = ExprHandlerHost.UseExpr(e, "n=${1}")
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r27_invariant_expr_handler.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.NotEmpty(errors)
    }

    @Fact
    func PartialInference_InterpolatedStringHandlerForwardingOpenDelegate_NestedDelegateRectArrayAndDelegateRejection() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R27NestedDelegateVariance6405 {
    [InterpolatedStringHandler]
    public ref struct FuncFuncStringIntHandler {
        public FuncFuncStringIntHandler(int literalLength, int formattedCount, Func<Func<string>, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    [InterpolatedStringHandler]
    public ref struct FuncStringRectIntHandler {
        public FuncStringRectIntHandler(int literalLength, int formattedCount, Func<string[,], int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    [InterpolatedStringHandler]
    public ref struct FuncDelegateIntHandler {
        public FuncDelegateIntHandler(int literalLength, int formattedCount, Func<Delegate, int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class NestedVarianceHost {
        public static R MapNested<R>(
            Func<Func<object>, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncFuncStringIntHandler h,
            params int[] items
        ) => f(() => new object());

        public static R MapRect<R>(
            Func<object[,], R> f,
            [InterpolatedStringHandlerArgument("f")] FuncStringRectIntHandler h,
            params int[] items
        ) => f(new object[0, 0]);

        public static R MapDel<R>(
            Func<MulticastDelegate, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncDelegateIntHandler h,
            params int[] items
        ) => default!;
        public static R MapDel<R>(
            Func<Delegate, R> f,
            [InterpolatedStringHandlerArgument("f")] FuncDelegateIntHandler h,
            params int[] items
        ) => default!;
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R27NestedDelegateVariance6405")
        const gsSource = `import R27NestedDelegateVariance6405

func Main() {
    let a = NestedVarianceHost.MapNested(g -> 1, "n=${1}", 1)
    let b = NestedVarianceHost.MapRect(arr -> arr.Length, "n=${1}", 1)
    let c = NestedVarianceHost.MapDel(d -> 1, "n=${1}", 1)
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r27_nested_delegate_variance.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.Empty(errors)
    }

    @Fact
    func StaticExtension_OrdinaryInference_TypeParamConstrainedToConcreteDelegateOwner_BindsCleanly() {
        const csSource = `#nullable enable
using System;

namespace R27StaticExtDelegateOwnerConstraint6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<T, bool> f) where R : T => 1;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r27-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R27StaticExtDelegateOwnerConstraint6405",
                csSource
            )
            const gsSource = `import System
import R27StaticExtDelegateOwnerConstraint6405

class Item { }

func Main() {
    let a = Box[Func[int32, bool]].Pick((x int32) -> true, y -> y(0))
    let b = Box[Func[Item, bool]].Pick((x Item) -> true, y -> y(Item()))
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r27_static_ext_delegate_owner.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func InterpolatedStringHandler_FuncObjectArrayForwardedToFuncPointerArray_IsRejected() {
        const csSource = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace R28PointerArrayVariance6405 {
    [InterpolatedStringHandler]
    public unsafe ref struct FuncIntPtrArrayHandler {
        public FuncIntPtrArrayHandler(int literalLength, int formattedCount, Func<int*[], int> f) { }
        public void AppendLiteral(string s) { }
        public void AppendFormatted(int value) { }
    }

    public static class PtrHandlerHost {
        public static int UsePtr(
            Func<object[], int> f,
            [InterpolatedStringHandlerArgument("f")] FuncIntPtrArrayHandler h
        ) => 0;
    }
}
`
        using let fixture = CSharpFixture(csSource, assemblyName: "R28PointerArrayVariance6405", allowUnsafe: true)
        const gsSource = `import System
import R28PointerArrayVariance6405

func Main() {
    let f Func[[]object, int32] = (arr []object) -> arr.Length
    let _ = PtrHandlerHost.UsePtr(f, "n=${1}")
}
`
        let (errors, _, _) = BindWithModel(
            gsSource,
            "issue6405_r28_pointer_array_handler.gs",
            []string{fixture.AssemblyPath}
        )
        Assert.NotEmpty(errors)
    }

    @Fact
    func InterpolatedStringHandler_Rank1NonSzArrayCovariance_OneWayOnly() {
        let objectNonSz = typeof(object).MakeArrayType(1)
        let stringNonSz = typeof(string).MakeArrayType(1)
        let intPtrArray = typeof(int32).MakePointerType().MakeArrayType()
        Assert.True(InterpolatedStringHandlerInfo.IsClrReferenceVarianceConvertible(objectNonSz, typeof([]string)))
        Assert.False(InterpolatedStringHandlerInfo.IsClrReferenceVarianceConvertible(typeof([]object), stringNonSz))
        Assert.False(InterpolatedStringHandlerInfo.IsClrReferenceVarianceConvertible(objectNonSz, typeof([]int32)))
        Assert.False(InterpolatedStringHandlerInfo.IsClrReferenceVarianceConvertible(typeof([]object), intPtrArray))
    }

    @Fact
    func StaticExtension_OrdinaryInference_MismatchedDelegateSiblingPrunedForConcreteDelegateConstraint() {
        const csSource = `#nullable enable
using System;

namespace R28StaticExtDelegateMismatch6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<string, int> f) where R : T => 0;
            public static int Pick<R>(R extra, Func<T, bool> f) => 1;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r28-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R28StaticExtDelegateMismatch6405",
                csSource
            )
            const gsSource = `import System
import R28StaticExtDelegateMismatch6405

class Item { }

func Main() {
    let a = Box[Func[int32, bool]].Pick((s string) -> true, y -> y(0))
    let b = Box[Func[Item, bool]].Pick((s string) -> true, y -> y(Item()))
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r28_static_ext_delegate_mismatch.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func StaticExtension_OrdinaryInference_ConcreteDelegateConstraintUsesRuntimeEquivalentIdentity() {
        const csSource = `#nullable enable
using System;

namespace R29StaticExtDelegateIdentity6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<string, int> f) where R : T => 0;
            public static int Pick<R>(R extra, Func<int, int> f) => 1;

            public static int PickOnlyConstrained<R>(R extra, Func<T, bool> f) where R : T => 2;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r29-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R29StaticExtDelegateIdentity6405",
                csSource
            )
            const gsSource = `import System
import R29StaticExtDelegateIdentity6405

class Item { }

func Main() {
    let f Func[int32, int32] = (x int32) -> 1
    let p Predicate[int32] = (x int32) -> true
    let a = Box[Func[int32, int64]].Pick(f, y -> y + 1)
    let b = Box[Func[int32, int64]].Pick((x int32) -> 1, y -> y + 1)
    let c = Box[Func[string?, int64]].Pick((x string?) -> 1, y -> y + 1)
    let d = Box[Func[Item?, int64]].Pick((x Item) -> 1, y -> y + 1)
    let e = Box[Func[string?, bool]].PickOnlyConstrained((x string) -> true, y -> y(nil))
    let g = Box[Func[Item?, bool]].PickOnlyConstrained((x Item) -> true, y -> y(nil))
    let h = Box[Func[int64, bool]].Pick((x int32) -> true, y -> y + 1)
    let k = Box[Func[int32, bool]].Pick(p, y -> y + 1)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r29_static_ext_delegate_identity.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func StaticExtension_OrdinaryInference_ConcreteDelegateConstraintAllowsReferenceVariance() {
        const csSource = `#nullable enable
using System;

namespace R30StaticExtDelegateVariance6405 {
    public sealed class Box<T> { }
    public class ClrBase { }
    public sealed class ClrDerived : ClrBase { }
    public sealed class SourceType { }
    public sealed class TargetType {
        public static implicit operator TargetType(SourceType s) => new TargetType();
    }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<string, int> f) where R : T => 0;
            public static int Pick<R>(R extra, Func<int, int> f) => 1;

            public static int PickOnlyConstrained<R>(R extra, Func<T, object> f) where R : T => 2;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r30-var-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R30StaticExtDelegateVariance6405",
                csSource
            )
            const gsSource = `import System
import R30StaticExtDelegateVariance6405

func Main() {
    let fObj Func[object, bool] = (o object) -> true
    let fStr Func[string, string] = (s string) -> s
    let fBase Func[ClrBase, bool] = (b ClrBase) -> true
    let fDer Func[ClrDerived, ClrDerived] = (d ClrDerived) -> d
    let fInt Func[int32, int32] = (x int32) -> 1
    let fSrc Func[string, SourceType] = (s string) -> SourceType()

    let a = Box[Func[string, bool]].PickOnlyConstrained(fObj, y -> y(""))
    let b = Box[Func[string, bool]].PickOnlyConstrained((o object) -> true, y -> y(""))
    let c = Box[Func[string, object]].PickOnlyConstrained(fStr, y -> y(""))
    let d = Box[Func[string, object]].PickOnlyConstrained((s string) -> s, y -> y(""))
    let e = Box[Func[ClrDerived, bool]].PickOnlyConstrained(fBase, y -> y(ClrDerived()))
    let f = Box[Func[ClrDerived, bool]].PickOnlyConstrained((x ClrBase) -> true, y -> y(ClrDerived()))
    let g = Box[Func[ClrDerived, ClrBase]].PickOnlyConstrained(fDer, y -> y(ClrDerived()))
    let j = Box[Func[ClrDerived, ClrBase]].PickOnlyConstrained((x ClrDerived) -> x, y -> y(ClrDerived()))

    let h = Box[Func[int32, int64]].Pick(fInt, y -> y + 1)
    let k = Box[Func[string, TargetType]].Pick(fSrc, y -> y + 1)
    let m = Box[Func[string, TargetType]].Pick((s string) -> SourceType(), y -> y + 1)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r30_static_ext_delegate_variance.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)

            const sourceHierarchyGs = `import System
import R30StaticExtDelegateVariance6405

open class BaseItem { }
class DerivedItem : BaseItem { }

func Main() {
    let e = Box[Func[DerivedItem, bool]].PickOnlyConstrained((x BaseItem) -> true, y -> y(DerivedItem()))
    let g = Box[Func[DerivedItem, BaseItem]].PickOnlyConstrained((x DerivedItem) -> x, y -> y(DerivedItem()))
}
`
            let (sourceErrors, _, _) = BindWithModel(
                sourceHierarchyGs,
                "issue6405_r30_static_ext_source_variance.gs",
                []string{assemblyPath}
            )
            Assert.DoesNotContain(
                sourceErrors,
                (d Diagnostic) -> d.Message.Contains("Cannot infer the type of lambda parameter")
            )
            Assert.DoesNotContain(sourceErrors, (d Diagnostic) -> d.Message.Contains("is not a function"))
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func StaticExtension_OrdinaryInference_TypedDestructuringLambdaConcreteDelegateConstraint() {
        const csSource = `#nullable enable
using System;

namespace R30StaticExtDestructuring6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<string, int> f) where R : T => 0;
            public static int Pick<R>(R extra, Func<int, int> f) => 1;

            public static int PickOnlyConstrained<R>(R extra, Func<T, int> f) where R : T => 2;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r30-destr-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R30StaticExtDestructuring6405",
                csSource
            )
            const gsSource = `import System
import R30StaticExtDestructuring6405

func Main() {
    let a = Box[Func[(string, int32), int64]].Pick(((s string, n int32)) -> 1, y -> y + 1)
    let b = Box[Func[(int32, int32), int32]].Pick(((s string, n int32)) -> 1, y -> y + 1)
    let c = Box[Func[(string, int32), int32]].PickOnlyConstrained(((s string, n int32)) -> 1, y -> y(("a", 1)))
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r30_static_ext_destructuring.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)

            const sourceDestrGs = `import System
import R30StaticExtDestructuring6405

class Item { }

func Main() {
    let d = Box[Func[(Item, int32), int64]].Pick(((i Item, n int32)) -> 1, y -> y + 1)
}
`
            let (sourceErrors, _, _) = BindWithModel(
                sourceDestrGs,
                "issue6405_r30_static_ext_source_destructuring.gs",
                []string{assemblyPath}
            )
            Assert.DoesNotContain(
                sourceErrors,
                (d Diagnostic) -> d.Message.Contains("Cannot infer the type of lambda parameter")
            )
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func StaticExtension_OrdinaryInference_RefParameterLambdaPrunedForFuncConstraint() {
        const csSource = `#nullable enable
using System;

namespace R31StaticExtRefParam6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(R extra, Func<string, int> f) where R : T => 0;
            public static int Pick(object extra, Func<int, int> f) => 1;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r31-ref-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R31StaticExtRefParam6405",
                csSource
            )
            const gsSource = `import System
import R31StaticExtRefParam6405

class Item { }

func Main() {
    let a = Box[Func[string, bool]].Pick((ref x string) -> true, y -> y + 1)
    let b = Box[Func[Item, bool]].Pick((ref x Item) -> true, y -> y + 1)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r31_static_ext_ref_param.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func StaticExtension_ExpandedParams_OrdinaryInferenceAndMismatchRecovery() {
        const csSource = `#nullable enable
using System;

namespace R32StaticExtParams6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Pick<R>(Func<T, R> f, params object[] extras) => extras.Length;
            public static int PickMany<R>(Func<T, R> f, params Func<T, int>[] more) => more.Length;
            public static int PickInts<R>(Func<T, R> f, params int[] values) => values.Length;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r32-params-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R32StaticExtParams6405",
                csSource
            )
            const validGs = `import System
import R32StaticExtParams6405

class Item {
    public var V int32 = 1
}

func Main() {
    let a = Box[Item].Pick(x -> x.V, (n int32) -> true)
    let b = Box[Item].Pick(x -> x.V, "a", (n int32) -> true)
    let c = Box[Item].Pick(x -> x.V, []object{"a", "b"})
    let d = Box[Item].PickMany(x -> x.V, y -> y.V, z -> z.V)
}
`
            let (validErrors, _, _) = BindWithModel(
                validGs,
                "issue6405_r32_static_ext_params_valid.gs",
                []string{assemblyPath}
            )
            Assert.Empty(validErrors)

            const recoveryGs = `import System
import R32StaticExtParams6405

class Item {
    public var V int32 = 1
}

func Main() {
    let a = Box[Item].Pick((n int32) -> n, "a", "b")
}
`
            let (recoveryErrors, _, _) = BindWithModel(
                recoveryGs,
                "issue6405_r32_static_ext_params_recovery.gs",
                []string{assemblyPath}
            )
            Assert.Contains(recoveryErrors, (d Diagnostic) -> d.Id == "GS0155")
            Assert.DoesNotContain(recoveryErrors, (d Diagnostic) -> d.Id == "GS0159")

            const invalidSiblingGs = `import System
import R32StaticExtParams6405

class Item {
    public var V int32 = 1
}

func Main() {
    let a = Box[Item].PickInts((n string) -> n, 1, "bad")
}
`
            let (invalidSiblingErrors, _, _) = BindWithModel(
                invalidSiblingGs,
                "issue6405_r32_static_ext_params_invalid_sibling.gs",
                []string{assemblyPath}
            )
            Assert.Contains(invalidSiblingErrors, (d Diagnostic) -> d.Id == "GS0159")
            Assert.DoesNotContain(invalidSiblingErrors, (d Diagnostic) -> d.Id == "GS0155")
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func FailedCallsWithoutLambdas_PreserveUnableToFindFunctionAcrossManyErrors() {
        let sb = System.Text.StringBuilder()
        sb.AppendLine("func Main() {")
        for var i = 0; i < 200; i++ {
            sb.AppendLine("    let _ = \"\".Missing(${i})")
        }
        sb.AppendLine("}")
        let (errors, _, _) = BindWithModel(sb.ToString(), "issue6405_r32_many_missing_calls.gs")
        Assert.Equal(200, errors.Count((d Diagnostic) -> d.Id == "GS0159"))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0155")
    }

    @Fact
    func NestedLambdaMismatches_ReportBothInnerAndOuterGS0155WithoutGS0159() {
        const gsSource = `import System.Collections.Generic
import System.Linq

func Main() {
    let a = List[string]().Single((s int32) -> List[string]().Single((n int32) -> true) == "")
    let b = List[string]().Single((s int32) -> List[string]().Any((x int64) -> true))
}
`
        let (errors, _, _) = BindWithModel(gsSource, "issue6405_r33_nested_lambda_mismatches.gs")
        Assert.Equal(4, errors.Count((d Diagnostic) -> d.Id == "GS0155"))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0159")
    }

    @Fact
    func StaticExtension_ParamsNormalFormImplicitConversionWrapper_InfersLambdaTarget() {
        const csSource = `#nullable enable
using System;

namespace R33StaticExtParamsWrapper6405 {
    public sealed class Box<T> { }
    public sealed class StringArrayWrapper {
        public static implicit operator string[](StringArrayWrapper w) => Array.Empty<string>();
    }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Map<R>(Func<T, R> f, params T[] items) => items.Length;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r33-wrap-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R33StaticExtParamsWrapper6405",
                csSource
            )
            const validGs = `import System
import R33StaticExtParamsWrapper6405

func Main() {
    let a = Box[string].Map(s -> s.Length, StringArrayWrapper())
    let b = Box[string].Map(s -> s.Length, "x", "y")
}
`
            let (validErrors, _, _) = BindWithModel(
                validGs,
                "issue6405_r33_static_ext_params_wrapper_valid.gs",
                []string{assemblyPath}
            )
            Assert.Empty(validErrors)

            const recoveryGs = `import System
import R33StaticExtParamsWrapper6405

func Main() {
    let a = Box[string].Map((n int32) -> n, StringArrayWrapper())
}
`
            let (recoveryErrors, _, _) = BindWithModel(
                recoveryGs,
                "issue6405_r33_static_ext_params_wrapper_recovery.gs",
                []string{assemblyPath}
            )
            Assert.Contains(recoveryErrors, (d Diagnostic) -> d.Id == "GS0155")
            Assert.DoesNotContain(recoveryErrors, (d Diagnostic) -> d.Id == "GS0159")
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    @Fact
    func StaticExtension_ParamsNullableArrayMismatch_PrunedAgainstCompetingOverload() {
        const csSource = `#nullable enable
using System;

namespace R34StaticExtParamsNullability6405 {
    public sealed class Box<T> { }

    public static class BoxExtensions {
        extension<T>(Box<T>) {
            public static int Map<R>(Func<int, R> f, params T[] items) => 0;
            public static int Map<R>(Func<string, R> f, params object[] items) => 1;
        }
    }
}
`
        let dir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "issue6405-r34-null-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(dir)
        try {
            let assemblyPath = Issue6335ExtensionBlockMetadataTests.CompileCSharp15(
                dir,
                "R34StaticExtParamsNullability6405",
                csSource
            )
            const gsSource = `import System
import R34StaticExtParamsNullability6405

func Main() {
    let items []string? = []string?{"a", nil}
    let a = Box[string].Map(s -> s.Length, items)
}
`
            let (errors, _, _) = BindWithModel(
                gsSource,
                "issue6405_r34_static_ext_params_nullability.gs",
                []string{assemblyPath}
            )
            Assert.Empty(errors)
        } finally {
            try {
                Directory.Delete(dir, true)
            } catch (Exception) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    shared {
        private func BindWithModel(source string, fileName string, extraReferences IEnumerable[string]? = nil)(
            ImmutableArray[Diagnostic],
            SyntaxTree,
            Compilation
        ) {
            let refPaths = HostRuntime.Assemblies().Concat(extraReferences ?? Array.Empty[string]())
            using let references = ReferenceResolver.WithReferences(refPaths)
            let tree = SyntaxTree.Parse(SourceText.From(source, fileName))
            let compilation = Compilation(references, tree)
            let errors = compilation
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToImmutableArray()
            return (errors, tree, compilation)
        }

        private func Snippet(source string, diagnostic Diagnostic) string -> source.Substring(
            diagnostic.Location.Span.Start,
            diagnostic.Location.Span.Length
        )

        private func Descendants(root SyntaxNode) IEnumerable[SyntaxNode] {
            let result = List[SyntaxNode]()
            let stack = Stack[SyntaxNode]()
            stack.Push(root)
            while stack.Count > 0 {
                let node = stack.Pop()
                result.Add(node)
                for child in node.GetChildren() {
                    stack.Push(child)
                }
            }
            return result
        }

        private let ProbeRule DiagnosticDescriptor = DiagnosticDescriptor(
            "PROBE6405",
            "Recovery probe",
            "Probe",
            "Testing",
            DiagnosticSeverity.Info,
            isEnabledByDefault: true
        )
    }

    @GSharpDiagnosticAnalyzer
    private class RecoveryProbeAnalyzer : GSharpDiagnosticAnalyzer {
        prop SyntaxCallCount int32 {
            get;
            private set;
        }

        prop SyntaxLambdaCount int32 {
            get;
            private set;
        }

        prop BoundNodeCount int32 {
            get;
            private set;
        }

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(
            Issue6405LambdaParameterMismatchDiagnosticTests.ProbeRule
        )

        override func Initialize(context AnalysisContext) {
            context.RegisterSyntaxNodeAction(
                (ctx SyntaxNodeAnalysisContext) -> {
                    if ctx.Node.Kind == SyntaxKind.CallExpression {
                        SyntaxCallCount++
                    } else if ctx.Node.Kind == SyntaxKind.LambdaExpression {
                        SyntaxLambdaCount++
                    }
                    let _ = ctx.SemanticModel.GetTypeInfo(ctx.Node)
                },
                SyntaxKind.CallExpression,
                SyntaxKind.LambdaExpression
            )
            context.RegisterBoundNodeAction(
                (ctx BoundNodeAnalysisContext) -> {
                    BoundNodeCount++
                },
                BoundNodeKind.VariableDeclaration,
                BoundNodeKind.ErrorExpression,
                BoundNodeKind.FunctionLiteralExpression
            )
        }
    }
}
