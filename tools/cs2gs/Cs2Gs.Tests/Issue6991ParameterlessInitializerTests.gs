// <copyright file="Issue6991ParameterlessInitializerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6991ParameterlessInitializerTests {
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
