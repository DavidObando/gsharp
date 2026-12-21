// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Emit
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable

/// Validates nominal ADR-0210 carriers without changing source array symbols.
internal class FixedArrayAbi {
    internal const Namespace string = "Gsharp.Values.FixedArrays.V1."
    internal const OwnerKey string = "GSharp.FixedArrayAbi"
    internal const CapabilityKey string = "GSharp.FixedArrays"
    internal const Revision string = "1"
    internal const MaxLength int32 = 32
    private const MaxDepth int32 = 256
    private const MaxNodes int32 = 16384

    private let empty Type
    private let leaf Type
    private let branch Type
    private let ownerMvid Guid

    internal init(owner Assembly) {
        if owner.GetName().Name != NativeSliceTypes.AssemblyName ||
            owner.GetName().Version != ExpectedOwnerVersion ||
            !string.IsNullOrEmpty(owner.GetName().CultureName) ||
            (owner.GetName().GetPublicKeyToken()?.Length ?? 0) != 0 ||
            ReadMarker(owner, OwnerKey) != Revision {
            throw InvalidDataException("missing or incompatible canonical fixed-array ABI owner")
        }
        ValidateLocalCarrierMetadata(owner)
        empty = RequireDefinition(owner, "Empty`1", 1, []string{})
        leaf = RequireDefinition(owner, "Leaf`1", 1, []string{"Item"})
        branch = RequireDefinition(owner, "Branch`3", 3, []string{"Left", "Right"})
        ownerMvid = MetadataTypeSymbolQueries.TryGetAssemblyMvid(owner)
    }

    internal prop Owner Assembly -> empty.Assembly

    internal func IsCanonicalDefinition(type Type) bool -> type == empty || type == leaf || type == branch

    internal func Encode(element Type, length int32) Type {
        CheckElement(element)
        if IsCandidate(element) {
            Decode(element)
        }
        if length < 0 || length > MaxLength {
            throw InvalidDataException("fixed-array length must be between 0 and 32")
        }
        return if length == 0 {
            empty.MakeGenericType(element)
        } else {
            if length == 1 {
                leaf.MakeGenericType(element)
            } else {
                branch.MakeGenericType(element, Encode(element, length / 2), Encode(element, length - length / 2))
            }
        }
    }

    internal func Decode(carrier Type)(Element Type, Length int32) -> DecodeCore(carrier, 0)

    private func DecodeCore(carrier Type, depth int32)(Element Type, Length int32) {
        if depth >= MaxDepth {
            throw InvalidDataException("fixed-array shape exceeds the metadata complexity limit")
        }
        if !carrier.IsGenericType {
            throw InvalidDataException("fixed-array carrier must be a canonical constructed value type")
        }
        let definition = carrier.GetGenericTypeDefinition()
        let arguments = carrier.GetGenericArguments()
        if definition != empty && definition != leaf && definition != branch {
            throw InvalidDataException("fixed-array carrier does not use the canonical ABI owner")
        }
        let element = arguments[0]
        CheckElement(element)
        if IsCandidate(element) {
            DecodeCore(element, depth + 1)
        }
        if definition == empty {
            return (element, 0)
        }
        if definition == leaf {
            return (element, 1)
        }
        let left = DecodeCore(arguments[1], depth + 1)
        let right = DecodeCore(arguments[2], depth + 1)
        let length = left.Length + right.Length
        if length < 2 ||
            length > MaxLength ||
            left.Length != length / 2 ||
            right.Length != length - length / 2 ||
            left.Element != element ||
            right.Element != element {
            throw InvalidDataException("noncanonical fixed-array split or element identity")
        }
        return (element, length)
    }

    internal func ValidateSignature(type TypeSymbol) {
        var remainingNodes = MaxNodes
        var decodeMemo Dictionary[TypeSymbol, (Element TypeSymbol, Length int32, MaxSubtreeDepth int32)]? = nil
        var validatedMemo Dictionary[TypeSymbol, int32]? = nil
        let _ = ValidateSignatureCore(type, 0, ref remainingNodes, &decodeMemo, &validatedMemo)
    }

    private func IsCanonicalMetadataDefinition(definition MetadataTypeSymbol, expectedSimpleName string) bool {
        if definition.EnclosingType != nil ||
            definition.Namespace != "Gsharp.Values.FixedArrays.V1" ||
            definition.Name != expectedSimpleName {
            return false
        }
        let identity = definition.Module.Identity
        if identity.Name != NativeSliceTypes.AssemblyName ||
            identity.Version != ExpectedOwnerVersion ||
            !string.IsNullOrEmpty(identity.CultureName) || !identity.PublicKeyToken.IsEmpty {
            return false
        }
        if ownerMvid == Guid.Empty {
            return false
        }
        let defMvid = MetadataTypeSymbolQueries.TryGetModuleMvid(definition.Module)
        return defMvid != Guid.Empty && defMvid == ownerMvid
    }

