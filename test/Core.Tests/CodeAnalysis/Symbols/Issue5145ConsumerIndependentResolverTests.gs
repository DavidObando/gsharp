// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// Tests the consumer-independent ReferenceResolver partition and bounded LRU worker cache (#5145).
open class Issue5145ConsumerIndependentResolverTests : IDisposable {
    private let directory string = Path.Combine(
        AppContext.BaseDirectory,
        "issue5145-resolver-" + Guid.NewGuid().ToString("N")
    )

    init() {
        Directory.CreateDirectory(directory)
    }

    func Dispose() {
        if Directory.Exists(directory) {
            Directory.Delete(directory, recursive: true)
        }
        GC.SuppressFinalize(this)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func SharedState_IsolatesFriendAndNonFriendVisibilityAndSemanticAggregates_InBothOrders(mode MetadataModelMode) {
        using let _mode = MetadataModel.Override(mode)
        let libPath = EmitCSharpLibrary(Path.Combine(directory, "FriendTarget.dll"), "FriendTarget", `
using System.Runtime.CompilerServices;
[assembly: InternalsVisibleTo("FriendConsumer")]
namespace TargetNs {
    internal class SecretType {
        public static int Value() => 77;
    }
    public record SharedRecord(int PublicVal) {
        internal int SecretMember => PublicVal + 1;
    }
    internal record InternalRecord(int Code);
}
`)
        let refs = RuntimeReferences().Append(libPath).ToArray()

        // Order 1: Friend -> NonFriend
        {
            using let cache = WorkerReferenceResolverCache()
            var friendState object? = nil
            var nonFriendState object? = nil
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                friendState = friendResolver.BorrowedStateIdentity
                Assert.True(friendResolver.IsBorrowedWorkerView)
                Assert.True(friendResolver.TryResolveType("TargetNs.SecretType", out var secretType))
                Assert.NotNull(secretType)
                Assert.True(friendResolver.TryResolveType("TargetNs.SharedRecord", out var sharedType))
                Assert.True(
                    ImportedTypeSymbol.TryCreateSemanticAggregate(
                        sharedType,
                        friendResolver,
                        out var friendAgg,
                        "FriendConsumer",
                        hasExplicitConsumerAssemblyName: true
                    )
                )
                Assert.NotNull(friendAgg)
                Assert.Contains(friendAgg.Properties, (p PropertySymbol) -> p.Name == "SecretMember")
            }
            {
                using let nonFriendResolver = cache.Acquire(refs)
                nonFriendResolver.CurrentAssemblyName = "StrangerConsumer"
                nonFriendState = nonFriendResolver.BorrowedStateIdentity
                Assert.Same(friendState, nonFriendState)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.Equal(int64(1), cache.MissCount)
                Assert.False(nonFriendResolver.TryResolveType("TargetNs.SecretType", out _))
                Assert.True(nonFriendResolver.TryResolveType("TargetNs.SharedRecord", out var sharedType))
                Assert.True(
                    ImportedTypeSymbol.TryCreateSemanticAggregate(
                        sharedType,
                        nonFriendResolver,
                        out var strangerAgg,
                        "StrangerConsumer",
                        hasExplicitConsumerAssemblyName: true
                    )
                )
                Assert.NotNull(strangerAgg)
                Assert.DoesNotContain(strangerAgg.Properties, (p PropertySymbol) -> p.Name == "SecretMember")
            }
        }

        // Order 2: NonFriend -> Friend
        {
            using let cache = WorkerReferenceResolverCache()
            var nonFriendState object? = nil
            {
                using let nonFriendResolver = cache.Acquire(refs)
                nonFriendResolver.CurrentAssemblyName = "StrangerConsumer"
                nonFriendState = nonFriendResolver.BorrowedStateIdentity
                Assert.False(nonFriendResolver.TryResolveType("TargetNs.SecretType", out _))
                Assert.True(nonFriendResolver.TryResolveType("TargetNs.SharedRecord", out var sharedType))
                Assert.True(
                    ImportedTypeSymbol.TryCreateSemanticAggregate(
                        sharedType,
                        nonFriendResolver,
                        out var strangerAgg,
                        "StrangerConsumer",
                        hasExplicitConsumerAssemblyName: true
                    )
                )
                Assert.DoesNotContain(strangerAgg.Properties, (p PropertySymbol) -> p.Name == "SecretMember")
            }
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                Assert.Same(nonFriendState, friendResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.True(friendResolver.TryResolveType("TargetNs.SecretType", out var secretType))
                Assert.NotNull(secretType)
                Assert.True(friendResolver.TryResolveType("TargetNs.SharedRecord", out var sharedType))
                Assert.True(
                    ImportedTypeSymbol.TryCreateSemanticAggregate(
                        sharedType,
                        friendResolver,
                        out var friendAgg,
                        "FriendConsumer",
                        hasExplicitConsumerAssemblyName: true
                    )
                )
                Assert.Contains(friendAgg.Properties, (p PropertySymbol) -> p.Name == "SecretMember")
            }
        }
    }

