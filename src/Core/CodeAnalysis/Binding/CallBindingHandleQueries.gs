// <copyright file="CallBindingHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Shared handle-backed and model-agnostic type, delegate, operator, awaitable, collection,
/// and constraint queries for `ExpressionBinder.Calls*`, `OverloadResolution/*`,
/// `ExpressionBinder.Operators`, `ClrOperatorResolution`, `ExpressionBinder.Literals`,
/// `ExpressionBinder.gs`, `LambdaBinder`, `ExpressionBinder.UserIndexers`, and
/// `ExpressionBinder.ManagedReferences` (ADR-0209 PR 6e-v).
internal shared class CallBindingHandleQueries {
    private const MaxTypeWalkDepth int32 = MetadataTypeSymbolQueries.MaxExactProjectionDepth
    private const MaxHierarchyDepth int32 = 256

    // -------------------------------------------------------------------------
    // Concrete CLR backing & reflection projection (zero-allocation mlc fast path)
    // -------------------------------------------------------------------------

    /// Zero-allocation check for whether [`type`](paramref) or a composite around it reaches a
    /// handle-backed metadata symbol, including sequence, map, channel, function, and symbolic imported composites.
    internal func ContainsHandleBackedSymbolExtended(type TypeSymbol?) bool ->
    MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(type)

    /// Tells whether [`type`](paramref) has a concrete imported or built-in CLR backing
    /// (legacy `ClrType` OR handle-backed metadata representation with no same-compilation
    /// user types or source type parameters).
    internal func HasConcreteClrBacking(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if MemberLookupHandleQueries.HasLegacyClrType(type) {
            return true
        }
        if type.IsBuiltInOnlyOwnership || !ContainsHandleBackedSymbolExtended(type) {
            return false
        }
        var visits = 0
        var memo Dictionary[TypeSymbol, int32]? = nil
        var hitDepthLimit = false
        return HasConcreteClrBackingCore(type, depth: 0, &visits, &memo, &hitDepthLimit, out _)
    }

    private func HasConcreteClrBackingCore(
        type TypeSymbol?,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, int32]?,
        ref hitDepthLimit bool,
        out height int32
    ) bool {
        height = 0
        if type == nil {
            return false
        }
        if depth >= MaxTypeWalkDepth {
            hitDepthLimit = true
            return false
        }
        if MemberLookupHandleQueries.HasLegacyClrType(type) {
            return true
        }
        if memo != nil && memo.TryGetValue(type, out var cachedHeight) {
            if cachedHeight < 0 {
                return false
            }
            if depth + cachedHeight >= MaxTypeWalkDepth {
                hitDepthLimit = true
                return false
            }
            height = cachedHeight
            return true
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
        }
        var subHitDepthLimit = false
        let ok = HasConcreteClrBackingUncached(type, depth, &visits, &memo, &subHitDepthLimit, out height)
        if subHitDepthLimit {
            hitDepthLimit = true
        }
        if memo is {} activeMemo {
            if ok {
                activeMemo[type] = height
            } else if !subHitDepthLimit {
                activeMemo[type] = -1
            }
        }
        return ok
    }

    private func HasConcreteClrBackingUncached(
        type TypeSymbol,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, int32]?,
        ref hitDepthLimit bool,
        out height int32
    ) bool {
        height = 0
        let current = ConversionMetadataHelpers.StripModifiers(type)
        if current == nil {
            return false
        }
        if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            if !HasConcreteClrBackingCore(annotatedBase, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                return false
            }
            height = h + 1
            return true
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            if !HasConcreteClrBackingCore(platformUnderlying, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                return false
            }
            height = h + 1
            return true
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            if !HasConcreteClrBackingCore(nullableUnderlying, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                return false
            }
            height = h + 1
            return true
        }
        switch current {
            case MetadataTypeSymbol {
                height = 0
                return true
            }
            case constructed is ConstructedMetadataTypeSymbol {
                var maxChildHeight = 0
                for arg in constructed.TypeArguments {
                    if !HasConcreteClrBackingCore(arg, depth + 1, &visits, &memo, &hitDepthLimit, out var childH) {
                        return false
                    }
                    if childH + 1 > maxChildHeight {
                        maxChildHeight = childH + 1
                    }
                }
                height = maxChildHeight
                return true
            }
            case metaArr is MetadataArrayTypeSymbol {
                if !HasConcreteClrBackingCore(
                    metaArr.ElementType,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var h
                ) {
                    return false
                }
                height = h + 1
                return true
            }
            case metaFp is MetadataFunctionPointerTypeSymbol {
                if !HasConcreteClrBackingCore(
                    metaFp.ReturnType,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var retH
                ) {
                    return false
                }
                var maxChildHeight = retH + 1
                for p in metaFp.ParameterTypes {
                    if !HasConcreteClrBackingCore(p, depth + 1, &visits, &memo, &hitDepthLimit, out var pH) {
                        return false
                    }
                    if pH + 1 > maxChildHeight {
                        maxChildHeight = pH + 1
                    }
                }
                height = maxChildHeight
                return true
            }
            case slice is SliceTypeSymbol {
                if !HasConcreteClrBackingCore(slice.ElementType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case arr is ArrayTypeSymbol {
                if !HasConcreteClrBackingCore(arr.ElementType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case rect is RectangularArrayTypeSymbol {
                if !HasConcreteClrBackingCore(rect.ElementType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case ptr is PointerTypeSymbol {
                if !HasConcreteClrBackingCore(ptr.PointeeType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case byRef is ByRefTypeSymbol {
                if !HasConcreteClrBackingCore(byRef.PointeeType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case seq is SequenceTypeSymbol {
                if !HasConcreteClrBackingCore(seq.ElementType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case aseq is AsyncSequenceTypeSymbol {
                if !HasConcreteClrBackingCore(aseq.ElementType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case ch is ChannelTypeSymbol {
                if !HasConcreteClrBackingCore(ch.ElementType, depth + 1, &visits, &memo, &hitDepthLimit, out var h) {
                    return false
                }
                height = h + 1
                return true
            }
            case map_ is MapTypeSymbol {
                if !HasConcreteClrBackingCore(map_.KeyType, depth + 1, &visits, &memo, &hitDepthLimit, out var kH) ||
                    !HasConcreteClrBackingCore(map_.ValueType, depth + 1, &visits, &memo, &hitDepthLimit, out var vH) {
                    return false
                }
                height = Math.Max(kH, vH) + 1
                return true
            }
            case tuple is TupleTypeSymbol {
                var maxChildHeight = 0
                for elem in tuple.ElementTypes {
                    if !HasConcreteClrBackingCore(elem, depth + 1, &visits, &memo, &hitDepthLimit, out var eH) {
                        return false
                    }
                    if eH + 1 > maxChildHeight {
                        maxChildHeight = eH + 1
                    }
                }
                height = maxChildHeight
                return true
            }
            case fn is FunctionTypeSymbol {
                var maxChildHeight = 0
                if fn.ReturnType != TypeSymbol.Void {
                    if !HasConcreteClrBackingCore(
                        fn.ReturnType,
                        depth + 1,
                        &visits,
                        &memo,
                        &hitDepthLimit,
                        out var rH
                    ) {
                        return false
                    }
                    maxChildHeight = rH + 1
                }
                for p in fn.ParameterTypes {
                    if !HasConcreteClrBackingCore(p, depth + 1, &visits, &memo, &hitDepthLimit, out var pH) {
                        return false
                    }
                    if pH + 1 > maxChildHeight {
                        maxChildHeight = pH + 1
                    }
                }
                height = maxChildHeight
                return true
            }
            default {
                return false
            }
        }
    }

    /// Tells whether [`type`](paramref) has no imported CLR backing and therefore reaches
    /// reflection-based overload resolution as an erased placeholder (same-compilation user
    /// type or source type parameter).
    internal func IsErasedWithoutImportedClrBacking(type TypeSymbol?) bool -> type != nil &&
        !HasConcreteClrBacking(type)

    /// Resolves the reflection (cref:Type) for [`type`](paramref), preserving `Nullable<V>` for
    /// value-type nullables (`GetEffectiveClrType` semantics) and supporting handle-backed composites.
    internal func TryGetEffectiveReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        if !ContainsHandleBackedSymbolExtended(type) {
            if NullableTypeSymbol.GetEffectiveClrType(type) is {} legacy {
                clrType = legacy
                return true
            }
            clrType = nil
            return false
        }
        if type is ByRefTypeSymbol byRef {
            if TryGetEffectiveReflectionType(byRef.PointeeType, references, out var ptClr, allowSymbolicErasure) &&
                !ptClr.IsByRef {
                clrType = ptClr.MakeByRefType()
                return true
            }
            clrType = nil
            return false
        }
        return TryGetReflectionTypeExtended(type, references, out clrType, allowSymbolicErasure)
    }

    internal func GetEffectiveReflectionTypeOrNull(
        type TypeSymbol?,
        references ReferenceResolver? = nil,
        allowSymbolicErasure bool = false
    ) Type? -> if TryGetEffectiveReflectionType(type, references, out var resolved, allowSymbolicErasure) {
        resolved
    } else {
        nil
    }

    /// Resolves the reflection (cref:Type) of [`type`](paramref) with top-level stated-nullable
    /// wrappers peeled (`TypeSymbol.ClrType` semantics for operator discovery and receiver lookup).
    internal func TryGetUnwrappedReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        if !ContainsHandleBackedSymbolExtended(type) {
            return MemberLookupHandleQueries.TryGetLegacyClrType(type, out clrType)
        }
        let peeled = if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            nullableUnderlying
        } else {
            type
        }
        return TryGetReflectionTypeExtended(peeled, references, out clrType, allowSymbolicErasure)
    }

    internal func GetUnwrappedReflectionTypeOrNull(
        type TypeSymbol?,
        references ReferenceResolver? = nil,
        allowSymbolicErasure bool = false
    ) Type? -> if TryGetUnwrappedReflectionType(type, references, out var resolved, allowSymbolicErasure) {
        resolved
    } else {
        nil
    }

    /// Resolves a reflection (cref:Type) for [`type`](paramref), extending
    /// (cref:MemberLookupHandleQueries.TryGetReflectionType) to cover handle-backed `SequenceTypeSymbol`,
    /// `AsyncSequenceTypeSymbol`, `MapTypeSymbol`, `ChannelTypeSymbol`, and `FunctionTypeSymbol`.
    internal func TryGetReflectionTypeExtended(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        let hasHandleBacked = ContainsHandleBackedSymbolExtended(type)
        if !allowSymbolicErasure {
            if !hasHandleBacked {
                return MemberLookupHandleQueries.TryGetReflectionType(
                    type,
                    references,
                    out clrType,
                    allowSymbolicErasure: false
                )
            }
            return MetadataTypeSymbolQueries.TryGetExactReflectionType(type, references, out clrType)
        }
        if hasHandleBacked && MetadataTypeSymbolQueries.TryGetExactReflectionType(type, references, out clrType) {
            return true
        }
        if MemberLookupHandleQueries.TryGetReflectionType(type, references, out clrType, allowSymbolicErasure) {
            return true
        }
        if !hasHandleBacked {
            clrType = nil
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            clrType = nil
            return false
        }
        if bare is SequenceTypeSymbol seq &&
            TryGetEffectiveReflectionType(seq.ElementType, references, out var seqElem, allowSymbolicErasure) {
            return TryMakeGenericFromName(
                "System.Collections.Generic.IEnumerable`1",
                typeof(IEnumerable[_]),
                []Type{seqElem},
                references,
                out clrType
            )
        }
        if bare is AsyncSequenceTypeSymbol aseq &&
            TryGetEffectiveReflectionType(aseq.ElementType, references, out var aseqElem, allowSymbolicErasure) {
            return TryMakeGenericFromName(
                "System.Collections.Generic.IAsyncEnumerable`1",
                typeof(System.Collections.Generic.IAsyncEnumerable[_]),
                []Type{aseqElem},
                references,
                out clrType
            )
        }
        if bare is MapTypeSymbol map_ &&
            TryGetEffectiveReflectionType(map_.KeyType, references, out var keyClr, allowSymbolicErasure) &&
            TryGetEffectiveReflectionType(map_.ValueType, references, out var valClr, allowSymbolicErasure) {
            return TryMakeGenericFromName(
                "System.Collections.Generic.Dictionary`2",
                typeof(Dictionary[_, _]),
                []Type{keyClr, valClr},
                references,
                out clrType
            )
        }
        if bare is ChannelTypeSymbol ch &&
            TryGetEffectiveReflectionType(ch.ElementType, references, out var chElem, allowSymbolicErasure) {
            let openHost = ChannelTypeSymbol.OpenClrDefinition(ch.Direction)
            return TryMakeGenericFromName(
                openHost.FullName ?? string.Empty,
                openHost,
                []Type{chElem},
                references,
                out clrType
            )
        }
        if bare is FunctionTypeSymbol fn {
            return TryBuildFunctionReflectionType(fn, references, allowSymbolicErasure, out clrType)
        }
        clrType = nil
        return false
    }

    private func TryMakeGenericFromName(
        fullName string,
        hostFallback Type,
        args []Type,
        references ReferenceResolver?,
        @NotNullWhen(true) out result Type?
    ) bool {
        result = nil
        var openType Type? = nil
        if references != nil &&
            !string.IsNullOrEmpty(fullName) &&
            references.TryResolveType(fullName, requireExternalVisibility: false, out var resolvedOpen) {
            openType = resolvedOpen
        }
        openType ??= hostFallback
        let mappedArgs = [args.Length]Type
        for var i = 0; i < args.Length; i++ {
            mappedArgs[i] = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(args[i], references)
        }
        try {
            result = openType.MakeGenericType(mappedArgs)
            return true
        } catch (Exception) {
            result = nil
            return false
        }
    }

    private func TryBuildFunctionReflectionType(
        fn FunctionTypeSymbol,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        let isVoid = fn.ReturnType == TypeSymbol.Void
        let paramCount = fn.ParameterTypes.Length
        if paramCount > 16 {
            return false
        }
        if isVoid && paramCount == 0 {
            if references != nil &&
                references.TryResolveType("System.Action", requireExternalVisibility: false, out var actionClr) {
                clrType = actionClr
                return true
            }
            clrType = typeof(Action)
            return true
        }
        let totalArgs = if isVoid { paramCount } else { paramCount + 1 }
        let openName = if isVoid { "System.Action`$totalArgs" } else { "System.Func`$totalArgs" }
        var openDef Type? = nil
        if references != nil &&
            references.TryResolveType(openName, requireExternalVisibility: false, out var resolved) {
            openDef = resolved
        } else {
            openDef = typeof(object).Assembly.GetType(openName, throwOnError: false, ignoreCase: false)
        }
        if openDef == nil {
            return false
        }
        let args = [totalArgs]Type
        for var i = 0; i < paramCount; i++ {
            if !TryGetEffectiveReflectionType(fn.ParameterTypes[i], references, out var pClr, allowSymbolicErasure) {
                return false
            }
            args[i] = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(pClr, references)
        }
        if !isVoid {
            if !TryGetEffectiveReflectionType(fn.ReturnType, references, out var rClr, allowSymbolicErasure) {
                return false
            }
            args[paramCount] = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(rClr, references)
        }
        try {
            clrType = openDef.MakeGenericType(args)
            return true
        } catch (Exception) {
            return false
        }
    }

    /// Projects a generic type argument [`type`](paramref) onto [`references`](paramref)'s load context,
    /// preserving `Nullable<V>` for value-type nullables and bridging handle-backed metadata types.
    internal func TryResolveGenericArgReflectionType(
        type TypeSymbol?,
        resolveClrTypeForGenericArg((TypeSymbol) -> Type?)?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        // Always project handle-backed composites recursively before trusting any callback
        // that might return cached erased backing (e.g. `[]List[Widget?]` caching `List<object>[]`).
        if ContainsHandleBackedSymbolExtended(type) {
            if MetadataTypeSymbolQueries.TryGetExactReflectionType(type, references, out var exactResolved) {
                clrType = exactResolved
                return true
            }
            clrType = nil
            return false
        }
        if resolveClrTypeForGenericArg?.Invoke(type) is {} projected {
            clrType = projected
            return true
        }
        clrType = nil
        return false
    }

    /// Extracts constructor target metadata (`clrType`, `openDefinition`, `symbolicArgs`) from an
    /// imported type alias or resolved type symbol (handle-backed or legacy).
    internal func TryExtractImportedConstructorTarget(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        out openDefinition Type?,
        out symbolicArgs ImmutableArray[TypeSymbol]
    ) bool {
        clrType = nil
        openDefinition = nil
        symbolicArgs = default(ImmutableArray[TypeSymbol])
        if type == nil {
            return false
        }
        if type is ImportedTypeSymbol imported {
            let resolvedImportedClr Type? = if ContainsHandleBackedSymbolExtended(imported) &&
                MetadataTypeSymbolQueries.TryGetExactReflectionType(imported, references, out var exactImportedClr) {
                exactImportedClr
            } else if MemberLookupHandleQueries.TryGetLegacyClrType(imported, out var legacyClr) {
                legacyClr
            } else {
                nil
            }
            if resolvedImportedClr != nil {
                clrType = resolvedImportedClr
                if imported.OpenDefinition != nil && !imported.TypeArguments.IsDefaultOrEmpty {
                    openDefinition = imported.OpenDefinition
                    symbolicArgs = imported.TypeArguments
                }
                return true
            }
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md &&
            MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(md, references, out var mdClr) {
            clrType = mdClr
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con &&
            MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                con.Definition,
                references,
                out var conOpenClr
            ) &&
            MemberLookupHandleQueries.TryGetReflectionType(
                con,
                references,
                out var conClosedClr,
                allowSymbolicErasure: true
            ) {
            clrType = conClosedClr
            openDefinition = conOpenClr
            symbolicArgs = con.TypeArguments
            return true
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Well-known / authenticated BCL predicates
    // -------------------------------------------------------------------------

    // A non-statement value body cannot make a void-returning tier applicable.
    internal func CanLambdaEstablishDeclaringTier(
        lambda LambdaExpressionSyntax,
        target FunctionTypeSymbol?,
        targetDependsOnInferredLambda bool = false
    ) bool {
        if target == nil || targetDependsOnInferredLambda {
            for parameter in lambda.Parameters {
                if parameter.Type == nil {
                    return false
                }
            }
        }
        if target == nil {
            return true
        }
        if target.ReturnType != TypeSymbol.Void && !(lambda.IsAsync && IsNonGenericTaskReturnType(target.ReturnType)) {
            return true
        }
        return IsVoidCompatibleLambdaBody(lambda.Body, GetExplicitLambdaReturnKinds(lambda.Body).HasValueReturn)
    }

    internal func GetExplicitLambdaReturnKinds(body ExpressionSyntax)(HasVoidReturn bool, HasValueReturn bool) {
        var hasVoidReturn = false
        var hasValueReturn = false
        let stack = Stack[SyntaxNode]()
        stack.Push(body)
        while stack.Count > 0 {
            let node = stack.Pop()
            if node is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax or FunctionDeclarationSyntax {
                continue
            }
            if node is ReturnStatementSyntax result {
                hasVoidReturn |= result.Expression == nil
                hasValueReturn |= result.Expression != nil
            } else {
                for child in node.GetChildren() {
                    stack.Push(child)
                }
            }
        }
        return (hasVoidReturn, hasValueReturn)
    }

    internal func IsVoidCompatibleLambdaBody(body ExpressionSyntax, hasValueReturn bool) bool {
        if hasValueReturn {
            return false
        }
        if body is BlockExpressionSyntax block {
            return block.Expression == nil || IsLambdaStatementExpression(block.Expression)
        }
        return IsLambdaStatementExpression(body)
    }

    private func IsLambdaStatementExpression(body ExpressionSyntax) bool ->
    body is not ParenthesizedExpressionSyntax &&
        (
            body is ThrowExpressionSyntax or
                AwaitExpressionSyntax or
                ObjectCreationExpressionSyntax or
                AssignmentExpressionSyntax or
                MemberFieldAssignmentExpressionSyntax or
                FieldAssignmentExpressionSyntax or
                IndexAssignmentExpressionSyntax or
                MemberIndexAssignmentExpressionSyntax or
                IndirectAssignmentExpressionSyntax or
                NullCoalescingAssignmentExpressionSyntax or
                CompoundIndexAssignmentExpressionSyntax or
                IndirectCompoundAssignmentExpressionSyntax or
                EventSubscriptionExpressionSyntax or
                UnaryExpressionSyntax{OperatorToken: {Kind: SyntaxKind.PlusPlusToken or SyntaxKind.MinusMinusToken}} ||
                AssignmentTargetSyntaxFacts.IsCallResult(body)
        )

    /// Tells whether [`type`](paramref) represents non-generic `System.Threading.Tasks.Task`
    /// or `System.Threading.Tasks.ValueTask` from a trusted BCL/core library module.
    internal func IsNonGenericTaskReturnType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return (
                md.FullName == "System.Threading.Tasks.Task" || md.FullName == "System.Threading.Tasks.ValueTask"
            ) &&
                MemberLookupHandleQueries.IsTaskShapedReturnImported(md)
        }
        if bare is ConstructedMetadataTypeSymbol {
            return false
        }
        return MemberLookupHandleQueries.TryGetLegacyClrType(bare, out var clr) &&
            (
                clr.IsSameAs(typeof(System.Threading.Tasks.Task)) ||
                    clr.IsSameAs(typeof(System.Threading.Tasks.ValueTask))
            )
    }

    /// Tells whether [`type`](paramref) is core-library `System.FormattableString` or `System.IFormattable`.
    internal func IsFormattableStringTargetType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) &&
                (md.FullName == "System.FormattableString" || md.FullName == "System.IFormattable")
        }
        if bare is ConstructedMetadataTypeSymbol {
            return false
        }
        if MemberLookupHandleQueries.TryGetLegacyClrType(bare, out var clr) {
            let fullName = clr.FullName
            return fullName == "System.FormattableString" || fullName == "System.IFormattable"
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a canonical core-library `System.Action` / `System.Action<...>`
    /// or `System.Func<...>` delegate symbol (never an unauthenticated external spoof).
    internal func IsCanonicalFunctionDelegate(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type.StripToBareShape())
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return IsCanonicalCoreLibDelegateDefinition(md)
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return IsCanonicalCoreLibDelegateDefinition(con.Definition)
        }
        if bare is ImportedTypeSymbol imported {
            var definition Type? = imported.OpenDefinition ??
                MemberLookupHandleQueries.GetReflectionTypeOrNull(imported)
            if definition?.IsGenericType == true && !definition.IsGenericTypeDefinition {
                definition = definition.GetGenericTypeDefinition()
            }
            let coreLibrary Assembly? = definition?.BaseType?.Assembly
            if definition != nil &&
                string.Equals(definition.BaseType?.FullName, "System.MulticastDelegate", StringComparison.Ordinal) &&
                coreLibrary != nil {
                let arity = if definition.IsGenericTypeDefinition { definition.GetGenericArguments().Length } else { 0 }
                let fullName = definition.FullName
                if (
                    string.Equals(fullName, "System.Action", StringComparison.Ordinal) ||
                        (
                            arity > 0 &&
                                (
                                    string.Equals(fullName, "System.Action`$arity", StringComparison.Ordinal) ||
                                        string.Equals(fullName, "System.Func`$arity", StringComparison.Ordinal)
                                )
                        )
                ) &&
                    TypeIdentityComparer.Instance.Equals(definition, coreLibrary.GetType(fullName!!)) {
                    return true
                }
            }
        }
        return false
    }

    private func IsCanonicalCoreLibDelegateDefinition(def MetadataTypeSymbol) bool {
        if !def.Kinds.IsDelegate || !ConversionMetadataHelpers.IsCoreLibrarySymbol(def) {
            return false
        }
        let arity = def.GenericParameters.Length
        let fullName = def.FullName
        return string.Equals(fullName, "System.Action", StringComparison.Ordinal) ||
            (
                arity > 0 &&
                    (
                        string.Equals(fullName, "System.Action`$arity", StringComparison.Ordinal) ||
                            string.Equals(fullName, "System.Func`$arity", StringComparison.Ordinal)
                    )
            )
    }

    /// Tells whether [`type`](paramref) is a `FunctionTypeSymbol` or canonical `System.Func` / `System.Action`.
    internal func IsFuncOrActionDelegateSymbol(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if type is FunctionTypeSymbol {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return IsCanonicalCoreLibDelegateDefinition(md)
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return IsCanonicalCoreLibDelegateDefinition(con.Definition)
        }
        if MemberLookupHandleQueries.TryGetLegacyClrType(bare, out var clr) {
            let def = if clr.IsGenericType && !clr.IsGenericTypeDefinition {
                clr.GetGenericTypeDefinition()
            } else {
                clr
            }
            return def.Namespace == "System" &&
                (
                    def.Name == "Action" ||
                        def.Name.StartsWith("Action`", StringComparison.Ordinal) ||
                        def.Name.StartsWith("Func`", StringComparison.Ordinal)
                )
        }
        return false
    }

    /// Compares two delegate types for nominal identity across handle-backed and legacy representations.
    internal func SameDelegateIdentity(
        left TypeSymbol,
        right TypeSymbol,
        unwrapExpressionTree(TypeSymbol) -> TypeSymbol
    ) bool {
        let l = unwrapExpressionTree(left).StripToBareShape()
        let r = unwrapExpressionTree(right).StripToBareShape()
        if object.ReferenceEquals(l, r) {
            return true
        }
        let lBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(l)
        let rBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(r)
        if lBare == nil || rBare == nil {
            return object.Equals(l, r)
        }
        if lBare is MetadataTypeSymbol lMd && rBare is MetadataTypeSymbol rMd {
            return MetadataTypeSymbolQueries.AreSameDefinition(lMd, rMd)
        }
        if lBare is ConstructedMetadataTypeSymbol lCon && rBare is ConstructedMetadataTypeSymbol rCon {
            if !MetadataTypeSymbolQueries.AreSameDefinition(lCon.Definition, rCon.Definition) ||
                lCon.TypeArguments.Length != rCon.TypeArguments.Length {
                return false
            }
            if IsCanonicalFunctionDelegate(l) && IsCanonicalFunctionDelegate(r) {
                return true
            }
            for var i = 0; i < lCon.TypeArguments.Length; i++ {
                if !SameDelegateIdentity(lCon.TypeArguments[i], rCon.TypeArguments[i], unwrapExpressionTree) {
                    return false
                }
            }
            return true
        }
        if MemberLookupHandleQueries.TryMatchCrossRepresentationConstructedGenerics(
            l,
            r,
            out var lArgs,
            out var rArgs
        ) {
            if lArgs.Length != rArgs.Length {
                return false
            }
            if IsCanonicalFunctionDelegate(l) && IsCanonicalFunctionDelegate(r) {
                return true
            }
            for var i = 0; i < lArgs.Length; i++ {
                if !SameDelegateIdentity(lArgs[i], rArgs[i], unwrapExpressionTree) {
                    return false
                }
            }
            return true
        }
        if lBare is MetadataTypeSymbol lDef && MemberLookupHandleQueries.TryGetLegacyClrType(rBare, out var rLegacy) {
            return MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(lDef, rLegacy) &&
                (!rLegacy.IsGenericType || rLegacy.IsGenericTypeDefinition)
        }
        if rBare is MetadataTypeSymbol rDef && MemberLookupHandleQueries.TryGetLegacyClrType(lBare, out var lLegacy) {
            return MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(rDef, lLegacy) &&
                (!lLegacy.IsGenericType || lLegacy.IsGenericTypeDefinition)
        }
        if l is not ImportedTypeSymbol leftImported || r is not ImportedTypeSymbol rightImported {
            return object.Equals(l, r)
        }
        let leftDefinition = leftImported.OpenDefinition ??
            MemberLookupHandleQueries.GetReflectionTypeOrNull(leftImported)
        let rightDefinition = rightImported.OpenDefinition ??
            MemberLookupHandleQueries.GetReflectionTypeOrNull(rightImported)
        if !TypeIdentityComparer.Instance.Equals(leftDefinition, rightDefinition) ||
            leftImported.TypeArguments.Length != rightImported.TypeArguments.Length {
            return false
        }
        if IsCanonicalFunctionDelegate(l) && IsCanonicalFunctionDelegate(r) {
            return true
        }
        for var i = 0; i < leftImported.TypeArguments.Length; i++ {
            if !SameDelegateIdentity(
                leftImported.TypeArguments[i],
                rightImported.TypeArguments[i],
                unwrapExpressionTree
            ) {
                return false
            }
        }
        return true
    }

    /// Checks whether two constructed generic delegate symbols share the same open definition and
    /// satisfy per-slot declaration-site variance across handle-backed and legacy representations.
    internal func AreSameOpenDelegateVarianceCompatible(
        source TypeSymbol,
        target TypeSymbol,
        isRuntimeVarianceCompatible(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        let srcBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(source)
        let dstBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(target)
        if srcBare == nil || dstBare == nil {
            return false
        }
        if srcBare is ConstructedMetadataTypeSymbol srcCon && dstBare is ConstructedMetadataTypeSymbol dstCon {
            if !MetadataTypeSymbolQueries.AreSameDefinition(srcCon.Definition, dstCon.Definition) ||
                srcCon.TypeArguments.Length != dstCon.TypeArguments.Length {
                return false
            }
            for var k = 0; k < srcCon.TypeArguments.Length; k++ {
                let variance = ConversionMetadataHelpers.GetMetadataTypeParameterVariance(dstCon.Definition, k)
                let slotOk = switch variance {
                    case TypeParameterVariance.Out: isRuntimeVarianceCompatible(
                        srcCon.TypeArguments[k],
                        dstCon.TypeArguments[k]
                    )
                    case TypeParameterVariance.In: isRuntimeVarianceCompatible(
                        dstCon.TypeArguments[k],
                        srcCon.TypeArguments[k]
                    )
                    default: TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        srcCon.TypeArguments[k],
                        dstCon.TypeArguments[k]
                    )
                }
                if !slotOk {
                    return false
                }
            }
            return true
        }
        if MemberLookupHandleQueries.TryMatchCrossRepresentationConstructedGenerics(
            source,
            target,
            out var srcCrossArgs,
            out var dstCrossArgs
        ) {
            let metaDef MetadataTypeSymbol? = if dstBare is ConstructedMetadataTypeSymbol dc {
                dc.Definition
            } else if srcBare is ConstructedMetadataTypeSymbol sc {
                sc.Definition
            } else {
                nil
            }
            if metaDef == nil || srcCrossArgs.Length != dstCrossArgs.Length {
                return false
            }
            for var k = 0; k < srcCrossArgs.Length; k++ {
                let variance = ConversionMetadataHelpers.GetMetadataTypeParameterVariance(metaDef, k)
                let slotOk = switch variance {
                    case TypeParameterVariance.Out: isRuntimeVarianceCompatible(srcCrossArgs[k], dstCrossArgs[k])
                    case TypeParameterVariance.In: isRuntimeVarianceCompatible(dstCrossArgs[k], srcCrossArgs[k])
                    default: TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        srcCrossArgs[k],
                        dstCrossArgs[k]
                    )
                }
                if !slotOk {
                    return false
                }
            }
            return true
        }
        if !MemberLookupHandleQueries.TryGetLegacyClrType(source, out var srcClr) ||
            !MemberLookupHandleQueries.TryGetLegacyClrType(target, out var dstClr) ||
            !srcClr.IsGenericType ||
            !dstClr.IsGenericType {
            return false
        }
        let srcOpen = srcClr.GetGenericTypeDefinition()
        let dstOpen = dstClr.GetGenericTypeDefinition()
        if !ClrTypeUtilities.AreSame(srcOpen, dstOpen) {
            return false
        }
        let openParams = dstOpen.GetGenericArguments()
        let srcArgs = GetSymbolicGenericArgs(source, srcClr)
        let dstArgs = GetSymbolicGenericArgs(target, dstClr)
        if srcArgs.Length != openParams.Length || dstArgs.Length != openParams.Length {
            return false
        }
        for var k = 0; k < openParams.Length; k++ {
            let variance = openParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            let slotOk = switch variance {
                case GenericParameterAttributes.Covariant: isRuntimeVarianceCompatible(srcArgs[k], dstArgs[k])
                case GenericParameterAttributes.Contravariant: isRuntimeVarianceCompatible(dstArgs[k], srcArgs[k])
                default: TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(srcArgs[k], dstArgs[k])
            }
            if !slotOk {
                return false
            }
        }
        return true
    }

    private func GetSymbolicGenericArgs(sym TypeSymbol, clr Type) ImmutableArray[TypeSymbol] {
        if sym is ImportedTypeSymbol imp && !imp.TypeArguments.IsDefaultOrEmpty {
            return imp.TypeArguments
        }
        let clrArgs = clr.GetGenericArguments()
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
        for arg in clrArgs {
            builder.Add(TypeSymbol.FromClrTypeWithoutNullability(arg, NullabilityFreeReason.IdentityComparison))
        }
        return builder.MoveToImmutable()
    }

    /// Compares a symbolic delegate parameter/return slot against a reflection (cref:Type)
    /// across both legacy and handle-backed representations.
    internal func SymbolMatchesDelegateReflectionSlot(symbol TypeSymbol?, reflectionType Type) bool {
        if symbol == nil {
            return false
        }
        if symbol == TypeSymbol.Void {
            return reflectionType.IsSameAs(typeof(Void))
        }
        if !ContainsHandleBackedSymbolExtended(symbol) &&
            MemberLookupHandleQueries.TryGetLegacyClrType(symbol, out var legacyClr) {
            return legacyClr.IsSameAs(reflectionType)
        }
        return ConversionMetadataHelpers.SymbolMatchesReflectionType(symbol, reflectionType)
    }

    /// Checks whether [`targetFunctionType`](paramref) has an exact `Invoke` signature match
    /// against [`method`](paramref) starting at [`parameterOffset`](paramref) (handle-backed or legacy).
    internal func IsExactDelegateMethodSignature(
        targetFunctionType FunctionTypeSymbol,
        method MethodInfo,
        methodParameters []ParameterInfo,
        parameterOffset int32,
        references ReferenceResolver?
    ) bool {
        let delegateClr = if TryGetReflectionTypeExtended(targetFunctionType, references, out var resolvedDelegateClr) {
            resolvedDelegateClr
        } else {
            default(Type?)
        }
        let invoke MethodInfo? = delegateClr?.GetMethodSafe("Invoke")
        if invoke != nil {
            let invokeParameters = invoke.GetParameters()
            if !invoke.ReturnType.IsSameAs(method.ReturnType) ||
                invokeParameters.Length != targetFunctionType.ParameterTypes.Length {
                return false
            }
            for var i = 0; i < invokeParameters.Length; i++ {
                if !invokeParameters[i].ParameterType.IsSameAs(methodParameters[i + parameterOffset].ParameterType) {
                    return false
                }
            }
            return true
        }
        if delegateClr != nil &&
            ClrLoadContext.TryGetDelegateSignature(
                delegateClr,
                out var crossContextParams,
                out var crossContextReturn
            ) {
            let crossContextRefKinds = DelegateRefKindUtilities.GetDelegateParameterRefKinds(
                delegateClr,
                crossContextParams.Length,
                out _
            )
            if method.ReturnType.IsByRef ||
                !crossContextReturn.IsSameAs(method.ReturnType) ||
                crossContextParams.Length != targetFunctionType.ParameterTypes.Length {
                return false
            }
            for var i = 0; i < crossContextParams.Length; i++ {
                let expectedParamType = if i < crossContextRefKinds.Length && crossContextRefKinds[i] != RefKind.None {
                    crossContextParams[i].MakeByRefType()
                } else {
                    crossContextParams[i]
                }
                if !expectedParamType.IsSameAs(methodParameters[i + parameterOffset].ParameterType) {
                    return false
                }
            }
            return true
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Numeric widening & ranking without reflection (OverloadResolver.Candidates)
    // -------------------------------------------------------------------------

    private let SignedBeatsUnsigned Dictionary[string, HashSet[string]] = Dictionary[string, HashSet[string]](
        StringComparer.Ordinal
    ){
        ["System.SByte"] = HashSet[string](StringComparer.Ordinal){
            "System.Byte",
            "System.UInt16",
            "System.UInt32",
            "System.UInt64"
        },
        ["System.Int16"] = HashSet[string](StringComparer.Ordinal){"System.UInt16", "System.UInt32", "System.UInt64"},
        ["System.Int32"] = HashSet[string](StringComparer.Ordinal){"System.UInt32", "System.UInt64"},
        ["System.Int64"] = HashSet[string](StringComparer.Ordinal){"System.UInt64"}
    }

    internal func TryGetNumericPrimitiveFullNameUnwrappingValueNullable(
        type TypeSymbol?,
        @NotNullWhen(true) out fullName string?
    ) bool {
        fullName = nil
        let target = UnwrapByRefForNumericTarget(type)
        if target == nil {
            return false
        }
        let effective = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(target, out var underlying) {
            underlying
        } else {
            target
        }
        return ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(effective, out fullName)
    }

    internal func CompareNumericConversionTargetsForSymbols(
        paramA TypeSymbol?,
        paramB TypeSymbol?,
        source TypeSymbol?
    ) int32 {
        if source == nil || !TryGetNumericPrimitiveFullNameUnwrappingValueNullable(source, out var sourceName) {
            return 0
        }
        let targetA = UnwrapByRefForNumericTarget(paramA)
        let targetB = UnwrapByRefForNumericTarget(paramB)
        let isValueNullableA = targetA != nil &&
            ConversionMetadataHelpers.TryGetValueNullableUnderlying(targetA, out var underlyingA)
        let isValueNullableB = targetB != nil &&
            ConversionMetadataHelpers.TryGetValueNullableUnderlying(targetB, out var underlyingB)
        let nonNullNumericA = !isValueNullableA &&
            ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(targetA, out var nameA)
        let nonNullNumericB = !isValueNullableB &&
            ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(targetB, out var nameB)
        // Preserve actual identity conversions, not matches against a nullable target's underlying type.
        if (nonNullNumericA && string.Equals(nameA, sourceName, StringComparison.Ordinal)) ||
            (nonNullNumericB && string.Equals(nameB, sourceName, StringComparison.Ordinal)) {
            return 0
        }
        if nonNullNumericA && nonNullNumericB {
            return CompareNumericTargetFullNames(nameA!!, nameB!!)
        }
        let numericA = isValueNullableA &&
            ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(underlyingA, out var underlyingNameA)
        let numericB = isValueNullableB &&
            ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(underlyingB, out var underlyingNameB)
        if numericA && numericB {
            return CompareNumericTargetFullNames(underlyingNameA!!, underlyingNameB!!)
        }
        // A nullable value boxes as its underlying value or null, including conversions to implemented interfaces.
        if numericA && targetB != nil && !ConversionMetadataHelpers.IsValueType(targetB) {
            return CompareReferenceTargetsForSymbols(underlyingA!!, targetB)
        }
        if numericB && targetA != nil && !ConversionMetadataHelpers.IsValueType(targetA) {
            return CompareReferenceTargetsForSymbols(targetA, underlyingB!!)
        }
        return 0
    }

    internal func CompareNumericTargetsForSymbols(paramA TypeSymbol?, paramB TypeSymbol?, source TypeSymbol?) int32 {
        if source == nil || !TryGetNumericPrimitiveFullNameUnwrappingValueNullable(source, out _) {
            return 0
        }
        if !TryGetNumericPrimitiveFullNameUnwrappingValueNullable(paramA, out var nameA) ||
            !TryGetNumericPrimitiveFullNameUnwrappingValueNullable(paramB, out var nameB) {
            return 0
        }
        return CompareNumericTargetFullNames(nameA, nameB)
    }

    /// Issue #6705: C#'s better conversion from expression (§12.6.4.5) for a function argument against two
    /// delegate or `Expression[D]` targets with identical parameter lists. The source and imported overload paths
    /// share it. A target that the function's return type matches exactly wins; otherwise the better conversion
    /// target for the returns wins (§12.6.4.7), and a value-returning delegate beats a `void` one.
    /// @param source The argument's function type.
    /// @param sourceIsAnonymousFunction Whether the argument is a function literal; the rule ignores stored
    /// delegate and function values.
    /// @param paramA The first target.
    /// @param paramB The second target.
    /// @returns `null` when the rule does not apply; otherwise a negative value prefers
    /// [`paramA`](paramref), a positive value [`paramB`](paramref), and zero is a tie that callers keep.
    internal func CompareFunctionArgumentTargets(
        source TypeSymbol?,
        sourceIsAnonymousFunction bool,
        paramA TypeSymbol?,
        paramB TypeSymbol?
    ) int32? {
        if !(source is FunctionTypeSymbol sourceFn) ||
            paramA == nil ||
            paramB == nil ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramA, out var fnA) ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramB, out var fnB) {
            return nil
        }
        return CompareFunctionArgumentShapes(sourceFn, sourceIsAnonymousFunction, fnA, fnB)
    }

    internal func HasExactExpressionTreeInputs(
        literal BoundFunctionLiteralExpression,
        source FunctionTypeSymbol,
        target FunctionTypeSymbol
    ) bool {
        if source.Arity != target.Arity {
            return false
        }
        let written = literal.BodyBindingFunction?.Parameters ?? literal.Function.Parameters
        let lambda = literal.Syntax as LambdaExpressionSyntax
        for var i = 0; i < source.Arity; i++ {
            let parameter = target.ParameterTypes[i]
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source.ParameterTypes[i], parameter) {
                return false
            }
            if lambda != nil &&
                i < lambda.Parameters.Count &&
                lambda.Parameters[i].Type != nil &&
                i < written.Length &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(written[i].Type, parameter) {
                return false
            }
        }
        return true
    }

    /// Issue #6705: [`CompareFunctionArgumentTargets`](xref) on resolved function shapes, for callers that start
    /// from CLR delegate or `Expression<D>` types.
    /// @param sourceFn The argument's function type.
    /// @param sourceIsAnonymousFunction Whether the argument is a function literal.
    /// @param fnA The first target's function shape.
    /// @param fnB The second target's function shape.
    /// @returns The same result as the symbol overload.
    internal func CompareFunctionArgumentShapes(
        sourceFn FunctionTypeSymbol,
        sourceIsAnonymousFunction bool,
        fnA FunctionTypeSymbol,
        fnB FunctionTypeSymbol
    ) int32? {
        // §12.6.4.5 compares delegate returns only for an anonymous function; a stored delegate or function
        // value keeps ordinary conversion ranking.
        if !sourceIsAnonymousFunction ||
            fnA.ParameterTypes.Length != fnB.ParameterTypes.Length ||
            fnA.ParameterTypes.Length != sourceFn.ParameterTypes.Length {
            return nil
        }
        for var i = 0; i < fnA.ParameterTypes.Length; i++ {
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                fnA.ParameterTypes[i],
                fnB.ParameterTypes[i]
            ) {
                return nil
            }
        }
        let returnA = fnA.ReturnType
        let returnB = fnB.ReturnType
        let returnX = sourceFn.ReturnType
        let voidA = returnA == TypeSymbol.Void
        let voidB = returnB == TypeSymbol.Void
        if voidA || voidB || returnX == TypeSymbol.Void {
            return if voidA == voidB { 0 } else if voidB { -1 } else { 1 }
        }
        let exactA = IsExactReturnMatch(returnX, returnA)
        if exactA != IsExactReturnMatch(returnX, returnB) {
            return if exactA { -1 } else { 1 }
        }
        return CompareBetterConversionTargets(returnA, returnB)
    }

    // §12.6.4.6: the function's return type is the target's, or for an async function the awaited types are.
    private func IsExactReturnMatch(returnX TypeSymbol, target TypeSymbol) bool {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(returnX, target) {
            return true
        }
        return DeclarationBinderHandleQueries.TryUnwrapMetadataTaskReturnType(returnX, out var awaitedX, out _) &&
            DeclarationBinderHandleQueries.TryUnwrapMetadataTaskReturnType(target, out var awaitedTarget, out _) &&
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(awaitedX, awaitedTarget)
    }

    /// §12.6.4.7 better conversion target: `T1` wins when an implicit conversion (standard, nullable or
    /// user-defined) exists from `T1` to `T2` and none from `T2` to `T1`, when both are tasks whose awaited `T1`
    /// wins, or when `T1` is a signed integral `S1`/`S1?` and `T2` an unsigned `S2`/`S2?`.
    private func CompareBetterConversionTargets(t1 TypeSymbol, t2 TypeSymbol) int32 {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(t1, t2) {
            return 0
        }
        let t1ToT2 = HasImplicitConversionForBetterness(t1, t2)
        if t1ToT2 != HasImplicitConversionForBetterness(t2, t1) {
            return if t1ToT2 { -1 } else { 1 }
        }
        if DeclarationBinderHandleQueries.TryUnwrapMetadataTaskReturnType(t1, out var awaited1, out _) &&
            DeclarationBinderHandleQueries.TryUnwrapMetadataTaskReturnType(t2, out var awaited2, out _) {
            return CompareBetterConversionTargets(awaited1, awaited2)
        }
        if MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(t1, out var delegate1) &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(t2, out var delegate2) {
            let result1 = delegate1.ReturnType
            let result2 = delegate2.ReturnType
            if result1 == TypeSymbol.Void || result2 == TypeSymbol.Void {
                return if result1 == result2 { 0 } else if result1 == TypeSymbol.Void { 1 } else { -1 }
            }
            return CompareBetterConversionTargets(result1, result2)
        }
        if TryGetNumericPrimitiveFullNameUnwrappingValueNullable(t1, out var name1) &&
            TryGetNumericPrimitiveFullNameUnwrappingValueNullable(t2, out var name2) {
            if SignedBeatsUnsigned.TryGetValue(name1, out var beats1) && beats1.Contains(name2) {
                return -1
            }
            if SignedBeatsUnsigned.TryGetValue(name2, out var beats2) && beats2.Contains(name1) {
                return 1
            }
        }
        return 0
    }

    private func HasImplicitConversionForBetterness(from TypeSymbol, to TypeSymbol) bool ->
    Conversion.ClassifyNonStructural(from, to).IsImplicit ||
        ConversionClassifier.HasUserDefinedImplicitConversionForTypes(from, to)

    /// Tells whether `System.MulticastDelegate` is assignable to handle-backed [`target`](paramref)
    /// (covering `object`, `Delegate`, `MulticastDelegate`, and interfaces such as `ICloneable` / `ISerializable`).
    internal func IsMulticastDelegateAssignableTo(target TypeSymbol) bool {
        if ConversionMetadataHelpers.IsObjectType(target) ||
            ConversionMetadataHelpers.IsSystemDelegateBaseType(target) {
            return true
        }
        if !ConversionMetadataHelpers.TryGetOwnerImageSet(target, out var set) {
            return false
        }
        if set.WellKnown.TryGet("System.MulticastDelegate") is not{} mdKey || set.GetTypeSymbol(mdKey) is not{} mdSym {
            return false
        }
        return ConversionMetadataHelpers.IsMetadataAssignableTo(mdSym, target)
    }

    private func UnwrapByRefForNumericTarget(type TypeSymbol?) TypeSymbol? -> if type is ByRefTypeSymbol byRef {
        byRef.PointeeType
    } else {
        type
    }

    private func CompareReferenceTargetsForSymbols(t1 TypeSymbol, t2 TypeSymbol) int32 {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(t1, t2) {
            return 0
        }
        let c1To2 = Conversion.Classify(t1, t2)
        let c2To1 = Conversion.Classify(t2, t1)
        let t1ToT2 = c1To2.IsImplicit && !c1To2.IsIdentity
        let t2ToT1 = c2To1.IsImplicit && !c2To1.IsIdentity
        if t1ToT2 && !t2ToT1 {
            return -1
        }
        if t2ToT1 && !t1ToT2 {
            return 1
        }
        return 0
    }

    private func CompareNumericTargetFullNames(nameA string, nameB string) int32 {
        if string.Equals(nameA, nameB, StringComparison.Ordinal) {
            return 0
        }
        let aToB = NumericWideningLattice.IsWidening(nameA, nameB)
        let bToA = NumericWideningLattice.IsWidening(nameB, nameA)
        if aToB && !bToA {
            return -1
        }
        if bToA && !aToB {
            return 1
        }
        if SignedBeatsUnsigned.TryGetValue(nameA, out var aBeats) && aBeats.Contains(nameB) {
            return -1
        }
        if SignedBeatsUnsigned.TryGetValue(nameB, out var bBeats) && bBeats.Contains(nameA) {
            return 1
        }
        return 0
    }

    // -------------------------------------------------------------------------
    // Handle-backed constraint & hierarchy queries
    // -------------------------------------------------------------------------

    /// Checks whether an imported symbol (handle-backed or legacy) satisfies a reflection
    /// base-class or interface constraint [`constraint`](paramref), preserving complete generic
    /// arguments, declared variance, and strict MVID/corelib identity.
    internal func ImportedSymbolSatisfiesReflectionConstraint(symbol TypeSymbol?, constraint Type) bool {
        if symbol == nil {
            return false
        }
        if !ContainsHandleBackedSymbolExtended(symbol) &&
            MemberLookupHandleQueries.TryGetLegacyClrType(symbol, out var legacyClr) {
            try {
                return ClrTypeUtilities.AreSame(legacyClr, constraint) ||
                    ClrTypeUtilities.IsAssignableByName(constraint, legacyClr)
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return true
            }
        }
        if ConversionMetadataHelpers.IsHandleBackedType(symbol) || ContainsHandleBackedSymbolExtended(symbol) {
            if constraint.IsSameAs(typeof(object)) {
                return true
            }
            if !ConversionMetadataHelpers.TryGetOwnerImageSet(symbol, out var set) {
                return false
            }
            let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(set, symbol)
            if !TryResolveReflectionConstraintToMetadataSymbol(
                set,
                ctx,
                constraint,
                depth: 0,
                out var constraintSymbol
            ) {
                return false
            }
            return ConversionMetadataHelpers.IsMetadataAssignableTo(symbol, constraintSymbol)
        }
        return false
    }

    private func TryResolveReflectionConstraintToMetadataSymbol(
        set ReferenceImageSet,
        ctx CompilationImportContext,
        reflectionType Type,
        depth int32,
        @NotNullWhen(true) out symbol TypeSymbol?
    ) bool {
        var visits = 0
        var memo Dictionary[Type, TypeSymbol?]? = nil
        var hitDepthLimit = false
        return TryResolveReflectionConstraintToMetadataSymbolCore(
            set,
            ctx,
            reflectionType,
            depth,
            &visits,
            &memo,
            &hitDepthLimit,
            out symbol
        )
    }

    private func TryResolveReflectionConstraintToMetadataSymbolCore(
        set ReferenceImageSet,
        ctx CompilationImportContext,
        reflectionType Type,
        depth int32,
        ref visits int32,
        ref memo Dictionary[Type, TypeSymbol?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out symbol TypeSymbol?
    ) bool {
        symbol = nil
        if depth >= MaxTypeWalkDepth {
            hitDepthLimit = true
            return false
        }
        if reflectionType.IsGenericParameter ||
            reflectionType.IsByRef ||
            reflectionType.IsPointer ||
            reflectionType.IsFunctionPointer {
            return false
        }
        if memo != nil && memo.TryGetValue(reflectionType, out var cached) {
            symbol = cached
            return cached != nil
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[Type, TypeSymbol?](ReferenceEqualityComparer.Instance)
        }
        var subHitDepthLimit = false
        let ok = TryResolveReflectionConstraintToMetadataSymbolUncached(
            set,
            ctx,
            reflectionType,
            depth,
            &visits,
            &memo,
            &subHitDepthLimit,
            out symbol
        )
        if subHitDepthLimit {
            hitDepthLimit = true
        }
        if memo is {} activeMemo {
            if ok {
                activeMemo[reflectionType] = symbol
            } else if !subHitDepthLimit {
                activeMemo[reflectionType] = nil
            }
        }
        return ok
    }

    private func TryResolveReflectionConstraintToMetadataSymbolUncached(
        set ReferenceImageSet,
        ctx CompilationImportContext,
        reflectionType Type,
        depth int32,
        ref visits int32,
        ref memo Dictionary[Type, TypeSymbol?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out symbol TypeSymbol?
    ) bool {
        symbol = nil
        if NullableLifting.GetValueTypeNullableUnderlyingClr(reflectionType) is {} nullableInner {
            if !TryResolveReflectionConstraintToMetadataSymbolCore(
                set,
                ctx,
                nullableInner,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var innerSym
            ) {
                return false
            }
            symbol = NullableTypeSymbol.Get(innerSym)
            return true
        }
        if reflectionType.IsArray {
            if reflectionType.GetElementType() is not{} elemClr ||
                !TryResolveReflectionConstraintToMetadataSymbolCore(
                    set,
                    ctx,
                    elemClr,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var elemSym
                ) {
                return false
            }
            if reflectionType.IsSZArray {
                symbol = SliceTypeSymbol.Get(elemSym)
                return true
            }
            let rank = reflectionType.GetArrayRank()
            symbol = if rank == 1 {
                MetadataArrayTypeSymbol(elemSym, isVector: false, ownerImageSet: set)
            } else {
                RectangularArrayTypeSymbol.Get(elemSym, rank)
            }
            return true
        }
        let openDef = if reflectionType.IsGenericType && !reflectionType.IsGenericTypeDefinition {
            reflectionType.GetGenericTypeDefinition()
        } else {
            reflectionType
        }
        if !TryFindMatchingMetadataDefinition(set, openDef, out var metaDef) {
            return false
        }
        if reflectionType.IsGenericType && !reflectionType.IsGenericTypeDefinition {
            let refArgs = reflectionType.GetGenericArguments()
            if refArgs.Length != metaDef.GenericParameters.Length {
                return false
            }
            let symArgs = ImmutableArray.CreateBuilder[TypeSymbol](refArgs.Length)
            for refArg in refArgs {
                if !TryResolveReflectionConstraintToMetadataSymbolCore(
                    set,
                    ctx,
                    refArg,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var symArg
                ) {
                    return false
                }
                symArgs.Add(symArg)
            }
            return MetadataTypeSubstitution.TryConstruct(set, metaDef, symArgs.MoveToImmutable(), out symbol, ctx)
        }
        symbol = metaDef
        return true
    }

    private func TryFindMatchingMetadataDefinition(
        set ReferenceImageSet,
        reflectionDef Type,
        @NotNullWhen(true) out found MetadataTypeSymbol?
    ) bool {
        found = nil
        if reflectionDef.FullName is not{} fullName {
            return false
        }
        for mod_ in set.Modules {
            if mod_.TryGetDefinition(fullName, out var handle) {
                let candidate = mod_.GetTypeSymbol(handle)
                if MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(candidate, reflectionDef) {
                    found = candidate
                    return true
                }
            }
        }
        return false
    }

    /// Checks whether a handle-backed or legacy [`symbol`](paramref) implements the non-generic
    /// reflection interface [`openIface`](paramref).
    internal func ImplementsNonGenericReflectionInterface(
        symbol TypeSymbol?,
        openIface Type,
        references ReferenceResolver?
    ) bool {
        if symbol == nil || openIface.IsGenericType {
            return false
        }
        if ConversionMetadataHelpers.IsHandleBackedType(symbol) {
            return MemberLookupHandleQueries.TryGetMetadataDeclaringContext(
                symbol,
                openIface,
                out _,
                out _,
                out _,
                out _
            )
        }
        if MemberLookupHandleQueries.TryGetReflectionType(symbol, references, out var clr) {
            for clrIface in ClrTypeUtilities.SafeGetInterfaces(clr) {
                if !clrIface.IsGenericType && ClrTypeUtilities.AreSame(clrIface, openIface) {
                    return true
                }
            }
        }
        return false
    }

    /// Checks whether a source class [`ss`](paramref) implements reflection interface [`target`](paramref),
    /// handling both handle-backed and legacy `ImplementedClrInterfaces`, `BaseClrInterfaces`, and `ImportedBaseType`.
    internal func UserClassImplementsReflectionInterface(ss StructSymbol, target Type) bool {
        for current in ss.GetHierarchy() {
            for iface in current.ImplementedClrInterfaces {
                if ImportedSymbolSatisfiesReflectionConstraint(iface, target) {
                    return true
                }
            }
            for sourceIface in current.Interfaces {
                for baseIface in sourceIface.SelfAndAllBaseInterfaces() {
                    for clrIface in baseIface.BaseClrInterfaces {
                        if ImportedSymbolSatisfiesReflectionConstraint(clrIface, target) {
                            return true
                        }
                    }
                }
            }
        }
        if ss.ImportedBaseType is {} impBase && ImportedSymbolSatisfiesReflectionConstraint(impBase, target) {
            return true
        }
        return false
    }

    /// Checks whether [`expressionType`](paramref) (including a source class inheriting a handle-backed
    /// or legacy `Exception` base) is assignable to [`exceptionType`](paramref).
    internal func IsAssignableToExceptionType(
        expressionType TypeSymbol?,
        exceptionType TypeSymbol,
        references ReferenceResolver?
    ) bool {
        if expressionType == nil {
            return false
        }
        var candidate TypeSymbol? = expressionType
        if candidate is StructSymbol throwStruct && !MetadataTypeSymbolQueries.IsImportedAggregate(throwStruct) {
            candidate = DeclarationBinderHandleQueries.GetNearestImportedBase(throwStruct)
        }
        if candidate == nil {
            return false
        }
        if ConversionMetadataHelpers.IsHandleBackedType(candidate) ||
            ConversionMetadataHelpers.IsHandleBackedType(exceptionType) {
            return ConversionMetadataHelpers.IsMetadataAssignableTo(candidate, exceptionType)
        }
        if MemberLookupHandleQueries.TryGetReflectionType(exceptionType, references, out var exClr) &&
            MemberLookupHandleQueries.TryGetReflectionType(candidate, references, out var argClr) {
            return ClrTypeUtilities.IsAssignableByName(exClr, argClr)
        }
        return false
    }

    /// Returns a cycle-detection key for a symbol in `ClrOverloadResolution`'s projected constraint walk
    /// (works for both handle-backed metadata definitions and legacy reflection types).
    internal func TryGetProjectionCycleKey(symbol TypeSymbol?) string? {
        if symbol == nil {
            return nil
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare == nil {
            return nil
        }
        if bare is MetadataTypeSymbol md {
            return MetadataTypeKeys.Of(md)
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return MetadataTypeKeys.Of(con.Definition)
        }
        if bare is ImportedTypeSymbol{OpenDefinition: {} openDef} {
            return FormatReflectionTypeKey(openDef)
        }
        if MemberLookupHandleQueries.TryGetLegacyClrType(bare, out var clr) {
            try {
                let def = if clr.IsGenericType && !clr.IsGenericTypeDefinition {
                    clr.GetGenericTypeDefinition()
                } else {
                    clr
                }
                return FormatReflectionTypeKey(def)
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return FormatReflectionTypeKey(clr)
            }
        }
        return nil
    }

    private func FormatReflectionTypeKey(clr Type) string ->
    "${clr.Assembly.FullName ?? ""}::${clr.FullName ?? clr.Name}#${clr.MetadataToken}"

    /// Checks whether [`candidate`](paramref)'s open generic definition matches [`openTargetDef`](paramref)
    /// across handle-backed and legacy representations.
    internal func MatchesOpenGenericDefinition(candidate TypeSymbol?, openTargetDef Type) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(candidate)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(con.Definition, openTargetDef)
        }
        if bare is MetadataTypeSymbol md && !md.GenericParameters.IsEmpty {
            return MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(md, openTargetDef)
        }
        let openCandidate Type? = if bare is ImportedTypeSymbol{OpenDefinition: {} impOpen} {
            impOpen
        } else if MemberLookupHandleQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsGenericType {
            if clr.IsGenericTypeDefinition {
                clr
            } else {
                clr.GetGenericTypeDefinition()
            }
        } else {
            default(Type?)
        }
        if openCandidate == nil {
            return false
        }
        return ClrTypeUtilities.AreSame(openCandidate, openTargetDef) ||
            ClrTypeUtilities.AreSameDefinition(openCandidate, openTargetDef)
    }

    /// Checks whether a symbolic constraint argument [`actualArg`](paramref) matches a closed reflection
    /// constraint argument [`expectedClr`](paramref) under [`variance`](paramref).
    internal func MatchesClosedConstraintArgument(
        actualArg TypeSymbol,
        expectedClr Type,
        variance GenericParameterAttributes
    ) bool {
        if !ContainsHandleBackedSymbolExtended(actualArg) &&
            MemberLookupHandleQueries.TryGetLegacyClrType(actualArg, out var actualClr) {
            if variance == GenericParameterAttributes.Covariant && !actualClr.IsValueType && !expectedClr.IsValueType {
                return ClrTypeUtilities.IsAssignableByName(expectedClr, actualClr)
            }
            if variance == GenericParameterAttributes.Contravariant &&
                !actualClr.IsValueType &&
                !expectedClr.IsValueType {
                return ClrTypeUtilities.IsAssignableByName(actualClr, expectedClr)
            }
            return ClrTypeUtilities.AreSame(expectedClr, actualClr)
        }
        if ConversionMetadataHelpers.IsHandleBackedType(actualArg) || ContainsHandleBackedSymbolExtended(actualArg) {
            if variance == GenericParameterAttributes.Covariant &&
                ConversionMetadataHelpers.IsReferenceTypeForVariance(actualArg) &&
                !expectedClr.IsValueType {
                return ImportedSymbolSatisfiesReflectionConstraint(actualArg, expectedClr)
            }
            if variance == GenericParameterAttributes.Contravariant &&
                ConversionMetadataHelpers.IsReferenceTypeForVariance(actualArg) &&
                !expectedClr.IsValueType {
                if ConversionMetadataHelpers.SymbolMatchesReflectionType(actualArg, expectedClr) {
                    return true
                }
                if ConversionMetadataHelpers.TryGetOwnerImageSet(actualArg, out var set) {
                    let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(set, actualArg)
                    if TryResolveReflectionConstraintToMetadataSymbol(
                        set,
                        ctx,
                        expectedClr,
                        depth: 0,
                        out var expectedSym
                    ) {
                        return ConversionMetadataHelpers.IsMetadataAssignableTo(expectedSym, actualArg)
                    }
                }
                if MemberLookupHandleQueries.TryGetReflectionType(actualArg, references: nil, out var bridgedActual) {
                    return ClrTypeUtilities.IsAssignableByName(bridgedActual, expectedClr)
                }
                return false
            }
            return ConversionMetadataHelpers.SymbolMatchesReflectionType(actualArg, expectedClr)
        }
        return true
    }

    // -------------------------------------------------------------------------
    // Handle-backed awaitable, collection, and member-existence queries
    // -------------------------------------------------------------------------

    /// Resolves the awaited result type of [`type`](paramref) (handle-backed or legacy),
    /// preserving substituted generic arguments and declaration-site nullability (ADR-0193).
    internal func TryGetAwaitableResultType(
        type TypeSymbol?,
        @NotNullWhen(true) out element TypeSymbol?,
        references ReferenceResolver? = nil
    ) bool {
        element = nil
        if type == nil || type.IsValueTypeNullable {
            return false
        }
        // Handle-backed metadata awaitable (`Task<T>`, `ValueTask<T>`, custom & interface-inherited awaitables).
        // Delegates to canonical `MetadataPatternShapes.TryResolveAwaitableShape` so `INotifyCompletion`,
        // `IsCompleted`, and interface-inherited `GetAwaiter`/`GetResult` match async lowering authoritatively.
        if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(type, out _, out _, out var imageSet) {
            return TryGetMetadataAwaitableResultType(type, imageSet, out element)
        }
        // Legacy symbolic ImportedTypeSymbol awaitable.
        let symbolicAwaitableCandidate = type.StripNullabilityAnnotation()
        if symbolicAwaitableCandidate is ImportedTypeSymbol{
            TypeArguments: {IsDefaultOrEmpty: false}
        } symbolicAwaitable &&
            MemberLookupHandleQueries.TryGetLegacyClrType(symbolicAwaitable, out var importedTaskClr) &&
            importedTaskClr.IsGenericType &&
            !importedTaskClr.IsGenericTypeDefinition {
            let openDef = importedTaskClr.GetGenericTypeDefinition()
            let openShape = AwaitableShape.Resolve(openDef)
            if openShape?.ResultType is Type openResult &&
                openResult.IsGenericParameter &&
                openResult.DeclaringType.IsSameAs(openDef) &&
                openResult.GenericParameterPosition >= 0 &&
                openResult.GenericParameterPosition < symbolicAwaitable.TypeArguments.Length {
                element = if type.TryGetAnnotatedTypeArgument(
                    openResult.GenericParameterPosition,
                    out var annotatedElement
                ) {
                    annotatedElement
                } else {
                    symbolicAwaitable.TypeArguments[openResult.GenericParameterPosition]
                }
                return true
            }
        }
        if !MemberLookupHandleQueries.TryGetReflectionType(type, references, out var clr) {
            return false
        }
        let shape AwaitableShape? = AwaitableShape.Resolve(clr)
        if shape == nil {
            return false
        }
        let resultClrType = shape.ResultType
        if resultClrType.IsSameAs(typeof(Void)) {
            element = TypeSymbol.Void
        } else if type.TryGetAnnotatedTypeArgumentForClrType(resultClrType, out var annotatedResult) {
            element = annotatedResult
        } else {
            element = ClrNullability.GetReturnTypeSymbol(shape.GetResultMethod)
        }
        return true
    }

    private func TryGetMetadataAwaitableResultType(
        originalType TypeSymbol,
        imageSet ReferenceImageSet,
        @NotNullWhen(true) out element TypeSymbol?
    ) bool {
        element = nil
        let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, originalType)
        if !MetadataPatternShapes.TryResolveAwaitableShape(imageSet, originalType, out var shape, ctx) || shape == nil {
            return false
        }
        let getResultMethod = shape.GetResult.Method
        if MetadataTypeSymbolQueries.IsVoidType(getResultMethod.Signature.ReturnType) {
            element = TypeSymbol.Void
            return true
        }
        var resultOwnerArgs = shape.GetResult.DeclaringTypeArguments
        let rawAnnotatedAwaiter = MetadataNullability.ApplyMethodReturnType(
            shape.GetAwaiter.Method,
            shape.GetAwaiter.DeclaringTypeArguments,
            ctx
        )
        let annotatedAwaiter = ApplyMetadataMethodReturnTupleNames(
            imageSet,
            shape.GetAwaiter.Method,
            rawAnnotatedAwaiter,
            ctx
        )
        if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            annotatedAwaiter,
            out var awaiterDef,
            out var awaiterArgs,
            out _
        ) {
            if MetadataTypeSymbolQueries.AreSameDefinition(awaiterDef, getResultMethod.Owner) {
                if !awaiterArgs.IsDefaultOrEmpty {
                    resultOwnerArgs = awaiterArgs
                }
            } else if !getResultMethod.Owner.GenericParameters.IsEmpty {
                let superArgs = ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(
                    annotatedAwaiter,
                    getResultMethod.Owner
                )
                if superArgs.Count == 1 && superArgs[0].Length == getResultMethod.Owner.GenericParameters.Length {
                    resultOwnerArgs = superArgs[0]
                }
            }
        }
        let rawResult = MetadataNullability.ApplyMethodReturnType(getResultMethod, resultOwnerArgs, ctx)
        element = ApplyMetadataMethodReturnTupleNames(imageSet, getResultMethod, rawResult, ctx)
        return true
    }

    private func ApplyMetadataMethodReturnTupleNames(
        imageSet ReferenceImageSet,
        method MetadataMethodSymbol,
        appliedReturnType TypeSymbol,
        ctx CompilationImportContext
    ) TypeSymbol {
        let module = method.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(method.Handle)
        var returnRow = default(EntityHandle)
        for handle in methodDef.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnRow = handle
                break
            }
        }
        let tupleNames = MemberLookupHandleQueries.ReadMetadataTupleElementNames(module, returnRow)
        return MemberLookupHandleQueries.ApplyMetadataTupleElementNames(
            imageSet,
            appliedReturnType,
            method.Signature.ReturnType,
            tupleNames,
            ctx
        )
    }

    /// Tells whether a handle-backed or legacy imported [`receiverType`](paramref) exposes a public
    /// readable non-indexer property or field named [`memberName`](paramref).
    internal func ImportedTypeHasReadablePropertyOrField(
        receiverType TypeSymbol?,
        memberName string,
        references ReferenceResolver?
    ) bool {
        if receiverType == nil {
            return false
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(receiverType, out var startDef) {
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            var current MetadataTypeSymbol? = startDef
            var depth = 0
            while current != nil && depth < MaxHierarchyDepth && visited.Add(current) {
                for propSym in current.MemberIndex.GetProperties(memberName) {
                    if propSym.Signature.Parameters.IsEmpty && !propSym.Getter.IsNil {
                        let getter = current.Module.GetMethodSymbol(propSym.Getter)
                        if (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                            return true
                        }
                    }
                }
                for field in current.MemberIndex.GetFields(memberName) {
                    if (field.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                        return true
                    }
                }
                current = if current.BaseType is MetadataTypeSymbol nextDef {
                    nextDef
                } else if current.BaseType is ConstructedMetadataTypeSymbol nextCon {
                    nextCon.Definition
                } else {
                    nil
                }
                depth++
            }
            return false
        }
        if MemberLookupHandleQueries.TryGetReflectionType(receiverType, references, out var clr) {
            let clrProperty = ClrTypeUtilities.SafeGetProperty(
                clr,
                memberName,
                BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static
            )
            if clrProperty != nil && clrProperty.CanRead == true && clrProperty.GetIndexParameters().Length == 0 {
                return true
            }
            return ClrTypeUtilities.SafeGetField(
                clr,
                memberName,
                BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static
            ) != nil
        }
        return false
    }

    /// Checks whether a handle-backed collection [`type`](paramref) exposes an accessible `Add` method
    /// (including explicit interface implementations such as `ICollection<KVP>.Add`, issue #4013).
    internal func HasMetadataCollectionAdd(type TypeSymbol?, unaryOnly bool) bool {
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            type,
            out var startDef,
            out var startArgs,
            out var imageSet
        ) {
            return false
        }
        let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, type)
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        let queue = Queue[(MetadataTypeSymbol, ImmutableArray[TypeSymbol])]()
        if visited.Add(startDef) {
            queue.Enqueue((startDef, startArgs))
        }
        var steps = 0
        while queue.Count > 0 && steps < MaxHierarchyDepth {
            steps++
            let (currentDef, currentArgs) = queue.Dequeue()
            for method in currentDef.Methods {
                if (method.Flags & MethodAttributes.Static) != 0 {
                    continue
                }
                let access = method.Flags & MethodAttributes.MemberAccessMask
                let isExplicitIfaceAdd = method.Name.EndsWith(".Add", StringComparison.Ordinal) &&
                    (method.Flags & MethodAttributes.Virtual) != 0
                if method.Name != "Add" && !isExplicitIfaceAdd {
                    continue
                }
                if method.Name == "Add" && access != MethodAttributes.Public {
                    continue
                }
                if !unaryOnly || IsMetadataCallableWithSingleArgument(method) {
                    return true
                }
            }
            if MemberLookupHandleQueries.TryGetMetadataRelationshipTypeSymbols(
                if currentArgs.IsDefaultOrEmpty { currentDef } else { ctx.GetConstructed(currentDef, currentArgs) },
                out var rels
            ) {
                for rel in rels {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        rel,
                        out var relDef,
                        out var relArgs,
                        out _
                    ) &&
                        visited.Add(relDef) {
                        queue.Enqueue((relDef, relArgs))
                    }
                }
            }
        }
        return false
    }

    private func IsMetadataCallableWithSingleArgument(method MetadataMethodSymbol) bool {
        let parameters = method.Signature.Parameters
        if parameters.IsEmpty {
            return false
        }
        var required = 0
        for p in parameters {
            if !p.HasDefaultValue && !p.IsParams {
                required++
            }
        }
        if required > 1 {
            return false
        }
        return parameters.Length == 1 || parameters[1].HasDefaultValue || parameters[parameters.Length - 1].IsParams
    }

    /// Resolves the element type of a handle-backed collection via `IEnumerable<T>` or unique unary `Add`.
    internal func TryGetMetadataCollectionElementType(
        collectionType TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            collectionType,
            out var startDef,
            out var startArgs,
            out var imageSet
        ) {
            return false
        }
        let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, collectionType)
        if imageSet.WellKnown.TryGet("System.Collections.Generic.IEnumerable`1") is {} iEnumKey &&
            imageSet.GetTypeSymbol(iEnumKey) is {} iEnumDef {
            let enumArgs = ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(collectionType!!, iEnumDef)
            if enumArgs.Count == 1 && enumArgs[0].Length == 1 {
                elementType = enumArgs[0][0]
                return true
            }
        }
        // Fallback: unique 1-parameter Add method across self, base, and implemented interfaces.
        // Deduplicate interned constructed symbols by reference identity so distinct constructions
        // (e.g. `ICombined : IAdd<string>, IAdd<int>`) are both inspected without expanding shared DAGs.
        var uniqueElement TypeSymbol? = nil
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        let queue = Queue[(TypeSymbol, MetadataTypeSymbol, ImmutableArray[TypeSymbol])]()
        let startNode TypeSymbol = if startArgs.IsDefaultOrEmpty {
            startDef
        } else {
            ctx.GetConstructed(startDef, startArgs)
        }
        if visited.Add(startNode) {
            queue.Enqueue((startNode, startDef, startArgs))
        }
        var steps = 0
        while queue.Count > 0 && steps < MaxHierarchyDepth {
            steps++
            let (currentNode, currentDef, currentArgs) = queue.Dequeue()
            for method in currentDef.Methods {
                if (method.Flags & MethodAttributes.Static) != 0 || method.Signature.Parameters.Length != 1 {
                    continue
                }
                let access = method.Flags & MethodAttributes.MemberAccessMask
                let isExplicitIfaceAdd = method.Name.EndsWith(".Add", StringComparison.Ordinal) &&
                    (method.Flags & MethodAttributes.Virtual) != 0
                if method.Name != "Add" && !isExplicitIfaceAdd {
                    continue
                }
                if method.Name == "Add" && access != MethodAttributes.Public {
                    continue
                }
                let sig = MetadataNullability.ApplyMethodSignature(method, currentArgs, ctx)
                let paramType = sig.Parameters[0].Type
                if uniqueElement != nil &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(uniqueElement, paramType) {
                    return false
                }
                uniqueElement = paramType
            }
            if MemberLookupHandleQueries.TryGetMetadataRelationshipTypeSymbols(currentNode, out var rels) {
                for rel in rels {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        rel,
                        out var relDef,
                        out var relArgs,
                        out _
                    ) {
                        let relNode TypeSymbol = if relArgs.IsDefaultOrEmpty {
                            relDef
                        } else {
                            ctx.GetConstructed(relDef, relArgs)
                        }
                        if visited.Add(relNode) {
                            queue.Enqueue((relNode, relDef, relArgs))
                        }
                    }
                }
            }
        }
        if queue.Count > 0 {
            return false
        }
        if uniqueElement != nil {
            elementType = uniqueElement
            return true
        }
        return false
    }

    // -------------------------------------------------------------------------
    // LambdaBinder lexical-owner & deterministic canonical key helpers
    // -------------------------------------------------------------------------

    /// Tells whether a handle-backed metadata type requires lexical-owner access
    /// (nested `protected` / `protected internal` / `private protected` visibility on self,
    /// enclosing types, or generic arguments).
    internal func MetadataTypeRequiresLexicalOwner(type TypeSymbol?, checkNested(TypeSymbol?) -> bool) bool {
        let bare = ConversionMetadataHelpers.StripModifiers(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return MetadataDefinitionRequiresLexicalOwner(md)
        }
        if bare is ConstructedMetadataTypeSymbol con {
            if MetadataDefinitionRequiresLexicalOwner(con.Definition) {
                return true
            }
            for arg in con.TypeArguments {
                if checkNested(arg) {
                    return true
                }
            }
            return false
        }
        if bare is MetadataArrayTypeSymbol arr {
            return checkNested(arr.ElementType)
        }
        if bare is MetadataFunctionPointerTypeSymbol fp {
            if checkNested(fp.ReturnType) {
                return true
            }
            for p in fp.ParameterTypes {
                if checkNested(p) {
                    return true
                }
            }
            return false
        }
        return false
    }

    private func MetadataDefinitionRequiresLexicalOwner(definition MetadataTypeSymbol) bool {
        var current MetadataTypeSymbol? = definition
        var depth = 0
        while current != nil && depth < MaxTypeWalkDepth {
            let vis = current.Attributes & TypeAttributes.VisibilityMask
            if vis == TypeAttributes.NestedFamily ||
                vis == TypeAttributes.NestedFamORAssem ||
                vis == TypeAttributes.NestedFamANDAssem {
                return true
            }
            current = current.ContainingType as MetadataTypeSymbol
            depth++
        }
        return false
    }

    /// Formats a deterministic canonical key for a handle-backed metadata type symbol (used by `LambdaBinder`).
    internal func TryFormatMetadataCanonicalKey(
        type TypeSymbol,
        formatNested(TypeSymbol) -> string,
        @NotNullWhen(true) out key string?
    ) bool {
        let bare = ConversionMetadataHelpers.StripModifiers(type)
        switch bare {
            case md is MetadataTypeSymbol {
                let tok = MetadataTokens.GetToken(md.Handle)
                key = "MD(${md.Module.Identity}::${md.FullName}#$tok)"
                return true
            }
            case con is ConstructedMetadataTypeSymbol {
                let tok = MetadataTokens.GetToken(con.Definition.Handle)
                let argParts = [con.TypeArguments.Length]string
                for var i = 0; i < con.TypeArguments.Length; i++ {
                    argParts[i] = formatNested(con.TypeArguments[i])
                }
                let args = string.Join(",", argParts)
                key = "MDC(${con.Definition.Module.Identity}::${con.Definition.FullName}#$tok|<$args>)"
                return true
            }
            case arr is MetadataArrayTypeSymbol {
                let shape = if arr.IsVector { "SZ" } else { "MD1" }
                key = "MDA($shape:${formatNested(arr.ElementType)})"
                return true
            }
            case fp is MetadataFunctionPointerTypeSymbol {
                let paramParts = [fp.ParameterTypes.Length]string
                for var i = 0; i < fp.ParameterTypes.Length; i++ {
                    paramParts[i] = formatNested(fp.ParameterTypes[i])
                }
                key = "MDFP(${fp.Header.CallingConvention};(${string.Join(",", paramParts)})->${formatNested(fp.ReturnType)})"
                return true
            }
            default {
                key = nil
                return false
            }
        }
    }
}
