// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #7424: C# lets later code write a settable property or a field that the
/// explicit constructor of a `record struct` assigns. The translated G# must let it too.
class Issue7424RecordStructConstructorMemberTranslationTests {
    @Fact
    func ConstructorAssignedRecordStructMembersStayWritableAndRunLikeCSharp() {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", `#nullable enable
using System;

namespace Demo
{
    public record struct P
    {
        public int X { get; set; }
        public string Name { get; private set; }
        public int Total;
        private int hidden;
        public P(int x, string name, int total, int secret) { X = x; Name = name; Total = total; hidden = secret; }
        public void Bump() { Name += "!"; hidden++; }
        public int Hidden => hidden;
    }

    public record struct G<T>
    {
        public T Value { get; set; }
        public G(T value) { Value = value; }
    }

    public partial record struct Mixed
    {
        public int A { get; }
        public int B { get; set; }
        public readonly int C;
        public int D { get; init; }
        public Mixed(int a, int b, int c, int d) { A = a; B = b; C = c; D = d; }
    }

    public readonly record struct Fixed
    {
        public int X { get; }
        public Fixed(int x) { X = x; }
    }

    public static class Program
    {
        public static void Main()
        {
            var p = new P(1, "a", 2, 3);
            p.X = 5;
            p.X += 2;
            p.X++;
            p.Total = 9;
            p.Total--;
            p.Bump();
            var copy = p;
            copy.X = 100;
            Console.WriteLine($"{p.X} {copy.X} {p.Name} {p.Total} {p.Hidden} {p == copy}");
            var g = new G<string>("v");
            g.Value = "w";
            Console.WriteLine(g);
            var m = new Mixed(1, 2, 3, 4);
            m.B = 20;
            Console.WriteLine(m);
            Console.WriteLine(new Fixed(3));
            Console.WriteLine(typeof(P).GetProperty("Name")!.SetMethod!.IsPublic);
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
            "8 100 a! 8 4 False\nG { Value = w }\nMixed { A = 1, B = 20, C = 3, D = 4 }\nFixed { X = 3 }\nFalse\n",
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
            let workDirectory = Path.Combine(AppContext.BaseDirectory, "issue-7424", Guid.NewGuid().ToString("N"))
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