    @Fact
    func CacheKey_InvalidatesOnInPlaceEqualLengthSameMtimeOverwrite() {
        let libPath = EmitCSharpLibrary(
            Path.Combine(directory, "MutatedLib.dll"),
            "MutatedLib",
            "namespace MutNs { public static class TypeAAAA { public static int V() => 1; } }"
        )
        let originalLength = FileInfo(libPath).Length
        let originalMtime = File.GetLastWriteTimeUtc(libPath)
        let refs = RuntimeReferences().Append(libPath).ToArray()

        using let cache = WorkerReferenceResolverCache()
        var firstState object? = nil
        {
            using let first = cache.Acquire(refs)
            firstState = first.BorrowedStateIdentity
            Assert.True(first.TryResolveType("MutNs.TypeAAAA", out _))
            Assert.False(first.TryResolveType("MutNs.TypeBBBB", out _))
        }
        {
            using let second = cache.Acquire(refs)
            Assert.Same(firstState, second.BorrowedStateIdentity)
            Assert.Equal(int64(1), cache.HitCount)
        }

        // Overwrite with an equal-length assembly and restore the exact same last-write timestamp.
        let replacementPath = EmitCSharpLibrary(
            Path.Combine(directory, "MutatedLib.v2.dll"),
            "MutatedLib",
            "namespace MutNs { public static class TypeBBBB { public static int V() => 2; } }"
        )
        let replacementBytes = File.ReadAllBytes(replacementPath)
        Assert.Equal(originalLength, int64(replacementBytes.Length))
        File.WriteAllBytes(libPath, replacementBytes)
        File.SetLastWriteTimeUtc(libPath, originalMtime)
        Assert.Equal(originalLength, FileInfo(libPath).Length)
        Assert.Equal(originalMtime, File.GetLastWriteTimeUtc(libPath))

        {
            using let afterOverwrite = cache.Acquire(refs)
            Assert.NotSame(firstState, afterOverwrite.BorrowedStateIdentity)
            Assert.Equal(int64(2), cache.MissCount)
            Assert.False(afterOverwrite.TryResolveType("MutNs.TypeAAAA", out _))
            Assert.True(afterOverwrite.TryResolveType("MutNs.TypeBBBB", out _))
        }
    }

    @Fact
    func CacheKey_DistinguishesSameAssemblyNameAtDifferentPathsAndDifferentOrder() {
        let dirA = Path.Combine(directory, "a")
        let dirB = Path.Combine(directory, "b")
        Directory.CreateDirectory(dirA)
        Directory.CreateDirectory(dirB)
        let libA = EmitCSharpLibrary(
            Path.Combine(dirA, "SameName.dll"),
            "SameName",
            "namespace SharedNs { public class FromA {} public class SharedType { public static int Which() => 1; } }"
        )
        let libB = EmitCSharpLibrary(
            Path.Combine(dirB, "SameName.dll"),
            "SameName",
            "namespace SharedNs { public class FromB {} public class SharedType { public static int Which() => 2; } }"
        )
        let runtime = RuntimeReferences()
        let refsA = runtime.Append(libA).ToArray()
        let refsB = runtime.Append(libB).ToArray()
        let refsAB = runtime.Append(libA).Append(libB).ToArray()
        let refsBA = runtime.Append(libB).Append(libA).ToArray()

        using let cache = WorkerReferenceResolverCache(maxEntries: 4)
        var stateA object? = nil
        var stateB object? = nil
        {
            using let rA = cache.Acquire(refsA)
            stateA = rA.BorrowedStateIdentity
            Assert.True(rA.TryResolveType("SharedNs.FromA", out _))
            Assert.False(rA.TryResolveType("SharedNs.FromB", out _))
        }
        {
            using let rB = cache.Acquire(refsB)
            stateB = rB.BorrowedStateIdentity
            Assert.NotSame(stateA, stateB)
            Assert.False(rB.TryResolveType("SharedNs.FromA", out _))
            Assert.True(rB.TryResolveType("SharedNs.FromB", out _))
        }
        {
            using let rAB = cache.Acquire(refsAB)
            using let rBA = cache.Acquire(refsBA)
            Assert.NotSame(rAB.BorrowedStateIdentity, rBA.BorrowedStateIdentity)
        }
        Assert.Equal(4, cache.EntryCount)
    }

