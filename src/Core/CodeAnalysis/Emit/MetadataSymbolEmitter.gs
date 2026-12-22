// <copyright file="MetadataSymbolEmitter.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Emits ECMA-335 `AssemblyRef`, `TypeRef`, `TypeSpec`, `MemberRef`, and `MethodSpec`
/// rows and signature blobs directly from handle-backed symbols without `System.Type`
/// or reflection APIs (ADR-0209 PR 5).
/// @remarks Row creation is deterministic: caches are probed only and never enumerated.
/// Linear composite chains (arrays, pointers, modifiers, nullability wrappers) encode
/// iteratively so deeply nested signatures remain stack-safe.
internal class MetadataSymbolEmitter {
    private let metadata MetadataBuilder
    private let metadataRows MetadataRowInterner
    private let cache MetadataTokenCache
    private let imageSet ReferenceImageSet
    private let remaps GenericRemapState?
    private let userTokens UserTokenResolver?
    private let legacyModifierParity bool
    private let onAssemblyRefAdded((AssemblyIdentity, AssemblyReferenceHandle) -> void)?
    private let onTypeRefAdded((EntityHandle, string, string, TypeReferenceHandle) -> void)?
    private let onTypeSpecAdded(([]uint8, TypeSpecificationHandle) -> void)?

    /// Initializes a handle-backed symbol emitter over an existing metadata builder and token cache.
    /// @param metadata The target ECMA-335 metadata builder.
    /// @param metadataRows The row interner for `TypeSpec`, `MemberRef`, and `MethodSpec` rows.
    /// @param cache The per-emit token cache holding symbol-keyed tables.
    /// @param imageSet The reference image set owning imported definitions and well-known types.
    /// @param remaps Optional active generic remap state for source `VAR`/`MVAR` ordinals.
    /// @param userTokens Optional user-type resolver for source-declared generic type definitions.
    /// @param legacyModifierParity When `true`, reproduces today's reflection encoder modifier ordering and calling-convention shape for compare-mode parity (ADR-0209 §20 Q6).
    /// @param onAssemblyRefAdded Optional observer called whenever a new `AssemblyRef` row is written.
    /// @param onTypeRefAdded Optional observer called whenever a new `TypeRef` row is written.
    /// @param onTypeSpecAdded Optional observer called whenever a `TypeSpec` row is created, receiving its signature blob bytes.
    internal init(
        metadata MetadataBuilder,
        metadataRows MetadataRowInterner,
        cache MetadataTokenCache,
        imageSet ReferenceImageSet,
        remaps GenericRemapState? = nil,
        userTokens UserTokenResolver? = nil,
        legacyModifierParity bool = false,
        onAssemblyRefAdded((AssemblyIdentity, AssemblyReferenceHandle) -> void)? = nil,
        onTypeRefAdded((EntityHandle, string, string, TypeReferenceHandle) -> void)? = nil,
        onTypeSpecAdded(([]uint8, TypeSpecificationHandle) -> void)? = nil
    ) {
        this.metadata = metadata ?? throw ArgumentNullException(nameof(metadata))
        this.metadataRows = metadataRows ?? throw ArgumentNullException(nameof(metadataRows))
        this.cache = cache ?? throw ArgumentNullException(nameof(cache))
        this.imageSet = imageSet ?? throw ArgumentNullException(nameof(imageSet))
        this.remaps = remaps
        this.userTokens = userTokens
        this.legacyModifierParity = legacyModifierParity
        this.onAssemblyRefAdded = onAssemblyRefAdded
        this.onTypeRefAdded = onTypeRefAdded
        this.onTypeSpecAdded = onTypeSpecAdded
    }

    internal prop ImageSet ReferenceImageSet -> this.imageSet

    internal prop SystemRuntimeAssemblyRefHandle AssemblyReferenceHandle -> this.cache.SymbolSystemRuntimeAssemblyRef

    private prop CurrentRemapScope RemapScope -> this.remaps?.CurrentScope ?? default(RemapScope)

    /// Resolves or creates an `AssemblyRef` row directly from [`identity`](paramref).
    internal func GetAssemblyReference(
        identity AssemblyIdentity
    ) AssemblyReferenceHandle -> this.GetAssemblyReferenceCore(identity, isSystemRuntimeRemap: false)

    /// Resolves or creates the `System.Runtime` facade `AssemblyRef` row from the reference set
    /// without probing the host runtime (ADR-0209 §7d D2, decision Q5).
    internal func GetSystemRuntimeAssemblyReference(fallbackVersion Version? = nil) AssemblyReferenceHandle {
        if !this.cache.SymbolSystemRuntimeAssemblyRef.IsNil {
            return this.cache.SymbolSystemRuntimeAssemblyRef
        }
        let identity = ResolveSystemRuntimeIdentity(this.imageSet, fallbackVersion)
        return this.GetAssemblyReferenceCore(identity, isSystemRuntimeRemap: true)
    }

    private func GetAssemblyReferenceCore(
        identity AssemblyIdentity,
        isSystemRuntimeRemap bool
    ) AssemblyReferenceHandle {
        if this.cache.SymbolAssemblyRefs.TryGetValue(identity, out var existing) {
            if isSystemRuntimeRemap && this.cache.SymbolSystemRuntimeAssemblyRef.IsNil {
                this.cache.SymbolSystemRuntimeAssemblyRef = existing
            }
            return existing
        }
        // Production ImportedMemberRefFactory.GetAssemblyReference always emits an empty culture
        // on AssemblyRef rows; reproduce that in legacy parity mode (ADR-0209 §7d) while preserving
        // culture in faithful mode.
        let emittedIdentity = if this.legacyModifierParity && identity.CultureName.Length > 0 {
            AssemblyIdentity(identity.Name, identity.Version, string.Empty, identity.PublicKeyToken)
        } else {
            identity
        }
        if !object.ReferenceEquals(emittedIdentity, identity) &&
            this.cache.SymbolAssemblyRefs.TryGetValue(emittedIdentity, out var existingEmitted) {
            this.cache.SymbolAssemblyRefs[identity] = existingEmitted
            if isSystemRuntimeRemap && this.cache.SymbolSystemRuntimeAssemblyRef.IsNil {
                this.cache.SymbolSystemRuntimeAssemblyRef = existingEmitted
            }
            return existingEmitted
        }
        let handle = ImportedMemberRefFactory.AddAssemblyReferenceRow(this.metadata, emittedIdentity)
        this.cache.SymbolAssemblyRefs[identity] = handle
        if !object.ReferenceEquals(emittedIdentity, identity) {
            this.cache.SymbolAssemblyRefs[emittedIdentity] = handle
        }
        if isSystemRuntimeRemap {
            this.cache.SymbolSystemRuntimeAssemblyRef = handle
        }
        this.onAssemblyRefAdded?.Invoke(emittedIdentity, handle)
        return handle
    }

