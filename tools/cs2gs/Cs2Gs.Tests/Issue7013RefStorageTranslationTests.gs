// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import Xunit

class Issue7013RefStorageTranslationTests {
    @Theory
    @InlineData("ref struct Box { public ref int F; public Box(ref int x) { F = ref x; } }", "public ref int F;")
    @InlineData("ref struct Box { public ref readonly int F; }", "public ref readonly int F;")
    @InlineData("ref struct Box { public readonly ref int F; }", "public readonly ref int F;")
    @InlineData(
        "ref struct Box<T>(ref T x) { public readonly ref readonly T F = ref x; }",
        "public readonly ref readonly T F = ref x;"
    )
    func RefFieldsDoNotBecomeValueFields(source string, declaration string) {
        let printed = AssertGap(source, declaration)
        Assert.DoesNotContain("ref struct Box", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("class C { void M() { int a = 1, b = 2; ref int r = ref a; r = ref b; } }", "ref b", "r = b")
    @InlineData("class C { int M() { int a = 1, b = 2; ref int r = ref a; return (r = ref b); } }", "ref b", "r = b")
    @InlineData("class C { void M(System.Span<int> a) { foreach (ref int x in a) x++; } }", "ref int", "for x")
    @InlineData(
        "class C { void M(System.Span<int> a) { foreach (ref readonly int x in a) a[0] = x; } }",
        "ref readonly int",
        "for x"
    )
    func UnsupportedRefStorageDoesNotPassTranslation(source string, construct string, lossyText string) {
        let printed = AssertGap(source, construct)
        Assert.DoesNotContain(lossyText, printed, StringComparison.Ordinal)
        Assert.Contains("throw System.NotSupportedException(", printed, StringComparison.Ordinal)
    }

    @Fact
    func ScopedRefLocalKeepsTheAliasAndScope() {
        LiteralConstructionRuntimeParity.AssertMatches(`class P {
    static void Main() => System.Console.Write(Run());
    static int Run() {
        int a = 1;
        scoped ref int r = ref a;
        r = 9;
        return a;
    }
}`, verifyTranslation: (
            text string
        ) -> Assert.Contains("scoped ref r int32 = a", text, StringComparison.Ordinal), expectedOutput: "9")
    }

    shared {
        private func AssertGap(source string, construct string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("RefStorage.cs", source)})
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            let diagnostic = Assert.Single(context.Diagnostics)
            Assert.Equal(TranslationSeverity.Unsupported, diagnostic.Severity)
            let artifact = TriageBuilder("test", "", nil, "ref-storage").TranslationUnsupported(diagnostic)
            Assert.Equal("CS2GS-GAP", artifact.Diagnostic!!.Id)
            Assert.Equal(source.IndexOf(construct, StringComparison.Ordinal), diagnostic.Location!!.SourceSpan.Start)
            Assert.Equal(construct.Length, diagnostic.Location!!.SourceSpan.Length)
            return GSharpPrinter.Print(unit)
        }
    }
}
