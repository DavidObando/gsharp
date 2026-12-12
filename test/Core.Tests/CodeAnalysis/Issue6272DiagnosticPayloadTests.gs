// <copyright file="Issue6272DiagnosticPayloadTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import Gsharp.Values
import RoslynMetadataReference = Microsoft.CodeAnalysis.MetadataReference
import System
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Threading
import Xunit

/// Verifies structured (cref:Diagnostic.Properties) payloads for GS0158, GS0159, GS0154, GS0130, and GS0125 (#6272).
class Issue6272DiagnosticPayloadTests {
    @Fact
    func Gs0158_InstanceChainedStaticAndClrReceivers_PopulateMissingNameSpanAndType() {
        let source = `package Demo

import System.Collections.Generic

class Inner {
    var Count int32
}

class Outer {
    var B Inner = Inner{}
}

class Widget {
    var Value int32
}

func Test(a Outer, w Widget, s string, items List[int32]) {
    let x1 = w.Missing
    let x2 = a.B.Missing
    let x3 = Widget.MissingStatic
    let x4 = s.NoSuchStringMember
    let x5 = items.NoSuchListMember
    w.MissingWrite = 1
    a.B.MissingChainWrite = 2
}
`
        let (compilation, tree) = Compile(source)
        let diagnostics = compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0158").ToArray()
        Assert.Equal(7, diagnostics.Length)

        AssertMemberPayload(diagnostics[0], tree.Text, "Missing", "w", "Widget", "T:Demo.Widget")
        AssertMemberPayload(diagnostics[1], tree.Text, "Missing", "a.B", "Inner", "T:Demo.Inner")
        AssertMemberPayload(diagnostics[2], tree.Text, "MissingStatic", "Widget", "Widget", "T:Demo.Widget")
        AssertMemberPayload(diagnostics[3], tree.Text, "NoSuchStringMember", "s", "string", "T:System.String")
        AssertMemberPayload(
            diagnostics[4],
            tree.Text,
            "NoSuchListMember",
            "items",
            "System.Collections.Generic.List[int32]",
            "T:System.Collections.Generic.List`1"
        )
        AssertMemberPayload(diagnostics[5], tree.Text, "MissingWrite", "w", "Widget", "T:Demo.Widget")
        AssertMemberPayload(diagnostics[6], tree.Text, "MissingChainWrite", "a.B", "Inner", "T:Demo.Inner")
    }

    @Fact
    func Gs0158_NullableReceiver_PopulatesMissingNameSpanAndNullableType() {
        let source = `package Demo

class Widget {
    var Value int32
}

func Test(w Widget?) {
    let x = w.Value
}
`
        let (compilation, tree) = Compile(source)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0158"))
        AssertMemberPayload(diagnostic, tree.Text, "Value", "w", "Widget?", "T:Demo.Widget")
    }

    @Fact
    func Gs0159_SourceChainedClrAndNullableReceivers_PopulateMissingNameSpanAndType() {
        let source = `package Demo

import System

class Inner {
    func Ping() { }
}

class Outer {
    var B Inner = Inner{}
}

class Widget {
    func Run() { }
}

func Test(a Outer, w Widget, nullableWidget Widget?, s string) {
    w.NoSuchMethod(1)
    a.B.NoSuchChainMethod()
    s.NoSuchStringMethod()
    Math.NoSuchStaticMethod(1)
    nullableWidget.Run()
}
`
        let (compilation, tree) = Compile(source)
        let diagnostics = compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0159").ToArray()
        Assert.Equal(5, diagnostics.Length)

        AssertMemberPayload(diagnostics[0], tree.Text, "NoSuchMethod", "w", "Widget", "T:Demo.Widget")
        AssertMemberPayload(diagnostics[1], tree.Text, "NoSuchChainMethod", "a.B", "Inner", "T:Demo.Inner")
        AssertMemberPayload(diagnostics[2], tree.Text, "NoSuchStringMethod", "s", "string", "T:System.String")
        AssertMemberPayload(diagnostics[3], tree.Text, "NoSuchStaticMethod", "Math", "System.Math", "T:System.Math")
        AssertMemberPayload(diagnostics[4], tree.Text, "Run", "nullableWidget", "Widget?", "T:Demo.Widget")
    }

