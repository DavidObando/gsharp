// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import Gsharp.Values
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Runtime.Loader
import System.Security.Cryptography
import System.Text
import System.Threading
import System.Threading.Tasks
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit
import Xunit.Abstractions

/// Production ABI witnesses for ADR-0210 F1, without source fixed-array lowering.
class FixedArrayAbiTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        Assert.NotEqual("1", Environment.GetEnvironmentVariable("GSHARP_SKIP_ILVERIFY"))
        this.output = output
    }

    @Fact
    func OwnerContainsFrozenSequentialValueDefinitions() {
        let assembly = typeof(Slice[_]).Assembly
        this.output.WriteLine("values owner: " + assembly.FullName)
        Assert.Equal(FixedArrayAbi.ExpectedOwnerVersion, assembly.GetName().Version)
        for name in[]string{"Empty`1", "Leaf`1", "Branch`3"} {
            let type = assembly.GetType("Gsharp.Values.FixedArrays.V1." + name)
            Assert.NotNull(type)
            let definition = type!!
            Assert.True(definition.IsPublic && definition.IsValueType && definition.IsLayoutSequential)
            let fields = definition.GetFields(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            Assert.Equal(
                if name == "Empty`1" {
                    0
                } else {
                    if name == "Leaf`1" {
                        1
                    } else {
                        2
                    }
                },
                fields.Length
            )
            Assert.Equal(
                if name == "Empty`1" {
                    []string{}
                } else {
                    if name == "Leaf`1" {
                        []string{"Item:T"}
                    } else {
                        []string{"Left:L", "Right:R"}
                    }
                },
                fields
                    .OrderBy((field FieldInfo) -> field.MetadataToken)
                    .Select((field FieldInfo) -> field.Name + ":" + field.FieldType.Name)
            )
        }
        let abi = FixedArrayAbi(assembly)
        var distinct = HashSet[Type]()
        for var length = 0; length <= 32; length++ {
            Assert.True(distinct.Add(abi.Encode(typeof(int32), length)))
        }
        Assert.Equal(33, distinct.Count)
        Assert.Equal(
            assembly.GetType("Gsharp.Values.FixedArrays.V1.Empty`1")!!.MakeGenericType(typeof(int32)),
            abi.Encode(typeof(int32), 0)
        )
        Assert.Equal(
            assembly.GetType("Gsharp.Values.FixedArrays.V1.Leaf`1")!!.MakeGenericType(typeof(int32)),
            abi.Encode(typeof(int32), 1)
        )
        Assert.Throws[InvalidDataException](() -> abi.Encode(typeof(int32), 33))
        Assert.Throws[InvalidDataException](() -> abi.Encode(typeof(int32), -1))
        Assert.Throws[InvalidDataException](() -> abi.Encode(typeof(int32).MakeByRefType(), 1))
    }

    @Fact
    func CompleteSdkRuntimeRunsFullIlVerificationWithApprovedUpstreamException() {
        var report = string.Empty
        IlVerifier.Verify(
            typeof(Slice[_]).Assembly.Location,
            report: (text string) -> {
                report = text
                this.output.WriteLine(text)
            }
        )
        Assert.Contains("ilverify invocation:", report, StringComparison.Ordinal)
        Assert.Contains("raw exit: 2", report, StringComparison.Ordinal)
        Assert.Contains("accepted=2; unexpected=0", report, StringComparison.Ordinal)
        Assert.Equal(2, report.Split("[approved #5244; dotnet/runtime#129030]").Length - 1)
    }

    @Fact
    func UnsupportedImportedCapabilityReportsSourceDiagnostic() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let foreign = fixture.CompileCSharp(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "2")]
public sealed class FixedArrayContract { }
`, "UnsupportedFixedArrayContract")
        let (code, diagnostics) = fixture.TryCompile(
            "package FixedArrayRejected\nfunc Main() { }\n",
            "rejected",
            true,
            "/reference:" + foreign
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
        Assert.Contains("rejected.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func UnrelatedMissingAttributeDoesNotInventFixedArrayAuthority(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dependency = CompileClient(
            fixture,
            "public sealed class OpaqueAttribute: System.Attribute { }",
            "OpaqueDependency"
        )
        let contract = CompileClient(fixture, `
using System.Reflection;
[assembly: Opaque]
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"2\")]"
                    } else {
                        ""
                    }
                ) + "\npublic class Contract { }\n", "OpaqueContract", dependency)
        File.Delete(dependency)
        let (code, diagnostics) = fixture.TryCompile(
            "package OpaqueConsumer\nfunc Main() { }\n",
            "opaque-consumer",
            true,
            "/reference:" + contract
        )
        if marked {
            Assert.NotEqual(0, code)
            Assert.Contains("opaque-consumer.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("unsupported fixed-array capability revision", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func IndependentGsharpLibrariesExchangeCanonicalValues(referenceAssemblies bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReference = Path.Combine(fixture.Directory, "runtime.ref.dll")
        let expectedVersion = FixedArrayAbi.ExpectedOwnerVersion
        let source = File
            .ReadAllText(
                Path.Combine(IlVerifier.FindRepoRoot(), "src", "Sdk", "Gsharp.Runtime.Values", "FixedArrays.V1.gs")
            )
            .Replace(
                "@assembly: AssemblyMetadata",
                "@assembly: AssemblyVersion(\"" + expectedVersion.ToString() + "\")\n@assembly: AssemblyMetadata",
                StringComparison.Ordinal
            )
        let runtime = fixture.Compile(
            source,
            "Gsharp.Runtime.Values",
            false,
            "/assemblyname:Gsharp.Runtime.Values",
            "/refout:" + runtimeReference
        )
        let owner = if referenceAssemblies {
            runtimeReference
        } else {
            runtime
        }
        let newerSource = source.Replace(
            "@assembly: AssemblyMetadata",
            "@assembly: AssemblyFileVersion(\"99.2.0.0\")\n@assembly: AssemblyMetadata",
            StringComparison.Ordinal
        )
        let newerReference = Path.Combine(fixture.Directory, "newer-runtime.ref.dll")
        let newerRuntime = fixture.Compile(
            newerSource,
            "newer-runtime",
            false,
            "/assemblyname:Gsharp.Runtime.Values",
            "/refout:" + newerReference
        )
        let consumerOwner = if referenceAssemblies {
            newerReference
        } else {
            owner
        }
        let producerReference = Path.Combine(fixture.Directory, "producer.ref.dll")
        let consumerReference = Path.Combine(fixture.Directory, "consumer.ref.dll")
        let producer = fixture.Compile(
            Library("Producer"),
            "FixedProducer",
            false,
            "/assemblyname:FixedProducer",
            "/reference:" + owner,
            "/refout:" + producerReference
        )
        let consumer = fixture.Compile(
            Library("Consumer"),
            "FixedConsumer",
            false,
            "/assemblyname:FixedConsumer",
            "/reference:" + consumerOwner,
            "/refout:" + consumerReference
        )
        let client = CompileClient(
            fixture,
            Client(),
            "FixedClient",
            owner,
            if referenceAssemblies {
                producerReference
            } else {
                producer
            },
            if referenceAssemblies {
                consumerReference
            } else {
                consumer
            }
        )
        let images = Dictionary[string, []uint8](StringComparer.Ordinal)
        for path in[]string{
            runtime,
            runtimeReference,
            newerRuntime,
            newerReference,
            producer,
            producerReference,
            consumer,
            consumerReference,
            client
        } {
            images.Add(path, File.ReadAllBytes(path))
        }
        fixture.Compile(
            source,
            "Gsharp.Runtime.Values",
            false,
            "/assemblyname:Gsharp.Runtime.Values",
            "/refout:" + runtimeReference
        )
        fixture.Compile(
            newerSource,
            "newer-runtime",
            false,
            "/assemblyname:Gsharp.Runtime.Values",
            "/refout:" + newerReference
        )
        fixture.Compile(
            Library("Producer"),
            "FixedProducer",
            false,
            "/assemblyname:FixedProducer",
            "/reference:" + owner,
            "/refout:" + producerReference
        )
        fixture.Compile(
            Library("Consumer"),
            "FixedConsumer",
            false,
            "/assemblyname:FixedConsumer",
            "/reference:" + consumerOwner,
            "/refout:" + consumerReference
        )
        CompileClient(
            fixture,
            Client(),
            "FixedClient",
            owner,
            if referenceAssemblies {
                producerReference
            } else {
                producer
            },
            if referenceAssemblies {
                consumerReference
            } else {
                consumer
            }
        )
        for image in images.OrderBy((item KeyValuePair[string, []uint8]) -> item.Key, StringComparer.Ordinal) {
            Assert.Equal(image.Value, File.ReadAllBytes(image.Key))
            this.output.WriteLine(
                Path.GetFileName(image.Key) + " sha256=" + Convert.ToHexString(SHA256.HashData(image.Value))
            )
            IlVerifier.Verify(image.Key, []string{runtime, producer, consumer})
        }
        let newer = EmittedFixture.Load(newerRuntime)
        Assert.Equal(expectedVersion, newer.GetName().Version)
        Assert.Equal(
            "99.2.0.0",
            newer
                .GetCustomAttributesData()
                .Single(
                    (attribute CustomAttributeData) -> attribute
                        .AttributeType
                        .FullName == "System.Reflection.AssemblyFileVersionAttribute"
                )
                .ConstructorArguments[0]
                .Value
        )
        let loaded = EmittedFixture.LoadTogether(runtime, producer, consumer, client)
        let abi = FixedArrayAbi(loaded[0])
        for var length = 0; length <= 32; length++ {
            let exported = loaded[1].GetType("FixedProducer.Producer")!!.GetMethod("Make" + length.ToString())!!
                .ReturnType
                .GetGenericArguments()[0]
            Assert.Equal(exported, abi.Encode(typeof(int32), length))
            Assert.Equal(length, abi.Decode(exported).Length)
        }
        Assert.Equal(
            loaded[3].GetType("FixedClient")!!.GetMethod("ExpectedTenType")!!.Invoke(nil, nil),
            abi.Encode(typeof(int32), 10)
        )
        Assert.Equal(
            "33 lengths; independent invariant exchange; generic copies; nested/reference/nullable",
            loaded[3].GetType("FixedClient")!!.GetMethod("Run")!!.Invoke(nil, nil)
        )
        let other = AssemblyLoadContext("fixed-array-distinct-owner", isCollectible: true)
        try {
            using let image = MemoryStream(File.ReadAllBytes(runtime))
            let otherOwner = other.LoadFromStream(image)
            let foreign = otherOwner.GetType("Gsharp.Values.FixedArrays.V1.Leaf`1")!!.MakeGenericType(typeof(int32))
            Assert.Throws[InvalidDataException](() -> FixedArrayAbi(loaded[0]).Decode(foreign))
            let foreignList = Activator.CreateInstance(typeof(List[_]).MakeGenericType(foreign))!!
            Assert.Throws[ArgumentException](
                () ->
                loaded[2].GetType("FixedConsumer.Consumer")!!.GetMethod("Take1")!!.Invoke(nil, []object? {foreignList})
            )
        } finally {
            other.Unload()
        }
    }

    @Theory
    @InlineData("Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>>", "noncanonical")
    @InlineData("Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>>?", "noncanonical")
    @InlineData("List<Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>>>", "noncanonical")
    @InlineData("ref Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>>", "noncanonical")
    @InlineData("Branch<string,Leaf<string?>,Leaf<string?>>", "nullability")
    @InlineData("Branch<T,Leaf<T?>,Leaf<T?>>", "nullability")
    @InlineData("oversize", "noncanonical")
    func MarkedForeignShapeClaimsFailClosed(shape string, reason string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let actual = if shape == "oversize" {
            TypeName(33, "int", true)
        } else {
            shape
        }
        let contract = fixture.CompileCSharp(`
using System.Reflection;
using System.Collections.Generic;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public static class FalseFixedShape` + (
                    if actual.StartsWith("Branch<T", StringComparison.Ordinal) {
                        "<T>"
                    } else {
                        ""
                    }
                ) + ` {
` + (
                    if actual.StartsWith("ref ", StringComparison.Ordinal) {
                        "public static void Consume(" + actual + " value) { }"
                    } else {
                        "public static " + actual + " Value;"
                    }
                ) + `
}`, "FalseFixedShape")
        let (code, diagnostics) = fixture.TryCompile(
            "package ShapeRejected\nfunc Main() { }\n",
            "bad-shape",
            true,
            "/reference:" + contract
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
        Assert.Contains("bad-shape.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        Assert.Contains(reason, diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("marker")
    @InlineData("revision")
    @InlineData("duplicate")
    @InlineData("version")
    @InlineData("field")
    @InlineData("readonly")
    @InlineData("layout")
    @InlineData("pack")
    @InlineData("constraint")
    @InlineData("unmanaged")
    func IncompatibleCanonicalOwnerReportsDiagnostic(mutation string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let expectedVersion = FixedArrayAbi.ExpectedOwnerVersion
        let mismatchedVersion = Version(expectedVersion.Major, expectedVersion.Minor + 1, 0, 0)
        var source = `
using System.Reflection;
using System.Runtime.InteropServices;
[assembly: AssemblyVersion("` + expectedVersion.ToString() + `")]
[assembly: AssemblyMetadata("GSharp.FixedArrayAbi", "1")]
namespace Gsharp.Values.FixedArrays.V1 {
    [StructLayout(LayoutKind.Sequential)] public struct Empty<T> { }
    [StructLayout(LayoutKind.Sequential)] public struct Leaf<T> { public T Item; }
    [StructLayout(LayoutKind.Sequential)] public struct Branch<T,L,R> where L:struct where R:struct { public L Left; public R Right; }
}
`
        source = switch mutation {
            case "marker": source.Replace(
                "[assembly: AssemblyMetadata(\"GSharp.FixedArrayAbi\", \"1\")]",
                "",
                StringComparison.Ordinal
            )
            case "revision": source.Replace("\"1\")]", "\"2\")]", StringComparison.Ordinal)
            case "duplicate": source.Replace(
                "[assembly: AssemblyMetadata(\"GSharp.FixedArrayAbi\", \"1\")]",
                "[assembly: AssemblyMetadata(\"GSharp.FixedArrayAbi\", \"1\")]\n[assembly: AssemblyMetadata(\"GSharp.FixedArrayAbi\", \"2\")]",
                StringComparison.Ordinal
            )
            case "version": source.Replace(
                expectedVersion.ToString(),
                mismatchedVersion.ToString(),
                StringComparison.Ordinal
            )
            case "field": source.Replace(
                "public L Left; public R Right;",
                "public R Right; public L Left;",
                StringComparison.Ordinal
            )
            case "readonly": source.Replace("public T Item;", "public readonly T Item;", StringComparison.Ordinal)
            case "layout": source.Replace("LayoutKind.Sequential", "LayoutKind.Auto", StringComparison.Ordinal)
            case "pack": source.Replace(
                "LayoutKind.Sequential",
                "LayoutKind.Sequential, Pack=1",
                StringComparison.Ordinal
            )
            case "constraint": source.Replace(
                "where L:struct",
                "where L:struct,System.IComparable",
                StringComparison.Ordinal
            )
            case "unmanaged": source.Replace("where L:struct", "where L:unmanaged", StringComparison.Ordinal)
            default: source
        }
        let owner = CompileClient(fixture, source, "Gsharp.Runtime.Values")
        let claim = fixture.CompileCSharp(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class Claim { }
`, "Claim")
        let (code, diagnostics) = fixture.TryCompile(
            "package BadOwner\nfunc Main() { }\n",
            "bad-owner",
            true,
            "/reference:" + owner,
            "/reference:" + claim
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
        Assert.Contains("bad-owner.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(true, false, "version")
    @InlineData(true, true, "version")
    @InlineData(true, false, "layout")
    @InlineData(true, true, "layout")
    @InlineData(true, false, "identical")
    @InlineData(false, false, "version")
    func ConflictingCanonicalOwnersFailClosedWhileIdenticalCopiesUnify(
        marked bool,
        conflictingFirst bool,
        kind string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let validDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "valid-owner")).FullName
        let secondDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "second-owner")).FullName
        let validOwner = Path.Combine(validDir, "Gsharp.Runtime.Values.dll")
        File.Copy(typeof(Slice[_]).Assembly.Location, validOwner)
        let secondOwner = Path.Combine(secondDir, "Gsharp.Runtime.Values.dll")
        if kind == "identical" {
            File.Copy(validOwner, secondOwner)
        } else {
            let expectedVersion = FixedArrayAbi.ExpectedOwnerVersion
            let otherVersion = if kind == "version" {
                Version(expectedVersion.Major, expectedVersion.Minor + 1, 0, 0)
            } else {
                expectedVersion
            }
            let layout = if kind == "layout" {
                "LayoutKind.Auto"
            } else {
                "LayoutKind.Sequential"
            }
            let built = CompileClient(fixture, `
using System.Reflection;
using System.Runtime.InteropServices;
[assembly: AssemblyVersion("` + otherVersion.ToString() + `")]
[assembly: AssemblyMetadata("GSharp.FixedArrayAbi", "1")]
namespace Gsharp.Values.FixedArrays.V1 {
    [StructLayout(` + layout + `)] public struct Empty<T> { }
    [StructLayout(` + layout + `)] public struct Leaf<T> { public T Item; }
    [StructLayout(` + layout + `)] public struct Branch<T,L,R> where L:struct where R:struct { public L Left; public R Right; }
}
`, "Gsharp.Runtime.Values")
            File.Move(built, secondOwner)
        }
        let claim = fixture.CompileCSharp(`
using System.Reflection;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
public class Claim { }
`, "Claim")
        let first = if conflictingFirst {
            secondOwner
        } else {
            validOwner
        }
        let second = if conflictingFirst {
            validOwner
        } else {
            secondOwner
        }
        let (code, diagnostics) = fixture.TryCompile(
            "package DuplicateOwner\nfunc Main() { }\n",
            "duplicate-owner",
            true,
            "/reference:" + first,
            "/reference:" + second,
            "/reference:" + claim
        )
        if marked && kind != "identical" {
            Assert.NotEqual(0, code)
            Assert.Contains("duplicate-owner.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func MissingCanonicalOwnerReportsSourceDiagnostic(marked bool) {
        VerifyMissingCanonicalOwnerCase(marked)
    }

    @Fact
    func MissingCanonicalOwnerHostSnapshotIsolatesEarlierFixtures() {
        // Marked first, then unmarked, then marked again: earlier collectible fixtures
        // must neither contaminate unmarked compilations nor duplicate GS0630 diagnostics.
        VerifyMissingCanonicalOwnerCase(true)
        VerifyMissingCanonicalOwnerCase(false)
        VerifyMissingCanonicalOwnerCase(true)
    }

    private func VerifyMissingCanonicalOwnerCase(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = CompileClient(fixture, `
using System.Reflection;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
public class MissingOwnerClaim { }
`, "MissingOwnerClaim")
        let loaded = EmittedFixture.Load(contract)
        let hostWithoutValues = ReferenceResolver
            .CaptureHostAssemblies()
            .Where((assembly Assembly) -> assembly.GetName().Name != NativeSliceTypes.AssemblyName)
            .Append(loaded)
            .ToImmutableArray()
        using let resolver = ReferenceResolver.WithRuntimeReferences(nil, hostWithoutValues)
        let compilation = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(
                resolver,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(SourceText.From("package MissingOwnerConsumer\nfunc Main() { }\n"))
            )
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        if marked {
            Assert.False(result.Success)
            let diagnostic = Assert.Single(
                result.Diagnostics,
                (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630"
            )
            Assert.Equal(0, diagnostic.Location.Span.Start)
            Assert.Contains(
                "one canonical fixed-array ABI owner is required",
                diagnostic.Message,
                StringComparison.Ordinal
            )
        } else {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
        }
    }

    @Theory
    @InlineData(true, false, "version")
    @InlineData(true, true, "version")
    @InlineData(true, false, "layout")
    @InlineData(true, true, "layout")
    @InlineData(true, false, "identical")
    @InlineData(false, false, "version")
    func RuntimeReferenceResolverHandlesConflictingAndIdenticalOwners(marked bool, conflictingFirst bool, kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let validDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "rt-valid")).FullName
        let secondDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "rt-second")).FullName
        let validOwner = Path.Combine(validDir, "Gsharp.Runtime.Values.dll")
        File.Copy(typeof(Slice[_]).Assembly.Location, validOwner)
        let secondOwner = Path.Combine(secondDir, "Gsharp.Runtime.Values.dll")
        if kind == "identical" {
            File.Copy(validOwner, secondOwner)
        } else {
            let expectedVersion = FixedArrayAbi.ExpectedOwnerVersion
            let otherVersion = if kind == "version" {
                Version(expectedVersion.Major, expectedVersion.Minor + 1, 0, 0)
            } else {
                expectedVersion
            }
            let layout = if kind == "layout" {
                "LayoutKind.Auto"
            } else {
                "LayoutKind.Sequential"
            }
            let built = CompileClient(fixture, `
using System.Reflection;
using System.Runtime.InteropServices;
[assembly: AssemblyVersion("` + otherVersion.ToString() + `")]
[assembly: AssemblyMetadata("GSharp.FixedArrayAbi", "1")]
namespace Gsharp.Values.FixedArrays.V1 {
    [StructLayout(` + layout + `)] public struct Empty<T> { }
    [StructLayout(` + layout + `)] public struct Leaf<T> { public T Item; }
    [StructLayout(` + layout + `)] public struct Branch<T,L,R> where L:struct where R:struct { public L Left; public R Right; }
}
`, "Gsharp.Runtime.Values")
            File.Move(built, secondOwner)
        }
        let claim = fixture.CompileCSharp(`
using System.Reflection;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
public class RuntimeClaim { }
`, "RuntimeClaim")
        let first = if conflictingFirst {
            secondOwner
        } else {
            validOwner
        }
        let second = if conflictingFirst {
            validOwner
        } else {
            secondOwner
        }
        let sourceFile = Path.Combine(fixture.Directory, "runtime-owner.gs")
        File.WriteAllText(sourceFile, "package RuntimeOwner\nfunc Main() { }\n")
        using let output = StringWriter()
        let stdout = Console.Out
        let stderr = Console.Error
        Console.SetOut(output)
        Console.SetError(output)
        var code int32 = -1
        try {
            code = GSharp
                .Compiler
                .Program
                .Main([]string{"/reference:" + first, "/reference:" + second, "/reference:" + claim, sourceFile})
        } finally {
            Console.SetOut(stdout)
            Console.SetError(stderr)
        }
        let diagnostics = output.ToString()
        if marked && kind != "identical" {
            Assert.NotEqual(0, code)
            Assert.Contains("runtime-owner.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData(true, "static-field", false)
    @InlineData(true, "static-field", true)
    @InlineData(true, "static-method", false)
    @InlineData(true, "static-method", true)
    @InlineData(true, "interface", false)
    @InlineData(true, "interface", true)
    @InlineData(true, "valid", false)
    @InlineData(true, "valid", true)
    @InlineData(false, "static-field", false)
    @InlineData(false, "static-field", true)
    func ForwardedCanonicalCarrierMembersAndRelationshipsAreValidated(
        marked bool,
        scenario string,
        referenceAssembly bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let expectedVersion = FixedArrayAbi.ExpectedOwnerVersion
        let leafExtra = switch scenario {
            case "static-field": "public static Branch<int,Empty<int>,Leaf<int>> Bad;"
            default: ""
        }
        let leafInterface = if scenario == "interface" {
            " : IParent<Branch<int,Empty<int>,Leaf<int>>>"
        } else {
            ""
        }
        let branchExtra = if scenario == "static-method" {
            "public static Branch<string,Leaf<string?>,Leaf<string?>> BadMethod() => default;"
        } else {
            ""
        }
        let parentInterface = if scenario == "interface" {
            "public interface IParent<T> { }"
        } else {
            ""
        }
        let ownerRef = Path.Combine(referenceDirectory, "Gsharp.Runtime.Values.dll")
        let owner = CompileClientWithReference(fixture, `
using System.Reflection;
using System.Runtime.InteropServices;
[assembly: AssemblyVersion("` + expectedVersion.ToString() + `")]
[assembly: AssemblyMetadata("GSharp.FixedArrayAbi", "1")]
namespace Gsharp.Values.FixedArrays.V1 {
    ` + parentInterface + `
    [StructLayout(LayoutKind.Sequential)] public struct Empty<T> { }
    [StructLayout(LayoutKind.Sequential)] public struct Leaf<T>` + leafInterface + ` { public T Item; ` + leafExtra + ` }
    [StructLayout(LayoutKind.Sequential)] public struct Branch<T,L,R> where L:struct where R:struct { public L Left; public R Right; ` + branchExtra + ` }
}
`, "Gsharp.Runtime.Values", ownerRef)
        let marker = if marked {
            "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
        } else {
            ""
        }
        let facadeRef = Path.Combine(referenceDirectory, "CarrierFacade.dll")
        let facade = CompileClientWithReference(fixture, `
using System.Reflection;
using System.Runtime.CompilerServices;
using Gsharp.Values.FixedArrays.V1;
` + marker + `
[assembly: TypeForwardedTo(typeof(Empty<>))]
[assembly: TypeForwardedTo(typeof(Leaf<>))]
[assembly: TypeForwardedTo(typeof(Branch<,,>))]
`, "CarrierFacade", facadeRef, owner)
        let importedOwner = if referenceAssembly {
            ownerRef
        } else {
            owner
        }
        let importedFacade = if referenceAssembly {
            facadeRef
        } else {
            facade
        }
        let outputDll = Path.Combine(fixture.Directory, "carrier-member-check.dll")
        let (code, diagnostics) = fixture.TryCompile(
            "package CarrierMemberCheck\nfunc Main() { }\n",
            "carrier-member-check",
            true,
            "/reference:" + importedOwner,
            "/reference:" + importedFacade
        )
        if marked && scenario != "valid" {
            Assert.NotEqual(0, code)
            Assert.False(File.Exists(outputDll))
            Assert.Contains("carrier-member-check.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
            Assert.True(File.Exists(outputDll))
            IlVerifier.Verify(owner)
            IlVerifier.Verify(ownerRef)
            IlVerifier.Verify(facade, []string{owner})
            IlVerifier.Verify(facadeRef, []string{ownerRef})
            IlVerifier.Verify(outputDll, []string{owner, facade})
        }
    }

    @Theory
    @InlineData(true, 256, false)
    @InlineData(true, 256, true)
    @InlineData(true, 255, false)
    @InlineData(true, 255, true)
    @InlineData(false, 256, false)
    func ForwardedNestedTypeDepthLimitFailsClosed(marked bool, depth int32, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let source = StringBuilder()
        for var i = 0; i <= depth; i++ {
            source.Append("public class N").Append(i).Append(" { ")
        }
        for var i = 0; i <= depth; i++ {
            source.Append("} ")
        }
        let targetRef = Path.Combine(referenceDirectory, "DeepTarget.dll")
        let target = fixture.CompileCSharpWithReference(source.ToString(), "DeepTarget", targetRef)
        let marker = if marked {
            "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
        } else {
            ""
        }
        let facadeRef = Path.Combine(referenceDirectory, "DeepFacade.dll")
        let facade = fixture.CompileCSharpWithReference(`
using System.Reflection;
using System.Runtime.CompilerServices;
` + marker + `
[assembly: TypeForwardedTo(typeof(N0))]
`, "DeepFacade", facadeRef, target)
        let importedTarget = if referenceAssembly {
            targetRef
        } else {
            target
        }
        let importedFacade = if referenceAssembly {
            facadeRef
        } else {
            facade
        }
        let outputDll = Path.Combine(fixture.Directory, "deep-forward.dll")
        let (code, diagnostics) = fixture.TryCompile(
            "package DeepForward\nfunc Main() { }\n",
            "deep-forward",
            true,
            "/reference:" + importedFacade,
            "/reference:" + importedTarget
        )
        if marked && depth >= 256 {
            Assert.NotEqual(0, code)
            Assert.False(File.Exists(outputDll))
            Assert.Contains("deep-forward.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("exceeds the metadata complexity limit", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
            Assert.True(File.Exists(outputDll))
        }
    }

    @Fact
    func RuntimeReferenceResolverPreservesNonValuesDuplicateException() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let firstDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "other-first")).FullName
        let secondDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "other-second")).FullName
        let firstLib = Path.Combine(firstDir, "NonValuesDup.dll")
        let secondLib = Path.Combine(secondDir, "NonValuesDup.dll")
        File.Move(
            CompileClient(fixture, "public static class A { public static int X => 1; }", "NonValuesDup"),
            firstLib
        )
        File.Move(
            CompileClient(fixture, "public static class A { public static int X => 2; }", "NonValuesDup"),
            secondLib
        )
        Assert.Throws[FileLoadException](() -> ReferenceResolver.WithRuntimeReferences([]string{firstLib, secondLib}))
        let sourceFile = Path.Combine(fixture.Directory, "non-values-dup.gs")
        File.WriteAllText(sourceFile, "package NonValuesDupConsumer\nfunc Main() { }\n")
        using let output = StringWriter()
        let stdout = Console.Out
        let stderr = Console.Error
        Console.SetOut(output)
        Console.SetError(output)
        var code int32 = -1
        try {
            code = GSharp
                .Compiler
                .Program
                .Main([]string{"/reference:" + firstLib, "/reference:" + secondLib, sourceFile})
        } finally {
            Console.SetOut(stdout)
            Console.SetError(stderr)
        }
        let diagnostics = output.ToString()
        Assert.NotEqual(0, code)
        Assert.Contains("GS9997", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func CyclicMarkedForwardersFailClosedWithoutStackOverflow(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        // Synthetic malformed-metadata fixture: mutual type-forwarding cycle (CycleA <-> CycleB).
        let cycleA = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "CycleA.dll"),
            "CycleA",
            "CycleB",
            "CycleNs",
            "Loop",
            marked
        )
        let cycleB = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "CycleB.dll"),
            "CycleB",
            "CycleA",
            "CycleNs",
            "Loop",
            marked
        )
        let sourceFile = Path.Combine(fixture.Directory, "cycle-forward.gs")
        File.WriteAllText(sourceFile, "package CycleForwardConsumer\nfunc Main() { }\n")
        let outputDll = Path.Combine(fixture.Directory, "cycle-forward.dll")
        let (code, diagnostics) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputDll,
                "/target:exe",
                "/targetframework:net10.0",
                "/reference:" + cycleA,
                "/reference:" + cycleB,
                sourceFile
            }
        )
        if marked {
            Assert.NotEqual(0, code)
            Assert.False(File.Exists(outputDll))
            Assert.Contains("cycle-forward.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("cyclic fixed-array type forwarder", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
            Assert.True(File.Exists(outputDll))
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func DeepMetadataForwardedHierarchyFailsClosedBeforeReflection(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        // Synthetic deep-metadata fixture: 4000 nested public TypeDefs forwarded from a facade.
        let deepTarget = EmitSyntheticDeepNestedAssembly(
            Path.Combine(fixture.Directory, "DeepMetaTarget.dll"),
            "DeepMetaTarget",
            "DeepNs",
            4000
        )
        let deepFacade = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "DeepMetaFacade.dll"),
            "DeepMetaFacade",
            "DeepMetaTarget",
            "DeepNs",
            "N0",
            marked
        )
        let sourceFile = Path.Combine(fixture.Directory, "deep-meta-forward.gs")
        File.WriteAllText(sourceFile, "package DeepMetaForwardConsumer\nfunc Main() { }\n")
        let outputDll = Path.Combine(fixture.Directory, "deep-meta-forward.dll")
        let (code, diagnostics) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputDll,
                "/target:exe",
                "/targetframework:net10.0",
                "/reference:" + deepFacade,
                "/reference:" + deepTarget,
                sourceFile
            }
        )
        if marked {
            Assert.NotEqual(0, code)
            Assert.False(File.Exists(outputDll))
            Assert.Contains("deep-meta-forward.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("exceeds the metadata complexity limit", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
            Assert.True(File.Exists(outputDll))
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func LongMarkedForwarderChainOverBudgetFailsClosed(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        // Synthetic deep-forwarder-chain fixture: 40 hops (Hop0 -> ... -> Hop39 -> HopEnd), exceeding 32-hop budget.
        let hopCount = 40
        let references = List[string]()
        let endDll = EmitSyntheticDeepNestedAssembly(
            Path.Combine(fixture.Directory, "HopEnd.dll"),
            "HopEnd",
            "ChainNs",
            0
        )
        references.Add("/reference:" + endDll)
        for var i = hopCount - 1; i >= 0; i-- {
            let name = "Hop" + i.ToString()
            let nextName = if i == hopCount - 1 {
                "HopEnd"
            } else {
                "Hop" + (i + 1).ToString()
            }
            let hopDll = EmitSyntheticForwarderAssembly(
                Path.Combine(fixture.Directory, name + ".dll"),
                name,
                nextName,
                "ChainNs",
                "N0",
                marked && i == 0
            )
            references.Add("/reference:" + hopDll)
        }
        let sourceFile = Path.Combine(fixture.Directory, "long-chain.gs")
        File.WriteAllText(sourceFile, "package LongChainConsumer\nfunc Main() { }\n")
        let outputDll = Path.Combine(fixture.Directory, "long-chain.dll")
        let args = List[string]{"/out:" + outputDll, "/target:exe", "/targetframework:net10.0"}
        args.AddRange(references)
        args.Add(sourceFile)
        let (code, diagnostics) = RunIsolatedCompilerChild(fixture.Directory, args.ToArray())
        if marked {
            Assert.NotEqual(0, code)
            Assert.False(File.Exists(outputDll))
            Assert.Contains("long-chain.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains(
                "type-forwarder chain exceeds the metadata complexity limit",
                diagnostics,
                StringComparison.Ordinal
            )
        } else {
            Assert.True(code == 0, diagnostics)
            Assert.True(File.Exists(outputDll))
        }
    }

    @Theory
    @InlineData(true, false)
    @InlineData(true, true)
    @InlineData(false, false)
    @InlineData(false, true)
    func MultiHopAcyclicMarkedForwarderChainIsValidated(valid bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let shape = if valid {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<string,Leaf<string?>,Leaf<string?>>"
        }
        let targetRef = Path.Combine(referenceDirectory, "HopTarget.dll")
        let target = fixture.CompileCSharpWithReference(`
using Gsharp.Values.FixedArrays.V1;
public static class HopApi {
    public static ` + shape + ` Value;
}
`, "HopTarget", targetRef)
        let middleRef = Path.Combine(referenceDirectory, "HopMiddle.dll")
        let middle = fixture.CompileCSharpWithReference(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(HopApi))]
`, "HopMiddle", middleRef, target)
        // Emit HopOuter pointing explicitly to HopMiddle (Roslyn short-circuits TypeForwardedTo directly to HopTarget),
        // exercising a genuine 2-hop forwarder chain (HopOuter -> HopMiddle -> HopTarget) across impl and ref outputs.
        let outer = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "HopOuter.dll"),
            "HopOuter",
            "HopMiddle",
            "",
            "HopApi",
            marked: true
        )
        let importedMiddle = if referenceAssembly {
            middleRef
        } else {
            middle
        }
        let importedTarget = if referenceAssembly {
            targetRef
        } else {
            target
        }
        let outputDll = Path.Combine(fixture.Directory, "multihop-consumer.dll")
        let (code, diagnostics) = fixture.TryCompile(
            "package MultiHopConsumer\nfunc Main() { }\n",
            "multihop-consumer",
            true,
            "/reference:" + outer,
            "/reference:" + importedMiddle,
            "/reference:" + importedTarget
        )
        if valid {
            Assert.True(code == 0, diagnostics)
            Assert.True(File.Exists(outputDll))
            IlVerifier.Verify(target)
            IlVerifier.Verify(targetRef)
            IlVerifier.Verify(middle, []string{target})
            IlVerifier.Verify(outputDll, []string{outer, middle, target})
        } else {
            Assert.NotEqual(0, code)
            Assert.False(File.Exists(outputDll))
            Assert.Contains("multihop-consumer.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("malformed", true)
    @InlineData("valid", true)
    @InlineData("malformed", false)
    func InMemoryMarkedFacadeIsValidatedViaRawMetadata(scenario string, marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let shape = if scenario == "valid" {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<int,Empty<int>,Leaf<int>>"
        }
        let targetPath = fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class InMemTargetApi {
    public static ` + shape + ` Value;
}
`, "InMemTarget")
        let facadePath = fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
[assembly: TypeForwardedTo(typeof(InMemTargetApi))]
`, "InMemFacade", targetPath)
        let targetBytes = File.ReadAllBytes(targetPath)
        let facadeBytes = File.ReadAllBytes(facadePath)
        let alc = AssemblyLoadContext("in-mem-facade-test", isCollectible: true)
        try {
            let loadedTarget = alc.LoadFromStream(MemoryStream(targetBytes, writable: false))
            let loadedFacade = alc.LoadFromStream(MemoryStream(facadeBytes, writable: false))
            Assert.True(string.IsNullOrEmpty(loadedFacade.Location))
            let snapshot = ReferenceResolver
                .CaptureHostAssemblies()
                .Append(loadedTarget)
                .Append(loadedFacade)
                .ToImmutableArray()
            using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
            let compilation = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree
                        .Parse(SourceText.From("package InMemConsumer\nfunc Main() { }\n"))
                )
            using let image = MemoryStream()
            let result = compilation.Emit(image)
            if marked && scenario == "malformed" {
                Assert.False(result.Success)
                let diagnostic = Assert.Single(
                    result.Diagnostics,
                    (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630"
                )
                Assert.Equal(0, diagnostic.Location.Span.Start)
                Assert.Contains("noncanonical", diagnostic.Message, StringComparison.Ordinal)
            } else {
                Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            }
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func MarkedFacadeWithoutRawMetadataFailsClosed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let targetPath = fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class NoMetaTargetApi {
    public static Branch<int,Empty<int>,Leaf<int>> Value;
}
`, "NoMetaTarget")
        let facadePath = fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(NoMetaTargetApi))]
`, "NoMetaFacade", targetPath)
        using let original = ReferenceResolver.WithReferences([]string{facadePath, targetPath})
        let innerFacade = original.Assemblies.Single((item Assembly) -> item.GetName().Name == "NoMetaFacade")
        let wrapped = NoRawMetadataFacadeAssembly(innerFacade)
        let snapshot = ReferenceResolver.CaptureHostAssemblies().Append(wrapped).ToImmutableArray()
        using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
        let compilation = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(
                resolver,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(SourceText.From("package NoMetaConsumer\nfunc Main() { }\n"))
            )
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        Assert.False(result.Success)
        let diagnostic = Assert.Single(
            result.Diagnostics,
            (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630"
        )
        Assert.Equal(0, diagnostic.Location.Span.Start)
        Assert.Contains("metadata image is unavailable", diagnostic.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false, true)
    @InlineData(true, true)
    @InlineData(false, false)
    func RuntimeResolverForwarderPreservesTargetLoadContextAndVersion(explicitValid bool, marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let v1Dir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "host-v1")).FullName
        let v2Dir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "explicit-v2")).FullName
        let v1Shape = if explicitValid {
            "Branch<int,Empty<int>,Leaf<int>>"
        } else {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        }
        let v2Shape = if explicitValid {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<int,Empty<int>,Leaf<int>>"
        }
        let v1Path = Path.Combine(v1Dir, "VersionedTarget.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class VersionedApi {
    public static ` + v1Shape + ` Value;
}
`, "VersionedTarget"), v1Path)
        let v2Path = Path.Combine(v2Dir, "VersionedTarget.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("2.0.0.0")]
public static class VersionedApi {
    public static ` + v2Shape + ` Value;
}
`, "VersionedTarget"), v2Path)
        let facadePath = Path.Combine(v2Dir, "VersionedFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
` + (
                        if marked {
                            "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                        } else {
                            ""
                        }
                    ) + `
[assembly: TypeForwardedTo(typeof(VersionedApi))]
`, "VersionedFacade", v2Path), facadePath)
        let (success, fixedDiagnostics, allDiagnostics, hostAlcRef) = RunWithCollectibleHostPathAssembly(
            "host-v1-context",
            v1Path,
            []string{facadePath, v2Path},
            "VersionedConsumer"
        )
        AssertCollectibleContextUnloaded(hostAlcRef)
        if marked && !explicitValid {
            Assert.False(success)
            let diagnostic = Assert.Single(fixedDiagnostics)
            Assert.Equal(0, diagnostic.SpanStart)
            Assert.Contains("noncanonical", diagnostic.Message, StringComparison.Ordinal)
        } else {
            Assert.True(success, allDiagnostics)
        }
    }

    @Theory
    @InlineData("valid", true)
    @InlineData("malformed", true)
    @InlineData("missing", true)
    @InlineData("malformed", false)
    func RuntimeDriverProbesUnloadedForwarderTargetBesideFacade(scenario string, marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let besideDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "beside")).FullName
        let shape = if scenario == "valid" {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<int,Empty<int>,Leaf<int>>"
        }
        let targetPath = Path.Combine(besideDir, "BesideTarget.dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class BesideApi {
    public static ` + shape + ` Value;
}
namespace BesideNs {
    public static class BesideNamespacedApi {
        public static ` + shape + ` Value;
    }
}
`, "BesideTarget"), targetPath)
        let facadePath = Path.Combine(besideDir, "BesideFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
` + (
                        if marked {
                            "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                        } else {
                            ""
                        }
                    ) + `
[assembly: TypeForwardedTo(typeof(BesideApi))]
[assembly: TypeForwardedTo(typeof(BesideNs.BesideNamespacedApi))]
`, "BesideFacade", targetPath), facadePath)
        if scenario == "missing" {
            File.Delete(targetPath)
        }
        if scenario == "valid" {
            using let besideResolver = ReferenceResolver.WithRuntimeReferences(
                []string{facadePath},
                ReferenceResolver.CaptureHostAssemblies()
            )
            Assert.True(besideResolver.TryResolveType("BesideApi", out var resolvedGlobal))
            Assert.Equal("BesideApi", resolvedGlobal.FullName)
            Assert.True(besideResolver.TryResolveType("BesideNs.BesideNamespacedApi", out var resolvedNamespaced))
            Assert.Equal("BesideNs.BesideNamespacedApi", resolvedNamespaced.FullName)
        }
        let sourceFile = Path.Combine(fixture.Directory, "beside-consumer.gs")
        let consumerSource = if scenario == "valid" {
            "package BesideConsumer\nimport BesideNs\nfunc Touch() {\n    let _ = BesideNamespacedApi.Value\n}\nfunc Main() { }\n"
        } else {
            "package BesideConsumer\nfunc Main() { }\n"
        }
        File.WriteAllText(sourceFile, consumerSource)
        using let output = StringWriter()
        let stdout = Console.Out
        let stderr = Console.Error
        Console.SetOut(output)
        Console.SetError(output)
        var code int32 = -1
        try {
            // Pass ONLY the facade to gsc in no-/out: mode; BesideTarget.dll sits beside it unloaded.
            code = GSharp.Compiler.Program.Main([]string{"/reference:" + facadePath, sourceFile})
        } finally {
            Console.SetOut(stdout)
            Console.SetError(stderr)
        }
        let diagnostics = output.ToString()
        if marked && scenario != "valid" {
            Assert.NotEqual(0, code)
            Assert.Contains("beside-consumer.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            let expectedFragment = if scenario == "missing" {
                "unresolved"
            } else {
                "noncanonical"
            }
            Assert.Contains(expectedFragment, diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData("downgrade-loaded")
    @InlineData("downgrade-probed")
    @InlineData("rollforward-loaded")
    @InlineData("rollforward-probed")
    func RuntimeResolverRejectsIncompatibleVersionDowngradeAndAllowsRollForward(scenario string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let v1Dir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ver-v1")).FullName
        let v2Dir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ver-v2")).FullName
        let v3Dir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ver-v3")).FullName
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ver-probe")).FullName
        let v1Path = Path.Combine(v1Dir, "DowngradeTarget.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class DowngradeApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "DowngradeTarget"), v1Path)
        let v2Path = Path.Combine(v2Dir, "DowngradeTarget.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("2.0.0.0")]
public static class DowngradeApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "DowngradeTarget"), v2Path)
        let v3Path = Path.Combine(v3Dir, "DowngradeTarget.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("3.0.0.0")]
public static class DowngradeApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "DowngradeTarget"), v3Path)
        let facadePath = Path.Combine(probeDir, "DowngradeFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(DowngradeApi))]
`, "DowngradeFacade", v2Path), facadePath)
        let isProbed = scenario == "downgrade-probed" || scenario == "rollforward-probed"
        let isRollForward = scenario == "rollforward-loaded" || scenario == "rollforward-probed"
        let targetSourcePath = if isRollForward {
            v3Path
        } else {
            v1Path
        }
        if isProbed {
            File.Copy(targetSourcePath, Path.Combine(probeDir, "DowngradeTarget.dll"))
        }
        let explicitRefs = if isProbed {
            []string{facadePath}
        } else {
            []string{facadePath, targetSourcePath}
        }
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            explicitRefs,
            ReferenceResolver.CaptureHostAssemblies()
        )
        let compilation = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(
                resolver,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(SourceText.From("package DowngradeConsumer\nfunc Main() { }\n"))
            )
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        if isRollForward {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            // Verify the loader itself genuinely resolves the rolled-forward type through the facade.
            let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == "DowngradeFacade")
            let resolvedType = facade.GetType("DowngradeApi", throwOnError: true)
            Assert.NotNull(resolvedType)
            Assert.Equal(Version(3, 0, 0, 0), resolvedType!!.Assembly.GetName().Version)
        } else {
            Assert.False(result.Success)
            let diagnostic = Assert.Single(
                result.Diagnostics,
                (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630"
            )
            Assert.Equal(0, diagnostic.Location.Span.Start)
            Assert.Contains("unresolved", diagnostic.Message, StringComparison.Ordinal)
        }
    }

    @Fact
    func RuntimeResolverRejectsTargetOnlyInUnrelatedCollectibleContext() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let v2Dir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "unrelated-v2")).FullName
        let facadeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "unrelated-facade")).FullName
        let v2Path = Path.Combine(v2Dir, "UnrelatedTarget.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("2.0.0.0")]
public static class UnrelatedApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "UnrelatedTarget"), v2Path)
        let facadePath = Path.Combine(facadeDir, "UnrelatedFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(UnrelatedApi))]
`, "UnrelatedFacade", v2Path), facadePath)
        let (success, fixedDiagnostics, _, hostAlcRef) = RunWithCollectibleHostPathAssembly(
            "unrelated-collectible-alc",
            v2Path,
            []string{facadePath},
            "UnrelatedCollectibleConsumer"
        )
        AssertCollectibleContextUnloaded(hostAlcRef)
        Assert.False(success)
        let diagnostic = Assert.Single(fixedDiagnostics)
        Assert.Equal(0, diagnostic.SpanStart)
        Assert.Contains("unresolved", diagnostic.Message, StringComparison.Ordinal)
    }

    @Fact
    func CustomLoadContextUnloadedMalformedTargetIsNotHiddenByCleanDefaultCopy() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "CustomShadowTarget_" + tag
        let facadeName = "CustomShadowFacade_" + tag
        let cleanDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "custom-clean")).FullName
        let badDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "custom-bad")).FullName
        let cleanTargetPath = Path.Combine(cleanDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class CustomShadowApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), cleanTargetPath)
        let badTargetPath = Path.Combine(badDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class CustomShadowApi {
    public static Branch<int,Empty<int>,Leaf<int>> Value;
}
`, targetName), badTargetPath)
        let facadePath = Path.Combine(badDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(CustomShadowApi))]
