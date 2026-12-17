// <copyright file="ReferenceResolver.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Buffers
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Runtime.ExceptionServices
import System.Runtime.InteropServices
import System.Runtime.Loader
import System.Security.Cryptography
import System.Threading
import System.Threading.Tasks
import System.Text
import System.Text.Json
import System.Xml.Linq
import SystemObject = System.Object

/// Resolves imported types by name across a configurable set of referenced
/// assemblies.
/// @remarks This is the seam that `import` statements use to find CLR types, and
/// the source of well-known primitive types (`System.Object`,
/// `System.String`) consumed by the emitter when materialising type
/// references.
///
/// Ownership and lifetime (#6275): the caller that invokes (cref:WithReferences),
/// (cref:WithTargetingPackReferences), (cref:ForReferencePack),
/// (cref:WithRuntimeReferences), or (cref:Default(string)) owns the returned
/// resolver and its underlying (cref:MetadataLoadContext) or collectible
/// (cref:AssemblyLoadContext).
/// Share one resolver across compilations that use the same reference set, and
/// call (cref:Dispose) when all compilations using it finish. Alternatively, pass
/// `ownsReferences: true` to a (cref:Compilation.Compilation) constructor so
/// disposing that compilation disposes the resolver.
///
/// Concurrency contract (#6273, ADR-0223 D5): read-only lookups on a live
/// resolver are safe for concurrent use across threads and across multiple
/// (cref:Compilation.Compilation) instances, including compilations with
/// distinct (cref:Compilation.Compilation.AssemblyName) values. Do not mutate
/// (cref:CurrentAssemblyName), call (cref:TryUseMetadataIndex), or call
/// (cref:Dispose) while any compilation uses the resolver.
class ReferenceResolver : IDisposable {
    private let borrowedState ConsumerIndependentReferenceState?
    private let assemblies ImmutableArray[Assembly]
    private let ownAssemblies ImmutableHashSet[Assembly]
    private let ownAssemblySimpleNames ImmutableHashSet[string]
    private let metadataContext MetadataLoadContext?
    // ADR-0209 PR 1: the handle-backed reference set, built beside the MetadataLoadContext
    // when GSHARP_METADATA_MODEL is `handles` or `compare`. No binder code reads it yet.
    private var imageSet ReferenceImageSet?
    private let runtimeContext AssemblyLoadContext?
    private let missingTransitiveReferences ImmutableArray[string]
    private let hostFallbackAssemblyNames ImmutableHashSet[string]
    private let explicitReferenceAssemblies ImmutableHashSet[Assembly]
    private let conflictingExplicitReferenceNames ImmutableHashSet[string]
    private let targetingPackPolicy TargetingPackEffectImages?
    internal sealed class ResolvedTypeEntry {
        internal let Type Type?
        internal let IsPubliclyVisible bool

        internal init(type Type?, isPubliclyVisible bool) {
            Type = type
            IsPubliclyVisible = isPubliclyVisible
        }
    }

    // Issue #5144 / #5145: when backed by borrowedState, resolveCache references the shared
    // positive-only cache while negativeResolveCache stays per-request so speculative user
    // identifier misses never accumulate across worker requests.
    private let resolveCache ConcurrentDictionary[string, ResolvedTypeEntry]
    private let negativeResolveCache ConcurrentDictionary[string, bool] = ConcurrentDictionary[string, bool]()
    private let visibleResolveCache ConcurrentDictionary[ScopedResolveKey, Type] = ConcurrentDictionary[
        ScopedResolveKey,
        Type
    ]()
    internal let MissingHierarchyCache ConcurrentDictionary[Type, MissingAssemblyReferenceInfo?]

    private data struct SemanticAggregateKey(Type Type, ConsumerAssemblyName string) : IEquatable[
        SemanticAggregateKey
    ] { }

    private data struct ScopedResolveKey(ConsumerAssemblyName string, FullName string) : IEquatable[
        ScopedResolveKey
    ] { }

    // Issue #2263 / #2269 / #6070: resolver-scoped cache of imported data-type
    // semantic aggregates (see ImportedTypeSymbol.TryCreateSemanticAggregate).
    // Must remain an instance field so the cached StructSymbol graphs tie their
    // lifetime to this resolver's MetadataLoadContext, and must key by both Type
    // and consumer assembly name so concurrent compilations with different
    // AssemblyName values do not share InternalsVisibleTo visibility results.
    private let semanticAggregateCache ConcurrentDictionary[SemanticAggregateKey, StructSymbol] =
    ConcurrentDictionary[SemanticAggregateKey, StructSymbol]()

    // Resolver-scoped cache of C# 14/15 extension-block metadata per holder type (#6335).
    private let extensionBlockMembersCache ConcurrentDictionary[Type, ImportedExtensionBlockMembers]

    /// Returns cached C# 14/15 extension-block members for [`holderType`](paramref) (#6335).
    /// Entries tie their lifetime to this resolver and keep deterministic metadata order.
    internal func GetExtensionBlockMembers(holderType Type) ImportedExtensionBlockMembers ->
    extensionBlockMembersCache.GetOrAdd(holderType, ImportedExtensionBlockMetadata.Read)

    // Issue #854: a lazily-built, full-name -> Type index over every assembly in
    // `assemblies`. The previous TryResolveType implementation scanned all
    // references on every cache miss (Assembly.GetType per assembly), which on a
    // project with a large reference closure — e.g. the Oahu test project pulls
    // in the Microsoft.AspNetCore.App framework reference for 352 assemblies —
    // costs ~1.9ms per *miss*. The binder issues tens of thousands of distinct
    // speculative probes (one candidate per declared import for every accessor
    // expression), so the cumulative scan cost dominated build time (~80s of a
    // ~83s compile). Building this index once (top-level + nested type
    // definitions plus exported type forwarders) is ~150ms for that reference
    // set and turns every subsequent resolution into an O(1) dictionary lookup.
    //
    // First-writer-wins mirrors the old scan, which returned the first assembly
    // in `assemblies` order that declared the requested name. The index is keyed
    // by Type.FullName, which uses '+' for nested types and the `arity backtick
    // suffix for open generics — exactly the spellings Assembly.GetType accepts
    // and the binder already constructs (e.g. "Ns.Type`1").
    private let typeNameIndex Lazy[ReferenceTypeNameIndex]

    private let emittedTypeNameIndex Lazy[Dictionary[string, string]]
    private let namespaceIndex Lazy[ImmutableHashSet[string]]

    // Group metadata names once, using the warm keyset when present. Resolve
    // only the matching arities at query time so visibility and type forwarding
    // remain governed by TryResolveType without forcing the cold type index.
    private let arityInsensitiveTypeNames Lazy[Dictionary[string, ImmutableArray[string]]]

    // ADR-0107 (cold-start cache): an optional, externally-supplied
    // full-name -> declaring-assembly-index map that stands in for the names in
    // `typeNameIndex` below. When set (via TryUseMetadataIndex), TryResolveType
    // consults this map instead of reading the names from the reference images.
    // Its keyset is the set of names ExportMetadataIndex produced from the same
    // reference set, which TryUseMetadataIndex checks by assembly identity and
    // content fingerprint. Null when no index was adopted, where the names come
    // from `typeNameIndex`.
    private var warmNameIndex Dictionary[string, int32]?
    private var utf8LiteralMembers ClrSpanTypes.Utf8LiteralMembers?
    private var utf8LiteralResolutionCount int32
    private var disposed int32

    internal prop Utf8LiteralResolutionCount int32 -> Volatile.Read(&utf8LiteralResolutionCount)

    internal prop IsBorrowedWorkerView bool -> borrowedState != nil

    internal prop BorrowedStateIdentity object? -> borrowedState

    internal func GetOrResolveUtf8LiteralMembers(
        factory(ReferenceResolver) -> ClrSpanTypes.Utf8LiteralMembers
    ) ClrSpanTypes
        .Utf8LiteralMembers {
        // ResolveUtf8LiteralCore resolves RuntimeHelpers with CurrentAssemblyName, so an internal
        // namesake granting InternalsVisibleTo to one consumer can change the resolved helper.
        // Keep the cache and counter strictly request-local (#5145).
        let existing = Volatile.Read(&utf8LiteralMembers)
        if existing != nil {
            return existing
        }
        let resolved = factory(this)
        let prior = Interlocked.CompareExchange(&utf8LiteralMembers, resolved, nil)
        if prior == nil {
            Interlocked.Increment(&utf8LiteralResolutionCount)
            return resolved
        }
        return prior
    }

    internal func HasConflictingExplicitReference(simpleName string) bool ->
    conflictingExplicitReferenceNames.Contains(simpleName)

    /// Evaluates framework effect trust under this resolver's explicit targeting-pack policy when
    /// one is configured. Never re-reads `Assembly.Location` from disk: assemblies without a verified
    /// load-time full-PE fingerprint fail closed (ADR-0208, #6371).
    internal func IsTrustedEffectAssemblyForResolver(assembly Assembly) bool {
        if targetingPackPolicy is {} policy {
            let name = assembly.GetName()
            if AssemblyContentFingerprints.TryGetValue(assembly, out var packFingerprint) {
                return policy.Contains(name.FullName, packFingerprint.Value)
            }
            if RuntimeEffectFingerprints.TryGetValue(assembly, out var runtimeFingerprint) {
                return policy.Contains(name.FullName, runtimeFingerprint.Value)
            }
            return false
        }
        return IsTrustedEffectAssembly(assembly)
    }

    /// Immutable metadata snapshot tied either to an exact PE image captured at load/probe time
    /// or directly to the live in-memory CLR metadata blob of a loaded assembly (never re-reading
    /// `Assembly.Location` from disk after load).
    internal class AssemblyMetadataImage {
        internal init(bytes[]uint8, isRawMetadata bool) {
            Bytes = bytes
            IsRawMetadata = isRawMetadata
        }

        internal prop Bytes[]uint8
        internal prop IsRawMetadata bool

        internal func Read[T](read(MetadataReader) -> T) T {
            if IsRawMetadata {
                using let provider = MetadataReaderProvider.FromMetadataImage(
                    ImmutableCollectionsMarshal.AsImmutableArray(Bytes)
                )
                return read(provider.GetMetadataReader())
            }
            using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(Bytes))
            if !pe.HasMetadata {
                throw BadImageFormatException("Assembly image has no CLR metadata.")
            }
            return read(pe.GetMetadataReader())
        }

