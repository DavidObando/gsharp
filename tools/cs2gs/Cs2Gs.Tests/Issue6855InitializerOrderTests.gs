// <copyright file="Issue6855InitializerOrderTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #6855: C# runs every instance initializer (fields, get-only auto-properties and
/// backing-field-lowered properties) in source order. cs2gs moves get-only auto-property
/// initializers into `init()`, which G# runs after the field initializers, so each
/// initializer after the first moved one must move with it, in order.
class Issue6855InitializerOrderTests {
    private const LogSource = `public static class Log {
    public static string Text = "";
    public static int Add(string s, int v) { Text += s; return v; }
}
`

    @Theory
    // The issue's shape: a field after a moved get-only auto-property.
    @InlineData(`public class Probe {
    public int A { get; } = Log.Add("a", 1);
    private int f = Log.Add("f", 2);
    public static string Run() { var p = new Probe(); return Log.Text + p.A + p.f; }
}`, "af12")
    // Fields before the first moved property stay on their declarations; later ones move.
    @InlineData(`public class Probe {
    private int f1 = Log.Add("1", 1);
    public int A { get; } = Log.Add("a", 2);
    private readonly int f2 = Log.Add("2", 3);
    public int B { get; init; } = Log.Add("b", 4);
    private int f3 = Log.Add("3", 5), f4 = Log.Add("4", 6);
    public static string Run() { var p = new Probe(); return Log.Text + p.f1 + p.A + p.f2 + p.B + p.f3 + p.f4; }
}`, "1a2b34123456")
    // A backing-field-lowered (virtual) get-only property after a moved one.
    @InlineData(`public class Probe {
    public int A { get; } = Log.Add("a", 1);
    public virtual int B { get; } = Log.Add("b", 2);
    public static string Run() { var p = new Probe(); return Log.Text + p.A + p.B; }
}`, "ab12")
    // An explicit constructor runs its body after all initializers; a delegating one runs them once.
    @InlineData(`public class Probe {
    public int A { get; } = Log.Add("a", 1);
    private int f = Log.Add("f", 2);
    public Probe() { Log.Add("c", 0); }
    public Probe(int x) : this() { Log.Add("d", x); }
    public static string Run() { var p = new Probe(5); return Log.Text + p.A + p.f; }
}`, "afcd12")
    // A constructor parameter named like a moved field does not capture its assignment.
    @InlineData(`public class Probe {
    public int A { get; } = Log.Add("a", 1);
    private int f = Log.Add("f", 2);
    public Probe(int f) { Log.Add("c", f); }
    public static string Run() { var p = new Probe(7); return Log.Text + p.A + p.f; }
}`, "afc12")
    // A settable auto-property (backing-field lowered) and a struct.
    @InlineData(`public struct Probe {
    public int A { get; } = Log.Add("a", 1);
    public int B { get; set; } = Log.Add("b", 2);
    private int f = Log.Add("f", 3);
    public Probe() { }
    public static string Run() { var p = new Probe(); return Log.Text + p.A + p.B + p.f; }
}`, "abf123")
    // A C# 12 primary-constructor parameter read by a moved field initializer.
    @InlineData(`public class Probe(int x) {
    public int A { get; } = Log.Add("a", x);
    private int f = Log.Add("f", x + 1);
    public static string Run() { var p = new Probe(1); return Log.Text + p.A + p.f; }
}`, "af12")
    func InstanceInitializers_RunInSourceOrder(source string, expected string) {
        let project = CSharpProjectLoader.LoadInMemory(
            [](string, string){("Probe.cs", "#nullable enable\n" + LogSource + source)}
        )
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let text = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let result = EmittedOracle.Evaluate(text + "\nProbe.Run()")
        Assert.True(result.Diagnostics.IsEmpty, string.Join(Environment.NewLine, result.Diagnostics) + "\n" + text)
        Assert.Null(result.UnhandledException)
        Assert.True(expected == cast[string?](result.Value), "${result.Value}\n" + text)
    }

