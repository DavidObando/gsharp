// <copyright file="Issue6938NullableDisabledTranslationTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

class Issue6938NullableDisabledTranslationTests {
    @Fact
    func GuardedNullableValueInWarningOnlyQuotedLetKeepsItsValueType() {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
#nullable enable warnings
using System.Linq;
public static class Demo {
    public static string Run() {
        var xs = new int?[] { null, 2 }.AsQueryable();
        var q = from x in xs let k = x where k != null
                select new { A = k + 1, V = k.Value, D = k ?? 7 };
        var value = q.Single();
        return $"{value.A}:{value.V}:{value.D}";
    }
}
`, expectedOutput: "3:2:2", referenceQueryable: true)
    }

    @Theory
    @InlineData(`
        var q = from p in ps let f = ps.FirstOrDefault(x => x.Id == 2) select new { f, p.Id };
        foreach (var g in q.GroupBy(x => x.f)) output = (g.Key.Id + g.Count()).ToString();
        `, "4")
    @InlineData(`
        var q = from p in ps let a = p.Q let b = a == null ? null : a.Q
                let c = b == null ? null : b.N where c != null select new { b, c };
        foreach (var g in q.GroupBy(x => x.b)) output = g.Key.N;
        `, "deep")
    @InlineData(`
        var q = from p in ps let n = p.Q == null ? null : p.Q.N select new { p.Id, n };
        foreach (var g in q.GroupBy(x => x.n)) output += (g.Key ?? "nil") + g.Count() + "|";
        foreach (var n in q.Select(x => x.n)) output += (n ?? "z") + "|";
        `, "ab1|nil1|ab|z|")
    func InferredQuotedCallbackKeepsNullableAnonymousMember(queries string, expected string) {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System.Linq;
public class P {
    public int Id { get; set; }
    public string N { get; set; }
    public P Q { get; set; }
}
public static class Demo {
    public static string Run() {
        var ps = new[] {
            new P { Id = 2, Q = new P { N = "ab", Q = new P { N = "deep" } } },
            new P { Id = 1 }
        }.AsQueryable();
        string output = "";
        QUERIES
        return output;
    }
}
`.Replace("QUERIES", queries), expectedOutput: expected, referenceQueryable: true)
    }

    @Theory
    @InlineData("from x in xs join y in ys on x equals y select x + y", "Join:4")
    @InlineData("from x in xs join y in ys on x equals y where x == 2 select x + y", "Select:4")
    @InlineData("from x in xs let y = x * 2 let z = y * 3 select x + z", "Select:7,14")
    @InlineData("from x in xs from y in ys select x + y", "SelectMany:3,4")
    @InlineData("from x in xs let y = x * 2 select x + y into z where z > 3 select z + 1", "Select:7")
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

    @Theory
    @InlineData("x == \"x\" ? null : x", "fallback,y")
    @InlineData("xs.FirstOrDefault(p => p == \"missing\")", "fallback,fallback")
    func QuotedLetInfersNullableMember(selector string, expected string) {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System.Linq;
public static class Demo {
    public static string Run() {
        var xs = new[] { "x", "y" }.AsQueryable();
        IQueryable<string> q = from x in xs let y = ` + selector + `
                               let z = y ?? "fallback" select z;
        return string.Join(",", q.ToArray());
    }
}
`, expectedOutput: expected, referenceQueryable: true)
    }

    @Fact
    func GuardedQuotedLetFeedsMaterializersAndContinuations() {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System.Linq;
public static class Demo {
    public static string Run() {
        var xs = new[] { "ab", "missing", "cd" }.AsQueryable();
        var plain = from x in xs let n = x == "missing" ? null : x
                    where n != null let key = (n)
                    select new { n = key, Length = key.Length };
        var dictionary = plain.ToDictionary(x => x.n, x => x.Length);
        var grouped = from x in xs let n = x == "missing" ? null : x
                      where n != null group x by n into g
                      select new { g.Key, Count = g.Count() };
        var continued = from x in xs let n = x == "missing" ? null : x
                        where n != null select n into k let length = k.Length
                        select new { k, length };
        return dictionary["ab"] + ":" + grouped.First().Key.Length + ":" +
               continued.ToList().Sum(x => x.length);
    }
}
`, expectedOutput: "2:2:4", referenceQueryable: true)
    }

    @Fact
    func OuterExpressionTreeDoesNotQuoteEnumerableSelectors() {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
public static class Demo {
    public static string Run() {
        Expression<Func<IEnumerable<int>, IEnumerable<int>>> e =
            s => from a in s let b = a + 1 from c in new[] { 10, 20 } select b * c;
        return string.Join(",", e.Compile()(new[] { 1, 2 }).ToArray());
    }
}
`, expectedOutput: "20,40,30,60")
    }

    @Fact
    func ImportedIndexerStoresNullWithoutWideningReceiverType() {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System.Collections.Generic;
public static class Demo {
    public static string Run() {
        var d = new Dictionary<string, string>();
        List<string> l = new List<string> { "before" };
        d["k"] = null;
        l[0] = null;
        return (d["k"] == null ? "nil" : d["k"]) + "|" + (l[0] == null ? "nil" : l[0]);
    }
}
`, expectedOutput: "nil|nil")
    }

    @Fact
    func NullableImportedIndexerLeavesNullLiteralsUntyped() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Collections.Generic;
public static class Demo {
    public static string Run() {
        var response = new Dictionary<string, object?> {
            ["init"] = null,
            ["initSuppressed"] = (null)!
        };
        var nested = new Dictionary<string, Dictionary<string, object?>> {
            ["outer"] = new Dictionary<string, object?> { ["nestedInit"] = null! }
        };
#nullable disable
        response["plain"] = null;
        response["suppressed"] = (null)!;
        nested["outer"]["nested"] = null;
        return response["init"] == null && response["initSuppressed"] == null &&
               response["plain"] == null && response["suppressed"] == null &&
               nested["outer"]["nestedInit"] == null && nested["outer"]["nested"] == null ? "nil" : "not nil";
    }
}
`, expectedOutput: "nil")
        Assert.DoesNotContain("default(object", printed)
        Assert.Contains(`response["plain"] = nil`, printed)
        Assert.Contains(`nested["outer"]["nested"] = nil`, printed)
    }

    @Fact
    func Control_SourceIndexerAlreadyStoresNullOnMain() {
        let _ = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
public class Box {
    private string stored = "a";
    public string this[int index] {
        get => stored;
        set => stored = value;
    }
}
public static class Demo {
    public static string Run() {
        var b = new Box();
        b[0] = null;
        return b[0] == null ? "nil" : b[0];
    }
}
`, expectedOutput: "nil")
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
    // Control: the embedded assignment already returns the RHS on main.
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
