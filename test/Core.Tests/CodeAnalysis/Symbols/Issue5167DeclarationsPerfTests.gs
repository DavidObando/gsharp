// <copyright file="Issue5167DeclarationsPerfTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GsCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Threading.Tasks
import Xunit

/// Issue #5167: verifies parity, determinism, and lazy index behavior for the
/// namespace-index, canonical/emitted type-name index, parallel metadata name
/// reading, and assembly-metadata scanning optimizations.
open class Issue5167DeclarationsPerfTests {
    @Fact
    func NamespaceAndCanonicalTypeIndexes_PreserveNestedReservedAndMissingCases() {
        let source = `
namespace Alpha5167.Beta5167.Gamma5167 {
    public class Widget { }
}
namespace Alpha5167.Beta5167 {
    public class Outer {
        public class Inner {
            public class Deep { }
        }
    }
    public class @event { }
    public class event_ { }
    public class @delegate<T> { }
    public class delegate_<T> { }
}
namespace @internal.Sub {
    public class Item { }
}
namespace internal_.Sub {
    public class Other { }
}
namespace Outer5167.@class {
    public class Leaf { }
}
namespace Outer5167.class_ {
    public class Sibling { }
}
public class GlobalOnly5167 { }
`
        using let fixture = CSharpFixture(source, assemblyName: "NsCanonical5167")
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})

        // Standard and BCL nested namespace prefixes.
        Assert.True(resolver.ContainsNamespace("System"))
        Assert.True(resolver.ContainsNamespace("System.Collections"))
        Assert.True(resolver.ContainsNamespace("System.Collections.Generic"))
        Assert.True(resolver.ContainsNamespace("Alpha5167"))
        Assert.True(resolver.ContainsNamespace("Alpha5167.Beta5167"))
        Assert.True(resolver.ContainsNamespace("Alpha5167.Beta5167.Gamma5167"))

        // Raw and collision-free canonical keyword namespaces.
        Assert.True(resolver.ContainsNamespace("internal"))
        Assert.True(resolver.ContainsNamespace("internal.Sub"))
        Assert.True(resolver.ContainsNamespace("internal_"))
        Assert.True(resolver.ContainsNamespace("internal_.Sub"))
        Assert.True(resolver.ContainsNamespace("internal__"))
        Assert.True(resolver.ContainsNamespace("internal__.Sub"))
        Assert.True(resolver.ContainsNamespace("Outer5167"))
        Assert.True(resolver.ContainsNamespace("Outer5167.class"))
        Assert.True(resolver.ContainsNamespace("Outer5167.class_"))
        Assert.True(resolver.ContainsNamespace("Outer5167.class__"))

        // Missing, empty, global, and type-name-only probes must return false.
        Assert.False(resolver.ContainsNamespace(string.Empty))
        Assert.False(resolver.ContainsNamespace("Missing5167"))
        Assert.False(resolver.ContainsNamespace("System.NonExistent5167"))
        Assert.False(resolver.ContainsNamespace("GlobalOnly5167"))
        Assert.False(resolver.ContainsNamespace("Alpha5167.Beta5167.Outer"))
        Assert.False(resolver.ContainsNamespace("Alpha5167.Beta5167.Outer.Inner"))

        // Dotted nested type and reserved-keyword canonical type lookups.
        Assert.True(resolver.TryResolveType("Alpha5167.Beta5167.Outer.Inner.Deep", out var deep))
        Assert.Equal("Alpha5167.Beta5167.Outer+Inner+Deep", deep.FullName)
        Assert.True(resolver.TryResolveType("Outer5167.class__.Leaf", out var leaf))
        Assert.Equal("Outer5167.class.Leaf", leaf.FullName)
        Assert.True(resolver.TryResolveType("Alpha5167.Beta5167.event__", out var ev))
        Assert.Equal("Alpha5167.Beta5167.event", ev.FullName)

        // Arity-insensitive and generic-arity lookup for reserved keyword generics.
        Assert.True(resolver.HasTypeNameAtAnyArity("Alpha5167.Beta5167.delegate__"))
        Assert.Equal([]int32{1}, resolver.GetGenericArities("Alpha5167.Beta5167.delegate__").ToArray())
        Assert.Equal([]int32{1}, resolver.GetGenericArities("Alpha5167.Beta5167.delegate_").ToArray())
    }

    @Fact
    func ParallelTypeNameIndex_IsDeterministicUnderConcurrentMultiThreadedQueries() {
        using let target = CSharpFixture(
            "namespace Fwd5167 { public class Host { public class PublicChild { } } }",
            assemblyName: "Target5167"
        )
        using let facade = CSharpFixture(
            "[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(Fwd5167.Host))]",
            []MetadataReference{MetadataReference.CreateFromFile(target.AssemblyPath)},
            assemblyName: "Facade5167"
        )
        using let first = CSharpFixture(
            "namespace Dup5167 { public class Winner { public int FromFirst; } }",
            assemblyName: "OrderA5167"
        )
        using let second = CSharpFixture(
            "namespace Dup5167 { public class Winner { public int FromSecond; } }",
            assemblyName: "OrderB5167"
        )
        let paths = []string{first.AssemblyPath, second.AssemblyPath, facade.AssemblyPath, target.AssemblyPath}

        using let firstResolver = ReferenceResolver.WithReferences(paths)
        using let secondResolver = ReferenceResolver.WithReferences(paths)
        Assert.True(firstResolver.Assemblies.Length >= 8, "expected parallel read threshold (>= 8 assemblies)")

        let baselineExport = firstResolver.ExportMetadataIndex()
        let secondExport = secondResolver.ExportMetadataIndex()
        Assert.Equal(baselineExport.AssemblyIdentities.Length, secondExport.AssemblyIdentities.Length)
        Assert.StartsWith("OrderA5167,", baselineExport.AssemblyIdentities[0], StringComparison.Ordinal)
        Assert.Contains("Dup5167.Winner", baselineExport.TypeNames[0])
        Assert.StartsWith("OrderB5167,", baselineExport.AssemblyIdentities[1], StringComparison.Ordinal)
        Assert.Contains("Dup5167.Winner", baselineExport.TypeNames[1])
        Assert.StartsWith("Facade5167,", baselineExport.AssemblyIdentities[2], StringComparison.Ordinal)
        Assert.Contains("Fwd5167.Host+PublicChild", baselineExport.TypeNames[2])
        for var i = 0; i < baselineExport.AssemblyIdentities.Length; i++ {
            Assert.Equal(baselineExport.AssemblyIdentities[i], secondExport.AssemblyIdentities[i])
            Assert.True(
                baselineExport.TypeNames[i].SequenceEqual(secondExport.TypeNames[i]),
                "assembly ${i} (${baselineExport.AssemblyIdentities[i]}) order differed"
            )
        }

        // Concurrent queries against a fresh resolver must all see identical first-writer and forwarded results.
        using let concurrentResolver = ReferenceResolver.WithReferences(paths)
        let tasks = [8]Task
        for var t = 0; t < tasks.Length; t++ {
            tasks[t] = Task.Run(
                () -> {
                    Assert.True(concurrentResolver.ContainsNamespace("System"))
                    Assert.True(concurrentResolver.ContainsNamespace("Dup5167"))
                    Assert.True(concurrentResolver.ContainsNamespace("Fwd5167"))
                    Assert.False(concurrentResolver.ContainsNamespace("NoSuchNs5167"))
                    Assert.True(concurrentResolver.TryResolveType("Dup5167.Winner", out var winner))
                    Assert.Equal("OrderA5167", winner.Assembly.GetName().Name)
                    Assert.True(concurrentResolver.TryResolveType("Fwd5167.Host+PublicChild", out var child))
                    Assert.Equal("Target5167", child.Assembly.GetName().Name)
                    Assert.True(concurrentResolver.TryResolveType("Fwd5167.Host.PublicChild", out var dottedChild))
                    Assert.Equal("Target5167", dottedChild.Assembly.GetName().Name)
                    Assert.False(concurrentResolver.TryResolveType("MissingBareName5167", out _))
                }
            )
        }
        Task.WaitAll(tasks)
    }

    @Fact
    func BareIdentifierMiss_DoesNotEagerlyMaterializeEmittedOrNamespaceIndexes() {
        using let fixture = CSharpFixture("namespace Lazy5167 { public class Sample { } }", assemblyName: "Lazy5167")
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})

        // Trigger the primary type-name index and perform a bare-identifier miss (no '.' or '_').
        Assert.True(resolver.TryResolveType("Lazy5167.Sample", out _))
        Assert.False(resolver.TryResolveType("DefinitelyMissingBareType5167", out _))

        let typeNameIndexField = typeof(ReferenceResolver).GetField(
            "typeNameIndex",
            BindingFlags.Instance | BindingFlags.NonPublic
        )
        Assert.NotNull(typeNameIndexField)
        let indexLazy = typeNameIndexField!!.GetValue(resolver)
        let indexObj = cast[ReferenceTypeNameIndex](indexLazy!!.GetType().GetProperty("Value")!!.GetValue(indexLazy)!!)
        Assert.False(indexObj.EmittedNames.IsValueCreated)
        Assert.False(indexObj.Namespaces.IsValueCreated)

        // Compiling a minimal System-only Hello program still succeeds cleanly.
        let tree = GsSyntaxTree.Parse(
            SourceText.From("package Hello5167\nimport System\nfunc Main() {\n    Console.WriteLine(\"ok\")\n}\n")
        )
        let compilation = GsCompilation(resolver, tree)
        using let pe = MemoryStream()
        let emitResult = compilation.Emit(pe)
        Assert.True(emitResult.Success)
        Assert.Empty(emitResult.Diagnostics)
    }

    @Fact
    func NativeProtocolMetadata_SkipsUnrelatedAssemblyMetadataAttributesAndPreservesFramingValidation() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", "np5167-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        try {
            let cleanPath = Path.Combine(dir, "CleanManyMeta5167.dll")
            File.WriteAllBytes(cleanPath, EmitManyAssemblyMetadataImage("CleanManyMeta5167", trailingNamedArg: false))
            let malformedPath = Path.Combine(dir, "MalformedManyMeta5167.dll")
            File.WriteAllBytes(
                malformedPath,
                EmitManyAssemblyMetadataImage("MalformedManyMeta5167", trailingNamedArg: true)
            )
            using let resolver = ReferenceResolver.WithReferences([]string{cleanPath, malformedPath})
            let cleanAsm = resolver.Assemblies.Single((a Assembly) -> a.GetName().Name == "CleanManyMeta5167")
            let cleanContract = NativeProtocolMetadata.Read(cleanAsm)
            Assert.Null(cleanContract.Error)
            Assert.Empty(cleanContract.Protocols)

            let malformedAsm = resolver.Assemblies.Single((a Assembly) -> a.GetName().Name == "MalformedManyMeta5167")
            let malformedContract = NativeProtocolMetadata.Read(malformedAsm)
            Assert.NotNull(malformedContract.Error)
            Assert.Contains(
                "malformed native protocol attribute encoding",
                malformedContract.Error!!,
                StringComparison.Ordinal
            )
        } finally {
            try {
                Directory.Delete(dir, recursive: true)
            } catch (IOException) {
                /* The test caller can continue if the directory cannot be removed. */
            }
        }
    }

    private func EmitManyAssemblyMetadataImage(assemblyName string, trailingNamedArg bool) []uint8 {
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
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctor = metadata.AddMemberReference(
            asmMetadataAttrType,
            metadata.GetOrAddString(".ctor"),
            metadata.GetOrAddBlob(ctorSig)
        )
        for var i = 0; i < 64; i++ {
            let blob = BlobBuilder()
            blob.WriteUInt16(1)
            blob.WriteSerializedString("GSharp.TypeSemantics")
            blob.WriteSerializedString("${i}|class|0||closed")
            blob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, ctor, metadata.GetOrAddBlob(blob))
        }
        if trailingNamedArg {
            let featureBlob = BlobBuilder()
            featureBlob.WriteUInt16(1)
            featureBlob.WriteSerializedString(NativeProtocolMetadata.FeatureKey)
            featureBlob.WriteSerializedString(NativeProtocolMetadata.Schema)
            featureBlob.WriteUInt16(0)
            metadata.AddCustomAttribute(asmHandle, ctor, metadata.GetOrAddBlob(featureBlob))

            let badBlob = BlobBuilder()
            badBlob.WriteUInt16(1)
            badBlob.WriteSerializedString("GSharp.TypeSemantics")
            badBlob.WriteSerializedString("bad|trailing")
            badBlob.WriteUInt16(1)
            metadata.AddCustomAttribute(asmHandle, ctor, metadata.GetOrAddBlob(badBlob))
        }
        let peBuilder = ManagedPEBuilder(
            PEHeaderBuilder.CreateLibraryHeader(),
            MetadataRootBuilder(metadata),
            BlobBuilder()
        )
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }
}
