// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import System
import Xunit

open class Issue7049AsyncAsConversionTests {
    @Fact
    func NonNullAsUpcastKeepsImportedTaskResultAndDowncastCanFail() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Threading.Tasks;
using Lib;
public sealed class Success : Message { }
public static class Demo {
    public static string Run() {
        var respond = async (int x) => {
            await Task.Yield();
            return new Success() as Message;
        };
        var ra = new RequestArgs();
        ra.ResponseTask = respond(1);
        object candidate = new object();
        return ra.ResponseTask.GetAwaiter().GetResult().GetType().Name + ":" +
            (candidate as Message == null);
    }
}
`, library: `
using System.Threading.Tasks;
namespace Lib;
public abstract class Message { }
public class RequestArgs { public Task<Message>? ResponseTask { get; set; } }
`, expectedOutput: "Success:True")
        Assert.Contains("cast[Message](Success())", printed, StringComparison.Ordinal)
        Assert.Contains("candidate as Message", printed, StringComparison.Ordinal)
    }

    @Fact
    func AsUpcastInsideQuotedCodeStaysATypeAsNode() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
using System.Linq;
using System.Linq.Expressions;
public class Base { }
public sealed class Derived : Base { }
public static class Demo {
    public static string Run() {
        Expression<Func<Derived, Base>> lambda = d => d as Base;
        var rows = new[] { new Derived() }.AsQueryable();
        var method = rows.Select(d => d as Base);
        var query = from d in rows select d as Base;
        return lambda.Body.NodeType + ":" + Selector(method.Expression) + ":" + Selector(query.Expression);
    }
    private static string Selector(Expression call) {
        var quote = (UnaryExpression)((MethodCallExpression)call).Arguments[1];
        return ((LambdaExpression)quote.Operand).Body.NodeType.ToString();
    }
}
`, referenceQueryable: true, expectedOutput: "TypeAs:TypeAs:TypeAs")
        Assert.DoesNotContain("cast[Base]", printed, StringComparison.Ordinal)
    }
}
