// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

open class Issue7040ExplicitCastTests {
    @Fact
    func IdentityAndNullableUnwrapCannotCallACompetingConstructor() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public struct Box {
    public int Value;
    public Box(object unused) { Value = -1; }
}
public static class Demo {
    public static string Run() {
        Box x = new Box { Value = 4 };
        Box? optional = x;
        return $"{((Box)x).Value}:{((Box)optional).Value}:{new Box(x).Value}";
    }
}
`, expectedOutput: "4:4:-1")
    }

    @Theory
    @InlineData("", "Func<Big> f = () => VALUE; return f().Value;")
    @InlineData("", "(Big, int) pair = (VALUE, -1); return pair.Item1.Value;")
    @InlineData("", "var items = new Big[1]; items[0] = VALUE; return items[0].Value;")
    @InlineData(
        "static IEnumerable<Big> Values(BigInteger input) { yield return VALUE; }",
        "return Values(input).First().Value;"
    )
    @InlineData("", "return Identity(VALUE).Value;")
    func ExplicitConversionPreservesTheSelectedOperatorInValueSinks(member string, body string) {
        let value = "(Big)input"
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
using System.Collections.Generic;
using System.Linq;
using System.Numerics;
public struct Big {
    public int Value;
    public Big(BigInteger n) { Value = -1; }
    public static explicit operator Big(BigInteger n) => new Big { Value = (int)n };
}
public static class Demo {
    static T Identity<T>(T value) => value;
    MEMBER
    static int Read(BigInteger input) { BODY }
    public static string Run() => Read(42).ToString();
}
`.Replace("MEMBER", member).Replace("BODY", body).Replace("VALUE", value), expectedOutput: "42")
    }

    @Fact
    func ExplicitConversionDoesNotCallConstructorAndTypedNullSelectsOverload() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Numerics;
public struct Big {
    public int Value;
    public Big(BigInteger n) { Value = -1; }
    public static explicit operator Big(BigInteger n) => new Big { Value = (int)n };
}
public abstract class Alg { }
public static class Demo {
    static string Pick(Alg? a) => a == null ? "nil" : "alg";
    static string Pick(string? a) => "string";
    public static string Run() {
        BigInteger value = 42;
        return ((Big)value).Value + ":" + new Big(value).Value + ":" + Pick((Alg)null!);
    }
}
`, expectedOutput: "42:-1:nil")
    }
}
