// <copyright file="ExpressionBinder.Calls.Arguments.cs" company="GSharp">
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
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.Suspension
import GSharp.Core.CodeAnalysis.Emit
import System.Globalization

internal partial class ExpressionBinder {
    /// Issue #2193: returns `true` when a user-defined extension
    /// function for the `(receiver, name)` pair declares a function-typed
    /// (arrow / delegate) parameter at the given user-argument position. The
    /// extension's synthetic receiver occupies `Parameters[0]`, so user
    /// argument [`argSlot`](paramref) aligns with `Parameters[argSlot + 1]`.
    /// Used to suppress CLR-derived lambda target-typing that would otherwise
    /// erase the lambda's return type and break the extension's type-argument
    /// inference.
    private func UserExtensionHasFunctionTypedParameterAt(
        receiver BoundExpression?,
        methodName string,
        argSlot int32
    ) bool {
        if receiver?.Type == nil {
            return false
        }
        let extCandidates = $scope.TryLookupExtensionFunctions(receiver.Type, methodName)
        if extCandidates.IsDefaultOrEmpty {
            return false
        }
        let paramIndex = argSlot + 1
        for candidate in extCandidates {
            if candidate != nil &&
                paramIndex < candidate.Parameters.Length &&
                candidate.Parameters[paramIndex].Type is FunctionTypeSymbol {
                return true
            }
        }
        return false
    }

    /// Issue #2193: overload-resolution tie-break that merges the user-defined
    /// extension-function candidate set for `(receiver type, name)` into a
    /// resolved CLR/imported instance-method call and prefers the extension when
    /// it is a strictly better match.
    ///
    /// The defect: a same-named BCL instance method can be <em>applicable</em> to
    /// a call only through a lossy delegate-reshaping conversion — e.g. a G#
    /// function value `(T) -> TResult` discarding its result to satisfy the
    /// named void delegate parameter of
    /// `SynchronizationContext.Send(SendOrPostCallback, object)`. Because the
    /// CLR-instance path commits as soon as it resolves, the user extension
    /// `Send[T, TResult]((T) -> TResult, T) TResult` — an exact match — never
    /// competed, so the call bound to the `void` member (GS0124 / GS0151).
    ///
    /// The fix is deliberately conservative so it does not disturb normal
    /// instance-method resolution: the extension is only preferred when (a) the
    /// resolved instance method's <em>worst</em> argument conversion is a
    /// delegate-reshaping conversion (rank ≥
    /// (cref:ClrOverloadResolution.ImplicitConversionKind.LambdaToVoidDelegate)),
    /// and (b) some applicable user extension matches the same arguments with a
    /// strictly better worst-case conversion. An instance method that matches by
    /// identity / standard implicit conversion always wins, so a genuine member
    /// that is the better match is never shadowed.
    private func TryPreferBetterExtensionOverClrInstanceMethod(
        receiver BoundExpression?,
        methodName string,
        clrBest MethodInfo?,
        argTypes []?Type?,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if receiver?.Type == nil || clrBest == nil || argTypes == nil {
            return false
        }
        let extCandidates = $scope.TryLookupExtensionFunctions(receiver.Type, methodName)
        if extCandidates.IsDefaultOrEmpty {
            return false
        }
        // Only intervene when the CLR instance method is applicable solely via a
        // lossy delegate-reshaping conversion; a good (identity/standard implicit)
        // instance match is never overridden.
        let clrWorst = ComputeClrCandidateWorstConversionRank(clrBest, argTypes)
        if !IsDelegateReshapingConversion(clrWorst) {
            return false
        }
        // The extension must be a strictly better match than the instance method.
        let extWorst = ComputeBestApplicableExtensionWorstConversionRank(extCandidates, argTypes)
        if extWorst == ClrOverloadResolution.ImplicitConversionKind.None || int32(extWorst) >= int32(clrWorst) {
            return false
        }
        if TryBindExtensionFunctionOverload(receiver, methodName, arguments, ce, argumentNames, out var extResult) &&
            !(extResult is BoundErrorExpression) {
            result = extResult
            return true
        }
        return false
    }

    /// Issue #2193: across every user extension overload for the
    /// `(receiver, name)` pair, computes each applicable overload's worst
    /// argument-conversion rank (using the same CLR-type projection that produced
    /// [`argTypes`](paramref)) and returns the <em>best</em> (lowest-ordinal)
    /// worst-rank. The extension's synthetic receiver slot lives in
    /// `Parameters[0]`, so user arguments align against `Parameters[1..]`.
    /// Returns (cref:ClrOverloadResolution.ImplicitConversionKind.None) when
    /// no overload lines up positionally with the arguments.
    private func ComputeBestApplicableExtensionWorstConversionRank(
        extCandidates ImmutableArray[FunctionSymbol],
        argTypes []Type?
    ) ClrOverloadResolution
        .ImplicitConversionKind {
        var best = ClrOverloadResolution.ImplicitConversionKind.None
        for candidate in extCandidates {
            if candidate == nil || candidate.Parameters.Length != argTypes.Length + 1 {
                continue
            }
            var worst = ClrOverloadResolution.ImplicitConversionKind.Identity
            var applicable = true
            for var i = 0; i < argTypes.Length; i++ {
                let paramClr = GetEffectiveArgumentClrTypeForOverloadResolution(candidate.Parameters[i + 1].Type)
                let kind = ClrOverloadResolution.ClassifyImplicit(paramClr, argTypes[i])
                if kind == ClrOverloadResolution.ImplicitConversionKind.None {
                    applicable = false
                    break
                }
                if int32(kind) > int32(worst) {
                    worst = kind
                }
            }
            if !applicable {
                continue
            }
            if best == ClrOverloadResolution.ImplicitConversionKind.None || int32(worst) < int32(best) {
                best = worst
            }
        }
        return best
    }