    @Fact
    func LruCache_EvictsLeastRecentlyUsedAndDefersDisposalWhileBorrowed() {
        let lib1 = EmitCSharpLibrary(Path.Combine(directory, "L1.dll"), "L1", "namespace N1 { public class C1 {} }")
        let lib2 = EmitCSharpLibrary(Path.Combine(directory, "L2.dll"), "L2", "namespace N2 { public class C2 {} }")
        let lib3 = EmitCSharpLibrary(Path.Combine(directory, "L3.dll"), "L3", "namespace N3 { public class C3 {} }")
        let runtime = RuntimeReferences()
        let refs1 = runtime.Append(lib1).ToArray()
        let refs2 = runtime.Append(lib2).ToArray()
        let refs3 = runtime.Append(lib3).ToArray()

        using let cache = WorkerReferenceResolverCache(maxEntries: 2)
        var state1 object? = nil
        {
            using let r1 = cache.Acquire(refs1)
            state1 = r1.BorrowedStateIdentity
        }
        // Keep r2 borrowed while triggering its eviction.
        let r2 = cache.Acquire(refs2)
        let state2 = cast[ConsumerIndependentReferenceState](r2.BorrowedStateIdentity!!)
        // Touch refs1 so refs2 becomes LRU.
        {
            using let r1Hit = cache.Acquire(refs1)
            Assert.Same(state1, r1Hit.BorrowedStateIdentity)
        }
        {
            using let r3 = cache.Acquire(refs3)
            Assert.Equal(2, cache.EntryCount)
            Assert.Equal(int64(1), cache.EvictionCount)
            // r2 is still borrowed, so its MetadataLoadContext must not be disposed yet.
            Assert.False(state2.IsDisposed)
            Assert.True(r2.TryResolveType("N2.C2", out _))
        }
        // Disposing the last borrower disposes the evicted state immediately.
        r2.Dispose()
        Assert.True(state2.IsDisposed)

        // refs1 must still be hot in the cache.
        {
            using let r1StillHot = cache.Acquire(refs1)
            Assert.Same(state1, r1StillHot.BorrowedStateIdentity)
            Assert.Equal(int64(2), cache.HitCount)
        }
    }

    @Fact
    func NegativeUserIdentifierMisses_StayPerRequestAndDoNotAccumulateInSharedState() {
        let lib = EmitCSharpLibrary(
            Path.Combine(directory, "NegProbe.dll"),
            "NegProbe",
            "namespace NegNs { public class Existing {} }"
        )
        let refs = RuntimeReferences().Append(lib).ToArray()
        using let cache = WorkerReferenceResolverCache()
        var sharedState ConsumerIndependentReferenceState? = nil
        {
            using let first = cache.Acquire(refs)
            let state = cast[ConsumerIndependentReferenceState](first.BorrowedStateIdentity!!)
            sharedState = state
            Assert.True(first.TryResolveType("NegNs.Existing", out _))
            let positiveCountBefore = state.PositiveResolveCache.Count
            for var i = 0; i < 500; i++ {
                Assert.False(first.TryResolveType("NegNs.MissingType_$i", out _))
            }
            Assert.Equal(positiveCountBefore, state.PositiveResolveCache.Count)
        }
        let verifiedState = sharedState
        Assert.False(verifiedState.IsDisposed)
        Assert.DoesNotContain(
            verifiedState.PositiveResolveCache.Keys,
            (key string) -> key.Contains("MissingType_", StringComparison.Ordinal)
        )
    }