        internal func ExtractRawMetadataBytes()[]uint8 {
            if IsRawMetadata {
                return Bytes
            }
            using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(Bytes))
            if !pe.HasMetadata {
                throw BadImageFormatException("Assembly image has no CLR metadata.")
            }
            return pe.GetMetadata().GetContent().ToArray()
        }
    }

    /// Resolved forwarder target carrying exact load-context provenance and immutable metadata
    /// so bounded preflight and final type lookup always operate on the same assembly instance.
    internal class ResolvedForwarderTarget {
        private let origin Assembly
        private let loadedAssembly Assembly?
        private let probedPath string?
        private let probeContext DriverReferenceLoadContext?
        private var manifestIdentity AssemblyIdentity?

        internal init(
            identityKey string,
            metadata AssemblyMetadataImage,
            origin Assembly,
            loadedAssembly Assembly?,
            probedPath string?,
            probeContext DriverReferenceLoadContext?
        ) {
            IdentityKey = identityKey
            Metadata = metadata
            this.origin = origin
            this.loadedAssembly = loadedAssembly
            this.probedPath = probedPath
            this.probeContext = probeContext
        }

        internal prop IdentityKey string
        internal prop Metadata AssemblyMetadataImage
        internal prop LoadedAssembly Assembly? -> loadedAssembly

        internal prop ManifestIdentity AssemblyIdentity {
            get {
                if manifestIdentity is {} existing {
                    return existing
                }
                let read = Metadata.Read((reader MetadataReader) -> AssemblyIdentity.FromDefinition(reader))
                manifestIdentity = read
                return read
            }
        }

        internal func ResolveType(fullName string) Type? {
            if loadedAssembly is {} loaded {
                return loaded.GetType(fullName, throwOnError: true)
            }
            if probedPath is {} path && probeContext is {} context {
                let loaded = context.LoadOrGetLoadedReference(path, Metadata.Bytes)
                return loaded.GetType(fullName, throwOnError: true)
            }
            return origin.GetType(fullName, throwOnError: true)
        }
    }

    internal func GetAssemblyIdentityKey(assembly Assembly) string {
        if AssemblyImageLookups.TryGetValue(assembly, out var imageOf) {
            return "mlc:" + RuntimeHelpers.GetHashCode(imageOf).ToString() +
                ":" +
                (assembly.GetName().Name ?? string.Empty).ToUpperInvariant()
        }
        let context = AssemblyLoadContext.GetLoadContext(assembly)
        let contextId = if context != nil {
            RuntimeHelpers.GetHashCode(context).ToString()
        } else {
            "0"
        }
        return "alc:" + contextId + ":" + (assembly.GetName().FullName ?? string.Empty).ToUpperInvariant()
    }

    internal func GetPrimitiveDefiningAssemblyIdentityKey(fullName string) string? {
        let coreAsm Assembly? = if metadataContext is {} mlc {
            mlc.CoreAssembly
        } else {
            typeof(SystemObject).Assembly
        }
        if coreAsm == nil {
            return nil
        }
        if !TryCaptureLoadedAssemblyMetadata(coreAsm, out var initialMetadata) || initialMetadata == nil {
            return nil
        }
        var curMetadata AssemblyMetadataImage = initialMetadata
        var curOrigin = coreAsm
        var curKey = GetAssemblyIdentityKey(coreAsm)
        let visited = HashSet[string](StringComparer.OrdinalIgnoreCase)
        visited.Add(curKey)
        for var hop = 0; hop <= 32; hop++ {
            let (definedHere, forwardTarget) = curMetadata.Read(
                (reader MetadataReader) -> {
                    for handle in reader.TypeDefinitions {
                        let td = reader.GetTypeDefinition(handle)
                        if !td.GetDeclaringType().IsNil {
                            continue
                        }
                        if string.Equals(
                            MetadataTypeNameReader.QualifyEscaped(
                                reader.GetString(td.Namespace),
                                reader.GetString(td.Name)
                            ),
                            fullName,
                            StringComparison.Ordinal
                        ) {
                            return (true, default(AssemblyIdentity?))
                        }
                    }
                    for handle in reader.ExportedTypes {
                        let exported = reader.GetExportedType(handle)
                        if !exported.IsForwarder || exported.Implementation.Kind != HandleKind.AssemblyReference {
                            continue
                        }
                        if string.Equals(
                            MetadataTypeNameReader.QualifyEscaped(
                                reader.GetString(exported.Namespace),
                                reader.GetString(exported.Name)
                            ),
                            fullName,
                            StringComparison.Ordinal
                        ) {
                            return (
                                false,
                                AssemblyIdentity.FromReference(
                                    reader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation))
                                )
                            )
                        }
                    }
                    return (false, default(AssemblyIdentity?))
                }
            )
            if definedHere {
                return curKey
            }
            if forwardTarget is not{} nextTarget {
                return nil
            }
            if !TryResolveForwarderTarget(curOrigin, nextTarget, out var resolved, out _) || resolved == nil {
                return nil
            }
            if !visited.Add(resolved.IdentityKey) {
                return nil
            }
            curKey = resolved.IdentityKey
            curMetadata = resolved.Metadata
            if resolved.LoadedAssembly is {} nextOrigin {
                curOrigin = nextOrigin
            }
        }
        return nil
    }

    internal func TryResolveForwarderTarget(
        origin Assembly,
        targetIdentity AssemblyIdentity,
        @NotNullWhen(true) out resolved ResolvedForwarderTarget?,
        out missingImage bool
    ) bool -> TryResolveForwarderTargetChecked(origin, targetIdentity, out resolved, out missingImage, out _)

    internal func TryResolveForwarderTargetChecked(
        origin Assembly,
        targetIdentity AssemblyIdentity,
        @NotNullWhen(true) out resolved ResolvedForwarderTarget?,
        out missingImage bool,
        out identityRejected bool
    ) bool -> TryResolveForwarderTargetCore(
        origin,
        targetIdentity,
        matchCulture: true,
        matchPublicKeyToken: true,
        out resolved,
        out missingImage,
        out identityRejected
    )

    internal func TryResolveSerializedAssemblyTarget(
        origin Assembly,
        asmInfo System.Reflection.Metadata.AssemblyNameInfo,
        @NotNullWhen(true) out resolved ResolvedForwarderTarget?,
        out resolvedFullIdentity AssemblyIdentity?,
        out missingImage bool,
        out identityRejected bool
    ) bool {
        resolved = nil
        resolvedFullIdentity = nil
        missingImage = false
        identityRejected = false
        let simpleName = asmInfo.Name
        if string.IsNullOrEmpty(simpleName) {
            return false
        }
        let matchCulture = asmInfo.CultureName != nil
        let matchPublicKeyToken = !asmInfo.PublicKeyOrToken.IsDefault
        var resolvedPkt = ImmutableArray[uint8].Empty
        if matchPublicKeyToken {
            var parsedAsm AssemblyName? = nil
            try {
                parsedAsm = asmInfo.ToAssemblyName()
            } catch (Exception) {
                throw BadImageFormatException("invalid serialized assembly name in custom attribute")
            }
            if parsedAsm?.GetPublicKeyToken() is {} tokenBytes && tokenBytes.Length > 0 {
                resolvedPkt = ImmutableArray.Create(tokenBytes)
            }
        }
        let targetIdentity = AssemblyIdentity(
            simpleName,
            asmInfo.Version ?? Version(0, 0, 0, 0),
            asmInfo.CultureName ?? string.Empty,
            resolvedPkt
        )
        if !TryResolveForwarderTargetCore(
            origin,
            targetIdentity,
            matchCulture,
            matchPublicKeyToken,
            out var found,
            out missingImage,
            out identityRejected
        ) ||
            found == nil {
            return false
        }
        resolved = found
        resolvedFullIdentity = found.ManifestIdentity
        return true
    }

    private func TryResolveForwarderTargetCore(
        origin Assembly,
        targetIdentity AssemblyIdentity,
        matchCulture bool,
        matchPublicKeyToken bool,
        @NotNullWhen(true) out resolved ResolvedForwarderTarget?,
        out missingImage bool,
        out identityRejected bool
    ) bool {
        resolved = nil
        missingImage = false
        identityRejected = false
        if AssemblyImageLookups.TryGetValue(origin, out var imageOf) {
            let image = imageOf(targetIdentity.Name)
            if image == nil {
                return false
            }
            var loadedMlc Assembly? = nil
            for candidate in assemblies {
                if AssemblyImageLookups.TryGetValue(candidate, out var candLookup) && object.ReferenceEquals(
                    candLookup,
                    imageOf
                ) &&
                    string.Equals(candidate.GetName().Name, targetIdentity.Name, StringComparison.OrdinalIgnoreCase) {
                    loadedMlc = candidate
                    break
                }
            }
            let manifestName = loadedMlc?.GetName().Name ?? ReadAssemblyIdentityFromBytes(image).Name
            let key = "mlc:" + RuntimeHelpers.GetHashCode(imageOf).ToString() + ":" + manifestName.ToUpperInvariant()
            resolved = ResolvedForwarderTarget(
                key,
                AssemblyMetadataImage(image, isRawMetadata: false),
                origin,
                loadedMlc,
                nil,
                nil
            )
            return true
        }
        let originContext = AssemblyLoadContext.GetLoadContext(origin)
        if IsExternalMetadataLoadContextAssembly(origin) {
            missingImage = true
            return false
        }
        if originContext != nil {
            let inOrigin = SelectLoaderCompatibleAssembly(
                originContext.Assemblies,
                targetIdentity,
                matchCulture,
                matchPublicKeyToken
            )
            if inOrigin != nil {
                if !TryCaptureLoadedAssemblyMetadata(inOrigin, out var originMetadata) {
                    missingImage = true
                    return false
                }
                resolved = ResolvedForwarderTarget(
                    GetAssemblyIdentityKey(inOrigin),
                    originMetadata,
                    origin,
                    inOrigin,
                    nil,
                    nil
                )
                return true
            }
            if HasSameSimpleNameAssembly(originContext.Assemblies, targetIdentity.Name) {
                identityRejected = true
                return false
            }
            if originContext is DriverReferenceLoadContext driverAlc && driverAlc.TryResolveProbeDecision(
                targetIdentity.Name,
                out var probedPath,
                out var hostReused
            ) &&
                probedPath != nil {
                if hostReused != nil {
                    if !IsLoaderCompatibleAssemblyIdentity(
                        hostReused.GetName(),
                        targetIdentity,
                        matchCulture,
                        matchPublicKeyToken
                    ) {
                        identityRejected = true
                        return false
                    }
                    if !TryCaptureLoadedAssemblyMetadata(hostReused, out var reusedMetadata) {
                        missingImage = true
                        return false
                    }
                    resolved = ResolvedForwarderTarget(
                        GetAssemblyIdentityKey(hostReused),
                        reusedMetadata,
                        origin,
                        hostReused,
                        nil,
                        nil
                    )
                    return true
                }
                let bytes = driverAlc.GetOrCaptureProbeBytes(probedPath)
                let probedIdentity = ReadAssemblyIdentityFromBytes(bytes)
                if !IsLoaderCompatibleIdentity(
                    probedIdentity.Name,
                    probedIdentity.Version,
                    probedIdentity.CultureName,
                    probedIdentity.PublicKeyToken.AsSpan(),
                    targetIdentity,
                    matchCulture,
                    matchPublicKeyToken
                ) {
                    identityRejected = true
                    return false
                }
                let key = "probe:" + RuntimeHelpers.GetHashCode(driverAlc).ToString() + ":" + probedPath
                resolved = ResolvedForwarderTarget(
                    key,
                    AssemblyMetadataImage(bytes, isRawMetadata: false),
                    origin,
                    nil,
                    probedPath,
                    driverAlc
                )
                return true
            }
            if !(originContext is DriverReferenceLoadContext) && !object.ReferenceEquals(
                originContext,
                AssemblyLoadContext.Default
            ) {
                let loadedInOrigin = TryLoadFromContext(
                    originContext,
                    targetIdentity,
                    matchCulture,
                    matchPublicKeyToken,
                    out var customRejected
                )
                if loadedInOrigin == nil {
                    identityRejected = customRejected
                    return false
                }
                if !TryCaptureLoadedAssemblyMetadata(loadedInOrigin, out var customMetadata) {
                    missingImage = true
                    return false
                }
                resolved = ResolvedForwarderTarget(
                    GetAssemblyIdentityKey(loadedInOrigin),
                    customMetadata,
                    origin,
                    loadedInOrigin,
                    nil,
                    nil
                )
                return true
            }
        }
        // CoreCLR falls back to AssemblyLoadContext.Default when a custom context does not supply the assembly.
        var inDefault Assembly? = nil
        if !object.ReferenceEquals(originContext, AssemblyLoadContext.Default) {
            inDefault = SelectLoaderCompatibleAssembly(
                AssemblyLoadContext.Default.Assemblies,
                targetIdentity,
                matchCulture,
                matchPublicKeyToken
            )
            if inDefault == nil &&
                HasSameSimpleNameAssembly(AssemblyLoadContext.Default.Assemblies, targetIdentity.Name) {
                identityRejected = true
                return false
            }
        }
        if inDefault == nil {
            inDefault = TryLoadFromContext(
                AssemblyLoadContext.Default,
                targetIdentity,
                matchCulture,
                matchPublicKeyToken,
                out var defaultRejected
            )
            if inDefault == nil && defaultRejected {
                identityRejected = true
                return false
            }
        }
        if inDefault != nil {
            if !TryCaptureLoadedAssemblyMetadata(inDefault, out var defaultMetadata) {
                missingImage = true
                return false
            }
            resolved = ResolvedForwarderTarget(
                GetAssemblyIdentityKey(inDefault),
                defaultMetadata,
                origin,
                inDefault,
                nil,
                nil
            )
            return true
        }
        return false
    }

    private func TryLoadFromContext(
        context AssemblyLoadContext,
        targetIdentity AssemblyIdentity,
        matchCulture bool,
        matchPublicKeyToken bool,
        out identityRejected bool
    ) Assembly? {
        identityRejected = false
        let assemblyName = AssemblyName(targetIdentity.Name)
        if targetIdentity.Version != Version(0, 0, 0, 0) {
            assemblyName.Version = targetIdentity.Version
        }
        if matchCulture {
            assemblyName.CultureName = targetIdentity.CultureName
        }
        if matchPublicKeyToken && !targetIdentity.PublicKeyToken.IsEmpty {
            assemblyName.SetPublicKeyToken(targetIdentity.PublicKeyToken.ToArray())
        }
        try {
            let loaded = context.LoadFromAssemblyName(assemblyName)
            if IsLoaderCompatibleAssemblyIdentity(loaded.GetName(), targetIdentity, matchCulture, matchPublicKeyToken) {
                return loaded
            }
            identityRejected = true
            return nil
        } catch (ex Exception) when ex is FileNotFoundException ||
            ex is FileLoadException ||
            ex is BadImageFormatException {
            return nil
        }
    }

    private func HasSameSimpleNameAssembly(candidates IEnumerable[Assembly], simpleName string) bool {
        for candidate in candidates {
            if string.Equals(candidate.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase) {
                return true
            }
        }
        return false
    }

    private func ReadAssemblyIdentityFromBytes(bytes[]uint8) AssemblyIdentity {
        using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(bytes))
        if !pe.HasMetadata {
            throw BadImageFormatException("Forwarded assembly image has no CLR metadata.")
        }
        let reader = pe.GetMetadataReader()
        if !reader.IsAssembly {
            throw BadImageFormatException("Forwarded assembly image has no assembly manifest.")
        }
        return AssemblyIdentity.FromDefinition(reader)
    }

    private func SelectLoaderCompatibleAssembly(
        candidates IEnumerable[Assembly],
        targetIdentity AssemblyIdentity,
        matchCulture bool = true,
        matchPublicKeyToken bool = true
    ) Assembly? {
        var compatible Assembly? = nil
        for candidate in candidates {
            let candidateName = candidate.GetName()
            if !IsLoaderCompatibleAssemblyIdentity(candidateName, targetIdentity, matchCulture, matchPublicKeyToken) {
                continue
            }
            let actualVersion = candidateName.Version ?? Version(0, 0, 0, 0)
            if actualVersion == targetIdentity.Version {
                return candidate
            }
            compatible ??= candidate
        }
        return compatible
    }

    private func IsLoaderCompatibleAssemblyIdentity(
        actual AssemblyName,
        expected AssemblyIdentity,
        matchCulture bool = true,
        matchPublicKeyToken bool = true
    ) bool -> IsLoaderCompatibleIdentity(
        actual.Name,
        actual.Version,
        actual.CultureName,
        (actual.GetPublicKeyToken() ?? Array.Empty[uint8]()).AsSpan(),
        expected,
        matchCulture,
        matchPublicKeyToken
    )

    private func IsLoaderCompatibleIdentity(
        actualName string?,
        actualVersion Version?,
        actualCulture string?,
        actualPublicKeyToken ReadOnlySpan[uint8],
        expected AssemblyIdentity,
        matchCulture bool = true,
        matchPublicKeyToken bool = true
    ) bool {
        if !string.Equals(actualName, expected.Name, StringComparison.OrdinalIgnoreCase) {
            return false
        }
        let version = actualVersion ?? Version(0, 0, 0, 0)
        if version < expected.Version {
            return false
        }
        if matchCulture {
            let culture = actualCulture ?? string.Empty
            if !string.Equals(culture, expected.CultureName, StringComparison.OrdinalIgnoreCase) {
                return false
            }
        }
        if matchPublicKeyToken && !actualPublicKeyToken.SequenceEqual(expected.PublicKeyToken.AsSpan()) {
            return false
        }
        return true
    }

    /// Gets or sets the simple name of the assembly currently being compiled.
    /// When populated, imported-member lookup may honor
    /// `InternalsVisibleTo` friendship on referenced assemblies.
    prop CurrentAssemblyName string?

    /// Returns the cached imported data-type semantic aggregate for
    /// [`type`](paramref) within this resolver's (compilation's) lifetime,
    /// building it via [`factory`](paramref) on first request. See the
    /// `semanticAggregateCache` field remarks for why this cache is
    /// resolver-scoped rather than a process-wide static (issue #2263 / #2269).
    /// @param type The imported CLR type to build an aggregate for.
    /// @param consumerAssemblyName The simple name of the assembly being compiled, passed to
    /// [`factory`](paramref) so it can honor `InternalsVisibleTo`.
    /// @param factory Builds the aggregate for a cache miss, given the type and consumer name.
    /// @returns The cached or newly built semantic aggregate.
    internal func GetOrAddSemanticAggregate(
        type Type,
        consumerAssemblyName string,
        factory(Type, string) -> StructSymbol
    ) StructSymbol -> semanticAggregateCache
        .GetOrAdd(
        SemanticAggregateKey(type, consumerAssemblyName),
        (key SemanticAggregateKey, build(Type, string) -> StructSymbol) -> build(key.Type, key.ConsumerAssemblyName),
        factory
    )

    private convenience init(assemblies ImmutableArray[Assembly], metadataContext MetadataLoadContext?) {
        init(assemblies, metadataContext, ImmutableArray[string].Empty, nil, nil, nil)
    }

    private init(
        assemblies ImmutableArray[Assembly],
        metadataContext MetadataLoadContext?,
        missingTransitiveReferences ImmutableArray[string],
        runtimeContext AssemblyLoadContext? = nil,
        typeNameIndex Lazy[ReferenceTypeNameIndex]? = nil,
        hostFallbackAssemblyNames ImmutableHashSet[string]? = nil,
        explicitReferenceAssemblies ImmutableHashSet[Assembly]? = nil,
        conflictingExplicitReferenceNames ImmutableHashSet[string]? = nil,
        targetingPackPolicy TargetingPackEffectImages? = nil
    ) {
        this.borrowedState = nil
        this.assemblies = assemblies
        this.ownAssemblies = ImmutableHashSet.CreateRange[Assembly](ReferenceEqualityComparer.Instance, assemblies)
        let simpleNames = ImmutableHashSet.CreateBuilder[string](StringComparer.OrdinalIgnoreCase)
        for asm in assemblies {
            if asm.GetName().Name is {} simpleName && !string.IsNullOrEmpty(simpleName) {
                simpleNames.Add(simpleName)
            }
        }
        this.ownAssemblySimpleNames = simpleNames.ToImmutable()
        this.metadataContext = metadataContext
        this.runtimeContext = runtimeContext
        this.missingTransitiveReferences = missingTransitiveReferences
        this.hostFallbackAssemblyNames = hostFallbackAssemblyNames ?? ImmutableHashSet.Create[string](
            StringComparer.OrdinalIgnoreCase
        )
        this.explicitReferenceAssemblies = explicitReferenceAssemblies ?? ImmutableHashSet.Create[Assembly](
            ReferenceEqualityComparer.Instance
        )
        this.conflictingExplicitReferenceNames = conflictingExplicitReferenceNames ?? ImmutableHashSet.Create[string](
            StringComparer.OrdinalIgnoreCase
        )
        this.targetingPackPolicy = targetingPackPolicy
        this.resolveCache = ConcurrentDictionary[string, ResolvedTypeEntry](Environment.ProcessorCount, 1024)
        this.MissingHierarchyCache = ConcurrentDictionary[Type, MissingAssemblyReferenceInfo?](
            ReferenceEqualityComparer.Instance
        )
        this.extensionBlockMembersCache = ConcurrentDictionary[Type, ImportedExtensionBlockMembers](
            ReferenceEqualityComparer.Instance
        )
        this.typeNameIndex = typeNameIndex ?? CreateTypeNameIndex(assemblies)
        this.namespaceIndex = Lazy[ImmutableHashSet[string]](
            BuildNamespaceIndex,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
        this.arityInsensitiveTypeNames = Lazy[Dictionary[string, ImmutableArray[string]]](
            BuildArityInsensitiveTypeNames,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
        this.emittedTypeNameIndex = Lazy[Dictionary[string, string]](
            () -> BuildEmittedTypeNameIndex(this.CurrentNameIndex()),
            LazyThreadSafetyMode.ExecutionAndPublication
        )
        // Issue #4023: a `map[K, V]` whose key or value is an IMPORTED type
        // must build its backing `Dictionary<K, V>` inside THIS resolver's
        // reflection context — a host `typeof(Dictionary<,>)` closed over a
        // MetadataLoadContext argument answers an unusable
        // `TypeBuilderInstantiation` and the map loses its whole member
        // surface. `MapTypeSymbol` is a process-wide interned symbol with no
        // resolver of its own, so publish the projection here, keyed weakly by
        // each assembly this resolver can name; the map then looks it up by
        // the assembly its imported key or value came from.
        //
        // ONLY a MetadataLoadContext resolver registers. Review feedback on
        // #4034: this constructor also serves `WithRuntimeReferences`, whose
        // `assemblies` include process-lifetime HOST assemblies. A
        // `ConditionalWeakTable` keeps its VALUE alive for as long as its key
        // is, so registering a bound `this.MapClrTypeToReferences` under a key
        // that never dies would root this resolver — and, through it, the
        // collectible `DriverReferenceLoadContext` it holds — forever, so the
        // context could never unload. There is nothing to gain either way: a
        // runtime-loaded type IS a host `RuntimeType`, so `MakeClrType` takes
        // its host fast path and never consults a projector. `metadataContext`
        // is the exact discriminator: `Default()` and `WithRuntimeReferences`
        // both pass it null, and only `WithReferences` supplies one. Every
        // assembly an MLC resolver holds was loaded THROUGH that context —
        // including the BCL host-fallback paths, which `WithReferences` routes
        // through `LoadFromPath(mlc, host)` rather than the host loader — so
        // each key here dies with the context, and the projector value dies
        // with it.
        if metadataContext != nil {
            for assembly in assemblies {
                MapTypeSymbol.RegisterReferenceProjector(assembly, this.MapClrTypeToReferences)
            }
        }
    }

    internal init(borrowedState ConsumerIndependentReferenceState) {
        this.borrowedState = borrowedState
        this.assemblies = borrowedState.Assemblies
        this.ownAssemblies = borrowedState.OwnAssemblies
        this.ownAssemblySimpleNames = borrowedState.OwnAssemblySimpleNames
        this.metadataContext = borrowedState.MetadataContext
        this.imageSet = borrowedState.ImageSet
        this.runtimeContext = nil
        this.missingTransitiveReferences = borrowedState.MissingTransitiveReferences
        this.hostFallbackAssemblyNames = borrowedState.HostFallbackAssemblyNames
        this.explicitReferenceAssemblies = borrowedState.ExplicitReferenceAssemblies
        this.conflictingExplicitReferenceNames = borrowedState.ConflictingExplicitReferenceNames
        this.targetingPackPolicy = borrowedState.TargetingPackPolicy
        this.resolveCache = borrowedState.PositiveResolveCache
        this.MissingHierarchyCache = borrowedState.MissingHierarchyCache
        this.extensionBlockMembersCache = borrowedState.ExtensionBlockMembersCache
        this.typeNameIndex = borrowedState.TypeNameIndex
        this.namespaceIndex = Lazy[ImmutableHashSet[string]](
            BuildNamespaceIndex,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
        this.arityInsensitiveTypeNames = Lazy[Dictionary[string, ImmutableArray[string]]](
            BuildArityInsensitiveTypeNames,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
        this.emittedTypeNameIndex = Lazy[Dictionary[string, string]](
            () -> BuildEmittedTypeNameIndex(this.CurrentNameIndex()),
            LazyThreadSafetyMode.ExecutionAndPublication
        )
    }

    private class NotFoundSentinel { }

    /// ADR-0208, #6365: the effect-trust images of the targeting packs that the build resolved.
    /// @remarks Each pack root must contain `data/FrameworkList.xml`. Only the `Managed` file entries of
    /// each manifest contribute fingerprints: the image at the entry's `Path` inside the same pack, when its
    /// simple name is the entry's `AssemblyName`. Other images in the pack folders do not contribute, also
    /// when another pack lists their name. A pack with an unreadable manifest contributes no trust. The
    /// images are fingerprinted on first use, so a build that asks no effect question reads no pack image.
    internal class TargetingPackEffectImages {
        internal struct CapturedImage {
            internal let ExpectedName string
            internal let Bytes[]uint8
            internal let Sha256 string

            internal init(expectedName string, bytes[]uint8, sha256 string) {
                ExpectedName = expectedName
                Bytes = bytes
                Sha256 = sha256
            }
        }

        internal sealed class CapturedSnapshot {
            internal let CacheKey string
            internal let Images List[CapturedImage]

            internal init(cacheKey string, images List[CapturedImage]) {
                CacheKey = cacheKey
                Images = images
            }
        }

        private let images Lazy[Dictionary[string, HashSet[string]]]

        /// Creates the effect-trust images of [`packRoots`](paramref).
        /// @param packRoots The targeting-pack roots, for example `Microsoft.NETCore.App.Ref/10.0.15`.
        init(packRoots IEnumerable[string]) {
            let roots = packRoots
                .Where((root string) -> !string.IsNullOrWhiteSpace(root))
                .Select(TryGetFullPath)
                .OfType[string]()
                .Distinct(StringComparer.Ordinal)
                .OrderBy((root string) -> root, StringComparer.Ordinal)
                .ToArray()
            images = Lazy[Dictionary[string, HashSet[string]]](
                () -> {
                    let result = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
                    for root in roots {
                        AddListedImages(root, result)
                    }
                    return result
                }
            )
        }

        /// Creates the effect-trust images directly from a pre-captured, TOCTOU-free targeting-pack
        /// snapshot without re-reading manifest or assembly files from disk (#5145).
        internal init(snapshot CapturedSnapshot) {
            let result = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
            for entry in snapshot.Images {
                ReferenceResolver.TryAddTrustedEffectImageHashFromBytes(
                    entry.Bytes,
                    entry.Sha256,
                    entry.ExpectedName,
                    result
                )
            }
            images = Lazy[Dictionary[string, HashSet[string]]](result)
        }

        /// Returns whether a manifest-listed pack image has [`identity`](paramref) and
        /// [`fingerprint`](paramref).
        /// @param identity The full assembly identity.
        /// @param fingerprint The SHA-256 image fingerprint, as upper-case hexadecimal.
        /// @returns `true` when the pack lists an image with that identity and fingerprint.
        func Contains(identity string, fingerprint string) bool ->
        images.Value.TryGetValue(identity, out var hashes) && hashes.Contains(fingerprint)

        shared {
            /// Captures the exact manifest and listed managed image bytes/presence for [`packRoots`](paramref)
            /// so worker cache keys and trust policies operate on the exact same snapshot (#5145).
            internal func CaptureSnapshot(
                packRoots[]string,
                alreadyCapturedByPath Dictionary[string, FallbackMetadataAssemblyResolver.CapturedReferenceFile]
            ) CapturedSnapshot? {
                if packRoots.Length == 0 {
                    return nil
                }
                let roots = packRoots
                    .Where((root string) -> !string.IsNullOrWhiteSpace(root))
                    .Select(TryGetFullPath)
                    .OfType[string]()
                    .Distinct(StringComparer.Ordinal)
                    .OrderBy((root string) -> root, StringComparer.Ordinal)
                    .ToArray()
                let key = StringBuilder(roots.Length * 256 + 64)
                key.Append("\0T:")
                key.Append(roots.Length)
                let capturedImages = List[CapturedImage]()
                for root in roots {
                    key.Append('\0')
                    key.Append(root)
                    let manifestPath = Path.Combine(root, "data", "FrameworkList.xml")
                    if !File.Exists(manifestPath) {
                        key.Append("\0missing")
                        continue
                    }
                    var manifestFile FallbackMetadataAssemblyResolver.CapturedReferenceFile
                    try {
                        manifestFile = FallbackMetadataAssemblyResolver.CaptureReferenceFile(manifestPath)
                    } catch (ex Exception) when ex is IOException || ex is UnauthorizedAccessException {
                        key.Append("\0unreadable")
                        continue
                    }
                    key.Append('\0')
                    key.Append(manifestFile.Bytes.Length)
                    key.Append('\0')
                    key.Append(manifestFile.LastWriteTimeUtcTicks)
                    key.Append('\0')
                    key.Append(manifestFile.Sha256)
                    let entries = SortedDictionary[string, string](StringComparer.Ordinal)
                    var manifestParsed = false
                    try {
                        using let ms = MemoryStream(manifestFile.Bytes, writable: false)
                        let manifest = XDocument.Load(ms)
                        let prefix = Path.TrimEndingDirectorySeparator(root) + Path.DirectorySeparatorChar
                        for file in manifest.Descendants("File") {
                            let kind = file.Attribute("Type")?.Value
                            let name = file.Attribute("AssemblyName")?.Value
                            let relative = file.Attribute("Path")?.Value
                            if kind != "Managed" || string.IsNullOrEmpty(name) || string.IsNullOrEmpty(relative) {
                                continue
                            }
                            let image = Path.GetFullPath(Path.Combine(root, relative))
                            if image.StartsWith(prefix, StringComparison.Ordinal) && Path.GetFileNameWithoutExtension(
                                image
                            ) == name {
                                entries[image] = name
                            }
                        }
                        manifestParsed = true
                    } catch (error System.Xml.XmlException) {
                        manifestParsed = false
                    } catch (error IOException) {
                        manifestParsed = false
                    } catch (error UnauthorizedAccessException) {
                        manifestParsed = false
                    } catch (error ArgumentException) {
                        manifestParsed = false
                    } catch (error NotSupportedException) {
                        manifestParsed = false
                    }
                    if !manifestParsed {
                        key.Append("\0invalid")
                        continue
                    }
                    key.Append("\0I:")
                    key.Append(entries.Count)
                    for entry in entries {
                        key.Append('\0')
                        key.Append(entry.Key)
                        key.Append('\0')
                        key.Append(entry.Value)
                        if alreadyCapturedByPath.TryGetValue(entry.Key, out var reused) {
                            key.Append('\0')
                            key.Append(reused.Bytes.Length)
                            key.Append('\0')
                            key.Append(reused.LastWriteTimeUtcTicks)
                            key.Append('\0')
                            key.Append(reused.Sha256)
                            capturedImages.Add(CapturedImage(entry.Value, reused.Bytes, reused.Sha256))
                            continue
                        }
                        if !File.Exists(entry.Key) {
                            key.Append("\0missing")
                            continue
                        }
                        try {
                            let captured = FallbackMetadataAssemblyResolver.CaptureReferenceFile(entry.Key)
                            key.Append('\0')
                            key.Append(captured.Bytes.Length)
                            key.Append('\0')
                            key.Append(captured.LastWriteTimeUtcTicks)
                            key.Append('\0')
                            key.Append(captured.Sha256)
                            capturedImages.Add(CapturedImage(entry.Value, captured.Bytes, captured.Sha256))
                        } catch (ex Exception) when ex is IOException || ex is UnauthorizedAccessException {
                            key.Append("\0unreadable")
                        }
                    }
                }
                return CapturedSnapshot(key.ToString(), capturedImages)
            }

            private func TryGetFullPath(root string) string? {
                try {
                    return Path.GetFullPath(root)
                } catch (error ArgumentException) {
                    return nil
                } catch (error NotSupportedException) {
                    return nil
                } catch (error PathTooLongException) {
                    return nil
                }
            }

            // A pack contributes its listed images only when its whole manifest reads, so a broken pack adds no
            // partial trust. A listed path must stay inside its own pack.
            private func AddListedImages(root string, result Dictionary[string, HashSet[string]]) {
                // Keyed by image path, so the order of fingerprinting does not depend on the manifest order.
                let entries = SortedDictionary[string, string](StringComparer.Ordinal)
                try {
                    let manifest = XDocument.Load(Path.Combine(root, "data", "FrameworkList.xml"))
                    let prefix = Path.TrimEndingDirectorySeparator(root) + Path.DirectorySeparatorChar
                    for file in manifest.Descendants("File") {
                        let kind = file.Attribute("Type")?.Value
                        let name = file.Attribute("AssemblyName")?.Value
                        let relative = file.Attribute("Path")?.Value
                        if kind != "Managed" || string.IsNullOrEmpty(name) || string.IsNullOrEmpty(relative) {
                            continue
                        }
                        let image = Path.GetFullPath(Path.Combine(root, relative))
                        if image.StartsWith(prefix, StringComparison.Ordinal) && Path.GetFileNameWithoutExtension(
                            image
                        ) == name {
                            entries[image] = name
                        }
                    }
                } catch (error System.Xml.XmlException) {
                    return
                } catch (error IOException) {
                    return
                } catch (error UnauthorizedAccessException) {
                    return
                } catch (error ArgumentException) {
                    return
                } catch (error NotSupportedException) {
                    return
                }
                for entry in entries {
                    ReferenceResolver.TryAddTrustedEffectImageHash(entry.Key, entry.Value, result)
                }
            }
        }
    }

    private class DriverReferenceLoadContext : AssemblyLoadContext {
        private let directories HashSet[string] = HashSet[string](StringComparer.OrdinalIgnoreCase)
        private let orderedDirectories List[string] = List[string]()
        private let capturedProbeImages Dictionary[string, []uint8] = Dictionary[string, []uint8](
            StringComparer.OrdinalIgnoreCase
        )
        private let frozenHostReuse Dictionary[string, Assembly?] = Dictionary[string, Assembly?](
            StringComparer.OrdinalIgnoreCase
        )
        private let probeGate object = SystemObject()
        private let loadGate object = SystemObject()

        init() : base(true) { }

        func LoadReference(path string) Assembly {
            AddProbeDirectory(path)
            return LoadFromBytes(path)
        }

        internal func LoadReference(path string, capturedBytes[]?uint8) Assembly {
            AddProbeDirectory(path)
            if capturedBytes != nil {
                return LoadFromCapturedBytes(Path.GetFullPath(path), capturedBytes)
            }
            return LoadFromBytes(path)
        }

        // Issue #3818: a reference reused from the host context (rather than
        // loaded here) still contributes its directory, so a private
        // dependency sitting beside it stays resolvable from this context.
        func AddProbeDirectory(path string) {
            let dir = Path.GetDirectoryName(path) ?? string.Empty
            lock probeGate {
                if directories.Add(dir) {
                    orderedDirectories.Add(dir)
                }
            }
        }

        internal prop HasProbeDirectories bool {
            get {
                lock probeGate {
                    return orderedDirectories.Count > 0
                }
            }
        }

        private func ResolveOrFreezeHostReuse(fullPath string) Assembly? {
            lock probeGate {
                if frozenHostReuse.TryGetValue(fullPath, out var frozen) {
                    return frozen
                }
            }
            let current = ReferenceResolver.TryReuseHostLoadedAssembly(fullPath)
            lock probeGate {
                if frozenHostReuse.TryGetValue(fullPath, out var raced) {
                    return raced
                }
                frozenHostReuse[fullPath] = current
                return current
            }
        }

        internal func TryResolveProbeDecision(
            simpleName string,
            @NotNullWhen(true) out probedPath string?,
            out hostReused Assembly?
        ) bool {
            var snapshot[]string
            lock probeGate {
                snapshot = orderedDirectories.ToArray()
            }
            for directory in snapshot {
                let fullPath = Path.GetFullPath(Path.Combine(directory, simpleName + ".dll"))
                if HasCapturedProbeBytes(fullPath) || File.Exists(fullPath) {
                    probedPath = fullPath
                    hostReused = ResolveOrFreezeHostReuse(fullPath)
                    return true
                }
            }
            probedPath = nil
            hostReused = nil
            return false
        }

        private func HasCapturedProbeBytes(fullPath string) bool {
            lock probeGate {
                return capturedProbeImages.ContainsKey(fullPath)
            }
        }

        internal func GetOrCaptureProbeBytes(path string)[]uint8 {
            let fullPath = Path.GetFullPath(path)
            lock probeGate {
                if capturedProbeImages.TryGetValue(fullPath, out var existing) {
                    return existing
                }
            }
            let bytes = FallbackMetadataAssemblyResolver.GetOrReadSharedReferenceBytes(fullPath)
            lock probeGate {
                if capturedProbeImages.TryGetValue(fullPath, out var raced) {
                    return raced
                }
                capturedProbeImages[fullPath] = bytes
                return bytes
            }
        }

        internal func LoadOrGetLoadedReference(path string, expectedPeBytes[]uint8) Assembly {
            let fullPath = Path.GetFullPath(path)
            if ResolveOrFreezeHostReuse(fullPath) is {} reused {
                if !MatchesExpectedPeImage(reused, expectedPeBytes) {
                    throw InvalidDataException("fixed-array forwarded assembly image changed after preflight")
                }
                AddProbeDirectory(fullPath)
                return reused
            }
            for loaded in Assemblies {
                if ReferenceResolver.TryGetAssemblyPath(loaded, out var existingPath) && string.Equals(
                    Path.GetFullPath(existingPath),
                    fullPath,
                    StringComparison.OrdinalIgnoreCase
                ) {
                    if !HasExactRegisteredImage(loaded, expectedPeBytes) {
                        throw InvalidDataException("fixed-array forwarded assembly image changed after preflight")
                    }
                    return loaded
                }
            }
            if ReferenceResolver.TryReuseHostLoadedAssembly(fullPath) != nil {
                throw InvalidDataException("fixed-array forwarded assembly binding context changed after preflight")
            }
            AddProbeDirectory(fullPath)
            return LoadFromCapturedBytes(fullPath, expectedPeBytes)
        }

        protected override func Load(assemblyName AssemblyName) Assembly? {
            if assemblyName.Name is {} simpleName && TryResolveProbeDecision(simpleName, out var path, out var reused) {
                var captured([]uint8)? = nil
                lock probeGate {
                    capturedProbeImages.TryGetValue(path, out captured)
                }
                if reused != nil {
                    if captured != nil && !MatchesExpectedPeImage(reused, captured) {
                        throw InvalidDataException("fixed-array forwarded assembly image changed after preflight")
                    }
                    return reused
                }
                if ReferenceResolver.TryReuseHostLoadedAssembly(path) != nil {
                    throw InvalidDataException("fixed-array forwarded assembly binding context changed after preflight")
                }
                if captured != nil {
                    return LoadFromCapturedBytes(path, captured)
                }
                return LoadFromBytes(path)
            }
            return nil
        }

        internal func TryReadProbedTargetMetadata(
            simpleName string,
            out reusedFromHost bool
        ) ReferenceResolver.AssemblyMetadataImage? {
            reusedFromHost = false
            if !TryResolveProbeDecision(simpleName, out var candidatePath, out var reused) {
                return nil
            }
            if reused != nil {
                reusedFromHost = true
                return if ReferenceResolver.TryCaptureLoadedAssemblyMetadata(reused, out var reusedMeta) {
                    reusedMeta
                } else {
                    nil
                }
            }
            try {
                return ReferenceResolver.AssemblyMetadataImage(
                    GetOrCaptureProbeBytes(candidatePath),
                    isRawMetadata: false
                )
            } catch (IOException) {
                return nil
            } catch (UnauthorizedAccessException) {
                return nil
            }
        }

        private func HasExactRegisteredImage(assembly Assembly, expectedPeBytes[]uint8) bool ->
        ReferenceResolver.AssemblyImages.TryGetValue(assembly, out var existing) && existing.AsSpan().SequenceEqual(
            expectedPeBytes
        )

        private func MatchesExpectedPeImage(assembly Assembly, expectedPeBytes[]uint8) bool {
            if !ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out var actual) {
                return false
            }
            if !actual.IsRawMetadata {
                return actual.Bytes.AsSpan().SequenceEqual(expectedPeBytes)
            }
            let expectedMetadata = AssemblyMetadataImage(
                expectedPeBytes,
                isRawMetadata: false
            ).ExtractRawMetadataBytes()
            return actual.ExtractRawMetadataBytes().AsSpan().SequenceEqual(expectedMetadata)
        }

        // Issue #4635: load from bytes so Windows does not hold a file lock on
        // temporary reference assemblies after the resolver is disposed.
        private func LoadFromBytes(path string) Assembly {
            let fullPath = Path.GetFullPath(path)
            if !File.Exists(fullPath) {
                throw FileNotFoundException("Could not load file or assembly '$fullPath'.", fullPath)
            }
            return LoadFromCapturedBytes(
                fullPath,
                FallbackMetadataAssemblyResolver.GetOrReadSharedReferenceBytes(fullPath)
            )
        }

        private func LoadFromCapturedBytes(fullPath string, bytes[]uint8) Assembly {
            lock loadGate {
                let alreadyLoaded = HashSet[Assembly](Assemblies, ReferenceEqualityComparer.Instance)
                let callerThreadId = Environment.CurrentManagedThreadId
                let freshOnCallerThread = HashSet[Assembly](ReferenceEqualityComparer.Instance)
                let handler AssemblyLoadEventHandler = (sender object?, args AssemblyLoadEventArgs) -> {
                    if Environment.CurrentManagedThreadId == callerThreadId {
                        freshOnCallerThread.Add(args.LoadedAssembly)
                    }
                }
                AppDomain.CurrentDomain.AssemblyLoad += handler
                var assembly Assembly
                try {
                    assembly = LoadFromStream(MemoryStream(bytes, writable: false))
                } finally {
                    AppDomain.CurrentDomain.AssemblyLoad -= handler
                }
                let wasFreshLoad = !alreadyLoaded.Contains(assembly) && freshOnCallerThread.Contains(assembly)
                if !wasFreshLoad {
                    if !HasExactRegisteredImage(assembly, bytes) {
                        throw InvalidDataException("fixed-array forwarded assembly image changed after preflight")
                    }
                    return assembly
                }
                ReferenceResolver.RegisterAssemblyOriginalPath(assembly, fullPath)
                ReferenceResolver.AssemblyImages.AddOrUpdate(assembly, bytes)
                ReferenceResolver.RuntimeEffectFingerprints.GetValue(
                    assembly,
                    (key Assembly) -> Lazy[string](() -> Convert.ToHexString(SHA256.HashData(bytes)))
                )
                return assembly
            }
        }
    }

    /// Releases the underlying (cref:MetadataLoadContext) or collectible
    /// (cref:AssemblyLoadContext) owned by this resolver, clears its instance
    /// caches, and evicts process-wide symbol and reflection cache entries.
    /// @remarks Safe to call more than once. Do not call while any compilation
    /// or (cref:SemanticModel) using this resolver is active. Callers that
    /// create a resolver via (cref:WithReferences), (cref:ForReferencePack),
    /// (cref:WithRuntimeReferences), or (cref:Default(string)) own the resolver
    /// and must dispose it when finished (or transfer ownership to a
    /// (cref:Compilation.Compilation) with `ownsReferences: true`).
    func Dispose() {
        if Interlocked.Exchange(&disposed, 1) != 0 {
            return
        }
        visibleResolveCache.Clear()
        semanticAggregateCache.Clear()
        negativeResolveCache.Clear()
        CurrentAssemblyName = nil
        Volatile.Write(&warmNameIndex, default(Dictionary[string, int32]?))
        Volatile.Write(&utf8LiteralMembers, default(ClrSpanTypes.Utf8LiteralMembers?))
        if borrowedState is {} state {
            // Borrowed per-request view (#5145): release only compilation-owned state.
            // The worker cache owns the MetadataLoadContext, ImageSet, and shared caches.
            Volatile.Write(&imageSet, default(ReferenceImageSet?))
            state.ReleaseBorrower()
            return
        }
        resolveCache.Clear()
        // ADR-0209 §11: drop the resolver's reference only; PEReader lifetime stays rooted by
        // reachable symbols/modules and is reclaimed on GC once no symbol references the set.
        Volatile.Write(&imageSet, default(ReferenceImageSet?))
        metadataContext?.Dispose()
        runtimeContext?.Unload()
        // Kept as a call site for symmetry with the caches below, but note
        // that ImportedTypeSymbol.ClearCache is deliberately a NO-OP: that
        // cache is weakly keyed by assembly, so a disposed context's entries
        // become collectable on their own (#2341). Cross-compilation IDENTITY
        // — a symbol from one compilation answering another's lookup — is not
        // a lifetime question and is not addressed here; it is handled by the
        // load-context-sensitive key that cache uses (#3826).
        ImportedTypeSymbol.ClearCache()
        // ADR-0209 §11 / #5228: do not clear global TypeSymbol intern tables on Dispose().
        // Set-owned wrapper symbols live on their ReferenceImageSet (collected with the set),
        // and fallback wrapper/constructed tables store weak values with dead-entry pruning,
        // so disposing one resolver must not break canonical identity for concurrent live
        // compilations or resolvers.
        // Keep clearing the reflection-only MemberLookup method cache before the default-resolver
        // early return so repeated unresolved probes against permanent host CLR types (such as
        // `typeof(object)`) do not accumulate negative entries across Default() -> Dispose() cycles.
        MemberLookup.ClearCache()
        // A default resolver holds only permanent host assemblies and owns no load context.
        // Keep the remaining Type-keyed CLR reflection caches when no load context unloads (#5611).
        if metadataContext == nil && runtimeContext == nil {
            return
        }
        ClrTypeUtilities.ClearCache()
        ClrSignatureMetadata.ClearCache()
        ClrOperatorResolution.ClearCache()
        MemberLookup.ClearRelationshipCaches()
    }

    /// Gets the assemblies this resolver searches, in priority order.
    prop Assemblies ImmutableArray[Assembly] -> assemblies

    /// Gets the simple names of assemblies that are referenced (transitively)
    /// by the supplied reference set but could not be resolved from either that
    /// set or the gsc host runtime. An empty array means the supplied references
    /// form a complete transitive closure. A non-empty array indicates the
    /// project is under-referenced: touching a member whose signature lives in
    /// one of these assemblies would otherwise throw deep in member
    /// enumeration, so the resolver degrades gracefully (the member is skipped)
    /// and callers may surface a diagnostic naming the missing assemblies
    /// (issue #340).
    prop MissingTransitiveReferences ImmutableArray[string] -> missingTransitiveReferences

    /// Returns `true` when [`assembly`](paramref)'s
    /// internal surface is visible to the current compilation, either because
    /// it is the same assembly or because it grants friendship via
    /// `InternalsVisibleTo`.
    /// @param assembly The referenced assembly to inspect.
    /// @returns `true` when internal members are visible.
    func CanAccessInternalMembers(assembly Assembly?) bool -> CanAccessInternalMembers(assembly, CurrentAssemblyName)

    internal func CanAccessInternalMembers(
        assembly Assembly?,
        consumerAssemblyName string?
    ) bool -> ImportedAssemblySemantics.GrantsInternalAccessTo(assembly, consumerAssemblyName)

    /// Returns per-reference metadata needed to emit a
    /// `CompilationMetadataReferences` `CustomDebugInformation` blob
    /// per the Portable PDB spec. Each entry corresponds to one assembly in
    /// (cref:Assemblies) that can be read from disk; references with no
    /// file on disk (in-memory, dynamic) are silently skipped.
    /// @returns An immutable array of (cref:ReferenceInfo) values, one per
    /// resolvable file-backed reference.
    func GetReferenceInfos() ImmutableArray[ReferenceInfo] {
        let builder = ImmutableArray.CreateBuilder[ReferenceInfo]()
        for asm in this.assemblies {
            var location = asm.Location
            if string.IsNullOrEmpty(location) && this.metadataContext == nil {
                if TryGetAssemblyPath(asm, out var resolvedLocation) {
                    location = resolvedLocation
                }
            }
            if string.IsNullOrEmpty(location) || !File.Exists(location) {
                continue
            }
            try {
                let fileSize = uint32(FileInfo(location).Length)
                var timeStamp uint32 = uint32(0)
                var mvid = Guid.Empty
                {
                    using let fs = FileStream(location, FileMode.Open, FileAccess.Read, FileShare.Read)
                    {
                        using let peReader = PEReader(fs)
                        timeStamp = uint32(peReader.PEHeaders.CoffHeader.TimeDateStamp)
                        let mdReader = peReader.GetMetadataReader()
                        let module = mdReader.GetModuleDefinition()
                        mvid = mdReader.GetGuid(module.Mvid)
                    }
                }
                // Flags per Portable PDB spec § CompilationMetadataReferences:
                //   bit 0 = EmbedInteropTypes (COM interop embed, false for normal refs)
                //   bit 1 = MetadataImageKind.Assembly (true for .dll assemblies)
                const flags uint8 = uint8(0x02)
                builder.Add(
                    ReferenceInfo(
                        fileName: Path.GetFileName(location),
                        aliases: string.Empty,
                        flags: flags,
                        timeStamp: timeStamp,
                        fileSize: fileSize,
                        mvid: mvid
                    )
                )
            } catch (Exception) {
                // Skip references that cannot be read (locked, corrupt, etc.).

            }
        }
        return builder.ToImmutable()
    }

    /// Tries to resolve a fully-qualified type name across the referenced
    /// assemblies.
    /// @param fullName The fully-qualified type name (e.g. `System.Console`).
    /// @param type The resolved (cref:Type), if found.
    /// @returns `true` if a matching type was found; otherwise `false`.
    /// @remarks This user-facing overload enforces external visibility: a metadata type
    /// resolves by name only when it is accessible to the compilation (mirroring
    /// C# accessibility). Compiler infrastructure (the emitter and lowering)
    /// resolves well-known types by exact name — including non-externally-visible
    /// attributes such as `NullableAttribute`/`IsReadOnlyAttribute` — and
    /// must use the (cref:TryResolveType(string, bool, out Type)) overload
    /// with `requireExternalVisibility: false` to bypass the gate.
    func TryResolveType(fullName string, @NotNullWhen(true) out type Type?) bool -> TryResolveType(
        fullName,
        requireExternalVisibility: true,
        CurrentAssemblyName,
        out type
    )

    internal func TryResolveType(
        fullName string,
        consumerAssemblyName string?,
        @NotNullWhen(true) out type Type?
    ) bool -> TryResolveType(fullName, requireExternalVisibility: true, consumerAssemblyName, out type)

    /// Tries to resolve a fully-qualified type name across the referenced
    /// assemblies, optionally enforcing external visibility.
    /// @param fullName The fully-qualified type name.
    /// @param requireExternalVisibility When `true` (the default for user-facing binding), a
    /// non-externally-
    /// visible type does not satisfy the request. When `false`, infrastructure
    /// callers may resolve internal well-known types by exact name.
    /// @param type The resolved (cref:Type), if found.
    /// @returns `true` if a matching type was found; otherwise `false`.
    func TryResolveType(
        fullName string,
        requireExternalVisibility bool,
        @NotNullWhen(true) out type Type?
    ) bool -> TryResolveType(fullName, requireExternalVisibility, CurrentAssemblyName, out type)

    internal func TryResolveType(
        fullName string,
        requireExternalVisibility bool,
        consumerAssemblyName string?,
        @NotNullWhen(true) out type Type?
    ) bool {
        type = nil
        if !TryResolveTypeRawEntry(fullName, out var entry) {
            return false
        }
        let resolved = entry.Type!!
        if entry.IsPubliclyVisible {
            type = resolved
            return true
        }
        if !IsExternallyResolvable(resolved, consumerAssemblyName) {
            let scopedKey = ScopedResolveKey(consumerAssemblyName ?? string.Empty, fullName)
            if visibleResolveCache.TryGetValue(scopedKey, out var cached) {
                if !object.ReferenceEquals(cached, MissTypeSentinel) {
                    type = cached
                    return true
                }
                if requireExternalVisibility {
                    return false
                }
                type = resolved
                return true
            }
            // Issue #3445 / #4233 / #6070: scan for an externally-resolvable
            // duplicate without overwriting the shared raw resolveCache entry.
            let scanName = resolved.FullName ?? fullName
            for assembly in this.assemblies {
                let candidate Type? = SafeGetType(assembly, scanName)
                if candidate != nil && IsExternallyResolvable(candidate, consumerAssemblyName) {
                    visibleResolveCache.TryAdd(scopedKey, candidate)
                    type = candidate
                    return true
                }
            }
            visibleResolveCache.TryAdd(scopedKey, MissTypeSentinel)
            if requireExternalVisibility {
                return false
            }
        }
        type = resolved
        return true
    }

    /// Resolves a handle-backed metadata type definition onto this resolver's matching CLR
    /// (cref:Type) by declaring module/assembly identity, preserving access to non-public
    /// signature types so duplicate full names across assemblies never cross-match (ADR-0209 PR 6b).
    internal func TryResolveMetadataType(definition MetadataTypeSymbol, @NotNullWhen(true) out type Type?) bool {
        type = nil
        let module = definition.Module
        let mvidHandle = module.Reader.GetModuleDefinition().Mvid
        let targetMvid = if mvidHandle.IsNil {
            Guid.Empty
        } else {
            module.Reader.GetGuid(mvidHandle)
        }
        if targetMvid != Guid.Empty {
            // Pass 1: direct declaring-assembly MVID match (handles non-public types and duplicate full names).
            for assembly in this.assemblies {
                if TryGetManifestModuleVersionId(assembly) == targetMvid {
                    let candidate = SafeGetType(assembly, definition.FullName)
                    if candidate != nil {
                        type = candidate
                        return true
                    }
                }
            }
            // Pass 2: type forwarders whose resolved declaring module has the exact target MVID.
            for assembly in this.assemblies {
                let candidate = SafeGetType(assembly, definition.FullName)
                if candidate != nil && TryGetTypeModuleVersionId(candidate) == targetMvid {
                    type = candidate
                    return true
                }
            }
        }
        // Core-library bridge when a standalone metadata set and a resolver use different corelib builds.
        if module.IsCoreLibrary &&
            TryResolveType(definition.FullName, requireExternalVisibility: false, out var coreCandidate) &&
            coreCandidate != nil &&
            MetadataTypeKeys.IsCoreLibrary(coreCandidate.Assembly) {
            type = coreCandidate
            return true
        }
        return false
    }

    private func TryGetManifestModuleVersionId(assembly Assembly) Guid {
        try {
            return assembly.ManifestModule.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func TryGetTypeModuleVersionId(type Type) Guid {
        try {
            return type.Module.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    /// Resolves a fully-qualified type name to a handle-backed metadata symbol when an
    /// image set is attached, or an imported type symbol otherwise (ADR-0209 PR 6b).
    /// @param fullName The fully-qualified metadata type name.
    /// @param type The resolved type symbol on success.
    /// @returns `true` when a visible type was found.
    func TryResolveTypeSymbol(fullName string, @NotNullWhen(true) out type TypeSymbol?) bool -> TryResolveTypeSymbol(
        fullName,
        requireExternalVisibility: true,
        CurrentAssemblyName,
        out type
    )

    internal func TryResolveTypeSymbol(
        fullName string,
        requireExternalVisibility bool,
        consumerAssemblyName string?,
        @NotNullWhen(true) out type TypeSymbol?
    ) bool {
        type = nil
        if string.IsNullOrEmpty(fullName) {
            return false
        }
        if ImageSet is {} set {
            if set.TryResolveName(fullName) is {} resolved && set.GetTypeSymbol(resolved) is {} first {
                if !requireExternalVisibility || MetadataAccessibility.IsTypeAccessibleTo(first, consumerAssemblyName) {
                    type = first
                    return true
                }
                for var i = 0; i < set.SearchedCount; i++ {
                    let module = set.Modules[i]
                    if set.TryResolveNameInAssembly(module.Identity.Name, fullName) is {} candidateRef &&
                        set.GetTypeSymbol(candidateRef) is {} candidate && MetadataAccessibility.IsTypeAccessibleTo(
                        candidate,
                        consumerAssemblyName
                    ) {
                        type = candidate
                        return true
                    }
                }
                return false
            }
            return false
        }
        if TryResolveType(fullName, requireExternalVisibility, consumerAssemblyName, out var clrType) {
            type = ImportedTypeSymbol.GetWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
            return true
        }
        return false
    }

    /// Resolves a direct nested type by metadata name on an imported containing type symbol (ADR-0209 PR 6b).
    /// @param containingType The enclosing imported type symbol.
    /// @param nestedName The metadata simple name of the nested type.
    /// @param nestedType The resolved nested type symbol on success.
    /// @returns `true` when a matching nested type exists.
    func TryResolveNestedTypeSymbol(
        containingType TypeSymbol?,
        nestedName string,
        @NotNullWhen(true) out nestedType TypeSymbol?
    ) bool {
        nestedType = nil
        if containingType == nil || string.IsNullOrEmpty(nestedName) {
            return false
        }
        let metadataDef MetadataTypeSymbol? = switch containingType {
            case def is MetadataTypeSymbol: def
            case constructed is ConstructedMetadataTypeSymbol: constructed.Definition
            default: default(MetadataTypeSymbol?)
        }
        if metadataDef != nil {
            let module = metadataDef.Module
            let reader = module.Reader
            for nestedHandle in reader.GetTypeDefinition(metadataDef.Handle).GetNestedTypes() {
                let nestedDef = reader.GetTypeDefinition(nestedHandle)
                if !string.Equals(reader.GetString(nestedDef.Name), nestedName, StringComparison.Ordinal) {
                    continue
                }
                let candidate = module.GetTypeSymbol(nestedHandle)
                if !ImportedExtensionBlockMetadata.IsSyntheticExtensionType(candidate) {
                    nestedType = candidate
                    return true
                }
            }
            return false
        }
        if containingType.ClrType is {} clrContaining &&
            TryResolveNestedType(clrContaining, nestedName, out var clrNested) {
            nestedType = ImportedTypeSymbol.GetWithoutNullability(clrNested, NullabilityFreeReason.TypeStructure)
            return true
        }
        return false
    }

    /// Returns whether [`type`](paramref) was resolved from the host
    /// runtime assemblies that (cref:WithReferences) appends as a
    /// transitive-dependency fallback rather than from the supplied target
    /// reference set.
    /// @param type The resolved type to classify.
    /// @returns `true` when the type came from the host fallback.
    func IsHostFallback(type Type) bool {
        let assemblyName string? = type.Assembly.GetName().Name
        return assemblyName != nil && this.hostFallbackAssemblyNames.Contains(assemblyName)
    }

    /// Issue #4921 / #4922: returns whether this compilation targets a downlevel
    /// framework whose core library is `netstandard.dll` or `mscorlib` (netstandard2.x,
    /// .NET Framework). Those targets run on runtimes that have no
    /// `System.Private.CoreLib`, and they publish neither embeddable nullability
    /// attribute.
    /// @returns `true` when `System.Object` is declared by `netstandard` or `mscorlib`.
    internal func TargetsDownlevelFramework() bool {
        if !TryResolveType("System.Object", out var objectType) {
            return false
        }
        let name string? = objectType.Assembly.GetName().Name
        return string.Equals(name, "netstandard", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "mscorlib",
            StringComparison.OrdinalIgnoreCase
        )
    }

    /// Issue #4921: resolves a compiler-embeddable attribute (for example
    /// `System.Runtime.CompilerServices.NullableAttribute`) that the target
    /// framework itself <em>publishes</em>, that is, an externally visible declaration
    /// the emitted assembly can legitimately reference.
    /// @remarks The host runtime assemblies are appended to every reference set as a
    /// transitive-dependency fallback (cref:IsHostFallback). Where the target is a
    /// downlevel framework (cref:TargetsDownlevelFramework), a declaration found only
    /// there is the host's `System.Private.CoreLib`, which does not exist on the runtime
    /// that will load the output (.NET Framework), so it does not count as published.
    /// Where the target runs on the host's own runtime the fallback is harmless and is
    /// kept, as it always was.
    /// @param fullName The attribute's fully-qualified metadata name.
    /// @param type The resolved declaration, if the target publishes one.
    /// @returns `true` when the target publishes the attribute.
    internal func TryResolvePublishedEmbeddableAttribute(
        fullName string,
        @NotNullWhen(true) out type Type?
    ) bool -> TryResolvePublishedEmbeddableAttribute(fullName, CurrentAssemblyName, out type)

    internal func TryResolvePublishedEmbeddableAttribute(
        fullName string,
        consumerAssemblyName string?,
        @NotNullWhen(true) out type Type?
    ) bool {
        if !TryResolveType(fullName, requireExternalVisibility: true, consumerAssemblyName, out type) {
            return false
        }
        if IsHostFallback(type!!) && TargetsDownlevelFramework() {
            type = nil
            return false
        }
        return true
    }

    /// Issue #3297: tries to resolve a fully-qualified type name from the
    /// specific referenced assembly whose simple name is
    /// [`assemblySimpleName`](paramref), rather than across the whole
    /// reference set. Interactive submission binding needs this
    /// assembly-qualified steering: two REPL cells that redeclare the same
    /// `package foo` emit into distinct submission assemblies
    /// (`gsi$1`, `gsi$2`) that each define a `foo.<Program>`
    /// container, so the flat name lookup of
    /// (cref:TryResolveType(string, out System.Type)) can only ever answer with one
    /// of them and the other submission's declarations become unreachable.
    /// Resolving against the declaring submission's own assembly keeps every
    /// submission's members addressable. Enforces the same external-visibility
    /// gate as the user-facing flat lookup.
    /// @param assemblySimpleName The simple name of the declaring assembly (e.g. `gsi$3`).
    /// @param fullName The fully-qualified type name (e.g. `foo.<Program>`).
    /// @param type The resolved (cref:Type), if found.
    /// @returns `true` if the named assembly defines a matching, externally visible type; otherwise
    /// `false`.
    func TryResolveTypeInAssembly(
        assemblySimpleName string,
        fullName string,
        @NotNullWhen(true) out type Type?
    ) bool -> TryResolveTypeInAssembly(assemblySimpleName, fullName, CurrentAssemblyName, out type)

    internal func TryResolveTypeInAssembly(
        assemblySimpleName string,
        fullName string,
        consumerAssemblyName string?,
        @NotNullWhen(true) out type Type?
    ) bool {
        type = nil
        if string.IsNullOrEmpty(assemblySimpleName) || string.IsNullOrEmpty(fullName) {
            return false
        }
        // "::" cannot occur in a CLR type full name (nested types use '+',
        // generics use '`'), so these keys never collide with the flat
        // full-name keys sharing the cache. Cache raw lookup only; check
        // consumer visibility on each call (#6070).
        let cacheKey = assemblySimpleName + "::" + fullName
        var resolved Type? = nil
        var isPubliclyVisible = false
        if resolveCache.TryGetValue(cacheKey, out var cached) {
            if cached.Type == nil {
                return false
            }
            resolved = cached.Type
            isPubliclyVisible = cached.IsPubliclyVisible
        } else if negativeResolveCache.ContainsKey(cacheKey) {
            return false
        } else {
            for asm in assemblies {
                if !string.Equals(asm.GetName().Name, assemblySimpleName, StringComparison.Ordinal) {
                    continue
                }
                resolved = SafeGetType(asm, fullName)
                if resolved != nil {
                    break
                }
            }
            isPubliclyVisible = if resolved != nil {
                ComputeIsPubliclyVisible(resolved)
            } else {
                false
            }
            if resolved != nil {
                resolveCache.TryAdd(cacheKey, ResolvedTypeEntry(resolved, isPubliclyVisible))
            } else if borrowedState != nil {
                negativeResolveCache.TryAdd(cacheKey, true)
            } else {
                resolveCache.TryAdd(cacheKey, MissResolvedEntry)
            }
        }
        if resolved == nil || (!isPubliclyVisible && !IsExternallyResolvable(resolved, consumerAssemblyName)) {
            return false
        }
        type = resolved
        return true
    }

    /// Issue #526: resolves a nested CLR type by name on a containing
    /// [`containingType`](paramref). Used by the binder to walk a
    /// dotted-qualifier type clause (e.g. `Outer.Inner.DeepInner`) one
    /// segment at a time after the outermost type has been resolved.
    /// Honors the resolver's (cref:MetadataLoadContext) by going
    /// through (cref:Type.GetNestedType(string, BindingFlags)), which
    /// stays inside the same load context as [`containingType`](paramref).
    /// @param containingType The previously resolved outer/containing type.
    /// @param nestedName The simple name of the nested type to look up.
    /// @param nestedType The resolved nested type on success.
    /// @returns `true` when a public or non-public nested type with the requested name exists; otherwise
    /// `false`.
    func TryResolveNestedType(containingType Type?, nestedName string, @NotNullWhen(true) out nestedType Type?) bool {
        nestedType = nil
        if containingType == nil || string.IsNullOrEmpty(nestedName) {
            return false
        }
        try {
            let candidate = containingType.GetNestedType(nestedName, BindingFlags.Public | BindingFlags.NonPublic)
            if candidate != nil && !ImportedExtensionBlockMetadata.IsSyntheticExtensionType(candidate) {
                nestedType = candidate
            }
        } catch (FileNotFoundException) {
            return false
        } catch (BadImageFormatException) {
            return false
        }
        return nestedType != nil
    }

    /// Resolves a nested CLR type on [`containingType`](paramref) or an accessible base type,
    /// filtering by metadata name (which includes arity) before hiding and enforcing
    /// use-site visibility (#6289).
    /// @param containingType The enclosing CLR type.
    /// @param nestedName The metadata simple name (including `` `N `` for generic arity).
    /// @param nestedType The resolved nested type on success.
    /// @param declaringContainer The declaring type in the inheritance chain.
    /// @param canAccessProtected Predicate answering whether the lexical use site has family access.
    /// @returns Whether an accessible matching nested type exists.
    internal func TryResolveNestedType(
        containingType Type?,
        nestedName string,
        @NotNullWhen(true) out nestedType Type?,
        @NotNullWhen(true) out declaringContainer Type?,
        canAccessProtected((Type) -> bool)? = nil,
        consumerAssemblyName string? = nil,
        hasExplicitConsumerAssemblyName bool = false
    ) bool {
        nestedType = nil
        declaringContainer = nil
        if containingType == nil || string.IsNullOrEmpty(nestedName) {
            return false
        }
        let effectiveConsumer = if hasExplicitConsumerAssemblyName {
            consumerAssemblyName
        } else {
            consumerAssemblyName ?? CurrentAssemblyName
        }
        try {
            var current Type? = containingType
            while current != nil {
                let lookupType = if current.IsConstructedGenericType {
                    current.GetGenericTypeDefinition()
                } else {
                    current
                }
                let candidate = lookupType.GetNestedType(nestedName, BindingFlags.Public | BindingFlags.NonPublic)
                if candidate != nil && !ImportedExtensionBlockMetadata.IsSyntheticExtensionType(candidate) {
                    let hasFamilyAccess = canAccessProtected != nil && canAccessProtected(current)
                    if ClrMemberVisibility.IsNestedTypeVisible(
                        candidate,
                        CanAccessInternalMembers(candidate.Assembly, effectiveConsumer),
                        hasFamilyAccess
                    ) {
                        nestedType = candidate
                        declaringContainer = current
                        return true
                    }
                    // An inaccessible declaration still hides ancestors of the same name and arity.
                    return false
                }
                current = current.BaseType
            }
        } catch (FileNotFoundException) {
            return false
        } catch (BadImageFormatException) {
            return false
        }
        return false
    }

    /// Issue #4924: finds the type whose members binding may see for
    /// [`type`](paramref), that is, its declaration on this compilation's target
    /// surface.
    /// @remarks The predefined type symbols (`string`, `object`, `int32`, ...) carry the
    /// gsc host's `System.Private.CoreLib` types, which have every member of the host
    /// runtime. Enumerating members on them binds a call to an overload the target
    /// framework may not have: `s.Split(',')` against `netstandard2.0` chose the host's
    /// `Split(char, StringSplitOptions)`, which .NET Framework does not have
    /// (MissingMethodException in Visual Studio's MSBuild), instead of the target's
    /// `Split(params char[])`. Every imported-member lookup on a receiver therefore goes
    /// through this method, and a host type is projected onto its reference-set
    /// declaration. A type from the reference set keeps its identity: projecting it again
    /// by name could pick a same-named type from another assembly (#4381).
    ///
    /// For a downlevel target (cref:TargetsDownlevelFramework) a type the target does not
    /// declare has no members binding may use: a host type the reference set cannot
    /// project, or a type the host fallback supplied only to resolve a dependency's
    /// signature (for example `System.DateOnly` out of `System.Private.CoreLib`). The
    /// method answers `false` for it and the caller reports GS0546. On any other target
    /// the host fallback is part of the runtime the output runs on, and such a type is
    /// used as is, as before. The (cref:Default) resolver has no separate target, so it
    /// keeps the host type. Loads nothing: projection is the resolver's cached name index.
    /// @param type The CLR type of a receiver.
    /// @param lookupType The type to enumerate members on; [`type`](paramref) itself when the
    /// method answers `false`.
    /// @returns `false` when the compilation targets a downlevel framework that does not
    /// declare [`type`](paramref).
    internal func TryGetMemberLookupType(type Type, out lookupType Type) bool {
        lookupType = type
        if metadataContext == nil {
            return true
        }
        if type.GetType() == typeof(object).GetType() {
            if TryMapClrTypeToReferences(type, out var projected) {
                lookupType = projected
                return true
            }
        } else if !IsHostFallback(
            if type.IsConstructedGenericType {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
        ) {
            return true
        }
        return !IsDownlevelTarget()
    }

    /// Issue #4928: projects [`hostType`](paramref) onto this resolver's
    /// reference set, tolerating missing types, generic-construction mismatches, and
    /// metadata-load failures.
    /// @param hostType The CLR type to project.
    /// @param projected The projected type on success.
    /// @returns `true` when projection succeeded.
    internal func TryMapClrTypeToReferences(
        hostType Type?,
        @NotNullWhen(true) out projected Type?
    ) bool -> TryMapClrTypeToReferences(hostType, CurrentAssemblyName, out projected)

    internal func TryMapClrTypeToReferences(
        hostType Type?,
        consumerAssemblyName string?,
        @NotNullWhen(true) out projected Type?
    ) bool {
        projected = nil
        if hostType == nil {
            return false
        }
        try {
            projected = ProjectClrType(hostType, consumerAssemblyName)
            return projected != nil
        } catch (ex Exception) when IsProjectionFailure(ex) {
            return false
        }
    }

    // Issue #4924: TargetsDownlevelFramework, computed once per resolver (0 = not yet
    // computed, 1 = downlevel, 2 = not). The value cannot change, so a racing first
    // computation stores the same answer.
    private var downlevelTarget int32 = 0

    private func IsDownlevelTarget() bool {
        if borrowedState is {} shared {
            return shared.IsDownlevelTarget(this)
        }
        var state = Volatile.Read(&downlevelTarget)
        if state == 0 {
            state = if TargetsDownlevelFramework() {
                1
            } else {
                2
            }
            Volatile.Write(&downlevelTarget, state)
        }
        return state == 1
    }

    internal func OwnsType(type Type?) bool -> type != nil && ownAssemblies.Contains(type.Assembly)

    internal func TryGetLoadedAssemblyBySimpleName(simpleName string, @NotNullWhen(true) out assembly Assembly?) bool {
        assembly = nil
        if string.IsNullOrEmpty(simpleName) {
            return false
        }
        for asm in this.assemblies {
            if string.Equals(asm.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase) {
                assembly = asm
                return true
            }
        }
        if metadataContext != nil {
            try {
                let candidate = metadataContext.LoadFromAssemblyName(simpleName)
                if candidate != nil && ownAssemblies.Contains(candidate) {
                    assembly = candidate
                    return true
                }
            } catch (ex Exception) when IsProjectionFailure(ex) { }
        }
        return false
    }

    internal func HasAssemblySimpleName(simpleName string) bool -> !string.IsNullOrEmpty(simpleName) &&
        ownAssemblySimpleNames.Contains(simpleName)

    internal func IsUnreferencedAssembly(assembly Assembly?) bool -> assembly != nil &&
        metadataContext != nil &&
        !ownAssemblies.Contains(assembly)

    /// Resolves [`fullName`](paramref) specifically against the referenced assembly
    /// [`assemblySimpleName`](paramref) (including valid type forwarders), rather than
    /// matching any unrelated assembly that defines the same full name (#6425).
    internal func TryResolveAssemblyTypeReference(
        assemblySimpleName string,
        fullName string,
        @NotNullWhen(true) out resolved Type?
    ) bool {
        resolved = nil
        if string.IsNullOrEmpty(assemblySimpleName) || string.IsNullOrEmpty(fullName) {
            return false
        }
        for asm in this.assemblies {
            if !string.Equals(asm.GetName().Name, assemblySimpleName, StringComparison.OrdinalIgnoreCase) {
                continue
            }
            let candidate = SafeGetType(asm, fullName)
            if candidate != nil && (metadataContext == nil || ownAssemblies.Contains(candidate.Assembly)) {
                resolved = candidate
                return true
            }
        }
        if metadataContext != nil {
            try {
                let targetAsm = metadataContext.LoadFromAssemblyName(assemblySimpleName)
                if targetAsm != nil {
                    let candidate = SafeGetType(targetAsm, fullName)
                    if candidate != nil && ownAssemblies.Contains(candidate.Assembly) {
                        resolved = candidate
                        return true
                    }
                }
            } catch (ex Exception) when IsProjectionFailure(ex) { }
            return false
        }
        if string.Equals(assemblySimpleName, "mscorlib", StringComparison.OrdinalIgnoreCase) || string.Equals(
            assemblySimpleName,
            "netstandard",
            StringComparison.OrdinalIgnoreCase
        ) ||
            string.Equals(assemblySimpleName, "System.Runtime", StringComparison.OrdinalIgnoreCase) {
            return TryResolveType(fullName, requireExternalVisibility: false, out resolved)
        }
        return false
    }

    internal func GetTypeProjector(consumerAssemblyName string?) Func[Type, Type] ->
    (hostType Type) -> ProjectClrType(hostType, consumerAssemblyName)!!

    /// Projects a CLR (cref:Type) that may originate from the gsc host
    /// runtime onto the equivalent (cref:Type) from this resolver's
    /// reference set (its (cref:MetadataLoadContext) when one is in
    /// play). This is required before calling
    /// (cref:Type.MakeGenericType(Type[])) on an open generic obtained
    /// from (cref:TryResolveType(string, out System.Type)): `MakeGenericType` demands that
    /// every type argument was loaded by the SAME context as the generic
    /// definition, otherwise it throws
    /// (cref:ArgumentException) ("was not loaded by the
    /// MetadataLoadContext that loaded the generic type or method").
    /// @remarks For the (cref:Default) resolver (no
    /// (cref:MetadataLoadContext)) the host type is already the right
    /// identity and is returned unchanged. Arrays, byref types, pointer types
    /// and constructed generics are projected element-by-element so nested
    /// types (e.g. `List[int]`) are mapped too. Open generic type/method
    /// parameters are passed through, as they are only meaningful relative to
    /// their already-projected declaring definition. When a leaf type cannot be
    /// resolved by name from the references, an
    /// (cref:InvalidOperationException) is thrown so the cross-context
    /// mismatch surfaces here rather than deep inside a later reflection call.
    /// @param hostType The CLR type to project; may be `null`.
    /// @returns The projected type, or `null` when [`hostType`](paramref) is `null`.
    /// @exception InvalidOperationException Thrown when a non-null leaf type cannot be projected into the
    /// reference
    /// set's (cref:MetadataLoadContext) (it is not resolvable by name and
    /// is not a recognised array/byref/pointer/generic shape).
    @return: NotNullIfNotNull("hostType")
    func MapClrTypeToReferences(hostType Type?) Type? -> ProjectClrType(hostType, CurrentAssemblyName)

    @return: NotNullIfNotNull("hostType")
    internal func ProjectClrType(hostType Type?, consumerAssemblyName string?) Type? {
        if hostType == nil {
            return nil
        }
        // Issue #2126: the overload-resolution sentinels (the inline `out var`
        // placeholder and the untyped `default` literal) are synthetic marker
        // types defined in GSharp.Core purely for betterness ranking. They must
        // be rebound to the resolved parameter's real type before binding
        // completes and must NEVER be projected — a sentinel reaching here means
        // an inline `out var`/`default` argument leaked out of a binder exit path
        // without being rebound. Fail with an actionable internal-compiler-error
        // that names the bug instead of the opaque MetadataLoadContext projection
        // failure it would otherwise cause.
        if object.ReferenceEquals(hostType, ClrOverloadResolution.InlineOutVarArgumentType) || object.ReferenceEquals(
            hostType,
            ClrOverloadResolution.DefaultLiteralArgumentType
        ) ||
            object.ReferenceEquals(hostType, ClrOverloadResolution.NeverArgumentType) || object.ReferenceEquals(
            hostType,
            ClrOverloadResolution.DeferredBranchyArgumentType
        ) {
            throw InvalidOperationException(
                "Internal compiler error: the overload-resolution sentinel '${hostType.FullName}' escaped the " +
                    "binder and reached type projection. An inline `out var`/`out let`/`out _` or `default` argument " +
                    "was not rebound to its resolved parameter type on some binder exit path (issue #2126). This is a " +
                    "compiler bug; the sentinel must never participate in generic inference, projection, or emit."
            )
        }
        // The Default resolver searches host-runtime assemblies, so host types
        // already share identity with anything TryResolveType returns. No
        // projection is needed (and attempting one would be wasted work).
        if metadataContext == nil {
            return hostType
        }
        if hostType.IsArray {
            // Type.GetElementType() is documented to return non-null exactly
            // when IsArray/IsByRef/IsPointer is true (or the type is a generic
            // parameter, handled separately below) — guaranteed here by the
            // IsArray check on this line.
            let mappedElement = ProjectClrType(hostType.GetElementType()!!, consumerAssemblyName)
            let rank = hostType.GetArrayRank()
            return if rank == 1 {
                mappedElement!!.MakeArrayType()
            } else {
                mappedElement!!.MakeArrayType(rank)
            }
        }
        // Byref (T&) and pointer (T*) types have no resolvable FullName, so they
        // must be projected element-wise and re-wrapped. Handle them before the
        // name-resolution fallback. The element itself may be an array, generic,
        // or another shape, so recurse to keep the whole chain in the same
        // context.
        if hostType.IsByRef {
            // See the IsArray branch above: GetElementType() is non-null here
            // because IsByRef is true.
            return ProjectClrType(hostType.GetElementType()!!, consumerAssemblyName)!!.MakeByRefType()
        }
        if hostType.IsPointer {
            // See the IsArray branch above: GetElementType() is non-null here
            // because IsPointer is true.
            return ProjectClrType(hostType.GetElementType()!!, consumerAssemblyName)!!.MakePointerType()
        }
        if hostType.IsGenericType && !hostType.IsGenericTypeDefinition {
            let mappedDefinition = ProjectClrType(hostType.GetGenericTypeDefinition(), consumerAssemblyName)
            let hostArguments = hostType.GetGenericArguments()
            let mappedArgs = [hostArguments.Length]Type
            for var i = 0; i < hostArguments.Length; i++ {
                mappedArgs[i] = ProjectClrType(hostArguments[i], consumerAssemblyName)!!
            }
            return mappedDefinition!!.MakeGenericType(mappedArgs)
        }
        // Open generic type/method parameters (e.g. the T of List`1 or of a
        // generic method) carry no FullName and cannot be name-resolved. They
        // are meaningful only relative to the generic definition that declares
        // them, which is itself projected through this method, so the parameter
        // is already in the correct context. Pass it through unchanged.
        if hostType.IsGenericParameter {
            return hostType
        }
        // A leaf type already declared by one of this resolver's own assemblies
        // keeps its exact identity without name re-resolution (#6070).
        if ownAssemblies.Contains(hostType.Assembly) {
            return hostType
        }
        let fullName = hostType.FullName
        if !string.IsNullOrEmpty(fullName) &&
            TryResolveType(fullName, requireExternalVisibility: false, consumerAssemblyName, out var mapped) &&
            mapped != nil {
            return mapped
        }
        // No projection was possible. Returning the host type here would yield a
        // cross-context identity mismatch that fails much later inside
        // MakeGenericType/MakeGenericMethod with an opaque ArgumentException
        // ("was not loaded by the MetadataLoadContext that loaded the generic
        // type or method"). Surface the failure at the projection site instead,
        // where the offending type is known.
        let assemblyIdentity = hostType.Assembly?.GetName().FullName ??
            hostType.Assembly?.GetName().Name ??
            string.Empty
        let ex = InvalidOperationException(
            "Unable to project CLR type '$hostType' (assembly '${hostType.Assembly?.GetName().Name}') " +
                "into the reference set's MetadataLoadContext. The type could not be resolved by name from the " +
                "supplied references and is not a recognised array/byref/pointer/generic shape. Returning the host " +
                "type would cause a cross-context identity mismatch in later reflection calls."
        )
        ex.Data[UnprojectableTypeNameKey] = hostType.FullName ?? hostType.Name
        ex.Data[UnprojectableAssemblyNameKey] = assemblyIdentity
        throw ex
    }

    /// Resolves a well-known core CLR type (e.g. `System.Object`,
    /// `System.String`) by full name. Used by the emitter so type
    /// references for primitives originate from the target framework's
    /// reference assemblies rather than the gsc host's loaded runtime.
    /// @param fullName The fully-qualified core type name.
    /// @returns The resolved (cref:Type).
    /// @exception InvalidOperationException Thrown when no referenced assembly defines the requested type.
    func GetCoreType(fullName string) Type {
        if TryResolveType(fullName, out var t) {
            return t
        }
        throw InvalidOperationException("Core type '$fullName' could not be resolved from the supplied references.")
    }

    /// Gets the handle-backed reference set, or `null` in `mlc` mode or when a reference has no image.
    internal prop ImageSet ReferenceImageSet? -> imageSet

    /// Tells whether this resolver is backed by host runtime assemblies rather than a `MetadataLoadContext`.
    internal prop IsHostBacked bool -> metadataContext == nil

    /// Tells whether an assembly simple name is a host fallback assembly: a framework assembly that the resolver adds
    /// behind the supplied references.
    internal func IsHostFallbackName(simpleName string) bool -> hostFallbackAssemblyNames.Contains(simpleName)

    /// Tells whether [`assembly`](paramref) was explicitly supplied to (cref:WithReferences) or
    /// (cref:WithRuntimeReferences) rather than inherited from the ambient host runtime.
    internal func IsExplicitReference(assembly Assembly) bool {
        return explicitReferenceAssemblies.Contains(assembly)
    }

    /// Discards the memoized results of (cref:TryResolveType).
    /// The comparison mode calls it, so that its lookups leave no state behind.
    internal func DiscardResolutionCache() {
        resolveCache.Clear()
        negativeResolveCache.Clear()
        visibleResolveCache.Clear()
    }

    /// Gives, for each assembly in search order, the type names that this resolver indexes.
    /// This is the answer of the `MetadataLoadContext` model, in the order that reflection reports.
    internal func ReadIndexedTypeNames() List[List[string]] {
        let result = List[List[string]](assemblies.Length)
        for names in ReadTypeNames(assemblies) {
            result.Add(names.Defined)
        }
        return result
    }

    /// Finds a type in the `MetadataLoadContext` by assembly simple name and full name, for the comparison mode.
    /// An assembly that the resolver already loaded answers from that assembly.
    /// Another assembly is loaded through the context, as a member signature would load it.
    /// @returns The type, or `null` when the assembly or the type is not there.
    internal func FindTypeForComparison(assemblySimpleName string, fullName string) Type? {
        try {
            for asm in assemblies {
                if string.Equals(asm.GetName().Name, assemblySimpleName, StringComparison.OrdinalIgnoreCase) {
                    return asm.GetType(fullName)
                }
            }
            if metadataContext != nil {
                return metadataContext.LoadFromAssemblyName(assemblySimpleName)?.GetType(fullName)
            }
            if runtimeContext is {} rtContext {
                for asm in rtContext.Assemblies {
                    if string.Equals(asm.GetName().Name, assemblySimpleName, StringComparison.OrdinalIgnoreCase) {
                        return asm.GetType(fullName)
                    }
                }
                try {
                    let loaded = rtContext.LoadFromAssemblyName(AssemblyName(assemblySimpleName))
                    if loaded != nil {
                        return loaded.GetType(fullName)
                    }
                } catch (ex Exception) when IsProjectionFailure(ex) { }
            }
            for asm in AppDomain.CurrentDomain.GetAssemblies() {
                if asm.IsDynamic || (AssemblyLoadContext.GetLoadContext(asm)?.IsCollectible ?? false) {
                    continue
                }
                if string.Equals(asm.GetName().Name, assemblySimpleName, StringComparison.OrdinalIgnoreCase) {
                    return asm.GetType(fullName)
                }
            }
            if HostTpaSimpleNames.Value.Contains(assemblySimpleName) {
                return AssemblyLoadContext
                    .Default
                    .LoadFromAssemblyName(AssemblyName(assemblySimpleName))
                    .GetType(fullName)
            }
            return nil
        } catch (ex Exception) when IsProjectionFailure(ex) {
            return nil
        }
    }

    /// ADR-0107: captures this resolver's full-type-name surface — every
    /// assembly's identity plus the defined and forwarded type full-names it
    /// contributes, in search order — into a serialisable
    /// (cref:ReferenceMetadataIndex). The language server persists this to
    /// its cold-start cache so a later process can skip reading the names from
    /// the reference images. This performs the same read as the type-name index,
    /// so calling it costs roughly one index build.
    /// @returns A snapshot of the resolver's type-name surface.
    func ExportMetadataIndex() ReferenceMetadataIndex {
        using let measurement = CompilationMeasurements.BeginPhase("references.metadata-index-export")
        let identities = ImmutableArray.CreateBuilder[string](assemblies.Length)
        let namesByAssembly = ImmutableArray.CreateBuilder[ImmutableArray[string]](assemblies.Length)
        let fingerprints = ImmutableArray.CreateBuilder[string](assemblies.Length)
        let typeNames = ReadTypeNames(assemblies)
        for asm in assemblies {
            identities.Add(asm.GetName().FullName)
            fingerprints.Add(GetReferenceContentFingerprint(asm))
            namesByAssembly.Add(typeNames[namesByAssembly.Count].Defined.ToImmutableArray())
        }
        return ReferenceMetadataIndex.Create(
            identities.MoveToImmutable(),
            namesByAssembly.MoveToImmutable(),
            fingerprints.MoveToImmutable()
        )
    }

    /// ADR-0107: adopts a previously-built (cref:ReferenceMetadataIndex)
    /// as this resolver's warm type-name index, so (cref:TryResolveType(string, out System.Type))
    /// skips reading the names from the reference images. The index is accepted only when its
    /// recorded assembly identities match this resolver's freshly-loaded
    /// assemblies <em>exactly</em> (same count, same
    /// (cref:System.Reflection.AssemblyName.FullName) in the same order);
    /// Content fingerprints must also match. Same-identity reference replacements
    /// return `false` and leave the resolver on the cold path.
    /// Runtime assemblies without immutable image snapshots cannot verify an index.
    /// Must be called before the first resolution so the warm index is in place
    /// for binding.
    /// @param index The candidate metadata index.
    /// @returns `true` when the index was adopted; otherwise `false`.
    func TryUseMetadataIndex(index ReferenceMetadataIndex?) bool {
        using let measurement = CompilationMeasurements.BeginPhase("references.metadata-index-adopt")
        if index == nil || index.AssemblyIdentities.Length != assemblies.Length {
            return false
        }
        for var i = 0; i < assemblies.Length; i++ {
            if !string.Equals(
                index.AssemblyIdentities[i],
                assemblies[i].GetName().FullName,
                StringComparison.Ordinal
            ) ||
                string.IsNullOrEmpty(index.ContentFingerprints[i]) || !string.Equals(
                index.ContentFingerprints[i],
                GetReferenceContentFingerprint(assemblies[i]),
                StringComparison.Ordinal
            ) {
                return false
            }
        }
        Volatile.Write(&warmNameIndex, index.ToNameIndex())
        CompilationMeasurements.Count("references.metadata-index-adoptions")
        return true
    }

    private func GetReferenceContentFingerprint(assembly Assembly) string {
        if AssemblyContentFingerprints.TryGetValue(assembly, out var fingerprint) {
            return assembly.ManifestModule.ModuleVersionId.ToString("N") + ":" + fingerprint.Value
        }
        // Runtime assemblies have no immutable image snapshot here. A later disk read cannot verify their loaded bytes.
        return string.Empty
    }

    /// Returns whether the reference set contains at least one type below the
    /// specified CLR namespace.
    /// @param namespaceName The fully-qualified namespace name.
    /// @returns Whether the namespace is present in the reference set.
    internal func ContainsNamespace(namespaceName string) bool -> !string.IsNullOrEmpty(namespaceName) &&
        (
        if Volatile.Read(&warmNameIndex) == nil {
            typeNameIndex.Value.Namespaces
        } else {
            namespaceIndex
        }
    )
        .Value
        .Contains(namespaceName)

    internal func HasTypeNameAtAnyArity(
        fullName string,
        consumerAssemblyName string? = nil,
        hasExplicitConsumerAssemblyName bool = false
    ) bool {
        let effectiveConsumer = if hasExplicitConsumerAssemblyName {
            consumerAssemblyName
        } else {
            consumerAssemblyName ?? CurrentAssemblyName
        }
        return (
            if Volatile.Read(&warmNameIndex) == nil {
                typeNameIndex.Value.ArityInsensitiveNames
            } else {
                arityInsensitiveTypeNames
            }
        )
            .Value
            .TryGetValue(fullName, out var candidates) && candidates.Any(
            (candidate string) -> TryResolveType(candidate, effectiveConsumer, out _)
        )
    }

    /// Gets the positive generic arities of accessible CLR types matching [`fullName`](paramref),
    /// sorted in ascending order (#6282).
    internal func GetGenericArities(
        fullName string,
        consumerAssemblyName string? = nil,
        hasExplicitConsumerAssemblyName bool = false
    ) ImmutableArray[int32] {
        if string.IsNullOrEmpty(fullName) {
            return ImmutableArray[int32].Empty
        }
        let arityMap = (
            if Volatile.Read(&warmNameIndex) == nil {
                typeNameIndex.Value.ArityInsensitiveNames
            } else {
                arityInsensitiveTypeNames
            }
        ).Value
        if !arityMap.TryGetValue(fullName, out var candidates) || candidates.IsDefaultOrEmpty {
            return ImmutableArray[int32].Empty
        }
        let effectiveConsumer = if hasExplicitConsumerAssemblyName {
            consumerAssemblyName
        } else {
            consumerAssemblyName ?? CurrentAssemblyName
        }
        var arities SortedSet[int32]? = nil
        for candidate in candidates {
            if TryParseTrailingMetadataGenericArity(candidate, out var arity) &&
                TryResolveType(candidate, effectiveConsumer, out var resolved) &&
                resolved.IsGenericTypeDefinition {
                arities ??= SortedSet[int32]()
                arities.Add(arity)
            }
        }
        if arities == nil || arities.Count == 0 {
            return ImmutableArray[int32].Empty
        }
        return arities.ToImmutableArray()
    }

    /// Gets the positive metadata generic arities of nested types named [`simpleName`](paramref)
    /// declared on [`containingType`](paramref) or its base types, sorted in ascending order (#6282).
    internal func GetNestedGenericArities(containingType Type?, simpleName string) ImmutableArray[int32] {
        if containingType == nil || string.IsNullOrEmpty(simpleName) {
            return ImmutableArray[int32].Empty
        }
        var arities SortedSet[int32]? = nil
        try {
            var current Type? = containingType
            while current != nil {
                let lookupType = if current.IsConstructedGenericType {
                    current.GetGenericTypeDefinition()
                } else {
                    current
                }
                for nested in lookupType.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic) {
                    if !ImportedExtensionBlockMetadata.IsSyntheticExtensionType(nested) &&
                        TryParseMetadataGenericArity(nested.Name, simpleName, out var arity) {
                        arities ??= SortedSet[int32]()
                        arities.Add(arity)
                    }
                }
                current = current.BaseType
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            // Keep any arities found on accessible base levels.

        } catch (FileNotFoundException) {
            // Keep any arities found on accessible base levels.

        } catch (BadImageFormatException) {
            // Keep any arities found on accessible base levels.

        } catch (NotSupportedException) {
            // Keep any arities found on accessible base levels.

        }
        if arities == nil || arities.Count == 0 {
            return ImmutableArray[int32].Empty
        }
        return arities.ToImmutableArray()
    }

    private func TryParseTrailingMetadataGenericArity(metadataName string, out arity int32) bool {
        arity = 0
        var suffix = metadataName.Length
        while suffix > 0 && char.IsAsciiDigit(metadataName[suffix - 1]) {
            suffix--
        }
        if suffix <= 0 || suffix >= metadataName.Length || metadataName[suffix - 1] != '`' {
            return false
        }
        var parsed = 0
        for var i = suffix; i < metadataName.Length; i++ {
            let ch = metadataName[i]
            if parsed > (int32.MaxValue - int32(ch - '0')) / 10 {
                return false
            }
            parsed = parsed * 10 + int32(ch - '0')
        }
        arity = parsed
        return arity > 0
    }

    private func TryParseMetadataGenericArity(metadataName string, baseName string, out arity int32) bool {
        arity = 0
        if metadataName.Length <= baseName.Length + 1 || !metadataName.StartsWith(baseName, StringComparison.Ordinal) ||
            metadataName[baseName.Length] != '`' ||
            metadataName.LastIndexOf('`') != baseName.Length {
            return false
        }
        return TryParseTrailingMetadataGenericArity(metadataName, out arity)
    }

    private func BuildArityInsensitiveTypeNames() Dictionary[string, ImmutableArray[string]] ->
    BuildArityInsensitiveTypeNamesForNames(cast[IEnumerable[string]](CurrentNameIndex().Keys))

    private func BuildNamespaceIndex() ImmutableHashSet[string] ->
    BuildNamespaceIndexForNames(cast[IEnumerable[string]](CurrentNameIndex().Keys))

    private func ComputeIsPubliclyVisible(type Type) bool {
        try {
            return !ImportedExtensionBlockMetadata.IsSyntheticExtensionType(type) && type.IsVisible
        } catch (Exception) {
            return false
        }
    }

    // Raw resolution shared by the public/internal TryResolveType overloads: it
    // performs the reference-set name lookup (warm/cold index + cache) without
    // applying the external-visibility gate, which the callers layer on top.
    private func TryResolveTypeRawEntry(fullName string, @NotNullWhen(true) out entry ResolvedTypeEntry?) bool {
        entry = nil
        if string.IsNullOrEmpty(fullName) {
            return false
        }
        let warm = Volatile.Read(&warmNameIndex)
        let useSharedPositiveCache = borrowedState != nil && warm == nil
        if borrowedState == nil || useSharedPositiveCache {
            if resolveCache.TryGetValue(fullName, out var cached) {
                if cached.Type == nil {
                    return false
                }
                entry = cached
                return true
            }
            if negativeResolveCache.ContainsKey(fullName) {
                return false
            }
        }
        // Look the name up in the name -> assembly map. The map is the adopted
        // persisted index, or else the index read from the metadata names.
        // Create the Type only for a name that is looked up.
        // A name that is not in the map is a miss.
        // If the recorded assembly cannot supply a name, scan the assemblies in order.
        let typeIndex = if warm == nil {
            typeNameIndex.Value
        } else {
            default(ReferenceTypeNameIndex?)
        }
        let nameIndex = warm ?? typeIndex!!.Names
        if nameIndex.TryGetValue(fullName, out var assemblyIndex) &&
            TryMaterializeIndexedType(fullName, assemblyIndex, typeIndex, out var indexed) {
            let resolvedEntry = ResolvedTypeEntry(indexed, ComputeIsPubliclyVisible(indexed))
            if borrowedState == nil || useSharedPositiveCache {
                resolveCache.TryAdd(fullName, resolvedEntry)
            }
            entry = resolvedEntry
            return true
        }
        if TryFindRawTypeName(fullName, typeIndex, out var rawName) && nameIndex.TryGetValue(
            rawName,
            out assemblyIndex
        ) &&
            TryMaterializeIndexedType(rawName, assemblyIndex, typeIndex, out indexed) {
            let resolvedEntry = ResolvedTypeEntry(indexed, ComputeIsPubliclyVisible(indexed))
            if borrowedState == nil || useSharedPositiveCache {
                resolveCache.TryAdd(fullName, resolvedEntry)
            }
            entry = resolvedEntry
            return true
        }
        if borrowedState != nil {
            if useSharedPositiveCache {
                negativeResolveCache.TryAdd(fullName, true)
            }
        } else {
            resolveCache.TryAdd(fullName, MissResolvedEntry)
        }
        return false
    }

    private func CurrentNameIndex() Dictionary[string, int32] -> Volatile.Read(&warmNameIndex) ??
        typeNameIndex.Value.Names

    private func TryMaterializeIndexedType(
        fullName string,
        assemblyIndex int32,
        typeIndex ReferenceTypeNameIndex?,
        @NotNullWhen(true) out type Type?
    ) bool {
        // Return a type that reflection found as it was found (assemblies with no image).
        if typeIndex != nil && typeIndex.LoadedTypes.TryGetValue(fullName, out type) {
            return true
        }
        return TryMaterializeWarmType(fullName, assemblyIndex, out type)
    }

    private func TryFindRawTypeName(
        emittedName string,
        typeIndex ReferenceTypeNameIndex?,
        @NotNullWhen(true) out rawName string?
    ) bool {
        // Canonical/dotted aliases that differ from a raw CLR name always contain '.' (nested '+')
        // or '_' (keyword suffix). Bare names without either can never match an alias.
        if emittedName.IndexOf('.') < 0 && emittedName.IndexOf('_') < 0 {
            rawName = nil
            return false
        }
        let index = if typeIndex != nil {
            typeIndex.EmittedNames
        } else {
            this.emittedTypeNameIndex
        }
        return index.Value.TryGetValue(emittedName, out rawName)
    }

    // Issue: an `internal` (non-externally-visible) type declared by a
    // *referenced* assembly is not accessible to the compilation by name, so it
    // must not satisfy a user-written type reference. gsc previously indexed
    // every type returned by `Assembly.GetTypes()` (which includes internal
    // types), letting an unqualified name such as `ThisAssembly` bind to the
    // framework-internal `System.Diagnostics.ThisAssembly` instead of failing.
    // Mirror C# accessibility: a metadata type resolves by name only when it is
    // externally visible, or when its declaring assembly grants this compilation
    // internal access via `InternalsVisibleTo`. `Type.IsVisible` already encodes
    // "public, and — for nested types — every enclosing type is public too".
    private func IsExternallyResolvable(type Type?, consumerAssemblyName string?) bool {
        if type == nil || ImportedExtensionBlockMetadata.IsSyntheticExtensionType(type) {
            return false
        }
        if type.IsVisible {
            return true
        }
        try {
            return CanAccessInternalMembers(type.Assembly, consumerAssemblyName)
        } catch (Exception) {
            // A type whose assembly cannot be inspected is conservatively
            // treated as inaccessible by name.
            return false
        }
    }

    private func TryMaterializeWarmType(fullName string, assemblyIndex int32, @NotNullWhen(true) out type Type?) bool {
        type = nil
        if assemblyIndex >= 0 && assemblyIndex < assemblies.Length {
            type = SafeGetType(assemblies[assemblyIndex], fullName)
            if type != nil {
                return true
            }
        }
        for asm in assemblies {
            type = SafeGetType(asm, fullName)
            if type != nil {
                return true
            }
        }
        return false
    }

    /// A (cref:MetadataAssemblyResolver) that resolves from a supplied
    /// set of images indexed by their metadata assembly names and, when
    /// that fails, degrades gracefully: instead of allowing the
    /// (cref:MetadataLoadContext) to surface an exception for an
    /// unresolved transitive dependency, it records the offending simple name
    /// and returns `null` so the caller can skip the affected
    /// member (issue #340). The recorded names feed the
    /// (cref:MissingTransitiveReferences) diagnostic surface.
    internal class FallbackMetadataAssemblyResolver : MetadataAssemblyResolver {
        internal struct CapturedReferenceFile {
            internal let FullPath string
            internal let Bytes[]uint8
            internal let LastWriteTimeUtcTicks int64
            internal let Sha256 string

            internal init(fullPath string, bytes[]uint8, lastWriteTimeUtcTicks int64, sha256 string) {
                FullPath = fullPath
                Bytes = bytes
                LastWriteTimeUtcTicks = lastWriteTimeUtcTicks
                Sha256 = sha256
            }
        }

        private let assemblyBytes Dictionary[string, []uint8] = Dictionary[string, []uint8](
            StringComparer.OrdinalIgnoreCase
        )
        private let assemblyPaths Dictionary[string, string] = Dictionary[string, string](
            StringComparer.OrdinalIgnoreCase
        )
        private let assemblyNamesByPath Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
        private let conflictingExplicitNames HashSet[string] = HashSet[string](StringComparer.OrdinalIgnoreCase)
        private let unresolved HashSet[string] = HashSet[string](StringComparer.OrdinalIgnoreCase)
        private let gate object = SystemObject()
        private let targetingPack TargetingPackEffectImages?
        private let imageLookup Func[string, ([]uint8)?]
        private let preCapturedExplicitBytes Dictionary[string, []uint8]?

        init(
            explicitPaths IEnumerable[string],
            hostPaths IEnumerable[string],
            targetingPack TargetingPackEffectImages? = nil,
            fallbackReferencePaths IEnumerable[string]? = nil,
            preCapturedExplicitBytes Dictionary[string, []uint8]? = nil
        ) {
            this.targetingPack = targetingPack
            this.imageLookup = GetImage
            this.preCapturedExplicitBytes = preCapturedExplicitBytes
            let shared = hostPaths.Select(Path.GetFullPath).ToHashSet(StringComparer.Ordinal)
            // Read each assembly into memory so no file handles are held open.
            // This prevents MSBuild CopyRefAssembly from being blocked (#853).
            for path in explicitPaths {
                RegisterPath(path, shared, isExplicit: true)
            }
            // Non-host fallback dependencies (e.g. gsi transitive sibling DLLs) use the
            // content-verified reference cache rather than SharedHostAssemblyBytes (#6371).
            if fallbackReferencePaths != nil {
                for path in fallbackReferencePaths {
                    RegisterPath(path, shared, isExplicit: false)
                }
            }
            for path in hostPaths {
                RegisterPath(path, shared, isExplicit: false)
            }
        }

        private func RegisterPath(path string, shared HashSet[string], isExplicit bool) {
            let fullPath = Path.GetFullPath(path)
            if assemblyNamesByPath.ContainsKey(fullPath) {
                return
            }
            try {
                // Skip loading full host implementation DLL bytes when an explicit reference
                // already supplies the same simple name. Read only the assembly name from the
                // PE metadata header and close the stream immediately (#853).
                if !isExplicit && shared.Contains(fullPath) && !SharedHostAssemblyBytes.ContainsKey(fullPath) {
                    let hostSimpleName = SharedHostAssemblySimpleNames.GetOrAdd(
                        fullPath,
                        ReadAssemblySimpleNameFromDisk
                    )
                    if hostSimpleName == nil {
                        return
                    }
                    assemblyNamesByPath[fullPath] = hostSimpleName
                    if assemblyBytes.ContainsKey(hostSimpleName) {
                        return
                    }
                    let hostBytes = SharedHostAssemblyBytes.GetOrAdd(fullPath, ReadAssemblyBytes)
                    assemblyBytes[hostSimpleName] = hostBytes
                    assemblyPaths[hostSimpleName] = fullPath
                    return
                }
                let bytes = if isExplicit && preCapturedExplicitBytes != nil && preCapturedExplicitBytes.TryGetValue(
                    fullPath,
                    out var captured
                ) {
                    captured
                } else if shared.Contains(fullPath) {
                    SharedHostAssemblyBytes.GetOrAdd(fullPath, ReadAssemblyBytes)
                } else {
                    GetOrReadSharedReferenceBytes(fullPath)
                }
                using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(bytes))
                if !pe.HasMetadata {
                    return
                }
                let reader = pe.GetMetadataReader()
                if !reader.IsAssembly {
                    return
                }
                let simpleName = reader.GetString(reader.GetAssemblyDefinition().Name)
                assemblyNamesByPath[fullPath] = simpleName
                // Keep the first supplied image for each name, before host fallback images.
                if assemblyBytes.TryGetValue(simpleName, out var existing) {
                    if isExplicit && !existing.AsSpan().SequenceEqual(bytes) {
                        conflictingExplicitNames.Add(simpleName)
                    }
                } else {
                    assemblyBytes[simpleName] = bytes
                    assemblyPaths[simpleName] = fullPath
                }
            } catch (ex Exception) when ex is IOException ||
                ex is UnauthorizedAccessException ||
                ex is BadImageFormatException {
                // Skip files that can't be read.

            }
        }

        prop ConflictingExplicitNames ImmutableHashSet[string] -> conflictingExplicitNames.ToImmutableHashSet(
            StringComparer.OrdinalIgnoreCase
        )

        func TryGetOriginalPath(simpleName string, @NotNullWhen(true) out path string?) bool {
            if !string.IsNullOrEmpty(simpleName) {
                return assemblyPaths.TryGetValue(simpleName, out path)
            }
            path = nil
            return false
        }

        prop UnresolvedSimpleNames IEnumerable[string] {
            get {
                lock gate {
                    return unresolved.ToArray()
                }
            }
        }

        /// Loads an assembly by path into the given (cref:MetadataLoadContext)
        /// using in-memory bytes (no file handle held open).
        func LoadFromPath(context MetadataLoadContext, path string) Assembly {
            var asm Assembly
            var originalPath = path
            let bytes = GetImageFromPath(path)
            if bytes != nil {
                asm = context.LoadFromByteArray(bytes)
                ReferenceResolver.RegisterAssemblyContentFingerprint(asm, bytes, imageLookup, targetingPack)
                originalPath = assemblyPaths[assemblyNamesByPath[Path.GetFullPath(path)]]
            } else {
                // Fallback: use pre-captured bytes when available, else read without holding file locks (#853, #6323, #5145).
                let fullPath = Path.GetFullPath(path)
                let buffer = if preCapturedExplicitBytes != nil && preCapturedExplicitBytes.TryGetValue(
                    fullPath,
                    out var captured
                ) {
                    captured
                } else {
                    GetOrReadSharedReferenceBytes(fullPath)
                }
                asm = context.LoadFromByteArray(buffer)
                ReferenceResolver.RegisterAssemblyContentFingerprint(asm, buffer, imageLookup, targetingPack)
            }
            ReferenceResolver.RegisterAssemblyOriginalPath(asm, originalPath)
            return asm
        }

        /// Gets the image of the assembly this resolver supplies for a simple name, or `null`
        /// when it supplies none. A type forwarded to an assembly it cannot supply cannot be loaded.
        func GetImage(simpleName string)([]uint8)? {
            if assemblyBytes.TryGetValue(simpleName, out var image) {
                return image
            }
            return nil
        }

        func GetImageFromPath(path string)([]uint8)? {
            if assemblyNamesByPath.TryGetValue(Path.GetFullPath(path), out var simpleName) {
                return GetImage(simpleName)
            }
            return nil
        }

        func GetAssemblyNameFromPath(path string) string? {
            if assemblyNamesByPath.TryGetValue(Path.GetFullPath(path), out var simpleName) {
                return simpleName
            }
            return nil
        }

        /// Whether this resolver holds an image for [`simpleName`](paramref), so that
        /// (cref:Resolve) can answer it. A `false` answer is what makes the context raise
        /// (cref:FileNotFoundException) for the name.
        /// @param simpleName The simple assembly name.
        /// @returns `true` when an image is held for the name.
        func HasImage(simpleName string) bool -> !string.IsNullOrEmpty(simpleName) && assemblyBytes.ContainsKey(
            simpleName
        )

        /// Records [`simpleName`](paramref) as unresolved, as (cref:Resolve) does when it
        /// returns `null`.
        /// @param simpleName The simple assembly name.
        func RecordUnresolved(simpleName string) {
            if !string.IsNullOrEmpty(simpleName) {
                lock gate {
                    unresolved.Add(simpleName)
                }
            }
        }

        override func Resolve(context MetadataLoadContext, assemblyName AssemblyName) Assembly? {
            let simpleName = assemblyName?.Name
            if !string.IsNullOrEmpty(simpleName) && assemblyBytes.TryGetValue(simpleName, out var bytes) {
                try {
                    let asm = context.LoadFromByteArray(bytes)
                    ReferenceResolver.RegisterAssemblyContentFingerprint(asm, bytes, imageLookup, targetingPack)
                    if assemblyPaths.TryGetValue(simpleName, out var originalPath) {
                        ReferenceResolver.RegisterAssemblyOriginalPath(asm, originalPath)
                    }
                    return asm
                } catch (ex Exception) when ex is FileNotFoundException ||
                    ex is FileLoadException ||
                    ex is BadImageFormatException {
                    // Fall through to record-and-degrade below.

                }
            }
            if !string.IsNullOrEmpty(simpleName) {
                lock gate {
                    unresolved.Add(simpleName)
                }
            }
            // Returning null lets MetadataLoadContext raise a load failure only
            // if a member actually depends on this assembly; the per-member
            // tolerance in ClrOverloadResolution then skips that member rather than
            // aborting the whole lookup.
            return nil
        }

        private class SharedReferenceImageEntry {
            init(image WeakReference[[]uint8], lastAccess int64) {
                Image = image
                LastAccess = lastAccess
            }

            prop Image WeakReference[[]uint8] {
                get;
            }

            var LastAccess int64
        }

        shared {
            private const MaxSharedReferenceImageEntries int32 = 1024
            internal const SharedReferencePruneInterval int32 = 64
            private const SharedReferenceVerifyBufferSize int32 = 65536
            private let SharedHostAssemblyBytes ConcurrentDictionary[string, []uint8] = ConcurrentDictionary[
                string,
                []uint8
            ](StringComparer.Ordinal)
            private let SharedHostAssemblySimpleNames ConcurrentDictionary[string, string?] = ConcurrentDictionary[
                string,
                string?
            ](StringComparer.Ordinal)
            // #6323, #6399: weak-value, content-verified cache deduplicating immutable non-host
            // reference assembly buffers across resolvers without holding file locks (ADR-0209).
            private let SharedReferenceGate object = SystemObject()
            private let SharedReferenceAssemblyBytes Dictionary[string, SharedReferenceImageEntry] = Dictionary[
                string,
                SharedReferenceImageEntry
            ](
                if OperatingSystem.IsWindows() {
                    StringComparer.OrdinalIgnoreCase
                } else {
                    StringComparer.Ordinal
                }
            )
            private var sharedReferenceAccessCounter int64 = 0
            private var sharedReferenceInsertsSincePrune int32 = 0

            internal func ContainsSharedReferenceImageEntry(path string) bool {
                let fullPath = Path.GetFullPath(path)
                lock SharedReferenceGate {
                    return SharedReferenceAssemblyBytes.ContainsKey(fullPath)
                }
            }

            internal func ClearSharedHostAssemblyBytes() {
                SharedHostAssemblyBytes.Clear()
                SharedHostAssemblySimpleNames.Clear()
                lock SharedReferenceGate {
                    SharedReferenceAssemblyBytes.Clear()
                    sharedReferenceInsertsSincePrune = 0
                }
            }

            internal func GetOrReadSharedHostBytes(fullPath string)[]uint8 -> SharedHostAssemblyBytes.GetOrAdd(
                fullPath,
                ReadAssemblyBytes
            )

            internal func IsExactSharedHostBytes(fullPath string, bytes[]uint8) bool ->
            SharedHostAssemblyBytes.TryGetValue(fullPath, out var cached) && object.ReferenceEquals(cached, bytes)

            internal func GetOrReadSharedReferenceBytes(fullPath string)[]uint8 -> GetOrReadSharedReferenceBytes(
                fullPath,
                OpenReadSharedFileStream
            )

            internal func GetOrReadSharedReferenceBytes(fullPath string, openStream Func[string, Stream])[]uint8 {
                var existingEntry SharedReferenceImageEntry? = nil
                var candidate([]uint8)? = nil
                lock SharedReferenceGate {
                    if SharedReferenceAssemblyBytes.TryGetValue(fullPath, out var existing) &&
                        existing.Image.TryGetTarget(out var cached) {
                        existingEntry = existing
                        candidate = cached
                    }
                }
                // Verify or read outside the lock so disk I/O never blocks other resolvers
                // and no file handle stays open (ADR-0209). Direct byte comparison prevents
                // stale reads when an overwrite keeps the same length and mtime (#6399).
                let loadedBytes = VerifyOrReadReferenceBytes(fullPath, candidate, openStream, out var matchedCandidate)
                if matchedCandidate {
                    lock SharedReferenceGate {
                        sharedReferenceAccessCounter++
                        if existingEntry != nil {
                            existingEntry.LastAccess = sharedReferenceAccessCounter
                        }
                    }
                    return loadedBytes
                }
                lock SharedReferenceGate {
                    if SharedReferenceAssemblyBytes.TryGetValue(fullPath, out var raced) && raced.Image.TryGetTarget(
                        out var racedBytes
                    ) &&
                        racedBytes.AsSpan().SequenceEqual(loadedBytes) {
                        sharedReferenceAccessCounter++
                        raced.LastAccess = sharedReferenceAccessCounter
                        return racedBytes
                    }
                    sharedReferenceAccessCounter++
                    SharedReferenceAssemblyBytes[fullPath] = SharedReferenceImageEntry(
                        WeakReference[[]uint8](loadedBytes),
                        sharedReferenceAccessCounter
                    )
                    sharedReferenceInsertsSincePrune++
                    if sharedReferenceInsertsSincePrune >= SharedReferencePruneInterval ||
                        SharedReferenceAssemblyBytes.Count > MaxSharedReferenceImageEntries {
                        PruneSharedReferenceImages_Locked()
                    }
                }
                return loadedBytes
            }

            internal func CaptureReferenceFile(fullPath string) CapturedReferenceFile {
                var existingEntry SharedReferenceImageEntry? = nil
                var candidate([]uint8)? = nil
                var candidateFromHost = false
                if SharedHostAssemblyBytes.TryGetValue(fullPath, out var hostCached) {
                    candidate = hostCached
                    candidateFromHost = true
                } else {
                    lock SharedReferenceGate {
                        if SharedReferenceAssemblyBytes.TryGetValue(fullPath, out var existing) &&
                            existing.Image.TryGetTarget(out var cached) {
                            existingEntry = existing
                            candidate = cached
                        }
                    }
                }
                var mtimeTicks int64 = 0
                let loadedBytes = VerifyOrReadReferenceBytesWithTimestamp(
                    fullPath,
                    candidate,
                    out var matchedCandidate,
                    out mtimeTicks
                )
                if matchedCandidate {
                    if !candidateFromHost {
                        lock SharedReferenceGate {
                            sharedReferenceAccessCounter++
                            if existingEntry != nil {
                                existingEntry.LastAccess = sharedReferenceAccessCounter
                            }
                        }
                    }
                    return CapturedReferenceFile(
                        fullPath,
                        loadedBytes,
                        mtimeTicks,
                        ReferenceResolver.GetOrComputeImageSha256(loadedBytes)
                    )
                }
                var canonicalBytes = loadedBytes
                lock SharedReferenceGate {
                    if SharedReferenceAssemblyBytes.TryGetValue(fullPath, out var raced) && raced.Image.TryGetTarget(
                        out var racedBytes
                    ) &&
                        racedBytes.AsSpan().SequenceEqual(loadedBytes) {
                        sharedReferenceAccessCounter++
                        raced.LastAccess = sharedReferenceAccessCounter
                        canonicalBytes = racedBytes
                    } else {
                        sharedReferenceAccessCounter++
                        SharedReferenceAssemblyBytes[fullPath] = SharedReferenceImageEntry(
                            WeakReference[[]uint8](loadedBytes),
                            sharedReferenceAccessCounter
                        )
                        sharedReferenceInsertsSincePrune++
                        if sharedReferenceInsertsSincePrune >= SharedReferencePruneInterval ||
                            SharedReferenceAssemblyBytes.Count > MaxSharedReferenceImageEntries {
                            PruneSharedReferenceImages_Locked()
                        }
                    }
                }
                return CapturedReferenceFile(
                    fullPath,
                    canonicalBytes,
                    mtimeTicks,
                    ReferenceResolver.GetOrComputeImageSha256(canonicalBytes)
                )
            }

            private func OpenReadSharedFileStream(path string) Stream -> FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete
            )

            private func VerifyOrReadReferenceBytesWithTimestamp(
                fullPath string,
                candidate([]uint8)?,
                out matchedCandidate bool,
                out lastWriteTimeUtcTicks int64
            )[]uint8 {
                matchedCandidate = false
                using let stream = FileStream(
                    fullPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete
                )
                lastWriteTimeUtcTicks = File.GetLastWriteTimeUtc(stream.SafeFileHandle).Ticks
                return VerifyOrReadStreamBytes(stream, candidate, out matchedCandidate)
            }

            private func VerifyOrReadReferenceBytes(
                fullPath string,
                candidate([]uint8)?,
                openStream Func[string, Stream],
                out matchedCandidate bool
            )[]uint8 {
                matchedCandidate = false
                using let stream = openStream(fullPath)
                return VerifyOrReadStreamBytes(stream, candidate, out matchedCandidate)
            }

            private func VerifyOrReadStreamBytes(stream Stream, candidate([]uint8)?, out matchedCandidate bool)[]uint8 {
                matchedCandidate = false
                let initialLength = stream.Length
                if candidate == nil || initialLength != int64(candidate.Length) {
                    return ReadStreamBytes(stream, initialLength)
                }
                let bufferSize = if candidate.Length == 0 {
                    1
                } else {
                    Math.Min(candidate.Length, SharedReferenceVerifyBufferSize)
                }
                let buffer = ArrayPool[uint8].Shared.Rent(bufferSize)
                try {
                    var offset = 0
                    var mismatchRead = 0
                    var matched = true
                    while offset < candidate.Length {
                        let remaining = candidate.Length - offset
                        let toRead = Math.Min(buffer.Length, remaining)
                        let read = stream.Read(buffer, 0, toRead)
                        if read == 0 {
                            throw EndOfStreamException("Reference assembly image was truncated while reading.")
                        }
                        if !buffer.AsSpan(0, read).SequenceEqual(candidate.AsSpan(offset, read)) {
                            matched = false
                            mismatchRead = read
                            break
                        }
                        offset += read
                    }
                    if matched {
                        let extra = stream.Read(buffer, 0, 1)
                        if extra != 0 {
                            matched = false
                            mismatchRead = extra
                        }
                    }
                    if matched {
                        matchedCandidate = true
                        return candidate
                    }
                    return ReadRemainingAfterMismatch(stream, initialLength, candidate, offset, buffer, mismatchRead)
                } finally {
                    ArrayPool[uint8].Shared.Return(buffer)
                }
            }

            private func PruneSharedReferenceImages_Locked() {
                sharedReferenceInsertsSincePrune = 0
                var deadKeys List[string]? = nil
                for kv in SharedReferenceAssemblyBytes {
                    if !kv.Value.Image.TryGetTarget(out _) {
                        if deadKeys == nil {
                            deadKeys = List[string]()
                        }
                        deadKeys.Add(kv.Key)
                    }
                }
                if deadKeys != nil {
                    for deadKey in deadKeys {
                        SharedReferenceAssemblyBytes.Remove(deadKey)
                    }
                }
                if SharedReferenceAssemblyBytes.Count <= MaxSharedReferenceImageEntries {
                    return
                }
                let targetCount = MaxSharedReferenceImageEntries / 2
                let evictCount = SharedReferenceAssemblyBytes.Count - targetCount
                let oldest = SharedReferenceAssemblyBytes
                    .OrderBy((kv KeyValuePair[string, SharedReferenceImageEntry]) -> kv.Value.LastAccess)
                    .Take(evictCount)
                    .Select((kv KeyValuePair[string, SharedReferenceImageEntry]) -> kv.Key)
                    .ToArray()
                for key in oldest {
                    SharedReferenceAssemblyBytes.Remove(key)
                }
            }

            private func ReadRemainingAfterMismatch(
                stream Stream,
                expectedLength int64,
                matchedPrefix[]uint8,
                matchedLength int32,
                mismatchChunk[]uint8,
                mismatchLength int32
            )[]uint8 {
                let estimatedCapacity = int32(
                    Math.Min(
                        Math.Max(int64(matchedLength) + int64(mismatchLength), expectedLength),
                        int64(int32.MaxValue)
                    )
                )
                using let ms = MemoryStream(estimatedCapacity)
                if matchedLength > 0 {
                    ms.Write(matchedPrefix, 0, matchedLength)
                }
                if mismatchLength > 0 {
                    ms.Write(mismatchChunk, 0, mismatchLength)
                }
                stream.CopyTo(ms)
                if ms.Length < expectedLength {
                    throw EndOfStreamException("Reference assembly image was truncated while reading.")
                }
                if ms.Length == int64(ms.Capacity) {
                    return ms.GetBuffer()
                }
                return ms.ToArray()
            }

            private func ReadStreamBytes(stream Stream, initialLength int64)[]uint8 {
                if initialLength > int64(int32.MaxValue) {
                    throw IOException("Reference assembly image exceeds maximum supported size.")
                }
                let expected = int32(initialLength)
                let bytes = [expected]uint8
                var offset = 0
                while offset < expected {
                    let read = stream.Read(bytes, offset, expected - offset)
                    if read == 0 {
                        throw EndOfStreamException("Reference assembly image was truncated while reading.")
                    }
                    offset += read
                }
                let probe = [1]uint8
                let extra = stream.Read(probe, 0, 1)
                if extra == 0 {
                    return bytes
                }
                using let ms = MemoryStream(expected + 4096)
                ms.Write(bytes, 0, bytes.Length)
                ms.Write(probe, 0, extra)
                stream.CopyTo(ms)
                if ms.Length == int64(ms.Capacity) {
                    return ms.GetBuffer()
                }
                return ms.ToArray()
            }

            private func ReadAssemblySimpleNameFromDisk(path string) string? {
                try {
                    using let stream = OpenReadSharedFileStream(path)
                    using let pe = PEReader(stream)
                    if !pe.HasMetadata {
                        return nil
                    }
                    let reader = pe.GetMetadataReader()
                    if !reader.IsAssembly {
                        return nil
                    }
                    return reader.GetString(reader.GetAssemblyDefinition().Name)
                } catch (ex Exception) when ex is IOException ||
                    ex is UnauthorizedAccessException ||
                    ex is BadImageFormatException {
                    return nil
                }
            }

            private func ReadAssemblyBytes(path string)[]uint8 {
                using let stream = FileStream(
                    path,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete
                )
                return ReadStreamBytes(stream, stream.Length)
            }
        }
    }

    shared {
        internal const UnprojectableTypeNameKey string = "GSharp.UnprojectableTypeName"
        internal const UnprojectableAssemblyNameKey string = "GSharp.UnprojectableAssemblyName"

        internal func TryGetUnprojectableClrType(ex Exception, out info MissingAssemblyReferenceInfo) bool {
            info = default(MissingAssemblyReferenceInfo)
            if ex is InvalidOperationException &&
                ex.Data[UnprojectableTypeNameKey] is string typeName &&
                ex.Data[UnprojectableAssemblyNameKey] is string assemblyName &&
                !string.IsNullOrEmpty(typeName) && !string.IsNullOrEmpty(assemblyName) {
                info = MissingAssemblyReferenceInfo(typeName, assemblyName)
                return true
            }
            return false
        }

        private let WellKnownBclAssemblyNames[]string = []string{
            "System.Runtime",
            "System.Console",
            "System.Linq.Expressions",
            "System.Private.CoreLib",
            "mscorlib"
        }
        private let DefaultTypeNameIndexGate object = SystemObject()

        private var defaultTypeNameIndexAssemblies ImmutableArray[Assembly] = ImmutableArray[Assembly].Empty
        private var defaultTypeNameIndex Lazy[ReferenceTypeNameIndex]?

        // Process-wide registry of original on-disk paths for assemblies loaded
        // via LoadFromByteArray (whose Assembly.Location is empty). Populated by
        // FallbackMetadataAssemblyResolver and consulted by TryGetAssemblyPath /
        // AssemblyDocumentationProvider so doc-XML discovery and cross-assembly
        // navigation keep working after #853 (which switched ref-pack loading
        // from PathAssemblyResolver to LoadFromByteArray to avoid file locking).
        private let AssemblyOriginalPaths ConditionalWeakTable[Assembly, string] = ConditionalWeakTable[
            Assembly,
            string
        ]()
        private let AssemblyContentFingerprints ConditionalWeakTable[Assembly, Lazy[string]] =
        ConditionalWeakTable[Assembly, Lazy[string]]()
        // The image bytes of each assembly that was loaded from memory.
        // They give the type names from the metadata tables.
        // The fingerprint above already keeps the same array alive.
        private let AssemblyImages ConditionalWeakTable[Assembly, []uint8] = ConditionalWeakTable[Assembly, []uint8]()
        private let RawMetadataImages ConditionalWeakTable[Assembly, []uint8] = ConditionalWeakTable[
            Assembly,
            []uint8
        ]()
        private let RuntimeEffectFingerprints ConditionalWeakTable[Assembly, Lazy[string]] =
        ConditionalWeakTable[Assembly, Lazy[string]]()

        // Gives the image of an assembly by simple name, from the load context
        // that produced the assembly. Present for each assembly in AssemblyImages.
        private let AssemblyImageLookups ConditionalWeakTable[
            Assembly,
            Func[string, ([]uint8)?]
        ] = ConditionalWeakTable[Assembly, Func[string, ([]uint8)?]]()

        private func RegisterAssemblyContentFingerprint(
            assembly Assembly,
            bytes[]uint8,
            imageOf Func[string, ([]uint8)?],
            targetingPack TargetingPackEffectImages? = nil
        ) {
            if targetingPack != nil {
                TargetingPackEffectTrust.AddOrUpdate(assembly, targetingPack)
            }
            AssemblyImages.AddOrUpdate(assembly, bytes)
            AssemblyImageLookups.AddOrUpdate(assembly, imageOf)
            AssemblyContentFingerprints.GetValue(
                assembly,
                (key Assembly) -> Lazy[string](() -> Convert.ToHexString(SHA256.HashData(bytes)))
            )
        }

        // Memoizes TryResolveType results for the lifetime of this resolver.
        //
        // Each lookup without a cache iterates every assembly in `assemblies` (216
        // entries on the Oahu project) and calls Assembly.GetType. For a hit in
        // CoreLib that is ~15µs per call; for a miss (or a hit in a late-ordered
        // assembly like xunit.dll) it is ~100µs per call. Binding a real LSP
        // compilation issues thousands of TryResolveType calls — both during
        // GlobalScope (every `import` and every member access on an imported type)
        // and BoundProgram (every name lookup during body binding). Without this
        // cache the cumulative cost dwarfs the actual semantic work; with it,
        // every unique name pays the probe cost at most once per resolver lifetime.
        //
        // The cache is invalidated naturally because a new ReferenceResolver is
        // built whenever the project's .rsp changes (see ProjectState.GetCompilation).
        // A sentinel singleton stands in for "we probed and found nothing" so that
        // negative lookups are O(1) on the second call (the bulk of the binder's
        // probes are speculative "is this name a type?" queries that come back
        // empty).
        private let MissTypeSentinel Type = typeof(NotFoundSentinel)
        private let MissResolvedEntry ResolvedTypeEntry = ResolvedTypeEntry(nil, false)

        /// Recovers the on-disk path that [`assembly`](paramref) was
        /// originally loaded from. Falls back to the per-process registry that
        /// (cref:ReferenceResolver) populates whenever an assembly is read
        /// into a (cref:MetadataLoadContext) from in-memory bytes (so
        /// MSBuild's `CopyRefAssembly` task is not blocked — see #853 / #858),
        /// which is the case where (cref:Assembly.Location) returns the
        /// empty string. Used by
        /// `AssemblyDocumentationProvider.DiscoverXmlPath` to locate the
        /// companion XML doc file, and by
        /// `CrossAssemblyDefinitionResolver` to locate the originating
        /// sibling project / portable PDB for cross-assembly Go-to-Definition.
        /// @param assembly An assembly returned by a resolver.
        /// @param path The original on-disk path on success.
        /// @returns `true` when a non-empty path was recovered.
        func TryGetAssemblyPath(assembly Assembly?, @NotNullWhen(true) out path string?) bool {
            path = nil
            if assembly == nil {
                return false
            }
            try {
                let location = assembly.Location
                if !string.IsNullOrEmpty(location) {
                    path = location
                    return true
                }
            } catch (NotSupportedException) {
                // Dynamic / in-memory assemblies throw on Location access; fall through.

            }
            if AssemblyOriginalPaths.TryGetValue(assembly, out var registered) && !string.IsNullOrEmpty(registered) {
                path = registered
                return true
            }
            return false
        }

        internal func TryGetLoadedAssemblyImage(assembly Assembly, @NotNullWhen(true) out bytes[]?uint8) bool ->
        AssemblyImages.TryGetValue(assembly, out bytes)

        internal func RegisterAssemblyImage(assembly Assembly, imageBytes[]uint8) bool {
            let copy = [imageBytes.Length]uint8
            Buffer.BlockCopy(imageBytes, 0, copy, 0, imageBytes.Length)
            return AssemblyImages.TryAdd(assembly, copy)
        }

        internal func RegisterAssemblyImageLookup(
            assembly Assembly,
            imageOf Func[string, ([]uint8)?]
        ) bool -> AssemblyImageLookups.TryAdd(assembly, imageOf)

        internal func TryCaptureLoadedAssemblyMetadata(
            assembly Assembly,
            @NotNullWhen(true) out metadata AssemblyMetadataImage?
        ) bool {
            if AssemblyImages.TryGetValue(assembly, out var image) {
                metadata = AssemblyMetadataImage(image, isRawMetadata: false)
                return true
            }
            if RawMetadataImages.TryGetValue(assembly, out var cachedRaw) {
                metadata = AssemblyMetadataImage(cachedRaw, isRawMetadata: true)
                return true
            }
            if TryCopyRawMetadataBytes(assembly, out var rawBytes) && rawBytes is {} captured {
                let stored = RawMetadataImages.GetValue(assembly, (_ Assembly) -> captured)
                metadata = AssemblyMetadataImage(stored, isRawMetadata: true)
                return true
            }
            metadata = nil
            return false
        }

        private func TryCopyRawMetadataBytes(assembly Assembly, @NotNullWhen(true) out bytes[]?uint8) bool {
            unsafe {
                var blob *uint8 = cast[*uint8](0)
                var length int32 = 0
                if !System.Reflection.Metadata.AssemblyExtensions.TryGetRawMetadata(assembly, out blob, out length) ||
                    blob == cast[*uint8](0) ||
                    length <= 0 {
                    bytes = nil
                    return false
                }
                let copy = [length]uint8
                Marshal.Copy(IntPtr(cast[*void](blob)), copy, 0, length)
                GC.KeepAlive(assembly)
                bytes = copy
                return true
            }
        }

        internal prop SharedReferenceSweepInterval int32 -> FallbackMetadataAssemblyResolver.SharedReferencePruneInterval

        internal func ContainsSharedReferenceImageEntry(path string) bool ->
        FallbackMetadataAssemblyResolver.ContainsSharedReferenceImageEntry(path)

        internal func GetOrReadSharedReferenceBytesForTest(path string, openStream Func[string, Stream])[]uint8 ->
        FallbackMetadataAssemblyResolver.GetOrReadSharedReferenceBytes(Path.GetFullPath(path), openStream)

        internal func OpenAssemblyImage(assembly Assembly) Stream? {
            if AssemblyImages.TryGetValue(assembly, out var image) {
                return MemoryStream(image, writable: false)
            }
            if TryGetAssemblyPath(assembly, out var path) {
                // Runtime assemblies can outlive deleted fixture files. No image
                // means callers must inspect reflection metadata, not assume absence.
                try {
                    return File.OpenRead(path)
                } catch (error FileNotFoundException) {
                    return nil
                } catch (error DirectoryNotFoundException) {
                    return nil
                } catch (error UnauthorizedAccessException) {
                    return nil
                }
            }
            return nil
        }

        internal func TryCaptureReferencedAssemblyMetadata(
            origin Assembly,
            simpleName string,
            @NotNullWhen(true) out metadata AssemblyMetadataImage?,
            out resolvedOrigin Assembly?
        ) bool {
            resolvedOrigin = nil
            if AssemblyImageLookups.TryGetValue(origin, out var imageOf) {
                let image = imageOf(simpleName)
                if image != nil {
                    metadata = AssemblyMetadataImage(image, isRawMetadata: false)
                    resolvedOrigin = origin
                    return true
                }
                metadata = nil
                return false
            }
            if AssemblyLoadContext.GetLoadContext(origin) is {} originContext {
                let inOrigin = originContext.Assemblies.FirstOrDefault(
                    (candidate Assembly) -> string.Equals(
                        candidate.GetName().Name,
                        simpleName,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                if inOrigin != nil && TryCaptureLoadedAssemblyMetadata(inOrigin, out metadata) {
                    resolvedOrigin = inOrigin
                    return true
                }
                if originContext is DriverReferenceLoadContext driverAlc && driverAlc.TryResolveProbeDecision(
                    simpleName,
                    out var probedPath,
                    out var hostReused
                ) &&
                    probedPath != nil {
                    if hostReused != nil {
                        if TryCaptureLoadedAssemblyMetadata(hostReused, out metadata) {
                            resolvedOrigin = hostReused
                            return true
                        }
                        metadata = nil
                        return false
                    }
                    try {
                        metadata = AssemblyMetadataImage(
                            driverAlc.GetOrCaptureProbeBytes(probedPath),
                            isRawMetadata: false
                        )
                        resolvedOrigin = origin
                        return true
                    } catch (IOException) {
                        metadata = nil
                        return false
                    } catch (UnauthorizedAccessException) {
                        metadata = nil
                        return false
                    }
                }
                if !object.ReferenceEquals(originContext, AssemblyLoadContext.Default) {
                    let inDefault = AssemblyLoadContext
                        .Default
                        .Assemblies
                        .FirstOrDefault(
                        (candidate Assembly) -> string.Equals(
                            candidate.GetName().Name,
                            simpleName,
                            StringComparison.OrdinalIgnoreCase
                        )
                    )
                    if inDefault != nil && TryCaptureLoadedAssemblyMetadata(inDefault, out metadata) {
                        resolvedOrigin = inDefault
                        return true
                    }
                }
            } else if IsExternalMetadataLoadContextAssembly(origin) && TryGetAssemblyPath(origin, out var originPath) {
                if !string.IsNullOrEmpty(simpleName) && simpleName.IndexOfAny([]char{'/', '\\', ':'}) < 0 &&
                    !simpleName.Contains("..", StringComparison.Ordinal) {
                    let originDir = Path.GetDirectoryName(originPath)
                    if !string.IsNullOrEmpty(originDir) {
                        let beside = Path.Combine(originDir, simpleName + ".dll")
                        if File.Exists(beside) {
                            try {
                                metadata = AssemblyMetadataImage(File.ReadAllBytes(beside), isRawMetadata: false)
                                resolvedOrigin = origin
                                return true
                            } catch (IOException) { } catch (UnauthorizedAccessException) { }
                        }
                    }
                    let inDefault = AssemblyLoadContext
                        .Default
                        .Assemblies
                        .FirstOrDefault(
                        (candidate Assembly) -> string.Equals(
                            candidate.GetName().Name,
                            simpleName,
                            StringComparison.OrdinalIgnoreCase
                        )
                    )
                    if inDefault != nil && TryCaptureLoadedAssemblyMetadata(inDefault, out metadata) {
                        resolvedOrigin = inDefault
                        return true
                    }
                    let runtimeDir = RuntimeEnvironment.GetRuntimeDirectory()
                    if !string.IsNullOrEmpty(runtimeDir) {
                        let runtimeCandidate = Path.Combine(runtimeDir, simpleName + ".dll")
                        if File.Exists(runtimeCandidate) {
                            try {
                                metadata = AssemblyMetadataImage(
                                    File.ReadAllBytes(runtimeCandidate),
                                    isRawMetadata: false
                                )
                                resolvedOrigin = origin
                                return true
                            } catch (IOException) { } catch (UnauthorizedAccessException) { }
                        }
                    }
                }
            }
            metadata = nil
            return false
        }

        /// Gets a resolver that searches the runtime's currently loaded
        /// assemblies plus the well-known BCL assemblies.
        /// @remarks The result depends on the host process (ADR-0223 D3). It contains the assemblies that
        /// the process has loaded when the call runs, so a test host, a benchmark host, and `gsc` can see
        /// different types. Use (cref:ForReferencePack) for a reference set that does not depend on the host.
        /// This resolver owns no (cref:MetadataLoadContext) or collectible (cref:AssemblyLoadContext).
        /// @returns A default resolver.
        func Default() ReferenceResolver -> DefaultInHost(nil)

        /// Gets a resolver that searches the runtime's currently loaded assemblies plus the well-known BCL
        /// assemblies, with the bundled G# runtimes from a runtime directory.
        /// @remarks The result depends on the host process (ADR-0223 D3). See
        /// (cref:ResolveDriverReferencePaths) for the search order of the bundled runtimes (ADR-0223 D4).
        /// The bundled runtimes load into a collectible context that the resolver owns, and they replace host
        /// assemblies with the same simple name. Callers own the returned resolver and must call (cref:Dispose)
        /// when finished (#6275). A `null` directory gives the same result as (cref:Default).
        /// @param runtimeDirectory The folder with the bundled G# runtime assemblies, or `null`.
        /// @returns A default resolver.
        func Default(runtimeDirectory string?) ReferenceResolver {
            if string.IsNullOrEmpty(runtimeDirectory) {
                return DefaultInHost(nil)
            }
            let runtimes = ResolveDriverReferencePaths(Array.Empty[string](), runtimeDirectory)
            let runtimeNames = HashSet[string](StringComparer.OrdinalIgnoreCase)
            for path in runtimes {
                let name = AssemblyName.GetAssemblyName(path).Name
                if name != nil {
                    runtimeNames.Add(name)
                }
            }
            let host = BuildHostAssemblies().RemoveAll((a Assembly) -> runtimeNames.Contains(a.GetName().Name ?? ""))
            return WithRuntimeReferences(runtimes, host)
        }

        /// The resolver of (cref:Default): it loads the bundled runtimes into the default load context.
        /// A runtime that the process has already loaded, from any file, stays the one that it loaded.
        /// `gsi` uses it with GSHARP_SDK_TOOLS_DIR to keep the search order of ADR-0207.
        /// @param runtimeDirectory The folder with the bundled G# runtime assemblies, or `null`.
        /// @returns A default resolver.
        internal func DefaultInHost(runtimeDirectory string?) ReferenceResolver {
            for path in ResolveDriverReferencePaths(Array.Empty[string](), runtimeDirectory) {
                try {
                    // Deliberately load here: BuildHostAssemblies excludes DriverReferenceLoadContext assemblies.
                    let _ = AssemblyLoadContext.Default.LoadFromAssemblyPath(path)
                } catch (ex Exception) when ex is FileLoadException || ex is BadImageFormatException {
                    // Already loaded or corrupt; leave it unavailable to the resolver.

                }
            }
            let assemblies = BuildHostAssemblies()
            let created = ReferenceResolver(
                assemblies,
                metadataContext: nil,
                missingTransitiveReferences: ImmutableArray[string].Empty,
                typeNameIndex: GetDefaultTypeNameIndex(assemblies)
            )
            AttachHostImageSet(created)
            return created
        }

        /// Resolves the references supplied to a driver and appends the bundled
        /// Gsharp.Extensions, Gsharp.Runtime.Channels, and Gsharp.Runtime.Values assemblies when they are
        /// available.
        /// @param referencePaths Explicit reference paths.
        /// @returns The effective reference paths.
        func ResolveDriverReferencePaths(referencePaths IEnumerable[string]?) IReadOnlyList[string] ->
        ResolveDriverReferencePaths(referencePaths, nil)

        /// Resolves the references supplied to a driver and appends the bundled
        /// Gsharp.Extensions, Gsharp.Runtime.Channels, and Gsharp.Runtime.Values assemblies when they are
        /// available.
        /// @remarks ADR-0223 D4: the bundled runtime search order is the runtime directory, then the folder
        /// beside the application, then the `GSHARP_SDK_TOOLS_DIR` variable. In the runtime directory, the
        /// search uses the SDK layout (`extensions/`, `channels/`, and `values/`) first, then the folder
        /// itself. The variable names an SDK `tools/` folder. A file that is not portable IL is skipped. The
        /// compiler keeps no process-wide runtime directory, so two hosts in one process can use different
        /// SDK versions.
        /// @param referencePaths Explicit reference paths.
        /// @param runtimeDirectory The folder with the bundled G# runtime assemblies, or `null`. It can be
        /// the `tools/` folder of the SDK package or the `runtimes/gsharp/` folder of the Gsharp.Compiler
        /// package.
        /// @returns The effective reference paths.
        func ResolveDriverReferencePaths(referencePaths IEnumerable[string]?, runtimeDirectory string?) IReadOnlyList[
            string
        ] -> ResolveDriverReferencePaths(referencePaths, runtimeDirectory, useSdkToolsVariable: true)

        /// Resolves driver references with a choice about the `GSHARP_SDK_TOOLS_DIR` fallback.
        /// @param referencePaths Explicit reference paths.
        /// @param runtimeDirectory The folder with the bundled G# runtime assemblies, or `null`.
        /// @param useSdkToolsVariable `false` when the caller already chose between its own switch and the
        /// variable, as `gsc` does with /sdktoolsdir:.
        /// @returns The effective reference paths.
        internal func ResolveDriverReferencePaths(
            referencePaths IEnumerable[string]?,
            runtimeDirectory string?,
            useSdkToolsVariable bool
        ) IReadOnlyList[string] {
            let paths = List[string]()
            if referencePaths != nil {
                for path in referencePaths {
                    if !string.IsNullOrWhiteSpace(path) {
                        paths.Add(path)
                    }
                }
            }
            let baseDirectory = AppContext.BaseDirectory
            AppendBundledPath(paths, FindBundledExtensionPath(baseDirectory, runtimeDirectory, useSdkToolsVariable))
            AppendBundledPath(
                paths,
                FindBundledChannelsRuntimePath(baseDirectory, runtimeDirectory, useSdkToolsVariable)
            )
            AppendBundledPath(paths, FindBundledValuesRuntimePath(baseDirectory, runtimeDirectory, useSdkToolsVariable))
            return paths
        }

        /// Validates explicit driver references before implicit bundled references
        /// are appended.
        /// @param referencePaths Explicit reference paths.
        /// @param error A command-line error when validation fails.
        /// @returns `true` when every reference is a readable .NET assembly.
        func TryValidateDriverReferencePaths(referencePaths IEnumerable[string], out error string) bool {
            for path in referencePaths {
                if string.IsNullOrWhiteSpace(path) {
                    error = "/reference requires a path."
                    return false
                }
                try {
                    let fullPath = Path.GetFullPath(path)
                    if !File.Exists(fullPath) {
                        error = "Unable to load reference '$path': file does not exist."
                        return false
                    }
                    let _ = AssemblyName.GetAssemblyName(fullPath)
                } catch (BadImageFormatException) {
                    error = "Unable to load reference '$path': file is not a valid .NET assembly."
                    return false
                } catch (ex Exception) when ex is ArgumentException ||
                    ex is IOException ||
                    ex is NotSupportedException ||
                    ex is UnauthorizedAccessException {
                    error = "Unable to load reference '$path': ${ex.Message}"
                    return false
                }
            }
            error = string.Empty
            return true
        }

        /// Gets a resolver for evaluated code by loading explicit references into
        /// a collectible runtime context rather than a metadata-only context.
        /// @remarks The result depends on the host process (ADR-0223 D3). It contains the assemblies that
        /// the process has loaded when the call runs, in addition to the supplied references.
        /// Ownership (#6275): the caller owns the returned resolver and its collectible
        /// (cref:AssemblyLoadContext) and must call (cref:Dispose) when finished.
        /// @param referencePaths Paths to runtime assemblies.
        /// @returns A resolver over the loaded assemblies and host BCL.
        func WithRuntimeReferences(referencePaths IEnumerable[string]?) ReferenceResolver -> WithRuntimeReferences(
            referencePaths,
            default(ImmutableArray[Assembly])
        )

        /// Captures the assemblies that the host process has loaded (ADR-0223 D3).
        /// @remarks Call it once before work starts, as `gsc` does. Compiler work can load more
        /// implementation assemblies into the process. Give the snapshot to
        /// (cref:WithRuntimeReferences) so that each resolver sees the same host assemblies.
        /// @returns The host assemblies that a runtime resolver can use.
        func CaptureHostAssemblies() ImmutableArray[Assembly] -> BuildHostAssemblies()

        /// Gets a resolver for evaluated code over the supplied references and a host snapshot.
        /// @remarks The result depends on the host process (ADR-0223 D3). The snapshot fixes which host
        /// assemblies the resolver contains. A default snapshot captures the host assemblies when the call runs.
        /// A supplied reference replaces a snapshot assembly that has the same full name.
        /// Ownership (#6275): the caller owns the returned resolver and its collectible
        /// (cref:AssemblyLoadContext) and must call (cref:Dispose) when finished.
        /// @param referencePaths Paths to runtime assemblies.
        /// @param hostSnapshot The result of (cref:CaptureHostAssemblies), or a default array.
        /// @returns A resolver over the snapshot and the loaded references.
        func WithRuntimeReferences(
            referencePaths IEnumerable[string]?,
            hostSnapshot ImmutableArray[Assembly]
        ) ReferenceResolver {
            let runtimeContext = DriverReferenceLoadContext()
            let runtimeAssemblies = List[Assembly]()
            let seenCanonicalPaths = HashSet[string](StringComparer.Ordinal)
            let explicitBytesByName = Dictionary[string, []uint8](StringComparer.OrdinalIgnoreCase)
            let conflictingExplicitNames = HashSet[string](StringComparer.OrdinalIgnoreCase)
            if referencePaths != nil {
                for path in referencePaths {
                    if string.IsNullOrWhiteSpace(path) {
                        continue
                    }
                    let fullPath = Path.GetFullPath(path)
                    var explicitName string? = nil
                    var explicitBytes[]?uint8 = nil
                    let isCanonicalValuesOwner = TryReadAssemblySimpleName(
                        fullPath,
                        out explicitName,
                        out explicitBytes
                    ) &&
                        explicitName != nil &&
                        explicitBytes != nil &&
                        string.Equals(explicitName, NativeSliceTypes.AssemblyName, StringComparison.OrdinalIgnoreCase)
                    if isCanonicalValuesOwner {
                        if !seenCanonicalPaths.Add(fullPath) {
                            continue
                        }
                        if explicitBytesByName.TryGetValue(explicitName!!, out var existingBytes) {
                            if !existingBytes.AsSpan().SequenceEqual(explicitBytes!!) {
                                conflictingExplicitNames.Add(explicitName!!)
                            }
                            runtimeContext.AddProbeDirectory(fullPath)
                            continue
                        }
                    }
                    // Issue #3818: a reference the host has ALREADY loaded from
                    // this exact path must resolve to the host's instance, not to
                    // a second private copy. Loading it again into the driver
                    // context mints a rival identity for every type in it, and any
                    // Type that leaks between two compilations in one process
                    // (through the binder's process-wide symbol/member caches) then
                    // becomes a cross-context type: `MakeGenericMethod` rejects it,
                    // the only candidate is dropped, and the call reports the
                    // opaque "Cannot find function <name>" — order-dependently,
                    // because it needs an earlier compilation to have created the
                    // rival copy. Same file plus same identity means reuse is
                    // always safe; a genuinely different assembly does not match by
                    // path and is still loaded privately.
                    let assembly = if isCanonicalValuesOwner {
                        runtimeContext.LoadOrGetLoadedReference(fullPath, explicitBytes!!)
                    } else {
                        let reused Assembly? = TryReuseHostLoadedAssembly(fullPath)
                        if reused != nil {
                            runtimeContext.AddProbeDirectory(fullPath)
                        }
                        reused ?? runtimeContext.LoadReference(fullPath, explicitBytes)
                    }
                    RegisterAssemblyOriginalPath(assembly, fullPath)
                    runtimeAssemblies.Add(assembly)
                    if isCanonicalValuesOwner {
                        explicitBytesByName[explicitName!!] = explicitBytes!!
                    }
                }
            }
            let runtimeNames = HashSet[string?](StringComparer.OrdinalIgnoreCase)
            for assembly in runtimeAssemblies {
                runtimeNames.Add(assembly.GetName().FullName)
            }
            let assemblies = ImmutableArray.CreateBuilder[Assembly]()
            for assembly in if hostSnapshot.IsDefault {
                BuildHostAssemblies()
            } else {
                hostSnapshot
            } {
                if !runtimeNames.Contains(assembly.GetName().FullName) {
                    assemblies.Add(assembly)
                }
            }
            assemblies.AddRange(runtimeAssemblies)
            let created = ReferenceResolver(
                assemblies.ToImmutable(),
                metadataContext: nil,
                missingTransitiveReferences: ImmutableArray[string].Empty,
                runtimeContext: runtimeContext,
                explicitReferenceAssemblies: ImmutableHashSet.CreateRange[Assembly](
                    ReferenceEqualityComparer.Instance,
                    runtimeAssemblies
                ),
                conflictingExplicitReferenceNames: conflictingExplicitNames.ToImmutableHashSet(
                    StringComparer.OrdinalIgnoreCase
                )
            )
            AttachHostImageSet(created)
            return created
        }

        private func TryReadAssemblySimpleName(fullPath string, out simpleName string?, out bytes[]?uint8) bool {
            simpleName = nil
            bytes = nil
            if !File.Exists(fullPath) {
                return false
            }
            try {
                let image = FallbackMetadataAssemblyResolver.GetOrReadSharedReferenceBytes(fullPath)
                using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(image))
                if !pe.HasMetadata {
                    return false
                }
                let reader = pe.GetMetadataReader()
                if !reader.IsAssembly {
                    return false
                }
                simpleName = reader.GetString(reader.GetAssemblyDefinition().Name)
                bytes = image
                return true
            } catch (ex Exception) when ex is IOException ||
                ex is UnauthorizedAccessException ||
                ex is BadImageFormatException {
                return false
            }
        }

        /// Issue #2215: the gsc host's trusted-platform (BCL) assembly paths, exposed
        /// so sibling tools (e.g. gsgen's C# stub compilation) can apply the same
        /// "explicit paths win, host BCL is a fallback for anything not named" policy
        /// this resolver uses internally, instead of silently compiling against zero
        /// references when the caller supplies none.
        /// @returns The host's trusted-platform assembly paths.
        func HostTrustedPlatformAssemblyPaths() IReadOnlyList[string] -> GetHostTrustedPlatformAssemblies()

        internal func IsTrustedEffectImage(name AssemblyName, fingerprint string) bool ->
        TrustedEffectImages.Value.TryGetValue(name.FullName, out var hashes) && hashes.Contains(fingerprint)

        internal func IsTrustedEffectAssembly(assembly Assembly) bool {
            if CanonicalRuntimeEffectAnchors.Contains(assembly) {
                return true
            }
            let name = assembly.GetName()
            // ADR-0208, #6365: a resolver that has the build's targeting pack decides trust from that pack only.
            // The result then does not depend on the reference packs that the compiler host has installed.
            if TargetingPackEffectTrust.TryGetValue(assembly, out var targetingPack) {
                return AssemblyContentFingerprints.TryGetValue(assembly, out var packFingerprint) &&
                    targetingPack.Contains(name.FullName, packFingerprint.Value)
            }
            if !TrustedEffectImages.Value.TryGetValue(name.FullName, out var hashes) {
                return false
            }
            if AssemblyContentFingerprints.TryGetValue(assembly, out var fingerprint) {
                return hashes.Contains(fingerprint.Value)
            }
            if RuntimeEffectFingerprints.TryGetValue(assembly, out var runtimeFingerprint) {
                return hashes.Contains(runtimeFingerprint.Value)
            }
            return false
        }

        // These exact CLR bindings belong to the compiler's runtime, not an assembly found by name or path.
        private let CanonicalRuntimeEffectAnchors ImmutableHashSet[Assembly] = ImmutableHashSet.Create[Assembly](
            ReferenceEqualityComparer.Instance,
            typeof(object).Assembly,
            typeof(Enumerable).Assembly,
            typeof(Console).Assembly,
            typeof(ImmutableArray[int32]).Assembly,
            typeof(System.Collections.Concurrent.ConcurrentDictionary[string, object]).Assembly,
            typeof(System.Collections.ObjectModel.Collection[object]).Assembly,
            typeof(System.Collections.Specialized.NameValueCollection).Assembly,
            typeof(System.Text.RegularExpressions.Regex).Assembly,
            typeof(System.Numerics.BigInteger).Assembly,
            typeof(Uri).Assembly
        )

        private let TrustedEffectImages Lazy[Dictionary[string, HashSet[string]]] =
        Lazy[Dictionary[string, HashSet[string]]](BuildTrustedEffectImages)

        // ADR-0208, #6365: the targeting pack of the resolver that loaded each assembly.
        private let TargetingPackEffectTrust ConditionalWeakTable[Assembly, TargetingPackEffectImages] =
        ConditionalWeakTable[Assembly, TargetingPackEffectImages]()

        internal func AddTrustedEffectReferencePack(
            version string,
            supported HashSet[string],
            directories List[string]
        ) {
            try {
                let manifest = XDocument.Load(Path.Combine(version, "data", "FrameworkList.xml"))
                let names = manifest
                    .Descendants("File")
                    .Select((file XElement) -> file.Attribute("AssemblyName")?.Value)
                    .Where((name string?) -> !string.IsNullOrEmpty(name))
                    .ToArray()
                let refs = Path.Combine(version, "ref")
                let paths = if Directory.Exists(refs) {
                    Directory
                        .EnumerateDirectories(refs)
                        .OrderBy((path string) -> path, StringComparer.Ordinal)
                        .ToArray()
                } else {
                    Array.Empty[string]()
                }
                for name in names {
                    if name != nil {
                        supported.Add(name)
                    }
                }
                directories.AddRange(paths)
            } catch (error System.Xml.XmlException) { } catch (error IOException) { } catch (
                error UnauthorizedAccessException
            ) { }
        }

        private func BuildTrustedEffectImages() Dictionary[string, HashSet[string]] {
            let result = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
            let runtimeDirectory = Path.GetDirectoryName(typeof(object).Assembly.Location)
            if runtimeDirectory == nil {
                return result
            }
            let directories = List[string]{runtimeDirectory}
            let supported = HashSet[string](StringComparer.Ordinal){typeof(object).Assembly.GetName().Name ?? ""}
            let runtimeManifest = Path.Combine(runtimeDirectory, "Microsoft.NETCore.App.deps.json")
            TryAddRuntimeEffectManifest(runtimeManifest, supported)
            let dotnetRoot = Directory.GetParent(runtimeDirectory)?.Parent?.Parent?.FullName
            if dotnetRoot != nil {
                let pack = Path.Combine(dotnetRoot, "packs", "Microsoft.NETCore.App.Ref")
                DiscoverTrustedEffectReferencePacks(pack, supported, directories)
            }
            for directory in directories {
                var paths[]string
                try {
                    paths = Directory
                        .EnumerateFiles(directory, "*.dll")
                        .OrderBy((path string) -> path, StringComparer.Ordinal)
                        .ToArray()
                } catch (error IOException) {
                    continue
                } catch (error UnauthorizedAccessException) {
                    continue
                }
                for path in paths {
                    let name = Path.GetFileNameWithoutExtension(path)
                    if supported.Contains(name) {
                        TryAddTrustedEffectImageHash(path, name, result)
                    }
                }
            }
            return result
        }

        /// Adds the SHA-256 image fingerprint of [`path`](paramref) to [`result`](paramref), keyed by its
        /// assembly identity, when the image has the simple name [`name`](paramref).
        /// @param path The image path.
        /// @param name The simple name that a framework manifest gives for the image.
        /// @param result The fingerprints by assembly identity.
        internal func TryAddTrustedEffectImageHash(
            path string,
            name string,
            result Dictionary[string, HashSet[string]]
        ) {
            try {
                let assemblyName = AssemblyName.GetAssemblyName(path)
                if !string.Equals(assemblyName.Name, name, StringComparison.OrdinalIgnoreCase) {
                    return
                }
                let identity = assemblyName.FullName
                using let image = File.OpenRead(path)
                let hash = Convert.ToHexString(SHA256.HashData(image))
                if !result.TryGetValue(identity, out var hashes) {
                    hashes = HashSet[string](StringComparer.Ordinal)
                    result[identity] = hashes
                }
                hashes.Add(hash)
            } catch (error IOException) { } catch (error BadImageFormatException) { } catch (
                error UnauthorizedAccessException
            ) { }
        }

        internal func TryAddTrustedEffectImageHashFromBytes(
            bytes[]uint8,
            sha256 string,
            expectedName string,
            result Dictionary[string, HashSet[string]]
        ) {
            try {
                using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(bytes))
                if !pe.HasMetadata {
                    return
                }
                let reader = pe.GetMetadataReader()
                if !reader.IsAssembly {
                    return
                }
                let assemblyName = reader.GetAssemblyDefinition().GetAssemblyName()
                if !string.Equals(assemblyName.Name, expectedName, StringComparison.OrdinalIgnoreCase) {
                    return
                }
                let identity = assemblyName.FullName
                if !result.TryGetValue(identity, out var hashes) {
                    hashes = HashSet[string](StringComparer.Ordinal)
                    result[identity] = hashes
                }
                hashes.Add(sha256)
            } catch (error IOException) { } catch (error BadImageFormatException) { } catch (
                error UnauthorizedAccessException
            ) { }
        }

        internal func DiscoverTrustedEffectReferencePacks(
            root string,
            supported HashSet[string],
            directories List[string],
            enumerate Func[string, IEnumerable[string]]? = nil
        ) {
            try {
                let versions = if enumerate != nil {
                    enumerate(root)
                } else {
                    Directory.EnumerateDirectories(root)
                }

                for version in versions {
                    AddTrustedEffectReferencePack(version, supported, directories)
                }
            } catch (error IOException) { } catch (error UnauthorizedAccessException) { }
        }

        internal func TryAddRuntimeEffectManifest(path string, supported HashSet[string]) bool {
            try {
                using let document = JsonDocument.Parse(File.ReadAllText(path))
                let root = document.RootElement
                if root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("targets", out var targets) ||
                    targets.ValueKind != JsonValueKind.Object {
                    return false
                }
                let names = HashSet[string](StringComparer.Ordinal)
                for target in targets.EnumerateObject() {
                    if target.Value.ValueKind != JsonValueKind.Object {
                        return false
                    }
                    for library in target.Value.EnumerateObject() {
                        if library.Value.ValueKind != JsonValueKind.Object {
                            return false
                        }
                        if !library.Value.TryGetProperty("runtime", out var assets) {
                            continue
                        }
                        if assets.ValueKind != JsonValueKind.Object {
                            return false
                        }
                        for asset in assets.EnumerateObject() {
                            if asset.Value.ValueKind != JsonValueKind.Object {
                                return false
                            }
                            names.Add(Path.GetFileNameWithoutExtension(asset.Name))
                        }
                    }
                }
                supported.UnionWith(names)
                return true
            } catch (error JsonException) {
                return false
            } catch (error IOException) {
                return false
            } catch (error UnauthorizedAccessException) {
                return false
            }
        }

        /// Clears all process-wide symbol, metadata, and reflection caches (#6275).
        internal func ClearAllProcessCaches() {
            ClearTypeSymbolCaches()
            ClrTypeUtilities.ClearCache()
            ClrSignatureMetadata.ClearCache()
            ClrOperatorResolution.ClearCache()
            MemberLookup.ClearRelationshipCaches()
            FallbackMetadataAssemblyResolver.ClearSharedHostAssemblyBytes()
            ImageTypeNameIndexes.Clear()
            ClearHostImageSetCaches()
            lock DefaultTypeNameIndexGate {
                defaultTypeNameIndexAssemblies = ImmutableArray[Assembly].Empty
                defaultTypeNameIndex = nil
            }
        }

        private func ClearTypeSymbolCaches() {
            FunctionTypeSymbol.ClearCache()
            NullableTypeSymbol.ClearCache()
            PlatformTypeSymbol.ClearCache()
            SliceTypeSymbol.ClearCache()
            MapTypeSymbol.ClearCache()
            PointerTypeSymbol.ClearCache()
            ByRefTypeSymbol.ClearCache()
            ArrayTypeSymbol.ClearCache()
            RectangularArrayTypeSymbol.ClearCache()
            SequenceTypeSymbol.ClearCache()
            AsyncSequenceTypeSymbol.ClearCache()
            ChannelTypeSymbol.ClearCache()
            TupleTypeSymbol.ClearCache()
            FunctionPointerTypeSymbol.ClearCache()
            StructSymbol.ClearCache()
            EnumSymbol.ClearCache()
            InterfaceSymbol.ClearCache()
            DelegateTypeSymbol.ClearCache()
            MemberLookup.ClearCache()
        }

        /// Gets a resolver that searches only the assemblies referenced by file
        /// path. The supplied paths are loaded into an isolated
        /// (cref:MetadataLoadContext) so callers see types whose
        /// (cref:Type.Assembly) reflects the target framework rather than
        /// the gsc host's runtime.
        /// @remarks Ownership (#6275): the caller owns the returned resolver and its
        /// (cref:MetadataLoadContext). Share one resolver across compilations that use
        /// the same reference set, and call (cref:Dispose) when finished (or pass
        /// `ownsReferences: true` to (cref:Compilation.Compilation)).
        /// @param referencePaths Paths to additional assemblies to load.
        /// @returns A resolver including the supplied references.
        func WithReferences(referencePaths IEnumerable[string]?) ReferenceResolver ->
        WithReferences(referencePaths, GetHostBclTrustedPlatformAssemblies())

        /// Gets a resolver like (cref:WithReferences), whose effect trust comes from the build's targeting packs.
        /// @remarks ADR-0208, #6365, #6371: the assemblies that this resolver loads are trusted for framework
        /// effect models only when a pack in [`targetingPacks`](paramref) lists an image with the same
        /// identity and bytes. The reference packs that the compiler host has installed do not apply.
        /// When [`targetingPacks`](paramref) is empty or `null`, the result is the same as (cref:WithReferences).
        /// Ownership (#6275): the caller owns the returned resolver and its
        /// (cref:MetadataLoadContext). Share one resolver across compilations that use
        /// the same reference set, and call (cref:Dispose) when finished (or pass
        /// `ownsReferences: true` to (cref:Compilation.Compilation)).
        /// @param referencePaths Paths to additional assemblies to load.
        /// @param targetingPacks The roots of the targeting packs that the build resolved, or `null`.
        /// @returns A resolver including the supplied references.
        func WithTargetingPackReferences(
            referencePaths IEnumerable[string]?,
            targetingPacks IEnumerable[string]?
        ) ReferenceResolver -> WithReferences(referencePaths, GetHostBclTrustedPlatformAssemblies(), targetingPacks)

        internal func WithTargetingPackReferences(
            referencePaths IEnumerable[string]?,
            targetingPacks IEnumerable[string]?,
            fallbackReferencePaths IEnumerable[string]?
        ) ReferenceResolver -> WithReferences(
            referencePaths,
            GetHostBclTrustedPlatformAssemblies(),
            targetingPacks,
            fallbackReferencePaths
        )

        /// Gets a resolver over a .NET reference pack and the bundled G# runtime assemblies (ADR-0223 D3).
        /// @remarks The result does not depend on the assemblies that the host process has loaded. The
        /// factory uses `Microsoft.NETCore.App.Ref/<version>/ref/<tfm>`, the reference closure that the
        /// .NET SDK gives `gsc`. It selects the newest version of the framework that has the target folder.
        /// A release version comes before a prerelease version of the same number. The resolver uses no host
        /// assembly as a fallback.
        ///
        /// Ownership (#6275): the caller owns the returned resolver and its
        /// (cref:MetadataLoadContext). Share one resolver across compilations that target
        /// the same framework, and call (cref:Dispose) when finished (or pass
        /// `ownsReferences: true` to (cref:Compilation.Compilation)).
        /// @param targetFramework The target framework moniker, for example `net10.0`.
        /// @param packRoot The folder that contains the versions of `Microsoft.NETCore.App.Ref`. When it is
        /// `null`, the factory uses `packs/Microsoft.NETCore.App.Ref` under the .NET root. The .NET root is
        /// `DOTNET_ROOT`, or else the folder of the `dotnet` executable on the `PATH`.
        /// @param runtimeDirectory The folder with the bundled G# runtime assemblies, or `null`. See
        /// (cref:ResolveDriverReferencePaths) for the search order (ADR-0223 D4).
        /// @returns A resolver over the reference pack and the bundled G# runtime assemblies.
        /// @exception ArgumentException The target framework is not a .NET moniker such as `net10.0`.
        /// @exception DirectoryNotFoundException No reference pack for the target framework was found, or its
        /// folder contains no assemblies.
        func ForReferencePack(
            targetFramework string,
            packRoot string? = nil,
            runtimeDirectory string? = nil
        ) ReferenceResolver {
            let directory = FindReferencePackDirectory(targetFramework, packRoot)
            let packPaths = Directory
                .EnumerateFiles(directory, "*.dll")
                .OrderBy((path string) -> path, StringComparer.Ordinal)
                .ToList()
            if packPaths.Count == 0 {
                // An empty reference set makes WithReferences use the host assemblies.
                throw DirectoryNotFoundException("The reference pack folder '$directory' contains no assemblies.")
            }
            return WithReferences(ResolveDriverReferencePaths(packPaths, runtimeDirectory), Array.Empty[string]())
        }

        /// Finds the `ref/<tfm>` folder that (cref:ForReferencePack) uses.
        /// @param targetFramework The target framework moniker, for example `net10.0`.
        /// @param packRoot The folder that contains the versions of `Microsoft.NETCore.App.Ref`, or `null`.
        /// @returns The full path of the reference assembly folder.
        internal func FindReferencePackDirectory(targetFramework string, packRoot string?) string {
            let frameworkVersion = ParseTargetFrameworkVersion(targetFramework)
            let packFolders = List[string]()
            if !string.IsNullOrEmpty(packRoot) {
                packFolders.Add(Path.GetFullPath(packRoot))
            } else {
                let roots = EnumerateDotnetRoots(
                    Environment.GetEnvironmentVariable("DOTNET_ROOT"),
                    Environment.GetEnvironmentVariable("PATH")
                )
                for dotnetRoot in roots {
                    packFolders.Add(Path.Combine(dotnetRoot, "packs", "Microsoft.NETCore.App.Ref"))
                }
            }
            // Reference pack folders use lowercase monikers; the moniker check above ignores case.
            let tfm = targetFramework.Trim().ToLowerInvariant()
            for packFolder in packFolders {
                if !Directory.Exists(packFolder) {
                    continue
                }
                let versions = Directory
                    .EnumerateDirectories(packFolder)
                    .Select((directory string) -> Path.GetFileName(directory))
                    .Where((name string) -> MatchesFrameworkVersion(name, frameworkVersion))
                    .ToList()
                // The newest version first.
                versions.Sort((left string, right string) -> ComparePackVersions(right, left))
                let candidate string? = versions.Select((name string) -> Path.Combine(packFolder, name, "ref", tfm))
                    .FirstOrDefault(Directory.Exists)
                if candidate != nil {
                    return Path.GetFullPath(candidate)
                }
            }
            let searched = if packFolders.Count == 0 {
                "no .NET root (set DOTNET_ROOT or put dotnet on the PATH)"
            } else {
                string.Join(", ", packFolders.Select((folder string) -> "'$folder'"))
            }
            throw DirectoryNotFoundException(
                "The Microsoft.NETCore.App.Ref pack for $tfm was not found under $searched."
            )
        }

        /// Gives the .NET roots in search order: `DOTNET_ROOT`, then the folder of each `dotnet` executable
        /// on the `PATH`. A symbolic link to the executable resolves to the installation folder.
        /// @param dotnetRootVariable The value of `DOTNET_ROOT`, or `null`.
        /// @param searchPath The value of `PATH`, or `null`.
        /// @returns The full paths of the .NET roots, without duplicates.
        internal func EnumerateDotnetRoots(dotnetRootVariable string?, searchPath string?) List[string] {
            let roots = List[string]()
            let AddRoot = func (root string?) {
                if string.IsNullOrEmpty(root) {
                    return
                }
                let fullRoot = Path.GetFullPath(root)
                if !roots.Contains(fullRoot, StringComparer.Ordinal) {
                    roots.Add(fullRoot)
                }
            }
            AddRoot(dotnetRootVariable)
            let executable = if OperatingSystem.IsWindows() {
                "dotnet.exe"
            } else {
                "dotnet"
            }
            let entries = (searchPath ?? string.Empty).Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            for directory in entries {
                try {
                    let candidate = Path.Combine(directory.Trim(), executable)
                    if !File.Exists(candidate) {
                        continue
                    }
                    let target = File.ResolveLinkTarget(candidate, returnFinalTarget: true)
                    AddRoot(Path.GetDirectoryName(target?.FullName ?? Path.GetFullPath(candidate)))
                } catch (ex Exception) when ex is ArgumentException ||
                    ex is IOException ||
                    ex is NotSupportedException ||
                    ex is UnauthorizedAccessException {
                    // A PATH entry that cannot be read does not name a .NET root.

                }
            }
            return roots
        }

        // `net10.0` gives 10.0. Other monikers (netstandard2.0, net48) have no Microsoft.NETCore.App.Ref pack.
        private func ParseTargetFrameworkVersion(targetFramework string) Version {
            let tfm = targetFramework.Trim()
            let isNetMoniker = tfm.StartsWith("net", StringComparison.OrdinalIgnoreCase) && tfm.Contains('.')
            if isNetMoniker && Version.TryParse(tfm.Substring(3), out var version) && version.Major >= 5 {
                return version
            }
            throw ArgumentException(
                "The target framework '$targetFramework' is not a .NET moniker such as net10.0.",
                nameof(targetFramework)
            )
        }

        private func MatchesFrameworkVersion(packVersion string, frameworkVersion Version) bool {
            let version = ParsePackVersion(packVersion)
            return version.Major == frameworkVersion.Major && version.Minor == frameworkVersion.Minor
        }

        // Semantic order: 10.0.10 is newer than 10.0.9. A name that does not parse sorts last.
        private func ParsePackVersion(name string) Version {
            let end = name.IndexOfAny([]char{'-', '+'})
            let core = if end < 0 {
                name
            } else {
                name.Substring(0, end)
            }
            return if Version.TryParse(core, out var version) {
                version
            } else {
                Version(0, 0)
            }
        }

        /// Compares two pack version folder names in SemVer 2.0 precedence order.
        /// @remarks The numeric version comes first. A release has higher precedence than a prerelease of the
        /// same version. Prerelease identifiers compare one by one: numeric identifiers as numbers, other
        /// identifiers in ordinal order, and a numeric identifier before another identifier. More identifiers
        /// win when all others are equal. Build metadata is ignored. Equal precedence falls back to ordinal
        /// order, so the result is deterministic.
        /// @param left A version folder name.
        /// @param right A version folder name.
        /// @returns A negative number when `left` is older, zero when the names are equal, else a positive number.
        internal func ComparePackVersions(left string, right string) int32 {
            let byNumbers = ParsePackVersion(left).CompareTo(ParsePackVersion(right))
            if byNumbers != 0 {
                return byNumbers
            }
            let leftLabel = PrereleaseLabel(left)
            let rightLabel = PrereleaseLabel(right)
            if leftLabel.Length == 0 || rightLabel.Length == 0 {
                // No label is a release, which has higher precedence than a prerelease.
                let byRelease = rightLabel.Length.CompareTo(leftLabel.Length)
                if byRelease != 0 {
                    return Math.Sign(byRelease)
                }
                return string.CompareOrdinal(left, right)
            }
            let leftParts = leftLabel.Split('.')
            let rightParts = rightLabel.Split('.')
            let count = Math.Min(leftParts.Length, rightParts.Length)
            for var i = 0; i < count; i++ {
                let order = ComparePrereleaseIdentifiers(leftParts[i], rightParts[i])
                if order != 0 {
                    return order
                }
            }
            let byCount = leftParts.Length.CompareTo(rightParts.Length)
            if byCount != 0 {
                return byCount
            }
            return string.CompareOrdinal(left, right)
        }

        // The prerelease label: the text after the first '-', without build metadata ('+...').
        private func PrereleaseLabel(name string) string {
            let plus = name.IndexOf('+')
            let withoutBuild = if plus < 0 {
                name
            } else {
                name.Substring(0, plus)
            }
            let dash = withoutBuild.IndexOf('-')
            return if dash < 0 {
                string.Empty
            } else {
                withoutBuild.Substring(dash + 1)
            }
        }

        private func ComparePrereleaseIdentifiers(left string, right string) int32 {
            let leftNumeric = IsNumericIdentifier(left)
            let rightNumeric = IsNumericIdentifier(right)
            if leftNumeric && rightNumeric {
                // Compare as numbers without parsing, so a long identifier cannot overflow.
                let leftDigits = left.TrimStart('0')
                let rightDigits = right.TrimStart('0')
                let byLength = leftDigits.Length.CompareTo(rightDigits.Length)
                if byLength != 0 {
                    return byLength
                }
                return Math.Sign(string.CompareOrdinal(leftDigits, rightDigits))
            }
            if leftNumeric {
                return -1
            }
            if rightNumeric {
                return 1
            }
            return Math.Sign(string.CompareOrdinal(left, right))
        }

        private func IsNumericIdentifier(identifier string) bool -> identifier.Length > 0 && identifier.All(
            (c char) -> c >= '0' && c <= '9'
        )

        internal func WithReferences(
            referencePaths IEnumerable[string]?,
            hostPaths IReadOnlyList[string],
            targetingPacks IEnumerable[string]? = nil,
            fallbackReferencePaths IEnumerable[string]? = nil
        ) ReferenceResolver {
            let packs = targetingPacks?.Where((root string) -> !string.IsNullOrWhiteSpace(root)).ToArray() ??
                Array.Empty[string]()
            let paths = List[string]()
            if referencePaths != nil {
                for path in referencePaths {
                    if !string.IsNullOrWhiteSpace(path) && File.Exists(path) {
                        paths.Add(path)
                    }
                }
            }
            let packPolicy TargetingPackEffectImages? = if packs.Length > 0 {
                TargetingPackEffectImages(packs)
            } else {
                default(TargetingPackEffectImages?)
            }
            let fallbackToDefault = paths.Count == 0
            if fallbackToDefault {
                if packPolicy == nil {
                    return Default()
                }
                // True empty-host fallback: preserve default host references under the explicit
                // targeting-pack policy instead of repopulating hostPaths or trusting host anchors (#6371).
                if hostPaths.Count == 0 {
                    let created = ReferenceResolver(
                        BuildHostAssemblies(),
                        metadataContext: nil,
                        missingTransitiveReferences: ImmutableArray[string].Empty,
                        targetingPackPolicy: packPolicy
                    )
                    AttachHostImageSet(created)
                    return created
                }
                // Preserve the supplied targeting-pack policy over default references instead of
                // falling back to Default() host discovery (#6371).
                for path in ResolveDriverReferencePaths(Array.Empty[string]()) {
                    if !string.IsNullOrWhiteSpace(path) && File.Exists(path) {
                        paths.Add(path)
                    }
                }
            }
            let fallbackRefs = List[string]()
            if fallbackReferencePaths != nil {
                for path in fallbackReferencePaths {
                    if !string.IsNullOrWhiteSpace(path) && File.Exists(path) {
                        fallbackRefs.Add(path)
                    }
                }
            }
            // Augment the resolver with the gsc host's trusted platform assemblies
            // as a *fallback*. The resolver registers supplied identities first.
            // Any BCL assembly the user
            // brings (e.g. from a target framework ref pack) wins over the host
            // copy. The host fallback only kicks in for dependencies the user did
            // not enumerate (typical when a user DLL pulls in extra BCL pieces).
            let resolverPaths = List[string](paths)
            resolverPaths.AddRange(fallbackRefs)
            resolverPaths.AddRange(hostPaths)
            let closure = BuildMetadataContextClosure(
                paths,
                hostPaths,
                packPolicy,
                fallbackRefs,
                fallbackToDefault,
                preCapturedExplicitBytes: nil
            )
            let created = ReferenceResolver(
                closure.Loaded,
                closure.MetadataContext,
                closure.Missing,
                explicitReferenceAssemblies: closure.ExplicitAssemblies,
                hostFallbackAssemblyNames: closure.HostFallbackAssemblyNames,
                conflictingExplicitReferenceNames: closure.ConflictingExplicitNames,
                targetingPackPolicy: packPolicy
            )
            let weakCreated = WeakReference[ReferenceResolver](created)
            for asm in closure.Loaded {
                AssemblyResolvers.AddOrUpdate(asm, weakCreated)
            }
            AttachImageSet(created, closure.Resolver, resolverPaths)
            return created
        }

        internal func BuildConsumerIndependentState(
            paths List[string],
            hostPaths IReadOnlyList[string],
            targetingPackSnapshot TargetingPackEffectImages.CapturedSnapshot?,
            preCapturedExplicitBytes Dictionary[string, []uint8]
        ) ConsumerIndependentReferenceState {
            let packPolicy TargetingPackEffectImages? = if targetingPackSnapshot != nil {
                TargetingPackEffectImages(targetingPackSnapshot)
            } else {
                default(TargetingPackEffectImages?)
            }
            let closure = BuildMetadataContextClosure(
                paths,
                hostPaths,
                packPolicy,
                List[string](),
                fallbackToDefault: false,
                preCapturedExplicitBytes
            )
            let imageSet ReferenceImageSet? = if MetadataModel.Current == MetadataModelMode.Mlc {
                default(ReferenceImageSet?)
            } else {
                TryBuildImageSet(closure.Loaded, closure.Resolver, closure.ResolverPaths)
            }
            return ConsumerIndependentReferenceState(
                closure.Loaded,
                closure.MetadataContext,
                imageSet,
                closure.Missing,
                closure.HostFallbackAssemblyNames,
                closure.ExplicitAssemblies,
                closure.ConflictingExplicitNames,
                packPolicy,
                CreateTypeNameIndex(closure.Loaded)
            )
        }

        internal func GetDefaultHostFallbackPaths() IReadOnlyList[string] -> GetHostBclTrustedPlatformAssemblies()

        internal func TryGetSafeFullPath(path string) string? {
            try {
                return Path.GetFullPath(path)
            } catch (ex Exception) when ex is ArgumentException ||
                ex is NotSupportedException ||
                ex is PathTooLongException {
                return nil
            }
        }

        internal func SafeGetTypeFromAssembly(assembly Assembly, fullName string) Type? -> SafeGetType(
            assembly,
            fullName
        )

        internal func ComputeIsPubliclyVisibleType(type Type) bool {
            try {
                return !ImportedExtensionBlockMetadata.IsSyntheticExtensionType(type) && type.IsVisible
            } catch (Exception) {
                return false
            }
        }

        internal func ProjectClrTypeCore(
            hostType Type?,
            metadataContext MetadataLoadContext?,
            ownAssemblies ImmutableHashSet[Assembly],
            tryResolveRaw Func[string, Type?]
        ) Type? {
            if hostType == nil {
                return nil
            }
            if object.ReferenceEquals(hostType, ClrOverloadResolution.InlineOutVarArgumentType) ||
                object.ReferenceEquals(hostType, ClrOverloadResolution.DefaultLiteralArgumentType) ||
                object.ReferenceEquals(hostType, ClrOverloadResolution.NeverArgumentType) || object.ReferenceEquals(
                hostType,
                ClrOverloadResolution.DeferredBranchyArgumentType
            ) {
                throw InvalidOperationException(
                    "Internal compiler error: the overload-resolution sentinel '${hostType.FullName}' escaped the " +
                        "binder and reached type projection. An inline `out var`/`out let`/`out _` or `default` argument " +
                        "was not rebound to its resolved parameter type on some binder exit path (issue #2126). This is a " +
                        "compiler bug; the sentinel must never participate in generic inference, projection, or emit."
                )
            }
            if metadataContext == nil {
                return hostType
            }
            if hostType.IsArray {
                let mappedElement = ProjectClrTypeCore(
                    hostType.GetElementType()!!,
                    metadataContext,
                    ownAssemblies,
                    tryResolveRaw
                )
                let rank = hostType.GetArrayRank()
                return if rank == 1 {
                    mappedElement!!.MakeArrayType()
                } else {
                    mappedElement!!.MakeArrayType(rank)
                }
            }
            if hostType.IsByRef {
                return ProjectClrTypeCore(
                    hostType.GetElementType()!!,
                    metadataContext,
                    ownAssemblies,
                    tryResolveRaw
                )!!.MakeByRefType()
            }
            if hostType.IsPointer {
                return ProjectClrTypeCore(
                    hostType.GetElementType()!!,
                    metadataContext,
                    ownAssemblies,
                    tryResolveRaw
                )!!.MakePointerType()
            }
            if hostType.IsGenericType && !hostType.IsGenericTypeDefinition {
                let mappedDefinition = ProjectClrTypeCore(
                    hostType.GetGenericTypeDefinition(),
                    metadataContext,
                    ownAssemblies,
                    tryResolveRaw
                )
                let hostArguments = hostType.GetGenericArguments()
                let mappedArgs = [hostArguments.Length]Type
                for var i = 0; i < hostArguments.Length; i++ {
                    mappedArgs[i] = ProjectClrTypeCore(
                        hostArguments[i],
                        metadataContext,
                        ownAssemblies,
                        tryResolveRaw
                    )!!
                }
                return mappedDefinition!!.MakeGenericType(mappedArgs)
            }
            if hostType.IsGenericParameter {
                return hostType
            }
            if ownAssemblies.Contains(hostType.Assembly) {
                return hostType
            }
            let fullName = hostType.FullName
            if !string.IsNullOrEmpty(fullName) && tryResolveRaw(fullName) is {} mapped {
                return mapped
            }
            let assemblyIdentity = hostType.Assembly?.GetName().FullName ??
                hostType.Assembly?.GetName().Name ??
                string.Empty
            let ex = InvalidOperationException(
                "Unable to project CLR type '$hostType' (assembly '${hostType.Assembly?.GetName().Name}') " +
                    "into the reference set's MetadataLoadContext. The type could not be resolved by name from the " +
                    "supplied references and is not a recognised array/byref/pointer/generic shape. Returning the host " +
                    "type would cause a cross-context identity mismatch in later reflection calls."
            )
            ex.Data[UnprojectableTypeNameKey] = hostType.FullName ?? hostType.Name
            ex.Data[UnprojectableAssemblyNameKey] = assemblyIdentity
            throw ex
        }

        private func BuildMetadataContextClosure(
            paths List[string],
            hostPaths IReadOnlyList[string],
            packPolicy TargetingPackEffectImages?,
            fallbackRefs List[string],
            fallbackToDefault bool,
            preCapturedExplicitBytes Dictionary[string, []uint8]?
        ) MetadataContextClosure {
            let resolverPaths = List[string](paths)
            resolverPaths.AddRange(fallbackRefs)
            resolverPaths.AddRange(hostPaths)
            let resolver = FallbackMetadataAssemblyResolver(
                paths,
                hostPaths,
                packPolicy,
                fallbackRefs,
                preCapturedExplicitBytes
            )
            let userAssemblyNames = paths
                .Select(resolver.GetAssemblyNameFromPath)
                .OfType[string]()
                .ToHashSet(StringComparer.OrdinalIgnoreCase)
            let fallbackHostPaths = hostPaths.Where(
                (path string) -> !userAssemblyNames.Contains(resolver.GetAssemblyNameFromPath(path) ?? string.Empty)
            )
                .ToList()
            let mlc = MetadataLoadContext(resolver, coreAssemblyName: ChooseCoreAssemblyName(resolverPaths, resolver))
            let builder = ImmutableArray.CreateBuilder[Assembly]()
            let seen = HashSet[string](StringComparer.OrdinalIgnoreCase)
            for path in paths {
                try {
                    let asm Assembly? = resolver.LoadFromPath(mlc, path)
                    if asm != nil && seen.Add(asm.GetName().FullName) {
                        builder.Add(asm)
                    }
                } catch (FileNotFoundException) { } catch (BadImageFormatException) { }
            }
            let explicitAssemblies = if fallbackToDefault {
                ImmutableHashSet.Create[Assembly](ReferenceEqualityComparer.Instance)
            } else {
                ImmutableHashSet.CreateRange[Assembly](ReferenceEqualityComparer.Instance, builder)
            }
            var userHasNonBcl = false
            for path in paths {
                if !IsBclOrRuntimeAssemblyPath(path) {
                    userHasNonBcl = true
                    break
                }
            }
            if (userHasNonBcl || fallbackToDefault) && !SuppliesDownlevelCoreLibrary(paths, resolver) {
                var fallbackCoreLibDir string? = nil
                var fallbackSelfContainedNames IReadOnlySet[string]? = nil
                var fallbackSelfContainedChecked = false
                for host in fallbackHostPaths {
                    if !IsBclOrRuntimeAssemblyPath(host) {
                        if !fallbackSelfContainedChecked {
                            fallbackSelfContainedChecked = true
                            for candidate in hostPaths {
                                if string.Equals(
                                    Path.GetFileNameWithoutExtension(candidate),
                                    "System.Private.CoreLib",
                                    StringComparison.OrdinalIgnoreCase
                                ) {
                                    fallbackCoreLibDir = NormalizeDirectoryPrefix(Path.GetDirectoryName(candidate))
                                    break
                                }
                            }
                            if !string.IsNullOrEmpty(fallbackCoreLibDir) {
                                fallbackSelfContainedNames = TryReadSelfContainedRuntimeAssemblyNames(
                                    fallbackCoreLibDir
                                )
                            }
                        }
                        if !IsHostRuntimeFrameworkAssemblyPath(
                            host,
                            fallbackCoreLibDir,
                            runtimeIsSeparateFromApp: false,
                            selfContainedRuntimeNames: fallbackSelfContainedNames
                        ) {
                            continue
                        }
                    }
                    try {
                        let asm Assembly? = resolver.LoadFromPath(mlc, host)
                        if asm != nil && seen.Add(asm.GetName().FullName) {
                            builder.Add(asm)
                        }
                    } catch (FileNotFoundException) { } catch (BadImageFormatException) { }
                }
            }
            let loaded = builder.ToImmutable()
            let missing = ComputeMissingTransitiveReferences(loaded, mlc, resolver)
            return MetadataContextClosure(
                loaded,
                mlc,
                missing,
                explicitAssemblies,
                fallbackHostPaths
                    .Select(resolver.GetAssemblyNameFromPath)
                    .OfType[string]()
                    .ToImmutableHashSet(StringComparer.OrdinalIgnoreCase),
                resolver.ConflictingExplicitNames,
                resolver,
                resolverPaths
            )
        }

        // ADR-0209 §5, §11 & §20 Q2: build and cache the handle-backed set for host-backed resolvers
        // (`Default()`, `WithRuntimeReferences`) by reading PE images via `SharedHostAssemblyBytes`
        // and content-verified `SharedReferenceAssemblyBytes`. PEReader lifetime stays symbol-rooted.
        private const MaxPureHostImageSetCacheEntries int32 = 8
        private const MaxRuntimeHostImageSetCacheEntries int32 = 64
        private let HostImageSetCacheGate object = SystemObject()
        private var hostTpaValidatedSnapshot Lazy[(ImmutableArray[ReferenceImage], Dictionary[string, ReferenceImage])]?
        private let PureHostImageSetCache Dictionary[string, Lazy[ReferenceImageSet?]] = Dictionary[
            string,
            Lazy[ReferenceImageSet?]
        ](StringComparer.Ordinal)
        private let PureHostImageSetInFlight Dictionary[string, Lazy[ReferenceImageSet?]] = Dictionary[
            string,
            Lazy[ReferenceImageSet?]
        ](StringComparer.Ordinal)
        private let PureHostImageSetOrder Queue[string] = Queue[string]()
        private var hostImageSetCacheEpoch int64 = 0
        private let RuntimeHostImageSetCache Dictionary[string, WeakReference[ReferenceImageSet]] = Dictionary[
            string,
            WeakReference[ReferenceImageSet]
        ](StringComparer.Ordinal)
        private let RuntimeHostImageSetInFlight Dictionary[string, Lazy[ReferenceImageSet?]] = Dictionary[
            string,
            Lazy[ReferenceImageSet?]
        ](StringComparer.Ordinal)
        private let HostImageSha256Cache ConditionalWeakTable[[]uint8, string] = ConditionalWeakTable[[]uint8, string]()

        private let HostTpaPathsSet Lazy[ImmutableHashSet[string]] = Lazy[ImmutableHashSet[string]](
            () -> GetHostTrustedPlatformAssemblies().Select(Path.GetFullPath).ToImmutableHashSet(
                StringComparer.Ordinal
            ),
            LazyThreadSafetyMode.ExecutionAndPublication
        )

        private let HostTpaSimpleNames Lazy[ImmutableHashSet[string]] = Lazy[ImmutableHashSet[string]](
            () -> GetHostTrustedPlatformAssemblies()
                .Select((path string) -> Path.GetFileNameWithoutExtension(path))
                .Where((name string) -> !string.IsNullOrEmpty(name))
                .ToImmutableHashSet(StringComparer.OrdinalIgnoreCase),
            LazyThreadSafetyMode.ExecutionAndPublication
        )

        private func ClearHostImageSetCaches() {
            lock HostImageSetCacheGate {
                hostImageSetCacheEpoch++
                hostTpaValidatedSnapshot = nil
                PureHostImageSetCache.Clear()
                PureHostImageSetOrder.Clear()
                RuntimeHostImageSetCache.Clear()
            }
        }

        internal func GetPureHostImageSetOrderCountForTest() int32 {
            lock HostImageSetCacheGate {
                return PureHostImageSetOrder.Count
            }
        }

        internal func GetOrBuildPureHostImageSetForTest(
            loaded ImmutableArray[Assembly],
            beforeBuild Action?
        ) ReferenceImageSet? -> GetOrBuildHostImageSet(loaded, runtimeContext: nil, beforePureBuild: beforeBuild)

        private func GetOrComputeImageSha256(bytes[]uint8) string -> HostImageSha256Cache.GetValue(
            bytes,
            (key[]uint8) -> Convert.ToHexString(SHA256.HashData(key))
        )

        private func GetHostTpaValidatedSnapshot()(ImmutableArray[ReferenceImage], Dictionary[string, ReferenceImage]) {
            var lazy Lazy[(ImmutableArray[ReferenceImage], Dictionary[string, ReferenceImage])]
            lock HostImageSetCacheGate {
                if hostTpaValidatedSnapshot == nil {
                    hostTpaValidatedSnapshot = Lazy[
                        (ImmutableArray[ReferenceImage], Dictionary[string, ReferenceImage])
                    ](BuildHostTpaValidatedSnapshot, LazyThreadSafetyMode.ExecutionAndPublication)
                }
                lazy = hostTpaValidatedSnapshot!!
            }
            return lazy.Value
        }

        private func GetHostTpaValidatedImages() ImmutableArray[ReferenceImage] -> GetHostTpaValidatedSnapshot().Item1

        private func BuildHostTpaValidatedSnapshot()(
            ImmutableArray[ReferenceImage],
            Dictionary[string, ReferenceImage]
        ) {
            let builder = ImmutableArray.CreateBuilder[ReferenceImage]()
            let byPath = Dictionary[string, ReferenceImage](StringComparer.Ordinal)
            let seen = HashSet[object](ReferenceEqualityComparer.Instance)
            for tpaPath in GetHostTrustedPlatformAssemblies() {
                try {
                    let fullPath = Path.GetFullPath(tpaPath)
                    if !File.Exists(fullPath) {
                        continue
                    }
                    let image = FallbackMetadataAssemblyResolver.GetOrReadSharedHostBytes(fullPath)
                    if seen.Add(image) && HasAssemblyMetadata(image) {
                        let entry = ReferenceImage(image, fullPath, false)
                        builder.Add(entry)
                        byPath.TryAdd(fullPath, entry)
                    }
                } catch (ex Exception) when ex is IOException ||
                    ex is UnauthorizedAccessException ||
                    ex is BadImageFormatException ||
                    ex is NotSupportedException {
                    // Skip unreadable host TPA files without failing host set construction.

                }
            }
            return (builder.ToImmutable(), byPath)
        }

        private func TryBuildPureHostImageSetKey(
            loaded ImmutableArray[Assembly],
            hostTpaSet ImmutableHashSet[string],
            tpaByPath Dictionary[string, ReferenceImage],
            @NotNullWhen(true) out key string?,
            out capturedSearched ImmutableArray[ReferenceImage]
        ) bool {
            key = nil
            capturedSearched = ImmutableArray[ReferenceImage].Empty
            let parts = List[string](loaded.Length)
            let searched = ImmutableArray.CreateBuilder[ReferenceImage](loaded.Length)
            for asm in loaded {
                if asm.IsDynamic {
                    continue
                }
                let loadContext = AssemblyLoadContext.GetLoadContext(asm)
                if loadContext is DriverReferenceLoadContext || (loadContext?.IsCollectible ?? false) {
                    return false
                }
                let hasPath = TryGetAssemblyPath(asm, out var resolvedPath) && !string.IsNullOrEmpty(resolvedPath)
                if AssemblyImages.TryGetValue(asm, out var registered) {
                    if !HasAssemblyMetadata(registered) {
                        continue
                    }
                    let pathPart = if hasPath {
                        resolvedPath!!
                    } else {
                        string.Empty
                    }
                    searched.Add(
                        ReferenceImage(
                            registered,
                            if hasPath {
                                resolvedPath
                            } else {
                                nil
                            },
                            true
                        )
                    )
                    parts.Add("M:$pathPart:${registered.Length}:${GetOrComputeImageSha256(registered)}")
                    continue
                }
                if !hasPath {
                    continue
                }
                try {
                    let fullPath = Path.GetFullPath(resolvedPath!!)
                    if hostTpaSet.Contains(fullPath) {
                        if tpaByPath.TryGetValue(fullPath, out var tpaEntry) {
                            searched.Add(ReferenceImage(tpaEntry.Bytes, fullPath, true))
                            parts.Add("T:$fullPath")
                        }
                        continue
                    }
                    if !File.Exists(fullPath) {
                        continue
                    }
                    let bytes = FallbackMetadataAssemblyResolver.GetOrReadSharedReferenceBytes(fullPath)
                    if !HasAssemblyMetadata(bytes) {
                        continue
                    }
                    searched.Add(ReferenceImage(bytes, fullPath, true))
                    parts.Add("C:$fullPath:${bytes.Length}:${GetOrComputeImageSha256(bytes)}")
                } catch (ex Exception) when ex is IOException ||
                    ex is UnauthorizedAccessException ||
                    ex is BadImageFormatException ||
                    ex is NotSupportedException {
                    return false
                }
            }
            key = string.Join("\0", parts)
            capturedSearched = searched.ToImmutable()
            return true
        }

        private func BuildPureHostImageSetFromCaptured(
            capturedSearched ImmutableArray[ReferenceImage],
            tpaImages ImmutableArray[ReferenceImage]
        ) ReferenceImageSet? {
            if capturedSearched.IsDefaultOrEmpty {
                return nil
            }
            let images = ImmutableArray.CreateBuilder[ReferenceImage](capturedSearched.Length + tpaImages.Length)
            let seen = HashSet[object](ReferenceEqualityComparer.Instance)
            for searched in capturedSearched {
                seen.Add(searched.Bytes)
                images.Add(searched)
            }
            for tpaImage in tpaImages {
                if seen.Add(tpaImage.Bytes) {
                    images.Add(tpaImage)
                }
            }
            return BuildImageSetSafe(images.ToImmutable())
        }

        private func BuildHostImageSequenceKey(
            images ImmutableArray[ReferenceImage],
            hostTpaSet ImmutableHashSet[string]
        ) string {
            let parts = [images.Length]string
            for var i = 0; i < images.Length; i++ {
                let image = images[i]
                let kind = if image.IsSearched {
                    "S"
                } else {
                    "D"
                }
                if !image.IsRawMetadata && image.Path is {} fullPath && hostTpaSet.Contains(fullPath) &&
                    FallbackMetadataAssemblyResolver.IsExactSharedHostBytes(fullPath, image.Bytes) {
                    parts[i] = "$kind:T:$fullPath"
                } else {
                    let format = if image.IsRawMetadata {
                        "R"
                    } else {
                        "C"
                    }
                    parts[
                        i
                    ] = "$kind:$format:${image.Path ?? string.Empty}:${image.Bytes.Length}:${GetOrComputeImageSha256(image.Bytes)}"
                }
            }
            return string.Join("\0", parts)
        }

        private func GetOrBuildHostImageSet(
            loaded ImmutableArray[Assembly],
            runtimeContext DriverReferenceLoadContext?,
            beforePureBuild Action? = nil
        ) ReferenceImageSet? {
            let hostTpaSet = HostTpaPathsSet.Value
            let hasProbeDirectories = runtimeContext != nil && runtimeContext.HasProbeDirectories
            if !hasProbeDirectories {
                let (tpaImages, tpaByPath) = GetHostTpaValidatedSnapshot()
                if TryBuildPureHostImageSetKey(
                    loaded,
                    hostTpaSet,
                    tpaByPath,
                    out var pureKey,
                    out var capturedSearched
                ) {
                    if string.IsNullOrEmpty(pureKey) || capturedSearched.IsDefaultOrEmpty {
                        return nil
                    }
                    var lazy Lazy[ReferenceImageSet?]
                    var ownsInFlight = false
                    var epoch int64 = 0
                    lock HostImageSetCacheGate {
                        epoch = hostImageSetCacheEpoch
                        if PureHostImageSetCache.TryGetValue(pureKey, out var existing) {
                            lazy = existing
                        } else if PureHostImageSetInFlight.TryGetValue(pureKey, out var existingInFlight) {
                            lazy = existingInFlight
                        } else {
                            let createdLazy = Lazy[ReferenceImageSet?](
                                () -> {
                                    beforePureBuild?.Invoke()
                                    return BuildPureHostImageSetFromCaptured(capturedSearched, tpaImages)
                                },
                                LazyThreadSafetyMode.ExecutionAndPublication
                            )
                            PureHostImageSetInFlight[pureKey] = createdLazy
                            lazy = createdLazy
                            ownsInFlight = true
                        }
                    }
                    var result ReferenceImageSet? = nil
                    try {
                        result = lazy.Value
                    } finally {
                        if ownsInFlight {
                            lock HostImageSetCacheGate {
                                if PureHostImageSetInFlight.TryGetValue(pureKey, out var current) &&
                                    object.ReferenceEquals(current, lazy) {
                                    PureHostImageSetInFlight.Remove(pureKey)
                                }
                                if result != nil &&
                                    hostImageSetCacheEpoch == epoch &&
                                    !PureHostImageSetCache.ContainsKey(pureKey) {
                                    while PureHostImageSetCache.Count >= MaxPureHostImageSetCacheEntries &&
                                        PureHostImageSetOrder.Count > 0 {
                                        PureHostImageSetCache.Remove(PureHostImageSetOrder.Dequeue())
                                    }
                                    PureHostImageSetCache[pureKey] = lazy
                                    PureHostImageSetOrder.Enqueue(pureKey)
                                }
                            }
                        }
                    }
                    return result
                }
            }
            let images = TryCollectHostImages(loaded, runtimeContext)
            if images.IsDefaultOrEmpty {
                return nil
            }
            let contentKey = BuildHostImageSequenceKey(images, hostTpaSet)
            var inFlight Lazy[ReferenceImageSet?]
            var ownsInFlight = false
            var runtimeEpoch int64 = 0
            lock HostImageSetCacheGate {
                runtimeEpoch = hostImageSetCacheEpoch
                if RuntimeHostImageSetCache.TryGetValue(contentKey, out var weakCached) && weakCached.TryGetTarget(
                    out var cached
                ) {
                    return cached
                }
                if RuntimeHostImageSetInFlight.TryGetValue(contentKey, out var existingInFlight) {
                    inFlight = existingInFlight
                } else {
                    let createdInFlight = Lazy[ReferenceImageSet?](
                        () -> BuildImageSetSafe(images),
                        LazyThreadSafetyMode.ExecutionAndPublication
                    )
                    RuntimeHostImageSetInFlight[contentKey] = createdInFlight
                    inFlight = createdInFlight
                    ownsInFlight = true
                }
            }
            var built ReferenceImageSet? = nil
            try {
                built = inFlight.Value
            } finally {
                if ownsInFlight {
                    lock HostImageSetCacheGate {
                        if RuntimeHostImageSetInFlight.TryGetValue(contentKey, out var current) &&
                            object.ReferenceEquals(current, inFlight) {
                            RuntimeHostImageSetInFlight.Remove(contentKey)
                        }
                        if built != nil && hostImageSetCacheEpoch == runtimeEpoch {
                            if RuntimeHostImageSetCache.Count >= MaxRuntimeHostImageSetCacheEntries {
                                let deadKeys = List[string]()
                                for pair in RuntimeHostImageSetCache {
                                    if !pair.Value.TryGetTarget(out _) {
                                        deadKeys.Add(pair.Key)
                                    }
                                }
                                for dead in deadKeys {
                                    RuntimeHostImageSetCache.Remove(dead)
                                }
                                if RuntimeHostImageSetCache.Count >= MaxRuntimeHostImageSetCacheEntries {
                                    RuntimeHostImageSetCache.Clear()
                                }
                            }
                            RuntimeHostImageSetCache[contentKey] = WeakReference[ReferenceImageSet](built)
                        }
                    }
                }
            }
            return built
        }

        private func BuildImageSetSafe(images ImmutableArray[ReferenceImage]) ReferenceImageSet? {
            try {
                return ReferenceImageSet(images)
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                return nil
            }
        }

        private func AttachHostImageSet(created ReferenceResolver) {
            let mode = MetadataModel.Current
            if mode == MetadataModelMode.Mlc {
                return
            }
            using let measurement = CompilationMeasurements.BeginPhase("references.image-set")
            let set = GetOrBuildHostImageSet(created.assemblies, created.runtimeContext as DriverReferenceLoadContext)
            created.imageSet = set
            if mode == MetadataModelMode.Compare {
                MetadataModelComparison.CompareAndReport(created, set)
            }
        }

        internal func TryBuildHostImageSet(loaded ImmutableArray[Assembly]) ReferenceImageSet? -> TryBuildHostImageSet(
            loaded,
            runtimeContext: nil
        )

        private func TryBuildHostImageSet(
            loaded ImmutableArray[Assembly],
            runtimeContext DriverReferenceLoadContext?
        ) ReferenceImageSet? {
            let images = TryCollectHostImages(loaded, runtimeContext)
            if images.IsDefaultOrEmpty {
                return nil
            }
            return BuildImageSetSafe(images)
        }

        private func TryCollectHostImages(
            loaded ImmutableArray[Assembly],
            runtimeContext DriverReferenceLoadContext?
        ) ImmutableArray[ReferenceImage] {
            let hostTpaSet = HostTpaPathsSet.Value
            let images = ImmutableArray.CreateBuilder[ReferenceImage]()
            let seen = HashSet[object](ReferenceEqualityComparer.Instance)
            let seenSimpleNames = HashSet[string](StringComparer.OrdinalIgnoreCase)
            let pending = Queue[ReferenceImage]()
            for asm in loaded {
                if !TryReadHostAssemblyImage(asm, hostTpaSet, out var image, out var path, out var isRawMetadata) ||
                    image == nil {
                    continue
                }
                seen.Add(image)
                if asm.GetName().Name is {} asmName && !string.IsNullOrEmpty(asmName) {
                    seenSimpleNames.Add(asmName)
                }
                let entry = ReferenceImage(image, path, true, isRawMetadata)
                images.Add(entry)
                if runtimeContext != nil && runtimeContext.HasProbeDirectories {
                    pending.Enqueue(entry)
                }
            }
            if images.Count == 0 {
                return ImmutableArray[ReferenceImage].Empty
            }
            // Collect transitive non-framework dependency images via DriverReferenceLoadContext's directory
            // probing policy (BFS in deterministic module and AssemblyRef table order), marked non-searched.
            if runtimeContext != nil && runtimeContext.HasProbeDirectories {
                while pending.Count > 0 {
                    let current = pending.Dequeue()
                    try {
                        let refNames = ReadAssemblyReferenceNames(current.Bytes, current.IsRawMetadata)
                        if refNames == nil {
                            continue
                        }
                        for refName in refNames {
                            try {
                                if string.IsNullOrEmpty(refName) || !seenSimpleNames.Add(refName) {
                                    continue
                                }
                                if !runtimeContext.TryResolveProbeDecision(
                                    refName,
                                    out var probedPath,
                                    out var hostReused
                                ) ||
                                    probedPath == nil {
                                    continue
                                }
                                var depBytes([]uint8)? = nil
                                var depPath string? = nil
                                var depIsRawMetadata = false
                                if hostReused != nil {
                                    if TryReadHostAssemblyImage(
                                        hostReused,
                                        hostTpaSet,
                                        out var reusedBytes,
                                        out var reusedPath,
                                        out var reusedIsRaw
                                    ) &&
                                        reusedBytes != nil {
                                        depBytes = reusedBytes
                                        depPath = reusedPath
                                        depIsRawMetadata = reusedIsRaw
                                    }
                                    // Issue #6543: never probe disk bytes through GetOrCaptureProbeBytes when the host
                                    // already loaded this assembly. Capturing corrupted or replaced disk bytes poisons
                                    // DriverReferenceLoadContext.Load for the live host assembly.

                                } else {
                                    let fullPath = Path.GetFullPath(probedPath)
                                    depPath = fullPath
                                    depBytes = if hostTpaSet.Contains(fullPath) {
                                        FallbackMetadataAssemblyResolver.GetOrReadSharedHostBytes(fullPath)
                                    } else {
                                        runtimeContext.GetOrCaptureProbeBytes(fullPath)
                                    }
                                }
                                if depBytes != nil && seen.Add(depBytes) &&
                                    HasAssemblyMetadata(depBytes, depIsRawMetadata) {
                                    let depEntry = ReferenceImage(depBytes, depPath, false, depIsRawMetadata)
                                    images.Add(depEntry)
                                    pending.Enqueue(depEntry)
                                }
                            } catch (ex Exception) when ex is IOException ||
                                ex is UnauthorizedAccessException ||
                                ex is BadImageFormatException ||
                                ex is NotSupportedException {
                                // Skip one unreadable sibling dependency without aborting remaining references.

                            }
                        }
                    } catch (ex Exception) when ex is IOException ||
                        ex is UnauthorizedAccessException ||
                        ex is BadImageFormatException ||
                        ex is NotSupportedException {
                        // Skip unreadable probed dependencies without failing host set construction.

                    }
                }
            }
            for tpaImage in GetHostTpaValidatedImages() {
                if seen.Add(tpaImage.Bytes) {
                    images.Add(tpaImage)
                }
            }
            return images.ToImmutable()
        }

        private func ReadAssemblyReferenceNames(image[]uint8, isRawMetadata bool) List[string]? {
            if isRawMetadata {
                using let provider = MetadataReaderProvider.FromMetadataImage(
                    ImmutableCollectionsMarshal.AsImmutableArray(image)
                )
                return CollectAssemblyReferenceNames(provider.GetMetadataReader())
            }
            using let pe = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(image))
            if !pe.HasMetadata {
                return nil
            }
            return CollectAssemblyReferenceNames(pe.GetMetadataReader())
        }

        private func CollectAssemblyReferenceNames(reader MetadataReader) List[string] {
            let names = List[string]()
            for refHandle in reader.AssemblyReferences {
                names.Add(reader.GetString(reader.GetAssemblyReference(refHandle).Name))
            }
            return names
        }

        private func TryReadHostAssemblyImage(
            asm Assembly,
            hostTpaSet ImmutableHashSet[string],
            out image([]uint8)?,
            out path string?,
            out isRawMetadata bool
        ) bool {
            image = nil
            path = nil
            isRawMetadata = false
            if asm.IsDynamic {
                return false
            }
            let hasPath = TryGetAssemblyPath(asm, out var resolvedPath) && !string.IsNullOrEmpty(resolvedPath)
            if AssemblyImages.TryGetValue(asm, out var registered) && HasAssemblyMetadata(registered) {
                image = registered
                path = if hasPath {
                    resolvedPath
                } else {
                    nil
                }
                return true
            }
            let fullPath = if hasPath {
                Path.GetFullPath(resolvedPath!!)
            } else {
                default(string?)
            }
            if fullPath != nil && hostTpaSet.Contains(fullPath) && File.Exists(fullPath) {
                try {
                    let bytes = FallbackMetadataAssemblyResolver.GetOrReadSharedHostBytes(fullPath)
                    if HasAssemblyMetadata(bytes) {
                        image = bytes
                        path = fullPath
                        return true
                    }
                } catch (ex Exception) when ex is IOException ||
                    ex is UnauthorizedAccessException ||
                    ex is BadImageFormatException ||
                    ex is NotSupportedException {
                    // Fall through to live in-memory metadata when the TPA file cannot be read.

                }
            }
            // Issue #6543: read live in-memory metadata for non-TPA loaded assemblies so corrupted,
            // deleted, or overwritten files on disk cannot desynchronize or break host image sets.
            if TryCaptureLoadedAssemblyMetadata(asm, out var captured) &&
                HasAssemblyMetadata(captured.Bytes, captured.IsRawMetadata) {
                image = captured.Bytes
                path = fullPath
                isRawMetadata = captured.IsRawMetadata
                return true
            }
            if fullPath == nil || !File.Exists(fullPath) {
                return false
            }
            try {
                let bytes = FallbackMetadataAssemblyResolver.GetOrReadSharedReferenceBytes(fullPath)
                if !HasAssemblyMetadata(bytes) {
                    return false
                }
                image = bytes
                path = fullPath
                return true
            } catch (ex Exception) when ex is IOException ||
                ex is UnauthorizedAccessException ||
                ex is BadImageFormatException ||
                ex is NotSupportedException {
                return false
            }
        }

        // ADR-0209 PR 1: in `handles` and `compare` mode, build the handle-backed set over the
        // same images, in the same order. In `compare` mode, also compare the two models by name.
        private func AttachImageSet(
            created ReferenceResolver,
            supplier FallbackMetadataAssemblyResolver,
            resolverPaths List[string]
        ) {
            let mode = MetadataModel.Current
            if mode == MetadataModelMode.Mlc {
                return
            }
            using let measurement = CompilationMeasurements.BeginPhase("references.image-set")
            let set = TryBuildImageSet(created.assemblies, supplier, resolverPaths)
            created.imageSet = set
            if mode == MetadataModelMode.Compare {
                MetadataModelComparison.CompareAndReport(created, set)
            }
        }

        private func HasAssemblyMetadata(image[]uint8, isRawMetadata bool = false) bool {
            try {
                if isRawMetadata {
                    using let provider = MetadataReaderProvider.FromMetadataImage(
                        ImmutableCollectionsMarshal.AsImmutableArray(image)
                    )
                    return provider.GetMetadataReader().IsAssembly
                }
                using let peReader = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(image))
                return peReader.HasMetadata && peReader.GetMetadataReader().IsAssembly
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                return false
            }
        }

        // The searched modules are the loaded assemblies. The other images of the resolver closure follow,
        // because the MetadataLoadContext reaches them through a type reference. Returns null when an
        // assembly has no image (a host assembly; PR 6 of ADR-0209 covers them) or an image is unreadable.
        private func TryBuildImageSet(
            loaded ImmutableArray[Assembly],
            supplier FallbackMetadataAssemblyResolver,
            resolverPaths List[string]
        ) ReferenceImageSet? {
            let images = ImmutableArray.CreateBuilder[ReferenceImage]()
            let seen = HashSet[object](ReferenceEqualityComparer.Instance)
            for asm in loaded {
                if !AssemblyImages.TryGetValue(asm, out var image) {
                    return nil
                }
                seen.Add(image)
                images.Add(
                    ReferenceImage(
                        image,
                        if TryGetAssemblyPath(asm, out var path) {
                            path
                        } else {
                            nil
                        },
                        true
                    )
                )
            }
            for path in resolverPaths {
                let image = supplier.GetImageFromPath(path)
                // The context loads a dependency only when a signature needs it, and skips an unreadable one.
                // The set skips it at construction, so one bad dependency does not hide the others.
                if image != nil && seen.Add(image) && HasAssemblyMetadata(image) {
                    images.Add(ReferenceImage(image, path, false))
                }
            }
            try {
                return ReferenceImageSet(images.ToImmutable())
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                return nil
            }
        }

        internal func FindBundledExtensionPath(
            baseDirectory string,
            runtimeDirectory string? = nil,
            useSdkToolsVariable bool = true
        ) string? {
            // Compiler cannot ProjectReference Gsharp.Extensions because its bootstrap
            // build already references Compiler; solution and SDK layouts provide it.
            return FindBundledRuntimePath(
                baseDirectory,
                runtimeDirectory,
                useSdkToolsVariable,
                "Gsharp.Extensions.dll",
                "Gsharp.Extensions",
                "extensions"
            )
        }

        internal func FindBundledChannelsRuntimePath(
            baseDirectory string,
            runtimeDirectory string? = nil,
            useSdkToolsVariable bool = true
        ) string? {
            // ADR-0174 D1. The compiler core deliberately takes no ProjectReference
            // on the channel runtime (emitted programs bind whichever runtime is in
            // the reference set); gsc/gsi ship it beside themselves, the solution
            // layout has it under out/bin/<Config>/Gsharp.Runtime.Channels/, and
            // the SDK NuGet under tools/channels/.
            return FindBundledRuntimePath(
                baseDirectory,
                runtimeDirectory,
                useSdkToolsVariable,
                "Gsharp.Runtime.Channels.dll",
                "Gsharp.Runtime.Channels",
                "channels"
            )
        }

        internal func FindBundledValuesRuntimePath(
            baseDirectory string,
            runtimeDirectory string? = nil,
            useSdkToolsVariable bool = true
        ) string? -> FindBundledRuntimePath(
            baseDirectory,
            runtimeDirectory,
            useSdkToolsVariable,
            "Gsharp.Runtime.Values.dll",
            "Gsharp.Runtime.Values",
            "values"
        )

        private func AppendBundledPath(paths List[string], bundledPath string?) {
            if bundledPath == nil {
                return
            }
            for path in paths {
                if string.Equals(Path.GetFullPath(path), bundledPath, StringComparison.OrdinalIgnoreCase) {
                    return
                }
                if Path.GetFileName(bundledPath) == "Gsharp.Runtime.Values.dll" && File.Exists(path) &&
                    AssemblyName.GetAssemblyName(path).Name == NativeSliceTypes.AssemblyName {
                    return
                }
            }
            paths.Add(bundledPath)
        }

        private func FindBundledRuntimePath(
            baseDirectory string,
            runtimeDirectory string?,
            useSdkToolsVariable bool,
            fileName string,
            projectFolder string,
            sdkFolder string
        ) string? {
            // ADR-0223 D4: the runtime directory of the caller comes first, then the folder beside the
            // application, then GSHARP_SDK_TOOLS_DIR. No process-wide directory exists, because two hosts
            // in one process can need different SDK versions. A candidate that is not portable IL is
            // skipped, so an R2R image of a runtime assembly never reaches user output (ADR-0207).
            let candidates = List[string]()
            if !string.IsNullOrEmpty(runtimeDirectory) {
                candidates.Add(Path.Combine(runtimeDirectory, sdkFolder, fileName))
                candidates.Add(Path.Combine(runtimeDirectory, fileName))
            }
            candidates.Add(Path.Combine(baseDirectory, fileName))
            candidates.Add(Path.Combine(baseDirectory, "..", projectFolder, fileName))
            candidates.Add(Path.Combine(baseDirectory, "..", sdkFolder, fileName))
            // A driver that already chose between its switch and the variable passes `false`, so the
            // variable never overrides the switch (ADR-0207).
            let sdkToolsDirectory = if useSdkToolsVariable {
                Environment.GetEnvironmentVariable("GSHARP_SDK_TOOLS_DIR")
            } else {
                nil
            }
            if !string.IsNullOrEmpty(sdkToolsDirectory) {
                candidates.Add(Path.Combine(sdkToolsDirectory, sdkFolder, fileName))
            }
            return candidates.Select(Path.GetFullPath).FirstOrDefault(IsPortableBundledFile)
        }

        private func IsPortableBundledFile(path string) bool {
            if !File.Exists(path) {
                return false
            }
            try {
                using let stream = File.OpenRead(path)
                let headers = PEHeaders(stream)
                // 0x14C is the machine of a portable IL assembly. ReadyToRun images
                // carry another value (the architecture XOR an OS tag).
                return headers.CoffHeader.Machine == Machine.I386
            } catch (IOException) {
                return false
            } catch (BadImageFormatException) {
                // A file that is not a PE image is not a ReadyToRun image either. The caller
                // reports it when it loads the file.
                return true
            }
        }

        private func StripTrailingArity(name string) string {
            var suffix = name.Length
            while suffix > 0 && char.IsAsciiDigit(name[suffix - 1]) {
                suffix--
            }
            return if suffix > 0 && suffix < name.Length && name[suffix - 1] == '`' {
                name.Substring(0, suffix - 1)
            } else {
                name
            }
        }

        private func BuildArityInsensitiveTypeNamesForNames(names IEnumerable[string]) Dictionary[
            string,
            ImmutableArray[string]
        ] {
            using let measurement = CompilationMeasurements.BeginPhase("references.arity-name-index")
            let rawNames = names.ToArray()
            let canonicalizable = CollectCanonicalizableNames(rawNames)
            let scopes = if canonicalizable != nil {
                BuildTypeNameScopesForReserved(rawNames, canonicalizable)
            } else {
                default(Dictionary[string, HashSet[string]]?)
            }
            let groups = Dictionary[string, List[string]](rawNames.Length, StringComparer.Ordinal)
            let AddKey = func (key string, rawName string) {
                if !groups.TryGetValue(key, out var group) {
                    group = List[string]()
                    groups.Add(key, group)
                }
                group.Add(rawName)
            }
            for name in rawNames {
                let rawKey = StripTrailingArity(name)
                AddKey(rawKey, name)
                let canonical = if scopes != nil && canonicalizable!!.Contains(name) {
                    CanonicalTypeName(name, scopes)
                } else {
                    name
                }
                let canonicalKey = if object.ReferenceEquals(canonical, name) {
                    rawKey
                } else {
                    StripTrailingArity(canonical)
                }
                if !string.Equals(canonicalKey, rawKey, StringComparison.Ordinal) {
                    AddKey(canonicalKey, name)
                }
                if canonicalKey.IndexOf('+') >= 0 {
                    let dottedKey = canonicalKey.Replace('+', '.')
                    if !string.Equals(dottedKey, canonicalKey, StringComparison.Ordinal) && !string.Equals(
                        dottedKey,
                        rawKey,
                        StringComparison.Ordinal
                    ) {
                        AddKey(dottedKey, name)
                    }
                }
            }
            let result = Dictionary[string, ImmutableArray[string]](groups.Count, StringComparer.Ordinal)
            for pair in groups {
                result.Add(pair.Key, pair.Value.ToImmutableArray())
            }
            return result
        }

        private func BuildNamespaceIndexForNames(names IEnumerable[string]) ImmutableHashSet[string] {
            using let measurement = CompilationMeasurements.BeginPhase("references.namespace-index")
            let builder = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
            let distinctRawNamespaces = List[string]()
            var lastRawNs = string.Empty
            for name in names {
                let nestedIndex = name.IndexOf('+')
                let limit = if nestedIndex >= 0 {
                    nestedIndex
                } else {
                    name.Length
                }
                if limit <= 1 {
                    continue
                }
                let lastDot = name.LastIndexOf('.', limit - 1)
                if lastDot <= 0 {
                    continue
                }
                if lastRawNs.Length == lastDot && name.AsSpan(0, lastDot).SequenceEqual(lastRawNs.AsSpan()) {
                    continue
                }
                let rawNs = name.Substring(0, lastDot)
                lastRawNs = rawNs
                if builder.Add(rawNs) {
                    distinctRawNamespaces.Add(rawNs)
                    for var sep = rawNs.LastIndexOf('.'); sep > 0; sep = rawNs.LastIndexOf('.', sep - 1) {
                        if !builder.Add(rawNs.Substring(0, sep)) {
                            break
                        }
                    }
                }
            }
            var hasCanonicalizableNs = false
            for rawNs in distinctRawNamespaces {
                if NamespaceNeedsCanonicalization(rawNs) {
                    hasCanonicalizableNs = true
                    break
                }
            }
            if hasCanonicalizableNs {
                let nsScopes = BuildNamespaceScopes(distinctRawNamespaces)
                for rawNs in distinctRawNamespaces {
                    if !NamespaceNeedsCanonicalization(rawNs) {
                        continue
                    }
                    let canonicalNs = CanonicalNamespaceName(rawNs, nsScopes)
                    if builder.Add(canonicalNs) {
                        for var sep = canonicalNs.LastIndexOf('.'); sep > 0; sep = canonicalNs.LastIndexOf(
                            '.',
                            sep - 1
                        ) {
                            if !builder.Add(canonicalNs.Substring(0, sep)) {
                                break
                            }
                        }
                    }
                }
            }
            return builder.ToImmutable()
        }

        private func BuildEmittedTypeNameIndex(nameIndex Dictionary[string, int32]) Dictionary[string, string] {
            let names = nameIndex.Keys
            let canonicalizable = CollectCanonicalizableNames(names)
            let scopes = if canonicalizable != nil {
                BuildTypeNameScopesForReserved(names, canonicalizable)
            } else {
                default(Dictionary[string, HashSet[string]]?)
            }
            let index = Dictionary[string, string](StringComparer.Ordinal)
            for candidate in names {
                let hasNested = candidate.IndexOf('+') >= 0
                if scopes != nil && canonicalizable!!.Contains(candidate) {
                    let canonical = CanonicalTypeName(candidate, scopes)
                    if !string.Equals(canonical, candidate, StringComparison.Ordinal) && !nameIndex.ContainsKey(
                        canonical
                    ) {
                        index.TryAdd(canonical, candidate)
                    }
                    if hasNested || canonical.IndexOf('+') >= 0 {
                        let dotted = canonical.Replace('+', '.')
                        if !string.Equals(dotted, candidate, StringComparison.Ordinal) && !nameIndex.ContainsKey(
                            dotted
                        ) {
                            index.TryAdd(dotted, candidate)
                        }
                    }
                } else if hasNested {
                    let dotted = candidate.Replace('+', '.')
                    if !nameIndex.ContainsKey(dotted) {
                        index.TryAdd(dotted, candidate)
                    }
                }
            }
            return index
        }

        private func MightBeReservedIdentifier(text string, start int32, length int32) bool ->
        length > 0 && text[start] >= 'a' && text[start] <= 'z'

        private func IsReservedSegment(text string, start int32, length int32, context IdentifierNameContext) bool {
            if !MightBeReservedIdentifier(text, start, length) {
                return false
            }
            return SyntaxFacts.IsReservedIdentifier(text.Substring(start, length), context)
        }

        private func CheckTypeSegmentReserved(fullName string, start int32, length int32) bool {
            if length <= 0 || !MightBeReservedIdentifier(fullName, start, length) {
                return false
            }
            let arity = fullName.IndexOf('`', start, length)
            let nameLen = if arity >= 0 {
                arity - start
            } else {
                length
            }
            return IsReservedSegment(fullName, start, nameLen, IdentifierNameContext.Type)
        }

        private func NamespaceNeedsCanonicalization(rawNs string) bool {
            var segStart = 0
            for var i = 0; i <= rawNs.Length; i++ {
                if i == rawNs.Length || rawNs[i] == '.' {
                    let segLen = i - segStart
                    if segLen > 0 {
                        if rawNs.IndexOf('`', segStart, segLen) >= 0 {
                            return true
                        }
                        if IsReservedSegment(rawNs, segStart, segLen, IdentifierNameContext.General) {
                            return true
                        }
                    }
                    segStart = i + 1
                }
            }
            return false
        }

        private func NeedsCanonicalization(fullName string) bool {
            let nestedIndex = fullName.IndexOf('+')
            let topEnd = if nestedIndex >= 0 {
                nestedIndex
            } else {
                fullName.Length
            }
            let nsEnd = if topEnd > 0 {
                fullName.LastIndexOf('.', topEnd - 1)
            } else {
                -1
            }
            if nsEnd >= 0 {
                var segStart = 0
                for var i = 0; i <= nsEnd; i++ {
                    if i == nsEnd || fullName[i] == '.' {
                        let segLen = i - segStart
                        if segLen > 0 {
                            if fullName.IndexOf('`', segStart, segLen) >= 0 {
                                return true
                            }
                            if IsReservedSegment(fullName, segStart, segLen, IdentifierNameContext.General) {
                                return true
                            }
                        }
                        segStart = i + 1
                    }
                }
            }
            let topTypeStart = nsEnd + 1
            if CheckTypeSegmentReserved(fullName, topTypeStart, topEnd - topTypeStart) {
                return true
            }
            if nestedIndex >= 0 {
                var segStart = nestedIndex + 1
                for var i = segStart; i <= fullName.Length; i++ {
                    if i == fullName.Length || fullName[i] == '+' {
                        if CheckTypeSegmentReserved(fullName, segStart, i - segStart) {
                            return true
                        }
                        segStart = i + 1
                    }
                }
            }
            return false
        }

        private func CollectCanonicalizableNames(rawNames IEnumerable[string]) HashSet[string]? {
            var result HashSet[string]? = nil
            for name in rawNames {
                if NeedsCanonicalization(name) {
                    result ??= HashSet[string](StringComparer.Ordinal)
                    result.Add(name)
                }
            }
            return result
        }

        private func BuildNamespaceScopes(distinctRawNamespaces List[string]) Dictionary[string, HashSet[string]] {
            let scopes = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
            let Add = func ($scope string, name string) {
                if !scopes.TryGetValue($scope, out var names) {
                    names = HashSet[string](StringComparer.Ordinal)
                    scopes[$scope] = names
                }
                names.Add(name)
            }
            for rawNs in distinctRawNamespaces {
                let parts = rawNs.Split('.')
                var parent = "namespace:"
                for part in parts {
                    Add(parent, StripArity(part))
                    parent += "." + part
                }
            }
            return scopes
        }

        private func CanonicalNamespaceName(rawNs string, scopes IReadOnlyDictionary[string, HashSet[string]]) string {
            let parts = rawNs.Split('.')
            let canonical = [parts.Length]string
            var parent = "namespace:"
            for var i = 0; i < parts.Length; i++ {
                let part = parts[i]
                let sourceName = StripArity(part)
                scopes.TryGetValue(parent, out var siblingNames)
                canonical[i] = GetEmittedIdentifierWithScopeSet(sourceName, IdentifierNameContext.General, siblingNames)
                parent += "." + part
            }
            return string.Join(".", canonical)
        }

        private func GetEmittedIdentifierWithScopeSet(
            name string,
            context IdentifierNameContext,
            occupied HashSet[string]?
        ) string {
            if string.IsNullOrEmpty(name) || !SyntaxFacts.IsReservedIdentifier(name, context) {
                return name
            }
            var candidate = name + "_"
            while occupied != nil && occupied.Contains(candidate) {
                candidate += "_"
            }
            return candidate
        }

        private func BuildTypeNameScopesForReserved(
            rawNames IEnumerable[string],
            canonicalizable HashSet[string]
        ) Dictionary[string, HashSet[string]] {
            // Collect only the parent scopes that actually hold at least one reserved segment.
            let scopes = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
            var needNamespaceScopes = false
            var needNestedTypeScopes = false
            for fullName in canonicalizable {
                SplitRawTypeName(fullName, out var namespaceParts, out var typeParts)
                var parent = "namespace:"
                for part in namespaceParts {
                    let sourceName = StripArity(part)
                    if SyntaxFacts.IsReservedIdentifier(sourceName, IdentifierNameContext.General) {
                        needNamespaceScopes = true
                        if !scopes.ContainsKey(parent) {
                            scopes[parent] = HashSet[string](StringComparer.Ordinal)
                        }
                    }
                    parent += "." + part
                }
                parent = "type:" + string.Join(".", namespaceParts)
                for var i = 0; i < typeParts.Length; i++ {
                    let part = typeParts[i]
                    let sourceName = StripArity(part)
                    if SyntaxFacts.IsReservedIdentifier(sourceName, IdentifierNameContext.Type) {
                        if i > 0 {
                            needNestedTypeScopes = true
                        }
                        if !scopes.ContainsKey(parent) {
                            scopes[parent] = HashSet[string](StringComparer.Ordinal)
                        }
                    }
                    parent += "+" + part
                }
            }
            if scopes.Count == 0 {
                return scopes
            }
            var lastRawNs string? = nil
            var lastTypeScopeSet HashSet[string]? = nil
            let seenNamespaces = if needNamespaceScopes {
                HashSet[string](StringComparer.Ordinal)
            } else {
                default(HashSet[string]?)
            }
            for fullName in rawNames {
                let nestedIndex = fullName.IndexOf('+')
                let topEnd = if nestedIndex >= 0 {
                    nestedIndex
                } else {
                    fullName.Length
                }
                let nsEnd = if topEnd > 0 {
                    fullName.LastIndexOf('.', topEnd - 1)
                } else {
                    -1
                }
                let rawNsLen = if nsEnd >= 0 {
                    nsEnd
                } else {
                    0
                }
                var typeScopeSet HashSet[string]?
                if lastRawNs != nil &&
                    lastRawNs.Length == rawNsLen &&
                    (rawNsLen == 0 || fullName.AsSpan(0, rawNsLen).SequenceEqual(lastRawNs.AsSpan())) {
                    typeScopeSet = lastTypeScopeSet
                } else {
                    let rawNs = if nsEnd >= 0 {
                        fullName.Substring(0, nsEnd)
                    } else {
                        string.Empty
                    }
                    lastRawNs = rawNs
                    scopes.TryGetValue("type:" + rawNs, out typeScopeSet)
                    lastTypeScopeSet = typeScopeSet
                    if seenNamespaces != nil && nsEnd >= 0 && seenNamespaces.Add(rawNs) {
                        let nsParts = rawNs.Split('.')
                        var nsParent = "namespace:"
                        for part in nsParts {
                            if scopes.TryGetValue(nsParent, out var nsSet) {
                                nsSet.Add(StripArity(part))
                            }
                            nsParent += "." + part
                        }
                    }
                }
                if typeScopeSet != nil {
                    let topType = fullName.Substring(nsEnd + 1, topEnd - (nsEnd + 1))
                    typeScopeSet.Add(StripArity(topType))
                }
                if needNestedTypeScopes && nestedIndex >= 0 {
                    let rawNs = lastRawNs ?? string.Empty
                    let topType = fullName.Substring(nsEnd + 1, topEnd - (nsEnd + 1))
                    var parent = "type:" + rawNs + "+" + topType
                    var segStart = nestedIndex + 1
                    for var i = segStart; i <= fullName.Length; i++ {
                        if i == fullName.Length || fullName[i] == '+' {
                            let part = fullName.Substring(segStart, i - segStart)
                            if scopes.TryGetValue(parent, out var nestedSet) {
                                nestedSet.Add(StripArity(part))
                            }
                            parent += "+" + part
                            segStart = i + 1
                        }
                    }
                }
            }
            return scopes
        }

        private func CanonicalTypeName(rawName string, scopes IReadOnlyDictionary[string, HashSet[string]]) string {
            SplitRawTypeName(rawName, out var namespaceParts, out var typeParts)
            let canonicalNamespace = List[string](namespaceParts.Length)
            var parent = "namespace:"
            for part in namespaceParts {
                let sourceName = StripArity(part)
                scopes.TryGetValue(parent, out var siblingNames)
                canonicalNamespace.Add(
                    GetEmittedIdentifierWithScopeSet(sourceName, IdentifierNameContext.General, siblingNames)
                )
                parent += "." + part
            }
            let canonicalTypes = List[string](typeParts.Length)
            parent = "type:" + string.Join(".", namespaceParts)
            for part in typeParts {
                let arityIndex = part.IndexOf('`')
                let sourceName = if arityIndex >= 0 {
                    part.Substring(0, arityIndex)
                } else {
                    part
                }
                let arity = if arityIndex >= 0 {
                    part.Substring(arityIndex)
                } else {
                    string.Empty
                }
                scopes.TryGetValue(parent, out var siblingNames)
                canonicalTypes.Add(
                    GetEmittedIdentifierWithScopeSet(sourceName, IdentifierNameContext.Type, siblingNames) + arity
                )
                parent += "+" + part
            }
            let typeName = string.Join("+", canonicalTypes)
            return if canonicalNamespace.Count == 0 {
                typeName
            } else {
                string.Join(".", canonicalNamespace) + "." + typeName
            }
        }

        private func SplitRawTypeName(fullName string, out namespaceParts[]string, out typeParts[]string) {
            let nestedIndex = fullName.IndexOf('+')
            let topLevel = if nestedIndex >= 0 {
                fullName.Substring(0, nestedIndex)
            } else {
                fullName
            }
            let namespaceEnd = topLevel.LastIndexOf('.')
            namespaceParts = if namespaceEnd >= 0 {
                topLevel.Substring(0, namespaceEnd).Split('.')
            } else {
                Array.Empty[string]()
            }
            let topType = if namespaceEnd >= 0 {
                topLevel.Substring(namespaceEnd + 1)
            } else {
                topLevel
            }
            let nestedTypes = if nestedIndex >= 0 {
                fullName.Substring(nestedIndex + 1)
            } else {
                string.Empty
            }
            typeParts = if string.IsNullOrEmpty(nestedTypes) {
                []string{topType}
            } else {
                []string{topType}.Concat(nestedTypes.Split('+')).ToArray()
            }
        }

        private func StripArity(name string) string {
            let arityIndex = name.IndexOf('`')
            return if arityIndex >= 0 {
                name.Substring(0, arityIndex)
            } else {
                name
            }
        }

        // ADR-0107: materialise the CLR Type for a name the warm index claims is
        // resolvable. Prefer the recorded declaring assembly; if that assembly cannot
        // satisfy GetType (e.g. a stale/edge forwarder), fall back to an in-order scan
        // of every assembly so resolution still finds the first declarer — exactly the
        // precedence the type-name index encodes. Returns false only if no assembly can
        // produce the type, in which case the caller records a (conservative) miss.
        private func SafeGetType(assembly Assembly, fullName string) Type? {
            try {
                return assembly.GetType(fullName)
            } catch (FileNotFoundException) {
                return nil
            } catch (BadImageFormatException) {
                return nil
            } catch (TypeLoadException) {
                return nil
            }
        }

        internal func IsProjectionFailure(ex Exception) bool -> ClrTypeUtilities.IsMetadataLoadFailure(ex) ||
            ex is ArgumentException ||
            ex is InvalidOperationException

        private let ImageTypeNameIndexes ConcurrentDictionary[string, ReferenceTypeNameIndex] = ConcurrentDictionary[
            string,
            ReferenceTypeNameIndex
        ](StringComparer.Ordinal)

        private func CreateTypeNameIndex(assemblies ImmutableArray[Assembly]) Lazy[ReferenceTypeNameIndex] -> Lazy[
            ReferenceTypeNameIndex
        ](() -> GetOrBuildTypeNameIndex(assemblies), LazyThreadSafetyMode.ExecutionAndPublication)

        private func GetOrBuildTypeNameIndex(assemblies ImmutableArray[Assembly]) ReferenceTypeNameIndex {
            if TryGetAssemblySetFingerprintKey(assemblies, out var key) && ImageTypeNameIndexes.TryGetValue(
                key,
                out var cached
            ) {
                return cached
            }
            let built = BuildTypeNameIndex(assemblies)
            if key != nil && built.LoadedTypes.Count == 0 {
                if ImageTypeNameIndexes.Count >= 32 {
                    ImageTypeNameIndexes.Clear()
                }
                ImageTypeNameIndexes.TryAdd(key, built)
            }
            return built
        }

        private func TryGetAssemblySetFingerprintKey(
            assemblies ImmutableArray[Assembly],
            @NotNullWhen(true) out key string?
        ) bool {
            key = nil
            if assemblies.Length == 0 {
                return false
            }
            let parts = [assemblies.Length]string
            for var i = 0; i < assemblies.Length; i++ {
                if !AssemblyContentFingerprints.TryGetValue(assemblies[i], out var fingerprint) || string.IsNullOrEmpty(
                    fingerprint.Value
                ) {
                    return false
                }
                parts[i] = assemblies[i].ManifestModule.ModuleVersionId.ToString("N") + ":" + fingerprint.Value
            }
            key = string.Join("|", parts)
            return true
        }

        private func GetDefaultTypeNameIndex(assemblies ImmutableArray[Assembly]) Lazy[ReferenceTypeNameIndex] {
            lock DefaultTypeNameIndexGate {
                if defaultTypeNameIndex == nil || !defaultTypeNameIndexAssemblies.SequenceEqual(assemblies) {
                    defaultTypeNameIndexAssemblies = assemblies
                    defaultTypeNameIndex = CreateTypeNameIndex(assemblies)
                }
                return defaultTypeNameIndex!!
            }
        }

        // Issue #854: build the full-name -> declaring-assembly-index map for TryResolveType.
        // Visit the assemblies in `assemblies` order. The first assembly that declares a name wins.
        // The names come from the metadata tables. No Type is created here.
        private func BuildTypeNameIndex(assemblies ImmutableArray[Assembly]) ReferenceTypeNameIndex {
            using let measurement = CompilationMeasurements.BeginPhase("references.type-name-index")
            let namesByAssembly = ReadTypeNames(assemblies)
            var totalNames = 0
            for var i = 0; i < namesByAssembly.Count; i++ {
                totalNames += namesByAssembly[i].Defined.Count
            }
            let index = Dictionary[string, int32](totalNames, StringComparer.Ordinal)
            let loadedTypes = Dictionary[string, Type](StringComparer.Ordinal)
            for var i = 0; i < assemblies.Length; i++ {
                let names = namesByAssembly[i].Defined
                let types = if AssemblyImages.TryGetValue(assemblies[i], out _) {
                    List[Type]()
                } else {
                    namesByAssembly[i].Types
                }
                for var n = 0; n < names.Count; n++ {
                    if index.TryAdd(names[n], i) && types.Count > 0 {
                        loadedTypes[names[n]] = types[n]
                    }
                }
            }
            return ReferenceTypeNameIndex(
                index,
                loadedTypes,
                Lazy[ImmutableHashSet[string]](
                    () -> BuildNamespaceIndexForNames(cast[IEnumerable[string]](index.Keys)),
                    LazyThreadSafetyMode.ExecutionAndPublication
                ),
                Lazy[Dictionary[string, ImmutableArray[string]]](
                    () -> BuildArityInsensitiveTypeNamesForNames(cast[IEnumerable[string]](index.Keys)),
                    LazyThreadSafetyMode.ExecutionAndPublication
                ),
                Lazy[Dictionary[string, string]](
                    () -> BuildEmittedTypeNameIndex(index),
                    LazyThreadSafetyMode.ExecutionAndPublication
                )
            )
        }

        // Gives the type names of each assembly, in the order that reflection reports them.
        // BuildTypeNameIndex and ExportMetadataIndex both use it, so the computed index
        // and the persisted index have the same names.
        // An assembly with an image is read from its metadata tables.
        // Any other assembly (a host runtime assembly) is read through reflection.
        // Its Types then hold the Type of each name.
        // Each forwarded name follows the defined names, as reflection reports it.
        private func GetTypeNameScopeKey(asm Assembly, imageOf Func[string, ([]uint8)?]?) string {
            if AssemblyImageLookups.TryGetValue(asm, out var explicitLookup) {
                return "mlc:" + RuntimeHelpers.GetHashCode(explicitLookup).ToString()
            }
            if imageOf != nil {
                return "ext:" + RuntimeHelpers.GetHashCode(imageOf).ToString()
            }
            if AssemblyLoadContext.GetLoadContext(asm) is {} alc {
                return "alc:" + RuntimeHelpers.GetHashCode(alc).ToString()
            }
            return "ext"
        }

        private func MakeScopedTypeNameKey(scopeKey string, simpleName string) string -> scopeKey + "\0" + simpleName

        private func ReadTypeNames(assemblies ImmutableArray[Assembly]) List[AssemblyTypeNames] {
            let count = assemblies.Length
            let result = List[AssemblyTypeNames](count)
            let scopeKeys = List[string](count)
            let scopedKnown = Dictionary[string, AssemblyTypeNames](count, StringComparer.OrdinalIgnoreCase)
            let externalDirLookups = ConcurrentDictionary[string, Func[string, ([]uint8)?]](
                StringComparer.OrdinalIgnoreCase
            )
            let defaultScopeKey = "alc:" + RuntimeHelpers.GetHashCode(AssemblyLoadContext.Default).ToString()
            // Read independent assembly metadata into indexed slots so parallelism never changes
            // assembly order or wraps worker exceptions in AggregateException (#5167).
            let rawResults = [count]AssemblyTypeNames
            if count >= 8 && Environment.ProcessorCount > 1 {
                let rawFailures = [count]ExceptionDispatchInfo?
                let options = ParallelOptions(){MaxDegreeOfParallelism = Math.Min(Environment.ProcessorCount, 8)}
                Parallel.For(
                    0,
                    count,
                    options,
                    (i int32) -> {
                        try {
                            rawResults[i] = ReadAssemblyTypeNames(assemblies[i], externalDirLookups)
                        } catch (ex Exception) {
                            rawFailures[i] = ExceptionDispatchInfo.Capture(ex)
                        }
                    }
                )
                for var i = 0; i < count; i++ {
                    rawFailures[i]?.Throw()
                }
            } else {
                for var i = 0; i < count; i++ {
                    rawResults[i] = ReadAssemblyTypeNames(assemblies[i], externalDirLookups)
                }
            }
            for var i = 0; i < count; i++ {
                let asm = assemblies[i]
                let names = rawResults[i]
                let scopeKey = GetTypeNameScopeKey(asm, names.ImageOf)
                result.Add(names)
                scopeKeys.Add(scopeKey)
                let simpleName = asm.GetName().Name ?? string.Empty
                scopedKnown.TryAdd(MakeScopedTypeNameKey(scopeKey, simpleName), names)
                if scopeKey.StartsWith("ext:", StringComparison.Ordinal) {
                    scopedKnown.TryAdd(MakeScopedTypeNameKey("ext", simpleName), names)
                }
            }
            let visiting = HashSet[string](StringComparer.OrdinalIgnoreCase)
            let added = List[string]()
            for var i = 0; i < result.Count; i++ {
                let names = result[i]
                let scopeKey = scopeKeys[i]
                let driverAlc = AssemblyLoadContext.GetLoadContext(assemblies[i]) as DriverReferenceLoadContext
                added.Clear()
                var exact = true
                for forward in names.Forwarded {
                    visiting.Clear()
                    let declaring = FindDeclaringAssembly(
                        forward.Key,
                        forward.Value,
                        scopeKey,
                        names.ImageOf,
                        driverAlc,
                        scopedKnown,
                        defaultScopeKey,
                        visiting,
                        out var unverifiable
                    )
                    if unverifiable {
                        exact = false
                        break
                    }
                    if declaring != nil {
                        // Reflection reports the type, then its public nested types
                        // as the declaring assembly lists them.
                        AddWithPublicNestedTypes(declaring, forward.Key, added)
                    }
                }
                if exact {
                    names.Defined.AddRange(added)
                } else {
                    // The reader cannot answer exactly for this forward. Never keep a
                    // partial answer: read the whole assembly through reflection.
                    let reflected = ReadThroughReflection(assemblies[i])
                    result[i] = reflected
                    let scopedEntryKey = MakeScopedTypeNameKey(scopeKey, assemblies[i].GetName().Name ?? string.Empty)
                    if scopedKnown.TryGetValue(scopedEntryKey, out var current) && object.ReferenceEquals(
                        current,
                        names
                    ) {
                        scopedKnown[scopedEntryKey] = reflected
                    }
                }
            }
            return result
        }

        private func AddWithPublicNestedTypes(declaring AssemblyTypeNames, name string, destination List[string]) {
            let stack = Stack[string]()
            let seen = HashSet[string](StringComparer.Ordinal)
            stack.Push(name)
            while stack.Count > 0 {
                let current = stack.Pop()
                if !seen.Add(current) {
                    continue
                }
                destination.Add(current)
                if declaring.PublicNested.TryGetValue(current, out var children) {
                    for var i = children.Count - 1; i >= 0; i-- {
                        stack.Push(children[i])
                    }
                }
            }
        }

        private func GetOrCreateExternalDirectoryImageLookup(
            directory string,
            cache ConcurrentDictionary[string, Func[string, ([]uint8)?]]
        ) Func[string, ([]uint8)?] {
            let normalized = Path.GetFullPath(directory)
            if cache.TryGetValue(normalized, out var existing) {
                return existing
            }
            let lookup Func[string, ([]uint8)?] = (simpleName string) -> {
                if string.IsNullOrEmpty(simpleName) || simpleName.IndexOfAny([]char{'/', '\\', ':'}) >= 0 ||
                    simpleName.Contains("..", StringComparison.Ordinal) {
                    return nil
                }
                let candidate = Path.Combine(normalized, simpleName + ".dll")
                if !File.Exists(candidate) {
                    return nil
                }
                try {
                    return File.ReadAllBytes(candidate)
                } catch (IOException) {
                    return nil
                } catch (UnauthorizedAccessException) {
                    return nil
                }
            }
            return cache.GetOrAdd(normalized, lookup)
        }

        private let MetadataLoadContextAssembly Assembly = typeof(MetadataLoadContext).Assembly

        internal func IsExternalMetadataLoadContextAssembly(asm Assembly) bool -> AssemblyLoadContext.GetLoadContext(
            asm
        ) == nil &&
            !asm.IsDynamic &&
            asm.GetType().Assembly == MetadataLoadContextAssembly

        private func ReadAssemblyTypeNames(
            asm Assembly,
            externalDirLookups ConcurrentDictionary[string, Func[string, ([]uint8)?]]
        ) AssemblyTypeNames {
            let defined = List[string]()
            let forwarded = List[KeyValuePair[string, string]]()
            let publicNested = Dictionary[string, List[string]](StringComparer.Ordinal)
            let isExternalMlc = IsExternalMetadataLoadContextAssembly(asm)
            if AssemblyImages.TryGetValue(asm, out var image) {
                let _ = AssemblyImageLookups.TryGetValue(asm, out var imageOf)
                if imageOf == nil && isExternalMlc && TryGetAssemblyPath(asm, out var regPath) && Path.GetDirectoryName(
                    regPath
                ) is {} regDir &&
                    !string.IsNullOrEmpty(regDir) {
                    imageOf = GetOrCreateExternalDirectoryImageLookup(regDir, externalDirLookups)
                }
                if MetadataTypeNameReader.TryReadAllNames(image, defined, forwarded, publicNested) {
                    return AssemblyTypeNames(defined, forwarded, List[Type](), publicNested, imageOf)
                }
                return AssemblyTypeNames(
                    List[string](),
                    List[KeyValuePair[string, string]](),
                    List[Type](),
                    Dictionary[string, List[string]](StringComparer.Ordinal),
                    nil
                )
            }
            if isExternalMlc {
                if TryGetAssemblyPath(asm, out var externalPath) {
                    try {
                        let externalImage = File.ReadAllBytes(externalPath)
                        let _ = AssemblyImageLookups.TryGetValue(asm, out var imageOf)
                        if imageOf == nil && Path.GetDirectoryName(externalPath) is {} extDir && !string.IsNullOrEmpty(
                            extDir
                        ) {
                            imageOf = GetOrCreateExternalDirectoryImageLookup(extDir, externalDirLookups)
                        }
                        if MetadataTypeNameReader.TryReadAllNames(externalImage, defined, forwarded, publicNested) {
                            return AssemblyTypeNames(defined, forwarded, List[Type](), publicNested, imageOf)
                        }
                    } catch (IOException) { } catch (UnauthorizedAccessException) { }
                }
                return AssemblyTypeNames(
                    List[string](),
                    List[KeyValuePair[string, string]](),
                    List[Type](),
                    Dictionary[string, List[string]](StringComparer.Ordinal),
                    nil
                )
            }
            return ReadThroughReflection(asm)
        }

        private func ReadThroughReflection(asm Assembly) AssemblyTypeNames {
            let defined = List[string]()
            let forwarded = List[KeyValuePair[string, string]]()
            let publicNested = Dictionary[string, List[string]](StringComparer.Ordinal)
            let types = List[Type]()
            for t in EnumerateDefinedAndForwardedTypes(asm) {
                if t.FullName is {} fullName {
                    defined.Add(fullName)
                    types.Add(t)
                    // Build the same parent -> public nested types map that the
                    // metadata reader builds, so a forward to this assembly is
                    // followed by the same nested types on both paths.
                    if t.IsNestedPublic && t.DeclaringType?.FullName is {} outer {
                        if !publicNested.TryGetValue(outer, out var children) {
                            children = List[string]()
                            publicNested[outer] = children
                        }
                        if !children.Contains(fullName) {
                            children.Add(fullName)
                        }
                    }
                }
            }
            return AssemblyTypeNames(defined, forwarded, types, publicNested, nil)
        }

        private func TryReadLiveDefaultAssemblyTypeNames(
            simpleName string,
            defaultScopeKey string,
            scopedKnown Dictionary[string, AssemblyTypeNames]
        ) AssemblyTypeNames? {
            var candidate Assembly? = nil
            for loaded in AssemblyLoadContext.Default.Assemblies {
                if string.Equals(loaded.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase) {
                    candidate = loaded
                    break
                }
            }
            if candidate == nil || !TryCaptureLoadedAssemblyMetadata(candidate, out var metadata) {
                return nil
            }
            let defined = List[string]()
            let forwarded = List[KeyValuePair[string, string]]()
            let publicNested = Dictionary[string, List[string]](StringComparer.Ordinal)
            var readOk = false
            try {
                readOk = metadata.Read(
                    (reader MetadataReader) -> MetadataTypeNameReader.TryReadAllNames(
                        reader,
                        defined,
                        forwarded,
                        publicNested
                    )
                )
            } catch (ex Exception) when ex is BadImageFormatException ||
                ex is InvalidDataException ||
                ex is IOException ||
                ex is InvalidOperationException {
                return nil
            }
            if !readOk {
                return nil
            }
            let names = AssemblyTypeNames(defined, forwarded, List[Type](), publicNested, nil)
            scopedKnown[MakeScopedTypeNameKey(defaultScopeKey, simpleName)] = names
            return names
        }

        // Reflection reports a forwarded type only when it loads.
        // The same load context must supply the target assembly.
        // The target must declare the type, or forward it to an assembly that does.
        // Returns the assembly that declares the type, or null.
        // `unverifiable` is set when the target image cannot be read here.
        // The caller then reads the forwarding assembly through reflection.
        private func FindDeclaringAssembly(
            name string,
            target string,
            scopeKey string,
            imageOf Func[string, ([]uint8)?]?,
            driverAlc DriverReferenceLoadContext?,
            scopedKnown Dictionary[string, AssemblyTypeNames],
            defaultScopeKey string,
            visiting HashSet[string],
            out unverifiable bool
        ) AssemblyTypeNames? {
            unverifiable = false
            let work = Stack[
                (
                    Target string,
                    ScopeKey string,
                    ImageOf Func[string, ([]uint8)?]?,
                    DriverAlc DriverReferenceLoadContext?
                )
            ]()
            work.Push((target, scopeKey, imageOf, driverAlc))
            while work.Count > 0 {
                let (curTarget, curScopeKey, curImageOf, curDriverAlc) = work.Pop()
                var targetScopeKey = curScopeKey
                var nextDriverAlc = curDriverAlc
                let lookupKey = MakeScopedTypeNameKey(curScopeKey, curTarget)
                if !scopedKnown.TryGetValue(lookupKey, out var targetNames) {
                    let defined = List[string]()
                    let forwarded = List[KeyValuePair[string, string]]()
                    let publicNested = Dictionary[string, List[string]](StringComparer.Ordinal)
                    if curImageOf?.Invoke(curTarget) is {} image {
                        if !MetadataTypeNameReader.TryReadAllNames(image, defined, forwarded, publicNested) {
                            continue
                        }
                        targetNames = AssemblyTypeNames(defined, forwarded, List[Type](), publicNested, curImageOf)
                        scopedKnown[lookupKey] = targetNames
                    } else if curScopeKey.StartsWith("ext:", StringComparison.Ordinal) && scopedKnown.TryGetValue(
                        MakeScopedTypeNameKey("ext", curTarget),
                        out var extTargetNames
                    ) {
                        targetNames = extTargetNames
                        targetScopeKey = if extTargetNames.ImageOf != nil {
                            "ext:" + RuntimeHelpers.GetHashCode(extTargetNames.ImageOf).ToString()
                        } else {
                            "ext"
                        }
                        nextDriverAlc = nil
                    } else if curDriverAlc?.TryReadProbedTargetMetadata(
                        curTarget,
                        out var reusedFromHost
                    ) is {} probedMeta {
                        var readOk = false
                        try {
                            readOk = probedMeta.Read(
                                (reader MetadataReader) -> MetadataTypeNameReader.TryReadAllNames(
                                    reader,
                                    defined,
                                    forwarded,
                                    publicNested
                                )
                            )
                        } catch (ex Exception) when ex is BadImageFormatException ||
                            ex is InvalidDataException ||
                            ex is IOException ||
                            ex is InvalidOperationException {
                            continue
                        }
                        if !readOk {
                            continue
                        }
                        targetNames = AssemblyTypeNames(defined, forwarded, List[Type](), publicNested, nil)
                        if reusedFromHost {
                            targetScopeKey = defaultScopeKey
                            nextDriverAlc = nil
                        }
                        scopedKnown[MakeScopedTypeNameKey(targetScopeKey, curTarget)] = targetNames
                    } else if curImageOf == nil && curScopeKey.StartsWith("alc:", StringComparison.Ordinal) {
                        if curScopeKey != defaultScopeKey && scopedKnown.TryGetValue(
                            MakeScopedTypeNameKey(defaultScopeKey, curTarget),
                            out var defaultTargetNames
                        ) {
                            targetNames = defaultTargetNames
                            targetScopeKey = defaultScopeKey
                            nextDriverAlc = nil
                        } else if TryReadLiveDefaultAssemblyTypeNames(
                            curTarget,
                            defaultScopeKey,
                            scopedKnown
                        ) is {} liveDefaultNames {
                            targetNames = liveDefaultNames
                            targetScopeKey = defaultScopeKey
                            nextDriverAlc = nil
                        } else {
                            continue
                        }
                    } else {
                        continue
                    }
                }
                if targetNames.Declares(name) {
                    return targetNames
                }
                if !visiting.Add(MakeScopedTypeNameKey(targetScopeKey, curTarget)) {
                    continue
                }
                for var idx = targetNames.Forwarded.Count - 1; idx >= 0; idx-- {
                    let forward = targetNames.Forwarded[idx]
                    if string.Equals(forward.Key, name, StringComparison.Ordinal) {
                        work.Push((forward.Value, targetScopeKey, targetNames.ImageOf, nextDriverAlc))
                    }
                }
            }
            return nil
        }

        // Issue #854 / ADR-0107: enumerate one assembly's defined types (top-level +
        // nested) followed by its exported type forwarders through reflection,
        // tolerating the partial results that ReflectionTypeLoadException /
        // GetForwardedTypes surface for a closure with an unresolvable member. It
        // reads the assemblies that have no image (host runtime assemblies) and is
        // the reference the metadata reader is tested against.
        private func EnumerateDefinedAndForwardedTypes(asm Assembly) sequence[Type] {
            var definedTypes IEnumerable[Type?]
            try {
                definedTypes = asm.GetTypes()
            } catch (ex ReflectionTypeLoadException) {
                // ex.Types carries a null entry for every type that failed to
                // load, alongside the successfully loaded ones; the null filter
                // in the loop below is precisely what strips those entries.
                definedTypes = ex.Types
            } catch (FileNotFoundException) {
                definedTypes = Array.Empty[Type?]()
            } catch (BadImageFormatException) {
                definedTypes = Array.Empty[Type?]()
            }
            for t in definedTypes {
                if t != nil {
                    yield t
                }
            }
            var forwardedTypes IEnumerable[Type?]
            try {
                forwardedTypes = asm.GetForwardedTypes()
            } catch (ex ReflectionTypeLoadException) {
                // Same rationale as the definedTypes catch above.
                forwardedTypes = ex.Types
            } catch (Exception) {
                forwardedTypes = Array.Empty[Type?]()
            }
            for t in forwardedTypes {
                if t != nil {
                    yield t
                }
            }
        }

        internal func RegisterAssemblyOriginalPath(assembly Assembly?, path string) {
            if assembly == nil || string.IsNullOrEmpty(path) {
                return
            }
            AssemblyOriginalPaths.AddOrUpdate(assembly, path)
        }

        /// Issue #3818: finds an assembly the default load context already holds
        /// for [`fullPath`](paramref), so a runtime reference to it reuses the
        /// host's identity instead of minting a second copy.
        /// @param fullPath The absolute reference path.
        /// @returns The already-loaded assembly, or `null`.
        private func TryReuseHostLoadedAssembly(fullPath string) Assembly? {
            for loaded in AssemblyLoadContext.Default.Assemblies {
                var location string
                try {
                    location = loaded.Location
                } catch (NotSupportedException) {
                    // Dynamic / in-memory assemblies have no location to match.
                    continue
                }
                if !string.IsNullOrEmpty(location) && string.Equals(
                    location,
                    fullPath,
                    StringComparison.OrdinalIgnoreCase
                ) {
                    return loaded
                }
            }
            return nil
        }

        private func BuildHostAssemblies() ImmutableArray[Assembly] {
            // Load resolver dependencies before taking the snapshot so the first
            // and subsequent snapshots retain AppDomain's native assembly order.
            for name in WellKnownBclAssemblyNames.Append("System.Reflection.MetadataLoadContext") {
                try {
                    let _ = Assembly.Load(AssemblyName(name))
                } catch (FileNotFoundException) { } catch (FileLoadException) { } catch (BadImageFormatException) { }
            }
            let builder = ImmutableArray.CreateBuilder[Assembly]()
            let seen = HashSet[string](StringComparer.OrdinalIgnoreCase)
            for asm in AppDomain.CurrentDomain.GetAssemblies() {
                // Collectible load contexts hold execution artifacts — in-memory
                // emitted programs and submissions (EmittedProgramHost,
                // InteractiveSessionHost, the test oracle) awaiting unload — not
                // references. Including them let a finished run's emitted types
                // shadow same-named source packages in later compilations
                // (issue #3235); driver reference contexts stay excluded as
                // before.
                if asm.IsDynamic || AssemblyLoadContext.GetLoadContext(asm) is DriverReferenceLoadContext ||
                    (AssemblyLoadContext.GetLoadContext(asm)?.IsCollectible ?? false) {
                    continue
                }
                let name = asm.GetName().FullName
                if seen.Add(name) {
                    builder.Add(asm)
                }
            }
            return builder.ToImmutable()
        }

        private func ChooseCoreAssemblyName(
            paths IReadOnlyList[string],
            resolver FallbackMetadataAssemblyResolver
        ) string? {
            // MetadataLoadContext needs a "core assembly" — the one declaring the
            // primitive types (Object, String, etc.). Most modern reference packs
            // define them in System.Runtime.dll, but netstandard2.0 defines them in
            // netstandard.dll and makes System.Runtime/mscorlib facades that forward
            // back to it. Inspect the candidates rather than guessing by filename.
            var hasMscorlib = false
            for path in paths {
                let assemblyName = resolver.GetAssemblyNameFromPath(path)
                let image = resolver.GetImageFromPath(path)
                if (
                    string.Equals(assemblyName, "System.Runtime", StringComparison.OrdinalIgnoreCase) || string.Equals(
                        assemblyName,
                        "mscorlib",
                        StringComparison.OrdinalIgnoreCase
                    ) ||
                        string.Equals(assemblyName, "netstandard", StringComparison.OrdinalIgnoreCase)
                ) &&
                    image != nil &&
                    DeclaresSystemObject(image) {
                    return assemblyName
                }
                hasMscorlib |= string.Equals(assemblyName, "mscorlib", StringComparison.OrdinalIgnoreCase)
            }
            return if hasMscorlib {
                "mscorlib"
            } else {
                default(string?)
            }
        }

        /// Issue #4924: whether the supplied references declare `System.Object` in
        /// `netstandard.dll` (netstandard2.x) or `mscorlib.dll` (.NET Framework), the
        /// same classification as (cref:TargetsDownlevelFramework). Only the supplied
        /// paths count: the host's own `mscorlib.dll` and `netstandard.dll` are facades
        /// that declare nothing.
        /// @param paths The supplied reference paths.
        /// @param resolver The selected metadata names and images.
        /// @returns `true` when the target's core library is a downlevel one.
        private func SuppliesDownlevelCoreLibrary(
            paths IReadOnlyList[string],
            resolver FallbackMetadataAssemblyResolver
        ) bool {
            for path in paths {
                let assemblyName = resolver.GetAssemblyNameFromPath(path)
                let image = resolver.GetImageFromPath(path)
                if (
                    string.Equals(assemblyName, "netstandard", StringComparison.OrdinalIgnoreCase) || string.Equals(
                        assemblyName,
                        "mscorlib",
                        StringComparison.OrdinalIgnoreCase
                    )
                ) &&
                    image != nil &&
                    DeclaresSystemObject(image) {
                    return true
                }
            }
            return false
        }

        private func DeclaresSystemObject(image[]uint8) bool {
            try {
                using let peReader = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(image))
                if !peReader.HasMetadata {
                    return false
                }
                let metadata = peReader.GetMetadataReader()
                for handle in metadata.TypeDefinitions {
                    let definition = metadata.GetTypeDefinition(handle)
                    if metadata.StringComparer.Equals(definition.Namespace, "System") && metadata.StringComparer.Equals(
                        definition.Name,
                        "Object"
                    ) {
                        return true
                    }
                }
            } catch (BadImageFormatException) { }
            return false
        }

        /// Returns `true` when the assembly path looks like a
        /// .NET BCL / runtime assembly the user is likely to expect transitively
        /// when they pass a single user reference (e.g. `System.Runtime`,
        /// `System.Collections`, `Microsoft.CSharp`, `mscorlib`,
        /// `netstandard`). Non-runtime assemblies (test runners, user
        /// libraries, third-party NuGet packages already loaded into the host's
        /// AppDomain) are excluded so the user-visible reference set in
        /// (cref:WithReferences(IEnumerable{string})) stays scoped to the
        /// surface the user actually opted into.
        /// @remarks Issue #2345 follow-up: this was previously a pure filename-prefix
        /// check, and "Microsoft." is not a reserved runtime prefix — plenty of
        /// third-party NuGet packages ship under it (e.g.
        /// `Microsoft.EntityFrameworkCore.Relational`,
        /// `Microsoft.Extensions.*`, `Microsoft.Data.Sqlite`). When a
        /// caller's *only* references happened to be such packages, every one of
        /// them was misclassified as "already BCL", so
        /// (cref:WithReferences(IEnumerable{string})) skipped augmenting the
        /// user-visible reference set with the host's actual BCL assemblies. Core
        /// types like `System.Int32` were then unresolvable by name (only
        /// reachable through the (cref:MetadataLoadContext) resolver's
        /// closure, not the user-visible (cref:Assemblies) index), later
        /// surfacing as an opaque (cref:InvalidOperationException) from
        /// (cref:MapClrTypeToReferences(Type)) ("Unable to project CLR type
        /// 'System.Int32'").
        ///
        /// The unambiguous BCL/runtime prefixes (`System.*`, `mscorlib`,
        /// `netstandard`, `WindowsBase`) are reserved by the runtime and
        /// are still recognized by name alone — no third-party package may claim
        /// them. `Microsoft.*`, however, is only trusted as BCL/runtime when
        /// the assembly's on-disk path additionally confirms it comes from a
        /// shared framework or reference-pack directory (e.g.
        /// `.../shared/Microsoft.NETCore.App/<version>/Microsoft.CSharp.dll`
        /// or
        /// `.../packs/Microsoft.NETCore.App.Ref/<version>/ref/<tfm>/Microsoft.Win32.Primitives.dll`)
        /// — a layout convention of the dotnet host/SDK install contract that is
        /// stable across Windows/Linux/macOS and install locations, unlike a
        /// NuGet package's cache path (`.../packages/<id>/<version>/lib/<tfm>/...`).
        /// This preserves real framework assemblies (e.g. `Microsoft.CSharp`,
        /// `Microsoft.Win32.Primitives`, `Microsoft.VisualBasic.Core`) as
        /// BCL/runtime while excluding same-named-prefix third-party packages.
        /// @param assemblyPath Absolute path to a candidate assembly (a host TPA entry or a user-supplied
        /// reference).
        /// @returns `true` when the path's file-name simple name
        /// matches a known BCL / runtime prefix, and — for the ambiguous
        /// `Microsoft.*` prefix — the path also confirms a trusted shared
        /// framework or reference-pack location.
        private func IsBclOrRuntimeAssemblyPath(assemblyPath string) bool {
            if string.IsNullOrEmpty(assemblyPath) {
                return false
            }
            let simple = Path.GetFileNameWithoutExtension(assemblyPath)
            if string.IsNullOrEmpty(simple) {
                return false
            }
            if simple.StartsWith("System.", StringComparison.OrdinalIgnoreCase) || simple.Equals(
                "System",
                StringComparison.OrdinalIgnoreCase
            ) ||
                simple.Equals("mscorlib", StringComparison.OrdinalIgnoreCase) || simple.Equals(
                "netstandard",
                StringComparison.OrdinalIgnoreCase
            ) ||
                simple.Equals("WindowsBase", StringComparison.OrdinalIgnoreCase) {
                return true
            }
            return simple.StartsWith("Microsoft.", StringComparison.OrdinalIgnoreCase) &&
                IsUnderSharedFrameworkOrReferencePackDirectory(assemblyPath)
        }

        /// Issue #2345 / #6425: reports whether [`assemblyPath`](paramref)
        /// physically resides under a dotnet shared-framework directory (e.g.
        /// `dotnet/shared/Microsoft.NETCore.App/<version>/...`) or a
        /// reference-pack directory (e.g.
        /// `dotnet/packs/Microsoft.NETCore.App.Ref/<version>/ref/<tfm>/...`).
        /// Validates the standard `<shared|packs>/<FrameworkOrPack>/<Version>/...`
        /// directory layout so arbitrary application paths containing a segment
        /// named `shared` or `packs` (e.g. `/srv/shared/my-app/System.Reactive.dll`)
        /// are not misclassified as .NET framework assemblies.
        /// @param assemblyPath Absolute or relative path to the candidate assembly.
        /// @returns `true` when the path matches a dotnet shared-framework or reference-pack layout.
        private func IsUnderSharedFrameworkOrReferencePackDirectory(assemblyPath string) bool {
            var fullPath string
            try {
                fullPath = Path.GetFullPath(assemblyPath)
            } catch (ArgumentException) {
                return false
            } catch (NotSupportedException) {
                return false
            } catch (PathTooLongException) {
                return false
            }
            let segments = fullPath.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries)
            for var i = 0; i + 3 < segments.Length; i++ {
                let seg = segments[i]
                let pack = segments[i + 1]
                let version = segments[i + 2]
                if version.Length == 0 || !char.IsDigit(version[0]) {
                    continue
                }
                if seg.Equals("shared", StringComparison.OrdinalIgnoreCase) && IsSharedFrameworkDirectoryName(pack) {
                    return true
                }
                if seg.Equals("packs", StringComparison.OrdinalIgnoreCase) && IsReferencePackDirectoryName(pack) {
                    return true
                }
            }
            return false
        }

        private func IsSharedFrameworkDirectoryName(segment string) bool -> segment.StartsWith(
            "Microsoft.",
            StringComparison.OrdinalIgnoreCase
        ) &&
            segment.EndsWith(".App", StringComparison.OrdinalIgnoreCase)

        private func IsReferencePackDirectoryName(segment string) bool -> (
            segment.StartsWith("Microsoft.", StringComparison.OrdinalIgnoreCase) &&
                (
                segment.EndsWith(".Ref", StringComparison.OrdinalIgnoreCase) || segment.StartsWith(
                    "Microsoft.NETFramework.ReferenceAssemblies",
                    StringComparison.OrdinalIgnoreCase
                )
            )
        ) ||
            segment.StartsWith("NETStandard.Library.Ref", StringComparison.OrdinalIgnoreCase)

        private func IsCandidateFrameworkAssemblySimpleName(simple string) bool {
            if string.IsNullOrEmpty(simple) {
                return false
            }
            return simple.StartsWith("System.", StringComparison.OrdinalIgnoreCase) || simple.Equals(
                "System",
                StringComparison.OrdinalIgnoreCase
            ) ||
                simple.Equals("mscorlib", StringComparison.OrdinalIgnoreCase) || simple.Equals(
                "netstandard",
                StringComparison.OrdinalIgnoreCase
            ) ||
                simple.Equals("WindowsBase", StringComparison.OrdinalIgnoreCase) || simple.StartsWith(
                "Microsoft.",
                StringComparison.OrdinalIgnoreCase
            )
        }

        private func GetHostTrustedPlatformAssemblies() IReadOnlyList[string] {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Array.Empty[string]()
            }
            let paths = List[string]()
            for path in tpa.Split(Path.PathSeparator) {
                if !string.IsNullOrWhiteSpace(path) && File.Exists(path) {
                    paths.Add(path)
                }
            }
            return paths
        }

        // Core .NET runtime/BCL public key tokens for self-contained host fallback provenance (#6425).
        // Intentionally excludes 31bf3856ad364e35 (used by Microsoft NuGet packages such as
        // Microsoft.CodeAnalysis and Microsoft.Extensions.*) so third-party/SDK packages bundled
        // next to a self-contained app are not admitted as implicit runtime assemblies.
        private let FrameworkPublicKeyTokens ImmutableHashSet[string] = ImmutableHashSet.Create[string](
            StringComparer.OrdinalIgnoreCase,
            "7cec85d7bea7798e",
            "b03f5f7f11d50a3a",
            "cc7b13ffcd2ddd51",
            "b77a5c561934e089"
        )

        // Restrict the implicit host fallback to runtime/framework assemblies so third-party
        // host assemblies — including packages named `System.*` (e.g. System.Reactive) or
        // `Microsoft.*` (e.g. Roslyn in cs2gs or test runners) — do not leak into a
        // compilation that omitted them, while keeping bundled runtime/BCL assemblies
        // (including Microsoft.CSharp / Microsoft.VisualBasic.Core) available on self-contained
        // hosts where runtimeDir == AppContext.BaseDirectory (#6425).
        private func GetHostBclTrustedPlatformAssemblies() IReadOnlyList[string] {
            let runtimeDir = NormalizeDirectoryPrefix(Path.GetDirectoryName(typeof(object).Assembly.Location))
            let appBaseDir = NormalizeDirectoryPrefix(AppContext.BaseDirectory)
            let comparison = if OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() {
                StringComparison.OrdinalIgnoreCase
            } else {
                StringComparison.Ordinal
            }
            let runtimeIsSeparateFromApp = !string.IsNullOrEmpty(runtimeDir) && !string.Equals(
                runtimeDir,
                appBaseDir,
                comparison
            )
            let selfContainedRuntimeNames HashSet[string]? = if !runtimeIsSeparateFromApp && !string.IsNullOrEmpty(
                runtimeDir
            ) {
                TryReadSelfContainedRuntimeAssemblyNames(runtimeDir)
            } else {
                default(HashSet[string]?)
            }
            let paths = List[string]()
            for path in GetHostTrustedPlatformAssemblies() {
                if IsHostRuntimeFrameworkAssemblyPath(
                    path,
                    runtimeDir,
                    runtimeIsSeparateFromApp,
                    selfContainedRuntimeNames
                ) ||
                    IsBundledGsharpRuntimeAssemblyPath(path) {
                    paths.Add(path)
                }
            }
            return paths
        }

        private func IsBundledGsharpRuntimeAssemblyPath(assemblyPath string) bool {
            if string.IsNullOrEmpty(assemblyPath) {
                return false
            }
            let simpleName = Path.GetFileNameWithoutExtension(assemblyPath)
            return string.Equals(simpleName, "Gsharp.Runtime.Values", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(simpleName, "Gsharp.Runtime.Channels", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(simpleName, "Gsharp.Extensions", StringComparison.OrdinalIgnoreCase)
        }

        internal func IsHostRuntimeFrameworkAssemblyPath(
            assemblyPath string,
            runtimeDirectoryPrefix string?,
            runtimeIsSeparateFromApp bool = true,
            selfContainedRuntimeNames IReadOnlySet[string]? = nil
        ) bool {
            if string.IsNullOrEmpty(assemblyPath) {
                return false
            }
            var fullPath string
            try {
                fullPath = Path.GetFullPath(assemblyPath)
            } catch (ex Exception) when ex is ArgumentException ||
                ex is NotSupportedException ||
                ex is PathTooLongException {
                return false
            }
            if IsUnderSharedFrameworkOrReferencePackDirectory(fullPath) {
                return true
            }
            let comparison = if OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() {
                StringComparison.OrdinalIgnoreCase
            } else {
                StringComparison.Ordinal
            }
            if string.IsNullOrEmpty(runtimeDirectoryPrefix) || !fullPath.StartsWith(
                runtimeDirectoryPrefix,
                comparison
            ) {
                return false
            }
            if runtimeIsSeparateFromApp {
                return true
            }
            let simpleName = Path.GetFileNameWithoutExtension(fullPath)
            // Self-contained host: runtime and app assemblies share one folder.
            // Prefer the runtime-pack manifest from deps.json when present (covering
            // non-System.*/Microsoft.* desktop assemblies such as PresentationFramework.dll);
            // otherwise fall back to framework simple-name prefix + strong-name token.
            if selfContainedRuntimeNames != nil {
                return selfContainedRuntimeNames.Contains(simpleName)
            }
            if !IsCandidateFrameworkAssemblySimpleName(simpleName) {
                return false
            }
            try {
                let token = AssemblyName.GetAssemblyName(fullPath).GetPublicKeyToken()
                if token != nil && token.Length > 0 {
                    return FrameworkPublicKeyTokens.Contains(Convert.ToHexString(token))
                }
            } catch (ex Exception) when ex is IOException ||
                ex is BadImageFormatException ||
                ex is UnauthorizedAccessException { }
            return false
        }

        private let AssemblyResolvers ConditionalWeakTable[
            Assembly,
            WeakReference[ReferenceResolver]
        ] = ConditionalWeakTable[Assembly, WeakReference[ReferenceResolver]]()

        internal func TryGetResolverForAssembly(
            assembly Assembly?,
            @NotNullWhen(true) out resolver ReferenceResolver?
        ) bool {
            resolver = nil
            if assembly != nil && AssemblyResolvers.TryGetValue(assembly, out var weak) {
                return weak.TryGetTarget(out resolver)
            }
            return false
        }

        private func TryReadSelfContainedRuntimeAssemblyNames(runtimeDir string) HashSet[string]? {
            let names = HashSet[string](StringComparer.OrdinalIgnoreCase)
            for frameworkManifest in[]string{
                "Microsoft.NETCore.App.deps.json",
                "Microsoft.WindowsDesktop.App.deps.json",
                "Microsoft.AspNetCore.App.deps.json"
            } {
                let manifestPath = Path.Combine(runtimeDir, frameworkManifest)
                if File.Exists(manifestPath) {
                    let _ = TryAddRuntimeEffectManifest(manifestPath, names)
                }
            }
            try {
                for depsFile in Directory.EnumerateFiles(runtimeDir, "*.deps.json") {
                    let _ = TryAddSelfContainedRuntimePackAssemblies(depsFile, names)
                }
            } catch (ex Exception) when ex is IOException || ex is UnauthorizedAccessException { }
            return if names.Count > 0 {
                names
            } else {
                default(HashSet[string]?)
            }
        }

        internal func TryReadSelfContainedRuntimeAssemblyNamesForTesting(runtimeDir string) IReadOnlySet[string]? ->
        TryReadSelfContainedRuntimeAssemblyNames(runtimeDir)

        private func IsSharedFrameworkRuntimePackLibraryName(libraryName string) bool {
            if string.IsNullOrEmpty(libraryName) {
                return false
            }
            for prefix in[]string{
                "runtimepack.Microsoft.NETCore.App",
                "Microsoft.NETCore.App/",
                "runtimepack.Microsoft.WindowsDesktop.App",
                "Microsoft.WindowsDesktop.App/",
                "runtimepack.Microsoft.AspNetCore.App",
                "Microsoft.AspNetCore.App/"
            } {
                if libraryName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) {
                    return true
                }
            }
            return false
        }

        private func TryAddSelfContainedRuntimePackAssemblies(depsPath string, supported HashSet[string]) bool {
            try {
                using let document = JsonDocument.Parse(File.ReadAllText(depsPath))
                let root = document.RootElement
                if root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("targets", out var targets) ||
                    targets.ValueKind != JsonValueKind.Object {
                    return false
                }
                var added = false
                for target in targets.EnumerateObject() {
                    if target.Value.ValueKind != JsonValueKind.Object {
                        continue
                    }
                    for library in target.Value.EnumerateObject() {
                        if !IsSharedFrameworkRuntimePackLibraryName(library.Name) {
                            continue
                        }
                        if library.Value.ValueKind != JsonValueKind.Object || !library.Value.TryGetProperty(
                            "runtime",
                            out var assets
                        ) ||
                            assets.ValueKind != JsonValueKind.Object {
                            continue
                        }
                        for asset in assets.EnumerateObject() {
                            if supported.Add(Path.GetFileNameWithoutExtension(asset.Name)) {
                                added = true
                            }
                        }
                    }
                }
                return added
            } catch (ex Exception) when ex is JsonException || ex is IOException || ex is UnauthorizedAccessException {
                return false
            }
        }

        private func NormalizeDirectoryPrefix(directory string?) string? {
            if string.IsNullOrEmpty(directory) {
                return nil
            }
            try {
                let full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory))
                return full + Path.DirectorySeparatorChar
            } catch (ex Exception) when ex is ArgumentException ||
                ex is NotSupportedException ||
                ex is PathTooLongException {
                return nil
            }
        }

        /// Whether [`mlc`](paramref) has already loaded an assembly with the simple name
        /// [`simpleName`](paramref).
        private func IsLoadedBySimpleName(mlc MetadataLoadContext, simpleName string) bool {
            for loaded in mlc.GetAssemblies() {
                if string.Equals(loaded.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase) {
                    return true
                }
            }
            return false
        }

        /// Eagerly verifies that the supplied reference set forms a complete
        /// transitive closure. For every primary reference, each required assembly it names
        /// (one hop) is probed against the load context's resolver; any name that
        /// neither the supplied set nor the gsc host runtime can satisfy is
        /// reported as missing. This converts a latent
        /// (cref:FileNotFoundException)/(cref:TypeLoadException) that
        /// would otherwise surface deep in member enumeration into an actionable,
        /// up-front signal (issue #340).
        private func ComputeMissingTransitiveReferences(
            loaded ImmutableArray[Assembly],
            mlc MetadataLoadContext,
            resolver FallbackMetadataAssemblyResolver
        ) ImmutableArray[string] {
            let missing = SortedSet[string](StringComparer.OrdinalIgnoreCase)
            for asm in loaded {
                var referenced[]AssemblyName
                try {
                    referenced = asm.GetReferencedAssemblies()
                } catch (Exception) {
                    // A malformed reference table must not abort closure analysis.
                    continue
                }
                let forwarderOnly = ForwarderOnlyAssemblyReferences(asm)
                for refName in referenced {
                    if string.IsNullOrEmpty(refName?.Name) || forwarderOnly.Contains(refName.Name!!) {
                        continue
                    }
                    // The context raises (cref:FileNotFoundException) for a name that neither
                    // the resolver nor an already loaded assembly can supply. Answer that
                    // case from the resolver without paying for the throw: the resolver
                    // would record the name and return null, and the catch below would add
                    // it to the missing set.
                    if !resolver.HasImage(refName.Name!!) && !IsLoadedBySimpleName(mlc, refName.Name!!) {
                        resolver.RecordUnresolved(refName.Name!!)
                        missing.Add(refName.Name!!)
                        continue
                    }
                    try {
                        // LoadFromAssemblyName forces the resolver to locate the
                        // dependency. Success means it is in the closure; a load
                        // failure means it is genuinely missing.
                        let dependency Assembly? = mlc.LoadFromAssemblyName(refName)
                        if dependency == nil {
                            missing.Add(refName.Name!!)
                        }
                    } catch (ex Exception) when ex is FileNotFoundException ||
                        ex is FileLoadException ||
                        ex is BadImageFormatException ||
                        ex is TypeLoadException {
                        missing.Add(refName.Name!!)
                    }
                }
            }
            // Fold in any names the resolver itself failed to satisfy while loading
            // the primaries (e.g. a primary's core-assembly dependency).
            for name in resolver.UnresolvedSimpleNames {
                missing.Add(name)
            }
            return if missing.Count == 0 {
                ImmutableArray[string].Empty
            } else {
                missing.ToImmutableArray()
            }
        }

        private func ForwarderOnlyAssemblyReferences(assembly Assembly) HashSet[string] {
            let names = HashSet[string](StringComparer.OrdinalIgnoreCase)
            using let image = OpenAssemblyImage(assembly)
            if image == nil {
                return names
            }
            using let pe = PEReader(image)
            let reader = pe.GetMetadataReader()
            for handle in reader.ExportedTypes {
                let exported = reader.GetExportedType(handle)
                if exported.IsForwarder && exported.Implementation.Kind == HandleKind.AssemblyReference {
                    let reference = reader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation))
                    names.Add(reader.GetString(reference.Name))
                }
            }
            // A facade can advertise optional packages without depending on their types.
            // A TypeRef to the same assembly makes it a real metadata dependency.
            for handle in reader.TypeReferences {
                let reference = reader.GetTypeReference(handle)
                if reference.ResolutionScope.Kind == HandleKind.AssemblyReference {
                    let assemblyReference = reader.GetAssemblyReference(
                        cast[AssemblyReferenceHandle](reference.ResolutionScope)
                    )
                    names.Remove(reader.GetString(assemblyReference.Name))
                }
            }
            return names
        }
    }
}

