// <copyright file="Issue6991ParameterlessInitializerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6991ParameterlessInitializerTests {
    @Fact
    func ImplicitZeroConstructionSkipsPrimaryParameterConversions() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public struct Wrapper {
    public static int Calls;
    public int Value;
    public static implicit operator Wrapper(int value) {
        Calls++;
        return new Wrapper { Value = value + 1 };
    }
}
public struct Field(int x) { public int? X = x; public int V; }
public struct Property(int x) { public int? X { get; set; } = x; public int V; }
public struct Boxed(int x) { public object X = x; public int V; }
public struct Converted(int x) { public Wrapper X = x; public int V; }
public static class Demo {
    public static string Run() {
        var field = new Field { V = 5 };
        var property = new Property { V = 6 };
        var boxed = new Boxed { V = 7 };
        var converted = new Converted { V = 8 };
        return $"{field.X.HasValue}:{property.X.HasValue}:{object.ReferenceEquals(boxed.X, null)}:" +
               $"{converted.X.Value}:{Wrapper.Calls}:{field.V + property.V + boxed.V + converted.V}";
    }
}
`, strictIl: true, expectedOutput: "False:False:True:0:0:26")
    }

    @Fact
    func ImplicitZeroPrimaryParametersKeepInitOnlyLiterals() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public struct Item(int x) {
    public int X = x;
    public int V { get; init; }
}
public readonly struct Required(int x = 0) {
    public readonly int X = x;
    public required int V { get; init; }
}
public struct Nonzero(int x = 7) {
    public int X = x;
    public int V;
}
public static class Demo {
    public static string Run() {
        var a = new Item { V = 5 };
        var b = new Required { V = 6 };
        var c = new Nonzero { V = 8 };
        return $"{a.X}:{a.V}:{b.X}:{b.V}:{c.X}:{c.V}";
    }
}
`, strictIl: true, expectedOutput: "0:5:0:6:0:8")
        Assert.Contains("Item{V: 5}", translated)
        Assert.Contains("Required{V: 6}", translated)
        Assert.Contains("default(Nonzero)", translated)
    }

    @Fact
    func UnambiguousHeadBracesStayBare() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public record Leaf(int Kind);
public static class Demo {
    public static string Run() {
        object value = new Leaf(1);
        int n = 0;
        foreach (int i in new[] { 1, 2 }) { n += i; }
        if (value is Leaf { Kind: 1 } leaf && leaf.Kind == 1) { n++; }
        if (value is Leaf { Kind: var kind }) { n += kind; }
        switch (value) {
            case Leaf item when item is Leaf { Kind: 1 }: n++; break;
        }
        return n.ToString();
    }
}
`, strictIl: true, expectedOutput: "6")
        Assert.Contains("in []int32{1, 2}", translated)
        Assert.DoesNotContain("if (value is Leaf", translated)
        Assert.Contains("if value is Leaf { Kind: var kind } {", translated)
        Assert.DoesNotContain("when (item is Leaf", translated)
    }

    @Fact
    func FiltersCheckedExpressionsAndCollectionHeadsKeepTheirBraces() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Collections.Generic;

public struct S {
    public int V;
    public S() { V = -1; }
    public int this[int offset] => V + offset;
}
public record struct R(int X);
public static class Demo {
    public static string Run() {
        int n = 0;
        try { throw new Exception(); }
        catch (Exception) when (new S { V = 0 }.V == 1) { n += 100; }
        catch (Exception) { n++; }
        if (checked(new S { V = 1 }.V + 1) == 2) { n += 2; }
        if ((default(R) with { X = 1 }) == default(R)) { n += 100; }
        var list = new List<int>();
        if (list == new List<int> { ++n }) { n += 100; }
        if (new Dictionary<int, int> { { 1, 2 } }[1] == 2) { n++; }
        if (new HashSet<int> { 1 }.Contains(1)) { n++; }
        for (var s = new S { V = 1 }; s.V < 3; s.V++) { n += s.V; }
        for (var i = default(S)[new S { V = 1 }.V]; i < 2; i++) { n++; }
        return n.ToString();
    }
}
`, strictIl: true, expectedOutput: "10")
    }

    @Fact
    func KeepsEquivalentPrimaryStructLiteralsAndPreservesSetterEffects() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(
            `public struct Item { public int V; }
public record struct Plain(int X) { public int V { get; set; } }
public record struct Init(int X) { public int V { get; init; } }
public record struct Nested(int X) { public Item I; }
public struct Captured(int x) {
    public int X => x;
    public int V;
}
public struct Auto(int x) { public int X { get; set; } = x; }
public struct Effect(int x) { public int V = Demo.Next(); }
public record struct Custom(int X) {
    public int F = 6;
    public int Log;
    public int Value { get => Log; set => Log = value + 1; }
}
public struct Primary(int x) {
    public int A = x + 5;
    public int F = 6;
}
public record struct Initialized(int X) { public int F = 9; }
public static class Demo {
    static int count;
    public static int Next() => ++count;
    public static string Run() {
        var p = new Plain { V = 5 };
        var i = new Init { V = 5 };
        var n = new Nested { I = { V = 5 } };
        var c = new Custom { Value = 5 };
        var captured = new Captured { V = 5 };
        var auto = new Auto { X = 5 };
        var effect = new Effect { V = 5 };
        var s = new Primary();
        var r = new Initialized();
        return $"{p.V}:{i.V}:{n.I.V}:{c.F}:{c.Log}:{captured.X}:{captured.V}:{auto.X}:{effect.V}:{count}:{s.A}:{s.F}:{r.F}";
    }
}
`,
            strictIl: true,
            expectedOutput: "5:5:5:0:6:0:5:5:5:0:0:0:0"
        )
        Assert.Contains("Plain{V: 5}", translated)
        Assert.Contains("Init{V: 5}", translated)
        Assert.Contains("Nested{I:", translated)
        Assert.Contains("Captured{V: 5}", translated)
        Assert.Contains("Auto{X: 5}", translated)
    }

    @Fact
    func ImplicitParameterlessConstructionStartsFromZeroForPrimaryStructs() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public struct S(int a) {
    public int A = a + 5;
    public int F = 6;
    public int V;
}
public record struct R(int A) { public int V = 9; }
public static class Demo {
    public static string Run() {
        var s = new S { V = 5 };
        var r = new R { A = 5 };
        return $"{s.A}:{s.F}:{s.V}:{r.A}:{r.V}";
    }
}
`, strictIl: true, expectedOutput: "0:0:5:5:0")
    }

    @Fact
    func InitializerSuffixesRemainExpressionsInControlHeads() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System.Collections.Generic;

public struct S {
    public int V;
    public S() { V = -1; }
    public S(int ignored) { V = -2; }
    public int this[int offset] => V + offset;
}
public class Bag {
    public int Count;
    public Bag(int ignored) {}
    public IEnumerator<int> GetEnumerator() {
        for (int i = 0; i < Count; i++) yield return 1;
    }
}
public static class Demo {
    public static string Run() {
        int n = 0;
        if (new S { V = 0 }.V == 1) { n += 100; }
        if (n == 0 ? new S { V = 2 }[3] == 5 : new S { V = 2 }.V == 3) { n++; }
        while (1 == new S { V = 0 }.V) { n += 100; break; }
        for (int i = 0; i < 2; i = new S(0) { V = i + 1 }.V) { n++; }
        foreach (int i in new Bag(0) { Count = 3 }) { n += i; }
        switch (new S { V = 2 }.V) {
            case 2 when new S(0) { V = 3 }.V == 3: n += 4; break;
            default: n += 100; break;
        }
        int value = new S { V = 5 }.V switch {
            5 when new S { V = 1 }.V == 1 => 7,
            _ => 100
        };
        n += new S(0) { V = 1 }.V == 1 ? 8 : 100;
        return $"{n}:{value}";
    }
}
`, strictIl: true, expectedOutput: "18:7")
    }

    @Fact
    func InitializersRunTheSelectedConstructorBeforeWritingMembers() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System.Collections.Generic;