    /// Resolves or creates a `TypeRef` row directly from [`definition`](paramref),
    /// recursing over enclosing types for nested declarations and remapping
    /// `System.Private.CoreLib` base types to `System.Runtime` (ADR-0209 Q25).
    internal func GetTypeReference(definition MetadataTypeSymbol) TypeReferenceHandle {
        if this.cache.SymbolTypeRefs.TryGetValue(definition, out var existing) {
            return existing
        }
        var resolutionScope EntityHandle
        var namespaceName string
        if definition.EnclosingType is {} enclosing {
            resolutionScope = this.GetTypeReference(enclosing)
            namespaceName = string.Empty
        } else if ImportedMemberRefFactory.IsCoreLibBaseType(definition.Module.Identity.Name, definition.FullName) {
            resolutionScope = this.GetSystemRuntimeAssemblyReference(definition.Module.Identity.Version)
            namespaceName = definition.Namespace
        } else {
            resolutionScope = this.GetAssemblyReference(definition.Module.Identity)
            namespaceName = definition.Namespace
        }
        let handle = ImportedMemberRefFactory.AddTypeReferenceRow(
            this.metadata,
            resolutionScope,
            namespaceName,
            definition.Name
        )
        this.cache.SymbolTypeRefs[definition] = handle
        this.onTypeRefAdded?.Invoke(resolutionScope, namespaceName, definition.Name, handle)
        return handle
    }

    /// Resolves a `TypeRef` row for a tagged well-known type from the reference set.
    internal func TryGetWellKnownTypeReference(special SpecialType, out handle TypeReferenceHandle) bool {
        let resolved = this.imageSet.WellKnown.Get(special)
        if this.imageSet.GetTypeSymbol(resolved) is {} definition {
            handle = this.GetTypeReference(definition)
            return true
        }
        handle = default(TypeReferenceHandle)
        return false
    }

    /// Resolves a `TypeRef` row for a named well-known or reference-set type.
    internal func TryGetWellKnownTypeReference(fullName string, out handle TypeReferenceHandle) bool {
        let resolved = this.imageSet.WellKnown.TryGet(fullName) ?? this.imageSet.TryResolveVisibleName(fullName, false)
        if resolved != nil && this.imageSet.GetTypeSymbol(resolved) is {} definition {
            handle = this.GetTypeReference(definition)
            return true
        }
        handle = default(TypeReferenceHandle)
        return false
    }

    /// Resolves or creates a `TypeSpec` row for a composite symbol in the current remap scope.
    internal func GetTypeSpecification(type TypeSymbol) TypeSpecificationHandle {
        let remapScope = this.CurrentRemapScope
        let key = MetadataTokenCache.SymbolTypeSpecKey(type, remapScope)
        if this.cache.SymbolTypeSpecs.TryGetValue(key, out var existing) {
            return existing
        }
        let sigBlob = BlobBuilder()
        this.EncodeType(BlobEncoder(sigBlob).TypeSpecificationSignature(), type, applyRemaps: true)
        let handle = this.metadataRows.AddTypeSpecification(this.metadata.GetOrAddBlob(sigBlob))
        this.cache.SymbolTypeSpecs[key] = handle
        if this.onTypeSpecAdded is {} typeSpecObserver {
            typeSpecObserver(sigBlob.ToArray(), handle)
        }
        return handle
    }

    /// Returns a metadata handle (`TypeRef`, `TypeDef`, or `TypeSpec`) usable as a `MemberRef` parent.
    internal func GetTypeHandleForMember(type TypeSymbol) EntityHandle {
        var unwrapped = UnwrapNullabilityAndModifiersForParent(type)
        if unwrapped is MetadataTypeSymbol definition {
            return this.GetTypeReference(definition)
        }
        if TryGetBuiltInSpecialType(unwrapped, out var special) {
            return this.RequireWellKnownTypeReference(special, unwrapped.Name)
        }
        if unwrapped is StructSymbol structSym {
            let defSym = structSym.Definition ?? structSym
            if !this.cache.StructTypeDefs.TryGetValue(defSym, out var structDef) {
                throw InvalidOperationException("Struct '${defSym.Name}' has no emitted TypeDef.")
            }
            if !defSym.TypeParameters.IsDefaultOrEmpty {
                return this.GetTypeSpecification(unwrapped)
            }
            return structDef
        }
        if unwrapped is EnumSymbol enumSym {
            let defSym = enumSym.Definition ?? enumSym
            if !this.cache.EnumTypeDefs.TryGetValue(defSym, out var enumDef) {
                throw InvalidOperationException("Enum '${defSym.Name}' has no emitted TypeDef.")
            }
            if ReflectionMetadataEmitter.IsUserGenericEnumReference(enumSym) {
                return this.GetTypeSpecification(unwrapped)
            }
            return enumDef
        }
        if unwrapped is InterfaceSymbol ifaceSym {
            let defSym = ifaceSym.Definition ?? ifaceSym
            if !this.cache.InterfaceTypeDefs.TryGetValue(defSym, out var ifaceDef) {
                throw InvalidOperationException("Interface '${defSym.Name}' has no emitted TypeDef.")
            }
            if !defSym.TypeParameters.IsDefaultOrEmpty {
                return this.GetTypeSpecification(unwrapped)
            }
            return ifaceDef
        }
        if unwrapped is DelegateTypeSymbol delegateSym {
            let defSym = delegateSym.Definition ?? delegateSym
            if !this.cache.DelegateTypeDefs.TryGetValue(defSym, out var delegateDef) {
                throw InvalidOperationException("Delegate '${defSym.Name}' has no emitted TypeDef.")
            }
            if !defSym.TypeParameters.IsDefaultOrEmpty {
                return this.GetTypeSpecification(unwrapped)
            }
            return delegateDef
        }
        return this.GetTypeSpecification(unwrapped)
    }

    /// Resolves or creates a `MemberRef` row for [`method`](paramref) (including `.ctor`) on
    /// [`containingType`](paramref) (or `method.Owner` when `nil`), encoding the open signature
    /// so declaring-type and method generic parameters remain `!N` / `!!N` per ECMA-335 II.23.2.1.
    internal func GetMethodReference(
        method MetadataMethodSymbol,
        containingType TypeSymbol? = nil
    ) MemberReferenceHandle {
        let effectiveParent = containingType ?? method.Owner
        let remapScope = this.CurrentRemapScope
        let key = MetadataTokenCache.SymbolMethodRefKey(effectiveParent, method, remapScope)
        if this.cache.SymbolMethodRefs.TryGetValue(key, out var existing) {
            return existing
        }
        let parent = this.GetTypeHandleForMember(effectiveParent)
        let sigBlob = BlobBuilder()
        this.EncodeMethodSignature(sigBlob, method)
        let handle = this.metadataRows.AddMemberReference(
            parent: parent,
            name: this.metadata.GetOrAddString(method.Name),
            signature: this.metadata.GetOrAddBlob(sigBlob)
        )
        this.cache.SymbolMethodRefs[key] = handle
        return handle
    }

    /// Resolves a callable handle (`MemberRef` or `MethodSpec`) for [`method`](paramref).
    /// When [`methodTypeArguments`](paramref) is non-empty, wraps the open `MemberRef` in a `MethodSpec`.
    internal func GetMethodEntityHandle(
        method MetadataMethodSymbol,
        containingType TypeSymbol? = nil,
        methodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) EntityHandle {
        if method.GenericParameters.Parameters.IsEmpty || methodTypeArguments.IsDefaultOrEmpty {
            return this.GetMethodReference(method, containingType)
        }
        if methodTypeArguments.Length != method.GenericParameters.Parameters.Length {
            throw ArgumentException(
                "Generic method '${method.Owner.FullName}.${method.Name}' expects ${method.GenericParameters.Parameters.Length} type argument(s), got ${methodTypeArguments.Length}.",
                nameof(methodTypeArguments)
            )
        }
        let effectiveParent = containingType ?? method.Owner
        let remapScope = this.CurrentRemapScope
        let key = MetadataTokenCache.SymbolMethodSpecKey(effectiveParent, method, methodTypeArguments, remapScope)
        if this.cache.SymbolMethodSpecs.TryGetValue(key, out var existing) {
            return existing
        }
        let openRef = this.GetMethodReference(method, containingType)
        let specBlob = BlobBuilder()
        let argsEncoder = BlobEncoder(specBlob).MethodSpecificationSignature(methodTypeArguments.Length)
        for arg in methodTypeArguments {
            this.EncodeType(argsEncoder.AddArgument(), arg, applyRemaps: true)
        }
        let spec = this.metadataRows.AddMethodSpecification(openRef, this.metadata.GetOrAddBlob(specBlob))
        this.cache.SymbolMethodSpecs[key] = spec
        return spec
    }

