// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #7365: a record member that C# lets later code write must stay writable.
/// A primary-constructor member of a G# data type is init-only (GS0372).
class Issue7365RecordSettablePropertyTranslationTests {
    @Fact
    func SettableRecordMembersStayWritableAndRunLikeCSharp() {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", `using System;

namespace Demo
{
    public record C
    {
        public Action? Handler { get; set; }
        public int Count { get; set; }
        public int Start { get; set; } = 3;
        public string Name { get; set; } = Names.Next();
        public int Hidden { get; private set; }
        public int Init { get; init; } = 2;
        public void Bump() => Hidden++;
    }

    public static class Names
    {
        public static string Next() => "n";
    }

    public record P(int Id)
    {
        public int Extra { get; set; }
    }

    public record E
    {
        public int X { get; set; }
        public E() { }
        public E(int x) { X = x; }
    }

    public record struct S
    {
        public int X { get; set; }
    }

    public static class Program
    {
        public static void Main()
        {
            var c = new C { Count = 1 };
            c.Handler += () => Console.WriteLine("h");
            c.Handler?.Invoke();
            c.Count += 4;
            c.Start = c.Start + 1;
            c.Name = "m";
            c.Bump();
            Console.WriteLine($"{c.Count} {c.Start} {c.Name} {c.Hidden} {c.Init}");
            var d = c with { Count = 9 };
            Console.WriteLine($"{d.Count} {c.Count} {c == d}");
            d.Count = 5;
            Console.WriteLine(c == d);
            Console.WriteLine(d);
            var g = c with { };
            g.Start = 99;
            Console.WriteLine(c == g);
            g.Start = c.Start;
            g.Name = "zz";
            Console.WriteLine(c == g);
            var p = new P(1) { Extra = 2 };
            p.Extra++;
            Console.WriteLine($"{p.Id} {p.Extra}");
            var e = new E(1);
            e.X = 2;
            Console.WriteLine(e.X);
            var s = new S { X = 1 };
            s.X = 2;
            Console.WriteLine(s.X);
        }
    }
}`)})
        Assert.True(project.BoundWithoutErrors, string.Join("\n", project.ErrorDiagnostics))
        var document LoadedDocument? = nil
        for candidate in project.Documents {
            document = candidate
        }
        let context = TranslationContext(project.Compilation, document!!.SemanticModel, document!!.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document!!, context))

        TranslationTestValidation.AssertBinds(printed)
        Assert.Equal(
            "h\n5 4 m 1 2\n9 5 False\nTrue\n" +
                "C { Handler = System.Action, Count = 5, Start = 4, Name = m, Hidden = 1, Init = 2 }\n" +
                "False\nFalse\n1 3\n2\n2\n",
            CompileAndRun(printed)
        )
    }

    shared {
        private func CompileAndRun(printed string) string {
            var compiler string? = nil
            var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while directory != nil && compiler == nil {
                for configuration in[]string{"Release", "Debug"} {
                    let candidate = Path.Combine(directory.FullName, "out", "bin", configuration, "Compiler", "gsc.dll")
                    if compiler == nil && File.Exists(candidate) {
                        compiler = candidate
                    }
                }
                directory = directory.Parent
            }
            Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
            let workDirectory = Path.Combine(AppContext.BaseDirectory, "issue-7365", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(workDirectory)
            let source = Path.Combine(workDirectory, "Snippet.gs")
            let assembly = Path.Combine(workDirectory, "Snippet.dll")
            File.WriteAllText(source, printed)
            let (compileExit, compileOutput) = RunDotnet("\"$compiler\" /target:exe /out:\"$assembly\" \"$source\"")
            Assert.True(compileExit == 0, compileOutput + "\n" + printed)
            let (runExit, runOutput) = RunDotnet("\"$assembly\"")
            Assert.True(runExit == 0, runOutput)
            return runOutput.ReplaceLineEndings("\n")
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
