// <copyright file="Issue5144SymbolsHotpathPerfTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharpBinder = GSharp.Core.CodeAnalysis.Binding.Binder
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import Xunit

/// Issue #5144: ADR-0154 regression, work-count, concurrency, and GC-reclamation tests for the
/// four Symbols hot-path optimizations (ClrNullability, NativeProtocolMetadata, ReferenceResolver,
/// and EmitTypeParameterOverlay).
class Issue5144SymbolsHotpathPerfTests {
    private const NullabilityFixtureSource string = `#nullable enable
using System.Diagnostics.CodeAnalysis;
namespace Perf5144 {
    public class Box<T> {
        public T Value { get; }
        public T Field;
        public Box(T value) { Value = value; Field = value; }
        public T Echo([AllowNull] T input) => input!;
        public T this[T key] => key;
        public bool TryRead([NotNullWhen(true)] out string? text, [MaybeNullWhen(false)] out T item) {
            text = "";
            item = default!;
            return true;
        }
    }

    public class Plain {
        public string Name { get; } = "";
        public string Pass(string value) => value;
    }
}`

    private const VisibilityFixtureSource string = `using System.Runtime.CompilerServices;
[assembly: InternalsVisibleTo("AllowedConsumer")]
namespace Vis5144 {
    public class PublicType { }
    internal class InternalType { }
}`

    @Fact
    func ClrNullability_OpenParameterAndAttributeCaches_AvoidRepeatedDefinitionsAndCollectWithMlc() {
        using let fixture = CSharpFixture(NullabilityFixtureSource)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let boxOpen = LoadType(resolver, fixture, "Perf5144.Box`1")
        let stringType = resolver.GetCoreType("System.String")
        let boxOfString = boxOpen.MakeGenericType([]Type{stringType})
        let closedEcho = boxOfString.GetMethod("Echo")!!
        let closedEchoParam = closedEcho.GetParameters()[0]
        let closedIndexer = boxOfString.GetProperty("Item")!!
        let closedIndexerParam = closedIndexer.GetIndexParameters()[0]
        let closedTryRead = boxOfString.GetMethod("TryRead")!!
        let tryReadParams = closedTryRead.GetParameters()
        let plain = LoadType(resolver, fixture, "Perf5144.Plain")
        let plainPassParam = plain.GetMethod("Pass")!!.GetParameters()[0]

        // Already-open method returns the exact ParameterInfo without a GetParameters() copy.
        Assert.Same(plainPassParam, ClrNullability.GetOpenParameterDefinition(plainPassParam))

        // Closed generic method and indexer populate weak caches on first call and reuse them thereafter.
        let openEchoFirst = ClrNullability.GetOpenParameterDefinition(closedEchoParam)
        let openIndexerFirst = ClrNullability.GetOpenParameterDefinition(closedIndexerParam)
        Assert.True(openEchoFirst.ParameterType.IsGenericParameter)
        Assert.True(openIndexerFirst.ParameterType.IsGenericParameter)
        Assert.True(ClrNullability.HasAllowNull(closedEchoParam))
        Assert.False(ClrNullability.HasAllowNull(plainPassParam))
        Assert.True(ClrNullability.TryGetNotNullWhen(tryReadParams[0], out var notNullWhen))
        Assert.True(notNullWhen)
        Assert.True(ClrNullability.TryGetMaybeNullWhen(tryReadParams[1], out var maybeNullWhen))
        Assert.False(maybeNullWhen)

        {
            using let warm = CompilationMeasurements.Start("issue5144-clrnullability-warm")
            for var i = 0; i < 16; i++ {
                Assert.Same(openEchoFirst, ClrNullability.GetOpenParameterDefinition(closedEchoParam))
                Assert.Same(openIndexerFirst, ClrNullability.GetOpenParameterDefinition(closedIndexerParam))
                Assert.True(ClrNullability.HasAllowNull(closedEchoParam))
                Assert.False(ClrNullability.HasAllowNull(plainPassParam))
                Assert.True(ClrNullability.TryGetNotNullWhen(tryReadParams[0], out var nw) && nw)
                Assert.True(ClrNullability.TryGetMaybeNullWhen(tryReadParams[1], out var mw) && !mw)
            }
            Assert.Equal(0L, warm.GetCounter("metadata.definition-requests"))
            Assert.Equal(0L, warm.GetCounter("metadata.attribute-requests"))
        }

        // Concurrent multi-threaded lock-free reads of DecodedSignatures decode once and return identical symbols.
        let closedProp = boxOfString.GetProperty("Value")!!
        let closedField = boxOfString.GetField("Field")!!
        const workers = 8
        using let barrier = Barrier(workers)
        using let concurrent = CompilationMeasurements.Start("issue5144-clrnullability-concurrent")
        let tasks = List[Task[(TypeSymbol, TypeSymbol, TypeSymbol, TypeSymbol, ParameterInfo)]]()
        for var i = 0; i < workers; i++ {
            tasks.Add(
                Task.Run(
                    () -> {
                        barrier.SignalAndWait()
                        let propSym = ClrNullability.GetPropertyTypeSymbol(closedProp)
                        let fieldSym = ClrNullability.GetFieldTypeSymbol(closedField)
                        let retSym = ClrNullability.GetReturnTypeSymbol(closedEcho)
                        let paramSym = ClrNullability.GetParameterTypeSymbol(closedEchoParam)
                        let openP = ClrNullability.GetOpenParameterDefinition(closedEchoParam)
                        return (propSym, fieldSym, retSym, paramSym, openP)
                    }
                )
            )
        }
        let results = Task.WhenAll(tasks).GetAwaiter().GetResult()
        Assert.Equal(workers, results.Length)
        for item in results {
            Assert.Same(results[0].Item1, item.Item1)
            Assert.Same(results[0].Item2, item.Item2)
            Assert.Same(results[0].Item3, item.Item3)
            Assert.Same(results[0].Item4, item.Item4)
            Assert.Same(openEchoFirst, item.Item5)
        }
        Assert.Equal(4L, concurrent.GetCounter("metadata.signature-decodes"))
        Assert.Equal(int64((workers - 1) * 4), concurrent.GetCounter("metadata.signature-cache-hits"))

        // GC collection: dropping an MLC-backed resolver reclaims every cached reflection member.
        let tracked = PopulateClrNullabilityCachesAndDrop(fixture.AssemblyPath)
        Assert.NotEmpty(tracked)
        CollectUntilDead(tracked, maxAttempts: 20)
        for wr in tracked {
            Assert.False(wr.IsAlive, "ClrNullability weak cache retained an MLC-backed member after GC")
        }
    }