`, facadeName, badTargetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var cleanDefault = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
var valuesOwner = typeof(Gsharp.Values.Slice<int>).Assembly;
if (cleanDefault == null || valuesOwner == null) {
    Console.Error.WriteLine("failed to load Default copy");
    return 2;
}
var badBytes = File.ReadAllBytes(args[1]);
var facadeBytes = File.ReadAllBytes(args[2]);
var customAlc = new CustomTargetAlc(args[3], badBytes);
try {
    var loadedFacade = customAlc.LoadFromStream(new MemoryStream(facadeBytes, writable: false));
    var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(loadedFacade).ToImmutableArray();
    using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
    // Verify TryResolveForwarderTarget honors customAlc.Load BEFORE any reflection scan runs.
    var coreAsm = typeof(ReferenceResolver).Assembly;
    var identityType = coreAsm.GetType("GSharp.Core.CodeAnalysis.Symbols.AssemblyIdentity", throwOnError: true)!;
    var targetId = Activator.CreateInstance(
        identityType,
        BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
        null,
        new object[] { args[3], new Version(1, 0, 0, 0), string.Empty, ImmutableArray<byte>.Empty },
        null
    )!;
    var tryResolve = typeof(ReferenceResolver).GetMethod(
        "TryResolveForwarderTarget",
        BindingFlags.Instance | BindingFlags.NonPublic
    )!;
    var invokeArgs = new object?[] { loadedFacade, targetId, null, false };
    var ok = (bool)tryResolve.Invoke(resolver, invokeArgs)!;
    var resolvedTarget = invokeArgs[2];
    if (!ok || resolvedTarget == null) {
        Console.Error.WriteLine("preflight resolve returned false");
        return 3;
    }
    var loadedAsm = (Assembly?)resolvedTarget.GetType()
        .GetProperty("LoadedAssembly", BindingFlags.Instance | BindingFlags.NonPublic)!
        .GetValue(resolvedTarget);
    if (ReferenceEquals(loadedAsm, cleanDefault)) {
        Console.WriteLine("SHADOWED_BY_DEFAULT");
        return 4;
    }
    if (customAlc.LoadCalls == 0) {
        Console.WriteLine("CUSTOM_LOAD_SKIPPED");
        return 5;
    }
    var compilation = new Compilation(
        resolver,
        SyntaxTree.Parse(SourceText.From("package CustomShadowConsumer\nfunc Main() { }\n"))
    );
    using var image = new MemoryStream();
    var result = compilation.Emit(image);
    if (result.Success) {
        Console.WriteLine("SUCCESS");
        return 0;
    }
    foreach (var diagnostic in result.Diagnostics) {
        Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
    }
    return 1;
} finally {
    customAlc.Unload();
}

sealed class CustomTargetAlc : AssemblyLoadContext {
    private readonly string targetName;
    private readonly byte[] targetBytes;
    public int LoadCalls;

    public CustomTargetAlc(string targetName, byte[] targetBytes) : base("custom-shadow-alc", isCollectible: true) {
        this.targetName = targetName;
        this.targetBytes = targetBytes;
    }

    protected override Assembly? Load(AssemblyName assemblyName) {
        if (string.Equals(assemblyName.Name, targetName, StringComparison.OrdinalIgnoreCase)) {
            LoadCalls++;
            return LoadFromStream(new MemoryStream(targetBytes, writable: false));
        }
        return null;
    }
}
`, "CustomShadowChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{cleanTargetPath, badTargetPath, facadePath, targetName}
        )
        let lines = output.ReplaceLineEndings("\n").Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(1, exitCode)
        let diagnosticLine = Assert.Single(
            lines,
            (line string) -> line.StartsWith("DIAG:GS0630:", StringComparison.Ordinal)
        )
        Assert.StartsWith("DIAG:GS0630:0:", diagnosticLine, StringComparison.Ordinal)
        Assert.Contains("noncanonical", diagnosticLine, StringComparison.Ordinal)
    }

    @Fact
    func CustomLoadContextUnloadedValidTargetResolvesViaCustomLoadOverride() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "CustomOnlyTarget_" + tag
        let facadeName = "CustomOnlyFacade_" + tag
        let targetPath = fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class CustomOnlyApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName)
        let facadePath = fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(CustomOnlyApi))]
