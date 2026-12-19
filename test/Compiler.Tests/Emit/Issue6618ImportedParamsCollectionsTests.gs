// <copyright file="Issue6618ImportedParamsCollectionsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

@Collection("Issue6618Console")
open class Issue6618ImportedParamsCollectionsTests {
    @Fact
    func ImportedCollections_ExecuteAndVerifyInBothMetadataModes() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine(Contracts.Read())
Console.WriteLine(Contracts.Read(7, 9))
Console.WriteLine(Contracts.Write(8, 9))
Console.WriteLine(Contracts.Pick())
Console.WriteLine(Contracts.Pick(1, 2))
Console.WriteLine(Contracts.Generic(1, 2))
Console.WriteLine(Contracts.Nullable(nil, "ok"))
Console.WriteLine(Contracts.Immutable(4, 5))
Console.WriteLine(Contracts.Immutable())
Console.WriteLine(Contracts.Immutable(Contracts.GetImmutable()))
Console.WriteLine(Contracts.Sequence(6, 7))
Console.WriteLine(Contracts.Sequence())
Console.WriteLine(Contracts.Sequence(Contracts.GetSequence()))
Console.WriteLine(Contracts.Mutable(2, 3))
Console.WriteLine(Contracts.ListItems(2, 3))
Console.WriteLine(Contracts.ListItems())
Console.WriteLine(Contracts.ListItems(Contracts.GetList()))
Console.WriteLine(Contracts.ReadOnlyCollection(1, 2))
Console.WriteLine(Contracts.ReadOnlyCollection())
Console.WriteLine(Contracts.ReadOnlyList(1, 2))
Console.WriteLine(Contracts.ReadOnlyList())
Console.WriteLine(Contracts.MutableList(1, 2))
Console.WriteLine(Contracts.MutableList())
Console.WriteLine(Contracts.PickBoth(1, 2))
Console.WriteLine(Contracts.CSharpPickBoth())
Console.WriteLine(Contracts.GenericBuilder(1, 2))
let local = Local()
Console.WriteLine(Contracts.TypeName(local))
Console.WriteLine(Contracts.BuilderTypeName(local))
Console.WriteLine(Contracts.Builder(8, 9))
Console.WriteLine(Contracts.Builder())
Console.WriteLine(Contracts.Builder(Contracts.GetBuilder()))
let values = []int32{3, 4}
let span = ReadOnlySpan[int32](values)
Console.WriteLine(Contracts.Read(span))
class Local { }
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    "0\n207\n208\nread\nread\n2\n2\n209\n0\n209\n213\n0\n213\n306\n205\n0\n205\n2\n0\n2\n0\n3\n1\nread\nread\n2\nLocal\nLocal\n217\n0\n217\n203\n"
                ),
                fixture.Run()
            )
        }
    }

    @Fact
    func ExpandedSpanCannotEscape() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
