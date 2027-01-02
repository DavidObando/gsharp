// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #7423: C# lets later code write a positional property of a `record struct`
/// that is not `readonly`. The translated G# must let it too.
class Issue7423RecordStructPositionalAssignmentTranslationTests {
    @Fact
    func PositionalRecordStructPropertiesStayWritableAndRunLikeCSharp() {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", `#nullable enable
using System;

namespace Demo
{
    [AttributeUsage(AttributeTargets.Property)]
    public sealed class MarkAttribute : Attribute { }

    public record struct Q(int X);

    public record struct R([property: Mark] int X, string? Name, params int[] Rest)
    {
        public int Total;
        public void Reset() { X = 0; Name = null; }
    }

    public record struct G<T>(T Value);

    public record struct E(int A, int B)
    {
        public int A { get; set; } = A * 10;
    }

    public record struct L(params System.Collections.Generic.List<int> Items);

    public readonly record struct Fixed(int X);

    public static class Program
    {
        public static void Main()
        {
            var q = new Q(1);
            q.X = 2;
            q.X += 3;
            q.X++;
            var copy = q;
            copy.X = 100;
            Console.WriteLine($"{q.X} {copy.X} {q == copy}");
            var r = new R(1, "a", 7, 8);
            r.Name = "b";
            r.Rest = new[] { 9 };
            r.Total = 4;
            Console.WriteLine($"{r.X} {r.Name} {r.Rest.Length} {r.Rest[0]}");
            r.Reset();
            Console.WriteLine($"{r.X} {r.Name == null}");
            var (x, name, rest) = r with { X = 5 };
            Console.WriteLine($"{x} {name == null} {rest.Length}");
            var g = new G<string>("v");
            g.Value = "w";
            Console.WriteLine(g);
            var e = new E(1, 2);
            e.A++;
            e.B++;
            Console.WriteLine(e);
            var l = new L(1, 2);
            l.Items = new System.Collections.Generic.List<int> { 3 };
            Console.WriteLine($"{l.Items.Count} {l.Items[0]}");
            Console.WriteLine(new Fixed(3));
            var property = typeof(R).GetProperty("X")!;
            Console.WriteLine(Attribute.IsDefined(property, typeof(MarkAttribute)));
            Console.WriteLine(property.SetMethod!.ReturnParameter.GetRequiredCustomModifiers().Length);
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
            "6 100 False\n1 b 1 9\n0 True\n5 True 1\nG { Value = w }\nE { B = 3, A = 11 }\n" +
                "1 3\nFixed { X = 3 }\nTrue\n0\n",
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
            let workDirectory = Path.Combine(AppContext.BaseDirectory, "issue-7423", Guid.NewGuid().ToString("N"))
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
