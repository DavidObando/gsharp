// <copyright file="OverloadResolver.CallBinding.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding.OverloadResolution

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import System.Globalization

internal partial class OverloadResolver {
    /// Issues #3760/#3766: the user-generic counterpart of
    /// `ClrOverloadResolution.TryInferMethodGroupArgument`. A method group
    /// argument carries no type, so a type parameter reachable only through
    /// the target delegate never receives a bound from the positional pass.
    /// Closed inputs drive normal overload resolution; otherwise a single
    /// arity-matching candidate can supply parameter and return bounds.
    private func InferFromUserMethodGroupArgument(
        parameterType TypeSymbol,
        argument BoundExpression,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]
    ) {
        if !(argument is BoundMethodGroupExpression) &&
            !(argument is BoundClrMethodGroupExpression) ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterType, out var target) ||
            (
                !TypeSymbol.ContainsTypeParameter(target.ReturnType) &&
                    !target.ParameterTypes.Any(TypeSymbol.ContainsTypeParameter)
            ) {
            return
        }
        var hasUnboundInput = false
        let closedInputs = [target.ParameterTypes.Length]TypeSymbol
        for var i = 0; i < closedInputs.Length; i++ {
            let closedInput TypeSymbol? = substituteType(target.ParameterTypes[i], substitution)
            if closedInput == nil || closedInput == TypeSymbol.Error || TypeSymbol.ContainsTypeParameter(closedInput) {
                hasUnboundInput = true
                break
            }
            closedInputs[i] = closedInput
        }
        let targetParameterRefKinds = ConversionClassifier.GetMethodGroupTargetRefKinds(
            parameterType,
            target.ParameterTypes.Length,
            out var targetReturnRefKind
        )
        if !hasUnboundInput {
            let selectedReturn TypeSymbol? = if argument is BoundClrMethodGroupExpression clrGroup {
                ResolveClrMethodGroupReturn(
                    clrGroup,
                    closedInputs,
                    targetParameterRefKinds,
                    expectedReturnRefKind: targetReturnRefKind
                )
            } else {
                ResolveUserMethodGroupReturn(cast[BoundMethodGroupExpression](argument), closedInputs)
            }
            if selectedReturn != nil {
                inferTypeArguments(target.ReturnType, selectedReturn, substitution)
            }
            return
        }
        if !TryGetSingleMethodGroupSignature(
            argument,
            target.ParameterTypes.Length,
            out var candidateParameters,
            out var candidateReturn,
            expectedReturnRefKind: targetReturnRefKind
        ) {
            return
        }
        for var i = 0; i < target.ParameterTypes.Length; i++ {
            inferTypeArguments(target.ParameterTypes[i], candidateParameters[i], substitution)
        }
        inferTypeArguments(target.ReturnType, candidateReturn, substitution)
    }

    /// Issue #6788: the user-generic counterpart of the imported partial lambda
    /// inference (C# §12.6.3.7 output-type inference). A deferred untyped
    /// lambda has no type of its own, so a type parameter reachable only
    /// through the target delegate's return never receives a bound from the
    /// positional pass. Once the delegate's input types are closed, bind the
    /// lambda speculatively, infer its return type from the body, and unify it
    /// with the target return.
    private func InferFromUserLambdaArgument(
        parameterType TypeSymbol,
        argument BoundExpression,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol],
        keepBodyDiagnostics bool = false
    ) {
        let lambdaSyntax = GetLambdaArgumentSyntax(argument.Syntax as ExpressionSyntax)
        if lambdaSyntax != nil &&
            argument is BoundFunctionLiteralExpression literal &&
            argument.Type is FunctionTypeSymbol typed &&
            !TypeSymbol.ContainsTypeParameter(typed) &&
            MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(parameterType, out var treeDelegate) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(treeDelegate, out var treeTarget) {
            let closed = substituteType(treeTarget, substitution) as FunctionTypeSymbol
            if closed != nil && CallBindingHandleQueries.HasExactExpressionTreeInputs(literal, typed, closed) {
                inferTypeArguments(treeTarget.ReturnType, typed.ReturnType, substitution)
            }
            return
        }
        if bindLambdaInferringReturn == nil ||
            argument.Type != TypeSymbol.Error ||
            lambdaSyntax == nil ||
            !IsUntypedArrowLambda(lambdaSyntax) ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterType, out var target) ||
            !TypeSymbol.ContainsTypeParameter(target.ReturnType) {
            return
        }
        let closedInputs = ImmutableArray.CreateBuilder[TypeSymbol](target.ParameterTypes.Length)
        for parameter in target.ParameterTypes {
            let closedInput TypeSymbol? = substituteType(parameter, substitution)
            if closedInput == nil || closedInput == TypeSymbol.Error || TypeSymbol.ContainsTypeParameter(closedInput) {
                return
            }
            closedInputs.Add(closedInput)
        }
        let diagnosticMark = Diagnostics.Count
        try {
            let bound = bindLambdaInferringReturn!!(
                lambdaSyntax,
                FunctionTypeSymbol.Get(closedInputs.MoveToImmutable(), default(ImmutableArray[bool]), TypeSymbol.Object)
            )
            if !Diagnostics.HasErrorSince(diagnosticMark) &&
                bound.Type is FunctionTypeSymbol{ReturnType: var inferredReturn} &&
                inferredReturn != TypeSymbol.Error &&
                inferredReturn != TypeSymbol.Void {
                inferTypeArguments(target.ReturnType, inferredReturn, substitution)
            }
        } finally {
            if !keepBodyDiagnostics {
                Diagnostics.TruncateTo(diagnosticMark)
            }
        }
    }

    /// C# §12.6.3 output-type inference: a method-group or untyped-lambda
    /// argument can bind a type parameter only after the types it reads are
    /// known, and those may come from a later argument. Repeat the pass until it
    /// binds nothing new. Each productive pass binds at least one more type
    /// parameter, so the loop runs at most one pass more than there are type
    /// parameters.
    private func InferFromOutputArguments(
        typeParameters ImmutableArray[TypeParameterSymbol],
        argumentCount int32,
        parameterTypeAt(int32) -> TypeSymbol,
        argumentAt(int32) -> BoundExpression?,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]
    ) {
        for var pass = 0;
            pass <= typeParameters.Length && HasUnboundTypeParameter(typeParameters, substitution);
            pass++ {
            let boundBefore = CountBound(typeParameters, substitution)
            for var i = 0; i < argumentCount; i++ {
                if argumentAt(i) is {} argument {
                    InferFromUserMethodGroupArgument(parameterTypeAt(i), argument, substitution)
                }
            }

            if HasUnboundTypeParameter(typeParameters, substitution) {
                for var i = 0; i < argumentCount; i++ {
                    if argumentAt(i) is {} argument {
                        InferFromUserLambdaArgument(parameterTypeAt(i), argument, substitution)
                    }
                }
            }
            if CountBound(typeParameters, substitution) == boundBefore {
                return
            }
        }
    }

    internal func InferFromExpressionTreeArguments(
        typeParameters ImmutableArray[TypeParameterSymbol],
        parameters ImmutableArray[ParameterSymbol],
        parameterOffset int32,
        arguments ImmutableArray[BoundExpression],
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]
    ) {
        InferFromOutputArguments(
            typeParameters,
            Math.Min(arguments.Length, parameters.Length - parameterOffset),
            (i int32) -> parameters[i + parameterOffset].Type,
            (i int32) -> if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                parameters[i + parameterOffset].Type,
                out _
            ) {
                arguments[i]
            } else {
                nil
            },
            substitution
        )
        if HasUnboundTypeParameter(typeParameters, substitution) {
            for var i = 0; i < arguments.Length && i + parameterOffset < parameters.Length; i++ {
                let parameter = parameters[i + parameterOffset].Type
                if arguments[i] is BoundErrorExpression &&
                    MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(parameter, out _) {
                    InferFromUserLambdaArgument(parameter, arguments[i], substitution, keepBodyDiagnostics: true)
                }
            }
        }
    }

    private func CountBound(
        typeParameters ImmutableArray[TypeParameterSymbol],
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]
    ) int32 {
        var count = 0
        for typeParameter in typeParameters {
            if substitution.ContainsKey(typeParameter) {
                count++
            }
        }
        return count
    }

    private func TryGetSingleMethodGroupSignature(
        argument BoundExpression,
        delegateArity int32,
        @NotNullWhen(true) out parameters []?TypeSymbol,
        @NotNullWhen(true) out returnType TypeSymbol?,
        expectedReturnRefKind RefKind = RefKind.None
    ) bool {
        parameters = nil
        returnType = nil
        if argument is BoundClrMethodGroupExpression clrGroup {
            var method MethodInfo? = nil
            var parameterOffset = 0
            for possibleMethod in clrGroup.Candidates {
                if possibleMethod.IsGenericMethodDefinition {
                    continue
                }
                let candidateOffset = if clrGroup.Receiver != nil && possibleMethod.IsStatic { 1 } else { 0 }
                let candidateParameters = ImportedFunctionSymbol.GetLogicalParameters(possibleMethod, out _)
                if candidateParameters.Length - candidateOffset != delegateArity {
                    continue
                }
                if method != nil {
                    return false
                }
                method = possibleMethod
                parameterOffset = candidateOffset
            }
            if method == nil ||
                method.ContainsGenericParameters ||
                RefCapabilities.GetReturnRefKind(method) != expectedReturnRefKind {
                return false
            }
            let declaringOwnerType TypeSymbol? = if parameterOffset == 0 {
                let rawOwner = clrGroup.Receiver?.Type ?? clrGroup.DeclaringTypeSymbol
                if rawOwner is ByRefTypeSymbol byRefOwner {
                    byRefOwner.PointeeType
                } else {
                    rawOwner
                }
            } else {
                default(TypeSymbol?)
            }
            let methodParameters = ImportedFunctionSymbol.GetLogicalParameters(method, out _)
            parameters = [delegateArity]TypeSymbol
            for var i = 0; i < parameters!!.Length; i++ {
                let paramIndex = i + parameterOffset
                var paramType = if declaringOwnerType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(declaringOwnerType, method, paramIndex)
                } else {
                    ClrNullability.GetParameterTypeSymbol(methodParameters[paramIndex])
                }
                if paramType is ByRefTypeSymbol byRefParam {
                    paramType = byRefParam.PointeeType
                }
                if !methodParameters[paramIndex].ParameterType.IsByRef &&
                    ClrNullability.HasAllowNull(methodParameters[paramIndex]) {
                    paramType = NullabilityImportRule.ApplyAllowNullInput(paramType)
                }
                parameters!![i] = paramType
            }
            var declaredReturn = if method.ReturnType.IsSameAs(typeof(Void)) {
                TypeSymbol.Void
            } else if declaringOwnerType != nil {
                MemberLookup.GetClrMethodReturnTypeSymbol(declaringOwnerType, method)
            } else {
                ClrNullability.GetReturnTypeSymbol(method)
            }
            if declaredReturn is ByRefTypeSymbol byRefRet {
                declaredReturn = byRefRet.PointeeType
            }
            returnType = if declaredReturn != TypeSymbol.Void && !method.ReturnType.IsByRef {
                ConditionalReturnNarrowing.ApplyForParameterTypes(
                    method,
                    ConditionalReturnNarrowing.BuildMethodGroupInputTypes(
                        if parameterOffset == 1 { clrGroup.Receiver?.Type } else { default(TypeSymbol?) },
                        ImmutableArray.CreateRange[TypeSymbol](parameters!!)
                    ),
                    declaredReturn
                )
            } else {
                declaredReturn
            }
            return true
        }
        if argument is not BoundMethodGroupExpression userGroup {
            return false
        }
        if userGroup.Candidates.Length == 1 &&
            userGroup.FunctionType is {} naturalType &&
            naturalType.ParameterTypes.Length == delegateArity {
            parameters = naturalType.ParameterTypes.ToArray()
            returnType = naturalType.ReturnType
            return true
        }
        var candidate FunctionSymbol? = nil
        for possibleCandidate in userGroup.Candidates {
            let candidateOffset = if possibleCandidate.IsExtension && userGroup.Receiver != nil { 1 } else { 0 }
            if possibleCandidate.Parameters.Length - candidateOffset != delegateArity {
                continue
            }
            if candidate != nil {
                return false
            }
            candidate = possibleCandidate
        }
        if candidate == nil {
            return false
        }
        let candidateOwner = if userGroup.StaticOwnerType != nil &&
            candidate.StaticOwnerType is StructSymbol declaredOwner {
            TypeMemberModel.ResolveStaticMemberOwner(userGroup.StaticOwnerType, declaredOwner)
        } else {
            default(StructSymbol?)
        }
        if !ExpressionBinder.TryCloseMethodGroupCandidate(
            candidate,
            userGroup.Receiver,
            candidateOwner,
            delegateArity,
            out parameters,
            out var closedReturn
        ) {
            return false
        }
        if candidate.IsAsyncOrSuspending && !candidate.IsAsyncVoid && !isAsyncIteratorReturnType(candidate.Type) {
            closedReturn = wrapAsTask(closedReturn, candidate.AsyncReturnsValueTask)
        }
        returnType = closedReturn
        return true
    }

    /// Issue #3760: the imported (CLR) sibling of
    /// (cref:ResolveUserMethodGroupReturn). Projects the closed input
    /// types to CLR, runs the ordinary CLR overload selection over the group's
    /// candidates, and maps the winner's return type back to a symbol.
    private func ResolveClrMethodGroupReturn(
        group BoundClrMethodGroupExpression,
        closedInputs []TypeSymbol,
        targetParameterRefKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind]),
        allowVoid bool = false,
        expectedReturnRefKind RefKind = RefKind.None
    ) TypeSymbol? {
        if group.Candidates.IsDefaultOrEmpty {
            return nil
        }
        // A group whose receiver is present but whose candidates are all
        // static is an extension group: slot 0 of the CLR signature is the
        // receiver, and the delegate's inputs start at slot 1.
        var closesExtensionReceiver = group.Receiver != nil
        for candidate in group.Candidates {
            closesExtensionReceiver &= candidate.IsStatic
        }
        let offset = if closesExtensionReceiver { 1 } else { 0 }
        let resolutionArguments = [closedInputs.Length + offset]Type
        if closesExtensionReceiver {
            let receiverType = Invariant
                .Required(group.Receiver, "an extension method group has a receiver", expression: "group.Receiver")
                .Type
            if !CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                receiverType,
                binderCtx.References,
                out var receiverClr
            ) {
                return nil
            }
            resolutionArguments[0] = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(
                receiverClr,
                binderCtx.References
            )
        }
        var hasByRefSlot = false
        for var i = 0; i < closedInputs.Length; i++ {
            let inputType = if closedInputs[i] is ByRefTypeSymbol br { br.PointeeType } else { closedInputs[i] }
            if !CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                inputType,
                binderCtx.References,
                out var inputClr
            ) {
                // A same-compilation input has no CLR backing to resolve an
                // imported overload against.
                return nil
            }
            let mappedClr = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(
                inputClr,
                binderCtx.References
            )
            let isByRefSlot = closedInputs[i] is ByRefTypeSymbol ||
                (
                    !targetParameterRefKinds.IsDefault &&
                        i < targetParameterRefKinds.Length &&
                        targetParameterRefKinds[i] != RefKind.None
                )
            hasByRefSlot |= isByRefSlot
            resolutionArguments[i + offset] = mappedClr
        }
        let declaringOwnerType TypeSymbol? = if !closesExtensionReceiver {
            let rawOwner = group.Receiver?.Type ?? group.DeclaringTypeSymbol
            if rawOwner is ByRefTypeSymbol byRefOwner {
                byRefOwner.PointeeType
            } else {
                rawOwner
            }
        } else {
            default(TypeSymbol?)
        }
        let closedInputArray = ImmutableArray.CreateRange[TypeSymbol](closedInputs)
        let symbolicMethodGroupArgs = ConditionalReturnNarrowing.BuildMethodGroupInputTypes(
            if closesExtensionReceiver { group.Receiver?.Type } else { default(TypeSymbol?) },
            closedInputArray
        )
        let recoverMethodGroupTypeArgs = (
            closed MethodInfo,
            isExpanded bool
        ) -> MemberLookup.BuildSymbolicMethodTypeArgs(
            closed,
            ImmutableArray[TypeSymbol].Empty,
            symbolicMethodGroupArgs,
            isExpanded
        )
        let classifySymbolicMethodGroupArg = (
            argIndex int32,
            _ Type,
            candidateParam ParameterInfo,
            candidateSymbolicArgs ImmutableArray[TypeSymbol?]
        ) -> if candidateParam.Member is MethodInfo closedCandidate &&
            !ConversionClassifier.IsClrMethodGroupInputSlotCompatible(
                closedCandidate,
                argIndex,
                candidateSymbolicArgs,
                declaringOwnerType,
                closesExtensionReceiver,
                group.Receiver?.Type,
                closedInputArray,
                targetParameterRefKinds
            ) {
            cast[ClrOverloadResolution.ImplicitConversionKind?](ClrOverloadResolution.ImplicitConversionKind.None)
        } else {
            default(ClrOverloadResolution.ImplicitConversionKind?)
        }
        var best MethodInfo? = nil
        if hasByRefSlot {
            let matching = List[MethodInfo]()
            for candidate in group.Candidates {
                let deferGenericChecks = candidate.IsGenericMethodDefinition
                if !allowVoid &&
                    !(deferGenericChecks && candidate.ReturnType.ContainsGenericParameters) &&
                    candidate.ReturnType.IsSameAs(typeof(Void)) {
                    continue
                }
                if RefCapabilities.GetReturnRefKind(candidate) != expectedReturnRefKind {
                    continue
                }
                let candidateParams = ImportedFunctionSymbol.GetLogicalParameters(candidate, out _)
                if candidateParams.Length != closedInputs.Length + offset {
                    continue
                }
                if closesExtensionReceiver {
                    let receiverParam = candidateParams[0]
                    if RefCapabilities.GetParameterRefKind(receiverParam) != RefKind.None {
                        continue
                    }
                    if !deferGenericChecks &&
                        (
                            ClrOverloadResolution.ClassifyImplicit(
                                receiverParam.ParameterType,
                                resolutionArguments[0]
                            ) == ClrOverloadResolution
                                .ImplicitConversionKind
                                .None ||
                                !ConversionClassifier.IsClrMethodGroupInputSlotCompatible(
                                    candidate,
                                    0,
                                    default(ImmutableArray[TypeSymbol?]),
                                    declaringOwnerType,
                                    closesExtensionReceiver,
                                    group.Receiver?.Type,
                                    closedInputArray,
                                    targetParameterRefKinds
                                )
                        ) {
                        continue
                    }
                }
                var matches = true
                for var i = 0; i < closedInputs.Length; i++ {
                    let param = candidateParams[i + offset]
                    let expectedRefKind = if !targetParameterRefKinds.IsDefault && i < targetParameterRefKinds.Length {
                        targetParameterRefKinds[i]
                    } else if closedInputs[i] is ByRefTypeSymbol {
                        RefKind.Ref
                    } else {
                        RefKind.None
                    }
                    let paramRefKind = RefCapabilities.GetParameterRefKind(param)
                    if !RefCapabilities.DeclarationSlotRefKindsCompatible(paramRefKind, expectedRefKind) {
                        matches = false
                        break
                    }
                    if !deferGenericChecks {
                        if expectedRefKind != RefKind.None {
                            if param.ParameterType.GetElementType() is not{} elemClr ||
                                !elemClr.IsSameAs(resolutionArguments[i + offset]) {
                                matches = false
                                break
                            }
                        } else if ClrOverloadResolution.ClassifyImplicit(
                            param.ParameterType,
                            resolutionArguments[i + offset]
                        ) == ClrOverloadResolution
                            .ImplicitConversionKind
                            .None {
                            matches = false
                            break
                        }
                        if !ConversionClassifier.IsClrMethodGroupInputSlotCompatible(
                            candidate,
                            i + offset,
                            default(ImmutableArray[TypeSymbol?]),
                            declaringOwnerType,
                            closesExtensionReceiver,
                            group.Receiver?.Type,
                            closedInputArray,
                            targetParameterRefKinds
                        ) {
                            matches = false
                            break
                        }
                    }
                }
                if matches {
                    matching.Add(candidate)
                }
            }
            if matching.Count == 1 && !matching[0].IsGenericMethodDefinition {
                best = matching[0]
            } else if matching.Count > 0 {
                let byRefResolutionArgs = [resolutionArguments.Length]Type
                for var i = 0; i < resolutionArguments.Length; i++ {
                    byRefResolutionArgs[i] = resolutionArguments[i]
                }
                for var i = 0; i < closedInputs.Length; i++ {
                    let expectedRefKind = if !targetParameterRefKinds.IsDefault && i < targetParameterRefKinds.Length {
                        targetParameterRefKinds[i]
                    } else if closedInputs[i] is ByRefTypeSymbol {
                        RefKind.Ref
                    } else {
                        RefKind.None
                    }
                    if expectedRefKind != RefKind.None && !byRefResolutionArgs[i + offset].IsByRef {
                        byRefResolutionArgs[i + offset] = byRefResolutionArgs[i + offset].MakeByRefType()
                    }
                }
                let byRefResolution = ClrOverloadResolution.Resolve(
                    matching,
                    byRefResolutionArgs,
                    projectTypeArgument: binderCtx.References?.MapClrTypeToReferences,
                    recoverTypeArgSymbols: recoverMethodGroupTypeArgs,
                    symbolicArgTypes: symbolicMethodGroupArgs,
                    symbolicArgumentConversionClassifier: classifySymbolicMethodGroupArg,
                    trailingParameterCountToIgnore: (candidate MethodBase) -> if candidate is MethodInfo method &&
                        ImportedFunctionSymbol.HasHiddenContextParameter(method) {
                        1
                    } else {
                        0
                    }
                )
                if byRefResolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved &&
                    byRefResolution.Best is {} resolvedByRef &&
                    !resolvedByRef.IsGenericMethodDefinition &&
                    (allowVoid || !resolvedByRef.ReturnType.IsSameAs(typeof(Void))) {
                    best = resolvedByRef
                }
            }
        } else {
            // #835/#3753: `IsSameAs` rather than reference identity — the
            // candidate may come from a MetadataLoadContext, where the host
            // `typeof(void)` is a different Type instance.
            let returnRefMatching = List[MethodInfo](group.Candidates.Length)
            for candidate in group.Candidates {
                if RefCapabilities.GetReturnRefKind(candidate) == expectedReturnRefKind {
                    returnRefMatching.Add(candidate)
                }
            }
            if returnRefMatching.Count > 0 {
                let resolution = ClrOverloadResolution.Resolve(
                    returnRefMatching,
                    resolutionArguments,
                    projectTypeArgument: binderCtx.References?.MapClrTypeToReferences,
                    recoverTypeArgSymbols: recoverMethodGroupTypeArgs,
                    symbolicArgTypes: symbolicMethodGroupArgs,
                    symbolicArgumentConversionClassifier: classifySymbolicMethodGroupArg,
                    trailingParameterCountToIgnore: (candidate MethodBase) -> if candidate is MethodInfo method &&
                        ImportedFunctionSymbol.HasHiddenContextParameter(method) {
                        1
                    } else {
                        0
                    }
                )
                if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved &&
                    resolution.Best is {} resolvedBest &&
                    !resolvedBest.IsGenericMethodDefinition &&
                    (allowVoid || !resolvedBest.ReturnType.IsSameAs(typeof(Void))) {
                    best = resolvedBest
                }
            }
        }
        if best == nil {
            return nil
        }
        if RefCapabilities.GetReturnRefKind(best) != expectedReturnRefKind {
            return nil
        }
        if best.ReturnType.IsSameAs(typeof(Void)) {
            return TypeSymbol.Void
        }
        let rawDeclaredReturn TypeSymbol = if best.IsGenericMethod {
            let recoveredArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                best,
                ImmutableArray[TypeSymbol].Empty,
                symbolicMethodGroupArgs,
                isExpanded: false
            )
            let closedMethodArgs = best.GetGenericArguments()
            let effectiveArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](closedMethodArgs.Length)
            for var j = 0; j < closedMethodArgs.Length; j++ {
                let symArg TypeSymbol? = if !recoveredArgs.IsDefaultOrEmpty &&
                    j < recoveredArgs.Length &&
                    recoveredArgs[j] != nil {
                    recoveredArgs[j]
                } else {
                    TypeSymbol.FromClrTypeWithoutNullability(closedMethodArgs[j], NullabilityFreeReason.TypeStructure)
                }
                effectiveArgsBuilder.Add(symArg)
            }
            let effectiveArgs = effectiveArgsBuilder.MoveToImmutable()
            let openMethodForSig = if best.IsGenericMethodDefinition { best } else { best.GetGenericMethodDefinition() }
            if declaringOwnerType != nil {
                MemberLookup.GetClrMethodReturnTypeSymbol(declaringOwnerType, best, effectiveArgs)
            } else {
                MemberLookup.GetClrOpenMethodReturnTypeSymbol(
                    openMethodForSig,
                    openMethodForSig.DeclaringType,
                    ImmutableArray[TypeSymbol].Empty,
                    effectiveArgs
                )
            }
        } else if declaringOwnerType != nil {
            MemberLookup.GetClrMethodReturnTypeSymbol(declaringOwnerType, best)
        } else {
            ClrNullability.GetReturnTypeSymbol(best)
        }
        let declaredReturn = if rawDeclaredReturn is ByRefTypeSymbol byRefRet {
            byRefRet.PointeeType
        } else {
            rawDeclaredReturn
        }
        return if !best.ReturnType.IsByRef {
            ConditionalReturnNarrowing.ApplyForParameterTypes(best, symbolicMethodGroupArgs, declaredReturn)
        } else {
            declaredReturn
        }
    }

    private func TryResolveImplicitInheritedTypeArguments(
        typeArgumentList TypeArgumentListSyntax?,
        out clrTypeArguments []?Type,
        out typeArgumentSymbols ImmutableArray[TypeSymbol]
    ) bool {
        clrTypeArguments = nil
        typeArgumentSymbols = default(ImmutableArray[TypeSymbol])
        if typeArgumentList == nil {
            return true
        }
        clrTypeArguments = [typeArgumentList.Arguments.Count]Type
        let symbols = ImmutableArray.CreateBuilder[TypeSymbol](typeArgumentList.Arguments.Count)
        for var i = 0; i < typeArgumentList.Arguments.Count; i++ {
            let symbol TypeSymbol? = bindTypeClause(typeArgumentList.Arguments[i])
            if symbol == nil {
                return false
            }
            symbols.Add(symbol)
            let clrType Type? = NullableLifting.GetEffectiveClrType(symbol)
            clrTypeArguments!![i] = if clrType != nil {
                binderCtx.References.MapClrTypeToReferences(clrType)!!
            } else {
                binderCtx.References.GetCoreType("System.Object")
            }
        }
        typeArgumentSymbols = symbols.MoveToImmutable()
        return true
    }

    /// Issue #1159: returns the implicit-`this` parameter that an
    /// unqualified instance-member reference should bind against. For a direct
    /// instance method (or interface default method) body this is the enclosing
    /// function's own (cref:FunctionSymbol.ThisParameter). Inside a
    /// lambda body the enclosing function is a synthetic
    /// (cref:FunctionSymbol) with no receiver, so we fall back to the
    /// `this` that is still visible in the current lexical scope — the
    /// enclosing instance method's `this`, which the lambda's child scope
    /// inherits and which capture analysis already captures into the display
    /// class (mirroring how explicit `this.X` and bare field/property
    /// reads already work and capture). In a static context no `this` is
    /// in scope, so this returns `null` and unqualified
    /// resolution stays unchanged.
    private func GetEffectiveThisParameter() ParameterSymbol? {
        if binderCtx.InConstructorInitializer {
            return nil
        }
        let current = getCurrentFunction()
        if current?.ThisParameter != nil {
            return current.ThisParameter
        }
        return Scope.TryLookupSymbol("this") as ParameterSymbol
    }

    /// Issue #3487: the lexical owner for implicit static-self dispatch. A
    /// member body carries it as the function's own `StaticOwnerType`; a
    /// function literal nested in that body has a synthetic symbol with no
    /// `StaticOwnerType`, only the `LexicalEnclosingType` chained
    /// through `LambdaBinder.ResolveLexicalEnclosingType` — falling back
    /// to it makes bare sibling `shared` calls resolve identically in
    /// both positions (they already did inside instance-method lambdas via
    /// the effective-`this` path).
    private func GetImplicitStaticSelfOwner() TypeSymbol? {
        let current = getCurrentFunction()
        return if current?.ThisParameter != nil {
            default(TypeSymbol?)
        } else {
            current?.StaticOwnerType ?? current?.LexicalEnclosingType
        }
    }

    private func InvokeUserTypeStaticCall(
        owner StructSymbol,
        syntax CallExpressionSyntax,
        rollbackPrebind Action?,
        prebindDiagMark int32,
        arguments ImmutableArray[BoundExpression],
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot
    ) BoundExpression {
        // Keep the argument trees and their flow state when dispatch only changes the method owner.
        // Callable properties still need a fresh bind after the getter's effects.
        if !arguments.IsDefault &&
            !TypeMemberModel
                .GetMethods(owner, syntax.Identifier.ValueText, MemberQuery.InheritedStatic(MemberKinds.Method))
                .IsDefaultOrEmpty {
            return bindUserTypeStaticCall!!(owner, syntax, arguments, preArgumentsNarrowing, nil)
        }
        if !arguments.IsDefault {
            RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
        }
        if rollbackPrebind != nil {
            Diagnostics.TruncateTo(prebindDiagMark)
            rollbackPrebind()
        }
        return bindUserTypeStaticCall!!(
            owner,
            syntax,
            default(ImmutableArray[BoundExpression]),
            default(StatementBinder.NarrowingBindSnapshot),
            nil
        )
    }

    private func InvokeImportedClrStaticCall(
        clrType Type,
        syntax CallExpressionSyntax,
        rollbackPrebind Action?,
        prebindDiagMark int32
    ) BoundExpression {
        if rollbackPrebind != nil {
            Diagnostics.TruncateTo(prebindDiagMark)
            rollbackPrebind()
        }
        let bindImportedClrStaticCall = bindImportedClrStaticCall!!
        return bindImportedClrStaticCall(clrType, syntax)
    }

    /// The last-resort unqualified lookup of an inherited static method: the
    /// enclosing class (through `this`, or as the owner of a
    /// `shared` member or of the function literal being bound) inherits
    /// a static method of that name from a source base class or from its
    /// imported base.
    /// @param effThis The effective `this`, or `null` in a static context.
    /// @param syntax The unqualified call.
    /// @param rollbackPrebind Optional callback that restores pre-bind narrowing/alias state before re-binding.
    /// @param prebindDiagMark Diagnostic count before pre-binding arguments.
    /// @param result The bound static call when one was found.
    /// @returns `true` when a base declares a static method of that name.
    private func TryBindInheritedStaticCallAsLastResort(
        effThis ParameterSymbol?,
        syntax CallExpressionSyntax,
        rollbackPrebind Action?,
        prebindDiagMark int32,
        @NotNullWhen(true) out result BoundExpression?,
        arguments ImmutableArray[BoundExpression],
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot
    ) bool {
        result = nil
        let owner StructSymbol? = (effThis?.Type ?? GetImplicitStaticSelfOwner()) as StructSymbol
        if owner == nil || !owner.IsClass {
            return false
        }
        if bindUserTypeStaticCall != nil &&
            !TypeMemberModel
                .GetMethods(owner, syntax.Identifier.ValueText, MemberQuery.InheritedStatic(MemberKinds.Method))
                .IsDefaultOrEmpty {
            result = InvokeUserTypeStaticCall(
                owner,
                syntax,
                rollbackPrebind,
                prebindDiagMark,
                arguments,
                preArgumentsNarrowing
            )
            return true
        }
        RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
        return TryBindInheritedImportedStaticCall(owner, syntax, rollbackPrebind, prebindDiagMark, out result)
    }

    /// Binds an unqualified call to a static method a source class inherits
    /// from its imported base — public, or `protected` since the call
    /// site is inside the derived class
    /// (`ValidateMatchTimeout(timeout)` in a class deriving from
    /// `Regex`). C# puts inherited static members in scope unqualified;
    /// the qualified `Regex.ValidateMatchTimeout(...)` spelling binds
    /// through the same imported static-call path.
    /// @param derived The enclosing source class.
    /// @param syntax The unqualified call.
    /// @param result The bound static call when one was found.
    /// @returns `true` when the base declares a visible static method of that name.
    private func TryBindInheritedImportedStaticCall(
        derived StructSymbol,
        syntax CallExpressionSyntax,
        rollbackPrebind Action?,
        prebindDiagMark int32,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if bindImportedClrStaticCall == nil ||
            GetInheritedImportedStaticCallBase(derived, syntax.Identifier.ValueText) is not{} importedBase {
            return false
        }
        result = InvokeImportedClrStaticCall(importedBase, syntax, rollbackPrebind, prebindDiagMark)
        return true
    }

    private func GetInheritedImportedStaticCallBase(derived StructSymbol, name string) Type? {
        if !derived.IsClass ||
            ExpressionBinder.GetInheritedClrBaseType(derived, binderCtx.References) is not{} importedBase {
            return nil
        }
        let probe = Scope.CreateImportedClassSymbol(importedBase, nil).WithFamilyAccessBase(importedBase)
        return if probe.HasVisibleStaticMethod(name) { importedBase } else { nil }
    }

    private func GetConstructorInitializerReceiverType() StructSymbol? {
        return (getCurrentFunction()?.ReceiverType as StructSymbol) ??
            ((Scope.TryLookupSymbol("this") as ParameterSymbol)?.Type as StructSymbol)
    }

    /// ADR-0063: thin wrapper around (cref:SelectBestInstanceOverload)
    /// that reports the standard ambiguity / no-applicable-overload diagnostics
    /// when more than one candidate is supplied. When a single candidate is
    /// supplied the wrapper returns it unchanged so legacy single-overload
    /// callsites keep their existing diagnostics (wrong arity, etc.).
    ///
    /// Issue #1626: finalizes an implicit static-self dispatch (a bare
    /// `Helper(args)` call resolved inside a static interface/struct
    /// helper body) once (cref:SelectInstanceOverloadOrReport) has
    /// picked [`method`](paramref). That selector returns a lone
    /// candidate with NO applicability check, so this helper — mirroring the
    /// arity/named-argument handling every other static-call finalizer
    /// performs — validates argument count and reorders named arguments
    /// before converting, instead of indexing `method.Parameters`
    /// positionally and risking an out-of-range crash (too many args) or an
    /// invalid short (cref:BoundCallExpression) (too few args).
    /// @remarks ponytail: this is only reached when (cref:bindUserTypeStaticCall)
    /// is `null` (e.g. an (cref:OverloadResolver) built
    /// directly, without the production callback wiring). The real binder
    /// always supplies `bindUserTypeStaticCall`, which gives full
    /// optional/variadic/generic fidelity via `BindUserTypeStaticCall`;
    /// this fallback only needs to be crash-safe, not feature-complete.
    private func BindImplicitStaticSelfCallFallback(
        method FunctionSymbol,
        syntax CallExpressionSyntax,
        boundArguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string]
    ) BoundExpression {
        let parameterCount = method.Parameters.Length
        let parameterNameAt(int32) -> string = (parameterIndex int32) -> method.Parameters[parameterIndex].CallSiteName
        if boundArguments.Length != parameterCount {
            Diagnostics.ReportWrongArgumentCount(syntax.Location, method.Name, parameterCount, boundArguments.Length)
            return BoundErrorExpression(nil)
        }
        var permutedSyntax []ExpressionSyntax?
        var permutedArguments ImmutableArray[BoundExpression]
        if !argumentNames.IsDefault {
            if !TryReorderUserCallArguments(
                syntax.Arguments,
                boundArguments,
                parameterCount,
                parameterNameAt,
                method.Name,
                out permutedSyntax,
                out permutedArguments
            ) {
                return BoundErrorExpression(nil)
            }
        } else {
            permutedSyntax = [syntax.Arguments.Count]ExpressionSyntax?
            for var i = 0; i < syntax.Arguments.Count; i++ {
                permutedSyntax[i] = syntax.Arguments[i]
            }
            permutedArguments = boundArguments
        }
        let convertedArgs = ImmutableArray.CreateBuilder[BoundExpression](parameterCount)
        for var ai = 0; ai < parameterCount; ai++ {
            convertedArgs.Add(
                conversions.BindConversion(
                    Invariant
                        .Required(
                            permutedSyntax[ai],
                            "a reordered call argument has source syntax",
                            expression: "permutedSyntax[ai]"
                        )
                        .Location,
                    permutedArguments[ai],
                    method.Parameters[ai].Type
                )
            )
        }
        let finalArguments = PreserveNamedArgumentEvaluationOrder(
            syntax.Arguments,
            convertedArgs.MoveToImmutable(),
            parameterNameAt
        )
        return BoundCallExpression(nil, method, finalArguments)
    }

    /// Issue #2403: whether [`syntax`](paramref)'s unqualified callee name
    /// could resolve to a genuine non-constructor callable — a same-compilation
    /// free/extension (cref:FunctionSymbol) or function-valued local
    /// reachable through
    /// (cref:Scope), or an implicit-`this` instance/static sibling
    /// method (including a private one) on the enclosing struct/class or
    /// interface body, or an inherited CLR method on the implicit receiver —
    /// checked BEFORE the CLR constructor/conversion
    /// fallbacks a few lines below in (cref:BindCallExpression) run. A
    /// same-named imported CLR type (e.g. `System.Net.Http.HttpClient`)
    /// must not shadow a colliding user method in call position, mirroring how
    /// a same-named source method always wins over an imported CLR type in
    /// C#.
    /// @remarks Only the EXISTENCE of a same-named candidate is checked here — not full
    /// overload applicability (argument count/types). That is intentional:
    /// when this returns `true`, (cref:BindCallExpression)
    /// simply skips the CLR early-return paths and falls through to its
    /// ordinary implicit-`this` / symbol-lookup call-binding logic further
    /// down, which already performs full overload selection via
    /// (cref:SelectUnifiedInstanceStaticOverload) / (cref:SelectInstanceOverloadOrReport)
    /// / (cref:SelectBestUserOverload) and reports the correct
    /// diagnostic (wrong-argument-count, ambiguity, ...) against the genuine
    /// user candidate — so no overload-resolution logic is duplicated here.
    /// When no such candidate exists, this returns `false` and
    /// the CLR paths run exactly as before, so genuine constructor/conversion
    /// calls (e.g. `StringBuilder(16)`) are unaffected.
    internal func HasNonConstructorCallableCandidate(syntax CallExpressionSyntax) bool {
        let name = syntax.Identifier.ValueText
        // A same-compilation free function or extension function (extension
        // functions are flattened into the global function table — issue
        // #1103) is directly visible through the scope's symbol table.
        let lexicalSymbol = Scope.TryLookupSymbol(name)
        if lexicalSymbol is FunctionSymbol ||
            (
                lexicalSymbol is VariableSymbol callableVariable &&
                    (
                        callableVariable.Type is FunctionPointerTypeSymbol ||
                            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(callableVariable.Type, out _)
                    )
            ) {
            return true
        }
        if SubmissionBinding.HasCallableCandidate(Scope, name) {
            return true
        }
        if HasEnclosingMemberCallableCandidate(name) || GetLexicallyEnclosingStaticCallOwner(name) != nil {
            return true
        }
        // Issue #1159: the implicit `this` an unqualified instance-member
        // reference would bind against (mirrors GetEffectiveThisParameter's
        // callers below).
        let effThis = GetEffectiveThisParameter()
        if effThis?.Type is StructSymbol receiverStruct {
            // An imported type with the same simple name as an inherited CLR
            // method must not turn an implicit-receiver call into construction.
            let inheritedClr = ExpressionBinder.GetInheritedClrBaseType(receiverStruct, binderCtx.References) ??
                typeof(object)
            if MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(inheritedClr, name).Count > 0 {
                return true
            }
        }
        for importedType in binderCtx.GetStaticImportTypes() {
            if BinderContext.ImportedTypeExposesStaticCallable(importedType, name) {
                return true
            }
        }
        for clrType in Scope.EnumerateStaticImportClrTypes() {
            if BinderContext.ClrTypeExposesStaticCallable(clrType, name) {
                return true
            }
        }
        return false
    }

    /// ADR-0187 / issue #4350: whether the only non-constructor callables named
    /// [`name`](paramref) are receiver-clause extension functions — no
    /// free function, function-valued local, enclosing-type member, or
    /// inherited CLR method shares the name.
    /// @param name The unqualified callee name.
    /// @returns `true` when every candidate is an extension function.
    private func IsExtensionOnlyCallableName(name string) bool {
        if !(Scope.TryLookupSymbol(name) is FunctionSymbol) {
            return false
        }
        let functions = Scope.TryLookupFunctions(name)
        if functions.IsDefaultOrEmpty || functions.Any((f FunctionSymbol) -> !f.IsExtension) {
            return false
        }
        if HasEnclosingMemberCallableCandidate(name) {
            return false
        }
        let effThis = GetEffectiveThisParameter()
        if effThis?.Type is StructSymbol receiverStruct {
            let inheritedClr = ExpressionBinder.GetInheritedClrBaseType(receiverStruct, binderCtx.References) ??
                typeof(object)
            if MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(inheritedClr, name).Count > 0 {
                return false
            }
        }
        return true
    }

    /// Issue #3527: whether [`name`](paramref) resolves to a genuine
    /// member of the type lexically enclosing the current call — an instance
    /// or static (`shared`) sibling method reached through the implicit
    /// `this` (issue #1147) or implicit static-self (issue #1585) paths,
    /// or a private helper on an enclosing interface default/static method
    /// body (ADR-0085 / ADR-0089 / ADR-0090). Member scope always shadows
    /// package scope inside the declaring type, mirroring C#: an unqualified
    /// call to a same-named member must never fall through to a same-named
    /// top-level package function or a same-named import, even though both
    /// are also visible through (cref:Scope).
    private func HasEnclosingMemberCallableCandidate(name string) bool {
        // Issue #1159: the implicit `this` an unqualified instance-member
        // reference would bind against (mirrors GetEffectiveThisParameter's
        // callers below).
        let effThis = GetEffectiveThisParameter()
        if effThis?.Type is StructSymbol receiverStruct {
            // Issue #1147: an unqualified call inside an instance method
            // resolves against the COMBINED instance + static (`shared`)
            // overload set of the enclosing type — mirror that union here.
            if !TypeMemberModel
                .GetMethods(receiverStruct, name, MemberQuery.Instance(MemberKinds.Method))
                .IsDefaultOrEmpty ||
                !TypeMemberModel
                    .GetMethods(receiverStruct, name, MemberQuery.InheritedStatic(MemberKinds.Method))
                    .IsDefaultOrEmpty {
                return true
            }
        } else if effThis?.Type is InterfaceSymbol receiverIface {
            // ADR-0085 / ADR-0090: implicit `this` inside an interface default
            // method body also sees the interface's own private helpers.
            if !TypeMemberModel
                .GetMethods(receiverIface, name, MemberQuery.Instance(MemberKinds.Method))
                .IsDefaultOrEmpty ||
                receiverIface.GetPrivateMethods(name).Length > 0 {
                return true
            }
        }
        if getCurrentFunction()?.ThisParameter == nil {
            // ADR-0089 / ADR-0090: implicit static-self dispatch inside a
            // static-virtual or private-static interface helper body.
            if GetImplicitStaticSelfOwner() is InterfaceSymbol staticIface {
                if !TypeMemberModel
                    .GetMethods(staticIface, name, MemberQuery.Static(MemberKinds.Method))
                    .IsDefaultOrEmpty ||
                    staticIface.GetStaticPrivateMethods(name).Length > 0 {
                    return true
                }
            } else if GetImplicitStaticSelfOwner() is StructSymbol staticStruct {
                // Issue #1585: implicit static-self dispatch inside a
                // `shared` method body of a user struct/class.
                if !TypeMemberModel
                    .GetMethods(staticStruct, name, MemberQuery.InheritedStatic(MemberKinds.Method))
                    .IsDefaultOrEmpty {
                    return true
                }
            }
        }
        let owner = (effThis?.Type ?? GetImplicitStaticSelfOwner()) as StructSymbol
        return owner != nil && GetInheritedImportedStaticCallBase(owner, name) != nil
    }

    private func GetLexicallyEnclosingStaticCallOwner(name string) StructSymbol? {
        let lexicalSelfType = GetEffectiveThisParameter()?.Type ?? GetImplicitStaticSelfOwner()
        for var enclosing TypeSymbol? = lexicalSelfType?.ContainingType;
            enclosing != nil;
            enclosing = enclosing!!.ContainingType {
            if enclosing is StructSymbol enclosingStruct &&
                !TypeMemberModel
                    .GetMethods(enclosingStruct, name, MemberQuery.Static(MemberKinds.Method))
                    .IsDefaultOrEmpty {
                return enclosingStruct
            }
        }
        return nil
    }

    /// Issue #2403 / ADR-0187 (#4350): whether a non-constructor callable named like the
    /// callee shadows `T(...)` construction or conversion. Receiver-clause extension
    /// functions never shadow a constructible source type: C# never considers an
    /// extension method for `new T(...)`, and cs2gs emits that spelling for it. The
    /// call binder and the unsafe `*T(expr)` pointer-cast spelling share this decision.
    /// @param hasSourceConstructibleType The precomputed source-type decision, or `null`.
    internal func CallableShadowsConstruction(syntax CallExpressionSyntax, hasSourceConstructibleType bool?) bool {
        if !HasNonConstructorCallableCandidate(syntax) {
            return false
        }
        if !IsExtensionOnlyCallableName(syntax.Identifier.ValueText) {
            return true
        }
        return !(
            hasSourceConstructibleType ??
                ClassifySourceConstructorTarget(
                    syntax,
                    nil,
                    syntax.TypeArgumentList?.Arguments.Count ?? -1,
                    out _,
                    out _,
                    out _
                )
        )
    }

    /// Issue #2455 / #3466: whether the call names a constructible SOURCE type, which
    /// takes precedence over CLR-imported-class construction.
    private func ClassifySourceConstructorTarget(
        syntax CallExpressionSyntax,
        resolvedType TypeSymbol?,
        ctorPreferredArity int32,
        out sourceTypeAmbiguous bool,
        out sourceTypeAmbiguousAtArity bool,
        out hasSourceConversionTarget bool
    ) bool {
        sourceTypeAmbiguous = false
        let hasImportedType = resolvedType == nil &&
            Scope.TryLookupImportedClassByArity(
                syntax.Identifier.ValueText,
                ctorPreferredArity,
                declaration: nil,
                out var importedCtorCandidate
            )
        var sourceCtorCandidate TypeSymbol? = resolvedType
        let foundSourceType = resolvedType != nil ||
            binderCtx.TryLookupSourceType(
                Scope,
                syntax.Identifier.ValueText,
                ctorPreferredArity,
                getCurrentFunction(),
                out sourceCtorCandidate,
                out sourceTypeAmbiguous
            )
        let requestedTypeArity = syntax.TypeArgumentList?.Arguments.Count ?? 0
        sourceTypeAmbiguousAtArity = resolvedType == nil &&
            !foundSourceType &&
            sourceTypeAmbiguous &&
            Scope.IsImportedSourceTypeAmbiguousAtArity(syntax.Identifier.ValueText, requestedTypeArity)
        let sourceTypeCandidateArity = switch sourceCtorCandidate {
            case s is StructSymbol when s.IsGenericDefinition: s.TypeParameters.Length
            case iface is InterfaceSymbol when iface.IsGenericDefinition: iface.TypeParameters.Length
            case del is DelegateTypeSymbol when del.IsGenericDefinition: del.TypeParameters.Length
            default: 0
        }
        let sourceTypeNotOverriddenByImport = foundSourceType &&
            sourceCtorCandidate != nil &&
            !(
                hasImportedType &&
                    binderCtx.ImportedTypeOverridesSourceType(
                        Scope,
                        syntax.Identifier.ValueText,
                        sourceCtorCandidate,
                        ctorPreferredArity,
                        getCurrentFunction(),
                        importedCtorCandidate!!.ClassType
                    )
            )
        hasSourceConversionTarget = sourceTypeNotOverriddenByImport &&
            !(sourceCtorCandidate is ImportedTypeSymbol) &&
            !(sourceCtorCandidate is StructSymbol) &&
            sourceTypeCandidateArity == requestedTypeArity &&
            syntax.Arguments.Count == 1
        return sourceTypeNotOverriddenByImport &&
            sourceCtorCandidate is StructSymbol sourceCtorStruct &&
            (ctorPreferredArity < 0 || sourceTypeCandidateArity == ctorPreferredArity) &&
            IsConstructibleSourceType(sourceCtorStruct, syntax.Arguments.Count)
    }

    private func IsConstructibleSourceType(
        type TypeSymbol?,
        argumentCount int32
    ) bool -> type is StructSymbol aggregate &&
        (
            aggregate.IsClass ||
                aggregate.IsInline ||
                aggregate.HasPrimaryConstructor ||
                (
                    argumentCount == 0 &&
                        !MetadataTypeSymbolQueries.IsImportedAggregate(aggregate) &&
                        aggregate.HasSynthesizedDataConstructor
                ) ||
                !aggregate.EffectiveExplicitConstructors.IsDefaultOrEmpty
        )

    private func RecordSourceConstructorFallbackCandidates(structType StructSymbol) {
        if !CallCandidateRecorder.IsEnabled {
            return
        }
        if !structType.EffectiveExplicitConstructors.IsDefaultOrEmpty {
            let ctors = structType.EffectiveExplicitConstructors
            let functions = ImmutableArray.CreateBuilder[FunctionSymbol](ctors.Length)
            for ctor in ctors {
                functions.Add(
                    if structType.IsGenericDefinition {
                        ctor.Function
                    } else {
                        CreateConstructedConstructorCandidate(ctor, structType)
                    }
                )
            }
            CallCandidateRecorder.RecordSourceConstructors(functions.MoveToImmutable(), structType)
            return
        }
        if structType.HasPrimaryConstructor {
            CallCandidateRecorder.RecordSourcePrimaryConstructor(structType)
        }
    }

    /// Binds calls with the same conversion and construction rules for simple and qualified targets.
    /// @param syntax The call syntax.
    /// @param resolvedType The exact qualified target, or null for ordinary lookup.
    /// @returns The bound call or conversion.
    func BindCallExpression(syntax CallExpressionSyntax, resolvedType TypeSymbol? = nil) BoundExpression {
        let frame = CallCandidateRecorder.Begin(syntax)
        binderCtx.ExpectCallArguments(syntax.Arguments)
        // ADR-0225 D6.5: the overload and argument reports of this call depend on its candidate set.
        let callDiagnostics = Diagnostics
        let callFramePushed = callDiagnostics.PushCallFrame(
            syntax,
            if resolvedType == nil { PrefixCallKind.Name } else { PrefixCallKind.Member }
        )
        try {
            // Issue #6805: overload resolution binds a function literal argument against each candidate, so each
            // literal binds once per target for the whole call and nested literals cost linear work.
            let startedLiteralCache = syntax.Arguments.Any(
                (argument ExpressionSyntax) -> GetLambdaArgumentSyntax(UnwrapNamedArgumentValue(argument)) != nil
            ) &&
                binderCtx.BeginRetriedBindingCaches()
            var bound BoundExpression
            try {
                bound = BindCallExpressionCore(syntax, resolvedType)
            } finally {
                binderCtx.EndRetriedBindingCaches(startedLiteralCache)
            }
            if verifyCallArgumentsAfterConversions != nil {
                bound = verifyCallArgumentsAfterConversions(
                    syntax.Arguments,
                    bound,
                    () -> BindCallExpressionCore(syntax, resolvedType)
                ) ??
                    bound
            }
            binderCtx.CompleteCall(bound, syntax.Arguments, call: syntax)
            CallCandidateRecorder.Stamp(frame, bound)
            // #6179: a later declaration can retarget the call and change the type of its result.
            PrefixRetarget.NoteCall(
                syntax,
                if resolvedType == nil { PrefixCallKind.Name } else { PrefixCallKind.Member },
                bound,
                resolvedType
            )
            return bound
        } finally {
            CallCandidateRecorder.End(frame)
            callDiagnostics.PopCallFrame(callFramePushed)
        }
    }

    private func BindCallExpressionCore(syntax CallExpressionSyntax, resolvedType TypeSymbol? = nil) BoundExpression {
        if syntax.ConversionTypeClause != nil {
            let compositeConversionType TypeSymbol? = bindTypeClause(syntax.ConversionTypeClause)
            if compositeConversionType == nil {
                return BoundErrorExpression(syntax)
            }
            if syntax.Arguments.Count != 1 {
                Diagnostics.ReportWrongArgumentCount(
                    syntax.ConversionTypeClause!!.Location,
                    compositeConversionType.Name,
                    expectedCount: 1,
                    actualCount: syntax.Arguments.Count
                )
                return BoundErrorExpression(syntax)
            }
            reportObsoleteUseIfApplicable(
                syntax.ConversionTypeClause!!.Location,
                compositeConversionType,
                compositeConversionType.Name
            )
            return bindExplicitConversionOperand(syntax.Arguments[0], compositeConversionType)
        }
        // Issue #2185: an indirect invocation whose callee is an arbitrary
        // function-typed expression (`(expr)(args)`, `expr!!(args)`, a curried
        // `f()(x)`, ...). The parser tags these with a non-null Callee (there is
        // no identifier to resolve), so dispatch on the bound callee expression's
        // (narrowed / null-forgiven) type rather than any syntactic callee shape.
        if syntax.Callee != nil {
            return BindIndirectCallExpression(syntax)
        }
        // Issue #3421 review: `cast[T](value)` is the unambiguous,
        // constructor-independent explicit-conversion form. Bind it before
        // callable/type lookup so no symbol named `cast` can redirect it.
        if resolvedType == nil &&
            syntax.Identifier.ValueText == "cast" &&
            tryBindIntrinsicCall(syntax, out var checkedCast) {
            return checkedCast!!
        }
        // Issue #6206: `fns[i](x)`, `matrix[i, j](x)`, `fns[jobs[i]](x)`, `fns[i]?(x)` parse
        // with `TypeArgumentList` because ADR-0020 commits `name[...](` to a generic call site.
        // When `Name` resolves to a non-callable variable in scope and the bracket items reshape
        // to index expressions, bind it as index-then-call.
        if resolvedType == nil &&
            syntax.Callee == nil &&
            syntax.ConversionTypeClause == nil &&
            syntax.TypeArgumentList is {} ambiguousTypeArguments &&
            TryBindVariableAsIndexThenCall(syntax, ambiguousTypeArguments, out var indexedVariableCall) {
            return indexedVariableCall
        }
        // ADR-0065 §2: a bare `init(args)` call inside a constructor body is
        // a self-delegation to a sibling constructor on the same aggregate. This
        // is the only legal use of `init` as a callable identifier. Recognise
        // it before any other call-binding path so the generic identifier
        // fallback at the bottom doesn't surface a misleading "unknown
        // function" diagnostic.
        if resolvedType == nil &&
            syntax.TypeArgumentList == nil &&
            syntax.Identifier.Kind == SyntaxKind.IdentifierToken &&
            syntax.Identifier.ValueText == "init" {
            let inCtor FunctionSymbol? = getCurrentFunction()
            if inCtor != nil &&
                inCtor.IsSpecialName &&
                inCtor.Name == ".ctor" &&
                inCtor.ReceiverType is StructSymbol owningClass &&
                !owningClass.ExplicitConstructors.IsDefaultOrEmpty {
                return BindConstructorChainingExpression(syntax, owningClass, inCtor)
            }
        }
        // Issue #1263: when the construction carries an explicit type-argument
        // list (`Op[int32](5)`), resolve the constructed type by (name, arity)
        // so a non-generic `Op` and a generic `Op[T]` can coexist. With no type
        // arguments the arity is -1 ("no preference"), preferring the arity-0
        // type — so `Op(...)` keeps picking the non-generic `Op`. This reuses
        // the same #1051 arity-keyed type-alias lookup the type-reference and
        // struct-literal paths already use.
        let ctorPreferredArity = if syntax.TypeArgumentList != nil {
            syntax.TypeArgumentList.Arguments.Count
        } else {
            -1
        }
        // Issue #2455: a genuinely resolvable SOURCE type alias (a struct or
        // class declared in THIS compilation, via BoundScope.TryLookupTypeAlias
        // — which never sees CLR-imported types) that is itself constructible
        // takes precedence over CLR-imported-class construction a few lines
        // below, mirroring (a) how a same-named source function/method already
        // shadows a colliding imported CLR type in call position
        // (HasNonConstructorCallableCandidate, issue #2403), and (b) how the
        // struct/class-literal binder (BindStructLiteralExpression) already
        // checks TryLookupTypeAlias before ever falling back to
        // TryLookupImportedClass. Without this, `Type(...)` for a same-simple-
        // name source struct/class colliding with an imported CLR class (e.g.
        // a package-qualified source construction like
        // `Oahu.Audible.Json.ChapterInfo()` peeled and rebound by simple name
        // — see TryBindQualifiedSourceTypeConstruction) always constructed the
        // CLR type, never the source one, regardless of import order,
        // qualification, or the qualified-construction package hint — because
        // tryBindClrConstructorCall/TryLookupImportedClass ran unconditionally
        // before the source-type-alias checks further down ever got a chance.
        // Issue #3466: a nested source type keeps that precedence only inside
        // its containing lexical scope; outside it, an explicit alias or
        // same-named top-level import remains the visible constructor target.
        let hasSourceConstructibleType = ClassifySourceConstructorTarget(
            syntax,
            resolvedType,
            ctorPreferredArity,
            out var sourceTypeAmbiguous,
            out var sourceTypeAmbiguousAtArity,
            out var hasSourceConversionTarget
        )
        let sourceTypeTakesPrecedenceOverClr = hasSourceConstructibleType || hasSourceConversionTarget
        // Issue #2403 / #2549: a resolvable non-constructor callable (same-compilation
        // free/extension function, or an implicit-`this` instance/static
        // sibling/inherited CLR method) with this name takes precedence over ALL THREE CLR
        // constructor/conversion fallback paths below, mirroring how a
        // same-named source method always shadows a colliding imported CLR
        // type (e.g. `System.Net.Http.HttpClient`) in call position. Computed
        // once and reused by all three gates; see HasNonConstructorCallableCandidate's
        // remarks for why only existence (not full overload applicability) is
        // checked here.
        let hasNonConstructorCallable = resolvedType == nil &&
            CallableShadowsConstruction(syntax, hasSourceConstructibleType)
        // Issue #6291: an ambiguous imported source type at the call's arity reports GS0496
        // before CLR constructor fallback can resolve a non-generic namesake (e.g. System.Range).
        if !hasNonConstructorCallable && sourceTypeAmbiguousAtArity {
            if syntax.TypeArgumentList is {} ambiguousTypeArguments {
                for argument in ambiguousTypeArguments.Arguments {
                    let _ = bindTypeClause(argument)
                }
            }
            BindCallArgumentsForErrorRecovery(syntax.Arguments)
            Diagnostics.ReportAmbiguousSourceType(syntax.Identifier.Location, syntax.Identifier.ValueText)
            return BoundErrorExpression(syntax)
        }
        // Phase 4-exit: prefer CLR class instantiation over the single-arg
        // conversion-call hijack below, so that `StringBuilder(16)` resolves
        // to a CLR ctor rather than `conversions.BindConversion(int → StringBuilder)`.
        // Also handles closed-generic imports (`List[int]()`,
        // `Dictionary[string, int]()`). Interpreter-only — resolves a
        // ConstructorInfo and emits BoundClrConstructorCallExpression.
        if resolvedType == nil &&
            !hasNonConstructorCallable &&
            !sourceTypeTakesPrecedenceOverClr &&
            tryBindClrConstructorCall(syntax, out var clrCtorCall) {
            return clrCtorCall!!
        }
        let conversionType = if hasNonConstructorCallable {
            nil
        } else {
            resolvedType ?? lookupTypeWithArity(syntax.Identifier, ctorPreferredArity)
        }
        let hasSingleInlineOutArgument = syntax.Arguments.Count == 1 &&
            (
                UnwrapNamedArgumentValue(syntax.Arguments[0]) is RefArgumentExpressionSyntax and
                    {IsInlineDeclaration: true}
            )
        if !hasNonConstructorCallable &&
            syntax.Arguments.Count == 1 &&
            !hasSingleInlineOutArgument &&
            conversionType is TypeSymbol {
            var explicitConversionType TypeSymbol? = TryConstructConversionTarget(syntax, conversionType)
            if explicitConversionType == nil {
                BindCallArgumentsForErrorRecovery(syntax.Arguments)
                return BoundErrorExpression(syntax)
            }
            // Issue #663: when the call carries a `?` token (e.g. `string?(x)`),
            // wrap the resolved type in NullableTypeSymbol so the conversion
            // targets the nullable form.
            if syntax.NullableQuestionToken != nil {
                explicitConversionType = binderCtx.BindSourceNullable(
                    explicitConversionType,
                    syntax.NullableQuestionToken.Location
                )
            }
            // A class exposing a one-argument constructor shape reserves
            // `T(value)` for construction. `cast[T](value)` is the unambiguous
            // checked-cast spelling when construction and conversion overlap.
            // This decision uses declaration shape only: binding the argument
            // speculatively here and again in the constructor binder can
            // duplicate capture/spill state even if diagnostics are truncated.
            let singleArgClass StructSymbol? = conversionType as StructSymbol
            let typeArgumentsMatchConversionTarget = if syntax.TypeArgumentList is {} callTypeArgumentList {
                singleArgClass != nil &&
                    singleArgClass.IsGenericDefinition == true &&
                    callTypeArgumentList.Arguments.Count == singleArgClass.TypeParameters.Length
            } else {
                true
            }
            if singleArgClass != nil &&
                singleArgClass.IsClass &&
                typeArgumentsMatchConversionTarget &&
                (syntax.NullableQuestionToken != nil || !HasSingleArgumentConstructorShape(singleArgClass)) {
                reportObsoleteUseIfApplicable(
                    syntax.Identifier.Location,
                    explicitConversionType,
                    explicitConversionType.Name
                )
                if syntax.NullableQuestionToken == nil &&
                    IsConstructibleSourceType(singleArgClass, syntax.Arguments.Count) {
                    RecordSourceConstructorFallbackCandidates(
                        if syntax.TypeArgumentList != nil && explicitConversionType is StructSymbol closedStruct {
                            closedStruct
                        } else {
                            singleArgClass
                        }
                    )
                }
                return bindExplicitConversionOperand(syntax.Arguments[0], explicitConversionType)
            }
            if syntax.NullableQuestionToken != nil ||
                !IsConstructibleSourceType(conversionType, syntax.Arguments.Count) {
                // ADR-0047 §6 / #175: `Type(x)` as an explicit conversion
                // is still a use of the named type.
                reportObsoleteUseIfApplicable(
                    syntax.Identifier.Location,
                    explicitConversionType,
                    explicitConversionType.Name
                )
                return bindExplicitConversionOperand(syntax.Arguments[0], explicitConversionType)
            }
        }
        // Phase 3.B.3 sub-step 2: `ClassName(arg1, arg2, ...)` invokes the
        // class's primary constructor when the call target resolves to a
        // class type with a declared primary ctor. Issue #524: a class
        // declaring no explicit `init(...)` and no primary constructor is
        // still constructible via `ClassName()` against the synthesized
        // parameterless default constructor — the emitter already produces
        // a `.ctor()` for such classes (see EmitClassDefaultConstructor),
        // so we just need the binder to route `ClassName()` through here.
        // Issue #1069: a value struct (e.g. a `data struct`) declaring a
        // primary constructor is also positionally constructible —
        // `Entry(1, 2)` lowers to a struct literal initializing its fields.
        if !hasNonConstructorCallable &&
            conversionType is StructSymbol classType &&
            IsConstructibleSourceType(classType, syntax.Arguments.Count) {
            return BindConstructorCallExpression(syntax, classType)
        }
        // Reject invalid type arguments on non-constructible type calls (#6278, #6284).
        if !hasNonConstructorCallable &&
            syntax.TypeArgumentList != nil &&
            conversionType is TypeSymbol nonConstructibleType &&
            TryConstructConversionTarget(syntax, nonConstructibleType) == nil {
            BindCallArgumentsForErrorRecovery(syntax.Arguments)
            return BoundErrorExpression(syntax)
        }
        if !hasNonConstructorCallable &&
            conversionType == nil &&
            sourceTypeAmbiguous &&
            syntax.TypeArgumentList is {} ambiguousWrongArityArgs {
            let expectedArity = Scope.GetGenericArityOfName(
                syntax.Identifier.ValueText,
                ambiguousWrongArityArgs.Arguments.Count,
                (arity int32) -> lookupTypeWithArity(syntax.Identifier, arity)
            )
            for argument in ambiguousWrongArityArgs.Arguments {
                let _ = bindTypeClause(argument)
            }
            BindCallArgumentsForErrorRecovery(syntax.Arguments)
            Diagnostics.ReportWrongTypeArgumentCount(
                ambiguousWrongArityArgs.Location,
                syntax.Identifier.ValueText,
                expectedArity,
                ambiguousWrongArityArgs.Arguments.Count
            )
            return BoundErrorExpression(syntax)
        }
        // Issue #988: `T()` constructs the type parameter `T` when the enclosing
        // generic declares an `init()` default-constructor constraint (`[T init()]`).
        // Lowered to a reified `Activator.CreateInstance<T>()` (ADR-0087). A
        // type parameter has no user-callable members, so a zero-argument call
        // to it can only mean construction. When the `init()` constraint is
        // absent we cannot guarantee an accessible parameterless constructor, so
        // report GS0389 pointing at the missing constraint.
        if syntax.Arguments.Count == 0 &&
            syntax.TypeArgumentList == nil &&
            (resolvedType ?? lookupType(syntax.Identifier.ValueText)) is TypeParameterSymbol typeParam {
            if typeParam.HasDefaultConstructorConstraint {
                return BoundTypeParameterConstructionExpression(syntax, typeParam)
            }
            Diagnostics.ReportConstructedTypeParameterRequiresNewConstraint(syntax.Identifier.Location, typeParam.Name)
            return BoundErrorExpression(nil)
        }
        if resolvedType != nil {
            Diagnostics.ReportNotAFunction(syntax.Identifier.Location, resolvedType.Name)
            return BoundErrorExpression(syntax)
        }
        if tryBindIntrinsicCall(syntax, out var intrinsic) {
            return intrinsic!!
        }
        // Issue #343 / #6221: pre-validate named-argument layout (positional precedes
        // named, no duplicate names). When layout fails, continue binding arguments and resolving
        // the callee with extra reports dropped so the semantic model keeps both (#6221).
        let layoutOk = TryAnalyzeCallArgumentLayout(syntax.Arguments, out _, out var argumentNames)
        let layoutDiagMark = Diagnostics.Count
        var boundArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        // Issue #951: untyped arrow lambdas whose binding
        // is deferred until the callee's parameter types are known, so the
        // target delegate shape can drive lambda-parameter-type inference.
        // Without the deferral the lambda binds with no target, reports GS0304
        // ("cannot infer parameter type"), and aborts the call — even though
        // the parameter (e.g. `Func[int32, int32]` / `(int32) -> int32`)
        // fully determines the lambda's shape.
        var deferredArrowLambdas HashSet[LambdaExpressionSyntax]? = nil
        // ADR-0060: argument binding needs the matching parameter to resolve
        // inline `out var`/`out let`/`out _` payloads. For free-function calls
        // we don't have the FunctionSymbol resolved until below, so we first
        // bind everything with parameter=null (the inline-out form falls back
        // to its declared type) and patch up the type later. The plain
        // lvalue ref/in/out form is parameter-independent.
        let symbol Symbol? = Scope.TryLookupSymbol(syntax.Identifier.ValueText)
        if symbol is VariableSymbol callTarget &&
            AccessibilityChecker.TryGetInaccessibleImplicitMemberRead(
                callTarget,
                getCurrentFunction(),
                out var declaringOwner,
                out var memberName,
                out var memberAccessibility
            ) {
            if !layoutOk {
                binderCtx.RecordCallCallee(syntax, () -> BuildFailedCalleeLoad(callTarget, syntax, nil))
                BindCallArgumentsForLayoutRecovery(syntax.Arguments)
                return BoundErrorExpression(nil)
            }
            let owner = Invariant.Required(
                declaringOwner,
                "an inaccessible implicit callable member has a declaring owner",
                expression: "declaringOwner"
            )
            Diagnostics.ReportMemberInaccessible(
                syntax.Identifier.Location,
                memberName,
                owner.Name,
                memberAccessibility
            )
            // #6199: the callee answers the member that the name resolves to, as a receiver call does.
            binderCtx.RecordCallCallee(syntax, () -> BuildFailedCalleeLoad(callTarget, syntax, nil))
            return BoundErrorExpression(nil)
        }
        // Issue #2066: a smart-cast null-guard (`if x != nil { x(...) }`)
        // narrows the static type seen by a bare *read* of `x`, but the direct
        // call-syntax checks below key off the declared `VariableSymbol.Type`
        // (still `T?`) rather than any bound/narrowed read. Without this,
        // `snapshot(count)` on a null-guarded `TickHandler?` local fails to
        // match the function/delegate call branches and reports "not a
        // function". Mirror the narrowing lookup the name-expression path
        // uses (see ExpressionBinder.TryGetNarrowedType) so a narrowed
        // nullable local dispatches through the same call paths as an
        // already non-nullable one.
        let narrowedCallTargetType TypeSymbol? = if symbol is VariableSymbol callTargetVariable {
            TryGetNarrowedVariableType(callTargetVariable)
        } else {
            default(TypeSymbol?)
        }
        let layoutNarrowingRollback = if layoutOk {
            default(Action?)
        } else {
            captureCallArgumentPrebindRollback?(syntax)
        }
        let layoutPreArgumentsNarrowing = if layoutOk {
            default(StatementBinder.NarrowingBindSnapshot)
        } else {
            CaptureNarrowingBindSnapshot()
        }
        if symbol is ImplicitPropertyVariableSymbol || symbol is ImplicitStaticPropertyVariableSymbol {
            let preCalleeLoad = BuildCalleeLoad(cast[VariableSymbol](symbol), syntax.Identifier, narrowedCallTargetType)
            ApplySubExpressionNarrowingEffects(syntax.Identifier, preCalleeLoad)
        }
        let prebindDiagMark = Diagnostics.Count
        let rollbackPrebind = captureCallArgumentPrebindRollback?(syntax)
        let preArgumentsNarrowing = CaptureNarrowingBindSnapshot()
        var previousFixedFrameKind PrefixCallKind? = nil
        if PrefixBindingContext.Current is {} prefixCut && !prefixCut.LaterOverloadsPossible && resolvedType == nil {
            if symbol is FunctionSymbol {
                let fnOverloads = Scope.TryLookupFunctions(syntax.Identifier.ValueText)
                if fnOverloads.Length == 1 &&
                    !fnOverloads[0].IsGeneric &&
                    !HasEnclosingMemberCallableCandidate(syntax.Identifier.ValueText) {
                    PrefixBindingContext.AddFixedSignatureCall(syntax)
                }
            } else if symbol is VariableSymbol varSym &&
                !(varSym is GlobalVariableSymbol && PrefixBindingContext.LaterGlobalCanHide(syntax)) &&
                !PrefixBindingContext.IsProvisionalVariable(varSym) &&
                IsCallableValueType(narrowedCallTargetType ?? varSym.Type) {
                PrefixBindingContext.AddFixedSignatureCall(syntax)
                previousFixedFrameKind = Diagnostics.ReplaceCallFrameKind(syntax, PrefixCallKind.Fixed)
            }
        }
        try {
            for argument in syntax.Arguments {
                // Issue #343: a named-argument wrapper carries the value expression
                // we want to bind; unwrap it so the value is bound on its own.
                let argSyntax = UnwrapNamedArgumentValue(argument)
                let lambdaSyntax = GetLambdaArgumentSyntax(argSyntax)
                recordDeferredArgumentSnapshot?(argSyntax)
                var boundArgument BoundExpression
                if argSyntax is RefArgumentExpressionSyntax refArg {
                    // The first binding pass has no resolved parameter for inline out arguments.
                    boundArgument = bindRefArgumentExpression(refArg, nil)
                } else if layoutOk &&
                    bindLambdaWithTarget != nil &&
                    lambdaSyntax is {} deferredLambda &&
                    IsUntypedArrowLambda(deferredLambda) {
                    // Issue #951: defer; bind once the parameter delegate target is
                    // known (per-position loop below). A placeholder carrying the
                    // lambda syntax keeps argument positions aligned.
                    (
                        (
                            if deferredArrowLambdas == nil {
                                (deferredArrowLambdas = HashSet[LambdaExpressionSyntax]())
                            } else {
                                deferredArrowLambdas
                            }
                        )!!
                    ).Add(deferredLambda)
                    boundArgument = BoundErrorExpression(deferredLambda)
                } else {
                    boundArgument = if layoutOk {
                        BindOverloadArgumentValue(argSyntax)
                    } else {
                        bindExpression(argSyntax)
                    }
                }
                ApplySubExpressionNarrowingEffects(argSyntax, boundArgument)
                boundArguments.Add(boundArgument)
            }
            let initialArguments = boundArguments.ToImmutable()
            let overloadDiagMark = Diagnostics.Count
            let argumentsHaveErrors = Diagnostics.HasErrorSince(prebindDiagMark)
            using let resolution = Diagnostics.TrackCallResolution(syntax)
            var result = BindCallExpressionAfterArguments(
                syntax,
                resolvedType,
                argumentNames,
                boundArguments,
                deferredArrowLambdas,
                rollbackPrebind,
                prebindDiagMark,
                symbol,
                narrowedCallTargetType,
                preArgumentsNarrowing
            )
            if layoutOk && conversions.TryRefreshReboundArguments(initialArguments, out var refreshedArguments) {
                Diagnostics.TruncateNonReboundSince(overloadDiagMark)
                resolution.Reset()
                result = BindCallExpressionAfterArguments(
                    syntax,
                    resolvedType,
                    argumentNames,
                    refreshedArguments.ToBuilder(),
                    deferredArrowLambdas,
                    rollbackPrebind,
                    prebindDiagMark,
                    symbol,
                    narrowedCallTargetType,
                    preArgumentsNarrowing
                )
            }
            if !layoutOk {
                Diagnostics.TruncateTo(layoutDiagMark)
                layoutNarrowingRollback?.Invoke()
                RestoreNarrowingBindSnapshot(layoutPreArgumentsNarrowing)
                for argument in syntax.Arguments {
                    Scope.RemoveVariablesDeclaredInSpan(argument.SyntaxTree, argument.Span)
                }
                return if result is BoundErrorExpression {
                    result
                } else {
                    BoundErrorExpression.FindFailedCall(result) ?? BoundErrorExpression(nil)
                }
            }
            resolution.Complete()
            var recovered BoundExpression? = nil
            if resolvedType == nil &&
                (symbol == nil || symbol is FunctionSymbol{Package: {}}) &&
                !binderCtx.InConstructorInitializer &&
                !argumentsHaveErrors &&
                resolution.RejectionDiagnostics != nil {
                recovered = TryRecoverBareCall(
                    syntax,
                    initialArguments,
                    argumentNames,
                    preArgumentsNarrowing,
                    deferredArrowLambdas,
                    resolution
                )
            }
            if recovered != nil {
                result = recovered
            } else {
                resolution.BindUntargetedArguments()
            }
            if syntax.NullableQuestionToken != nil {
                intersectNarrowingWithSnapshot?(preArgumentsNarrowing)
            }
            return result
        } finally {
            if previousFixedFrameKind is {} oldFrameKind {
                let _ = Diagnostics.ReplaceCallFrameKind(syntax, oldFrameKind)
            }
        }
    }

    private func TryRecoverBareCall(
        syntax CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot,
        deferredArrowLambdas HashSet[LambdaExpressionSyntax]?,
        resolution DiagnosticBag.CallResolution
    ) BoundExpression? {
        let receiver = GetEffectiveThisParameter()
        if (receiver?.Type ?? GetImplicitStaticSelfOwner()) is not{} receiverType ||
            receiverType is not StructSymbol owner ||
            ExpressionBinder.GetInheritedClrBaseType(owner, binderCtx.References) is not{} importedBase {
            return nil
        }
        if resolution.RejectionDiagnostics is not{Count: > 0} errors ||
            arguments.Any(
                (arg BoundExpression) -> arg is BoundErrorExpression && arg.Syntax is not LambdaExpressionSyntax
            ) {
            return nil
        }
        let restoreFlow = captureCallArgumentPrebindRollback?(syntax)
        let probeMark = Diagnostics.Count
        using let probe = Diagnostics.BeginTransaction()
        let recovered = BindBareCallRecoveryCandidates(
            owner,
            receiver,
            importedBase,
            syntax,
            arguments,
            argumentNames,
            preArgumentsNarrowing,
            deferredArrowLambdas
        )
        let isAmbiguous = recovered is BoundErrorExpression{IsRecoveredCallAmbiguity: true}
        // A placeholder matches only the delegate shape, not the lambda body.
        if recovered == nil ||
            (isAmbiguous && deferredArrowLambdas is {Count: > 0}) ||
            (!isAmbiguous && (recovered is BoundErrorExpression || Diagnostics.HasErrorSince(probeMark))) ||
            IsSameRecoveredMethod(recovered, resolution.RejectedCandidate) {
            restoreFlow?.Invoke()
            return nil
        }
        probe.Commit()
        for error in errors {
            Diagnostics.SuppressRecoveredDiagnostic(error)
        }
        return recovered
    }

    private func IsSameRecoveredMethod(expression BoundExpression, candidate object?) bool {
        if candidate == nil {
            return false
        }
        var call = expression
        while true {
            if call is BoundBlockExpression block {
                call = block.Expression
            } else if call is BoundConversionExpression conversion {
                call = conversion.Expression
            } else {
                break
            }
        }
        if candidate is FunctionSymbol source && call is BoundCallExpression bound {
            return object.ReferenceEquals(
                source.OriginalDefinition ?? source,
                bound.Function.OriginalDefinition ?? bound.Function
            )
        }
        if candidate is MethodInfo method {
            let recovered = if call is BoundImportedCallExpression staticCall {
                staticCall.Function.Method
            } else {
                (call as BoundImportedInstanceCallExpression)?.Method
            }
            return recovered != nil &&
                recovered.Module == method.Module &&
                recovered.MetadataToken == method.MetadataToken
        }
        return false
    }

    private func BindBareCallRecoveryCandidates(
        owner StructSymbol,
        receiver ParameterSymbol?,
        importedBase Type,
        syntax CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot,
        deferredArrowLambdas HashSet[LambdaExpressionSyntax]?
    ) BoundExpression? {
        if !TryResolveImplicitInheritedTypeArguments(syntax.TypeArgumentList, out var clrTypes, out var typeSymbols) {
            return nil
        }
        let name = syntax.Identifier.ValueText
        let SelectSource = func(level StructSymbol, includeInstance bool, staticRecoveryContext bool)(
            HasApplicableTier bool,
            Method FunctionSymbol?,
            Ambiguous bool
        ) {
            let candidates = TypeMemberModel
                .GetMethods(level, name, MemberQuery(includeInstance, true, false, MemberKinds.Method))
                .Where(
                    (fn FunctionSymbol) -> !fn.IsOverride &&
                        AccessibilityChecker.IsAccessible(fn.Accessibility, level, getCurrentFunction())
                )
                .ToImmutableArray()
            let status = TrySelectApplicableInstanceOverload(
                candidates,
                arguments,
                syntax,
                argumentNames,
                level,
                typeSymbols,
                false,
                out var selected,
                out var applicable,
                staticRecoveryContext: staticRecoveryContext
            )
            return (
                status != UserCandidateMatchStatus.NoApplicableCandidate ||
                    (staticRecoveryContext && !applicable.IsEmpty) ||
                    WouldBypassNilSafety(candidates, arguments, argumentNames, syntax),
                selected,
                status == UserCandidateMatchStatus.Ambiguous
            )
        }
        let BindSource = func(level StructSymbol, winner FunctionSymbol) BoundExpression? {
            if winner.IsStatic {
                return bindUserTypeStaticCall?(level, syntax, arguments, preArgumentsNarrowing, winner)
            }
            return if receiver != nil {
                BindUserInstanceCall(BoundVariableExpression(nil, receiver), winner, arguments, syntax, argumentNames)
            } else {
                nil
            }
        }
        var sourceStatic(Owner StructSymbol, Method FunctionSymbol)? = nil
        // A nearer applicable source declaration hides farther imported methods.
        for level in owner.GetHierarchy() {
            let (hasTier, method, ambiguous) = SelectSource(level, true, receiver == nil)
            if !hasTier {
                continue
            }
            if method == nil {
                return if ambiguous { ReportRecoveredCallAmbiguity(syntax) } else { BoundErrorExpression(syntax) }
            }
            if !method.IsStatic {
                return BindSource(level, method)
            }
            sourceStatic = (level, method)
            break
        }
        if receiver != nil && sourceStatic == nil {
            if tryBindInheritedClrInstanceCall(
                BoundVariableExpression(nil, receiver),
                importedBase,
                name,
                arguments,
                syntax,
                out var instanceCall,
                clrTypes,
                typeSymbols,
                argumentNames,
                allowProtectedInherited: true,
                recoveryStatic: false
            ) {
                return instanceCall
            }
        }
        if owner.ContainingType != nil && CanRecoverEnclosingStatic(owner, importedBase, name) {
            for var level = owner.ContainingType; level != nil; level = level?.ContainingType {
                if level is StructSymbol enclosing {
                    let (hasTier, method, ambiguous) = SelectSource(enclosing, false, false)
                    if hasTier {
                        return if method != nil {
                            BindSource(enclosing, method)
                        } else if ambiguous {
                            ReportRecoveredCallAmbiguity(syntax)
                        } else {
                            BoundErrorExpression(syntax)
                        }
                    }
                }
            }
        }
        let packageStatus = TrySelectApplicableInstanceOverload(
            Scope
                .TryLookupFunctions(name)
                .Where((fn FunctionSymbol) -> fn.Package != nil && fn.ExplicitReceiverParameter == nil)
                .ToImmutableArray(),
            arguments,
            syntax,
            argumentNames,
            nil,
            typeSymbols,
            false,
            out var packageMethod,
            out _
        )
        if packageStatus == UserCandidateMatchStatus.Ambiguous {
            return ReportRecoveredCallAmbiguity(syntax)
        }
        if packageMethod != nil {
            return BindCallExpressionAfterArguments(
                syntax,
                nil,
                argumentNames,
                arguments.ToBuilder(),
                deferredArrowLambdas,
                nil,
                Diagnostics.Count,
                packageMethod,
                nil,
                preArgumentsNarrowing,
                packageFallback: packageMethod
            )
        }
        let sourceImports = binderCtx
            .GetStaticImportTypes()
            .Where((type StructSymbol) -> BinderContext.ImportedTypeExposesStaticMember(type, name))
            .ToArray()
        if sourceImports.Length == 1 {
            let (hasTier, method, ambiguous) = SelectSource(sourceImports[0], false, false)
            if hasTier {
                return if method != nil {
                    BindSource(sourceImports[0], method)
                } else if ambiguous {
                    ReportRecoveredCallAmbiguity(syntax)
                } else {
                    BoundErrorExpression(syntax)
                }
            }
        }
        let clrImports = Scope
            .EnumerateStaticImportClrTypes()
            .Where((type Type) -> BinderContext.ClrTypeExposesStaticMember(type, name))
            .ToArray()
        if clrImports.Length == 1 {
            let imported = clrImports[0]
            if tryBindInheritedClrInstanceCall(
                BoundDefaultExpression(
                    nil,
                    TypeSymbol.FromClrTypeWithoutNullability(imported, NullabilityFreeReason.IdentityComparison)
                ),
                imported,
                name,
                arguments,
                syntax,
                out var importedStatic,
                clrTypes,
                typeSymbols,
                argumentNames,
                recoveryStatic: true
            ) {
                return importedStatic
            }
        }
        if sourceStatic is {} source {
            return BindSource(source.Owner, source.Method)
        }
        if tryBindInheritedClrInstanceCall(
            BoundDefaultExpression(nil, owner),
            importedBase,
            name,
            arguments,
            syntax,
            out var staticCall,
            clrTypes,
            typeSymbols,
            argumentNames,
            allowProtectedInherited: true,
            recoveryStatic: true
        ) {
            return staticCall
        }
        return nil
    }

    private func ReportRecoveredCallAmbiguity(syntax CallExpressionSyntax) BoundErrorExpression {
        Diagnostics.ReportAmbiguousOverloadResolution(syntax.Identifier.Location, syntax.Identifier.ValueText)
        return BoundErrorExpression(syntax){IsRecoveredCallAmbiguity = true}
    }

    private func CanRecoverEnclosingStatic(owner StructSymbol, importedBase Type, name string) bool {
        if !TypeMemberModel.GetMethods(owner, name, MemberQuery(true, true, true, MemberKinds.Method)).IsEmpty {
            return false
        }
        // The released lookup can continue to an enclosing type past an Object member.
        // Other inherited declarations keep their name in the class scope.
        for var level Type? = importedBase;
            level != nil && !level.IsSameAs(typeof(object));
            level = ClrTypeUtilities.SafeGetBaseType(level) {
            let flags = BindingFlags.DeclaredOnly | BindingFlags.Public | BindingFlags.NonPublic |
            BindingFlags.Static | BindingFlags.Instance
            if ClrTypeUtilities
                .SafeGetMethods(level, flags)
                .Any(
                    (method MethodInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(method, name) &&
                        (method.IsPublic || method.IsFamily || method.IsFamilyOrAssembly)
                ) {
                return false
            }
        }
        return true
    }

    private func BindCallExpressionAfterArguments(
        syntax CallExpressionSyntax,
        resolvedType TypeSymbol?,
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        deferredArrowLambdas HashSet[LambdaExpressionSyntax]?,
        rollbackPrebind Action?,
        prebindDiagMark int32,
        symbol Symbol?,
        narrowedCallTargetType TypeSymbol?,
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot,
        packageFallback FunctionSymbol? = nil
    ) BoundExpression {
        var boundArguments = boundArguments
        // Issue #1566: an accessible in-scope member of the enclosing type
        // shadows a same-named top-level EXTENSION function for an unqualified,
        // receiver-less call — mirroring C#, where an in-scope member hides an
        // extension method. Extension functions are flattened into the global
        // function table (issue #1103) so `TryLookupSymbol` returns them for
        // free-call syntax; when the resolved name denotes only extension
        // function(s), route through the implicit-`this` member-resolution path
        // first. If the enclosing type exposes no matching member the block
        // falls through and the extension binds exactly as before (so both the
        // receiver-form `x.Ext(...)` and free-call extension usage, and calls
        // from types with no such member, are unaffected).
        let resolvedIsExtensionOnly = symbol is FunctionSymbol && IsAllExtensionOverloadSet(syntax.Identifier.ValueText)
        // Issue #3527: a same-named PACKAGE-level function is visible through
        // the same scope symbol table as any enclosing-type member (issue
        // #1566's extension case above), but must not shadow a genuine
        // instance/static (`shared`) sibling method — member scope always
        // wins over package scope inside the declaring type. Without this, an
        // unqualified call inside a `shared` method silently bound to a
        // same-named package function ahead of the type's own (possibly
        // private) `shared` method, with no diagnostic.
        // Restricted to `Package != null` so a GENERIC LOCAL FUNCTION —
        // declared into this same scope table via `Scope.TryDeclareFunction`
        // (LambdaBinder.PrepareGenericLocalFunctionDeclaration) but built with
        // the no-package `FunctionSymbol` constructor — is never treated as
        // a shadowable package function. Ordinary lexical shadowing must
        // still let a local function of the same name win over a sibling
        // member, exactly as it did before this fix.
        let resolvedIsShadowedByEnclosingMember = symbol is FunctionSymbol shadowCandidateFunction &&
            shadowCandidateFunction.Package != nil &&
            !resolvedIsExtensionOnly &&
            HasEnclosingMemberCallableCandidate(syntax.Identifier.ValueText)
        if packageFallback == nil && (symbol == nil || resolvedIsExtensionOnly || resolvedIsShadowedByEnclosingMember) {
            if binderCtx.InConstructorInitializer &&
                GetConstructorInitializerReceiverType() is {} initializerReceiverType {
                let staticMethods = TypeMemberModel.GetMethods(
                    initializerReceiverType,
                    syntax.Identifier.ValueText,
                    MemberQuery.Static(MemberKinds.Method)
                )
                if !staticMethods.IsDefaultOrEmpty {
                    if bindUserTypeStaticCall != nil {
                        return InvokeUserTypeStaticCall(
                            initializerReceiverType,
                            syntax,
                            rollbackPrebind,
                            prebindDiagMark,
                            boundArguments.ToImmutable(),
                            preArgumentsNarrowing
                        )
                    }
                    let staticMethod FunctionSymbol? = SelectInstanceOverloadOrReport(
                        staticMethods,
                        boundArguments.ToImmutable(),
                        syntax,
                        syntax.Identifier.ValueText,
                        argumentNames
                    )
                    if staticMethod == nil {
                        return BoundErrorExpression(syntax)
                    }
                    return BindImplicitStaticSelfCallFallback(
                        staticMethod,
                        syntax,
                        boundArguments.ToImmutable(),
                        argumentNames
                    )
                } else if !TypeMemberModel
                    .GetMethods(
                        initializerReceiverType,
                        syntax.Identifier.ValueText,
                        MemberQuery.Instance(MemberKinds.Method)
                    )
                    .IsDefaultOrEmpty {
                    Diagnostics.ReportConstructorInitializerCannotReferenceInstanceMember(
                        syntax.Identifier.Location,
                        syntax.Identifier.ValueText
                    )
                    return BoundErrorExpression(syntax)
                }
            }
            // Implicit `this`: if we are inside an instance method body and the
            // name matches a sibling method on the receiver type, dispatch via
            // `this.<method>(args)` automatically.
            // Issue #1159: `effThis` is the enclosing instance method's `this`
            // even when this call sits inside a lambda body (whose synthetic
            // enclosing function carries no receiver), so unqualified
            // enclosing-instance member calls resolve and capture `this`.
            let effThis ParameterSymbol? = GetEffectiveThisParameter()
            if effThis != nil && effThis.Type is StructSymbol implicitReceiverStruct {
                // Issue #1147 (Facet B): an unqualified same-named call inside an
                // instance method resolves against the COMBINED instance + static
                // (`shared`) overload set of the enclosing type — mirroring C#'s
                // unified overload resolution — instead of seeing only instance
                // overloads. The selected method's IsStatic routes emission.
                let implicitMethod FunctionSymbol? = SelectUnifiedInstanceStaticOverload(
                    implicitReceiverStruct,
                    syntax.Identifier.ValueText,
                    boundArguments.ToImmutable(),
                    syntax,
                    argumentNames,
                    out var implicitHasCandidates
                )
                if implicitHasCandidates {
                    if implicitMethod == nil {
                        return BoundErrorExpression(nil)
                    }
                    if implicitMethod.IsStatic {
                        // Resolved to a same-named static sibling: finalize as a
                        // static user call (full optional/variadic/generic
                        // fidelity via the shared static-call finalizer).
                        if bindUserTypeStaticCall != nil {
                            return InvokeUserTypeStaticCall(
                                implicitReceiverStruct,
                                syntax,
                                rollbackPrebind,
                                prebindDiagMark,
                                boundArguments.ToImmutable(),
                                preArgumentsNarrowing
                            )
                        }
                        return BindImplicitStaticSelfCallFallback(
                            implicitMethod,
                            syntax,
                            boundArguments.ToImmutable(),
                            argumentNames
                        )
                    }
                    let implicitReceiver = BoundVariableExpression(nil, effThis)
                    return BindUserInstanceCall(
                        implicitReceiver,
                        implicitMethod,
                        boundArguments.ToImmutable(),
                        syntax,
                        argumentNames
                    )
                }
            }
            // ADR-0085 / ADR-0090 implicit `this` inside an interface default
            // method body. The body's enclosing function is a DIM whose
            // ReceiverType is the owning InterfaceSymbol; an unqualified call
            // (`Helper(args)`) should resolve to a sibling method on the same
            // interface. The visibility rule from ADR-0090 applies: callers
            // inside the interface see both the public surface and the
            // private helpers; external callers go through the receiver-typed
            // path which does its own GS0334 check.
            if effThis != nil && effThis.Type is InterfaceSymbol implicitReceiverIface {
                var implicitIfaceOverloads = TypeMemberModel.GetMethods(
                    implicitReceiverIface,
                    syntax.Identifier.ValueText,
                    MemberQuery.Instance(MemberKinds.Method)
                )
                let implicitPrivateIfaceOverloads = implicitReceiverIface.GetPrivateMethods(syntax.Identifier.ValueText)
                if implicitPrivateIfaceOverloads.Length > 0 {
                    implicitIfaceOverloads = implicitIfaceOverloads.AddRange(implicitPrivateIfaceOverloads)
                }
                if implicitIfaceOverloads.Length > 0 {
                    let implicitIfaceMethod FunctionSymbol? = SelectInstanceOverloadOrReport(
                        implicitIfaceOverloads,
                        boundArguments.ToImmutable(),
                        syntax,
                        syntax.Identifier.ValueText,
                        argumentNames
                    )
                    if implicitIfaceMethod == nil {
                        return BoundErrorExpression(nil)
                    }
                    let implicitReceiver = BoundVariableExpression(nil, effThis)
                    return BindUserInstanceCall(
                        implicitReceiver,
                        implicitIfaceMethod,
                        boundArguments.ToImmutable(),
                        syntax,
                        argumentNames
                    )
                }
            }
            if effThis != nil && (effThis.Type is StructSymbol || effThis.Type is InterfaceSymbol) {
                if !TryResolveImplicitInheritedTypeArguments(
                    syntax.TypeArgumentList,
                    out var inheritedClrTypeArgs,
                    out var inheritedTypeArgSymbols
                ) {
                    if syntax.TypeArgumentList is {} fallbackTypeArguments &&
                        TryBindFallbackValueAsIndexThenCall(
                            syntax,
                            fallbackTypeArguments,
                            rollbackPrebind,
                            prebindDiagMark,
                            preArgumentsNarrowing,
                            out var fallbackIndexedCall
                        ) {
                        return fallbackIndexedCall
                    }
                    return BoundErrorExpression(nil)
                }
                let implicitBaseClr = if effThis.Type is StructSymbol inheritedReceiver {
                    ExpressionBinder.GetInheritedClrBaseType(inheritedReceiver, binderCtx.References) ?? typeof(object)
                } else {
                    typeof(object)
                }
                let implicitReceiverExpr = BoundVariableExpression(nil, effThis)
                // The callback uses null to mean that no explicit type arguments were supplied.
                if tryBindInheritedClrInstanceCall(
                    implicitReceiverExpr,
                    implicitBaseClr,
                    syntax.Identifier.ValueText,
                    boundArguments.ToImmutable(),
                    syntax,
                    out var implicitInheritedCall,
                    inheritedClrTypeArgs,
                    inheritedTypeArgSymbols,
                    argumentNames,
                    effThis.Type is StructSymbol
                ) {
                    return implicitInheritedCall!!
                }
                // Issue #6794 / #6795: the inherited method exists but the pre-bound arguments do
                // not fit it, or an arrow lambda waits for its target. Bind the call as
                // `this.Name(...)`, which target-types the lambdas from the inherited candidates
                // and reports an inapplicable argument as GS0154.
                if bindInheritedClrInstanceCall != nil &&
                    bindInheritedClrInstanceCall(
                        implicitReceiverExpr,
                        syntax,
                        () -> {
                            RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                            if rollbackPrebind != nil {
                                Diagnostics.TruncateTo(prebindDiagMark)
                                rollbackPrebind()
                            }
                        }
                    ) is {} rebound {
                    return rebound
                }
            }
            // ADR-0089 / ADR-0090: implicit static-self dispatch inside a
            // static-virtual or private-static interface helper body. The
            // enclosing function has no `this` parameter but
            // <c>StaticOwnerType</c> set to the owning InterfaceSymbol. An
            // unqualified call resolves against the interface's static
            // (public + private) buckets.
            if GetImplicitStaticSelfOwner() is InterfaceSymbol implicitStaticIface {
                var implicitStaticOverloads = TypeMemberModel.GetMethods(
                    implicitStaticIface,
                    syntax.Identifier.ValueText,
                    MemberQuery.Static(MemberKinds.Method)
                )
                let implicitStaticPrivateOverloads = implicitStaticIface.GetStaticPrivateMethods(
                    syntax.Identifier.ValueText
                )
                if implicitStaticPrivateOverloads.Length > 0 {
                    implicitStaticOverloads = implicitStaticOverloads.AddRange(implicitStaticPrivateOverloads)
                }
                if implicitStaticOverloads.Length > 0 {
                    let implicitStaticMethod FunctionSymbol? = SelectInstanceOverloadOrReport(
                        implicitStaticOverloads,
                        boundArguments.ToImmutable(),
                        syntax,
                        syntax.Identifier.ValueText,
                        argumentNames
                    )
                    if implicitStaticMethod == nil {
                        return BoundErrorExpression(nil)
                    }
                    // Issue #1626: `implicitStaticMethod` may be a private static
                    // helper (only visible from inside the interface body, via
                    // `GetStaticPrivateMethods` above) that the shared
                    // `bindUserTypeStaticCall` finalizer cannot see — its own
                    // member lookup only walks the public `StaticMethods`
                    // bucket. Finalize directly here instead, but through the
                    // same arity/named-argument-safe helper the struct
                    // static-self path (above) falls back to, so a lone
                    // candidate can no longer be indexed past its parameter
                    // list.
                    return BindImplicitStaticSelfCallFallback(
                        implicitStaticMethod,
                        syntax,
                        boundArguments.ToImmutable(),
                        argumentNames
                    )
                }
            }
            // Issue #1585: implicit static-self dispatch inside a `shared`
            // (static) method body of a user struct/class. The enclosing
            // function has no `this` parameter but carries <c>StaticOwnerType</c>
            // = the owning StructSymbol. An unqualified call (`Helper(args)` /
            // `Helper[T](args)`) must resolve against the type's own static
            // (`shared`) method group — mirroring both the qualified
            // `Type.Helper(args)` path and the instance-body bare-call path
            // (issue #1147), which already reach sibling statics. Routing
            // through the shared static-call finalizer (`bindUserTypeStaticCall`)
            // gives full private/overload/optional/variadic/generic fidelity and
            // walks the same base-type chain as the qualified path. The method
            // group is fetched through the canonical member-resolution layer
            // (ADR-0112) so it holds under both reference resolvers.
            if GetImplicitStaticSelfOwner() is StructSymbol implicitStaticStruct && bindUserTypeStaticCall != nil {
                let implicitStaticStructOverloads = TypeMemberModel.GetMethods(
                    implicitStaticStruct,
                    syntax.Identifier.ValueText,
                    MemberQuery.Static(MemberKinds.Method)
                )
                if !implicitStaticStructOverloads.IsDefaultOrEmpty {
                    return InvokeUserTypeStaticCall(
                        implicitStaticStruct,
                        syntax,
                        rollbackPrebind,
                        prebindDiagMark,
                        boundArguments.ToImmutable(),
                        preArgumentsNarrowing
                    )
                }
            }
            // Issue #1566 / #3527: reaching here with a non-null symbol means
            // the name denotes only extension function(s), or a package
            // function that looked shadowable, and in either case the
            // enclosing type had no matching member — fall through to the
            // free-function/extension binding below rather than the
            // not-found paths.
            if symbol == nil {
                // ADR-0110 / issue #910 nesting: an unqualified call inside a
                // NESTED type's body may resolve to a `shared` (static) method
                // of a LEXICALLY ENCLOSING type — C# §7.4 scoping, where a
                // nested class sees the outer class's static members (including
                // its private ones) without qualification. The paths above only
                // consult the nested type's own member set and its base chain,
                // so `Outer.Inner.M()` calling `Helper(args)` — declared in
                // `Outer`'s `shared { }` block — reported GS0130. Walk outward
                // through <c>ContainingType</c> (innermost first, so a nearer
                // enclosing type shadows a farther one) and finalize through
                // the shared static-call finalizer for full
                // private/overload/optional/variadic/generic fidelity. Consulted
                // before the type-import (`using static`) and imported-CLR
                // paths because lexical scope outranks imports.
                if bindUserTypeStaticCall != nil &&
                    GetLexicallyEnclosingStaticCallOwner(syntax.Identifier.ValueText) is {} enclosingStruct {
                    return InvokeUserTypeStaticCall(
                        enclosingStruct,
                        syntax,
                        rollbackPrebind,
                        prebindDiagMark,
                        boundArguments.ToImmutable(),
                        preArgumentsNarrowing
                    )
                }
                // Issue #1201 (C# `using static`): an unqualified call may resolve
                // to a `shared` (static) method of a type brought into scope by a
                // type import (`import Ns.Type`). Mirror C#'s using-static
                // semantics — search every type-import's static member set and bind
                // against the single match, including callable fields/properties.
                // When two or more imported types expose the same name the reference is ambiguous (GS0414), but
                // only here, where the name is actually used. The shared static-call
                // finalizer (`bindUserTypeStaticCall`) provides full
                // optional/variadic/generic fidelity, so an unqualified
                // `GetValues[TEnum]()` resolves exactly like `EnumUtil.GetValues[TEnum]()`.
                if bindUserTypeStaticCall != nil {
                    var matchedStaticImport StructSymbol? = nil
                    var ambiguousStaticImport = false
                    for importedType in binderCtx.GetStaticImportTypes() {
                        if !BinderContext.ImportedTypeExposesStaticMember(importedType, syntax.Identifier.ValueText) {
                            continue
                        }
                        if matchedStaticImport == nil {
                            matchedStaticImport = importedType
                        } else if !object.ReferenceEquals(matchedStaticImport, importedType) {
                            ambiguousStaticImport = true
                            break
                        }
                    }
                    if ambiguousStaticImport {
                        Diagnostics.ReportAmbiguousImportedStaticMember(
                            syntax.Identifier.Location,
                            syntax.Identifier.ValueText
                        )
                        return BoundErrorExpression(nil)
                    }
                    if matchedStaticImport != nil {
                        if syntax.TypeArgumentList is {} staticImportTypeArguments &&
                            TryBindFallbackValueAsIndexThenCall(
                                syntax,
                                staticImportTypeArguments,
                                rollbackPrebind,
                                prebindDiagMark,
                                preArgumentsNarrowing,
                                out var staticImportIndexedCall
                            ) {
                            return staticImportIndexedCall
                        }
                        return InvokeUserTypeStaticCall(
                            matchedStaticImport,
                            syntax,
                            rollbackPrebind,
                            prebindDiagMark,
                            boundArguments.ToImmutable(),
                            preArgumentsNarrowing
                        )
                    }
                }
                // Issue #3334 / ADR-0134: an unqualified call may also resolve
                // to a `public static` member on an imported CLR type or a
                // referenced package's synthetic `<Program>` holder. Consulted
                // only when no same-compilation source class matched above; the
                // imported qualified static-call binder provides full
                // optional/variadic/generic fidelity.
                if bindImportedClrStaticCall != nil {
                    var matchedClrStaticImport Type? = nil
                    var ambiguousClrStaticImport = false
                    for clrType in Scope.EnumerateStaticImportClrTypes() {
                        if !BinderContext.ClrTypeExposesStaticMember(clrType, syntax.Identifier.ValueText) {
                            continue
                        }
                        if matchedClrStaticImport == nil {
                            matchedClrStaticImport = clrType
                        } else if !matchedClrStaticImport.IsSameAs(clrType) {
                            ambiguousClrStaticImport = true
                            break
                        }
                    }
                    if ambiguousClrStaticImport {
                        Diagnostics.ReportAmbiguousImportedStaticMember(
                            syntax.Identifier.Location,
                            syntax.Identifier.ValueText
                        )
                        return BoundErrorExpression(nil)
                    }
                    if matchedClrStaticImport != nil {
                        if syntax.TypeArgumentList is {} clrStaticImportTypeArguments &&
                            TryBindFallbackValueAsIndexThenCall(
                                syntax,
                                clrStaticImportTypeArguments,
                                rollbackPrebind,
                                prebindDiagMark,
                                preArgumentsNarrowing,
                                out var clrStaticImportIndexedCall
                            ) {
                            return clrStaticImportIndexedCall
                        }
                        RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                        return InvokeImportedClrStaticCall(
                            matchedClrStaticImport,
                            syntax,
                            rollbackPrebind,
                            prebindDiagMark
                        )
                    }
                }
                if Scope.SubmissionImports != nil {
                    RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                    if SubmissionBinding.TryBindCall(this, syntax, out var submissionCall) {
                        return submissionCall
                    }
                }
                // Last resort, reached only when every lookup above failed: a
                // static method the enclosing class inherits from a base. C#
                // puts inherited static members in scope unqualified
                // (`ValidateMatchTimeout(timeout)` in a class deriving from
                // `Regex`), but a lexically enclosing type's static, a
                // using-static import or any other earlier match still wins,
                // so no call that bound before this lookup existed changes
                // meaning; only calls that were errors start to bind.
                if TryBindInheritedStaticCallAsLastResort(
                    effThis,
                    syntax,
                    rollbackPrebind,
                    prebindDiagMark,
                    out var inheritedStaticCall,
                    if Scope.SubmissionImports == nil {
                        boundArguments.ToImmutable()
                    } else {
                        default(ImmutableArray[BoundExpression])
                    },
                    preArgumentsNarrowing
                ) {
                    return inheritedStaticCall
                }
                if syntax.TypeArgumentList is {} fallbackTypeArguments &&
                    TryBindFallbackValueAsIndexThenCall(
                        syntax,
                        fallbackTypeArguments,
                        rollbackPrebind,
                        prebindDiagMark,
                        preArgumentsNarrowing,
                        out var fallbackIndexedCall
                    ) {
                    return fallbackIndexedCall
                }
                RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                Diagnostics.ReportInapplicableCall(
                    syntax,
                    () -> Diagnostics.ReportUndefinedFunction(
                        syntax.Identifier.Location,
                        syntax.Identifier.ValueText,
                        Scope,
                        getCurrentFunction()
                    )
                )
                return BoundErrorExpression(nil)
            }
        }
        // Issue #6189: every path below calls the variable; a call that fails keeps its load for
        // the semantic model, built as a call that binds builds it.
        if symbol is VariableSymbol calleeVariable {
            binderCtx.RecordCallCallee(
                syntax,
                () -> BuildFailedCalleeLoad(calleeVariable, syntax, narrowedCallTargetType)
            )
        }
        // A callable variable has no type parameters (#6186). A variable that is not callable keeps
        // its GS0131 below.
        if symbol is VariableSymbol typedCalleeVariable &&
            syntax.TypeArgumentList is {} unexpectedTypeArguments &&
            IsCallableValueType(narrowedCallTargetType ?? typedCalleeVariable.Type) {
            ReportTypeArgumentsOnNonGenericFunction(unexpectedTypeArguments, typedCalleeVariable.Name)
            return BoundErrorExpression(nil)
        }
        // ADR-0122 §9 / issues #1035 and #3523: invoking a function-pointer-
        // typed variable goes through the shared `calli` path. Implicit field
        // and property symbols must first become real member loads rather than
        // non-existent local slots.
        let fpVar VariableSymbol? = symbol as VariableSymbol
        let fpSym FunctionPointerTypeSymbol? = ((narrowedCallTargetType ?? fpVar?.Type) as FunctionPointerTypeSymbol) ??
            (
                if syntax.NullableQuestionToken != nil &&
                    fpVar?.Type?.TryGetStatedNullableUnderlying(out var fpUnderlying) == true &&
                    fpUnderlying is FunctionPointerTypeSymbol nullableFp {
                    nullableFp
                } else {
                    default(FunctionPointerTypeSymbol?)
                }
            )
        if fpVar != nil && fpSym != nil {
            // Issue #4943: a narrowed `(unmanaged[CC] () -> R)?` callee must be
            // unwrapped from its `Nullable<nint>` storage before `calli`.
            let pointer = BuildCalleeLoad(
                fpVar,
                syntax.Identifier,
                if syntax.NullableQuestionToken != nil && fpVar.Type.IsStatedNullable {
                    default(TypeSymbol?)
                } else {
                    narrowedCallTargetType
                }
            )
            if syntax.NullableQuestionToken != nil {
                if pointer is BoundErrorExpression {
                    return pointer
                }
                let captureName = "$$ncap_" +
                    (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
                let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: fpSym)
                let invocation = BindFunctionPointerInvocation(
                    syntax,
                    BoundVariableExpression(nil, capture),
                    fpSym,
                    fpVar.Name,
                    syntax.Identifier.Location,
                    boundArguments.ToImmutable(),
                    argumentNames,
                    fpVar.CallableParameterNames
                )
                return if invocation is BoundErrorExpression {
                    invocation
                } else {
                    BuildNullConditionalDelegateResult(syntax, pointer, capture, invocation, invocation.Type)
                }
            }
            return BindFunctionPointerInvocation(
                syntax,
                pointer,
                fpSym,
                fpVar.Name,
                syntax.Identifier.Location,
                boundArguments.ToImmutable(),
                argumentNames,
                fpVar.CallableParameterNames
            )
        }
        if symbol is VariableSymbol nullableDelegateVar &&
            TryBindNullableDelegateInvocation(
                nullableDelegateVar,
                syntax,
                boundArguments.ToImmutable(),
                argumentNames,
                out var nullableDelegateCall
            ) {
            return nullableDelegateCall
        }
        if symbol is VariableSymbol directDelegateVar &&
            TryReportNullableDelegateReceiver(
                narrowedCallTargetType ?? directDelegateVar.Type,
                syntax.Identifier.Location,
                directDelegateVar.Name,
                nullSafeInvocation: "?(...)"
            ) {
            return BoundErrorExpression(nil)
        }
        // Phase 4.7: invoking a function-typed variable goes through the
        // indirect-call path. Sites like `add(1, 2)` where `add` is `let
        // add func(int, int) int = ...` reduce to BoundIndirectCallExpression.
        let variable VariableSymbol? = symbol as VariableSymbol
        let callableType TypeSymbol? = narrowedCallTargetType ?? variable?.Type
        // ADR-0186: a platform function value (`((string) -> string)!`,
        // routine for a function-typed slot declared in an ADR-0186 §9
        // oblivious scope) is invoked as its underlying function type;
        // BuildIndirectDelegateCall inserts §4's check on the load.
        let fnType FunctionTypeSymbol? = (
            if callableType == nil { default(TypeSymbol?) } else { PlatformTypeSymbol.StripTopLevel(callableType) }
        ) as FunctionTypeSymbol
        if variable != nil && fnType != nil {
            // ADR-0225 D6.5: no later text changes the signature of a local, parameter, or non-hidden variable.
            let fixedDiagnostics = Diagnostics
            let fixedPushed = fixedDiagnostics.PushCallFrame(
                syntax,
                // #6179: a local whose type a call infers changes with that call.
                if !(variable is GlobalVariableSymbol && PrefixBindingContext.LaterGlobalCanHide(syntax)) &&
                    !PrefixBindingContext.IsProvisionalVariable(variable) {
                    PrefixCallKind.Fixed
                } else {
                    PrefixCallKind.Name
                }
            )
            var convertedArgs = default(ImmutableArray[BoundExpression])
            try {
                if !TryBindFunctionTypeArguments(
                    variable.Name,
                    fnType,
                    syntax,
                    boundArguments.ToImmutable(),
                    variable.CallableParameterNames,
                    out convertedArgs,
                    variable.LocalFunctionCallerInfo
                ) {
                    return BoundErrorExpression(nil)
                }
            } finally {
                fixedDiagnostics.PopCallFrame(fixedPushed)
            }
            return BuildIndirectDelegateCall(syntax, variable, fnType, convertedArgs, narrowedCallTargetType)
        }
        // ADR-0059 / issue #255: direct call syntax `h(args)` on a variable
        // of a user-declared named delegate type. Mirrors the CLR-delegate
        // branch below — both end up dispatching through Invoke.
        let namedDelegateVar VariableSymbol? = symbol as VariableSymbol
        let namedDelegateCallable TypeSymbol? = narrowedCallTargetType ?? namedDelegateVar?.Type
        let namedDelegateSym DelegateTypeSymbol? = (
            if namedDelegateCallable == nil {
                default(TypeSymbol?)
            } else {
                PlatformTypeSymbol.StripTopLevel(namedDelegateCallable)
            }
        ) as DelegateTypeSymbol
        if namedDelegateVar != nil && namedDelegateSym != nil {
            // ADR-0225 D6.5: no later text changes the signature of a local, parameter, or non-hidden variable.
            let fixedDiagnostics = Diagnostics
            let fixedPushed = fixedDiagnostics.PushCallFrame(
                syntax,
                if !(namedDelegateVar is GlobalVariableSymbol && PrefixBindingContext.LaterGlobalCanHide(syntax)) &&
                    !PrefixBindingContext.IsProvisionalVariable(namedDelegateVar) {
                    PrefixCallKind.Fixed
                } else {
                    PrefixCallKind.Name
                }
            )
            var convertedNamedArgs = default(ImmutableArray[BoundExpression])
            var namedRefKinds = default(ImmutableArray[RefKind])
            try {
                if !TryBindNamedDelegateArguments(
                    namedDelegateVar.Name,
                    namedDelegateSym,
                    syntax,
                    boundArguments.ToImmutable(),
                    out convertedNamedArgs,
                    out namedRefKinds,
                    namedDelegateVar.CallableParameterNames,
                    namedDelegateVar.LocalFunctionCallerInfo
                ) {
                    return BoundErrorExpression(nil)
                }
            } finally {
                fixedDiagnostics.PopCallFrame(fixedPushed)
            }
            return BuildIndirectDelegateCall(
                syntax,
                namedDelegateVar,
                namedDelegateSym.EquivalentFunctionType,
                convertedNamedArgs,
                narrowedCallTargetType,
                namedRefKinds
            )
        }
        // #325: a variable whose type is a CLR delegate (e.g. `Func[int32,
        // int32]`, `RequestDelegate`) is callable with call syntax `f(x)`,
        // mirroring native func-typed variables. Lower the call to an
        // invocation of the delegate's `Invoke` method, identical in behavior
        // to the explicit `f.Invoke(x)` form.
        let delegateVar VariableSymbol? = symbol as VariableSymbol
        let delegateTargetType TypeSymbol? = narrowedCallTargetType ?? delegateVar?.Type
        let delegateClrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            delegateTargetType,
            binderCtx.References,
            allowSymbolicErasure: true
        )
        if delegateVar != nil &&
            delegateTargetType != nil &&
            delegateClrType != nil &&
            ClrTypeUtilities.IsDelegateType(delegateClrType) {
            // Issue #2799 follow-up: the receiver load must honor every
            // implicit-member variable kind, not only a plain local/parameter
            // (a bare `BoundVariableExpression`) and the field-like event's
            // implicit backing field. A nominal CLR delegate-typed value
            // exposed as a bare static field or instance/static property
            // (`ImplicitStaticFieldVariableSymbol` /
            // `ImplicitPropertyVariableSymbol` /
            // `ImplicitStaticPropertyVariableSymbol`) has no local slot, so a
            // bare `BoundVariableExpression` ICE-d with GS9998 ("no local slot")
            // on any invocation — conditional or not. `TryBuildImplicitMemberLoad`
            // resolves each such symbol to the correct field/property access
            // (the same helper the structural `FunctionTypeSymbol` path uses),
            // leaving locals/parameters to the bare-variable fallback.
            // Issue #2849: preserve the narrowed receiver type on every load
            // shape so emit can parent Invoke at the reified generic TypeSpec
            // instead of the nullable declaration's erased ClrType.
            var receiver = BuildCalleeLoad(delegateVar, syntax.Identifier, narrowedCallTargetType)
            // Issue #2796 / #2798: a null-conditional raise `Evt?(args)` of a
            // CLR delegate-typed value — canonically a field-like event's
            // backing delegate, which PR #2792 (fix/2726) now emits as a
            // nominal `System.EventHandler`/`EventHandler<T>` or a canonicalized
            // CLR `Func<...>`/named delegate — must short-circuit when the
            // delegate is null, mirroring C# `Evt?.Invoke(args)`. Without the
            // guard the emitted `callvirt Invoke` dereferences a null delegate
            // and NREs on a fresh event with no subscribers. The
            // FunctionTypeSymbol and named-delegate call paths above already
            // guard the raise via BuildIndirectDelegateCall; the CLR-delegate
            // path — reached once a structural `(object?, EventArgs) -> void`,
            // nominal `EventHandler`, or nominal `Func<int, int>` event is a CLR
            // delegate — must do the same for both the `void`-returning raise
            // (a plain no-op null branch) and the value-returning raise
            // (Issue #2798: the null branch must yield the correct
            // optional/null result via the established result-slot lowering, so
            // `var r = Evt?(x)` on a subscriber-less event produces null/default
            // instead of NRE-ing). The receiver is evaluated once into
            // `eventRaiseCapture`; a non-null delegate invokes normally.
            if syntax.NullableQuestionToken != nil {
                let eventRaiseCaptureName = "$$ncap_" +
                    (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
                let eventRaiseCapture = LocalVariableSymbol(
                    eventRaiseCaptureName,
                    isReadOnly: true,
                    type: delegateTargetType
                )
                let eventRaiseCaptureRef = BoundVariableExpression(nil, eventRaiseCapture)
                // The callback uses null to mean that no explicit type arguments were supplied.
                if tryBindInheritedClrInstanceCall(
                    eventRaiseCaptureRef,
                    delegateClrType,
                    "Invoke",
                    boundArguments.ToImmutable(),
                    syntax,
                    out var guardedInvoke,
                    nil,
                    default(ImmutableArray[TypeSymbol]),
                    argumentNames,
                    false
                ) &&
                    !(guardedInvoke is BoundErrorExpression) {
                    return BuildNullConditionalDelegateResult(
                        syntax,
                        receiver,
                        eventRaiseCapture,
                        guardedInvoke!!,
                        guardedInvoke!!.Type
                    )
                }
            }
            // ADR-0186 §4, issue #4325: invoking a delegate VALUE. This is a
            // receiver position — the call lowers to `Invoke` on the delegate
            // — and it reaches this arm rather than any of the
            // `FunctionTypeSymbol` paths above precisely BECAUSE
            // `PlatformTypeSymbol` relays its underlying's `ClrType` (§1), so
            // `ClrTypeUtilities.IsDelegateType(delegateClrType)` is true for a
            // `Func[string]!` while `callableType as FunctionTypeSymbol` is
            // null. Without the check a nil oblivious delegate produced a bare
            // `NullReferenceException` from inside the lowered `Invoke`,
            // naming nothing.
            //
            // Deliberately NOT applied on the `?(...)` branch above: that
            // branch already short-circuits on nil, so no coercion to non-null
            // occurs and §4 inserts nothing for a guarded access.
            receiver = PlatformCoercion.CheckDelegateInvocationTarget(receiver, syntax.Identifier.Location)
            // The callback uses null to mean that no explicit type arguments were supplied.
            if tryBindInheritedClrInstanceCall(
                receiver,
                delegateClrType,
                "Invoke",
                boundArguments.ToImmutable(),
                syntax,
                out var invokeCall,
                nil,
                default(ImmutableArray[TypeSymbol]),
                argumentNames,
                false
            ) {
                return invokeCall!!
            }
            let invoke = delegateClrType.GetMethodSafe("Invoke")
            let expectedArity = invoke?.GetParameters().Length ?? 0
            if syntax.Arguments.Count != expectedArity {
                Diagnostics.ReportWrongArgumentCount(
                    syntax.Identifier.Location,
                    delegateVar.Name,
                    expectedArity,
                    syntax.Arguments.Count
                )
                return BoundErrorExpression(nil)
            }
            Diagnostics.ReportNotAFunction(syntax.Identifier.Location, syntax.Identifier.ValueText)
            return BoundErrorExpression(nil)
        }
        var function FunctionSymbol? = symbol as FunctionSymbol
        if function == nil {
            Diagnostics.ReportNotAFunction(syntax.Identifier.Location, syntax.Identifier.ValueText)
            return BoundErrorExpression(nil)
        }
        // ADR-0063 §11: when multiple top-level functions share this name,
        // perform overload selection over the supplied argument shape (count
        // and, where useful, types). The legacy `TryLookupSymbol` returned the
        // first declared overload; we now consult the overload-set store.
        var overloadSet = if packageFallback != nil {
            ImmutableArray.Create(packageFallback)
        } else {
            Scope.TryLookupFunctions(syntax.Identifier.ValueText)
        }
        CallCandidateRecorder.RecordFunctions(overloadSet)
        // No candidate has type parameters: the type arguments are wrong whatever the value
        // arguments are (#6186).
        if syntax.TypeArgumentList is {} unexpectedTypeArguments &&
            !function.IsGeneric &&
            !HasGenericCandidate(overloadSet) {
            ReportTypeArgumentsOnNonGenericFunction(unexpectedTypeArguments, function.Name, rejectedCall: syntax)
            return BoundErrorExpression(nil)
        }
        var explicitOverloadTypeArguments = default(ImmutableArray[TypeSymbol])
        if overloadSet.Length > 1 {
            if syntax.TypeArgumentList is {} explicitTypeArgumentList &&
                !TrySelectCandidatesByExplicitTypeArguments(
                    overloadSet,
                    explicitTypeArgumentList,
                    function.Name,
                    syntax.Arguments.Count,
                    receiverType: nil,
                    typeArgumentsAlreadyBound: false,
                    out overloadSet,
                    out explicitOverloadTypeArguments
                ) {
                return BoundErrorExpression(nil)
            }
            BindDeferredExpressionTreeArguments(overloadSet, boundArguments, syntax, argumentNames)
            let selected FunctionSymbol? = SelectBestUserOverload(
                overloadSet,
                syntax.Arguments.Count,
                argumentNames,
                boundArguments,
                syntax,
                out var overloadAmbiguous,
                out var nullSafetyFailure,
                syntax.TypeArgumentList?.Arguments.Count ?? 0,
                explicitOverloadTypeArguments
            )
            if selected == nil {
                if nullSafetyFailure != nil {
                    let argLoc = if nullSafetyFailure.Index < syntax.Arguments.Count {
                        syntax.Arguments[nullSafetyFailure.Index].Location
                    } else {
                        syntax.Identifier.Location
                    }
                    Diagnostics.ReportWrongArgumentType(
                        argLoc,
                        nullSafetyFailure.ParamName,
                        nullSafetyFailure.ParamType,
                        nullSafetyFailure.ArgType,
                        DiagnosticBag.CallDiagnosticContext(
                            callText: syntax.Location.Text,
                            callSpan: syntax.Location.Span,
                            calleeName: syntax.Identifier.ValueText,
                            calleeFunction: nullSafetyFailure.Candidate,
                            functionCandidates: overloadSet
                        )
                    )
                } else if overloadAmbiguous {
                    if TryGetUnconstrainedNullableIteratorTypeParameter(
                        overloadSet,
                        boundArguments,
                        syntax.Arguments.Count,
                        argumentNames,
                        explicitOverloadTypeArguments,
                        out var unconstrainedTypeParameter
                    ) {
                        Diagnostics.ReportUnconstrainedNullableIteratorCall(
                            syntax.Identifier.Location,
                            syntax.Identifier.ValueText,
                            Invariant
                                .Required(
                                    unconstrainedTypeParameter,
                                    "an unconstrained nullable iterator diagnostic has a type parameter",
                                    expression: "unconstrainedTypeParameter"
                                )
                                .Name
                        )
                    } else if !TryReportExplicitLambdaParameterMismatchFromUserCandidates(
                        overloadSet,
                        boundArguments.ToImmutable(),
                        syntax,
                        argumentNames,
                        receiverType: nil,
                        explicitOverloadTypeArguments,
                        receiverPrepended: false
                    ) {
                        Diagnostics.ReportAmbiguousOverloadResolution(
                            syntax.Identifier.Location,
                            syntax.Identifier.ValueText
                        )
                    }
                } else if !TryReportExplicitLambdaParameterMismatchFromUserCandidates(
                    overloadSet,
                    boundArguments.ToImmutable(),
                    syntax,
                    argumentNames,
                    receiverType: nil,
                    explicitOverloadTypeArguments,
                    receiverPrepended: false
                ) {
                    Diagnostics.ReportInapplicableCall(
                        syntax,
                        () -> Diagnostics.ReportNoApplicableOverload(
                            syntax.Identifier.Location,
                            syntax.Identifier.ValueText
                        )
                    )
                }
                return BoundErrorExpression(nil)
            }
            function = selected
        } else if function.IsGeneric {
            boundArguments = RetrySingleUserCallArguments(
                function,
                boundArguments.ToImmutable(),
                syntax,
                argumentNames
            ).ToBuilder()
        }
        using let _ = Diagnostics.PushCallDiagnosticContext(
            DiagnosticBag.CallDiagnosticContext(
                callText: syntax.Location.Text,
                callSpan: syntax.Location.Span,
                calleeName: function.Name,
                calleeFunction: function,
                functionCandidates: overloadSet
            )
        )
        reportObsoleteUseIfApplicable(syntax.Identifier.Location, function, function.Name)
        // The type arguments are checked before the value arguments, as C# reports CS0308 (#6186).
        if !function.IsGeneric && syntax.TypeArgumentList is {} unexpectedTypeArguments {
            ReportTypeArgumentsOnNonGenericFunction(
                unexpectedTypeArguments,
                function.Name,
                typeArgumentsBound: !explicitOverloadTypeArguments.IsDefault,
                rejectedCall: syntax
            )
            return BoundErrorExpression(nil)
        }
        let isVariadic = function.Parameters.Length > 0 &&
            function.Parameters[function.Parameters.Length - 1].IsVariadic
        let fixedParamCount = if isVariadic { function.Parameters.Length - 1 } else { function.Parameters.Length }
        var requiredFixedParamCount = fixedParamCount
        for var i = fixedParamCount - 1; i >= 0; i-- {
            if function.Parameters[i].HasExplicitDefaultValue {
                requiredFixedParamCount = i
            } else {
                break
            }
        }
        let functionParameterNameAt(int32) -> string = (parameterIndex int32) -> function!!
            .Parameters[parameterIndex]
            .CallSiteName
        let functionParameterIsOptional(int32) -> bool = (parameterIndex int32) -> function!!
            .Parameters[parameterIndex]
            .HasExplicitDefaultValue
        // ADR-0063: count of leading non-optional parameters (the minimum a
        // call must supply when there are no variadic parameters).
        var requiredParamCount = function.Parameters.Length
        for var i = function.Parameters.Length - 1; i >= 0; i-- {
            if function.Parameters[i].HasExplicitDefaultValue {
                requiredParamCount = i
            } else {
                break
            }
        }
        if isVariadic &&
            !ValidateExpandedVariadicNamedArguments(
                argumentNames,
                fixedParamCount,
                functionParameterNameAt,
                function.Name,
                syntax
            ) {
            return BoundErrorExpression(nil)
        }
        if isVariadic {
            if syntax.Arguments.Count < requiredFixedParamCount {
                let selected = function
                Diagnostics.ReportInapplicableCall(
                    syntax,
                    () -> Diagnostics.ReportTooFewArgumentsForVariadic(
                        syntax.Identifier.Location,
                        selected.Name,
                        requiredFixedParamCount,
                        syntax.Arguments.Count
                    ),
                    selected
                )
                return BoundErrorExpression(nil)
            }
        } else if syntax.Arguments.Count < requiredParamCount || syntax.Arguments.Count > function.Parameters.Length {
            var span TextSpan
            if syntax.Arguments.Count > function.Parameters.Length {
                var firstExceedingNode SyntaxNode
                if function.Parameters.Length > 0 {
                    firstExceedingNode = Invariant.Required(
                        syntax.Arguments.GetSeparator(function.Parameters.Length - 1),
                        "an argument list with too many arguments has a separator before the excess arguments",
                        expression: "syntax.Arguments.GetSeparator(function.Parameters.Length - 1)"
                    )
                } else {
                    firstExceedingNode = syntax.Arguments[0]
                }
                let lastExceedingArgument = Invariant.Required(
                    syntax.Arguments[syntax.Arguments.Count - 1],
                    "an argument list with too many arguments has a last argument",
                    expression: "syntax.Arguments[syntax.Arguments.Count - 1]"
                )
                span = TextSpan.FromBounds(firstExceedingNode.Span.Start, lastExceedingArgument.Span.End)
            } else {
                span = syntax.CloseParenthesisToken.Span
            }
            let location = TextLocation(
                Invariant.Required(
                    syntax.Location.Text,
                    "a call syntax location has source text",
                    expression: "syntax.Location.Text"
                ),
                span
            )
            let selected = function
            Diagnostics.ReportInapplicableCall(
                syntax,
                () -> Diagnostics.ReportWrongArgumentCount(
                    location,
                    selected.Name,
                    selected.Parameters.Length,
                    syntax.Arguments.Count
                ),
                selected
            )
            return BoundErrorExpression(nil)
        }
        // Issue #343: when the call site mixes positional and named arguments,
        // reorder the bound arguments into the function's parameter order so
        // the existing per-position passes operate as if every argument were
        // positional. `parameterSyntax[i]` carries the source-syntax node at
        // parameter position `i` (preserving locations for diagnostics).
        // ADR-0063: when there are optional parameters, omitted slots are left
        // empty in the reorder output, then filled with default-value
        // BoundLiteralExpression here.
        var parameterSyntax []ExpressionSyntax?
        let hasOptional = function.Parameters.Length > 0 &&
            requiredParamCount < function.Parameters.Length &&
            !isVariadic
        if (!argumentNames.IsDefault && !isVariadic) ||
            (hasOptional && syntax.Arguments.Count < function.Parameters.Length) {
            if !TryReorderUserCallArguments(
                syntax.Arguments,
                boundArguments.ToImmutable(),
                function.Parameters.Length,
                functionParameterNameAt,
                if hasOptional { functionParameterIsOptional } else { default(((int32) -> bool)?) },
                function.Name,
                out parameterSyntax,
                out var permutedBound
            ) {
                return BoundErrorExpression(nil)
            }
            let callerInfo = CallerInfo.ForUserCall(
                syntax.Location,
                getCurrentFunction(),
                function.Parameters,
                parameterSyntax
            )
            boundArguments = ImmutableArray.CreateBuilder[BoundExpression](permutedBound.Length)
            for var i = 0; i < permutedBound.Length; i++ {
                if permutedBound[i] == nil {
                    // ADR-0063: fill the omitted optional slot with the parameter's default.
                    boundArguments.Add(
                        CreateOptionalUserDefaultArgument(function.Parameters[i], callerInfo: callerInfo)
                    )
                } else {
                    boundArguments.Add(permutedBound[i])
                }
            }
        } else {
            parameterSyntax = [syntax.Arguments.Count]ExpressionSyntax?
            for var i = 0; i < syntax.Arguments.Count; i++ {
                parameterSyntax[i] = syntax.Arguments[i]
            }
        }
        let userCallCallerInfo = CallerInfo.ForUserCall(
            syntax.Location,
            getCurrentFunction(),
            function.Parameters,
            parameterSyntax
        )
        if isVariadic && boundArguments.Count < fixedParamCount {
            let paddedSyntax = [fixedParamCount]ExpressionSyntax?
            Array.Copy(parameterSyntax, paddedSyntax, parameterSyntax.Length)
            parameterSyntax = paddedSyntax
            for var i = boundArguments.Count; i < fixedParamCount; i++ {
                boundArguments.Add(
                    CreateOptionalUserDefaultArgument(function.Parameters[i], callerInfo: userCallCallerInfo)
                )
            }
        }
        var hasErrors = false
        // Phase 4.1 / ADR-0020: if the callee is generic, build the type
        // substitution either from the explicit `[T1, T2]` list at the call
        // site or by left-to-right inference from argument types matched
        // against parameter types.
        var substitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        if function.IsGeneric {
            substitution = Dictionary[TypeParameterSymbol, TypeSymbol]()
            SeedFixedOwnerTypeParameters(function.StaticOwnerType ?? function.ReceiverType, substitution)
            if syntax.TypeArgumentList is {} typeArgumentList {
                let explicitArgs = typeArgumentList.Arguments
                if explicitArgs.Count != function.TypeParameters.Length {
                    Diagnostics.ReportWrongTypeArgumentCount(
                        typeArgumentList.Location,
                        function.Name,
                        function.TypeParameters.Length,
                        explicitArgs.Count
                    )
                    return BoundErrorExpression(nil)
                }
                for var i = 0; i < explicitArgs.Count; i++ {
                    let ta TypeSymbol? = if !explicitOverloadTypeArguments.IsDefault {
                        explicitOverloadTypeArguments[i]
                    } else {
                        bindTypeClause(explicitArgs[i])
                    }
                    if ta == nil {
                        return BoundErrorExpression(nil)
                    }
                    substitution[function.TypeParameters[i]] = ta
                }
            } else {
                for var i = 0; i < function.Parameters.Length && i < boundArguments.Count; i++ {
                    if i >= parameterSyntax.Length || parameterSyntax[i] == nil {
                        continue
                    }
                    let paramType = function.Parameters[i].Type
                    // ADR-0101 / issue #799: when the trailing parameter is
                    // variadic (`name ...T`), inference must consider every
                    // packed argument against the element type — *unless* the
                    // caller supplied a single trailing argument whose type
                    // already matches the slice (the C# `params` pass-through
                    // case), in which case the slice itself drives inference.
                    if i == function.Parameters.Length - 1 &&
                        function.Parameters[i].IsVariadic &&
                        VariadicCarriers.GetElementType(paramType) != TypeSymbol.Error {
                        InferVariadicArguments(paramType, boundArguments.ToImmutable(), i, substitution)
                        break
                    }
                    inferTypeArguments(
                        paramType,
                        RefCapabilities.GetInferenceType(function.Parameters[i], boundArguments[i]),
                        substitution
                    )
                }
                // Issue #3760: a method group has no type of its own, so the
                // loop above contributes nothing from a `f Func[int32, TOut]`
                // slot and `TOut` — reachable ONLY through the group's return
                // type — never receives a bound (GS0151). The imported-call
                // binder already runs this second step
                // (ClrOverloadResolution.TryInferMethodGroupArgument); the
                // user-generic path had no equivalent (the #3705
                // "inconsistent sibling probe" class). Mirror it here: close
                // the target delegate's INPUT types from the bounds the first
                // pass established, resolve the group against them, and unify
                // the resulting return type back in. Per #3756 this runs ONLY
                // when the first pass left a type parameter unbound, so no
                // call that already infers can change shape.
                let outputParameters = function.Parameters
                InferFromOutputArguments(
                    function.TypeParameters,
                    Math.Min(outputParameters.Length, boundArguments.Count),
                    (i int32) -> outputParameters[i].Type,
                    (i int32) -> boundArguments[i],
                    substitution
                )
                var hasUntargetedLambda = false
                for var i = 0; i < Math.Min(outputParameters.Length, boundArguments.Count); i++ {
                    if outputParameters[i].Type is TypeParameterSymbol unbound &&
                        !substitution.ContainsKey(unbound) &&
                        LambdaBinder.ReportUntargetedNilLambdas(boundArguments[i], Diagnostics) {
                        hasUntargetedLambda = true
                    }
                }
                if hasUntargetedLambda {
                    return BoundErrorExpression(nil)
                }
                for tp in function.TypeParameters {
                    if !substitution.ContainsKey(tp) {
                        Diagnostics.ReportTypeArgumentInferenceFailed(
                            syntax.Identifier.Location,
                            function.Name,
                            tp.Name
                        )
                        return BoundErrorExpression(nil)
                    }
                }
            }
            // Phase 4.2 / ADR-0020: each substituted type argument must satisfy
            // its type parameter's declared constraint.
            let constraintLocation = if syntax.TypeArgumentList != nil {
                syntax.TypeArgumentList.Location
            } else {
                syntax.Identifier.Location
            }
            if TryReportByRefLikeTypeArgument(function.TypeParameters, substitution, constraintLocation) {
                return BoundErrorExpression(nil)
            }
            for tp in function.TypeParameters {
                let typeArg = substitution[tp]
                if !satisfiesConstraint(typeArg, tp, substitution) {
                    Diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
                        constraintLocation,
                        tp.Name,
                        typeArg,
                        describeConstraint(tp)
                    )
                    return BoundErrorExpression(nil)
                }
            }
        }
        using let _ = Diagnostics.PushCallDiagnosticContext(
            DiagnosticBag.CallDiagnosticContext(
                callText: syntax.Location.Text,
                callSpan: syntax.Location.Span,
                calleeName: function.Name,
                calleeFunction: function,
                functionCandidates: overloadSet,
                sourceTypeSubstitution: substitution
            )
        )
        for var i = 0; i < fixedParamCount; i++ {
            var argument = boundArguments[i]
            let parameter = function.Parameters[i]
            let expectedType TypeSymbol? = if substitution != nil {
                substituteType(parameter.Type, substitution)
            } else {
                parameter.Type
            }
            if (i >= parameterSyntax.Length || parameterSyntax[i] == nil) &&
                !parameter.IsVariadic &&
                expectedType != nil &&
                expectedType != parameter.Type {
                boundArguments[i] = (
                    argument = CreateOptionalUserDefaultArgument(parameter, expectedType, userCallCallerInfo)
                )
            }
            // Issue #1238: a deferred target-typed conditional/if/switch
            // argument is re-bound here against the resolved parameter type so
            // each branch is target-typed before the convertibility checks
            // below (which would otherwise reject the suppressed-error
            // placeholder).
            boundArguments[i] = (
                argument = FinalizeBranchyArgument(
                    argument,
                    if i < parameterSyntax.Length { parameterSyntax[i] } else { default(ExpressionSyntax?) },
                    expectedType
                )
            )
            if (parameter.RefKind == RefKind.None || RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind)) &&
                conversions.TryBindExpressionTreeTupleArgument(argument, expectedType, out var targetedTuple) {
                boundArguments[i] = if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                    conversions.CreateImplicitInReference(targetedTuple, targetedTuple.Type)
                } else {
                    targetedTuple
                }
                continue
            }
            // bound against the resolved parameter's delegate target so its
            // omitted parameter type(s) and inferred return type are filled in
            // from the parameter shape (e.g. `func F(f Func[int32, int32])`
            // accepts `F((x) -> x + 1)`). The bound lambda is then converted to
            // the exact parameter type so the correct delegate adapter
            // (`Func`/`Action`/`Predicate`/a named delegate) is materialised.
            // If the parameter is not a delegate type, fall back to binding the
            // lambda with no target, which surfaces the established GS0304
            // diagnostic through the regular conversion checks below.
            if argument is BoundErrorExpression &&
                deferredArrowLambdas != nil &&
                i < parameterSyntax.Length &&
                parameterSyntax[i] is {} deferredArgument &&
                GetLambdaArgumentSyntax(deferredArgument) is {} deferredLambda &&
                deferredArrowLambdas.Remove(deferredLambda) {
                let lambdaLoc = deferredArgument.Location
                if bindLambdaWithTarget != nil &&
                    expectedType != nil &&
                    expectedType != TypeSymbol.Error &&
                    MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(expectedType, out var deferredTarget) &&
                    deferredTarget != nil &&
                    (
                        !TypeSymbol.ContainsTypeParameter(expectedType) ||
                            MemberLookup.ContainsExpressionTree(deferredTarget.ReturnType)
                    ) {
                    if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(expectedType, out _) ||
                        MemberLookup.ContainsExpressionTree(deferredTarget.ReturnType) {
                        let targetedTree = bindExpressionWithTargetType(deferredLambda, expectedType)
                        boundArguments[i] = if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                            conversions.BindImplicitInArgument(lambdaLoc, targetedTree, expectedType, parameter)
                        } else {
                            targetedTree
                        }
                        hasErrors |= RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                            boundArguments[i] is BoundErrorExpression
                        continue
                    }
                    let targeted = bindLambdaWithTarget!!(deferredLambda, deferredTarget)
                    // Issue #4400: at an `in` delegate parameter the target-
                    // bound lambda is a value; pass it by readonly reference.
                    boundArguments[i] = if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                        conversions.BindImplicitInArgument(lambdaLoc, targeted, expectedType, parameter)
                    } else {
                        conversions.BindConversion(lambdaLoc, targeted, expectedType)
                    }
                    hasErrors |= RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                        boundArguments[i] is BoundErrorExpression
                    continue
                }
                boundArguments[i] = (argument = bindExpression(deferredLambda))
            }
            let lambdaTargetLoc = if i < parameterSyntax.Length {
                parameterSyntax[i]?.Location ?? syntax.Identifier.Location
            } else {
                syntax.Identifier.Location
            }
            let lambdaSyntax = if i < parameterSyntax.Length && parameterSyntax[i] is {} sourceArgument {
                GetLambdaArgumentSyntax(sourceArgument)
            } else {
                default(LambdaExpressionSyntax?)
            }
            if ((parameter.RefKind == RefKind.None || RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind))) &&
                TryConvertLambdaArgumentWithTarget(
                    argument,
                    expectedType,
                    lambdaTargetLoc,
                    out var targetTypedLambda,
                    lambdaSyntax,
                    parameter
                ) {
                let typedLambda = Invariant.Required(
                    targetTypedLambda,
                    "a successfully target-typed lambda produces a bound expression",
                    expression: "targetTypedLambda"
                )
                // Issue #4400: at an `in` delegate parameter the target-typed
                // lambda is a value; pass it by readonly reference.
                boundArguments[i] = if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                    !(typedLambda is BoundErrorExpression) {
                    conversions.CreateImplicitInReference(
                        typedLambda,
                        Invariant.Required(
                            expectedType,
                            "a bound parameter has a target type",
                            expression: "expectedType"
                        )
                    )
                } else {
                    typedLambda
                }
                continue
            }
            // ADR-0100 / issue #795: materialise a bare-`default`
            // placeholder argument (BoundDefaultExpression with Error
            // type and bare DefaultExpressionSyntax) against the
            // expected parameter type. The placeholder originates in
            // ExpressionBinder.BindDefaultExpression when the bare form
            // is encountered through the eager argument-binding loop
            // above; by this point we know the target type and can pin
            // it down.
            if argument is BoundDefaultExpression bareDefArg &&
                argument.Type == TypeSymbol.Error &&
                argument.Syntax is DefaultExpressionSyntax bareDefArgSyntax &&
                bareDefArgSyntax.TypeClause == nil &&
                expectedType != nil &&
                expectedType != TypeSymbol.Error {
                boundArguments[i] = (argument = BoundDefaultExpression(bareDefArgSyntax, expectedType))
            }
            // ADR-0060: ref-kind argument matching. The argument's syntax must
            // carry the same `ref`/`out`/`in` modifier as the parameter; for `in`
            // the modifier is required (warning GS0242 is reported when omitted).
            // ADR-0060 §1 back-compat: a bare `&x` (BoundAddressOfExpression
            // without a RefArgumentExpressionSyntax wrapper) is universally
            // compatible with any ref-kind parameter (existing ADR-0039 behaviour).
            if parameter.RefKind == RefKind.None &&
                (expectedType is PointerTypeSymbol || parameter.Type is PointerTypeSymbol) {
                binderCtx.RecordPointerEscapedArgument(argument)
            }
            if parameter.RefKind != RefKind.None ||
                (i < parameterSyntax.Length && parameterSyntax[i] is RefArgumentExpressionSyntax) {
                let argSyntax ExpressionSyntax? = if i < parameterSyntax.Length {
                    parameterSyntax[i]
                } else {
                    default(ExpressionSyntax?)
                }
                var argRefKind = RefKind.None
                if argSyntax is RefArgumentExpressionSyntax refArgSyntax {
                    argRefKind = getRefKindFromModifier(refArgSyntax.RefKindModifier)
                }
                // Back-compat: bare `&x` (UnaryExpression with AmpersandToken,
                // bound to BoundAddressOfExpression) is universally compatible
                // with any ref-kind parameter. Treat it as if the user wrote the
                // matching keyword. ADR-0061: same back-compat applies to the
                // bare `&(cond ? a : b)` conditional address-of form.
                let isBareAddressOf = argRefKind == RefKind.None &&
                    (argument is BoundAddressOfExpression || argument is BoundConditionalAddressExpression) &&
                    parameter.RefKind != RefKind.None
                if isBareAddressOf {
                    argRefKind = parameter.RefKind
                    if argument is BoundAddressOfExpression{IsUnmanaged: true} unmanagedAddr {
                        boundArguments[i] = (
                            argument = BoundAddressOfExpression(
                                unmanagedAddr.Syntax,
                                unmanagedAddr.Operand,
                                unmanaged: false
                            )
                        )
                    }
                }
                if !RefCapabilities.IsCompatibleArgumentRefKind(parameter.RefKind, argRefKind) {
                    if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) && argRefKind == RefKind.None {
                        // Issue #4400 (ADR-0060 amendment): `in` without the
                        // call-site modifier passes a readonly reference, as in
                        // C# — the lvalue's own address, or a spilled temp's.
                        // An interpolated string at an `in IFormattable` /
                        // `in FormattableString` parameter is re-lowered to
                        // the formattable first, exactly as a by-value one is.
                        var inValue = argument
                        if argSyntax != nil &&
                            UnwrapNamedArgumentValue(
                                argSyntax
                            ) is InterpolatedStringExpressionSyntax interpolatedInArg &&
                            expectedType != nil &&
                            isFormattableStringTargetType(expectedType) {
                            inValue = bindInterpolatedStringAsFormattable(interpolatedInArg, expectedType)
                        }
                        let implicitIn = conversions.BindImplicitInArgument(
                            argSyntax?.Location ?? syntax.Location,
                            inValue,
                            Invariant.Required(
                                expectedType,
                                "a bound parameter has a target type",
                                expression: "expectedType"
                            ),
                            parameter
                        )
                        boundArguments[i] = implicitIn
                        hasErrors |= implicitIn is BoundErrorExpression
                        continue
                    }
                    Diagnostics.ReportRefKindMismatch(
                        argSyntax?.Location ?? syntax.Location,
                        i + 1,
                        parameter.Name,
                        refKindToString(parameter.RefKind),
                        refKindToString(argRefKind)
                    )
                    hasErrors = true
                    continue
                }
                // Modifiers match. The bound argument is BoundAddressOfExpression
                // (or, ADR-0061, BoundConditionalAddressExpression) whose
                // operand/pointee type must match the parameter's pointee type.
                if argument is BoundAddressOfExpression addr {
                    let operandType = addr.Operand.Type
                    // Use the substituted pointee, as instance and qualified static calls do.
                    if argSyntax is {} inlineOutSyntax &&
                        tryRebindInlineOutVarPlaceholder(
                            argument,
                            inlineOutSyntax,
                            parameter,
                            Invariant.Required(
                                expectedType,
                                "a bound parameter has a target type",
                                expression: "expectedType"
                            )
                        ) is {} reboundOutVar {
                        boundArguments[i] = reboundOutVar
                        continue
                    }
                    let refArgumentLocation = Invariant
                        .Required(
                            parameterSyntax[i],
                            "a ref argument has source syntax",
                            expression: "parameterSyntax[i]"
                        )
                        .Location
                    let refParameterType = Invariant.Required(
                        expectedType,
                        "a bound parameter has a target type",
                        expression: "expectedType"
                    )
                    let reference = ByRefStorageMatching.ResolveExplicitInArgument(
                        addr,
                        refParameterType,
                        parameter.RefKind
                    )
                    boundArguments[i] = reference
                    if operandType != TypeSymbol.Error &&
                        !conversions.CheckByRefArgumentStorage(
                            refArgumentLocation,
                            parameter,
                            operandType,
                            refParameterType,
                            reference
                        ) {
                        conversions.ReportByRefStorageMismatch(
                            refArgumentLocation,
                            parameter.Name,
                            refParameterType,
                            ByRefStorageMatching.TryGetStorageType(addr, parameter.RefKind) ?? operandType
                        )
                        hasErrors = true
                    }
                } else if argument is BoundConditionalAddressExpression condAddrArg {
                    let pointeeType = condAddrArg.PointeeType
                    if pointeeType != TypeSymbol.Error &&
                        !conversions.CheckByRefArgumentStorage(
                            Invariant
                                .Required(
                                    parameterSyntax[i],
                                    "a conditional ref argument has source syntax",
                                    expression: "parameterSyntax[i]"
                                )
                                .Location,
                            parameter,
                            pointeeType,
                            Invariant.Required(
                                expectedType,
                                "a bound parameter has a target type",
                                expression: "expectedType"
                            ),
                            condAddrArg
                        ) {
                        conversions.ReportByRefStorageMismatch(
                            Invariant
                                .Required(
                                    parameterSyntax[i],
                                    "a conditional ref argument has source syntax",
                                    expression: "parameterSyntax[i]"
                                )
                                .Location,
                            parameter.Name,
                            Invariant.Required(
                                expectedType,
                                "a bound parameter has a target type",
                                expression: "expectedType"
                            ),
                            pointeeType
                        )
                        hasErrors = true
                    }
                }
                continue
            }
            if substitution != nil &&
                parameter.Type is FunctionTypeSymbol openFunctionParameter &&
                tryGetFunctionLiteral(argument, out var functionLiteralArgument) {
                // ADR-0087 §3 R6: substitute the open target before
                // routing through the adapter so the identity-check
                // inside the adapter can drop the wrapper when the
                // literal already matches.
                let substitutedOpenTarget = (
                    substituteType(openFunctionParameter, substitution) as FunctionTypeSymbol
                ) ??
                    openFunctionParameter
                boundArguments[i] = createErasedFunctionLiteralAdapter(functionLiteralArgument!!, substitutedOpenTarget)
                continue
            }
            if expectedType != nil &&
                tryGetFunctionLiteral(argument, out var delegateLiteral) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(expectedType, out var targetCallable) &&
                !ConversionClassifier.HaveExactDelegateSignatures(delegateLiteral!!.FunctionType, targetCallable) {
                let location = if i < parameterSyntax.Length && parameterSyntax[i] is {} argumentSyntax {
                    argumentSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                let converted = conversions.BindConversion(
                    location,
                    delegateLiteral!!,
                    expectedType,
                    callParameter: parameter,
                    rejection: (Call: syntax, Candidate: cast[object](function))
                )
                boundArguments[i] = converted
                hasErrors |= converted is BoundErrorExpression
                continue
            }
            // ADR-0055 Tier 4 (#369): an interpolated-string argument bound
            // against an IFormattable/FormattableString parameter is re-lowered
            // to FormattableStringFactory.Create instead of an eager string. Only
            // applies in the non-generic case (a type parameter is never a
            // formattable target).
            if substitution == nil &&
                i < parameterSyntax.Length &&
                parameterSyntax[i] is InterpolatedStringExpressionSyntax interpolatedArg &&
                isFormattableStringTargetType(
                    Invariant.Required(
                        expectedType,
                        "a non-generic interpolated-string argument has a target type",
                        expression: "expectedType"
                    )
                ) {
                boundArguments[i] = bindInterpolatedStringAsFormattable(
                    interpolatedArg,
                    Invariant.Required(
                        expectedType,
                        "a formattable-string argument has a target type",
                        expression: "expectedType"
                    )
                )
                continue
            }
            // ADR-0112 / ADR-0063 §9: every method-group argument must pass
            // through BindConversion once the delegate parameter is known.
            // Unresolved groups need its signature-directed overload pick;
            // already-resolved user groups need it to retain that a real target
            // delegate supplied their value context (issue #4065).
            // Issue #3760: the generic guard below must look at the SUBSTITUTED
            // target (`expectedType`), not the declared `parameter.Type`. A
            // generic callee's delegate parameter — `func Map[TOut](value
            // int32, f Func[int32, TOut])` — always mentions a type parameter
            // in its declared form, so testing the declared type skipped this
            // branch even when the call site had already pinned `TOut` (by
            // inference or an explicit `[string]`) and `expectedType` was the
            // fully closed `Func[int32, string]`. The group then fell through
            // every branch below still unresolved and Error-typed, and reached
            // the emitter as GS9998 (internal compiler error). Only a target
            // that is STILL open after substitution has no signature to drive
            // the pick, and only that case may skip.
            if (
                argument is BoundMethodGroupExpression ||
                    argument is BoundClrMethodGroupExpression &&
                    argument.ResolvedMethod == nil
            ) &&
                !(substitution != nil && (expectedType == nil || TypeSymbol.ContainsTypeParameter(expectedType))) {
                let groupLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} groupSyntax {
                    groupSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                let resolvedGroupArg = conversions.BindConversion(
                    groupLoc,
                    argument,
                    Invariant.Required(
                        expectedType,
                        "a method group argument has a target type",
                        expression: "expectedType"
                    )
                )
                boundArguments[i] = resolvedGroupArg
                if resolvedGroupArg is BoundErrorExpression {
                    hasErrors = true
                }
                continue
            }
            // Issue #1256: an element-wise tuple conversion `(T1, …) -> (U1, …)`
            // is implicit but NOT representation-preserving — the source and
            // target `ValueTuple<…>` are different CLR instantiations, so the
            // argument must be lowered (rebuilt) via BindConversion rather than
            // passed through unchanged. The generic implicit-conversion branch
            // below only inserts a conversion node for value-type nullable
            // targets, leaving every other "implicit" conversion as a no-op, so
            // tuple arguments would otherwise reach the call site still typed as
            // the source tuple and produce unverifiable IL.
            if argument.Type is TupleTypeSymbol argTuple &&
                expectedType is TupleTypeSymbol paramTuple &&
                argTuple.Arity == paramTuple.Arity &&
                argTuple != paramTuple &&
                Conversion.Classify(argTuple, paramTuple).IsImplicit {
                let tupleLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} tupleSyntax {
                    tupleSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                boundArguments[i] = conversions.BindConversion(
                    tupleLoc,
                    argument,
                    Invariant.Required(expectedType, "a tuple argument has a target type", expression: "expectedType")
                )
                continue
            }
            // Issue #2069: force the wrap for a func/arrow literal argument
            // flowing into a NAMED delegate parameter — see the matching
            // comment at the constructor-argument path (above in this file)
            // for the full rationale. This is the general free-function /
            // method call-argument path, the one that reproduces the issue's
            // exact repro (`Apply((n int32) -> ...)` against a `func
            // Apply(h TickHandler)` parameter).
            // Issue #2850: strip reference nullability on both sides and use
            // the substituted target, whether it is closed at this call site
            // or remains open during generic forwarding. A direct generic
            // free-function call must materialize the structural value as the
            // nominal delegate just like the instance/static method paths do.
            let nominalDelegateCallTarget = if expectedType != nil &&
                expectedType.TryGetStatedNullableUnderlying(out var expectedUnderlying) {
                expectedUnderlying
            } else {
                expectedType
            }
            let structuralArgumentType = if argument.Type.TryGetStatedNullableUnderlying(out var argUnderlying) {
                argUnderlying
            } else {
                argument.Type
            }
            if nominalDelegateCallTarget is DelegateTypeSymbol && structuralArgumentType is FunctionTypeSymbol {
                let namedDelegateLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} namedDelegateSyntax {
                    namedDelegateSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                boundArguments[i] = conversions.BindConversion(
                    namedDelegateLoc,
                    argument,
                    Invariant.Required(
                        expectedType,
                        "a delegate argument has a target type",
                        expression: "expectedType"
                    )
                )
                continue
            }
            // Issue #3988: the `ContainsTypeParameter` clause below is a
            // deliberate bypass — when the substituted parameter type still
            // mentions a type parameter, `Conversion.Classify` is not asked at
            // all and the argument flows through unchecked. That is right for
            // the general lattice (an open pair has no closed answer to give),
            // but it also swallowed the ONE rule that needs no closed answer:
            // Kotlin-model null safety. `IsNullableReferenceGateRejected` is a
            // pure SHAPE question — "is the argument a nullable REFERENCE and
            // the parameter a non-null-tolerant reference?" — and both halves
            // are decidable on an open type (`chan[T]` is a reference in every
            // instantiation; a `[T class]` parameter is one by constraint).
            // Without this the `chan[T]?` spelling was silently accepted where
            // the closed `chan[int32]?` correctly reported GS0154, and a `nil`
            // reached the non-nullable slot with no diagnostic — measured, it
            // throws `close of nil channel` at run time. `[]T?`, `D?` over an
            // open element and a reference-constrained `T?` had the identical
            // hole. An UNCONSTRAINED `T?` stays ungated, because the gate's
            // reference-likeness test (now `Conversion.IsReferenceLikeTarget`
            // itself — see #3988's other half) deliberately answers false for
            // it: its `T?` erases to `Nullable<T>` and it keeps the value-type
            // rules.
            // Issue #4010: the same bypass swallows the OTHER half of the same
            // rule. #3988 taught it to look at a `NullableTypeSymbol` argument,
            // but a bare `nil` LITERAL has type `TypeSymbol.Null` — not a
            // nullable annotation — so the gate above never sees it and the
            // argument again flowed through unchecked. `nil` at a non-nullable
            // slot is a pure SHAPE question too, and `Conversion.Classify`
            // already decides it for EVERY target without needing the pair
            // closed: `Classify(nil, X)` answers
            // from `X`'s nullability alone (issue #4316): a nullable target
            // accepts `nil`; every bare target — a G#-declared class, an
            // interface, `chan[T]`, `[]T`, `map[K,V]`, `sequence[T]`, `[4]T`,
            // `(T) -> T`, a type parameter — does not. Asking it
            // is therefore not a closed-world judgement — it makes the OPEN
            // spelling answer exactly what the CLOSED spelling already
            // answered. Measured on the parent: `takesMap[K, V](nil)` forwarded
            // out of a generic compiled with no diagnostic, IL-verified, and
            // threw `NullReferenceException` when the callee read `m.Count`.
            if argument.Type != expectedType &&
                (
                    !TypeSymbol.ContainsTypeParameter(
                        Invariant.Required(
                            expectedType,
                            "an argument conversion has a target type",
                            expression: "expectedType"
                        )
                    ) ||
                        argument.Type == TypeSymbol.Null ||
                        IsNullableReferenceGateRejected(
                            argument.Type,
                            Invariant.Required(
                                expectedType,
                                "an argument conversion has a target type",
                                expression: "expectedType"
                            )
                        ) ||
                        // Issue #5536: whether a function value keeps its delegate is decidable on an open target too.
                        !ConversionClassifier.KeepsConvertedDelegate(
                            argument,
                            Invariant.Required(
                                expectedType,
                                "an argument conversion has a target type",
                                expression: "expectedType"
                            )
                        ) ||
                        MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(expectedType, out _)
                ) &&
                (
                    !Conversion
                        .Classify(
                            argument.Type,
                            Invariant.Required(
                                expectedType,
                                "an argument conversion has a target type",
                                expression: "expectedType"
                            )
                        )
                        .IsImplicit ||
                        !ConversionClassifier.KeepsConvertedDelegate(
                            argument,
                            Invariant.Required(
                                expectedType,
                                "an argument conversion has a target type",
                                expression: "expectedType"
                            )
                        )
                ) {
                // Issue #889: arrow/func literal → void-returning delegate.
                let voidDelegateLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} voidDelegateSyntax {
                    voidDelegateSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                let targetType = Invariant.Required(
                    expectedType,
                    "a delegate argument has a target type",
                    expression: "expectedType"
                )
                if TryConvertLiteralArgumentToExpressionTree(
                    argument,
                    targetType,
                    voidDelegateLoc,
                    out var expressionTreeArg
                ) {
                    boundArguments[i] = Invariant.Required(
                        expressionTreeArg,
                        "a successful expression-tree argument conversion produces a bound expression",
                        expression: "expressionTreeArg"
                    )
                    continue
                }
                if TryConvertLambdaArgumentWithTarget(
                    argument,
                    targetType,
                    voidDelegateLoc,
                    out var targetTypedLambdaArg,
                    parameter: parameter
                ) {
                    boundArguments[i] = Invariant.Required(
                        targetTypedLambdaArg,
                        "a successful target-typed lambda conversion produces a bound expression",
                        expression: "targetTypedLambdaArg"
                    )
                    continue
                }
                // Issue #1281: a constant integer argument that fits a narrower /
                // cross-sign integer parameter converts implicitly (C# §10.2.11).
                // Re-materialise it as a literal of exactly the parameter type so
                // emit produces a correctly-typed constant — matching `var x
                // uint16 = 5` at a declaration target (ADR-0129).
                if TryBindConstantNarrowingArgument(argument, targetType, voidDelegateLoc, out var narrowedArg) {
                    boundArguments[i] = Invariant.Required(
                        narrowedArg,
                        "a successful constant narrowing conversion produces a bound expression",
                        expression: "narrowedArg"
                    )
                    continue
                }
                if conversions.TryApplyUserDefinedImplicitArgumentConversion(
                    argument,
                    targetType,
                    out var convertedArg
                ) {
                    boundArguments[i] = convertedArg
                    continue
                }
                if argument.Type != TypeSymbol.Error {
                    conversions.ReportCallArgumentConversionFailure(
                        voidDelegateLoc,
                        parameter,
                        targetType,
                        argument.Type,
                        rejection: (Call: syntax, Candidate: cast[object](function))
                    )
                }
                hasErrors = true
            } else if argument.Type != expectedType && expectedType != nil && expectedType.IsValueTypeNullable {
                // Issue #533: conversions to a value-type Nullable<T> parameter
                // need explicit lowering:
                // - nil → Nullable<T> becomes BoundDefaultExpression (initobj)
                // - T → Nullable<T> becomes BoundConversionExpression (newobj ctor)
                //
                // Issue #1572: a user-declared value-type underlying (struct? /
                // enum?) has a null ClrType, so the primitive probe above misses
                // it and the argument would otherwise pass through unlifted (a
                // bare `UserT` where `Nullable<UserT>` is expected). Include the
                // symbol-aware predicate so the `UserT → UserT?` argument lift is
                // lowered to a `newobj Nullable<UserT>::.ctor` here too.
                let argLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} nullableLiftSyntax {
                    nullableLiftSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                boundArguments[i] = conversions.BindConversion(
                    argLoc,
                    argument,
                    Invariant.Required(
                        expectedType,
                        "a nullable-lifted argument has a target type",
                        expression: "expectedType"
                    )
                )
            } else if argument.Type == TypeSymbol.Null && expectedType is TypeParameterSymbol {
                // Issue #4027: a `nil` LITERAL at a BARE open type-parameter
                // slot must be materialised, and the #3222 branch below
                // deliberately skips exactly this shape (a bare erased slot
                // whose substituted target is still open), so the raw literal
                // reached the emitter and came out as `ldnull` against a `!!T`
                // slot — which ILVerify rejects
                // (`[found Nullobjref] [expected value 'T']`), constraint or
                // no constraint. This does NOT reopen the skip: the skip's
                // purpose is to avoid re-materialising an open-to-open pair
                // whose conversion has no closed answer, and `nil` needs no
                // closed answer. `nil` only REACHES here at all when the first
                // branch above classified it implicit, which since
                // #4316 means the parameter is nullable (`T?`) — a bare `T`
                // is refused with GS0154 (#4010, #4316). `BindConversion`
                // lowers it to `BoundDefaultExpression(T)`, which emits the
                // `ldloca; initobj !!T; ldloc` shape `csc` emits for the same
                // C# program and which verifies. The value is unchanged: for a
                // `[T class]` slot `default(T)` IS the null reference, so the
                // `nil` still arrives.
                let nilArgLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} nilArgSyntax {
                    nilArgSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                boundArguments[i] = conversions.BindConversion(
                    nilArgLoc,
                    argument,
                    Invariant.Required(expectedType, "a nil argument has a target type", expression: "expectedType")
                )
            } else if argument.Type != expectedType &&
                !(
                    substitution != nil &&
                        parameter.Type is TypeParameterSymbol &&
                        TypeSymbol.ContainsTypeParameter(
                            Invariant.Required(
                                expectedType,
                                "a substituted argument has a target type",
                                expression: "expectedType"
                            )
                        )
                ) &&
                (
                    !(substitution != nil && TypeSymbol.ContainsTypeParameter(parameter.Type)) ||
                        (
                            Conversion
                                .Classify(
                                    argument.Type,
                                    Invariant.Required(
                                        expectedType,
                                        "a substituted argument has a target type",
                                        expression: "expectedType"
                                    )
                                )
                                .IsImplicit &&
                                (
                                    !(structuralArgumentType is FunctionTypeSymbol) ||
                                        TypeSymbol.ContainsNeverType(argument.Type)
                                )
                        )
                ) {
                // Issue #2335 (audit follow-up): every OTHER implicit
                // conversion reaches this point already classified
                // `IsImplicit` by the negation in the very first `if` above
                // (that branch's `!IsImplicit` guard is what routed
                // execution past it), yet none of the specific branches
                // above (delegate/tuple/named-delegate/nullable-lift)
                // materializes it. Left unconverted, the raw argument would
                // flow straight to the emitter — which, for a plain
                // (non-imported) function call, applies NO further implicit
                // widening/boxing of its own (contrast the CLR-call and
                // instance/shared/extension-call paths, which always run
                // their argument through `BindCallArgumentWithRefKind` /
                // `BindConversion`). The most common manifestation is a
                // value-type/generic-type-parameter argument passed to an
                // `object`/interface-typed plain-function parameter (e.g.
                // `func Show(x object) {…}; Show(42)`): the missing `box`
                // opcode produces IL ilverify rejects
                // (`StackUnexpected: found Int32, expected ref 'object'`).
                // The same gap silently dropped numeric widening
                // (`int32 → int64`) and other representation-changing
                // implicit conversions.
                //
                // Issue #3222: only a BARE erased slot whose substituted target
                // remains open is skipped. Once explicit substitution closes
                // the slot, this branch must materialize conversions such as
                // value-type boxing, matching the instance and extension paths.
                // A parameter that merely CONTAINS a type parameter (e.g. a
                // constructed generic interface `IHolder[T]`) emits as a real
                // constructed slot (`IHolder<!!T>`), so a value-type argument
                // still needs its materialized conversion (`box StringBox` →
                // `IHolder<string>`); skipping it produced
                // InvalidProgramException at the call site. Substituted
                // non-bare slots whose conversion is NOT implicit keep the
                // historical skip (status quo) rather than surfacing new
                // diagnostics from this branch. A FUNCTION-shaped argument
                // (lambda/method group into a substituted delegate slot like
                // `Func[A, T]`) also keeps the historical skip: the emitter's
                // delegate-materialization path already builds the accurate
                // nullable-preserving `Func<…,Nullable<T>>` shape (#1518), and
                // re-materializing it here rebuilt the delegate from the
                // collapsed structural shape (`Func<int32,int32>`), tripping
                // ilverify's DelegateCtor check.
                let argLoc = if i < parameterSyntax.Length && parameterSyntax[i] is {} implicitArgSyntax {
                    implicitArgSyntax.Location
                } else {
                    syntax.Identifier.Location
                }
                boundArguments[i] = conversions.BindConversion(
                    argLoc,
                    argument,
                    Invariant.Required(
                        expectedType,
                        "an implicitly converted argument has a target type",
                        expression: "expectedType"
                    )
                )
            }
        }
        // Issue #951: any deferred un-typed arrow lambda that did not map to a
        // fixed parameter (e.g. it landed in a trailing variadic slot) is bound
        // here with no target so the established GS0304 diagnostic surfaces
        // rather than leaving an unbound placeholder.
        if deferredArrowLambdas != nil {
            for var idx = 0; idx < boundArguments.Count; idx++ {
                if idx < boundArguments.Count &&
                    boundArguments[idx] is BoundErrorExpression placeholder &&
                    placeholder.Syntax is LambdaExpressionSyntax pendingLambda &&
                    deferredArrowLambdas.Remove(pendingLambda) {
                    boundArguments[idx] = bindExpression(pendingLambda)
                }
            }
        }
        // Phase 4.8: type-check trailing variadic arguments against the slice
        // element type, then pack them into a single slice-typed argument.
        // ADR-0101 / issue #799: a single trailing argument whose type already
        // matches the variadic slice type is passed through unchanged
        // (parity with the C# `params T[]` call-site semantics so the
        // dogfooded `Sequences.Of` port accepts `Sequences.Of(arr)`).
        if isVariadic {
            let variadicParam = function.Parameters[function.Parameters.Length - 1]
            let paramCarrierType = variadicParam.Type
            let sliceType = if substitution != nil {
                substituteType(paramCarrierType, substitution)
            } else {
                paramCarrierType
            }
            // Issue #1630: pack/pass-through through the canonical helper
            // (applies #1493 element coercion when packing).
            let argumentLocation(int32) -> TextLocation = (argumentIndex int32) -> syntax
                .Arguments[argumentIndex]
                .Location
            let packedArgs = PackOrPassThroughVariadicArguments(
                conversions,
                Diagnostics,
                syntax,
                boundArguments.ToImmutable(),
                fixedParamCount,
                sliceType,
                variadicParam.Name,
                argumentLocation,
                &hasErrors
            )
            if !hasErrors {
                boundArguments = packedArgs.ToBuilder()
            }
        }
        if hasErrors {
            return BoundErrorExpression(syntax)
        }
        // Issue #1931: stash the function's own (explicit or inferred) type
        // arguments on the bound node so the emitter's MethodSpec construction
        // can use this authoritative bind-time result instead of re-deriving
        // it via structural unification (which can fail for uninformative
        // argument shapes like a bare `nil`).
        var methodTypeArguments = default(ImmutableArray[TypeSymbol])
        if function.IsGeneric && substitution != nil {
            let methodTypeArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](function.TypeParameters.Length)
            for tp in function.TypeParameters {
                methodTypeArgsBuilder.Add(substitution[tp])
            }
            methodTypeArguments = methodTypeArgsBuilder.MoveToImmutable()
        }
        let finalBoundArguments = PreserveNamedArgumentEvaluationOrder(
            syntax.Arguments,
            boundArguments.ToImmutable(),
            functionParameterNameAt
        )
        if substitution != nil {
            var returnType = substituteType(function.Type, substitution)
            if function.IsAsync && !function.IsAsyncVoid && !isAsyncIteratorReturnType(function.Type) {
                returnType = wrapAsTask(returnType, function.AsyncReturnsValueTask)
            }
            if function.IsSuspending {
                // ADR-0174 D4: the call is typed ValueTask[R]; the caller sees R.
                let suspendingCall = CreatePossiblyElidedCall(
                    syntax,
                    function,
                    finalBoundArguments,
                    wrapAsTask(returnType, true),
                    methodTypeArguments
                )
                return completeSuspendingCall(suspendingCall, returnType, syntax.Location, function.Name)
            }
            return CreatePossiblyElidedCall(syntax, function, finalBoundArguments, returnType, methodTypeArguments)
        }
        if function.IsAsync && !function.IsAsyncVoid && !isAsyncIteratorReturnType(function.Type) {
            let asyncReturn = wrapAsTask(function.Type, function.AsyncReturnsValueTask)
            return CreatePossiblyElidedCall(syntax, function, finalBoundArguments, asyncReturn, methodTypeArguments)
        }
        if function.IsSuspending {
            let suspendingCall = CreatePossiblyElidedCall(
                syntax,
                function,
                finalBoundArguments,
                wrapAsTask(function.Type, true),
                methodTypeArguments
            )
            return completeSuspendingCall(suspendingCall, function.Type, syntax.Location, function.Name)
        }
        return CreatePossiblyElidedCall(syntax, function, finalBoundArguments, returnType: nil, methodTypeArguments)
    }

    /// Issue #6206: reshapes `name[indices](args)` / `name[indices]?(args)` into
    /// index-then-call when `name` is a non-callable variable in scope and the
    /// bracketed arguments are expression-shaped.
    private func TryBindVariableAsIndexThenCall(
        syntax CallExpressionSyntax,
        typeArgumentList TypeArgumentListSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if syntax.Identifier.Kind != SyntaxKind.IdentifierToken || syntax.Identifier.IsMissing {
            return false
        }
        let symbol = Scope.TryLookupSymbol(syntax.Identifier.ValueText)
        if symbol is not VariableSymbol variable {
            return false
        }
        let narrowedType = TryGetNarrowedVariableType(variable)
        if IsCallableValueType(narrowedType ?? variable.Type) {
            return false
        }
        if !ExpressionBinder.TryConvertSeparatedTypeArgumentsToIndices(
            typeArgumentList.Arguments,
            out var indexArguments
        ) {
            return false
        }
        let indexExpr = BuildReshapedIndexExpression(syntax, typeArgumentList, indexArguments)
        // Color Color guard: when the identifier also names a type in scope
        // (e.g. `class Box[T]` shadowed by a local `Box`), try indexing
        // speculatively so `Box[int32](5)` falls back to construction when the
        // bracket argument is not an expression.
        if HasTypeCandidateInScope(syntax.Identifier, typeArgumentList.Arguments.Count) {
            let diagMark = Diagnostics.Count
            let snapshot = CaptureNarrowingBindSnapshot()
            let callee = bindExpression(indexExpr)
            if callee is BoundErrorExpression || Diagnostics.HasErrorSince(diagMark) {
                Diagnostics.TruncateTo(diagMark)
                RestoreNarrowingBindSnapshot(snapshot)
                return false
            }
            result = FinishIndexThenCall(syntax, typeArgumentList, callee)
            return true
        }
        let callee = bindExpression(indexExpr)
        result = FinishIndexThenCall(syntax, typeArgumentList, callee)
        return true
    }

    /// Issue #6206: fallback for bare non-local value targets not stored in
    /// `Scope.TryLookupSymbol` (inherited CLR properties/fields, DIM interface
    /// properties, `using static` fields/properties, submission globals) after
    /// all function/method/type paths failed.
    private func TryBindFallbackValueAsIndexThenCall(
        syntax CallExpressionSyntax,
        typeArgumentList TypeArgumentListSyntax,
        rollbackPrebind Action?,
        prebindDiagMark int32,
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if syntax.Identifier.Kind != SyntaxKind.IdentifierToken || syntax.Identifier.IsMissing {
            return false
        }
        if !ExpressionBinder.TryConvertSeparatedTypeArgumentsToIndices(
            typeArgumentList.Arguments,
            out var indexArguments
        ) {
            return false
        }
        let specMark = Diagnostics.Count
        let specSnapshot = CaptureNarrowingBindSnapshot()
        let targetProbe = bindExpression(NameExpressionSyntax(syntax.SyntaxTree, syntax.Identifier))
        let isIndexableValue = !(targetProbe is BoundErrorExpression) &&
            !Diagnostics.HasErrorSince(specMark) &&
            !(targetProbe is BoundMethodGroupExpression or BoundClrMethodGroupExpression) &&
            !IsCallableValueType(targetProbe.Type)
        Diagnostics.TruncateTo(specMark)
        RestoreNarrowingBindSnapshot(specSnapshot)
        if !isIndexableValue {
            return false
        }
        if rollbackPrebind != nil {
            Diagnostics.TruncateTo(prebindDiagMark)
            rollbackPrebind()
        }
        RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
        let indexExpr = BuildReshapedIndexExpression(syntax, typeArgumentList, indexArguments)
        let callee = bindExpression(indexExpr)
        result = FinishIndexThenCall(syntax, typeArgumentList, callee)
        return true
    }

    private func BuildReshapedIndexExpression(
        syntax CallExpressionSyntax,
        typeArgumentList TypeArgumentListSyntax,
        indexArguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax]
    ) IndexExpressionSyntax {
        let targetExpr = NameExpressionSyntax(syntax.SyntaxTree, syntax.Identifier)
        return IndexExpressionSyntax(
            syntax.SyntaxTree,
            targetExpr,
            typeArgumentList.OpenBracketToken,
            indexArguments,
            typeArgumentList.CloseBracketToken
        )
    }

    private func HasTypeCandidateInScope(identifier SyntaxToken, preferredArity int32) bool {
        let name = identifier.ValueText
        return Scope.TryLookupImportedClassByArity(name, preferredArity, declaration: nil, out _) ||
            binderCtx.TryLookupSourceType(Scope, name, preferredArity, getCurrentFunction(), out _, out _) ||
            lookupTypeWithArity(identifier, preferredArity) != nil
    }

    private func FinishIndexThenCall(
        syntax CallExpressionSyntax,
        typeArgumentList TypeArgumentListSyntax,
        callee BoundExpression
    ) BoundExpression {
        ExpressionBinder.AnchorReshapedCalleeIdentifiers(callee)
        let sourceText = syntax.SyntaxTree.Text
        let calleeSpan = TextSpan.FromBounds(syntax.Identifier.Span.Start, typeArgumentList.CloseBracketToken.Span.End)
        let calleeName = sourceText.ToString(calleeSpan)
        let calleeLocation = TextLocation(sourceText, calleeSpan)
        if callee.Syntax is ExpressionSyntax calleeSyntax {
            ApplySubExpressionNarrowingEffects(calleeSyntax, callee)
        }
        if syntax.NullableQuestionToken != nil {
            return BindNullConditionalIndirectCallExpression(
                syntax,
                callee,
                calleeName,
                calleeLocation,
                bracketIsIndex: true
            )
        }
        return BindIndirectCallExpression(
            syntax,
            callee,
            calleeName,
            calleeLocation,
            GetNullableDelegateNullSafeInvocation(),
            bracketIsIndex: true
        )
    }

    /// Gets whether any of [`candidates`](paramref) declares type parameters.
    /// @param candidates The candidate functions.
    /// @returns `true` when a candidate is generic.
    private func HasGenericCandidate(candidates ImmutableArray[FunctionSymbol]) bool {
        if candidates.IsDefault {
            return false
        }
        for candidate in candidates {
            if candidate.IsGeneric {
                return true
            }
        }
        return false
    }

    /// Reports GS0643 for a type-argument list on a call to a function that declares no type parameters
    /// (#6186, #6203, C# CS0308). The binder binds each type argument first, so an undefined type name
    /// gets its own diagnostic.
    /// @param typeArgumentList The type-argument list of the call.
    /// @param name The function name.
    /// @param typeArgumentsBound Whether overload selection already bound the type arguments.
    /// @param rejectedCall The call whose candidate set rejected the type arguments.
    internal func ReportTypeArgumentsOnNonGenericFunction(
        typeArgumentList TypeArgumentListSyntax,
        name string,
        typeArgumentsBound bool = false,
        rejectedCall CallExpressionSyntax? = nil
    ) {
        if !typeArgumentsBound {
            for argument in typeArgumentList.Arguments {
                let _ = bindTypeClause(argument)
            }
        }
        if rejectedCall is {} call {
            Diagnostics.ReportInapplicableCall(
                call,
                () -> Diagnostics.ReportTypeArgumentsOnNonGeneric(typeArgumentList.Location, name)
            )
        } else {
            Diagnostics.ReportTypeArgumentsOnNonGeneric(typeArgumentList.Location, name)
        }
    }

    private func TryConstructConversionTarget(syntax CallExpressionSyntax, type TypeSymbol) TypeSymbol? {
        // A computed property read drops member-path narrowing (ADR-0208 R12), so keep a local copy.
        let typeArgumentList = syntax.TypeArgumentList
        if typeArgumentList == nil {
            return type
        }
        var typeParameters ImmutableArray[TypeParameterSymbol]
        if type is StructSymbol{IsGenericDefinition: true} genericStruct {
            typeParameters = genericStruct.TypeParameters
        } else if type is InterfaceSymbol{IsGenericDefinition: true} genericInterface {
            typeParameters = genericInterface.TypeParameters
        } else if type is DelegateTypeSymbol{IsGenericDefinition: true} genericDelegate {
            typeParameters = genericDelegate.TypeParameters
        } else {
            // Non-generic enum, delegate, interface, struct, or closed alias cannot take type arguments (#6278, #6284).
            for argument in typeArgumentList.Arguments {
                let _ = bindTypeClause(argument)
            }
            Diagnostics.ReportWrongTypeArgumentCount(
                typeArgumentList.Location,
                syntax.Identifier.ValueText,
                GetGenericArityOfConstructedName(syntax, type, typeArgumentList.Arguments.Count),
                typeArgumentList.Arguments.Count
            )
            return nil
        }
        if typeArgumentList.Arguments.Count != typeParameters.Length {
            Diagnostics.ReportWrongTypeArgumentCount(
                typeArgumentList.Location,
                type.Name,
                typeParameters.Length,
                typeArgumentList.Arguments.Count
            )
            return nil
        }
        // Issue #4043: bind EVERY argument before checking any constraint. A
        // DEPENDENT bound (`class Pair[TBase, TDerived TBase]`) is answered on
        // the whole vector, and the bounding parameter is not required to come
        // first — `[TDerived TBase, TBase]` is legal C# — so a single pass that
        // checked as it bound would ask about an argument it had not read yet.
        let typeArguments = ImmutableArray.CreateBuilder[TypeSymbol](typeParameters.Length)
        for var i = 0; i < typeParameters.Length; i++ {
            let typeArgument TypeSymbol? = bindTypeClause(syntax.TypeArgumentList!!.Arguments[i])
            if typeArgument == nil {
                return nil
            }
            typeArguments.Add(typeArgument)
        }
        let arguments = typeArguments.MoveToImmutable()
        if type is DelegateTypeSymbol targetDelegate {
            // Issue #4762: route generic named-delegate conversions through the
            // shared type-clause checker so forwarded open bounds are accepted
            // and unforwarded open arguments report GS0580.
            if GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .CheckUserGenericTypeClauseConstraints(
                    Scope,
                    Diagnostics,
                    (targetDelegate.Definition ?? targetDelegate).TypeParameters,
                    arguments,
                    syntax.Identifier.Location
                ) {
                return nil
            }
            return DelegateTypeSymbol.Construct(targetDelegate, arguments)
        }
        let clauseVector = BuildTypeArgumentVector(typeParameters, arguments)
        for var i = 0; i < typeParameters.Length; i++ {
            if !satisfiesConstraint(arguments[i], typeParameters[i], clauseVector) {
                Diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
                    syntax.TypeArgumentList!!.Arguments[i].Location,
                    typeParameters[i].Name,
                    arguments[i],
                    describeConstraint(typeParameters[i])
                )
                return nil
            }
        }
        return switch type {
            case targetStruct is StructSymbol: cast[TypeSymbol](
                if MapClrType is {} structMapClrType {
                    StructSymbol.Construct(targetStruct, arguments, structMapClrType)
                } else {
                    StructSymbol.Construct(targetStruct, arguments)
                }
            )
            case targetInterface is InterfaceSymbol: cast[TypeSymbol](
                if MapClrType is {} interfaceMapClrType {
                    InterfaceSymbol.Construct(targetInterface, arguments, interfaceMapClrType)
                } else {
                    InterfaceSymbol.Construct(targetInterface, arguments)
                }
            )
            default: type
        }
    }

    /// Constructs a (cref:BoundCallExpression) for a direct function
    /// call, applying ADR-0047 §6 / issue #176 `[Conditional]` call-site
    /// elision. The call retains its bound arguments for semantic validation;
    /// when elision applies the
    /// (cref:BoundCallExpression.IsConditionalElided) flag is set so
    /// the emitter and interpreter skip both argument evaluation and the
    /// method invocation. The validation that the function returns
    /// `void` was performed at declaration time (GS0212), so callers
    /// can rely on the elided call being a no-op of type `void`.
    /// Argument binding still ran above so wrong-type diagnostics on the
    /// elided arguments are reported normally.
    internal func CreatePossiblyElidedCall(
        syntax CallExpressionSyntax,
        function FunctionSymbol,
        arguments ImmutableArray[BoundExpression],
        returnType TypeSymbol?,
        methodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) BoundCallExpression {
        return BoundCallExpression(
            syntax,
            function,
            arguments,
            returnType,
            isConditionalElided: KnownAttributes.IsConditionallyElided(function, Scope.ConditionalCompilation, syntax)
        ){MethodTypeArguments = methodTypeArguments, ConditionalElisionChecked = true}
    }

    /// Issue #3760: resolves a user method group against a fully closed input
    /// list, returning the single applicable candidate's return type (or
    /// `null` when none or several apply).
    private func ResolveUserMethodGroupReturn(group BoundMethodGroupExpression, closedInputs []TypeSymbol) TypeSymbol? {
        if group.Candidates.IsDefaultOrEmpty {
            return nil
        }
        var selectedReturn TypeSymbol? = nil
        for candidate in group.Candidates {
            let candidateOwner = if group.StaticOwnerType != nil &&
                candidate.StaticOwnerType is StructSymbol declaredOwner {
                TypeMemberModel.ResolveStaticMemberOwner(group.StaticOwnerType, declaredOwner)
            } else {
                default(StructSymbol?)
            }
            if !ExpressionBinder.TryCloseMethodGroupCandidate(
                candidate,
                group.Receiver,
                candidateOwner,
                closedInputs,
                out var closedParameters,
                out var closedReturn,
                out _
            ) {
                continue
            }
            if candidate.IsAsyncOrSuspending && !candidate.IsAsyncVoid && !isAsyncIteratorReturnType(candidate.Type) {
                closedReturn = wrapAsTask(closedReturn, candidate.AsyncReturnsValueTask)
            }
            // The candidate must ACCEPT what the delegate provides — the same
            // contravariant admissibility the CLR sibling applies (#3501 A5).
            var applicable = true
            for var i = 0; i < closedInputs.Length; i++ {
                if closedParameters[i] != closedInputs[i] &&
                    !Conversion.Classify(closedInputs[i], closedParameters[i]).IsImplicit {
                    applicable = false
                    break
                }
            }
            if !applicable || closedReturn == TypeSymbol.Void || closedReturn == TypeSymbol.Error {
                continue
            }
            if selectedReturn != nil && selectedReturn != closedReturn {
                // Two applicable candidates disagree on the return type: the
                // group is ambiguous at this slot, so it must not bind.
                return nil
            }
            selectedReturn = closedReturn
        }
        return selectedReturn
    }

    shared {
        /// Issue #3760: whether at least one of [`typeParameters`](paramref)
        /// is still without a bound after the positional inference pass.
        private func HasUnboundTypeParameter(
            typeParameters ImmutableArray[TypeParameterSymbol],
            substitution Dictionary[TypeParameterSymbol, TypeSymbol]
        ) bool {
            for typeParameter in typeParameters {
                if !substitution.ContainsKey(typeParameter) {
                    return true
                }
            }
            return false
        }

        private func HasSingleArgumentConstructorShape(classType StructSymbol) bool {
            if !classType.EffectiveExplicitConstructors.IsDefaultOrEmpty {
                for constructor in classType.EffectiveExplicitConstructors {
                    if ParametersAcceptSingleArgument(constructor.Parameters) {
                        return true
                    }
                }
                return false
            }
            return ParametersAcceptSingleArgument(classType.PrimaryConstructorParameters)
        }

        private func ParametersAcceptSingleArgument(parameters ImmutableArray[ParameterSymbol]) bool {
            if parameters.IsDefaultOrEmpty {
                return false
            }
            for var i = 1; i < parameters.Length; i++ {
                if !parameters[i].HasExplicitDefaultValue && !parameters[i].IsVariadic {
                    return false
                }
            }
            return true
        }

        /// Issue #951: determines whether the supplied expression is an arrow
        /// lambda with at least one parameter whose type clause is omitted, so its
        /// parameter type(s) must be inferred from a target delegate.
        /// @param inner The (already name-unwrapped) argument expression.
        /// @returns `true` for an arrow lambda carrying an
        /// untyped parameter slot.
        private func IsUntypedArrowLambda(inner ExpressionSyntax) bool {
            var inner = inner
            inner = UnwrapArgumentValueWrappers(inner)
            if inner is not LambdaExpressionSyntax lambda {
                return false
            }
            return ContainsTargetDependentLambda(lambda)
        }

        internal func ContainsTargetDependentLambda(syntax ExpressionSyntax) bool {
            var syntax = syntax
            syntax = UnwrapArgumentValueWrappers(syntax)
            if syntax is LambdaExpressionSyntax lambda {
                for var i = 0; i < lambda.Parameters.Count; i++ {
                    if lambda.Parameters[i].Type == nil {
                        return true
                    }
                }
                return ContainsTargetDependentLambda(lambda.Body)
            }
            return switch syntax {
                case block is BlockExpressionSyntax: (
                    block.Expression != nil && ContainsTargetDependentLambda(block.Expression)
                ) ||
                    ContainsTargetDependentLambdaInReturns(block)
                case conditional is ConditionalExpressionSyntax: ContainsTargetDependentLambda(conditional.WhenTrue) ||
                    ContainsTargetDependentLambda(conditional.WhenFalse)
                case ifExpression is IfExpressionSyntax: ContainsTargetDependentLambda(ifExpression.ThenBlock) ||
                    (ifExpression.ElseExpression != nil && ContainsTargetDependentLambda(ifExpression.ElseExpression))
                case ifLetExpression is IfLetExpressionSyntax: ContainsTargetDependentLambda(
                    ifLetExpression.ThenBlock
                ) ||
                    (
                        ifLetExpression.ElseExpression != nil &&
                            ContainsTargetDependentLambda(ifLetExpression.ElseExpression)
                    )
                case switchExpression is SwitchExpressionSyntax: switchExpression.Arms.Any(
                    (arm SwitchExpressionArmSyntax) -> ContainsTargetDependentLambda(arm.Result)
                )
                case binary is BinaryExpressionSyntax when binary
                    .OperatorToken
                    .Kind == SyntaxKind.QuestionQuestionToken: ContainsTargetDependentLambda(binary.Left) ||
                    ContainsTargetDependentLambda(binary.Right)
                default: false
            }
        }

        private func ContainsTargetDependentLambdaInReturns(block BlockExpressionSyntax) bool {
            for returnStatement in EnumerateExplicitReturns(block) {
                if ContainsTargetDependentLambda(
                    Invariant.Required(
                        returnStatement.Expression,
                        "explicit value-return enumeration excludes bare returns",
                        expression: "returnStatement.Expression"
                    )
                ) {
                    return true
                }
            }
            return false
        }

        internal func EnumerateExplicitReturns(block BlockExpressionSyntax, includeTail bool = false) sequence[
            ReturnStatementSyntax
        ] {
            let stack = Stack[SyntaxNode](block.Statements.Cast[SyntaxNode]())
            if includeTail && block.Expression is {} tail {
                stack.Push(tail)
            }
            while stack.Count > 0 {
                let node = stack.Pop()
                if (node is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax or FunctionDeclarationSyntax) {
                    continue
                }
                if node is ReturnStatementSyntax{Expression: {} expression} {
                    yield cast[ReturnStatementSyntax](node)
                    continue
                }
                for child in node.GetChildren() {
                    stack.Push(child)
                }
            }
        }

        // Maps a System.Func`N / System.Action`N CLR delegate shape back to the
        // equivalent G# function type so the indirect-call binder (and the
        // emitter's Invoke dispatch) can consume it. Other delegate shapes (named
        // G# delegates, custom CLR delegates) are not mapped here.
        private func TryMapClrDelegateToFunctionType(clrType Type?, out functionType FunctionTypeSymbol?) bool {
            functionType = nil
            if clrType == nil || !ClrTypeUtilities.IsDelegateType(clrType) {
                return false
            }
            let fullName = if clrType.IsGenericType {
                clrType.GetGenericTypeDefinition().FullName
            } else {
                clrType.FullName
            }
            let isAction = string.Equals(fullName, "System.Action", StringComparison.Ordinal) ||
                (fullName?.StartsWith("System.Action`", StringComparison.Ordinal) ?? false)
            let isFunc = fullName?.StartsWith("System.Func`", StringComparison.Ordinal) ?? false
            if !isAction && !isFunc {
                return false
            }
            let args = if clrType.IsGenericType { clrType.GetGenericArguments() } else { Type.EmptyTypes }
            let parameterCount = if isFunc { args.Length - 1 } else { args.Length }
            let parameterTypes = ImmutableArray.CreateBuilder[TypeSymbol](parameterCount)
            for var i = 0; i < parameterCount; i++ {
                let mapped TypeSymbol? = TypeSymbol.FromClrTypeWithoutNullability(
                    args[i],
                    NullabilityFreeReason.TypeStructure
                )
                if mapped == nil || mapped == TypeSymbol.Error {
                    return false
                }
                parameterTypes.Add(mapped)
            }
            let returnType TypeSymbol? = if isFunc {
                TypeSymbol.FromClrTypeWithoutNullability(args[^1], NullabilityFreeReason.TypeStructure)
            } else {
                TypeSymbol.Void
            }
            if returnType == nil || returnType == TypeSymbol.Error {
                return false
            }
            functionType = FunctionTypeSymbol.Get(parameterTypes.MoveToImmutable(), returnType)
            return true
        }

        /// Gets whether a value of [`type`](paramref) can be called: a function type, a function
        /// pointer or a delegate, also when nullable or a platform type.
        /// @param type The type of the value.
        /// @returns `true` when the value can be called.
        internal func IsCallableValueType(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let callable = type.UnwrapAnyNullability()
            return callable is FunctionTypeSymbol or
                FunctionPointerTypeSymbol or
                DelegateTypeSymbol ||
                MemberLookupHandleQueries.IsImportedDelegateType(callable)
        }
    }
}
