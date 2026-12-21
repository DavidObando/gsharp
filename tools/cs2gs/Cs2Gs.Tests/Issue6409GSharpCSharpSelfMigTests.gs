// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6409: regression coverage for `gsharp-csharp` self-migration
/// (`Formatting.Tests` runtime parity, `LanguageServer` compile, `Core.Tests` compile).
open class Issue6409GSharpCSharpSelfMigTests {
    @Fact
    func StringFormat_ParamsObjectArray_SelectsParamsOverloadAndPreservesLiveMutationsNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Globalization;

public sealed class MutatingArg
{
    private readonly object[] _arr;
    public MutatingArg(object[] arr) { _arr = arr; }
    public override string ToString()
    {
        _arr[1] = "from-tostring";
        return "arg0";
    }
}

public sealed class MutatingProvider : IFormatProvider, ICustomFormatter
{
    private readonly object[] _arr;
    public MutatingProvider(object[] arr) { _arr = arr; }
    public object? GetFormat(Type? formatType) => formatType == typeof(ICustomFormatter) ? this : null;
    public string Format(string? format, object? arg, IFormatProvider? formatProvider)
    {
        if (Equals(arg, "trigger"))
        {
            _arr[1] = "from-provider";
        }
        return arg?.ToString() ?? "";
    }
}

public static class P
{
    static string FormatReport(string format, object[] messageArguments)
        => string.Format(format, messageArguments);

    static string FormatCulture(string format, string[] items)
        => string.Format(CultureInfo.InvariantCulture, format, items);

    static string FormatFreshDerived(string format)
        => string.Format(format, new string[] { "x", "y" });

    static string FormatReorderedMutating(object[] arr)
        => string.Format(args: arr, format: MutateAndGetFormat(arr));

    static string MutateAndGetFormat(object[] arr)
    {
        arr[0] = "reordered";
        return "{0}/{1}";
    }

    static string FormatNullable(string format, object[]? args)
    {
        try
        {
            return string.Format(format, args!);
        }
        catch (ArgumentNullException ex)
        {
            return "ANE:" + ex.ParamName;
        }
    }

