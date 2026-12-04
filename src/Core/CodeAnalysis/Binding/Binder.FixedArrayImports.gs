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
                let abi = FixedArrayAbi(owners[0])
                ValidateFixedArraySignatures(assembly, references, abi)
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
        internal let Forwarders Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    }

    shared {
        private const MaxFixedArrayForwarderHops int32 = 32
        private const MaxFixedArrayNestingDepth int32 = 256

        private func ValidateFixedArraySignatures(assembly Assembly, references ReferenceResolver, abi FixedArrayAbi) {
            let mark = ClrNullability.MarkMetadataReadFailures()
            for type in CollectExportedAndForwardedTypes(assembly, references) {
                let receiver = TypeSymbol.FromClrTypeWithoutNullability(type, NullabilityFreeReason.ResolvedTypeName)
                ValidateFixedArrayRelationships(receiver, abi)
            }
            if ClrNullability.MetadataReadFailedSince(mark) {
                throw InvalidDataException("fixed-array annotations could not be read")
            }
        }

        private func CollectExportedAndForwardedTypes(assembly Assembly, references ReferenceResolver)[]Type {
            let collected = HashSet[Type]()
            using let image = ReferenceResolver.OpenAssemblyImage(assembly)
            if image == nil {
                for type in assembly.GetExportedTypes() {
                    collected.Add(type)
                }
                return collected
                    .OrderBy((item Type) -> item.FullName, StringComparer.Ordinal)
                    .ThenBy((item Type) -> item.Assembly.FullName, StringComparer.Ordinal)
                    .ToArray()
            }
            let validatedForwards = List[(DefiningAssembly string, FullName string)]()
            {
                using let pe = PEReader(image)
                if !pe.HasMetadata {
                    throw BadImageFormatException("fixed-array assembly has no CLR metadata")
                }
                let reader = pe.GetMetadataReader()
                ValidateDefinedTypeNestingDepth(reader)
                ValidateExportedTypeNestingDepth(reader)
                let parsedTargets = Dictionary[string, ParsedForwarderTargetMetadata](StringComparer.OrdinalIgnoreCase)
                let assemblyName = assembly.GetName().Name ?? string.Empty
                for handle in reader.ExportedTypes {
                    let exported = reader.GetExportedType(handle)
                    if !exported.IsForwarder || exported.Implementation.Kind != HandleKind.AssemblyReference {
                        continue
                    }
                    let fullName = MetadataTypeNameReader.QualifyEscaped(
                        reader.GetString(exported.Namespace),
                        reader.GetString(exported.Name)
                    )
                    let initialTarget = reader.GetString(
                        reader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation)).Name
                    )
                    ResolveBoundedForwardedType(
                        assembly,
                        assemblyName,
                        fullName,
                        initialTarget,
                        references,
                        parsedTargets,
                        validatedForwards
                    )
                }
            }
            for type in assembly.GetExportedTypes() {
                collected.Add(type)
            }
            if validatedForwards.Count > 0 {
                let bySimpleName = Dictionary[string, Assembly](StringComparer.OrdinalIgnoreCase)
                for candidate in references.Assemblies {
                    if candidate.GetName().Name is {} name && !bySimpleName.ContainsKey(name) {
                        bySimpleName[name] = candidate
                    }
                }
                for entry in validatedForwards {
                    let resolved = if bySimpleName.TryGetValue(entry.DefiningAssembly, out var definingAssembly) {
                        definingAssembly.GetType(entry.FullName, throwOnError: true)
                    } else {
                        assembly.GetType(entry.FullName, throwOnError: true)
                    }
                    if resolved == nil {
                        throw TypeLoadException("unresolved fixed-array forwarded type: " + entry.FullName)
                    }
                    collected.Add(resolved)
                }
            }
            return collected
                .OrderBy((item Type) -> item.FullName, StringComparer.Ordinal)
                .ThenBy((item Type) -> item.Assembly.FullName, StringComparer.Ordinal)
                .ToArray()
        }

        private func ValidateDefinedTypeNestingDepth(reader MetadataReader) {
            for handle in reader.TypeDefinitions {
                if MetadataTokens.GetRowNumber(handle) == 1 {
                    continue
                }
                var current = reader.GetTypeDefinition(handle).GetDeclaringType()
                var depth = 0
                while !current.IsNil {
                    depth++
                    if depth >= MaxFixedArrayNestingDepth {
                        throw InvalidDataException("fixed-array type hierarchy exceeds the metadata complexity limit")
                    }
                    current = reader.GetTypeDefinition(current).GetDeclaringType()
                }
            }
        }

        private func ValidateExportedTypeNestingDepth(reader MetadataReader) {
            for handle in reader.ExportedTypes {
                var impl = reader.GetExportedType(handle).Implementation
                var depth = 0
                while impl.Kind == HandleKind.ExportedType {
                    depth++
                    if depth >= MaxFixedArrayNestingDepth {
                        throw InvalidDataException(
                            "fixed-array exported type hierarchy exceeds the metadata complexity limit"
                        )
                    }
                    impl = reader.GetExportedType(cast[ExportedTypeHandle](impl)).Implementation
                }
            }
        }

        private func ResolveBoundedForwardedType(
            origin Assembly,
            originAssemblyName string,
            fullName string,
            initialTarget string,
            references ReferenceResolver,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            destination List[(DefiningAssembly string, FullName string)]
        ) {
            let visitedAssemblies = HashSet[string](StringComparer.OrdinalIgnoreCase)
            if !string.IsNullOrEmpty(originAssemblyName) {
                visitedAssemblies.Add(originAssemblyName)
            }
            var currentTarget = initialTarget
            var hops = 0
            while true {
                if !visitedAssemblies.Add(currentTarget) {
                    throw InvalidDataException("cyclic fixed-array type forwarder: " + fullName)
                }
                hops++
                if hops > MaxFixedArrayForwarderHops {
                    throw InvalidDataException("fixed-array type-forwarder chain exceeds the metadata complexity limit")
                }
                let targetMeta = LoadParsedForwarderTarget(origin, currentTarget, references, parsedTargets)
                if targetMeta.TopLevelDefinitions.TryGetValue(fullName, out var targetHandle) {
                    ExpandBoundedPublicNestedTypes(currentTarget, targetMeta, targetHandle, fullName, destination)
                    return
                }
                if targetMeta.Forwarders.TryGetValue(fullName, out var nextTarget) {
                    currentTarget = nextTarget
                    continue
                }
                throw TypeLoadException("unresolved fixed-array forwarded type: " + fullName)
            }
        }

        private func LoadParsedForwarderTarget(
            origin Assembly,
            simpleName string,
            references ReferenceResolver,
            cache Dictionary[string, ParsedForwarderTargetMetadata]
        ) ParsedForwarderTargetMetadata {
            if cache.TryGetValue(simpleName, out var existing) {
                return existing
            }
            using let stream = OpenForwarderTargetImage(origin, simpleName, references)
            if stream == nil {
                throw FileNotFoundException("unresolved fixed-array forwarded assembly: " + simpleName)
            }
            using let pe = PEReader(stream)
            if !pe.HasMetadata {
                throw BadImageFormatException("fixed-array forwarded assembly has no CLR metadata: " + simpleName)
            }
            let reader = pe.GetMetadataReader()
            let parsed = ParsedForwarderTargetMetadata()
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
                    parsed.TopLevelDefinitions.TryAdd(topName, handle)
                } else if (definition.Attributes & TypeAttributes.VisibilityMask) == TypeAttributes.NestedPublic {
                    let escaped = MetadataTypeNameReader.Escape(reader.GetString(definition.Name))
                    if !parsed.PublicNestedChildren.TryGetValue(declaring, out var children) {
                        children = List[(Handle TypeDefinitionHandle, EscapedName string)]()
                        parsed.PublicNestedChildren[declaring] = children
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
                let nextTarget = reader.GetString(
                    reader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation)).Name
                )
                parsed.Forwarders.TryAdd(exportedName, nextTarget)
            }
            cache[simpleName] = parsed
            return parsed
        }

        private func OpenForwarderTargetImage(
            origin Assembly,
            simpleName string,
            references ReferenceResolver
        ) Stream? {
            if ReferenceResolver.OpenReferencedAssemblyImage(origin, simpleName) is {} referenced {
                return referenced
            }
            for candidate in references.Assemblies {
                if string.Equals(candidate.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase) {
                    if ReferenceResolver.OpenAssemblyImage(candidate) is {} image {
                        return image
                    }
                }
            }
            return nil
        }

        private func ExpandBoundedPublicNestedTypes(
            definingAssembly string,
            targetMeta ParsedForwarderTargetMetadata,
            rootHandle TypeDefinitionHandle,
            rootFullName string,
            destination List[(DefiningAssembly string, FullName string)]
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
                    continue
                }
                destination.Add((definingAssembly, currentName))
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
