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
/// and compile `A` to `a1` instead of reporting GS0160.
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

    /// Composite G# types as generic arguments of reference-pack generics,
    /// through inference, LINQ and channels, must compile and run.
    @Fact
    func CompositeArguments_CompileAndRun_WithReferencePack() {
        ForEachMode(`import System
import System.Collections.Generic
import System.Linq
import System.Threading.Channels
func F[T](a List[T]) int32 -> a.Count
func G[K, V](d Dictionary[K, List[V]]) int32 -> d.Count
func H[T](xs IEnumerable[T]) int32 -> xs.Count()
let lm = List[map[string, int32]]()
lm.Add(map[string, int32]{"a": 1})
let lc = List[chan[int32]]()
lc.Add(chan[int32](1))
let ls = List[[]int32]()
ls.Add([]int32{1, 2})
let d = Dictionary[string, List[map[string, int32]]]()
d["x"] = lm
let ch = Channel.CreateUnbounded[map[string, int32]]()
Console.WriteLine(string.Join(" ", F(lm), F(lc), F(ls), G(d), H(lc), ls.SelectMany((s []int32) -> s).Count(), ch.Writer.TryWrite(lm[0])))
`, (
            mode MetadataModelMode,
            appPath string,
            log string
        ) -> {
            Assert.DoesNotContain(
                "GS9998",
                log,
                StringComparison.Ordinal
            )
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
                "1 1 1 1 1 2 True",
                output.Trim()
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
                "GS0160",
                log,
                StringComparison.Ordinal
            )
        })
    }

    /// G# composite types carry host CLR types from outside CoreLib's reference
    /// facade (`map` is `Dictionary<,>` from System.Collections, `chan` is
    /// `Channel<T>` from System.Threading.Channels). Closing a reference-pack
    /// `List[T]` over them must project through the reference set, not throw.
    @Theory
    @InlineData("map")
    @InlineData("chan")
    @InlineData("slice")
    @InlineData("nested")
    func CompositeArgument_ProjectsThroughReferenceSet(shape string) {
        using let resolver = ReferenceResolver.WithReferences(ReferenceClosure.RefPackAssemblies())
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var listOpen))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.Dictionary`2", out var dictionaryOpen))
        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let openList = ImportedTypeSymbol.GetConstructed(listOpen, listOpen, ImmutableArray.Create[TypeSymbol](tp))
        let mapType = MapTypeSymbol.Get(TypeSymbol.String, TypeSymbol.Int32)
        var substitution = Dictionary[TypeParameterSymbol, TypeSymbol]{
            [tp] = switch shape {
                case "map": mapType
                case "chan": ChannelTypeSymbol.Get(TypeSymbol.Int32)
                case "slice": SliceTypeSymbol.Get(TypeSymbol.Int32)
                default: mapType
            }
        }
        var target TypeSymbol = openList
        if shape == "nested" {
            let tk = TypeParameterSymbol("K", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
            let tv = TypeParameterSymbol("V", 1, TypeParameterConstraint.Any, TypeParameterVariance.None)
            let listOfMap = GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteType(openList, substitution)
            target = ImportedTypeSymbol.GetConstructed(
                dictionaryOpen,
                dictionaryOpen,
                ImmutableArray.Create[TypeSymbol](tk, tv)
            )
            substitution = Dictionary[TypeParameterSymbol, TypeSymbol]{[tk] = TypeSymbol.String, [tv] = listOfMap}
        }
        let result = GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteType(target, substitution)
        let clr = GSharp.Core.CodeAnalysis.Binding.MemberLookupHandleQueries.GetReflectionTypeOrNull(result)
        let closed = clr ?? throw InvalidOperationException("SubstituteType produced no CLR type")
        var element = closed
        if shape == "nested" {
            AssertClosedInReferenceContext(closed, "System.Collections.Generic.Dictionary`2")
            Assert.Equal(typeof(string).FullName, closed.GetGenericArguments()[0].FullName)
            element = closed.GetGenericArguments()[1]
        }
        AssertClosedInReferenceContext(element, "System.Collections.Generic.List`1")
        let argument = element.GetGenericArguments()[0]
        if shape == "chan" {
            AssertClosedInReferenceContext(argument, "System.Threading.Channels.Channel`1")
        } else if shape == "slice" {
            Assert.True(argument.IsSZArray, argument.ToString())
            Assert.True(ClrTypeUtilities.IsMetadataLoadContextMember(argument), argument.ToString())
            Assert.Equal(typeof(int32).FullName, argument.GetElementType()?.FullName)
        } else {
            AssertClosedInReferenceContext(argument, "System.Collections.Generic.Dictionary`2")
        }
    }

    private func AssertClosedInReferenceContext(type Type, definitionName string) {
        Assert.StartsWith(definitionName, type.FullName ?? type.ToString(), StringComparison.Ordinal)
        Assert.True(type.IsConstructedGenericType, type.ToString())
        Assert.True(ClrTypeUtilities.IsMetadataLoadContextMember(type), type.ToString())
        for argument in type.GetGenericArguments() {
            Assert.False(argument.IsGenericParameter, type.ToString())
            Assert.True(ClrTypeUtilities.IsMetadataLoadContextMember(argument), type.ToString())
        }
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
        Assert.True(ReferenceResolver.TryGetUnprojectableClrType(ex, out var info))
        Assert.Equal("System.Text.RegularExpressions.Regex", info.TypeName)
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
