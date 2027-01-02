// <copyright file="Issue2005EnumTopBitValueTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import System.Text
import Xunit

/// Issue #2005: (cref:CSharpToGSharpTranslator.VisitEnumDeclaration)
/// reinterprets each member's constant bits via `ToEnumBitPattern` (a
/// `ulong`) and then range-checked it as a signed `long` against
/// `int.MinValue`/`int.MaxValue`. For an unsigned underlying type's
/// top-bit-set value (e.g. `enum X : uint { High = 1u << 31 }`), the
/// bit pattern (`2147483648UL`) is a POSITIVE `long` above
/// `int.MaxValue`, even though its low 32 bits are the perfectly valid
/// (negative) int32 bit pattern `int.MinValue` — so the check incorrectly
/// dropped the member's value (with an Info diagnostic) instead of
/// reinterpreting it. This is distinct from issue #1912 (fixed): that issue
/// covers the binder's own G# constant-folding; this one is cs2gs's C#→G#
/// value-printing side.
///
/// Fix: reinterpret the low 32 bits of the bit pattern directly as an int32
/// bit pattern (`unchecked((int)(uint)bits)`) for every underlying type
/// whose width is <= 32 bits (byte/sbyte/short/ushort/int/uint —
/// always representable this way), and only fall back to the drop+diagnostic
/// path for a genuine 64-bit (`long`/`ulong`) value whose high 32
/// bits aren't the sign-extension of its low 32 bits (i.e. truly has no int32
/// spelling).
///
/// Every claim here is verified by actually compiling the translated G# with
/// the real `gsc` and running it, so a value that merely LOOKS right in
/// the printed text (but binds/emits wrong) cannot slip through.
open class Issue2005EnumTopBitValueTranslationTests {
    @Fact
    func UintTopBitValue_SurvivesTranslationAndMatchesCSharpBitPatternAtRuntime() {
        const Source = `
using System;

namespace Demo
{
    public enum Flags32 : uint { Small = 1, High = 1u << 31 }

    public static class C
    {
        public static void Run()
        {
            var value = Flags32.High;
            Console.WriteLine(unchecked((int)(uint)value).ToString());
            Console.WriteLine(checked((long)value));
            Console.WriteLine(checked((ulong)value));
            Console.WriteLine(checked((long)Flags32.Small));
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        Assert.Contains("High = -2147483648", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("dropped", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("uint32(Flags32.Small)", printed, StringComparison.Ordinal)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal("-2147483648\n2147483648\n2147483648\n1", stdout.Replace("\r\n", "\n").Trim())
    }

    @Fact
    func UintEnumCasts_OnMembersAndNullables_KeepTheCSharpValue() {
        const Source = `
using System;

namespace Demo
{
    public enum U : uint { High = 4000000000U }

    public static class C
    {
        private const long Stored = (long)U.High;

        private static long Default(long value = (long)U.High) => value;

        public static void Run()
        {
            U? some = U.High;
            U? none = null;
            Console.WriteLine((long)U.High);
            Console.WriteLine(Stored);
            Console.WriteLine(Default());
            Console.WriteLine((long?)some);
            Console.WriteLine(((long?)none).HasValue);
            Console.WriteLine((double)U.High);
            Console.WriteLine(unchecked((int)U.High));
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal(
            "4000000000\n4000000000\n4000000000\n4000000000\nFalse\n4000000000\n-294967296",
            stdout.Replace("\r\n", "\n").Trim()
        )
    }

    /// Issue #7381: a checked cast to a `uint` enum accepts the C# uint range, and
    /// throws outside it.
    @Fact
    func CheckedCastToUintEnum_AcceptsTheUintRangeAndThrowsOutsideIt() {
        const Source = `
using System;

namespace Demo
{
    public enum U : uint { One = 1, High = 4000000000U }
    public enum Other : uint { High = 4000000000U }
    public enum Signed { Negative = -1, Positive = 1 }

    public static class C
    {
        private const U Stored = checked((U)4000000000L);

        private static void Show(Func<U> producer)
        {
            try { Console.WriteLine(unchecked((long)(uint)producer())); }
            catch (OverflowException) { Console.WriteLine("overflow"); }
        }

        public static void Run()
        {
            long large = 4000000000L;
            uint unsigned = 4000000000U;
            double real = 4000000000d;
            ulong tooLarge = 5000000000UL;
            int negative = -1;
            Signed signed = Signed.Negative;
            long? some = large;
            long? none = null;
            Show(() => checked((U)4000000000L));
            Show(() => Stored);
            Show(() => checked((U)large));
            Show(() => checked((U)unsigned));
            Show(() => checked((U)real));
            Show(() => checked((U)Other.High));
            Show(() => checked((U)Signed.Positive));
            Show(() => checked((U)1));
            Show(() => checked((U)tooLarge));
            Show(() => checked((U)negative));
            Show(() => checked((U)signed));
            object boxed = U.High;
            Show(() => checked((U)boxed));
            System.Linq.Expressions.Expression<Func<int, U>> tree = x => checked((U)x);
            Show(() => tree.Compile()(1));
            Show(() => tree.Compile()(-1));
            System.Linq.Expressions.Expression<Func<long, U?>> toNullable = x => checked((U?)x);
            Show(() => toNullable.Compile()(4000000000L).Value);
            Show(() => toNullable.Compile()(-1L).Value);
            checked
            {
                U? lifted = (U?)some;
                U? empty = (U?)none;
                Console.WriteLine(unchecked((long)(uint)lifted.Value));
                Console.WriteLine(empty.HasValue);
                Console.WriteLine(unchecked((long)(uint)(U)some));
            }
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal(
            "4000000000\n4000000000\n4000000000\n4000000000\n4000000000\n4000000000\n1\n1\n" +
                "overflow\noverflow\noverflow\n4000000000\n1\noverflow\n4000000000\noverflow\n4000000000\nFalse\n4000000000",
            stdout.Replace("\r\n", "\n").Trim()
        )
    }

    /// Issue #7381: with `CheckForOverflowUnderflow`, a lambda or local function keeps
    /// the overflow context of the C# block around it.
    @Fact
    func CastToUintEnum_InAnOverflowCheckedProject_KeepsTheContextOfEachLambda() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Snippet.cs", `
using System;

namespace Demo
{
    public enum U : uint { One = 1 }

    public static class C
    {
        private static void Show(Func<U> producer)
        {
            try { Console.WriteLine(unchecked((long)(uint)producer())); }
            catch (OverflowException) { Console.WriteLine("overflow"); }
        }

        public static void Run()
        {
            long negative = -1L;
            Show(() => (U)negative);
            Show(unchecked(() => (U)negative));
            unchecked
            {
                Show(() => (U)negative);
                U Local() => (U)negative;
                Show(Local);
            }
            checked
            {
                Show(() => (U)negative);
            }
        }
    }
}
`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let tree = Assert.Single(project.Documents).SemanticModel.SyntaxTree
        let compilation = project.Compilation.WithOptions(project.Compilation.Options.WithOverflowChecks(true))
        let document = LoadedDocument("Snippet.cs", tree, compilation.GetSemanticModel(tree))
        let context = TranslationContext(compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal(
            "overflow\n4294967295\n4294967295\n4294967295\noverflow",
            stdout.Replace("\r\n", "\n").Trim()
        )
    }

    @Fact
    func NullableUintEnumCast_ToNonNullable_WorksInExpressionTreesAndAfterNullTests() {
        const Source = `
using System;
using System.Linq.Expressions;

namespace Demo
{
    public enum U : uint { High = 4000000000U }

    public static class C
    {
        private static long Narrowed(U? value)
        {
            if (value != null)
            {
                return (long)value;
            }

            return 0;
        }

        public static void Run()
        {
            Expression<Func<U?, long>> lifted = x => (long)x;
            Expression<Func<U, long>> direct = x => (long)x;
            Console.WriteLine(lifted.Compile()(U.High));
            Console.WriteLine(direct.Compile()(U.High));
            Console.WriteLine(Narrowed(U.High));
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        Assert.DoesNotContain("__spill", printed, StringComparison.Ordinal)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal("4000000000\n4000000000\n4000000000", stdout.Replace("\r\n", "\n").Trim())
    }

    @Fact
    func ByteTopBitValue_SurvivesTranslationAndMatchesCSharpBitPatternAtRuntime() {
        const Source = `
using System;

namespace Demo
{
    public enum Flags8 : byte { High = 0x80 }

    public static class C
    {
        public static void Run()
        {
            Console.WriteLine(((int)(byte)Flags8.High).ToString());
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        Assert.Contains("High = 128", printed, StringComparison.Ordinal)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal("128", stdout.Trim())
    }

    @Fact
    func UshortTopBitValue_SurvivesTranslationAndMatchesCSharpBitPatternAtRuntime() {
        const Source = `
using System;

namespace Demo
{
    public enum Flags16 : ushort { High = 0x8000 }

    public static class C
    {
        public static void Run()
        {
            Console.WriteLine(((int)(ushort)Flags16.High).ToString());
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        Assert.Contains("High = 32768", printed, StringComparison.Ordinal)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal("32768", stdout.Trim())
    }

    @Fact
    func UlongValueRepresentableAsInt32BitPattern_SurvivesTranslationAndMatchesCSharpBitPatternAtRuntime() {
        // 0xFFFFFFFF80000000 is a 64-bit value whose high 32 bits ARE the
        // proper sign-extension of its low 32 bits (0x80000000 = int.MinValue);
        // it has a faithful int32 spelling even though it's `ulong`-backed and
        // its low 32 bits have the top bit set, so it must survive translation
        // exactly like the 32-bit-underlying-type cases above.
        const Source = `
using System;

namespace Demo
{
    public enum Flags64 : ulong { High = 0xFFFFFFFF80000000UL }

    public static class C
    {
        public static void Run()
        {
            Console.WriteLine(unchecked((int)(ulong)Flags64.High).ToString());
        }
    }
}
`
        let printed = TranslateAndValidate(Source)
        Assert.Contains("High = -2147483648", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("dropped", printed, StringComparison.Ordinal)
        let stdout = CompileAndRun(printed, "C.Run()")
        Assert.Equal("-2147483648", stdout.Trim())
    }

    @Theory
    @InlineData("long", "5000000000L")
    @InlineData("ulong", "0x8000000000000000UL")
    func WideValueWithNoInt32Spelling_BlocksMigration(width string, value string) {
        let source = `
using System;

namespace Demo
{
    public enum Flags64 : WIDTH { Unrepresentable = VALUE }
}
`.Replace("WIDTH", width).Replace("VALUE", value)
        let project = CSharpProjectLoader.LoadInMemory([](string, Source string){("Snippet.cs", source)})
        Assert.True(
            project.BoundWithoutErrors,
            "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
        )
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        CSharpToGSharpTranslator().TranslateDocument(document, context)
        let diagnostic = Assert.Single(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == "CS2GS-WIDE-ENUM-VALUE"
        )
        Assert.Equal(TranslationSeverity.Unsupported, diagnostic.Severity)
        Assert.Equal(source.IndexOf("Unrepresentable"), diagnostic.Location?.SourceSpan.Start ?? -1)
    }

    shared {
        private func TranslateAndValidate(source string) string {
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
            let result RoundTripResult? = TranslationTestValidation.AssertBinds(printed)
            Assert.True(
                result!!.Success,
                "Translated G# must round-trip. Errors:\n" + string.Join("\n", result!!.Errors) + `

Printed:
` + printed
            )
            return printed
        }

        /// Compiles [`printed`](paramref) (with [`callExpression`](paramref)
        /// appended as a top-level entry statement) with the real `gsc` and runs
        /// it, returning stdout.
        private func CompileAndRun(printed string, callExpression string) string {
            let compiler string? = FindCompiler()
            Assert.True(
                compiler != nil,
                "gsc.dll must be built (build the repository solution) before running this test."
            )
            let workDir = Path.Combine(AppContext.BaseDirectory, "issue-2005-e2e", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(workDir)
            let gsPath = Path.Combine(workDir, "Snippet.gs")
            let dllPath = Path.Combine(workDir, "Snippet.dll")
            File.WriteAllText(gsPath, printed + Environment.NewLine + callExpression + Environment.NewLine)
            let (compileExit, compileOut) = RunDotnet("\"$compiler\" /target:exe /out:\"$dllPath\" \"$gsPath\"")
            Assert.True(
                compileExit == 0 && !compileOut.Contains("error", StringComparison.OrdinalIgnoreCase),
                "gsc must compile the translated snippet with zero errors. Output:\n" + compileOut + `

Translated G#:
` + printed
            )
            let (runExit, stdout) = RunDotnet("\"$dllPath\"")
            Assert.True(runExit == 0, "Translated snippet must run successfully. Output:\n" + stdout)
            return stdout
        }

        private func RunDotnet(arguments string)(Exit int32, Output string) {
            let psi = ProcessStartInfo("dotnet", arguments){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let process Process? = Process.Start(psi)
            let output = StringBuilder()
            output.Append(process!!.StandardOutput.ReadToEnd())
            output.Append(process!!.StandardError.ReadToEnd())
            process!!.WaitForExit()
            return (process!!.ExitCode, output.ToString())
        }

        private func FindCompiler() string? {
            var dir DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while dir != nil {
                for config in[]string{"Release", "Debug"} {
                    let candidate = Path.Combine(dir.FullName, "out", "bin", config, "Compiler", "gsc.dll")
                    if File.Exists(candidate) {
                        return candidate
                    }
                }
                dir = dir.Parent
            }
            return nil
        }
    }
}
