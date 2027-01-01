// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import Xunit

/// Regression coverage for issue #5134 reflection-only member caches:
/// - negative probes on permanent host CLR types stay strictly bounded without `ClearCache`,
/// - positive methods remain cached even after the negative-probe cap is saturated,
/// - `MetadataLoadContext`-backed `Type` keys collect without explicit `ClearCache`, and
/// - repeated in-process compilations keep negative-probe caches bounded.
open class Issue5134MemberCacheBoundedTests {
    @Fact
    func SafeGetMethodsIncludingSelfAndInterfaces_UnresolvedProbesOnPermanentHostType_AreStrictlyBoundedWithoutClearCache() {
        MemberLookup.ClearCache()
        let probeCount = MemberLookup.MaxNegativeMethodProbesPerType + 512
        for var i = 0; i < probeCount; i++ {
            let result = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(
                typeof(object),
                "UnresolvedMethodProbe_5134_$i"
            )
            Assert.Empty(result)
        }

        let bucket = GetMethodsCacheBucket(typeof(object))
        Assert.NotNull(bucket)
        Assert.Equal(MemberLookup.MaxNegativeMethodProbesPerType, bucket!!.Count)
    }

    @Fact
    func SafeGetMethodsIncludingSelfAndInterfaces_PositiveMethodsRemainCachedAfterNegativeCapReached() {
        MemberLookup.ClearCache()
        let probeCount = MemberLookup.MaxNegativeMethodProbesPerType + 128
        for var i = 0; i < probeCount; i++ {
            let missing = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(Uri), "MissingUriProbe_5134_$i")
            Assert.Empty(missing)
        }

