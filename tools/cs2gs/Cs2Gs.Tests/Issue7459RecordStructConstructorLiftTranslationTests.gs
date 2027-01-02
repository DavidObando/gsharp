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

public static class Program
{
    static Inner Make() => new Inner { V = 3 };

    public static void Main()
    {
        int n = 5;
        var t = new T(Make(), n);
        Console.WriteLine($"{t.I.V} {t.H}");
        Console.WriteLine(new U(new Pos()).S);
    }
}
`, "3 5\nzero\n")
    }

    /// A private member stays a primary-constructor parameter. C# code of another
    /// project must still construct the type, by the primary constructor.
    @Fact
    func PrivateMemberTypeIsStillConstructedFromAnotherProject() {
        let library = CSharpProjectLoader.LoadInMemory([](string, source string){("Lib.cs", `
namespace Lib
{
    public record struct Id
    {
        private readonly string value;
        public Id(string v) { value = v; }
        public string V => value;
    }
}
`)}, CSharpProjectLoader.RuntimeReferences(), "Lib")
        let references = List[MetadataReference](CSharpProjectLoader.RuntimeReferences())
        references.Add(library.Compilation.ToMetadataReference())
        let application = CSharpProjectLoader.LoadInMemory([](string, source string){("App.cs", `
using System;
using Lib;

public static class Program
{
    public static void Main()
    {
        var id = new Id("a");
        Console.WriteLine(id.V);
        Console.WriteLine(id);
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
        Assert.Equal("a\nId { V = a }\n", output.ReplaceLineEndings("\n"))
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
    func ConstructorThatAStructLiteralCannotReplayIsReported(members string, creation string, issue string) {
        let source = `
public struct Counter { public int N; public void Inc() { N++; } }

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