    private func DecodeMetadataCore(
        carrier TypeSymbol,
        depth int32,
        ref remainingNodes int32,
        ref decodeMemo Dictionary[TypeSymbol, (Element TypeSymbol, Length int32, MaxSubtreeDepth int32)]?
    )(Element TypeSymbol, Length int32, MaxSubtreeDepth int32) {
        if depth >= MaxDepth {
            throw InvalidDataException("fixed-array shape exceeds the metadata complexity limit")
        }
        remainingNodes--
        if remainingNodes <= 0 {
            throw InvalidDataException("fixed-array shape exceeds the metadata complexity limit")
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(carrier)
        if bare is not ConstructedMetadataTypeSymbol constructed {
            throw InvalidDataException("fixed-array carrier must be a canonical constructed value type")
        }
        if decodeMemo != nil && decodeMemo.TryGetValue(constructed, out var cached) {
            if depth + cached.MaxSubtreeDepth >= MaxDepth {
                throw InvalidDataException("fixed-array shape exceeds the metadata complexity limit")
            }
            return cached
        }
        let definition = constructed.Definition
        let isEmpty = IsCanonicalMetadataDefinition(definition, "Empty`1")
        let isLeaf = !isEmpty && IsCanonicalMetadataDefinition(definition, "Leaf`1")
        let isBranch = !isEmpty && !isLeaf && IsCanonicalMetadataDefinition(definition, "Branch`3")
        if !isEmpty && !isLeaf && !isBranch {
            throw InvalidDataException("fixed-array carrier does not use the canonical ABI owner")
        }
        let arguments = constructed.TypeArguments
        let expectedArity = if isBranch {
            3
        } else {
            1
        }
        if arguments.Length != expectedArity {
            throw InvalidDataException("fixed-array carrier must be a canonical constructed value type")
        }
        let element = arguments[0]
        CheckElementSymbol(element)
        var maxSubtreeDepth = 0
        if IsCandidateMetadata(MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(element)) {
            let elemDecoded = DecodeMetadataCore(element, depth + 1, ref remainingNodes, &decodeMemo)
            if elemDecoded.MaxSubtreeDepth + 1 > maxSubtreeDepth {
                maxSubtreeDepth = elemDecoded.MaxSubtreeDepth + 1
            }
        }
        var result(Element TypeSymbol, Length int32, MaxSubtreeDepth int32)
        if isEmpty {
            result = (element, 0, maxSubtreeDepth)
        } else if isLeaf {
            result = (element, 1, maxSubtreeDepth)
        } else {
            let left = DecodeMetadataCore(arguments[1], depth + 1, ref remainingNodes, &decodeMemo)
            let right = DecodeMetadataCore(arguments[2], depth + 1, ref remainingNodes, &decodeMemo)
            if left.MaxSubtreeDepth + 1 > maxSubtreeDepth {
                maxSubtreeDepth = left.MaxSubtreeDepth + 1
            }
            if right.MaxSubtreeDepth + 1 > maxSubtreeDepth {
                maxSubtreeDepth = right.MaxSubtreeDepth + 1
            }
            let length = left.Length + right.Length
            if length < 2 ||
                length > MaxLength ||
                left.Length != length / 2 ||
                right.Length != length - length / 2 ||
                !SameElementRuntimeType(left.Element, element) ||
                !SameElementRuntimeType(right.Element, element) {
                throw InvalidDataException("noncanonical fixed-array split or element identity")
            }
            result = (element, length, maxSubtreeDepth)
        }
        let activeDecodeMemo = decodeMemo ??
            Dictionary[TypeSymbol, (Element TypeSymbol, Length int32, MaxSubtreeDepth int32)](
                ReferenceEqualityComparer.Instance
            )
        decodeMemo = activeDecodeMemo
        activeDecodeMemo[constructed] = result
        return result
    }

    private func ValidateSignatureCore(
        type TypeSymbol,
        depth int32,
        ref remainingNodes int32,
        ref decodeMemo Dictionary[TypeSymbol, (Element TypeSymbol, Length int32, MaxSubtreeDepth int32)]?,
        ref validatedMemo Dictionary[TypeSymbol, int32]?
    ) int32 {
        if depth >= MaxDepth {
            throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
        }
        remainingNodes--
        if remainingNodes <= 0 {
            throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
        }
        if validatedMemo != nil && validatedMemo.TryGetValue(type, out var cachedDepth) {
            if depth + cachedDepth >= MaxDepth {
                throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
            }
            return cachedDepth
        }
        let core = UnwrapModifiers(type).StripToBareShape()
        if core is ByRefTypeSymbol byRef {
            let innerDepth = ValidateSignatureCore(
                byRef.PointeeType,
                depth + 1,
                ref remainingNodes,
                &decodeMemo,
                &validatedMemo
            ) +
                1
            let activeValidatedMemo = validatedMemo ?? Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
            validatedMemo = activeValidatedMemo
            activeValidatedMemo[type] = innerDepth
            return innerDepth
        }
        let positions = GetSignatureElementPositions(type)
        let unwrappedCarrier = UnwrapCarrierForCandidateCheck(type)
        var shape = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(type)
        if shape?.IsByRef == true {
            shape = shape.GetElementType()
        }
        shape = NullableLifting.GetValueTypeNullableUnderlyingClr(shape) ?? shape
        if (
            core is PointerTypeSymbol or
                FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol ||
                shape?.IsPointer == true ||
                shape?.IsFunctionPointer == true
        ) &&
            ContainsCandidate(type) {
            throw InvalidDataException("fixed-array contracts behind unmanaged pointers are unsupported")
        }
        if unwrappedCarrier is ConstructedMetadataTypeSymbol && IsCandidateMetadata(unwrappedCarrier) {
            let decoded = DecodeMetadataCore(unwrappedCarrier, depth, ref remainingNodes, &decodeMemo)
            if positions.Length != (
                if decoded.Length < 2 {
                    1
                } else {
                    3
                }
            ) {
                throw InvalidDataException("fixed-array signature has incompatible generic positions")
            }
            if decoded.Length >= 2 {
                let left = GetSignatureElementPositions(positions[1])
                let right = GetSignatureElementPositions(positions[2])
                if left.Length == 0 ||
                    right.Length == 0 ||
                    !SameElement(positions[0], left[0]) ||
                    !SameElement(positions[0], right[0]) {
                    throw InvalidDataException("fixed-array signature has contradictory element nullability")
                }
            }
        } else if IsCandidate(shape) {
            let decoded = Decode(shape!!)
            if positions.Length != (
                if decoded.Length < 2 {
                    1
                } else {
                    3
                }
            ) {
                throw InvalidDataException("fixed-array signature has incompatible generic positions")
            }
            if decoded.Length >= 2 {
                let left = GetSignatureElementPositions(positions[1])
                let right = GetSignatureElementPositions(positions[2])
                if left.Length == 0 ||
                    right.Length == 0 ||
                    !SameElement(positions[0], left[0]) ||
                    !SameElement(positions[0], right[0]) {
                    throw InvalidDataException("fixed-array signature has contradictory element nullability")
                }
            }
        }
        var maxSubtreeDepth = 0
        for position in positions {
            let childDepth = ValidateSignatureCore(
                position,
                depth + 1,
                ref remainingNodes,
                &decodeMemo,
                &validatedMemo
            ) +
                1
            if childDepth > maxSubtreeDepth {
                maxSubtreeDepth = childDepth
            }
        }
        if !positions.IsDefaultOrEmpty {
            let activeValidatedMemo = validatedMemo ?? Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
            validatedMemo = activeValidatedMemo
            activeValidatedMemo[type] = maxSubtreeDepth
        }
        return maxSubtreeDepth
    }

    shared {
        internal func ContainsCandidate(type TypeSymbol) bool {
            var remainingNodes = MaxNodes
            return ContainsCandidateCore(type, 0, ref remainingNodes)
        }

        private func ContainsCandidateCore(type TypeSymbol, depth int32, ref remainingNodes int32) bool {
            if depth >= MaxDepth {
                throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
            }
            remainingNodes--
            if remainingNodes <= 0 {
                throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
            }
            if IsCandidate(type) {
                return true
            }
            var hasWrapped = false
            for position in TypeSymbol.GetWrappedTypes(type) {
                hasWrapped = true
                if ContainsCandidateCore(position, depth + 1, ref remainingNodes) {
                    return true
                }
            }
            return !hasWrapped && MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var shape) &&
                ContainsCandidateCore(shape, depth, ref remainingNodes)
        }

        internal func IsCandidate(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let unwrapped = UnwrapCarrierForCandidateCheck(type)
            if IsCandidateMetadata(unwrapped) {
                return true
            }
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clr) && IsCandidate(clr)
        }

