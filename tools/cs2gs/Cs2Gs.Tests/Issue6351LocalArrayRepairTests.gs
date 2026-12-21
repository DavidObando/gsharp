// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issues #6351 and #6352: strictly local array repairs (no interprocedural
/// rewriting and no general heap-effect heuristics).
open class Issue6351LocalArrayRepairTests {
    @Fact
    func RuleA_FreshLocalArraysToNullableElementSinks_PreserveRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Reflection;

public sealed class Expr
{
    public string Name;
    public Expr(string name) { Name = name; }
}

public static class P
{
    public static int TargetZero() => 7;
    public static int TargetOne(string[] args) => args.Length + 10;

    static bool Permute(Expr[] source, int count, out Expr?[] permuted)
    {
        if (source.Length == count)
        {
            var identitySyntax = new Expr[source.Length];
            for (var i = 0; i < source.Length; i++)
            {
                identitySyntax[i] = source[i];
            }
            permuted = identitySyntax;
            return true;
        }

        var paddedSyntax = new Expr[count];
        var supplied = source.Length < count ? source.Length : count;
        for (var i = 0; i < supplied; i++)
        {
            paddedSyntax[i] = source[i];
        }
        permuted = paddedSyntax;
        return true;
    }

    static object? InvokeTarget(MethodInfo entryPoint)
    {
        var arguments = entryPoint.GetParameters().Length == 0
            ? null
            : new object[] { Array.Empty<string>() };
        return entryPoint.Invoke(null, arguments);
    }

