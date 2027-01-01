// <copyright file="Issue7051MainArgsLocalTranslationTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import System
import Xunit

/// Issue #7051: a parameterless `Main` may declare a local named `args`.
/// cs2gs must not hoist that body to top-level statements, where G# already
/// declares `args` (GS0102).
class Issue7051MainArgsLocalTranslationTests {
    @Fact
    func ParameterlessMain_LocalNamedArgs_PrintsTheLocalLength() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;

static class Program
{
    static void Main()
    {
        var args = new[] { "a", "b" };
        Console.WriteLine(args.Length);
    }
}
`, verifyTranslation: (
            printed string
        ) -> {
            Assert.Contains(
                "func Main",
                printed,
                StringComparison.Ordinal
            )
        }, expectedOutput: "2" + Environment.NewLine)
    }

    @Fact
    func ParameterlessMain_WithoutArgsLocal_StillHoistsToTopLevel() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;

static class Program
{
    static void Main()
    {
        Console.WriteLine("hello");
    }
}
`, verifyTranslation: (
            printed string
        ) -> {
            Assert.DoesNotContain(
                "func Main",
                printed,
                StringComparison.Ordinal
            )
        }, expectedOutput: "hello" + Environment.NewLine)
    }

    @Fact
    func RenamedMainParameter_WithLocalNamedArgs_PrintsTheLocalLength() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;

static class Program
{
    static void Main(string[] arguments)
    {
        var args = new[] { "a", "b" };
        Console.WriteLine(args.Length);
    }
}
`, verifyTranslation: (
            printed string
        ) -> {
            Assert.Contains(
                "func Main",
                printed,
                StringComparison.Ordinal
            )
        }, expectedOutput: "2" + Environment.NewLine)
    }

    @Fact
    func ParameterlessMain_EmptyArgsLocal_PrintsZero() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;

static class Program
{
    static void Main()
    {
        var args = new string[0];
        Console.WriteLine(args.Length);
    }
}
`, expectedOutput: "0" + Environment.NewLine)
    }
}
