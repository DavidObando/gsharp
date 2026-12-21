// <copyright file="MetadataUserTokenResolver.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Resolves ECMA-335 metadata tokens (`TypeDef`, `TypeRef`, `TypeSpec`, `MemberRef`, and
/// `MethodSpec`) directly from handle-backed and source symbols via (cref:MetadataSymbolEmitter)
/// and (cref:MetadataTokenCache), without touching `System.Type`, `MethodInfo`, `FieldInfo`, or
/// `PropertyInfo` (ADR-0209 PR 5).
/// @remarks Row resolution is deterministic: caches are probed by symbol identity + active
/// (cref:RemapScope) and never enumerated.
internal class MetadataUserTokenResolver {
    private let metadata MetadataBuilder
    private let metadataRows MetadataRowInterner
    private let cache MetadataTokenCache
    private let symbolEmitter MetadataSymbolEmitter
    private let imageSet ReferenceImageSet
    private let userTokens UserTokenResolver?

    internal init(
        metadata MetadataBuilder,
        metadataRows MetadataRowInterner,
        cache MetadataTokenCache,
        symbolEmitter MetadataSymbolEmitter,
        userTokens UserTokenResolver? = nil
    ) {
        this.metadata = metadata ?? throw ArgumentNullException(nameof(metadata))
        this.metadataRows = metadataRows ?? throw ArgumentNullException(nameof(metadataRows))
        this.cache = cache ?? throw ArgumentNullException(nameof(cache))
        this.symbolEmitter = symbolEmitter ?? throw ArgumentNullException(nameof(symbolEmitter))
        this.imageSet = symbolEmitter.ImageSet
        this.userTokens = userTokens
    }

    internal prop SymbolEmitter MetadataSymbolEmitter -> this.symbolEmitter

    /// Resolves the runtime opcode type token (`box`, `isinst`, `unbox.any`, `castclass`,
    /// `initobj`, `ldobj`, `stobj`) for [`type`](paramref).
    /// Function pointers project to `System.IntPtr` (issue #4938); use
    /// (cref:ResolveExactTypeToken) for `newarr` and `typeof` identity tokens.
    internal func ResolveTypeToken(type TypeSymbol) EntityHandle -> this.ResolveTypeTokenCore(
        type,
        exactFunctionPointer: false
    )

    /// Resolves the exact identity type token (`newarr`, `ldelem`, `stelem`, `ldelema`, `ldtoken`
    /// for `typeof(T)`) for [`type`](paramref), preserving `FNPTR` `TypeSpec` rows for function
    /// pointers (issue #4938).
    internal func ResolveExactTypeToken(type TypeSymbol) EntityHandle -> this.ResolveTypeTokenCore(
        type,
        exactFunctionPointer: true
    )

    /// Resolves the pointee type token for a managed pointer (`T&`), used by indirect load/store
    /// opcodes on `ref` targets.
    internal func ResolveByRefElementToken(byRef ByRefTypeSymbol) EntityHandle -> this.ResolveTypeTokenCore(
        byRef.PointeeType,
        exactFunctionPointer: false
    )

    /// Resolves a `MemberRef` parent token (`TypeDef`, `TypeRef`, or `TypeSpec`), unwrapping a
    /// managed-pointer receiver (`ref T` -> `T`) and nullability/modifier wrappers.
    internal func ResolveMemberParentToken(type TypeSymbol) EntityHandle {
        var current = UnwrapNullabilityAndModifiers(this.imageSet, type)
        if current is ByRefTypeSymbol byRef {
            current = UnwrapNullabilityAndModifiers(this.imageSet, byRef.PointeeType)
        }
        return this.symbolEmitter.GetTypeHandleForMember(current)
    }

    /// Resolves a callable token (`MemberRef` or `MethodSpec`) for an imported method symbol on
    /// [`containingType`](paramref) (or `method.Owner` when `nil`).
    internal func ResolveMethodToken(
        method MetadataMethodSymbol,
        containingType TypeSymbol? = nil,
        methodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) EntityHandle {
        let effectiveParent = UnwrapReceiverType(containingType)
        return this.symbolEmitter.GetMethodEntityHandle(method, effectiveParent, methodTypeArguments)
    }

    /// Resolves a `MemberRef` token for an imported constructor symbol (`.ctor`).
    internal func ResolveConstructorToken(
        ctor MetadataMethodSymbol,
        containingType TypeSymbol? = nil
    ) MemberReferenceHandle {
        let effectiveParent = UnwrapReceiverType(containingType)
        return this.symbolEmitter.GetMethodReference(ctor, effectiveParent)
    }