    public static void Main()
    {
        var a = FormatReport("Unexpected {0}, expected {1}.", new object[] { "A", "B" });
        var b = FormatCulture("{0}-{1}", new[] { "left", "right" });
        var c = FormatFreshDerived("{0}+{1}");
        var mutating = new object[] { "placeholder", "original" };
        mutating[0] = new MutatingArg(mutating);
        var d = FormatReport("{0}|{1}", mutating);
        var providerArr = new object[] { "trigger", "before" };
        var e = string.Format(new MutatingProvider(providerArr), "{0}|{1}", providerArr);
        var reorderedArr = new object[] { "old", "stay" };
        var f = FormatReorderedMutating(reorderedArr);
        var g = FormatNullable("{0}", null);
        Console.Write($"{a}|{b}|{c}|{d}|{e}|{f}|{g}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Unsafe.As[[]object?](messageArguments)",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func StringFormat_AndMethodBaseInvoke_ExpressionTreeNegativeControls_ReportUnsupported() {
        let (_, formatExprDiagnostics) = Translate(`
#nullable enable
using System;
using System.Linq.Expressions;

public static class P
{
    public static Expression<Func<object[], string>> Make()
        => arr => string.Format("{0}", arr);
}
`)
        Assert.Contains(
            formatExprDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        let (_, invokeExprDiagnostics) = Translate(`
#nullable enable
using System;
using System.Linq.Expressions;
using System.Reflection;

public static class P
{
    public static Expression<Func<MethodInfo, object[], object?>> Make()
        => (m, arr) => m.Invoke(null, arr);
}
`)
        Assert.Contains(
            invokeExprDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
    }

    @Fact
    func ObliviousTaskWrapper_ReturningGenericNullableInferredTask_PromotesEnvelopeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Threading.Tasks;

#nullable enable
public sealed class HoverResult
{
    public string Text;
    public HoverResult(string text) { Text = text; }
}

public static class EnabledComputer
{
    public static HoverResult? Compute(bool found)
        => found ? new HoverResult("ok") : null;
}

#nullable disable
public static class ObliviousServer
{
    private static async Task<T> ReadAsync<T>(Func<T> compute, T missing)
    {
        await Task.Yield();
        return compute() ?? missing;
    }

    private static HoverResult ComputeLocal(bool found)
        => found ? new HoverResult("local") : null;

    public static Task<HoverResult> HoverAsync(bool found)
        => ReadAsync(() => EnabledComputer.Compute(found), null);

    public static Task<HoverResult> LocalAsync(bool found)
        => ReadAsync(() => ComputeLocal(found), null);
}

public static class P
{
    public static void Main()
    {
        var h1 = ObliviousServer.HoverAsync(true).GetAwaiter().GetResult();
        var h2 = ObliviousServer.HoverAsync(false).GetAwaiter().GetResult();
        var l1 = ObliviousServer.LocalAsync(true).GetAwaiter().GetResult();
        var l2 = ObliviousServer.LocalAsync(false).GetAwaiter().GetResult();
        Console.Write($"{h1?.Text ?? "nil"}|{h2?.Text ?? "nil"}|{l1?.Text ?? "nil"}|{l2?.Text ?? "nil"}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Task[HoverResult?]",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ObliviousCaller_EnabledTupleDictionaryLambda_PreservesNullableLambdaParameterAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    public static void Main()
    {
        var result = Evaluate();
        var msg = result.Variables.Single(kv => kv.Key == "msg");
        var missing = result.Variables.Single(kv => kv.Key == "empty");
        Console.Write($"{result.Count}|{msg.Value}|{(missing.Value == null ? "nil" : "set")}");
    }

#nullable enable annotations
    private static (int Count, IReadOnlyDictionary<string, object?> Variables) Evaluate()
    {
        return (2, new Dictionary<string, object?> { ["msg"] = "hello", ["empty"] = null });
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "KeyValuePair[string, object?]",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ImmutableArrayNonNullToNullableElement_CastUpAndNullArgCreate_PreservesRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Immutable;

#nullable enable
public sealed class Sym
{
    public string Name;
    public Sym(string name) { Name = name; }
}

public static class Consumer
{
    public static string Take(ImmutableArray<Sym?> items)
        => items.IsDefault ? "default" : $"{items.Length}:{(items[0]?.Name ?? "nil")}:{(items.Length > 1 ? (items[1]?.Name ?? "nil") : "-")}";

    public static string InvokeCallback(Func<ImmutableArray<Sym?>> callback)
        => Take(callback());
    public static ImmutableArray<Sym> BuildIndependent<U>()
        => ImmutableArray.Create(new Sym("Ind:" + typeof(U).Name));

    public static ImmutableArray<T> WrapOptional<T>(T value, T? optional) where T : class?
        => ImmutableArray.Create(value);

    public static string TakeNonNullStrings(ImmutableArray<string> items)
        => $"{items.Length}:{items[0]}";

    public static string TakeNullableStrings(ImmutableArray<string?> items)
        => items.IsDefault ? "default" : $"{items.Length}:{(items[0] ?? "nil")}";
}

public static class Outer<T> where T : class
{
    public static class Inner<U>
    {
        public static ImmutableArray<T> Build(T value)
            => ImmutableArray.Create(value);
    }
}

#nullable disable
public static class P
{
    private static string AssertSame<T>(ImmutableArray<T> expected, ImmutableArray<T> actual)
        => $"{expected.Length == actual.Length}:{expected.IsDefault == actual.IsDefault}";

    private static string Pick(string mode)
    {
        var s1 = new Sym("A");
        var s2 = new Sym("B");
        var args = mode switch
        {
            "absent" => default,
            "present" => ImmutableArray.Create<Sym>(s1, s2),
            "null-slot" => ImmutableArray.Create<Sym>(s1, null),
            "leading-null" => ImmutableArray.Create<Sym>(null, s2),
            _ => ImmutableArray.Create<Sym>(s1),
        };
        return Consumer.Take(args);
    }

    public static void Main()
    {
        ImmutableArray<Sym> recovered = ImmutableArray.Create<Sym>(new Sym("R"));
        var fromLambda = Consumer.InvokeCallback(() => recovered);
        var direct = Consumer.Take(recovered);
        ImmutableArray<Sym?> nullableActual = ImmutableArray.Create<Sym?>(new Sym("R"));
        var genericMatch = AssertSame(recovered, nullableActual);
        var independent = Consumer.Take(Consumer.BuildIndependent<string?>());
        var nestedOuter = Consumer.TakeNullableStrings(Outer<string>.Inner<object?>.Build("nested"));
        var wrapped = Consumer.TakeNonNullStrings(Consumer.WrapOptional<string>("ok", null));
        var wrappedInferred = Consumer.TakeNonNullStrings(Consumer.WrapOptional("ok2", null));
        Console.Write($"{fromLambda}|{direct}|{genericMatch}|{independent}|{nestedOuter}|{wrapped}|{wrappedInferred}|{Pick("absent")}|{Pick("present")}|{Pick("null-slot")}|{Pick("leading-null")}");
    }
}
`, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func ObliviousEnumerateOnlyArrayLocal_WithObliviousNullableRhs_EmitsIEnumerableAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;
using System.Reflection;

public sealed class Marker { }

public static class P
{
    static string Read(bool useNullable)
    {
        Type[] types;
        if (useNullable)
        {
            var ex = new ReflectionTypeLoadException(new Type[] { typeof(string), null }, Array.Empty<Exception>());
            types = ex.Types.Where(t => t is not null).ToArray();
        }
        else
        {
            types = typeof(Marker).Assembly.GetTypes();
        }

        var count = 0;
        foreach (var type in types)
        {
            if (type.Name == "Marker" || type.Name == "String")
            {
                count++;
            }
        }
        return count.ToString();
    }

    public static void Main()
    {
        Console.Write($"{Read(false)}|{Read(true)}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert
                    .True(
                        printed.Contains("IEnumerable[Type?]", StringComparison.Ordinal) || printed.Contains(
                            "IEnumerable[System.Type?]",
                            StringComparison.Ordinal
                        ),
                        "expected IEnumerable[Type?] in:\n" + printed
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func MethodBaseInvoke_NonNullAndNullableObjectArray_PreservesAliasMutationNamedArgsAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Reflection;

public static class P
{
    private static object[] _alias;
    private static readonly List<string> _log = new List<string>();

    public static int Add(int a, int b) => a + b;
    public static int Zero() => 42;
    public static int Bump(ref int x, out string label)
    {
        x += 5;
        label = "updated";
        return x;
    }

    public static object MutateThroughAlias(object x)
    {
        _alias[0] = "after";
        return x;
    }

    private static object[] EvalArgs(object[] args)
    {
        _log.Add("args");
        return args;
    }

    private static object EvalTarget(object target)
    {
        _log.Add("target");
        return target;
    }

    static object InvokeWithNullableArgs(MethodInfo method, object[] args)
        => method.Invoke(null, args);

    static object InvokeWithParams(MethodInfo method, params object[] arguments)
        => method.Invoke(null, arguments);

    static object InvokeNamedForward(MethodInfo method, object target, object[] args)
        => method.Invoke(obj: EvalTarget(target), parameters: EvalArgs(args));

    static object InvokeNamedReordered(MethodInfo method, object target, object[] args)
        => method.Invoke(parameters: EvalArgs(args), obj: EvalTarget(target));

    public static void Main()
    {
        var add = typeof(P).GetMethod(nameof(Add));
        var zero = typeof(P).GetMethod(nameof(Zero));
        var bump = typeof(P).GetMethod(nameof(Bump));
        var mutate = typeof(P).GetMethod(nameof(MutateThroughAlias));
        var getLen = typeof(Array).GetMethod(nameof(Array.GetLength));
        var r1 = InvokeWithParams(add, 3, 4);
        var r2 = InvokeWithNullableArgs(zero, null);
        var r3 = InvokeWithNullableArgs(add, new object[] { 10, 20 });
        var refArgs = new object[] { 7, "init" };
        var r4 = InvokeWithNullableArgs(bump, refArgs);
        var aliasArgs = new object[] { "before" };
        _alias = aliasArgs;
        var r5 = InvokeWithNullableArgs(mutate, aliasArgs);
        var r6 = InvokeNamedForward(add, null, new object[] { 1, 2 });
        var r7 = InvokeNamedReordered(getLen, new string[] { "a", "b", "c" }, new object[] { 0 });
        Console.Write($"{r1}|{r2}|{r3}|{r4}:{refArgs[0]}:{refArgs[1]}|{r5}:{aliasArgs[0]}|{r6}|{r7}|{string.Join(",", _log)}");
    }
}
`, verifyAssembly: VerifyStrictIL)
    }

    @Fact
    func SourceIteratorWithNullableYields_PassedToConstrainedGenericIEnumerable_ReportsStoreBridgeAndPreservesStrictIL() {
        let source = `
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;

#nullable enable
public static class Resolver
{
    public static int CountValid<T>(IEnumerable<T> candidates) where T : MethodBase
        => candidates.Count(c => c is not null);
}

#nullable disable
public static class P
{
    public static void Alpha() { }
    public static void Beta() { }

    private static IEnumerable<MethodInfo> Candidates()
    {
        yield return typeof(P).GetMethod(nameof(Alpha), BindingFlags.Public | BindingFlags.Static);
        yield return typeof(P).GetMethod(nameof(Beta), BindingFlags.Public | BindingFlags.Static);
    }

    public static void Main()
    {
        var all = Candidates();
        var count = Resolver.CountValid(all);
        Console.Write(count);
    }
}
`
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyAssembly: VerifyStrictIL,
            nullableContextOptions: NullableContextOptions.Disable
        )

        let (_, diagnostics) = Translate(source)
        Assert.Contains(
            diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId &&
                d.Message?.Contains("enumerable-element", StringComparison.Ordinal) == true && d.Message?.Contains(
                "parameter 'candidates'",
                StringComparison.Ordinal
            ) == true
        )

        let (_, nullYieldDiagnostics) = Translate(`
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;

#nullable enable
public static class Resolver
{
    public static int CountValid<T>(IEnumerable<T> candidates) where T : MethodBase
        => candidates.Count(c => c is not null);
}

#nullable disable
public static class P
{
    private static IEnumerable<MethodInfo> Candidates()
    {
        yield return null;
    }

    public static int Run() => Resolver.CountValid(Candidates());
}
`)
        Assert.Contains(
            nullYieldDiagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId &&
                d.Message?.Contains("enumerable-element", StringComparison.Ordinal) == true && d.Message?.Contains(
                "parameter 'candidates'",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func SourceIteratorWithNullableYields_LocalHomonymousIEnumerable_UsesQualifiedDefaultAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;
using System.Reflection;

namespace CustomPkg
{
    public interface IEnumerable<T> { }

#nullable enable
    public static class Resolver
    {
        public static int CountValid<T>(System.Collections.Generic.IEnumerable<T>? candidates) where T : MethodBase
            => candidates == null ? -1 : candidates.Count(c => c is not null);
    }

#nullable disable
    public static class P
    {
        public static void Alpha() { }

        private static System.Collections.Generic.IEnumerable<MethodInfo> Candidates()
        {
            yield return typeof(P).GetMethod(nameof(Alpha), BindingFlags.Public | BindingFlags.Static);
        }

        private static System.Collections.Generic.IEnumerable<MethodInfo> MaybeCandidates(bool include)
            => include ? Candidates() : null;

        public static void Main()
        {
            var present = Resolver.CountValid(MaybeCandidates(true));
            var missing = Resolver.CountValid(MaybeCandidates(false));
            Console.Write($"{present}|{missing}");
        }
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func NullAndLambdaPromotion_WithInvariantSiblingArgument_PreservesTypeArgumentAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

#nullable enable
public sealed class Box<T>
{
    public readonly T[] Values;
    public readonly T Missing;
    public Box(T[] values, T missing)
    {
        Values = values;
        Missing = missing;
    }
}

public static class EnabledSource
{
    public static string? Missing(bool present) => present ? "hit" : null;
}

#nullable disable
public static class P
{
    private static async Task<T> Wrap<T>(Func<T> factory, List<T> items)
    {
        await Task.Yield();
        items.Add(factory());
        return items[items.Count - 1];
    }

    public static void Main()
    {
        var box = new Box<string>(Environment.GetCommandLineArgs(), null);
        var items = new List<string> { "seed" };
        var wrapped = Wrap<string>(() => EnabledSource.Missing(true), items).GetAwaiter().GetResult();
        Console.Write($"{box.Values.Length >= 0}|{box.Missing == null}|{wrapped}|{items.Count}");
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func TaskWrapperLambda_UserDefinedConversionReturningNonNull_PreservesNonNullTaskContractAndStrictIL() {
        let source = `
using System;
using System.Threading.Tasks;

#nullable enable
public sealed class Source
{
    public readonly string Text;
    public Source(string text) { Text = text; }
}

public sealed class Target
{
    public readonly string Value;
    public Target(string value) { Value = value; }
    public static implicit operator Target(Source? s) => new Target(s?.Text ?? "fallback");
}

public static class SourceProvider
{
    public static Source? GetSource(bool present) => present ? new Source("ok") : null;
}

public static class TargetConsumer
{
    public static async Task<string> Read(Task<Target> task) => (await task).Value;
}

#nullable disable
public static class P
{
    private static async Task<T> Wrap<T>(Func<T> factory)
    {
        await Task.Yield();
        return factory();
    }

    public static void Main()
    {
        var present = TargetConsumer.Read(Wrap<Target>(() => SourceProvider.GetSource(true))).GetAwaiter().GetResult();
        var missing = TargetConsumer.Read(Wrap<Target>(() => SourceProvider.GetSource(false))).GetAwaiter().GetResult();
        Console.Write($"{present}|{missing}");
    }
}
`
        let (printed, diagnostics) = Translate(source)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("Wrap[Target?]", printed, StringComparison.Ordinal)
        Assert.Contains("Wrap[Target](", printed, StringComparison.Ordinal)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyAssembly: VerifyStrictIL,
            nullableContextOptions: NullableContextOptions.Disable
        )
    }

    @Fact
    func ImmutableArray_TypedDefaultAndClassConstrainedTypeParameter_EmitsCastUpAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Immutable;

public class Node
{
    public readonly string Name;
    public Node(string name) { Name = name; }
}

public sealed class LeafNode : Node
{
    public LeafNode(string name) : base(name) { }
}

public static class P
{
    private static int Take(ImmutableArray<string?> items)
        => items.IsDefault ? -1 : items.Length;

    private static int TakeNodes<T>(ImmutableArray<T?> items) where T : Node
        => items.IsDefault ? -1 : items.Length;

    private static int Forward<T>(ImmutableArray<T> items) where T : Node
        => TakeNodes<T>(items);

    public static void Main()
    {
        var defCount = Take(default(ImmutableArray<string>));
        var nodeCount = Forward(ImmutableArray.Create(new LeafNode("a"), new LeafNode("b")));
        Console.Write($"{defCount}|{nodeCount}");
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Enable)
    }

    @Fact
    func FixedNonNullResultSink_NullAndTaskLambdaSeeds_PreserveNonNullContractAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Threading.Tasks;

#nullable enable
public static class EnabledSinks
{
    public static string? Missing(bool present) => present ? "hit" : null;

    public static bool IsCompleted(Task<string> task) => task.IsCompleted;

    public static async Task<string> ReadStrict(Task<string> task) => await task;

#pragma warning disable CS8625
    public static Task<string> ReturnNullTask()
        => Task.FromResult<string>(null);
#pragma warning restore CS8625
}

#nullable disable
public static class P
{
    private static async Task<T> Wrap<T>(Func<T> factory)
    {
        await Task.Yield();
        return factory();
    }

    public static void Main()
    {
        var fromNullArg = EnabledSinks.IsCompleted(Task.FromResult<string>(null));
        var fromNullRet = EnabledSinks.IsCompleted(EnabledSinks.ReturnNullTask());
        var fromLambdaArg = EnabledSinks.ReadStrict(Wrap<string>(() => EnabledSinks.Missing(true))).GetAwaiter().GetResult();
        Console.Write($"{fromNullArg}|{fromNullRet}|{fromLambdaArg}");
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func FixedNonNullResultSink_HierarchyExpressionTreeInferredOuterAndGenericField_PreservesNonNullContractAndStrictIL() {
        let source = `
using System;
using System.Collections.Generic;
using System.Linq.Expressions;
using System.Threading.Tasks;

#nullable enable
public class BaseBox<T>
{
    public readonly T Value;
    public BaseBox(T value) { Value = value; }
}

public sealed class DerivedBox<T> : BaseBox<T>
{
    public DerivedBox(T value) : base(value) { }
}

public sealed class TaskHolder<T>
{
    public Task<T> Value;
    public TaskHolder(Task<T> initial) { Value = initial; }
}

public static class EnabledFixedSinks
{
    public static List<string> GetStrings() => new List<string> { "a", "b" };

    public static int Use<T>(Task<T> task, List<T> items)
        => task.IsCompleted ? items.Count : -1;

    public static bool HasBase(BaseBox<string> box) => box != null;

#pragma warning disable CS8625
    public static BaseBox<string> MakeDerived()
        => new DerivedBox<string>(null);

    public static Expression<Func<Task<string>>> MakeExpr()
        => () => Task.FromResult<string>(null);
#pragma warning restore CS8625
}

#nullable disable
public static class P
{
    public static void Main()
    {
        var derived = EnabledFixedSinks.MakeDerived();
        var derivedArg = EnabledFixedSinks.HasBase(new DerivedBox<string>(null));
        var exprTask = EnabledFixedSinks.MakeExpr().Compile()();
        var used = EnabledFixedSinks.Use(Task.FromResult<string>(null), EnabledFixedSinks.GetStrings());
        var holder = new TaskHolder<string>(Task.FromResult("init"));
        holder.Value = Task.FromResult<string>(null);
        Console.Write($"{derived.Value == null}|{derivedArg}|{exprTask.IsCompleted}|{used}|{holder.Value.IsCompleted}");
    }
}
`
        let (printed, diagnostics) = Translate(source)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("DerivedBox[string?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Task.FromResult[string?]", printed, StringComparison.Ordinal)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyAssembly: VerifyStrictIL,
            nullableContextOptions: NullableContextOptions.Disable
        )
    }

    @Fact
    func FixedNonNullResultSink_FailClosedEdgeShapes_PreserveNonNullContractAndStrictIL() {
        let source = `
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

#nullable enable
public class BasePair<TFirst, TSecond>
{
    public readonly TFirst First;
    public readonly TSecond Second;
    public BasePair(TFirst first, TSecond second) { First = first; Second = second; }
}

public sealed class DerivedPair<TA, TB> : BasePair<TB, TA>
{
    public DerivedPair(TA a, TB b) : base(b, a) { }
}

public sealed class PairBox<T>
{
    public readonly int Count;
    public PairBox(Task<T> task, List<T> items) { Count = task.IsCompleted ? items.Count : -1; }
}

public static class EdgeSinks
{
    public static List<string> GetStrings() => new List<string> { "x", "y" };

    public static int Use<T>(Task<T> task, List<T> items)
        => task.IsCompleted ? items.Count : -1;

    public static int UseTuple((Task<string> Task, int Code) value)
        => value.Task.IsCompleted ? value.Code : -1;

    public static IEnumerable<DerivedPair<T, int>> CreateSwapped<T>(T value)
        => new[] { new DerivedPair<T, int>(value, 7) };

#pragma warning disable CS8625
    public static Task<string> MakeSuppressed()
        => Task.FromResult<string>(null)!;

    public static IEnumerable<BasePair<int, string>> MakeSwapped()
        => CreateSwapped<string>(null);
#pragma warning restore CS8625
}

#nullable disable
public static class P
{
    public static void Main()
    {
        var sup = EdgeSinks.MakeSuppressed().IsCompleted;
        var explicitOuter = EdgeSinks.Use<string>(Task.FromResult<string>(null), EdgeSinks.GetStrings());
        var ctorOuter = new PairBox<string>(Task.FromResult<string>(null), EdgeSinks.GetStrings()).Count;
        var swappedCount = 0;
        foreach (var item in EdgeSinks.MakeSwapped())
        {
            swappedCount += item.First;
        }
        var tupleArg = EdgeSinks.UseTuple((Task.FromResult<string>(null), 4));
        (Task<string>, int) pair = (Task.FromResult("seed"), 1);
        pair.Item1 = Task.FromResult<string>(null);
        Console.Write($"{sup}|{explicitOuter}|{ctorOuter}|{swappedCount}|{tupleArg}|{pair.Item1.IsCompleted}");
    }
}
`
        let (printed, diagnostics) = Translate(source)
        Assert.DoesNotContain(diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        Assert.DoesNotContain("Task.FromResult[string?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("CreateSwapped[string?]", printed, StringComparison.Ordinal)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyAssembly: VerifyStrictIL,
            nullableContextOptions: NullableContextOptions.Disable
        )
    }

    @Fact
    func InferredLocalForwarding_ToExternalTaskSinkAndGenericField_PreservesNonNullContractAndStrictIL() {
        let librarySource = `
#nullable enable
using System.Threading.Tasks;

namespace Library
{
    public static class ExternalSink
    {
        public static bool Use(Task<string> task) => task.IsCompleted;
    }
}
`
        let source = `
using System;
using System.Threading.Tasks;
using Library;

#nullable enable
public sealed class GenericTaskHolder<T>
{
    public Task<T> Value;
    public GenericTaskHolder(Task<T> initial) { Value = initial; }
}

#nullable disable
public static class P
{
    public static void Main()
    {
        var pending = Task.FromResult<string>(null);
        var usedExternal = ExternalSink.Use(pending);
        var holder = new GenericTaskHolder<string>(Task.FromResult("seed"));
        holder.Value = pending;
        Console.Write($"{usedExternal}|{holder.Value.IsCompleted}");
    }
}
`
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyTranslation: (printed string) -> {
                Assert.DoesNotContain("Task.FromResult[string?]", printed, StringComparison.Ordinal)
            },
            librarySource: librarySource,
            verifyAssembly: VerifyStrictIL,
            nullableContextOptions: NullableContextOptions.Disable
        )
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
            if Path.GetDirectoryName(assembly) is {} assemblyDir {
                for sibling in Directory.EnumerateFiles(assemblyDir, "*.dll") {
                    if !string.Equals(
                        Path.GetFullPath(sibling),
                        Path.GetFullPath(assembly),
                        StringComparison.OrdinalIgnoreCase
                    ) {
                        arguments.Add("-r")
                        arguments.Add(sibling)
                    }
                }
            }
            let result = ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }
    }
}
