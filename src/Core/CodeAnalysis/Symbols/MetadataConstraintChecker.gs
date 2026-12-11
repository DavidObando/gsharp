// <copyright file="MetadataConstraintChecker.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// Identifies why a generic type argument failed handle-backed constraint checking (ADR-0209 Q13).
internal enum MetadataConstraintFailureKind {
    None,
    ArityMismatch,
    InvalidTypeArgument,
    ByRefLikeDisallowed,
    ReferenceTypeConstraint,
    ValueTypeConstraint,
    DefaultConstructorConstraint,
    TypeBoundConstraint,
    UnreadableConstraint
}

/// The outcome of checking generic arguments against handle-backed generic parameter constraints (ADR-0209 Q13).
internal class MetadataConstraintCheckResult {
    internal init(
        succeeded bool,
        failureKind MetadataConstraintFailureKind,
        failedParameterIndex int32,
        failedConstraint TypeSymbol?
    ) {
        Succeeded = succeeded
        FailureKind = failureKind
        FailedParameterIndex = failedParameterIndex
        FailedConstraint = failedConstraint
    }

    internal prop Succeeded bool

    internal prop FailureKind MetadataConstraintFailureKind

    /// Gets the zero-based index of the parameter whose constraint failed, or `-1` on success / arity mismatch.
    internal prop FailedParameterIndex int32

    /// Gets the substituted constraint type that failed (or the missing constraint type when unreadable), if any.
    internal prop FailedConstraint TypeSymbol?

    shared {
        internal let Success MetadataConstraintCheckResult = MetadataConstraintCheckResult(
            true,
            MetadataConstraintFailureKind.None,
            -1,
            nil
        )

        internal func Fail(
            kind MetadataConstraintFailureKind,
            parameterIndex int32,
            constraint TypeSymbol? = nil
        ) MetadataConstraintCheckResult -> MetadataConstraintCheckResult(false, kind, parameterIndex, constraint)
    }
}

