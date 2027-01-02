// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issues #7459, #7460 and #7464: a member that the explicit constructor of a
/// `record struct` assigns becomes a primary-constructor parameter only where
/// that runs like C#.
class Issue7459RecordStructConstructorLiftTranslationTests {
    @Fact
    func ConstructorRunsThePropertySetter() {
        AssertRunsLikeCSharp(`
using System;

public record struct C
{
    int f;
    public int V { get => f; set => f = value * 2; }
    public C(int v) { V = v; }
}

public record struct Ordered
{
    int a;
    public int B { get; set; }
    public int A { get => a; set => a = value * 10 + B; }
    public Ordered(int b, int x) { B = b; A = x; }
}

public static class Program
{
    public static void Main()
    {
        var c = new C(1);
        Console.WriteLine(c.V);
        Console.WriteLine(c);
        var o = new Ordered(2, 1);
        Console.WriteLine(o);
        o.B = 7;
        o.A = 1;
        Console.WriteLine(o);
    }
}
`, "2\nC { V = 2 }\nOrdered { B = 2, A = 12 }\nOrdered { B = 7, A = 17 }\n")
    }

    @Fact
    func MutationOfAConstructorAssignedStructFieldIsKept() {
        AssertRunsLikeCSharp(`
using System;

public struct Inner { public int V; public void Mutate() { V++; } }

public record struct T
{
    public Inner I;
    public int X { get; }
    public int Y { get; set; }
    public T(Inner i, int x, int y) { I = i; X = x; Y = y; }
}

public record struct Hidden
{
    private Inner i;
    public Hidden(Inner x) { i = x; }
    public int Bump() { i.Mutate(); return i.V; }
    public static Hidden Make() => new Hidden(new Inner());
}

public static class Program
{
    public static void Main()
    {
        var t = new T(new Inner(), 3, 4);
        t.I.Mutate();
        t.Y = 7;
        Console.WriteLine($"{t.I.V} {t.Y}");
        Console.WriteLine(t.Equals(new T(new Inner { V = 1 }, 3, 7)));
        var h = Hidden.Make();
        h.Bump();
        Console.WriteLine(h.Bump());
        Console.WriteLine(h);
    }
}
`, "1 7\nTrue\n2\nHidden { }\n")
    }

    @Fact
    func ToStringOmitsMembersThatAreNotPublic() {
        AssertRunsLikeCSharp(`
using System;

public record struct P
{
    public int Y { get; set; }
    private int hidden;
    internal int Inside { get; }
    public P(int y, int h, int i) { Y = y; hidden = h; Inside = i; }
    public int H => hidden;
}

public readonly record struct Id
{
    private readonly string value;
    public Id(string v) { value = v; }
    public string V => value;
}

public static class Program
{
    public static void Main()
    {
        var p = new P(5, 2, 3);
        Console.WriteLine(p);
        Console.WriteLine(p.H + p.Inside);
        Console.WriteLine(p == new P(5, 9, 3));
        Console.WriteLine(new Id("a"));
        Console.WriteLine(new Id(v: "b").V);
    }
}
`, "P { Y = 5, H = 2 }\n5\nFalse\nId { V = a }\nb\n")
    }

    /// The members are declared at their C# position, so `ToString` keeps the
    /// C# order.
    @Fact
    func ToStringKeepsTheDeclarationOrderOfWritableMembers() {
        AssertRunsLikeCSharp(`
using System;

public record struct A
{
    public int X { get; set; }
    public int Y { get; set; }
    public A(int y, int x) { Y = y; X = x; }
}

public record struct B
{
    public int Z => 1;
    public int Y { get; set; }
    public B(int y) { Y = y; }
}

public static class Program
{
    public static void Main()
    {
        var a = new A(1, 2);
        a.X += 10;
        Console.WriteLine(a);
        var b = new B(3);
        b.Y++;
        Console.WriteLine(b);
    }
}
`, "A { X = 12, Y = 1 }\nB { Z = 1, Y = 4 }\n")
    }

    /// These orders of arguments and members give the same result when the struct
    /// literal sets the primary-constructor members first.
    @Fact
    func ConstructionThatAStructLiteralCanReplayStillCompiles() {
        AssertRunsLikeCSharp(`
using System;

public struct Inner { public int V; }
public struct Pos { public int X; }

public record struct T
{
    public Inner I;
    private int h;
    public T(Inner i, int x) { I = i; h = x; }
    public int H => h;
}

public record struct U
{
    private Pos p;
    public U(Pos q) { p = q; }
    public string S => p.Equals(default(Pos)) ? "zero" : "set";
}

public record struct F
{
    private int k;
    public int X;
    public F(int x) { X = x; k = 7; }
    public int K => k;
}

public static class Program
{
    static Inner Make() => new Inner { V = 3 };

    public static void Main()
    {
        int n = 5;
        var t = new T(Make(), n);
        Console.WriteLine($"{t.I.V} {t.H}");
        Console.WriteLine(new U(new Pos()).S);
        Console.WriteLine(new F(1).K + new F(2).X);
    }
}
`, "3 5\nzero\n9\n")
    }