    @Fact
    func NativeProtocolMetadata_IsProtocol_ShortCircuitsNonInterfacesCachesInterfacesAndCollectsWithMlc() {
        let source = `package ProtoHotpath5144
protocol IProto {
    func Ping() int32;
}
interface IRegular {
    func Pong() int32;
}
class Box {
    public let Value int32 = 1
}
enum Kind {
    A
}
`
        using let resolver = ReferenceResolver.Default()
        let tree = SyntaxTree.Parse(SourceText.From(source))
        Assert.Empty(tree.Diagnostics)
        let globalScope = GSharpBinder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        Assert.Empty(globalScope.Diagnostics)

        let proto = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IProto")
        let regular = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IRegular")
        let box = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let kind = globalScope.Enums.Single((e EnumSymbol) -> e.Name == "Kind")

        Assert.True(NativeProtocolMetadata.IsProtocol(proto))
        Assert.True(
            NativeProtocolMetadata.IsProtocol(
                NullabilityAnnotatedTypeSymbol(proto, ImmutableArray.Create[uint8](uint8(1)))
            )
        )
        Assert.False(NativeProtocolMetadata.IsProtocol(NullableTypeSymbol.Get(proto)))
        Assert.False(NativeProtocolMetadata.IsProtocol(PlatformTypeSymbol.Get(proto)))
        Assert.False(NativeProtocolMetadata.IsProtocol(ByRefTypeSymbol.Get(proto)))
        Assert.False(NativeProtocolMetadata.IsProtocol(regular))
        Assert.False(NativeProtocolMetadata.IsProtocol(box))
        Assert.False(NativeProtocolMetadata.IsProtocol(kind))
        Assert.False(NativeProtocolMetadata.IsProtocol(TypeSymbol.Int32))
        Assert.False(NativeProtocolMetadata.IsProtocol(TypeSymbol.String))
        Assert.False(NativeProtocolMetadata.IsProtocol(TypeSymbol.Object))
        Assert.False(NativeProtocolMetadata.IsProtocol(SliceTypeSymbol.Get(proto)))

        // Imported non-interface and interface symbols in both legacy (ImportedTypeSymbol) and handles (MetadataTypeSymbol).
        let importedString = ImportedTypeSymbol.GetWithoutNullability(
            resolver.GetCoreType("System.String"),
            NullabilityFreeReason.TypeStructure
        )
        let importedDisposable = ImportedTypeSymbol.GetWithoutNullability(
            resolver.GetCoreType("System.IDisposable"),
            NullabilityFreeReason.TypeStructure
        )
        Assert.False(NativeProtocolMetadata.IsProtocol(importedString))
        Assert.False(NativeProtocolMetadata.IsProtocol(importedDisposable))
        Assert.False(NativeProtocolMetadata.IsProtocol(PlatformTypeSymbol.Get(importedDisposable)))
        Assert.False(NativeProtocolMetadata.IsProtocol(NullableTypeSymbol.Get(importedDisposable)))

        using let handleResolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = handleResolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.String", out var stringHandle))
        Assert.True(coreLib.TryGetDefinition("System.IDisposable", out var dispHandle))
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.IEnumerable`1", out var enumHandle))
        let metaString = coreLib.GetTypeSymbol(stringHandle)
        let metaDisp = coreLib.GetTypeSymbol(dispHandle)
        let metaEnum = coreLib.GetTypeSymbol(enumHandle)
        Assert.False(NativeProtocolMetadata.IsProtocol(metaString))
        Assert.False(NativeProtocolMetadata.IsProtocol(metaDisp))
        Assert.False(NativeProtocolMetadata.IsProtocol(metaEnum))

        // Concurrent reads on cached interface and non-interface symbols.
        const workers = 8
        using let barrier = Barrier(workers)
        let tasks = List[Task[bool]]()
        for var i = 0; i < workers; i++ {
            tasks.Add(
                Task.Run(
                    () -> {
                        barrier.SignalAndWait()
                        return NativeProtocolMetadata.IsProtocol(proto) && !NativeProtocolMetadata.IsProtocol(
                            importedDisposable
                        ) &&
                            !NativeProtocolMetadata.IsProtocol(metaDisp) && !NativeProtocolMetadata.IsProtocol(
                            importedString
                        )
                    }
                )
            )
        }
        let concurrentResults = Task.WhenAll(tasks).GetAwaiter().GetResult()
        Assert.Equal(workers, concurrentResults.Length)
        Assert.All(concurrentResults, (ok bool) -> Assert.True(ok))

        // GC collection: dropping MLC and handle-backed sets reclaims cached protocol entries.
        using let fixture = CSharpFixture(NullabilityFixtureSource)
        let tracked = PopulateProtocolCachesAndDrop(fixture.AssemblyPath)
        Assert.NotEmpty(tracked)
        CollectUntilDead(tracked, maxAttempts: 20)
        for wr in tracked {
            Assert.False(wr.IsAlive, "NativeProtocolMetadata weak cache retained an MLC or handle-backed symbol")
        }
    }

    @Fact
    func ReferenceResolver_TryResolveType_InlineVisibilityAndCacheDiscard_PreserveSemanticsAndConcurrency() {
        using let fixture = CSharpFixture(VisibilityFixtureSource)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})

        let wellKnown = []string{
            "System.Object",
            "System.String",
            "System.Int32",
            "System.Int64",
            "System.Boolean",
            "System.Void",
            "System.ValueType",
            "System.Enum",
            "System.Array",
            "System.Type",
            "System.Nullable`1",
            "System.IDisposable",
            "System.Collections.Generic.List`1",
            "System.Collections.Generic.IEnumerable`1",
            "System.Collections.Immutable.ImmutableArray`1"
        }

