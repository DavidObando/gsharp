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
}
