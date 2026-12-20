// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import System
import Xunit

class Issue6624LambdaDelegateTypeTests {
    @Fact
    func ExplicitLambdaSignature_InfersNominalDelegate() {
        Issue5609AuthorSuppressionTests.AssertRuns(`
#nullable enable
using System;
namespace Demo {
public static class Probe {
    static T Cast<T>(Delegate d, T _) where T : Delegate => (T)d;
    public static object Run() {
        Func<int, object> target = (int value) => (object)value;
        Delegate del = target;
        var handler = Cast(del, object (int value) => "unused");
        Func<string> status = () => "ready";
        var readStatus = Cast(status, string () => throw null!);
        return handler(42).ToString() + "|" + readStatus();
    }
}
}`, `
public static class Host {
    public static void Main() { System.Console.Write(Demo.Probe.Run()); }
}`, "42|ready", (printed string) -> { }, actualCli: true)
    }

    @Fact
    func NullThrow_WithShadowingParameters_ThrowsNullReferenceException() {
        Issue5609AuthorSuppressionTests.AssertRuns(`
#nullable enable
namespace Demo {
public static class Probe {
    public static void Run(int System, int SystemNullReferenceException) { throw null!; }
}
}`, `
public static class Host {
    public static void Main() {
        try { Demo.Probe.Run(0, 0); }
        catch (System.NullReferenceException) { System.Console.Write("caught"); }
    }
}`, "caught", (printed string) -> { }, actualCli: true)
    }

    @Theory
    @InlineData("throw null;", "null")
    @InlineData("throw (null!);", "null!")
    func NullThrow_ThrowsNullReferenceException(statement string, operand string) {
        Issue5609AuthorSuppressionTests.AssertRuns((`
#nullable enable
using System;
namespace Demo {
public static class Probe {
    public static void Statement() { STATEMENT }
    public static string Expression(string? value) => value ?? throw OPERAND;
    public static string Bare() => throw OPERAND;
}
}`).Replace("STATEMENT", statement).Replace("OPERAND", operand), `
public static class Host {
    public static void Main() {
        try { Demo.Probe.Statement(); }
        catch (System.NullReferenceException) { System.Console.Write("statement|"); }
        System.Console.Write(Demo.Probe.Expression("kept") + "|");
        try { Demo.Probe.Expression(null); }
        catch (System.NullReferenceException) { System.Console.Write("expression|"); }
        try { Demo.Probe.Bare(); }
        catch (System.NullReferenceException) { System.Console.Write("bare"); }
    }
}`, "statement|kept|expression|bare", (printed string) -> { }, actualCli: true)
    }
}
