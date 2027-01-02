// <copyright file="Issue7295InitializedEventByReferenceTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

/// An initialized event keeps nullable storage. Each by-reference use of it must see the declared type.
class Issue7295InitializedEventByReferenceTests {
    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func ByReferenceUsesOfAnInitializedEventCompileAndShareItsStorage(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
public sealed class Source {
    string trace = "";
    public event Action A = delegate { };
    public static event Action S = delegate { };
    void H() => trace += "h";
    void I() => trace += "i";
    static T Sw<T>(ref T x, T v) where T : Delegate { T previous = x; x = v; return previous; }
    static T P<T>(ref T a, ref T b) => b;
    static void M(in Action x) => x();
    static void G<T>(in T x) where T : Delegate => x.DynamicInvoke();
    // The event changes after the call starts: a reference sees the new handler, a copy does not.
    void Late(in Action x) { A += I; x(); A -= I; }
    void LateGeneric<T>(in T x) where T : Delegate { A += I; x.DynamicInvoke(); A -= I; }
    void Write(ref Action x) => x = I;
    public string Run() {
        A += H;
        S += H;
        Sw(ref A, I)();
        A();
        Action l = H;
        var o = P(ref A, ref l);
        o();
        var e = P(ref l, ref A);
        e();
        M(in A);
        M(in this.A);
        M(in S);
        M(A);
        G(in A);
        G(in S);
        trace += "|";
        Late(in A);
        trace += "|";
        LateGeneric(in A);
        trace += "|";
        Write(ref A);
        A();
        Sw(ref S, I);
        S();
        return trace;
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "hihiiihiih|ii|ii|ii", strictIl: true, rejectedWarning: "GS0536")
    }

    /// A constructed `out` type keeps the type argument where no assertion reaches it.
    /// The translator asserts each invoked element of a `var` list, with or without an event, so GS0536 is allowed.
    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func AnOutListOfAnInitializedEventHasTheDeclaredElementType(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
using System.Collections.Generic;
public sealed class Source {
    string trace = "";
    public event Action A = delegate { };
    void H() => trace += "h";
    static void L<T>(ref T x, out List<T> l) { l = new List<T> { x }; }
    public string Run() {
        A += H;
        L(ref A, out var list);
        list[0]();
        return trace;
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "h", strictIl: true)
    }

    /// IL verification is not strict here: ILVerify rejects the `return ref` of a `ref` parameter, with no event too.
    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func AReferenceResultIsTheEventStorage(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
public sealed class Source {
    string trace = "";
    public event Action A = delegate { };
    void H() => trace += "h";
    static ref T Rf<T>(ref T x) => ref x;
    public string Run() {
        A += H;
        Rf(ref A)();
        Rf(ref A) = H;
        A();
        return trace;
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "hh", strictIl: false)
    }

    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func ANilValueForTheSameTypeParameterKeepsTheNullableStorage(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
using System.Threading;
public sealed class Source {
    string trace = "";
    public event Action B = delegate { };
    public event Action C = delegate { };
    public event Action D = delegate { };
    void H() => trace += "h";
    static bool IsNil<T>(ref T? x) where T : Delegate => x == null;
    static void Put<T>(ref T slot, T value) => slot = value;
    public string Run() {
        Action n = null;
        Action old = Interlocked.Exchange(ref B, null);
        var nil = Interlocked.Exchange(ref B, H);
        Interlocked.CompareExchange(ref C, H, null);
        Interlocked.Exchange(ref C, n);
        Put(ref D, null);
        return trace + ":" + (nil == null) + ":" + IsNil(ref D) + IsNil(ref C);
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: ":True:TrueTrue", strictIl: true)
    }

    /// A delegate or array argument can supply nil to the type parameter in forms that only its contents show.
    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    @InlineData("#nullable enable")
    func AValueProducedForTheSameTypeParameterKeepsTheNullableStorage(directive string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
public sealed class Source {
    public event Action A = delegate { };
    public event Action B = delegate { };
    public event Action C = delegate { };
    public event Action D = delegate { };
    static void R<T>(ref T a, Func<T> f) => a = f();
    static void Last<T>(ref T a, params T[] rest) => a = rest[rest.Length - 1];
    static bool IsNil<T>(ref T? x) where T : Delegate => x == null;
    public string Run() {
        R(ref A, () => null);
        R(ref B, () => { return null; });
        R(ref C, Nil);
        Last(ref D, null, null);
        return "" + IsNil(ref A) + IsNil(ref B) + IsNil(ref C) + IsNil(ref D);
    }
#nullable enable
    static Action? Nil() => null;
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "TrueTrueTrueTrue", strictIl: true)
    }
}