`, facadeName, targetPath)
        let targetBytes = File.ReadAllBytes(targetPath)
        let facadeBytes = File.ReadAllBytes(facadePath)
        let customAlc = CustomOnDemandTargetLoadContext(targetName, targetBytes)
        try {
            let loadedFacade = customAlc.LoadFromStream(MemoryStream(facadeBytes, writable: false))
            let snapshot = ReferenceResolver.CaptureHostAssemblies().Append(loadedFacade).ToImmutableArray()
            using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
            Assert.Equal(0, customAlc.LoadCalls)
            let targetId = GSharp
                .Core
                .CodeAnalysis
                .Symbols
                .AssemblyIdentity(targetName, Version(1, 0, 0, 0), string.Empty, ImmutableArray[uint8].Empty)
            Assert.True(
                resolver.TryResolveForwarderTarget(loadedFacade, targetId, out var resolved, out var missingImage)
            )
            Assert.False(missingImage)
            Assert.NotNull(resolved.LoadedAssembly)
            Assert.Same(customAlc, AssemblyLoadContext.GetLoadContext(resolved.LoadedAssembly!!))
            Assert.True(customAlc.LoadCalls > 0)
            let compilation = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree
                        .Parse(SourceText.From("package CustomOnlyConsumer\nfunc Main() { }\n"))
                )
            using let image = MemoryStream()
            let result = compilation.Emit(image)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
        } finally {
            customAlc.Unload()
        }
    }

    @Fact
    func CyclicCanonicalOwnerForwarderFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let ownerVersion = FixedArrayAbi.ExpectedOwnerVersion
        let ownerPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "Gsharp.Runtime.Values.dll"),
            "Gsharp.Runtime.Values",
            "CyclicOwnerLoopB",
            "Gsharp.Values.FixedArrays.V1",
            "Empty`1",
            marked: true,
            assemblyVersion: ownerVersion,
            ownerMarked: true
        )
        let loopBPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "CyclicOwnerLoopB.dll"),
            "CyclicOwnerLoopB",
            "Gsharp.Runtime.Values",
            "Gsharp.Values.FixedArrays.V1",
            "Empty`1",
            marked: false,
            targetVersion: ownerVersion
        )
        let sourcePath = Path.Combine(fixture.Directory, "cyclic-owner-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "cyclic-owner-consumer.dll")
        File.WriteAllText(sourcePath, "package CyclicOwnerConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + ownerPath, "/reference:" + loopBPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("cyclic", output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedFacadeFieldTypeCycleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cycleAPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "FieldCycleA.dll"),
            "FieldCycleA",
            "FieldCycleB",
            "",
            "LoopFieldType",
            marked: false
        )
        let cycleBPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "FieldCycleB.dll"),
            "FieldCycleB",
            "FieldCycleA",
            "",
            "LoopFieldType",
            marked: false
        )
        let targetPath = EmitSyntheticFieldTypeRefAssembly(
            Path.Combine(fixture.Directory, "FieldCycleTarget.dll"),
            "FieldCycleTarget",
            "FieldCycleApi",
            "FieldCycleA",
            "LoopFieldType"
        )
        let facadePath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "FieldCycleFacade.dll"),
            "FieldCycleFacade",
            "FieldCycleTarget",
            "",
            "FieldCycleApi",
            marked: true
        )
        let sourcePath = Path.Combine(fixture.Directory, "field-cycle-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "field-cycle-consumer.dll")
        File.WriteAllText(sourcePath, "package FieldCycleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputPath,
                "/reference:" + facadePath,
                "/reference:" + targetPath,
                "/reference:" + cycleAPath,
                "/reference:" + cycleBPath,
                sourcePath
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("cyclic", output, StringComparison.Ordinal)
    }

    @Fact
    func CanonicalOwnerCarrierFieldCycleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cycleAPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "OwnerCycleA.dll"),
            "OwnerCycleA",
            "OwnerCycleB",
            "",
            "LoopCarrierType",
            marked: false
        )
        let cycleBPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "OwnerCycleB.dll"),
            "OwnerCycleB",
            "OwnerCycleA",
            "",
            "LoopCarrierType",
            marked: false
        )
        let ownerPath = EmitSyntheticOwnerWithCyclicCarrierFieldAssembly(
            Path.Combine(fixture.Directory, "Gsharp.Runtime.Values.dll"),
            FixedArrayAbi.ExpectedOwnerVersion,
            "OwnerCycleA",
            "LoopCarrierType"
        )
        let secondMarkedPath = fixture.CompileCSharp(`
[assembly: System.Reflection.AssemblyMetadata("GSharp.FixedArrays", "1")]
public static class SecondMarkedConsumer { }
`, "SecondMarkedOwnerCycleConsumer")
        let sourcePath = Path.Combine(fixture.Directory, "owner-field-cycle-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "owner-field-cycle-consumer.dll")
        File.WriteAllText(sourcePath, "package OwnerFieldCycleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputPath,
                "/reference:" + ownerPath,
                "/reference:" + secondMarkedPath,
                "/reference:" + cycleAPath,
                "/reference:" + cycleBPath,
                sourcePath
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("SecondMarkedOwnerCycleConsumer", output, StringComparison.Ordinal)
        Assert.Contains("cyclic", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func MarkedAssemblyCyclicTypeSpecModifierFailsClosedBeforeReflection(accessMalformedMember bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = EmitSyntheticTypeSpecCycleAssembly(
            Path.Combine(fixture.Directory, "MarkedTypeSpecCycle.dll"),
            "MarkedTypeSpecCycle"
        )
        let sourcePath = Path.Combine(fixture.Directory, "typespec-cycle-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "typespec-cycle-consumer.dll")
        let source = if accessMalformedMember {
            "package TypeSpecCycleConsumer\nimport TypeSpecCycleNs\nfunc Main() {\n    var x = TypeSpecCycleApi.Bad\n    Console.WriteLine(x)\n}\n"
        } else {
            "package TypeSpecCycleConsumer\nfunc Main() { }\n"
        }
        File.WriteAllText(sourcePath, source)
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.True(exitCode == 1, "exit=" + exitCode.ToString() + "\n" + output)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("MarkedTypeSpecCycle", output, StringComparison.Ordinal)
        if accessMalformedMember {
            Assert.DoesNotContain("GS01", output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func MarkedAssemblyNestedTaggedObjectNullableAttributeFailsClosedBeforeReflection(useTypeSpecParent bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let suffix = if useTypeSpecParent {
            "TypeSpec"
        } else {
            "MethodDef"
        }
        let markedPath = EmitSyntheticNestedObjectNullableAttributeAssembly(
            Path.Combine(fixture.Directory, "MarkedNestedNullableAttr_" + suffix + ".dll"),
            "MarkedNestedNullableAttr_" + suffix,
            useTypeSpecParent
        )
        let sourcePath = Path.Combine(fixture.Directory, "nested-nullable-attr-" + suffix + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "nested-nullable-attr-" + suffix + ".dll")
        File.WriteAllText(sourcePath, "package NestedNullableAttrConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("MarkedNestedNullableAttr_" + suffix, output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblyMalformedDecimalConstantAttributeFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = EmitSyntheticNestedObjectDecimalConstantAttributeAssembly(
            Path.Combine(fixture.Directory, "MarkedNestedDecimalAttr.dll"),
            "MarkedNestedDecimalAttr"
        )
        let sourcePath = Path.Combine(fixture.Directory, "nested-decimal-attr.gs")
        let outputPath = Path.Combine(fixture.Directory, "nested-decimal-attr.dll")
        File.WriteAllText(sourcePath, "package NestedDecimalAttrConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("MarkedNestedDecimalAttr", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("NotNullWhenAttribute")
    @InlineData("MemberNotNullAttribute")
    @InlineData("NotNullIfNotNullAttribute")
    func MarkedAssemblyMalformedFlowAttributeFailsClosedBeforeReflection(attributeName string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "MarkedMalformedFlow_" + attributeName
        let markedPath = EmitSyntheticNestedObjectFlowAttributeAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            attributeName
        )
        let sourcePath = Path.Combine(fixture.Directory, "malformed-flow-" + attributeName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "malformed-flow-" + attributeName + ".dll")
        File.WriteAllText(
            sourcePath,
            "package MalformedFlowConsumer\nfunc Main() {\n    var v object? = nil\n    if MalformedFlowApi.TryGet(out v) {\n        let _ = v\n    }\n}\n"
        )
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblyValidFlowAttributesCompileCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = fixture.CompileCSharp(`
using System.Diagnostics.CodeAnalysis;
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace ValidFlowNs {
    public class ValidFlowApi {
        public string? Text;
        public static bool TryGet([NotNullWhen(true)] out string? value) { value = "ok"; return true; }
        public static bool TryMiss([MaybeNullWhen(false)] out string value) { value = "ok"; return true; }
        [MemberNotNull(nameof(Text))]
        public void InitText() { Text = "ok"; }
        [MemberNotNullWhen(true, new[] { nameof(Text) })]
        public bool HasText() => Text != null;
        [return: NotNullIfNotNull("input")]
        public static string? Echo(string? input) => input;
    }
}
`, "ValidFlowMarked")
        let sourcePath = Path.Combine(fixture.Directory, "valid-flow.gs")
        let outputPath = Path.Combine(fixture.Directory, "valid-flow.dll")
        File.WriteAllText(
            sourcePath,
            "package ValidFlowConsumer\nimport ValidFlowNs\nfunc Main() {\n    if ValidFlowApi.TryGet(out var s) {\n        let _ = ValidFlowApi.Echo(s)\n    }\n}\n"
        )
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func MarkedAssemblyClosureTemplateVisitBudgetEnforcedWhileGroundTemplatesMemoize(groundTemplate bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if groundTemplate {
            "SharedGroundTemplate2500"
        } else {
            "SharedVarTemplate2500"
        }
        let markedPath = EmitSyntheticSharedTemplate2500RootsAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            groundTemplate
        )
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package SharedTemplate2500Consumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        if groundTemplate {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("szarray-chain")
    @InlineData("huge-param-count")
    func MarkedAssemblyMemberRefCtorMaliciousSignatureFailsClosedBeforeReflection(scenario string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "MarkedMaliciousMemberRefCtor_" + scenario.Replace("-", "_")
        let markedPath = EmitSyntheticMaliciousMemberRefCtorAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            scenario
        )
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package MaliciousMemberRefCtorConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblyEnumAndFlatByteArrayCustomAttributeCompilesCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = fixture.CompileCSharp(`
using System;
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace FlatEnumAttrNs {
    public enum SampleKind : byte { First = 1, Second = 2 }
    public enum WideKind : long { Big = 42 }
    [AttributeUsage(AttributeTargets.All)]
    public sealed class FlatPayloadAttribute : Attribute {
        public FlatPayloadAttribute(SampleKind kind, AttributeTargets targets, byte[] payload, object? boxed = null) { }
        public WideKind NamedWide { get; set; }
        public byte[]? NamedBytes { get; set; }
    }
    [FlatPayload(
        SampleKind.First,
        AttributeTargets.Class,
        new byte[] {
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51
        },
        new object[] {
            SampleKind.Second,
            new byte[] {
                0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
                0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
                0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
                0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
                0x1D, 0x51
            }
        },
        NamedWide = WideKind.Big,
        NamedBytes = new byte[] {
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51, 0x1D, 0x51,
            0x1D, 0x51
        }
    )]
    public static class FlatPayloadApi {
        public static int GetValue() => 7;
    }
}
`, "MarkedFlatEnumPayload")
        let sourcePath = Path.Combine(fixture.Directory, "flat-enum-payload.gs")
        let outputPath = Path.Combine(fixture.Directory, "flat-enum-payload.dll")
        File.WriteAllText(
            sourcePath,
            "package FlatEnumPayloadConsumer\nimport FlatEnumAttrNs\nfunc Main() {\n    let _ = FlatPayloadApi.GetValue()\n}\n"
        )
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Fact
    func MarkedAssemblyEnumThenNestedObjectCustomAttributeFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "MarkedEnumThenNestedObj"
        let markedPath = EmitSyntheticEnumThenNestedObjectAttributeAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName
        )
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package EnumThenNestedObjConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func MarkedAssemblyLinearGenericDepthGrowthFailsClosedBeforeReflection(exceedDepth bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if exceedDepth {
            "MarkedLinearDepthOver"
        } else {
            "MarkedLinearDepthWithin"
        }
        let markedPath = EmitSyntheticLinearGenericDepthAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            if exceedDepth {
                64
            } else {
                4
            },
            if exceedDepth {
                200
            } else {
                20
            }
        )
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package LinearDepthConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        if exceedDepth {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
            Assert.Contains("fixed-array generic inheritance exceeds", output, StringComparison.Ordinal)
            Assert.Contains(asmName, output, StringComparison.Ordinal)
        } else {
            Assert.True(exitCode == 0, output)
        }
    }

    @Theory
    @InlineData(2, true)
    @InlineData(0, false)
    @InlineData(33, false)
    @InlineData(0x1FFFFFFF, false)
    func MarkedAssemblyArrayRankBoundsEnforcedBeforeReflection(rank int32, expectSuccess bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "MarkedArrayRank_" + rank.ToString()
        let markedPath = EmitSyntheticArrayRankAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            rank
        )
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package ArrayRankConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        if expectSuccess {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
            Assert.Contains("invalid array rank", output, StringComparison.Ordinal)
        }
    }

    @Fact
    func MarkedAssemblyBoxedTypeAttributeForwarderCycleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cycleAPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "UnmarkedBoxedCycleA.dll"),
            "UnmarkedBoxedCycleA",
            "UnmarkedBoxedCycleB",
            "",
            "BoxedCycleApi",
            false
        )
        let cycleBPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "UnmarkedBoxedCycleB.dll"),
            "UnmarkedBoxedCycleB",
            "UnmarkedBoxedCycleA",
            "",
            "BoxedCycleApi",
            false
        )
        let markedPath = EmitSyntheticBoxedTypeCycleAttributeAssembly(
            Path.Combine(fixture.Directory, "MarkedBoxedTypeCycleHost.dll"),
            "MarkedBoxedTypeCycleHost",
            "BoxedCycleApi, UnmarkedBoxedCycleA, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null"
        )
        let sourcePath = Path.Combine(fixture.Directory, "boxed-type-cycle.gs")
        let outputPath = Path.Combine(fixture.Directory, "boxed-type-cycle.out.dll")
        File.WriteAllText(
            sourcePath,
            "package BoxedTypeCycleConsumer\nfunc Main() {\n    var v object? = nil\n    if BoxedTypeCycleApi.TryGet(out v) {\n        let _ = v\n    }\n}\n"
        )
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputPath,
                "/reference:" + markedPath,
                "/reference:" + cycleAPath,
                "/reference:" + cycleBPath,
                sourcePath
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("cyclic fixed-array type forwarder", output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblyValidSerializedTypeAttributesCompileCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = fixture.CompileCSharp(`
using System;
using System.Collections.Generic;
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace ValidTypeAttrNs {
    [AttributeUsage(AttributeTargets.All)]
    public sealed class TypeCarrierAttribute : Attribute {
        public TypeCarrierAttribute(Type single, Type multi, Type?[] types, object? boxed = null) { }
        public Type? NamedType { get; set; }
        public Type?[]? NamedTypes { get; set; }
    }
    [TypeCarrier(
        typeof(string),
        typeof(int[,]),
        new[] { typeof(List<int>), null },
        typeof(Uri),
        NamedType = typeof(Guid),
        NamedTypes = new[] { typeof(DateTime), null }
    )]
    public static class ValidTypeAttrApi {
        public static int Ping() => 1;
    }
}
`, "MarkedValidSerializedTypes")
        let sourcePath = Path.Combine(fixture.Directory, "valid-serialized-types.gs")
        let outputPath = Path.Combine(fixture.Directory, "valid-serialized-types.out.dll")
        File.WriteAllText(
            sourcePath,
            "package ValidTypeAttrConsumer\nimport ValidTypeAttrNs\nfunc Main() {\n    let _ = ValidTypeAttrApi.Ping()\n}\n"
        )
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    private func EmitSyntheticBoxedTypeCycleAttributeAssembly(
        outputPath string,
        assemblyName string,
        serializedTypeName string,
        isBoxedEnum bool = false
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let flowCtorSig = BlobBuilder()
        BlobEncoder(flowCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let flowCtorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(flowCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Diagnostics.CodeAnalysis"),
            metadata.GetOrAddString("NotNullWhenAttribute"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            flowCtorHandle
        )
        let paramHandle = metadata.AddParameter(ParameterAttributes.Out, metadata.GetOrAddString("value"), 1)
        let methodSig = BlobBuilder()
        BlobEncoder(methodSig)
            .MethodSignature(isInstanceMethod: false)
            .Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Type().Boolean(),
                (p ParametersEncoder) -> p.AddParameter().Type(isByRef: true).Object()
            )
        let methodHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("TryGet"),
            metadata.GetOrAddBlob(methodSig),
            -1,
            paramHandle
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("BoxedTypeCycleApi"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            methodHandle
        )
        let boxedTypeBlob = BlobBuilder()
        boxedTypeBlob.WriteUInt16(1)
        if isBoxedEnum {
            boxedTypeBlob.WriteByte(0x55)
            boxedTypeBlob.WriteSerializedString(serializedTypeName)
            boxedTypeBlob.WriteInt32(1)
        } else {
            boxedTypeBlob.WriteByte(0x50)
            boxedTypeBlob.WriteSerializedString(serializedTypeName)
        }
        boxedTypeBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(paramHandle, flowCtorHandle, metadata.GetOrAddBlob(boxedTypeBlob))
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticNestedObjectFlowAttributeAssembly(
        outputPath string,
        assemblyName string,
        attributeName string
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let flowCtorSig = BlobBuilder()
        BlobEncoder(flowCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let flowCtorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(flowCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Diagnostics.CodeAnalysis"),
            metadata.GetOrAddString(attributeName),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            flowCtorHandle
        )
        let paramHandle = metadata.AddParameter(ParameterAttributes.Out, metadata.GetOrAddString("value"), 1)
        let methodSig = BlobBuilder()
        BlobEncoder(methodSig)
            .MethodSignature(isInstanceMethod: false)
            .Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Type().Boolean(),
                (p ParametersEncoder) -> p.AddParameter().Type(isByRef: true).Object()
            )
        let methodHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("TryGet"),
            metadata.GetOrAddBlob(methodSig),
            -1,
            paramHandle
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("MalformedFlowApi"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            methodHandle
        )
        let deepBlob = BlobBuilder()
        deepBlob.WriteUInt16(1)
        for var i = 0; i < 50000; i++ {
            deepBlob.WriteByte(0x1D)
            deepBlob.WriteByte(0x51)
            deepBlob.WriteInt32(1)
        }
        deepBlob.WriteByte(0x08)
        deepBlob.WriteInt32(0)
        deepBlob.WriteUInt16(0)
        let targetHandle EntityHandle = if attributeName == "NotNullWhenAttribute" {
            paramHandle
        } else {
            methodHandle
        }
        metadata.AddCustomAttribute(targetHandle, flowCtorHandle, metadata.GetOrAddBlob(deepBlob))
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticMaliciousMemberRefCtorAssembly(
        outputPath string,
        assemblyName string,
        scenario string
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let apiType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("MaliciousMemberRefHost"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let bogusAttrRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("ObsoleteAttribute")
        )
        let badCtorSig = BlobBuilder()
        badCtorSig.WriteByte(0x20)
        if scenario == "szarray-chain" {
            badCtorSig.WriteCompressedInteger(1)
            badCtorSig.WriteByte(0x01)
            for var i = 0; i < 65536; i++ {
                badCtorSig.WriteByte(0x1D)
            }
            badCtorSig.WriteByte(0x08)
        } else {
            badCtorSig.WriteCompressedInteger(0x1FFFFFFF)
            badCtorSig.WriteByte(0x01)
        }
        let badCtorRef = metadata.AddMemberReference(
            bogusAttrRef,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(badCtorSig)
        )
        let payload = BlobBuilder()
        payload.WriteUInt16(1)
        payload.WriteUInt16(0)
        metadata.AddCustomAttribute(apiType, badCtorRef, metadata.GetOrAddBlob(payload))
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticEnumThenNestedObjectAttributeAssembly(outputPath string, assemblyName string) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let enumRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let enumFieldSig = BlobBuilder()
        enumFieldSig.WriteByte(0x06)
        enumFieldSig.WriteByte(0x0A)
        let enumValueField = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob(enumFieldSig)
        )
        let wideEnumType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("WideKind"),
            enumRef,
            enumValueField,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let ctorSig = BlobBuilder()
        ctorSig.WriteByte(0x20)
        ctorSig.WriteCompressedInteger(2)
        ctorSig.WriteByte(0x01)
        ctorSig.WriteByte(0x11)
        ctorSig.WriteCompressedInteger(MetadataTokens.GetRowNumber(wideEnumType) << 2)
        ctorSig.WriteByte(0x1C)
        let attrCtorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("EnumObjectAttr"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(2),
            attrCtorHandle
        )
        let apiType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("EnumObjectHost"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(2),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let deepBlob = BlobBuilder()
        deepBlob.WriteUInt16(1)
        deepBlob.WriteInt64(42)
        for var i = 0; i < 50000; i++ {
            deepBlob.WriteByte(0x1D)
            deepBlob.WriteByte(0x51)
            deepBlob.WriteInt32(1)
        }
        deepBlob.WriteByte(0x08)
        deepBlob.WriteInt32(0)
        deepBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(apiType, attrCtorHandle, metadata.GetOrAddBlob(deepBlob))
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticLinearGenericDepthAssembly(
        outputPath string,
        assemblyName string,
        links int32,
        wrapLayersPerLink int32
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let wrapDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Wrap`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(wrapDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
        let ifaces = [links + 1]TypeDefinitionHandle
        for var i = 0; i <= links; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("ILink" + i.ToString() + "`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            ifaces[i] = td
        }
        let wrapCoded = MetadataTokens.GetRowNumber(wrapDef) << 2
        for var i = 0; i < links; i++ {
            let nextCoded = MetadataTokens.GetRowNumber(ifaces[i + 1]) << 2
            let sig = BlobBuilder()
            sig.WriteByte(0x15)
            sig.WriteByte(0x12)
            sig.WriteCompressedInteger(nextCoded)
            sig.WriteCompressedInteger(1)
            for var w = 0; w < wrapLayersPerLink; w++ {
                sig.WriteByte(0x15)
                sig.WriteByte(0x12)
                sig.WriteCompressedInteger(wrapCoded)
                sig.WriteCompressedInteger(1)
            }
            sig.WriteByte(0x13)
            sig.WriteCompressedInteger(0)
            let ts = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sig))
            metadata.AddInterfaceImplementation(ifaces[i], ts)
        }
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticArrayRankAssembly(outputPath string, assemblyName string, rank int32) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let collectionsRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Collections"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let listRef = metadata.AddTypeReference(
            collectionsRef,
            metadata.GetOrAddString("System.Collections.Generic"),
            metadata.GetOrAddString("List`1")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let fieldSig = BlobBuilder()
        fieldSig.WriteByte(0x06)
        fieldSig.WriteByte(0x15)
        fieldSig.WriteByte(0x12)
        fieldSig.WriteCompressedInteger((MetadataTokens.GetRowNumber(listRef) << 2) | 1)
        fieldSig.WriteCompressedInteger(1)
        fieldSig.WriteByte(0x14)
        fieldSig.WriteByte(0x08)
        fieldSig.WriteCompressedInteger(rank)
        fieldSig.WriteCompressedInteger(0)
        fieldSig.WriteCompressedInteger(0)
        let fieldHandle = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.Static,
            metadata.GetOrAddString("Value"),
            metadata.GetOrAddBlob(fieldSig)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("ArrayRankHost"),
            objectRef,
            fieldHandle,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticSharedTemplate2500RootsAssembly(
        outputPath string,
        assemblyName string,
        groundTemplate bool
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let pairDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Tpl2500Pair`2"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("A"), 0)
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("B"), 1)
        let boxDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Tpl2500Box`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(boxDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
        let pairCoded = CodedIndex.TypeDefOrRefOrSpec(pairDef)
        let boxCoded = CodedIndex.TypeDefOrRefOrSpec(boxDef)
        // Build a 1,023-node binary Pair tree (depth 9 -> 511 Pair nodes + 512 leaves) inside one shared BaseType TypeSpec.
        let baseSig = BlobBuilder()
        baseSig.WriteByte(0x15)
        baseSig.WriteByte(0x12)
        baseSig.WriteCompressedInteger(boxCoded)
        baseSig.WriteCompressedInteger(1)
        var recurse Action[int32]? = nil
        recurse = (level int32) -> {
            if level == 0 {
                if groundTemplate {
                    baseSig.WriteByte(0x08)
                } else {
                    baseSig.WriteByte(0x13)
                    baseSig.WriteCompressedInteger(0)
                }
                return
            }
            baseSig.WriteByte(0x15)
            baseSig.WriteByte(0x12)
            baseSig.WriteCompressedInteger(pairCoded)
            baseSig.WriteCompressedInteger(2)
            recurse!!(level - 1)
            recurse!!(level - 1)
        }
        recurse(9)
        let sharedBaseSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(baseSig))
        for var i = 0; i < 2500; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString(
                    if groundTemplate {
                        "GroundRoot" + i.ToString()
                    } else {
                        "VarRoot" + i.ToString() + "`1"
                    }
                ),
                sharedBaseSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            if !groundTemplate {
                metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            }
        }
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    @Fact
    func MarkedAssemblyValidDecimalConstantOptionalParametersCompileCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = fixture.CompileCSharp(`
using System;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public static class ValidDecimalOptionalApi {
    public static decimal UnsignedCtor(decimal d = 1.5m) => d;
    public static object? SignedCtor([Optional, DecimalConstant(2, 1, -1, 0, 1)] object? x) => x;
    public static object? DateTimeCtor([Optional, DateTimeConstant(630822816000000000L)] object? dt) => dt;
}
`, "ValidDecimalOptionalMarked")
        let sourcePath = Path.Combine(fixture.Directory, "valid-decimal-optional.gs")
        let outputPath = Path.Combine(fixture.Directory, "valid-decimal-optional.dll")
        File.WriteAllText(sourcePath, "package ValidDecimalOptionalConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Fact
    func MarkedDynamicAssemblyInHostSnapshotReportsGS0630WithoutThrowing() {
        let asmName = AssemblyName("MarkedDynamicHost_" + Guid.NewGuid().ToString("N"))
        let asmBuilder = System
            .Reflection
            .Emit
            .AssemblyBuilder
            .DefineDynamicAssembly(asmName, System.Reflection.Emit.AssemblyBuilderAccess.Run)
        let metaCtor = typeof(AssemblyMetadataAttribute).GetConstructor([]Type{typeof(string), typeof(string)})!!
        asmBuilder.SetCustomAttribute(
            System
                .Reflection
                .Emit
                .CustomAttributeBuilder(metaCtor, []object? {FixedArrayAbi.CapabilityKey, FixedArrayAbi.Revision})
        )
        let snapshot = ReferenceResolver.CaptureHostAssemblies().Append(asmBuilder).ToImmutableArray()
        using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
        let compilation = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(
                resolver,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(
                        GSharp.Core.CodeAnalysis.Text.SourceText.From("package DynamicHostConsumer\nfunc Main() { }\n")
                    )
            )
        let diagnostics = compilation.GetDiagnostics()
        Assert.Contains(
            diagnostics,
            (diag GSharp.Core.CodeAnalysis.Diagnostic) -> diag.Id == "GS0630" &&
                diag.Message.Contains("metadata image is unavailable", StringComparison.Ordinal)
        )
    }

    private func EmitSyntheticNestedObjectDecimalConstantAttributeAssembly(
        outputPath string,
        assemblyName string
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let decCtorSig = BlobBuilder()
        BlobEncoder(decCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let decCtorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(decCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("DecimalConstantAttribute"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            decCtorHandle
        )
        let paramHandle = metadata.AddParameter(
            ParameterAttributes.Optional | ParameterAttributes.HasDefault,
            metadata.GetOrAddString("p"),
            1
        )
        metadata.AddConstant(paramHandle, nil)
        let methodSig = BlobBuilder()
        BlobEncoder(methodSig)
            .MethodSignature(isInstanceMethod: false)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let methodHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.Static,
            MethodImplAttributes.IL,
            metadata.GetOrAddString("M"),
            metadata.GetOrAddBlob(methodSig),
            -1,
            paramHandle
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("MalformedDecimalApi"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            methodHandle
        )
        // Deeply nested tagged object[] payload (50,000 levels) for DecimalConstantAttribute(object).
        let deepBlob = BlobBuilder()
        deepBlob.WriteUInt16(1)
        for var i = 0; i < 50000; i++ {
            deepBlob.WriteByte(0x1D)
            deepBlob.WriteByte(0x51)
            deepBlob.WriteInt32(1)
        }
        deepBlob.WriteByte(0x08)
        deepBlob.WriteInt32(0)
        deepBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(paramHandle, decCtorHandle, metadata.GetOrAddBlob(deepBlob))
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticNestedObjectNullableAttributeAssembly(
        outputPath string,
        assemblyName string,
        useTypeSpecParent bool
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let nullableCtorSig = BlobBuilder()
        BlobEncoder(nullableCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let nullableCtorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(nullableCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let nullableTypeDef = metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Runtime.CompilerServices"),
            metadata.GetOrAddString("NullableAttribute"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            nullableCtorHandle
        )
        let fieldHandle = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.Static,
            metadata.GetOrAddString("Value"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x1C})
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("BadNullableApi"),
            objectRef,
            fieldHandle,
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let attrCtorHandle EntityHandle = if useTypeSpecParent {
            let tsBlob = BlobBuilder()
            tsBlob.WriteByte(0x12)
            tsBlob.WriteCompressedInteger(MetadataTokens.GetRowNumber(nullableTypeDef) << 2)
            let tsHandle = metadata.AddTypeSpecification(metadata.GetOrAddBlob(tsBlob))
            metadata.AddMemberReference(
                tsHandle,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob(nullableCtorSig)
            )
        } else {
            nullableCtorHandle
        }
        let nestedBlob = BlobBuilder()
        nestedBlob.WriteUInt16(1)
        for var i = 0; i < 50000; i++ {
            nestedBlob.WriteByte(0x1D)
            nestedBlob.WriteByte(0x51)
            nestedBlob.WriteInt32(1)
        }
        nestedBlob.WriteByte(0x08)
        nestedBlob.WriteInt32(0)
        nestedBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(fieldHandle, attrCtorHandle, metadata.GetOrAddBlob(nestedBlob))
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    @Theory
    @InlineData("self-base")
    @InlineData("mutual-base")
    @InlineData("cross-assembly-mutual-base")
    @InlineData("mixed-case-cross-assembly-mutual-base")
    @InlineData("module-scoped-local-forwarder-cycle")
    @InlineData("cyclic-interface")
    func MarkedAssemblyCyclicInheritanceFailsClosedBeforeReflection(scenario string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sourcePath = Path.Combine(fixture.Directory, "inheritance-cycle-" + scenario + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "inheritance-cycle-" + scenario + ".dll")
        File.WriteAllText(sourcePath, "package InheritanceCycleConsumer\nfunc Main() { }\n")
        let args = List[string]()
        args.Add("/out:" + outputPath)
        if scenario == "cross-assembly-mutual-base" {
            let asmAPath = EmitSyntheticCrossBaseAssembly(
                Path.Combine(fixture.Directory, "CrossBaseA.dll"),
                "CrossBaseA",
                "CrossA",
                "CrossBaseB",
                "CrossB",
                marked: false
            )
            let asmBPath = EmitSyntheticCrossBaseAssembly(
                Path.Combine(fixture.Directory, "CrossBaseB.dll"),
                "CrossBaseB",
                "CrossB",
                "CrossBaseA",
                "CrossA",
                marked: false
            )
            let facadePath = EmitSyntheticForwarderAssembly(
                Path.Combine(fixture.Directory, "CrossBaseFacade.dll"),
                "CrossBaseFacade",
                "CrossBaseA",
                "",
                "CrossA",
                marked: true
            )
            args.Add("/reference:" + facadePath)
            args.Add("/reference:" + asmAPath)
            args.Add("/reference:" + asmBPath)
        } else if scenario == "mixed-case-cross-assembly-mutual-base" {
            let asmAPath = EmitSyntheticCrossBaseAssembly(
                Path.Combine(fixture.Directory, "MixedCaseA.dll"),
                "MixedCaseA",
                "MixedA",
                "mixedcaseb",
                "MixedB",
                marked: true
            )
            let asmBPath = EmitSyntheticCrossBaseAssembly(
                Path.Combine(fixture.Directory, "MixedCaseB.dll"),
                "MixedCaseB",
                "MixedB",
                "mixedcasea",
                "MixedA",
                marked: false
            )
            args.Add("/reference:" + asmAPath)
            args.Add("/reference:" + asmBPath)
        } else if scenario == "module-scoped-local-forwarder-cycle" {
            let asmAPath = EmitSyntheticModuleScopedForwarderCycleHostAssembly(
                Path.Combine(fixture.Directory, "LocalFwdCycleA.dll"),
                "LocalFwdCycleA",
                "LocalFoo",
                "LocalBar",
                "LocalFwdCycleB"
            )
            let asmBPath = EmitSyntheticCrossBaseAssembly(
                Path.Combine(fixture.Directory, "LocalFwdCycleB.dll"),
                "LocalFwdCycleB",
                "LocalBar",
                "LocalFwdCycleA",
                "LocalFoo",
                marked: false
            )
            args.Add("/reference:" + asmAPath)
            args.Add("/reference:" + asmBPath)
        } else {
            let markedPath = EmitSyntheticIntraInheritanceCycleAssembly(
                Path.Combine(fixture.Directory, "MarkedInheritanceCycle_" + scenario + ".dll"),
                "MarkedInheritanceCycle_" + scenario,
                scenario
            )
            args.Add("/reference:" + markedPath)
        }
        args.Add(sourcePath)
        let (exitCode, output) = RunIsolatedCompilerChild(fixture.Directory, args.ToArray())
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("cyclic", output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblyVarBaseConstraintCycleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = EmitSyntheticVarBaseConstraintCycleAssembly(
            Path.Combine(fixture.Directory, "VarBaseConstraintCycle.dll"),
            "VarBaseConstraintCycle"
        )
        let sourcePath = Path.Combine(fixture.Directory, "var-base-cycle.gs")
        let outputPath = Path.Combine(fixture.Directory, "var-base-cycle.dll")
        File.WriteAllText(sourcePath, "package VarBaseCycleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
    }

    private func EmitSyntheticVarBaseConstraintCycleAssembly(outputPath string, assemblyName string) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // TypeSpec#1: VAR 0 (0x13 0x00) used as A<T>.BaseType
        let var0Blob = BlobBuilder()
        var0Blob.WriteByte(0x13)
        var0Blob.WriteCompressedInteger(0)
        let var0Spec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(var0Blob))
        let typeA = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("VarBaseCycle`1"),
            var0Spec,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let paramT = metadata.AddGenericParameter(
            typeA,
            GenericParameterAttributes.None,
            metadata.GetOrAddString("T"),
            0
        )
        // TypeSpec#2: GENERICINST CLASS VarBaseCycle`1<VAR 0> used as T's constraint (T : A<T>)
        let selfInstBlob = BlobBuilder()
        selfInstBlob.WriteByte(0x15)
        selfInstBlob.WriteByte(0x12)
        selfInstBlob.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(typeA))
        selfInstBlob.WriteCompressedInteger(1)
        selfInstBlob.WriteByte(0x13)
        selfInstBlob.WriteCompressedInteger(0)
        let selfInstSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(selfInstBlob))
        metadata.AddGenericParameterConstraint(paramT, selfInstSpec)
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    @Theory
    @InlineData(3, true)
    @InlineData(30, false)
    func MarkedFacadeForwardedGenericChainEnforcesSubstitutionBudget(levels int32, expectSuccess bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sb = System.Text.StringBuilder()
        sb.AppendLine("public class GenPair<A, B> { }")
        sb.AppendLine("public class GenChain" + levels.ToString() + "<T> { }")
        for var i = levels - 1; i >= 0; i-- {
            sb.AppendLine(
                "public class GenChain" + i.ToString() + "<T> : GenChain" + (i + 1).ToString() + "<GenPair<T, T>> { }"
            )
        }
        let targetPath = fixture.CompileCSharp(sb.ToString(), "ExpGenericChainTarget_" + levels.ToString())
        let facadePath = fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(GenChain0<>))]
`, "ExpGenericChainFacade_" + levels.ToString(), targetPath)
        let sourcePath = Path.Combine(fixture.Directory, "exp-generic-chain-" + levels.ToString() + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "exp-generic-chain-" + levels.ToString() + ".dll")
        File.WriteAllText(sourcePath, "package ExpGenericChainConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + facadePath, "/reference:" + targetPath, sourcePath}
        )
        if expectSuccess {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func MarkedAssemblyGenericInheritanceParetoCacheDoesNotSynthesizeUnvalidatedJoin(includeBoth bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sb = System.Text.StringBuilder()
        sb.AppendLine("using System.Reflection;")
        sb.AppendLine("[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]")
        sb.AppendLine("public class PPair<A, B> { }")
        sb.AppendLine("public class PWrap<T> { }")
        sb.AppendLine("public class PBase<A, B> { }")
        sb.AppendLine("public class PC<T, U> : PBase<PPair<T, T>, PPair<U, U>> { }")
        let emitInflator = func(prefix string, targetBase string) {
            for var i = 0; i < 11; i++ {
                sb.AppendLine(
                    "public class " +
                        prefix +
                        i.ToString() +
                        "<X> : " +
                        prefix +
                        (i + 1).ToString() +
                        "<PPair<X, X>> { }"
                )
            }
            sb.AppendLine(
                "public class " + prefix + "11<X> : " + prefix + "12<PWrap<PWrap<PWrap<PWrap<PWrap<X>>>>>> { }"
            )
            sb.AppendLine("public class " + prefix + "12<X> : " + targetBase + " { }")
        }
        emitInflator("PLeft", "PC<X, int>")
        emitInflator("PRight", "PC<int, X>")
        if includeBoth {
            emitInflator("PBoth", "PC<X, X>")
        }
        let markedPath = fixture.CompileCSharp(sb.ToString(), "ParetoCache_" + includeBoth.ToString())
        let sourcePath = Path.Combine(fixture.Directory, "pareto-" + includeBoth.ToString() + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "pareto-" + includeBoth.ToString() + ".dll")
        File.WriteAllText(sourcePath, "package ParetoConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        if includeBoth {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        } else {
            Assert.True(exitCode == 0, output)
        }
    }

    @Theory
    @InlineData(5, true)
    @InlineData(30, false)
    func MarkedFacadeForwardedGenericInterfaceDiamondEnforcesRelationshipBudget(levels int32, expectSuccess bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let targetName = "GenDiamondTarget_" + levels.ToString()
        let targetPath = EmitSyntheticGenericInterfaceDiamondAssembly(
            Path.Combine(fixture.Directory, targetName + ".dll"),
            targetName,
            levels
        )
        let facadePath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "GenDiamondFacade_" + levels.ToString() + ".dll"),
            "GenDiamondFacade_" + levels.ToString(),
            targetName,
            "",
            "IDiamond0`1",
            marked: true
        )
        let sourcePath = Path.Combine(fixture.Directory, "gen-diamond-" + levels.ToString() + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "gen-diamond-" + levels.ToString() + ".dll")
        File.WriteAllText(sourcePath, "package GenDiamondConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + facadePath, "/reference:" + targetPath, sourcePath}
        )
        if expectSuccess {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        }
    }

    @Fact
    func MarkedAssemblySharedGenericDiamond14LevelsCompilesCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sb = System.Text.StringBuilder()
        sb.AppendLine("using System.Reflection;")
        sb.AppendLine("[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]")
        sb.AppendLine("public interface SharedL0<T> { }")
        sb.AppendLine("public interface SharedR0<T> { }")
        for var n = 1; n <= 14; n++ {
            let prev = (n - 1).ToString()
            sb.AppendLine(
                "public interface SharedL" + n.ToString() + "<T> : SharedL" + prev + "<T>, SharedR" + prev + "<T> { }"
            )
            sb.AppendLine(
                "public interface SharedR" + n.ToString() + "<T> : SharedL" + prev + "<T>, SharedR" + prev + "<T> { }"
            )
        }
        let markedPath = fixture.CompileCSharp(sb.ToString(), "SharedGenericDiamond14")
        let sourcePath = Path.Combine(fixture.Directory, "shared-generic-diamond-14.gs")
        let outputPath = Path.Combine(fixture.Directory, "shared-generic-diamond-14.dll")
        File.WriteAllText(sourcePath, "package SharedGenericDiamondConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func MarkedAssemblySharedGenericDiamondWithTypeDefAndTypeRefAliasesCompilesCleanly(crossAssemblyForwarder bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let suffix = if crossAssemblyForwarder {
            "CrossFwd"
        } else {
            "SelfRef"
        }
        let args = List[string]()
        let sourcePath = Path.Combine(fixture.Directory, "alias-diamond-" + suffix + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "alias-diamond-" + suffix + ".dll")
        File.WriteAllText(sourcePath, "package AliasDiamondConsumer\nfunc Main() { }\n")
        args.Add("/out:" + outputPath)
        if crossAssemblyForwarder {
            let defPath = fixture.CompileCSharp("public class SharedAliasWrap<T> { }", "AliasWrapDef")
            let fwdPath = fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(SharedAliasWrap<>))]
`, "AliasWrapFwd", defPath)
            let diamondPath = EmitSyntheticAliasDiamondAssembly(
                Path.Combine(fixture.Directory, "AliasDiamondCross.dll"),
                "AliasDiamondCross",
                14,
                "AliasWrapDef",
                "AliasWrapFwd",
                "SharedAliasWrap`1"
            )
            args.Add("/reference:" + diamondPath)
            args.Add("/reference:" + defPath)
            args.Add("/reference:" + fwdPath)
        } else {
            let diamondPath = EmitSyntheticAliasDiamondAssembly(
                Path.Combine(fixture.Directory, "AliasDiamondSelf.dll"),
                "AliasDiamondSelf",
                14,
                nil,
                nil,
                "SelfAliasWrap`1"
            )
            args.Add("/reference:" + diamondPath)
        }
        args.Add(sourcePath)
        let (exitCode, output) = RunIsolatedCompilerChild(fixture.Directory, args.ToArray())
        Assert.True(exitCode == 0, output)
    }

    @Fact
    func MarkedAssemblyFieldReferencing65DeepExternalNestedTypeCompilesCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let sb = System.Text.StringBuilder()
        for var i = 0; i <= 65; i++ {
            sb.Append("public class ExtN").Append(i).Append(" { ")
        }
        for var i = 0; i <= 65; i++ {
            sb.Append("} ")
        }
        let extPath = fixture.CompileCSharp(sb.ToString(), "ExternalNested65")
        let refPath = fixture.CompileCSharp(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public static class ExtNested65ConsumerApi {
    public static ` + string.Join(".", Enumerable.Range(0, 66).Select((i int32) -> "ExtN" + i.ToString())) + `? Value;
}
`, "MarkedRefExternalNested65", extPath)
        let sourcePath = Path.Combine(fixture.Directory, "ext-nested-65-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "ext-nested-65-consumer.dll")
        File.WriteAllText(sourcePath, "package ExtNested65Consumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + refPath, "/reference:" + extPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Fact
    func RuntimeReferencesCanonicalOwnerRejectsHostMismatchAfterDiskReplacement() {
        if OperatingSystem.IsWindows() {
            // Windows maps LoadFromAssemblyPath images without write sharing, so overwriting the
            // loaded file on disk throws IOException before the resolver is exercised.
            return
        }
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runnerDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "owner-host-mismatch")).FullName
        let coreDll = typeof(ReferenceResolver).Assembly.Location
        let coreDir = Path.GetDirectoryName(coreDll)!!
        for dep in[]string{
            "GSharp.Core.dll",
            "System.Reflection.MetadataLoadContext.dll",
            "System.Collections.Immutable.dll",
            "System.Reflection.Metadata.dll"
        } {
            let src = Path.Combine(coreDir, dep)
            if File.Exists(src) {
                File.Copy(src, Path.Combine(runnerDir, dep), overwrite: true)
            }
        }
        let ownerPath = Path.Combine(runnerDir, "Gsharp.Runtime.Values.dll")
        let ownerBPath = Path.Combine(fixture.Directory, "copy-dir", "Gsharp.Runtime.Values.dll")
        Directory.CreateDirectory(Path.GetDirectoryName(ownerBPath)!!)
        let ownerABytes = File.ReadAllBytes(typeof(Gsharp.Values.FixedArrays.V1.Empty[int32]).Assembly.Location)
        let ownerBBytes = File.ReadAllBytes(fixture.CompileCSharp(`
[assembly: System.Reflection.AssemblyVersion("0.6.0.0")]
[assembly: System.Reflection.AssemblyMetadata("GSharp.FixedArrayAbi", "1")]
namespace Gsharp.Values.FixedArrays.V1 {
    public struct Empty<T> { }
    public struct Leaf<T> { public T Item; }
    public struct Branch<T, L, R> { public L Left; public R Right; }
}
`, "Gsharp.Runtime.Values"))
        File.WriteAllBytes(ownerPath, ownerABytes)
        File.WriteAllBytes(ownerBPath, ownerBBytes)
        let compiledRunner = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;
string ownerPath = args[0];
string ownerBPath = args[1];
var loaded = AssemblyLoadContext.Default.LoadFromAssemblyPath(ownerPath);
if (!string.Equals(Path.GetFullPath(loaded.Location), Path.GetFullPath(ownerPath), StringComparison.OrdinalIgnoreCase)) {
    Console.WriteLine("WRONG_LOCATION:" + loaded.Location);
    return 3;
}
string stagedPath = ownerPath + ".staged";
File.Copy(ownerBPath, stagedPath, overwrite: true);
File.Move(stagedPath, ownerPath, overwrite: true);
var snapshot = ReferenceResolver.CaptureHostAssemblies();
try {
    using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { ownerPath, ownerBPath }, snapshot);
    Console.WriteLine("UNEXPECTED_SUCCESS");
    return 2;
} catch (InvalidDataException ex) {
    Console.WriteLine("REJECTED:" + ex.Message);
    return 0;
}
`, "OwnerHostMismatchChild")
        let runnerPath = Path.Combine(runnerDir, Path.GetFileName(compiledRunner))
        File.Copy(compiledRunner, runnerPath, overwrite: true)
        let testAssembly = typeof(FixedArrayAbiTests).Assembly.Location
        let runtimeConfig = Path.ChangeExtension(testAssembly, ".runtimeconfig.json")
        let dotnet = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"
        let psi = ProcessStartInfo(dotnet){
            WorkingDirectory = runnerDir,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        }
        psi.ArgumentList.Add("exec")
        psi.ArgumentList.Add("--runtimeconfig")
        psi.ArgumentList.Add(runtimeConfig)
        psi.ArgumentList.Add(runnerPath)
        psi.ArgumentList.Add(ownerPath)
        psi.ArgumentList.Add(ownerBPath)
        using let process = Process.Start(psi)!!
        let stdoutTask = process.StandardOutput.ReadToEndAsync()
        let stderrTask = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(30_000) {
            try {
                process.Kill(entireProcessTree: true)
            } catch (Exception) { }
            Assert.Fail("OwnerHostMismatchChild timed out")
        }
        let output = stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult()
        Assert.True(process.ExitCode == 0, "exit=" + process.ExitCode.ToString() + "\n" + output)
        Assert.Contains("REJECTED:", output, StringComparison.Ordinal)
    }

    @Fact
    func ForwardedTypeFinalTraversalReusesPreflightResolvedTargetEvenAfterConcurrentInjection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "SecondLookupTarget_" + tag
        let facadeName = "SecondLookupFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "second-lookup-probe")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class SecondLookupApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), probeTargetPath)
        let replacementBytes = File.ReadAllBytes(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class SecondLookupApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static int InjectedMarker() => 0x55667788;
}
`, targetName))
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(SecondLookupApi))]
`, facadeName, probeTargetPath), facadePath)
        let snapshot = ReferenceResolver.CaptureHostAssemblies()
        using let resolver = ReferenceResolver.WithRuntimeReferences([]string{facadePath}, snapshot)
        let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == facadeName)
        let owner = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == "Gsharp.Runtime.Values")
        let alc = AssemblyLoadContext.GetLoadContext(facade)!!
        let binderType = typeof(GSharp.Core.CodeAnalysis.Binding.Binder)
        let validateClosure = binderType.GetMethod(
            "ValidateReachableMetadataClosure",
            BindingFlags.Static | BindingFlags.NonPublic
        )!!
        let validateSigs = binderType.GetMethod(
            "ValidateFixedArraySignatures",
            BindingFlags.Static | BindingFlags.NonPublic
        )!!
        let parsedTargetsType = validateClosure.GetParameters()[2].ParameterType
        let parsedTargets = Activator.CreateInstance(parsedTargetsType, []object? {StringComparer.OrdinalIgnoreCase})!!
        let validatedKeys = HashSet[string](StringComparer.OrdinalIgnoreCase)
        let resolvedTargetsType = validateClosure.GetParameters()[4].ParameterType
        let resolvedTargets = Activator.CreateInstance(resolvedTargetsType)!!
        validateClosure.Invoke(nil, []object? {facade, resolver, parsedTargets, validatedKeys, resolvedTargets})
        let _ = alc.LoadFromStream(MemoryStream(replacementBytes, writable: false))
        let abi = FixedArrayAbi(owner)
        let sigArgs = if validateSigs.GetParameters().Length == 5 {
            []object? {facade, resolver, abi, parsedTargets, resolvedTargets}
        } else {
            []object? {facade, resolver, abi, parsedTargets}
        }
        let ex = Assert.Throws[TargetInvocationException](() -> validateSigs.Invoke(nil, sigArgs))
        Assert.True(
            ex.InnerException is FileLoadException || ex.InnerException is InvalidDataException,
            "Expected fail-closed FileLoadException or InvalidDataException, got: " +
                ex.InnerException?.GetType().FullName
        )
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(true, true)
    @InlineData(false, true)
    func SerializedAttributeAliasCannotOverwriteFrozenForwarderTargetAfterConcurrentInjection(
        injectConcurrent bool,
        rollForward bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "SerializedAliasTarget_" + tag
        let facadeName = "SerializedAliasFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "serialized-alias-probe")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        let compileTargetDir = Directory
            .CreateDirectory(Path.Combine(fixture.Directory, "serialized-alias-compile"))
            .FullName
        let compileTargetPath = if rollForward {
            let v2Path = Path.Combine(compileTargetDir, targetName + ".dll")
            File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("2.0.0.0")]
public static class SerializedAliasApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), v2Path)
            v2Path
        } else {
            probeTargetPath
        }
        let targetVersionAttr = if rollForward {
            "[assembly: System.Reflection.AssemblyVersion(\"3.0.0.0\")]\n"
        } else {
            ""
        }
        File.Move(fixture.CompileCSharp("using Gsharp.Values.FixedArrays.V1;\n" + targetVersionAttr + `
public static class SerializedAliasApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), probeTargetPath)
        let replacementBytes = File.ReadAllBytes(
            fixture.CompileCSharp("using Gsharp.Values.FixedArrays.V1;\n" + targetVersionAttr + `
public static class SerializedAliasApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static int InjectedMarker() => 0x55667788;
}
`, targetName)
        )
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(SerializedAliasApi))]
`, facadeName, compileTargetPath), facadePath)
        if rollForward {
            File.Delete(compileTargetPath)
        }
        let snapshot = ReferenceResolver.CaptureHostAssemblies()
        using let resolver = ReferenceResolver.WithRuntimeReferences([]string{facadePath}, snapshot)
        let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == facadeName)
        let owner = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == "Gsharp.Runtime.Values")
        let alc = AssemblyLoadContext.GetLoadContext(facade)!!
        let binderType = typeof(GSharp.Core.CodeAnalysis.Binding.Binder)
        let validateClosure = binderType.GetMethod(
            "ValidateReachableMetadataClosure",
            BindingFlags.Static | BindingFlags.NonPublic
        )!!
        let resolveSerialized = binderType.GetMethod(
            "TryResolveSerializedClosureTarget",
            BindingFlags.Static | BindingFlags.NonPublic
        )!!
        let validateSigs = binderType.GetMethod(
            "ValidateFixedArraySignatures",
            BindingFlags.Static | BindingFlags.NonPublic
        )!!
        let parsedTargetsType = validateClosure.GetParameters()[2].ParameterType
        let parsedTargets = Activator.CreateInstance(parsedTargetsType, []object? {StringComparer.OrdinalIgnoreCase})!!
        let validatedKeys = HashSet[string](StringComparer.OrdinalIgnoreCase)
        let resolvedTargetsType = validateClosure.GetParameters()[4].ParameterType
        let resolvedTargets = Activator.CreateInstance(resolvedTargetsType)!!
        validateClosure.Invoke(nil, []object? {facade, resolver, parsedTargets, validatedKeys, resolvedTargets})
        let facadeKey = resolver.GetAssemblyIdentityKey(facade)
        let serializedSpec = if rollForward {
            targetName + ", Version=3.0.0.0, Culture=neutral, PublicKeyToken=null"
        } else {
            targetName
        }
        let asmInfo = System.Reflection.Metadata.AssemblyNameInfo.Parse(serializedSpec.AsSpan())
        if injectConcurrent {
            let _ = alc.LoadFromStream(MemoryStream(replacementBytes, writable: false))
            let ex = Assert.Throws[TargetInvocationException](
                () -> resolveSerialized.Invoke(nil, []object? {facade, facadeKey, asmInfo, resolver, resolvedTargets})
            )
            Assert.IsType[InvalidDataException](ex.InnerException)
            Assert.Contains("changed after preflight", ex.InnerException!!.Message, StringComparison.Ordinal)
            let abi = FixedArrayAbi(owner)
            let sigEx = Assert.Throws[TargetInvocationException](
                () -> validateSigs.Invoke(nil, []object? {facade, resolver, abi, parsedTargets, resolvedTargets})
            )
            Assert.True(
                sigEx.InnerException is FileLoadException || sigEx.InnerException is InvalidDataException,
                "Expected fail-closed FileLoadException or InvalidDataException, got: " +
                    sigEx.InnerException?.GetType().FullName
            )
        } else {
            let resolved = resolveSerialized.Invoke(
                nil,
                []object? {facade, facadeKey, asmInfo, resolver, resolvedTargets}
            )
            Assert.NotNull(resolved)
            let abi = FixedArrayAbi(owner)
            let _ = validateSigs.Invoke(nil, []object? {facade, resolver, abi, parsedTargets, resolvedTargets})
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func RuntimeResolverTwoHopLateHostLoadDoesNotRedirectBindingContext(implicitLoad bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "LateHostTarget_" + tag
        let middleName = "LateHostMiddle_" + tag
        let outerName = "LateHostOuter_" + tag
        let hostDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "late-host")).FullName
        let driverDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "late-driver")).FullName
        let hostTargetPath = Path.Combine(hostDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class LateHostApi {
    public static Branch<int,Empty<int>,Leaf<int>> Value;
}
`, targetName), hostTargetPath)
        let driverTargetPath = Path.Combine(driverDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class LateHostApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), driverTargetPath)
        let driverMiddlePath = Path.Combine(driverDir, middleName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: TypeForwardedTo(typeof(LateHostApi))]
`, middleName, driverTargetPath), driverMiddlePath)
        let outerPath = EmitSyntheticForwarderAssembly(
            Path.Combine(driverDir, outerName + ".dll"),
            outerName,
            middleName,
            "",
            "LateHostApi",
            marked: true
        )
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Binding;
using GSharp.Core.CodeAnalysis.Symbols;

string hostTargetPath = args[0];
string driverMiddlePath = args[1];
string outerPath = args[2];
string outerName = args[3];
string middleName = args[4];
bool implicitLoad = bool.Parse(args[5]);

var hostTarget = AssemblyLoadContext.Default.LoadFromAssemblyPath(hostTargetPath);
var snapshot = ReferenceResolver.CaptureHostAssemblies();
using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { outerPath }, snapshot);
var outer = resolver.Assemblies.Single(a => a.GetName().Name == outerName);

var binderType = typeof(GSharp.Core.CodeAnalysis.Binding.Binder);
var validateClosure = binderType.GetMethod(
    "ValidateReachableMetadataClosure",
    BindingFlags.Static | BindingFlags.NonPublic
)!;
var parsedTargets = Activator.CreateInstance(
    validateClosure.GetParameters()[2].ParameterType,
    new object?[] { StringComparer.OrdinalIgnoreCase }
)!;
var validatedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
var resolvedTargets = Activator.CreateInstance(validateClosure.GetParameters()[4].ParameterType)!;
validateClosure.Invoke(null, new object?[] { outer, resolver, parsedTargets, validatedKeys, resolvedTargets });

var coreAsm = typeof(ReferenceResolver).Assembly;
var identityType = coreAsm.GetType("GSharp.Core.CodeAnalysis.Symbols.AssemblyIdentity", throwOnError: true)!;
var middleId = Activator.CreateInstance(
    identityType,
    BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
    null,
    new object[] { middleName, new Version(0, 0, 0, 0), string.Empty, ImmutableArray<byte>.Empty },
    null
)!;
var tryResolve = typeof(ReferenceResolver).GetMethod(
    "TryResolveForwarderTarget",
    BindingFlags.Instance | BindingFlags.NonPublic
)!;
var resolveArgs = new object?[] { outer, middleId, null, false };
if (!(bool)tryResolve.Invoke(resolver, resolveArgs)! || resolveArgs[2] == null) {
    Console.Error.WriteLine("middle preflight lookup failed");
    return 2;
}
var resolvedMiddle = resolveArgs[2]!;

// Late byte-identical host load of Middle after preflight froze LoadIntoDriver.
var lateHostMiddle = AssemblyLoadContext.Default.LoadFromAssemblyPath(driverMiddlePath);
if (lateHostMiddle == null) {
    Console.Error.WriteLine("late host load failed");
    return 3;
}