public class Primary<T>(int n) {
    public int Original = n;
    public int Value { get; init; }
    public required string Name { get; init; }
    public List<int> Items = new();
    public Primary() : this(3) { Original += 1; }
}
public record Record(int Original) {
    public int Value { get; init; }
    public Record() : this(5) {}
}
public struct Value {
    public int Original = 7;
    public int Other;
    public Value() { Original += 1; }
}
public struct Plain { public int Other; }
public record struct RecordValue {
    public int Original, Other;
    public RecordValue() { Original = 10; }
}
public class Holder { public Value Value; }
public static class Demo {
    public static string Run() {
        Primary<int> p = new() { Value = 2, Name = "p", Items = { 9 } };
        var r = new Record { Value = 6 };
        var copy = r with { Value = 8 };
        var h = new Holder { Value = new Value() { Other = 1 } };
        var empty = new Value {};
        var plain = new Plain { Other = 2 };
        var recordValue = new RecordValue { Other = 4 };
        return $"{p.Name}:{p.Original}:{p.Value}:{p.Items[0]}:{r.Original}:{r.Value}:{copy.Original}:{copy.Value}:" +
               $"{h.Value.Original}:{h.Value.Other}:{empty.Original}:{default(Value).Original}:{plain.Other}:" +
               $"{recordValue.Original}:{recordValue.Other}";
    }
}
`, strictIl: true, expectedOutput: "p:4:2:9:5:6:5:8:8:1:8:0:2:10:4")
    }

    @Fact
    func ImportedTypesAlreadyRunTheParameterlessConstructorInLiterals() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using ImportedLib;
public static class Demo {
    public static string Run() {
        var c = new Imported<int> { Value = 5 };
        var s = new ImportedValue { Value = 6 };
        return $"{c.Original}:{c.Value}:{s.Original}:{s.Value}";
    }
}
`, library: `namespace ImportedLib;
public class Imported<T>(int n) {
    public int Original = n, Value;
    public Imported() : this(8) {}
}
public struct ImportedValue {
    public int Original = 9, Value;
    public ImportedValue() {}
}
`, strictIl: true, expectedOutput: "8:5:9:6")
        Assert.Contains("Imported[int32]{Value: 5}", translated)
        Assert.Contains("ImportedValue{Value: 6}", translated)
    }

    @Fact
    func ExpressionTreeKeepsTheSelectedConstructor() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Linq.Expressions;

public class Primary(int n) {
    public int Original = n;
    public int Value;
    public Primary() : this(3) {}
}
public static class Demo {
    public static string Run() {
        Expression<Func<Primary>> expression = () => new Primary { Value = 5 };
        var value = expression.Compile()();
        return $"{value.Original}:{value.Value}";
    }
}
`, strictIl: true, expectedOutput: "3:5")
    }
}
