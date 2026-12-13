// <copyright file="BoundClrConversionCallExpression.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Immutable
import System.Reflection

/// User-defined conversion resolved to a public static `op_Implicit` or
/// `op_Explicit`, carried by either (cref:Method) for imported
/// CLR types or (cref:Function) for same-compilation user types.
/// Stream E lets GSharp source assign across types that carry CLR conversion
/// operators (e.g. `System.Numerics.BigInteger` ↔ `int`,
/// `System.Half` ↔ `float`).
class BoundClrConversionCallExpression : BoundExpression {
    convenience init(syntax SyntaxNode?, source BoundExpression, method MethodInfo, resultType TypeSymbol) {
        init(syntax, source, method, nil, nil, resultType)
    }

    convenience init(syntax SyntaxNode?, source BoundExpression, function FunctionSymbol, resultType TypeSymbol) {
        init(syntax, source, function, function.StaticOwnerType as StructSymbol, resultType)
    }

    convenience init(
        syntax SyntaxNode?,
        source BoundExpression,
        function FunctionSymbol,
        functionOwnerType StructSymbol?,
        resultType TypeSymbol
    ) {
        init(syntax, source, nil, function, functionOwnerType, resultType)
    }

    private init(
        syntax SyntaxNode?,
        source BoundExpression,
        method MethodInfo?,
        function FunctionSymbol?,
        functionOwnerType StructSymbol?,
        resultType TypeSymbol
    ) : base(syntax) {
        let originalSourceType = source.Type
        Source = WrapNonNullableValueOperand(source, method)
        Method = method
        Function = function
        FunctionOwnerType = functionOwnerType
        IsLifted = ComputeIsLifted(Source.Type, resultType, method, function, functionOwnerType)
        _type = GetEffectiveResultType(originalSourceType, Source.Type, resultType, method, IsLifted)
    }

    private init(
        syntax SyntaxNode?,
        source BoundExpression,
        method MethodInfo?,
        function FunctionSymbol?,
        functionOwnerType StructSymbol?,
        isLifted bool,
        resolvedType TypeSymbol
    ) : base(syntax) {
        Source = source
        Method = method
        Function = function
        FunctionOwnerType = functionOwnerType
        IsLifted = isLifted
        _type = resolvedType
    }

    internal func WithSource(
        source BoundExpression
    ) BoundClrConversionCallExpression -> BoundClrConversionCallExpression(
        Syntax,
        source,
        Method,
        Function,
        FunctionOwnerType,
        IsLifted,
        _type
    )

    internal func WithMaterialized(
        source BoundExpression,
        function FunctionSymbol?,
        functionOwnerType StructSymbol?,
        resolvedType TypeSymbol
    ) BoundClrConversionCallExpression -> BoundClrConversionCallExpression(
        Syntax,
        source,
        Method,
        function,
        functionOwnerType,
        IsLifted,
        resolvedType
    )

    prop Source BoundExpression {
        get;
    }

    prop Method MethodInfo? {
        get;
    }

    prop Function FunctionSymbol? {
        get;
    }

    prop FunctionOwnerType StructSymbol? {
        get;
    }

    private var _type TypeSymbol
    override prop Type TypeSymbol -> _type
    override prop Kind BoundNodeKind -> BoundNodeKind.ClrConversionCallExpression

    internal prop IsLifted bool {
        get;
    }