if (implicitLoad) {
    try {
        var resolvedType = outer.GetType("LateHostApi", throwOnError: true);
        Console.WriteLine("UNEXPECTED_BIND:HostTarget=" + ReferenceEquals(resolvedType?.Assembly, hostTarget));
        return 4;
    } catch (FileLoadException ex) when (ex.InnerException is InvalidDataException inner) {
        Console.WriteLine("REJECTED:" + inner.Message);
        return 0;
    }
} else {
    var resolveType = resolvedMiddle.GetType().GetMethod("ResolveType", BindingFlags.Instance | BindingFlags.NonPublic)!;
    try {
        var resolvedType = (Type?)resolveType.Invoke(resolvedMiddle, new object[] { "LateHostApi" });
        Console.WriteLine("UNEXPECTED_BIND:HostTarget=" + ReferenceEquals(resolvedType?.Assembly, hostTarget));
        return 4;
    } catch (TargetInvocationException ex) when (ex.InnerException is InvalidDataException inner) {
        Console.WriteLine("REJECTED:" + inner.Message);
        return 0;
    }
}
`, "LateHostTwoHopChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{hostTargetPath, driverMiddlePath, outerPath, outerName, middleName, implicitLoad.ToString()}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("REJECTED:", output, StringComparison.Ordinal)
        Assert.Contains("changed after preflight", output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblySharedGenericDiamondWithPrimitiveAndTypeRefObjectCompilesCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let diamondPath = EmitSyntheticObjectEncodingDiamondAssembly(
            Path.Combine(fixture.Directory, "ObjectEncodingDiamond.dll"),
            "ObjectEncodingDiamond",
            14
        )
        let sourcePath = Path.Combine(fixture.Directory, "object-encoding-diamond.gs")
        let outputPath = Path.Combine(fixture.Directory, "object-encoding-diamond.dll")
        File.WriteAllText(sourcePath, "package ObjectEncodingDiamondConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + diamondPath, sourcePath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Fact
    func MarkedAssemblyGenericDiamondWithExplicitNetstandardStringFailsClosed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let rogueNetstandardPath = EmitSyntheticRogueNetstandardStringAssembly(
            Path.Combine(fixture.Directory, "netstandard.dll")
        )
        let diamondPath = EmitSyntheticRogueStringDiamondAssembly(
            Path.Combine(fixture.Directory, "RogueNetstandardStringDiamond.dll"),
            "RogueNetstandardStringDiamond",
            14
        )
        let sourcePath = Path.Combine(fixture.Directory, "rogue-netstandard-diamond.gs")
        let outputPath = Path.Combine(fixture.Directory, "rogue-netstandard-diamond.dll")
        File.WriteAllText(sourcePath, "package RogueNetstandardDiamondConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputPath,
                "/reference:" + rogueNetstandardPath,
                "/reference:" + diamondPath,
                sourcePath
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("constructed relationship hierarchy exceeds", output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedAssemblyCollidingAssemblyAndTypeNamesDoNotMergeConstructedIdentities() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asm1Path = EmitSyntheticNamedTypeAssembly(Path.Combine(fixture.Directory, "ColA.dll"), "ColA", "B::C")
        let asm2Path = EmitSyntheticNamedTypeAssembly(Path.Combine(fixture.Directory, "ColA_B.dll"), "ColA::B", "C")
        let diamondPath = EmitSyntheticCollidingNameDiamondAssembly(
            Path.Combine(fixture.Directory, "CollidingNameDiamond.dll"),
            "CollidingNameDiamond",
            14
        )
        let sourcePath = Path.Combine(fixture.Directory, "colliding-name-diamond.gs")
        let outputPath = Path.Combine(fixture.Directory, "colliding-name-diamond.dll")
        File.WriteAllText(sourcePath, "package CollidingNameDiamondConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputPath,
                "/reference:" + asm1Path,
                "/reference:" + asm2Path,
                "/reference:" + diamondPath,
                sourcePath
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("constructed relationship hierarchy exceeds", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func MarkedAssemblySharedAndCumulativeTemplateBudgetsEnforced(reuseSingleTypeSpec bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if reuseSingleTypeSpec {
            "SharedTypeSpecReuse"
        } else {
            "CumulativeTemplateOverflow"
        }
        let markedPath = EmitSyntheticTemplateBudgetAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            reuseSingleTypeSpec
        )
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".dll.out.dll")
        File.WriteAllText(sourcePath, "package TemplateBudgetConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        if reuseSingleTypeSpec {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        }
    }

    private func EmitSyntheticNamedTypeAssembly(outputPath string, assemblyName string, typeName string) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(Path.GetFileName(outputPath)),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString(typeName),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticCollidingNameDiamondAssembly(
        outputPath string,
        assemblyName string,
        levels int32
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let colARef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("ColA"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let colABRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("ColA::B"),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let type1Ref = metadata.AddTypeReference(colARef, default(StringHandle), metadata.GetOrAddString("B::C"))
        let type2Ref = metadata.AddTypeReference(colABRef, default(StringHandle), metadata.GetOrAddString("C"))
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let pairDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("ColPair`2"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("A"), 0)
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("B"), 1)
        let pairCoded = CodedIndex.TypeDefOrRefOrSpec(pairDef)
        let t1Coded = CodedIndex.TypeDefOrRefOrSpec(type1Ref)
        let t2Coded = CodedIndex.TypeDefOrRefOrSpec(type2Ref)
        let ifaceDefs = [levels + 1]TypeDefinitionHandle
        for var i = 0; i <= levels; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("ICol" + i.ToString() + "`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            ifaceDefs[i] = td
        }
        for var i = 0; i < levels; i++ {
            let nextCoded = CodedIndex.TypeDefOrRefOrSpec(ifaceDefs[i + 1])
            let sigA = BlobBuilder()
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(nextCoded)
            sigA.WriteCompressedInteger(1)
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(pairCoded)
            sigA.WriteCompressedInteger(2)
            sigA.WriteByte(0x13)
            sigA.WriteCompressedInteger(0)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(t1Coded)
            metadata.AddInterfaceImplementation(
                ifaceDefs[i],
                metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigA))
            )
            let sigB = BlobBuilder()
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(nextCoded)
            sigB.WriteCompressedInteger(1)
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(pairCoded)
            sigB.WriteCompressedInteger(2)
            sigB.WriteByte(0x13)
            sigB.WriteCompressedInteger(0)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(t2Coded)
            metadata.AddInterfaceImplementation(
                ifaceDefs[i],
                metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigB))
            )
        }
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticTemplateBudgetAssembly(
        outputPath string,
        assemblyName string,
        reuseSingleTypeSpec bool
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let pairDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("TplPair`2"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("A"), 0)
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("B"), 1)
        let boxDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("TplBox`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(boxDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
        let pairCoded = CodedIndex.TypeDefOrRefOrSpec(pairDef)
        let boxCoded = CodedIndex.TypeDefOrRefOrSpec(boxDef)
        if reuseSingleTypeSpec {
            // One valid 60-deep Pair<int, ...> TypeSpec (122 nodes, depth 61) reused by 1500 TypeDef rows:
            // uncached would allocate 183,000 > 65,536 templates; cached allocates 122 and passes cleanly.
            let baseSig = BlobBuilder()
            baseSig.WriteByte(0x15)
            baseSig.WriteByte(0x12)
            baseSig.WriteCompressedInteger(boxCoded)
            baseSig.WriteCompressedInteger(1)
            for var d = 0; d < 60; d++ {
                baseSig.WriteByte(0x15)
                baseSig.WriteByte(0x12)
                baseSig.WriteCompressedInteger(pairCoded)
                baseSig.WriteCompressedInteger(2)
                baseSig.WriteByte(0x08)
            }
            baseSig.WriteByte(0x08)
            let sharedBaseSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(baseSig))
            for var i = 0; i < 1500; i++ {
                metadata.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    default(StringHandle),
                    metadata.GetOrAddString("SharedReuse" + i.ToString()),
                    sharedBaseSpec,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
            }
        } else {
            // 600 distinct unshared 60-deep BaseType TypeSpecs (~73,200 > 65,536 cumulative template nodes).
            for var i = 0; i < 600; i++ {
                let sig = BlobBuilder()
                sig.WriteByte(0x15)
                sig.WriteByte(0x12)
                sig.WriteCompressedInteger(boxCoded)
                sig.WriteCompressedInteger(1)
                for var d = 0; d < 60; d++ {
                    sig.WriteByte(0x15)
                    sig.WriteByte(0x12)
                    sig.WriteCompressedInteger(pairCoded)
                    sig.WriteCompressedInteger(2)
                    sig.WriteByte(0x08)
                }
                sig.WriteByte(0x08)
                let distinctSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sig))
                metadata.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    default(StringHandle),
                    metadata.GetOrAddString("DistinctOver" + i.ToString()),
                    distinctSpec,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
            }
        }
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticRogueNetstandardStringAssembly(outputPath string) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString("netstandard.dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString("netstandard"),
            Version(2, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("String"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticRogueStringDiamondAssembly(outputPath string, assemblyName string, levels int32) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let netstandardRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("netstandard"),
            Version(2, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let rogueStringRef = metadata.AddTypeReference(
            netstandardRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("String")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let pairDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("StrPair`2"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("A"), 0)
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("B"), 1)
        let pairCoded = CodedIndex.TypeDefOrRefOrSpec(pairDef)
        let rogueStrCoded = CodedIndex.TypeDefOrRefOrSpec(rogueStringRef)
        let ifaceDefs = [levels + 1]TypeDefinitionHandle
        for var i = 0; i <= levels; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("IStrEnc" + i.ToString() + "`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            ifaceDefs[i] = td
        }
        for var i = 0; i < levels; i++ {
            let nextCoded = CodedIndex.TypeDefOrRefOrSpec(ifaceDefs[i + 1])
            // Branch A: IStrEnc{i+1}<StrPair<T, ELEMENT_TYPE_STRING(0x0E)>>
            let sigA = BlobBuilder()
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(nextCoded)
            sigA.WriteCompressedInteger(1)
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(pairCoded)
            sigA.WriteCompressedInteger(2)
            sigA.WriteByte(0x13)
            sigA.WriteCompressedInteger(0)
            sigA.WriteByte(0x0E)
            let specA = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigA))
            metadata.AddInterfaceImplementation(ifaceDefs[i], specA)
            // Branch B: IStrEnc{i+1}<StrPair<T, CLASS TypeRef([netstandard]System.String)>>
            let sigB = BlobBuilder()
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(nextCoded)
            sigB.WriteCompressedInteger(1)
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(pairCoded)
            sigB.WriteCompressedInteger(2)
            sigB.WriteByte(0x13)
            sigB.WriteCompressedInteger(0)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(rogueStrCoded)
            let specB = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigB))
            metadata.AddInterfaceImplementation(ifaceDefs[i], specB)
        }
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticObjectEncodingDiamondAssembly(
        outputPath string,
        assemblyName string,
        levels int32
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let pairDef = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("ObjPair`2"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("A"), 0)
        metadata.AddGenericParameter(pairDef, GenericParameterAttributes.None, metadata.GetOrAddString("B"), 1)
        let pairCoded = CodedIndex.TypeDefOrRefOrSpec(pairDef)
        let objRefCoded = CodedIndex.TypeDefOrRefOrSpec(objectRef)
        let ifaceDefs = [levels + 1]TypeDefinitionHandle
        for var i = 0; i <= levels; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("IObjEnc" + i.ToString() + "`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            ifaceDefs[i] = td
        }
        for var i = 0; i < levels; i++ {
            let nextCoded = CodedIndex.TypeDefOrRefOrSpec(ifaceDefs[i + 1])
            // Branch A: IObjEnc{i+1}<ObjPair<T, ELEMENT_TYPE_OBJECT(0x1C)>>
            let sigA = BlobBuilder()
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(nextCoded)
            sigA.WriteCompressedInteger(1)
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(pairCoded)
            sigA.WriteCompressedInteger(2)
            sigA.WriteByte(0x13)
            sigA.WriteCompressedInteger(0)
            sigA.WriteByte(0x1C)
            let specA = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigA))
            metadata.AddInterfaceImplementation(ifaceDefs[i], specA)
            // Branch B: IObjEnc{i+1}<ObjPair<T, ELEMENT_TYPE_CLASS(0x12) TypeRef([System.Runtime]System.Object)>>
            let sigB = BlobBuilder()
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(nextCoded)
            sigB.WriteCompressedInteger(1)
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(pairCoded)
            sigB.WriteCompressedInteger(2)
            sigB.WriteByte(0x13)
            sigB.WriteCompressedInteger(0)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(objRefCoded)
            let specB = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigB))
            metadata.AddInterfaceImplementation(ifaceDefs[i], specB)
        }
        let peBuilder = System
            .Reflection
            .PortableExecutable
            .ManagedPEBuilder(
                System.Reflection.PortableExecutable.PEHeaderBuilder.CreateLibraryHeader(),
                System.Reflection.Metadata.Ecma335.MetadataRootBuilder(metadata),
                BlobBuilder()
            )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
        return outputPath
    }

    private func EmitSyntheticAliasDiamondAssembly(
        outputPath string,
        assemblyName string,
        levels int32,
        defAssemblyName string?,
        fwdAssemblyName string?,
        wrapTypeName string
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        var wrapCodedA = 0
        var wrapCodedB = 0
        if defAssemblyName != nil && fwdAssemblyName != nil {
            let defAsmRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(defAssemblyName),
                Version(0, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let fwdAsmRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(fwdAssemblyName),
                Version(0, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let refA = metadata.AddTypeReference(
                defAsmRef,
                default(StringHandle),
                metadata.GetOrAddString(wrapTypeName)
            )
            let refB = metadata.AddTypeReference(
                fwdAsmRef,
                default(StringHandle),
                metadata.GetOrAddString(wrapTypeName)
            )
            wrapCodedA = (MetadataTokens.GetRowNumber(refA) << 2) | 1
            wrapCodedB = (MetadataTokens.GetRowNumber(refB) << 2) | 1
        } else {
            let wrapDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString(wrapTypeName),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(wrapDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            let selfAsmRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let selfTypeRef = metadata.AddTypeReference(
                selfAsmRef,
                default(StringHandle),
                metadata.GetOrAddString(wrapTypeName)
            )
            wrapCodedA = MetadataTokens.GetRowNumber(wrapDef) << 2
            wrapCodedB = (MetadataTokens.GetRowNumber(selfTypeRef) << 2) | 1
        }
        let ifaces = [levels + 1]TypeDefinitionHandle
        for var i = 0; i <= levels; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("IAliasDiamond" + i.ToString() + "`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            ifaces[i] = td
        }
        for var i = 0; i < levels; i++ {
            let nextCoded = MetadataTokens.GetRowNumber(ifaces[i + 1]) << 2
            for wrapCoded in[]int32{wrapCodedA, wrapCodedB} {
                let sig = BlobBuilder()
                sig.WriteByte(0x15)
                sig.WriteByte(0x12)
                sig.WriteCompressedInteger(nextCoded)
                sig.WriteCompressedInteger(1)
                sig.WriteByte(0x15)
                sig.WriteByte(0x12)
                sig.WriteCompressedInteger(wrapCoded)
                sig.WriteCompressedInteger(1)
                sig.WriteByte(0x13)
                sig.WriteCompressedInteger(0)
                let ts = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sig))
                metadata.AddInterfaceImplementation(ifaces[i], ts)
            }
        }
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    @Fact
    func InMemoryMarkedFacadeWithTypeSpecAssemblyMetadataParentRejectsMalformedTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "InMemTsMarkerTarget_" + tag
        let facadeName = "InMemTsMarkerFacade_" + tag
        let targetPath = fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class InMemTsTargetApi {
    public static Branch<int,Empty<int>,Leaf<int>> Value;
}
`, targetName)
        let targetBytes = File.ReadAllBytes(targetPath)
        let facadeBytes = EmitSyntheticTypeSpecMarkerForwarderBytes(facadeName, targetName, "InMemTsTargetApi")
        let alc = AssemblyLoadContext("in-mem-ts-marker-test", isCollectible: true)
        try {
            let loadedTarget = alc.LoadFromStream(MemoryStream(targetBytes, writable: false))
            let loadedFacade = alc.LoadFromStream(MemoryStream(facadeBytes, writable: false))
            Assert.True(string.IsNullOrEmpty(loadedFacade.Location))
            Assert.Contains(
                loadedFacade.GetCustomAttributesData(),
                (a CustomAttributeData) -> a.AttributeType.FullName == "System.Reflection.AssemblyMetadataAttribute"
            )
            let snapshot = ReferenceResolver
                .CaptureHostAssemblies()
                .Append(loadedTarget)
                .Append(loadedFacade)
                .ToImmutableArray()
            using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
            let compilation = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree
                        .Parse(SourceText.From("package InMemTsMarkerConsumer\nfunc Main() { }\n"))
                )
            using let image = MemoryStream()
            let result = compilation.Emit(image)
            Assert.False(result.Success)
            let diagnostic = Assert.Single(
                result.Diagnostics.Where((item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630")
            )
            Assert.Contains(facadeName, diagnostic.Message, StringComparison.Ordinal)
        } finally {
            alc.Unload()
        }
    }

    private func EmitSyntheticTypeSpecMarkerForwarderBytes(
        assemblyName string,
        targetAssemblyName string,
        forwardedTypeName string
    ) []uint8 {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let targetRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString(targetAssemblyName),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrTypeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let tsBlob = BlobBuilder()
        tsBlob.WriteByte(0x12)
        tsBlob.WriteCompressedInteger((MetadataTokens.GetRowNumber(attrTypeRef) << 2) | 1)
        let attrTypeSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(tsBlob))
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrTypeSpec,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddExportedType(
            TypeAttributes.Public | cast[TypeAttributes](0x00200000),
            default(StringHandle),
            metadata.GetOrAddString(forwardedTypeName),
            targetRef,
            0
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func EmitSyntheticGenericInterfaceDiamondAssembly(
        outputPath string,
        assemblyName string,
        levels int32
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let wrapA = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("WrapA`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(wrapA, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
        let wrapB = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("WrapB`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddGenericParameter(wrapB, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
        let ifaces = [levels + 1]TypeDefinitionHandle
        for var i = 0; i <= levels; i++ {
            let td = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("IDiamond" + i.ToString() + "`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(td, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            ifaces[i] = td
        }
        let wrapACoded = MetadataTokens.GetRowNumber(wrapA) << 2
        let wrapBCoded = MetadataTokens.GetRowNumber(wrapB) << 2
        for var i = 0; i < levels; i++ {
            let nextCoded = MetadataTokens.GetRowNumber(ifaces[i + 1]) << 2
            let sigA = BlobBuilder()
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(nextCoded)
            sigA.WriteCompressedInteger(1)
            sigA.WriteByte(0x15)
            sigA.WriteByte(0x12)
            sigA.WriteCompressedInteger(wrapACoded)
            sigA.WriteCompressedInteger(1)
            sigA.WriteByte(0x13)
            sigA.WriteCompressedInteger(0)
            let tsA = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigA))
            metadata.AddInterfaceImplementation(ifaces[i], tsA)
            let sigB = BlobBuilder()
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(nextCoded)
            sigB.WriteCompressedInteger(1)
            sigB.WriteByte(0x15)
            sigB.WriteByte(0x12)
            sigB.WriteCompressedInteger(wrapBCoded)
            sigB.WriteCompressedInteger(1)
            sigB.WriteByte(0x13)
            sigB.WriteCompressedInteger(0)
            let tsB = metadata.AddTypeSpecification(metadata.GetOrAddBlob(sigB))
            metadata.AddInterfaceImplementation(ifaces[i], tsB)
        }
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    private func EmitSyntheticModuleScopedForwarderCycleHostAssembly(
        outputPath string,
        assemblyName string,
        definedTypeName string,
        forwardedBaseTypeName string,
        forwardTargetAssemblyName string
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        let moduleHandle = metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let targetAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString(forwardTargetAssemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        let localBaseRef = metadata.AddTypeReference(
            moduleHandle,
            default(StringHandle),
            metadata.GetOrAddString(forwardedBaseTypeName)
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString(definedTypeName),
            localBaseRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddExportedType(
            TypeAttributes.Public | cast[TypeAttributes](0x00200000),
            default(StringHandle),
            metadata.GetOrAddString(forwardedBaseTypeName),
            targetAsmRef,
            0
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    @Theory
    @InlineData("ptr-depth-at-limit", true)
    @InlineData("ptr-depth-over-limit", false)
    @InlineData("cached-typespec-depth-at-limit", true)
    @InlineData("cached-typespec-depth-over-limit", false)
    @InlineData("cached-typespec-dag-within-limit", true)
    @InlineData("cached-typespec-dag-over-limit", false)
    func MarkedAssemblyAcyclicSignatureBudgetsEnforceDepthAndDagLimits(scenario string, expectSuccess bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = EmitSyntheticSignatureBudgetAssembly(
            Path.Combine(fixture.Directory, "MarkedSigBudget_" + scenario + ".dll"),
            "MarkedSigBudget_" + scenario,
            scenario
        )
        let sourcePath = Path.Combine(fixture.Directory, "sig-budget-" + scenario + ".gs")
        let outputPath = Path.Combine(fixture.Directory, "sig-budget-" + scenario + ".dll")
        File.WriteAllText(sourcePath, "package SigBudgetConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + markedPath, sourcePath}
        )
        if expectSuccess {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        }
    }

    @Fact
    func HostAssemblyRawMetadataCaptureReusesWeaklyCachedSnapshot() {
        let hostAssembly = typeof(object).Assembly
        Assert.False(ReferenceResolver.TryGetLoadedAssemblyImage(hostAssembly, out _))
        Assert.True(ReferenceResolver.TryCaptureLoadedAssemblyMetadata(hostAssembly, out var first))
        Assert.True(ReferenceResolver.TryCaptureLoadedAssemblyMetadata(hostAssembly, out var second))
        Assert.True(first.IsRawMetadata)
        Assert.True(second.IsRawMetadata)
        Assert.True(object.ReferenceEquals(first.Bytes, second.Bytes))
        Assert.False(ReferenceResolver.TryGetLoadedAssemblyImage(hostAssembly, out _))
    }

    @Fact
    func MarkedAssemblyCrtpGenericInheritanceCompilesCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let markedPath = fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class CrtpBase<T> {
    public Branch<int, Leaf<int>, Leaf<int>> Value;
}
public sealed class CrtpDerived : CrtpBase<CrtpDerived> { }
public interface ICrtpNumber<TSelf> where TSelf : ICrtpNumber<TSelf> { }
public struct CrtpNum : ICrtpNumber<CrtpNum> { }
`, "MarkedCrtpAssembly")
        let (code, diagnostics) = fixture.TryCompile(
            "package CrtpConsumer\nfunc Main() { }\n",
            "crtp-consumer",
            true,
            "/reference:" + markedPath
        )
        Assert.True(code == 0, diagnostics)
    }

    private func EmitSyntheticIntraInheritanceCycleAssembly(
        outputPath string,
        assemblyName string,
        scenario string
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let row2 = MetadataTokens.TypeDefinitionHandle(2)
        let row3 = MetadataTokens.TypeDefinitionHandle(3)
        if scenario == "self-base" {
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString("SelfLoop"),
                row2,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
        } else if scenario == "mutual-base" {
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString("MutualA"),
                row3,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString("MutualB"),
                row2,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
        } else {
            let ifaceA = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("ICycleA"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let ifaceB = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                metadata.GetOrAddString("ICycleB"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddInterfaceImplementation(ifaceA, ifaceB)
            metadata.AddInterfaceImplementation(ifaceB, ifaceA)
        }
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    private func EmitSyntheticCrossBaseAssembly(
        outputPath string,
        assemblyName string,
        typeName string,
        baseAssemblyName string,
        baseTypeName string,
        marked bool
    ) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let baseAsmRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString(baseAssemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let baseTypeRef = metadata.AddTypeReference(
            baseAsmRef,
            default(StringHandle),
            metadata.GetOrAddString(baseTypeName)
        )
        if marked {
            let attrType = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System.Reflection"),
                metadata.GetOrAddString("AssemblyMetadataAttribute")
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type().String()
                    p.AddParameter().Type().String()
                }
            )
            let ctorRef = metadata.AddMemberReference(
                attrType,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob(ctorSig)
            )
            let attrBlob = BlobBuilder()
            attrBlob.WriteUInt16(1)
            attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
            attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
            attrBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        }
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString(typeName),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    private func EmitSyntheticSignatureBudgetAssembly(outputPath string, assemblyName string, scenario string) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("SigBudgetApi"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let fieldSig = BlobBuilder()
        fieldSig.WriteByte(0x06)
        if scenario == "ptr-depth-at-limit" || scenario == "ptr-depth-over-limit" {
            let count = if scenario == "ptr-depth-at-limit" {
                255
            } else {
                256
            }
            for var i = 0; i < count; i++ {
                fieldSig.WriteByte(0x0F)
            }
            fieldSig.WriteByte(0x08)
        } else if scenario == "cached-typespec-depth-at-limit" || scenario == "cached-typespec-depth-over-limit" {
            // TypeSpec #1: 98 PTRs -> I4 has Height=99, recorded Height=100.
            let tsBlob = BlobBuilder()
            for var i = 0; i < 98; i++ {
                tsBlob.WriteByte(0x0F)
            }
            tsBlob.WriteByte(0x08)
            metadata.AddTypeSpecification(metadata.GetOrAddBlob(tsBlob))
            // Field has prefix PTRs + CMOD_OPT(TypeSpec#1) + I4:
            // At depth = prefix, ValidateEntityHandle is called at depth = prefix + 1,
            // checking (prefix + 1) + 100 <= 256 -> prefix <= 155 passes, prefix == 156 fails!
            let prefix = if scenario == "cached-typespec-depth-at-limit" {
                155
            } else {
                156
            }
            for var i = 0; i < prefix; i++ {
                fieldSig.WriteByte(0x0F)
            }
            fieldSig.WriteByte(0x20)
            fieldSig.WriteCompressedInteger((1 << 2) | 2)
            fieldSig.WriteByte(0x08)
        } else {
            // Cached TypeSpec DAG expansion: TS_1 = I4 (Nodes=2); TS_{k+1} = CMOD_OPT(TS_k) CMOD_OPT(TS_k) I4 (Nodes = 2*n_k + 4).
            // k=12 -> 12284 <= 16384 (passes); k=13 -> 24572 > 16384 (fails with GS0630).
            let levels = if scenario == "cached-typespec-dag-within-limit" {
                12
            } else {
                13
            }
            metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x08}))
            for var k = 2; k <= levels; k++ {
                let prevCoded = ((k - 1) << 2) | 2
                let b = BlobBuilder()
                b.WriteByte(0x20)
                b.WriteCompressedInteger(prevCoded)
                b.WriteByte(0x20)
                b.WriteCompressedInteger(prevCoded)
                b.WriteByte(0x08)
                metadata.AddTypeSpecification(metadata.GetOrAddBlob(b))
            }
            fieldSig.WriteByte(0x20)
            fieldSig.WriteCompressedInteger((levels << 2) | 2)
            fieldSig.WriteByte(0x08)
        }
        metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.Static,
            metadata.GetOrAddString("Value"),
            metadata.GetOrAddBlob(fieldSig)
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    private func EmitSyntheticTypeSpecCycleAssembly(outputPath string, assemblyName string) string {
        let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let attrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            attrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            metadata.GetOrAddString("TypeSpecCycleNs"),
            metadata.GetOrAddString("TypeSpecCycleApi"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeSpecification(metadata.GetOrAddBlob([]uint8{0x20, 0x06, 0x08}))
        metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.Static,
            metadata.GetOrAddString("Bad"),
            metadata.GetOrAddBlob([]uint8{0x06, 0x20, 0x06, 0x08})
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
        return outputPath
    }

    @Fact
    func ConcurrentDirectStreamPreloadCannotRegisterAlteredIlAsCapturedImage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "IlRaceTarget_" + tag
        let facadeName = "IlRaceFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ilrace-probe")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class IlRaceApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static int Tag() => 0x11223344;
}
`, targetName), probeTargetPath)
        let v1Bytes = File.ReadAllBytes(probeTargetPath)
        let v2Bytes = cast[[]uint8](v1Bytes.Clone())
        let oldImm = []uint8{0x44, 0x33, 0x22, 0x11}
        let newImm = []uint8{0x88, 0x77, 0x66, 0x55}
        let immOffset = v2Bytes.AsSpan().IndexOf(oldImm.AsSpan())
        Assert.True(immOffset >= 0)
        newImm.AsSpan().CopyTo(v2Bytes.AsSpan(immOffset, 4))
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(IlRaceApi))]
`, facadeName, probeTargetPath), facadePath)
        let snapshot = ReferenceResolver.CaptureHostAssemblies()
        let targetId = GSharp
            .Core
            .CodeAnalysis
            .Symbols
            .AssemblyIdentity(targetName, Version(0, 0, 0, 0), string.Empty, ImmutableArray[uint8].Empty)
        for var attempt = 0; attempt < 200; attempt++ {
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{facadePath}, snapshot)
            let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == facadeName)
            Assert.True(resolver.TryResolveForwarderTarget(facade, targetId, out var resolved, out var missingImage))
            Assert.False(missingImage)
            let alc = AssemblyLoadContext.GetLoadContext(facade)!!
            let loadCaptured = alc
                .GetType()
                .GetMethod("LoadFromCapturedBytes", BindingFlags.Instance | BindingFlags.NonPublic)!!
            using let start = Barrier(2)
            var preloaded Assembly? = nil
            let jitter = attempt % 25
            let worker = Task.Run(
                () -> {
                    start.SignalAndWait()
                    if jitter > 0 {
                        Thread.SpinWait(jitter * 4)
                    }
                    preloaded = alc.LoadFromStream(MemoryStream(v2Bytes, writable: false))
                }
            )
            var capturedAsm Assembly? = nil
            var rejected = false
            start.SignalAndWait()
            try {
                capturedAsm = cast[Assembly](loadCaptured.Invoke(alc, []object? {probeTargetPath, v1Bytes})!!)
            } catch (ex TargetInvocationException) when ex.InnerException is InvalidDataException {
                rejected = true
            }
            worker.GetAwaiter().GetResult()
            let loadedPreload = preloaded!!
            let preloadTag = cast[int32](loadedPreload.GetType("IlRaceApi")!!.GetMethod("Tag")!!.Invoke(nil, nil)!!)
            if rejected {
                // Concurrent altered-IL preload won the bind; LoadFromCapturedBytes rejected it and left it unregistered.
                Assert.Equal(0x55667788, preloadTag)
                Assert.False(ReferenceResolver.TryGetLoadedAssemblyImage(loadedPreload, out _))
            } else {
                // Fresh load of v1Bytes won the bind; the executing code MUST be v1 (0x11223344), never altered v2.
                Assert.NotNull(capturedAsm)
                let resolvedTag = cast[int32](
                    capturedAsm!!.GetType("IlRaceApi")!!.GetMethod("Tag")!!.Invoke(nil, nil)!!
                )
                Assert.Equal(0x11223344, resolvedTag)
                Assert.Equal(0x11223344, preloadTag)
                Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(capturedAsm!!, out var stored))
                Assert.True(stored.AsSpan().SequenceEqual(v1Bytes))
            }
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func RuntimeResolverTwoHopHostReuseTracksHostTargetContext(hostTargetMalformed bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "ReuseTarget_" + tag
        let middleName = "ReuseMiddle_" + tag
        let anchorName = "ReuseAnchor_" + tag
        let outerName = "ReuseOuter_" + tag
        let hostDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "host-reuse")).FullName
        let driverDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "driver-reuse")).FullName
        let hostShape = if hostTargetMalformed {
            "Branch<int,Empty<int>,Leaf<int>>"
        } else {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        }
        let driverShape = if hostTargetMalformed {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<int,Empty<int>,Leaf<int>>"
        }
        let hostTargetPath = Path.Combine(hostDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class ReuseApi {
    public static ` + hostShape + ` Value;
}
`, targetName), hostTargetPath)
        let hostMiddlePath = Path.Combine(hostDir, middleName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: TypeForwardedTo(typeof(ReuseApi))]
`, middleName, hostTargetPath), hostMiddlePath)
        let anchorPath = Path.Combine(hostDir, anchorName + ".dll")
        File.Move(fixture.CompileCSharp("public static class ReuseAnchor { }", anchorName), anchorPath)
        let driverTargetPath = Path.Combine(driverDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyVersion("1.0.0.0")]
public static class ReuseApi {
    public static ` + driverShape + ` Value;
}
`, targetName), driverTargetPath)
        // Outer forwards explicitly to Middle (not short-circuited to Target).
        let outerPath = EmitSyntheticForwarderAssembly(
            Path.Combine(driverDir, outerName + ".dll"),
            outerName,
            middleName,
            "",
            "ReuseApi",
            marked: true
        )
        // Run Default-ALC path loads in an isolated child process so Windows releases file
        // mappings before Fixture.Dispose deletes the temporary workspace.
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var hostTarget = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
var hostMiddle = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[1]);
var anchor = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[2]);
var valuesOwner = typeof(Gsharp.Values.Slice<int>).Assembly;
if (hostTarget == null || hostMiddle == null || anchor == null || valuesOwner == null) {
    Console.Error.WriteLine("failed to load host assemblies");
    return 2;
}
var snapshot = ReferenceResolver.CaptureHostAssemblies();
using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[3], args[4], args[2] }, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package HostReuseConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "HostReuseChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{hostTargetPath, hostMiddlePath, anchorPath, outerPath, driverTargetPath}
        )
        let lines = output.ReplaceLineEndings("\n").Split('\n', StringSplitOptions.RemoveEmptyEntries)
        if hostTargetMalformed {
            Assert.Equal(1, exitCode)
            let diagnosticLine = Assert.Single(
                lines,
                (line string) -> line.StartsWith("DIAG:GS0630:", StringComparison.Ordinal)
            )
            Assert.StartsWith("DIAG:GS0630:0:", diagnosticLine, StringComparison.Ordinal)
            Assert.Contains("noncanonical", diagnosticLine, StringComparison.Ordinal)
        } else {
            Assert.True(exitCode == 0, output)
            Assert.Contains("SUCCESS", lines)
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func EscapedNameWithCrossAssemblyForwarderCycleDoesNotOverflow(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let prefix = if marked {
            "MarkedEscapedFwdCycle"
        } else {
            "UnmarkedEscapedFwdCycle"
        }
        let aPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, prefix + "A.dll"),
            prefix + "A",
            prefix + "B",
            "",
            "LoopApi",
            marked: marked,
            extraDefinedTypeName: "Odd[Name"
        )
        let bPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, prefix + "B.dll"),
            prefix + "B",
            prefix + "A",
            "",
            "LoopApi",
            marked: false
        )
        let sourcePath = Path.Combine(fixture.Directory, "escaped-fwd-cycle-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "escaped-fwd-cycle-consumer.dll")
        File.WriteAllText(sourcePath, "package EscapedFwdCycleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + aPath, "/reference:" + bPath, sourcePath}
        )
        if marked {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
            Assert.Contains("cyclic", output, StringComparison.Ordinal)
        } else {
            Assert.True(exitCode == 0, output)
        }
    }

    @Fact
    func ProbedForwarderTargetLoadsCapturedImageEvenIfFileChangesOnDisk() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "probe-toctou")).FullName
        let stagingDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "probe-staging")).FullName
        let v1Path = Path.Combine(probeDir, "ToctouTarget.dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class ToctouApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "ToctouTarget"), v1Path)
        let v2Path = Path.Combine(stagingDir, "ToctouTarget.dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class ToctouApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static class InjectedBadNested {
        public static Branch<int,Empty<int>,Leaf<int>> Bad;
    }
}
`, "ToctouTarget"), v2Path)
        let facadePath = Path.Combine(probeDir, "ToctouFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(ToctouApi))]
`, "ToctouFacade", v1Path), facadePath)
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            []string{facadePath},
            ReferenceResolver.CaptureHostAssemblies()
        )
        let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == "ToctouFacade")
        let targetId = GSharp
            .Core
            .CodeAnalysis
            .Symbols
            .AssemblyIdentity("ToctouTarget", Version(0, 0, 0, 0), string.Empty, ImmutableArray[uint8].Empty)
        Assert.True(resolver.TryResolveForwarderTarget(facade, targetId, out var resolved, out var missingImage))
        Assert.False(missingImage)
        Assert.NotNull(resolved)
        // Swap the probed DLL on disk after preflight captured its bytes.
        File.Copy(v2Path, v1Path, overwrite: true)
        File.SetLastWriteTimeUtc(v1Path, DateTime.UtcNow.AddSeconds(10))
        let resolvedType = resolved.ResolveType("ToctouApi")
        Assert.NotNull(resolvedType)
        Assert.Null(resolvedType!!.GetNestedType("InjectedBadNested"))
    }

    @Fact
    func ProbedForwarderTargetRejectsMismatchedReusedHostAssembly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "MismatchReuseTarget_" + tag
        let facadeName = "MismatchReuseFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "probe-mismatch")).FullName
        let stagingDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "probe-mismatch-stage")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class MismatchApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), probeTargetPath)
        let v2Path = Path.Combine(stagingDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class MismatchApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static class InjectedBadNested {
        public static Branch<int,Empty<int>,Leaf<int>> Bad;
    }
}
`, targetName), v2Path)
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(MismatchApi))]
`, facadeName, probeTargetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[0] }, ReferenceResolver.CaptureHostAssemblies());
var facade = resolver.Assemblies.Single(a => a.GetName().Name == args[3]);
var coreAsm = typeof(ReferenceResolver).Assembly;
var identityType = coreAsm.GetType("GSharp.Core.CodeAnalysis.Symbols.AssemblyIdentity", throwOnError: true)!;
var targetId = Activator.CreateInstance(
    identityType,
    BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
    null,
    new object[] { args[4], new Version(0, 0, 0, 0), string.Empty, ImmutableArray<byte>.Empty },
    null
)!;
var tryResolve = typeof(ReferenceResolver).GetMethod(
    "TryResolveForwarderTarget",
    BindingFlags.Instance | BindingFlags.NonPublic
)!;
var invokeArgs = new object?[] { facade, targetId, null, false };
var ok = (bool)tryResolve.Invoke(resolver, invokeArgs)!;
var resolved = invokeArgs[2];
if (!ok || resolved == null) {
    Console.Error.WriteLine("preflight failed");
    return 2;
}
File.Copy(args[2], args[1], overwrite: true);
var reused = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[1]);
if (reused == null) {
    Console.Error.WriteLine("host load failed");
    return 3;
}
var resolveType = resolved.GetType().GetMethod("ResolveType", BindingFlags.Instance | BindingFlags.NonPublic)!;
try {
    resolveType.Invoke(resolved, new object[] { "MismatchApi" });
    Console.WriteLine("UNEXPECTED_SUCCESS");
    return 4;
} catch (TargetInvocationException ex) when (ex.InnerException is InvalidDataException inner) {
    Console.WriteLine("REJECTED:" + inner.Message);
    return 0;
}
`, "MismatchReuseChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{facadePath, probeTargetPath, v2Path, facadeName, targetName}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("REJECTED:", output, StringComparison.Ordinal)
        Assert.Contains("changed after preflight", output, StringComparison.Ordinal)
    }

    @Fact
    func ImplicitDependencyLoadRejectsMismatchedDefaultHostAssembly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "ImplicitTarget_" + tag
        let facadeName = "ImplicitFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "implicit-probe")).FullName
        let stagingDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "implicit-stage")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class ImplicitApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), probeTargetPath)
        let v2Path = Path.Combine(stagingDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class ImplicitApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static class InjectedBadNested {
        public static Branch<int,Empty<int>,Leaf<int>> Bad;
    }
}
`, targetName), v2Path)
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(ImplicitApi))]
`, facadeName, probeTargetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[0] }, ReferenceResolver.CaptureHostAssemblies());
var facade = resolver.Assemblies.Single(a => a.GetName().Name == args[3]);
var coreAsm = typeof(ReferenceResolver).Assembly;
var identityType = coreAsm.GetType("GSharp.Core.CodeAnalysis.Symbols.AssemblyIdentity", throwOnError: true)!;
var targetId = Activator.CreateInstance(
    identityType,
    BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
    null,
    new object[] { args[4], new Version(0, 0, 0, 0), string.Empty, ImmutableArray<byte>.Empty },
    null
)!;
var tryResolve = typeof(ReferenceResolver).GetMethod(
    "TryResolveForwarderTarget",
    BindingFlags.Instance | BindingFlags.NonPublic
)!;
var invokeArgs = new object?[] { facade, targetId, null, false };
if (!(bool)tryResolve.Invoke(resolver, invokeArgs)! || invokeArgs[2] == null) {
    Console.Error.WriteLine("preflight failed");
    return 2;
}
File.Copy(args[2], args[1], overwrite: true);
var reused = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[1]);
if (reused == null) {
    Console.Error.WriteLine("host load failed");
    return 3;
}
try {
    // Trigger implicit CoreCLR dependency binding through DriverReferenceLoadContext.Load
    // (NOT ResolvedForwarderTarget.ResolveType). Returning null from Load would fall back
    // to AssemblyLoadContext.Default and bind the rejected v2 assembly.
    var resolved = facade.GetType("ImplicitApi", throwOnError: true);
    Console.WriteLine("UNEXPECTED_BIND:" + (resolved?.GetNestedType("InjectedBadNested") != null));
    return 4;
} catch (FileLoadException ex) when (ex.InnerException is InvalidDataException inner) {
    Console.WriteLine("REJECTED:" + inner.Message);
    return 0;
}
`, "ImplicitLoadRejectChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{facadePath, probeTargetPath, v2Path, facadeName, targetName}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("REJECTED:", output, StringComparison.Ordinal)
        Assert.Contains("changed after preflight", output, StringComparison.Ordinal)
    }

    @Fact
    func ProbedForwarderLoadRejectsSameIdentitySameMvidDifferentPathAssembly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "SameMvidTarget_" + tag
        let facadeName = "SameMvidFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "same-mvid-probe")).FullName
        let otherDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "same-mvid-other")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class SameMvidApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), probeTargetPath)
        let otherTargetPath = Path.Combine(otherDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class SameMvidApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static class InjectedBadNested {
        public static Branch<int,Empty<int>,Leaf<int>> Bad;
    }
}
`, targetName), otherTargetPath)
        // Patch otherTargetPath so its MVID matches probeTargetPath while keeping distinct metadata/types.
        let v1Bytes = File.ReadAllBytes(probeTargetPath)
        let v2Bytes = File.ReadAllBytes(otherTargetPath)
        let v1Mvid = ReadPeModuleVersionId(v1Bytes).ToByteArray()
        let v2Mvid = ReadPeModuleVersionId(v2Bytes).ToByteArray()
        let mvidOffset = v2Bytes.AsSpan().IndexOf(v2Mvid.AsSpan())
        Assert.True(mvidOffset >= 0)
        v1Mvid.AsSpan().CopyTo(v2Bytes.AsSpan(mvidOffset, 16))
        File.WriteAllBytes(otherTargetPath, v2Bytes)
        Assert.Equal(ReadPeModuleVersionId(v1Bytes), ReadPeModuleVersionId(File.ReadAllBytes(otherTargetPath)))
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(SameMvidApi))]
`, facadeName, probeTargetPath), facadePath)
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            []string{facadePath},
            ReferenceResolver.CaptureHostAssemblies()
        )
        let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == facadeName)
        let targetId = GSharp
            .Core
            .CodeAnalysis
            .Symbols
            .AssemblyIdentity(targetName, Version(0, 0, 0, 0), string.Empty, ImmutableArray[uint8].Empty)
        Assert.True(resolver.TryResolveForwarderTarget(facade, targetId, out var resolved, out var missingImage))
        Assert.False(missingImage)
        Assert.NotNull(resolved)
        // Load the different-path assembly with the same identity and same MVID into the same
        // DriverReferenceLoadContext after preflight captured v1Bytes.
        let alc = AssemblyLoadContext.GetLoadContext(facade)!!
        let loadReference = alc.GetType().GetMethod("LoadReference", BindingFlags.Instance | BindingFlags.Public)!!
        let otherLoaded = cast[Assembly](loadReference.Invoke(alc, []object? {otherTargetPath})!!)
        Assert.Equal(ReadPeModuleVersionId(v1Bytes), otherLoaded.ManifestModule.ModuleVersionId)
        let ex = Assert.Throws[InvalidDataException](() -> resolved.ResolveType("SameMvidApi"))
        Assert.Contains("changed after preflight", ex.Message, StringComparison.Ordinal)
        // Existing assembly's registered image must NOT be overwritten with v1Bytes.
        Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(otherLoaded, out var storedImage))
        Assert.True(storedImage.AsSpan().SequenceEqual(v2Bytes))
    }

    @Fact
    func ImplicitDependencyLoadUsesCapturedBytesAfterProbeFileDeleted() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "DeletedProbeTarget_" + tag
        let facadeName = "DeletedProbeFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "deleted-probe")).FullName
        let defaultDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "deleted-default")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class DeletedProbeApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), probeTargetPath)
        let defaultTargetPath = Path.Combine(defaultDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class DeletedProbeApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static class InjectedBadNested {
        public static Branch<int,Empty<int>,Leaf<int>> Bad;
    }
}
`, targetName), defaultTargetPath)
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(DeletedProbeApi))]
`, facadeName, probeTargetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[0] }, ReferenceResolver.CaptureHostAssemblies());
var facade = resolver.Assemblies.Single(a => a.GetName().Name == args[3]);
var coreAsm = typeof(ReferenceResolver).Assembly;
var identityType = coreAsm.GetType("GSharp.Core.CodeAnalysis.Symbols.AssemblyIdentity", throwOnError: true)!;
var targetId = Activator.CreateInstance(
    identityType,
    BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
    null,
    new object[] { args[4], new Version(0, 0, 0, 0), string.Empty, ImmutableArray<byte>.Empty },
    null
)!;
var tryResolve = typeof(ReferenceResolver).GetMethod(
    "TryResolveForwarderTarget",
    BindingFlags.Instance | BindingFlags.NonPublic
)!;
var invokeArgs = new object?[] { facade, targetId, null, false };
if (!(bool)tryResolve.Invoke(resolver, invokeArgs)! || invokeArgs[2] == null) {
    Console.Error.WriteLine("preflight failed");
    return 2;
}
// Delete the original probed DLL after preflight and load a different copy into Default ALC.
File.Delete(args[1]);
var defaultLoaded = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[2]);
if (defaultLoaded == null) {
    Console.Error.WriteLine("default load failed");
    return 3;
}
// Implicit CoreCLR dependency binding must still load the preflight-captured probe bytes
// instead of returning null and falling back to AssemblyLoadContext.Default.
var resolved = facade.GetType("DeletedProbeApi", throwOnError: true)!;
var hasInjected = resolved.GetNestedType("InjectedBadNested") != null;
Console.WriteLine("HAS_INJECTED:" + hasInjected);
return hasInjected ? 4 : 0;
`, "DeletedProbeChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{facadePath, probeTargetPath, defaultTargetPath, facadeName, targetName}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("HAS_INJECTED:False", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ProbedForwarderLoadRejectsIlOnlyMutationWithSameMvidAndMetadata(unregisteredStreamPreload bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "IlMutTarget_" + tag
        let facadeName = "IlMutFacade_" + tag
        let probeDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ilmut-probe")).FullName
        let otherDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ilmut-other")).FullName
        let probeTargetPath = Path.Combine(probeDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class IlMutApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
    public static int Tag() => 0x11223344;
}
`, targetName), probeTargetPath)
        let v1Bytes = File.ReadAllBytes(probeTargetPath)
        let v2Bytes = cast[[]uint8](v1Bytes.Clone())
        // Mutate ONLY the 4-byte ldc.i4 immediate in IL (identical metadata tables and MVID).
        let oldImm = []uint8{0x44, 0x33, 0x22, 0x11}
        let newImm = []uint8{0x88, 0x77, 0x66, 0x55}
        let immOffset = v2Bytes.AsSpan().IndexOf(oldImm.AsSpan())
        Assert.True(immOffset >= 0)
        newImm.AsSpan().CopyTo(v2Bytes.AsSpan(immOffset, 4))
        Assert.False(v1Bytes.AsSpan().SequenceEqual(v2Bytes))
        Assert.Equal(ReadPeModuleVersionId(v1Bytes), ReadPeModuleVersionId(v2Bytes))
        let otherTargetPath = Path.Combine(otherDir, targetName + ".dll")
        File.WriteAllBytes(otherTargetPath, v2Bytes)
        let facadePath = Path.Combine(probeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(IlMutApi))]
