// <copyright file="Issue7267QueryableNullableMemberTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

/// Issue #7267: an inferred Queryable selector keeps a nullable anonymous member nullable.
class Issue7267QueryableNullableMemberTests {
    @Theory
    @InlineData(`var q = from p in ps let f = ps.FirstOrDefault(x => x.Id == 99) select new { f, p.Id };
foreach (var g in q.GroupBy(x => x.f)) Out((g.Key == null ? "nil" : "set") + g.Count());`, "nil2\n", " P? {")
    @InlineData(`var nested = from p in ps let a = p.Q let b = a == null ? null : a.Q select new { p.Id, b };
foreach (var g in nested.GroupBy(x => x.b)) Out((g.Key == null ? "nil" : "set") + g.Count());`, "set1\nnil1\n", " P? {")
    @InlineData(`var names = from p in ps let n = p.Q == null ? null : p.Q.N select new { p.Id, n };
foreach (var g in names.GroupBy(x => x.n)) Out((g.Key ?? "nil") + g.Count());
foreach (var n in names.Select(x => x.n)) Out(n ?? "z");`, "ab1\nnil1\nab\nz\n", " string? {")
    func InferredSelectorsKeepNullableMembers(body string, expected string, result string) {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System;
using System.Linq;
class P {
    public int Id { get; set; }
    public string N { get; set; }
    public P Q { get; set; }
}
public static class Demo {
    static string log = "";
    static void Out(object value) => log += value + "\n";
    public static string Run() {
        log = "";
        var ps = new[] {
            new P { Id = 2, Q = new P { N = "ab", Q = new P { N = "deep" } } },
            new P { Id = 1 }
        }.AsQueryable();
        BODY
        return log;
    }
}
`.Replace("BODY", body), expectedOutput: expected, referenceQueryable: true, strictIl: false)
        Assert.Contains(result, translated)
        Assert.DoesNotContain("return x.b!!", translated)
        Assert.DoesNotContain("return x.f!!", translated)
        Assert.DoesNotContain("return x.n!!", translated)
    }

    /// A guarded arm keeps the selector result non-null.
    @Theory
    @InlineData(`names.Select(x => x.n != null ? x.n : "z")`)
    @InlineData(`names.Select(x => x.n == null ? "z" : x.n)`)
    @InlineData(`names.Select(x => x.n ?? "z")`)
    @InlineData(`names.Select(x => { if (x.n == null) return "z"; return x.n; })`)
    @InlineData(`names.Select(x => x.n!)`)
    @InlineData(`names.Select(x => (string)x.n)`)
    func AGuardedSelectorResultStaysNonNull(query string) {
        // A block body is not legal in an expression tree.
        let receiver = if query.Contains("{") { "names.AsEnumerable()" } else { "names" }
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System;
using System.Linq;
class P {
    public string N { get; set; }
    public P Q { get; set; }
}
public static class Demo {
    public static string Run() {
        var ps = new[] { new P { Q = new P { N = "ab" } }, new P { Q = new P { N = "c" } } }.AsQueryable();
        var names = from p in ps let n = p.Q == null ? null : p.Q.N select new { p.Q, n };
        var log = "";
        foreach (var v in QUERY) log += v.Length;
        return log;
    }
}
`.Replace(
            "QUERY",
            query.Replace("names.", receiver + ".")
        ), expectedOutput: "21", referenceQueryable: true, strictIl: false)
        Assert.DoesNotContain(" string? {", translated)
    }
}
