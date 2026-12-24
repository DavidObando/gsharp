// <copyright file="Issue6635ObsoletePragmaTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import Xunit

open class Issue6635ObsoletePragmaTests {
    @Theory
    @InlineData(true)
    @InlineData(false)
    func ObsoleteSwitchArm_UsesCSharpSuppression(suppressed bool) {
        let before = if suppressed { "#pragma warning disable CS0618\n" } else { "" }
        let after = if suppressed { "#pragma warning restore CS0618\n" } else { "" }
        let source = `
using System.Reflection.Emit;
public static class C
{
    public static int Size(OperandType operandType) => operandType switch
    {
` + before + `        OperandType.InlinePhi => 0,
` + after + `        _ => 4,
    };
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){
            IsLibrary = true,
            SeverityOptions = DiagnosticSeverityOptions.Default.WithTreatWarningsAsErrors(true)
        }
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        let obsolete = result.Diagnostics.Where((d Diagnostic) -> d.Id == "GS0204").ToList()
        if suppressed {
            Assert.True(result.Success, printed)
            Assert.Empty(obsolete)
        } else {
            Assert.False(result.Success)
            Assert.Single(obsolete)
        }
    }

    @Fact
    func SuppressedSwitchPattern_PreservesGoverningOutVariable() {
        const source = `
using System;
public class C {
    [Obsolete("message")] private const int Old = 1;
    private static int Get(out int x) { x = 2; return 1; }
    public static int Use() => (Get(out var x) switch {
#pragma warning disable CS0618
        Old => 10,
#pragma warning restore CS0618
        _ => 0
    }) + x;
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.DoesNotContain(
            project.Compilation.GetDiagnostics(),
            (d Microsoft.CodeAnalysis.Diagnostic) -> d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error
        )
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        let type_ = Assert.Single(
            System.Reflection.Assembly.Load(stream.ToArray()).GetTypes(),
            (t Type) -> t.Name == "C"
        )
        Assert.Equal(12, Convert.ToInt32(type_.GetMethod("Use")!!.Invoke(nil, nil)))
    }

    @Fact
    func CustomObsoleteId_DoesNotSuppressErrorWithSameId() {
        const source = `
using System;
public class C {
    [Obsolete("warning", DiagnosticId = "CS0618")] private static int Warn() => 1;
    [Obsolete("fatal", true, DiagnosticId = "CS0618")] private static int Fatal() => 2;
#pragma warning disable CS0618
    public static int Use() => Warn() + Fatal();
#pragma warning restore CS0618
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.Contains(
            project.Compilation.GetDiagnostics(),
            (d Microsoft.CodeAnalysis.Diagnostic) -> d.Id == "CS0618" &&
                d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error
        )
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Id == "CS0618" && d.IsError && d.Message.Contains("fatal")
        )
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func SuppressedSwitchStatement_PreservesGoverningOutVariable(discarded bool) {
        let statement = if discarded {
            "_ = Get(out var x) switch {\n#pragma warning disable CS0618\nOld => Tick(),\n#pragma warning restore CS0618\n_ => 0 };"
        } else {
            "switch (Get(out var x)) {\n#pragma warning disable CS0618\ncase Old: Tick(); break;\n#pragma warning restore CS0618\ndefault: break; }"
        }
        let source = `
using System;
public class C {
    [Obsolete("message")] private const int Old = 1;
    private static int Get(out int x) { x = 2; return 1; }
    private static int Tick() => 10;
    public static int Use() {
` + statement + `
        return x;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.DoesNotContain(
            project.Compilation.GetDiagnostics(),
            (d Microsoft.CodeAnalysis.Diagnostic) -> d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error
        )
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        let type_ = Assert.Single(
            System.Reflection.Assembly.Load(stream.ToArray()).GetTypes(),
            (t Type) -> t.Name == "C"
        )
        Assert.Equal(2, Convert.ToInt32(type_.GetMethod("Use")!!.Invoke(nil, nil)))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func CustomObsoleteId_DifferentCaseCannotSuppressError(partial bool) {
        let member = if partial {
            "public static int Use() =>\n#pragma warning disable FEATURE001\nWarn()\n#pragma warning restore FEATURE001\n+ Fatal();"
        } else {
            "#pragma warning disable FEATURE001\npublic static int Use() => Warn() + Fatal();\n#pragma warning restore FEATURE001"
        }
        let source = `
using System;
public class C {
    [Obsolete("warning", DiagnosticId = "FEATURE001")] private static int Warn() => 1;
    [Obsolete("fatal", true, DiagnosticId = "feature001")] private static int Fatal() => 2;
` + member + `
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.Contains(
            project.Compilation.GetDiagnostics(),
            (d Microsoft.CodeAnalysis.Diagnostic) -> d.Id == "feature001" &&
                d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error
        )
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.Contains(
            result.Diagnostics,
            (d Diagnostic) -> d.Id == "feature001" && d.IsError && d.Message.Contains("fatal")
        )
    }

    @Fact
    func SuppressedSwitchPattern_NullThrowUsesCollisionSafeAlias() {
        const source = `
#nullable enable
using System;
public class NullReferenceException { }
public class C {
    [Obsolete("message")] private const int Old = 1;
    public static int Use(int System, int SystemNullReferenceException) => System switch {
#pragma warning disable CS0618
        Old => throw null!,
#pragma warning restore CS0618
        _ => 42
    };
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){
            IsLibrary = true,
            SeverityOptions = DiagnosticSeverityOptions.Default.WithTreatWarningsAsErrors(true)
        }
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        let type_ = Assert.Single(
            System.Reflection.Assembly.Load(stream.ToArray()).GetTypes(),
            (t Type) -> t.Name == "C"
        )
        let method = type_.GetMethod("Use")!!
        Assert.Equal(42, Convert.ToInt32(method.Invoke(nil, []object? {0, 0})))
        let error = Assert.Throws[System.Reflection.TargetInvocationException](
            func() object? {
                return method.Invoke(nil, []object? {1, 0})
            }
        )
        Assert.IsType[System.NullReferenceException](error.InnerException)
    }

    @Theory
    @InlineData("CS0612", "")
    @InlineData("CS0618", "message")
    func ObsoleteMethodPragma_MapsWithoutSuppressingOtherMethods(id string, message string) {
        let source = `
using System;
public class C
{
    [Obsolete("` + message + `")] public static int Old() => 1;
#pragma warning disable ` + id + `
    public static int Suppressed() => Old();
#pragma warning restore ` + id + `
    public static int Visible() => Old();
}
`
        let actualSource = if id == "CS0612" { source.Replace("[Obsolete(\"\")]", "[Obsolete]") } else { source }
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", actualSource)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(
            result.Success,
            printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        )
        Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
    }

    @Theory
    @InlineData("IL2026", "RequiresUnreferencedCode")
    @InlineData("IL3050", "RequiresDynamicCode")
    @InlineData("IL3002", "RequiresAssemblyFiles")
    func RequiresPragma_SuppressesOnlyTheCoveredUse(id string, attribute string) {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class C
{
    [` + attribute + `("message")] public static int Marked() => 1;
#pragma warning disable ` + id + `
    public static int Suppressed() => Marked();
#pragma warning restore ` + id + `
    public static int Visible() => Marked();
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){
            IsLibrary = true,
            EnableTrimAnalyzer = true,
            EnableAotAnalyzer = true,
            EnableSingleFileAnalyzer = true
        }
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(
            result.Success,
            printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        )
        Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == id)
    }

    @Theory
    @InlineData(true, "FEATURE001")
    @InlineData(false, "FEATURE001")
    func ExperimentalPragma_CarriesTheAttributeDiagnosticId(suppressed bool, id string) {
        let before = if suppressed { "#pragma warning disable " + id + "\n" } else { "" }
        let after = if suppressed { "#pragma warning restore " + id + "\n" } else { "" }
        let source = `
using System.Diagnostics.CodeAnalysis;
[Experimental("` + id + `")] public class Preview { public static int Get() => 1; }
public class C
{
` + before + `    public static int Use() => Preview.Get();
` + after + `}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        let found = result.Diagnostics.Where((d Diagnostic) -> d.Id == id).ToList()
        if suppressed {
            Assert.Empty(found)
            Assert.True(result.Success, printed)
        } else {
            Assert.NotEmpty(found)
            Assert.False(result.Success)
        }
    }

    // Issue #6648: an identifier-form attribute ID carries through as written.
    @Theory
    @InlineData(true)
    @InlineData(false)
    func IdentifierFormCustomId_IsCarriedToTheCoveredUseOnly(suppressed bool) {
        let before = if suppressed { "#pragma warning disable FEATURE_PREVIEW\n" } else { "" }
        let after = if suppressed { "#pragma warning restore FEATURE_PREVIEW\n" } else { "" }
        let source = `
using System.Diagnostics.CodeAnalysis;
[Experimental("FEATURE_PREVIEW")] public class Preview { public static int Get() => 1; }
public class C
{
` + before + `    public static int Use() => Preview.Get();
` + after + `}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-DROPPED"
        )
        Assert.Equal(suppressed, printed.Contains("@SuppressDiagnostic(\"FEATURE_PREVIEW\")", StringComparison.Ordinal))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        let output = printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS9305")
        Assert.True(suppressed == result.Success, output)
        Assert.Equal(!suppressed, result.Diagnostics.Any((d Diagnostic) -> d.Id == "FEATURE_PREVIEW"))
    }

    @Fact
    func ConditionalAccessObsoleteCall_UsesSafeSuppressionScope() {
        const source = `
using System;
public class C {
    [Obsolete("message")] public int Old() => 3;
    public static int? Use(C c) =>
#pragma warning disable CS0618
        c?.Old()
#pragma warning restore CS0618
        ;
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.Single(context.Diagnostics, (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-WIDENED")
        let type_ = Assert.Single(
            System.Reflection.Assembly.Load(stream.ToArray()).GetTypes(),
            (t Type) -> t.Name == "C"
        )
        let use = type_.GetMethod("Use")!!
        Assert.Null(use.Invoke(nil, []object? {nil}))
        Assert.Equal(3, Convert.ToInt32(use.Invoke(nil, []object? {Activator.CreateInstance(type_)})))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func SuppressedOutVariable_RemainsVisible(expressionBody bool) {
        let body = if expressionBody {
            "=>\n#pragma warning disable CS0618\nMarked(out var x) + x\n#pragma warning restore CS0618\n;"
        } else {
            "{\n#pragma warning disable CS0618\nMarked(out var x);\n#pragma warning restore CS0618\nreturn x; }"
        }
        let source = `
using System;
public class C {
    [Obsolete("message")] private static int Marked(out int x) { x = 7; return 3; }
    public static int Use() ` + body + `
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.Single(context.Diagnostics, (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-WIDENED")
        let assembly = System.Reflection.Assembly.Load(stream.ToArray())
        let type_ = Assert.Single(assembly.GetTypes(), (t Type) -> t.Name == "C")
        Assert.Equal(if expressionBody { 10 } else { 7 }, Convert.ToInt32(type_.GetMethod("Use")!!.Invoke(nil, nil)))
    }

    @Fact
    func RestoredMidExpression_ReportsOrPreservesEverySuppressedUse() {
        const source = `
using System;
public class C {
    [Obsolete("message")] private static int Old() => 1;
    [Obsolete("message")] private static int OldProperty => 2;
    public static int Use() {
#pragma warning disable CS0618
        int a = Old();
        return a + OldProperty + OldProperty
#pragma warning restore CS0618
            + 1;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        let note = Assert.Single(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-WIDENED"
        )
        Assert.Equal(TranslationSeverity.Info, note.Severity)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-DROPPED"
        )
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func SplitFields_AllEmittedDeclarationsAreCovered(partial bool) {
        let fields = if partial {
            "public static int A =\n#pragma warning disable CS0618\nOld(), B = Old()\n#pragma warning restore CS0618\n;"
        } else {
            "#pragma warning disable CS0618\npublic static int A = Old(), B = Old();\n#pragma warning restore CS0618"
        }
        let source = `
using System;
public class C {
    [Obsolete("message")] private static int Old() => 1;
` + fields + `
    public static int Sum() => A + B;
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed + "\n" + string.Join("\n", result.Diagnostics))
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-DROPPED"
        )
        if partial {
            Assert.Single(context.Diagnostics, (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-WIDENED")
        }
        let type_ = Assert.Single(
            System.Reflection.Assembly.Load(stream.ToArray()).GetTypes(),
            (t Type) -> t.Name == "C"
        )
        Assert.Equal(2, Convert.ToInt32(type_.GetMethod("Sum")!!.Invoke(nil, nil)))
    }

    @Fact
    func UncoveredUseAfterConsumedPragma_ReportsDropped() {
        const source = `
using System;
public class C {
    [Obsolete("message")] private static int Old() => 1;
    [Obsolete("message")] private static int OldProperty => 2;
    [Obsolete("fatal", true)] private static int Fatal() => 3;
    public static int Use() {
#pragma warning disable CS0618
        int a = Old();
        return a + OldProperty
#pragma warning restore CS0618
            + Fatal();
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains(context.Diagnostics, (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-DROPPED")
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204" && d.IsError)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204" && d.Message.Contains("OldProperty"))
    }

    @Fact
    func MixedObsoleteKinds_ReportsDroppedRatherThanHidingTheOtherKind() {
        let source = `
using System;
public class C
{
    [Obsolete("message")] public static int Warn() => 1;
    [Obsolete] public static int Other() => 2;
#pragma warning disable CS0618
    public static int Use() => Warn() + Other();
#pragma warning restore CS0618
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed)
        // Issue #6665: GS0204 would also hide the unsuppressed CS0612 use.
        Assert.True(result.Diagnostics.Count((d Diagnostic) -> d.Id == "GS0204") == 2, printed)
        Assert.Single(context.Diagnostics, (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-DROPPED")
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-WIDENED"
        )
    }

    @Fact
    func RestoredIds_AreTrackedIndependentlyInSwitchStatements() {
        let source = `
using System;
public class E
{
    [Obsolete("message")] public const int A = 1;
    [Obsolete] public const int B = 2;
    [Obsolete("message")] public const int C = 3;
    [Obsolete] public const int D = 4;
}
public class Test
{
    public static int Run(int value)
    {
#pragma warning disable CS0618
#pragma warning disable CS0612
        switch (value)
        {
            case E.A: return 1;
#pragma warning restore CS0612
            case E.B: return 2;
#pragma warning restore CS0618
            case E.C: return 3;
            case E.D: return 4;
            default: return 0;
        }
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(
            result.Success,
            printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        )
        Assert.True(
            result.Diagnostics.Count((d Diagnostic) -> d.Id == "GS0204") == 3,
            printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        )
    }

    @Fact
    func MixedObsoleteKinds_EvaluateCallsOnce() {
        let source = `
using System;
public class C
{
    private static int Count;
    [Obsolete("message")] public static int Warn() { Count++; return 3; }
    [Obsolete] public static int Other() => 2;
#pragma warning disable CS0618
    public static int Use() => Warn() + Other();
#pragma warning restore CS0618
    public static int Run() { int value = Use(); return value * 10 + Count; }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(
            result.Success,
            printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        )
        Assert.True(result.Diagnostics.Count((d Diagnostic) -> d.Id == "GS0204") == 2, printed)
        Assert.Single(context.Diagnostics, (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-PRAGMA-DROPPED")
        let assembly = System.Reflection.Assembly.Load(stream.ToArray())
        let type_ = Assert.Single(assembly.GetTypes(), (t Type) -> t.Name == "C")
        Assert.Equal(51, Convert.ToInt32(type_.GetMethod("Run")!!.Invoke(nil, nil)))
    }

    @Fact
    func ImplicitBaseConstructor_PragmaCoversTheReportedLocation() {
        let source = `
using System;
public class Base { [Obsolete("message")] public Base() {} }
#pragma warning disable CS0618
public class Hidden : Base {}
#pragma warning restore CS0618
public class Visible : Base {}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(
            result.Success,
            printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        )
        Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
    }

    @Theory
    @InlineData("public")
    @InlineData("public abstract")
    func PartiallyCoveredType_DoesNotHideOtherObsoleteUses(modifiers string) {
        let source = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
#pragma warning disable CS0618
` + modifiers + ` class Derived : Base
#pragma warning restore CS0618
{
    [Obsolete("other")] private static int Old() => 1;
    public static int Use() => Old();
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Contains("@SuppressDiagnostic(\"GS0204\")", output, StringComparison.Ordinal)
        Assert.True(diagnostics.All((d Diagnostic) -> !d.IsError), output)
        let remaining = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.Contains("'Old'", remaining.Message, StringComparison.Ordinal)
    }

    @Fact
    func ImplicitLength_PragmaCoversTheReportedLocation() {
        let source = `
using System;
using System.Diagnostics.CodeAnalysis;
public class Target {
    [Experimental("FEATURE100")] public int Length => 4;
    public int this[int index] => index;
}
public class Test {
#pragma warning disable FEATURE100
    public static int HiddenIndex(Target value) => value[^1];
#pragma warning restore FEATURE100
    public static int VisibleIndex(Target value) => value[^1];
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        let output = printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        Assert.True(result.Diagnostics.Count((d Diagnostic) -> d.Id == "FEATURE100") == 1, output)
        Assert.True(result.Diagnostics.All((d Diagnostic) -> !d.IsError || d.Id == "FEATURE100"), output)
        Assert.DoesNotContain("GS9305", output, StringComparison.Ordinal)
    }

    @Fact
    func ImplicitLength_StatementScopeDoesNotHideTheFollowingUse() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class Target {
    [Experimental("FEATURE100")] public int Length => 4;
    public int this[int index] => index;
}
public class Test {
    public static int Run(Target value) {
#pragma warning disable FEATURE100
        int hidden = value[^1];
#pragma warning restore FEATURE100
        int visible = value[^2];
        return hidden + visible;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        Assert.Single(
            project.Compilation.GetDiagnostics(),
            (d Microsoft.CodeAnalysis.Diagnostic) -> d.Id == "FEATURE100"
        )
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        let output = printed + "\n" + string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
        Assert.True(result.Diagnostics.All((d Diagnostic) -> !d.IsError || d.Id == "FEATURE100"), output)
        Assert.Single(result.Diagnostics, (d Diagnostic) -> d.Id == "FEATURE100")
    }

    @Fact
    func ImplicitSlice_PragmaCoversTheReportedLocation() {
        AssertImplicitImportedMember(`
using Contracts;
public class Test {
#pragma warning disable FEATURE101
    public static RangeTarget Hidden(RangeTarget value) => value[1..3];
#pragma warning restore FEATURE101
    public static RangeTarget Visible(RangeTarget value) => value[1..3];
}
`, "FEATURE101")
    }

    @Fact
    func ImplicitPinnableReference_PragmaCoversTheReportedLocation() {
        AssertImplicitImportedMember(`
using System.Diagnostics.CodeAnalysis;
using Contracts;
public class Test {
#pragma warning disable FEATURE102
    public static unsafe void Hidden(Pin value) { fixed (int* p = value) { *p = 1; } }
#pragma warning restore FEATURE102
    public static unsafe void Visible(Pin value) { fixed (int* p = value) { *p = 1; } }
}
`, "FEATURE102")
    }

    @Fact
    func ImplicitWithClone_PragmaCoversTheReportedLocation() {
        AssertImplicitImportedMember(`
using System.Diagnostics.CodeAnalysis;
using Contracts;
public class Test {
#pragma warning disable FEATURE103
    public static CloneTarget Hidden(CloneTarget value) => value with { Value = 1 };
#pragma warning restore FEATURE103
    public static CloneTarget Visible(CloneTarget value) => value with { Value = 2 };
}
`, "FEATURE103")
    }

    private func AssertImplicitImportedMember(source string, id string) {
        let (output, _, csharpDiagnostics, diagnostics) = TranslateWithImplicitContracts(source)
        if id == "FEATURE103" {
            Assert.DoesNotContain(csharpDiagnostics, (d Microsoft.CodeAnalysis.Diagnostic) -> d.Id == id)
        } else {
            Assert.Single(csharpDiagnostics, (d Microsoft.CodeAnalysis.Diagnostic) -> d.Id == id)
        }
        Assert.True(diagnostics.All((d Diagnostic) -> !d.IsError || d.Id == id), output)
        Assert.Single(diagnostics, (d Diagnostic) -> d.Id == id)
    }

    private func TranslateWithImplicitContracts(source string)(
        string,
        string,
        []Microsoft.CodeAnalysis.Diagnostic,
        System.Collections.Generic.List[Diagnostic]
    ) {
        let fixture = CSharpProjectLoader.LoadInMemory([](string, source string){("Fixture.cs", `
using System;
using System.Diagnostics.CodeAnalysis;
namespace Contracts {
public class RangeTarget {
    public int Length => 4;
    [Experimental("FEATURE101")] public RangeTarget Slice(int start, int count) => this;
}
public struct Pin {
    private static int storage;
    [Experimental("FEATURE102")] public ref int GetPinnableReference() => ref storage;
}
public record CloneTarget {
    public int Value { get; set; }
    [Experimental("FEATURE103")] public virtual CloneTarget CloneFor() => new(this);
}
}
`)}, assemblyName: "ImplicitContracts")
        using let imageStream = MemoryStream()
        let fixtureResult = fixture.Compilation.Emit(imageStream)
        Assert.True(fixtureResult.Success, string.Join("\n", fixtureResult.Diagnostics))
        let image = imageStream.ToArray()
        let name = System.Text.Encoding.ASCII.GetBytes("CloneFor\0")
        let offset = image.AsSpan().IndexOf(name)
        Assert.True(offset >= 0)
        Assert.Equal(-1, image.AsSpan(offset + name.Length).IndexOf(name))
        let cloneName = System.Text.Encoding.ASCII.GetBytes("<Clone>$$\0")
        let cloneOffset = image.AsSpan().IndexOf(cloneName)
        Assert.True(cloneOffset >= 0)
        Assert.Equal(-1, image.AsSpan(cloneOffset + cloneName.Length).IndexOf(cloneName))
        cloneName.CopyTo(image, offset)
        name.CopyTo(image, cloneOffset)
        let folder = Path.Combine("out", "6635", "fixture-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(folder)
        try {
            let path = Path.GetFullPath(Path.Combine(folder, "ImplicitContracts.dll"))
            File.WriteAllBytes(path, image)
            let references = System
                .Collections
                .Generic
                .List[Microsoft.CodeAnalysis.MetadataReference](CSharpProjectLoader.RuntimeReferences())
            references.Add(Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(path))
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, source string){("Program.cs", source)},
                references
            )
            let csharpDiagnostics = project.Compilation.GetDiagnostics().ToArray()
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
            using let resolver = GSharp.Core.CodeAnalysis.Symbols.ReferenceResolver.WithReferences([]string{path})
            let compilation = GCompilation(resolver, SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
            using let stream = MemoryStream()
            let diagnostics = compilation.Emit(stream).Diagnostics.ToList()
            let output = printed + "\n" + string.Join("\n", diagnostics.Select((d Diagnostic) -> d.ToString()))
            let translation = string.Join(
                " ",
                context.Diagnostics.Select((d TranslationDiagnostic) -> d.DiagnosticId ?? "")
            )
            return (output, translation, csharpDiagnostics, diagnostics)
        } finally {
            Directory.Delete(folder, recursive: true)
        }
    }

    @Fact
    func CustomObsoleteError_IsNotSilencedByPragma() {
        let source = `
using System;
public class C
{
    [Obsolete("message", true, DiagnosticId = "CUSTOM001")] public static int Bad() => 1;
#pragma warning disable CUSTOM001
    public static int Use() => Bad();
#pragma warning restore CUSTOM001
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.False(result.Success)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "CUSTOM001" && d.IsError)
    }

    @Fact
    func NumericPragma_SuppressesTheObsoleteWarning() {
        let source = `
using System;
public class C
{
    [Obsolete("message")] public static int Warn() => 1;
#pragma warning disable 618
    public static int Use() => Warn();
#pragma warning restore 618
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let compilation = GCompilation(SyntaxTree.Parse(SourceText.From(printed))){IsLibrary = true}
        using let stream = MemoryStream()
        let result = compilation.Emit(stream)
        Assert.True(result.Success, printed)
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0204")
    }

    @Fact
    func MovedPropertyInitializer_IsNotSuppressedByTheConstructorPragma() {
        let source = `
using System;
public class C {
    [Obsolete("warn")] private static int Warn() => 1;
    [Obsolete("fatal", true)] private static int Fatal() => 2;
    public int P { get; } = Fatal();
#pragma warning disable CS0618
    public C() { Warn(); }
#pragma warning restore CS0618
}
`
        let (output, _, diagnostics) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        let fatal = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.True(fatal.IsError, output)
        Assert.Contains("'Fatal'", fatal.Message, StringComparison.Ordinal)
    }

    @Fact
    func SuppressedPropertyInitializer_IsSuppressedInEveryConstructor() {
        let source = `
using System;
public class C {
    [Obsolete("message")] private static int Old() => 1;
#pragma warning disable CS0618
    public int P { get; } = Old();
#pragma warning restore CS0618
    public C() { }
    public C(int x) { }
    public int Q() => Old();
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.All((d Diagnostic) -> !d.IsError), output)
        Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
    }

    @Fact
    func SuppressedFieldBackedAccessor_IsCoveredOnTheProperty() {
        let source = `
using System;
public class C {
    [Obsolete("message")] private static int Old() => 1;
#pragma warning disable CS0618
    public int P { get => field + Old(); set; }
#pragma warning restore CS0618
    public int Q() => Old();
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.All((d Diagnostic) -> !d.IsError), output)
        Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
    }

    @Fact
    func CustomObsoleteIdEqualToCSharpCode_IsCarriedVerbatim() {
        let source = `
using System;
public class C {
    [Obsolete("warning", DiagnosticId = "CS0618")] private static int Warn() => 1;
    public static int Use() =>
#pragma warning disable CS0618
        Warn()
#pragma warning restore CS0618
        + 1;
}
`
        let (output, _, diagnostics) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.Contains("@SuppressDiagnostic(\"CS0618\"", output, StringComparison.Ordinal)
        Assert.True(diagnostics.Count == 0, output)
    }

    @Fact
    func NullableShapedExperimentalId_IsCarriedAtStatementScope() {
        let source = `
using System.Diagnostics.CodeAnalysis;
[Experimental("CS8600")] public class Preview { public static int Get() => 1; }
public class C {
    public static int Use() {
#pragma warning disable CS8600
        var x = Preview.Get();
#pragma warning restore CS8600
        return Preview.Get() + x;
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "CS8600")
        Assert.Contains("@SuppressDiagnostic(\"CS8600\") let x", output, StringComparison.Ordinal)
    }

    @Fact
    func PragmaRegionAcrossPackages_IsNotReportedAsDropped() {
        let source = `
using System;
namespace A {
  public class Old1 { [Obsolete("x")] public static int M() => 1; }
#pragma warning disable CS0618
  public class U1 { public static int Use() => Old1.M(); }
}
namespace B {
  public class U2 { public static int Use() => A.Old1.M(); }
}
#pragma warning restore CS0618
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{"A", "B"}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.True(diagnostics.All((d Diagnostic) -> !d.IsError), output)
    }

    @Fact
    func PragmaRegionInSecondaryMergedPart_IsNotReportedAsDropped() {
        let first = `public partial class P { public static int Two() => 2; }`
        let second = `
using System;
public class Old1 { [Obsolete("x")] public static int M() => 1; }
#pragma warning disable CS0618
public partial class P { public static int Use() => Old1.M(); }
public class Other { public static int Use() => Old1.M(); }
#pragma warning restore CS0618
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("First.cs", first), ("Second.cs", second)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0204")
        Assert.True(diagnostics.All((d Diagnostic) -> !d.IsError), output)
    }

    // Issue #6641: in the default per-part mode, only the part where the call
    // is bound synthesizes the constructor that carries its suppression.
    @Fact
    func ImplicitBaseConstructor_PartialPartsSynthesizeOneConstructor() {
        let first = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
#pragma warning disable CS0618
public partial class Derived : Base
#pragma warning restore CS0618
{
    public int A() => 1;
}
`
        let second = `public partial class Derived { public int B() => 2; }`
        let (output, translation, diagnostics) = TranslateAndEmitParts(
            [](string, string){("First.cs", first), ("Second.cs", second)},
            []string{},
            true
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: Roslyn does not report an experimental record clone, but
    // gsc does, so the second clone keeps the member from being widened.
    @Fact
    func UnsuppressedRecordClone_PreventsMemberWidening() {
        let (output, translation, _, diagnostics) = TranslateWithImplicitContracts(`
using Contracts;
public class Test {
    public static int Both(CloneTarget value) =>
#pragma warning disable FEATURE103
        (value with { Value = 1 }).Value
#pragma warning restore FEATURE103
        + (value with { Value = 2 }).Value;
}
`)
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count((d Diagnostic) -> d.Id == "FEATURE103") == 2, output)
    }

    // Issue #6665: the initializer moved into the constructor is part of the
    // scope that a widened constructor suppression would cover.
    @Fact
    func MovedFatalInitializer_PreventsConstructorWidening() {
        let source = `
using System;
public class C {
    [Obsolete("warn")] private static int Warn() => 1;
    [Obsolete("fatal", true)] private static int Fatal() => 2;
    public int P { get; } = Fatal();
    public int Q;
    public C() {
        Q =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Id == "GS0204" && d.IsError && d.Message.Contains("'Fatal'", StringComparison.Ordinal)
        )
        Assert.True(diagnostics.Count((d Diagnostic) -> d.Id == "GS0204") == 2, output)
    }

    // Issue #6641: the implicit base call takes the ID that the base
    // constructor's own attribute gives it.
    @Fact
    func ImplicitBaseConstructor_CustomObsoleteIdIsCarried() {
        let source = `
using System;
public class Base { [Obsolete("base", DiagnosticId = "CS0618")] public Base() {} }
#pragma warning disable CS0618
public class Hidden : Base
#pragma warning restore CS0618
{
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Contains("@SuppressDiagnostic(\"CS0618\")", output, StringComparison.Ordinal)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6641: a nested class's suppressed implicit base call belongs to
    // the nested class only, not to the enclosing one.
    @Fact
    func ImplicitBaseConstructor_NestedClassUseStaysOnTheNestedClass() {
        let source = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
public class Outer
{
#pragma warning disable CS0618
    public class Inner : Base { }
#pragma warning restore CS0618
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        // Only Base and Inner have constructors; Outer gets none synthesized.
        Assert.True(output.Split("init()").Length == 3, output)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6641: when a conflicting use removes the type annotation, the
    // implicit base call still gets the constructor annotation.
    @Fact
    func ImplicitBaseConstructor_FallsBackToTheConstructorWhenTheTypeIsUnsafe() {
        let source = `
using System;
public class Base
{
    [Obsolete("base", DiagnosticId = "BASE001")] public Base() {}
    [Obsolete("m", true, DiagnosticId = "BASE001")] public static void M() {}
}
#pragma warning disable BASE001
public class C : Base
{
    public void Use() { Base.M(); }
}
#pragma warning restore BASE001
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Contains("@SuppressDiagnostic(\"BASE001\")", output, StringComparison.Ordinal)
        // Only the obsolete error stays: an error is never suppressed.
        Assert.True(
            diagnostics.Count == 1 && diagnostics[0].Id == "BASE001" && diagnostics[0].IsError,
            output + "\n" + string.Join("\n", diagnostics)
        )
    }

    // Issue #6641: the base constructor is the one Roslyn binds; a normal-form
    // optional overload beats an expanded `params` one declared before it.
    @Fact
    func ImplicitBaseConstructor_UsesTheOverloadRoslynBinds() {
        let source = `
using System;
public class Base
{
    [Obsolete("p", DiagnosticId = "PARAMS001")] public Base(params int[] xs) {}
    [Obsolete("o", DiagnosticId = "OPT001")] public Base(int x = 0) {}
}
#pragma warning disable OPT001
public class C : Base
#pragma warning restore OPT001
{
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Contains("@SuppressDiagnostic(\"OPT001\")", output, StringComparison.Ordinal)
        Assert.True(diagnostics.Count == 0, output + "\n" + string.Join("\n", diagnostics))
    }

    // Issue #6641: Roslyn reports the implicit base call at the start of the
    // declaration, attribute lists included, so a pragma after `[Serializable]`
    // does not suppress it in C#; the G# warning must stay visible too.
    @Fact
    func ImplicitBaseConstructor_PragmaAfterAttributesKeepsTheWarning() {
        let source = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
[Serializable]
#pragma warning disable CS0618
public class C : Base
#pragma warning restore CS0618
{
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
        Assert.True(
            diagnostics.Count == 1 && diagnostics[0].Id == "GS0204",
            output + "\n" + string.Join("\n", diagnostics)
        )
    }

    // Issue #6665: a property use calls the accessor whose attributes it reads.
    @Fact
    func AnnotatedGetter_IsTrackedByThePragma() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class C {
    public static int P { [RequiresUnreferencedCode("p")] get => 1; }
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static int Use() {
#pragma warning disable IL2026
        var x = Marked(); return P
#pragma warning restore IL2026
        + x;
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.Contains("CS2GS-PRAGMA-WIDENED", translation)
        let header = output.Substring(0, output.IndexOf("func Use", StringComparison.Ordinal))
        Assert.EndsWith("@SuppressDiagnostic(\"IL2026\")", header.Substring(0, header.LastIndexOf('\n')).TrimEnd())
    }

    // Issue #6665: each use in a nested call keeps its own emitted ID.
    @Fact
    func NestedObsoleteCalls_KeepBothSuppressionIds() {
        let source = `
using System;
public class C {
    [Obsolete("warning", DiagnosticId = "CS0618")] private static int Warn(int x) => x;
    [Obsolete("message")] private static int Old() => 1;
    public static int Use() =>
#pragma warning disable CS0618
        Warn(Old())
#pragma warning restore CS0618
        + 1;
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6641: an explicit constructor without `base()` still calls the
    // base constructor; its fatal use keeps the constructor unannotated.
    @Fact
    func ExplicitConstructorImplicitBaseError_PreventsConstructorWidening() {
        let source = `
using System;
public class Base { [Obsolete("fatal", true, DiagnosticId = "CS0618")] public Base() {} }
public class C : Base {
    [Obsolete("warn", DiagnosticId = "CS0618")] private static int Warn() => 1;
    public int Q;
    public C() {
        Q =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "CS0618" && d.IsError)
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
    }

    // Issue #6641: the part whose property initializer synthesizes `init()`
    // owns it, so it also carries the other part's implicit base suppression.
    @Fact
    func ImplicitBaseConstructor_SuppressionFollowsTheSynthesizingPart() {
        let first = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
#pragma warning disable CS0618
public partial class Derived : Base
#pragma warning restore CS0618
{
    public int A() => 1;
}
`
        let second = `public partial class Derived { public int P { get; } = 2; }`
        let (output, translation, diagnostics) = TranslateAndEmitParts(
            [](string, string){("First.cs", first), ("Second.cs", second)},
            []string{},
            true
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(output.Split("init()").Length == 3, output)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: `nameof(P)` does not call P's getter.
    @Fact
    func NameofProperty_DoesNotPreventWidening() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class C {
    public static int P { [RequiresUnreferencedCode("p")] get => 1; }
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static string Use() {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        return nameof(P) + x;
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.Contains("CS2GS-PRAGMA-WIDENED", translation)
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: assigning through a ref-returning property calls its getter.
    @Fact
    func RefReturningPropertyAssignment_CallsTheGetter() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class C {
    private static int field;
    public static ref int P { [RequiresUnreferencedCode("p")] get => ref field; }
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static void Use() {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        P = x;
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
    }

    // Issue #6665: a deconstruction target calls the property's setter.
    @Fact
    func DeconstructionTarget_CallsTheSetter() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class C {
    public static int P { get => 0; [RequiresUnreferencedCode("p")] set {} }
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static void Use() {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        int y;
        (P, y) = (x, 1);
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
    }

    // Issue #6641: only a get-only auto-property initializer synthesizes
    // `init()`; a get/set property keeps its own initializer.
    @Fact
    func ImplicitBaseConstructor_OwnerIgnoresPropertiesThatKeepTheirInitializer() {
        let first = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
#pragma warning disable CS0618
public partial class Derived : Base
#pragma warning restore CS0618
{
    public int P { get; set; } = 1;
}
`
        let second = `public partial class Derived { public int Q { get; } = 2; }`
        let (output, translation, diagnostics) = TranslateAndEmitParts(
            [](string, string){("First.cs", first), ("Second.cs", second)},
            []string{},
            true
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "GS0264")
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: a type named through a member access is a use of the type.
    @Fact
    func QualifiedTypeInMemberAccess_IsAUseOfTheType() {
        let source = `
namespace N {
    [System.Diagnostics.CodeAnalysis.Experimental("CS8600")]
    public static class Preview { public static int Get() => 1; }
}
public class C {
    public static int Use() {
#pragma warning disable CS8600
        return N.Preview.Get();
#pragma warning restore CS8600
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.Contains("@SuppressDiagnostic(\"CS8600\")", output, StringComparison.Ordinal)
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: `value[^1]` calls the indexer that the operation names
    // only as a symbol.
    @Fact
    func ImplicitIndexer_IsAUseOfTheIndexer() {
        let source = `
using System;
public class Box {
    public int Length => 1;
    public int this[int i] { [Obsolete("idx", DiagnosticId = "CS0618")] get => i; }
}
public class C {
    public static int Use(Box value) {
#pragma warning disable CS0618
        return value[^1];
#pragma warning restore CS0618
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.True(output.Contains("@SuppressDiagnostic(\"CS0618\"", StringComparison.Ordinal), output + translation)
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: `foreach` calls the pattern-based GetEnumerator, a hidden
    // member selection, so the member is not eligible for widening.
    @Fact
    func ForEachGetEnumerator_MakesTheMemberIneligibleForFallback() {
        let source = `
using System;
using System.Collections.Generic;
public class Bag {
    [Obsolete("enum", DiagnosticId = "CS0618")]
    public List<int>.Enumerator GetEnumerator() => new List<int>().GetEnumerator();
}
public class C {
    public static int Use(Bag bag) {
        var total = 0;
#pragma warning disable CS0618
        foreach (var item in bag) {
#pragma warning restore CS0618
            total += item;
        }
        return total;
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.True(translation.Contains("CS2GS-PRAGMA-DROPPED", StringComparison.Ordinal), output + translation)
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
    }

    // Issue #6641: a type annotation on a part that does not emit the
    // constructor does not reach the implicit base call, so a rejected
    // constructor placement leaves the use uncovered.
    @Fact
    func ImplicitBaseConstructor_RejectedPlacementInOtherPartIsDropped() {
        let first = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
#pragma warning disable CS0618
public partial class Derived : Base {
    public int A() => 1;
}
#pragma warning restore CS0618
`
        let second = `
using System;
public partial class Derived {
    [Obsolete("old")] public static int Old() => 1;
    public int P { get; } = Old();
}
`
        let (output, translation, _) = TranslateAndEmitParts(
            [](string, string){("First.cs", first), ("Second.cs", second)},
            []string{},
            true
        )
        Assert.True(translation.Contains("CS2GS-PRAGMA-DROPPED", StringComparison.Ordinal), output + translation)
    }

    // Issue #6665: an event assignment calls the add or remove accessor.
    @Theory
    @InlineData("+=")
    @InlineData("-=")
    func EventAssignment_CallsTheSelectedAccessor(op string) {
        let source = `
using System;
using System.Diagnostics.CodeAnalysis;
public class C {
    public static event Action E {
        [RequiresUnreferencedCode("a")] add {}
        [RequiresUnreferencedCode("r")] remove {}
    }
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static void Use(Action h) {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        E ` + op + ` h;
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
    }

    // Issue #6665: a list pattern reads Length and, for each element that is
    // not a discard, the indexer; a slice with a subpattern calls Slice.
    @Theory
    @InlineData("[1]", "Length")
    @InlineData("[1]", "Item")
    @InlineData("[1, .. var rest]", "Slice")
    func ListPatternMembers_CarryTheirCustomId(pattern string, member string) {
        let length = if member == "Length" { "[Obsolete(\"x\", DiagnosticId = \"CS0618\")] " } else { "" }
        let item = if member == "Item" { "[Obsolete(\"x\", DiagnosticId = \"CS0618\")] " } else { "" }
        let slice = if member == "Slice" { "[Obsolete(\"x\", DiagnosticId = \"CS0618\")] " } else { "" }
        let source = `
using System;
public class Box {
    public int Length { ` + length + `get => 1; }
    public int this[int i] { ` + item + `get => i; }
    ` + slice + `public Box Slice(int start, int count) => this;
}
public class C {
    public static bool Use(Box box) {
#pragma warning disable CS0618
        return box is ` + pattern + `;
#pragma warning restore CS0618
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.True(output.Contains("@SuppressDiagnostic(\"CS0618\"", StringComparison.Ordinal), output + translation)
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: a list pattern selects Length and the indexer without
    // child operations, so the member is not eligible for widening.
    @Fact
    func ListPattern_MakesTheMemberIneligibleForFallback() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class Box {
    public int Length => 1;
    public int this[int i] { [RequiresUnreferencedCode("i")] get => i; }
}
public class C {
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static bool Use(Box box) {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        return box is [_] && x > 0;
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.True(translation.Contains("CS2GS-PRAGMA-DROPPED", StringComparison.Ordinal), output + translation)
        Assert.DoesNotContain("CS2GS-PRAGMA-WIDENED", translation)
    }

    // Issue #6665: an operation kind whose member targets the inventory does
    // not model (here tuple equality, whose element operators the operation
    // API does not expose) fails closed instead of allowing a widening.
    @Fact
    func UnmodeledOperationKind_FailsClosed() {
        let source = `
using System.Diagnostics.CodeAnalysis;
public class C {
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static bool Use(int y) {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        return (x, 1) == (y, 1);
    }
}
`
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.Contains("CS2GS-PRAGMA-DROPPED", translation)
        Assert.DoesNotContain("@SuppressDiagnostic", output, StringComparison.Ordinal)
    }

    // Issue #6641: the implicit-base inventory of another partial part runs
    // its raw type queries through that part's semantic model.
    @Fact
    func ImplicitBaseConstructor_OtherPartWithFixedStatementIsInventoried() {
        let first = `
using System;
public class Base { [Obsolete("base")] public Base() {} }
#pragma warning disable CS0618
public partial class Derived : Base
#pragma warning restore CS0618
{
    public int A() => 1;
}
`
        let second = `
public partial class Derived {
    public static unsafe void Pin(int[] values) { fixed (int* p = values) { *p = 1; } }
}
`
        let (output, translation, _) = TranslateAndEmitParts(
            [](string, string){("First.cs", first), ("Second.cs", second)},
            []string{},
            true
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(output.Contains("@SuppressDiagnostic(\"GS0204\")", StringComparison.Ordinal), output)
    }

    // Issue #6665: a spread selects GetEnumerator without a child operation,
    // so its member is not eligible for member-wide fallback.
    @Fact
    func Spread_MakesTheMemberIneligibleForFallback() {
        AssertMemberFallbackDropped(`
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
public class Bag : IEnumerable<int> {
    [RequiresUnreferencedCode("e")] public IEnumerator<int> GetEnumerator() => new List<int>().GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}
public class C {
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
    public static List<int> Use(Bag items) {
        var x =
#pragma warning disable IL2026
            Marked()
#pragma warning restore IL2026
            + 1;
        return [..items];
    }
}
`)
    }

    // Issue #6665: foreach selects its element conversion outside the child
    // operations.
    @Fact
    func ForEachElementConversion_MakesTheMemberIneligibleForFallback() {
        AssertMemberFallbackDropped(`
using System;
public class Wrapper {
    [Obsolete("conv", true, DiagnosticId = "CS0618")] public static explicit operator Wrapper(int v) => new Wrapper();
}
public class C {
    [Obsolete("warn", DiagnosticId = "CS0618")] public static int Warn() => 1;
    public static int Use(int[] values) {
        var x =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
        foreach (Wrapper w in values) { }
        return x;
    }
}
`)
    }

    // Issue #6665: a nested deconstruction selects element conversions that
    // only its DeconstructionInfo shows.
    @Fact
    func NestedDeconstructionConversion_MakesTheMemberIneligibleForFallback() {
        AssertMemberFallbackDropped(`
using System;
public class Wrapper {
    [Obsolete("conv", true, DiagnosticId = "CS0618")] public static implicit operator Wrapper(int v) => new Wrapper();
}
public class Pair { public void Deconstruct(out int x, out int y) { x = 1; y = 2; } }
public class Outer { public void Deconstruct(out int x, out Pair p) { x = 0; p = new Pair(); } }
public class C {
    [Obsolete("warn", DiagnosticId = "CS0618")] public static int Warn() => 1;
    public static int Use() {
        Wrapper a;
        Wrapper b;
        int c;
        var x =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
        (a, (b, c)) = new Outer();
        return x + c;
    }
}
`)
    }

    // Issue #6665: an implicitly typed `var` names no type, so an obsolete
    // inferred type is not a use that blocks a safe fallback.
    @Fact
    func ImplicitlyTypedVar_IsNotAUseOfTheInferredType() {
        let source = `
using System;
[Obsolete("s")] public struct Old { }
public class C {
#pragma warning disable CS0618
    public static Old Make() => default;
#pragma warning restore CS0618
    [Obsolete("w")] public static int Warn() => 1;
    public static int Use() {
        var value = Make();
        return
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
    }
}
`
        let (output, translation, diagnostics) = TranslateAndEmit(
            [](string, string){("Program.cs", source)},
            []string{}
        )
        Assert.DoesNotContain("CS2GS-PRAGMA-DROPPED", translation)
        Assert.True(diagnostics.Count == 0, output)
    }

    // Issue #6665: tuple equality selects an element operator that the
    // operation does not expose.
    @Fact
    func TupleEqualityElementOperator_MakesTheMemberIneligibleForFallback() {
        AssertMemberFallbackDropped(`
using System;
public class W {
    [Obsolete("eq", true, DiagnosticId = "CS0618")] public static bool operator ==(W a, W b) => true;
    [Obsolete("ne", true, DiagnosticId = "CS0618")] public static bool operator !=(W a, W b) => false;
    public override bool Equals(object o) => true;
    public override int GetHashCode() => 0;
}
public class C {
    [Obsolete("warn", DiagnosticId = "CS0618")] public static int Warn() => 1;
    public static bool Use(W a, W b) {
        var x =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
        return (a, x) == (b, 1);
    }
}
`)
    }

    // Issue #6665: a user-defined `&&` or `||` also calls `operator false` or
    // `operator true`, which the operation does not expose.
    @Theory
    @InlineData("&&")
    @InlineData("||")
    func UserDefinedConditionalOperator_MakesTheMemberIneligibleForFallback(op string) {
        AssertMemberFallbackDropped(`
using System;
public class B {
    public static B operator &(B a, B b) => a;
    public static B operator |(B a, B b) => a;
    [Obsolete("t", true, DiagnosticId = "CS0618")] public static bool operator true(B b) => true;
    [Obsolete("f", true, DiagnosticId = "CS0618")] public static bool operator false(B b) => false;
}
public class C {
    [Obsolete("warn", DiagnosticId = "CS0618")] public static int Warn() => 1;
    public static B Use(B a, B b) {
        var x =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
        return a OP b;
    }
}
`.Replace("OP", op))
    }

    // Issue #6665: a condition on a type with `operator true` calls it.
    @Fact
    func UserDefinedTrueOperatorCondition_MakesTheMemberIneligibleForFallback() {
        AssertMemberFallbackDropped(`
using System;
public class B {
    [Obsolete("t", true, DiagnosticId = "CS0618")] public static bool operator true(B b) => true;
    [Obsolete("f", true, DiagnosticId = "CS0618")] public static bool operator false(B b) => false;
}
public class C {
    [Obsolete("warn", DiagnosticId = "CS0618")] public static int Warn() => 1;
    public static int Use(B b) {
        var x =
#pragma warning disable CS0618
            Warn()
#pragma warning restore CS0618
            + 1;
        if (b) { return x; }
        return 0;
    }
}
`)
    }

    // Issue #6665: top-level statements have no member to annotate, so they
    // are never eligible for member-wide fallback; a region there is dropped.
    @Fact
    func TopLevelStatements_AreInventoried() {
        AssertMemberFallbackDropped(`
using System;
using System.Diagnostics.CodeAnalysis;
#pragma warning disable IL2026
Console.WriteLine(Api.Marked());
#pragma warning restore IL2026
public static class Api {
    [RequiresUnreferencedCode("m")] public static int Marked() => 2;
}
`)
    }

    private func AssertMemberFallbackDropped(source string) {
        let (output, translation, _) = TranslateAndEmit([](string, string){("Program.cs", source)}, []string{})
        Assert.True(translation.Contains("CS2GS-PRAGMA-DROPPED", StringComparison.Ordinal), output + translation)
        Assert.True(!translation.Contains("CS2GS-PRAGMA-WIDENED", StringComparison.Ordinal), output)
    }

    private func TranslateAndEmit(sources [](string, string), packages []string)(
        string,
        string,
        System.Collections.Generic.List[Diagnostic]
    ) -> TranslateAndEmitParts(sources, packages, false)

    private func TranslateAndEmitParts(sources [](string, string), packages []string, preservePartialParts bool)(
        string,
        string,
        System.Collections.Generic.List[Diagnostic]
    ) {
        let project = CSharpProjectLoader.LoadInMemory(sources)
        let printed = System.Collections.Generic.List[string]()
        let translation = System.Collections.Generic.List[string]()
        let filters = System.Collections.Generic.List[string?]()
        if packages.Length == 0 {
            filters.Add(nil)
        }
        for filter in packages {
            filters.Add(filter)
        }
        for filter in filters {
            let translator = if filter == nil {
                CSharpToGSharpTranslator(preservePartialParts: preservePartialParts)
            } else {
                CSharpToGSharpTranslator(packageFilter: filter, includeGlobalNamespace: filter == packages[0])
            }
            for document in project.Documents {
                let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
                printed.Add(GSharpPrinter.Print(translator.TranslateDocument(document, context)))
                translation.AddRange(context.Diagnostics.Select((d TranslationDiagnostic) -> d.DiagnosticId ?? ""))
            }
        }
        let compilation = GCompilation(printed.Select((p string) -> SyntaxTree.Parse(SourceText.From(p))).ToArray()){
            IsLibrary = true
        }
        using let stream = MemoryStream()
        let diagnostics = compilation.Emit(stream).Diagnostics.ToList()
        let output = string.Join("\n", printed) +
            "\n" +
            string.Join("\n", diagnostics.Select((d Diagnostic) -> d.ToString()))
        return (output, string.Join(" ", translation), diagnostics)
    }
}