/// Per-reference metadata record used to emit a
/// `CompilationMetadataReferences` `CustomDebugInformation` blob
/// per the Portable PDB spec § "CompilationMetadataReferences".
struct ReferenceInfo {
    /// Initializes a new instance of the (cref:ReferenceInfo) struct.
    /// @param fileName File name (no directory) of the reference PE, e.g. `System.Console.dll`.
    /// @param aliases Comma-separated extern alias list; empty string when there are no aliases.
    /// @param flags Flags byte: bit 0 = EmbedInteropTypes; bit 1 = MetadataImageKind.Assembly.
    /// @param timeStamp PE COFF header `TimeDateStamp` of the reference file.
    /// @param fileSize Length of the reference file in bytes.
    /// @param mvid Module version id read from the reference's PE metadata.
    init(fileName string, aliases string, flags uint8, timeStamp uint32, fileSize uint32, mvid Guid) {
        FileName = fileName
        Aliases = aliases
        Flags = flags
        TimeStamp = timeStamp
        FileSize = fileSize
        Mvid = mvid
    }

    /// Gets the file name (no directory) of the reference PE, e.g.
    /// `System.Console.dll`.
    prop FileName string {
        get;
    }

    /// Gets the comma-separated extern alias list. Empty string for the
    /// common case of no aliases.
    prop Aliases string {
        get;
    }

