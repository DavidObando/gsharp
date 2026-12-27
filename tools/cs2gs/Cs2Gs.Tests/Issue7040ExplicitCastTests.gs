// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Xunit

open class Issue7040ExplicitCastTests {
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
