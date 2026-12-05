// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable

partial class Binder {
    private func ValidateFixedArrayImports(location TextLocation) {
        if $scope.References is not{} references {
            return
        }
        let parsedTargets = Dictionary[string, ParsedForwarderTargetMetadata](StringComparer.OrdinalIgnoreCase)
        let validatedClosureKeys = HashSet[string](StringComparer.OrdinalIgnoreCase)
        let resolvedClosureTargets = Dictionary[
            (OriginKey string, Target AssemblyIdentity),
            ReferenceResolver.ResolvedForwarderTarget?
        ]()
        for assembly in references.Assemblies.OrderBy((item Assembly) -> item.FullName, StringComparer.Ordinal) {
            try {
                let capability = FixedArrayAbi.ReadMarker(assembly, FixedArrayAbi.CapabilityKey)
                if capability == nil {
                    continue
                }
                if capability != FixedArrayAbi.Revision {
                    throw InvalidDataException("unsupported fixed-array capability revision")
                }
                if references.HasConflictingExplicitReference(NativeSliceTypes.AssemblyName) {
                    throw InvalidDataException("conflicting canonical fixed-array ABI owners")
                }
                let owners = references
                    .Assemblies
                    .Where((item Assembly) -> item.GetName().Name == NativeSliceTypes.AssemblyName)
                    .ToArray()
                if owners.Length != 1 {
                    throw InvalidDataException("one canonical fixed-array ABI owner is required")
                }
                ValidateReachableMetadataClosure(
                    owners[0],
                    references,
                    parsedTargets,
                    validatedClosureKeys,
                    resolvedClosureTargets
                )
                let abi = FixedArrayAbi(owners[0])
                ValidateReachableMetadataClosure(
                    assembly,
                    references,
                    parsedTargets,
                    validatedClosureKeys,
                    resolvedClosureTargets
                )
                ValidateFixedArraySignatures(assembly, references, abi, parsedTargets)
            } catch (error Exception) when error is InvalidDataException ||
                error is TypeLoadException ||
                error is ReflectionTypeLoadException ||
                error is FileNotFoundException ||
                error is FileLoadException ||
                error is BadImageFormatException ||
                error is CustomAttributeFormatException ||
                error is ArgumentException {
                Diagnostics.ReportFixedArrayContract(location, assembly.FullName + ": " + error.Message)
            }
        }
    }

    private class ParsedForwarderTargetMetadata {
        internal let TopLevelDefinitions Dictionary[string, TypeDefinitionHandle] = Dictionary[
            string,
            TypeDefinitionHandle
        ](StringComparer.Ordinal)
        internal let PublicNestedChildren Dictionary[
            TypeDefinitionHandle,
            List[(Handle TypeDefinitionHandle, EscapedName string)]
        ] = Dictionary[TypeDefinitionHandle, List[(Handle TypeDefinitionHandle, EscapedName string)]]()
        internal let Forwarders Dictionary[string, AssemblyIdentity] = Dictionary[string, AssemblyIdentity](
            StringComparer.Ordinal
        )
        internal let ReferencedAssemblies List[AssemblyIdentity] = List[AssemblyIdentity]()
    }

