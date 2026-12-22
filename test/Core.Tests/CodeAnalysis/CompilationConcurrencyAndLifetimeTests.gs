// <copyright file="CompilationConcurrencyAndLifetimeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.ExceptionServices
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

/// Concurrency (#6273) and lifetime / memory-retention (#6275) tests for (cref:Compilation),
/// (cref:SemanticModel), and (cref:ReferenceResolver).
@Collection("CompilationConcurrencyAndLifetime")
open class CompilationConcurrencyAndLifetimeTests {
    private const RichModelSource string = `package Demo

import System
import System.Collections.Generic
import System.Linq

interface IBox[T] {
    func Get() T;
    func Echo(value T) T;
}

open data class BaseItem(Id int32) { }

data class RecordItem(Id int32, Label string) : BaseItem(Id) { }

class Box[T] : IBox[T] {
    var value T
    prop Value T {
        get -> value
    }

    init(initial T) {
        value = initial
    }

    func Get() T -> value
    func Echo(v T) T -> v
}

enum Status {
    Ready,
    Busy
}

delegate Mapper[T, R](input T) R;

func (item RecordItem) Describe() string -> item.Label

func FormatPair(pair (first int32, second string)) string -> pair.second

func Overloaded(value int32) string -> value.ToString()
func Overloaded(value string) string -> value

func RunWork(input Box[RecordItem]?, items []RecordItem, lookup map[string, RecordItem], mapper Mapper[RecordItem, string]) string {
    let fn (RecordItem) -> string = (r RecordItem) -> r.Describe()
    let fixedArr [2]RecordItem = [2]RecordItem{RecordItem(1, "a"), RecordItem(2, "b")}
    let first = fixedArr[0]
    let pair = (first: first.Id, second: first.Label)
    let text = FormatPair(pair)
    let status = Status.Ready
    let _ = status
    let picked = Overloaded(first.Id)
    let _ = picked
    if input != nil {
        let current = input.Value
        let _ = input.Get()
        let _ = fn(current)
        let _ = mapper(current)
    }
    for elem in items {
        let _ = elem.Describe()
    }
    let _ = lookup.Count
    return text
}
`

    private const SecondaryFileSource string = `package Demo

import System
import System.Text

func BuildSummary(box Box[RecordItem]) string {
    let sb = StringBuilder()
    let _ = sb.Append(box.Value.Label)
    let _ = sb.Append(Overloaded(box.Value.Label))
    return sb.ToString()
}
`

    @Fact
    func Issue6273_ConcurrentSemanticQueries_MatchSerialBaseline() {
        let tree1 = SyntaxTree.Parse(SourceText.From(RichModelSource, "Demo.gs"))
        let tree2 = SyntaxTree.Parse(SourceText.From(SecondaryFileSource, "Summary.gs"))
        let speculativeExpression = SyntaxTree.ParseExpression("first.Describe()")!!

        // Deterministic serial baseline on an independent compilation.
        var serialSnapshot string
        {
            using let serialCompilation = Compilation(tree1, tree2){RecordMemberGroups = true}
            serialSnapshot = CaptureSemanticSnapshot(serialCompilation, tree1, tree2, speculativeExpression)
        }

        // Cold-start N-thread stress test against one shared compilation.
        using let sharedCompilation = Compilation(tree1, tree2){RecordMemberGroups = true}
        const workerCount = 10
        const roundsPerWorker = 3
        let snapshots = [workerCount]string

        RunConcurrentlyOnDedicatedThreads(
            workerCount,
            TimeSpan.FromSeconds(30),
            "Concurrent semantic queries",
            (slot int32) -> {
                var latest = string.Empty
                for var r = 0; r < roundsPerWorker; r++ {
                    latest = CaptureSemanticSnapshot(sharedCompilation, tree1, tree2, speculativeExpression)
                    Assert.Equal(serialSnapshot, latest)
                }
                snapshots[slot] = latest
            }
        )
        Assert.NotEmpty(serialSnapshot)
        for var w = 0; w < workerCount; w++ {
            Assert.Equal(serialSnapshot, snapshots[w])
        }
    }

    @Fact
    func Issue6322_ReplaceSyntaxTree_RenameAndFullRebind_CollectsOldTreesAndRemovedMembers() {
        using let resolver = ReferenceResolver.Default()
        let (liveCompilation, liveTreeA, unchangedTreeB, dropped) = BuildRenameChainAndKeepLatest(resolver)
        ForceFullGc()
        Assert.False(dropped.FirstCompilation.IsAlive, "Initial compilation was retained across edits.")
        Assert.False(dropped.FirstTree.IsAlive, "Replaced syntax tree from v1 was retained by BoundBodyCache.")
        Assert.False(
            dropped.FirstRemovedFunction.IsAlive,
            "Renamed FunctionSymbol from v1 was retained by BoundBodyCache."
        )
        Assert.False(dropped.SecondCompilation.IsAlive, "Intermediate compilation was retained across edits.")
        Assert.False(dropped.SecondTree.IsAlive, "Replaced syntax tree from v2 was retained by BoundBodyCache.")
        Assert.False(
            dropped.SecondRemovedFunction.IsAlive,
            "Deleted FunctionSymbol from v2 was retained by BoundBodyCache."
        )

        let cache = liveCompilation.BodyCache!!
        Assert.Equal(2, cache.Count)
        Assert.Equal(2, cache.TrackedMemberCount)

        // Unchanged sibling file still hits the shared body cache on a subsequent body-only edit.
        let hitsBefore = cache.Hits
        let editedA = SyntaxTree.Parse(
            SourceText.From(liveTreeA.Text.ToString().Replace("return 10", "return 42"), "EditA.gs")
        )
        let afterBodyEdit = liveCompilation.ReplaceSyntaxTree(liveTreeA, editedA)
        let _ = afterBodyEdit.BoundProgram
        Assert.True(cache.Hits > hitsBefore, "Expected unchanged sibling tree to hit BoundBodyCache.")
        Assert.Equal(2, cache.Count)
        Assert.Equal(2, cache.TrackedMemberCount)
        GC.KeepAlive(afterBodyEdit)
        GC.KeepAlive(liveCompilation)
        GC.KeepAlive(unchangedTreeB)
        GC.KeepAlive(resolver)
    }

