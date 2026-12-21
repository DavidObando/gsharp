// <copyright file="ReferenceResolverTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Buffers.Binary
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import Xunit

/// Tests for (cref:ReferenceResolver), the seam that `import`
/// statements use to resolve CLR types.
open class ReferenceResolverTests {
    @Fact
    func LoadedRuntimeImage_PathReplacementDoesNotUpgradeEffectTrust() {
        let directory = Path.Combine(AppContext.BaseDirectory, "owned-runtime-provenance", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
            let runtimeVersion = DirectoryInfo(runtime).Name
            let dotnetRoot = DirectoryInfo(runtime).Parent!!.Parent!!.Parent!!.FullName
            let CopyTree = func (source string, destination string) {
                for file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories) {
                    let target = Path.Combine(destination, Path.GetRelativePath(source, file))
                    Directory.CreateDirectory(Path.GetDirectoryName(target)!!)
                    File.Copy(file, target)
                }
            }
            let ownedRuntime = Path.Combine(directory, "shared", "Microsoft.NETCore.App", runtimeVersion)
            CopyTree(runtime, ownedRuntime)
            CopyTree(Path.Combine(dotnetRoot, "host", "fxr"), Path.Combine(directory, "host", "fxr"))
            let executableName = if OperatingSystem.IsWindows() {
                "dotnet.exe"
            } else {
                "dotnet"
            }
            let executable = Path.Combine(directory, executableName)
            File.Copy(Path.Combine(dotnetRoot, executableName), executable)
            let genuine = typeof(Enumerable).Assembly.GetName()
            using let fake = CSharpFixture(
                "[assembly:System.Reflection.AssemblyVersion(\"${genuine.Version}\")] namespace System.Custom { public static class Store { public static string? Value; } } namespace System.Linq { public static class Enumerable { public static System.Collections.Generic.IEnumerable<T> Empty<T>() { System.Custom.Store.Value = null; return System.Array.Empty<T>(); } } }",
                assemblyName: genuine.Name,
                publicKey: genuine.GetPublicKey().ToImmutableArray()
            )
            let path = Path.Combine(ownedRuntime, "OwnedUnverifiedImage.dll")
            File.Copy(fake.AssemblyPath, path)
            for file in Directory.EnumerateFiles(AppContext.BaseDirectory, "*.dll") {
                File.Copy(file, Path.Combine(directory, Path.GetFileName(file)), overwrite: true)
            }
            let program = `
using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using System.Collections.Immutable;
using GSharp.Core.CodeAnalysis.Symbols;
public static class Probe {
    public static void Main(string[] args) {
        var path = args[0];
        var owner = new Owner();
        try {
        var loaded = owner.LoadFromAssemblyPath(path);
        var store = loaded.GetType("System.Custom.Store", true)!;
        store.GetField("Value")!.SetValue(null, "safe");
        loaded.GetType("System.Linq.Enumerable", true)!.GetMethod("Empty")!.MakeGenericMethod(typeof(int)).Invoke(null, null);
        var replacement = path + ".replacement";
        File.Copy(typeof(Enumerable).Assembly.Location, replacement);
        File.Move(path, path + ".loaded");
        File.Move(replacement, path);
        Console.WriteLine("identity:" + (loaded.FullName == AssemblyName.GetAssemblyName(path).FullName));
        Console.WriteLine("effect:" + (store.GetField("Value")!.GetValue(null) == null ? "cleared" : "retained"));
        Console.WriteLine("unverified:" + ReferenceResolver.IsTrustedEffectAssembly(loaded));
        Console.WriteLine("canonical:" + ReferenceResolver.IsTrustedEffectAssembly(typeof(Enumerable).Assembly));
        var ownedPath = path + ".owned.dll";
        File.Copy(typeof(Enumerable).Assembly.Location, ownedPath);
        using(var captured = ReferenceResolver.WithRuntimeReferences(new[] {ownedPath})) {
            if(!captured.TryResolveType("System.Linq.Enumerable", out var selected)) throw new Exception("owned framework type missing");
            Console.WriteLine("captured:" + ReferenceResolver.IsTrustedEffectAssembly(selected!.Assembly));
        }
        using var resolver = ReferenceResolver.WithRuntimeReferences(Array.Empty<string>(), ImmutableArray.Create(typeof(object).Assembly, loaded));
        var source = "import System.Linq\nimport System.Custom\nfunc Guard(ref text string?) int32 {\n    if text == nil { return 0 }\n    let _ = Enumerable.Empty[int32]()\n    return text.Length\n}";
        var compilation = new GSharp.Core.CodeAnalysis.Compilation.Compilation(resolver, GSharp.Core.CodeAnalysis.Syntax.SyntaxTree.Parse(source));
        foreach(var diagnostic in compilation.GetDiagnostics())
            Console.WriteLine(diagnostic.Id + "@" + (diagnostic.Location.StartLine + 1) + ":" + (diagnostic.Location.StartCharacter + 1));
        using var authentic = ReferenceResolver.WithRuntimeReferences(Array.Empty<string>(), ImmutableArray.Create(typeof(object).Assembly, typeof(Enumerable).Assembly));
        var control = new GSharp.Core.CodeAnalysis.Compilation.Compilation(authentic, GSharp.Core.CodeAnalysis.Syntax.SyntaxTree.Parse(source.Replace("import System.Custom\n", "")));
        Console.WriteLine("authentic-errors:" + control.GetDiagnostics().Count(diagnostic => diagnostic.IsError));
        } finally { owner.Unload(); }
    }
    private sealed class Owner : AssemblyLoadContext { public Owner() : base(true) {} }
}`
            let references = ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Select((reference string) -> cast[MetadataReference](MetadataReference.CreateFromFile(reference)))
                .Append(MetadataReference.CreateFromFile(typeof(ReferenceResolver).Assembly.Location))
            let compilation = CSharpCompilation.Create(
                "GSharp.Core.Tests",
                []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(program)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication)
            )
            let output = Path.Combine(directory, "GSharp.Core.Tests.dll")
            {
                using let image = File.Create(output)
                let emitted = compilation.Emit(image)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }
            File.WriteAllText(
                Path.ChangeExtension(output, ".runtimeconfig.json"),
                "{\"runtimeOptions\":{\"tfm\":\"net10.0\",\"framework\":{\"name\":\"Microsoft.NETCore.App\",\"version\":\"$runtimeVersion\"}}}"
            )
            let start = ProcessStartInfo(executable){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            start.ArgumentList.Add(output)
            start.ArgumentList.Add(path)
            using let process = Process.Start(start) ?? throw InvalidOperationException("owned runtime did not start")
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(60000) {
                process.Kill(entireProcessTree: true)
                Assert.Fail("owned runtime provenance probe timed out")
            }
            let text = stdout.GetAwaiter().GetResult() + stderr.GetAwaiter().GetResult()
            Assert.True(process.ExitCode == 0, text)
            Assert.Contains("identity:True", text)
            Assert.Contains("effect:cleared", text)
            Assert.Contains("unverified:False", text)
            Assert.Contains("canonical:True", text)
            Assert.Contains("captured:True", text)
            Assert.Contains("GS0158@6:17", text)
            Assert.Contains("authentic-errors:0", text)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Theory
    @InlineData("{}")
    @InlineData("{\"targets\":[]}")
    @InlineData("{\"targets\":{\"ok\":{\"library\":{\"runtime\":{\"MustNotTrust.dll\":{}}}},\"bad\":[]}}")
    func RuntimeManifestSchemas_PublishOnlyCompleteValidInputs(malformed string) {
        let directory = Path.Combine(AppContext.BaseDirectory, "runtime-manifests", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let bad = Path.Combine(directory, "bad.json")
            let healthy = Path.Combine(directory, "healthy.json")
            File.WriteAllText(bad, malformed)
            File.WriteAllText(healthy, "{\"targets\":{\"net10.0\":{\"library\":{\"runtime\":{\"Healthy.dll\":{}}}}}}")
            let supported = HashSet[string](StringComparer.Ordinal){"Existing"}
            let cache = Lazy[int32](
                () -> {
                    Assert.False(ReferenceResolver.TryAddRuntimeEffectManifest(bad, supported))
                    Assert.Equal("Existing", Assert.Single(supported))
                    Assert.True(ReferenceResolver.TryAddRuntimeEffectManifest(healthy, supported))
                    return supported.Count
                }
            )
            Assert.Equal(2, cache.Value)
            Assert.Equal(2, cache.Value)
            Assert.Equal(
                []string{"Existing", "Healthy"},
                supported.OrderBy((name string) -> name, StringComparer.Ordinal)
            )
            Assert.True(ReferenceResolver.IsTrustedEffectAssembly(typeof(Console).Assembly))
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func PackRootEnumerationFault_PreservesDiscoveredRuntimeImagesAndCache(access bool) {
        let supported = HashSet[string](StringComparer.Ordinal){typeof(Console).Assembly.GetName().Name!!}
        let directories = List[string]{Path.GetDirectoryName(typeof(Console).Assembly.Location)!!}
        let enumerate = func (path string) sequence[string] {
            yield path
            if access {
                throw UnauthorizedAccessException("root listing denied")
            }
            throw IOException("root listing interrupted")
        }
        let cache = Lazy[int32](
            () -> {
                ReferenceResolver.DiscoverTrustedEffectReferencePacks(
                    "missing-pack-root",
                    supported,
                    directories,
                    (path string) -> enumerate(path)
                )
                return directories.Count
            }
        )
        Assert.Equal(1, cache.Value)
        Assert.Equal(1, cache.Value)
        Assert.Single(supported)
        Assert.Equal(Path.GetDirectoryName(typeof(Console).Assembly.Location), Assert.Single(directories))
        Assert.True(ReferenceResolver.IsTrustedEffectAssembly(typeof(Console).Assembly))
    }

    @Fact
    func RuntimeEffectTrust_ReusesTheVerifiedAssemblyImage() {
        Assert.True(ReferenceResolver.IsTrustedEffectAssembly(typeof(Console).Assembly))
        using let measurements = CompilationMeasurements.Start("effect-image-cache")
        for var i = 0; i < 100; i++ {
            Assert.True(ReferenceResolver.IsTrustedEffectAssembly(typeof(Console).Assembly))
        }
        Assert.Equal(0L, measurements.GetCounter("reference.effect-image-hashes"))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func BrokenReferencePack_DoesNotPoisonHealthyManifestOrTheLocalCache(unreadable bool) {
        let directory = Path.Combine(AppContext.BaseDirectory, "effect-packs", Guid.NewGuid().ToString("N"))
        let bad = Path.Combine(directory, "bad")
        let healthy = Path.Combine(directory, "healthy")
        Directory.CreateDirectory(Path.Combine(bad, "data"))
        Directory.CreateDirectory(Path.Combine(bad, "ref", "net10.0"))
        Directory.CreateDirectory(Path.Combine(healthy, "data"))
        Directory.CreateDirectory(Path.Combine(healthy, "ref", "net10.0"))
        let manifest = Path.Combine(bad, "data", "FrameworkList.xml")
        try {
            if unreadable {
                Directory.CreateDirectory(manifest)
            } else {
                File.WriteAllText(manifest, "<FileList><File AssemblyName=\"MustNotTrust\"/><broken")
            }
            File.WriteAllText(
                Path.Combine(healthy, "data", "FrameworkList.xml"),
                "<FileList><File AssemblyName=\"Healthy\"/></FileList>"
            )
            let supported = HashSet[string](StringComparer.Ordinal)
            let directories = List[string]()
            let cache = Lazy[int32](
                () -> {
                    ReferenceResolver.AddTrustedEffectReferencePack(bad, supported, directories)
                    ReferenceResolver.AddTrustedEffectReferencePack(healthy, supported, directories)
                    return supported.Count
                }
            )
            Assert.Equal(1, cache.Value)
            Assert.Equal(1, cache.Value)
            Assert.Equal("Healthy", Assert.Single(supported))
            Assert.Equal(Path.Combine(healthy, "ref", "net10.0"), Assert.Single(directories))
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func EffectTrust_RejectsSameIdentityReplacement() {
        let host = typeof(Console).Assembly.GetName()
        using let replacement = CSharpFixture(
            "[assembly: System.Reflection.AssemblyVersion(\"" +
                (host.Version ?? throw InvalidOperationException("host assembly must have a version")).ToString() +
                "\")]\n" +
                "namespace System.Custom { public static class Store { public static void Clear() {} } }",
            assemblyName: host.Name,
            publicKey: host.GetPublicKey().ToImmutableArray()
        )
        Assert.Equal(host.FullName, AssemblyName.GetAssemblyName(replacement.AssemblyPath).FullName)
        using let references = ReferenceResolver.WithReferences([]string{replacement.AssemblyPath})
        Assert.True(references.TryResolveType("System.Custom.Store", out var type))
        Assert.False(ReferenceResolver.IsTrustedEffectAssembly(type.Assembly))
        Assert.True(ReferenceResolver.IsTrustedEffectAssembly(typeof(Console).Assembly))
    }

    @Fact
    func EffectTrust_RejectsUnsignedHostDependency() {
        Assert.Contains(
            typeof(ReferenceResolverTests).Assembly.Location,
            ReferenceResolver.HostTrustedPlatformAssemblyPaths()
        )
        Assert.False(ReferenceResolver.IsTrustedEffectAssembly(typeof(ReferenceResolverTests).Assembly))
    }

    @Fact
    func ExplicitRuntimeReferences_DoNotLeakThroughRegisteredHostPaths() {
        let host = typeof(ReferenceResolverTests).Assembly
        let snapshot = ReferenceResolver.CaptureHostAssemblies()
        using let before = ReferenceResolver.WithRuntimeReferences(Array.Empty[string](), snapshot)
        Assert.False(before.IsExplicitReference(host))
        using let supplied = ReferenceResolver.WithRuntimeReferences([]string{host.Location}, snapshot)
        Assert.True(supplied.IsExplicitReference(host))
        using let after = ReferenceResolver.WithRuntimeReferences(Array.Empty[string](), snapshot)
        Assert.False(after.IsExplicitReference(host))
        Assert.Equal(
            before.Assemblies.Select((a Assembly) -> a.GetName().FullName),
            after.Assemblies.Select((a Assembly) -> a.GetName().FullName)
        )
    }

    @Fact
    func HostFallbackVisibilityDoesNotRequireAnEffectManifest() {
        using let host = CSharpFixture(
            "namespace System.Windows.Forms { public class Host5326 { public static string? Value; " +
                "public static void Clear() { Value = null; } } }",
            assemblyName: "System.Windows.Forms"
        )
        using let unrelated = CSharpFixture("public class Unrelated5326 { }", assemblyName: "Unrelated5326")
        let snapshot = ReferenceResolver.HostTrustedPlatformAssemblyPaths().Append(host.AssemblyPath).ToArray()
        using let resolver = ReferenceResolver.WithReferences([]string{unrelated.AssemblyPath}, snapshot)
        Assert.True(resolver.TryResolveType("System.Windows.Forms.Host5326", out var type))
        let visible = Assert.IsAssignableFrom[Type](type)
        Assert.False(resolver.IsExplicitReference(visible.Assembly))
        Assert.False(ReferenceResolver.IsTrustedEffectAssembly(visible.Assembly))
        Assert.True(resolver.TryResolveType("System.String", out _))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func DuplicateAssemblyNames_KeepTheWinningImageVersionAndOriginalPath(reverse bool) {
        using let first = CSharpFixture(
            "[assembly: System.Reflection.AssemblyVersion(\"1.0.0.0\")]\npublic class First5421 {}",
            assemblyName: "System.Console"
        )
        using let second = CSharpFixture(
            "[assembly: System.Reflection.AssemblyVersion(\"2.0.0.0\")]\npublic class Second5421 {}",
            assemblyName: "System.Console"
        )
        let winner = if reverse {
            second.AssemblyPath
        } else {
            first.AssemblyPath
        }
        let loser = if reverse {
            first.AssemblyPath
        } else {
            second.AssemblyPath
        }
        using let resolver = ReferenceResolver.WithReferences([]string{winner, loser})
        Assert.True(
            resolver.TryResolveType(
                if reverse {
                    "Second5421"
                } else {
                    "First5421"
                },
                out var type
            )
        )
        Assert.False(
            resolver.TryResolveType(
                if reverse {
                    "First5421"
                } else {
                    "Second5421"
                },
                out _
            )
        )
        Assert.Equal(
            Version(
                if reverse {
                    2
                } else {
                    1
                },
                0,
                0,
                0
            ),
            type.Assembly.GetName().Version
        )
        Assert.True(ReferenceResolver.TryGetAssemblyPath(type.Assembly, out var path))
        Assert.Equal(winner, path)
        Assert.False(resolver.IsHostFallback(type))
    }

    @Fact
    func WithReferences_RenamedNetStandardCorePreservesTargetSurface() {
        let referenceDirectory string? = typeof(ReferenceResolverTests)
            .Assembly
            .GetCustomAttributes[AssemblyMetadataAttribute]()
            .Single((attribute AssemblyMetadataAttribute) -> attribute.Key == "NetStandard20ReferenceDirectory")
            .Value
        Assert.True(Directory.Exists(referenceDirectory))
        let directory = Path.Combine(AppContext.BaseDirectory, "reference-resolver-5421", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let reference = Path.Combine(directory, "framework.contract.dll")
            File.Copy(Path.Combine(referenceDirectory!!, "netstandard.dll"), reference)
            let original = File.ReadAllBytes(reference)
            let paths = Directory
                .EnumerateFiles(referenceDirectory!!, "*.dll")
                .Select(
                    (path string) -> if Path.GetFileName(path) == "netstandard.dll" {
                        reference
                    } else {
                        path
                    }
                )
                .ToArray()
            Assert.NotEmpty(paths)
            using let resolver = ReferenceResolver.WithReferences(paths)
            Assert.True(resolver.TryResolveType("System.Object", out var objectType))
            Assert.Equal("netstandard", objectType.Assembly.GetName().Name)
            Assert.False(resolver.IsHostFallback(objectType))
            Assert.True(resolver.TargetsDownlevelFramework())
            Assert.False(resolver.TryResolveType("System.MemoryExtensions", out _))
            Assert.Equal(original, File.ReadAllBytes(reference))
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Theory
    @InlineData("System.Console")
    @InlineData("System.String")
    func Default_Resolves_Bcl_Type(fullName string) {
        let resolver = ReferenceResolver.Default()
        Assert.True(resolver.TryResolveType(fullName, out var type))
        Assert.Equal(fullName, type.FullName)
    }

    @Fact
    func Default_Returns_False_For_Unknown_Type() {
        let resolver = ReferenceResolver.Default()
        Assert.False(resolver.TryResolveType("System.ThisTypeDoesNotExist", out var type))
        Assert.Null(type)
    }

    @Fact
    func Default_Reuses_TypeNameIndex_WhileHostAssembliesAreUnchanged() {
        let first = ReferenceResolver.Default()
        let second = ReferenceResolver.Default()
        let indexField FieldInfo? = typeof(ReferenceResolver).GetField(
            "typeNameIndex",
            BindingFlags.Instance | BindingFlags.NonPublic
        )
        Assert.NotNull(indexField)
        Assert.Equal(
            first.Assemblies.Select((assembly Assembly) -> assembly.GetName().FullName),
            second.Assemblies.Select((assembly Assembly) -> assembly.GetName().FullName)
        )
        Assert.Same(indexField!!.GetValue(first), indexField!!.GetValue(second))
    }

    @Fact
    func Default_Dispose_PreservesProcessWideClrCaches_And_ImageResolvers_ShareTypeNameIndex() {
        let interfacesBefore = ClrTypeUtilities.SafeGetInterfaces(typeof(List[int32]))
        let methodsBefore = ClrTypeUtilities.SafeGetMethods(typeof(string), BindingFlags.Public | BindingFlags.Instance)
        let resolver = ReferenceResolver.Default()
        Assert.True(resolver.ContainsNamespace("System"))
        Assert.True(resolver.HasTypeNameAtAnyArity("System.Collections.Generic.List"))
        resolver.Dispose()
        Assert.Same(interfacesBefore, ClrTypeUtilities.SafeGetInterfaces(typeof(List[int32])))
        Assert.Same(
            methodsBefore,
            ClrTypeUtilities.SafeGetMethods(typeof(string), BindingFlags.Public | BindingFlags.Instance)
        )
        let corePath = typeof(ReferenceResolver).Assembly.Location
        using let firstMlc = ReferenceResolver.WithReferences([]string{corePath})
        using let secondMlc = ReferenceResolver.WithReferences([]string{corePath})
        Assert.True(firstMlc.ContainsNamespace("System"))
        Assert.True(secondMlc.ContainsNamespace("System"))
        let indexField FieldInfo? = typeof(ReferenceResolver).GetField(
            "typeNameIndex",
            BindingFlags.Instance | BindingFlags.NonPublic
        )
        let valueProperty PropertyInfo? = indexField!!.FieldType.GetProperty("Value")
        Assert.Same(
            valueProperty!!.GetValue(indexField!!.GetValue(firstMlc)),
            valueProperty!!.GetValue(indexField!!.GetValue(secondMlc))
        )
        Assert.NotEmpty(CSharpFixture.HostReferences)
        Assert.Same(CSharpFixture.HostReferences[0], CSharpFixture.HostReferences[0])
    }

    @Fact
    func WithReferences_Resolves_Type_From_Supplied_Assembly() {
        let corePath = typeof(ReferenceResolver).Assembly.Location
        Assert.False(string.IsNullOrEmpty(corePath))
        let resolver = ReferenceResolver.WithReferences([]string{corePath})
        Assert.True(resolver.TryResolveType("GSharp.Core.CodeAnalysis.Symbols.ReferenceResolver", out var type))
        Assert.Equal(typeof(ReferenceResolver).FullName, type.FullName)
    }

    @Theory
    @InlineData("System.Object")
    @InlineData("System.IO.Stream")
    @InlineData("System.Text.Encoding")
    func WithReferences_Resolves_NetStandard20_Core_Types(fullName string) {
        let referenceDirectory string? = typeof(ReferenceResolverTests)
            .Assembly
            .GetCustomAttributes[AssemblyMetadataAttribute]()
            .Single((attribute AssemblyMetadataAttribute) -> attribute.Key == "NetStandard20ReferenceDirectory")
            .Value
        Assert.True(Directory.Exists(referenceDirectory))
        using let resolver = ReferenceResolver.WithReferences(Directory.EnumerateFiles(referenceDirectory!!, "*.dll"))
        Assert.True(resolver.TryResolveType(fullName, out var type))
        Assert.Equal("netstandard", type.Assembly.GetName().Name)
    }

    @Fact
    func WithReferences_Ignores_Native_PE_With_Core_Assembly_Name() {
        let directory = Path.Combine(AppContext.BaseDirectory, "reference-resolver-3594", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let path = Path.Combine(directory, "System.Runtime.dll")
            File.WriteAllBytes(path, CreateNativePeImage())
            using let resolver = ReferenceResolver.WithReferences([]string{path})
            Assert.Empty(resolver.Assemblies)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    /// An `internal` (non-externally-visible) type declared by a referenced
    /// assembly that does not grant this compilation friendship must not satisfy
    /// a type reference by name — matching C# accessibility. Regression for the
    /// bug where an unqualified `ThisAssembly` bound to the framework-internal
    /// `System.Diagnostics.ThisAssembly` (whose `AssemblyFileVersion` is a
    /// (cref:System.Version)) instead of failing to resolve.
    @Fact
    func WithReferences_Does_Not_Resolve_Internal_Type_By_Name() {
        let asm = typeof(DiagnosticSource).Assembly
        let path = asm.Location
        Assert.False(string.IsNullOrEmpty(path))
        // Any top-level internal type the assembly actually declares.
        let internalType Type? = asm
            .GetTypes()
            .FirstOrDefault((t Type) -> t.IsNotPublic && !t.IsNested && t.FullName != nil)
        Assert.NotNull(internalType)
        let resolver = ReferenceResolver.WithReferences([]string{path})
        // CurrentAssemblyName is unset, so no InternalsVisibleTo friendship is
        // granted and the internal type is unreachable by name.
        Assert.False(resolver.TryResolveType(internalType!!.FullName!!, out var resolved))
        Assert.Null(resolved)
        // A public type in the same assembly still resolves — the accessibility
        // gate must not over-block externally visible types.
        Assert.True(resolver.TryResolveType(typeof(DiagnosticSource).FullName!!, out _))
    }

    @Fact
    func TryResolveType_WithoutExternalVisibility_Resolves_Internal_Type_By_Name() {
        // The emitter/lowering infrastructure resolves well-known types by exact
        // name — including compiler-internal attributes such as NullableAttribute
        // / IsReadOnlyAttribute — and must be able to bypass the accessibility
        // gate that guards user-written type references. Regression guard: a too-
        // aggressive gate dropped these lookups, silently stripping nullable /
        // readonly metadata from emitted assemblies.
        let asm = typeof(DiagnosticSource).Assembly
        let path = asm.Location
        Assert.False(string.IsNullOrEmpty(path))
        let internalType Type? = asm
            .GetTypes()
            .FirstOrDefault((t Type) -> t.IsNotPublic && !t.IsNested && t.FullName != nil)
        Assert.NotNull(internalType)
        let resolver = ReferenceResolver.WithReferences([]string{path})
        // Gated (user-facing) path: internal type is unreachable by name.
        Assert.False(resolver.TryResolveType(internalType!!.FullName!!, out _))
        // Ungated (infrastructure) path: the same internal type resolves.
        Assert.True(
            resolver.TryResolveType(internalType!!.FullName!!, requireExternalVisibility: false, out var resolved)
        )
        Assert.NotNull(resolved)
        Assert.Equal(internalType!!.FullName, resolved.FullName)
        // The bypass overload still resolves externally visible types.
        Assert.True(
            resolver.TryResolveType(typeof(DiagnosticSource).FullName!!, requireExternalVisibility: false, out _)
        )
    }

    @Fact
    func TryResolveType_SkipsInternalDuplicateForPublicType() {
        let directory = Path.Combine(AppContext.BaseDirectory, "reference-resolver-3445", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let internalPath = EmitCollisionAssembly(directory, "InternalAttributeShim", "internal")
            let publicPath = EmitCollisionAssembly(directory, "PublicFrameworkType", "public")
            using let resolver = ReferenceResolver.WithReferences([]string{internalPath, publicPath})
            // Issue #4233: infrastructure's ungated lookup (`false`) exists so
            // genuinely internal-only well-known types (no public alternative
            // anywhere in the reference set, e.g. IsReadOnlyAttribute) still
            // resolve — see TryResolveType_WithoutExternalVisibility_Resolves_
            // Internal_Type_By_Name. It must NOT prefer an inaccessible shim
            // over an accessible duplicate when one exists: gsc previously
            // emitted a TypeRef into Microsoft.TestPlatform.Utilities' private
            // System.Diagnostics.CodeAnalysis.NotNullWhenAttribute polyfill
            // instead of the public framework type, and the CLR rejected the
            // resulting IL with MethodAccessException despite a clean compile.
            Assert.True(
                resolver.TryResolveType(
                    "ResolverCollision3445.MarkerAttribute",
                    requireExternalVisibility: false,
                    out var raw
                )
            )
            Assert.True(raw.IsPublic)
            Assert.Equal("PublicFrameworkType", raw.Assembly.GetName().Name)
            Assert.True(resolver.TryResolveType("ResolverCollision3445.MarkerAttribute", out var resolved))
            Assert.True(resolved.IsPublic)
            Assert.Equal("PublicFrameworkType", resolved.Assembly.GetName().Name)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func WithReferences_Tolerates_Null_Or_Missing_Paths() {
        let resolver = ReferenceResolver.WithReferences([]string{string.Empty, "/this/path/does/not/exist.dll"})
        Assert.True(resolver.TryResolveType("System.Console", out _))
    }

    @Fact
    func Default_MapClrTypeToReferences_Returns_Host_Type_Unchanged() {
        let resolver = ReferenceResolver.Default()
        // With no MetadataLoadContext the host type already has the right
        // identity, so the projection is a no-op (reference-equal).
        Assert.Same(typeof(int32), resolver.MapClrTypeToReferences(typeof(int32)))
        Assert.Same(typeof(string), resolver.MapClrTypeToReferences(typeof(string)))
        Assert.Null(resolver.MapClrTypeToReferences(nil))
    }

    @Theory
    @InlineData(typeof(int32))
    @InlineData(typeof(bool))
    @InlineData(typeof(float64))
    @InlineData(typeof(DateTime))
    @InlineData(typeof(Guid))
    @InlineData(typeof(string))
    func MapClrTypeToReferences_Lets_Open_Generic_Construct_Under_MetadataLoadContext(elementType Type) {
        // Regression for issue #290. When references are loaded through a
        // MetadataLoadContext (the SDK build path), an open generic resolved
        // from those references rejects a host-runtime type argument:
        // MakeGenericType demands every argument come from the SAME context.
        let resolver = BuildMetadataLoadContextResolver()
        Assert.True(resolver.TryResolveType("System.Threading.Tasks.Task`1", out var openTask))
        // Sanity check: the bug. A host-runtime type argument is rejected.
        Assert.Throws[ArgumentException](
            func () object? {
                return openTask.MakeGenericType(elementType)
            }
        )
        // The fix: projecting the host type through the resolver yields a
        // context-compatible argument, so Task<T> constructs successfully.
        let projected = resolver.MapClrTypeToReferences(elementType)
        let closed = openTask.MakeGenericType(projected)
        Assert.Equal("System.Threading.Tasks.Task`1", closed.GetGenericTypeDefinition().FullName)
        Assert.Equal(elementType.FullName, closed.GetGenericArguments()[0].FullName)
    }

    @Fact
    func MapClrTypeToReferences_Projects_Nested_Generic_Arguments() {
        // Constructed generics and arrays must be projected element-by-element
        // so nested type arguments are also pulled into the load context.
        let resolver = BuildMetadataLoadContextResolver()
        Assert.True(resolver.TryResolveType("System.Threading.Tasks.Task`1", out var openTask))
        let projectedList = resolver.MapClrTypeToReferences(typeof(List[int32]))
        let closed = openTask.MakeGenericType(projectedList)
        Assert.Equal(typeof(List[int32]).FullName, closed.GetGenericArguments()[0].FullName)
        let projectedArray = resolver.MapClrTypeToReferences(typeof([]int32))
        Assert.True(projectedArray.IsArray)
        Assert.Equal(typeof([]int32).FullName, projectedArray.FullName)
    }

    @Fact
    func MapClrTypeToReferences_Projects_NonPublicNestedInfrastructureType() {
        let section Type? = typeof(PEBuilder).GetNestedType("Section", BindingFlags.Public | BindingFlags.NonPublic)
        Assert.NotNull(section)
        let paths = []string{typeof(object).Assembly.Location, typeof(PEBuilder).Assembly.Location}
            .Where((path string) -> !string.IsNullOrEmpty(path))
            .Distinct(StringComparer.OrdinalIgnoreCase)
        let resolver = ReferenceResolver.WithReferences(paths)
        Assert.False(resolver.TryResolveType(section!!.FullName!!, out _))
        let projected Type? = resolver.MapClrTypeToReferences(section)
        Assert.NotSame(section, projected)
        Assert.Equal(section!!.FullName, projected!!.FullName)
    }

    @Fact
    func MapClrTypeToReferences_Projects_ByRef_Types() {
        let resolver = BuildMetadataLoadContextResolver()
        let projected = resolver.MapClrTypeToReferences(typeof(int32).MakeByRefType())
        Assert.True(projected.IsByRef)
        let element Type? = projected.GetElementType()
        Assert.Equal(typeof(int32).FullName, element!!.FullName)
        // The projected element must share the load context, so an open generic
        // resolved from the references accepts it.
        Assert.True(resolver.TryResolveType("System.Threading.Tasks.Task`1", out var openTask))
        let closed = openTask.MakeGenericType(element!!)
        Assert.Equal(typeof(int32).FullName, closed.GetGenericArguments()[0].FullName)
    }

    @Fact
    func MapClrTypeToReferences_Projects_Pointer_Types() {
        let resolver = BuildMetadataLoadContextResolver()
        let projected = resolver.MapClrTypeToReferences(typeof(int32).MakePointerType())
        Assert.True(projected.IsPointer)
        Assert.Equal(typeof(int32).FullName, projected.GetElementType()!!.FullName)
    }

    @Fact
    func MapClrTypeToReferences_Projects_Array_Of_ByRef_Element_Chain() {
        // Byref-to-array: the inner array element must also be projected.
        let resolver = BuildMetadataLoadContextResolver()
        let projected = resolver.MapClrTypeToReferences(typeof([]int32).MakeByRefType())
        Assert.True(projected.IsByRef)
        let arrayElement Type? = projected.GetElementType()
        Assert.True(arrayElement!!.IsArray)
        Assert.Equal(typeof([]int32).FullName, arrayElement!!.FullName)
    }

    @Fact
    func MapClrTypeToReferences_Passes_Through_Generic_Parameters() {
        let resolver = BuildMetadataLoadContextResolver()
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var openList))
        let genericParameter = openList.GetGenericArguments()[0]
        Assert.True(genericParameter.IsGenericParameter)
        // A generic parameter is meaningful only relative to its already-mapped
        // declaring definition; projection passes it through unchanged.
        let projected = resolver.MapClrTypeToReferences(genericParameter)
        Assert.Same(genericParameter, projected)
    }

    @Fact
    func MapClrTypeToReferences_Throws_Instead_Of_Silent_Host_Fallback() {
        // A type that cannot be resolved by name from the supplied references
        // (it is defined only in the host's test assembly) must surface as an
        // explicit error rather than silently returning the wrong-context host
        // type, which would fail opaquely later inside MakeGenericType.
        let resolver = BuildMetadataLoadContextResolver()
        let ex = Assert.Throws[InvalidOperationException](
            func () object? {
                return resolver.MapClrTypeToReferences(typeof(ReferenceResolverTests))
            }
        )
        Assert.Contains(typeof(ReferenceResolverTests).ToString(), ex.Message)
    }

    @Fact
    func TryResolveType_CachesHitsAndMissesForLifetimeOfResolver() {
        // Hot-path optimization: language-server binding issues thousands of
        // TryResolveType calls for the same name. Each uncached call iterates
        // every assembly in the reference set (~216 entries on a typical .NET
        // project) and is observably slow (~0.1ms per miss). The resolver
        // memoizes hits AND misses so the second lookup is O(1).
        let resolver = BuildMetadataLoadContextResolver()
        Assert.True(resolver.TryResolveType("System.String", out var first))
        Assert.True(resolver.TryResolveType("System.String", out var second))
        Assert.Same(first, second)
        Assert.False(resolver.TryResolveType("Foo.Bar.NotARealType", out var missFirst))
        Assert.False(resolver.TryResolveType("Foo.Bar.NotARealType", out var missSecond))
        Assert.Null(missFirst)
        Assert.Null(missSecond)
    }

    @Fact
    func TryResolveType_ResolvesTypesAcrossEverySuppliedAssembly() {
        // Issue #854: TryResolveType is backed by a full-name index built once
        // over the entire reference set. This guards the property the previous
        // per-assembly scan guaranteed — that a name defined in *any* supplied
        // assembly resolves, not just the first — so the index must span every
        // assembly. System.String lives in the core library, System.Console in
        // System.Console.dll, and Task`1 in System.Private.CoreLib/Threading,
        // covering distinct assemblies in the supplied set.
        let resolver = BuildMetadataLoadContextResolver()
        Assert.True(resolver.TryResolveType("System.String", out var stringType))
        Assert.True(resolver.TryResolveType("System.Console", out var consoleType))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var listType))
        Assert.NotNull(stringType)
        Assert.NotNull(consoleType)
        Assert.NotNull(listType)
        // Types must originate from the resolver's isolated MetadataLoadContext,
        // not the gsc host runtime (a regression here would reintroduce the
        // cross-context identity mismatches the resolver exists to prevent).
        Assert.NotSame(typeof(string), stringType)
        Assert.NotSame(typeof(Console), consoleType)
    }

    @Fact
    func Issue6323_NonHostReferenceImages_ShareBytes_InvalidateOnUpdate_AndPruneDeadEntries() {
        let directory = Path.Combine(AppContext.BaseDirectory, "shared-ref-6323", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let libPath = Path.Combine(directory, "SharedRefLib6323.dll")
            EmitSimpleAssembly(
                libPath,
                "SharedRefLib6323",
                "namespace SharedRef6323 { public static class Marker { public static int V1() => 1; } }"
            )

            // Two independent resolvers loading the same non-host DLL share one immutable byte[] buffer.
            using let first = ReferenceResolver.WithReferences([]string{libPath})
            using let second = ReferenceResolver.WithReferences([]string{libPath})
            Assert.True(first.TryResolveType("SharedRef6323.Marker", out var firstMarker))
            Assert.True(second.TryResolveType("SharedRef6323.Marker", out var secondMarker))
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(firstMarker.Assembly, out var firstBytes))
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(secondMarker.Assembly, out var secondBytes))
            Assert.Same(firstBytes, secondBytes)

            // ADR-0209 / #853: file stays unlocked while resolvers are alive, and updating on disk invalidates cache.
            let prevWriteTime = File.GetLastWriteTimeUtc(libPath)
            EmitSimpleAssembly(
                libPath,
                "SharedRefLib6323",
                "namespace SharedRef6323 { public static class Marker { public static int V2() => 2; } }"
            )
            File.SetLastWriteTimeUtc(libPath, prevWriteTime.AddSeconds(2))
            using let updated = ReferenceResolver.WithReferences([]string{libPath})
            Assert.True(updated.TryResolveType("SharedRef6323.Marker", out var updatedMarker))
            Assert.NotNull(updatedMarker.GetMethod("V2"))
            Assert.Null(updatedMarker.GetMethod("V1"))
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(updatedMarker.Assembly, out var updatedBytes))
            Assert.NotSame(firstBytes, updatedBytes)

            // Weak-value caching: dropping all resolvers allows the shared byte[] to be GC'd.
            let weakPath = Path.Combine(directory, "WeakReleaseLib6323.dll")
            File.Copy(libPath, weakPath)
            let weakImageRef = LoadAndDropSingleReferenceImage(weakPath)
            for var i = 0; i < 4; i++ {
                GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
            }
            Assert.False(weakImageRef.IsAlive, "Shared reference image cache pinned a disposed resolver's byte[].")

            // Bounded dead-entry cleanup: collect dead transient entries, then force a full sweep
            // interval of new insertions so this test's dead paths are deterministically pruned
            // without relying on incidental GC or process-global cache counts.
            const deadCount = 8
            let deadPaths = [deadCount]string
            let deadRefs = [deadCount]WeakReference
            for var i = 0; i < deadCount; i++ {
                let copyPath = Path.Combine(directory, "Dead6323_${i}.dll")
                File.Copy(libPath, copyPath)
                deadPaths[i] = copyPath
                deadRefs[i] = LoadAndDropSingleReferenceImage(copyPath)
                Assert.True(ReferenceResolver.ContainsSharedReferenceImageEntry(copyPath))
            }
            for var i = 0; i < 4; i++ {
                GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
            }
            for var i = 0; i < deadCount; i++ {
                Assert.False(deadRefs[i].IsAlive, "Transient reference image ${i} was still alive before sweep.")
            }
            let sweepInterval = ReferenceResolver.SharedReferenceSweepInterval
            for var i = 0; i < sweepInterval; i++ {
                let triggerPath = Path.Combine(directory, "SweepTrigger6323_${i}.dll")
                File.Copy(libPath, triggerPath)
                using let trigger = ReferenceResolver.WithReferences([]string{triggerPath})
                Assert.True(trigger.TryResolveType("SharedRef6323.Marker", out _))
            }
            for deadPath in deadPaths {
                Assert.False(
                    ReferenceResolver.ContainsSharedReferenceImageEntry(deadPath),
                    "Expected dead shared reference image entry '$deadPath' to be pruned after a full sweep interval."
                )
            }
            GC.KeepAlive(first)
            GC.KeepAlive(second)
            GC.KeepAlive(updated)
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func Issue6399_SharedReferenceImages_DetectEqualLengthSameTimestampOverwrite_AndPreserveSharing() {
        let directory = Path.Combine(AppContext.BaseDirectory, "shared-ref-6399", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let libPath = Path.Combine(directory, "SharedRefLib6399.dll")
            let v2Path = Path.Combine(directory, "SharedRefLib6399.v2.dll")
            EmitSimpleAssembly(
                libPath,
                "SharedRefLib6399",
                "namespace SharedRef6399 { public static class Marker { public static int V1() => 1; } }"
            )
            EmitSimpleAssembly(
                v2Path,
                "SharedRefLib6399",
                "namespace SharedRef6399 { public static class Marker { public static int V2() => 2; } }"
            )
            let v2Bytes = File.ReadAllBytes(v2Path)
            let originalLength = FileInfo(libPath).Length
            Assert.Equal(originalLength, int64(v2Bytes.Length))
            let originalWriteTime = File.GetLastWriteTimeUtc(libPath)

            using let first = ReferenceResolver.WithReferences([]string{libPath})
            using let second = ReferenceResolver.WithReferences([]string{libPath})
            Assert.True(first.TryResolveType("SharedRef6399.Marker", out var firstMarker))
            Assert.True(second.TryResolveType("SharedRef6399.Marker", out var secondMarker))
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(firstMarker.Assembly, out var firstBytes))
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(secondMarker.Assembly, out var secondBytes))
            Assert.Same(firstBytes, secondBytes)

            // In-place overwrite keeping identical length and UTC mtime tick (#6399).
            File.WriteAllBytes(libPath, v2Bytes)
            File.SetLastWriteTimeUtc(libPath, originalWriteTime)
            Assert.Equal(originalLength, FileInfo(libPath).Length)
            Assert.Equal(originalWriteTime, File.GetLastWriteTimeUtc(libPath))

            using let updatedFirst = ReferenceResolver.WithReferences([]string{libPath})
            using let updatedSecond = ReferenceResolver.WithReferences([]string{libPath})
            Assert.True(updatedFirst.TryResolveType("SharedRef6399.Marker", out var updatedFirstMarker))
            Assert.True(updatedSecond.TryResolveType("SharedRef6399.Marker", out var updatedSecondMarker))
            Assert.NotNull(updatedFirstMarker.GetMethod("V2"))
            Assert.Null(updatedFirstMarker.GetMethod("V1"))
            Assert.True(
                ReferenceResolver.TryGetLoadedAssemblyImage(updatedFirstMarker.Assembly, out var updatedFirstBytes)
            )
            Assert.True(
                ReferenceResolver.TryGetLoadedAssemblyImage(updatedSecondMarker.Assembly, out var updatedSecondBytes)
            )
            Assert.NotSame(firstBytes, updatedFirstBytes)
            Assert.Same(updatedFirstBytes, updatedSecondBytes)

            // Verify multi-chunk (> 64 KiB) overwrite where bytes [0..65536) are identical
            // and only a late byte past the first verification chunk differs.
            let largePath = Path.Combine(directory, "SharedRefLarge6399.dll")
            let largePadding = String('A', 70000)
            EmitSimpleAssembly(
                largePath,
                "SharedRefLarge6399",
                "namespace SharedRef6399 { public static class LargeMarker { public const string Pad = \"" +
                    largePadding +
                    "\"; } }"
            )
            let largeLength = FileInfo(largePath).Length
            Assert.True(largeLength > 65536)
            let largeWriteTime = File.GetLastWriteTimeUtc(largePath)

            using let largeFirst = ReferenceResolver.WithReferences([]string{largePath})
            using let largeSecond = ReferenceResolver.WithReferences([]string{largePath})
            Assert.True(largeFirst.TryResolveType("SharedRef6399.LargeMarker", out var largeFirstMarker))
            Assert.True(largeSecond.TryResolveType("SharedRef6399.LargeMarker", out var largeSecondMarker))
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(largeFirstMarker.Assembly, out var largeFirstBytes))
            Assert.True(
                ReferenceResolver.TryGetLoadedAssemblyImage(largeSecondMarker.Assembly, out var largeSecondBytes)
            )
            Assert.Same(largeFirstBytes, largeSecondBytes)

            let patchedBytes = largeFirstBytes.ToArray()
            var patchIndex = -1
            for var i = patchedBytes.Length - 2; i >= 65536; i-- {
                if patchedBytes[i] == uint8('A') && patchedBytes[i + 1] == uint8(0) {
                    patchIndex = i
                    break
                }
            }
            Assert.True(patchIndex >= 65536)
            patchedBytes[patchIndex] = uint8('B')
            Assert.True(patchedBytes.AsSpan(0, 65536).SequenceEqual(largeFirstBytes.AsSpan(0, 65536)))

            File.WriteAllBytes(largePath, patchedBytes)
            File.SetLastWriteTimeUtc(largePath, largeWriteTime)
            Assert.Equal(largeLength, FileInfo(largePath).Length)
            Assert.Equal(largeWriteTime, File.GetLastWriteTimeUtc(largePath))

            using let largeUpdated = ReferenceResolver.WithReferences([]string{largePath})
            Assert.True(largeUpdated.TryResolveType("SharedRef6399.LargeMarker", out var largeUpdatedMarker))
            let padField = largeUpdatedMarker.GetField("Pad")
            Assert.NotNull(padField)
            let padValue = Assert.IsType[string](padField!!.GetRawConstantValue())
            Assert.EndsWith("B", padValue, StringComparison.Ordinal)
            Assert.True(
                ReferenceResolver.TryGetLoadedAssemblyImage(largeUpdatedMarker.Assembly, out var largeUpdatedBytes)
            )
            Assert.NotSame(largeFirstBytes, largeUpdatedBytes)
            Assert.True(largeUpdatedBytes.AsSpan().SequenceEqual(patchedBytes))

            GC.KeepAlive(first)
            GC.KeepAlive(second)
            GC.KeepAlive(updatedFirst)
            GC.KeepAlive(updatedSecond)
            GC.KeepAlive(largeFirst)
            GC.KeepAlive(largeSecond)
            GC.KeepAlive(largeUpdated)
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func Issue6399_SharedReferenceImages_ColdMissTruncatedRead_ThrowsEndOfStream_AndDoesNotCache() {
        let baseDir = Path.Combine(AppContext.BaseDirectory, "shared-ref-6399-trunc-cold", Guid.NewGuid().ToString("N"))
        let coldPath = Path.Combine(baseDir, "ColdTruncated.dll")
        let coldPayload = [1024]uint8
        for var i = 0; i < coldPayload.Length; i++ {
            coldPayload[i] = uint8(i & 0xff)
        }
        Assert.Throws[EndOfStreamException](
            func () object? {
                return ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
                    coldPath,
                    (p string) -> cast[Stream](TruncatingStream(coldPayload, reportedLength: 4096))
                )
            }
        )
        Assert.False(ReferenceResolver.ContainsSharedReferenceImageEntry(coldPath))
    }

    @Fact
    func Issue6399_SharedReferenceImages_CandidateVerifyTruncatedRead_ThrowsEndOfStream_AndPreservesCache() {
        let baseDir = Path.Combine(
            AppContext.BaseDirectory,
            "shared-ref-6399-trunc-verify",
            Guid.NewGuid().ToString("N")
        )
        let verifyPath = Path.Combine(baseDir, "VerifyTruncated.dll")
        let fullBytes = [4096]uint8
        for var i = 0; i < fullBytes.Length; i++ {
            fullBytes[i] = uint8((i * 7) & 0xff)
        }
        let cachedFull = ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
            verifyPath,
            (p string) -> cast[Stream](MemoryStream(fullBytes, writable: false))
        )
        Assert.True(ReferenceResolver.ContainsSharedReferenceImageEntry(verifyPath))
        let matchingPrefix = fullBytes.AsSpan(0, 1024).ToArray()
        Assert.Throws[EndOfStreamException](
            func () object? {
                return ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
                    verifyPath,
                    (p string) -> cast[Stream](
                        TruncatingStream(matchingPrefix, reportedLength: int64(fullBytes.Length))
                    )
                )
            }
        )
        let afterVerifyTruncate = ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
            verifyPath,
            (p string) -> cast[Stream](MemoryStream(fullBytes, writable: false))
        )
        Assert.Same(cachedFull, afterVerifyTruncate)
        GC.KeepAlive(cachedFull)
    }

    @Fact
    func Issue6399_SharedReferenceImages_MismatchTruncatedRead_ThrowsEndOfStream_AndPreservesCache() {
        let baseDir = Path.Combine(
            AppContext.BaseDirectory,
            "shared-ref-6399-trunc-mismatch",
            Guid.NewGuid().ToString("N")
        )
        let mismatchPath = Path.Combine(baseDir, "MismatchTruncated.dll")
        let largeFull = [70000]uint8
        for var i = 0; i < largeFull.Length; i++ {
            largeFull[i] = uint8((i * 13) & 0xff)
        }
        let cachedLarge = ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
            mismatchPath,
            (p string) -> cast[Stream](MemoryStream(largeFull, writable: false))
        )
        let mismatchPrefix = [1024]uint8
        mismatchPrefix[0] = uint8(largeFull[0] ^ 0xff)
        Assert.Throws[EndOfStreamException](
            func () object? {
                return ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
                    mismatchPath,
                    (p string) -> cast[Stream](
                        TruncatingStream(mismatchPrefix, reportedLength: int64(largeFull.Length))
                    )
                )
            }
        )
        let afterMismatchTruncate = ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
            mismatchPath,
            (p string) -> cast[Stream](MemoryStream(largeFull, writable: false))
        )
        Assert.Same(cachedLarge, afterMismatchTruncate)
        GC.KeepAlive(cachedLarge)
    }

