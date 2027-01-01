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
    @InlineData("static Func<List<string>> F = () => QUERY;", "return F()[0];")
    @InlineData("static Func<List<string>> F = () => { return QUERY; };", "return F()[0];")
    @InlineData("static Func<string, List<string>> F = input => QUERY;", "return F(\"a\")[0];")
    @InlineData("", "Func<List<string>> f; f = () => QUERY; return f()[0];")
    @InlineData("", "var d = new Dictionary<int, Func<List<string>>> { [0] = () => QUERY }; return d[0]()[0];")
    @InlineData("", "return new Lazy<List<string>>(() => QUERY).Value[0];")
    @InlineData("", "Task<List<string>> task = Task.Run(() => QUERY); return task.GetAwaiter().GetResult()[0];")
    @InlineData("", "return new List<List<string>> { QUERY }[0][0];")
    @InlineData("", "return new Dictionary<string, List<string>> { [\"a\"] = QUERY }[\"a\"][0];")
    @InlineData("", "List<List<string>> lists = new[] { \"a\" }.Select(p => QUERY).ToList(); return lists[0][0];")
    @InlineData("static (List<string>, int) T() => (QUERY, 1);", "return T().Item1[0];")
    @InlineData(
        "static async Task<(List<string>, int)> T() { await Task.Yield(); return (QUERY, 1); }",
        "return T().GetAwaiter().GetResult().Item1[0];"
    )
    @InlineData("static (List<string>, int) T = (QUERY, 1);", "return T.Item1[0];")
    @InlineData("", "(List<string>, int) t = (QUERY, 1); return t.Item1[0];")
    @InlineData("", "List<string> values; int n; (values, n) = (QUERY, 1); return values[0];")
    @InlineData("", "return new[] { QUERY }[0][0];")
    @InlineData("", "return new List<string>[] { QUERY }[0][0];")
    @InlineData("", "List<string>[] a = { QUERY }; return a[0][0];")
    @InlineData("", "IEnumerable<string>[] a = { QUERY }; return a[0].First();")
    @InlineData("", "var a = new List<string>[1]; a[0] = QUERY; return a[0][0];")
    @InlineData("static IEnumerable<List<string>> Values() { yield return QUERY; }", "return Values().First()[0];")
    @InlineData("", "Span<string> s = QUERY.ToArray(); return s[0];")
    @InlineData("", "List<string> F() { return QUERY; } return F()[0];")
    func SelectorMaterializedIntoFixedElementStorage_UsesTheContextualResultType(member string, body string) {
        let printed = Render(`
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
static class Program {
    static string Map(string s) => s == "x" ? null : s;
    MEMBER
    static string Run() { BODY }
    static void Main() => Console.WriteLine(Run());
}
`.Replace("MEMBER", member).Replace("BODY", body).Replace("QUERY", `new[] { "a" }.Select(s => Map(s)).ToList()`))
        Assert.Contains("Map(s)!!", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "a")
    }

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
    func DisabledFile_ChecksInferredReceiversAtDereference() {
        let printed = Render(`#nullable disable
using System;
static class Program {
    static object Mark() {
        Console.WriteLine("arg");
        return new object();
    }
    static void Main() {
        var property = typeof(string).GetProperty("Length");
        Console.WriteLine(property.Name);
        var missing = typeof(string).GetProperty("Missing");
        Console.WriteLine(missing?.Name ?? "nil");
        try {
            Console.WriteLine(missing.GetValue(Mark()));
        } catch (NullReferenceException) {
            Console.WriteLine("threw");
        }
        var guarded = typeof(string).GetProperty("Length");
        if (guarded is not null) Console.WriteLine(guarded.Name);
    }
}
`, NullableContextOptions.Enable)
        Assert.Contains("property!!.Name", printed)
        Assert.DoesNotContain("GetProperty(\"Missing\")!!", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "",
            "Length\nnil\narg\nthrew\nLength",
            rejectRedundantAssertions: true
        )
    }

    @Fact
    func DisabledFile_TreatsExtensionReceiverAsAnArgument() {
        let printed = Render(`#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
sealed class Model {
    public int Value => 7;
    public static Model? Get() => null;
}
static class Api {
    public static string? Missing() => null;
    public static List<int>? MissingItems() => null;
    public static string? Present() => "ok";
}
#nullable disable
static class Extensions {
    public static T Same<T>(this T value) => value;
    public static int LengthOf(this string value) => value.Length;
}
static class Program {
    static void Main() {
        var maybe = Api.Missing();
        Console.WriteLine(maybe.Same() == null);
        var items = Api.MissingItems();
        try {
            Console.WriteLine(items.Count());
        } catch (ArgumentNullException) {
            Console.WriteLine("argument");
        }
        var present = Api.Present();
        Console.WriteLine(present.LengthOf());
        var replacement = Model.Get();
        replacement = new Model();
        Console.WriteLine(replacement.Value);
    }
}
`, NullableContextOptions.Enable)
        Assert.DoesNotContain("maybe!!", printed)
        Assert.DoesNotContain("items!!", printed)
        Assert.DoesNotContain("replacement!!", printed)
        Assert.Contains("present!!.LengthOf()", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            printed,
            "",
            "True\nargument\n2\n7",
            rejectRedundantAssertions: true
        )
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

    @Theory
    @InlineData("Pick(s)", "var a = new[] { q.ToList() }; Console.WriteLine(a[0][0] == null);")
    @InlineData("Pick(s)", "Func<List<string>> f = () => q.ToList(); Console.WriteLine(f()[0] == null);")
    @InlineData("(string)null", "var a = new[] { q.ToList() }; Console.WriteLine(a[0][0] == null);")
    @InlineData(
        "{ return Pick(s) ?? default(string); }",
        "Func<List<string>> f = () => q.ToList(); Console.WriteLine(f()[0] == null);"
    )
    func LocalListResultKeepsNullableElements(selector string, use string) {
        let printed = Render(`
using System;
using System.Collections.Generic;
using System.Linq;
static class Program {
    static string Pick(string x) => x == "missing" ? null : x;
    static void Main() {
        var q = new[] { "missing" }.Select(s => SELECTOR);
        USE
    }
}
`.Replace("SELECTOR", selector).Replace("USE", use))
        Assert.Contains("List[string?]", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "True")
    }

    @Theory
    @InlineData("Enumerable.ToList(new[] { \"known\" }.Select(s => Pick(s)))")
    @InlineData("(DateTime.Now.Year > 1 ? new[] { \"known\" }.Select(s => Pick(s)) : new string[0]).ToList()")
    func UnsupportedListProducerKeepsTheOriginalContract(producer string) {
        let printed = Render(`
using System;
using System.Linq;
static class Program {
    static string Pick(string x) => x == "missing" ? null : x;
    static void Main() {
        var a = new[] { PRODUCER };
        Console.WriteLine(a[0][0] == null);
    }
}
`.Replace("PRODUCER", producer))
        Assert.Contains("Pick(s)!!", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "False")
    }

    @Fact
    func GenericLocalListKeepsItsExistingElementType() {
        let printed = Render(`
using System;
using System.Linq;
static class Program {
    static void Main() {
        void F<T>(T value) where T : class {
            var q = new[] { value }.Select(x => (T)null);
            var a = new[] { q.ToList() };
            Console.WriteLine(a[0][0] == null);
        }
        F("x");
    }
}
`)
        Assert.DoesNotContain("List[T?]", printed)
        LocalFunctionHoistTranslationTests.CompileAndRun(printed, "", "True")
    }

    @Fact
    func FixedLocalListResultWarnsAtTheCheckedSelector() {
        const source = `
#nullable disable
using System;
using System.Collections.Generic;
using System.Linq;
static class Program {
    static string Pick(string x) => x == "missing" ? null : x;
    public static bool Run() {
        var q = new[] { "missing" }.Select(s => Pick(s));
        List<string>[] a = new[] { q.ToList() };
        return a[0][0] == null;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Program.cs", source)})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let warning = Assert.Single(
            context.Diagnostics,
            (diagnostic TranslationDiagnostic) -> diagnostic.DiagnosticId == "CS2GS-FIXED-SELECTOR-NULL"
        )
        Assert.Equal(TranslationSeverity.Warning, warning.Severity)
        Assert.Equal(source.IndexOf("Pick(s)"), warning.Location?.SourceSpan.Start ?? -1)
        Assert.Contains("Pick(s)!!", printed)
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