    /// Gets the flags byte.
    /// Bit 0 = EmbedInteropTypes; bit 1 = MetadataImageKind.Assembly.
    prop Flags uint8 {
        get;
    }

    /// Gets the PE COFF header `TimeDateStamp` of the reference file.
    prop TimeStamp uint32 {
        get;
    }

    /// Gets the length of the reference file in bytes.
    prop FileSize uint32 {
        get;
    }

    /// Gets the module version id (MVID) read from the reference's PE metadata.
    prop Mvid Guid {
        get;
    }
}

internal sealed class MetadataContextClosure {
    internal let Loaded ImmutableArray[Assembly]
    internal let MetadataContext MetadataLoadContext
    internal let Missing ImmutableArray[string]
    internal let ExplicitAssemblies ImmutableHashSet[Assembly]
    internal let HostFallbackAssemblyNames ImmutableHashSet[string]
    internal let ConflictingExplicitNames ImmutableHashSet[string]
    internal let Resolver ReferenceResolver.FallbackMetadataAssemblyResolver
    internal let ResolverPaths List[string]

    internal init(
        loaded ImmutableArray[Assembly],
        metadataContext MetadataLoadContext,
        missing ImmutableArray[string],
        explicitAssemblies ImmutableHashSet[Assembly],
        hostFallbackAssemblyNames ImmutableHashSet[string],
        conflictingExplicitNames ImmutableHashSet[string],
        resolver ReferenceResolver.FallbackMetadataAssemblyResolver,
        resolverPaths List[string]
    ) {
        Loaded = loaded
        MetadataContext = metadataContext
        Missing = missing
        ExplicitAssemblies = explicitAssemblies
        HostFallbackAssemblyNames = hostFallbackAssemblyNames
        ConflictingExplicitNames = conflictingExplicitNames
        Resolver = resolver
        ResolverPaths = resolverPaths
    }
}