        // First resolution, cached well-known slot hit, and post-DiscardResolutionCache resolution all agree.
        let resolvedFirst = List[Type]()
        for name in wellKnown {
            Assert.True(resolver.TryResolveType(name, out var t1), "expected to resolve " + name)
            Assert.True(resolver.TryResolveType(name, out var t2), "expected cached hit for " + name)
            Assert.Same(t1, t2)
            resolvedFirst.Add(t1)
        }
        resolver.DiscardResolutionCache()
        for var i = 0; i < wellKnown.Length; i++ {
            Assert.True(resolver.TryResolveType(wellKnown[i], out var afterDiscard))
            Assert.Same(resolvedFirst[i], afterDiscard)
        }

        // Non-public visibility & InternalsVisibleTo remain consumer-sensitive after inline visibility caching.
        Assert.True(resolver.TryResolveType("Vis5144.PublicType", "OtherConsumer", out var pubType))
        Assert.NotNull(pubType)
        Assert.False(resolver.TryResolveType("Vis5144.InternalType", "OtherConsumer", out _))
        Assert.True(resolver.TryResolveType("Vis5144.InternalType", "AllowedConsumer", out var ivtType))
        Assert.NotNull(ivtType)
        Assert.True(
            resolver.TryResolveType(
                "Vis5144.InternalType",
                requireExternalVisibility: false,
                "OtherConsumer",
                out var infraType
            )
        )
        Assert.Same(ivtType, infraType)
        Assert.False(resolver.TryResolveType("System.NonExistent5144Type", out _))
        Assert.False(resolver.TryResolveType("System.NonExistent5144Type", out _))