`, facadeName, probeTargetPath), facadePath)
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            []string{facadePath},
            ReferenceResolver.CaptureHostAssemblies()
        )
        let facade = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == facadeName)
        let targetId = GSharp
            .Core
            .CodeAnalysis
            .Symbols
            .AssemblyIdentity(targetName, Version(0, 0, 0, 0), string.Empty, ImmutableArray[uint8].Empty)
        Assert.True(resolver.TryResolveForwarderTarget(facade, targetId, out var resolved, out var missingImage))
        Assert.False(missingImage)
        Assert.NotNull(resolved)
        let alc = AssemblyLoadContext.GetLoadContext(facade)!!
        let otherLoaded = if unregisteredStreamPreload {
            alc.LoadFromStream(MemoryStream(v2Bytes, writable: false))
        } else {
            let loadReference = alc.GetType().GetMethod("LoadReference", BindingFlags.Instance | BindingFlags.Public)!!
            cast[Assembly](loadReference.Invoke(alc, []object? {otherTargetPath})!!)
        }
        Assert.Equal(0x55667788, cast[int32](otherLoaded.GetType("IlMutApi")!!.GetMethod("Tag")!!.Invoke(nil, nil)!!))
        let ex = Assert.Throws[InvalidDataException](() -> resolved.ResolveType("IlMutApi"))
        Assert.Contains("changed after preflight", ex.Message, StringComparison.Ordinal)
        if unregisteredStreamPreload {
            Assert.False(ReferenceResolver.TryGetLoadedAssemblyImage(otherLoaded, out _))
        } else {
            Assert.True(ReferenceResolver.TryGetLoadedAssemblyImage(otherLoaded, out var storedImage))
            Assert.True(storedImage.AsSpan().SequenceEqual(v2Bytes))
        }
    }

    private func ReadPeModuleVersionId(peBytes []uint8) Guid {
        using let pe = PEReader(MemoryStream(peBytes, writable: false))
        let reader = pe.GetMetadataReader()
        return reader.GetGuid(reader.GetModuleDefinition().Mvid)
    }

    @Fact
    func HostLoadedMarkedFacadeUsesLoadedModuleMetadataEvenAfterDiskReplacement() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tag = Guid.NewGuid().ToString("N")
        let targetName = "AtomicTarget_" + tag
        let facadeName = "AtomicFacade_" + tag
        let liveDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "atomic-live")).FullName
        let cleanDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "atomic-clean")).FullName
        let liveTargetPath = Path.Combine(liveDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class AtomicApi {
    public static Branch<int,Empty<int>,Leaf<int>> Value;
}
`, targetName), liveTargetPath)
        let liveFacadePath = Path.Combine(liveDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(AtomicApi))]
`, facadeName, liveTargetPath), liveFacadePath)
        let cleanTargetPath = Path.Combine(cleanDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class AtomicApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, targetName), cleanTargetPath)
        let cleanFacadePath = Path.Combine(cleanDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public static class CleanReplacement { }
`, facadeName), cleanFacadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var loadedTarget = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
var loadedFacade = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[1]);
var valuesOwner = typeof(Gsharp.Values.Slice<int>).Assembly;
if (loadedTarget == null || loadedFacade == null || valuesOwner == null) {
    Console.Error.WriteLine("failed to load host assemblies");
    return 2;
}
if (!OperatingSystem.IsWindows()) {
    File.Move(args[2], args[0], overwrite: true);
    File.Move(args[3], args[1], overwrite: true);
}
var snapshot = ReferenceResolver.CaptureHostAssemblies();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package AtomicReplaceConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "AtomicReplaceChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{liveTargetPath, liveFacadePath, cleanTargetPath, cleanFacadePath}
        )
        let lines = output.ReplaceLineEndings("\n").Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(1, exitCode)
        let diagnosticLine = Assert.Single(
            lines,
            (line string) -> line.StartsWith("DIAG:GS0630:", StringComparison.Ordinal)
        )
        Assert.StartsWith("DIAG:GS0630:0:", diagnosticLine, StringComparison.Ordinal)
        Assert.Contains("noncanonical", diagnosticLine, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(true, true)
    @InlineData(false, true)
    func CyclicNestedTypeDefinitionFailsClosedWhenMarkedAndStaysSafeWhenUnmarked(marked bool, escapedBeforeCycle bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = (
            if marked {
                "Marked"
            } else {
                "Unmarked"
            }
        ) +
            (
                if escapedBeforeCycle {
                    "EscapedCyclicNested5236"
                } else {
                    "CyclicNested5236"
                }
            )
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitCyclicNestedTypeAssembly(dllPath, asmName, marked, escapedBeforeCycle)
        let sourcePath = Path.Combine(fixture.Directory, "cyclic-nested-consumer.gs")
        let outputPath = Path.Combine(fixture.Directory, "cyclic-nested-consumer.dll")
        File.WriteAllText(sourcePath, "package CyclicNestedConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + dllPath, sourcePath}
        )
        if marked {
            Assert.Equal(1, exitCode)
            Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
            Assert.Contains("complexity limit", output, StringComparison.Ordinal)
        } else {
            Assert.True(exitCode == 0, output)
        }
    }

    @Theory
    @InlineData("path")
    @InlineData("registered-stream")
    @InlineData("unregistered-stream")
    func MarkedExternalMlcCyclicNestedClassInHostSnapshotFailsClosedBeforeReflection(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "ExternalMlcCyclicNestedMarked_" + mode.Replace("-", "_")
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitCyclicNestedTypeAssembly(dllPath, asmName, true, false)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
tpaPaths.Add(args[0]);
using var mlc = new MetadataLoadContext(new PathAssemblyResolver(tpaPaths));
var bytes = File.ReadAllBytes(args[0]);
var externalAsm = args[1] == "path"
    ? mlc.LoadFromAssemblyPath(args[0])
    : mlc.LoadFromByteArray(bytes);
if (args[1] == "registered-stream") {
    var reg = typeof(ReferenceResolver).GetMethod("RegisterAssemblyImage", BindingFlags.Static | BindingFlags.NonPublic)!;
    reg.Invoke(null, new object[] { externalAsm, bytes });
}
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalAsm).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package ExternalMlcCycleConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "ExternalMlcCyclicNestedChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(fixture.Directory, runnerPath, []string{dllPath, mode})
        Assert.Equal(1, exitCode)
        Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
        if mode == "unregistered-stream" {
            Assert.Contains("metadata image is unavailable", output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ExternalMlcValidUnmarkedAssemblyWithRegisteredImageResolvesPublicTypes(loadFromBytes bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let libPath = fixture.CompileCSharp(`
public static class ValidExternalApi {
    public static int Answer() => 42;
}
`, if loadFromBytes {
                "ValidExternalBytesLib"
            } else {
                "ValidExternalDeletedLib"
            })
        let bytes = File.ReadAllBytes(libPath)
        let tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList()
        if !loadFromBytes {
            tpaPaths.Add(libPath)
        }
        using let mlc = MetadataLoadContext(PathAssemblyResolver(tpaPaths))
        let externalAsm = if loadFromBytes {
            mlc.LoadFromByteArray(bytes)
        } else {
            // The MLC owns this stream until it is disposed. FileShare.Delete lets the file be
            // deleted while it is open, also on Windows, where a path-loaded image is mapped
            // and cannot be deleted (#6660).
            let loaded = mlc.LoadFromStream(
                FileStream(libPath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete)
            )
            Assert.Equal(libPath, loaded.Location)
            File.Delete(libPath)
            Assert.False(File.Exists(libPath))
            loaded
        }
        Assert.True(ReferenceResolver.RegisterAssemblyImage(externalAsm, bytes))
        let snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalAsm).ToImmutableArray()
        using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
        Assert.True(resolver.TryResolveType("ValidExternalApi", out var resolvedType))
        Assert.Equal(externalAsm, resolvedType.Assembly)
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(true, true)
    func ExternalMlcAssemblyAttributeCyclicNestedDeclaringTypeDoesNotOverflow(marked bool, loadFromStream bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "ExternalMlcCyclicAttr_" +
            (
                if marked {
                    "Marked"
                } else {
                    "Unmarked"
                }
            ) +
            "_" +
            (
                if loadFromStream {
                    "Stream"
                } else {
                    "Path"
                }
            )
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitCyclicNestedAssemblyAttributeAssembly(dllPath, asmName, marked)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
tpaPaths.Add(args[0]);
using var mlc = new MetadataLoadContext(new PathAssemblyResolver(tpaPaths));
var externalAsm = args[1] == "stream"
    ? mlc.LoadFromByteArray(File.ReadAllBytes(args[0]))
    : mlc.LoadFromAssemblyPath(args[0]);
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalAsm).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package ExternalMlcCyclicAttrConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "ExternalMlcCyclicAttrChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{
                dllPath,
                if loadFromStream {
                    "stream"
                } else {
                    "path"
                }
            }
        )
        if marked {
            Assert.Equal(1, exitCode)
            Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
            Assert.Contains("metadata image is unavailable", output, StringComparison.Ordinal)
        } else {
            Assert.True(exitCode == 0, output)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ExternalMlcMalformedAssemblyMetadataAttributeDoesNotOverflow(loadFromStream bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if loadFromStream {
            "ExternalMlcBadMarkerStream"
        } else {
            "ExternalMlcBadMarkerPath"
        }
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitMalformedNestedObjectAssemblyMetadataAssembly(dllPath, asmName)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
tpaPaths.Add(args[0]);
using var mlc = new MetadataLoadContext(new PathAssemblyResolver(tpaPaths));
var externalAsm = args[1] == "stream"
    ? mlc.LoadFromByteArray(File.ReadAllBytes(args[0]))
    : mlc.LoadFromAssemblyPath(args[0]);
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalAsm).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package ExternalMlcBadMarkerConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "ExternalMlcBadMarkerChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{
                dllPath,
                if loadFromStream {
                    "stream"
                } else {
                    "path"
                }
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
        if loadFromStream {
            Assert.Contains("metadata image is unavailable", output, StringComparison.Ordinal)
        }
    }

    @Fact
    func ExternalMlcInaccessibleBackingFileDoesNotBreakUnrelatedTypeLookup() {
        if OperatingSystem.IsWindows() {
            return
        }
        using let fixture = NativeSliceLanguageTests.Fixture()
        let libPath = fixture.CompileCSharp(`
public static class InaccessibleExternalApi {
    public static int Value() => 1;
}
`, "InaccessibleExternalMlcLib")
        let tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList()
        tpaPaths.Add(libPath)
        using let mlc = MetadataLoadContext(PathAssemblyResolver(tpaPaths))
        let externalAsm = mlc.LoadFromAssemblyPath(libPath)
        File.SetUnixFileMode(libPath, UnixFileMode.None)
        try {
            let snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalAsm).ToImmutableArray()
            using let resolver = ReferenceResolver.WithRuntimeReferences(nil, snapshot)
            Assert.True(resolver.TryResolveType("System.String", out var strType))
            Assert.Equal("System.String", strType.FullName)
        } finally {
            File.SetUnixFileMode(libPath, UnixFileMode.UserRead | UnixFileMode.UserWrite)
        }
    }

    @Fact
    func MarkedAssemblyWithMetadataBearingSecondaryModuleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "MarkedMultiModuleHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticMultiModuleManifestAssembly(dllPath, asmName)
        let sourcePath = Path.Combine(fixture.Directory, "multi-module.gs")
        let outputPath = Path.Combine(fixture.Directory, "multi-module.out.dll")
        File.WriteAllText(sourcePath, "package MultiModuleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + dllPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("multi-module fixed-array assemblies are not supported", output, StringComparison.Ordinal)
    }

    @Fact
    func RegisteredExternalMlcFacadeCannotBeShadowedByCleanDefaultTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cleanDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ext-mlc-clean")).FullName
        let badDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ext-mlc-bad")).FullName
        let cleanTarget = Path.Combine(cleanDir, "ExtMlcShadowTarget.dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class ShadowApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "ExtMlcShadowTarget"), cleanTarget)
        let badTarget = Path.Combine(badDir, "ExtMlcShadowTarget.dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class ShadowApi {
    public static Branch<int,Empty<int>,Leaf<int>> Value;
}
`, "ExtMlcShadowTarget"), badTarget)
        let facadePath = Path.Combine(badDir, "ExtMlcShadowFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(ShadowApi))]
`, "ExtMlcShadowFacade", badTarget), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var cleanDefault = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
if (cleanDefault == null) return 2;
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
tpaPaths.Add(args[1]);
tpaPaths.Add(args[2]);
using var mlc = new MetadataLoadContext(new PathAssemblyResolver(tpaPaths));
var facadeBytes = File.ReadAllBytes(args[2]);
var externalFacade = mlc.LoadFromByteArray(facadeBytes);
var reg = typeof(ReferenceResolver).GetMethod("RegisterAssemblyImage", BindingFlags.Static | BindingFlags.NonPublic)!;
reg.Invoke(null, new object[] { externalFacade, facadeBytes });
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalFacade).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package ExtMlcShadowConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("UNEXPECTED_SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "ExtMlcShadowChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{cleanTarget, badTarget, facadePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
        Assert.Contains("metadata image is unavailable", output, StringComparison.Ordinal)
    }

    @Fact
    func PostSnapshotDefaultLoadedBesideTargetIsIndexedFromRawMetadata() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let besideDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "post-snap-beside")).FullName
        let targetPath = Path.Combine(besideDir, "PostSnapTarget.dll")
        File.Move(fixture.CompileCSharp(`
public static class PostSnapApi {
    public static int Tag() => 7;
}
`, "PostSnapTarget"), targetPath)
        let facadePath = Path.Combine(besideDir, "PostSnapFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(PostSnapApi))]
`, "PostSnapFacade", targetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

var snapshot = ReferenceResolver.CaptureHostAssemblies();
var loadedTarget = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
if (loadedTarget == null) return 2;
if (!OperatingSystem.IsWindows()) {
    var corruptPath = args[0] + ".corrupt";
    File.WriteAllBytes(corruptPath, new byte[] { 0x00, 0x01, 0x02, 0x03 });
    File.Move(corruptPath, args[0], overwrite: true);
}
using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[1] }, snapshot);
if (!resolver.TryResolveType("PostSnapApi", out var resolved) || resolved == null) {
    Console.WriteLine("MISS");
    return 3;
}
Console.WriteLine("FOUND:" + resolved.FullName);
return 0;
`, "PostSnapBesideChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{targetPath, facadePath}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("FOUND:PostSnapApi", output, StringComparison.Ordinal)
    }

    @Fact
    func MarkedFacadeWithUnreadableBesideTargetReportsGS0630() {
        if OperatingSystem.IsWindows() {
            return
        }
        using let fixture = NativeSliceLanguageTests.Fixture()
        let besideDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "unreadable-beside")).FullName
        let targetPath = Path.Combine(besideDir, "UnreadableBesideTarget.dll")
        File.Move(fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
public static class UnreadableBesideApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`, "UnreadableBesideTarget"), targetPath)
        let facadePath = Path.Combine(besideDir, "UnreadableBesideFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Reflection;
using System.Runtime.CompilerServices;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(UnreadableBesideApi))]
`, "UnreadableBesideFacade", targetPath), facadePath)
        File.SetUnixFileMode(targetPath, UnixFileMode.None)
        try {
            let snapshot = ReferenceResolver.CaptureHostAssemblies()
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{facadePath}, snapshot)
            let compilation = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree
                        .Parse(SourceText.From("package UnreadableBesideConsumer\nfunc Main() { }\n"))
                )
            using let image = MemoryStream()
            let result = compilation.Emit(image)
            Assert.False(result.Success)
            let diagnostic = Assert.Single(
                result.Diagnostics,
                (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630"
            )
            Assert.Equal(0, diagnostic.Location.Span.Start)
        } finally {
            File.SetUnixFileMode(targetPath, UnixFileMode.UserRead | UnixFileMode.UserWrite)
        }
    }

    @Fact
    func RuntimeResolverDriverFacadeForwarderPrefersPrivateTargetOverHostV1Target() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let hostDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "host-v1-dual")).FullName
        let privateDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "private-v2-dual")).FullName
        let hostTargetPath = Path.Combine(hostDir, "DualContextTarget.dll")
        File.Move(fixture.CompileCSharp(`
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
public static class OldHostApi {
    public static int Legacy() => 1;
}
`, "DualContextTarget"), hostTargetPath)
        let privateTargetPath = Path.Combine(privateDir, "DualContextTarget.dll")
        File.Move(fixture.CompileCSharp(`
[assembly: System.Reflection.AssemblyVersion("2.0.0.0")]
public static class NewPrivateApi {
    public static int Modern() => 2;
}
`, "DualContextTarget"), privateTargetPath)
        let facadePath = Path.Combine(privateDir, "DualContextFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(NewPrivateApi))]
`, "DualContextFacade", privateTargetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

var hostV1 = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
if (hostV1 == null) return 2;
var snapshot = ReferenceResolver.CaptureHostAssemblies();
using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[1] }, snapshot);
if (!resolver.TryResolveType("OldHostApi", out var oldType) || oldType == null) {
    Console.WriteLine("MISS_OLD");
    return 3;
}
if (!resolver.TryResolveType("NewPrivateApi", out var newType) || newType == null) {
    Console.WriteLine("MISS_NEW");
    return 4;
}
Console.WriteLine($"OK:{oldType.FullName}:{newType.FullName}");
return 0;
`, "DualContextForwarderChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{hostTargetPath, facadePath}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("OK:OldHostApi:NewPrivateApi", output, StringComparison.Ordinal)
    }

    @Fact
    func RegisteredExternalMlcLocalApiWithDependencyCycleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cycleAPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "ExtDepCycleA.dll"),
            "ExtDepCycleA",
            "ExtDepCycleB",
            "",
            "ExtDepCycleType",
            false
        )
        let cycleBPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "ExtDepCycleB.dll"),
            "ExtDepCycleB",
            "ExtDepCycleA",
            "",
            "ExtDepCycleType",
            false
        )
        let hostPath = Path.Combine(fixture.Directory, "ExtLocalApiHost.dll")
        EmitSyntheticMarkedLocalApiFieldRefAssembly(hostPath, "ExtLocalApiHost", "ExtDepCycleA", "ExtDepCycleType")
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
tpaPaths.Add(args[0]);
tpaPaths.Add(args[1]);
tpaPaths.Add(args[2]);
using var mlc = new MetadataLoadContext(new PathAssemblyResolver(tpaPaths));
var hostBytes = File.ReadAllBytes(args[0]);
var externalHost = mlc.LoadFromByteArray(hostBytes);
var reg = typeof(ReferenceResolver).GetMethod("RegisterAssemblyImage", BindingFlags.Static | BindingFlags.NonPublic)!;
reg.Invoke(null, new object[] { externalHost, hostBytes });
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalHost).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package ExtLocalDepCycleConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("UNEXPECTED_SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "ExtLocalDepCycleChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{hostPath, cycleAPath, cycleBPath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
        Assert.Contains("metadata image is unavailable", output, StringComparison.Ordinal)
    }

    @Fact
    func UnmarkedFacadeWithCorruptBesideTargetDoesNotBreakUnrelatedTypeLookup() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let besideDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "corrupt-beside")).FullName
        let targetPath = Path.Combine(besideDir, "CorruptBesideTarget.dll")
        File.Move(fixture.CompileCSharp(`
public static class CorruptTargetApi {
    public static int Value() => 1;
}
`, "CorruptBesideTarget"), targetPath)
        let facadePath = Path.Combine(besideDir, "CorruptBesideFacade.dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(CorruptTargetApi))]
`, "CorruptBesideFacade", targetPath), facadePath)
        File.WriteAllBytes(targetPath, []uint8{0x00, 0x01, 0x02, 0x03})
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            []string{facadePath},
            ReferenceResolver.CaptureHostAssemblies()
        )
        Assert.True(resolver.TryResolveType("System.String", out var strType))
        Assert.Equal("System.String", strType.FullName)
        Assert.False(resolver.TryResolveType("CorruptTargetApi", out _))
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, true)
    func UnregisteredExternalMlcMarkedByteArrayAssemblyFailsClosedWithGS0630(marked bool, registered bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if registered {
            "ExternalMlcUnmarkedBytesRegistered"
        } else {
            "ExternalMlcMarkedBytesUnregistered"
        }
        let libSource = if marked {
            `
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public static class MarkedExternalBytesApi {
    public static int Value() => 7;
}
`
        } else {
            `
public static class UnmarkedExternalBytesApi {
    public static int Value() => 7;
}
`
        }
        let libPath = fixture.CompileCSharp(libSource, asmName)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
using var mlc = new MetadataLoadContext(new PathAssemblyResolver(tpaPaths));
var bytes = File.ReadAllBytes(args[0]);
var externalAsm = mlc.LoadFromByteArray(bytes);
if (args[1] == "registered") {
    var reg = typeof(ReferenceResolver).GetMethod("RegisterAssemblyImage", BindingFlags.Static | BindingFlags.NonPublic)!;
    reg.Invoke(null, new object[] { externalAsm, bytes });
}
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(externalAsm).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package ExternalMlcMarkedBytesConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "ExternalMlcMarkedBytesChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{
                libPath,
                if registered {
                    "registered"
                } else {
                    "unregistered"
                }
            }
        )
        if registered {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
            Assert.Contains("metadata image is unavailable", output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("default-loaded")
    @InlineData("probed-beside")
    @InlineData("genuinely-missing")
    func MarkedAssemblyPublicKeyTokenMismatchDependencyFailsClosedBeforeReflection(scenario string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let hostDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "pkt-host-" + scenario)).FullName
        let depDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "pkt-dep-" + scenario)).FullName
        let depName = "PktMismatchDep_" + scenario.Replace("-", "_")
        let depPath = Path.Combine(
            if scenario == "probed-beside" {
                hostDir
            } else {
                depDir
            },
            depName + ".dll"
        )
        if scenario != "genuinely-missing" {
            File.Move(fixture.CompileCSharp(`
public class PktDepType {
    public static int Value = 42;
}
`, depName), depPath)
        }
        let hostName = "PktMismatchHost_" + scenario.Replace("-", "_")
        let hostPath = Path.Combine(hostDir, hostName + ".dll")
        EmitSyntheticMarkedLocalApiFieldRefAssembly(
            hostPath,
            hostName,
            depName,
            "PktDepType",
            []uint8{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88},
            scenario != "genuinely-missing"
        )
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Linq;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var scenario = args[0];
var hostPath = args[1];
var depPath = args[2];
if (scenario == "default-loaded") {
    AssemblyLoadContext.Default.LoadFromAssemblyPath(depPath);
}
using var resolver = ReferenceResolver.WithRuntimeReferences(
    new[] { hostPath },
    ReferenceResolver.CaptureHostAssemblies()
);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package PktMismatchConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    if (scenario != "genuinely-missing") {
        var hostAsm = resolver.Assemblies.Single(a => a.GetName().Name == Path.GetFileNameWithoutExtension(hostPath));
        var fieldType = hostAsm.GetType("LocalApi", throwOnError: true)!.GetField("Value")!.FieldType;
        Console.WriteLine("SUCCESS_BOUND:" + fieldType.Assembly.GetName().Name);
    } else {
        Console.WriteLine("SUCCESS");
    }
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "PktMismatchChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{scenario, hostPath, depPath}
        )
        if scenario == "genuinely-missing" {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
            Assert.Contains("incompatible assembly identity", output, StringComparison.Ordinal)
        }
    }

    @Fact
    func PostSnapshotDefaultLoadedTwoHopForwarderIsIndexedFromRawMetadata() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let besideDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "post-snap-twohop")).FullName
        let targetPath = Path.Combine(besideDir, "PostSnapTwoHopTarget.dll")
        File.Move(fixture.CompileCSharp(`
public static class PostSnapTwoHopApi {
    public static int Tag() => 19;
}
`, "PostSnapTwoHopTarget"), targetPath)
        let middlePath = Path.Combine(besideDir, "PostSnapTwoHopMiddle.dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(PostSnapTwoHopApi))]
`, "PostSnapTwoHopMiddle", targetPath), middlePath)
        let outerPath = EmitSyntheticForwarderAssembly(
            Path.Combine(besideDir, "PostSnapTwoHopOuter.dll"),
            "PostSnapTwoHopOuter",
            "PostSnapTwoHopMiddle",
            string.Empty,
            "PostSnapTwoHopApi",
            marked: false
        )
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Symbols;

var snapshot = ReferenceResolver.CaptureHostAssemblies();
var loadedTarget = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[0]);
var loadedMiddle = AssemblyLoadContext.Default.LoadFromAssemblyPath(args[1]);
if (loadedTarget == null || loadedMiddle == null) return 2;
if (!OperatingSystem.IsWindows()) {
    foreach (var path in new[] { args[0], args[1] }) {
        var corruptPath = path + ".corrupt";
        File.WriteAllBytes(corruptPath, new byte[] { 0x00, 0x01, 0x02, 0x03 });
        File.Move(corruptPath, path, overwrite: true);
    }
}
using var resolver = ReferenceResolver.WithRuntimeReferences(new[] { args[2] }, snapshot);
if (!resolver.TryResolveType("PostSnapTwoHopApi", out var resolved) || resolved == null) {
    Console.WriteLine("MISS");
    return 3;
}
Console.WriteLine("FOUND:" + resolved.FullName);
return 0;
`, "PostSnapTwoHopChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{targetPath, middlePath, outerPath}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("FOUND:PostSnapTwoHopApi", output, StringComparison.Ordinal)
    }

    @Fact
    func LongUnmarkedBesideForwarderChainDoesNotOverflowStack() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let chainDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "long-chain")).FullName
        let hops = 2000
        let tailName = "LongChainTail"
        let tailPath = Path.Combine(chainDir, tailName + ".dll")
        File.Move(fixture.CompileCSharp(`
