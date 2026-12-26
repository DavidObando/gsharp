// <copyright file="Issue4422ByRefSuppressionTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// Issue #4422: a C# by-reference argument written with `!`
/// (`StackPush(ref base.runstack!, …)`, the `[GeneratedRegex]`
/// runner's shape) silences a nullability warning. G# cannot spell `!` on
/// a variable, so cs2gs drops it and gsc reports GS0612 there instead. cs2gs
/// carries the C# author's suppression across with ADR-0175, scoped to the one
/// statement the `!` covered: the block form around an ordinary
/// statement, the annotation on a local declaration (a block would hide the
/// local), and the member annotation for an expression-bodied member, whose
/// body is that one expression. Each translation is compiled, and a
/// suppressed GS0612 must not reach the result even though it would otherwise.
open class Issue4422ByRefSuppressionTranslationTests {
    @Fact
    func Statement_IsWrappedInTheBlockForm_AndCompilesWithoutGS0612() {
        let printed = Translate(Prelude + `
    public void Go()
    {
        Push(ref runstack!, 1);
        Push(ref runstack!, 2);
    }
}
`)
        Assert.Equal(2, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\") {"))
        AssertCompilesWithoutGS0612(printed)
    }

    @Fact
    func LocalDeclaration_CarriesTheAnnotation_AndStaysVisible() {
        let printed = Translate(Prelude + `
    public int Go()
    {
        var length = Take(ref runstack!);
        return length + 1;
    }
}
`)
        Assert.Matches("@SuppressDiagnostic\\(\"GS0612\"\\) (let|var) length", printed)
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\") {", printed, StringComparison.Ordinal)
        AssertCompilesWithoutGS0612(printed)
    }

    @Fact
    func ExpressionBodiedMember_CarriesTheAnnotation() {
        let printed = Translate(Prelude + `
    public int Go() => Take(ref runstack!);
}
`)
        Assert.Equal(1, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\")"))
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\") {", printed, StringComparison.Ordinal)
        AssertCompilesWithoutGS0612(printed)
    }

    @Fact
    func LambdaBody_IsCoveredByItsEnclosingStatementOnly() {
        let printed = Translate(Prelude + `
    public void Go()
    {
        System.Action push = () => Push(ref runstack!, 3);
        push();
        Push(ref runstack!, 4);
    }
}
`)
        Assert.Contains("@SuppressDiagnostic(\"GS0612\") let push", printed, StringComparison.Ordinal)
        Assert.Equal(2, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\")"))
        AssertCompilesWithoutGS0612(printed)
    }

    @Fact
    func WithoutTheBang_NoSuppressionIsEmitted_AndGS0612Surfaces() {
        // Anti-vacuity: the suppression is the C# author's, not cs2gs's. An
        // argument the C# did not silence keeps its warning.
        let printed = Translate(`
#nullable enable
public class Runner
{
    protected int[]? runstack = new int[] { 0, 0 };

    private static void Push(ref int[]? stack, int value) { }

    private static void Strict(ref int[] stack) { }

    public void Go()
    {
PRAGMA_WARNING disable CS8601
        Strict(ref runstack);
PRAGMA_WARNING restore CS8601
        Push(ref runstack!, 1);
    }
}
`)
        Assert.DoesNotContain("@SuppressDiagnostic", printed, StringComparison.Ordinal)
        let diagnostics = Compile(printed)
        Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0612")
    }

    @Fact
    func CSharpNullabilityPragmaRegion_BecomesGS0612OnTheMethod() {
        let printed = Translate(Prelude + `
PRAGMA_WARNING disable CS8601
    public void Go()
    {
        Push(ref runstack, 1);
    }
PRAGMA_WARNING restore CS8601
}
`)
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\") {", printed, StringComparison.Ordinal)
        AssertCompilesWithoutGS0612(printed)
    }

    @Theory
    @InlineData(`
    private static bool TryGet(ref int[] stack, out int v) { v = stack.Length; return true; }

    public int Go()
    {
        if (!TryGet(ref runstack!, out var v)) return 0;
        return v;
    }`)
    @InlineData(`
    private static void Fill(ref int[] stack, out int n) { n = stack.Length; }

    public int Go()
    {
        Fill(ref runstack!, out var n);
        return n;
    }`)
    @InlineData(`
    public int Go()
    {
        if (Take(ref runstack!) is not int k) return 0;
        return k;
    }`)
    func StatementDeclaringAVariableVisibleAfterIt_IsNotWrapped(members string) {
        // Review finding: a block around the statement hid the variable from
        // the statements after it. Such a statement is left unsuppressed (the
        // warning stays visible) rather than broken.
        let printed = Translate(Prelude + members + `
}
`)
        Assert.DoesNotContain("@SuppressDiagnostic", printed, StringComparison.Ordinal)
        let diagnostics = Compile(printed)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0612")
    }

    @Fact
    func UsingDeclaration_IsNotAnnotated() {
        // Review finding: `@SuppressDiagnostic(...) using let d` is rejected by
        // gsc, and a block would dispose `d` early. Left unsuppressed.
        let printed = Translate(Prelude + `
    private static System.IO.MemoryStream Make(ref int[] stack) => new System.IO.MemoryStream(stack.Length);

    public long Go()
    {
        using var d = Make(ref runstack!);
        return d.Capacity;
    }
}
`)
        Assert.DoesNotContain("@SuppressDiagnostic", printed, StringComparison.Ordinal)
        let diagnostics = Compile(printed)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0612")
    }

    @Fact
    func NameOfOperand_DoesNotBlockByReferenceSuppression() {
        let source = `
#nullable enable
public class Runner {
    private string? key;
    private static void Use(ref string key, string name) { }
    public void Go() { Use(ref key!, nameof(key)); }
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.DoesNotContain(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        AssertCompilesWithoutGS0612(printed)
    }

    @Theory
    @InlineData("out _")
    @InlineData("out var _")
    func OutDiscard_DoesNotBlockByReferenceSuppression(discard string) {
        let source = `
#nullable enable
public class Runner {
    private string? key;
    private static void Use(ref string key, out int value) { value = 0; }
    public void Go() { Use(ref key!, DISCARD); }
}`.Replace("DISCARD", discard)
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.DoesNotContain(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        AssertCompilesWithoutGS0612(printed)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func TwoSuppressedArguments_DoNotHideTheTriggeringNestedMismatch(reverse bool) {
        let source = `
#nullable enable
using System.Collections.Generic;
public class Runner {
    private string? key;
    private List<string?>? values;
    private static void Use(ref string key, ref List<string> values) { }
    private static void Reverse(ref List<string> values, ref string key) { }
    public void Go() { CALL; }
}`.Replace("CALL", if reverse { "Reverse(ref values!, ref key!)" } else { "Use(ref key!, ref values!)" })
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
    }

    @Fact
    func UnderscoreVariable_IsNotTreatedAsAnOutDiscard() {
        let source = `
#nullable enable
public class Runner {
    private string? key;
    private string _ = "initial";
    private static void Use(ref string key, out string? value) { value = "ok"; }
    public void Go() { Use(ref key!, out _); }
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func OutArgument_SafeWriteDirectionPreservesSuppression(localStorage bool) {
        let source = `
#nullable enable
public class Runner {
    private string? key;
    private string? _ = "field";
    private static void Use(ref string key, out string value) { value = "ok"; }
    public void Go() {
        LOCAL
        Use(ref key!, out _);
        System.Console.Write((_ ?? "nil") + "|" + (this._ ?? "nil"));
    }
    public static void Main() { new Runner().Go(); }
}`.Replace("LOCAL", if localStorage { "string? _ = null;" } else { "" })
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.DoesNotContain(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyIL: true,
            expectedOutput: if localStorage { "ok|field" } else { "ok|ok" }
        )
    }

    /// Issue #6682: a conditional ref argument, a tuple whose labels differ from the parameter's,
    /// and an `out` tuple whose nullable leaf only receives a non-null write all match their
    /// parameter, so they don't block the dropped `!`'s suppression.
    @Theory
    @InlineData(
        "private static void Use(ref string key, ref string value) { value += key; }",
        "string l = \"l\"; string r = \"r\"; Use(ref key!, ref (flag ? ref l : ref r)); System.Console.Write(l + \"|\" + r);",
        "lk|r"
    )
    @InlineData(
        "private static void Use(ref string key, ref (int a, int b) pair) { pair.a += pair.b + key.Length; }",
        "(int x, int y) pair = (1, 2); Use(ref key!, ref pair); System.Console.Write(pair.x + \"|\" + pair.y);",
        "4|2"
    )
    @InlineData(
        "private static void Use(ref string key, out (string, int) pair) { pair = (key, 1); }",
        "(string?, int) pair = (null, 0); Use(ref key!, out pair); System.Console.Write((pair.Item1 ?? \"nil\") + \"|\" + pair.Item2);",
        "k|1"
    )
    @InlineData(
        "private static void Use(ref string key, ref (int, int)? pair) { pair = (key.Length, 2); }",
        "(int, int)? pair = null; Use(ref key!, ref pair); System.Console.Write(pair.Value.Item1 + \"|\" + pair.Value.Item2);",
        "1|2"
    )
    @InlineData(
        "private static void Use(ref string key, ref (string, (int, int)?) pair) { pair = (key, (1, 2)); }",
        "(string, (int, int)?) pair = (\"x\", null); Use(ref key!, ref pair); System.Console.Write(pair.Item1 + \"|\" + pair.Item2.Value.Item2);",
        "k|2"
    )
    @InlineData(
        "public class Outer<T> { public class Inner { public int V; } } private static void Use(ref string key, ref Outer<(int a, int b)>.Inner inner) { inner.V += key.Length; }",
        "Outer<(int x, int y)>.Inner inner = new(); Use(ref key!, ref inner); System.Console.Write(inner.V);",
        "1"
    )
    @InlineData(
        "private static void Use(ref string key, ref System.Action<(int a, int b)> act) { act((key.Length, 2)); }",
        "System.Action<(int x, int y)> act = p => System.Console.Write(p.x + \"|\" + p.y); Use(ref key!, ref act);",
        "1|2"
    )
    @InlineData(
        "public class Outer<T> { public class Inner { public int V; } } private static void Use(ref string key, ref Outer<int>.Inner inner) { inner.V += key.Length; }",
        "Outer<int>.Inner inner = new(); Use(ref key!, ref inner); System.Console.Write(inner.V);",
        "1"
    )
    func MatchingAliasAndTupleLeaves_PreserveSuppression(use string, body string, expected string) {
        let source = `
#nullable enable
public class Runner {
    private string? key = "k";
    USE
    public void Go(bool flag) { BODY }
    public static void Main() { new Runner().Go(true); }
}`.Replace("USE", use).Replace("BODY", body)
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        LiteralConstructionRuntimeParity.AssertMatches(source, verifyIL: true, expectedOutput: expected)
    }

    /// Issue #6682: per-leaf direction still rejects a real mismatch: a conditional ref with one
    /// nullable alias, and a `ref` tuple whose nullable leaf the callee may read as non-null.
    @Theory
    @InlineData(
        "private static void Use(ref string key, ref string value) { }",
        "string l = \"l\"; string? r = null; Use(ref key!, ref (flag ? ref l : ref r));"
    )
    @InlineData(
        "private static void Use(ref string key, ref (string, int) pair) { }",
        "(string?, int) pair = (null, 0); Use(ref key!, ref pair);"
    )
    func MismatchedAliasAndTupleLeaves_StillBlockSuppression(use string, body string) {
        let source = `
#nullable enable
public class Runner {
    private string? key = "k";
    USE
    public void Go(bool flag) { BODY }
}`.Replace("USE", use).Replace("BODY", body)
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
    }

    @Fact
    func MethodNamedNameof_DoesNotHideAnotherByReferenceMismatch() {
        let source = `
#nullable enable
public class Runner {
    private string? key;
    private string? other;
    private static string nameof(ref string value) => "name";
    private static void Use(ref string key, string name) { }
    public void Go() { Use(ref key!, nameof(ref other)); }
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported &&
                d.Message?.Contains("GS0612") == true
        )
    }

    @Fact
    func ArrayIndexOperand_DoesNotBlockSuppression() {
        let printed = Translate(`
#nullable enable
public class Runner {
    private string? key;
    private int[] numbers = new int[] { 1 };
    private static void Use(ref string key, int value) { }
    public void Go() { Use(ref key!, numbers[0]); }
}`)
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        AssertCompilesWithoutGS0612(printed)
    }

    @Theory
    @InlineData("(1, 2)", "(Read(ref other), 2)", "(int, int)")
    @InlineData("numbers?[0]", "numbers?[Read(ref other)]", "int?")
    func NonCallArgumentShapes_DoNotBlockSuppression(value string, nested string, type string) {
        let source = `
#nullable enable
public class Runner {
    private string? key;
    private string? other;
    private int[]? numbers = new int[] { 1 };
    private static int Read(ref string value) => 0;
    private static void Use(ref string key, TYPE value) { }
    public void Go() { Use(ref key!, VALUE); }
}`.Replace("TYPE", type).Replace("VALUE", value)
        let printed = Translate(source)
        Assert.Contains("@SuppressDiagnostic(\"GS0612\")", printed, StringComparison.Ordinal)
        AssertCompilesWithoutGS0612(printed)

        let project = CSharpProjectLoader.LoadInMemory(
            [](string, source string){("Program.cs", source.Replace(value, nested))}
        )
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let nestedPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain("@SuppressDiagnostic(\"GS0612\")", nestedPrinted, StringComparison.Ordinal)
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        let diagnostics = Compile(nestedPrinted)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0612")
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
    }

    @Theory
    @InlineData("string", true)
    @InlineData("string?", false)
    func ArrayElementAlias_PreservesStorageNullability(element string, suppress bool) {
        let source = `
#nullable enable
public struct Row<T> { }
public static class Extensions { public static int Touch(this ref Row<string> row) => 0; }
public class Runner {
    private string? key;
    private ELEMENT[] values = new ELEMENT[1];
    private Row<ELEMENT>[] rows = new Row<ELEMENT>[1];
    private static void Use(ref string key, ref string value) { }
    private static void Use(ref string key, int value) { }
    public void Go() {
        if (values[0] != null) Use(ref key!, ref values[0]);
        Use(ref key!, rows[0].Touch());
    }
}`.Replace("ELEMENT", element)
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Equal(if suppress { 2 } else { 0 }, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\")"))
        if suppress {
            AssertCompilesWithoutGS0612(printed)
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true
            )
        } else {
            Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        }
    }

    @Fact
    func ImplicitInTemporary_DoesNotBlockSuppression() {
        let source = `
#nullable enable
public static class Extensions { public static int Touch(this in int value) => value; }
public class Runner {
    private string? key;
    private static void Use(ref string key, in int value) { }
    private static void Wide(ref string key, in long value) { }
    public void Go() { int value = 1; Use(ref key!, 1); Use(ref key!, (1).Touch()); Wide(ref key!, value); }
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Equal(3, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\")"))
        Assert.DoesNotContain(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        AssertCompilesWithoutGS0612(printed)
    }

    @Theory
    @InlineData("ref")
    @InlineData("in")
    func ByReferenceExtensionReceiverMismatch_IsNotHidden(kind string) {
        let source = `
#nullable enable
public struct Row<T> { }
public static class Extensions {
    public static int Touch(this KIND Row<string> row) => 0;
}
public class Runner {
    private string? key;
    private Row<string?> row;
    private Row<string> safe;
    private static void Use(ref string key, int value) { }
    public void Go() { Use(ref key!, row.Touch()); Use(ref key!, safe.Touch()); }
}`.Replace("KIND", kind)
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Equal(1, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\")"))
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        if kind == "ref" {
            Assert.Contains(Compile(printed), (d Diagnostic) -> d.Id == "GS0612")
        }
    }

    @Fact
    func AnotherByReferenceMismatch_IsNotHidden() {
        let source = `
#nullable enable
using System.Collections.Generic;
public class Runner
{
    private string? key;
    private List<string?> values = new List<string?>();
    private string other = "value";
    private static void Use(ref string key, ref List<string> values) { }
    private static void Safe(ref string key, ref string other) { }
    public void Go() { Use(ref key!, ref values); Safe(ref key!, ref other); }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let printed = GSharpPrinter.Print(unit)
        Assert.Equal(1, CountOccurrences(printed, "@SuppressDiagnostic(\"GS0612\")"))
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.Message?.Contains("GS0612") == true)
        Assert.Contains(Compile(printed), (d Diagnostic) -> d.Id == "GS0612")
    }

    @Fact
    func MetadataCallee_GetsNoSuppression() {
        // Review finding: gsc never reports GS0612 at an imported callee, and
        // an unneeded block can hide a variable the statement declares.
        let printed = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Threading;

public class Cache
{
    private string? name;
    private Dictionary<string, int>? cache = new Dictionary<string, int>();

    public int Go(string k)
    {
        Interlocked.Exchange(ref name!, "x");
        if (!Volatile.Read(ref cache!).TryGetValue(k, out var v)) return 0;
        return v;
    }
}
`)
        Assert.DoesNotContain("@SuppressDiagnostic", printed, StringComparison.Ordinal)
        // Issue #4287: `&cache` cannot carry the C# `!`, so gsc infers T from
        // the declared `Dictionary?` and the call result is nilable; the
        // receiver re-states the author's suppression.
        Assert.Contains("Volatile.Read(&cache)!!.TryGetValue", printed, StringComparison.Ordinal)
        AssertCompilesWithoutGS0612(printed)
    }

    @Fact
    func ThisInitializer_WrapsTheDelegationCall() {
        // Review finding: `: this(Take(ref x!))` was left unsuppressed. It
        // prints as the body's first statement `init(...)`, which gsc accepts
        // inside the block form, so the suppression covers just that call.
        let printed = Translate(`
#nullable enable
public class Runner
{
    private static int[]? shared = new int[] { 1 };

    private static int Take(ref int[] stack) => stack.Length;

    public Runner(int n) { }

    public Runner() : this(Take(ref shared!)) { }
}
`)
        Assert.Contains("@SuppressDiagnostic(\"GS0612\") {", printed, StringComparison.Ordinal)
        Assert.Matches("@SuppressDiagnostic\\(\"GS0612\"\\) \\{\\s*init\\(Take\\(&shared\\)\\)\\s*\\}", printed)
        AssertCompilesWithoutGS0612(printed)
    }

    @Fact
    func BaseInitializer_IsLeftUnsuppressed() {
        // `: base(...)` stays in the constructor header, where no block fits;
        // an annotation on the constructor would widen over its body.
        let printed = Translate(`
#nullable enable
public class Base
{
    public Base(int n) { }
}

public class Runner : Base
{
    private static int[]? shared = new int[] { 1 };

    private static int Take(ref int[] stack) => stack.Length;

    public Runner() : base(Take(ref shared!)) { }
}
`)
        Assert.DoesNotContain("@SuppressDiagnostic", printed, StringComparison.Ordinal)
        Assert.Contains(Compile(printed), (d Diagnostic) -> d.Id == "GS0612")
    }

    shared {
        private const Prelude string = `
#nullable enable
public class Runner
{
    protected int[]? runstack = new int[] { 0, 0 };

    private static void Push(ref int[] stack, int value) { stack[0] = value; }

    private static int Take(ref int[] stack) => stack.Length;
`

        private func AssertCompilesWithoutGS0612(printed string) {
            let diagnostics = Compile(printed)
            Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
            Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0612")
        }

        private func Compile(printed string) ImmutableArray[Diagnostic] {
            let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
            using let stream = MemoryStream()
            let result = compilation.Emit(stream)
            Assert.True(
                result.Success,
                "Translated G# must compile:\n" +
                    string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString())) +
                    `

Printed:
` +
                    printed
            )
            return result.Diagnostics
        }

        private func CountOccurrences(haystack string, needle string) int32 {
            var count = 0
            var index = 0
            while (index = haystack.IndexOf(needle, index, StringComparison.Ordinal)) >= 0 {
                count++
                index += needle.Length
            }
            return count
        }

        private func Translate(source string) string {
            var source = source
            // The C# sources spell their pragma directives as PRAGMA_WARNING so this
            // file carries no literal nullability suppression.
            source = source.Replace("PRAGMA_WARNING", "#" + "pragma warning", StringComparison.Ordinal)
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            return GSharpPrinter.Print(unit)
        }
    }
}
