// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import Xunit

/// Issue #7440: named index arguments bind by name and evaluate in source order.
class Issue7440NamedIndexArgumentOrderTests {
    @Fact
    func ReadsWritesAndUpdatesKeepBindingAndEvaluationOrder() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Grid {
    public string Log = "";
    public int this[int a, string b] {
        get { Log += $"get{a},{b};"; return a * 10 + b.Length; }
        set { Log += $"set{a},{b},{value};"; }
    }
}
public struct Cell {
    public string Log;
    public int this[int a, string b] {
        readonly get => a * 10 + b.Length;
        set => Log += $"set{a},{b},{value};";
    }
}
public class Owner {
    readonly Grid grid = new Grid();
    Cell cell;
    string log = "";
    static readonly Grid shared = new Grid();
    static string sharedLog = "";
    static int G(string name, int value) { sharedLog += name; return value; }
    static readonly int initialized = shared[b: $"{G("b", 2)}", a: G("a", 1)];
    int Arrow => P[b: T("b", "xx"), a: F("a", 1)];
    Grid P { get { log += "P"; return grid; } }
    Grid? Maybe => P;
    int F(string name, int value) { log += name; return value; }
    string T(string name, string value) { log += name; return value; }
    string Step(string result) {
        var step = $"{log}={result}|{grid.Log}{cell.Log}";
        log = ""; grid.Log = ""; cell.Log = "";
        return step;
    }
    public string Run() {
        var read = Step($"{P[b: T("b", "xx"), a: F("a", 1)]}");
        P[b: T("b", "xx"), a: F("a", 1)] = F("v", 3);
        var write = Step("");
        P[b: T("b", "xx"), a: F("a", 1)] += F("v", 3);
        var compound = Step("");
        P[b: T("b", "xx"), a: F("a", 1)]++;
        var increment = Step("");
        var conditional = Step($"{Maybe?[b: T("b", "xx"), a: F("a", 1)]}");
        cell[b: T("b", "xx"), a: F("a", 1)] += F("v", 3);
        var structWrite = Step("");
        var twice = Step($"{P[b: T("b", "x"), a: F("a", 1)] + P[b: T("c", "yyy"), a: F("d", 2)]}");
        int i = 0;
        var aliased = Step($"{P[b: $"{i}", a: i++]}");
        var single = Step($"{P[b: "k", a: F("a", 4)]}");
        var arrow = Step($"{Arrow}");
        System.Func<int> lambda = () => P[b: T("b", "xx"), a: F("a", 1)];
        var inLambda = Step($"{lambda()}");
        var field = $"{initialized}:{sharedLog}";
        return string.Join("\n", read, write, compound, increment, conditional, structWrite, twice, aliased, single, arrow, inLambda, field);
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, strictIl: true)
        Assert.DoesNotContain("__", translated)
        Assert.Contains("var b", translated)
        Assert.Contains("var a", translated)
    }

    @Fact
    func LocalsThatCollideWithSourceNamesGetASuffix() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public class Grid {
    public int this[int a, int b] => a * 10 + b;
}
public class Owner {
    int a = 2;
    int F(int value) => value;
    public string Run() {
        var b = 5;
        var grid = new Grid();
        var first = grid[b: F(b), a: F(a)];
        return $"{first}:{a}:{b}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: "25:2:5", strictIl: true)
        Assert.DoesNotContain("__", translated)
    }

    @Fact
    func ShortCircuitLoopAndValuePositionsEvaluateOnce() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public class Grid {
    int stored;
    public int this[int a, int b] {
        get => a * 10 + b + stored;
        set => stored = value - (a * 10 + b);
    }
}
public class Owner {
    readonly Grid grid = new Grid();
    string log = "";
    int F(string name, int value) { log += name; return value; }
    string Step(object result) { var step = $"{log}={result}"; log = ""; return step; }
    public string Run() {
        var flag = log.Length > 0;
        var skipped = Step(flag && grid[b: F("b", 2), a: F("a", 1)] > 0);
        var arm = Step(flag ? grid[b: F("b", 2), a: F("a", 1)] : grid[b: F("c", 4), a: F("d", 3)]);
        var n = 0;
        while (grid[b: F("b", 2), a: F("a", n)] < 20) { n++; }
        var loop = Step(n);
        var post = Step(grid[b: F("b", 2), a: F("a", 1)]++);
        var compound = Step(grid[b: F("b", 2), a: F("a", 1)] += 5);
        return string.Join("|", skipped, arm, loop, post, compound);
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, strictIl: true)
        Assert.DoesNotContain("__", translated)
    }