    @Fact
    func Utf8LiteralHelperCache_IsRequestLocalAcrossConsumers_InBothOrders() {
        let shadowLib = EmitCSharpLibrary(Path.Combine(directory, "ShadowRuntimeHelpers.dll"), "ShadowRuntimeHelpers", `
[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendConsumer")]
namespace System.Runtime.CompilerServices {
    internal static class RuntimeHelpers { }
}
`)
        // Put the shadowing assembly BEFORE runtime references so FriendConsumer resolves the
        // internal namesake (lacking CreateSpan) while StrangerConsumer resolves the BCL helper.
        let refs = []string{shadowLib}.Concat(RuntimeReferences()).ToArray()

        // Order 1: Friend -> Stranger
        {
            using let cache = WorkerReferenceResolverCache()
            var state1 object? = nil
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                state1 = friendResolver.BorrowedStateIdentity
                Assert.False(ClrSpanTypes.TryResolveUtf8Literal(friendResolver, out _, out _, out _))
                Assert.Equal(1, friendResolver.Utf8LiteralResolutionCount)
                Assert.False(ClrSpanTypes.TryResolveUtf8Literal(friendResolver, out _, out _, out _))
                Assert.Equal(1, friendResolver.Utf8LiteralResolutionCount)
            }
            {
                using let strangerResolver = cache.Acquire(refs)
                strangerResolver.CurrentAssemblyName = "StrangerConsumer"
                Assert.Same(state1, strangerResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.Equal(0, strangerResolver.Utf8LiteralResolutionCount)
                Assert.True(
                    ClrSpanTypes.TryResolveUtf8Literal(
                        strangerResolver,
                        out var spanType,
                        out var createSpan,
                        out var slice
                    )
                )
                Assert.NotNull(spanType)
                Assert.NotNull(createSpan)
                Assert.NotNull(slice)
                Assert.Equal(1, strangerResolver.Utf8LiteralResolutionCount)
            }
        }

        // Order 2: Stranger -> Friend
        {
            using let cache = WorkerReferenceResolverCache()
            var state2 object? = nil
            {
                using let strangerResolver = cache.Acquire(refs)
                strangerResolver.CurrentAssemblyName = "StrangerConsumer"
                state2 = strangerResolver.BorrowedStateIdentity
                Assert.True(
                    ClrSpanTypes.TryResolveUtf8Literal(
                        strangerResolver,
                        out var spanType,
                        out var createSpan,
                        out var slice
                    )
                )
                Assert.NotNull(spanType)
                Assert.NotNull(createSpan)
                Assert.NotNull(slice)
                Assert.Equal(1, strangerResolver.Utf8LiteralResolutionCount)
            }
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                Assert.Same(state2, friendResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.Equal(0, friendResolver.Utf8LiteralResolutionCount)
                Assert.False(ClrSpanTypes.TryResolveUtf8Literal(friendResolver, out _, out _, out _))
                Assert.Equal(1, friendResolver.Utf8LiteralResolutionCount)
            }
        }
    }

