// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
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
        let registry = $scope.GetStructuralAdapterRegistry()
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
                ValidateFixedArraySignatures(assembly, references, abi, parsedTargets, resolvedClosureTargets)
            } catch (error Exception) when error is InvalidDataException ||
                error is TypeLoadException ||
                error is ReflectionTypeLoadException ||
                error is IOException ||
                error is UnauthorizedAccessException ||
                error is BadImageFormatException ||
                error is CustomAttributeFormatException ||
                error is ArgumentException {
                registry.HasFixedArrayValidationFailure = true
                Diagnostics.ReportFixedArrayContract(location, assembly.FullName + ": " + error.Message)
            }
        }
    }

    private class GenericArgTemplate {
        internal let VarIndex int32
        internal let Tag string
        internal let TypeTarget(
            OriginKey string,
            TargetAssembly AssemblyIdentity?,
            TargetFullName string,
            TargetTopLevelName string
        )?
        internal let Children List[GenericArgTemplate]?
        internal let HasFreeTypeParameters bool

        internal init(
            varIndex int32,
            tag string,
            children List[GenericArgTemplate]?,
            typeTarget(
                OriginKey string,
                TargetAssembly AssemblyIdentity?,
                TargetFullName string,
                TargetTopLevelName string
            )? = nil
        ) {
            VarIndex = varIndex
            Tag = tag
            TypeTarget = typeTarget
            Children = children
            var hasFree = varIndex >= 0
            if !hasFree && children != nil {
                for child in children {
                    if child.HasFreeTypeParameters {
                        hasFree = true
                        break
                    }
                }
            }
            HasFreeTypeParameters = hasFree
        }
    }

    private class ConstructedIdentityInterner {
        private let references ReferenceResolver
        private let primitiveDefiningKeys Dictionary[string, string?] = Dictionary[string, string?](
            StringComparer.Ordinal
        )
        private let groundCache Dictionary[GenericArgTemplate, int32] = Dictionary[GenericArgTemplate, int32](
            ReferenceEqualityComparer.Instance
        )
        private let table Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
        private let sizes List[int32] = List[int32]()
        private let heights List[int32] = List[int32]()

        internal init(references ReferenceResolver) {
            this.references = references
        }

        internal func FormatQualifiedTag(prefix string, ownerPart string, typePart string) string ->
        prefix + ownerPart.Length.ToString() + ":" + ownerPart + ":" + typePart

        internal func Intern(tag string, childIds []int32, nodeSize int32, nodeHeight int32) int32 {
            if nodeHeight > MaxFixedArraySignatureDepth {
                throw BadImageFormatException("fixed-array generic inheritance exceeds the metadata complexity limit")
            }
            let key = if childIds.Length == 0 {
                tag
            } else {
                let sb = System.Text.StringBuilder(tag)
                sb.Append('[')
                for var i = 0; i < childIds.Length; i++ {
                    if i > 0 {
                        sb.Append(',')
                    }
                    sb.Append(childIds[i])
                }
                sb.Append(']')
                sb.ToString()
            }
            if table.TryGetValue(key, out var existing) {
                return existing
            }
            let id = sizes.Count
            sizes.Add(nodeSize)
            heights.Add(nodeHeight)
            table[key] = id
            return id
        }

        internal func GetSize(id int32) int32 -> sizes[id]

        internal func GetHeight(id int32) int32 -> heights[id]

        internal func Instantiate(
            template GenericArgTemplate,
            env []int32,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ],
            ref remainingClosureSteps int32
        ) int32 {
            remainingClosureSteps--
            if remainingClosureSteps <= 0 {
                throw BadImageFormatException("fixed-array inheritance hierarchy exceeds the metadata complexity limit")
            }
            if !template.HasFreeTypeParameters && groundCache.TryGetValue(template, out var cachedGroundId) {
                return cachedGroundId
            }
            if template.VarIndex >= 0 {
                return if template.VarIndex < env.Length {
                    env[template.VarIndex]
                } else {
                    Intern("RV:" + template.VarIndex.ToString(), Array.Empty[int32](), 1, 1)
                }
            }
            let resolvedTag = if template.TypeTarget is {} target {
                let resolvedKey = ResolveInheritanceTargetAssembly(
                    target.OriginKey,
                    target.TargetAssembly,
                    target.TargetTopLevelName,
                    target.TargetFullName,
                    parsedTargets,
                    resolvedClosureTargets
                )
                let primitiveTag = if template.Children == nil {
                    TryCanonicalizeCorePrimitiveTag(target.TargetFullName, resolvedKey)
                } else {
                    nil
                }
                if primitiveTag != nil {
                    primitiveTag
                } else if resolvedKey != nil {
                    FormatQualifiedTag("T:", resolvedKey, target.TargetFullName)
                } else {
                    template.Tag
                }
            } else {
                template.Tag
            }
            if template.Children is not{} children || children.Count == 0 {
                let leafId = Intern(resolvedTag, Array.Empty[int32](), 1, 1)
                if !template.HasFreeTypeParameters {
                    groundCache[template] = leafId
                }
                return leafId
            }
            let childIds = [children.Count]int32
            var size int64 = 1
            var maxChildHeight = 0
            for var i = 0; i < children.Count; i++ {
                let childId = Instantiate(
                    children[i],
                    env,
                    parsedTargets,
                    resolvedClosureTargets,
                    ref remainingClosureSteps
                )
                childIds[i] = childId
                size += int64(sizes[childId])
                let childHeight = heights[childId]
                if childHeight > maxChildHeight {
                    maxChildHeight = childHeight
                }
                if size > MaxFixedArraySignatureNodes || maxChildHeight + 1 > MaxFixedArraySignatureDepth {
                    throw BadImageFormatException(
                        "fixed-array generic inheritance exceeds the metadata complexity limit"
                    )
                }
            }
            let internedId = Intern(resolvedTag, childIds, int32(size), maxChildHeight + 1)
            if !template.HasFreeTypeParameters {
                groundCache[template] = internedId
            }
            return internedId
        }

        private func TryCanonicalizeCorePrimitiveTag(fullName string, resolvedKey string?) string? {
            if resolvedKey == nil {
                return nil
            }
            var primitiveTag string? = nil
            switch fullName {
                case "System.Void" {
                    primitiveTag = "P:1"
                }
                case "System.Boolean" {
                    primitiveTag = "P:2"
                }
                case "System.Char" {
                    primitiveTag = "P:3"
                }
                case "System.SByte" {
                    primitiveTag = "P:4"
                }
                case "System.Byte" {
                    primitiveTag = "P:5"
                }
                case "System.Int16" {
                    primitiveTag = "P:6"
                }
                case "System.UInt16" {
                    primitiveTag = "P:7"
                }
                case "System.Int32" {
                    primitiveTag = "P:8"
                }
                case "System.UInt32" {
                    primitiveTag = "P:9"
                }
                case "System.Int64" {
                    primitiveTag = "P:10"
                }
                case "System.UInt64" {
                    primitiveTag = "P:11"
                }
                case "System.Single" {
                    primitiveTag = "P:12"
                }
                case "System.Double" {
                    primitiveTag = "P:13"
                }
                case "System.String" {
                    primitiveTag = "P:14"
                }
                case "System.TypedReference" {
                    primitiveTag = "P:22"
                }
                case "System.IntPtr" {
                    primitiveTag = "P:24"
                }
                case "System.UIntPtr" {
                    primitiveTag = "P:25"
                }
                case "System.Object" {
                    primitiveTag = "P:28"
                }
                default {
                    return nil
                }
            }
            if !primitiveDefiningKeys.TryGetValue(fullName, out var primitiveDefiningKey) {
                primitiveDefiningKey = references.GetPrimitiveDefiningAssemblyIdentityKey(fullName)
                primitiveDefiningKeys[fullName] = primitiveDefiningKey
            }
            if primitiveDefiningKey == nil || !string.Equals(
                resolvedKey,
                primitiveDefiningKey,
                StringComparison.OrdinalIgnoreCase
            ) {
                return nil
            }
            return primitiveTag
        }
    }

    private class ParsedForwarderTargetMetadata {
        internal var AssemblyIdentity AssemblyIdentity?
        internal let TopLevelDefinitions Dictionary[string, TypeDefinitionHandle] = Dictionary[
            string,
            TypeDefinitionHandle
        ](StringComparer.Ordinal)
        internal let DefinedFullNames HashSet[string] = HashSet[string](StringComparer.Ordinal)
        internal let DefinedGenericArities Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
        internal let EnumUnderlyingCodes Dictionary[string, uint8] = Dictionary[string, uint8](StringComparer.Ordinal)
        internal let InheritanceTypeNames List[string] = List[string]()
        internal let InheritanceEdges Dictionary[
            string,
            List[
                (
                    TargetAssembly AssemblyIdentity?,
                    TargetFullName string,
                    TargetTopLevelName string,
                    GenericArgs List[GenericArgTemplate]?
                )
            ]
        ] = Dictionary[
            string,
            List[
                (
                    TargetAssembly AssemblyIdentity?,
                    TargetFullName string,
                    TargetTopLevelName string,
                    GenericArgs List[GenericArgTemplate]?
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
        private let methodDefCount int32
        private let memberRefCount int32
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
            this.methodDefCount = reader.GetTableRowCount(TableIndex.MethodDef)
            this.memberRefCount = reader.GetTableRowCount(TableIndex.MemberRef)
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
                if paramCount < 0 || paramCount > blob.RemainingBytes || paramCount > MaxFixedArraySignatureNodes {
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
                ValidateCustomAttributeConstructorSignature(ca.Constructor)
                if !FixedArrayAbi.TryReadCustomAttributeTypeName(
                    reader,
                    ca.Constructor,
                    out var attrNs,
                    out var attrName,
                    out var sigHandle
                ) {
                    continue
                }
                if attrNs == "System.Runtime.CompilerServices" && attrName == "NullableAttribute" {
                    ValidateNullableAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Runtime.CompilerServices" && attrName == "NullableContextAttribute" {
                    ValidateNullableContextAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Runtime.CompilerServices" && attrName == "TupleElementNamesAttribute" {
                    ValidateTupleElementNamesAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Runtime.CompilerServices" && attrName == "DecimalConstantAttribute" {
                    ValidateDecimalConstantAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Runtime.CompilerServices" && attrName == "DateTimeConstantAttribute" {
                    ValidateDateTimeConstantAttribute(sigHandle, ca.Value)
                } else if attrNs == "System.Reflection" && attrName == "AssemblyMetadataAttribute" {
                    ValidateAssemblyMetadataAttribute(sigHandle, ca.Value)
                }
            }
        }

        private func ValidateCustomAttributeConstructorSignature(ctorHandle EntityHandle) {
            if ctorHandle.IsNil {
                throw BadImageFormatException("nil custom attribute constructor handle")
            }
            let row = MetadataTokens.GetRowNumber(ctorHandle)
            if ctorHandle.Kind == HandleKind.MethodDefinition {
                if row <= 0 || row > methodDefCount {
                    throw BadImageFormatException("out-of-range MethodDef custom attribute constructor")
                }
                return
            }
            if ctorHandle.Kind == HandleKind.MemberReference {
                if row <= 0 || row > memberRefCount {
                    throw BadImageFormatException("out-of-range MemberRef custom attribute constructor")
                }
                let mr = reader.GetMemberReference(cast[MemberReferenceHandle](ctorHandle))
                if !mr.Parent.IsNil &&
                    (
                        mr.Parent.Kind == HandleKind.TypeDefinition ||
                            mr.Parent.Kind == HandleKind.TypeReference ||
                            mr.Parent.Kind == HandleKind.TypeSpecification
                    ) {
                    ValidateEntityHandle(mr.Parent, 0)
                }
                var blob = reader.GetBlobReader(mr.Signature)
                ValidateMethodSignature(ref blob, 0)
                return
            }
            throw BadImageFormatException("unexpected custom attribute constructor handle kind")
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

        private func ValidateDecimalConstantAttribute(sigHandle BlobHandle, valueHandle BlobHandle) {
            let paramCount = ReadAttributeCtorParamCount(sigHandle, out var sigBlob)
            if paramCount != 5 || sigBlob.RemainingBytes != 5 {
                throw BadImageFormatException("invalid DecimalConstantAttribute constructor signature")
            }
            let p0 = sigBlob.ReadByte()
            let p1 = sigBlob.ReadByte()
            let p2 = sigBlob.ReadByte()
            let p3 = sigBlob.ReadByte()
            let p4 = sigBlob.ReadByte()
            let isUnsigned = p0 == 0x05 && p1 == 0x05 && p2 == 0x09 && p3 == 0x09 && p4 == 0x09
            let isSigned = p0 == 0x05 && p1 == 0x05 && p2 == 0x08 && p3 == 0x08 && p4 == 0x08
            if !isUnsigned && !isSigned {
                throw BadImageFormatException("unsupported DecimalConstantAttribute constructor parameter types")
            }
            ReadCustomAttributeProlog(valueHandle, out var valBlob)
            if valBlob.RemainingBytes < 14 {
                throw BadImageFormatException("truncated DecimalConstantAttribute payload")
            }
            valBlob.Offset = valBlob.Offset + 14
            RequireNoNamedArgs(ref valBlob)
        }

        private func ValidateDateTimeConstantAttribute(sigHandle BlobHandle, valueHandle BlobHandle) {
            let paramCount = ReadAttributeCtorParamCount(sigHandle, out var sigBlob)
            if paramCount != 1 || sigBlob.RemainingBytes != 1 || sigBlob.ReadByte() != 0x0A {
                throw BadImageFormatException("invalid DateTimeConstantAttribute constructor signature")
            }
            ReadCustomAttributeProlog(valueHandle, out var valBlob)
            if valBlob.RemainingBytes < 8 {
                throw BadImageFormatException("truncated DateTimeConstantAttribute payload")
            }
            valBlob.Offset = valBlob.Offset + 8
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

        internal func ValidateEntityHandle(handle EntityHandle, depth int32)(Height int32, Nodes int32) {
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
            if paramCount < 0 || paramCount > blob.RemainingBytes || paramCount > MaxFixedArraySignatureNodes {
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

        internal func ValidateType(ref blob BlobReader, depth int32)(Height int32, Nodes int32) {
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
                let rank = blob.ReadCompressedInteger()
                if rank < 1 || rank > 32 {
                    throw BadImageFormatException("invalid array rank in signature")
                }
                let numSizes = blob.ReadCompressedInteger()
                if numSizes < 0 || numSizes > rank || numSizes > blob.RemainingBytes {
                    throw BadImageFormatException("invalid array sizes count in signature")
                }
                for var i = 0; i < numSizes; i++ {
                    let _ = blob.ReadCompressedInteger()
                }
                let numLoBounds = blob.ReadCompressedInteger()
                if numLoBounds < 0 || numLoBounds > rank || numLoBounds > blob.RemainingBytes {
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

    private class CustomAttributePayloadValidator {
        private let reader MetadataReader
        private let sigValidator SignatureBlobValidator
        private let origin Assembly
        private let originKey string
        private let parsedTargets Dictionary[string, ParsedForwarderTargetMetadata]
        private let resolvedClosureTargets Dictionary[
            (OriginKey string, Target AssemblyIdentity),
            ReferenceResolver.ResolvedForwarderTarget?
        ]
        private let references ReferenceResolver
        private let pending Queue[(Origin Assembly, Key string, Metadata ReferenceResolver.AssemblyMetadataImage)]
        private let validatedClosureKeys HashSet[string]
        private let inFlightKeys HashSet[string]
        private var remainingAttributeElements int32 = 262144

        internal init(
            reader MetadataReader,
            origin Assembly,
            originKey string,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ],
            references ReferenceResolver,
            pending Queue[(Origin Assembly, Key string, Metadata ReferenceResolver.AssemblyMetadataImage)],
            validatedClosureKeys HashSet[string],
            inFlightKeys HashSet[string]
        ) {
            this.reader = reader
            this.sigValidator = SignatureBlobValidator(reader)
            this.origin = origin
            this.originKey = originKey
            this.parsedTargets = parsedTargets
            this.resolvedClosureTargets = resolvedClosureTargets
            this.references = references
            this.pending = pending
            this.validatedClosureKeys = validatedClosureKeys
            this.inFlightKeys = inFlightKeys
        }

        internal func ValidateAll() {
            for handle in reader.CustomAttributes {
                let ca = reader.GetCustomAttribute(handle)
                if ca.Value.IsNil {
                    continue
                }
                if FixedArrayAbi.TryReadCustomAttributeTypeName(
                    reader,
                    ca.Constructor,
                    out var attrNs,
                    out var attrName,
                    out _
                ) {
                    if (
                        attrNs == "System.Runtime.CompilerServices" &&
                            (
                                attrName == "NullableAttribute" ||
                                    attrName == "NullableContextAttribute" ||
                                    attrName == "TupleElementNamesAttribute" ||
                                    attrName == "DecimalConstantAttribute" ||
                                    attrName == "DateTimeConstantAttribute"
                            )
                    ) ||
                        (attrNs == "System.Reflection" && attrName == "AssemblyMetadataAttribute") {
                        continue
                    }
                }
                var sigHandle = default(BlobHandle)
                var parentHandle = default(EntityHandle)
                if ca.Constructor.Kind == HandleKind.MethodDefinition {
                    let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](ca.Constructor))
                    sigHandle = md.Signature
                    parentHandle = md.GetDeclaringType()
                } else if ca.Constructor.Kind == HandleKind.MemberReference {
                    let mr = reader.GetMemberReference(cast[MemberReferenceHandle](ca.Constructor))
                    sigHandle = mr.Signature
                    parentHandle = mr.Parent
                } else {
                    continue
                }
                ValidateGeneralCustomAttribute(parentHandle, sigHandle, ca.Value)
            }
        }

        private func TryGetPrimitiveByteWidth(code uint8) int32 {
            switch code {
                case 0x02, 0x04, 0x05 {
                    return 1
                }
                case 0x03, 0x06, 0x07 {
                    return 2
                }
                case 0x08, 0x09, 0x0C {
                    return 4
                }
                case 0x0A, 0x0B, 0x0D {
                    return 8
                }
                default {
                    return -1
                }
            }
        }

        private func TryReadGenericParentTypeArgs(parentHandle EntityHandle) List[
            (Valid bool, Unresolvable bool, Kind uint8, ElemKind uint8)
        ]? {
            if parentHandle.Kind != HandleKind.TypeSpecification {
                return nil
            }
            let _ = sigValidator.ValidateEntityHandle(parentHandle, 0)
            var blob = reader.GetBlobReader(
                reader.GetTypeSpecification(cast[TypeSpecificationHandle](parentHandle)).Signature
            )
            if blob.RemainingBytes <= 0 {
                return nil
            }
            var code = blob.ReadByte()
            var modSteps = 0
            while (code == 0x1F || code == 0x20) && blob.RemainingBytes > 0 {
                modSteps++
                if modSteps > MaxFixedArraySignatureDepth {
                    throw BadImageFormatException("custom attribute parent signature exceeds complexity limit")
                }
                let _ = blob.ReadTypeHandle()
                if blob.RemainingBytes <= 0 {
                    return nil
                }
                code = blob.ReadByte()
            }
            if code != 0x15 || blob.RemainingBytes <= 0 {
                return nil
            }
            let _ = blob.ReadByte()
            let _ = blob.ReadTypeHandle()
            let argCount = blob.ReadCompressedInteger()
            if argCount <= 0 || argCount > blob.RemainingBytes || argCount > MaxFixedArraySignatureNodes {
                throw BadImageFormatException("invalid generic custom attribute argument count")
            }
            let args = List[(Valid bool, Unresolvable bool, Kind uint8, ElemKind uint8)](argCount)
            var totalNodes = 1
            for var i = 0; i < argCount; i++ {
                let startOffset = blob.Offset
                let metrics = sigValidator.ValidateType(ref blob, 1)
                totalNodes += metrics.Nodes
                if totalNodes > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("generic custom attribute parent signature exceeds complexity limit")
                }
                let endOffset = blob.Offset
                var argBlob = blob
                argBlob.Offset = startOffset
                if TryReadParamKind(ref argBlob, true, nil, out var kind, out var elemKind, out var argUnresolvable) &&
                    argBlob.Offset == endOffset {
                    args.Add((true, false, kind, elemKind))
                } else {
                    args.Add((false, argUnresolvable, uint8(0), uint8(0)))
                }
            }
            if blob.RemainingBytes != 0 {
                throw BadImageFormatException("trailing bytes in generic custom attribute parent signature")
            }
            return args
        }

        private func TryResolveEnumHandle(
            handle EntityHandle,
            allowGenericInst bool,
            out underlyingCode uint8,
            out unresolvable bool
        ) bool {
            underlyingCode = 0
            unresolvable = false
            var current = handle
            var canUnwrapGenericInst = allowGenericInst
            for var step = 0; step < MaxFixedArraySignatureDepth; step++ {
                if current.Kind != HandleKind.TypeSpecification {
                    break
                }
                let _ = sigValidator.ValidateEntityHandle(current, 0)
                var tsBlob = reader.GetBlobReader(
                    reader.GetTypeSpecification(cast[TypeSpecificationHandle](current)).Signature
                )
                if tsBlob.RemainingBytes <= 0 {
                    return false
                }
                var code = tsBlob.ReadByte()
                var modSteps = 0
                while (code == 0x1F || code == 0x20) && tsBlob.RemainingBytes > 0 {
                    modSteps++
                    if modSteps > MaxFixedArraySignatureDepth {
                        throw BadImageFormatException("custom attribute enum TypeSpec exceeds complexity limit")
                    }
                    let _ = tsBlob.ReadTypeHandle()
                    if tsBlob.RemainingBytes <= 0 {
                        return false
                    }
                    code = tsBlob.ReadByte()
                }
                if code == 0x11 {
                    current = tsBlob.ReadTypeHandle()
                    if tsBlob.RemainingBytes != 0 {
                        return false
                    }
                    continue
                }
                if code == 0x15 && canUnwrapGenericInst {
                    if tsBlob.RemainingBytes <= 0 || tsBlob.ReadByte() != 0x11 {
                        return false
                    }
                    current = tsBlob.ReadTypeHandle()
                    if tsBlob.RemainingBytes <= 0 {
                        return false
                    }
                    let argCount = tsBlob.ReadCompressedInteger()
                    if argCount <= 0 || argCount > tsBlob.RemainingBytes || argCount > MaxFixedArraySignatureNodes {
                        throw BadImageFormatException("invalid generic enum argument count in TypeSpec")
                    }
                    var totalNodes = 1
                    for var i = 0; i < argCount; i++ {
                        let arg = sigValidator.ValidateType(ref tsBlob, 1)
                        totalNodes += arg.Nodes
                        if totalNodes > MaxFixedArraySignatureNodes {
                            throw BadImageFormatException("generic enum TypeSpec exceeds complexity limit")
                        }
                    }
                    if tsBlob.RemainingBytes != 0 {
                        return false
                    }
                    canUnwrapGenericInst = false
                    continue
                }
                return false
            }
            if current.Kind == HandleKind.TypeSpecification {
                throw BadImageFormatException("custom attribute enum TypeSpec exceeds nesting depth limit")
            }
            if TryReadTypeHandleTarget(reader, originKey, current) is not{} target {
                return false
            }
            let resolvedKey = ResolveInheritanceTargetAssembly(
                target.OriginKey,
                target.TargetAssembly,
                target.TargetTopLevelName,
                target.TargetFullName,
                parsedTargets,
                resolvedClosureTargets
            )
            if resolvedKey == nil || !parsedTargets.TryGetValue(resolvedKey, out var targetMeta) {
                unresolvable = true
                return false
            }
            if targetMeta.EnumUnderlyingCodes.TryGetValue(target.TargetFullName, out underlyingCode) {
                return true
            }
            return false
        }

        private func TryResolveEnumByName(enumTypeName string, out underlyingCode uint8, out unresolvable bool) bool {
            underlyingCode = 0
            unresolvable = false
            let rootName = ParseAndValidateSerializedTypeName(enumTypeName)
            if rootName.IsArray || rootName.IsPointer || rootName.IsByRef {
                return false
            }
            let defName = if rootName.IsConstructedGenericType {
                rootName.GetGenericTypeDefinition()
            } else {
                rootName
            }
            if defName.IsArray || defName.IsPointer || defName.IsByRef || defName.IsConstructedGenericType {
                return false
            }
            var top = defName
            var nestingDepth = 0
            while top.IsNested {
                nestingDepth++
                if nestingDepth >= MaxFixedArrayNestingDepth {
                    throw BadImageFormatException("serialized enum nesting exceeds metadata complexity limit")
                }
                top = top.DeclaringType
            }
            if !top.IsSimple {
                return false
            }
            let typeName = defName.FullName
            let topLevelName = top.FullName
            let asmInfo = rootName.AssemblyName ?? defName.AssemblyName
            var resolvedKey string? = nil
            if asmInfo == nil || string.IsNullOrEmpty(asmInfo.Name) {
                resolvedKey = ResolveInheritanceTargetAssembly(
                    originKey,
                    nil,
                    topLevelName,
                    typeName,
                    parsedTargets,
                    resolvedClosureTargets
                )
                if resolvedKey == nil {
                    let coreKey = references.GetPrimitiveDefiningAssemblyIdentityKey("System.Enum")
                    if coreKey != nil && parsedTargets.TryGetValue(coreKey, out var coreMeta) &&
                        coreMeta.DefinedFullNames.Contains(typeName) {
                        resolvedKey = coreKey
                    }
                }
            } else {
                let resolvedTarget = TryResolveSerializedClosureTarget(
                    origin,
                    originKey,
                    asmInfo,
                    references,
                    resolvedClosureTargets
                )
                if resolvedTarget != nil {
                    EnqueueIfUnvalidated(resolvedTarget)
                    let _ = ParseAssemblyMetadata(resolvedTarget.IdentityKey, resolvedTarget.Metadata, parsedTargets)
                    var current = resolvedTarget
                    for var hops = 0; hops <= MaxFixedArrayForwarderHops; hops++ {
                        let curKey = current.IdentityKey
                        if !parsedTargets.TryGetValue(curKey, out var curMeta) {
                            break
                        }
                        if curMeta.DefinedFullNames.Contains(typeName) {
                            resolvedKey = curKey
                            break
                        }
                        if curMeta.Forwarders.TryGetValue(topLevelName, out var nextAsm) {
                            let nextResolved = TryResolveCachedClosureTarget(
                                current.LoadedAssembly ?? origin,
                                curKey,
                                nextAsm,
                                references,
                                resolvedClosureTargets
                            )
                            if nextResolved == nil {
                                break
                            }
                            EnqueueIfUnvalidated(nextResolved)
                            let _ = ParseAssemblyMetadata(
                                nextResolved.IdentityKey,
                                nextResolved.Metadata,
                                parsedTargets
                            )
                            current = nextResolved
                            continue
                        }
                        break
                    }
                }
            }
            if resolvedKey == nil || !parsedTargets.TryGetValue(resolvedKey, out var defMeta) {
                unresolvable = true
                return false
            }
            if defMeta.EnumUnderlyingCodes.TryGetValue(typeName, out underlyingCode) {
                return true
            }
            return false
        }

        private func TryReadParamKind(
            ref sigBlob BlobReader,
            allowArray bool,
            genericTypeArgs List[(Valid bool, Unresolvable bool, Kind uint8, ElemKind uint8)]?,
            out paramKind uint8,
            out elemKind uint8,
            out unresolvable bool
        ) bool {
            paramKind = 0
            elemKind = 0
            unresolvable = false
            if sigBlob.RemainingBytes <= 0 {
                return false
            }
            var code = sigBlob.ReadByte()
            var modSteps = 0
            while (code == 0x1F || code == 0x20) && sigBlob.RemainingBytes > 0 {
                modSteps++
                if modSteps > MaxFixedArraySignatureDepth {
                    throw BadImageFormatException("custom attribute parameter signature exceeds complexity limit")
                }
                let _ = sigBlob.ReadTypeHandle()
                if sigBlob.RemainingBytes <= 0 {
                    return false
                }
                code = sigBlob.ReadByte()
            }
            if TryGetPrimitiveByteWidth(code) > 0 || code == 0x0E {
                paramKind = code
                return true
            }
            if code == 0x1C {
                paramKind = 0x51
                return true
            }
            if code == 0x12 {
                let h = sigBlob.ReadTypeHandle()
                if TryReadTypeHandleTarget(reader, originKey, h) is {} target {
                    if target.TargetFullName == "System.Type" {
                        paramKind = 0x50
                        return true
                    }
                    if target.TargetFullName == "System.Object" {
                        paramKind = 0x51
                        return true
                    }
                    if target.TargetFullName == "System.String" {
                        paramKind = 0x0E
                        return true
                    }
                }
                return false
            }
            if code == 0x11 {
                let h = sigBlob.ReadTypeHandle()
                if TryResolveEnumHandle(h, true, out var enumCode, out unresolvable) {
                    paramKind = enumCode
                    return true
                }
                return false
            }
            if code == 0x15 {
                if sigBlob.RemainingBytes <= 0 {
                    return false
                }
                let instKind = sigBlob.ReadByte()
                if instKind != 0x11 {
                    return false
                }
                let genHandle = sigBlob.ReadTypeHandle()
                if sigBlob.RemainingBytes <= 0 {
                    return false
                }
                let argCount = sigBlob.ReadCompressedInteger()
                if argCount <= 0 || argCount > sigBlob.RemainingBytes || argCount > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("invalid generic enum argument count in custom attribute signature")
                }
                var totalNodes = 1
                for var i = 0; i < argCount; i++ {
                    let arg = sigValidator.ValidateType(ref sigBlob, 1)
                    totalNodes += arg.Nodes
                    if totalNodes > MaxFixedArraySignatureNodes {
                        throw BadImageFormatException("generic enum signature exceeds complexity limit")
                    }
                }
                if TryResolveEnumHandle(genHandle, false, out var enumCode, out unresolvable) {
                    paramKind = enumCode
                    return true
                }
                return false
            }
            if code == 0x13 {
                let varIndex = sigBlob.ReadCompressedInteger()
                if genericTypeArgs != nil && varIndex >= 0 && varIndex < genericTypeArgs.Count {
                    let arg = genericTypeArgs[varIndex]
                    if !arg.Valid {
                        if arg.Unresolvable {
                            unresolvable = true
                        }
                        return false
                    }
                    if !allowArray && arg.Kind == 0x1D {
                        return false
                    }
                    paramKind = arg.Kind
                    elemKind = arg.ElemKind
                    return true
                }
                return false
            }
            if code == 0x1D {
                if !allowArray {
                    return false
                }
                if !TryReadParamKind(ref sigBlob, false, genericTypeArgs, out var innerKind, out _, out unresolvable) ||
                    innerKind == 0x1D {
                    return false
                }
                paramKind = 0x1D
                elemKind = innerKind
                return true
            }
            return false
        }

        private func ValidateGeneralCustomAttribute(
            parentHandle EntityHandle,
            sigHandle BlobHandle,
            valueHandle BlobHandle
        ) {
            var valBlob = reader.GetBlobReader(valueHandle)
            if valBlob.Length == 0 {
                return
            }
            var sigBlob = reader.GetBlobReader(sigHandle)
            let header = sigBlob.ReadSignatureHeader()
            if header.Kind != SignatureKind.Method || header.IsGeneric {
                throw BadImageFormatException("invalid custom attribute constructor signature")
            }
            let paramCount = sigBlob.ReadCompressedInteger()
            if paramCount < 0 || paramCount > sigBlob.RemainingBytes || paramCount > MaxFixedArraySignatureNodes {
                throw BadImageFormatException("invalid custom attribute constructor parameter count")
            }
            if sigBlob.RemainingBytes <= 0 || sigBlob.ReadByte() != 0x01 {
                throw BadImageFormatException("invalid custom attribute constructor return type")
            }
            let genericTypeArgs = TryReadGenericParentTypeArgs(parentHandle)
            let paramKinds = List[(Kind uint8, ElemKind uint8)](paramCount)
            for var i = 0; i < paramCount; i++ {
                if !TryReadParamKind(
                    ref sigBlob,
                    true,
                    genericTypeArgs,
                    out var kind,
                    out var elemKind,
                    out var paramUnresolvable
                ) {
                    if paramUnresolvable {
                        return
                    }
                    throw BadImageFormatException("unsupported custom attribute constructor parameter type")
                }
                paramKinds.Add((kind, elemKind))
            }
            if sigBlob.RemainingBytes != 0 {
                throw BadImageFormatException("trailing bytes in custom attribute constructor signature")
            }
            if valBlob.RemainingBytes < 2 || valBlob.ReadUInt16() != 1 {
                throw BadImageFormatException("invalid custom attribute prolog")
            }
            for (kind, elemKind) in paramKinds {
                if !ValidateValue(ref valBlob, kind, elemKind, 0) {
                    return
                }
            }
            if valBlob.RemainingBytes == 0 {
                return
            }
            if valBlob.RemainingBytes < 2 {
                throw BadImageFormatException("truncated custom attribute named argument count")
            }
            let numNamed = int32(valBlob.ReadUInt16())
            if numNamed > 1024 {
                throw BadImageFormatException("custom attribute named argument count exceeds metadata limits")
            }
            for var i = 0; i < numNamed; i++ {
                if valBlob.RemainingBytes < 2 {
                    throw BadImageFormatException("truncated custom attribute named argument")
                }
                let memberKind = valBlob.ReadByte()
                if memberKind != 0x53 && memberKind != 0x54 {
                    throw BadImageFormatException("invalid custom attribute named argument kind")
                }
                var fieldType = valBlob.ReadByte()
                var namedElem uint8 = 0
                if fieldType == 0x1D {
                    if valBlob.RemainingBytes <= 0 {
                        throw BadImageFormatException("truncated custom attribute named array element type")
                    }
                    namedElem = valBlob.ReadByte()
                    if namedElem == 0x55 {
                        let enumName = ReadSerString(ref valBlob)
                        if !TryResolveEnumByName(enumName, out namedElem, out var enumUnresolvable) {
                            if enumUnresolvable {
                                return
                            }
                            throw BadImageFormatException("invalid custom attribute named array enum type")
                        }
                    } else if namedElem == 0x1D ||
                        (
                            TryGetPrimitiveByteWidth(namedElem) < 0 &&
                                namedElem != 0x0E &&
                                namedElem != 0x50 &&
                                namedElem != 0x51
                        ) {
                        throw BadImageFormatException("invalid custom attribute named array element type")
                    }
                } else if fieldType == 0x55 {
                    let enumName = ReadSerString(ref valBlob)
                    if !TryResolveEnumByName(enumName, out fieldType, out var enumUnresolvable) {
                        if enumUnresolvable {
                            return
                        }
                        throw BadImageFormatException("invalid custom attribute named enum type")
                    }
                } else if TryGetPrimitiveByteWidth(fieldType) < 0 &&
                    fieldType != 0x0E &&
                    fieldType != 0x50 &&
                    fieldType != 0x51 {
                    throw BadImageFormatException("invalid custom attribute named argument type")
                }
                SkipSerString(ref valBlob)
                if !ValidateValue(ref valBlob, fieldType, namedElem, 0) {
                    return
                }
            }
        }

        private func ValidateValue(ref valBlob BlobReader, kind uint8, elemKind uint8, depth int32) bool {
            if depth >= 16 {
                throw BadImageFormatException("custom attribute payload exceeds nesting depth limit")
            }
            let width = TryGetPrimitiveByteWidth(kind)
            if width > 0 {
                if valBlob.RemainingBytes < width {
                    throw BadImageFormatException("truncated custom attribute primitive value")
                }
                valBlob.Offset = valBlob.Offset + width
                return true
            }
            if kind == 0x0E {
                SkipSerString(ref valBlob)
                return true
            }
            if kind == 0x50 {
                if ReadNullableSerString(ref valBlob) is {} serializedTypeName {
                    ValidateSerializedTypeName(serializedTypeName)
                }
                return true
            }
            if kind == 0x1C || kind == 0x51 {
                if valBlob.RemainingBytes <= 0 {
                    throw BadImageFormatException("truncated custom attribute boxed value tag")
                }
                let boxedTag = valBlob.ReadByte()
                if boxedTag == 0x1D {
                    if valBlob.RemainingBytes <= 0 {
                        throw BadImageFormatException("truncated custom attribute boxed array element type")
                    }
                    var boxedElem = valBlob.ReadByte()
                    if boxedElem == 0x55 {
                        let enumName = ReadSerString(ref valBlob)
                        if !TryResolveEnumByName(enumName, out boxedElem, out var enumUnresolvable) {
                            if enumUnresolvable {
                                return false
                            }
                            throw BadImageFormatException("invalid custom attribute boxed array enum type")
                        }
                    } else if boxedElem == 0x1D ||
                        (
                            TryGetPrimitiveByteWidth(boxedElem) < 0 &&
                                boxedElem != 0x0E &&
                                boxedElem != 0x50 &&
                                boxedElem != 0x51
                        ) {
                        throw BadImageFormatException("invalid custom attribute boxed array element type")
                    }
                    return ValidateValue(ref valBlob, 0x1D, boxedElem, depth + 1)
                }
                if boxedTag == 0x55 {
                    let enumName = ReadSerString(ref valBlob)
                    if !TryResolveEnumByName(enumName, out var enumCode, out var enumUnresolvable) {
                        if enumUnresolvable {
                            return false
                        }
                        throw BadImageFormatException("invalid custom attribute boxed enum type")
                    }
                    return ValidateValue(ref valBlob, enumCode, 0, depth + 1)
                }
                if TryGetPrimitiveByteWidth(boxedTag) < 0 && boxedTag != 0x0E && boxedTag != 0x50 {
                    throw BadImageFormatException("invalid custom attribute boxed value tag")
                }
                return ValidateValue(ref valBlob, boxedTag, 0, depth + 1)
            }
            if kind == 0x1D {
                if valBlob.RemainingBytes < 4 {
                    throw BadImageFormatException("truncated custom attribute array length")
                }
                let count = valBlob.ReadInt32()
                if count == -1 {
                    return true
                }
                if count < 0 || count > MaxFixedArraySignatureNodes {
                    throw BadImageFormatException("custom attribute array length exceeds metadata limits")
                }
                remainingAttributeElements -= count
                if remainingAttributeElements < 0 {
                    throw BadImageFormatException("custom attribute element budget exceeded")
                }
                let elemWidth = TryGetPrimitiveByteWidth(elemKind)
                if elemWidth > 0 {
                    let totalBytes = int64(count) * int64(elemWidth)
                    if totalBytes > int64(valBlob.RemainingBytes) {
                        throw BadImageFormatException("truncated custom attribute primitive array payload")
                    }
                    valBlob.Offset = valBlob.Offset + int32(totalBytes)
                    return true
                }
                for var i = 0; i < count; i++ {
                    if !ValidateValue(ref valBlob, elemKind, 0, depth + 1) {
                        return false
                    }
                }
                return true
            }
            throw BadImageFormatException("unsupported custom attribute value kind")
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

        private func EnqueueIfUnvalidated(resolved ReferenceResolver.ResolvedForwarderTarget) {
            if !validatedClosureKeys.Contains(resolved.IdentityKey) && !inFlightKeys.Contains(resolved.IdentityKey) {
                pending.Enqueue((resolved.LoadedAssembly ?? origin, resolved.IdentityKey, resolved.Metadata))
            }
        }

        private func ValidateSerializedTypeName(serializedTypeName string) {
            let _ = ParseAndValidateSerializedTypeName(serializedTypeName)
        }

        private func ParseAndValidateSerializedTypeName(serializedTypeName string) System.Reflection.Metadata.TypeName {
            let options = System.Reflection.Metadata.TypeNameParseOptions()
            options.MaxNodes = MaxFixedArraySignatureDepth
            if !System.Reflection.Metadata.TypeName.TryParse(serializedTypeName.AsSpan(), out var rootName, options) ||
                rootName == nil {
                throw BadImageFormatException("invalid serialized type name in custom attribute")
            }
            let stack = Stack[System.Reflection.Metadata.TypeName]()
            stack.Push(rootName)
            var visitedNodes = 0
            while stack.Count > 0 {
                visitedNodes++
                if visitedNodes > MaxFixedArraySignatureDepth {
                    throw BadImageFormatException("serialized type name exceeds metadata complexity limit")
                }
                let node = stack.Pop()
                if node.IsArray && !node.IsSZArray {
                    let rank = node.GetArrayRank()
                    if rank < 1 || rank > 32 {
                        throw BadImageFormatException("invalid serialized array rank in custom attribute")
                    }
                }
                if node.AssemblyName is {} asmInfo && !string.IsNullOrEmpty(asmInfo.Name) {
                    if TryResolveSerializedClosureTarget(
                        origin,
                        originKey,
                        asmInfo,
                        references,
                        resolvedClosureTargets
                    ) is {} resolved {
                        EnqueueIfUnvalidated(resolved)
                    }
                }
                if node.IsConstructedGenericType {
                    stack.Push(node.GetGenericTypeDefinition())
                    for arg in node.GetGenericArguments() {
                        stack.Push(arg)
                    }
                } else if node.IsArray || node.IsPointer || node.IsByRef {
                    stack.Push(node.GetElementType())
                } else if node.IsNested {
                    stack.Push(node.DeclaringType)
                }
            }
            return rootName
        }

        private func ReadNullableSerString(ref blob BlobReader) string? {
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("truncated custom attribute string")
            }
            let peek = blob.ReadByte()
            if peek == 0xFF {
                return nil
            }
            blob.Offset = blob.Offset - 1
            let len = blob.ReadCompressedInteger()
            if len < 0 || len > blob.RemainingBytes || len > MaxFixedArraySignatureNodes {
                throw BadImageFormatException("invalid custom attribute string length")
            }
            return blob.ReadUTF8(len)
        }

        private func ReadSerString(ref blob BlobReader) string {
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("truncated custom attribute string")
            }
            let peek = blob.ReadByte()
            if peek == 0xFF {
                throw BadImageFormatException("unexpected null custom attribute enum type name")
            }
            blob.Offset = blob.Offset - 1
            let len = blob.ReadCompressedInteger()
            if len < 0 || len > blob.RemainingBytes || len > MaxFixedArraySignatureNodes {
                throw BadImageFormatException("invalid custom attribute string length")
            }
            return blob.ReadUTF8(len)
        }
    }

    shared {
        private const MaxFixedArrayForwarderHops int32 = 32
        private const MaxFixedArrayNestingDepth int32 = 256
        private const MaxFixedArraySignatureDepth int32 = 256
        private const MaxFixedArraySignatureNodes int32 = 16384

        private func SameFrozenTargetBinding(
            existing ReferenceResolver.ResolvedForwarderTarget,
            candidate ReferenceResolver.ResolvedForwarderTarget
        ) bool {
            if !string.Equals(existing.IdentityKey, candidate.IdentityKey, StringComparison.OrdinalIgnoreCase) {
                return false
            }
            if !object.ReferenceEquals(existing.LoadedAssembly, candidate.LoadedAssembly) {
                return false
            }
            if existing.Metadata.IsRawMetadata == candidate.Metadata.IsRawMetadata {
                return existing.Metadata.Bytes.AsSpan().SequenceEqual(candidate.Metadata.Bytes.AsSpan())
            }
            return existing
                .Metadata
                .ExtractRawMetadataBytes()
                .AsSpan()
                .SequenceEqual(candidate.Metadata.ExtractRawMetadataBytes().AsSpan())
        }

        private func SerializedNameMatchesIdentity(
            asmInfo System.Reflection.Metadata.AssemblyNameInfo,
            identity AssemblyIdentity
        ) bool {
            if !string.Equals(asmInfo.Name, identity.Name, StringComparison.OrdinalIgnoreCase) {
                return false
            }
            if asmInfo.Version is {} expectedVersion && identity.Version < expectedVersion {
                return false
            }
            if asmInfo.CultureName is {} expectedCulture && !string.Equals(
                identity.CultureName,
                expectedCulture,
                StringComparison.OrdinalIgnoreCase
            ) {
                return false
            }
            if !asmInfo.PublicKeyOrToken.IsDefault {
                let parsedAsm = asmInfo.ToAssemblyName()
                let expectedPkt = parsedAsm.GetPublicKeyToken() ?? Array.Empty[uint8]()
                if !identity.PublicKeyToken.AsSpan().SequenceEqual(expectedPkt.AsSpan()) {
                    return false
                }
            }
            return true
        }

        private func TargetIdentityMatchesAssembly(
            requested AssemblyIdentity,
            candidate AssemblyIdentity
        ) bool -> string.Equals(requested.Name, candidate.Name, StringComparison.OrdinalIgnoreCase) &&
            candidate.Version >= requested.Version &&
            string.Equals(requested.CultureName, candidate.CultureName, StringComparison.OrdinalIgnoreCase) &&
            candidate.PublicKeyToken.AsSpan().SequenceEqual(requested.PublicKeyToken.AsSpan())

        private func TryResolveSerializedClosureTarget(
            origin Assembly,
            originKey string,
            asmInfo System.Reflection.Metadata.AssemblyNameInfo,
            references ReferenceResolver,
            resolvedCache Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) ReferenceResolver.ResolvedForwarderTarget? {
            let foundTarget = references.TryResolveSerializedAssemblyTarget(
                origin,
                asmInfo,
                out var found,
                out var resolvedFullIdentity,
                out var missingImage,
                out var identityRejected
            )
            if missingImage {
                throw InvalidDataException("fixed-array contract metadata image is unavailable")
            }
            if identityRejected {
                throw InvalidDataException(
                    "unresolved fixed-array assembly reference (incompatible assembly identity): " + asmInfo.Name
                )
            }
            var frozenMatch ReferenceResolver.ResolvedForwarderTarget? = nil
            if foundTarget && found != nil && resolvedFullIdentity != nil && resolvedCache.TryGetValue(
                (originKey, resolvedFullIdentity),
                out var exactExisting
            ) {
                if exactExisting == nil || !SameFrozenTargetBinding(exactExisting, found) {
                    throw InvalidDataException("fixed-array target assembly changed after preflight")
                }
                frozenMatch = exactExisting
            }
            for entry in resolvedCache {
                if !string.Equals(entry.Key.OriginKey, originKey, StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                let matchesAlias = SerializedNameMatchesIdentity(asmInfo, entry.Key.Target) ||
                    (entry.Value is {} val && SerializedNameMatchesIdentity(asmInfo, val.ManifestIdentity)) ||
                    (
                        foundTarget &&
                            found != nil &&
                            TargetIdentityMatchesAssembly(entry.Key.Target, found.ManifestIdentity)
                    )
                if !matchesAlias {
                    continue
                }
                if entry.Value is not{} existingEntry {
                    if foundTarget && found != nil {
                        throw InvalidDataException("fixed-array target assembly changed after preflight")
                    }
                    continue
                }
                if !foundTarget || found == nil || !SameFrozenTargetBinding(existingEntry, found) {
                    throw InvalidDataException("fixed-array target assembly changed after preflight")
                }
                frozenMatch ??= existingEntry
            }
            if frozenMatch != nil {
                if resolvedFullIdentity != nil {
                    resolvedCache.TryAdd((originKey, resolvedFullIdentity), frozenMatch)
                }
                return frozenMatch
            }
            if !foundTarget || found == nil {
                return nil
            }
            if resolvedFullIdentity != nil {
                resolvedCache.TryAdd((originKey, resolvedFullIdentity), found)
            }
            return found
        }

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
            let foundTarget = references.TryResolveForwarderTargetChecked(
                origin,
                targetIdentity,
                out var found,
                out var missingImage,
                out var identityRejected
            )
            if missingImage {
                throw InvalidDataException("fixed-array contract metadata image is unavailable")
            }
            if identityRejected {
                throw InvalidDataException(
                    "unresolved fixed-array assembly reference (incompatible assembly identity): " + targetIdentity.Name
                )
            }
            var frozenMatch ReferenceResolver.ResolvedForwarderTarget? = nil
            for entry in resolvedCache {
                if !string.Equals(entry.Key.OriginKey, originKey, StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                let matchesAlias = TargetIdentityMatchesAssembly(targetIdentity, entry.Key.Target) ||
                    (entry.Value is {} val && TargetIdentityMatchesAssembly(targetIdentity, val.ManifestIdentity)) ||
                    (
                        foundTarget &&
                            found != nil &&
                            TargetIdentityMatchesAssembly(entry.Key.Target, found.ManifestIdentity)
                    )
                if !matchesAlias {
                    continue
                }
                if entry.Value is not{} existingEntry {
                    if foundTarget && found != nil {
                        throw InvalidDataException("fixed-array target assembly changed after preflight")
                    }
                    continue
                }
                if !foundTarget || found == nil || !SameFrozenTargetBinding(existingEntry, found) {
                    throw InvalidDataException("fixed-array target assembly changed after preflight")
                }
                frozenMatch ??= existingEntry
            }
            let resolved = if frozenMatch != nil {
                frozenMatch
            } else if foundTarget {
                found
            } else {
                nil
            }
            resolvedCache.TryAdd(cacheKey, resolved)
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
            let inFlightImages = List[(Origin Assembly, Key string, Metadata ReferenceResolver.AssemblyMetadataImage)]()
            let pending = Queue[(Origin Assembly, Key string, Metadata ReferenceResolver.AssemblyMetadataImage)]()
            pending.Enqueue((root, rootKey, rootMetadata))
            var payloadIndex = 0
            while pending.Count > 0 {
                while pending.Count > 0 {
                    let (origin, key, metadata) = pending.Dequeue()
                    if validatedClosureKeys.Contains(key) || !inFlightKeys.Add(key) {
                        continue
                    }
                    inFlightOrder.Add(key)
                    inFlightImages.Add((origin, key, metadata))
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
                while payloadIndex < inFlightImages.Count {
                    let (origin, key, metadata) = inFlightImages[payloadIndex]
                    payloadIndex++
                    let _ = metadata.Read(
                        (reader MetadataReader) -> {
                            CustomAttributePayloadValidator(
                                reader,
                                origin,
                                key,
                                parsedTargets,
                                resolvedClosureTargets,
                                references,
                                pending,
                                validatedClosureKeys,
                                inFlightKeys
                            ).ValidateAll()
                            return true
                        }
                    )
                }
            }
            ValidateInheritanceClosure(inFlightOrder, parsedTargets, resolvedClosureTargets, references)
            validatedClosureKeys.UnionWith(inFlightKeys)
        }

        private func ValidateInheritanceClosure(
            assemblyOrder List[string],
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ],
            references ReferenceResolver
        ) {
            let validatedHeights = Dictionary[(AssemblyKey string, FullName string), int32]()
            let visiting = HashSet[(AssemblyKey string, FullName string)]()
            for assemblyKey in assemblyOrder {
                if !parsedTargets.TryGetValue(assemblyKey, out var meta) {
                    continue
                }
                for fullName in meta.InheritanceTypeNames {
                    let _ = ValidateTypeDefCyclesAndHeights(
                        assemblyKey,
                        fullName,
                        0,
                        parsedTargets,
                        resolvedClosureTargets,
                        validatedHeights,
                        visiting
                    )
                }
            }
            let interner = ConstructedIdentityInterner(references)
            var remainingClosureSteps = 2000000
            let distinctSeen = HashSet[int32]()
            let queue = Queue[(AssemblyKey string, FullName string, Env[]int32)]()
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
                    let rootEnv = if arity > 0 {
                        let arr = [arity]int32
                        for var i = 0; i < arity; i++ {
                            arr[i] = interner.Intern("RV:" + i.ToString(), Array.Empty[int32](), 1, 1)
                        }
                        arr
                    } else {
                        Array.Empty[int32]()
                    }
                    distinctSeen.Clear()
                    queue.Clear()
                    let rootId = interner.Intern(
                        interner.FormatQualifiedTag("K:", assemblyKey, fullName),
                        rootEnv,
                        1 + arity,
                        if arity > 0 {
                            2
                        } else {
                            1
                        }
                    )
                    distinctSeen.Add(rootId)
                    queue.Enqueue((assemblyKey, fullName, rootEnv))
                    var remainingRootSteps = 65536
                    while queue.Count > 0 {
                        let (curKey, curName, curEnv) = queue.Dequeue()
                        if !parsedTargets.TryGetValue(curKey, out var curMeta) || !curMeta.InheritanceEdges.TryGetValue(
                            curName,
                            out var edges
                        ) {
                            continue
                        }
                        for (targetAsm, targetFullName, targetTopLevelName, genericArgs) in edges {
                            remainingRootSteps--
                            remainingClosureSteps--
                            if remainingRootSteps <= 0 || remainingClosureSteps <= 0 {
                                throw BadImageFormatException(
                                    "fixed-array inheritance hierarchy exceeds the metadata complexity limit"
                                )
                            }
                            let nextKey = ResolveInheritanceTargetAssembly(
                                curKey,
                                targetAsm,
                                targetTopLevelName,
                                targetFullName,
                                parsedTargets,
                                resolvedClosureTargets
                            )
                            var totalSize int64 = 1
                            var maxArgHeight = 0
                            let nextEnv = if genericArgs != nil {
                                let arr = [genericArgs.Count]int32
                                for var j = 0; j < genericArgs.Count; j++ {
                                    let argId = interner.Instantiate(
                                        genericArgs[j],
                                        curEnv,
                                        parsedTargets,
                                        resolvedClosureTargets,
                                        ref remainingClosureSteps
                                    )
                                    arr[j] = argId
                                    totalSize += int64(interner.GetSize(argId))
                                    let argHeight = interner.GetHeight(argId)
                                    if argHeight > maxArgHeight {
                                        maxArgHeight = argHeight
                                    }
                                    if totalSize > MaxFixedArraySignatureNodes ||
                                        maxArgHeight +
                                        1 > MaxFixedArraySignatureDepth {
                                        throw BadImageFormatException(
                                            "fixed-array generic inheritance exceeds the metadata complexity limit"
                                        )
                                    }
                                }
                                arr
                            } else {
                                Array.Empty[int32]()
                            }
                            let targetTag = if nextKey != nil {
                                interner.FormatQualifiedTag("K:", nextKey, targetFullName)
                            } else {
                                interner.FormatQualifiedTag("U:", targetAsm?.Name ?? "", targetFullName)
                            }
                            let targetId = interner.Intern(targetTag, nextEnv, int32(totalSize), maxArgHeight + 1)
                            if !distinctSeen.Add(targetId) {
                                continue
                            }
                            if distinctSeen.Count > MaxFixedArraySignatureNodes {
                                throw BadImageFormatException(
                                    "fixed-array constructed relationship hierarchy exceeds the metadata complexity limit"
                                )
                            }
                            if nextKey != nil {
                                queue.Enqueue((nextKey, targetFullName, nextEnv))
                            }
                        }
                    }
                }
            }
        }

        private func ValidateTypeDefCyclesAndHeights(
            assemblyKey string,
            fullName string,
            depth int32,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ],
            validatedHeights Dictionary[(AssemblyKey string, FullName string), int32],
            visiting HashSet[(AssemblyKey string, FullName string)]
        ) int32 {
            let node = (assemblyKey, fullName)
            if validatedHeights.TryGetValue(node, out var cachedHeight) {
                if depth + cachedHeight > MaxFixedArrayNestingDepth {
                    throw BadImageFormatException(
                        "fixed-array inheritance hierarchy exceeds the metadata complexity limit"
                    )
                }
                return cachedHeight
            }
            if depth >= MaxFixedArrayNestingDepth {
                throw BadImageFormatException("fixed-array inheritance hierarchy exceeds the metadata complexity limit")
            }
            if !visiting.Add(node) {
                throw BadImageFormatException("cyclic fixed-array type inheritance: " + fullName)
            }
            var maxChildHeight = 0
            try {
                if parsedTargets.TryGetValue(assemblyKey, out var meta) && meta.InheritanceEdges.TryGetValue(
                    fullName,
                    out var edges
                ) {
                    for (targetAsm, targetFullName, targetTopLevelName, _) in edges {
                        let nextKey = ResolveInheritanceTargetAssembly(
                            assemblyKey,
                            targetAsm,
                            targetTopLevelName,
                            targetFullName,
                            parsedTargets,
                            resolvedClosureTargets
                        )
                        if nextKey != nil {
                            let childHeight = ValidateTypeDefCyclesAndHeights(
                                nextKey,
                                targetFullName,
                                depth + 1,
                                parsedTargets,
                                resolvedClosureTargets,
                                validatedHeights,
                                visiting
                            )
                            if childHeight > maxChildHeight {
                                maxChildHeight = childHeight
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
            validatedHeights[node] = height
            return height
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

        private func ResolveTypeReferenceScope(
            reader MetadataReader,
            resScope EntityHandle,
            out targetAssembly AssemblyIdentity?
        ) {
            targetAssembly = nil
            if resScope.Kind == HandleKind.AssemblyReference {
                targetAssembly = AssemblyIdentity.FromReference(
                    reader.GetAssemblyReference(cast[AssemblyReferenceHandle](resScope))
                )
                return
            }
            if resScope.Kind == HandleKind.ModuleDefinition || resScope.IsNil {
                return
            }
            if resScope.Kind == HandleKind.ModuleReference {
                let moduleRef = reader.GetModuleReference(cast[ModuleReferenceHandle](resScope))
                let refName = reader.GetString(moduleRef.Name)
                let manifestName = reader.GetString(reader.GetModuleDefinition().Name)
                if string.Equals(refName, manifestName, StringComparison.OrdinalIgnoreCase) {
                    return
                }
                throw BadImageFormatException("unsupported fixed-array module reference target: " + refName)
            }
            throw BadImageFormatException("unsupported fixed-array TypeReference resolution scope")
        }

        private func TryReadTypeHandleTarget(reader MetadataReader, originKey string, handle EntityHandle)(
            OriginKey string,
            TargetAssembly AssemblyIdentity?,
            TargetFullName string,
            TargetTopLevelName string
        )? {
            if handle.Kind == HandleKind.TypeDefinition {
                let fullName = SpellTypeDefinition(reader, cast[TypeDefinitionHandle](handle))
                return (originKey, nil, fullName, fullName)
            }
            if handle.Kind == HandleKind.TypeReference {
                let parts = List[string]()
                var refHandle = cast[TypeReferenceHandle](handle)
                var resScope = default(EntityHandle)
                var topName = ""
                for var depth = 0; depth < MaxFixedArrayNestingDepth; depth++ {
                    let tr = reader.GetTypeReference(refHandle)
                    resScope = tr.ResolutionScope
                    if resScope.Kind == HandleKind.TypeReference {
                        parts.Add(MetadataTypeNameReader.Escape(reader.GetString(tr.Name)))
                        refHandle = cast[TypeReferenceHandle](resScope)
                        continue
                    }
                    topName = MetadataTypeNameReader.QualifyEscaped(
                        reader.GetString(tr.Namespace),
                        reader.GetString(tr.Name)
                    )
                    break
                }
                var fullName = topName
                for var i = parts.Count - 1; i >= 0; i-- {
                    fullName = fullName + "+" + parts[i]
                }
                ResolveTypeReferenceScope(reader, resScope, out var targetAsm)
                return (originKey, targetAsm, fullName, topName)
            }
            return nil
        }

        private func ReadTypeHandleTag(reader MetadataReader, originKey string, handle EntityHandle) string {
            if TryReadTypeHandleTarget(reader, originKey, handle) is {} target {
                if target.TargetAssembly is {} asm {
                    let asmName = asm.Name.ToUpperInvariant()
                    return "R:" + asmName.Length.ToString() + ":" + asmName + ":" + target.TargetFullName
                }
                return "D:" + originKey.Length.ToString() + ":" + originKey + ":" + target.TargetFullName
            }
            return "H:" + originKey.Length.ToString() +
                ":" +
                originKey +
                ":" +
                MetadataTokens.GetToken(handle).ToString()
        }

        private func ReadGenericArgTemplate(
            reader MetadataReader,
            originKey string,
            ref blob BlobReader,
            depth int32,
            templateCache Dictionary[TypeSpecificationHandle, GenericArgTemplate],
            ref remainingTemplateNodes int32
        ) GenericArgTemplate {
            if depth >= MaxFixedArraySignatureDepth || blob.RemainingBytes <= 0 {
                throw BadImageFormatException("fixed-array generic signature exceeds metadata limits")
            }
            remainingTemplateNodes--
            if remainingTemplateNodes < 0 {
                throw BadImageFormatException("fixed-array generic signature exceeds metadata limits")
            }
            let code = blob.ReadByte()
            if (code >= 0x01 && code <= 0x0E) || code == 0x16 || code == 0x18 || code == 0x19 || code == 0x1C {
                return GenericArgTemplate(-1, "P:" + code.ToString(), nil)
            }
            if code == 0x13 {
                return GenericArgTemplate(blob.ReadCompressedInteger(), "", nil)
            }
            if code == 0x1E {
                return GenericArgTemplate(-1, "MV:" + blob.ReadCompressedInteger().ToString(), nil)
            }
            if code == 0x0F || code == 0x10 || code == 0x1D || code == 0x45 {
                let child = ReadGenericArgTemplate(
                    reader,
                    originKey,
                    ref blob,
                    depth + 1,
                    templateCache,
                    ref remainingTemplateNodes
                )
                let children = List[GenericArgTemplate](1)
                children.Add(child)
                return GenericArgTemplate(-1, "W:" + code.ToString(), children)
            }
            if code == 0x11 || code == 0x12 {
                let h = blob.ReadTypeHandle()
                if h.Kind == HandleKind.TypeSpecification {
                    let tsHandle = cast[TypeSpecificationHandle](h)
                    if templateCache.TryGetValue(tsHandle, out var cachedTemplate) {
                        return cachedTemplate
                    }
                    var tsBlob = reader.GetBlobReader(reader.GetTypeSpecification(tsHandle).Signature)
                    let decoded = ReadGenericArgTemplate(
                        reader,
                        originKey,
                        ref tsBlob,
                        depth + 1,
                        templateCache,
                        ref remainingTemplateNodes
                    )
                    templateCache[tsHandle] = decoded
                    return decoded
                }
                return GenericArgTemplate(
                    -1,
                    ReadTypeHandleTag(reader, originKey, h),
                    nil,
                    TryReadTypeHandleTarget(reader, originKey, h)
                )
            }
            if code == 0x14 {
                let elem = ReadGenericArgTemplate(
                    reader,
                    originKey,
                    ref blob,
                    depth + 1,
                    templateCache,
                    ref remainingTemplateNodes
                )
                let rank = blob.ReadCompressedInteger()
                if rank < 1 || rank > 32 {
                    throw BadImageFormatException("invalid array rank in signature")
                }
                let numSizes = blob.ReadCompressedInteger()
                for var i = 0; i < numSizes; i++ {
                    let _ = blob.ReadCompressedInteger()
                }
                let numLoBounds = blob.ReadCompressedInteger()
                for var i = 0; i < numLoBounds; i++ {
                    let _ = blob.ReadCompressedSignedInteger()
                }
                let children = List[GenericArgTemplate](1)
                children.Add(elem)
                return GenericArgTemplate(-1, "A:" + rank.ToString(), children)
            }
            if code == 0x15 {
                let _ = blob.ReadByte()
                let genHandle = blob.ReadTypeHandle()
                let genTag = ReadTypeHandleTag(reader, originKey, genHandle)
                let genTarget = TryReadTypeHandleTarget(reader, originKey, genHandle)
                let argCount = blob.ReadCompressedInteger()
                let children = List[GenericArgTemplate](argCount)
                for var i = 0; i < argCount; i++ {
                    children.Add(
                        ReadGenericArgTemplate(
                            reader,
                            originKey,
                            ref blob,
                            depth + 1,
                            templateCache,
                            ref remainingTemplateNodes
                        )
                    )
                }
                return GenericArgTemplate(-1, "G:" + genTag, children, genTarget)
            }
            if code == 0x1B {
                let header = blob.ReadSignatureHeader()
                if header.IsGeneric {
                    let _ = blob.ReadCompressedInteger()
                }
                let paramCount = blob.ReadCompressedInteger()
                let children = List[GenericArgTemplate](paramCount + 1)
                children.Add(
                    ReadGenericArgTemplate(
                        reader,
                        originKey,
                        ref blob,
                        depth + 1,
                        templateCache,
                        ref remainingTemplateNodes
                    )
                )
                for var i = 0; i < paramCount; i++ {
                    let peek = blob.ReadByte()
                    if peek != 0x41 {
                        blob.Offset = blob.Offset - 1
                    }
                    children.Add(
                        ReadGenericArgTemplate(
                            reader,
                            originKey,
                            ref blob,
                            depth + 1,
                            templateCache,
                            ref remainingTemplateNodes
                        )
                    )
                }
                return GenericArgTemplate(-1, "FN", children)
            }
            if code == 0x1F || code == 0x20 {
                let _ = blob.ReadTypeHandle()
                return ReadGenericArgTemplate(
                    reader,
                    originKey,
                    ref blob,
                    depth + 1,
                    templateCache,
                    ref remainingTemplateNodes
                )
            }
            return GenericArgTemplate(-1, "U:" + code.ToString(), nil)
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

        private func TryReadInheritanceTarget(
            reader MetadataReader,
            originKey string,
            handle EntityHandle,
            templateCache Dictionary[TypeSpecificationHandle, GenericArgTemplate],
            edgeCache Dictionary[
                TypeSpecificationHandle,
                (
                    TargetAssembly AssemblyIdentity?,
                    TargetFullName string,
                    TargetTopLevelName string,
                    GenericArgs List[GenericArgTemplate]?
                )?
            ],
            ref remainingTemplateNodes int32
        )(
            TargetAssembly AssemblyIdentity?,
            TargetFullName string,
            TargetTopLevelName string,
            GenericArgs List[GenericArgTemplate]?
        )? {
            if handle.Kind == HandleKind.TypeSpecification {
                let topTsHandle = cast[TypeSpecificationHandle](handle)
                if edgeCache.TryGetValue(topTsHandle, out var cachedEdge) {
                    return cachedEdge
                }
                let decodedEdge = TryReadInheritanceTargetCore(
                    reader,
                    originKey,
                    handle,
                    templateCache,
                    ref remainingTemplateNodes
                )
                edgeCache[topTsHandle] = decodedEdge
                return decodedEdge
            }
            return TryReadInheritanceTargetCore(reader, originKey, handle, templateCache, ref remainingTemplateNodes)
        }

        private func TryReadInheritanceTargetCore(
            reader MetadataReader,
            originKey string,
            handle EntityHandle,
            templateCache Dictionary[TypeSpecificationHandle, GenericArgTemplate],
            ref remainingTemplateNodes int32
        )(
            TargetAssembly AssemblyIdentity?,
            TargetFullName string,
            TargetTopLevelName string,
            GenericArgs List[GenericArgTemplate]?
        )? {
            var current = handle
            var genericArgs List[GenericArgTemplate]? = nil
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
                    ResolveTypeReferenceScope(reader, resScope, out var targetAsm)
                    return (targetAsm, fullName, topLevelName, genericArgs)
                }
                if current.Kind == HandleKind.TypeSpecification {
                    var blob = reader.GetBlobReader(
                        reader.GetTypeSpecification(cast[TypeSpecificationHandle](current)).Signature
                    )
                    if blob.RemainingBytes <= 0 {
                        throw BadImageFormatException("invalid fixed-array inheritance TypeSpecification")
                    }
                    var code = blob.ReadByte()
                    while (code == 0x1F || code == 0x20) && blob.RemainingBytes > 0 {
                        let _ = blob.ReadTypeHandle()
                        if blob.RemainingBytes <= 0 {
                            throw BadImageFormatException("invalid fixed-array inheritance TypeSpecification")
                        }
                        code = blob.ReadByte()
                    }
                    if code == 0x15 {
                        if blob.RemainingBytes <= 0 {
                            throw BadImageFormatException("invalid fixed-array inheritance TypeSpecification")
                        }
                        let kindByte = blob.ReadByte()
                        if kindByte != 0x11 && kindByte != 0x12 {
                            throw BadImageFormatException("unsupported fixed-array inheritance TypeSpecification")
                        }
                        let nextTarget = blob.ReadTypeHandle()
                        let argCount = blob.ReadCompressedInteger()
                        if genericArgs == nil && argCount > 0 {
                            let templates = List[GenericArgTemplate](argCount)
                            for var i = 0; i < argCount; i++ {
                                templates.Add(
                                    ReadGenericArgTemplate(
                                        reader,
                                        originKey,
                                        ref blob,
                                        0,
                                        templateCache,
                                        ref remainingTemplateNodes
                                    )
                                )
                            }
                            genericArgs = templates
                        }
                        current = nextTarget
                        continue
                    }
                    if code == 0x11 || code == 0x12 {
                        current = blob.ReadTypeHandle()
                        continue
                    }
                    throw BadImageFormatException("unsupported fixed-array inheritance TypeSpecification")
                }
                throw BadImageFormatException("unsupported fixed-array inheritance target handle")
            }
            throw BadImageFormatException(
                "fixed-array inheritance TypeSpecification exceeds the metadata complexity limit"
            )
        }

        private func ValidateFixedArraySignatures(
            assembly Assembly,
            references ReferenceResolver,
            abi FixedArrayAbi,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) {
            let mark = ClrNullability.MarkMetadataReadFailures()
            let types = CollectExportedAndForwardedTypes(assembly, references, parsedTargets, resolvedClosureTargets)
            for type in types {
                let receiver = TypeSymbol.FromClrTypeWithoutNullability(type, NullabilityFreeReason.ResolvedTypeName)
                ValidateFixedArrayRelationships(receiver, abi)
            }
            if ClrNullability.MetadataReadFailedSince(mark) {
                throw InvalidDataException("fixed-array annotations could not be read")
            }
        }

        private func CollectExportedAndForwardedTypes(
            assembly Assembly,
            references ReferenceResolver,
            parsedTargets Dictionary[string, ParsedForwarderTargetMetadata],
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ]
        ) []Type {
            if !ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out var assemblyMetadata) {
                throw InvalidDataException("fixed-array contract metadata image is unavailable")
            }
            let collected = HashSet[Type]()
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
                    resolvedClosureTargets,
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
            return collected
                .OrderBy((item Type) -> item.FullName, StringComparer.Ordinal)
                .ThenBy((item Type) -> item.Assembly.FullName, StringComparer.Ordinal)
                .ToArray()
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
            let visiting = HashSet[TypeReferenceHandle]()
            for handle in reader.TypeReferences {
                var enclosing = reader.GetTypeReference(handle).ResolutionScope
                if enclosing.Kind != HandleKind.TypeReference {
                    continue
                }
                visiting.Clear()
                visiting.Add(handle)
                var depth = 0
                while enclosing.Kind == HandleKind.TypeReference {
                    depth++
                    let next = cast[TypeReferenceHandle](enclosing)
                    if depth >= MaxFixedArrayNestingDepth || !visiting.Add(next) {
                        throw InvalidDataException(
                            "fixed-array type reference hierarchy exceeds the metadata complexity limit"
                        )
                    }
                    enclosing = reader.GetTypeReference(next).ResolutionScope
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
            resolvedClosureTargets Dictionary[
                (OriginKey string, Target AssemblyIdentity),
                ReferenceResolver.ResolvedForwarderTarget?
            ],
            destination List[(Target ReferenceResolver.ResolvedForwarderTarget, FullName string)]
        ) {
            let visitedTargets = HashSet[string](StringComparer.OrdinalIgnoreCase)
            visitedTargets.Add(originKey)
            var currentOrigin = origin
            var currentOriginKey = originKey
            var currentTarget = initialTarget
            var hops = 0
            while true {
                hops++
                if hops > MaxFixedArrayForwarderHops {
                    throw InvalidDataException("fixed-array type-forwarder chain exceeds the metadata complexity limit")
                }
                var resolvedTarget ReferenceResolver.ResolvedForwarderTarget? = nil
                var missingImage = false
                var identityRejected = false
                if resolvedClosureTargets.TryGetValue((currentOriginKey, currentTarget), out var cachedTarget) {
                    resolvedTarget = cachedTarget
                    if resolvedTarget == nil {
                        let _ = references.TryResolveForwarderTargetChecked(
                            currentOrigin,
                            currentTarget,
                            out _,
                            out missingImage,
                            out identityRejected
                        )
                    }
                } else {
                    let _ = references.TryResolveForwarderTargetChecked(
                        currentOrigin,
                        currentTarget,
                        out resolvedTarget,
                        out missingImage,
                        out identityRejected
                    )
                    resolvedClosureTargets[(currentOriginKey, currentTarget)] = resolvedTarget
                }
                if resolvedTarget == nil {
                    if missingImage {
                        throw InvalidDataException(
                            "fixed-array forwarded assembly metadata image is unavailable: " + currentTarget.Name
                        )
                    }
                    if identityRejected {
                        throw InvalidDataException(
                            "unresolved fixed-array assembly reference (incompatible assembly identity): " +
                                currentTarget.Name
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
                    currentOriginKey = resolvedTarget.IdentityKey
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
                    for fileHandle in reader.AssemblyFiles {
                        if reader.GetAssemblyFile(fileHandle).ContainsMetadata {
                            throw BadImageFormatException("multi-module fixed-array assemblies are not supported")
                        }
                    }
                    ValidateDefinedTypeNestingDepth(reader)
                    ValidateExportedTypeNestingDepth(reader)
                    ValidateTypeReferenceNestingDepth(reader)
                    SignatureBlobValidator(reader).ValidateAll()
                    let meta = ParsedForwarderTargetMetadata()
                    if reader.IsAssembly {
                        meta.AssemblyIdentity = AssemblyIdentity.FromDefinition(reader)
                    }
                    let templateCache = Dictionary[TypeSpecificationHandle, GenericArgTemplate]()
                    let edgeCache = Dictionary[
                        TypeSpecificationHandle,
                        (
                            TargetAssembly AssemblyIdentity?,
                            TargetFullName string,
                            TargetTopLevelName string,
                            GenericArgs List[GenericArgTemplate]?
                        )?
                    ]()
                    var remainingTemplateNodes = 65536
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
                        if !definition.BaseType.IsNil &&
                            TryReadTypeHandleTarget(reader, identityKey, definition.BaseType) is {} baseTypeTarget &&
                            baseTypeTarget.TargetFullName == "System.Enum" {
                            for fieldHandle in definition.GetFields() {
                                let field = reader.GetFieldDefinition(fieldHandle)
                                if (field.Attributes & FieldAttributes.Static) != 0 {
                                    continue
                                }
                                var fieldSig = reader.GetBlobReader(field.Signature)
                                let fieldHeader = fieldSig.ReadSignatureHeader()
                                if fieldHeader.Kind == SignatureKind.Field && fieldSig.RemainingBytes > 0 {
                                    var fieldCode = fieldSig.ReadByte()
                                    while (fieldCode == 0x1F || fieldCode == 0x20) && fieldSig.RemainingBytes > 0 {
                                        let _ = fieldSig.ReadTypeHandle()
                                        if fieldSig.RemainingBytes <= 0 {
                                            break
                                        }
                                        fieldCode = fieldSig.ReadByte()
                                    }
                                    if fieldSig.RemainingBytes == 0 && fieldCode >= 0x02 && fieldCode <= 0x0B {
                                        meta.EnumUnderlyingCodes[fullName] = fieldCode
                                    }
                                }
                                break
                            }
                        }
                        var edges List[
                            (
                                TargetAssembly AssemblyIdentity?,
                                TargetFullName string,
                                TargetTopLevelName string,
                                GenericArgs List[GenericArgTemplate]?
                            )
                        ]? = nil
                        if !definition.BaseType.IsNil {
                            if TryReadInheritanceTarget(
                                reader,
                                identityKey,
                                definition.BaseType,
                                templateCache,
                                edgeCache,
                                ref remainingTemplateNodes
                            ) is {} baseTarget {
                                edges = List[
                                    (
                                        TargetAssembly AssemblyIdentity?,
                                        TargetFullName string,
                                        TargetTopLevelName string,
                                        GenericArgs List[GenericArgTemplate]?
                                    )
                                ]()
                                edges.Add(baseTarget)
                            }
                        }
                        for ifaceHandle in definition.GetInterfaceImplementations() {
                            if TryReadInheritanceTarget(
                                reader,
                                identityKey,
                                reader.GetInterfaceImplementation(ifaceHandle).Interface,
                                templateCache,
                                edgeCache,
                                ref remainingTemplateNodes
                            ) is {} ifaceTarget {
                                if edges == nil {
                                    edges = List[
                                        (
                                            TargetAssembly AssemblyIdentity?,
                                            TargetFullName string,
                                            TargetTopLevelName string,
                                            GenericArgs List[GenericArgTemplate]?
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
            if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                receiver,
                out var metaDef,
                out var typeArgs,
                out var imageSet
            ) {
                let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, receiver)
                var fixedBearing = ValidateFixedArrayMetadataConstraints(
                    imageSet,
                    metaDef,
                    typeArgs,
                    metaDef.TypeParameters,
                    context,
                    abi
                )
                for field in metaDef.Fields {
                    if (field.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                        fixedBearing = ValidateFixedArraySignature(
                            MetadataNullability.ApplyFieldType(field, typeArgs, context),
                            abi
                        ) ||
                            fixedBearing
                    }
                }
                for propSym in metaDef.Properties {
                    let isPublicGetter = !propSym.Getter.IsNil &&
                        (metaDef.Module.GetMethodSymbol(propSym.Getter).Flags & MethodAttributes.MemberAccessMask) ==
                    MethodAttributes.Public
                    let isPublicSetter = !propSym.Setter.IsNil &&
                        (metaDef.Module.GetMethodSymbol(propSym.Setter).Flags & MethodAttributes.MemberAccessMask) ==
                    MethodAttributes.Public
                    if isPublicGetter || isPublicSetter {
                        fixedBearing = ValidateFixedArraySignature(
                            MetadataNullability.ApplyPropertyType(propSym, typeArgs, context),
                            abi
                        ) ||
                            fixedBearing
                    }
                }
                for ev in metaDef.Events {
                    let isPublicAdder = !ev.Adder.IsNil &&
                        (metaDef.Module.GetMethodSymbol(ev.Adder).Flags & MethodAttributes.MemberAccessMask) ==
                    MethodAttributes.Public
                    let isPublicRemover = !ev.Remover.IsNil &&
                        (metaDef.Module.GetMethodSymbol(ev.Remover).Flags & MethodAttributes.MemberAccessMask) ==
                    MethodAttributes.Public
                    if isPublicAdder || isPublicRemover {
                        fixedBearing = ValidateFixedArraySignature(
                            MetadataNullability.ApplyEventHandlerType(ev, typeArgs, context),
                            abi
                        ) ||
                            fixedBearing
                    }
                }
                for method in metaDef.Methods {
                    if (method.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                        continue
                    }
                    fixedBearing = ValidateFixedArrayMetadataConstraints(
                        imageSet,
                        metaDef,
                        typeArgs,
                        method.GenericParameters.Parameters,
                        context,
                        abi
                    ) ||
                        fixedBearing
                    let (retType, parameters) = MetadataNullability.ApplyMethodSignature(method, typeArgs, context)
                    fixedBearing = ValidateFixedArraySignature(retType, abi) || fixedBearing
                    for param in parameters {
                        fixedBearing = ValidateFixedArraySignature(param.Type, abi) || fixedBearing
                    }
                }
                for ctor in metaDef.Constructors {
                    if (ctor.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                        continue
                    }
                    let (_, parameters) = MetadataNullability.ApplyMethodSignature(ctor, typeArgs, context)
                    for param in parameters {
                        fixedBearing = ValidateFixedArraySignature(param.Type, abi) || fixedBearing
                    }
                }
                return fixedBearing
            }
            let type = MemberLookupHandleQueries.GetReflectionTypeOrNull(receiver)!!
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
            let seenMeta = HashSet[(MetadataTypeSymbol, string)]()
            let interfaceAnnotations = Dictionary[Type, string]()
            let metaInterfaceAnnotations = Dictionary[MetadataTypeSymbol, string](ReferenceEqualityComparer.Instance)
            pending.Enqueue((receiver, 0))
            while pending.Count > 0 {
                let (signature, depth) = pending.Dequeue()
                if depth >= 256 {
                    throw InvalidDataException(
                        "fixed-array relationship hierarchy exceeds the metadata complexity limit"
                    )
                }
                let type = MemberLookupHandleQueries.GetReflectionTypeOrNull(signature)
                if type == nil {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinition(signature, out var metaDef) {
                        let metaFlags = Convert.ToBase64String(
                            NullableFlagsBuilder.BuildBounded(signature, MaxFixedArraySignatureNodes).ToArray()
                        )
                        if !seenMeta.Add((metaDef, metaFlags)) {
                            continue
                        }
                        if seen.Count + seenMeta.Count > MaxFixedArraySignatureNodes {
                            throw InvalidDataException(
                                "fixed-array relationship hierarchy exceeds the metadata complexity limit"
                            )
                        }
                        abi.ValidateSignature(signature)
                        let fixedMetaMembers = ValidateFixedArrayMembers(signature, abi)
                        if metaDef.IsInterface && (FixedArrayAbi.ContainsCandidate(signature) || fixedMetaMembers) {
                            if metaInterfaceAnnotations.TryGetValue(metaDef, out var prevMeta) &&
                                prevMeta != metaFlags {
                                throw InvalidDataException("ambiguous fixed-bearing interface annotations")
                            }
                            metaInterfaceAnnotations[metaDef] = metaFlags
                        }
                        for relationship in MemberLookup.GetClrRelationshipTypeSymbols(signature) {
                            pending.Enqueue((relationship, depth + 1))
                        }
                        continue
                    }
                    throw InvalidDataException("fixed-array relationship has no CLR identity")
                }
                let flags = Convert.ToBase64String(
                    NullableFlagsBuilder.BuildBounded(signature, MaxFixedArraySignatureNodes).ToArray()
                )
                if !seen.Add((type, flags)) {
                    continue
                }
                if seen.Count + seenMeta.Count > MaxFixedArraySignatureNodes {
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

        private func ValidateFixedArrayMetadataConstraints(
            imageSet ReferenceImageSet,
            definition MetadataTypeSymbol,
            typeArgs ImmutableArray[TypeSymbol],
            parameters ImmutableArray[TypeParameterSymbol],
            context CompilationImportContext,
            abi FixedArrayAbi
        ) bool {
            var fixedBearing = false
            let typeMap = if typeArgs.IsDefaultOrEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(definition, typeArgs)
            }
            for parameter in parameters {
                for constraint in MetadataAssignability.GetTypeParameterConstraints(imageSet, parameter, context) {
                    let substituted = MetadataTypeSubstitution.Substitute(imageSet, constraint, typeMap, context)
                    fixedBearing = ValidateFixedArraySignature(substituted, abi) || fixedBearing
                }
            }
            return fixedBearing
        }

        private func ValidateFixedArrayConstraints(receiver TypeSymbol, parameters []Type, abi FixedArrayAbi) bool {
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