func leak(x int32) ReadOnlySpan[int32] -> Contracts.Echo(x, x)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0219", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func EmptySpanOverloadsWithDifferentElementsAreAmbiguous() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
func f() string -> String.Join(",")
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func NonNullableElementRejectsNil() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
func f() int32 -> Contracts.Required(nil)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("(2,38,2,41): error GS0155", log, StringComparison.Ordinal)
        }
    }

    private class Fixture : IDisposable {
        private let root string
        prop ContractPath string
        prop OutputPath string

        init() {
            root = Path.Combine(AppContext.BaseDirectory, "issue6618-" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(root)
            ContractPath = Path.Combine(root, "Probe.dll")
            OutputPath = Path.Combine(root, "App.dll")
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
            let compilation = CSharpCompilation.Create(
                "Probe",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ContractSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let result = compilation.Emit(ContractPath)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        }

        func Compile(source string, library bool = false)(int32, string) {
            let sourcePath = Path.Combine(root, "App.gs")
            File.WriteAllText(sourcePath, source)
            let args = List[string]{
                "/out:" + OutputPath,
                if library {
                    "/target:library"
                } else {
                    "/target:exe"
                },
                "/targetframework:net10.0",
                "/reference:" + ContractPath
            }
            args.AddRange(TrustedPlatformAssemblies().Select((path string) -> "/reference:" + path))
            args.Add(sourcePath)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let previousOut = Console.Out
            let previousError = Console.Error
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exit int32
            try {
                exit = Program.Main(args.ToArray())
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            return (exit, stdout.ToString() + stderr.ToString())
        }

        func Run()[]uint8 {
            File.WriteAllText(Path.ChangeExtension(OutputPath, "runtimeconfig.json"), `{
  "runtimeOptions": { "tfm": "net10.0", "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" } }
}`)
            let info = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            info.ArgumentList.Add("exec")
            info.ArgumentList.Add(OutputPath)
            using let process = Process.Start(info)!!
            let output = process.StandardOutput.ReadToEnd()
            let error = process.StandardError.ReadToEnd()
            process.WaitForExit()
            Assert.True(process.ExitCode == 0, error)
            return Encoding.UTF8.GetBytes(output.Replace("\r\n", "\n"))
        }

        func Dispose() {
            Directory.Delete(root, recursive: true)
        }
    }

    @CollectionDefinition("Issue6618Console", DisableParallelization = true)
    class ConsoleCollection { }

    shared {
        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            return if string.IsNullOrEmpty(tpa) {
                Enumerable.Empty[string]()
            } else {
                tpa.Split(Path.PathSeparator).Where(File.Exists)
            }
        }

        private const ContractSource string = `using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Runtime.CompilerServices;
namespace Probe {
 [CollectionBuilder(typeof(BagBuilder), "Create")]
 public class Bag<T> : IEnumerable<T> {
   readonly T[] values;
   public Bag(T[] values) { this.values = values; }
   public IEnumerator<T> GetEnumerator() => ((IEnumerable<T>)values).GetEnumerator();
   IEnumerator IEnumerable.GetEnumerator() => values.GetEnumerator();
   public int Length => values.Length;
   public T this[int index] => values[index];
 }
 public static class BagBuilder { public static Bag<T> Create<T>(ReadOnlySpan<T> items) => new(items.ToArray()); }
 public static class Contracts {
  public static int Read(params ReadOnlySpan<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] : 0);
  public static int Write(params Span<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] : 0);
  public static string Pick(params int[] xs) => "array";
  public static string Pick(params ReadOnlySpan<int> xs) => "read";
  public static int Generic<T>(params ReadOnlySpan<T> xs) => xs.Length;
  public static int Nullable(params ReadOnlySpan<string?> xs) => xs.Length;
  public static ImmutableArray<int> GetImmutable() => ImmutableArray.Create(4, 5);
  public static int Immutable(params ImmutableArray<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] + xs[1] : 0);
  public static IEnumerable<int> GetSequence() => new int[] { 6, 7 };
  public static int Sequence(params IEnumerable<int> xs) { int n = 0, sum = 0; foreach (var x in xs) { n++; sum += x; } return n * 100 + sum; }
  public static List<int> GetList() => new() { 2, 3 };
  public static int ReadOnlyCollection(params IReadOnlyCollection<int> xs) => xs.Count;
  public static int ReadOnlyList(params IReadOnlyList<int> xs) => xs.Count;
  public static int MutableList(params IList<int> xs) { xs.Add(1); return xs.Count; }
  public static int ListItems(params List<int> xs) => xs.Count * 100 + (xs.Count > 0 ? xs[0] + xs[1] : 0);
  public static int Required(params ReadOnlySpan<string> xs) => xs.Length;
  public static int Mutable(params ICollection<int> xs) { xs.Add(1); return xs.Count * 100 + (xs is List<int> ? 6 : 0); }
  public static string PickBoth(params ReadOnlySpan<int> xs) => "read";
  public static string PickBoth(params Span<int> xs) => "write";
  public static string CSharpPickBoth() => PickBoth(1, 2);
  public static int GenericBuilder<T>(params Bag<T> xs) => xs.Length;
  public static string TypeName<T>(params ReadOnlySpan<T> xs) => typeof(T).Name;
  public static string BuilderTypeName<T>(params Bag<T> xs) => typeof(T).Name;
  public static Bag<int> GetBuilder() => new(new int[] { 8, 9 });
  public static int Builder(params Bag<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] + xs[1] : 0);
  public static ReadOnlySpan<int> Echo([System.Diagnostics.CodeAnalysis.UnscopedRef] params ReadOnlySpan<int> xs) => xs;
 }
}`
    }
}
