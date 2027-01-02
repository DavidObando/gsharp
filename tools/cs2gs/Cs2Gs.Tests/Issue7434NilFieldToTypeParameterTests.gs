// <copyright file="Issue7434NilFieldToTypeParameterTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

/// A nil value passed by value to a `T` parameter stays nil, as in C#.
class Issue7434NilFieldToTypeParameterTests {
    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func ANilValueBesideAnInitializedEventStaysNil(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
using System.Threading;
public sealed class Source {
    public event Action A = delegate { };
    public event Action B = delegate { };
    public event Action D = delegate { };
    Action f = null;
    static void Q<T>(ref T a, T b) => a = b;
    static void Put<T>(ref T slot, T value) => slot = value;
    public string Run() {
        Q(ref A, f);
        Interlocked.Exchange(ref B, f);
        Put(ref D, f);
        return "" + (A == null) + (B == null) + (D == null);
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "TrueTrueTrue", strictIl: false)
    }

    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func ANilFieldPassedToATypeParameterStaysNil(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
using System.Threading;
public sealed class Source {
    Action f = null;
    Action slot;
    static readonly Action s = null;
    static void Q<T>(ref T a, T b) => a = b;
    static bool IsNil<T>(T x) => x == null;
    static void Put<T>(ref T slot, T value) => slot = value;
    public string Run() {
        Action local = null;
        Q(ref slot, f);
        Interlocked.Exchange(ref slot, f);
        Q(ref slot, local);
        Put(ref slot, s);
        return "" + IsNil(f) + IsNil(s) + (slot == null);
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "TrueTrueTrue", strictIl: false)
    }

    /// Guard: a used result and a non-null partner keep the storage types that compile.
    @Fact
    func APromotedValueThatIsNotNilStillCompiles() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable warnings
using System;
using System.Threading;
public sealed class Source {
    Action g = null;
    public event Action A = delegate { };
    string trace = "";
    static T Id<T>(T x) => x;
    static void Same<T>(T a, T b) { }
    public string Run() {
        g = () => trace += "g";
        Id(g)();
        var old = Interlocked.Exchange(ref A, g);
        old();
        Same(g, new Action(() => { }));
        A();
        return trace;
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`, expectedOutput: "gg", strictIl: false)
    }

    /// Guard: `T : U` cannot take a nullable `T`, so the argument keeps its assertion.
    @Fact
    func ATypeParameterConstraintKeepsTheAssertion() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable warnings
using System;
public sealed class Source {
    Action f = null;
    string s = null;
    static void Dep<T, U>(T t, U u) where T : U { }
    public string Run() {
        f = () => { };
        s = "s";
        Dep(f, new object());
        Dep(s, "a");
        return "ok";
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`, expectedOutput: "ok", strictIl: false)
    }
}
