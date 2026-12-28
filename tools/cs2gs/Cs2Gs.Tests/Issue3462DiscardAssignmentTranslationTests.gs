// <copyright file="Issue3462DiscardAssignmentTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GSharp.Core.CodeAnalysis
import GSharp.Tests
import System
import System.Linq
import Xunit

/// Issue #3462: statement-level discards remove only inert RHS values.
class Issue3462DiscardAssignmentTranslationTests {
    @Fact
    func UnderscoreMember_UsesAnEscapedNameForReadsAndWrites() {
        let rendered = Render(`public sealed class Probe
{
    private int _;
    public int Run()
    {
        _ = 7;
        return _;
    }
}`)
        Assert.Contains("var $$_ int32", rendered, StringComparison.Ordinal)
        Assert.Contains("$$_ = 7", rendered, StringComparison.Ordinal)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(7, result.Value)
    }

    @Fact
    func MethodBody_InertValuesAreRemoved_AndReservedParameterStaysEscaped() {
        let rendered = Render(`public static class Server
{
    public static void Initialized(object @params)
    {
        int local = 1;
        _ = @params;
        _ = local;
        _ = 42;
        _ = (local, @params);
    }
}`)
        Assert.Contains("Initialized($$params object)", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain("_ =", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain(`
        $params
`, rendered, StringComparison.Ordinal)
        TranslationTestValidation.AssertBinds(rendered)
    }

    @Fact
    func MethodBody_EffectfulValuesUseNativeDiscard_AndRunInOrder() {
        let rendered = Render(`public sealed class Probe
{
    private int state;
    private int Value
    {
        get
        {
            state = (state * 10) + 2;
            return state;
        }
    }

    private int this[int value]
    {
        get
        {
            state = (state * 10) + value;
            return state;
        }
    }

    private int Touch(int value)
    {
        state = (state * 10) + value;
        return state;
    }

    public int Run()
    {
        int local = 0;
        _ = true ? Touch(9) : Touch(8);
        _ = Touch(1);
        _ = Value;
        _ = this[3];
        _ = local = 4;
        _ = local++;
        return (state * 10) + local;
    }
}`)
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = Touch(1)", StringComparison.Ordinal)
        )
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line
                .TrimStart()
                .StartsWith("_ = if true { Touch(9) } else { Touch(8) }", StringComparison.Ordinal)
        )
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = Value", StringComparison.Ordinal)
        )
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = this[3]", StringComparison.Ordinal)
        )
        Assert.Contains("local = 4", rendered, StringComparison.Ordinal)
        Assert.Contains("local++", rendered, StringComparison.Ordinal)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(91235, result.Value)
    }

    @Fact
    func ParenthesizedDeconstructionAssignment_WritesTargetsAndEvaluatesOnce() {
        let rendered = Render(`public sealed class Probe
{
    private int calls;

    private (int, int) Get()
    {
        calls++;
        return (1, 2);
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = ((a, b) = Get());
        return (calls * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(112, result.Value)
    }

    @Fact
    func NestedAssignmentShapes_PreserveBranchesValuesAndOrder() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private (int, int) Next(int marker)
    {
        trace = (trace * 10) + marker;
        return (marker, marker + 1);
    }

    private int Observe((int, int) value)
    {
        trace = (trace * 10) + value.Item1;
        return value.Item2;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = Observe(((a, b) = Next(2)));
        _ = true ? ((a, b) = Next(3)) : ((a, b) = Next(8));
        _ = 0 switch
        {
            0 => ((a, b) = Next(4)),
            _ => ((a, b) = Next(9)),
        };
        _ = (a = 6);
        _ = (a += 1);
        return (trace * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(223475, result.Value)
    }

    @Fact
    func NestedDeconstruction_PreservesEarlierCallArgumentOrder() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private int Mark(int value)
    {
        trace = (trace * 10) + value;
        return value;
    }

    private (int, int) Pair()
    {
        trace = (trace * 10) + 2;
        return (2, 3);
    }

    private int Observe(int first, (int, int) pair)
    {
        trace = (trace * 10) + 5;
        return first + pair.Item1;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = Observe(Mark(1), ((a, b) = Pair()));
        return trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(125, result.Value)
    }

    @Fact
    func ConditionalAndSwitchArmNestedDeconstruction_PreserveArgumentOrder() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private int Mark(int value)
    {
        trace = (trace * 10) + value;
        return value;
    }

    private (int, int) Pair()
    {
        trace = (trace * 10) + 2;
        return (2, 3);
    }

    private int Observe(int first, (int, int) pair)
    {
        trace = (trace * 10) + 5;
        return first + pair.Item1;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = 0 switch
        {
            0 => Observe(Mark(1), ((a, b) = Pair())),
            _ => 0,
        };
        _ = true
            ? Observe(Mark(3), ((a, b) = Pair()))
            : 0;
        return trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(125325, result.Value)
    }

    @Fact
    func NestedDeconstruction_PreservesReceiverBeforeArguments() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private Probe Receiver()
    {
        trace = (trace * 10) + 1;
        return this;
    }

    private (int, int) Pair()
    {
        trace = (trace * 10) + 2;
        return (2, 3);
    }

    private int Observe((int, int) pair)
    {
        trace = (trace * 10) + 5;
        return pair.Item1;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = Receiver().Observe(((a, b) = Pair()));
        return trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(125, result.Value)
    }

    @Fact
    func NestedDeconstruction_PreservesConstructorAndIndexerArgumentOrder() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    public Probe()
    {
    }

    private Probe(int first, (int, int) pair, Probe owner)
    {
        owner.trace = (owner.trace * 10) + 5;
    }

    private int this[int value]
    {
        get
        {
            trace = (trace * 10) + 5;
            return value;
        }
    }

    private int Mark(int value)
    {
        trace = (trace * 10) + value;
        return value;
    }

    private (int, int) Pair()
    {
        trace = (trace * 10) + 2;
        return (2, 3);
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = new Probe(Mark(1), ((a, b) = Pair()), this);
        int constructorTrace = trace;
        trace = 0;
        _ = this[Mark(1) + ((a, b) = Pair()).Item1];
        return (constructorTrace * 1000) + trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(125125, result.Value)
    }

    @Fact
    func EarlierThrow_PreventsNestedDeconstructionEvaluation() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private int ThrowFirst()
    {
        trace = (trace * 10) + 1;
        throw new System.InvalidOperationException();
    }

    private (int, int) Pair()
    {
        trace = (trace * 10) + 2;
        return (2, 3);
    }

    private static int Observe(int first, (int, int) pair) => first;

    public int Run()
    {
        int a = 0;
        int b = 0;
        try
        {
            _ = Observe(ThrowFirst(), ((a, b) = Pair()));
        }
        catch (System.InvalidOperationException)
        {
        }

        return trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(1, result.Value)
    }

    @Fact
    func ShortCircuitBooleanOperands_HostDeconstructionOnlyWhenEvaluated() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    private (int, int) ThrowingPair()
    {
        trace = (trace * 10) + 5;
        throw new System.InvalidOperationException();
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = false && ((a, b) = Pair(1)).Item1 > 0;
        _ = true && ((a, b) = Pair(2)).Item1 > 0;
        _ = true || ((a, b) = Pair(3)).Item1 > 0;
        bool consumed = false || ((a, b) = Pair(4)).Item1 > 0;
        _ = false && ((a, b) = ThrowingPair()).Item1 > 0;
        try
        {
            _ = true && ((a, b) = ThrowingPair()).Item1 > 0;
        }
        catch (System.InvalidOperationException)
        {
        }

        return (trace * 100) + (a * 10) + b + (consumed ? 0 : 10000);
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(24544, result.Value)
    }

    @Fact
    func CoalesceOperand_HostsDeconstructionForDiscardAndConsumedValues() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value + 1);
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        int? present = 7;
        int? absent = null;
        int first = present ?? ((a, b) = Pair(1)).Item1;
        int second = absent ?? ((a, b) = Pair(2)).Item1;
        _ = absent ?? ((a, b) = Pair(3)).Item1;
        return (trace * 10000) + (first * 1000) + (second * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(237234, result.Value)
    }

    @Fact
    func ConditionalAccessOperands_HostDeconstructionOnlyForNonNullReceivers() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    private int Observe(int value)
    {
        trace = (trace * 10) + 5;
        return value;
    }

    private Probe? Receiver(bool present)
    {
        trace = (trace * 10) + 9;
        return present ? this : null;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = Receiver(false)?.Observe(((a, b) = Pair(1)).Item1);
        int? observed = Receiver(true)?.Observe(((a, b) = Pair(2)).Item1);
        int[]? missingValues = null;
        int[] values = new[] { 0, 1, 2, 3 };
        _ = missingValues?[((a, b) = Pair(3)).Item1];
        int? indexed = values?[((a, b) = Pair(1)).Item1];
        return (trace * 1000) + (a * 100) + (b * 10) +
            (observed ?? 0) + (indexed ?? 0);
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(99251113, result.Value)
    }

    @Fact
    func ConditionalExtensionCall_HostsDeconstructionInsideGuardedCall() {
        let rendered = Render(`public static class ProbeExtensions
{
    public static int Observe(this Probe probe, int value) => probe.Record(value);
}

public sealed class Probe
{
    private int trace;
    private int reads;

    private Probe? Current
    {
        get
        {
            trace = (trace * 10) + 9;
            reads++;
            return reads == 2 ? this : null;
        }
    }

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    public int Record(int value)
    {
        trace = (trace * 10) + 5;
        return value;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        _ = Current?.Observe(((a, b) = Pair(1)).Item1);
        int? observed = Current?.Observe(((a, b) = Pair(2)).Item1);
        return (trace * 100) + (a * 10) + b + (observed ?? 0);
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(992524, result.Value)
    }

    @Fact
    func VoidConditionalInstanceCall_HostsDeconstructionInsideGuardedStatement() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;

    private Probe? Receiver(bool present)
    {
        trace = (trace * 10) + 9;
        return present ? this : null;
    }

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    private (int, int) ThrowingPair()
    {
        trace = (trace * 10) + 7;
        throw new System.InvalidOperationException();
    }

    private void Accept((int, int) pair)
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        Receiver(false)?.Accept(((a, b) = Pair(1)));
        Receiver(true)?.Accept(((a, b) = Pair(2)));
        Receiver(false)?.Accept(((a, b) = ThrowingPair()));
        try
        {
            Receiver(true)?.Accept(((a, b) = ThrowingPair()));
        }
        catch (System.InvalidOperationException)
        {
        }

        return (trace * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(992599722, result.Value)
    }

    @Fact
    func VoidConditionalExtensionCall_HostsDeconstructionInsideGuardedStatement() {
        let rendered = Render(`public static class ProbeExtensions
{
    public static void Accept(this Probe probe, (int, int) pair) =>
        probe.Record();
}

public sealed class Probe
{
    private int trace;

    private Probe? Receiver(bool present)
    {
        trace = (trace * 10) + 9;
        return present ? this : null;
    }

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    public void Record()
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        Receiver(false)?.Accept(((a, b) = Pair(1)));
        Receiver(true)?.Accept(((a, b) = Pair(2)));
        return (trace * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(992522, result.Value)
    }

    @Fact
    func VoidConditionalInstanceCall_CapturesChangingPropertyReceiverOnce() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;
    private int reads;

    private Probe? Current
    {
        get
        {
            trace = (trace * 10) + 9;
            reads++;
            return reads == 1 ? this : null;
        }
    }

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    private void Accept((int, int) pair)
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        Current?.Accept(((a, b) = Pair(1)));
        Current?.Accept(((a, b) = Pair(2)));
        return (trace * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(915911, result.Value)
    }

    @Fact
    func VoidConditionalExtensionCall_CapturesChangingPropertyReceiverOnce() {
        let rendered = Render(`public static class ProbeExtensions
{
    public static void Accept(this Probe probe, (int, int) pair) =>
        probe.Record();
}

public sealed class Probe
{
    private int trace;
    private int reads;

    private Probe? Current
    {
        get
        {
            trace = (trace * 10) + 9;
            reads++;
            return reads == 1 ? this : null;
        }
    }

    private (int, int) Pair(int value)
    {
        trace = (trace * 10) + value;
        return (value, value);
    }

    public void Record()
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        Current?.Accept(((a, b) = Pair(1)));
        Current?.Accept(((a, b) = Pair(2)));
        return (trace * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(915911, result.Value)
    }

    @Fact
    func VoidConditionalInstanceCall_CapturesMutableFieldBeforeArguments() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;
    private Probe? current;

    private (int, int) Pair()
    {
        trace = (trace * 10) + 1;
        current = null;
        return (1, 1);
    }

    private void Accept((int, int) pair)
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        current = this;
        current?.Accept(((a, b) = Pair()));
        return (trace * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(1511, result.Value)
    }

    @Fact
    func VoidConditionalInstanceCall_CapturesRefLocalAliasBeforeArguments() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;
    private Probe? current;

    private (int, int) Pair()
    {
        trace = (trace * 10) + 1;
        current = null;
        return (1, 1);
    }

    private void Accept((int, int) pair)
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        current = this;
        ref Probe? alias = ref current;
        alias?.Accept(((a, b) = Pair()));
        return trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(15, result.Value)
    }

    @Fact
    func VoidConditionalInstanceCall_CapturesRefReadonlyAliasBeforeArguments() {
        let rendered = Render(`public sealed class Probe
{
    private int trace;
    private Probe? current;

    private (int, int) Pair()
    {
        trace = (trace * 10) + 1;
        current = null;
        return (1, 1);
    }

    private void Accept((int, int) pair)
    {
        trace = (trace * 10) + 5;
    }

    public int Run()
    {
        int a = 0;
        int b = 0;
        current = this;
        ref readonly Probe? alias = ref current;
        alias?.Accept(((a, b) = Pair()));
        return trace;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(15, result.Value)
    }

    @Fact
    func ConditionalPostfix_DiscardExecutesOnlySelectedBranch() {
        let rendered = Render(`public static class Probe
{
    public static int Run()
    {
        int i = 0;
        int j = 0;
        bool pickFirst = true;
        _ = pickFirst ? i++ : j++;
        return (i * 10) + j;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe.Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(10, result.Value)
    }

    @Fact
    func DeconstructionRhsPostfix_ExecutesExactlyOnce() {
        let rendered = Render(`public sealed class Probe
{
    private int calls;

    private (int, int) Next(int marker)
    {
        calls++;
        return (marker + 1, marker + 2);
    }

    private static int Observe((int, int) value) => value.Item1;

    public int Run()
    {
        int i = 0;
        int a = 0;
        int b = 0;
        _ = Observe(((a, b) = Next(i++)));
        return (calls * 1000) + (i * 100) + (a * 10) + b;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(1112, result.Value)
    }

    @Fact
    func SwitchArmIncrement_DiscardKeepsEffectsBranchLocal() {
        let rendered = Render(`public static class Probe
{
    public static int Run()
    {
        int i = 0;
        int j = 0;
        int k = 0;
        int l = 0;
        _ = 0 switch
        {
            0 => i++,
            _ => j++,
        };
        _ = 0 switch
        {
            0 => ++k,
            _ => ++l,
        };
        return (i * 1000) + (j * 100) + (k * 10) + l;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe.Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(1010, result.Value)
    }

    @Fact
    func SwitchArmPostfixCall_PreservesOldValueAndOperandOrder() {
        let rendered = Render(`public static class Probe
{
    private static int observed;

    private static int Observe(int before, int after)
    {
        observed = ((before + 1) * 10) + after;
        return observed;
    }

    public static int Run()
    {
        int i = 0;
        _ = 0 switch
        {
            0 => Observe(i++, i),
            _ => 0,
        };
        return observed;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe.Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(11, result.Value)
    }

    @Fact
    func ConditionalPostfixCall_PreservesOldValueAndOperandOrder() {
        let rendered = Render(`public static class Probe
{
    private static int observed;

    private static int Observe(int before, int after)
    {
        observed = ((before + 1) * 10) + after;
        return observed;
    }

    public static int Run()
    {
        int i = 0;
        _ = true ? Observe(i++, i) : 0;
        return observed;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe.Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(11, result.Value)
    }

    @Fact
    func ShortCircuitedPostfix_DiscardRunsOnlyEvaluatedOperands() {
        let rendered = Render(`#nullable enable

public sealed class Probe
{
    private int Observe(int value) => value;

    public static int Run()
    {
        int i = 0;
        int j = 0;
        int? present = 1;
        int? missing = null;
        Probe? absent = null;
        _ = present ?? i++;
        _ = missing ?? j++;
        _ = absent?.Observe(i++);
        return (i * 10) + j;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe.Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(1, result.Value)
    }

    @Fact
    func ThrowingGetter_IsStillEvaluated() {
        let rendered = Render(`public sealed class Probe
{
    private int Value => throw new System.InvalidOperationException("discarded");

    public int Run()
    {
        _ = Value;
        return 1;
    }
}`)
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.IsType[InvalidOperationException](result.UnhandledException)
    }

    @Fact
    func NullableForgiveness_DoesNotSuppressRuntimeEvaluation() {
        let rendered = Render(`#nullable enable

public static class Probe
{
    public static int Run(string? value)
    {
        _ = value!.Length;
        return 1;
    }
}`)
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = value!!.Length", StringComparison.Ordinal)
        )
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe.Run(nil)")
        Assert.IsType[NullReferenceException](result.UnhandledException)
    }

    @Fact
    func LambdaBodies_ReuseStatementDiscardTranslation() {
        let rendered = Render(`using System;

public sealed class Probe
{
    private int state;

    private int Touch(int value)
    {
        state = (state * 10) + value;
        return state;
    }

    public int Run()
    {
        Action expressionBody = () => _ = Touch(4);
        Action blockBody = () => { _ = Touch(5); };
        expressionBody();
        blockBody();
        return state;
    }
}`)
        Assert.Contains("Touch(4)", rendered, StringComparison.Ordinal)
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = Touch(5)", StringComparison.Ordinal)
        )
        TranslationTestValidation.AssertBinds(rendered)
        let result = EmittedOracle.Evaluate(rendered + Environment.NewLine + "Probe().Run()")
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Null(result.UnhandledException)
        Assert.Equal(45, result.Value)
    }

    @Fact
    func AsyncMethod_DiscardedAwaitRemainsAwaited() {
        let rendered = Render(`using System.Threading.Tasks;

public static class Probe
{
    public static async Task<int> Run()
    {
        _ = await Task.FromResult(7);
        return 1;
    }
}`)
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = await Task.FromResult(7)", StringComparison.Ordinal)
        )
        TranslationTestValidation.AssertBinds(rendered)
    }

    @Fact
    func IteratorBody_DiscardedCallRemainsEvaluated() {
        let rendered = Render(`using System.Collections.Generic;

public sealed class Probe
{
    private int state;

    private int Touch(int value)
    {
        state = value;
        return state;
    }

    public IEnumerable<int> Run()
    {
        _ = Touch(7);
        yield return state;
    }
}`)
        Assert.Contains(
            rendered.Split('\n'),
            (line string) -> line.TrimStart().StartsWith("_ = Touch(7)", StringComparison.Ordinal)
        )
        Assert.Contains("yield state", rendered, StringComparison.Ordinal)
        TranslationTestValidation.AssertBinds(rendered)
    }

    shared {
        private func Render(source string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            return GSharpPrinter.Print(unit)
        }
    }
}