    /// Resolves or creates a `MemberRef` row for [`field`](paramref) on [`containingType`](paramref)
    /// (or `field.Owner` when `nil`), encoding the open field signature so declaring-type generic
    /// parameters remain `!N`.
    internal func GetFieldReference(field MetadataFieldSymbol, containingType TypeSymbol? = nil) MemberReferenceHandle {
        let effectiveParent = containingType ?? field.Owner
        let remapScope = this.CurrentRemapScope
        let key = MetadataTokenCache.SymbolFieldRefKey(effectiveParent, field, remapScope)
        if this.cache.SymbolFieldRefs.TryGetValue(key, out var existing) {
            return existing
        }
        let parent = this.GetTypeHandleForMember(effectiveParent)
        let sigBlob = BlobBuilder()
        this.EncodeFieldSignature(sigBlob, field)
        let handle = this.metadataRows.AddMemberReference(
            parent: parent,
            name: this.metadata.GetOrAddString(field.Name),
            signature: this.metadata.GetOrAddBlob(sigBlob)
        )
        this.cache.SymbolFieldRefs[key] = handle
        return handle
    }

    /// Encodes the open ECMA-335 `MethodSignature` blob for [`method`](paramref).
    internal func EncodeMethodSignature(sigBlob BlobBuilder, method MetadataMethodSymbol) {
        let sig = method.Signature
        let convention = if this.legacyModifierParity {
            SignatureCallingConvention.Default
        } else {
            sig.Header.CallingConvention
        }
        let genericCount = method.GenericParameters.Parameters.Length
        let encoder = BlobEncoder(sigBlob).MethodSignature(
            convention: convention,
            genericParameterCount: genericCount,
            isInstanceMethod: sig.HasThis
        )
        encoder.Parameters(
            sig.Parameters.Length,
            returnType: (r ReturnTypeEncoder) -> this.EncodeReturnType(r, sig.ReturnType, applyRemaps: false),
            parameters: (ps ParametersEncoder) -> {
                for parameter in sig.Parameters {
                    this.EncodeParameterType(ps.AddParameter(), parameter.Type, applyRemaps: false)
                }
            }
        )
    }

    /// Encodes the open ECMA-335 `PropertySignature` blob for [`property`](paramref).
    internal func EncodePropertySignature(sigBlob BlobBuilder, property MetadataPropertySymbol) {
        let sig = property.Signature
        let encoder = BlobEncoder(sigBlob).PropertySignature(isInstanceProperty: sig.HasThis)
        encoder.Parameters(
            sig.Parameters.Length,
            returnType: (r ReturnTypeEncoder) -> this.EncodeReturnType(r, sig.ReturnType, applyRemaps: false),
            parameters: (ps ParametersEncoder) -> {
                for parameter in sig.Parameters {
                    this.EncodeParameterType(ps.AddParameter(), parameter.Type, applyRemaps: false)
                }
            }
        )
    }

    /// Encodes the open ECMA-335 `FieldSignature` blob for [`field`](paramref),
    /// including C# 11 `ref` fields (`ELEMENT_TYPE_BYREF`).
    internal func EncodeFieldSignature(sigBlob BlobBuilder, field MetadataFieldSymbol) {
        let enc = BlobEncoder(sigBlob).FieldSignature()
        let modifiers = MetadataModifiers.Of(field.FieldType)
        let core = MetadataModifiers.Strip(field.FieldType)
        if !this.legacyModifierParity && !modifiers.IsEmpty {
            this.WriteModifiersInBlobOrder(enc.CustomModifiers(), modifiers)
        }
        if core is ByRefTypeSymbol byRef {
            enc.Builder.WriteByte(uint8(SignatureTypeCode.ByReference))
            this.EncodeType(enc, byRef.PointeeType, applyRemaps: false)
            return
        }
        this.EncodeType(enc, core, applyRemaps: false)
    }

    /// Encodes a return-type slot (handling custom modifiers, `void`, and `byref`).
    internal func EncodeReturnType(encoder ReturnTypeEncoder, type TypeSymbol, applyRemaps bool = true) {
        let modifiers = MetadataModifiers.Of(type)
        let core = MetadataModifiers.Strip(type)
        if core == TypeSymbol.Void || IsCoreVoidDefinition(core) {
            if !modifiers.IsEmpty {
                this.WritePositionModifiers(encoder.CustomModifiers(), modifiers, requiredOnlyInLegacy: true)
            }
            encoder.Void()
            return
        }
        if core is ByRefTypeSymbol byRef {
            if !modifiers.IsEmpty {
                this.WritePositionModifiers(encoder.CustomModifiers(), modifiers, requiredOnlyInLegacy: true)
            }
            this.EncodeType(encoder.Type(isByRef: true), byRef.PointeeType, applyRemaps)
            return
        }
        if !modifiers.IsEmpty && !this.legacyModifierParity {
            this.WriteModifiersInBlobOrder(encoder.CustomModifiers(), modifiers)
        }
        this.EncodeType(encoder.Type(isByRef: false), core, applyRemaps)
    }

    /// Encodes a parameter-type slot (handling custom modifiers and `byref`).
    internal func EncodeParameterType(encoder ParameterTypeEncoder, type TypeSymbol, applyRemaps bool = true) {
        let modifiers = MetadataModifiers.Of(type)
        let core = MetadataModifiers.Strip(type)
        if !modifiers.IsEmpty {
            this.WritePositionModifiers(encoder.CustomModifiers(), modifiers, requiredOnlyInLegacy: false)
        }
        if core is ByRefTypeSymbol byRef {
            this.EncodeType(encoder.Type(isByRef: true), byRef.PointeeType, applyRemaps)
        } else {
            this.EncodeType(encoder.Type(isByRef: false), core, applyRemaps)
        }
    }

