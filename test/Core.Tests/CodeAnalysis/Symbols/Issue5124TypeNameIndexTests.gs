// <copyright file="Issue5124TypeNameIndexTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #5124: the reference type-name index is read from the metadata tables
/// instead of materializing every type with `GetTypes()`. These tests pin that the
/// names, their order and the type each name resolves to are the ones reflection
/// reports.
open class Issue5124TypeNameIndexTests {
    @Fact
    func IndexedNames_Equal_ReflectionNames_InOrder_ForEveryReferenceAssembly() {
        using let resolver = ReferenceResolver.WithReferences([]string{typeof(ReferenceResolver).Assembly.Location})
        let index = resolver.ExportMetadataIndex()
        Assert.Equal(resolver.Assemblies.Length, index.TypeNames.Length)
        var checkedForwarders = 0
        for var i = 0; i < resolver.Assemblies.Length; i++ {
            // Exact order, no sorting: the first assembly to declare a name owns it.
            let expectedNames = ReflectionNames(resolver.Assemblies[i])
            let extra = string.Join(";", index.TypeNames[i].Except(expectedNames).Take(5))
            let missing = string.Join(";", expectedNames.Except(index.TypeNames[i]).Take(5))
            var firstDifference = 0
            while firstDifference < expectedNames.Count &&
                firstDifference < index.TypeNames[i].Length &&
                expectedNames[firstDifference] == index.TypeNames[i][firstDifference] {
                firstDifference++
            }
            let around = if firstDifference < expectedNames.Count && firstDifference < index.TypeNames[i].Length {
                "at ${firstDifference}: expected " + string.Join(
                    " | ",
                    expectedNames.Skip(firstDifference - 4).Take(14)
                ) +
                    " ACTUAL " +
                    string.Join(" | ", index.TypeNames[i].Skip(firstDifference - 4).Take(14))
            } else {
                "counts ${expectedNames.Count} ${index.TypeNames[i].Length}"
            }
            Assert.True(
                expectedNames.SequenceEqual(index.TypeNames[i]),
                "${resolver.Assemblies[i].GetName().Name}: extra=[${extra}] missing=[${missing}] ${around}"
            )
            checkedForwarders += ForwardedTypes(resolver.Assemblies[i]).Count((t Type?) -> t != nil)
        }
        Assert.True(resolver.Assemblies.Length > 50, "expected the BCL closure")
        Assert.True(checkedForwarders > 0, "the closure must include type forwarders")
    }

