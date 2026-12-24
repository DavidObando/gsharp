// <copyright file="Issue6762PropertyRefAndAccessorAttributeTranslationTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #6762: a write through a static ref-returning property (`P = x`)
/// must store through the returned reference. Issue #6763: an accessor
/// attribute that every accessor carries is kept as `@method:` so trim and
/// AOT feedback survives; a one-sided accessor attribute is still reported.
open class Issue6762PropertyRefAndAccessorAttributeTranslationTests {
    @Fact
    func StaticRefProperty_WriteThroughProperty_CompilesAndStores() {
        let printed = TranslateUnit(`
public class C {
    private static int s_value;
    public static ref int P { get => ref s_value; }
    public static int Use(int x) { P = x; C.P += 1; return s_value; }
}
`, out _)
        Assert.Contains("return ref s_value", printed, StringComparison.Ordinal)
        Assert.Equal("6", CompileAndRun(printed, "Console.WriteLine(C.Use(5))").Trim())
    }

    @Fact
    func AccessorAttributeOnEveryAccessor_IsKeptOnTheAccessors() {
        let printed = TranslateUnit(`
using System.Diagnostics.CodeAnalysis;
public class C {
    public static int R { [RequiresUnreferencedCode("r")] get => 1; }
    public int this[int i] { [RequiresDynamicCode("d")] get => i; [RequiresDynamicCode("d")] set {} }
}
`, out var context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.AccessorAttributeDroppedDiagnosticId
        )
        let output = CompileAndRun(printed, `
import System.Reflection
for m in typeof(C).GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.Instance | BindingFlags.DeclaredOnly).OrderBy((m MethodInfo) -> m.Name) {
    for a in m.GetCustomAttributesData() {
        Console.WriteLine("${m.Name}:${a.AttributeType.Name}")
    }
}
`)
        Assert.Equal(
            "get_Item:RequiresDynamicCodeAttribute\nget_R:RequiresUnreferencedCodeAttribute\nset_Item:RequiresDynamicCodeAttribute",
            output.Trim().ReplaceLineEndings("\n")
        )
    }

    @Fact
    func AccessorAttributeOnOneOfTwoAccessors_IsReported() {
        let printed = TranslateUnit(`
using System.Diagnostics.CodeAnalysis;
public class C {
    public static int P { get => 0; [RequiresUnreferencedCode("p")] set {} }
}
`, out var context)
        Assert.DoesNotContain("@method", printed, StringComparison.Ordinal)
        Assert.Single(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.AccessorAttributeDroppedDiagnosticId
        )
    }

    @Fact
    func RepeatedAccessorAttributeOnEveryAccessor_KeepsEachOccurrence() {
        let printed = TranslateUnit(`
using System;
[AttributeUsage(AttributeTargets.Method, AllowMultiple = true)]
public sealed class TagAttribute : Attribute { public TagAttribute(string s) {} }
public class C {
    public int this[int i] { [Tag("a")][Tag("a")] get => i; [Tag("a"), Tag("a")] set {} }
}
`, out var context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.AccessorAttributeDroppedDiagnosticId
        )
        let output = CompileAndRun(printed, `
for name in []string{"get_Item", "set_Item"} {
    Console.WriteLine("${name}:${typeof(C).GetMethod(name)!!.GetCustomAttributes(typeof(TagAttribute), false).Length}")
}
`)
        Assert.Equal("get_Item:2\nset_Item:2", output.Trim().ReplaceLineEndings("\n"))
    }

    @Fact
    func AccessorAttributesSpelledDifferently_AreTheSameAttribute() {
        let printed = TranslateUnit(`
using System;
using T = N.TagAttribute;
namespace N {
    [AttributeUsage(AttributeTargets.Method, AllowMultiple = true)]
    public sealed class TagAttribute : Attribute { public TagAttribute(string s) {} }
    public class C {
        public int this[int i] { [Tag( "a" )][T("a")] get => i; [N.Tag("a")][Tag(s: "a")] set {} }
    }
}
`, out var context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.AccessorAttributeDroppedDiagnosticId
        )
        let output = CompileAndRun(printed, `import N
for name in []string{"get_Item", "set_Item"} {
    Console.WriteLine("${name}:${typeof(C).GetMethod(name)!!.GetCustomAttributes(typeof(TagAttribute), false).Length}")
}
`)
        Assert.Equal("get_Item:2\nset_Item:2", output.Trim().ReplaceLineEndings("\n"))
    }

    @Fact
    func AccessorAttributeNamedArgumentsInDifferentOrder_AreTheSameAttribute() {
        let printed = TranslateUnit(`
using System;
[AttributeUsage(AttributeTargets.Method)]
public sealed class TagAttribute : Attribute { public int A { get; set; } public int B { get; set; } }
public class C {
    public int this[int i] { [Tag(A = 1, B = 2)] get => i; [Tag(B = 2, A = 1)] set {} }
}
`, out var context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.AccessorAttributeDroppedDiagnosticId
        )
        let output = CompileAndRun(printed, `
for name in []string{"get_Item", "set_Item"} {
    let tag = cast[TagAttribute](typeof(C).GetMethod(name)!!.GetCustomAttributes(typeof(TagAttribute), false).Single())
    Console.WriteLine("${name}:${tag.A}${tag.B}")
}
`)
        Assert.Equal("get_Item:12\nset_Item:12", output.Trim().ReplaceLineEndings("\n"))
    }

