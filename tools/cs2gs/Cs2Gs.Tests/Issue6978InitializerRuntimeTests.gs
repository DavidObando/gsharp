// <copyright file="Issue6978InitializerRuntimeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6978InitializerRuntimeTests {
    @Fact
    func NarrowCollectionElementsUseTheTypedAdd() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System.Collections.Generic;

public class Bucket {
    public List<byte> Small { get; } = new List<byte>();
}
public static class Demo {
    public static string Run() {
        var bucket = new Bucket { Small = { 6 } };
        return $"{new List<byte>{1}[0]}:{new List<sbyte>{-1}[0]}:" +
               $"{new HashSet<ushort>{2}.Contains(2)}:{new List<short>{3}[0]}:" +
               $"{new Dictionary<byte, short>{{4, 5}}[4]}:{bucket.Small[0]}:{new List<long>{7}[0]}";
    }
}
`, strictIl: true, expectedOutput: "1:-1:True:3:5:6:7")
    }

    @Fact
    func CovariantArrayElementsKeepTheirIdentity() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Collections.Generic;

public static class Demo {
    public static string Run() {
        var strings = new[] { "a", "b" };
        var exceptions = new[] { new InvalidOperationException("e") };
        var list = new List<object[]> { strings, new object[] { 1 } };
        var errors = new List<Exception[]> { exceptions };
        var dictionary = new Dictionary<string, object[]> { { "key", strings } };
        return $"{ReferenceEquals(strings, list[0])}:{list[1][0]}:" +
               $"{ReferenceEquals(exceptions, errors[0])}:{ReferenceEquals(strings, dictionary["key"])}";
    }
}
`, strictIl: true, expectedOutput: "True:1:True:True")
    }

    @Fact
    func ConstantExpressionsUseTheAddParameterType() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System.Collections.Generic;

public enum Flag { Clear, Set }
public static class Demo {
    const int K = 4;
    public static string Run() {
        var bytes = new List<byte> { 1 + 2, K, K + 1 };
        var integers = new List<uint> { 1 << 3 };
        var dictionary = new Dictionary<byte, short> { { 1 + 1, 2 * 3 } };
        var flags = new List<Flag> { 0 };
        var control = new List<byte>();
        control.Add(K + 1);
        return $"{bytes[0]}:{bytes[1]}:{bytes[2]}:{integers[0]}:{dictionary[2]}:{flags[0]}:{control[0]}";
    }
}
`, strictIl: true, expectedOutput: "3:4:5:8:6:Clear:5")
    }

    @Fact
    func CollectionExpressionsPreserveCovarianceAndEvaluationOrder() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System;
using System.Collections.Generic;

public static class Demo {
    static string trace = "";
    static string[] Next(string s) { trace += s; return new[] { s }; }
    static object[][] Spread() { trace += "s"; return new[] { new object[] { "spread" } }; }
    static object Take(List<object[]> value) => value[0][0];
    static List<object[]> Return() => [new[] { "d", "e" }];
    public static string Run() {
        List<object[]> direct = [new[] { "a" }];
        var v = new[] { "b" };
        List<object[]> mixed = [v, new object[] { 1 }];
        List<Exception[]> errors = [new[] { new ArgumentException("c") }];
        var arg = Take([new[] { "f" }]);
        var cast = (List<object[]>)[new[] { "g" }];
        var nested = new Dictionary<string, List<object[]>> { { "key", [new[] { "h" }] } };
        List<object[]> ordered = [Next("i"), ..Spread(), Next("j")];
        return $"{direct[0][0]}:{ReferenceEquals(v, mixed[0])}:{mixed[1][0]}:{errors[0][0].Message}:" +
               $"{arg}:{Return()[0][1]}:{cast[0][0]}:{nested["key"][0][0]}:{ordered[1][0]}:{trace}";
    }
}
`, strictIl: true, expectedOutput: "a:True:1:c:f:e:g:h:spread:isj")
    }

    @Fact
    func CollectionExpressionsConvertEnumZeroAndNullableConstants() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`using System.Collections.Generic;

public enum Flag { Clear, Set }
public static class Demo {
    public static string Run() {
        List<Flag> flags = [0];
        List<byte?> bytes = [1 + 1, null];
        return $"{flags[0]}:{bytes[0]}:{bytes[1].HasValue}";
    }
}
`, strictIl: true, expectedOutput: "Clear:2:False")
    }

    @Fact
    func ObjectInitializerRunsTheParameterlessChainedConstructor() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`public class Item {
    public int Value, Original;
    public Item(int n) { Original = n; }
    public Item() : this(3) {}
}
public static class Demo {
    public static string Run() {
        var item = new Item() { Value = 5 };
        return $"{item.Value}:{item.Original}";
    }
}
`, strictIl: true, expectedOutput: "5:3")
    }
}