public static class LongChainApi {
    public static int Value() => 99;
}
`, tailName), tailPath)
        for var i = hops - 1; i >= 0; i-- {
            let curName = "LongChainHop" + i.ToString()
            let nextName = if i == hops - 1 {
                tailName
            } else {
                "LongChainHop" + (i + 1).ToString()
            }
            let _ = EmitSyntheticForwarderAssembly(
                Path.Combine(chainDir, curName + ".dll"),
                curName,
                nextName,
                string.Empty,
                "LongChainApi",
                marked: false
            )
        }
        let entryPath = Path.Combine(chainDir, "LongChainHop0.dll")
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Linq;
using System.Threading;
using GSharp.Core.CodeAnalysis.Symbols;

int exitCode = 1;
Exception? failure = null;
var thread = new Thread(() => {
    try {
        using var resolver = ReferenceResolver.WithRuntimeReferences(
            new[] { args[0] },
            ReferenceResolver.CaptureHostAssemblies()
        );
        if (!resolver.TryResolveType("System.String", out var strType) || strType == null) {
            Console.WriteLine("NO_STRING");
            exitCode = 2;
            return;
        }
        var readIndexed = typeof(ReferenceResolver).GetMethod("ReadIndexedTypeNames", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
        var indexed = (System.Collections.Generic.List<System.Collections.Generic.List<string>>)readIndexed.Invoke(resolver, null)!;
        var hasLongChainApi = indexed.Any(list => list.Contains("LongChainApi"));
        if (!hasLongChainApi) {
            Console.WriteLine("MISS_CHAIN");
            exitCode = 3;
            return;
        }
        Console.WriteLine("OK_CHAIN");
        exitCode = 0;
    } catch (Exception ex) {
        failure = ex;
        exitCode = 4;
    }
}, 256 * 1024);
thread.Start();
thread.Join();
if (failure != null) {
    Console.WriteLine("EXCEPTION:" + failure);
}
return exitCode;
`, "LongChainChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(fixture.Directory, runnerPath, []string{entryPath})
        Assert.True(exitCode == 0, output)
        Assert.Contains("OK_CHAIN", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("path-backed")
    @InlineData("registered-path")
    @InlineData("registered-custom-lookup")
    func UnmarkedExternalMlcFacadeForwardingCustomTargetResolvesTypes(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ext-mlc-fwd-" + mode)).FullName
        let customOnlyDir = Directory
            .CreateDirectory(Path.Combine(fixture.Directory, "ext-mlc-custom-" + mode))
            .FullName
        let targetName = "ExtMlcFwdTarget_" + mode.Replace("-", "_")
        let targetPath = Path.Combine(
            if mode == "registered-custom-lookup" {
                customOnlyDir
            } else {
                extDir
            },
            targetName + ".dll"
        )
        File.Move(fixture.CompileCSharp(`
public static class ExtMlcForwardedApi {
    public static class Nested {
        public static int Value() => 5;
    }
}
`, targetName), targetPath)
        let facadeName = "ExtMlcFwdFacade_" + mode.Replace("-", "_")
        let facadePath = Path.Combine(extDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(ExtMlcForwardedApi))]
`, facadeName, targetPath), facadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using GSharp.Core.CodeAnalysis.Symbols;

var mode = args[0];
var facadePath = args[1];
var targetPath = args[2];
var targetName = args[3];
var tpaPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().ToList();
tpaPaths.Add(facadePath);
byte[] targetBytes = File.ReadAllBytes(targetPath);
MetadataAssemblyResolver mlcResolver;
if (mode == "registered-custom-lookup") {
    File.Delete(targetPath);
    mlcResolver = new BytesMetadataResolver(new PathAssemblyResolver(tpaPaths), targetName, targetBytes);
} else {
    tpaPaths.Add(targetPath);
    mlcResolver = new PathAssemblyResolver(tpaPaths);
}
using var mlc = new MetadataLoadContext(mlcResolver);
var facadeBytes = File.ReadAllBytes(facadePath);
var facade = mode == "registered-custom-lookup"
    ? mlc.LoadFromByteArray(facadeBytes)
    : mlc.LoadFromAssemblyPath(facadePath);
if (mode == "registered-path" || mode == "registered-custom-lookup") {
    var regImg = typeof(ReferenceResolver).GetMethod("RegisterAssemblyImage", BindingFlags.Static | BindingFlags.NonPublic)!;
    regImg.Invoke(null, new object[] { facade, facadeBytes });
}
if (mode == "registered-custom-lookup") {
    var regLookup = typeof(ReferenceResolver).GetMethod("RegisterAssemblyImageLookup", BindingFlags.Static | BindingFlags.NonPublic);
    if (regLookup == null) {
        Console.WriteLine("NO_LOOKUP_API");
        return 2;
    }
    Func<string, byte[]?> lookup = name => string.Equals(name, targetName, StringComparison.OrdinalIgnoreCase) ? targetBytes : null;
    regLookup.Invoke(null, new object[] { facade, lookup });
}
var snapshot = ReferenceResolver.CaptureHostAssemblies().Append(facade).ToImmutableArray();
using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
if (!resolver.TryResolveType("ExtMlcForwardedApi", out var api) || api == null) {
    Console.WriteLine("MISS_API");
    return 3;
}
if (!resolver.TryResolveType("ExtMlcForwardedApi+Nested", out var nested) || nested == null) {
    Console.WriteLine("MISS_NESTED");
    return 4;
}
Console.WriteLine("OK:" + api.FullName + ":" + nested.FullName);
return 0;

sealed class BytesMetadataResolver : MetadataAssemblyResolver {
    private readonly PathAssemblyResolver inner;
    private readonly string targetName;
    private readonly byte[] targetBytes;
    public BytesMetadataResolver(PathAssemblyResolver inner, string targetName, byte[] targetBytes) {
        this.inner = inner;
        this.targetName = targetName;
        this.targetBytes = targetBytes;
    }
    public override Assembly? Resolve(MetadataLoadContext context, AssemblyName assemblyName) {
        if (string.Equals(assemblyName.Name, targetName, StringComparison.OrdinalIgnoreCase)) {
            return context.LoadFromByteArray(targetBytes);
        }
        return inner.Resolve(context, assemblyName);
    }
}
`, "ExtMlcFwdChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{mode, facadePath, targetPath, targetName}
        )
        Assert.True(exitCode == 0, output)
        Assert.Contains("OK:ExtMlcForwardedApi:ExtMlcForwardedApi+Nested", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("type-short-valid", false, "System.String, System.Private.CoreLib", true)
    @InlineData("enum-short-valid", true, "System.AttributeTargets, System.Runtime", true)
    @InlineData("type-explicit-null-pkt", false, "System.String, System.Private.CoreLib, PublicKeyToken=null", false)
    @InlineData(
        "type-wrong-pkt",
        false,
        "System.String, System.Private.CoreLib, PublicKeyToken=1122334455667788",
        false
    )
    @InlineData("enum-explicit-null-pkt", true, "System.AttributeTargets, System.Runtime, PublicKeyToken=null", false)
    func SerializedAttributeShortAssemblyNamesPreserveOmittedFieldsWhileRejectingMismatchedTokens(
        scenario string,
        isBoxedEnum bool,
        serializedName string,
        expectSuccess bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "SerializedShortName_" + scenario.Replace("-", "_")
        let markedPath = EmitSyntheticBoxedTypeCycleAttributeAssembly(
            Path.Combine(fixture.Directory, asmName + ".dll"),
            asmName,
            serializedName,
            isBoxedEnum
        )
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
using var resolver = ReferenceResolver.WithRuntimeReferences(
    new[] { args[0] },
    ReferenceResolver.CaptureHostAssemblies()
);
var compilation = new Compilation(
    resolver,
    SyntaxTree.Parse(SourceText.From("package SerializedShortNameConsumer\nfunc Main() { }\n"))
);
using var image = new MemoryStream();
var result = compilation.Emit(image);
if (result.Success) {
    Console.WriteLine("SUCCESS");
    return 0;
}
foreach (var diagnostic in result.Diagnostics) {
    Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
}
return 1;
`, "SerializedShortNameChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(fixture.Directory, runnerPath, []string{markedPath})
        if expectSuccess {
            Assert.True(exitCode == 0, output)
        } else {
            Assert.Equal(1, exitCode)
            Assert.Contains("DIAG:GS0630:0:", output, StringComparison.Ordinal)
            Assert.Contains("incompatible assembly identity", output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("interface")
    @InlineData("constraint")
    func MarkedAllStreamLoadedForwardedInterfaceAndConstraintCompilesCleanly(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let workDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "stream-fwd-" + kind)).FullName
        let targetName = "StreamFwdTarget_" + kind
        let targetPath = Path.Combine(workDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
public interface IStreamFwdIface<T> { }
public class StreamFwdBase<T> { }
`, targetName), targetPath)
        let facadeName = "StreamFwdFacade_" + kind
        let compileFacadeDir = Directory.CreateDirectory(Path.Combine(workDir, "compile-facade")).FullName
        let compileFacadePath = Path.Combine(compileFacadeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
public interface IStreamFwdIface<T> { }
public class StreamFwdBase<T> { }
`, facadeName), compileFacadePath)
        let facadePath = Path.Combine(workDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(IStreamFwdIface<>))]
[assembly: TypeForwardedTo(typeof(StreamFwdBase<>))]
`, facadeName, targetPath), facadePath)
        let markedName = "StreamFwdMarked_" + kind
        let markedSource = if kind == "interface" {
            `
#nullable enable
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public sealed class StreamMarkedImpl : IStreamFwdIface<Branch<string?, Leaf<string?>, Leaf<string?>>> { }
`
        } else {
            `
#nullable enable
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public sealed class StreamMarkedConstrained<T> where T : StreamFwdBase<Branch<string?, Leaf<string?>, Leaf<string?>>> { }
`
        }
        let markedPath = Path.Combine(workDir, markedName + ".dll")
        File.Move(fixture.CompileCSharp(markedSource, markedName, compileFacadePath), markedPath)
        File.Delete(compileFacadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var targetBytes = File.ReadAllBytes(args[0]);
var facadeBytes = File.ReadAllBytes(args[1]);
var markedBytes = File.ReadAllBytes(args[2]);
File.Delete(args[0]);
File.Delete(args[1]);
File.Delete(args[2]);

var customAlc = new AssemblyLoadContext("AllStreamFwdAlc_" + Guid.NewGuid().ToString("N"), isCollectible: true);
try {
    var targetAsm = customAlc.LoadFromStream(new MemoryStream(targetBytes, writable: false));
    var facadeAsm = customAlc.LoadFromStream(new MemoryStream(facadeBytes, writable: false));
    var markedAsm = customAlc.LoadFromStream(new MemoryStream(markedBytes, writable: false));
    var snapshot = ReferenceResolver.CaptureHostAssemblies()
        .Append(targetAsm)
        .Append(facadeAsm)
        .Append(markedAsm)
        .ToImmutableArray();
    using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
    var compilation = new Compilation(
        resolver,
        SyntaxTree.Parse(SourceText.From("package AllStreamFwdConsumer\nfunc Main() { }\n"))
    );
    using var image = new MemoryStream();
    var result = compilation.Emit(image);
    if (result.Success) {
        Console.WriteLine("SUCCESS");
        return 0;
    }
    foreach (var diagnostic in result.Diagnostics) {
        Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
    }
    return 1;
} finally {
    customAlc.Unload();
}
`, "AllStreamFwdChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{targetPath, facadePath, markedPath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Theory
    @InlineData("interface")
    @InlineData("constraint")
    func MarkedForwardedRelationshipAdvancesOriginContextAcrossDefaultHops(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let workDir = Directory.CreateDirectory(Path.Combine(fixture.Directory, "default-hop-" + kind)).FullName
        let shadowDir = Directory.CreateDirectory(Path.Combine(workDir, "shadow")).FullName
        let compileFacadeDir = Directory.CreateDirectory(Path.Combine(workDir, "compile-facade")).FullName
        let targetName = "DefaultHopTarget_" + kind
        let targetPath = Path.Combine(workDir, targetName + ".dll")
        File.Move(fixture.CompileCSharp(`
public interface IDefaultHopIface<T> { }
public class DefaultHopBase<T> { }
`, targetName), targetPath)
        let middleName = "DefaultHopMiddle_" + kind
        let realMiddlePath = Path.Combine(workDir, middleName + ".dll")
        File.Move(fixture.CompileCSharp(`
using System.Runtime.CompilerServices;
[assembly: TypeForwardedTo(typeof(IDefaultHopIface<>))]
[assembly: TypeForwardedTo(typeof(DefaultHopBase<>))]
`, middleName, targetPath), realMiddlePath)
        let shadowMiddlePath = Path.Combine(shadowDir, middleName + ".dll")
        File.Move(fixture.CompileCSharp(`
public static class ShadowMiddleOnly { }
`, middleName), shadowMiddlePath)
        let facadeName = "DefaultHopFacade_" + kind
        let compileFacadePath = Path.Combine(compileFacadeDir, facadeName + ".dll")
        File.Move(fixture.CompileCSharp(`
public interface IDefaultHopIface<T> { }
public class DefaultHopBase<T> { }
`, facadeName), compileFacadePath)
        let forwardedTypeName = if kind == "interface" {
            "IDefaultHopIface`1"
        } else {
            "DefaultHopBase`1"
        }
        let facadePath = EmitSyntheticForwarderAssembly(
            Path.Combine(workDir, facadeName + ".dll"),
            facadeName,
            middleName,
            string.Empty,
            forwardedTypeName,
            marked: false,
            assemblyVersion: Version(0, 0, 0, 0),
            targetVersion: Version(0, 0, 0, 0)
        )
        let markedName = "DefaultHopMarked_" + kind
        let markedSource = if kind == "interface" {
            `
#nullable enable
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public sealed class DefaultHopImpl : IDefaultHopIface<Branch<string?, Leaf<string?>, Leaf<string?>>> { }
`
        } else {
            `
#nullable enable
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public sealed class DefaultHopConstrained<T> where T : DefaultHopBase<Branch<string?, Leaf<string?>, Leaf<string?>>> { }
`
        }
        let markedPath = Path.Combine(workDir, markedName + ".dll")
        File.Move(fixture.CompileCSharp(markedSource, markedName, compileFacadePath), markedPath)
        File.Delete(compileFacadePath)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var targetBytes = File.ReadAllBytes(args[0]);
var realMiddleBytes = File.ReadAllBytes(args[1]);
var facadeBytes = File.ReadAllBytes(args[2]);
var shadowMiddleBytes = File.ReadAllBytes(args[3]);
var markedBytes = File.ReadAllBytes(args[4]);

var defaultTarget = AssemblyLoadContext.Default.LoadFromStream(new MemoryStream(targetBytes, writable: false));
var defaultMiddle = AssemblyLoadContext.Default.LoadFromStream(new MemoryStream(realMiddleBytes, writable: false));
var defaultFacade = AssemblyLoadContext.Default.LoadFromStream(new MemoryStream(facadeBytes, writable: false));

var customAlc = new AssemblyLoadContext("DefaultHopShadowAlc_" + Guid.NewGuid().ToString("N"), isCollectible: true);
try {
    var shadowMiddle = customAlc.LoadFromStream(new MemoryStream(shadowMiddleBytes, writable: false));
    var markedAsm = customAlc.LoadFromStream(new MemoryStream(markedBytes, writable: false));
    var snapshot = ReferenceResolver.CaptureHostAssemblies()
        .Append(defaultTarget)
        .Append(defaultMiddle)
        .Append(defaultFacade)
        .Append(shadowMiddle)
        .Append(markedAsm)
        .ToImmutableArray();
    using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
    var compilation = new Compilation(
        resolver,
        SyntaxTree.Parse(SourceText.From("package DefaultHopConsumer\nfunc Main() { }\n"))
    );
    using var image = new MemoryStream();
    var result = compilation.Emit(image);
    if (result.Success) {
        Console.WriteLine("SUCCESS");
        return 0;
    }
    foreach (var diagnostic in result.Diagnostics) {
        Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Location.Span.Start}:{diagnostic.Message}");
    }
    return 1;
} finally {
    customAlc.Unload();
}
`, "DefaultHopChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(
            fixture.Directory,
            runnerPath,
            []string{targetPath, realMiddlePath, facadePath, shadowMiddlePath, markedPath}
        )
        Assert.True(exitCode == 0, output)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func MarkedAssemblyModuleRefSelfBaseCycleFailsClosedBeforeReflection(sameModule bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if sameModule {
            "ModuleRefSelfCycleHost"
        } else {
            "ModuleRefOtherModHost"
        }
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticModuleRefBaseAssembly(dllPath, asmName, sameModule)
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package ModuleRefCycleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + dllPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
        if !sameModule {
            Assert.Contains("unsupported fixed-array module reference target", output, StringComparison.Ordinal)
        }
    }

    @Fact
    func MarkedAssemblyObjectFirstAssemblyMetadataAttributeFailsClosed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "ObjectFirstMarkerHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticObjectFirstAssemblyMetadataAssembly(dllPath, asmName)
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package ObjectFirstMarkerConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + dllPath, sourcePath}
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("direct-genericinst")
    @InlineData("generic-attr-var")
    @InlineData("array-genericinst")
    @InlineData("boxed-and-named-same-asm")
    @InlineData("boxed-and-named-cross-asm")
    func MarkedLibraryWithConstructedNestedEnumCustomAttributesCompilesCleanly(scenario string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`
using System;
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class Holder<T> {
    public enum E : short { First = 1, Second = 2 }
}
public class DirectNestedEnumAttr : Attribute {
    public DirectNestedEnumAttr(Holder<int>.E value) { }
}
public class GenericNestedEnumAttr<T> : Attribute {
    public GenericNestedEnumAttr(Holder<T>.E value) { }
}
public class NestedEnumArrayAttr : Attribute {
    public NestedEnumArrayAttr(Holder<int>.E[] values) { }
}
public class BoxedAndNamedAttr : Attribute {
    public BoxedAndNamedAttr(object value) { }
    public object? Extra { get; set; }
    public Holder<int>.E Named { get; set; }
    public Holder<int>.E[]? NamedArr { get; set; }
}
` + switch scenario {
                case "direct-genericinst": "[DirectNestedEnumAttr(Holder<int>.E.Second)]"
                case "generic-attr-var": "[GenericNestedEnumAttr<int>(Holder<int>.E.Second)]"
                case "array-genericinst": "[NestedEnumArrayAttr(new[] { Holder<int>.E.First, Holder<int>.E.Second })]"
                case "boxed-and-named-same-asm": "[BoxedAndNamedAttr(Holder<int>.E.Second, Extra = Holder<int>.E.First, Named = Holder<int>.E.Second, NamedArr = new[] { Holder<int>.E.First, Holder<int>.E.Second })]"
                default: ""
            } + `
public static class ProducerApi {
    public static int Ping() => 42;
}
`, "ConstructedNestedEnumProducer")
        let (code, diagnostics) = if scenario == "boxed-and-named-cross-asm" {
            let consumer = fixture.CompileCSharp(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[DirectNestedEnumAttr(Holder<int>.E.Second)]
[GenericNestedEnumAttr<int>(Holder<int>.E.Second)]
[NestedEnumArrayAttr(new[] { Holder<int>.E.First, Holder<int>.E.Second })]
[BoxedAndNamedAttr(Holder<int>.E.Second, Extra = Holder<int>.E.First, Named = Holder<int>.E.Second, NamedArr = new[] { Holder<int>.E.First, Holder<int>.E.Second })]
public static class CrossAsmApi {
    public static int Pong() => ProducerApi.Ping();
}
`, "ConstructedNestedEnumConsumer", producer)
            fixture.TryCompile(
                "package ConstructedNestedEnumHostConsumer\nfunc Main() { }\n",
                "constructed-nested-enum",
                true,
                "/reference:" + producer,
                "/reference:" + consumer
            )
        } else {
            fixture.TryCompile(
                "package ConstructedNestedEnumHostConsumer\nfunc Main() { }\n",
                "constructed-nested-enum",
                true,
                "/reference:" + producer
            )
        }
        Assert.True(code == 0, diagnostics)
    }

    @Fact
    func MarkedAssemblyTypeSpecAliasedGenericEnumCtorParamCompilesCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "TypeSpecAliasedGenericEnumHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticTypeSpecAliasedGenericEnumAssembly(dllPath, asmName)
        let sourcePath = Path.Combine(fixture.Directory, asmName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, asmName + ".out.dll")
        File.WriteAllText(sourcePath, "package TypeSpecEnumConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{"/out:" + outputPath, "/reference:" + dllPath, sourcePath}
        )
        Assert.True(exitCode == 0, "exit=" + exitCode.ToString() + "\n" + output)
    }

    @Fact
    func MarkedSerializedConstructedNestedEnumGenericArgForwarderCycleFailsClosedBeforeReflection() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let cycleAPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "EnumArgCycleA.dll"),
            "EnumArgCycleA",
            "EnumArgCycleB",
            "",
            "CycleType",
            false
        )
        let cycleBPath = EmitSyntheticForwarderAssembly(
            Path.Combine(fixture.Directory, "EnumArgCycleB.dll"),
            "EnumArgCycleB",
            "EnumArgCycleA",
            "",
            "CycleType",
            false
        )
        let hostName = "EnumArgCycleHost"
        let hostPath = Path.Combine(fixture.Directory, hostName + ".dll")
        EmitSyntheticBoxedConstructedNestedEnumAssembly(
            hostPath,
            hostName,
            "Holder`1+E[[CycleType, EnumArgCycleA, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null]], " + hostName
        )
        let sourcePath = Path.Combine(fixture.Directory, hostName + ".gs")
        let outputPath = Path.Combine(fixture.Directory, hostName + ".out.dll")
        File.WriteAllText(sourcePath, "package EnumArgCycleConsumer\nfunc Main() { }\n")
        let (exitCode, output) = RunIsolatedCompilerChild(
            fixture.Directory,
            []string{
                "/out:" + outputPath,
                "/reference:" + hostPath,
                "/reference:" + cycleAPath,
                "/reference:" + cycleBPath,
                sourcePath
            }
        )
        Assert.Equal(1, exitCode)
        Assert.Contains("error GS0630:", output, StringComparison.Ordinal)
        Assert.Contains("cyclic fixed-array type forwarder", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func UnregisteredStreamLoadedMarkedAssemblyWithDeepNestedAssemblyAttributeFailsClosedWithoutOverflow(
        alsoClaimNativeProtocol bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = if alsoClaimNativeProtocol {
            "StreamDeepAsmAttrWithNative"
        } else {
            "StreamDeepAsmAttrPlain"
        }
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticDeepNestedAssemblyAttributeAssembly(dllPath, asmName, alsoClaimNativeProtocol)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Runtime.Loader;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var markedBytes = File.ReadAllBytes(args[0]);
File.Delete(args[0]);

var customAlc = new AssemblyLoadContext("StreamDeepAttrAlc_" + Guid.NewGuid().ToString("N"), isCollectible: true);
try {
    var markedAsm = customAlc.LoadFromStream(new MemoryStream(markedBytes, writable: false));
    var snapshot = ReferenceResolver.CaptureHostAssemblies()
        .Append(markedAsm)
        .ToImmutableArray();
    using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
    var compilation = new Compilation(
        resolver,
        SyntaxTree.Parse(SourceText.From("package StreamDeepAttrConsumer\nfunc Main() { }\n"))
    );
    int threadExit = 0;
    Exception? threadError = null;
    var worker = new System.Threading.Thread(() => {
        try {
            using var image = new MemoryStream();
            var result = compilation.Emit(image);
            if (result.Success) {
                Console.WriteLine("UNEXPECTED_SUCCESS");
                threadExit = 0;
                return;
            }
            foreach (var diagnostic in result.Diagnostics) {
                Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Message}");
            }
            threadExit = 1;
        } catch (Exception ex) {
            threadError = ex;
            threadExit = 2;
        }
    }, 1024 * 1024);
    worker.Start();
    worker.Join();
    if (threadError != null) {
        Console.WriteLine("EXCEPTION:" + threadError);
    }
    return threadExit;
} finally {
    customAlc.Unload();
}
`, "StreamDeepAttrChild_" + asmName)
        let (exitCode, output) = RunIsolatedDotnetExecChild(fixture.Directory, runnerPath, []string{dllPath})
        Assert.True(exitCode == 1, "exit=" + exitCode.ToString() + "\n" + output)
        Assert.Contains("DIAG:GS0630:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("DIAG:GS0629:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("unused-struct")
    @InlineData("unused-class")
    func MarkedLibraryWithGenericAttributeUnusedStructAndClassTypeArgsCompilesCleanly(scenario string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let usage = if scenario == "unused-struct" {
            "[Tag<Guid, int>(42)]"
        } else {
            "[Tag<List<int>, string>(\"ok\")]"
        }
        let libPath = fixture.CompileCSharp(`
using System;
using System.Collections.Generic;
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class TagAttribute<T, U> : Attribute {
    public TagAttribute(U value) { }
}
` + usage + `
public static class TaggedApi {
    public static int Ping() => 7;
}
`, "GenericAttrUnusedArgLib")
        let (code, diagnostics) = fixture.TryCompile(
            "package GenericAttrUnusedArgConsumer\nfunc Main() { }\n",
            "generic-attr-unused-arg",
            true,
            "/reference:" + libPath
        )
        Assert.True(code == 0, diagnostics)
    }

    @Fact
    func MarkedRootReferencingUnmarkedNativeProtocolDependencyWithDeepAttrFailsClosedWithoutOverflow() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let depName = "UnmarkedNativeDepDeepAttr"
        let depPath = Path.Combine(fixture.Directory, depName + ".dll")
        EmitSyntheticUnmarkedNativeProtocolDepWithDeepInterfaceAttr(depPath, depName)
        let rootName = "MarkedRootReferencingNativeDep"
        let rootPath = Path.Combine(fixture.Directory, rootName + ".dll")
        EmitSyntheticMarkedLocalApiFieldRefAssembly(rootPath, rootName, depName, "IBadProtocol")
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.IO;
using System.Threading;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var rootPath = args[0];
var depPath = args[1];
var ownerPath = typeof(Gsharp.Values.Slice<int>).Assembly.Location;
int threadExit = 0;
var worker = new Thread(() => {
    using var resolver = ReferenceResolver.WithReferences(new[] { ownerPath, rootPath, depPath });
    var compilation = new Compilation(
        resolver,
        SyntaxTree.Parse(SourceText.From("package MarkedDepNativeConsumer\nfunc Main() { }\n"))
    );
    using var image = new MemoryStream();
    var result = compilation.Emit(image);
    if (result.Success) {
        Console.WriteLine("UNEXPECTED_SUCCESS");
        threadExit = 0;
        return;
    }
    foreach (var diagnostic in result.Diagnostics) {
        Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Message}");
    }
    threadExit = 1;
}, 1024 * 1024);
worker.Start();
worker.Join();
return threadExit;
`, "MarkedDepNativeChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(fixture.Directory, runnerPath, []string{rootPath, depPath})
        Assert.True(exitCode == 1, "exit=" + exitCode.ToString() + "\n" + output)
        Assert.Contains("DIAG:GS0630:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("DIAG:GS0629:", output, StringComparison.Ordinal)
        Assert.Contains(rootName, output, StringComparison.Ordinal)
    }

    @Fact
    func NativeProtocolAssemblyWithTypeSpecParentAssemblyMetadataImportsCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "TypeSpecNativeProtocolHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticTypeSpecNativeProtocolAssembly(dllPath, asmName)
        using let resolver = ReferenceResolver.WithReferences([]string{dllPath})
        let loaded = resolver.Assemblies.Single((item Assembly) -> item.GetName().Name == asmName)
        let contract = NativeProtocolMetadata.Read(loaded)
        Assert.Null(contract.Error)
        Assert.Single(contract.Protocols)
        Assert.Equal("ITypeSpecProto", contract.Protocols[0].FullName)
    }

    @Fact
    func ForeignAssemblyMetadataAttributeWithNativeProtocolKeyIsIgnoredWithoutGS0629() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let foreignDef = fixture.CompileCSharp(`
using System;
namespace System.Reflection {
    [AttributeUsage(AttributeTargets.Assembly, AllowMultiple = true)]
    public sealed class AssemblyMetadataAttribute : Attribute {
        public AssemblyMetadataAttribute(string key, string value) { }
    }
}
`, "ForeignAttrDefLib")
        let consumerLibPath = Path.Combine(fixture.Directory, "ForeignAttrUserLib.dll")
        EmitSyntheticForeignAssemblyMetadataUserAssembly(consumerLibPath, "ForeignAttrUserLib", "ForeignAttrDefLib")
        let (code, diagnostics) = fixture.TryCompile(
            "package ForeignAttrConsumer\nfunc Main() { }\n",
            "foreign-attr-consumer",
            true,
            "/reference:" + foreignDef,
            "/reference:" + consumerLibPath
        )
        Assert.True(code == 0, diagnostics)
        Assert.DoesNotContain("GS0629", diagnostics, StringComparison.Ordinal)
    }

    @Fact
    func RejectedStreamLoadedNativeProtocolAssemblyBaseClauseDoesNotOverflow() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "StreamBaseClauseNativeHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticMarkedNativeAssemblyWithDeepUnmanifestedInterface(dllPath, asmName)
        let runnerPath = fixture.CompileCSharpExecutable(`
using System;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Runtime.Loader;
using System.Threading;
using GSharp.Core.CodeAnalysis.Compilation;
using GSharp.Core.CodeAnalysis.Symbols;
using GSharp.Core.CodeAnalysis.Syntax;
using GSharp.Core.CodeAnalysis.Text;

var _ = typeof(Gsharp.Values.Slice<int>).Assembly;
var markedBytes = File.ReadAllBytes(args[0]);
File.Delete(args[0]);

var customAlc = new AssemblyLoadContext("StreamBaseClauseAlc_" + Guid.NewGuid().ToString("N"), isCollectible: true);
try {
    var markedAsm = customAlc.LoadFromStream(new MemoryStream(markedBytes, writable: false));
    var snapshot = ReferenceResolver.CaptureHostAssemblies()
        .Append(markedAsm)
        .ToImmutableArray();
    using var resolver = ReferenceResolver.WithRuntimeReferences(null, snapshot);
    var compilation = new Compilation(
        resolver,
        SyntaxTree.Parse(SourceText.From("package BaseClauseConsumer\nimport BaseClauseNs\nclass Derived : IUnmanifestedProto { }\nfunc Main() { }\n"))
    );
    int threadExit = 0;
    var worker = new Thread(() => {
        using var image = new MemoryStream();
        var result = compilation.Emit(image);
        if (result.Success) {
            Console.WriteLine("UNEXPECTED_SUCCESS");
            threadExit = 0;
            return;
        }
        foreach (var diagnostic in result.Diagnostics) {
            Console.WriteLine($"DIAG:{diagnostic.Id}:{diagnostic.Message}");
        }
        threadExit = 1;
    }, 1024 * 1024);
    worker.Start();
    worker.Join();
    return threadExit;
} finally {
    customAlc.Unload();
}
`, "StreamBaseClauseChild")
        let (exitCode, output) = RunIsolatedDotnetExecChild(fixture.Directory, runnerPath, []string{dllPath})
        Assert.True(exitCode == 1, "exit=" + exitCode.ToString() + "\n" + output)
        Assert.Contains("DIAG:GS0630:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("DIAG:GS0629:", output, StringComparison.Ordinal)
        Assert.Contains(asmName, output, StringComparison.Ordinal)
    }

    @Fact
    func UnmarkedNativeProtocolAssemblyWithTrailingNamedArgReportsGS0629() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "TrailingNamedNativeProtocolHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticTypeSpecNativeProtocolAssembly(
            dllPath,
            asmName,
            useTypeSpecParent: false,
            trailingNumNamed: 1,
            includeProtocolDeclaration: false
        )
        let (code, diagnostics) = fixture.TryCompile(
            "package TrailingNamedConsumer\nfunc Main() { }\n",
            "trailing-named-native",
            true,
            "/reference:" + dllPath
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0629", diagnostics, StringComparison.Ordinal)
        Assert.Contains("malformed native protocol attribute encoding", diagnostics, StringComparison.Ordinal)
        Assert.Contains(asmName, diagnostics, StringComparison.Ordinal)
    }

    @Fact
    func ExternalMlcPathBackedNativeProtocolAssemblyWithoutRegisteredLookupImportsCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let asmName = "ExternalMlcNativeProtoHost"
        let dllPath = Path.Combine(fixture.Directory, asmName + ".dll")
        EmitSyntheticTypeSpecNativeProtocolAssembly(dllPath, asmName, useTypeSpecParent: false, trailingNumNamed: 0)
        let resolverPaths = HostRuntime.Assemblies().Append(dllPath)
        using let mlc = MetadataLoadContext(PathAssemblyResolver(resolverPaths))
        let externalAsm = mlc.LoadFromAssemblyPath(dllPath)
        let contract = NativeProtocolMetadata.Read(externalAsm)
        Assert.Null(contract.Error)
        Assert.Single(contract.Protocols)
        Assert.Equal("ITypeSpecProto", contract.Protocols[0].FullName)
    }

    @Fact
    func ReferencePackNativeProtocolProducerAndConsumerImportsCleanly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let tfm = "net" + Environment.Version.Major.ToString() + ".0"
        let packPaths = List[string]()
        {
            using let basePackResolver = ReferenceResolver.ForReferencePack(tfm)
            Assert.DoesNotContain(
                "System.Private.CoreLib",
                basePackResolver.Assemblies.Select((a Assembly) -> a.GetName().Name)
            )
            for asm in basePackResolver.Assemblies {
                if ReferenceResolver.TryGetAssemblyPath(asm, out var asmPath) {
                    packPaths.Add(asmPath)
                }
            }
        }
        let producerPath = Path.Combine(fixture.Directory, "RefPackProtoProducer.dll")
        {
            using let producerResolver = ReferenceResolver.ForReferencePack(tfm)
            Assert.DoesNotContain(
                "System.Private.CoreLib",
                producerResolver.Assemblies.Select((a Assembly) -> a.GetName().Name)
            )
            let producerComp = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    producerResolver,
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree
                        .Parse(
                            SourceText.From(
                                "package RefPackProto\npublic protocol IRefPackReader { func Read() int32; }\npublic struct RefPackValue { public func Read() int32 -> 42 }\npublic func Observe(value IRefPackReader) int32 -> value.Read()\n"
                            )
                        )
                )
            using let producerStream = File.Create(producerPath)
            let producerEmit = producerComp.Emit(producerStream, nil, nil, assemblyName: "RefPackProtoProducer")
            Assert.True(
                producerEmit.Success,
                string.Join(
                    "\n",
                    producerEmit.Diagnostics.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.ToString())
                )
            )
        }
        let consumerPaths = List[string](packPaths)
        consumerPaths.Add(producerPath)
        using let consumerResolver = ReferenceResolver.WithReferences(consumerPaths.ToArray())
        let consumerSysRuntime = consumerResolver.Assemblies.Single(
            (a Assembly) -> a.GetName().Name == "System.Runtime"
        )
        Assert.True(ReferenceResolver.TryGetAssemblyPath(consumerSysRuntime, out var consumerSysRuntimePath))
        Assert.Contains("Microsoft.NETCore.App.Ref", consumerSysRuntimePath, StringComparison.OrdinalIgnoreCase)
        let loadedProducer = consumerResolver.Assemblies.Single(
            (a Assembly) -> a.GetName().Name == "RefPackProtoProducer"
        )
        let contract = NativeProtocolMetadata.Read(loadedProducer)
        Assert.Null(contract.Error)
        Assert.Contains(contract.Protocols, (t Type) -> t.FullName == "RefPackProto.IRefPackReader")
        let consumerComp = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(
                consumerResolver,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(
                        SourceText.From(
                            "package RefPackConsumer\nimport RefPackProto\npublic struct ConsumerValue { public func Read() int32 -> 99 }\nfunc Main() {\n    let a IRefPackReader = RefPackValue{}\n    let b IRefPackReader = ConsumerValue{}\n    let _ = Observe(a) + Observe(b)\n}\n"
                        )
                    )
            )
        using let consumerStream = MemoryStream()
        let consumerEmit = consumerComp.Emit(consumerStream, nil, nil, assemblyName: "RefPackConsumer")
        Assert.True(
            consumerEmit.Success,
            string.Join("\n", consumerEmit.Diagnostics.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.ToString()))
        )
    }

    private func EmitSyntheticMarkedNativeAssemblyWithDeepUnmanifestedInterface(
        outputPath string,
        assemblyName string
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtor = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let fixedBlob = BlobBuilder()
        fixedBlob.WriteUInt16(1)
        fixedBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        fixedBlob.WriteSerializedString(FixedArrayAbi.Revision)
        fixedBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(fixedBlob))

        let featureBlob = BlobBuilder()
        featureBlob.WriteUInt16(1)
        featureBlob.WriteSerializedString(NativeProtocolMetadata.FeatureKey)
        featureBlob.WriteSerializedString(NativeProtocolMetadata.Schema)
        featureBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(featureBlob))

        let manifestJson =
        "{\"schema\":\"" + NativeProtocolMetadata.Schema + "\",\"declarations\":[],\"entries\":[]}"
        let manifestBlob = BlobBuilder()
        manifestBlob.WriteUInt16(1)
        manifestBlob.WriteSerializedString(NativeProtocolMetadata.Key)
        manifestBlob.WriteSerializedString(manifestJson)
        manifestBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(manifestBlob))

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let deepAttrCtorSig = BlobBuilder()
        BlobEncoder(deepAttrCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let deepAttrCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(deepAttrCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("DeepBaseClausePayloadAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(1),
            deepAttrCtor
        )
        let ifaceHandle = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            metadata.GetOrAddString("BaseClauseNs"),
            metadata.GetOrAddString("IUnmanifestedProto"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let nestedBlob = BlobBuilder()
        nestedBlob.WriteUInt16(1)
        for var i = 0; i < 50000; i++ {
            nestedBlob.WriteByte(0x1D)
            nestedBlob.WriteByte(0x51)
            nestedBlob.WriteInt32(1)
        }
        nestedBlob.WriteByte(0x08)
        nestedBlob.WriteInt32(0)
        nestedBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(ifaceHandle, deepAttrCtor, metadata.GetOrAddBlob(nestedBlob))

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticUnmarkedNativeProtocolDepWithDeepInterfaceAttr(outputPath string, assemblyName string) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtor = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let featureBlob = BlobBuilder()
        featureBlob.WriteUInt16(1)
        featureBlob.WriteSerializedString(NativeProtocolMetadata.FeatureKey)
        featureBlob.WriteSerializedString(NativeProtocolMetadata.Schema)
        featureBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(featureBlob))

        let manifestJson =
        "{\"schema\":\"" +
            NativeProtocolMetadata.Schema +
            "\",\"declarations\":[{\"type\":\"IBadProtocol\",\"slots\":[]}],\"entries\":[]}"
        let manifestBlob = BlobBuilder()
        manifestBlob.WriteUInt16(1)
        manifestBlob.WriteSerializedString(NativeProtocolMetadata.Key)
        manifestBlob.WriteSerializedString(manifestJson)
        manifestBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(manifestBlob))

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let deepAttrCtorSig = BlobBuilder()
        BlobEncoder(deepAttrCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let deepAttrCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(deepAttrCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("DeepInterfacePayloadAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(1),
            deepAttrCtor
        )
        let ifaceHandle = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            default(StringHandle),
            metadata.GetOrAddString("IBadProtocol"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let nestedBlob = BlobBuilder()
        nestedBlob.WriteUInt16(1)
        for var i = 0; i < 50000; i++ {
            nestedBlob.WriteByte(0x1D)
            nestedBlob.WriteByte(0x51)
            nestedBlob.WriteInt32(1)
        }
        nestedBlob.WriteByte(0x08)
        nestedBlob.WriteInt32(0)
        nestedBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(ifaceHandle, deepAttrCtor, metadata.GetOrAddBlob(nestedBlob))

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticTypeSpecNativeProtocolAssembly(
        outputPath string,
        assemblyName string,
        useTypeSpecParent bool = true,
        trailingNumNamed uint16 = 0,
        includeProtocolDeclaration bool = true
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let parentHandle EntityHandle = if useTypeSpecParent {
            let tsBlob = BlobBuilder()
            tsBlob.WriteByte(0x12)
            tsBlob.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(asmMetadataAttrType))
            metadata.AddTypeSpecification(metadata.GetOrAddBlob(tsBlob))
        } else {
            asmMetadataAttrType
        }

        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtor = metadata.AddMemberReference(
            parentHandle,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let featureBlob = BlobBuilder()
        featureBlob.WriteUInt16(1)
        featureBlob.WriteSerializedString(NativeProtocolMetadata.FeatureKey)
        featureBlob.WriteSerializedString(NativeProtocolMetadata.Schema)
        featureBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(featureBlob))

        let declarationsJson = if includeProtocolDeclaration {
            "[{\"type\":\"ITypeSpecProto\",\"slots\":[]}]"
        } else {
            "[]"
        }
        let manifestJson =
        "{\"schema\":\"" +
            NativeProtocolMetadata.Schema +
            "\",\"declarations\":" +
            declarationsJson +
            ",\"entries\":[]}"
        let manifestBlob = BlobBuilder()
        manifestBlob.WriteUInt16(1)
        manifestBlob.WriteSerializedString(NativeProtocolMetadata.Key)
        manifestBlob.WriteSerializedString(manifestJson)
        manifestBlob.WriteUInt16(trailingNumNamed)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(manifestBlob))

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            default(StringHandle),
            metadata.GetOrAddString("ITypeSpecProto"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticForeignAssemblyMetadataUserAssembly(
        outputPath string,
        assemblyName string,
        foreignDefAsmName string
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let foreignRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString(foreignDefAsmName),
            Version(0, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let foreignAttrType = metadata.AddTypeReference(
            foreignRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = metadata.AddMemberReference(
            foreignAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        let badNativeBlob = BlobBuilder()
        badNativeBlob.WriteUInt16(1)
        badNativeBlob.WriteSerializedString(NativeProtocolMetadata.Key)
        badNativeBlob.WriteSerializedString("{not-valid-json")
        badNativeBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(badNativeBlob))

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticDeepNestedAssemblyAttributeAssembly(
        outputPath string,
        assemblyName string,
        alsoClaimNativeProtocol bool
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtor = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let markerBlob = BlobBuilder()
        markerBlob.WriteUInt16(1)
        markerBlob.WriteSerializedString("GSharp.FixedArrays")
        markerBlob.WriteSerializedString("1")
        markerBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(markerBlob))

        if alsoClaimNativeProtocol {
            let nativeBlob = BlobBuilder()
            nativeBlob.WriteUInt16(1)
            nativeBlob.WriteSerializedString("GSharp.NativeProtocols")
            nativeBlob.WriteSerializedString("{}")
            nativeBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(nativeBlob))
        }

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let deepAttrCtorSig = BlobBuilder()
        BlobEncoder(deepAttrCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Object())
        let deepAttrCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(deepAttrCtorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("DeepPayloadAttribute"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(1),
            deepAttrCtor
        )
        let nestedBlob = BlobBuilder()
        nestedBlob.WriteUInt16(1)
        for var i = 0; i < 50000; i++ {
            nestedBlob.WriteByte(0x1D)
            nestedBlob.WriteByte(0x51)
            nestedBlob.WriteInt32(1)
        }
        nestedBlob.WriteByte(0x08)
        nestedBlob.WriteInt32(0)
        nestedBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, deepAttrCtor, metadata.GetOrAddBlob(nestedBlob))

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticTypeSpecAliasedGenericEnumAssembly(outputPath string, assemblyName string) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let enumRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let attrRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtor = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let markerBlob = BlobBuilder()
        markerBlob.WriteUInt16(1)
        markerBlob.WriteSerializedString("GSharp.FixedArrays")
        markerBlob.WriteSerializedString("1")
        markerBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(markerBlob))

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Holder`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = metadata.AddGenericParameter(
            holderType,
            GenericParameterAttributes.None,
            metadata.GetOrAddString("T"),
            0
        )

        let fieldSig = BlobBuilder()
        fieldSig.WriteByte(0x06)
        fieldSig.WriteByte(0x06)
        let _ = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob(fieldSig)
        )
        let enumType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("E"),
            enumRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddNestedType(enumType, holderType)

        // TypeSpec #1: VALUETYPE Holder`1+E (alias for enum definition)
        let aliasSig = BlobBuilder()
        aliasSig.WriteByte(0x11)
        aliasSig.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(enumType))
        let aliasTs = metadata.AddTypeSpecification(metadata.GetOrAddBlob(aliasSig))

        // TypeSpec #2: GENERICINST VALUETYPE Holder`1+E <int32>
        let instSig = BlobBuilder()
        instSig.WriteByte(0x15)
        instSig.WriteByte(0x11)
        instSig.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(enumType))
        instSig.WriteCompressedInteger(1)
        instSig.WriteByte(0x08)
        let instTs = metadata.AddTypeSpecification(metadata.GetOrAddBlob(instSig))

        // Attr ctor takes 2 params:
        //   param 0: VALUETYPE TypeSpec#2 (GENERICINST alias inside VALUETYPE TypeSpec)
        //   param 1: GENERICINST VALUETYPE TypeSpec#1 <int32> (TypeSpec alias inside GENERICINST)
        let ctorSig = BlobBuilder()
        ctorSig.WriteByte(0x20)
        ctorSig.WriteCompressedInteger(2)
        ctorSig.WriteByte(0x01)
        ctorSig.WriteByte(0x11)
        ctorSig.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(instTs))
        ctorSig.WriteByte(0x15)
        ctorSig.WriteByte(0x11)
        ctorSig.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(aliasTs))
        ctorSig.WriteCompressedInteger(1)
        ctorSig.WriteByte(0x08)
        let attrCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("AliasedEnumAttr"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(2),
            attrCtor
        )
        let apiType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Api"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(2),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let attrVal = BlobBuilder()
        attrVal.WriteUInt16(1)
        attrVal.WriteInt16(1)
        attrVal.WriteInt16(2)
        attrVal.WriteUInt16(0)
        metadata.AddCustomAttribute(apiType, attrCtor, metadata.GetOrAddBlob(attrVal))

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticBoxedConstructedNestedEnumAssembly(
        outputPath string,
        assemblyName string,
        serializedEnumName string
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let enumRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Enum")
        )
        let attrRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtor = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let markerBlob = BlobBuilder()
        markerBlob.WriteUInt16(1)
        markerBlob.WriteSerializedString("GSharp.FixedArrays")
        markerBlob.WriteSerializedString("1")
        markerBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtor, metadata.GetOrAddBlob(markerBlob))

        let _ = metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let holderType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Holder`1"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = metadata.AddGenericParameter(
            holderType,
            GenericParameterAttributes.None,
            metadata.GetOrAddString("T"),
            0
        )

        let fieldSig = BlobBuilder()
        fieldSig.WriteByte(0x06)
        fieldSig.WriteByte(0x06)
        let _ = metadata.AddFieldDefinition(
            FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
            metadata.GetOrAddString("value__"),
            metadata.GetOrAddBlob(fieldSig)
        )
        let enumType = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Sealed,
            default(StringHandle),
            metadata.GetOrAddString("E"),
            enumRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddNestedType(enumType, holderType)

        let ctorSig = BlobBuilder()
        ctorSig.WriteByte(0x20)
        ctorSig.WriteCompressedInteger(1)
        ctorSig.WriteByte(0x01)
        ctorSig.WriteByte(0x1C)
        let attrCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("BoxedAttr"),
            attrRef,
            MetadataTokens.FieldDefinitionHandle(2),
            attrCtor
        )
        let apiType = metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("Api"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(2),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let attrVal = BlobBuilder()
        attrVal.WriteUInt16(1)
        attrVal.WriteByte(0x55)
        attrVal.WriteSerializedString(serializedEnumName)
        attrVal.WriteInt16(1)
        attrVal.WriteUInt16(0)
        metadata.AddCustomAttribute(apiType, attrCtor, metadata.GetOrAddBlob(attrVal))

        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticModuleRefBaseAssembly(outputPath string, assemblyName string, sameModule bool) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        let targetModName = if sameModule {
            assemblyName + ".dll"
        } else {
            "OtherModule.netmodule"
        }
        let modRef = metadata.AddModuleReference(metadata.GetOrAddString(targetModName))
        let baseTypeRef = metadata.AddTypeReference(modRef, default(StringHandle), metadata.GetOrAddString("CycleSelf"))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("CycleSelf"),
            baseTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticObjectFirstAssemblyMetadataAssembly(outputPath string, assemblyName string) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().Object()
                p.AddParameter().Type().String()
            }
        )
        let ctorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ctorHandle
        )
        let attrBlob = BlobBuilder()
        attrBlob.WriteUInt16(1)
        // First parameter is object (boxed string: 0x0E tag + SerString), second is string.
        attrBlob.WriteByte(0x0E)
        attrBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        attrBlob.WriteSerializedString(FixedArrayAbi.Revision)
        attrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorHandle, metadata.GetOrAddBlob(attrBlob))
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticMarkedLocalApiFieldRefAssembly(
        outputPath string,
        assemblyName string,
        depAssemblyName string,
        depTypeName string,
        depPublicKeyToken []?uint8 = nil,
        emitField bool = true
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let depRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString(depAssemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            if depPublicKeyToken != nil {
                metadata.GetOrAddBlob(depPublicKeyToken)
            } else {
                default(BlobHandle)
            },
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        let depTypeRef = metadata.AddTypeReference(depRef, default(StringHandle), metadata.GetOrAddString(depTypeName))
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let fieldList = if emitField {
            let fieldSig = BlobBuilder()
            fieldSig.WriteByte(0x06)
            fieldSig.WriteByte(0x12)
            fieldSig.WriteCompressedInteger((MetadataTokens.GetRowNumber(depTypeRef) << 2) | 1)
            metadata.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static,
                metadata.GetOrAddString("Value"),
                metadata.GetOrAddBlob(fieldSig)
            )
        } else {
            MetadataTokens.FieldDefinitionHandle(1)
        }
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("LocalApi"),
            objectRef,
            fieldList,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitSyntheticMultiModuleManifestAssembly(outputPath string, assemblyName string) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let asmMetadataAttrType = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute")
        )
        let asmMetadataCtorSig = BlobBuilder()
        BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let asmMetadataCtorRef = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(asmMetadataCtorSig)
        )
        let capabilityBlob = BlobBuilder()
        capabilityBlob.WriteUInt16(1)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
        capabilityBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddAssemblyFile(
            metadata.GetOrAddString("Secondary.netmodule"),
            metadata.GetOrAddBlob([]uint8{1, 2, 3, 4}),
            containsMetadata: true
        )
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitMalformedNestedObjectAssemblyMetadataAssembly(outputPath string, assemblyName string) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().Object()
            }
        )
        let ctorHandle = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.NotPublic | TypeAttributes.Class | TypeAttributes.Sealed,
            metadata.GetOrAddString("System.Reflection"),
            metadata.GetOrAddString("AssemblyMetadataAttribute"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            ctorHandle
        )
        let deepBlob = BlobBuilder()
        deepBlob.WriteUInt16(1)
        deepBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
        for var i = 0; i < 50000; i++ {
            deepBlob.WriteByte(0x1D)
            deepBlob.WriteByte(0x51)
            deepBlob.WriteInt32(1)
        }
        deepBlob.WriteByte(0x08)
        deepBlob.WriteInt32(0)
        deepBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, ctorHandle, metadata.GetOrAddBlob(deepBlob))
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitCyclicNestedAssemblyAttributeAssembly(outputPath string, assemblyName string, marked bool) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let asmHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attributeRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Attribute")
        )
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Void(),
            (_ ParametersEncoder) -> { }
        )
        let cyclicCtor = metadata.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
            MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let attrA = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("CyclicAttrA"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            cyclicCtor
        )
        let attrB = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("CyclicAttrB"),
            attributeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        metadata.AddNestedType(attrA, attrB)
        metadata.AddNestedType(attrB, attrA)
        let emptyAttrBlob = BlobBuilder()
        emptyAttrBlob.WriteUInt16(1)
        emptyAttrBlob.WriteUInt16(0)
        metadata.AddCustomAttribute(asmHandle, cyclicCtor, metadata.GetOrAddBlob(emptyAttrBlob))
        if marked {
            let asmMetadataAttrType = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System.Reflection"),
                metadata.GetOrAddString("AssemblyMetadataAttribute")
            )
            let asmMetadataCtorSig = BlobBuilder()
            BlobEncoder(asmMetadataCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type().String()
                    p.AddParameter().Type().String()
                }
            )
            let asmMetadataCtorRef = metadata.AddMemberReference(
                asmMetadataAttrType,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob(asmMetadataCtorSig)
            )
            let capabilityBlob = BlobBuilder()
            capabilityBlob.WriteUInt16(1)
            capabilityBlob.WriteSerializedString(FixedArrayAbi.CapabilityKey)
            capabilityBlob.WriteSerializedString(FixedArrayAbi.Revision)
            capabilityBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, asmMetadataCtorRef, metadata.GetOrAddBlob(capabilityBlob))
        }
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitCyclicNestedTypeAssembly(
        outputPath string,
        assemblyName string,
        marked bool,
        escapedBeforeCycle bool
    ) {
        let metadata = MetadataBuilder()
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let assemblyHandle = metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let runtimeRef = metadata.AddAssemblyReference(
            metadata.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = metadata.AddTypeReference(
            runtimeRef,
            metadata.GetOrAddString("System"),
            metadata.GetOrAddString("Object")
        )
        if marked {
            let metadataAttrRef = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System.Reflection"),
                metadata.GetOrAddString("AssemblyMetadataAttribute")
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (ret ReturnTypeEncoder) -> ret.Void(),
                (parameters ParametersEncoder) -> {
                    parameters.AddParameter().Type().String()
                    parameters.AddParameter().Type().String()
                }
            )
            let ctorRef = metadata.AddMemberReference(
                metadataAttrRef,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob(ctorSig)
            )
            let attrBlob = BlobBuilder()
            attrBlob.WriteUInt16(1)
            attrBlob.WriteSerializedString("GSharp.FixedArrays")
            attrBlob.WriteSerializedString("1")
            attrBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(assemblyHandle, ctorRef, metadata.GetOrAddBlob(attrBlob))
        }
        metadata.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            metadata.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        if escapedBeforeCycle {
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString("Odd[Name"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
        }
        let nodeA = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("CycleA"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let nodeB = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("CycleB"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddNestedType(nodeA, nodeB)
        metadata.AddNestedType(nodeB, nodeA)
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        File.WriteAllBytes(outputPath, peBlob.ToArray())
    }

    @Theory
    @InlineData(true, "valid", false)
    @InlineData(true, "valid", true)
    @InlineData(true, "canonical-branch", false)
    @InlineData(true, "canonical-branch", true)
    @InlineData(true, "split", false)
    @InlineData(true, "split", true)
    @InlineData(true, "nullable", false)
    @InlineData(true, "nullable", true)
    @InlineData(true, "nested-nullable", false)
    @InlineData(true, "nested-nullable", true)
    @InlineData(true, "lookalike", false)
    @InlineData(true, "lookalike", true)
    @InlineData(true, "missing-target", false)
    @InlineData(true, "missing-target", true)
    @InlineData(false, "split", false)
    @InlineData(false, "split", true)
    func MarkedReexportedTypesAreValidatedCompletely(marked bool, scenario string, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let marker = if marked {
            "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
        } else {
            ""
        }
        let facadeReference = Path.Combine(referenceDirectory, "ReexportFacade.dll")
        if scenario == "canonical-branch" {
            let facade = fixture.CompileCSharpWithReference(`