/// Consumer-independent partition of a (cref:ReferenceResolver) that can safely survive
/// across compiler-worker requests for the exact same ordered reference closure (#5145).
/// Never stores consumer assembly name, `InternalsVisibleTo` visibility caches,
/// `semanticAggregateCache`, or negative user-identifier lookup misses.
internal sealed class ConsumerIndependentReferenceState {
    private let lifetimeGate object = SystemObject()
    private var activeBorrowers int32 = 0
    private var evicted bool = false
    private var disposed bool = false
    private var imageSet ReferenceImageSet?
    private var downlevelTarget int32 = 0

    internal let Assemblies ImmutableArray[Assembly]
    internal let OwnAssemblies ImmutableHashSet[Assembly]
    internal let OwnAssemblySimpleNames ImmutableHashSet[string]
    internal let MetadataContext MetadataLoadContext
    internal let MissingTransitiveReferences ImmutableArray[string]
    internal let HostFallbackAssemblyNames ImmutableHashSet[string]
    internal let ExplicitReferenceAssemblies ImmutableHashSet[Assembly]
    internal let ConflictingExplicitReferenceNames ImmutableHashSet[string]
    internal let TargetingPackPolicy ReferenceResolver.TargetingPackEffectImages?
    internal let TypeNameIndex Lazy[ReferenceTypeNameIndex]
    internal let PositiveResolveCache ConcurrentDictionary[string, ReferenceResolver.ResolvedTypeEntry] =
    ConcurrentDictionary[string, ReferenceResolver.ResolvedTypeEntry](Environment.ProcessorCount, 1024)
    internal let MissingHierarchyCache ConcurrentDictionary[Type, MissingAssemblyReferenceInfo?] =
    ConcurrentDictionary[Type, MissingAssemblyReferenceInfo?](ReferenceEqualityComparer.Instance)
    internal let ExtensionBlockMembersCache ConcurrentDictionary[Type, ImportedExtensionBlockMembers] =
    ConcurrentDictionary[Type, ImportedExtensionBlockMembers](ReferenceEqualityComparer.Instance)

