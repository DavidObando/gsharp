// <copyright file="Issue6991ParameterlessInitializerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6991ParameterlessInitializerTests {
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
