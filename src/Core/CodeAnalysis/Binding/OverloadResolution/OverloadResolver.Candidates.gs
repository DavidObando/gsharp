// <copyright file="OverloadResolver.Candidates.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding.OverloadResolution

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Linq
import System.Reflection
import System.Threading.Tasks

internal enum UserCandidateMatchStatus {
    Matched,
    Ambiguous,
    NoApplicableCandidate
}

internal partial class OverloadResolver {
    func SelectInstanceOverloadOrReport(
        overloads ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        methodName string,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol? = nil,
        typeArgumentsAlreadyBound bool = false,
        receiverPrepended bool = false
    ) FunctionSymbol? {
        var overloads = overloads
        CallCandidateRecorder.RecordFunctions(overloads, receiverType)
        // No candidate has type parameters: the type arguments are wrong whatever the value
        // arguments are (#6186).
        if ce.TypeArgumentList is {} unexpectedTypeArguments &&
            !overloads.IsDefaultOrEmpty &&
            !HasGenericCandidate(overloads) {
            ReportTypeArgumentsOnNonGenericFunction(
                unexpectedTypeArguments,
                methodName,
                typeArgumentsBound: typeArgumentsAlreadyBound,
                rejectedCall: ce
            )
            return nil
        }
        if overloads.Length <= 1 {
            if overloads.Length == 1 && !overloads[0].IsGeneric {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            }
            return if overloads.Length == 1 { overloads[0] } else { default(FunctionSymbol?) }
        }
        // Issue #1124: a call may carry an explicit method type-argument list
        // (e.g. `Factory.Make[Box](...)`). Thread its arity into overload
        // selection so generic candidates are filtered for applicability against
        // either the explicit type arguments or, in their absence, type inference.
        let explicitTypeArgCount = ce.TypeArgumentList?.Arguments.Count ?? 0
        var boundTypeArguments = default(ImmutableArray[TypeSymbol])
        if ce.TypeArgumentList is {} explicitTypeArgumentList &&
            !TrySelectCandidatesByExplicitTypeArguments(
                overloads,
                explicitTypeArgumentList,
                methodName,
                arguments.Length,
                receiverType,
                typeArgumentsAlreadyBound,
                out overloads,
                out boundTypeArguments
            ) {
            return nil
        }
        let selected FunctionSymbol? = SelectBestInstanceOverload(
            overloads,
            arguments.Length,
            argumentNames,
            arguments,
            out var ambiguous,
            out var nullSafetyFailure,
            explicitTypeArgCount,
            boundTypeArguments,
            ce,
            receiverType,
            receiverPrepended: receiverPrepended
        )
        if selected != nil {
            return selected
        }
        if nullSafetyFailure is {} failure {
            let syntaxIndex = if receiverPrepended { failure.Index - 1 } else { failure.Index }
            let argLoc = if syntaxIndex >= 0 && syntaxIndex < ce.Arguments.Count {
                ce.Arguments[syntaxIndex].Location
            } else {
                ce.Identifier.Location
            }
            let context = DiagnosticBag.CallDiagnosticContext(
                callText: ce.Location.Text,
                callSpan: ce.Location.Span,
                calleeName: methodName,
                calleeFunction: failure.Candidate,
                functionCandidates: overloads,
                receiverSpan: DiagnosticPayloads.ResolveReceiverSpan(ce, diagnosticText: ce.Location.Text),
                receiverType: receiverType,
                sourceTypeSubstitution: if receiverType != nil && !receiverPrepended {
                    TryBuildReceiverSubstitution(receiverType)
                } else {
                    default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
                }
            )
            Diagnostics.ReportInapplicableCall(
                ce,
                () -> Diagnostics.ReportWrongArgumentType(
                    argLoc,
                    failure.ParamName,
                    failure.ParamType,
                    failure.ArgType,
                    context
                ),
                failure.Candidate
            )
        } else if ambiguous {
            if TryGetUnconstrainedNullableIteratorTypeParameter(
                overloads,
                arguments.ToBuilder(),
                arguments.Length,
                argumentNames,
                boundTypeArguments,
                out var unconstrainedTypeParameter
            ) {
                Diagnostics.ReportUnconstrainedNullableIteratorCall(
                    ce.Identifier.Location,
                    methodName,
                    Invariant
                        .Required(
                            unconstrainedTypeParameter,
                            "an unconstrained nullable iterator diagnostic has a type parameter",
                            expression: "unconstrainedTypeParameter"
                        )
                        .Name
                )
            } else if !TryReportExplicitLambdaParameterMismatchFromUserCandidates(
                overloads,
                arguments,
                ce,
                argumentNames,
                receiverType,
                boundTypeArguments,
                receiverPrepended
            ) {
                Diagnostics.ReportAmbiguousOverloadResolution(ce.Identifier.Location, methodName)
            }
        } else if !TryReportExplicitLambdaParameterMismatchFromUserCandidates(
            overloads,
            arguments,
            ce,
            argumentNames,
            receiverType,
            boundTypeArguments,
            receiverPrepended
        ) &&
            !TryReportDeferredBranchyArgumentFailureForUserCandidates(
                overloads,
                arguments,
                argumentNames,
                receiverType,
                receiverPrepended
            ) {
            Diagnostics.ReportInapplicableCall(
                ce,
                () -> Diagnostics.ReportNoApplicableOverload(ce.Identifier.Location, methodName)
            )
        }
        return nil
    }