    shared {
        private const MaxFixedArrayForwarderHops int32 = 32
        private const MaxFixedArrayNestingDepth int32 = 256

        private func TryResolveCachedClosureTarget(
            origin Assembly,
            originKey string,
            targetIdentity AssemblyIdentity,
            references ReferenceResolver,
            resolvedCache Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) ReferenceResolver.ResolvedForwarderTarget? {
            let cacheKey = (originKey, targetIdentity)
            if resolvedCache.TryGetValue(cacheKey, out var cached) {
                return cached
            }
            let resolved = if references.TryResolveForwarderTarget(origin, targetIdentity, out var found, out _) {
                found
            } else {
                nil
            }
            resolvedCache[cacheKey] = resolved
            return resolved
        }

        private func ValidateReachableMetadataClosure(
            root Assembly,
            references ReferenceResolver,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            validatedClosureKeys HashSet[string],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) {
            if !ReferenceResolver.TryCaptureLoadedAssemblyMetadata(root, out var rootMetadata) {
                return
            }
            let rootKey = references.GetAssemblyIdentityKey(root)
            if validatedClosureKeys.Contains(rootKey) {
                return
            }
            let inFlightKeys = HashSet[string](StringComparer.OrdinalIgnoreCase)
            let pending = Queue[(Origin Assembly, Key string, Metadata ReferenceResolver.AssemblyMetadataImage)]()
            pending.Enqueue((root, rootKey, rootMetadata))
            while pending.Count > 0 {
                let (origin, key, metadata) = pending.Dequeue()
                if validatedClosureKeys.Contains(key) || !inFlightKeys.Add(key) {
                    continue
                }
                let parsed = ParseAssemblyMetadata(key, metadata, parsedTargets)
                for refIdentity in parsed.ReferencedAssemblies {
                    let resolvedRef = TryResolveCachedClosureTarget(
                        origin,
                        key,
                        refIdentity,
                        references,
                        resolvedClosureTargets
                    )
                    if resolvedRef != nil && !validatedClosureKeys.Contains(resolvedRef.IdentityKey) &&
                        !inFlightKeys.Contains(resolvedRef.IdentityKey) {
                        pending.Enqueue(
                            (resolvedRef.LoadedAssembly ?? origin, resolvedRef.IdentityKey, resolvedRef.Metadata)
                        )
                    }
                }
                for (fullName, initialTarget) in parsed.Forwarders {
                    let visited = HashSet[string](StringComparer.OrdinalIgnoreCase)
                    visited.Add(key)
                    var curOrigin = origin
                    var curOriginKey = key
                    var curTarget = initialTarget
                    var hops = 0
                    while true {
                        hops++
                        if hops > MaxFixedArrayForwarderHops {
                            throw InvalidDataException(
                                "fixed-array type-forwarder chain exceeds the metadata complexity limit"
                            )
                        }
                        let nextResolved = TryResolveCachedClosureTarget(
                            curOrigin,
                            curOriginKey,
                            curTarget,
                            references,
                            resolvedClosureTargets
                        )
                        if nextResolved == nil {
                            break
                        }
                        if !visited.Add(nextResolved.IdentityKey) {
                            throw InvalidDataException("cyclic fixed-array type forwarder: " + fullName)
                        }
                        if !validatedClosureKeys.Contains(nextResolved.IdentityKey) && !inFlightKeys.Contains(
                            nextResolved.IdentityKey
                        ) {
                            pending.Enqueue(
                                (
                                    nextResolved.LoadedAssembly ?? curOrigin,
                                    nextResolved.IdentityKey,
                                    nextResolved.Metadata
                                )
                            )
                        }
                        let nextMeta = ParseAssemblyMetadata(
                            nextResolved.IdentityKey,
                            nextResolved.Metadata,
                            parsedTargets
                        )
                        if nextMeta.TopLevelDefinitions.ContainsKey(fullName) {
                            break
                        }
                        if nextMeta.Forwarders.TryGetValue(fullName, out var chainedTarget) {
                            if nextResolved.LoadedAssembly is {} nextOrigin {
                                curOrigin = nextOrigin
                                curOriginKey = nextResolved.IdentityKey
                            }
                            curTarget = chainedTarget
                            continue
                        }
                        break
                    }
                }
            }
            validatedClosureKeys.UnionWith(inFlightKeys)
        }

        private func ValidateFixedArraySignatures(
            assembly Assembly,
            references ReferenceResolver,
            abi FixedArrayAbi,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata]
        ) {
            let mark = ClrNullability.MarkMetadataReadFailures()
            let (types, missingImage) = CollectExportedAndForwardedTypes(assembly, references, parsedTargets)
            for type in types {
                let receiver = TypeSymbol.FromClrTypeWithoutNullability(type, NullabilityFreeReason.ResolvedTypeName)
                ValidateFixedArrayRelationships(receiver, abi)
            }
            if ClrNullability.MetadataReadFailedSince(mark) {
                throw InvalidDataException("fixed-array annotations could not be read")
            }
            if missingImage {
                throw InvalidDataException("fixed-array contract metadata image is unavailable")
            }
        }

