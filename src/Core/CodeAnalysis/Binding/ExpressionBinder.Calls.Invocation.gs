// <copyright file="ExpressionBinder.Calls.Invocation.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Text
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols.Display

internal partial class ExpressionBinder {
    private func TryReportByRefLikeInheritedCall(
        receiver BoundExpression,
        method MethodInfo,
        location TextLocation
    ) bool {
        let receiverType = if receiver.Type is ByRefTypeSymbol byRef { byRef.PointeeType } else { receiver.Type }
        if !TypeSymbol.IsByRefLike(receiverType) ||
            !ReflectionMetadataEmitter.ImportedInstanceReceiverRequiresBoxing(receiverType, method) {
            return false
        }
        Diagnostics.ReportByRefLikeEscape(
            location,
            receiverType,
            "invoke inherited method '${method.Name}' because dispatch requires boxing the receiver"
        )
        return true
    }

    /// Issue #311: resolves the explicit `[T1, T2]` type-argument list on a
    /// generic-method call site into CLR types projected onto the reference load
    /// context, ready for (cref:System.Reflection.MethodInfo.MakeGenericMethod).
    /// Mirrors the generic-construction path so primitives and constructed
    /// generics resolve against the target framework's reference assemblies.
    /// @param typeArgumentList The call site's explicit type-argument list, or `null`.
    /// @param explicitTypeArgs On success, the resolved (mapped) CLR type arguments; `null` when the list
    /// is absent.
    /// @param typeArgSymbols Issue #320: on success, the resolved type-argument (cref:TypeSymbol)s
    /// in source order; default when the list is absent. These carry user-defined
    /// types (which have no reference-context CLR type and are closed with an
    /// (cref:object) placeholder in [`explicitTypeArgs`](paramref)) so
    /// later stages can recover and emit the real type argument.
    /// @returns `true` when there is no list (no explicit type args) or
    /// every argument resolved; `false` when a type argument
    /// could not be resolved.
    private func TryResolveExplicitMethodTypeArgs(
        typeArgumentList TypeArgumentListSyntax?,
        out explicitTypeArgs []?Type,
        out typeArgSymbols ImmutableArray[TypeSymbol]
    ) bool {
        explicitTypeArgs = nil
        typeArgSymbols = default(ImmutableArray[TypeSymbol])
        if typeArgumentList == nil {
            return true
        }
        let resolved = [typeArgumentList.Arguments.Count]Type
        let symbols = ImmutableArray.CreateBuilder[TypeSymbol](typeArgumentList.Arguments.Count)
        var allResolved = true
        for var i = 0; i < typeArgumentList.Arguments.Count; i++ {
            let ta TypeSymbol? = bindTypeClause(typeArgumentList.Arguments[i])
            if ta == nil {
                allResolved = false
                continue
            }
            symbols.Add(ta)
            if CallBindingHandleQueries.TryResolveGenericArgReflectionType(
                ta,
                resolveClrTypeForGenericArg,
                $scope.References,
                out var resolvedTaClr
            ) {
                resolved[i] = resolvedTaClr
            } else {
                // Issue #320: a user-defined type (or an in-scope type parameter)
                // has no reference-context CLR type, so it cannot be handed to
                // MakeGenericMethod directly. Close the open method with a
                // reference-context placeholder so resolution and applicability
                // still run; the real type-argument symbol is preserved in
                // typeArgSymbols and re-emitted as its own TypeDef token in the
                // generic method specification.
                //
                // Issue #4013 is not this; issue #4016 is: the placeholder must
                // be the SAME erasure the ARGUMENTS present, or the two sides
                // describe the same G# type with two different CLR types and no
                // candidate applies. `MemberLookup.TryProjectErasedClrType` —
                // which every structural argument spelling goes through — erases
                // a same-compilation class to its imported base when it has one
                // (`class Derived : ImportedBase` -> `ImportedBase`) and to
                // `object` only when it does not. So `map[string, Derived]`
                // arrives as `Dictionary<string, ImportedBase>` while a flat
                // `System.Object` placeholder closed the slot to
                // `Dictionary<string, object>`: invariant, no conversion,
                // GS0159 — even though the very same call binds when the type
                // arguments are INFERRED (inference reads the argument's own
                // shape) or when the class has no imported base (both erasures
                // are then `object`). `[]Derived` and `[N]Derived` at a `T[]`
                // slot failed identically. Project the type argument the same
                // way the arguments are projected and the two sides agree
                // again; `TryProjectErasedClrType` already answers `object` for
                // a type parameter, an interface and a base-less class, so
                // every case that used to reach the flat placeholder still does.
                //
                // This is the same correction #3087 made one site over in
                // `ExpressionBinder.Calls.cs`, which stopped flattening a
                // symbolic TUPLE type argument to `object` for exactly this
                // reason.
                // Review finding (#4031): a direct same-compilation ENUM keeps
                // the established `System.Object` placeholder.
                // `TryProjectErasedClrType` erases an `EnumSymbol` to `int`,
                // which is a VALUE type, and
                // `TryCloseOverUserValueTypePlaceholders` only substitutes for
                // NON-value-type placeholders — so a candidate whose
                // `MakeGenericMethod` rejects `int` (`Enum.TryParse[TEnum]`,
                // whose `where TEnum : Enum` an `int` does not satisfy) would be
                // dropped outright rather than retried. The enum's own erasure
                // is not what #4016 is about: this fix exists to make a
                // same-compilation CLASS agree with the imported-base surrogate
                // its arguments already present, and every row of it is a
                // class. Reported green either way (`Issue1599`/`Issue1601`
                // pass with and without this guard, because an `EnumSymbol`
                // carries a non-null `ClrType` and so takes the branch above),
                // but the guard states the intent rather than relying on that.
                resolved[i] = if !(ta is EnumSymbol) &&
                    MemberLookup.TryProjectErasedClrType(ta, out var erasedTypeArg) {
                    $scope.References!!.MapClrTypeToReferences(erasedTypeArg)!!
                } else {
                    $scope.References!!.GetCoreType("System.Object")
                }
            }
        }
        if !allResolved {
            return false
        }
        explicitTypeArgs = resolved
        typeArgSymbols = symbols.MoveToImmutable()
        return true
    }

    /// Issue #6671: reports GS0152 for a generic CLR method that applies except that a type argument fails its
    /// `new()` constraint, at the explicit type-argument list or, for inferred type arguments, at the method name.
    /// @returns `true` when the failure was reported.
    private func TryReportDefaultConstructorConstraintFailure(
        candidateFailure ClrOverloadResolution.DefaultConstructorConstraintFailure?,
        ce CallExpressionSyntax
    ) bool {
        // #6797: a candidate path that falls through (an imported extension, for one) leaves its failure in
        // `pendingDefaultConstructorFailures`, so whichever terminal reports this call sees it.
        var failure = candidateFailure
        if pendingDefaultConstructorFailures.Remove(ce, out var pendingFailure) {
            failure ??= pendingFailure
        }
        if failure == nil {
            return false
        }
        Diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
            ce.TypeArgumentList?.Location ?? ce.Identifier.Location,
            failure.TypeParameterName,
            failure.TypeArgument ??
                TypeSymbol.FromClrTypeWithoutNullability(failure.ClrTypeArgument, NullabilityFreeReason.TypeStructure),
            "new()"
        )
        return true
    }

    /// Issue #1833: scans every public static/instance generic method named
    /// [`methodName`](paramref) on [`classType`](paramref) whose
    /// arity matches the explicit type-argument list, looking for one whose
    /// only structural mismatch is a value-type-erased type argument (a
    /// concrete non-enum struct, or a bare `[T struct]` type parameter)
    /// failing an explicit base-class constraint — e.g. `Enum.TryParse`'s
    /// `where TEnum : Enum` bound. Reports the constraint-violation
    /// diagnostic (`GS0152`, the same one user-declared generic
    /// functions/types already use) and returns `true` on the
    /// first hit; other reasons a candidate is inapplicable (arity, argument
    /// types, an unconstrained type parameter, ...) are left to the caller's
    /// existing "cannot find function" fallback.
    /// @param classType The imported class's CLR (cref:Type).
    /// @param methodName The called method's name.
    /// @param explicitTypeArgs The resolved explicit CLR type arguments.
    /// @param typeArgSymbols The resolved symbolic type-argument vector.
    /// @param location The text location to attach the diagnostic to.
    /// @returns `true` when a violation was found and reported.
    private func TryReportGenericValueTypeBaseConstraintViolation(
        classType Type?,
        methodName string,
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        location TextLocation
    ) bool {
        if classType == nil ||
            explicitTypeArgs == nil ||
            explicitTypeArgs.Length == 0 ||
            typeArgSymbols.IsDefaultOrEmpty {
            return false
        }
        var candidates List[MethodInfo]
        try {
            candidates = List[MethodInfo]()
            for method in classType.GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.Instance) {
                if ClrTypeUtilities.EmittedMemberNameMatches(method, methodName) &&
                    method.IsGenericMethodDefinition &&
                    method.GetGenericArguments().Length == explicitTypeArgs.Length {
                    candidates.Add(method)
                }
            }
        } catch (Exception) {
            return false
        }
        for candidate in candidates {
            if ClrOverloadResolution.TryDescribeValueTypeBaseConstraintViolation(
                candidate,
                explicitTypeArgs,
                typeArgSymbols,
                out var typeParameterName,
                out var typeArgument,
                out var constraintDescription
            ) {
                Diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
                    location,
                    typeParameterName,
                    typeArgument,
                    constraintDescription
                )
                return true
            }
        }
        return false
    }

    /// Issue #1507: builds the receiver type used to drive DEFERRED untyped
    /// arrow-lambda inference over a slice (`[]T`) or array (`[N]T`)
    /// receiver. Such a receiver's (cref:TypeSymbol.ClrType) is
    /// `null` for a same-compilation user element (and an array
    /// CLR type otherwise), so the extension-method probe in
    /// (cref:ResolveDeferredArrowLambdaArguments) — which is gated on a
    /// non-null receiver `ClrType` — is never reached and the element type
    /// is never recovered to target-type the untyped lambda parameter. Normalize
    /// to a symbolic constructed `IEnumerable[elementType]` carrying the
    /// element type as a symbolic argument (mirroring the `List[T]` /
    /// `sequence[T]` shapes), so the LINQ extension
    /// `Where<TSource>(IEnumerable<TSource>, Func<TSource,bool>)`
    /// (and every other delegate-taking extension) matches and `TSource` is
    /// recovered as the element type. The constructed `ClrType` uses the
    /// element's erased CLR projection, so a same-compilation user element
    /// (`[]Item`) closes to `IEnumerable<object>` with the
    /// symbolic `[Item]` argument (the symbolic recovery path re-derives
    /// `Item`), while a primitive/BCL element (`[]int32`,
    /// `[]string`) closes to the concrete `IEnumerable<int>` /
    /// `IEnumerable<string>` so the CLR inference path recovers the
    /// real element type instead of erasing it to `object`. This mirrors the
    /// `List[T]` behaviour exactly. The `IEnumerable<>` open
    /// definition and closed shape are resolved through the compilation's
    /// reference set ((cref:ReferenceResolver.MapClrTypeToReferences)) so
    /// the constructed `OpenDefinition` is reference-identical to the
    /// extension methods' `this IEnumerable<TSource>` parameter — the
    /// symbolic unifier (`UnifyForMethodTypeArgs`) matches the open
    /// definition by reference, which would otherwise fail whenever the reference
    /// set is projected through a (cref:System.Reflection.MetadataLoadContext)
    /// (its `IEnumerable<>` is not the runtime `typeof`). The bound
    /// call keeps the original slice/array receiver expression; the emitter
    /// already normalizes slice/array receivers to their enumerable surface, so
    /// emission is unaffected. Returns `false` when no
    /// normalization applies.
    /// @param receiverType The receiver's static type symbol.
    /// @param normalized The normalized symbolic `IEnumerable[T]` receiver type, on success.
    /// @returns `true` when a normalized receiver type was produced.
    private func TryNormalizeSliceArrayReceiverForLambdaInference(
        receiverType TypeSymbol,
        @NotNullWhen(true) out normalized TypeSymbol?
    ) bool {
        normalized = nil
        var elementType TypeSymbol?
        switch receiverType {
            case slice is SliceTypeSymbol {
                elementType = slice.ElementType
            }
            case array is ArrayTypeSymbol {
                elementType = array.ElementType
            }
            default {
                return false
            }
        }
        if elementType == nil || !MemberLookup.TryProjectErasedClrType(elementType, out var erasedElement) {
            return false
        }
        let references = $scope.References!!
        if !references.TryMapClrTypeToReferences(
            typeof(System.Collections.Generic.IEnumerable[_]),
            out var openDefinition
        ) ||
            !references.TryMapClrTypeToReferences(erasedElement, out var mappedElement) {
            return false
        }
        var closedEnumerable Type
        try {
            closedEnumerable = openDefinition.MakeGenericType(mappedElement)
        } catch (ex Exception) when ReferenceResolver.IsProjectionFailure(ex) {
            return false
        }
        normalized = ImportedTypeSymbol.GetConstructed(
            closedEnumerable,
            openDefinition,
            ImmutableArray.Create(elementType)
        )
        return true
    }

    /// The CLR type whose methods an arrow-lambda argument is target-typed
    /// against. A G# class has no reflection type, so it probes the imported
    /// base that it inherits (#6794), the same type that binds its inherited calls.
    private func GetReceiverClrProbeType(
        receiverType TypeSymbol?
    ) Type? -> CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
        receiverType,
        $scope.References,
        allowSymbolicErasure: true
    ) ??
        (
            if receiverType is StructSymbol derived {
                GetInheritedClrBaseType(derived, $scope.References)
            } else {
                default(Type?)
            }
        )

    /// Issue #908: collects the parameter lists of the CLR methods a member-style
    /// call could resolve to — static methods of the accessed class, or instance
    /// methods on the receiver plus imported extension methods — so an arrow
    /// lambda argument can be target-typed from its matching delegate parameter
    /// before binding. Extension-method parameter lists have their leading
    /// `this` receiver parameter stripped so every returned list aligns at a
    /// zero parameter offset, matching the positional argument indices.
    private func CollectDelegateTargetCandidateParameterLists(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        methodName string
    ) List[[]ParameterInfo] {
        let result = List[[]ParameterInfo]()
        let staticClassType = classSymbol?.ClassType
        let receiverClrType = if classSymbol == nil { GetReceiverClrProbeType(receiver?.Type) } else { default(Type?) }
        for probe in this.memberLookup.CollectImportedMethodProbes(
            staticClassType,
            receiverClrType,
            methodName,
            includeExtensions: classSymbol == nil
        ) {
            for method in probe.Methods {
                let parameters = method.GetParameters()
                if probe.ReceiverParameterOffset == 0 {
                    result.Add(parameters)
                    continue
                }
                let stripped = [parameters.Length - probe.ReceiverParameterOffset]ParameterInfo
                Array.Copy(parameters, probe.ReceiverParameterOffset, stripped, 0, stripped.Length)
                result.Add(stripped)
            }
        }
        return result
    }

    /// Collects parameter lists of applicable static extension methods separately from ordinary static methods
    /// so member-precedence target typing probes ordinary static candidates first (#6335).
    private func CollectStaticExtensionCandidateParameterLists(
        classSymbol ImportedClassSymbol?,
        methodName string
    ) List[[]ParameterInfo] {
        let result = List[[]ParameterInfo]()
        if classSymbol != nil {
            for extMethod in CollectApplicableStaticExtensionProbeMethods(classSymbol, methodName) {
                result.Add(extMethod.GetParameters())
            }
        }
        return result
    }

    /// Retries imported static-extension resolution when target-dependent block arguments were prematurely
    /// target-typed against ordinary static candidates whose other arguments did not match the call (#6335).
    private func TryRetryStaticExtensionCallWithRetargetedBlocks(
        classSymbol ImportedClassSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        argumentNames ImmutableArray[string],
        ordinaryTargetTypedBlockSlots List[(Slot int32, Syntax ExpressionSyntax, ArgName string?, HadConflict bool)],
        @NotNullWhen(true) out staticExtCall BoundExpression?
    ) bool {
        staticExtCall = nil
        let blockSlotSet = HashSet[int32]()
        var anyOrdinaryConflict = false
        for entry in ordinaryTargetTypedBlockSlots {
            blockSlotSet.Add(entry.Slot)
            if entry.HadConflict {
                anyOrdinaryConflict = true
            }
        }
        if anyOrdinaryConflict &&
            HasOrdinaryStaticCandidateApplicableOnNonBlockArguments(
                classSymbol,
                methodName,
                arguments,
                argumentNames,
                blockSlotSet
            ) {
            return false
        }
        let extProbes = CollectApplicableStaticExtensionProbeEntries(
            classSymbol,
            methodName,
            explicitTypeArgs,
            typeArgSymbols
        )
        if extProbes.Count == 0 {
            return false
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let diagMark = Diagnostics.Count
        let preRetryNarrowing = CaptureNarrowingBindSnapshot()
        let reboundBuilder = arguments.ToBuilder()
        let reboundSyntaxes = List[ExpressionSyntax]()
        var reboundAny = false
        for entry in ordinaryTargetTypedBlockSlots {
            if entry.Slot < 0 || entry.Slot >= reboundBuilder.Count {
                continue
            }
            if TryResolveStaticExtensionTargetDependentBlockTarget(
                targetType,
                extProbes,
                ce.Arguments.Count,
                entry.Slot,
                entry.ArgName,
                entry.Syntax,
                out var extTarget,
                out _
            ) &&
                extTarget != nil {
                let targetForSlot = extTarget
                let syntaxForSlot = entry.Syntax
                reboundBuilder[entry.Slot] = if rebindDeferredArgumentWithSnapshot != nil {
                    rebindDeferredArgumentWithSnapshot(
                        syntaxForSlot,
                        () -> BindExpression(syntaxForSlot, targetForSlot)
                    )
                } else {
                    BindExpression(syntaxForSlot, targetForSlot)
                }
                reboundSyntaxes.Add(syntaxForSlot)
                reboundAny = true
            }
        }
        if reboundAny &&
            TryBindImportedStaticExtensionCall(
                classSymbol,
                methodName,
                reboundBuilder.MoveToImmutable(),
                ce,
                explicitTypeArgs,
                typeArgSymbols,
                argumentNames,
                out var boundCall
            ) {
            let retryDiagnostics = Diagnostics.Skip(diagMark).ToList()
            Diagnostics.TruncateTo(diagMark)
            for reboundSyntax in reboundSyntaxes {
                Diagnostics.RemoveDiagnosticsIn(reboundSyntax.Location)
            }
            Diagnostics.AddRange(retryDiagnostics)
            staticExtCall = boundCall
            return true
        }
        Diagnostics.TruncateTo(diagMark)
        RestoreNarrowingBindSnapshot(preRetryNarrowing)
        return false
    }

    private func HasOrdinaryStaticCandidateApplicableOnNonBlockArguments(
        classSymbol ImportedClassSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        blockSlotSet HashSet[int32]
    ) bool {
        let ordinaryCandidates = CollectDelegateTargetCandidateParameterLists(receiver: nil, classSymbol, methodName)
        let MatchesForm = func(parameters []ParameterInfo, expanded bool) bool {
            let hasParams = parameters.Length > 0 && ClrOverloadResolution.IsParamsArrayParameter(parameters[^1])
            if expanded && !hasParams {
                return false
            }
            var requiredCount = 0
            let visibleEnd = if hasParams { parameters.Length - 1 } else { parameters.Length }
            for var i = 0; i < visibleEnd; i++ {
                if !parameters[i].IsOptional {
                    requiredCount++
                }
            }
            if arguments.Length < requiredCount {
                return false
            }
            if !expanded && arguments.Length > parameters.Length {
                return false
            }
            for var slot = 0; slot < arguments.Length; slot++ {
                if blockSlotSet.Contains(slot) {
                    continue
                }
                let argName = if !argumentNames.IsDefault && slot < argumentNames.Length {
                    argumentNames[slot]
                } else {
                    default(string?)
                }
                var paramIndex = slot
                if !string.IsNullOrEmpty(argName) {
                    paramIndex = -1
                    for var p = 0; p < parameters.Length; p++ {
                        if string.Equals(parameters[p].Name, argName, StringComparison.Ordinal) {
                            paramIndex = p
                            break
                        }
                    }
                }
                if paramIndex < 0 || (!expanded && paramIndex >= parameters.Length) {
                    return false
                }
                let isExpandedSlot = expanded && paramIndex >= parameters.Length - 1
                let effectiveParam = if paramIndex >= parameters.Length {
                    parameters[^1]
                } else {
                    parameters[paramIndex]
                }
                if effectiveParam.ParameterType.ContainsGenericParameters {
                    continue
                }
                var paramSym = ClrNullability.GetParameterTypeSymbol(effectiveParam)
                if isExpandedSlot {
                    paramSym = VariadicCarriers.GetElementType(paramSym)
                }
                if paramSym is ByRefTypeSymbol byRef && effectiveParam.ParameterType.IsByRef {
                    paramSym = byRef.PointeeType
                }
                if !Conversion.Classify(arguments[slot].Type, paramSym).IsImplicit {
                    return false
                }
            }
            return true
        }
        for parameters in ordinaryCandidates {
            if MatchesForm(parameters, expanded: false) || MatchesForm(parameters, expanded: true) {
                return true
            }
        }
        return false
    }

    /// Issue #5569: the parameter lists of a probe's candidates, for (cref:BindLambdaWithCandidateTarget).
    /// @param methods The candidate methods.
    /// @returns Their parameter lists, in candidate order.
    private func CollectProbeParameterLists(methods IReadOnlyList[MethodInfo]) List[[]ParameterInfo] {
        let result = List[[]ParameterInfo](methods.Count)
        for method in methods {
            if method != nil {
                result.Add(method.GetParameters())
            }
        }
        return result
    }

    /// Issue #891: infers the target delegate type for each deferred un-typed
    /// arrow lambda argument of a member-style call by probing the applicable
    /// candidate methods — instance methods on the receiver, imported
    /// extension methods (LINQ et al.), or static methods of the accessed
    /// class — with the lambda slots treated as unconstrained. Once the
    /// (possibly generic) overload is resolved and its type arguments inferred,
    /// the corresponding closed delegate parameter type target-types the lambda,
    /// which is then bound in place inside [`boundArgs`](paramref).
    ///
    /// Issue #951: resolves deferred un-typed arrow-lambda arguments of a
    /// member-style call whose receiver is a <em>user-declared</em>
    /// class/struct/interface (no CLR type to reflect over). For each still-
    /// deferred lambda index, the matching parameter symbol of the candidate
    /// user method(s) supplies the target delegate shape, which target-types
    /// the lambda exactly like the CLR reflection path. When no candidate
    /// exposes a delegate-typed parameter at that position — or candidates
    /// disagree on the shape — the lambda is left deferred so the caller's
    /// fallback binds it without a target (surfacing GS0304).
    /// @param receiver The bound receiver of the member call.
    /// @param methodName The invoked method name.
    /// @param ce The call syntax (used for the argument syntax nodes).
    /// @param deferredIndices The argument indices still awaiting a target.
    /// @param boundArgs The in-progress bound-argument array, mutated in place.
    private func ResolveDeferredArrowLambdaArgumentsFromUserMethods(
        receiver BoundExpression?,
        methodName string,
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        collectedTargets Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]? = nil,
        allowMixedInStorage bool = false
    ) {
        if deferredIndices.Count == 0 || receiver?.Type == nil {
            return
        }
        var instanceCandidates = MemberLookup.CollectSourceInstanceMethods(receiver.Type, methodName)
        if receiver.Type is InterfaceSymbol ifaceRecv && IsInsideSameInterface(ifaceRecv.Definition ?? ifaceRecv) {
            let privateOverloads = ifaceRecv.GetPrivateMethods(methodName)
            if !privateOverloads.IsDefaultOrEmpty {
                instanceCandidates = instanceCandidates.AddRange(privateOverloads)
            }
        } else if receiver.Type is StructSymbol structRecv {
            let dimOverloads = CollectDefaultInterfaceMethods(structRecv, methodName)
            if !dimOverloads.IsDefaultOrEmpty {
                instanceCandidates = if instanceCandidates.IsDefaultOrEmpty {
                    dimOverloads
                } else {
                    instanceCandidates.AddRange(dimOverloads)
                }
            }
        }
        let extensionCandidates = $scope.TryLookupExtensionFunctions(receiver.Type, methodName)
        let hasUserExtensions = !extensionCandidates.IsDefaultOrEmpty
        let hasAnyExtensions = hasUserExtensions ||
            this.memberLookup.CollectImportedExtensionMethods(methodName).Count > 0
        let unblockedForImportedExtensions = List[int32]()
        for idx in deferredIndices.ToArray() {
            if collectedTargets != nil && collectedTargets.ContainsKey(idx) {
                continue
            }
            if !(boundArgs[idx] is BoundErrorExpression{Syntax: LambdaExpressionSyntax lambdaSyntax}) {
                continue
            }
            let lambdaArity = lambdaSyntax.Parameters.Count
            let boundArgsImmutable = ImmutableArray.Create(boundArgs)
            if !instanceCandidates.IsDefaultOrEmpty {
                if overloads.TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                    instanceCandidates,
                    boundArgsImmutable,
                    ce,
                    argumentNames,
                    receiver.Type,
                    explicitTypeArgSymbols,
                    idx,
                    lambdaArity,
                    receiverPrepended: false,
                    filterInaccessible: hasAnyExtensions,
                    skipContextualAsyncLambdaPlaceholderCheck: collectedTargets != nil,
                    out var instanceTarget,
                    out var instanceRefKinds,
                    out var instanceExprTree,
                    out var instanceInferReturn,
                    out var hasApplicableInstance,
                    allowMixedInStorage: allowMixedInStorage
                ) {
                    if collectedTargets != nil {
                        collectedTargets[idx] = (instanceTarget!!, instanceRefKinds)
                    } else {
                        boundArgs[idx] = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            instanceTarget!!,
                            inferReturnTypeFromBody: instanceInferReturn,
                            isExpressionTreeTarget: instanceExprTree
                        )
                    }
                    deferredIndices.Remove(idx)
                    continue
                }
                if hasApplicableInstance {
                    continue
                }
            }
            if !allowMixedInStorage &&
                ce.TypeArgumentList == nil &&
                (receiver.Type is StructSymbol || receiver.Type is InterfaceSymbol) {
                if TryResolveDeferredLambdaTargetFromCallableMember(
                    receiver,
                    receiver.Type,
                    methodName,
                    ce,
                    boundArgsImmutable,
                    argumentNames,
                    idx,
                    lambdaArity,
                    filterInaccessible: hasAnyExtensions,
                    out var memberTarget,
                    out var memberExprTree,
                    out var hasApplicableCallableMember
                ) {
                    if collectedTargets != nil {
                        collectedTargets[idx] = (
                            memberTarget!!,
                            GetDelegateTargetRefKinds(memberTarget, memberTarget!!.Arity)
                        )
                    } else {
                        boundArgs[idx] = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            memberTarget!!,
                            isExpressionTreeTarget: memberExprTree
                        )
                    }
                    deferredIndices.Remove(idx)
                    continue
                }
                if hasApplicableCallableMember {
                    continue
                }
            }
            if hasUserExtensions {
                PrependExtensionReceiverArguments(
                    receiver,
                    boundArgsImmutable,
                    argumentNames,
                    out var extArgs,
                    out var extNames
                )
                if overloads.TryResolveDeferredLambdaTargetFromUserCandidatesCore(
                    extensionCandidates,
                    extArgs,
                    ce,
                    extNames,
                    receiver.Type,
                    explicitTypeArgSymbols,
                    idx,
                    lambdaArity,
                    receiverPrepended: true,
                    filterInaccessible: false,
                    skipContextualAsyncLambdaPlaceholderCheck: collectedTargets != nil,
                    out var extTarget,
                    out var extRefKinds,
                    out var extExprTree,
                    out var extInferReturn,
                    out _,
                    allowMixedInStorage: allowMixedInStorage
                ) {
                    if collectedTargets != nil {
                        collectedTargets[idx] = (extTarget!!, extRefKinds)
                    } else {
                        boundArgs[idx] = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            extTarget!!,
                            inferReturnTypeFromBody: extInferReturn,
                            isExpressionTreeTarget: extExprTree
                        )
                    }
                    deferredIndices.Remove(idx)
                    continue
                }
            }
            if collectedTargets != nil || IsUntypedArrowLambda(lambdaSyntax) {
                unblockedForImportedExtensions.Add(idx)
            }
        }
        // Source receivers have no ClrType during binding, so the preceding CLR pass skipped
        // imported extension probes. Probe each projected base/interface view for remaining
        // untyped lambda slots while preserving symbolic type arguments (#6283).
        if !allowMixedInStorage &&
            unblockedForImportedExtensions.Count > 0 &&
            !CallBindingHandleQueries.HasConcreteClrBacking(receiver.Type) &&
            this.memberLookup.CollectImportedExtensionMethods(methodName).Count > 0 {
            let projections = CollectSourceReceiverProjectionsForImportedExtensionLambda(receiver.Type)
            let remaining = List[int32](unblockedForImportedExtensions)
            for projection in projections {
                if remaining.Count == 0 {
                    break
                }
                let extensionProbes = List[MemberLookup.ImportedMethodProbe]()
                for probe in this.memberLookup.CollectImportedMethodProbes(
                    nil,
                    projection.ProjectedClr,
                    methodName,
                    includeExtensions: true
                ) {
                    if probe.ReceiverParameterOffset == 1 {
                        extensionProbes.Add(probe)
                    }
                }
                if extensionProbes.Count == 0 {
                    continue
                }
                ResolveDeferredArrowLambdaArgumentsWithProbes(
                    extensionProbes,
                    projection.ProjectedType,
                    ce,
                    explicitTypeArgs,
                    explicitTypeArgSymbols,
                    remaining,
                    boundArgs,
                    collectedTargets,
                    receiver: receiver
                )
                for idx in remaining.ToArray() {
                    let resolved = if collectedTargets != nil {
                        collectedTargets.ContainsKey(idx)
                    } else {
                        !(boundArgs[idx] is BoundErrorExpression{Syntax: LambdaExpressionSyntax})
                    }
                    if resolved {
                        remaining.Remove(idx)
                        deferredIndices.Remove(idx)
                    }
                }
            }
        }
        if deferredIndices.Count > 0 && instanceCandidates.IsDefaultOrEmpty && !hasAnyExtensions {
            let receiverStruct = receiver.Type as StructSymbol
            if (receiverStruct != nil || receiver.Type is InterfaceSymbol) &&
                (
                    (
                        receiverStruct != nil &&
                            receiverStruct
                                .GetHierarchy()
                                .Any((current StructSymbol) -> current.TryGetField(methodName, out _))
                    ) ||
                        (
                            TypeMemberModel.TryGetPropertyWithOwner(receiver.Type, methodName, out var prop, out _) &&
                                prop != nil &&
                                prop.HasGetter
                        )
                ) {
                deferredIndices.Clear()
            }
        }
    }

    private func CollectSourceReceiverProjectionsForImportedExtensionLambda(receiverType TypeSymbol) List[
        (ProjectedType TypeSymbol, ProjectedClr Type)
    ] {
        let result = List[(ProjectedType TypeSymbol, ProjectedClr Type)]()
        let AddProjection = func(type TypeSymbol?, clr Type?) {
            if type == nil || clr == nil {
                return
            }
            for existing in result {
                if existing.ProjectedClr.IsSameAs(clr) {
                    return
                }
            }
            result.Add((type, clr))
        }
        let AddInterfaceProjections = func(interfaces ImmutableArray[TypeSymbol]) {
            if interfaces.IsDefaultOrEmpty {
                return
            }
            let enumerables = List[(TypeSymbol, Type, int32)]()
            let others = List[(TypeSymbol, Type)]()
            for implemented in interfaces {
                let clr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    implemented,
                    $scope.References,
                    allowSymbolicErasure: true
                )
                if clr == nil || !clr.IsInterface {
                    continue
                }
                if clr.IsGenericType &&
                    (
                        clr.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IEnumerable`1" ||
                            clr
                                .GetInterfaces()
                                .Any(
                                    (i Type) -> i.IsGenericType &&
                                        i
                                            .GetGenericTypeDefinition()
                                            .FullName == "System.Collections.Generic.IEnumerable`1"
                                )
                    ) {
                    enumerables.Add((implemented, clr, clr.GetInterfaces().Length))
                } else {
                    others.Add((implemented, clr))
                }
            }
            // Prefer more-derived generic enumerables first in deterministic order.
            enumerables.Sort((a(TypeSymbol, Type, int32), b(TypeSymbol, Type, int32)) -> b.Item3.CompareTo(a.Item3))
            for entry in enumerables {
                AddProjection(entry.Item1, entry.Item2)
            }
            for entry in others {
                AddProjection(entry.Item1, entry.Item2)
            }
        }
        let AddSourceInterfaceHierarchy = func(root InterfaceSymbol) {
            let visited = HashSet[InterfaceSymbol](ReferenceEqualityComparer.Instance)
            let queue = Queue[InterfaceSymbol]()
            if visited.Add(root) {
                queue.Enqueue(root)
            }
            while queue.Count > 0 {
                let current = queue.Dequeue()
                AddInterfaceProjections(current.BaseClrInterfaces)
                for baseIface in current.BaseInterfaces {
                    if baseIface != nil && visited.Add(baseIface) {
                        queue.Enqueue(baseIface)
                    }
                }
            }
        }
        if receiverType is StructSymbol userStruct {
            if TypeMemberModel.GetNearestImportedBase(userStruct) is {} importedBase &&
                MemberLookupHandleQueries.TryGetReflectionType(
                    importedBase,
                    $scope.References,
                    out var baseClr,
                    allowSymbolicErasure: true
                ) {
                AddProjection(importedBase, baseClr)
            }
            for current in userStruct.GetHierarchy() {
                AddInterfaceProjections(current.ImplementedClrInterfaces)
                for iface in current.Interfaces {
                    if iface != nil {
                        AddSourceInterfaceHierarchy(iface)
                    }
                }
            }
        } else if receiverType is InterfaceSymbol userIface {
            AddSourceInterfaceHierarchy(userIface)
        } else if receiverType is TypeParameterSymbol tp {
            if tp.ClassConstraint is {} cc {
                if MemberLookupHandleQueries.TryGetReflectionType(
                    cc,
                    $scope.References,
                    out var ccClr,
                    allowSymbolicErasure: true
                ) {
                    AddProjection(cc, ccClr)
                } else if cc is StructSymbol ccStruct {
                    for projected in CollectSourceReceiverProjectionsForImportedExtensionLambda(ccStruct) {
                        AddProjection(projected.ProjectedType, projected.ProjectedClr)
                    }
                }
            }
            if tp.ClrInterfaceConstraint is {} clrIface &&
                MemberLookupHandleQueries.TryGetReflectionType(
                    clrIface,
                    $scope.References,
                    out var clrIfaceType,
                    allowSymbolicErasure: true
                ) {
                AddProjection(clrIface, clrIfaceType)
            }
            if tp.InterfaceConstraint is {} userIfaceConstraint {
                AddSourceInterfaceHierarchy(userIfaceConstraint)
            }
        }
        if MemberLookup.TryGetSymbolicOpenMapReceiverView(receiverType, $scope.References, out var view) {
            AddProjection(view, MemberLookupHandleQueries.GetReflectionTypeOrNull(view))
        } else if MemberLookup.TryProjectErasedClrType(receiverType, out var erasedClr) && erasedClr != nil {
            AddProjection(
                TypeSymbol.FromClrTypeWithoutNullability(erasedClr, NullabilityFreeReason.TypeStructure),
                erasedClr
            )
        }
        return result
    }

    /// Issue #1330: binds a static method call on a generic type constructed
    /// over an in-scope generic type parameter (e.g.
    /// `Comparer[TResult].Create(...)`) by substituting the receiver's
    /// symbolic type arguments through the resolved method's open parameter and
    /// return types. A delegate parameter surfaces as its symbolic shape
    /// (`Comparison[TResult]`) so a function-literal argument flows through
    /// as an identity adapter hosted in the enclosing generic context rather than
    /// a type-erased `<object>` adapter referencing an out-of-scope
    /// type parameter; the result is the symbolic `Comparer[TResult]`; and
    /// the produced (cref:BoundImportedCallExpression) carries the
    /// symbolic container so the emitter parents the call at the constructed
    /// `Comparer<!TResult>` TypeSpec. Returns `false`
    /// (deferring to the ordinary erased path) when the symbolic open method or a
    /// parameter projection cannot be recovered.
    private func TryBindSymbolicImportedStaticCall(
        ce CallExpressionSyntax,
        classSymbol ImportedClassSymbol,
        staticFn ImportedFunctionSymbol,
        arguments ImmutableArray[BoundExpression],
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let symbolicReceiver = classSymbol.SymbolicReceiver
        if symbolicReceiver?.OpenDefinition == nil ||
            symbolicReceiver.TypeArguments.IsDefaultOrEmpty ||
            !TryResolveOpenStaticMethod(symbolicReceiver.OpenDefinition, staticFn.Method, out var openMethod) {
            return false
        }
        let openParameters = openMethod.GetParameters()
        if openParameters.Length != arguments.Length {
            // Optional/params/defaulted parameter shapes are not handled by this
            // narrow symbolic path; fall back to the ordinary resolution.
            return false
        }
        let openDef = symbolicReceiver.OpenDefinition
        let symbolicArgs = symbolicReceiver.TypeArguments
        let effectiveMethodTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
            staticFn.Method,
            symbolicMethodTypeArgs
        )
        using let _ = Diagnostics.PushCallDiagnosticContext(
            DiagnosticBag.CallDiagnosticContext(
                callText: ce.Location.Text,
                callSpan: ce.Location.Span,
                calleeName: staticFn.Method.Name,
                calleeMethod: staticFn.Method,
                receiverMemberNode: ce,
                receiverType: classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver,
                clrReceiverType: classSymbol.ClassType,
                symbolicDeclaringType: classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver,
                symbolicMethodTypeArguments: effectiveMethodTypeArgs
            )
        )
        if !ClrOverloadResolution.SatisfiesMethodConstraintsWithReceiver(
            openDef,
            symbolicArgs,
            staticFn.Method,
            effectiveMethodTypeArgs,
            $scope.References
        ) {
            return false
        }
        let convertedArgs = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
        for var i = 0; i < arguments.Length; i++ {
            let argument = arguments[i]
            let symbolicParamType = MemberLookup.GetClrOpenParameterTypeSymbol(
                openParameters[i],
                openDef,
                symbolicArgs,
                openMethod,
                effectiveMethodTypeArgs
            )
            if symbolicParamType == TypeSymbol.Error {
                Diagnostics.ReportUnableToFindFunction(ce.Location, staticFn.Name)
                result = BoundErrorExpression(ce)
                return true
            }
            // Nominal identity remains on the explicit symbolicDelegateParam
            // conversion below; only the mapped Invoke shape is needed here.
            if LambdaBinder.TryGetFunctionLiteral(argument, out var functionLiteral) &&
                symbolicParamType.StripTopLevelReferenceNullability() is ImportedTypeSymbol symbolicDelegateParam &&
                symbolicDelegateParam.OpenDefinition != nil &&
                symbolicDelegateParam.HasTypeParameterArgument &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(
                    symbolicParamType,
                    out var symbolicDelegateTarget
                ) {
                // The substituted delegate target matches the literal's declared
                // (TResult-typed) shape, so the adapter returns the literal
                // unchanged (IsIdentityAdapter) — the lambda MethodDef is hosted
                // in the enclosing generic context. Wrap it in a conversion to
                // the symbolic constructed delegate type (`Comparison[TResult]`)
                // so the emitter materialises a `Comparison<!TResult>` instance
                // (rather than the natural `Func<...>` or the type-erased
                // `Comparison<object>`) that the callee's reified parameter
                // accepts. The classifier would reject this (the erased
                // `Comparison<object>` Invoke shape differs from the TResult
                // literal), so build the conversion node directly.
                let adapter = lambdas.AdaptFunctionLiteralToSourceTarget(functionLiteral, symbolicDelegateTarget)
                convertedArgs.Add(BoundConversionExpression(nil, symbolicDelegateParam, adapter))
                continue
            }
            let argLoc = if i < ce.Arguments.Count { ce.Arguments[i].Location } else { ce.Location }
            // Issue #4400: a plain argument at an `in T` slot is passed by
            // readonly reference to the symbolic pointee (`!0`), as in C#.
            if ConversionClassifier.IsImplicitInClrArgument(argument, openParameters[i]) &&
                TypeSymbol.TryGetPointeeType(symbolicParamType, out var symbolicInPointee) {
                convertedArgs.Add(
                    (
                        if conversions.TryRejectClrPlatformContainerArgument(
                            argument,
                            openParameters[i],
                            symbolicInPointee,
                            argLoc,
                            out var rejectedInArgument
                        ) {
                            rejectedInArgument
                        } else {
                            conversions.BindImplicitInArgument(argLoc, argument, symbolicInPointee, parameter: nil)
                        }
                    )
                )
                continue
            }
            let conversionTarget = conversions.PreserveImportedGenericReferenceInput(
                openParameters[i],
                argument.Type,
                symbolicParamType
            )
            let conversion = conversions.ClassifyArgumentConversion(argument, conversionTarget)
            convertedArgs.Add(
                (
                    if conversion.IsExplicit &&
                        conversions.TryApplyUserDefinedImplicitArgumentConversion(
                            argument,
                            conversionTarget,
                            out var implicitArg
                        ) {
                        implicitArg
                    } else {
                        (
                            if conversions.TryRejectClrPlatformContainerArgument(
                                argument,
                                openParameters[i],
                                conversionTarget,
                                argLoc,
                                out var rejectedArgument,
                                conversion
                            ) {
                                rejectedArgument
                            } else {
                                conversions.BindConversion(argLoc, argument, conversionTarget)
                            }
                        )
                    }
                )
            )
        }
        let symbolicReturn = MemberLookup.GetClrOpenMethodReturnTypeSymbol(
            openMethod,
            openDef,
            symbolicArgs,
            effectiveMethodTypeArgs
        )
        let overriddenFn = ImportedFunctionSymbol(
            staticFn.Name,
            classSymbol,
            staticFn.Method,
            staticFn.Declaration,
            returnTypeOverride: symbolicReturn
        )
        let refKinds = ComputeArgumentRefKinds(staticFn.Method.GetParameters())
        // ADR-0056 §1 / issue #4350: a ref-returning static CLR method
        // (`Unsafe.As[TFrom, TTo](&x)`) is observed through its pointee, exactly
        // like a ref-returning instance member or indexer.
        result = ConversionClassifier.AutoDereferenceRefReturn(
            BoundImportedCallExpression(
                ce,
                overriddenFn,
                convertedArgs.MoveToImmutable(),
                refKinds,
                typeArgumentSymbols: symbolicMethodTypeArgs,
                staticContainerType: symbolicReceiver
            )
        )
        result = CompleteImportedSuspendingCall(result!!, staticFn.Method, ce.Location)
        return true
    }

    private func ResolveDeferredArrowLambdaArguments(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        methodName string,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        collectedTargets Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]? = nil
    ) {
        // Issue #1507: a slice/array receiver (`[]T` / `[N]T`) carries a null
        // (user element) or array-shaped ClrType, so the extension-method probe
        // below — gated on a non-null receiver ClrType — would never be added
        // and the untyped lambda parameter would never be target-typed from the
        // matching LINQ delegate. Normalize such a receiver to a symbolic
        // `IEnumerable[elementType]` (recovering the element type exactly as the
        // `List[T]`/`sequence[T]` paths do) purely for the purpose of inferring
        // the deferred lambda targets; the finally-bound call keeps the original
        // slice/array receiver expression.
        var receiverType TypeSymbol? = receiver?.Type ?? classSymbol?.SymbolicReceiver
        if receiverType != nil &&
            TryNormalizeSliceArrayReceiverForLambdaInference(receiverType, out var normalizedReceiverType) {
            receiverType = normalizedReceiverType
        }
        let receiverClrForProbes = if classSymbol == nil {
            GetReceiverClrProbeType(receiverType)
        } else {
            default(Type?)
        }
        let probes = this.memberLookup.CollectImportedMethodProbes(
            classSymbol?.ClassType,
            receiverClrForProbes,
            methodName,
            includeExtensions: classSymbol == nil && receiverClrForProbes != nil
        )
        if probes.Count > 0 {
            ResolveDeferredArrowLambdaArgumentsWithProbes(
                probes,
                receiverType,
                ce,
                explicitTypeArgs,
                explicitTypeArgSymbols,
                deferredIndices,
                boundArgs,
                collectedTargets,
                receiver: receiver
            )
        }
        var staticExtConflicted HashSet[int32]? = nil
        let hasUnresolvedDeferred = () -> deferredIndices.Any(
            (idx int32) -> if collectedTargets != nil {
                !collectedTargets.ContainsKey(idx)
            } else {
                boundArgs[idx] is BoundErrorExpression
            }
        )
        if classSymbol != nil && hasUnresolvedDeferred() {
            TryResolveDeferredArrowLambdaArgumentsFromStaticExtensions(
                classSymbol,
                methodName,
                ce,
                explicitTypeArgs,
                explicitTypeArgSymbols,
                deferredIndices,
                boundArgs,
                out staticExtConflicted,
                collectedTargets
            )
        }
        if classSymbol != nil &&
            deferredIndices.Any(
                (idx int32) -> if collectedTargets != nil {
                    !collectedTargets.ContainsKey(idx)
                } else {
                    boundArgs[idx] is BoundErrorExpression && staticExtConflicted?.Contains(idx) != true
                }
            ) {
            // Keep probe methods open during ordinary binding when passing explicitTypeArgs into
            // ResolveDeferredArrowLambdaArgumentsWithProbes (#6388); pass explicitTypeArgs during
            // diagnostic recovery (#6405).
            let staticExtMethods = if collectedTargets != nil {
                CollectApplicableStaticExtensionProbeMethods(classSymbol, methodName, explicitTypeArgs)
            } else {
                CollectApplicableStaticExtensionProbeMethods(classSymbol, methodName)
            }
            if staticExtMethods.Count > 0 {
                let extProbes = List[MemberLookup.ImportedMethodProbe]{
                    MemberLookup.ImportedMethodProbe(staticExtMethods, receiverParameterOffset: 0)
                }
                ResolveDeferredArrowLambdaArgumentsWithProbes(
                    extProbes,
                    receiverType,
                    ce,
                    explicitTypeArgs,
                    explicitTypeArgSymbols,
                    deferredIndices,
                    boundArgs,
                    collectedTargets
                )
            }
        }
    }

    private func ResolveDeferredArrowLambdaArgumentsWithProbes(
        probes IReadOnlyList[MemberLookup.ImportedMethodProbe],
        receiverType TypeSymbol?,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        collectedTargets Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]? = nil,
        receiver BoundExpression? = nil
    ) {
        let deferred = HashSet[int32](deferredIndices)
        // Issue #903: when the receiver carries a same-compilation user element
        // type (e.g. `List[Check]` where `Check` is a struct/class still being
        // compiled), that element type is erased to `object` at the CLR layer.
        // The reflection-driven inference paths below would therefore bind the
        // lambda parameter as `object` and fail member access in the body
        // (`c.Id` → GS0158). Try a symbol-based inference first that recovers
        // the real element type from the receiver's symbolic `TypeArguments`,
        // builds a `FunctionTypeSymbol` target carrying that type, and binds the
        // lambda against it. Issue #2810 also uses this path for explicit
        // method type arguments whose CLR placeholder is `object`.
        for probe in probes {
            if TryMapDeferredLambdaTargetsSymbolic(
                probe.Methods,
                probe.ReceiverParameterOffset,
                receiverType,
                ce,
                explicitTypeArgSymbols,
                deferredIndices,
                boundArgs,
                deferred,
                out var symbolicTargets,
                out var exactReturnIndices,
                requireNonDeferredApplicability: collectedTargets != nil,
                receiver: receiver
            ) {
                for idx in deferredIndices {
                    let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                    if OverloadResolver.GetLambdaArgumentSyntax(inner) is {} lambdaSyntax &&
                        symbolicTargets.TryGetValue(idx, out var target) {
                        if collectedTargets != nil {
                            collectedTargets[idx] = (
                                target.FunctionType,
                                GetDelegateTargetRefKinds(target.DelegateType, target.FunctionType.Arity)
                            )
                            continue
                        }
                        // Issue #2345: when this slot's return type was fully
                        // recovered (e.g. `void` for an Action-shaped
                        // parameter), bind against the real target so the
                        // void-discard / ordinary target-typed return-type
                        // inference applies instead of inferring the return
                        // type purely from the lambda body.
                        let slotIndex = idx
                        let inferReturn = !exactReturnIndices.Contains(idx)
                        boundArgs[idx] = BindLambdaWithCandidateTarget(
                            lambdaSyntax,
                            CollectProbeParameterLists(probe.Methods),
                            (parameters []ParameterInfo) -> MapSourceArgumentToParameter(
                                parameters,
                                ce,
                                slotIndex,
                                probe.ReceiverParameterOffset
                            ),
                            target.FunctionType,
                            inferReturn,
                            (literal BoundExpression) -> ConvertLiteralToNominalDelegate(
                                ce.Arguments[slotIndex],
                                literal,
                                target.DelegateType
                            ),
                            callArgumentCount: ce.Arguments.Count + probe.ReceiverParameterOffset
                        )
                    }
                }
                return
            }
        }
        for probe in probes {
            let offset = probe.ReceiverParameterOffset
            // Issue #3659: narrow the candidate set to the overloads that can
            // actually receive a lambda in every deferred slot before probing.
            // The probe below passes `null` for a deferred slot, which generic
            // inference skips and treats as reference-convertible to any
            // parameter — so an overload set like `List[T].Sort`'s (no-arg,
            // `IComparer[T]`, `Comparison[T]`, `(int32, int32, IComparer[T])`)
            // stays ambiguous and the untyped lambda never gets a target.
            // A lambda of known arity can only convert to a delegate-shaped
            // parameter with the same parameter count, so the other overloads
            // are not viable receivers for it.
            let methods = FilterCandidatesByDeferredLambdaShape(probe.Methods, offset, ce, deferredIndices)
            let argTypes = [boundArgs.Length + offset]Type?
            if offset == 1 {
                // offset is 1 only for a probe collected with includeExtensions:
                // true, which above is gated on receiverType?.ClrType != null.
                // Issue #3551: prefer the REIFIED closed shape over the cached
                // (possibly erased) ClrType — a symbolic receiver like
                // IGrouping[string?, (string, int32?)] can cache a closed shape
                // whose tuple argument lost its Nullable element, and inferring
                // the deferred lambda's parameter from that shape rebinds the
                // literal against the wrong tuple.
                argTypes[0] = ReifiedReceiverClrType(receiverType) ??
                    GetEffectiveArgumentClrType(receiverType!!) ??
                    CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                        receiverType,
                        $scope.References,
                        allowSymbolicErasure: true
                    )
            }
            var usable = true
            for var i = 0; i < boundArgs.Length; i++ {
                if deferred.Contains(i) {
                    // An unconstrained lambda slot: null is skipped by generic
                    // inference and treated as reference-convertible to the
                    // delegate parameter, so the candidate still applies.
                    argTypes[i + offset] = nil
                    continue
                }
                let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(boundArgs[i].Type)
                if t == nil && boundArgs[i].Type != TypeSymbol.Null {
                    usable = false
                    break
                }
                argTypes[i + offset] = t
            }
            if !usable {
                continue
            }
            // Issue #1812: `interpolatedStringArgs` is intentionally omitted
            // here. This Resolve call is a best-effort probe purely to
            // discover a deferred (untyped) arrow-lambda argument's delegate
            // parameter type by narrowing candidates on the other,
            // already-bound arguments; it is never the final overload
            // decision. The call is re-resolved for real via the ordinary
            // static/instance/extension Resolve call sites once every
            // argument (including the now-typed lambda) is bound — those
            // sites already pass the flag, so an interpolated-string argument
            // sharing a call with a deferred lambda still resolves/rebinds
            // correctly overall.
            let deferredArgumentNames IReadOnlyList[string?]? = BuildDeferredArgumentNames(ce, offset)
            let symbolicArgumentClassifier = MakeSymbolicArgumentConversionClassifier(
                boundArgs,
                argumentOffset: offset,
                nativeConversions: conversions,
                receiverType: receiverType,
                explicitMethodTypeArguments: explicitTypeArgSymbols
            )
            var symbolicProbeArguments = default(ImmutableArray[TypeSymbol])
            let recoverProbeTypeArguments = func(method MethodInfo) ImmutableArray[TypeSymbol?] {
                if nilTreeProbeCall != ce || !method.IsGenericMethod {
                    return default(ImmutableArray[TypeSymbol?])
                }
                if symbolicProbeArguments.IsDefault {
                    let probeArgumentSymbols = [argTypes.Length]TypeSymbol
                    if offset == 1 {
                        probeArgumentSymbols[0] = receiverType ?? TypeSymbol.Error
                    }
                    for var i = 0; i < boundArgs.Length; i++ {
                        probeArgumentSymbols[i + offset] = if deferred.Contains(i) {
                            TypeSymbol.Error
                        } else {
                            boundArgs[i].Type
                        }
                    }
                    symbolicProbeArguments = ImmutableArray.Create(probeArgumentSymbols)
                }
                return MemberLookup.BuildSymbolicMethodTypeArgs(
                    method,
                    explicitTypeArgSymbols,
                    symbolicProbeArguments,
                    argumentNames: deferredArgumentNames
                )
            }
            let hasUntypedInput = deferredIndices.Any(
                idx ->
                OverloadResolver.GetLambdaArgumentSyntax(
                    OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                ) is {} lambda &&
                    lambda.Parameters.Any(parameter -> parameter.Type == nil)
            )
            let releasedProbe = if methods.Count == 1 &&
                HasNestedUntypedCallLambda(ce) ||
                !hasUntypedInput ||
                receiverType != nil &&
                Conversion.NeedsSymbolicNominalProof(receiverType) ||
                ce.Arguments.Count == deferredIndices.Count &&
                !methods.Any(
                    method -> method
                        .GetParameters()
                        .Any(
                            parameter -> ClrOverloadResolution.IsOptionalParameter(parameter) ||
                                ClrOverloadResolution.IsParamsArrayParameter(parameter)
                        )
                ) {
                ClrOverloadResolution.Result[MethodInfo].NoneApplicable()
            } else {
                ClrOverloadResolution.Resolve(
                    methods,
                    argTypes,
                    explicitTypeArgs,
                    $scope.References!!.MapClrTypeToReferences,
                    argumentNames: deferredArgumentNames,
                    symbolicArgumentConversionClassifier: symbolicArgumentClassifier,
                    anonymousFunctionArgumentCheck: (index int32) -> index >= offset &&
                        deferred.Contains(index - offset),
                    boundArgumentOffset: offset,
                    contextualCall: ce,
                    releasedOnly: true
                )
            }
            var useReleasedProbe = false
            if releasedProbe.Best is {} releasedMethod {
                let parameters = releasedMethod.GetParameters()
                useReleasedProbe = deferredIndices.All(
                    idx -> {
                        let slot = MapSourceArgumentToParameter(parameters, ce, idx, offset)
                        let lambda = OverloadResolver.GetLambdaArgumentSyntax(
                            OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                        )
                        if lambda == nil || slot < 0 || slot >= parameters.Length {
                            return false
                        }
                        let delegateType = StripTopLevelNullability(
                            if receiverType != nil {
                                MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, releasedMethod, slot)
                            } else {
                                ClrNullability.GetParameterTypeSymbol(parameters[slot])
                            }
                        )
                        return MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(delegateType, out var target) &&
                            target != nil &&
                            conversions.IsLambdaApplicableToTarget(lambda, target, delegateType)
                    }
                )
            }
            // Issue #6748: rank with every literal bound against each candidate before any candidate is dropped.
            if !useReleasedProbe &&
                methods.Count > 1 &&
                TryBindDeferredLambdasPerCandidate(
                    methods,
                    offset,
                    receiverType,
                    ce,
                    deferredIndices,
                    boundArgs,
                    collectedTargets,
                    argTypes,
                    explicitTypeArgs,
                    deferredArgumentNames,
                    recoverProbeTypeArguments,
                    symbolicArgumentClassifier
                ) {
                return
            }
            let resolution = if useReleasedProbe {
                releasedProbe
            } else {
                ClrOverloadResolution.Resolve(
                    methods,
                    argTypes,
                    explicitTypeArgs,
                    $scope.References!!.MapClrTypeToReferences,
                    argumentNames: deferredArgumentNames,
                    symbolicArgumentConversionClassifier: symbolicArgumentClassifier,
                    boundArgumentOffset: offset,
                    contextualProbe: true,
                    contextualCall: ce
                )
            }
            if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved ||
                resolution.Best is not{} probeMethod {
                continue
            }
            let parameters = probeMethod.GetParameters()
            // Read through the receiver- and type-argument-aware funnel so
            // explicit nullable method type arguments (e.g.
            // `Array.ConvertAll[Type, string?]`) preserve inner nullability
            // on nominal delegates like `Converter[Type, string?]`.
            let useMethodTypeAwareReader = receiverType != nil || !explicitTypeArgSymbols.IsDefaultOrEmpty
            let methodTypeArgs = if useMethodTypeAwareReader {
                let symbolicMethodTypeArgs = if explicitTypeArgSymbols.IsDefaultOrEmpty {
                    default(ImmutableArray[TypeSymbol?])
                } else {
                    ImmutableArray[TypeSymbol?].CastUp[TypeSymbol](explicitTypeArgSymbols)
                }
                MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(probeMethod, symbolicMethodTypeArgs)
            } else {
                default(ImmutableArray[TypeSymbol?])
            }
            if collectedTargets != nil {
                if probeMethod.IsGenericMethod {
                    let openProbe = if probeMethod.IsGenericMethodDefinition {
                        probeMethod
                    } else {
                        probeMethod.GetGenericMethodDefinition()
                    }
                    let probeMethodTypeArgs = if !explicitTypeArgSymbols.IsDefaultOrEmpty {
                        methodTypeArgs
                    } else {
                        let openParameters = openProbe.GetParameters()
                        let mappedSymbolicArgs = [openParameters.Length]TypeSymbol?
                        if offset == 1 && receiverType != nil && openParameters.Length > 0 {
                            mappedSymbolicArgs[0] = receiverType
                        }
                        for var srcIdx = 0; srcIdx < boundArgs.Length; srcIdx++ {
                            if deferred.Contains(srcIdx) {
                                continue
                            }
                            let paramIndex = MapSourceArgumentToParameter(openParameters, ce, srcIdx, offset)
                            if paramIndex >= 0 && paramIndex < openParameters.Length {
                                mappedSymbolicArgs[paramIndex] = boundArgs[srcIdx].Type
                            }
                        }
                        let inferredSym = MemberLookup.InferSymbolicMethodTypeArguments(
                            openProbe,
                            ImmutableArray.Create(mappedSymbolicArgs)
                        )
                        MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
                            probeMethod,
                            ImmutableArray.Create(inferredSym)
                        )
                    }
                    if !probeMethodTypeArgs.IsDefaultOrEmpty &&
                        !AreBoundClrMethodConstraintsSatisfied(
                            receiverType,
                            openProbe,
                            probeMethodTypeArgs.ToArray(),
                            probeMethodTypeArgs
                        ) {
                        continue
                    }
                }
                if offset == 1 && receiverType != nil {
                    if parameters.Length == 0 {
                        continue
                    }
                    let expectedReceiver = MemberLookup.GetClrMethodParameterTypeSymbol(
                        receiverType,
                        probeMethod,
                        0,
                        methodTypeArgs
                    )
                    if !IsNonDeferredClrReceiverApplicable(receiver, receiverType, parameters[0], expectedReceiver) {
                        continue
                    }
                }
                let resolveForwardedParamClrType((int32) -> Type?)? = if useMethodTypeAwareReader {
                    (paramIdx int32) -> {
                        let sym = MemberLookup.GetClrMethodParameterTypeSymbol(
                            receiverType ?? TypeSymbol.Error,
                            probeMethod,
                            paramIdx,
                            methodTypeArgs
                        )
                        let pointee = if sym is ByRefTypeSymbol byRef { byRef.PointeeType } else { sym }
                        return CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                            pointee.StripToBareShape(),
                            $scope.References
                        )
                    }
                } else {
                    nil
                }
                var nonDeferredOk = true
                for var srcIdx = 0; srcIdx < boundArgs.Length; srcIdx++ {
                    if deferred.Contains(srcIdx) {
                        continue
                    }
                    let paramIndex = MapSourceArgumentToParameter(parameters, ce, srcIdx, offset)
                    if paramIndex < 0 {
                        nonDeferredOk = false
                        break
                    }
                    if paramIndex >= parameters.Length {
                        if parameters.Length == 0 ||
                            !ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1]) {
                            nonDeferredOk = false
                            break
                        }
                        let paramsIndex = parameters.Length - 1
                        let expectedParams = if useMethodTypeAwareReader {
                            MemberLookup.GetClrMethodParameterTypeSymbol(
                                receiverType ?? TypeSymbol.Error,
                                probeMethod,
                                paramsIndex,
                                methodTypeArgs
                            )
                        } else {
                            ClrNullability.GetParameterTypeSymbol(parameters[paramsIndex])
                        }
                        if VariadicCarriers.GetElementType(expectedParams) is not{} paramsElem ||
                            !IsNonDeferredClrArgumentApplicable(
                                boundArgs[srcIdx],
                                parameters[paramsIndex],
                                paramsElem,
                                applyAllowNull: false,
                                allParameters: parameters,
                                call: ce,
                                allArguments: boundArgs,
                                argumentOffset: offset,
                                sourceIndex: srcIdx,
                                receiver: receiver,
                                resolveParameterClrType: resolveForwardedParamClrType
                            ) {
                            nonDeferredOk = false
                            break
                        }
                        continue
                    }
                    let expectedParam = if useMethodTypeAwareReader {
                        MemberLookup.GetClrMethodParameterTypeSymbol(
                            receiverType ?? TypeSymbol.Error,
                            probeMethod,
                            paramIndex,
                            methodTypeArgs
                        )
                    } else {
                        ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                    }
                    if !IsNonDeferredClrArgumentApplicable(
                        boundArgs[srcIdx],
                        parameters[paramIndex],
                        expectedParam,
                        allParameters: parameters,
                        call: ce,
                        allArguments: boundArgs,
                        argumentOffset: offset,
                        sourceIndex: srcIdx,
                        receiver: receiver,
                        resolveParameterClrType: resolveForwardedParamClrType
                    ) {
                        if ClrOverloadResolution.IsParamsArrayParameter(parameters[paramIndex]) &&
                            VariadicCarriers.GetElementType(expectedParam) is {} paramsElem &&
                            IsNonDeferredClrArgumentApplicable(
                                boundArgs[srcIdx],
                                parameters[paramIndex],
                                paramsElem,
                                applyAllowNull: false,
                                allParameters: parameters,
                                call: ce,
                                allArguments: boundArgs,
                                argumentOffset: offset,
                                sourceIndex: srcIdx,
                                receiver: receiver,
                                resolveParameterClrType: resolveForwardedParamClrType
                            ) {
                            continue
                        }
                        nonDeferredOk = false
                        break
                    }
                }
                if !nonDeferredOk {
                    continue
                }
            }
            let targets = Dictionary[int32, (FunctionType FunctionTypeSymbol, DelegateType TypeSymbol)]()
            var allMapped = true
            for idx in deferredIndices {
                let paramIndex = MapSourceArgumentToParameter(parameters, ce, idx, offset)
                if paramIndex < 0 || paramIndex >= parameters.Length {
                    allMapped = false
                    break
                }
                let parameterType = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                // The delegate slot's bare shape: a function literal is never
                // nil, so the slot's own top-level nullability does not apply.
                let parameterTypeSymbol = if useMethodTypeAwareReader {
                    MemberLookup.GetClrMethodParameterTypeSymbol(
                        receiverType ?? TypeSymbol.Error,
                        probeMethod,
                        paramIndex,
                        methodTypeArgs
                    )
                } else {
                    ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                }
                let delegateType = StripTopLevelNullability(parameterTypeSymbol)
                if parameterType.IsByRef ||
                    parameterType.ContainsGenericParameters ||
                    !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterTypeSymbol, out var fn) ||
                    fn == nil {
                    allMapped = false
                    break
                }
                targets[idx] = (fn, delegateType)
            }
            if !allMapped {
                continue
            }
            for idx in deferredIndices {
                let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                if OverloadResolver.GetLambdaArgumentSyntax(inner) is {} lambdaSyntax {
                    let target = targets[idx]
                    if collectedTargets != nil {
                        collectedTargets[idx] = (
                            target.FunctionType,
                            GetDelegateTargetRefKinds(target.DelegateType, target.FunctionType.Arity)
                        )
                        continue
                    }
                    let slotIndex = idx
                    boundArgs[idx] = BindLambdaWithCandidateTarget(
                        lambdaSyntax,
                        CollectProbeParameterLists(probe.Methods),
                        (parameters []ParameterInfo) -> MapSourceArgumentToParameter(parameters, ce, slotIndex, offset),
                        target.FunctionType,
                        false,
                        (literal BoundExpression) -> ConvertLiteralToNominalDelegate(
                            ce.Arguments[slotIndex],
                            literal,
                            target.DelegateType
                        ),
                        callArgumentCount: ce.Arguments.Count + offset
                    )
                }
            }
            return
        }
        // Follow-up to issue #891: the full-inference path above could not
        // map every deferred lambda — typically because the matching generic
        // method's lambda RETURN type is a method type parameter that is only
        // inferable from the lambda body (e.g.
        // Select<TSource,TResult>(IEnumerable<TSource>, Func<TSource,TResult>)).
        // Fall back to partial inference: infer the type parameters reachable
        // from the non-lambda arguments (so the lambda's *parameter* types close)
        // and bind each lambda against a target carrying only those parameter
        // types, leaving its return type to be inferred from the body.
        for probe in probes {
            if TryMapDeferredLambdaParameterTargets(
                probe.Methods,
                probe.ReceiverParameterOffset,
                receiverType,
                ce,
                explicitTypeArgs,
                explicitTypeArgSymbols,
                deferredIndices,
                boundArgs,
                out var partialTargets,
                requireNonDeferredApplicability: collectedTargets != nil,
                receiver: receiver
            ) {
                for idx in deferredIndices {
                    let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                    if OverloadResolver.GetLambdaArgumentSyntax(inner) is {} lambdaSyntax &&
                        partialTargets.TryGetValue(idx, out var target) {
                        if collectedTargets != nil {
                            collectedTargets[idx] = target
                            continue
                        }
                        boundArgs[idx] = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            target.FunctionType,
                            inferReturnTypeFromBody: true
                        )
                    }
                }
                return
            }
        }
        if collectedTargets == nil && deferredIndices.Count > 1 {
            BindImportedLambdaInputPhases(
                probes,
                receiverType,
                ce,
                explicitTypeArgSymbols,
                deferredIndices,
                boundArgs,
                receiver
            )
        }
    }

    private func BindImportedLambdaInputPhases(
        probes IReadOnlyList[MemberLookup.ImportedMethodProbe],
        receiverType TypeSymbol?,
        call CallExpressionSyntax,
        explicitTypeArguments ImmutableArray[TypeSymbol],
        indices List[int32],
        arguments []BoundExpression,
        receiver BoundExpression?
    ) {
        let pending = List[int32](indices)
        BindImportedLambdaInputPhasesCore(
            pending,
            (i int32) -> {
                let pendingSet = HashSet[int32](pending)
                for probe in probes {
                    if TryMapDeferredLambdaTargetsSymbolic(
                        probe.Methods,
                        probe.ReceiverParameterOffset,
                        receiverType,
                        call,
                        explicitTypeArguments,
                        pending,
                        arguments,
                        pendingSet,
                        out var targets,
                        out _,
                        requireNonDeferredApplicability: true,
                        receiver: receiver,
                        allowPartialInputs: true
                    ) &&
                        targets.TryGetValue(i, out var target) &&
                        OverloadResolver.GetLambdaArgumentSyntax(call.Arguments[i]) is {} lambda {
                        arguments[i] = lambdas.BindLambdaExpression(
                            lambda,
                            target.FunctionType,
                            inferReturnTypeFromBody: true
                        )
                        return true
                    }
                }
                return false
            }
        )
    }

    // Finish one literal before gathering input bounds for the remaining literals.
    private func BindImportedLambdaInputPhasesCore(pending List[int32], bind(int32) -> bool) {
        while pending.Count > 0 {
            var progress = false
            for var i = 0; i < pending.Count; i++ {
                if bind(pending[i]) {
                    pending.RemoveAt(i)
                    progress = true
                    break
                }
            }
            if !progress {
                return
            }
        }
    }

    /// Issue #6748: C# overload resolution for implicitly typed literals. (1) Each literal binds against the delegate
    /// of each candidate, and a candidate stays applicable only when every literal binds. (2) The applicable
    /// candidates' complete argument vectors are then ranked by the shared better-function comparison, where a
    /// literal's position compares by better conversion from expression (#6705). (3) A unique winner supplies each
    /// literal's target. When candidates tie and share each literal's parameter types, the literal binds once with
    /// those types and an inferred return so the final resolution reports the ambiguity.
    /// @param candidates The candidates whose arity fits the literals.
    /// @param offset The receiver parameter offset.
    /// @param receiverType The receiver type, or `nil`.
    /// @param ce The call.
    /// @param deferredIndices The source indices of the deferred literals.
    /// @param boundArgs The bound arguments; receives the bound literals.
    /// @param collectedTargets Receives the targets instead of binding, when set.
    /// @param argTypes The CLR argument types, `nil` at each literal.
    /// @param explicitTypeArgs The explicit method type arguments.
    /// @param argumentNames The argument names.
    /// @param recoverProbeTypeArguments Recovers the candidate's symbolic type arguments before reading lambda targets.
    /// @param symbolicArgumentClassifier The symbolic argument classifier for the other arguments.
    /// @returns `true` when every deferred literal has a target.
    private func TryBindDeferredLambdasPerCandidate(
        candidates IReadOnlyList[MethodInfo],
        offset int32,
        receiverType TypeSymbol?,
        ce CallExpressionSyntax,
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        collectedTargets Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]?,
        argTypes []Type?,
        explicitTypeArgs []?Type,
        argumentNames IReadOnlyList[string?]?,
        recoverProbeTypeArguments(MethodInfo) -> ImmutableArray[TypeSymbol?],
        symbolicArgumentClassifier(
            (int32, Type, ParameterInfo, ImmutableArray[TypeSymbol?]) -> ImplicitConversionKind?
        )?
    ) bool {
        let survivors = List[Dictionary[int32, (FunctionType FunctionTypeSymbol, DelegateType TypeSymbol)]]()
        let baseArgs = [argTypes.Length]TypeSymbol
        if offset == 1 {
            baseArgs[0] = receiverType ?? TypeSymbol.Error
        }
        for var i = 0; i < boundArgs.Length; i++ {
            baseArgs[i + offset] = boundArgs[i].Type
        }
        let Rank = func(methods List[MethodInfo], symbolicArgs []TypeSymbol, typeArgs []?Type) ClrOverloadResolution
            .Result[MethodInfo] {
            return ClrOverloadResolution.Resolve(
                methods,
                argTypes,
                typeArgs,
                $scope.References!!.MapClrTypeToReferences,
                argumentNames: argumentNames,
                symbolicArgTypes: symbolicArgs,
                symbolicArgumentConversionClassifier: symbolicArgumentClassifier,
                anonymousFunctionArgumentCheck: (index int32) -> index >= offset &&
                    deferredIndices.Contains(index - offset),
                boundArgumentOffset: offset,
                contextualProbe: true,
                contextualCall: ce
            )
        }
        let survivorShapes = List[MethodInfo]()
        // Issue #7311: a body probe consumes synthetic lambda numbers, and candidate order differs between reference
        // closures. So every candidate is shaped before any body binds, and every candidate is then probed before
        // this path is abandoned.
        let eligibleShapes = List[MethodInfo]()
        let eligibleTargets = List[Dictionary[int32, (FunctionType FunctionTypeSymbol, DelegateType TypeSymbol)]]()
        for method in candidates {
            // A generic candidate takes part once the other arguments (or explicit type arguments) close it. One
            // whose type arguments depend on the literal keeps the whole call on the inference path: leaving it out
            // could crown a candidate it beats (`M[T](Func[int32, T])` over `M(Func[int32, int64])`).
            var shape = method
            if method.IsGenericMethod {
                let closed = Rank(List[MethodInfo]{method}, baseArgs, explicitTypeArgs)
                if closed.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved ||
                    closed.Best is not{} closedMethod ||
                    closedMethod.ContainsGenericParameters {
                    return false
                }
                shape = closedMethod
            }
            let parameters = shape.GetParameters()
            let targets = Dictionary[int32, (FunctionType FunctionTypeSymbol, DelegateType TypeSymbol)]()
            for idx in deferredIndices {
                let paramIndex = MapSourceArgumentToParameter(parameters, ce, idx, offset)
                let lambda = OverloadResolver.GetLambdaArgumentSyntax(
                    OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                )
                if lambda == nil ||
                    paramIndex < 0 ||
                    paramIndex >= parameters.Length ||
                    parameters[paramIndex].ParameterType.IsByRef {
                    if targets.Count == 0 {
                        return false
                    }
                    break
                }
                var parameterType = if receiverType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, shape, paramIndex)
                } else {
                    ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                }
                if nilTreeProbeCall == ce &&
                    shape.IsGenericMethod &&
                    IsDirectNilLambda(lambda) &&
                    MemberLookup.TryGetExpressionTreeDelegateType(parameters[paramIndex].ParameterType, out _) &&
                    MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterType, out var naturalShape) &&
                    naturalShape != nil &&
                    naturalShape.ReturnType != TypeSymbol.Void {
                    let methodTypeArguments = recoverProbeTypeArguments(shape)
                    if !methodTypeArguments.IsDefaultOrEmpty &&
                        !methodTypeArguments.Any(
                            (argument TypeSymbol?) -> argument != nil &&
                                (
                                    TypeSymbol.ContainsTypeParameter(argument) ||
                                        Conversion.OneDimensionalArrayElement(argument) != nil
                                )
                        ) {
                        parameterType = MemberLookup.GetClrMethodParameterTypeSymbol(
                            receiverType ?? TypeSymbol.Error,
                            shape,
                            paramIndex,
                            methodTypeArguments
                        )
                        nilTreeProbeUsed = true
                    }
                }
                let delegateType = StripTopLevelNullability(parameterType)
                if method.IsGenericMethod &&
                    TypeSymbol.ContainsTypeParameter(delegateType) ||
                    !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(delegateType, out var target) ||
                    target == nil {
                    if targets.Count == 0 {
                        return false
                    }
                    break
                }
                targets[idx] = (target, delegateType)
            }
            eligibleShapes.Add(shape)
            eligibleTargets.Add(targets)
        }
        // A candidate with a literal that has no target abandons the path only if its earlier literals all apply.
        var abandon = false
        for var c = 0; c < eligibleShapes.Count; c++ {
            let targets = eligibleTargets[c]
            if deferredIndices
                .Take(targets.Count)
                .All(
                    (idx int32) -> conversions.IsLambdaApplicableToTarget(
                        OverloadResolver.GetLambdaArgumentSyntax(
                            OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                        )!!,
                        targets[idx].FunctionType,
                        targets[idx].DelegateType
                    )
                ) {
                if targets.Count < deferredIndices.Count {
                    abandon = true
                } else {
                    survivors.Add(targets)
                    survivorShapes.Add(eligibleShapes[c])
                }
            }
        }
        if abandon {
            return false
        }
        if survivors.Count == 0 {
            return false
        }
        let SharesParameters = func(a int32, b int32, idx int32) bool {
            let left = survivors[a][idx]
            let right = survivors[b][idx]
            if left.FunctionType.Arity != right.FunctionType.Arity ||
                !RefCapabilities.DeclarationSlotRefKindsCompatible(
                    GetDelegateTargetRefKinds(left.DelegateType, left.FunctionType.Arity),
                    GetDelegateTargetRefKinds(right.DelegateType, right.FunctionType.Arity)
                ) {
                return false
            }
            for var i = 0; i < left.FunctionType.Arity; i++ {
                if !DeclarationBinder.TypeSignaturesEquivalent(
                    left.FunctionType.ParameterTypes[i],
                    right.FunctionType.ParameterTypes[i]
                ) {
                    return false
                }
            }
            return true
        }
        var winner = 0
        if survivors.Count > 1 {
            // The other arguments decide applicability; better conversion from a literal is then pairwise
            // (C# §12.6.4.5), so each pair ranks with the function type the literal infers from the parameters
            // that pair shares, and the winner must beat every other applicable candidate.
            let applicable = List[int32]()
            for var c = 0; c < survivors.Count; c++ {
                if Rank(List[MethodInfo]{survivorShapes[c]}, baseArgs, nil).Outcome ==
                ClrOverloadResolution.ResolutionOutcome.Resolved {
                    applicable.Add(c)
                }
            }
            if applicable.Count == 0 {
                return false
            }
            winner = -1
            for w in applicable {
                var beatsAll = true
                for o in applicable {
                    if o == w {
                        continue
                    }
                    let pairArgs = cast[[]TypeSymbol](baseArgs.Clone())
                    for idx in deferredIndices {
                        if !SharesParameters(w, o, idx) {
                            continue
                        }
                        if conversions.InferLambdaFunctionType(
                            OverloadResolver.GetLambdaArgumentSyntax(
                                OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                            )!!,
                            survivors[w][idx].FunctionType.ParameterTypes
                        ) is {} inferred {
                            pairArgs[idx + offset] = inferred
                        }
                    }
                    // Rank on the closed shapes that passed applicability, so the pair is not inferred again.
                    let pair = Rank(List[MethodInfo]{survivorShapes[w], survivorShapes[o]}, pairArgs, nil)
                    if pair.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved ||
                        pair.Best is not{} best ||
                        !object.Equals(best, survivorShapes[w]) {
                        beatsAll = false
                        break
                    }
                }
                if beatsAll {
                    winner = w
                    break
                }
            }
            if winner < 0 && collectedTargets == nil {
                // The literals have no single target, so report the tie here (CS0121) and leave error
                // placeholders that suppress the terminal no-match diagnostic.
                Diagnostics.ReportAmbiguousOverload(
                    ce.Location,
                    ce.Identifier.ValueText,
                    applicable.Count,
                    applicable.Select((c int32) -> ClrOverloadResolution.FormatMethodSignature(survivorShapes[c]))
                )
                for idx in deferredIndices {
                    boundArgs[idx] = BoundErrorExpression(nil)
                }
                return true
            }
        }
        for idx in deferredIndices {
            let lambdaSyntax = OverloadResolver.GetLambdaArgumentSyntax(
                OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
            )!!
            let slotIndex = idx
            if winner >= 0 {
                let target = survivors[winner][idx]
                let refKinds = GetDelegateTargetRefKinds(target.DelegateType, target.FunctionType.Arity)
                if collectedTargets != nil {
                    collectedTargets[idx] = (target.FunctionType, refKinds)
                    continue
                }
                boundArgs[idx] = BindLambdaWithCandidateTarget(
                    lambdaSyntax,
                    CollectProbeParameterLists(List[MethodInfo]{survivorShapes[winner]}),
                    (parameters []ParameterInfo) -> MapSourceArgumentToParameter(parameters, ce, slotIndex, offset),
                    target.FunctionType,
                    false,
                    (literal BoundExpression) -> ConvertLiteralToNominalDelegate(
                        ce.Arguments[slotIndex],
                        literal,
                        target.DelegateType
                    )
                )
                continue
            }
            // A tie while only collecting targets: offer the parameter types every candidate shares.
            for var c = 1; c < survivors.Count; c++ {
                if !SharesParameters(0, c, idx) {
                    return false
                }
            }
            let shared = survivors[0][idx].FunctionType
            collectedTargets!![idx] = (
                FunctionTypeSymbol.Get(shared.ParameterTypes, default(ImmutableArray[bool]), TypeSymbol.Object),
                GetDelegateTargetRefKinds(survivors[0][idx].DelegateType, shared.Arity)
            )
        }
        return true
    }

    private func TryMapDeferredLambdaParameterTargets(
        methods IReadOnlyList[MethodInfo],
        offset int32,
        receiverType TypeSymbol?,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        @NotNullWhen(true) out targets Dictionary[
            int32,
            (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])
        ]?,
        requireNonDeferredApplicability bool = false,
        receiver BoundExpression? = nil
    ) bool {
        targets = nil
        let hasExplicitTypeArgs = (explicitTypeArgs != nil && explicitTypeArgs.Length > 0) ||
            !explicitTypeArgSymbols.IsDefaultOrEmpty
        // During diagnostic recovery, explicit method type arguments already close every
        // generic parameter of the candidate; partial inference must never ignore them to
        // infer conflicting bounds. Ordinary binding still needs partial inference when
        // multiple explicit-type-arg overloads share a lambda input type (e.g.
        // `Map[int32](1, s -> s.Length)`).
        if requireNonDeferredApplicability && hasExplicitTypeArgs {
            return false
        }
        let deferred = HashSet[int32](deferredIndices)
        var receiverClr Type? = nil
        if offset == 1 {
            if !CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                receiverType,
                $scope.References,
                out var receiverClrType,
                allowSymbolicErasure: true
            ) {
                return false
            }
            // Issue #3551: see the full-inference path above — use the reified
            // closed shape so a nullable tuple element survives into the
            // deferred lambda's inferred parameter type.
            receiverClr = ReifiedReceiverClrType(receiverType) ??
                GetEffectiveArgumentClrType(receiverType!!) ??
                receiverClrType
        }
        let sourceArgClrTypes = [boundArgs.Length]Type?
        for var i = 0; i < boundArgs.Length; i++ {
            if deferred.Contains(i) {
                continue
            }
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(boundArgs[i].Type)
            if t == nil && boundArgs[i].Type != TypeSymbol.Null {
                return false
            }
            sourceArgClrTypes[i] = t
        }
        let arityBySourceIndex = Dictionary[int32, int32](deferredIndices.Count)
        for idx in deferredIndices {
            let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
            if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambda {
                return false
            }
            arityBySourceIndex[idx] = lambda.Parameters.Count
        }
        let projectedReceiver = if receiverType != nil {
            MemberLookup.GetProjectionReceiverImportedType(receiverType)
        } else {
            default(ImportedTypeSymbol?)
        }
        let receiverOpenDefinition Type? = projectedReceiver?.OpenDefinition
        let receiverTypeArguments = projectedReceiver?.TypeArguments ?? ImmutableArray[TypeSymbol].Empty
        var agreed Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]? = nil
        for method in methods {
            if method == nil || (!method.IsGenericMethodDefinition && !method.IsGenericMethod) {
                continue
            }
            var openMethod MethodInfo
            var parameters []ParameterInfo
            try {
                openMethod = if method.IsGenericMethodDefinition { method } else { method.GetGenericMethodDefinition() }
                if !openMethod.IsGenericMethodDefinition {
                    continue
                }
                parameters = openMethod.GetParameters()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
            let hasParams = parameters.Length > 0 &&
                ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1])
            let paramsIndex = parameters.Length - 1
            if !hasParams && parameters.Length < boundArgs.Length + offset {
                continue
            }
            // Map source arguments (including reordered named arguments and expanded params) into
            // this candidate's parameter order and reject candidates with omitted required parameters.
            let candidateArgTypes = [parameters.Length]Type?
            let mappedSymbolicArgs = [parameters.Length]TypeSymbol?
            let supplied = [parameters.Length]bool
            let sourceIndexByParam = [parameters.Length]int32
            var expandedParamsSourceIndices List[int32]? = nil
            var isExpandedParams = false
            for var p = 0; p < sourceIndexByParam.Length; p++ {
                sourceIndexByParam[p] = -1
            }
            if offset == 1 {
                candidateArgTypes[0] = receiverClr
                mappedSymbolicArgs[0] = receiverType
                supplied[0] = true
            }
            var mappingValid = true
            for var sourceIndex = 0; sourceIndex < boundArgs.Length; sourceIndex++ {
                let paramIndex = MapSourceArgumentToParameter(parameters, ce, sourceIndex, offset)
                if paramIndex >= parameters.Length && hasParams {
                    isExpandedParams = true
                    if !deferred.Contains(sourceIndex) {
                        expandedParamsSourceIndices ??= List[int32]()
                        expandedParamsSourceIndices.Add(sourceIndex)
                    }
                    supplied[paramsIndex] = true
                    continue
                }
                if paramIndex < 0 || paramIndex >= parameters.Length || supplied[paramIndex] {
                    mappingValid = false
                    break
                }
                supplied[paramIndex] = true
                sourceIndexByParam[paramIndex] = sourceIndex
                if !deferred.Contains(sourceIndex) {
                    candidateArgTypes[paramIndex] = sourceArgClrTypes[sourceIndex]
                    mappedSymbolicArgs[paramIndex] = boundArgs[sourceIndex]?.Type
                } else if hasParams && paramIndex == paramsIndex {
                    isExpandedParams = true
                }
            }
            if !mappingValid {
                continue
            }
            for var p = 0; p < parameters.Length; p++ {
                if !supplied[p] &&
                    !parameters[p].IsOptional &&
                    !ClrOverloadResolution.IsParamsArrayParameter(parameters[p]) {
                    mappingValid = false
                    break
                }
            }
            if !mappingValid {
                continue
            }
            let lambdaParamIndices = List[int32](deferredIndices.Count)
            let lambdaSourceIndices = List[int32](deferredIndices.Count)
            let arities = List[int32](deferredIndices.Count)
            for idx in deferredIndices {
                var paramIndex = MapSourceArgumentToParameter(parameters, ce, idx, offset)
                if paramIndex >= parameters.Length && hasParams {
                    paramIndex = paramsIndex
                }
                if paramIndex < 0 || paramIndex >= parameters.Length {
                    mappingValid = false
                    break
                }
                lambdaParamIndices.Add(paramIndex)
                lambdaSourceIndices.Add(idx)
                arities.Add(arityBySourceIndex[idx])
            }
            if !mappingValid {
                continue
            }
            let requiresExpandedParams = isExpandedParams || (hasParams && !supplied[paramsIndex])
            for var form = 0; form < (if hasParams { 2 } else { 1 }); form++ {
                isExpandedParams = form == 1
                if requiresExpandedParams && !isExpandedParams {
                    continue
                }
                var expandedParamsArgTypes List[Type]? = nil
                var symbolicArgsForInference ImmutableArray[TypeSymbol?]
                let BuildInferenceArgs = func() {
                    if isExpandedParams && hasParams {
                        let expandedList = List[Type]()
                        let firstParamsSrc = sourceIndexByParam[paramsIndex]
                        let hasFirstNonDeferred = firstParamsSrc >= 0 && !deferred.Contains(firstParamsSrc)
                        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](
                            paramsIndex +
                                (if hasFirstNonDeferred { 1 } else { 0 }) +
                                (expandedParamsSourceIndices?.Count ?? 0)
                        )
                        for var i = 0; i < paramsIndex; i++ {
                            symBuilder.Add(mappedSymbolicArgs[i])
                        }
                        if hasFirstNonDeferred {
                            if sourceArgClrTypes[firstParamsSrc] is {} firstClr {
                                expandedList.Add(firstClr)
                            }
                            symBuilder.Add(boundArgs[firstParamsSrc]?.Type)
                        }
                        if expandedParamsSourceIndices != nil {
                            for extraSrcIdx in expandedParamsSourceIndices {
                                if sourceArgClrTypes[extraSrcIdx] is {} extraClr {
                                    expandedList.Add(extraClr)
                                }
                                symBuilder.Add(boundArgs[extraSrcIdx]?.Type)
                            }
                        }
                        expandedParamsArgTypes = expandedList
                        symbolicArgsForInference = symBuilder.MoveToImmutable()
                    } else {
                        expandedParamsArgTypes = nil
                        symbolicArgsForInference = ImmutableArray.Create(mappedSymbolicArgs)
                    }
                }
                BuildInferenceArgs()
                var preSymbolicInferred = if !explicitTypeArgSymbols.IsDefaultOrEmpty {
                    ImmutableArray[TypeSymbol?].CastUp[TypeSymbol](explicitTypeArgSymbols)
                } else {
                    ImmutableArray.Create(
                        MemberLookup.InferSymbolicMethodTypeArguments(
                            openMethod,
                            symbolicArgsForInference,
                            isExpanded: isExpandedParams
                        )
                    )
                }
                var inferredOk = ClrOverloadResolution.TryInferDeferredLambdaParameterTypes(
                    openMethod,
                    candidateArgTypes,
                    lambdaParamIndices,
                    arities,
                    out var closed,
                    out var inferredBounds,
                    symbolicMethodTypeArguments: preSymbolicInferred,
                    explicitMethodTypeArguments: explicitTypeArgs,
                    expandedParamsArgTypes: expandedParamsArgTypes
                )
                if !inferredOk || closed == nil {
                    continue
                }
                // Project delegate parameters through canonical ADR-0193 declaration-aware readers
                // so `T!`/`T?` metadata is preserved rather than stripped via nullability-free fallback.
                var openMethodForNullability = openMethod
                var openParamsForNullability = parameters
                var ownerOpenDefForNullability Type? = nil
                var ownerTypeArgsForNullability = ImmutableArray[TypeSymbol].Empty
                if offset == 0 && receiverOpenDefinition != nil {
                    try {
                        if TryResolveOpenMethodByToken(
                            receiverOpenDefinition,
                            method,
                            if method.IsStatic { BindingFlags.Static } else { BindingFlags.Instance },
                            out var resolvedOpen
                        ) {
                            openMethodForNullability = resolvedOpen
                            openParamsForNullability = resolvedOpen.GetParameters()
                            ownerOpenDefForNullability = receiverOpenDefinition
                            ownerTypeArgsForNullability = receiverTypeArguments
                        }
                    } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                        /* Continue without the open method when its token cannot be resolved. */
                    }
                }
                let openGenericArgs = openMethodForNullability.GetGenericArguments()
                let combinedSymbolic = [openGenericArgs.Length]TypeSymbol?
                if !explicitTypeArgSymbols.IsDefaultOrEmpty {
                    if explicitTypeArgSymbols.Length != openGenericArgs.Length {
                        continue
                    }
                    for var g = 0; g < openGenericArgs.Length; g++ {
                        combinedSymbolic[g] = explicitTypeArgSymbols[g]
                    }
                } else {
                    let symbolicInferred = if object.ReferenceEquals(openMethodForNullability, openMethod) &&
                        !preSymbolicInferred.IsDefault {
                        preSymbolicInferred
                    } else {
                        ImmutableArray.Create(
                            MemberLookup.InferSymbolicMethodTypeArguments(
                                openMethodForNullability,
                                symbolicArgsForInference,
                                isExpanded: isExpandedParams
                            )
                        )
                    }
                    for var g = 0; g < openGenericArgs.Length; g++ {
                        if g < symbolicInferred.Length &&
                            symbolicInferred[g] is {} inferredSym &&
                            !MemberLookup.IsSymbolicInferenceConflict(inferredSym) &&
                            !ConversionMetadataHelpers.ContainsOpenGenericParameters(inferredSym) {
                            combinedSymbolic[g] = inferredSym
                        } else if inferredBounds != nil &&
                            inferredBounds.TryGetValue(openGenericArgs[g], out var boundClr) {
                            combinedSymbolic[g] = TypeSymbol.FromClrTypeWithoutNullability(
                                boundClr,
                                NullabilityFreeReason.CompilerProduced
                            )
                        }
                    }
                }
                let symbolicMethodTypeArgs = ImmutableArray.Create(combinedSymbolic)
                if requireNonDeferredApplicability {
                    if !AreUnresolvedMethodTypeParametersInferableFromDeferredLambdas(
                        openMethodForNullability,
                        combinedSymbolic,
                        openParamsForNullability,
                        ce,
                        offset,
                        deferredIndices
                    ) ||
                        !AreBoundClrMethodConstraintsSatisfied(
                            receiverType,
                            openMethodForNullability,
                            combinedSymbolic,
                            symbolicMethodTypeArgs
                        ) {
                        continue
                    }
                }
                if requireNonDeferredApplicability || hasExplicitTypeArgs || isExpandedParams || hasParams {
                    let resolveForwardedParamClrType = (paramIdx int32) -> {
                        if !AllMethodTypeParametersResolved(
                            openParamsForNullability[paramIdx].ParameterType,
                            openMethodForNullability,
                            combinedSymbolic
                        ) {
                            return default(Type?)
                        }
                        return CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                            MemberLookup
                                .GetClrOpenParameterPointeeTypeSymbol(
                                    openParamsForNullability[paramIdx],
                                    ownerOpenDefForNullability,
                                    ownerTypeArgsForNullability,
                                    openMethodForNullability,
                                    symbolicMethodTypeArgs
                                )
                                .StripToBareShape(),
                            $scope.References
                        )
                    }
                    var nonDeferredOk = true
                    for var p = 0; p < openParamsForNullability.Length; p++ {
                        if !supplied[p] {
                            continue
                        }
                        let srcIdx = sourceIndexByParam[p]
                        let isExpandedParamsSlot = hasParams && p == paramsIndex && isExpandedParams
                        if srcIdx >= 0 && deferred.Contains(srcIdx) && !isExpandedParamsSlot {
                            continue
                        }
                        if !AllMethodTypeParametersResolved(
                            openParamsForNullability[p].ParameterType,
                            openMethodForNullability,
                            combinedSymbolic
                        ) {
                            continue
                        }
                        let expectedParam = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                            openParamsForNullability[p],
                            ownerOpenDefForNullability,
                            ownerTypeArgsForNullability,
                            openMethodForNullability,
                            symbolicMethodTypeArgs
                        )
                        if srcIdx < 0 && !isExpandedParamsSlot {
                            if receiverType == nil ||
                                !IsNonDeferredClrReceiverApplicable(
                                    receiver,
                                    receiverType,
                                    openParamsForNullability[p],
                                    expectedParam
                                ) {
                                nonDeferredOk = false
                                break
                            }
                        } else if isExpandedParamsSlot {
                            if VariadicCarriers.GetElementType(expectedParam) is not{} paramsElem {
                                nonDeferredOk = false
                                break
                            }
                            if srcIdx >= 0 &&
                                !deferred.Contains(srcIdx) &&
                                !IsNonDeferredClrArgumentApplicable(
                                    boundArgs[srcIdx],
                                    openParamsForNullability[p],
                                    paramsElem,
                                    applyAllowNull: false,
                                    allParameters: openParamsForNullability,
                                    call: ce,
                                    allArguments: boundArgs,
                                    argumentOffset: offset,
                                    sourceIndex: srcIdx,
                                    receiver: receiver,
                                    resolveParameterClrType: resolveForwardedParamClrType,
                                    allowOpenDeferredLambdaPlaceholder: !requireNonDeferredApplicability
                                ) {
                                nonDeferredOk = false
                                break
                            }
                            if expandedParamsSourceIndices != nil {
                                for extraSrcIdx in expandedParamsSourceIndices {
                                    if !IsNonDeferredClrArgumentApplicable(
                                        boundArgs[extraSrcIdx],
                                        openParamsForNullability[p],
                                        paramsElem,
                                        applyAllowNull: false,
                                        allParameters: openParamsForNullability,
                                        call: ce,
                                        allArguments: boundArgs,
                                        argumentOffset: offset,
                                        sourceIndex: extraSrcIdx,
                                        receiver: receiver,
                                        resolveParameterClrType: resolveForwardedParamClrType,
                                        allowOpenDeferredLambdaPlaceholder: !requireNonDeferredApplicability
                                    ) {
                                        nonDeferredOk = false
                                        break
                                    }
                                }
                            }
                            if !nonDeferredOk {
                                break
                            }
                        } else if !IsNonDeferredClrArgumentApplicable(
                            boundArgs[srcIdx],
                            openParamsForNullability[p],
                            expectedParam,
                            allParameters: openParamsForNullability,
                            call: ce,
                            allArguments: boundArgs,
                            argumentOffset: offset,
                            sourceIndex: srcIdx,
                            receiver: receiver,
                            resolveParameterClrType: resolveForwardedParamClrType,
                            allowOpenDeferredLambdaPlaceholder: !requireNonDeferredApplicability
                        ) {
                            nonDeferredOk = false
                            break
                        }
                    }
                    if !nonDeferredOk {
                        continue
                    }
                }
                let candidateTargets = Dictionary[
                    int32,
                    (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])
                ](lambdaParamIndices.Count)
                var candidateUsable = true
                for var k = 0; k < lambdaParamIndices.Count; k++ {
                    let paramIndex = lambdaParamIndices[k]
                    let sourceIndex = lambdaSourceIndices[k]
                    if paramIndex < 0 ||
                        paramIndex >= openParamsForNullability.Length ||
                        !closed.TryGetValue(paramIndex, out var closedParamTypes) {
                        candidateUsable = false
                        break
                    }
                    var paramTypeSymbol = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                        openParamsForNullability[paramIndex],
                        ownerOpenDefForNullability,
                        ownerTypeArgsForNullability,
                        openMethodForNullability,
                        symbolicMethodTypeArgs
                    )
                    if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramTypeSymbol, out var mergedFn) ||
                        mergedFn == nil {
                        if ClrOverloadResolution.IsParamsArrayParameter(openParamsForNullability[paramIndex]) {
                            paramTypeSymbol = VariadicCarriers.GetElementType(paramTypeSymbol)
                            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramTypeSymbol, out mergedFn) {
                                mergedFn = nil
                            }
                        } else {
                            mergedFn = nil
                        }
                    }
                    if mergedFn == nil || mergedFn.ParameterTypes.Length != closedParamTypes.Length {
                        candidateUsable = false
                        break
                    }
                    for pType in mergedFn.ParameterTypes {
                        if pType == TypeSymbol.Error || ConversionMetadataHelpers.ContainsOpenGenericParameters(pType) {
                            candidateUsable = false
                            break
                        }
                    }
                    if !candidateUsable {
                        break
                    }
                    let targetFn = FunctionTypeSymbol.Get(
                        mergedFn.ParameterTypes,
                        default(ImmutableArray[bool]),
                        TypeSymbol.Object
                    )
                    candidateTargets[sourceIndex] = (
                        targetFn,
                        GetDelegateTargetRefKinds(paramTypeSymbol, mergedFn.ParameterTypes.Length)
                    )
                }
                if !candidateUsable || candidateTargets.Count != deferredIndices.Count {
                    continue
                }
                if agreed == nil {
                    agreed = candidateTargets
                } else if !PartialLambdaTargetsAgree(
                    agreed,
                    candidateTargets,
                    compareRefKinds: requireNonDeferredApplicability
                ) {
                    return false
                }
                break
            }
        }
        if agreed == nil {
            return false
        }
        targets = agreed
        return true
    }

    private func PartialLambdaTargetsAgree(
        a Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])],
        b Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])],
        compareRefKinds bool
    ) bool {
        if a.Count != b.Count {
            return false
        }
        for kv in a {
            if !b.TryGetValue(kv.Key, out var other) ||
                kv.Value.FunctionType.ParameterTypes.Length != other.FunctionType.ParameterTypes.Length ||
                (
                    compareRefKinds &&
                        !RefCapabilities.DeclarationSlotRefKindsCompatible(kv.Value.RefKinds, other.RefKinds)
                ) {
                return false
            }
            for var i = 0; i < kv.Value.FunctionType.ParameterTypes.Length; i++ {
                if !DeclarationBinder.TypeSignaturesEquivalent(
                    kv.Value.FunctionType.ParameterTypes[i],
                    other.FunctionType.ParameterTypes[i]
                ) {
                    return false
                }
            }
        }
        return true
    }

    /// Issue #903 / #2673: symbol-based deferred arrow-lambda target inference. The
    /// CLR-driven (cref:ResolveDeferredArrowLambdaArguments) paths infer
    /// the lambda's parameter type from the receiver's <em>CLR</em> type, which
    /// for a same-compilation generic element type (e.g. `List[Check]`
    /// where `Check` is being compiled) is erased to `List<object>`
    /// — so the lambda parameter would bind as `object` and member access
    /// in the body fails. This routine instead recovers the element type
    /// symbolically: it unifies the receiver/argument (cref:TypeSymbol)s
    /// against each candidate generic method's open parameters (reusing
    /// (cref:MemberLookup.InferSymbolicMethodTypeArguments)), then maps
    /// each deferred lambda's delegate <em>parameter</em> types through those
    /// inferred symbolic arguments (reusing
    /// (cref:MemberLookup.MapOpenClrTypeToSymbolic(Type, Type, ImmutableArray{TypeSymbol}, MethodInfo,
    /// ImmutableArray{TypeSymbol}))).
    /// A per-slot target carrying both the exact mapped delegate identity and
    /// its (cref:FunctionTypeSymbol) shape is produced. Non-generic
    /// methods on constructed generic receivers are recovered from the open
    /// declaring type too, including delegates whose only symbolic slot is
    /// their return type. Candidates must agree on both identity and shape.
    ///
    /// Issue #2345: also recovers the delegate's <em>return</em> shape when it
    /// is fully closed by the same unification (including the common case of a
    /// `void`-returning `Action`-shaped delegate). When recovered,
    /// the corresponding slot in [`exactReturnIndices`](paramref) is
    /// marked so callers bind that lambda against the real target (not
    /// `inferReturnTypeFromBody`) — this is what lets a block-bodied
    /// lambda whose trailing statement calls a fluent/self-returning method
    /// correctly discard that value instead of being mis-inferred as a
    /// value-returning `Func` (see `InferLambdaReturnType`'s issue
    /// #889 void-discard rule). When the return type still contains an
    /// unresolved method type parameter, the slot keeps the previous
    /// placeholder behavior (return type inferred from the lambda body).
    private func TryMapDeferredLambdaTargetsSymbolic(
        methods IReadOnlyList[MethodInfo],
        offset int32,
        receiverType TypeSymbol?,
        ce CallExpressionSyntax,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        deferred HashSet[int32],
        @NotNullWhen(true) out targets Dictionary[int32, (DelegateType TypeSymbol, FunctionType FunctionTypeSymbol)]?,
        out exactReturnIndices HashSet[int32],
        requireNonDeferredApplicability bool = false,
        receiver BoundExpression? = nil,
        allowPartialInputs bool = false
    ) bool {
        exactReturnIndices = HashSet[int32]()
        targets = nil
        // Symbolic recovery is anchored on the candidate's symbolic argument
        // vector: the receiver's symbolic TypeArguments for instance/extension
        // calls, or — for a static call (issue #932:
        // `Assert.DoesNotContain(items, i -> ...)`) — the same-compilation user
        // type carried by a non-deferred argument such as `items : List[Item]`.
        // An extension probe (offset == 1) places the receiver in slot 0, so it
        // genuinely needs a receiver; a static/instance probe (offset == 0) does
        // not. The success gate below ensures this path only pre-empts the CLR
        // path when the recovered shape contains symbolic information that
        // reflection cannot faithfully represent.
        if offset == 1 && receiverType == nil {
            return false
        }
        // Build the symbolic argument vector as the candidate method sees it:
        // for an extension probe (offset == 1) the receiver is slot 0 ("this"),
        // followed by the user arguments. Deferred lambda slots are left null so
        // unification skips them.
        let symbolicArgs = [boundArgs.Length + offset]TypeSymbol?
        if offset == 1 {
            // receiverType: non-null per the `offset == 1 && receiverType ==
            // null` early return above.
            symbolicArgs[0] = receiverType!!
        }
        for var i = 0; i < boundArgs.Length; i++ {
            symbolicArgs[i + offset] = if deferred.Contains(i) { default(TypeSymbol?) } else { boundArgs[i]?.Type }
        }
        let projectedReceiver = if receiverType != nil {
            MemberLookup.GetProjectionReceiverImportedType(receiverType)
        } else {
            default(ImportedTypeSymbol?)
        }
        let receiverOpenDefinition Type? = projectedReceiver?.OpenDefinition
        let receiverTypeArguments = projectedReceiver?.TypeArguments ?? ImmutableArray[TypeSymbol].Empty
        // Record the expected delegate arity for each deferred lambda slot.
        let arityByIndex = Dictionary[int32, int32]()
        for idx in deferredIndices {
            let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
            if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambda {
                return false
            }
            arityByIndex[idx] = lambda.Parameters.Count
        }
        var agreed Dictionary[int32, (DelegateType TypeSymbol, ParameterTypes ImmutableArray[TypeSymbol])]? = nil
        var agreedReturnTypes Dictionary[int32, TypeSymbol]? = nil
        var anySymbolicType = false
        for method in methods {
            if method == nil {
                continue
            }
            var openMethod MethodInfo
            var openParameters []ParameterInfo
            // Issue #3659: the candidate as reflected off the receiver's own
            // (erased) closed CLR type — its parameter types are already in the
            // receiver's erasure domain, which is what the rebound lambda's
            // argument type must land in.
            var closedParameters []ParameterInfo
            try {
                closedParameters = method.GetParameters()
                if receiverOpenDefinition != nil &&
                    TryResolveOpenMethodByToken(
                        receiverOpenDefinition,
                        method,
                        if method.IsStatic { BindingFlags.Static } else { BindingFlags.Instance },
                        out var resolvedOpenMethod
                    ) {
                    openMethod = resolvedOpenMethod
                } else if method.IsGenericMethod {
                    openMethod = if method.IsGenericMethodDefinition {
                        method
                    } else {
                        method.GetGenericMethodDefinition()
                    }
                } else if allowPartialInputs {
                    openMethod = method
                } else {
                    continue
                }
                openParameters = openMethod.GetParameters()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
            if openParameters.Length < symbolicArgs.Length {
                continue
            }
            if !explicitTypeArgSymbols.IsDefaultOrEmpty {
                if !openMethod.IsGenericMethodDefinition ||
                    openMethod.GetGenericArguments().Length != explicitTypeArgSymbols.Length {
                    continue
                }
            }
            let mappedSymbolicArgs = [openParameters.Length]TypeSymbol?
            let supplied = [openParameters.Length]bool
            let sourceIndexByParam = [openParameters.Length]int32
            for var p = 0; p < sourceIndexByParam.Length; p++ {
                sourceIndexByParam[p] = -1
            }
            if offset == 1 {
                // receiverType: non-null per the `offset == 1 && receiverType ==
                // null` early return above.
                mappedSymbolicArgs[0] = receiverType!!
                supplied[0] = true
            }
            var mappingValid = true
            for var sourceIndex = 0; sourceIndex < boundArgs.Length; sourceIndex++ {
                let parameterIndex = MapSourceArgumentToParameter(openParameters, ce, sourceIndex, offset)
                if parameterIndex < 0 || parameterIndex >= mappedSymbolicArgs.Length || supplied[parameterIndex] {
                    mappingValid = false
                    break
                }
                supplied[parameterIndex] = true
                sourceIndexByParam[parameterIndex] = sourceIndex
                mappedSymbolicArgs[parameterIndex] = if deferred.Contains(sourceIndex) {
                    default(TypeSymbol?)
                } else {
                    boundArgs[sourceIndex]?.Type
                }
            }
            if !mappingValid {
                continue
            }
            if requireNonDeferredApplicability {
                for var p = 0; p < openParameters.Length; p++ {
                    if !supplied[p] &&
                        !openParameters[p].IsOptional &&
                        !ClrOverloadResolution.IsParamsArrayParameter(openParameters[p]) {
                        mappingValid = false
                        break
                    }
                }
                if !mappingValid {
                    continue
                }
            }
            let inferred = if !explicitTypeArgSymbols.IsDefaultOrEmpty {
                explicitTypeArgSymbols.Select((s TypeSymbol) -> cast[TypeSymbol?](s)).ToArray()
            } else {
                MemberLookup.InferSymbolicMethodTypeArguments(openMethod, ImmutableArray.Create(mappedSymbolicArgs))
            }
            let methodTypeArgs = ImmutableArray.Create(inferred)
            if requireNonDeferredApplicability {
                if !AreUnresolvedMethodTypeParametersInferableFromDeferredLambdas(
                    openMethod,
                    inferred,
                    openParameters,
                    ce,
                    offset,
                    deferredIndices
                ) ||
                    !AreBoundClrMethodConstraintsSatisfied(receiverType, openMethod, inferred, methodTypeArgs) {
                    continue
                }
                var nonDeferredOk = true
                for var p = 0; p < openParameters.Length; p++ {
                    if !supplied[p] {
                        continue
                    }
                    let srcIdx = sourceIndexByParam[p]
                    if srcIdx >= 0 &&
                        (
                            deferred.Contains(srcIdx) ||
                                (allowPartialInputs && ExpressionBinder.IsAnonymousFunctionArgument(boundArgs[srcIdx]))
                        ) {
                        continue
                    }
                    if !AllMethodTypeParametersResolved(openParameters[p].ParameterType, openMethod, inferred) {
                        continue
                    }
                    let expectedParam = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                        openParameters[p],
                        receiverOpenDefinition,
                        receiverTypeArguments,
                        openMethod,
                        methodTypeArgs
                    )
                    if srcIdx < 0 {
                        // Extension receiver slot (offset == 1, p == 0).
                        if receiverType == nil ||
                            !IsNonDeferredClrReceiverApplicable(
                                receiver,
                                receiverType,
                                openParameters[p],
                                expectedParam
                            ) {
                            nonDeferredOk = false
                            break
                        }
                    } else if !IsNonDeferredClrArgumentApplicable(
                        boundArgs[srcIdx],
                        openParameters[p],
                        expectedParam,
                        allParameters: openParameters,
                        call: ce,
                        allArguments: boundArgs,
                        argumentOffset: offset,
                        sourceIndex: srcIdx,
                        receiver: receiver,
                        resolveParameterClrType: (paramIdx int32) -> {
                            if !AllMethodTypeParametersResolved(
                                openParameters[paramIdx].ParameterType,
                                openMethod,
                                inferred
                            ) {
                                return default(Type?)
                            }
                            return CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                                MemberLookup
                                    .GetClrOpenParameterPointeeTypeSymbol(
                                        openParameters[paramIdx],
                                        receiverOpenDefinition,
                                        receiverTypeArguments,
                                        openMethod,
                                        methodTypeArgs
                                    )
                                    .StripToBareShape(),
                                $scope.References
                            )
                        }
                    ) {
                        nonDeferredOk = false
                        break
                    }
                }
                if !nonDeferredOk {
                    continue
                }
            }
            let slotTargets = Dictionary[int32, (DelegateType TypeSymbol, ParameterTypes ImmutableArray[TypeSymbol])]()
            let slotReturnTypes = Dictionary[int32, TypeSymbol]()
            var candidateUsable = true
            var candidateHasSymbolicType = false
            for idx in deferredIndices {
                let paramIndex = MapSourceArgumentToParameter(openParameters, ce, idx, offset)
                if paramIndex < 0 || paramIndex >= openParameters.Length {
                    candidateUsable = false
                    break
                }
                // Issue #5543: a lambda is a plain value, so an `in` slot targets its pointee.
                let openParameterType = ConversionClassifier.GetPlainValueClrParameterType(openParameters[paramIndex])
                var mappedDelegate TypeSymbol?
                var functionType FunctionTypeSymbol?
                // Issue #3666: set when the delegate's RETURN shape was closed
                // entirely by this unification — every method type parameter it
                // mentions was resolved — even though it still mentions an
                // enclosing type parameter carried by the receiver's symbolic
                // arguments (e.g. `[]TMember` from
                // `MemberCache[TMember].Cache : ConcurrentDictionary[(Type,
                // BindingFlags), []TMember]`). Such a return cannot be recorded
                // as an *exact* target return (the lambda body still has to
                // infer it), but it does prove the reflected CLR target would be
                // erased, so this symbolic path must win over the CLR probe.
                var returnGroundedInReceiver = false
                var returnHasInferredMethodTypeParameter = false
                if openParameterType.IsGenericParameter {
                    if !TryBuildSymbolicDelegateTarget(
                        openParameters[paramIndex],
                        receiverOpenDefinition,
                        receiverTypeArguments,
                        out mappedDelegate,
                        out functionType,
                        openMethod,
                        methodTypeArgs
                    ) {
                        candidateUsable = false
                        break
                    }
                } else {
                    var invoke MethodInfo?
                    var invokeParameters []?ParameterInfo
                    try {
                        var delegateType = openParameterType
                        if MemberLookup.TryGetExpressionTreeDelegateType(delegateType, out var unwrappedDelegateType) {
                            delegateType = unwrappedDelegateType
                        }
                        invoke = delegateType?.GetMethodSafe("Invoke")
                        invokeParameters = invoke?.GetParameters()
                    } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                        candidateUsable = false
                        break
                    }
                    if (invoke == nil || invokeParameters == nil || invokeParameters.Length != arityByIndex[idx]) {
                        candidateUsable = false
                        break
                    }
                    // Issue #903: only trust this candidate's delegate parameter
                    // shape when every method type parameter reachable from it was
                    // actually resolved by unifying the receiver/arguments. When a
                    // candidate's "this" parameter does not match the receiver
                    // shape (e.g. a `Single` overload over `IQueryable<T>` against a
                    // `List` receiver), the relevant slot stays unresolved and
                    // MapOpenClrTypeToSymbolic would otherwise surface a bogus open
                    // parameter (an ImportedTypeSymbol named "T") that neither
                    // ContainsTypeParameter nor ContainsSameCompilationUserType
                    // flags — which would then disagree with the correct candidate
                    // and abort the whole inference. Skip such candidates instead.
                    var unresolvedSlot = false
                    for invokeParameter in invokeParameters {
                        if !AllMethodTypeParametersResolved(invokeParameter.ParameterType, openMethod, inferred) {
                            unresolvedSlot = true
                            break
                        }
                    }
                    if unresolvedSlot {
                        if allowPartialInputs {
                            continue
                        }
                        candidateUsable = false
                        break
                    }
                    let rawMappedDelegate = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                        openParameters[paramIndex],
                        receiverOpenDefinition,
                        receiverTypeArguments,
                        openMethod,
                        methodTypeArgs
                    )
                    if rawMappedDelegate == TypeSymbol.Error ||
                        !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(
                            rawMappedDelegate,
                            out var mergedFunctionType
                        ) ||
                        mergedFunctionType.ParameterTypes.Length != invokeParameters.Length ||
                        mergedFunctionType.ParameterTypes.Any((p TypeSymbol) -> p == TypeSymbol.Error) {
                        candidateUsable = false
                        break
                    }
                    // A lambda literal constructs a non-null delegate, so strip only
                    // the top-level `?`/`!` wrapper while keeping merged inner flags.
                    mappedDelegate = rawMappedDelegate.StripTopLevelReferenceNullability()
                    // Issue #3659: re-anchor the mapped delegate's ERASED CLR
                    // shape on this candidate's own closed parameter type.
                    // `MapOpenClrTypeToSymbolic` re-erases the symbolic type
                    // arguments through the inference-oriented erasure, which
                    // does not always agree with the erasure the receiver was
                    // closed with — a same-compilation enum rides through as
                    // `Int32` there but as `object` in the receiver
                    // (`List[TokMod]` is `List<object>`, so its `Sort` candidate
                    // takes `Comparison<object>` while the mapped target claimed
                    // `Comparison<Int32>`), and a slice of a same-compilation
                    // type collapses to `object` there but stays `object[]` in
                    // the receiver. Either divergence makes the rebound lambda's
                    // argument type unassignable to EVERY candidate, so the call
                    // dead-ends at GS0159 "Cannot find function Sort". The
                    // candidate's own parameter type is by construction in the
                    // receiver's erasure domain; keep the symbolic arguments
                    // (which carry the real element identity for emit) and swap
                    // only the erased CLR shape.
                    if mappedDelegate is ImportedTypeSymbol{OpenDefinition: {} mappedOpenDefinition} mappedImported &&
                        paramIndex < closedParameters.Length &&
                        ConversionClassifier.GetPlainValueClrParameterType(
                            closedParameters[paramIndex]
                        ) is {} closedParameterType &&
                        !closedParameterType.ContainsGenericParameters &&
                        !(
                            MemberLookupHandleQueries.TryGetLegacyClrType(mappedImported, out var mappedImportedClr) &&
                                closedParameterType.IsSameAs(mappedImportedClr)
                        ) &&
                        closedParameterType.IsGenericType &&
                        ClrTypeUtilities.AreSame(closedParameterType.GetGenericTypeDefinition(), mappedOpenDefinition) {
                        mappedDelegate = ImportedTypeSymbol.GetConstructed(
                            closedParameterType,
                            mappedOpenDefinition,
                            mappedImported.TypeArguments
                        )
                    }
                    let returnClrType Type? = invoke.ReturnType
                    let mappedReturnType = if returnClrType != nil && returnClrType.IsSameAs(typeof(Void)) {
                        TypeSymbol.Void
                    } else {
                        mergedFunctionType.ReturnType
                    }
                    functionType = FunctionTypeSymbol.Get(mergedFunctionType.ParameterTypes, mappedReturnType)
                    returnGroundedInReceiver = returnClrType != nil &&
                        AllMethodTypeParametersResolved(returnClrType, openMethod, inferred)
                    returnHasInferredMethodTypeParameter = explicitTypeArgSymbols.IsDefaultOrEmpty &&
                        returnClrType != nil &&
                        !AllMethodTypeParametersResolved(returnClrType, openMethod, Array.Empty[TypeSymbol?]())
                }
                for parameterType in functionType.ParameterTypes {
                    if TypeSymbol.RequiresSymbolicProjection(parameterType) {
                        candidateHasSymbolicType = true
                    }
                }
                slotTargets[idx] = (mappedDelegate, functionType.ParameterTypes)
                // Issue #2345: recover the delegate's return shape too, when it
                // is fully closed by this unification (most commonly `void`,
                // for an Action-shaped constraints/configuration delegate).
                // Candidates that leave the return type open (e.g. still
                // containing an unresolved method type parameter) fall back to
                // the pre-existing placeholder + inferReturnTypeFromBody
                // behavior for that slot.
                let mappedReturn TypeSymbol? = functionType.ReturnType
                if !MemberLookup.TryGetExpressionTreeDelegateType(openParameterType, out _) &&
                    !returnHasInferredMethodTypeParameter &&
                    mappedReturn != nil &&
                    mappedReturn != TypeSymbol.Error &&
                    !TypeSymbol.ContainsTypeParameter(mappedReturn) {
                    slotReturnTypes[idx] = mappedReturn
                    if TypeSymbol.RequiresSymbolicProjection(mappedReturn) {
                        candidateHasSymbolicType = true
                    }
                } else if returnGroundedInReceiver &&
                    mappedReturn != nil &&
                    mappedReturn != TypeSymbol.Error &&
                    TypeSymbol.RequiresSymbolicProjection(mappedReturn) {
                    // Issue #3666: the return shape is fully determined by the
                    // receiver's symbolic arguments yet still mentions a type
                    // parameter, so it stays a placeholder (the body infers it)
                    // — but the shape IS symbolic information reflection cannot
                    // represent, so this candidate must count toward the success
                    // gate below. Otherwise the whole symbolic recovery declines
                    // and the CLR probe binds the lambda against the receiver's
                    // erased target instead: `MemberCache[TMember].Cache
                    // .GetOrAdd(key, k -> …)` got `Func[…, object[]]`, and the
                    // body's genuine `[]TMember` result failed to convert
                    // (GS0155). This slot deliberately does NOT enter
                    // `slotReturnTypes`, so the lambda still infers its own
                    // return type from the body.
                    candidateHasSymbolicType = true
                }
            }
            if !candidateUsable || (!allowPartialInputs && slotTargets.Count != deferredIndices.Count) {
                continue
            }
            if agreed == nil {
                agreed = slotTargets
                agreedReturnTypes = slotReturnTypes
            } else if allowPartialInputs {
                for idx in deferredIndices {
                    if agreed.TryGetValue(idx, out var prior) &&
                        (
                            !slotTargets.TryGetValue(idx, out var current) ||
                                !prior.ParameterTypes.SequenceEqual(current.ParameterTypes)
                        ) {
                        agreed.Remove(idx)
                    }
                }
            } else if !SymbolicLambdaTargetsAgree(agreed, slotTargets) {
                return false
            } else {
                // Issue #2345: parameter shapes agree across candidates, but
                // only keep a recovered return type for a slot when every
                // agreeing candidate recovered the *same* return type;
                // otherwise that slot falls back to the pre-existing
                // placeholder + inferReturnTypeFromBody behavior.
                for idx in deferredIndices {
                    // agreedReturnTypes: always assigned in the same branch as
                    // `agreed`, so it is non-null whenever `agreed` is (the else
                    // branch above only runs once a prior iteration set both).
                    if agreedReturnTypes!!.TryGetValue(idx, out var existingReturn) {
                        if !slotReturnTypes.TryGetValue(idx, out var otherReturn) ||
                            !DeclarationBinder.TypeSignaturesEquivalent(existingReturn, otherReturn) {
                            agreedReturnTypes!!.Remove(idx)
                        }
                    }
                }
            }
            anySymbolicType |= candidateHasSymbolicType
        }
        if agreed == nil || (!requireNonDeferredApplicability && !anySymbolicType) {
            return false
        }
        let built = Dictionary[int32, (DelegateType TypeSymbol, FunctionType FunctionTypeSymbol)]()
        for kv in agreed {
            if !allowPartialInputs &&
                agreedReturnTypes != nil &&
                agreedReturnTypes.TryGetValue(kv.Key, out var exactReturn) {
                // Issue #2345: the delegate's return shape was fully closed by
                // unification (e.g. `void` for an Action-shaped parameter) —
                // bind against the real target so the caller does NOT pass
                // inferReturnTypeFromBody, letting InferLambdaReturnType's
                // void-discard rule (issue #889) and ordinary target-typed
                // inference apply.
                built[kv.Key] = (kv.Value.DelegateType, FunctionTypeSymbol.Get(kv.Value.ParameterTypes, exactReturn))
                exactReturnIndices.Add(kv.Key)
            } else {
                // The return slot is a placeholder; callers bind with
                // inferReturnTypeFromBody so the lambda infers its own return type.
                built[kv.Key] = (
                    kv.Value.DelegateType,
                    FunctionTypeSymbol.Get(kv.Value.ParameterTypes, TypeSymbol.Object)
                )
            }
        }
        targets = built
        return true
    }

    /// Issue #977: re-binds inline `out var`/`out let`/`out _`
    /// placeholder arguments against the by-ref parameters of the resolved
    /// imported method, declaring each new local with the parameter's pointee
    /// type. Returns the (possibly rebuilt) argument vector.
    /// @param ce The call expression syntax.
    /// @param arguments The bound arguments (with placeholder out-var entries).
    /// @param resolvedMethod The chosen imported method (constructed if generic).
    /// @param parameterMapping The source-argument → parameter-position mapping; default for positional
    /// calls.
    /// @param receiverType The receiver's static type (for symbolic by-ref-parameter recovery); may be
    /// `null`.
    /// @param typeArgSymbols The explicit type-argument symbols (issue #1599, for recovering a
    /// placeholder-closed out-parameter pointee); default when absent.
    /// @returns The argument vector with inline out-var placeholders rebound.
    private func RebindInlineOutVarArguments(
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        resolvedMethod MethodInfo,
        parameterMapping ImmutableArray[int32],
        receiverType TypeSymbol? = nil,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        explicitSymbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) ImmutableArray[BoundExpression] {
        var rebuilt ImmutableArray[BoundExpression].Builder? = nil
        var parameters []?ParameterInfo = nil
        var symbolicMethodTypeArgs = explicitSymbolicMethodTypeArgs
        var symbolicMethodTypeArgsComputed = !explicitSymbolicMethodTypeArgs.IsDefault
        for var i = 0; i < arguments.Length; i++ {
            if !TryGetInlineOutVarArgument(ce, i, out var refArg) {
                continue
            }
            parameters ??= resolvedMethod.GetParameters()
            // Issue #4350: an inferred (not explicitly listed) method type
            // argument that is an in-scope G# type parameter was erased to
            // `object` when the CLR method closed, so recover the symbolic
            // vector from the other arguments before typing the new local.
            if !symbolicMethodTypeArgsComputed && resolvedMethod.IsGenericMethod {
                symbolicMethodTypeArgsComputed = true
                symbolicMethodTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                    resolvedMethod,
                    typeArgSymbols,
                    SymbolicArgumentTypesInParameterOrder(arguments, parameterMapping, parameters.Length)
                )
            }
            let paramIndex = if !parameterMapping.IsDefault && i < parameterMapping.Length {
                parameterMapping[i]
            } else {
                i
            }
            if paramIndex < 0 || paramIndex >= parameters.Length {
                continue
            }
            // Issue #1107: when the by-ref parameter's pointee is a type-level
            // generic parameter on the receiver (e.g. `Dictionary[string,
            // Entry].TryGetValue(string, out TValue)`), the resolved CLR method
            // erased `TValue` to `object`, so the out-var local would bind as
            // `object` and member access on it (`found.V`) would fail (GS0158).
            // Recover the symbolic pointee type from the receiver's symbolic
            // type arguments (mirroring `MemberLookup.GetClrReceiverProjectedReturnTypeSymbol`).
            //
            // ADR-0193 Phase 2: the fallback reads through the funnel but keeps
            // the bare shape the local always had. Giving it the parameter's
            // declared `?` (`[NotNullWhen(true)] out Uri? result`) is right in
            // principle but needs `out var` flow narrowing first; migrated code
            // such as `if !Uri.TryCreate(s, k, out var u) { continue }; return u`
            // stops compiling without it. Tracked on #4363.
            let pointeeType = MemberLookup.GetClrReceiverProjectedParameterPointeeTypeSymbol(
                receiverType,
                resolvedMethod,
                paramIndex
            ) ??
                ResolveMethodGenericParameterPointeeType(resolvedMethod, paramIndex, typeArgSymbols) ??
                MemberLookup.ResolveByRefParameterPointeeFromSymbolicTypeArgs(
                    resolvedMethod,
                    paramIndex,
                    symbolicMethodTypeArgs,
                    receiverType
                ) ??
                ClrNullability.GetParameterTypeSymbol(parameters[paramIndex]).StripToBareShape()
            let syntheticParameter = RefCapabilities.CreateParameterSymbol(parameters[paramIndex], pointeeType, "value")
            let rebound = BindRefArgumentExpression(refArg, syntheticParameter)
            rebuilt ??= arguments.ToBuilder()
            rebuilt[i] = rebound
        }
        return if rebuilt != nil { rebuilt.ToImmutable() } else { arguments }
    }

    internal func BindAccessorCall(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        ce CallExpressionSyntax,
        receiverSyntax ExpressionSyntax? = nil,
        receiverStart int32? = nil
    ) BoundExpression {
        let frame = CallCandidateRecorder.Begin(ce, receiver?.Type ?? classSymbol?.SymbolicReceiver)
        // Only nested untyped arguments can multiply released-stage probe work.
        let startedLiteralCache = binderCtx.RetriedFunctionLiterals == nil &&
            HasNestedUntypedCallLambda(ce) &&
            binderCtx.BeginRetriedBindingCaches()
        binderCtx.ExpectCallArguments(ce.Arguments)
        // ADR-0225 D6.5: the overload and argument reports of this call depend on its candidate set.
        let callDiagnostics = Diagnostics
        let callFramePushed = callDiagnostics.PushCallFrame(ce, PrefixCallKind.Member)
        try {
            var bound = BindAccessorCallWithReceiver(receiver, classSymbol, ce, receiverSyntax, receiverStart)
            if verifyCallArgumentsAfterConversions != nil {
                bound = verifyCallArgumentsAfterConversions(
                    ce.Arguments,
                    bound,
                    () -> BindAccessorCallWithReceiver(receiver, classSymbol, ce, receiverSyntax, receiverStart)
                ) ??
                    bound
            }
            bound = ApplyConditionalCallElision(bound)
            binderCtx.CompleteCall(bound, ce.Arguments, receiver, receiverSyntax, ce)
            CallCandidateRecorder.Stamp(frame, bound)
            // #6179: a later member or receiver function can retarget the call.
            PrefixRetarget.NoteCall(ce, PrefixCallKind.Member, bound, receiver?.Type ?? classSymbol?.SymbolicReceiver)
            return bound
        } finally {
            binderCtx.EndRetriedBindingCaches(startedLiteralCache)
            CallCandidateRecorder.End(frame)
            callDiagnostics.PopCallFrame(callFramePushed)
        }
    }

    private func HasNestedUntypedCallLambda(call CallExpressionSyntax) bool {
        for argument in call.Arguments {
            if OverloadResolver.GetLambdaArgumentSyntax(
                OverloadResolver.UnwrapNamedArgumentValue(argument)
            ) is {} lambda &&
                lambda.Parameters.Any(parameter -> parameter.Type == nil) &&
                lambda
                    .Body
                    .DescendantNodesAndSelf()
                    .Any(
                        node -> node is CallExpressionSyntax nested &&
                            nested.Arguments.Any(
                                arg ->
                                OverloadResolver.GetLambdaArgumentSyntax(
                                    OverloadResolver.UnwrapNamedArgumentValue(arg)
                                ) is {} inner &&
                                    inner.Parameters.Any(parameter -> parameter.Type == nil)
                            )
                    ) {
                return true
            }
        }
        return false
    }

    private func BindAccessorCallWithReceiver(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        ce CallExpressionSyntax,
        receiverSyntax ExpressionSyntax?,
        receiverStart int32?
    ) BoundExpression {
        if receiver != nil {
            ApplySubExpressionNarrowingEffects(receiverSyntax ?? receiver.Syntax, receiver)
        }
        if receiver != nil && NativeSliceTypes.TryGetElement(receiver.Type, out _, out _) {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let saved = DeclareRangeTemp("callReceiver", receiver.Type, receiver, statements)
            let call = BindAccessorCallKeepingLiteralTargetErrors(
                BoundVariableExpression(receiver.Syntax, saved),
                classSymbol,
                ce,
                receiverSyntax,
                receiverStart
            )
            return BoundBlockExpression(ce, statements.ToImmutable(), call)
        }
        return BindAccessorCallKeepingLiteralTargetErrors(receiver, classSymbol, ce, receiverSyntax, receiverStart)
    }

    private func BindAccessorCallKeepingLiteralTargetErrors(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        ce CallExpressionSyntax,
        receiverSyntax ExpressionSyntax?,
        receiverStart int32?
    ) BoundExpression {
        let pending = literalTargetDiagnostics.Count
        let mark = Diagnostics.Count
        let beforeCall = if ce.NullableQuestionToken != nil {
            CaptureExpressionNarrowingFrames()
        } else {
            default(
                List[
                    (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
                ]?
            )
        }
        let entryAliases = if ce.NullableQuestionToken != nil {
            GetCurrentExpressionCallableAliases()
        } else {
            default(HashSet[VariableSymbol]?)
        }
        let call = BindAccessorCallWithArgumentRefresh(receiver, classSymbol, ce, receiverSyntax, receiverStart)
        if ce.NullableQuestionToken != nil && call is BoundNullConditionalAccessExpression {
            InvalidateExpressionNarrowingFrames(call, entryAliases)
            MergeBranchExpressionNarrowingFrames(beforeCall)
            expressionExitAliases[call] = GetCurrentExpressionCallableAliases()
        }
        ReportDiscardedLiteralTargetDiagnostics(pending, HasErrorDiagnosticSince(mark))
        return call
    }

    private var nilTreeProbeCall CallExpressionSyntax?
    private var nilTreeProbeUsed bool

    private func IsDirectNilLambda(lambda LambdaExpressionSyntax) bool {
        var body = lambda.Body
        while body is ParenthesizedExpressionSyntax parenthesized {
            body = parenthesized.Expression
        }
        return body is LiteralExpressionSyntax{LiteralToken: {Kind: SyntaxKind.NilKeyword}}
    }

    private func BindAccessorCallWithArgumentRefresh(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        ce CallExpressionSyntax,
        receiverSyntax ExpressionSyntax?,
        receiverStart int32?
    ) BoundExpression {
        var receiver = receiver
        var classSymbol = classSymbol
        // A derived class may call an inherited `protected` static member by a
        // type name (`Regex.ValidateMatchTimeout(...)` inside a class deriving
        // from `Regex`), exactly as in C#.
        classSymbol = if classSymbol == nil { default(ImportedClassSymbol?) } else { WithFamilyAccess(classSymbol) }
        let methodName = ce.Identifier.ValueText
        if string.Equals(methodName, "Invoke", StringComparison.Ordinal) {
            let effectiveReceiverSyntax SyntaxNode? = receiverSyntax ?? receiver?.Syntax
            let receiverLocation = effectiveReceiverSyntax?.Location ?? ce.Identifier.Location
            let receiverName = if effectiveReceiverSyntax == nil {
                methodName
            } else {
                effectiveReceiverSyntax.SyntaxTree.Text.ToString(effectiveReceiverSyntax.Span)
            }
            if receiver != nil &&
                (
                    receiver.Type is FunctionTypeSymbol ||
                        (
                            receiver.Type.TryGetStatedNullableUnderlying(out var receiverFnUnderlying) &&
                                receiverFnUnderlying is FunctionTypeSymbol
                        )
                ) &&
                ce.TypeArgumentList == nil {
                return if ce.NullableQuestionToken != nil {
                    overloads.BindNullConditionalIndirectCallExpression(ce, receiver, receiverName, receiverLocation)
                } else {
                    overloads.BindIndirectCallExpression(
                        ce,
                        receiver,
                        receiverName,
                        receiverLocation,
                        nullSafeInvocation: "?(...)"
                    )
                }
            }
            if overloads.TryReportNullableDelegateReceiver(
                receiver?.Type,
                receiverLocation,
                receiverName,
                OverloadResolver.GetNullableDelegateNullSafeInvocation()
            ) {
                return BoundErrorExpression(nil)
            }
        }
        var hasNamedArguments = false
        for argument in ce.Arguments {
            hasNamedArguments |= argument is NamedArgumentExpressionSyntax
        }
        if classSymbol == nil &&
            methodName == "copy" &&
            (hasNamedArguments || (receiver != nil && GetDataCopyType(receiver.Type) != nil)) {
            if TryGetCopyOverrides(ce, out var overrides) {
                // classSymbol == null here (outer condition): every
                // BindAccessorCall(receiver: null, ...) call site in the
                // codebase pairs it with a non-null classSymbol, so a real
                // receiver is always present when classSymbol is null.
                return LowerCopyOrWith(receiver!!, overrides, ce.Identifier.Location, ce)
            }
            Diagnostics.ReportNamedArgumentOnlyValidForCopy(ce.Location)
            return BoundErrorExpression(nil)
        }
        // Issue #343 / #6221: validate named-argument layout (positional precedes named,
        // no duplicate names). When layout fails, continue binding arguments and resolving
        // the callee with extra reports dropped so the semantic model keeps both (#6221).
        let layoutOk = overloads.TryAnalyzeCallArgumentLayout(ce.Arguments, out _, out var argumentNames)
        let layoutDiagMark = Diagnostics.Count
        let layoutLiteralDiagCount = literalTargetDiagnostics.Count
        // Resolve an exact-arity nested CLR delegate or conversion target before binding arguments
        // so untyped lambdas get the nested target type without a stale GS0304 (#6288).
        if receiver == nil &&
            classSymbol != nil &&
            layoutOk &&
            ShouldBindNestedClrNonConstructorCallBeforeArguments(classSymbol, ce) &&
            TryBindNestedTypeConstructorCall(classSymbol, ce, out var earlyNestedCall, argumentsAlreadyBound: false) {
            return earlyNestedCall
        }
        // Issue #311: resolve an explicit `[T1, T2]` type-argument list (e.g.
        // `Array.Empty[string]()`) into mapped CLR types up front so every
        // generic-method dispatch path below can close the candidate.
        var hasUnresolvedTypeArguments = false
        let typeArgMark = Diagnostics.Count
        if !TryResolveExplicitMethodTypeArgs(ce.TypeArgumentList, out var explicitTypeArgs, out var typeArgSymbols) {
            // Issue #3880: `receiver.Member[i](args)` is committed to a generic
            // call site by ADR-0020's follow-set rule, so `i` is resolved here
            // as a TYPE and the call dies with "type 'i' doesn't exist" before
            // the indexer-then-invoke reading is ever considered. Recover only
            // where that reading is actually available — the bracket holds a
            // bare identifier and the receiver really has a VALUE member of
            // this name — so a genuine unresolvable type argument on a generic
            // method still reports its own diagnostic.
            let indexableOwner = receiver?.Type ??
                classSymbol?.SymbolicReceiver ??
                (
                    if classSymbol == nil {
                        default(TypeSymbol?)
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(
                            classSymbol.ClassType,
                            NullabilityFreeReason.TypeStructure
                        )
                    }
                )
            if CanConvertTypeArgumentsToIndices(ce.TypeArgumentList) &&
                indexableOwner is {} receiverType &&
                HasCallableIndexableValueMember(receiverType, methodName) {
                Diagnostics.TruncateTo(typeArgMark)
                explicitTypeArgs = nil
                typeArgSymbols = default(ImmutableArray[TypeSymbol])
            } else {
                // Issue #6200: bind the arguments and resolve the member before reporting
                // GS0159 so an existing method keeps argument answers and avoids a false
                // missing-function cascade after GS0113.
                hasUnresolvedTypeArguments = true
                explicitTypeArgs = nil
                typeArgSymbols = default(ImmutableArray[TypeSymbol])
            }
        }
        if receiver != nil {
            ApplySubExpressionNarrowingEffects(receiverSyntax ?? receiver.Syntax, receiver)
        }
        let preArgumentsNarrowing = CaptureNarrowingBindSnapshot()
        let preAppliedCallableProperty = ApplyPreArgumentsCallablePropertyEffects(
            receiver,
            receiver?.Type,
            classSymbol,
            methodName,
            ce,
            isStatic: receiver == nil
        )
        TryRecordFixedAccessorSignatureBeforeArguments(receiver, classSymbol, methodName, ce)
        let bindArgumentsAndDispatch = func() BoundExpression {
            let boundArguments = ImmutableArray.CreateBuilder[BoundExpression]()
            let deferredArrowLambdaIndices = List[int32]()
            var ordinaryTargetTypedBlockSlots List[
                (Slot int32, Syntax ExpressionSyntax, ArgName string?, HadConflict bool)
            ]? =
            nil
            var delegateTargetCandidateParams List[[]ParameterInfo]? = nil
            var delegateTargetCandidatesComputed = false
            var argSlot = 0
            for argument in ce.Arguments {
                let countBeforeArg = boundArguments.Count
                let inner = OverloadResolver.UnwrapNamedArgumentValue(argument)
                recordDeferredArgumentSnapshot?(inner)
                if inner is RefArgumentExpressionSyntax refArg {
                    boundArguments.Add(BindRefArgumentExpression(refArg, parameter: nil))
                } else if !layoutOk {
                    boundArguments.Add(BindExpression(inner))
                } else if IsTargetDependentBlockArgumentSyntax(inner) {
                    if !delegateTargetCandidatesComputed {
                        delegateTargetCandidatesComputed = true
                        delegateTargetCandidateParams = CollectDelegateTargetCandidateParameterLists(
                            receiver,
                            classSymbol,
                            methodName
                        )
                    }
                    let argumentName = if argumentNames.IsDefault { default(string?) } else { argumentNames[argSlot] }
                    let resolvedOrdinaryBlockTarget = TryResolveTargetDependentBlockTarget(
                        Invariant.Required(
                            delegateTargetCandidateParams,
                            "target-dependent block resolution has collected candidate parameter lists",
                            expression: "delegateTargetCandidateParams"
                        ),
                        parameterOffset: 0,
                        ce.Arguments.Count,
                        argSlot,
                        argumentName,
                        inner,
                        out var blockTarget,
                        out var ordinaryBlockConflict
                    )
                    if classSymbol != nil && (resolvedOrdinaryBlockTarget || ordinaryBlockConflict) {
                        ordinaryTargetTypedBlockSlots ??= List[
                            (Slot int32, Syntax ExpressionSyntax, ArgName string?, HadConflict bool)
                        ]()
                        ordinaryTargetTypedBlockSlots.Add((argSlot, inner, argumentName, ordinaryBlockConflict))
                    }
                    let resolvedBlockTarget = resolvedOrdinaryBlockTarget ||
                        (
                            !ordinaryBlockConflict &&
                                classSymbol != nil &&
                                TryResolveStaticExtensionTargetDependentBlockTarget(
                                    GetStaticExtensionTargetType(classSymbol),
                                    CollectApplicableStaticExtensionProbeEntries(
                                        classSymbol,
                                        methodName,
                                        explicitTypeArgs,
                                        typeArgSymbols
                                    ),
                                    ce.Arguments.Count,
                                    argSlot,
                                    argumentName,
                                    inner,
                                    out blockTarget,
                                    out _
                                )
                        )
                    boundArguments.Add(
                        if resolvedBlockTarget && blockTarget != nil {
                            BindExpression(inner, blockTarget)
                        } else {
                            cast[BoundExpression](BoundErrorExpression(inner))
                        }
                    )
                } else if IsUntypedArrowLambda(inner) {
                    deferredArrowLambdaIndices.Add(argSlot)
                    boundArguments.Add(BoundErrorExpression(OverloadResolver.GetLambdaArgumentSyntax(inner) ?? inner))
                } else if OverloadResolver.GetLambdaArgumentSyntax(inner) is {} lambdaSyntax {
                    let argName = if argumentNames.IsDefault { default(string?) } else { argumentNames[argSlot] }
                    let symbolicReceiver ImportedTypeSymbol? = (
                        if receiver?.Type is {} receiverTypeForProjection {
                            MemberLookup.GetProjectionReceiverImportedType(receiverTypeForProjection)
                        } else {
                            default(ImportedTypeSymbol?)
                        }
                    ) ??
                        classSymbol?.SymbolicReceiver
                    var lambdaHandled = false
                    if !lambdaHandled &&
                        symbolicReceiver != nil &&
                        !symbolicReceiver.TypeArguments.IsDefaultOrEmpty &&
                        symbolicReceiver.TypeArguments.Any(TypeSymbol.RequiresSymbolicProjection) {
                        deferredArrowLambdaIndices.Add(argSlot)
                        boundArguments.Add(BoundErrorExpression(lambdaSyntax))
                        lambdaHandled = true
                    }
                    if !lambdaHandled && UserExtensionHasFunctionTypedParameterAt(receiver, methodName, argSlot) {
                        boundArguments.Add(BindExpression(inner))
                        lambdaHandled = true
                    }
                    if !lambdaHandled {
                        if !delegateTargetCandidatesComputed {
                            delegateTargetCandidatesComputed = true
                            delegateTargetCandidateParams = CollectDelegateTargetCandidateParameterLists(
                                receiver,
                                classSymbol,
                                methodName
                            )
                        }
                        var effectiveDelegateCandidateParams = if argumentNames.IsDefault {
                            delegateTargetCandidateParams!!
                        } else {
                            delegateTargetCandidateParams!!
                                .Where(
                                    (parameters []ParameterInfo) ->
                                    ClrOverloadResolution.TryMapSourceArgumentsToParameters(parameters, ce, 0, out _)
                                )
                                .ToList()
                        }
                        var hasClosedTarget = TryResolveDelegateTargetFromCandidates(
                            effectiveDelegateCandidateParams,
                            paramOffset: 0,
                            sourceArgIndex: argSlot,
                            argName: argName,
                            target: out var target,
                            nominalTarget: out var nominalTarget,
                            blockedByOpenGenericParameter: out var blocked,
                            sawOpenGenericParameter: out var sawOpen,
                            hadConflict: out var ordinaryDelegateConflict
                        )
                        if !hasClosedTarget && !blocked && !ordinaryDelegateConflict && classSymbol != nil {
                            let extCandidateParams = CollectStaticExtensionCandidateParameterLists(
                                classSymbol,
                                methodName
                            )
                            if extCandidateParams.Count > 0 {
                                hasClosedTarget = TryResolveDelegateTargetFromCandidates(
                                    extCandidateParams,
                                    paramOffset: 0,
                                    sourceArgIndex: argSlot,
                                    argName: argName,
                                    target: out target,
                                    nominalTarget: out nominalTarget,
                                    blockedByOpenGenericParameter: out blocked,
                                    sawOpenGenericParameter: out sawOpen,
                                    hadConflict: out _
                                )
                                if hasClosedTarget || blocked {
                                    effectiveDelegateCandidateParams = extCandidateParams
                                }
                            }
                        }
                        if (lambdaSyntax.Body is BlockExpressionSyntax && !hasClosedTarget && blocked) ||
                            (hasClosedTarget && sawOpen) {
                            deferredArrowLambdaIndices.Add(argSlot)
                            boundArguments.Add(BoundErrorExpression(lambdaSyntax))
                            lambdaHandled = true
                        }
                        if !lambdaHandled &&
                            hasClosedTarget &&
                            (
                                !Diagnostics.IsTrackingCallResolution(ce) ||
                                    overloads.IsLambdaReturnShapeCompatible(lambdaSyntax, target!!)
                            ) {
                            let slotIndex = argSlot
                            boundArguments.Add(
                                BindLambdaWithCandidateTarget(
                                    lambdaSyntax,
                                    effectiveDelegateCandidateParams,
                                    (parameters []ParameterInfo) -> FindCandidateSlot(
                                        parameters,
                                        0,
                                        slotIndex,
                                        argName
                                    ),
                                    target!!,
                                    false,
                                    (literal BoundExpression) -> ConvertLiteralToNominalDelegate(
                                        argument,
                                        literal,
                                        nominalTarget
                                    ),
                                    callArgumentCount: ce.Arguments.Count
                                )
                            )
                            lambdaHandled = true
                        }
                        if !lambdaHandled {
                            boundArguments.Add(BindExpression(inner))
                        }
                    }
                } else {
                    boundArguments.Add(BindArgumentDeferringBranchy(inner))
                }
                if boundArguments.Count > countBeforeArg {
                    ApplySubExpressionNarrowingEffects(inner, boundArguments[boundArguments.Count - 1])
                }
                argSlot++
            }
            if deferredArrowLambdaIndices.Count > 0 {
                let mutableArgs = boundArguments.ToArray()
                if !hasUnresolvedTypeArguments {
                    ResolveDeferredArrowLambdaArguments(
                        receiver,
                        classSymbol,
                        methodName,
                        ce,
                        explicitTypeArgs,
                        typeArgSymbols,
                        deferredArrowLambdaIndices,
                        mutableArgs
                    )
                    ResolveDeferredArrowLambdaArgumentsFromUserMethods(
                        receiver,
                        methodName,
                        ce,
                        argumentNames,
                        explicitTypeArgs,
                        typeArgSymbols,
                        deferredArrowLambdaIndices,
                        mutableArgs
                    )
                    let unresolved = deferredArrowLambdaIndices
                        .Where(
                            (index int32) -> mutableArgs[index] is BoundErrorExpression{Syntax: LambdaExpressionSyntax}
                        )
                        .ToList()
                    if unresolved.Count > 0 {
                        let original = ImmutableArray.Create(mutableArgs)
                        let declared = ByRefStorageMatching.WithDeclaredInStorage(original)
                        if !declared.Equals(original) {
                            let alternate = declared.ToArray()
                            let retrySlots = unresolved.ToArray()
                            ResolveDeferredArrowLambdaArguments(
                                receiver,
                                classSymbol,
                                methodName,
                                ce,
                                explicitTypeArgs,
                                typeArgSymbols,
                                unresolved,
                                alternate
                            )
                            ResolveDeferredArrowLambdaArgumentsFromUserMethods(
                                receiver,
                                methodName,
                                ce,
                                argumentNames,
                                explicitTypeArgs,
                                typeArgSymbols,
                                unresolved,
                                alternate
                            )
                            for index in retrySlots {
                                mutableArgs[index] = alternate[index]
                            }
                            if unresolved.Count > 0 &&
                                original.Count(
                                    (argument BoundExpression) ->
                                    argument is BoundAddressOfExpression{DeclaredInStorage: != nil}
                                ) > 1 {
                                ResolveDeferredArrowLambdaArgumentsFromUserMethods(
                                    receiver,
                                    methodName,
                                    ce,
                                    argumentNames,
                                    explicitTypeArgs,
                                    typeArgSymbols,
                                    unresolved,
                                    mutableArgs,
                                    allowMixedInStorage: true
                                )
                            }
                        }
                    }
                }
                for idx in deferredArrowLambdaIndices {
                    let placeholder = mutableArgs[idx] as BoundErrorExpression
                    let pendingLambda LambdaExpressionSyntax? = placeholder?.Syntax as LambdaExpressionSyntax
                    if pendingLambda != nil {
                        if !Diagnostics.DeferUntargetedCallArgument(
                            ce,
                            () -> {
                                let _ = lambdas.BindLambdaExpression(pendingLambda)
                            }
                        ) {
                            mutableArgs[idx] = lambdas.BindLambdaExpression(pendingLambda)
                        } else if placeholder != nil {
                            placeholder.IsDeferredUntargetedCallArgument = true
                        }
                    }
                }
                boundArguments.Clear()
                boundArguments.AddRange(mutableArgs)
            }
            let initialArguments = boundArguments.ToImmutable()
            let overloadDiagMark = Diagnostics.Count
            let prevPreArgsNarrowing = activePreCallArgumentsNarrowing
            activePreCallArgumentsNarrowing = preArgumentsNarrowing
            try {
                var effectiveArguments = initialArguments
                var bound = BindAccessorCallCore(
                    receiver,
                    classSymbol,
                    methodName,
                    ce,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames,
                    effectiveArguments,
                    receiverSyntax,
                    receiverStart,
                    hasUnresolvedTypeArguments,
                    ordinaryTargetTypedBlockSlots
                )
                if layoutOk &&
                    !hasUnresolvedTypeArguments &&
                    conversions.TryRefreshReboundArguments(initialArguments, out var refreshedArguments) {
                    Diagnostics.TruncateNonReboundSince(overloadDiagMark)
                    effectiveArguments = refreshedArguments
                    bound = BindAccessorCallCore(
                        receiver,
                        classSymbol,
                        methodName,
                        ce,
                        explicitTypeArgs,
                        typeArgSymbols,
                        argumentNames,
                        effectiveArguments,
                        receiverSyntax,
                        receiverStart,
                        hasUnresolvedTypeArguments,
                        ordinaryTargetTypedBlockSlots
                    )
                }
                if layoutOk && !hasUnresolvedTypeArguments && bound is BoundErrorExpression {
                    TryReportFailedCallExplicitLambdaParameterMismatch(
                        receiver,
                        classSymbol,
                        methodName,
                        ce,
                        explicitTypeArgs,
                        typeArgSymbols,
                        argumentNames,
                        effectiveArguments,
                        overloadDiagMark
                    )
                }
                return bound
            } finally {
                activePreCallArgumentsNarrowing = prevPreArgsNarrowing
            }
        }
        let prevSelectedProp = lastSelectedCallablePropertyLoad
        let prevSelectedIndexed = lastSelectedIndexedCalleeLoad
        let previousProbeCall = nilTreeProbeCall
        let previousProbeUsed = nilTreeProbeUsed
        lastSelectedCallablePropertyLoad = nil
        lastSelectedIndexedCalleeLoad = nil
        nilTreeProbeCall = if layoutOk &&
            !hasUnresolvedTypeArguments &&
            classSymbol != nil &&
            ce.Arguments.Any(
                (arg ExpressionSyntax) ->
                OverloadResolver.GetLambdaArgumentSyntax(OverloadResolver.UnwrapNamedArgumentValue(arg)) is {} lambda &&
                    IsDirectNilLambda(lambda)
            ) {
            ce
        } else {
            nil
        }
        nilTreeProbeUsed = false
        let RefreshArguments = func(calleeEffects BoundExpression?) BoundExpression {
            lastSelectedCallablePropertyLoad = nil
            lastSelectedIndexedCalleeLoad = nil
            return Diagnostics.ReplaceDiagnosticsIn(
                ce.Location,
                () -> {
                    for arg in ce.Arguments {
                        $scope.RemoveVariablesDeclaredInSpan(arg.SyntaxTree, arg.Span)
                    }
                    RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                    if calleeEffects != nil {
                        ApplySubExpressionNarrowingEffects(ce.Identifier, calleeEffects)
                    }
                    if hasUnresolvedTypeArguments && ce.TypeArgumentList is {} failedTypeArguments {
                        let _ = TryResolveExplicitMethodTypeArgs(failedTypeArguments, out _, out _)
                    }
                    return bindArgumentsAndDispatch()
                }
            )
        }
        try {
            let probeDiagnosticMark = Diagnostics.Count
            let probeLiteralMark = literalTargetDiagnostics.Count
            var result = bindArgumentsAndDispatch()
            let selectedCalleeEffectsLoad BoundExpression? = if lastSelectedIndexedCalleeLoad is {} indexedLoad {
                indexedLoad
            } else if !preAppliedCallableProperty && lastSelectedCallablePropertyLoad is {} selectedPropLoad {
                selectedPropLoad
            } else {
                default(BoundExpression?)
            }
            if layoutOk && selectedCalleeEffectsLoad != nil && ce.Arguments.Count > 0 {
                result = RefreshArguments(selectedCalleeEffectsLoad)
            }
            if nilTreeProbeUsed && (result.Type == TypeSymbol.Error || Diagnostics.HasErrorSince(probeDiagnosticMark)) {
                nilTreeProbeCall = nil
                nilTreeProbeUsed = false
                if literalTargetDiagnostics.Count > probeLiteralMark {
                    literalTargetDiagnostics.RemoveRange(
                        probeLiteralMark,
                        literalTargetDiagnostics.Count - probeLiteralMark
                    )
                }
                result = RefreshArguments(nil)
            }
            if !layoutOk {
                Diagnostics.TruncateTo(layoutDiagMark)
                if literalTargetDiagnostics.Count > layoutLiteralDiagCount {
                    literalTargetDiagnostics.RemoveRange(
                        layoutLiteralDiagCount,
                        literalTargetDiagnostics.Count - layoutLiteralDiagCount
                    )
                }
                for arg in ce.Arguments {
                    $scope.RemoveVariablesDeclaredInSpan(arg.SyntaxTree, arg.Span)
                }
                RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                return if result is BoundErrorExpression {
                    result
                } else {
                    BoundErrorExpression.FindFailedCall(result) ?? BoundErrorExpression(nil)
                }
            }
            return result
        } finally {
            lastSelectedCallablePropertyLoad = prevSelectedProp
            lastSelectedIndexedCalleeLoad = prevSelectedIndexed
            nilTreeProbeCall = previousProbeCall
            nilTreeProbeUsed = previousProbeUsed
        }
    }

    /// Issue #6405: when an accessor or static call fails with an unexplained
    /// GS0159 and has explicitly typed lambda arguments that bound without a
    /// delegate target, probes the candidate set with those lambda slots treated
    /// as unconstrained (reusing the deferred-lambda target inference path) and
    /// reports GS0155/GS0156 on any mismatched explicit parameter type without
    /// re-binding the lambda body. The marked error then hides the repeating
    /// GS0159 through the #6396 cascade rule.
    private func TryReportFailedCallExplicitLambdaParameterMismatch(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        methodName string,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        argumentNames ImmutableArray[string],
        arguments ImmutableArray[BoundExpression],
        overloadDiagMark int32
    ) {
        if ce.Arguments.Count == 0 {
            return
        }
        var lambdaSlots List[
            (Index int32, Syntax LambdaExpressionSyntax, Literal BoundFunctionLiteralExpression)
        ]? = nil
        for var idx = 0; idx < ce.Arguments.Count && idx < arguments.Length; idx++ {
            let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
            if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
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
                !LambdaBinder.TryGetFunctionLiteral(arguments[idx], out var boundLiteral) ||
                boundLiteral == nil {
                continue
            }
            lambdaSlots ??= List[(Index int32, Syntax LambdaExpressionSyntax, Literal BoundFunctionLiteralExpression)]()
            lambdaSlots.Add((idx, lambdaSyntax, boundLiteral))
        }
        if lambdaSlots == nil || !Diagnostics.HasUnexplainedUnableToFindFunctionSince(overloadDiagMark, ce.Location) {
            return
        }
        for batch in literalTargetDiagnostics {
            for held in batch {
                if Diagnostics.IsLambdaParameterMismatchForCall(held, ce.Location) {
                    return
                }
            }
        }
        let probeArgs = arguments.ToArray()
        let probeIndices = List[int32](lambdaSlots.Count)
        for slot in lambdaSlots {
            probeArgs[slot.Index] = BoundErrorExpression(slot.Syntax)
            probeIndices.Add(slot.Index)
        }
        let inferredTargets = Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]()
        ResolveDeferredArrowLambdaArguments(
            receiver,
            classSymbol,
            methodName,
            ce,
            explicitTypeArgs,
            explicitTypeArgSymbols,
            probeIndices,
            probeArgs,
            inferredTargets
        )
        ResolveDeferredArrowLambdaArgumentsFromUserMethods(
            receiver,
            methodName,
            ce,
            argumentNames,
            explicitTypeArgs,
            explicitTypeArgSymbols,
            probeIndices,
            probeArgs,
            inferredTargets
        )
        for slot in lambdaSlots {
            if inferredTargets.TryGetValue(slot.Index, out var target) {
                let _ = lambdas.TryReportExplicitParameterMismatchesAgainstTarget(
                    slot.Syntax,
                    slot.Literal,
                    target.FunctionType,
                    target.RefKinds
                )
            }
        }
    }

    private func GetDelegateTargetRefKinds(delegateType TypeSymbol?, arity int32) ImmutableArray[RefKind] {
        if delegateType == nil {
            return ImmutableArray.CreateRange(Enumerable.Repeat(RefKind.None, arity))
        }
        let effective = if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(delegateType, out var unwrapped) &&
            unwrapped != nil {
            unwrapped
        } else {
            delegateType
        }
        return ConversionClassifier.GetMethodGroupTargetRefKinds(effective, arity, out _)
    }

    /// Issue #6405: returns `true` when every unresolved generic parameter of
    /// [`openMethod`](paramref) from [`startGenericIndex`](paramref) onward appears in
    /// the return type of at least one deferred lambda's delegate parameter (so the
    /// lambda body could still infer it). An unresolved parameter absent from every
    /// deferred lambda return can never be inferred even if the lambda matched, so the
    /// candidate is inapplicable.
    private func AreUnresolvedMethodTypeParametersInferableFromDeferredLambdas(
        openMethod MethodInfo,
        inferred []TypeSymbol?,
        parameters []ParameterInfo,
        ce CallExpressionSyntax,
        offset int32,
        deferredIndices List[int32],
        startGenericIndex int32 = 0
    ) bool {
        if !openMethod.IsGenericMethodDefinition {
            return true
        }
        var genericParams []Type
        try {
            genericParams = openMethod.GetGenericArguments()
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        var hasUnresolved = false
        for var g = startGenericIndex; g < genericParams.Length; g++ {
            if g >= inferred.Length || inferred[g] == nil {
                hasUnresolved = true
                break
            }
        }
        if !hasUnresolved {
            return true
        }
        let reachable = HashSet[int32]()
        let deferredSourceIndices = HashSet[int32](deferredIndices)
        for idx in deferredIndices {
            var paramIndex = MapSourceArgumentToParameter(parameters, ce, idx, offset)
            if paramIndex >= parameters.Length &&
                parameters.Length > 0 &&
                ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1]) {
                paramIndex = parameters.Length - 1
            }
            if paramIndex < 0 || paramIndex >= parameters.Length {
                continue
            }
            try {
                var delegateType = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                if ClrOverloadResolution.IsParamsArrayParameter(parameters[paramIndex]) &&
                    ClrOverloadResolution.GetParamsElementClrType(delegateType) is {} paramsDelegateElem {
                    delegateType = paramsDelegateElem
                }
                if MemberLookup.TryGetExpressionTreeDelegateType(delegateType, out var unwrapped) && unwrapped != nil {
                    delegateType = unwrapped
                }
                if delegateType.GetMethodSafe("Invoke") is {} invoke &&
                    invoke.ReturnType is {} returnType &&
                    !returnType.IsSameAs(typeof(Void)) {
                    CollectMethodGenericParameterPositions(returnType, openMethod, reachable)
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                /* An unreadable parameter cannot prove that its type is inferable. */
            }
        }
        let nonLambdaReferenced = HashSet[int32]()
        if offset == 1 && parameters.Length > 0 {
            CollectMethodGenericParameterPositions(parameters[0].ParameterType, openMethod, nonLambdaReferenced)
        }
        for var srcIdx = 0; srcIdx < ce.Arguments.Count; srcIdx++ {
            if deferredSourceIndices.Contains(srcIdx) {
                continue
            }
            let paramIndex = MapSourceArgumentToParameter(parameters, ce, srcIdx, offset)
            if paramIndex >= 0 && paramIndex < parameters.Length {
                CollectMethodGenericParameterPositions(
                    parameters[paramIndex].ParameterType,
                    openMethod,
                    nonLambdaReferenced
                )
            } else if paramIndex >= parameters.Length &&
                parameters.Length > 0 &&
                ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1]) {
                CollectMethodGenericParameterPositions(
                    parameters[parameters.Length - 1].ParameterType,
                    openMethod,
                    nonLambdaReferenced
                )
            }
        }
        let constraintReferenced = HashSet[int32]()
        for var g = startGenericIndex; g < genericParams.Length; g++ {
            if g < inferred.Length && inferred[g] != nil {
                try {
                    for constraint in genericParams[g].GetGenericParameterConstraints() {
                        CollectMethodGenericParameterPositions(constraint, openMethod, constraintReferenced)
                    }
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    return false
                }
            }
        }
        for var g = startGenericIndex; g < genericParams.Length; g++ {
            if g >= inferred.Length || inferred[g] == nil {
                let tp = genericParams[g]
                let pos = tp.GenericParameterPosition
                if !reachable.Contains(pos) ||
                    nonLambdaReferenced.Contains(pos) ||
                    constraintReferenced.Contains(pos) ||
                    HasClrGenericParameterConstraints(tp) {
                    return false
                }
            }
        }
        return true
    }

    private func HasClrGenericParameterConstraints(tp Type) bool {
        try {
            if (tp.GenericParameterAttributes & GenericParameterAttributes.SpecialConstraintMask) !=
            GenericParameterAttributes.None {
                return true
            }
            if tp.GetGenericParameterConstraints().Length > 0 {
                return true
            }
            if ClrNullability.HasNotNullConstraint(tp) {
                return true
            }
            return false
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return true
        }
    }

    private func CollectMethodGenericParameterPositions(type Type, openMethod MethodInfo, positions HashSet[int32]) {
        if type.IsGenericParameter {
            if type.DeclaringMethod is {} declaringMethod &&
                (
                    object.ReferenceEquals(declaringMethod, openMethod) ||
                        declaringMethod.MetadataToken == openMethod.MetadataToken
                ) {
                positions.Add(type.GenericParameterPosition)
            }
            return
        }
        if type.HasElementType && type.GetElementType() is {} elementType {
            CollectMethodGenericParameterPositions(elementType, openMethod, positions)
            return
        }
        if type.IsGenericType {
            for arg in type.GetGenericArguments() {
                CollectMethodGenericParameterPositions(arg, openMethod, positions)
            }
        }
    }

    private func AreBoundClrMethodConstraintsSatisfied(
        receiverType TypeSymbol?,
        openMethod MethodInfo,
        inferred []TypeSymbol?,
        methodTypeArgs ImmutableArray[TypeSymbol?]
    ) bool {
        if !openMethod.IsGenericMethodDefinition {
            return true
        }
        if receiverType != nil {
            let validated = MemberLookup.ValidateSymbolicMethodConstraintsWithReceiver(
                receiverType,
                openMethod,
                methodTypeArgs
            )
            if !validated.IsDefaultOrEmpty &&
                validated.Any(
                    (symbol TypeSymbol?) -> symbol != nil && MemberLookup.IsSymbolicInferenceConflict(symbol)
                ) {
                return false
            }
        }
        try {
            let genericParams = openMethod.GetGenericArguments()
            let clrTypeArgs = [genericParams.Length]Type
            for var g = 0; g < genericParams.Length; g++ {
                let bound = if g < inferred.Length { inferred[g] } else { default(TypeSymbol?) }
                if bound == nil {
                    clrTypeArgs[g] = genericParams[g]
                    continue
                }
                if MemberLookup.IsSymbolicInferenceConflict(bound) || TypeSymbol.IsByRefLike(bound) {
                    return false
                }
                clrTypeArgs[g] = GetEffectiveArgumentClrTypeForOverloadResolution(bound) ?? genericParams[g]
            }
            if !ClrOverloadResolution.SatisfiesGenericConstraints(openMethod, clrTypeArgs, methodTypeArgs) {
                return false
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        return true
    }

    private func IsNonDeferredClrReceiverApplicable(
        receiver BoundExpression?,
        receiverType TypeSymbol,
        parameter ParameterInfo,
        expectedParam TypeSymbol
    ) bool {
        if expectedParam == TypeSymbol.Error {
            return false
        }
        if parameter.ParameterType.IsByRef {
            let expectedPointee = if expectedParam is ByRefTypeSymbol byRefParam {
                byRefParam.PointeeType
            } else {
                expectedParam
            }
            let receiverRefKind = RefCapabilities.GetParameterRefKind(parameter)
            if receiverRefKind == RefKind.Ref || receiverRefKind == RefKind.Out {
                if receiver == nil {
                    return false
                }
                let isWritableByRef = receiver.Type is ByRefTypeSymbol && !RefCapabilities.IsReadOnlyReference(receiver)
                if !isWritableByRef &&
                    (
                        !IsLvalue(receiver) ||
                            RefCapabilities.IsReadOnlyValueReference(receiver) ||
                            RefCapabilities.IsReadOnlyStorage(receiver)
                    ) {
                    return false
                }
                let actualPointee = if receiver.Type is ByRefTypeSymbol rb {
                    rb.PointeeType
                } else if receiver is BoundAddressOfExpression addrRecv {
                    ByRefStorageMatching.TryGetStorageType(addrRecv, RefKind.Ref) ?? addrRecv.Operand.Type
                } else if TryGetAddressedStorageType(
                    receiver,
                    out var declaredRefStorage,
                    useEffectiveNullability: false
                ) &&
                    declaredRefStorage != TypeSymbol.Error {
                    declaredRefStorage
                } else {
                    receiverType
                }
                return ByRefStorageMatching.IsExactStorageMatch(actualPointee, expectedPointee) != nil
            }
            if RefCapabilities.IsReadOnlyParameterKind(receiverRefKind) {
                return Conversion.Classify(receiverType, expectedPointee).IsImplicit
            }
            return false
        }
        let effectiveExpected = if ClrNullability.HasAllowNull(parameter) {
            NullabilityImportRule.ApplyAllowNullInput(expectedParam)
        } else {
            expectedParam
        }
        return Conversion.Classify(receiverType, effectiveExpected).IsImplicit
    }

    private func IsNonDeferredClrArgumentApplicable(
        argument BoundExpression,
        parameter ParameterInfo,
        expectedParam TypeSymbol,
        applyAllowNull bool = true,
        allParameters []?ParameterInfo = nil,
        call CallExpressionSyntax? = nil,
        allArguments []?BoundExpression = nil,
        argumentOffset int32 = 0,
        sourceIndex int32 = -1,
        receiver BoundExpression? = nil,
        resolveParameterClrType((int32) -> Type?)? = nil,
        allowOpenDeferredLambdaPlaceholder bool = false
    ) bool {
        if expectedParam == TypeSymbol.Error || argument.Type == TypeSymbol.Error {
            return false
        }
        if argument is BoundInterpolatedStringExpression || argument.Syntax is InterpolatedStringExpressionSyntax {
            let expectedTarget = if expectedParam is ByRefTypeSymbol byRefExpected {
                byRefExpected.PointeeType
            } else {
                expectedParam
            }
            let handlerClrType = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                expectedTarget.StripToBareShape(),
                $scope.References,
                allowSymbolicErasure: true
            )
            if handlerClrType != nil {
                var handlerArgs = default(ImmutableArray[BoundExpression])
                var handlerParamMapping = default(ImmutableArray[int32])
                var handlerSourceIndex = sourceIndex
                if allParameters != nil && call != nil && allArguments != nil && sourceIndex >= 0 {
                    let includeReceiverArg = argumentOffset == 1 && receiver != nil
                    let totalArgs = allArguments.Length + if includeReceiverArg { 1 } else { 0 }
                    let argBuilder = ImmutableArray.CreateBuilder[BoundExpression](totalArgs)
                    let mapBuilder = ImmutableArray.CreateBuilder[int32](totalArgs)
                    if includeReceiverArg {
                        argBuilder.Add(receiver!!)
                        mapBuilder.Add(0)
                    }
                    for var i = 0; i < allArguments.Length; i++ {
                        argBuilder.Add(allArguments[i])
                        var mapped = MapSourceArgumentToParameter(allParameters, call, i, argumentOffset)
                        if mapped >= allParameters.Length &&
                            allParameters.Length > 0 &&
                            ClrOverloadResolution.IsParamsArrayParameter(allParameters[allParameters.Length - 1]) {
                            mapped = allParameters.Length - 1
                        }
                        mapBuilder.Add(mapped)
                    }
                    handlerArgs = argBuilder.MoveToImmutable()
                    handlerParamMapping = mapBuilder.MoveToImmutable()
                    if includeReceiverArg {
                        handlerSourceIndex = sourceIndex + 1
                    }
                }
                if InterpolatedStringHandlerInfo.CanBindHandler(
                    handlerClrType,
                    parameter,
                    allParameters,
                    handlerArgs,
                    if argumentOffset == 1 { nil } else { receiver },
                    handlerParamMapping,
                    handlerSourceIndex,
                    argument,
                    resolveParameterClrType: resolveParameterClrType,
                    allowOpenDeferredLambdaPlaceholder: allowOpenDeferredLambdaPlaceholder
                ) {
                    return true
                }
            }
        }
        if parameter.ParameterType.IsByRef {
            let expectedPointee = if expectedParam is ByRefTypeSymbol byRefParam {
                byRefParam.PointeeType
            } else {
                expectedParam
            }
            let paramRefKind = RefCapabilities.GetParameterRefKind(parameter)
            if argument.Syntax is RefArgumentExpressionSyntax refArgSyntax {
                let explicitRefKind = Binder.GetRefKindFromModifier(refArgSyntax.RefKindModifier)
                if explicitRefKind != RefKind.None &&
                    !RefCapabilities.IsCompatibleArgumentRefKind(paramRefKind, explicitRefKind) {
                    return false
                }
                if !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                    RefCapabilities.IsReadOnlyStorage(argument) {
                    return false
                }
            } else if argument is BoundAddressOfExpression || argument is BoundConditionalAddressExpression {
                if !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                    RefCapabilities.IsReadOnlyStorage(argument) {
                    return false
                }
            } else if !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) {
                return false
            }
            if argument is BoundAddressOfExpression{IsUnmanaged: true} unmanagedAddr &&
                RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                Conversion.Classify(unmanagedAddr.Type, expectedPointee).IsImplicit {
                return true
            }
            if ByRefStorageMatching.TryGetStorageType(argument, paramRefKind) is {} storage {
                return ByRefStorageMatching.IsExactStorageMatch(storage, expectedPointee) != nil
            }
            return RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                (
                    (
                        argument.Syntax is InterpolatedStringExpressionSyntax &&
                            IsFormattableStringTargetType(expectedPointee)
                    ) ||
                        conversions.ClassifyArgumentConversion(argument, expectedPointee).IsImplicit ||
                        IsImplicitConstantNarrowingArgument(argument, expectedPointee) ||
                        conversions.CanApplyUserDefinedImplicitArgumentConversion(argument, expectedPointee)
                )
        }
        if argument.Syntax is RefArgumentExpressionSyntax ||
            argument.Type is ByRefTypeSymbol ||
            argument is BoundAddressOfExpression{IsUnmanaged: false} ||
            argument is BoundConditionalAddressExpression {
            return false
        }
        let effectiveExpected = if applyAllowNull && ClrNullability.HasAllowNull(parameter) {
            NullabilityImportRule.ApplyAllowNullInput(expectedParam)
        } else {
            expectedParam
        }
        return (
            argument.Syntax is InterpolatedStringExpressionSyntax && IsFormattableStringTargetType(effectiveExpected)
        ) ||
            conversions.ClassifyArgumentConversion(argument, effectiveExpected).IsImplicit ||
            IsImplicitConstantNarrowingArgument(argument, effectiveExpected) ||
            conversions.CanApplyUserDefinedImplicitArgumentConversion(argument, effectiveExpected)
    }

    private func TryRecordFixedAccessorSignatureBeforeArguments(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        methodName string,
        ce CallExpressionSyntax
    ) {
        if PrefixBindingContext.Current is not{} prefixCut || prefixCut.LaterOverloadsPossible {
            return
        }
        if classSymbol != nil {
            let staticMethods = classSymbol.GetVisibleStaticCandidateMethods(methodName)
            if staticMethods.Count == 1 && !staticMethods[0].IsGenericMethod {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            }
            return
        }
        if receiver?.Type is not{} recvType {
            return
        }
        if string.Equals(methodName, "Invoke", StringComparison.Ordinal) &&
            (recvType is DelegateTypeSymbol || MemberLookupHandleQueries.IsImportedDelegateType(recvType)) {
            if $scope.TryLookupExtensionFunctions(recvType, methodName).IsDefaultOrEmpty {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            }
            return
        }
        if recvType is StructSymbol ||
            recvType is InterfaceSymbol ||
            (
                recvType is TypeParameterSymbol tpRecv &&
                    HasProvenNonNullTypeParameterReceiver(receiver, tpRecv) &&
                    (tpRecv.InterfaceConstraint != nil || tpRecv.ClassConstraint is StructSymbol)
            ) {
            var instanceMethods = MemberLookup.CollectSourceInstanceMethods(recvType, methodName)
            if recvType is InterfaceSymbol ifaceRecv && IsInsideSameInterface(ifaceRecv.Definition ?? ifaceRecv) {
                let privateOverloads = ifaceRecv.GetPrivateMethods(methodName)
                if privateOverloads.Length > 0 {
                    instanceMethods = instanceMethods.AddRange(privateOverloads)
                }
            }
            if instanceMethods.Length == 1 &&
                !instanceMethods[0].IsGeneric &&
                !HasAnyExtensionCandidateForName(recvType, methodName) {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            } else if instanceMethods.Length == 0 &&
                recvType is StructSymbol structRecv &&
                !HasAnyExtensionCandidateForName(recvType, methodName) {
                var defaultCount = 0
                var singleDefault FunctionSymbol? = nil
                for current in structRecv.GetHierarchy() {
                    for iface in current.Interfaces {
                        if iface == nil {
                            continue
                        }
                        let candidates = TypeMemberModel.GetMethods(
                            iface,
                            methodName,
                            MemberQuery.Instance(MemberKinds.Method)
                        )
                        for var i = 0; i < candidates.Length; i++ {
                            if InterfaceSymbol.HasDefaultBody(candidates[i]) {
                                defaultCount++
                                if defaultCount == 1 {
                                    singleDefault = candidates[i]
                                } else {
                                    break
                                }
                            }
                        }
                        if defaultCount > 1 {
                            break
                        }
                    }
                    if defaultCount > 1 {
                        break
                    }
                }
                if defaultCount == 1 && singleDefault != nil && !singleDefault.IsGeneric {
                    PrefixBindingContext.AddFixedSignatureCall(ce)
                } else if defaultCount == 0 {
                    let inheritedBaseClr = GetInheritedClrBaseType(structRecv, $scope.References) ?? typeof(object)
                    let inheritedCandidates = List[MethodInfo](
                        MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(inheritedBaseClr, methodName)
                    )
                    for protectedCandidate in CollectBaseClrMethodCandidates(inheritedBaseClr, methodName) {
                        if !MemberLookup.HasSameSignature(inheritedCandidates, protectedCandidate) {
                            inheritedCandidates.Add(protectedCandidate)
                        }
                    }
                    if inheritedCandidates.Count == 1 && !inheritedCandidates[0].IsGenericMethod {
                        PrefixBindingContext.AddFixedSignatureCall(ce)
                    }
                }
            }
            return
        }
        var effectiveRecvType = recvType
        if TryNormalizeSymbolicEnumerableReceiver(recvType, out var normalizedRecv) {
            effectiveRecvType = normalizedRecv
        }
        let recvClr Type? = if effectiveRecvType is TypeParameterSymbol tpClr &&
            HasProvenNonNullTypeParameterReceiver(receiver, tpClr) {
            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                tpClr.ClrInterfaceConstraint ?? tpClr.ClassConstraint,
                $scope.References,
                allowSymbolicErasure: true
            )
        } else {
            CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                effectiveRecvType,
                $scope.References,
                allowSymbolicErasure: true
            )
        }
        if recvClr != nil {
            var probeCount = 0
            var singleMethod MethodInfo? = nil
            for probe in this.memberLookup.CollectImportedMethodProbes(
                nil,
                recvClr,
                methodName,
                includeExtensions: true
            ) {
                probeCount += probe.Methods.Count
                if probeCount == 1 && probe.Methods.Count == 1 {
                    singleMethod = probe.Methods[0]
                }
                if probeCount > 1 {
                    break
                }
            }
            if probeCount == 1 &&
                singleMethod != nil &&
                !singleMethod.IsGenericMethod &&
                $scope.TryLookupExtensionFunctions(recvType, methodName).IsDefaultOrEmpty {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            }
        }
    }

    private func BindAccessorCallCore(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        methodName string,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        argumentNames ImmutableArray[string],
        arguments ImmutableArray[BoundExpression],
        receiverSyntax ExpressionSyntax?,
        receiverStart int32?,
        hasUnresolvedTypeArguments bool = false,
        ordinaryTargetTypedBlockSlots List[
            (Slot int32, Syntax ExpressionSyntax, ArgName string?, HadConflict bool)
        ]? = nil,
        retryMixedInStorage bool = false
    ) BoundExpression {
        var receiver = receiver
        var arguments = arguments
        if !ValidateNativeSharingArguments(classSymbol, methodName, arguments, ce) {
            return BoundErrorExpression(ce)
        }
        if classSymbol != nil {
            var staticMissingAssemblyRef MissingAssemblyReferenceInfo? = nil
            var staticMissingArgHierarchyType Type? = nil
            var staticMissingConstraintMethod MethodInfo? = nil
            var staticDefaultConstructorFailure ClrOverloadResolution.DefaultConstructorConstraintFailure? = nil
            if !hasUnresolvedTypeArguments &&
                classSymbol.TryLookupNativeFunction(
                    methodName,
                    ce,
                    arguments,
                    out var staticFn,
                    out var staticMapping,
                    out var staticAmbiguous,
                    out var staticAmbiguousMethods,
                    out var staticIsExpanded,
                    out staticMissingAssemblyRef,
                    out staticMissingArgHierarchyType,
                    out staticMissingConstraintMethod,
                    out staticDefaultConstructorFailure,
                    out var staticEffectiveArguments,
                    explicitTypeArgs,
                    typeArgSymbols,
                    $scope.References!!.MapClrTypeToReferences,
                    if argumentNames.IsDefault {
                        default(IReadOnlyList[string]?)
                    } else {
                        cast[IReadOnlyList[string]](argumentNames)
                    },
                    func(closed MethodInfo, isExpanded bool, vector ImmutableArray[TypeSymbol])(
                        RefinedArgs ImmutableArray[TypeSymbol],
                        MethodGroupSlots ImmutableArray[bool]
                    ) {
                        // `argumentNames!` below: the ternary's `IsDefault` arm
                        // already routes a default array to `null`; that branch
                        // only runs once `argumentNames` is known non-default, so
                        // the cast to `IReadOnlyList<string?>` widens the element
                        // type's static nullability (a `string` element read back
                        // as `string?`) — it does not introduce an actual null the
                        // array doesn't already hold.
                        let refinedArgs = RefineSymbolicArgsForMethodGroups(
                            closed,
                            arguments,
                            vector,
                            receiverArgCount: 0,
                            isExpanded: isExpanded,
                            argumentNames: if argumentNames.IsDefault {
                                default(IReadOnlyList[string?]?)
                            } else {
                                cast[IReadOnlyList[string?]](argumentNames)
                            },
                            parameterMapping: default(ImmutableArray[int32]),
                            methodGroupSlots: out var groupSlots,
                            declaringTypeSymbol: classSymbol.ConstructedReceiver ??
                                classSymbol.SymbolicReceiver ??
                                receiver?.Type
                        )
                        // Issue #4133 (hot-core translation guard finding): see
                        // MergeMethodGroupArgumentSlots's doc.
                        groupSlots = MergeMethodGroupArgumentSlots(
                            arguments,
                            receiverArgCount: 0,
                            refinedArgs.Length,
                            groupSlots
                        )
                        return (refinedArgs, groupSlots)
                    },
                    nativeConversions: conversions
                ) {
                if TryReportMissingAssemblyReferenceForMember(
                    ce.Location,
                    classSymbol.ClassType,
                    methodName,
                    isStatic: true,
                    callArgCount: arguments.Length,
                    explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                    checkHierarchy: false,
                    maxLevel: staticFn.Method.DeclaringType ?? classSymbol.ClassType,
                    canAccessProtectedOf: classSymbol.IsFamilyAccessible,
                    includeDataMembers: true
                ) {
                    return BoundErrorExpression(ce)
                }
                // Issue #1538: now that the imported static overload is chosen,
                // re-bind any inline `out var`/`out let`/`out _` placeholders
                // against the resolved by-ref parameter so the synthesized local
                // is declared with the inferred (substituted) pointee type and
                // leaks into the enclosing block scope. Without this the
                // placeholder (an Error-typed address-of) would flow into the
                // parameter-conversion path below and the inline-declared local
                // would never exist for the rest of the body. Static calls have
                // no value receiver, but the constructed container still supplies
                // type arguments (including native slice element nullability).
                arguments = RebindInlineOutVarArguments(
                    ce,
                    staticEffectiveArguments,
                    staticFn.Method,
                    staticMapping,
                    classSymbol.SymbolicReceiver ?? receiver?.Type,
                    typeArgSymbols
                )
                // Recover symbolic generic arguments before params expansion so
                // the synthesized array uses the real element type rather than
                // a live-reflection constraint placeholder.
                let staticSymbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
                    receiverType: nil,
                    ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
                )
                // Issue #3712 (static calls): the same method-group refinement
                // the extension- and instance-call paths apply — a user method
                // group reaches the vector without a natural type, so its
                // same-compilation return type would otherwise be lost and the
                // call closed over `object` (`Array.ConvertAll` then reports
                // GS0155 against the real element type).
                let refinedStaticSymbolicArgs = RefineSymbolicArgsForMethodGroups(
                    staticFn.Method,
                    arguments,
                    staticSymbolicArgs,
                    receiverArgCount: 0,
                    isExpanded: staticIsExpanded,
                    argumentNames: if argumentNames.IsDefault {
                        default(IReadOnlyList[string?]?)
                    } else {
                        cast[IReadOnlyList[string?]](argumentNames)
                    },
                    parameterMapping: staticMapping,
                    methodGroupSlots: out var staticMethodGroupArgumentSlots,
                    declaringTypeSymbol: classSymbol.ConstructedReceiver ??
                        classSymbol.SymbolicReceiver ??
                        receiver?.Type
                )
                // Issue #4133 (hot-core translation guard finding): see
                // MergeMethodGroupArgumentSlots's doc.
                staticMethodGroupArgumentSlots = MergeMethodGroupArgumentSlots(
                    arguments,
                    receiverArgCount: 0,
                    refinedStaticSymbolicArgs.Length,
                    staticMethodGroupArgumentSlots
                )
                let staticSymbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                    staticFn.Method,
                    typeArgSymbols,
                    refinedStaticSymbolicArgs,
                    staticIsExpanded,
                    if argumentNames.IsDefault {
                        default(IReadOnlyList[string?]?)
                    } else {
                        cast[IReadOnlyList[string?]](argumentNames)
                    },
                    staticMethodGroupArgumentSlots
                )
                let staticTypeArgSymbolsForCall = if !staticSymbolicTypeArgs.IsDefault {
                    staticSymbolicTypeArgs
                } else {
                    AsNullableElements(typeArgSymbols)
                }
                // Issue #6296: enforce receiver-aware method generic constraints
                // through the same canonical helper used in overload applicability,
                // covering both explicit generic receivers and inherited closed
                // declaring owners (e.g. `ObjectHost : Host<object>`).
                let staticDeclaringReceiver = classSymbol.ConstructedReceiver ??
                    classSymbol.SymbolicReceiver ??
                    TypeSymbol.FromClrTypeWithoutNullability(classSymbol.ClassType, NullabilityFreeReason.TypeStructure)
                let validatedStaticTypeArgs = MemberLookup.ValidateSymbolicMethodConstraintsWithReceiver(
                    staticDeclaringReceiver,
                    staticFn.Method,
                    staticTypeArgSymbolsForCall,
                    out var receiverDefaultConstructorFailure
                )
                if !validatedStaticTypeArgs.IsDefaultOrEmpty &&
                    validatedStaticTypeArgs.Any(
                        (symbol TypeSymbol?) -> symbol != nil && MemberLookup.IsSymbolicInferenceConflict(symbol)
                    ) {
                    if TryReportDefaultConstructorConstraintFailure(receiverDefaultConstructorFailure, ce) {
                        return BoundErrorExpression(ce)
                    }
                    Diagnostics.ReportUnableToFindFunction(ce.Location, methodName)
                    return BoundErrorExpression(ce)
                }
                // Issue #1330 / #4627: when the receiver is a generic type constructed
                // over an in-scope generic type parameter or source type (`Comparer[TResult]`,
                // `ImmutableArray[TypeSymbol]`), bind the static call symbolically —
                // substituting both the receiver's symbolic arguments and any inferred
                // or explicit method type arguments through the resolved method's
                // parameter and return types.
                if classSymbol.SymbolicReceiver != nil &&
                    argumentNames.IsDefault &&
                    !staticIsExpanded &&
                    staticMapping.IsDefault &&
                    TryBindSymbolicImportedStaticCall(
                        ce,
                        classSymbol,
                        staticFn,
                        arguments,
                        staticTypeArgSymbolsForCall,
                        out var symbolicStaticCall
                    ) {
                    return symbolicStaticCall
                }
                let staticParameters = staticFn.Method.GetParameters()
                let staticDownstreamMapping = if staticIsExpanded {
                    default(ImmutableArray[int32])
                } else {
                    staticMapping
                }
                // Issue #1325 / #1471: recover the symbolic method type-argument
                // vector before parameter conversion so a bare `default`
                // argument closed over an open type parameter (e.g.
                // `Task.FromResult[T?](default)`) materialises against the real
                // type parameter instead of the erased `object` placeholder.
                // Issue #1512: computed BEFORE the delegate rebind so a lambda
                // argument whose return is a method type parameter recovers its
                // symbolic delegate target rather than erasing to `object`.
                // Issue #1638: shared CLR call-argument-construction pipeline
                // (interpolation rebind → handler args → delegate rebind →
                // parameter conversions). Issue #889: void-izes value-returning
                // func/arrow literals passed to void-returning delegate
                // parameters (System.Action / Action<...>), mirroring the
                // instance path. Issue #506 follow-up: ensures value-type →
                // object boxing fires for fixed-arity CLR static calls (e.g.
                // `String.Format("{0}", 42)` selecting the fixed `(string,
                // object)` overload).
                var staticConvertedArgs ImmutableArray[BoundExpression]
                var staticHandlerPrelude ImmutableArray[BoundStatement]
                var staticArguments ImmutableArray[BoundExpression]
                {
                    let staticCallReceiverType = classSymbol.ConstructedReceiver ??
                        classSymbol.SymbolicReceiver ??
                        receiver?.Type
                    using let _ = Diagnostics.PushCallDiagnosticContext(
                        DiagnosticBag.CallDiagnosticContext(
                            callText: ce.Location.Text,
                            callSpan: ce.Location.Span,
                            calleeName: methodName,
                            calleeMethod: staticFn.Method,
                            receiverMemberNode: ce,
                            receiverSyntax: receiverSyntax,
                            receiverStart: receiverStart,
                            receiverType: staticCallReceiverType,
                            clrReceiverType: if staticCallReceiverType == nil {
                                classSymbol.ClassType
                            } else {
                                default(Type?)
                            },
                            symbolicDeclaringType: staticCallReceiverType,
                            symbolicMethodTypeArguments: staticTypeArgSymbolsForCall
                        )
                    )
                    staticConvertedArgs = BuildResolvedClrCallArguments(
                        arguments,
                        ce.Arguments,
                        staticParameters,
                        staticMapping,
                        receiver: nil,
                        ce.Location,
                        ce,
                        ClrCallDelegateRebindMode.Full,
                        out staticHandlerPrelude,
                        out _,
                        method: staticFn.Method,
                        receiverType: staticCallReceiverType,
                        symbolicMethodTypeArgs: staticTypeArgSymbolsForCall,
                        isExpanded: staticIsExpanded
                    )
                    staticArguments = OverloadResolver.BuildOrderedCallArguments(
                        staticConvertedArgs,
                        staticDownstreamMapping,
                        staticParameters,
                        method: staticFn.Method,
                        receiverType: staticCallReceiverType,
                        symbolicMethodTypeArgs: staticTypeArgSymbolsForCall,
                        callerInfo: CallerInfo.ForClrCall(
                            ce.Location,
                            getCurrentFunction(),
                            staticParameters,
                            ce.Arguments,
                            staticDownstreamMapping
                        )
                    )
                }
                let refKinds = ComputeArgumentRefKinds(staticParameters)
                overloads.ValidateRefArguments(staticArguments, refKinds, methodName, ce.Location, staticParameters)
                // Issue #3868: the narrow #1330 path above declines params-
                // expanded, defaulted and named-argument shapes, but the
                // PARENT INSTANTIATION is not optional — a static call on
                // `Verifier[X]` where `X` is a same-compilation user type must
                // still be parented at the constructed `Verifier<X>` TypeSpec.
                // Falling through with no container emitted the type-erased
                // `Verifier<object>::M(...)`, which compiles clean, fails
                // ilverify with UnsatisfiedMethodParentInst and throws
                // TypeLoadException ("GenericArguments[0], 'System.Object' …
                // violates the constraint of type parameter") the first time
                // the method runs. Arguments and the return were bound against
                // the erased closed method, which is exactly what the emitted
                // signature encodes, so carrying the symbolic container changes
                // only the parent token.
                // ADR-0056 §1 / issue #4350: ref-returning static CLR calls
                // auto-dereference like instance members and indexers.
                var staticCall = ConversionClassifier.AutoDereferenceRefReturn(
                    BoundImportedCallExpression(
                        ce,
                        staticFn,
                        staticArguments,
                        refKinds,
                        staticTypeArgSymbolsForCall,
                        classSymbol.SymbolicReceiver
                    )
                )
                staticCall = CompleteImportedSuspendingCall(staticCall, staticFn.Method, ce.Location)
                return WrapWithHandlerPrelude(staticCall, staticHandlerPrelude, ce)
            }
            if staticAmbiguous {
                // Issue #505: surface the competing candidate signatures so the
                // caller can pick a disambiguation (typically an explicit
                // type-argument list).
                Diagnostics.ReportAmbiguousOverload(
                    ce.Location,
                    methodName,
                    staticAmbiguousMethods.Length,
                    staticAmbiguousMethods.Select(ClrOverloadResolution.FormatMethodSignature)
                )
                return BoundErrorExpression(nil)
            }
            // Issue #3970: a public static field or property whose type is a
            // CLR delegate (e.g. `static let Cb Func[string] = ...`) is
            // invokable through the same call syntax used on a variable —
            // `Reg.Cb()`. Static method lookup above only consulted methods
            // named `Cb`, so the delegate member would otherwise miss. This
            // is the static counterpart of the instance delegate-member
            // fallback in BindAccessorCall and must run before the nested-
            // type-constructor and "cannot find function" fallbacks below.
            if TryBindClrStaticDelegateMemberInvocation(
                classSymbol,
                methodName,
                arguments,
                ce,
                argumentNames,
                out var staticDelegateMemberCall,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
            ) {
                return staticDelegateMemberCall
            }
            // Issue #569: when no static/instance method matches, check whether
            // the call identifier names a nested type of the outer class. If so,
            // bind as a constructor invocation — this unifies the call-expression
            // path with the type-clause path that #526 already fixed.
            if TryBindNestedTypeConstructorCall(
                classSymbol,
                ce,
                out var nestedCtorResult,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                argumentsAlreadyBound: true
            ) {
                return nestedCtorResult
            }
            let hasPriorArgumentError = arguments.Any(
                (argument BoundExpression) -> argument.Type == TypeSymbol.Error &&
                    !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument) &&
                    !(argument is BoundDefaultExpression) &&
                    argument is not BoundErrorExpression{IsDeferredUntargetedCallArgument: true} &&
                    !IsDeferredBranchyArgumentPlaceholder(argument, out _)
            )
            // Check missing ordinary static members, hierarchy, and recorded constraint failures
            // before falling back to imported static extensions (including retargeted retries) (#6425).
            if !hasUnresolvedTypeArguments {
                if TryReportMissingAssemblyReferenceForMember(
                    ce.Location,
                    classSymbol.ClassType,
                    methodName,
                    isStatic: true,
                    callArgCount: arguments.Length,
                    explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                    canAccessProtectedOf: classSymbol.IsFamilyAccessible,
                    includeDataMembers: true
                ) ||
                    TryReportMissingAssemblyReferenceForMember(
                        ce.Location,
                        classSymbol.ClassType,
                        methodName,
                        isStatic: false,
                        callArgCount: -1,
                        checkHierarchy: false,
                        canAccessProtectedOf: classSymbol.IsFamilyAccessible,
                        includeDataMembers: true
                    ) {
                    return BoundErrorExpression(nil)
                }
                if staticMissingAssemblyRef is {} staticMissingBeforeExt {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        staticMissingBeforeExt.TypeName,
                        staticMissingBeforeExt.AssemblyName
                    )
                    return BoundErrorExpression(nil)
                }
                if staticMissingConstraintMethod != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                        staticMissingConstraintMethod,
                        $scope.References,
                        out var staticConstraintMissingBeforeExt
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        staticConstraintMissingBeforeExt.TypeName,
                        staticConstraintMissingBeforeExt.AssemblyName
                    )
                    return BoundErrorExpression(nil)
                }
                if staticMissingArgHierarchyType != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                        staticMissingArgHierarchyType,
                        $scope.References,
                        out var staticArgMissingBeforeExt
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        staticArgMissingBeforeExt.TypeName,
                        staticArgMissingBeforeExt.AssemblyName
                    )
                    return BoundErrorExpression(nil)
                }
            }
            // Try imported static extension methods before terminal type-argument or named-argument diagnostics
            // on the receiver type while preserving precedence for resolved ordinary static members (#6335).
            if !hasUnresolvedTypeArguments {
                var ordinaryBlockConflictBlocksStaticExtension = false
                if ordinaryTargetTypedBlockSlots != nil && ordinaryTargetTypedBlockSlots.Count > 0 {
                    let blockSlotSet = HashSet[int32]()
                    var anyConflict = false
                    for entry in ordinaryTargetTypedBlockSlots {
                        blockSlotSet.Add(entry.Slot)
                        if entry.HadConflict {
                            anyConflict = true
                        }
                    }
                    if anyConflict &&
                        HasOrdinaryStaticCandidateApplicableOnNonBlockArguments(
                            classSymbol,
                            methodName,
                            arguments,
                            argumentNames,
                            blockSlotSet
                        ) {
                        ordinaryBlockConflictBlocksStaticExtension = true
                    }
                }
                if !hasPriorArgumentError &&
                    !ordinaryBlockConflictBlocksStaticExtension &&
                    TryBindImportedStaticExtensionCall(
                        classSymbol,
                        methodName,
                        arguments,
                        ce,
                        explicitTypeArgs,
                        typeArgSymbols,
                        argumentNames,
                        out var staticExtCall
                    ) {
                    return staticExtCall
                }
                if ordinaryTargetTypedBlockSlots != nil && ordinaryTargetTypedBlockSlots.Count > 0 {
                    var nonBlockHasPriorError = false
                    for var i = 0; i < arguments.Length; i++ {
                        let arg = arguments[i]
                        if arg.Type == TypeSymbol.Error &&
                            !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arg) &&
                            !(arg is BoundDefaultExpression) &&
                            !IsDeferredBranchyArgumentPlaceholder(arg, out _) {
                            let isOrdinaryBlockSlot = ordinaryTargetTypedBlockSlots.Any(
                                (entry(Slot int32, Syntax ExpressionSyntax, ArgName string?, HadConflict bool)) ->
                                entry.Slot == i
                            )
                            if !isOrdinaryBlockSlot {
                                nonBlockHasPriorError = true
                                break
                            }
                        }
                    }
                    if !nonBlockHasPriorError &&
                        TryRetryStaticExtensionCallWithRetargetedBlocks(
                            classSymbol,
                            methodName,
                            arguments,
                            ce,
                            explicitTypeArgs,
                            typeArgSymbols,
                            argumentNames,
                            ordinaryTargetTypedBlockSlots,
                            out var retargetedStaticExtCall
                        ) &&
                        retargetedStaticExtCall != nil {
                        return retargetedStaticExtCall
                    }
                }
            }
            // Issue #1833: a value-type-erased type argument (a concrete
            // non-enum struct, or a bare `[T struct]` type parameter) explicitly
            // supplied to a generic BCL method whose type parameter carries an
            // `Enum` (or any other concrete) base-class constraint is now
            // rejected by `SatisfiesGenericConstraints`, so the candidate above
            // was silently dropped exactly like any other inapplicable overload.
            // Report the specific constraint violation here — before falling
            // back to the generic "cannot find function" diagnostic — so the
            // caller gets a clear bind-time error instead of only discovering
            // the problem at CLR verification.
            if TryReportDefaultConstructorConstraintFailure(staticDefaultConstructorFailure, ce) {
                return BoundErrorExpression(nil)
            }
            if explicitTypeArgs != nil &&
                TryReportGenericValueTypeBaseConstraintViolation(
                    classSymbol.ClassType,
                    methodName,
                    explicitTypeArgs,
                    typeArgSymbols,
                    ce.Location
                ) {
                return BoundErrorExpression(nil)
            }
            if ce.TypeArgumentList is {} staticTypeArgumentList &&
                TryHandleFailedClrMethodTypeArguments(
                    ce,
                    classSymbol.GetVisibleStaticCandidateMethods(methodName),
                    default(IReadOnlyList[MethodInfo]?),
                    staticTypeArgumentList,
                    methodName,
                    arguments.Length,
                    hasUnresolvedTypeArguments
                ) {
                return BoundErrorExpression(nil)
            }
            // An argument that already failed to bind cannot participate in
            // overload resolution. Preserve its primary diagnostic instead of
            // adding a misleading "cannot find function" cascade at this call.
            //
            // Issue #4171: an UNRESOLVED bare method group (e.g. a static CLR
            // method reference passed where a delegate parameter's type
            // depends on generic inference — `Pick(items, Handler)` closing
            // `Action[Action[T]]` over an inferred `T`) is NOT a prior
            // failure. `ClrOverloadResolution.IsUnresolvedMethodGroupArgument`
            // deliberately types it `TypeSymbol.Error` as a "defer me" sentinel
            // (see that method's doc) — no diagnostic was ever reported for it.
            // When resolution reaches here with no candidate accepting the
            // call (e.g. because the group's own parameter type does not
            // actually satisfy the delegate slot after the type argument is
            // correctly inferred — the doubly-nested contravariant case naive
            // resolution cannot determine a concrete answer for), the OLD
            // unconditional bailout silently swallowed the failure: the call
            // returned an error expression with NO diagnostic ever reported,
            // so the caller's declared type became the bare `TypeSymbol.Error`
            // sentinel unnoticed, and it later reached the emitter, which
            // crashed with an internal GS9998 trying to encode a signature for
            // it. Only treat a REAL prior failure (any other Error-typed
            // argument) as already-diagnosed; an unresolved method group must
            // still fall through to the "cannot find function" diagnostic
            // below so the failure is reported once, cleanly, here.
            if hasPriorArgumentError {
                if arguments.Any(
                    (argument BoundExpression) -> argument is BoundErrorExpression{InvalidLambdaReturns: true}
                ) {
                    let _ = TryReportSoleClrCandidateMismatch(
                        classSymbol.GetVisibleStaticCandidateMethods(methodName),
                        arguments,
                        ce,
                        methodName,
                        argumentNames,
                        classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver
                    )
                }
                return BoundErrorExpression(ce)
            }
            // Issue #343: a named-argument call that resolves to no candidate
            // is most actionably explained by the first unknown name (if any),
            // since the missing parameter is the prevailing cause.
            if !argumentNames.IsDefault &&
                overloads.TryReportUnknownNamedArgumentForClr(
                    classSymbol.ClassType,
                    methodName,
                    BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public,
                    ce,
                    argumentNames
                ) {
                return BoundErrorExpression(nil)
            }
            if TryReportValueNullableByRefArgument(
                ce,
                arguments,
                classSymbol.ClassType,
                methodName,
                classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver ?? receiver?.Type,
                typeArgSymbols
            ) {
                return BoundErrorExpression(nil)
            }
            if hasUnresolvedTypeArguments &&
                TryReportMissingAssemblyReferenceForMember(
                    ce.Location,
                    classSymbol.ClassType,
                    methodName,
                    isStatic: true,
                    callArgCount: arguments.Length,
                    explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                    canAccessProtectedOf: classSymbol.IsFamilyAccessible,
                    includeDataMembers: true
                ) {
                return BoundErrorExpression(nil)
            }
            let staticReceiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
                ce,
                receiverSyntax,
                receiverStart,
                ce.Location.Text
            )
            let staticReceiverType = classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver ?? receiver?.Type
            let staticDeferredCandidates = ClrTypeUtilities
                .SafeGetMethods(
                    classSymbol.ClassType,
                    BindingFlags.Public | BindingFlags.Static | BindingFlags.FlattenHierarchy
                )
                .Where((m MethodInfo) -> string.Equals(m.Name, methodName, StringComparison.Ordinal))
                .ToList()
            if TryReportDeferredBranchyClrCallFailure(
                staticDeferredCandidates,
                arguments,
                ce,
                argumentNames,
                staticReceiverType,
                typeArgSymbols
            ) {
                return BoundErrorExpression(nil)
            }
            if TryReportSoleClrCandidateMismatch(
                staticDeferredCandidates,
                arguments,
                ce,
                methodName,
                argumentNames,
                staticReceiverType
            ) {
                return BoundErrorExpression(nil)
            }
            let missing = DiagnosticPayloads.ForMissingFunction(
                methodName,
                staticReceiverSpan,
                staticReceiverType,
                clrReceiverType: if staticReceiverType == nil { classSymbol.ClassType } else { default(Type?) }
            )
            Diagnostics.ReportInapplicableCall(
                ce,
                () -> Diagnostics.ReportUnableToFindFunction(ce.Location, methodName, missing)
            )
            return BoundErrorExpression(nil)
        }
        // Issue #1320: normalize a sequence[T]/asyncsequence[T] or user-element
        // array receiver (whose ClrType is null during binding) to its erased
        // CLR shape so the shared CLR-instance member-lookup path below resolves
        // its enumerable surface (GetEnumerator, ...) uniformly with an
        // explicitly-typed IEnumerable[T] parameter and a primitive-element
        // receiver. The bound call keeps the original receiver expression.
        var effectiveReceiverType = receiver?.Type
        if receiver?.Type != nil &&
            TryNormalizeSymbolicEnumerableReceiver(receiver.Type, out var normalizedReceiverType) {
            effectiveReceiverType = normalizedReceiverType
        }
        let effectiveReceiverClr = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
            effectiveReceiverType,
            $scope.References,
            allowSymbolicErasure: true
        )
        if receiver == nil || effectiveReceiverType == nil || effectiveReceiverClr == nil {
            // ADR-0059 / issue #255: a value of a user-declared named delegate
            // type supports member-style invocation `del.Invoke(args)` (same as
            // any CLR delegate). Lower to a BoundIndirectCallExpression whose
            // function shape mirrors the delegate's declared signature; the
            // emitter recognises a DelegateTypeSymbol target and dispatches
            // through the delegate's runtime-implemented Invoke MethodDef.
            if receiver != nil &&
                receiver.Type is DelegateTypeSymbol delRecv &&
                string.Equals(methodName, "Invoke", StringComparison.Ordinal) {
                return BindNamedDelegateInvokeCall(receiver, delRecv, arguments, ce)
            }
            let deferredSource = DeferredSourceCallCandidates()
            // Phase 3.B.4: dispatch to a user-defined interface method when
            // the static receiver type is an interface.
            if receiver != nil && receiver.Type is InterfaceSymbol ifaceRecv {
                var ifaceOverloads = TypeMemberModel.GetMethods(
                    ifaceRecv,
                    methodName,
                    MemberQuery.Instance(MemberKinds.Method)
                )
                // ADR-0090 / issue #756: private interface helpers are visible
                // ONLY when the call is made from inside another member of the
                // same interface declaration. Both instance and static
                // members of the same interface qualify (a private static
                // helper can be called from a static-virtual default body on
                // the same interface, etc.). When the current function's
                // ReceiverType / StaticOwnerType points at the same
                // InterfaceSymbol — including the generic-definition or any
                // constructed instance — widen the candidate set with the
                // private overloads.
                let owningIfaceDef = ifaceRecv.Definition ?? ifaceRecv
                if IsInsideSameInterface(owningIfaceDef) {
                    let privateOverloads = ifaceRecv.GetPrivateMethods(methodName)
                    if privateOverloads.Length > 0 {
                        ifaceOverloads = ifaceOverloads.AddRange(privateOverloads)
                    }
                } else if ifaceOverloads.Length == 0 {
                    // Probe the private bucket so we can give a precise
                    // visibility diagnostic instead of the generic "method
                    // not found" channel.
                    let probePriv = ifaceRecv.GetPrivateMethods(methodName)
                    if probePriv.Length > 0 {
                        Diagnostics.ReportPrivateInterfaceMemberNotAccessible(
                            ce.Location,
                            owningIfaceDef.Name,
                            methodName
                        )
                        return BoundErrorExpression(nil)
                    }
                }
                if ifaceOverloads.Length > 0 &&
                    TryBindSourceInstanceOverloads(
                        receiver,
                        ifaceOverloads,
                        ifaceRecv,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        typeArgSymbols,
                        hasUnresolvedTypeArguments,
                        constrainedTp: nil,
                        deferredSource,
                        out var ifaceCallResult
                    ) {
                    return ifaceCallResult
                }
            }
            // Issue #1052 (was Phase 4.2b / ADR-0020 sealed-only): dispatch
            // through a type parameter's user-declared interface constraint,
            // just as if the receiver were typed as the interface itself. The
            // constrained type parameter is threaded into the bound call so the
            // emitter produces a verifiable `constrained. !!T  callvirt` sequence
            // rather than a bare `callvirt` on the unboxed value.
            if receiver != nil &&
                receiver.Type is TypeParameterSymbol tpRecv &&
                tpRecv.InterfaceConstraint != nil &&
                HasProvenNonNullTypeParameterReceiver(receiver, tpRecv) {
                let tpOverloads = MemberLookup.CollectSourceInstanceMethods(tpRecv, methodName)
                if tpOverloads.Length > 0 &&
                    TryBindSourceInstanceOverloads(
                        receiver,
                        tpOverloads,
                        receiver.Type,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        typeArgSymbols,
                        hasUnresolvedTypeArguments,
                        constrainedTp: tpRecv,
                        deferredSource,
                        out var tpIfaceCallResult
                    ) {
                    return tpIfaceCallResult
                }
            }
            // Issue #1056: dispatch through a type parameter's base-class
            // constraint, just as if the receiver were typed as the base class
            // itself (e.g. `x.Speak()` where `x : T` and `T : Animal`). The
            // constrained type parameter is threaded into the bound call so the
            // emitter produces a verifiable `constrained. !!T  callvirt
            // Animal::Speak()` sequence. The `constrained.` prefix is required
            // even though `T` is a reference type: a bare `callvirt` on the
            // unboxed `!!T` value is rejected by the verifier (StackUnexpected),
            // because the static stack type is `!!T`, not the base class. Unlike
            // the interface paths the method token is the class's own MethodDef
            // (resolved by EmitUserInstanceCall when the constraint type is not
            // an interface), so no interface MemberRef is produced.
            if receiver != nil &&
                receiver.Type is TypeParameterSymbol tpClassRecv &&
                HasProvenNonNullTypeParameterReceiver(receiver, tpClassRecv) {
                let tpClassConstraint StructSymbol? = tpClassRecv.ClassConstraint as StructSymbol
                if tpClassConstraint != nil {
                    let tpClassOverloads = MemberLookup.CollectSourceInstanceMethods(tpClassRecv, methodName)
                    if tpClassOverloads.Length > 0 &&
                        TryBindSourceInstanceOverloads(
                            receiver,
                            tpClassOverloads,
                            receiver.Type,
                            methodName,
                            arguments,
                            ce,
                            argumentNames,
                            typeArgSymbols,
                            hasUnresolvedTypeArguments,
                            constrainedTp: tpClassRecv,
                            deferredSource,
                            out var tpClassCallResult
                        ) {
                        return tpClassCallResult
                    }
                }
            }
            // Issue #943 / #3394: dispatch through a type parameter's imported
            // CLR interface or base-class constraint. Both shapes require a
            // constrained call because the receiver's stack type remains !!T.
            if receiver != nil &&
                receiver.Type is TypeParameterSymbol tpClrRecv &&
                HasProvenNonNullTypeParameterReceiver(receiver, tpClrRecv) &&
                TryBindImportedInterfaceOrConstraintCall(
                    receiver,
                    tpClrRecv,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var constrainedCall,
                    explicitTypeArgs: explicitTypeArgs,
                    typeArgSymbols: typeArgSymbols,
                    hasUnresolvedTypeArguments: hasUnresolvedTypeArguments
                ) {
                return constrainedCall
            }
            // Phase 3.B.3 sub-step 2b: dispatch to a user-defined class method
            // if receiver is a user struct symbol.
            if receiver != nil && receiver.Type is StructSymbol userClass {
                let userOverloads = MemberLookup.CollectSourceInstanceMethods(userClass, methodName)
                if !hasUnresolvedTypeArguments &&
                    TryBindCloserImportedOverrideTier(
                        receiver,
                        userClass,
                        userOverloads,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        explicitTypeArgs,
                        typeArgSymbols,
                        out var closerImportedCall
                    ) {
                    return closerImportedCall
                }
                if userOverloads.Length > 0 &&
                    TryBindSourceInstanceOverloads(
                        receiver,
                        userOverloads,
                        receiver.Type,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        typeArgSymbols,
                        hasUnresolvedTypeArguments,
                        constrainedTp: nil,
                        deferredSource,
                        out var userCallResult
                    ) {
                    return userCallResult
                }
                // ADR-0085 / issue #726: a class that does not override an
                // inherited default interface method can still be called by
                // the unqualified method name on a class-typed receiver. The
                // binder routes the call to the interface's default method;
                // the evaluator and emitter both rely on virtual dispatch
                // through the interface slot to land on any subsequent
                // override.
                let defaultIfaceOverloads = CollectDefaultInterfaceMethods(userClass, methodName)
                if !defaultIfaceOverloads.IsDefaultOrEmpty &&
                    TryBindSourceInstanceOverloads(
                        receiver,
                        defaultIfaceOverloads,
                        userClass,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        typeArgSymbols,
                        hasUnresolvedTypeArguments,
                        constrainedTp: nil,
                        deferredSource,
                        out var defaultIfaceCallResult
                    ) {
                    return defaultIfaceCallResult
                }
            }
            // Issues #527, #2925, and #3523: source struct/class and interface
            // callable members are invokable before their CLR types exist.
            if receiver != nil &&
                (receiver.Type is StructSymbol or InterfaceSymbol) &&
                TryBindUserCallableMemberInvocation(
                    receiver,
                    receiver.Type,
                    methodName,
                    arguments,
                    ce,
                    isStatic: false,
                    out var userDelegateFieldCall,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                    argumentNames: argumentNames,
                    explicitTypeArgs: explicitTypeArgs,
                    typeArgSymbols: typeArgSymbols
                ) {
                return userDelegateFieldCall
            }
            // Phase 3.B.6 / ADR-0019: extension function fallback for
            // user-type receivers (struct/class/interface). Issue #1188:
            // extension functions overload, so select the best matching
            // overload across all (receiver, name) candidates.
            if receiver != nil &&
                receiver.Type.IsStatedNullable &&
                NullableLifting.RequiresSymbolicNullableGetValue(receiver.Type) &&
                TryBindSymbolicNullableInstanceCall(
                    receiver,
                    receiver.Type,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var symbolicNullableCall
                ) {
                return symbolicNullableCall
            }
            let deferUserExtensions = deferredSource.HasInstanceOverloads ||
                this.memberLookup.CollectImportedExtensionMethods(methodName).Count > 0
            if TryBindExtensionFunctionOverload(
                receiver,
                methodName,
                arguments,
                ce,
                argumentNames,
                out var userExtResult,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                typeArgSymbols: typeArgSymbols,
                deferFailureIfInapplicable: deferUserExtensions,
                deferredFailure: deferredSource
            ) {
                return userExtResult
            }
            // Inherited CLR instance members take precedence over imported extensions.
            // Issue #1136: when the user class/struct declares no explicit
            // imported base, every .NET type still inherits System.Object's
            // instance members (GetType/ToString/GetHashCode/Equals). Fall back
            // to typeof(object) so those resolve. TryBindInheritedClrInstanceCall
            // returns false for any name Object does not define, so unknown
            // methods still report GS0159 below.
            // Issue #2210: use the transitive walk (issue #1582) rather than
            // only `inheritedDerived`'s own ImportedBaseType, so a metadata
            // base reached through one or more intermediate G#-defined base
            // classes (`class C : B` where `B : SomeImportedBase`) still
            // surfaces its inherited methods, matching how field/property
            // access already walks the chain.
            // Issue #2218 follow-up: only surface `protected`/`protected
            // internal` inherited members when `receiver` IS the current
            // implicit/explicit `this` — this path (BindAccessorCall) also
            // handles an arbitrary qualified `receiver.Method(...)` call, so
            // without this check protected inherited members would be
            // callable through any receiver expression, leaking accessibility.
            let inheritedDerived StructSymbol? = receiver?.Type as StructSymbol
            if inheritedDerived != nil {
                let inheritedBaseClr = GetInheritedClrBaseType(inheritedDerived, $scope.References) ?? typeof(object)
                let allowProtectedInherited = IsCurrentThisReceiver(receiver) ||
                    IsFamilyAccessibleClrMember(inheritedBaseClr, receiver)
                if !hasUnresolvedTypeArguments &&
                    TryBindInheritedClrInstanceCall(
                        receiver!!,
                        inheritedBaseClr,
                        methodName,
                        arguments,
                        ce,
                        out var inheritedCall,
                        explicitTypeArgs,
                        typeArgSymbols,
                        argumentNames,
                        allowProtectedInherited: allowProtectedInherited
                    ) {
                    return inheritedCall
                }
                if TryBindClrDelegateMemberInvocation(
                    receiver!!,
                    inheritedBaseClr,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var inheritedDelegateCall,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                    explicitTypeArgs: explicitTypeArgs,
                    typeArgSymbols: typeArgSymbols
                ) {
                    return inheritedDelegateCall
                }
            }
            // Issue #1218: an enum value is a CLR value type whose base chain is
            // System.Enum -> System.ValueType -> System.Object. Its inherited
            // instance members (Enum.HasFlag, Object/ValueType ToString /
            // GetHashCode / Equals, Object.GetType) are callable on enum values.
            // Resolve against typeof(System.Enum); SafeGetMethods walks the base
            // types so all inherited members are found, and the helper returns
            // false for any name Enum/Object does not define (still GS0159).
            // Enum members are all public, so protected admission stays off here.
            if !hasUnresolvedTypeArguments &&
                receiver != nil &&
                receiver.Type is EnumSymbol &&
                TryBindInheritedClrInstanceCall(
                    receiver,
                    typeof(Enum),
                    methodName,
                    arguments,
                    ce,
                    out var enumInheritedCall,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames,
                    mapEnumArgumentsToBaseClr: true
                ) {
                return enumInheritedCall
            }
            // Issue #294: imported [Extension] method dispatched with instance
            // (receiver) syntax, when the receiver carries a CLR type even
            // though its symbol is a user/interface shape.
            if !hasUnresolvedTypeArguments &&
                receiver != nil &&
                TryBindImportedExtensionCall(
                    receiver,
                    methodName,
                    arguments,
                    ce,
                    out var userPathExt,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames
                ) {
                return userPathExt
            }
            // Issue #1181: a user interface that extends an imported/BCL
            // interface (e.g. `interface IBox : IDisposable`) inherits that
            // interface's members. After user-declared interface members and
            // extension lookups fail, resolve the call against the transitive
            // imported base interfaces so `b.Dispose()` (b : IBox) binds and
            // emits a verifiable `callvirt IDisposable::Dispose`.
            if !hasUnresolvedTypeArguments &&
                receiver != nil &&
                receiver.Type is InterfaceSymbol &&
                TryBindImportedInterfaceOrConstraintCall(
                    receiver,
                    nil,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var importedBaseIfaceCall,
                    explicitTypeArgs,
                    typeArgSymbols
                ) {
                return importedBaseIfaceCall
            }
            // Issue #1550: a value of ANY type parameter is ultimately a
            // System.Object, so the universal object instance members
            // (ToString, GetHashCode, Equals(object), GetType) are callable on
            // any type-parameter receiver even when no constraint supplies them.
            // Runs AFTER the constraint-dispatch paths above (#1052 / #1056 /
            // #943) so a constraint that redeclares one of these names still
            // wins there. Emitted as a verifiable
            // `constrained. !!T  callvirt System.Object::Method(...)` sequence,
            // which dispatches to any override for value, struct/enum and
            // reference type parameters alike without a manual box.
            if receiver != nil &&
                receiver.Type is TypeParameterSymbol tpObjRecv &&
                (
                    !Binder.HasNullableConstraintWithoutNotNull(tpObjRecv) ||
                        HasProvenNonNullTypeParameterReceiver(receiver, tpObjRecv)
                ) &&
                TryBindConstrainedObjectMemberCall(
                    receiver,
                    tpObjRecv,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var constrainedObjectCall
                ) {
                return constrainedObjectCall
            }
            // Issue #2304: a source-declared interface (`InterfaceSymbol`,
            // ClrType still null at bind time) implicitly derives from
            // `System.Object` for member-access purposes, exactly like the
            // type-parameter fallback just above. Run AFTER every
            // user/imported-interface member and extension lookup so a
            // same-named interface/extension member still wins.
            if receiver != nil &&
                receiver.Type is InterfaceSymbol &&
                TryBindInterfaceObjectMemberCall(
                    receiver,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var ifaceObjectCall
                ) {
                return ifaceObjectCall
            }
            if receiver != nil &&
                deferredSource.HasAny &&
                TryReportDeferredSourceMemberFailure(
                    receiver,
                    deferredSource,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    explicitTypeArgs,
                    hasUnresolvedTypeArguments,
                    out var deferredErrorResult
                ) {
                return deferredErrorResult
            }
            if ce.TypeArgumentList is {} userTypeArgumentList &&
                receiver != nil &&
                CollectSymbolicPathClrCandidates(receiver.Type, methodName) is {} symbolicClrCandidates &&
                TryHandleFailedClrMethodTypeArguments(
                    ce,
                    symbolicClrCandidates,
                    CollectApplicableExtensionTypeArgumentCandidates(
                        receiver.Type,
                        methodName,
                        explicitTypeArgs,
                        hasDirectInstanceCandidates: symbolicClrCandidates.Count > 0
                    ),
                    userTypeArgumentList,
                    methodName,
                    arguments.Length,
                    hasUnresolvedTypeArguments
                ) {
                return BoundErrorExpression(nil)
            }
            let effectiveReceiverSyntax SyntaxNode? = receiverSyntax ?? receiver?.Syntax
            let callReceiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
                ce,
                effectiveReceiverSyntax,
                receiverStart,
                ce.Location.Text
            )
            let callMissingProperties = DiagnosticPayloads.ForMissingFunction(
                methodName,
                callReceiverSpan,
                receiver?.Type ?? effectiveReceiverType
            )
            if (
                receiver != nil &&
                    receiver.Type.TryGetStatedNullableUnderlying(out var nullableRecvUnderlying) &&
                    IsApplicableNullableUnderlyingCall(
                        receiver,
                        nullableRecvUnderlying,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        explicitTypeArgs,
                        typeArgSymbols
                    ) ||
                    receiver?.Type is TypeParameterSymbol nullableTpRecv &&
                    !HasProvenNonNullTypeParameterReceiver(receiver, nullableTpRecv) &&
                    IsApplicableNullableUnderlyingCall(
                        receiver,
                        nullableTpRecv,
                        methodName,
                        arguments,
                        ce,
                        argumentNames,
                        explicitTypeArgs,
                        typeArgSymbols
                    )
            ) &&
                effectiveReceiverSyntax != nil {
                Diagnostics.ReportNilableReceiverCall(
                    ce.Location,
                    methodName,
                    DescribeCallReceiver(receiver, effectiveReceiverSyntax, receiverStart),
                    callMissingProperties
                )
            } else if !TryReportDefaultConstructorConstraintFailure(nil, ce) &&
                !TryReportValueNullableByRefArgument(
                    ce,
                    arguments,
                    CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                        receiver?.Type,
                        $scope.References,
                        allowSymbolicErasure: true
                    ),
                    methodName,
                    effectiveReceiverType,
                    typeArgSymbols
                ) &&
                !TryReportInheritedClrCallMismatch(receiver, methodName, arguments, ce, argumentNames) {
                Diagnostics.ReportInapplicableCall(
                    ce,
                    () -> Diagnostics.ReportUnableToFindFunction(ce.Location, methodName, callMissingProperties)
                )
            }
            return BoundErrorExpression(nil)
        }
        // The block above returns unconditionally whenever receiver is null
        // (or its CLR type is unavailable), so every remaining statement in
        // this method observes a non-null receiver. Re-bind the parameter so
        // that fact — otherwise lost across the switch below — stays visible
        // to the compiler for the rest of the method instead of re-arguing it
        // at each call site.
        receiver = Invariant.Required(
            receiver,
            "the preceding `receiver == null` branch returns unconditionally",
            expression: "receiver"
        )
        let deferredClrPathSource = DeferredSourceCallCandidates()
        // Prefer a user-defined class method when the receiver is a user
        // class symbol that has one with this name. (BCL lookup is the
        // fallback for imported CLR types.)
        if receiver.Type is StructSymbol userClassPriority {
            let priorityOverloads = MemberLookup.CollectSourceInstanceMethods(userClassPriority, methodName)
            if priorityOverloads.Length > 0 &&
                TryBindSourceInstanceOverloads(
                    receiver,
                    priorityOverloads,
                    receiver.Type,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    typeArgSymbols,
                    hasUnresolvedTypeArguments,
                    constrainedTp: nil,
                    deferredClrPathSource,
                    out var priorityCallResult
                ) {
                return priorityCallResult
            }
            // ADR-0085 / issue #726: default-interface-method fallback —
            // same as the primary branch above.
            let defaultIfacePriorityOverloads = CollectDefaultInterfaceMethods(userClassPriority, methodName)
            if !defaultIfacePriorityOverloads.IsDefaultOrEmpty &&
                TryBindSourceInstanceOverloads(
                    receiver,
                    defaultIfacePriorityOverloads,
                    userClassPriority,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    typeArgSymbols,
                    hasUnresolvedTypeArguments,
                    constrainedTp: nil,
                    deferredClrPathSource,
                    out var defaultIfacePriorityCallResult
                ) {
                return defaultIfacePriorityCallResult
            }
        }
        // Issues #527, #2925, and #3523: a G#-defined struct/class or interface
        // callable member is invokable through bare call syntax.
        if (receiver.Type is StructSymbol or InterfaceSymbol) &&
            TryBindUserCallableMemberInvocation(
                receiver,
                receiver.Type,
                methodName,
                arguments,
                ce,
                isStatic: false,
                out var userDelegateCall,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                argumentNames: argumentNames,
                explicitTypeArgs: explicitTypeArgs,
                typeArgSymbols: typeArgSymbols
            ) {
            return userDelegateCall
        }
        // Issue #517: a value-type `T?` lowers to `System.Nullable<T>` at the
        // CLR layer; `receiver.Type.ClrType` returns the underlying T's CLR
        // type (so the binder can share lifting/conversion logic), but
        // instance-method lookup (e.g. `GetValueOrDefault`, `Equals`,
        // `ToString`) must go through the constructed `Nullable<T>` type that
        // actually carries those members.
        // Issue #4924: the members of the target framework's declaration, not the host's.
        // `effectiveReceiverType.ClrType` is non-null here: the `ClrType == nil` branch
        // above returns unconditionally.
        let receiverClrType = effectiveReceiverClr
        if !$scope.References!!.TryGetMemberLookupType(receiverClrType, out var lookupType) {
            Diagnostics.ReportTargetFrameworkMemberUnavailable(
                ce.Location,
                (receiverClrType.FullName ?? receiverClrType.Name) + "." + methodName
            )
            return BoundErrorExpression(nil)
        }
        var clrType Type? = lookupType
        if receiver.Type.TryGetStatedNullableUnderlying(out var nullableRecvUnderlying) {
            let nullableInnerVt = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                nullableRecvUnderlying,
                $scope.References
            )
            if ClrTypeUtilities.SafeIsValueType(nullableInnerVt) &&
                this.memberLookup.TryGetNullableConstructedType(nullableInnerVt!!, out var nullableConstructed) {
                clrType = nullableConstructed
            }
        }
        if IsSynthesizedCollectionAddCall(ce) && clrType is {} addOwner {
            let addMethods = MemberLookup
                .SafeGetMethodsIncludingSelfAndInterfaces(addOwner, methodName)
                .Where(
                    (candidate MethodInfo) -> !candidate.IsGenericMethod &&
                        candidate.GetParameters().Length == arguments.Length
                )
                .ToArray()
            for var slot = 0; slot < arguments.Length; slot++ {
                if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(arguments[slot].Type, out _) {
                    continue
                }
                var agreed TypeSymbol? = nil
                for candidate in addMethods {
                    let target = MemberLookup.GetClrMethodParameterTypeSymbol(effectiveReceiverType, candidate, slot)
                    if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out _) ||
                        (
                            agreed != nil &&
                                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(agreed, target)
                        ) {
                        agreed = nil
                        break
                    }
                    agreed = target
                }
                if agreed != nil {
                    let converted = conversions.BindSelectedDelegateValue(
                        ce.Arguments[slot].Location,
                        arguments[slot],
                        agreed
                    )
                    if converted is BoundErrorExpression {
                        return converted
                    }
                    arguments = arguments.SetItem(slot, converted)
                }
            }
        }
        // Issue #529: use interface-aware method enumeration so that
        // methods declared on a base interface (e.g.
        // IEnumerable<T>.GetEnumerator() surfaced through
        // IReadOnlyList<T>) are found.
        let instSymbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
            receiverType: nil,
            ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
        )
        // Issue #3679: an `internal` instance method of a referenced assembly
        // that named this compilation in an `InternalsVisibleTo` is a legal
        // candidate — the msbuild `<InternalsVisibleTo>` item the SDK turns
        // into that attribute is how every migrated test app reaches the
        // internals of the project under test.
        let receiverGrantsInternals = $scope.CanAccessInternalMembers(clrType!!.Assembly)
        // Issue #4013: an author-written call no longer reaches an
        // explicitly-implemented interface member; a synthesized
        // collection-initializer `Add` still does, because ADR-0117 literals
        // and the #3096 spread form fill a `Dictionary[K, V]` through the
        // explicit `ICollection<KeyValuePair<K, V>>.Add` and lower the call
        // through the interface.
        let isSynthesizedCollectionAdd = IsSynthesizedCollectionAddCall(ce)
        let requireSubstitutedParameter = effectiveReceiverClr.IsInterface ||
            (methodName == "Add" && Conversion.NeedsSymbolicNominalProof(effectiveReceiverType))
        let anyArgumentIsErased = arguments.Any(
            (argument BoundExpression) -> argument.Type != nil &&
                TypeSymbol.ContainsSameCompilationUserType(argument.Type)
        )
        let members = MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(
            clrType,
            methodName,
            receiverGrantsInternals,
            isSynthesizedCollectionAdd || anyArgumentIsErased,
            (type Type?) -> CanAccessInternalsOf(type)
        )
        let IsExplicitOnly = (candidate MethodInfo) -> MemberLookup.IsExplicitInterfaceMethod(clrType, candidate)
        // An erased composite array does not implement the projected generic interface slots.
        let isErasedCompositeArray = Conversion.OneDimensionalArrayElement(receiver.Type) is {} element &&
            TypeSymbol.ContainsSameCompilationUserType(element) &&
            element.StripToBareShape() is not(StructSymbol or InterfaceSymbol or EnumSymbol)
        if methodName == "IndexOf" &&
            !hasUnresolvedTypeArguments &&
            explicitTypeArgs == nil &&
            Conversion.OneDimensionalArrayElement(receiver.Type) is {} indexElement &&
            ClassifyArrayToSpanCallArgument(conversions, arguments, -1) ==
        ClrOverloadResolution.ImplicitConversionKind.ArrayToSpanBeforeSuspension &&
            members
                .FirstOrDefault(
                    (candidate MethodInfo) -> IsExplicitOnly(candidate) &&
                        candidate.DeclaringType is {} owner &&
                        owner.IsGenericType &&
                        owner.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IList`1"
                )
                ?.DeclaringType is {} indexInterface {
            {
                let mark = Diagnostics.Count
                let snapshot = CaptureNarrowingBindSnapshot()
                using let probe = Diagnostics.BeginTransaction()
                if TryBindApplicableExtensionFallback(
                    receiver,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    explicitTypeArgs,
                    typeArgSymbols,
                    hasUnresolvedTypeArguments,
                    () -> { },
                    out var safeExtension,
                    deferUnsafeSpanReceiver: true
                ) &&
                    safeExtension is not BoundErrorExpression &&
                    !Diagnostics.HasErrorSince(mark) {
                    probe.Commit()
                    return safeExtension
                }
                RestoreNarrowingBindSnapshot(snapshot)
            }
            // Use the released IList slot on the actual array element, not on its erased probe.
            let view = ImportedTypeSymbol.GetConstructed(
                indexInterface,
                indexInterface.GetGenericTypeDefinition(),
                ImmutableArray.Create(indexElement)
            )
            let interfaceReceiver = conversions.BindConversion(ce.Location, receiver, view)
            return BindAccessorCallCore(
                interfaceReceiver,
                nil,
                methodName,
                ce,
                explicitTypeArgs,
                typeArgSymbols,
                argumentNames,
                arguments,
                receiverSyntax,
                receiverStart,
                ordinaryTargetTypedBlockSlots: ordinaryTargetTypedBlockSlots
            )
        }
        // An ordinary member or extension owns the name even if its arguments do not fit.
        let preferNonExplicitMembers = !isSynthesizedCollectionAdd &&
            members.Any(IsExplicitOnly) &&
            (
                isErasedCompositeArray ||
                    members.Any((candidate MethodInfo) -> !IsExplicitOnly(candidate)) ||
                    HasMatchingExtensionCandidateForReceiver(receiver.Type, methodName, explicitTypeArgs)
            )
        let preferredMembers = if preferNonExplicitMembers {
            cast[IReadOnlyList[MethodInfo]](
                members.Where((candidate MethodInfo) -> !IsExplicitOnly(candidate)).ToArray()
            )
        } else if isSynthesizedCollectionAdd && members.Any((candidate MethodInfo) -> !IsExplicitOnly(candidate)) {
            // Keep other explicit Add slots, but not the object slots of IList and IDictionary.
            cast[IReadOnlyList[MethodInfo]](
                members
                    .Where(
                        (candidate MethodInfo) -> !IsExplicitOnly(candidate) ||
                            (
                                !ClrTypeUtilities.AreSame(candidate.DeclaringType, typeof(System.Collections.IList)) &&
                                    !ClrTypeUtilities.AreSame(
                                        candidate.DeclaringType,
                                        typeof(System.Collections.IDictionary)
                                    )
                            )
                    )
                    .ToArray()
            )
        } else {
            members
        }
        let candidates = MemberLookup
            .ExcludeUnreachableNonGenericInterfaceCandidates(
                MemberLookup
                    .ExcludeErasureOnlyEnumCandidates(
                        preferredMembers,
                        instSymbolicArgs,
                        if argumentNames.IsDefault {
                            default(IReadOnlyList[string]?)
                        } else {
                            cast[IReadOnlyList[string]](argumentNames)
                        },
                        effectiveReceiverType
                    )
                    .ToList(),
                clrType,
                effectiveReceiverType,
                arguments,
                conversions,
                if argumentNames.IsDefault {
                    default(IReadOnlyList[string?]?)
                } else {
                    cast[IReadOnlyList[string?]](argumentNames)
                }
            )
            .ToList()
        // Issue #6480: when a deferred or naturally-unified branchy argument
        // (`if`/`else`, `?:`, `switch`, `??`) is passed to a class receiver
        // (such as `List[IBlob]`), never let an abstract non-generic interface
        // member that widens that slot to `System.Object` (such as
        // `IList.Add(object)`) absorb an incompatible branch while the
        // receiver's own surface exposes a same-arity non-widening member.
        // Keep typed explicit interface members (such as `IExplicitBag.Add(IBlob)`)
        // and preserve #2918/#4036 erasure fallbacks when a non-widening
        // candidate already symbolically accepts the unified branchy argument.
        let IsBranchyGuardArgument = func(argument BoundExpression) bool {
            return IsDeferredBranchyArgumentPlaceholder(argument, out _) || TryGetUnifiedBranchySyntax(argument, out _)
        }
        if clrType != nil && !clrType.IsInterface && arguments.Any(IsBranchyGuardArgument) {
            let IsNonGenericInterfaceMember = func(candidate MethodInfo) bool {
                return candidate is {IsAbstract: true, DeclaringType: {IsInterface: true, IsGenericType: false}}
            }
            let hasNamedForFilter = !argumentNames.IsDefault && argumentNames.Any((name string) -> name != nil)
            let ArgumentConvertsToTarget = func(argument BoundExpression, target TypeSymbol) bool {
                if IsDeferredBranchyArgumentPlaceholder(argument, out _) {
                    return CanDeferredBranchyArgumentConvertTo(argument, target, conversions)
                }
                return conversions.ClassifyArgumentConversion(argument, target).IsImplicit ||
                    IsImplicitConstantNarrowingArgument(argument, target) ||
                    ConversionClassifier.HasUserDefinedImplicitConversionForTypes(argument.Type, target) ||
                    CanRebindUnifiedBranchyArgumentTo(argument, target, conversions)
            }
            let NonWideningSymbolicallyAccepts = func(argIndex int32, argument BoundExpression) bool {
                if IsDeferredBranchyArgumentPlaceholder(argument, out _) {
                    return false
                }
                for own in candidates {
                    if IsNonGenericInterfaceMember(own) {
                        continue
                    }
                    if !TryMatchClrCandidateArity(
                        own,
                        arguments.Length,
                        argumentNames,
                        hasNamedForFilter,
                        out var ownMapping,
                        out var ownIsExpanded,
                        out var ownParamsIndex
                    ) {
                        continue
                    }
                    let ownParams = own.GetParameters()
                    var ownSlot = ownMapping?[argIndex] ?? argIndex
                    var useOwnParamsElement = false
                    if ownParamsIndex >= 0 && ownIsExpanded && ownSlot >= ownParamsIndex {
                        ownSlot = ownParamsIndex
                        useOwnParamsElement = true
                    }
                    if ownSlot < 0 || ownSlot >= ownParams.Length {
                        continue
                    }
                    var ownTarget = if effectiveReceiverType != nil {
                        MemberLookup.GetClrMethodParameterTypeSymbol(effectiveReceiverType, own, ownSlot)
                    } else {
                        ClrNullability.GetParameterTypeSymbol(ownParams[ownSlot])
                    }
                    if useOwnParamsElement {
                        let ownElement = VariadicCarriers.GetElementType(ownTarget)
                        if ownElement == TypeSymbol.Error {
                            continue
                        }
                        ownTarget = ownElement
                    }
                    if conversions.ClassifyArgumentConversion(argument, ownTarget).IsImplicit ||
                        IsImplicitConstantNarrowingArgument(argument, ownTarget) ||
                        ConversionClassifier.HasUserDefinedImplicitConversionForTypes(argument.Type, ownTarget) {
                        return true
                    }
                    if !useOwnParamsElement && ownParamsIndex >= 0 && ownSlot == ownParamsIndex {
                        let ownElement = VariadicCarriers.GetElementType(ownTarget)
                        if ownElement != TypeSymbol.Error &&
                            (
                                conversions.ClassifyArgumentConversion(argument, ownElement).IsImplicit ||
                                    IsImplicitConstantNarrowingArgument(argument, ownElement) ||
                                    ConversionClassifier.HasUserDefinedImplicitConversionForTypes(
                                        argument.Type,
                                        ownElement
                                    )
                            ) {
                            return true
                        }
                    }
                }
                return false
            }
            let WidensBranchySlotToObject = func(candidate MethodInfo) bool {
                if !IsNonGenericInterfaceMember(candidate) {
                    return false
                }
                if !TryMatchClrCandidateArity(
                    candidate,
                    arguments.Length,
                    argumentNames,
                    hasNamedForFilter,
                    out var mapping,
                    out var isExpanded,
                    out var paramsIndex
                ) {
                    return false
                }
                let parameters = candidate.GetParameters()
                for var i = 0; i < arguments.Length; i++ {
                    if !IsBranchyGuardArgument(arguments[i]) || NonWideningSymbolicallyAccepts(i, arguments[i]) {
                        continue
                    }
                    var slot = mapping?[i] ?? i
                    var isParamsElement = false
                    if paramsIndex >= 0 && isExpanded && slot >= paramsIndex {
                        slot = paramsIndex
                        isParamsElement = true
                    } else if paramsIndex >= 0 && !isExpanded && slot == paramsIndex {
                        let normalParamsTarget = if effectiveReceiverType != nil {
                            MemberLookup.GetClrMethodParameterTypeSymbol(effectiveReceiverType, candidate, slot)
                        } else {
                            ClrNullability.GetParameterTypeSymbol(parameters[slot])
                        }
                        if !ArgumentConvertsToTarget(arguments[i], normalParamsTarget) {
                            isParamsElement = true
                        }
                    }
                    if slot < 0 || slot >= parameters.Length {
                        continue
                    }
                    var paramClr = parameters[slot].ParameterType
                    if isParamsElement {
                        paramClr = ClrOverloadResolution.GetParamsElementClrType(paramClr) ?? paramClr
                    }
                    if paramClr.IsByRef {
                        paramClr = paramClr.GetElementType() ?? paramClr
                    }
                    if ClrTypeUtilities.AreSame(paramClr, typeof(object)) {
                        return true
                    }
                }
                return false
            }
            var hasNonWideningCallable = false
            for candidate in candidates {
                if !IsNonGenericInterfaceMember(candidate) &&
                    TryMatchClrCandidateArity(
                        candidate,
                        arguments.Length,
                        argumentNames,
                        hasNamedForFilter,
                        out _,
                        out _,
                        out _
                    ) {
                    hasNonWideningCallable = true
                    break
                }
            }
            if hasNonWideningCallable {
                candidates.RemoveAll((candidate MethodInfo) -> WidensBranchySlotToObject(candidate))
            }
        }
        // A synthesized Add can still see an explicit collection slot.
        // Apply the element conversion before ranking that call.
        let conversionRepairTargets = MemberLookup.FindUserDefinedConversionRepairTargets(
            candidates,
            clrType,
            effectiveReceiverType,
            arguments.Select((argument BoundExpression) -> argument.Type).ToList(),
            if argumentNames.IsDefault {
                default(IReadOnlyList[string?]?)
            } else {
                cast[IReadOnlyList[string?]](argumentNames)
            }
        )
        if !conversionRepairTargets.IsDefault {
            let repaired = arguments.ToBuilder()
            for var i = 0; i < repaired.Count && i < conversionRepairTargets.Length; i++ {
                if conversionRepairTargets[i] is not TypeSymbol repairTarget {
                    continue
                }
                repaired[i] = conversions.BindConversion(
                    repaired[i].Syntax?.Location ?? ce.Location,
                    repaired[i],
                    repairTarget
                )
            }
            arguments = repaired.ToImmutable()
        }
        var instanceMissingAssemblyRef MissingAssemblyReferenceInfo? = nil
        var instanceMissingArgHierarchyType Type? = nil
        var instanceMissingConstraintMethod MethodInfo? = nil
        var instanceDefaultConstructorFailure ClrOverloadResolution.DefaultConstructorConstraintFailure? = nil
        if candidates.Count > 0 {
            CallCandidateRecorder.RecordMethods(candidates, receiver.Type)
            let argTypes = [arguments.Length]Type?
            var argsAllTyped = true
            var hasUserClassArg = false
            for var i = 0; i < arguments.Length; i++ {
                if (arguments[i].Type is TupleTypeSymbol || ContainsNestedNullType(arguments[i].Type)) &&
                    TryProjectArgumentClrTypeFromSymbolicReceiver(
                        candidates,
                        i,
                        ce,
                        effectiveReceiverType,
                        arguments[i].Type,
                        out var receiverProjectedArgumentType
                    ) {
                    argTypes[i] = receiverProjectedArgumentType
                    continue
                }
                // Issue #977: an inline `out var`/`out let`/`out _` argument was
                // bound to a placeholder address-of (Error pointee) in the eager
                // pass because the parameter type was unknown. Feed a sentinel so
                // overload resolution treats it as matching any by-ref parameter;
                // the local's type is inferred from the chosen overload below.
                if TryGetInlineOutVarArgument(ce, i, out _) {
                    argTypes[i] = ClrOverloadResolution.InlineOutVarArgumentType
                    continue
                }
                if IsDeferredBranchyClrArgumentPlaceholder(arguments[i]) {
                    argTypes[i] = ClrOverloadResolution.DeferredBranchyArgumentType
                    continue
                }
                // Issue #530: use GetEffectiveArgumentClrType so that a
                // nullable value type argument (e.g. `int32?`) is matched
                // as `Nullable<T>` in overload resolution.
                // Issue #533: allow null (nil literal) through.
                // Issue #658: use overload-resolution variant for user classes.
                let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
                if t == nil && arguments[i].Type != TypeSymbol.Null {
                    // Issue #2347: a bare method group (e.g. a static BCL
                    // method or another CLR method reference) passed to a
                    // generic static/instance method has no fixed CLR type
                    // until the target delegate parameter is known. Defer it
                    // like an untyped lambda — leave the argTypes slot null
                    // so applicability/generic inference proceed using the
                    // other arguments — instead of aborting the whole
                    // candidate set; it is resolved against the winning
                    // overload's parameter type afterwards by
                    // BindClrParameterConversions.
                    if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                        argsAllTyped = false
                        break
                    }
                }
                if (arguments[i].Type is StructSymbol and {IsClass: true}) {
                    hasUserClassArg = true
                }
                argTypes[i] = t
            }
            if !hasUnresolvedTypeArguments && argsAllTyped {
                let CheckUserClassInterface = func(source Type, target Type) bool {
                    return IsUserClassAssignableToInterfaceFromArgs(arguments, argTypes, source, target)
                }
                // Issue #658 / #1634: supplementary interface check for user-class
                // args, threaded as a call-local parameter into Resolve instead of
                // a shared static so nested/concurrent binds can't clobber it.
                var supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
                if hasUserClassArg {
                    supplementaryInterfaceCheck = CheckUserClassInterface
                }
                let preResolutionSymbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
                    nil,
                    ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
                )
                let recoveredTypeArgsCache = Dictionary[(MethodInfo, bool), ImmutableArray[TypeSymbol?]]()
                let recoverTypeArgSymbols(MethodInfo, bool) -> ImmutableArray[TypeSymbol?] = (
                    closed MethodInfo,
                    isExpanded bool
                ) -> {
                    if recoveredTypeArgsCache.TryGetValue((closed, isExpanded), out var cached) {
                        return cached
                    }
                    let refinedArgs = RefineSymbolicArgsForMethodGroups(
                        closed,
                        arguments,
                        preResolutionSymbolicArgs,
                        receiverArgCount: 0,
                        isExpanded: isExpanded,
                        argumentNames: if argumentNames.IsDefault {
                            default(IReadOnlyList[string?]?)
                        } else {
                            cast[IReadOnlyList[string?]](argumentNames)
                        },
                        parameterMapping: default(ImmutableArray[int32]),
                        methodGroupSlots: out var recoverInstMethodGroupSlots,
                        declaringTypeSymbol: effectiveReceiverType
                    )
                    // Issue #4133 (hot-core translation guard finding): see
                    // MergeMethodGroupArgumentSlots's doc.
                    recoverInstMethodGroupSlots = MergeMethodGroupArgumentSlots(
                        arguments,
                        receiverArgCount: 0,
                        refinedArgs.Length,
                        recoverInstMethodGroupSlots
                    )
                    let recovered = MemberLookup.BuildSymbolicMethodTypeArgs(
                        closed,
                        typeArgSymbols,
                        refinedArgs,
                        isExpanded,
                        if argumentNames.IsDefault {
                            default(IReadOnlyList[string?]?)
                        } else {
                            cast[IReadOnlyList[string?]](argumentNames)
                        },
                        recoverInstMethodGroupSlots
                    )
                    let validated = MemberLookup.ValidateSymbolicMethodConstraintsWithReceiverForResolution(
                        effectiveReceiverType,
                        closed,
                        recovered
                    )
                    recoveredTypeArgsCache[(closed, isExpanded)] = validated
                    return validated
                }
                var resolution = ClrOverloadResolution.Resolve(
                    candidates,
                    argTypes,
                    explicitTypeArgs,
                    $scope.References!!.MapClrTypeToReferences,
                    ComputeInterpolatedStringArgFlags(ce.Arguments, arguments.Length),
                    if argumentNames.IsDefault {
                        default(IReadOnlyList[string]?)
                    } else {
                        cast[IReadOnlyList[string]](argumentNames)
                    },
                    recoverTypeArgSymbols: recoverTypeArgSymbols,
                    symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> MemberLookup
                        .GetClrMethodParameterTypeSymbol(
                            effectiveReceiverType ?? receiver?.Type ?? TypeSymbol.Error,
                            method,
                            index,
                            if method is MethodInfo info {
                                recoverTypeArgSymbols(info, isExpanded)
                            } else {
                                default(ImmutableArray[TypeSymbol?])
                            }
                        ),
                    supplementaryInterfaceCheck: supplementaryInterfaceCheck,
                    constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(arguments),
                    structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                        arguments,
                        nativeConversions: conversions
                    ),
                    erasedArgumentMismatchCheck: MakeErasedArgumentMismatchCheck(arguments),
                    delegateArgumentCheck: MakeDelegateArgumentCheck(arguments),
                    methodGroupInference: MakeMethodGroupInference(
                        arguments,
                        GetEffectiveArgumentClrTypeForOverloadResolution
                    ),
                    methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments),
                    explicitTypeArgIsGenuine: ClrOverloadResolution.BuildGenuineExplicitTypeArgFlags(typeArgSymbols),
                    explicitTypeArgumentMismatchCheck: MakeExplicitTypeArgumentMismatchCheck(arguments, typeArgSymbols),
                    symbolicArgTypes: preResolutionSymbolicArgs,
                    symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                        arguments,
                        nativeConversions: conversions,
                        receiverType: effectiveReceiverType,
                        explicitMethodTypeArguments: typeArgSymbols,
                        requireSubstitutedParameter: effectiveReceiverClr.IsInterface
                    ),
                    anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
                    boundArguments: if retryMixedInStorage { arguments } else { nil },
                    contextualCall: ce
                )
                // Issue #3745: a user-declared class argument erases to
                // `System.Object`, which gives an imported generic method no
                // evidence for a type parameter that occurs solely inside an
                // interface-typed parameter (`DecodeSignature<TType,
                // TGenericContext>(ISignatureTypeProvider<TType,
                // TGenericContext>, TGenericContext)`), so inference fails and
                // the call reports GS0159. Retry ONCE with each such argument
                // projected onto the imported interface it implements. The
                // retry is on the failure path only, and the original vector is
                // restored when it does not resolve, because the `object`
                // ride-through is itself load-bearing for erased type-parameter
                // parameters (#2840).
                if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved && hasUserClassArg {
                    let erasedArgTypes = cast[[]Type?](argTypes.Clone())
                    if TryProjectUserClassArgumentInterfaces(arguments, argTypes, $scope.References) {
                        let projectedResolution = ClrOverloadResolution.Resolve(
                            candidates,
                            argTypes,
                            explicitTypeArgs,
                            $scope.References!!.MapClrTypeToReferences,
                            ComputeInterpolatedStringArgFlags(ce.Arguments, arguments.Length),
                            if argumentNames.IsDefault {
                                default(IReadOnlyList[string]?)
                            } else {
                                cast[IReadOnlyList[string]](argumentNames)
                            },
                            recoverTypeArgSymbols: recoverTypeArgSymbols,
                            symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> MemberLookup
                                .GetClrMethodParameterTypeSymbol(
                                    effectiveReceiverType ?? receiver?.Type ?? TypeSymbol.Error,
                                    method,
                                    index,
                                    if method is MethodInfo info {
                                        recoverTypeArgSymbols(info, isExpanded)
                                    } else {
                                        default(ImmutableArray[TypeSymbol?])
                                    }
                                ),
                            supplementaryInterfaceCheck: supplementaryInterfaceCheck,
                            constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(arguments),
                            structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                                arguments,
                                nativeConversions: conversions
                            ),
                            erasedArgumentMismatchCheck: MakeErasedArgumentMismatchCheck(arguments),
                            delegateArgumentCheck: MakeDelegateArgumentCheck(arguments),
                            methodGroupInference: MakeMethodGroupInference(
                                arguments,
                                GetEffectiveArgumentClrTypeForOverloadResolution
                            ),
                            methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments),
                            explicitTypeArgIsGenuine: ClrOverloadResolution.BuildGenuineExplicitTypeArgFlags(
                                typeArgSymbols
                            ),
                            explicitTypeArgumentMismatchCheck: MakeExplicitTypeArgumentMismatchCheck(
                                arguments,
                                typeArgSymbols
                            ),
                            symbolicArgTypes: preResolutionSymbolicArgs,
                            symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                                arguments,
                                nativeConversions: conversions,
                                receiverType: effectiveReceiverType,
                                explicitMethodTypeArguments: typeArgSymbols,
                                requireSubstitutedParameter: effectiveReceiverClr.IsInterface
                            ),
                            anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
                            boundArguments: if retryMixedInStorage { arguments } else { nil },
                            contextualCall: ce
                        )
                        if projectedResolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved {
                            resolution = projectedResolution
                        } else {
                            instanceMissingAssemblyRef ??= projectedResolution.MissingAssemblyReference
                            instanceMissingArgHierarchyType ??= projectedResolution.MissingArgumentHierarchyType
                            instanceMissingConstraintMethod ??= projectedResolution.MissingConstraintMethod
                            instanceDefaultConstructorFailure ??= projectedResolution.DefaultConstructorConstraintFailure
                            Array.Copy(erasedArgTypes, argTypes, argTypes.Length)
                        }
                    }
                }
                instanceMissingAssemblyRef ??= resolution.MissingAssemblyReference
                instanceMissingArgHierarchyType ??= resolution.MissingArgumentHierarchyType
                instanceMissingConstraintMethod ??= resolution.MissingConstraintMethod
                instanceDefaultConstructorFailure ??= resolution.DefaultConstructorConstraintFailure
                switch resolution.Outcome {
                    case ClrOverloadResolution.ResolutionOutcome.Resolved {
                        // Outcome.Resolved guarantees a non-null Best (see the
                        // Result<T> factory methods in ClrOverloadResolution).
                        if resolution.Best is not{} method {
                            break
                        }
                        if clrType != nil &&
                            TryReportMissingAssemblyReferenceForMember(
                                ce.Location,
                                clrType,
                                methodName,
                                isStatic: false,
                                callArgCount: arguments.Length,
                                explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                                checkHierarchy: false,
                                maxLevel: method.DeclaringType,
                                canAccessProtectedOf: (t Type?) -> t != nil &&
                                    IsFamilyAccessibleClrMember(t, receiver!!),
                                includeDataMembers: true
                            ) {
                            return BoundErrorExpression(ce)
                        }
                        // Issue #2193: a CLR/imported instance method that shares a
                        // name with a user extension function must not automatically
                        // win overload resolution when it is only applicable through
                        // a lossy delegate-reshaping conversion (e.g. a G# function
                        // value `(T) -> TResult` discarding its result to satisfy a
                        // named void delegate parameter like
                        // `SynchronizationContext.Send(SendOrPostCallback, object)`)
                        // while an in-scope user extension is a strictly better
                        // (identity/standard) match. Merge the user-extension
                        // candidate set into the decision and prefer the extension
                        // when it is strictly better; instance methods that are a
                        // good (non-reshaping) match still win unconditionally.
                        if receiver != nil &&
                            TryPreferBetterExtensionOverClrInstanceMethod(
                                receiver,
                                methodName,
                                method,
                                argTypes,
                                arguments,
                                ce,
                                argumentNames,
                                out var betterExtensionCall
                            ) {
                            return betterExtensionCall
                        }
                        // Issue #4287: an instance method on a stated `T?`
                        // receiver needs a guard first (see
                        // TryReportStatedNullableReceiverCall).
                        if receiver != nil &&
                            TryReportStatedNullableReceiverCall(receiver, receiverSyntax, receiverStart, ce) {
                            return BoundErrorExpression(nil)
                        }
                        // Issue #977: now that the overload is chosen, re-bind
                        // any inline `out var`/`out let`/`out _` placeholders
                        // against the resolved by-ref parameter so the new
                        // local is declared with the inferred pointee type.
                        // Issue #3311: pass the NORMALIZED receiver type so an
                        // open map's `out TValue` (e.g. TryGetValue) recovers
                        // the symbolic V via the Dictionary view's symbolic
                        // arguments, exactly as an explicit Dictionary[K, V]
                        // receiver does (#1107).
                        arguments = RebindInlineOutVarArguments(
                            ce,
                            arguments,
                            method,
                            resolution.ParameterMapping,
                            effectiveReceiverType,
                            typeArgSymbols
                        )
                        // Issue #1512: for a genuine INSTANCE method the receiver
                        // is `this`, not a formal parameter — `GetParameters()`
                        // excludes it. The method-type-argument inference vector
                        // must therefore align with the method's parameters and
                        // must NOT carry the receiver as slot 0 (unlike the
                        // extension-method path, where the receiver IS param 0).
                        // Including it shifted every real argument by one slot, so
                        // a method type parameter inferable only from a lambda
                        // argument (e.g. `TResult` of
                        // `Task.ContinueWith<TResult>(Func<Task,TResult>)`) was
                        // never unified and the call collapsed to `<object>`. The
                        // receiver still drives return-type Var substitution via
                        // `ResolveCallReturnTypeFromSymbolicTypeArgs` below.
                        // Issue #3712 (instance calls): a user method group has
                        // no natural type until the target delegate is known,
                        // so the pre-resolution vector above reached here as
                        // `Error` and the group's same-compilation return type
                        // was never recovered. Now that `method` is known its
                        // delegate parameter pins the group's arity — refine
                        // the vector exactly as the extension-call path does.
                        let refinedInstSymbolicArgs = RefineSymbolicArgsForMethodGroups(
                            method,
                            arguments,
                            instSymbolicArgs,
                            receiverArgCount: 0,
                            isExpanded: resolution.IsExpanded,
                            argumentNames: if argumentNames.IsDefault {
                                default(IReadOnlyList[string?]?)
                            } else {
                                cast[IReadOnlyList[string?]](argumentNames)
                            },
                            parameterMapping: resolution.ParameterMapping,
                            methodGroupSlots: out var instMethodGroupArgumentSlots,
                            declaringTypeSymbol: effectiveReceiverType
                        )
                        // Issue #4133 (hot-core translation guard finding): see
                        // MergeMethodGroupArgumentSlots's doc.
                        instMethodGroupArgumentSlots = MergeMethodGroupArgumentSlots(
                            arguments,
                            receiverArgCount: 0,
                            refinedInstSymbolicArgs.Length,
                            instMethodGroupArgumentSlots
                        )
                        let instSymbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                            method,
                            typeArgSymbols,
                            refinedInstSymbolicArgs,
                            resolution.IsExpanded,
                            if argumentNames.IsDefault {
                                default(IReadOnlyList[string?]?)
                            } else {
                                cast[IReadOnlyList[string?]](argumentNames)
                            },
                            instMethodGroupArgumentSlots
                        )
                        let instTypeArgSymbolsForCall = if !instSymbolicTypeArgs.IsDefault {
                            instSymbolicTypeArgs
                        } else {
                            AsNullableElements(typeArgSymbols)
                        }
                        let returnType = ResolveImportedGenericReturnType(method, typeArgSymbols) ??
                            MemberLookup.ResolveCallReturnTypeFromSymbolicTypeArgs(
                                method,
                                instSymbolicTypeArgs,
                                effectiveReceiverType
                            ) ??
                            MemberLookup.GetClrReceiverProjectedReturnTypeSymbol(effectiveReceiverType, method) ??
                            MapClrMethodReturnType(method)
                        let instParameters = method.GetParameters()
                        let instMapping = resolution.ParameterMapping
                        let instDownstreamMapping = if resolution.IsExpanded {
                            default(ImmutableArray[int32])
                        } else {
                            instMapping
                        }
                        // Issue #1638: shared CLR call-argument-construction
                        // pipeline (interpolation rebind → handler args →
                        // delegate rebind → parameter conversions).
                        // Issue #3311: the parameter-conversion pass keeps the
                        // RAW receiver type per #1512/#1320, EXCEPT for an open
                        // map — its MapTypeSymbol carries no OpenDefinition, so
                        // TrySubstituteParameterTypeFromReceiver could not
                        // recover the symbolic `!0` parameter slot and a K
                        // argument (e.g. ContainsKey(k)) would box to the
                        // erased `object`, tripping the verifier against the
                        // symbolic `Dictionary<!K, !V>` MemberRef. Feed it the
                        // normalized Dictionary view instead.
                        let instConversionReceiverType = if MemberLookup.TryGetSymbolicOpenReceiverView(
                            receiver?.Type,
                            out _
                        ) {
                            effectiveReceiverType
                        } else {
                            receiver?.Type
                        }
                        var instConvertedArgs ImmutableArray[BoundExpression]
                        var instHandlerPrelude ImmutableArray[BoundStatement]
                        var instUpdatedReceiver BoundExpression?
                        var instArguments ImmutableArray[BoundExpression]
                        {
                            let instCandidates = List[MethodBase](candidates.Count)
                            for candidate in candidates {
                                instCandidates.Add(candidate)
                            }
                            using let _ = Diagnostics.PushCallDiagnosticContext(
                                DiagnosticBag.CallDiagnosticContext(
                                    callText: ce.Location.Text,
                                    callSpan: ce.Location.Span,
                                    calleeName: methodName,
                                    calleeMethod: method,
                                    methodCandidates: instCandidates,
                                    receiverMemberNode: ce,
                                    receiverSyntax: receiverSyntax ?? receiver?.Syntax,
                                    receiverStart: receiverStart,
                                    receiverType: receiver?.Type ?? effectiveReceiverType,
                                    clrReceiverType: clrType,
                                    symbolicDeclaringType: effectiveReceiverType,
                                    symbolicMethodTypeArguments: instTypeArgSymbolsForCall
                                )
                            )
                            instConvertedArgs = BuildResolvedClrCallArguments(
                                arguments,
                                ce.Arguments,
                                instParameters,
                                instMapping,
                                receiver,
                                ce.Location,
                                ce,
                                ClrCallDelegateRebindMode.Full,
                                out instHandlerPrelude,
                                out instUpdatedReceiver,
                                method: method,
                                symbolicMethodTypeArgs: instTypeArgSymbolsForCall,
                                receiverType: effectiveReceiverType,
                                hasConversionReceiverTypeOverride: true,
                                conversionReceiverType: instConversionReceiverType,
                                parameterTypeOverrides: if effectiveReceiverClr.IsInterface &&
                                    effectiveReceiverType != nil {
                                    GetSubstitutedCallParameterOverrides(
                                        arguments,
                                        method,
                                        effectiveReceiverType,
                                        instTypeArgSymbolsForCall,
                                        instMapping
                                    )
                                } else {
                                    nil
                                },
                                isExpanded: resolution.IsExpanded
                            )
                            instArguments = OverloadResolver.BuildOrderedCallArguments(
                                instConvertedArgs,
                                instDownstreamMapping,
                                instParameters,
                                method: method,
                                receiverType: effectiveReceiverType,
                                symbolicMethodTypeArgs: instTypeArgSymbolsForCall,
                                callerInfo: CallerInfo.ForClrCall(
                                    ce.Location,
                                    getCurrentFunction(),
                                    instParameters,
                                    ce.Arguments,
                                    instDownstreamMapping
                                )
                            )
                        }
                        let instRefKinds = ComputeArgumentRefKinds(instParameters)
                        overloads.ValidateRefArguments(
                            instArguments,
                            instRefKinds,
                            methodName,
                            ce.Location,
                            instParameters
                        )
                        // receiver: non-null per the reassignment above; the
                        // switch's lambda arguments (recoverTypeArgSymbols, etc.)
                        // make the compiler re-widen it across this case block.
                        let callReceiver = instUpdatedReceiver ?? receiver
                        if TryReportByRefLikeInheritedCall(callReceiver, method, ce.Location) {
                            return BoundErrorExpression(nil)
                        }
                        var instCall = ConversionClassifier.AutoDereferenceRefReturn(
                            BoundImportedInstanceCallExpression(
                                ce,
                                callReceiver,
                                method,
                                returnType,
                                instArguments,
                                instRefKinds,
                                instTypeArgSymbolsForCall
                            )
                        )
                        instCall = CompleteImportedSuspendingCall(instCall, method, ce.Location)
                        return WrapWithHandlerPrelude(instCall, instHandlerPrelude, ce)
                    }
                    case ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                        Diagnostics.ReportAmbiguousOverload(
                            ce.Location,
                            methodName,
                            resolution.Ambiguous.Length,
                            resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
                        )
                        return BoundErrorExpression(nil)
                    }
                    default { }
                }
            }
        }
        // Issue #527: a public field or property whose type is a CLR delegate
        // (e.g. `public Func<string> OnAsk;`) is invokable through the same
        // call syntax used on the variable itself — `bag.OnAsk()`. Method
        // lookup above only consulted methods named `OnAsk`, so the delegate
        // member would otherwise miss. Lower to a load of the delegate value
        // followed by an `Invoke(args)` dispatch (mirrors the bare-delegate
        // call path in BindCallExpression at #325). This must come before the
        // extension-function fallbacks so an in-scope extension method does
        // not shadow a real delegate-typed member on the type.
        let delegateMemberDiagnosticMark = Diagnostics.Count
        if receiver != nil &&
            TryBindClrDelegateMemberInvocation(
                receiver,
                clrType,
                methodName,
                arguments,
                ce,
                argumentNames,
                out var delegateMemberCall,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                explicitTypeArgs: explicitTypeArgs,
                typeArgSymbols: typeArgSymbols
            ) {
            // Issue #4287: loading the delegate member dereferences the
            // receiver, and this fallback runs after the instance-method gate,
            // so it applies the gate itself (`x.F()` on an `Fns?`).
            // Issue #4492: roll back any diagnostic reported by the delegate
            // invocation itself (e.g. GS0503 on a nilable delegate member) so
            // the outer receiver's GS0159 wins alone.
            return if TryReportStatedNullableReceiverCall(
                receiver,
                receiverSyntax,
                receiverStart,
                ce,
                delegateMemberDiagnosticMark
            ) {
                cast[BoundExpression](BoundErrorExpression(nil))
            } else {
                delegateMemberCall
            }
        }
        // Issue #6425: before falling back to extension methods, fail closed when the
        // receiver itself declares an accessible arity-matching unloadable instance method
        // or a generic instance method whose constraint or type-argument hierarchy failed to load.
        if !hasUnresolvedTypeArguments {
            if instanceMissingConstraintMethod != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                    instanceMissingConstraintMethod,
                    $scope.References,
                    out var missingInstConstraintRef
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    missingInstConstraintRef.TypeName,
                    missingInstConstraintRef.AssemblyName
                )
                return BoundErrorExpression(ce)
            }
            if instanceMissingArgHierarchyType != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                    instanceMissingArgHierarchyType,
                    $scope.References,
                    out var missingInstArgBeforeExtRef
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    missingInstArgBeforeExtRef.TypeName,
                    missingInstArgBeforeExtRef.AssemblyName
                )
                return BoundErrorExpression(ce)
            }
            if clrType != nil &&
                TryReportMissingAssemblyReferenceForMember(
                    ce.Location,
                    clrType,
                    methodName,
                    isStatic: false,
                    callArgCount: arguments.Length,
                    explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                    checkHierarchy: true,
                    canAccessProtectedOf: (t Type?) -> t != nil && IsFamilyAccessibleClrMember(t, receiver!!),
                    includeDataMembers: true
                ) {
                return BoundErrorExpression(ce)
            }
        }
        // Phase 3.B.6 / ADR-0019: extension function fallback. After all
        // instance/static lookups fail, try matching by (receiverType, name).
        // Issue #1188: extension functions overload, so select the best
        // matching overload across all (receiver, name) candidates.
        let deferClrPathUserExtensions = deferredClrPathSource.HasInstanceOverloads ||
            this.memberLookup.CollectImportedExtensionMethods(methodName).Count > 0
        if TryBindExtensionFunctionOverload(
            receiver,
            methodName,
            arguments,
            ce,
            argumentNames,
            out var extResult,
            typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
            typeArgSymbols: typeArgSymbols,
            deferFailureIfInapplicable: deferClrPathUserExtensions,
            deferredFailure: deferredClrPathSource
        ) {
            return extResult
        }
        // Issue #294: BCL/library [Extension] method dispatched with instance
        // (receiver) syntax. After instance members and user extension
        // functions fail, fall back to imported static [Extension] methods
        // whose first parameter is compatible with the receiver type.
        if !hasUnresolvedTypeArguments &&
            receiver != nil &&
            TryBindImportedExtensionCall(
                receiver,
                methodName,
                arguments,
                ce,
                out var importedExt,
                explicitTypeArgs,
                typeArgSymbols,
                argumentNames
            ) {
            return importedExt
        }
        if clrType != nil &&
            clrType.IsInterface == true &&
            TryBindInterfaceObjectMemberCall(
                receiver,
                methodName,
                arguments,
                ce,
                argumentNames,
                out var importedIfaceObjectCall
            ) {
            // Issue #4287: this fallback selects a System.Object member for an
            // imported interface receiver AFTER the instance-method gate above,
            // so it applies the same gate itself: `d.ToString()` on an
            // `IDisposable?` is a call on a stated `T?` receiver like any other.
            // (receiver: non-null here, per the note above.)
            return if receiver != nil &&
                TryReportStatedNullableReceiverCall(receiver, receiverSyntax, receiverStart, ce) {
                cast[BoundExpression](BoundErrorExpression(nil))
            } else {
                importedIfaceObjectCall
            }
        }
        // Let the ordinary instance and extension candidates compete before retrying storage.
        let declaredArguments = ByRefStorageMatching.WithDeclaredInStorage(arguments)
        if !retryMixedInStorage && !declaredArguments.Equals(arguments) && !hasUnresolvedTypeArguments {
            let diagnosticMark = Diagnostics.Count
            let retry = BindAccessorCallCore(
                receiver,
                classSymbol,
                methodName,
                ce,
                explicitTypeArgs,
                typeArgSymbols,
                argumentNames,
                declaredArguments,
                receiverSyntax,
                receiverStart,
                ordinaryTargetTypedBlockSlots: ordinaryTargetTypedBlockSlots
            )
            if retry is not BoundErrorExpression {
                return retry
            }
            Diagnostics.TruncateTo(diagnosticMark)
            if arguments.Count(
                (argument BoundExpression) ->
                argument is BoundAddressOfExpression{DeclaredInStorage: != nil}
            ) > 1 {
                let mixed = BindAccessorCallCore(
                    receiver,
                    classSymbol,
                    methodName,
                    ce,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames,
                    arguments,
                    receiverSyntax,
                    receiverStart,
                    ordinaryTargetTypedBlockSlots: ordinaryTargetTypedBlockSlots,
                    retryMixedInStorage: true
                )
                if mixed is not BoundErrorExpression {
                    return mixed
                }
                Diagnostics.TruncateTo(diagnosticMark)
            }
        }
        if receiver != nil &&
            deferredClrPathSource.HasAny &&
            TryReportDeferredSourceMemberFailure(
                receiver,
                deferredClrPathSource,
                methodName,
                arguments,
                ce,
                argumentNames,
                explicitTypeArgs,
                hasUnresolvedTypeArguments,
                out var deferredClrPathResult,
                additionalClrCandidates: WithInterfaceObjectFallbackCandidates(clrType, candidates, methodName)
            ) {
            return deferredClrPathResult
        }
        if ce.TypeArgumentList is {} instanceTypeArgumentList &&
            WithInterfaceObjectFallbackCandidates(clrType, candidates, methodName) is {} instanceTypeArgCandidates &&
            TryHandleFailedClrMethodTypeArguments(
                ce,
                instanceTypeArgCandidates,
                CollectApplicableExtensionTypeArgumentCandidates(
                    effectiveReceiverType,
                    methodName,
                    explicitTypeArgs,
                    hasDirectInstanceCandidates: instanceTypeArgCandidates.Count > 0
                ),
                instanceTypeArgumentList,
                methodName,
                arguments.Length,
                hasUnresolvedTypeArguments
            ) {
            return BoundErrorExpression(nil)
        }
        let rawReceiverClr = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
            receiver?.Type,
            $scope.References,
            allowSymbolicErasure: true
        )
        if TryReportValueNullableByRefArgument(
            ce,
            arguments,
            rawReceiverClr,
            methodName,
            effectiveReceiverType,
            typeArgSymbols
        ) {
            return BoundErrorExpression(nil)
        }
        // Issue #343: if all CLR-instance lookups missed and the call uses
        // named arguments, point at the first unknown parameter name (if any)
        // for a more actionable diagnostic than "unable to find function".
        if !argumentNames.IsDefault &&
            rawReceiverClr is Type recvClr &&
            overloads.TryReportUnknownNamedArgumentForClr(
                recvClr,
                methodName,
                BindingFlags.Instance | BindingFlags.Public,
                ce,
                argumentNames
            ) {
            return BoundErrorExpression(nil)
        }
        // Issue #2304: an imported interface (`ImportedTypeSymbol` whose
        // `ClrType.IsInterface` is true) implicitly derives from
        // `System.Object` for member-access purposes. `Type.GetMethods()` on
        // an interface type never reports Object's members (only the
        // interface's own transitive base interfaces are walked above), so
        // ToString/GetHashCode/Equals/GetType otherwise dead-end here. Run
        // AFTER every instance/extension lookup so a same-named member still
        // wins.
        // receiver: non-null per the reassignment above (see comment there);
        // the switch above re-widens it for the compiler for the rest of the method.
        // (Interface Object member fallback ran above so type-arg errors on ToString report GS0643.)
        // Issue #4013: before falling back to the generic "Cannot find
        // function" text, say so when the member DOES exist but only as an
        // explicit interface implementation. Since #4013 such a member is no
        // longer a candidate for an ordinary call — it is not on the
        // implementing type's own surface, exactly as in C# — and without this
        // the author of `map[string, int32]{}.Contains(k)` gets the very same
        // message a misspelled member produces. Only reached on the error path,
        // and only when the receiver's own surface has no member of this name
        // at all: an inapplicable overload on a type that DOES expose the name
        // (`List[int32]().Add("x")`) stays GS0159, which is what an imported
        // member with no interface sibling (`Stack[int32]().Push("x")`) already
        // reported before this change.
        // The excluded members are ranked against the bound arguments, so the
        // diagnostic is chosen only when one of them could really have taken
        // this call — `map[string, int32]{}.Contains(1, 2)` matches `Contains`
        // by name but no unary `ICollection<KeyValuePair<K, V>>.Contains`
        // accepts two arguments, and keeps GS0159 (review finding on #4031).
        let explicitIfaceArgClrTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            explicitIfaceArgClrTypes[i] = if arguments[i].Type is {} explicitIfaceArgType &&
                MemberLookup.TryProjectErasedClrType(explicitIfaceArgType, out var explicitIfaceArgClr) {
                explicitIfaceArgClr
            } else {
                default(Type?)
            }
        }
        if receiver?.Type is {} explicitIfaceRecvType &&
            MemberLookup.TryProjectErasedClrType(explicitIfaceRecvType, out var explicitIfaceRecvClr) &&
            MemberLookup.TryFindInterfaceOnlyInstanceMethod(
                explicitIfaceRecvClr,
                methodName,
                explicitIfaceArgClrTypes,
                out var declaringIface
            ) {
            Diagnostics.ReportExplicitInterfaceMemberNotOnTypeSurface(
                ce.Location,
                explicitIfaceRecvType.Name,
                methodName,
                TypeSymbol
                    .FromClrTypeWithoutNullability(declaringIface, NullabilityFreeReason.TypeStructure)
                    .ToDisplayString(DisplayFormat.Minimal)
            )
            return BoundErrorExpression(nil)
        }
        if TryReportProtectedClrInstanceMethodCall(
            clrType,
            methodName,
            arguments.Length,
            candidates.Count,
            ce.Identifier.Location
        ) {
            return BoundErrorExpression(nil)
        }
        if TryReportMissingAssemblyReferenceForMember(
            ce.Location,
            clrType,
            methodName,
            isStatic: false,
            callArgCount: arguments.Length,
            explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
            canAccessProtectedOf: (t Type?) -> t != nil && receiver != nil && IsFamilyAccessibleClrMember(t, receiver)
        ) {
            return BoundErrorExpression(nil)
        }
        if this.memberLookup.TryFindMissingImportedExtensionMethod(
            clrType,
            methodName,
            arguments.Length,
            explicitTypeArgs?.Length ?? 0,
            out var missingExtRef
        ) {
            Diagnostics.ReportMissingAssemblyReference(ce.Location, missingExtRef.TypeName, missingExtRef.AssemblyName)
            return BoundErrorExpression(nil)
        }
        if instanceMissingAssemblyRef is {} instanceMissing {
            Diagnostics.ReportMissingAssemblyReference(
                ce.Location,
                instanceMissing.TypeName,
                instanceMissing.AssemblyName
            )
            return BoundErrorExpression(nil)
        }
        if instanceMissingArgHierarchyType != nil &&
            MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                instanceMissingArgHierarchyType,
                $scope.References,
                out var instanceArgMissing
            ) {
            Diagnostics.ReportMissingAssemblyReference(
                ce.Location,
                instanceArgMissing.TypeName,
                instanceArgMissing.AssemblyName
            )
            return BoundErrorExpression(nil)
        }
        if TryReportDefaultConstructorConstraintFailure(instanceDefaultConstructorFailure, ce) {
            return BoundErrorExpression(nil)
        }
        if TryReportDeferredBranchyClrCallFailure(
            candidates,
            arguments,
            ce,
            argumentNames,
            effectiveReceiverType,
            typeArgSymbols
        ) {
            return BoundErrorExpression(nil)
        }
        if TryReportSoleClrCandidateMismatch(
            candidates,
            arguments,
            ce,
            methodName,
            argumentNames,
            receiver?.Type ?? effectiveReceiverType,
            requireSubstitutedParameter: requireSubstitutedParameter,
            diagnosticTypeArguments: typeArgSymbols
        ) {
            return BoundErrorExpression(nil)
        }
        let clrCallReceiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
            ce,
            receiverSyntax ?? receiver?.Syntax,
            receiverStart,
            ce.Location.Text
        )
        Diagnostics.ReportUnableToFindFunction(
            ce.Location,
            methodName,
            DiagnosticPayloads.ForMissingFunction(
                methodName,
                clrCallReceiverSpan,
                receiver?.Type ?? effectiveReceiverType,
                clrReceiverType: clrType
            )
        )
        return BoundErrorExpression(nil)
    }

    /// Issue #6795: before an imported CLR call falls back to GS0159 ("Cannot
    /// find function"), reports what a G# method call reports. When exactly one
    /// candidate takes the argument count, report GS0154 with the parameter and
    /// argument types. When more than one
    /// candidate takes the count, the call gets GS0267. When the only
    /// candidate takes a fixed, different count, the call gets GS0144.
    /// A bare generic slot gives a nil-only lambda no return type (GS0362).
    /// Other generic candidates leave the call to GS0159.
    private func TryReportSoleClrCandidateMismatch(
        candidates IReadOnlyList[MethodInfo],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        methodName string,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        requireSubstitutedParameter bool = false,
        getCandidateOwner((MethodInfo) -> TypeSymbol)? = nil,
        diagnosticTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) bool {
        let hasNamedArguments = !argumentNames.IsDefault && argumentNames.Any((name string) -> name != nil)
        var sole MethodInfo? = nil
        var soleMapping []?int32 = nil
        var matches = 0
        var hasGenericCandidate = false
        for candidate in candidates {
            if TryMatchClrCandidateArity(
                candidate,
                arguments.Length,
                argumentNames,
                hasNamedArguments,
                out var mapping,
                out var isExpanded,
                out _
            ) {
                hasGenericCandidate |= candidate.ContainsGenericParameters
                matches++
                sole = if isExpanded && !requireSubstitutedParameter { default(MethodInfo?) } else { candidate }
                soleMapping = mapping
            }
        }
        if matches == 0 {
            if getCandidateOwner != nil ||
                candidates.Count != 1 ||
                hasNamedArguments ||
                candidates[0].ContainsGenericParameters {
                return false
            }
            let parameters = candidates[0].GetParameters()
            for parameter in parameters {
                if parameter.IsOptional ||
                    parameter.HasDefaultValue ||
                    ClrOverloadResolution.IsParamsArrayParameter(parameter) {
                    return false
                }
            }
            Diagnostics.ReportInapplicableCall(
                ce,
                () -> Diagnostics.ReportWrongArgumentCount(
                    ce.Location,
                    methodName,
                    parameters.Length,
                    arguments.Length
                ),
                candidates[0]
            )
            return true
        }
        for argument in arguments {
            if argument is not BoundErrorExpression{InvalidLambdaReturns: true} &&
                argument is not BoundErrorExpression{IsDeferredUntargetedCallArgument: true} &&
                (argument is BoundErrorExpression || argument.Type == TypeSymbol.Error) {
                return false
            }
        }
        let canSubstituteMethod = requireSubstitutedParameter &&
            sole != nil &&
            !diagnosticTypeArguments.IsDefaultOrEmpty &&
            sole.GetGenericArguments().Length == diagnosticTypeArguments.Length
        if hasGenericCandidate && !canSubstituteMethod {
            if matches != 1 || sole == nil || ce.TypeArgumentList != nil {
                return false
            }
            let genericParameters = sole.GetParameters()
            var reported = false
            for var i = 0; i < arguments.Length; i++ {
                let index = soleMapping?[i] ?? i
                if index < 0 || index >= genericParameters.Length {
                    continue
                }
                if receiverType != nil {
                    let target = MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, sole, index)
                    if !TypeSymbol.ContainsTypeParameter(target) &&
                        conversions.RejectUntargetedLambdaResult(arguments[i], target) {
                        reported = true
                        continue
                    }
                }
                let slotType = genericParameters[index].ParameterType
                if slotType.IsGenericParameter &&
                    slotType.DeclaringMethod != nil &&
                    !genericParameters.Any(
                        (other ParameterInfo) -> other.Position != index &&
                            ClrOverloadResolution.MentionsGenericParameter(other.ParameterType, slotType)
                    ) &&
                    LambdaBinder.ReportUntargetedNilLambdas(arguments[i], Diagnostics) {
                    reported = true
                }
            }
            return reported
        }
        if matches > 1 {
            if arguments.Any(
                (argument BoundExpression) -> argument is BoundErrorExpression{InvalidLambdaReturns: true}
            ) {
                return true
            }
            if getCandidateOwner != nil {
                return false
            }
            Diagnostics.ReportInapplicableCall(
                ce,
                () -> Diagnostics.ReportNoApplicableOverload(ce.Identifier.Location, methodName)
            )
            return true
        }
        if sole == nil {
            return false
        }
        let receiverType = getCandidateOwner?(sole) ?? receiverType
        let parameters = sole.GetParameters()
        var reported = false
        let symbolicCheck = if requireSubstitutedParameter {
            MakeSymbolicArgumentConversionClassifier(
                arguments,
                nativeConversions: conversions,
                receiverType: receiverType,
                explicitMethodTypeArguments: diagnosticTypeArguments,
                requireSubstitutedParameter: true
            )
        } else {
            nil
        }
        for var i = 0; i < arguments.Length; i++ {
            let paramIndex = soleMapping?[i] ?? i
            if paramIndex < 0 || paramIndex >= parameters.Length || i >= ce.Arguments.Count {
                return reported
            }
            let parameter = parameters[paramIndex]
            let argument = arguments[i]
            if argument is BoundErrorExpression{InvalidLambdaReturns: true} ||
                Diagnostics.HasErrorIn(ce.Arguments[i].Location) {
                reported = true
                continue
            }
            if argument is BoundErrorExpression{IsDeferredUntargetedCallArgument: true} {
                continue
            }
            if requireSubstitutedParameter && ClrOverloadResolution.IsParamsArrayParameter(parameter) {
                continue
            }
            if parameter.ParameterType.IsByRef {
                if requireSubstitutedParameter {
                    continue
                }
                return reported
            }
            let target TypeSymbol? = if receiverType != nil {
                MemberLookup.GetClrMethodParameterTypeSymbol(
                    receiverType,
                    sole,
                    paramIndex,
                    AsNullableElements(diagnosticTypeArguments)
                )
            } else {
                ClrNullability.GetParameterTypeSymbol(parameter)
            }
            if target == nil ||
                target == TypeSymbol.Error ||
                (!requireSubstitutedParameter && TypeSymbol.ContainsTypeParameter(target)) {
                return reported
            }
            if conversions.RejectUntargetedLambdaResult(argument, target) {
                reported = true
                continue
            }
            let opinion = symbolicCheck?(i, parameter.ParameterType, parameter, default(ImmutableArray[TypeSymbol?]))
            if opinion == ClrOverloadResolution.ImplicitConversionKind.None ||
                (opinion == nil && !IsNonDeferredClrArgumentApplicable(argument, parameter, target)) {
                let argumentLocation = ce.Arguments[i].Location
                Diagnostics.ReportInapplicableCall(
                    ce,
                    () -> {
                        if Conversion.IsNonNominalChannelArrayView(argument.Type, target) {
                            Diagnostics.ReportCannotConvert(argumentLocation, argument.Type, target)
                        } else {
                            Diagnostics.ReportWrongArgumentType(
                                argumentLocation,
                                parameter.Name ?? string.Empty,
                                target,
                                argument.Type
                            )
                        }
                    },
                    sole
                )
                if !requireSubstitutedParameter {
                    return true
                }
                reported = true
            }
        }
        return reported
    }

    /// Issue #6480: before an imported CLR call falls back to GS0159 ("Cannot
    /// find function"), or to GS0267 for a constructor (#6933), checks whether an arity-matching candidate exists and
    /// at least one argument is still a deferred branchy placeholder whose own
    /// branch mismatch diagnostic was suppressed during argument binding.
    /// Re-binds each deferred placeholder (against the unique parameter type
    /// when all arity-matching candidates agree on it, or without a target
    /// otherwise) so the real branch-type/conversion error surfaces at the
    /// `if`/`?:`/`switch`/`??` instead.
    private func TryReportDeferredBranchyClrCallFailure(
        candidates IReadOnlyList[MethodBase],
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        receiverType TypeSymbol?,
        explicitMethodTypeArgs ImmutableArray[TypeSymbol]
    ) bool {
        if candidates.Count == 0 {
            return false
        }
        var hasBranchy = false
        for argument in arguments {
            if IsDeferredBranchyArgumentPlaceholder(argument, out _) || TryGetUnifiedBranchySyntax(argument, out _) {
                hasBranchy = true
                break
            }
        }
        if !hasBranchy {
            return false
        }
        let arityMatching = List[(Method MethodBase, Mapping[]?int32, IsExpanded bool, ParamsIndex int32)]()
        let hasNamedArguments = !argumentNames.IsDefault && argumentNames.Any((name string) -> name != nil)
        for candidate in candidates {
            if TryMatchClrCandidateArity(
                candidate,
                arguments.Length,
                argumentNames,
                hasNamedArguments,
                out var mapping,
                out var isExpanded,
                out var paramsIndex
            ) {
                arityMatching.Add((candidate, mapping, isExpanded, paramsIndex))
            }
        }
        if arityMatching.Count == 0 {
            return false
        }
        let HasCarrierShapedBranch = func(argument BoundExpression, carrier TypeSymbol, arrayCarrier bool) bool {
            if (arrayCarrier && ConversionMetadataHelpers.IsAnyArrayType(argument.Type)) ||
                Conversion.ClassifyNonStructural(argument.Type, carrier).IsImplicit {
                return true
            }
            let leaves = List[(Branch BoundExpression, StripTopLevelNullable bool)]()
            if argument is BoundErrorExpression deferred && !deferred.DeferredBranches.IsDefaultOrEmpty {
                for branch in deferred.DeferredBranches {
                    CollectUnifiedBranchyLeaves(branch, stripTopLevelNullable: false, leaves)
                }
            } else {
                CollectUnifiedBranchyLeaves(argument, stripTopLevelNullable: false, leaves)
            }
            if leaves.Count == 0 {
                return false
            }
            for entry in leaves {
                let leafType = entry.Branch.Type
                if leafType == TypeSymbol.Null || leafType == TypeSymbol.Never {
                    continue
                }
                if (arrayCarrier && ConversionMetadataHelpers.IsAnyArrayType(leafType)) ||
                    Conversion.ClassifyNonStructural(leafType, carrier).IsImplicit {
                    return true
                }
            }
            return false
        }
        let diagMark = Diagnostics.Count
        let methodTypeArgs = if !explicitMethodTypeArgs.IsDefaultOrEmpty {
            ImmutableArray.CreateRange[TypeSymbol?](explicitMethodTypeArgs)
        } else {
            default(ImmutableArray[TypeSymbol?])
        }
        for var i = 0; i < arguments.Length; i++ {
            let isDeferred = IsDeferredBranchyArgumentPlaceholder(arguments[i], out var branchySyntax)
            if !isDeferred && !TryGetUnifiedBranchySyntax(arguments[i], out branchySyntax) {
                continue
            }
            var commonTarget TypeSymbol? = nil
            var targetsDisagree = false
            for entry in arityMatching {
                let parameters = entry.Method.GetParameters()
                var paramIndex = entry.Mapping?[i] ?? i
                var useParamsElement = false
                if entry.ParamsIndex >= 0 {
                    if entry.IsExpanded && paramIndex >= entry.ParamsIndex {
                        paramIndex = entry.ParamsIndex
                        useParamsElement = true
                    }
                }
                if paramIndex < 0 || paramIndex >= parameters.Length {
                    targetsDisagree = true
                    break
                }
                var candidateTarget = (
                    if entry.Method is MethodInfo method {
                        MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                            receiverType,
                            method,
                            paramIndex,
                            methodTypeArgs
                        )
                    } else {
                        default(TypeSymbol?)
                    }
                ) ??
                    (
                        if receiverType != nil {
                            MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, entry.Method, paramIndex)
                        } else {
                            ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                        }
                    )
                if !entry.IsExpanded &&
                    paramIndex == entry.ParamsIndex &&
                    !HasCarrierShapedBranch(
                        arguments[i],
                        candidateTarget,
                        parameters[paramIndex].ParameterType.IsArray
                    ) {
                    useParamsElement = true
                }
                if useParamsElement {
                    let element = VariadicCarriers.GetElementType(candidateTarget)
                    if element == TypeSymbol.Error {
                        targetsDisagree = true
                        break
                    }
                    candidateTarget = element
                } else if !parameters[paramIndex].ParameterType.IsByRef &&
                    ClrNullability.HasAllowNull(parameters[paramIndex]) {
                    candidateTarget = NullabilityImportRule.ApplyAllowNullInput(candidateTarget)
                }
                if RefCapabilities.IsReadOnlyParameterKind(
                    RefCapabilities.GetParameterRefKind(parameters[paramIndex])
                ) &&
                    candidateTarget is ByRefTypeSymbol byRefCandidateTarget {
                    candidateTarget = byRefCandidateTarget.PointeeType
                }
                if candidateTarget == TypeSymbol.Error || TypeSymbol.ContainsTypeParameter(candidateTarget) {
                    targetsDisagree = true
                    break
                }
                if commonTarget == nil {
                    commonTarget = candidateTarget
                } else if !object.Equals(commonTarget, candidateTarget) {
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
            RebindWaitingArgument(syntaxToBind, targetForRebind)
        }
        return HasErrorDiagnosticSince(diagMark)
    }

    /// Binds a waiting argument again for its diagnostics.
    /// @param target The type that the argument has to have, or nil for none.
    private func RebindWaitingArgument(syntax ExpressionSyntax, target TypeSymbol?) {
        let rebind() -> BoundExpression = () -> if target != nil {
            BindExpression(syntax, target)
        } else {
            BindExpression(syntax)
        }
        let _ = if rebindDeferredArgumentWithSnapshot != nil {
            rebindDeferredArgumentWithSnapshot(syntax, rebind)
        } else {
            rebind()
        }
    }

    /// Issue #6933: reports the errors inside the branches of waiting arguments when no candidate says what their
    /// type has to be. The type is `object?` then, so an argument with a by-ref-like branch is left out: the error
    /// that such a value cannot be boxed would name a type that the program does not.
    private func TryReportErrorsInsideWaitingArguments(arguments ImmutableArray[BoundExpression]) bool {
        let mark = Diagnostics.Count
        for argument in arguments {
            if IsDeferredBranchyArgumentPlaceholder(argument, out var syntax) && !HasByRefLikeBranch(argument) {
                RebindWaitingArgument(syntax, NullableTypeSymbol.Get(TypeSymbol.Object))
            }
        }
        return HasErrorDiagnosticSince(mark)
    }

    /// Returns whether a branch of an argument, also a nested one, is a by-ref-like value, which cannot be boxed.
    private func HasByRefLikeBranch(argument BoundExpression) bool -> switch argument {
        case waiting is BoundErrorExpression: !waiting.DeferredBranches.IsDefaultOrEmpty &&
            waiting.DeferredBranches.Any(HasByRefLikeBranch)
        case block is BoundBlockExpression: HasByRefLikeBranch(block.Expression)
        default: TypeSymbol.IsByRefLike(argument.Type)
    }

    private func TryMatchClrCandidateArity(
        candidate MethodBase,
        argumentCount int32,
        argumentNames ImmutableArray[string],
        hasNamedArguments bool,
        out mapping []?int32,
        out isExpanded bool,
        out paramsIndex int32
    ) bool {
        mapping = nil
        isExpanded = false
        let parameters = candidate.GetParameters()
        let hasParams = parameters.Length > 0 &&
            ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1])
        paramsIndex = if hasParams { parameters.Length - 1 } else { -1 }
        if argumentCount <= parameters.Length {
            var normalApplies = false
            if hasNamedArguments {
                normalApplies = ClrOverloadResolution.TryBuildNamedArgumentReordering(
                    candidate,
                    argumentCount,
                    cast[IReadOnlyList[string]](argumentNames),
                    isExpanded: false,
                    out mapping
                )
            } else {
                normalApplies = true
                for var j = argumentCount; j < parameters.Length; j++ {
                    if !parameters[j].IsOptional && !parameters[j].HasDefaultValue {
                        normalApplies = false
                        break
                    }
                }
            }
            if normalApplies {
                return true
            }
        }
        if hasParams {
            mapping = nil
            var expandedApplies = false
            if hasNamedArguments {
                expandedApplies = ClrOverloadResolution.TryBuildNamedArgumentReordering(
                    candidate,
                    argumentCount,
                    cast[IReadOnlyList[string]](argumentNames),
                    isExpanded: true,
                    out mapping
                )
            } else {
                expandedApplies = true
                for var j = argumentCount; j < parameters.Length - 1; j++ {
                    if !parameters[j].IsOptional && !parameters[j].HasDefaultValue {
                        expandedApplies = false
                        break
                    }
                }
            }
            if expandedApplies {
                isExpanded = true
                return true
            }
        }
        return false
    }

    /// Issue #4422: before an imported call falls back to "cannot find
    /// function", names the real reason when an argument addresses
    /// value-type `V?` storage (a `Nullable<V>`) and a
    /// same-named, same-arity candidate takes that position as `ref V`
    /// (or `out`/`in`). The two are different runtime types, so no
    /// candidate applied; reporting GS0154 against that parameter says why.
    /// @param ce The call syntax.
    /// @param arguments The bound arguments, in source order.
    /// @param declaringType The CLR type whose methods were searched, if known.
    /// @param methodName The method name.
    /// @returns `true` when GS0154 was reported.
    private func TryReportValueNullableByRefArgument(
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        declaringType Type?,
        methodName string,
        receiverType TypeSymbol? = nil,
        explicitMethodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) bool {
        var hasByRefArgument = false
        for argument in arguments {
            if ByRefStorageMatching.TryGetStorageType(argument) != nil {
                hasByRefArgument = true
                break
            }
        }
        if !hasByRefArgument {
            return false
        }
        if declaringType != nil {
            let methods = declaringType.GetMethods(
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance
            )
            if TryReportValueNullableByRefArgumentOnCandidates(
                ce,
                arguments,
                methods,
                methodName,
                offset: 0,
                receiverType,
                explicitMethodTypeArguments
            ) {
                return true
            }
        }
        if receiverType == nil {
            return false
        }
        let extensionArgumentCount = if ce.TypeArgumentList == nil { arguments.Length } else { default(int32?) }
        let extensionArgumentNames = if ce.TypeArgumentList == nil {
            BuildDeferredArgumentNames(ce, 1)
        } else {
            default(IReadOnlyList[string?]?)
        }
        let extensionMethods = this
            .memberLookup
            .CollectImportedExtensionMethods(methodName)
            .Where(
                (method MethodInfo) -> {
                    try {
                        return ClrOverloadResolution.MayAcceptExtensionReceiver(
                            method,
                            receiverType,
                            extensionArgumentCount,
                            extensionArgumentNames
                        )
                    } catch (ex Exception) when ex is ArgumentException ||
                        ex is InvalidOperationException ||
                        ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                        return false
                    }
                }
            )
            .ToArray()
        return extensionMethods.Length > 0 &&
            TryReportValueNullableByRefArgumentOnCandidates(
                ce,
                arguments,
                extensionMethods,
                methodName,
                offset: 1,
                receiverType,
                explicitMethodTypeArguments
            )
    }

    private func TryReportValueNullableByRefArgumentOnCandidates(
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        methods IReadOnlyList[MethodInfo],
        methodName string,
        offset int32,
        receiverType TypeSymbol?,
        explicitMethodTypeArguments ImmutableArray[TypeSymbol]
    ) bool {
        let InferCandidateMethodTypeArguments = func(
            method MethodInfo,
            parameters []ParameterInfo,
            mapping []int32,
            probedArgumentIndex int32
        ) ImmutableArray[TypeSymbol?] {
            if !method.IsGenericMethodDefinition || !explicitMethodTypeArguments.IsDefaultOrEmpty {
                return default(ImmutableArray[TypeSymbol?])
            }
            let byParameter = [parameters.Length]TypeSymbol?
            if offset == 1 && parameters.Length > 0 {
                byParameter[0] = receiverType
            }
            for var argIdx = 0; argIdx < arguments.Length && argIdx < mapping.Length; argIdx++ {
                if argIdx == probedArgumentIndex {
                    continue
                }
                let mappedParam = mapping[argIdx]
                if mappedParam >= offset && mappedParam < parameters.Length {
                    byParameter[mappedParam] = if parameters[mappedParam].ParameterType.IsByRef {
                        ByRefStorageMatching.TryGetStorageType(arguments[argIdx]) ?? arguments[argIdx].Type
                    } else {
                        arguments[argIdx].Type
                    }
                }
            }
            return ImmutableArray.Create(
                MemberLookup.InferSymbolicMethodTypeArguments(method, ImmutableArray.Create(byParameter))
            )
        }
        for var i = 0; i < arguments.Length; i++ {
            if ByRefStorageMatching.TryGetStorageType(arguments[i]) is not{} storage ||
                NullableLifting.GetEffectiveClrType(storage) is not{IsValueType: true} storageClr {
                continue
            }
            // The storage is `V?` (look for `ref V`) or a plain `V` (look for
            // `ref V?`).
            let storageIsNullable = NullableLifting.IsValueTypeNullableClr(storageClr)
            let wantedClr = if storageIsNullable { storageClr.GetGenericArguments()[0] } else { storageClr }
            for method in methods {
                if !string.Equals(method.Name, methodName, StringComparison.Ordinal) {
                    continue
                }
                let parameters = method.GetParameters()
                if !ClrOverloadResolution.TryMapSourceArgumentsToParameters(parameters, ce, offset, out var mapping) {
                    continue
                }
                let paramIndex = mapping[i]
                if paramIndex < offset ||
                    paramIndex >= parameters.Length ||
                    !parameters[paramIndex].ParameterType.IsByRef {
                    continue
                }
                let inferredMethodTypeArgs = InferCandidateMethodTypeArguments(method, parameters, mapping, i)
                let resolvedPointee = TryResolveSymbolicByRefParameterPointee(
                    parameters[paramIndex],
                    receiverType,
                    explicitMethodTypeArguments: explicitMethodTypeArguments,
                    inferredMethodTypeArguments: inferredMethodTypeArgs
                )
                let element = if resolvedPointee != nil {
                    NullableLifting.GetEffectiveClrType(resolvedPointee)
                } else {
                    parameters[paramIndex].ParameterType.GetElementType()
                }
                if element == nil ||
                    element.ContainsGenericParameters ||
                    NullableLifting.IsValueTypeNullableClr(element) == storageIsNullable {
                    continue
                }
                let elementValue = if storageIsNullable { element } else { element.GetGenericArguments()[0] }
                if !ClrTypeUtilities.AreSame(elementValue, wantedClr) {
                    continue
                }
                let location = if i < ce.Arguments.Count { ce.Arguments[i].Location } else { ce.Location }
                let methodCandidates = List[MethodBase]()
                for candidate in methods {
                    if string.Equals(candidate.Name, methodName, StringComparison.Ordinal) {
                        methodCandidates.Add(candidate)
                    }
                }
                let symbolicMethodArgs = if !explicitMethodTypeArguments.IsDefaultOrEmpty {
                    let builder = ImmutableArray.CreateBuilder[TypeSymbol?](explicitMethodTypeArguments.Length)
                    for typeArg in explicitMethodTypeArguments {
                        builder.Add(typeArg)
                    }
                    builder.MoveToImmutable()
                } else {
                    inferredMethodTypeArgs
                }
                using let _ = Diagnostics.PushCallDiagnosticContext(
                    DiagnosticBag.CallDiagnosticContext(
                        callText: ce.Location.Text,
                        callSpan: ce.Location.Span,
                        calleeName: methodName,
                        calleeMethod: method,
                        methodCandidates: methodCandidates,
                        receiverSpan: DiagnosticPayloads.ResolveReceiverSpan(ce, diagnosticText: ce.Location.Text),
                        receiverType: receiverType,
                        symbolicDeclaringType: receiverType,
                        symbolicMethodTypeArguments: symbolicMethodArgs
                    )
                )
                Diagnostics.ReportWrongValueNullableByRefArgument(
                    location,
                    parameters[paramIndex].Name ?? "value",
                    resolvedPointee ?? ClrNullability.GetParameterTypeSymbol(parameters[paramIndex]),
                    storage
                )
                return true
            }
        }
        // Issue #5558: report GS0154 when an explicit address has storage that
        // does not match a same-arity by-reference parameter.
        for var i = 0; i < arguments.Length; i++ {
            if ByRefStorageMatching.TryGetStorageType(arguments[i]) is not{} storage {
                continue
            }
            for method in methods {
                if !string.Equals(method.Name, methodName, StringComparison.Ordinal) {
                    continue
                }
                let parameters = method.GetParameters()
                if !ClrOverloadResolution.TryMapSourceArgumentsToParameters(parameters, ce, offset, out var mapping) {
                    continue
                }
                let paramIndex = mapping[i]
                if paramIndex < offset ||
                    paramIndex >= parameters.Length ||
                    !parameters[paramIndex].ParameterType.IsByRef {
                    continue
                }
                let inferredMethodTypeArgs = InferCandidateMethodTypeArguments(method, parameters, mapping, i)
                let resolvedPointee = TryResolveSymbolicByRefParameterPointee(
                    parameters[paramIndex],
                    receiverType,
                    explicitMethodTypeArguments: explicitMethodTypeArguments,
                    inferredMethodTypeArguments: inferredMethodTypeArgs
                )
                if parameters[paramIndex].ParameterType.ContainsGenericParameters && resolvedPointee == nil {
                    continue
                }
                let parameterType = ByRefStorageMatching.PreserveNominalClrPointeeType(
                    parameters[paramIndex].ParameterType,
                    resolvedPointee ?? ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                )
                if ByRefStorageMatching.AreSameStorageType(storage, parameterType, out _, out _, out _) {
                    continue
                }
                let location = if i < ce.Arguments.Count { ce.Arguments[i].Location } else { ce.Location }
                let methodCandidates = List[MethodBase]()
                for candidate in methods {
                    if string.Equals(candidate.Name, methodName, StringComparison.Ordinal) {
                        methodCandidates.Add(candidate)
                    }
                }
                let symbolicMethodArgs = if !explicitMethodTypeArguments.IsDefaultOrEmpty {
                    let builder = ImmutableArray.CreateBuilder[TypeSymbol?](explicitMethodTypeArguments.Length)
                    for typeArg in explicitMethodTypeArguments {
                        builder.Add(typeArg)
                    }
                    builder.MoveToImmutable()
                } else {
                    inferredMethodTypeArgs
                }
                using let _ = Diagnostics.PushCallDiagnosticContext(
                    DiagnosticBag.CallDiagnosticContext(
                        callText: ce.Location.Text,
                        callSpan: ce.Location.Span,
                        calleeName: methodName,
                        calleeMethod: method,
                        methodCandidates: methodCandidates,
                        receiverSpan: DiagnosticPayloads.ResolveReceiverSpan(ce, diagnosticText: ce.Location.Text),
                        receiverType: receiverType,
                        symbolicDeclaringType: receiverType,
                        symbolicMethodTypeArguments: symbolicMethodArgs
                    )
                )
                conversions.ReportByRefStorageMismatch(
                    location,
                    parameters[paramIndex].Name ?? "value",
                    parameterType,
                    storage
                )
                return true
            }
        }
        return false
    }

    private func TryProjectArgumentClrTypeFromSymbolicReceiver(
        candidates IReadOnlyList[MethodInfo],
        sourceArgumentIndex int32,
        call CallExpressionSyntax,
        receiverType TypeSymbol,
        argumentType TypeSymbol,
        @NotNullWhen(true) out projectedType Type?
    ) bool {
        projectedType = nil
        for candidate in candidates {
            let parameterIndex = MapSourceArgumentToParameter(
                candidate.GetParameters(),
                call,
                sourceArgumentIndex,
                offset: 0
            )
            if parameterIndex < 0 {
                continue
            }
            let symbolicTarget TypeSymbol? = ConversionClassifier.TrySubstituteParameterTypeFromReceiver(
                candidate,
                parameterIndex,
                receiverType
            )
            if symbolicTarget == nil {
                continue
            }
            if !CanConvertToSymbolicReceiverTarget(argumentType, symbolicTarget) {
                continue
            }
            let targetClr Type? = NullableLifting.GetEffectiveClrType(symbolicTarget) ??
                (
                    if MemberLookup.TryProjectErasedClrType(symbolicTarget, out var projected) {
                        projected
                    } else {
                        default(Type?)
                    }
                )
            if targetClr == nil || targetClr.IsSameAs(typeof(object)) {
                continue
            }
            let referenceTarget = $scope.References!!.MapClrTypeToReferences(targetClr)
            if projectedType != nil && !ClrTypeUtilities.AreSame(projectedType, referenceTarget) {
                projectedType = nil
                return false
            }
            projectedType = referenceTarget
        }
        return projectedType != nil
    }

    /// Issue #4287: whether an imported CLR instance method, already selected
    /// against a receiver's underlying type, is being called on a receiver
    /// somebody STATED is a nilable reference (`T?`). If so, reports
    /// GS0159 ("receiver may be nil"), the same diagnostic a G#-declared
    /// method gets on that receiver.
    ///
    /// This is the call-path twin of `CanBindClrInstanceMember`, which
    /// rejects a stated `T?` for member reads and writes (#4356/#4390)
    /// but was never consulted for calls. The receiver's `ClrType` is
    /// the underlying type's, so without this test `this.name.ToUpper()`
    /// on a `string?` bound directly and threw a bare
    /// `NullReferenceException` on nil.
    ///
    /// It runs <em>after</em> selection, so it changes which calls are
    /// accepted and never which member is chosen. A name that no instance
    /// method matches still falls through to the extension paths, where an
    /// extension declared over the nilable type is legal. A value-type
    /// `T?` is not affected: its members live on
    /// `Nullable<T>` itself and are safe to call on nil. A platform
    /// `T!` never reaches here as a (cref:NullableTypeSymbol);
    /// ADR-0186 §4's attributed check handles it.
    /// @param receiver The bound receiver.
    /// @param receiverSyntax The receiver's syntax, when the caller has it.
    /// @param receiverStart The receiver text's start, when it differs from the syntax's.
    /// @param ce The call.
    /// @returns `true` when GS0159 was reported.
    private func TryReportStatedNullableReceiverCall(
        receiver BoundExpression,
        receiverSyntax ExpressionSyntax?,
        receiverStart int32?,
        ce CallExpressionSyntax,
        rollbackDiagnosticMark int32 = -1
    ) bool {
        // Value-ness is asked of the SYMBOL, as SmartCastStability asks it, not
        // of `UnderlyingType.ClrType`: a receiver whose underlying type has no
        // CLR type while binding (a same-compilation class, a normalized
        // `sequence[...]`) is still a nilable reference and must not slip
        // through as "not known".
        if !receiver.Type.IsStatedNullable || receiver.Type.IsValueTypeNullable {
            return false
        }
        if rollbackDiagnosticMark >= 0 {
            Diagnostics.TruncateTo(rollbackDiagnosticMark)
        }
        let receiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
            ce,
            receiverSyntax ?? receiver.Syntax,
            receiverStart,
            ce.Location.Text
        )
        Diagnostics.ReportNilableReceiverCall(
            ce.Location,
            ce.Identifier.ValueText,
            DescribeCallReceiver(receiver, receiverSyntax, receiverStart),
            DiagnosticPayloads.ForMissingFunction(ce.Identifier.ValueText, receiverSpan, receiver.Type)
        )
        return true
    }

    private func IsApplicableNullableUnderlyingCall(
        receiver BoundExpression,
        underlyingType TypeSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol]
    ) bool {
        if ce.TypeArgumentList != nil && explicitTypeArgs == nil {
            return false
        }
        let narrowedReceiver = BoundConversionExpression(receiver.Syntax, underlyingType, receiver)
        let diagnosticMark = Diagnostics.Count
        // Reuse normal call binding as an applicability probe, then discard its
        // diagnostics so only the nullable-receiver diagnostic reaches users.
        let Succeeded = func(call BoundExpression) bool {
            return call != nil && !(call is BoundErrorExpression) && Diagnostics.Count == diagnosticMark
        }
        try {
            if underlyingType is InterfaceSymbol ifaceRecv {
                let candidates = TypeMemberModel.GetMethods(
                    ifaceRecv,
                    methodName,
                    MemberQuery.Instance(MemberKinds.Method)
                )
                if !candidates.IsDefaultOrEmpty {
                    let method FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                        candidates,
                        arguments,
                        ce,
                        methodName,
                        argumentNames
                    )
                    if method != nil &&
                        Succeeded(
                            overloads.BindUserInstanceCall(narrowedReceiver, method, arguments, ce, argumentNames)
                        ) {
                        return true
                    }
                    Diagnostics.TruncateTo(diagnosticMark)
                }
            }
            if underlyingType is TypeParameterSymbol tpRecv {
                let candidates = MemberLookup.CollectSourceInstanceMethods(tpRecv, methodName)
                if !candidates.IsDefaultOrEmpty {
                    let method FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                        candidates,
                        arguments,
                        ce,
                        methodName,
                        argumentNames
                    )
                    if method != nil &&
                        Succeeded(
                            overloads.BindUserInstanceCall(
                                narrowedReceiver,
                                method,
                                arguments,
                                ce,
                                argumentNames,
                                constrainedReceiverTypeParameter: tpRecv
                            )
                        ) {
                        return true
                    }
                    Diagnostics.TruncateTo(diagnosticMark)
                }
                if TryBindImportedInterfaceOrConstraintCall(
                    narrowedReceiver,
                    tpRecv,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var constrainedCall,
                    explicitTypeArgs: explicitTypeArgs,
                    typeArgSymbols: typeArgSymbols
                ) {
                    if Succeeded(constrainedCall) {
                        return true
                    }
                    Diagnostics.TruncateTo(diagnosticMark)
                }
            }
            if underlyingType is StructSymbol structRecv {
                let candidates = MemberLookup.CollectSourceInstanceMethods(structRecv, methodName)
                if !candidates.IsDefaultOrEmpty {
                    let method FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                        candidates,
                        arguments,
                        ce,
                        methodName,
                        argumentNames
                    )
                    if method != nil &&
                        Succeeded(
                            overloads.BindUserInstanceCall(narrowedReceiver, method, arguments, ce, argumentNames)
                        ) {
                        return true
                    }
                    Diagnostics.TruncateTo(diagnosticMark)
                }
                let defaultInterfaceMethod FunctionSymbol? = TryFindDefaultInterfaceMethod(
                    structRecv,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out _
                )
                if defaultInterfaceMethod != nil {
                    if Succeeded(
                        overloads.BindUserInstanceCall(
                            narrowedReceiver,
                            defaultInterfaceMethod,
                            arguments,
                            ce,
                            argumentNames
                        )
                    ) {
                        return true
                    }
                    Diagnostics.TruncateTo(diagnosticMark)
                }
            }
            if (underlyingType is StructSymbol || underlyingType is InterfaceSymbol) &&
                TryBindUserCallableMemberInvocation(
                    narrowedReceiver,
                    underlyingType,
                    methodName,
                    arguments,
                    ce,
                    isStatic: false,
                    out var delegateCall,
                    argumentNames: argumentNames,
                    explicitTypeArgs: explicitTypeArgs,
                    typeArgSymbols: typeArgSymbols
                ) {
                if Succeeded(delegateCall) {
                    return true
                }
                Diagnostics.TruncateTo(diagnosticMark)
            }
            if TryBindExtensionFunctionOverload(
                narrowedReceiver,
                methodName,
                arguments,
                ce,
                argumentNames,
                out var extensionCall,
                typeArgSymbols: typeArgSymbols
            ) {
                if Succeeded(extensionCall) {
                    return true
                }
                Diagnostics.TruncateTo(diagnosticMark)
            }
            if underlyingType is StructSymbol inheritedDerived &&
                (
                    GetInheritedClrBaseType(inheritedDerived, $scope.References) ?? typeof(object)
                ) is Type inheritedBaseClr &&
                TryBindInheritedClrInstanceCall(
                    narrowedReceiver,
                    inheritedBaseClr,
                    methodName,
                    arguments,
                    ce,
                    out var inheritedCall,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames,
                    allowProtectedInherited: IsCurrentThisReceiver(receiver) ||
                        IsFamilyAccessibleClrMember(inheritedBaseClr, receiver)
                ) {
                return Succeeded(inheritedCall)
            }
            if underlyingType is EnumSymbol &&
                TryBindInheritedClrInstanceCall(
                    narrowedReceiver,
                    typeof(Enum),
                    methodName,
                    arguments,
                    ce,
                    out var enumCall,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames,
                    mapEnumArgumentsToBaseClr: true
                ) {
                return Succeeded(enumCall)
            }
            if TryBindImportedExtensionCall(
                narrowedReceiver,
                methodName,
                arguments,
                ce,
                out var importedExtensionCall,
                explicitTypeArgs,
                typeArgSymbols,
                argumentNames
            ) {
                return Succeeded(importedExtensionCall)
            }
            if underlyingType is InterfaceSymbol &&
                TryBindImportedInterfaceOrConstraintCall(
                    narrowedReceiver,
                    nil,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var importedBaseCall,
                    explicitTypeArgs,
                    typeArgSymbols
                ) {
                return Succeeded(importedBaseCall)
            }
            if underlyingType is TypeParameterSymbol tpObject &&
                TryBindConstrainedObjectMemberCall(
                    narrowedReceiver,
                    tpObject,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var objectCall
                ) {
                return Succeeded(objectCall)
            }
            return underlyingType is InterfaceSymbol &&
                TryBindInterfaceObjectMemberCall(
                    narrowedReceiver,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    out var interfaceObjectCall
                ) &&
                Succeeded(interfaceObjectCall)
        } finally {
            Diagnostics.TruncateTo(diagnosticMark)
        }
    }

    private class DeferredSourceCallCandidates {
        private var instanceOverloads ImmutableArray[FunctionSymbol] = ImmutableArray[FunctionSymbol].Empty
        private var userExtensions ImmutableArray[FunctionSymbol] = ImmutableArray[FunctionSymbol].Empty

        prop InstanceOverloads ImmutableArray[FunctionSymbol] -> instanceOverloads
        prop UserExtensions ImmutableArray[FunctionSymbol] -> userExtensions
        prop InstanceReceiverType TypeSymbol?
        prop ConstrainedTypeParameter TypeParameterSymbol?
        prop HasInstanceOverloads bool -> !instanceOverloads.IsDefaultOrEmpty
        prop HasUserExtensions bool -> !userExtensions.IsDefaultOrEmpty
        prop HasAny bool -> HasInstanceOverloads || HasUserExtensions

        func AddInstanceOverloads(
            candidates ImmutableArray[FunctionSymbol],
            receiverType TypeSymbol?,
            constrainedTp TypeParameterSymbol?
        ) {
            if candidates.IsDefaultOrEmpty {
                return
            }
            if instanceOverloads.IsDefaultOrEmpty {
                instanceOverloads = candidates
                InstanceReceiverType = receiverType
                ConstrainedTypeParameter = constrainedTp
            } else {
                instanceOverloads = instanceOverloads.AddRange(candidates)
            }
        }

        func AddUserExtensions(candidates ImmutableArray[FunctionSymbol]) {
            if candidates.IsDefaultOrEmpty {
                return
            }
            userExtensions = if userExtensions.IsDefaultOrEmpty {
                candidates
            } else {
                userExtensions.AddRange(candidates)
            }
        }
    }

    private func TryBindCloserImportedOverrideTier(
        receiver BoundExpression,
        userClass StructSymbol,
        sourceMethods ImmutableArray[FunctionSymbol],
        methodName string,
        arguments ImmutableArray[BoundExpression],
        call CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if sourceMethods.IsDefaultOrEmpty ||
            GetInheritedClrBaseType(userClass, $scope.References) is not{} importedBase {
            return false
        }
        let slots = ImmutableArray.CreateBuilder[MethodInfo](sourceMethods.Length)
        let introducedInSource = ImmutableArray.CreateBuilder[FunctionSymbol]()
        for source in sourceMethods {
            var root = source
            while root.OverriddenMethod is {} parent {
                root = parent
            }
            if root.ExternalOverriddenMethod is {} importedSlot {
                slots.Add(importedSlot)
            } else {
                introducedInSource.Add(source)
            }
        }
        if slots.Count == 0 {
            return false
        }
        let snapshot = CaptureNarrowingBindSnapshot()
        if introducedInSource.Count > 0 {
            using let sourceProbe = Diagnostics.BeginTransaction()
            try {
                if overloads.TrySelectApplicableInstanceOverload(
                    introducedInSource.ToImmutable(),
                    arguments,
                    call,
                    argumentNames,
                    receiver.Type,
                    typeArgSymbols,
                    hasUnresolvedTypeArguments: false,
                    out _,
                    out _
                ) != UserCandidateMatchStatus.NoApplicableCandidate {
                    return false
                }
            } finally {
                RestoreNarrowingBindSnapshot(snapshot)
            }
        }
        let allowProtected = IsCurrentThisReceiver(receiver) || IsFamilyAccessibleClrMember(importedBase, receiver)
        using let probe = Diagnostics.BeginTransaction()
        try {
            if TryBindInheritedClrInstanceCall(
                receiver,
                importedBase,
                methodName,
                arguments,
                call,
                out var imported,
                explicitTypeArgs,
                typeArgSymbols,
                argumentNames,
                allowProtectedInherited: allowProtected,
                includeCandidate: (candidate MethodInfo) ->
                (candidate.IsPublic || allowProtected) &&
                    slots.All((slot MethodInfo) -> ClrOverloadResolution.OverloadSlotHides(candidate, slot))
            ) {
                probe.Commit()
                result = imported
                return true
            }
            return false
        } finally {
            if result == nil {
                RestoreNarrowingBindSnapshot(snapshot)
            }
        }
    }

    private func TryBindSourceInstanceOverloads(
        receiver BoundExpression,
        instanceOverloads ImmutableArray[FunctionSymbol],
        receiverType TypeSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        typeArgSymbols ImmutableArray[TypeSymbol],
        hasUnresolvedTypeArguments bool,
        constrainedTp TypeParameterSymbol?,
        deferred DeferredSourceCallCandidates,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if instanceOverloads.IsDefaultOrEmpty {
            return false
        }
        let interfaceConstraint = (receiver.Type as TypeParameterSymbol)?.InterfaceConstraint ??
            receiver.Type as InterfaceSymbol
        let mayHaveImportedBase = (
            interfaceConstraint != nil &&
                interfaceConstraint
                    .SelfAndAllBaseInterfaces()
                    .Any((iface InterfaceSymbol) -> !iface.BaseClrInterfaces.IsDefaultOrEmpty)
        ) ||
            (
                receiver.Type is StructSymbol sourceClass &&
                    GetInheritedClrBaseType(sourceClass, $scope.References) != nil &&
                    !instanceOverloads.Any(
                        (candidate FunctionSymbol) ->
                        OverloadResolver.IsApplicableUserCallable(candidate, arguments.Length, argumentNames)
                    )
            )
        if !mayHaveImportedBase && !HasAnyExtensionCandidateForName(receiver.Type, methodName) {
            let selected FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                instanceOverloads,
                arguments,
                ce,
                methodName,
                argumentNames,
                receiverType,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
            )
            if selected == nil {
                result = BoundErrorExpression(nil)
                return true
            }
            result = overloads.BindUserInstanceCall(
                receiver,
                selected,
                arguments,
                ce,
                argumentNames,
                constrainedReceiverTypeParameter: constrainedTp,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
            )
            return true
        }
        let status = overloads.TrySelectApplicableInstanceOverload(
            instanceOverloads,
            arguments,
            ce,
            argumentNames,
            receiverType,
            typeArgSymbols,
            hasUnresolvedTypeArguments,
            out var applicableSelected,
            out var applicableInstanceCandidates,
            receiverPrepended: false
        )
        switch status {
            case UserCandidateMatchStatus.Matched {
                CallCandidateRecorder.RecordFunctions(instanceOverloads, receiverType)
                result = overloads.BindUserInstanceCall(
                    receiver,
                    Invariant.Required(
                        applicableSelected,
                        "a matched instance overload selection returns a function",
                        expression: "applicableSelected"
                    ),
                    arguments,
                    ce,
                    argumentNames,
                    constrainedReceiverTypeParameter: constrainedTp,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
                )
                return true
            }
            case UserCandidateMatchStatus.Ambiguous {
                let _ = overloads.SelectInstanceOverloadOrReport(
                    applicableInstanceCandidates,
                    arguments,
                    ce,
                    methodName,
                    argumentNames,
                    receiverType,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
                )
                result = BoundErrorExpression(nil)
                return true
            }
            default {
                deferred.AddInstanceOverloads(instanceOverloads, receiverType, constrainedTp)
                return false
            }
        }
    }

    private func TryReportDeferredSourceMemberFailure(
        receiver BoundExpression,
        deferred DeferredSourceCallCandidates,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        explicitTypeArgs []?Type,
        hasUnresolvedTypeArguments bool,
        @NotNullWhen(true) out result BoundExpression?,
        additionalClrCandidates IReadOnlyList[MethodInfo]? = nil
    ) bool {
        result = nil
        if !deferred.HasAny {
            return false
        }
        if ce.TypeArgumentList is {} typeArgList {
            let explicitArity = typeArgList.Arguments.Count
            let applicableImportedExts = CollectApplicableExtensionTypeArgumentCandidates(
                receiver.Type,
                methodName,
                explicitTypeArgs,
                hasDirectInstanceCandidates: deferred.HasInstanceOverloads ||
                    (additionalClrCandidates != nil && additionalClrCandidates.Count > 0)
            )
            var hasAnyGeneric = false
            var firstGenericArity = 0
            var matchingValueArityGenericArity = 0
            let matchingInstance = ImmutableArray.CreateBuilder[FunctionSymbol]()
            let matchingExtensions = ImmutableArray.CreateBuilder[FunctionSymbol]()
            var hasMatchingClr = false
            let InspectUserSet = func(
                candidates ImmutableArray[FunctionSymbol],
                isExtension bool,
                matches ImmutableArray[FunctionSymbol].Builder
            ) {
                if candidates.IsDefaultOrEmpty {
                    return
                }
                for cand in candidates {
                    if !cand.IsGeneric {
                        continue
                    }
                    let genericArity = cand.TypeParameters.Length
                    if !hasAnyGeneric {
                        hasAnyGeneric = true
                        firstGenericArity = genericArity
                    }
                    if genericArity == explicitArity {
                        matches.Add(cand)
                        continue
                    }
                    if matchingValueArityGenericArity == 0 {
                        let paramOffset = if isExtension || cand.ExplicitReceiverParameter != nil { 1 } else { 0 }
                        let callableCount = cand.Parameters.Length - paramOffset
                        let isVariadic = callableCount > 0 && cand.Parameters[cand.Parameters.Length - 1].IsVariadic
                        let fixedCount = if isVariadic { callableCount - 1 } else { callableCount }
                        var requiredCount = fixedCount
                        for var i = fixedCount - 1; i >= 0; i-- {
                            if cand.Parameters[i + paramOffset].HasExplicitDefaultValue {
                                requiredCount = i
                            } else {
                                break
                            }
                        }
                        if arguments.Length >= requiredCount && (isVariadic || arguments.Length <= callableCount) {
                            matchingValueArityGenericArity = genericArity
                        }
                    }
                }
            }
            let InspectClrSet = func(candidates IReadOnlyList[MethodInfo]?, offset int32) {
                if candidates == nil {
                    return
                }
                for candidate in candidates {
                    if candidate == nil || !candidate.IsGenericMethodDefinition {
                        continue
                    }
                    let genericArity = candidate.GetGenericArguments().Length
                    if !hasAnyGeneric {
                        hasAnyGeneric = true
                        firstGenericArity = genericArity
                    }
                    if genericArity == explicitArity {
                        hasMatchingClr = true
                        continue
                    }
                    if matchingValueArityGenericArity == 0 {
                        let parameters = candidate.GetParameters()
                        let expectedParamCount = arguments.Length + offset
                        let paramsIndex = ClrOverloadResolution.GetParamsParameterIndex(candidate)
                        if parameters.Length == expectedParamCount ||
                            (
                                expectedParamCount < parameters.Length &&
                                    ClrOverloadResolution.IsOptionalParameter(parameters[expectedParamCount])
                            ) ||
                            (paramsIndex >= 0 && paramsIndex <= expectedParamCount) {
                            matchingValueArityGenericArity = genericArity
                        }
                    }
                }
            }
            InspectUserSet(deferred.InstanceOverloads, isExtension: false, matchingInstance)
            InspectUserSet(deferred.UserExtensions, isExtension: true, matchingExtensions)
            InspectClrSet(additionalClrCandidates, offset: 0)
            InspectClrSet(applicableImportedExts, offset: 1)
            if matchingInstance.Count == 0 && matchingExtensions.Count == 0 && !hasMatchingClr {
                if !hasAnyGeneric {
                    overloads.ReportTypeArgumentsOnNonGenericFunction(
                        typeArgList,
                        methodName,
                        typeArgumentsBound: true,
                        rejectedCall: ce
                    )
                } else {
                    let expectedArity = if matchingValueArityGenericArity > 0 {
                        matchingValueArityGenericArity
                    } else {
                        firstGenericArity
                    }
                    Diagnostics.ReportInapplicableCall(
                        ce,
                        () -> Diagnostics.ReportWrongTypeArgumentCount(
                            typeArgList.Location,
                            methodName,
                            expectedArity,
                            explicitArity
                        )
                    )
                }
                result = BoundErrorExpression(nil)
                return true
            }
            if hasUnresolvedTypeArguments {
                result = BoundErrorExpression(nil)
                return true
            }
            if matchingInstance.Count > 0 {
                let matching = matchingInstance.ToImmutable()
                let selected FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                    matching,
                    arguments,
                    ce,
                    methodName,
                    argumentNames,
                    deferred.InstanceReceiverType,
                    typeArgumentsAlreadyBound: false
                )
                result = if selected == nil {
                    cast[BoundExpression](BoundErrorExpression(nil))
                } else {
                    overloads.BindUserInstanceCall(
                        receiver,
                        selected,
                        arguments,
                        ce,
                        argumentNames,
                        constrainedReceiverTypeParameter: deferred.ConstrainedTypeParameter,
                        typeArgumentsAlreadyBound: false
                    )
                }
                return true
            }
            if matchingExtensions.Count > 0 {
                let matching = matchingExtensions.ToImmutable()
                PrependExtensionReceiverArguments(receiver, arguments, argumentNames, out var allArgs, out var allNames)
                let selected FunctionSymbol? = if matching.Length == 1 {
                    matching[0]
                } else {
                    overloads.SelectInstanceOverloadOrReport(
                        matching,
                        allArgs,
                        ce,
                        methodName,
                        allNames,
                        receiver.Type,
                        typeArgumentsAlreadyBound: false,
                        receiverPrepended: true
                    )
                }
                result = if selected == nil {
                    cast[BoundExpression](BoundErrorExpression(nil))
                } else {
                    overloads.BindExtensionFunctionCall(
                        receiver,
                        selected,
                        arguments,
                        ce,
                        argumentNames,
                        typeArgumentsAlreadyBound: false
                    )
                }
                return true
            }
            return false
        }
        if deferred.HasInstanceOverloads && !deferred.HasUserExtensions {
            let selected FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                deferred.InstanceOverloads,
                arguments,
                ce,
                methodName,
                argumentNames,
                deferred.InstanceReceiverType,
                typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
            )
            result = if selected == nil {
                cast[BoundExpression](BoundErrorExpression(nil))
            } else {
                overloads.BindUserInstanceCall(
                    receiver,
                    selected,
                    arguments,
                    ce,
                    argumentNames,
                    constrainedReceiverTypeParameter: deferred.ConstrainedTypeParameter,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
                )
            }
            return true
        }
        if !deferred.HasInstanceOverloads && deferred.HasUserExtensions {
            PrependExtensionReceiverArguments(receiver, arguments, argumentNames, out var allArgs, out var allNames)
            let selected FunctionSymbol? = if deferred.UserExtensions.Length == 1 {
                deferred.UserExtensions[0]
            } else {
                overloads.SelectInstanceOverloadOrReport(
                    deferred.UserExtensions,
                    allArgs,
                    ce,
                    methodName,
                    allNames,
                    receiver.Type,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
                    receiverPrepended: true
                )
            }
            result = if selected == nil {
                cast[BoundExpression](BoundErrorExpression(nil))
            } else {
                overloads.BindExtensionFunctionCall(
                    receiver,
                    selected,
                    arguments,
                    ce,
                    argumentNames,
                    typeArgumentsAlreadyBound: hasUnresolvedTypeArguments
                )
            }
            CallCandidateRecorder.RecordExtensionFunctions(deferred.UserExtensions)
            return true
        }
        CallCandidateRecorder.RecordFunctions(deferred.InstanceOverloads, deferred.InstanceReceiverType)
        CallCandidateRecorder.RecordExtensionFunctions(deferred.UserExtensions)
        if arguments.Any(
            (argument BoundExpression) -> argument.Type == TypeSymbol.Error &&
                !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument) &&
                !ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _) &&
                !(argument is BoundErrorExpression{Syntax: LambdaExpressionSyntax})
        ) {
            result = BoundErrorExpression(ce)
            return true
        }
        if overloads.TryReportNullSafetyMismatch(
            deferred.InstanceOverloads,
            arguments,
            ce,
            methodName,
            deferred.InstanceReceiverType,
            receiverPrepended: false
        ) {
            result = BoundErrorExpression(nil)
            return true
        }
        PrependExtensionReceiverArguments(receiver, arguments, argumentNames, out var extArgs, out _)
        if overloads.TryReportNullSafetyMismatch(
            deferred.UserExtensions,
            extArgs,
            ce,
            methodName,
            receiver.Type,
            receiverPrepended: true
        ) {
            result = BoundErrorExpression(nil)
            return true
        }
        Diagnostics.ReportNoApplicableOverload(ce.Identifier.Location, methodName)
        result = BoundErrorExpression(nil)
        return true
    }

    /// Reports GS0148 when explicit type arguments match no CLR candidate, or GS0643 when no candidate is
    /// generic (#6203). Suppresses GS0159 when a matching-arity generic candidate exists after GS0113
    /// (#6200, #6201).
    private func TryHandleFailedClrMethodTypeArguments(
        call CallExpressionSyntax,
        directCandidates IReadOnlyList[MethodInfo]?,
        extensionCandidates IReadOnlyList[MethodInfo]?,
        typeArgumentList TypeArgumentListSyntax,
        methodName string,
        argumentCount int32,
        hasUnresolvedTypeArguments bool
    ) bool {
        let hasDirect = directCandidates != nil && directCandidates.Count > 0
        let hasExtensions = extensionCandidates != nil && extensionCandidates.Count > 0
        if !hasDirect && !hasExtensions {
            return false
        }
        let explicitArity = typeArgumentList.Arguments.Count
        var hasMatchingArity = false
        var hasAnyGeneric = false
        var firstGenericArity = 0
        var matchingValueArityGenericArity = 0
        let InspectCandidates = func(candidates IReadOnlyList[MethodInfo]?, offset int32) {
            if candidates == nil {
                return
            }
            for candidate in candidates {
                if candidate == nil || !candidate.IsGenericMethodDefinition {
                    continue
                }
                let genericArity = candidate.GetGenericArguments().Length
                if !hasAnyGeneric {
                    hasAnyGeneric = true
                    firstGenericArity = genericArity
                }
                if genericArity == explicitArity {
                    hasMatchingArity = true
                    return
                }
                if matchingValueArityGenericArity == 0 {
                    let parameters = candidate.GetParameters()
                    let expectedParamCount = argumentCount + offset
                    let paramsIndex = ClrOverloadResolution.GetParamsParameterIndex(candidate)
                    if parameters.Length == expectedParamCount ||
                        (
                            expectedParamCount < parameters.Length &&
                                ClrOverloadResolution.IsOptionalParameter(parameters[expectedParamCount])
                        ) ||
                        (paramsIndex >= 0 && paramsIndex <= expectedParamCount) {
                        matchingValueArityGenericArity = genericArity
                    }
                }
            }
        }
        InspectCandidates(directCandidates, 0)
        if !hasMatchingArity {
            InspectCandidates(extensionCandidates, 1)
        }
        if !hasMatchingArity {
            let expectedArity = if !hasAnyGeneric {
                0
            } else if matchingValueArityGenericArity > 0 {
                matchingValueArityGenericArity
            } else {
                firstGenericArity
            }
            Diagnostics.ReportInapplicableCall(
                call,
                () -> Diagnostics.ReportWrongTypeArgumentCount(
                    typeArgumentList.Location,
                    methodName,
                    expectedArity,
                    explicitArity
                )
            )
            return true
        }
        return hasUnresolvedTypeArguments
    }

    private func WithInterfaceObjectFallbackCandidates(
        clrType Type?,
        candidates List[MethodInfo],
        methodName string
    ) List[MethodInfo] {
        if clrType?.IsInterface != true {
            return candidates
        }
        let combined = List[MethodInfo](candidates)
        combined.AddRange(MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(object), methodName))
        return combined
    }

    private func CollectSymbolicPathClrCandidates(receiverType TypeSymbol?, methodName string) List[MethodInfo] {
        let candidates = List[MethodInfo]()
        if receiverType == nil {
            return candidates
        }
        if receiverType is TypeParameterSymbol tp {
            if MemberLookupHandleQueries.TryGetReflectionType(
                tp.ClrInterfaceConstraint ?? tp.ClassConstraint,
                $scope.References,
                out var constraintClr,
                allowSymbolicErasure: true
            ) {
                candidates.AddRange(MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(constraintClr, methodName))
            }
            candidates.AddRange(MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(object), methodName))
            return candidates
        }
        if receiverType is StructSymbol derived {
            let baseClr = GetInheritedClrBaseType(derived, $scope.References) ?? typeof(object)
            candidates.AddRange(MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(baseClr, methodName))
            for protectedCandidate in CollectBaseClrMethodCandidates(baseClr, methodName) {
                if !MemberLookup.HasSameSignature(candidates, protectedCandidate) {
                    candidates.Add(protectedCandidate)
                }
            }
            return candidates
        }
        if receiverType is EnumSymbol {
            candidates.AddRange(MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(Enum), methodName))
            return candidates
        }
        if receiverType is InterfaceSymbol iface {
            candidates.AddRange(MemberLookup.GetInterfaceImportedBaseInstanceMethods(iface, methodName, out _))
            candidates.AddRange(MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(object), methodName))
        }
        return candidates
    }

    private func CollectApplicableExtensionTypeArgumentCandidates(
        receiverType TypeSymbol?,
        methodName string,
        explicitTypeArgs []?Type = nil,
        hasDirectInstanceCandidates bool = false
    ) List[MethodInfo] {
        let result = List[MethodInfo]()
        if receiverType == nil {
            return result
        }
        for method in MemberLookup.ExcludeErasureOnlyEnumCandidates(
            this.memberLookup.CollectImportedExtensionMethods(methodName),
            ImmutableArray.Create(receiverType)
        ) {
            try {
                if ClrOverloadResolution.CanAcceptExtensionReceiverForTypeArgumentDiagnostic(
                    method,
                    receiverType,
                    explicitTypeArgs,
                    hasDirectInstanceCandidates
                ) {
                    result.Add(method)
                }
            } catch (ex Exception) when ex is ArgumentException ||
                ex is InvalidOperationException ||
                ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
        }
        return result
    }

    private func TryBindSymbolicNullableInstanceCall(
        receiver BoundExpression,
        nullableReceiver TypeSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if !nullableReceiver.TryGetStatedNullableUnderlying(out var underlying) {
            return false
        }
        // Symbolic storage does not grant source value types the CLR Nullable member surface (#3034).
        if ce.TypeArgumentList != nil || (methodName != "GetValueOrDefault" && underlying is not TupleTypeSymbol) {
            return false
        }
        if !$scope.References!!.TryGetMemberLookupType(typeof(System.Nullable[_]), out var openNullable) ||
            openNullable == nil {
            Diagnostics.ReportTargetFrameworkMemberUnavailable(ce.Location, "System.Nullable`1." + methodName)
            result = BoundErrorExpression(nil)
            return true
        }
        if methodName != "GetValueOrDefault" {
            return TryBindInheritedClrInstanceCall(
                receiver,
                openNullable,
                methodName,
                arguments,
                ce,
                out result,
                argumentNames: argumentNames
            )
        }
        var openMethod MethodInfo? = nil
        for candidate in openNullable.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
            if candidate.Name == "GetValueOrDefault" && candidate.GetParameters().Length == arguments.Length {
                openMethod = candidate
                break
            }
        }
        if openMethod == nil {
            return false
        }
        if arguments.Length == 0 {
            result = BoundImportedInstanceCallExpression(
                ce,
                receiver,
                openMethod,
                underlying,
                ImmutableArray[BoundExpression].Empty
            )
            return true
        }
        let parameterName = openMethod.GetParameters()[0].Name ?? "defaultValue"
        if !argumentNames.IsDefault && !string.IsNullOrEmpty(argumentNames[0]) && argumentNames[0] != parameterName {
            return false
        }
        if ce.Arguments[0] is RefArgumentExpressionSyntax {
            return false
        }
        let diagnosticMark = Diagnostics.Count
        let conversionTarget = RelaxLenientPlatformTarget(arguments[0].Type, underlying)
        let convertedArgument = conversions.BindConversion(ce.Arguments[0].Location, arguments[0], conversionTarget)
        if Diagnostics.Count != diagnosticMark {
            Diagnostics.TruncateTo(diagnosticMark)
            return false
        }
        result = BoundImportedInstanceCallExpression(
            ce,
            receiver,
            openMethod,
            underlying,
            ImmutableArray.Create(convertedArgument)
        )
        return true
    }

    private func RelaxLenientPlatformTarget(source TypeSymbol, target TypeSymbol) TypeSymbol {
        if source == target || Conversion.Classify(source, target).IsImplicit {
            return target
        }
        if source is TupleTypeSymbol sourceTuple &&
            target is TupleTypeSymbol targetTuple &&
            sourceTuple.Arity == targetTuple.Arity {
            let elements = ImmutableArray.CreateBuilder[TypeSymbol](targetTuple.Arity)
            var changed = false
            for var i = 0; i < targetTuple.Arity; i++ {
                let relaxed = RelaxLenientPlatformTarget(sourceTuple.ElementTypes[i], targetTuple.ElementTypes[i])
                changed |= !object.ReferenceEquals(relaxed, targetTuple.ElementTypes[i])
                elements.Add(relaxed)
            }
            return if !changed {
                target
            } else if targetTuple.HasNames {
                TupleTypeSymbol.Get(elements.MoveToImmutable(), targetTuple.ElementNames)
            } else {
                TupleTypeSymbol.Get(elements.MoveToImmutable())
            }
        }
        if !(
            source.IsStatedNullable &&
                !target.IsStatedNullable &&
                target.ReferenceNullability != ReferenceNullabilityKind.Platform
        ) &&
            Conversion.TryRelatePlatformContainer(
                source,
                target,
                out var isImplicit,
                out var rejectsImportedParameter
            ) &&
            !isImplicit &&
            !rejectsImportedParameter {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
                return source
            }
            let strippedTarget = target.StripToBareShape()
            if Conversion.Classify(source, strippedTarget).IsImplicit {
                return strippedTarget
            }
        }
        return target
    }

    shared {
        /// Issue #320: computes a return-type override for an imported generic method
        /// closed over explicit type arguments. When the method's open return type is
        /// exactly one of its method type parameters, the real return type is the
        /// corresponding explicit type-argument symbol (recovering a user-defined type
        /// that was closed with an (cref:object) placeholder). Returns
        /// `null` when no override is needed, so callers keep their
        /// existing return-type derivation.
        /// @param closed The closed generic method selected by overload resolution.
        /// @param typeArgSymbols The explicit type-argument symbols, or default.
        /// @returns The override return type symbol, or `null`.
        private func ResolveImportedGenericReturnType(
            closed MethodInfo,
            typeArgSymbols ImmutableArray[TypeSymbol]
        ) TypeSymbol? {
            if !typeArgSymbols.IsDefaultOrEmpty &&
                ClrOverloadResolution.TryGetGenericMethodParameterReturnPosition(closed, out var position) &&
                position >= 0 &&
                position < typeArgSymbols.Length {
                // #4451: the same explicit-argument rule the symbolic vector
                // applies, so an oblivious `T Echo<T>(T)` returns `string!`.
                return MemberLookup.ApplyExplicitMethodTypeArgument(closed, position, typeArgSymbols[position])
            }
            return nil
        }

        /// Issue #1320: a `sequence[T]` / `asyncsequence[T]` (iterator
        /// return types, aliases for `IEnumerable<T>` /
        /// `IAsyncEnumerable<T>`) or a user-element array receiver over a
        /// same-compilation user element type has a `null`
        /// (cref:TypeSymbol.ClrType) during binding (the element type is not
        /// yet emitted). That null ClrType caused instance-method lookup
        /// (e.g. `GetEnumerator`) to dead-end with GS0159, even though the same
        /// call resolves on an explicitly-typed `IEnumerable[T]` parameter
        /// (whose ClrType type-erases to `IEnumerable<object>`) and on a
        /// primitive-element `sequence[int32]` / array. Normalize such a
        /// receiver to the equivalent type-erased shape so the shared CLR
        /// member-lookup + symbolic return-type recovery path resolves it uniformly:
        /// - `sequence[T]` → a constructed (cref:ImportedTypeSymbol) over `IEnumerable<>` with the symbolic
        /// `[T]` argument (so the generic `GetEnumerator() → IEnumerator[T]` overload and its element-typed
        /// return are recovered, exactly as for an `IEnumerable[T]` parameter).
        /// - `asyncsequence[T]` → the `IAsyncEnumerable<>` counterpart.
        /// - user-element array / slice → a plain (cref:ImportedTypeSymbol) over the erased array CLR type
        /// (e.g. `object[]`), reaching parity with a primitive-element array (which finds the non-generic
        /// `GetEnumerator()`).
        /// - issue #3311: open `map[K, V]` (null ClrType) → the symbolic constructed `Dictionary[K, V]` view,
        /// so the CLR-interop member surface (`ContainsKey`, `TryGetValue`, `GetEnumerator`, …) resolves
        /// exactly as on an explicit `Dictionary[K, V]` receiver.
        /// The bound call keeps the original receiver expression; the emitter
        /// already normalizes sequence/array receivers
        /// (`TryNormalizeToSymbolicContainer`), so emission is unaffected.
        /// Returns `false` when no normalization applies.
        /// @param receiverType The receiver's static type symbol.
        /// @param normalized The normalized receiver type, on success.
        /// @returns `true` when a normalized receiver type was produced.
        internal func TryNormalizeSymbolicEnumerableReceiver(
            receiverType TypeSymbol?,
            @NotNullWhen(true) out normalized TypeSymbol?
        ) bool {
            normalized = nil
            if receiverType == nil || CallBindingHandleQueries.HasConcreteClrBacking(receiverType) {
                return false
            }
            switch receiverType {
                case seq is SequenceTypeSymbol {
                    normalized = ImportedTypeSymbol.GetConstructed(
                        typeof(IEnumerable[object]),
                        typeof(System.Collections.Generic.IEnumerable[_]),
                        ImmutableArray.Create(seq.ElementType)
                    )
                    return true
                }
                case aseq is AsyncSequenceTypeSymbol {
                    normalized = ImportedTypeSymbol.GetConstructed(
                        typeof(IAsyncEnumerable[object]),
                        typeof(System.Collections.Generic.IAsyncEnumerable[_]),
                        ImmutableArray.Create(aseq.ElementType)
                    )
                    return true
                }
                case _ is ArrayTypeSymbol or _ is SliceTypeSymbol or _ is RectangularArrayTypeSymbol {
                    if MemberLookup.TryProjectErasedClrType(receiverType, out var erasedArray) {
                        normalized = ImportedTypeSymbol.GetWithoutNullability(
                            erasedArray,
                            NullabilityFreeReason.TypeStructure
                        )
                        return true
                    }
                    return false
                }
                case MapTypeSymbol {
                    // Issue #3311: interop member calls on an open-generic map
                    // receiver (`items.ContainsKey(k)` where `items : map[K, V]`
                    // with type-parameter K/V) dead-ended with GS0159 because the
                    // receiver's ClrType is null by construction. Its runtime
                    // backing is always `Dictionary<K, V>`, so normalize to the
                    // same symbolic constructed shape an explicit
                    // `Dictionary[K, V]` receiver carries (#313/#794/#1107): the
                    // erased closed ClrType drives member lookup, the symbolic
                    // [K, V] arguments drive return/parameter/out-var
                    // re-projection, and the emitter parents the MemberRefs at
                    // the `Dictionary<!K, !V>` TypeSpec
                    // (TryNormalizeToSymbolicContainer's map arm).
                    if MemberLookup.TryGetSymbolicOpenReceiverView(receiverType, out var mapView) {
                        normalized = mapView
                        return true
                    }
                    return false
                }
                case ChannelTypeSymbol {
                    // ADR-0174 D12: a `chan[T]` over a same-compilation or
                    // type-parameter element (`ch.Close()` where `ch : chan[Pair]`)
                    // normalizes to the symbolic constructed Channel<T> /
                    // ChannelReader<T> / ChannelWriter<T> view for the same reason.
                    if MemberLookup.TryGetSymbolicOpenChannelReceiverView(receiverType, out var channelView) {
                        normalized = channelView
                        return true
                    }
                    return false
                }
                default {
                    return false
                }
            }
        }

        /// ADR-0155: (cref:ImmutableArray{T}) is invariant, so a fully-resolved
        /// `ImmutableArray<TypeSymbol>` (every explicit type argument is
        /// known) does not implicitly widen to the
        /// `ImmutableArray<TypeSymbol?>` shape the symbolic-inference APIs
        /// (`*MethodTypeArguments` / `symbolicMethodTypeArgs`) use to mean
        /// "this position is still unresolved". Every element here is already
        /// non-null, so the projection is a pure annotation widening, never a data
        /// loss.
        private func AsNullableElements(types ImmutableArray[TypeSymbol]) ImmutableArray[TypeSymbol?] {
            if types.IsDefault {
                return default(ImmutableArray[TypeSymbol?])
            }
            let nullableTypes = ImmutableArray.CreateBuilder[TypeSymbol?](types.Length)
            for type in types {
                nullableTypes.Add(type)
            }
            return nullableTypes.MoveToImmutable()
        }

        /// Issue #891: determines whether the supplied expression is an arrow
        /// lambda with at least one parameter whose type is omitted, so its
        /// parameter type(s) must be inferred from a target delegate.
        private func IsUntypedArrowLambda(inner ExpressionSyntax) bool {
            if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambda {
                return false
            }
            for var i = 0; i < lambda.Parameters.Count; i++ {
                if lambda.Parameters[i].Type == nil {
                    return true
                }
            }
            return false
        }

        private func TryResolveTargetDependentBlockTarget(
            candidateParameterLists IReadOnlyList[[]ParameterInfo],
            parameterOffset int32,
            sourceArgumentCount int32,
            sourceArgumentIndex int32,
            argumentName string?,
            syntax ExpressionSyntax,
            @NotNullWhen(true) out target TypeSymbol?,
            out hadConflict bool
        ) bool {
            target = nil
            hadConflict = false
            for parameters in candidateParameterLists {
                let visibleParameterCount = parameters.Length - parameterOffset
                let hasParams = parameters.Length > parameterOffset &&
                    ClrOverloadResolution.IsParamsArrayParameter(parameters[^1])
                var requiredCount = 0
                let visibleEnd = parameterOffset +
                    (if hasParams { visibleParameterCount - 1 } else { visibleParameterCount })
                for var i = parameterOffset; i < visibleEnd; i++ {
                    if !parameters[i].IsOptional {
                        requiredCount++
                    }
                }
                if sourceArgumentCount < requiredCount || (!hasParams && sourceArgumentCount > visibleParameterCount) {
                    continue
                }
                var parameterIndex = sourceArgumentIndex + parameterOffset
                if !string.IsNullOrEmpty(argumentName) {
                    parameterIndex = -1
                    for var i = 0; i < parameters.Length; i++ {
                        if string.Equals(parameters[i].Name, argumentName, StringComparison.Ordinal) {
                            parameterIndex = i
                            break
                        }
                    }
                }
                if parameterIndex < 0 || parameterIndex >= parameters.Length {
                    continue
                }
                let parameterType = parameters[parameterIndex].ParameterType
                if parameterType.ContainsGenericParameters {
                    continue
                }
                let candidateTarget = ClrNullability.GetParameterTypeSymbol(parameters[parameterIndex])
                if !CanTargetDependentBlockArgument(syntax, candidateTarget) {
                    continue
                }
                if target == nil {
                    target = candidateTarget
                } else if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(target, candidateTarget) {
                    target = nil
                    hadConflict = true
                    return false
                }
            }
            return target != nil
        }

        /// Issue #1330: resolves the open generic <em>type</em> definition's method
        /// corresponding to [`closedMethod`](paramref) (a static method on the
        /// type-erased closed shape, e.g. `Comparer<object>.Create`) by
        /// metadata-token identity, yielding e.g. `Comparer<>.Create`
        /// whose parameter/return types are stated in terms of the type's open
        /// generic parameters.
        private func TryResolveOpenStaticMethod(
            openDefinition Type?,
            closedMethod MethodInfo,
            @NotNullWhen(true) out openMethod MethodInfo?
        ) bool -> TryResolveOpenMethodByToken(openDefinition, closedMethod, BindingFlags.Static, out openMethod)

        /// Issue #2365: instance-method sibling of (cref:TryResolveOpenStaticMethod).
        /// Resolves the open generic <em>type</em> definition's INSTANCE method
        /// corresponding to [`closedMethod`](paramref) (a non-generic instance
        /// method reflected off a constructed generic receiver, e.g.
        /// `CreateTableBuilder<object>.PrimaryKey`) by metadata-token
        /// identity, yielding the open shape (e.g. `CreateTableBuilder<>.PrimaryKey`)
        /// whose parameter types are stated in terms of the type's own open generic
        /// parameters. This lets a delegate/expression-tree parameter that closes
        /// over the DECLARING TYPE's type parameter (rather than a method-level one)
        /// recover its symbolic shape even though the method itself is not generic.
        private func TryResolveOpenInstanceMethod(
            openDefinition Type?,
            closedMethod MethodInfo,
            @NotNullWhen(true) out openMethod MethodInfo?
        ) bool -> TryResolveOpenMethodByToken(openDefinition, closedMethod, BindingFlags.Instance, out openMethod)

        private func TryResolveOpenMethodByToken(
            openDefinition Type?,
            closedMethod MethodInfo?,
            kindFlag BindingFlags,
            @NotNullWhen(true) out openMethod MethodInfo?
        ) bool {
            openMethod = nil
            if openDefinition == nil || closedMethod == nil {
                return false
            }
            try {
                openMethod = ClrTypeUtilities.FindMetadataDefinition(
                    openDefinition,
                    closedMethod,
                    kindFlag | BindingFlags.Public | BindingFlags.NonPublic
                ) as MethodInfo
                return openMethod != nil
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
        }

        /// Issue #1330 / ADR-0193 Phase 4: builds a (cref:FunctionTypeSymbol)
        /// for an open delegate parameter by projecting the parameter through
        /// (cref:MemberLookup.GetClrOpenParameterPointeeTypeSymbol) so both
        /// symbolic type arguments and declaration nullability are merged.
        /// Returns `false` when the parameter is not a delegate type.
        private func TryBuildSymbolicDelegateTarget(
            openParameter ParameterInfo,
            openDefinition Type?,
            symbolicArgs ImmutableArray[TypeSymbol],
            @NotNullWhen(true) out mapped TypeSymbol?,
            @NotNullWhen(true) out target FunctionTypeSymbol?,
            openMethod MethodInfo? = nil,
            methodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
        ) bool {
            mapped = nil
            target = nil
            // Issue #5543: a lambda is a plain value, so reject `ref`/`out`
            // slots while preserving `in` parameters (whose plain-value type is
            // unwrapped by GetPlainValueClrParameterType).
            if ConversionClassifier.GetPlainValueClrParameterType(openParameter).IsByRef {
                return false
            }
            // Issue #2918: substitute the complete parameter before asking whether
            // it is a lambda target. The open parameter may itself be `T`, while
            // the receiver or method closes `T` to `Action[Src]`.
            let merged = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                openParameter,
                openDefinition,
                symbolicArgs,
                openMethod,
                methodTypeArgs
            )
            if merged == TypeSymbol.Error ||
                !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(merged, out var candidate) {
                return false
            }
            mapped = merged.StripTopLevelReferenceNullability()
            target = candidate
            return true
        }

        private func StripTopLevelNullability(type TypeSymbol) TypeSymbol -> type.StripTopLevelReferenceNullability()

        private func UnwrapExpressionTreeDelegate(
            type TypeSymbol
        ) TypeSymbol -> if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(type, out var delegateType) {
            delegateType
        } else {
            type
        }

        private func IsCanonicalFunctionDelegate(type TypeSymbol) bool ->
        CallBindingHandleQueries.IsCanonicalFunctionDelegate(UnwrapExpressionTreeDelegate(type))

        private func ShouldConvertToNominalDelegate(type TypeSymbol) bool {
            var type = type
            if IsCanonicalFunctionDelegate(type) {
                return false
            }
            type = UnwrapExpressionTreeDelegate(type)
            return !TypeSymbol.ContainsTypeParameter(type) &&
                !ConversionMetadataHelpers.ContainsOpenGenericParameters(type)
        }

        private func SameDelegateIdentity(left TypeSymbol, right TypeSymbol) bool ->
        CallBindingHandleQueries.SameDelegateIdentity(left, right, UnwrapExpressionTreeDelegate)

        /// Issue #1512 / #2365: builds a symbolic (cref:FunctionTypeSymbol) for
        /// a lambda argument bound to a CLR/imported method whose delegate (or
        /// `Expression<TDelegate>`-wrapped delegate) parameter mentions a
        /// generic type parameter — either a METHOD-level one (e.g.
        /// `Task.ContinueWith<TResult>(Func<Task,TResult>)`, #1512) or
        /// the DECLARING TYPE's own type parameter closed over by a symbolic
        /// receiver on a non-generic method (e.g.
        /// `CreateTableBuilder<TColumns>.PrimaryKey(Expression<Func<TColumns,object>>)`,
        /// #2365). The CLOSED method's parameter is type-erased
        /// (`Expression<Func<object,object>>` / `Func<Task,object>`),
        /// which would force the lambda's bound function type — and therefore its
        /// synthesized return/parameter shape — to `object`, producing an
        /// unverifiable delegate. This recovers the real shape by substituting the
        /// inferred symbolic method type arguments AND/OR the receiver's symbolic
        /// type arguments through the OPEN method's delegate parameter via
        /// (cref:MemberLookup.MapOpenClrTypeToSymbolic(Type, Type, ImmutableArray{TypeSymbol}, MethodInfo,
        /// ImmutableArray{TypeSymbol})),
        /// unwrapping an `Expression<TDelegate>` parameter shape to its
        /// inner delegate first so both direct-delegate and expression-tree targets
        /// share the same recovery path. Returns `false` (deferring
        /// to the erased target) when neither the method nor the receiver carries a
        /// symbolic type argument, the parameter is not a delegate/expression-tree
        /// shape, or no recovered position contains a type parameter /
        /// same-compilation user type.
        private func TryBuildSymbolicDelegateTargetForMethodParam(
            closedMethod MethodInfo?,
            paramIndex int32,
            symbolicMethodTypeArgs ImmutableArray[TypeSymbol?],
            receiverType TypeSymbol?,
            @NotNullWhen(true) out target FunctionTypeSymbol?
        ) bool {
            target = nil
            if closedMethod == nil {
                return false
            }
            let nonNullSymbolicMethodTypeArgs = if symbolicMethodTypeArgs.IsDefault {
                default(ImmutableArray[TypeSymbol])
            } else {
                symbolicMethodTypeArgs.Select((symbol TypeSymbol?) -> symbol ?? TypeSymbol.Error).ToImmutableArray()
            }
            let methodHasSymbolicArgs = closedMethod.IsGenericMethod &&
                !nonNullSymbolicMethodTypeArgs.IsDefaultOrEmpty &&
                nonNullSymbolicMethodTypeArgs.Any(TypeSymbol.RequiresSymbolicProjection)
            var receiverOpenDef Type? = nil
            var receiverTypeArgs = default(ImmutableArray[TypeSymbol])
            if receiverType != nil &&
                MemberLookup.GetProjectionReceiverImportedType(receiverType) is ImportedTypeSymbol imp &&
                imp.OpenDefinition != nil &&
                !imp.TypeArguments.IsDefaultOrEmpty {
                receiverOpenDef = imp.OpenDefinition
                receiverTypeArgs = imp.TypeArguments
            }
            let receiverHasSymbolicArgs = receiverOpenDef != nil &&
                receiverTypeArgs.Any(TypeSymbol.RequiresSymbolicProjection)
            if !methodHasSymbolicArgs && !receiverHasSymbolicArgs {
                return false
            }
            var openMethod MethodInfo
            var openParams []ParameterInfo
            try {
                if closedMethod.IsGenericMethod {
                    openMethod = if closedMethod.IsGenericMethodDefinition {
                        closedMethod
                    } else {
                        closedMethod.GetGenericMethodDefinition()
                    }
                } else if receiverOpenDef != nil &&
                    !closedMethod.IsStatic &&
                    TryResolveOpenInstanceMethod(receiverOpenDef, closedMethod, out var resolvedOpenMethod) {
                    // Issue #2365: the method itself has no generic parameters of
                    // its own — TColumns belongs to the DECLARING TYPE
                    // (`CreateTableBuilder[TColumns]`) — so recover the open shape
                    // from the receiver's open type definition rather than from
                    // `GetGenericMethodDefinition()` (which only applies to
                    // method-level generics).
                    openMethod = resolvedOpenMethod
                } else {
                    return false
                }
                openParams = openMethod.GetParameters()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
            if paramIndex < 0 || paramIndex >= openParams.Length {
                return false
            }
            // Issue #5543: a lambda is a plain value, so reject `ref`/`out`
            // slots while preserving `in` parameters.
            if ConversionClassifier.GetPlainValueClrParameterType(openParams[paramIndex]).IsByRef {
                return false
            }
            // ADR-0193 Phase 4: project the open delegate (or `Expression<TDelegate>`)
            // parameter through the canonical merged funnel so declaration nullability
            // on the parameter flows into the recovered lambda target signature.
            let effectiveMethodTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
                closedMethod,
                symbolicMethodTypeArgs
            )
            let mappedParameter = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                openParams[paramIndex],
                receiverOpenDef,
                receiverTypeArgs,
                openMethod,
                effectiveMethodTypeArgs
            )
            if mappedParameter == TypeSymbol.Error ||
                !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(mappedParameter, out var candidate) {
                return false
            }
            // Only override the erased target when the recovered shape actually
            // carries a type parameter, same-compilation user type, or symbolic
            // nullability; otherwise the ordinary closed-CLR delegate target is
            // already correct.
            let carries = TypeSymbol.RequiresSymbolicProjection(candidate.ReturnType) ||
                candidate.ParameterTypes.Any(TypeSymbol.RequiresSymbolicProjection)
            if !carries {
                return false
            }
            target = candidate
            return true
        }

        private func BuildDeferredArgumentNames(call CallExpressionSyntax, offset int32) IReadOnlyList[string?]? {
            var names []?string? = nil
            for var sourceIndex = 0; sourceIndex < call.Arguments.Count; sourceIndex++ {
                if call.Arguments[sourceIndex] is not NamedArgumentExpressionSyntax named {
                    continue
                }
                names ??= [call.Arguments.Count + offset]string?
                names[sourceIndex + offset] = named.NameToken.ValueText
            }
            return names
        }

        /// Issue #3659: narrows a deferred arrow-lambda probe's candidate set to the
        /// overloads whose deferred-lambda parameters can actually receive a lambda,
        /// i.e. are delegate-shaped (or `Expression<TDelegate>`-wrapped)
        /// with exactly the lambda's parameter count. Without this, an overload set
        /// whose other members take a non-delegate in the same slot (e.g.
        /// `List[T].Sort(IComparer[T])` alongside
        /// `List[T].Sort(Comparison[T])`) probes as ambiguous — the deferred
        /// slot is passed as `null`, which is applicable to everything — so the
        /// lambda never receives a target type and binds untargeted (GS0304), which
        /// in turn fails the whole call (GS0159).
        ///
        /// This is only a narrowing of the best-effort target-type probe; the
        /// call is re-resolved for real once every argument is bound. The filter
        /// declines (returning [`methods`](paramref) unchanged) whenever a
        /// candidate's slot shape cannot be determined — a bare generic-parameter
        /// slot, a non-lambda deferred argument, or a metadata load failure — so no
        /// existing overload-resolution behaviour is loosened.
        /// @param methods The probe's candidate methods.
        /// @param offset The probe's receiver parameter offset.
        /// @param ce The call being bound.
        /// @param deferredIndices The deferred arrow-lambda argument indices.
        /// @returns The narrowed candidates, or [`methods`](paramref) when no
        /// narrowing applies.
        private func FilterCandidatesByDeferredLambdaShape(
            methods IReadOnlyList[MethodInfo],
            offset int32,
            ce CallExpressionSyntax,
            deferredIndices List[int32]
        ) IReadOnlyList[MethodInfo] {
            let arities = [deferredIndices.Count]int32
            for var i = 0; i < deferredIndices.Count; i++ {
                let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[deferredIndices[i]])
                if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambda {
                    return methods
                }
                arities[i] = lambda.Parameters.Count
            }
            var filtered List[MethodInfo]? = nil
            for method in methods {
                if method == nil {
                    continue
                }
                var parameters []ParameterInfo
                try {
                    parameters = method.GetParameters()
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    return methods
                }
                var viable = true
                for var i = 0; i < deferredIndices.Count; i++ {
                    let paramIndex = MapSourceArgumentToParameter(parameters, ce, deferredIndices[i], offset)
                    if paramIndex < 0 || paramIndex >= parameters.Length {
                        viable = false
                        break
                    }
                    if !CanParameterReceiveLambdaOfArity(parameters[paramIndex], arities[i], out var determined) {
                        if !determined {
                            // The slot's shape is unknowable from metadata alone —
                            // decline to narrow rather than drop a viable candidate.
                            return methods
                        }
                        viable = false
                        break
                    }
                }
                if viable {
                    ((if filtered == nil { (filtered = List[MethodInfo]()) } else { filtered })!!).Add(method)
                }
            }
            return filtered ?? methods
        }

        /// Issue #3659: decides whether [`parameter`](paramref) can receive an
        /// arrow lambda with [`arity`](paramref) parameters — that is, whether
        /// its type is a delegate (possibly wrapped in `Expression<T>`, or
        /// reached through the `params` array element type) whose
        /// `Invoke` takes exactly that many parameters.
        /// @param parameter The candidate parameter.
        /// @param arity The lambda's parameter count.
        /// @param determined Set to `false` when the shape
        /// cannot be decided from metadata (an open type-parameter slot or a
        /// metadata load failure), in which case the caller must not narrow.
        /// @returns `true` when the slot can receive the lambda.
        private func CanParameterReceiveLambdaOfArity(parameter ParameterInfo, arity int32, out determined bool) bool {
            determined = true
            // Issue #5543: a lambda is a plain value, so only an `in` slot passes it by reference.
            let parameterType = ConversionClassifier.GetPlainValueClrParameterType(parameter)
            if parameterType.IsGenericParameter {
                // A bare method/type parameter slot (e.g. `TDelegate`) says nothing
                // about the delegate shape it will close over.
                determined = false
                return false
            }
            try {
                if MatchesDelegateArity(parameterType, arity) {
                    return true
                }
                // A `params Func[...][]` slot receives the lambda through the array
                // element type in expanded form.
                return ClrOverloadResolution.IsParamsArrayParameter(parameter) &&
                    ClrOverloadResolution.GetParamsElementClrType(parameterType) is {} elementType &&
                    MatchesDelegateArity(elementType, arity)
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                determined = false
                return false
            }
        }

        /// Issue #3659: reports whether [`type`](paramref) is a delegate (or an
        /// `Expression<TDelegate>` wrapping one) whose `Invoke`
        /// signature takes exactly [`arity`](paramref) parameters.
        /// @param type The candidate slot type.
        /// @param arity The required parameter count.
        /// @returns `true` when the arity matches.
        private func MatchesDelegateArity(type Type, arity int32) bool {
            var delegateType = type
            if MemberLookup.TryGetExpressionTreeDelegateType(delegateType, out var unwrapped) {
                delegateType = unwrapped
            }
            let invoke MethodInfo? = delegateType?.GetMethodSafe("Invoke")
            return invoke != nil && invoke.GetParameters().Length == arity
        }

        private func MapSourceArgumentToParameter(
            parameters []ParameterInfo,
            call CallExpressionSyntax,
            sourceIndex int32,
            offset int32
        ) int32 {
            if call.Arguments[sourceIndex] is NamedArgumentExpressionSyntax named {
                for var parameterIndex = 0; parameterIndex < parameters.Length; parameterIndex++ {
                    let parameterName string? = parameters[parameterIndex].Name
                    let argumentName = named.NameToken.ValueText
                    if parameterName != nil &&
                        OverloadResolver.ClrParameterNameMatches(
                            parameterName,
                            argumentName,
                            parameters.Select((parameter ParameterInfo) -> parameter.Name ?? string.Empty)
                        ) {
                        return parameterIndex
                    }
                }
                return -1
            }
            return sourceIndex + offset
        }

        /// Follow-up to issue #891: partial-inference fallback for (cref:ResolveDeferredArrowLambdaArguments).
        /// For each candidate generic method, infers the type parameters reachable
        /// from the non-lambda argument CLR types and resolves the closed parameter
        /// types of every deferred lambda's delegate (arity-matched to the lambda),
        /// even when the delegate's return type remains an un-inferred method type
        /// parameter. Builds a per-slot (cref:FunctionTypeSymbol) target that
        /// carries only the closed parameter types. Candidates must agree on the
        /// resulting parameter types; otherwise the fallback declines (preserving the
        /// existing GS0304 behaviour) to avoid binding against an ambiguous shape.
        ///
        /// Issue #3551: resolves the receiver's REIFIED closed CLR shape for
        /// deferred-lambda parameter inference. The cached (cref:TypeSymbol.ClrType)
        /// of a symbolic imported generic can carry an erased or stale closed
        /// shape (e.g. `IGrouping<string, ValueTuple<string, int>>` for the
        /// symbolic `IGrouping[string?, (string, int32?)]`, the tuple's Nullable
        /// element lost), and a lambda rebound against a target inferred from that
        /// shape disagrees with the receiver everywhere else, failing resolution
        /// (GS0159). Returns `null` when no better shape exists.
        /// @param receiverType The symbolic receiver type.
        /// @returns The reified closed CLR type, or `null`.
        private func ReifiedReceiverClrType(receiverType TypeSymbol?) Type? {
            if receiverType != nil &&
                MemberLookup.GetProjectionReceiverImportedType(receiverType) is ImportedTypeSymbol imported &&
                imported.OpenDefinition != nil &&
                !imported.TypeArguments.IsDefaultOrEmpty {
                let reified Type? = imported.ReifyClosedClrType()
                if reified != nil && !reified.ContainsGenericParameters {
                    return reified
                }
            }
            return nil
        }

        private func SymbolicLambdaTargetsAgree(
            a Dictionary[int32, (DelegateType TypeSymbol, ParameterTypes ImmutableArray[TypeSymbol])],
            b Dictionary[int32, (DelegateType TypeSymbol, ParameterTypes ImmutableArray[TypeSymbol])]
        ) bool {
            if a.Count != b.Count {
                return false
            }
            for kv in a {
                if !b.TryGetValue(kv.Key, out var other) ||
                    !SameDelegateIdentity(kv.Value.DelegateType, other.DelegateType) ||
                    other.ParameterTypes.Length != kv.Value.ParameterTypes.Length {
                    return false
                }
                for var i = 0; i < kv.Value.ParameterTypes.Length; i++ {
                    if !DeclarationBinder.TypeSignaturesEquivalent(
                        kv.Value.ParameterTypes[i],
                        other.ParameterTypes[i]
                    ) {
                        return false
                    }
                }
            }
            return true
        }

        /// Issue #903: returns `true` when every <em>method</em>
        /// generic parameter (declared on [`openMethod`](paramref)) reachable
        /// from [`openType`](paramref) has a non-`null` entry in
        /// [`inferred`](paramref) — i.e. it was actually resolved by unifying
        /// the receiver/arguments. Used to discard candidate methods whose delegate
        /// parameter shape contains a method type parameter that the call did not
        /// determine (e.g. a `Single` overload whose `this` parameter does
        /// not match the receiver), which would otherwise surface a bogus open
        /// parameter symbol via
        /// (cref:MemberLookup.MapOpenClrTypeToSymbolic(Type, Type, ImmutableArray{TypeSymbol}, MethodInfo,
        /// ImmutableArray{TypeSymbol})).
        private func AllMethodTypeParametersResolved(
            openType Type?,
            openMethod MethodInfo,
            inferred []TypeSymbol?
        ) bool {
            if openType == nil {
                return false
            }
            try {
                if openType.IsGenericParameter {
                    // A type-level parameter (declared on the receiver type) is
                    // resolved through the receiver's TypeArguments, not the method
                    // type-arg vector, so it does not gate this candidate.
                    if openType.DeclaringMethod == nil {
                        return true
                    }
                    if !object.ReferenceEquals(openType.DeclaringMethod, openMethod) &&
                        openType.DeclaringMethod!!.MetadataToken != openMethod.MetadataToken {
                        return true
                    }
                    let pos = openType.GenericParameterPosition
                    return uint32(pos) < uint32(inferred.Length) && inferred[pos] != nil
                }
                if openType.IsByRef || openType.IsArray {
                    return AllMethodTypeParametersResolved(openType.GetElementType(), openMethod, inferred)
                }
                if openType.IsGenericType {
                    for arg in openType.GetGenericArguments() {
                        if !AllMethodTypeParametersResolved(arg, openMethod, inferred) {
                            return false
                        }
                    }
                }
                return true
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
        }

        /// Issue #977: detects whether the argument at [`index`](paramref) of an
        /// imported-method call is an inline `out var`/`out let`/`out _`
        /// declaration whose type is omitted (and therefore must be inferred from the
        /// resolved overload). An explicitly typed inline declaration is excluded
        /// because its local is already declared with a known type in the eager pass.
        /// @param ce The call expression syntax.
        /// @param index The source argument index.
        /// @param refArg The matched ref-argument syntax, when applicable.
        /// @returns `true` when the argument is a type-omitted inline out declaration.
        private func TryGetInlineOutVarArgument(
            ce CallExpressionSyntax,
            index int32,
            @NotNullWhen(true) out refArg RefArgumentExpressionSyntax?
        ) bool {
            refArg = nil
            if index < 0 || index >= ce.Arguments.Count {
                return false
            }
            if OverloadResolver.UnwrapNamedArgumentValue(
                ce.Arguments[index]
            ) is RefArgumentExpressionSyntax candidate &&
                candidate.IsInlineDeclaration &&
                candidate.DeclaredType == nil {
                refArg = candidate
                return true
            }
            return false
        }

        /// Issue #4350: the bound argument types in PARAMETER order, so a named call
        /// (`TryGetArray(segment: out var s, memory: m)`) recovers the same
        /// symbolic method type arguments as its positional spelling. A parameter
        /// with no source argument (an omitted default) contributes nothing.
        /// @param arguments The bound arguments in source order.
        /// @param parameterMapping The source-argument to parameter mapping; default for positional calls.
        /// @param parameterCount The resolved method's parameter count.
        /// @returns The argument types in parameter order.
        private func SymbolicArgumentTypesInParameterOrder(
            arguments ImmutableArray[BoundExpression],
            parameterMapping ImmutableArray[int32],
            parameterCount int32
        ) ImmutableArray[TypeSymbol] {
            if parameterMapping.IsDefault {
                return ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
            }
            let ordered = [parameterCount]TypeSymbol
            Array.Fill(ordered, TypeSymbol.Error)
            for var i = 0; i < arguments.Length && i < parameterMapping.Length; i++ {
                let parameterIndex = parameterMapping[i]
                if parameterIndex >= 0 &&
                    parameterIndex < parameterCount &&
                    ordered[parameterIndex] == TypeSymbol.Error {
                    ordered[parameterIndex] = arguments[i].Type
                }
            }
            return ImmutableArray.Create(ordered)
        }

        /// Issue #1599: recovers the pointee type of an `out`/`ref` parameter that
        /// is typed by one of the resolved generic method's own type parameters (e.g. the
        /// `out TEnum` of `Enum.TryParse<TEnum>(string, out TEnum)`) from the
        /// explicit type-argument symbols. When the method was closed over a value-type
        /// placeholder (or an (cref:object) erasure) — as happens for a
        /// same-compilation user value type under a `where T : struct` constraint — the
        /// closed CLR parameter carries the placeholder, which must not leak into an inline
        /// `out var` local. Returns `null` when no recovery applies so
        /// the caller falls back to the CLR pointee type.
        /// @param resolvedMethod The closed generic method selected by overload resolution.
        /// @param parameterIndex The zero-based parameter position of the out/ref argument.
        /// @param typeArgSymbols The explicit type-argument symbols, or default.
        /// @returns The recovered pointee type symbol, or `null`.
        private func ResolveMethodGenericParameterPointeeType(
            resolvedMethod MethodInfo,
            parameterIndex int32,
            typeArgSymbols ImmutableArray[TypeSymbol]
        ) TypeSymbol? {
            if !typeArgSymbols.IsDefaultOrEmpty &&
                ClrOverloadResolution.TryGetGenericMethodParameterPosition(
                    resolvedMethod,
                    parameterIndex,
                    out var position
                ) &&
                position >= 0 &&
                position < typeArgSymbols.Length {
                return typeArgSymbols[position]
            }
            return nil
        }

        private func ContainsNestedNullType(type TypeSymbol) bool {
            if type == TypeSymbol.Null {
                return true
            }
            for inner in TypeSymbol.GetWrappedTypes(type) {
                if ContainsNestedNullType(inner) {
                    return true
                }
            }
            return false
        }

        private func CanConvertToSymbolicReceiverTarget(source TypeSymbol, target TypeSymbol) bool {
            if Conversion.Classify(source, target).IsImplicit {
                return true
            }
            if source is not TupleTypeSymbol sourceTuple ||
                target is not TupleTypeSymbol targetTuple ||
                sourceTuple.ElementTypes.Length != targetTuple.ElementTypes.Length {
                return false
            }
            for var i = 0; i < sourceTuple.ElementTypes.Length; i++ {
                let sourceElement = sourceTuple.ElementTypes[i]
                let targetElement = targetTuple.ElementTypes[i]
                if sourceElement == TypeSymbol.Null {
                    if targetElement.IsStatedNullable ||
                        ConversionMetadataHelpers.IsImportedReferenceBacking(targetElement) {
                        continue
                    }
                    return false
                }
                if !Conversion.Classify(sourceElement, targetElement).IsImplicit {
                    return false
                }
            }
            return true
        }

        /// Renders a call receiver for the GS0159 "may be nil" message: its
        /// source text with whitespace collapsed, or its type when no syntax is
        /// in reach (for example, an intermediate in a chained call).
        /// @param receiver The bound receiver.
        /// @param receiverSyntax The receiver's syntax, when the caller has it.
        /// @param receiverStart The receiver text's start, when it differs from the syntax's.
        /// @returns The receiver description.
        private func DescribeCallReceiver(
            receiver BoundExpression,
            receiverSyntax SyntaxNode?,
            receiverStart int32?
        ) string {
            let syntax SyntaxNode? = receiverSyntax ?? receiver.Syntax
            if syntax == nil {
                return if receiver.Type is {} receiverType {
                    "a " + SymbolDisplay.ToTypeDisplayString(receiverType) + " value"
                } else {
                    "a nilable value"
                }
            }
            let text = syntax
                .SyntaxTree
                .Text
                .ToString(TextSpan.FromBounds(receiverStart ?? syntax.Span.Start, syntax.Span.End))
            return string.Join(" ", text.Split(default([]?char), StringSplitOptions.RemoveEmptyEntries))
        }
    }
}