    internal init(
        assemblies ImmutableArray[Assembly],
        metadataContext MetadataLoadContext,
        imageSet ReferenceImageSet?,
        missingTransitiveReferences ImmutableArray[string],
        hostFallbackAssemblyNames ImmutableHashSet[string],
        explicitReferenceAssemblies ImmutableHashSet[Assembly],
        conflictingExplicitReferenceNames ImmutableHashSet[string],
        targetingPackPolicy ReferenceResolver.TargetingPackEffectImages?,
        typeNameIndex Lazy[ReferenceTypeNameIndex]
    ) {
        Assemblies = assemblies
        OwnAssemblies = ImmutableHashSet.CreateRange[Assembly](ReferenceEqualityComparer.Instance, assemblies)
        let simpleNames = ImmutableHashSet.CreateBuilder[string](StringComparer.OrdinalIgnoreCase)
        for asm in assemblies {
            if asm.GetName().Name is {} simpleName && !string.IsNullOrEmpty(simpleName) {
                simpleNames.Add(simpleName)
            }
        }
        OwnAssemblySimpleNames = simpleNames.ToImmutable()
        MetadataContext = metadataContext
        this.imageSet = imageSet
        MissingTransitiveReferences = missingTransitiveReferences
        HostFallbackAssemblyNames = hostFallbackAssemblyNames
        ExplicitReferenceAssemblies = explicitReferenceAssemblies
        ConflictingExplicitReferenceNames = conflictingExplicitReferenceNames
        TargetingPackPolicy = targetingPackPolicy
        TypeNameIndex = typeNameIndex
        for assembly in assemblies {
            MapTypeSymbol.RegisterReferenceProjector(assembly, this.ProjectHostType)
        }
    }