    @Fact
    func Issue6275_SharedResolver_DroppedCompilationSymbolsAndTreesAreCollected() {
        using let resolver = ReferenceResolver.Default()
        let refs = BindAndDropWithSharedResolver(resolver)
        ForceFullGc()
        Assert.False(refs.Compilation.IsAlive, "Compilation was retained after drop.")
        Assert.False(refs.Tree.IsAlive, "SyntaxTree was retained after drop.")
        Assert.False(refs.Struct.IsAlive, "StructSymbol was retained by process-wide caches after drop.")
        Assert.False(refs.ConstructedStruct.IsAlive, "Constructed StructSymbol was retained after drop.")
        Assert.False(refs.ConstructedInterface.IsAlive, "Constructed InterfaceSymbol was retained after drop.")
        Assert.False(refs.NullableStruct.IsAlive, "NullableTypeSymbol was retained after drop.")
        Assert.False(refs.SliceStruct.IsAlive, "SliceTypeSymbol was retained after drop.")
        Assert.False(refs.FunctionType.IsAlive, "FunctionTypeSymbol was retained after drop.")
        Assert.False(refs.TupleType.IsAlive, "TupleTypeSymbol was retained after drop.")
        GC.KeepAlive(resolver)
    }

    @Fact
    func Issue6275_RepeatedCompilationsWithSharedResolver_KeepLiveMemoryFlat() {
        let references = SampleReferencePaths()
        using let resolver = ReferenceResolver.WithReferences(references)
        let padding = "// " + String('x', 32 * 1024) + "\n"

        // Warm up JIT and shared resolver caches.
        let _ = BindDisposeAndTrack(resolver, padding, 0)
        ForceFullGc()
        let baselineBytes = GC.GetTotalMemory(forceFullCollection: true)

        const iterations = 35
        let tracked = List[(Compilation WeakReference, Tree WeakReference, Struct WeakReference)](iterations)
        for var i = 1; i <= iterations; i++ {
            tracked.Add(BindDisposeAndTrack(resolver, padding, i))
        }

        ForceFullGc()
        let finalBytes = GC.GetTotalMemory(forceFullCollection: true)
        let growthBytes = finalBytes - baselineBytes

        var aliveCompilations = 0
        var aliveTrees = 0
        var aliveStructs = 0
        for entry in tracked {
            if entry.Compilation.IsAlive {
                aliveCompilations++
            }
            if entry.Tree.IsAlive {
                aliveTrees++
            }
            if entry.Struct.IsAlive {
                aliveStructs++
            }
        }
        Assert.Equal(0, aliveCompilations)
        Assert.Equal(0, aliveTrees)
        Assert.Equal(0, aliveStructs)
        const maxAllowedGrowthBytes int64 = 24 * 1024 * 1024
        Assert.True(
            growthBytes < maxAllowedGrowthBytes,
            "Managed heap grew by ${growthBytes / int64(1024 * 1024)} MiB across $iterations disposed compilations " +
                "(baseline=${baselineBytes / int64(1024 * 1024)} MiB, final=${finalBytes / int64(1024 * 1024)} MiB)."
        )
        GC.KeepAlive(resolver)
    }