        private func CollectExportedAndForwardedTypes(
            assembly Assembly,
            references ReferenceResolver,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata]
        )(Types[]Type, MissingImage bool) {
            let collected = HashSet[Type]()
            if !ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out var assemblyMetadata) {
                for type in assembly.GetExportedTypes() {
                    collected.Add(type)
                }
                return (
                    collected
                        .OrderBy((item Type) -> item.FullName, StringComparer.Ordinal)
                        .ThenBy((item Type) -> item.Assembly.FullName, StringComparer.Ordinal)
                        .ToArray(),
                    true
                )
            }
            let validatedForwards = List[(Target ReferenceResolver.ResolvedForwarderTarget, FullName string)]()
            let originKey = references.GetAssemblyIdentityKey(assembly)
            let originMeta = ParseAssemblyMetadata(originKey, assemblyMetadata, parsedTargets)
            for (fullName, initialTarget) in originMeta.Forwarders {
                ResolveBoundedForwardedType(
                    assembly,
                    originKey,
                    fullName,
                    initialTarget,
                    references,
                    parsedTargets,
                    validatedForwards
                )
            }
            for type in assembly.GetExportedTypes() {
                collected.Add(type)
            }
            for entry in validatedForwards {
                let resolved = entry.Target.ResolveType(entry.FullName)
                if resolved == nil {
                    throw TypeLoadException("unresolved fixed-array forwarded type: " + entry.FullName)
                }
                collected.Add(resolved)
            }
            return (
                collected
                    .OrderBy((item Type) -> item.FullName, StringComparer.Ordinal)
                    .ThenBy((item Type) -> item.Assembly.FullName, StringComparer.Ordinal)
                    .ToArray(),
                false
            )
        }

        private func ValidateDefinedTypeNestingDepth(reader MetadataReader) {
            let visiting = HashSet[TypeDefinitionHandle]()
            for handle in reader.TypeDefinitions {
                if MetadataTokens.GetRowNumber(handle) == 1 {
                    continue
                }
                var current = reader.GetTypeDefinition(handle).GetDeclaringType()
                if current.IsNil {
                    continue
                }
                visiting.Clear()
                visiting.Add(handle)
                var depth = 0
                while !current.IsNil {
                    depth++
                    if depth >= MaxFixedArrayNestingDepth || !visiting.Add(current) {
                        throw InvalidDataException("fixed-array type hierarchy exceeds the metadata complexity limit")
                    }
                    current = reader.GetTypeDefinition(current).GetDeclaringType()
                }
            }
        }

        private func ValidateExportedTypeNestingDepth(reader MetadataReader) {
            let visiting = HashSet[ExportedTypeHandle]()
            for handle in reader.ExportedTypes {
                var impl = reader.GetExportedType(handle).Implementation
                if impl.Kind != HandleKind.ExportedType {
                    continue
                }
                visiting.Clear()
                visiting.Add(handle)
                var depth = 0
                while impl.Kind == HandleKind.ExportedType {
                    depth++
                    let next = cast[ExportedTypeHandle](impl)
                    if depth >= MaxFixedArrayNestingDepth || !visiting.Add(next) {
                        throw InvalidDataException(
                            "fixed-array exported type hierarchy exceeds the metadata complexity limit"
                        )
                    }
                    impl = reader.GetExportedType(next).Implementation
                }
            }
        }

        private func ValidateTypeReferenceNestingDepth(reader MetadataReader) {
            for handle in reader.TypeReferences {
                if MetadataTypeNameReader.IsEnclosingChainTooDeep(reader, handle) {
                    throw InvalidDataException(
                        "fixed-array type reference hierarchy exceeds the metadata complexity limit"
                    )
                }
            }
        }

        private func ResolveBoundedForwardedType(
            origin Assembly,
            originKey string,
            fullName string,
            initialTarget AssemblyIdentity,
            references ReferenceResolver,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            destination List[(Target ReferenceResolver.ResolvedForwarderTarget, FullName string)]
        ) {
            let visitedTargets = HashSet[string](StringComparer.OrdinalIgnoreCase)
            visitedTargets.Add(originKey)
            var currentOrigin = origin
            var currentTarget = initialTarget
            var hops = 0
            while true {
                hops++
                if hops > MaxFixedArrayForwarderHops {
                    throw InvalidDataException("fixed-array type-forwarder chain exceeds the metadata complexity limit")
                }
                if !references.TryResolveForwarderTarget(
                    currentOrigin,
                    currentTarget,
                    out var resolvedTarget,
                    out var missingImage
                ) ||
                    resolvedTarget == nil {
                    if missingImage {
                        throw InvalidDataException(
                            "fixed-array forwarded assembly metadata image is unavailable: " + currentTarget.Name
                        )
                    }
                    throw FileNotFoundException("unresolved fixed-array forwarded assembly: " + currentTarget.Name)
                }
                if !visitedTargets.Add(resolvedTarget.IdentityKey) {
                    throw InvalidDataException("cyclic fixed-array type forwarder: " + fullName)
                }
                let targetMeta = ParseAssemblyMetadata(
                    resolvedTarget.IdentityKey,
                    resolvedTarget.Metadata,
                    parsedTargets
                )
                if targetMeta.TopLevelDefinitions.TryGetValue(fullName, out var targetHandle) {
                    ExpandBoundedPublicNestedTypes(resolvedTarget, targetMeta, targetHandle, fullName, destination)
                    return
                }
                if targetMeta.Forwarders.TryGetValue(fullName, out var nextTarget) {
                    if resolvedTarget.LoadedAssembly is {} nextOrigin {
                        currentOrigin = nextOrigin
                    }
                    currentTarget = nextTarget
                    continue
                }
                throw TypeLoadException("unresolved fixed-array forwarded type: " + fullName)
            }
        }

        private func ParseAssemblyMetadata(
            identityKey string,
            metadata ReferenceResolver.AssemblyMetadataImage,
            cache Dictionary[string, ParsedForwarderTargetMetadata]
        ) ParsedForwarderTargetMetadata {
            if cache.TryGetValue(identityKey, out var existing) {
                return existing
            }
            let parsed = metadata.Read(
                (reader MetadataReader) -> {
                    ValidateDefinedTypeNestingDepth(reader)
                    ValidateExportedTypeNestingDepth(reader)
                    ValidateTypeReferenceNestingDepth(reader)
                    let meta = ParsedForwarderTargetMetadata()
                    let seenRefs = HashSet[AssemblyIdentity]()
                    for refHandle in reader.AssemblyReferences {
                        let refId = AssemblyIdentity.FromReference(reader.GetAssemblyReference(refHandle))
                        if seenRefs.Add(refId) {
                            meta.ReferencedAssemblies.Add(refId)
                        }
                    }
                    for handle in reader.TypeDefinitions {
                        if MetadataTokens.GetRowNumber(handle) == 1 {
                            continue
                        }
                        let definition = reader.GetTypeDefinition(handle)
                        let declaring = definition.GetDeclaringType()
                        if declaring.IsNil {
                            let topName = MetadataTypeNameReader.QualifyEscaped(
                                reader.GetString(definition.Namespace),
                                reader.GetString(definition.Name)
                            )
                            meta.TopLevelDefinitions.TryAdd(topName, handle)
                        } else if (definition.Attributes & TypeAttributes.VisibilityMask) == TypeAttributes
                            .NestedPublic {
                            let escaped = MetadataTypeNameReader.Escape(reader.GetString(definition.Name))
                            if !meta.PublicNestedChildren.TryGetValue(declaring, out var children) {
                                children = List[(Handle TypeDefinitionHandle, EscapedName string)]()
                                meta.PublicNestedChildren[declaring] = children
                            }
                            children.Add((handle, escaped))
                        }
                    }
                    for handle in reader.ExportedTypes {
                        let exported = reader.GetExportedType(handle)
                        if !exported.IsForwarder || exported.Implementation.Kind != HandleKind.AssemblyReference {
                            continue
                        }
                        let exportedName = MetadataTypeNameReader.QualifyEscaped(
                            reader.GetString(exported.Namespace),
                            reader.GetString(exported.Name)
                        )
                        let nextTarget = AssemblyIdentity.FromReference(
                            reader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation))
                        )
                        meta.Forwarders.TryAdd(exportedName, nextTarget)
                    }
                    return meta
                }
            )
            cache[identityKey] = parsed
            return parsed
        }

        private func ExpandBoundedPublicNestedTypes(
            target ReferenceResolver.ResolvedForwarderTarget,
            targetMeta ParsedForwarderTargetMetadata,
            rootHandle TypeDefinitionHandle,
            rootFullName string,
            destination List[(Target ReferenceResolver.ResolvedForwarderTarget, FullName string)]
        ) {
            let pending = Queue[(Handle TypeDefinitionHandle, FullName string, Depth int32)]()
            let visited = HashSet[TypeDefinitionHandle]()
            pending.Enqueue((rootHandle, rootFullName, 0))
            while pending.Count > 0 {
                let (currentHandle, currentName, depth) = pending.Dequeue()
                if depth >= MaxFixedArrayNestingDepth {
                    throw InvalidDataException(
                        "fixed-array forwarded type hierarchy exceeds the metadata complexity limit"
                    )
                }
                if !visited.Add(currentHandle) {
                    throw BadImageFormatException("cyclic fixed-array nested type definition")
                }
                destination.Add((target, currentName))
                if targetMeta.PublicNestedChildren.TryGetValue(currentHandle, out var children) {
                    for child in children {
                        pending.Enqueue((child.Handle, currentName + "+" + child.EscapedName, depth + 1))
                    }
                }
            }
        }

        private func ValidateFixedArrayMembers(receiver TypeSymbol, abi FixedArrayAbi) bool {
            let type = receiver.ClrType!!
            let definition = if type.IsGenericType {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
            var fixedBearing = ValidateFixedArrayConstraints(receiver, definition.GetGenericArguments(), abi)
            const Flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly
            for field in type.GetFields(Flags) {
                fixedBearing = ValidateFixedArraySignature(MemberLookup.GetClrFieldTypeSymbol(receiver, field), abi) ||
                    fixedBearing
            }
            for property in type.GetProperties(Flags) {
                fixedBearing = ValidateFixedArraySignature(
                    MemberLookup.GetClrPropertyTypeSymbol(receiver, property),
                    abi
                ) ||
                    fixedBearing
            }
            for eventInfo in type.GetEvents(Flags) {
                fixedBearing = ValidateFixedArraySignature(
                    MemberLookup.GetClrEventHandlerTypeSymbol(receiver, eventInfo),
                    abi
                ) ||
                    fixedBearing
            }
            for method in type.GetMethods(Flags) {
                fixedBearing = ValidateFixedArrayConstraints(receiver, method.GetGenericArguments(), abi) ||
                    fixedBearing
                fixedBearing = ValidateFixedArraySignature(
                    MemberLookup.GetClrMethodReturnTypeSymbol(receiver, method),
                    abi
                ) ||
                    fixedBearing
                for var index = 0; index < method.GetParameters().Length; index++ {
                    fixedBearing = ValidateFixedArraySignature(
                        MemberLookup.GetClrMethodParameterTypeSymbol(receiver, method, index),
                        abi
                    ) ||
                        fixedBearing
                }
            }
            for constructor in type.GetConstructors(Flags) {
                for var index = 0; index < constructor.GetParameters().Length; index++ {
                    fixedBearing = ValidateFixedArraySignature(
                        MemberLookup.GetClrMethodParameterTypeSymbol(receiver, constructor, index),
                        abi
                    ) ||
                        fixedBearing
                }
            }
            return fixedBearing
        }

        private func ValidateFixedArraySignature(signature TypeSymbol, abi FixedArrayAbi) bool {
            abi.ValidateSignature(signature)
            return FixedArrayAbi.ContainsCandidate(signature)
        }

        private func ValidateFixedArrayRelationships(receiver TypeSymbol, abi FixedArrayAbi) {
            let pending = Queue[(Signature TypeSymbol, Depth int32)]()
            let seen = HashSet[(Type, string)]()
            let interfaceAnnotations = Dictionary[Type, string]()
            pending.Enqueue((receiver, 0))
            while pending.Count > 0 {
                let (signature, depth) = pending.Dequeue()
                if depth >= 256 {
                    throw InvalidDataException(
                        "fixed-array relationship hierarchy exceeds the metadata complexity limit"
                    )
                }
                let type = signature.ClrType
                if type == nil {
                    throw InvalidDataException("fixed-array relationship has no CLR identity")
                }
                let flags = Convert.ToBase64String(NullableFlagsBuilder.Build(signature).ToArray())
                if !seen.Add((type, flags)) {
                    continue
                }
                if !abi.IsCanonicalDefinition(type) {
                    abi.ValidateSignature(signature)
                }
                let fixedMembers = ValidateFixedArrayMembers(signature, abi)
                if type.IsInterface && (FixedArrayAbi.ContainsCandidate(type) || fixedMembers) {
                    if interfaceAnnotations.TryGetValue(type, out var previous) && previous != flags {
                        throw InvalidDataException("ambiguous fixed-bearing interface annotations")
                    }
                    interfaceAnnotations[type] = flags
                }
                for relationship in MemberLookup.GetClrRelationshipTypeSymbols(signature) {
                    pending.Enqueue((relationship, depth + 1))
                }
            }
        }

        private func ValidateFixedArrayConstraints(receiver TypeSymbol, parameters[]Type, abi FixedArrayAbi) bool {
            var fixedBearing = false
            for parameter in parameters {
                if !parameter.IsGenericParameter || parameter.GetGenericParameterConstraints().Length == 0 {
                    continue
                }
                for signature in MemberLookup.GetClrGenericParameterConstraintTypeSymbols(receiver, parameter) {
                    fixedBearing = ValidateFixedArraySignature(signature, abi) || fixedBearing
                }
            }
            return fixedBearing
        }
    }
}