    public static void Main()
    {
        var r0 = InvokeTarget(typeof(P).GetMethod(nameof(TargetZero))!);
        var r1 = InvokeTarget(typeof(P).GetMethod(nameof(TargetOne))!);
        var src = new[] { new Expr("a"), new Expr("b") };
        Permute(src, 2, out var same);
        Permute(src, 4, out var padded);
        Console.Write($"{r0}|{r1}|{same.Length}:{same[1]?.Name}|{padded.Length}:{padded[0]?.Name}:{(padded[3] == null ? "nil" : "set")}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "default([]?object?)",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "[]object?{",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "let arguments = if",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "let identitySyntax = [source.Length]Expr?",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "let paddedSyntax = [count]Expr?",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleA_NegativeControls_AliasedOrNonNullSinkOrRefEscapeOrElementRead_NotRewritten() {
        let (printed, diagnostics) = Translate(`
#nullable enable
public static class P
{
    static void TakeNullable(string?[] xs) { }
    static void TakeNonNull(string[] xs) { }
    static void TakeRef(ref string[] xs) { }

    public static void Aliased()
    {
        var a = new string[1];
        var b = a;
        TakeNullable(a);
        TakeNonNull(b);
    }

    public static void MixedSinks()
    {
        var a = new string[1];
        TakeNonNull(a);
        TakeNullable(a);
    }

    public static void RefEscape()
    {
        var a = new string[1];
        TakeRef(ref a);
        TakeNullable(a);
    }

    public static string ElementRead()
    {
        var a = new string[1];
        a[0] = "ok";
        var s = a[0];
        TakeNullable(a);
        return s;
    }
}
`)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("[1]string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func RuleB_StringJoinPureLaterArgs_PreservesRuntimeExceptionsAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;

public static class P
{
    static string JoinChar(string[] segments) =>
        segments.Length == 1 ? "" : string.Join('/', segments, 0, segments.Length - 1);

    static string JoinString(string[] segments, int start, int count) =>
        string.Join(".", segments, start, count);

    static string JoinNullable(string[]? segments, int start, int count)
    {
        try
        {
            return string.Join('/', segments!, start, count);
        }
        catch (ArgumentNullException ex)
        {
            return "ANE:" + ex.ParamName;
        }
        catch (ArgumentOutOfRangeException ex)
        {
            return "AORE:" + ex.ParamName;
        }
    }

    static string JoinNullableWithLength(string[]? segments)
    {
        try
        {
            return string.Join('/', segments!, 0, segments!.Length - 1);
        }
        catch (NullReferenceException)
        {
            return "NRE";
        }
    }

    static int calls = 0;
    static string[]? FetchNullable(string[]? value)
    {
        calls++;
        return value;
    }

    public static void Main()
    {
        var segs = new[] { "src", "app", "index.ts" };
        var a = JoinChar(segs);
        var b = JoinString(segs, 1, 2);
        var c = JoinNullable(null, 0, 0);
        var d = JoinNullable(segs, -1, 1);
        var e = JoinNullable(segs, 0, 99);
        var f = JoinNullableWithLength(null);
        var g = string.Join('/', FetchNullable(segs)!, 0, 2);
        Console.Write($"{a}|{b}|{c}|{d}|{e}|{f}|{g}:{calls}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Enumerable.ToArray[string?](segments)",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleB_NegativeControl_MutatingLaterArgument_ReportsUnsupportedAndDoesNotCopy() {
        let (printed, diagnostics) = Translate(`
#nullable enable
public static class P
{
    static int Mutate(string[] xs)
    {
        xs[0] = "changed";
        return xs.Length;
    }

    public static string Run(string[] segments) =>
        string.Join('/', segments, 0, Mutate(segments));
}
`)
        Assert.Contains(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("ToArray[string?]", printed, StringComparison.Ordinal)
    }

    @Fact
    func RuleB_NegativeControl_ExpressionTree_ReportsUnsupportedAndPreservesIssue3685CovarianceCast() {
        let (printed, diagnostics) = Translate(`
#nullable enable
using System;
using System.IO;
using System.Linq.Expressions;

public static class P
{
    static void Sink(FileSystemInfo[] infos) { }

    public static Expression<Func<string[], string>> BadJoin() =>
        segments => string.Join('/', segments, 0, segments.Length - 1);

    public static void Covariant(DirectoryInfo[] dirs) => Sink(dirs);
}
`)
        Assert.Contains(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("ToArray[string?]", printed, StringComparison.Ordinal)
        Assert.Contains("Sink(cast[[]FileSystemInfo](dirs))", printed, StringComparison.Ordinal)
    }

    @Fact
    func RuleC_EnumerateOnlyNullableElementArrayLocal_ZeroCopyPreservesLiveAliasAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Generic;
using System.Reflection;

public sealed class LiveAssembly : Assembly
{
    public readonly Type[] Backing;
    public LiveAssembly(Type[] backing) { Backing = backing; }
    public override Type[] GetTypes() => Backing;
}

public static class P
{
    static IEnumerable<string> EnumerateWithLiveMutation(LiveAssembly asm, bool throwLoad)
    {
        Type?[] definedTypes;
        try
        {
            if (throwLoad)
            {
                throw new ReflectionTypeLoadException(new Type?[] { typeof(int), null, typeof(string) }, Array.Empty<Exception?>());
            }
            definedTypes = asm.GetTypes();
        }
        catch (ReflectionTypeLoadException ex)
        {
            definedTypes = ex.Types;
        }
        catch (Exception)
        {
            definedTypes = Array.Empty<Type>();
        }

        int step = 0;
        foreach (var t in definedTypes)
        {
            if (step == 0 && !throwLoad)
            {
                // Mutating the live array during enumeration verifies zero copy.
                asm.Backing[1] = typeof(double);
            }
            step++;
            if (t != null)
            {
                yield return t.Name;
            }
        }
    }

    public static void Main()
    {
        var live = new LiveAssembly(new[] { typeof(int), typeof(bool) });
        var a = string.Join(",", EnumerateWithLiveMutation(live, false));
        var b = string.Join(",", EnumerateWithLiveMutation(live, true));
        Console.Write($"{a}|{b}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "var definedTypes IEnumerable[Type?]",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.DoesNotContain(
                        "ToArray",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleC_NegativeControls_IndexedLengthOrValueAssignment_StayArray() {
        let (printed, diagnostics) = Translate(`
#nullable enable
using System;

public static class P
{
    static void Consume(Type?[] xs) { }

    public static Type? Indexed(Type[] src)
    {
        Type?[] items;
        items = src;
        foreach (var t in items) { _ = t; }
        return items[0];
    }

    public static int WithLength(Type[] src)
    {
        Type?[] items;
        items = src;
        foreach (var t in items) { _ = t; }
        return items.Length;
    }

    public static void ValueProducingAssign(Type[] src)
    {
        Type?[] items;
        Consume(items = src);
        foreach (var t in items) { _ = t; }
    }
}
`)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("IEnumerable[Type?]", printed, StringComparison.Ordinal)
    }

    @Fact
    func RuleD_ImmutableArrayToArrayCastUp_PreservesEmptyIdentityAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Immutable;
using System.Linq;

public sealed class Node
{
    public string Name;
    public Node(string name) { Name = name; }
}

public static class P
{
    static Node?[] Fallback() => new Node?[] { null, new Node("fb") };

    static Node?[] Resolve(ImmutableArray<Node> explicitSymbols, bool useExplicit)
    {
        var inferred = useExplicit
            ? explicitSymbols.ToArray()
            : Fallback();
        return inferred;
    }

    public static void Main()
    {
        var populated = Resolve(ImmutableArray.Create(new Node("a"), new Node("b")), true);
        var fallback = Resolve(ImmutableArray<Node>.Empty, false);
        var empty = Resolve(ImmutableArray<Node>.Empty, true);
        var sameEmpty = object.ReferenceEquals(empty, Array.Empty<Node>());
        string defaultStatus;
        try
        {
            _ = Resolve(default, true);
            defaultStatus = "ok";
        }
        catch (Exception ex)
        {
            defaultStatus = ex.GetType().Name;
        }
        Console.Write($"{populated.Length}:{populated[0]?.Name},{populated[1]?.Name}|{fallback.Length}:{(fallback[0] == null ? "nil" : "set")},{fallback[1]?.Name}|{empty.Length}:{sameEmpty}|{defaultStatus}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "ImmutableArray[Node?].CastUp[Node](explicitSymbols).ToArray()",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleD_NegativeControl_ReturnSinkNeverPromotesInvariantReceiverOrArgument() {
        let (printed, diagnostics) = Translate(`
#nullable enable
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;

public static class P
{
    static T[] ExtractFromList<T>(List<T> items) => items.ToArray();
    static T[] ExtractFromImmutable<T>(ImmutableArray<T> items) => items.ToArray();

    public static string?[] FromList(List<string> items) => ExtractFromList(items);
    public static string?[] FromImmutable(ImmutableArray<string> items) => ExtractFromImmutable(items);
}
`)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("ExtractFromList[string?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("ExtractFromImmutable[string?]", printed, StringComparison.Ordinal)
    }

    @Fact
    func RuleD_NegativeControl_TypedDefaultArgumentDoesNotPromoteInvariantMethodTypeArgument() {
        let (printed, diagnostics) = Translate(`
#nullable enable
using System.Collections.Immutable;
using System.Linq;

public static class P
{
    static T[] Make<T>(ImmutableArray<T> xs) => xs.IsDefault ? new T[0] : xs.ToArray();
    static T[] MakeParams<T>(params ImmutableArray<T>[] xs) => new T[xs.Length];

    public static string?[] FromTypedDefault() => Make(default(ImmutableArray<string>));
    public static string?[] FromParamsTypedDefault() => MakeParams(default(ImmutableArray<string>));
}
`)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("Make[string?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("MakeParams[string?]", printed, StringComparison.Ordinal)
    }

    @Fact
    func RuleC_CovariantDerivedArrayInitializerAndAssignment_EmitNoObsoleteArrayCast() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Generic;

public static class P
{
    static string Collect(string[] first, string[] second)
    {
        var output = new List<string>();
        object?[] items = first;
        foreach (var item in items)
        {
            output.Add(item?.ToString() ?? "nil");
        }
        items = second;
        foreach (var item in items)
        {
            output.Add(item?.ToString() ?? "nil");
        }
        return string.Join(",", output);
    }

    public static void Main()
    {
        Console.Write(Collect(new[] { "a", "b" }, new[] { "c" }));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "var items IEnumerable[object?] = first",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.DoesNotContain(
                        "cast[[]object?]",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleD_ValueTupleParameterElementwiseWidening_AllowsReturnSinkPromotion() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;

public static class P
{
    static T[] Pack<T>((T, int) p) => new[] { p.Item1 };

    static string?[] Run() => Pack(("x", 0));

    public static void Main()
    {
        var arr = Run();
        arr[0] = null;
        Console.Write($"{arr.Length}:{(arr[0] == null ? "nil" : arr[0])}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Pack[string?]((\"x\", 0))",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleB_NullableSourceCapture_PreservesArgumentEvaluationOrderAndShortCircuit() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Generic;

public static class P
{
    static readonly List<string> Log = new();

    static string Separator()
    {
        Log.Add("sep");
        return "/";
    }

    static string[]? FetchNullable(string[]? value)
    {
        Log.Add("fetch");
        return value;
    }

    static bool Guarded(bool flag, string[]? value) =>
        flag && string.Join('/', FetchNullable(value)!, 0, 2) != "";

    public static void Main()
    {
        var segs = new[] { "src", "app", "index.ts" };
        var joined = string.Join(Separator(), FetchNullable(segs)!, 0, 2);
        var skipped = Guarded(false, segs);
        var executed = Guarded(true, segs);
        Console.Write($"{joined}|{skipped}|{executed}|{string.Join(",", Log)}");
    }
}
`, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleA_ImplicitArrayContainingDelegateBox_DoesNotReenterFlowCollection() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;

public sealed class Box
{
    public readonly Func<string> Read;
    public Box(Func<string> read) { Read = read; }
}

public static class P
{
    public static void Main()
    {
        var xs = new[] { new Box(() => "x") };
        Console.Write(xs[0].Read());
    }
}
`, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func RuleD_AbsorbedNullableTypeParameterInInvariantContainer_AllowsReturnSinkPromotion() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Generic;

public static class P
{
    static T[] Make<T>(List<T?> xs) where T : class?
    {
        var arr = new T[xs.Count];
        for (var i = 0; i < xs.Count; i++)
        {
            if (xs[i] is { } item)
            {
                arr[i] = item;
            }
        }
        return arr;
    }

    public static void Main()
    {
        var input = new List<string?> { "a", null };
        string?[] result = Make(input);
        Console.Write($"{result.Length}:{result[0]}:{(result[1] == null ? "nil" : result[1])}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Make[string?](input)",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    shared {
        private func Translate(source string)(Printed string, Diagnostics IReadOnlyList[TranslationDiagnostic]) {
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Source.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "inline source should bind with no C# errors: " + string.Join(
                    Environment.NewLine,
                    project.ErrorDiagnostics
                )
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            return (GSharpPrinter.Print(unit), context.Diagnostics)
        }

        private func VerifyStrictIL(assembly string) {
            let arguments = List[string]{"tool", "run", "ilverify", assembly, "-s", "System.Private.CoreLib"}
            for reference in Directory.EnumerateFiles(
                Path.GetDirectoryName(typeof(object).Assembly.Location)!!,
                "*.dll"
            ) {
                arguments.Add("-r")
                arguments.Add(reference)
            }
            let result = ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }
    }
}
