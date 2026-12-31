// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System.Linq
import Xunit

open class Issue7020QuotedQueryTests {
    @Theory
    @InlineData(`public static Expression<Func<int[], bool>> E() => xs => xs.Any(x => x > 0);`)
    @InlineData(
        `public static IQueryable<int[]> Q(IQueryable<int[]> rows) => from xs in rows where xs.Any(x => x > 0) select xs;`
    )
    func NestedDelegateArgument_ReportsLossOfLambdaNode(member string) {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `
using System;
using System.Linq;
using System.Linq.Expressions;
public static class Probe {
    MEMBER
}
`.Replace("MEMBER", member))})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        var _ = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let diagnostic = Assert.Single(
            context.Diagnostics.Where((item TranslationDiagnostic) -> item.Severity == TranslationSeverity.Unsupported)
        )
        Assert.Equal("CS2GS-QUOTED-DELEGATE", diagnostic.DiagnosticId)
        Assert.Contains("instead of a lambda node", diagnostic.Message)
        Assert.Equal(
            "x => x > 0",
            diagnostic.Location!!.SourceTree!!.GetText().ToString(diagnostic.Location!!.SourceSpan)
        )
    }

    @Fact
    func NestedQueryableArgument_StaysAQuotedLambda() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Linq;
using System.Linq.Expressions;
public static class Demo {
    public static string Run() {
        var ps = new[] { 1, 2 }.AsQueryable();
        var qs = new[] { 2 }.AsQueryable();
        var result = ps.Where(p => qs.Any(q => q == 2));
        var where = (MethodCallExpression)result.Expression;
        var outer = (LambdaExpression)((UnaryExpression)where.Arguments[1]).Operand;
        var call = (MethodCallExpression)outer.Body;
        return call.Method.DeclaringType.Name + ":" + call.Arguments[1].NodeType + ":" + result.Count();
    }
}
`, expectedOutput: "Queryable:Quote:2", referenceQueryable: true)
    }

    @Fact
    func UnconstrainedNullComparisonUsesTheCSharpQuotedBoxingConversion() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Linq;
using System.Linq.Expressions;
public static class Demo {
    static IQueryable<T> Q<T>(IQueryable<T> input) => from a in input where a != null select a;
    static IQueryable<T> Ref<T>(IQueryable<T> input) where T : class =>
        from a in input where a != null select a;
    static string Predicate(IQueryable q) =>
        ((UnaryExpression)((MethodCallExpression)q.Expression).Arguments[1]).Operand.ToString();
    public static string Run() {
        var q = Q(new[] { 1, 2 }.AsQueryable());
        return Predicate(q) + ":" + string.Join(",", q) + ":" +
            Predicate(Ref(new[] { "ok" }.AsQueryable()));
    }
}
`, expectedOutput: "a => (Convert(a, Object) != null):1,2:a => (a != null)", referenceQueryable: true)
    }

    @Fact
    func QuotedAnonymousProjectionCarriesOrderedPropertyMembersButNamedRecordsDoNot() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Linq;
using System.Linq.Expressions;
public sealed record Named(int A);
public static class Demo {
    static NewExpression Projection(Expression source) =>
        (NewExpression)((LambdaExpression)((UnaryExpression)((MethodCallExpression)source).Arguments[1]).Operand).Body;
    public static string Run() {
        var source = new[] { 3 }.AsQueryable();
        var q = from x in source select new { A = x, B = x + 1 };
        var body = Projection(q.Expression);
        var text = body.ToString();
        var named = Projection(source.Select(x => new Named(x)).Expression);
        var result = q.Single();
        return text.Substring(text.IndexOf('(')) + ":" + body.Members[0].MemberType + ":" +
            (named.Members == null) + ":" + (result.A + result.B);
    }
}
`, expectedOutput: "(A = x, B = (x + 1)):Property:True:7", referenceQueryable: true)
    }

    @Fact
    func TypedFromUsesTheQueryableCastSelectedByCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Linq;
public static class Demo {
    public static string Run() {
        object[] values = { 3, 4 };
        var q = from int x in values.AsQueryable() select x;
        return q.Expression.ToString() + ":" + string.Join(",", q);
    }
}
`, expectedOutput: "System.Object[].Cast().Select(x => x):3,4", referenceQueryable: true)
    }

    @Fact
    func QuotedStringIndexIsTheCharsGetter() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Linq;
using System.Linq.Expressions;
public sealed class Row {
    public string N => "xyz";
}
public static class Demo {
    public static string Run() {
        var q = from p in new[] { new Row() }.AsQueryable() select p.N[0];
        var selector = ((UnaryExpression)((MethodCallExpression)q.Expression).Arguments[1]).Operand;
        return selector.ToString() + ":" + q.Single();
    }
}
`, expectedOutput: "p => p.N.get_Chars(0):x", referenceQueryable: true)
    }

    @Fact
    func QuotedNullableValueIsAPropertyReadForPrimitiveAndUserStruct() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Linq;
using System.Linq.Expressions;
public struct Pair {
    public int N;
    public Pair(int n) { N = n; }
}
public static class Demo {
    static string Selector(IQueryable q) =>
        ((UnaryExpression)((MethodCallExpression)q.Expression).Arguments[1]).Operand.ToString();
    public static string Run() {
        var ints = from k in new int?[] { 7 }.AsQueryable() select k.Value;
        var pairs = from k in new Pair?[] { new Pair(9) }.AsQueryable() select k.Value.N;
        return Selector(ints) + ":" + ints.Single() + ":" + Selector(pairs) + ":" + pairs.Single();
    }
}
`, expectedOutput: "k => k.Value:7:k => k.Value.N:9", referenceQueryable: true)
    }
}