    @Fact
    func Gs0154_FunctionMethodConstructorAndOverloadedCalls_PopulateCalleeAndCandidates() {
        let source = `package Demo

func Add(a int32, b int32) int32 -> a + b

func Overloaded(x string) { }
func Overloaded(x string, y int32) { }

class Inner {
    func Format(n int32) string -> n.ToString()
    func Format(n int32, prefix string) string -> prefix + n.ToString()
}

class Outer {
    var B Inner = Inner{}
}

class Point(X int32, Y int32)

class Box {
    init(value int32) { }
    init(value string, count int32) { }
}

func Test(a Outer, maybeText string?) {
    let r1 = Add("bad", 1)
    let r2 = a.B.Format("bad")
    let r3 = Point("bad", 2)
    let r4 = Box("bad")
    Overloaded(maybeText)
}
`
        let (compilation, tree) = Compile(source)
        let diagnostics = compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154").ToArray()
        Assert.Equal(5, diagnostics.Length)

        // Free function call.
        let freeCall = diagnostics[0]
        Assert.Equal("Add", freeCall.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Add(int32, int32)", freeCall.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal(
            "M:Demo.Add(System.Int32,System.Int32)",
            freeCall.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        Assert.Equal("Add(int32, int32)", freeCall.Properties[DiagnosticPropertyKeys.CandidateOverloads])
        Assert.Equal("a", freeCall.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", freeCall.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", freeCall.Properties[DiagnosticPropertyKeys.ActualType])
        Assert.False(freeCall.Properties.ContainsKey(DiagnosticPropertyKeys.ReceiverType))

        // Chained receiver method call with multiple overloads on Inner.
        let methodCall = diagnostics[1]
        Assert.Equal("Format", methodCall.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Inner.Format(int32)", methodCall.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.Inner.Format(System.Int32)", methodCall.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal(
            "Inner.Format(int32)\nInner.Format(int32, string)",
            methodCall.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("n", methodCall.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", methodCall.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", methodCall.Properties[DiagnosticPropertyKeys.ActualType])
        AssertReceiverPayload(methodCall, tree.Text, "a.B", "Inner", "T:Demo.Inner")

        // Primary constructor call.
        let primaryCtor = diagnostics[2]
        Assert.Equal("Point", primaryCtor.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Point.init(int32, int32)", primaryCtor.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal(
            "M:Demo.Point.#ctor(System.Int32,System.Int32)",
            primaryCtor.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        Assert.Equal("Point.init(int32, int32)", primaryCtor.Properties[DiagnosticPropertyKeys.CandidateOverloads])
        Assert.Equal("X", primaryCtor.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", primaryCtor.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", primaryCtor.Properties[DiagnosticPropertyKeys.ActualType])

        // Overloaded explicit constructor call.
        let explicitCtor = diagnostics[3]
        Assert.Equal("Box", explicitCtor.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Box.init(int32)", explicitCtor.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.Box.#ctor(System.Int32)", explicitCtor.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal(
            "Box.init(int32)\nBox.init(string, int32)",
            explicitCtor.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("value", explicitCtor.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", explicitCtor.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", explicitCtor.Properties[DiagnosticPropertyKeys.ActualType])

        // Overloaded free function rejected by null-safety gate.
        let overloadedNullSafety = diagnostics[4]
        Assert.Equal("Overloaded", overloadedNullSafety.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Overloaded(string)", overloadedNullSafety.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal(
            "M:Demo.Overloaded(System.String)",
            overloadedNullSafety.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        Assert.Equal(
            "Overloaded(string)\nOverloaded(string, int32)",
            overloadedNullSafety.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("x", overloadedNullSafety.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("string", overloadedNullSafety.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string?", overloadedNullSafety.Properties[DiagnosticPropertyKeys.ActualType])
    }

    @Fact
    func Gs0130_UnknownFunctionInFunctionAndMethodScopes_PopulatesNamePositionAndScope() {
        let source = `package Demo

func Run() {
    let localVal = 1
    UnknownHelper(localVal)
}

class Worker {
    func Compute() {
        UnknownMethodCall()
    }
}
`
        let (compilation, tree) = Compile(source)
        let model = compilation.GetSemanticModel(tree)
        let diagnostics = compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0130").ToArray()
        Assert.Equal(2, diagnostics.Length)

        let inFunction = diagnostics[0]
        Assert.Equal("UnknownHelper", inFunction.Properties[DiagnosticPropertyKeys.MissingName])
        let pos1 = AssertLookupPosition(inFunction, tree.Text, "UnknownHelper")
        Assert.Equal("Function", inFunction.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Demo.Run", inFunction.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("M:Demo.Run", inFunction.Properties[DiagnosticPropertyKeys.EnclosingScopeId])
        Assert.Contains(model.LookupSymbols(pos1), (s Symbol) -> s.Name == "localVal")

        let inMethod = diagnostics[1]
        Assert.Equal("UnknownMethodCall", inMethod.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(inMethod, tree.Text, "UnknownMethodCall")
        Assert.Equal("Method", inMethod.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Worker.Compute", inMethod.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("M:Demo.Worker.Compute", inMethod.Properties[DiagnosticPropertyKeys.EnclosingScopeId])
    }

    @Fact
    func Gs0125_UnknownVariableInFunctionMethodConstructorAndWrite_PopulatesNamePositionAndScope() {
        let source = `package Demo

func Run() {
    let visible = 42
    let a = missingInFunc
    missingWrite = 1
}

class Worker {
    init() {
        let b = missingInCtor
    }

    func Compute() {
        let c = missingInMethod
    }
}
`
        let (compilation, tree) = Compile(source)
        let model = compilation.GetSemanticModel(tree)
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0125")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(4, diagnostics.Length)

        let inFunc = diagnostics[0]
        Assert.Equal("missingInFunc", inFunc.Properties[DiagnosticPropertyKeys.MissingName])
        let posFunc = AssertLookupPosition(inFunc, tree.Text, "missingInFunc")
        Assert.Equal("Function", inFunc.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Demo.Run", inFunc.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("M:Demo.Run", inFunc.Properties[DiagnosticPropertyKeys.EnclosingScopeId])
        Assert.Contains(model.LookupSymbols(posFunc), (s Symbol) -> s.Name == "visible")

        let writeDiag = diagnostics[1]
        Assert.Equal("missingWrite", writeDiag.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(writeDiag, tree.Text, "missingWrite")
        Assert.Equal("Function", writeDiag.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Demo.Run", writeDiag.Properties[DiagnosticPropertyKeys.EnclosingScope])

        let inCtor = diagnostics[2]
        Assert.Equal("missingInCtor", inCtor.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(inCtor, tree.Text, "missingInCtor")
        Assert.Equal("Constructor", inCtor.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Worker.init", inCtor.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("M:Demo.Worker.#ctor", inCtor.Properties[DiagnosticPropertyKeys.EnclosingScopeId])

        let inMethod = diagnostics[3]
        Assert.Equal("missingInMethod", inMethod.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(inMethod, tree.Text, "missingInMethod")
        Assert.Equal("Method", inMethod.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Worker.Compute", inMethod.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("M:Demo.Worker.Compute", inMethod.Properties[DiagnosticPropertyKeys.EnclosingScopeId])
    }

    @Fact
    func Gs0125_TopLevelPackageScope_PopulatesPackageScopeMetadata() {
        let source = `package Demo

let x = missingGlobal
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "test.gs"))
        let compilation = Compilation(tree)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0125"))
        Assert.Equal("missingGlobal", diagnostic.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(diagnostic, tree.Text, "missingGlobal")
        Assert.Equal("Package", diagnostic.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Demo", diagnostic.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("N:Demo", diagnostic.Properties[DiagnosticPropertyKeys.EnclosingScopeId])
    }

    @Fact
    func BodyLocalDelta_RelocatesReceiverSpanStartAndLookupPositionInProperties() {
        let before = `package Demo

class Widget {
    var Value int32
}

func First() int32 {
    return 1
}

func Second(w Widget) {
    let a = w.Missing
    let b = unknownLocal
}
`
        let tree = SyntaxTree.Parse(SourceText.From(before, "test.gs"))
        let compilation = Compilation(tree){IsLibrary = true}
        let targetStart = before.IndexOf("return 1", StringComparison.Ordinal)
        let edit = TextChange(TextSpan(targetStart, "return 1".Length), "return 100000")
        let docChanges = DocumentChanges(tree, ImmutableArray.Create(edit), ImmutableArray[TextSpan].Empty)
        let changes = FixChanges(ImmutableArray.Create(docChanges))
        let delta = DiagnosticDeltaCalculator.Compute(
            DeltaBaseline.Create(compilation),
            changes,
            ImmutableArray[Diagnostic].Empty,
            CancellationToken.None
        )
        Assert.True(delta.BodyLocal)
        let relocatedMember = Assert.Single(delta.Persisting.Where((d Diagnostic) -> d.Id == "GS0158"))
        let relocatedVar = Assert.Single(delta.Persisting.Where((d Diagnostic) -> d.Id == "GS0125"))
        let editedText = docChanges.GetChangedText()
        AssertMemberPayload(relocatedMember, editedText, "Missing", "w", "Widget", "T:Demo.Widget")
        let _ = AssertLookupPosition(relocatedVar, editedText, "unknownLocal")
    }

    @Fact
    func Gs0154_NestedClrPlatformContainerRejectionInsideOuterCall_KeepsInnerClrCallee() {
        using let fixture = CSharpFixture(`#nullable disable
namespace Nested4480 {
    public static class Ob {
        public static System.Collections.Generic.List<string> Strings() => new System.Collections.Generic.List<string>();
    }
}
#nullable enable
namespace Nested4480 {
    public static class Calls {
        public static int Required(System.Collections.Generic.List<string> items) => items.Count;
    }
}
`)
        let source = `package Demo

import Nested4480

class Box(Value int32)

func Apply(action () -> int32) { }

func Test() {
    let b = Box(Calls.Required(Ob.Strings()))
    Apply(() -> Calls.Required(Ob.Strings()))
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "test.gs"))
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(2, diagnostics.Length)
        for diagnostic in diagnostics {
            Assert.Equal("Required", diagnostic.Properties[DiagnosticPropertyKeys.CalleeName])
            Assert.Equal(
                "Nested4480.Calls.Required(System.Collections.Generic.List[string])",
                diagnostic.Properties[DiagnosticPropertyKeys.CalleeDisplay]
            )
            Assert.Equal(
                "M:Nested4480.Calls.Required(System.Collections.Generic.List{System.String})",
                diagnostic.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
            )
            Assert.Equal("items", diagnostic.Properties[DiagnosticPropertyKeys.ParameterName])
            Assert.Equal(
                "System.Collections.Generic.List[string]",
                diagnostic.Properties[DiagnosticPropertyKeys.ExpectedType]
            )
            Assert.Equal(
                "System.Collections.Generic.List[string!]!",
                diagnostic.Properties[DiagnosticPropertyKeys.ActualType]
            )
        }
    }

    /// PR #6265 (PRRT_kwDOCzQNb86-Mdzp): when two imported types differ only in an
    /// inner `?`, GS0154 states it in the message and in the `ExpectedType` and
    /// `ActualType` payload. The matching nullable parameter accepts the value.
    @Fact
    func Gs0154_InnerNullabilityOnlyMismatch_PayloadStatesTheMessageTypes() {
        using let fixture = CSharpFixture(`#nullable enable
namespace Inner4321 {
    public static class Src {
        public static System.Collections.Generic.List<string?> Items() => new System.Collections.Generic.List<string?>();
        public static int Required(System.Collections.Generic.List<string> items) => items.Count;
        public static int Accepts(System.Collections.Generic.List<string?> items) => items.Count;
    }
}
`)
        let source = `package Demo

import Inner4321

func Test() int32 {
    let ok = Src.Accepts(Src.Items())
    return ok + Src.Required(Src.Items())
}
`
        let text = SourceText.From(source, "test.gs")
        let tree = SyntaxTree.Parse(text)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostic = Assert.Single(compilation.GetDiagnostics())
        Assert.Equal("GS0154", diagnostic.Id)
        Assert.Equal("Src.Items()", text.ToString(diagnostic.Location.Span))
        Assert.Equal(source.IndexOf("Src.Items())\n}", StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal(
            "Parameter 'items' requires a value of type 'System.Collections.Generic.List[string]' but was given a value of type 'System.Collections.Generic.List[string?]'. 'List' is invariant in its type argument's nullability, and inner values of 'System.Collections.Generic.List[string?]' may be 'nil'. Declare the source as 'System.Collections.Generic.List[string]', copy into a new 'System.Collections.Generic.List[string]', or accept 'System.Collections.Generic.List[string?]'.",
            diagnostic.Message
        )
        Assert.Equal("items", diagnostic.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("Required", diagnostic.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "System.Collections.Generic.List[string]",
            diagnostic.Properties[DiagnosticPropertyKeys.ExpectedType]
        )
        Assert.Equal(
            "System.Collections.Generic.List[string?]",
            diagnostic.Properties[DiagnosticPropertyKeys.ActualType]
        )
    }

    /// Issue #6307: GS0154 shows inner nullability of a metadata-annotated type
    /// even when the two sides have different outer types (`List[string?]?` vs `StrictRows?`).
    @Fact
    func Gs0154_MetadataAnnotatedExpectedTypeWithDifferentActualType_ShowsInnerNullabilityInMessageAndPayload() {
        using let fixture = CSharpFixture(`#nullable enable
using System.Collections.Generic;
namespace Repro6307 {
    public sealed class StrictRows : List<string> { }
    public static class Src {
        public static List<string?> Items() => new List<string?> { null };
        public static StrictRows? MaybeStrict() => new StrictRows { "s" };
    }
}
`)
        let source = `package Demo

import Repro6307

func Pick[T](a T, b T) T -> b

func Check() {
    let bad = Pick(Src.Items(), Src.MaybeStrict())
}
`
        let text = SourceText.From(source, "test.gs")
        let tree = SyntaxTree.Parse(text)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostic = Assert.Single(compilation.GetDiagnostics())
        Assert.Equal("GS0154", diagnostic.Id)
        Assert.Equal("Src.MaybeStrict()", text.ToString(diagnostic.Location.Span))
        Assert.Equal(source.IndexOf("Src.MaybeStrict()", StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal(
            "Parameter 'b' requires a value of type 'System.Collections.Generic.List[string?]?' but was given a value of type 'Repro6307.StrictRows?'. 'List' is invariant in its type argument's nullability (writing 'nil' through 'System.Collections.Generic.List[string?]?' would store null in 'Repro6307.StrictRows?'). Use 'IReadOnlyList[string?]?' or 'IEnumerable[string?]?' for read-only access, use a source with matching element nullability, or copy the elements.",
            diagnostic.Message
        )
        Assert.Equal("b", diagnostic.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal(
            "System.Collections.Generic.List[string?]?",
            diagnostic.Properties[DiagnosticPropertyKeys.ExpectedType]
        )
        Assert.Equal("Repro6307.StrictRows?", diagnostic.Properties[DiagnosticPropertyKeys.ActualType])
    }

    /// Issue #6307: GS0155, GS0156, and sibling conversion diagnostics keep inner
    /// nullability on metadata-annotated carriers (`T?` distinct from `T!`) and keep
    /// plain non-annotated types unchanged.
    @Fact
    func Gs0155AndGs0156_MetadataAnnotatedCarriersWithDistinctTypes_ShowInnerNullability() {
        using let fixture = CSharpFixture(`#nullable enable
using System.Collections.Generic;
namespace Conv6307 {
    public sealed class NullRows : List<string?> { }
    public static class Src {
        public static List<string?> Items() => new List<string?> { null };
        public static NullRows? MaybeRows() => new NullRows { "r" };
        public static IList<string?> MutableList() => new List<string?> { null };
        public static string?[] NullableElems() => new string?[] { null };
        public static string?[]? MaybeNullableElems() => new string?[] { null };
        public static Dictionary<string, List<string?>?> NestedDict() => new Dictionary<string, List<string?>?>();
        public static (List<string?>, string?) TupleCarrier() => (new List<string?>(), null);
        public static List<string> PlainStrings() => new List<string>();
    }
}
#nullable disable
namespace Conv6307 {
    public static class Ob {
        public static System.Collections.Generic.List<string> ObList() => new System.Collections.Generic.List<string>();
        public static string[] ObArray() => new string[0];
    }
}
`)
        let source = `package Demo

import Conv6307
import System.Collections.Generic

func Pick[T](a T, b T) T -> b

func Check(flag bool) {
    let a IEnumerable[string] = Src.Items()
    let b Dictionary[string, List[string]] = Src.NestedDict()
    let c []object = Src.NullableElems()
    let d []string = Src.MaybeNullableElems()
    let e (IEnumerable[string], string?) = Src.TupleCarrier()
    let f IEnumerable[string] = Ob.ObList()
    let g []object = Ob.ObArray()
    let h int32 = Src.PlainStrings()
    let i List[string?] = Pick(Src.Items(), Src.MaybeRows())
    let j List[string?] = Src.MutableList()
    let k = switch flag {
        case true: Src.Items()
        default: Src.PlainStrings()
    }
}
`
        let text = SourceText.From(source, "test.gs")
        let tree = SyntaxTree.Parse(text)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics().OrderBy((d Diagnostic) -> d.Location.Span.Start).ToArray()
        Assert.Equal(11, diagnostics.Length)

        Assert.Equal("GS0155", diagnostics[0].Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.List[string?]' to 'System.Collections.Generic.IEnumerable[string]'.",
            diagnostics[0].Message
        )

        Assert.Equal("GS0155", diagnostics[1].Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string?]?]' to 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string]]'. 'Dictionary' is invariant in its type argument's nullability, and inner values of 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string?]?]' may be 'nil'. Declare the source as 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string]]', copy into a new 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string]]', or accept 'System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[string?]?]'.",
            diagnostics[1].Message
        )

        Assert.Equal("GS0156", diagnostics[2].Id)
        Assert.Equal(
            "Cannot convert type '[]string?' to '[]object'. An explicit conversion exists (are you missing a cast?)",
            diagnostics[2].Message
        )

        Assert.Equal("GS0155", diagnostics[3].Id)
        Assert.Equal("Cannot convert type '[]?string?' to '[]string'.", diagnostics[3].Message)

        Assert.Equal("GS0155", diagnostics[4].Id)
        Assert.Equal(
            "Cannot convert type '(System.Collections.Generic.List[string?], string?)' to '(System.Collections.Generic.IEnumerable[string], string?)'.",
            diagnostics[4].Message
        )

        Assert.Equal("GS0155", diagnostics[5].Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.List[string!]!' to 'System.Collections.Generic.IEnumerable[string]'.",
            diagnostics[5].Message
        )

        Assert.Equal("GS0156", diagnostics[6].Id)
        Assert.Equal(
            "Cannot convert type '[]!string!' to '[]object'. An explicit conversion exists (are you missing a cast?)",
            diagnostics[6].Message
        )

        Assert.Equal("GS0155", diagnostics[7].Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.List[string]' to 'int32'.",
            diagnostics[7].Message
        )

        Assert.Equal("GS0155", diagnostics[8].Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.List[string?]?' to 'System.Collections.Generic.List[string?]'.",
            diagnostics[8].Message
        )

        Assert.Equal("GS0156", diagnostics[9].Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.IList[string?]' to 'System.Collections.Generic.List[string?]'. An explicit conversion exists (are you missing a cast?)",
            diagnostics[9].Message
        )

        Assert.Equal("GS0179", diagnostics[10].Id)
        Assert.Equal(
            "All switch-expression arms must produce the same type; expected 'System.Collections.Generic.List[string?]' but arm produces 'System.Collections.Generic.List[string]'.",
            diagnostics[10].Message
        )
    }

    /// Issue #6307 (R1): oblivious `ManagedRef<string>` and `ReadOnlyManagedRef<string>`
    /// preserve both outer and inner platform markers (`managed[string!]!`,
    /// `readonly managed[string!]!`), distinct from annotated nullable forms.
    @Fact
    func Gs0155_ObliviousAndNullableManagedReference_PreservesOuterAndInnerNullability() {
        let valuesPath = typeof(ManagedRef[_]).Assembly.Location
        using let fixture = CSharpFixture(`#nullable disable
using Gsharp.Values;
namespace ObManaged6307 {
    public static class Ob {
        public static ManagedRef<string> Handle() => null;
        public static ReadOnlyManagedRef<string> ReadOnlyHandle() => null;
    }
}
#nullable enable
namespace ObManaged6307 {
    public static class Ann {
        public static ManagedRef<string?>? NullableHandle() => null;
    }
}
`, additionalReferences: []RoslynMetadataReference{RoslynMetadataReference.CreateFromFile(valuesPath)})
        let source = `package Demo

import ObManaged6307

func Check() {
    let a int32 = Ob.Handle()
    let b int32 = Ob.ReadOnlyHandle()
    let c int32 = Ann.NullableHandle()
}
`
        let text = SourceText.From(source, "test.gs")
        let tree = SyntaxTree.Parse(text)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath, valuesPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics().OrderBy((d Diagnostic) -> d.Location.Span.Start).ToArray()
        Assert.Equal(3, diagnostics.Length)

        Assert.Equal("GS0155", diagnostics[0].Id)
        Assert.Equal("Cannot convert type 'managed[string!]!' to 'int32'.", diagnostics[0].Message)

        Assert.Equal("GS0155", diagnostics[1].Id)
        Assert.Equal("Cannot convert type 'readonly managed[string!]!' to 'int32'.", diagnostics[1].Message)

        Assert.Equal("GS0155", diagnostics[2].Id)
        Assert.Equal("Cannot convert type 'managed[string?]?' to 'int32'.", diagnostics[2].Message)
    }

    /// Issue #6307 (R1): annotated non-SZ rank-one arrays (`[*]`) preserve `[*]` and
    /// outer/inner nullability (`[*]string?`, `[*]?string?`, `[*]!string!`) instead of
    /// conflating with vector arrays (`[]`).
    @Fact
    func Gs0155AndGs0154_AnnotatedNonSzRankOneArray_PreservesStarArrayPrefixAndNullability() {
        let nonSzClr = typeof(string).MakeArrayType(1)
        let nonNullElemsNullable = ClrNullability.SymbolFromFlagsOffset(
            nonSzClr,
            ImmutableArray.Create(uint8(1), uint8(2)),
            0
        )
        let nullableElemsNullable = ClrNullability.SymbolFromFlagsOffset(
            nonSzClr,
            ImmutableArray.Create(uint8(2), uint8(2)),
            0
        )
        let obliviousArray = ClrNullability.SymbolFromFlagsOffset(nonSzClr, ImmutableArray[uint8].Empty, 0)

        let bag = DiagnosticBag()
        let location = TextLocation(SourceText.From("x", "test.gs"), TextSpan(0, 1))
        bag.ReportCannotConvert(location, nonNullElemsNullable, TypeSymbol.Int32)
        bag.ReportCannotConvert(location, nullableElemsNullable, TypeSymbol.Int32)
        bag.ReportWrongArgumentType(location, "a", TypeSymbol.Int32, obliviousArray)

        let diagnostics = bag.ToImmutableArray()
        Assert.Equal(3, diagnostics.Length)
        Assert.Equal("Cannot convert type '[*]string?' to 'int32'.", diagnostics[0].Message)
        Assert.Equal("Cannot convert type '[*]?string?' to 'int32'.", diagnostics[1].Message)
        Assert.Equal(
            "Parameter 'a' requires a value of type 'int32' but was given a value of type '[*]!string!'.",
            diagnostics[2].Message
        )
        Assert.Equal("[*]!string!", diagnostics[2].Properties[DiagnosticPropertyKeys.ActualType])
        Assert.Equal("[*]?string?", SymbolDisplay.ToTypeDisplayString(nullableElemsNullable))
        Assert.Equal("[*]!string!", SymbolDisplay.ToTypeDisplayString(obliviousArray))
    }

    /// Issue #6307 (R2): symbolic non-SZ rank-one arrays retain their symbolic
    /// `ImportedTypeSymbol.TypeArguments[0]` element nullability under platform and
    /// nullable wrappers (`[*]!string?`, `[*]?string?`) instead of erasing via CLR type.
    @Fact
    func Gs0155AndGs0154_SymbolicNonSzRankOneArray_PreservesSymbolicElementNullability() {
        let nonSzClr = typeof(string).MakeArrayType(1)
        let symbolicNonSz = ImportedTypeSymbol.GetConstructed(
            nonSzClr,
            openDefinition: nil,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
        )
        let obliviousSymbolic = PlatformTypeSymbol.Get(symbolicNonSz)
        let nullableSymbolic = NullableTypeSymbol.Get(symbolicNonSz)

        let bag = DiagnosticBag()
        let location = TextLocation(SourceText.From("x", "test.gs"), TextSpan(0, 1))
        bag.ReportCannotConvert(location, obliviousSymbolic, TypeSymbol.Int32)
        bag.ReportWrongArgumentType(location, "a", TypeSymbol.Int32, nullableSymbolic)

        let diagnostics = bag.ToImmutableArray()
        Assert.Equal(2, diagnostics.Length)
        Assert.Equal("Cannot convert type '[*]!string?' to 'int32'.", diagnostics[0].Message)
        Assert.Equal(
            "Parameter 'a' requires a value of type 'int32' but was given a value of type '[*]?string?'.",
            diagnostics[1].Message
        )
        Assert.Equal("[*]?string?", diagnostics[1].Properties[DiagnosticPropertyKeys.ActualType])
        Assert.Equal("[*]!string?", SymbolDisplay.ToTypeDisplayString(obliviousSymbolic))
        Assert.Equal("[*]?string?", SymbolDisplay.ToTypeDisplayString(nullableSymbolic))
    }

    /// Issue #6307 (R1): GS0474 shows inner nullability on a non-delegate `Expression[T]`
    /// target type (`Expression[List[string?]]`).
    @Fact
    func Gs0474_ExpressionTreeNonDelegateTargetWithAnnotatedType_ShowsInnerNullability() {
        using let fixture = CSharpFixture(`#nullable enable
using System.Collections.Generic;
using System.Linq.Expressions;
namespace Expr6307 {
    public static class Sink {
        public static Expression<List<string?>> Target = null!;
    }
}
`)
        let source = `package Demo

import Expr6307

func Check() {
    Sink.Target = () -> 1
}
`
        let text = SourceText.From(source, "test.gs")
        let tree = SyntaxTree.Parse(text)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostic = Assert.Single(compilation.GetDiagnostics())
        Assert.Equal("GS0474", diagnostic.Id)
        Assert.Equal(
            "Cannot convert a lambda expression to 'System.Linq.Expressions.Expression[System.Collections.Generic.List[string?]]' because expression-tree targets must be 'System.Linq.Expressions.Expression[TDelegate]' where 'TDelegate' is a delegate type.",
            diagnostic.Message
        )
    }

    @Fact
    func Gs0154_GenericSourceConstructors_KeepOpenSymbolIdAndSingleCandidateOverload() {
        let source = `package Demo

class PrimaryBox[T](Value T)

class ExplicitBox[T] {
    init(value T) { }
}

func Test() {
    let p = PrimaryBox[int32]("bad")
    let e = ExplicitBox[int32]("bad")
}
`
        let (compilation, _) = Compile(source)
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(2, diagnostics.Length)

        let primary = diagnostics[0]
        Assert.Equal("PrimaryBox", primary.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("PrimaryBox[int32].init(int32)", primary.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.PrimaryBox`1.#ctor(`0)", primary.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal("PrimaryBox[int32].init(int32)", primary.Properties[DiagnosticPropertyKeys.CandidateOverloads])
        Assert.Equal("Value", primary.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", primary.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", primary.Properties[DiagnosticPropertyKeys.ActualType])

        let explicitCtor = diagnostics[1]
        Assert.Equal("ExplicitBox", explicitCtor.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("ExplicitBox[int32].init(int32)", explicitCtor.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.ExplicitBox`1.#ctor(`0)", explicitCtor.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal(
            "ExplicitBox[int32].init(int32)",
            explicitCtor.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("value", explicitCtor.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", explicitCtor.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", explicitCtor.Properties[DiagnosticPropertyKeys.ActualType])
    }

    @Fact
    func Gs0154_ClrGenericWithSourceTypeArgument_FormatsSymbolicOwnerAndParameters() {
        using let fixture = CSharpFixture(`namespace Storage {
    public class Holder<T> {
        public T Value;
        public Holder(ref T value) { Value = value; }
        public void Update(ref T value) { Value = value; }
    }
}
`)
        let source = `package Demo

import Storage
import System.Collections.Generic

class A { }
class B { }

func Test(holder Holder[List[A]]) {
    var bs = List[B]()
    let h = Holder[List[A]](&bs)
    holder.Update(&bs)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "test.gs"))
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(2, diagnostics.Length)

        let ctorDiag = diagnostics[0]
        Assert.Equal("Holder", ctorDiag.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "Storage.Holder[System.Collections.Generic.List[A]].init(ref System.Collections.Generic.List[A])",
            ctorDiag.Properties[DiagnosticPropertyKeys.CalleeDisplay]
        )
        Assert.Equal(
            "Storage.Holder[System.Collections.Generic.List[A]].init(ref System.Collections.Generic.List[A])",
            ctorDiag.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("M:Storage.Holder`1.#ctor(`0@)", ctorDiag.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal("value", ctorDiag.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("System.Collections.Generic.List[A]", ctorDiag.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("System.Collections.Generic.List[B]", ctorDiag.Properties[DiagnosticPropertyKeys.ActualType])

        let methodDiag = diagnostics[1]
        Assert.Equal("Update", methodDiag.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "Storage.Holder[System.Collections.Generic.List[A]].Update(ref System.Collections.Generic.List[A])",
            methodDiag.Properties[DiagnosticPropertyKeys.CalleeDisplay]
        )
        Assert.Equal(
            "Storage.Holder[System.Collections.Generic.List[A]].Update(ref System.Collections.Generic.List[A])",
            methodDiag.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("M:Storage.Holder`1.Update(`0@)", methodDiag.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        AssertReceiverPayload(
            methodDiag,
            tree.Text,
            "holder",
            "Storage.Holder[System.Collections.Generic.List[A]]",
            "T:Storage.Holder`1"
        )
    }

    @Fact
    func Gs0154_UserIndexerReadAndNestedRead_PopulatesIndexerCalleeAndReceiver() {
        let source = `package Demo

class Indexed {
    prop this[in key int32] int32 {
        get {
            return key
        }
    }
}

func Consume(v int32) { }

func Test(idx Indexed, n int32?) {
    let x = idx[in n]
    Consume(idx[in n])
}
`
        let (compilation, tree) = Compile(source)
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(2, diagnostics.Length)
        for diagnostic in diagnostics {
            Assert.Equal("this[]", diagnostic.Properties[DiagnosticPropertyKeys.CalleeName])
            Assert.Equal("Indexed.this[in int32]", diagnostic.Properties[DiagnosticPropertyKeys.CalleeDisplay])
            Assert.Equal(
                "P:Demo.Indexed.Item(System.Int32@)",
                diagnostic.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
            )
            Assert.Equal("key", diagnostic.Properties[DiagnosticPropertyKeys.ParameterName])
            Assert.Equal("int32", diagnostic.Properties[DiagnosticPropertyKeys.ExpectedType])
            Assert.Equal("int32?", diagnostic.Properties[DiagnosticPropertyKeys.ActualType])
            AssertReceiverPayload(diagnostic, tree.Text, "idx", "Indexed", "T:Demo.Indexed")
        }
    }

    @Fact
    func Gs0154_ClrCallsAndGenericClrMethods_PopulateReceiverCandidatesAndOpenMethodId() {
        using let fixture = CSharpFixture(`#nullable disable
namespace Nested4480 {
    public static class Ob {
        public static System.Collections.Generic.List<string> Strings() => new System.Collections.Generic.List<string>();
    }
}
#nullable enable
namespace Nested4480 {
    public static class Calls {
        public static int Required(System.Collections.Generic.List<string> items) => items.Count;
        public static int Required(System.Collections.Generic.List<string> items, int extra) => items.Count + extra;
        public static int RequiredGeneric<T>(System.Collections.Generic.IEnumerable<string> values, T tag) => 0;
    }
}
`)
        let source = `package Demo

import Nested4480

func Test() {
    let a = Calls.Required(Ob.Strings())
    let b = Calls.RequiredGeneric[int32](Ob.Strings(), 0)
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "test.gs"))
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let compilation = Compilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(2, diagnostics.Length)

        let overloaded = diagnostics[0]
        Assert.Equal("Required", overloaded.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "Nested4480.Calls.Required(System.Collections.Generic.List[string])",
            overloaded.Properties[DiagnosticPropertyKeys.CalleeDisplay]
        )
        Assert.Equal(
            "M:Nested4480.Calls.Required(System.Collections.Generic.List{System.String})",
            overloaded.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        Assert.Equal(
            "Nested4480.Calls.Required(System.Collections.Generic.List[string])\nNested4480.Calls.Required(System.Collections.Generic.List[string], int32)",
            overloaded.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        AssertReceiverPayload(overloaded, tree.Text, "Calls", "Nested4480.Calls", "T:Nested4480.Calls")

        let genericClr = diagnostics[1]
        Assert.Equal("RequiredGeneric", genericClr.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "Nested4480.Calls.RequiredGeneric[int32](System.Collections.Generic.IEnumerable[string], int32)",
            genericClr.Properties[DiagnosticPropertyKeys.CalleeDisplay]
        )
        Assert.Equal(
            "M:Nested4480.Calls.RequiredGeneric``1(System.Collections.Generic.IEnumerable{System.String},``0)",
            genericClr.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        AssertReceiverPayload(genericClr, tree.Text, "Calls", "Nested4480.Calls", "T:Nested4480.Calls")
    }

    @Fact
    func Gs0154_InheritedAndSingleIndexWriteIndexers_PopulateDeclaredIdAndReceiver() {
        let source = `package Demo

open class BaseIndexed {
    prop this[in key int32] int32 {
        get {
            return key
        }
        set { }
    }
}

class DerivedIndexed : BaseIndexed { }

func Test(idx BaseIndexed, d DerivedIndexed, n int32?) {
    let r = d[in n]
    idx[in n] = 1
    d[in n] = 2
}
`
        let (compilation, tree) = Compile(source)
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(3, diagnostics.Length)

        let inheritedRead = diagnostics[0]
        Assert.Equal("this[]", inheritedRead.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "P:Demo.BaseIndexed.Item(System.Int32@)",
            inheritedRead.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        Assert.Equal("key", inheritedRead.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", inheritedRead.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("int32?", inheritedRead.Properties[DiagnosticPropertyKeys.ActualType])
        AssertReceiverPayload(inheritedRead, tree.Text, "d", "DerivedIndexed", "T:Demo.DerivedIndexed")

        let directWrite = diagnostics[1]
        Assert.Equal("this[]", directWrite.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("BaseIndexed.this[in int32]", directWrite.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal(
            "P:Demo.BaseIndexed.Item(System.Int32@)",
            directWrite.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        AssertReceiverPayload(directWrite, tree.Text, "idx", "BaseIndexed", "T:Demo.BaseIndexed")

        let inheritedWrite = diagnostics[2]
        Assert.Equal("this[]", inheritedWrite.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "P:Demo.BaseIndexed.Item(System.Int32@)",
            inheritedWrite.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        AssertReceiverPayload(inheritedWrite, tree.Text, "d", "DerivedIndexed", "T:Demo.DerivedIndexed")
    }

    @Fact
    func Gs0154_GenericInterfaceMethod_PopulatesConstructedDisplayCandidatesAndOpenId() {
        let source = `package Demo

interface IBox[T] {
    func Put(x T);
    func Put(x T, label string);
}

func Test(b IBox[int32]) {
    b.Put("bad")
}
`
        let (compilation, tree) = Compile(source)
        Assert.Empty(tree.Diagnostics)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Equal("Put", diagnostic.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("IBox[int32].Put(int32)", diagnostic.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.IBox`1.Put(`0)", diagnostic.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal(
            "IBox[int32].Put(int32)\nIBox[int32].Put(int32, string)",
            diagnostic.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("x", diagnostic.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", diagnostic.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", diagnostic.Properties[DiagnosticPropertyKeys.ActualType])
        AssertReceiverPayload(diagnostic, tree.Text, "b", "IBox[int32]", "T:Demo.IBox`1")
    }

    @Fact
    func Gs0154_GenericClassInstanceMethod_SubstitutesDisplayAndCandidatesWhileKeepingOpenId() {
        let source = `package Demo

class Box[T] {
    func Put(value T) { }
    func Put(value T, count int32) { }
}

func Test(b Box[int32]) {
    b.Put("bad")
}
`
        let (compilation, tree) = Compile(source)
        Assert.Empty(tree.Diagnostics)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0154"))
        Assert.Equal("Put", diagnostic.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Box[int32].Put(int32)", diagnostic.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.Box`1.Put(`0)", diagnostic.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal(
            "Box[int32].Put(int32)\nBox[int32].Put(int32, int32)",
            diagnostic.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        Assert.Equal("value", diagnostic.Properties[DiagnosticPropertyKeys.ParameterName])
        Assert.Equal("int32", diagnostic.Properties[DiagnosticPropertyKeys.ExpectedType])
        Assert.Equal("string", diagnostic.Properties[DiagnosticPropertyKeys.ActualType])
        AssertReceiverPayload(diagnostic, tree.Text, "b", "Box[int32]", "T:Demo.Box`1")
    }

    @Fact
    func Gs0154_DerivedInheritingGenericIndexer_KeepsDerivedReceiverAndDeclaredBaseId() {
        let source = `package Demo

open class Base[T] {
    prop this[in key T] int32 {
        get {
            return 0
        }
        set { }
    }

    prop this[in key T, extra int32] int32 {
        get {
            return extra
        }
        set { }
    }
}

class Derived : Base[int32] { }

func Test(d Derived, n int32?) {
    let r = d[in n]
    d[in n] = 1
    d[in n, 0] = 2
}
`
        let (compilation, tree) = Compile(source)
        Assert.Empty(tree.Diagnostics)
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(3, diagnostics.Length)

        let readDiag = diagnostics[0]
        Assert.Equal("this[]", readDiag.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Base[int32].this[in int32]", readDiag.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("P:Demo.Base`1.Item(`0@)", readDiag.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        AssertReceiverPayload(readDiag, tree.Text, "d", "Derived", "T:Demo.Derived")

        let singleWriteDiag = diagnostics[1]
        Assert.Equal("this[]", singleWriteDiag.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Base[int32].this[in int32]", singleWriteDiag.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("P:Demo.Base`1.Item(`0@)", singleWriteDiag.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        AssertReceiverPayload(singleWriteDiag, tree.Text, "d", "Derived", "T:Demo.Derived")

        let multiWriteDiag = diagnostics[2]
        Assert.Equal("this[]", multiWriteDiag.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal(
            "Base[int32].this[in int32, int32]",
            multiWriteDiag.Properties[DiagnosticPropertyKeys.CalleeDisplay]
        )
        Assert.Equal(
            "P:Demo.Base`1.Item(`0@,System.Int32)",
            multiWriteDiag.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        AssertReceiverPayload(multiWriteDiag, tree.Text, "d", "Derived", "T:Demo.Derived")
    }

    @Fact
    func Gs0154_OverloadedSharedStaticNullSafety_PopulatesReceiverAndOpenGenericId() {
        let source = `package Demo

class Box[T] {
    shared {
        func Put(value T) { }
        func Put(value T, count int32) { }
    }
}

class Widget {
    shared {
        func Put(value string) { }
        func Put(value string, count int32) { }
    }
}

func Test(maybeText string?) {
    Box[string].Put(maybeText)
    Widget.Put(maybeText)
}
`
        let (compilation, tree) = Compile(source)
        Assert.Empty(tree.Diagnostics)
        let diagnostics = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0154")
            .OrderBy((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(2, diagnostics.Length)

        let genericStatic = diagnostics[0]
        Assert.Equal("Put", genericStatic.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Box[string].Put(string)", genericStatic.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal("M:Demo.Box`1.Put(`0)", genericStatic.Properties[DiagnosticPropertyKeys.CalleeSymbolId])
        Assert.Equal(
            "Box[string].Put(string)\nBox[string].Put(string, int32)",
            genericStatic.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        AssertReceiverPayload(genericStatic, tree.Text, "Box[string]", "Box[string]", "T:Demo.Box`1")

        let nonGenericStatic = diagnostics[1]
        Assert.Equal("Put", nonGenericStatic.Properties[DiagnosticPropertyKeys.CalleeName])
        Assert.Equal("Widget.Put(string)", nonGenericStatic.Properties[DiagnosticPropertyKeys.CalleeDisplay])
        Assert.Equal(
            "M:Demo.Widget.Put(System.String)",
            nonGenericStatic.Properties[DiagnosticPropertyKeys.CalleeSymbolId]
        )
        Assert.Equal(
            "Widget.Put(string)\nWidget.Put(string, int32)",
            nonGenericStatic.Properties[DiagnosticPropertyKeys.CandidateOverloads]
        )
        AssertReceiverPayload(nonGenericStatic, tree.Text, "Widget", "Widget", "T:Demo.Widget")
    }

    @Fact
    func Gs0130AndGs0125_ContextuallyReboundLambda_DeduplicateAndKeepStableScopePayload() {
        let source = `package Demo

func Visit(action (string) -> void) { }

class Runner {
    func Run() {
        Visit((s string) -> {
            undefinedHelper()
            let v = missingLocal
        })
    }
}
`
        let (compilation, tree) = Compile(source)
        Assert.Empty(tree.Diagnostics)
        let callDiag = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0130"))
        Assert.Equal("undefinedHelper", callDiag.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(callDiag, tree.Text, "undefinedHelper")
        Assert.Equal("Function", callDiag.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Runner", callDiag.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("T:Demo.Runner", callDiag.Properties[DiagnosticPropertyKeys.EnclosingScopeId])

        let varDiag = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0125"))
        Assert.Equal("missingLocal", varDiag.Properties[DiagnosticPropertyKeys.MissingName])
        let _ = AssertLookupPosition(varDiag, tree.Text, "missingLocal")
        Assert.Equal("Function", varDiag.Properties[DiagnosticPropertyKeys.ScopeKind])
        Assert.Equal("Runner", varDiag.Properties[DiagnosticPropertyKeys.EnclosingScope])
        Assert.Equal("T:Demo.Runner", varDiag.Properties[DiagnosticPropertyKeys.EnclosingScopeId])
    }

    @Fact
    func OtherDiagnostics_KeepNonNullEmptyPropertiesByDefault() {
        let source = `package Demo

func Run() {
    let x int32 = "notAnInt"
}
`
        let (compilation, _) = Compile(source)
        let diagnostic = Assert.Single(compilation.GetDiagnostics().Where((d Diagnostic) -> d.Id == "GS0155"))
        Assert.NotNull(diagnostic.Properties)
        Assert.Empty(diagnostic.Properties)
    }

    private func Compile(source string)(Compilation Compilation, Tree SyntaxTree) {
        let tree = SyntaxTree.Parse(SourceText.From(source, "test.gs"))
        let compilation = Compilation(tree){IsLibrary = true}
        return (compilation, tree)
    }

    private func AssertMemberPayload(
        diagnostic Diagnostic,
        text SourceText,
        expectedMissingName string,
        expectedReceiverText string,
        expectedReceiverType string,
        expectedReceiverTypeId string
    ) {
        Assert.Equal(expectedMissingName, diagnostic.Properties[DiagnosticPropertyKeys.MissingName])
        AssertReceiverPayload(diagnostic, text, expectedReceiverText, expectedReceiverType, expectedReceiverTypeId)
    }

    private func AssertReceiverPayload(
        diagnostic Diagnostic,
        text SourceText,
        expectedReceiverText string,
        expectedReceiverType string,
        expectedReceiverTypeId string
    ) {
        Assert.True(diagnostic.Properties.TryGetValue(DiagnosticPropertyKeys.ReceiverSpanStart, out var startText))
        Assert.True(diagnostic.Properties.TryGetValue(DiagnosticPropertyKeys.ReceiverSpanLength, out var lengthText))
        let start = int32.Parse(startText!!, CultureInfo.InvariantCulture)
        let length = int32.Parse(lengthText!!, CultureInfo.InvariantCulture)
        Assert.Equal(expectedReceiverText, text.ToString(TextSpan(start, length)))
        Assert.Equal(expectedReceiverType, diagnostic.Properties[DiagnosticPropertyKeys.ReceiverType])
        Assert.Equal(expectedReceiverTypeId, diagnostic.Properties[DiagnosticPropertyKeys.ReceiverTypeId])
    }

    private func AssertLookupPosition(diagnostic Diagnostic, text SourceText, expectedName string) int32 {
        Assert.True(diagnostic.Properties.TryGetValue(DiagnosticPropertyKeys.LookupPosition, out var positionText))
        let position = int32.Parse(positionText!!, CultureInfo.InvariantCulture)
        Assert.Equal(diagnostic.Location.Span.Start, position)
        Assert.Equal(expectedName, text.ToString(TextSpan(position, expectedName.Length)))
        return position
    }
}