    /// Issue #1188: resolves an instance-syntax call `receiver.Method(args)`
    /// against the user-defined extension functions visible from the current
    /// scope, supporting overloading. Collects every extension overload matching
    /// the (receiver type, name) pair and selects the single best applicable one
    /// through the standard overload-resolution machinery before delegating to
    /// (cref:OverloadResolver.BindExtensionFunctionCall).
    /// @remarks Extension function symbols carry their receiver in `Parameters[0]` and
    /// never set (cref:FunctionSymbol.ExplicitReceiverParameter), so user
    /// arguments line up against `Parameters[1..]`. To reuse the existing
    /// instance-overload selector (which keys parameter alignment off
    /// `ExplicitReceiverParameter`) the receiver is prepended as the first
    /// positional argument; this makes the candidate's synthetic receiver slot
    /// participate in applicability/convertibility ranking and in generic receiver
    /// inference exactly as (cref:OverloadResolver.BindExtensionFunctionCall)
    /// does once a candidate is chosen.
    /// @param receiver The bound call receiver.
    private func PrependExtensionReceiverArguments(
        receiver BoundExpression,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        out allArguments ImmutableArray[BoundExpression],
        out allNames ImmutableArray[string]
    ) {
        let builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length + 1)
        builder.Add(receiver)
        builder.AddRange(arguments)
        allArguments = builder.MoveToImmutable()
        allNames = argumentNames
        if !argumentNames.IsDefault {
            let names = [argumentNames.Length + 1]string
            for var i = 0; i < argumentNames.Length; i++ {
                names[i + 1] = argumentNames[i]
            }
            allNames = ImmutableArray.Create(names)
        }
    }

    private func HasAnyExtensionCandidateForName(receiverType TypeSymbol?, methodName string) bool {
        if receiverType == nil {
            return false
        }
        return !$scope.TryLookupExtensionFunctions(receiverType, methodName).IsDefaultOrEmpty ||
            this.memberLookup.CollectImportedExtensionMethods(methodName).Count > 0
    }

    private func HasMatchingExtensionCandidateForReceiver(
        receiverType TypeSymbol?,
        methodName string,
        explicitTypeArgs []?Type
    ) bool {
        if receiverType == nil {
            return false
        }
        if !$scope.TryLookupExtensionFunctions(receiverType, methodName).IsDefaultOrEmpty {
            return true
        }
        return CollectApplicableExtensionTypeArgumentCandidates(
            receiverType,
            methodName,
            explicitTypeArgs,
            hasDirectInstanceCandidates: true
        ).Count > 0
    }

    private func TryBindApplicableExtensionFallback(
        receiver BoundExpression,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        hasUnresolvedTypeArguments bool,
        discardCallableMember() -> void,
        @NotNullWhen(true) out result BoundExpression?,
        deferUnsafeSpanReceiver bool = false
    ) bool {
        result = nil
        if TryBindExtensionFunctionOverload(
            receiver,
            methodName,
            arguments,
            ce,
            argumentNames,
            out var userExtResult,
            typeArgumentsAlreadyBound: hasUnresolvedTypeArguments,
            typeArgSymbols: typeArgSymbols,
            deferFailureIfInapplicable: true
        ) {
            discardCallableMember()
            result = userExtResult
            return true
        }
        if hasUnresolvedTypeArguments || this.memberLookup.CollectImportedExtensionMethods(methodName).Count == 0 {
            return false
        }
        let mark = Diagnostics.Count
        if TryBindImportedExtensionCall(
            receiver,
            methodName,
            arguments,
            ce,
            out var importedExt,
            explicitTypeArgs,
            typeArgSymbols,
            argumentNames,
            deferUnsafeSpanReceiver
        ) {
            if !(importedExt is BoundErrorExpression) || Diagnostics.Count > mark {
                discardCallableMember()
                result = importedExt
                return true
            }
            Diagnostics.TruncateTo(mark)
        }
        return false
    }

    /// @param methodName The invoked method name.
    /// @param arguments The bound user arguments (excluding the receiver).
    /// @param ce The originating call syntax.
    /// @param argumentNames The named-argument layout, or default.
    /// @param result The bound call, when an extension overload matched.
    /// @returns `true` when at least one extension overload matched the (receiver, name) pair.
    private func TryBindExtensionFunctionOverload(
        receiver BoundExpression?,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?,
        typeArgumentsAlreadyBound bool = false,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        deferFailureIfInapplicable bool = false,
        deferredFailure DeferredSourceCallCandidates? = nil
    ) bool {
        result = nil
        if receiver == nil {
            return false
        }
        let candidates = $scope.TryLookupExtensionFunctions(receiver.Type, methodName)
        if candidates.IsDefaultOrEmpty {
            return false
        }
        if deferFailureIfInapplicable {
            PrependExtensionReceiverArguments(
                receiver,
                arguments,
                argumentNames,
                out var allArguments,
                out var allNames
            )
            let status = overloads.TrySelectApplicableInstanceOverload(
                candidates,
                allArguments,
                ce,
                allNames,
                receiver.Type,
                typeArgSymbols,
                typeArgumentsAlreadyBound,
                out var applicableSelected,
                out var applicableExtensionCandidates,
                receiverPrepended: true
            )
            switch status {
                case UserCandidateMatchStatus.Matched {
                    result = overloads.BindExtensionFunctionCall(
                        receiver,
                        Invariant.Required(
                            applicableSelected,
                            "a matched extension selection returns a function",
                            expression: "applicableSelected"
                        ),
                        arguments,
                        ce,
                        argumentNames,
                        typeArgumentsAlreadyBound: typeArgumentsAlreadyBound
                    )
                    CallCandidateRecorder.RecordExtensionFunctions(candidates)
                    return true
                }
                case UserCandidateMatchStatus.Ambiguous {
                    let _ = overloads.SelectInstanceOverloadOrReport(
                        applicableExtensionCandidates,
                        allArguments,
                        ce,
                        methodName,
                        allNames,
                        receiver.Type,
                        typeArgumentsAlreadyBound: typeArgumentsAlreadyBound,
                        receiverPrepended: true
                    )
                    result = BoundErrorExpression(nil)
                    return true
                }
                default {
                    deferredFailure?.AddUserExtensions(candidates)
                    return false
                }
            }
        }
        var selected FunctionSymbol? = candidates[0]
        if candidates.Length > 1 {
            PrependExtensionReceiverArguments(
                receiver,
                arguments,
                argumentNames,
                out var allArguments,
                out var allNames
            )
            selected = overloads.SelectInstanceOverloadOrReport(
                candidates,
                allArguments,
                ce,
                methodName,
                allNames,
                receiver.Type,
                typeArgumentsAlreadyBound: typeArgumentsAlreadyBound,
                receiverPrepended: true
            )
            if selected == nil {
                result = BoundErrorExpression(nil)
                return true
            }
        }
        result = overloads.BindExtensionFunctionCall(
            receiver,
            Invariant.Required(
                selected,
                "a non-empty extension candidate set selects a function",
                expression: "selected"
            ),
            arguments,
            ce,
            argumentNames,
            typeArgumentsAlreadyBound: typeArgumentsAlreadyBound
        )
        CallCandidateRecorder.RecordExtensionFunctions(candidates)
        return true
    }

    /// Issues #527 and #3523 (G#-defined struct/class arm): when a member-style call
    /// `receiver.Member(args)` does not match a method on the user
    /// struct/class, fall back to a callable field or property. Delegate values
    /// lower to (cref:BoundIndirectCallExpression); raw function pointers
    /// lower to (cref:BoundFunctionPointerInvocationExpression).
    /// Returns `true` when a callable member matched (the
    /// resulting expression may be a (cref:BoundErrorExpression) if
    /// arity is wrong).
    ///
    /// ADR-0085 / issue #726: when a class-typed receiver does not have a
    /// matching instance method, look at the class's implemented interfaces
    /// (including bases) for a default-method (DIM) whose signature accepts
    /// the supplied arguments. Returns the selected interface method or
    /// `null` if there is no suitable candidate. Diamond conflicts are
    /// reported by `VerifyInterfaceImplementations`; this helper picks
    /// the first matching candidate so that diagnostics are not duplicated
    /// at every call site.
    ///
    /// ADR-0090 / issue #756: returns `true` when the current function
    /// being bound (the enclosing default-method body) belongs to the same
    /// interface declaration as [`ifaceDef`](paramref). Used at call
    /// sites that resolve through an interface receiver to decide whether
    /// the private-helper bucket is in scope.
    /// @param ifaceDef The interface generic definition (callers
    /// pass `InterfaceSymbol.Definition`) being targeted.
    /// @returns True when the enclosing function's owning interface is the
    /// same definition.
    private func IsInsideSameInterface(ifaceDef InterfaceSymbol?) bool {
        let current FunctionSymbol? = function
        if current == nil || ifaceDef == nil {
            return false
        }
        var ownerIface InterfaceSymbol? = nil
        if current.ReceiverType is InterfaceSymbol ri {
            ownerIface = ri
        } else if current.StaticOwnerType is InterfaceSymbol si {
            ownerIface = si
        }
        if ownerIface == nil {
            return false
        }
        let ownerDef = ownerIface.Definition ?? ownerIface
        return object.ReferenceEquals(ownerDef, ifaceDef)
    }

    private func CollectDefaultInterfaceMethods(receiverClass StructSymbol, methodName string) ImmutableArray[
        FunctionSymbol
    ] {
        for current in receiverClass.GetHierarchy() {
            for iface in current.Interfaces {
                if iface == nil {
                    continue
                }
                let candidates = TypeMemberModel.GetMethods(iface, methodName, MemberQuery.Instance(MemberKinds.Method))
                let defaultsOnly = ImmutableArray.CreateBuilder[FunctionSymbol]()
                for var i = 0; i < candidates.Length; i++ {
                    if InterfaceSymbol.HasDefaultBody(candidates[i]) {
                        defaultsOnly.Add(candidates[i])
                    }
                }
                if defaultsOnly.Count > 0 {
                    return defaultsOnly.ToImmutable()
                }
            }
        }
        return ImmutableArray[FunctionSymbol].Empty
    }

    private func TryFindDefaultInterfaceMethod(
        receiverClass StructSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        out hasCandidates bool,
        typeArgumentsAlreadyBound bool = false
    ) FunctionSymbol? {
        let defaultsOnly = CollectDefaultInterfaceMethods(receiverClass, methodName)
        hasCandidates = !defaultsOnly.IsDefaultOrEmpty
        if !hasCandidates {
            return nil
        }
        return this.overloads.SelectInstanceOverloadOrReport(
            defaultsOnly,
            arguments,
            ce,
            methodName,
            argumentNames,
            receiverClass,
            typeArgumentsAlreadyBound: typeArgumentsAlreadyBound
        )
    }

    private var activePreCallArgumentsNarrowing StatementBinder.NarrowingBindSnapshot?
    private var lastSelectedCallablePropertyLoad BoundExpression?
    private var lastSelectedIndexedCalleeLoad BoundExpression?
    private let pendingDefaultConstructorFailures Dictionary[
        CallExpressionSyntax,
        ClrOverloadResolution.DefaultConstructorConstraintFailure
    ] = Dictionary[CallExpressionSyntax, ClrOverloadResolution.DefaultConstructorConstraintFailure]()

    private func ApplyCallableMemberNarrowing(load BoundExpression) BoundExpression {
        if activePreCallArgumentsNarrowing is not{} saved {
            return ApplyMemberNarrowing(load)
        }
        let current = CaptureNarrowingBindSnapshot()
        RestoreNarrowingBindSnapshot(saved)
        let narrowed = ApplyMemberNarrowing(load)
        RestoreNarrowingBindSnapshot(current)
        return narrowed
    }

    internal func ApplyPreArgumentsCallablePropertyEffects(
        receiver BoundExpression?,
        ownerType TypeSymbol?,
        classSymbol ImportedClassSymbol?,
        methodName string,
        ce CallExpressionSyntax,
        isStatic bool
    ) bool {
        var clrType = if isStatic {
            classSymbol?.ClassType
        } else {
            MemberLookupHandleQueries.GetReflectionTypeOrNull(ownerType, $scope.References, allowSymbolicErasure: true)
        }
        if ownerType is {} nonNullOwner && (nonNullOwner is StructSymbol or InterfaceSymbol) {
            if ce.TypeArgumentList != nil || (!isStatic && HasAnyExtensionCandidateForName(nonNullOwner, methodName)) {
                return false
            }
            let query = if isStatic {
                if nonNullOwner is StructSymbol {
                    MemberQuery.InheritedStatic(MemberKinds.Method)
                } else {
                    MemberQuery.Static(MemberKinds.Method)
                }
            } else {
                MemberQuery.Instance(MemberKinds.Method)
            }
            if !TypeMemberModel.GetMethods(nonNullOwner, methodName, query).IsDefaultOrEmpty {
                return false
            }
            if isStatic {
                if nonNullOwner is StructSymbol staticFieldStruct &&
                    TypeMemberModel.TryGetStaticFieldIncludingInherited(
                        staticFieldStruct,
                        methodName,
                        out var matchedStaticField,
                        out _
                    ) &&
                    matchedStaticField != nil {
                    return false
                }
                if nonNullOwner is InterfaceSymbol staticFieldIface &&
                    (staticFieldIface.Definition ?? staticFieldIface).GetStaticField(methodName) != nil {
                    return false
                }
            } else if nonNullOwner is StructSymbol instStruct {
                for current in instStruct.GetHierarchy() {
                    if current.TryGetField(methodName, out _) {
                        return false
                    }
                }
            }
            var property PropertySymbol? = nil
            var declaringOwner TypeSymbol? = nil
            var foundProperty = false
            if isStatic {
                if nonNullOwner is StructSymbol staticStruct {
                    foundProperty = TypeMemberModel.TryGetStaticPropertyIncludingInherited(
                        staticStruct,
                        methodName,
                        out property,
                        out var declaringStruct
                    )
                    declaringOwner = declaringStruct
                } else if nonNullOwner is InterfaceSymbol staticIface {
                    let propOwner = staticIface.Definition ?? staticIface
                    property = propOwner.Properties.FirstOrDefault(
                        (candidate PropertySymbol) -> candidate.IsStatic &&
                            !candidate.IsIndexer &&
                            candidate.Name == methodName &&
                            candidate.HasGetter &&
                            candidate.GetterSymbol != nil
                    )
                    foundProperty = property != nil
                    declaringOwner = propOwner
                }
            } else {
                foundProperty = TypeMemberModel.TryGetPropertyWithOwner(
                    nonNullOwner,
                    methodName,
                    out property,
                    out declaringOwner
                )
            }
            if foundProperty && property is {} matchedProp && matchedProp.HasGetter {
                let propAccess = BoundPropertyAccessExpression(
                    ce.Identifier,
                    receiver,
                    declaringOwner as StructSymbol,
                    matchedProp,
                    matchedProp.Type,
                    narrowedType: nil,
                    interfaceType: declaringOwner as InterfaceSymbol
                )
                ApplySubExpressionNarrowingEffects(ce.Identifier, propAccess)
                return true
            }
            if nonNullOwner is StructSymbol inheritedStruct {
                clrType = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    TypeMemberModel.GetNearestImportedBase(inheritedStruct),
                    $scope.References,
                    allowSymbolicErasure: true
                )
            } else {
                return false
            }
        }
        if clrType == nil {
            return false
        }
        let flags = BindingFlags.Public | (if isStatic { BindingFlags.Static } else { BindingFlags.Instance })
        if ClrTypeUtilities.SafeGetMethods(clrType, flags).Any((m MethodInfo) -> m.Name == methodName) {
            return false
        }
        if ClrTypeUtilities.SafeGetField(clrType, methodName, flags) != nil {
            return false
        }
        if ClrTypeUtilities.SafeGetProperty(clrType, methodName, flags) is PropertyInfo prop &&
            prop.GetIndexParameters().Length == 0 &&
            prop.CanRead {
            let propType = MemberLookup.GetClrMemberValueTypeSymbol(prop)
            let clrAccess = BoundClrPropertyAccessExpression(ce.Identifier, receiver, prop, propType)
            ApplySubExpressionNarrowingEffects(ce.Identifier, clrAccess)
            return true
        }
        return false
    }

    private func IsCallableMemberApplicable(
        unwrappedCallable TypeSymbol,
        functionType FunctionTypeSymbol,
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        callableParameterNames ImmutableArray[string]
    ) bool {
        if !(unwrappedCallable is FunctionTypeSymbol) &&
            !(unwrappedCallable is DelegateTypeSymbol) &&
            !(unwrappedCallable is FunctionPointerTypeSymbol) &&
            MemberLookupHandleQueries.TryGetReflectionType(
                unwrappedCallable,
                $scope.References,
                out var importedDelegateClr,
                allowSymbolicErasure: true
            ) &&
            ClrTypeUtilities.IsDelegateType(importedDelegateClr) {
            return IsImportedClrDelegateApplicable(unwrappedCallable, importedDelegateClr, ce, arguments, argumentNames)
        }
        return overloads.IsUserCallableValueApplicable(
            unwrappedCallable,
            functionType,
            ce,
            arguments,
            argumentNames,
            callableParameterNames
        )
    }

    private func IsImportedClrDelegateApplicable(
        delegateType TypeSymbol,
        delegateClr Type,
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string]
    ) bool {
        if ce.TypeArgumentList != nil {
            return false
        }
        let candidates = List[MethodInfo](MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(delegateClr, "Invoke"))
        if candidates.Count == 0 {
            return false
        }
        let invokeMethod = candidates[0]
        let invokeParameters = invokeMethod.GetParameters()
        let argTypes = [arguments.Length]Type?
        let CheckUserClassInterface = func(source Type, target Type) bool {
            return IsUserClassAssignableToInterfaceFromArgs(arguments, argTypes, source, target)
        }
        var hasUserClassArg = false
        for var i = 0; i < arguments.Length; i++ {
            if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(arguments[i], out var deferredSyntax) {
                let slot = MapSourceArgumentToParameter(invokeParameters, ce, i, 0)
                if slot < 0 || slot >= invokeParameters.Length {
                    return false
                }
                let paramType = MemberLookup.GetClrMethodParameterTypeSymbol(delegateType, invokeMethod, slot)
                if !ExpressionBinder.CanTargetDependentBlockArgument(deferredSyntax, paramType) {
                    return false
                }
                argTypes[i] = ConversionClassifier.GetPlainValueClrParameterType(invokeParameters[slot])
                continue
            }
            let argType = arguments[i].Type
            let lambdaSyntax LambdaExpressionSyntax? = if i < ce.Arguments.Count {
                OverloadResolver.GetLambdaArgumentSyntax(ce.Arguments[i])
            } else {
                default(LambdaExpressionSyntax?)
            }
            if lambdaSyntax != nil && argType == TypeSymbol.Error {
                let slot = MapSourceArgumentToParameter(invokeParameters, ce, i, 0)
                if slot < 0 || slot >= invokeParameters.Length {
                    return false
                }
                let paramType = MemberLookup.GetClrMethodParameterTypeSymbol(delegateType, invokeMethod, slot)
                if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out var targetFn) ||
                    targetFn == nil ||
                    targetFn.Arity != lambdaSyntax.Parameters.Count ||
                    !overloads.IsLambdaReturnShapeCompatible(lambdaSyntax, targetFn, arguments[i]) {
                    return false
                }
                argTypes[i] = ConversionClassifier.GetPlainValueClrParameterType(invokeParameters[slot])
                continue
            }
            if argType == TypeSymbol.Error && !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                let slot = MapSourceArgumentToParameter(invokeParameters, ce, i, 0)
                if slot < 0 || slot >= invokeParameters.Length {
                    return false
                }
                argTypes[i] = ConversionClassifier.GetPlainValueClrParameterType(invokeParameters[slot])
                continue
            }
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(argType)
            if t == nil && argType != TypeSymbol.Null {
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    return false
                }
            }
            if argType is StructSymbol and {IsClass: true} {
                hasUserClassArg = true
            }
            argTypes[i] = t
        }
        var supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
        if hasUserClassArg {
            supplementaryInterfaceCheck = CheckUserClassInterface
        }
        let symbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
            nil,
            ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
        )
        let resolution = ClrOverloadResolution.Resolve(
            candidates,
            argTypes,
            nil,
            $scope.References!!.MapClrTypeToReferences,
            ComputeInterpolatedStringArgFlags(ce.Arguments, arguments.Length),
            argumentNames: if argumentNames.IsDefault {
                default(IReadOnlyList[string]?)
            } else {
                cast[IReadOnlyList[string]](argumentNames)
            },
            supplementaryInterfaceCheck: supplementaryInterfaceCheck,
            constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(arguments),
            structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                arguments,
                nativeConversions: conversions
            ),
            erasedArgumentMismatchCheck: MakeErasedArgumentMismatchCheck(arguments),
            delegateArgumentCheck: MakeDelegateArgumentCheck(arguments),
            methodGroupInference: MakeMethodGroupInference(arguments, GetEffectiveArgumentClrTypeForOverloadResolution),
            methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments),
            deferredInferenceArgs: BuildOpenLiteralInferenceFlags(arguments),
            openLiteralArgumentCheck: MakeOpenLiteralArgumentCheck(arguments),
            symbolicArgTypes: symbolicArgs,
            symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                arguments,
                nativeConversions: conversions,
                receiverType: delegateType
            ),
            anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
            boundArguments: arguments
        )
        return resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved
    }

    private func TryResolveDeferredLambdaTargetFromCallableMember(
        receiver BoundExpression,
        receiverType TypeSymbol,
        methodName string,
        ce CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        deferredIndex int32,
        lambdaArity int32,
        filterInaccessible bool,
        out target FunctionTypeSymbol?,
        out isExpressionTreeTarget bool,
        out hasApplicableMember bool
    ) bool {
        target = nil
        isExpressionTreeTarget = false
        hasApplicableMember = false
        if ce.TypeArgumentList != nil {
            return false
        }
        let receiverStruct StructSymbol? = receiverType as StructSymbol
        var matchedField FieldSymbol? = nil
        var matchedProperty PropertySymbol? = nil
        var declaringOwner TypeSymbol? = nil
        var effectiveInterfaceOwner InterfaceSymbol? = nil
        if receiverStruct != nil {
            for current in receiverStruct.GetHierarchy() {
                if current.TryGetField(methodName, out var f) {
                    matchedField = f
                    declaringOwner = current
                    break
                }
            }
        }
        if matchedField == nil &&
            TypeMemberModel.TryGetPropertyWithOwner(receiverType, methodName, out var prop, out var propOwner) &&
            prop != nil &&
            prop.HasGetter {
            matchedProperty = prop
            declaringOwner = propOwner
            effectiveInterfaceOwner = propOwner as InterfaceSymbol
        }
        let declaredMemberType TypeSymbol? = matchedField?.Type ?? matchedProperty?.Type
        if declaredMemberType == nil {
            return false
        }
        let memberAccessibility = if matchedField != nil {
            matchedField.Accessibility
        } else {
            matchedProperty?.GetterAccessibility
        }
        if filterInaccessible &&
            declaringOwner != nil &&
            memberAccessibility is {} accessibility &&
            !AccessibilityChecker.IsAccessible(accessibility, declaringOwner, function) {
            return false
        }
        let memberType = if effectiveInterfaceOwner != nil {
            effectiveInterfaceOwner.SubstituteMemberType(declaredMemberType)
        } else if declaringOwner is StructSymbol declaringStruct {
            declaringStruct.SubstituteMemberType(declaredMemberType) ?? declaredMemberType
        } else {
            declaredMemberType
        }
        let probeLoad BoundExpression = if matchedField != nil {
            BoundFieldAccessExpression(nil, receiver, declaringOwner as StructSymbol, matchedField, nil, nil)
        } else {
            BoundPropertyAccessExpression(
                nil,
                receiver,
                declaringOwner as StructSymbol,
                matchedProperty!!,
                nil,
                nil,
                effectiveInterfaceOwner
            )
        }
        let callableType = memberType.UnwrapAnyNullability()
        if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(callableType, out var functionType) ||
            functionType == nil {
            return false
        }
        let parameterNames = StatementBinder.GetCallableParameterNames(probeLoad)
        if !IsCallableMemberApplicable(callableType, functionType, ce, arguments, argumentNames, parameterNames) {
            return false
        }
        hasApplicableMember = true
        var paramType TypeSymbol? = nil
        if !(callableType is FunctionTypeSymbol) &&
            !(callableType is DelegateTypeSymbol) &&
            !(callableType is FunctionPointerTypeSymbol) &&
            MemberLookupHandleQueries.TryGetReflectionType(
                callableType,
                $scope.References,
                out var importedDelegateClr,
                allowSymbolicErasure: true
            ) &&
            ClrTypeUtilities.IsDelegateType(importedDelegateClr) {
            let invokeMethod = importedDelegateClr.GetMethodSafe("Invoke")
            if invokeMethod != nil {
                let invokeParameters = invokeMethod.GetParameters()
                let slot = MapSourceArgumentToParameter(invokeParameters, ce, deferredIndex, 0)
                if slot >= 0 && slot < invokeParameters.Length {
                    paramType = MemberLookup.GetClrMethodParameterTypeSymbol(callableType, invokeMethod, slot)
                }
            }
        } else {
            let parameters = if callableType is DelegateTypeSymbol namedDelegate {
                namedDelegate.Parameters
            } else {
                functionType.Parameters
            }
            let arity = if !parameters.IsDefaultOrEmpty { parameters.Length } else { functionType.Arity }
            let isVariadic = if callableType is DelegateTypeSymbol namedDel {
                arity > 0 && namedDel.Parameters[arity - 1].IsVariadic
            } else {
                functionType.HasVariadic
            }
            let fixedCount = if isVariadic { arity - 1 } else { arity }
            let argName string? = if !argumentNames.IsDefault && deferredIndex < argumentNames.Length {
                argumentNames[deferredIndex]
            } else {
                default(string?)
            }
            var slot = if argName == nil { deferredIndex } else { -1 }
            if argName != nil {
                for var p = 0; p < arity; p++ {
                    let candidateName string? = if !parameters.IsDefaultOrEmpty {
                        parameters[p].Name
                    } else if !parameterNames.IsDefaultOrEmpty && p < parameterNames.Length {
                        parameterNames[p]
                    } else {
                        default(string?)
                    }
                    if candidateName == argName {
                        slot = p
                        break
                    }
                }
            }
            if slot >= 0 && slot < arity {
                paramType = if !parameters.IsDefaultOrEmpty {
                    parameters[slot].Type
                } else {
                    functionType.ParameterTypes[slot]
                }
                if isVariadic && slot >= fixedCount && paramType != nil {
                    if VariadicCarriers.GetElementType(paramType) is {} elem && elem != TypeSymbol.Error {
                        paramType = elem
                    }
                }
            }
        }
        if paramType == nil ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(paramType, out var fn) ||
            fn == nil ||
            fn.Arity != lambdaArity {
            return false
        }
        target = fn
        isExpressionTreeTarget = MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(paramType, out _)
        return true
    }

    private func TryBindUserCallableMemberInvocation(
        receiver BoundExpression?,
        receiverType TypeSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        isStatic bool,
        @NotNullWhen(true) out result BoundExpression?,
        typeArgumentsAlreadyBound bool = false,
        argumentNames ImmutableArray[string] = default(ImmutableArray[string]),
        explicitTypeArgs []?Type = nil,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) bool {
        result = nil
        let receiverStruct StructSymbol? = receiverType as StructSymbol
        let receiverInterface InterfaceSymbol? = receiverType as InterfaceSymbol
        var matchedField FieldSymbol? = nil
        var declaringType StructSymbol? = nil
        var declaringOwner TypeSymbol? = nil
        var effectiveInterfaceOwner InterfaceSymbol? = nil
        if isStatic && receiverStruct != nil {
            TypeMemberModel.TryGetStaticFieldIncludingInherited(
                receiverStruct,
                methodName,
                out matchedField,
                out declaringType
            )
            declaringOwner = declaringType
        } else if isStatic && receiverInterface != nil {
            let fieldOwner = receiverInterface.Definition ?? receiverInterface
            matchedField = fieldOwner.GetStaticField(methodName)
            if matchedField != nil {
                declaringOwner = fieldOwner
                effectiveInterfaceOwner = receiverInterface
            }
        } else if receiverStruct != nil {
            // Walk the base chain so an inherited callable field on a base class
            // is invokable on a derived instance.
            for current in receiverStruct.GetHierarchy() {
                if current.TryGetField(methodName, out var f) {
                    matchedField = f
                    declaringType = current
                    declaringOwner = current
                    break
                }
            }
        }
        var matchedProperty PropertySymbol? = nil
        if matchedField == nil {
            var property PropertySymbol? = nil
            var propertyDeclaringOwner TypeSymbol? = nil
            var foundProperty = false
            if isStatic {
                if receiverStruct != nil {
                    foundProperty = TypeMemberModel.TryGetStaticPropertyIncludingInherited(
                        receiverStruct,
                        methodName,
                        out property,
                        out var propertyDeclaringType
                    )
                    propertyDeclaringOwner = propertyDeclaringType
                } else if receiverInterface != nil {
                    let propertyOwner = receiverInterface.Definition ?? receiverInterface
                    property = propertyOwner.Properties.FirstOrDefault(
                        (candidate PropertySymbol) -> candidate.IsStatic &&
                            !candidate.IsIndexer &&
                            candidate.Name == methodName &&
                            candidate.HasGetter &&
                            candidate.GetterSymbol != nil
                    )
                    foundProperty = property != nil
                    propertyDeclaringOwner = propertyOwner
                }
            } else {
                foundProperty = TypeMemberModel.TryGetPropertyWithOwner(
                    receiverType,
                    methodName,
                    out property,
                    out propertyDeclaringOwner
                )
            }
            if foundProperty && (property != nil && property.HasGetter == true) {
                matchedProperty = property
                declaringOwner = propertyDeclaringOwner
                declaringType = propertyDeclaringOwner as StructSymbol
                effectiveInterfaceOwner = if isStatic && receiverInterface != nil {
                    receiverInterface
                } else {
                    propertyDeclaringOwner as InterfaceSymbol
                }
            }
        }
        let declaredMemberType TypeSymbol? = matchedField?.Type ?? matchedProperty?.Type
        if declaredMemberType == nil {
            return false
        }
        let memberType = if effectiveInterfaceOwner != nil {
            effectiveInterfaceOwner.SubstituteMemberType(declaredMemberType)
        } else {
            (
                if matchedField != nil && isStatic && declaringType != nil {
                    declaringType.SubstituteMemberType(declaredMemberType)!!
                } else {
                    declaredMemberType
                }
            )
        }
        let substitutedMemberType = if object.ReferenceEquals(memberType, declaredMemberType) {
            default(TypeSymbol?)
        } else {
            memberType
        }
        // Issue #2849: derive both argument conversions and Invoke shape from
        // the narrowed stable member read, not the nullable declaration.
        var memberLoad BoundExpression
        if matchedField != nil {
            memberLoad = if isStatic && receiverInterface != nil {
                BoundFieldAccessExpression(nil, matchedField, receiverInterface, substitutedMemberType)
            } else {
                BoundFieldAccessExpression(
                    nil,
                    receiver,
                    declaringType,
                    matchedField,
                    substitutedMemberType,
                    narrowedType: nil
                )
            }
        } else if matchedProperty != nil {
            if isStatic && receiverInterface != nil {
                memberLoad = BoundCallExpression(
                    nil,
                    Invariant.Required(
                        matchedProperty.GetterSymbol,
                        "a matched static interface property has a getter",
                        expression: "matchedProperty.GetterSymbol"
                    ),
                    ImmutableArray[BoundExpression].Empty,
                    memberType
                ){
                    StaticGenericInterfaceOwnerType = if receiverInterface.Definition != nil {
                        receiverInterface
                    } else {
                        default(InterfaceSymbol?)
                    }
                }
            } else {
                memberLoad = BoundPropertyAccessExpression(
                    nil,
                    receiver,
                    declaringType,
                    matchedProperty,
                    substitutedMemberType,
                    narrowedType: nil,
                    interfaceType: effectiveInterfaceOwner
                )
            }
        } else {
            return false
        }
        memberLoad = ApplyCallableMemberNarrowing(memberLoad)
        // The member's identifier answers its load, and a call that fails keeps the load for the
        // semantic model (#6189). Both are dropped if the member is not invoked after all.
        let prevSelectedCallablePropertyLoad = lastSelectedCallablePropertyLoad
        let calleeLoad = memberLoad
        calleeLoad.CalleeIdentifier = ce.Identifier
        binderCtx.RecordCallCallee(ce, () -> calleeLoad)
        if matchedProperty != nil {
            lastSelectedCallablePropertyLoad = memberLoad
        }
        let DiscardCallableMember = func() {
            ForgetMemberCallee(ce, calleeLoad)
            lastSelectedCallablePropertyLoad = prevSelectedCallablePropertyLoad
        }
        let effectiveMemberType = switch memberLoad {
            case BoundFieldAccessExpression{NarrowedType: TypeSymbol narrowedField}: narrowedField
            case BoundPropertyAccessExpression{NarrowedType: TypeSymbol narrowedProperty}: narrowedProperty
            // Issue #4943: BuildNarrowedRead narrows a value-type nullable member
            // (`(unmanaged[CC] () -> R)?` is `Nullable<nint>`) by unwrapping it,
            // so the narrowed type is the unwrap's result type.
            case unwrap is BoundUnaryExpression when unwrap.Op.Kind == BoundUnaryOperatorKind.NullAssertion: unwrap.Type
            default: memberType
        }
        var callableType = if ce.NullableQuestionToken != nil &&
            effectiveMemberType.TryGetStatedNullableUnderlying(out var nullableMemberUnderlying) {
            nullableMemberUnderlying
        } else {
            effectiveMemberType
        }
        let memberAccessibility = if matchedField != nil {
            matchedField.Accessibility
        } else {
            matchedProperty?.GetterAccessibility
        }
        let isMemberAccessible = declaringOwner == nil ||
            memberAccessibility is not{} accessibilityCheck ||
            AccessibilityChecker.IsAccessible(accessibilityCheck, declaringOwner, function)
        let ReportMemberAccessibilityIfNeeded = func() {
            if !isMemberAccessible && declaringOwner != nil && memberAccessibility is {} accessibility {
                Diagnostics.ReportMemberInaccessible(
                    ce.Identifier.Location,
                    methodName,
                    declaringOwner.Name,
                    accessibility
                )
            }
        }
        let allowExtensionFallback = !isStatic && receiver != nil && ce.NullableQuestionToken == nil
        let underlyingCallableForFallback = if effectiveMemberType.TryGetStatedNullableUnderlying(
            out var nullableFallbackUnderlying
        ) {
            nullableFallbackUnderlying.StripTopLevelPlatform()
        } else {
            callableType.StripTopLevelPlatform()
        }
        if PlatformTypeSymbol.StripTopLevel(callableType) is FunctionPointerTypeSymbol functionPointerType {
            if ce.TypeArgumentList is {} fpTypeArgumentList {
                if allowExtensionFallback &&
                    HasMatchingExtensionCandidateForReceiver(receiver!!.Type, methodName, explicitTypeArgs) {
                    DiscardCallableMember()
                    return false
                }
                ReportMemberAccessibilityIfNeeded()
                overloads.ReportTypeArgumentsOnNonGenericFunction(
                    fpTypeArgumentList,
                    methodName,
                    typeArgumentsBound: typeArgumentsAlreadyBound
                )
                result = BoundErrorExpression(nil)
                return true
            }
            if !overloads.TryAnalyzeCallArgumentLayout(ce.Arguments, out _, out var fpArgumentNames) {
                ReportMemberAccessibilityIfNeeded()
                result = BoundErrorExpression(nil)
                return true
            }
            let fpEquivFn = FunctionTypeSymbol.Get(functionPointerType.ParameterTypes, functionPointerType.ReturnType)
            if allowExtensionFallback &&
                (
                    !isMemberAccessible ||
                        !overloads.IsUserCallableValueApplicable(
                            functionPointerType,
                            fpEquivFn,
                            ce,
                            arguments,
                            fpArgumentNames,
                            default(ImmutableArray[string])
                        )
                ) &&
                TryBindApplicableExtensionFallback(
                    receiver!!,
                    methodName,
                    arguments,
                    ce,
                    fpArgumentNames,
                    explicitTypeArgs,
                    typeArgSymbols,
                    typeArgumentsAlreadyBound,
                    DiscardCallableMember,
                    out result
                ) {
                return true
            }
            ReportMemberAccessibilityIfNeeded()
            if ce.NullableQuestionToken != nil {
                let captureName = "$$ncap_" +
                    (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
                let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: functionPointerType)
                let invoke = overloads.BindFunctionPointerInvocation(
                    ce,
                    BoundVariableExpression(nil, capture),
                    functionPointerType,
                    methodName,
                    ce.Identifier.Location,
                    arguments,
                    fpArgumentNames
                )
                result = if invoke is BoundErrorExpression {
                    invoke
                } else {
                    BuildNullConditionalDelegateInvocation(ce, memberLoad, capture, invoke)
                }
                return true
            }
            result = overloads.BindFunctionPointerInvocation(
                ce,
                memberLoad,
                functionPointerType,
                methodName,
                ce.Identifier.Location,
                arguments,
                fpArgumentNames
            )
            return true
        }
        // Check extension fallback before reporting GS0503 when a nullable delegate member does not
        // match explicit type arguments or the supplied value arguments (#6283).
        if allowExtensionFallback &&
            effectiveMemberType.IsStatedNullable &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(
                underlyingCallableForFallback,
                out var underlyingDelegateFn
            ) {
            if ce.TypeArgumentList != nil &&
                HasMatchingExtensionCandidateForReceiver(receiver!!.Type, methodName, explicitTypeArgs) {
                DiscardCallableMember()
                return false
            }
            if ce.TypeArgumentList == nil &&
                (
                    !isMemberAccessible ||
                        !IsCallableMemberApplicable(
                            underlyingCallableForFallback,
                            underlyingDelegateFn,
                            ce,
                            arguments,
                            argumentNames,
                            StatementBinder.GetCallableParameterNames(memberLoad)
                        )
                ) &&
                TryBindApplicableExtensionFallback(
                    receiver!!,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    explicitTypeArgs,
                    typeArgSymbols,
                    typeArgumentsAlreadyBound,
                    DiscardCallableMember,
                    out result
                ) {
                return true
            }
        }
        if ce.NullableQuestionToken == nil &&
            overloads.TryReportNullableDelegateReceiver(
                effectiveMemberType,
                ce.Identifier.Location,
                methodName,
                nullSafeInvocation: "?(...)"
            ) {
            ReportMemberAccessibilityIfNeeded()
            result = BoundErrorExpression(nil)
            return true
        }
        var bracketIsIndex = false
        if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(callableType, out var functionType) {
            // Issue #3880: ADR-0020 commits `X.Member[i](args)` to a GENERIC
            // call site — a single bracketed simple name scans as a type clause
            // and `(` is in the follow-set — and indexer-then-invoke was never
            // reconsidered afterwards. A dictionary of factories
            // (`GNodeSamples.All[type]()`) therefore reported GS0158 on the
            // member, while the identical `let f = GNodeSamples.All[type]`
            // followed by `f()` bound fine: the `.` follow-set already got this
            // treatment for the single-argument shape in issue #942, the `(`
            // follow-set did not. The parser cannot decide this — `Map[int](xs)`
            // is a real generic instantiation with the same token shape — so
            // the binder decides it, and only where the generic reading has
            // already failed: the member is not itself callable.
            //
            // The indexed value REPLACES the callable and falls through, so
            // everything below — named-delegate ref kinds, variadic packing,
            // optional and named arguments — applies to it unchanged. An
            // earlier revision converted the arguments here instead, which
            // implemented only fixed-arity by-value shapes and rejected
            // `b.Named[k](",", "a", "b", "c")` against a variadic named
            // delegate.
            if !TryBindAmbiguousBracketAsIndex(ce, memberLoad, out var indexedValue) ||
                indexedValue.Type is not{} indexedType {
                DiscardCallableMember()
                return false
            }
            if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(indexedType, out functionType) {
                DiscardCallableMember()
                return false
            }
            memberLoad = indexedValue
            lastSelectedCallablePropertyLoad = memberLoad
            callableType = indexedType
            bracketIsIndex = true
        }
        // A callable member has no type parameters (#6186). Consider matching extensions before
        // rejecting with GS0643 (#6283).
        if !bracketIsIndex && ce.TypeArgumentList is {} unexpectedTypeArguments {
            if allowExtensionFallback &&
                HasMatchingExtensionCandidateForReceiver(receiver!!.Type, methodName, explicitTypeArgs) {
                DiscardCallableMember()
                return false
            }
            ReportMemberAccessibilityIfNeeded()
            overloads.ReportTypeArgumentsOnNonGenericFunction(
                unexpectedTypeArguments,
                methodName,
                typeArgumentsBound: typeArgumentsAlreadyBound
            )
            result = BoundErrorExpression(nil)
            return true
        }
        // Strip PlatformTypeSymbol before branching so an @Oblivious member function value
        // routes to the function-type path instead of CLR delegate Invoke (#6198).
        let unwrappedCallable = PlatformTypeSymbol.StripTopLevel(callableType)
        if allowExtensionFallback && !bracketIsIndex {
            let memberIsApplicable = isMemberAccessible &&
                IsCallableMemberApplicable(
                    unwrappedCallable,
                    functionType,
                    ce,
                    arguments,
                    argumentNames,
                    StatementBinder.GetCallableParameterNames(memberLoad)
                )
            if !memberIsApplicable &&
                TryBindApplicableExtensionFallback(
                    receiver!!,
                    methodName,
                    arguments,
                    ce,
                    argumentNames,
                    explicitTypeArgs,
                    typeArgSymbols,
                    typeArgumentsAlreadyBound,
                    DiscardCallableMember,
                    out result
                ) {
                return true
            }
        }
        ReportMemberAccessibilityIfNeeded()
        if !(unwrappedCallable is FunctionTypeSymbol) &&
            MemberLookupHandleQueries.IsImportedDelegateType(unwrappedCallable) {
            result = BuildDelegateMemberInvocation(ce, memberLoad, unwrappedCallable, functionType, arguments)
            return true
        }
        if unwrappedCallable is DelegateTypeSymbol namedDelegate {
            if !overloads.TryBindNamedDelegateArguments(
                methodName,
                namedDelegate,
                ce,
                arguments,
                out var namedArguments,
                out var namedRefKinds,
                StatementBinder.GetCallableParameterNames(memberLoad),
                StatementBinder.GetLocalFunctionCallerInfo(memberLoad)
            ) {
                result = BoundErrorExpression(nil)
                return true
            }
            result = BuildDelegateMemberInvocation(
                ce,
                memberLoad,
                unwrappedCallable,
                functionType,
                namedArguments,
                namedRefKinds
            )
            return true
        }
        if !overloads.TryBindFunctionTypeArguments(
            methodName,
            functionType,
            ce,
            arguments,
            StatementBinder.GetCallableParameterNames(memberLoad),
            out var convertedArgs,
            StatementBinder.GetLocalFunctionCallerInfo(memberLoad)
        ) {
            result = BoundErrorExpression(nil)
            return true
        }
        result = BuildDelegateMemberInvocation(ce, memberLoad, unwrappedCallable, functionType, convertedArgs)
        return true
    }

    /// Issue #3880: the indexer-then-invoke reading of `X.Member[i](args)`,
    /// attempted only after the generic-method reading the parser committed to
    /// has already failed and the member itself turned out not to be callable.
    ///
    /// Deliberately narrow. The bracketed item must be a bare identifier — the
    /// only shape that is genuinely ambiguous, because anything a type clause
    /// can spell but an index expression cannot (`T?`, `[]T`,
    /// `List[T]`, a qualified name) is unambiguously a type argument, and
    /// anything an index expression can spell but a type clause cannot
    /// (`All[0]()`, `All["k"]()`) never reached the generic reading
    /// in the first place. The index bind is speculative: its diagnostics are
    /// rolled back on failure so a genuine "no such generic method" still
    /// reports the generic-reading diagnostic the caller would have produced.
    private func TryBindAmbiguousBracketAsIndex(
        ce CallExpressionSyntax,
        memberLoad BoundExpression,
        @NotNullWhen(true) out indexed BoundExpression?
    ) bool {
        indexed = nil
        if ce.NullableQuestionToken != nil ||
            ce.TypeArgumentList is not{} typeArgumentList ||
            !TryConvertSeparatedTypeArgumentsToIndices(typeArgumentList.Arguments, out var indices) {
            return false
        }
        let mark = Diagnostics.Count
        let bound = if indices.Count > 1 || IsRectangularArrayType(memberLoad.Type) {
            BindRectangularIndexAgainstTarget(memberLoad, indices, ce.Identifier.Location)
        } else {
            BindIndexAgainstTarget(memberLoad, indices[0], ce.Identifier.Location)
        }
        if bound is BoundErrorExpression || Diagnostics.HasErrorSince(mark) || bound.Type == nil {
            Diagnostics.TruncateTo(mark)
            return false
        }
        AnchorReshapedCalleeIdentifiers(bound)
        lastSelectedIndexedCalleeLoad = bound
        indexed = bound
        return true
    }

    /// Drops the callee records of a member the binder does not invoke after all (#6189).
    private func ForgetMemberCallee(ce CallExpressionSyntax, load BoundExpression) {
        load.CalleeIdentifier = nil
        binderCtx.ForgetCallCallee(ce)
    }

    private func BuildDelegateMemberInvocation(
        syntax CallExpressionSyntax,
        delegateLoad BoundExpression,
        delegateType TypeSymbol,
        functionType FunctionTypeSymbol,
        arguments ImmutableArray[BoundExpression],
        argumentRefKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind])
    ) BoundExpression {
        let BindInvocation = func(receiver BoundExpression) BoundExpression {
            if !(delegateType is FunctionTypeSymbol) &&
                MemberLookupHandleQueries.TryGetReflectionType(
                    delegateType,
                    $scope.References,
                    out var delegateClr,
                    allowSymbolicErasure: true
                ) &&
                ClrTypeUtilities.IsDelegateType(delegateClr) {
                if !overloads.TryAnalyzeCallArgumentLayout(syntax.Arguments, out _, out var argumentNames) {
                    return BoundErrorExpression(syntax)
                }
                if TryBindInheritedClrInstanceCall(
                    receiver,
                    delegateClr,
                    "Invoke",
                    arguments,
                    syntax,
                    out var importedCall,
                    argumentNames: argumentNames
                ) {
                    return importedCall
                }
                Diagnostics.ReportNotAFunction(syntax.Location, delegateType.Name)
                return BoundErrorExpression(syntax)
            }
            return BoundIndirectCallExpression(syntax, receiver, functionType, arguments, argumentRefKinds)
        }
        if syntax.NullableQuestionToken == nil {
            // ADR-0186 §4: invoking a delegate-typed member VALUE is a
            // delegate invocation target like `f()` (see
            // PlatformCoercion.CheckDelegateInvocationTarget).
            return BindInvocation(
                PlatformCoercion.CheckDelegateInvocationTarget(delegateLoad, syntax.Identifier.Location)
            )
        }
        let captureName = "$$ncap_" +
            (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
        let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: delegateType)
        StatementBinder.CopyCallableMetadata(delegateLoad, capture)
        let invoke = BindInvocation(BoundVariableExpression(nil, capture))
        return BuildNullConditionalDelegateInvocation(syntax, delegateLoad, capture, invoke)
    }

    private func BuildNullConditionalDelegateInvocation(
        syntax CallExpressionSyntax,
        delegateLoad BoundExpression,
        capture LocalVariableSymbol,
        invoke BoundExpression
    ) BoundExpression {
        if object.ReferenceEquals(invoke.Type, TypeSymbol.Void) {
            return BoundNullConditionalAccessExpression(
                syntax,
                delegateLoad,
                capture,
                invoke,
                TypeSymbol.Void,
                resultSlot: nil
            )
        }
        let resultType = binderCtx.BindSourceNullable(
            invoke.Type,
            syntax.NullableQuestionToken!!.Location,
            isOperator: true
        )
        if resultType == TypeSymbol.Error {
            return BoundErrorExpression(syntax)
        }
        var resultSlot LocalVariableSymbol? = nil
        if resultType.TryGetStatedNullableUnderlying(out var nullableResultUnderlying) &&
            ReflectionMetadataEmitter.IsValueTypeSymbol(nullableResultUnderlying) {
            let resultSlotName = "$$nres_" +
                binderCtx.NullConditionalCaptureCounter.ToString(CultureInfo.InvariantCulture)
            resultSlot = LocalVariableSymbol(resultSlotName, isReadOnly: false, type: resultType)
        }
        return BoundNullConditionalAccessExpression(syntax, delegateLoad, capture, invoke, resultType, resultSlot)
    }

    /// Issue #527: when an accessor-style call `receiver.Member(args)`
    /// matches no method on the CLR receiver type, fall back to a public
    /// field or property of the same name whose type is a CLR delegate.
    /// Lowers to a load of the delegate value (`ldfld` / property getter)
    /// followed by an `Invoke(args)` call. Returns `true`
    /// when a delegate-typed member matched and the call was bound (the
    /// resulting expression may be a (cref:BoundErrorExpression) if
    /// argument resolution failed).
    private func TryBindClrDelegateMemberInvocation(
        receiver BoundExpression,
        clrType Type?,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?,
        typeArgumentsAlreadyBound bool = false,
        explicitTypeArgs []?Type = nil,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) bool {
        result = nil
        if clrType == nil {
            return false
        }
        // Prefer a property of the right name over a field — the same
        // precedence used by the read path in BindAccessorStep (properties
        // first, fields fallback). Indexer properties (those with parameters)
        // are not member-style invocable, so skip them.
        let fromDerivedType = IsCurrentThisReceiver(receiver) || IsFamilyAccessibleClrMember(clrType, receiver)
        var member MemberInfo? = if fromDerivedType {
            ClrTypeUtilities.SafeGetInheritedInstanceProperty(clrType, methodName, CanAccessInternalsOf)
        } else {
            ClrTypeUtilities.SafeGetProperty(clrType, methodName, BindingFlags.Public | BindingFlags.Instance)
        }
        if member is PropertyInfo prop &&
            (prop.GetIndexParameters().Length != 0 || GetVisibleGetter(prop, fromDerivedType) == nil) {
            member = nil
        }
        member ??= if fromDerivedType {
            ClrTypeUtilities.SafeGetInheritedInstanceField(clrType, methodName, CanAccessInternalsOf)
        } else {
            ClrTypeUtilities.SafeGetField(clrType, methodName, BindingFlags.Public | BindingFlags.Instance)
        }
        if member == nil {
            return false
        }
        var memberClrType Type? = switch member {
            case p is PropertyInfo: p.PropertyType
            case f is FieldInfo: f.FieldType
            default: default(Type?)
        }
        if memberClrType == nil {
            return false
        }
        if memberClrType.IsByRef {
            memberClrType = Invariant.Required(
                memberClrType.GetElementType(),
                "a byref callable member has a pointee",
                expression: "memberClrType.GetElementType()"
            )
        }
        let memberTypeSymbol = if fromDerivedType {
            GetInheritedClrMemberType(receiver.Type, member)
        } else {
            switch member {
                case property is PropertyInfo: MemberLookup.GetClrPropertyTypeSymbol(receiver.Type, property)
                case field is FieldInfo: MemberLookup.GetClrFieldTypeSymbol(receiver.Type, field)
                default: MemberLookup.GetClrMemberValueTypeSymbol(member)
            }
        }
        let prevSelectedCallablePropertyLoad = lastSelectedCallablePropertyLoad
        var delegateLoad = ConversionClassifier.AutoDereferenceRefReturn(
            ApplyCallableMemberNarrowing(BoundClrPropertyAccessExpression(nil, receiver, member, memberTypeSymbol))
        )
        let calleeLoad = delegateLoad
        calleeLoad.CalleeIdentifier = ce.Identifier
        binderCtx.RecordCallCallee(ce, () -> calleeLoad)
        if member is PropertyInfo {
            lastSelectedCallablePropertyLoad = delegateLoad
        }
        let DiscardClrDelegateMember = func() {
            ForgetMemberCallee(ce, calleeLoad)
            lastSelectedCallablePropertyLoad = prevSelectedCallablePropertyLoad
        }
        let initialEffectiveType = switch delegateLoad {
            case unwrap is BoundUnaryExpression when unwrap.Op.Kind == BoundUnaryOperatorKind.NullAssertion: unwrap.Type
            default: delegateLoad.Type
        }
        let initialCallableType = if ce.NullableQuestionToken != nil &&
            initialEffectiveType.TryGetStatedNullableUnderlying(out var nullableInitialUnderlying) {
            nullableInitialUnderlying
        } else {
            initialEffectiveType
        }
        if ce.TypeArgumentList == nil && initialCallableType is FunctionPointerTypeSymbol functionPointerType {
            if ce.NullableQuestionToken != nil {
                let captureName = "$$ncap_" +
                    (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
                let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: functionPointerType)
                let invoke = overloads.BindFunctionPointerInvocation(
                    ce,
                    BoundVariableExpression(nil, capture),
                    functionPointerType,
                    methodName,
                    ce.Identifier.Location,
                    arguments,
                    argumentNames
                )
                result = if invoke is BoundErrorExpression {
                    invoke
                } else {
                    BuildNullConditionalDelegateInvocation(ce, delegateLoad, capture, invoke)
                }
                return true
            }
            result = overloads.BindFunctionPointerInvocation(
                ce,
                delegateLoad,
                functionPointerType,
                methodName,
                ce.Identifier.Location,
                arguments,
                argumentNames
            )
            return true
        }
        var bracketIsIndex = false
        if !ClrTypeUtilities.IsDelegateType(memberClrType) {
            // Issue #3880, the imported twin of the source-receiver recovery in
            // TryBindUserCallableMemberInvocation. `x.Callbacks[key]()` where
            // `Callbacks` is a CLR field/property of a referenced assembly is
            // the SAME parser ambiguity; binding it only for source-declared
            // receivers would make the feature depend on which assembly the
            // type happened to be compiled into. The indexed value replaces the
            // delegate load and falls through to the same `Invoke` dispatch
            // below, which already owns named arguments, ref/in/out and
            // variadic packing.
            if !TryBindAmbiguousBracketAsIndex(ce, delegateLoad, out var indexedValue) ||
                indexedValue.Type is not{} indexedType {
                DiscardClrDelegateMember()
                return false
            }
            if indexedType is FunctionPointerTypeSymbol indexedFpType {
                result = overloads.BindFunctionPointerInvocation(
                    ce,
                    indexedValue,
                    indexedFpType,
                    methodName,
                    ce.Identifier.Location,
                    arguments,
                    argumentNames
                )
                return true
            }
            if !MemberLookupHandleQueries.TryGetReflectionType(
                indexedType,
                $scope.References,
                out var indexedClrType,
                allowSymbolicErasure: true
            ) ||
                !ClrTypeUtilities.IsDelegateType(indexedClrType) {
                DiscardClrDelegateMember()
                return false
            }
            delegateLoad = indexedValue
            memberClrType = indexedClrType
            bracketIsIndex = true
        }
        // A delegate member has no type parameters (#6186). Consider matching extensions before
        // rejecting with GS0643 (#6283).
        if !bracketIsIndex && ce.TypeArgumentList is {} unexpectedTypeArguments {
            if ce.NullableQuestionToken == nil &&
                HasMatchingExtensionCandidateForReceiver(receiver.Type, methodName, explicitTypeArgs) {
                DiscardClrDelegateMember()
                return false
            }
            overloads.ReportTypeArgumentsOnNonGenericFunction(
                unexpectedTypeArguments,
                methodName,
                typeArgumentsBound: typeArgumentsAlreadyBound
            )
            result = BoundErrorExpression(nil)
            return true
        }
        let effectiveMemberType = delegateLoad.Type
        if ce.NullableQuestionToken == nil &&
            overloads.TryReportNullableDelegateReceiver(
                effectiveMemberType,
                ce.Identifier.Location,
                methodName,
                nullSafeInvocation: "?(...)"
            ) {
            result = BoundErrorExpression(nil)
            return true
        }
        // The delegate value load — `ldfld` for a field, `call get_X` for a
        // property. The shared BoundClrPropertyAccessExpression node carries
        // either MemberInfo shape, and EmitClrPropertyAccess already handles
        // both (including the value-type-receiver `ldloca` step we need for
        // a CLR struct field).
        // Strip nullable annotation when dispatching through Invoke.
        let underlyingDelegateClr = memberClrType
        var capture LocalVariableSymbol? = nil
        // ADR-0186 §4: a nil oblivious delegate member is checked where it is
        // invoked (see PlatformCoercion.CheckDelegateInvocationTarget); the
        // `?(…)` form below replaces this receiver with its guarded capture.
        var invokeReceiver = PlatformCoercion.CheckDelegateInvocationTarget(delegateLoad, ce.Identifier.Location)
        if ce.NullableQuestionToken != nil {
            let captureType = if effectiveMemberType.TryGetStatedNullableUnderlying(out var nullableMemberUnderlying) {
                nullableMemberUnderlying
            } else {
                effectiveMemberType
            }
            let captureName = "$$ncap_" +
                (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
            capture = LocalVariableSymbol(captureName, isReadOnly: true, type: captureType)
            invokeReceiver = BoundVariableExpression(nil, capture)
        }
        // Reuse the same Invoke-overload-resolution path that the bare
        // delegate-variable call uses at #325 (BindCallExpression), so
        // generic delegate arguments, named arguments, and ref/in/out are
        // all handled uniformly.
        if TryBindInheritedClrInstanceCall(
            invokeReceiver,
            underlyingDelegateClr,
            "Invoke",
            arguments,
            ce,
            out var invokeCall,
            argumentNames: argumentNames
        ) {
            result = if capture == nil {
                invokeCall
            } else {
                BuildNullConditionalDelegateInvocation(ce, delegateLoad, capture, invokeCall)
            }
            return true
        }
        if !bracketIsIndex &&
            ce.NullableQuestionToken == nil &&
            TryBindApplicableExtensionFallback(
                receiver,
                methodName,
                arguments,
                ce,
                argumentNames,
                explicitTypeArgs,
                typeArgSymbols,
                typeArgumentsAlreadyBound,
                DiscardClrDelegateMember,
                out result
            ) {
            return true
        }
        // No applicable Invoke overload — most likely an argument-count or
        // type mismatch. Report against the member name (not "Invoke") so the
        // diagnostic points to what the user wrote.
        let invoke = memberClrType.GetMethodSafe("Invoke")
        let expectedArity = invoke?.GetParameters().Length ?? 0
        if arguments.Length != expectedArity {
            Diagnostics.ReportWrongArgumentCount(ce.Location, methodName, expectedArity, arguments.Length)
        } else {
            Diagnostics.ReportUnableToFindFunction(
                ce.Location,
                methodName,
                DiagnosticPayloads.ForMissingFunction(
                    methodName,
                    DiagnosticPayloads.ResolveReceiverSpan(ce, receiver.Syntax, nil, ce.Location.Text),
                    receiver.Type
                )
            )
        }
        result = BoundErrorExpression(nil)
        return true
    }

    /// Issue #3970: static counterpart to
    /// (cref:TryBindClrDelegateMemberInvocation). When a static call
    /// `Type.Member(args)` against an imported class matches no static
    /// method, fall back to a public static field or property of the same
    /// name whose type is a CLR delegate (e.g. `static let Cb Func[string]
    /// = ...` invoked as `Reg.Cb()`). Reuses
    /// (cref:ImportedClassSymbol.TryLookupMember) for the same
    /// property-then-field precedence the static member-read path already
    /// uses, then lowers to a load of the delegate value (with a null
    /// receiver) followed by an `Invoke(args)` dispatch. Returns
    /// `true` when a delegate-typed static member matched and
    /// the call was bound (the resulting expression may be a
    /// (cref:BoundErrorExpression) if argument resolution failed).
    private func TryBindClrStaticDelegateMemberInvocation(
        classSymbol ImportedClassSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?,
        typeArgumentsAlreadyBound bool = false
    ) bool {
        result = nil
        if !classSymbol.TryLookupMember(methodName, ne: nil, out var member) {
            return false
        }
        var memberClrType Type? = switch member {
            case p is PropertyInfo: p.PropertyType
            case f is FieldInfo: f.FieldType
            default: default(Type?)
        }
        if memberClrType == nil {
            return false
        }
        let staticOwnerType = classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver
        let memberTypeSymbol = if staticOwnerType != nil {
            switch member {
                case property is PropertyInfo: MemberLookup.GetClrPropertyTypeSymbol(staticOwnerType, property)
                case field is FieldInfo: MemberLookup.GetClrFieldTypeSymbol(staticOwnerType, field)
                default: MemberLookup.GetClrMemberValueTypeSymbol(member)
            }
        } else {
            MemberLookup.GetClrMemberValueTypeSymbol(member)
        }
        if member is PropertyInfo readProperty &&
            !TryRequireVisibleStaticGetter(classSymbol, readProperty, ce.Identifier.Location) {
            result = BoundErrorExpression(nil)
            return true
        }
        var delegateLoad = ApplyCallableMemberNarrowing(
            BoundClrPropertyAccessExpression(nil, nil, member, memberTypeSymbol, classSymbol.SymbolicReceiver)
        )
        let staticCalleeLoad = delegateLoad
        staticCalleeLoad.CalleeIdentifier = ce.Identifier
        binderCtx.RecordCallCallee(ce, () -> staticCalleeLoad)
        if member is PropertyInfo {
            lastSelectedCallablePropertyLoad = delegateLoad
        }
        let initialEffectiveType = switch delegateLoad {
            case unwrap is BoundUnaryExpression when unwrap.Op.Kind == BoundUnaryOperatorKind.NullAssertion: unwrap.Type
            default: delegateLoad.Type
        }
        let initialStaticCallableType = if ce.NullableQuestionToken != nil &&
            initialEffectiveType.TryGetStatedNullableUnderlying(out var nullableStaticInitialUnderlying) {
            nullableStaticInitialUnderlying
        } else {
            initialEffectiveType
        }
        if ce.TypeArgumentList == nil && initialStaticCallableType is FunctionPointerTypeSymbol functionPointerType {
            if ce.NullableQuestionToken != nil {
                let captureName = "$$ncap_" +
                    (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
                let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: functionPointerType)
                let invoke = overloads.BindFunctionPointerInvocation(
                    ce,
                    BoundVariableExpression(nil, capture),
                    functionPointerType,
                    methodName,
                    ce.Identifier.Location,
                    arguments,
                    argumentNames
                )
                result = if invoke is BoundErrorExpression {
                    invoke
                } else {
                    BuildNullConditionalDelegateInvocation(ce, delegateLoad, capture, invoke)
                }
                return true
            }
            result = overloads.BindFunctionPointerInvocation(
                ce,
                delegateLoad,
                functionPointerType,
                methodName,
                ce.Identifier.Location,
                arguments,
                argumentNames
            )
            return true
        }
        var bracketIsIndex = false
        if !ClrTypeUtilities.IsDelegateType(memberClrType) {
            // Static imports have the same Member[index](args) ambiguity as
            // instance members; reuse their index recovery before Invoke.
            if !TryBindAmbiguousBracketAsIndex(ce, delegateLoad, out var indexedValue) ||
                indexedValue.Type is not{} indexedType {
                ForgetMemberCallee(ce, staticCalleeLoad)
                return false
            }
            if indexedType is FunctionPointerTypeSymbol indexedFpType {
                result = overloads.BindFunctionPointerInvocation(
                    ce,
                    indexedValue,
                    indexedFpType,
                    methodName,
                    ce.Identifier.Location,
                    arguments,
                    argumentNames
                )
                return true
            }
            if !MemberLookupHandleQueries.TryGetReflectionType(
                indexedType,
                $scope.References,
                out var indexedClrType,
                allowSymbolicErasure: true
            ) ||
                !ClrTypeUtilities.IsDelegateType(indexedClrType) {
                ForgetMemberCallee(ce, staticCalleeLoad)
                return false
            }
            delegateLoad = indexedValue
            memberClrType = indexedClrType
            bracketIsIndex = true
        }
        // A delegate member has no type parameters (#6186).
        if !bracketIsIndex && ce.TypeArgumentList is {} unexpectedTypeArguments {
            overloads.ReportTypeArgumentsOnNonGenericFunction(
                unexpectedTypeArguments,
                methodName,
                typeArgumentsBound: typeArgumentsAlreadyBound
            )
            result = BoundErrorExpression(nil)
            return true
        }
        let effectiveMemberType = delegateLoad.Type
        if ce.NullableQuestionToken == nil &&
            overloads.TryReportNullableDelegateReceiver(
                effectiveMemberType,
                ce.Identifier.Location,
                methodName,
                nullSafeInvocation: "?(...)"
            ) {
            result = BoundErrorExpression(nil)
            return true
        }
        let underlyingDelegateClr = memberClrType
        var capture LocalVariableSymbol? = nil
        // ADR-0186 §4: as for the instance member above.
        var invokeReceiver = PlatformCoercion.CheckDelegateInvocationTarget(delegateLoad, ce.Identifier.Location)
        if ce.NullableQuestionToken != nil {
            let captureType = if effectiveMemberType.TryGetStatedNullableUnderlying(out var nullableMemberUnderlying) {
                nullableMemberUnderlying
            } else {
                effectiveMemberType
            }
            let captureName = "$$ncap_" +
                (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
            capture = LocalVariableSymbol(captureName, isReadOnly: true, type: captureType)
            invokeReceiver = BoundVariableExpression(nil, capture)
        }
        // Reuse the same Invoke-overload-resolution path the instance
        // delegate-member call and the bare delegate-variable call share.
        if TryBindInheritedClrInstanceCall(
            invokeReceiver,
            underlyingDelegateClr,
            "Invoke",
            arguments,
            ce,
            out var invokeCall,
            argumentNames: argumentNames
        ) {
            result = if capture == nil {
                invokeCall
            } else {
                BuildNullConditionalDelegateInvocation(ce, delegateLoad, capture, invokeCall)
            }
            return true
        }
        // No applicable Invoke overload — most likely an argument-count or
        // type mismatch. Report against the member name (not "Invoke") so the
        // diagnostic points to what the user wrote.
        let invoke = memberClrType.GetMethodSafe("Invoke")
        let expectedArity = invoke?.GetParameters().Length ?? 0
        if arguments.Length != expectedArity {
            Diagnostics.ReportWrongArgumentCount(ce.Location, methodName, expectedArity, arguments.Length)
        } else {
            Diagnostics.ReportUnableToFindFunction(
                ce.Location,
                methodName,
                DiagnosticPayloads.ForMissingFunction(
                    methodName,
                    DiagnosticPayloads.ResolveReceiverSpan(ce, diagnosticText: ce.Location.Text),
                    staticOwnerType,
                    clrReceiverType: if staticOwnerType == nil { classSymbol.ClassType } else { default(Type?) }
                )
            )
        }
        result = BoundErrorExpression(nil)
        return true
    }

    /// The instance methods named [`methodName`](paramref) that a G# class
    /// inherits from [`importedBaseClr`](paramref): the public ones and the
    /// `protected` ones (#2210).
    private func CollectInheritedClrMethodCandidates(importedBaseClr Type, methodName string) List[MethodInfo] {
        let candidates = List[MethodInfo](
            MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(importedBaseClr, methodName)
        )
        for protectedCandidate in CollectBaseClrMethodCandidates(importedBaseClr, methodName) {
            if !MemberLookup.HasSameSignature(candidates, protectedCandidate) {
                candidates.Add(protectedCandidate)
            }
        }
        return candidates
    }

    private func CollectBareCallRecoveryMethods(
        baseType Type,
        name string,
        wantStatic bool,
        family bool,
        bothKinds bool = false
    ) List[MethodInfo] {
        let candidates = List[MethodInfo]()
        let flags = BindingFlags.DeclaredOnly | BindingFlags.Public | BindingFlags.NonPublic |
        (
            if bothKinds {
                BindingFlags.Static | BindingFlags.Instance
            } else if wantStatic {
                BindingFlags.Static
            } else {
                BindingFlags.Instance
            }
        )
        for var level Type? = baseType; level != nil; level = ClrTypeUtilities.SafeGetBaseType(level) {
            for method in ClrTypeUtilities.SafeGetMethods(level, flags) {
                let internals = CanAccessInternalsOf(method.DeclaringType)
                if ClrTypeUtilities.EmittedMemberNameMatches(method, name) &&
                    !ClrTypeUtilities.SafeIsOverride(method) &&
                    (
                        if family {
                            ClrMemberVisibility.IsVisibleFromDerived(method, internals)
                        } else {
                            ClrMemberVisibility.IsVisible(method, internals)
                        }
                    ) {
                    candidates.Add(method)
                }
            }
        }
        return candidates
    }

    /// Issue #6794: binds the call syntax with [`receiver`](paramref) as its
    /// receiver through the member-call path when the receiver's G# class
    /// inherits an instance method of that name from an imported base, so its
    /// lambda arguments are target-typed and an inapplicable call reports what
    /// `receiver.Name(...)` reports. Calls [`beforeRebind`](paramref) first.
    /// Returns `null`, and calls nothing, when no such method exists.
    internal func TryBindInheritedClrInstanceCallSyntax(
        receiver BoundExpression,
        ce CallExpressionSyntax,
        beforeRebind() -> void
    ) BoundExpression? {
        if receiver.Type is not StructSymbol derived ||
            GetInheritedClrBaseType(derived, $scope.References) is not Type importedBase ||
            CollectInheritedClrMethodCandidates(importedBase, ce.Identifier.ValueText).Count == 0 {
            return nil
        }
        beforeRebind()
        return BindAccessorCall(receiver, nil, ce)
    }

    /// Issue #6795: when a call on a G# class names a method that the class
    /// inherits from an imported base, but no candidate takes the arguments,
    /// reports the rejected argument (GS0154) or the expected count (GS0144),
    /// as for the same call on the imported type.
    private func TryReportInheritedClrCallMismatch(
        receiver BoundExpression?,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string]
    ) bool {
        if receiver?.Type is not StructSymbol derived ||
            GetInheritedClrBaseType(derived, $scope.References) is not Type importedBase {
            return false
        }
        let candidates = if IsCurrentThisReceiver(receiver) {
            CollectInheritedClrMethodCandidates(importedBase, methodName)
        } else {
            List[MethodInfo](MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(importedBase, methodName))
        }
        return TryReportSoleClrCandidateMismatch(candidates, arguments, ce, methodName, argumentNames, derived)
    }

    /// Issue #296: resolves an instance method call against an imported CLR
    /// base class for a GSharp class receiver that inherits it. Uses the same
    /// overload resolution as direct imported-instance calls; `GetMethods`
    /// on the base type already includes members inherited up the CLR chain.
    /// Returns `true` with a bound call when a unique match is found.
    internal func TryBindInheritedClrInstanceCall(
        receiver BoundExpression,
        importedBaseClr Type?,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?,
        explicitTypeArgs []?Type = nil,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        argumentNames ImmutableArray[string] = default(ImmutableArray[string]),
        mapEnumArgumentsToBaseClr bool = false,
        allowProtectedInherited bool = false,
        recoveryStatic bool? = nil
    ) bool {
        result = nil
        if receiver.Type is InterfaceSymbol &&
            TryBindImportedInterfaceOrConstraintCall(
                receiver,
                nil,
                methodName,
                arguments,
                ce,
                argumentNames,
                out var interfaceCall,
                explicitTypeArgs,
                typeArgSymbols
            ) {
            result = interfaceCall
            return true
        }
        if importedBaseClr == nil {
            return false
        }
        // Issue #2210: start from the public (+ self-interface DIM) candidates
        // this helper has always resolved, then union in any `protected` /
        // `protected internal` instance methods reachable from a derived G#
        // type — so a call like `OnPropertyChanged(...)` inherited from an
        // imported `protected` base method (e.g. CommunityToolkit.Mvvm's
        // ObservableObject) can resolve. Reuses the same accessibility filter
        // (public/Family/FamilyOrAssembly) already applied to
        // `base.Method(...)` calls (issue #1260).
        // Issue #2218 follow-up: this helper is shared by the general
        // qualified-accessor call path (any `receiver.Method(...)`, not just
        // `this.`/implicit-this), so a resolved `protected` candidate is only
        // actually usable when `allowProtectedInherited` is set by the
        // caller (i.e. it already verified `receiver` IS the current
        // implicit/explicit `this`). Otherwise `TryResolveAndBindClrInstanceCall`
        // below rejects the resolved protected candidate with a GS0379
        // accessibility diagnostic instead of silently binding it.
        let candidates = if recoveryStatic is {} statics {
            CollectBareCallRecoveryMethods(
                importedBaseClr,
                methodName,
                statics,
                allowProtectedInherited,
                bothKinds: allowProtectedInherited
            )
        } else {
            CollectInheritedClrMethodCandidates(importedBaseClr, methodName)
        }
        if candidates.Count == 0 {
            if recoveryStatic != nil {
                return false
            }
            if TryReportMissingAssemblyReferenceForMember(
                ce.Location,
                importedBaseClr,
                methodName,
                isStatic: false,
                callArgCount: arguments.Length,
                explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                canAccessProtectedOf: (t Type?) -> t != nil &&
                    allowProtectedInherited &&
                    (IsCurrentThisReceiver(receiver) || IsFamilyAccessibleClrMember(t, receiver)),
                includeDataMembers: true
            ) {
                result = BoundErrorExpression(nil)
                return true
            }
            return false
        }
        let success = TryResolveAndBindClrInstanceCall(
            receiver,
            candidates,
            importedBaseClr,
            methodName,
            arguments,
            ce,
            out var recoveredCall,
            explicitTypeArgs,
            typeArgSymbols,
            argumentNames,
            mapEnumArgumentsToBaseClr,
            allowProtectedInherited: allowProtectedInherited,
            recoverBareCall: recoveryStatic != nil,
            preferRecoveredInstance: recoveryStatic is false,
            staticRecoveryContext: recoveryStatic is true
        )
        result = recoveredCall
        return success
    }

    /// Issue #296 / #1181: shared overload-resolution + bound-call construction
    /// core for an imported-instance method call against a pre-collected
    /// [`candidates`](paramref) set. Factored out of
    /// (cref:TryBindInheritedClrInstanceCall) so the inherited-base-class
    /// path and the user-interface imported-base path share one implementation.
    /// @param receiver The receiver expression.
    /// @param candidates The candidate CLR methods.
    /// @param importedBaseClr A representative CLR type for named-argument diagnostics.
    /// @param methodName The invoked method name.
    /// @param arguments The bound call arguments.
    /// @param ce The call syntax.
    /// @param result The bound call on success.
    /// @param explicitTypeArgs Explicit CLR type arguments, when present.
    /// @param typeArgSymbols Explicit symbolic type arguments, when present.
    /// @param argumentNames Named-argument labels, when present.
    /// @param mapEnumArgumentsToBaseClr When `true`, enum-typed arguments resolve as the inherited base CLR
    /// type (`System.Enum`) instead of their erased underlying primitive, so members such as
    /// `HasFlag(System.Enum)` match.
    /// @param nonVirtualBaseCall Issue #1260: when `true`, the resolved call is a `base.M(...)` access into
    /// an imported/BCL base and is flagged so the emitter writes a non-virtual `call`; an `abstract` best
    /// match is reported as GS0413.
    /// @param baseMemberLocation Issue #1260: the location of the member identifier for the GS0413
    /// abstract-base diagnostic (used only when [`nonVirtualBaseCall`](paramref) is set).
    /// @param allowProtectedInherited Issue #2218 follow-up: when `false`, a resolved
    /// `protected`/`protected internal` candidate is rejected with a GS0379 accessibility diagnostic
    /// instead of being bound. Defaults to `true` for the `base.M(...)` and user-interface imported-base
    /// callers, which never surface a protected candidate they aren't entitled to call.
    /// @returns True when the call resolved (or reported a precise ambiguity).
    private func TryResolveAndBindClrInstanceCall(
        receiver BoundExpression,
        candidates IReadOnlyList[MethodInfo],
        importedBaseClr Type?,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?,
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        argumentNames ImmutableArray[string],
        mapEnumArgumentsToBaseClr bool = false,
        nonVirtualBaseCall bool = false,
        baseMemberLocation TextLocation? = nil,
        allowProtectedInherited bool = true,
        callSyntax SyntaxNode? = nil,
        nonVirtualBaseTargetType TypeSymbol? = nil,
        reportInterfaceAbstractAsGS0340 bool = false,
        recoverBareCall bool = false,
        preferRecoveredInstance bool = false,
        staticRecoveryContext bool = false
    ) bool {
        result = nil
        var candidates = candidates
        let symbolicReceiverType = nonVirtualBaseTargetType ?? receiver.Type
        CallCandidateRecorder.RecordMethods(candidates, symbolicReceiverType)
        let argTypes = [arguments.Length]Type?
        let CheckUserClassInterface = func(source Type, target Type) bool {
            return IsUserClassAssignableToInterfaceFromArgs(arguments, argTypes, source, target)
        }
        let deferredLambdas = List[int32]()
        var hasUserClassArg = false
        for var i = 0; i < arguments.Length; i++ {
            if recoverBareCall && TryGetInlineOutVarArgument(ce, i, out _) {
                argTypes[i] = ClrOverloadResolution.InlineOutVarArgumentType
                continue
            }
            if recoverBareCall && arguments[i] is BoundErrorExpression{Syntax: LambdaExpressionSyntax} {
                deferredLambdas.Add(i)
                continue
            }
            // Issue #1218: when resolving an inherited call against System.Enum
            // (e.g. HasFlag(System.Enum)), an enum-typed argument is the boxed
            // System.Enum the parameter expects. The default mapping erases an
            // enum to its underlying int32 (issue #661), which would not match a
            // System.Enum parameter, so map it to the base CLR type instead.
            if mapEnumArgumentsToBaseClr && arguments[i].Type is EnumSymbol {
                argTypes[i] = importedBaseClr
                continue
            }
            // Issue #530: use GetEffectiveArgumentClrType (see instance method path).
            // Issue #533: allow null (nil literal) through.
            // Issue #658: use overload-resolution variant for user classes.
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                if IsDeferredBranchyClrArgumentPlaceholder(arguments[i]) {
                    argTypes[i] = ClrOverloadResolution.DeferredBranchyArgumentType
                    continue
                }
                // Issue #2347: defer an unresolved method-group argument (see
                // TryBindImportedExtensionCall) instead of failing outright;
                // BindClrParameterConversions resolves it once the candidate
                // (and its parameter type) is known.
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    return false
                }
            }
            if (arguments[i].Type is StructSymbol and {IsClass: true}) {
                hasUserClassArg = true
            }
            argTypes[i] = t
        }
        if deferredLambdas.Count > 0 {
            let viable = List[MethodInfo]()
            for candidate in candidates {
                let parameters = candidate.GetParameters()
                var acceptsLambdas = true
                for index in deferredLambdas {
                    let slot = MapSourceArgumentToParameter(parameters, ce, index, 0)
                    if slot < 0 ||
                        slot >= parameters.Length ||
                        arguments[index].Syntax is not LambdaExpressionSyntax lambda ||
                        !CanParameterReceiveLambdaOfArity(parameters[slot], lambda.Parameters.Count, out _) {
                        acceptsLambdas = false
                        break
                    }
                }
                if acceptsLambdas {
                    viable.Add(candidate)
                }
            }
            if viable.Count == 0 {
                return false
            }
            candidates = viable
        }
        // Issue #658 / #1634: supplementary interface check for user-class args,
        // threaded as a call-local parameter into Resolve instead of a shared
        // static so nested/concurrent binds can't clobber it.
        var supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
        if hasUserClassArg {
            supplementaryInterfaceCheck = CheckUserClassInterface
        }
        let inheritedSymbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
            nil,
            ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
        )
        let recoverInheritedTypeArgs(MethodInfo, bool) -> ImmutableArray[TypeSymbol?] = (
            closed MethodInfo,
            isExpanded bool
        ) -> {
            let refinedArgs = RefineSymbolicArgsForMethodGroups(
                closed,
                arguments,
                inheritedSymbolicArgs,
                receiverArgCount: 0,
                isExpanded: isExpanded,
                argumentNames: if argumentNames.IsDefault {
                    default(IReadOnlyList[string?]?)
                } else {
                    cast[IReadOnlyList[string?]](argumentNames)
                },
                parameterMapping: default(ImmutableArray[int32]),
                methodGroupSlots: out var recoverInheritedMethodGroupSlots,
                declaringTypeSymbol: symbolicReceiverType
            )
            // Issue #4133 (hot-core translation guard finding): see
            // MergeMethodGroupArgumentSlots's doc.
            recoverInheritedMethodGroupSlots = MergeMethodGroupArgumentSlots(
                arguments,
                receiverArgCount: 0,
                refinedArgs.Length,
                recoverInheritedMethodGroupSlots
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
                recoverInheritedMethodGroupSlots
            )
            return MemberLookup.ValidateSymbolicMethodConstraintsWithReceiver(symbolicReceiverType, closed, recovered)
        }
        let standardDelegateCheck = MakeDelegateArgumentCheck(arguments)
        let checkReturnShape = recoverBareCall || Diagnostics.IsTrackingCallResolution(ce)
        var rejectedLambdaShape = false
        let inheritedDelegateCheck = (index int32, parameter Type) -> {
            if checkReturnShape &&
                index >= 0 &&
                index < ce.Arguments.Count &&
                OverloadResolver.GetLambdaArgumentSyntax(ce.Arguments[index]) is {} literal &&
                MemberLookup.TryGetLambdaTargetFunctionType(parameter, out var target) &&
                !overloads.IsLambdaReturnShapeCompatible(literal, target, arguments[index]) {
                rejectedLambdaShape = true
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            return standardDelegateCheck?(index, parameter)
        }
        let resolution = ClrOverloadResolution.Resolve(
            candidates,
            argTypes,
            explicitTypeArgs,
            $scope.References!!.MapClrTypeToReferences,
            ComputeInterpolatedStringArgFlags(ce.Arguments, arguments.Length),
            argumentNames: if argumentNames.IsDefault {
                default(IReadOnlyList[string]?)
            } else {
                cast[IReadOnlyList[string]](argumentNames)
            },
            recoverTypeArgSymbols: recoverInheritedTypeArgs,
            // #6676: read inherited parameters through the receiver's imported
            // base so source type arguments (`Dual[A, B]`) are not erased.
            symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> MemberLookup
                .GetClrMethodParameterTypeSymbol(
                    if nonVirtualBaseTargetType == nil &&
                        method.DeclaringType?.IsInterface != true &&
                        receiver.Type.StripTopLevelReferenceNullability() is StructSymbol userReceiver &&
                        DeclarationBinderHandleQueries.GetNearestImportedBase(userReceiver) is {} importedBase {
                        importedBase
                    } else {
                        symbolicReceiverType
                    },
                    method,
                    index,
                    if method is MethodInfo info {
                        recoverInheritedTypeArgs(info, isExpanded)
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
            delegateArgumentCheck: inheritedDelegateCheck,
            methodGroupInference: MakeMethodGroupInference(arguments, GetEffectiveArgumentClrTypeForOverloadResolution),
            methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments),
            deferredInferenceArgs: BuildOpenLiteralInferenceFlags(arguments),
            explicitTypeArgIsGenuine: ClrOverloadResolution.BuildGenuineExplicitTypeArgFlags(typeArgSymbols),
            explicitTypeArgumentMismatchCheck: MakeExplicitTypeArgumentMismatchCheck(arguments, typeArgSymbols),
            openLiteralArgumentCheck: MakeOpenLiteralArgumentCheck(arguments),
            symbolicArgTypes: inheritedSymbolicArgs,
            symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                arguments,
                nativeConversions: conversions,
                receiverType: symbolicReceiverType,
                explicitMethodTypeArguments: typeArgSymbols
            ),
            anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
            preferDerivedDeclaringType: recoverBareCall,
            boundArguments: arguments,
            staticRecoveryContext: staticRecoveryContext
        )
        switch resolution.Outcome {
            case ClrOverloadResolution.ResolutionOutcome.Resolved {
                if resolution.Best is not{} best {
                    return false
                }
                if preferRecoveredInstance && best.IsStatic {
                    return false
                }
                // Issue #1260: a `base.M(...)` into an abstract BCL member has no
                // base implementation to delegate to (e.g. Stream.Read). Match C#
                // (CS0205) with a clean diagnostic instead of emitting invalid IL.
                if nonVirtualBaseCall && best.IsAbstract {
                    if reportInterfaceAbstractAsGS0340 {
                        Diagnostics.ReportBaseInterfaceCallMemberIsAbstract(
                            baseMemberLocation ?? ce.Location,
                            nonVirtualBaseTargetType?.Name ?? importedBaseClr?.Name ?? "object",
                            methodName
                        )
                    } else {
                        Diagnostics.ReportBaseClassCallAbstractMember(
                            baseMemberLocation ?? ce.Location,
                            importedBaseClr?.Name ?? "object",
                            methodName
                        )
                    }
                    result = BoundErrorExpression(nil)
                    return true
                }
                // Issue #2218 follow-up: the candidate set unioned in by
                // TryBindInheritedClrInstanceCall (issue #2210) may include a
                // `protected`/`protected internal` member reachable only via
                // `base.M(...)` (always legitimate — see nonVirtualBaseCall)
                // or the current implicit/explicit `this` (only when the
                // caller passed `allowProtectedInherited: true`). Any other
                // qualified `receiver.Method(...)` call resolving to such a
                // member is an accessibility violation: report the same GS0379
                // diagnostic G# already uses for a protected member accessed
                // from outside its declaring/derived type, instead of
                // silently binding it.
                if !(
                    allowProtectedInherited &&
                        (
                            recoverBareCall ||
                                IsCurrentThisReceiver(receiver) ||
                                IsFamilyAccessibleClrMember(best.DeclaringType ?? importedBaseClr, receiver)
                        )
                ) &&
                    !nonVirtualBaseCall &&
                    !ClrMemberVisibility.IsVisible(best, CanAccessInternalsOf(best.DeclaringType)) &&
                    ClrMemberVisibility.IsVisibleFromDerived(best, CanAccessInternalsOf(best.DeclaringType)) {
                    Diagnostics.ReportProtectedMemberInaccessible(
                        ce.Identifier.Location,
                        methodName,
                        ClrTypeDisplayName(best.DeclaringType ?? importedBaseClr)
                    )
                    result = BoundErrorExpression(nil)
                    return true
                }
                if importedBaseClr != nil &&
                    TryReportMissingAssemblyReferenceForMember(
                        ce.Location,
                        importedBaseClr,
                        methodName,
                        isStatic: best.IsStatic,
                        callArgCount: arguments.Length,
                        explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                        checkHierarchy: false,
                        maxLevel: best.DeclaringType,
                        canAccessProtectedOf: (t Type?) -> t != nil &&
                            (
                                nonVirtualBaseCall ||
                                    (
                                        allowProtectedInherited &&
                                            (
                                                IsCurrentThisReceiver(receiver) ||
                                                    IsFamilyAccessibleClrMember(t, receiver)
                                            )
                                    )
                            ),
                        includeDataMembers: true
                    ) {
                    result = BoundErrorExpression(nil)
                    return true
                }
                // Issue #1512: an instance method (incl. one inherited from an
                // imported generic base) excludes the receiver from its formal
                // parameter list, so the method-type-argument inference vector must
                // not carry the receiver as slot 0 — otherwise lambda-only-inferable
                // method type parameters never unify and erase to `<object>`.
                // Issue #3712 (instance calls): refine the pre-resolution vector
                // for method-group arguments now that the winning overload pins
                // each group's target delegate — the same refinement the
                // extension-call and direct-instance paths apply.
                let refinedInheritedSymbolicArgs = RefineSymbolicArgsForMethodGroups(
                    best,
                    arguments,
                    inheritedSymbolicArgs,
                    receiverArgCount: 0,
                    isExpanded: resolution.IsExpanded,
                    argumentNames: if argumentNames.IsDefault {
                        default(IReadOnlyList[string?]?)
                    } else {
                        cast[IReadOnlyList[string?]](argumentNames)
                    },
                    parameterMapping: resolution.ParameterMapping,
                    methodGroupSlots: out var inheritedMethodGroupArgumentSlots,
                    declaringTypeSymbol: symbolicReceiverType
                )
                // Issue #4133 (hot-core translation guard finding): see
                // MergeMethodGroupArgumentSlots's doc.
                inheritedMethodGroupArgumentSlots = MergeMethodGroupArgumentSlots(
                    arguments,
                    receiverArgCount: 0,
                    refinedInheritedSymbolicArgs.Length,
                    inheritedMethodGroupArgumentSlots
                )
                let inheritedSymbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                    best,
                    typeArgSymbols,
                    refinedInheritedSymbolicArgs,
                    resolution.IsExpanded,
                    if argumentNames.IsDefault {
                        default(IReadOnlyList[string?]?)
                    } else {
                        cast[IReadOnlyList[string?]](argumentNames)
                    },
                    inheritedMethodGroupArgumentSlots
                )
                let inheritedTypeArgSymbolsForCall = if !inheritedSymbolicTypeArgs.IsDefault {
                    inheritedSymbolicTypeArgs
                } else {
                    (
                        if typeArgSymbols.IsDefault {
                            default(ImmutableArray[TypeSymbol?])
                        } else {
                            ImmutableArray.CreateRange[TypeSymbol?](typeArgSymbols)
                        }
                    )
                }
                let returnType = ResolveImportedGenericReturnType(best, typeArgSymbols) ??
                    MemberLookup.ResolveCallReturnTypeFromSymbolicTypeArgs(
                        best,
                        inheritedSymbolicTypeArgs,
                        symbolicReceiverType
                    ) ??
                    MemberLookup.GetClrReceiverProjectedReturnTypeSymbol(symbolicReceiverType, best) ??
                    MapClrMethodReturnType(best)
                let inheritedParameters = best.GetParameters()
                let inheritedMapping = resolution.ParameterMapping
                let inheritedDownstreamMapping = if resolution.IsExpanded {
                    default(ImmutableArray[int32])
                } else {
                    inheritedMapping
                }
                var selectedArguments = arguments
                if recoverBareCall {
                    let selected = RebindInlineOutVarArguments(
                        ce,
                        arguments,
                        best,
                        inheritedMapping,
                        symbolicReceiverType,
                        typeArgSymbols,
                        inheritedTypeArgSymbolsForCall
                    ).ToBuilder()
                    for index in deferredLambdas {
                        let slot = if inheritedMapping.IsDefault { index } else { inheritedMapping[index] }
                        if arguments[index].Syntax is not LambdaExpressionSyntax lambda {
                            return false
                        }
                        var target = MemberLookup.GetClrMethodParameterTypeSymbol(
                            symbolicReceiverType,
                            best,
                            slot,
                            inheritedTypeArgSymbolsForCall
                        )
                        if resolution.IsExpanded && slot == inheritedParameters.Length - 1 {
                            target = VariadicCarriers.GetElementType(target)
                        }
                        if target == nil || !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target, out _) {
                            return false
                        }
                        selected[index] = BindExpression(lambda, target)
                    }
                    selectedArguments = selected.ToImmutable()
                }
                // Issue #1638: shared CLR call-argument-construction pipeline
                // (interpolation rebind → handler args → delegate rebind →
                // parameter conversions). Previously this inherited-instance
                // path skipped straight to handler args, so an interpolated
                // string argument targeting an IFormattable/FormattableString
                // parameter of an inherited (base-class) member was never
                // re-lowered to FormattableStringFactory.Create(...).
                var inheritedConvertedArgs ImmutableArray[BoundExpression]
                var inheritedHandlerPrelude ImmutableArray[BoundStatement]
                var inheritedUpdatedReceiver BoundExpression?
                var inheritedArguments ImmutableArray[BoundExpression]
                {
                    let inheritedCandidates = List[MethodBase](candidates.Count)
                    for candidate in candidates {
                        inheritedCandidates.Add(candidate)
                    }
                    using let _ = Diagnostics.PushCallDiagnosticContext(
                        DiagnosticBag.CallDiagnosticContext(
                            callText: ce.Location.Text,
                            callSpan: ce.Location.Span,
                            calleeName: methodName,
                            calleeMethod: best,
                            methodCandidates: inheritedCandidates,
                            receiverMemberNode: ce,
                            receiverSyntax: receiver.Syntax,
                            receiverType: receiver.Type,
                            symbolicDeclaringType: symbolicReceiverType,
                            symbolicMethodTypeArguments: inheritedTypeArgSymbolsForCall
                        )
                    )
                    inheritedConvertedArgs = BuildResolvedClrCallArguments(
                        selectedArguments,
                        ce.Arguments,
                        inheritedParameters,
                        inheritedMapping,
                        if best.IsStatic { nil } else { receiver },
                        ce.Location,
                        ce,
                        ClrCallDelegateRebindMode.Full,
                        out inheritedHandlerPrelude,
                        out inheritedUpdatedReceiver,
                        method: best,
                        symbolicMethodTypeArgs: inheritedTypeArgSymbolsForCall,
                        receiverType: symbolicReceiverType,
                        isExpanded: resolution.IsExpanded
                    )
                    inheritedArguments = OverloadResolver.BuildOrderedCallArguments(
                        inheritedConvertedArgs,
                        inheritedDownstreamMapping,
                        inheritedParameters,
                        method: best,
                        receiverType: symbolicReceiverType,
                        symbolicMethodTypeArgs: inheritedTypeArgSymbolsForCall,
                        callerInfo: CallerInfo.ForClrCall(
                            ce.Location,
                            getCurrentFunction(),
                            inheritedParameters,
                            ce.Arguments,
                            inheritedDownstreamMapping
                        )
                    )
                }
                let refKinds = ComputeArgumentRefKinds(inheritedParameters)
                overloads.ValidateRefArguments(
                    inheritedArguments,
                    refKinds,
                    methodName,
                    ce.Location,
                    inheritedParameters
                )
                let inheritedCallReceiver = inheritedUpdatedReceiver ?? receiver
                if !best.IsStatic && TryReportByRefLikeInheritedCall(inheritedCallReceiver, best, ce.Location) {
                    result = BoundErrorExpression(nil)
                    return true
                }
                let effectiveSyntax SyntaxNode = callSyntax ?? ce
                if best.IsStatic {
                    let declaring = best.DeclaringType ?? importedBaseClr ?? typeof(object)
                    let symbolicOwner = if declaring.IsGenericType &&
                        symbolicReceiverType is StructSymbol source &&
                        DeclarationBinderHandleQueries.GetNearestImportedBase(source) is {} importedBase &&
                        TypeSymbol.RequiresSymbolicProjection(importedBase) {
                        MemberLookup.GetClrMemberDeclaringTypeSymbol(importedBase, best)
                    } else {
                        default(TypeSymbol?)
                    }
                    let function = ImportedFunctionSymbol(
                        methodName,
                        $scope.CreateImportedClassSymbol(declaring, nil),
                        best,
                        ce,
                        returnType
                    )
                    let staticCall = ConversionClassifier.AutoDereferenceRefReturn(
                        BoundImportedCallExpression(
                            effectiveSyntax,
                            function,
                            inheritedArguments,
                            refKinds,
                            inheritedTypeArgSymbolsForCall,
                            symbolicOwner
                        )
                    )
                    result = WrapWithHandlerPrelude(
                        CompleteImportedSuspendingCall(staticCall, best, ce.Location),
                        inheritedHandlerPrelude,
                        effectiveSyntax
                    )
                    return true
                }
                var inheritedCall = ConversionClassifier.AutoDereferenceRefReturn(
                    BoundImportedInstanceCallExpression(
                        effectiveSyntax,
                        inheritedCallReceiver,
                        best,
                        returnType,
                        inheritedArguments,
                        refKinds,
                        inheritedTypeArgSymbolsForCall,
                        isNonVirtualBaseCall: nonVirtualBaseCall
                    ){NonVirtualBaseTargetType = nonVirtualBaseTargetType}
                )
                // Issue #4392: a suspending method of an imported base, reached
                // through `base.M()` or unqualified, is completed like any other
                // imported suspending call (ADR-0174 D4).
                inheritedCall = CompleteImportedSuspendingCall(inheritedCall, best, ce.Location)
                result = WrapWithHandlerPrelude(inheritedCall, inheritedHandlerPrelude, effectiveSyntax)
                return true
            }
            case ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                Diagnostics.ReportAmbiguousOverload(
                    ce.Location,
                    methodName,
                    resolution.Ambiguous.Length,
                    resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
                )
                result = BoundErrorExpression(nil){IsRecoveredCallAmbiguity = recoverBareCall}
                return true
            }
            default {
                if recoverBareCall {
                    return false
                }
                if rejectedLambdaShape {
                    Diagnostics.ReportInapplicableCall(
                        ce,
                        () -> Diagnostics.ReportNoApplicableOverload(ce.Identifier.Location, methodName)
                    )
                    result = BoundErrorExpression(ce)
                    return true
                }
                if resolution.MissingAssemblyReference is {} inheritedMissingRef {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        inheritedMissingRef.TypeName,
                        inheritedMissingRef.AssemblyName
                    )
                    result = BoundErrorExpression(nil)
                    return true
                }
                if resolution.MissingConstraintMethod != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                        resolution.MissingConstraintMethod,
                        $scope.References,
                        out var inheritedMissingConstraint
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        inheritedMissingConstraint.TypeName,
                        inheritedMissingConstraint.AssemblyName
                    )
                    result = BoundErrorExpression(nil)
                    return true
                }
                if resolution.MissingArgumentHierarchyType != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                        resolution.MissingArgumentHierarchyType,
                        $scope.References,
                        out var inheritedMissingArgHierarchy
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        inheritedMissingArgHierarchy.TypeName,
                        inheritedMissingArgHierarchy.AssemblyName
                    )
                    result = BoundErrorExpression(nil)
                    return true
                }
                if importedBaseClr != nil &&
                    TryReportMissingAssemblyReferenceForMember(
                        ce.Location,
                        importedBaseClr,
                        methodName,
                        isStatic: false,
                        callArgCount: arguments.Length,
                        explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                        canAccessProtectedOf: (t Type?) -> t != nil &&
                            (
                                nonVirtualBaseCall ||
                                    (
                                        allowProtectedInherited &&
                                            (
                                                IsCurrentThisReceiver(receiver) ||
                                                    IsFamilyAccessibleClrMember(t, receiver)
                                            )
                                    )
                            ),
                        includeDataMembers: true
                    ) {
                    result = BoundErrorExpression(nil)
                    return true
                }
                // Issue #343: if the failure is plausibly due to an unknown
                // named-argument target, surface that as the diagnostic.
                if importedBaseClr != nil &&
                    !argumentNames.IsDefault &&
                    overloads.TryReportUnknownNamedArgumentForClr(
                        importedBaseClr,
                        methodName,
                        BindingFlags.Instance | BindingFlags.Public,
                        ce,
                        argumentNames
                    ) {
                    result = BoundErrorExpression(nil)
                    return true
                }
                return false
            }
        }
    }

    /// ADR-0059 / issue #255: lowers a `delegateValue.Invoke(args)`
    /// call against a value of (cref:DelegateTypeSymbol) into a
    /// (cref:BoundIndirectCallExpression) whose function shape is the
    /// delegate's equivalent (cref:FunctionTypeSymbol). The emitter
    /// recognises a DelegateTypeSymbol target and routes the call through
    /// the delegate's runtime-implemented Invoke MethodDef.
    private func BindNamedDelegateInvokeCall(
        receiver BoundExpression,
        delegateSym DelegateTypeSymbol,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax
    ) BoundExpression {
        // A delegate's Invoke has no type parameters (#6186). The member-call binder has already
        // bound the type arguments.
        if ce.TypeArgumentList is {} unexpectedTypeArguments {
            overloads.ReportTypeArgumentsOnNonGenericFunction(
                unexpectedTypeArguments,
                "Invoke",
                typeArgumentsBound: true
            )
            return BoundErrorExpression(nil)
        }
        if !overloads.TryBindNamedDelegateArguments(
            delegateSym.Name,
            delegateSym,
            ce,
            arguments,
            out var convertedArgs,
            out var argumentRefKinds,
            StatementBinder.GetCallableParameterNames(receiver),
            StatementBinder.GetLocalFunctionCallerInfo(receiver)
        ) {
            return BoundErrorExpression(nil)
        }
        return BoundIndirectCallExpression(
            ce,
            receiver,
            delegateSym.EquivalentFunctionType,
            convertedArgs,
            argumentRefKinds
        )
    }

    /// Issue #294: resolves a call written with instance ("receiver") syntax
    /// against an imported CLR static method marked with
    /// `[System.Runtime.CompilerServices.ExtensionAttribute]` whose first
    /// parameter is compatible with the receiver's type. This makes BCL/library
    /// extension methods (LINQ `Where`/`Select`/`ToList`, the
    /// ASP.NET Core minimal-API/middleware surface, etc.) callable as
    /// `receiver.Method(args)` rather than only statically as
    /// `DeclaringClass.Method(receiver, args)`.
    /// @param receiver The bound receiver expression.
    /// @param methodName The method name at the call site.
    /// @param arguments The bound user arguments (excluding the receiver).
    /// @param ce The originating call expression.
    /// @param result The bound call when resolution succeeds (or a bound error on ambiguity).
    /// @param explicitTypeArgs Issue #311: resolved explicit type arguments from a `[T1, T2]` list, or
    /// `null` for inference.
    /// @param typeArgSymbols Issue #320: explicit type-argument symbols in source order (carrying
    /// user-defined types), or default.
    /// @param argumentNames Issue #343: per-source-argument names parallel to [`arguments`](paramref)
    /// (entries are `null` for positional); default when the call is purely positional.
    /// @returns True when an imported extension method was matched (success or ambiguity); false to let the
    /// caller report GS0159.
    private func TryBindImportedExtensionCall(
        receiver BoundExpression,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?,
        explicitTypeArgs []?Type = nil,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        argumentNames ImmutableArray[string] = default(ImmutableArray[string]),
        deferUnsafeSpanReceiver bool = false
    ) bool {
        result = nil
        if arguments.Any((argument BoundExpression) -> argument is BoundErrorExpression{InvalidLambdaReturns: true}) &&
            argumentNames.IsDefault &&
            CollectApplicableExtensionTypeArgumentCandidates(receiver.Type, methodName, explicitTypeArgs).Any(
                (candidate MethodInfo) -> TryMatchClrCandidateArity(
                    candidate,
                    arguments.Length + 1,
                    argumentNames,
                    false,
                    out _,
                    out _,
                    out _
                )
            ) {
            result = BoundErrorExpression(ce)
            return true
        }
        var receiverClrType Type? = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
            receiver.Type,
            $scope.References,
            allowSymbolicErasure: true
        )
        if receiverClrType == nil {
            // Issue #833: a slice/sequence of an open method type parameter
            // (e.g. `[]T{}.ToArray()` inside `func F[T]()`) has no CLR
            // backing on the receiver. Project it to an erased shape so
            // overload resolution can run; symbolic recovery happens via
            // BuildSymbolicMethodTypeArgs + ResolveCallReturnTypeFromSymbolicTypeArgs.
            if !MemberLookup.TryProjectErasedClrType(receiver.Type, $scope.References, out receiverClrType) {
                return false
            }
        }
        // Issue #2523: a symbolic imported generic return keeps an erased CLR
        // probe shape for binding (for example,
        // IChain<object, object>) even when every symbolic argument now has a
        // concrete CLR type. Reify that shape before extension-method generic
        // inference so the receiver contributes its real base/interface
        // substitutions (IQuery<TEntity>) rather than conflicting `object`
        // evidence. Reification already preserves real Nullable<T> value
        // arguments and erases only reference nullability, matching CLR type
        // identity; it safely falls back to the cached probe shape for
        // same-compilation/open arguments that cannot yet be closed.
        if receiver.Type is ImportedTypeSymbol symbolicImportedReceiver &&
            symbolicImportedReceiver.OpenDefinition != nil &&
            !symbolicImportedReceiver.TypeArguments.IsDefaultOrEmpty {
            let reifiedReceiver Type? = symbolicImportedReceiver.ReifyClosedClrType()
            if reifiedReceiver != nil && !reifiedReceiver.ContainsGenericParameters {
                receiverClrType = reifiedReceiver
            }
        }
        // Issue #1423: a user class that implements a generic collection
        // interface (e.g. `class EntryList : IReadOnlyCollection[Entry]`, which
        // extends `IEnumerable[Entry]`) erases to `System.Object` via
        // TryProjectErasedClrType (it has no imported base class), so an
        // extension method whose `this` self-parameter is `IEnumerable<TSource>`
        // (LINQ Where/Select/OrderBy/…) cannot match the receiver and TSource
        // cannot be inferred. Project the receiver to the most-derived
        // implemented CLR interface instead so overload resolution sees the
        // collection element type; the bound receiver expression is unchanged.
        if receiver.Type is StructSymbol{IsClass: true} userReceiverClass &&
            (receiverClrType == nil || receiverClrType.IsSameAs(typeof(object))) &&
            TryProjectUserClassReceiverInterface(userReceiverClass, out var receiverIface, $scope.References) {
            receiverClrType = receiverIface
        }
        // Issue #6743: a value-typed nullable receiver is `Nullable<T>`, as in C#.
        // `NullableTypeSymbol.ClrType` is the underlying type, which would make an
        // extension over `T` applicable through an unwrap that throws on nil
        // (C# reports CS1929). `Nullable<T>` still reaches `this T?` (#3673),
        // `object` and interfaces by boxing, and an unconstrained `this T`.
        if receiver.Type.IsStatedNullable &&
            NullableLifting.GetEffectiveClrType(receiver.Type) is {} liftedReceiverClrType &&
            !ClrTypeUtilities.AreSame(liftedReceiverClrType, receiverClrType) {
            receiverClrType = liftedReceiverClrType
        }
        // Build the argument-type vector as the extension method sees it: the
        // receiver becomes the first ("this") parameter, followed by the user
        // arguments. Every argument must carry a concrete CLR type so overload
        // resolution (including generic inference) can run.
        let argTypes = [arguments.Length + 1]Type?
        let CheckUserClassInterface = func(source Type, target Type) bool {
            return IsUserClassAssignableToInterfaceFromArgs(arguments, argTypes, source, target, argumentOffset: 1)
        }
        if CallCandidateRecorder.enabled.Value {
            CallCandidateRecorder.RecordExtensionMethods(
                this.memberLookup.CollectImportedExtensionMethods(methodName),
                receiver.Type
            )
        }
        let deferredInferenceArgs = [arguments.Length + 1]bool
        argTypes[0] = receiverClrType
        var hasUserClassArg = false
        for var i = 0; i < arguments.Length; i++ {
            // Issue #530: use GetEffectiveArgumentClrType (see instance method path).
            // Issue #533: allow null (nil literal) through.
            // Issue #658: use overload-resolution variant for user classes.
            var t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                if IsDeferredBranchyClrArgumentPlaceholder(arguments[i]) {
                    argTypes[i + 1] = ClrOverloadResolution.DeferredBranchyArgumentType
                    continue
                }
                // Issue #2347: a bare method group passed as a generic
                // extension-method argument (e.g. `key.All(Char.IsAsciiHexDigit)`)
                // has no fixed CLR type until the extension candidate's target
                // delegate parameter is known — defer it exactly like an
                // untyped lambda (leave the argTypes slot null so generic
                // inference/applicability resolve TSource from the receiver
                // and the other arguments) instead of failing the whole
                // extension-call candidate. It is resolved against the
                // winning candidate's (possibly generic-inferred) parameter
                // type afterwards by BindClrParameterConversions.
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    // Issue #833: argument may carry an open TP (e.g. `T`,
                    // `[]T`). Project to an erased shape so resolution can run.
                    if !MemberLookup.TryProjectErasedClrType(arguments[i].Type, out t) {
                        return false
                    }
                }
            }
            if (arguments[i].Type is StructSymbol and {IsClass: true}) {
                hasUserClassArg = true
            }
            // A same-compilation lambda parameter may erase to its imported
            // base while its inherited-interface receiver erases to object.
            // Keep that CLR shape for applicability, but infer from the
            // receiver's symbolic hierarchy instead of conflicting erasures.
            if receiver.Type is ImportedTypeSymbol &&
                arguments[i].Type is FunctionTypeSymbol functionType &&
                functionType.ParameterTypes.Any(TypeSymbol.RequiresSymbolicProjection) {
                deferredInferenceArgs[i + 1] = true
            }
            argTypes[i + 1] = t
        }
        // Issue #343: extension methods are dispatched as `Class.Method(receiver, userArgs...)`,
        // so prepend a null slot to user-supplied argument names so positions
        // align with the method's parameter list (where index 0 is `this`).
        var extensionArgumentNames IReadOnlyList[string]? = nil
        if !argumentNames.IsDefault {
            let withReceiver = [arguments.Length + 1]string
            for var i = 0; i < arguments.Length; i++ {
                withReceiver[i + 1] = argumentNames[i]
            }
            extensionArgumentNames = withReceiver
        }
        let extensionSymbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
            receiver.Type,
            ImmutableArray.CreateRange(
                arguments.Select(
                    (argument BoundExpression) -> if argument is BoundMethodGroupExpression userGroup &&
                        TryGetSymbolicUserMethodGroupType(userGroup, out var symbolicGroupType) {
                        cast[TypeSymbol](
                            Invariant.Required(
                                symbolicGroupType,
                                "a symbolic method-group type was resolved",
                                expression: "symbolicGroupType"
                            )
                        )
                    } else {
                        argument.Type
                    }
                )
            )
        )
        let candidates = MemberLookup
            .ExcludeErasureOnlyEnumCandidates(
                this.memberLookup.CollectImportedExtensionMethods(methodName),
                extensionSymbolicArgs,
                extensionArgumentNames
            )
            .ToList()
        if candidates.Count == 0 {
            if TryReportMissingUnavailableExtensionBlockMember(
                ce.Location,
                receiverClrType,
                receiver.Type,
                methodName,
                isStatic: false,
                isProperty: false,
                callArgCount: arguments.Length,
                explicitTypeArgCount: explicitTypeArgs?.Length ?? 0
            ) {
                result = BoundErrorExpression(ce)
                return true
            }
            return false
        }
        var hasDeferredInferenceArgument = false
        for deferred in deferredInferenceArgs {
            hasDeferredInferenceArgument |= deferred
        }
        if hasDeferredInferenceArgument && (receiverClrType != nil && receiverClrType.IsGenericType == true) {
            let receiverDefinition = receiverClrType.GetGenericTypeDefinition()
            var candidateMatchesReceiver = false
            for candidate in candidates {
                let candidateParameters = candidate.GetParameters()
                if candidateParameters.Length == 0 || !candidateParameters[0].ParameterType.IsGenericType {
                    continue
                }
                if ClrTypeUtilities.AreSame(
                    receiverDefinition,
                    candidateParameters[0].ParameterType.GetGenericTypeDefinition()
                ) {
                    candidateMatchesReceiver = true
                    break
                }
            }
            if candidateMatchesReceiver {
                Array.Clear(deferredInferenceArgs)
            }
        }
        for var i = 0; i < arguments.Length; i++ {
            if TypeSymbol.ContainsNullLiteralType(arguments[i].Type) {
                deferredInferenceArgs[i + 1] = true
            }
        }
        // Issue #2523: when a symbolic imported receiver's own reconstructed
        // CLR type is still unavailable, project it onto a candidate's declared
        // generic receiver interface/base. This gives generic inference the
        // subset of source arguments that the extension actually consumes
        // (for example IIncludableQueryable<TEntity, TProperty?> ->
        // IQueryable<TEntity>) without letting unrelated nullable or invariant
        // source slots collapse that receiver to object.
        if receiver.Type is ImportedTypeSymbol symbolicReceiver {
            for candidate in candidates {
                let candidateParameters = candidate.GetParameters()
                if candidateParameters.Length == 0 {
                    continue
                }
                let candidateReceiver = candidateParameters[0].ParameterType
                if !candidateReceiver.IsGenericType {
                    continue
                }
                let candidateReceiverOpen = if candidateReceiver.IsGenericTypeDefinition {
                    candidateReceiver
                } else {
                    candidateReceiver.GetGenericTypeDefinition()
                }
                if MemberLookup.TryProjectConstructedHierarchyClrType(
                    symbolicReceiver,
                    candidateReceiverOpen,
                    out var projectedReceiver
                ) {
                    receiverClrType = projectedReceiver
                    argTypes[0] = projectedReceiver
                    break
                }
            }
        }
        // ClrOverloadResolution.Resolve infers type arguments for open generic
        // method definitions (e.g. Where<TSource>(IEnumerable<TSource>,
        // Func<TSource,bool>)) from the receiver and argument types. Issue #311:
        // when the call site supplied explicit type arguments (e.g.
        // services.AddSingleton[IService, Service]()), those are used to close
        // the generic method instead of inference.
        // Issue #658 / #1634: supplementary interface check for user-class args,
        // threaded as a call-local parameter into Resolve instead of a shared
        // static so nested/concurrent binds can't clobber it.
        var supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
        if hasUserClassArg {
            supplementaryInterfaceCheck = CheckUserClassInterface
        }
        let argumentStructuralProjectionCheck = MakeStructuralProjectionArgumentCheck(
            arguments,
            argumentOffset: 1,
            nativeConversions: conversions
        )
        let ExtensionStructuralProjectionCheck = func(index int32, target Type) bool {
            return if index == 0 {
                ClrTypeUtilities.IsAssignableByName(target, argTypes[0]) ||
                    Conversion
                        .ClassifyNonStructural(
                            receiver.Type,
                            TypeSymbol.FromClrTypeWithoutNullability(target, NullabilityFreeReason.IdentityComparison)
                        )
                        .IsImplicit
            } else {
                argumentStructuralProjectionCheck?(index, target) == true
            }
        }
        // Issue #3989: the same offset-by-one shape for the subtractive check.
        // Slot 0 is the `this` receiver, whose real type is `receiver.Type`.
        let argumentErasedMismatchCheck = MakeErasedArgumentMismatchCheck(arguments, argumentOffset: 1)
        let ExtensionErasedMismatchCheck = func(index int32, target Type) bool {
            return if index == 0 {
                IsErasedReceiverApplicabilityMismatch(receiver.Type, target)
            } else {
                argumentErasedMismatchCheck?(index, target) == true
            }
        }
        // Issue #1311: imported extension calls dispatch as
        // `Class.Method(this receiver, args…)`, so argTypes slot 0 is the
        // receiver and user argument `i` lives at slot `i + 1`.
        // Issue #1812: mirror the flag every other CLR-call path already passes
        // — an interpolated-string argument to an extension method's
        // IFormattable/FormattableString (or handler) parameter must resolve
        // consistently with the instance/inherited/static/ctor paths. Offset by
        // 1 (receiverArgCount) since slot 0 here is the receiver, not a
        // user-supplied argument.
        let recoverExtensionTypeArgs(MethodInfo, bool) -> ImmutableArray[TypeSymbol?] = (
            closed MethodInfo,
            isExpanded bool
        ) -> {
            let refinedArgs = RefineSymbolicArgsForMethodGroups(
                closed,
                arguments,
                extensionSymbolicArgs,
                receiverArgCount: 1,
                isExpanded: isExpanded,
                argumentNames: extensionArgumentNames,
                parameterMapping: default(ImmutableArray[int32]),
                methodGroupSlots: out var recoverExtensionMethodGroupSlots
            )
            // Issue #4133 (hot-core translation guard finding): see
            // MergeMethodGroupArgumentSlots's doc.
            recoverExtensionMethodGroupSlots = MergeMethodGroupArgumentSlots(
                arguments,
                receiverArgCount: 1,
                refinedArgs.Length,
                recoverExtensionMethodGroupSlots
            )
            return MemberLookup.BuildSymbolicMethodTypeArgs(
                closed,
                typeArgSymbols,
                refinedArgs,
                isExpanded,
                extensionArgumentNames,
                recoverExtensionMethodGroupSlots
            )
        }
        let functionLiteralArgumentCheck(int32) -> bool = (argumentIndex int32) -> argumentIndex > 0 &&
            argumentIndex - 1 < arguments.Length &&
            arguments[argumentIndex - 1] is BoundFunctionLiteralExpression
        let ResolveExtensionCandidates = func() ClrOverloadResolution.Result[MethodInfo] {
            return ClrOverloadResolution.Resolve(
                candidates,
                argTypes,
                explicitTypeArgs,
                $scope.References!!.MapClrTypeToReferences,
                ComputeInterpolatedStringArgFlags(ce.Arguments, argTypes.Length, receiverArgCount: 1),
                argumentNames: extensionArgumentNames,
                recoverTypeArgSymbols: recoverExtensionTypeArgs,
                supplementaryInterfaceCheck: supplementaryInterfaceCheck,
                constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(arguments, argumentOffset: 1),
                structuralProjectionArgumentCheck: ExtensionStructuralProjectionCheck,
                erasedArgumentMismatchCheck: ExtensionErasedMismatchCheck,
                delegateArgumentCheck: MakeDelegateArgumentCheck(arguments, receiver: receiver),
                methodGroupInference: MakeMethodGroupInference(
                    arguments,
                    GetEffectiveArgumentClrTypeForOverloadResolution,
                    argumentOffset: 1
                ),
                methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments, argumentOffset: 1),
                deferredInferenceArgs: deferredInferenceArgs,
                functionLiteralArgumentCheck: functionLiteralArgumentCheck,
                explicitTypeArgIsGenuine: ClrOverloadResolution.BuildGenuineExplicitTypeArgFlags(typeArgSymbols),
                explicitTypeArgumentMismatchCheck: MakeExplicitTypeArgumentMismatchCheck(
                    arguments,
                    typeArgSymbols,
                    argumentOffset: 1
                ),
                openLiteralArgumentCheck: MakeOpenLiteralArgumentCheck(arguments, argumentOffset: 1),
                symbolicArgTypes: extensionSymbolicArgs,
                symbolicArgumentConversionClassifier: MakeExtensionReceiverAndArgumentClassifier(
                    receiver,
                    receiver.Type,
                    arguments,
                    argumentOffset: 1,
                    explicitMethodTypeArguments: typeArgSymbols
                ),
                anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments, receiver: receiver),
                boundArguments: arguments,
                boundArgumentOffset: 1
            )
        }
        let resolution = ResolveExtensionCandidates()
        switch resolution.Outcome {
            case ClrOverloadResolution.ResolutionOutcome.Resolved { }
            case ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                Diagnostics.ReportAmbiguousOverload(
                    ce.Location,
                    methodName,
                    resolution.Ambiguous.Length,
                    resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
                )
                result = BoundErrorExpression(nil)
                return true
            }
            default {
                if resolution.MissingAssemblyReference is {} missingExtRef {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        missingExtRef.TypeName,
                        missingExtRef.AssemblyName
                    )
                    result = BoundErrorExpression(ce)
                    return true
                }
                if resolution.MissingConstraintMethod != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                        resolution.MissingConstraintMethod,
                        $scope.References,
                        out var extConstraintMissing
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        extConstraintMissing.TypeName,
                        extConstraintMissing.AssemblyName
                    )
                    result = BoundErrorExpression(ce)
                    return true
                }
                if resolution.MissingArgumentHierarchyType != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                        resolution.MissingArgumentHierarchyType,
                        $scope.References,
                        out var extArgMissing
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        ce.Location,
                        extArgMissing.TypeName,
                        extArgMissing.AssemblyName
                    )
                    result = BoundErrorExpression(ce)
                    return true
                }
                if resolution.DefaultConstructorConstraintFailure != nil {
                    pendingDefaultConstructorFailures.TryAdd(ce, resolution.DefaultConstructorConstraintFailure)
                }
                return false
            }
        }
        if resolution.Best is not{} best {
            return false
        }
        if this.memberLookup.TryFindMissingImportedExtensionMethod(
            receiverClrType,
            methodName,
            arguments.Length,
            explicitTypeArgs?.Length ?? 0,
            out var missingExtOverload
        ) {
            Diagnostics.ReportMissingAssemblyReference(
                ce.Location,
                missingExtOverload.TypeName,
                missingExtOverload.AssemblyName
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if TryReportMissingUnavailableExtensionBlockMember(
            ce.Location,
            receiverClrType,
            receiver.Type,
            methodName,
            isStatic: false,
            isProperty: false,
            callArgCount: arguments.Length,
            explicitTypeArgCount: explicitTypeArgs?.Length ?? 0
        ) {
            result = BoundErrorExpression(ce)
            return true
        }
        let declaringType Type? = best.DeclaringType
        if declaringType == nil {
            return false
        }
        let importedClass = $scope.CreateImportedClassSymbol(declaringType, ce)
        // Issue #833: for an extension call the symbolic-argument vector
        // includes the receiver as slot 0 to mirror the static-dispatch
        // shape (`Class.Method(this receiver, args…)`). The inferred
        // method-type-args may then surface a symbolic return like
        // `[]T` from `[]T{}.ToArray()` instead of the erased
        // `object[]`.
        // Issue #3712: an OVERLOADED user method group has no natural type, so
        // the pre-resolution symbolic vector above kept the argument's erased
        // shape. Now that `best` is known its delegate parameter pins the
        // group's arity — refine the vector so the symbolic type arguments
        // (and therefore the emitted generic instantiation) recover the
        // same-compilation return type instead of its `object` erasure.
        let refinedExtensionSymbolicArgs = RefineSymbolicArgsForMethodGroups(
            best,
            arguments,
            extensionSymbolicArgs,
            receiverArgCount: 1,
            isExpanded: resolution.IsExpanded,
            argumentNames: extensionArgumentNames,
            parameterMapping: resolution.ParameterMapping,
            methodGroupSlots: out var extensionMethodGroupArgumentSlots
        )
        // Issue #4133 (hot-core translation guard finding): see
        // MergeMethodGroupArgumentSlots's doc — a method group that already
        // had a single, unambiguous candidate was substituted with its
        // natural FunctionTypeSymbol back when `extensionSymbolicArgs` was
        // first built above, before `best` was known, so
        // RefineSymbolicArgsForMethodGroups's own tracking alone missed it.
        extensionMethodGroupArgumentSlots = MergeMethodGroupArgumentSlots(
            arguments,
            receiverArgCount: 1,
            refinedExtensionSymbolicArgs.Length,
            extensionMethodGroupArgumentSlots
        )
        let extensionSymbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
            best,
            typeArgSymbols,
            refinedExtensionSymbolicArgs,
            resolution.IsExpanded,
            extensionArgumentNames,
            extensionMethodGroupArgumentSlots
        )
        let extensionTypeArgSymbolsForCall = if !extensionSymbolicTypeArgs.IsDefault {
            extensionSymbolicTypeArgs
        } else {
            (
                if typeArgSymbols.IsDefault {
                    default(ImmutableArray[TypeSymbol?])
                } else {
                    ImmutableArray.CreateRange[TypeSymbol?](typeArgSymbols)
                }
            )
        }
        // Issue #7475: refuse a receiver that matched the generic `this` parameter only by erasure.
        if FindErasedGenericReceiverMismatch(
            receiver.Type,
            best,
            extensionTypeArgSymbolsForCall,
            hasExplicitTypeArgs: explicitTypeArgs != nil
        ) is {} realReceiverType {
            // Report directly: the refusal must not depend on what a conversion binder accepts.
            if Conversion.ClassifyNonStructural(receiver.Type, realReceiverType).Exists {
                Diagnostics.ReportCannotConvertImplicitly(ce.Location, receiver.Type, realReceiverType)
            } else {
                Diagnostics.ReportCannotConvert(ce.Location, receiver.Type, realReceiverType)
            }
            result = BoundErrorExpression(ce)
            return true
        }
        if deferUnsafeSpanReceiver &&
            VariadicCarriers.GetImplicitArraySpanOperand(
                receiver.Type,
                MemberLookup.GetClrMethodParameterTypeSymbol(receiver.Type, best, 0, extensionTypeArgSymbolsForCall)
            ) != nil {
            return false
        }
        let returnOverride = ResolveImportedGenericReturnType(best, typeArgSymbols) ??
            MemberLookup.ResolveCallReturnTypeFromSymbolicTypeArgs(best, extensionSymbolicTypeArgs, receiver.Type)
        let function = ImportedFunctionSymbol(methodName, importedClass, best, ce, returnOverride)
        let allArguments = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length + 1)
        allArguments.Add(receiver)
        allArguments.AddRange(arguments)
        var bound = allArguments.MoveToImmutable()
        let parameters = best.GetParameters()
        let downstreamMapping = if resolution.IsExpanded {
            default(ImmutableArray[int32])
        } else {
            resolution.ParameterMapping
        }
        // Issue #1638: shared CLR call-argument-construction pipeline
        // (interpolation rebind → handler args → delegate rebind →
        // parameter conversions). The receiver occupies bound[0] /
        // parameters[0] (receiverArgCount: 1), so both the interpolation
        // rebind and handler-args steps must skip that synthesised slot
        // (it has no source syntax and, per the extension-call ADR, no
        // separate BoundExpression that needs updating outside `bound`).
        //
        // Issue #1150: generic extension methods keep ONLY numeric-return
        // widening: full rebinding could erase a LINQ delegate to
        // `Func<object,object>` while the call is re-closed over symbolic type
        // arguments (#1334). Non-generic extensions have no such re-closing
        // hazard and use full rebinding so nested named-delegate slots retain
        // their exact CLR ABI (#2672).
        //
        // Issue #506 follow-up: still routes through BindClrParameterConversions
        // so value-type → object boxing fires for fixed-arity imported
        // extension calls too.
        let extensionDelegateRebindMode = if best.IsGenericMethod {
            ClrCallDelegateRebindMode.NumericWideningOnly
        } else {
            ClrCallDelegateRebindMode.Full
        }
        var extensionHandlerPrelude ImmutableArray[BoundStatement]
        var extensionUpdatedReceiver BoundExpression?
        {
            let extensionCandidates = List[MethodBase](candidates.Count)
            for candidate in candidates {
                extensionCandidates.Add(candidate)
            }
            let extensionDeclaringType TypeSymbol? = if best.DeclaringType != nil {
                TypeSymbol.FromClrTypeWithoutNullability(best.DeclaringType, NullabilityFreeReason.TypeStructure)
            } else {
                default(TypeSymbol?)
            }
            using let _ = Diagnostics.PushCallDiagnosticContext(
                DiagnosticBag.CallDiagnosticContext(
                    callText: ce.Location.Text,
                    callSpan: ce.Location.Span,
                    calleeName: methodName,
                    calleeMethod: best,
                    methodCandidates: extensionCandidates,
                    receiverMemberNode: ce,
                    receiverSyntax: receiver.Syntax,
                    receiverType: receiver.Type,
                    symbolicDeclaringType: extensionDeclaringType,
                    symbolicMethodTypeArguments: extensionTypeArgSymbolsForCall
                )
            )
            bound = BuildResolvedClrCallArguments(
                bound,
                ce.Arguments,
                parameters,
                resolution.ParameterMapping,
                receiver,
                ce.Location,
                ce,
                extensionDelegateRebindMode,
                out extensionHandlerPrelude,
                out extensionUpdatedReceiver,
                method: best,
                symbolicMethodTypeArgs: extensionTypeArgSymbolsForCall,
                receiverType: receiver.Type,
                receiverArgCount: 1,
                isExpanded: resolution.IsExpanded
            )
            if extensionUpdatedReceiver != nil && extensionUpdatedReceiver != receiver {
                bound = bound.SetItem(0, extensionUpdatedReceiver)
            }
            // Issue #327 / #343: re-order arguments into parameter positions when
            // named arguments were used; otherwise fall through to the existing
            // trailing-optional fill.
            bound = OverloadResolver.BuildOrderedCallArguments(
                bound,
                downstreamMapping,
                parameters,
                method: best,
                receiverType: receiver.Type,
                symbolicMethodTypeArgs: extensionTypeArgSymbolsForCall,
                callerInfo: CallerInfo.ForClrCall(
                    ce.Location,
                    getCurrentFunction(),
                    parameters,
                    ce.Arguments,
                    downstreamMapping,
                    receiverArgCount: 1,
                    receiverCallSyntax: ce,
                    receiverExpression: receiver
                )
            )
        }
        let refKinds = ComputeArgumentRefKinds(parameters)
        // Lower an addressable lvalue receiver for a C# 14 `ref` extension receiver parameter (#6335).
        // Preserve storage read-only permissions and run shared by-ref storage/nullability validation.
        if !refKinds.IsDefaultOrEmpty && refKinds[0] == RefKind.Ref && !bound.IsDefaultOrEmpty {
            let rawRecv = bound[0]
            let actualPointee = if rawRecv.Type is ByRefTypeSymbol rb {
                rb.PointeeType
            } else if rawRecv is BoundAddressOfExpression addrRecv {
                ByRefStorageMatching.TryGetStorageType(addrRecv, RefKind.Ref) ?? addrRecv.Operand.Type
            } else if TryGetAddressedStorageType(rawRecv, out var declaredRefStorage, useEffectiveNullability: false) &&
                declaredRefStorage != TypeSymbol.Error {
                declaredRefStorage
            } else {
                rawRecv.Type
            }
            let mergedRecvTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
                best,
                extensionTypeArgSymbolsForCall
            )
            var targetRecvType = MemberLookup.GetClrMethodParameterTypeSymbol(
                receiver.Type,
                best,
                0,
                mergedRecvTypeArgs
            )
            if targetRecvType is ByRefTypeSymbol byRefTarget && parameters[0].ParameterType.IsByRef {
                targetRecvType = byRefTarget.PointeeType
            }
            var preparedRecv = rawRecv
            if !(preparedRecv is BoundAddressOfExpression) &&
                !(preparedRecv.Type is ByRefTypeSymbol) &&
                IsLvalue(preparedRecv) {
                preparedRecv = BoundAddressOfExpression(
                    preparedRecv.Syntax,
                    preparedRecv,
                    unmanaged: false,
                    isReadOnly: RefCapabilities.IsReadOnlyStorage(preparedRecv)
                )
            }
            if preparedRecv is BoundAddressOfExpression || preparedRecv.Type is ByRefTypeSymbol {
                let recvParamSymbol = RefCapabilities.CreateParameterSymbol(
                    parameters[0],
                    targetRecvType,
                    parameters[0].Name ?? "this"
                )
                if !conversions.CheckByRefArgumentStorage(
                    ce.Location,
                    recvParamSymbol,
                    actualPointee,
                    targetRecvType,
                    preparedRecv
                ) {
                    conversions.ReportByRefStorageMismatch(
                        ce.Location,
                        recvParamSymbol.Name,
                        targetRecvType,
                        ByRefStorageMatching.TryGetStorageType(preparedRecv, RefKind.Ref) ?? actualPointee
                    )
                    preparedRecv = BoundErrorExpression(preparedRecv.Syntax)
                }
            }
            bound = bound.SetItem(0, preparedRecv)
        }
        overloads.ValidateRefArguments(bound, refKinds, methodName, ce.Location, parameters)
        // ADR-0174 D4: an imported `[Suspending]` extension — the batch surface
        // of D10 is written this way — is completed at the call site like any
        // other suspending call, so the caller sees `R` rather than
        // `ValueTask[R]` and is coloured suspending by the call. The completion
        // wraps the call itself, before any handler prelude, so an await lands
        // on the call rather than on the prelude around it.
        CallCandidateRecorder.RecordExtensionMethods(candidates, receiver.Type)
        let extensionCall = CompleteImportedSuspendingCall(
            ConversionClassifier.AutoDereferenceRefReturn(
                BoundImportedCallExpression(ce, function, bound, refKinds, extensionTypeArgSymbolsForCall)
            ),
            function.Method,
            ce.Location
        )
        result = WrapWithHandlerPrelude(extensionCall, extensionHandlerPrelude, ce)
        return true
    }

    /// Issue #1638: selects which delegate-argument rebind step
    /// (cref:BuildResolvedClrCallArguments) runs between the
    /// interpolated-string-handler pass and the CLR parameter-conversion
    /// pass.
    private enum ClrCallDelegateRebindMode {
        Full,
        NumericWideningOnly
    }

    /// Issue #1638: the shared post-overload-resolution CLR call-argument
    /// construction pipeline — `RebindFormattableInterpolationArguments →
    /// ApplyInterpolatedStringHandlers → (delegate rebind) →
    /// BindClrParameterConversions` — used by every resolved CLR call
    /// dispatch (ctor, static, instance, inherited-instance, extension).
    /// Centralising the sequence keeps a fix applied once (e.g. a step
    /// re-ordering or a missing step) from drifting out of sync across the
    /// five call sites.
    ///
    /// `argumentSyntax` is the call's source argument syntax list, used
    /// to detect interpolated-string arguments; it does NOT include a slot
    /// for a synthesised receiver. `delegateRebindMode` selects which
    /// delegate-argument rebind step runs; see
    /// (cref:ClrCallDelegateRebindMode). `receiverType` is passed
    /// to the delegate-rebind step's symbolic-target lookup. Issue
    /// #1512/#1320: `conversionReceiverType` is the receiver type passed
    /// to (cref:ConversionClassifier.BindClrParameterConversions)
    /// instead — the instance-call path deliberately feeds the delegate
    /// rebind the enumerable-normalized receiver type while feeding the
    /// parameter-conversion pass the raw (un-normalized) receiver type, so
    /// this can differ from `receiverType`; defaults to it via
    /// `hasConversionReceiverTypeOverride` when not overridden.
    /// `receiverArgCount` is the number of leading argument/parameter
    /// slots reserved for a synthesised receiver (0 for plain calls, 1 for
    /// imported extension calls).
    private func BuildResolvedClrCallArguments(
        arguments ImmutableArray[BoundExpression],
        argumentSyntax GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        parameters []ParameterInfo,
        parameterMapping ImmutableArray[int32],
        receiver BoundExpression?,
        location TextLocation,
        call CallExpressionSyntax,
        delegateRebindMode ClrCallDelegateRebindMode,
        out preludeStatements ImmutableArray[BoundStatement],
        out updatedReceiver BoundExpression?,
        method MethodInfo? = nil,
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        receiverType TypeSymbol? = nil,
        hasConversionReceiverTypeOverride bool = false,
        conversionReceiverType TypeSymbol? = nil,
        receiverArgCount int32 = 0,
        parameterTypeOverrides IReadOnlyDictionary[int32, TypeSymbol]? = nil,
        isExpanded bool = false,
        checkConstrainedNullableArguments bool = false
    ) ImmutableArray[BoundExpression] {
        var parameterMapping = parameterMapping
        let expandedMapping = if isExpanded { parameterMapping } else { default(ImmutableArray[int32]) }
        let expandedArgumentLocations = CaptureExpandedArgumentLocations(
            call,
            arguments.Length,
            parameterMapping,
            parameters.Length,
            receiverArgCount,
            isExpanded
        )
        let rebound = RebindFormattableInterpolationArguments(
            arguments,
            argumentSyntax,
            parameters,
            parameterMapping,
            receiverArgCount,
            isExpanded
        )
        var handlerArgs = ApplyInterpolatedStringHandlers(
            parameters,
            rebound,
            receiver,
            location,
            parameterMapping,
            isExpanded,
            out preludeStatements,
            out updatedReceiver
        )
        if isExpanded {
            handlerArgs = overloads.ExpandParamsArguments(
                handlerArgs,
                parameters,
                call,
                receiverArgCount,
                parameterMapping,
                symbolicMethodTypeArgs,
                method: method,
                receiverType: if hasConversionReceiverTypeOverride { conversionReceiverType } else { receiverType },
                parameterTypeOverrides: parameterTypeOverrides,
                callerInfo: CallerInfo.ForClrCall(
                    call.Location,
                    getCurrentFunction(),
                    parameters,
                    call.Arguments,
                    parameterMapping,
                    receiverArgCount,
                    receiverCallSyntax: call,
                    receiverExpression: receiver
                )
            )
            parameterMapping = default(ImmutableArray[int32])
        }

        let delegateArgs = if delegateRebindMode == ClrCallDelegateRebindMode.Full {
            RebindFunctionLiteralDelegateArguments(
                handlerArgs,
                parameters,
                parameterMapping,
                method,
                symbolicMethodTypeArgs,
                receiverType,
                parameterTypeOverrides,
                call
            )
        } else {
            RebindNumericReturnWideningDelegateArguments(handlerArgs, parameters, parameterMapping)
        }
        let effectiveConversionReceiverType = if hasConversionReceiverTypeOverride {
            conversionReceiverType
        } else {
            receiverType
        }
        let conversionSymbolicMethodTypeArgs = if symbolicMethodTypeArgs.IsDefault {
            default(ImmutableArray[TypeSymbol?])
        } else {
            ImmutableArray.CreateRange[TypeSymbol?](
                symbolicMethodTypeArgs.Select((symbol TypeSymbol?) -> symbol ?? TypeSymbol.Error)
            )
        }
        let converted = conversions.BindClrParameterConversions(
            delegateArgs,
            parameters,
            call,
            parameterMapping,
            receiverArgCount,
            method,
            effectiveConversionReceiverType,
            conversionSymbolicMethodTypeArgs,
            parameterTypeOverrides,
            expandedParamsIndex: if isExpanded { parameters.Length - 1 } else { -1 },
            parameterArgumentLocations: expandedArgumentLocations,
            checkConstrainedNullableArguments: checkConstrainedNullableArguments
        )
        return if isExpanded {
            OverloadResolver.PreserveExpandedArgumentEvaluationOrder(converted, expandedMapping, receiverArgCount)
        } else {
            converted
        }
    }

    private func GetSubstitutedCallParameterOverrides(
        arguments ImmutableArray[BoundExpression],
        method MethodInfo,
        receiver TypeSymbol,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        mapping ImmutableArray[int32]
    ) IReadOnlyDictionary[int32, TypeSymbol]? {
        var overrides Dictionary[int32, TypeSymbol]? = nil
        let parameters = method.GetParameters()
        for var i = 0; i < arguments.Length; i++ {
            let slot = if mapping.IsDefault { i } else { mapping[i] }
            if uint32(slot) >= uint32(parameters.Length) ||
                parameters[slot].ParameterType.IsByRef ||
                overrides?.ContainsKey(slot) == true {
                continue
            }
            let target TypeSymbol? = MemberLookup.GetClrMethodParameterTypeSymbol(
                receiver,
                method,
                slot,
                methodTypeArguments
            )
            if target != nil && (RequiresSymbolicCallSlot(arguments[i].Type) || RequiresSymbolicCallSlot(target)) {
                overrides ??= Dictionary[int32, TypeSymbol]()
                overrides.Add(slot, target)
            }
        }
        return overrides
    }

    private func RebindFunctionLiteralDelegateArguments(
        arguments ImmutableArray[BoundExpression],
        parameters []ParameterInfo,
        parameterMapping ImmutableArray[int32] = default(ImmutableArray[int32]),
        method MethodInfo? = nil,
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        receiverType TypeSymbol? = nil,
        parameterTypeOverrides IReadOnlyDictionary[int32, TypeSymbol]? = nil,
        call CallExpressionSyntax? = nil
    ) ImmutableArray[BoundExpression] {
        var builder ImmutableArray[BoundExpression].Builder? = nil
        for var i = 0; i < arguments.Length; i++ {
            let paramIndex = if parameterMapping.IsDefault { i } else { parameterMapping[i] }
            let argument = arguments[i]
            var rebound = argument
            var parameterTypeOverride TypeSymbol? = nil
            if parameterTypeOverrides != nil {
                parameterTypeOverrides.TryGetValue(paramIndex, out parameterTypeOverride)
            }
            let parameterTargetSymbol = parameterTypeOverride ??
                (
                    if paramIndex < parameters.Length {
                        (
                            if method != nil {
                                MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                                    receiverType,
                                    method,
                                    paramIndex,
                                    symbolicMethodTypeArgs
                                ) ??
                                    (
                                        if receiverType != nil {
                                            MemberLookup.GetClrMethodParameterTypeSymbol(
                                                receiverType,
                                                method,
                                                paramIndex
                                            )
                                        } else {
                                            default(TypeSymbol?)
                                        }
                                    )
                            } else {
                                default(TypeSymbol?)
                            }
                        ) ??
                            ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                    } else {
                        default(TypeSymbol?)
                    }
                )
            var targetFunctionType FunctionTypeSymbol? = nil
            let hasTargetFunctionType = if parameterTargetSymbol != nil {
                // Issue #5543: a function literal is a plain value, so an `in` slot targets its pointee.
                let lambdaTargetSymbol = if parameterTargetSymbol is ByRefTypeSymbol byRefTarget {
                    byRefTarget.PointeeType
                } else {
                    parameterTargetSymbol
                }
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(lambdaTargetSymbol, out targetFunctionType)
            } else {
                paramIndex < parameters.Length &&
                    MemberLookup.TryGetLambdaTargetFunctionType(
                        ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex]),
                        out targetFunctionType
                    )
            }
            if parameterTargetSymbol != nil &&
                conversions.RequiresRuntimeDelegateReturnValidation(
                    argument,
                    parameterTargetSymbol,
                    out var runtimeLambdaSyntax,
                    method,
                    paramIndex,
                    call
                ) {
                let validationTarget = conversions.BuildRuntimeDelegateValidationTarget(
                    argument,
                    parameterTargetSymbol,
                    method,
                    paramIndex,
                    call
                )
                rebound = BindExpression(runtimeLambdaSyntax, validationTarget)
            } else if paramIndex < parameters.Length &&
                LambdaBinder.TryGetFunctionLiteral(argument, out var literal) &&
                hasTargetFunctionType &&
                !(
                    MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(parameterTargetSymbol, out _) &&
                        targetFunctionType is {} treeTarget &&
                        (
                            treeTarget.ReturnType == TypeSymbol.Void ||
                                literal.FunctionType is FunctionTypeSymbol natural &&
                                natural.Arity == treeTarget.Arity &&
                                !NeedsImportedTreeReferenceReturnAdapter(natural.ReturnType, treeTarget.ReturnType) &&
                                Enumerable
                                    .Range(0, natural.Arity)
                                    .All(
                                        (p int32) -> TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                                            natural.ParameterTypes[p],
                                            treeTarget.ParameterTypes[p]
                                        )
                                    )
                        )
                ) &&
                !conversions.TryGetOpenNilLambda(argument, parameterTargetSymbol, out _, out _) &&
                conversions.TryClassifyNestedNilLambda(argument, parameterTargetSymbol, out _) != true &&
                literal.FunctionType != targetFunctionType {
                targetFunctionType = Invariant.Required(
                    targetFunctionType,
                    "successful delegate target lookup returns a function type",
                    expression: "targetFunctionType"
                )
                // Issue #1512: when the call is a generic method whose delegate
                // parameter mentions a method type parameter, the closed CLR
                // parameter type erases that slot to `object`, so the literal
                // would be rebound to e.g. `(Task) -> object` and emit a
                // `Func<Task,object>` delegate where `Func<Task,T>` is required.
                // Prefer the symbolic delegate target recovered from the OPEN
                // method parameter substituted with the inferred symbolic method
                // type arguments — including when it already equals the literal's
                // bound function type, so the erasing rebind below is skipped.
                if TryBuildSymbolicDelegateTargetForMethodParam(
                    method,
                    paramIndex,
                    symbolicMethodTypeArgs,
                    receiverType,
                    out var symbolicTarget
                ) {
                    targetFunctionType = symbolicTarget
                } else if call?.TypeArgumentList == nil &&
                    (
                        TypeSymbol.ContainsTypeParameter(literal.FunctionType) ||
                            TypeSymbol.ContainsSameCompilationUserType(literal.FunctionType)
                    ) {
                    // Issue #1502 (ctor path): no method-generic recovery applies
                    // (this is a constructor call, or a non-generic/erasure-free
                    // method), yet the literal's bound function type already
                    // carries a type parameter or same-compilation user type —
                    // e.g. a `Lazy[T](() -> v)` ctor argument pre-bound against
                    // the OPEN ctor's symbolic delegate shape by
                    // TryResolveSymbolicDelegateTargetForCtor. The CLR parameter
                    // type here is only the erased placeholder shape (type
                    // parameters closed with `object`); re-erasing the
                    // already-correct symbolic literal below would downgrade
                    // `Func<T>` back to `Func<object>` and produce an
                    // unverifiable delegate. Keep the literal's existing
                    // (already symbolic) function type instead of erasing it.
                    targetFunctionType = literal.FunctionType
                }
                // Issue #6747: the target's builder supplies an async literal's task, so an adapter over
                // the natural `Task[T]` cannot produce another task type or awaited type. Bind the body
                // against the target whenever the full task return types differ.
                // An adapter converts the value of a `return` as a whole. A `switch` arm that fits the result only by its
                // constant needs the body bound against the target.
                if call?.TypeArgumentList != nil &&
                    !literal.Function.IsAsync &&
                    literal.Syntax is LambdaExpressionSyntax branchyLambda &&
                    ExpressionBinder.HasSwitchBody(branchyLambda.Body) &&
                    literal.FunctionType is FunctionTypeSymbol branchySource &&
                    !TypeSymbol.ContainsTypeParameter(targetFunctionType) &&
                    conversions.HasNarrowedLambdaReturns(
                        literal,
                        branchySource,
                        targetFunctionType,
                        parameterTargetSymbol ?? targetFunctionType
                    ) {
                    rebound = Diagnostics.SuppressDuplicateDiagnosticsIn(
                        branchyLambda.Location,
                        () -> BindLambdaWithTargetTypedBody(branchyLambda, targetFunctionType)
                    )
                } else if literal.Function.IsAsync &&
                    literal.Syntax is LambdaExpressionSyntax asyncLambda &&
                    literal.FunctionType is FunctionTypeSymbol asyncSource &&
                    !TypeSymbol.ContainsTypeParameter(targetFunctionType) &&
                    AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(asyncSource.ReturnType, out _) &&
                    AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(targetFunctionType.ReturnType, out _) &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        asyncSource.ReturnType,
                        targetFunctionType.ReturnType
                    ) {
                    rebound = Diagnostics.SuppressDuplicateDiagnosticsIn(
                        asyncLambda.Location,
                        () -> lambdas.BindLambdaExpression(asyncLambda, targetFunctionType)
                    )
                } else if literal.FunctionType != targetFunctionType {
                    let adapterTarget = if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                        parameterTargetSymbol,
                        out _
                    ) {
                        LambdaBinder.QuotedLambdaAdapterTarget(literal, targetFunctionType)
                    } else {
                        targetFunctionType
                    }
                    rebound = if call?.TypeArgumentList != nil || TypeSymbol.ContainsTypeParameter(adapterTarget) {
                        lambdas.AdaptFunctionLiteralToSourceTarget(literal, adapterTarget)
                    } else {
                        lambdas.CreateErasedFunctionLiteralAdapter(literal, adapterTarget)
                    }
                }
            }
            if rebound != argument && builder == nil {
                builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(arguments[j])
                }
            }
            builder?.Add(rebound)
        }
        if builder == nil {
            return arguments
        }
        for var i = builder.Count; i < arguments.Length; i++ {
            builder.Add(arguments[i])
        }
        return builder.ToImmutable()
    }

    // Keep the CLR reference upcast on imported delegate returns even when the annotations differ.
    private func NeedsImportedTreeReferenceReturnAdapter(source TypeSymbol, target TypeSymbol) bool ->
    source.TryGetStatedNullableUnderlying(out var underlying) &&
        !Conversion.IsRepresentationPreservingImplicit(source, target) &&
        Conversion.IsRepresentationPreservingImplicit(underlying, target)

    // Issue #1150: reshape only those func/arrow literal arguments whose natural
    // numeric return type implicitly, losslessly widens to the corresponding
    // delegate parameter's return type. The reshape routes through the erased
    // adapter (the established pattern for generic-LINQ dispatch), inserting the
    // numeric return-widening conversion in the body so the produced delegate's
    // return type matches the target. Literals whose return already matches the
    // target (the common LINQ case: Where/Single/Select with bool/string
    // selectors) are left completely untouched, preserving their natural
    // concrete delegate signature.
    //
    // Issue #1334: the widening gate is deliberately restricted to NUMERIC
    // (value-type primitive) return widening — matching the equivalent guard on
    // the BindConversion path. A non-numeric implicit widening (a reference
    // covariance, or a same-compilation user-type return widening to the
    // type-erased `object` of a generic LINQ projection such as
    // `Select<TSource, TResult>` where `TResult` is recovered symbolically) must
    // NOT be erased here: doing so materialised the lambda as `Func<object,
    // object>` while the call site re-closed `Select<Entry, Filter>`, producing
    // an ilverify StackUnexpected mismatch. Reference covariance is handled by
    // the CLR delegate's natural variance at emit, so leaving such literals at
    // their concrete delegate signature is both correct and verifiable.
    private func RebindNumericReturnWideningDelegateArguments(
        arguments ImmutableArray[BoundExpression],
        parameters []ParameterInfo,
        parameterMapping ImmutableArray[int32] = default(ImmutableArray[int32])
    ) ImmutableArray[BoundExpression] {
        var builder ImmutableArray[BoundExpression].Builder? = nil
        for var i = 0; i < arguments.Length; i++ {
            let paramIndex = if parameterMapping.IsDefault { i } else { parameterMapping[i] }
            let argument = arguments[i]
            var rebound = argument
            if paramIndex < parameters.Length && LambdaBinder.TryGetFunctionLiteral(argument, out var literal) {
                let literalFnType FunctionTypeSymbol? = literal.FunctionType as FunctionTypeSymbol
                if literalFnType != nil &&
                    literalFnType.ReturnType != TypeSymbol.Void &&
                    literalFnType.ReturnType != TypeSymbol.Error &&
                    MemberLookup.TryGetLambdaTargetFunctionType(
                        ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex]),
                        out var targetFunctionType
                    ) &&
                    targetFunctionType.ReturnType != TypeSymbol.Void &&
                    targetFunctionType.ReturnType != TypeSymbol.Error &&
                    targetFunctionType.Arity == literalFnType.Arity &&
                    !object.ReferenceEquals(literalFnType.ReturnType, targetFunctionType.ReturnType) &&
                    ConversionClassifier.IsNumericReturnWidening(
                        literalFnType.ReturnType,
                        targetFunctionType.ReturnType
                    ) {
                    rebound = lambdas.CreateErasedFunctionLiteralAdapter(literal, targetFunctionType)
                }
            }
            if rebound != argument && builder == nil {
                builder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(arguments[j])
                }
            }
            builder?.Add(rebound)
        }
        if builder == nil {
            return arguments
        }
        for var i = builder.Count; i < arguments.Length; i++ {
            builder.Add(arguments[i])
        }
        return builder.ToImmutable()
    }

    /// ADR-0091 / issue #757: bind an explicit-base interface call
    /// `base[IFoo].M(args)`. Validates that:
    /// 1. the enclosing function is an instance member of a class or struct,
    /// 2. the interface resolves and is in the enclosing type's interface set (GS0338),
    /// 3. the named member exists on the interface (GS0339),
    /// 4. the member has a default body (GS0340), and
    /// 5. the member is not a `private` helper (GS0341 — preserves ADR-0090).
    /// On success, returns a (cref:BoundBaseInterfaceCallExpression)
    /// whose receiver is the enclosing method's `this` parameter.
    private func BindBaseInterfaceCallExpression(syntax BaseInterfaceCallExpressionSyntax) BoundExpression {
        binderCtx.ExpectCallArguments(syntax.Arguments)
        let frame = CallCandidateRecorder.Begin(syntax)
        // ADR-0225 D6.5: the overload and argument reports of this call depend on its candidate set.
        let callDiagnostics = Diagnostics
        let callFramePushed = callDiagnostics.PushCallFrame(syntax, PrefixCallKind.Member)
        try {
            var bound = BindBaseInterfaceCallExpressionCore(syntax)
            if verifyCallArgumentsAfterConversions != nil &&
                syntax.OpenParenthesisToken != nil &&
                syntax.CloseParenthesisToken != nil {
                bound = verifyCallArgumentsAfterConversions(
                    syntax.Arguments,
                    bound,
                    () -> BindBaseInterfaceCallExpressionCore(syntax)
                ) ??
                    bound
            }
            binderCtx.CompleteCall(bound, syntax.Arguments)
            CallCandidateRecorder.Stamp(frame, bound)
            return bound
        } finally {
            CallCandidateRecorder.End(frame)
            callDiagnostics.PopCallFrame(callFramePushed)
        }
    }

    private func BindBaseInterfaceCallExpressionCore(syntax BaseInterfaceCallExpressionSyntax) BoundExpression {
        // Resolve the selector inside the brackets first. Issue #986: when it
        // names a base CLASS instead of an interface, route to the base-class
        // call form so `base[BaseClass].M(args)` works as an alternative
        // spelling of `base.M(args)` — binding arguments there (not here) so
        // they are not bound twice. Type-clause binding already reports the
        // relevant "type not found" diagnostic (GS0046) when resolution fails.
        let ifaceType TypeSymbol? = bindTypeClause(syntax.InterfaceTypeClause)
        if ifaceType == nil || ifaceType == TypeSymbol.Error {
            return BoundErrorExpression(nil)
        }
        // Issue #1104: the parenthesis-less PROPERTY form `base[BaseClass].Prop`
        // (read) and `base[BaseClass].Prop = value` (write). Route to the shared
        // base-class property read/write path with the explicit ancestor
        // selector so resolution + GS0383/GS0384/GS0385 diagnostics + non-virtual
        // `call instance ... <SelectorBase>::get_/set_Prop` emission all reuse
        // the same code as plain `base.Prop`.
        if syntax.IsPropertyAccess && ifaceType is StructSymbol propSelector && propSelector.IsClass {
            if syntax.IsPropertyWrite {
                if syntax.Value is not{} valueSyntax || syntax.EqualsToken is not{} equalsToken {
                    return BoundErrorExpression(nil)
                }
                let boundValue = BindExpression(valueSyntax)
                return BindBaseClassPropertyWrite(
                    syntax.MethodIdentifier.ValueText,
                    syntax.MethodIdentifier.Location,
                    syntax.BaseKeyword.Location,
                    boundValue,
                    valueSyntax.Location,
                    equalsToken.Location,
                    explicitBaseType: propSelector,
                    selectorLocation: syntax.InterfaceTypeClause.Location
                )
            }
            let memberName = NameExpressionSyntax(syntax.SyntaxTree, syntax.MethodIdentifier)
            return BindBaseClassPropertyRead(
                memberName,
                syntax.BaseKeyword.Location,
                explicitBaseType: propSelector,
                selectorLocation: syntax.InterfaceTypeClause.Location
            )
        }
        if ifaceType is StructSymbol classSelector && classSelector.IsClass {
            if syntax.OpenParenthesisToken is not{} openParenthesisToken ||
                syntax.CloseParenthesisToken is not{} closeParenthesisToken {
                return BoundErrorExpression(nil)
            }
            let synthesizedCall = CallExpressionSyntax(
                syntax.SyntaxTree,
                syntax.MethodIdentifier,
                syntax.MethodTypeArgumentList,
                openParenthesisToken,
                syntax.Arguments,
                closeParenthesisToken
            )
            return BindBaseClassCall(
                synthesizedCall,
                syntax.BaseKeyword.Location,
                classSelector,
                syntax.InterfaceTypeClause.Location,
                syntaxOverride: syntax
            )
        }
        let BindDiscardedOperands = func() {
            if syntax.IsPropertyAccess {
                if syntax.IsPropertyWrite && syntax.Value is {} valueSyntax {
                    let _ = BindExpression(valueSyntax)
                }
                return
            }
            for var i = 0; i < syntax.Arguments.Count; i++ {
                let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[i])
                let boundArg = BindExpression(argSyntax)
                ApplySubExpressionNarrowingEffects(argSyntax, boundArg)
            }
        }
        let userInterface = ifaceType as InterfaceSymbol
        let clrInterface = if userInterface == nil &&
            MemberLookupHandleQueries.TryGetReflectionType(
                ifaceType,
                $scope.References,
                out var clrIface,
                allowSymbolicErasure: true
            ) &&
            clrIface.IsInterface {
            clrIface
        } else {
            default(Type?)
        }
        if userInterface == nil && clrInterface == nil {
            BindDiscardedOperands()
            Diagnostics.ReportBaseInterfaceCallTypeDoesNotImplementInterface(
                syntax.InterfaceTypeClause.Location,
                EnclosingTypeDisplayName(),
                ifaceType.Name
            )
            return BoundErrorExpression(nil)
        }
        // The call site must live in an instance member of a class/struct (or a
        // function literal inside one) that implements the selected interface.
        let thisParameter = GetBaseAccessThisParameter()
        let enclosingType StructSymbol? = thisParameter?.Type as StructSymbol
        if enclosingType == nil || thisParameter == nil {
            BindDiscardedOperands()
            Diagnostics.ReportBaseInterfaceCallTypeDoesNotImplementInterface(
                syntax.BaseKeyword.Location,
                "<top-level>",
                ifaceType.Name
            )
            return BoundErrorExpression(nil)
        }
        if userInterface != nil {
            if !EnclosingTypeImplements(enclosingType, userInterface) {
                BindDiscardedOperands()
                Diagnostics.ReportBaseInterfaceCallTypeDoesNotImplementInterface(
                    syntax.InterfaceTypeClause.Location,
                    enclosingType.Name,
                    userInterface.Name
                )
                return BoundErrorExpression(nil)
            }
            if TypeSymbol.IsByRefLike(enclosingType) {
                BindDiscardedOperands()
                Diagnostics.ReportByRefLikeEscape(
                    syntax.BaseKeyword.Location,
                    enclosingType,
                    "invoke interface member '${syntax.MethodIdentifier.ValueText}' because dispatch requires boxing the receiver"
                )
                return BoundErrorExpression(nil)
            }
            if syntax.IsPropertyAccess {
                return BindBaseUserInterfacePropertyAccess(syntax, thisParameter, userInterface)
            }
            return BindBaseUserInterfaceMethodCall(syntax, thisParameter, userInterface)
        }
        if !EnclosingTypeImplementsClrInterface(enclosingType, ifaceType, $scope.References) {
            BindDiscardedOperands()
            Diagnostics.ReportBaseInterfaceCallTypeDoesNotImplementInterface(
                syntax.InterfaceTypeClause.Location,
                enclosingType.Name,
                ifaceType.Name
            )
            return BoundErrorExpression(nil)
        }
        if TypeSymbol.IsByRefLike(enclosingType) {
            BindDiscardedOperands()
            Diagnostics.ReportByRefLikeEscape(
                syntax.BaseKeyword.Location,
                enclosingType,
                "invoke interface member '${syntax.MethodIdentifier.ValueText}' because dispatch requires boxing the receiver"
            )
            return BoundErrorExpression(nil)
        }
        if syntax.IsPropertyAccess {
            return BindBaseClrInterfacePropertyAccess(syntax, thisParameter, ifaceType, clrInterface!!)
        }
        return BindBaseClrInterfaceMethodCall(syntax, thisParameter, ifaceType, clrInterface!!)
    }

    private func BindBaseUserInterfacePropertyAccess(
        syntax BaseInterfaceCallExpressionSyntax,
        thisParameter ParameterSymbol,
        ifaceSym InterfaceSymbol
    ) BoundExpression {
        let propName = syntax.MethodIdentifier.ValueText
        if !TypeMemberModel.TryGetPropertyWithOwner(ifaceSym, propName, out var prop, out var propOwner) ||
            prop == nil ||
            prop.IsStatic ||
            prop.IsIndexer {
            if syntax.IsPropertyWrite && syntax.Value is {} valueSyntax {
                let _ = BindExpression(valueSyntax)
            }
            Diagnostics.ReportBaseInterfaceCallMemberNotFound(syntax.MethodIdentifier.Location, ifaceSym.Name, propName)
            return BoundErrorExpression(nil)
        }
        let effectiveOwner = (propOwner as InterfaceSymbol) ?? ifaceSym
        let propType = effectiveOwner.SubstituteMemberType(prop.Type)
        let receiver = BoundVariableExpression(nil, thisParameter)
        if syntax.IsPropertyWrite {
            if syntax.Value is not{} valueSyntax || syntax.EqualsToken is not{} equalsToken {
                return BoundErrorExpression(nil)
            }
            let boundValue = BindAssignmentRhs(valueSyntax, propType)
            if !prop.HasSetter || prop.SetterSymbol is not{} setterSymbol {
                Diagnostics.ReportCannotAssign(equalsToken.Location, propName)
                return BoundErrorExpression(nil)
            }
            if setterSymbol.IsAbstract {
                Diagnostics.ReportBaseInterfaceCallMemberIsAbstract(
                    syntax.MethodIdentifier.Location,
                    ifaceSym.Name,
                    propName
                )
                return BoundErrorExpression(nil)
            }
            EnforceInitOnlyAssignment(prop, receiver, equalsToken.Location)
            let converted = conversions.BindConversion(valueSyntax.Location, boundValue, propType)
            return BoundBaseInterfaceCallExpression(
                syntax,
                receiver,
                effectiveOwner,
                setterSymbol,
                ImmutableArray.Create(converted),
                TypeSymbol.Void,
                property: prop,
                isSetterAccessor: true
            )
        }
        if !prop.HasGetter || prop.GetterSymbol is not{} getterSymbol {
            Diagnostics.ReportBaseInterfaceCallMemberNotFound(syntax.MethodIdentifier.Location, ifaceSym.Name, propName)
            return BoundErrorExpression(nil)
        }
        if getterSymbol.IsAbstract {
            Diagnostics.ReportBaseInterfaceCallMemberIsAbstract(
                syntax.MethodIdentifier.Location,
                ifaceSym.Name,
                propName
            )
            return BoundErrorExpression(nil)
        }
        return BoundBaseInterfaceCallExpression(
            syntax,
            receiver,
            effectiveOwner,
            getterSymbol,
            ImmutableArray[BoundExpression].Empty,
            propType,
            property: prop,
            isSetterAccessor: false
        )
    }

    private func BindBaseUserInterfaceMethodCall(
        syntax BaseInterfaceCallExpressionSyntax,
        thisParameter ParameterSymbol,
        ifaceSym InterfaceSymbol
    ) BoundExpression {
        if syntax.OpenParenthesisToken is not{} openParenthesisToken ||
            syntax.CloseParenthesisToken is not{} closeParenthesisToken {
            return BoundErrorExpression(nil)
        }
        let synthesizedCall = CallExpressionSyntax(
            syntax.SyntaxTree,
            syntax.MethodIdentifier,
            syntax.MethodTypeArgumentList,
            openParenthesisToken,
            syntax.Arguments,
            closeParenthesisToken
        )
        let methodName = syntax.MethodIdentifier.ValueText
        // Private helpers (ADR-0090) are intentionally invisible to
        // implementers; calling one through base[IFoo] would defeat that
        // encapsulation. Check first so the diagnostic distinguishes the
        // private case from a generic "no such member".
        let privateMatches = ifaceSym.GetPrivateMethods(methodName)
        if privateMatches.Length > 0 {
            let _ = BindBaseCallArguments(synthesizedCall)
            Diagnostics.ReportBaseInterfaceCallTargetsPrivateHelper(
                syntax.MethodIdentifier.Location,
                ifaceSym.Name,
                methodName
            )
            return BoundErrorExpression(nil)
        }
        let ifaceOverloads = TypeMemberModel.GetMethods(ifaceSym, methodName, MemberQuery.Instance(MemberKinds.Method))
        if ifaceOverloads.IsDefaultOrEmpty {
            let _ = BindBaseCallArguments(synthesizedCall)
            Diagnostics.ReportBaseInterfaceCallMemberNotFound(
                syntax.MethodIdentifier.Location,
                ifaceSym.Name,
                methodName
            )
            return BoundErrorExpression(nil)
        }
        CallCandidateRecorder.RecordFunctions(ifaceOverloads, ifaceSym)
        if !overloads.TryAnalyzeCallArgumentLayout(synthesizedCall.Arguments, out _, out var argumentNames) {
            overloads.BindCallArgumentsForLayoutRecovery(synthesizedCall.Arguments)
            return BoundErrorExpression(nil)
        }
        if PrefixBindingContext.Current is {} prefixCut &&
            !prefixCut.LaterOverloadsPossible &&
            ifaceOverloads.Length == 1 &&
            !ifaceOverloads[0].IsGeneric {
            PrefixBindingContext.AddFixedSignatureCall(syntax)
            PrefixBindingContext.AddFixedSignatureCall(synthesizedCall)
        }
        let arguments = BindBaseCallArguments(synthesizedCall)
        let selected FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
            ifaceOverloads,
            arguments,
            synthesizedCall,
            methodName,
            argumentNames,
            ifaceSym
        )
        if selected == nil {
            return BoundErrorExpression(nil)
        }
        if !InterfaceSymbol.HasDefaultBody(selected) {
            Diagnostics.ReportBaseInterfaceCallMemberIsAbstract(
                syntax.MethodIdentifier.Location,
                ifaceSym.Name,
                methodName
            )
            return BoundErrorExpression(nil)
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        let selectedOwner = (selected.ContainingType as InterfaceSymbol) ?? ifaceSym
        let bound = overloads.BindUserInstanceCall(
            receiver,
            selected,
            arguments,
            synthesizedCall,
            argumentNames,
            explicitOwnerType: selectedOwner
        )
        let completedSuspendingCall BoundUserInstanceCallExpression? = if selected.IsSuspending {
            TryGetCompletedSuspendingInstanceCall(bound)
        } else {
            default(BoundUserInstanceCallExpression?)
        }
        if (completedSuspendingCall ?? bound) is not BoundUserInstanceCallExpression uic {
            return bound
        }
        if uic.IsElidedConditionalCall {
            return uic
        }
        let baseCall = BoundBaseInterfaceCallExpression(
            syntax,
            uic.Receiver,
            ifaceSym,
            uic.Method,
            uic.Arguments,
            uic.Type
        ){MethodTypeArguments = uic.MethodTypeArguments}
        return if completedSuspendingCall != nil {
            CompleteSuspendingCall(baseCall, bound.Type, synthesizedCall.Location, methodName)
        } else {
            cast[BoundExpression](baseCall)
        }
    }

    private func BindBaseClrInterfacePropertyAccess(
        syntax BaseInterfaceCallExpressionSyntax,
        thisParameter ParameterSymbol,
        ifaceType TypeSymbol,
        clrInterface Type
    ) BoundExpression {
        let propName = syntax.MethodIdentifier.ValueText
        let clrProp PropertyInfo? = ClrTypeUtilities.SafeGetPropertyIncludingInterfaces(
            clrInterface,
            propName,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
        )
        if clrProp == nil || clrProp.GetIndexParameters().Length > 0 {
            if syntax.IsPropertyWrite && syntax.Value is {} valueSyntax {
                let _ = BindExpression(valueSyntax)
            }
            Diagnostics.ReportBaseInterfaceCallMemberNotFound(
                syntax.MethodIdentifier.Location,
                ifaceType.Name,
                propName
            )
            return BoundErrorExpression(nil)
        }
        let propType = MemberLookup.GetClrPropertyTypeSymbol(ifaceType, clrProp)
        let receiver = BoundVariableExpression(nil, thisParameter)
        if syntax.IsPropertyWrite {
            if syntax.Value is not{} valueSyntax || syntax.EqualsToken is not{} equalsToken {
                return BoundErrorExpression(nil)
            }
            let boundValue = BindAssignmentRhs(valueSyntax, propType)
            let setter MethodInfo? = if clrProp.CanWrite {
                GetVisibleSetter(clrProp, fromDerivedType: true)
            } else {
                default(MethodInfo?)
            }
            if setter == nil {
                Diagnostics.ReportCannotAssign(equalsToken.Location, propName)
                return BoundErrorExpression(nil)
            }
            if setter.IsAbstract {
                Diagnostics.ReportBaseInterfaceCallMemberIsAbstract(
                    syntax.MethodIdentifier.Location,
                    ifaceType.Name,
                    propName
                )
                return BoundErrorExpression(nil)
            }
            EnforceImportedInitOnlyAssignment(clrProp, receiver, equalsToken.Location)
            let converted = conversions.BindConversion(valueSyntax.Location, boundValue, propType)
            return BoundImportedInstanceCallExpression(
                syntax,
                receiver,
                setter,
                TypeSymbol.Void,
                ImmutableArray.Create(converted),
                isNonVirtualBaseCall: true
            ){NonVirtualBaseTargetType = ifaceType, AssociatedProperty = clrProp}
        }
        let getter MethodInfo? = GetVisibleGetter(clrProp, fromDerivedType: true)
        if getter == nil {
            Diagnostics.ReportBaseInterfaceCallMemberNotFound(
                syntax.MethodIdentifier.Location,
                ifaceType.Name,
                propName
            )
            return BoundErrorExpression(nil)
        }
        if getter.IsAbstract {
            Diagnostics.ReportBaseInterfaceCallMemberIsAbstract(
                syntax.MethodIdentifier.Location,
                ifaceType.Name,
                propName
            )
            return BoundErrorExpression(nil)
        }
        return ConversionClassifier.AutoDereferenceRefReturn(
            BoundImportedInstanceCallExpression(
                syntax,
                receiver,
                getter,
                propType,
                ImmutableArray[BoundExpression].Empty,
                isNonVirtualBaseCall: true
            ){NonVirtualBaseTargetType = ifaceType, AssociatedProperty = clrProp}
        )
    }

    private func BindBaseClrInterfaceMethodCall(
        syntax BaseInterfaceCallExpressionSyntax,
        thisParameter ParameterSymbol,
        ifaceType TypeSymbol,
        clrInterface Type
    ) BoundExpression {
        if syntax.OpenParenthesisToken is not{} openParenthesisToken ||
            syntax.CloseParenthesisToken is not{} closeParenthesisToken {
            return BoundErrorExpression(nil)
        }
        let synthesizedCall = CallExpressionSyntax(
            syntax.SyntaxTree,
            syntax.MethodIdentifier,
            syntax.MethodTypeArgumentList,
            openParenthesisToken,
            syntax.Arguments,
            closeParenthesisToken
        )
        let methodName = syntax.MethodIdentifier.ValueText
        let candidates = List[MethodInfo]()
        var sawPrivate = false
        for m in ClrTypeUtilities.SafeGetMethodsIncludingInterfaces(
            clrInterface,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
        ) {
            if !string.Equals(m.Name, methodName, StringComparison.Ordinal) {
                continue
            }
            if !ClrMemberVisibility.IsVisibleFromDerived(m, CanAccessInternalsOf(m.DeclaringType)) {
                if m.IsPrivate {
                    sawPrivate = true
                }
                continue
            }
            if !MemberLookup.HasSameSignature(candidates, m) {
                candidates.Add(m)
            }
        }
        if candidates.Count == 0 {
            let _ = BindBaseCallArguments(synthesizedCall)
            if sawPrivate {
                Diagnostics.ReportBaseInterfaceCallTargetsPrivateHelper(
                    syntax.MethodIdentifier.Location,
                    ifaceType.Name,
                    methodName
                )
            } else {
                Diagnostics.ReportBaseInterfaceCallMemberNotFound(
                    syntax.MethodIdentifier.Location,
                    ifaceType.Name,
                    methodName
                )
            }
            return BoundErrorExpression(nil)
        }
        if !overloads.TryAnalyzeCallArgumentLayout(synthesizedCall.Arguments, out _, out var argumentNames) {
            CallCandidateRecorder.RecordMethods(candidates, ifaceType)
            overloads.BindCallArgumentsForLayoutRecovery(synthesizedCall.Arguments)
            return BoundErrorExpression(nil)
        }
        if !TryResolveExplicitMethodTypeArgs(
            synthesizedCall.TypeArgumentList,
            out var explicitTypeArgs,
            out var typeArgSymbols
        ) {
            Diagnostics.ReportUnableToFindFunction(
                synthesizedCall.Location,
                methodName,
                DiagnosticPayloads.ForMissingFunction(methodName, syntax.InterfaceTypeClause.Span, ifaceType)
            )
            return BoundErrorExpression(nil)
        }
        if PrefixBindingContext.Current is {} prefixCut &&
            !prefixCut.LaterOverloadsPossible &&
            candidates.Count == 1 &&
            !candidates[0].IsGenericMethod {
            PrefixBindingContext.AddFixedSignatureCall(syntax)
            PrefixBindingContext.AddFixedSignatureCall(synthesizedCall)
        }
        let arguments = BindBaseCallArguments(synthesizedCall)
        let receiver = BoundVariableExpression(nil, thisParameter)
        if TryResolveAndBindClrInstanceCall(
            receiver,
            candidates,
            clrInterface,
            methodName,
            arguments,
            synthesizedCall,
            out var clrResult,
            explicitTypeArgs,
            typeArgSymbols,
            argumentNames,
            nonVirtualBaseCall: true,
            baseMemberLocation: syntax.MethodIdentifier.Location,
            callSyntax: syntax,
            nonVirtualBaseTargetType: ifaceType,
            reportInterfaceAbstractAsGS0340: true
        ) {
            return clrResult
        }
        Diagnostics.ReportNoApplicableOverload(syntax.MethodIdentifier.Location, methodName)
        return BoundErrorExpression(nil)
    }

    /// Issue #2534: binds the canonical `base.M(args)` syntax. A real
    /// value named `base` retains its historical member-call meaning;
    /// otherwise the call resolves through the base-class overload set and
    /// emits non-virtually.
    private func BindBaseClassCallExpression(syntax BaseClassCallExpressionSyntax) BoundExpression {
        // `base` is contextual: when anything named `base` is in scope (a
        // local, field, function, source or imported type), `base.M(args)`
        // is an ordinary member call on it.
        let baseName = NameExpressionSyntax(syntax.SyntaxTree, syntax.BaseKeyword)
        if !IsContextualBaseKeyword(baseName) {
            let receiver = baseName
            let accessor = AccessorExpressionSyntax(syntax.SyntaxTree, receiver, syntax.DotToken, syntax.Call)
            return BindAccessorExpression(accessor)
        }
        return BindBaseClassCall(
            syntax.Call,
            syntax.BaseKeyword.Location,
            explicitBaseType: nil,
            selectorLocation: syntax.BaseKeyword.Location
        )
    }

    /// ADR-0091: produces a human-readable display name for the enclosing
    /// receiver type used in GS0338 messages. Falls back to a placeholder
    /// when the call site is not inside an instance member.
    private func EnclosingTypeDisplayName() string {
        if (function?.ReceiverType ?? GetBaseAccessThisParameter()?.Type) is {} recv {
            return recv.Name
        }
        return "<top-level>"
    }

    /// Issue #986: binds a base-class call of the form `base.M(args)`
    /// (when [`explicitBaseType`](paramref) is `null`) or
    /// the bracketed `base[BaseClass].M(args)` form (when it names the
    /// base class). Resolves `M` on the nearest base class's member set
    /// (walking grandparents), reuses the standard overload resolution and
    /// argument-conversion pipeline via
    /// (cref:OverloadResolver.BindUserInstanceCall), then wraps the
    /// result in a (cref:BoundBaseClassCallExpression) so the emitter
    /// produces a non-virtual `call` (not `callvirt`) — exactly like
    /// C# `base.M(...)`.
    /// @param ce The method-call syntax (`M(args)`).
    /// @param baseLocation The location of the `base` token for context diagnostics.
    /// @param explicitBaseType The class named in `base[BaseClass]`, or `null` for the plain `base.M` form.
    /// @param selectorLocation The location of the bracketed selector (for GS0385); ignored when
    /// [`explicitBaseType`](paramref) is null.
    /// @returns The bound base-class call, or a bound error on failure.
    private func BindBaseClassCall(
        ce CallExpressionSyntax,
        baseLocation TextLocation,
        explicitBaseType StructSymbol?,
        selectorLocation TextLocation,
        syntaxOverride SyntaxNode? = nil
    ) BoundExpression {
        let callSyntax SyntaxNode = syntaxOverride ?? ce
        binderCtx.ExpectCallArguments(ce.Arguments)
        let frame = CallCandidateRecorder.Begin(callSyntax)
        // ADR-0225 D6.5: the overload and argument reports of this call depend on its candidate set.
        let callDiagnostics = Diagnostics
        let callFramePushed = callDiagnostics.PushCallFrame(callSyntax, PrefixCallKind.Member)
        try {
            var bound = BindBaseClassCallCore(ce, baseLocation, explicitBaseType, selectorLocation, callSyntax)
            if verifyCallArgumentsAfterConversions != nil {
                bound = verifyCallArgumentsAfterConversions(
                    ce.Arguments,
                    bound,
                    () -> BindBaseClassCallCore(ce, baseLocation, explicitBaseType, selectorLocation, callSyntax)
                ) ??
                    bound
            }
            binderCtx.CompleteCall(bound, ce.Arguments)
            CallCandidateRecorder.Stamp(frame, bound)
            // #6179: a later member of an incomplete base class can retarget the call.
            PrefixRetarget.NoteCall(callSyntax, PrefixCallKind.Member, bound)
            return bound
        } finally {
            CallCandidateRecorder.End(frame)
            callDiagnostics.PopCallFrame(callFramePushed)
        }
    }

    private func BindBaseClassCallCore(
        ce CallExpressionSyntax,
        baseLocation TextLocation,
        explicitBaseType StructSymbol?,
        selectorLocation TextLocation,
        callSyntax SyntaxNode
    ) BoundExpression {
        if !TryResolveBaseSearchType(
            baseLocation,
            explicitBaseType,
            selectorLocation,
            out var searchBase,
            out var clrBaseFallback
        ) {
            return BoundErrorExpression(nil)
        }
        let methodName = ce.Identifier.ValueText
        // Resolve the overload set on the user base chain (this-first from the
        // search base), which walks grandparents — so the nearest user base
        // implementation of an inherited member is chosen.
        let baseOverloads = if searchBase != nil {
            TypeMemberModel.GetMethods(searchBase, methodName, MemberQuery.Instance(MemberKinds.Method))
        } else {
            ImmutableArray[FunctionSymbol].Empty
        }
        if baseOverloads.IsEmpty {
            // Issue #1260: no GSharp base declares the member (the class derives
            // directly from a BCL base, or the nearest user base does not declare
            // it). Fall back to the imported/BCL base type so `base.Dispose(...)`,
            // `base.ToString()`, etc. resolve and emit a non-virtual `call`.
            if TryBindBaseClrInstanceCall(ce, methodName, clrBaseFallback, out var bclResult, callSyntax) {
                return bclResult
            }
            Diagnostics.ReportBaseClassCallMemberNotFound(
                ce.Identifier.Location,
                searchBase?.Name ?? ClrTypeDisplayName(clrBaseFallback),
                methodName
            )
            return BoundErrorExpression(nil)
        }
        CallCandidateRecorder.RecordFunctions(baseOverloads, GetBaseAccessThisParameter()?.Type ?? searchBase)
        if !overloads.TryAnalyzeCallArgumentLayout(ce.Arguments, out _, out var argumentNames) {
            overloads.BindCallArgumentsForLayoutRecovery(ce.Arguments)
            return BoundErrorExpression(nil)
        }
        if PrefixBindingContext.Current is {} prefixCut &&
            !prefixCut.LaterOverloadsPossible &&
            baseOverloads.Length == 1 &&
            !baseOverloads[0].IsGeneric {
            PrefixBindingContext.AddFixedSignatureCall(callSyntax)
            if !object.ReferenceEquals(callSyntax, ce) {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            }
        }
        let arguments = BindBaseCallArguments(ce)
        let method FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
            baseOverloads,
            arguments,
            ce,
            methodName,
            argumentNames,
            searchBase
        )
        if method == nil {
            return BoundErrorExpression(nil)
        }
        // Reuse the full instance-call binding pipeline (named-argument
        // reordering, generic substitution, variadic packing, per-argument
        // conversions). The receiver is the enclosing method's `this`.
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return BoundErrorExpression(nil)
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        let bound = overloads.BindUserInstanceCall(receiver, method, arguments, ce, argumentNames)
        // Issue #4392: a call to a suspending method comes back already
        // completed (ADR-0174 D4): an implicit await, or the blocking bridge,
        // around the instance call. Wrap the inner call, not the completed
        // one, and complete the base call again; returning the completed
        // call as it was left a virtual call, so a suspend override calling
        // `base.M()` re-entered itself.
        let completedSuspendingCall BoundUserInstanceCallExpression? = if method.IsSuspending {
            TryGetCompletedSuspendingInstanceCall(bound)
        } else {
            default(BoundUserInstanceCallExpression?)
        }
        if (completedSuspendingCall ?? bound) is not BoundUserInstanceCallExpression uic {
            return bound
        }
        let declaringType StructSymbol? = uic.Method.ReceiverType as StructSymbol ?? searchBase
        if declaringType == nil {
            return BoundErrorExpression(nil)
        }
        if uic.IsElidedConditionalCall {
            return uic
        }
        let baseCall = BoundBaseClassCallExpression(
            callSyntax,
            uic.Receiver,
            declaringType,
            uic.Method,
            uic.Arguments,
            uic.Type
        ){MethodTypeArguments = uic.MethodTypeArguments}
        return if completedSuspendingCall != nil {
            CompleteSuspendingCall(baseCall, bound.Type, ce.Location, method.Name)
        } else {
            cast[BoundExpression](baseCall)
        }
    }

    /// Issue #3724: binds the argument list of a `base.M(args)` call.
    ///
    /// Both base-call paths used to bind every argument with the plain
    /// `BindExpression`, which has no `ref`/`out` arm —
    /// it reaches the "an inline out declaration is only allowed at an out
    /// parameter position" guard (GS0236) and answers a bound error. That error
    /// then failed overload resolution, so a user base call surfaced GS0130 and
    /// an imported base call surfaced GS0384 ("does not declare an accessible
    /// method"), each followed by a GS0238 definite-assignment cascade on the
    /// caller's own `out` parameter. Every other call site in the binder
    /// routes a (cref:RefArgumentExpressionSyntax) through
    /// (cref:BindRefArgumentExpression); base calls now do the same.
    ///
    /// The parameter is not known during this first pass (the overload is picked
    /// from the resulting argument types), so inline `out var`/`out let`
    /// payloads bind against their declared type and are patched up by the shared
    /// instance-call pipeline afterwards — exactly as in
    /// `OverloadResolver.BindCallExpression`.
    /// @param ce The method-call syntax whose arguments to bind.
    /// @returns The bound arguments, in source order.
    private func BindBaseCallArguments(ce CallExpressionSyntax) ImmutableArray[BoundExpression] {
        let boundArguments = ImmutableArray.CreateBuilder[BoundExpression](ce.Arguments.Count)
        for argument in ce.Arguments {
            let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(argument)
            recordDeferredArgumentSnapshot?(argSyntax)
            let boundArg = if argSyntax is RefArgumentExpressionSyntax refArgument {
                BindRefArgumentExpression(refArgument, parameter: nil)
            } else {
                BindArgumentDeferringBranchy(argSyntax)
            }
            ApplySubExpressionNarrowingEffects(argSyntax, boundArg)
            boundArguments.Add(boundArg)
        }
        return boundArguments.ToImmutable()
    }

    /// Issue #1260: binds a `base.M(args)` call into an imported/BCL base
    /// class. Resolves the overload set against [`clrBase`](paramref)
    /// (which walks the CLR base chain), runs the shared imported-instance
    /// overload resolution, and produces a
    /// (cref:BoundImportedInstanceCallExpression) flagged as a non-virtual
    /// base call so the emitter writes `call` (not `callvirt`) — exactly
    /// like C# `base.M(...)`. A base call to an `abstract` BCL member
    /// (no implementation to delegate to) is reported as GS0413.
    /// @param ce The method-call syntax.
    /// @param methodName The invoked method name.
    /// @param clrBase The CLR base type to resolve the inherited member against.
    /// @param result The bound non-virtual base call (or an error node) when handled.
    /// @returns `true` when the call resolved (or a precise diagnostic was reported); `false` when no
    /// candidate member exists.
    private func TryBindBaseClrInstanceCall(
        ce CallExpressionSyntax,
        methodName string,
        clrBase Type?,
        @NotNullWhen(true) out result BoundExpression?,
        callSyntax SyntaxNode? = nil
    ) bool {
        result = nil
        let candidates = CollectBaseClrMethodCandidates(clrBase, methodName)
        if candidates.Count == 0 {
            if clrBase != nil &&
                TryReportMissingAssemblyReferenceForMember(
                    ce.Location,
                    clrBase,
                    methodName,
                    isStatic: false,
                    callArgCount: ce.Arguments.Count,
                    explicitTypeArgCount: ce.TypeArgumentList?.Arguments.Count ?? 0,
                    canAccessProtectedOf: (t Type?) -> t != nil,
                    includeDataMembers: true
                ) {
                BindCallArgumentsForErrorRecovery(ce.Arguments)
                result = BoundErrorExpression(nil)
                return true
            }
            return false
        }
        if !overloads.TryAnalyzeCallArgumentLayout(ce.Arguments, out _, out var argumentNames) {
            let baseReceiverType TypeSymbol? = if GetBaseAccessThisParameter() is {} baseThis &&
                baseThis.Type is StructSymbol baseStruct {
                baseStruct
            } else if clrBase != nil {
                TypeSymbol.FromClrTypeWithoutNullability(clrBase, NullabilityFreeReason.TypeStructure)
            } else {
                default(TypeSymbol?)
            }
            CallCandidateRecorder.RecordMethods(candidates, baseReceiverType)
            overloads.BindCallArgumentsForLayoutRecovery(ce.Arguments)
            result = BoundErrorExpression(nil)
            return true
        }
        if PrefixBindingContext.Current is {} prefixCut &&
            !prefixCut.LaterOverloadsPossible &&
            candidates.Count == 1 &&
            !candidates[0].IsGenericMethod {
            PrefixBindingContext.AddFixedSignatureCall(ce)
            if callSyntax != nil && !object.ReferenceEquals(callSyntax, ce) {
                PrefixBindingContext.AddFixedSignatureCall(callSyntax)
            }
        }
        let arguments = BindBaseCallArguments(ce)
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return false
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        return TryResolveAndBindClrInstanceCall(
            receiver,
            candidates,
            clrBase,
            methodName,
            arguments,
            ce,
            out result,
            explicitTypeArgs: nil,
            typeArgSymbols: default(ImmutableArray[TypeSymbol]),
            argumentNames: argumentNames,
            nonVirtualBaseCall: true,
            baseMemberLocation: ce.Identifier.Location,
            callSyntax: callSyntax
        )
    }

    /// The `this` a `base.Member` access binds against: the
    /// enclosing instance member's own, or, inside a function literal (whose
    /// synthetic symbol has no receiver), the enclosing member's `this`
    /// that the literal captures. `null` outside an instance
    /// member.
    /// @returns The receiver parameter, or `null`.
    private func GetBaseAccessThisParameter() ParameterSymbol? -> function?.ThisParameter ?? GetEffectiveThisParameter()

    /// Issue #1260: collects the candidate inherited CLR instance methods named
    /// [`methodName`](paramref) that are reachable for a `base.M(...)`
    /// call against [`clrBase`](paramref). Unlike the ordinary inherited-CLR
    /// lookup (public only), a base call may target a `protected` virtual
    /// member (e.g. `System.IO.Stream.Dispose(bool)`), so this includes
    /// non-public methods but excludes members a derived type cannot legally
    /// call via `base` (`private`, and other-assembly `internal`).
    /// @param clrBase The CLR base type to search (its base chain is walked by reflection).
    /// @param methodName The invoked method name.
    /// @returns The deduplicated candidate methods (most-derived signature wins).
    internal func CollectBaseClrMethodCandidates(clrBase Type?, methodName string) IReadOnlyList[MethodInfo] {
        let result = List[MethodInfo]()
        if clrBase == nil {
            return result
        }
        for m in ClrTypeUtilities.SafeGetMethods(
            clrBase,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
        ) {
            if !string.Equals(m.Name, methodName, StringComparison.Ordinal) {
                continue
            }
            if !ClrMemberVisibility.IsVisibleFromDerived(m, CanAccessInternalsOf(m.DeclaringType)) {
                continue
            }
            if !MemberLookup.HasSameSignature(result, m) {
                result.Add(m)
            }
        }
        return result
    }

    /// Issue #1104 / #1260: resolves the base class to start a
    /// `base.Member` search from, shared by the base-method-call path
    /// ((cref:BindBaseClassCall)) and the base-property-access path
    /// ((cref:BindBaseClassPropertyRead) /
    /// (cref:BindBaseClassPropertyWrite)). Reports GS0383 when the call
    /// site is not an instance member of a class and GS0385 when a bracketed
    /// `base[Type]` selector does not name an actual base class.
    ///
    /// Issue #1260: a class with no GSharp base class still inherits the members
    /// of its imported/BCL base (or `System.Object`), so when there is no
    /// user (cref:StructSymbol) base this no longer reports GS0383.
    /// Instead it returns with [`searchBase`](paramref) `null`
    /// and [`clrBaseFallback`](paramref) set to the CLR base type to resolve
    /// inherited members against. [`clrBaseFallback`](paramref) is always
    /// non-`null` on success (defaulting to `typeof(object)`)
    /// so a multi-level user → user → BCL chain can fall back when the nearest
    /// user base does not declare the member.
    /// @param baseLocation The location of the `base` token (for GS0383).
    /// @param explicitBaseType The class named in `base[BaseClass]`, or `null` for the plain form.
    /// @param selectorLocation The location of the bracketed selector (for GS0385).
    /// @param searchBase The resolved GSharp base class to start the member search from, or `null` when the
    /// class derives only from an imported/BCL base.
    /// @param clrBaseFallback The CLR base type to resolve inherited BCL members against (issue #1260);
    /// always set on success.
    /// @returns `true` when the access site is a valid class instance member.
    private func TryResolveBaseSearchType(
        baseLocation TextLocation,
        explicitBaseType StructSymbol?,
        selectorLocation TextLocation,
        out searchBase StructSymbol?,
        out clrBaseFallback Type?
    ) bool {
        searchBase = nil
        clrBaseFallback = nil
        // The access site must live in an instance member of a class, or in a
        // function literal nested in one (a closure keeps its enclosing
        // member's `base`, as in C#). Top-level functions, `shared` statics,
        // and structs (no base class) all fail.
        let enclosingType StructSymbol? = GetBaseAccessThisParameter()?.Type as StructSymbol
        if enclosingType == nil || !enclosingType.IsClass {
            Diagnostics.ReportBaseClassCallHasNoBaseClass(baseLocation, EnclosingTypeDisplayName())
            return false
        }
        // Determine the base class to start the member search from. For the
        // bracketed form, the named selector must be an actual base class of
        // the enclosing type; for the plain form, use the immediate base.
        if explicitBaseType != nil {
            if !IsBaseClassOf(enclosingType, explicitBaseType) {
                Diagnostics.ReportBaseClassCallSelectorNotBaseClass(
                    selectorLocation,
                    enclosingType.Name,
                    explicitBaseType.Name
                )
                return false
            }
            searchBase = explicitBaseType
        } else {
            searchBase = enclosingType.BaseClass
        }
        // Issue #1260: the CLR base type used for inherited-BCL member lookup —
        // walk from the search base (or the enclosing type when there is no user
        // base) to the topmost user class and take its imported CLR base,
        // defaulting to System.Object so universally-inherited members
        // (ToString/Equals/GetHashCode/GetType) resolve.
        clrBaseFallback = ResolveClrBaseSearchType(searchBase ?? enclosingType, $scope.References)
        return true
    }

    /// Issue #1104: binds a base-class property READ of the form
    /// `base.Prop` (or the bracketed `base[BaseClass].Prop` form).
    /// Resolves `Prop` on the nearest base class's property set (walking
    /// grandparents) and wraps the property's getter accessor in a
    /// (cref:BoundBaseClassCallExpression) so the emitter produces a
    /// non-virtual `call instance R BaseClass::get_Prop()` — exactly like
    /// C# `base.Prop`. This lets an override reference the inherited member
    /// it shadows without re-entering its own getter (infinite recursion).
    /// @param member The member-name syntax (`Prop`).
    /// @param baseLocation The location of the `base` token for context diagnostics.
    /// @param explicitBaseType The class named in `base[BaseClass]`, or `null` for the plain form.
    /// @param selectorLocation The location of the bracketed selector (for GS0385).
    /// @returns The bound base-class property read, or a bound error on failure.
    private func BindBaseClassPropertyRead(
        member NameExpressionSyntax,
        baseLocation TextLocation,
        explicitBaseType StructSymbol?,
        selectorLocation TextLocation
    ) BoundExpression {
        if !TryResolveBaseSearchType(
            baseLocation,
            explicitBaseType,
            selectorLocation,
            out var searchBase,
            out var clrBaseFallback
        ) {
            return BoundErrorExpression(nil)
        }
        let memberName = member.IdentifierToken.ValueText
        // Issue #4331 (base-field-access), Copilot review round (PR #4334):
        // field-before-property precedence, mirroring the ordinary
        // (non-`base.`) lookup order in
        // ExpressionBinder.Access.MemberLookup.cs — TryGetFieldIncludingInherited
        // is checked, and returned on success, BEFORE TryGetProperty is even
        // attempted there. That is NOT "nearest declaration wins regardless
        // of kind": TryGetProperty below walks searchBase's ENTIRE hierarchy
        // for a property before ever returning false, so this field check
        // must run first and unconditionally — nesting it inside
        // `!TryGetProperty(...)` let a same-named property on a DISTANT
        // ancestor incorrectly win over a field the IMMEDIATE base declares
        // (the bug the field-before-property regression test below covers).
        //
        // Fields are never virtually dispatched, so this needs no
        // non-virtual distinction — it produces the exact same
        // BoundFieldAccessExpression an ordinary `this.Field`/`obj.Field`
        // read would, just rooted at the resolved base type rather than the
        // most-derived one, so a field the derived class shadows still
        // reads the base's own storage.
        if searchBase != nil &&
            TypeMemberModel.TryGetFieldIncludingInherited(
                searchBase,
                memberName,
                MemberQuery.Instance(MemberKinds.Field),
                out var baseField,
                out var baseFieldDeclaringType
            ) &&
            GetEffectiveThisParameter() is {} fieldReadThisParameter {
            if !AccessibilityChecker.IsAccessible(baseField.Accessibility, baseFieldDeclaringType, this.function) {
                Diagnostics.ReportMemberInaccessible(
                    member.IdentifierToken.Location,
                    baseField.Name,
                    baseFieldDeclaringType.Name,
                    baseField.Accessibility
                )
            }
            return ApplyMemberNarrowing(
                BoundFieldAccessExpression(
                    member,
                    BoundVariableExpression(nil, fieldReadThisParameter),
                    baseFieldDeclaringType,
                    baseField
                )
            )
        }
        if searchBase == nil ||
            !TypeMemberModel.TryGetProperty(searchBase, memberName, out var prop, out var declaringType) {
            // Issue #3501: `base.M` used as a method GROUP (an argument, a
            // `let` initializer, …) — the base declares a METHOD, not a
            // property. Bind the group over `this` with non-virtual dispatch
            // so the resulting delegate captures the BASE implementation,
            // exactly like C#'s `base.M` delegate conversion.
            let baseMethods = if searchBase != nil {
                TypeMemberModel.GetMethods(searchBase, memberName, MemberQuery.Instance(MemberKinds.Method))
            } else {
                ImmutableArray[FunctionSymbol].Empty
            }
            if !baseMethods.IsEmpty && GetEffectiveThisParameter() is {} baseGroupReceiver {
                return BuildInstanceMethodGroup(
                    BoundVariableExpression(nil, baseGroupReceiver),
                    baseMethods,
                    forceNonVirtualDispatch: true
                )
            }
            // Issue #1260: no GSharp base declares the property — fall back to the
            // imported/BCL base type so `base.Prop` reads the inherited member
            // non-virtually (e.g. a virtual/overridable BCL property).
            if TryBindBaseClrPropertyRead(member, clrBaseFallback, out var bclRead) {
                return bclRead
            }
            // Issue #4331: no GSharp/CLR base PROPERTY declares this name —
            // fall back to an inherited/imported CLR base FIELD (e.g.
            // RegexRunner.runtextpos), matching TryBindBaseClrPropertyRead's
            // sibling shape for fields.
            if TryBindBaseClrFieldRead(member, clrBaseFallback, out var bclFieldRead) {
                return bclFieldRead
            }
            Diagnostics.ReportBaseClassCallMemberNotFound(
                member.IdentifierToken.Location,
                searchBase?.Name ?? ClrTypeDisplayName(clrBaseFallback),
                memberName
            )
            return BoundErrorExpression(nil)
        }
        declaringType = Invariant.Required(
            declaringType,
            "a base-class property has a declaring type",
            expression: "declaringType"
        )
        if !prop.HasGetter {
            Diagnostics.ReportCannotAssign(member.IdentifierToken.Location, memberName)
            return BoundErrorExpression(nil)
        }
        // Issue #950 / #2044: enforce `protected`/`private` property access
        // against the declaring type.
        if !AccessibilityChecker.IsAccessible(prop.GetterAccessibility, declaringType, this.function) {
            Diagnostics.ReportMemberInaccessible(
                member.IdentifierToken.Location,
                prop.Name,
                declaringType.Name,
                prop.GetterAccessibility
            )
        }
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return BoundErrorExpression(nil)
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        // Issue #1347: an auto-property has no getter FunctionSymbol — its
        // getter is a compiler-synthesized backing-field read. Route the base
        // access through the property so the emitter resolves the synthesized
        // `get_Prop` MethodDef and the interpreter reads the backing field,
        // rather than mis-binding the read as a write (GS0127).
        if prop.GetterSymbol == nil {
            return BoundBaseClassCallExpression(
                member,
                receiver,
                declaringType,
                method: nil,
                ImmutableArray[BoundExpression].Empty,
                prop.Type,
                property: prop,
                isSetterAccessor: false
            )
        }
        return BoundBaseClassCallExpression(
            member,
            receiver,
            declaringType,
            prop.GetterSymbol,
            ImmutableArray[BoundExpression].Empty,
            prop.Type
        )
    }

    /// Issue #1104: binds a base-class property WRITE of the form
    /// `base.Prop = value`. Resolves `Prop` on the nearest base
    /// class's property set (walking grandparents) and wraps the property's
    /// setter accessor in a (cref:BoundBaseClassCallExpression) so the
    /// emitter produces a non-virtual
    /// `call instance void BaseClass::set_Prop(value)`.
    /// @param memberName The property name.
    /// @param memberLocation The location of the property name token.
    /// @param baseLocation The location of the `base` token for context diagnostics.
    /// @param value The already-bound right-hand value expression.
    /// @param valueLocation The location of the value expression (for conversion diagnostics).
    /// @param equalsLocation The location of the `=` token (for GS cannot-assign).
    /// @param explicitBaseType The class named in `base[BaseClass]`, or `null` for the plain `base.Prop`
    /// form.
    /// @param selectorLocation The location of the bracketed selector (for GS0385); use
    /// [`baseLocation`](paramref) for the plain form.
    /// @returns The bound base-class property write, or a bound error on failure.
    private func BindBaseClassPropertyWrite(
        memberName string,
        memberLocation TextLocation,
        baseLocation TextLocation,
        value BoundExpression,
        valueLocation TextLocation,
        equalsLocation TextLocation,
        explicitBaseType StructSymbol?,
        selectorLocation TextLocation
    ) BoundExpression {
        if !TryResolveBaseSearchType(
            baseLocation,
            explicitBaseType,
            selectorLocation,
            out var searchBase,
            out var clrBaseFallback
        ) {
            return BoundErrorExpression(nil)
        }
        // Issue #4331 (base-field-access), Copilot review round (PR #4334):
        // field-before-property precedence — see the read-side twin in
        // BindBaseClassPropertyRead for why this must run BEFORE, and
        // unconditionally on, the TryGetProperty check below (that call
        // walks searchBase's entire hierarchy for a property before
        // returning false, so nesting this field check inside it would let
        // a distant ancestor's same-named property beat an immediate base's
        // field).
        if searchBase != nil &&
            TypeMemberModel.TryGetFieldIncludingInherited(
                searchBase,
                memberName,
                MemberQuery.Instance(MemberKinds.Field),
                out var baseField,
                out var baseFieldDeclaringType
            ) {
            if !AccessibilityChecker.IsAccessible(baseField.Accessibility, baseFieldDeclaringType, this.function) {
                Diagnostics.ReportMemberInaccessible(
                    memberLocation,
                    baseField.Name,
                    baseFieldDeclaringType.Name,
                    baseField.Accessibility
                )
            }
            if baseField.IsReadOnly {
                Diagnostics.ReportCannotAssign(equalsLocation, memberName)
                return BoundErrorExpression(nil)
            }
            let baseFieldConverted = conversions.BindConversion(valueLocation, value, baseField.Type)
            if GetEffectiveThisParameter() is not{} fieldWriteThisParameter {
                return BoundErrorExpression(nil)
            }
            return BoundFieldAssignmentExpression(
                value.Syntax,
                fieldWriteThisParameter,
                baseFieldDeclaringType,
                baseField,
                baseFieldConverted
            )
        }
        if searchBase == nil ||
            !TypeMemberModel.TryGetProperty(searchBase, memberName, out var prop, out var declaringType) {
            // Issue #1260: no GSharp base declares the property — fall back to the
            // imported/BCL base type so `base.Prop = value` writes the inherited
            // member non-virtually.
            if TryBindBaseClrPropertyWrite(
                memberName,
                memberLocation,
                value,
                valueLocation,
                equalsLocation,
                clrBaseFallback,
                out var bclWrite
            ) {
                return bclWrite
            }
            // Issue #4331: no GSharp/CLR base PROPERTY declares this name —
            // fall back to an inherited/imported CLR base FIELD write.
            if TryBindBaseClrFieldWrite(
                memberName,
                memberLocation,
                value,
                valueLocation,
                equalsLocation,
                clrBaseFallback,
                out var bclFieldWrite
            ) {
                return bclFieldWrite
            }
            Diagnostics.ReportBaseClassCallMemberNotFound(
                memberLocation,
                searchBase?.Name ?? ClrTypeDisplayName(clrBaseFallback),
                memberName
            )
            return BoundErrorExpression(nil)
        }
        declaringType = Invariant.Required(
            declaringType,
            "a base-class property has a declaring type",
            expression: "declaringType"
        )
        if !prop.HasSetter {
            Diagnostics.ReportCannotAssign(equalsLocation, memberName)
            return BoundErrorExpression(nil)
        }
        // Issue #950 / #2044: enforce `protected`/`private` property
        // assignment against the declaring type.
        if !AccessibilityChecker.IsAccessible(prop.SetterAccessibility, declaringType, this.function) {
            Diagnostics.ReportMemberInaccessible(
                memberLocation,
                prop.Name,
                declaringType.Name,
                prop.SetterAccessibility
            )
        }
        let converted = conversions.BindConversion(valueLocation, value, prop.Type)
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return BoundErrorExpression(nil)
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        // Issue #1347: an auto-property has no setter FunctionSymbol — its
        // setter is a compiler-synthesized backing-field write. Route the base
        // assignment through the property so the emitter resolves the
        // synthesized `set_Prop` MethodDef and the interpreter writes the
        // backing field.
        if prop.SetterSymbol == nil {
            return BoundBaseClassCallExpression(
                value.Syntax,
                receiver,
                declaringType,
                method: nil,
                ImmutableArray.Create(converted),
                TypeSymbol.Void,
                property: prop,
                isSetterAccessor: true
            )
        }
        return BoundBaseClassCallExpression(
            value.Syntax,
            receiver,
            declaringType,
            prop.SetterSymbol,
            ImmutableArray.Create(converted)
        )
    }

    /// Issue #1260: binds a `base.Prop` READ into an imported/BCL base
    /// class. Resolves the inherited CLR property's getter and wraps it in a
    /// non-virtual (cref:BoundImportedInstanceCallExpression) so the
    /// emitter produces `call instance R BaseClass::get_Prop()` — exactly
    /// like C# `base.Prop`. An `abstract` getter (no implementation)
    /// is reported as GS0413.
    /// @param member The member-name syntax (`Prop`).
    /// @param clrBase The CLR base type to resolve the inherited property against.
    /// @param result The bound non-virtual property read (or an error node) when handled.
    /// @returns `true` when a readable inherited property was found (or a precise diagnostic was reported).
    private func TryBindBaseClrPropertyRead(
        member NameExpressionSyntax,
        clrBase Type?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if clrBase == nil {
            return false
        }
        let memberName = member.IdentifierToken.ValueText
        let clrProp PropertyInfo? = ClrTypeUtilities.SafeGetInheritedInstanceProperty(
            clrBase,
            memberName,
            CanAccessInternalsOf
        )
        if clrProp == nil {
            return false
        }
        let getter MethodInfo? = GetVisibleGetter(clrProp, fromDerivedType: true)
        if getter == nil {
            return false
        }
        if getter.IsAbstract {
            Diagnostics.ReportBaseClassCallAbstractMember(
                member.IdentifierToken.Location,
                clrProp.DeclaringType?.Name ?? clrBase.Name,
                memberName
            )
            result = BoundErrorExpression(nil)
            return true
        }
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return false
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        let propertyType = GetInheritedClrMemberType(thisParameter.Type, clrProp)
        result = BoundImportedInstanceCallExpression(
            member,
            receiver,
            getter,
            propertyType,
            ImmutableArray[BoundExpression].Empty,
            isNonVirtualBaseCall: true
        ){AssociatedProperty = clrProp}
        return true
    }

    /// Issue #1260: binds a `base.Prop = value` WRITE into an imported/BCL
    /// base class. Resolves the inherited CLR property's setter and wraps it in a
    /// non-virtual (cref:BoundImportedInstanceCallExpression) so the
    /// emitter produces `call instance void BaseClass::set_Prop(value)`.
    /// An `abstract` setter (no implementation) is reported as GS0413.
    /// @param memberName The property name.
    /// @param memberLocation The location of the property name token.
    /// @param value The already-bound right-hand value expression.
    /// @param valueLocation The location of the value expression (for conversion diagnostics).
    /// @param equalsLocation The location of the `=` token (for GS cannot-assign).
    /// @param clrBase The CLR base type to resolve the inherited property against.
    /// @param result The bound non-virtual property write (or an error node) when handled.
    /// @returns `true` when a writable inherited property was found (or a precise diagnostic was reported).
    private func TryBindBaseClrPropertyWrite(
        memberName string,
        memberLocation TextLocation,
        value BoundExpression,
        valueLocation TextLocation,
        equalsLocation TextLocation,
        clrBase Type?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if clrBase == nil {
            return false
        }
        let clrProp PropertyInfo? = ClrTypeUtilities.SafeGetInheritedInstanceProperty(
            clrBase,
            memberName,
            CanAccessInternalsOf
        )
        if clrProp == nil {
            return false
        }
        if !clrProp.CanWrite {
            Diagnostics.ReportCannotAssign(equalsLocation, memberName)
            result = BoundErrorExpression(nil)
            return true
        }
        let setter MethodInfo? = GetVisibleSetter(clrProp, fromDerivedType: true)
        if setter == nil {
            Diagnostics.ReportCannotAssign(equalsLocation, memberName)
            result = BoundErrorExpression(nil)
            return true
        }
        if setter.IsAbstract {
            Diagnostics.ReportBaseClassCallAbstractMember(
                memberLocation,
                clrProp.DeclaringType?.Name ?? clrBase.Name,
                memberName
            )
            result = BoundErrorExpression(nil)
            return true
        }
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return false
        }
        let propertyType = GetInheritedClrMemberType(thisParameter.Type, clrProp)
        let converted = conversions.BindConversion(valueLocation, value, propertyType)
        let receiver = BoundVariableExpression(nil, thisParameter)
        result = BoundImportedInstanceCallExpression(
            value.Syntax,
            receiver,
            setter,
            TypeSymbol.Void,
            ImmutableArray.Create(converted),
            isNonVirtualBaseCall: true
        ){AssociatedProperty = clrProp, AssociatedPropertyLocation = memberLocation}
        return true
    }

    /// Issue #4331 (base-field-access): binds a `base.Field` READ into an
    /// imported/BCL base class FIELD (as opposed to a property — see
    /// (cref:TryBindBaseClrPropertyRead)). Fields are never virtually
    /// dispatched, so unlike the method/property base-call paths this needs no
    /// non-virtual distinction at emission time: it produces the exact same
    /// (cref:BoundClrPropertyAccessExpression) that an ordinary
    /// inherited-CLR-field read already does (see
    /// (cref:TryBindInheritedClrInstanceMemberByBareName)) — the only
    /// "base" semantics needed is resolving the field starting from
    /// [`clrBase`](paramref) (the nearest base type) rather than the
    /// most-derived receiver type, matching C#'s `base.Field` shadowing
    /// semantics.
    /// @param member The member-name syntax (`Field`).
    /// @param clrBase The CLR base type to resolve the inherited field against.
    /// @param result The bound field read (or an error node) when handled.
    /// @returns `true` when a readable inherited field was found (or a precise diagnostic was reported).
    private func TryBindBaseClrFieldRead(
        member NameExpressionSyntax,
        clrBase Type?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if clrBase == nil {
            return false
        }
        let memberName = member.IdentifierToken.ValueText
        let clrField FieldInfo? = ClrTypeUtilities.SafeGetInheritedInstanceField(
            clrBase,
            memberName,
            CanAccessInternalsOf
        )
        if clrField == nil {
            return false
        }
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return false
        }
        let receiver = BoundVariableExpression(nil, thisParameter)
        result = ApplyMemberNarrowing(
            BoundClrPropertyAccessExpression(
                member,
                receiver,
                clrField,
                GetInheritedClrMemberType(thisParameter.Type, clrField)
            )
        )
        return true
    }

    /// Issue #4331: binds a `base.Field = value` WRITE into an
    /// imported/BCL base class FIELD. See (cref:TryBindBaseClrFieldRead)
    /// for why fields need no non-virtual emission distinction. A readonly
    /// (`InitOnly`) or literal (`const`) field is reported as
    /// cannot-assign, matching the ordinary inherited-field write path
    /// ((cref:TryGetWritableClrMember(MemberInfo?, TypeSymbol?, out Type?, out TypeSymbol?, out bool,
    /// bool))).
    /// @param memberName The field name.
    /// @param memberLocation The location of the field name token, for diagnostics.
    /// @param value The already-bound right-hand value expression.
    /// @param valueLocation The location of the value expression (for conversion diagnostics).
    /// @param equalsLocation The location of the `=` token (for GS cannot-assign).
    /// @param clrBase The CLR base type to resolve the inherited field against.
    /// @param result The bound field write (or an error node) when handled.
    /// @returns `true` when a writable inherited field was found (or a precise diagnostic was reported).
    private func TryBindBaseClrFieldWrite(
        memberName string,
        memberLocation TextLocation,
        value BoundExpression,
        valueLocation TextLocation,
        equalsLocation TextLocation,
        clrBase Type?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if clrBase == nil {
            return false
        }
        let clrField FieldInfo? = ClrTypeUtilities.SafeGetInheritedInstanceField(
            clrBase,
            memberName,
            CanAccessInternalsOf
        )
        if clrField == nil {
            return false
        }
        if clrField.IsInitOnly || clrField.IsLiteral {
            Diagnostics.ReportCannotAssign(equalsLocation, memberName)
            result = BoundErrorExpression(nil)
            return true
        }
        if GetBaseAccessThisParameter() is not{} thisParameter {
            return false
        }
        let fieldType = GetInheritedClrMemberType(thisParameter.Type, clrField)
        let converted = conversions.BindConversion(valueLocation, value, fieldType)
        let receiver = BoundVariableExpression(nil, thisParameter)
        result = BoundClrPropertyAssignmentExpression(
            value.Syntax,
            receiver,
            clrField,
            converted,
            fieldType,
            staticContainerType: nil
        )
        return true
    }

    /// Issue #943 / #3394: binds an instance call dispatched through a type
    /// parameter's imported CLR interface or base-class constraint (for example,
    /// `a.CompareTo(b)` with `T : IComparable[T]`, or
    /// `m.GetParameters()` with `T : MethodBase`). The method is
    /// resolved against the constraint's CLR type; the resulting
    /// (cref:BoundImportedInstanceCallExpression) carries the constrained
    /// type parameter and the symbolic interface type so the emitter produces a
    /// verifiable `constrained. !!T callvirt` sequence with the
    /// `MemberRef` parented at the constructed interface
    /// (`IComparable`1<!!T>::CompareTo(!0)`).
    /// @param receiver The bound receiver (its type is the constrained type parameter).
    /// @param tp The receiver's type parameter, carrying the CLR constraint.
    /// @param methodName The invoked method name.
    /// @param arguments The bound argument expressions.
    /// @param ce The originating call-expression syntax.
    /// @param argumentNames Optional named-argument labels in source order.
    /// @param result The bound constrained call on success.
    /// @param boundClass The source class that bounds [`tp`](paramref), to search its imported base instead of
    /// the constraints; asked after the extension functions, which come before inherited imported members.
    /// @returns `true` when a matching constrained method was found and bound.
    private func TryBindImportedInterfaceOrConstraintCall(
        receiver BoundExpression,
        tp TypeParameterSymbol?,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?,
        explicitTypeArgs []?Type = nil,
        typeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        hasUnresolvedTypeArguments bool = false,
        boundClass StructSymbol? = nil
    ) bool {
        var arguments = arguments
        result = nil
        if hasUnresolvedTypeArguments || (ce.TypeArgumentList != nil && explicitTypeArgs == nil) {
            return false
        }
        let roots = List[TypeSymbol]()
        if (tp?.InterfaceConstraint ?? receiver.Type as InterfaceSymbol) is {} sourceInterface {
            for iface in sourceInterface.SelfAndAllBaseInterfaces() {
                roots.AddRange(iface.BaseClrInterfaces)
            }
        }
        let directConstraint = if boundClass != nil {
            TypeMemberModel.GetNearestImportedBase(boundClass)
        } else {
            tp?.ClrInterfaceConstraint ?? tp?.ClassConstraint
        }
        if directConstraint != nil {
            roots.Add(directConstraint)
        }
        let owners = Dictionary[MethodInfo, TypeSymbol]()
        let ownerCollisions = Dictionary[MethodInfo, List[TypeSymbol]]()
        let candidates = List[MethodInfo]()
        let reflectionRoots = List[Type]()
        for root in roots {
            let clrRoot = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                root,
                $scope.References,
                allowSymbolicErasure: true
            )
            if clrRoot == nil {
                continue
            }
            reflectionRoots.Add(clrRoot)
            for candidate in MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(clrRoot, methodName) {
                let owner = MemberLookup.GetClrMemberDeclaringTypeSymbol(root, candidate)
                if owners.TryAdd(candidate, owner) {
                    candidates.Add(candidate)
                    CallCandidateRecorder.RecordMethods([]MethodInfo{candidate}, owner)
                } else if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(owners[candidate], owner) {
                    if !ownerCollisions.TryGetValue(candidate, out var alternatives) {
                        alternatives = List[TypeSymbol](){owners[candidate]}
                        ownerCollisions.Add(candidate, alternatives)
                    }
                    if !alternatives.Any(
                        (alternative TypeSymbol) ->
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(alternative, owner)
                    ) {
                        alternatives.Add(owner)
                    }
                }
            }
        }
        if reflectionRoots.Count == 0 {
            return false
        }
        let ReportMissingMemberReference = func(checkHierarchy bool, maxLevel Type?) bool {
            for root in reflectionRoots {
                if TryReportMissingAssemblyReferenceForMember(
                    ce.Location,
                    root,
                    methodName,
                    isStatic: false,
                    callArgCount: arguments.Length,
                    explicitTypeArgCount: explicitTypeArgs?.Length ?? 0,
                    checkHierarchy: checkHierarchy,
                    maxLevel: maxLevel,
                    includeDataMembers: true
                ) {
                    return true
                }
            }
            return false
        }
        if candidates.Count == 0 {
            if ReportMissingMemberReference(true, nil) {
                result = BoundErrorExpression(ce)
                return true
            }
            return false
        }
        let GetOwner = func(method MemberInfo) TypeSymbol {
            if method is MethodInfo info {
                if owners.TryGetValue(info, out var owner) {
                    return owner
                }
                if info.IsGenericMethod && owners.TryGetValue(info.GetGenericMethodDefinition(), out owner) {
                    return owner
                }
            }
            return TypeSymbol.Error
        }
        let argTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            if IsDeferredBranchyClrArgumentPlaceholder(arguments[i]) {
                argTypes[i] = ClrOverloadResolution.DeferredBranchyArgumentType
                continue
            }
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                // Issue #2347: defer an unresolved method-group argument (see
                // TryBindImportedExtensionCall) instead of failing outright.
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    return false
                }
            }
            argTypes[i] = t
        }
        // Issue #1852 (follow-up from #1812 N1): mark which positional
        // arguments are interpolated-string literals so overload resolution
        // treats them as applicable to an IFormattable/FormattableString (or
        // handler) parameter, just like every other CLR-call Resolve site.
        let interpolatedStringArgs = ComputeInterpolatedStringArgFlags(ce.Arguments, arguments.Length)
        let symbolicArgTypes = MemberLookup.BuildSymbolicArgTypeVector(
            nil,
            ImmutableArray.CreateRange(arguments.Select((argument BoundExpression) -> argument.Type))
        )
        let recoveredTypeArgsCache = Dictionary[(MethodInfo, bool), ImmutableArray[TypeSymbol?]]()
        let recoverTypeArgSymbols(MethodInfo, bool) -> ImmutableArray[TypeSymbol?] = (
            closed MethodInfo,
            isExpanded bool
        ) -> {
            if recoveredTypeArgsCache.TryGetValue((closed, isExpanded), out var cached) {
                return cached
            }
            let owner = GetOwner(closed)
            let refinedArgs = RefineSymbolicArgsForMethodGroups(
                closed,
                arguments,
                symbolicArgTypes,
                receiverArgCount: 0,
                isExpanded: isExpanded,
                argumentNames: if argumentNames.IsDefault {
                    default(IReadOnlyList[string?]?)
                } else {
                    cast[IReadOnlyList[string?]](argumentNames)
                },
                parameterMapping: default(ImmutableArray[int32]),
                methodGroupSlots: out var recoverConstrainedMethodGroupSlots,
                declaringTypeSymbol: owner
            )
            // Issue #4133 (hot-core translation guard finding): see
            // MergeMethodGroupArgumentSlots's doc.
            recoverConstrainedMethodGroupSlots = MergeMethodGroupArgumentSlots(
                arguments,
                receiverArgCount: 0,
                refinedArgs.Length,
                recoverConstrainedMethodGroupSlots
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
                recoverConstrainedMethodGroupSlots
            )
            let validated = MemberLookup.ValidateSymbolicMethodConstraintsWithReceiver(owner, closed, recovered)
            recoveredTypeArgsCache[(closed, isExpanded)] = validated
            return validated
        }
        let ResolveCandidates = (methods IReadOnlyList[MethodInfo]) -> ClrOverloadResolution.Resolve(
            methods,
            argTypes,
            explicitTypeArgs,
            $scope.References!!.MapClrTypeToReferences,
            interpolatedStringArgs,
            if argumentNames.IsDefault {
                default(IReadOnlyList[string]?)
            } else {
                cast[IReadOnlyList[string]](argumentNames)
            },
            recoverTypeArgSymbols: recoverTypeArgSymbols,
            symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> MemberLookup
                .GetClrMethodParameterTypeSymbol(
                    GetOwner(method),
                    method,
                    index,
                    if method is MethodInfo info {
                        recoverTypeArgSymbols(info, isExpanded)
                    } else {
                        default(ImmutableArray[TypeSymbol?])
                    }
                ),
            constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(arguments),
            structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                arguments,
                nativeConversions: conversions
            ),
            erasedArgumentMismatchCheck: MakeErasedArgumentMismatchCheck(arguments),
            delegateArgumentCheck: MakeDelegateArgumentCheck(arguments),
            methodGroupInference: MakeMethodGroupInference(arguments, GetEffectiveArgumentClrTypeForOverloadResolution),
            methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments),
            explicitTypeArgIsGenuine: ClrOverloadResolution.BuildGenuineExplicitTypeArgFlags(typeArgSymbols),
            explicitTypeArgumentMismatchCheck: MakeExplicitTypeArgumentMismatchCheck(arguments, typeArgSymbols),
            symbolicArgTypes: symbolicArgTypes,
            symbolicArgumentConversionClassifier: (
                index int32,
                parameterType Type,
                parameter ParameterInfo,
                methodTypeArgs ImmutableArray[TypeSymbol?]
            ) -> MakeSymbolicArgumentConversionClassifier(
                arguments,
                nativeConversions: conversions,
                receiverType: GetOwner(parameter.Member),
                explicitMethodTypeArguments: typeArgSymbols,
                requireSubstitutedParameter: true
            )?(index, parameterType, parameter, methodTypeArgs),
            anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
            boundArguments: arguments
        )
        // One MethodInfo can represent several symbolic slots. Test each owner before deduplication.
        for var i = candidates.Count - 1; i >= 0; i-- {
            let candidate = candidates[i]
            if !ownerCollisions.TryGetValue(candidate, out var alternatives) {
                continue
            }
            let applicable = List[(Owner TypeSymbol, Targets[]TypeSymbol, Expanded bool)]()
            for owner in alternatives {
                owners[candidate] = owner
                recoveredTypeArgsCache.Clear()
                let slotResolution = ResolveCandidates([]MethodInfo{candidate})
                if slotResolution.Best is not{} method {
                    continue
                }
                let methodArguments = recoverTypeArgSymbols(method, slotResolution.IsExpanded)
                let parameters = method.GetParameters()
                let targets = [arguments.Length]TypeSymbol
                for var j = 0; j < arguments.Length; j++ {
                    let slot = if !slotResolution.ParameterMapping.IsDefault {
                        slotResolution.ParameterMapping[j]
                    } else if slotResolution.IsExpanded {
                        Math.Min(j, parameters.Length - 1)
                    } else {
                        j
                    }
                    let target = MemberLookup.GetClrMethodParameterTypeSymbol(owner, method, slot, methodArguments)
                    targets[j] = if slotResolution.IsExpanded && slot == parameters.Length - 1 {
                        VariadicCarriers.GetElementType(target)
                    } else {
                        target
                    }
                }
                applicable.Add((owner, targets, slotResolution.IsExpanded))
            }
            if applicable.Count == 0 {
                candidates.RemoveAt(i)
            } else {
                let surviving = List[TypeSymbol]()
                for slot in applicable {
                    var dominated = false
                    for other in applicable {
                        if object.ReferenceEquals(other.Targets, slot.Targets) {
                            continue
                        }
                        var better = false
                        var worse = false
                        for var j = 0; j < arguments.Length; j++ {
                            let comparison = OverloadResolver.CompareExtensionReceiverConversions(
                                conversions,
                                arguments[j].Type,
                                other.Targets[j],
                                slot.Targets[j]
                            )
                            better = better || comparison < 0
                            worse = worse || comparison > 0
                        }
                        if !worse && (better || (!other.Expanded && slot.Expanded)) {
                            dominated = true
                            break
                        }
                    }
                    if !dominated {
                        surviving.Add(slot.Owner)
                    }
                }
                if surviving.Count != 1 {
                    Diagnostics.ReportAmbiguousOverload(
                        ce.Location,
                        methodName,
                        applicable.Count,
                        applicable.Select(slot -> slot.Owner.Name)
                    )
                    result = BoundErrorExpression(ce)
                    return true
                }
                owners[candidate] = surviving[0]
            }
            recoveredTypeArgsCache.Clear()
        }
        let resolution = ResolveCandidates(candidates)
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                ce.Location,
                methodName,
                resolution.Ambiguous.Length,
                resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved {
            if resolution.MissingAssemblyReference is {} constrainedMissingRef {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    constrainedMissingRef.TypeName,
                    constrainedMissingRef.AssemblyName
                )
                result = BoundErrorExpression(ce)
                return true
            }
            if resolution.MissingConstraintMethod != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                    resolution.MissingConstraintMethod,
                    $scope.References,
                    out var constrainedMissingConstraint
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    constrainedMissingConstraint.TypeName,
                    constrainedMissingConstraint.AssemblyName
                )
                result = BoundErrorExpression(ce)
                return true
            }
            if resolution.MissingArgumentHierarchyType != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                    resolution.MissingArgumentHierarchyType,
                    $scope.References,
                    out var constrainedMissingArgHierarchy
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    constrainedMissingArgHierarchy.TypeName,
                    constrainedMissingArgHierarchy.AssemblyName
                )
                result = BoundErrorExpression(ce)
                return true
            }
            if ReportMissingMemberReference(true, nil) {
                result = BoundErrorExpression(ce)
                return true
            }
            if candidates.Count != 0 &&
                ownerCollisions.Count == 0 &&
                MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(object), methodName).Count == 0 &&
                !HasAnyExtensionCandidateForName(receiver.Type, methodName) &&
                TryReportSoleClrCandidateMismatch(
                    candidates,
                    arguments,
                    ce,
                    methodName,
                    argumentNames,
                    nil,
                    requireSubstitutedParameter: true,
                    getCandidateOwner: (method MethodInfo) -> GetOwner(method),
                    diagnosticTypeArguments: typeArgSymbols
                ) {
                result = BoundErrorExpression(ce)
                return true
            }
            return false
        }
        if resolution.Best is not{} method {
            return false
        }
        let constraintType = GetOwner(method)
        if constraintType == TypeSymbol.Error {
            return false
        }
        if ReportMissingMemberReference(false, if tp == nil { default(Type?) } else { method.DeclaringType }) {
            result = BoundErrorExpression(ce)
            return true
        }
        let parameters = method.GetParameters()
        let symbolicMethodTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
            method,
            recoverTypeArgSymbols(method, resolution.IsExpanded)
        )
        let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(constraintType, method, symbolicMethodTypeArgs)
        arguments = RebindInlineOutVarArguments(
            ce,
            arguments,
            method,
            resolution.ParameterMapping,
            constraintType,
            typeArgSymbols
        )
        let convertedArguments = BuildResolvedClrCallArguments(
            arguments,
            ce.Arguments,
            parameters,
            resolution.ParameterMapping,
            receiver,
            ce.Location,
            ce,
            ClrCallDelegateRebindMode.Full,
            out var prelude,
            out var updatedReceiver,
            method: method,
            symbolicMethodTypeArgs: symbolicMethodTypeArgs,
            receiverType: constraintType,
            parameterTypeOverrides: GetSubstitutedCallParameterOverrides(
                arguments,
                method,
                constraintType,
                symbolicMethodTypeArgs,
                resolution.ParameterMapping
            ),
            isExpanded: resolution.IsExpanded,
            checkConstrainedNullableArguments: tp != nil && !method.IsGenericMethod
        )
        let downstreamMapping = if resolution.IsExpanded {
            default(ImmutableArray[int32])
        } else {
            resolution.ParameterMapping
        }
        let orderedArgs = OverloadResolver.BuildOrderedCallArguments(
            convertedArguments,
            downstreamMapping,
            parameters,
            method: method,
            receiverType: constraintType,
            symbolicMethodTypeArgs: symbolicMethodTypeArgs,
            callerInfo: CallerInfo.ForClrCall(
                ce.Location,
                getCurrentFunction(),
                parameters,
                ce.Arguments,
                downstreamMapping
            )
        )
        let refKinds = ComputeArgumentRefKinds(parameters)
        overloads.ValidateRefArguments(orderedArgs, refKinds, methodName, ce.Location, parameters)
        let callReceiver = updatedReceiver ?? receiver
        if tp == nil && TryReportByRefLikeInheritedCall(callReceiver, method, ce.Location) {
            result = BoundErrorExpression(ce)
            return true
        }
        let call = BoundImportedInstanceCallExpression(
            ce,
            callReceiver,
            method,
            returnType,
            orderedArgs,
            refKinds,
            symbolicMethodTypeArgs,
            constrainedReceiverTypeParameter: tp,
            constrainedInterfaceType: constraintType
        )
        let dereferenced = ConversionClassifier.AutoDereferenceRefReturn(call)
        result = WrapWithHandlerPrelude(CompleteImportedSuspendingCall(dereferenced, method, ce.Location), prelude, ce)
        return true
    }

    /// Issue #4054: a constrained CLR dispatch through a type-parameter
    /// receiver still has to apply the USER-DEFINED implicit conversion a
    /// same-compilation argument needs to reach the parameter type. Without
    /// it the argument is pushed unconverted and the emitted call does not
    /// verify — `[StackUnexpected] [found value 'P.Celsius'][expected
    /// Double]` and three sibling shapes, measured.
    private func ApplySymbolicClrArgumentConversions(
        arguments ImmutableArray[BoundExpression],
        parameters []ParameterInfo,
        parameterMapping ImmutableArray[int32],
        method MethodInfo,
        constraintType TypeSymbol,
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?]
    ) ImmutableArray[BoundExpression] {
        var builder ImmutableArray[BoundExpression].Builder? = nil
        for var i = 0; i < arguments.Length; i++ {
            let argument = conversions.ResolveReboundSibling(arguments[i])
            if !object.ReferenceEquals(argument, arguments[i]) {
                builder ??= arguments.ToBuilder()
                builder[i] = argument
            }
            let parameterIndex = if parameterMapping.IsDefault { i } else { parameterMapping[i] }
            if parameterIndex >= parameters.Length || parameters[parameterIndex].ParameterType.IsByRef {
                continue
            }
            let targetType TypeSymbol? = MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                constraintType,
                method,
                parameterIndex,
                symbolicMethodTypeArgs
            ) ??
                MemberLookup.GetClrMethodParameterTypeSymbol(constraintType, method, parameterIndex)
            if argument.Type is not{} sourceType ||
                CallBindingHandleQueries.HasConcreteClrBacking(sourceType) ||
                !TypeSymbol.ContainsSameCompilationUserType(sourceType) ||
                targetType == nil ||
                targetType == TypeSymbol.Error {
                continue
            }
            // An open target keeps the unconverted `!0` slot. Issue #4321 / #6311: a source
            // operator targeting a constructed open container still runs.
            if TypeSymbol.ContainsTypeParameter(targetType) {
                if conversions.TryApplyContainerWaivingOperator(argument, targetType, out var waived) {
                    builder ??= arguments.ToBuilder()
                    builder[i] = waived
                } else if targetType.StripTopLevelReferenceNullability() is not TypeParameterSymbol &&
                    !Conversion.Classify(sourceType, targetType).IsImplicit &&
                    conversions.TryApplyUserDefinedImplicitArgumentConversion(argument, targetType, out var udc) {
                    builder ??= arguments.ToBuilder()
                    builder[i] = udc
                }
                continue
            }
            let conversion = Conversion.Classify(sourceType, targetType)
            var converted BoundExpression
            if conversion.IsImplicit && !conversion.IsStructuralProjection {
                converted = conversions.BindConversion(
                    argument.Syntax?.Location ?? default(TextLocation),
                    argument,
                    targetType
                )
            } else if !conversions.TryApplyUserDefinedImplicitArgumentConversion(argument, targetType, out converted) {
                continue
            }
            builder ??= arguments.ToBuilder()
            builder[i] = converted
        }
        return builder?.MoveToImmutable() ?? arguments
    }

    /// Issue #1550: binds a call to a universal (cref:object) instance
    /// member (`ToString`, `GetHashCode`, `Equals(object)`,
    /// `GetType`) dispatched through ANY type-parameter receiver, even one
    /// without a matching user/CLR constraint. The method is resolved against
    /// `typeof(object)`; the resulting
    /// (cref:BoundImportedInstanceCallExpression) carries the constrained
    /// type parameter (and a `null` constrained interface type,
    /// so the emitted `MemberRef` is parented at `System.Object`) so
    /// the emitter produces a verifiable
    /// `constrained. !!T callvirt System.Object::Method(...)` sequence.
    /// The `constrained.` prefix dispatches to any override for value,
    /// struct/enum-constrained and reference type parameters alike without a
    /// manual box.
    /// @param receiver The bound receiver (its type is the constrained type parameter).
    /// @param tp The receiver's type parameter.
    /// @param methodName The invoked method name.
    /// @param arguments The bound argument expressions.
    /// @param ce The originating call-expression syntax.
    /// @param argumentNames Optional named-argument labels in source order.
    /// @param result The bound constrained call on success.
    /// @returns `true` when a matching object member was found and bound.
    private func TryBindConstrainedObjectMemberCall(
        receiver BoundExpression,
        tp TypeParameterSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if ce.TypeArgumentList != nil {
            return false
        }
        let candidates = List[MethodInfo](
            MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(object), methodName)
        )
        if candidates.Count == 0 {
            return false
        }
        let argTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                // Issue #2347: defer an unresolved method-group argument (see
                // TryBindImportedExtensionCall) instead of failing outright.
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    return false
                }
            }
            argTypes[i] = t
        }
        // Issue #1812: `interpolatedStringArgs` is deliberately left null here.
        // Candidates are drawn only from `typeof(object)`'s public instance
        // methods (ToString, Equals(object), GetHashCode, GetType) — none
        // declares an IFormattable/FormattableString/handler parameter, so an
        // interpolated-string argument could never take the Tier-4
        // (ADR-0055) conversion path against any candidate here regardless of
        // the flag. Unlike imported constraint dispatch, this path
        // does run the full CLR parameter-conversion pass afterward, but that
        // fact is irrelevant given no candidate parameter shape could match.
        // Constant-narrowing is intentionally omitted for the same reason:
        // object members expose only zero parameters or Equals(object), never a
        // narrower integer parameter.
        let resolution = ClrOverloadResolution.Resolve(
            candidates,
            argTypes,
            nil,
            $scope.References!!.MapClrTypeToReferences,
            nil,
            if argumentNames.IsDefault {
                default(IReadOnlyList[string]?)
            } else {
                cast[IReadOnlyList[string]](argumentNames)
            }
        )
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                ce.Location,
                methodName,
                resolution.Ambiguous.Length,
                resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved {
            return false
        }
        if resolution.Best is not{} method {
            return false
        }
        let parameters = method.GetParameters()
        // A concrete object member has a concrete return type (string / int32 /
        // bool / System.Type). Resolve it nullable-obliviously: the receiver is
        // an erased type parameter (ADR-0004 / #313), so the BCL's `string?`
        // annotation on `object.ToString()` must not leak a spurious nullable
        // return into the generic context (which would reject the common
        // `func Show[T struct]() string -> v.ToString()` shape with GS0156).
        let returnType = ClrNullability.GetReturnTypeSymbol(method).StripToBareShape()
        // Unlike the CLR-interface path, the parameter of a matched object
        // member (e.g. Equals(object)) is a real System.Object, so a `T`-typed
        // argument must be boxed. Run the normal CLR conversion pass so the
        // emitter widens (boxes) the `!!T` value to object.
        let mapping = resolution.ParameterMapping
        let convertedArgs = conversions.BindClrParameterConversions(
            arguments,
            parameters,
            ce,
            mapping,
            method: method,
            receiverType: receiver.Type
        )
        let orderedArgs = OverloadResolver.BuildOrderedCallArguments(
            convertedArgs,
            mapping,
            parameters,
            method: method,
            receiverType: receiver.Type
        )
        let refKinds = ComputeArgumentRefKinds(parameters)
        result = BoundImportedInstanceCallExpression(
            ce,
            receiver,
            method,
            returnType,
            orderedArgs,
            refKinds,
            default(ImmutableArray[TypeSymbol?]),
            constrainedReceiverTypeParameter: tp,
            constrainedInterfaceType: nil
        )
        return true
    }

    /// Issue #2304: binds a call to a universal (cref:object) instance
    /// member (`ToString`, `GetHashCode`, `Equals(object)`,
    /// `GetType`) dispatched through an INTERFACE-typed receiver — either
    /// a source-declared (cref:InterfaceSymbol) (whose `ClrType` is
    /// still `null` at bind time) or an imported interface
    /// (an (cref:ImportedTypeSymbol) whose `ClrType.IsInterface` is
    /// `true`). Every interface implicitly derives from
    /// (cref:object) at the CLR/C# layer for member-access purposes —
    /// `Type.GetMethods()` on an interface type never reports it, though,
    /// so the shared CLR-instance-method enumeration (which walks only an
    /// interface's own transitive base interfaces) never finds these names and
    /// the call otherwise dead-ends at `GS0159`.
    /// @remarks Unlike (cref:TryBindConstrainedObjectMemberCall) (used for an
    /// erased type-parameter receiver), no `constrained.` prefix is
    /// needed here: an interface-typed receiver is ALWAYS a genuine managed
    /// reference at the CLR level (never an unboxed value), so a plain
    /// `callvirt System.Object::Method(...)` against that reference is
    /// already verifiable and dispatches to the runtime type's override.
    /// @param receiver The bound receiver (its static type is the interface).
    /// @param methodName The invoked method name.
    /// @param arguments The bound argument expressions.
    /// @param ce The originating call-expression syntax.
    /// @param argumentNames Optional named-argument labels in source order.
    /// @param result The bound call on success.
    /// @returns `true` when a matching object member was found and bound.
    private func TryBindInterfaceObjectMemberCall(
        receiver BoundExpression,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if ce.TypeArgumentList != nil {
            return false
        }
        let candidates = List[MethodInfo](
            MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(typeof(object), methodName)
        )
        if candidates.Count == 0 {
            return false
        }
        let argTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                // Issue #2347: defer an unresolved method-group argument (see
                // TryBindImportedExtensionCall) instead of failing outright.
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    return false
                }
            }
            argTypes[i] = t
        }
        // Constant-narrowing is intentionally omitted: the only object member
        // with an argument is Equals(object), so there is no narrower integer
        // parameter for §10.2.11 to target.
        let resolution = ClrOverloadResolution.Resolve(
            candidates,
            argTypes,
            nil,
            $scope.References!!.MapClrTypeToReferences,
            nil,
            if argumentNames.IsDefault {
                default(IReadOnlyList[string]?)
            } else {
                cast[IReadOnlyList[string]](argumentNames)
            }
        )
        if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved {
            return false
        }
        if resolution.Best is not{} method {
            return false
        }
        let parameters = method.GetParameters()
        // Read nullable-obliviously, as the object-member path above does: the
        // receiver is an erased type parameter.
        let returnType = ClrNullability.GetReturnTypeSymbol(method).StripToBareShape()
        let mapping = resolution.ParameterMapping
        let convertedArgs = conversions.BindClrParameterConversions(
            arguments,
            parameters,
            ce,
            mapping,
            method: method,
            receiverType: receiver.Type
        )
        let orderedArgs = OverloadResolver.BuildOrderedCallArguments(
            convertedArgs,
            mapping,
            parameters,
            method: method,
            receiverType: receiver.Type
        )
        let refKinds = ComputeArgumentRefKinds(parameters)
        result = BoundImportedInstanceCallExpression(
            ce,
            receiver,
            method,
            returnType,
            orderedArgs,
            refKinds,
            default(ImmutableArray[TypeSymbol?]),
            constrainedReceiverTypeParameter: nil,
            constrainedInterfaceType: nil
        )
        return true
    }

    private class ReshapedTokenAnchorWalker : BoundTreeWalker {
        private let visitedErrors HashSet[BoundErrorExpression] = HashSet[BoundErrorExpression](
            ReferenceEqualityComparer.Instance
        )

        override func VisitExpression(node BoundExpression?) {
            if node != nil && node.CalleeIdentifier == nil && node is not BoundConversionExpression {
                if node is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}, Operand: {} inner} &&
                    object.ReferenceEquals(node.Syntax, inner.Syntax) {
                    base.VisitExpression(node)
                    return
                }
                if node.Syntax is NameExpressionSyntax ne &&
                    !ne.IdentifierToken.IsMissing &&
                    !object.ReferenceEquals(ne.IdentifierToken.Parent, ne) {
                    node.CalleeIdentifier = ne.IdentifierToken
                } else if node.Syntax is AccessorExpressionSyntax{RightPart: NameExpressionSyntax rhs} &&
                    !rhs.IdentifierToken.IsMissing &&
                    !object.ReferenceEquals(rhs.IdentifierToken.Parent, rhs) {
                    node.CalleeIdentifier = rhs.IdentifierToken
                }
            }
            if node is BoundErrorExpression error && visitedErrors.Add(error) {
                if !error.FailedOperands.IsDefaultOrEmpty {
                    for operand in error.FailedOperands {
                        VisitExpression(operand)
                    }
                }
                if error.FailedReceiver is {} failedReceiver {
                    VisitExpression(failedReceiver)
                }
                if !error.FailedArguments.IsDefaultOrEmpty {
                    for failedArg in error.FailedArguments {
                        VisitExpression(failedArg)
                    }
                }
                if error.FailedCallee is {} failedCallee {
                    VisitExpression(failedCallee)
                }
                if !error.FailedChildren.IsDefaultOrEmpty {
                    for failedChild in error.FailedChildren {
                        VisitExpression(failedChild)
                    }
                }
            }
            base.VisitExpression(node)
        }
    }

    shared {
        /// Issue #2193: a delegate-reshaping implicit conversion (rank ≥
        /// (cref:ClrOverloadResolution.ImplicitConversionKind.LambdaToVoidDelegate)
        /// and ≤
        /// (cref:ClrOverloadResolution.ImplicitConversionKind.DelegateReturnNumericWidening))
        /// reshapes a G# function value to satisfy a differently-shaped or
        /// differently-named CLR delegate parameter (discarding a return value,
        /// widening/covarying a return type, or retargeting to a named delegate).
        /// These are the "worst"-ranked conversions and are the loose applicability
        /// that lets a same-named BCL instance method shadow an exact user extension.
        private func IsDelegateReshapingConversion(kind ClrOverloadResolution.ImplicitConversionKind) bool {
            return kind == ClrOverloadResolution.ImplicitConversionKind.LambdaToVoidDelegate ||
                kind == ClrOverloadResolution.ImplicitConversionKind.DelegateReturnCovariance ||
                kind == ClrOverloadResolution.ImplicitConversionKind.DelegateStructuralMatch ||
                kind == ClrOverloadResolution.ImplicitConversionKind.DelegateReturnNumericWidening
        }

        /// Issue #2193: classifies each supplied argument against the corresponding
        /// parameter of a resolved CLR candidate and returns the <em>worst</em>
        /// (highest-ordinal) implicit-conversion rank across all arguments. Returns
        /// (cref:ClrOverloadResolution.ImplicitConversionKind.None) when the
        /// arities do not line up positionally (the candidate matched in an expanded
        /// / named / defaulted form this cheap check cannot reason about, so the
        /// tie-break is skipped and the instance method keeps winning).
        private func ComputeClrCandidateWorstConversionRank(
            candidate MethodInfo,
            argTypes []Type?
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            let parameters = candidate.GetParameters()
            if parameters.Length != argTypes.Length {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            var worst = ClrOverloadResolution.ImplicitConversionKind.Identity
            for var i = 0; i < argTypes.Length; i++ {
                let kind = ClrOverloadResolution.ClassifyImplicit(parameters[i].ParameterType, argTypes[i])
                if kind == ClrOverloadResolution.ImplicitConversionKind.None {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if int32(kind) > int32(worst) {
                    worst = kind
                }
            }
            return worst
        }

        /// Issue #3880 / #6206: reshapes a bracketed type-argument list
        /// into index expressions when every item has an expression-compatible
        /// name/access/index shape (`i`, `a.b`, `jobs[i]`, `i, j`).
        /// Everything a type clause can spell that an index expression cannot
        /// (`T?`, `[]T`, `List[T?]`, a tuple, a function type) returns `false`.
        internal func CanConvertTypeArgumentsToIndices(typeArgumentList TypeArgumentListSyntax?) bool {
            return typeArgumentList is {} bracketed &&
                TryConvertSeparatedTypeArgumentsToIndices(bracketed.Arguments, out _)
        }

        internal func TryConvertSeparatedTypeArgumentsToIndices(
            typeArgs GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax],
            out indices GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax]
        ) bool {
            indices = default(GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax])
            if typeArgs.Count == 0 {
                return false
            }
            let withSeparators = typeArgs.GetWithSeparators()
            let nodesAndSeparators = ImmutableArray.CreateBuilder[SyntaxNode](withSeparators.Length)
            for node in withSeparators {
                if node is SyntaxToken separatorToken {
                    nodesAndSeparators.Add(separatorToken)
                } else if node is TypeClauseSyntax argClause &&
                    TryConvertTypeClauseToIndexExpression(argClause, out var argExpr) {
                    nodesAndSeparators.Add(argExpr)
                } else {
                    return false
                }
            }
            indices = GSharp
                .Core
                .CodeAnalysis
                .Syntax
                .SeparatedSyntaxList[ExpressionSyntax](nodesAndSeparators.ToImmutable())
            return true
        }

        private func TryConvertTypeClauseToIndexExpression(
            clause TypeClauseSyntax,
            @NotNullWhen(true) out expr ExpressionSyntax?
        ) bool {
            expr = nil
            if clause.Identifier is not{} headIdentifier ||
                headIdentifier.IsMissing ||
                clause.ReadOnlySliceModifier != nil ||
                clause.ReadOnlySpanModifier != nil ||
                clause.ReadOnlyManagedModifier != nil ||
                clause.IsArray ||
                clause.IsNullable ||
                clause.IsArrayNullable ||
                clause.IsParenthesizedNullable ||
                clause.TupleElementNameToken != nil ||
                clause.IsTuple ||
                clause.IsFunction ||
                clause.IsFunctionPointer ||
                clause.IsMap ||
                clause.IsChannel ||
                clause.IsSequence ||
                clause.AsyncModifier != nil ||
                clause.IsPointer {
                return false
            }
            let tree = clause.SyntaxTree
            var current ExpressionSyntax = NameExpressionSyntax(tree, headIdentifier)
            for var segmentIndex = 0; segmentIndex < clause.SegmentCount; segmentIndex++ {
                if segmentIndex > 0 {
                    let dot = clause.QualifierDotTokens[segmentIndex - 1]
                    let segIdentifier = clause.QualifierIdentifierTokens[segmentIndex - 1]
                    if segIdentifier.IsMissing {
                        return false
                    }
                    let segName = NameExpressionSyntax(tree, segIdentifier)
                    current = AccessorExpressionSyntax(tree, current, dot, segName)
                }
                if clause.SegmentHasTypeArguments(segmentIndex) {
                    if clause.GetSegmentTypeArguments(segmentIndex) is not{} segArgs ||
                        segArgs.Count == 0 ||
                        !clause.GetSegmentTypeArgumentBrackets(
                            segmentIndex,
                            out var openBracket,
                            out var closeBracket
                        ) ||
                        !TryConvertSeparatedTypeArgumentsToIndices(segArgs, out var indexList) {
                        return false
                    }
                    current = IndexExpressionSyntax(tree, current, openBracket!!, indexList, closeBracket!!)
                }
            }
            expr = current
            return true
        }

        internal func AnchorReshapedCalleeIdentifiers(bound BoundExpression) {
            ReshapedTokenAnchorWalker().VisitExpression(bound)
        }

        /// Issue #3880: whether [`receiverType`](paramref) has a readable
        /// VALUE member (field or property) named [`memberName`](paramref) —
        /// the precondition for reading `receiver.Member[i](args)` as
        /// indexer-then-invoke rather than as a generic method call.
        /// @param receiverType The receiver's type.
        /// @param memberName The member name at the call site.
        /// @returns `true` when such a member exists.
        private func HasCallableIndexableValueMember(receiverType TypeSymbol, memberName string) bool {
            if receiverType is StructSymbol structSymbol {
                for current in structSymbol.GetHierarchy() {
                    if current.TryGetField(memberName, out _) {
                        return true
                    }
                }
            }
            if TypeMemberModel.TryGetPropertyWithOwner(receiverType, memberName, out var property, out _) &&
                property != nil &&
                property.HasGetter == true {
                return true
            }
            // Issue #3880: the parser ambiguity this recovery exists for is
            // receiver-AGNOSTIC — `x.Callbacks[key]()` reads identically whether
            // `Callbacks` is declared in this compilation or comes from a
            // referenced assembly. Recognising only source members would make the
            // feature work or not purely by where the receiver was declared, which
            // is not something a user can reason about from the call site. So the
            // imported CLR field/property shapes are recognised on the same terms
            // TryBindClrDelegateMemberInvocation uses: a readable non-indexer
            // property first, then a field.
            return CallBindingHandleQueries.ImportedTypeHasReadablePropertyOrField(
                receiverType,
                memberName,
                references: nil
            )
        }

        /// Issue #1423: projects a user-declared class to the implemented CLR
        /// interface best suited to drive extension-method receiver matching and
        /// generic inference. Prefers an implemented interface that is, or extends,
        /// `IEnumerable<T>` (so LINQ-style extensions whose `this`
        /// self-parameter is `IEnumerable<TSource>` bind and infer
        /// `TSource`), choosing the most-derived such interface so any
        /// methods declared on the richer interface remain reachable. Falls back to
        /// the first implemented CLR interface so non-collection extensions can
        /// still match an interface receiver.
        ///
        /// Issue #3745: the same projection is reused for ORDINARY arguments by
        /// (cref:TryProjectUserClassArgumentInterfaces), but only after
        /// overload resolution has already failed with the erased shapes.
        /// @param userClass The user-declared class receiver or argument.
        /// @param clrInterface The projected CLR interface type, on success.
        /// @returns `true` when an implemented CLR interface was found.
        internal func TryProjectUserClassReceiverInterface(
            userClass StructSymbol,
            @NotNullWhen(true) out clrInterface Type?,
            references ReferenceResolver? = nil
        ) bool {
            clrInterface = nil
            if userClass.ImplementedClrInterfaces.IsDefaultOrEmpty {
                return false
            }
            var firstInterface Type? = nil
            var bestEnumerable Type? = nil
            for implemented in userClass.ImplementedClrInterfaces {
                let clr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    implemented,
                    references,
                    allowSymbolicErasure: true
                )
                if clr == nil || !clr.IsInterface {
                    continue
                }
                firstInterface ??= clr
                // A generic collection interface (IReadOnlyCollection<T>,
                // ICollection<T>, IList<T>, IEnumerable<T>, …) exposes
                // IEnumerable<T> through its base interfaces, letting overload
                // resolution recover the element type. Prefer the most-derived
                // such interface (the one whose interface set is largest).
                if ImplementsGenericEnumerable(clr) &&
                    (bestEnumerable == nil || SafeInterfaceCount(clr) > SafeInterfaceCount(bestEnumerable)) {
                    bestEnumerable = clr
                }
            }
            clrInterface = bestEnumerable ?? firstInterface
            return clrInterface != nil
        }

        /// Issue #3745: rewrites, IN PLACE, every argument slot holding a
        /// user-declared class that erased to `System.Object` so it carries the
        /// implemented imported interface instead. An imported generic method whose
        /// type parameter occurs solely inside an interface-typed parameter — e.g.
        /// `MethodDefinition.DecodeSignature<TType, TGenericContext>(
        /// ISignatureTypeProvider<TType, TGenericContext>, TGenericContext)`
        /// called with a G#-declared `NameSignatureProvider :
        /// ISignatureTypeProvider[string, object]` — gets no bound at all from an
        /// `object` argument, so inference fails and the call reports
        /// `GS0159 Cannot find function`.
        ///
        /// This runs ONLY after resolution with the erased shapes has already
        /// failed. The `object` ride-through is load-bearing on its own — it is
        /// what makes a parameter whose type is an erased type parameter applicable
        /// (issue #2840's `Do(ctx T, …)` on an imported `Jobb[T]`) — so a
        /// caller must restore the original vector when the retry does not resolve.
        /// @param arguments The bound arguments, positionally aligned with [`argTypes`](paramref).
        /// @param argTypes The CLR argument-type vector, rewritten in place.
        /// @returns `true` when at least one slot was rewritten.
        private func TryProjectUserClassArgumentInterfaces(
            arguments ImmutableArray[BoundExpression],
            argTypes []Type?,
            references ReferenceResolver? = nil
        ) bool {
            var projected = false
            for var i = 0; i < arguments.Length && i < argTypes.Length; i++ {
                if arguments[i].Type is not StructSymbol{IsClass: true} userClass ||
                    argTypes[i] is not{} erased ||
                    !erased.IsSameAs(typeof(object)) ||
                    !TryProjectUserClassReceiverInterface(userClass, out var clrInterface, references) {
                    continue
                }
                argTypes[i] = clrInterface
                projected = true
            }
            return projected
        }

        private func ImplementsGenericEnumerable(clr Type) bool {
            if clr.IsGenericType &&
                clr.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IEnumerable`1" {
                return true
            }
            try {
                for iface in clr.GetInterfaces() {
                    if iface.IsGenericType &&
                        iface.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IEnumerable`1" {
                        return true
                    }
                }
            } catch (Exception) {
                // Cross-context (MLC) types may throw on GetInterfaces(); ignore.
            }
            return false
        }

        private func SafeInterfaceCount(clr Type) int32 {
            try {
                return clr.GetInterfaces().Length
            } catch (Exception) {
                return 0
            }
        }

        /// Issue #658: determines whether a user-defined G# class argument (identified
        /// by its surrogate CLR type in [`argTypes`](paramref)) implements the
        /// specified CLR [`target`](paramref) interface. Used as the
        /// `supplementaryInterfaceCheck` argument to
        /// (cref:ClrOverloadResolution.Resolve{T}) during overload resolution for
        /// calls that include user-class arguments.
        private func IsUserClassAssignableToInterface(
            boundArguments ImmutableArray[BoundExpression].Builder,
            argTypes []Type?,
            source Type,
            target Type
        ) bool {
            for var i = 0; i < boundArguments.Count; i++ {
                if !ClrTypeUtilities.AreSame(argTypes[i], source) {
                    continue
                }
                if boundArguments[i].Type is StructSymbol{IsClass: true} ss {
                    if UserClassImplementsInterface(ss, target) {
                        return true
                    }
                }
            }
            return false
        }

        /// Issue #658: checks whether a user-defined G# class (or any of its base
        /// classes) declares implementation of the specified CLR interface.
        internal func UserClassImplementsInterface(ss StructSymbol, target Type) bool ->
        CallBindingHandleQueries.UserClassImplementsReflectionInterface(ss, target)

        /// Issue #658: variant of (cref:IsUserClassAssignableToInterface) that
        /// works with (cref:ImmutableArray{T}) arguments (used by instance
        /// method call paths).
        internal func IsUserClassAssignableToInterfaceFromArgs(
            boundArguments ImmutableArray[BoundExpression],
            argTypes []Type?,
            source Type,
            target Type,
            argumentOffset int32 = 0
        ) bool {
            for var i = 0; i < boundArguments.Length; i++ {
                if !ClrTypeUtilities.AreSame(argTypes[i + argumentOffset], source) {
                    continue
                }
                let rawType = boundArguments[i].Type.UnwrapAnyNullability()
                if rawType is StructSymbol{IsClass: true} ss {
                    if UserClassImplementsInterface(ss, target) {
                        return true
                    }
                }
            }
            return false
        }

        /// ADR-0091 / issue #757: returns true when [`enclosingType`](paramref)
        /// (or any of its base classes) implements [`ifaceSym`](paramref) with
        /// matching constructed type arguments.
        private func EnclosingTypeImplements(enclosingType StructSymbol, ifaceSym InterfaceSymbol) bool {
            for t in enclosingType.GetHierarchy() {
                for iface in t.Interfaces {
                    for candidate in iface.SelfAndAllBaseInterfaces() {
                        if object.ReferenceEquals(candidate, ifaceSym) ||
                            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(candidate, ifaceSym) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func EnclosingTypeImplementsClrInterface(
            enclosingType StructSymbol,
            target TypeSymbol,
            references ReferenceResolver? = nil
        ) bool {
            let targetIsSymbolic = MemberLookup.TryGetSymbolicClrGenericInterface(target, out _, out _)
            let targetClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                target,
                references,
                allowSymbolicErasure: true
            )
            for t in enclosingType.GetHierarchy() {
                for (symbolic, concrete) in DeclarationBinder.EnumerateClrInterfaceClosure(t) {
                    if symbolic != nil &&
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(symbolic, target) {
                        return true
                    }
                    if concrete != nil &&
                        !targetIsSymbolic &&
                        (
                            (targetClr != nil && ClrTypeUtilities.AreSame(concrete, targetClr)) ||
                                ConversionMetadataHelpers.SymbolMatchesReflectionType(target, concrete)
                        ) {
                        return true
                    }
                }
                if t.ImportedBaseType is {} impBase {
                    if MemberLookup.TryGetSymbolicClrGenericInterface(impBase, out var openBase, out var baseArgs) {
                        for baseIface in ClrTypeUtilities.SafeGetInterfaces(openBase) {
                            let projected = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                                baseIface,
                                openBase,
                                baseArgs,
                                NullabilityFreeReason.TypeStructure
                            )
                            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(projected, target) {
                                return true
                            }
                        }
                    } else if !targetIsSymbolic &&
                        (
                            ConversionMetadataHelpers.IsHandleBackedType(impBase) ||
                                ConversionMetadataHelpers.IsHandleBackedType(target)
                        ) &&
                        ConversionMetadataHelpers.IsMetadataAssignableTo(impBase, target) {
                        return true
                    } else if !targetIsSymbolic &&
                        MemberLookupHandleQueries.TryGetLegacyClrType(impBase, out var impBaseClr) &&
                        targetClr != nil &&
                        ClrTypeUtilities.ImplementsInterfaceByName(impBaseClr, targetClr) {
                        return true
                    }
                }
            }
            return false
        }

        /// Issue #4392: the instance call inside a completed suspending call, the
        /// operand of the implicit await or the argument of the blocking bridge
        /// that (cref:CompleteSuspendingCall) produced.
        /// @param completed The bound call as overload resolution returned it.
        /// @returns The inner instance call, or `null` when [`completed`](paramref) is not a completed
        /// suspending instance call.
        private func TryGetCompletedSuspendingInstanceCall(
            completed BoundExpression
        ) BoundUserInstanceCallExpression? -> switch completed {
            case BoundAwaitExpression{Expression: BoundUserInstanceCallExpression awaited}: awaited
            case bridge is BoundImportedCallExpression when LockRegions.IsBlockingBridge(bridge) &&
                bridge.Arguments[0] is BoundUserInstanceCallExpression bridged: bridged
            default: default(BoundUserInstanceCallExpression?)
        }

        /// Issue #1260: a readable display name for a CLR base type used in base-call member-not-found
        /// diagnostics.
        private func ClrTypeDisplayName(clrType Type?) string -> clrType?.Name ?? "object"

        /// Issue #1260: returns the CLR base type whose inherited instance members a
        /// `base.Member` access resolves against. Walks the GSharp base-class
        /// chain from [`from`](paramref) to the topmost user class and returns
        /// that class's imported/BCL base ((cref:StructSymbol.ImportedBaseType)),
        /// defaulting to `typeof(object)` when no class in the chain declares an
        /// imported base.
        /// @param from The GSharp class to start walking from.
        /// @returns The CLR base type for inherited-member lookup.
        private func ResolveClrBaseSearchType(from StructSymbol, references ReferenceResolver? = nil) Type {
            for current in from.GetHierarchy() {
                let clr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    current.ImportedBaseType,
                    references,
                    allowSymbolicErasure: true
                )
                if clr != nil {
                    return clr
                }
            }
            return typeof(object)
        }

        /// Issue #986: returns true when [`candidate`](paramref) is a base
        /// class of [`derived`](paramref) (compared by definition identity to
        /// allow constructed generics).
        private func IsBaseClassOf(derived StructSymbol, candidate StructSymbol) bool {
            let candidateDef = candidate.Definition ?? candidate
            let chain = derived.GetHierarchy()
            for var level = 1; level < chain.Count; level++ {
                let current = chain[level]
                let currentDef = current.Definition ?? current
                if object.ReferenceEquals(currentDef, candidateDef) || object.ReferenceEquals(current, candidate) {
                    return true
                }
            }
            return false
        }

        private func CaptureExpandedArgumentLocations(
            call CallExpressionSyntax,
            argumentCount int32,
            parameterMapping ImmutableArray[int32],
            parameterCount int32,
            receiverArgCount int32,
            isExpanded bool
        ) ImmutableArray[TextLocation?] {
            if !isExpanded || parameterMapping.IsDefault {
                return default(ImmutableArray[TextLocation?])
            }
            let locations = ImmutableArray.CreateBuilder[TextLocation?](parameterCount)
            locations.Count = parameterCount
            for var i = receiverArgCount; i < argumentCount && i < parameterMapping.Length; i++ {
                let sourceIndex = i - receiverArgCount
                let parameterIndex = parameterMapping[i]
                if sourceIndex < call.Arguments.Count && parameterIndex < parameterCount - 1 {
                    locations[parameterIndex] = call.Arguments[sourceIndex].Location
                }
            }
            return locations.MoveToImmutable()
        }
    }
}