    /// Resolves a `MemberRef` token for an imported field symbol.
    internal func ResolveFieldToken(field MetadataFieldSymbol, containingType TypeSymbol? = nil) MemberReferenceHandle {
        let effectiveParent = UnwrapReceiverType(containingType)
        return this.symbolEmitter.GetFieldReference(field, effectiveParent)
    }

    /// Resolves a `MemberRef` token for an imported property's getter or setter accessor, or `nil`
    /// when the property does not declare that accessor.
    internal func ResolvePropertyAccessorToken(
        property MetadataPropertySymbol,
        isSetter bool,
        containingType TypeSymbol? = nil
    ) MemberReferenceHandle? {
        let accessorHandle = if isSetter {
            property.Setter
        } else {
            property.Getter
        }
        if accessorHandle.IsNil {
            return nil
        }
        let accessor = property.Owner.Module.GetMethodSymbol(accessorHandle)
        let effectiveParent = UnwrapReceiverType(containingType)
        return this.symbolEmitter.GetMethodReference(accessor, effectiveParent)
    }

    /// Encodes a `MethodSpec` row over [`openMethod`](paramref) with [`typeArguments`](paramref)
    /// directly via (cref:MetadataSymbolEmitter).
    internal func BuildMethodSpec(
        openMethod EntityHandle,
        typeArguments ImmutableArray[TypeSymbol]
    ) MethodSpecificationHandle {
        if typeArguments.IsDefaultOrEmpty {
            throw ArgumentException("MethodSpec requires at least one type argument.", nameof(typeArguments))
        }
        let sigBlob = BlobBuilder()
        let argsEncoder = BlobEncoder(sigBlob).MethodSpecificationSignature(typeArguments.Length)
        for arg in typeArguments {
            this.symbolEmitter.EncodeType(argsEncoder.AddArgument(), arg, applyRemaps: true)
        }
        return this.metadataRows.AddMethodSpecification(openMethod, this.metadata.GetOrAddBlob(sigBlob))
    }

    private func ResolveTypeTokenCore(type TypeSymbol, exactFunctionPointer bool) EntityHandle {
        let current = UnwrapNullabilityAndModifiers(this.imageSet, type)
        // ECMA-335 II.23.2.14: ELEMENT_TYPE_BYREF is forbidden inside a TypeSpec blob.
        if current is ByRefTypeSymbol byRef {
            throw InvalidOperationException(
                "Cannot encode '*${byRef.PointeeType.Name}' as a TypeSpec token; use ResolveByRefElementToken or ResolveMemberParentToken."
            )
        }
        if (current is FunctionPointerTypeSymbol || current is MetadataFunctionPointerTypeSymbol) {
            if exactFunctionPointer {
                return this.symbolEmitter.GetTypeSpecification(current)
            }
            if !this.symbolEmitter.TryGetWellKnownTypeReference(SpecialType.IntPtr, out var intPtrRef) {
                throw InvalidOperationException("System.IntPtr is not available in the reference image set.")
            }
            return intPtrRef
        }
        if current is FunctionTypeSymbol fnType && FunctionTypeSymbol.IsVoidReturn(fnType.ReturnType) &&
            fnType.ParameterTypes.IsEmpty {
            if this.symbolEmitter.TryGetWellKnownTypeReference("System.Action", out var actionRef) {
                return actionRef
            }
        }
        if current is StructSymbol structSym {
            let def = structSym.Definition ?? structSym
            if ReflectionMetadataEmitter.IsUserGenericTypeReference(structSym) {
                return if this.userTokens != nil {
                    this.userTokens.GetUserStructTypeSpec(structSym)
                } else {
                    this.symbolEmitter.GetTypeSpecification(structSym)
                }
            }
            if !this.cache.StructTypeDefs.TryGetValue(def, out var structDef) {
                throw InvalidOperationException("Struct '${def.Name}' has no emitted TypeDef.")
            }
            return structDef
        }
        if current is EnumSymbol enumSym {
            let def = enumSym.Definition ?? enumSym
            if ReflectionMetadataEmitter.IsUserGenericEnumReference(enumSym) {
                return if this.userTokens != nil {
                    this.userTokens.GetUserEnumTypeSpec(enumSym)
                } else {
                    this.symbolEmitter.GetTypeSpecification(enumSym)
                }
            }
            if !this.cache.EnumTypeDefs.TryGetValue(def, out var enumDef) {
                throw InvalidOperationException("Enum '${def.Name}' has no emitted TypeDef.")
            }
            return enumDef
        }
        if current is InterfaceSymbol ifaceSym {
            let def = ifaceSym.Definition ?? ifaceSym
            if ReflectionMetadataEmitter.IsUserGenericInterfaceReference(ifaceSym) {
                return if this.userTokens != nil {
                    this.userTokens.GetUserInterfaceTypeSpec(ifaceSym)
                } else {
                    this.symbolEmitter.GetTypeSpecification(ifaceSym)
                }
            }
            if !this.cache.InterfaceTypeDefs.TryGetValue(def, out var ifaceDef) {
                throw InvalidOperationException("Interface '${def.Name}' has no emitted TypeDef.")
            }
            return ifaceDef
        }
        if current is DelegateTypeSymbol delegateSym {
            let def = delegateSym.Definition ?? delegateSym
            if ReflectionMetadataEmitter.IsUserGenericDelegateReference(delegateSym) {
                return if this.userTokens != nil {
                    this.userTokens.GetUserDelegateTypeSpec(delegateSym)
                } else {
                    this.symbolEmitter.GetTypeSpecification(delegateSym)
                }
            }
            if !this.cache.DelegateTypeDefs.TryGetValue(def, out var delegateDef) {
                throw InvalidOperationException("Delegate '${def.Name}' has no emitted TypeDef.")
            }
            return delegateDef
        }
        return this.symbolEmitter.GetTypeHandleForMember(current)
    }

