// <copyright file="Adr0192PartialMethodsBinderTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.Loader
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import Xunit
import GSharp.Core.CodeAnalysis
import System.Text

/// ADR-0192 / issue #4301: binder- and emit-layer tests for partial methods.
/// These exercise `PartialMethodMerger`, the member-level pre-pass that
/// runs right after ADR-0144's `PartialTypeMerger` and collapses each
/// partial method's declaring and implementing parts into one declaration.
///
/// The load-bearing assertions are the metadata ones: a partial method must
/// emit as exactly ONE MethodDef, and an attribute written on the
/// <em>declaring</em> part must land on it. That pair is what makes the feature
/// usable by ADR-0145's generator host for the `[GeneratedRegex]` shape
/// (issue #4301), where the user writes the attributed signature and the
/// generator writes the body.
open class Adr0192PartialMethodsBinderTests {
    // ─────────────────────────────────────────────────────────────────────────
    // 1. Successful merges — compile, run, and check the emitted metadata
    // ─────────────────────────────────────────────────────────────────────────
    @Fact
    func PartialMethodSplitAcrossTwoFiles_MergesAndRuns() {
        // The canonical scenario: a hand-written file declares the signature,
        // a second file (which a generator would have produced under obj/)
        // supplies the body.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App
import System

partial class Greeter {
    partial func Greet(name string) string;
}
`, "Greeter.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Greeter {
    partial func Greet(name string) string {
        return "hello, " + name
    }
}

let g = Greeter()
System.Console.WriteLine(g.Greet("world"))
`, "Greeter.g.gs"))
        let output = CompileLoadInvokeCaptureStdout([]SyntaxTree{declaringFile, implementingFile}, "Adr0192-TwoFiles")
        Assert.Contains("hello, world", output)
    }

    @Fact
    func MatchingAsyncPartialMethod_MergesWithoutFalselyReportingGS0611() {
        // Round-7 regression: the semantic signature-binding check
        // (ValidateMergedPartialMethodSignatureBinding) originally compared
        // a raw `bindTypeClause` result for the declaring part's return type
        // against the implementing side's ALREADY async-wrapped
        // `Task[int32]` — a spurious mismatch on every matching-async
        // partial method, not just a mismatched one. Both parts here
        // consistently declare `async func … int32`, which must merge and
        // run clean.
        let diagnostics = Compile(`package App
import System.Threading.Tasks

partial class A {
    partial async func F() int32;
}

partial class A {
    partial async func F() int32 { return 1 }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
    }

    // ─────────────────────────────────────────────────────────────────────────
    // 1b. Cross-file import scope — declaring/implementing parts bind against
    // their OWN file's imports, not each other's (ADR-0192 §C/§G)
    // ─────────────────────────────────────────────────────────────────────────
    @Fact
    func DeclaringPartAnnotation_BindsAgainstTheDeclaringFilesOwnImports() {
        // Positive case: the declaring file imports System.Diagnostics and
        // uses it in the ANNOTATION on the declaring part; the implementing
        // file imports System.Text and uses it, unqualified, in the BODY. The
        // two files' import sets are genuinely disjoint (neither imports the
        // other's namespace), so this only compiles if the merger truly kept
        // each half bound to its own tree rather than merging into one shared
        // scope.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Diagnostics

partial class Widget {
    @Conditional("DEBUG")
    partial func Describe();
}
`, "Widget.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Text

partial class Widget {
    partial func Describe() {
        let sb = StringBuilder()
        sb.Append("built")
        System.Console.WriteLine(sb.ToString())
    }
}

let t = typeof(Widget)
let m = t.GetMethod("Describe")
System.Console.WriteLine(m!!.GetCustomAttributes(typeof(System.Diagnostics.ConditionalAttribute), false).Length)

let w = Widget()
w.Describe()
`, "Widget.g.gs"))
        let output = CompileLoadInvokeCaptureStdout(
            []SyntaxTree{declaringFile, implementingFile},
            "Adr0192-CrossFileImports"
        )
        Assert.Equal("1" + Environment.NewLine, output)
    }

    @Fact
    func DeclaringPartAnnotation_DoesNotLeakTheImplementingFilesImports() {
        // Negative ("no leak") twin: the SAME annotation shape as above, but
        // System.Diagnostics is now imported ONLY by the implementing file —
        // the declaring file that actually carries `@Conditional(...)` has no
        // matching import. If the merger's tree-retention were broken and the
        // declaring part's annotation bound against the (wrong) implementing
        // file's imports instead of its own, this would incorrectly compile.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Widget {
    @Conditional("DEBUG")
    partial func Describe() string;
}
`, "Widget.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Diagnostics

partial class Widget {
    partial func Describe() string {
        return "built"
    }
}
`, "Widget.g.gs"))
        using let peStream = MemoryStream()
        let diagnostics = Compilation(declaringFile, implementingFile){IsLibrary = true}.Emit(peStream).Diagnostics
        Assert.Contains(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func DocCommentOnTheDeclaringPart_IsAttachedToTheMergedMethod() {
        // Copilot review round 7: the merged node PartialMethodMerger builds
        // is a NEW SyntaxNode, never present in either original part's tree
        // when DocumentationAttacher indexed doc comments by reference.
        // AttachDocumentation looking it up directly always missed, so a
        // cross-file partial method silently lost its `///` comment (and
        // the XML doc file omitted it entirely).
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Greeter {
    /// Greets someone by name.
    /// @param name the person to greet
    /// @returns the greeting
    partial func Greet(name string) string;
}
`, "Greeter.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Greeter {
    partial func Greet(name string) string {
        return "hello, " + name
    }
}
`, "Greeter.g.gs"))
        let xml = EmitDocXml([]SyntaxTree{declaringFile, implementingFile}, "Adr0192-DocComment")
        Assert.Contains("Greets someone by name.", xml)
        Assert.Contains("<param name=\"name\">", xml)
        Assert.Contains("<returns>", xml)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func DocComment_BothPartsInOneTypeBlock_IsAttachedToTheMergedMethod(onDeclaringPart bool) {
        // Both parts in ONE type block. The tree's `///` table is built lazily
        // by walking the tree, so it must still see the original declaring
        // node however the merge is done (an in-place merge once removed it
        // before the table was built). Deliberately no `package` line:
        // attaching a package's own doc comment happens to build the table
        // early, which masked that bug.
        let declaringDoc = if onDeclaringPart {
            "    /// Greets someone by name.\n"
        } else {
            string.Empty
        }
        let implementingDoc = if onDeclaringPart {
            string.Empty
        } else {
            "    /// Greets someone by name.\n"
        }
        let source = "partial class Greeter {\n" + declaringDoc + `    partial func Greet(name string) string;

` + implementingDoc + `    partial func Greet(name string) string {
        return name
    }
}
`
        let xml = EmitDocXml(
            []SyntaxTree{SyntaxTree.Parse(SourceText.From(source, "Greeter.gs"))},
            "Adr0192-DocSingleBlock"
        )
        Assert.Contains("Greets someone by name.", xml)
    }

    @Fact
    func TypeDocComment_OnALoneTypeWithAPartialMethod_IsKept() {
        // A type that declares a partial method now binds through a copy of
        // its declaration (the merger no longer mutates the parsed tree), and
        // `///` comments are indexed by node reference — so the TYPE's own
        // comment must still be found through the copy.
        let source = `package App

/// A friendly greeter.
partial class Greeter {
` + "    partial func Greet(name string) string;\n" + `    partial func Greet(name string) string {
        return name
    }
}
`
        let xml = EmitDocXml([]SyntaxTree{SyntaxTree.Parse(SourceText.From(source, "Greeter.gs"))}, "Adr0192-TypeDoc")
        Assert.Contains("A friendly greeter.", xml)
    }

    @Fact
    func DocCommentOnTheImplementingPartOnly_IsStillAttachedToTheMergedMethod() {
        // Copilot review round 8: round 7's fix only ever recovered a
        // declaring-part doc comment — its fallback to the ordinary lookup
        // on the merged node itself could never have found an
        // implementing-only comment either, since the merged node is
        // (like the declaring part) never indexed by DocumentationAttacher.
        // Needs its own explicit ImplementingPart-based recovery path.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Greeter {
    partial func Greet(name string) string;
}
`, "Greeter.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Greeter {
    /// Greets someone by name.
    /// @param name the person to greet
    /// @returns the greeting
    partial func Greet(name string) string {
        return "hello, " + name
    }
}
`, "Greeter.g.gs"))
        let xml = EmitDocXml([]SyntaxTree{declaringFile, implementingFile}, "Adr0192-DocCommentImplementingOnly")
        Assert.Contains("Greets someone by name.", xml)
        Assert.Contains("<param name=\"name\">", xml)
        Assert.Contains("<returns>", xml)
    }

    @Fact
    func SameSpellingResolvesToTwoDifferentTypesAcrossFiles_ReportsGS0611() {
        // Copilot review round 7: the declaring part's signature was only
        // ever compared as normalized TEXT, never actually bound. `Timer`
        // spells the same in both files but the declaring file imports
        // `System.Timers` (`System.Timers.Timer`) while the implementing
        // file imports `System.Threading` (`System.Threading.Timer`) — two
        // genuinely unrelated CLR types. The merge used to adopt the
        // implementing file's resolution silently; it must now disagree.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Timers

partial class Widget {
    partial func Make(t Timer) int32;
}
`, "Widget.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Threading

partial class Widget {
    partial func Make(t Timer) int32 { return 1 }
}
`, "Widget.g.gs"))
        let diagnostics = EmitDiagnostics([]SyntaxTree{declaringFile, implementingFile})
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    // Copilot review round 12: the declaring part's constraints, parameter
    // annotations, and default values were compared only as text and never
    // bound, so a name that doesn't resolve in the DECLARING file went
    // unreported whenever the implementing file imported it. Each case below
    // imports the namespace only in the implementing file. (Not `System`: G#
    // makes it visible without an import, which would make the test vacuous.)
    @Theory
    @InlineData("partial func F[T IStructuralEquatable](x T) int32", "System.Collections", "IStructuralEquatable")
    @InlineData("partial func F(@AllowNull x string) int32", "System.Diagnostics.CodeAnalysis", "AllowNull")
    @InlineData("partial func F(x int32 = Timeout.Infinite) int32", "System.Threading", "Timeout")
    func NameUnresolvedOnlyInTheDeclaringFile_IsReported(
        signature string,
        importedOnlyByImplementation string,
        name string
    ) {
        let declaringFile = SyntaxTree.Parse(SourceText.From((`package App

partial class A {
    ` + "$signature" + `;
}
`), "A.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From((`package App
import ` + "$importedOnlyByImplementation" + `

partial class A {
    ` + "$signature" + ` { return 1 }
}
`), "A.g.gs"))
        let diagnostics = EmitDiagnostics([]SyntaxTree{declaringFile, implementingFile})
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.IsError && d.Message.Contains(name, StringComparison.Ordinal) &&
                d.Location.Text!!.FileName == "A.gs"
        )
        let bothImport = EmitDiagnostics([]SyntaxTree{SyntaxTree.Parse(SourceText.From((`package App
import ` + "$importedOnlyByImplementation" + `

partial class A {
    ` + "$signature" + `;
}
`), "A.gs")), implementingFile})
        Assert.DoesNotContain(bothImport, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func ParameterAnnotationArgumentResolvingDifferently_ReportsGS0611() {
        // Copilot review round 13: annotations were compared by attribute type
        // only. `typeof(Timer)` is the same text in both files but names
        // System.Timers.Timer in one and System.Threading.Timer in the other.
        let Part = func (timerNamespace string, body string, file string) SyntaxTree {
            return SyntaxTree.Parse(SourceText.From((`package App
import System.ComponentModel
import ` + "$timerNamespace" + `

partial class A {
    partial func F(@TypeConverter(typeof(Timer)) x int32) int32` + "$body" + `
}
`), file))
        }
        let differs = EmitDiagnostics(
            []SyntaxTree{Part("System.Timers", ";", "A.gs"), Part("System.Threading", " { return 1 }", "A.g.gs")}
        )
        Assert.Contains(
            differs,
            (d Diagnostic) -> d.Id == "GS0611" && d.Message.Contains("annotations", StringComparison.Ordinal)
        )
        let same = EmitDiagnostics(
            []SyntaxTree{Part("System.Threading", ";", "A.gs"), Part("System.Threading", " { return 1 }", "A.g.gs")}
        )
        Assert.DoesNotContain(same, (d Diagnostic) -> d.IsError)
    }

    @Theory
    @InlineData(`interface IFoo {
    func Bar() int32;
}

partial class C : IFoo {
    partial func (IFoo) Bar() int32;
    partial func (IFoo) Bar() int32 { return 1 }
}
`)
    @InlineData(`partial class C {
    partial func (c C) M() int32;
    partial func (c C) M() int32 { return 1 }
}
`)
    func ExplicitInterfaceOrReceiverClausePartialMethod_ReportsGS0607(members string) {
        // Copilot review round 13: ADR-0192 §F lists these shapes as
        // unsupported, but a matching pair used to merge and bind. Each part
        // is now rejected, and nothing else cascades.
        let diagnostics = Compile(`package App

` + members)
        Assert.Equal(2, diagnostics.Count((d Diagnostic) -> d.Id == "GS0607"))
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError && d.Id != "GS0607")
    }

    @Fact
    func ConversionOperatorPairedWithAnOrdinaryEscapedMethod_ReportsGS0611() {
        // Copilot review round 12: `operator implicit` and an escaped
        // `$op_Implicit` share a grouping key, and the merge took whichever
        // form the implementing part used.
        let diagnostics = Compile(`package App

partial class A {
    partial func operator implicit (x A) int32;
}

partial class A {
    partial func $op_Implicit(x A) int32 { return 1 }
}
`)
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Id == "GS0611" && d.Message.Contains(
                "conversion-operator form",
                StringComparison.Ordinal
            )
        )
        let matching = Compile(`package App

partial class A {
    partial func operator implicit (x A) int32;
}

partial class A {
    partial func operator implicit (x A) int32 { return 1 }
}
`)
        Assert.DoesNotContain(matching, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func DeclaringSideTypeIsTotallyUnresolved_ReportsOnlyTheUndefinedTypeDiagnostic() {
        // Complement: when the declaring side's type doesn't resolve to
        // ANYTHING (no import at all), bindTypeClause's own "type not found"
        // diagnostic already names the exact problem — this check's
        // TypeSymbol.Error guard must not pile a second, less precise GS0611
        // on top of it.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Widget {
    partial func Make() StringBuilder;
}
`, "Widget.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Text

partial class Widget {
    partial func Make() StringBuilder {
        return StringBuilder()
    }
}
`, "Widget.g.gs"))
        let diagnostics = EmitDiagnostics([]SyntaxTree{declaringFile, implementingFile})
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
        Assert.Contains(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func ImplementingPartBody_DoesNotLeakTheDeclaringFilesImports() {
        // Negative ("no leak") twin for the BODY side: System.Text is now
        // imported ONLY by the declaring file — the implementing file whose
        // BODY actually reads `StringBuilder` unqualified has no matching
        // import. If the merged node's body bound against the (wrong)
        // declaring file's imports instead of its own implementing file's,
        // this would incorrectly compile.
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App
import System.Text

partial class Widget {
    partial func Describe() string;
}
`, "Widget.gs"))
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App

partial class Widget {
    partial func Describe() string {
        let sb = StringBuilder()
        sb.Append("built")
        return sb.ToString()
    }
}
`, "Widget.g.gs"))
        using let peStream = MemoryStream()
        let diagnostics = Compilation(declaringFile, implementingFile){IsLibrary = true}.Emit(peStream).Diagnostics
        Assert.Contains(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func StaticPartialMethodInSharedBlock_MergesAndRuns() {
        // The motivating C# shape is STATIC —
        // `[GeneratedRegex] private static partial Regex Foo();` — so the
        // `shared { }` path is the one that actually has to work, not just the
        // instance path.
        let source = `package App
import System

partial class Config {
    shared {
        partial func Version() int32;
    }
}

partial class Config {
    shared {
        partial func Version() int32 {
            return 7
        }
    }
}

Console.WriteLine(Config.Version())
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-StaticShared")
        Assert.Contains("7", output)
    }

    @Fact
    func PartialMethod_EmitsExactlyOneMethodDef() {
        // The whole point of the merge. Two parts in, one method out.
        let source = `package App

partial class Greeter {
    partial func Greet(name string) string;
}

partial class Greeter {
    partial func Greet(name string) string {
        return name
    }
}
`
        let methodNames = EmittedMethodNames(source, "Greeter")
        Assert.Equal(1, methodNames.Count((n string) -> n == "Greet"))
    }

    @Fact
    func AttributeOnTheDeclaringPart_LandsOnTheMergedMethod() {
        // The load-bearing property for issue #4301: the generator-written
        // implementing part must not have to restate the attribute the user
        // wrote on the declaring part, and the attribute must still reach the
        // one emitted method. Asserted through real reflection on the loaded
        // assembly, not by inspecting the syntax tree.
        let source = `package App
import System

partial class Marked {
    @Obsolete("use Next")
    partial func Legacy() int32;
}

partial class Marked {
    partial func Legacy() int32 {
        return 1
    }
}

let t = typeof(Marked)
let m = t.GetMethod("Legacy")
Console.WriteLine(m!!.GetCustomAttributes(typeof(ObsoleteAttribute), false).Length)
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-DeclaringAttribute")
        Assert.Contains("1", output)
    }

    @Fact
    func AttributesOnBothParts_AreUnioned() {
        // C#'s rule for partial methods is "the combined attributes of the
        // defining and implementing declarations", and ADR-0144 §C already
        // unions annotations across type parts. ADR-0192 matches both.
        let source = `package App
import System

partial class Marked {
    @Obsolete("use Next")
    partial func Legacy();
}

partial class Marked {
    @System.Diagnostics.Conditional("DEBUG")
    partial func Legacy() {
        Console.WriteLine("must not run")
    }
}

let t = typeof(Marked)
let m = t.GetMethod("Legacy")
Console.WriteLine(m!!.GetCustomAttributes(typeof(ObsoleteAttribute), false).Length)
Console.WriteLine(m!!.GetCustomAttributes(typeof(System.Diagnostics.ConditionalAttribute), false).Length)
Marked().Legacy()
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-UnionedAttributes")
        let lines = NonEmptyLines(output)
        Assert.Equal([]string{"1", "1"}, lines)
    }

    @Fact
    func BothPartsInOneDeclaration_Merge() {
        // C# allows both parts in the same partial-type declaration, and so
        // must G# — the merge runs over every declaration, not only the ones
        // PartialTypeMerger actually combined.
        let source = `package App
import System

partial class A {
    partial func F() int32;

    partial func F() int32 {
        return 5
    }
}

Console.WriteLine(A().F())
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-OneDeclaration")
        Assert.Contains("5", output)
    }

    @Fact
    func PartialMethodsThatAreDistinctOverloads_AreNotPairedWithEachOther() {
        // The grouping key includes parameter TYPES. Keying on the name alone
        // would pair `F(int32)`'s declaring part with `F(string)`'s
        // implementing part and then report a signature conflict the user
        // never wrote.
        let source = `package App
import System

partial class A {
    partial func F(x int32) int32;
    partial func F(x string) string;
}

partial class A {
    partial func F(x int32) int32 { return x + 1 }
    partial func F(x string) string { return x + "!" }
}

let a = A()
Console.WriteLine(a.F(1))
Console.WriteLine(a.F("z"))
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-Overloads")
        let lines = NonEmptyLines(output)
        Assert.Equal([]string{"2", "z!"}, lines)
    }

    @Fact
    func PartialOverloadsDifferingOnlyByRefKind_AreNotPairedWithEachOther() {
        // Copilot review round, finding 1. The grouping key was built from the
        // parameter's TYPE CLAUSE text alone, so `F(x int32)` and
        // `F(ref x int32)` hashed identically and were merged into one
        // 2-declaring/2-implementing group that then reported a spurious
        // GS0610. Ref-kind is part of overload identity — `BoundScope.
        // FunctionSignaturesEqual` treats it so — and must be part of the key.
        // Asserted on diagnostics + emitted metadata rather than by calling
        // both overloads: G# overload resolution independently treats a call
        // like `a.F(1)` as ambiguous between `F(int32)` and `F(ref int32)`,
        // which is a pre-existing trait of overload resolution and not what
        // this test is about. What matters here is that the two declarations
        // stay SEPARATE partial methods — each correctly paired with its own
        // implementing part — and that two distinct methods reach metadata.
        let source = `package App

partial class A {
    partial func F(x int32) int32;
    partial func F(ref x int32) int32;
}

partial class A {
    partial func F(x int32) int32 { return x + 1 }
    partial func F(ref x int32) int32 { return x + 2 }
}
`
        let diagnostics = Compile(source)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0610")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        // Two parts in, two parts in — one merged method each, not one group.
        Assert.Equal(2, EmittedMethodNames(source, "A").Count((n string) -> n == "F"))
    }

    @Fact
    func PartialOverloadsDifferingOnlyByVariadicMarker_AreNotPairedWithEachOther() {
        // Same defect class as the ref-kind case: a variadic `...int32`
        // parameter binds to a different effective type than a scalar `int32`,
        // but its type-clause text is identical, so the ellipsis marker must
        // also be part of the grouping key.
        let source = `package App
import System

partial class A {
    partial func F(x int32) int32;
    partial func F(xs ...int32) int32;
}

partial class A {
    partial func F(x int32) int32 { return x + 1 }
    partial func F(xs ...int32) int32 { return xs.Length + 100 }
}

let a = A()
Console.WriteLine(a.F(1))
Console.WriteLine(a.F(7, 8, 9))
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-VariadicOverloads")
        Assert.Equal([]string{"2", "103"}, NonEmptyLines(output))
    }

    @Fact
    func PartialMethodInANestedPartialType_Merges() {
        let source = `package App
import System

partial class Outer {
    partial class Inner {
        partial func F() int32;
    }
}

partial class Outer {
    partial class Inner {
        partial func F() int32 { return 3 }
    }
}

Console.WriteLine(Outer.Inner().F())
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-Nested")
        Assert.Contains("3", output)
    }

    @Fact
    func AccessibilityStatedOnOnlyTheDeclaringPart_IsCarriedOntoTheMergedMethod() {
        // ADR-0192 follows ADR-0144 §C's rule for type parts: a part may omit
        // accessibility, and the effective accessibility is whatever the other
        // part states. `private` here must actually take effect — if the merged
        // node dropped the declaring part's modifier the method would default
        // to public and this would emit a PUBLIC method.
        let source = `package App

partial class A {
    private partial func Secret() int32;
}

partial class A {
    partial func Secret() int32 { return 1 }
}
`
        let visibility = EmittedMethodVisibility(source, "A", "Secret")
        Assert.Equal(MethodAttributes.Private, visibility)
    }

    @Fact
    func PartialMethodOnAPartialStruct_Merges() {
        let source = `package App
import System

partial struct S {
    partial func F() int32;
}

partial struct S {
    partial func F() int32 { return 9 }
}

var s = S{}
Console.WriteLine(s.F())
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-Struct")
        Assert.Contains("9", output)
    }

    @Fact
    func GenericPartialMethod_Merges() {
        let source = `package App
import System

partial class A {
    partial func Echo[T any](value T) T;
}

partial class A {
    partial func Echo[T any](value T) T { return value }
}

Console.WriteLine(A().Echo(11))
`
        let output = CompileLoadInvokeCaptureStdout(source, "Adr0192-Generic")
        Assert.Contains("11", output)
    }

    // ─────────────────────────────────────────────────────────────────────────
    // 2. The zero-implementation rule (GS0609) — G#'s deliberate divergence
    // ─────────────────────────────────────────────────────────────────────────
    @Fact
    func UnimplementedVoidPartialMethod_ReportsGS0609_RatherThanBeingElided() {
        // C# silently elides an unimplemented `void` partial method and every
        // call to it. G# does not: an unsatisfied body-less declaration is an
        // error here, consistent with how every other body-less G# declaration
        // is treated (ADR-0086 §1 / GS0325).
        let diagnostics = Compile(`package App

partial class A {
    partial func OnChanged();
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0609")
    }

    @Fact
    func UnimplementedNonVoidPartialMethod_ReportsGS0609() {
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32;
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0609")
    }

    @Theory
    @InlineData("partial func operator implicit(x A) int32;")
    @InlineData("partial func operator explicit(x A) int32;")
    @InlineData("partial func operator +(x A, y A) A;")
    @InlineData("shared { partial func operator +(x A, y A) A; }")
    @InlineData("partial func operator implicit(x A, y A) int32;")
    @InlineData("partial func operator implicit(x A) A;")
    func UnimplementedPartialOperator_ReportsGS0609_EvenWhenNoSymbolIsRegistered(member string) {
        let diagnostics = Compile("partial class A { " + member + " }")
        Assert.Single(diagnostics.Where((d Diagnostic) -> d.Id == "GS0609"))
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS9998")
    }

    @Fact
    func UnimplementedPartialMethod_DoesNotAlsoReportGS0325OrGS0388() {
        // Anti-cascade. A body-less `func` is otherwise either a P/Invoke stub
        // (GS0325 when it is not) or an abstract member (GS0388 when the class
        // is not `open`). Neither is the user's actual mistake here, and a
        // partial declaring part must not collect them on top of GS0609.
        let instanceDiagnostics = Compile(`package App

partial class A {
    partial func F() int32;
}
`)
        Assert.Contains(instanceDiagnostics, (d Diagnostic) -> d.Id == "GS0609")
        Assert.DoesNotContain(instanceDiagnostics, (d Diagnostic) -> d.Id == "GS0325")
        Assert.DoesNotContain(instanceDiagnostics, (d Diagnostic) -> d.Id == "GS0388")
        let staticDiagnostics = Compile(`package App

partial class A {
    shared {
        partial func F() int32;
    }
}
`)
        Assert.Contains(staticDiagnostics, (d Diagnostic) -> d.Id == "GS0609")
        Assert.DoesNotContain(staticDiagnostics, (d Diagnostic) -> d.Id == "GS0325")
    }

    @Fact
    func ImplementedPartialMethod_ReportsNoPartialDiagnostics() {
        // The complement of the tests above: proves the checks were made
        // precise rather than fired unconditionally on any `partial func`.
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32;
}

partial class A {
    partial func F() int32 { return 1 }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id.StartsWith("GS060", StringComparison.Ordinal))
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0325")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0388")
    }

    // ─────────────────────────────────────────────────────────────────────────
    // 3. Part-shape and placement diagnostics (GS0608, GS0610)
    // ─────────────────────────────────────────────────────────────────────────
    @Fact
    func PartialMethodInANonPartialType_ReportsGS0608() {
        let diagnostics = Compile(`package App

class A {
    partial func F() int32;
    partial func F() int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0608")
    }

    @Fact
    func EscapedIdentifierDeclaringPart_MatchesThePlainIdentifierImplementingPart() {
        // Copilot review round 6: MethodKey.For used to key on
        // Identifier.Text, which keeps the ADR-0170 `$` escape marker, while
        // every other name comparison in the binder uses ValueText (`$F` and
        // `F` are the same identifier). A declaring `$F` and an implementing
        // plain `F` therefore hashed to two DIFFERENT keys and were treated
        // as two unrelated, unmatched declarations — GS0609 ("no
        // implementation") for the declaring part, GS0610 ("wrong part
        // count") for the implementing part, AND a GS0264 duplicate-overload
        // cascade on top — instead of being merged as one method.
        let diagnostics = Compile(`package App

partial class A {
    partial func $F() int32;
    partial func F() int32 { return 1 }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func UnimplementedPartialMethodInANonPartialType_ReportsBothGS0608AndGS0609() {
        // Copilot review round 4: GS0608 was only checked inside the
        // well-formed-pair branch, so a lone declaring part in a non-partial
        // type reported GS0609 alone — even though the ADR's table says ANY
        // partial method in a non-partial type gets GS0608, regardless of how
        // many parts it has.
        let diagnostics = Compile(`package App

class A {
    partial func F() int32;
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0608")
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0609")
    }

    @Fact
    func PartCountMismatchInANonPartialType_ReportsBothGS0608AndGS0610() {
        let diagnostics = Compile(`package App

class A {
    partial func F() int32;
    partial func F() int32;
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0608")
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0610")
    }

    @Fact
    func TwoImplementingParts_ReportGS0610() {
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32 { return 1 }
}

partial class A {
    partial func F() int32 { return 2 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0610")
    }

    @Fact
    func TwoImplementingParts_DoNotAlsoReportADuplicateOverloadSignature() {
        // Anti-cascade: the merger keeps ONE surviving part so the existing
        // duplicate-overload check (GS0264) does not fire a second, less
        // informative error on top of GS0610. GS0610 itself is reported at
        // each offending part, so the user sees both locations.
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32 { return 1 }
}

partial class A {
    partial func F() int32 { return 2 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0610")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0264")
    }

    @Fact
    func TwoDeclaringParts_ReportGS0610() {
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32;
}

partial class A {
    partial func F() int32;
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0610")
    }

    @Fact
    func ImplementingPartWithNoDeclaringPart_ReportsGS0610() {
        // A lone `partial func` with a body is not a complete partial method:
        // G# requires the declaring/implementing pair (C# CS0759's analogue).
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0610")
    }

    // ─────────────────────────────────────────────────────────────────────────
    // 4. Signature-consistency diagnostics (GS0611)
    // ─────────────────────────────────────────────────────────────────────────
    @Fact
    func PartsWithDifferentReturnTypes_ReportGS0611() {
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32;
}

partial class A {
    partial func F() string { return "" }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func PartsWithDifferentStringLiteralDefaultValues_ReportGS0611() {
        // Copilot review round 5: NormalizeNodeText used to strip ALL
        // whitespace from the raw source slice before comparing, including
        // whitespace INSIDE a literal's own text — so `"a b"` and `"ab"`
        // compared equal and the mismatch was silently accepted (the
        // implementing part's default value would have won). The fix
        // compares each leaf token's own exact text instead of raw
        // whitespace-stripped source, so the difference inside the literal
        // is no longer erased.
        let diagnostics = Compile(`package App

partial class A {
    partial func F(s string = "a b") int32;
}

partial class A {
    partial func F(s string = "ab") int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func PartsWithSameStringLiteralDefaultValue_DoNotReportGS0611() {
        // Complement: whitespace BETWEEN tokens (here, around `=`) must still
        // be ignored — only whitespace INSIDE a literal's own text is
        // significant.
        let diagnostics = Compile(`package App

partial class A {
    partial func F(s string =    "a b") int32;
}

partial class A {
    partial func F(s string="a b") int32 { return 1 }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func EscapedGenericTypeParameter_PairsWithThePlainSpelling() {
        // Copilot review round 8: `MethodKey.For` stored/matched
        // type-parameter names by raw `Text` (keeping the ADR-0170 `$`
        // marker), and `SubstituteTypeParameters` scanned raw source text
        // with no awareness of `$` at all — so a declaring `Echo[$T](value
        // $T) $T;` and an implementing `Echo[T](value T) T { … }` split into
        // two unmatched groups (GS0609 + GS0610 + a GS0264 cascade) despite
        // `$T` and `T` being the same identifier everywhere else in the
        // binder. Even after fixing the grouping key, ValidateConsistency's
        // own type-parameter-list/return-type text comparison independently
        // needed the same `$`-unescaping fix, or the correctly-grouped pair
        // would still spuriously report GS0611.
        let diagnostics = Compile(`package App

partial class A {
    partial func Echo[$T](value $T) $T;
}

partial class A {
    partial func Echo[T](value T) T { return value }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func DifferentTypeParameterNames_ReportExactlyOneError() {
        // Copilot review round 9: after the syntax-level GS0611 for `[T]` vs
        // `[U]`, the semantic signature check re-bound the declaring side's
        // `T` with only `U` in scope and piled an unrelated "type doesn't
        // exist" error on top. Once the syntax check has failed, the
        // semantic check must stand down.
        let diagnostics = Compile(`package App

partial class A {
    partial func Echo[T](value T) T;
}

partial class A {
    partial func Echo[U](value U) U { return value }
}
`)
        Assert.Equal(1, diagnostics.Count((d Diagnostic) -> d.IsError))
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func OmittedDeclaringReturnType_AgainstAnInferredObjectBody_ReportsGS0611() {
        // Copilot review round 10: the semantic return-type comparison was
        // skipped whenever the declaring part omitted a type. Both parts'
        // type TEXT is empty here, so the syntax check agrees too — but the
        // implementing `-> object { … }` body infers a non-void return
        // (InferAnonymousClassLiteralReturnType). An omitted declaring type
        // is `void` and must be compared as such.
        let diagnostics = Compile(`package App

partial class A {
    partial func F();
}

partial class A {
    partial func F() -> object { let Secret = 42 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func OmittedReturnTypeOnBothParts_WithAnOrdinaryBody_MergesClean() {
        // Complement: omitted-on-both with a plain block body is genuinely
        // void on both sides and must not start reporting GS0611.
        let diagnostics = Compile(`package App

partial class A {
    partial func F();
}

partial class A {
    partial func F() { }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func TextuallyDifferentReturnTypes_ReportGS0611ExactlyOnce() {
        let diagnostics = Compile(`package App

partial class A {
    partial func F() int32;
}

partial class A {
    partial func F() string { return "" }
}
`)
        Assert.Equal(1, diagnostics.Count((d Diagnostic) -> d.Id == "GS0611"))
    }

    @Fact
    func EscapedGenericTypeParameter_WithATrulyDifferentName_StillReportsGS0611() {
        // Complement: `$T` vs `$U` (or `$T` vs `U`) are genuinely different
        // type-parameter names once unescaped, and must still disagree —
        // unescaping must not collapse every generic partial method into
        // one group regardless of its actual type-parameter names.
        let diagnostics = Compile(`package App

partial class A {
    partial func Echo[$T](value $T) $T;
}

partial class A {
    partial func Echo[U](value U) U { return value }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func PartsWithDifferentParameterNames_ReportGS0611() {
        // Stricter than C#, which only warns (CS8826): a G# caller may pass the
        // argument by name, so the two parts would disagree about the method's
        // public surface.
        let diagnostics = Compile(`package App

partial class A {
    partial func F(x int32) int32;
}

partial class A {
    partial func F(y int32) int32 { return y }
}
`)
        let diagnostic = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
        Assert.Contains("parameter 1 ('x int32' vs 'y int32')", diagnostic.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("\u0001", diagnostic.Message, StringComparison.Ordinal)
    }

    @Fact
    func PartsWithDifferentParameterNames_FormatsReadableParameterTextWithoutInternalKey_Issue4424() {
        let diagnostics = Compile(`package App

partial class A {
    partial func F(a int32) int32;
}

partial class A {
    partial func F(p0 int32) int32 { return p0 }
}
`)
        let diagnostic = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
        Assert.Contains("parameter 1 ('a int32' vs 'p0 int32')", diagnostic.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("68", diagnostic.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("\u0001", diagnostic.Message, StringComparison.Ordinal)
    }

    @Fact
    func PartsWithDifferentAsyncColor_ReportGS0611() {
        // G# diverges from C# here: `async` changes the return type callers
        // see (ADR-0023), so it is part of the signature both parts must state.
        let diagnostics = Compile(`package App
import System.Threading.Tasks

partial class A {
    partial func F() int32;
}

partial class A {
    partial async func F() int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func PartsWithConflictingStatedAccessibility_ReportGS0611() {
        let diagnostics = Compile(`package App

partial class A {
    public partial func F() int32;
}

partial class A {
    private partial func F() int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func PartsWhereOnlyOneStatesAccessibility_DoNotReportGS0611() {
        // The complement: "agree where stated" must not degenerate into
        // "must both state".
        let diagnostics = Compile(`package App

partial class A {
    private partial func F() int32;
}

partial class A {
    partial func F() int32 { return 1 }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func ParameterAnnotationOnOnlyOnePart_ReportsGS0611() {
        // ADR-0192 §D: a parameter's annotations are part of what both parts
        // must state, because the merged node takes the implementing part's
        // parameter nodes verbatim and a parameter annotation such as
        // `@AllowNull` is part of the contract callers see. This DIVERGES from
        // C#, which unions parameter attributes across the two parts — the
        // divergence is deliberate and documented, and this test pins it so a
        // future relaxation is a conscious change rather than an accident.
        let diagnostics = Compile(`package App
import System.Diagnostics.CodeAnalysis

partial class A {
    partial func F(@AllowNull x string) int32;
}

partial class A {
    partial func F(x string) int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func ParameterAnnotationOnBothParts_DoesNotReportGS0611() {
        // The complement: restating the annotation on both parts is accepted,
        // so the rule above is "must match", not "must be absent".
        let diagnostics = Compile(`package App
import System.Diagnostics.CodeAnalysis

partial class A {
    partial func F(@AllowNull x string) int32;
}

partial class A {
    partial func F(@AllowNull x string) int32 { return 1 }
}
`)
        // Asserted as "no errors at all", not merely "no GS0611": if `@AllowNull`
        // on a parameter did not bind (wrong import, unsupported target), a
        // GS0611-free result would be vacuously true and this test would prove
        // nothing about the rule it claims to pin.
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func PartsWithDifferentTypeParameterNames_ReportGS0611() {
        let diagnostics = Compile(`package App

partial class A {
    partial func Echo[T any](value T) T;
}

partial class A {
    partial func Echo[U any](value U) U { return value }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0611")
    }

    // ─────────────────────────────────────────────────────────────────────────
    // 5. Rebinding — a syntax tree outlives one compilation, so binding the
    //    same trees again (or with other files added/removed) must behave
    //    exactly like a first bind
    // ─────────────────────────────────────────────────────────────────────────
    @Fact
    func BindingTheSameSyntaxTreeTwice_ProducesTheSameResult() {
        // A well-formed pair across two blocks binds clean both times.
        let tree = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
}

partial class A {
    partial func F() int32 { return 1 }
}
`, "Test.gs"))
        let first = EmitDiagnostics(tree)
        let second = EmitDiagnostics(tree)
        Assert.DoesNotContain(first, (d Diagnostic) -> d.IsError)
        Assert.DoesNotContain(second, (d Diagnostic) -> d.IsError)
    }

    @Fact
    func BindingTheSameSyntaxTreeTwice_TwoDeclaringParts_ReportsTheSameGS0610BothTimes() {
        // Recovery from a part-count mismatch keeps one surviving part and
        // drops the other to avoid a GS0102 cascade. The second bind of the
        // same single-block tree must still report GS0610 at both parts, not
        // GS0609 for a lone survivor (Copilot review rounds 5 and 8).
        let tree = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
    partial func F() int32;
}
`, "Test.gs"))
        let first = EmitDiagnostics(tree)
        let second = EmitDiagnostics(tree)
        Assert.Contains(first, (d Diagnostic) -> d.Id == "GS0610")
        Assert.DoesNotContain(first, (d Diagnostic) -> d.Id == "GS0609")
        Assert.Contains(second, (d Diagnostic) -> d.Id == "GS0610")
        Assert.DoesNotContain(second, (d Diagnostic) -> d.Id == "GS0609")
        // Copilot review round 8: the first bind reports GS0610 once PER
        // PART (two, here), and a true fixed point means the SECOND bind
        // reports the same COUNT — not just the same diagnostic ID at a
        // single, collapsed location.
        Assert.Equal(first.Count((d Diagnostic) -> d.Id == "GS0610"), second.Count((d Diagnostic) -> d.Id == "GS0610"))
    }

    @Fact
    func BindingTheSameSyntaxTreeTwice_TwoImplementingParts_ReportsTheSameGS0610CountsBothTimes() {
        // The mirror shape: the survivor here is an IMPLEMENTING part (has a
        // body), so without the marker the second bind would see a lone
        // implementing part with no declaring sibling and re-report GS0610
        // with the WRONG counts (0 declaring, 1 implementing) instead of the
        // true original (0 declaring, 2 implementing).
        let tree = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32 { return 1 }
    partial func F() int32 { return 2 }
}
`, "Test.gs"))
        let first = EmitDiagnostics(tree)
        let second = EmitDiagnostics(tree)
        Assert.Contains(
            first,
            (d Diagnostic) -> d.Id == "GS0610" && d.Message.Contains("0 declaring part(s) and 2 implementing part(s)")
        )
        Assert.Contains(
            second,
            (d Diagnostic) -> d.Id == "GS0610" && d.Message.Contains("0 declaring part(s) and 2 implementing part(s)")
        )
        // Copilot review round 8: same fixed-point-by-count requirement as
        // the two-declaring-parts test above.
        Assert.Equal(first.Count((d Diagnostic) -> d.Id == "GS0610"), second.Count((d Diagnostic) -> d.Id == "GS0610"))
    }

    @Fact
    func ReusedTree_AThirdPartAddedByAnotherFile_IsCountedWithTheOriginalTwo() {
        // Copilot review round 11: the merger used to rewrite a lone type's
        // member list in place. After a first compilation merged the pair in
        // `a1`, a later compilation that reused that unchanged tree (the
        // language server does, for full rebuilds) saw only the merged node,
        // so a third part added by another file was grouped on its own.
        let a1 = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
    partial func F() int32 { return 1 }
}
`, "A1.gs"))
        Assert.DoesNotContain(EmitDiagnostics([]SyntaxTree{a1}), (d Diagnostic) -> d.IsError)
        let a2 = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
}
`, "A2.gs"))
        let diagnostics = EmitDiagnostics([]SyntaxTree{a1, a2})
        Assert.Equal(
            3,
            diagnostics.Count(
                (d Diagnostic) -> d.Id == "GS0610" && d.Message.Contains(
                    "2 declaring part(s) and 1 implementing part(s)"
                )
            )
        )
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0609")
    }

    @Fact
    func ReusedTree_ASiblingFileRemoved_ReportsTheCurrentShapeNotTheOldOne() {
        // Copilot review round 11: recovery used to leave a marker on the
        // surviving part's syntax node, recording the group's old shape and
        // locations. Compiling again with the sibling file removed replayed
        // GS0610 "2 declaring, 0 implementing" at the removed file's location,
        // although the current source is a single unimplemented declaration.
        let a1 = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
}
`, "A1.gs"))
        let a2 = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
}
`, "A2.gs"))
        Assert.Equal(2, EmitDiagnostics([]SyntaxTree{a1, a2}).Count((d Diagnostic) -> d.Id == "GS0610"))
        let alone = EmitDiagnostics([]SyntaxTree{a1})
        Assert.DoesNotContain(alone, (d Diagnostic) -> d.Id == "GS0610")
        Assert.Contains(alone, (d Diagnostic) -> d.Id == "GS0609")
    }

    @Fact
    func GenericOverloadsOverQualifiedTypeNames_AreNotConflated() {
        // Copilot review round 11: the grouping key substituted type-parameter
        // names by raw text, which also rewrote the member segment of a
        // qualified name — `F[T](x Types.T)` and `F[U](x Types.U)` both keyed
        // as `Types.!0`, so these two correct overloads collapsed into one
        // two-declaring/two-implementing group and reported GS0610.
        let diagnostics = Compile(`package App

class Types {
    class T { }
    class U { }
}

partial class A {
    partial func F[T](x Types.T) int32;
    partial func F[T](x Types.T) int32 { return 1 }
    partial func F[U](x Types.U) int32;
    partial func F[U](x Types.U) int32 { return 2 }
}
`)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func BindingTwice_MalformedPartsSplitAcrossTwoFiles_ReportsTheSameDiagnosticsBothTimes(bothImplementing bool) {
        // Copilot review round 10: with the malformed parts in two separate
        // `partial class` blocks, PartialTypeMerger rebuilds the type from
        // the untouched originals on every bind, so the siblings the first
        // bind "dropped" are back. The survivor's marker used to make it
        // replay on its own while the siblings were regrouped without it —
        // GS0609 appeared on the second bind (two declaring parts), or
        // GS0610 with the wrong counts (two implementing parts).
        let part = if bothImplementing {
            "partial func F() int32 { return 1 }"
        } else {
            "partial func F() int32;"
        }
        let first = SyntaxTree.Parse(SourceText.From((`package App

partial class A {
    ` + "$part" + `
}
`), "A1.gs"))
        let second = SyntaxTree.Parse(SourceText.From((`package App

partial class A {
    ` + "$part" + `
}
`), "A2.gs"))
        let Shape = func (ds IReadOnlyList[Diagnostic]) []string {
            return ds
                .Where((d Diagnostic) -> d.IsError)
                .Select((d Diagnostic) -> (d.Id + "|" + d.Message))
                .OrderBy((x string) -> x, StringComparer.Ordinal)
                .ToArray()
        }
        let firstBind = Shape(EmitDiagnostics([]SyntaxTree{first, second}))
        let secondBind = Shape(EmitDiagnostics([]SyntaxTree{first, second}))
        Assert.Equal(2, firstBind.Count((x string) -> x.StartsWith("GS0610|", StringComparison.Ordinal)))
        Assert.Equal(firstBind, secondBind)
    }

    @Fact
    func BindingTheSameSyntaxTreeTwice_WellFormedPairInANonPartialType_ReportsGS0608BothTimes() {
        // GS0608 does not block the merge, so the second bind of the same
        // single-block tree must report it again rather than silently
        // succeeding (Copilot review round 6).
        let tree = SyntaxTree.Parse(SourceText.From(`package App

class A {
    partial func F() int32;
    partial func F() int32 { return 1 }
}
`, "Test.gs"))
        let first = EmitDiagnostics(tree)
        let second = EmitDiagnostics(tree)
        Assert.Contains(first, (d Diagnostic) -> d.Id == "GS0608")
        Assert.Contains(second, (d Diagnostic) -> d.Id == "GS0608")
    }

    @Fact
    func BindingTheSameSyntaxTreeTwice_PartsDisagree_ReportsGS0611BothTimes() {
        // The other half of the same bug: ValidateConsistency reports GS0611
        // but the merge still proceeds. On a second bind, the DeclaringPart
        // guard would otherwise skip re-deriving anything from the
        // already-merged node — silently turning this real compile error
        // into success too.
        let tree = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
    partial func F() string { return "" }
}
`, "Test.gs"))
        let first = EmitDiagnostics(tree)
        let second = EmitDiagnostics(tree)
        Assert.Contains(first, (d Diagnostic) -> d.Id == "GS0611")
        Assert.Contains(second, (d Diagnostic) -> d.Id == "GS0611")
    }

    @Fact
    func BindingTheSameSyntaxTreeTwice_SingleDeclarationBothParts_ProducesTheSameResult() {
        // Both parts in ONE `partial class` block: PartialTypeMerger hands back
        // the parsed node itself, so this is the shape where an in-place merge
        // would leak into the second bind (a spurious GS0610 "found 0
        // declaring part(s) and 1 implementing part(s)").
        let tree = SyntaxTree.Parse(SourceText.From(`package App

partial class A {
    partial func F() int32;
    partial func F() int32 { return 1 }
}
`, "Test.gs"))
        let first = EmitDiagnostics(tree)
        let second = EmitDiagnostics(tree)
        Assert.DoesNotContain(first, (d Diagnostic) -> d.IsError)
        Assert.DoesNotContain(second, (d Diagnostic) -> d.IsError)
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Partial data types (ADR-0192 amendment): a `partial data class` /
    // `partial data struct` — the G# spelling of a C# `partial record` /
    // `partial record struct` — holds partial funcs like any partial class or
    // struct, and its parts merge into ONE declaration before the record
    // members are synthesized, so equality, ToString, `with` and deconstruction
    // see every part.
    // ─────────────────────────────────────────────────────────────────────────
    @Theory
    @InlineData("data class")
    @InlineData("data struct")
    func PartialDataType_AcrossThreeFiles_MergesPartialFuncsAndKeepsRecordSemantics(kind string) {
        // The positional list is on the part that sorts LAST (Z.gs), so the
        // merged declaration must take it from that part, not from the first.
        let implementingFile = SyntaxTree.Parse(SourceText.From(`package App

partial KIND Url {
    partial func Describe() string {
        return Owner + "/" + Name
    }

    shared {
        partial func Scheme() string {
            return "https"
        }
    }
}
`.Replace("KIND", kind, StringComparison.Ordinal), "A.gs"))
        let declaringFile = SyntaxTree.Parse(SourceText.From(`package App
import System

partial KIND Url {
    @Obsolete("declaring-part attribute")
    partial func Describe() string;

    shared {
        partial func Scheme() string;
    }
}
`.Replace("KIND", kind, StringComparison.Ordinal), "M.gs"))
        let positionalFile = SyntaxTree.Parse(SourceText.From(`package App
import System

partial KIND Url(Owner string, Name string)

let u = Url("o", "n")
Console.WriteLine(u)
Console.WriteLine(u == Url("o", "n"))
Console.WriteLine(u == Url("o", "x"))
let v = u with { Name = "m" }
Console.WriteLine(v.Describe())
let (owner, name) = v
Console.WriteLine(owner + " " + name)
Console.WriteLine(Url.Scheme())
var describeCount = 0
for m in typeof(Url).GetMethods() {
    if m.Name == "Describe" {
        describeCount = describeCount + 1
    }
}
Console.WriteLine("Describe methods: ${describeCount}")
Console.WriteLine("Obsolete: ${typeof(Url).GetMethod("Describe")!!.GetCustomAttributes(typeof(ObsoleteAttribute), false).Length}")
`.Replace("KIND", kind, StringComparison.Ordinal), "Z.gs"))
        let output = CompileLoadInvokeCaptureStdout(
            []SyntaxTree{implementingFile, declaringFile, positionalFile},
            "Adr0192-PartialData-" + kind.Replace(' ', '-')
        )
        Assert.Equal(
            []string{
                "Url { Owner = o, Name = n }",
                "True",
                "False",
                "o/m",
                "o m",
                "https",
                "Describe methods: 1",
                "Obsolete: 1"
            },
            NonEmptyLines(output)
        )
    }

    @Fact
    func PartialDataType_PositionalListOnTwoParts_ReportsGS0482() {
        // Only one part may carry the positional parameter list: it is the
        // primary constructor, and the record members are synthesized from it.
        let diagnostics = Compile(`package App

partial data class Url(Owner string) {
    partial func F() int32;
}

partial data class Url(Name string) {
    partial func F() int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0482" && d.Location.StartLine == 6)
    }

    @Fact
    func PartialDataType_PartWithoutData_ReportsGS0479() {
        // `data` changes how a part binds, so it must be on every part — the
        // shape gsgen would produce if it back-translated a generated record
        // part as a plain `partial class`.
        let diagnostics = Compile(`package App

partial data class Url(Owner string) {
    partial func F() int32;
}

partial class Url {
    partial func F() int32 { return 1 }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0479" && d.Location.StartLine == 6)
    }

    @Fact
    func PartialFuncInNonPartialDataType_ReportsGS0608() {
        let diagnostics = Compile(`package App

data struct Url(Owner string) {
    partial func F() int32;
    partial func F() int32 { return 1 }
}
`)
        let gs0608 = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0608")
        Assert.Equal(3, gs0608.Location.StartLine)
        Assert.Contains("'data class' or 'data struct'", gs0608.Message, StringComparison.Ordinal)
    }

    shared {
        // ─────────────────────────────────────────────────────────────────────────
        // Helpers
        // ─────────────────────────────────────────────────────────────────────────
        private func NonEmptyLines(output string) []string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func Compile(source string) IReadOnlyList[Diagnostic] -> EmitDiagnostics(
            SyntaxTree.Parse(SourceText.From(source, "Test.gs"))
        )

        private func EmitDiagnostics(tree SyntaxTree) IReadOnlyList[Diagnostic] {
            using let peStream = MemoryStream()
            return Compilation(tree){IsLibrary = true}.Emit(peStream).Diagnostics.ToArray()
        }

        private func EmitDiagnostics(trees []SyntaxTree) IReadOnlyList[Diagnostic] {
            using let peStream = MemoryStream()
            return Compilation(trees){IsLibrary = true}.Emit(peStream).Diagnostics.ToArray()
        }

        /// Emits [`trees`](paramref) and returns the produced XML documentation file's text.
        private func EmitDocXml(trees []SyntaxTree, assemblyName string) string {
            let compilation = Compilation(trees){IsLibrary = true}
            using let peStream = MemoryStream()
            using let docStream = MemoryStream()
            let result = compilation.Emit(peStream, pdbStream: nil, refStream: nil, docStream, assemblyName)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            return Encoding.UTF8.GetString(docStream.ToArray())
        }

        /// Emits [`source`](paramref) and returns the method names on [`typeName`](paramref)'s TypeDef.
        private func EmittedMethodNames(source string, typeName string) []string {
            using let peStream = MemoryStream()
            let result = Compilation(SyntaxTree.Parse(SourceText.From(source, "Test.gs"))){IsLibrary = true}.Emit(
                peStream
            )
            Assert.True(
                result.Success,
                "compilation should succeed: " + string.Join(
                    "; ",
                    result.Diagnostics.Select((d Diagnostic) -> d.Message)
                )
            )
            peStream.Position = 0
            using let peReader = PEReader(peStream)
            let metadata = peReader.GetMetadataReader()
            let typeDef = metadata
                .TypeDefinitions
                .Select(metadata.GetTypeDefinition)
                .Single((t TypeDefinition) -> metadata.GetString(t.Name) == typeName)
            return typeDef
                .GetMethods()
                .Select(
                    (handle MethodDefinitionHandle) -> metadata.GetString(metadata.GetMethodDefinition(handle).Name)
                )
                .ToArray()
        }

        /// Emits [`source`](paramref) and returns the CLR visibility bits of one method.
        private func EmittedMethodVisibility(source string, typeName string, methodName string) MethodAttributes {
            using let peStream = MemoryStream()
            let result = Compilation(SyntaxTree.Parse(SourceText.From(source, "Test.gs"))){IsLibrary = true}.Emit(
                peStream
            )
            Assert.True(
                result.Success,
                "compilation should succeed: " + string.Join(
                    "; ",
                    result.Diagnostics.Select((d Diagnostic) -> d.Message)
                )
            )
            peStream.Position = 0
            using let peReader = PEReader(peStream)
            let metadata = peReader.GetMetadataReader()
            let typeDef = metadata
                .TypeDefinitions
                .Select(metadata.GetTypeDefinition)
                .Single((t TypeDefinition) -> metadata.GetString(t.Name) == typeName)
            let methodDef = typeDef
                .GetMethods()
                .Select(metadata.GetMethodDefinition)
                .Single((m MethodDefinition) -> metadata.GetString(m.Name) == methodName)
            return methodDef.Attributes & MethodAttributes.MemberAccessMask
        }

        private func CompileLoadInvokeCaptureStdout(
            source string,
            contextName string
        ) string -> CompileLoadInvokeCaptureStdout([]SyntaxTree{SyntaxTree.Parse(SourceText.From(source))}, contextName)

        private func CompileLoadInvokeCaptureStdout(trees []SyntaxTree, contextName string) string {
            using let peStream = MemoryStream()
            let compilation = Compilation(trees)
            let result = compilation.Emit(peStream)
            Assert.True(
                result.Success,
                "compilation should succeed: " + string.Join(
                    "; ",
                    result.Diagnostics.Select((d Diagnostic) -> d.Message)
                )
            )
            peStream.Position = 0
            let loadContext = AssemblyLoadContext(contextName, isCollectible: true)
            try {
                let asm = loadContext.LoadFromStream(peStream)
                let programType Type? = asm.GetTypes().FirstOrDefault((t Type) -> t.Name == "<Program>")
                Assert.NotNull(programType)
                let entry MethodInfo? = programType!!.GetMethod(
                    "<Main>$$",
                    BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
                )
                Assert.NotNull(entry)
                let stdout = Console.Out
                let captured = StringWriter()
                Console.SetOut(captured)
                try {
                    entry!!.Invoke(
                        nil,
                        if entry!!.GetParameters().Length == 0 {
                            default([]?object?)
                        } else {
                            []object? {Array.Empty[string]()}
                        }
                    )
                } finally {
                    Console.SetOut(stdout)
                }
                return captured.ToString()
            } finally {
                loadContext.Unload()
            }
        }
    }
}
