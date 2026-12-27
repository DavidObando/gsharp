package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #6427: `Array.ConvertAll[Type, string?](types, (t Type) -> t.FullName)`
/// failed with GS0155 because `BindClrParameterConversions` passed the erased
/// CLR delegate type (`Converter<Type, string>`) rather than the symbolic
/// instantiated `rejectionTargetType` (`Converter[Type, string?]`) when
/// converting a `BoundFunctionLiteralExpression` argument, and
/// `ExpressionBinder.Calls.Invocation` probed explicit-type-argument parameter
/// types without `MemberLookup.GetClrMethodParameterTypeSymbol`.
open class Issue6427NullableNominalDelegateEmitTests {
    @Fact
    func ArrayConvertAll_ExplicitlyTypedLambdaReturningNullable_CompilesVerifiesAndRuns() {
        const source = `package Issue6427.App

import System

func Main() {
    let types = []Type{typeof(int32), typeof(string)}
    let fullNames = Array.ConvertAll[Type, string?](types, (t Type) -> t.FullName)
    let withNil = Array.ConvertAll[Type, string?](types, (t Type) -> if t == typeof(int32) { nil } else { t.Name })
    let inferred = Array.ConvertAll[Type, string?](types, t -> t.FullName)
    Console.WriteLine(string.Join(",", fullNames))
    Console.WriteLine((withNil[0] ?? "<nil>") + "," + (withNil[1] ?? "<nil>"))
    Console.WriteLine(string.Join(",", inferred))
}`
        using let artifacts = Compile(source)
        IlVerifier.Verify(artifacts.OutputPath)
        Assert.Equal(
            "System.Int32,System.String${Environment.NewLine}<nil>,String${Environment.NewLine}System.Int32,System.String${Environment.NewLine}",
            Run(artifacts.OutputPath)
        )
    }

    @Fact
    func ArrayConvertAll_NonNullableOutputType_StillRejectsNullableLambdaReturn() {
        const source = `package Issue6427.Strict

import System

func Main() {
    let types = []Type{typeof(int32)}
    let fullNames = Array.ConvertAll[Type, string](types, (t Type) -> t.FullName)
    Console.WriteLine(fullNames.Length)
}`
        using let artifacts = Compile(source, expectSuccess: false)
        Assert.NotEqual(0, artifacts.ExitCode)
        let output = artifacts.Stdout + artifacts.Stderr
        Assert.True(output.Contains("GS0155", StringComparison.Ordinal), output)
    }

    @Fact
    func ConcurrentDictionary_GetOrAdd_InferredGenericMethodTypeArg_BindsLambdaAndRuns() {
        const source = `package Issue6427.InferredInstance

import System
import System.Collections.Concurrent

func Main() {
    let dict = ConcurrentDictionary[string, int32]()
    let value = dict.GetOrAdd("a", (key, n) -> key.Length + n, 2)
    Console.WriteLine(value)
}`
        using let artifacts = Compile(source)
        IlVerifier.Verify(artifacts.OutputPath)
        Assert.Equal("3${Environment.NewLine}", Run(artifacts.OutputPath))
    }

    private class CompilationArtifacts : IDisposable {
        init(directory string, outputPath string, exitCode int32, stdout string, stderr string) {
            this.Directory = directory
            this.OutputPath = outputPath
            this.ExitCode = exitCode
            this.Stdout = stdout
            this.Stderr = stderr
        }

        prop Directory string {
            get;
        }

        prop OutputPath string {
            get;
        }

        prop ExitCode int32 {
            get;
        }

        prop Stdout string {
            get;
        }

        prop Stderr string {
            get;
        }

        func Dispose() {
            try {
                Directory.Delete(this.Directory, recursive: true)
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    shared {
        private func Compile(source string, expectSuccess bool = true) Issue6427NullableNominalDelegateEmitTests
            .CompilationArtifacts {
            let directory = Path.Combine(AppContext.BaseDirectory, "issue6427-artifacts", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            let sourcePath = Path.Combine(directory, "test.gs")
            let outputPath = Path.Combine(directory, "Issue6427.App.dll")
            File.WriteAllText(sourcePath, source)
            let result = RunCompiler(
                []string{"/out:" + outputPath, "/target:exe", "/targetframework:net10.0", sourcePath}
            )
            if expectSuccess {
                Assert.True(
                    result.ExitCode == 0,
                    "Expected compile success, got exit ${result.ExitCode}.${Environment.NewLine}STDOUT:${Environment.NewLine}${result.Stdout}${Environment.NewLine}STDERR:${Environment.NewLine}${result.Stderr}"
                )
            }
            return CompilationArtifacts(directory, outputPath, result.ExitCode, result.Stdout, result.Stderr)
        }

        private func RunCompiler(args []string)(ExitCode int32, Stdout string, Stderr string) {
            let origOut = Console.Out
            let origErr = Console.Error
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exitCode = 0
            try {
                exitCode = Program.Main(args)
            } finally {
                Console.SetOut(origOut)
                Console.SetError(origErr)
            }
            return (exitCode, stdout.ToString(), stderr.ToString())
        }

        private func Run(assemblyPath string) string {
            let psi = ProcessStartInfo("dotnet", "\"${assemblyPath}\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let process = Process.Start(psi)!!
            let stdout = process.StandardOutput.ReadToEnd()
            let stderr = process.StandardError.ReadToEnd()
            process.WaitForExit()
            Assert.True(process.ExitCode == 0, "Program failed with exit ${process.ExitCode}: ${stderr}")
            return stdout
        }
    }
}
