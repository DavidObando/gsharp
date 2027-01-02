// <copyright file="Issue7457ObliviousNullReturnTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Xunit

/// Issue #7457: a method that returns null in an oblivious region declares a nullable result.
class Issue7457ObliviousNullReturnTests {
    @Theory
    @InlineData("#nullable disable")
    @InlineData("#nullable enable warnings")
    func ANullReturnMakesTheResultNullable(directive string) {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
DIRECTIVE
using System;
public delegate int Maker();
public sealed class Box { }
public sealed class Source {
    Action stored;
    static Action Nil() => null;
    static Func<int> NilFunc() { return null; }
    static Maker NilMaker() => null;
    static string NilText() => null;
    static Box NilBox() => null;
    static Action Forward() => Nil();
    static Action Some() => () => { };
    static Action Pick(bool none) { if (none) return null; return () => { }; }
    public string Run() {
        Action local = Forward();
        stored = Nil();
        local?.Invoke();
        var some = Some();
        some();
        var picked = Pick(false);
        if (picked != null) picked();
        return "" + (Nil() == null) + (NilFunc() == null) + (NilMaker() == null) + (NilText() == null)
            + (NilBox() == null) + (local == null) + (stored == null) + (Pick(true) == null);
    }
}
public static class Demo {
    public static string Run() => new Source().Run();
}
`.Replace("DIRECTIVE", directive), expectedOutput: "TrueTrueTrueTrueTrueTrueTrueTrue", strictIl: true)
        Assert.Contains("Nil() (() -> void)? ->", translated)
        Assert.Contains("Forward() (() -> void)? ->", translated)
        Assert.Contains("Some() () -> void ->", translated)
        Assert.DoesNotContain("!!", translated)
    }

    /// Guard: an annotated region states its own contract.
    @Fact
    func AnAnnotatedResultKeepsItsContract() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public static class Demo {
    static Action? Nil() => null;
    static Action Some() => () => { };
    public static string Run() {
        Some()();
        return "" + (Nil() == null);
    }
}
`, expectedOutput: "True", strictIl: true)
        Assert.Contains("Nil() (() -> void)? ->", translated)
        Assert.Contains("Some() () -> void ->", translated)
    }

    @Fact
    func LambdasLocalFunctionsAndImportedDelegatesKeepNull() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System;
using System.Linq;
public delegate string Text();
public static class Demo {
    static string Take(Func<string> make) => make() ?? "nil";
    public static string Run() {
        string Local() => null;
        Func<string> lambda = () => null;
        Func<int, string> block = x => { if (x > 0) return null; return "b"; };
        Text named = () => null;
        var selected = new[] { 1 }.Select(x => (string)null).First();
        return "" + (Local() == null) + (lambda() == null) + (block(1) == null) + (named() == null)
            + (selected == null) + Take(() => null) + Take(Local);
    }
}
`, expectedOutput: "TrueTrueTrueTrueTruenilnil", strictIl: true)
    }

    @Fact
    func AnAnnotatedCallerStoresTheNullResult() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable disable
using System;
public static class Source {
    public static Action Nil() => null;
}
#nullable enable
public static class Demo {
    public static string Run() {
        Action a = Source.Nil();
        return "" + (a == null);
    }
}
`, expectedOutput: "True", strictIl: true)
        Assert.DoesNotContain("!!", translated)
    }

    /// Guard: an override cannot widen the result that its base declares.
    @Fact
    func AnOverrideKeepsTheBaseContract() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public abstract class Base {
    public abstract string Name();
}
public interface IName {
    string Name();
}
#nullable disable
public class Derived : Base, IName {
    public override string Name() => "d";
}
public static class Demo {
    public static string Run() => new Derived().Name();
}
`, expectedOutput: "d", strictIl: true)
        Assert.DoesNotContain("string?", translated)
    }
}