    @Fact
    func CyclicNestedTypeDefinitionThrowsBadImageFormatInMetadataReaders() {
        let cyclicBytes = EmitNestedMetadataAssembly("CyclicNested5236", cyclic: true)
        using let pe = PEReader(MemoryStream(cyclicBytes, writable: false))
        let reader = pe.GetMetadataReader()
        let defined = List[string]()
        let handles = List[TypeDefinitionHandle]()
        let forwarded = List[KeyValuePair[string, string]]()
        let publicNested = Dictionary[string, List[string]](StringComparer.Ordinal)
        Assert.Throws[BadImageFormatException](
            () -> MetadataTypeNameReader.ReadAllNames(reader, defined, forwarded, publicNested, handles)
        )
        Assert.Empty(defined)
        Assert.Empty(handles)
        Assert.Empty(forwarded)
        Assert.Empty(publicNested)

        let tryDefined = List[string]()
        let tryForwarded = List[KeyValuePair[string, string]]()
        let tryNested = Dictionary[string, List[string]](StringComparer.Ordinal)
        Assert.False(
            MetadataTypeNameReader.TryReadNames(cyclicBytes, tryDefined, tryForwarded, tryNested, out var malformed)
        )
        Assert.True(malformed)
        Assert.Empty(tryDefined)
        Assert.Empty(tryForwarded)
        Assert.Empty(tryNested)

        let imageSet = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(cyclicBytes, nil, true)))
        Assert.Throws[BadImageFormatException](() -> imageSet.TryResolveName("BeforeCycle"))

        // Reach the parallel prewarm threshold (>= 8 searched images): TryResolveName must still
        // throw BadImageFormatException directly, never an AggregateException from Parallel.For (#5167).
        let parallelImages = ImmutableArray.CreateBuilder[ReferenceImage](9)
        for var i = 0; i < 7; i++ {
            parallelImages.Add(
                ReferenceImage(EmitNestedMetadataAssembly("ValidParallel5167_${i}", cyclic: false), nil, true)
            )
        }
        parallelImages.Add(ReferenceImage(cyclicBytes, nil, true))
        parallelImages.Add(ReferenceImage(EmitNestedMetadataAssembly("CyclicParallel5167", cyclic: true), nil, true))
        let parallelImageSet = ReferenceImageSet(parallelImages.MoveToImmutable())
        Assert.Throws[BadImageFormatException](() -> parallelImageSet.TryResolveName("BeforeCycle"))

        // ReferenceResolver.WithReferences must not fall back to unbounded reflection or publish a partial index.
        let tempDir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "cyclic-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let cyclicPath = Path.Combine(tempDir, "CyclicNested5236.dll")
            File.WriteAllBytes(cyclicPath, cyclicBytes)
            using let cyclicResolver = ReferenceResolver.WithReferences([]string{cyclicPath})
            Assert.False(cyclicResolver.TryResolveType("BeforeCycle", out _))
            Assert.False(cyclicResolver.TryResolveType("AfterCycle", out _))
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) { }
        }

        // Valid acyclic control reads every definition before and after the nested pair plus forwarders.
        let acyclicBytes = EmitNestedMetadataAssembly("AcyclicNested5236", cyclic: false)
        let okDefined = List[string]()
        let okForwarded = List[KeyValuePair[string, string]]()
        let okNested = Dictionary[string, List[string]](StringComparer.Ordinal)
        Assert.True(
            MetadataTypeNameReader.TryReadNames(acyclicBytes, okDefined, okForwarded, okNested, out var okMalformed)
        )
        Assert.False(okMalformed)
        Assert.Equal([]string{"BeforeCycle", "NodeA", "NodeA+NodeB", "AfterCycle"}, okDefined)
        Assert.Single(okForwarded)
        Assert.Equal("ForwardedAfterCycle", okForwarded[0].Key)
        let okSet = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(acyclicBytes, nil, true)))
        Assert.NotNull(okSet.TryResolveName("BeforeCycle"))
        Assert.NotNull(okSet.TryResolveName("NodeA+NodeB"))
        Assert.NotNull(okSet.TryResolveName("AfterCycle"))
    }

    @Fact
    func EscapedNameBeforeCyclicNestedTypeIsMarkedMalformedAndNeverFallsBackToReflection() {
        let escapedCyclicBytes = EmitNestedMetadataAssembly(
            "EscapedCyclicNested5236",
            cyclic: true,
            escapedBeforeCycle: true
        )
        let tryDefined = List[string]()
        let tryForwarded = List[KeyValuePair[string, string]]()
        let tryNested = Dictionary[string, List[string]](StringComparer.Ordinal)
        Assert.False(
            MetadataTypeNameReader.TryReadNames(
                escapedCyclicBytes,
                tryDefined,
                tryForwarded,
                tryNested,
                out var malformed
            )
        )
        Assert.True(malformed)
        Assert.Empty(tryDefined)
        Assert.Empty(tryForwarded)
        Assert.Empty(tryNested)

        using let pe = PEReader(MemoryStream(escapedCyclicBytes, writable: false))
        let reader = pe.GetMetadataReader()
        let allDefined = List[string]()
        let allHandles = List[TypeDefinitionHandle]()
        let allForwarded = List[KeyValuePair[string, string]]()
        let allNested = Dictionary[string, List[string]](StringComparer.Ordinal)
        Assert.Throws[BadImageFormatException](
            () -> MetadataTypeNameReader.ReadAllNames(reader, allDefined, allForwarded, allNested, allHandles)
        )
        Assert.Empty(allDefined)
        Assert.Empty(allHandles)
        Assert.Empty(allForwarded)
        Assert.Empty(allNested)

        let tempDir = Path.Combine(
            AppContext.BaseDirectory,
            "csharp-fixtures",
            "escaped-cyclic-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let cyclicPath = Path.Combine(tempDir, "EscapedCyclicNested5236.dll")
            File.WriteAllBytes(cyclicPath, escapedCyclicBytes)
            using let cyclicResolver = ReferenceResolver.WithReferences([]string{cyclicPath})
            Assert.False(cyclicResolver.TryResolveType("Odd\\[Name", out _))
            Assert.False(cyclicResolver.TryResolveType("AfterCycle", out _))

            // Valid control: escaped name with acyclic NestedClass still falls back to reflection cleanly.
            let escapedAcyclicBytes = EmitNestedMetadataAssembly(
                "EscapedAcyclicNested5236",
                cyclic: false,
                escapedBeforeCycle: true
            )
            let okDefined = List[string]()
            let okForwarded = List[KeyValuePair[string, string]]()
            let okNested = Dictionary[string, List[string]](StringComparer.Ordinal)
            Assert.False(
                MetadataTypeNameReader.TryReadNames(
                    escapedAcyclicBytes,
                    okDefined,
                    okForwarded,
                    okNested,
                    out var okMalformed
                )
            )
            Assert.False(okMalformed)
            Assert.Empty(okDefined)
            let acyclicPath = Path.Combine(tempDir, "EscapedAcyclicNested5236.dll")
            File.WriteAllBytes(acyclicPath, escapedAcyclicBytes)
            using let acyclicResolver = ReferenceResolver.WithReferences([]string{acyclicPath})
            Assert.True(acyclicResolver.TryResolveType("Odd\\[Name", out _))
            Assert.True(acyclicResolver.TryResolveType("NodeA+NodeB", out _))
            Assert.True(acyclicResolver.TryResolveType("AfterCycle", out _))
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) { }
        }
    }

    private func EmitNestedMetadataAssembly(assemblyName string, cyclic bool, escapedBeforeCycle bool = false) []uint8 {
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
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString(
                if escapedBeforeCycle {
                    "Odd[Name"
                } else {
                    "BeforeCycle"
                }
            ),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let nodeA = metadata.AddTypeDefinition(
            (
                if cyclic {
                    TypeAttributes.NestedPublic
                } else {
                    TypeAttributes.Public
                }
            ) | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("NodeA"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let nodeB = metadata.AddTypeDefinition(
            TypeAttributes.NestedPublic | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("NodeB"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        metadata.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            default(StringHandle),
            metadata.GetOrAddString("AfterCycle"),
            objectRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        if cyclic {
            metadata.AddNestedType(nodeA, nodeB)
            metadata.AddNestedType(nodeB, nodeA)
        } else {
            metadata.AddNestedType(nodeB, nodeA)
        }
        metadata.AddExportedType(
            TypeAttributes.Public | cast[TypeAttributes](0x00200000),
            default(StringHandle),
            metadata.GetOrAddString("ForwardedAfterCycle"),
            runtimeRef,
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

    @Fact
    func IndexedNames_Resolve_ToTheTypeReflectionFindsFirst() {
        using let resolver = ReferenceResolver.WithReferences([]string{typeof(ReferenceResolver).Assembly.Location})
        // First writer wins across assemblies, exactly as the reflection scan did.
        let expected = Dictionary[string, Type](StringComparer.Ordinal)
        for assembly in resolver.Assemblies {
            for name in ReflectionNames(assembly) {
                if !expected.ContainsKey(name) {
                    expected[name] = assembly.GetType(name)!!
                }
            }
        }
        var resolved = 0
        for (name, type) in expected {
            if !type.IsVisible {
                continue
            }
            if ImportedExtensionBlockMetadata.IsSyntheticExtensionType(type) {
                // Synthetic C# 14/15 extension grouping/marker types stay hidden from user-facing
                // resolution (#6335) while raw metadata lookup still resolves the indexed entry.
                Assert.False(resolver.TryResolveType(name, out _), name)
                Assert.True(resolver.TryResolveType(name, requireExternalVisibility: false, out var hiddenFound), name)
                Assert.Equal(type.FullName, hiddenFound.FullName)
                Assert.Equal(type.Assembly.GetName().FullName, hiddenFound.Assembly.GetName().FullName)
                continue
            }
            Assert.True(resolver.TryResolveType(name, out var found), name)
            Assert.Equal(type.FullName, found.FullName)
            Assert.Equal(type.Assembly.GetName().FullName, found.Assembly.GetName().FullName)
            resolved++
        }
        Assert.True(resolved > 1000)
    }

    @Fact
    func NestedAndGenericNames_UseReflectionSpelling() {
        using let fixture = CSharpFixture(
            "namespace N5124 { public class Outer { public class Inner { public class Deep {} } } public class G<T, U> {} } public class GlobalType5124 {}"
        )
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveType("N5124.Outer+Inner+Deep", out var deep))
        Assert.Equal("N5124.Outer+Inner+Deep", deep.FullName)
        Assert.True(resolver.TryResolveType("N5124.G`2", out var generic))
        Assert.Equal("N5124.G`2", generic.FullName)
        Assert.True(resolver.TryResolveType("GlobalType5124", out _))
        Assert.False(resolver.TryResolveType("N5124.Inner", out _))
    }

    @Fact
    func ReorderedReferences_RejectAnIndexExportedForTheOriginalOrder() {
        using let first = CSharpFixture("public class Shared5124 { public int FromFirst; }", assemblyName: "OrderA5124")
        using let second = CSharpFixture(
            "public class Shared5124 { public int FromSecond; }",
            assemblyName: "OrderB5124"
        )
        using let producer = ReferenceResolver.WithReferences([]string{first.AssemblyPath, second.AssemblyPath})
        using let reordered = ReferenceResolver.WithReferences([]string{second.AssemblyPath, first.AssemblyPath})
        let index = producer.ExportMetadataIndex()
        // The recorded identities are in search order, so the other order is a different index.
        Assert.False(reordered.TryUseMetadataIndex(index))
        Assert.True(producer.TryResolveType("Shared5124", out var fromProducer))
        Assert.Equal("OrderA5124", fromProducer.Assembly.GetName().Name)
        Assert.True(reordered.TryResolveType("Shared5124", out var fromReordered))
        Assert.Equal("OrderB5124", fromReordered.Assembly.GetName().Name)
    }

    @Fact
    func NamesNeedingReflectionEscaping_AreLeftToReflection() {
        let builder = PersistedAssemblyBuilder(AssemblyName("Escaping5124"), typeof(object).Assembly)
        let module_ = builder.DefineDynamicModule("Escaping5124")
        module_.DefineType("Plain5124", TypeAttributes.Public | TypeAttributes.Class).CreateType()
        module_.DefineType("Odd5124[Name", TypeAttributes.Public | TypeAttributes.Class).CreateType()
        using let stream = MemoryStream()
        builder.Save(stream)
        let defined = List[string]()
        let forwarded = List[KeyValuePair[string, string]]()
        let publicNested = Dictionary[string, List[string]]()
        Assert.False(
            MetadataTypeNameReader.TryReadNames(stream.ToArray(), defined, forwarded, publicNested, out var malformed)
        )
        Assert.False(malformed)
        Assert.Empty(defined)
    }

    @Fact
    func ForwardToAnAssemblyReadThroughReflection_FollowsTheSameNestedTypes() {
        // The target is read from metadata in one run and through reflection in the
        // other, because only the second one has a name that reflection escapes.
        // Both runs must produce the same names and the same first declarer.
        let metadata = ForwardingIndex(withEscapedName: false)
        let reflection = ForwardingIndex(withEscapedName: true)
        Assert.Equal(metadata.FacadeNames, reflection.FacadeNames)
        Assert.Contains("N5124.Outer+Inner", reflection.FacadeNames)
        Assert.Equal("Target5124", metadata.InnerAssembly)
        Assert.Equal("Target5124", reflection.InnerAssembly)
    }

    @Fact
    func ForwardingMatrix_MatchesThePureReflectionIndex() {
        // Every cell compares the index with the one reflection reports for the same
        // assemblies: exact names and order per assembly, and the first declarer of
        // the forwarded type and of its nested type.
        let root = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        let plain = BuildTarget(Path.Combine(root, "plain"), escapedName: false)
        let escaped = BuildTarget(Path.Combine(root, "escaped"), escapedName: true)
        using let facade = CSharpFixture(
            "[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(N5124.Outer))]",
            []MetadataReference{MetadataReference.CreateFromFile(plain)},
            assemblyName: "Facade5124"
        )
        using let rival = CSharpFixture(
            "namespace N5124 { public class Outer { public class Inner {} } }",
            assemblyName: "Rival5124"
        )
        let unreadable = Path.Combine(root, "unreadable", "Target5124.dll")
        Directory.CreateDirectory(Path.GetDirectoryName(unreadable)!!)
        File.WriteAllBytes(unreadable, []uint8{1, 2, 3, 4})
        var cells = 0
        for targetPath in[]string{plain, escaped, unreadable} {
            for order in[]string{"frt", "rft", "trf", "fr", "rf"} {
                let paths = List[string]()
                for letter in order {
                    if letter == 'f' {
                        paths.Add(facade.AssemblyPath)
                    } else if letter == 'r' {
                        paths.Add(rival.AssemblyPath)
                    } else {
                        paths.Add(targetPath)
                    }
                }
                AssertIndexMatchesReflection(paths.ToArray(), "${targetPath}/${order}")
                cells++
            }
        }
        Assert.Equal(15, cells)
    }

    shared {
        private func BuildTarget(directory string, escapedName bool) string {
            Directory.CreateDirectory(directory)
            let path = Path.Combine(directory, "Target5124.dll")
            let builder = PersistedAssemblyBuilder(AssemblyName("Target5124"), typeof(object).Assembly)
            let module_ = builder.DefineDynamicModule("Target5124")
            let outer = module_.DefineType("N5124.Outer", TypeAttributes.Public | TypeAttributes.Class)
            let inner = outer.DefineNestedType("Inner", TypeAttributes.NestedPublic | TypeAttributes.Class)
            outer.CreateType()
            inner.CreateType()
            if escapedName {
                module_.DefineType("Odd5124[Name", TypeAttributes.Public | TypeAttributes.Class).CreateType()
            }
            builder.Save(path)
            return path
        }

        private func AssertIndexMatchesReflection(paths []string, cell string) {
            using let resolver = ReferenceResolver.WithReferences(paths)
            let index = resolver.ExportMetadataIndex()
            let oracle = Dictionary[string, Type](StringComparer.Ordinal)
            for var i = 0; i < resolver.Assemblies.Length; i++ {
                let expected = ReflectionNames(resolver.Assemblies[i])
                let actual = index.TypeNames[i]
                Assert.True(
                    expected.SequenceEqual(actual),
                    "${cell}: ${resolver.Assemblies[i].GetName().Name} expected [${string.Join(";", expected.Where((n string) -> n.StartsWith("N5124")))}] actual [${string.Join(";", actual.Where((n string) -> n.StartsWith("N5124")))}]"
                )
                for name in expected {
                    if !oracle.ContainsKey(name) {
                        oracle[name] = resolver.Assemblies[i].GetType(name)!!
                    }
                }
            }
            for name in[]string{"N5124.Outer", "N5124.Outer+Inner"} {
                let found = resolver.TryResolveType(name, out var type)
                Assert.True(oracle.ContainsKey(name) == found, "${cell}: ${name} found=${found}")
                if found {
                    Assert.Equal(oracle[name].Assembly.GetName().Name, type.Assembly.GetName().Name)
                }
            }
        }

        // References are ordered [facade, rival, target]. The rival also declares
        // N5124.Outer+Inner, so the facade must contribute that name for the target.
        private func ForwardingIndex(withEscapedName bool) ForwardingResult5124 {
            let directory = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            let targetPath = Path.Combine(directory, "Target5124.dll")
            let builder = PersistedAssemblyBuilder(AssemblyName("Target5124"), typeof(object).Assembly)
            let module_ = builder.DefineDynamicModule("Target5124")
            let outer = module_.DefineType("N5124.Outer", TypeAttributes.Public | TypeAttributes.Class)
            let inner = outer.DefineNestedType("Inner", TypeAttributes.NestedPublic | TypeAttributes.Class)
            outer.CreateType()
            inner.CreateType()
            if withEscapedName {
                module_.DefineType("Odd5124[Name", TypeAttributes.Public | TypeAttributes.Class).CreateType()
            }
            builder.Save(targetPath)
            using let facade = CSharpFixture(
                "[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(N5124.Outer))]",
                []MetadataReference{MetadataReference.CreateFromFile(targetPath)},
                assemblyName: "Facade5124"
            )
            using let rival = CSharpFixture(
                "namespace N5124 { public class Outer { public class Inner {} } }",
                assemblyName: "Rival5124"
            )
            using let resolver = ReferenceResolver.WithReferences(
                []string{facade.AssemblyPath, rival.AssemblyPath, targetPath}
            )
            let facadeIndex = Array.FindIndex(
                resolver.Assemblies.ToArray(),
                (a Assembly) -> a.GetName().Name == "Facade5124"
            )
            Assert.Equal(0, facadeIndex)
            let names = resolver.ExportMetadataIndex().TypeNames[facadeIndex].ToList()
            Assert.True(resolver.TryResolveType("N5124.Outer+Inner", out var found))
            return ForwardingResult5124(names, found.Assembly.GetName().Name!!)
        }

        private func ForwardedTypes(assembly Assembly) IReadOnlyList[Type?] {
            try {
                return assembly.GetForwardedTypes()
            } catch (ex ReflectionTypeLoadException) {
                return ex.Types
            }
        }

        private func ReflectionNames(assembly Assembly) List[string] {
            var defined IReadOnlyList[Type?]
            try {
                defined = assembly.GetTypes()
            } catch (ex ReflectionTypeLoadException) {
                defined = ex.Types
            }
            let names = List[string]()
            for t in defined {
                if t?.FullName is {} name {
                    names.Add(name)
                }
            }
            for t in ForwardedTypes(assembly) {
                if t?.FullName is {} name {
                    names.Add(name)
                }
            }
            return names
        }
    }
}

internal class ForwardingResult5124 {
    internal init(facadeNames List[string], innerAssembly string) {
        FacadeNames = facadeNames
        InnerAssembly = innerAssembly
    }

    internal prop FacadeNames List[string]

    internal prop InnerAssembly string
}