    /// Issue #6480: before reporting GS0267 ("no applicable overload") for a
    /// user-callable overload set, re-binds any deferred branchy argument when
    /// an arity-matching candidate exists so the actual branch-type/conversion
    /// diagnostic surfaces at the `if`/`?:`/`switch`/`??`.
    private func TryReportDeferredBranchyArgumentFailureForUserCandidates(
        candidates ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        receiverPrepended bool
    ) bool {
        var hasBranchy = false
        for argument in arguments {
            if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _) ||
                ExpressionBinder.TryGetUnifiedBranchySyntax(argument, out _) {
                hasBranchy = true
                break
            }
        }
        if !hasBranchy {
            return false
        }
        let receiverSubstitution = if receiverType != nil && !receiverPrepended {
            TryBuildReceiverSubstitution(receiverType)
        } else {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        }
        let arityMatching = List[FunctionSymbol]()
        for candidate in candidates {
            if IsApplicableUserCallable(candidate, arguments.Length, argumentNames) {
                arityMatching.Add(candidate)
            }
        }
        if arityMatching.Count == 0 {
            return false
        }
        let diagMark = Diagnostics.Count
        for var i = 0; i < arguments.Length; i++ {
            let isDeferred = ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(arguments[i], out var branchySyntax)
            if !isDeferred && !ExpressionBinder.TryGetUnifiedBranchySyntax(arguments[i], out branchySyntax) {
                continue
            }
            var commonTarget TypeSymbol? = nil
            var targetsDisagree = false
            for candidate in arityMatching {
                let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
                let paramLen = candidate.Parameters.Length - parameterOffset
                let isVariadic = paramLen > 0 && candidate.Parameters[candidate.Parameters.Length - 1].IsVariadic
                let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
                var slot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
                let isVariadicTail = isVariadic && slot >= fixedParamCount
                if isVariadicTail {
                    slot = fixedParamCount
                }
                if slot < 0 || slot >= paramLen {
                    targetsDisagree = true
                    break
                }
                var paramType = candidate.Parameters[slot + parameterOffset].Type
                if receiverSubstitution != nil {
                    paramType = GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteType(paramType, receiverSubstitution)
                }
                if isVariadicTail {
                    let singleVariadicIndex = GetSingleVariadicArgumentIndex(candidate, argumentNames, arguments.Length)
                    let isPassThrough = singleVariadicIndex == i &&
                        IsVariadicCarrierPassThrough(conversions, arguments[i], paramType)
                    if !isPassThrough {
                        let elementType = VariadicCarriers.GetElementType(paramType)
                        if elementType == TypeSymbol.Error {
                            targetsDisagree = true
                            break
                        }
                        paramType = elementType
                    }
                }
                if paramType == TypeSymbol.Error || TypeSymbol.ContainsTypeParameter(paramType) {
                    targetsDisagree = true
                    break
                }
                if commonTarget == nil {
                    commonTarget = paramType
                } else if !object.Equals(commonTarget, paramType) {
                    targetsDisagree = true
                    break
                }
            }
            let targetForRebind TypeSymbol? = if !targetsDisagree { commonTarget } else { nil }
            if !isDeferred && targetForRebind == nil {
                continue
            }
            if branchySyntax is not{} syntaxToBind {
                continue
            }
            let rebind() -> BoundExpression = () -> if targetForRebind != nil {
                bindExpressionWithTargetType(syntaxToBind, targetForRebind)
            } else {
                bindExpression(syntaxToBind)
            }
            let _ = if rebindDeferredArgumentWithSnapshot != nil {
                rebindDeferredArgumentWithSnapshot(syntaxToBind, rebind)
            } else {
                rebind()
            }
        }
        return Diagnostics.HasErrorSince(diagMark)
    }

    /// Issue #6405: before reporting GS0267 ("no applicable overload") for a
    /// user-callable overload set, checks whether an explicitly typed lambda
    /// argument mismatches the unique delegate target inferred from matching-
    /// arity candidates, reporting GS0155/GS0156 on the parameter type instead.
    internal func TryReportExplicitLambdaParameterMismatchFromUserCandidates(
        candidates ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        explicitTypeArguments ImmutableArray[TypeSymbol],
        receiverPrepended bool
    ) bool {
        if reportExplicitLambdaParameterMismatches == nil || candidates.IsDefaultOrEmpty || ce.Arguments.Count == 0 {
            return false
        }
        var lambdaSlots List[
            (SourceIndex int32, ArgIndex int32, Syntax LambdaExpressionSyntax, Literal BoundFunctionLiteralExpression)
        ]? =
        nil
        for var idx = 0; idx < ce.Arguments.Count; idx++ {
            let argIndex = if receiverPrepended { idx + 1 } else { idx }
            if argIndex >= arguments.Length {
                continue
            }
            let inner = UnwrapNamedArgumentValue(ce.Arguments[idx])
            if GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
                continue
            }
            var hasExplicitParam = false
            for var p = 0; p < lambdaSyntax.Parameters.Count; p++ {
                if lambdaSyntax.Parameters[p].Type != nil || lambdaSyntax.Parameters[p].DeconstructionPattern != nil {
                    hasExplicitParam = true
                    break
                }
            }
            if !hasExplicitParam ||
                !tryGetFunctionLiteral(arguments[argIndex], out var boundLiteral) ||
                boundLiteral == nil {
                continue
            }
            lambdaSlots ??= List[
                (
                    SourceIndex int32,
                    ArgIndex int32,
                    Syntax LambdaExpressionSyntax,
                    Literal BoundFunctionLiteralExpression
                )
            ]()
            lambdaSlots.Add((idx, argIndex, lambdaSyntax, boundLiteral))
        }
        if lambdaSlots == nil {
            return false
        }
        // Decline recovery when at least one candidate already accepts the original
        // arguments (genuine GS0160 overload ambiguity, not a lambda mismatch).
        let originalArgsBuilder = arguments.ToBuilder()
        let receiverSubstitution = if receiverType != nil && !receiverPrepended {
            TryBuildReceiverSubstitution(receiverType)
        } else {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        }
        let substitutionCache = Dictionary[
            FunctionSymbol,
            (Ok bool, Substitution Dictionary[TypeParameterSymbol, TypeSymbol])
        ]()
        for cand in candidates {
            if !IsApplicableUserCallable(cand, arguments.Length, argumentNames) ||
                !IsRefKindApplicable(
                    cand,
                    arguments.Length,
                    argumentNames,
                    originalArgsBuilder,
                    ce,
                    receiverPrepended
                ) {
                continue
            }
            var methodSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if !explicitTypeArguments.IsDefaultOrEmpty {
                if !cand.IsGeneric || cand.TypeParameters.Length != explicitTypeArguments.Length {
                    continue
                }
                methodSubstitution = Dictionary[TypeParameterSymbol, TypeSymbol]()
                for var t = 0; t < cand.TypeParameters.Length; t++ {
                    methodSubstitution[cand.TypeParameters[t]] = explicitTypeArguments[t]
                }
            } else if cand.IsGeneric {
                if !GetCachedCandidateSubstitution(
                    cand,
                    originalArgsBuilder,
                    arguments.Length,
                    argumentNames,
                    substitutionCache,
                    out var inferred
                ) {
                    continue
                }
                methodSubstitution = inferred
            }
            let combinedSubstitution = if receiverSubstitution == nil {
                methodSubstitution
            } else {
                let merged = if methodSubstitution != nil {
                    Dictionary[TypeParameterSymbol, TypeSymbol](methodSubstitution)
                } else {
                    Dictionary[TypeParameterSymbol, TypeSymbol]()
                }
                for pair in receiverSubstitution {
                    merged[pair.Key] = pair.Value
                }
                merged
            }
            if cand.IsGeneric &&
                (
                    combinedSubstitution == nil ||
                        !cand.TypeParameters.All(
                            (tp TypeParameterSymbol) -> combinedSubstitution.ContainsKey(tp) &&
                                satisfiesConstraint(combinedSubstitution[tp], tp, combinedSubstitution)
                        )
                ) {
                continue
            }
            if IsConvertibilityApplicable(
                cand,
                arguments.Length,
                argumentNames,
                originalArgsBuilder,
                combinedSubstitution,
                ce,
                receiverPrepended
            ) {
                return false
            }
        }
        let probeArgs = arguments.ToBuilder()
        for slot in lambdaSlots {
            probeArgs[slot.ArgIndex] = BoundErrorExpression(slot.Syntax)
        }
        let probeArgsImmutable = probeArgs.ToImmutable()
        var reported = false
        for slot in lambdaSlots {
            if TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                candidates,
                probeArgsImmutable,
                ce,
                argumentNames,
                receiverType,
                explicitTypeArguments,
                slot.SourceIndex,
                slot.Syntax.Parameters.Count,
                receiverPrepended: receiverPrepended,
                filterInaccessible: false,
                skipContextualAsyncLambdaPlaceholderCheck: true,
                out var target,
                out var targetRefKinds,
                out _,
                out _,
                out _,
                validateRecoveryUnresolvedTypeParameters: true
            ) &&
                target != nil {
                if reportExplicitLambdaParameterMismatches!!(slot.Syntax, slot.Literal, target, targetRefKinds) {
                    reported = true
                }
            }
        }
        return reported
    }

    private func AreUnresolvedUserTypeParametersInferableFromDeferredLambdas(
        cand FunctionSymbol,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        arguments ImmutableArray[BoundExpression].Builder,
        combinedSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]?
    ) bool {
        if !cand.IsGeneric {
            return true
        }
        var hasUnbound = false
        for tp in cand.TypeParameters {
            if combinedSubstitution == nil || !combinedSubstitution.ContainsKey(tp) {
                hasUnbound = true
                break
            }
        }
        if !hasUnbound {
            return true
        }
        let parameterOffset = if cand.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let paramLen = cand.Parameters.Length - parameterOffset
        let isVariadic = paramLen > 0 && cand.Parameters[cand.Parameters.Length - 1].IsVariadic
        let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
        let deferredReturnTypes = List[TypeSymbol]()
        let suppliedNonLambdaParamTypes = List[TypeSymbol]()
        for var argIdx = 0; argIdx < argumentCount; argIdx++ {
            let slot = MapArgumentIndexToParameterSlot(cand, argumentNames, argIdx, parameterOffset, paramLen)
            if slot < 0 {
                return false
            }
            var paramType TypeSymbol
            if isVariadic && slot >= fixedParamCount {
                let rawVariadic = cand.Parameters[cand.Parameters.Length - 1].Type
                if VariadicCarriers.GetElementType(rawVariadic) is {} elem && elem != TypeSymbol.Error {
                    paramType = elem
                } else {
                    return false
                }
            } else if slot < paramLen {
                paramType = cand.Parameters[slot + parameterOffset].Type
            } else {
                return false
            }
            if arguments[argIdx] is BoundErrorExpression{Syntax: LambdaExpressionSyntax} {
                let substituted = if combinedSubstitution != nil {
                    GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteType(paramType, combinedSubstitution)
                } else {
                    paramType
                }
                if MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(substituted, out var fn) &&
                    fn != nil &&
                    fn.ReturnType != TypeSymbol.Void {
                    deferredReturnTypes.Add(fn.ReturnType)
                }
            } else {
                suppliedNonLambdaParamTypes.Add(paramType)
            }
        }
        for tp in cand.TypeParameters {
            if combinedSubstitution != nil && combinedSubstitution.ContainsKey(tp) {
                continue
            }
            if HasSourceTypeParameterConstraints(tp) {
                return false
            }
            var inLambdaReturn = false
            for retType in deferredReturnTypes {
                if TypeSymbol.AnyTypeParameter(retType, (p TypeParameterSymbol) -> p == tp) {
                    inLambdaReturn = true
                    break
                }
            }
            if !inLambdaReturn {
                return false
            }
            for nonLambdaType in suppliedNonLambdaParamTypes {
                if TypeSymbol.AnyTypeParameter(nonLambdaType, (p TypeParameterSymbol) -> p == tp) {
                    return false
                }
            }
        }
        return true
    }

    private func HasSourceTypeParameterConstraints(tp TypeParameterSymbol) bool ->
    tp.Constraint != TypeParameterConstraint.Any ||
        tp.ConstraintReferenceType != nil ||
        tp.HasReferenceTypeConstraint ||
        tp.HasValueTypeConstraint ||
        tp.HasDefaultConstructorConstraint ||
        tp.HasUnmanagedConstraint ||
        tp.HasNullableReferenceTypeConstraint ||
        tp.HasNotNullConstraint

    /// Issue #1147: builds the <em>unified</em> instance + static (`shared`)
    /// method group for [`structSym`](paramref).[`methodName`](paramref)
    /// and selects the single best applicable overload across BOTH buckets,
    /// reporting the standard ambiguity / no-applicable-overload diagnostics. This
    /// implements C#'s combined instance+static overload resolution that both the
    /// "Color Color" receiver-disambiguation (ECMA-334 §12.8.7.1) and an
    /// unqualified same-named call inside an instance method reduce to. The
    /// selected method's (cref:FunctionSymbol.IsStatic) tells the caller
    /// whether to finalize the call as an instance or a static dispatch.
    /// @param structSym The user struct/class whose method group is searched.
    /// @param methodName The invoked method name.
    /// @param arguments The already-bound call arguments.
    /// @param ce The originating call syntax (for diagnostic locations / type-arg arity).
    /// @param argumentNames The named-argument layout, or default.
    /// @param hasCandidates Set to `true` when the union
    /// was non-empty. When this is `false` the caller should fall
    /// through to its existing not-found path so a genuinely-undefined name still
    /// reports GS0130.
    /// @returns The selected overload, or `null` (after a
    /// diagnostic) when the non-empty union had no applicable overload.
    func SelectUnifiedInstanceStaticOverload(
        structSym StructSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        out hasCandidates bool
    ) FunctionSymbol? {
        let instanceGroup = TypeMemberModel.GetMethods(structSym, methodName, MemberQuery.Instance(MemberKinds.Method))
        let staticGroup = TypeMemberModel.GetMethods(structSym, methodName, MemberQuery.Static(MemberKinds.Method))
        let unified = if instanceGroup.IsDefaultOrEmpty {
            staticGroup
        } else {
            (if staticGroup.IsDefaultOrEmpty { instanceGroup } else { instanceGroup.AddRange(staticGroup) })
        }
        hasCandidates = !unified.IsDefaultOrEmpty
        if !hasCandidates {
            return nil
        }
        return SelectInstanceOverloadOrReport(unified, arguments, ce, methodName, argumentNames, structSym)
    }

    /// Filters [`candidates`](paramref) by an explicit type-argument list (#6186, #6202).
    /// Reports GS0148 against the generic candidates when no candidate matches the type-argument
    /// count, or GS0643 when no candidate is generic (#6203).
    private func TrySelectCandidatesByExplicitTypeArguments(
        candidates ImmutableArray[FunctionSymbol],
        typeArgumentList TypeArgumentListSyntax,
        methodName string,
        argumentCount int32,
        receiverType TypeSymbol?,
        typeArgumentsAlreadyBound bool,
        out filteredCandidates ImmutableArray[FunctionSymbol],
        out boundTypeArguments ImmutableArray[TypeSymbol]
    ) bool {
        filteredCandidates = default(ImmutableArray[FunctionSymbol])
        boundTypeArguments = default(ImmutableArray[TypeSymbol])
        let explicitTypeArgCount = typeArgumentList.Arguments.Count
        let arityMatches = ImmutableArray.CreateBuilder[FunctionSymbol]()
        for candidate in candidates {
            if candidate.TypeParameters.Length == explicitTypeArgCount {
                arityMatches.Add(candidate)
            }
        }
        if arityMatches.Count == 0 {
            if !typeArgumentsAlreadyBound {
                for explicitArgument in typeArgumentList.Arguments {
                    let _ = bindTypeClause(explicitArgument)
                }
            }
            var expectedTypeArgCount = 0
            for candidate in candidates {
                if candidate.IsGeneric {
                    if expectedTypeArgCount == 0 {
                        expectedTypeArgCount = candidate.TypeParameters.Length
                    }
                    if IsApplicableUserCallable(candidate, argumentCount, default(ImmutableArray[string])) {
                        expectedTypeArgCount = candidate.TypeParameters.Length
                        break
                    }
                }
            }
            Diagnostics.ReportWrongTypeArgumentCount(
                typeArgumentList.Location,
                methodName,
                expectedTypeArgCount,
                explicitTypeArgCount
            )
            return false
        }
        if typeArgumentsAlreadyBound {
            return false
        }
        let explicitTypeArguments = ImmutableArray.CreateBuilder[TypeSymbol](explicitTypeArgCount)
        var allBound = true
        for explicitArgument in typeArgumentList.Arguments {
            let typeArgument TypeSymbol? = bindTypeClause(explicitArgument)
            if typeArgument == nil {
                allBound = false
            } else {
                explicitTypeArguments.Add(typeArgument)
            }
        }
        if !allBound {
            return false
        }
        boundTypeArguments = explicitTypeArguments.MoveToImmutable()
        let constraintMatches = ImmutableArray.CreateBuilder[FunctionSymbol]()
        for candidate in arityMatches {
            // Issue #4043: a DEPENDENT bound is answered on the whole
            // vector, so build the positional map before asking.
            let explicitVector = BuildTypeArgumentVector(
                candidate.TypeParameters,
                boundTypeArguments,
                (candidate.ContainingType as InterfaceSymbol) ??
                    receiverType ??
                    candidate.StaticOwnerType ??
                    candidate.ReceiverType
            )
            var constraintsSatisfied = true
            for var i = 0; i < candidate.TypeParameters.Length; i++ {
                constraintsSatisfied &= satisfiesConstraint(
                    boundTypeArguments[i],
                    candidate.TypeParameters[i],
                    explicitVector
                )
            }
            if constraintsSatisfied {
                constraintMatches.Add(candidate)
            }
        }
        filteredCandidates = if constraintMatches.Count > 0 {
            constraintMatches.ToImmutable()
        } else {
            arityMatches.ToImmutable()
        }
        return true
    }

    private func SelectBestUserOverload(
        candidates ImmutableArray[FunctionSymbol],
        argumentCount int32,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        callSyntax CallExpressionSyntax,
        out ambiguous bool,
        out nullSafetyFailure NullSafetyArgumentMismatch?,
        explicitTypeArgCount int32 = 0,
        explicitTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) FunctionSymbol? {
        CallCandidateRecorder.RecordFunctions(candidates)
        if candidates.Length == 1 && !candidates[0].IsGeneric {
            PrefixBindingContext.AddFixedSignatureCall(callSyntax)
        }
        return SelectBestUserOverloadCore(
            candidates,
            argumentCount,
            argumentNames,
            boundArguments,
            callSyntax,
            out ambiguous,
            out nullSafetyFailure,
            explicitTypeArgCount,
            explicitTypeArguments
        )
    }

    /// ADR-0063 §6: instance-method overload selection. Filters a candidate set
    /// of methods (each may or may not carry an explicit receiver parameter) by
    /// callable arity, named-argument compatibility, and optional-parameter
    /// applicability, then ranks by exact-type matches and defaulted slots.
    func SelectBestInstanceOverload(
        candidates ImmutableArray[FunctionSymbol],
        argumentCount int32,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression],
        out ambiguous bool,
        out nullSafetyFailure NullSafetyArgumentMismatch?,
        explicitTypeArgCount int32 = 0,
        explicitTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        callSyntax CallExpressionSyntax? = nil,
        receiverType TypeSymbol? = nil,
        receiverPrepended bool = false
    ) FunctionSymbol? {
        ambiguous = false
        nullSafetyFailure = nil
        if candidates.Length == 0 {
            return nil
        }
        if candidates.Length == 1 {
            return candidates[0]
        }
        CallCandidateRecorder.RecordFunctions(candidates)
        let builder = ImmutableArray.CreateBuilder[BoundExpression](boundArguments.Length)
        builder.AddRange(boundArguments)
        return SelectBestUserOverloadCore(
            candidates,
            argumentCount,
            argumentNames,
            builder,
            callSyntax,
            out ambiguous,
            out nullSafetyFailure,
            explicitTypeArgCount,
            explicitTypeArguments,
            receiverType,
            receiverPrepended: receiverPrepended
        )
    }

    /// Selects the unique applicable overload without reporting diagnostics (#6283).
    /// Returns (cref:UserCandidateMatchStatus.NoApplicableCandidate) when no candidate
    /// satisfies arity, ref-kind, type arguments, constraints, accessibility, and conversions.
    /// @param overloads The candidate methods to probe.
    /// @param arguments The bound call arguments.
    /// @param ce The call expression syntax.
    /// @param argumentNames The named-argument layout, or default.
    /// @param receiverType The receiver type for generic member substitution.
    /// @param explicitTypeArguments Already-bound explicit type arguments, or default.
    /// @param hasUnresolvedTypeArguments Whether an explicit type argument failed to resolve.
    /// @param selected The selected candidate on match, or `null`.
    /// @param receiverPrepended Whether `arguments[0]` holds a prepended extension receiver.
    /// @param staticRecoveryContext Rank only static candidates; still return the applicable tier.
    /// @returns Whether a unique candidate matched, candidates were ambiguous, or none applied.
    internal func TrySelectApplicableInstanceOverload(
        overloads ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        explicitTypeArguments ImmutableArray[TypeSymbol],
        hasUnresolvedTypeArguments bool,
        out selected FunctionSymbol?,
        out applicableCandidates ImmutableArray[FunctionSymbol],
        receiverPrepended bool = false,
        staticRecoveryContext bool = false
    ) UserCandidateMatchStatus {
        selected = nil
        applicableCandidates = ImmutableArray[FunctionSymbol].Empty
        if overloads.IsDefaultOrEmpty {
            return UserCandidateMatchStatus.NoApplicableCandidate
        }
        let explicitTypeArgCount = ce.TypeArgumentList?.Arguments.Count ?? 0
        let argumentCount = arguments.Length
        let builder = ImmutableArray.CreateBuilder[BoundExpression](argumentCount)
        builder.AddRange(arguments)
        let receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = if receiverType != nil &&
            !receiverPrepended {
            TryBuildReceiverSubstitution(receiverType)
        } else {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        }
        let currentFunction = getCurrentFunction()
        let applicable = ImmutableArray.CreateBuilder[FunctionSymbol]()
        for cand in overloads {
            // Inaccessible instance methods do not block visible extensions (#6283).
            if !receiverPrepended &&
                cand.ReceiverType is StructSymbol declaringType &&
                !AccessibilityChecker.IsAccessible(cand.Accessibility, declaringType, currentFunction) {
                continue
            }
            if !IsApplicableUserCallable(cand, argumentCount, argumentNames) {
                continue
            }
            if !IsRefKindApplicable(cand, argumentCount, argumentNames, builder, ce, receiverPrepended) {
                continue
            }
            var methodSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if explicitTypeArgCount > 0 {
                if !cand.IsGeneric || cand.TypeParameters.Length != explicitTypeArgCount {
                    continue
                }
                if hasUnresolvedTypeArguments {
                    applicable.Add(cand)
                    continue
                }
                if explicitTypeArguments.IsDefault || explicitTypeArguments.Length != explicitTypeArgCount {
                    continue
                }
                let explicitVector = BuildTypeArgumentVector(
                    cand.TypeParameters,
                    explicitTypeArguments,
                    (cand.ContainingType as InterfaceSymbol) ??
                        receiverType ??
                        cand.StaticOwnerType ??
                        cand.ReceiverType
                )
                var constraintsSatisfied = true
                for var i = 0; i < cand.TypeParameters.Length; i++ {
                    if TypeSymbol.IsByRefLike(explicitTypeArguments[i]) ||
                        !satisfiesConstraint(explicitTypeArguments[i], cand.TypeParameters[i], explicitVector) {
                        constraintsSatisfied = false
                        break
                    }
                }
                if !constraintsSatisfied {
                    continue
                }
                let map_ = Dictionary[TypeParameterSymbol, TypeSymbol](explicitTypeArgCount)
                for var i = 0; i < cand.TypeParameters.Length; i++ {
                    map_[cand.TypeParameters[i]] = explicitTypeArguments[i]
                }
                methodSubstitution = map_
            } else if cand.IsGeneric {
                if !TryInferCandidateSubstitution(
                    cand,
                    builder,
                    argumentCount,
                    argumentNames,
                    out var inferred,
                    receiverSubstitution
                ) {
                    continue
                }
                methodSubstitution = inferred
            }
            var combinedSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = methodSubstitution
            if receiverSubstitution != nil {
                let merged = if methodSubstitution != nil {
                    Dictionary[TypeParameterSymbol, TypeSymbol](methodSubstitution)
                } else {
                    Dictionary[TypeParameterSymbol, TypeSymbol]()
                }
                for pair in receiverSubstitution {
                    merged[pair.Key] = pair.Value
                }
                combinedSubstitution = merged
            }
            if cand.IsGeneric && explicitTypeArgCount == 0 {
                var constraintsSatisfied = combinedSubstitution != nil
                if constraintsSatisfied {
                    for tp in cand.TypeParameters {
                        if !combinedSubstitution!!.TryGetValue(tp, out var typeArg) ||
                            MemberLookup.IsSymbolicInferenceConflict(typeArg) ||
                            TypeSymbol.IsByRefLike(typeArg) ||
                            !satisfiesConstraint(typeArg, tp, combinedSubstitution) {
                            constraintsSatisfied = false
                            break
                        }
                    }
                }
                if !constraintsSatisfied {
                    continue
                }
            }
            if !IsConvertibilityApplicable(
                cand,
                argumentCount,
                argumentNames,
                builder,
                combinedSubstitution,
                ce,
                receiverPrepended
            ) {
                continue
            }
            applicable.Add(cand)
        }
        if applicable.Count == 0 {
            return UserCandidateMatchStatus.NoApplicableCandidate
        }
        applicableCandidates = applicable.ToImmutable()
        let pool = if staticRecoveryContext {
            applicableCandidates.Where((fn FunctionSymbol) -> fn.IsStatic).ToImmutableArray()
        } else {
            applicableCandidates
        }
        if pool.IsEmpty {
            return UserCandidateMatchStatus.NoApplicableCandidate
        }
        if pool.Length == 1 || hasUnresolvedTypeArguments {
            selected = pool[0]
            return UserCandidateMatchStatus.Matched
        }
        let best FunctionSymbol? = SelectBestUserOverloadCore(
            pool,
            argumentCount,
            argumentNames,
            builder,
            ce,
            out var ambiguous,
            out _,
            explicitTypeArgCount,
            explicitTypeArguments,
            receiverType,
            receiverPrepended: receiverPrepended
        )
        if best != nil {
            selected = best
            return UserCandidateMatchStatus.Matched
        }
        return if ambiguous {
            UserCandidateMatchStatus.Ambiguous
        } else {
            UserCandidateMatchStatus.NoApplicableCandidate
        }
    }

    /// Reports GS0154 when a nullable-reference argument rejects every arity-compatible candidate (#6283).
    /// @param overloads The candidate methods to inspect.
    /// @param arguments The bound call arguments.
    /// @param ce The call expression syntax.
    /// @param methodName The invoked method name.
    /// @param receiverType The call receiver type, if any.
    /// @param receiverPrepended Whether `arguments[0]` holds a prepended extension receiver.
    /// @returns `true` when a null-safety diagnostic was reported.
    internal func TryReportNullSafetyMismatch(
        overloads ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        methodName string,
        receiverType TypeSymbol?,
        receiverPrepended bool = false
    ) bool {
        if overloads.IsDefaultOrEmpty {
            return false
        }

        let candidates = List[FunctionSymbol](overloads.Length)
        for cand in overloads {
            candidates.Add(cand)
        }
        let builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
        builder.AddRange(arguments)
        let mismatch = TryFindNullSafetyArgumentMismatch(candidates, arguments.Length, builder)
        if mismatch == nil {
            return false
        }
        let syntaxIndex = if receiverPrepended { mismatch.Index - 1 } else { mismatch.Index }
        let argLoc = if syntaxIndex >= 0 && syntaxIndex < ce.Arguments.Count {
            ce.Arguments[syntaxIndex].Location
        } else {
            ce.Identifier.Location
        }
        Diagnostics.ReportWrongArgumentType(
            argLoc,
            mismatch.ParamName,
            mismatch.ParamType,
            mismatch.ArgType,
            DiagnosticBag.CallDiagnosticContext(
                callText: ce.Location.Text,
                callSpan: ce.Location.Span,
                calleeName: methodName,
                calleeFunction: mismatch.Candidate,
                functionCandidates: overloads,
                receiverSpan: DiagnosticPayloads.ResolveReceiverSpan(ce, diagnosticText: ce.Location.Text),
                receiverType: receiverType,
                sourceTypeSubstitution: if receiverType != nil && !receiverPrepended {
                    TryBuildReceiverSubstitution(receiverType)
                } else {
                    default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
                }
            )
        )
        return true
    }

    // Test the shape without changing the source argument or its diagnostic.
    private func WouldBypassNilSafety(
        candidates ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        names ImmutableArray[string],
        syntax CallExpressionSyntax
    ) bool {
        for candidate in candidates {
            if candidate.IsGeneric || !IsApplicableUserCallable(candidate, arguments.Length, names) {
                continue
            }
            var probe ImmutableArray[BoundExpression].Builder? = nil
            for var index = 0; index < arguments.Length; index++ {
                let slot = MapArgumentIndexToParameterSlot(candidate, names, index, 0, candidate.Parameters.Length)
                if slot < 0 || slot >= candidate.Parameters.Length {
                    continue
                }
                let parameter = candidate.Parameters[slot]
                let argument = arguments[index]
                if parameter.RefKind == RefKind.None &&
                    !parameter.IsVariadic &&
                    (
                        IsNullableReferenceGateRejected(argument.Type, parameter.Type) ||
                            (
                                argument.Type == TypeSymbol.Null &&
                                    IsReferenceLikeType(parameter.Type) &&
                                    !conversions.ClassifyArgumentConversion(argument, parameter.Type).IsImplicit
                            )
                    ) {
                    if probe == nil {
                        probe = arguments.ToBuilder()
                    }
                    if probe is {} builder {
                        builder[index] = BoundDefaultExpression(nil, parameter.Type)
                    }
                }
            }
            if probe != nil &&
                IsConvertibilityApplicable(candidate, arguments.Length, names, probe, callSyntax: syntax) {
                return true
            }
        }
        return false
    }

    /// Checks whether a source callable member signature accepts the call arguments without emitting
    /// diagnostics (#6283).
    /// @param callableType The unwrapped callable member type.
    /// @param functionType The equivalent function signature.
    /// @param ce The call expression syntax.
    /// @param arguments The bound call arguments.
    /// @param argumentNames The named-argument layout, or default.
    /// @param callableParameterNames Optional parameter names from the callable declaration.
    /// @returns `true` when the callable member can accept the supplied arguments.
    internal func IsUserCallableValueApplicable(
        callableType TypeSymbol,
        functionType FunctionTypeSymbol,
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        callableParameterNames ImmutableArray[string]
    ) bool {
        if ce.TypeArgumentList != nil {
            return false
        }
        var parameters ImmutableArray[ParameterSymbol] = default(ImmutableArray[ParameterSymbol])
        var isVariadic = false
        var arity = 0
        var parameterNames = callableParameterNames
        if callableType is DelegateTypeSymbol namedDelegate {
            parameters = namedDelegate.Parameters
            arity = parameters.Length
            isVariadic = arity > 0 && parameters[arity - 1].IsVariadic
            if namedDelegate.Declaration != nil {
                parameterNames = default(ImmutableArray[string])
            }
        } else if callableType is FunctionPointerTypeSymbol functionPointer {
            arity = functionPointer.Arity
            isVariadic = false
        } else {
            parameters = functionType.Parameters
            arity = functionType.Arity
            isVariadic = functionType.HasVariadic
        }
        let fixedCount = if isVariadic { arity - 1 } else { arity }
        // Count all non-optional fixed parameters (including optional-before-required layouts, #5815/#6283).
        var requiredCount = 0
        if parameters.IsDefaultOrEmpty {
            requiredCount = fixedCount
        } else {
            for var i = 0; i < fixedCount; i++ {
                if !parameters[i].HasExplicitDefaultValue {
                    requiredCount++
                }
            }
        }
        if isVariadic {
            if arguments.Length < requiredCount {
                return false
            }
        } else if arguments.Length < requiredCount || arguments.Length > arity {
            return false
        }
        let hasNamed = HasNamedArguments(argumentNames)
        let supplied = [fixedCount]bool
        let mappedSlots = [arguments.Length]int32
        for var i = 0; i < arguments.Length; i++ {
            let name string? = if !hasNamed || i >= argumentNames.Length { default(string?) } else { argumentNames[i] }
            var slot = -1
            if name == nil {
                slot = i
            } else {
                for var p = 0; p < arity; p++ {
                    let paramName string? = if !parameters.IsDefaultOrEmpty {
                        parameters[p].CallSiteName
                    } else if !parameterNames.IsDefaultOrEmpty && p < parameterNames.Length {
                        parameterNames[p]
                    } else {
                        default(string?)
                    }
                    if paramName == name {
                        slot = p
                        break
                    }
                }
            }
            if slot < 0 || (!isVariadic && slot >= arity) {
                return false
            }
            if slot < fixedCount {
                if supplied[slot] {
                    return false
                }
                supplied[slot] = true
            }
            mappedSlots[i] = slot
        }
        for var i = 0; i < fixedCount; i++ {
            if !supplied[i] && (parameters.IsDefaultOrEmpty || !parameters[i].HasExplicitDefaultValue) {
                return false
            }
        }
        let variadicCarrierType TypeSymbol? = if isVariadic {
            if !parameters.IsDefaultOrEmpty {
                parameters[arity - 1].Type
            } else {
                functionType.ParameterTypes[arity - 1]
            }
        } else {
            default(TypeSymbol?)
        }
        let variadicElementType TypeSymbol? = if isVariadic &&
            variadicCarrierType != nil &&
            VariadicCarriers.GetElementType(variadicCarrierType) is {} elem &&
            elem != TypeSymbol.Error {
            elem
        } else {
            default(TypeSymbol?)
        }
        var tailCount = 0
        var singleTailIndex = -1
        if isVariadic {
            for var i = 0; i < arguments.Length; i++ {
                if mappedSlots[i] >= fixedCount {
                    tailCount++
                    singleTailIndex = i
                }
            }
        }
        let isCarrierPassThrough = isVariadic &&
            tailCount == 1 &&
            singleTailIndex >= 0 &&
            variadicCarrierType != nil &&
            IsVariadicCarrierPassThrough(conversions, arguments[singleTailIndex], variadicCarrierType)
        for var i = 0; i < arguments.Length; i++ {
            let slot = mappedSlots[i]
            let argument = arguments[i]
            let argumentSyntax = if i < ce.Arguments.Count {
                UnwrapNamedArgumentValue(ce.Arguments[i])
            } else {
                argument?.Syntax as ExpressionSyntax
            }
            let explicitRefKind = if argumentSyntax is RefArgumentExpressionSyntax refArgument {
                getRefKindFromModifier(refArgument.RefKindModifier)
            } else {
                RefKind.None
            }
            let isByRefArgument = explicitRefKind != RefKind.None || argument?.Type is ByRefTypeSymbol
            if isVariadic && slot >= fixedCount {
                if isByRefArgument {
                    return false
                }
                if isCarrierPassThrough {
                    continue
                }
                if variadicElementType != nil && !IsCallableArgumentConvertible(argument, variadicElementType, ce, i) {
                    return false
                }
                continue
            }
            let paramRefKind = if !parameters.IsDefaultOrEmpty { parameters[slot].RefKind } else { RefKind.None }
            let paramType = if !parameters.IsDefaultOrEmpty {
                parameters[slot].Type
            } else {
                functionType.ParameterTypes[slot]
            }
            if paramRefKind != RefKind.None {
                if explicitRefKind != RefKind.None &&
                    !RefCapabilities.IsCompatibleArgumentRefKind(paramRefKind, explicitRefKind) {
                    return false
                }
                let hasAddress = isByRefArgument ||
                    argument is BoundAddressOfExpression ||
                    argument is BoundConditionalAddressExpression
                if hasAddress &&
                    !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                    argument != nil &&
                    RefCapabilities.IsReadOnlyStorage(argument) {
                    return false
                }
                if (!RefCapabilities.IsReadOnlyParameterKind(paramRefKind) || hasAddress) &&
                    ByRefStorageMatching.TryGetStorageType(argument, paramRefKind) is {} storageType {
                    if !TypeSymbol.ContainsTypeParameter(paramType) &&
                        ByRefStorageMatching.IsExactStorageMatch(storageType, paramType) == nil {
                        return false
                    }
                    continue
                }
                if !hasAddress && !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) {
                    return false
                }
                if hasAddress {
                    continue
                }
            } else if isByRefArgument {
                return false
            }
            if !IsCallableArgumentConvertible(
                argument,
                paramType,
                ce,
                i,
                if !parameters.IsDefaultOrEmpty { parameters[slot] } else { default(ParameterSymbol?) }
            ) {
                return false
            }
        }
        return true
    }

    /// Resolves a contextual delegate target for a deferred untyped arrow lambda from applicable
    /// source candidates, filtering by arity, type arguments, accessibility, and non-deferred
    /// arguments (#6283). Keeps in-scope enclosing type parameters and rejects only unresolved
    /// callee type parameters.
    internal func TryResolveDeferredLambdaTargetFromUserCandidates(
        candidates ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        explicitTypeArguments ImmutableArray[TypeSymbol],
        deferredArgumentIndex int32,
        lambdaArity int32,
        receiverPrepended bool,
        filterInaccessible bool,
        out target FunctionTypeSymbol?,
        out isExpressionTreeTarget bool,
        out inferReturnTypeFromBody bool,
        out hasApplicableCandidate bool
    ) bool -> TryResolveDeferredLambdaTargetFromUserCandidatesCore(
        candidates,
        arguments,
        ce,
        argumentNames,
        receiverType,
        explicitTypeArguments,
        deferredArgumentIndex,
        lambdaArity,
        receiverPrepended,
        filterInaccessible,
        skipContextualAsyncLambdaPlaceholderCheck: false,
        out target,
        out _,
        out isExpressionTreeTarget,
        out inferReturnTypeFromBody,
        out hasApplicableCandidate
    )

    internal func TryResolveDeferredLambdaTargetFromUserCandidatesCore(
        candidates ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        explicitTypeArguments ImmutableArray[TypeSymbol],
        deferredArgumentIndex int32,
        lambdaArity int32,
        receiverPrepended bool,
        filterInaccessible bool,
        skipContextualAsyncLambdaPlaceholderCheck bool,
        out target FunctionTypeSymbol?,
        out targetParameterRefKinds ImmutableArray[RefKind],
        out isExpressionTreeTarget bool,
        out inferReturnTypeFromBody bool,
        out hasApplicableCandidate bool,
        validateRecoveryUnresolvedTypeParameters bool = false,
        allowMixedInStorage bool = false,
        releasedRanking bool = false,
        tryDeclaringTier bool = false,
        declaringTiersFiltered bool = false
    ) bool {
        target = nil
        targetParameterRefKinds = default(ImmutableArray[RefKind])
        isExpressionTreeTarget = false
        inferReturnTypeFromBody = false
        hasApplicableCandidate = false
        if candidates.IsDefaultOrEmpty {
            return false
        }
        let tierCandidates = if tryDeclaringTier { List[FunctionSymbol]() } else { default(List[FunctionSymbol]?) }
        let effectiveArgIndex = if receiverPrepended { deferredArgumentIndex + 1 } else { deferredArgumentIndex }
        if !releasedRanking &&
            tierCandidates == nil &&
            candidates.Length > 1 &&
            !skipContextualAsyncLambdaPlaceholderCheck &&
            !validateRecoveryUnresolvedTypeParameters &&
            !allowMixedInStorage &&
            effectiveArgIndex < arguments.Length &&
            arguments[effectiveArgIndex] is BoundErrorExpression{Syntax: LambdaExpressionSyntax lambda} {
            let snapshot = CaptureNarrowingBindSnapshot()
            using let diagnostics = Diagnostics.BeginTransaction()
            try {
                if TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                    candidates,
                    arguments,
                    ce,
                    argumentNames,
                    receiverType,
                    explicitTypeArguments,
                    deferredArgumentIndex,
                    lambdaArity,
                    receiverPrepended,
                    filterInaccessible,
                    skipContextualAsyncLambdaPlaceholderCheck,
                    out var releasedTarget,
                    out var releasedRefKinds,
                    out var releasedTree,
                    out var releasedInferReturn,
                    out _,
                    releasedRanking: true
                ) &&
                    releasedTarget != nil &&
                    !releasedTree &&
                    !releasedInferReturn &&
                    (
                        releasedRefKinds.IsDefaultOrEmpty ||
                            releasedRefKinds.All((kind RefKind) -> kind == RefKind.None)
                    ) &&
                    conversions.IsLambdaApplicableToTarget(lambda, releasedTarget, releasedTarget) {
                    target = releasedTarget
                    targetParameterRefKinds = releasedRefKinds
                    hasApplicableCandidate = true
                    return true
                }
            } finally {
                RestoreNarrowingBindSnapshot(snapshot)
            }
        }
        let explicitTypeArgCount = ce.TypeArgumentList?.Arguments.Count ?? 0
        let argumentCount = arguments.Length
        let builder = ImmutableArray.CreateBuilder[BoundExpression](argumentCount)
        builder.AddRange(arguments)
        let receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = if receiverType != nil &&
            !receiverPrepended {
            TryBuildReceiverSubstitution(receiverType)
        } else {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        }
        let currentFunction = getCurrentFunction()
        let arityApplicable = if !releasedRanking && candidates.Length > 2 {
            candidates
                .Where((candidate FunctionSymbol) -> IsApplicableUserCallable(candidate, argumentCount, argumentNames))
                .ToImmutableArray()
        } else {
            candidates
        }
        let treePair = !releasedRanking &&
            !validateRecoveryUnresolvedTypeParameters &&
            arityApplicable.Length == 2 &&
            effectiveArgIndex < arguments.Length &&
            IsExpressionTreeOverloadPair(
                arityApplicable[0],
                arityApplicable[1],
                arguments[effectiveArgIndex],
                argumentNames,
                effectiveArgIndex
            )
        var disagreed = false
        for cand in candidates {
            if (filterInaccessible || tierCandidates != nil) &&
                !receiverPrepended &&
                cand.ReceiverType is StructSymbol declaringType &&
                !AccessibilityChecker.IsAccessible(cand.Accessibility, declaringType, currentFunction) {
                continue
            }
            if !IsApplicableUserCallable(cand, argumentCount, argumentNames) {
                continue
            }
            if !IsRefKindApplicable(cand, argumentCount, argumentNames, builder, ce, receiverPrepended) {
                continue
            }
            var methodSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if explicitTypeArgCount > 0 {
                if !cand.IsGeneric || cand.TypeParameters.Length != explicitTypeArgCount {
                    continue
                }
                if explicitTypeArguments.IsDefault || explicitTypeArguments.Length != explicitTypeArgCount {
                    continue
                }
                let explicitVector = BuildTypeArgumentVector(
                    cand.TypeParameters,
                    explicitTypeArguments,
                    (cand.ContainingType as InterfaceSymbol) ??
                        receiverType ??
                        cand.StaticOwnerType ??
                        cand.ReceiverType
                )
                var constraintsSatisfied = true
                for var i = 0; i < cand.TypeParameters.Length; i++ {
                    if TypeSymbol.IsByRefLike(explicitTypeArguments[i]) ||
                        !satisfiesConstraint(explicitTypeArguments[i], cand.TypeParameters[i], explicitVector) {
                        constraintsSatisfied = false
                        break
                    }
                }
                if !constraintsSatisfied {
                    continue
                }
                let map_ = Dictionary[TypeParameterSymbol, TypeSymbol](explicitTypeArgCount)
                for var i = 0; i < cand.TypeParameters.Length; i++ {
                    map_[cand.TypeParameters[i]] = explicitTypeArguments[i]
                }
                methodSubstitution = map_
            } else if cand.IsGeneric {
                if !TryInferCandidateSubstitutionCore(
                    cand,
                    builder,
                    argumentCount,
                    argumentNames,
                    receiverSubstitution,
                    requireAllBound: false,
                    out var partialInferred,
                    inferFromOutput: !treePair,
                    releasedRanking: releasedRanking
                ) {
                    continue
                }
                methodSubstitution = partialInferred
            }
            var combinedSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = methodSubstitution
            if receiverSubstitution != nil {
                let merged = if methodSubstitution != nil {
                    Dictionary[TypeParameterSymbol, TypeSymbol](methodSubstitution)
                } else {
                    Dictionary[TypeParameterSymbol, TypeSymbol]()
                }
                for pair in receiverSubstitution {
                    if !merged.ContainsKey(pair.Key) {
                        merged[pair.Key] = pair.Value
                    }
                }
                combinedSubstitution = merged
            }
            if cand.IsGeneric && explicitTypeArgCount == 0 {
                if validateRecoveryUnresolvedTypeParameters &&
                    !AreUnresolvedUserTypeParametersInferableFromDeferredLambdas(
                        cand,
                        argumentCount,
                        argumentNames,
                        builder,
                        combinedSubstitution
                    ) {
                    continue
                }
                if let subst = combinedSubstitution {
                    let allBound = !HasUnboundTypeParameter(cand.TypeParameters, subst)
                    if allBound || validateRecoveryUnresolvedTypeParameters {
                        var constraintsSatisfied = true
                        for tp in cand.TypeParameters {
                            if !subst.TryGetValue(tp, out var typeArg) {
                                continue
                            }
                            if MemberLookup.IsSymbolicInferenceConflict(typeArg) || TypeSymbol.IsByRefLike(typeArg) {
                                constraintsSatisfied = false
                                break
                            }
                            if !allBound &&
                                tp.ConstraintReferenceType is {} constraintRef &&
                                TypeSymbol.AnyTypeParameter(
                                    constraintRef,
                                    (p TypeParameterSymbol) -> cand.TypeParameters.Contains(p) && !subst.ContainsKey(p)
                                ) {
                                constraintsSatisfied = false
                                break
                            }
                            if !satisfiesConstraint(typeArg, tp, subst) {
                                constraintsSatisfied = false
                                break
                            }
                        }
                        if !constraintsSatisfied {
                            continue
                        }
                    }
                }
            }
            if !IsConvertibilityApplicable(
                cand,
                argumentCount,
                argumentNames,
                builder,
                combinedSubstitution,
                ce,
                receiverPrepended,
                skipContextualAsyncLambdaPlaceholderCheck: skipContextualAsyncLambdaPlaceholderCheck,
                deferExpressionTreeLambdas: treePair,
                allowMixedInStorage: allowMixedInStorage,
                verifyContextualLambdaBodies: tierCandidates != nil,
                checkDeclaringTierLambdas: tierCandidates != nil,
                releasedRanking: releasedRanking
            ) {
                continue
            }
            hasApplicableCandidate = true
            if tierCandidates != nil {
                tierCandidates.Add(cand)
                continue
            }
            let parameterOffset = if cand.ExplicitReceiverParameter == nil { 0 } else { 1 }
            let paramLen = cand.Parameters.Length - parameterOffset
            let slot = MapArgumentIndexToParameterSlot(
                cand,
                argumentNames,
                effectiveArgIndex,
                parameterOffset,
                paramLen
            )
            if slot < 0 || slot >= paramLen {
                continue
            }
            let isVariadic = paramLen > 0 && cand.Parameters[cand.Parameters.Length - 1].IsVariadic
            let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
            var rawParamType = cand.Parameters[slot + parameterOffset].Type
            if isVariadic && slot >= fixedParamCount {
                if VariadicCarriers.GetElementType(rawParamType) is {} elem && elem != TypeSymbol.Error {
                    rawParamType = elem
                } else {
                    continue
                }
            }
            let paramType = if combinedSubstitution != nil {
                substituteType(rawParamType, combinedSubstitution)
            } else {
                rawParamType
            }
            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out var fn) || fn == nil {
                continue
            }
            if fn.Arity != lambdaArity {
                continue
            }
            var hasUnresolvedInput = false
            for inputType in fn.ParameterTypes {
                if ContainsAnyTypeParameter(inputType, cand.TypeParameters) {
                    hasUnresolvedInput = true
                    break
                }
            }
            if hasUnresolvedInput {
                continue
            }
            let candInferReturn = ContainsAnyTypeParameter(fn.ReturnType, cand.TypeParameters)
            if releasedRanking &&
                candInferReturn &&
                MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _) {
                return false
            }
            let normalizedFn = if candInferReturn {
                FunctionTypeSymbol.Get(fn.ParameterTypes, default(ImmutableArray[bool]), TypeSymbol.Object)
            } else {
                fn
            }
            let delegateForRefKinds = if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                paramType,
                out var unwrappedTreeDelegate
            ) &&
                unwrappedTreeDelegate != nil {
                unwrappedTreeDelegate
            } else {
                paramType
            }
            let candRefKinds = ConversionClassifier.GetMethodGroupTargetRefKinds(delegateForRefKinds, fn.Arity, out _)
            isExpressionTreeTarget |= MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _)
            if target == nil {
                target = normalizedFn
                targetParameterRefKinds = candRefKinds
                inferReturnTypeFromBody = candInferReturn
            } else if inferReturnTypeFromBody != candInferReturn ||
                (!object.ReferenceEquals(target, normalizedFn) && !target.Equals(normalizedFn)) ||
                (
                    validateRecoveryUnresolvedTypeParameters &&
                        !RefCapabilities.DeclarationSlotRefKindsCompatible(targetParameterRefKinds, candRefKinds)
                ) {
                if (
                    treePair || (!releasedRanking && receiverType != nil && !skipContextualAsyncLambdaPlaceholderCheck)
                ) &&
                    target is {} previousTarget &&
                    previousTarget.ParameterTypes.SequenceEqual(normalizedFn.ParameterTypes) &&
                    RefCapabilities.DeclarationSlotRefKindsCompatible(targetParameterRefKinds, candRefKinds) {
                    // Supply only the common input types. Final resolution uses the natural return type.
                    target = FunctionTypeSymbol.Get(
                        previousTarget.ParameterTypes,
                        default(ImmutableArray[bool]),
                        TypeSymbol.Object
                    )
                    inferReturnTypeFromBody = true
                    continue
                }
                disagreed = true
                break
            }
        }
        if tierCandidates != nil {
            let reduced = tierCandidates
                .Where(
                    (candidate FunctionSymbol) -> !tierCandidates.Any(
                        (other FunctionSymbol) -> SourceOverloadOwnerHides(
                            GetSourceOverloadSlotOwner(other),
                            GetSourceOverloadSlotOwner(candidate)
                        )
                    )
                )
                .ToImmutableArray()
            return TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                reduced,
                arguments,
                ce,
                argumentNames,
                receiverType,
                explicitTypeArguments,
                deferredArgumentIndex,
                lambdaArity,
                receiverPrepended,
                filterInaccessible,
                skipContextualAsyncLambdaPlaceholderCheck,
                out target,
                out targetParameterRefKinds,
                out isExpressionTreeTarget,
                out inferReturnTypeFromBody,
                out hasApplicableCandidate,
                validateRecoveryUnresolvedTypeParameters,
                allowMixedInStorage,
                declaringTiersFiltered: true
            )
        }
        if (disagreed || target == nil) &&
            !releasedRanking &&
            !declaringTiersFiltered &&
            !receiverPrepended &&
            !candidates[0].IsExtension &&
            candidates.Length > 1 &&
            HaveCompetingSourceOwners(candidates.Select(GetSourceOverloadSlotOwner).ToArray()) {
            // Do not change main's contextual inputs when they already suffice.
            return TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                candidates,
                arguments,
                ce,
                argumentNames,
                receiverType,
                explicitTypeArguments,
                deferredArgumentIndex,
                lambdaArity,
                receiverPrepended,
                filterInaccessible,
                skipContextualAsyncLambdaPlaceholderCheck,
                out target,
                out targetParameterRefKinds,
                out isExpressionTreeTarget,
                out inferReturnTypeFromBody,
                out hasApplicableCandidate,
                validateRecoveryUnresolvedTypeParameters,
                allowMixedInStorage,
                tryDeclaringTier: true
            )
        }
        if disagreed {
            target = nil
            targetParameterRefKinds = default(ImmutableArray[RefKind])
            inferReturnTypeFromBody = false
            return false
        }
        return target != nil
    }

    internal func BindDeferredExpressionTreeArguments(
        candidates ImmutableArray[FunctionSymbol],
        arguments ImmutableArray[BoundExpression].Builder,
        call CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol? = nil
    ) {
        let bindNatural = bindLambdaInferringReturn
        if candidates.Length < 2 || call.TypeArgumentList != nil || bindNatural == nil {
            return
        }
        let pair = if candidates.Length == 2 {
            candidates
        } else {
            candidates
                .Where(
                    (candidate FunctionSymbol) -> IsApplicableUserCallable(candidate, arguments.Count, argumentNames)
                )
                .ToImmutableArray()
        }
        if pair.Length != 2 {
            return
        }
        // Resolve every contextual input against the same original argument vector.
        let originalArguments = arguments.ToImmutable()
        for var i = 0; i < arguments.Count; i++ {
            if !(arguments[i] is BoundErrorExpression{Syntax: LambdaExpressionSyntax lambda}) ||
                !IsExpressionTreeOverloadPair(pair[0], pair[1], arguments[i], argumentNames, i) {
                continue
            }
            let Resolve = func(
                input ImmutableArray[BoundExpression],
                out result FunctionTypeSymbol?,
                out applicable bool
            ) bool {
                return TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                    pair,
                    input,
                    call,
                    argumentNames,
                    receiverType,
                    default(ImmutableArray[TypeSymbol]),
                    i,
                    lambda.Parameters.Count,
                    receiverPrepended: false,
                    filterInaccessible: false,
                    skipContextualAsyncLambdaPlaceholderCheck: false,
                    out result,
                    out _,
                    out _,
                    out _,
                    out applicable
                )
            }
            var hasTarget = Resolve(originalArguments, out var target, out var hasApplicable)
            if !hasTarget && !hasApplicable {
                let declared = ByRefStorageMatching.WithDeclaredInStorage(originalArguments)
                if !declared.Equals(originalArguments) {
                    hasTarget = Resolve(declared, out target, out _)
                }
            }
            if hasTarget && target != nil {
                arguments[i] = bindNatural(lambda, target)
            }
        }
    }

    private func IsMethodGroupConvertibleToDelegate(argument BoundExpression, paramType TypeSymbol) bool {
        if !(argument is BoundMethodGroupExpression) && !(argument is BoundClrMethodGroupExpression) {
            return false
        }
        if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out var target) || target == nil {
            return false
        }
        let closedInputs = [target.ParameterTypes.Length]TypeSymbol
        for var i = 0; i < closedInputs.Length; i++ {
            if TypeSymbol.ContainsTypeParameter(target.ParameterTypes[i]) {
                return true
            }
            closedInputs[i] = target.ParameterTypes[i]
        }
        if argument is BoundClrMethodGroupExpression clrGroup {
            let targetParameterRefKinds = ConversionClassifier.GetMethodGroupTargetRefKinds(
                paramType,
                closedInputs.Length,
                out var targetReturnRefKind
            )
            if ResolveClrMethodGroupReturn(
                clrGroup,
                closedInputs,
                targetParameterRefKinds,
                allowVoid: target.ReturnType == TypeSymbol.Void,
                expectedReturnRefKind: targetReturnRefKind
            ) is {} selectedReturn {
                if target.ReturnType == TypeSymbol.Void || TypeSymbol.ContainsTypeParameter(target.ReturnType) {
                    return true
                }
                if targetReturnRefKind != RefKind.None {
                    return Binder.SameConstraintType(selectedReturn, target.ReturnType)
                }
                return ConversionClassifier.IsClrMethodGroupSlotConversionSafe(selectedReturn, target.ReturnType)
            }
            return false
        }
        let userGroup = cast[BoundMethodGroupExpression](argument)
        if ResolveUserMethodGroupReturn(userGroup, closedInputs) is {} userReturn {
            return target.ReturnType == TypeSymbol.Void ||
                TypeSymbol.ContainsTypeParameter(target.ReturnType) ||
                Conversion.Classify(userReturn, target.ReturnType).IsImplicit
        }
        if target.ReturnType == TypeSymbol.Void {
            for candidate in userGroup.Candidates {
                let candidateOwner = if userGroup.StaticOwnerType != nil &&
                    candidate.StaticOwnerType is StructSymbol declaredOwner {
                    TypeMemberModel.ResolveStaticMemberOwner(userGroup.StaticOwnerType, declaredOwner)
                } else {
                    default(StructSymbol?)
                }
                if ExpressionBinder.TryCloseMethodGroupCandidate(
                    candidate,
                    userGroup.Receiver,
                    candidateOwner,
                    closedInputs,
                    out var closedParameters,
                    out _,
                    out _
                ) {
                    var applicable = true
                    for var i = 0; i < closedInputs.Length; i++ {
                        if closedParameters[i] != closedInputs[i] &&
                            !Conversion.Classify(closedInputs[i], closedParameters[i]).IsImplicit {
                            applicable = false
                            break
                        }
                    }
                    if applicable {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func IsCallableArgumentConvertible(
        argument BoundExpression?,
        paramType TypeSymbol,
        ce CallExpressionSyntax,
        argumentIndex int32,
        parameter ParameterSymbol? = nil
    ) bool {
        if argument == nil {
            return true
        }
        let argType = argument.Type
        if argType == nil {
            return true
        }
        // Check deferred placeholders and untyped lambdas before error recovery (#6283).
        if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _) {
            return ExpressionBinder.CanDeferredBranchyArgumentConvertTo(argument, paramType, conversions)
        }
        let lambdaSyntax LambdaExpressionSyntax? = if argumentIndex < ce.Arguments.Count {
            GetLambdaArgumentSyntax(ce.Arguments[argumentIndex])
        } else {
            default(LambdaExpressionSyntax?)
        }
        if !IsLambdaReturnShapeCompatible(argument, paramType, lambdaSyntax) {
            return false
        }
        if lambdaSyntax != nil && argType == TypeSymbol.Error {
            return paramType is TypeParameterSymbol ||
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out _)
        }
        if argument is BoundDefaultExpression &&
            argType == TypeSymbol.Error &&
            argument.Syntax is DefaultExpressionSyntax{TypeClause: nil} {
            return true
        }
        if ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument) {
            return IsMethodGroupConvertibleToDelegate(argument, paramType)
        }
        if argType == TypeSymbol.Error {
            return true
        }
        if argument.Syntax is InterpolatedStringExpressionSyntax && isFormattableStringTargetType(paramType) {
            return true
        }
        if ConversionClassifier.AcceptsNilAnnotatedArgument(parameter, argType, paramType) {
            return true
        }
        let conversion = conversions.ClassifyArgumentConversion(argument, paramType)
        if conversion.Exists && (conversion.IsImplicit || conversion.IsIdentity) {
            return true
        }
        if ExpressionBinder.IsImplicitConstantNarrowingArgument(argument, paramType) {
            return true
        }
        if conversions.CanApplyUserDefinedImplicitArgumentConversion(argument, paramType) {
            return true
        }
        return ExpressionBinder.CanRebindUnifiedBranchyArgumentTo(argument, paramType, conversions)
    }

    internal func IsUserCallableApplicable(
        candidate FunctionSymbol,
        argumentCount int32,
        boundArguments ImmutableArray[BoundExpression]
    ) bool {
        let builder = ImmutableArray.CreateBuilder[BoundExpression](boundArguments.Length)
        builder.AddRange(boundArguments)
        return IsApplicableUserCallable(candidate, argumentCount, default(ImmutableArray[string])) &&
            IsRefKindApplicable(candidate, argumentCount, default(ImmutableArray[string]), builder, callSyntax: nil) &&
            IsConvertibilityApplicable(candidate, argumentCount, default(ImmutableArray[string]), builder)
    }

    internal func TryResolveLoopCallParameters(
        candidates ImmutableArray[FunctionSymbol],
        boundArguments ImmutableArray[BoundExpression],
        callSyntax CallExpressionSyntax?,
        receiverType TypeSymbol?,
        explicitTypeArguments ImmutableArray[TypeSymbol],
        out parameterTypes List[TypeSymbol]
    ) bool {
        parameterTypes = List[TypeSymbol]()
        if candidates.IsDefaultOrEmpty {
            return false
        }
        let argumentNames = default(ImmutableArray[string])
        let argumentCount = boundArguments.Length
        let explicitTypeArgCount = if explicitTypeArguments.IsDefault { 0 } else { explicitTypeArguments.Length }
        let substitutionCache = Dictionary[
            FunctionSymbol,
            (Ok bool, Substitution Dictionary[TypeParameterSymbol, TypeSymbol])
        ]()
        let receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = if receiverType != nil {
            TryBuildReceiverSubstitution(receiverType)
        } else {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        }
        let builder = ImmutableArray.CreateBuilder[BoundExpression](boundArguments.Length)
        builder.AddRange(boundArguments)
        let GetCandidateSubstitution = func(candidate FunctionSymbol) Dictionary[TypeParameterSymbol, TypeSymbol]? {
            var methodSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if !explicitTypeArguments.IsDefaultOrEmpty &&
                candidate.TypeParameters.Length == explicitTypeArguments.Length {
                methodSubstitution = Dictionary[TypeParameterSymbol, TypeSymbol](explicitTypeArguments.Length)
                for var i = 0; i < candidate.TypeParameters.Length; i++ {
                    methodSubstitution[candidate.TypeParameters[i]] = explicitTypeArguments[i]
                }
            } else if candidate.IsGeneric {
                if !GetCachedCandidateSubstitution(
                    candidate,
                    builder,
                    argumentCount,
                    argumentNames,
                    substitutionCache,
                    out var inferred
                ) {
                    return nil
                }
                for tp in candidate.TypeParameters {
                    if !inferred.TryGetValue(tp, out var bound) || MemberLookup.IsSymbolicInferenceConflict(bound) {
                        return nil
                    }
                }
                methodSubstitution = inferred
            }
            if receiverSubstitution == nil {
                return methodSubstitution
            }
            let combined = if methodSubstitution != nil {
                Dictionary[TypeParameterSymbol, TypeSymbol](methodSubstitution)
            } else {
                Dictionary[TypeParameterSymbol, TypeSymbol]()
            }
            for pair in receiverSubstitution {
                combined[pair.Key] = pair.Value
            }
            return combined
        }
        let applicable = ImmutableArray.CreateBuilder[FunctionSymbol]()
        for cand in candidates {
            if !IsApplicableUserCallable(cand, argumentCount, argumentNames) {
                continue
            }
            if !IsRefKindApplicable(cand, argumentCount, argumentNames, builder, callSyntax) {
                continue
            }
            if explicitTypeArgCount > 0 {
                if !cand.IsGeneric || cand.TypeParameters.Length != explicitTypeArgCount {
                    continue
                }
            } else if cand.IsGeneric {
                if GetCandidateSubstitution(cand) == nil {
                    continue
                }
            }
            let subst = GetCandidateSubstitution(cand)
            if cand.IsGeneric &&
                (
                    subst == nil ||
                        !cand.TypeParameters.All((tp TypeParameterSymbol) -> satisfiesConstraint(subst[tp], tp, subst))
                ) {
                continue
            }
            if !IsConvertibilityApplicable(cand, argumentCount, argumentNames, builder, subst, callSyntax) {
                continue
            }
            applicable.Add(cand)
        }
        if applicable.Count == 0 {
            return false
        }
        let selected FunctionSymbol? = if applicable.Count == 1 {
            applicable[0]
        } else {
            SelectBestUserOverloadCore(
                applicable.ToImmutable(),
                argumentCount,
                argumentNames,
                builder,
                callSyntax,
                out _,
                out _,
                explicitTypeArgCount,
                explicitTypeArguments,
                receiverType
            )
        }
        if selected == nil {
            return false
        }
        let finalSubstitution = GetCandidateSubstitution(selected)
        let parameterOffset = if selected.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let paramLen = selected.Parameters.Length - parameterOffset
        let isVariadic = paramLen > 0 && selected.Parameters[selected.Parameters.Length - 1].IsVariadic
        let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
        var variadicCarrierType TypeSymbol? = if isVariadic {
            selected.Parameters[selected.Parameters.Length - 1].Type
        } else {
            default(TypeSymbol?)
        }
        if variadicCarrierType != nil && finalSubstitution != nil {
            variadicCarrierType = GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .SubstituteType(variadicCarrierType, finalSubstitution)
        }
        if receiverType is InterfaceSymbol ifaceReceiver && variadicCarrierType != nil {
            variadicCarrierType = ifaceReceiver.SubstituteMemberType(variadicCarrierType)
        }
        let bindsCarrierInNormalForm = isVariadic &&
            argumentCount - fixedParamCount == 1 &&
            fixedParamCount < boundArguments.Length &&
            boundArguments[fixedParamCount] is {} passThroughArgument &&
            variadicCarrierType != nil &&
            IsVariadicCarrierPassThrough(conversions, passThroughArgument, variadicCarrierType)
        let variadicElementType TypeSymbol? = if isVariadic &&
            variadicCarrierType != nil &&
            VariadicCarriers.GetElementType(variadicCarrierType) is {} elem &&
            elem != TypeSymbol.Error {
            elem
        } else {
            default(TypeSymbol?)
        }
        for var i = 0; i < argumentCount; i++ {
            if isVariadic && i >= fixedParamCount {
                if bindsCarrierInNormalForm && variadicCarrierType != nil {
                    parameterTypes.Add(variadicCarrierType)
                } else if variadicElementType != nil {
                    parameterTypes.Add(variadicElementType)
                } else {
                    return false
                }
                continue
            }
            if i >= paramLen {
                return false
            }
            let param = selected.Parameters[i + parameterOffset]
            var paramType = if finalSubstitution != nil {
                GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteType(param.Type, finalSubstitution)
            } else {
                param.Type
            }
            if receiverType is InterfaceSymbol ifaceRecv {
                paramType = ifaceRecv.SubstituteMemberType(paramType)
            }
            parameterTypes.Add(
                if param.RefKind == RefKind.Ref || param.RefKind == RefKind.Out {
                    ByRefTypeSymbol.Get(paramType)
                } else {
                    paramType
                }
            )
        }
        return true
    }

    internal func RetrySingleUserCallArguments(
        candidate FunctionSymbol,
        arguments ImmutableArray[BoundExpression],
        call CallExpressionSyntax,
        names ImmutableArray[string],
        receiverType TypeSymbol? = nil,
        extensionReceiver BoundExpression? = nil
    ) ImmutableArray[BoundExpression] {
        if !candidate.IsGeneric ||
            call.TypeArgumentList != nil ||
            !arguments.Any(
                (argument BoundExpression) -> argument is BoundAddressOfExpression{DeclaredInStorage: != nil}
            ) {
            return arguments
        }
        let builder = if extensionReceiver != nil {
            ImmutableArray.Create(extensionReceiver).AddRange(arguments).ToBuilder()
        } else {
            arguments.ToBuilder()
        }
        var retryNames = names
        if extensionReceiver != nil && !names.IsDefault {
            let withReceiver = [names.Length + 1]string
            for var i = 0; i < names.Length; i++ {
                withReceiver[i + 1] = names[i]
            }
            retryNames = ImmutableArray.Create(withReceiver)
        }
        let _ = SelectBestUserOverloadCore(
            ImmutableArray.Create(candidate),
            builder.Count,
            retryNames,
            builder,
            call,
            out _,
            out _,
            receiverType: receiverType,
            receiverPrepended: extensionReceiver != nil
        )
        if extensionReceiver != nil {
            builder.RemoveAt(0)
        }
        return builder.ToImmutable()
    }

    private func SelectBestUserOverloadCore(
        candidates ImmutableArray[FunctionSymbol],
        argumentCount int32,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        callSyntax CallExpressionSyntax?,
        out ambiguous bool,
        out nullSafetyFailure NullSafetyArgumentMismatch?,
        explicitTypeArgCount int32 = 0,
        explicitTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        receiverType TypeSymbol? = nil,
        receiverPrepended bool = false,
        bindLambdasPerCandidate bool = true,
        requireApplicable bool = false,
        releasedRanking bool = false,
        useDeclaringTiers bool = true
    ) FunctionSymbol? {
        ambiguous = false
        nullSafetyFailure = nil
        // Issue #1632: the #1124 applicability filter and the Phase-2 scoring
        // below both infer a generic candidate's method-type-parameter
        // substitution from the SAME (candidate, boundArguments, argumentCount)
        // inputs. Memoize per candidate for this call so unification runs once
        // instead of twice per generic candidate.
        let substitutionCache = Dictionary[
            FunctionSymbol,
            (Ok bool, Substitution Dictionary[TypeParameterSymbol, TypeSymbol])
        ]()
        // Issue #3874: constructed receivers expose their definition's open
        // methods. Apply the receiver map during selection, not only after a
        // winner is chosen, and compose it with any method-level type arguments.
        let receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = if receiverType != nil &&
            !receiverPrepended {
            TryBuildReceiverSubstitution(receiverType)
        } else {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        }
        let GetCandidateSubstitution = func(candidate FunctionSymbol, useReleasedInference bool) Dictionary[
            TypeParameterSymbol,
            TypeSymbol
        ]? {
            var methodSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if !explicitTypeArguments.IsDefaultOrEmpty &&
                candidate.TypeParameters.Length == explicitTypeArguments.Length {
                methodSubstitution = candidate
                    .TypeParameters
                    .Select(
                        (parameter TypeParameterSymbol, index int32) -> (
                            parameter,
                            argument: explicitTypeArguments[index]
                        )
                    )
                    .ToDictionary(
                        (pair(parameter TypeParameterSymbol, argument TypeSymbol)) -> pair.Item1,
                        (pair(parameter TypeParameterSymbol, argument TypeSymbol)) -> pair.Item2
                    )
            } else if candidate.IsGeneric {
                var inferred Dictionary[TypeParameterSymbol, TypeSymbol]
                let inferredAll = if useReleasedInference == releasedRanking {
                    GetCachedCandidateSubstitution(
                        candidate,
                        boundArguments,
                        argumentCount,
                        argumentNames,
                        substitutionCache,
                        out inferred,
                        useReleasedInference
                    )
                } else {
                    TryInferCandidateSubstitution(candidate, boundArguments, argumentCount, argumentNames, out inferred)
                }
                if !inferredAll {
                    return nil
                }
                methodSubstitution = inferred
            }
            if receiverSubstitution == nil {
                return methodSubstitution
            }
            let combined = if methodSubstitution != nil {
                Dictionary[TypeParameterSymbol, TypeSymbol](methodSubstitution)
            } else {
                Dictionary[TypeParameterSymbol, TypeSymbol]()
            }
            for pair in receiverSubstitution {
                combined[pair.Key] = pair.Value
            }
            return combined
        }
        let IsApplicable = func(
            candidate FunctionSymbol,
            allowMixed bool,
            treePair bool,
            verifyBody bool = false
        ) bool {
            let substitution = GetCandidateSubstitution(candidate, false)
            return (
                !candidate.IsGeneric ||
                    (
                        substitution != nil &&
                            candidate.TypeParameters.All(
                                (tp TypeParameterSymbol) ->
                                substitution.TryGetValue(tp, out var typeArg) &&
                                    (!releasedRanking || !MemberLookup.IsSymbolicInferenceConflict(typeArg)) &&
                                    satisfiesConstraint(typeArg, tp, substitution)
                            )
                    )
            ) &&
                IsRefKindApplicable(
                    candidate,
                    argumentCount,
                    argumentNames,
                    boundArguments,
                    callSyntax,
                    receiverPrepended
                ) &&
                IsConvertibilityApplicable(
                    candidate,
                    argumentCount,
                    argumentNames,
                    boundArguments,
                    substitution,
                    callSyntax,
                    receiverPrepended,
                    compareExpressionTreeTargets: treePair,
                    allowMixedInStorage: allowMixed,
                    verifyContextualLambdaBodies: releasedRanking || verifyBody,
                    checkDeclaringTierLambdas: verifyBody
                )
        }
        let originalCandidates = candidates
        var candidates = candidates
        if useDeclaringTiers &&
            !releasedRanking &&
            !receiverPrepended &&
            candidates.Length > 1 &&
            !candidates[0].IsExtension &&
            candidates[0].Name != ".ctor" &&
            !candidates[0].Name.StartsWith("op_", StringComparison.Ordinal) {
            let owners = candidates.Select(GetSourceOverloadSlotOwner).ToArray()
            if HaveCompetingSourceOwners(owners) {
                let keep = ImmutableArray.CreateBuilder[FunctionSymbol](candidates.Length)
                let applies = [candidates.Length]bool
                let treePair = HasExpressionTreeOverloadPair(
                    candidates.ToList(),
                    boundArguments,
                    argumentCount,
                    argumentNames
                )
                let snapshot = CaptureNarrowingBindSnapshot()
                for var i = 0; i < candidates.Length; i++ {
                    let candidate = candidates[i]
                    using let diagnostics = Diagnostics.BeginTransaction()
                    try {
                        applies[i] = (
                            !(candidate.ContainingType is StructSymbol declaring) ||
                                AccessibilityChecker.IsAccessible(
                                    candidate.Accessibility,
                                    declaring,
                                    getCurrentFunction()
                                )
                        ) &&
                            IsApplicableUserCallable(candidate, argumentCount, argumentNames) &&
                            HasMatchingExpressionTreeArity(candidate, argumentNames, boundArguments) &&
                            IsApplicable(candidate, false, treePair, true)
                    } finally {
                        RestoreNarrowingBindSnapshot(snapshot)
                    }
                }
                for var i = 0; i < candidates.Length; i++ {
                    var hidden = false
                    for var j = 0; j < candidates.Length; j++ {
                        if applies[j] &&
                            (
                                SourceOverloadOwnerHides(owners[j], owners[i]) ||
                                    (!applies[i] && SourceOverloadOwnerHides(owners[i], owners[j]))
                            ) {
                            hidden = true
                            break
                        }
                    }
                    if !hidden {
                        keep.Add(candidates[i])
                    }
                }
                candidates = keep.ToImmutable()
            }
        }
        // Stage A uses the source selection policy before #6752 (8e702ff9).
        if !releasedRanking && bindLambdasPerCandidate && !requireApplicable && originalCandidates.Length > 1 {
            let snapshot = CaptureNarrowingBindSnapshot()
            using let diagnostics = Diagnostics.BeginTransaction()
            try {
                let released = SelectBestUserOverloadCore(
                    originalCandidates,
                    argumentCount,
                    argumentNames,
                    boundArguments.ToImmutable().ToBuilder(),
                    callSyntax,
                    out _,
                    out _,
                    explicitTypeArgCount,
                    explicitTypeArguments,
                    receiverType,
                    receiverPrepended,
                    bindLambdasPerCandidate: false,
                    releasedRanking: true
                )
                if released != nil && candidates.Contains(released) {
                    return released
                }
                let survivingOwner = if candidates.Length == 1 {
                    GetSourceOverloadSlotOwner(candidates[0])
                } else {
                    nil
                }
                let hasTierPeers = candidates.Length > 1 ||
                    survivingOwner != nil &&
                    originalCandidates.Any(
                        peer -> !object.ReferenceEquals(peer, candidates[0]) &&
                            IsApplicableUserCallable(peer, argumentCount, argumentNames) &&
                            DeclarationBinder.TypeSignaturesEquivalent(GetSourceOverloadSlotOwner(peer), survivingOwner)
                    )
                if hasTierPeers && candidates.Length != originalCandidates.Length {
                    // This pass changes the tier, not the ranking among its members.
                    let compatible = SelectBestUserOverloadCore(
                        originalCandidates,
                        argumentCount,
                        argumentNames,
                        boundArguments.ToImmutable().ToBuilder(),
                        callSyntax,
                        out var compatibleAmbiguity,
                        out _,
                        explicitTypeArgCount,
                        explicitTypeArguments,
                        receiverType,
                        receiverPrepended,
                        useDeclaringTiers: false
                    )
                    if compatible != nil && candidates.Contains(compatible) {
                        return compatible
                    }
                    if compatibleAmbiguity {
                        ambiguous = true
                        return nil
                    }
                }
            } finally {
                RestoreNarrowingBindSnapshot(snapshot)
            }
        }
        // The historical selector can return a diagnostic candidate after all
        // its candidates fail applicability. It must not bypass today's checks.
        let CanCommit = (candidate FunctionSymbol) -> !releasedRanking ||
            (
                (explicitTypeArgCount == 0 || candidate.TypeParameters.Length == explicitTypeArgCount) &&
                    CanPackReleasedConstructorArguments(candidate, argumentCount, argumentNames) &&
                    HasMatchingExpressionTreeArity(candidate, argumentNames, boundArguments) &&
                    IsApplicable(candidate, false, false)
            )
        // Phase 1: applicability.
        var applicable = List[FunctionSymbol]()
        for cand in candidates {
            if IsApplicableUserCallable(cand, argumentCount, argumentNames) &&
                (releasedRanking || HasMatchingExpressionTreeArity(cand, argumentNames, boundArguments)) {
                applicable.Add(cand)
            }
        }
        let hasDeclaredAlternative = boundArguments.Any(
            (argument BoundExpression) -> argument is BoundAddressOfExpression{DeclaredInStorage: != nil}
        )
        if !releasedRanking && (requireApplicable || hasDeclaredAlternative) {
            let treePair = HasExpressionTreeOverloadPair(applicable, boundArguments, argumentCount, argumentNames)
            if requireApplicable {
                applicable = applicable
                    .Where((candidate FunctionSymbol) -> IsApplicable(candidate, false, treePair))
                    .ToList()
            } else if !applicable.Any((candidate FunctionSymbol) -> IsApplicable(candidate, false, treePair)) {
                let declared = ByRefStorageMatching.WithDeclaredInStorage(boundArguments.ToImmutable())
                let retry = SelectBestUserOverloadCore(
                    candidates,
                    argumentCount,
                    argumentNames,
                    declared.ToBuilder(),
                    callSyntax,
                    out _,
                    out _,
                    explicitTypeArgCount,
                    explicitTypeArguments,
                    receiverType,
                    receiverPrepended,
                    bindLambdasPerCandidate,
                    requireApplicable: true
                )
                if retry != nil {
                    for var i = 0; i < declared.Length; i++ {
                        boundArguments[i] = declared[i]
                    }
                    return retry
                }
                if boundArguments.Count(
                    (argument BoundExpression) ->
                    argument is BoundAddressOfExpression{DeclaredInStorage: != nil}
                ) > 1 {
                    let mixed = applicable
                        .Where(
                            (candidate FunctionSymbol) -> !candidate.IsGeneric &&
                                IsApplicable(candidate, true, treePair)
                        )
                        .ToList()
                    if mixed.Count == 1 {
                        return mixed[0]
                    }
                }
            }
        }
        // Issue #4740: argument ref-kind (`ref`, `out`, `in`, vs by-value) is a
        // Phase-1 applicability requirement (C# §12.6.4.2). A `ref` or `out`
        // parameter is never applicable to a by-value argument, and a by-value
        // parameter is never applicable to a `ref`/`out`/`in` argument.
        if applicable.Count > 1 {
            let refApplicable = List[FunctionSymbol](applicable.Count)
            for cand in applicable {
                if IsRefKindApplicable(
                    cand,
                    argumentCount,
                    argumentNames,
                    boundArguments,
                    callSyntax,
                    receiverPrepended
                ) {
                    refApplicable.Add(cand)
                }
            }
            applicable = refApplicable
        }
        // Issue #1124: a generic candidate whose method type parameters cannot be
        // determined for the call is not applicable (C# §11.6.4.2 "if type
        // inference fails, the method is not a candidate"). Without an explicit
        // type-argument list this means every type parameter must be inferable
        // from the argument types; with an explicit list it means the candidate
        // must be generic of matching arity (a non-generic overload cannot accept
        // type arguments). Dropping such candidates here prevents a uninferable
        // generic overload from tying with — and thus being reported ambiguous
        // (GS0160) against — an otherwise-unique non-generic best match.
        if applicable.Count > 1 {
            let filtered = List[FunctionSymbol](applicable.Count)
            for cand in applicable {
                if explicitTypeArgCount > 0 {
                    if cand.IsGeneric && cand.TypeParameters.Length == explicitTypeArgCount {
                        filtered.Add(cand)
                    }
                } else if cand.IsGeneric {
                    if GetCachedCandidateSubstitution(
                        cand,
                        boundArguments,
                        argumentCount,
                        argumentNames,
                        substitutionCache,
                        out _,
                        releasedRanking
                    ) {
                        filtered.Add(cand)
                    }
                } else {
                    filtered.Add(cand)
                }
            }
            // Only adopt the filtered set when it leaves at least one candidate;
            // an empty result means the call shape is genuinely unsatisfiable and
            // the pre-existing diagnostics on the unfiltered set are preferable.
            if filtered.Count > 0 {
                applicable = filtered
            }
        }
        if applicable.Count > 1 {
            let constrained = List[FunctionSymbol](applicable.Count)
            for cand in applicable {
                if !cand.IsGeneric ||
                    (
                        GetCandidateSubstitution(cand, releasedRanking) is {} substitution &&
                            cand.TypeParameters.All(
                                (tp TypeParameterSymbol) -> satisfiesConstraint(substitution[tp], tp, substitution)
                            )
                    ) {
                    constrained.Add(cand)
                }
            }
            if constrained.Count > 0 {
                applicable = constrained
            }
        }
        // Issue #1154: arity/name applicability (Phase 1) does not check whether
        // each argument is type-convertible to the corresponding parameter. Per
        // C# §11.6.4.2 a candidate is NOT applicable when any argument has no
        // implicit conversion to its parameter type. Without this filter a
        // wholly-inapplicable overload (e.g. F(string) for a []uint8 argument)
        // can tie — and thus be reported ambiguous (GS0160) — with the unique
        // genuinely-applicable overload that merely needs an implicit
        // nullable/reference widening (e.g. []uint8 -> []?uint8). Drop such
        // non-convertible candidates here, conservatively (see skips below), so
        // the unique applicable overload is selected without a spurious GS0160.
        var retryReleasedQuotations = false
        if applicable.Count > 1 {
            let convertible = List[FunctionSymbol](applicable.Count)
            let treePair = HasExpressionTreeOverloadPair(
                applicable,
                boundArguments,
                argumentCount,
                argumentNames,
                requireContextualLambda: releasedRanking
            )
            var rejectedReleasedQuote = false
            let onRejectedReleasedQuote = if releasedRanking && treePair {
                () -> {
                    rejectedReleasedQuote = true
                }
            } else {
                default(Action?)
            }
            for cand in applicable {
                if IsConvertibilityApplicable(
                    cand,
                    argumentCount,
                    argumentNames,
                    boundArguments,
                    GetCandidateSubstitution(cand, releasedRanking),
                    callSyntax,
                    receiverPrepended,
                    compareExpressionTreeTargets: !releasedRanking && treePair,
                    releasedRanking: releasedRanking,
                    onRejectedReleasedQuote: onRejectedReleasedQuote
                ) {
                    convertible.Add(cand)
                }
            }
            retryReleasedQuotations = convertible.Count == 0 && rejectedReleasedQuote
            // Mirror the #1124 pattern: only adopt the narrowed set when it
            // leaves at least one candidate. An empty result means the call is
            // genuinely unsatisfiable; keep the prior list so the pre-existing
            // diagnostics (no-applicable-overload / ambiguity) are preserved.
            if convertible.Count > 0 {
                applicable = convertible
            } else {
                // Issue #1552: every arity-applicable candidate was filtered
                // out. When the reason is the Kotlin-model null-safety gate — a
                // nullable REFERENCE argument `S?` reaching a non-nullable,
                // non-`object` reference parameter — surface the SAME GS0154
                // the single-candidate path emits, rather than falling through
                // to a spurious GS0160 ambiguity or a generic
                // no-applicable-overload. This preserves null safety: the user
                // is prompted to write `!!` (or narrow) exactly as the
                // single-overload call already requires.
                nullSafetyFailure = TryFindNullSafetyArgumentMismatch(applicable, argumentCount, boundArguments)
                if nullSafetyFailure != nil {
                    return nil
                }
                // Review finding (#3988, Copilot on PR #3999): the gate above
                // now declines when the argument's NON-nullable form would not
                // reach the parameter either, because GS0154 must not prescribe
                // `!!` where `!!` cannot help. Declining alone is not enough:
                // this branch keeps the arity set precisely so the "pre-existing
                // diagnostics" survive, and for a wholly non-convertible set
                // those two candidates then TIE in the betterness ranking and
                // the call is reported GS0160 — "ambiguous … disambiguate with
                // explicit types" — which is not merely mis-framed but FALSE:
                // there is no choice to disambiguate, and no explicit type makes
                // one applicable. Measured on this branch before the fix below,
                // `func f(ch chan[string])` / `func f(xs []string)` called with a
                // `chan[T]?` reported exactly that.
                //
                // When a nullable-REFERENCE argument reaches no candidate in
                // either form, the truthful answer is the one this method's own
                // caller already emits for an empty set: GS0267, no overload is
                // applicable. Narrowly clearing the set for that case routes it
                // there. The general wholly-unsatisfiable set is untouched and
                // still reports GS0160 as before.
                if HasUnsatisfiableNullableReferenceArgument(applicable, argumentCount, boundArguments) ||
                    boundArguments.Any(
                        (argument BoundExpression) -> argument != nil &&
                            (
                                ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _) ||
                                    ExpressionBinder.TryGetUnifiedBranchySyntax(argument, out _)
                            )
                    ) {
                    applicable = List[FunctionSymbol]()
                }
            }
        }
        if applicable.Count == 0 {
            return nil
        }
        if applicable.Count == 1 {
            return if CanCommit(applicable[0]) { applicable[0] } else { nil }
        }
        // Phase 2 (issue #1631): rank by C# §7.5.3.2 "better function member"
        // pairwise domination over per-argument conversion kind, reusing the
        // SAME ClrOverloadResolution.ImplicitConversionKind ranking (and numeric "better conversion
        // target" tie-break) the CLR-reflection resolver
        // (ClrOverloadResolution.RankApplicable/CompareConversions) uses for
        // imported-method overloads. This replaces the previous ad-hoc linear
        // score, under which any two candidates that both needed an implicit
        // conversion tied at score 0 (e.g. F(int64) / F(float64) called with an
        // int32 constant) and reported a spurious GS0160 — even though one
        // conversion is strictly "better" per C#. Only after the per-argument
        // pairwise pass survivors are narrowed do the arity tie-breakers
        // (fewest defaulted parameters, then non-variadic, then non-generic)
        // run, matching the CLR path's phase ordering.
        let data = List[UserCandidateRankData](applicable.Count)
        let inferredLambdaTypesByCandidate = Dictionary[FunctionSymbol, Dictionary[int32, TypeSymbol]]()
        let lambdaFailedCandidates = HashSet[FunctionSymbol]()
        for cand in applicable {
            let parameterOffset = if cand.ExplicitReceiverParameter == nil { 0 } else { 1 }
            let paramLen = cand.Parameters.Length - parameterOffset
            let isVariadic = paramLen > 0 && cand.Parameters[cand.Parameters.Length - 1].IsVariadic
            let paramCountForScore = if isVariadic { paramLen - 1 } else { paramLen }
            var defaultsUsed = paramCountForScore - argumentCount
            if HasNamedArguments(argumentNames) {
                defaultsUsed = paramCountForScore
                for var i = 0; i < argumentCount && i < boundArguments.Count; i++ {
                    let slot = MapArgumentIndexToParameterSlot(cand, argumentNames, i, parameterOffset, paramLen)
                    if slot >= 0 && slot < paramCountForScore {
                        defaultsUsed--
                    }
                }
            }
            if defaultsUsed < 0 {
                defaultsUsed = 0
            }
            // Close both receiver- and method-level type parameters before
            // classifying conversions and comparing their target types.
            let candSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = GetCandidateSubstitution(
                cand,
                releasedRanking
            )
            // Classify each supplied argument's conversion to its ACTUAL
            // target slot. Issue #1628: boundArguments[i] is source order,
            // not parameter order — under named arguments the source-order
            // index does not necessarily line up with the parameter it binds
            // to (e.g. a named arg reorders a permutation-overload's
            // parameters). Map each argument to its real slot before
            // classifying, so a named call still ranks against the correct
            // parameter type.
            let kinds = [boundArguments.Count]ClrOverloadResolution.ImplicitConversionKind
            let paramTypes = [boundArguments.Count]TypeSymbol
            let openParamTypes = [boundArguments.Count]TypeSymbol
            let isTailSlot = [boundArguments.Count]bool
            var elementType TypeSymbol? = if isVariadic &&
                VariadicCarriers.GetElementType(
                    cand.Parameters[cand.Parameters.Length - 1].Type
                ) is {} variadicElement &&
                variadicElement != TypeSymbol.Error {
                variadicElement
            } else {
                default(TypeSymbol?)
            }
            // Issue #3880: the EXPANDED-form element type needs closing for the
            // same reason #3964 closed the carrier one line further down.
            // Ranking `Elem[T](values ...T)` against `Elem(values ...object)`
            // for `Elem("a", "b")` compared `string` to the OPEN `T` (which
            // erases to object) and to `object`, landed both candidates on the
            // same conversion kind, and let the later non-generic-over-generic
            // tie-break hand the call to the `object` overload — where C#
            // infers `T = string`, sees an identity, and picks the generic one.
            // Closing the element type is enough on its own: the per-argument
            // kind comparison in CompareUserConversions runs before ParamTypes
            // is ever consulted, so an expanded tail slot can misrank without
            // the reference "better conversion target" tie-break participating.
            if elementType != nil && candSubstitution != nil {
                elementType = SubstituteSourceRankingType(elementType, candSubstitution, releasedRanking)
            }
            // Issue #3880: a single trailing argument that already IS the
            // variadic carrier (`F(existingArray)` against `F(xs ...string)`)
            // binds the candidate in NORMAL form, not expanded form — the same
            // pass-through the applicability filter recognises via
            // IsVariadicCarrierPassThrough. Ranking used to classify it as an
            // expanded tail slot against the ELEMENT type, which both mis-rates
            // the conversion (`[]string -> string`) and leaves ParamTypes[i]
            // null, so the Reference "better conversion target" tie-break could
            // not run and two variadic siblings
            // (`F(xs ...string)` / `F(refs IReadOnlyList[string]?, xs ...string)`)
            // tied and reported a spurious GS0160 where C# picks the first.
            // The carrier must be CLOSED before it is compared to the argument.
            // A generic variadic candidate (`func Take[T](values ...T)`) whose
            // inference already ran declares the carrier as the open `[]T`;
            // ranking `[]string` against `[]T` classifies an identity as a
            // reference conversion and hands the call to a fixed
            // `IEnumerable[string]` sibling that C# does not choose. The
            // non-tail slots below already substitute through candSubstitution
            // for exactly this reason.
            var variadicCarrierType TypeSymbol? = if isVariadic {
                cand.Parameters[cand.Parameters.Length - 1].Type
            } else {
                default(TypeSymbol?)
            }
            if variadicCarrierType != nil && candSubstitution != nil {
                variadicCarrierType = SubstituteSourceRankingType(
                    variadicCarrierType,
                    candSubstitution,
                    releasedRanking
                )
            }
            let singleVariadicArgument = if isVariadic {
                GetSingleVariadicArgumentIndex(cand, argumentNames, Math.Min(argumentCount, boundArguments.Count))
            } else {
                -1
            }
            let bindsCarrierInNormalForm = singleVariadicArgument >= 0 &&
                boundArguments[singleVariadicArgument] is {} carrierPassThroughArgument &&
                variadicCarrierType != nil &&
                IsVariadicCarrierPassThrough(conversions, carrierPassThroughArgument, variadicCarrierType)
            for var i = 0; i < boundArguments.Count; i++ {
                let slot = MapArgumentIndexToParameterSlot(cand, argumentNames, i, parameterOffset, paramLen)
                if slot < 0 {
                    // Unmapped (shouldn't happen for an applicable candidate) —
                    // neutral: contributes no per-argument preference.
                    kinds[i] = ClrOverloadResolution.ImplicitConversionKind.Identity
                    continue
                }
                if slot >= paramCountForScore {
                    // Issue #1631 (B1): variadic params-array tail argument.
                    // Classify against the params ELEMENT type (so a genuine
                    // widening in the tail is still visible) but flag the
                    // slot as expanded-form. IsUserCandidateAtLeastAsGoodAs
                    // below ranks an expanded-form slot strictly worse than a
                    // normal-form slot on the SAME argument regardless of
                    // conversion kind — C#'s "non-expanded form is preferred
                    // over expanded form" rule (§7.5.3.2) — so a variadic
                    // sibling can never dominate an applicable non-variadic
                    // one purely because its tail was compared favourably.
                    // Between two variadic candidates (both expanded), the
                    // element-type kind still decides genuine betterness.
                    let tailArgType = boundArguments[i]?.Type
                    if bindsCarrierInNormalForm {
                        // Normal form (issue #3880): rank against the carrier
                        // itself, in a normal-form slot, so an exact `[]string`
                        // beats a sibling's `IReadOnlyList[string]?` widening.
                        let normalFormCarrier = Invariant.Required(
                            variadicCarrierType,
                            "a carrier pass-through candidate has a variadic carrier parameter",
                            expression: "variadicCarrierType"
                        )
                        paramTypes[i] = normalFormCarrier
                        openParamTypes[i] = cand.Parameters[cand.Parameters.Length - 1].Type
                        kinds[i] = ClassifyUserArgumentConversionKind(tailArgType, normalFormCarrier)
                        continue
                    }
                    isTailSlot[i] = true
                    // Record the (closed) element type as this slot's ranking
                    // target. It was left null, which made CompareUserConversions
                    // unreachable-by-assumption for expanded slots: its
                    // NumericWidening arm dereferences BOTH parameter types, and
                    // its Reference / UserDefinedImplicit arms silently tie when
                    // either is null. Two variadic candidates whose tails
                    // classify identically therefore either crashed (numeric) or
                    // lost their "better conversion target" tie-break (reference).
                    // `G(anchor int64, values ...int64)` vs
                    // `G(anchor int64, values ...float64)` called with an int32
                    // tail crashed with GS9998 on this path before this line
                    // existed — closing the element type above widens the set of
                    // pairs that reach it, so it has to be populated here.
                    if elementType == nil {
                        // No element type to rank against: stay Identity and
                        // leave the slot's target unset. Identity never reaches
                        // an arm of CompareUserConversions that reads it.
                        kinds[i] = ClrOverloadResolution.ImplicitConversionKind.Identity
                        continue
                    }
                    paramTypes[i] = elementType
                    openParamTypes[i] = VariadicCarriers.GetElementType(
                        cand.Parameters[cand.Parameters.Length - 1].Type
                    ) ??
                        elementType
                    kinds[i] = ClassifyUserArgumentConversionKind(tailArgType, elementType)
                    continue
                }
                let openParamType = cand.Parameters[slot + parameterOffset].Type
                openParamTypes[i] = openParamType
                var paramType = openParamType
                if candSubstitution != nil {
                    paramType = SubstituteSourceRankingType(
                        paramType,
                        candSubstitution,
                        releasedRanking,
                        boundArguments[i]?.Type
                    )
                }
                paramTypes[i] = paramType
                var lambdaBodyFails = false
                let inferredLambdaType = if bindLambdasPerCandidate {
                    InferDeferredLambdaArgumentType(boundArguments[i], paramType, out lambdaBodyFails)
                } else {
                    nil
                }
                if lambdaBodyFails {
                    lambdaFailedCandidates.Add(cand)
                }
                if inferredLambdaType != nil {
                    if !inferredLambdaTypesByCandidate.TryGetValue(cand, out var candidateInferred) {
                        candidateInferred = Dictionary[int32, TypeSymbol]()
                        inferredLambdaTypesByCandidate[cand] = candidateInferred
                    }
                    candidateInferred[i] = inferredLambdaType
                }
                let argType = inferredLambdaType ?? boundArguments[i]?.Type
                // Issue #4422: a by-reference slot ranks on its storage type:
                // an exact match beats one that differs only in reference
                // nullability, as in C#.
                if cand.Parameters[slot + parameterOffset].RefKind != RefKind.None &&
                    (
                        !RefCapabilities.IsReadOnlyParameterKind(cand.Parameters[slot + parameterOffset].RefKind) ||
                            boundArguments[i]?.Type is ByRefTypeSymbol
                    ) &&
                    ByRefStorageMatching.TryGetStorageType(
                        boundArguments[i],
                        cand.Parameters[slot + parameterOffset].RefKind
                    ) is {} byRefStorage &&
                    !TypeSymbol.ContainsTypeParameter(paramType) {
                    let exact = ByRefStorageMatching.IsExactStorageMatch(byRefStorage, paramType)
                    kinds[i] = if exact == true {
                        ClrOverloadResolution.ImplicitConversionKind.Identity
                    } else {
                        (
                            if exact == false {
                                ClrOverloadResolution.ImplicitConversionKind.Reference
                            } else {
                                ClrOverloadResolution.ImplicitConversionKind.DelegateReturnCovariance
                            }
                        )
                    }
                    continue
                }
                // Issue #1531 control: a value-returning delegate/method-group
                // argument that maps onto a `(...)->void` delegate parameter
                // discards its result. Classify it as C#'s worst-ranked
                // "lambda to void delegate" conversion so a sibling
                // `(...)->TResult` overload (whose delegate return closes to
                // the argument's actual return type) is preferred — matching
                // C#'s "better conversion from a method group" rule — instead
                // of tying and reporting a spurious GS0160.
                // An async lambda's Task/ValueTask wrapper is supplied by its
                // candidate target, so equal awaited result shapes rank equally.
                let lambdaSyntax = if GetCallArgumentSyntax(callSyntax, i, receiverPrepended) is {} callArgSyntax {
                    GetLambdaArgumentSyntax(callArgSyntax)
                } else {
                    default(LambdaExpressionSyntax?)
                }
                kinds[i] = if lambdaSyntax?.IsAsync == true && HasSameAsyncLambdaResultShape(argType, paramType) {
                    ClrOverloadResolution.ImplicitConversionKind.Identity
                } else {
                    (
                        if IsValueReturnDiscardedToVoidDelegate(argType, paramType, candSubstitution) {
                            ClrOverloadResolution.ImplicitConversionKind.LambdaToVoidDelegate
                        } else {
                            ClassifyUserArgumentConversionKind(argType, paramType)
                        }
                    )
                }
            }
            data.Add(
                UserCandidateRankData(
                    cand,
                    kinds,
                    paramTypes,
                    openParamTypes,
                    isTailSlot,
                    defaultsUsed,
                    isVariadic,
                    isExpanded: isVariadic && !bindsCarrierInNormalForm
                )
            )
        }
        // Issue #6748: a candidate whose delegate a lambda argument does not convert to is not applicable. When no
        // candidate remains, rank them as before per-candidate binding, so the call reports its usual error. The
        // lambda's argument type is the function type that every remaining candidate infers.
        let lambdaApplicableCount = data.Count(
            (rank UserCandidateRankData) -> !lambdaFailedCandidates.Contains(rank.Candidate)
        )
        if lambdaApplicableCount == 0 && lambdaFailedCandidates.Count > 0 {
            return SelectBestUserOverloadCore(
                candidates,
                argumentCount,
                argumentNames,
                boundArguments,
                callSyntax,
                out ambiguous,
                out nullSafetyFailure,
                explicitTypeArgCount,
                explicitTypeArguments,
                receiverType,
                receiverPrepended,
                bindLambdasPerCandidate: false,
                useDeclaringTiers: useDeclaringTiers
            )
        }
        if lambdaApplicableCount > 0 {
            data.RemoveAll((rank UserCandidateRankData) -> lambdaFailedCandidates.Contains(rank.Candidate))
        }
        // C# §12.6.4.1 ("Best function member"): a candidate `w` is the unique
        // winner iff `w` is strictly better than EVERY other applicable candidate
        // `o` in `data` (Condorcet winner). This handles pairwise conversion
        // domination, the exact .NET 11 `csc` / C# §12.6.4.3 tie-break matrix,
        // task-shaped lambda delegates (#2172), and omitted-`in` by-value
        // preference (#4421) uniformly, while ensuring non-transitive tie-break
        // cycles `{A > B > C > A}` never eliminate tied candidates and falsely
        // promote an incomparable bystander `D` (#6388, #6466).
        let anonymousFunctionArgs = [boundArguments.Count]bool
        for var i = 0; i < boundArguments.Count; i++ {
            anonymousFunctionArgs[i] = !releasedRanking &&
                ExpressionBinder.IsAnonymousFunctionArgument(boundArguments[i])
        }
        // Better conversion from a lambda is pairwise (C# §12.6.4.5): each pair compares with the function type the
        // lambda infers against both candidates, which agree exactly when their delegate parameters do.
        let PairArgTypes = func(w UserCandidateRankData, o UserCandidateRankData) []TypeSymbol? {
            let types = [boundArguments.Count]TypeSymbol?
            for var i = 0; i < boundArguments.Count; i++ {
                types[i] = boundArguments[i]?.Type
            }
            let wInferred = inferredLambdaTypesByCandidate.GetValueOrDefault(w.Candidate)
            let oInferred = inferredLambdaTypesByCandidate.GetValueOrDefault(o.Candidate)
            for var i = 0; i < boundArguments.Count; i++ {
                let wType = if wInferred != nil { wInferred.GetValueOrDefault(i) } else { nil }
                let oType = if oInferred != nil { oInferred.GetValueOrDefault(i) } else { nil }
                if wType != nil || oType != nil {
                    types[i] = if wType != nil && wType.Equals(oType) { wType } else { nil }
                }
            }
            return types
        }
        let IsBetterCandidate = func(w UserCandidateRankData, o UserCandidateRankData) bool {
            let argTypes = PairArgTypes(w, o)
            if IsUserCandidateAtLeastAsGoodAs(w, o, argTypes, anonymousFunctionArgs, releasedRanking) {
                return true
            }
            if !AreUserCandidateConversionsTied(w, o, argTypes, anonymousFunctionArgs, releasedRanking) {
                return false
            }
            let tieCmp = CompareTiedUserCandidates(w, o, releasedRanking)
            if tieCmp != 0 {
                return tieCmp > 0
            }
            let wBetterTask = IsBetterTaskShapedDelegateForTaskLambda(w, o, boundArguments)
            let oBetterTask = IsBetterTaskShapedDelegateForTaskLambda(o, w, boundArguments)
            if wBetterTask != oBetterTask {
                return wBetterTask
            }
            return IsBetterOmittedInPassingMode(w, o, argumentNames, boundArguments) &&
                !IsBetterOmittedInPassingMode(o, w, argumentNames, boundArguments)
        }
        for w in data {
            var beatsAll = true
            for o in data {
                if object.ReferenceEquals(w.Candidate, o.Candidate) {
                    continue
                }
                if !IsBetterCandidate(w, o) {
                    beatsAll = false
                    break
                }
            }
            if beatsAll {
                return if CanCommit(w.Candidate) { w.Candidate } else { nil }
            }
        }
        if retryReleasedQuotations {
            // A contextual pair can bind once its incompatible quotation is
            // rejected. Retry only when historical ranking is ambiguous.
            let contextual = applicable
                .Where(
                    (candidate FunctionSymbol) -> {
                        let snapshot = CaptureNarrowingBindSnapshot()
                        using let diagnostics = Diagnostics.BeginTransaction()
                        try {
                            return CanCommit(candidate)
                        } finally {
                            RestoreNarrowingBindSnapshot(snapshot)
                        }
                    }
                )
                .ToList()
            if contextual.Count == 1 {
                return contextual[0]
            }
        }
        ambiguous = true
        return nil
    }

    /// Issue #6748: a lambda argument is applicable to a candidate only when it binds against that candidate's
    /// delegate. An implicitly typed lambda has no type until then: C# infers its return type from the body with
    /// each candidate's parameter types and ranks that inferred type.
    /// @param argument The bound argument; a placeholder for a deferred lambda.
    /// @param paramType The candidate's parameter type.
    /// @param bodyFails Set when the lambda does not convert to this candidate's delegate.
    /// @returns The function type inferred for this candidate, or `null`.
    private func InferDeferredLambdaArgumentType(
        argument BoundExpression?,
        paramType TypeSymbol,
        out bodyFails bool
    ) TypeSymbol? {
        bodyFails = false
        // A deferred lambda has no type yet, and a parameterless lambda's body decides which delegate it fits;
        // an explicitly typed lambda with parameters already bound to its own type.
        if !(argument is {Syntax: LambdaExpressionSyntax lambda}) ||
            argument is not BoundErrorExpression &&
            lambda.Parameters.Count > 0 ||
            TypeSymbol.ContainsTypeParameter(paramType) ||
            MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _) ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out var target) ||
            target.Arity != lambda.Parameters.Count {
            return nil
        }
        if !conversions.IsLambdaApplicableToTarget(lambda, target, paramType) {
            bodyFails = true
            return nil
        }
        return if IsUntypedArrowLambda(lambda) {
            conversions.InferLambdaFunctionType(lambda, target.ParameterTypes)
        } else {
            nil
        }
    }

    private func IsBetterOmittedInPassingMode(
        candidateRank UserCandidateRankData,
        otherRank UserCandidateRankData,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder
    ) bool {
        let candidate = candidateRank.Candidate
        let other = otherRank.Candidate
        let candidateOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let otherOffset = if other.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let candidateParamLen = candidate.Parameters.Length - candidateOffset
        let otherParamLen = other.Parameters.Length - otherOffset
        let candidateFixed = if candidateParamLen > 0 &&
            candidate.Parameters[candidate.Parameters.Length - 1].IsVariadic {
            candidateParamLen - 1
        } else {
            candidateParamLen
        }
        let otherFixed = if otherParamLen > 0 && other.Parameters[other.Parameters.Length - 1].IsVariadic {
            otherParamLen - 1
        } else {
            otherParamLen
        }
        var hasBetter = false
        for var i = 0; i < boundArguments.Count; i++ {
            if candidateRank.IsTailSlot[i] != otherRank.IsTailSlot[i] {
                return false
            }
            if boundArguments[i]?.Type is ByRefTypeSymbol || candidateRank.IsTailSlot[i] {
                continue
            }
            let candidateSlot = MapArgumentIndexToParameterSlot(
                candidate,
                argumentNames,
                i,
                candidateOffset,
                candidateParamLen
            )
            let otherSlot = MapArgumentIndexToParameterSlot(other, argumentNames, i, otherOffset, otherParamLen)
            if candidateSlot < 0 || otherSlot < 0 || candidateSlot >= candidateFixed || otherSlot >= otherFixed {
                continue
            }
            let candidateByValue = candidate.Parameters[candidateSlot + candidateOffset].RefKind == RefKind.None
            let otherByValue = other.Parameters[otherSlot + otherOffset].RefKind == RefKind.None
            if candidateByValue != otherByValue {
                if !candidateByValue {
                    return false
                }
                hasBetter = true
            }
        }
        return hasBetter
    }

    /// Per-candidate data accumulated during Phase 2 user-overload ranking
    /// (issue #1631): the per-argument conversion classification plus the
    /// arity axes (defaulted-parameter count, variadic-ness) used by the
    /// tie-breakers that run after pairwise domination.
    private struct UserCandidateRankData {
        init(
            candidate FunctionSymbol,
            kinds []ClrOverloadResolution.ImplicitConversionKind,
            paramTypes []TypeSymbol,
            openParamTypes []TypeSymbol,
            isTailSlot []bool,
            defaultsUsed int32,
            isVariadic bool,
            isExpanded bool
        ) {
            Candidate = candidate
            Kinds = kinds
            ParamTypes = paramTypes
            OpenParamTypes = openParamTypes
            IsTailSlot = isTailSlot
            DefaultsUsed = defaultsUsed
            IsVariadic = isVariadic
            IsExpanded = isExpanded
        }

        prop Candidate FunctionSymbol {
            get;
        }

        prop Kinds []ClrOverloadResolution.ImplicitConversionKind {
            get;
        }

        prop ParamTypes []TypeSymbol {
            get;
        }

        prop OpenParamTypes []TypeSymbol {
            get;
        }

        /// Gets per-argument flags set when the argument at that index bound
        /// to this candidate's variadic params-array tail (as opposed to a
        /// normal fixed parameter slot) (issue #1631, B1).
        prop IsTailSlot []bool {
            get;
        }

        prop DefaultsUsed int32 {
            get;
        }

        prop IsVariadic bool {
            get;
        }

        prop IsExpanded bool {
            get;
        }
    }

    /// Issue #1631: classifies the implicit conversion from a user-symbolic
    /// argument type to a user-symbolic parameter type using the SAME
    /// (cref:ClrOverloadResolution.ImplicitConversionKind) ranking the CLR-reflection
    /// resolver ((cref:ClrOverloadResolution.ClassifyImplicit)) uses for
    /// imported-method overloads, so both resolvers agree on which conversion
    /// is "better". Bounded to the conversion shapes the user-symbolic
    /// (cref:Conversion) classifier actually distinguishes: identity,
    /// nullable-wrap (`T -> T?`), and numeric widening (via the
    /// shared (cref:NumericWideningLattice)). Every other implicit
    /// conversion (reference upcast, interface satisfaction, boxing,
    /// user-defined `op_Implicit`, …) folds into
    /// (cref:ClrOverloadResolution.ImplicitConversionKind.Reference) — the user-symbolic type
    /// model does not carry enough structure to rank those sub-kinds
    /// separately, but they still rank strictly better than the numeric/
    /// delegate special cases ranked worse below.
    private func ClassifyUserArgumentConversionKind(
        argType TypeSymbol?,
        paramType TypeSymbol?
    ) ClrOverloadResolution.ImplicitConversionKind -> ClassifyUserArgumentConversionKindCore(
        conversions,
        argType,
        paramType
    )

    /// Issue #1154: convertibility-aware applicability. Returns
    /// `true` when every positional argument actually supplied
    /// is implicitly convertible to the corresponding parameter type of
    /// [`candidate`](paramref). Conservatively treats a candidate as
    /// convertible (does NOT reject) for situations where the positional
    /// index→parameter mapping or the parameter type is unreliable: generic
    /// candidates (their parameter types may contain unsubstituted method type
    /// parameters — handled by the #1124 inference filter), the variadic tail,
    /// by-ref/out/in parameters, and unknown argument/parameter types.
    private func IsConvertibilityApplicable(
        candidate FunctionSymbol,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
        callSyntax CallExpressionSyntax? = nil,
        receiverPrepended bool = false,
        skipContextualAsyncLambdaPlaceholderCheck bool = false,
        compareExpressionTreeTargets bool = false,
        deferExpressionTreeLambdas bool = false,
        allowMixedInStorage bool = false,
        releasedRanking bool = false,
        verifyContextualLambdaBodies bool = false,
        checkDeclaringTierLambdas bool = false,
        onRejectedReleasedQuote Action? = nil
    ) bool {
        let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let paramLen = candidate.Parameters.Length - parameterOffset
        let isVariadic = paramLen > 0 && candidate.Parameters[candidate.Parameters.Length - 1].IsVariadic
        let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
        let adaptsQuotedResult = candidate.IsInstanceMethod && !receiverPrepended && substitution != nil
        let onlyLambdaInference = checkDeclaringTierLambdas &&
            candidate.IsGeneric &&
            callSyntax?.TypeArgumentList == nil &&
            argumentCount <= boundArguments.Count &&
            Enumerable
                .Range(0, argumentCount)
                .All(
                    index ->
                    GetLambdaArgumentSyntax(
                        GetCallArgumentSyntax(callSyntax, index, receiverPrepended) ??
                            boundArguments[index]?.Syntax as ExpressionSyntax
                    ) != nil
                )
        if onlyLambdaInference {
            for var i = 0; i < argumentCount; i++ {
                let slot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
                if slot < 0 || slot >= paramLen {
                    continue
                }
                let parameter = candidate.Parameters[parameterOffset + slot]
                let formal = if parameter.IsVariadic {
                    VariadicCarriers.GetElementType(parameter.Type)
                } else {
                    parameter.Type
                }
                if formal is TypeParameterSymbol tp &&
                    candidate.TypeParameters.Contains(tp) &&
                    GetLambdaArgumentSyntax(
                        GetCallArgumentSyntax(callSyntax, i, receiverPrepended) ??
                            boundArguments[i]?.Syntax as ExpressionSyntax
                    ) is {} lambda &&
                    !CallBindingHandleQueries.CanLambdaEstablishDeclaringTier(
                        lambda,
                        nil,
                        targetDependsOnInferredLambda: true
                    ) {
                    return false
                }
            }
        }
        // A non-tier probe can leave unsubstituted method type parameters to inference.
        if candidate.IsGeneric && substitution == nil {
            return true
        }
        if verifyContextualLambdaBodies || onRejectedReleasedQuote != nil {
            // Detect a rejected quotation even after an earlier argument
            // would fail the inexpensive conversion check.
            for var i = 0; i < argumentCount && i < boundArguments.Count; i++ {
                if boundArguments[i]?.Type is not FunctionTypeSymbol natural {
                    continue
                }
                let slot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
                if slot < 0 || (!isVariadic && slot >= paramLen) {
                    return false
                }
                let expanded = isVariadic && slot >= fixedParamCount
                let targetSlot = if expanded { fixedParamCount } else { slot }
                var target = candidate.Parameters[targetSlot + parameterOffset].Type
                if substitution != nil {
                    target = substituteType(target, substitution)
                }
                if expanded {
                    target = VariadicCarriers.GetElementType(target)
                }
                let lambda = GetLambdaArgumentSyntax(
                    GetCallArgumentSyntax(callSyntax, i, receiverPrepended) ??
                        boundArguments[i]?.Syntax as ExpressionSyntax
                )
                if !HasReleasedQuotedReturn(lambda, natural, target, adaptsQuotedResult && !expanded) {
                    onRejectedReleasedQuote?()
                    return false
                }
            }
        }
        let count = Math.Min(argumentCount, paramLen)
        for var i = 0; i < count && i < boundArguments.Count; i++ {
            let parameterSlot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
            if parameterSlot < 0 {
                return false
            }
            // The variadic tail binds its element(s) elsewhere; do not reject.
            if isVariadic && parameterSlot >= fixedParamCount {
                continue
            }
            let parameter = candidate.Parameters[parameterSlot + parameterOffset]
            // By-ref/out/in parameters have their own exact-type rules. Issue
            // #4422: apply them here too, so a candidate whose storage type
            // the by-ref gate would reject is not selected over one it
            // accepts (`ref int32` versus `ref int32?` for `int32?` storage).
            // Issue #4421: when an `in` parameter is given a plain value (omitted
            // `in`), it converts by value first, so fall through to the ordinary
            // convertibility check below.
            let rawCallArgSyntax = GetCallArgumentSyntax(callSyntax, i, receiverPrepended)
            if parameter.RefKind != RefKind.None {
                let argumentSyntax = if rawCallArgSyntax != nil {
                    UnwrapNamedArgumentValue(rawCallArgSyntax)
                } else {
                    boundArguments[i]?.Syntax as ExpressionSyntax
                }
                let explicitRefKind = if argumentSyntax is RefArgumentExpressionSyntax refArgument {
                    getRefKindFromModifier(refArgument.RefKindModifier)
                } else {
                    RefKind.None
                }
                if explicitRefKind != RefKind.None && explicitRefKind != parameter.RefKind {
                    return false
                }
                let hasAddress = explicitRefKind != RefKind.None ||
                    boundArguments[i]?.Type is ByRefTypeSymbol ||
                    boundArguments[i] is BoundAddressOfExpression ||
                    boundArguments[i] is BoundConditionalAddressExpression
                if hasAddress &&
                    !RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                    boundArguments[i] != nil &&
                    RefCapabilities.IsReadOnlyStorage(boundArguments[i]) {
                    return false
                }
                if (!RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) || hasAddress) &&
                    ByRefStorageMatching.TryGetStorageType(boundArguments[i], parameter.RefKind) is {} storageType {
                    let byRefParameterType = if substitution != nil {
                        substituteType(parameter.Type, substitution)
                    } else {
                        parameter.Type
                    }
                    if !TypeSymbol.ContainsTypeParameter(byRefParameterType) &&
                        ByRefStorageMatching.IsExactStorageMatch(storageType, byRefParameterType) == nil &&
                        !(
                            allowMixedInStorage &&
                                ByRefStorageMatching.IsApplicableStorage(
                                    boundArguments[i],
                                    storageType,
                                    byRefParameterType,
                                    parameter.RefKind
                                )
                        ) {
                        return false
                    }
                    continue
                }
                if !hasAddress && !RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                    return false
                }
                if hasAddress {
                    continue
                }
            } else if boundArguments[i]?.Type is ByRefTypeSymbol ||
                boundArguments[i]?.Syntax is RefArgumentExpressionSyntax ||
                (rawCallArgSyntax != nil && UnwrapNamedArgumentValue(rawCallArgSyntax) is RefArgumentExpressionSyntax) {
                return false
            }
            let argType TypeSymbol? = boundArguments[i]?.Type
            var paramType TypeSymbol? = parameter.Type
            if substitution != nil {
                paramType = substituteType(paramType!!, substitution)
            }
            if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(boundArguments[i], out _) {
                if !ExpressionBinder.CanDeferredBranchyArgumentConvertTo(boundArguments[i], paramType!!, conversions) {
                    return false
                }
                continue
            }
            let lambdaSyntax = GetLambdaArgumentSyntax(
                rawCallArgSyntax ?? boundArguments[i]?.Syntax as ExpressionSyntax
            )
            if checkDeclaringTierLambdas && lambdaSyntax != nil {
                let _ = MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType!!, out var tierTarget)
                if !CallBindingHandleQueries.CanLambdaEstablishDeclaringTier(lambdaSyntax, tierTarget) {
                    return false
                }
            }
            if lambdaSyntax?.IsAsync == true &&
                MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _) {
                return false
            }
            if deferExpressionTreeLambdas &&
                lambdaSyntax != nil &&
                MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _) {
                continue
            }
            if !IsLambdaReturnShapeCompatible(boundArguments[i], paramType!!, lambdaSyntax) {
                return false
            }
            if compareExpressionTreeTargets &&
                lambdaSyntax != nil &&
                MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out var treeDelegate) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(treeDelegate, out var treeShape) &&
                !TypeSymbol.ContainsTypeParameter(treeShape) {
                if argType is FunctionTypeSymbol natural &&
                    natural.ParameterTypes.SequenceEqual(treeShape.ParameterTypes) {
                    if !IsExpressionTreeLambdaReturnApplicable(lambdaSyntax, natural, treeShape) {
                        return false
                    }
                    continue
                }
                if argType == TypeSymbol.Error {
                    let inferred = conversions.InferLambdaFunctionType(lambdaSyntax, treeShape.ParameterTypes)
                    if inferred == nil || !IsExpressionTreeLambdaReturnApplicable(lambdaSyntax, inferred, treeShape) {
                        return false
                    }
                    continue
                }
            }
            if lambdaSyntax != nil &&
                (
                    verifyContextualLambdaBodies ||
                        (
                            lambdaSyntax.IsAsync &&
                                !(skipContextualAsyncLambdaPlaceholderCheck && argType == TypeSymbol.Error)
                        )
                ) &&
                bindLambdaWithTarget != nil &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType!!, out var contextualTarget) &&
                !TypeSymbol.ContainsTypeParameter(contextualTarget) {
                if verifyContextualLambdaBodies &&
                    adaptsQuotedResult &&
                    candidate.IsGeneric &&
                    !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _) &&
                    argType is FunctionTypeSymbol naturalLiteral &&
                    NeedsNestedNumericDelegateConversion(naturalLiteral.ReturnType, contextualTarget.ReturnType) {
                    return false
                }
                // A contextual body on a generic quoted call can contain output
                // inference that the released selector could not perform.
                if verifyContextualLambdaBodies &&
                    ContainsAnyTypeParameter(parameter.Type, candidate.TypeParameters) &&
                    IsUntypedArrowLambda(lambdaSyntax) &&
                    contextualTarget.ReturnType == TypeSymbol.Void &&
                    argType is FunctionTypeSymbol naturalFunction &&
                    naturalFunction.ReturnType != TypeSymbol.Void &&
                    MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _) {
                    return false
                }
                let applicable = if verifyContextualLambdaBodies {
                    IsReleasedLambdaApplicable(
                        lambdaSyntax,
                        boundArguments[i],
                        contextualTarget,
                        paramType!!,
                        adaptsQuotedResult
                    )
                } else {
                    conversions.IsLambdaApplicableToTarget(lambdaSyntax, contextualTarget, paramType!!)
                }
                if !applicable {
                    return false
                }
                continue
            }
            if verifyContextualLambdaBodies && lambdaSyntax != nil {
                if argType == TypeSymbol.Error ||
                    conversions.RejectUntargetedLambdaResult(boundArguments[i], paramType!!) {
                    return false
                }
            }
            // A target-dependent lambda is represented by an Error-typed
            // placeholder until one candidate supplies its delegate shape.
            // It can only convert to a delegate/function type or open type parameter.
            if lambdaSyntax != nil && argType == TypeSymbol.Error {
                if !(paramType is TypeParameterSymbol) &&
                    !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType!!, out _) {
                    return false
                }
                continue
            }
            if lambdaSyntax != nil &&
                argType is FunctionTypeSymbol{ReturnType: var lambdaReturn} argumentFunction &&
                lambdaReturn == TypeSymbol.Error &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType!!, out var targetFunction) {
                if argumentFunction.Arity != targetFunction.Arity {
                    return false
                }
                var parametersCompatible = true
                for var parameterIndex = 0; parameterIndex < argumentFunction.Arity; parameterIndex++ {
                    let writtenType = argumentFunction.ParameterTypes[parameterIndex]
                    let targetType = targetFunction.ParameterTypes[parameterIndex]
                    parametersCompatible &= TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        targetType,
                        writtenType
                    ) ||
                        Conversion.ClassifyNonStructural(targetType, writtenType).IsImplicit ||
                        conversions.HasUserDefinedImplicitConversion(targetType, writtenType)
                }
                if !parametersCompatible {
                    return false
                }
                continue
            }
            // Unknown argument or parameter type — be conservative, do not reject.
            if argType == nil || paramType == nil {
                continue
            }
            if boundArguments[i] is BoundDefaultExpression &&
                argType == TypeSymbol.Error &&
                boundArguments[i].Syntax is DefaultExpressionSyntax{TypeClause: nil} {
                continue
            }
            if boundArguments[i] is {} methodGroupArg &&
                ClrOverloadResolution.IsUnresolvedMethodGroupArgument(methodGroupArg) {
                if !IsMethodGroupConvertibleToDelegate(methodGroupArg, paramType) {
                    return false
                }
                continue
            }
            if boundArguments[i]?.Syntax is InterpolatedStringExpressionSyntax &&
                isFormattableStringTargetType(paramType) {
                continue
            }
            if ConversionClassifier.AcceptsNilAnnotatedArgument(parameter, argType, paramType) {
                continue
            }
            // Issue #1627: the #1552 point-fix gate that used to live here
            // (calling IsNullableReferenceGateRejected before classification)
            // has been removed. Conversion.Classify now rejects an imported
            // nullable-REFERENCE argument `S?` against a non-null-tolerant
            // reference parameter `S` at the classification source (see the
            // `#1627` comment in Conversion.Classify), so the general
            // convertibility check below already reports it as non-applicable
            // — consistently, in every BindConversion position, not just this
            // multi-candidate positional filter.
            let conversion = if boundArguments[i] is {} argument {
                conversions.ClassifyArgumentConversion(
                    argument,
                    paramType,
                    allowStandardLiteralReturn: !releasedRanking
                )
            } else {
                conversions.ClassifyArgumentConversion(argType, paramType)
            }
            if conversion.Exists && (conversion.IsImplicit || conversion.IsIdentity) {
                continue
            }
            // Issue #1281: a constant integer argument that fits a narrower /
            // cross-sign integer parameter is implicitly convertible there
            // (C# §10.2.11), so it must not disqualify the candidate.
            if IsUserConstantNarrowingApplicable(boundArguments[i], paramType, releasedRanking) {
                continue
            }
            if conversions.CanApplyUserDefinedImplicitArgumentConversion(boundArguments[i], paramType) {
                continue
            }
            if boundArguments[i] is {} branchyArg &&
                ExpressionBinder.CanRebindUnifiedBranchyArgumentTo(branchyArg, paramType, conversions) {
                continue
            }
            return false
        }
        // Issue #1493: validate the variadic tail too, so a non-generic
        // variadic candidate is only applicable when each trailing argument
        // implicitly converts to the variadic element type — keeping
        // applicability/ranking in agreement with the final element coercion.
        var carrierType = if isVariadic {
            candidate.Parameters[candidate.Parameters.Length - 1].Type
        } else {
            TypeSymbol.Error
        }
        if substitution != nil {
            carrierType = substituteType(carrierType, substitution)
        }
        if isVariadic &&
            VariadicCarriers.GetElementType(carrierType) is {} variadicTailElement &&
            variadicTailElement != TypeSymbol.Error {
            let elementType = variadicTailElement
            // A single trailing argument already typed as the slice itself is a
            // pass-through (`f(existingSlice)`); accept it as-is.
            let singleVariadicArgument = GetSingleVariadicArgumentIndex(
                candidate,
                argumentNames,
                Math.Min(argumentCount, boundArguments.Count)
            )
            let isSlicePassThrough = singleVariadicArgument >= 0 &&
                boundArguments[singleVariadicArgument] is {} passThroughArgument &&
                IsVariadicCarrierPassThrough(conversions, passThroughArgument, carrierType)
            // Skip the tail only when it still mentions an unresolved type parameter of this
            // candidate; in-scope enclosing type parameters are checked normally (#6283).
            if !isSlicePassThrough && !ContainsAnyTypeParameter(elementType, candidate.TypeParameters) {
                for var i = 0; i < argumentCount && i < boundArguments.Count; i++ {
                    if MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen) <
                    fixedParamCount {
                        continue
                    }
                    let tailArg = boundArguments[i]
                    let argType TypeSymbol? = tailArg?.Type
                    if tailArg != nil && ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(tailArg, out _) {
                        if !ExpressionBinder.CanDeferredBranchyArgumentConvertTo(tailArg, elementType, conversions) {
                            return false
                        }
                        continue
                    }
                    let rawTailSyntax = GetCallArgumentSyntax(callSyntax, i, receiverPrepended)
                    let tailLambdaSyntax = GetLambdaArgumentSyntax(rawTailSyntax ?? tailArg?.Syntax as ExpressionSyntax)
                    if checkDeclaringTierLambdas && tailLambdaSyntax != nil {
                        let _ = MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(elementType, out var tierTarget)
                        if !CallBindingHandleQueries.CanLambdaEstablishDeclaringTier(tailLambdaSyntax, tierTarget) {
                            return false
                        }
                    }
                    if tailArg != nil && !IsLambdaReturnShapeCompatible(tailArg, elementType, tailLambdaSyntax) {
                        return false
                    }
                    if verifyContextualLambdaBodies && tailLambdaSyntax != nil && tailArg != nil {
                        if MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(elementType, out var tailTarget) &&
                            !TypeSymbol.ContainsTypeParameter(tailTarget) {
                            if !IsReleasedLambdaApplicable(tailLambdaSyntax, tailArg, tailTarget, elementType) {
                                return false
                            }
                            // Packing converts the bound value, not the contextual trial's lambda.
                            using let trial = Diagnostics.BeginTransaction()
                            let mark = Diagnostics.Count
                            var hasErrors = false
                            let converted = CoerceVariadicElement(
                                conversions,
                                Diagnostics,
                                tailArg,
                                elementType,
                                tailLambdaSyntax.Location,
                                candidate.Parameters[candidate.Parameters.Length - 1].Name,
                                &hasErrors
                            )
                            if hasErrors || converted is BoundErrorExpression || Diagnostics.HasErrorSince(mark) {
                                return false
                            }
                            continue
                        }
                        if argType == TypeSymbol.Error ||
                            IsUntypedArrowLambda(tailLambdaSyntax) ||
                            conversions.RejectUntargetedLambdaResult(tailArg, elementType) {
                            return false
                        }
                    }
                    if tailLambdaSyntax != nil && argType == TypeSymbol.Error {
                        if !(elementType is TypeParameterSymbol) &&
                            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(elementType, out _) {
                            return false
                        }
                        continue
                    }
                    if argType == nil {
                        continue
                    }
                    if tailArg is BoundDefaultExpression &&
                        argType == TypeSymbol.Error &&
                        tailArg.Syntax is DefaultExpressionSyntax{TypeClause: nil} {
                        continue
                    }
                    if tailArg != nil && ClrOverloadResolution.IsUnresolvedMethodGroupArgument(tailArg) {
                        if !IsMethodGroupConvertibleToDelegate(tailArg, elementType) {
                            return false
                        }
                        continue
                    }
                    if tailArg?.Syntax is InterpolatedStringExpressionSyntax &&
                        isFormattableStringTargetType(elementType) {
                        continue
                    }
                    let conversion = if tailArg is {} argument {
                        conversions.ClassifyArgumentConversion(
                            argument,
                            elementType,
                            allowStandardLiteralReturn: !releasedRanking
                        )
                    } else {
                        conversions.ClassifyArgumentConversion(argType, elementType)
                    }
                    if conversion.Exists && (conversion.IsImplicit || conversion.IsIdentity) {
                        continue
                    }
                    if IsUserConstantNarrowingApplicable(tailArg, elementType, releasedRanking) {
                        continue
                    }
                    if conversions.CanApplyUserDefinedImplicitArgumentConversion(tailArg, elementType) {
                        continue
                    }
                    if tailArg != nil &&
                        ExpressionBinder.CanRebindUnifiedBranchyArgumentTo(tailArg, elementType, conversions) {
                        continue
                    }
                    return false
                }
            }
        }
        return true
    }

    // Without instance substitution, the released quotation retained an
    // already-bound body unless its return used a user-defined conversion.
    private func HasReleasedQuotedReturn(
        lambda LambdaExpressionSyntax?,
        natural FunctionTypeSymbol,
        parameterType TypeSymbol?,
        adaptsQuotedResult bool
    ) bool {
        if adaptsQuotedResult ||
            lambda == nil ||
            !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(parameterType, out var quotedDelegate) ||
            IsUntypedArrowLambda(lambda) ||
            !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(quotedDelegate, out var target) {
            return true
        }
        return target.ReturnType == TypeSymbol.Void ||
            TypeSymbol.ContainsTypeParameter(target.ReturnType) ||
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(natural.ReturnType, target.ReturnType) ||
            Conversion.IsRepresentationPreservingImplicit(natural.ReturnType, target.ReturnType) ||
            ConversionClassifier.HasUserDefinedImplicitConversionForTypes(natural.ReturnType, target.ReturnType)
    }

    private func IsReleasedLambdaApplicable(
        lambda LambdaExpressionSyntax,
        argument BoundExpression?,
        target FunctionTypeSymbol,
        parameterType TypeSymbol,
        adaptsQuotedResult bool = false
    ) bool {
        if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(parameterType, out _) {
            if lambda.IsAsync {
                return false
            }
            if argument?.Type != target {
                let mark = Diagnostics.Count
                let converted = bindExpressionWithTargetType(lambda, parameterType)
                if converted is not BoundErrorExpression && !Diagnostics.HasErrorSince(mark) {
                    return true
                }
                if adaptsQuotedResult &&
                    argument is BoundFunctionLiteralExpression literal &&
                    literal.FunctionType is FunctionTypeSymbol source &&
                    CallBindingHandleQueries.HasExactExpressionTreeInputs(literal, source, target) {
                    Diagnostics.TruncateTo(mark)
                    let adapted = createErasedFunctionLiteralAdapter(
                        literal,
                        LambdaBinder.QuotedLambdaAdapterTarget(literal, target)
                    )
                    let quoted = conversions.BindConversion(lambda.Location, adapted, parameterType)
                    return quoted is not BoundErrorExpression && !Diagnostics.HasErrorSince(mark)
                }
                return false
            }
        }
        return conversions.IsLambdaApplicableToTarget(lambda, target, parameterType, argument)
    }

    // The released generic instance adapter could emit invalid IL for a nested numeric result conversion.
    private func NeedsNestedNumericDelegateConversion(source TypeSymbol, target TypeSymbol) bool {
        var source = source
        var target = target
        var nested = false
        while MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(source, out var sourceDelegate) &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target, out var targetDelegate) {
            nested = true
            source = sourceDelegate.ReturnType
            target = targetDelegate.ReturnType
        }
        return nested &&
            CallBindingHandleQueries.TryGetNumericPrimitiveFullNameUnwrappingValueNullable(
                source,
                out var sourceName
            ) &&
            CallBindingHandleQueries.TryGetNumericPrimitiveFullNameUnwrappingValueNullable(
                target,
                out var targetName
            ) &&
            sourceName != targetName
    }

    private func IsUserConstantNarrowingApplicable(
        argument BoundExpression?,
        target TypeSymbol?,
        releasedRanking bool
    ) bool ->
    ExpressionBinder.TryAdaptConstantInteger(argument, target, out _, out var integerType) &&
        (!releasedRanking || ExpressionBinder.IsIntegerType(integerType))

    private func SubstituteSourceRankingType(
        type TypeSymbol,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol],
        releasedRanking bool,
        argumentType TypeSymbol? = nil
    ) TypeSymbol -> if releasedRanking &&
        (argumentType == nil || !Conversion.ShareImportedGenericDefinition(type, argumentType)) {
        GSharp.Core.CodeAnalysis.Binding.Binder.SubstituteTypeForReleasedRanking(type, substitution)
    } else {
        substituteType(type, substitution)
    }

    private func GetSourceOverloadSlotOwner(candidate FunctionSymbol) TypeSymbol? {
        var slot = candidate
        while slot.OverriddenMethod is {} parent {
            slot = parent
        }
        return slot.ExternalOverrideContainingType ?? slot.ReceiverType ?? slot.StaticOwnerType ?? slot.ContainingType
    }

    private func HaveCompetingSourceOwners(owners []TypeSymbol?) bool ->
    owners.Any(
        (derived TypeSymbol?) -> owners.Any((ancestor TypeSymbol?) -> SourceOverloadOwnerHides(derived, ancestor))
    )

    private func SourceOverloadOwnerHides(derived TypeSymbol?, ancestor TypeSymbol?) bool {
        if derived == nil || ancestor == nil || DeclarationBinder.TypeSignaturesEquivalent(derived, ancestor) {
            return false
        }
        if derived is StructSymbol classOwner {
            if ancestor is InterfaceSymbol {
                return classOwner.IsClass
            }
            let ancestorClass = ancestor as StructSymbol
            let ancestorDefinition = ancestorClass?.Definition ?? ancestorClass
            if object.ReferenceEquals(classOwner.Definition ?? classOwner, ancestorDefinition) {
                return false
            }
            var next StructSymbol? = classOwner
            while next is {} level {
                if level.BaseClass is {} parent &&
                    (
                        DeclarationBinder.TypeSignaturesEquivalent(parent, ancestor) ||
                            object.ReferenceEquals(parent.Definition ?? parent, ancestorDefinition)
                    ) {
                    return true
                }
                if level.ImportedBaseType is {} imported &&
                    MetadataTypeSymbolQueries.TryGetReflectionType(ancestor, conversions.References, out var owner) &&
                    BindingAuxHandleQueries.DerivesFromReflectionType(imported, owner) {
                    return true
                }
                next = level.BaseClass
            }
        } else if derived is InterfaceSymbol interfaceOwner && ancestor is InterfaceSymbol {
            return interfaceOwner
                .SelfAndAllBaseInterfaces()
                .Any((owner InterfaceSymbol) -> DeclarationBinder.TypeSignaturesEquivalent(owner, ancestor))
        }
        return false
    }

    private func HasExpressionTreeOverloadPair(
        candidates List[FunctionSymbol],
        arguments ImmutableArray[BoundExpression].Builder,
        argumentCount int32,
        names ImmutableArray[string],
        requireContextualLambda bool = false
    ) bool {
        if candidates.Count != 2 || arguments.Count != argumentCount {
            return false
        }
        for var i = 0; i < argumentCount; i++ {
            if (
                !requireContextualLambda ||
                    (arguments[i]?.Syntax is ExpressionSyntax syntax && IsUntypedArrowLambda(syntax))
            ) &&
                IsExpressionTreeOverloadPair(candidates[0], candidates[1], arguments[i], names, i) {
                return true
            }
        }
        return false
    }

    private func IsExpressionTreeOverloadPair(
        first FunctionSymbol,
        second FunctionSymbol,
        argument BoundExpression?,
        argumentNames ImmutableArray[string],
        argumentIndex int32
    ) bool {
        if !ExpressionBinder.IsAnonymousFunctionArgument(argument) {
            return false
        }
        for candidate in[]FunctionSymbol{first, second} {
            let offset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
            let slot = MapArgumentIndexToParameterSlot(
                candidate,
                argumentNames,
                argumentIndex,
                offset,
                candidate.Parameters.Length - offset
            )
            if slot < 0 ||
                slot +
                offset >= candidate.Parameters.Length ||
                !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                    candidate.Parameters[slot + offset].Type,
                    out _
                ) {
                return false
            }
        }
        return true
    }

    private func HasMatchingExpressionTreeArity(
        candidate FunctionSymbol,
        argumentNames ImmutableArray[string],
        arguments ImmutableArray[BoundExpression].Builder
    ) bool {
        let offset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let paramCount = candidate.Parameters.Length - offset
        for var i = 0; i < arguments.Count; i++ {
            if GetLambdaArgumentSyntax(arguments[i]?.Syntax as ExpressionSyntax) is {} lambda {
                let slot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, offset, paramCount)
                if slot >= 0 &&
                    slot < paramCount &&
                    MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                        candidate.Parameters[slot + offset].Type,
                        out var delegateType
                    ) &&
                    MemberLookup.TryGetDelegateFunctionTypeFromSymbol(delegateType, out var shape) &&
                    lambda.Parameters.Count != shape.Arity {
                    return false
                }
            }
        }
        return true
    }

    private func IsDiscardableTreeBody(body ExpressionSyntax) bool ->
    (body is not ParenthesizedExpressionSyntax && AssignmentTargetSyntaxFacts.IsCallResult(body)) ||
        body is AssignmentExpressionSyntax or
        FieldAssignmentExpressionSyntax or
        MemberFieldAssignmentExpressionSyntax or
        IndexAssignmentExpressionSyntax or
        MemberIndexAssignmentExpressionSyntax or
        BlockExpressionSyntax ||
        body is UnaryExpressionSyntax{OperatorToken: {Kind: SyntaxKind.PlusPlusToken or SyntaxKind.MinusMinusToken}}

    private func IsExpressionTreeLambdaReturnApplicable(
        lambda LambdaExpressionSyntax,
        natural FunctionTypeSymbol?,
        target FunctionTypeSymbol
    ) bool {
        if natural == nil {
            return true
        }
        if natural.ReturnType == TypeSymbol.Void {
            return target.ReturnType == TypeSymbol.Void
        }
        if target.ReturnType == TypeSymbol.Void {
            return IsDiscardableTreeBody(lambda.Body)
        }
        return natural.ReturnType == TypeSymbol.Error ||
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(natural.ReturnType, target.ReturnType) ||
            Conversion.ClassifyNonStructural(natural.ReturnType, target.ReturnType).IsImplicit ||
            ConversionClassifier.HasUserDefinedImplicitConversionForTypes(natural.ReturnType, target.ReturnType)
    }

    // Issue #3465: overload applicability must honor explicit return shape
    // before a lambda has a single contextual target. A `return;` makes the
    // lambda void-only; a `return value` makes it value-returning. Returns in
    // nested lambdas/functions belong to those nested bodies and are ignored.
    internal func IsLambdaReturnShapeCompatible(
        argument BoundExpression,
        parameterType TypeSymbol,
        lambdaSyntax LambdaExpressionSyntax?
    ) bool {
        let lambda LambdaExpressionSyntax? = lambdaSyntax ??
            GetLambdaArgumentSyntax(argument.Syntax as ExpressionSyntax)
        if lambda == nil || !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterType, out var target) {
            return true
        }
        return IsLambdaReturnShapeCompatible(lambda, target, argument)
    }

    internal func IsLambdaReturnShapeCompatible(
        lambda LambdaExpressionSyntax,
        target FunctionTypeSymbol,
        boundLambda BoundExpression? = nil
    ) bool {
        if lambda.Parameters.Count != target.Arity {
            return false
        }
        let (hasVoidReturn, hasValueReturn) = CallBindingHandleQueries.GetExplicitLambdaReturnKinds(lambda.Body)
        let targetReturnsNoValue = target.ReturnType == TypeSymbol.Void ||
            (lambda.IsAsync && IsNonGenericTaskReturnType(target.ReturnType))
        if targetReturnsNoValue {
            return !hasValueReturn
        }
        let bodyNeverCompletesNormally = !hasVoidReturn &&
            !hasValueReturn &&
            lambda.Body is BlockExpressionSyntax{Expression: nil} block &&
            (TryBoundLambdaBodyNeverCompletes(boundLambda) || IsObviouslyNonCompleting(block))
        if hasVoidReturn ||
            (
                (lambda.Body is BlockExpressionSyntax and {Expression: nil}) &&
                    !hasValueReturn &&
                    !bodyNeverCompletesNormally
            ) {
            return false
        }
        if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target.ReturnType, out var nestedTarget) {
            return true
        }
        return IsNestedLambdaResultShapeCompatible(lambda.Body, nestedTarget)
    }

    private func IsNestedLambdaResultShapeCompatible(syntax ExpressionSyntax, target FunctionTypeSymbol) bool {
        var syntax = syntax
        while syntax is ParenthesizedExpressionSyntax || syntax is CheckedExpressionSyntax {
            syntax = if syntax is ParenthesizedExpressionSyntax parenthesized {
                parenthesized.Expression
            } else {
                cast[CheckedExpressionSyntax](syntax).Expression
            }
        }
        return switch syntax {
            case nestedLambda is LambdaExpressionSyntax: IsLambdaReturnShapeCompatible(nestedLambda, target)
            case block is BlockExpressionSyntax: EnumerateExplicitReturns(block).All(
                (returnStatement ReturnStatementSyntax) -> IsNestedLambdaResultShapeCompatible(
                    Invariant.Required(
                        returnStatement.Expression,
                        "explicit value-return enumeration excludes bare returns",
                        expression: "returnStatement.Expression"
                    ),
                    target
                )
            ) &&
                (block.Expression == nil || IsNestedLambdaResultShapeCompatible(block.Expression, target))
            case conditional is ConditionalExpressionSyntax: IsNestedLambdaResultShapeCompatible(
                conditional.WhenTrue,
                target
            ) &&
                IsNestedLambdaResultShapeCompatible(conditional.WhenFalse, target)
            case ifExpression is IfExpressionSyntax: IsNestedLambdaResultShapeCompatible(
                ifExpression.ThenBlock,
                target
            ) &&
                (
                    ifExpression.ElseExpression == nil ||
                        IsNestedLambdaResultShapeCompatible(ifExpression.ElseExpression, target)
                )
            case ifLetExpression is IfLetExpressionSyntax: IsNestedLambdaResultShapeCompatible(
                ifLetExpression.ThenBlock,
                target
            ) &&
                (
                    ifLetExpression.ElseExpression == nil ||
                        IsNestedLambdaResultShapeCompatible(ifLetExpression.ElseExpression, target)
                )
            case switchExpression is SwitchExpressionSyntax: switchExpression.Arms.All(
                (arm SwitchExpressionArmSyntax) -> IsNestedLambdaResultShapeCompatible(arm.Result, target)
            )
            case binary is BinaryExpressionSyntax when binary
                .OperatorToken
                .Kind == SyntaxKind.QuestionQuestionToken: IsNestedLambdaResultShapeCompatible(binary.Left, target) &&
                IsNestedLambdaResultShapeCompatible(binary.Right, target)
            default: true
        }
    }

    /// Issue #1552: describes a null-safety overload-resolution failure — a
    /// nullable-reference argument at (cref:Index) that no applicable
    /// overload can accept without dropping the `?`. Carries the argument
    /// and parameter types so the call site can emit GS0154 at the argument.
    internal class NullSafetyArgumentMismatch {
        init(index int32, argType TypeSymbol, paramType TypeSymbol, paramName string, candidate FunctionSymbol? = nil) {
            Index = index
            ArgType = argType
            ParamType = paramType
            ParamName = paramName
            Candidate = candidate
        }

        prop Index int32 {
            get;
        }

        prop ArgType TypeSymbol {
            get;
        }

        prop ParamType TypeSymbol {
            get;
        }

        prop ParamName string {
            get;
        }

        prop Candidate FunctionSymbol? {
            get;
        }
    }

    /// Issue #1632: memoizing wrapper over (cref:TryInferCandidateSubstitution),
    /// keyed by candidate. Within a single (cref:SelectBestUserOverloadCore)
    /// call the #1124 applicability filter and the Phase-2 scoring pass both
    /// infer the same generic candidate's substitution from the identical
    /// [`boundArguments`](paramref)/[`argumentCount`](paramref)/[`argumentNames`](paramref) inputs;
    /// caching here runs unification once per candidate instead of twice.
    private func GetCachedCandidateSubstitution(
        candidate FunctionSymbol,
        boundArguments ImmutableArray[BoundExpression].Builder,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        cache Dictionary[FunctionSymbol, (Ok bool, Substitution Dictionary[TypeParameterSymbol, TypeSymbol])],
        out substitution Dictionary[TypeParameterSymbol, TypeSymbol],
        releasedRanking bool = false
    ) bool {
        if cache.TryGetValue(candidate, out var cached) {
            substitution = cached.Substitution
            return cached.Ok
        }
        let ok = TryInferCandidateSubstitution(
            candidate,
            boundArguments,
            argumentCount,
            argumentNames,
            out substitution,
            releasedRanking: releasedRanking
        )
        cache[candidate] = (ok, substitution)
        return ok
    }

    private func TryGetUnconstrainedNullableIteratorTypeParameter(
        candidates ImmutableArray[FunctionSymbol],
        boundArguments ImmutableArray[BoundExpression].Builder,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        explicitTypeArguments ImmutableArray[TypeSymbol],
        out typeParameter TypeParameterSymbol?
    ) bool {
        typeParameter = nil
        if candidates.Length < 2 {
            return false
        }
        let declaration = candidates[0].Declaration
        var hasReferenceVariant = false
        var hasValueVariant = false
        for candidate in candidates {
            if !object.ReferenceEquals(candidate.Declaration, declaration) {
                return false
            }
            let specializedTarget TypeParameterSymbol? = switch candidate.Type {
                case sequence_ is SequenceTypeSymbol when sequence_.ElementType.TryGetStatedNullableUnderlying(
                    out var seqUnderlying
                ): seqUnderlying as TypeParameterSymbol
                case sequence_ is AsyncSequenceTypeSymbol when sequence_.ElementType.TryGetStatedNullableUnderlying(
                    out var asyncSeqUnderlying
                ): asyncSeqUnderlying as TypeParameterSymbol
                default: default(TypeParameterSymbol?)
            }
            if specializedTarget == nil {
                return false
            }
            var callerType TypeSymbol?
            if !explicitTypeArguments.IsDefaultOrEmpty {
                if specializedTarget.Ordinal >= explicitTypeArguments.Length {
                    return false
                }
                callerType = explicitTypeArguments[specializedTarget.Ordinal]
            } else if !TryInferCandidateSubstitution(
                candidate,
                boundArguments,
                argumentCount,
                argumentNames,
                out var substitution
            ) ||
                !substitution.TryGetValue(specializedTarget, out callerType) {
                return false
            }
            if callerType is not TypeParameterSymbol callerTypeParameter {
                return false
            }
            typeParameter = callerTypeParameter
            hasReferenceVariant |= candidate.NullableSequenceSpecialization == NullableSequenceSpecializationKind.ReferenceType
            hasValueVariant |= candidate.NullableSequenceSpecialization == NullableSequenceSpecializationKind.ValueType
        }
        return hasReferenceVariant && hasValueVariant
    }

    /// Computes the method-type-parameter substitution inferred from the
    /// supplied argument types for a generic [`candidate`](paramref), and
    /// reports whether every type parameter received a binding. Shared by the
    /// #1124 applicability filter ((cref:GetCachedCandidateSubstitution))
    /// and the Phase-2 exact-match scoring, which substitutes the inferred
    /// bindings into each open delegate parameter type so a value-returning
    /// delegate/method-group argument prefers the `(...)->TResult` overload over
    /// the `(...)->void` one (issue #1531 control).
    /// Named arguments contribute to their mapped fixed or variadic slots, not their source positions.
    private func TryInferCandidateSubstitution(
        candidate FunctionSymbol,
        boundArguments ImmutableArray[BoundExpression].Builder,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        out substitution Dictionary[TypeParameterSymbol, TypeSymbol],
        receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
        releasedRanking bool = false
    ) bool -> TryInferCandidateSubstitutionCore(
        candidate,
        boundArguments,
        argumentCount,
        argumentNames,
        receiverSubstitution,
        requireAllBound: true,
        out substitution,
        releasedRanking: releasedRanking
    )

    private func TryInferCandidateSubstitutionCore(
        candidate FunctionSymbol,
        boundArguments ImmutableArray[BoundExpression].Builder,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        requireAllBound bool,
        out substitution Dictionary[TypeParameterSymbol, TypeSymbol],
        inferFromOutput bool = true,
        releasedRanking bool = false
    ) bool {
        substitution = Dictionary[TypeParameterSymbol, TypeSymbol]()
        if !candidate.IsGeneric {
            return true
        }
        if receiverSubstitution != nil {
            for pair in receiverSubstitution {
                substitution[pair.Key] = pair.Value
            }
        }
        SeedFixedOwnerTypeParameters(
            (candidate.ContainingType as InterfaceSymbol) ?? candidate.StaticOwnerType ?? candidate.ReceiverType,
            substitution
        )
        let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let paramLen = candidate.Parameters.Length - parameterOffset
        let isVariadic = paramLen > 0 && candidate.Parameters[candidate.Parameters.Length - 1].IsVariadic
        let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
        let fixedArguments = [fixedParamCount]BoundExpression?
        let trailingArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        for var i = 0; i < argumentCount && i < boundArguments.Count; i++ {
            let slot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
            if slot < 0 {
                return false
            }
            if isVariadic && slot >= fixedParamCount {
                trailingArguments.Add(boundArguments[i])
            } else if slot < fixedParamCount {
                fixedArguments[slot] = boundArguments[i]
            } else {
                return false
            }
        }
        for var i = 0; i < fixedArguments.Length; i++ {
            let argument = fixedArguments[i]
            let argType TypeSymbol? = argument?.Type
            if argument == nil || argType == nil {
                continue
            }
            let parameter = candidate.Parameters[i + parameterOffset]
            inferTypeArguments(parameter.Type, RefCapabilities.GetInferenceType(parameter, argument), substitution)
        }
        if isVariadic &&
            trailingArguments.Count > 0 &&
            VariadicCarriers.GetElementType(candidate.Parameters[candidate.Parameters.Length - 1].Type) != TypeSymbol
                .Error {
            InferVariadicArguments(
                candidate.Parameters[candidate.Parameters.Length - 1].Type,
                trailingArguments.ToImmutable(),
                0,
                substitution
            )
        }
        // Retry unbound method type parameters through method-group and lambda
        // arguments, matching BindUserInstanceCall (#3760, #6283, #6788).
        if releasedRanking {
            if HasUnboundTypeParameter(candidate.TypeParameters, substitution) {
                for var i = 0; i < fixedArguments.Length; i++ {
                    if fixedArguments[i] is {} methodGroupArg {
                        InferFromUserMethodGroupArgument(
                            candidate.Parameters[i + parameterOffset].Type,
                            methodGroupArg,
                            substitution
                        )
                    }
                }
            }
        } else if inferFromOutput {
            InferFromOutputArguments(
                candidate.TypeParameters,
                fixedArguments.Length,
                (i int32) -> candidate.Parameters[i + parameterOffset].Type,
                (i int32) -> fixedArguments[i],
                substitution
            )
        }
        if requireAllBound {
            for tp in candidate.TypeParameters {
                if !substitution.ContainsKey(tp) {
                    return false
                }
            }
        }
        return true
    }

    /// Issue #1531 control: returns `true` when
    /// [`argType`](paramref) is a value-returning delegate/function type
    /// and [`paramType`](paramref) is a delegate parameter whose return
    /// type is (or, via [`candSubstitution`](paramref), closes to)
    /// `void` — i.e. the argument's result would be discarded. Used to
    /// prefer a sibling `(...)->TResult` overload over a
    /// `(...)->void` one when a value-returning argument is supplied.
    private func IsValueReturnDiscardedToVoidDelegate(
        argType TypeSymbol?,
        paramType TypeSymbol?,
        candSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]?
    ) bool {
        if argType is not FunctionTypeSymbol argFn ||
            paramType == nil ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out var paramFn) ||
            paramFn == nil ||
            argFn.ParameterTypes.Length != paramFn.ParameterTypes.Length {
            return false
        }
        let argReturn TypeSymbol? = argFn.ReturnType
        if argReturn == nil || argReturn == TypeSymbol.Void || argReturn == TypeSymbol.Error {
            return false
        }
        var paramReturn TypeSymbol? = paramFn.ReturnType
        if candSubstitution != nil && paramReturn != nil && TypeSymbol.ContainsTypeParameter(paramReturn) {
            paramReturn = substituteType(paramReturn, candSubstitution) ?? paramReturn
        }
        return paramReturn == TypeSymbol.Void
    }

    private func IsRefKindApplicable(
        candidate FunctionSymbol,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        callSyntax CallExpressionSyntax?,
        receiverPrepended bool = false
    ) bool {
        let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let paramLen = candidate.Parameters.Length - parameterOffset
        let isVariadic = paramLen > 0 && candidate.Parameters[candidate.Parameters.Length - 1].IsVariadic
        let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
        let count = Math.Min(argumentCount, boundArguments.Count)
        for var i = 0; i < count; i++ {
            let parameterSlot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
            if parameterSlot < 0 {
                return false
            }
            let argument = boundArguments[i]
            let rawCallArgSyntax = GetCallArgumentSyntax(callSyntax, i, receiverPrepended)
            let argumentSyntax = if rawCallArgSyntax != nil {
                UnwrapNamedArgumentValue(rawCallArgSyntax)
            } else {
                argument?.Syntax as ExpressionSyntax
            }
            let explicitRefKind = if argumentSyntax is RefArgumentExpressionSyntax refArgument {
                getRefKindFromModifier(refArgument.RefKindModifier)
            } else {
                RefKind.None
            }
            let isByRefArgument = explicitRefKind != RefKind.None || argument?.Type is ByRefTypeSymbol
            if isVariadic && parameterSlot >= fixedParamCount {
                if isByRefArgument {
                    return false
                }
                continue
            }
            let parameter = candidate.Parameters[parameterSlot + parameterOffset]
            if parameter.RefKind == RefKind.None {
                if isByRefArgument {
                    return false
                }
                continue
            }
            if explicitRefKind != RefKind.None && explicitRefKind != parameter.RefKind {
                return false
            }
            let hasAddress = isByRefArgument ||
                argument is BoundAddressOfExpression ||
                argument is BoundConditionalAddressExpression
            if hasAddress &&
                !RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                argument != nil &&
                RefCapabilities.IsReadOnlyStorage(argument) {
                return false
            }
            if !hasAddress && !RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                return false
            }
        }
        return true
    }

    shared {
        /// Issue #4043: pairs a positional type-argument list with the type
        /// parameters it closes, so a DEPENDENT bound
        /// (`[TBase, TDerived TBase]`) can be answered on the whole vector.
        /// Returns `null` when the two do not line up — the
        /// constraint check then falls back to its pre-#4043 per-position answer
        /// rather than reading a mismatched map.
        /// @param typeParameters The candidate's type parameters, in order.
        /// @param typeArguments The supplied type arguments, in the same order.
        /// @param owner Optional owner type whose fixed type arguments seed the vector.
        /// @returns The positional map, or `null`.
        internal func BuildTypeArgumentVector(
            typeParameters ImmutableArray[TypeParameterSymbol],
            typeArguments ImmutableArray[TypeSymbol],
            owner TypeSymbol? = nil
        ) IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]? {
            if typeParameters.IsDefaultOrEmpty ||
                typeArguments.IsDefaultOrEmpty ||
                typeParameters.Length != typeArguments.Length {
                return nil
            }
            let vector = Dictionary[TypeParameterSymbol, TypeSymbol](typeParameters.Length)
            if owner != nil {
                SeedFixedOwnerTypeParameters(owner, vector)
            }
            for var i = 0; i < typeParameters.Length; i++ {
                if typeArguments[i] != nil {
                    vector[typeParameters[i]] = typeArguments[i]
                }
            }
            return vector
        }

        /// Issue #2172 / #6466: returns `true` when [`candidate`](paramref) has an
        /// OPEN delegate parameter shaped `(...) -> Task[TResult]` where
        /// [`other`](paramref) is shaped `(...) -> TResult` at a task-returning-lambda slot.
        private func IsBetterTaskShapedDelegateForTaskLambda(
            candidate UserCandidateRankData,
            other UserCandidateRankData,
            boundArguments ImmutableArray[BoundExpression].Builder
        ) bool {
            var hasBetter = false
            for var argIndex = 0; argIndex < boundArguments.Count; argIndex++ {
                if !(boundArguments[argIndex]?.Type is FunctionTypeSymbol argFn) ||
                    !IsTaskReturnTypeSymbol(argFn.ReturnType) {
                    continue
                }
                let candidateOpen = if argIndex < candidate.OpenParamTypes.Length {
                    candidate.OpenParamTypes[argIndex]
                } else {
                    default(TypeSymbol?)
                }
                let otherOpen = if argIndex < other.OpenParamTypes.Length {
                    other.OpenParamTypes[argIndex]
                } else {
                    default(TypeSymbol?)
                }
                let candidateTaskShaped = candidateOpen is FunctionTypeSymbol candFn &&
                    IsTaskReturnTypeSymbol(candFn.ReturnType)
                let candidateBareTypeParam = candidateOpen is FunctionTypeSymbol candBareFn &&
                    candBareFn.ReturnType is TypeParameterSymbol
                let otherTaskShaped = otherOpen is FunctionTypeSymbol otherFn &&
                    IsTaskReturnTypeSymbol(otherFn.ReturnType)
                let otherBareTypeParam = otherOpen is FunctionTypeSymbol otherBareFn &&
                    otherBareFn.ReturnType is TypeParameterSymbol
                if candidateTaskShaped && otherBareTypeParam {
                    hasBetter = true
                } else if otherTaskShaped && candidateBareTypeParam {
                    return false
                }
            }
            return hasBetter
        }

        /// Issue #2172: whether [`type`](paramref) is
        /// `System.Threading.Tasks.Task`/`Task<T>` (or the
        /// `ValueTask` equivalents). Detected via the erased CLR type so it
        /// also matches an open construction like `Task[T]` (whose closed CLR
        /// form is `Task<object>`).
        private func IsTaskReturnTypeSymbol(type TypeSymbol) bool ->
        MemberLookupHandleQueries.IsTaskShapedReturnImported(type)

        /// Issue #1631: C# §7.5.3.2 "better function member" pairwise comparison —
        /// mirrors `ClrOverloadResolution.IsAtLeastAsGoodAs` for user-symbolic
        /// candidates. Returns `true` when [`a`](paramref) is
        /// not worse than [`b`](paramref) on any argument and strictly better
        /// on at least one.
        private func IsUserCandidateAtLeastAsGoodAs(
            a UserCandidateRankData,
            b UserCandidateRankData,
            argTypes []TypeSymbol?,
            anonymousFunctionArgs []bool,
            releasedRanking bool
        ) bool {
            var hasStrictlyBetter = false
            for var i = 0; i < a.Kinds.Length; i++ {
                let cmp = CompareUserConversions(
                    a.Kinds[i],
                    a.ParamTypes[i],
                    a.IsTailSlot[i],
                    b.Kinds[i],
                    b.ParamTypes[i],
                    b.IsTailSlot[i],
                    argTypes[i],
                    anonymousFunctionArgs[i],
                    releasedRanking
                )
                if cmp > 0 {
                    return false
                }
                if cmp < 0 {
                    hasStrictlyBetter = true
                }
            }
            return hasStrictlyBetter
        }

        private func CompareTiedUserCandidates(
            w UserCandidateRankData,
            o UserCandidateRankData,
            releasedRanking bool
        ) int32 {
            let wHasDef = w.DefaultsUsed > 0
            let forms = ClrOverloadResolution.CompareTiedFunctionForms(
                w.Candidate.IsGeneric,
                w.IsExpanded,
                wHasDef,
                o.Candidate.IsGeneric,
                o.IsExpanded,
                o.DefaultsUsed > 0
            )
            if forms != 0 {
                return forms
            }
            if !w.IsExpanded {
                if w.DefaultsUsed != o.DefaultsUsed {
                    return if w.DefaultsUsed < o.DefaultsUsed { 1 } else { -1 }
                }
                if w.IsVariadic != o.IsVariadic {
                    return if !w.IsVariadic { 1 } else { -1 }
                }
                return if releasedRanking { 0 } else { CompareOpenParameterSpecificity(w, o) }
            }
            if !wHasDef {
                let wParams = w
                    .Candidate
                    .Parameters
                    .Length - (if w.Candidate.ExplicitReceiverParameter == nil { 0 } else { 1 })
                let oParams = o
                    .Candidate
                    .Parameters
                    .Length - (if o.Candidate.ExplicitReceiverParameter == nil { 0 } else { 1 })
                if wParams != oParams {
                    return if wParams > oParams { 1 } else { -1 }
                }
            }
            return if releasedRanking { 0 } else { CompareOpenParameterSpecificity(w, o) }
        }

        /// C# §12.6.4.3: when the substituted parameter types tie, the candidate
        /// whose original (uninstantiated) parameter types are more specific
        /// wins, so `Add[T](f Func[IServiceProvider, T])` beats `Add[T](x T)`.
        private func CompareOpenParameterSpecificity(w UserCandidateRankData, o UserCandidateRankData) int32 {
            let count = Math.Min(w.OpenParamTypes.Length, o.OpenParamTypes.Length)
            let wTypes = ImmutableArray.CreateBuilder[TypeSymbol](count)
            let oTypes = ImmutableArray.CreateBuilder[TypeSymbol](count)
            for var i = 0; i < count; i++ {
                if w.OpenParamTypes[i] is {} wType && o.OpenParamTypes[i] is {} oType {
                    wTypes.Add(wType)
                    oTypes.Add(oType)
                }
            }
            return ClrOverloadResolution.CompareAllOpenTypeSpecificity(wTypes.ToImmutable(), oTypes.ToImmutable())
        }

        private func AreUserCandidateConversionsTied(
            a UserCandidateRankData,
            b UserCandidateRankData,
            argTypes []TypeSymbol?,
            anonymousFunctionArgs []bool,
            releasedRanking bool
        ) bool {
            for var i = 0; i < a.Kinds.Length; i++ {
                if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a.ParamTypes[i], b.ParamTypes[i]) ||
                    CompareUserConversions(
                        a.Kinds[i],
                        a.ParamTypes[i],
                        a.IsTailSlot[i],
                        b.Kinds[i],
                        b.ParamTypes[i],
                        b.IsTailSlot[i],
                        argTypes[i],
                        anonymousFunctionArgs[i],
                        releasedRanking
                    ) != 0 {
                    return false
                }
            }
            return true
        }

        /// Issue #1631: compares two candidate conversions for the SAME argument,
        /// mirroring `ClrOverloadResolution.CompareConversions`. Different
        /// (cref:ClrOverloadResolution.ImplicitConversionKind)s rank by their declared ordinal
        /// (lower is better); same-kind numeric widenings tie-break via the
        /// shared (cref:ClrOverloadResolution.CompareNumericTargets) "better
        /// conversion target" rule (C# §7.5.3.4), reusing the exact CLR-path
        /// helper rather than reimplementing the numeric/signed-vs-unsigned
        /// lattice a second time.
        internal func CompareExtensionReceiverConversions(
            conversions ConversionClassifier,
            source TypeSymbol,
            paramA TypeSymbol,
            paramB TypeSymbol
        ) int32 {
            let ka = ClassifyUserArgumentConversionKindCore(conversions, source, paramA)
            let kb = ClassifyUserArgumentConversionKindCore(conversions, source, paramB)
            return CompareUserConversions(ka, paramA, tailA: false, kb, paramB, tailB: false, source)
        }

        private func ClassifyUserArgumentConversionKindCore(
            conversions ConversionClassifier,
            argType TypeSymbol?,
            paramType TypeSymbol?
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            if argType == nil || paramType == nil {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if argType == paramType ||
                DeclarationBinder.TypeSignaturesEquivalent(argType, paramType) ||
                (
                    argType is ImportedTypeSymbol &&
                        paramType is FunctionTypeSymbol &&
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(argType, paramType)
                ) {
                return ClrOverloadResolution.ImplicitConversionKind.Identity
            }
            if Conversion.Classify(argType, paramType).IsStructuralProjection {
                return if conversions.HasUserDefinedImplicitConversion(argType, paramType) {
                    ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                } else {
                    ClrOverloadResolution.ImplicitConversionKind.StructuralProjection
                }
            }
            if !IsNumericPrimitive(argType) &&
                !IsNumericPrimitive(paramType) &&
                conversions.HasUserDefinedImplicitConversion(argType, paramType) {
                return ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
            }
            if paramType.TryGetStatedNullableUnderlying(out var nullableParamUnderlying) &&
                argType == nullableParamUnderlying {
                if NullableLifting.IsValueTypeNullable(paramType) {
                    return ClrOverloadResolution.ImplicitConversionKind.NullableWrap
                }
                return ClrOverloadResolution.ImplicitConversionKind.Reference
            }
            if CallBindingHandleQueries.TryGetNumericPrimitiveFullNameUnwrappingValueNullable(
                argType,
                out var argFullName
            ) &&
                CallBindingHandleQueries.TryGetNumericPrimitiveFullNameUnwrappingValueNullable(
                    paramType,
                    out var paramFullName
                ) &&
                NumericWideningLattice.IsWidening(argFullName, paramFullName) {
                return ClrOverloadResolution.ImplicitConversionKind.NumericWidening
            }
            return ClrOverloadResolution.ImplicitConversionKind.Reference
        }

        private func CompareUserConversions(
            ka ClrOverloadResolution.ImplicitConversionKind,
            paramA TypeSymbol?,
            tailA bool,
            kb ClrOverloadResolution.ImplicitConversionKind,
            paramB TypeSymbol?,
            tailB bool,
            source TypeSymbol?,
            sourceIsAnonymousFunction bool = false,
            releasedRanking bool = false
        ) int32 {
            // ADR-0186 §3's tie-break, stated here because it cannot fall out of
            // the ranking below. A `T!` argument is applicable to a `T` parameter
            // and to a `T?` parameter, and when both apply the `T` parameter wins
            // — "the tie-break that keeps a platform argument behaving like the
            // non-null value it usually is."
            //
            // The ranking below cannot decide it: every conversion kind here is
            // derived from CLR types, and `string`, `string?` and `string!` are
            // one CLR type (§1), so both candidates land in the same bucket and
            // tie. Nor could the classifier decide it by making `T! -> T?` an
            // identity conversion, which is the shape that looks natural: identity
            // beats implicit in this comparison, so that would select `T?` —
            // exactly backwards — and it would also stop §4's check from ever
            // materialising (see `Conversion.PlatformChecked`).
            //
            // ADR-0186 open question 10 records that this is the one place the
            // design reproduces failure mode 5's *shape* — the same line selecting
            // a different method by typing — and accepts it deliberately: the `T`
            // overload is the one a non-nilable argument would have picked, and
            // CLR metadata cannot express such a pair, so no imported API moves.
            let platformTieBreak = ComparePlatformArgumentTargets(source, paramA, paramB)
            if platformTieBreak != 0 {
                return platformTieBreak
            }
            // Issue #6705: a function argument ranks by its return type, and a tie stays a tie.
            if CallBindingHandleQueries.CompareFunctionArgumentTargets(
                source,
                sourceIsAnonymousFunction,
                paramA,
                paramB
            ) is {} functionTarget {
                return functionTarget
            }
            // Issue #1631 (B1'): per C# §7.5.3.2, "non-expanded form preferred
            // over expanded form" is a LATE tie-break applied only when per-arg
            // betterness is otherwise tied across every argument — it is not a
            // per-arg override. Per-arg comparison must rank purely on each
            // side's own conversion kind (e.g. an exact element-type match on a
            // variadic tail slot legitimately beats a widening conversion on a
            // normal-form slot). Phase 2c (prefer non-variadic) applies the
            // actual tie-break once all per-arg comparisons agree.
            let numericTarget = CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                paramA,
                paramB,
                source
            )
            if numericTarget != 0 {
                return numericTarget
            }
            if ka == ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit &&
                kb == ClrOverloadResolution.ImplicitConversionKind.Reference &&
                paramA != nil &&
                paramB != nil &&
                IsNullTolerantObjectTarget(paramB) &&
                !IsNullTolerantObjectTarget(paramA) {
                return -1
            }
            if kb == ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit &&
                ka == ClrOverloadResolution.ImplicitConversionKind.Reference &&
                paramA != nil &&
                paramB != nil &&
                IsNullTolerantObjectTarget(paramA) &&
                !IsNullTolerantObjectTarget(paramB) {
                return 1
            }
            if ka != kb {
                return (int32(ka)).CompareTo(int32(kb))
            }
            if ka == ClrOverloadResolution.ImplicitConversionKind.NumericWidening {
                return CallBindingHandleQueries.CompareNumericTargetsForSymbols(paramA, paramB, source)
            }
            // Issue #2146: reference "better conversion target" tie-break
            // (C# §7.5.3.2 / §7.5.3.4). When both conversions for the same argument
            // fold into the Reference bucket (both are non-identity implicit
            // reference/boxing/interface conversions, e.g. Dog->object vs
            // Dog->Animal, or Type->object vs Type->Type?), the previous code tied
            // (returned 0) and the call was reported ambiguous (GS0160) even though
            // C# prefers the MORE DERIVED target. Apply the reference-type rule:
            // target T1 is a better conversion target than T2 when an implicit
            // conversion exists from T1 to T2 but not from T2 to T1. That makes the
            // more-derived reference parameter win (Animal over object; Type? over
            // object). If neither target converts to the other (genuinely unrelated
            // reference types), leave the tie (0) so real ambiguity is preserved.
            if ka == ClrOverloadResolution.ImplicitConversionKind.Reference &&
                paramA != nil &&
                paramB != nil &&
                !object.ReferenceEquals(paramA, paramB) {
                return CompareReferenceTargets(paramA, paramB, releasedRanking)
            }
            // Issue #3866: the user-symbolic path was missing the UserDefinedImplicit
            // arm that `ClrOverloadResolution.CompareConversions` has had since
            // Stream E. `ClassifyUserArgumentConversionKind` reports
            // UserDefinedImplicit for BOTH `Wrapped -> Payload` (a real
            // `op_Implicit`) and `Wrapped -> object` (where the operator is merely
            // one of several routes and boxing would do), so the two candidates
            // landed in the same bucket, tied at 0 and reported a spurious GS0160
            // where C# §12.6.4.5 prefers the better conversion TARGET. Payload
            // converts implicitly to object and object does not convert back, so
            // Payload wins; genuinely unrelated targets still tie and stay
            // ambiguous.
            if ka == ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit &&
                paramA != nil &&
                paramB != nil &&
                !object.ReferenceEquals(paramA, paramB) {
                return CompareReferenceTargets(paramA, paramB, releasedRanking)
            }
            return 0
        }

        /// ADR-0186 §3: for a `T!` argument, a non-null `T` parameter
        /// beats a `T?` parameter over the same underlying type.
        ///
        /// Scoped as narrowly as the rule is: it fires only when the argument is
        /// platform-typed and the two candidate parameters are exactly `U`
        /// and `U?` over one underlying. Any other pair — including
        /// `U` against an unrelated `V`, and every pair at all while
        /// `--nullability=platform-types` is off, since nothing constructs a
        /// platform type then — is left to the ordinary ranking below.
        /// @param source The argument's static type.
        /// @param targetA The first candidate's parameter type.
        /// @param targetB The second candidate's parameter type.
        /// @returns Negative when A wins, positive when B wins, 0 when the rule does not apply.
        private func ComparePlatformArgumentTargets(
            source TypeSymbol?,
            targetA TypeSymbol?,
            targetB TypeSymbol?
        ) int32 {
            if source?.ReferenceNullability != ReferenceNullabilityKind.Platform || targetA == nil || targetB == nil {
                return 0
            }
            if !targetA.IsStatedNullable &&
                targetB.TryGetStatedNullableUnderlying(out var nilableBUnderlying) &&
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(targetA, nilableBUnderlying) {
                return -1
            }
            if !targetB.IsStatedNullable &&
                targetA.TryGetStatedNullableUnderlying(out var nilableAUnderlying) &&
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(targetB, nilableAUnderlying) {
                return 1
            }
            return 0
        }

        /// Issue #2146: implements the C# §7.5.3.4 "better conversion target" rule
        /// for reference-type targets. Returns a negative value when
        /// [`targetA`](paramref) is the better (more-derived) target, positive
        /// when [`targetB`](paramref) is, and 0 when the two targets are
        /// unrelated (neither implicitly converts to the other) — preserving genuine
        /// ambiguity. Convertibility is probed one-directionally via
        /// (cref:Conversion.Classify) rather than hand-rolled type checks so
        /// user classes, interfaces, and imported/BCL reference types are all
        /// handled uniformly.
        private func CompareReferenceTargets(targetA TypeSymbol, targetB TypeSymbol, releasedRanking bool) int32 {
            // Finite insertion coverage is not a nominal target-type relation.
            let aToB = if targetA != targetB && NativeProtocolOperations.GetProtocol(targetB) != nil {
                Conversion.None
            } else {
                Conversion.Classify(targetA, targetB)
            }
            let bToA = if targetA != targetB && NativeProtocolOperations.GetProtocol(targetA) != nil {
                Conversion.None
            } else {
                Conversion.Classify(targetB, targetA)
            }
            var aToBImplicit = aToB.IsImplicit && !aToB.IsIdentity
            var bToAImplicit = bToA.IsImplicit && !bToA.IsIdentity
            // The release's target comparison also saw the reference relation
            // of the backing types. This comparison never authorizes a conversion.
            if releasedRanking &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(targetA, out _) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(targetB, out _) &&
                Conversion.ShareImportedGenericDefinition(targetA, targetB) &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(targetA) is {} aBacking &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(targetB) is {} bBacking {
                if aToB.IsIdentity || bToA.IsIdentity || ClrTypeUtilities.AreSame(aBacking, bBacking) {
                    return 0
                }
                aToBImplicit |= ClrTypeUtilities.IsAssignableByName(bBacking, aBacking)
                bToAImplicit |= ClrTypeUtilities.IsAssignableByName(aBacking, bBacking)
            }
            if aToBImplicit && !bToAImplicit {
                // A converts to B but not vice versa => A is more derived => A better.
                return -1
            }
            if bToAImplicit && !aToBImplicit {
                return 1
            }
            return 0
        }

        private func IsNumericPrimitive(type TypeSymbol) bool ->
        ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(type, out _)

        private func IsNullTolerantObjectTarget(type TypeSymbol) bool {
            let current = type.UnwrapAnyNullability()
            return object.Equals(current, TypeSymbol.Object) || ConversionMetadataHelpers.IsObjectType(current)
        }

        /// Issue #1154: returns `true` when [`argumentNames`](paramref)
        /// carries any non-null positional name. When named arguments are present the
        /// positional index→parameter mapping used by the convertibility filter is
        /// unreliable, so the filter is skipped entirely for that call.
        private func HasNamedArguments(argumentNames ImmutableArray[string]) bool {
            if argumentNames.IsDefault {
                return false
            }
            for var i = 0; i < argumentNames.Length; i++ {
                if argumentNames[i] != nil {
                    return true
                }
            }
            return false
        }

        /// True when a single trailing argument already IS the variadic carrier
        /// (`f(existingSlice)`), so the call binds in NORMAL form and the
        /// per-element tail check must not run.
        /// @remarks This was a `==` test on the two (cref:TypeSymbol)s. Neither
        /// (cref:TypeSymbol) nor (cref:Symbol) declares an
        /// `operator ==`, so that is REFERENCE identity — it only ever
        /// succeeded when the argument's type symbol was literally the same
        /// instance as the parameter's. The `[]string` a carrier is declared
        /// with and the `string[]` read back from CLR metadata denote the same
        /// runtime type but are built on different paths, so
        /// `f(Environment.GetCommandLineArgs())` failed the pass-through test, fell
        /// into the element loop, failed `string[] -> string`, and the candidate was
        /// dropped as non-convertible. When EVERY candidate is dropped the caller
        /// keeps the unfiltered set and ranks it, so two variadic siblings tie and
        /// the call is reported ambiguous (GS0160) instead of binding.
        /// Classify the conversion instead: an identity or implicit conversion to
        /// the carrier is exactly what "the argument already is the carrier" means,
        /// and it is the same test the final argument coercion applies.
        /// @param conversions The ordinary argument conversion classifier.
        /// @param argument The single trailing argument.
        /// @param carrierType The candidate's variadic carrier parameter type.
        /// @returns `true` when the argument binds as the carrier itself.
        private func IsVariadicCarrierPassThrough(
            conversions ConversionClassifier,
            argument BoundExpression,
            carrierType TypeSymbol
        ) bool {
            let argument = conversions.ResolveReboundSibling(argument)
            let conversion = conversions.ClassifyArgumentConversion(argument, carrierType)
            return (conversion.Exists && (conversion.IsIdentity || conversion.IsImplicit)) ||
                conversions.CanApplyUserDefinedImplicitArgumentConversion(argument, carrierType)
        }

        private func HasSameAsyncLambdaResultShape(argumentType TypeSymbol?, parameterType TypeSymbol) bool {
            if argumentType is not FunctionTypeSymbol argumentFunction ||
                !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterType, out var targetFunction) ||
                !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(
                    argumentFunction.ReturnType,
                    out var argumentResult
                ) ||
                !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(targetFunction.ReturnType, out var targetResult) {
                return false
            }
            return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(argumentResult, targetResult)
        }

        private func TryBoundLambdaBodyNeverCompletes(argument BoundExpression?) bool -> argument != nil &&
            LambdaBinder.TryGetFunctionLiteral(argument, out var literal) &&
            ControlFlowGraph.AllPathsReturn(BodyFacts.LowerLambdaBody(literal.Body))

        private func IsObviouslyNonCompleting(block BlockExpressionSyntax) bool -> IsObviouslyNonCompleting(
            block.Statements.LastOrDefault()
        )

        private func IsObviouslyNonCompleting(statement StatementSyntax?) bool -> switch statement {
            case _ is ThrowStatementSyntax: true
            case block is BlockStatementSyntax: IsObviouslyNonCompleting(block.Statements.LastOrDefault())
            case conditional is IfStatementSyntax when conditional.ElseClause != nil: IsObviouslyNonCompleting(
                conditional.ThenStatement
            ) &&
                IsObviouslyNonCompleting(conditional.ElseClause!!.ElseStatement)
            case loop is ForInfiniteStatementSyntax: !ContainsPotentialLoopExit(loop.Body, loopLabel: nil)
            case loop is WhileStatementSyntax when IsConstantTrue(loop.Condition): !ContainsPotentialLoopExit(
                loop.Body,
                loopLabel: nil
            )
            case loop is DoWhileStatementSyntax when IsConstantTrue(loop.Condition): !ContainsPotentialLoopExit(
                loop.Body,
                loopLabel: nil
            )
            case LabeledStatementSyntax{
                Statement: ForInfiniteStatementSyntax loop
            } labeledLoop: !ContainsPotentialLoopExit(loop.Body, labeledLoop.LabelIdentifier.ValueText)
            case LabeledStatementSyntax{Statement: WhileStatementSyntax loop} labeledLoop when IsConstantTrue(
                loop.Condition
            ): !ContainsPotentialLoopExit(loop.Body, labeledLoop.LabelIdentifier.ValueText)
            case LabeledStatementSyntax{Statement: DoWhileStatementSyntax loop} labeledLoop when IsConstantTrue(
                loop.Condition
            ): !ContainsPotentialLoopExit(loop.Body, labeledLoop.LabelIdentifier.ValueText)
            default: false
        }

        private func ContainsPotentialLoopExit(body StatementSyntax, loopLabel string?) bool {
            let localGotoLabels = CollectGotoLabels(body)
            let stack = Stack[(Node SyntaxNode, NestedLoopDepth int32)]()
            stack.Push((body, 0))
            while stack.Count > 0 {
                let (node, nestedLoopDepth) = stack.Pop()
                if node is BreakStatementSyntax breakStatement &&
                    (
                        (breakStatement.LabelIdentifier == nil && nestedLoopDepth == 0) ||
                            (
                                breakStatement.LabelIdentifier != nil &&
                                    string.Equals(
                                        breakStatement.LabelIdentifier.ValueText,
                                        loopLabel,
                                        StringComparison.Ordinal
                                    )
                            )
                    ) {
                    return true
                }
                if node is GotoStatementSyntax gotoStatement &&
                    !localGotoLabels.Contains(gotoStatement.LabelIdentifier.ValueText) {
                    return true
                }
                if !object.ReferenceEquals(node, body) &&
                    (node is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax or FunctionDeclarationSyntax) {
                    continue
                }
                let childLoopDepth = nestedLoopDepth +
                    (if IsLoopSyntax(node) && !object.ReferenceEquals(node, body) { 1 } else { 0 })
                for child in node.GetChildren() {
                    stack.Push((child, childLoopDepth))
                }
            }
            return false
        }

        private func CollectGotoLabels(body StatementSyntax) HashSet[string] {
            let labels = HashSet[string](StringComparer.Ordinal)
            let stack = Stack[SyntaxNode]()
            stack.Push(body)
            while stack.Count > 0 {
                let node = stack.Pop()
                if !object.ReferenceEquals(node, body) &&
                    (node is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax or FunctionDeclarationSyntax) {
                    continue
                }
                if node is LabeledStatementSyntax labeled && !IsLoopSyntax(labeled.Statement) {
                    labels.Add(labeled.LabelIdentifier.ValueText)
                }
                for child in node.GetChildren() {
                    stack.Push(child)
                }
            }
            return labels
        }

        private func IsConstantTrue(condition ExpressionSyntax) bool {
            var condition = condition
            while condition is ParenthesizedExpressionSyntax parenthesized {
                condition = parenthesized.Expression
            }
            return condition is LiteralExpressionSyntax && condition.Value is true
        }

        private func IsLoopSyntax(node SyntaxNode) bool -> (
            node.Kind is SyntaxKind.WhileLetStatement or
                SyntaxKind.WhileStatement or
                SyntaxKind.DoWhileStatement or
                SyntaxKind.ForInfiniteStatement or
                SyntaxKind.ForEllipsisStatement or
                SyntaxKind.ForConditionStatement or
                SyntaxKind.ForClauseStatement or
                SyntaxKind.ForRangeStatement or
                SyntaxKind.ForTupleRangeStatement or
                SyntaxKind.AwaitForRangeStatement
        )

        private func IsNonGenericTaskReturnType(type TypeSymbol) bool ->
        CallBindingHandleQueries.IsNonGenericTaskReturnType(type)

        /// Issue #1552: the Kotlin-model null-safety gate used by overload
        /// applicability. Returns `true` when a nullable REFERENCE
        /// argument [`argType`](paramref) (`S?`) must NOT be accepted by
        /// the (non-nullable, non-`object`) reference parameter
        /// [`paramType`](paramref). Passing a nullable reference where a
        /// non-nullable reference is required is an error in G# (the user must write
        /// `!!` or rely on smart-cast narrowing); this mirrors that rule during
        /// overload resolution so the ambiguity/leak paths cannot silently drop the
        /// `?`. The gate deliberately fires ONLY for reference-like nullable
        /// underlyings, so value-type nullables and nullable type-parameter
        /// underlyings are unaffected.
        private func IsNullableReferenceGateRejected(argType TypeSymbol, paramType TypeSymbol) bool {
            if !argType.TryGetStatedNullableUnderlying(out var argUnderlying) {
                return false
            }
            // Only a REFERENCE-like nullable underlying is subject to the gate.
            if !IsReferenceLikeType(argUnderlying) {
                return false
            }
            // A null-tolerant parameter (`object`/`object?` or any nullable target)
            // accepts null, so the gate does not fire.
            if IsNullTolerantParameter(paramType) {
                return false
            }
            // Only reference parameters are gated; a nullable-reference argument to
            // a value-type parameter is already non-convertible via Conversion.
            if !IsReferenceLikeType(paramType) {
                return false
            }
            // Review finding (#3988, Copilot on PR #3999): the gate must only claim
            // that NULLABILITY is the reason the candidate failed. Everything above
            // is a SHAPE test — both sides are reference-like — and shape alone does
            // not establish that dropping the `?` would make the call work. Where it
            // would not, GS0154 names a parameter the argument could never satisfy
            // and prescribes a remedy (`!!`, or narrowing) that cannot possibly
            // help, which is worse than the generic no-applicable-overload answer it
            // displaces. So require that the argument's NON-NULLABLE form actually
            // reaches the parameter; if it does not, decline and let the ordinary
            // diagnostic stand.
            //
            // Measured: `func f(ch chan[string])` / `func f(xs []string)` called
            // with a `chan[T]?` reported `GS0154: Parameter 'ch' requires a value of
            // type 'chan[string]' but was given a value of type 'chan[T]?'` — true
            // as far as it goes, but `!!` makes neither overload applicable. The
            // defect is OLDER than the predicate unification that exposed it here: a
            // `string?` against the same unrelated overload set misattributed
            // identically on the parent commit, through the `ClrType` fallback that
            // has answered for `string` since #1552. Fixing it here repairs both.
            let underlyingConversion = Conversion.Classify(argUnderlying, paramType)
            return underlyingConversion.Exists && (underlyingConversion.IsImplicit || underlyingConversion.IsIdentity)
        }

        /// A parameter is null-tolerant when its declared type accepts nil:
        /// a nullable target (`T?`) or an oblivious platform target (`T!`, #6419).
        private func IsNullTolerantParameter(paramType TypeSymbol) bool -> paramType.ReferenceNullability is
        ReferenceNullabilityKind.Nullable or ReferenceNullabilityKind.Platform

        /// Issue #1552: the reference-like notion used by the null-safety gate.
        /// Issue #3988: this WAS a hand-copied mirror of
        /// (cref:Conversion.IsReferenceLikeTarget) — its own doc comment
        /// said so — and it had drifted. It listed only interfaces, user
        /// `class`es, `string` and the `ClrType` fallback, while
        /// the original had grown arms for every structural shape that IS a
        /// reference type while a type-parameter element leaves its
        /// `ClrType` null: slices, fixed and rectangular arrays, named
        /// delegates, structural function types, reference-constrained type
        /// parameters and (since #3985) channels. A copy whose comment claims to
        /// mirror another is the #3705 shape, so the copy is gone: this now
        /// DELEGATES, and the two answers cannot disagree again.
        /// @remarks The dropped `TypeSymbol.String` arm was already redundant —
        /// `string`'s `ClrType` is `System.String`, a class, so the
        /// delegate's own `ClrType` fallback answers it identically.
        /// @param type The candidate type.
        /// @returns `true` when [`type`](paramref) is reference-like.
        private func IsReferenceLikeType(type TypeSymbol?) bool -> type != nil && Conversion.IsReferenceLikeTarget(type)

        /// Review finding (#3988, Copilot on PR #3999): true when some supplied
        /// argument is a nullable REFERENCE that reaches no candidate's
        /// corresponding parameter in EITHER form — neither as `S?` nor as the
        /// bare `S`. Such a call is not a null-safety failure (dropping the
        /// annotation would not help) and it is not an ambiguity (nothing is
        /// applicable to choose between), so it belongs on the
        /// no-applicable-overload path rather than on GS0160's.
        /// @remarks Deliberately conservative in three ways, so that only the shape the
        /// review raised is diverted. It requires an argument that actually is a
        /// nullable reference; it requires EVERY candidate to reject BOTH forms, so
        /// a set containing even one overload the bare value could reach keeps its
        /// existing diagnostic; and it skips the same candidates
        /// (cref:TryFindNullSafetyArgumentMismatch) skips, so the two agree
        /// about what they are looking at.
        /// @param candidates The arity-applicable candidates.
        /// @param argumentCount The supplied argument count.
        /// @param boundArguments The bound arguments.
        /// @returns `true` when no overload can accept the argument in either form.
        private func HasUnsatisfiableNullableReferenceArgument(
            candidates List[FunctionSymbol]?,
            argumentCount int32,
            boundArguments ImmutableArray[BoundExpression].Builder
        ) bool {
            if candidates == nil || candidates.Count == 0 {
                return false
            }
            let count = Math.Min(argumentCount, boundArguments.Count)
            for var i = 0; i < count; i++ {
                if boundArguments[i]?.Type?.TryGetStatedNullableUnderlying(out var argUnderlying) != true ||
                    !IsReferenceLikeType(argUnderlying) {
                    continue
                }
                var sawCandidate = false
                var everyCandidateRejectsBothForms = true
                for candidate in candidates {
                    if candidate.IsGeneric {
                        continue
                    }
                    let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
                    let paramIndex = i + parameterOffset
                    if paramIndex < 0 || paramIndex >= candidate.Parameters.Length {
                        continue
                    }
                    let parameter = candidate.Parameters[paramIndex]
                    if parameter.RefKind != RefKind.None || parameter.IsVariadic {
                        continue
                    }
                    sawCandidate = true
                    if IsConvertibleForNullSafetyAttribution(boundArguments[i].Type, parameter.Type) ||
                        IsConvertibleForNullSafetyAttribution(argUnderlying, parameter.Type) {
                        everyCandidateRejectsBothForms = false
                        break
                    }
                }
                if sawCandidate && everyCandidateRejectsBothForms {
                    return true
                }
            }
            return false
        }

        /// Whether [`from`](paramref) reaches [`to`](paramref) by an
        /// identity or implicit conversion — the question "would this argument be
        /// applicable here?", asked without the structural-projection allowance so
        /// it matches what the convertibility pass already decided.
        /// @param from The source type.
        /// @param to The parameter type.
        /// @returns `true` when the conversion exists and is implicit or identity.
        private func IsConvertibleForNullSafetyAttribution(from TypeSymbol?, to TypeSymbol?) bool {
            if from == nil || to == nil {
                return false
            }
            let conversion = Conversion.Classify(from, to)
            return conversion.Exists && (conversion.IsImplicit || conversion.IsIdentity)
        }

        /// Issue #1552: when every arity-applicable candidate was filtered out by
        /// the convertibility pass, locate the first supplied argument whose
        /// nullable-reference type is rejected by the null-safety gate against at
        /// least one candidate's parameter at that position. Returns the mismatch so
        /// the caller can emit the same GS0154 the single-candidate path produces
        /// (pointing at the argument), or `null` when the empty set
        /// is not attributable to the null-safety gate.
        private func TryFindNullSafetyArgumentMismatch(
            candidates List[FunctionSymbol],
            argumentCount int32,
            boundArguments ImmutableArray[BoundExpression].Builder
        ) NullSafetyArgumentMismatch? {
            let count = Math.Min(argumentCount, boundArguments.Count)
            for var i = 0; i < count; i++ {
                let argType = boundArguments[i]?.Type
                if argType == nil ||
                    !argType.TryGetStatedNullableUnderlying(out var argUnderlying) ||
                    !IsReferenceLikeType(argUnderlying) {
                    continue
                }
                for candidate in candidates {
                    if candidate.IsGeneric {
                        continue
                    }
                    let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
                    let paramIndex = i + parameterOffset
                    if paramIndex < 0 || paramIndex >= candidate.Parameters.Length {
                        continue
                    }
                    let parameter = candidate.Parameters[paramIndex]
                    if parameter.RefKind != RefKind.None || parameter.IsVariadic {
                        continue
                    }
                    if IsNullableReferenceGateRejected(argType, parameter.Type) {
                        return NullSafetyArgumentMismatch(i, argType, parameter.Type, parameter.Name, candidate)
                    }
                }
            }
            return nil
        }

        /// ADR-0063: returns true when the supplied argument count + names could
        /// reach the parameter list of the candidate.
        ///
        /// Issue #1628: maps a source-order argument index to the parameter slot
        /// (0-based, excluding [`parameterOffset`](paramref)) it actually
        /// binds to on [`candidate`](paramref). A named argument binds to
        /// whichever parameter shares its name — not necessarily its source
        /// position — while an unnamed argument binds positionally. Mirrors the
        /// name→slot resolution (cref:IsApplicableUserCallable) already
        /// validates and `TryReorderUserCallArguments` already performs, so
        /// Phase-2 exact-match scoring ranks the candidate against the parameter
        /// it will really receive the argument on. Returns -1 if the name (already
        /// validated applicable) is not found, which should not happen in practice.
        private func MapArgumentIndexToParameterSlot(
            candidate FunctionSymbol,
            argumentNames ImmutableArray[string],
            argumentIndex int32,
            parameterOffset int32,
            paramLen int32
        ) int32 {
            let name string? = if argumentNames.IsDefault || argumentIndex >= argumentNames.Length {
                default(string?)
            } else {
                argumentNames[argumentIndex]
            }
            if name == nil {
                return argumentIndex
            }
            for var p = 0; p < paramLen; p++ {
                if candidate.Parameters[p + parameterOffset].CallSiteName == name {
                    return p
                }
            }
            return -1
        }

        private func GetSingleVariadicArgumentIndex(
            candidate FunctionSymbol,
            argumentNames ImmutableArray[string],
            argumentCount int32
        ) int32 {
            let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
            let paramLen = candidate.Parameters.Length - parameterOffset
            var result = -1
            for var i = 0; i < argumentCount; i++ {
                if MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen) <
                paramLen - 1 {
                    continue
                }
                if result >= 0 {
                    return -1
                }
                result = i
            }
            return result
        }

        private func ContainsAnyTypeParameter(
            type TypeSymbol?,
            typeParameters ImmutableArray[TypeParameterSymbol]
        ) bool {
            if type == nil || typeParameters.IsDefaultOrEmpty {
                return false
            }
            if type is TypeParameterSymbol tp {
                for candidate in typeParameters {
                    if object.ReferenceEquals(candidate, tp) {
                        return true
                    }
                }
                return false
            }
            if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                return ContainsAnyTypeParameter(annotatedBase, typeParameters)
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                return ContainsAnyTypeParameter(nullableUnderlying, typeParameters)
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                return ContainsAnyTypeParameter(platformUnderlying, typeParameters)
            }
            switch type {
                case slice is SliceTypeSymbol {
                    return ContainsAnyTypeParameter(slice.ElementType, typeParameters)
                }
                case array is ArrayTypeSymbol {
                    return ContainsAnyTypeParameter(array.ElementType, typeParameters)
                }
                case rect is RectangularArrayTypeSymbol {
                    return ContainsAnyTypeParameter(rect.ElementType, typeParameters)
                }
                case byRef is ByRefTypeSymbol {
                    return ContainsAnyTypeParameter(byRef.PointeeType, typeParameters)
                }
                case ptr is PointerTypeSymbol {
                    return ContainsAnyTypeParameter(ptr.PointeeType, typeParameters)
                }
                case seq is SequenceTypeSymbol {
                    return ContainsAnyTypeParameter(seq.ElementType, typeParameters)
                }
                case asyncSeq is AsyncSequenceTypeSymbol {
                    return ContainsAnyTypeParameter(asyncSeq.ElementType, typeParameters)
                }
                case ch is ChannelTypeSymbol {
                    return ContainsAnyTypeParameter(ch.ElementType, typeParameters)
                }
                case map_ is MapTypeSymbol {
                    return ContainsAnyTypeParameter(map_.KeyType, typeParameters) ||
                        ContainsAnyTypeParameter(map_.ValueType, typeParameters)
                }
                case fn is FunctionTypeSymbol {
                    for p in fn.ParameterTypes {
                        if ContainsAnyTypeParameter(p, typeParameters) {
                            return true
                        }
                    }
                    return ContainsAnyTypeParameter(fn.ReturnType, typeParameters)
                }
                case fp is FunctionPointerTypeSymbol {
                    for p in fp.ParameterTypes {
                        if ContainsAnyTypeParameter(p, typeParameters) {
                            return true
                        }
                    }
                    return ContainsAnyTypeParameter(fp.ReturnType, typeParameters)
                }
                case tuple is TupleTypeSymbol {
                    for e in tuple.ElementTypes {
                        if ContainsAnyTypeParameter(e, typeParameters) {
                            return true
                        }
                    }
                    return false
                }
                case st is StructSymbol {
                    if !st.TypeArguments.IsDefaultOrEmpty {
                        for ta in st.TypeArguments {
                            if ContainsAnyTypeParameter(ta, typeParameters) {
                                return true
                            }
                        }
                    }
                    if !st.EnclosingTypeArguments.IsDefaultOrEmpty {
                        for ta in st.EnclosingTypeArguments {
                            if ContainsAnyTypeParameter(ta, typeParameters) {
                                return true
                            }
                        }
                    }
                    return false
                }
                case iface is InterfaceSymbol {
                    if !iface.TypeArguments.IsDefaultOrEmpty {
                        for ta in iface.TypeArguments {
                            if ContainsAnyTypeParameter(ta, typeParameters) {
                                return true
                            }
                        }
                    }
                    if !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                        for ta in iface.EnclosingTypeArguments {
                            if ContainsAnyTypeParameter(ta, typeParameters) {
                                return true
                            }
                        }
                    }
                    return false
                }
                case del is DelegateTypeSymbol {
                    if !del.TypeArguments.IsDefaultOrEmpty {
                        for ta in del.TypeArguments {
                            if ContainsAnyTypeParameter(ta, typeParameters) {
                                return true
                            }
                        }
                    }
                    return false
                }
                case imp is ImportedTypeSymbol {
                    if !imp.TypeArguments.IsDefaultOrEmpty {
                        for ta in imp.TypeArguments {
                            if ContainsAnyTypeParameter(ta, typeParameters) {
                                return true
                            }
                        }
                    }
                    return false
                }
                default {
                    return false
                }
            }
        }

        private func GetCallArgumentSyntax(
            callSyntax CallExpressionSyntax?,
            argumentIndex int32,
            receiverPrepended bool
        ) ExpressionSyntax? {
            if callSyntax == nil {
                return nil
            }
            let syntaxIndex = if receiverPrepended { argumentIndex - 1 } else { argumentIndex }
            if syntaxIndex < 0 || syntaxIndex >= callSyntax.Arguments.Count {
                return nil
            }
            return callSyntax.Arguments[syntaxIndex]
        }

        internal func IsApplicableUserCallable(
            candidate FunctionSymbol,
            argumentCount int32,
            argumentNames ImmutableArray[string]
        ) bool {
            let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
            let paramLen = candidate.Parameters.Length - parameterOffset
            let isVariadic = paramLen > 0 && candidate.Parameters[candidate.Parameters.Length - 1].IsVariadic
            let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
            // Compute required (non-optional) leading-parameter count.
            var requiredParamCount = fixedParamCount
            for var i = fixedParamCount - 1; i >= 0; i-- {
                if candidate.Parameters[i + parameterOffset].HasExplicitDefaultValue {
                    requiredParamCount = i
                } else {
                    break
                }
            }
            if argumentNames.IsDefault {
                return argumentCount >= requiredParamCount && (isVariadic || argumentCount <= paramLen)
            }
            if !isVariadic && argumentCount > paramLen {
                return false
            }
            let supplied = [fixedParamCount]bool
            for var i = 0; i < argumentCount; i++ {
                let slot = MapArgumentIndexToParameterSlot(candidate, argumentNames, i, parameterOffset, paramLen)
                if slot < 0 {
                    return false
                }
                if slot < fixedParamCount {
                    if supplied[slot] {
                        return false
                    }
                    supplied[slot] = true
                } else if !isVariadic {
                    return false
                }
            }
            for var i = 0; i < fixedParamCount; i++ {
                if !supplied[i] && !candidate.Parameters[i + parameterOffset].HasExplicitDefaultValue {
                    return false
                }
            }
            return true
        }
    }
}