    /// C# code of another project constructs these types by the primary
    /// constructor: a literal there cannot name a member that is not public.
    @Fact
    func EveryConstructionShapeRunsFromAnotherProject() {
        let library = CSharpProjectLoader.LoadInMemory([](string, source string){("Lib.cs", `
namespace Lib
{
    public struct Inner { public int V; public void Mutate() { V++; } }

    public record struct Id
    {
        private readonly string value;
        private int n;
        public Id(string v, int m = 7) { value = v; n = m; }
        public string V => value + n;
        public int Extra { get; set; }
    }

    public record struct Mixed
    {
        private int hidden;
        public Inner I;
        public int P { get; }
        public Mixed(int h, Inner i, int p = 3) { hidden = h; I = i; P = p; }
        public int H => hidden;
    }

    public record struct Gen<T>
    {
        public T Value { get; set; }
        public Gen(T value) { Value = value; }
    }
}
`)}, CSharpProjectLoader.RuntimeReferences(), "Lib")
        let references = List[MetadataReference](CSharpProjectLoader.RuntimeReferences())
        references.Add(library.Compilation.ToMetadataReference())
        let application = CSharpProjectLoader.LoadInMemory([](string, source string){("App.cs", `
using System;
using System.Collections.Generic;
using Lib;

static class Program
{
    static int N(int v) { Console.WriteLine($"eval {v}"); return v; }
    static readonly Id Field = new Id("f");

    public static void Main()
    {
        Console.WriteLine(new Id("a", 1).V);
        Console.WriteLine(new Id(v: "b").V);
        Console.WriteLine(new Id(m: N(2), v: N(1).ToString()).V);
        Console.WriteLine(new Id("c") { Extra = N(5) });
        Id target = new("d", 2);
        Console.WriteLine(target.V + Field.V);
        var m = new Mixed(N(8), new Inner { V = 1 });
        m.I.Mutate();
        Console.WriteLine($"{m.H} {m.I.V} {m.P}");
        var list = new List<Mixed> { new Mixed(p: 4, h: 5, i: default) };
        Console.WriteLine($"{list[0].H} {list[0].P}");
        var g = new Gen<string>("g");
        g.Value += "!";
        Console.WriteLine(g);
        Func<int, Id> make = x => new Id("l", x);
        Console.WriteLine(make(6).V);
    }
}
`)}, references, "App")
        let siblings = []CSharpCompilation{application.Compilation, library.Compilation}
        let printedLibrary = Translate(library, siblings).Printed
        let printedApplication = Translate(application, siblings).Printed
        let directory = NewWorkDirectory()
        let libraryAssembly = Path.Combine(directory, "Lib.dll")
        Compile(directory, "Lib", printedLibrary, "/target:library /out:\"$libraryAssembly\"")
        let applicationAssembly = Path.Combine(directory, "App.dll")
        Compile(
            directory,
            "App",
            printedApplication,
            "/target:exe /out:\"$applicationAssembly\" /r:\"$libraryAssembly\""
        )
        let (exit, output) = RunDotnet("\"$applicationAssembly\"")
        Assert.True(exit == 0, output)
        Assert.Equal(
            "a1\nb7\neval 2\neval 1\n12\neval 5\nId { V = c7, Extra = 5 }\nd2f7\neval 8\n8 2 3\n5 4\nGen { Value = g! }\nl6\n",
            output.ReplaceLineEndings("\n")
        )
    }

    /// A method that only reads a private struct field does not need the field in
    /// place, and a `readonly` field can be assigned after the constructor call.
    @Fact
    func PrivateStructFieldThatIsOnlyReadStaysConstructible() {
        AssertRunsLikeCSharp(`
using System;

public struct Pos
{
    public int X;
    public int Twice() => X * 2 + Zero();
    int Zero() => X - X;
}

public struct Inner { public int V; }

public record struct T
{
    private Pos p;
    public T(Pos q) { p = q; }
    public int D => p.Twice();
}

public record struct U
{
    public Inner I;
    public readonly int R;
    private int h;
    public U(Inner i, int r, int x) { I = i; R = r; h = x; }
}

public static class Program
{
    public static void Main()
    {
        Console.WriteLine(new T(new Pos { X = 2 }).D);
        var u = new U(new Inner { V = 1 }, 2, 3);
        Console.WriteLine(u.I.V + u.R);
        Console.WriteLine(u == new U(new Inner { V = 1 }, 2, 3));
        Console.WriteLine(u == new U(new Inner { V = 9 }, 2, 3));
    }
}
`, "4\n3\nTrue\nFalse\n")
    }

