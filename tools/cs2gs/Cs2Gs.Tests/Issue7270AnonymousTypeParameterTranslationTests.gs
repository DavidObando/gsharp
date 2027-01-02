// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #7270: an anonymous type that holds a value of a type parameter type
/// needs a generic data class, because the declaration is at top level.
class Issue7270AnonymousTypeParameterTranslationTests {
    @Fact
    func AnonymousMembersOfTypeParameterTypeRunLikeCSharp() {
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Program.cs", `#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;

namespace Demo
{
    public sealed class TValue
    {
        public override string ToString() => "user";
    }

    public sealed class Box<TItem>
    {
        public object Wrap(TItem item) => new { Value = item, Count = 1 };
    }

    public static class Program
    {
        static object Wrap<T>(T value) => new { Value = value };

        static object Again<U>(U value) => new { Value = value };

        static object Pair<T>(T value, TValue other) => new { Value = value, Other = other };

        static object Deep<T>(T value) => new { Inner = new { Value = value }, List = new List<T> { value } };

        static string Project<T>(IEnumerable<T> items) =>
            string.Join(",", items.Select(item => new { Item = item, Text = item!.ToString() })
                .Where(row => row.Text != "2")
                .Select(row => row.Item));

        public static void Main()
        {
            Console.WriteLine(Wrap(7));
            Console.WriteLine(Wrap<string?>(null));
            Console.WriteLine(Again("a"));
            Console.WriteLine(Wrap(7).Equals(Again(7)));
            Console.WriteLine(new Box<int>().Wrap(3));
            Console.WriteLine(Pair(1, new TValue()));
            Console.WriteLine(Deep(5).ToString()!.Contains("Inner = { Value = 5 }"));
            Console.WriteLine(Project(new[] { 1, 2, 3 }));
            Console.WriteLine(new { Value = 7 });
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
            "{ Value = 7 }\n{ Value =  }\n{ Value = a }\nTrue\n{ Value = 3, Count = 1 }\n" +
                "{ Value = 1, Other = user }\nTrue\n1,3\n{ Value = 7 }\n",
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
            let workDirectory = Path.Combine(AppContext.BaseDirectory, "issue-7270", Guid.NewGuid().ToString("N"))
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
