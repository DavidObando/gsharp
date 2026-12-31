// <copyright file="Issue7058ObliviousSelectorTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit

class Issue7058ObliviousSelectorTests {
    @Theory
    @InlineData("=", "1:7")
    @InlineData("??=", "0:7")
    func SelectorMaterializedIntoFixedElementStorage_KeepsTheElementContract(operator_ string, expected string) {
        let printed = Render(`
using System;
using System.Collections.Generic;
using System.Linq;

sealed class Mapper {
    int calls;
    string Map(string value) {
        ++calls;
        return value.Length > 0 ? value : null;
    }

    public string Run(IReadOnlyList<string> mapped) {
        var properties = new[] { "present" };
        mapped ASSIGN properties.Select(p => this.Map(p)).ToList();
        return $"{calls}:{mapped[0].Length}";
    }
}

static class Program {
    static void Main() => Console.WriteLine(new Mapper().Run(new[] { "present" }));
}
`.Replace("ASSIGN", operator_))
        Assert.Contains("this.Map(p)!!", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", expected)
    }

    @Theory
    @InlineData("new List<string>(items.Select(s => Get(s))).Count", "1")
    @InlineData("new HashSet<string>(items.Select(s => Get(s))).Count", "1")
    @InlineData("new Queue<string>(items.Select(s => Get(s))).Count", "1")
    @InlineData("new SortedSet<string>(items.Select(s => Get(s))).Count", "1")
    @InlineData("new HashSet<string>(items).SetEquals(items.Select(s => Get(s)))", "True")
    @InlineData("Path.Combine(items.Select(s => Get(s)).ToArray())", "present")
    @InlineData("Sequence(items.Select(s => Get(s)))", "1")
    @InlineData("Array(items.Select(s => Get(s)).ToArray())", "1")
    @InlineData("Write(items.Select(s => Get(s)))", "1")
    @InlineData("Task.Run(() => Get(\"present\")).Result.Length", "7")
    @InlineData("Task.FromResult(0).ContinueWith(_ => Get(\"present\")).Result.Length", "7")
    @InlineData("items.Select(s => Get(s)).ToList()[0].Length", "7")
    @InlineData("new[] { \"present\", \"missing\" }.Select(s => Get(s)).ToList()[0].Length", "7")
    @InlineData("items.Select(s => Get(\"missing\")).FirstOrDefault() == null", "True")
    @InlineData("Call(() => Get(\"missing\")) == null", "True")
    @InlineData("System.Array.ConvertAll(items, s => Get(\"missing\"))[0] == null", "True")
    @InlineData("new Lazy<string>(() => Get(\"missing\")).Value == null", "True")
    @InlineData("new System.Threading.ThreadLocal<string>(() => Get(\"missing\")).Value == null", "True")
    @InlineData(
        "new System.Collections.Concurrent.ConcurrentDictionary<string, string>().GetOrAdd(\"x\", _ => Get(\"missing\")) == null",
        "True"
    )
    @InlineData("new List<string>(items.Select(s => Get(s))).Single().Length", "7")
    @InlineData("new LinkedList<string>(items.Select(s => Get(s))).Count", "1")
    @InlineData("new Stack<string>(items.Select(s => Get(s))).Peek().Length", "7")
    @InlineData("string.Concat(items.Select(s => Get(s)))", "present")
    @InlineData("new HashSet<string>(items).Overlaps(items.Select(s => Get(s)))", "True")
    @InlineData("new HashSet<string>(items).IsSubsetOf(items.Select(s => Get(s)))", "True")
    @InlineData("new HashSet<string>(items).IsSupersetOf(items.Select(s => Get(s)))", "True")
    @InlineData("new HashSet<string>(items).IsProperSubsetOf(items.Select(s => Get(s)))", "False")
    @InlineData("new HashSet<string>(items).IsProperSupersetOf(items.Select(s => Get(s)))", "False")
    @InlineData("new SortedSet<string>(items).SetEquals(items.Select(s => Get(s)))", "True")
    @InlineData("Path.Combine(items.Select(s => Get(s)).ToArray()).Length", "7")
    @InlineData("items.Select(s => Get(\"missing\")).First() == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).SingleOrDefault() == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).Single() == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).Last() == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).ElementAt(0) == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).LastOrDefault() == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).DefaultIfEmpty().FirstOrDefault() == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).ToList()[0] == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).ToArray()[0] == null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).ToList() is { Count: 1 }", "True")
    @InlineData("items.Select(s => Get(\"missing\")).ToList().Count", "1")
    @InlineData("items.Select(s => Get(\"missing\")).ToArray().Length", "1")
    @InlineData("items.Select(s => Get(\"missing\")).Where(v => !string.IsNullOrEmpty(v)).Count()", "0")
    @InlineData("items.Select(s => Get(\"missing\")).OfType<string>().Count()", "0")
    @InlineData("items.Select(s => Get(\"missing\")).Any(v => v == null)", "True")
    @InlineData("items.Select(s => Get(\"missing\")).All(v => v == null)", "True")
    @InlineData("items.Select(s => Get(\"missing\")).Count(v => v == null)", "1")
    @InlineData("Call(() => Get(\"present\")).Length", "7")
    @InlineData("Task.Run(() => Get(\"missing\")).Result == null", "True")
    @InlineData("Task.FromResult(0).ContinueWith(_ => Get(\"missing\")).Result == null", "True")
    @InlineData("Task.Run(() => Get(\"present\")).GetAwaiter().GetResult().Length", "7")
    @InlineData("System.Array.ConvertAll(items, s => Get(\"present\"))[0].Length", "7")
    @InlineData("items.Select(s => { return Get(\"missing\"); }).ToArray()[0] == null", "True")
    @InlineData("items.Select(s => Get(s)).ToList()[0].ToString()", "present")
    @InlineData("items.Select(s => Get(\"missing\")).First() ?? \"nil\"", "nil")
    @InlineData("new Lazy<string>(() => Get(\"present\")).Value.Length", "7")
    @InlineData("items.Select(s => Get(\"missing\")).First() is null", "True")
    @InlineData("items.Select(s => Get(\"missing\")).First()?.Length == null", "True")
    @InlineData("items.Select(s => Get(s)).ToHashSet().Count", "1")
    func SelectorResult_PreservesConsumerContract(expression string, expected string) {
        let printed = Render(`
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
static class Program {
    static string Get(string s) => s == "missing" ? null : s;
    static int Sequence(IEnumerable<string> values) => values.First().Length > 0 ? 1 : 0;
    static int Array(string[] values) => values[0].Length > 0 ? 1 : 0;
    static int Write(IEnumerable<string> values) => values.Count();
    static void WriteLines(string path, string[] values) =>
        File.WriteAllLines(path, values.Select(s => Get(s)));
    static T Call<T>(Func<T> f) => f();
    static void Main() {
        var items = new[] { "present" };
        Console.WriteLine(EXPRESSION);
    }
}
`.Replace("EXPRESSION", expression))
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", expected, rejectRedundantAssertions: true)
    }

    @Fact
    func ObliviousFileInEnabledProject_ChecksDereferenceButNotSelectorResult() {
        let printed = Render(`#nullable disable
using System;
using System.Linq;
static class Program {
    static void Main() {
        var names = new[] { "Length", "Missing" };
        var selected = names.Select(name => typeof(string).GetProperty(name)).ToList();
        foreach (var property in selected) Console.WriteLine(property?.Name ?? "nil");
        Console.WriteLine(selected[1] == null);
        Console.WriteLine(typeof(string).GetProperty("Length").Name);
        try {
            Console.WriteLine(typeof(string).GetProperty("Missing").GetValue(null));
        } catch (NullReferenceException) {
            Console.WriteLine("threw");
        }
    }
}
`, NullableContextOptions.Enable)
        Assert.DoesNotContain("GetProperty(name)!!", printed)
        Assert.Contains("GetProperty(\"Length\")!!", printed)
        Assert.Contains("GetProperty(\"Missing\")!!", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "Length\nnil\nTrue\nLength\nthrew")
    }

    @Fact
    func InferredSelectors_PassNullResultsThrough() {
        let printed = Render(`
using System;
using System.Linq;

static class Algorithms {
    public static string Missing => null;
    public static string Present => "present";
}
static class Program {
    static object Get(string s) => s == "x" ? null : s;

    static void Main() {
        var reflected = typeof(Algorithms).GetProperties().Select(p => p.GetValue(null)).ToList();
        var indirect = new[] { "x", "y" }.Select(s => Get(s)).ToList();
        var direct = typeof(Algorithms).GetProperty("Missing").GetValue(null);
        Console.WriteLine($"{reflected.Count} {indirect.Count} {direct == null}");
    }
}
`)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "2 2 True")
    }

    shared {
        private func Render(source string, options NullableContextOptions = NullableContextOptions.Disable) string {
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, string){("Program.cs", source)},
                outputKind: OutputKind.ConsoleApplication
            )
            let original = Assert.Single(project.Documents)
            let tree = original.SemanticModel.SyntaxTree
            let compilation = project.Compilation.WithOptions(
                project.Compilation.Options.WithNullableContextOptions(options)
            )
            let document = LoadedDocument(original.FilePath, tree, compilation.GetSemanticModel(tree))
            return GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document))
        }
    }
}
