// <copyright file="Issue6938NullableDisabledTranslationTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6938NullableDisabledTranslationTests {
    @Theory
    @InlineData("from x in xs join y in ys on x equals y select x + y", "Join:4")
    @InlineData("from x in xs join y in ys on x equals y where x == 2 select x + y", "Select:4")
    @InlineData("from x in xs let y = x * 2 let z = y * 3 select x + z", "Select:7,14")
    @InlineData("from x in xs from y in ys select x + y", "SelectMany:3,4")
    @InlineData("from x in xs where x > 1 select x * 3", "Select:6")
    func QueryableSelectors(query string, expected string) {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System.Linq;
using System.Linq.Expressions;
public static class Demo {
    public static string Run() {
        var xs = new[] { 1, 2 }.AsQueryable();
        var ys = new[] { 2 }.AsQueryable();
        IQueryable<int> q = ` + query + `;
        return ((MethodCallExpression)q.Expression).Method.Name + ":" + string.Join(",", q.ToArray());
    }
}
`, expectedOutput: expected, referenceQueryable: true)
    }

    @Fact
    func SetterAssignsItsValueParameter() {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
public class Box {
    private string stored = "a";
    public string P {
        get => stored;
        set {
            value = value + "!";
            stored = value;
        }
    }
}
public static class Demo {
    public static string Run() {
        var b = new Box();
        b.P = "b";
        return b.P;
    }
}
`, expectedOutput: "b!")
    }

    @Theory
    @InlineData("var y = x.Next.Next = new Node { Value = 7 }; return y.Value.ToString();", "7")
    @InlineData(
        "(x.Next.Next, x.Next.P) = (new Node { Value = 7 }, null); return x.Next.P == null ? x.Next.Next.Value.ToString() : \"not nil\";",
        "7"
    )
    func ChainedPropertyAssignment(body string, expected string) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
public class Node {
    public Node Next { get; set; }
    public int Value { get; set; }
    public string P { get; set; } = "initial";
}
public static class Demo {
    public static string Run() {
        var x = new Node { Next = new Node() };
        ` + body + `
    }
}
`, expectedOutput: expected)
        Assert.Contains("prop P string {", printed)
    }
}