    @Fact
    func Issue6275_CompilationDispose_RespectsResolverOwnership() {
        let references = SampleReferencePaths()

        // Borrowed resolver (default): disposing Compilation leaves resolver open and usable.
        using let sharedResolver = ReferenceResolver.WithReferences(references)
        let sharedContext = cast[MetadataLoadContext](
            typeof(ReferenceResolver)
                .GetField("metadataContext", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(sharedResolver)!!
        )
        let tree1 = SyntaxTree.Parse(SourceText.From(RichModelSource, "Borrowed1.gs"))
        let first = Compilation(sharedResolver, tree1)
        Assert.Empty(first.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        first.Dispose()
        first.Dispose()
        Assert.Throws[ObjectDisposedException](() -> first.GetDiagnostics())
        Assert.Throws[ObjectDisposedException](() -> first.GetSemanticModel(tree1))
        Assert.NotNull(sharedContext.LoadFromAssemblyName("System.Runtime"))

        let tree2 = SyntaxTree.Parse(SourceText.From(RichModelSource, "Borrowed2.gs"))
        using let second = Compilation(sharedResolver, tree2)
        Assert.Empty(second.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let successor = second.WithReplacedSyntaxTree(
            tree2,
            SyntaxTree.Parse(SourceText.From(RichModelSource, "Borrowed3.gs"))
        )
        successor.Dispose()
        Assert.Empty(second.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        // Owned resolver (ownsReferences: true): disposing Compilation disposes the resolver immediately
        // while strongly reachable, and releases its MetadataLoadContext for GC after drop.
        let ownedContextRef = CreateBindAndDisposeOwnedCompilation(references)
        ForceFullGc()
        Assert.False(ownedContextRef.IsAlive, "Owned MetadataLoadContext was retained after Compilation.Dispose().")
    }

    @Fact
    func Issue6275_ClearProcessCaches_EvictsCachesAndPreservesFutureCompilations() {
        let before = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Compilation.ClearProcessCaches()
        let after = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Assert.NotSame(before, after)

        let tree = SyntaxTree.Parse(SourceText.From(RichModelSource, "AfterClear.gs"))
        using let compilation = Compilation(tree)
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Issue6273_ConcurrentMutuallyRecursiveInterfaceConstruction_DoesNotDeadlockAndConverges() {
        // #6273 / #3905: concurrent first construction of mutually recursive interfaces
        // (`IA[T].ToB() IB[T]` and `IB[T].ToA() IA[T]`) must not deadlock and must converge
        // on identical substituted method symbols across all threads.
        let source = `package Mutual

interface IA[T] {
    func ToB() IB[T];
}

interface IB[T] {
    func ToA() IA[T];
}
`
        const rounds = 20
        const threadsPerSide = 4
        let totalThreads = threadsPerSide * 2
        for var round = 0; round < rounds; round++ {
            let tree = SyntaxTree.Parse(SourceText.From(source, "Mutual_${round}.gs"))
            // Dispose the compilation only after every worker exits to uphold Compilation.Dispose's contract.
            let compilation = Compilation(tree)
            var allWorkersJoined = true
            try {
                let globalScope = compilation.GlobalScope
                let iA = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IA")
                let iB = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IB")
                let typeArgs = ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)

                let aResults = [threadsPerSide]FunctionSymbol?
                let bResults = [threadsPerSide]FunctionSymbol?

                let timeoutFailure = RunConcurrentlyOnDedicatedThreadsCore(
                    totalThreads,
                    TimeSpan.FromSeconds(10),
                    TimeSpan.FromSeconds(10),
                    "Mutually recursive interface construction (round $round)",
                    (slot int32) -> {
                        if slot < threadsPerSide {
                            let constructedA = InterfaceSymbol.Construct(iA, typeArgs)
                            aResults[slot] = constructedA.Methods[0]
                        } else {
                            let constructedB = InterfaceSymbol.Construct(iB, typeArgs)
                            bResults[slot - threadsPerSide] = constructedB.Methods[0]
                        }
                    },
                    out allWorkersJoined
                )
                if timeoutFailure != nil {
                    Assert.Fail(timeoutFailure)
                }
                Assert.NotNull(aResults[0])
                Assert.NotNull(bResults[0])
                for var i = 1; i < threadsPerSide; i++ {
                    Assert.Same(aResults[0], aResults[i])
                    Assert.Same(bResults[0], bResults[i])
                }
            } finally {
                if allWorkersJoined {
                    compilation.Dispose()
                }
            }
        }
    }

    @Fact
    func Issue6275_NestedNullabilityAnnotatedWrappers_PreserveCanonicalIdentityAndCollect() {
        using let resolver = ReferenceResolver.Default()
        let refs = VerifyNestedAnnotationIdentityAndDrop(resolver)
        ForceFullGc()
        Assert.False(refs.Tuple.IsAlive, "TupleTypeSymbol with nested annotation was retained after drop.")
        Assert.False(refs.Function.IsAlive, "FunctionTypeSymbol with nested annotation was retained after drop.")
        Assert.False(refs.FunctionPointer.IsAlive, "FunctionPointerTypeSymbol with nested annotation was retained.")
        Assert.False(refs.Struct.IsAlive, "Source StructSymbol under nested annotation was retained after drop.")
        GC.KeepAlive(resolver)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func VerifyNestedAnnotationIdentityAndDrop(resolver ReferenceResolver)(
        Tuple WeakReference,
        Function WeakReference,
        FunctionPointer WeakReference,
        Struct WeakReference
    ) {
        let tree = SyntaxTree.Parse(SourceText.From(RichModelSource, "NestedAnn.gs"))
        using let compilation = Compilation(resolver, tree)
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let recordItem = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "RecordItem")
        let flags = ImmutableArray.Create(uint8(1), uint8(2))

        // Wrap two distinct NullabilityAnnotatedTypeSymbol instances with identical flags in SliceTypeSymbol
        // and NullableTypeSymbol; structural interning must preserve canonical identity across GC.
        let ann1 = NullabilityAnnotatedTypeSymbol(recordItem, flags)
        let ann2 = NullabilityAnnotatedTypeSymbol(recordItem, flags)
        let slice1 = SliceTypeSymbol.Get(ann1)
        let slice2 = SliceTypeSymbol.Get(ann2)
        let nullable1 = NullableTypeSymbol.Get(ann1)
        let nullable2 = NullableTypeSymbol.Get(ann2)

        let tuple1 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](slice1, TypeSymbol.Int32))
        let fn1 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](nullable1), slice1)
        let fnPtr1 = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](slice1), nullable1)

        // Force GC while live: trie anchor objects must remain alive so canonical identity holds.
        ForceFullGc()

        let tuple2 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](slice2, TypeSymbol.Int32))
        let fn2 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](nullable2), slice2)
        let fnPtr2 = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](slice2), nullable2)

        Assert.Same(tuple1, tuple2)
        Assert.Same(fn1, fn2)
        Assert.Same(fnPtr1, fnPtr2)

        // Also verify CLR imported type (List<string>) with nested NullabilityAnnotatedTypeSymbol wrappers.
        let clrList = ImportedTypeSymbol.GetWithoutNullability(
            typeof(List[string]),
            NullabilityFreeReason.TypeStructure
        )
        let clrSlice1 = SliceTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(clrList, flags))
        let clrSlice2 = SliceTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(clrList, flags))
        let clrTuple1 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](clrSlice1, TypeSymbol.Int32))
        let clrTuple2 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](clrSlice2, TypeSymbol.Int32))
        Assert.Same(clrTuple1, clrTuple2)

        // Distinct nullability flags must remain distinct symbols.
        let differentFlags = ImmutableArray.Create(uint8(1), uint8(1))
        let sliceDiff = SliceTypeSymbol.Get(NullabilityAnnotatedTypeSymbol(recordItem, differentFlags))
        let tupleDiff = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](sliceDiff, TypeSymbol.Int32))
        Assert.NotSame(tuple1, tupleDiff)

        return (WeakReference(tuple1), WeakReference(fn1), WeakReference(fnPtr1), WeakReference(recordItem))
    }

    @Fact
    func Issue6275_ClosedSourceGenericsWithDistinctNestedNullabilityFlags_NeverAliasAndCollect() {
        using let resolver = ReferenceResolver.Default()
        let refs = VerifyClosedSourceGenericAnnotationKeyingAndDrop(resolver)
        ForceFullGc()
        Assert.False(refs.Tuple.IsAlive, "TupleTypeSymbol over closed source generic was retained after drop.")
        Assert.False(refs.Function.IsAlive, "FunctionTypeSymbol over closed source generic was retained after drop.")
        Assert.False(refs.FunctionPointer.IsAlive, "FunctionPointerTypeSymbol over closed source generic was retained.")
        Assert.False(refs.Map.IsAlive, "MapTypeSymbol over closed source generic was retained after drop.")
        Assert.False(refs.Slice.IsAlive, "SliceTypeSymbol over closed source generic was retained after drop.")
        Assert.False(refs.BoxDef.IsAlive, "Source generic StructSymbol definition was retained after drop.")
        GC.KeepAlive(resolver)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func VerifyClosedSourceGenericAnnotationKeyingAndDrop(resolver ReferenceResolver)(
        Tuple WeakReference,
        Function WeakReference,
        FunctionPointer WeakReference,
        Map WeakReference,
        Slice WeakReference,
        BoxDef WeakReference
    ) {
        let source = `package NominalAnn

class Outer[T] {
    enum Kind {
        One,
        Two
    }
}

class Box[T] {
    var Item T
}

interface IBox[T] {
    func Get() T;
}

delegate Mapper[T](input T) T;
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "NominalAnn.gs"))
        using let compilation = Compilation(resolver, tree)
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let globalScope = compilation.GlobalScope
        let boxDef = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let iBoxDef = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IBox")
        let mapperDef = globalScope.Delegates.Single((d DelegateTypeSymbol) -> d.Name == "Mapper")
        let kindEnumDef = globalScope.Enums.Single((e EnumSymbol) -> e.Name == "Kind")

        let clrList = ImportedTypeSymbol.GetWithoutNullability(
            typeof(List[string]),
            NullabilityFreeReason.TypeStructure
        )
        let flagsA = ImmutableArray.Create(uint8(1), uint8(1))
        let flagsB = ImmutableArray.Create(uint8(1), uint8(2))
        let annA1 = NullabilityAnnotatedTypeSymbol(clrList, flagsA)
        let annA2 = NullabilityAnnotatedTypeSymbol(clrList, flagsA)
        let annB = NullabilityAnnotatedTypeSymbol(clrList, flagsB)

        // StructSymbol: Box[annA1] vs Box[annA2] (equal flags) vs Box[annB] (distinct flags)
        let boxA1 = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](annA1))
        let boxA2 = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](annA2))
        let boxB = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](annB))

        let tupleBoxA1 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](boxA1, TypeSymbol.Int32))
        let tupleBoxA2 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](boxA2, TypeSymbol.Int32))
        let tupleBoxB = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](boxB, TypeSymbol.Int32))
        Assert.Same(tupleBoxA1, tupleBoxA2)
        Assert.NotSame(tupleBoxA1, tupleBoxB)

        let fnBoxA1 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](boxA1), TypeSymbol.Int32)
        let fnBoxA2 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](boxA2), TypeSymbol.Int32)
        let fnBoxB = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](boxB), TypeSymbol.Int32)
        Assert.Same(fnBoxA1, fnBoxA2)
        Assert.NotSame(fnBoxA1, fnBoxB)

        let fpBoxA1 = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](boxA1), TypeSymbol.Int32)
        let fpBoxA2 = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](boxA2), TypeSymbol.Int32)
        let fpBoxB = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](boxB), TypeSymbol.Int32)
        Assert.Same(fpBoxA1, fpBoxA2)
        Assert.NotSame(fpBoxA1, fpBoxB)

        let sliceBoxA1 = SliceTypeSymbol.Get(boxA1)
        let sliceBoxB = SliceTypeSymbol.Get(boxB)
        Assert.NotSame(sliceBoxA1, sliceBoxB)
        let mapBoxA1 = MapTypeSymbol.Get(boxA1, TypeSymbol.Int32)
        let mapBoxB = MapTypeSymbol.Get(boxB, TypeSymbol.Int32)
        Assert.NotSame(mapBoxA1, mapBoxB)

        // InterfaceSymbol: IBox[annA1] vs IBox[annA2] vs IBox[annB]
        let iBoxA1 = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](annA1))
        let iBoxA2 = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](annA2))
        let iBoxB = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](annB))
        Assert.Same(
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](iBoxA1, TypeSymbol.Int32)),
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](iBoxA2, TypeSymbol.Int32))
        )
        Assert.NotSame(
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](iBoxA1, TypeSymbol.Int32)),
            TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](iBoxB, TypeSymbol.Int32))
        )

        // DelegateTypeSymbol: Mapper[annA1] vs Mapper[annA2] vs Mapper[annB]
        let delA1 = DelegateTypeSymbol.Construct(mapperDef, ImmutableArray.Create[TypeSymbol](annA1))
        let delA2 = DelegateTypeSymbol.Construct(mapperDef, ImmutableArray.Create[TypeSymbol](annA2))
        let delB = DelegateTypeSymbol.Construct(mapperDef, ImmutableArray.Create[TypeSymbol](annB))
        Assert.Same(
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](delA1), TypeSymbol.Void),
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](delA2), TypeSymbol.Void)
        )
        Assert.NotSame(
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](delA1), TypeSymbol.Void),
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](delB), TypeSymbol.Void)
        )

        // Nested EnumSymbol: Outer[annA1].Kind vs Outer[annA2].Kind vs Outer[annB].Kind
        let enumA1 = EnumSymbol.ConstructNested(kindEnumDef, ImmutableArray.Create[TypeSymbol](annA1))
        let enumA2 = EnumSymbol.ConstructNested(kindEnumDef, ImmutableArray.Create[TypeSymbol](annA2))
        let enumB = EnumSymbol.ConstructNested(kindEnumDef, ImmutableArray.Create[TypeSymbol](annB))
        Assert.Same(
            FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](enumA1), TypeSymbol.Void),
            FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](enumA2), TypeSymbol.Void)
        )
        Assert.NotSame(
            FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](enumA1), TypeSymbol.Void),
            FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](enumB), TypeSymbol.Void)
        )

        return (
            WeakReference(tupleBoxA1),
            WeakReference(fnBoxA1),
            WeakReference(fpBoxA1),
            WeakReference(mapBoxA1),
            WeakReference(sliceBoxA1),
            WeakReference(boxDef)
        )
    }

    @Fact
    func Issue6275_ConstructedImportedTypeWithDistinctErasedClrShapes_ShareCanonicalFunctionAndTupleIdentity() {
        // Constructed ImportedTypeSymbols with the same open definition and symbolic type arguments
        // (e.g. Task[string?] with closed Task<string> vs object-erased Task<object>) must share one
        // canonical FunctionTypeSymbol / TupleTypeSymbol / FunctionPointerTypeSymbol, matching
        // FunctionTypeSymbol.AppendIdentityKey semantics (#5627 / #6275).
        let openTask = typeof(Task[_])
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let closedTask = ImportedTypeSymbol.GetConstructed(
            typeof(Task[string]),
            openTask,
            ImmutableArray.Create[TypeSymbol](nullableString)
        )
        let erasedTask = ImportedTypeSymbol.GetConstructed(
            typeof(Task[object]),
            openTask,
            ImmutableArray.Create[TypeSymbol](nullableString)
        )
        Assert.NotSame(closedTask, erasedTask)

        let fnFromClosed = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, closedTask)
        let fnFromErased = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, erasedTask)
        Assert.Same(fnFromClosed, fnFromErased)

        let tupleFromClosed = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](closedTask, TypeSymbol.Int32))
        let tupleFromErased = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](erasedTask, TypeSymbol.Int32))
        Assert.Same(tupleFromClosed, tupleFromErased)

        let fpFromClosed = FunctionPointerTypeSymbol.GetManaged(ImmutableArray[TypeSymbol].Empty, closedTask)
        let fpFromErased = FunctionPointerTypeSymbol.GetManaged(ImmutableArray[TypeSymbol].Empty, erasedTask)
        Assert.Same(fpFromClosed, fpFromErased)

        // Distinct symbolic type arguments (Task[string] vs Task[string?]) must stay distinct.
        let nonNullTask = ImportedTypeSymbol.GetConstructed(
            typeof(Task[string]),
            openTask,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let fnNonNull = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, nonNullTask)
        Assert.NotSame(fnFromClosed, fnNonNull)
    }

    @Fact
    func Issue6273_ConcurrentLazyDataAndConstructedMemberReads_ReturnIdenticalSymbols() {
        let tree = SyntaxTree.Parse(SourceText.From(RichModelSource, "Demo.gs"))
        using let compilation = Compilation(tree)
        let globalScope = compilation.GlobalScope
        let recordItem = globalScope.Structs.Single((s StructSymbol) -> s.Name == "RecordItem")
        let boxDef = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let iBoxDef = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IBox")
        let constructedBox = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](recordItem))
        let constructedIBox = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](recordItem))

        const threadCount = 10
        let dataEqualsResults = [threadCount]FunctionSymbol?
        let dataEqualsBaseResults = [threadCount]FunctionSymbol?
        let dataEqualsObjectResults = [threadCount]FunctionSymbol?
        let dataHashCodeResults = [threadCount]FunctionSymbol?
        let dataToStringResults = [threadCount]FunctionSymbol?
        let dataPrintMembersResults = [threadCount]FunctionSymbol?
        let boxFieldResults = [threadCount]FieldSymbol?
        let boxPropResults = [threadCount]PropertySymbol?
        let iBoxMethodResults = [threadCount]FunctionSymbol?

        RunConcurrentlyOnDedicatedThreads(
            threadCount,
            TimeSpan.FromSeconds(30),
            "Concurrent lazy data and constructed member reads",
            (slot int32) -> {
                dataEqualsResults[slot] = recordItem.DataEqualsSelf
                dataEqualsBaseResults[slot] = recordItem.DataEqualsBase
                dataEqualsObjectResults[slot] = recordItem.DataEqualsObject
                dataHashCodeResults[slot] = recordItem.DataGetHashCode
                dataToStringResults[slot] = recordItem.DataToString
                dataPrintMembersResults[slot] = recordItem.DataPrintMembers
                boxFieldResults[slot] = constructedBox.Fields[0]
                boxPropResults[slot] = constructedBox.Properties[0]
                iBoxMethodResults[slot] = constructedIBox.Methods[0]
            }
        )
        Assert.NotNull(dataEqualsResults[0])
        Assert.NotNull(dataEqualsBaseResults[0])
        Assert.NotNull(dataPrintMembersResults[0])
        Assert.NotNull(boxFieldResults[0])
        Assert.NotNull(boxPropResults[0])
        Assert.NotNull(iBoxMethodResults[0])
        for var i = 1; i < threadCount; i++ {
            Assert.Same(dataEqualsResults[0], dataEqualsResults[i])
            Assert.Same(dataEqualsBaseResults[0], dataEqualsBaseResults[i])
            Assert.Same(dataEqualsObjectResults[0], dataEqualsObjectResults[i])
            Assert.Same(dataHashCodeResults[0], dataHashCodeResults[i])
            Assert.Same(dataToStringResults[0], dataToStringResults[i])
            Assert.Same(dataPrintMembersResults[0], dataPrintMembersResults[i])
            Assert.Same(boxFieldResults[0], boxFieldResults[i])
            Assert.Same(boxPropResults[0], boxPropResults[i])
            Assert.Same(iBoxMethodResults[0], iBoxMethodResults[i])
        }
    }

    private func CaptureSemanticSnapshot(
        compilation Compilation,
        tree1 SyntaxTree,
        tree2 SyntaxTree,
        speculativeExpression ExpressionSyntax
    ) string {
        let sb = StringBuilder()
        let diagnostics = compilation.GetDiagnostics()
        sb.Append("diag=").Append(diagnostics.Length).Append('|')
        let declDiagnostics = compilation.GetDeclarationDiagnostics()
        sb.Append("declDiag=").Append(declDiagnostics.Length).Append('|')
        let bodyDiagnostics = compilation.GetBodyDiagnostics()
        sb.Append("bodyDiag=").Append(bodyDiagnostics.Length).Append('|')
        let boxByName = compilation.GetTypeByMetadataName("Demo.Box`1")
        sb.Append("meta=").Append(boxByName?.Name ?? "nil").Append('|')

        let model1 = compilation.GetSemanticModel(tree1)
        let model2 = compilation.GetSemanticModel(tree2)

        for node in tree1.Root.DescendantNodes() {
            if node is ExpressionSyntax or
                StructDeclarationSyntax or
                InterfaceDeclarationSyntax or
                FunctionDeclarationSyntax or
                VariableDeclarationSyntax {
                let sym = model1.GetSymbolInfo(node).Symbol
                let typ = model1.GetTypeInfo(node).Type
                let decl = model1.GetDeclaredSymbol(node)
                sb
                    .Append(node.Kind)
                    .Append('@')
                    .Append(node.Span.Start)
                    .Append(':')
                    .Append(sym?.Name ?? "-")
                    .Append('/')
                    .Append(typ?.Name ?? "-")
                    .Append('/')
                    .Append(decl?.Name ?? "-")
                    .Append(';')
            }
        }
        for node in tree2.Root.DescendantNodes() {
            if node is ExpressionSyntax or FunctionDeclarationSyntax or VariableDeclarationSyntax {
                let sym = model2.GetSymbolInfo(node).Symbol
                let typ = model2.GetTypeInfo(node).Type
                sb
                    .Append("t2:")
                    .Append(node.Kind)
                    .Append('@')
                    .Append(node.Span.Start)
                    .Append(':')
                    .Append(sym?.Name ?? "-")
                    .Append('/')
                    .Append(typ?.Name ?? "-")
                    .Append(';')
            }
        }

        let posInRunWork = RichModelSource.IndexOf("let text = FormatPair", StringComparison.Ordinal)
        let visibleSymbols = model1.LookupSymbols(posInRunWork)
        sb.Append("scope=").Append(string.Join(",", visibleSymbols.Select((s Symbol) -> s.Name))).Append('|')

        let recordItem = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "RecordItem")
        let recordMembers = model1.LookupMembers(posInRunWork, recordItem)
        sb.Append("members=").Append(string.Join(",", recordMembers.Select((s Symbol) -> s.Name))).Append('|')

        let boxDef = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let boxRecord = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](recordItem))
        let boxMembers = model1.LookupMembers(posInRunWork, boxRecord)
        sb.Append("boxMembers=").Append(string.Join(",", boxMembers.Select((s Symbol) -> s.Name))).Append('|')

        let overloadedCall = tree1
            .Root
            .DescendantNodes()
            .OfType[CallExpressionSyntax]()
            .First((c CallExpressionSyntax) -> c.Identifier.ValueText == "Overloaded")
        let memberGroup = model1.GetMemberGroup(overloadedCall)
        sb.Append("group=").Append(memberGroup.Length).Append('|')

        let expectedPos = RichModelSource.IndexOf("first.Id)", StringComparison.Ordinal)
        let expectedType = model1.GetExpectedType(expectedPos)
        sb.Append("expected=").Append(expectedType?.Name ?? "nil").Append('|')

        let speculative = model1.GetSpeculativeTypeInfo(posInRunWork, speculativeExpression)
        sb.Append("spec=").Append(speculative.Type?.Name ?? "nil")
        return sb.ToString()
    }

    private data class DroppedEditChainRefs(
        FirstCompilation WeakReference,
        FirstTree WeakReference,
        FirstRemovedFunction WeakReference,
        SecondCompilation WeakReference,
        SecondTree WeakReference,
        SecondRemovedFunction WeakReference
    ) : IEquatable[DroppedEditChainRefs] { }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func BuildRenameChainAndKeepLatest(resolver ReferenceResolver)(
        LiveCompilation Compilation,
        LiveTreeA SyntaxTree,
        UnchangedTreeB SyntaxTree,
        Dropped DroppedEditChainRefs
    ) {
        let padding = "// " + String('p', 4096) + "\n"
        let treeB = SyntaxTree.Parse(SourceText.From(`package EditLeak
func Stable() int32 {
    return 7
}
`, "EditB.gs"))
        let treeA1 = SyntaxTree.Parse(SourceText.From(padding + `package EditLeak
func LegacyOne(x int32) int32 {
    return x + 1
}
func Keep() int32 {
    return 10
}
`, "EditA.gs"))
        let c1 = Compilation(resolver, treeA1, treeB){IncrementalBodyReuse = true}
        Assert.Empty(c1.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let oldFn1 = c1.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "LegacyOne")

        let treeA2 = SyntaxTree.Parse(SourceText.From(padding + `package EditLeak
func LegacyTwo(x string) int32 {
    return x.Length
}
func Keep() int32 {
    return 10
}
`, "EditA.gs"))
        let c2 = c1.ReplaceSyntaxTree(treeA1, treeA2)
        Assert.Empty(c2.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        let oldFn2 = c2.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "LegacyTwo")

        let treeA3 = SyntaxTree.Parse(SourceText.From(`package EditLeak
func Keep() int32 {
    return 10
}
`, "EditA.gs"))
        let c3 = c2.ReplaceSyntaxTree(treeA2, treeA3)
        Assert.Empty(c3.GetDiagnostics().Where((d Diagnostic) -> d.IsError))

        let dropped = DroppedEditChainRefs(
            WeakReference(c1),
            WeakReference(treeA1),
            WeakReference(oldFn1),
            WeakReference(c2),
            WeakReference(treeA2),
            WeakReference(oldFn2)
        )
        return (c3, treeA3, treeB, dropped)
    }

    private data class WeakRefs(
        Compilation WeakReference,
        Tree WeakReference,
        Struct WeakReference,
        ConstructedStruct WeakReference,
        ConstructedInterface WeakReference,
        NullableStruct WeakReference,
        SliceStruct WeakReference,
        FunctionType WeakReference,
        TupleType WeakReference
    ) : IEquatable[WeakRefs] { }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func BindAndDropWithSharedResolver(resolver ReferenceResolver) WeakRefs {
        let tree = SyntaxTree.Parse(SourceText.From(RichModelSource, "Demo.gs"))
        using let compilation = Compilation(resolver, tree)
        let diagnostics = compilation.GetDiagnostics()
        Assert.Empty(diagnostics.Where((d Diagnostic) -> d.IsError))
        let model = compilation.GetSemanticModel(tree)
        let globalScope = compilation.GlobalScope
        let recordItem = globalScope.Structs.Single((s StructSymbol) -> s.Name == "RecordItem")
        let boxDef = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let iBoxDef = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IBox")
        let constructedBox = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](recordItem))
        let constructedIBox = InterfaceSymbol.Construct(iBoxDef, ImmutableArray.Create[TypeSymbol](recordItem))
        let nullableRecord = NullableTypeSymbol.Get(recordItem)
        let sliceRecord = SliceTypeSymbol.Get(recordItem)
        let fnType = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](recordItem), TypeSymbol.String)
        let tupleType = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](recordItem, TypeSymbol.Int32))
        let _ = model.LookupSymbols(RichModelSource.IndexOf("let current", StringComparison.Ordinal))
        return WeakRefs(
            WeakReference(compilation),
            WeakReference(tree),
            WeakReference(recordItem),
            WeakReference(constructedBox),
            WeakReference(constructedIBox),
            WeakReference(nullableRecord),
            WeakReference(sliceRecord),
            WeakReference(fnType),
            WeakReference(tupleType)
        )
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func BindDisposeAndTrack(resolver ReferenceResolver, padding string, iteration int32)(
        Compilation WeakReference,
        Tree WeakReference,
        Struct WeakReference
    ) {
        let tree1 = SyntaxTree.Parse(SourceText.From(padding + RichModelSource, "Iter${iteration}_1.gs"))
        let tree2 = SyntaxTree.Parse(SourceText.From(padding + SecondaryFileSource, "Iter${iteration}_2.gs"))
        using let compilation = Compilation(resolver, tree1, tree2){RecordMemberGroups = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.Empty(diagnostics.Where((d Diagnostic) -> d.IsError))
        let model1 = compilation.GetSemanticModel(tree1)
        let pos = (padding + RichModelSource).IndexOf("let text = FormatPair", StringComparison.Ordinal)
        let _ = model1.LookupSymbols(pos)
        let recordItem = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "RecordItem")
        let _ = model1.LookupMembers(pos, recordItem)
        return (WeakReference(compilation), WeakReference(tree1), WeakReference(recordItem))
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func CreateBindAndDisposeOwnedCompilation(references IReadOnlyList[string]) WeakReference {
        let resolver = ReferenceResolver.WithReferences(references)
        let context = cast[MetadataLoadContext](
            typeof(ReferenceResolver)
                .GetField("metadataContext", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(resolver)!!
        )
        Assert.NotNull(context.LoadFromAssemblyName("System.Runtime"))
        let contextRef = WeakReference(context)
        let tree = SyntaxTree.Parse(SourceText.From(RichModelSource, "Owned.gs"))
        let compilation = Compilation(resolver, ownsReferences: true, tree)
        Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
        compilation.Dispose()
        // Verify disposal while both resolver and MetadataLoadContext remain strongly reachable.
        Assert.Throws[ObjectDisposedException](() -> context.LoadFromAssemblyName("System.Runtime"))
        GC.KeepAlive(resolver)
        GC.KeepAlive(context)
        return contextRef
    }

    private func SampleReferencePaths() IReadOnlyList[string] {
        return ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Where((path string) -> File.Exists(path))
            .Take(35)
            .ToArray()
    }

    private func ForceFullGc() {
        for var i = 0; i < 4; i++ {
            GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
            GC.WaitForPendingFinalizers()
            GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        }
    }

    // Run barrier workers on dedicated OS threads so ThreadPool pressure cannot starve them (#6536).
    // Join all workers before returning so callers never dispose a queried compilation.
    private func RunConcurrentlyOnDedicatedThreads(
        workerCount int32,
        barrierTimeout TimeSpan,
        operationName string,
        work Action[int32]
    ) {
        let _ = RunConcurrentlyOnDedicatedThreadsCore(workerCount, barrierTimeout, nil, operationName, work, out _)
    }

    private func RunConcurrentlyOnDedicatedThreadsCore(
        workerCount int32,
        barrierTimeout TimeSpan,
        joinTimeout TimeSpan?,
        operationName string,
        work Action[int32],
        out allWorkersJoined bool
    ) string? {
        allWorkersJoined = true
        let barrier = Barrier(workerCount)
        var shouldDisposeSync = true
        try {
            let cts = CancellationTokenSource()
            try {
                let token = cts.Token
                let errors = ConcurrentBag[Exception]()
                let threads = [workerCount]Thread
                var startedCount = 0

                let cancelBarrier = () -> {
                    try {
                        cts.Cancel()
                    } catch (ObjectDisposedException) { }
                }

                allWorkersJoined = false
                shouldDisposeSync = false
                try {
                    for var i = 0; i < workerCount; i++ {
                        let slot = i
                        let thread = Thread(
                            () -> {
                                var passedBarrier = false
                                try {
                                    if !barrier.SignalAndWait(barrierTimeout, token) {
                                        errors.Add(
                                            TimeoutException(
                                                "$operationName barrier timed out after ${barrierTimeout.TotalSeconds}s on worker $slot."
                                            )
                                        )
                                        cancelBarrier()
                                        return
                                    }
                                    passedBarrier = true
                                    work(slot)
                                } catch (ex OperationCanceledException) {
                                    if passedBarrier || !token.IsCancellationRequested {
                                        errors.Add(ex)
                                    }
                                } catch (ex Exception) {
                                    errors.Add(ex)
                                    if !passedBarrier {
                                        cancelBarrier()
                                    }
                                }
                            }
                        )
                        thread.IsBackground = true
                        threads[slot] = thread
                        thread.Start()
                        startedCount++
                    }
                } catch (Exception) {
                    cancelBarrier()
                    for var i = 0; i < startedCount; i++ {
                        threads[i].Join()
                    }
                    allWorkersJoined = true
                    shouldDisposeSync = true
                    rethrow
                }

                if joinTimeout == nil {
                    for var i = 0; i < startedCount; i++ {
                        threads[i].Join()
                    }
                    allWorkersJoined = true
                    shouldDisposeSync = true
                } else {
                    let effectiveJoinTimeout = joinTimeout.Value
                    let stopwatch = Stopwatch.StartNew()
                    var timedOutWorkers = 0
                    for var i = 0; i < startedCount; i++ {
                        let remaining = effectiveJoinTimeout - stopwatch.Elapsed
                        let waitSlice = if remaining > TimeSpan.Zero {
                            remaining
                        } else {
                            TimeSpan.Zero
                        }
                        if !threads[i].Join(waitSlice) {
                            timedOutWorkers++
                        }
                    }

                    if timedOutWorkers == 0 {
                        allWorkersJoined = true
                        shouldDisposeSync = true
                    } else {
                        cancelBarrier()
                        let graceStopwatch = Stopwatch.StartNew()
                        let graceTimeout = TimeSpan.FromMilliseconds(500)
                        var stillRunning = 0
                        for var i = 0; i < startedCount; i++ {
                            let remaining = graceTimeout - graceStopwatch.Elapsed
                            let waitSlice = if remaining > TimeSpan.Zero {
                                remaining
                            } else {
                                TimeSpan.Zero
                            }
                            if !threads[i].Join(waitSlice) {
                                stillRunning++
                            }
                        }
                        if stillRunning == 0 {
                            allWorkersJoined = true
                            shouldDisposeSync = true
                        }
                        let recorded = errors.ToArray()
                        let errorSummary = if recorded.Length == 0 {
                            string.Empty
                        } else {
                            " Worker errors: " + string.Join("; ", recorded.Select((e Exception) -> e.Message))
                        }
                        return "$operationName timed out after ${effectiveJoinTimeout.TotalSeconds}s ($timedOutWorkers timed out, $stillRunning still running).$errorSummary"
                    }
                }

                let recordedErrors = errors.ToArray()
                if recordedErrors.Length == 1 {
                    ExceptionDispatchInfo.Capture(recordedErrors[0]).Throw()
                }
                if recordedErrors.Length > 1 {
                    throw AggregateException(
                        "$operationName failed on ${recordedErrors.Length} workers.",
                        recordedErrors
                    )
                }
                return nil
            } finally {
                if shouldDisposeSync {
                    cts.Dispose()
                }
            }
        } finally {
            if shouldDisposeSync {
                barrier.Dispose()
            }
        }
    }
}