    @Fact
    func TargetingPackEffectTrust_InvalidatesWhenListedPackImageIsReplacedOrDeleted_WithExternalReferences() {
        let packRoot = Path.Combine(directory, "pack", "Microsoft.NETCore.App.Ref", "10.0.0")
        let packDataDir = Path.Combine(packRoot, "data")
        let packRefDir = Path.Combine(packRoot, "ref", "net10.0")
        let externalDir = Path.Combine(directory, "external-refs")
        Directory.CreateDirectory(packDataDir)
        Directory.CreateDirectory(packRefDir)
        Directory.CreateDirectory(externalDir)

        let genuineLinqPath = typeof(Enumerable).Assembly.Location
        let packLinqPath = Path.Combine(packRefDir, "System.Linq.dll")
        let externalLinqPath = Path.Combine(externalDir, "System.Linq.dll")
        File.Copy(genuineLinqPath, packLinqPath)
        File.Copy(genuineLinqPath, externalLinqPath)

        File.WriteAllText(
            Path.Combine(packDataDir, "FrameworkList.xml"),
            `<FileList TargetFrameworkIdentifier=".NETCoreApp" TargetFrameworkVersion="10.0">
  <File Type="Managed" AssemblyName="System.Linq" Path="ref/net10.0/System.Linq.dll" />
</FileList>`
        )

        // Supply ONLY the unchanged external copy of System.Linq.dll via /r: (not inside packRoot).
        let externalRefs = RuntimeReferences()
            .Where(
                (p string) -> !string.Equals(Path.GetFileName(p), "System.Linq.dll", StringComparison.OrdinalIgnoreCase)
            )
            .Append(externalLinqPath)
            .ToArray()
        let packs = []string{packRoot}

        using let cache = WorkerReferenceResolverCache()
        var initialState object? = nil
        {
            using let first = cache.Acquire(externalRefs, packs)
            initialState = first.BorrowedStateIdentity
            Assert.True(first.TryResolveType("System.Linq.Enumerable", out var enumType))
            Assert.True(first.IsTrustedEffectAssemblyForResolver(enumType.Assembly))
            Assert.Equal(int64(1), cache.MissCount)
            Assert.Equal(int64(0), cache.HitCount)
        }
        {
            using let second = cache.Acquire(externalRefs, packs)
            Assert.Same(initialState, second.BorrowedStateIdentity)
            Assert.True(second.TryResolveType("System.Linq.Enumerable", out var enumType))
            Assert.True(second.IsTrustedEffectAssemblyForResolver(enumType.Assembly))
            Assert.Equal(int64(1), cache.HitCount)
        }

        // Replace the listed pack image (preserving its mtime) while external /r: and FrameworkList.xml stay unchanged.
        let origMtime = File.GetLastWriteTimeUtc(packLinqPath)
        let replacedPackDll = EmitCSharpLibrary(
            Path.Combine(directory, "ReplacedLinq.dll"),
            "System.Linq",
            "namespace System.Linq { public static class Enumerable { } }"
        )
        File.WriteAllBytes(packLinqPath, File.ReadAllBytes(replacedPackDll))
        File.SetLastWriteTimeUtc(packLinqPath, origMtime)
        {
            using let afterReplace = cache.Acquire(externalRefs, packs)
            Assert.NotSame(initialState, afterReplace.BorrowedStateIdentity)
            Assert.Equal(int64(2), cache.MissCount)
            Assert.True(afterReplace.TryResolveType("System.Linq.Enumerable", out var enumType))
            Assert.False(afterReplace.IsTrustedEffectAssemblyForResolver(enumType.Assembly))
        }

        // Restore the genuine pack image, confirm trust returns, then delete it and confirm invalidation.
        File.Copy(genuineLinqPath, packLinqPath, overwrite: true)
        var restoredState object? = nil
        {
            using let restored = cache.Acquire(externalRefs, packs)
            restoredState = restored.BorrowedStateIdentity
            Assert.True(restored.TryResolveType("System.Linq.Enumerable", out var enumType))
            Assert.True(restored.IsTrustedEffectAssemblyForResolver(enumType.Assembly))
        }
        File.Delete(packLinqPath)
        {
            using let afterDelete = cache.Acquire(externalRefs, packs)
            Assert.NotSame(restoredState, afterDelete.BorrowedStateIdentity)
            Assert.True(afterDelete.TryResolveType("System.Linq.Enumerable", out var enumType))
            Assert.False(afterDelete.IsTrustedEffectAssemblyForResolver(enumType.Assembly))
        }
    }

    @Fact
    func DownlevelTargetClassification_IsRequestLocalAcrossConsumers_InBothOrders() {
        let shadowNetstandard = EmitCSharpLibrary(Path.Combine(directory, "netstandard.dll"), "netstandard", `
[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendConsumer")]
[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(string))]
namespace System {
    internal class Object { }
}
`)
        // Put the shadowing netstandard assembly before runtime references so FriendConsumer resolves
        // System.Object from netstandard (downlevel) while StrangerConsumer resolves the public CoreLib Object.
        let refs = []string{shadowNetstandard}
            .Concat(
                RuntimeReferences().Where(
                    (p string) -> !string.Equals(
                        Path.GetFileName(p),
                        "netstandard.dll",
                        StringComparison.OrdinalIgnoreCase
                    )
                )
            )
            .ToArray()
        let hostOnlyType = typeof(Issue5145ConsumerIndependentResolverTests)

        // Order 1: Friend -> Stranger
        {
            using let cache = WorkerReferenceResolverCache()
            var state1 object? = nil
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                state1 = friendResolver.BorrowedStateIdentity
                Assert.True(friendResolver.TargetsDownlevelFramework())
                Assert.False(friendResolver.TryGetMemberLookupType(hostOnlyType, out _))
            }
            {
                using let strangerResolver = cache.Acquire(refs)
                strangerResolver.CurrentAssemblyName = "StrangerConsumer"
                Assert.Same(state1, strangerResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.False(strangerResolver.TargetsDownlevelFramework())
                Assert.True(strangerResolver.TryGetMemberLookupType(hostOnlyType, out _))
            }
        }

        // Order 2: Stranger -> Friend
        {
            using let cache = WorkerReferenceResolverCache()
            var state2 object? = nil
            {
                using let strangerResolver = cache.Acquire(refs)
                strangerResolver.CurrentAssemblyName = "StrangerConsumer"
                state2 = strangerResolver.BorrowedStateIdentity
                Assert.False(strangerResolver.TargetsDownlevelFramework())
                Assert.True(strangerResolver.TryGetMemberLookupType(hostOnlyType, out _))
            }
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                Assert.Same(state2, friendResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.True(friendResolver.TargetsDownlevelFramework())
                Assert.False(friendResolver.TryGetMemberLookupType(hostOnlyType, out _))
            }
        }
    }