        let first = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(Uri), "ToString")
        let second = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(Uri), "ToString")
        Assert.NotEmpty(first)
        Assert.Same(first, second)

        let bucket = GetMethodsCacheBucket(typeof(Uri))
        Assert.NotNull(bucket)
        Assert.Equal(MemberLookup.MaxNegativeMethodProbesPerType + 1, bucket!!.Count)
    }

    @Fact
    func ReflectionMemberCaches_CollectDisposedMetadataLoadContextTypes_WithoutClearCache() {
        let tracked = PopulateReflectionCachesFromIsolatedMlcWithoutClear()
        Assert.NotEmpty(tracked)
        CollectUntilDead(tracked, maxAttempts: 16)
        for weakRef in tracked {
            Assert.False(
                weakRef.IsAlive,
                "An isolated MetadataLoadContext assembly or type stayed rooted in reflection caches."
            )
        }
    }

    @Fact
    func ClrTypeUtilities_ClearCache_EvictsMetadataDefinitionsBucket() {
        ClrTypeUtilities.ClearCache()
        let openList = typeof(List[_])
        let closedMethod = typeof(List[int32]).GetMethod("Add")!!
        let first = ClrTypeUtilities.FindMetadataDefinition(
            openList,
            closedMethod,
            BindingFlags.Public | BindingFlags.Instance
        )
        Assert.NotNull(first)
        Assert.True(HasMetadataDefinitionsEntry(openList))

        ClrTypeUtilities.ClearCache()
        Assert.False(HasMetadataDefinitionsEntry(openList))

        let second = ClrTypeUtilities.FindMetadataDefinition(
            openList,
            closedMethod,
            BindingFlags.Public | BindingFlags.Instance
        )
        Assert.NotNull(second)
        Assert.Equal(first!!.MetadataToken, second!!.MetadataToken)
    }

    @Fact
    func FiftyConsecutiveCompilations_KeepNegativeMethodProbesBounded_WithoutClearProcessCaches() {
        MemberLookup.ClearCache()
        using let resolver = ReferenceResolver.Default()
        for var i = 0; i < 50; i++ {
            let calls = string.Join(
                "\n",
                Enumerable.Range(0, 12).Select((j int32) -> "        let _ = o.MissingProbe5134_${i}_${j}()")
            )
            let source = "package Probe5134\nopen class Sample_$i {\n    func Run(o object) string {\n$calls\n        return o.ToString() ?? \"\"\n    }\n}\n"
            let tree = SyntaxTree.Parse(SourceText.From(source))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            let diagnostics = compilation.GetDiagnostics()
            Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0159")
        }

        let bucket = GetMethodsCacheBucket(typeof(object))
        Assert.NotNull(bucket)
        Assert.InRange(bucket!!.Count, 1, MemberLookup.MaxNegativeMethodProbesPerType + 32)
    }

    shared {
        private func GetMethodsCacheBucket(type Type) ConcurrentDictionary[string, IReadOnlyList[MethodInfo]]? {
            let field = typeof(MemberLookup).GetField(
                "methodsIncludingSelfAndInterfacesCache",
                BindingFlags.Static | BindingFlags.NonPublic
            )
            Assert.NotNull(field)
            let table = cast[ConditionalWeakTable[Type, ConcurrentDictionary[string, IReadOnlyList[MethodInfo]]]](
                field!!.GetValue(nil)!!
            )
            if table.TryGetValue(type, out var bucket) {
                return bucket
            }
            return nil
        }

        private func HasMetadataDefinitionsEntry(type Type) bool {
            let field = typeof(ClrTypeUtilities).GetField(
                "metadataDefinitions",
                BindingFlags.Static | BindingFlags.NonPublic
            )
            Assert.NotNull(field)
            let table = field!!.GetValue(nil)!!
            let tryGet = table.GetType().GetMethod("TryGetValue")!!
            let args = []object? {type, nil}
            return cast[bool](tryGet.Invoke(table, args)!!)
        }

        @MethodImpl(MethodImplOptions.NoInlining)
        private func PopulateReflectionCachesFromIsolatedMlcWithoutClear() []WeakReference {
            let runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
            let paths = ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Where(
                    (path string) -> string.Equals(
                        Path.GetDirectoryName(path),
                        runtimeDir,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                .ToArray()
            Assert.NotEmpty(paths)

            using let mlc = MetadataLoadContext(PathAssemblyResolver(paths))
            let coreAsm = mlc.CoreAssembly!!
            let mlcString = coreAsm.GetType("System.String", throwOnError: true)!!
            let mlcListOpen = coreAsm.GetType("System.Collections.Generic.List`1", throwOnError: true)!!
            let mlcInt = coreAsm.GetType("System.Int32", throwOnError: true)!!
            let mlcListOfInt = mlcListOpen.MakeGenericType(mlcInt)

            let methods = ClrTypeUtilities.SafeGetMethods(mlcString, BindingFlags.Public | BindingFlags.Instance)
            Assert.NotEmpty(methods)
            let properties = ClrTypeUtilities.SafeGetProperties(mlcString, BindingFlags.Public | BindingFlags.Instance)
            Assert.NotEmpty(properties)
            let ifaces = ClrTypeUtilities.SafeGetInterfaces(mlcListOfInt)
            Assert.NotEmpty(ifaces)
            let addClosed = mlcListOfInt.GetMethod("Add")!!
            let addOpen = ClrTypeUtilities.FindMetadataDefinition(
                mlcListOpen,
                addClosed,
                BindingFlags.Public | BindingFlags.Instance
            )
            Assert.NotNull(addOpen)

            let lookupHits = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(mlcListOfInt, "Add")
            Assert.NotEmpty(lookupHits)
            let lookupMiss = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(mlcListOfInt, "Missing_5134")
            Assert.Empty(lookupMiss)

            let _ = ClrSignatureMetadata.Interfaces(mlcListOpen)
            let _ = ClrSignatureMetadata.TryGetMethodImplRows(mlcListOpen, out _)
            let _ = ClrSignatureMetadata.TryDeclaresInterfaceOrDerived(mlcListOpen, mlcString, out _)

            // Probe both (mlcType -> hostType) and (hostType -> mlcType) to verify inner weak keys too.
            let _ = ClrOperatorResolution.TryResolveConversion(
                mlcString,
                typeof(int32),
                allowExplicit: true,
                out _,
                out _
            )
            let _ = ClrOperatorResolution.TryResolveConversion(
                typeof(int32),
                mlcString,
                allowExplicit: true,
                out _,
                out _
            )

            return []WeakReference{
                WeakReference(coreAsm),
                WeakReference(mlcString),
                WeakReference(mlcListOpen),
                WeakReference(mlcListOfInt)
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
    }
}