        private func IsCandidateMetadata(type TypeSymbol?) bool {
            let def = switch type {
                case con is ConstructedMetadataTypeSymbol: con.Definition
                case md is MetadataTypeSymbol when !md.GenericParameters.IsEmpty: md
                default: default(MetadataTypeSymbol?)
            }
            if def == nil || def.EnclosingType != nil || def.Namespace != "Gsharp.Values.FixedArrays.V1" {
                return false
            }
            return def.Name.StartsWith("Empty`", StringComparison.Ordinal) || def.Name.StartsWith(
                "Leaf`",
                StringComparison.Ordinal
            ) ||
                def.Name.StartsWith("Branch`", StringComparison.Ordinal)
        }

        private func UnwrapModifiers(type TypeSymbol) TypeSymbol {
            var current = type
            while current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
            }
            return current
        }

        private func UnwrapCarrierForCandidateCheck(type TypeSymbol) TypeSymbol {
            var current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type) ?? type
            if current is ByRefTypeSymbol byRef {
                current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(byRef.PointeeType) ?? byRef.PointeeType
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                MetadataTypeSymbolQueries.IsValueType(nullableUnderlying) {
                return MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(nullableUnderlying) ?? nullableUnderlying
            }
            if current is ConstructedMetadataTypeSymbol con &&
                con.TypeArguments.Length == 1 &&
                MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(con.Definition, "System.Nullable`1") {
                return MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(con.TypeArguments[0]) ??
                    con.TypeArguments[0]
            }
            return current
        }

        private func GetSignatureElementPositions(type TypeSymbol) System
            .Collections
            .Immutable
            .ImmutableArray[TypeSymbol] {
            var current = type
            while true {
                if current is MetadataModifiedTypeSymbol modified {
                    current = modified.Unmodified
                    continue
                }
                if current is ByRefTypeSymbol byRef {
                    current = byRef.PointeeType
                    continue
                }
                if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                    current = platformUnderlying
                    continue
                }
                if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                break
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                let bareAnnotated = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(annotatedBase)
                if bareAnnotated is ConstructedMetadataTypeSymbol conNull &&
                    conNull.TypeArguments.Length == 1 &&
                    MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(conNull.Definition, "System.Nullable`1") &&
                    current.TryGetAnnotatedTypeArgument(0, out var annotatedInner) {
                    return GetSignatureElementPositions(annotatedInner)
                }
                return current.GetElementPositions()
            }
            if current is ConstructedMetadataTypeSymbol con {
                if con.TypeArguments.Length == 1 && MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                    con.Definition,
                    "System.Nullable`1"
                ) {
                    return GetSignatureElementPositions(con.TypeArguments[0])
                }
                return con.TypeArguments
            }
            if current is MetadataArrayTypeSymbol metaArray {
                return System.Collections.Immutable.ImmutableArray.Create(metaArray.ElementType)
            }
            if current is MetadataFunctionPointerTypeSymbol fnPtr {
                return fnPtr.ParameterTypes.Add(fnPtr.ReturnType)
            }
            return current.GetElementPositions()
        }

        internal prop ExpectedOwnerVersion Version ->
        typeof(FixedArrayAbi).Assembly.GetName().Version ??
            throw InvalidDataException("missing canonical fixed-array ABI owner version")

        internal func ContainsCandidate(type Type) bool {
            var remainingNodes = MaxNodes
            return ContainsCandidateCore(type, 0, ref remainingNodes)
        }

        private func ContainsCandidateCore(type Type, depth int32, ref remainingNodes int32) bool {
            if depth >= MaxDepth {
                throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
            }
            remainingNodes--
            if remainingNodes <= 0 {
                throw InvalidDataException("fixed-array signature exceeds the metadata complexity limit")
            }
            if IsCandidate(type) {
                return true
            }
            if type.HasElementType {
                return ContainsCandidateCore(type.GetElementType()!!, depth + 1, ref remainingNodes)
            }
            if type.IsFunctionPointer {
                if ContainsCandidateCore(type.GetFunctionPointerReturnType(), depth + 1, ref remainingNodes) {
                    return true
                }
                for parameter in type.GetFunctionPointerParameterTypes() {
                    if ContainsCandidateCore(parameter, depth + 1, ref remainingNodes) {
                        return true
                    }
                }
                return false
            }
            if type.IsGenericType {
                for argument in type.GetGenericArguments() {
                    if ContainsCandidateCore(argument, depth + 1, ref remainingNodes) {
                        return true
                    }
                }
            }
            return false
        }

        internal func IsCandidate(type Type?) bool {
            if type?.IsGenericType != true {
                return false
            }
            let definition = type.GetGenericTypeDefinition()
            if definition.IsNested || definition.Namespace != "Gsharp.Values.FixedArrays.V1" {
                return false
            }
            return definition.Name.StartsWith("Empty`", StringComparison.Ordinal) || definition.Name.StartsWith(
                "Leaf`",
                StringComparison.Ordinal
            ) ||
                definition.Name.StartsWith("Branch`", StringComparison.Ordinal)
        }

        internal func ReadMarker(assembly Assembly, key string) string? {
            // Inspect marker blobs directly from the loaded assembly metadata without resolving
            // unrelated attribute dependencies or re-reading Assembly.Location from disk.
            if ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out var metadata) {
                return ReadMarkerFromMetadata(metadata, key)
            }
            if ReferenceResolver.IsExternalMetadataLoadContextAssembly(assembly) {
                if ReferenceResolver.TryGetAssemblyPath(assembly, out var externalPath) {
                    let bytes = File.ReadAllBytes(externalPath)
                    return ReadMarkerFromMetadata(
                        ReferenceResolver.AssemblyMetadataImage(bytes, isRawMetadata: false),
                        key
                    )
                }
                throw InvalidDataException("fixed-array contract metadata image is unavailable")
            }
            var value string? = nil
            for attribute in assembly.GetCustomAttributesData() {
                if attribute.AttributeType.FullName != "System.Reflection.AssemblyMetadataAttribute" {
                    continue
                }
                let ctorParams = attribute.Constructor.GetParameters()
                if ctorParams.Length != 2 ||
                    ctorParams[0].ParameterType.FullName != "System.String" ||
                    ctorParams[1].ParameterType.FullName != "System.String" {
                    throw InvalidDataException("malformed fixed-array assembly metadata constructor")
                }
                if attribute.ConstructorArguments.Count != 2 ||
                    attribute.ConstructorArguments[0].Value as string != key {
                    continue
                }
                if value != nil || attribute.ConstructorArguments[1].Value is not string marker {
                    throw InvalidDataException("duplicate or malformed fixed-array capability metadata")
                }
                value = marker
            }
            return value
        }

        private func ValidateCanonicalAssemblyMetadataCtor(reader MetadataReader, sigHandle BlobHandle) {
            if sigHandle.IsNil {
                throw InvalidDataException("malformed fixed-array assembly metadata constructor")
            }
            var sig = reader.GetBlobReader(sigHandle)
            if sig.RemainingBytes != 5 || sig.ReadByte() != 0x20 || sig.ReadCompressedInteger() != 2 ||
                sig.ReadByte() != 0x01 || sig.ReadByte() != 0x0E || sig.ReadByte() != 0x0E || sig.RemainingBytes != 0 {
                throw InvalidDataException("malformed fixed-array assembly metadata constructor")
            }
        }

        private func ReadMarkerFromMetadata(metadata ReferenceResolver.AssemblyMetadataImage, key string) string? ->
        metadata.Read(
            (reader MetadataReader) -> {
                var marker string? = nil
                var validatedCtor = default(EntityHandle)
                var rejectedCtor = default(EntityHandle)
                for handle in reader.GetAssemblyDefinition().GetCustomAttributes() {
                    let attribute = reader.GetCustomAttribute(handle)
                    let ctor = attribute.Constructor
                    if ctor == rejectedCtor {
                        continue
                    }
                    if ctor != validatedCtor {
                        if !TryMatchCustomAttributeType(
                            reader,
                            ctor,
                            "System.Reflection",
                            "AssemblyMetadataAttribute",
                            out var sigHandle,
                            out _
                        ) {
                            rejectedCtor = ctor
                            continue
                        }
                        ValidateCanonicalAssemblyMetadataCtor(reader, sigHandle)
                        validatedCtor = ctor
                    }
                    var blob = reader.GetBlobReader(attribute.Value)
                    if blob.ReadUInt16() != 1 {
                        throw InvalidDataException("malformed fixed-array assembly metadata")
                    }
                    if !SerializedStringEqualsAscii(ref blob, key) {
                        continue
                    }
                    let decoded = blob.ReadSerializedString()
                    if marker != nil || decoded == nil || blob.RemainingBytes != 2 || blob.ReadUInt16() != 0 {
                        throw InvalidDataException("duplicate or malformed fixed-array capability metadata")
                    }
                    marker = decoded
                }
                return marker
            }
        )

        internal func SerializedStringEqualsAscii(ref blob BlobReader, expected string) bool {
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("truncated serialized string")
            }
            let first = blob.ReadByte()
            if first == 0xFF {
                return false
            }
            blob.Offset = blob.Offset - 1
            let byteLen = blob.ReadCompressedInteger()
            if byteLen < 0 || byteLen > blob.RemainingBytes {
                throw BadImageFormatException("invalid serialized string length")
            }
            if byteLen != expected.Length {
                blob.Offset = blob.Offset + byteLen
                return false
            }
            for var i = 0; i < byteLen; i++ {
                if blob.ReadByte() != uint8(expected[i]) {
                    blob.Offset = blob.Offset + (byteLen - i - 1)
                    return false
                }
            }
            return true
        }

        internal func SkipSerializedString(ref blob BlobReader) {
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("truncated serialized string")
            }
            let first = blob.ReadByte()
            if first == 0xFF {
                return
            }
            blob.Offset = blob.Offset - 1
            let byteLen = blob.ReadCompressedInteger()
            if byteLen < 0 || byteLen > blob.RemainingBytes {
                throw BadImageFormatException("invalid serialized string length")
            }
            blob.Offset = blob.Offset + byteLen
        }

        internal func TryMatchCustomAttributeType(
            reader MetadataReader,
            ctorHandle EntityHandle,
            expectedNs string,
            expectedName string,
            out sigHandle BlobHandle,
            out typeHandle EntityHandle
        ) bool {
            sigHandle = default(BlobHandle)
            typeHandle = default(EntityHandle)
            var parent = default(EntityHandle)
            if ctorHandle.Kind == HandleKind.MethodDefinition {
                let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](ctorHandle))
                parent = md.GetDeclaringType()
                sigHandle = md.Signature
            } else if ctorHandle.Kind == HandleKind.MemberReference {
                let mr = reader.GetMemberReference(cast[MemberReferenceHandle](ctorHandle))
                parent = mr.Parent
                sigHandle = mr.Signature
            } else {
                return false
            }
            return TryMatchAttributeParent(reader, parent, expectedNs, expectedName, out typeHandle)
        }

        internal func TryMatchAttributeParent(
            reader MetadataReader,
            handle EntityHandle,
            expectedNs string,
            expectedName string,
            out typeHandle EntityHandle
        ) bool {
            if !TryResolveAttributeParentHandle(reader, handle, out typeHandle) {
                return false
            }
            if typeHandle.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(cast[TypeReferenceHandle](typeHandle))
                return reader.StringComparer.Equals(tr.Name, expectedName) && reader.StringComparer.Equals(
                    tr.Namespace,
                    expectedNs
                )
            }
            let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](typeHandle))
            return reader.StringComparer.Equals(td.Name, expectedName) && reader.StringComparer.Equals(
                td.Namespace,
                expectedNs
            )
        }

        internal func TryReadCustomAttributeTypeName(
            reader MetadataReader,
            ctorHandle EntityHandle,
            out attrNs string,
            out attrName string,
            out sigHandle BlobHandle
        ) bool -> TryReadCustomAttributeType(reader, ctorHandle, out attrNs, out attrName, out sigHandle, out _)

        internal func TryReadCustomAttributeType(
            reader MetadataReader,
            ctorHandle EntityHandle,
            out attrNs string,
            out attrName string,
            out sigHandle BlobHandle,
            out typeHandle EntityHandle
        ) bool {
            attrNs = ""
            attrName = ""
            sigHandle = default(BlobHandle)
            typeHandle = default(EntityHandle)
            var parent = default(EntityHandle)
            if ctorHandle.Kind == HandleKind.MethodDefinition {
                let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](ctorHandle))
                parent = md.GetDeclaringType()
                sigHandle = md.Signature
            } else if ctorHandle.Kind == HandleKind.MemberReference {
                let mr = reader.GetMemberReference(cast[MemberReferenceHandle](ctorHandle))
                parent = mr.Parent
                sigHandle = mr.Signature
            } else {
                return false
            }
            return TryReadAttributeParent(reader, parent, out attrNs, out attrName, out typeHandle)
        }

        internal func TryReadAttributeParentName(
            reader MetadataReader,
            handle EntityHandle,
            out attrNs string,
            out attrName string
        ) bool -> TryReadAttributeParent(reader, handle, out attrNs, out attrName, out _)

        internal func TryReadAttributeParent(
            reader MetadataReader,
            handle EntityHandle,
            out attrNs string,
            out attrName string,
            out typeHandle EntityHandle
        ) bool {
            attrNs = ""
            attrName = ""
            if !TryResolveAttributeParentHandle(reader, handle, out typeHandle) {
                return false
            }
            if typeHandle.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(cast[TypeReferenceHandle](typeHandle))
                attrNs = reader.GetString(tr.Namespace)
                attrName = reader.GetString(tr.Name)
                return true
            }
            let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](typeHandle))
            attrNs = reader.GetString(td.Namespace)
            attrName = reader.GetString(td.Name)
            return true
        }

        private func TryResolveAttributeParentHandle(
            reader MetadataReader,
            handle EntityHandle,
            out typeHandle EntityHandle
        ) bool {
            typeHandle = default(EntityHandle)
            var current = handle
            var firstTypeSpec = default(TypeSpecificationHandle)
            var visiting HashSet[TypeSpecificationHandle]? = nil
            let typeSpecCount = reader.GetTableRowCount(TableIndex.TypeSpec)
            for var step = 0; step < MaxDepth; step++ {
                if current.IsNil {
                    return false
                }
                if current.Kind == HandleKind.TypeReference || current.Kind == HandleKind.TypeDefinition {
                    typeHandle = current
                    return true
                }
                if current.Kind == HandleKind.TypeSpecification {
                    let tsHandle = cast[TypeSpecificationHandle](current)
                    let row = MetadataTokens.GetRowNumber(tsHandle)
                    if row <= 0 || row > typeSpecCount {
                        throw BadImageFormatException("out-of-range TypeSpec attribute parent")
                    }
                    if firstTypeSpec.IsNil {
                        firstTypeSpec = tsHandle
                    } else if tsHandle == firstTypeSpec {
                        throw BadImageFormatException("cyclic TypeSpec attribute parent")
                    } else {
                        let seen = visiting ?? HashSet[TypeSpecificationHandle](){firstTypeSpec}
                        visiting = seen
                        if !seen.Add(tsHandle) {
                            throw BadImageFormatException("cyclic TypeSpec attribute parent")
                        }
                    }
                    var blob = reader.GetBlobReader(reader.GetTypeSpecification(tsHandle).Signature)
                    if blob.RemainingBytes <= 0 {
                        throw BadImageFormatException("truncated TypeSpec attribute parent")
                    }
                    var code = blob.ReadByte()
                    while (code == 0x1F || code == 0x20) && blob.RemainingBytes > 0 {
                        let _ = blob.ReadTypeHandle()
                        if blob.RemainingBytes <= 0 {
                            throw BadImageFormatException("truncated modified TypeSpec attribute parent")
                        }
                        code = blob.ReadByte()
                    }
                    if code == 0x15 {
                        if blob.RemainingBytes <= 0 {
                            throw BadImageFormatException("truncated generic TypeSpec attribute parent")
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
            throw BadImageFormatException("TypeSpec attribute parent exceeds depth limit")
        }

        private func SameElement(left TypeSymbol, right TypeSymbol) bool -> object.ReferenceEquals(left, right) ||
            (
                SameElementRuntimeType(left, right) &&
                    NullableFlagsBuilder
                        .BuildBounded(left, MaxNodes)
                        .SequenceEqual(NullableFlagsBuilder.BuildBounded(right, MaxNodes))
            )

        private func SameElementRuntimeType(left TypeSymbol, right TypeSymbol) bool {
            if object.ReferenceEquals(left, right) {
                return true
            }
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(left, out var imageSet) ||
                MetadataTypeSymbolQueries.TryGetOwnerImageSet(right, out imageSet) {
                let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, left)
                let normLeft = MetadataTypeSubstitution.NormalizeSourceLinkedType(
                    imageSet,
                    MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left) ?? left,
                    context
                )
                let normRight = MetadataTypeSubstitution.NormalizeSourceLinkedType(
                    imageSet,
                    MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right) ?? right,
                    context
                )
                return MetadataAssignability.AreStructurallyEqual(imageSet, normLeft, normRight, context)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(left, out var leftClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(right, out var rightClr) {
                return leftClr == rightClr
            }
            return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(left, right)
        }

        private func CheckElementSymbol(element TypeSymbol) {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(element)
            if bare == nil || MetadataTypeSymbolQueries.IsVoidType(bare) ||
                bare is ByRefTypeSymbol ||
                bare is PointerTypeSymbol ||
                bare is FunctionPointerTypeSymbol ||
                bare is MetadataFunctionPointerTypeSymbol {
                throw InvalidDataException("fixed-array elements must be ordinary heap-storable generic arguments")
            }
            if bare is MetadataTypeSymbol metaDef && metaDef.IsByRefLike {
                throw InvalidDataException("fixed-array elements must be ordinary heap-storable generic arguments")
            }
            if bare is ConstructedMetadataTypeSymbol conMeta && conMeta.Definition.IsByRefLike {
                throw InvalidDataException("fixed-array elements must be ordinary heap-storable generic arguments")
            }
            if bare is TypeParameterSymbol tp && tp.AllowsByRefLike {
                throw InvalidDataException("fixed-array elements must be ordinary heap-storable generic arguments")
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
                CheckElement(clr)
            }
        }

        private func CheckElement(element Type) {
            if element.FullName == "System.Void" ||
                element.IsByRef ||
                element.IsPointer ||
                element.IsByRefLike ||
                element.IsFunctionPointer ||
                element.IsGenericParameter &&
                (element.GenericParameterAttributes & GenericParameterAttributes.AllowByRefLike) != 0 {
                throw InvalidDataException("fixed-array elements must be ordinary heap-storable generic arguments")
            }
        }

        private func ValidateLocalCarrierMetadata(owner Assembly) {
            if !ReferenceResolver.TryCaptureLoadedAssemblyMetadata(owner, out var metadata) {
                throw InvalidDataException("missing or incompatible canonical fixed-array ABI owner")
            }
            let _ = metadata.Read(
                (reader MetadataReader) -> {
                    var hasEmpty = false
                    var hasLeaf = false
                    var hasBranch = false
                    let visiting = HashSet[TypeDefinitionHandle]()
                    for handle in reader.TypeDefinitions {
                        if MetadataTokens.GetRowNumber(handle) == 1 {
                            continue
                        }
                        let definition = reader.GetTypeDefinition(handle)
                        let declaring = definition.GetDeclaringType()
                        if declaring.IsNil {
                            if reader.GetString(definition.Namespace) == "Gsharp.Values.FixedArrays.V1" {
                                let name = reader.GetString(definition.Name)
                                if name == "Empty`1" {
                                    hasEmpty = true
                                } else if name == "Leaf`1" {
                                    hasLeaf = true
                                } else if name == "Branch`3" {
                                    hasBranch = true
                                }
                            }
                            continue
                        }
                        visiting.Clear()
                        visiting.Add(handle)
                        var current = declaring
                        var depth = 0
                        while !current.IsNil {
                            depth++
                            if depth >= MaxDepth || !visiting.Add(current) {
                                throw InvalidDataException(
                                    "fixed-array owner type hierarchy exceeds the metadata complexity limit"
                                )
                            }
                            current = reader.GetTypeDefinition(current).GetDeclaringType()
                        }
                    }
                    for handle in reader.ExportedTypes {
                        let exported = reader.GetExportedType(handle)
                        if !exported.IsForwarder {
                            continue
                        }
                        if reader.GetString(exported.Namespace) == "Gsharp.Values.FixedArrays.V1" {
                            let name = reader.GetString(exported.Name)
                            if name == "Empty`1" || name == "Leaf`1" || name == "Branch`3" {
                                throw InvalidDataException("incompatible fixed-array value definition " + name)
                            }
                        }
                    }
                    if !hasEmpty {
                        throw InvalidDataException("incompatible fixed-array value definition Empty`1")
                    }
                    if !hasLeaf {
                        throw InvalidDataException("incompatible fixed-array value definition Leaf`1")
                    }
                    if !hasBranch {
                        throw InvalidDataException("incompatible fixed-array value definition Branch`3")
                    }
                    return true
                }
            )
        }

        private func RequireDefinition(owner Assembly, name string, arity int32, names []string) Type {
            let definition = owner.GetType(Namespace + name)
            if definition == nil ||
                definition.Assembly != owner ||
                !definition.IsPublic ||
                !definition.IsValueType ||
                !definition.IsLayoutSequential ||
                !definition.IsGenericTypeDefinition ||
                definition.GetGenericArguments().Length != arity ||
                definition.IsByRefLike ||
                (definition.StructLayoutAttribute?.Pack ?? 0) != 0 ||
                (definition.StructLayoutAttribute?.Size ?? 0) != 0 {
                throw InvalidDataException("incompatible fixed-array value definition " + name)
            }
            let parameters = definition.GetGenericArguments()
            for var index = 0; index < parameters.Length; index++ {
                let expected = if index == 0 {
                    GenericParameterAttributes.None
                } else {
                    GenericParameterAttributes.NotNullableValueTypeConstraint |
                    GenericParameterAttributes.DefaultConstructorConstraint
                }
                if parameters[index].GenericParameterAttributes != expected {
                    throw InvalidDataException("incompatible fixed-array generic constraints " + name)
                }
                let constraints = parameters[index].GetGenericParameterConstraints()
                if constraints.Length > (
                    if index == 0 {
                        0
                    } else {
                        1
                    }
                ) ||
                    constraints.Length == 1 &&
                    constraints[0].FullName != "System.ValueType" ||
                    parameters[index]
                        .GetCustomAttributesData()
                        .Any(
                            (attribute CustomAttributeData) ->
                            attribute.AttributeType.FullName == "System.Runtime.CompilerServices.IsUnmanagedAttribute"
                        ) {
                    throw InvalidDataException("incompatible fixed-array constraint types " + name)
                }
            }
            let fields = definition
                .GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
                .OrderBy((field FieldInfo) -> field.MetadataToken)
                .ToArray()
            if fields.Length != names.Length {
                throw InvalidDataException("incompatible fixed-array value fields " + name)
            }
            for var index = 0; index < fields.Length; index++ {
                if fields[index].Name != names[index] ||
                    !fields[index].IsPublic ||
                    fields[index].IsInitOnly ||
                    fields[index].FieldType != parameters[
                        if arity == 1 {
                            0
                        } else {
                            index + 1
                        }
                    ] {
                    throw InvalidDataException("incompatible fixed-array field layout " + name)
                }
            }
            return definition
        }
    }
}