    @Fact
    func MapBackingTypeProjectionAndCaching_MatchStandaloneAcrossConsumers_InBothOrders() {
        using let _mode = MetadataModel.Override(MetadataModelMode.Mlc)
        let shadowDict = EmitCSharpLibrary(Path.Combine(directory, "ShadowDictionary.dll"), "ShadowDictionary", `
[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendConsumer")]
namespace ShadowTypes {
    public class ImportedItem { }
}
namespace System.Collections.Generic {
    internal class Dictionary<TKey, TValue> {
        public int Count => 0;
        public TValue this[TKey key] { get => default!; set { } }
        public bool ContainsKey(TKey key) => false;
        public bool TryGetValue(TKey key, out TValue value) { value = default!; return false; }
    }
}
`)
        let refs = []string{shadowDict}.Concat(RuntimeReferences()).ToArray()

        // Capture standalone ground truth for both consumers.
        var standaloneFriendAsm string? = nil
        var standaloneStrangerAsm string? = nil
        {
            using let standaloneFriend = ReferenceResolver.WithReferences(refs)
            standaloneFriend.CurrentAssemblyName = "FriendConsumer"
            Assert.True(standaloneFriend.TryResolveType("ShadowTypes.ImportedItem", out var itemType))
            let itemSym = ImportedTypeSymbol.GetWithoutNullability(itemType, NullabilityFreeReason.TypeStructure)
            let mapSym = MapTypeSymbol.Get(TypeSymbol.String, itemSym)
            Assert.NotNull(mapSym.ClrType)
            standaloneFriendAsm = mapSym.ClrType!!.Assembly.GetName().Name
            Assert.Equal("ShadowDictionary", standaloneFriendAsm)
        }
        {
            using let standaloneStranger = ReferenceResolver.WithReferences(refs)
            standaloneStranger.CurrentAssemblyName = "StrangerConsumer"
            Assert.True(standaloneStranger.TryResolveType("ShadowTypes.ImportedItem", out var itemType))
            let itemSym = ImportedTypeSymbol.GetWithoutNullability(itemType, NullabilityFreeReason.TypeStructure)
            let mapSym = MapTypeSymbol.Get(TypeSymbol.String, itemSym)
            Assert.NotNull(mapSym.ClrType)
            standaloneStrangerAsm = mapSym.ClrType!!.Assembly.GetName().Name
            Assert.NotEqual("ShadowDictionary", standaloneStrangerAsm)
        }

        // Order 1: Friend -> Stranger (keep first map, tuple, and function symbols strongly rooted
        // across requests so no GC can hide cache bleed).
        {
            using let cache = WorkerReferenceResolverCache()
            var state1 object? = nil
            var friendMap MapTypeSymbol? = nil
            var friendListMap MapTypeSymbol? = nil
            var friendTuple TupleTypeSymbol? = nil
            var friendFunc FunctionTypeSymbol? = nil
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                state1 = friendResolver.BorrowedStateIdentity
                Assert.True(friendResolver.TryResolveType("ShadowTypes.ImportedItem", out var itemType))
                Assert.True(friendResolver.TryResolveType("System.Collections.Generic.List`1", out var listDef))
                let itemSym = ImportedTypeSymbol.GetWithoutNullability(itemType, NullabilityFreeReason.TypeStructure)
                let listItemSym = ImportedTypeSymbol.GetConstructed(
                    listDef.MakeGenericType(itemType),
                    listDef,
                    ImmutableArray.Create[TypeSymbol](itemSym)
                )
                let resolved = MapTypeSymbol.Get(TypeSymbol.String, itemSym)
                Assert.Same(resolved, MapTypeSymbol.Get(TypeSymbol.String, itemSym))
                Assert.NotNull(resolved.ClrType)
                Assert.Equal(standaloneFriendAsm, resolved.ClrType!!.Assembly.GetName().Name)
                let resolvedListMap = MapTypeSymbol.Get(TypeSymbol.String, listItemSym)
                Assert.NotNull(resolvedListMap.ClrType)
                Assert.Equal(standaloneFriendAsm, resolvedListMap.ClrType!!.Assembly.GetName().Name)
                let resolvedTuple = TupleTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](resolvedListMap, TypeSymbol.Int32)
                )
                Assert.Same(
                    resolvedTuple,
                    TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](resolvedListMap, TypeSymbol.Int32))
                )
                let resolvedFunc = FunctionTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](resolvedListMap),
                    TypeSymbol.Int32
                )
                Assert.Same(
                    resolvedFunc,
                    FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](resolvedListMap), TypeSymbol.Int32)
                )
                friendMap = resolved
                friendListMap = resolvedListMap
                friendTuple = resolvedTuple
                friendFunc = resolvedFunc
            }
            {
                using let strangerResolver = cache.Acquire(refs)
                strangerResolver.CurrentAssemblyName = "StrangerConsumer"
                Assert.Same(state1, strangerResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.True(strangerResolver.TryResolveType("ShadowTypes.ImportedItem", out var itemType))
                Assert.True(strangerResolver.TryResolveType("System.Collections.Generic.List`1", out var listDef))
                let itemSym = ImportedTypeSymbol.GetWithoutNullability(itemType, NullabilityFreeReason.TypeStructure)
                let listItemSym = ImportedTypeSymbol.GetConstructed(
                    listDef.MakeGenericType(itemType),
                    listDef,
                    ImmutableArray.Create[TypeSymbol](itemSym)
                )
                let strangerMap = MapTypeSymbol.Get(TypeSymbol.String, itemSym)
                Assert.NotSame(friendMap, strangerMap)
                Assert.NotNull(strangerMap.ClrType)
                Assert.Equal(standaloneStrangerAsm, strangerMap.ClrType!!.Assembly.GetName().Name)
                let strangerListMap = MapTypeSymbol.Get(TypeSymbol.String, listItemSym)
                Assert.NotSame(friendListMap, strangerListMap)
                Assert.NotNull(strangerListMap.ClrType)
                Assert.Equal(standaloneStrangerAsm, strangerListMap.ClrType!!.Assembly.GetName().Name)
                let strangerTuple = TupleTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](strangerListMap, TypeSymbol.Int32)
                )
                Assert.NotSame(friendTuple, strangerTuple)
                let tupleElemMap = Assert.IsType[MapTypeSymbol](strangerTuple.ElementTypes[0])
                Assert.Equal(standaloneStrangerAsm, tupleElemMap.ClrType!!.Assembly.GetName().Name)
                let strangerFunc = FunctionTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](strangerListMap),
                    TypeSymbol.Int32
                )
                Assert.NotSame(friendFunc, strangerFunc)
                let funcParamMap = Assert.IsType[MapTypeSymbol](strangerFunc.ParameterTypes[0])
                Assert.Equal(standaloneStrangerAsm, funcParamMap.ClrType!!.Assembly.GetName().Name)
            }
            GC.KeepAlive(friendMap)
            GC.KeepAlive(friendListMap)
            GC.KeepAlive(friendTuple)
            GC.KeepAlive(friendFunc)
        }

        // Order 2: Stranger -> Friend (keep first map, tuple, and function symbols strongly rooted
        // across requests so no GC can hide cache bleed).
        {
            using let cache = WorkerReferenceResolverCache()
            var state2 object? = nil
            var strangerMap MapTypeSymbol? = nil
            var strangerListMap MapTypeSymbol? = nil
            var strangerTuple TupleTypeSymbol? = nil
            var strangerFunc FunctionTypeSymbol? = nil
            {
                using let strangerResolver = cache.Acquire(refs)
                strangerResolver.CurrentAssemblyName = "StrangerConsumer"
                state2 = strangerResolver.BorrowedStateIdentity
                Assert.True(strangerResolver.TryResolveType("ShadowTypes.ImportedItem", out var itemType))
                Assert.True(strangerResolver.TryResolveType("System.Collections.Generic.List`1", out var listDef))
                let itemSym = ImportedTypeSymbol.GetWithoutNullability(itemType, NullabilityFreeReason.TypeStructure)
                let listItemSym = ImportedTypeSymbol.GetConstructed(
                    listDef.MakeGenericType(itemType),
                    listDef,
                    ImmutableArray.Create[TypeSymbol](itemSym)
                )
                let resolved = MapTypeSymbol.Get(TypeSymbol.String, itemSym)
                Assert.Same(resolved, MapTypeSymbol.Get(TypeSymbol.String, itemSym))
                Assert.NotNull(resolved.ClrType)
                Assert.Equal(standaloneStrangerAsm, resolved.ClrType!!.Assembly.GetName().Name)
                let resolvedListMap = MapTypeSymbol.Get(TypeSymbol.String, listItemSym)
                Assert.NotNull(resolvedListMap.ClrType)
                Assert.Equal(standaloneStrangerAsm, resolvedListMap.ClrType!!.Assembly.GetName().Name)
                let resolvedTuple = TupleTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](resolvedListMap, TypeSymbol.Int32)
                )
                let resolvedFunc = FunctionTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](resolvedListMap),
                    TypeSymbol.Int32
                )
                strangerMap = resolved
                strangerListMap = resolvedListMap
                strangerTuple = resolvedTuple
                strangerFunc = resolvedFunc
            }
            {
                using let friendResolver = cache.Acquire(refs)
                friendResolver.CurrentAssemblyName = "FriendConsumer"
                Assert.Same(state2, friendResolver.BorrowedStateIdentity)
                Assert.Equal(int64(1), cache.HitCount)
                Assert.True(friendResolver.TryResolveType("ShadowTypes.ImportedItem", out var itemType))
                Assert.True(friendResolver.TryResolveType("System.Collections.Generic.List`1", out var listDef))
                let itemSym = ImportedTypeSymbol.GetWithoutNullability(itemType, NullabilityFreeReason.TypeStructure)
                let listItemSym = ImportedTypeSymbol.GetConstructed(
                    listDef.MakeGenericType(itemType),
                    listDef,
                    ImmutableArray.Create[TypeSymbol](itemSym)
                )
                let friendMap = MapTypeSymbol.Get(TypeSymbol.String, itemSym)
                Assert.NotSame(strangerMap, friendMap)
                Assert.NotNull(friendMap.ClrType)
                Assert.Equal(standaloneFriendAsm, friendMap.ClrType!!.Assembly.GetName().Name)
                let friendListMap = MapTypeSymbol.Get(TypeSymbol.String, listItemSym)
                Assert.NotSame(strangerListMap, friendListMap)
                Assert.NotNull(friendListMap.ClrType)
                Assert.Equal(standaloneFriendAsm, friendListMap.ClrType!!.Assembly.GetName().Name)
                let friendTuple = TupleTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](friendListMap, TypeSymbol.Int32)
                )
                Assert.NotSame(strangerTuple, friendTuple)
                let tupleElemMap = Assert.IsType[MapTypeSymbol](friendTuple.ElementTypes[0])
                Assert.Equal(standaloneFriendAsm, tupleElemMap.ClrType!!.Assembly.GetName().Name)
                let friendFunc = FunctionTypeSymbol.Get(
                    ImmutableArray.Create[TypeSymbol](friendListMap),
                    TypeSymbol.Int32
                )
                Assert.NotSame(strangerFunc, friendFunc)
                let funcParamMap = Assert.IsType[MapTypeSymbol](friendFunc.ParameterTypes[0])
                Assert.Equal(standaloneFriendAsm, funcParamMap.ClrType!!.Assembly.GetName().Name)
            }
            GC.KeepAlive(strangerMap)
            GC.KeepAlive(strangerListMap)
            GC.KeepAlive(strangerTuple)
            GC.KeepAlive(strangerFunc)
        }
    }

    shared {
        private func RuntimeReferences() []string {
            let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)
            let paths = ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Where(
                    (path string) -> string.Equals(
                        Path.GetDirectoryName(path),
                        runtime,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                .ToArray()
            Assert.NotEmpty(paths)
            return paths
        }

        private func EmitCSharpLibrary(outputPath string, assemblyName string, source string) string {
            let references = RuntimeReferences()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, deterministic: true)
            )
            using let stream = File.Create(outputPath)
            let result = compilation.Emit(stream)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return outputPath
        }
    }
}
