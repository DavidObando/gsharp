// <copyright file="Issue6801ReferencePackGenericSubstitutionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import Xunit

/// Issue #6801: with the targeting-pack references an SDK build passes, an
/// imported generic definition comes from a MetadataLoadContext but a
/// primitive (cref:TypeSymbol) carries the host `typeof(int)`. Substituting
/// `List[List[T]]` with `T = int32` therefore failed to close the nested
/// `List[int32]`, fell back to `List[List[object]]`, and dropped the
/// candidate as not convertible. Overload resolution then silently picked
/// another overload, which it does not do without references.
///
/// Discrimination (ADR-0154): on parent `origin/main` both modes print
/// `k-object` / `m-object` for (cref:NestedGenericCandidate_BeatsObject_WithReferencePack)
/// and compile `A` to `a1` instead of reporting GS0266.
@Collection("Issue6801Console")
open class Issue6801ReferencePackGenericSubstitutionTests {
    @Fact
    func NestedGenericCandidate_BeatsObject_WithReferencePack() {
        ForEachMode(`import System
import System.Collections.Generic
Console.WriteLine(K(List[List[int32]]()))
Console.WriteLine(M(Dictionary[string, List[int64]]()))
func K[T](a List[List[T]]) string -> "k-listlistT"
func K(a object) string -> "k-object"
func M[T](a Dictionary[string, List[T]]) string -> "m-generic"
func M(a object) string -> "m-object"
`, (
            mode MetadataModelMode,
            appPath string,
            log string
        ) -> {
            Assert.True(
                File.Exists(appPath),
                "$mode must compile. Log:\n$log"
            )
            IlVerifier.Verify(
                appPath
            )
            let (exit, output) = RunDotnet(
                appPath
            )
            Assert.True(
                exit == 0,
                "$mode must run. Exit $exit:\n$output"
            )
            Assert.Equal(
                "k-listlistT\nm-generic",
                output.Replace("\r\n", "\n").Trim()
            )
        })
    }

    /// Roslyn reports CS0121 for this call; the nested candidate must stay applicable.
    @Fact
    func NestedGenericCandidate_StaysApplicable_WithReferencePack() {
        ForEachMode(`import System
import System.Collections.Generic
Console.WriteLine(A(List[List[int32]](), List[int32]()))
func A[T, U](a List[T]?, b List[U]) string -> "a1"
func A[T, U](a List[List[T]]?, b U) string -> "a2"
`, (
            mode MetadataModelMode,
            appPath string,
            log string
        ) -> {
            Assert.False(
                File.Exists(appPath),
                "$mode must not compile. Log:\n$log"
            )
            Assert.Contains(
                "App.gs(3,",
                log,
                StringComparison.Ordinal
            )
            Assert.Contains(
                "GS0266",
                log,
                StringComparison.Ordinal
            )
        })
    }

    /// A host type outside CoreLib is not remapped into the reference context,
    /// so closing an MLC `List[T]` over it is rejected. Substitution must fail
    /// closed instead of returning a `List<object>` stand-in.
    @Fact
    func UnremappableHostArgument_FailsClosed_InsteadOfErasingToObject() {
        using let context = MetadataLoadContext(PathAssemblyResolver(ReferenceClosure.RefPackAssemblies()))
        let listOpen = context
            .LoadFromAssemblyName("System.Collections")
            .GetType("System.Collections.Generic.List`1", throwOnError: true)
        ?? throw InvalidOperationException("List`1 not found")
        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let openList = ImportedTypeSymbol.GetConstructed(listOpen, listOpen, ImmutableArray.Create[TypeSymbol](tp))
        let hostOnly = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(System.Text.RegularExpressions.Regex),
            NullabilityFreeReason.CompilerProduced
        )
        let substitution = Dictionary[TypeParameterSymbol, TypeSymbol]{[tp] = hostOnly}
        let ex = Assert.Throws[InvalidOperationException](
            () -> {
                GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteType(openList, substitution)
            }
        )
        Assert.Contains("MakeGenericType failed", ex.Message, StringComparison.Ordinal)
    }

    /// Serializes tests that temporarily redirect process-wide console output.
    @CollectionDefinition("Issue6801Console", DisableParallelization = true)
    class Issue6801ConsoleCollection { }

    shared {
        private func ForEachMode(source string, check Action[MetadataModelMode, string, string]) {
            for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
                let dir = Directory.CreateTempSubdirectory("gs_6801_").FullName
                try {
                    using let metadata = MetadataModel.Override(mode)
                    let appPath = Path.Combine(dir, "App.dll")
                    let log = Compile(dir, source, appPath)
                    check(mode, appPath, log)
                } finally {
                    Directory.Delete(dir, recursive: true)
                }
            }
        }

        private func Compile(dir string, source string, outPath string) string {
            let srcPath = Path.Combine(dir, "App.gs")
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/targetframework:net10.0", "/target:exe"}
            args.AddRange(ReferenceClosure.RefPackAssemblies().Select((path string) -> "/reference:" + path))
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return compileOut.ToString() + compileErr.ToString()
        }

        private func RunDotnet(assemblyPath string)(Exit int32, Output string) {
            File.WriteAllText(Path.ChangeExtension(assemblyPath, "runtimeconfig.json"), `{
  "runtimeOptions": { "tfm": "net10.0", "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" } }
}`)
            let psi = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add(assemblyPath)
            using let process = Process.Start(psi) ?? throw InvalidOperationException("could not start dotnet")
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            process.WaitForExit()
            return (process.ExitCode, stdout.GetAwaiter().GetResult() + stderr.GetAwaiter().GetResult())
        }
    }
}