    shared {
        private func UnwrapReceiverType(receiver TypeSymbol?) TypeSymbol? {
            if receiver == nil {
                return nil
            }
            var current = receiver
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
                if current is ByRefTypeSymbol byRef {
                    current = byRef.PointeeType
                    continue
                }
                return current
            }
        }

        private func UnwrapNullabilityAndModifiers(set ReferenceImageSet, type TypeSymbol) TypeSymbol {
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
                    !(
                        MetadataSymbolEmitter.StripModifiersAndAnnotations(
                            nullableUnderlying
                        ) is MetadataFunctionPointerTypeSymbol or
                            FunctionPointerTypeSymbol
                    ) &&
                    !MetadataAssignability.IsNonNullableValueType(set, nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                return current
            }
        }

        /// Extracts generic type arguments from source or handle-backed constructed types without
        /// inspecting `ClrType`.
        internal func GetGenericTypeArguments(type TypeSymbol?) ImmutableArray[TypeSymbol] {
            if type == nil {
                return ImmutableArray[TypeSymbol].Empty
            }
            return switch type {
                case constructed is ConstructedMetadataTypeSymbol: constructed.TypeArguments
                case s is StructSymbol: if s.EnclosingTypeArguments.IsDefaultOrEmpty {
                    s.TypeArguments
                } else if s.TypeArguments.IsDefaultOrEmpty {
                    s.EnclosingTypeArguments
                } else {
                    s.EnclosingTypeArguments.AddRange(s.TypeArguments)
                }
                case e is EnumSymbol: e.EnclosingTypeArguments
                case i is InterfaceSymbol: if i.EnclosingTypeArguments.IsDefaultOrEmpty {
                    i.TypeArguments
                } else if i.TypeArguments.IsDefaultOrEmpty {
                    i.EnclosingTypeArguments
                } else {
                    i.EnclosingTypeArguments.AddRange(i.TypeArguments)
                }
                case d is DelegateTypeSymbol: d.TypeArguments
                case it is ImportedTypeSymbol: it.TypeArguments
                default: ImmutableArray[TypeSymbol].Empty
            }
        }

        /// Extracts `[parameter types..., return type?]` slots for a `FunctionTypeSymbol` or a
        /// handle-backed `System.Func`/`System.Action` delegate without touching `ClrType`.
        internal func TryGetFunctionShapeSlots(type TypeSymbol?, out slots ImmutableArray[TypeSymbol]) bool {
            if type is FunctionTypeSymbol fn {
                let b = ImmutableArray.CreateBuilder[TypeSymbol](fn.ParameterTypes.Length + 1)
                b.AddRange(fn.ParameterTypes)
                if !FunctionTypeSymbol.IsVoidReturn(fn.ReturnType) {
                    b.Add(fn.ReturnType)
                }
                slots = b.ToImmutable()
                return true
            }
            if type is ConstructedMetadataTypeSymbol constructed &&
                constructed.Definition.Namespace == "System" &&
                (
                    constructed.Definition.Name.StartsWith("Func`", StringComparison.Ordinal) ||
                        constructed.Definition.Name.StartsWith("Action`", StringComparison.Ordinal)
                ) {
                slots = constructed.TypeArguments
                return !slots.IsEmpty
            }
            slots = ImmutableArray[TypeSymbol].Empty
            return false
        }

