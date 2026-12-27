// <copyright file="Issue5955NullCoalescingPlatformTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import Xunit

/// Issues #5955 and #4364: end-to-end `gsc` CLI + ILVerify + runtime checks
/// verifying that `seed ?? Lib.Value(true)` (where `Lib.Value` is oblivious)
/// propagates `string!` so explicitly nullable nested stores preserve `nil`
/// while non-null destinations enforce the ADR-0186 §4 boundary nil check.
class Issue5955NullCoalescingPlatformTests {
    private const ObliviousLibrarySource string = `#nullable disable
namespace ObLib5936;
public static class Lib
{
    public static string Value(bool nil) => nil ? null : "x";
}`

    @Fact
    func PlatformCoalesce_NestedNullableStore_PrintsTrueWithoutThrowing() {
        using let library = CSharpFixture(ObliviousLibrarySource, assemblyName: "ObLib5936")
        let (exitCode, stdout, stderr) = CompileAndRun(library.AssemblyPath, `package Issue5955
import ObLib5936
import System

var seed string? = nil
var s string? = nil
var other string? = nil
s = (other = (seed ?? Lib.Value(true)))
Console.WriteLine(object.ReferenceEquals(s, nil))
Console.WriteLine(object.ReferenceEquals(other, nil))
`)
        Assert.True(exitCode == 0, "Expected exit 0, got $exitCode. stderr: $stderr")
        Assert.Equal("True${Environment.NewLine}True${Environment.NewLine}", stdout)
    }

    @Fact
    func PlatformCoalesce_NonNullDestination_EnforcesAdr0186BoundaryCheck() {
        using let library = CSharpFixture(ObliviousLibrarySource, assemblyName: "ObLib5936")
        let (exitCode, _, stderr) = CompileAndRun(library.AssemblyPath, `package Issue5955NonNull
import ObLib5936
import System

var seed string? = nil
let nonNull string = seed ?? Lib.Value(true)
Console.WriteLine(nonNull)
`)
        Assert.NotEqual(0, exitCode)
        Assert.Contains("System.NullReferenceException", stderr, StringComparison.Ordinal)
        Assert.Contains("nullability-oblivious", stderr, StringComparison.Ordinal)
        Assert.Contains("non-null type 'string'", stderr, StringComparison.Ordinal)
    }

    shared {
        private func CompileAndRun(libraryPath string, source string)(ExitCode int32, Stdout string, Stderr string) {
            let directory = Path.Combine(AppContext.BaseDirectory, "issue5955-emit-tests", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            try {
                let stagedLibrary = Path.Combine(directory, Path.GetFileName(libraryPath))
                File.Copy(libraryPath, stagedLibrary, overwrite: true)
                let sourcePath = Path.Combine(directory, "Probe.gs")
                let outputPath = Path.Combine(directory, "Probe.dll")
                File.WriteAllText(sourcePath, source)
                let args = List[string]{
                    "/out:" + outputPath,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/nullability:platform-types",
                    "/warnaserror+",
                    "/nowarn:GS9100",
                    "/reference:" + stagedLibrary
                }
                for reference in TrustedPlatformAssemblies() {
                    args.Add("/reference:" + reference)
                }
                args.Add(sourcePath)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let previousOut = Console.Out
                let previousErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(previousOut)
                    Console.SetError(previousErr)
                }
                Assert.True(compileExit == 0, "gsc failed:\n$compileOut\n$compileErr")
                IlVerifier.Verify(outputPath, []string{stagedLibrary})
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
                    throw InvalidOperationException("Failed to start emitted program.")
                let stdoutTask = process.StandardOutput.ReadToEndAsync()
                let stderrTask = process.StandardError.ReadToEndAsync()
                var exited bool
                var stdout = string.Empty
                var stderr = string.Empty
                try {
                    exited = process.WaitForExit(30_000)
                } finally {
                    if !process.HasExited {
                        try {
                            process.Kill(entireProcessTree: true)
                        } catch (InvalidOperationException) {
                            /* The timed-out child may exit before cleanup can terminate it. */
                        }
                    }
                    process.WaitForExit()
                    try {
                        stdout = stdoutTask.GetAwaiter().GetResult()
                    } finally {
                        stderr = stderrTask.GetAwaiter().GetResult()
                    }
                }
                Assert.True(exited, "Emitted program timed out.")
                return (process.ExitCode, stdout.ReplaceLineEndings(Environment.NewLine), stderr)
            } finally {
                try {
                    Directory.Delete(directory, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func TrustedPlatformAssemblies() sequence[string] {
            let assemblies string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(assemblies) {
                yield break
            }
            for path in assemblies.Split(Path.PathSeparator) {
                if !string.IsNullOrWhiteSpace(path) && File.Exists(path) {
                    yield path
                }
            }
        }
    }
}
