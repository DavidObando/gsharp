// <copyright file="Issue6675UseSiteWorkTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import System.Text
import Xunit

/// ADR-0238: the use-site checks are measured in compiler events, not elapsed time.
open class Issue6675UseSiteWorkTests {
    /// Issue #6675: each intercepted call finds its interceptor in an index built once per binding pass,
    /// instead of comparing every interceptor attribute.
    @Fact
    func InterceptorLookup_ReadsEachInterceptorAttributeOnce() {
        let small = CompilerEventRecorder.Measure("interceptor-index", () -> BindIntercepted(24))
        let large = CompilerEventRecorder.Measure("interceptor-index", () -> BindIntercepted(48))
        Assert.True(large.ContainsKey("interceptor.attributes-indexed"))
        let violations = CompilerEventRecorder.SuperlinearCounters(small, large)
        Assert.True(violations.Count == 0, "Superlinear interceptor work:\n" + string.Join("\n", violations))
    }

    /// PR #6765 review: a body-only fork reads the base scope's known interceptor index. With no
    /// interceptors it does not rebuild one from the declarations.
    @Fact
    func BodyOnlyFork_WithoutInterceptors_DoesNotRebuildTheInterceptorIndex() {
        let source = "package App\nfunc A() int32 {\n    return 1\n}\n"
        let before = SyntaxTree.Parse(SourceText.From(source, "A.gs"))
        let after = SyntaxTree.Parse(SourceText.From(source.Replace("return 1", "return 2"), "A.gs"))
        let other = SyntaxTree.Parse(SourceText.From("package App\nfunc B() int32 -> 2\n", "B.gs"))
        let original = Compilation(before, other){IsLibrary = true}
        Assert.DoesNotContain(original.GetDiagnostics(), (d Diagnostic) -> d.IsError)
        var kind = IncrementalReuseKind.None
        let counters = CompilerEventRecorder.Measure(
            "fork-interceptor-index",
            () -> {
                let fork = original.Fork(before, after)
                Assert.DoesNotContain(fork.GetDiagnostics(), (d Diagnostic) -> d.IsError)
                kind = fork.IncrementalReuse!!.Kind
            }
        )
        Assert.Equal(IncrementalReuseKind.BodyOnlyReuse, kind)
        Assert.False(counters.ContainsKey("interceptor.target-index-builds"))
    }

    /// Issue #6685: a use of an unannotated source symbol does not scan the declaration contexts,
    /// and an annotated use still reports.
    @Fact
    func SourceUseSites_ScanDeclarationContextsOnlyForAnnotatedTargets() {
        let small = CompilerEventRecorder.Measure("source-use-sites", () -> BindSourceCalls(48))
        let large = CompilerEventRecorder.Measure("source-use-sites", () -> BindSourceCalls(96))
        Assert.True(large.ContainsKey("use-site.context-entries"))
        let violations = CompilerEventRecorder.SuperlinearCounters(small, large)
        Assert.True(violations.Count == 0, "Superlinear use-site work:\n" + string.Join("\n", violations))
    }

    /// Issue #6703: the use-site attributes of an imported CLR type or member are read once for the
    /// whole compilation, whatever the number of uses.
    @Fact
    func ImportedTypeUseSites_AreReadOncePerCompilation() {
        let small = MeasureImportedTypeReads(8)
        let large = MeasureImportedTypeReads(64)
        Assert.True(small > 0, "no imported use-site attribute was read")
        Assert.Equal(small, large)
    }

    private func MeasureImportedTypeReads(count int32) int64 {
        let source = StringBuilder(
            "package App\nimport System\nimport System.Collections.Generic\nimport System.Text\n"
        )
        for var i = 0; i < count; i++ {
            source.Append(
                "func F$i(lookup Dictionary[string, int32], items Span[int32], text StringBuilder) int32 ->\n" +
                    "    lookup.Count + items.Length + text.Length\n"
            )
        }
        using let events = CompilerEventRecorder("imported-use-sites")
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source.ToString(), "Uses.gs"))){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError).ToList()
        Assert.True(errors.Count == 0, string.Join("\n", errors))
        return events.UseSiteReads.Values.Sum()
    }

    private func BindIntercepted(count int32) {
        let user = StringBuilder(
            "package App\nshared class Origin { public func Original(value int32) int32 -> value }\n"
        )
        for var i = 0; i < count; i++ {
            user.Append("func Run$i() int32 -> Origin.Original($i)\n")
        }
        let userTree = SyntaxTree.Parse(SourceText.From(user.ToString(), "Input.gs"))
        let interceptor = StringBuilder("package Generated\nshared class Interceptor {\n")
        var index = 0
        for call in userTree.Root.DescendantNodesAndSelf().OfType[CallExpressionSyntax]() {
            interceptor.Append(
                "@System.Runtime.CompilerServices.InterceptsLocation(1, \"${InvocationInterception.Key(call)}\")\n"
            )
            interceptor.Append("public func Replace$index(value int32) int32 -> value + 1\n")
            index++
        }
        Assert.Equal(count, index)
        interceptor.Append("}\n")
        let attribute = `package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute {
    init(version int32, data string) {}
}`
        let compilation = Compilation(
            userTree,
            SyntaxTree.Parse(SourceText.From(attribute, "Attribute.gs")),
            SyntaxTree.Parse(SourceText.From(interceptor.ToString(), "Interceptor.gs"))
        ){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError).ToList()
        Assert.True(errors.Count == 0, string.Join("\n", errors))
    }

    private func BindSourceCalls(count int32) {
        let source = StringBuilder("package App\nimport System\n@Obsolete(\"old\")\nfunc F0() int32 -> 0\n")
        for var i = 1; i <= count; i++ {
            source.Append("func F$i() int32 -> F${i - 1}()\n")
        }
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source.ToString(), "Calls.gs"))){
            IsLibrary = true
        }
        let obsolete = Assert.Single(compilation.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0204")
        // Zero-based: the `F0()` call in `F1`.
        Assert.Equal(4, obsolete.Location.StartLine)
    }
}
