// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import System.Text
import Xunit

/// ADR-0232 Slice 1 (#6340): unit tests for Compilation.RuntimeAsync, RuntimeAsyncCapabilities
/// (reflection and handle-backed metadata), GS0645, GS0646, and default-off byte-identical PE/PDB emit.
class RuntimeAsyncCapabilitiesTests {
    @Fact
    func Compilation_RuntimeAsync_DefaultsFalse_AndPreservedAcrossForkAndReplaceSyntaxTree() {
        let tree1 = SyntaxTree.Parse("package Demo\nfunc Main() { }")
        let tree2 = SyntaxTree.Parse("package Demo\nfunc Main() { let x = 1 }")
        using let compilation = Compilation(tree1)
        Assert.False(compilation.RuntimeAsync)

        compilation.RuntimeAsync = true
        Assert.True(compilation.RuntimeAsync)

        using let forked = compilation.Fork(tree1, tree2)
        Assert.True(forked.RuntimeAsync)

        using let replaced = compilation.ReplaceSyntaxTree(tree1, tree2)
        Assert.True(replaced.RuntimeAsync)
    }

    @Fact
    func RuntimeAsyncCapabilities_ProbeSucceedsOnNet11AndFailsOnIncapableCorlib() {
        let net11Refs = LocateNet11ReferencePaths()
        using let net11Resolver = ReferenceResolver.WithReferences(net11Refs)
        let probed = RuntimeAsyncCapabilities.TryProbe(net11Resolver)
        Assert.NotNull(probed)
        let caps = probed!!
        Assert.Equal("System.Runtime.CompilerServices.AsyncHelpers", caps.AsyncHelpersType.FullName)
        Assert.NotNull(caps.AwaitTask)
        Assert.NotNull(caps.AwaitGenericTask)
        Assert.NotNull(caps.AwaitValueTask)
        Assert.NotNull(caps.AwaitGenericValueTask)
        Assert.NotNull(caps.AwaitConfiguredTaskAwaitable)
        Assert.NotNull(caps.AwaitGenericConfiguredTaskAwaitable)
        Assert.NotNull(caps.AwaitConfiguredValueTaskAwaitable)
        Assert.NotNull(caps.AwaitGenericConfiguredValueTaskAwaitable)
        Assert.NotNull(caps.AwaitAwaiter)
        Assert.NotNull(caps.UnsafeAwaitAwaiter)
        Assert.NotNull(caps.HandleAsyncEntryPointTask)
        Assert.NotNull(caps.HandleAsyncEntryPointTaskInt32)

        // Probe against an incapable corlib (no AsyncHelpers, no MethodImplOptions.Async).
        // Even on a .NET 11 host, host-fallback assemblies must not satisfy the probe.
        using let minimalCorlib = CreateIncapableCorlibFixture()
        using let incapableResolver = ReferenceResolver.WithReferences([]string{minimalCorlib.AssemblyPath})
        Assert.Null(RuntimeAsyncCapabilities.TryProbe(incapableResolver))

        // When a real net10.0 reference pack is installed, verify it is also rejected.
        let net10Refs = TryLocateNet10ReferencePaths()
        if net10Refs != nil {
            using let net10Resolver = ReferenceResolver.WithReferences(net10Refs)
            Assert.Null(RuntimeAsyncCapabilities.TryProbe(net10Resolver))
        }
    }

    @Fact
    func RuntimeAsyncCapabilities_RejectsNamesakeAsyncHelpersFromOrdinaryAssembly() {
        using let fakeNamesake = CreateFakeRuntimeAsyncNamesakeFixture()
        let baseRefs = TryLocateNet10ReferencePaths()
        let combined = List[string]{fakeNamesake.AssemblyPath}
        if baseRefs != nil {
            combined.AddRange(baseRefs)
        } else {
            using let minimalCorlib = CreateIncapableCorlibFixture()
            combined.Add(minimalCorlib.AssemblyPath)
            using let minimalResolver = ReferenceResolver.WithReferences(combined.ToArray())
            Assert.Null(RuntimeAsyncCapabilities.TryProbe(minimalResolver))
            return
        }
        using let resolver = ReferenceResolver.WithReferences(combined.ToArray())
        Assert.Null(RuntimeAsyncCapabilities.TryProbe(resolver))

        let tree = SyntaxTree.Parse(`package Demo
import System.Threading.Tasks
async func Work() {
    await Task.CompletedTask
}
func Main() { }`)
        using let compilation = Compilation(resolver, tree){RuntimeAsync = true}
        using let pe = MemoryStream()
        let result = compilation.Emit(pe)
        Assert.False(result.Success)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0645" && d.IsError)
    }

