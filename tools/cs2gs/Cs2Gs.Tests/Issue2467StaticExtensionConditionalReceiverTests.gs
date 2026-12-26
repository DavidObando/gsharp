// <copyright file="Issue2467StaticExtensionConditionalReceiverTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import GSourceText = GSharp.Core.CodeAnalysis.Text.SourceText
import GSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Text
import Xunit

open class Issue2467StaticExtensionConditionalReceiverTests {
    @Fact
    func QualifiedAndBareStaticCalls_ParenthesizeConditionalAccessReceiver() {
        let printed = TranslateAndValidate(`#nullable enable
namespace Demo;

public sealed class Box
{
    public string? Value { get; set; }
}

public static class Ext
{
    public static bool Matches(this string? value, string expected) => value == expected;

    public static bool Bare(Box? box, string expected) => Matches(box?.Value, expected);
}

public sealed class C
{
    public bool Qualified(Box? box, string expected) => Ext.Matches(box?.Value, expected);
}`)
        Assert.Equal(2, CountOccurrences(printed, "(box?.Value).Matches(expected)"))
        Assert.DoesNotContain("box?.Value.Matches(expected)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Ext.Matches", printed, StringComparison.Ordinal)
    }

    @Fact
    func ComplexFirstArguments_AreGroupedBeforeReceiverCall() {
        let printed = TranslateAndValidate(`#nullable enable
using System.Threading.Tasks;
namespace Demo;

public static class Ext
{
    public static int Size(this string? value) => value?.Length ?? -1;
}

public sealed class C
{
    private Task<string?> GetAsync() => Task.FromResult<string?>(null);

    public int Coalesce(string? left, string right) => Ext.Size(left ?? right);
    public int Conditional(bool pickLeft, string? left, string? right) => Ext.Size(pickLeft ? left : right);
    public int Cast(object value) => Ext.Size((string?)value);
    public async Task<int> Awaited() => Ext.Size(await GetAsync());
}`)
        Assert.Contains("(left ?? right).Size()", printed, StringComparison.Ordinal)
        Assert.Contains("(if pickLeft { left } else { right }).Size()", printed, StringComparison.Ordinal)
        Assert.Contains("(cast[string?](value)).Size()", printed, StringComparison.Ordinal)
        Assert.Contains("(await GetAsync()).Size()", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("value as string", printed, StringComparison.Ordinal)
    }

    @Fact
    func GenericOverloadAndArgumentShapes_KeepResolvedCallIdentity() {
        let printed = TranslateAndValidate(`#nullable enable
namespace Demo;

public sealed class Box
{
    public string? Value { get; set; }
}

public static class Ext
{
    public static T Pick<T>(this T value, T fallback = default!) => value is null ? fallback : value;
    public static string Pick(this string? value, string fallback) => value ?? fallback;
    public static void Flow(this string? value, ref int x, out int y, in int z)
    {
        x++;
        y = z;
    }

    public static string Join(this string? value, string separator = ":", params string[] rest) =>
        value + separator + string.Join(separator, rest);
}

public sealed class C
{
    public string Generic(Box? box) => Ext.Pick<string?>(box?.Value, "fallback")!;
    public string Overload(Box? box) => Ext.Pick(box?.Value, "fallback");

    public void RefKinds(Box? box, ref int x, out int y, in int z) =>
        Ext.Flow(box?.Value, ref x, out y, in z);

    public string Defaults(Box? box) => Ext.Join(box?.Value);
    public string Params(Box? box) => Ext.Join(box?.Value, "-", "a", "b");
}`, "G# currently rejects nil as the default for an unconstrained generic optional parameter.")
        Assert.Contains("(box?.Value).Pick[string?](\"fallback\")", printed, StringComparison.Ordinal)
        Assert.Contains("(box?.Value).Pick(\"fallback\")", printed, StringComparison.Ordinal)
        // Issue #3501: an explicit C# `in` argument keeps its keyword (since
        // #4400 gsc would also accept it without one, as C# does).
        Assert.Contains("(box?.Value).Flow(&x, out y, in z)", printed, StringComparison.Ordinal)
        Assert.Contains("(box?.Value).Join()", printed, StringComparison.Ordinal)
        Assert.Contains("(box?.Value).Join(\"-\", \"a\", \"b\")", printed, StringComparison.Ordinal)
    }

    @Fact
    func SourceReceiverSyntax_RemainsSourceReceiverSyntax() {
        let printed = TranslateAndValidate(`#nullable enable
namespace Demo;

public sealed class Box
{
    public string? Value { get; set; }
}

public static class Ext
{
    public static bool Matches(this string? value, string expected) => value == expected;
}

public static class Ordinary
{
    public static bool Matches(string? value, string expected) => value == expected;
}

public sealed class C
{
    public bool Direct(string value) => value.Matches("x");
    public bool? Conditional(Box? box) => box?.Value.Matches("x");
    public bool NonExtension(Box? box) => Ordinary.Matches(box?.Value, "x");
}`)
        Assert.Contains("value.Matches(\"x\")", printed, StringComparison.Ordinal)
        Assert.Contains("box?.Value.Matches(\"x\")", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("(box?.Value).Matches(\"x\")", printed, StringComparison.Ordinal)
        Assert.Contains("Ordinary.Matches(box?.Value, \"x\")", printed, StringComparison.Ordinal)
    }

    @Fact
    func NullAndNonNullPaths_PreserveCallsResultsAndEvaluationOrderAtRuntime() {
        let printed = TranslateAndValidate(`#nullable enable
using System;
namespace Demo;

public sealed class Box
{
    public string? Value { get; set; }
}

public static class Ext
{
    public static string Log = "";

    public static bool Matches(this string? value, string expected)
    {
        Log += "M";
        return value == expected;
    }

    public static int? LengthOrNull(this string? value)
    {
        Log += "N";
        return value?.Length;
    }

    public static void Touch(this string? value)
    {
        Log += value is null ? "V0" : "V1";
    }

    public static string Combine(this string? value, string suffix)
    {
        Log += "B";
        return (value ?? "nil") + suffix;
    }

    public static bool Bare(Box? box, string expected) => Matches(box?.Value, expected);
}

public static class C
{
    private static string? Receiver(Box? box)
    {
        Ext.Log += "R";
        return box?.Value;
    }

    private static string Argument()
    {
        Ext.Log += "A";
        return "!";
    }

    public static void Run()
    {
        Box? absent = null;
        var present = new Box { Value = "x" };

        Console.WriteLine(Ext.Matches(absent?.Value, "x"));
        Console.WriteLine(Ext.Matches(present?.Value, "x"));
        Console.WriteLine(Ext.Bare(absent, "x"));
        Console.WriteLine(Ext.LengthOrNull(absent?.Value) is null);
        Ext.Touch(absent?.Value);
        Ext.Touch(present?.Value);
        Console.WriteLine(Ext.Combine(Receiver(absent), Argument()));
        Console.WriteLine(Ext.Log);
    }
}`)
        Assert.Contains("(absent?.Value).Matches(\"x\")", printed, StringComparison.Ordinal)
        Assert.Contains("(present?.Value).Matches(\"x\")", printed, StringComparison.Ordinal)
        Assert.Contains("(absent?.Value).LengthOrNull()", printed, StringComparison.Ordinal)
        Assert.Contains("(absent?.Value).Touch()", printed, StringComparison.Ordinal)
        let output = CompileAndRun(printed, "C.Run()")
        Assert.Equal(
            "False${Environment.NewLine}True${Environment.NewLine}False${Environment.NewLine}True${Environment.NewLine}nil!${Environment.NewLine}MMMNV0V1RAB${Environment.NewLine}",
            output.ReplaceLineEndings(Environment.NewLine)
        )
    }

    @Fact
    func Issue6308_StaticAndBareBinaryReceivers_PreserveParenthesesTypeArgumentsAndParity() {
        const source = `#nullable enable
public static class Use
{
    public static T[] Pack<T>(this T value) { return new[] { value }; }

    public static int StaticForm(string p)
    {
        string?[] xs = Use.Pack(p + "s");
        return xs.Length;
    }

    public static int BareForm(string p)
    {
        string?[] xs = Pack(p + "b");
        return xs.Length;
    }

    public static string StaticAndBareValues(string p)
    {
        string?[] a = Use.Pack(p + "s");
        string?[] b = Pack(p + "b");
        string?[] plain = Use.Pack(p);
        string?[] barePlain = Pack(p);
        string first = a[0] + "|" + b[0] + "|" + plain[0] + "|" + barePlain[0];
        a[0] = null;
        b[0] = null;
        return first + "|" + (a[0] is null) + "|" + (b[0] is null);
    }
}`
        let printed = TranslateAndValidate(source)
        Assert.Contains("let xs = (p + \"s\").Pack[string?]()", printed, StringComparison.Ordinal)
        Assert.Contains("let xs = (p + \"b\").Pack[string?]()", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("p + \"s\".Pack", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("p + \"b\".Pack", printed, StringComparison.Ordinal)
        // Positive controls: simple identifier receivers stay unparenthesized.
        Assert.Contains("let plain = p.Pack[string?]()", printed, StringComparison.Ordinal)
        Assert.Contains("let barePlain = p.Pack[string?]()", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("(p).Pack", printed, StringComparison.Ordinal)

        AssertNativeCSharpParityAndIlVerify(
            "Issue6308Binary",
            source,
            printed,
            []string{"StaticForm", "1", "BareForm", "1", "StaticAndBareValues", "ab" + "s|abb|ab|ab|True|True"}
        )
    }

    @Fact
    func Issue6308_LowPrecedenceStaticAndBareReceivers_PreserveGroupingOnceEvaluationAndParity() {
        const source = `#nullable enable
using System;

public record Pair(int Value);

public sealed class UnaryBox
{
    public string? Text { get; }
    public UnaryBox(string? text) { Text = text; }
    public static string? operator !(UnaryBox box) => box.Text;
}

public static class Use
{
    private static string _log = "";

    private static string Step(string tag)
    {
        _log += tag;
        return tag;
    }

    public static T[] Pack<T>(this T value) { return new[] { value }; }
    public static int NonNullLen(this string value) { return value.Length; }

    public static string LowPrecedenceShapes(string p)
    {
        int n = 5;
        bool flag = false;
        object obj = p;
        object boxed = 7;
        string slot = "";
        Pair pair = new Pair(1);
        UnaryBox ubox = new UnaryBox(p + "u");

        int[] neg = Use.Pack(-n);
        int[] bareNeg = Pack(-n);
        bool[] inv = Use.Pack(!flag);
        int[] bits = Pack(~n);
        int[] sum = Use.Pack(n + 2);
        string?[] asStr = Use.Pack(obj as string);
        bool[] isStr = Use.Pack(obj is string);
        bool[] isNum = Pack(boxed is int or long);
        string[] assigned = Use.Pack(slot = p + "!");
        Func<int, int>[] exprLambda = Use.Pack((int x) => x + 1);
        Func<int, int>[] blockLambda = Pack((int x) => { return x * 2; });
        Pair[] updated = Use.Pack(pair with { Value = 9 });
        int[] preInc = Use.Pack(++n);
        string[][] freshArray = Use.Pack(new string[2]);
        string[] switched = Pack(n switch { 6 => "six", _ => "other" });
        string?[] condStatic = Use.Pack(ubox?.Text);
        string?[] condBare = Pack(ubox?.Text);
#pragma warning disable CS8604
        int unaryAsserted = Use.NonNullLen(!ubox);
#pragma warning restore CS8604

        return $"{neg[0]},{bareNeg[0]},{inv[0]},{bits[0]},{sum[0]},{asStr[0]},{isStr[0]},{isNum[0]},{assigned[0]},{slot},{exprLambda[0](3)},{blockLambda[0](3)},{updated[0].Value},{preInc[0]},{n},{freshArray[0].Length},{switched[0]},{condStatic[0]},{condBare[0]},{unaryAsserted}";
    }

    public static string SingleEvaluation(string p)
    {
        _log = "";
        int counter = 10;
        string slot = "";
        string[] a = Use.Pack(Step("A") + Step("B"));
        string[] b = Pack(Step("C") + Step("D"));
        int[] c = Use.Pack(++counter);
        string[] d = Pack(slot = Step("E"));
        return $"{a[0]}|{b[0]}|{c[0]}|{counter}|{d[0]}|{slot}|{_log}";
    }
}`
        let printed = TranslateAndValidate(source)
        Assert.Contains("(-n).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(!flag).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(~n).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(n + 2).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(obj as string).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(obj is string).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(boxed is int32 || boxed is int64).Pack()", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("((boxed is int32 || boxed is int64)).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(slot = p + \"!\").Pack()", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("((slot = p + \"!\")).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("((x int32) -> x + 1).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(pair with { Value = 9 }).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(n += 1).Pack()", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("((n += 1)).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("([2]string).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(switch n {", printed, StringComparison.Ordinal)
        Assert.Contains("(ubox?.Text).Pack()", printed, StringComparison.Ordinal)
        Assert.Contains("(!ubox)!!.NonNullLen()", printed, StringComparison.Ordinal)

        AssertNativeCSharpParityAndIlVerify(
            "Issue6308Shapes",
            source,
            printed,
            []string{
                "LowPrecedenceShapes",
                "-5,-5,True,-6,7,ab,True,True,ab!,ab!,4,6,9,6,6,2,six,abu,abu,3",
                "SingleEvaluation",
                "AB|CD|11|11|E|E|ABCDE"
            }
        )
    }

    shared {
        private func CountOccurrences(text string, value string) int32 {
            var count = 0
            var start = 0
            while (start = text.IndexOf(value, start, StringComparison.Ordinal)) >= 0 {
                count++
                start += value.Length
            }
            return count
        }

        private func TranslateAndValidate(source string, roundTripOnlyReason string? = nil) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
            )
            let printed = GSharpPrinter.Print(unit)
            let result RoundTripResult? = if roundTripOnlyReason == nil {
                TranslationTestValidation.AssertBinds(printed)
            } else {
                TranslationTestValidation.ValidateRoundTripOnly(printed, roundTripOnlyReason)
            }
            Assert.True(
                result!!.Success,
                "Translated G# must round-trip. Errors:\n" + string.Join("\n", result!!.Errors) + `

Printed:
` + printed
            )
            return printed
        }

        private func CompileAndRun(printed string, callExpression string) string {
            let compiler string? = FindCompiler()
            Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
            let workDir = Path.Combine(AppContext.BaseDirectory, "issue-2467-e2e", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(workDir)
            let gsPath = Path.Combine(workDir, "Snippet.gs")
            let dllPath = Path.Combine(workDir, "Snippet.dll")
            File.WriteAllText(gsPath, printed + Environment.NewLine + callExpression + Environment.NewLine)
            let (compileExit, compileOutput) = RunDotnet("\"$compiler\" /target:exe /out:\"$dllPath\" \"$gsPath\"")
            Assert.True(
                compileExit == 0 && !compileOutput.Contains("error", StringComparison.OrdinalIgnoreCase),
                "gsc must compile the translated snippet. Output:\n" + compileOutput + `

Translated G#:
` + printed
            )
            let (runExit, output) = RunDotnet("\"$dllPath\"")
            Assert.True(runExit == 0, "Translated snippet must run successfully. Output:\n" + output)
            return output
        }

        private func RunDotnet(arguments string)(Exit int32, Output string) {
            let startInfo = ProcessStartInfo("dotnet", arguments){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let process Process? = Process.Start(startInfo)
            let output = StringBuilder()
            output.Append(process!!.StandardOutput.ReadToEnd())
            output.Append(process!!.StandardError.ReadToEnd())
            process!!.WaitForExit()
            return (process!!.ExitCode, output.ToString())
        }

        private func AssertNativeCSharpParityAndIlVerify(
            name string,
            source string,
            printed string,
            expectations []string
        ) {
            let workDir = Path.Combine(
                AppContext.BaseDirectory,
                "issue-6308-parity",
                name + "-" + Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(workDir)
            try {
                let tree = CSharpSyntaxTree.ParseText(
                    source,
                    CSharpParseOptions(LanguageVersion.Latest),
                    path: "Snippet.cs"
                )
                let csharpCompilation = CSharpCompilation.Create(
                    "Native" + name,
                    []SyntaxTree{tree},
                    CSharpProjectLoader.RuntimeReferences(),
                    CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                        NullableContextOptions.Enable
                    )
                )
                let oraclePath = Path.Combine(workDir, "Native" + name + ".dll")
                let oracleEmit = csharpCompilation.Emit(oraclePath)
                Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))

                let gsharpPath = Path.Combine(workDir, "Translated" + name + ".dll")
                using let resolver = ReferenceResolver.WithReferences(Array.Empty[string]())
                let gsharpCompilation = GCompilation(
                    resolver,
                    []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(printed))}
                )
                gsharpCompilation.IsLibrary = true
                {
                    using let peStream = File.Create(gsharpPath)
                    let emit = gsharpCompilation.Emit(
                        peStream,
                        pdbStream: nil,
                        refStream: nil,
                        assemblyName: "Translated" + name
                    )
                    using let diagnostics = StringWriter()
                    GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(diagnostics, emit.Diagnostics)
                    Assert.True(emit.Success && emit.Diagnostics.IsEmpty, printed + "\n" + diagnostics.ToString())
                }

                let verification = IlVerifyRunner().Verify(gsharpPath, Array.Empty[string]())
                Assert.True(verification.Status == IlVerifyStatus.Passed, verification.Output)
                Assert.Empty(verification.Errors)

                let oracle = EmittedFixture.Load(oraclePath)
                let translated = EmittedFixture.Load(gsharpPath)
                for var i = 0; i < expectations.Length; i += 2 {
                    let methodName = expectations[i]
                    let expectedValue = expectations[i + 1]
                    let nativeResult = InvokeUseMethod(oracle, methodName)
                    let translatedResult = InvokeUseMethod(translated, methodName)
                    Assert.Equal(expectedValue, nativeResult)
                    Assert.Equal(nativeResult, translatedResult)
                }
            } finally {
                try {
                    Directory.Delete(workDir, recursive: true)
                } catch (IOException) {
                    /* The test result does not depend on removing its build output. */
                } catch (UnauthorizedAccessException) {
                    /* Keep the test result if permissions prevent removing its files. */
                }
            }
        }

        private func InvokeUseMethod(assembly Assembly, methodName string) string {
            let useType = assembly.GetTypes().Single((type Type) -> type.Name == "Use")
            let value = useType.GetMethod(methodName)!!.Invoke(nil, []object? {"ab"})
            return value?.ToString() ?? "null"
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
}
