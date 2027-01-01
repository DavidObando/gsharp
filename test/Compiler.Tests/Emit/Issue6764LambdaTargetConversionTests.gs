// <copyright file="Issue6764LambdaTargetConversionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issues #6764 and #6788: lambda arguments to source-declared parameters.
/// @remarks Each expected output is the output of the same program in C# (Roslyn, net10.0).
/// #6764: an explicitly typed lambda passed to a source `Expression[Func[...]]` parameter gets the
/// representation-changing return conversion (`Convert`) in its tree; a reference upcast keeps the
/// natural body. #6788: a source generic method type parameter reachable only through a delegate
/// return is inferred from an untyped lambda's body, so `Add[T](x T)` is not applicable to a
/// lambda and `Add[T](f Func[IServiceProvider, T])` is selected.
open class Issue6764LambdaTargetConversionTests {
    @Theory
    @InlineData("handles")
    @InlineData("mlc")
    func ImportedAsyncNilBodiesPreferTaskWithResult(mode string) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            using let fixture = NativeSliceLanguageTests.Fixture()
            let library = fixture.CompileCSharp(`
using System;
using System.Threading.Tasks;
namespace ImportedAsyncNil;
public class Api {
    public static string Pick(Func<Task<object?>> _) => "Task";
    public static string Pick(Func<ValueTask> _) => "ValueTask";
    public static string Other(Func<Task<object?>> _, object value) => "Task";
    public static string Other(Func<ValueTask> _, string value) => "ValueTask";
}
`, "ImportedAsyncNil", explicitReferences: true)
            let args = fixture.ReferencePackArguments(true).Append("/r:" + library).ToArray()
            let app = fixture.Compile(`
import ImportedAsyncNil
import System
import System.Threading.Tasks

Console.WriteLine(Api.Pick(async () -> nil))
Console.WriteLine(Api.Pick(async () -> {
    await Task.Yield()
    nil
}))
Console.WriteLine(Api.Pick(async () -> {
    await Task.Yield()
    return nil
}))
Console.WriteLine(Api.Pick(async () -> { await Task.Yield() }))
let stored Func[ValueTask] = async () -> { await Task.Yield() }
Console.WriteLine(Api.Pick(stored))
Console.WriteLine(Api.Other(async () -> nil, "s"))
`, "ImportedAsyncNilApp", true, args)
            IlVerifier.Verify(app, additionalReferences: []string{library})
            Assert.Equal("Task\nTask\nTask\nValueTask\nValueTask\nValueTask\n", fixture.Run(app))
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    @Fact
    func ExpressionTreeArgument_ContainsReturnConversion() {
        AssertRuntime(`import System
import System.Linq.Expressions

func X(f Expression[Func[uint32, int64]]) string -> f.Body.ToString() + " " + f.Compile()(3u).ToString()
func R(f Expression[Func[string, object]]) string -> f.Body.ToString() + " " + f.Compile()("s").ToString()
func N(f Expression[Func[int32, int32?]]) string -> f.Body.ToString() + " " + f.Compile()(4).ToString()
func D(f Func[uint32, int64]) string -> f(5u).ToString()

Console.WriteLine(X((x uint32) -> x))
Console.WriteLine(X(x -> x))
Console.WriteLine(R((x string) -> x))
Console.WriteLine(N((x int32) -> x))
Console.WriteLine(D((x uint32) -> x))`, "Convert(x, Int64) 3\nConvert(x, Int64) 3\nx s\nConvert(x, Nullable`1) 4\n5\n")
    }

    @Fact
    func UntypedLambda_InfersSourceTypeParameterFromBody() {
        AssertRuntime(`import System
import System.Collections.Generic

class Gate {
    prop Name string
    init(n string) { Name = n }
}

func Add[T](f Func[IServiceProvider, T]) string -> "factory " + typeof(T).Name
func Add[T](x T) string -> "instance " + typeof(T).Name
func Map[T, R](xs List[T], f Func[T, R]) R -> f(xs[0])

Console.WriteLine(Add(sp -> Gate("g")))
Console.WriteLine(Add(sp -> "g"))
Console.WriteLine(Add(sp -> {
    let gate = Gate("b")
    return gate
}))
Console.WriteLine(Add("g"))
let xs = List[int32]()
xs.Add(2)
Console.WriteLine(Map(xs, x -> x.ToString() + "!"))`, "factory Gate\nfactory String\nfactory Gate\ninstance String\n2!\n")
    }

    /// #6788 review: output inference repeats until it binds nothing new, so an
    /// earlier lambda can read a type parameter that a later lambda binds, both
    /// in final binding and in the overload candidate filter. `K` needs the
    /// candidate filter to infer `U = string` so the `struct` overload fails its
    /// constraint, as in C#.
    @Fact
    func UntypedLambda_InfersFromLaterLambdaFirst() {
        AssertRuntime(`import System

func M[T, U](g Func[T, U], f Func[int32, T]) U -> g(f(4))
func O[T, U](g Func[T, U], f Func[int32, T]) string -> "generic " + typeof(T).Name + " " + typeof(U).Name + " " + g(f(5)).ToString()
func O(a int32) string -> "int"
func K[T, U struct](g Func[T, U], f Func[int32, T]) string -> "struct " + g(f(5)).ToString()
func K[T, U class](g Func[T, U], f Func[int64, T]) string -> "class " + g(f(5)).ToString()

Console.WriteLine(M(x -> x.ToString() + "!", n -> n))
Console.WriteLine(M(n -> n * 2, n -> int64(n)))
Console.WriteLine(O(x -> x.ToString(), n -> n + 1))
Console.WriteLine(O(3))
Console.WriteLine(K(x -> x.ToString(), n -> n + 1))`, "4!\n8\ngeneric Int32 String 6\nint\nclass 6\n")
    }

    private func AssertRuntime(source string, expected string) {
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            Assert.Equal(expected.ReplaceLineEndings(Environment.NewLine), CompileAndRun(source))
        }
    }

    private func CompileAndRun(source string) string {
        let directory = Directory.CreateTempSubdirectory("gs_issue6764_").FullName
        try {
            let sourcePath = Path.Combine(directory, "test.gs")
            let outputPath = Path.Combine(directory, "test.dll")
            File.WriteAllText(sourcePath, source)
            let exitCode = Program.Main(
                []string{"/out:" + outputPath, "/target:exe", "/targetframework:net10.0", sourcePath}
            )
            Assert.Equal(0, exitCode)
            IlVerifier.Verify(outputPath)
            let startInfo = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = directory
            }
            startInfo.ArgumentList.Add("exec")
            startInfo.ArgumentList.Add("--runtimeconfig")
            startInfo.ArgumentList.Add(Path.ChangeExtension(outputPath, ".runtimeconfig.json"))
            startInfo.ArgumentList.Add(outputPath)
            using let process = Process.Start(startInfo) ??
                throw InvalidOperationException("Failed to start dotnet exec.")
            let stdout = process.StandardOutput.ReadToEnd()
            let stderr = process.StandardError.ReadToEnd()
            Assert.True(process.WaitForExit(30_000), "dotnet exec timed out.")
            Assert.True(process.ExitCode == 0, "exited ${process.ExitCode}\n$stderr")
            return stdout.ReplaceLineEndings(Environment.NewLine)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }
}
