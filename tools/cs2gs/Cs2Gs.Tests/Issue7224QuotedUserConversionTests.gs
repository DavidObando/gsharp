// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

class Issue7224QuotedUserConversionTests {
    @Fact
    func QuotedUserConversionsRetainTheirNodeAndSelectedOperator() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
public struct Value {
    public int N;
    public Value(int n) { N = -1; }
    public static implicit operator Value(int n) => new Value { N = n };
    public static explicit operator int(Value v) => v.N + 1;
    public static explicit operator long(Value v) => v.N + 2;
}
public static class Demo {
    static T Keep<T>(T value) => value;
    static IEnumerable<Expression<Func<int, Value>>> Items() { yield return x => (Value)x; }
    static string Read(Expression<Func<int, Value>> e) =>
        $"{e.Body.NodeType}:{((UnaryExpression)e.Body).Method.Name}:{e.Compile()(4).N}";
    public static string Run() {
        Expression<Func<int, Value>> local = x => (Value)x;
        (Expression<Func<int, Value>>, int) tuple = (x => (Value)x, 0);
        var array = new Expression<Func<int, Value>>[1];
        array[0] = x => (Value)x;
        var generic = Keep<Expression<Func<int, Value>>>(x => (Value)x);
        Expression<Func<Value, long>> result = x => (long)x;
        return $"{Read(local)}|{Read(tuple.Item1)}|{Read(array[0])}|{Read(Items().First())}|{Read(generic)}|" +
            $"{result.Body.NodeType}:{((UnaryExpression)result.Body).Method.ReturnType.Name}:{result.Compile()(new Value { N = 4 })}";
    }
}
`, expectedOutput: "Convert:op_Implicit:4|Convert:op_Implicit:4|Convert:op_Implicit:4|Convert:op_Implicit:4|Convert:op_Implicit:4|Convert:Int64:6", referenceQueryable: true)
    }
}