    internal prop ImageSet ReferenceImageSet? -> Volatile.Read(&imageSet)

    internal prop IsDisposed bool {
        get {
            lock lifetimeGate {
                return disposed
            }
        }
    }

    internal func AddBorrower() {
        lock lifetimeGate {
            if disposed {
                throw ObjectDisposedException("ConsumerIndependentReferenceState")
            }
            activeBorrowers++
        }
    }

    internal func ReleaseBorrower() {
        var shouldDispose = false
        lock lifetimeGate {
            if activeBorrowers > 0 {
                activeBorrowers--
            }
            if evicted && activeBorrowers == 0 && !disposed {
                disposed = true
                shouldDispose = true
            }
        }
        if shouldDispose {
            DisposeOwnedResources()
        }
    }

    internal func MarkEvictedAndDisposeIfUnused() {
        var shouldDispose = false
        lock lifetimeGate {
            evicted = true
            if activeBorrowers == 0 && !disposed {
                disposed = true
                shouldDispose = true
            }
        }
        if shouldDispose {
            DisposeOwnedResources()
        }
    }

    internal func IsDownlevelTarget(resolver ReferenceResolver) bool {
        var state = Volatile.Read(&downlevelTarget)
        if state == 0 {
            state = if resolver.TargetsDownlevelFramework() {
                1
            } else {
                2
            }
            Volatile.Write(&downlevelTarget, state)
        }
        return state == 1
    }

