// <copyright file="Issue7441RefElementFromSpanPropertyTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

/// A `ref` return of a span element compiles when the span is a property and the index has a side effect.
class Issue7441RefElementFromSpanPropertyTests {
    // strictIl is false: ILVerify reports ReturnPtrToStack in `get_B`, the getter that returns the span.
    @Fact
    func RefReturn() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
public sealed class Owner {
    int[] a = new[] { 1, 2, 3 };
    string trace = "";
    int p;
    Span<int> B { get { trace += "B"; return a; } }
    ref int Next() => ref B[p++];
    ref int Block() {
        return ref B[p++];
    }
    public string Run() {
        Next() = 10;
        Block() = 20;
        return trace + ":" + p + ":" + a[0] + "," + a[1];
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "BB:2:10,20", strictIl: false)
    }
}
