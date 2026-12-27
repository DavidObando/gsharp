// <copyright file="Issue6961MixedCoreLibraryTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

class Issue6961MixedCoreLibraryTests {
    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func RejectsUsedImplementationLibraryAgainstReferenceCore(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
        let pack = Path.Combine(AppContext.BaseDirectory, "net10-refpack", "ref", "net10.0")
        let implementation = Directory.GetFiles(runtime, "*.dll")
        let references = Directory.GetFiles(pack, "*.dll")
        let mixed = fixture.CompileCSharpAgainst(ContractSource, "Mixed", implementation)
        let normal = fixture.CompileCSharpAgainst(ContractSource, "Normal", references)

        let callback = `Console.Write(M.Async(async (n) -> Keys.Maybe(n), async (n) -> Keys.Maybe(0)).GetAwaiter().GetResult() == nil)

class Keys {
    shared {
        public func Maybe(n int32) string? -> n == 0 ? nil : "text"
    }
}
`
        Reject(mode, fixture.Directory, mixed, references, callback, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `Console.Write(M.EV(M.MakeE()))`, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `Console.Write(M.Arr()[1].X)`, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `Console.Write(E.B)`, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `func F(s S) {}
Console.Write(42)
`, "3,10")
        Reject(mode, fixture.Directory, mixed, references, `func First() { M.Arr() }
func Second() { M.Arr() }
M.Arr()
`, "3,16")

        Accept(mode, fixture.Directory, mixed, references, "Console.Write(42)", "42")
        Accept(mode, fixture.Directory, mixed, []string{}, callback, "True")
        Accept(mode, fixture.Directory, mixed, implementation, callback, "True")
        Accept(mode, fixture.Directory, normal, implementation, callback, "True")
        Accept(mode, fixture.Directory, normal, references, callback, "True")
    }

    shared {
        private const ContractSource string = `#nullable enable
using System;
using System.Threading.Tasks;
namespace Contract {
    public enum E { A, B }
    public struct S { public int X; }
    public static class M {
        public static string EV(Enum e) => e.ToString();
        public static E MakeE() => E.B;
        public static S[] Arr() => new[] { new S { X = 1 }, new S { X = 42 } };
        public static Task<T> Async<T>(Func<int, Task<T>> left, Func<int, Task<T>> right) => right(42);
    }
}`

        private func Reject(
            mode string,
            directory string,
            library string,
            paths []string,
            source string,
            position string
        ) {
            let (image, status, stdout, stderr) = Compile(mode, directory, library, paths, source)
            let diagnostic = Assert.Single(
                Regex.Matches(stdout + stderr, `Probe\.gs\(([^\n]+)\): error (GS\d+): ([^\n]+)`)
            )
            Assert.NotEqual(0, status)
            Assert.Equal("GS0658", diagnostic.Groups[2].Value)
            Assert.StartsWith(position + ",", diagnostic.Groups[1].Value, StringComparison.Ordinal)
            Assert.Contains("'Mixed'", diagnostic.Groups[3].Value)
            Assert.Contains("'System.Private.CoreLib'", diagnostic.Groups[3].Value)
            Assert.Contains("reference pack or pass the implementation assemblies", diagnostic.Groups[3].Value)
            Assert.False(File.Exists(image))
        }

        private func Accept(
            mode string,
            directory string,
            library string,
            paths []string,
            source string,
            expected string
        ) {
            let (image, status, stdout, stderr) = Compile(mode, directory, library, paths, source)
            Assert.True(status == 0, stdout + stderr)
            let result = Run(mode, []string{image})
            Assert.True(result.ExitCode == 0, result.Stdout + result.Stderr)
            Assert.Equal(expected, result.Stdout)
        }

        private func Compile(mode string, directory string, library string, paths []string, source string)(
            Image string,
            ExitCode int32,
            Stdout string,
            Stderr string
        ) {
            let probe = Path.Combine(directory, "Probe.gs")
            let image = Path.Combine(directory, "App.dll")
            File.Delete(image)
            File.WriteAllText(probe, "import System\nimport Contract\n" + source)
            let args = List[string]{
                typeof(Program).Assembly.Location,
                probe,
                "/out:" + image,
                "/tfm:net10.0",
                "/r:" + library
            }
            args.AddRange(
                paths.OrderBy((path string) -> path, StringComparer.Ordinal).Select((path string) -> "/r:" + path)
            )
            let result = Run(mode, args)
            return (image, result.ExitCode, result.Stdout, result.Stderr)
        }

        private func Run(mode string, arguments IEnumerable[string])(ExitCode int32, Stdout string, Stderr string) {
            let start = ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.Environment["GSHARP_METADATA_MODEL"] = mode
            for argument in arguments {
                start.ArgumentList.Add(argument)
            }
            return IlVerifier.RunProcess(start, "mixed core library", 30_000)
        }
    }
}