    /// Encodes [`type`](paramref) into [`encoder`](paramref) directly from symbols.
    /// Linear chains (arrays, pointers, modifiers, nullability wrappers) unwind iteratively
    /// so deep jagged arrays and nested pointer chains stay stack-safe.
    internal func EncodeType(encoder SignatureTypeEncoder, type TypeSymbol?, applyRemaps bool = true) {
        if type == nil {
            throw NotSupportedException("Cannot encode signature for a null type symbol.")
        }
        var currentEncoder = encoder
        var current TypeSymbol = type
        var pendingArrayShapes List[(Shape ArrayShapeEncoder, Rank int32)]? = nil

        // Iteratively peel linear prefixes (nullability wrappers, custom modifiers, arrays, pointers,
        // value-type Nullable<T>) so arbitrarily deep chains use O(1) call-stack frames.
        while true {
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current is MetadataModifiedTypeSymbol modified {
                if !this.legacyModifierParity && !modified.Modifiers.IsEmpty {
                    this.WriteModifiersInBlobOrder(currentEncoder.CustomModifiers(), modified.Modifiers)
                }
                current = modified.Unmodified
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                let unwrappedUnderlying = StripModifiersAndAnnotations(nullableUnderlying)
                if unwrappedUnderlying is MetadataFunctionPointerTypeSymbol or FunctionPointerTypeSymbol {
                    let nullableRef = this.RequireWellKnownTypeReference(SpecialType.Nullable, "System.Nullable`1")
                    let gi = currentEncoder.GenericInstantiation(
                        nullableRef,
                        genericArgumentCount: 1,
                        isValueType: true
                    )
                    gi.AddArgument().IntPtr()
                    EmitPendingArrayShapes(pendingArrayShapes)
                    return
                }
                if IsValueTypeNullableLowering(nullableUnderlying) {
                    let nullableRef = this.RequireWellKnownTypeReference(SpecialType.Nullable, "System.Nullable`1")
                    let gi = currentEncoder.GenericInstantiation(
                        nullableRef,
                        genericArgumentCount: 1,
                        isValueType: true
                    )
                    currentEncoder = gi.AddArgument()
                    current = nullableUnderlying
                    continue
                }
                current = nullableUnderlying
                continue
            }
            if current is PointerTypeSymbol pointer {
                currentEncoder = currentEncoder.Pointer()
                if pointer.PointeeType == TypeSymbol.Void || IsCoreVoidDefinition(pointer.PointeeType) {
                    currentEncoder.Builder.WriteByte(uint8(SignatureTypeCode.Void))
                    EmitPendingArrayShapes(pendingArrayShapes)
                    return
                }
                current = pointer.PointeeType
                continue
            }
            if current is MetadataArrayTypeSymbol mdArray {
                if mdArray.IsVector {
                    currentEncoder = currentEncoder.SZArray()
                } else {
                    currentEncoder.Array(out var elementEncoder, out var shapeEncoder)
                    pendingArrayShapes ??= List[(Shape ArrayShapeEncoder, Rank int32)]()
                    pendingArrayShapes.Add((shapeEncoder, 1))
                    currentEncoder = elementEncoder
                }
                current = mdArray.ElementType
                continue
            }
            if current is ArrayTypeSymbol fixedArray {
                currentEncoder = currentEncoder.SZArray()
                current = fixedArray.ElementType
                continue
            }
            if current is SliceTypeSymbol slice {
                currentEncoder = currentEncoder.SZArray()
                current = slice.ElementType
                continue
            }
            if current is RectangularArrayTypeSymbol rectangular {
                currentEncoder.Array(out var elementEncoder, out var shapeEncoder)
                pendingArrayShapes ??= List[(Shape ArrayShapeEncoder, Rank int32)]()
                pendingArrayShapes.Add((shapeEncoder, rectangular.Rank))
                currentEncoder = elementEncoder
                current = rectangular.ElementType
                continue
            }
            break
        }

        if current is ByRefTypeSymbol byRef {
            throw InvalidOperationException(
                "Cannot encode '*${byRef.PointeeType.Name}' as a non-byref signature slot; " +
                    "use the parent encoder's Type(isByRef: true) overload."
            )
        }
        if TryEncodeBuiltInPrimitive(currentEncoder, current) {
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if object.ReferenceEquals(current, TypeSymbol.Decimal) {
            let decimalRef = this.RequireWellKnownTypeReference(SpecialType.Decimal, "System.Decimal")
            currentEncoder.Type(decimalRef, isValueType: true)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is TypeParameterSymbol tp {
            this.EncodeTypeParameter(currentEncoder, tp, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is MetadataTypeSymbol definition {
            if definition.Module.IsCoreLibrary &&
                TryEncodeCorePrimitiveByFullName(currentEncoder, definition.FullName) {
                EmitPendingArrayShapes(pendingArrayShapes)
                return
            }
            if !definition.TypeParameters.IsEmpty {
                // Open generic definition used as a signature type encodes as
                // GENERICINST over its own type parameters (matching SignatureEncoder.EncodeClrType).
                let defRef = this.GetTypeReference(definition)
                let gi = currentEncoder.GenericInstantiation(
                    defRef,
                    definition.TypeParameters.Length,
                    isValueType: definition.Kinds.IsValueType
                )
                for defTp in definition.TypeParameters {
                    this.EncodeType(gi.AddArgument(), defTp, applyRemaps)
                }
            } else {
                currentEncoder.Type(this.GetTypeReference(definition), isValueType: definition.Kinds.IsValueType)
            }
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            let defRef = this.GetTypeReference(constructed.Definition)
            let gi = currentEncoder.GenericInstantiation(
                defRef,
                constructed.TypeArguments.Length,
                isValueType: constructed.Definition.Kinds.IsValueType
            )
            for arg in constructed.TypeArguments {
                this.EncodeType(gi.AddArgument(), arg, applyRemaps)
            }
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is MetadataFunctionPointerTypeSymbol mdFnPtr {
            this.EncodeMetadataFunctionPointer(currentEncoder, mdFnPtr, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is FunctionPointerTypeSymbol fnPtr {
            this.EncodeSourceFunctionPointer(currentEncoder, fnPtr, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is TupleTypeSymbol tuple {
            this.EncodeTupleType(currentEncoder, tuple.ElementTypes, 0, tuple.Arity, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is MapTypeSymbol mapSym {
            let dictRef = this.RequireWellKnownTypeReferenceByName("System.Collections.Generic.Dictionary`2")
            let gi = currentEncoder.GenericInstantiation(dictRef, genericArgumentCount: 2, isValueType: false)
            this.EncodeType(gi.AddArgument(), mapSym.KeyType, applyRemaps)
            this.EncodeType(gi.AddArgument(), mapSym.ValueType, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is SequenceTypeSymbol seqSym {
            let enumRef = this.RequireWellKnownTypeReferenceByName("System.Collections.Generic.IEnumerable`1")
            let gi = currentEncoder.GenericInstantiation(enumRef, genericArgumentCount: 1, isValueType: false)
            this.EncodeType(gi.AddArgument(), seqSym.ElementType, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is AsyncSequenceTypeSymbol asyncSeqSym {
            let asyncEnumRef = this.RequireWellKnownTypeReferenceByName("System.Collections.Generic.IAsyncEnumerable`1")
            let gi = currentEncoder.GenericInstantiation(asyncEnumRef, genericArgumentCount: 1, isValueType: false)
            this.EncodeType(gi.AddArgument(), asyncSeqSym.ElementType, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is ChannelTypeSymbol channelSym {
            let channelFullName = switch channelSym.Direction {
                case ChannelDirection.In: "System.Threading.Channels.ChannelReader`1"
                case ChannelDirection.Out: "System.Threading.Channels.ChannelWriter`1"
                default: "System.Threading.Channels.Channel`1"
            }
            let channelRef = this.RequireWellKnownTypeReferenceByName(channelFullName)
            let gi = currentEncoder.GenericInstantiation(channelRef, genericArgumentCount: 1, isValueType: false)
            this.EncodeType(gi.AddArgument(), channelSym.ElementType, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is FunctionTypeSymbol fnSym {
            this.EncodeFunctionType(currentEncoder, fnSym, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is StructSymbol structSym {
            this.EncodeSourceStruct(currentEncoder, structSym, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is EnumSymbol enumSym {
            this.EncodeSourceEnum(currentEncoder, enumSym, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is InterfaceSymbol ifaceSym {
            this.EncodeSourceInterface(currentEncoder, ifaceSym, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        if current is DelegateTypeSymbol delegateSym {
            this.EncodeSourceDelegate(currentEncoder, delegateSym, applyRemaps)
            EmitPendingArrayShapes(pendingArrayShapes)
            return
        }
        throw NotSupportedException("Cannot encode handle-backed signature for type '${current.Name}'.")
    }

    private func EncodeTypeParameter(encoder SignatureTypeEncoder, tp TypeParameterSymbol, applyRemaps bool) {
        if applyRemaps && this.remaps is {} activeRemaps {
            if activeRemaps.ActiveIteratorStateMachineRemap is {} smRemap &&
                smRemap.TryGetValue(tp, out var classOrdinal) {
                encoder.GenericTypeParameter(classOrdinal)
                return
            }
            if activeRemaps.ActiveLambdaMethodTypeParamRemap is {} lambdaRemap &&
                lambdaRemap.TryGetValue(tp, out var lambdaMethodOrdinal) {
                encoder.GenericMethodTypeParameter(lambdaMethodOrdinal)
                return
            }
        }
        if tp.IsMethodTypeParameter {
            encoder.GenericMethodTypeParameter(tp.Ordinal)
        } else {
            encoder.GenericTypeParameter(tp.Ordinal)
        }
    }

    private func EncodeMetadataFunctionPointer(
        encoder SignatureTypeEncoder,
        fnPtr MetadataFunctionPointerTypeSymbol,
        applyRemaps bool
    ) {
        var attributes = FunctionPointerAttributes.None
        if fnPtr.Header.IsInstance {
            attributes = if fnPtr.Header.HasExplicitThis {
                FunctionPointerAttributes.HasExplicitThis
            } else {
                FunctionPointerAttributes.HasThis
            }
        }
        let sig = encoder.FunctionPointer(fnPtr.Header.CallingConvention, attributes, 0)
        sig.Parameters(fnPtr.ParameterTypes.Length, out var retEnc, out var paramsEnc)
        // Calling-convention modopts sit on the return type in blob order.
        let returnModifiers = MetadataModifiers.Of(fnPtr.ReturnType)
        let returnCore = MetadataModifiers.Strip(fnPtr.ReturnType)
        if !returnModifiers.IsEmpty {
            if !this.legacyModifierParity {
                this.WriteModifiersInBlobOrder(retEnc.CustomModifiers(), returnModifiers)
            } else if fnPtr.Header.CallingConvention == SignatureCallingConvention.Unmanaged {
                // Match FunctionPointerTypeSymbol.FromClrSignature + SignatureEncoder.EncodeCallConvModifiers:
                // only optional CallConv* return modifiers survive on an extended Unmanaged pointer;
                // managed and legacy-convention pointers drop non-calling-convention return modifiers.
                var modEnc = retEnc.CustomModifiers()
                for modifier in returnModifiers {
                    if !modifier.IsRequired && MetadataModifiers.IsCallingConvention(modifier.Type) {
                        modEnc = modEnc.AddModifier(this.GetModifierTypeHandle(modifier.Type), isOptional: true)
                    }
                }
            }
        }
        if returnCore == TypeSymbol.Void || IsCoreVoidDefinition(returnCore) {
            retEnc.Void()
        } else if returnCore is ByRefTypeSymbol byRefRet {
            this.EncodeType(retEnc.Type(isByRef: true), byRefRet.PointeeType, applyRemaps)
        } else {
            this.EncodeType(retEnc.Type(isByRef: false), returnCore, applyRemaps)
        }
        let hasVarArgsSentinel = fnPtr.Header.CallingConvention == SignatureCallingConvention.VarArgs &&
            fnPtr.RequiredParameterCount < fnPtr.ParameterTypes.Length
        var varArgsEncoder = default(ParametersEncoder)
        for var i = 0; i < fnPtr.ParameterTypes.Length; i++ {
            if hasVarArgsSentinel && i == fnPtr.RequiredParameterCount {
                varArgsEncoder = paramsEnc.StartVarArgs()
            }
            let paramEncoder = if hasVarArgsSentinel && i >= fnPtr.RequiredParameterCount {
                varArgsEncoder.AddParameter()
            } else {
                paramsEnc.AddParameter()
            }
            let paramType = fnPtr.ParameterTypes[i]
            if this.legacyModifierParity {
                let paramCore = MetadataModifiers.Strip(paramType)
                if paramCore is ByRefTypeSymbol byRefParam {
                    this.EncodeType(paramEncoder.Type(isByRef: true), byRefParam.PointeeType, applyRemaps)
                } else {
                    this.EncodeType(paramEncoder.Type(isByRef: false), paramCore, applyRemaps)
                }
            } else {
                this.EncodeParameterType(paramEncoder, paramType, applyRemaps)
            }
        }
    }

    private func EncodeSourceFunctionPointer(
        encoder SignatureTypeEncoder,
        fnPtr FunctionPointerTypeSymbol,
        applyRemaps bool
    ) {
        let convention = SignatureEncoder.FunctionPointerCallingConvention(fnPtr)
        let sig = encoder.FunctionPointer(convention, FunctionPointerAttributes.None, 0)
        sig.Parameters(fnPtr.ParameterTypes.Length, out var retEnc, out var paramsEnc)
        if fnPtr.IsUnmanagedExtended && !fnPtr.UnmanagedConventions.IsDefaultOrEmpty {
            var modifiers = retEnc.CustomModifiers()
            for convName in fnPtr.UnmanagedConventions {
                let callConvRef = this.RequireWellKnownTypeReferenceByName(
                    "System.Runtime.CompilerServices.CallConv" + convName
                )
                modifiers = modifiers.AddModifier(callConvRef, isOptional: true)
            }
        }
        if fnPtr.ReturnType == TypeSymbol.Void {
            retEnc.Void()
        } else if fnPtr.ReturnType is ByRefTypeSymbol byRefRet {
            this.EncodeType(retEnc.Type(isByRef: true), byRefRet.PointeeType, applyRemaps)
        } else {
            this.EncodeType(retEnc.Type(isByRef: false), fnPtr.ReturnType, applyRemaps)
        }
        for paramType in fnPtr.ParameterTypes {
            this.EncodeParameterType(paramsEnc.AddParameter(), paramType, applyRemaps)
        }
    }

    private func EncodeTupleType(
        encoder SignatureTypeEncoder,
        elementTypes ImmutableArray[TypeSymbol],
        start int32,
        count int32,
        applyRemaps bool
    ) {
        let physicalArity = if count <= 7 {
            count
        } else {
            8
        }
        let special = cast[SpecialType](cast[int32](SpecialType.ValueTuple1) + physicalArity - 1)
        let tupleRef = this.RequireWellKnownTypeReference(special, "System.ValueTuple`${physicalArity}")
        let gi = encoder.GenericInstantiation(tupleRef, physicalArity, isValueType: true)
        let directCount = Math.Min(count, 7)
        for var i = 0; i < directCount; i++ {
            this.EncodeType(gi.AddArgument(), elementTypes[start + i], applyRemaps)
        }
        if count > 7 {
            this.EncodeTupleType(gi.AddArgument(), elementTypes, start + 7, count - 7, applyRemaps)
        }
    }

    private func EncodeFunctionType(encoder SignatureTypeEncoder, fnType FunctionTypeSymbol, applyRemaps bool) {
        let isVoid = FunctionTypeSymbol.IsVoidReturn(fnType.ReturnType)
        let arity = fnType.ParameterTypes.Length
        if isVoid && arity == 0 {
            let actionRef = this.RequireWellKnownTypeReferenceByName("System.Action")
            encoder.Type(actionRef, isValueType: false)
            return
        }
        let typeName = if isVoid {
            "System.Action`" + arity.ToString(CultureInfo.InvariantCulture)
        } else {
            "System.Func`" + (arity + 1).ToString(CultureInfo.InvariantCulture)
        }
        let openRef = this.RequireWellKnownTypeReferenceByName(typeName)
        let typeArgCount = arity +
            (
                if isVoid {
                    0
                } else {
                    1
                }
            )
        let gi = encoder.GenericInstantiation(openRef, typeArgCount, isValueType: false)
        for var i = 0; i < arity; i++ {
            this.EncodeType(gi.AddArgument(), fnType.ParameterTypes[i], applyRemaps)
        }
        if !isVoid {
            this.EncodeType(gi.AddArgument(), fnType.ReturnType, applyRemaps)
        }
    }

    private func EncodeSourceStruct(encoder SignatureTypeEncoder, structSym StructSymbol, applyRemaps bool) {
        let defSym = structSym.Definition ?? structSym
        if !this.cache.StructTypeDefs.TryGetValue(defSym, out var typeDef) {
            throw InvalidOperationException("Struct '${defSym.Name}' has no emitted TypeDef.")
        }
        if ReflectionMetadataEmitter.IsUserGenericTypeReference(structSym) {
            let typeArgs = if this.userTokens != nil {
                this.userTokens.ResolveUserStructTypeSpecArguments(structSym, defSym)
            } else if !structSym.TypeArguments.IsDefaultOrEmpty {
                structSym.TypeArguments
            } else {
                defSym.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()
            }
            let gi = encoder.GenericInstantiation(typeDef, typeArgs.Length, isValueType: !defSym.IsClass)
            for arg in typeArgs {
                this.EncodeType(gi.AddArgument(), arg, applyRemaps)
            }
        } else {
            encoder.Type(typeDef, isValueType: !defSym.IsClass)
        }
    }

    private func EncodeSourceEnum(encoder SignatureTypeEncoder, enumSym EnumSymbol, applyRemaps bool) {
        let defSym = enumSym.Definition ?? enumSym
        if !this.cache.EnumTypeDefs.TryGetValue(defSym, out var enumTypeDef) {
            throw InvalidOperationException("Enum '${defSym.Name}' has no emitted TypeDef.")
        }
        if ReflectionMetadataEmitter.IsUserGenericEnumReference(enumSym) {
            let typeArgs = if this.userTokens != nil {
                this.userTokens.ResolveUserEnumTypeSpecArguments(enumSym, defSym)
            } else {
                enumSym.EnclosingTypeArguments
            }
            let gi = encoder.GenericInstantiation(enumTypeDef, typeArgs.Length, isValueType: true)
            for arg in typeArgs {
                this.EncodeType(gi.AddArgument(), arg, applyRemaps)
            }
        } else {
            encoder.Type(enumTypeDef, isValueType: true)
        }
    }

    private func EncodeSourceInterface(encoder SignatureTypeEncoder, ifaceSym InterfaceSymbol, applyRemaps bool) {
        let defSym = ifaceSym.Definition ?? ifaceSym
        if !this.cache.InterfaceTypeDefs.TryGetValue(defSym, out var ifaceDef) {
            throw InvalidOperationException("Interface '${defSym.Name}' has no emitted TypeDef.")
        }
        if ReflectionMetadataEmitter.IsUserGenericInterfaceReference(ifaceSym) {
            let typeArgs = if this.userTokens != nil {
                this.userTokens.ResolveUserInterfaceTypeSpecArguments(ifaceSym, defSym)
            } else if !ifaceSym.TypeArguments.IsDefaultOrEmpty {
                ifaceSym.TypeArguments
            } else {
                defSym.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()
            }
            let gi = encoder.GenericInstantiation(ifaceDef, typeArgs.Length, isValueType: false)
            for arg in typeArgs {
                this.EncodeType(gi.AddArgument(), arg, applyRemaps)
            }
        } else {
            encoder.Type(ifaceDef, isValueType: false)
        }
    }

    private func EncodeSourceDelegate(encoder SignatureTypeEncoder, delegateSym DelegateTypeSymbol, applyRemaps bool) {
        let defSym = delegateSym.Definition ?? delegateSym
        if !this.cache.DelegateTypeDefs.TryGetValue(defSym, out var delegateDef) {
            throw InvalidOperationException("Delegate '${defSym.Name}' has no emitted TypeDef.")
        }
        if defSym.TypeParameters.IsDefaultOrEmpty {
            encoder.Type(delegateDef, isValueType: false)
        } else {
            let typeArgs = ReflectionMetadataEmitter.ResolveDelegateTypeArguments(delegateSym)
            let gi = encoder.GenericInstantiation(delegateDef, typeArgs.Length, isValueType: false)
            for arg in typeArgs {
                this.EncodeType(gi.AddArgument(), arg, applyRemaps)
            }
        }
    }

    private func WritePositionModifiers(
        modifiersEncoder CustomModifiersEncoder,
        modifiers ImmutableArray[MetadataCustomModifier],
        requiredOnlyInLegacy bool
    ) {
        if !this.legacyModifierParity {
            this.WriteModifiersInBlobOrder(modifiersEncoder, modifiers)
            return
        }
        // Reflection's GetRequiredCustomModifiers / GetOptionalCustomModifiers return each kind
        // in reverse blob order, and SignatureEncoder writes all required modifiers then all optional
        // modifiers (required-only on void/byref return slots; ADR-0209 §15 & §20 Q6).
        var enc = modifiersEncoder
        for var i = modifiers.Length - 1; i >= 0; i-- {
            if modifiers[i].IsRequired {
                enc = enc.AddModifier(this.GetModifierTypeHandle(modifiers[i].Type), isOptional: false)
            }
        }
        if !requiredOnlyInLegacy {
            for var i = modifiers.Length - 1; i >= 0; i-- {
                if !modifiers[i].IsRequired {
                    enc = enc.AddModifier(this.GetModifierTypeHandle(modifiers[i].Type), isOptional: true)
                }
            }
        }
    }

    private func WriteModifiersInBlobOrder(
        modifiersEncoder CustomModifiersEncoder,
        modifiers ImmutableArray[MetadataCustomModifier]
    ) {
        var enc = modifiersEncoder
        for modifier in modifiers {
            enc = enc.AddModifier(this.GetModifierTypeHandle(modifier.Type), isOptional: !modifier.IsRequired)
        }
    }

    private func GetModifierTypeHandle(modifierType TypeSymbol) EntityHandle {
        if modifierType is MetadataTypeSymbol definition {
            return this.GetTypeReference(definition)
        }
        return this.GetTypeHandleForMember(modifierType)
    }

    private func RequireWellKnownTypeReference(special SpecialType, displayName string) TypeReferenceHandle {
        if this.TryGetWellKnownTypeReference(special, out var handle) {
            return handle
        }
        throw InvalidOperationException(
            "Well-known type '${displayName}' (${special}) is not available in the reference image set."
        )
    }

    private func RequireWellKnownTypeReferenceByName(fullName string) TypeReferenceHandle {
        if this.TryGetWellKnownTypeReference(fullName, out var handle) {
            return handle
        }
        throw InvalidOperationException("Well-known type '${fullName}' is not available in the reference image set.")
    }

    shared {
        private let NetPublicKeyToken ImmutableArray[uint8] = ImmutableArray.Create(
            uint8(0xb0),
            uint8(0x3f),
            uint8(0x5f),
            uint8(0x7f),
            uint8(0x11),
            uint8(0xd5),
            uint8(0x0a),
            uint8(0x3a)
        )

        /// Resolves the `System.Runtime` facade identity from the reference image set (ADR-0209 §7d D2).
        internal func ResolveSystemRuntimeIdentity(
            imageSet ReferenceImageSet,
            fallbackVersion Version? = nil
        ) AssemblyIdentity {
            if imageSet.FindModule("System.Runtime") is {} runtimeModule {
                return runtimeModule.Identity
            }
            let version = fallbackVersion ??
                imageSet.WellKnown.Get(SpecialType.Object).Module?.Identity.Version ??
                Version(0, 0, 0, 0)
            return AssemblyIdentity("System.Runtime", version, string.Empty, NetPublicKeyToken)
        }

        private func EmitPendingArrayShapes(pending List[(Shape ArrayShapeEncoder, Rank int32)]?) {
            if pending == nil {
                return
            }
            for var i = pending.Count - 1; i >= 0; i-- {
                let entry = pending[i]
                let lowerBounds = if entry.Rank == 1 {
                    ImmutableArray[int32].Empty
                } else {
                    Enumerable.Repeat(0, entry.Rank).ToImmutableArray()
                }
                entry.Shape.Shape(entry.Rank, ImmutableArray[int32].Empty, lowerBounds)
            }
        }

        private func UnwrapNullabilityAndModifiersForParent(type TypeSymbol) TypeSymbol {
            var current = type
            while true {
                if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                    current = platformUnderlying
                    continue
                }
                if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                    current = annotatedBase
                    continue
                }
                if current is MetadataModifiedTypeSymbol modified {
                    current = modified.Unmodified
                    continue
                }
                if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                    !IsValueTypeNullableLowering(nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                return current
            }
        }

        private func IsValueTypeNullableLowering(inner TypeSymbol) bool {
            let core = StripModifiersAndAnnotations(inner)
            if core is TypeParameterSymbol tp {
                return tp.HasValueTypeConstraint
            }
            if core is MetadataTypeSymbol md {
                return md.Kinds.IsValueType
            }
            if core is ConstructedMetadataTypeSymbol cmd {
                return cmd.Definition.Kinds.IsValueType
            }
            if core is MetadataFunctionPointerTypeSymbol or FunctionPointerTypeSymbol {
                return true
            }
            if core is StructSymbol s {
                return !s.IsClass
            }
            if core is EnumSymbol || core is TupleTypeSymbol {
                return true
            }
            if IsBuiltInValueType(core) {
                return true
            }
            if core is ImportedTypeSymbol imported {
                return imported.IsValueType
            }
            return false
        }

        private func IsBuiltInValueType(type TypeSymbol) bool -> object.ReferenceEquals(type, TypeSymbol.Bool) ||
            object.ReferenceEquals(type, TypeSymbol.Char) ||
            object.ReferenceEquals(type, TypeSymbol.Int8) ||
            object.ReferenceEquals(type, TypeSymbol.UInt8) ||
            object.ReferenceEquals(type, TypeSymbol.Int16) ||
            object.ReferenceEquals(type, TypeSymbol.UInt16) ||
            object.ReferenceEquals(type, TypeSymbol.Int32) ||
            object.ReferenceEquals(type, TypeSymbol.UInt32) ||
            object.ReferenceEquals(type, TypeSymbol.Int64) ||
            object.ReferenceEquals(type, TypeSymbol.UInt64) ||
            object.ReferenceEquals(type, TypeSymbol.NInt) ||
            object.ReferenceEquals(type, TypeSymbol.NUInt) ||
            object.ReferenceEquals(type, TypeSymbol.Float32) ||
            object.ReferenceEquals(type, TypeSymbol.Float64) ||
            object.ReferenceEquals(type, TypeSymbol.Decimal)

        private func IsCoreVoidDefinition(type TypeSymbol) bool -> type is MetadataTypeSymbol md &&
            md.Module.IsCoreLibrary &&
            md.FullName == "System.Void"

        private func TryGetBuiltInSpecialType(type TypeSymbol, out special SpecialType) bool {
            if object.ReferenceEquals(type, TypeSymbol.Bool) {
                special = SpecialType.Boolean
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Char) {
                special = SpecialType.Char
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int8) {
                special = SpecialType.SByte
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt8) {
                special = SpecialType.Byte
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int16) {
                special = SpecialType.Int16
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt16) {
                special = SpecialType.UInt16
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int32) {
                special = SpecialType.Int32
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt32) {
                special = SpecialType.UInt32
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int64) {
                special = SpecialType.Int64
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt64) {
                special = SpecialType.UInt64
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.NInt) {
                special = SpecialType.IntPtr
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.NUInt) {
                special = SpecialType.UIntPtr
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Float32) {
                special = SpecialType.Single
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Float64) {
                special = SpecialType.Double
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Decimal) {
                special = SpecialType.Decimal
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.String) {
                special = SpecialType.String
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Object) {
                special = SpecialType.Object
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Void) {
                special = SpecialType.Void
                return true
            }
            special = SpecialType.None
            return false
        }

        private func TryEncodeBuiltInPrimitive(encoder SignatureTypeEncoder, type TypeSymbol) bool {
            if object.ReferenceEquals(type, TypeSymbol.Bool) {
                encoder.Boolean()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Char) {
                encoder.Char()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int8) {
                encoder.SByte()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt8) {
                encoder.Byte()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int16) {
                encoder.Int16()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt16) {
                encoder.UInt16()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int32) {
                encoder.Int32()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt32) {
                encoder.UInt32()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Int64) {
                encoder.Int64()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.UInt64) {
                encoder.UInt64()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.NInt) {
                encoder.IntPtr()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.NUInt) {
                encoder.UIntPtr()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Float32) {
                encoder.Single()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Float64) {
                encoder.Double()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.String) {
                encoder.String()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Object) {
                encoder.Object()
                return true
            }
            if object.ReferenceEquals(type, TypeSymbol.Void) {
                throw InvalidOperationException("Use ReturnTypeEncoder.Void() for void returns.")
            }
            return false
        }

        private func TryEncodeCorePrimitiveByFullName(encoder SignatureTypeEncoder, fullName string) bool {
            switch fullName {
                case "System.Boolean" {
                    encoder.Boolean()
                    return true
                }
                case "System.Byte" {
                    encoder.Byte()
                    return true
                }
                case "System.SByte" {
                    encoder.SByte()
                    return true
                }
                case "System.Int16" {
                    encoder.Int16()
                    return true
                }
                case "System.UInt16" {
                    encoder.UInt16()
                    return true
                }
                case "System.Int32" {
                    encoder.Int32()
                    return true
                }
                case "System.UInt32" {
                    encoder.UInt32()
                    return true
                }
                case "System.Int64" {
                    encoder.Int64()
                    return true
                }
                case "System.UInt64" {
                    encoder.UInt64()
                    return true
                }
                case "System.Single" {
                    encoder.Single()
                    return true
                }
                case "System.Double" {
                    encoder.Double()
                    return true
                }
                case "System.Char" {
                    encoder.Char()
                    return true
                }
                case "System.String" {
                    encoder.String()
                    return true
                }
                case "System.Object" {
                    encoder.Object()
                    return true
                }
                case "System.IntPtr" {
                    encoder.IntPtr()
                    return true
                }
                case "System.UIntPtr" {
                    encoder.UIntPtr()
                    return true
                }
                case "System.Void" {
                    encoder.Builder.WriteByte(uint8(SignatureTypeCode.Void))
                    return true
                }
                default {
                    return false
                }
            }
        }

        /// Tells whether [`type`](paramref) is a handle-backed imported metadata symbol.
        internal func IsHandleBackedImportedType(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let unwrapped = MetadataModifiers.Strip(type.UnwrapAnyNullability())
            return unwrapped is MetadataTypeSymbol ||
                unwrapped is ConstructedMetadataTypeSymbol ||
                unwrapped is MetadataArrayTypeSymbol ||
                unwrapped is MetadataFunctionPointerTypeSymbol
        }

        /// Extracts the owning (cref:MetadataTypeSymbol) definition and any constructed type
        /// arguments from a handle-backed type symbol.
        internal func TryGetHandleBackedDefinition(
            type TypeSymbol?,
            @NotNullWhen(true) out definition MetadataTypeSymbol?,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            definition = nil
            typeArguments = ImmutableArray[TypeSymbol].Empty
            if type == nil {
                return false
            }
            let unwrapped = MetadataModifiers.Strip(type.UnwrapAnyNullability())
            if unwrapped is MetadataTypeSymbol md {
                definition = md
                return true
            }
            if unwrapped is ConstructedMetadataTypeSymbol cmd {
                definition = cmd.Definition
                typeArguments = cmd.TypeArguments
                return true
            }
            return false
        }

        /// Tells whether [`type`](paramref) is a handle-backed imported value type (struct or enum).
        internal func IsHandleBackedValueType(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let unwrapped = StripModifiersAndAnnotations(type)
            if unwrapped is MetadataTypeSymbol md {
                return md.Kinds.IsValueType
            }
            if unwrapped is ConstructedMetadataTypeSymbol cmd {
                return cmd.Definition.Kinds.IsValueType
            }
            if unwrapped is MetadataFunctionPointerTypeSymbol {
                return true
            }
            return false
        }

        /// Tells whether [`type`](paramref) is a handle-backed `System.Nullable`1` instantiation.
        internal func IsHandleBackedValueTypeNullable(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let unwrapped = StripModifiersAndAnnotations(type)
            return unwrapped is ConstructedMetadataTypeSymbol cmd &&
                cmd.TypeArguments.Length == 1 &&
                cmd
                    .Definition
                    .Module
                    .Set
                    .IsWellKnown(cmd.Definition.Module, cmd.Definition.Handle, SpecialType.Nullable)
        }

        /// Tells whether [`type`](paramref) is a handle-backed `ref struct` (by-ref-like) type.
        internal func IsHandleBackedByRefLike(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let unwrapped = StripModifiersAndAnnotations(type)
            if unwrapped is MetadataTypeSymbol md {
                return md.IsByRefLike
            }
            if unwrapped is ConstructedMetadataTypeSymbol cmd {
                return cmd.Definition.IsByRefLike
            }
            return false
        }

        /// Gets the metadata full name for a handle-backed definition or constructed type, or `nil`.
        internal func GetHandleBackedFullName(type TypeSymbol?) string? {
            if type == nil {
                return nil
            }
            let unwrapped = StripModifiersAndAnnotations(type)
            if unwrapped is MetadataTypeSymbol md {
                return md.FullName
            }
            if unwrapped is ConstructedMetadataTypeSymbol cmd {
                return cmd.Definition.FullName
            }
            return nil
        }

        internal func StripModifiersAndAnnotations(type TypeSymbol) TypeSymbol {
            var current = type
            while true {
                if current is MetadataModifiedTypeSymbol modified {
                    current = modified.Unmodified
                    continue
                }
                if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                    current = annotatedBase
                    continue
                }
                return current
            }
        }

        /// Finds the owning (cref:ReferenceImageSet) reachable from [`type`](paramref), or `nil`.
        internal func TryGetOwnerImageSet(type TypeSymbol?) ReferenceImageSet? {
            if type == nil || type.IsBuiltInOnlyOwnership {
                return nil
            }
            let unwrapped = MetadataModifiers.Strip(type.UnwrapAnyNullability())
            if unwrapped is MetadataTypeSymbol md {
                return md.Module.Set
            }
            if unwrapped is ConstructedMetadataTypeSymbol cmd {
                return cmd.OwnerImageSet ?? cmd.Definition.Module.Set
            }
            if unwrapped is MetadataArrayTypeSymbol mdArr {
                return mdArr.OwnerImageSet ?? TryGetOwnerImageSet(mdArr.ElementType)
            }
            if unwrapped is MetadataFunctionPointerTypeSymbol mdFnPtr {
                if mdFnPtr.OwnerImageSet is {} owner {
                    return owner
                }
                if TryGetOwnerImageSet(mdFnPtr.ReturnType) is {} retSet {
                    return retSet
                }
                for param in mdFnPtr.ParameterTypes {
                    if TryGetOwnerImageSet(param) is {} paramSet {
                        return paramSet
                    }
                }
            }
            return nil
        }

        /// Maps a (cref:SpecialType) to its CLR metadata full name when it is a built-in primitive/core type.
        internal func TryGetSpecialTypeFullName(special SpecialType, out fullName string) bool {
            fullName = switch special {
                case SpecialType.Boolean: "System.Boolean"
                case SpecialType.Char: "System.Char"
                case SpecialType.SByte: "System.SByte"
                case SpecialType.Byte: "System.Byte"
                case SpecialType.Int16: "System.Int16"
                case SpecialType.UInt16: "System.UInt16"
                case SpecialType.Int32: "System.Int32"
                case SpecialType.UInt32: "System.UInt32"
                case SpecialType.Int64: "System.Int64"
                case SpecialType.UInt64: "System.UInt64"
                case SpecialType.IntPtr: "System.IntPtr"
                case SpecialType.UIntPtr: "System.UIntPtr"
                case SpecialType.Single: "System.Single"
                case SpecialType.Double: "System.Double"
                case SpecialType.Decimal: "System.Decimal"
                case SpecialType.String: "System.String"
                case SpecialType.Object: "System.Object"
                case SpecialType.Void: "System.Void"
                default: string.Empty
            }
            return fullName.Length > 0
        }

        /// Tells whether [`type`](paramref) contains a legacy reflection-backed (cref:ImportedTypeSymbol).
        internal func ContainsLegacyImportedType(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let stack = Stack[TypeSymbol]()
            stack.Push(type)
            while stack.Count > 0 {
                let current = stack.Pop()
                if current is ImportedTypeSymbol {
                    return true
                }
                var hasWrapped = false
                for wrapped in TypeSymbol.GetWrappedTypes(current) {
                    hasWrapped = true
                    stack.Push(wrapped)
                }
                if !hasWrapped {
                    let parts = MetadataTypeKeys.Parts(current)
                    for part in parts {
                        stack.Push(part)
                    }
                }
            }
            return false
        }
    }
}