    @Fact
    func Issue6399_SharedReferenceImages_LengthDropBeforeRead_ThrowsEndOfStream_AndDoesNotCache() {
        let baseDir = Path.Combine(
            AppContext.BaseDirectory,
            "shared-ref-6399-trunc-len-drop",
            Guid.NewGuid().ToString("N")
        )
        let dropPath = Path.Combine(baseDir, "LengthDropTruncated.dll")
        let shortPayload = [1024]uint8
        for var i = 0; i < shortPayload.Length; i++ {
            shortPayload[i] = uint8((i * 3) & 0xff)
        }
        // First Length query reports 4096; any subsequent Length query drops to 1024.
        Assert.Throws[EndOfStreamException](
            func () object? {
                return ReferenceResolver.GetOrReadSharedReferenceBytesForTest(
                    dropPath,
                    (p string) -> cast[Stream](
                        TruncatingStream(
                            shortPayload,
                            reportedLength: 4096,
                            subsequentLength: int64(shortPayload.Length)
                        )
                    )
                )
            }
        )
        Assert.False(ReferenceResolver.ContainsSharedReferenceImageEntry(dropPath))
    }

    private class TruncatingStream : Stream {
        private let payload []uint8
        private let initialLength int64
        private let subsequentLength int64
        private var lengthQueries int32
        private var position int64