        /// Substitutes the return type of an imported property on a handle-backed constructed
        /// receiver without `PropertyInfo` or `MakeGenericType`.
        internal func TryGetSymbolicSubstitutedPropertyReturn(
            set ReferenceImageSet,
            receiverType TypeSymbol,
            property MetadataPropertySymbol,
            out substitutedReturn TypeSymbol?,
            context CompilationImportContext? = nil
        ) bool {
            substitutedReturn = nil
            if !TryExtractConstructedDeclaringArguments(
                set,
                receiverType,
                property.Owner,
                out var declaringArgs,
                context
            ) {
                return false
            }
            let substituted = MetadataTypeSubstitution.SubstitutePropertySignature(
                set,
                property,
                declaringArgs,
                context
            )
            substitutedReturn = substituted.ReturnType
            return substitutedReturn != nil && substitutedReturn != TypeSymbol.Error
        }

        /// Substitutes the return type of an imported method on a handle-backed constructed
        /// receiver and/or generic method arguments without `MethodInfo` or `MakeGenericMethod`.
        internal func TryGetSymbolicSubstitutedMethodReturn(
            set ReferenceImageSet,
            receiverType TypeSymbol?,
            method MetadataMethodSymbol,
            methodTypeArguments ImmutableArray[TypeSymbol],
            out substitutedReturn TypeSymbol?,
            context CompilationImportContext? = nil
        ) bool {
            substitutedReturn = nil
            var declaringArgs = ImmutableArray[TypeSymbol].Empty
            if receiverType != nil && !method.Owner.TypeParameters.IsEmpty {
                if !TryExtractConstructedDeclaringArguments(
                    set,
                    receiverType,
                    method.Owner,
                    out declaringArgs,
                    context
                ) {
                    return false
                }
            }
            if declaringArgs.IsEmpty && methodTypeArguments.IsDefaultOrEmpty {
                return false
            }
            let substituted = MetadataTypeSubstitution.SubstituteMethodSignature(
                set,
                method,
                declaringArgs,
                methodTypeArguments,
                context
            )
            if MetadataTypeSubstitution.TryGetSpecialType(set, substituted.ReturnType) == SpecialType.Void {
                return false
            }
            substitutedReturn = substituted.ReturnType
            return substitutedReturn != nil && substitutedReturn != TypeSymbol.Error
        }

        private func TryExtractConstructedDeclaringArguments(
            set ReferenceImageSet,
            receiverType TypeSymbol,
            declaringOwner MetadataTypeSymbol,
            out declaringArgs ImmutableArray[TypeSymbol],
            context CompilationImportContext?
        ) bool {
            declaringArgs = ImmutableArray[TypeSymbol].Empty
            if declaringOwner.TypeParameters.IsEmpty {
                return false
            }
            var current TypeSymbol? = MetadataAssignability.UnwrapStructural(set, receiverType)
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            while current != nil {
                if current is ConstructedMetadataTypeSymbol constructed {
                    if object.ReferenceEquals(constructed.Definition, declaringOwner) {
                        declaringArgs = constructed.TypeArguments
                        return true
                    }
                    if !visited.Add(constructed.Definition) {
                        break
                    }
                    let baseType = constructed.Definition.BaseType
                    current = if baseType == nil || baseType is MissingTypeSymbol {
                        nil
                    } else {
                        MetadataTypeSubstitution.Substitute(
                            set,
                            baseType,
                            MetadataTypeMap.ForType(constructed.Definition, constructed.TypeArguments),
                            context
                        )
                    }
                    continue
                }
                if current is MetadataTypeSymbol md {
                    if !visited.Add(md) {
                        break
                    }
                    current = md.BaseType
                    continue
                }
                break
            }
            if declaringOwner.IsInterface {
                for iface in MetadataAssignability.GetAllInterfaces(set, receiverType, context) {
                    if iface is ConstructedMetadataTypeSymbol ifaceCon && object.ReferenceEquals(
                        ifaceCon.Definition,
                        declaringOwner
                    ) {
                        declaringArgs = ifaceCon.TypeArguments
                        return true
                    }
                }
            }
            return false
        }
    }
}
