// <copyright file="Issue7059ExplicitNullableOutTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Xunit

class Issue7059ExplicitNullableOutTests {
    @Theory
    @InlineData(`if (!d.TryGetValue(key, out string? v)) { v = "one"; }`, false)
    @InlineData(`if (d.TryGetValue(key, out string? v)) { } else { v = "one"; }`, false)
    @InlineData(`if (!(d.TryGetValue(key, out string? v))) { if (choose) v = "one"; else v = "two"; }`, false)
    @InlineData(`if (!d.TryGetValue(key, out string? v)) { if (!choose) return "two"; v = "one"; }`, false)
    @InlineData(`if (!d.TryGetValue(key, out string? v)) { if (choose) v = "one"; }`, true)
    @InlineData(`if (!d.TryGetValue(key, out string? v) && choose) { v = "one"; }`, true)
    func ConditionalOut_JoinedConsumerUsesNonNullAssignments(body string, requiresAssertion bool) {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    static string Read(int key, bool choose) {
        var d = new Dictionary<int, string> { [1] = "old" };
        BODY
        return new List<string> { v }[0];
    }
    public static void Run() => Console.WriteLine(Read(1, true) + ":" + Read(2, true));
}
`.Replace("BODY", body), enabledProject: true)
        Assert.Equal(requiresAssertion, printed.Contains("v!!"))
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "old:one",
            rejectRedundantAssertions: true
        )
    }

    @Theory
    @InlineData(`Console.WriteLine(v!.Length);`, "3")
    @InlineData(`Console.WriteLine(Length(v!));`, "3")
    @InlineData(`Console.WriteLine(new List<string> { v! }[0].Length);`, "3")
    @InlineData(`Console.WriteLine(new string[] { v! }[0].Length);`, "3")
    @InlineData(`foreach (var c in v!) Console.Write(c); Console.WriteLine();`, "one")
    @InlineData(`Console.WriteLine(v!.Substring(1));`, "ne")
    @InlineData(`try { Console.WriteLine(v!.Length); } finally { }`, "3")
    func ConditionalOut_JoinedReadKeepsTheRequiredAssertion(body string, expected string) {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    static int Length(string value) => value.Length;
    public static void Run() {
        var d = new Dictionary<int, string> { [1] = "one" };
        if (d.TryGetValue(1, out string? v)) Console.WriteLine("found");
        BODY
    }
}
`.Replace("BODY", body), enabledProject: true)
        Assert.Contains("v!!", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "found\n" + expected,
            rejectRedundantAssertions: true
        )
    }

    @Theory
    @InlineData(`if (!d.TryGetValue(1, out string? v)) Fail(); Console.WriteLine(v.Length);`, true)
    @InlineData(`if (d.TryGetValue(1, out string? v) && Other()) { } Console.WriteLine(v!.Length);`, true)
    @InlineData(`if (d.TryGetValue(1, out string? v) && Other()) Console.WriteLine(v!.Length);`, false)
    @InlineData(`if (!d.TryGetValue(1, out string? v)) return; Console.WriteLine(v!.Length);`, false)
    @InlineData(
        `if (d.TryGetValue(1, out string? v)) { } Func<int> read = () => v!.Length; Console.WriteLine(read());`,
        false
    )
    @InlineData(`if (d.TryGetValue(1, out string? v)) { } int Read() => v!.Length; Console.WriteLine(Read());`, false)
    func ConditionalOut_UsesOnlyTheGuardsGSharpCanProve(body string, requiresAssertion bool) {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
public static class Probe {
    [DoesNotReturn] static void Fail() => throw new InvalidOperationException();
    static bool Other() => true;
    public static void Run() {
        var d = new Dictionary<int, string> { [1] = "one" };
        BODY
    }
}
`.Replace("BODY", body), enabledProject: true)
        Assert.Equal(requiresAssertion, printed.Contains("v!!.Length"))
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", "3", rejectRedundantAssertions: true)
    }

    @Theory
    @MemberData("OutConsumerCases")
    func ExplicitOutStorage_OnlyKeepsNullableTypeWhenWritten(expression string, nullableWrite string, expected int32) {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
public class Box { public string S { get; set; } = ""; }
public static class Probe {
    static int Use(Dictionary<int, string> map) {
        if (!map.TryGetValue(1, out string? v)) return 0;
        return EXPRESSION;
    }
    static int Write(Dictionary<int, string> map) {
        if (!map.TryGetValue(0, out string? v)) { v = NULLABLE_WRITE; return 0; }
        return EXPRESSION;
    }
    static string? Missing() => null;
    static void NullableValue(out int? n) { n = null; }
    public static void Run() {
        var map = new Dictionary<int, string> { [1] = "x" };
        NullableValue(out int? n);
        Console.WriteLine($"{Use(map)} {Write(map)} {n == null}");
    }
}
`.Replace("EXPRESSION", expression).Replace("NULLABLE_WRITE", nullableWrite), enabledProject: true)
        Assert.Contains("out var v)", printed)
        Assert.Contains("out var v string?", printed)
        Assert.Contains("out var n)", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "${expected} 0 True",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func ExplicitOutStorage_HandlesCyclicValueReads() {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    public static void Run() {
        var d = new Dictionary<int, string> { [1] = "one", [2] = "two" };
        if (d.TryGetValue(1, out string? a)) {
            a = a.Length > 9 ? a : null;
            Console.WriteLine(a == null);
        }
        if (d.TryGetValue(1, out string? b)) {
            b = b == "one" ? "two" : b;
            b = b switch { "two" => "one", _ => b };
            b = b;
            Console.WriteLine(b);
        }
        if (d.TryGetValue(1, out string? c) && d.TryGetValue(2, out string? e)) {
            c = e;
            e = c;
            Console.WriteLine($"{c}:{e}");
        }
    }
}
`, enabledProject: true)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", "True\none\ntwo:two")
    }

    @Fact
    func ExplicitOutStorage_DenseMutualWritesTerminate() {
        var source = `#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    public static void Run() {
        var map = new Dictionary<int, string> { [0] = "zero" };
`
        for var i = 0; i < 10; i++ {
            source += "        if (!map.TryGetValue(0, out string? v$i)) return;\n"
        }
        for var i = 0; i < 10; i++ {
            for var j = 0; j < 10; j++ {
                if i != j {
                    source += "        v$i = v$j;\n"
                }
            }
        }
        source += `        Console.WriteLine(v0);
    }
}
`
        let printed = Render(source, enabledProject: true)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", "zero")
    }

    @Fact
    func ExplicitOutStorage_PreservesNestedAssignmentResults() {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    public static void Run() {
        var e = new Dictionary<int, List<string>>();
        if (!e.TryGetValue(2, out List<string>? l)) {
            e[2] = l = new List<string>();
        }
        foreach (var s in l) Console.WriteLine(s);
        Console.WriteLine(l.Count);
        var d = new Dictionary<int, string> { [1] = "one" };
        if (d.TryGetValue(1, out string? v)) {
            d.Add(3, v = "three");
            Console.WriteLine($"{v}:{d[3]}");
        }
    }
}
`, enabledProject: true)
        Assert.Contains(`(v = "three")!!`, printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", "0\nthree:three")
    }

    @Fact
    func ExplicitOutStorage_KeepsNullableWritesForImportedGenericAndTupleTargets() {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    static void Gn<T>(T value, out T output) => output = value;
    public static void Run() {
        Uri.TryCreate("https://example.com", UriKind.Absolute, out Uri? u);
        u = null;
        Gn("a", out string? w);
        w = null;
        var d = new Dictionary<int, string> { [1] = "one" };
        d.TryGetValue(1, out string? v);
        (v, var k) = (null, 1);
        Console.WriteLine($"{u is null}:{w is null}:{v is null}:{k}");
    }
}
`, enabledProject: true)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "Probe.Run()", "True:True:True:1")
    }

    @Fact
    func TopLevelOutStorage_PreservesLaterNullAssignment() {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
var items = new Dictionary<int, string>();
if (!items.TryGetValue(1, out string? value)) value = null;
Console.WriteLine(value == null);
`, OutputKind.ConsoleApplication)
        Assert.Contains("out var value string?", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "True", rejectRedundantAssertions: true)
    }

    @Fact
    func ExplicitOutStorage_AllowsLaterNullAssignment() {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
public static class Probe {
    public static void Run() {
        var items = new Dictionary<uint, string> { [1] = "one" };
        if (!items.TryGetValue(1, out string? present)) present = null;
        if (!items.TryGetValue(2, out string? missing)) missing = null;
        items.TryGetValue(1, out var inferred);
        Console.WriteLine($"{present} {missing == null} {inferred}");
    }
}
`)
        Assert.Contains("out var present string?", printed)
        Assert.Contains("out var missing string?", printed)
        Assert.Contains("out var inferred)", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "Probe.Run()",
            "one True one",
            rejectRedundantAssertions: true
        )
    }

    shared {
        func OutConsumerCases() sequence[[]object] {
            for (expression, expected) in[](string, int32){
                ("new List<string> { v }.Count", 1),
                ("new HashSet<string> { v }.Count", 1),
                (`new Dictionary<string, string> { ["k"] = v }.Count`, 1),
                ("new Box { S = v }.S.Length", 1),
                ("new string[] { v }[0].Length", 1),
                ("new List<string> { v }.Select(s => v).First().Length", 1),
                ("new Queue<string>(new[] { v }).Count", 1),
                ("new SortedSet<string> { v }.Count", 1),
                ("new LinkedList<string>(new[] { v }).Count", 1),
                ("new Stack<string>(new List<string> { v }).Count", 1),
                (`new List<string> { "a", v }.Count`, 2),
                (`new HashSet<string> { "a", v }.Count`, 2),
                (`new List<string> { v, "a" }.Count`, 2),
                (`new List<string> { v ?? "a" }.Count`, 1),
                ("new List<string> { v! }.Count", 1),
                ("new Dictionary<int, string> { { 0, v } }.Count", 1),
                ("new Dictionary<int, string> { [0] = v }[0].Length", 1),
                (`new Dictionary<string, string> { [v] = "a" }.Count`, 1),
                (`new Dictionary<string, string> { { v, "a" } }.Count`, 1),
                ("new Box { S = ((v)) }.S.Length", 1),
                ("new Box { S = v! }.S.Length", 1),
                (`new Box { S = v ?? "a" }.S.Length`, 1),
                (`new Box { S = true ? v : "a" }.S.Length`, 1),
                (`new Box { S = v switch { "x" => v, _ => "a" } }.S.Length`, 1),
                ("new List<string> { new Box { S = v }.S }.Count", 1),
                ("new List<Box> { new Box { S = v } }.Count", 1),
                ("new List<string> { v.ToString() }.Count", 1),
                ("new List<string> { v.Substring(0) }.Count", 1),
                ("new List<string> { v }.Where(s => s == v).Count()", 1)
            } {
                yield []object{expression, "null", expected}
                yield []object{expression, "Missing()", expected}
            }
        }

        private func Render(
            source string,
            outputKind OutputKind = OutputKind.DynamicallyLinkedLibrary,
            enabledProject bool = false
        ) string {
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, string){("Probe.cs", source)},
                outputKind: outputKind
            )
            Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
            let document = Assert.Single(project.Documents)
            if !enabledProject {
                return GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document))
            }
            let tree = document.SemanticModel.SyntaxTree
            let compilation = project.Compilation.WithOptions(
                project.Compilation.Options.WithNullableContextOptions(NullableContextOptions.Enable)
            )
            return GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument(document.FilePath, tree, compilation.GetSemanticModel(tree))
                )
            )
        }
    }
}