    /// A lambda can change a local between two arguments, also in top-level
    /// statements.
    @Fact
    func LocalThatALambdaWritesIsNotReordered() {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", `
using System;

int n = 1;
Action bump = () => n++;
Func<Inner> make = () => { bump(); return default; };
Console.WriteLine(new T(make(), n).H);

public struct Inner { public int V; }

public record struct T
{
    public Inner I;
    private int h;
    public T(Inner i, int x) { I = i; h = x; }
    public int H => h;
}
`)}, CSharpProjectLoader.RuntimeReferences(), "Probe", OutputKind.ConsoleApplication)
        let context = Translate(project, nil).Context
        Assert.Contains(
            context.Diagnostics,
            (diagnostic TranslationDiagnostic) -> diagnostic.Severity != TranslationSeverity.Info &&
                diagnostic.Message?.Contains("#7464", StringComparison.Ordinal) == true
        )
    }

    /// A member that an extension method writes through `this` stays in its
    /// declared form, and a struct literal outside the type cannot assign it.
    @Fact
    func PrivateStructFieldThatAnExtensionMethodWritesIsReported() {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", `
public static class PosExtensions
{
    public static void Bump(this ref Pos p) => p.X++;
}

public struct Pos { public int X; public void Go() => this.Bump(); }

public record struct T
{
    private Pos p;
    public T(Pos q) { p = q; }
    public int D { get { p.Go(); return p.X; } }
}

public static class Program
{
    public static int Run() => new T(new Pos()).D;
}
`)})
        let context = Translate(project, nil).Context
        Assert.Contains(
            context.Diagnostics,
            (diagnostic TranslationDiagnostic) -> diagnostic.Severity != TranslationSeverity.Info &&
                diagnostic.Message?.Contains("GS0472", StringComparison.Ordinal) == true
        )
    }

    /// A struct literal cannot keep the C# order of these constructors, so the
    /// translator reports them.
    @Theory
    @InlineData(
        "int a; public int B { get; set; } public int A { get => a; set => a = value + B; } public P(int x, int y) { B = y; A = x; }",
        "new P(1, 2)",
        "#7459"
    )
    @InlineData(
        "public Counter C; private int h; public P(Counter x, int y) { C = x; h = y; }",
        "new P(new Counter(), Next())",
        "#7464"
    )
    @InlineData(
        "int a; int b; public int A { get => a; set => a = value; } public int B { get => b; set => b = value; } public P(int x, int y) { A = x; B = y; }",
        "new P(Next(), Next())",
        "#7459"
    )
    @InlineData(
        "public Made M; private object h; public P(Made x, object y) { M = x; h = y; }",
        "new P(new Made(1), new object())",
        "#7464"
    )
    func ConstructorThatAStructLiteralCannotReplayIsReported(members string, creation string, issue string) {
        let source = `
public struct Counter { public int N; public void Inc() { N++; } }

public struct Made { public int N; public Made(int n) { System.Console.WriteLine(n); N = n; } }

public record struct P
{
    ` + members + `
}

public static class Program
{
    static int Next() => 1;
    static object Use() => ` + creation + `;
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
        let context = Translate(project, nil).Context
        Assert.Contains(
            context.Diagnostics,
            (diagnostic TranslationDiagnostic) -> diagnostic.Severity != TranslationSeverity.Info &&
                diagnostic.Message?.Contains(issue, StringComparison.Ordinal) == true
        )
    }

    shared {
        private func Translate(project LoadedCSharpProject, siblings IReadOnlyList[CSharpCompilation]?)(
            Printed string,
            Context TranslationContext
        ) {
            Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
            let document = Assert.Single(project.Documents)
            let context = if siblings == nil {
                TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            } else {
                TranslationContext(project.Compilation, document.SemanticModel, document.FilePath, siblings)
            }
            let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
            return (printed, context)
        }

        private func AssertRunsLikeCSharp(source string, expected string) {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", source)})
            let printed = Translate(project, nil).Printed
            let directory = NewWorkDirectory()
            let assembly = Path.Combine(directory, "Snippet.dll")
            Compile(directory, "Snippet", printed, "/target:exe /out:\"$assembly\"")
            let (exit, output) = RunDotnet("\"$assembly\"")
            Assert.True(exit == 0, output)
            Assert.Equal(expected, output.ReplaceLineEndings("\n"))
        }

        private func NewWorkDirectory() string {
            let directory = Path.Combine(AppContext.BaseDirectory, "issue-7459", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            return directory
        }

        private func Compile(directory string, name string, printed string, options string) {
            var compiler string? = nil
            var root DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while root != nil && compiler == nil {
                for configuration in[]string{"Release", "Debug"} {
                    let candidate = Path.Combine(root.FullName, "out", "bin", configuration, "Compiler", "gsc.dll")
                    if compiler == nil && File.Exists(candidate) {
                        compiler = candidate
                    }
                }
                root = root.Parent
            }
            Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
            let source = Path.Combine(directory, name + ".gs")
            File.WriteAllText(source, printed)
            let (exit, output) = RunDotnet("\"$compiler\" $options \"$source\"")
            Assert.True(exit == 0, output + "\n" + printed)
        }

        private func RunDotnet(arguments string)(Exit int32, Output string) {
            let startInfo = ProcessStartInfo("dotnet", arguments){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let process = Process.Start(startInfo)!!
            let error = process.StandardError.ReadToEndAsync()
            let output = process.StandardOutput.ReadToEnd()
            process.WaitForExit()
            return (process.ExitCode, output + error.Result)
        }
    }
}