    @Fact
    func Compilation_Emit_WithRuntimeAsyncTrue_AgainstIncapableCorlib_ReportsGS0645() {
        let incapableRefs = TryLocateNet10ReferencePaths()
        if incapableRefs != nil {
            let tree = SyntaxTree.Parse(`package Demo
import System.Threading.Tasks
async func Run() {
    await Task.CompletedTask
}
func Main() { }`)
            using let resolver = ReferenceResolver.WithReferences(incapableRefs)
            using let compilation = Compilation(resolver, tree){RuntimeAsync = true}
            using let pe = MemoryStream()
            let result = compilation.Emit(pe)
            Assert.False(result.Success)
            Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0645" && d.IsError)
            return
        }
        using let minimalCorlib = CreateIncapableCorlibFixture()
        let minimalTree = SyntaxTree.Parse("package Demo\nfunc Main() { }")
        using let minimalResolver = ReferenceResolver.WithReferences([]string{minimalCorlib.AssemblyPath})
        using let minimalCompilation = Compilation(minimalResolver, minimalTree){
            ImplicitSystemImport = false,
            RuntimeAsync = true
        }
        using let pe2 = MemoryStream()
        let result2 = minimalCompilation.Emit(pe2)
        Assert.False(result2.Success)
        Assert.Contains(result2.Diagnostics, (d Diagnostic) -> d.Id == "GS0645" && d.IsError)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ManualMethodImplAsync_ReportsGS0646(runtimeAsync bool) {
        let source = `package Demo
import System.Runtime.CompilerServices

@MethodImpl(int16(0x2000))
func BadRawBit() { }

@MethodImpl(MethodImplOptions.NoInlining | MethodImplOptions(0x2000))
func BadCombinedBit() { }

@MethodImpl(MethodImplOptions.NoInlining)
func AllowedNoInlining() { }

func Main() { }`
        let tree = SyntaxTree.Parse(source)
        using let compilation = Compilation(tree){RuntimeAsync = runtimeAsync}
        let diagnostics = compilation.GetDiagnostics()
        let gs0646 = diagnostics.Where((d Diagnostic) -> d.Id == "GS0646" && d.IsError).ToList()
        Assert.Equal(2, gs0646.Count)
    }

    @Fact
    func ManualMethodImplOptionsAsyncNamedMember_OnNet11_ReportsGS0646() {
        let source = `package Demo
import System.Runtime.CompilerServices

@MethodImpl(MethodImplOptions.Async)
func BadNamedMember() { }

func Main() { }`
        let tree = SyntaxTree.Parse(source)
        using let resolver = ReferenceResolver.WithReferences(LocateNet11ReferencePaths())
        using let compilation = Compilation(resolver, tree){RuntimeAsync = false}
        let diagnostics = compilation.GetDiagnostics()
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0646" && d.IsError)
    }

    @Fact
    func PortablePdb_CompilationOptions_EmitsRuntimeAsyncOnlyWhenEnabled_AndDefaultIsDeterministic() {
        let source = `package Demo
import System.Threading.Tasks

async func Compute(x int32) int32 {
    let v = await Task.FromResult(x + 1)
    return v
}

func Main() { }`
        let tree = SyntaxTree.Parse(source)
        using let resolver = ReferenceResolver.WithReferences(LocateNet11ReferencePaths())

        let (peOff1, pdbOff1) = EmitBytes(resolver, tree, runtimeAsync: false)
        let (peOff2, pdbOff2) = EmitBytes(resolver, tree, runtimeAsync: false)
        Assert.Equal(peOff1, peOff2)
        Assert.Equal(pdbOff1, pdbOff2)

        let optionsOff = ReadCompilationOptions(pdbOff1)
        Assert.False(optionsOff.ContainsKey("runtime-async"))

        let (_, pdbOn) = EmitBytes(resolver, tree, runtimeAsync: true)
        let optionsOn = ReadCompilationOptions(pdbOn)
        Assert.True(optionsOn.TryGetValue("runtime-async", out var flag))
        Assert.Equal("on", flag)
    }

    shared {
        private func EmitBytes(resolver ReferenceResolver, tree SyntaxTree, runtimeAsync bool)(Pe[]uint8, Pdb[]uint8) {
            using let compilation = Compilation(resolver, tree){
                RuntimeAsync = runtimeAsync,
                DebugInformation = {Format = DebugInformationFormat.Portable, Deterministic = true}
            }
            using let pe = MemoryStream()
            using let pdb = MemoryStream()
            let result = compilation.Emit(pe, pdb, refStream: nil, assemblyName: "RuntimeAsyncPdbProbe")
            Assert.True(
                result.Success,
                "Emit failed: " + string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.ToString()))
            )
            return (pe.ToArray(), pdb.ToArray())
        }