using System.Reflection;
using System.Runtime.CompilerServices;
using Gsharp.Values.FixedArrays.V1;
` + marker + `
[assembly: TypeForwardedTo(typeof(Empty<>))]
[assembly: TypeForwardedTo(typeof(Leaf<>))]
[assembly: TypeForwardedTo(typeof(Branch<,,>))]
`, "ReexportFacade", facadeReference)
            let imported = if referenceAssembly {
                facadeReference
            } else {
                facade
            }
            let (code, diagnostics) = fixture.TryCompile(
                "package ReexportConsumer\nfunc Main() { }\n",
                "reexport-canonical",
                true,
                "/reference:" + imported
            )
            Assert.True(code == 0, diagnostics)
            IlVerifier.Verify(facade)
            IlVerifier.Verify(facadeReference)
            return
        }
        if scenario == "lookalike" {
            let lookalikeRef = Path.Combine(referenceDirectory, "LookalikeTarget.dll")
            let lookalikeTarget = CompileClientWithReference(fixture, `
namespace Gsharp.Values.FixedArrays.V1 {
    public struct Leaf<T> { public T Item; }
}
`, "LookalikeTarget", lookalikeRef)
            let facade = CompileClientWithReference(fixture, `
using System.Reflection;
using System.Runtime.CompilerServices;
` + marker + `
[assembly: TypeForwardedTo(typeof(Gsharp.Values.FixedArrays.V1.Leaf<>))]
`, "ReexportFacade", facadeReference, lookalikeTarget)
            let importedFacade = if referenceAssembly {
                facadeReference
            } else {
                facade
            }
            let importedTarget = if referenceAssembly {
                lookalikeRef
            } else {
                lookalikeTarget
            }
            let (code, diagnostics) = fixture.TryCompile(
                "package ReexportLookalikeConsumer\nfunc Main() { }\n",
                "reexport-lookalike",
                true,
                "/reference:" + importedFacade,
                "/reference:" + importedTarget
            )
            Assert.NotEqual(0, code)
            Assert.Contains("reexport-lookalike.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            return
        }
        let targetSource = switch scenario {
            case "valid": `
using Gsharp.Values.FixedArrays.V1;
public static class ForwardedApi {
    public static Branch<string?,Leaf<string?>,Leaf<string?>> Value;
}
`
            case "split": `
using Gsharp.Values.FixedArrays.V1;
public static class ForwardedApi {
    public static Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>> Value;
}
`
            case "nullable": `
using Gsharp.Values.FixedArrays.V1;
public static class ForwardedApi {
    public static Branch<string,Leaf<string?>,Leaf<string?>> Value;
}
`
            case "nested-nullable": `
using Gsharp.Values.FixedArrays.V1;
public class ForwardedApi {
    public static class Nested {
        public static Branch<string,Leaf<string?>,Leaf<string?>> Value;
    }
}
`
            default: `
public static class ForwardedApi { }
`
        }
        let targetRef = Path.Combine(referenceDirectory, "ReexportTarget.dll")
        let target = fixture.CompileCSharpWithReference(targetSource, "ReexportTarget", targetRef)
        let facade = fixture.CompileCSharpWithReference(`