    @Fact
    func ConstructorInitializerArgumentsKeepOrder() {
        let translated = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public class Grid {
    public int this[int a, int b] => a * 10 + b;
}
public class Base {
    public int Value;
    public Base(int value) { Value = value; }
}
public class Derived : Base {
    public static string Log = "";
    static int F(string name, int value) { Log += name; return value; }
    public Derived(Grid grid) : base(grid[b: F("b", 2), a: F("a", 1)]) { }
}
public static class Demo {
    public static string Run() => $"{new Derived(new Grid()).Value}:{Derived.Log}";
}
`, expectedOutput: "12:ba", strictIl: true)
        Assert.DoesNotContain("__", translated)
    }

    @Theory
    @InlineData("grid[b: F(2), a: (F(1))]", "12:ba")
    @InlineData("grid[b: (F(2)), a: ((F(1)))]", "12:ba")
    @InlineData("grid[b: y, a: (y = 3)]", "31:")
    @InlineData("grid[b: y, a: y = 3]", "31:")
    @InlineData("grid[b: y, a: y++]", "11:")
    @InlineData("grid[b: (2), a: (F(1))]", "12:a")
    @InlineData("rest[r: F(5), a: F(1)]", "15:ra")
    @InlineData("rest[r: (F(5)), a: 1]", "15:r")
    @InlineData("rest[a: F(1), r: F(5)]", "15:ar")
    @InlineData("rest[a: F(1), F(5), F(6)]", "15:arr")
    func WrappedAndParamsArgumentsKeepBindingAndOrder(access string, expected string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public class Grid {
    public int this[int a, int b] => a * 10 + b;
}
public class Rest {
    public int this[int a, params int[] r] => a * 10 + r[0];
}
public class Owner {
    string log = "";
    int F(int value) { log += value == 1 ? "a" : "r"; if (value == 2) { log = log.Substring(0, log.Length - 1) + "b"; } return value; }
    public string Run() {
        var grid = new Grid();
        var rest = new Rest();
        var y = 1;
        var result = ` + access + `;
        return $"{result}:{log}";
    }
}
public static class Demo {
    public static string Run() => new Owner().Run();
}
`, expectedOutput: expected, strictIl: true)
    }

    @Fact
    func ReorderedByReferenceIndexArgumentsAreReported() {
        AssertReported(`
public class Grid {
    public int this[in int a, int b] => a * 10 + b;
}
public static class Demo {
    static int F(int value) => value;
    public static int Run(Grid grid) {
        var x = F(1);
        return grid[b: F(2), a: x];
    }
}
`, "a by-reference or ref-like argument")
    }

    @Theory
    @InlineData("grid[b: 5]")
    @InlineData("grid[b: (5)]")
    @InlineData("grid[c: 5, a: 1]")
    func NamedIndexArgumentThatSkipsAParameterIsReported(access string) {
        AssertReported(`
public class Grid {
    public int this[int a = 0, int b = 1, int c = 2] => a;
}
public static class Demo {
    public static int Run(Grid grid) => ` + access + `;
}
`, "it skips an optional parameter")
    }

    shared {
        private func AssertReported(source string, reason string) {
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Source.cs", source)})
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let _ = CSharpToGSharpTranslator().TranslateDocument(document, context)
            Assert.Contains(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported &&
                    d.Message!!.Contains("out of parameter order, and " + reason, StringComparison.Ordinal)
            )
        }
    }
}