        // Concurrent multi-threaded lookups across well-known, public, IVT, and miss names.
        const workers = 8
        using let barrier = Barrier(workers)
        let tasks = List[Task[bool]]()
        for var i = 0; i < workers; i++ {
            tasks.Add(
                Task.Run(
                    () -> {
                        barrier.SignalAndWait()
                        var ok = true
                        for var j = 0; j < wellKnown.Length; j++ {
                            ok = ok && resolver.TryResolveType(wellKnown[j], out var t) && object.ReferenceEquals(
                                t,
                                resolvedFirst[j]
                            )
                        }
                        ok = ok && resolver.TryResolveType("Vis5144.InternalType", "AllowedConsumer", out var a) &&
                            object.ReferenceEquals(a, ivtType) && !resolver.TryResolveType(
                            "Vis5144.InternalType",
                            "OtherConsumer",
                            out _
                        ) &&
                            !resolver.TryResolveType("System.NonExistent5144Type", out _)
                        return ok
                    }
                )
            )
        }
        let results = Task.WhenAll(tasks).GetAwaiter().GetResult()
        Assert.Equal(workers, results.Length)
        Assert.All(results, (ok bool) -> Assert.True(ok))
    }

    @Fact
    func EmitTypeParameterOverlay_LockFreeFastPath_HandlesEmptyNestedTopLevelAndConcurrentAccess() {
        let source = `package OverlayHotpath5144
class Outer[T] {
    public class Inner {
        public let Value int32 = 1
    }
    public enum InnerKind {
        One
    }
    public interface IInner {
        func Get() int32;
    }
}
class TopStruct {
    public let X int32 = 1
}
enum TopEnum {
    Zero
}
interface ITop {
    func Run();
}
`
        using let resolver = ReferenceResolver.Default()
        let tree = SyntaxTree.Parse(SourceText.From(source))
        Assert.Empty(tree.Diagnostics)
        let globalScope = GSharpBinder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        Assert.Empty(globalScope.Diagnostics)

        let topStruct = globalScope.Structs.Single((s StructSymbol) -> s.Name == "TopStruct")
        let innerStruct = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Inner")
        let topEnum = globalScope.Enums.Single((e EnumSymbol) -> e.Name == "TopEnum")
        let innerEnum = globalScope.Enums.Single((e EnumSymbol) -> e.Name == "InnerKind")
        let topIface = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "ITop")
        let innerIface = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IInner")
        let reified = ImmutableArray.Create[TypeParameterSymbol](
            TypeParameterSymbol("T0", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        )

        let overlay = EmitTypeParameterOverlay()
        // Empty fast path returns false for every symbol kind.
        Assert.False(overlay.TryGetStructTypeParameters(topStruct, out var emptyS))
        Assert.True(emptyS.IsEmpty)
        Assert.False(overlay.TryGetStructTypeParameters(innerStruct, out _))
        Assert.False(overlay.TryGetEnumTypeParameters(topEnum, out _))
        Assert.False(overlay.TryGetEnumTypeParameters(innerEnum, out _))
        Assert.False(overlay.TryGetInterfaceTypeParameters(topIface, out _))
        Assert.False(overlay.TryGetInterfaceTypeParameters(innerIface, out _))

        // Nested-only population returns reified parameters for nested symbols while top-level stays false.
        overlay.SetStructTypeParameters(innerStruct, reified)
        overlay.SetEnumTypeParameters(innerEnum, reified)
        overlay.SetInterfaceTypeParameters(innerIface, reified)
        Assert.True(overlay.TryGetStructTypeParameters(innerStruct, out var gotInnerS))
        Assert.Equal(1, gotInnerS.Length)
        Assert.False(overlay.TryGetStructTypeParameters(topStruct, out _))
        Assert.True(overlay.TryGetEnumTypeParameters(innerEnum, out var gotInnerE))
        Assert.Equal(1, gotInnerE.Length)
        Assert.False(overlay.TryGetEnumTypeParameters(topEnum, out _))
        Assert.True(overlay.TryGetInterfaceTypeParameters(innerIface, out var gotInnerI))
        Assert.Equal(1, gotInnerI.Length)
        Assert.False(overlay.TryGetInterfaceTypeParameters(topIface, out _))

        // Ambient EmitTypeParameterContext routes TypeParameters property reads through the overlay.
        {
            using let _ = EmitTypeParameterContext.Enter(overlay)
            Assert.Equal(1, innerStruct.TypeParameters.Length)
            Assert.Empty(topStruct.TypeParameters)
            Assert.Equal(1, innerEnum.TypeParameters.Length)
            Assert.Empty(topEnum.TypeParameters)
            Assert.Equal(1, innerIface.TypeParameters.Length)
            Assert.Empty(topIface.TypeParameters)
        }
        Assert.Empty(innerStruct.TypeParameters)

        // Direct top-level override flips the top-level fast-path flag and becomes visible immediately.
        overlay.SetStructTypeParameters(topStruct, reified)
        overlay.SetEnumTypeParameters(topEnum, reified)
        overlay.SetInterfaceTypeParameters(topIface, reified)
        Assert.True(overlay.TryGetStructTypeParameters(topStruct, out var gotTopS))
        Assert.Equal(1, gotTopS.Length)
        Assert.True(overlay.TryGetEnumTypeParameters(topEnum, out var gotTopE))
        Assert.Equal(1, gotTopE.Length)
        Assert.True(overlay.TryGetInterfaceTypeParameters(topIface, out var gotTopI))
        Assert.Equal(1, gotTopI.Length)

        // Concurrent reads across 8 workers.
        const workers = 8
        using let barrier = Barrier(workers)
        let tasks = List[Task[bool]]()
        for var i = 0; i < workers; i++ {
            tasks.Add(
                Task.Run(
                    () -> {
                        barrier.SignalAndWait()
                        return overlay.TryGetStructTypeParameters(innerStruct, out var s1) &&
                            s1.Length == 1 &&
                            overlay.TryGetStructTypeParameters(topStruct, out var s2) &&
                            s2.Length == 1 &&
                            overlay.TryGetEnumTypeParameters(innerEnum, out var e1) &&
                            e1.Length == 1 &&
                            overlay.TryGetInterfaceTypeParameters(innerIface, out var i1) && i1.Length == 1
                    }
                )
            )
        }
        let concurrent = Task.WhenAll(tasks).GetAwaiter().GetResult()
        Assert.Equal(workers, concurrent.Length)
        Assert.All(concurrent, (ok bool) -> Assert.True(ok))

        // SymbolMemberOverlay.GetStructMethodOverlay fast path transitions cleanly from empty to populated.
        let memberOverlay = SymbolMemberOverlay(
            Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance),
            Dictionary[PropertySymbol, (Getter BlockStatementSyntax?, Setter BlockStatementSyntax?)](
                ReferenceEqualityComparer.Instance
            ),
            Dictionary[
                EventSymbol,
                (Add BlockStatementSyntax?, Remove BlockStatementSyntax?, Raise BlockStatementSyntax?)
            ](ReferenceEqualityComparer.Instance),
            Dictionary[StructSymbol, StructMethodOverlay](ReferenceEqualityComparer.Instance)
        )
        Assert.Null(memberOverlay.GetStructMethodOverlay(topStruct))
        memberOverlay.SetStructInstanceMethods(
            topStruct,
            ImmutableArray[FunctionSymbol].Empty,
            ImmutableArray[FunctionSymbol].Empty
        )
        Assert.NotNull(memberOverlay.GetStructMethodOverlay(topStruct))
    }

    shared {
        private func LoadType(resolver ReferenceResolver, fixture CSharpFixture, fullName string) Type {
            let name = Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
            let assembly = resolver.Assemblies.First((candidate Assembly) -> candidate.GetName().Name == name)
            return assembly.GetType(fullName)!!
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func PopulateClrNullabilityCachesAndDrop(assemblyPath string) []WeakReference {
            using let resolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            let name = Path.GetFileNameWithoutExtension(assemblyPath)
            let assembly = resolver.Assemblies.First((candidate Assembly) -> candidate.GetName().Name == name)
            let boxOpen = assembly.GetType("Perf5144.Box`1")!!
            let boxOfString = boxOpen.MakeGenericType([]Type{resolver.GetCoreType("System.String")})
            let echo = boxOfString.GetMethod("Echo")!!
            let echoParam = echo.GetParameters()[0]
            let indexer = boxOfString.GetProperty("Item")!!
            let indexerParam = indexer.GetIndexParameters()[0]
            let prop = boxOfString.GetProperty("Value")!!
            let field = boxOfString.GetField("Field")!!
            let tryRead = boxOfString.GetMethod("TryRead")!!
            let tryReadParams = tryRead.GetParameters()

            let _ = ClrNullability.GetOpenParameterDefinition(echoParam)
            let _ = ClrNullability.GetOpenParameterDefinition(indexerParam)
            let _ = ClrNullability.GetPropertyTypeSymbol(prop)
            let _ = ClrNullability.GetFieldTypeSymbol(field)
            let _ = ClrNullability.GetReturnTypeSymbol(echo)
            let _ = ClrNullability.GetParameterTypeSymbol(echoParam)
            let _ = ClrNullability.HasAllowNull(echoParam)
            let _ = ClrNullability.TryGetNotNullWhen(tryReadParams[0], out _)
            let _ = ClrNullability.TryGetMaybeNullWhen(tryReadParams[1], out _)
            let _ = ClrNullability.ReadNullableContext(echo)

            return []WeakReference{
                WeakReference(boxOfString),
                WeakReference(echo),
                WeakReference(echoParam),
                WeakReference(indexer),
                WeakReference(indexerParam),
                WeakReference(prop),
                WeakReference(field)
            }
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func PopulateProtocolCachesAndDrop(assemblyPath string) []WeakReference {
            using let mlcResolver = ReferenceResolver.WithReferences([]string{assemblyPath})
            let dispClr = mlcResolver.GetCoreType("System.IDisposable")
            let dispSym = ImportedTypeSymbol.GetWithoutNullability(dispClr, NullabilityFreeReason.TypeStructure)
            Assert.False(NativeProtocolMetadata.IsProtocol(dispSym))

            using let handleResolver = HandleResolver([]string{assemblyPath})
            let set = handleResolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            Assert.True(coreLib.TryGetDefinition("System.IDisposable", out var dispHandle))
            let metaDisp = coreLib.GetTypeSymbol(dispHandle)
            Assert.False(NativeProtocolMetadata.IsProtocol(metaDisp))

            return []WeakReference{
                WeakReference(dispClr),
                WeakReference(dispSym),
                WeakReference(metaDisp),
                WeakReference(set)
            }
        }

        private func CollectUntilDead(references []WeakReference, maxAttempts int32) {
            for var attempt = 0; attempt < maxAttempts; attempt++ {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                if references.All((r WeakReference) -> !r.IsAlive) {
                    return
                }
            }
        }

        private func HandleResolver(paths []string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }
    }
}