    /// When the prologue can't be emitted (a primary-constructor parameter is also
    /// captured by a method), nothing moves: the field keeps its initializer and only
    /// the property initializer is dropped, and the diagnostic names exactly it.
    @Fact
    func AbandonedPrologue_KeepsFieldInitializers() {
        let (text, diagnostics) = Translate(`public class Probe(int x) {
    public int A { get; } = Log.Add("a", x);
    private int f = Log.Add("f", 2);
    public int X() => x;
    public static string Run() { var p = new Probe(1); return Log.Text + p.A + p.f; }
}`)
        let result = EmittedOracle.Evaluate(text + "\nProbe.Run()")
        Assert.True(result.Diagnostics.IsEmpty, string.Join(Environment.NewLine, result.Diagnostics) + "\n" + text)
        Assert.Null(result.UnhandledException)
        Assert.True("f02" == cast[string?](result.Value), "${result.Value}\n" + text)
        let dropped = Assert.Single(
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("The initializer(s) of 'A' are dropped.", dropped.Message)
    }

    /// Issue #6839: a part outside the retained files (generator output) is not
    /// translated, so its constructor can't carry the prologue; the retained part
    /// synthesizes `init()` and keeps its initializer.
    @Fact
    func PartialParts_ExcludedConstructorPart_RetainedPartSynthesizesInit() {
        let (text, diagnostics) = TranslateParts(
            List[string]{"Probe.cs"},
            ("Probe.cs", LogSource + `public partial class Probe {
    public int A { get; } = Log.Add("a", 1);
    public static string Run() { var p = new Probe(); return Log.Text + p.A; }
}`),
            ("Probe.g.cs", `public partial class Probe { public Probe() { } }`)
        )
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        let result = EmittedOracle.Evaluate(text + "\nProbe.Run()")
        Assert.True(result.Diagnostics.IsEmpty, string.Join(Environment.NewLine, result.Diagnostics) + "\n" + text)
        Assert.Null(result.UnhandledException)
        Assert.True("a1" == cast[string?](result.Value), "${result.Value}\n" + text)
    }

    /// Issue #6839: a C# 12 primary-constructor parameter read only by moved
    /// initializers moves onto the synthesized `init(...)` also when the type has
    /// other partial parts; the parts run in declaration order.
    @Fact
    func PartialParts_PrimaryParameterReadOnlyByMovedInitializers_Moves() {
        let (text, diagnostics) = TranslateParts(
            nil,
            ("Probe.cs", LogSource + `public partial class Probe(int x) { public int A { get; } = Log.Add("a", x); }`),
            ("Other.cs", `public partial class Probe {
    public int B { get; } = Log.Add("b", 2);
    public static string Run() { var p = new Probe(1); return Log.Text + p.A + p.B; }
}`)
        )
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        let result = EmittedOracle.Evaluate(text + "\nProbe.Run()")
        Assert.True(result.Diagnostics.IsEmpty, string.Join(Environment.NewLine, result.Diagnostics) + "\n" + text)
        Assert.Null(result.UnhandledException)
        Assert.True("ab12" == cast[string?](result.Value), "${result.Value}\n" + text)
    }

    /// Issue #6839: when another part captures the primary-constructor parameter,
    /// it stays on the primary constructor and the dropped initializers are reported.
    @Fact
    func PartialParts_PrimaryParameterCapturedInAnotherPart_IsReported() {
        let (_, diagnostics) = TranslateParts(
            nil,
            ("Probe.cs", LogSource + `public partial class Probe(int x) { public int A { get; } = Log.Add("a", x); }`),
            ("Other.cs", `public partial class Probe { public int X() => x; }`)
        )
        let dropped = Assert.Single(
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("The initializer(s) of 'A' are dropped.", dropped.Message)
    }

    // Translates the retained files (all when [`retained`](paramref) is null)
    // with one translator, as a project migration does, and joins the units.
    private func TranslateParts(
        retained IReadOnlyCollection[string]?,
        files ...(FileName string, Source string)
    )(string, IReadOnlyList[TranslationDiagnostic]) {
        let project = CSharpProjectLoader.LoadInMemory(files)
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let translator = CSharpToGSharpTranslator(retainedFilePaths: retained)
        let texts = List[string]()
        let diagnostics = List[TranslationDiagnostic]()
        for document in project.Documents {
            if retained != nil && !retained.Contains(document.FilePath) {
                continue
            }
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            texts.Add(GSharpPrinter.Print(translator.TranslateDocument(document, context)))
            diagnostics.AddRange(context.Diagnostics)
        }
        return (string.Join("\n", texts), diagnostics)
    }

    private func Translate(source string)(string, IReadOnlyList[TranslationDiagnostic]) {
        let project = CSharpProjectLoader.LoadInMemory(
            [](string, string){("Probe.cs", "#nullable enable\n" + LogSource + source)}
        )
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let text = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        return (text, context.Diagnostics)
    }
}
