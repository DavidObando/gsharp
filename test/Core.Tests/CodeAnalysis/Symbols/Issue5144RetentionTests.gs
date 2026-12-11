// <copyright file="Issue5144RetentionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import System.Runtime.CompilerServices
import Xunit

/// ADR-0209 PR 2d (#5144): section 11 GC retention test and section 7c consumer-independent vs
/// consumer-dependent construction partition (`CompilationImportContext`).
open class Issue5144RetentionTests {
    @Fact
    func DroppingFirstCompilation_CollectsSourceStructAndConsumerDependentSymbols_WhileKeepingSetAndListOfIntAlive() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
        let listDef = coreLib.GetTypeSymbol(listHandle)

        // First compilation creates a source StructSymbol, List[MySourceType], MetadataArrayTypeSymbol(MySourceType)
        // produced by substituting List<T>.ToArray(), NullableTypeSymbol(MySourceType), and a shared List[int32].
        let (weakStruct, weakListOfSource, weakArrayOfSource, weakNullableOfSource, listOfIntHash) =
        RunFirstCompilation(resolver, listDef)

        // Second compilation over the SAME ReferenceImageSet sees the exact same shared List[int32] construction.
        let tree2 = SyntaxTree.Parse(SourceText.From("package P2\nstruct SecondType { var Y int32 }\n"))
        using let compilation2 = Compilation(resolver, ownsReferences: false, tree2)
        let context2 = compilation2.GetImportContext()!!
        let listOfInt2 = context2.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Equal(listOfIntHash, RuntimeHelpers.GetHashCode(listOfInt2))
        Assert.Same(set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)), listOfInt2)

        // Collect bounded times: all four first-compilation objects must die while set + List<int32> stay alive.
        CollectUntilDead(
            []WeakReference{weakStruct, weakListOfSource, weakArrayOfSource, weakNullableOfSource},
            maxAttempts: 20
        )

        Assert.False(weakStruct.IsAlive, "source StructSymbol from first compilation was retained")
        Assert.False(weakListOfSource.IsAlive, "List[MySourceType] construction was retained by ReferenceImageSet")
        Assert.False(
            weakArrayOfSource.IsAlive,
            "MetadataArrayTypeSymbol(MySourceType) from substituting T[] was retained by ReferenceImageSet"
        )
        Assert.False(weakNullableOfSource.IsAlive, "NullableTypeSymbol(MySourceType) was retained")

        // Keep the shared set and consumer-independent List<int32> alive past GC and verify identity.
        Assert.Same(listOfInt2, set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)))
        GC.KeepAlive(set)
        GC.KeepAlive(listOfInt2)
    }

    @Fact
    func Partition_InternsConsumerIndependentOnSet_AndConsumerDependentPerCompilation() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
        let listDef = coreLib.GetTypeSymbol(listHandle)

        let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct LocalItem { var Id int32 }\n"))
        using let compilationA = Compilation(resolver, ownsReferences: false, tree)
        using let compilationB = Compilation(resolver, ownsReferences: false, tree)
        let structA = compilationA.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "LocalItem")
        let ctxA = compilationA.GetImportContext()!!
        let ctxB = compilationB.GetImportContext()!!

        // Consumer-independent constructions and arrays are shared on the set across compilations.
        Assert.True(set.IsConsumerIndependent(TypeSymbol.Int32))
        Assert.True(set.IsConsumerIndependent(listDef))
        Assert.True(set.IsConsumerIndependent(listDef.TypeParameters[0]))
        Assert.Same(
            ctxA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
            ctxB.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        )
        Assert.Same(ctxA.GetArray(TypeSymbol.Int32), ctxB.GetArray(TypeSymbol.Int32))

        // Consumer-dependent symbols (source types, source type parameters) stay in CompilationImportContext.
        let sourceParam = TypeParameterSymbol("TSrc", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        Assert.False(set.IsConsumerIndependent(structA))
        Assert.False(set.IsConsumerIndependent(sourceParam))

        let listA1 = ctxA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
        let listA2 = ctxA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
        let listB = ctxB.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
        Assert.Same(listA1, listA2)
        Assert.NotSame(listA1, listB)

        let arrA1 = ctxA.GetArray(structA)
        let arrA2 = ctxA.GetArray(structA)
        let arrB = ctxB.GetArray(structA)
        Assert.Same(arrA1, arrA2)
        Assert.NotSame(arrA1, arrB)

        // Direct set interning rejects compilation-owned source symbols structurally (ADR-0209 section 7c).
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](structA))
            }
        )
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetArray(structA)
            }
        )
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceParam))
            }
        )
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = set.GetArray(sourceParam)
            }
        )
    }

    @Fact
    func SourceTypeParameterSymbol_IsRejectedBySet_AndCollectedAfterCompilationDisposal() {
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        Assert.True(coreLib.TryGetDefinition("System.Collections.Generic.List`1", out var listHandle))
        let listDef = coreLib.GetTypeSymbol(listHandle)

        let (weakBox, weakParam, weakListOfParam, weakArrayOfParam) = RunGenericSourceCompilation(resolver, listDef)

        CollectUntilDead([]WeakReference{weakBox, weakParam, weakListOfParam, weakArrayOfParam}, maxAttempts: 20)

        Assert.False(weakBox.IsAlive, "generic source StructSymbol was retained")
        Assert.False(weakParam.IsAlive, "source TypeParameterSymbol was retained")
        Assert.False(weakListOfParam.IsAlive, "List[T] over source TypeParameterSymbol was retained")
        Assert.False(weakArrayOfParam.IsAlive, "T[] over source TypeParameterSymbol was retained")
        GC.KeepAlive(set)
    }

    shared {
        @MethodImpl(MethodImplOptions.NoInlining)
        private func RunFirstCompilation(resolver ReferenceResolver, listDef MetadataTypeSymbol)(
            SourceStruct WeakReference,
            ListOfSource WeakReference,
            ArrayOfSource WeakReference,
            NullableOfSource WeakReference,
            ListOfIntHash int32
        ) {
            let tree1 = SyntaxTree.Parse(SourceText.From("package P1\nstruct MySourceType { var Value int32 }\n"))
            using let compilation1 = Compilation(resolver, ownsReferences: false, tree1)
            let sourceStruct = compilation1.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "MySourceType")
            let context1 = compilation1.GetImportContext()!!

            // 1. Consumer-independent construction stays on the shared ReferenceImageSet.
            let listOfInt = context1.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            Assert.Same(
                resolver.ImageSet!!.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
                listOfInt
            )
            let listOfIntHash = RuntimeHelpers.GetHashCode(listOfInt)

            // 2. Consumer-dependent List[MySourceType] construction lives only in CompilationImportContext.
            let listOfSource = context1.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceStruct))

            // 3. Substitute imported List<T>.ToArray() (`T[]`) over [MySourceType] -> MetadataArrayTypeSymbol(MySourceType).
            let toArray = listDef.Methods.First((m MetadataMethodSymbol) -> m.Name == "ToArray")
            let substituted = context1.SubstituteType(
                toArray.Signature.ReturnType,
                listDef,
                ImmutableArray.Create[TypeSymbol](sourceStruct)
            )
            let arrayOfSource = Assert.IsType[MetadataArrayTypeSymbol](substituted)
            Assert.Same(sourceStruct, arrayOfSource.ElementType)
            Assert.Same(arrayOfSource, context1.GetArray(sourceStruct))

            // 4. NullableTypeSymbol over the source struct.
            let nullableOfSource = NullableTypeSymbol.Get(sourceStruct)

            return (
                WeakReference(sourceStruct),
                WeakReference(listOfSource),
                WeakReference(arrayOfSource),
                WeakReference(nullableOfSource),
                listOfIntHash
            )
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func RunGenericSourceCompilation(resolver ReferenceResolver, listDef MetadataTypeSymbol)(
            SourceBox WeakReference,
            SourceParam WeakReference,
            ListOfParam WeakReference,
            ArrayOfParam WeakReference
        ) {
            let tree = SyntaxTree.Parse(SourceText.From("package PG\nstruct GenericBox[T] { var Value T }\n"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            let box = compilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "GenericBox")
            let sourceParam = Assert.Single(box.TypeParameters)
            let set = resolver.ImageSet!!
            Assert.False(set.IsConsumerIndependent(sourceParam))
            Assert.Throws[InvalidOperationException](
                () -> {
                    let _ = set.GetArray(sourceParam)
                }
            )
            Assert.Throws[InvalidOperationException](
                () -> {
                    let _ = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceParam))
                }
            )

            let context = compilation.GetImportContext()!!
            let listOfParam = context.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceParam))
            let arrayOfParam = context.GetArray(sourceParam)
            return (
                WeakReference(box),
                WeakReference(sourceParam),
                WeakReference(listOfParam),
                WeakReference(arrayOfParam)
            )
        }

        private func CollectUntilDead(references[]WeakReference, maxAttempts int32) {
            for var attempt = 0; attempt < maxAttempts; attempt++ {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                GC.WaitForPendingFinalizers()
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true)
                if references.All((r WeakReference) -> !r.IsAlive) {
                    return
                }
            }
        }

        private func HandleResolver(paths[]string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }
    }
}
