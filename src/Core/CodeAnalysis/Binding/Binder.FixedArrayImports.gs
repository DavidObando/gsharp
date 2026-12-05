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

    private class GenericArgSubstitutionFormula {
        internal let ConstNodes int32
        internal let VarWeights List[(VarIndex int32, Weight int32)]?

        internal init(constNodes int32, varWeights List[(VarIndex int32, Weight int32)]?) {
            ConstNodes = constNodes
            VarWeights = varWeights
        }
    }

    private class ParsedForwarderTargetMetadata {
        internal let TopLevelDefinitions Dictionary[string, TypeDefinitionHandle] = Dictionary[
            string,
            TypeDefinitionHandle
        ](StringComparer.Ordinal)
        internal let DefinedFullNames HashSet[string] = HashSet[string](StringComparer.Ordinal)
        internal let DefinedGenericArities Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
        internal let InheritanceTypeNames List[string] = List[string]()
        internal let InheritanceEdges Dictionary[
            string,
            List[
                (
                    TargetAssembly AssemblyIdentity?,
                    TargetFullName string,
                    TargetTopLevelName string,
                    GenericArgs List[GenericArgSubstitutionFormula]?
                )
            ]
        ] = Dictionary[
            string,
            List[
                (
                    TargetAssembly AssemblyIdentity?,
                    TargetFullName string,
                    TargetTopLevelName string,
                    GenericArgs List[GenericArgSubstitutionFormula]?
                )
            ]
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

    private class SignatureBlobValidator {
        private let reader MetadataReader
        private let typeDefCount int32
        private let typeRefCount int32
        private let typeSpecCount int32
        private let typeSpecMetrics Dictionary[TypeSpecificationHandle, (Height int32, Nodes int32)] = Dictionary[
            TypeSpecificationHandle,
            (Height int32, Nodes int32)
        ]()
        private let visiting HashSet[TypeSpecificationHandle] = HashSet[TypeSpecificationHandle]()

        internal init(reader MetadataReader) {
            this.reader = reader
            this.typeDefCount = reader.GetTableRowCount(TableIndex.TypeDef)
            this.typeRefCount = reader.GetTableRowCount(TableIndex.TypeRef)
            this.typeSpecCount = reader.GetTableRowCount(TableIndex.TypeSpec)
        }

        internal func ValidateAll() {
            for var row = 1; row <= typeSpecCount; row++ {
                ValidateTypeSpec(MetadataTokens.TypeSpecificationHandle(row), 0)
            }
            for handle in reader.TypeDefinitions {
                if MetadataTokens.GetRowNumber(handle) == 1 {
                    continue
                }
                let td = reader.GetTypeDefinition(handle)
                if !td.BaseType.IsNil {
                    ValidateEntityHandle(td.BaseType, 0)
                }
                for ifaceHandle in td.GetInterfaceImplementations() {
                    ValidateEntityHandle(reader.GetInterfaceImplementation(ifaceHandle).Interface, 0)
                }
                for gpHandle in td.GetGenericParameters() {
                    for constraintHandle in reader.GetGenericParameter(gpHandle).GetConstraints() {
                        ValidateEntityHandle(reader.GetGenericParameterConstraint(constraintHandle).Type, 0)
                    }
                }
            }
            for handle in reader.FieldDefinitions {
                var blob = reader.GetBlobReader(reader.GetFieldDefinition(handle).Signature)
                let header = blob.ReadSignatureHeader()
                if header.Kind != SignatureKind.Field {
                    throw BadImageFormatException("invalid field signature header")
                }
                ValidateType(ref blob, 0)
            }
            for handle in reader.MethodDefinitions {
                let md = reader.GetMethodDefinition(handle)
                var blob = reader.GetBlobReader(md.Signature)
                ValidateMethodSignature(ref blob, 0)
                for gpHandle in md.GetGenericParameters() {
                    for constraintHandle in reader.GetGenericParameter(gpHandle).GetConstraints() {
                        ValidateEntityHandle(reader.GetGenericParameterConstraint(constraintHandle).Type, 0)
                    }
                }
            }
            for handle in reader.PropertyDefinitions {
                var blob = reader.GetBlobReader(reader.GetPropertyDefinition(handle).Signature)
                let header = blob.ReadSignatureHeader()
                if header.Kind != SignatureKind.Property {
                    throw BadImageFormatException("invalid property signature header")
                }
                let paramCount = blob.ReadCompressedInteger()
                if paramCount < 0 || paramCount > blob.RemainingBytes {
                    throw BadImageFormatException("invalid property signature parameter count")
                }
                var totalNodes = ValidateType(ref blob, 0).Nodes
                for var i = 0; i < paramCount; i++ {
                    totalNodes += ValidateType(ref blob, 0).Nodes
                    if totalNodes > MaxFixedArraySignatureNodes {
                        throw BadImageFormatException("property signature exceeds complexity limit")
                    }
                }
            }
            for handle in reader.EventDefinitions {
                let eventType = reader.GetEventDefinition(handle).Type
                if !eventType.IsNil {
                    ValidateEntityHandle(eventType, 0)
                }
            }
            ValidateInspectedCustomAttributes()
        }

        private func ValidateInspectedCustomAttributes() {
            for handle in reader.CustomAttributes {
                let ca = reader.GetCustomAttribute(handle)
                if !TryReadCustomAttributeCtor(ca.Constructor, out var attrNs, out var attrName, out var sigHandle) {
                    continue
                }
                if attrNs == "System.Runtime.CompilerServices" && attrName == "NullableAttribute" {
                    ValidateNullableAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Runtime.CompilerServices" && attrName == "NullableContextAttribute" {
                    ValidateNullableContextAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Runtime.CompilerServices" && attrName == "TupleElementNamesAttribute" {
                    ValidateTupleElementNamesAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Reflection" && attrName == "AssemblyMetadataAttribute" {
                    ValidateAssemblyMetadataAttribute(sigHandle, ca.Value)
                }
            }
        }

        private func TryReadCustomAttributeCtor(
            ctorHandle EntityHandle,
            out attrNs string,
            out attrName string,
            out sigHandle BlobHandle
        ) bool {
            attrNs = ""
            attrName = ""
            sigHandle = default(BlobHandle)
            if ctorHandle.Kind == HandleKind.MethodDefinition {
                let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](ctorHandle))
                let declaring = md.GetDeclaringType()
                if declaring.IsNil {
                    return false
                }
                let td = reader.GetTypeDefinition(declaring)
                attrNs = reader.GetString(td.Namespace)
                attrName = reader.GetString(td.Name)
                sigHandle = md.Signature
                return true
            }
            if ctorHandle.Kind == HandleKind.MemberReference {
                let mr = reader.GetMemberReference(cast[MemberReferenceHandle](ctorHandle))
                if TryReadAttributeTypeName(mr.Parent, out attrNs, out attrName) {
                    sigHandle = mr.Signature
                    return true
                }
            }
            return false
        }

        private func TryReadAttributeTypeName(handle EntityHandle, out attrNs string, out attrName string) bool {
            attrNs = ""
            attrName = ""
            var current = handle
            for var step = 0; step < MaxFixedArraySignatureDepth; step++ {
                if current.IsNil {
                    return false
                }
                if current.Kind == HandleKind.TypeReference {
                    let tr = reader.GetTypeReference(cast[TypeReferenceHandle](current))
                    attrNs = reader.GetString(tr.Namespace)
                    attrName = reader.GetString(tr.Name)
                    return true
                }
                if current.Kind == HandleKind.TypeDefinition {
                    let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](current))
                    attrNs = reader.GetString(td.Namespace)
                    attrName = reader.GetString(td.Name)
                    return true
                }
                if current.Kind == HandleKind.TypeSpecification {
                    var blob = reader.GetBlobReader(
                        reader.GetTypeSpecification(cast[TypeSpecificationHandle](current)).Signature
                    )
                    if blob.RemainingBytes <= 0 {
                        return false
                    }
                    var code = blob.ReadByte()
                    while (code == 0x1F || code == 0x20) && blob.RemainingBytes > 0 {
                        let _ = blob.ReadTypeHandle()
                        if blob.RemainingBytes <= 0 {
                            return false
                        }
                        code = blob.ReadByte()
                    }
                    if code == 0x15 {
                        if blob.RemainingBytes <= 0 {
                            return false
                        }
                        let _ = blob.ReadByte()
                        current = blob.ReadTypeHandle()
                        continue
                    }
                    if code == 0x11 || code == 0x12 {
                        current = blob.ReadTypeHandle()
                        continue
                    }
                    return false
                }
                return false
            }
            return false
        }

        private func ReadAttributeCtorParamCount(sigHandle BlobHandle, out sigBlob BlobReader) int32 {
            sigBlob = reader.GetBlobReader(sigHandle)
            let header = sigBlob.ReadSignatureHeader()
            if header.Kind != SignatureKind.Method || header.IsGeneric {
                throw BadImageFormatException("invalid inspected custom attribute constructor signature")
            }
            let paramCount = sigBlob.ReadCompressedInteger()
            if sigBlob.RemainingBytes <= 0 || sigBlob.ReadByte() != 0x01 {
                throw BadImageFormatException("invalid inspected custom attribute constructor return type")
            }
            return paramCount
        }

        private func ReadCustomAttributeProlog(valueHandle BlobHandle, out valBlob BlobReader) {
            valBlob = reader.GetBlobReader(valueHandle)
            if valBlob.RemainingBytes < 2 || valBlob.ReadUInt16() != 1 {
                throw BadImageFormatException("invalid inspected custom attribute prolog")
            }
        }

        private func SkipSerString(ref blob BlobReader) {
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("truncated custom attribute string")
            }
            let peek = blob.ReadByte()
            if peek == 0xFF {
                return
            }
            blob.Offset = blob.Offset - 1
            let len = blob.ReadCompressedInteger()
            if len < 0 || len > blob.RemainingBytes {
                throw BadImageFormatException("invalid custom attribute string length")
            }
            blob.Offset = blob.Offset + len
        }

        private func RequireNoNamedArgs(ref valBlob BlobReader) {
            if valBlob.RemainingBytes < 2 || valBlob.ReadUInt16() != 0 || valBlob.RemainingBytes != 0 {
                throw BadImageFormatException("unsupported named arguments on inspected custom attribute")
            }
        }

        private func ValidateNullableAttribute(sigHandle BlobHandle, valueHandle BlobHandle) {
            let paramCount = ReadAttributeCtorParamCount(sigHandle, out var sigBlob)
            if paramCount != 1 || sigBlob.RemainingBytes <= 0 {
                throw BadImageFormatException("invalid NullableAttribute constructor signature")
            }
            let paramCode = sigBlob.ReadByte()
            ReadCustomAttributeProlog(valueHandle, out var valBlob)
            if paramCode == 0x05 && sigBlob.RemainingBytes == 0 {
                if valBlob.RemainingBytes < 1 {
                    throw BadImageFormatException("truncated NullableAttribute(byte) value")
                }
                let _ = valBlob.ReadByte()
                RequireNoNamedArgs(ref valBlob)
                return
            }
            if paramCode == 0x1D && sigBlob.RemainingBytes == 1 && sigBlob.ReadByte() == 0x05 {
                if valBlob.RemainingBytes < 4 {
                    throw BadImageFormatException("truncated NullableAttribute(byte[]) length")
                }
                let len = valBlob.ReadInt32()
                if len != -1 {
                    if len < 0 || len > valBlob.RemainingBytes || len > MaxFixedArraySignatureNodes {
                        throw BadImageFormatException("invalid NullableAttribute(byte[]) length")
                    }
                    valBlob.Offset = valBlob.Offset + len
                }
                RequireNoNamedArgs(ref valBlob)
                return
            }
            throw BadImageFormatException("unsupported NullableAttribute constructor parameter type")
        }

        private func ValidateNullableContextAttribute(sigHandle BlobHandle, valueHandle BlobHandle) {
            let paramCount = ReadAttributeCtorParamCount(sigHandle, out var sigBlob)
            if paramCount != 1 || sigBlob.RemainingBytes != 1 || sigBlob.ReadByte() != 0x05 {
                throw BadImageFormatException("invalid NullableContextAttribute constructor signature")
            }
            ReadCustomAttributeProlog(valueHandle, out var valBlob)
            if valBlob.RemainingBytes < 1 {
                throw BadImageFormatException("truncated NullableContextAttribute(byte) value")
            }
            let _ = valBlob.ReadByte()
            RequireNoNamedArgs(ref valBlob)
        }

        private func ValidateTupleElementNamesAttribute(sigHandle BlobHandle, valueHandle BlobHandle) {
            let paramCount = ReadAttributeCtorParamCount(sigHandle, out var sigBlob)
            ReadCustomAttributeProlog(valueHandle, out var valBlob)
            if paramCount == 0 && sigBlob.RemainingBytes == 0 {
                RequireNoNamedArgs(ref valBlob)
                return
            }
            if paramCount != 1 || sigBlob.RemainingBytes != 2 || sigBlob.ReadByte() != 0x1D || sigBlob.ReadByte() !=
            0x0E {
                throw BadImageFormatException("invalid TupleElementNamesAttribute constructor signature")
            }
            if valBlob.RemainingBytes < 4 {
                throw BadImageFormatException("truncated TupleElementNamesAttribute(string[]) length")
            }
            let count = valBlob.ReadInt32()
            if count != -1 {
                if count < 0 || count > valBlob.RemainingBytes || count > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("invalid TupleElementNamesAttribute(string[]) length")
                }
                for var i = 0; i < count; i++ {
                    SkipSerString(ref valBlob)
                }
            }
            RequireNoNamedArgs(ref valBlob)
        }

        private func ValidateAssemblyMetadataAttribute(sigHandle BlobHandle, valueHandle BlobHandle) {
            let paramCount = ReadAttributeCtorParamCount(sigHandle, out var sigBlob)
            if paramCount != 2 || sigBlob.RemainingBytes != 2 || sigBlob.ReadByte() != 0x0E || sigBlob.ReadByte() !=
            0x0E {
                throw BadImageFormatException("invalid AssemblyMetadataAttribute constructor signature")
            }
            ReadCustomAttributeProlog(valueHandle, out var valBlob)
            SkipSerString(ref valBlob)
            SkipSerString(ref valBlob)
            RequireNoNamedArgs(ref valBlob)
        }

        private func ValidateEntityHandle(handle EntityHandle, depth int32)(Height int32, Nodes int32) {
            if handle.IsNil {
                throw BadImageFormatException("nil type handle in signature")
            }
            let row = MetadataTokens.GetRowNumber(handle)
            if handle.Kind == HandleKind.TypeDefinition {
                if row <= 0 || row > typeDefCount {
                    throw BadImageFormatException("out-of-range TypeDef handle in signature")
                }
                return (1, 1)
            }
            if handle.Kind == HandleKind.TypeReference {
                if row <= 0 || row > typeRefCount {
                    throw BadImageFormatException("out-of-range TypeRef handle in signature")
                }
                return (1, 1)
            }
            if handle.Kind == HandleKind.TypeSpecification {
                return ValidateTypeSpec(cast[TypeSpecificationHandle](handle), depth)
            }
            throw BadImageFormatException("unexpected handle kind in signature")
        }

        private func ValidateTypeSpec(handle TypeSpecificationHandle, depth int32)(Height int32, Nodes int32) {
            let row = MetadataTokens.GetRowNumber(handle)
            if row <= 0 || row > typeSpecCount {
                throw BadImageFormatException("out-of-range TypeSpec handle in signature")
            }
            if typeSpecMetrics.TryGetValue(handle, out var cached) {
                if depth + cached.Height > MaxFixedArraySignatureDepth {
                    throw BadImageFormatException("TypeSpec signature exceeds nesting depth limit")
                }
                return cached
            }
            if depth >= MaxFixedArraySignatureDepth {
                throw BadImageFormatException("TypeSpec signature exceeds nesting depth limit")
            }
            if !visiting.Add(handle) {
                throw BadImageFormatException("cyclic TypeSpec signature")
            }
            try {
                var blob = reader.GetBlobReader(reader.GetTypeSpecification(handle).Signature)
                let metrics = ValidateType(ref blob, depth + 1)
                let recordedHeight = metrics.Height + 1
                let recordedNodes = metrics.Nodes + 1
                if recordedHeight > MaxFixedArraySignatureDepth || recordedNodes > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("TypeSpec signature exceeds complexity limit")
                }
                let recorded = (recordedHeight, recordedNodes)
                typeSpecMetrics[handle] = recorded
                return recorded
            } finally {
                visiting.Remove(handle)
            }
        }

        private func ValidateMethodSignature(ref blob BlobReader, depth int32)(Height int32, Nodes int32) {
            if depth >= MaxFixedArraySignatureDepth {
                throw BadImageFormatException("method signature exceeds nesting depth limit")
            }
            let header = blob.ReadSignatureHeader()
            if header.Kind != SignatureKind.Method {
                throw BadImageFormatException("invalid method signature header")
            }
            if header.IsGeneric {
                let genArity = blob.ReadCompressedInteger()
                if genArity < 0 {
                    throw BadImageFormatException("invalid generic method arity")
                }
            }
            let paramCount = blob.ReadCompressedInteger()
            if paramCount < 0 || paramCount > blob.RemainingBytes {
                throw BadImageFormatException("invalid method signature parameter count")
            }
            let ret = ValidateType(ref blob, depth + 1)
            var maxHeight = ret.Height
            var totalNodes = ret.Nodes + 1
            var sawSentinel = false
            for var i = 0; i < paramCount; i++ {
                if blob.RemainingBytes <= 0 {
                    throw BadImageFormatException("truncated method signature")
                }
                let peek = blob.ReadByte()
                if peek == 0x41 {
                    if sawSentinel {
                        throw BadImageFormatException("duplicate vararg sentinel in method signature")
                    }
                    sawSentinel = true
                } else {
                    blob.Offset = blob.Offset - 1
                }
                let param = ValidateType(ref blob, depth + 1)
                if param.Height > maxHeight {
                    maxHeight = param.Height
                }
                totalNodes += param.Nodes
                if totalNodes > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("method signature exceeds complexity limit")
                }
            }
            return (maxHeight + 1, totalNodes)
        }

        private func ValidateType(ref blob BlobReader, depth int32)(Height int32, Nodes int32) {
            if depth >= MaxFixedArraySignatureDepth {
                throw BadImageFormatException("signature exceeds nesting depth limit")
            }
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("truncated type signature")
            }
            let code = blob.ReadByte()
            if (code >= 0x01 && code <= 0x0E) || code == 0x16 || code == 0x18 || code == 0x19 || code == 0x1C {
                return (1, 1)
            }
            if code == 0x0F || code == 0x10 || code == 0x1D || code == 0x45 {
                let inner = ValidateType(ref blob, depth + 1)
                return (inner.Height + 1, inner.Nodes + 1)
            }
            if code == 0x11 || code == 0x12 {
                let target = ValidateEntityHandle(blob.ReadTypeHandle(), depth + 1)
                return (target.Height + 1, target.Nodes + 1)
            }
            if code == 0x13 || code == 0x1E {
                let index = blob.ReadCompressedInteger()
                if index < 0 {
                    throw BadImageFormatException("invalid generic parameter index in signature")
                }
                return (1, 1)
            }
            if code == 0x14 {
                let elem = ValidateType(ref blob, depth + 1)
                let _ = blob.ReadCompressedInteger()
                let numSizes = blob.ReadCompressedInteger()
                if numSizes < 0 || numSizes > blob.RemainingBytes {
                    throw BadImageFormatException("invalid array sizes count in signature")
                }
                for var i = 0; i < numSizes; i++ {
                    let _ = blob.ReadCompressedInteger()
                }
                let numLoBounds = blob.ReadCompressedInteger()
                if numLoBounds < 0 || numLoBounds > blob.RemainingBytes {
                    throw BadImageFormatException("invalid array lower bounds count in signature")
                }
                for var i = 0; i < numLoBounds; i++ {
                    let _ = blob.ReadCompressedSignedInteger()
                }
                return (elem.Height + 1, elem.Nodes + 1)
            }
            if code == 0x15 {
                let kind = blob.ReadByte()
                if kind != 0x11 && kind != 0x12 {
                    throw BadImageFormatException("invalid generic instantiation target kind")
                }
                let genTarget = ValidateEntityHandle(blob.ReadTypeHandle(), depth + 1)
                let argCount = blob.ReadCompressedInteger()
                if argCount <= 0 || argCount > blob.RemainingBytes {
                    throw BadImageFormatException("invalid generic argument count in signature")
                }
                var maxHeight = genTarget.Height
                var totalNodes = genTarget.Nodes + 1
                for var i = 0; i < argCount; i++ {
                    let arg = ValidateType(ref blob, depth + 1)
                    if arg.Height > maxHeight {
                        maxHeight = arg.Height
                    }
                    totalNodes += arg.Nodes
                    if totalNodes > MaxFixedArraySignatureNodes {
                        throw BadImageFormatException("generic signature exceeds complexity limit")
                    }
                }
                return (maxHeight + 1, totalNodes)
            }
            if code == 0x1B {
                let fn = ValidateMethodSignature(ref blob, depth + 1)
                return (fn.Height + 1, fn.Nodes + 1)
            }
            if code == 0x1F || code == 0x20 {
                let mod = ValidateEntityHandle(blob.ReadTypeHandle(), depth + 1)
                let inner = ValidateType(ref blob, depth + 1)
                let maxHeight = if mod.Height > inner.Height {
                    mod.Height
                } else {
                    inner.Height
                }
                let totalNodes = mod.Nodes + inner.Nodes + 1
                if totalNodes > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("modified signature exceeds complexity limit")
                }
                return (maxHeight + 1, totalNodes)
            }
            throw BadImageFormatException("unsupported signature element type code")
        }
    }

    shared {
        private const MaxFixedArrayForwarderHops int32 = 32
        private const MaxFixedArrayNestingDepth int32 = 256
        private const MaxFixedArraySignatureDepth int32 = 256
        private const MaxFixedArraySignatureNodes int32 = 16384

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
            let inFlightOrder = List[string]()
            let pending = Queue[(Origin Assembly, Key string, Metadata ReferenceResolver.AssemblyMetadataImage)]()
            pending.Enqueue((root, rootKey, rootMetadata))
            while pending.Count > 0 {
                let (origin, key, metadata) = pending.Dequeue()
                if validatedClosureKeys.Contains(key) || !inFlightKeys.Add(key) {
                    continue
                }
                inFlightOrder.Add(key)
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
            ValidateInheritanceClosure(inFlightOrder, parsedTargets, resolvedClosureTargets)
            validatedClosureKeys.UnionWith(inFlightKeys)
        }

        private func MakeUnitParamSizes(arity int32)[]int32 {
            if arity <= 0 {
                return Array.Empty[int32]()
            }
            let sizes = [arity]int32
            for var i = 0; i < arity; i++ {
                sizes[i] = 1
            }
            return sizes
        }

        private func AreParamSizesDominated(current[]int32, cached[]int32) bool {
            if current.Length != cached.Length {
                return false
            }
            for var i = 0; i < current.Length; i++ {
                if current[i] > cached[i] {
                    return false
                }
            }
            return true
        }

        private func IsDominatedByAny(current[]int32, validatedVectors List[[]int32]) bool {
            for cached in validatedVectors {
                if AreParamSizesDominated(current, cached) {
                    return true
                }
            }
            return false
        }

        private func RecordValidatedParamSizes(validatedVectors List[[]int32], validated[]int32) {
            for var i = validatedVectors.Count - 1; i >= 0; i-- {
                if AreParamSizesDominated(validatedVectors[i], validated) {
                    validatedVectors.RemoveAt(i)
                }
            }
            if validatedVectors.Count >= 16 {
                validatedVectors.RemoveAt(0)
            }
            validatedVectors.Add(validated)
        }

        private func EvaluateGenericArgSizes(formulas List[GenericArgSubstitutionFormula], parentSizes[]int32)[]int32 {
            let result = [formulas.Count]int32
            var total int64 = 1
            for var i = 0; i < formulas.Count; i++ {
                let formula = formulas[i]
                var size int64 = formula.ConstNodes
                if formula.VarWeights is {} weights {
                    for (varIdx, weight) in weights {
                        let parentSize = if varIdx >= 0 && varIdx < parentSizes.Length {
                            parentSizes[varIdx]
                        } else {
                            1
                        }
                        size += int64(weight) * int64(parentSize)
                        if size > MaxFixedArraySignatureNodes {
                            throw BadImageFormatException(
                                "fixed-array generic inheritance exceeds the metadata complexity limit"
                            )
                        }
                    }
                }
                if size <= 0 {
                    size = 1
                }
                if size > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException(
                        "fixed-array generic inheritance exceeds the metadata complexity limit"
                    )
                }
                total += size
                if total > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException(
                        "fixed-array generic inheritance exceeds the metadata complexity limit"
                    )
                }
                result[i] = int32(size)
            }
            return result
        }

        private func ValidateInheritanceClosure(
            assemblyOrder List[string],
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) {
            let validatedStates = Dictionary[
                (AssemblyKey string, FullName string),
                (Height int32, GenericRelCount int32, ValidatedVectors List[[]int32])
            ]()
            let visiting = HashSet[(AssemblyKey string, FullName string)]()
            var remainingClosureSteps = 500000
            for assemblyKey in assemblyOrder {
                if !parsedTargets.TryGetValue(assemblyKey, out var meta) {
                    continue
                }
                for fullName in meta.InheritanceTypeNames {
                    let arity = if meta.DefinedGenericArities.TryGetValue(fullName, out var foundArity) {
                        foundArity
                    } else {
                        0
                    }
                    var remainingRootSteps = 65536
                    let _ = VisitInheritanceNode(
                        assemblyKey,
                        fullName,
                        0,
                        MakeUnitParamSizes(arity),
                        ref remainingRootSteps,
                        ref remainingClosureSteps,
                        parsedTargets,
                        resolvedClosureTargets,
                        validatedStates,
                        visiting
                    )
                }
            }
        }

        private func VisitInheritanceNode(
            assemblyKey string,
            fullName string,
            depth int32,
            paramSizes[]int32,
            ref remainingRootSteps int32,
            ref remainingClosureSteps int32,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ],
            validatedStates Dictionary[
                (AssemblyKey string, FullName string),
                (Height int32, GenericRelCount int32, ValidatedVectors List[[]int32])
            ],
            visiting HashSet[(AssemblyKey string, FullName string)]
        )(Height int32, GenericRelCount int32) {
            remainingRootSteps--
            remainingClosureSteps--
            if remainingRootSteps <= 0 || remainingClosureSteps <= 0 {
                throw BadImageFormatException("fixed-array inheritance hierarchy exceeds the metadata complexity limit")
            }
            let node = (assemblyKey, fullName)
            if validatedStates.TryGetValue(node, out var cachedState) {
                if depth + cachedState.Height > MaxFixedArrayNestingDepth {
                    throw BadImageFormatException(
                        "fixed-array inheritance hierarchy exceeds the metadata complexity limit"
                    )
                }
                if IsDominatedByAny(paramSizes, cachedState.ValidatedVectors) {
                    return (cachedState.Height, cachedState.GenericRelCount)
                }
            }
            if depth >= MaxFixedArrayNestingDepth {
                throw BadImageFormatException("fixed-array inheritance hierarchy exceeds the metadata complexity limit")
            }
            if !visiting.Add(node) {
                throw BadImageFormatException("cyclic fixed-array type inheritance: " + fullName)
            }
            var maxChildHeight = 0
            var genericRelCount int64 = 0
            try {
                if parsedTargets.TryGetValue(assemblyKey, out var meta) && meta.InheritanceEdges.TryGetValue(
                    fullName,
                    out var edges
                ) {
                    for (targetAsm, targetFullName, targetTopLevelName, genericArgs) in edges {
                        let nextKey = ResolveInheritanceTargetAssembly(
                            assemblyKey,
                            targetAsm,
                            targetTopLevelName,
                            targetFullName,
                            parsedTargets,
                            resolvedClosureTargets
                        )
                        let nextSizes = if genericArgs != nil {
                            EvaluateGenericArgSizes(genericArgs, paramSizes)
                        } else if nextKey != nil && parsedTargets.TryGetValue(nextKey, out var nextMeta) &&
                            nextMeta.DefinedGenericArities.TryGetValue(targetFullName, out var nextArity) &&
                            nextArity > 0 {
                            MakeUnitParamSizes(nextArity)
                        } else {
                            Array.Empty[int32]()
                        }
                        if nextKey != nil {
                            let child = VisitInheritanceNode(
                                nextKey,
                                targetFullName,
                                depth + 1,
                                nextSizes,
                                ref remainingRootSteps,
                                ref remainingClosureSteps,
                                parsedTargets,
                                resolvedClosureTargets,
                                validatedStates,
                                visiting
                            )
                            if child.Height > maxChildHeight {
                                maxChildHeight = child.Height
                            }
                            if genericArgs != nil {
                                genericRelCount += 1 + int64(child.GenericRelCount)
                            } else if int64(child.GenericRelCount) > genericRelCount {
                                genericRelCount = int64(child.GenericRelCount)
                            }
                            if genericRelCount > MaxFixedArraySignatureNodes {
                                throw BadImageFormatException(
                                    "fixed-array constructed relationship hierarchy exceeds the metadata complexity limit"
                                )
                            }
                        } else if genericArgs != nil {
                            genericRelCount += 1
                            if genericRelCount > MaxFixedArraySignatureNodes {
                                throw BadImageFormatException(
                                    "fixed-array constructed relationship hierarchy exceeds the metadata complexity limit"
                                )
                            }
                        }
                    }
                }
            } finally {
                visiting.Remove(node)
            }
            let height = maxChildHeight + 1
            if depth + height > MaxFixedArrayNestingDepth {
                throw BadImageFormatException("fixed-array inheritance hierarchy exceeds the metadata complexity limit")
            }
            let relCount = int32(genericRelCount)
            if validatedStates.TryGetValue(node, out var existingState) {
                let mergedHeight = if height > existingState.Height {
                    height
                } else {
                    existingState.Height
                }
                let mergedRels = if relCount > existingState.GenericRelCount {
                    relCount
                } else {
                    existingState.GenericRelCount
                }
                RecordValidatedParamSizes(existingState.ValidatedVectors, paramSizes)
                validatedStates[node] = (mergedHeight, mergedRels, existingState.ValidatedVectors)
            } else {
                let frontier = List[[]int32]()
                frontier.Add(paramSizes)
                validatedStates[node] = (height, relCount, frontier)
            }
            return (height, relCount)
        }

        private func ResolveInheritanceTargetAssembly(
            originKey string,
            targetAsm AssemblyIdentity?,
            targetTopLevelName string,
            targetFullName string,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) string? {
            var curAsm = targetAsm
            if curAsm == nil {
                if !parsedTargets.TryGetValue(originKey, out var originMeta) {
                    return nil
                }
                if originMeta.DefinedFullNames.Contains(targetFullName) {
                    return originKey
                }
                if !originMeta.Forwarders.TryGetValue(targetTopLevelName, out var forwardedAsm) {
                    return nil
                }
                curAsm = forwardedAsm
            }
            if !resolvedClosureTargets.TryGetValue((originKey, curAsm), out var resolved) || resolved == nil {
                return nil
            }
            var current = resolved
            for var hops = 0; hops <= MaxFixedArrayForwarderHops; hops++ {
                let curKey = current.IdentityKey
                if !parsedTargets.TryGetValue(curKey, out var curMeta) {
                    return nil
                }
                if curMeta.DefinedFullNames.Contains(targetFullName) {
                    return curKey
                }
                if curMeta.Forwarders.TryGetValue(targetTopLevelName, out var nextAsm) {
                    if !resolvedClosureTargets.TryGetValue((curKey, nextAsm), out var nextResolved) ||
                        nextResolved == nil {
                        return nil
                    }
                    current = nextResolved
                    continue
                }
                return nil
            }
            throw InvalidDataException("fixed-array type-forwarder chain exceeds the metadata complexity limit")
        }

        private func ReadGenericArgFormula(reader MetadataReader, ref blob BlobReader) GenericArgSubstitutionFormula {
            var constNodes = 0
            var varWeights Dictionary[int32, int32]? = nil
            AccumulateGenericArgFormula(reader, ref blob, 0, ref constNodes, ref varWeights)
            if varWeights == nil || varWeights.Count == 0 {
                return GenericArgSubstitutionFormula(constNodes, nil)
            }
            let list = List[(VarIndex int32, Weight int32)](varWeights.Count)
            for (varIdx, weight) in varWeights.OrderBy((entry KeyValuePair[int32, int32]) -> entry.Key) {
                list.Add((varIdx, weight))
            }
            return GenericArgSubstitutionFormula(constNodes, list)
        }

        private func AccumulateGenericArgFormula(
            reader MetadataReader,
            ref blob BlobReader,
            depth int32,
            ref constNodes int32,
            ref varWeights Dictionary[int32, int32]?
        ) {
            if depth >= MaxFixedArraySignatureDepth || blob.RemainingBytes <= 0 {
                throw BadImageFormatException("fixed-array generic signature exceeds metadata limits")
            }
            let code = blob.ReadByte()
            if (code >= 0x01 && code <= 0x0E) || code == 0x16 || code == 0x18 || code == 0x19 || code == 0x1C {
                constNodes++
                return
            }
            if code == 0x13 {
                let varIdx = blob.ReadCompressedInteger()
                let weightsMap = varWeights ?? Dictionary[int32, int32]()
                varWeights = weightsMap
                if weightsMap.TryGetValue(varIdx, out var existing) {
                    weightsMap[varIdx] = existing + 1
                } else {
                    weightsMap[varIdx] = 1
                }
                return
            }
            if code == 0x1E {
                let _ = blob.ReadCompressedInteger()
                constNodes++
                return
            }
            if code == 0x0F || code == 0x10 || code == 0x1D || code == 0x45 {
                constNodes++
                AccumulateGenericArgFormula(reader, ref blob, depth + 1, ref constNodes, ref varWeights)
                return
            }
            if code == 0x11 || code == 0x12 {
                let h = blob.ReadTypeHandle()
                if h.Kind == HandleKind.TypeSpecification {
                    var tsBlob = reader.GetBlobReader(
                        reader.GetTypeSpecification(cast[TypeSpecificationHandle](h)).Signature
                    )
                    AccumulateGenericArgFormula(reader, ref tsBlob, depth + 1, ref constNodes, ref varWeights)
                } else {
                    constNodes++
                }
                return
            }
            if code == 0x14 {
                constNodes++
                AccumulateGenericArgFormula(reader, ref blob, depth + 1, ref constNodes, ref varWeights)
                let _ = blob.ReadCompressedInteger()
                let numSizes = blob.ReadCompressedInteger()
                for var i = 0; i < numSizes; i++ {
                    let _ = blob.ReadCompressedInteger()
                }
                let numLoBounds = blob.ReadCompressedInteger()
                for var i = 0; i < numLoBounds; i++ {
                    let _ = blob.ReadCompressedSignedInteger()
                }
                return
            }
            if code == 0x15 {
                constNodes++
                let _ = blob.ReadByte()
                let _ = blob.ReadTypeHandle()
                let argCount = blob.ReadCompressedInteger()
                for var i = 0; i < argCount; i++ {
                    AccumulateGenericArgFormula(reader, ref blob, depth + 1, ref constNodes, ref varWeights)
                }
                return
            }
            if code == 0x1B {
                constNodes++
                let header = blob.ReadSignatureHeader()
                if header.IsGeneric {
                    let _ = blob.ReadCompressedInteger()
                }
                let paramCount = blob.ReadCompressedInteger()
                AccumulateGenericArgFormula(reader, ref blob, depth + 1, ref constNodes, ref varWeights)
                for var i = 0; i < paramCount; i++ {
                    let peek = blob.ReadByte()
                    if peek != 0x41 {
                        blob.Offset = blob.Offset - 1
                    }
                    AccumulateGenericArgFormula(reader, ref blob, depth + 1, ref constNodes, ref varWeights)
                }
                return
            }
            if code == 0x1F || code == 0x20 {
                let _ = blob.ReadTypeHandle()
                AccumulateGenericArgFormula(reader, ref blob, depth + 1, ref constNodes, ref varWeights)
                return
            }
            constNodes++
        }

        private func SpellTypeDefinition(reader MetadataReader, handle TypeDefinitionHandle) string {
            let parts = List[string]()
            var current = handle
            for var depth = 0; depth < MaxFixedArrayNestingDepth; depth++ {
                let td = reader.GetTypeDefinition(current)
                let declaring = td.GetDeclaringType()
                if declaring.IsNil {
                    var fullName = MetadataTypeNameReader.QualifyEscaped(
                        reader.GetString(td.Namespace),
                        reader.GetString(td.Name)
                    )
                    for var i = parts.Count - 1; i >= 0; i-- {
                        fullName = fullName + "+" + parts[i]
                    }
                    return fullName
                }
                parts.Add(MetadataTypeNameReader.Escape(reader.GetString(td.Name)))
                current = declaring
            }
            throw BadImageFormatException("fixed-array type hierarchy exceeds the metadata complexity limit")
        }

        private func TryReadInheritanceTarget(reader MetadataReader, handle EntityHandle)(
            TargetAssembly AssemblyIdentity?,
            TargetFullName string,
            TargetTopLevelName string,
            GenericArgs List[GenericArgSubstitutionFormula]?
        )? {
            var current = handle
            var genericArgs List[GenericArgSubstitutionFormula]? = nil
            for var step = 0; step < MaxFixedArraySignatureDepth; step++ {
                if current.IsNil {
                    return nil
                }
                if current.Kind == HandleKind.TypeDefinition {
                    let fullName = SpellTypeDefinition(reader, cast[TypeDefinitionHandle](current))
                    return (nil, fullName, fullName, genericArgs)
                }
                if current.Kind == HandleKind.TypeReference {
                    let parts = List[string]()
                    var refHandle = cast[TypeReferenceHandle](current)
                    var resScope = default(EntityHandle)
                    var topLevelName = ""
                    for var depth = 0; depth < MaxFixedArrayNestingDepth; depth++ {
                        let tr = reader.GetTypeReference(refHandle)
                        resScope = tr.ResolutionScope
                        if resScope.Kind == HandleKind.TypeReference {
                            parts.Add(MetadataTypeNameReader.Escape(reader.GetString(tr.Name)))
                            refHandle = cast[TypeReferenceHandle](resScope)
                            continue
                        }
                        topLevelName = MetadataTypeNameReader.QualifyEscaped(
                            reader.GetString(tr.Namespace),
                            reader.GetString(tr.Name)
                        )
                        break
                    }
                    var fullName = topLevelName
                    for var i = parts.Count - 1; i >= 0; i-- {
                        fullName = fullName + "+" + parts[i]
                    }
                    if resScope.Kind == HandleKind.AssemblyReference {
                        let asmId = AssemblyIdentity.FromReference(
                            reader.GetAssemblyReference(cast[AssemblyReferenceHandle](resScope))
                        )
                        return (asmId, fullName, topLevelName, genericArgs)
                    }
                    if resScope.Kind == HandleKind.ModuleDefinition || resScope.IsNil {
                        return (nil, fullName, topLevelName, genericArgs)
                    }
                    return nil
                }
                if current.Kind == HandleKind.TypeSpecification {
                    var blob = reader.GetBlobReader(
                        reader.GetTypeSpecification(cast[TypeSpecificationHandle](current)).Signature
                    )
                    if blob.RemainingBytes <= 0 {
                        return nil
                    }
                    var code = blob.ReadByte()
                    while (code == 0x1F || code == 0x20) && blob.RemainingBytes > 0 {
                        let _ = blob.ReadTypeHandle()
                        if blob.RemainingBytes <= 0 {
                            return nil
                        }
                        code = blob.ReadByte()
                    }
                    if code == 0x15 {
                        if blob.RemainingBytes <= 0 {
                            return nil
                        }
                        let _ = blob.ReadByte()
                        let nextTarget = blob.ReadTypeHandle()
                        let argCount = blob.ReadCompressedInteger()
                        if genericArgs == nil && argCount > 0 {
                            let formulas = List[GenericArgSubstitutionFormula](argCount)
                            for var i = 0; i < argCount; i++ {
                                formulas.Add(ReadGenericArgFormula(reader, ref blob))
                            }
                            genericArgs = formulas
                        }
                        current = nextTarget
                        continue
                    }
                    if code == 0x11 || code == 0x12 {
                        current = blob.ReadTypeHandle()
                        continue
                    }
                    return nil
                }
                return nil
            }
            return nil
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
                    SignatureBlobValidator(reader).ValidateAll()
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
                        let fullName = SpellTypeDefinition(reader, handle)
                        meta.DefinedFullNames.Add(fullName)
                        let gpCount = definition.GetGenericParameters().Count
                        if gpCount > 0 {
                            meta.DefinedGenericArities[fullName] = gpCount
                        }
                        var edges List[
                            (
                                TargetAssembly AssemblyIdentity?,
                                TargetFullName string,
                                TargetTopLevelName string,
                                GenericArgs List[GenericArgSubstitutionFormula]?
                            )
                        ]? = nil
                        if !definition.BaseType.IsNil {
                            if TryReadInheritanceTarget(reader, definition.BaseType) is {} baseTarget {
                                edges = List[
                                    (
                                        TargetAssembly AssemblyIdentity?,
                                        TargetFullName string,
                                        TargetTopLevelName string,
                                        GenericArgs List[GenericArgSubstitutionFormula]?
                                    )
                                ]()
                                edges.Add(baseTarget)
                            }
                        }
                        for ifaceHandle in definition.GetInterfaceImplementations() {
                            if TryReadInheritanceTarget(
                                reader,
                                reader.GetInterfaceImplementation(ifaceHandle).Interface
                            ) is {} ifaceTarget {
                                if edges == nil {
                                    edges = List[
                                        (
                                            TargetAssembly AssemblyIdentity?,
                                            TargetFullName string,
                                            TargetTopLevelName string,
                                            GenericArgs List[GenericArgSubstitutionFormula]?
                                        )
                                    ]()
                                }
                                edges.Add(ifaceTarget)
                            }
                        }
                        if edges != nil {
                            if meta.InheritanceEdges.TryGetValue(fullName, out var existingEdges) {
                                existingEdges.AddRange(edges)
                            } else {
                                meta.InheritanceEdges[fullName] = edges
                                meta.InheritanceTypeNames.Add(fullName)
                            }
                        }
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
                let flags = Convert.ToBase64String(
                    NullableFlagsBuilder.BuildBounded(signature, MaxFixedArraySignatureNodes).ToArray()
                )
                if !seen.Add((type, flags)) {
                    continue
                }
                if seen.Count > MaxFixedArraySignatureNodes {
                    throw InvalidDataException(
                        "fixed-array relationship hierarchy exceeds the metadata complexity limit"
                    )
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