using System.Reflection;
using System.Runtime.CompilerServices;
` + marker + `
[assembly: TypeForwardedTo(typeof(ForwardedApi))]
`, "ReexportFacade", facadeReference, target)
        let importedFacade = if referenceAssembly {
            facadeReference
        } else {
            facade
        }
        let importedTarget = if referenceAssembly {
            targetRef
        } else {
            target
        }
        let references = if scenario == "missing-target" {
            []string{"/reference:" + importedFacade}
        } else {
            []string{"/reference:" + importedFacade, "/reference:" + importedTarget}
        }
        let (code, diagnostics) = fixture.TryCompile(
            "package ReexportConsumer\nfunc Main() { }\n",
            "reexport-consumer",
            true,
            references
        )
        if marked && scenario != "valid" {
            Assert.NotEqual(0, code)
            Assert.Contains("reexport-consumer.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
            IlVerifier.Verify(target)
            IlVerifier.Verify(targetRef)
            IlVerifier.Verify(facade, []string{target})
            IlVerifier.Verify(facadeReference, []string{targetRef})
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ForeignReexportPreservesSubstitutedNullabilityAndValueFields(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "foreign.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.CompilerServices;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
[assembly: TypeForwardedTo(typeof(Leaf<>))]
namespace FixedForeign {
    public class Holder<T> { public T Item = default!; public T Echo(T value) => value; }
    public static class Exports {
        public static Holder<Branch<int,Leaf<int>,Leaf<int>>> Box() => new() { Item = Values()[0] };
        public static List<Branch<int,Leaf<int>,Leaf<int>>> Values() => new() {
            new() { Left = new() { Item = 200 }, Right = new() { Item = 201 } }
        };
        public static Branch<string?,Leaf<string?>,Leaf<string?>> Text() => new() { Right = new() { Item = "present" } };
        public static Branch<T?,Leaf<T?>,Leaf<T?>> Open<T>(T? value) => new() { Left = new() { Item = value } };
        public static Branch<Gsharp.Values.Slice<int>,Leaf<Gsharp.Values.Slice<int>>,Leaf<Gsharp.Values.Slice<int>>> Descriptors() => new() {
            Left = new() { Item = Gsharp.Values.Slice<int>.FromArray(new[] { 200 }) }
        };
    }
}`, "FixedForeign", reference)
        let imported = if referenceAssembly {
            reference
        } else {
            foreign
        }
        let app = fixture.Compile(`
package FixedForeignConsumer
import FixedForeign
import System
func Main() {
    let values = Exports.Values()
    Console.WriteLine(values[0].Left.Item)
    let box = Exports.Box()
    var local = box.Echo(box.Item)
    local.Left.Item = 99
    Console.WriteLine(box.Item.Left.Item)
    let text = Exports.Text()
    Console.WriteLine(text.Left.Item == nil)
    let present string? = text.Right.Item
    Console.WriteLine(present)
    var descriptors = Exports.Descriptors()
    var copied = descriptors
    copied.Left.Item[0] = 88
    Console.WriteLine(descriptors.Left.Item[0])
    let optional = Exports.Open[string](nil)
    Console.WriteLine(optional.Left.Item == nil)
    let nonOptional = Exports.Open[int32](7)
    let certain int32 = nonOptional.Left.Item
    Console.WriteLine(certain)
}`, "foreign-consumer", true, "/reference:" + imported)
        IlVerifier.Verify(foreign)
        IlVerifier.Verify(app, []string{foreign})
        Assert.Equal("200\n200\nTrue\npresent\n88\nTrue\n7\n", fixture.Run(app))
        let (code, diagnostics) = fixture.TryCompile(`
package FixedNullRejected
import FixedForeign
func Needs(value string) { }
func Main() { Needs(Exports.Text().Left.Item) }
`, "fixed-null-rejected", true, "/reference:" + imported)
        Assert.NotEqual(0, code)
        this.output.WriteLine(diagnostics)
        Assert.Contains("GS0154", diagnostics, StringComparison.Ordinal)
        Assert.Contains("fixed-null-rejected.gs(5,21,5,45)", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func LookalikeIsOrdinaryUnlessItClaimsNativeShape(marked bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let foreign = fixture.CompileCSharp(`
using System.Reflection;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
namespace Gsharp.Values.FixedArrays.V1 {
    public struct Leaf<T> { public T Item; }
    public static class Lookalike { public static Leaf<int> Value; }
}`, "Lookalike")
        let (code, diagnostics) = fixture.TryCompile(
            "package LookalikeConsumer\nfunc Main() { }\n",
            "lookalike",
            true,
            "/reference:" + foreign
        )
        if marked {
            Assert.NotEqual(0, code)
            Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
            Assert.Contains("lookalike.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func MarkedInheritedGenericShapesAreValidated(nullableMismatch bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "inherited.ref.dll")
        let shape = if nullableMismatch {
            "Branch<string,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>>"
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class Parent<T> { }
public class Child: Parent<` + shape + `> { }
`, "InheritedShape", reference)
        let (code, diagnostics) = fixture.TryCompile(
            "package BadInheritance\nfunc Main() { }\n",
            "bad-inheritance",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                )
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
        Assert.Contains("bad-inheritance.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
    }

    @Fact
    func MarkedOrdinaryHelperIsNotMistakenForACarrier() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let foreign = fixture.CompileCSharp(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace Gsharp.Values.FixedArrays.V1 {
    public class Helper<T> { public T Item = default!; }
    public static class Api { public static Helper<Leaf<int>> Make() => new(); }
}`, "OrdinaryHelper")
        let (code, diagnostics) = fixture.TryCompile(
            "package HelperConsumer\nfunc Main() { }\n",
            "ordinary-helper",
            true,
            "/reference:" + foreign
        )
        Assert.True(code == 0, diagnostics)
    }

    @Theory
    @InlineData(false, "valid", false)
    @InlineData(false, "valid", true)
    @InlineData(false, "split", false)
    @InlineData(false, "split", true)
    @InlineData(false, "nullable", false)
    @InlineData(false, "nullable", true)
    @InlineData(true, "valid", false)
    @InlineData(true, "valid", true)
    @InlineData(true, "split", false)
    @InlineData(true, "split", true)
    @InlineData(true, "nullable", false)
    @InlineData(true, "nullable", true)
    func FixedBearingInterfaceInheritanceIsValidated(marked bool, shapeCase string, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "interface.ref.dll")
        let shape = switch shapeCase {
            case "split": "Branch<int,Empty<int>,Branch<int,Leaf<int>,Leaf<int>>>"
            case "nullable": "Branch<string,Leaf<string?>,Leaf<string?>>"
            default: "Branch<string?,Leaf<string?>,Leaf<string?>>"
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
public interface Parent<T> { }
public interface Child: Parent<` + shape + `> { }
`, "InterfaceShape", reference)
        let (code, diagnostics) = fixture.TryCompile(
            "package InterfaceConsumer\nfunc Main() { }\n",
            "interface-shape",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                )
        )
        if marked && shapeCase != "valid" {
            Assert.NotEqual(0, code)
            Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
            Assert.Contains("interface-shape.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
        IlVerifier.Verify(foreign)
        IlVerifier.Verify(reference)
    }

    @Theory
    @InlineData(false, false, false, false)
    @InlineData(false, false, false, true)
    @InlineData(false, false, true, false)
    @InlineData(false, false, true, true)
    @InlineData(false, true, false, false)
    @InlineData(false, true, false, true)
    @InlineData(false, true, true, false)
    @InlineData(false, true, true, true)
    @InlineData(true, false, false, false)
    @InlineData(true, false, false, true)
    @InlineData(true, false, true, false)
    @InlineData(true, false, true, true)
    @InlineData(true, true, false, false)
    @InlineData(true, true, false, true)
    @InlineData(true, true, true, false)
    @InlineData(true, true, true, true)
    func FixedBearingGenericConstraintsAreValidated(marked bool, method bool, valid bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "constraint.ref.dll")
        let shape = if valid {
            "Branch<string?,Leaf<string?>,Leaf<string?>>"
        } else {
            "Branch<string,Leaf<string?>,Leaf<string?>>"
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
public interface Parent<T> { }
` + (
                    if method {
                        "public class Api { public static void Consume<T>() where T: Parent<" + shape + "> { } }"
                    } else {
                        "public class Api<T> where T: Parent<" + shape + "> { }"
                    }
                ), "ConstraintShape", reference)
        let (code, diagnostics) = fixture.TryCompile(
            "package ConstraintConsumer\nfunc Main() { }\n",
            "constraint-shape",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                )
        )
        if marked && !valid {
            Assert.NotEqual(0, code)
            Assert.Contains("GS0630", diagnostics, StringComparison.Ordinal)
            Assert.Contains("constraint-shape.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
        IlVerifier.Verify(foreign)
        IlVerifier.Verify(reference)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func InterfaceFixedElementNullabilitySurvivesImport(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "interface-nullable.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace InterfaceNullable {
    public interface Root<T> { T Item { get; } }
    public interface Middle<T>: Root<Branch<T,Leaf<T>,Leaf<T>>> { }
    public interface Child: Middle<string?> { }
    public static class Api { public static Child Make() => null!; }
}`, "InterfaceNullable", reference)
        let (code, diagnostics) = fixture.TryCompile(`
package InterfaceNullRejected
import InterfaceNullable
func Needs(value string) { }
func Main() { Needs(Api.Make().Item.Left.Item) }
`, "interface-null-rejected", true, "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ))
        Assert.NotEqual(0, code)
        Assert.Contains("interface-null-rejected.gs(5,21,5,46): error GS0154:", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func InheritedMethodConstraintSubstitutionValidatesElementAnnotations(valid bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "inherited-constraint.ref.dll")
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let baseReference = Path.Combine(referenceDirectory, "ConstraintBase.dll")
        let baseContract = fixture.CompileCSharpWithReference(`
using Gsharp.Values.FixedArrays.V1;
public interface Parent<T> { }
public class Api<T> {
    public static void Consume<U>() where U: Parent<Branch<T,Leaf<T?>,Leaf<T?>>> { }
}
`, "ConstraintBase", baseReference)
        let baseImport = if referenceAssembly {
            baseReference
        } else {
            baseContract
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class ClosedApi: Api<` + (
                    if valid {
                        "string?"
                    } else {
                        "string"
                    }
                ) + `> { }
`, "InheritedConstraint", reference, baseImport)
        let (code, diagnostics) = fixture.TryCompile(
            "package ConstraintConsumer\nfunc Main() { }\n",
            "inherited-constraint",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ),
            "/reference:" + baseImport
        )
        if valid {
            Assert.True(code == 0, diagnostics)
        } else {
            Assert.NotEqual(0, code)
            Assert.Contains("inherited-constraint.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("contradictory element nullability", diagnostics, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(false, false, true)
    @InlineData(false, true, false)
    @InlineData(false, true, true)
    @InlineData(true, false, false)
    @InlineData(true, false, true)
    @InlineData(true, true, false)
    @InlineData(true, true, true)
    func TransitiveFixedRelationshipsValidateClosedElementAnnotations(
        interfaceType bool,
        valid bool,
        referenceAssembly bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "transitive-relationship.ref.dll")
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let baseReference = Path.Combine(referenceDirectory, "TransitiveBase.dll")
        let kind = if interfaceType {
            "interface"
        } else {
            "class"
        }
        let baseContract = fixture.CompileCSharpWithReference(`
using Gsharp.Values.FixedArrays.V1;
public ` + kind + ` Parent<T> { }
public ` + kind + ` Middle<T>: Parent<Branch<T,Leaf<T?>,Leaf<T?>>> { }
`, "TransitiveBase", baseReference)
        let baseImport = if referenceAssembly {
            baseReference
        } else {
            baseContract
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public ` + kind + ` Child: Middle<` + (
                    if valid {
                        "string?"
                    } else {
                        "string"
                    }
                ) + `> { }
`, "TransitiveRelationship", reference, baseImport)
        let (code, diagnostics) = fixture.TryCompile(
            "package TransitiveConsumer\nfunc Main() { }\n",
            "transitive-relationship",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ),
            "/reference:" + baseImport
        )
        if valid {
            Assert.True(code == 0, diagnostics)
        } else {
            Assert.NotEqual(0, code)
            Assert.Contains("transitive-relationship.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("contradictory element nullability", diagnostics, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func ConstructorFixedSignaturesUseReceiverAnnotations(valid bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "constructor-nullable.ref.dll")
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let baseReference = Path.Combine(referenceDirectory, "ConstructorBase.dll")
        let baseContract = fixture.CompileCSharpWithReference(`
using Gsharp.Values.FixedArrays.V1;
public class Parent<T> {
    public Parent(Branch<T,Leaf<T?>,Leaf<T?>> value) { }
}
`, "ConstructorBase", baseReference)
        let baseImport = if referenceAssembly {
            baseReference
        } else {
            baseContract
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public class Child: Parent<` + (
                    if valid {
                        "string?"
                    } else {
                        "string"
                    }
                ) + `> {
    public Child(): base(default) { }
}
`, "ConstructorNullable", reference, baseImport)
        let (code, diagnostics) = fixture.TryCompile(
            "package ConstructorConsumer\nfunc Main() { }\n",
            "constructor-nullable",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ),
            "/reference:" + baseImport
        )
        if valid {
            Assert.True(code == 0, diagnostics)
        } else {
            Assert.NotEqual(0, code)
            Assert.Contains("constructor-nullable.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("contradictory element nullability", diagnostics, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(false, false, true)
    @InlineData(false, true, false)
    @InlineData(false, true, true)
    @InlineData(true, false, false)
    @InlineData(true, false, true)
    @InlineData(true, true, false)
    @InlineData(true, true, true)
    func AmbiguousFixedInterfaceAnnotationsRequireAnExplicitContract(
        marked bool,
        referenceAssembly bool,
        memberCarrier bool
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "ambiguous-interface.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + (
                    if memberCarrier {
                        `
public interface Parent<T> { Leaf<T> Item { get; } }
public interface Left: Parent<string> { }
public interface Right: Parent<string?> { }
`
                    } else {
                        `
public interface Parent<T> { }
public interface Left: Parent<Leaf<string>> { }
public interface Right: Parent<Leaf<string?>> { }
`
                    }
                ) + `
public interface Child: Left,Right { }
`, "AmbiguousInterface", reference)
        let (code, diagnostics) = fixture.TryCompile(
            "package AmbiguousConsumer\nfunc Main() { }\n",
            "ambiguous-interface",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                )
        )
        if marked {
            Assert.NotEqual(0, code)
            Assert.Contains("ambiguous-interface.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("ambiguous fixed-bearing interface annotations", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func ConstructedInterfaceMemberProjectionSelectsTheActualOverload(reverse bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "multiple-interfaces.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
namespace MultipleInterfaces {
    public interface Parent<T> { T Echo(T value); }
    public interface Child: ` + (
                    if reverse {
                        "Parent<string>,Parent<int>"
                    } else {
                        "Parent<int>,Parent<string>"
                    }
                ) + ` { }
    public sealed class Implementation: Child {
        public int Echo(int value) => value + 1;
        public string Echo(string value) => "typed:" + value;
    }
    public static class Api { public static Child Make() => new Implementation(); }
}`, "MultipleInterfaces", reference)
        let consumer = fixture.Compile(`package InterfaceOverloads
import System
import MultipleInterfaces
func Main() {
    Console.WriteLine(Api.Make().Echo("ok"))
    Console.WriteLine(Api.Make().Echo(3))
}
`, "interface-overloads", true, "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ))
        IlVerifier.Verify(foreign)
        IlVerifier.Verify(reference)
        IlVerifier.Verify(consumer, []string{foreign})
        Assert.Equal("typed:ok\n4\n", fixture.Run(consumer))
        using let resolver = ReferenceResolver.WithReferences(
            []string{
                if referenceAssembly {
                    reference
                } else {
                    foreign
                }
            }
        )
        Assert.True(resolver.TryResolveType("MultipleInterfaces.Child", out var child))
        let receiver = TypeSymbol.FromClrTypeWithoutNullability(child, NullabilityFreeReason.ResolvedTypeName)
        for parent in child.GetInterfaces() {
            let method = parent.GetMethod("Echo")!!
            Assert.Equal(
                method.ReturnType.FullName,
                MemberLookup.GetClrMethodReturnTypeSymbol(receiver, method).ClrType?.FullName
            )
            Assert.Equal(
                method.GetParameters()[0].ParameterType.FullName,
                MemberLookup.GetClrMethodParameterTypeSymbol(receiver, method, 0).ClrType?.FullName
            )
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func SameNamedInterfaceElementsRetainTheirAssemblyIdentity(reverse bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let common = fixture.CompileCSharp(`
using Gsharp.Values.FixedArrays.V1;
namespace IdentityContracts {
    public interface Parent<T> { Leaf<T> Echo(Leaf<T> value); Leaf<T> Value { get; } }
}`, "IdentityContracts")
        let referenceDirectory = Directory.CreateDirectory(Path.Combine(fixture.Directory, "ref")).FullName
        let leftReference = Path.Combine(referenceDirectory, "LeftIdentity.dll")
        let left = fixture.CompileCSharpWithReference(`
namespace Contracts { public class Item { } }
namespace LeftIdentity { public interface Side: IdentityContracts.Parent<Contracts.Item> { } }
`, "LeftIdentity", leftReference, common)
        let rightReference = Path.Combine(referenceDirectory, "RightIdentity.dll")
        let right = fixture.CompileCSharpWithReference(`
namespace Contracts { public class Item { } }
namespace RightIdentity { public interface Side: IdentityContracts.Parent<Contracts.Item> { } }
`, "RightIdentity", rightReference, common)
        let reference = Path.Combine(referenceDirectory, "IdentityBridge.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace IdentityBridge { public interface Child: ` + (
                    if reverse {
                        "RightIdentity.Side,LeftIdentity.Side"
                    } else {
                        "LeftIdentity.Side,RightIdentity.Side"
                    }
                ) + ` { } }
`, "IdentityBridge", reference, common, left, right)
        let selectedLeft = if referenceAssembly {
            leftReference
        } else {
            left
        }
        let selectedRight = if referenceAssembly {
            rightReference
        } else {
            right
        }
        let selected = if referenceAssembly {
            reference
        } else {
            foreign
        }
        let (code, diagnostics) = fixture.TryCompile(
            "package IdentityConsumer\nfunc Main() { }\n",
            "identity-consumer",
            true,
            "/reference:" + selected,
            "/reference:" + selectedLeft,
            "/reference:" + selectedRight,
            "/reference:" + common
        )
        Assert.True(code == 0, diagnostics)
        using let resolver = ReferenceResolver.WithReferences([]string{selected, selectedLeft, selectedRight, common})
        Assert.True(resolver.TryResolveType("IdentityBridge.Child", out var child))
        let receiver = TypeSymbol.FromClrTypeWithoutNullability(child, NullabilityFreeReason.ResolvedTypeName)
        let parents = child
            .GetInterfaces()
            .Where(
                (type Type) -> type.IsGenericType &&
                    type.GetGenericTypeDefinition().FullName == "IdentityContracts.Parent`1"
            )
            .ToArray()
        Assert.Equal(2, parents.Length)
        Assert.NotEqual(
            parents[0].GetGenericArguments()[0].AssemblyQualifiedName,
            parents[1].GetGenericArguments()[0].AssemblyQualifiedName
        )
        for parent in parents {
            let method = parent.GetMethod("Echo")!!
            Assert.Equal(
                method.ReturnType.AssemblyQualifiedName,
                MemberLookup.GetClrMethodReturnTypeSymbol(receiver, method).ClrType?.AssemblyQualifiedName
            )
            Assert.Equal(
                method.GetParameters()[0].ParameterType.AssemblyQualifiedName,
                MemberLookup.GetClrMethodParameterTypeSymbol(receiver, method, 0).ClrType?.AssemblyQualifiedName
            )
            let property = parent.GetProperty("Value")!!
            Assert.Equal(
                property.PropertyType.AssemblyQualifiedName,
                MemberLookup.GetClrPropertyTypeSymbol(receiver, property).ClrType?.AssemblyQualifiedName
            )
        }
        for image in[]string{left, leftReference, right, rightReference, foreign, reference} {
            IlVerifier.Verify(image, []string{common, left, right})
        }
        IlVerifier.Verify(common)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func UnreadableMarkedAnnotationsFailClosed(marked bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "unreadable-annotations.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
` + (
                    if marked {
                        "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                    } else {
                        ""
                    }
                ) + `
public static class Api { public static Branch<string,Leaf<string?>,Leaf<string?>> Value; }
`, "UnreadableAnnotations", reference)
        let targetPath = if referenceAssembly {
            reference
        } else {
            foreign
        }
        using let original = ReferenceResolver.WithReferences([]string{targetPath, typeof(Slice[_]).Assembly.Location})
        let assembly = original.Assemblies.Single(
            (candidate Assembly) -> candidate.GetName().Name == "UnreadableAnnotations"
        )
        let fault = UnreadableAnnotationAssembly(assembly)
        Assert.True(ReferenceResolver.RegisterAssemblyImage(fault, File.ReadAllBytes(targetPath)))
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            nil,
            original
                .Assemblies
                .Select(
                    (candidate Assembly) -> if object.ReferenceEquals(candidate, assembly) {
                        cast[Assembly](fault)
                    } else {
                        candidate
                    }
                )
                .ToImmutableArray()
        )
        if !marked {
            let declaration = Assert.Single(fault.GetExportedTypes())
            MemberLookup.GetClrFieldTypeSymbol(
                TypeSymbol.FromClrTypeWithoutNullability(declaration, NullabilityFreeReason.ResolvedTypeName),
                Assert.Single(declaration.GetFields(BindingFlags.Public | BindingFlags.Static))
            )
        }
        let compilation = GSharp
            .Core
            .CodeAnalysis
            .Compilation
            .Compilation(
                resolver,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(SourceText.From("package UnreadableConsumer\nfunc Main() { }\n"))
            )
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        Assert.True(fault.ReadFailures > 0, "the canonical annotation reader must encounter the injected failure")
        if marked {
            Assert.False(result.Success)
            let diagnostic = Assert.Single(
                result.Diagnostics,
                (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630"
            )
            Assert.Equal(0, diagnostic.Location.Span.Start)
            Assert.Contains("annotations could not be read", diagnostic.Message, StringComparison.Ordinal)
        } else {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ConsistentFixedMemberDiamondRetainsNullableElements(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "member-diamond.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace MemberDiamond {
    public interface Parent<T> { Leaf<T> Item { get; } }
    public interface Left: Parent<string?> { }
    public interface Right: Parent<string?> { }
    public interface Child: Left,Right { }
    public static class Api { public static Child Make() => null!; }
}`, "MemberDiamond", reference)
        let (code, diagnostics) = fixture.TryCompile(`package MemberDiamondRejected
import MemberDiamond
func Needs(value string) { }
func Main() { Needs(Api.Make().Item.Item) }
`, "member-diamond-rejected", true, "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ))
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0154:", diagnostics, StringComparison.Ordinal)
        Assert.DoesNotContain("error GS0630:", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func SharedInterfaceDiamondsHaveBoundedProjectionWork(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = StringBuilder("namespace SharedDiamonds {\npublic interface L0 { }\npublic interface R0 { }\n")
        for var depth = 1; depth <= 8; depth++ {
            for name in[]string{"L", "R"} {
                source
                    .Append("public interface ")
                    .Append(name)
                    .Append(depth)
                    .Append(": L")
                    .Append(depth - 1)
                    .Append(",R")
                    .Append(depth - 1)
                    .Append(" { }\n")
            }
        }
        source.Append(`
public interface Target<T> { T Echo(T value); }
public interface Child: L8,R8,Target<string> { }
public sealed class Implementation: Child { public string Echo(string value) => value; }
public static class Api { public static Child Make() => new Implementation(); }
}`)
        let reference = Path.Combine(fixture.Directory, "shared-diamonds.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(source.ToString(), "SharedDiamonds", reference)
        let consumer = fixture.Compile(`package BoundedDiamond
import System
import SharedDiamonds
func Main() { Console.WriteLine(Api.Make().Echo("bounded")) }
`, "shared-diamonds", true, "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ))
        IlVerifier.Verify(consumer, []string{foreign})
        Assert.Equal("bounded\n", fixture.Run(consumer))
        using let resolver = ReferenceResolver.WithReferences(
            []string{
                if referenceAssembly {
                    reference
                } else {
                    foreign
                }
            }
        )
        Assert.True(resolver.TryResolveType("SharedDiamonds.Child", out var child))
        let receiver = TypeSymbol.FromClrTypeWithoutNullability(child, NullabilityFreeReason.ResolvedTypeName)
        let method = child.GetInterfaces().Single((type Type) -> type.Name == "Target`1").GetMethod("Echo")!!
        using let measurements = CompilationMeasurements.Start("fixed-interface-diamond")
        Assert.Equal("System.String", MemberLookup.GetClrMethodReturnTypeSymbol(receiver, method).ClrType?.FullName)
        let visits = measurements.GetCounter("metadata.receiver-context-visits")
        this.output.WriteLine("diamond receiver visits: " + visits.ToString())
        Assert.InRange(visits, 1L, 128L)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func FixedInterfaceRowsResolveNestedTypeForwarders(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let oldFacade = fixture.CompileCSharp(
            "public class Outer { public sealed class Element { } }",
            "ForwardedElements"
        )
        let reference = Path.Combine(fixture.Directory, "nested-forwarder.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public interface Box<T> { }
public interface Child: Box<Leaf<Outer.Element>> { }
`, "NestedForwarder", reference, oldFacade)
        let target = fixture.CompileCSharp(
            "public class Outer { public sealed class Element { } }",
            "ElementDefinitions"
        )
        let facade = fixture.CompileCSharp(
            "using System.Runtime.CompilerServices;\n[assembly: TypeForwardedTo(typeof(Outer))]",
            "ForwardedElements",
            target
        )
        let consumer = fixture.Compile(
            "package NestedForwarderConsumer\nfunc Main() { }\n",
            "nested-forwarder",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ),
            "/reference:" + facade,
            "/reference:" + target
        )
        IlVerifier.Verify(foreign, []string{facade, target})
        IlVerifier.Verify(reference, []string{facade, target})
        IlVerifier.Verify(facade, []string{target})
        IlVerifier.Verify(consumer, []string{foreign, facade, target})
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func FixedInterfaceRowsResolveFrameworkForwarders(valid bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "framework-interface.ref.dll")
        let shape = if valid {
            "Leaf<string?>"
        } else {
            "Branch<string,Leaf<string?>,Leaf<string?>>"
        }
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
public interface Child: System.Collections.Generic.IEnumerable<` + shape + `> { }
`, "FrameworkInterface", reference)
        let (code, diagnostics) = fixture.TryCompile(
            "package FrameworkConsumer\nfunc Main() { }\n",
            "framework-interface",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                )
        )
        if valid {
            Assert.True(code == 0, diagnostics)
        } else {
            Assert.NotEqual(0, code)
            Assert.Contains("framework-interface.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("contradictory element nullability", diagnostics, StringComparison.Ordinal)
        }
        IlVerifier.Verify(foreign)
        IlVerifier.Verify(reference)
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(false, false, true)
    @InlineData(false, true, false)
    @InlineData(false, true, true)
    @InlineData(true, false, false)
    @InlineData(true, false, true)
    @InlineData(true, true, false)
    @InlineData(true, true, true)
    func UnsafeFixedSignatureClaimsFailClosed(marked bool, functionPointer bool, referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let signature = if functionPointer {
            "delegate*<Branch<int,Leaf<int>,Empty<int>>,void>"
        } else {
            "Branch<int,Leaf<int>,Empty<int>>*"
        }
        let source = `
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
` + (
                if marked {
                    "[assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")]"
                } else {
                    ""
                }
            ) + `
public static unsafe class Api { public static ` + signature + ` Value; }
`
        let paths = ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Append(typeof(Slice[_]).Assembly.Location)
            .Distinct(StringComparer.Ordinal)
        let compilation = CSharpCompilation.Create(
            "UnsafeFixedContract",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source)},
            paths.Select((path string) -> MetadataReference.CreateFromFile(path)),
            CSharpCompilationOptions(
                OutputKind.DynamicallyLinkedLibrary,
                allowUnsafe: true,
                nullableContextOptions: NullableContextOptions.Enable
            )
        )
        let foreign = Path.Combine(fixture.Directory, "UnsafeFixedContract.dll")
        let reference = Path.Combine(fixture.Directory, "unsafe-fixed.ref.dll")
        {
            using let implementation = File.Create(foreign)
            using let refStream = File.Create(reference)
            let emitted = compilation.Emit(
                implementation,
                metadataPEStream: refStream,
                options: Microsoft.CodeAnalysis.Emit.EmitOptions(includePrivateMembers: false)
            )
            Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        }
        let (code, diagnostics) = fixture.TryCompile(
            "package UnsafeConsumer\nfunc Main() { }\n",
            "unsafe-fixed",
            true,
            "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                )
        )
        if marked {
            Assert.NotEqual(0, code)
            Assert.Contains("unsafe-fixed.gs(1,1,3,1): error GS0630:", diagnostics, StringComparison.Ordinal)
            Assert.Contains("behind unmanaged pointers are unsupported", diagnostics, StringComparison.Ordinal)
        } else {
            Assert.True(code == 0, diagnostics)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func InheritedFixedElementNullabilitySurvivesImport(referenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "inherited-nullable.ref.dll")
        let foreign = fixture.CompileCSharpWithReference(`
using System.Reflection;
using Gsharp.Values.FixedArrays.V1;
[assembly: AssemblyMetadata("GSharp.FixedArrays", "1")]
namespace InheritedNullable {
    public class Holder<T> { public T Item = default!; }
    public class Derived: Holder<Branch<string?,Leaf<string?>,Leaf<string?>>> { }
    public static class Api { public static Derived Make() => new(); }
}`, "InheritedNullable", reference)
        let (code, diagnostics) = fixture.TryCompile(`
package InheritedNullRejected
import InheritedNullable
func Needs(value string) { }
func Main() { Needs(Api.Make().Item.Left.Item) }
`, "inherited-null-rejected", true, "/reference:" +
                (
                    if referenceAssembly {
                        reference
                    } else {
                        foreign
                    }
                ))
        Assert.NotEqual(0, code)
        Assert.Contains("GS0154", diagnostics, StringComparison.Ordinal)
        Assert.Contains("inherited-null-rejected.gs(5,21,5,46)", diagnostics, StringComparison.Ordinal)
    }

    private class CustomOnDemandTargetLoadContext : AssemblyLoadContext {
        private let targetName string
        private let targetBytes []uint8
        internal var LoadCalls int32 = 0

        internal init(targetName string, targetBytes []uint8) : base(true) {
            this.targetName = targetName
            this.targetBytes = targetBytes
        }

        protected override func Load(assemblyName AssemblyName) Assembly? {
            if string.Equals(assemblyName.Name, targetName, StringComparison.OrdinalIgnoreCase) {
                LoadCalls++
                return LoadFromStream(MemoryStream(targetBytes, writable: false))
            }
            return nil
        }
    }

    private class NoRawMetadataFacadeAssembly : Assembly {
        private let assembly Assembly

        internal init(assembly Assembly) {
            this.assembly = assembly
        }

        override prop FullName string? -> assembly.FullName
        override prop Location string -> string.Empty

        override func GetName() AssemblyName -> assembly.GetName()

        override func GetName(copiedName bool) AssemblyName -> assembly.GetName(copiedName)

        override func GetReferencedAssemblies() []AssemblyName -> assembly.GetReferencedAssemblies()

        override func GetCustomAttributesData() IList[CustomAttributeData] -> assembly.GetCustomAttributesData()

        override func GetTypes() []Type -> Array.Empty[Type]()

        override func GetExportedTypes() []Type -> Array.Empty[Type]()
    }

    private class UnreadableAnnotationAssembly : Assembly {
        private let assembly Assembly
        internal var ReadFailures int32

        internal init(assembly Assembly) {
            this.assembly = assembly
        }

        override prop FullName string? -> assembly.FullName
        override prop Location string -> assembly.Location

        override func GetName() AssemblyName -> assembly.GetName()

        override func GetName(copiedName bool) AssemblyName -> assembly.GetName(copiedName)

        override func GetReferencedAssemblies() []AssemblyName -> assembly.GetReferencedAssemblies()

        override func GetCustomAttributesData() IList[CustomAttributeData] -> assembly.GetCustomAttributesData()

        override func GetTypes() []Type -> GetExportedTypes()

        override func GetExportedTypes() []Type -> []Type{UnreadableAnnotationType(assembly.GetType("Api")!!, this)}

        override func GetForwardedTypes() []Type -> assembly.GetForwardedTypes()

        override func GetType(name string, throwOnError bool, ignoreCase bool) Type? -> assembly.GetType(
            name,
            throwOnError,
            ignoreCase
        )
    }

    private class UnreadableAnnotationType : TypeDelegator {
        private let source Type
        private let owner UnreadableAnnotationAssembly

        internal init(source Type, owner UnreadableAnnotationAssembly) : base(source) {
            this.source = source
            this.owner = owner
        }

        override func GetGenericArguments() []Type -> source.GetGenericArguments()

        override func GetCustomAttributesData() IList[CustomAttributeData] -> source.GetCustomAttributesData()

        override func GetFields(flags BindingFlags) []FieldInfo -> source
            .GetFields(flags)
            .Select((field FieldInfo) -> cast[FieldInfo](UnreadableAnnotationField(field, owner, this)))
            .ToArray()

        override func GetField(name string, flags BindingFlags) FieldInfo? -> if source.GetField(
            name,
            flags
        ) is {} field {
            UnreadableAnnotationField(field, owner, this)
        } else {
            nil
        }
    }

    private class UnreadableAnnotationField : FieldInfo {
        private let field FieldInfo
        private let owner UnreadableAnnotationAssembly
        private let declaration Type

        internal init(field FieldInfo, owner UnreadableAnnotationAssembly, declaration Type) {
            this.field = field
            this.owner = owner
            this.declaration = declaration
        }

        override func GetCustomAttributesData() IList[CustomAttributeData] {
            owner.ReadFailures++
            throw FileNotFoundException("injected retryable annotation read failure")
        }

        override prop Name string -> field.Name
        override prop DeclaringType Type? -> declaration
        override prop ReflectedType Type? -> declaration
        override prop FieldType Type -> field.FieldType
        override prop Attributes FieldAttributes -> field.Attributes
        override prop FieldHandle RuntimeFieldHandle -> field.FieldHandle
        override prop MetadataToken int32 -> field.MetadataToken
        override prop Module Module -> field.Module

        override func GetValue(obj object?) object? -> field.GetValue(obj)

        override func GetCustomAttributes(inherit bool) []object -> field.GetCustomAttributes(inherit)

        override func GetCustomAttributes(attributeType Type, inherit bool) []object -> field.GetCustomAttributes(
            attributeType,
            inherit
        )

        override func IsDefined(attributeType Type, inherit bool) bool -> field.IsDefined(attributeType, inherit)

        override func SetValue(
            obj object?,
            value object?,
            invokeAttr BindingFlags,
            binder System.Reflection.Binder?,
            culture System.Globalization.CultureInfo?
        ) -> field.SetValue(obj, value, invokeAttr, binder, culture)
    }

    shared {
        private func TypeName(length int32, element string, csharp bool) string {
            let begin = if csharp {
                "<"
            } else {
                "["
            }
            let close = if csharp {
                ">"
            } else {
                "]"
            }
            return if length == 0 {
                "Empty" + begin + element + close
            } else {
                if length == 1 {
                    "Leaf" + begin + element + close
                } else {
                    "Branch" +
                        begin +
                        element +
                        "," +
                        TypeName(length / 2, element, csharp) +
                        "," +
                        TypeName(length - length / 2, element, csharp) +
                        close
                }
            }
        }

        private func ElementPath(length int32, index int32) string -> if length == 1 {
            ".Item"
        } else {
            if index < length / 2 {
                ".Left" + ElementPath(length / 2, index)
            } else {
                ".Right" + ElementPath(length - length / 2, index - length / 2)
            }
        }

        private func Library(kind string) string {
            let text = StringBuilder(
                "package Fixed" +
                    kind +
                    "\nimport System.Reflection\nimport System.Collections.Generic\nimport Gsharp.Values.FixedArrays.V1\n@assembly: AssemblyMetadata(\"GSharp.FixedArrays\", \"1\")\nshared class " +
                    kind +
                    " {\n"
            )
            for var length = 0; length <= 32; length++ {
                let type = TypeName(length, "int32", false)
                if kind == "Producer" {
                    text.AppendLine("func Make" + length.ToString() + "() List[" + type + "] {")
                    text.AppendLine("var value " + type + " = default")
                    for var index = 0; index < length; index++ {
                        text.AppendLine(
                            "value" + ElementPath(length, index) + " = " + (length * 100 + index).ToString()
                        )
                    }
                    text.AppendLine("return List[" + type + "]{value}\n}")
                } else {
                    text.AppendLine("func Take" + length.ToString() + "(values List[" + type + "]) int32 {")
                    text.AppendLine("if values.Count != 1 { return -1 }\nvar value = values[0]")
                    for var index = 0; index < length; index++ {
                        text.AppendLine(
                            "if value" +
                                ElementPath(length, index) +
                                " != " +
                                (length * 100 + index).ToString() +
                                " { return -2 }"
                        )
                    }
                    if length > 0 {
                        text.AppendLine(
                            "value" +
                                ElementPath(length, 0) +
                                " = -1\nif values[0]" +
                                ElementPath(length, 0) +
                                " != " +
                                (length * 100).ToString() +
                                " { return -3 }"
                        )
                    }
                    text.AppendLine("return 1\n}")
                }
            }
            text.AppendLine("func Open[T](value Branch[T,Leaf[T],Leaf[T]]) Branch[T,Leaf[T],Leaf[T]] -> value")
            return text.AppendLine("}").ToString()
        }

        private func Client() string {
            let text = StringBuilder(`
using System;
using System.Collections.Generic;
using Gsharp.Values.FixedArrays.V1;
using Pair = Gsharp.Values.FixedArrays.V1.Branch<int,Gsharp.Values.FixedArrays.V1.Leaf<int>,Gsharp.Values.FixedArrays.V1.Leaf<int>>;
using Five = Gsharp.Values.FixedArrays.V1.Branch<int,Gsharp.Values.FixedArrays.V1.Branch<int,Gsharp.Values.FixedArrays.V1.Leaf<int>,Gsharp.Values.FixedArrays.V1.Leaf<int>>,Gsharp.Values.FixedArrays.V1.Branch<int,Gsharp.Values.FixedArrays.V1.Leaf<int>,Gsharp.Values.FixedArrays.V1.Branch<int,Gsharp.Values.FixedArrays.V1.Leaf<int>,Gsharp.Values.FixedArrays.V1.Leaf<int>>>>;
public static class FixedClient {
    private enum Shade:byte { Blue=3 }
    private struct Token { public int Value; }
    public static Type ExpectedTenType() => typeof(Branch<int,Five,Five>);
    private static (T,T) Duplicate<T>(T value) => (value,value);
    private static void Check(bool ok) { if (!ok) throw new Exception("fixed-array exchange"); }
    public static string Run() {
        int count = 0;
`)
            for var length = 0; length <= 32; length++ {
                text.AppendLine(
                    "count += FixedConsumer.Consumer.Take" +
                        length.ToString() +
                        "(FixedProducer.Producer.Make" +
                        length.ToString() +
                        "());"
                )
            }
            return text.AppendLine(`
        Check(count == 33);
        var foreign = new List<Pair> { new Pair { Left = new Leaf<int> { Item = 200 }, Right = new Leaf<int> { Item = 201 } } };
        Check(FixedConsumer.Consumer.Take2(foreign) == 1);
        var values = FixedProducer.Producer.Make2();
        var copies = Duplicate(values[0]);
        copies.Item1.Left.Item = 999;
        Check(copies.Item2.Left.Item == 200 && values[0].Left.Item == 200);
        var nested = new Branch<Pair,Leaf<Pair>,Leaf<Pair>> { Left = new Leaf<Pair> { Item = values[0] } };
        var nestedCopy = FixedConsumer.Consumer.Open(FixedProducer.Producer.Open(nested));
        nestedCopy.Left.Item.Left.Item = 7;
        Check(nested.Left.Item.Left.Item == 200);
        var item = new object();
        var references = new Branch<object,Leaf<object>,Leaf<object>> { Left = new Leaf<object> { Item = item } };
        var refs = FixedConsumer.Consumer.Open(FixedProducer.Producer.Open(references));
        refs.Right.Item = new object();
        Check(ReferenceEquals(refs.Left.Item,item) && references.Right.Item == null);
        var nullable = new Branch<int?,Leaf<int?>,Leaf<int?>> { Right = new Leaf<int?> { Item = 42 } };
        var optional = FixedConsumer.Consumer.Open(FixedProducer.Producer.Open(nullable));
        Check(optional.Left.Item == null && optional.Right.Item == 42);
        var enums = new Branch<Shade,Leaf<Shade>,Leaf<Shade>> { Left = new() { Item = Shade.Blue } };
        Check(FixedConsumer.Consumer.Open(FixedProducer.Producer.Open(enums)).Left.Item == Shade.Blue);
        var structs = new Branch<Token,Leaf<Token>,Leaf<Token>> { Left = new() { Item = new Token { Value = 7 } } };
        var structCopy = FixedConsumer.Consumer.Open(FixedProducer.Producer.Open(structs));
        structCopy.Left.Item.Value = 9;
        Check(structs.Left.Item.Value == 7);
        var array = new[] { 4 };
        var arrays = new Branch<int[],Leaf<int[]>,Leaf<int[]>> { Left = new() { Item = array } };
        var arrayCopy = FixedConsumer.Consumer.Open(FixedProducer.Producer.Open(arrays));
        arrayCopy.Left.Item[0] = 8;
        Check(arrays.Left.Item[0] == 8 && ReferenceEquals(array,arrayCopy.Left.Item));
        return "33 lengths; independent invariant exchange; generic copies; nested/reference/nullable";
    }
}`).ToString()
        }

        private func CompileClient(
            fixture NativeSliceLanguageTests.Fixture,
            source string,
            name string,
            references ...string
        ) string -> CompileClientWithReference(fixture, source, name, nil, references)

        @MethodImpl(MethodImplOptions.NoInlining)
        private func RunWithCollectibleHostPathAssembly(
            alcName string,
            hostAssemblyPath string,
            explicitReferences []string,
            packageName string
        )(
            Success bool,
            FixedArrayDiagnostics[](SpanStart int32, Message string),
            AllDiagnostics string,
            ContextRef WeakReference
        ) {
            let hostAlc = AssemblyLoadContext(alcName, isCollectible: true)
            let contextRef = WeakReference(hostAlc)
            try {
                let loadedHost = hostAlc.LoadFromAssemblyPath(hostAssemblyPath)
                let snapshot = ReferenceResolver.CaptureHostAssemblies().Append(loadedHost).ToImmutableArray()
                using let resolver = ReferenceResolver.WithRuntimeReferences(explicitReferences, snapshot)
                let compilation = GSharp
                    .Core
                    .CodeAnalysis
                    .Compilation
                    .Compilation(
                        resolver,
                        GSharp
                            .Core
                            .CodeAnalysis
                            .Syntax
                            .SyntaxTree
                            .Parse(SourceText.From("package " + packageName + "\nfunc Main() { }\n"))
                    )
                using let image = MemoryStream()
                let result = compilation.Emit(image)
                let fixedDiagnostics = result
                    .Diagnostics
                    .Where((item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0630")
                    .Select((item GSharp.Core.CodeAnalysis.Diagnostic) -> (item.Location.Span.Start, item.Message))
                    .ToArray()
                return (result.Success, fixedDiagnostics, string.Join("\n", result.Diagnostics), contextRef)
            } finally {
                hostAlc.Unload()
            }
        }

        private func AssertCollectibleContextUnloaded(contextRef WeakReference) {
            for var attempt = 0; attempt < 20 && contextRef.IsAlive; attempt++ {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
            }
            Assert.False(
                contextRef.IsAlive,
                "collectible host AssemblyLoadContext did not finish unloading before fixture cleanup"
            )
        }

        private func RunIsolatedDotnetExecChild(workingDirectory string, runnerDll string, childArgs []string)(
            Code int32,
            Output string
        ) {
            let testAssembly = typeof(FixedArrayAbiTests).Assembly.Location
            let depsFile = Path.ChangeExtension(testAssembly, ".deps.json")
            let runtimeConfig = Path.ChangeExtension(testAssembly, ".runtimeconfig.json")
            let dotnet = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"
            let psi = ProcessStartInfo(dotnet){
                WorkingDirectory = workingDirectory,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            }
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add("--depsfile")
            psi.ArgumentList.Add(depsFile)
            psi.ArgumentList.Add("--runtimeconfig")
            psi.ArgumentList.Add(runtimeConfig)
            psi.ArgumentList.Add(runnerDll)
            for arg in childArgs {
                psi.ArgumentList.Add(arg)
            }
            using let process = Process.Start(psi)!!
            let stdoutTask = process.StandardOutput.ReadToEndAsync()
            let stderrTask = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(30_000) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch { }
                return (-1, "isolated child timed out")
            }
            return (process.ExitCode, stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult())
        }

        private func RunIsolatedCompilerChild(workingDirectory string, gscArgs []string)(Code int32, Output string) {
            let gscDll = typeof(GSharp.Compiler.Program).Assembly.Location
            let dotnet = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"
            let psi = ProcessStartInfo(dotnet){
                WorkingDirectory = workingDirectory,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            }
            psi.ArgumentList.Add(gscDll)
            for arg in gscArgs {
                psi.ArgumentList.Add(arg)
            }
            using let process = Process.Start(psi)!!
            let stdoutTask = process.StandardOutput.ReadToEndAsync()
            let stderrTask = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(30_000) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch { }
                return (-1, "isolated gsc child timed out")
            }
            return (process.ExitCode, stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult())
        }

        private func EmitSyntheticFieldTypeRefAssembly(
            outputPath string,
            assemblyName string,
            typeName string,
            fieldTargetAssembly string,
            fieldTargetTypeName string
        ) string {
            let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString(assemblyName + ".dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let runtimeRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let targetRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(fieldTargetAssembly),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objectRef = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let fieldTypeRef = metadata.AddTypeReference(
                targetRef,
                default(StringHandle),
                metadata.GetOrAddString(fieldTargetTypeName)
            )
            metadata.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let fieldSig = BlobBuilder()
            BlobEncoder(fieldSig).FieldSignature().Type(fieldTypeRef, isValueType: false)
            let fieldHandle = metadata.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static,
                metadata.GetOrAddString("Bad"),
                metadata.GetOrAddBlob(fieldSig)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                default(StringHandle),
                metadata.GetOrAddString(typeName),
                objectRef,
                fieldHandle,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            File.WriteAllBytes(outputPath, peBlob.ToArray())
            return outputPath
        }

        private func EmitSyntheticOwnerWithCyclicCarrierFieldAssembly(
            outputPath string,
            ownerVersion Version,
            fieldTargetAssembly string,
            fieldTargetTypeName string
        ) string {
            let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("Gsharp.Runtime.Values.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let asmHandle = metadata.AddAssembly(
                metadata.GetOrAddString("Gsharp.Runtime.Values"),
                ownerVersion,
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let runtimeRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let targetRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(fieldTargetAssembly),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let valueTypeRef = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("ValueType")
            )
            let attrType = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System.Reflection"),
                metadata.GetOrAddString("AssemblyMetadataAttribute")
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type().String()
                    p.AddParameter().Type().String()
                }
            )
            let ctorRef = metadata.AddMemberReference(
                attrType,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob(ctorSig)
            )
            let capBlob = BlobBuilder()
            capBlob.WriteUInt16(1)
            capBlob.WriteSerializedString("GSharp.FixedArrays")
            capBlob.WriteSerializedString("1")
            capBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(capBlob))
            let ownerBlob = BlobBuilder()
            ownerBlob.WriteUInt16(1)
            ownerBlob.WriteSerializedString("GSharp.FixedArrayAbi")
            ownerBlob.WriteSerializedString("1")
            ownerBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(ownerBlob))
            let fieldTypeRef = metadata.AddTypeReference(
                targetRef,
                default(StringHandle),
                metadata.GetOrAddString(fieldTargetTypeName)
            )
            metadata.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let ns = metadata.GetOrAddString("Gsharp.Values.FixedArrays.V1")
            let emptyType = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                ns,
                metadata.GetOrAddString("Empty`1"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(emptyType, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            let itemSig = BlobBuilder()
            BlobEncoder(itemSig).FieldSignature().Type(fieldTypeRef, isValueType: false)
            let itemField = metadata.AddFieldDefinition(
                FieldAttributes.Public,
                metadata.GetOrAddString("Item"),
                metadata.GetOrAddBlob(itemSig)
            )
            let leafType = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                ns,
                metadata.GetOrAddString("Leaf`1"),
                valueTypeRef,
                itemField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(leafType, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            let leftSig = BlobBuilder()
            BlobEncoder(leftSig).FieldSignature().GenericTypeParameter(1)
            let leftField = metadata.AddFieldDefinition(
                FieldAttributes.Public,
                metadata.GetOrAddString("Left"),
                metadata.GetOrAddBlob(leftSig)
            )
            let rightSig = BlobBuilder()
            BlobEncoder(rightSig).FieldSignature().GenericTypeParameter(2)
            metadata.AddFieldDefinition(
                FieldAttributes.Public,
                metadata.GetOrAddString("Right"),
                metadata.GetOrAddBlob(rightSig)
            )
            let branchType = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                ns,
                metadata.GetOrAddString("Branch`3"),
                valueTypeRef,
                leftField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(branchType, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            let gpL = metadata.AddGenericParameter(
                branchType,
                GenericParameterAttributes.NotNullableValueTypeConstraint |
                GenericParameterAttributes.DefaultConstructorConstraint,
                metadata.GetOrAddString("L"),
                1
            )
            let gpR = metadata.AddGenericParameter(
                branchType,
                GenericParameterAttributes.NotNullableValueTypeConstraint |
                GenericParameterAttributes.DefaultConstructorConstraint,
                metadata.GetOrAddString("R"),
                2
            )
            metadata.AddGenericParameterConstraint(gpL, valueTypeRef)
            metadata.AddGenericParameterConstraint(gpR, valueTypeRef)
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            File.WriteAllBytes(outputPath, peBlob.ToArray())
            return outputPath
        }

        private func EmitSyntheticForwarderAssembly(
            outputPath string,
            assemblyName string,
            targetAssemblyName string,
            typeNamespace string,
            typeName string,
            marked bool,
            extraDefinedTypeName string? = nil,
            assemblyVersion Version? = nil,
            targetVersion Version? = nil,
            ownerMarked bool = false
        ) string {
            let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString(assemblyName + ".dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let asmHandle = metadata.AddAssembly(
                metadata.GetOrAddString(assemblyName),
                assemblyVersion ?? Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let mscorlib = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let targetRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(targetAssemblyName),
                targetVersion ?? Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            metadata.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            if extraDefinedTypeName != nil {
                let objectRef = metadata.AddTypeReference(
                    mscorlib,
                    metadata.GetOrAddString("System"),
                    metadata.GetOrAddString("Object")
                )
                metadata.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    default(StringHandle),
                    metadata.GetOrAddString(extraDefinedTypeName),
                    objectRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
            }
            if marked || ownerMarked {
                let attrType = metadata.AddTypeReference(
                    mscorlib,
                    metadata.GetOrAddString("System.Reflection"),
                    metadata.GetOrAddString("AssemblyMetadataAttribute")
                )
                let ctorSig = BlobBuilder()
                let sigEncoder = BlobEncoder(ctorSig)
                sigEncoder.MethodSignature(isInstanceMethod: true).Parameters(
                    2,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> {
                        p.AddParameter().Type().String()
                        p.AddParameter().Type().String()
                    }
                )
                let ctorRef = metadata.AddMemberReference(
                    attrType,
                    metadata.GetOrAddString(".ctor"),
                    metadata.GetOrAddBlob(ctorSig)
                )
                if marked {
                    let valueBlob = BlobBuilder()
                    valueBlob.WriteUInt16(1)
                    valueBlob.WriteSerializedString("GSharp.FixedArrays")
                    valueBlob.WriteSerializedString("1")
                    valueBlob.WriteUInt16(0)
                    metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(valueBlob))
                }
                if ownerMarked {
                    let ownerBlob = BlobBuilder()
                    ownerBlob.WriteUInt16(1)
                    ownerBlob.WriteSerializedString("GSharp.FixedArrayAbi")
                    ownerBlob.WriteSerializedString("1")
                    ownerBlob.WriteUInt16(0)
                    metadata.AddCustomAttribute(asmHandle, ctorRef, metadata.GetOrAddBlob(ownerBlob))
                }
            }
            metadata.AddExportedType(
                TypeAttributes.Public | cast[TypeAttributes](0x00200000),
                metadata.GetOrAddString(typeNamespace),
                metadata.GetOrAddString(typeName),
                targetRef,
                0
            )
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            File.WriteAllBytes(outputPath, peBlob.ToArray())
            return outputPath
        }

        private func EmitSyntheticDeepNestedAssembly(
            outputPath string,
            assemblyName string,
            typeNamespace string,
            nestingDepth int32
        ) string {
            let metadata = System.Reflection.Metadata.Ecma335.MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString(assemblyName + ".dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let runtimeRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objectRef = metadata.AddTypeReference(
                runtimeRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            metadata.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            var previous = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                metadata.GetOrAddString(typeNamespace),
                metadata.GetOrAddString("N0"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            for var i = 1; i <= nestingDepth; i++ {
                let current = metadata.AddTypeDefinition(
                    TypeAttributes.NestedPublic | TypeAttributes.Class,
                    default(StringHandle),
                    metadata.GetOrAddString("N" + i.ToString()),
                    objectRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                metadata.AddNestedType(current, previous)
                previous = current
            }
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            File.WriteAllBytes(outputPath, peBlob.ToArray())
            return outputPath
        }

        private func CompileClientWithReference(
            fixture NativeSliceLanguageTests.Fixture,
            source string,
            name string,
            reference string?,
            references ...string
        ) string {
            let paths = ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Where((path string) -> Path.GetFileNameWithoutExtension(path) != "Gsharp.Runtime.Values")
                .Concat(references)
                .Distinct(StringComparer.Ordinal)
            let compilation = CSharpCompilation.Create(
                name,
                []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                paths.Select((path string) -> MetadataReference.CreateFromFile(path)),
                CSharpCompilationOptions(
                    OutputKind.DynamicallyLinkedLibrary,
                    nullableContextOptions: NullableContextOptions.Enable,
                    deterministic: true
                )
            )
            let path = Path.Combine(fixture.Directory, name + ".dll")
            if reference != nil {
                using let implementation = File.Create(path)
                using let refStream = File.Create(reference)
                let result = compilation.Emit(
                    implementation,
                    metadataPEStream: refStream,
                    options: Microsoft.CodeAnalysis.Emit.EmitOptions(includePrivateMembers: false)
                )
                Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            } else {
                let result = compilation.Emit(path)
                Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            }
            return path
        }
    }
}
