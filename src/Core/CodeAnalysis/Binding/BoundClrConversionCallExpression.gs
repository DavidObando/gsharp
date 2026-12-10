// <copyright file="BoundClrConversionCallExpression.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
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
        if target.TryGetStatedNullableUnderlying(out var targetUnderlying) {
            target.IsValueTypeNullable || Conversion.IsReferenceLikeTarget(targetUnderlying)
        } else {
            Conversion.IsReferenceLikeTarget(target)
        }

        internal func CanLiftImplicitlyTo(target TypeSymbol) bool -> CanLiftTo(target) &&
            Conversion.ClassifyNonStructural(NullableTypeSymbol.Get(target), target).IsImplicit

        internal func CanApplyImplicitClrConversion(source TypeSymbol, target TypeSymbol, method MethodInfo) bool {
            let effectiveSource = GetEffectiveOperandType(source, method)
            let isLifted = ComputeIsLifted(effectiveSource, target, method, nil, nil)
            if effectiveSource.IsValueTypeNullable &&
                !isLifted &&
                !AcceptsNullableValueSource(effectiveSource, target, method, out _) {
                return false
            }
            if TryGetDeclaredSignatureTypes(
                effectiveSource,
                target,
                method,
                out var declaredParameter,
                out var declaredResult
            ) {
                let operandType = if isLifted && effectiveSource.TryGetStatedNullableUnderlying(
                    out var liftedOperandUnderlying
                ) {
                    liftedOperandUnderlying
                } else {
                    effectiveSource
                }
                let narrowingOperandType = if isLifted && effectiveSource.TryGetStatedNullableUnderlying(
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
            out declaredParameter TypeSymbol,
            out declaredResult TypeSymbol
        ) bool {
            declaredParameter = source
            declaredResult = target
            if method.GetParameters() is not{Length: 1} parameters {
                return false
            }
            if method.DeclaringType is {IsGenericTypeDefinition: true} openDeclaring {
                let symbolicOwner = TryFindMatchingOpenOwner(source, openDeclaring) ??
                    TryFindMatchingOpenOwner(target, openDeclaring)
                if symbolicOwner == nil {
                    return false
                }
                declaredParameter = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                    parameters[0],
                    openDeclaring,
                    symbolicOwner.TypeArguments
                )
                if ClrNullability.HasAllowNull(parameters[0]) {
                    declaredParameter = NullabilityImportRule.ApplyAllowNullInput(declaredParameter)
                }
                declaredResult = MemberLookup.GetClrOpenMethodReturnTypeSymbol(
                    method,
                    openDeclaring,
                    symbolicOwner.TypeArguments
                )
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
            if current.TryGetValueNullableUnderlying(out var valueUnderlying) {
                current = valueUnderlying.StripTopLevelReferenceNullability()
            }
            return current
        }

        private func TryFindMatchingOpenOwner(candidate TypeSymbol, openDeclaring Type) ImportedTypeSymbol? {
            let unwrapped = UnwrapOperatorOwnerCandidate(candidate)
            if MemberLookup.GetProjectionReceiverImportedType(unwrapped) is {} imported &&
                imported.OpenDefinition is {} openDef &&
                !imported.TypeArguments.IsDefaultOrEmpty &&
                ClrTypeUtilities.AreSame(openDef, openDeclaring) {
                return imported
            }
            return nil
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

        private func GetEffectiveOperandType(source TypeSymbol, method MethodInfo?) TypeSymbol ->
        if !source.IsStatedNullable && !TypeSymbol.IsByRefLike(source) && method?.GetParameters() is {
            Length: 1
        } parameters &&
            NullableLifting.IsValueTypeNullableClr(parameters[0].ParameterType) {
            NullableTypeSymbol.Get(source.StripReferenceNullability(deep: false))
        } else {
            source
        }

        private func GetEffectiveResultType(
            originalSource TypeSymbol,
            effectiveSource TypeSymbol,
            target TypeSymbol,
            method MethodInfo?,
            isLifted bool
        ) TypeSymbol {
            if isLifted {
                return NullableTypeSymbol.Get(target)
            }
            if effectiveSource.IsValueTypeNullable &&
                method != nil &&
                AcceptsNullableValueSource(effectiveSource, target, method, out var declaredResult) {
                let effectiveDeclaredResult = ResolveEffectiveDeclaredResult(
                    method,
                    originalSource,
                    declaredResult,
                    isLifted: false
                )
                if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(effectiveDeclaredResult, target) &&
                    !Conversion.ClassifyNonStructural(effectiveDeclaredResult, target).IsImplicit {
                    return effectiveDeclaredResult
                }
            }
            return target
        }

        private func AcceptsNullableValueSource(
            source TypeSymbol,
            target TypeSymbol,
            method MethodInfo,
            out declaredResult TypeSymbol
        ) bool {
            declaredResult = target
            if !source.TryGetStatedNullableUnderlying(out var sourceUnderlyingRaw) || method.GetParameters() is not{
                Length: 1
            } parameters {
                return false
            }
            if method.DeclaringType is {IsGenericTypeDefinition: true} openDeclaring {
                let sourceUnderlying = sourceUnderlyingRaw.StripReferenceNullability(deep: false)
                let bareTarget = target.StripReferenceNullability(deep: false)
                let targetUnderlying = if bareTarget.TryGetStatedNullableUnderlying(out var nullableTargetUnderlying) {
                    nullableTargetUnderlying.StripReferenceNullability(deep: false)
                } else {
                    bareTarget
                }
                let symbolicOwner ImportedTypeSymbol? = if sourceUnderlying is ImportedTypeSymbol{
                    OpenDefinition: {} sourceOpen
                } importedSource &&
                    !importedSource.TypeArguments.IsDefaultOrEmpty &&
                    ClrTypeUtilities.AreSame(sourceOpen, openDeclaring) {
                    importedSource
                } else if targetUnderlying is ImportedTypeSymbol{OpenDefinition: {} targetOpen} importedTarget &&
                    !importedTarget.TypeArguments.IsDefaultOrEmpty &&
                    ClrTypeUtilities.AreSame(targetOpen, openDeclaring) {
                    importedTarget
                } else {
                    nil
                }
                if symbolicOwner == nil {
                    return false
                }
                let mappedParameter = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                    parameters[0],
                    openDeclaring,
                    symbolicOwner.TypeArguments
                )
                    .StripToBareShape()
                if !Conversion.ClassifyNonStructural(source, mappedParameter).IsIdentity {
                    return false
                }
                declaredResult = MemberLookup.GetClrOpenMethodReturnTypeSymbol(
                    method,
                    openDeclaring,
                    symbolicOwner.TypeArguments
                )
                return true
            }
            if !ClrTypeUtilities.AreSame(parameters[0].ParameterType, NullableLifting.GetEffectiveClrType(source)) {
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
            if !sourceType.TryGetValueNullableUnderlying(out var sourceUnderlying) || !CanLiftTo(conversionType) {
                return false
            }
            let target = if conversionType.TryGetStatedNullableUnderlying(out var targetUnderlying) {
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
            return parameters != nil &&
                parameters.Length == 1 &&
                !parameters[0].ParameterType.IsByRef &&
                method != nil &&
                method.ReturnType.IsByRef == false &&
                ClrTypeUtilities.AreSame(parameters[0].ParameterType, sourceUnderlying.ClrType) &&
                (
                ClrTypeUtilities.AreSame(method.ReturnType, target.ClrType) || ClrTypeUtilities.AreSame(
                    method.ReturnType,
                    NullableLifting.GetEffectiveClrType(conversionType)
                )
            )
        }
    }
}
