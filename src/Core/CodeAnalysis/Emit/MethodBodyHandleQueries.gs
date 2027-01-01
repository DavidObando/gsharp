// <copyright file="MethodBodyHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Reflection

/// Model-agnostic type and member queries for (cref:MethodBodyEmitter) over handle-backed
/// metadata symbols and legacy reflection symbols (ADR-0209 PR 6d-ii).
internal shared class MethodBodyHandleQueries {
    private const MaxTypeWalkDepth int32 = 64

    /// Unwraps custom modifiers, lazy nullability annotations, and platform wrappers while keeping
    /// every stated nullable wrapper intact.
    internal func UnwrapModifiersAndAnnotations(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current != nil {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            break
        }
        return current
    }

    /// Tells whether [`type`](paramref) or any nested wrapped type is a handle-backed metadata symbol.
    /// Avoids heap allocations on built-in leaves, non-generic symbols, and linear wrapper chains.
    internal func ContainsHandleBackedMetadataSymbol(type TypeSymbol?) bool -> ContainsHandleBackedMetadataSymbolCore(
        type,
        depth: 0
    )

    /// Finds the first owning (cref:ReferenceImageSet) reachable from [`type`](paramref) or its wrapped types.
    /// Avoids heap allocations on built-in leaves, non-generic symbols, and linear wrapper chains.
    internal func TryFindAnyOwnerImageSet(type TypeSymbol?, @NotNullWhen(true) out imageSet ReferenceImageSet?) bool {
        if type == nil || type.IsBuiltInOnlyOwnership {
            imageSet = nil
            return false
        }
        return TryFindAnyOwnerImageSetCore(type, depth: 0, out imageSet)
    }

    private func TryFindAnyOwnerImageSetCore(
        type TypeSymbol?,
        depth int32,
        @NotNullWhen(true) out imageSet ReferenceImageSet?
    ) bool {
        var current = type
        var steps = depth
        while current != nil && steps < MaxTypeWalkDepth {
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(current, out imageSet) {
                return true
            }
            if IsNonGenericLeaf(current) {
                imageSet = nil
                return false
            }
            if TryUnwrapSingleChild(current, out var child) {
                current = child
                steps++
                continue
            }
            let nextDepth = steps + 1
            if current is MapTypeSymbol mapSym {
                return TryFindAnyOwnerImageSetCore(mapSym.KeyType, nextDepth, out imageSet) ||
                    TryFindAnyOwnerImageSetCore(mapSym.ValueType, nextDepth, out imageSet)
            }
            if current is TupleTypeSymbol tupleSym {
                for elem in tupleSym.ElementTypes {
                    if TryFindAnyOwnerImageSetCore(elem, nextDepth, out imageSet) {
                        return true
                    }
                }
                imageSet = nil
                return false
            }
            if current is FunctionTypeSymbol fnSym {
                for param in fnSym.ParameterTypes {
                    if TryFindAnyOwnerImageSetCore(param, nextDepth, out imageSet) {
                        return true
                    }
                }
                return TryFindAnyOwnerImageSetCore(fnSym.ReturnType, nextDepth, out imageSet)
            }
            if current is FunctionPointerTypeSymbol fpSym {
                for param in fpSym.ParameterTypes {
                    if TryFindAnyOwnerImageSetCore(param, nextDepth, out imageSet) {
                        return true
                    }
                }
                return TryFindAnyOwnerImageSetCore(fpSym.ReturnType, nextDepth, out imageSet)
            }
            if current is ImportedTypeSymbol imported {
                if !imported.TypeArguments.IsDefaultOrEmpty {
                    for arg in imported.TypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                imageSet = nil
                return false
            }
            if current is StructSymbol s {
                if !s.TypeArguments.IsDefaultOrEmpty {
                    for arg in s.TypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                if !s.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in s.EnclosingTypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                imageSet = nil
                return false
            }
            if current is InterfaceSymbol iface {
                if !iface.TypeArguments.IsDefaultOrEmpty {
                    for arg in iface.TypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                if !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in iface.EnclosingTypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                imageSet = nil
                return false
            }
            if current is DelegateTypeSymbol del {
                if !del.TypeArguments.IsDefaultOrEmpty {
                    for arg in del.TypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                imageSet = nil
                return false
            }
            if current is EnumSymbol en {
                if !en.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in en.EnclosingTypeArguments {
                        if TryFindAnyOwnerImageSetCore(arg, nextDepth, out imageSet) {
                            return true
                        }
                    }
                }
                imageSet = nil
                return false
            }
            for wrapped in TypeSymbol.GetWrappedTypes(current) {
                if TryFindAnyOwnerImageSetCore(wrapped, nextDepth, out imageSet) {
                    return true
                }
            }
            imageSet = nil
            return false
        }
        imageSet = nil
        return false
    }

    private func ContainsHandleBackedMetadataSymbolCore(type TypeSymbol?, depth int32) bool {
        var current = type
        var steps = depth
        while current != nil && steps < MaxTypeWalkDepth {
            if current is MetadataTypeSymbol or
                ConstructedMetadataTypeSymbol or
                MetadataArrayTypeSymbol or
                MetadataModifiedTypeSymbol or
                MetadataFunctionPointerTypeSymbol {
                return true
            }
            if IsNonGenericLeaf(current) {
                return false
            }
            if TryUnwrapSingleChild(current, out var child) {
                current = child
                steps++
                continue
            }
            let nextDepth = steps + 1
            if current is MapTypeSymbol mapSym {
                return ContainsHandleBackedMetadataSymbolCore(mapSym.KeyType, nextDepth) ||
                    ContainsHandleBackedMetadataSymbolCore(mapSym.ValueType, nextDepth)
            }
            if current is TupleTypeSymbol tupleSym {
                for elem in tupleSym.ElementTypes {
                    if ContainsHandleBackedMetadataSymbolCore(elem, nextDepth) {
                        return true
                    }
                }
                return false
            }
            if current is FunctionTypeSymbol fnSym {
                for param in fnSym.ParameterTypes {
                    if ContainsHandleBackedMetadataSymbolCore(param, nextDepth) {
                        return true
                    }
                }
                return ContainsHandleBackedMetadataSymbolCore(fnSym.ReturnType, nextDepth)
            }
            if current is FunctionPointerTypeSymbol fpSym {
                for param in fpSym.ParameterTypes {
                    if ContainsHandleBackedMetadataSymbolCore(param, nextDepth) {
                        return true
                    }
                }
                return ContainsHandleBackedMetadataSymbolCore(fpSym.ReturnType, nextDepth)
            }
            if current is ImportedTypeSymbol imported {
                if !imported.TypeArguments.IsDefaultOrEmpty {
                    for arg in imported.TypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                return false
            }
            if current is StructSymbol s {
                if !s.TypeArguments.IsDefaultOrEmpty {
                    for arg in s.TypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                if !s.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in s.EnclosingTypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                return false
            }
            if current is InterfaceSymbol iface {
                if !iface.TypeArguments.IsDefaultOrEmpty {
                    for arg in iface.TypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                if !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in iface.EnclosingTypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                return false
            }
            if current is DelegateTypeSymbol del {
                if !del.TypeArguments.IsDefaultOrEmpty {
                    for arg in del.TypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                return false
            }
            if current is EnumSymbol en {
                if !en.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in en.EnclosingTypeArguments {
                        if ContainsHandleBackedMetadataSymbolCore(arg, nextDepth) {
                            return true
                        }
                    }
                }
                return false
            }
            for wrapped in TypeSymbol.GetWrappedTypes(current) {
                if ContainsHandleBackedMetadataSymbolCore(wrapped, nextDepth) {
                    return true
                }
            }
            return false
        }
        return false
    }

    private func IsNonGenericLeaf(type TypeSymbol) bool {
        if object.ReferenceEquals(type.GetType(), typeof(TypeSymbol)) {
            return true
        }
        if type is TypeParameterSymbol {
            return true
        }
        if type is ImportedTypeSymbol imported {
            return imported.TypeArguments.IsDefaultOrEmpty
        }
        if type is StructSymbol s {
            return s.TypeArguments.IsDefaultOrEmpty && s.EnclosingTypeArguments.IsDefaultOrEmpty
        }
        if type is InterfaceSymbol iface {
            return iface.TypeArguments.IsDefaultOrEmpty && iface.EnclosingTypeArguments.IsDefaultOrEmpty
        }
        if type is DelegateTypeSymbol del {
            return del.TypeArguments.IsDefaultOrEmpty
        }
        if type is EnumSymbol en {
            return en.EnclosingTypeArguments.IsDefaultOrEmpty
        }
        return false
    }

    private func TryUnwrapSingleChild(type TypeSymbol, @NotNullWhen(true) out child TypeSymbol?) bool {
        if type.TryGetNullabilityAnnotationBase(out child) {
            return true
        }
        if type.TryGetPlatformUnderlying(out child) {
            return true
        }
        if type.TryGetStatedNullableUnderlying(out child) {
            return true
        }
        switch type {
            case s is SliceTypeSymbol {
                child = s.ElementType
                return true
            }
            case a is ArrayTypeSymbol {
                child = a.ElementType
                return true
            }
            case r is RectangularArrayTypeSymbol {
                child = r.ElementType
                return true
            }
            case p is PinnedTypeSymbol {
                child = p.UnderlyingType
                return true
            }
            case seq is SequenceTypeSymbol {
                child = seq.ElementType
                return true
            }
            case aseq is AsyncSequenceTypeSymbol {
                child = aseq.ElementType
                return true
            }
            case ch is ChannelTypeSymbol {
                child = ch.ElementType
                return true
            }
            case br is ByRefTypeSymbol {
                child = br.PointeeType
                return true
            }
            case ptr is PointerTypeSymbol {
                child = ptr.PointeeType
                return true
            }
            default {
                child = nil
                return false
            }
        }
    }

    /// Tells whether [`type`](paramref) has a value-type CLR representation across handle-backed,
    /// source, wrapper, and legacy symbol shapes.
    internal func IsValueType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndAnnotations(type)
        if current == nil {
            return false
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return IsValueType(nullableUnderlying)
        }
        if current is TupleTypeSymbol {
            return true
        }
        if current is EnumSymbol {
            return true
        }
        if current is StructSymbol s {
            return !s.IsClass
        }
        if current is TypeParameterSymbol tp {
            return tp.HasValueTypeConstraint
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Kinds.IsValueType
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsValueType
        }
        if current is MetadataArrayTypeSymbol or PointerTypeSymbol {
            return false
        }
        if current is MetadataFunctionPointerTypeSymbol {
            return true
        }
        return ReflectionMetadataEmitter.IsValueTypeSymbol(current)
    }

    /// Tells whether [`type`](paramref) denotes `System.ValueType` or `System.Enum`.
    internal func IsValueTypeOrEnumBase(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metadataType {
            return metadataType
                .Module
                .Set
                .IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.ValueType) ||
                metadataType.Module.Set.IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Enum)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return clr.IsSameAs(typeof(ValueType)) || clr.IsSameAs(typeof(Enum))
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an interface target across source, handle-backed, and legacy symbols.
    internal func IsInterfaceTargetType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        return MetadataTypeSymbolQueries.IsImportedInterface(type) ||
            Conversion.IsInterfaceLikeType(type.StripToBareShape())
    }

    /// Tells whether boxing a value type is required when converting to [`type`](paramref).
    internal func IsBoxingReferenceTarget(type TypeSymbol?) bool -> MetadataTypeSymbolQueries.IsObjectType(type) ||
        IsInterfaceTargetType(type) ||
        IsValueTypeOrEnumBase(type)

    /// Tells whether [`type`](paramref) denotes `System.Delegate` or `System.MulticastDelegate`.
    internal func IsSystemDelegateBase(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metadataType {
            return metadataType
                .Module
                .Set
                .IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Delegate) ||
                metadataType
                    .Module
                    .Set
                    .IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.MulticastDelegate) ||
                (
                    metadataType.Module.IsCoreLibrary &&
                        (
                            string.Equals(metadataType.FullName, "System.Delegate", StringComparison.Ordinal) ||
                                string.Equals(
                                    metadataType.FullName,
                                    "System.MulticastDelegate",
                                    StringComparison.Ordinal
                                )
                        )
                )
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            let fullName = clr.FullName
            return string.Equals(fullName, "System.Delegate", StringComparison.Ordinal) ||
                string.Equals(fullName, "System.MulticastDelegate", StringComparison.Ordinal)
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a handle-backed delegate type (`MetadataTypeSymbol` or constructed).
    internal func IsHandleBackedDelegateType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return switch bare {
            case md is MetadataTypeSymbol: md.Kinds.IsDelegate
            case cmd is ConstructedMetadataTypeSymbol: cmd.Definition.Kinds.IsDelegate
            default: false
        }
    }

    /// Tells whether an already-materialized delegate of shape [`source`](paramref) can be reused
    /// directly as [`target`](paramref) without allocating a wrapper delegate, supporting exact
    /// natural core-BCL `Action`/`Func` identity, CLR generic delegate variance (`in` parameters,
    /// `out` return) on reference slots, and widening to `System.Delegate`/`System.MulticastDelegate`.
    internal func CanReuseHandleBackedDelegate(source TypeSymbol?, target TypeSymbol?) bool {
        let src = UnwrapReferenceNullableAndModifiers(source)
        let tgt = UnwrapReferenceNullableAndModifiers(target)
        if src == nil || tgt == nil {
            return false
        }
        if src is FunctionTypeSymbol && IsSystemDelegateBase(tgt) {
            return true
        }
        if !TryExtractNaturalCoreBclDelegateShape(
            src,
            out var srcIsVoid,
            out var srcParams,
            out var srcRet,
            out var srcVariant
        ) ||
            !TryExtractNaturalCoreBclDelegateShape(
                tgt,
                out var tgtIsVoid,
                out var tgtParams,
                out var tgtRet,
                out var tgtVariant
            ) {
            return false
        }
        if srcIsVoid != tgtIsVoid || srcParams.Length != tgtParams.Length {
            return false
        }
        var delegateImageSet ReferenceImageSet? = nil
        if TryFindAnyOwnerImageSet(src, out var srcSet) {
            delegateImageSet = srcSet
        } else if TryFindAnyOwnerImageSet(tgt, out var tgtSet) {
            delegateImageSet = tgtSet
        }
        let allowVariance = srcVariant && tgtVariant
        for var i = 0; i < srcParams.Length; i++ {
            if !IsDelegateSlotReusable(
                producer: tgtParams[i],
                consumer: srcParams[i],
                allowVariance,
                delegateImageSet
            ) {
                return false
            }
        }
        if !srcIsVoid && !IsDelegateSlotReusable(producer: srcRet, consumer: tgtRet, allowVariance, delegateImageSet) {
            return false
        }
        return true
    }

    private func UnwrapReferenceNullableAndModifiers(type TypeSymbol?) TypeSymbol? {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil {
            return nil
        }
        if bare.TryGetStatedNullableUnderlying(out var inner) && !IsValueType(inner) {
            return UnwrapModifiersAndAnnotations(inner)
        }
        return bare
    }

    private func TryExtractNaturalCoreBclDelegateShape(
        type TypeSymbol,
        out isVoid bool,
        out paramTypes ImmutableArray[TypeSymbol],
        out returnType TypeSymbol,
        out isVariant bool
    ) bool {
        if type is FunctionTypeSymbol fn {
            let arity = fn.ParameterTypes.Length
            if arity > 16 {
                isVoid = false
                paramTypes = ImmutableArray[TypeSymbol].Empty
                returnType = TypeSymbol.Void
                isVariant = false
                return false
            }
            isVoid = FunctionTypeSymbol.IsVoidReturn(fn.ReturnType)
            paramTypes = fn.ParameterTypes
            returnType = fn.ReturnType
            isVariant = !(isVoid && arity == 0)
            return true
        }
        if type is MetadataTypeSymbol md &&
            IsCoreBclAssemblyIdentity(md.Module.Identity) &&
            string.Equals(md.FullName, "System.Action", StringComparison.Ordinal) {
            isVoid = true
            paramTypes = ImmutableArray[TypeSymbol].Empty
            returnType = TypeSymbol.Void
            isVariant = false
            return true
        }
        if type is ConstructedMetadataTypeSymbol cmd && IsCoreBclAssemblyIdentity(cmd.Definition.Module.Identity) {
            let fullName = cmd.Definition.FullName
            let argCount = cmd.TypeArguments.Length
            if fullName.StartsWith("System.Action`", StringComparison.Ordinal) &&
                argCount >= 1 &&
                argCount <= 16 &&
                string.Equals(
                    fullName,
                    "System.Action`" + argCount.ToString(CultureInfo.InvariantCulture),
                    StringComparison.Ordinal
                ) {
                isVoid = true
                paramTypes = cmd.TypeArguments
                returnType = TypeSymbol.Void
                isVariant = true
                return true
            }
            if fullName.StartsWith("System.Func`", StringComparison.Ordinal) &&
                argCount >= 1 &&
                argCount <= 17 &&
                string.Equals(
                    fullName,
                    "System.Func`" + argCount.ToString(CultureInfo.InvariantCulture),
                    StringComparison.Ordinal
                ) {
                isVoid = false
                paramTypes = cmd.TypeArguments.RemoveAt(argCount - 1)
                returnType = cmd.TypeArguments[argCount - 1]
                isVariant = true
                return true
            }
        }
        isVoid = false
        paramTypes = ImmutableArray[TypeSymbol].Empty
        returnType = TypeSymbol.Void
        isVariant = false
        return false
    }

    /// Tells whether converting an already-materialized function/delegate value from [`source`](paramref)
    /// to [`target`](paramref) keeps a compatible CLR delegate shape (either directly reusable or
    /// adaptable via `ldvirtftn Invoke / newobj` without boxing or invalid variance on unconstrained
    /// or interface-constrained type parameters).
    internal func KeepsHandleBackedFunctionValueDelegate(source TypeSymbol?, target TypeSymbol?) bool {
        let src = UnwrapReferenceNullableAndModifiers(source)
        let tgt = UnwrapReferenceNullableAndModifiers(target)
        if src == nil || tgt == nil {
            return false
        }
        if src is FunctionTypeSymbol && IsSystemDelegateBase(tgt) {
            return true
        }
        if CanReuseHandleBackedDelegate(src, tgt) {
            return true
        }
        if !TryExtractDelegateInvokeShape(src, out var srcParams, out var srcRet) ||
            !TryExtractDelegateInvokeShape(tgt, out var tgtParams, out var tgtRet) {
            return false
        }
        if srcParams.Length != tgtParams.Length ||
            FunctionTypeSymbol.IsVoidReturn(srcRet) != FunctionTypeSymbol.IsVoidReturn(tgtRet) {
            return false
        }
        var delegateImageSet ReferenceImageSet? = nil
        if TryFindAnyOwnerImageSet(src, out var srcSet) {
            delegateImageSet = srcSet
        } else if TryFindAnyOwnerImageSet(tgt, out var tgtSet) {
            delegateImageSet = tgtSet
        }
        for var i = 0; i < srcParams.Length; i++ {
            if !IsDelegateSlotReusable(
                producer: tgtParams[i],
                consumer: srcParams[i],
                allowVariance: true,
                delegateImageSet
            ) {
                return false
            }
        }
        if !FunctionTypeSymbol.IsVoidReturn(srcRet) &&
            !IsDelegateSlotReusable(producer: srcRet, consumer: tgtRet, allowVariance: true, delegateImageSet) {
            return false
        }
        return true
    }

    private func TryExtractDelegateInvokeShape(
        type TypeSymbol,
        out paramTypes ImmutableArray[TypeSymbol],
        out returnType TypeSymbol
    ) bool {
        if type is FunctionTypeSymbol fn {
            paramTypes = fn.ParameterTypes
            returnType = fn.ReturnType
            return true
        }
        if TryGetMetadataDefinition(type, out var def) &&
            def.Kinds.IsDelegate &&
            TryFindMetadataMethod(type, "Invoke", paramCount: -1, requirePublicInstance: false, out var invoke) {
            let set = def.Module.Set
            let typeArgs = MetadataUserTokenResolver.GetGenericTypeArguments(type)
            let sig = if !typeArgs.IsDefaultOrEmpty {
                let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(set, type)
                MetadataTypeSubstitution.SubstituteMethodSignature(
                    set,
                    invoke,
                    typeArgs,
                    ImmutableArray[TypeSymbol].Empty,
                    context
                )
            } else {
                invoke.Signature
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](sig.Parameters.Length)
            for p in sig.Parameters {
                builder.Add(p.Type)
            }
            paramTypes = builder.MoveToImmutable()
            returnType = sig.ReturnType
            return true
        }
        paramTypes = ImmutableArray[TypeSymbol].Empty
        returnType = TypeSymbol.Void
        return false
    }

    private func IsDelegateSlotReusable(
        producer TypeSymbol,
        consumer TypeSymbol,
        allowVariance bool,
        delegateImageSet ReferenceImageSet? = nil
    ) bool {
        if AreSameRuntimeType(producer, consumer) {
            return true
        }
        if !allowVariance {
            return false
        }
        var fallbackSet = delegateImageSet
        if fallbackSet == nil {
            if TryFindAnyOwnerImageSet(producer, out var prodSet) {
                fallbackSet = prodSet
            } else if TryFindAnyOwnerImageSet(consumer, out var consSet) {
                fallbackSet = consSet
            }
        }
        if !IsReferenceTypeForDelegateVariance(producer, fallbackSet) ||
            !IsReferenceTypeForDelegateVariance(consumer, fallbackSet) {
            return false
        }
        return IsReferenceOrInterfaceAssignable(producer, consumer, fallbackSet)
    }

    private func IsReferenceTypeForDelegateVariance(type TypeSymbol?, fallbackImageSet ReferenceImageSet?) bool {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil || IsValueType(bare) {
            return false
        }
        let runtime = if bare.TryGetStatedNullableUnderlying(out var inner) {
            UnwrapModifiersAndAnnotations(inner) ?? inner
        } else {
            bare
        }
        let imageSet = if MetadataTypeSymbolQueries.TryGetOwnerImageSet(runtime, out var ownSet) {
            ownSet
        } else {
            fallbackImageSet
        }
        if imageSet != nil {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, runtime)
            let normalized = MetadataTypeSubstitution.NormalizeSourceLinkedType(imageSet, runtime, context)
            if MetadataAssignability.IsReferenceTypeForVariance(imageSet, normalized, context) {
                return true
            }
            if object.ReferenceEquals(normalized, runtime) &&
                runtime is ImportedTypeSymbol &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(runtime, out var legacyClr) {
                return ClrTypeUtilities.IsReferenceTypeForVariance(legacyClr)
            }
            return false
        }
        if runtime is TypeParameterSymbol tp {
            return !tp.HasValueTypeConstraint && tp.ProvesNonUniversalReferenceConstraint
        }
        if runtime is StructSymbol s {
            return s.IsClass
        }
        if runtime is InterfaceSymbol or
            DelegateTypeSymbol or
            FunctionTypeSymbol or
            SliceTypeSymbol or
            ArrayTypeSymbol or
            RectangularArrayTypeSymbol or
            MapTypeSymbol or
            SequenceTypeSymbol or
            AsyncSequenceTypeSymbol or
            ChannelTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(runtime, out var clr) {
            return ClrTypeUtilities.IsReferenceTypeForVariance(clr)
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an imported delegate type (handle-backed or legacy).
    internal func IsImportedDelegateType(type TypeSymbol?) bool {
        if IsHandleBackedDelegateType(type) {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && ClrTypeUtilities.IsDelegateType(clr)
    }

    /// Tells whether [`type`](paramref) is any delegate or structural function type.
    internal func IsAnyDelegateType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is FunctionTypeSymbol or DelegateTypeSymbol {
            return true
        }
        return IsImportedDelegateType(bare)
    }

    /// Tells whether [`type`](paramref) is a legacy constructed imported delegate with symbolic type arguments.
    internal func IsConstructedLegacyDelegate(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return bare is ImportedTypeSymbol imp &&
            imp.OpenDefinition != nil &&
            imp.HasSubstitutableTypeArgument &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) &&
            ClrTypeUtilities.IsDelegateType(impClr)
    }

    /// Tells whether [`type`](paramref) is a non-value imported or built-in reference type.
    internal func IsImportedReferenceType(type TypeSymbol?) bool {
        if type == nil || IsValueType(type) {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return !cmd.Definition.Kinds.IsValueType
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return !clr.IsValueType
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a non-array imported reference type for `IsReferenceCompatible`.
    internal func IsImportedNonArrayReferenceType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return !cmd.Definition.Kinds.IsValueType
        }
        if bare is ImportedTypeSymbol importedReference {
            return importedReference.OpenDefinition?.IsValueType == false ||
                (
                    importedReference.OpenDefinition == nil &&
                        MetadataTypeSymbolQueries.TryGetLegacyClrType(importedReference, out var clr) &&
                        !clr.IsValueType &&
                        !clr.IsArray
                )
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an array type across G# and imported representations.
    internal func IsArrayType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol or MetadataArrayTypeSymbol {
            return true
        }
        return bare is ImportedTypeSymbol &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            clr.IsArray
    }

    /// Tells whether [`type`](paramref) is a single-dimensional zero-based (vector) array.
    internal func IsSzArrayType(type TypeSymbol?) bool {
        let coreType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if coreType == nil {
            return false
        }
        if coreType is ArrayTypeSymbol or SliceTypeSymbol {
            return true
        }
        if coreType is MetadataArrayTypeSymbol mdArray {
            return mdArray.IsVector
        }
        if coreType is RectangularArrayTypeSymbol {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(coreType, out var clr) && clr.IsArray && clr.IsSZArray
    }

    /// Extracts the array element type, rank, and vector flag when [`type`](paramref) is an array.
    internal func TryGetArrayShape(
        type TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?,
        out rank int32,
        out isVector bool
    ) bool {
        let coreType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if coreType is ArrayTypeSymbol arr {
            elementType = arr.ElementType
            rank = 1
            isVector = true
            return true
        }
        if coreType is SliceTypeSymbol slice {
            elementType = slice.ElementType
            rank = 1
            isVector = true
            return true
        }
        if coreType is RectangularArrayTypeSymbol rect {
            elementType = rect.ElementType
            rank = rect.Rank
            isVector = false
            return true
        }
        if coreType is MetadataArrayTypeSymbol mdArray {
            elementType = mdArray.ElementType
            rank = 1
            isVector = mdArray.IsVector
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(coreType, out var clr) &&
            clr.IsArray &&
            clr.GetElementType() is {} elemClr {
            elementType = TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
            rank = clr.GetArrayRank()
            isVector = clr.IsSZArray
            return true
        }
        elementType = nil
        rank = 0
        isVector = false
        return false
    }

    /// Tells whether [`type`](paramref) is a reference-type array element requiring `ldelem.ref`/`stelem.ref`.
    internal func IsReferenceTypeElement(elementType TypeSymbol?) bool {
        if elementType == nil {
            return false
        }
        if MetadataTypeSymbolQueries.IsObjectType(elementType) {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(elementType)
        if bare == nil {
            return false
        }
        if bare is PointerTypeSymbol or
            FunctionPointerTypeSymbol or
            MetadataFunctionPointerTypeSymbol or
            ByRefTypeSymbol or
            TypeParameterSymbol {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return !cmd.Definition.Kinds.IsValueType
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(elementType, out var clr) {
            return !clr.IsValueType && !clr.IsPointer && !clr.IsByRef && !clr.IsGenericParameter
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an element-independent base class or interface of all CLR arrays.
    internal func IsArraySupertype(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if MetadataTypeSymbolQueries.IsObjectType(bare) {
            return true
        }
        if bare is MetadataTypeSymbol md {
            if md.Module.Set.IsWellKnown(md.Module, md.Handle, SpecialType.Array) {
                return true
            }
            if !md.Module.IsCoreLibrary {
                return false
            }
            return IsArraySupertypeFullName(md.FullName)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return clr.IsSameAs(typeof(object)) ||
                clr.IsSameAs(typeof(Array)) ||
                clr.IsSameAs(typeof(IEnumerable)) ||
                clr.IsSameAs(typeof(ICollection)) ||
                clr.IsSameAs(typeof(IList)) ||
                clr.IsSameAs(typeof(ICloneable)) ||
                clr.IsSameAs(typeof(IStructuralComparable)) ||
                clr.IsSameAs(typeof(IStructuralEquatable))
        }
        return false
    }

    private func IsArraySupertypeFullName(fullName string) bool -> string.Equals(
        fullName,
        "System.Array",
        StringComparison.Ordinal
    ) ||
        string.Equals(fullName, "System.Collections.IEnumerable", StringComparison.Ordinal) ||
        string.Equals(fullName, "System.Collections.ICollection", StringComparison.Ordinal) ||
        string.Equals(fullName, "System.Collections.IList", StringComparison.Ordinal) ||
        string.Equals(fullName, "System.ICloneable", StringComparison.Ordinal) ||
        string.Equals(fullName, "System.Collections.IStructuralComparable", StringComparison.Ordinal) ||
        string.Equals(fullName, "System.Collections.IStructuralEquatable", StringComparison.Ordinal)

    /// Returns the built-in primitive (cref:SpecialType) of [`type`](paramref), or `SpecialType.None`.
    /// Never unwraps value-type `Nullable<V>` and never matches enums.
    internal func TryGetBuiltInPrimitiveSpecialType(type TypeSymbol?) SpecialType {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil || bare.IsStatedNullable {
            return SpecialType.None
        }
        if bare is MetadataFunctionPointerTypeSymbol {
            return SpecialType.IntPtr
        }
        let direct = MetadataStructLayout.GetBuiltInSpecialType(bare)
        if direct != SpecialType.None {
            return direct
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return MapLegacyPrimitiveClrToSpecialType(clr)
        }
        return SpecialType.None
    }

    private func MapLegacyPrimitiveClrToSpecialType(clr Type) SpecialType {
        if clr.IsSameAs(typeof(bool)) {
            return SpecialType.Boolean
        }
        if clr.IsSameAs(typeof(char)) {
            return SpecialType.Char
        }
        if clr.IsSameAs(typeof(int8)) {
            return SpecialType.SByte
        }
        if clr.IsSameAs(typeof(uint8)) {
            return SpecialType.Byte
        }
        if clr.IsSameAs(typeof(int16)) {
            return SpecialType.Int16
        }
        if clr.IsSameAs(typeof(uint16)) {
            return SpecialType.UInt16
        }
        if clr.IsSameAs(typeof(int32)) {
            return SpecialType.Int32
        }
        if clr.IsSameAs(typeof(uint32)) {
            return SpecialType.UInt32
        }
        if clr.IsSameAs(typeof(int64)) {
            return SpecialType.Int64
        }
        if clr.IsSameAs(typeof(uint64)) {
            return SpecialType.UInt64
        }
        if clr.IsSameAs(typeof(nint)) {
            return SpecialType.IntPtr
        }
        if clr.IsSameAs(typeof(nuint)) {
            return SpecialType.UIntPtr
        }
        if clr.IsSameAs(typeof(float32)) {
            return SpecialType.Single
        }
        if clr.IsSameAs(typeof(float64)) {
            return SpecialType.Double
        }
        if clr.IsSameAs(typeof(decimal)) {
            return SpecialType.Decimal
        }
        if clr.IsSameAs(typeof(string)) {
            return SpecialType.String
        }
        return SpecialType.None
    }

    /// Tells whether [`type`](paramref) denotes `System.String`.
    internal func IsStringType(type TypeSymbol?) bool -> TryGetBuiltInPrimitiveSpecialType(type) == SpecialType.String

    /// Tells whether [`type`](paramref) denotes `System.Char`.
    internal func IsCharType(type TypeSymbol?) bool -> TryGetBuiltInPrimitiveSpecialType(type) == SpecialType.Char

    /// Extracts the numeric (cref:SpecialType) when [`type`](paramref) is one of the 14 CLR numeric primitives.
    internal func TryGetNumericSpecialType(type TypeSymbol?, out special SpecialType) bool {
        let candidate = TryGetBuiltInPrimitiveSpecialType(type)
        if IsNumericSpecialType(candidate) {
            special = candidate
            return true
        }
        special = SpecialType.None
        return false
    }

    internal func IsNumericSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.SByte,
        SpecialType.Byte,
        SpecialType.Int16,
        SpecialType.UInt16,
        SpecialType.Int32,
        SpecialType.UInt32,
        SpecialType.Int64,
        SpecialType.UInt64,
        SpecialType.IntPtr,
        SpecialType.UIntPtr,
        SpecialType.Single,
        SpecialType.Double,
        SpecialType.Decimal,
        SpecialType.Char: true
        default: false
    }

    internal func IsUnsignedSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.Byte,
        SpecialType.UInt16,
        SpecialType.UInt32,
        SpecialType.UInt64,
        SpecialType.UIntPtr,
        SpecialType.Char: true
        default: false
    }

    internal func Is32BitOrSmallerSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.SByte,
        SpecialType.Byte,
        SpecialType.Int16,
        SpecialType.UInt16,
        SpecialType.Int32,
        SpecialType.UInt32,
        SpecialType.Char,
        SpecialType.Boolean: true
        default: false
    }

    /// Maps a numeric (cref:SpecialType) to its host reflection (cref:Type) for `System.Decimal` operator lookup.
    internal func TryGetHostNumericType(special SpecialType, @NotNullWhen(true) out hostType Type?) bool {
        hostType = switch special {
            case SpecialType.SByte: typeof(int8)
            case SpecialType.Byte: typeof(uint8)
            case SpecialType.Int16: typeof(int16)
            case SpecialType.UInt16: typeof(uint16)
            case SpecialType.Int32: typeof(int32)
            case SpecialType.UInt32: typeof(uint32)
            case SpecialType.Int64: typeof(int64)
            case SpecialType.UInt64: typeof(uint64)
            case SpecialType.IntPtr: typeof(nint)
            case SpecialType.UIntPtr: typeof(nuint)
            case SpecialType.Single: typeof(float32)
            case SpecialType.Double: typeof(float64)
            case SpecialType.Decimal: typeof(decimal)
            case SpecialType.Char: typeof(char)
            default: default(Type?)
        }
        return hostType != nil
    }

    /// Returns the underlying primitive (cref:TypeSymbol) when [`type`](paramref) is a source,
    /// handle-backed, or legacy enum.
    internal func GetEnumUnderlyingTypeSymbol(type TypeSymbol?) TypeSymbol? {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil || bare.IsStatedNullable {
            return nil
        }
        if bare is EnumSymbol enumSym {
            return enumSym.UnderlyingType
        }
        if TryGetMetadataDefinition(bare, out var md) && md.Kinds.IsEnum {
            if LayoutHostTypes.TryGetEnumUnderlyingType(md, out var mdUnderlying) {
                return mdUnderlying
            }
            return nil
        }
        // SafeIsEnum goes first: GetEnumUnderlyingTypeSafe throws for a class whose base is in a missing assembly.
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clrType) &&
            ClrTypeUtilities.SafeIsEnum(clrType) &&
            clrType.GetEnumUnderlyingTypeSafe() is {} underlying {
            return TypeSymbol.FromClrTypeWithoutNullability(underlying, NullabilityFreeReason.TypeStructure)
        }
        return nil
    }

    /// Extracts the underlying (cref:SpecialType) when [`type`](paramref) is an enum.
    internal func TryGetEnumUnderlyingSpecialType(type TypeSymbol?, out special SpecialType) bool {
        if GetEnumUnderlyingTypeSymbol(type) is {} underlying {
            special = TryGetBuiltInPrimitiveSpecialType(underlying)
            return special != SpecialType.None
        }
        special = SpecialType.None
        return false
    }

    /// Compares two type symbols for runtime type identity across handle-backed and legacy models.
    /// Never equates `Nullable<V>` with `V` and preserves assembly identity for handle-backed types.
    internal func AreSameRuntimeType(left TypeSymbol?, right TypeSymbol?) bool {
        if left == nil || right == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        let leftBare = UnwrapModifiersAndAnnotations(left)
        let rightBare = UnwrapModifiersAndAnnotations(right)
        if leftBare == nil || rightBare == nil {
            return false
        }
        if object.ReferenceEquals(leftBare, rightBare) {
            return true
        }
        let leftNullable = TryGetValueTypeNullableUnderlying(leftBare, out var leftInner)
        let rightNullable = TryGetValueTypeNullableUnderlying(rightBare, out var rightInner)
        if leftNullable != rightNullable {
            return false
        }
        if leftNullable && rightNullable {
            return AreSameRuntimeType(leftInner, rightInner)
        }
        var leftRuntime = leftBare
        if leftRuntime.TryGetStatedNullableUnderlying(out var leftRefInner) {
            leftRuntime = UnwrapModifiersAndAnnotations(leftRefInner) ?? leftRefInner
        }
        var rightRuntime = rightBare
        if rightRuntime.TryGetStatedNullableUnderlying(out var rightRefInner) {
            rightRuntime = UnwrapModifiersAndAnnotations(rightRefInner) ?? rightRefInner
        }
        if object.ReferenceEquals(leftRuntime, rightRuntime) {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(leftRuntime, out var leftSet) {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(leftSet, leftRuntime)
            return MetadataAssignability.AreStructurallyEqual(leftSet, leftRuntime, rightRuntime, context)
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(rightRuntime, out var rightSet) {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(rightSet, rightRuntime)
            return MetadataAssignability.AreStructurallyEqual(rightSet, leftRuntime, rightRuntime, context)
        }
        return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(leftRuntime, rightRuntime)
    }

    private func TryGetValueTypeNullableUnderlying(type TypeSymbol, @NotNullWhen(true) out inner TypeSymbol?) bool {
        if type.TryGetStatedNullableUnderlying(out var stated) && IsValueType(stated) {
            inner = stated
            return true
        }
        if type is ConstructedMetadataTypeSymbol cmd &&
            cmd.TypeArguments.Length == 1 &&
            cmd.Definition.Module.Set.IsWellKnown(cmd.Definition.Module, cmd.Definition.Handle, SpecialType.Nullable) {
            inner = cmd.TypeArguments[0]
            return true
        }
        inner = nil
        return false
    }

    /// Tells whether two constructed generic reference types denote the same closed CLR shape.
    internal func SameClosedReferenceShape(a TypeSymbol?, b TypeSymbol?) bool {
        let aBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(a)
        let bBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(b)
        if aBare == nil || bBare == nil || IsValueType(aBare) || IsValueType(bBare) {
            return false
        }
        if Conversion.NeedsSymbolicNominalProof(aBare) || Conversion.NeedsSymbolicNominalProof(bBare) {
            return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(aBare, bBare)
        }
        if aBare is ConstructedMetadataTypeSymbol aCon && bBare is ConstructedMetadataTypeSymbol bCon {
            if !MetadataTypeSymbolQueries.AreSameDefinition(aCon.Definition, bCon.Definition) ||
                aCon.TypeArguments.Length != bCon.TypeArguments.Length {
                return false
            }
            for var i = 0; i < aCon.TypeArguments.Length; i++ {
                if !AreSameRuntimeType(aCon.TypeArguments[i], bCon.TypeArguments[i]) {
                    return false
                }
            }
            return true
        }
        if !TryGetLegacyClosedReferenceShape(aBare, out var aDef, out var aArgs) ||
            !TryGetLegacyClosedReferenceShape(bBare, out var bDef, out var bArgs) {
            return false
        }
        if !aDef.IsSameAs(bDef) || aArgs.Length != bArgs.Length {
            return false
        }
        for var i = 0; i < aArgs.Length; i++ {
            if aArgs[i] == nil || bArgs[i] == nil || !aArgs[i].IsSameAs(bArgs[i]) {
                return false
            }
        }
        return true
    }

    private func TryGetLegacyClosedReferenceShape(
        type TypeSymbol?,
        @NotNullWhen(true) out definition Type?,
        @NotNullWhen(true) out args []?Type
    ) bool {
        definition = nil
        args = nil
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) || !clr.IsGenericType || clr.IsValueType {
            return false
        }
        definition = clr.GetGenericTypeDefinition()
        if type is ImportedTypeSymbol imported &&
            !imported.TypeArguments.IsDefaultOrEmpty &&
            imported.TypeArguments.Length == clr.GetGenericArguments().Length {
            let symbolicArgs = [imported.TypeArguments.Length]Type
            for var i = 0; i < symbolicArgs.Length; i++ {
                if !MetadataTypeSymbolQueries.TryGetLegacyClrType(imported.TypeArguments[i], out var argClr) {
                    return false
                }
                symbolicArgs[i] = argClr
            }
            args = symbolicArgs
            return true
        }
        args = clr.GetGenericArguments()
        return true
    }

    /// Tells whether reference type [`source`](paramref) widens to [`target`](paramref) via base
    /// class or interface assignability across handle-backed and legacy symbols.
    internal func IsReferenceOrInterfaceAssignable(
        source TypeSymbol?,
        target TypeSymbol?,
        fallbackImageSet ReferenceImageSet? = nil
    ) bool {
        let srcBare = UnwrapModifiersAndAnnotations(source)
        let dstBare = UnwrapModifiersAndAnnotations(target)
        if srcBare == nil || dstBare == nil || IsValueType(srcBare) || IsValueType(dstBare) {
            return false
        }
        let src = if srcBare.TryGetStatedNullableUnderlying(out var srcRef) {
            UnwrapModifiersAndAnnotations(srcRef) ?? srcRef
        } else {
            srcBare
        }
        let dst = if dstBare.TryGetStatedNullableUnderlying(out var dstRef) {
            UnwrapModifiersAndAnnotations(dstRef) ?? dstRef
        } else {
            dstBare
        }
        if Conversion.NeedsSymbolicNominalProof(src) || Conversion.NeedsSymbolicNominalProof(dst) {
            return Conversion.IsRepresentationPreservingImplicit(src, dst)
        }
        var imageSet ReferenceImageSet? = nil
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(src, out var srcSet) {
            imageSet = srcSet
        } else if MetadataTypeSymbolQueries.TryGetOwnerImageSet(dst, out var dstSet) {
            imageSet = dstSet
        } else {
            imageSet = fallbackImageSet
        }
        if imageSet != nil {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, src)
            let normSrc = MetadataTypeSubstitution.NormalizeSourceLinkedType(imageSet, src, context)
            let normDst = MetadataTypeSubstitution.NormalizeSourceLinkedType(imageSet, dst, context)
            if MetadataAssignability.IsAssignableTo(imageSet, normSrc, normDst, context) {
                return true
            }
            if !(normSrc is ImportedTypeSymbol) && !(normDst is ImportedTypeSymbol) {
                return false
            }
        }
        let hasSymbolicArgs = (src is ImportedTypeSymbol srcImp && !srcImp.TypeArguments.IsDefaultOrEmpty) ||
            (dst is ImportedTypeSymbol dstImp && !dstImp.TypeArguments.IsDefaultOrEmpty)
        if !hasSymbolicArgs &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(src, out var srcClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(dst, out var dstClr) {
            if !srcClr.IsValueType && !dstClr.IsValueType && ClrTypeUtilities.IsAssignableByName(dstClr, srcClr) {
                return true
            }
            if dstClr.IsInterface && ClrTypeUtilities.ImplementsInterfaceByName(srcClr, dstClr) {
                return true
            }
        }
        return Conversion.IsRepresentationPreservingImplicit(src, dst)
    }

    /// Tells whether [`symbol`](paramref) matches [`reflectionType`](paramref) by assembly/type identity.
    internal func MatchesReflectionType(
        symbol TypeSymbol?,
        reflectionType Type,
        references ReferenceResolver? = nil
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) {
            return ClrTypeUtilities.AreSame(legacyClr, reflectionType)
        }
        if MetadataTypeSymbolQueries.TryGetReflectionType(bare, references, out var bridgedClr) {
            return ClrTypeUtilities.AreSame(bridgedClr, reflectionType)
        }
        return false
    }

    /// Tells whether [`symbol`](paramref) is a generic type whose open definition matches [`openReflectionType`](paramref).
    internal func MatchesOpenGenericDefinition(
        symbol TypeSymbol?,
        openReflectionType Type?,
        references ReferenceResolver? = nil
    ) bool {
        if openReflectionType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare is ImportedTypeSymbol{OpenDefinition: {} sourceOpen} {
            return ClrTypeUtilities.AreSame(sourceOpen, openReflectionType)
        }
        if bare is ConstructedMetadataTypeSymbol constructed &&
            MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                constructed.Definition,
                references,
                out var resolvedDef
            ) {
            return ClrTypeUtilities.AreSame(resolvedDef, openReflectionType)
        }
        return false
    }

    /// Classifies the eight core-BCL awaitable types with specialized `AsyncHelpers.Await` overloads
    /// for handle-backed metadata symbols without touching `System.Type` (ADR-0232 D4).
    internal func TryClassifyHandleBackedRuntimeAwaitable(
        type TypeSymbol?,
        capabilities RuntimeAsyncCapabilities?,
        out kind MethodBodyEmitter.SpecializedRuntimeAwaitKind
    ) bool {
        kind = default(MethodBodyEmitter.SpecializedRuntimeAwaitKind)
        if type == nil || capabilities == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            if !IsCoreBclAssemblyIdentity(def.Module.Identity) {
                return false
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.Task`1", StringComparison.Ordinal) &&
                capabilities.AwaitGenericTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericTask
                return true
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.ValueTask`1", StringComparison.Ordinal) &&
                capabilities.AwaitGenericValueTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericValueTask
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitGenericConfiguredTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericConfiguredTaskAwaitable
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitGenericConfiguredValueTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericConfiguredValueTaskAwaitable
                return true
            }
            return false
        }
        if bare is MetadataTypeSymbol def {
            if !IsCoreBclAssemblyIdentity(def.Module.Identity) {
                return false
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.Task", StringComparison.Ordinal) &&
                capabilities.AwaitTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.Task
                return true
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.ValueTask", StringComparison.Ordinal) &&
                capabilities.AwaitValueTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.ValueTask
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredTaskAwaitable",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitConfiguredTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.ConfiguredTaskAwaitable
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitConfiguredValueTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.ConfiguredValueTaskAwaitable
                return true
            }
        }
        return false
    }

    private func IsCoreBclAssemblyIdentity(identity AssemblyIdentity) bool {
        let simpleName = identity.Name
        if !string.Equals(simpleName, "System.Runtime", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(simpleName, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(simpleName, "System.Threading.Tasks", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(simpleName, "mscorlib", StringComparison.OrdinalIgnoreCase) {
            return false
        }
        let token = identity.PublicKeyToken
        if token.IsDefault || token.Length != 8 {
            return false
        }
        return MatchesPublicKeyToken(token, 0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A) ||
            MatchesPublicKeyToken(token, 0x7C, 0xEC, 0x85, 0xD7, 0xBE, 0xA7, 0x79, 0x8E) ||
            MatchesPublicKeyToken(token, 0xB7, 0x7A, 0x5C, 0x56, 0x19, 0x34, 0xE0, 0x89)
    }

    private func MatchesPublicKeyToken(
        token ImmutableArray[uint8],
        b0 uint8,
        b1 uint8,
        b2 uint8,
        b3 uint8,
        b4 uint8,
        b5 uint8,
        b6 uint8,
        b7 uint8
    ) bool -> token[0] == b0 &&
        token[1] == b1 &&
        token[2] == b2 &&
        token[3] == b3 &&
        token[4] == b4 &&
        token[5] == b5 &&
        token[6] == b6 &&
        token[7] == b7

    /// Extracts the underlying (cref:MetadataTypeSymbol) definition for a handle-backed type or construction.
    internal func TryGetMetadataDefinition(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            definition = md
            return true
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            definition = cmd.Definition
            return true
        }
        definition = nil
        return false
    }

    /// Finds a handle-backed method by name and optional parameter count, walking base types when inherited.
    internal func TryFindMetadataMethod(
        type TypeSymbol?,
        name string,
        paramCount int32,
        requirePublicInstance bool,
        @NotNullWhen(true) out method MetadataMethodSymbol?
    ) bool {
        if !TryGetMetadataDefinition(type, out var current) {
            method = nil
            return false
        }
        var depth = 0
        while current != nil && depth < MaxTypeWalkDepth {
            for candidate in current.GetMethods(name) {
                let isPublic = (candidate.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                let isStatic = (candidate.Flags & MethodAttributes.Static) != 0
                if requirePublicInstance && (!isPublic || isStatic) {
                    continue
                }
                if paramCount >= 0 && candidate.Signature.Parameters.Length != paramCount {
                    continue
                }
                method = candidate
                return true
            }
            if current.BaseDefinition is {} baseResolved &&
                current.Module.Set.GetTypeSymbol(baseResolved) is {} baseDef {
                current = baseDef
                depth++
            } else {
                break
            }
        }
        method = nil
        return false
    }

    /// Finds the canonical `(object, IntPtr)` constructor on a handle-backed delegate type.
    internal func TryFindMetadataDelegateCtor(
        delegateType TypeSymbol?,
        @NotNullWhen(true) out ctor MetadataMethodSymbol?
    ) bool {
        if !TryGetMetadataDefinition(delegateType, out var def) || !def.Kinds.IsDelegate {
            ctor = nil
            return false
        }
        for candidate in def.Constructors {
            if candidate.Signature.Parameters.Length == 2 {
                ctor = candidate
                return true
            }
        }
        ctor = nil
        return false
    }

    /// Finds the `(void*, int32)` constructor on a handle-backed `Span<T>` / `ReadOnlySpan<T>` type.
    internal func TryFindMetadataSpanPointerCtor(
        spanType TypeSymbol?,
        @NotNullWhen(true) out ctor MetadataMethodSymbol?
    ) bool {
        if !TryGetMetadataDefinition(spanType, out var def) {
            ctor = nil
            return false
        }
        for candidate in def.Constructors {
            let parameters = candidate.Signature.Parameters
            if parameters.Length != 2 {
                continue
            }
            if parameters[0].Type is PointerTypeSymbol ptr &&
                MetadataTypeSymbolQueries.IsVoidType(ptr.PointeeType) &&
                TryGetBuiltInPrimitiveSpecialType(parameters[1].Type) == SpecialType.Int32 {
                ctor = candidate
                return true
            }
        }
        ctor = nil
        return false
    }

    /// Finds the `(char[])` constructor on handle-backed `System.String`, resolving `System.String`
    /// from [`sourceType`](paramref)'s image set when [`stringType`](paramref) is built-in `TypeSymbol.String`.
    internal func TryFindMetadataStringCharArrayCtor(
        stringType TypeSymbol?,
        sourceType TypeSymbol?,
        @NotNullWhen(true) out ctor MetadataMethodSymbol?,
        @NotNullWhen(true) out ownerType MetadataTypeSymbol?
    ) bool {
        var def MetadataTypeSymbol? = nil
        if TryGetMetadataDefinition(stringType, out var directDef) {
            def = directDef
        } else if TryFindAnyOwnerImageSet(sourceType, out var imageSet) {
            let resolved = imageSet.WellKnown.TryGet("System.String") ??
                imageSet.TryResolveVisibleName("System.String", false)
            if resolved != nil {
                def = imageSet.GetTypeSymbol(resolved)
            }
        }
        if def == nil {
            ctor = nil
            ownerType = nil
            return false
        }
        for candidate in def.Constructors {
            let parameters = candidate.Signature.Parameters
            if parameters.Length != 1 {
                continue
            }
            if TryGetArrayShape(parameters[0].Type, out var elem, out _, out var isVector) &&
                isVector &&
                IsCharType(elem) {
                ctor = candidate
                ownerType = def
                return true
            }
        }
        ctor = nil
        ownerType = nil
        return false
    }

    /// Finds a single-type-parameter generic method by name on `System.Runtime.CompilerServices.Unsafe`.
    internal func TryFindMetadataUnsafeGenericMethod(
        imageSet ReferenceImageSet,
        methodName string,
        @NotNullWhen(true) out method MetadataMethodSymbol?
    ) bool {
        let resolved = imageSet.WellKnown.TryGet("System.Runtime.CompilerServices.Unsafe") ??
            imageSet.TryResolveVisibleName("System.Runtime.CompilerServices.Unsafe", false)
        if resolved == nil || imageSet.GetTypeSymbol(resolved) is not{} unsafeDef {
            method = nil
            return false
        }
        for candidate in unsafeDef.GetMethods(methodName) {
            if (candidate.Flags & MethodAttributes.Static) != 0 && candidate.GenericParameters.Parameters.Length == 1 {
                method = candidate
                return true
            }
        }
        method = nil
        return false
    }

    /// Resolves a user-defined `op_Implicit` / `op_Explicit` conversion operator on handle-backed
    /// [`from`](paramref) or [`to`](paramref) types with full generic substitution, preserving
    /// `ClrOperatorResolution.ResolveConversionUncached`'s two-pass precedence (all `op_Implicit`
    /// on source then target before any `op_Explicit`).
    internal func TryResolveHandleBackedConversionOperator(
        from TypeSymbol,
        to TypeSymbol,
        allowExplicit bool,
        context CompilationImportContext?,
        @NotNullWhen(true) out method MetadataMethodSymbol?,
        @NotNullWhen(true) out declaringOwner TypeSymbol?
    ) bool {
        let fromOwner = UnwrapValueNullableOwner(from)
        let toOwner = UnwrapValueNullableOwner(to)
        // Pass 1: implicits on source then target.
        if fromOwner != nil &&
            TryFindConversionOperatorOnOwner(
                fromOwner,
                "op_Implicit",
                from,
                to,
                context,
                out method,
                out declaringOwner
            ) {
            return true
        }
        if toOwner != nil &&
            TryFindConversionOperatorOnOwner(
                toOwner,
                "op_Implicit",
                from,
                to,
                context,
                out method,
                out declaringOwner
            ) {
            return true
        }
        if !allowExplicit {
            method = nil
            declaringOwner = nil
            return false
        }
        // Pass 2: explicits on source then target.
        if fromOwner != nil &&
            TryFindConversionOperatorOnOwner(
                fromOwner,
                "op_Explicit",
                from,
                to,
                context,
                out method,
                out declaringOwner
            ) {
            return true
        }
        if toOwner != nil &&
            TryFindConversionOperatorOnOwner(
                toOwner,
                "op_Explicit",
                from,
                to,
                context,
                out method,
                out declaringOwner
            ) {
            return true
        }
        method = nil
        declaringOwner = nil
        return false
    }

    private func UnwrapValueNullableOwner(type TypeSymbol?) TypeSymbol? {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil {
            return nil
        }
        if TryGetValueTypeNullableUnderlying(bare, out var inner) {
            return UnwrapModifiersAndAnnotations(inner)
        }
        return bare
    }

    private func TryFindConversionOperatorOnOwner(
        owner TypeSymbol,
        opName string,
        from TypeSymbol,
        to TypeSymbol,
        context CompilationImportContext?,
        @NotNullWhen(true) out method MetadataMethodSymbol?,
        @NotNullWhen(true) out declaringOwner TypeSymbol?
    ) bool {
        if !TryGetMetadataDefinition(owner, out var def) {
            method = nil
            declaringOwner = nil
            return false
        }
        let set = def.Module.Set
        let effectiveContext = context ?? MetadataTypeSymbolQueries.GetOrCreateImportContext(set, owner)
        let typeArgs = MetadataUserTokenResolver.GetGenericTypeArguments(owner)
        for candidate in def.GetMethods(opName) {
            if (candidate.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                (candidate.Flags & MethodAttributes.Static) == 0 ||
                (candidate.Flags & MethodAttributes.SpecialName) == 0 ||
                candidate.Signature.Parameters.Length != 1 {
                continue
            }
            let substituted = if !typeArgs.IsDefaultOrEmpty {
                MetadataTypeSubstitution.SubstituteMethodSignature(
                    set,
                    candidate,
                    typeArgs,
                    ImmutableArray[TypeSymbol].Empty,
                    effectiveContext
                )
            } else {
                candidate.Signature
            }
            if AreSameRuntimeType(substituted.Parameters[0].Type, from) &&
                AreSameRuntimeType(substituted.ReturnType, to) {
                method = candidate
                declaringOwner = owner
                return true
            }
        }
        method = nil
        declaringOwner = nil
        return false
    }
}