        init(payload []uint8, reportedLength int64, subsequentLength int64 = -1) {
            this.payload = payload
            this.initialLength = reportedLength
            this.subsequentLength = if subsequentLength >= 0 {
                subsequentLength
            } else {
                reportedLength
            }
        }

        override prop CanRead bool -> true

        override prop CanSeek bool -> false

        override prop CanWrite bool -> false

        override prop Length int64 {
            get {
                lengthQueries++
                return if lengthQueries == 1 {
                    initialLength
                } else {
                    subsequentLength
                }
            }
        }

        override prop Position int64 {
            get -> position
            set -> throw NotSupportedException()
        }

        override func Flush() { }

        override func Read(buffer []uint8, offset int32, count int32) int32 {
            let remaining = int64(payload.Length) - position
            if remaining <= 0 {
                return 0
            }
            let toCopy = int32(Math.Min(int64(count), remaining))
            Buffer.BlockCopy(payload, int32(position), buffer, offset, toCopy)
            position += int64(toCopy)
            return toCopy
        }

        override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()

        override func SetLength(value int64) -> throw NotSupportedException()

        override func Write(buffer []uint8, offset int32, count int32) -> throw NotSupportedException()
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func LoadAndDropSingleReferenceImage(path string) WeakReference {
        using let resolver = ReferenceResolver.WithReferences([]string{path})
        Assert.True(resolver.TryResolveType("SharedRef6323.Marker", out var marker))
        Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(marker.Assembly, out var bytes))
        return WeakReference(bytes)
    }