    shared {
        internal func CanLiftTo(target TypeSymbol) bool ->
        if ConversionMetadataHelpers.TryGetValueNullableUnderlying(target, out _) {
            true
        } else if target.TryGetStatedNullableUnderlying(out var targetUnderlying) {
            target.IsValueTypeNullable || Conversion.IsReferenceLikeTarget(targetUnderlying)
        } else {
            Conversion.IsReferenceLikeTarget(target)
        }

        internal func CanLiftImplicitlyTo(target TypeSymbol) bool -> CanLiftTo(target) &&
            (
            ConversionMetadataHelpers.IsValueTypeNullable(target) || Conversion.ClassifyNonStructural(
                NullableTypeSymbol.Get(target),
                target
            )
                .IsImplicit
        )

        internal func CanApplyImplicitClrConversion(source TypeSymbol, target TypeSymbol, method MethodInfo) bool {
            let effectiveSource = GetEffectiveOperandType(source, method)
            let isLifted = ComputeIsLifted(effectiveSource, target, method, nil, nil)
            if ConversionMetadataHelpers.IsValueTypeNullable(effectiveSource) &&
                !isLifted &&
                !AcceptsNullableValueSource(effectiveSource, target, method, out _) {
                return false
            }
            if TryGetDeclaredSignatureTypes(
                effectiveSource,
                target,
                method,
                isLifted,
                out var declaredParameter,
                out var declaredResult
            ) {
                let operandType = if isLifted && ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                    effectiveSource,
                    out var liftedOperandUnderlying
                ) {
                    liftedOperandUnderlying
                } else {
                    effectiveSource
                }
                let narrowingOperandType = if isLifted && ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                    effectiveSource,
                    out var liftedOriginalUnderlying
                ) {
                    liftedOriginalUnderlying
                } else {
                    source
                }
                let resultType = ResolveEffectiveDeclaredResult(method, narrowingOperandType, declaredResult, isLifted)
                return Conversion.ClassifyNonStructural(operandType, declaredParameter).IsImplicit &&
                    Conversion.ClassifyNonStructural(resultType, target).IsImplicit
            }
            return Conversion.ClassifyNonStructural(
                GetEffectiveResultType(source, effectiveSource, target, method, isLifted),
                target
            )
                .IsImplicit
        }

        private func ResolveEffectiveDeclaredResult(
            method MethodInfo,
            narrowingOperandType TypeSymbol,
            declaredResult TypeSymbol,
            isLifted bool
        ) TypeSymbol {
            let narrowedDeclaredResult = ConditionalReturnNarrowing.ApplyForOperandType(
                method,
                narrowingOperandType,
                declaredResult
            )
            return if isLifted {
                cast[TypeSymbol](NullableTypeSymbol.Get(narrowedDeclaredResult))
            } else {
                narrowedDeclaredResult
            }
        }

        private func TryGetDeclaredSignatureTypes(
            source TypeSymbol,
            target TypeSymbol,
            method MethodInfo,
            isLifted bool,
            out declaredParameter TypeSymbol,
            out declaredResult TypeSymbol
        ) bool {
            declaredParameter = source
            declaredResult = target
            if method.GetParameters() is not{Length: 1} parameters {
                return false
            }
            if method.DeclaringType is {IsGenericTypeDefinition: true} openDeclaring {
                if !TrySelectMatchingOpenOwnerTypeArguments(
                    source,
                    target,
                    openDeclaring,
                    method,
                    parameters[0],
                    isLifted,
                    out var openOwnerArgs
                ) {
                    return false
                }
                declaredParameter = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                    parameters[0],
                    openDeclaring,
                    openOwnerArgs
                )
                if ClrNullability.HasAllowNull(parameters[0]) {
                    declaredParameter = NullabilityImportRule.ApplyAllowNullInput(declaredParameter)
                }
                declaredResult = MemberLookup.GetClrOpenMethodReturnTypeSymbol(method, openDeclaring, openOwnerArgs)
                return true
            }
            if method.DeclaringType is {IsGenericType: true} closedDeclaring {
                let owner = TryFindMatchingClosedOwner(source, closedDeclaring) ??
                    TryFindMatchingClosedOwner(target, closedDeclaring)
                if owner != nil {
                    declaredParameter = MemberLookup.GetClrMethodParameterTypeSymbol(owner, method, 0)
                    if ClrNullability.HasAllowNull(parameters[0]) {
                        declaredParameter = NullabilityImportRule.ApplyAllowNullInput(declaredParameter)
                    }
                    declaredResult = MemberLookup.GetClrMethodReturnTypeSymbol(owner, method)
                    return true
                }
            }
            declaredParameter = ClrNullability.GetParameterTypeSymbol(parameters[0])
            if ClrNullability.HasAllowNull(parameters[0]) {
                declaredParameter = NullabilityImportRule.ApplyAllowNullInput(declaredParameter)
            }
            declaredResult = ClrNullability.GetReturnTypeSymbol(method)
            return true
        }

        private func UnwrapOperatorOwnerCandidate(type TypeSymbol) TypeSymbol {
            var current = type.StripTopLevelReferenceNullability()
            if ConversionMetadataHelpers.TryGetValueNullableUnderlying(current, out var valueUnderlying) {
                current = valueUnderlying.StripTopLevelReferenceNullability()
            }
            return current
        }

        private func TrySelectMatchingOpenOwnerTypeArguments(
            source TypeSymbol,
            target TypeSymbol,
            openDeclaring Type,
            method MethodInfo,
            parameter ParameterInfo,
            isLifted bool,
            out ownerTypeArguments ImmutableArray[TypeSymbol]
        ) bool {
            let hasSourceArgs = TryFindMatchingOpenOwnerTypeArguments(source, openDeclaring, out var sourceArgs)
            let hasTargetArgs = TryFindMatchingOpenOwnerTypeArguments(target, openDeclaring, out var targetArgs)
            if hasSourceArgs && !hasTargetArgs {
                ownerTypeArguments = sourceArgs
                return true
            }
            if !hasSourceArgs && hasTargetArgs {
                ownerTypeArguments = targetArgs
                return true
            }
            if !hasSourceArgs {
                ownerTypeArguments = ImmutableArray[TypeSymbol].Empty
                return false
            }
            // When both sides instantiate `openDeclaring` (e.g. `Box[LocalPayload] -> Box[Box[LocalPayload]]`
            // with `Box<T>.op_Implicit(T) -> Box<T>`), pick the specialization whose substituted signature
            // matches this conversion rather than always preferring source.
            let checkSource = if isLifted && ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                source,
                out var liftedSrcInner
            ) {
                liftedSrcInner
            } else {
                source
            }
            let checkTarget = if isLifted && ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                target,
                out var liftedTgtInner
            ) {
                liftedTgtInner
            } else if isLifted && target.TryGetStatedNullableUnderlying(out var statedTgtInner) {
                statedTgtInner
            } else {
                target
            }
            if OpenOwnerMatchesConversionShape(
                openDeclaring,
                method,
                parameter,
                sourceArgs,
                checkSource,
                checkTarget,
                target
            ) {
                ownerTypeArguments = sourceArgs
                return true
            }
            if OpenOwnerMatchesConversionShape(
                openDeclaring,
                method,
                parameter,
                targetArgs,
                checkSource,
                checkTarget,
                target
            ) {
                ownerTypeArguments = targetArgs
                return true
            }
            ownerTypeArguments = sourceArgs
            return true
        }

        private func OpenOwnerMatchesConversionShape(
            openDeclaring Type,
            method MethodInfo,
            parameter ParameterInfo,
            ownerArgs ImmutableArray[TypeSymbol],
            expectedSource TypeSymbol,
            expectedTarget TypeSymbol,
            rawTarget TypeSymbol
        ) bool {
            let mappedParam = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(parameter, openDeclaring, ownerArgs)
                .StripToBareShape()
            let mappedReturn = MemberLookup.GetClrOpenMethodReturnTypeSymbol(method, openDeclaring, ownerArgs)
                .StripToBareShape()
            let paramMatches = Conversion.ClassifyNonStructural(expectedSource.StripToBareShape(), mappedParam)
                .IsIdentity ||
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(expectedSource, mappedParam)
            if !paramMatches {
                return false
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(mappedReturn, expectedTarget) ||
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(mappedReturn, rawTarget) ||
                Conversion.ClassifyNonStructural(mappedReturn, expectedTarget.StripToBareShape()).IsIdentity {
                return true
            }
            return ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                rawTarget,
                out var rawTargetValueUnderlying
            ) &&
                (
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(mappedReturn, rawTargetValueUnderlying) ||
                    Conversion.ClassifyNonStructural(mappedReturn, rawTargetValueUnderlying.StripToBareShape())
                    .IsIdentity
            )
        }

        private func TryFindMatchingOpenOwnerTypeArguments(
            candidate TypeSymbol,
            openDeclaring Type,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            let unwrapped = UnwrapOperatorOwnerCandidate(candidate)
            if MemberLookup.GetProjectionReceiverImportedType(unwrapped) is {} imported &&
                imported.OpenDefinition is {} openDef &&
                !imported.TypeArguments.IsDefaultOrEmpty &&
                ClrTypeUtilities.AreSame(openDef, openDeclaring) {
                typeArguments = imported.TypeArguments
                return true
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(unwrapped, out var metaDef, out var metaArgs) &&
                !metaArgs.IsDefaultOrEmpty &&
                ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(metaDef, openDeclaring) {
                typeArguments = metaArgs
                return true
            }
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return false
        }

        private func TryFindMatchingClosedOwner(candidate TypeSymbol, closedDeclaring Type) TypeSymbol? {
            let unwrapped = UnwrapOperatorOwnerCandidate(candidate)
            let candidateClr = unwrapped.ClrType ?? MemberLookup.GetProjectionReceiverImportedType(unwrapped)?.ClrType
            if DerivesFromClrType(candidateClr, closedDeclaring) {
                return unwrapped
            }
            return nil
        }

        private func DerivesFromClrType(type Type?, declaringType Type) bool {
            var current = type
            while current != nil {
                if ClrTypeUtilities.AreSame(current, declaringType) {
                    return true
                }
                try {
                    current = current.BaseType
                } catch {
                    return false
                }
            }
            return false
        }

        private func WrapNonNullableValueOperand(source BoundExpression, method MethodInfo?) BoundExpression {
            let effectiveSource = GetEffectiveOperandType(source.Type, method)
            return if object.ReferenceEquals(effectiveSource, source.Type) {
                source
            } else {
                cast[BoundExpression](BoundConversionExpression(source.Syntax, effectiveSource, source))
            }
        }

        private func CanonicalizeValueNullable(type TypeSymbol) TypeSymbol ->
        ConversionMetadataHelpers.CanonicalizeValueNullable(type) ?? type

        private func GetEffectiveOperandType(source TypeSymbol, method MethodInfo?) TypeSymbol {
            if !source.IsStatedNullable && ConversionMetadataHelpers.TryGetValueNullableUnderlying(source, out _) {
                return CanonicalizeValueNullable(source)
            }
            return if !source.IsStatedNullable && !ConversionMetadataHelpers.IsValueTypeNullable(source) &&
                !TypeSymbol.IsByRefLike(source) && method?.GetParameters() is {Length: 1} parameters &&
                NullableLifting.IsValueTypeNullableClr(parameters[0].ParameterType) {
                NullableTypeSymbol.Get(source.StripReferenceNullability(deep: false))
            } else {
                source
            }
        }

        private func GetEffectiveResultType(
            originalSource TypeSymbol,
            effectiveSource TypeSymbol,
            target TypeSymbol,
            method MethodInfo?,
            isLifted bool
        ) TypeSymbol {
            let canonicalTarget = CanonicalizeValueNullable(target)
            if isLifted {
                return if canonicalTarget.IsStatedNullable {
                    canonicalTarget
                } else {
                    NullableTypeSymbol.Get(canonicalTarget)
                }
            }
            if ConversionMetadataHelpers.IsValueTypeNullable(effectiveSource) &&
                method != nil &&
                AcceptsNullableValueSource(effectiveSource, canonicalTarget, method, out var declaredResult) {
                let effectiveDeclaredResult = ResolveEffectiveDeclaredResult(
                    method,
                    originalSource,
                    declaredResult,
                    isLifted: false
                )
                if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    effectiveDeclaredResult,
                    canonicalTarget
                ) &&
                    !Conversion.ClassifyNonStructural(effectiveDeclaredResult, canonicalTarget).IsImplicit {
                    return effectiveDeclaredResult
                }
            }
            return canonicalTarget
        }

        private func AcceptsNullableValueSource(
            source TypeSymbol,
            target TypeSymbol,
            method MethodInfo,
            out declaredResult TypeSymbol
        ) bool {
            declaredResult = target
            if !ConversionMetadataHelpers.TryGetValueNullableUnderlying(source, out _) || method.GetParameters() is not{
                Length: 1
            } parameters {
                return false
            }
            if method.DeclaringType is {IsGenericTypeDefinition: true} openDeclaring {
                if !TrySelectMatchingOpenOwnerTypeArguments(
                    source,
                    target,
                    openDeclaring,
                    method,
                    parameters[0],
                    isLifted: false,
                    out var openOwnerArgs
                ) {
                    return false
                }
                let mappedParameter = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                    parameters[0],
                    openDeclaring,
                    openOwnerArgs
                )
                    .StripToBareShape()
                if !Conversion.ClassifyNonStructural(source, mappedParameter).IsIdentity {
                    return false
                }
                declaredResult = MemberLookup.GetClrOpenMethodReturnTypeSymbol(method, openDeclaring, openOwnerArgs)
                return true
            }
            if !ConversionMetadataHelpers.SymbolMatchesReflectionType(source, parameters[0].ParameterType) {
                return false
            }
            declaredResult = ClrNullability.GetReturnTypeSymbol(method)
            return true
        }

        private func ComputeIsLifted(
            sourceType TypeSymbol,
            conversionType TypeSymbol,
            method MethodInfo?,
            function FunctionSymbol?,
            functionOwnerType StructSymbol?
        ) bool {
            if !ConversionMetadataHelpers.TryGetValueNullableUnderlying(sourceType, out var sourceUnderlying) ||
                !CanLiftTo(conversionType) {
                return false
            }
            let target = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                conversionType,
                out var valueTargetUnderlying
            ) {
                valueTargetUnderlying
            } else if conversionType.TryGetStatedNullableUnderlying(out var targetUnderlying) {
                targetUnderlying
            } else {
                conversionType
            }
            if function != nil {
                if function.Parameters.Length != 1 ||
                    function.Parameters[0].RefKind != RefKind.None ||
                    function.ReturnRefKind != RefKind.None {
                    return false
                }
                let parameterType = functionOwnerType?.SubstituteMemberType(function.Parameters[0].Type) ??
                    function.Parameters[0].Type
                let resultType = functionOwnerType?.SubstituteMemberType(function.Type) ?? function.Type
                return Conversion.ClassifyNonStructural(sourceUnderlying, parameterType).IsIdentity &&
                    (
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(resultType, target) ||
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(resultType, conversionType)
                )
            }
            let parameters = method?.GetParameters()
            if parameters == nil ||
                parameters.Length != 1 ||
                parameters[0].ParameterType.IsByRef ||
                method == nil ||
                method.ReturnType.IsByRef {
                return false
            }
            if method.DeclaringType is {IsGenericTypeDefinition: true} openDeclaring &&
                TrySelectMatchingOpenOwnerTypeArguments(
                sourceType,
                conversionType,
                openDeclaring,
                method,
                parameters[0],
                isLifted: true,
                out var openOwnerArgs
            ) {
                let mappedParameter = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                    parameters[0],
                    openDeclaring,
                    openOwnerArgs
                )
                    .StripToBareShape()
                let mappedReturn = MemberLookup.GetClrOpenMethodReturnTypeSymbol(method, openDeclaring, openOwnerArgs)
                    .StripToBareShape()
                return Conversion.ClassifyNonStructural(sourceUnderlying, mappedParameter).IsIdentity &&
                    (
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(mappedReturn, target) ||
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(mappedReturn, conversionType) ||
                        Conversion.ClassifyNonStructural(mappedReturn, target).IsIdentity ||
                        Conversion.ClassifyNonStructural(mappedReturn, conversionType).IsIdentity
                )
            }
            return ConversionMetadataHelpers.SymbolMatchesReflectionType(
                sourceUnderlying,
                parameters[0].ParameterType
            ) &&
                (
                ConversionMetadataHelpers.SymbolMatchesReflectionType(target, method.ReturnType) ||
                    ConversionMetadataHelpers.SymbolMatchesReflectionType(conversionType, method.ReturnType)
            )
        }
    }
}