/// Handle-backed structural generic constraint checker (ADR-0209 §7 Q13).
/// @remarks Evaluates `allows ref struct` (`AllowByRefLike`), `class`, `struct`, `new()`, and substituted base-class,
/// interface, and dependent type-parameter bounds directly over handle-backed symbols without `MakeGenericType`,
/// `MakeGenericMethod`, `IsAssignableFrom`, or thrown exceptions.
internal shared class MetadataConstraintChecker {
    /// Checks whether [`typeArguments`](paramref) satisfy all constraints declared on [`definition`](paramref).
    /// @param failClosedOnMissingConstraint When `true` (default, matching #5176 / PR #6455), a constraint naming a
    /// (cref:MissingTypeSymbol) fails with (cref:MetadataConstraintFailureKind.UnreadableConstraint) after evaluating
    /// special flags (`allows ref struct`, `class`, `struct`, `new()`). When `false`, that parameter's type-bound
    /// constraint list is skipped (pre-#5176 legacy skip).
    internal func CheckTypeConstraints(
        set ReferenceImageSet,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil,
        failClosedOnMissingConstraint bool = true
    ) MetadataConstraintCheckResult {
        let parameters = definition.TypeParameters
        if typeArguments.IsDefault || typeArguments.Length != parameters.Length {
            return MetadataConstraintCheckResult.Fail(MetadataConstraintFailureKind.ArityMismatch, -1)
        }
        let typeMap = MetadataTypeMap.ForType(definition, typeArguments)
        for var i = 0; i < parameters.Length; i++ {
            let result = CheckParameter(
                set,
                context,
                i,
                definition.GenericParameters[i].Attributes,
                definition.GetConstraintTypes(i),
                typeArguments[i],
                typeMap,
                failClosedOnMissingConstraint
            )
            if !result.Succeeded {
                return result
            }
        }
        return MetadataConstraintCheckResult.Success
    }

    /// Tells whether [`typeArguments`](paramref) satisfy all constraints declared on [`definition`](paramref).
    internal func SatisfiesTypeConstraints(
        set ReferenceImageSet,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil,
        failClosedOnMissingConstraint bool = true
    ) bool -> CheckTypeConstraints(set, definition, typeArguments, context, failClosedOnMissingConstraint).Succeeded

    /// Checks whether [`methodTypeArguments`](paramref) satisfy all constraints declared on [`method`](paramref)
    /// when invoked on [`method.Owner`](paramref) closed with [`declaringTypeArguments`](paramref).
    internal func CheckMethodConstraints(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        methodTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil,
        failClosedOnMissingConstraint bool = true
    ) MetadataConstraintCheckResult {
        let ownerParamCount = method.Owner.TypeParameters.Length
        let providedOwnerCount = if declaringTypeArguments.IsDefault {
            0
        } else {
            declaringTypeArguments.Length
        }
        let paramSet = method.GenericParameters
        let methodParamCount = paramSet.Parameters.Length
        if providedOwnerCount != ownerParamCount ||
            methodTypeArguments.IsDefault ||
            methodTypeArguments.Length != methodParamCount {
            return MetadataConstraintCheckResult.Fail(MetadataConstraintFailureKind.ArityMismatch, -1)
        }
        let typeMap = MetadataTypeMap.ForMethod(method, declaringTypeArguments, methodTypeArguments)
        for var i = 0; i < methodParamCount; i++ {
            let result = CheckParameter(
                set,
                context,
                i,
                paramSet.Attributes[i],
                paramSet.Constraints[i],
                methodTypeArguments[i],
                typeMap,
                failClosedOnMissingConstraint
            )
            if !result.Succeeded {
                return result
            }
        }
        return MetadataConstraintCheckResult.Success
    }

    /// Tells whether [`methodTypeArguments`](paramref) satisfy all constraints declared on [`method`](paramref).
    internal func SatisfiesMethodConstraints(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        methodTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil,
        failClosedOnMissingConstraint bool = true
    ) bool -> CheckMethodConstraints(
        set,
        method,
        declaringTypeArguments,
        methodTypeArguments,
        context,
        failClosedOnMissingConstraint
    ).Succeeded

    private func CheckParameter(
        set ReferenceImageSet,
        context CompilationImportContext?,
        parameterIndex int32,
        attributes GenericParameterAttributes,
        rawConstraints ImmutableArray[TypeSymbol],
        rawArgument TypeSymbol?,
        typeMap MetadataTypeMap,
        failClosedOnMissingConstraint bool
    ) MetadataConstraintCheckResult {
        if rawArgument == nil {
            return MetadataConstraintCheckResult.Fail(MetadataConstraintFailureKind.InvalidTypeArgument, parameterIndex)
        }
        let argument = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, rawArgument, context)
        )
        if IsDisallowedGenericArgument(set, argument) {
            return MetadataConstraintCheckResult.Fail(MetadataConstraintFailureKind.InvalidTypeArgument, parameterIndex)
        }

        // `allows ref struct` (GenericParameterAttributes.AllowByRefLike = 0x0020).
        let allowsByRefLike = (attributes & GenericParameterAttributes.AllowByRefLike) != 0
        if MetadataAssignability.IsByRefLike(set, argument) && !allowsByRefLike {
            return MetadataConstraintCheckResult.Fail(MetadataConstraintFailureKind.ByRefLikeDisallowed, parameterIndex)
        }

        // Evaluate special flags (`class`, `struct`, `new()`) before inspecting type-bound rows (#6023).
        let hasClassConstraint = (attributes & GenericParameterAttributes.ReferenceTypeConstraint) != 0
        let hasStructConstraint = (attributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0
        let hasNewConstraint = (attributes & GenericParameterAttributes.DefaultConstructorConstraint) != 0

        if hasClassConstraint && !SatisfiesReferenceTypeConstraint(set, argument, context) {
            return MetadataConstraintCheckResult.Fail(
                MetadataConstraintFailureKind.ReferenceTypeConstraint,
                parameterIndex
            )
        }

        if hasStructConstraint && !SatisfiesValueTypeConstraint(set, argument) {
            return MetadataConstraintCheckResult.Fail(MetadataConstraintFailureKind.ValueTypeConstraint, parameterIndex)
        }

        if hasNewConstraint && !hasStructConstraint && !SatisfiesDefaultConstructorConstraint(set, argument, context) {
            return MetadataConstraintCheckResult.Fail(
                MetadataConstraintFailureKind.DefaultConstructorConstraint,
                parameterIndex
            )
        }

        // Unreadable constraint check: if any constraint row contains a MissingTypeSymbol, either fail closed
        // (#5176 / PR #6455) or skip this parameter's type-bound list (legacy parity mode).
        for rawConstraint in rawConstraints {
            if MetadataTypeKeys.ContainsMissing(rawConstraint) {
                return if failClosedOnMissingConstraint {
                    MetadataConstraintCheckResult.Fail(
                        MetadataConstraintFailureKind.UnreadableConstraint,
                        parameterIndex,
                        rawConstraint
                    )
                } else {
                    MetadataConstraintCheckResult.Success
                }
            }
        }

        // Evaluate substituted base-class, interface, and dependent type-parameter bounds via Q14 + Q15.
        // CoreCLR CanCastTo excludes value-to-Nullable<T> lifting from generic constraint satisfaction.
        for rawConstraint in rawConstraints {
            let substituted = MetadataTypeSubstitution.Substitute(set, rawConstraint, typeMap, context)
            if !MetadataAssignability.IsAssignableTo(set, argument, substituted, context, allowNullableLift: false) {
                return MetadataConstraintCheckResult.Fail(
                    MetadataConstraintFailureKind.TypeBoundConstraint,
                    parameterIndex,
                    substituted
                )
            }
        }

        return MetadataConstraintCheckResult.Success
    }

    private func IsDisallowedGenericArgument(set ReferenceImageSet, argument TypeSymbol) bool {
        if argument is PointerTypeSymbol ||
            argument is ByRefTypeSymbol ||
            argument is MetadataFunctionPointerTypeSymbol ||
            argument is FunctionPointerTypeSymbol ||
            argument is MissingTypeSymbol ||
            object.ReferenceEquals(argument, TypeSymbol.Error) || object.ReferenceEquals(argument, TypeSymbol.Null) ||
            object.ReferenceEquals(argument, TypeSymbol.Never) {
            return true
        }
        if MetadataTypeSubstitution.TryGetSpecialType(set, argument) == SpecialType.Void {
            return true
        }
        if argument is MetadataTypeSymbol def && def.Module.IsCoreLibrary {
            // CoreCLR forbids System.TypedReference, System.ArgIterator, and System.RuntimeArgumentHandle as generic
            // type arguments even when `allows ref struct` is declared.
            if string.Equals(def.FullName, "System.TypedReference", StringComparison.Ordinal) || string.Equals(
                def.FullName,
                "System.ArgIterator",
                StringComparison.Ordinal
            ) ||
                string.Equals(def.FullName, "System.RuntimeArgumentHandle", StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    private func SatisfiesReferenceTypeConstraint(
        set ReferenceImageSet,
        argument TypeSymbol,
        context CompilationImportContext?
    ) bool {
        if argument is TypeParameterSymbol tp {
            return MetadataAssignability.TypeParameterProvesReferenceType(set, tp, context)
        }
        return !MetadataAssignability.IsValueType(set, argument)
    }

    private func SatisfiesValueTypeConstraint(set ReferenceImageSet, argument TypeSymbol) bool {
        if MetadataAssignability.TryGetValueNullableUnderlying(set, argument, out _) {
            return false
        }
        if argument is TypeParameterSymbol tp {
            return MetadataAssignability.TypeParameterHasValueTypeConstraint(tp)
        }
        return MetadataAssignability.IsNonNullableValueType(set, argument)
    }

    private func SatisfiesDefaultConstructorConstraint(
        set ReferenceImageSet,
        argument TypeSymbol,
        context CompilationImportContext?
    ) bool {
        if argument is TypeParameterSymbol tp {
            return MetadataAssignability.TypeParameterHasDefaultConstructorConstraint(tp)
        }
        if MetadataAssignability.IsValueType(set, argument) {
            if MetadataTypeSubstitution.TryGetMetadataDefinition(set, argument) is {} valueDef {
                return !valueDef.Kinds.IsAbstract
            }
            return true
        }
        if argument is MetadataArrayTypeSymbol ||
            argument is RectangularArrayTypeSymbol ||
            argument is ArrayTypeSymbol ||
            argument is SliceTypeSymbol ||
            argument is DelegateTypeSymbol ||
            argument is FunctionTypeSymbol ||
            argument is InterfaceSymbol {
            return false
        }
        if argument is StructSymbol sourceClass {
            if sourceClass.IsAbstract {
                return false
            }
            if !sourceClass.EffectiveExplicitConstructors.IsDefaultOrEmpty {
                return sourceClass.EffectiveExplicitConstructors.Any(
                    (ctor ConstructorSymbol) -> ctor.Parameters.Length == 0 &&
                        ctor.Function.Accessibility == Accessibility.Public
                )
            }
            return !sourceClass.HasPrimaryConstructor
        }
        let effective = if MetadataTypeSubstitution.TryProjectToMetadataShape(
            set,
            argument,
            out var projected,
            context
        ) &&
            projected != nil {
            projected
        } else {
            argument
        }
        let def = MetadataTypeSubstitution.TryGetMetadataDefinition(set, effective)
        if def == nil || def.IsInterface || def.Kinds.IsAbstract || def.Kinds.IsDelegate {
            return false
        }
        return HasPublicParameterlessInstanceConstructor(def)
    }

    private func HasPublicParameterlessInstanceConstructor(definition MetadataTypeSymbol) bool {
        for method in definition.Methods {
            if !string.Equals(method.Name, ".ctor", StringComparison.Ordinal) {
                continue
            }
            let flags = method.Flags
            if (flags & MethodAttributes.Static) != 0 {
                continue
            }
            if (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            if method.Signature.Parameters.Length == 0 {
                return true
            }
        }
        return false
    }
}