    shared {
        private func EmitSimpleAssembly(path string, assemblyName string, source string) {
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                []PortableExecutableReference{MetadataReference.CreateFromFile(typeof(object).Assembly.Location)},
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            using let stream = File.Create(path)
            let result = compilation.Emit(stream)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        }

        private func EmitCollisionAssembly(directory string, assemblyName string, accessibility string) string {
            let path = Path.Combine(directory, assemblyName + ".dll")
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{
                    CSharpSyntaxTree.ParseText(
                        "namespace ResolverCollision3445; $accessibility sealed class MarkerAttribute { }"
                    )
                },
                []PortableExecutableReference{MetadataReference.CreateFromFile(typeof(object).Assembly.Location)},
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            using let stream = File.Create(path)
            let result = compilation.Emit(stream)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return path
        }

        private func CreateNativePeImage() []uint8 {
            let image = [512]uint8
            image[0] = uint8('M')
            image[1] = uint8('Z')
            BinaryPrimitives.WriteInt32LittleEndian(image.AsSpan(0x3c), 0x80)
            image[0x80] = uint8('P')
            image[0x81] = uint8('E')
            BinaryPrimitives.WriteUInt16LittleEndian(image.AsSpan(0x84), 0x14c)
            BinaryPrimitives.WriteUInt16LittleEndian(image.AsSpan(0x94), 0xe0)
            BinaryPrimitives.WriteUInt16LittleEndian(image.AsSpan(0x96), 0x102)
            BinaryPrimitives.WriteUInt16LittleEndian(image.AsSpan(0x98), 0x10b)
            BinaryPrimitives.WriteUInt32LittleEndian(image.AsSpan(0xb4), 0x400000)
            BinaryPrimitives.WriteUInt32LittleEndian(image.AsSpan(0xb8), 0x1000)
            BinaryPrimitives.WriteUInt32LittleEndian(image.AsSpan(0xbc), 0x200)
            BinaryPrimitives.WriteUInt16LittleEndian(image.AsSpan(0xc0), 4)
            BinaryPrimitives.WriteUInt32LittleEndian(image.AsSpan(0xd0), 0x1000)
            BinaryPrimitives.WriteUInt32LittleEndian(image.AsSpan(0xd4), 0x200)
            BinaryPrimitives.WriteUInt16LittleEndian(image.AsSpan(0xdc), 3)
            BinaryPrimitives.WriteUInt32LittleEndian(image.AsSpan(0xf4), 16)
            return image
        }

        private func BuildMetadataLoadContextResolver() ReferenceResolver {
            // Supplying explicit assembly paths forces ReferenceResolver to load
            // them into an isolated MetadataLoadContext, mirroring the SDK build.
            let paths = []string{
                typeof(object).Assembly.Location,
                typeof(System.Threading.Tasks.Task[_]).Assembly.Location,
                typeof(System.Collections.Generic.List[_]).Assembly.Location,
                typeof(Console).Assembly.Location
            }
                .Where((p string) -> !string.IsNullOrEmpty(p))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToArray()
            return ReferenceResolver.WithReferences(paths)
        }
    }
}