    // `1` and `1L` print alike; only the common `Int64` occurrence is shared, so the setter keeps `Int64` values
    // and the getter's `Int32` occurrence is reported.
    @Fact
    func AccessorAttributeConstantsOfDifferentTypes_AreDifferentAttributes() {
        let printed = TranslateUnit(`
using System;
[AttributeUsage(AttributeTargets.Method, AllowMultiple = true)]
public sealed class NamedTag : Attribute { public object N { get; set; } }
[AttributeUsage(AttributeTargets.Method, AllowMultiple = true)]
public sealed class PosTag : Attribute { public PosTag(object v) { V = v; } public object V { get; } }
[AttributeUsage(AttributeTargets.Method, AllowMultiple = true)]
public sealed class ArrTag : Attribute { public ArrTag(object[] vs) { Vs = vs; } public object[] Vs { get; } }
public class C {
    public int this[int i] {
        [NamedTag(N = 1)][NamedTag(N = 1L)][PosTag(1)][PosTag(1L)][ArrTag(new object[] { 1 })][ArrTag(new object[] { 1L })]
        get => i;
        [NamedTag(N = 1L)][PosTag(1L)][ArrTag(new object[] { 1L })]
        set {}
    }
}
`, out var context)
        Assert.Equal(
            3,
            context.Diagnostics.Count(
                (
                    d TranslationDiagnostic
                ) -> d.DiagnosticId == CSharpToGSharpTranslator.AccessorAttributeDroppedDiagnosticId
            )
        )
        let output = CompileAndRun(printed, `import System.Collections.Generic
for name in []string{"get_Item", "set_Item"} {
    let parts = List[string]()
    for attribute in typeof(C).GetMethod(name)!!.GetCustomAttributes(false) {
        if attribute is NamedTag named {
            parts.Add("N:${named.N?.GetType()?.Name}")
        }
        if attribute is PosTag positional {
            parts.Add("P:${positional.V?.GetType()?.Name}")
        }
        if attribute is ArrTag array {
            parts.Add("A:${array.Vs?[0]?.GetType()?.Name}")
        }
    }
    parts.Sort(StringComparer.Ordinal)
    Console.WriteLine("${name}:${String.Join(",", parts)}")
}
`)
        Assert.Equal(
            "get_Item:A:Int64,N:Int64,P:Int64\nset_Item:A:Int64,N:Int64,P:Int64",
            output.Trim().ReplaceLineEndings("\n")
        )
    }

    // Issue #6762: a field write through an unqualified static ref getter stores through the reference.
    @Fact
    func StaticRefPropertyReceiver_FieldWrite_StoresThroughProperty() {
        let printed = TranslateUnit(`
public struct S { public int X; }
public class C {
    private static S s_value;
    public static ref S P { get => ref s_value; }
    public static int Use() { P.X = 5; return s_value.X; }
}
`, out _)
        Assert.Equal("5", CompileAndRun(printed, "Console.WriteLine(C.Use())").Trim())
    }

    @Fact
    func ExpressionBodiedPropertyAndIndexer_WithAttributes_Translate() {
        let printed = TranslateUnit(`
using System;
public class C {
    [Obsolete("p")] public int P => 1;
    [Obsolete("i")] public int this[int i] => i;
}
`, out _)
        Assert.Contains("@Obsolete", printed, StringComparison.Ordinal)
    }

    private func TranslateUnit(source string, out context TranslationContext) string {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
        Assert.True(
            project.BoundWithoutErrors,
            "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
        )
        let document = Assert.Single(project.Documents)
        context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let result RoundTripResult? = TranslationTestValidation.AssertBinds(printed)
        Assert.True(
            result!!.Success,
            "Translated G# must bind. Errors:\n" + string.Join("\n", result!!.Errors) + "\n\n" + printed
        )
        return printed
    }

    private func CompileAndRun(printed string, trailer string) string {
        let compiler string? = FindCompiler()
        Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6762-e2e", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let gsPath = Path.Combine(workDir, "Snippet.gs")
            let mainPath = Path.Combine(workDir, "Main.gs")
            let dllPath = Path.Combine(workDir, "Snippet.dll")
            File.WriteAllText(gsPath, printed)
            File.WriteAllText(mainPath, "import System\nimport System.Linq\n" + trailer)
            let (compileExit, compileOutput) = RunDotnet(compiler, "/target:exe", "/out:$dllPath", gsPath, mainPath)
            Assert.True(
                compileExit == 0 && !compileOutput.Contains("error", StringComparison.OrdinalIgnoreCase),
                "gsc must compile the translated snippet. Output:\n" + compileOutput + "\n\n" + printed
            )
            let (runExit, runOutput) = RunDotnet(dllPath)
            Assert.True(runExit == 0, "Translated snippet must run. Output:\n" + runOutput)
            return runOutput
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    private func RunDotnet(arguments ...string?)(Exit int32, Output string) {
        let startInfo = ProcessStartInfo("dotnet"){
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        }
        for argument in arguments {
            startInfo.ArgumentList.Add(argument)
        }
        using let process Process? = Process.Start(startInfo)
        let output = StringBuilder()
        output.Append(process!!.StandardOutput.ReadToEnd())
        output.Append(process!!.StandardError.ReadToEnd())
        process!!.WaitForExit()
        return (process!!.ExitCode, output.ToString())
    }

    private func FindCompiler() string? {
        var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
        while directory != nil {
            for configuration in[]string{"Release", "Debug"} {
                let candidate = Path.Combine(directory.FullName, "out", "bin", configuration, "Compiler", "gsc.dll")
                if File.Exists(candidate) {
                    return candidate
                }
            }
            directory = directory.Parent
        }
        return nil
    }
}