    private func ProjectHostType(hostType Type?) Type? -> ReferenceResolver.ProjectClrTypeCore(
        hostType,
        MetadataContext,
        OwnAssemblies,
        TryResolveForProjection
    )

    private func TryResolveForProjection(fullName string) Type? {
        if string.IsNullOrEmpty(fullName) {
            return nil
        }
        var entry ReferenceResolver.ResolvedTypeEntry? = nil
        if PositiveResolveCache.TryGetValue(fullName, out var cached) && cached.Type != nil {
            entry = cached
        } else {
            let index = TypeNameIndex.Value
            if index.Names.TryGetValue(fullName, out var assemblyIndex) &&
                TryMaterializeType(fullName, assemblyIndex, index, out var resolved) {
                let created = ReferenceResolver.ResolvedTypeEntry(
                    resolved,
                    ReferenceResolver.ComputeIsPubliclyVisibleType(resolved)
                )
                PositiveResolveCache.TryAdd(fullName, created)
                entry = created
            } else if (fullName.IndexOf('.') >= 0 || fullName.IndexOf('_') >= 0) &&
                index.EmittedNames.Value.TryGetValue(fullName, out var rawName) &&
                index.Names.TryGetValue(rawName, out assemblyIndex) &&
                TryMaterializeType(rawName, assemblyIndex, index, out resolved) {
                let created = ReferenceResolver.ResolvedTypeEntry(
                    resolved,
                    ReferenceResolver.ComputeIsPubliclyVisibleType(resolved)
                )
                PositiveResolveCache.TryAdd(fullName, created)
                entry = created
            }
        }
        if entry == nil || entry.Type == nil {
            return nil
        }
        let resolvedType = entry.Type
        if entry.IsPubliclyVisible {
            return resolvedType
        }
        let scanName = resolvedType.FullName ?? fullName
        for asm in Assemblies {
            let candidate = ReferenceResolver.SafeGetTypeFromAssembly(asm, scanName)
            if candidate != nil && ReferenceResolver.ComputeIsPubliclyVisibleType(candidate) {
                return candidate
            }
        }
        return resolvedType
    }

    private func TryMaterializeType(
        fullName string,
        assemblyIndex int32,
        index ReferenceTypeNameIndex,
        @NotNullWhen(true) out type Type?
    ) bool {
        if index.LoadedTypes.TryGetValue(fullName, out type) {
            return true
        }
        if assemblyIndex >= 0 && assemblyIndex < Assemblies.Length {
            type = ReferenceResolver.SafeGetTypeFromAssembly(Assemblies[assemblyIndex], fullName)
            if type != nil {
                return true
            }
        }
        for asm in Assemblies {
            type = ReferenceResolver.SafeGetTypeFromAssembly(asm, fullName)
            if type != nil {
                return true
            }
        }
        type = nil
        return false
    }

    private func DisposeOwnedResources() {
        PositiveResolveCache.Clear()
        MissingHierarchyCache.Clear()
        ExtensionBlockMembersCache.Clear()
        Volatile.Write(&imageSet, default(ReferenceImageSet?))
        MetadataContext.Dispose()
    }
}

/// Bounded LRU cache of consumer-independent reference state for compiler workers (#5145).
/// Keyed by metadata model, ordered reference paths with size, last-write timestamp, and
/// SHA-256 content fingerprint, normalized targeting-pack manifests, and host fallback paths.
/// Builds cache misses from the exact pre-hashed byte snapshots so key and loaded image cannot drift.
internal sealed class WorkerReferenceResolverCache : IDisposable {
    internal const DefaultMaxEntries int32 = 4

    private sealed class CacheEntry {
        internal let Key string
        internal let State ConsumerIndependentReferenceState

        internal init(key string, state ConsumerIndependentReferenceState) {
            Key = key
            State = state
        }
    }

    private let gate object = SystemObject()
    private let maxEntries int32
    private let entriesByKey Dictionary[string, CacheEntry] = Dictionary[string, CacheEntry](StringComparer.Ordinal)
    private let lruOrder List[CacheEntry] = List[CacheEntry]()
    private var hitCount int64 = 0
    private var missCount int64 = 0
    private var evictionCount int64 = 0
    private var disposed bool = false

    internal init(maxEntries int32 = DefaultMaxEntries) {
        if maxEntries < 1 {
            throw ArgumentOutOfRangeException(nameof(maxEntries), "Cache capacity must be at least 1.")
        }
        this.maxEntries = maxEntries
    }

    internal prop EntryCount int32 {
        get {
            lock gate {
                return entriesByKey.Count
            }
        }
    }

    internal prop HitCount int64 {
        get {
            lock gate {
                return hitCount
            }
        }
    }

    internal prop MissCount int64 {
        get {
            lock gate {
                return missCount
            }
        }
    }

    internal prop EvictionCount int64 {
        get {
            lock gate {
                return evictionCount
            }
        }
    }

    internal func Acquire(
        referencePaths IEnumerable[string]?,
        targetingPacks IEnumerable[string]? = nil
    ) ReferenceResolver -> AcquireWithHostPaths(
        referencePaths,
        ReferenceResolver.GetDefaultHostFallbackPaths(),
        targetingPacks
    )

    internal func AcquireWithHostPaths(
        referencePaths IEnumerable[string]?,
        hostPaths IReadOnlyList[string],
        targetingPacks IEnumerable[string]? = nil
    ) ReferenceResolver {
        let mode = MetadataModel.Current
        if mode == MetadataModelMode.Compare || referencePaths == nil {
            return ReferenceResolver.WithReferences(referencePaths, hostPaths, targetingPacks)
        }
        let orderedPaths = List[string]()
        let capturedFiles = List[ReferenceResolver.FallbackMetadataAssemblyResolver.CapturedReferenceFile]()
        let preCapturedByPath = Dictionary[string, []uint8](StringComparer.Ordinal)
        let capturedMetaByPath = Dictionary[
            string,
            ReferenceResolver.FallbackMetadataAssemblyResolver.CapturedReferenceFile
        ](StringComparer.Ordinal)
        for path in referencePaths {
            if string.IsNullOrWhiteSpace(path) {
                continue
            }
            let fullPath = ReferenceResolver.TryGetSafeFullPath(path)
            if fullPath == nil || !File.Exists(fullPath) {
                continue
            }
            if capturedMetaByPath.TryGetValue(fullPath, out var existingCaptured) {
                orderedPaths.Add(fullPath)
                capturedFiles.Add(existingCaptured)
                continue
            }
            try {
                let captured = ReferenceResolver.FallbackMetadataAssemblyResolver.CaptureReferenceFile(fullPath)
                orderedPaths.Add(fullPath)
                capturedFiles.Add(captured)
                capturedMetaByPath[fullPath] = captured
                preCapturedByPath[fullPath] = captured.Bytes
            } catch (ex Exception) when ex is IOException || ex is UnauthorizedAccessException {
                return ReferenceResolver.WithReferences(referencePaths, hostPaths, targetingPacks)
            }
        }
        if orderedPaths.Count == 0 {
            return ReferenceResolver.WithReferences(referencePaths, hostPaths, targetingPacks)
        }
        let packs = targetingPacks?.Where((root string) -> !string.IsNullOrWhiteSpace(root)).ToArray() ??
            Array.Empty[string]()
        let targetingPackSnapshot = ReferenceResolver.TargetingPackEffectImages.CaptureSnapshot(
            packs,
            capturedMetaByPath
        )
        let cacheKey = BuildCacheKey(mode, capturedFiles, targetingPackSnapshot, hostPaths)
        lock gate {
            if disposed {
                return ReferenceResolver.WithReferences(referencePaths, hostPaths, targetingPacks)
            }
            if entriesByKey.TryGetValue(cacheKey, out var cached) {
                MoveToMostRecent_Locked(cached)
                cached.State.AddBorrower()
                hitCount++
                CompilationMeasurements.Count("references.worker-cache-hits")
                return ReferenceResolver(cached.State)
            }
            missCount++
        }
        CompilationMeasurements.Count("references.worker-cache-misses")
        let built = ReferenceResolver.BuildConsumerIndependentState(
            orderedPaths,
            hostPaths,
            targetingPackSnapshot,
            preCapturedByPath
        )
        var evictedStates List[ConsumerIndependentReferenceState]? = nil
        var activeState = built
        var disposeBuilt = false
        lock gate {
            if disposed {
                disposeBuilt = true
            } else if entriesByKey.TryGetValue(cacheKey, out var raced) {
                MoveToMostRecent_Locked(raced)
                raced.State.AddBorrower()
                activeState = raced.State
                disposeBuilt = true
            } else {
                let entry = CacheEntry(cacheKey, built)
                entriesByKey[cacheKey] = entry
                lruOrder.Add(entry)
                built.AddBorrower()
                while lruOrder.Count > maxEntries {
                    let oldest = lruOrder[0]
                    lruOrder.RemoveAt(0)
                    entriesByKey.Remove(oldest.Key)
                    evictionCount++
                    evictedStates ??= List[ConsumerIndependentReferenceState]()
                    evictedStates.Add(oldest.State)
                }
            }
        }
        if disposeBuilt {
            built.MarkEvictedAndDisposeIfUnused()
        }
        if evictedStates != nil {
            for state in evictedStates {
                state.MarkEvictedAndDisposeIfUnused()
            }
        }
        if disposed {
            return ReferenceResolver.WithReferences(referencePaths, hostPaths, targetingPacks)
        }
        return ReferenceResolver(activeState)
    }

    internal func TryTrimOldestEntry() bool {
        var oldestState ConsumerIndependentReferenceState? = nil
        lock gate {
            if lruOrder.Count == 0 {
                return false
            }
            let oldest = lruOrder[0]
            lruOrder.RemoveAt(0)
            entriesByKey.Remove(oldest.Key)
            evictionCount++
            oldestState = oldest.State
        }
        oldestState?.MarkEvictedAndDisposeIfUnused()
        return true
    }

    internal func Clear() {
        var toDispose List[ConsumerIndependentReferenceState]? = nil
        lock gate {
            if lruOrder.Count > 0 {
                toDispose = List[ConsumerIndependentReferenceState](lruOrder.Count)
                for entry in lruOrder {
                    toDispose.Add(entry.State)
                }
                evictionCount += int64(lruOrder.Count)
                lruOrder.Clear()
                entriesByKey.Clear()
            }
        }
        if toDispose != nil {
            for state in toDispose {
                state.MarkEvictedAndDisposeIfUnused()
            }
        }
    }

    func Dispose() {
        var toDispose List[ConsumerIndependentReferenceState]? = nil
        lock gate {
            if disposed {
                return
            }
            disposed = true
            if lruOrder.Count > 0 {
                toDispose = List[ConsumerIndependentReferenceState](lruOrder.Count)
                for entry in lruOrder {
                    toDispose.Add(entry.State)
                }
                lruOrder.Clear()
                entriesByKey.Clear()
            }
        }
        if toDispose != nil {
            for state in toDispose {
                state.MarkEvictedAndDisposeIfUnused()
            }
        }
    }

    private func MoveToMostRecent_Locked(entry CacheEntry) {
        let index = lruOrder.IndexOf(entry)
        if index >= 0 && index < lruOrder.Count - 1 {
            lruOrder.RemoveAt(index)
            lruOrder.Add(entry)
        }
    }

    private func BuildCacheKey(
        mode MetadataModelMode,
        capturedFiles List[ReferenceResolver.FallbackMetadataAssemblyResolver.CapturedReferenceFile],
        targetingPackSnapshot ReferenceResolver.TargetingPackEffectImages.CapturedSnapshot?,
        hostPaths IReadOnlyList[string]
    ) string {
        let sb = StringBuilder(capturedFiles.Count * 160 + 256)
        sb.Append("M:")
        sb.Append(int32(mode))
        sb.Append("\0R:")
        sb.Append(capturedFiles.Count)
        for file in capturedFiles {
            sb.Append('\0')
            sb.Append(file.FullPath)
            sb.Append('\0')
            sb.Append(file.Bytes.Length)
            sb.Append('\0')
            sb.Append(file.LastWriteTimeUtcTicks)
            sb.Append('\0')
            sb.Append(file.Sha256)
        }
        if targetingPackSnapshot != nil {
            sb.Append(targetingPackSnapshot.CacheKey)
        } else {
            sb.Append("\0T:0")
        }
        sb.Append("\0H:")
        sb.Append(hostPaths.Count)
        for hostPath in hostPaths {
            sb.Append('\0')
            sb.Append(ReferenceResolver.TryGetSafeFullPath(hostPath) ?? hostPath)
        }
        return sb.ToString()
    }
}
