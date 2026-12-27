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