        private func ReadCompilationOptions(pdbBytes[]uint8) Dictionary[string, string] {
            let result = Dictionary[string, string](StringComparer.Ordinal)
            let compilationOptionsGuid = Guid("B5FEEC05-8CD0-4A83-96DA-466284BB4BD8")
            using let provider = MetadataReaderProvider.FromPortablePdbImage(
                ImmutableCollectionsMarshal.AsImmutableArray(pdbBytes)
            )
            let reader = provider.GetMetadataReader()
            for handle in reader.CustomDebugInformation {
                let cdi = reader.GetCustomDebugInformation(handle)
                if reader.GetGuid(cdi.Kind) != compilationOptionsGuid {
                    continue
                }
                let bytes = reader.GetBlobBytes(cdi.Value)
                let text = Encoding.UTF8.GetString(bytes)
                let parts = text.Split('\0')
                for var i = 0; i + 1 < parts.Length; i += 2 {
                    if parts[i].Length > 0 {
                        result[parts[i]] = parts[i + 1]
                    }
                }
            }
            return result
        }

        private func CreateIncapableCorlibFixture() CSharpFixture {
            return CSharpFixture(`namespace System.Runtime.CompilerServices
{
    [System.Flags]
    public enum MethodImplOptions
    {
        NoInlining = 0x0008,
        Synchronized = 0x0020
    }
}`, assemblyName: "IncapableCorlibFixture")
        }

        private func CreateFakeRuntimeAsyncNamesakeFixture() CSharpFixture {
            return CSharpFixture(`using System.Threading.Tasks;

namespace System.Runtime.CompilerServices
{
    [System.Flags]
    public enum MethodImplOptions
    {
        Async = 0x2000
    }

    public static class AsyncHelpers
    {
        public static void Await(Task task) { }
        public static T Await<T>(Task<T> task) => default!;
        public static void Await(ValueTask task) { }
        public static T Await<T>(ValueTask<T> task) => default!;
        public static void Await(ConfiguredTaskAwaitable awaitable) { }
        public static T Await<T>(ConfiguredTaskAwaitable<T> awaitable) => default!;
        public static void Await(ConfiguredValueTaskAwaitable awaitable) { }
        public static T Await<T>(ConfiguredValueTaskAwaitable<T> awaitable) => default!;
        public static void AwaitAwaiter<TAwaiter>(TAwaiter awaiter) where TAwaiter : INotifyCompletion { }
        public static void UnsafeAwaitAwaiter<TAwaiter>(TAwaiter awaiter) where TAwaiter : ICriticalNotifyCompletion { }
        public static void HandleAsyncEntryPoint(Task task) { }
        public static int HandleAsyncEntryPoint(Task<int> task) => 0;
    }
}`, assemblyName: "FakeRuntimeAsyncNamesake")
        }

        private func LocateNet11ReferencePaths()[]string {
            let candidates = List[string]()
            let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
            if !string.IsNullOrEmpty(dotnetRoot) {
                candidates.Add(dotnetRoot)
            }
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) {
                let processDir = Path.GetDirectoryName(processPath)
                if !string.IsNullOrEmpty(processDir) {
                    candidates.Add(processDir)
                }
            }
            candidates.Add("/usr/local/share/dotnet")
            candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
            candidates.Add("/usr/share/dotnet")
            for root in candidates {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                for dir in Directory.GetDirectories(packRoot, "11.*").OrderByDescending(
                    (d string) -> d,
                    StringComparer.Ordinal
                ) {
                    let refDir = Path.Combine(dir, "ref", "net11.0")
                    if Directory.Exists(refDir) {
                        return Directory.GetFiles(refDir, "*.dll")
                    }
                }
            }
            // Fallback when running on .NET 11 runtime directly.
            if Environment.Version.Major >= 11 {
                let runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
                return Directory.GetFiles(runtimeDir, "*.dll")
            }
            throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
        }

        private func TryLocateNet10ReferencePaths()([]string)? {
            let candidates = List[string]()
            let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
            if !string.IsNullOrEmpty(dotnetRoot) {
                candidates.Add(dotnetRoot)
            }
            let processPath = Environment.ProcessPath
            if !string.IsNullOrEmpty(processPath) {
                let processDir = Path.GetDirectoryName(processPath)
                if !string.IsNullOrEmpty(processDir) {
                    candidates.Add(processDir)
                }
            }
            candidates.Add("/usr/local/share/dotnet")
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dotnet"))
            candidates.Add("/usr/share/dotnet")
            for root in candidates {
                let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                if !Directory.Exists(packRoot) {
                    continue
                }
                for dir in Directory.GetDirectories(packRoot, "10.*").OrderByDescending(
                    (d string) -> d,
                    StringComparer.Ordinal
                ) {
                    let refDir = Path.Combine(dir, "ref", "net10.0")
                    if Directory.Exists(refDir) {
                        return Directory.GetFiles(refDir, "*.dll")
                    }
                }
            }
            return nil
        }
    }
}
