// <copyright file="ExpressionBinder.Access.MemberLookup.cs" company="GSharp">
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
import GSharp.Core.CodeAnalysis.Emit
import System.Globalization
import System.Threading

internal partial class ExpressionBinder {
    /// Issue #3887: the single chokepoint every member access, method call,
    /// index and null-conditional step routes through. When the receiver's type
    /// is ALREADY (cref:TypeSymbol.Error), the lookup below cannot
    /// succeed and will report `GS0158 Cannot find member` /
    /// `GS0159 Cannot find function` naming a member that usually exists
    /// on the type the user actually meant. The receiver can only be
    /// error-typed downstream of an expression that was already diagnosed, so
    /// those two reports are provably redundant with that first diagnostic —
    /// and they dominate triage: one bad argument was measured producing
    /// sixteen of them, all naming reflection surface, on a wall with no
    /// reflection defect in it.
    ///
    /// The suppression deliberately keys off the receiver's TYPE rather than
    /// its node kind. The binder already short-circuited on a
    /// (cref:BoundErrorExpression) node, but node identity is exactly
    /// what a binding loses: once the poison flows through a local
    /// (`let loaded = broken()`) the receiver is an ordinary variable
    /// reference that merely HAS the error type. Keying off the type makes the
    /// suppression survive inference.
    ///
    /// The lookup still RUNS and the diagnostic is still ADDED to the bag —
    /// only its visibility changes. Suppression here must alter which
    /// diagnostics are emitted and never what binds; see
    /// (cref:DiagnosticBag.SuppressMemberLookupCascadeIn{T}) for the two
    /// narrower-looking designs that violate that and the session tests that
    /// caught each of them.
    private func BindAccessorStep(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        rightPart ExpressionSyntax,
        receiverSyntax ExpressionSyntax? = nil,
        receiverStart int32? = nil
    ) BoundExpression {
        // Issue #4986: a smart cast narrows `n int32?` to `int32`, but C# code
        // and G# code written before `?:` narrowed (#4964) reads the guarded
        // value through `Nullable<T>`'s own members: `n.Value`,
        // `n.HasValue`, `n.GetValueOrDefault()`. When the narrowed type has
        // no member of that name, bind the member against the original
        // `Nullable<T>` storage instead. This is the one place that decides it
        // for every narrowing region (if-statement, if-expression, `?:`,
        // early exit), because they all build the receiver with
        // `BuildNarrowedRead`. The decision looks the name up without
        // binding anything, so the member and its arguments are bound once:
        // any member of that name the narrowed type has (a struct's own
        // `Value`, an overload that turns out inapplicable, an applicable
        // extension) keeps the narrowed binding and its diagnostics.
        let narrowingUnwrap = receiver as BoundUnaryExpression
        let headToken = AccessorHeadToken(rightPart, out var callSyntax)
        let startedLiteralCache = callSyntax != nil &&
            receiver?.Type.StripTopLevelPlatform() is StructSymbol owner &&
            !MetadataTypeSymbolQueries.IsImportedAggregate(owner) &&
            binderCtx.BeginCallLiteralCache(callSyntax)
        try {
            if narrowingUnwrap != nil &&
                narrowingUnwrap.IsNarrowingUnwrap &&
                headToken != nil &&
                NullableOnlyMemberNames.Contains(headToken.ValueText) &&
                !NarrowedTypeMayHaveMember(narrowingUnwrap.Type, headToken.ValueText, callSyntax) {
                return BindAccessorStepOnReceiver(
                    narrowingUnwrap.Operand,
                    classSymbol,
                    rightPart,
                    receiverSyntax,
                    receiverStart
                )
            }
            return BindAccessorStepOnReceiver(receiver, classSymbol, rightPart, receiverSyntax, receiverStart)
        } finally {
            binderCtx.EndRetriedBindingCaches(startedLiteralCache)
        }
    }

    /// Issue #4986: whether [`type`](paramref), the narrowed type of a
    /// value-type nullable read, may have a member named
    /// [`name`](paramref) that a member access would bind to: an instance or
    /// static member of the type, its interfaces or constraints, or an
    /// extension (source or imported) whose receiver can take it. Nothing is
    /// bound. When the shape is not known well enough to rule a member out,
    /// the answer is `true`, which keeps the narrowed binding.
    /// @param type The narrowed type.
    /// @param name The member name.
    /// @param callSyntax The unbound call, or `nil` for a method group.
    /// @returns `false` only when no member of that name can apply.
    private func NarrowedTypeMayHaveMember(type TypeSymbol, name string, callSyntax CallExpressionSyntax?) bool {
        for ext in $scope.TryLookupExtensionFunctions(type, name) {
            if ext.Parameters.Length > 0 && !ext.Parameters[0].Type.IsStatedNullable {
                return true
            }
        }
        if ImportedExtensionMayApply(type, name, callSyntax) {
            return true
        }
        switch type {
            case tupleType is TupleTypeSymbol {
                return TryGetTupleElementIndex(name, tupleType, out _) ||
                    ClrTypeMayHaveMember(TupleTypeSymbol.GetOpenClrType(Math.Min(tupleType.Arity, 8)), name)
            }
            case structType is StructSymbol {
                return StructMayHaveMember(structType, name)
            }
            case _ is EnumSymbol {
                return ClrTypeMayHaveMember(typeof(System.Enum), name)
            }
            case typeParameter is TypeParameterSymbol {
                return TypeParameterMayHaveMember(typeParameter, name)
            }
        }
        let clrType = ClrOverloadResolution.GetEffectiveExtensionReceiverClrType(type)
        if clrType == nil {
            return true
        }
        return ClrTypeMayHaveMember(clrType, name)
    }

    private func StructMayHaveMember(structType StructSymbol, name string) bool {
        if structType.Fields.Any((field FieldSymbol) -> field.Name == name) ||
            structType.StaticFields.Any((field FieldSymbol) -> field.Name == name) ||
            structType.ConstFields.Any((field FieldSymbol) -> field.Name == name) ||
            structType.Properties.Any((property PropertySymbol) -> property.Name == name) ||
            structType.StaticProperties.Any((property PropertySymbol) -> property.Name == name) ||
            structType.Methods.Any((method FunctionSymbol) -> method.Name == name) ||
            structType.StaticMethods.Any((method FunctionSymbol) -> method.Name == name) ||
            structType.Events.Any((event_ EventSymbol) -> event_.Name == name) ||
            structType.StaticEvents.Any((event_ EventSymbol) -> event_.Name == name) {
            return true
        }
        for interfaceType in structType.Interfaces {
            if InterfaceMayHaveMember(interfaceType, name) {
                return true
            }
        }
        for clrInterface in structType.ImplementedClrInterfaces {
            let clrInterfaceType = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                clrInterface,
                $scope.References,
                allowSymbolicErasure: true
            )
            if clrInterfaceType == nil || ClrTypeMayHaveMember(clrInterfaceType, name) {
                return true
            }
        }
        return ClrTypeMayHaveMember(typeof(System.ValueType), name)
    }

    private func InterfaceMayHaveMember(interfaceType InterfaceSymbol, name string) bool {
        if interfaceType.Methods.Any((method FunctionSymbol) -> method.Name == name) ||
            interfaceType.StaticMethods.Any((method FunctionSymbol) -> method.Name == name) ||
            interfaceType.Properties.Any((property PropertySymbol) -> property.Name == name) ||
            interfaceType.Events.Any((event_ EventSymbol) -> event_.Name == name) {
            return true
        }
        for baseInterface in interfaceType.BaseInterfaces {
            if InterfaceMayHaveMember(baseInterface, name) {
                return true
            }
        }
        return false
    }

    private func TypeParameterMayHaveMember(typeParameter TypeParameterSymbol, name string) bool {
        if typeParameter.InterfaceConstraint is InterfaceSymbol interfaceConstraint &&
            InterfaceMayHaveMember(interfaceConstraint, name) {
            return true
        }
        for constraint in[]TypeSymbol? {typeParameter.ClrInterfaceConstraint, typeParameter.ClassConstraint} {
            if constraint != nil {
                let constraintClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    constraint,
                    $scope.References,
                    allowSymbolicErasure: true
                )
                if constraintClr == nil || ClrTypeMayHaveMember(constraintClr, name) {
                    return true
                }
            }
        }
        if typeParameter.TypeParameterBound is TypeParameterSymbol bound && TypeParameterMayHaveMember(bound, name) {
            return true
        }
        return ClrTypeMayHaveMember(typeof(System.ValueType), name)
    }

    private func ClrTypeMayHaveMember(clrType Type, name string) bool {
        try {
            var lookupType = clrType
            let references = $scope.References
            if references != nil && references.TryGetMemberLookupType(clrType, out var targetLookupType) {
                lookupType = targetLookupType
            }
            let flags = BindingFlags.Public |
            BindingFlags.NonPublic |
            BindingFlags.Instance |
            BindingFlags.Static |
            BindingFlags.FlattenHierarchy
            if lookupType.GetMember(name, flags).Length > 0 {
                return true
            }
            for interfaceType in lookupType.GetInterfaces() {
                if interfaceType.GetMember(name, flags).Length > 0 {
                    return true
                }
            }
            return false
        } catch (ex Exception) when !(ex is OutOfMemoryException) {
            return true
        }
    }

    private func ImportedExtensionMayApply(type TypeSymbol, name string, callSyntax CallExpressionSyntax?) bool {
        let argumentCount = if callSyntax != nil && callSyntax.TypeArgumentList == nil {
            callSyntax.Arguments.Count
        } else {
            default(int32?)
        }
        let argumentNames = if callSyntax != nil && callSyntax.TypeArgumentList == nil {
            BuildDeferredArgumentNames(callSyntax, 1)
        } else {
            default(IReadOnlyList[string?]?)
        }
        let probes = GetImportedExtensionProbeReceivers(type)
        let isSymbolicReceiver = ClrOverloadResolution.GetEffectiveExtensionReceiverClrType(type) == nil ||
            TypeSymbol.ContainsSameCompilationUserType(type)
        for candidate in this.memberLookup.CollectImportedExtensionMethods(name) {
            try {
                if isSymbolicReceiver {
                    if SymbolicExtensionCandidateMayApply(candidate, type, probes, argumentCount, argumentNames) {
                        return true
                    }
                    continue
                }
                for probe in probes {
                    if ClrOverloadResolution.MayAcceptExtensionReceiver(
                        candidate,
                        probe,
                        argumentCount,
                        argumentNames
                    ) {
                        return true
                    }
                }
            } catch (ex Exception) when !(ex is OutOfMemoryException) {
                return true
            }
        }
        return false
    }

    private func SymbolicExtensionCandidateMayApply(
        candidate MethodInfo,
        type TypeSymbol,
        probes List[TypeSymbol],
        argumentCount int32?,
        argumentNames IReadOnlyList[string?]?
    ) bool {
        let parameters = candidate.GetParameters()
        if parameters.Length == 0 {
            return false
        }
        if argumentCount is {} count {
            let isParams = parameters[parameters.Length - 1].IsDefined(typeof(ParamArrayAttribute), false)
            let maxUserArgs = if isParams { int32.MaxValue } else { parameters.Length - 1 }
            let fixedUpper = if isParams { parameters.Length - 1 } else { parameters.Length }
            var minUserArgs = 0
            for var i = 1; i < fixedUpper; i++ {
                if !parameters[i].IsOptional {
                    minUserArgs = i
                }
            }
            if count < minUserArgs || count > maxUserArgs {
                return false
            }
        }
        if argumentNames != nil &&
            !ClrOverloadResolution.TryBuildNamedArgumentReordering(
                candidate,
                argumentNames.Count,
                argumentNames,
                out _
            ) &&
            !ClrOverloadResolution.TryBuildNamedArgumentReordering(
                candidate,
                argumentNames.Count,
                argumentNames,
                isExpanded: true,
                out _
            ) {
            return false
        }
        var parameterType = parameters[0].ParameterType
        if parameterType.IsByRef {
            parameterType = parameterType.GetElementType() ?? parameterType
        }
        if parameterType.IsGenericParameter {
            let erasedCarrier = if type is EnumSymbol { typeof(int32) } else { typeof(object) }
            return ClrOverloadResolution.AllExtensionTypeParametersMayBeInferred(
                candidate,
                parameterType,
                []Type{parameterType},
                argumentCount,
                argumentNames,
                out _
            ) &&
                ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(parameterType, erasedCarrier, type)
        }
        for probe in probes {
            if ClrOverloadResolution.MayAcceptExtensionReceiver(candidate, probe, argumentCount, argumentNames) {
                return true
            }
        }
        return false
    }

    private func GetImportedExtensionProbeReceivers(type TypeSymbol) List[TypeSymbol] {
        let probes = List[TypeSymbol]()
        switch type {
            case structType is StructSymbol {
                let baseClr = if structType.IsClass {
                    GetInheritedClrBaseType(structType) ?? typeof(object)
                } else {
                    typeof(System.ValueType)
                }
                probes.Add(TypeSymbol.FromClrTypeWithoutNullability(baseClr, NullabilityFreeReason.TypeStructure))
                for clrInterface in structType.ImplementedClrInterfaces {
                    probes.Add(clrInterface)
                }
            }
            case _ is EnumSymbol {
                probes.Add(
                    TypeSymbol.FromClrTypeWithoutNullability(typeof(System.Enum), NullabilityFreeReason.TypeStructure)
                )
            }
            case typeParameter is TypeParameterSymbol {
                let baseClr = if typeParameter.HasValueTypeConstraint {
                    typeof(System.ValueType)
                } else {
                    typeof(object)
                }
                probes.Add(TypeSymbol.FromClrTypeWithoutNullability(baseClr, NullabilityFreeReason.TypeStructure))
                if typeParameter.ClrInterfaceConstraint is {} clrInterface {
                    probes.Add(clrInterface)
                }
                if typeParameter.ClassConstraint is {} classConstraint {
                    probes.Add(classConstraint)
                }
            }
            default {
                probes.Add(type)
            }
        }
        return probes
    }

    private func BindAccessorStepOnReceiver(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        rightPart ExpressionSyntax,
        receiverSyntax ExpressionSyntax?,
        receiverStart int32?
    ) BoundExpression {
        var receiver = receiver
        var result = BindAccessorStepAfterPlatformReceiverCheck(
            CheckPlatformReceiver(receiver, receiverSyntax?.Location ?? rightPart.Location),
            if classSymbol == nil { default(ImportedClassSymbol?) } else { WithFamilyAccess(classSymbol) },
            rightPart,
            receiverSyntax,
            receiverStart
        )
        let unwrappedResult = UnwrapTransparentMemberResult(result)
        if receiver != nil &&
            binderCtx.TryGetNarrowedAccessPath(receiver, out var receiverPath, out _) &&
            TryGetDeclaredReceiver(receiverPath, receiver) is {} declaredCallReceiver &&
            rightPart is CallExpressionSyntax callSyntax &&
            unwrappedResult is BoundUserInstanceCallExpression call &&
            FindDeclaredMethod(
                declaredCallReceiver.Type,
                callSyntax.Identifier.ValueText,
                call.Method,
                receiver.Type
            ) is {} declaredMethod {
            receiver = declaredCallReceiver
            result = RewrapTransparentMemberResult(
                result,
                BoundUserInstanceCallExpression(
                    call.Syntax,
                    receiver,
                    declaredMethod,
                    call.Arguments,
                    call.Type,
                    call.ConstrainedReceiverTypeParameter,
                    call.ConstrainedInterfaceType
                ){MethodTypeArguments = call.MethodTypeArguments}
            )
        } else if receiver != nil &&
            binderCtx.TryGetNarrowedAccessPath(receiver, out receiverPath, out _) &&
            TryGetDeclaredReceiver(receiverPath, receiver) is {} declaredClrReceiver &&
            rightPart is CallExpressionSyntax &&
            unwrappedResult is BoundImportedInstanceCallExpression importedCall &&
            FindDeclaredClrMethod(
                declaredClrReceiver.Type,
                importedCall.Method,
                importedCall.Type,
                receiver.Type
            ) is {} declaredClrMethod {
            receiver = declaredClrReceiver
            result = RewrapTransparentMemberResult(
                result,
                importedCall.CopySignatureReturnTypeTo(
                    BoundImportedInstanceCallExpression(
                        importedCall.Syntax,
                        declaredClrReceiver,
                        declaredClrMethod,
                        importedCall.Type,
                        importedCall.Arguments,
                        importedCall.ArgumentRefKinds,
                        importedCall.TypeArgumentSymbols,
                        importedCall.ConstrainedReceiverTypeParameter,
                        importedCall.ConstrainedInterfaceType,
                        importedCall.IsNonVirtualBaseCall
                    ){
                        NonVirtualBaseTargetType = importedCall.NonVirtualBaseTargetType,
                        AssociatedProperty = importedCall.AssociatedProperty
                    }
                )
            )
        } else if receiver != nil &&
            binderCtx.TryGetNarrowedAccessPath(receiver, out receiverPath, out _) &&
            TryGetDeclaredReceiver(receiverPath, receiver) is {} declaredMemberReceiver &&
            rightPart is NameExpressionSyntax {
            let diagnosticCount = Diagnostics.Count
            let declaredResult = BindAccessorStepAfterPlatformReceiverCheck(
                declaredMemberReceiver,
                if classSymbol == nil { default(ImportedClassSymbol?) } else { WithFamilyAccess(classSymbol) },
                rightPart,
                receiverSyntax,
                receiverStart
            )
            Diagnostics.TruncateTo(diagnosticCount)
            // Rebind through the declared receiver only when the declared
            // lookup preserves the result type: a covariant override yields a
            // more derived type than the base slot, and replacing the bound
            // result would widen it (fail-safe: keep the original binding).
            if !(declaredResult is BoundErrorExpression) &&
                RefersToSameMemberSlot(result, declaredResult, receiver.Type) &&
                object.Equals(
                    UnwrapTransparentMemberResult(result).Type,
                    UnwrapTransparentMemberResult(declaredResult).Type
                ) {
                receiver = declaredMemberReceiver
                result = declaredResult
            }
        }
        if receiver == nil && classSymbol != nil && rightPart is (NameExpressionSyntax or CallExpressionSyntax) {
            let owner = classSymbol.ConstructedReceiver ??
                classSymbol.SymbolicReceiver ??
                ImportedTypeSymbol.GetWithoutNullability(classSymbol.ClassType, NullabilityFreeReason.ResolvedTypeName)
            RecordStaticTypeQualifier(result, owner, rightPart, receiverSyntax)
        }
        return result
    }

    private func TryGetDeclaredReceiver(path AccessPath, receiver BoundExpression) BoundExpression? {
        if !path.HasMembers {
            return if path.Root.Type.IsStatedNullable {
                default(BoundExpression?)
            } else {
                DeclaredReceiver(path.Root, receiver.Syntax)
            }
        }
        let declaredType = if receiver is BoundClrPropertyAccessExpression clrReceiver {
            clrReceiver.EffectiveDeclaredType
        } else {
            MemberLookup.GetDeclaredAccessPathType(path, receiver.Type)
        }
        if declaredType.IsStatedNullable {
            return nil
        }
        switch receiver {
            case field is BoundFieldAccessExpression {
                return BoundFieldAccessExpression(
                    field.Syntax,
                    field.Receiver,
                    field.StructType,
                    field.Field,
                    field.SubstitutedType,
                    narrowedType: nil
                )
            }
            case property is BoundPropertyAccessExpression {
                return BoundPropertyAccessExpression(
                    property.Syntax,
                    property.Receiver,
                    property.StructType,
                    property.Property,
                    property.SubstitutedType,
                    narrowedType: nil,
                    property.InterfaceType
                )
            }
            case property is BoundClrPropertyAccessExpression {
                return BoundClrPropertyAccessExpression(
                    property.Syntax,
                    property.Receiver,
                    property.Member,
                    declaredType,
                    property.StaticContainerType,
                    property.ConstrainedReceiverTypeParameter,
                    property.ConstrainedInterfaceType,
                    property.IsAddressableStaticField,
                    property.IsReadOnlySubmissionGlobal
                )
            }
        }
        {
            var candidate = receiver
            while true {
                let conversion = candidate
                if !(conversion is BoundConversionExpression) {
                    break
                }
                if object.Equals(conversion.Expression.Type, declaredType) &&
                    object.Equals(SmartCastStability.TryGetStablePath(conversion.Expression), path) {
                    return conversion.Expression
                }
                candidate = conversion.Expression
            }
        }
        return nil
    }

    private enum MemberOperation {
        Read,
        Write
    }

    /// ADR-0186 §4 and §5, in one move: replaces a platform-typed receiver
    /// with the checked, <b>unwrapped</b> value before member binding runs.
    ///
    /// <b>§4.</b> The ADR's revised §4 is explicit that instance-member
    /// receivers get the check <em>like every other coercion</em>. The earlier
    /// draft's receiver exemption — "the CLR checks a `callvirt` receiver
    /// anyway" — was falsified by enumerating the emitter's opcode selection:
    /// `receiverIsClass` is `is StructSymbol {IsClass: true}` and
    /// `receiverIsInterface` is `is InterfaceSymbol`, so a
    /// <em>wrapped</em> receiver type, `string`, `Array`,
    /// non-virtual event accessors and method-group capture all emit
    /// `call` — or `ldftn`, which does not dereference the receiver
    /// at all and lets the nil travel into a delegate's `Target` slot and
    /// arbitrarily far from the site that produced it. The exemption may be
    /// re-derived once #4312/#4313 unify that opcode selection onto a single
    /// "is this a reference at runtime" predicate; until then it would make
    /// the design's safety depend on an emit property four known paths
    /// violate.
    ///
    /// <b>§5.</b> Because the replacement expression's type is
    /// `platform.UnderlyingType` — the same symbol the reader built, not
    /// one re-minted from `ClrType` — member lookup, overload resolution
    /// and extension resolution run against `T` <em>by construction</em>.
    /// A receiver's platform-ness is therefore not an input to member
    /// selection and cannot select a different member (§5a), and the symbolic
    /// or generic-substituted projection the underlying carries survives
    /// intact, so the result type is the one a `T` receiver would get
    /// (§5b). That is the whole mechanism: nothing downstream needs a
    /// `PlatformTypeSymbol` arm, which is exactly the point — the closed
    /// switch in `MemberLookup.GetImportedTypeSymbol` would otherwise
    /// fall through to the erased answer at each of its call sites and turn
    /// `Queue[Entry]!.Dequeue()` from `Entry` into a CLR erasure.
    ///
    /// Guarded accesses are deliberately NOT routed here: `?.` and
    /// `?[` unwrap their own receiver on the branch where it is already
    /// known non-nil, so no coercion to non-null occurs and §4 inserts
    /// nothing.
    /// @param receiver The bound receiver, possibly `null` for a static access.
    /// @param location The access site, for the check's message.
    /// @returns The checked receiver, or the original when it is not platform-typed.
    private func CheckPlatformReceiver(
        receiver BoundExpression?,
        location TextLocation
    ) BoundExpression? -> if receiver == nil {
        default(BoundExpression?)
    } else {
        PlatformCoercion.InsertCheck(receiver, location, "a member access receiver")
    }

    private func BindAccessorStepAfterPlatformReceiverCheck(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        rightPart ExpressionSyntax,
        receiverSyntax ExpressionSyntax? = nil,
        receiverStart int32? = nil
    ) BoundExpression {
        var receiver = receiver
        if receiver is {} currentReceiver {
            let materializedReceiverType = TypeSymbol.MaterializeNeverFunctionReturns(currentReceiver.Type)
            if !object.ReferenceEquals(materializedReceiverType, currentReceiver.Type) {
                receiver = conversions.BindConversion(
                    receiverSyntax?.Location ?? rightPart.Location,
                    currentReceiver,
                    materializedReceiverType
                )
            }
            if receiver is {} checkedReceiver &&
                checkedReceiver.Type != TypeSymbol.Never &&
                TypeSymbol.ContainsNeverType(checkedReceiver.Type) {
                Diagnostics.ReportExpressionMustHaveValue(receiverSyntax?.Location ?? rightPart.Location)
                return BoundErrorExpression(nil)
            }
        }
        return if receiver != nil &&
            ((receiver is BoundMethodGroupExpression or BoundClrMethodGroupExpression)) &&
            !MethodGroupDiagnostics.HasDelegateTarget(receiver) {
            cast[BoundExpression](
                MethodGroupDiagnostics.ReportRequiresTarget(
                    Diagnostics,
                    receiver,
                    receiverSyntax?.Location ?? rightPart.Location
                )
            )
        } else {
            (
                if receiver != nil && receiver.Type == TypeSymbol.Error {
                    Diagnostics.SuppressMemberLookupCascadeIn(
                        () -> BindAccessorStepCore(receiver, classSymbol, rightPart, receiverSyntax, receiverStart)
                    )
                } else {
                    BindAccessorStepCore(receiver, classSymbol, rightPart, receiverSyntax, receiverStart)
                }
            )
        }
    }

    private func BindAccessorStepCore(
        receiver BoundExpression?,
        classSymbol ImportedClassSymbol?,
        rightPart ExpressionSyntax,
        receiverSyntax ExpressionSyntax? = nil,
        receiverStart int32? = nil
    ) BoundExpression {
        switch rightPart {
            case unary is UnaryExpressionSyntax when unary.OperatorToken.Kind == SyntaxKind.BangBangToken {
                let assertedOperand = BindAccessorStep(receiver, classSymbol, unary.Operand)
                if assertedOperand is BoundErrorExpression {
                    return assertedOperand
                }
                ReportNullAssertionIfRedundant(unary.OperatorToken, assertedOperand)
                // ADR-0186 §6: this is the SECOND path that binds a user
                // `!!` — the accessor-chain one, for `a.b!!`. It must produce
                // the same node the top-level path does, message included:
                // the check fires either way, but without this the two
                // spellings of one assertion give different exception text,
                // which is failure mode 1's read/call drift in miniature.
                if assertedOperand.Type.ReferenceNullability == ReferenceNullabilityKind.Platform {
                    return PlatformCoercion.InsertCheck(
                        assertedOperand,
                        unary.OperatorToken.Location,
                        "an explicit '!!'",
                        suppressible: false
                    )
                }
                let assertionOperator BoundUnaryOperator? = BoundUnaryOperator.Bind(
                    unary.OperatorToken.Kind,
                    assertedOperand.Type
                )
                if assertionOperator == nil {
                    Diagnostics.ReportUndefinedUnaryOperator(
                        unary.OperatorToken.Location,
                        unary.OperatorToken.Text,
                        assertedOperand.Type
                    )
                    return BoundErrorExpression(nil)
                }
                return BoundUnaryExpression(nil, assertionOperator, assertedOperand, binderCtx.IsCheckedContext)
            }
            case nested is AccessorExpressionSyntax {
                // Issue #672: when the LHS is a CLR type symbol, check whether
                // the left segment of the nested accessor names a nested type
                // (e.g. `Environment.SpecialFolder.ApplicationData` — here
                // `SpecialFolder` is a nested enum inside `Environment`). If so,
                // create a new ImportedClassSymbol for the nested type and bind
                // the right segment against it, enabling chained static/enum
                // member access on nested types.
                if classSymbol != nil {
                    if TryResolveNestedTypeFromAccessorLeft(
                        classSymbol,
                        nested.LeftPart,
                        out var nestedClassSymbol,
                        out var nestedFailureHandled
                    ) {
                        if nested.IsNullConditional {
                            // Null-conditional on a type is semantically meaningless.
                            return BoundErrorExpression(nil)
                        }
                        return BindAccessorStep(nil, nestedClassSymbol, nested.RightPart, nested.LeftPart)
                    }
                    if nestedFailureHandled {
                        return BindFailedReceiverAccessRecovery(nested, nested.RightPart)
                    }
                }
                let head = BindAccessorStep(receiver, classSymbol, nested.LeftPart, receiverSyntax, receiverStart)
                if head is BoundErrorExpression {
                    return head
                }
                // Issue #507 follow-up: ParseNameOrCallExpression folds the
                // right-hand side of an accessor through ParsePostfixChain, so
                // `a.b?.c` parses as `AccessorExpression(a, ., AccessorExpression(b, ?., c))`.
                // The nested accessor's `?.` token must be honored here, or the
                // read/write degenerates into a plain `.c` against `b`'s nullable
                // type and reports "Cannot find member c".
                if nested.IsNullConditional {
                    return BindNullConditionalAccessExpressionCore(head, nested.RightPart, nested.DotToken.Location)
                }
                let fullReceiverStart = receiverStart ?? receiverSyntax?.Span.Start ?? nested.LeftPart.Span.Start
                return BindAccessorStep(head, nil, nested.RightPart, nested.LeftPart, fullReceiverStart)
            }
            case ce is CallExpressionSyntax {
                // Issue #3084: bind tuple fields symbolically when their CLR
                // projection cannot expose the stored function as a delegate.
                // Issue #3649 extends this to calls through a DECLARED element
                // name (`t.f(10)`), which has no CLR-visible member to fall
                // back to regardless of the element's projected field type.
                if ce.NullableQuestionToken == nil &&
                    receiver?.Type is TupleTypeSymbol tupleType &&
                    TryGetTupleElementIndex(ce.Identifier.ValueText, tupleType, out var tupleIndex) &&
                    (
                        RequiresSymbolicTupleElementInvocation(tupleType, tupleIndex) ||
                            RequiresDeclaredNameTupleElementInvocation(
                                ce.Identifier.ValueText,
                                tupleType,
                                tupleIndex
                            ) ||
                            !StatementBinder
                                .GetTupleElementCallableParameterNames(receiver, tupleIndex)
                                .IsDefaultOrEmpty
                    ) {
                    let resolvedTuple = cast[TupleTypeSymbol](TupleTypeSymbol.ResolveNilElements(tupleType))
                    let resolvedReceiver = if object.ReferenceEquals(resolvedTuple, tupleType) {
                        receiver
                    } else {
                        conversions.BindConversion(ce.Location, receiver, resolvedTuple)
                    }
                    let tupleElement = BoundTupleElementAccessExpression(
                        nil,
                        resolvedReceiver,
                        resolvedTuple,
                        tupleIndex
                    )
                    let tupleCall = overloads.BindIndirectCallExpression(
                        ce,
                        tupleElement,
                        ce.Identifier.ValueText,
                        ce.Identifier.Location,
                        nullSafeInvocation: "?(...)"
                    )
                    binderCtx.CompleteCall(tupleCall, ce.Arguments, receiver, receiverSyntax)
                    return tupleCall
                }
                let callResult = BindAccessorCall(receiver, classSymbol, ce, receiverSyntax, receiverStart)
                CheckValueTaskGetAwaiterGetResult(callResult, ce)
                return callResult
            }
            case objCreate is ObjectCreationExpressionSyntax {
                if objCreate.Target is not CallExpressionSyntax innerCall {
                    return BoundErrorExpression(nil)
                }
                let ctorResult = BindAccessorCall(receiver, classSymbol, innerCall)
                if ctorResult is BoundErrorExpression {
                    return ctorResult
                }
                return BindObjectInitializerSuffix(objCreate, ctorResult)
            }
            case CollectionInitializerExpressionSyntax{Target: {} collectionTarget} collection {
                let collectionReceiver = BindAccessorStep(
                    receiver,
                    classSymbol,
                    collectionTarget,
                    receiverSyntax,
                    receiverStart
                )
                return BindCollectionInitializerSuffix(collection, collectionReceiver)
            }
            case structLiteral is StructLiteralExpressionSyntax when classSymbol != nil {
                let nestedName = structLiteral.TypeIdentifier.ValueText
                if !TryResolveClosedNestedClrType(
                    classSymbol,
                    nestedName,
                    structLiteral.TypeArgumentList,
                    structLiteral.TypeIdentifier.Location,
                    out var nestedLiteralClrType,
                    out var nestedLiteralOpenDef,
                    out var nestedLiteralSymbolicArgs,
                    out var nestedLiteralConstraintFailed,
                    out var nestedLiteralTypeArgsFailed
                ) {
                    if nestedLiteralConstraintFailed || nestedLiteralTypeArgsFailed {
                        let error = BoundErrorExpression(structLiteral)
                        CollectFailedStructLiteralBody(structLiteral, error)
                        return error
                    }
                    if structLiteral.TypeArgumentList is {} suppliedTypeArguments &&
                        TryFindNestedClrTypeExpectedArity(
                            classSymbol,
                            nestedName,
                            suppliedTypeArguments.Arguments.Count,
                            out var expectedArity
                        ) {
                        return RejectStructLiteralInvalidTypeArguments(
                            structLiteral,
                            structLiteral,
                            nestedName,
                            expectedArity
                        )
                    }
                    Diagnostics.ReportUnableToFindType(structLiteral.TypeIdentifier.Location, nestedName)
                    return BoundErrorExpression(structLiteral)
                }
                return BindImportedTypeLiteralExpression(
                    structLiteral,
                    nestedLiteralClrType,
                    if nestedLiteralOpenDef != nil && !nestedLiteralSymbolicArgs.IsDefaultOrEmpty {
                        ImportedTypeSymbol.GetConstructed(
                            nestedLiteralClrType,
                            nestedLiteralOpenDef,
                            nestedLiteralSymbolicArgs
                        )
                    } else {
                        nil
                    }
                )
            }
            case ix is IndexExpressionSyntax {
                let previousAllowedFixedBuffer = binderCtx.AllowedMovableFixedBufferSyntax
                if binderCtx.SuppressedMovableFixedBufferIndexSyntaxes?.Contains(ix) != true &&
                    !ix.IsNullConditional &&
                    ix.Indices.Count == 1 &&
                    !(ix.Index is RangeExpressionSyntax) {
                    binderCtx.AllowedMovableFixedBufferSyntax = GetRightmostMemberNameSyntax(ix.Target)
                }
                var indexTarget BoundExpression
                try {
                    indexTarget = BindAccessorStep(receiver, classSymbol, ix.Target, receiverSyntax, receiverStart)
                } finally {
                    binderCtx.AllowedMovableFixedBufferSyntax = previousAllowedFixedBuffer
                }
                return BindPostfix(indexTarget, ix)
            }
            case ne is NameExpressionSyntax {
                if ne.IdentifierToken.IsMissing {
                    // Incomplete member access such as `x.` with no member name yet.
                    // The parser already reported the missing identifier; binding a
                    // null member name would throw (e.g. Type.GetProperty(null)), so
                    // bail out gracefully. This keeps completion / semantic tokens
                    // working while the user is mid-typing.
                    return BoundErrorExpression(nil)
                }
                if classSymbol != nil {
                    let foundMember = classSymbol.TryLookupMember(
                        ne.IdentifierToken.ValueText,
                        ne,
                        out var staticMember
                    )
                    if !foundMember || staticMember == nil {
                        // Issue #337: a static member name that resolves to a
                        // method (not a field/property) is a method group. In a
                        // delegate-conversion context it materializes as a
                        // delegate over the selected overload; the conversion
                        // classifier decides which overload (if any) applies.
                        let staticMethods = classSymbol.GetStaticMethodGroup(
                            ne.IdentifierToken.ValueText,
                            includeGenericDefinitions: true
                        )
                        if !staticMethods.IsEmpty {
                            return BoundClrMethodGroupExpression(
                                nil,
                                receiver: nil,
                                classSymbol.ClassType,
                                ne.IdentifierToken.ValueText,
                                staticMethods
                            ){DeclaringTypeSymbol = classSymbol.ConstructedReceiver}
                        }
                        if TryReportMissingAssemblyReferenceForMember(
                            ne.IdentifierToken.Location,
                            classSymbol.ClassType,
                            ne.IdentifierToken.ValueText,
                            isStatic: true,
                            canAccessProtectedOf: classSymbol.IsFamilyAccessible
                        ) {
                            return BoundErrorExpression(nil)
                        }
                        if TryBindImportedStaticExtensionPropertyRead(classSymbol, ne, out var staticExtProp) {
                            return staticExtProp
                        }
                        return BindExtensionMethodGroupOrError(receiver, ne)
                    }
                    // Lookup admits a property when either accessor is
                    // visible, but a read calls the getter: it must be the
                    // visible one (`protected static P { private get; set; }`
                    // is writable from a derived class, not readable).
                    if staticMember is PropertyInfo readProperty &&
                        !TryRequireVisibleStaticGetter(classSymbol, readProperty, ne.IdentifierToken.Location) {
                        return BoundErrorExpression(nil)
                    }
                    var staticType = switch staticMember {
                        case sp is PropertyInfo: ClrNullability.GetPropertyTypeSymbol(sp)
                        case sf is FieldInfo: ClrNullability.GetFieldTypeSymbol(sf)
                        default: TypeSymbol.Error
                    }
                    // Issue #1330: when the receiver is a generic type
                    // constructed over an in-scope generic type parameter
                    // (`Comparer[TResult].Default`), the closed CLR member type
                    // is type-erased (`Comparer<object>`). Recover the symbolic
                    // member type (`Comparer[TResult]`) by substituting the
                    // receiver's symbolic arguments through the open member, and
                    // carry the symbolic container so the emitter parents the
                    // static read at the constructed `Comparer<!TResult>`
                    // TypeSpec rather than the erased `Comparer<object>`.
                    if classSymbol.SymbolicReceiver != nil {
                        let symbolicMemberType TypeSymbol? = ResolveStaticMemberTypeFromSymbolicReceiver(
                            classSymbol.SymbolicReceiver,
                            staticMember
                        )
                        if symbolicMemberType != nil {
                            staticType = symbolicMemberType
                        }
                        staticType = NormalizeImportedSemanticAggregate(staticType, staticMember)
                        if staticMember is FieldInfo symbolicLiteral &&
                            ConstantExpressionEvaluator.TryGetClrFieldConstantValue(
                                symbolicLiteral,
                                out var symbolicConstant
                            ) {
                            let literalType = if classSymbol.ClassType.IsEnum {
                                cast[TypeSymbol](classSymbol.SymbolicReceiver!!)
                            } else {
                                staticType
                            }
                            return BoundLiteralExpression(nil, symbolicConstant, literalType, symbolicLiteral)
                        }
                        return ConversionClassifier.AutoDereferenceRefReturn(
                            BoundClrPropertyAccessExpression(
                                nil,
                                nil,
                                staticMember,
                                staticType,
                                classSymbol.SymbolicReceiver
                            )
                        )
                    }
                    staticType = NormalizeImportedSemanticAggregate(staticType, staticMember)
                    // Literal (const) fields aren't real runtime fields, so
                    // inline their constant value rather than emit `ldsfld`.
                    if staticMember is FieldInfo literal &&
                        ConstantExpressionEvaluator.TryGetClrFieldConstantValue(literal, out var constantValue) {
                        return BoundLiteralExpression(nil, constantValue, staticType, literal)
                    }
                    return ConversionClassifier.AutoDereferenceRefReturn(
                        BoundClrPropertyAccessExpression(nil, nil, staticMember, staticType)
                    )
                } else if receiver != nil && TryGetUserInstanceMemberReceiverType(receiver, out var structSym) {
                    // ADR-0112 A3: this-first base-chain instance field walk via
                    // the canonical member-resolution layer, surfacing the
                    // declaring struct so the emitted field token names the right owner.
                    let hasProperty = TypeMemberModel.TryGetProperty(
                        structSym,
                        ne.IdentifierToken.ValueText,
                        out var nearestProperty,
                        out var nearestPropertyDeclaringType
                    )
                    let hasField = TypeMemberModel.TryGetFieldIncludingInherited(
                        structSym,
                        ne.IdentifierToken.ValueText,
                        MemberQuery.Instance(MemberKinds.Field),
                        out var field,
                        out var declaringType
                    )
                    if hasField &&
                        (
                            !hasProperty ||
                                IsFieldAtLeastAsNearAsProperty(
                                    structSym,
                                    Invariant.Required(
                                        declaringType,
                                        "a resolved field has a declaring type",
                                        expression: "declaringType"
                                    ),
                                    Invariant.Required(
                                        nearestProperty,
                                        "a resolved property has a symbol",
                                        expression: "nearestProperty"
                                    ),
                                    Invariant.Required(
                                        nearestPropertyDeclaringType,
                                        "a resolved property has a declaring type",
                                        expression: "nearestPropertyDeclaringType"
                                    )
                                )
                        ) {
                        field = Invariant.Required(field, "a resolved field has a symbol", expression: "field")
                        declaringType = Invariant.Required(
                            declaringType,
                            "a resolved field has a declaring type",
                            expression: "declaringType"
                        )
                        // Issue #186 / #175: dotted field read fires
                        // GS0204 if the field carries `@Obsolete`.
                        reportObsoleteUseIfApplicable(
                            ne.IdentifierToken.Location,
                            field,
                            "${declaringType.Name}.${field.Name}"
                        )
                        // Issue #950 / #2044: enforce `protected`/`private` field
                        // access — only the declaring type (and, for
                        // `protected`, its derived types) may read it.
                        if !AccessibilityChecker.IsAccessible(field.Accessibility, declaringType, this.function) {
                            Diagnostics.ReportMemberInaccessible(
                                ne.IdentifierToken.Location,
                                field.Name,
                                declaringType.Name,
                                field.Accessibility
                            )
                        }
                        // ADR-0122 §10 / issue #1035: a fixed-size buffer field
                        // decays to a `*T` to the first element. Lower
                        // `recv.buf` to a reinterpret of `&recv.buf` (the
                        // address of the inline backing struct, whose first
                        // element sits at offset 0) to the element pointer
                        // type. Indexing / passing then flows through the
                        // existing unmanaged-pointer machinery.
                        if field.IsFixedBuffer {
                            return BindFixedBufferPointer(receiver, declaringType, field, ne)
                        }
                        return ApplyMemberNarrowing(BoundFieldAccessExpression(nil, receiver, declaringType, field))
                    }
                    // ADR-0051: check properties before reporting "unable to find member".
                    if hasProperty {
                        let prop = Invariant.Required(
                            nearestProperty,
                            "a resolved property has a symbol",
                            expression: "nearestProperty"
                        )
                        var propDeclaringType = nearestPropertyDeclaringType
                        if !prop.HasGetter {
                            Diagnostics.ReportCannotAssign(ne.Location, ne.IdentifierToken.ValueText)
                            return BoundErrorExpression(nil)
                        }
                        // Issue #950 / #2044: enforce `protected`/`private`
                        // property access.
                        propDeclaringType = Invariant.Required(
                            propDeclaringType,
                            "a user-defined struct property has a declaring type",
                            expression: "propDeclaringType"
                        )
                        if !AccessibilityChecker.IsAccessible(
                            prop.GetterAccessibility,
                            propDeclaringType,
                            this.function
                        ) {
                            Diagnostics.ReportMemberInaccessible(
                                ne.IdentifierToken.Location,
                                prop.Name,
                                propDeclaringType.Name,
                                prop.GetterAccessibility
                            )
                        }
                        return ApplyMemberNarrowing(BoundPropertyAccessExpression(nil, receiver, structSym, prop))
                    }
                    // Issue #1213 / #1221: an `event` member referenced in
                    // expression position (e.g. `this.MyEvent?.Invoke(args)`)
                    // binds to its backing delegate field, mirroring how C#
                    // compiles a raise of a field-like event to a read of the
                    // backing field. Issue #1213 enabled this for an event
                    // declared on the receiver type; issue #1221 walks the base
                    // chain so an event inherited from a base class can be raised
                    // from a derived type — the field access targets the base
                    // type that declares the (now `family`/protected) backing
                    // field. Restricted to access from inside the declaring type
                    // or a derived type (`IsWithinType`); cross-type reads
                    // continue to fall through to the existing member-lookup
                    // diagnostics so the `+=`/`-=` subscription path is
                    // unaffected.
                    if IsWithinType(structSym) {
                        for evtDeclType in structSym.GetHierarchy() {
                            let evt EventSymbol? = evtDeclType.Events.FirstOrDefault(
                                (e EventSymbol) -> e.Name == ne.IdentifierToken.ValueText &&
                                    e.IsFieldLike &&
                                    e.BackingField != nil
                            )
                            if evt != nil {
                                return ApplyMemberNarrowing(
                                    BoundFieldAccessExpression(nil, receiver, evtDeclType, evt.BackingField!!)
                                )
                            }
                        }
                    }
                    // Issue #296 / #1582: a GSharp class inheriting an imported
                    // CLR base (directly or through user classes) exposes the
                    // base's instance properties/fields — including inherited
                    // `protected` / `protected internal` members. Resolve the
                    // inherited CLR base type by walking the user base chain,
                    // then reflect the member (reflection walks the CLR chain).
                    if GetInheritedClrBaseType(structSym) is Type inheritedBaseClr {
                        let memberName = ne.IdentifierToken.ValueText
                        let clrProp PropertyInfo? = ClrTypeUtilities.SafeGetInheritedInstanceProperty(
                            inheritedBaseClr,
                            memberName,
                            CanAccessInternalsOf
                        )
                        if clrProp != nil && GetVisibleGetter(clrProp, fromDerivedType: true) != nil {
                            if GetVisibleGetter(clrProp) == nil &&
                                !IsFamilyAccessibleClrMember(clrProp.DeclaringType, receiver) {
                                Diagnostics.ReportProtectedMemberInaccessible(
                                    ne.IdentifierToken.Location,
                                    memberName,
                                    ClrTypeDisplayName(clrProp.DeclaringType ?? inheritedBaseClr)
                                )
                                return BoundErrorExpression(nil)
                            }
                            return ConversionClassifier.AutoDereferenceRefReturn(
                                ApplyMemberNarrowing(
                                    BoundClrPropertyAccessExpression(
                                        nil,
                                        receiver,
                                        clrProp,
                                        GetInheritedClrMemberType(receiver.Type, clrProp)
                                    )
                                )
                            )
                        }
                        if clrProp != nil && clrProp.GetIndexParameters().Length == 0 {
                            // Reject an unreadable inherited CLR property (write-only or private getter)
                            // instead of falling through to an imported extension property (#6335).
                            ReportUnableToFindMemberOrNilableReceiver(receiver, ne, receiverSyntax, receiverStart)
                            return BoundErrorExpression.ForFailedMemberAccess(receiver, receiverSyntax)
                        }
                        let clrFld FieldInfo? = ClrTypeUtilities.SafeGetInheritedInstanceField(
                            inheritedBaseClr,
                            memberName,
                            CanAccessInternalsOf
                        )
                        if clrFld != nil {
                            if !ClrMemberVisibility.IsVisible(clrFld, CanAccessInternalsOf(clrFld.DeclaringType)) &&
                                !IsFamilyAccessibleClrMember(clrFld.DeclaringType, receiver) {
                                Diagnostics.ReportProtectedMemberInaccessible(
                                    ne.IdentifierToken.Location,
                                    memberName,
                                    ClrTypeDisplayName(clrFld.DeclaringType ?? inheritedBaseClr)
                                )
                                return BoundErrorExpression(nil)
                            }
                            return ApplyMemberNarrowing(
                                BoundClrPropertyAccessExpression(
                                    nil,
                                    receiver,
                                    clrFld,
                                    GetInheritedClrMemberType(receiver.Type, clrFld)
                                )
                            )
                        }
                    }
                    // ADR-0112: an instance method named here in non-call position
                    // is a method group captured against the bound receiver. The
                    // conversion classifier selects the overload (if any) from the
                    // target delegate signature; the emitter binds the delegate's
                    // Target to this receiver (boxing value-type receivers).
                    let instanceMethods = TypeMemberModel.GetMethods(
                        structSym,
                        ne.IdentifierToken.ValueText,
                        MemberQuery.Instance(MemberKinds.Method)
                    )
                    if TryBuildUserMethodGroup(receiver, instanceMethods, out var instanceUserGroup) {
                        return instanceUserGroup
                    }
                    // Issue #1136: an inherited System.Object instance member
                    // (GetType/ToString/GetHashCode/Equals) named in method-group
                    // position. When the user type declares no explicit imported
                    // base, fall back to typeof(object) so the member is captured
                    // as a CLR method group resolvable against a target delegate.
                    let inheritedMgClr = GetInheritedClrBaseType(structSym) ?? typeof(object)
                    if TryBindClrMethodGroup(
                        receiver,
                        inheritedMgClr,
                        wantStatic: false,
                        ne.IdentifierToken.ValueText,
                        out var inheritedClrGroup
                    ) {
                        return inheritedClrGroup
                    }
                    if GetInheritedClrBaseType(structSym) is Type missingInheritedClr &&
                        TryReportMissingAssemblyReferenceForMember(
                            ne.IdentifierToken.Location,
                            missingInheritedClr,
                            ne.IdentifierToken.ValueText,
                            isStatic: false,
                            canAccessProtectedOf: (decl Type?) -> IsFamilyAccessibleClrMember(decl, receiver),
                            checkHierarchy: true
                        ) {
                        return BoundErrorExpression.ForFailedMemberAccess(receiver, receiverSyntax)
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else if receiver != nil && receiver.Type is EnumSymbol {
                    // Issue #1218: an inherited System.Enum / ValueType / Object
                    // instance member (HasFlag/ToString/GetHashCode/Equals/GetType)
                    // named in method-group position on an enum value. Capture it
                    // as a CLR method group over typeof(System.Enum) so it resolves
                    // against a target delegate signature; the emitter boxes the
                    // value-type receiver into the delegate Target.
                    if TryBindClrMethodGroup(
                        receiver,
                        typeof(Enum),
                        wantStatic: false,
                        ne.IdentifierToken.ValueText,
                        out var enumClrGroup
                    ) {
                        return enumClrGroup
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else if receiver != nil && receiver.Type is InterfaceSymbol ifaceSym {
                    // Issue #1068: read a property declared on the static
                    // interface type (or any base interface) through an
                    // interface-typed receiver. Interface methods already
                    // dispatch via the InterfaceSymbol path in
                    // ExpressionBinder.Calls.cs; this mirrors that for
                    // properties so `b.H` (b : IBase) resolves the abstract
                    // accessor and emits a verifiable `callvirt get_H`.
                    // Inherited base-interface members are surfaced because
                    // TypeMemberModel.TryGetProperty walks SelfAndAllBaseInterfaces.
                    if this.BindSourceInterfacePropertyAccess(ifaceSym, receiver, ne) is {} propertyAccess {
                        return propertyAccess
                    }
                    // Issue #1397: an instance method declared on the static
                    // interface type (or any user base interface) named in
                    // method-group position is captured against the bound
                    // receiver, mirroring the class-receiver path above. The
                    // emitter dispatches via `ldvirtftn` so the delegate invokes
                    // the concrete implementation through interface dispatch.
                    // TypeMemberModel.GetMethods walks SelfAndAllBaseInterfaces
                    // so an inherited base-interface method binds too.
                    let ifaceInstanceMethods = TypeMemberModel.GetMethods(
                        ifaceSym,
                        ne.IdentifierToken.ValueText,
                        MemberQuery.Instance(MemberKinds.Method)
                    )
                    if TryBuildUserMethodGroup(receiver, ifaceInstanceMethods, out var ifaceUserGroup) {
                        return ifaceUserGroup
                    }
                    // Issue #1181: a user interface that extends an imported/BCL
                    // interface (e.g. `interface IBox : ICollection`) inherits
                    // that interface's properties/fields/methods. Mirror the
                    // imported-base-class fallback above by probing the
                    // transitive imported base interfaces so `b.Count`
                    // (b : IBox) resolves and emits a verifiable
                    // `callvirt get_Count`. The receiver carries an
                    // InterfaceImpl row to each imported base interface, so a
                    // CLR member access on it is verifiable.
                    let ifaceMemberName = ne.IdentifierToken.ValueText
                    let clrProp = MemberLookup.GetInterfaceImportedBaseInstanceProperty(
                        ifaceSym,
                        ifaceMemberName,
                        out var importedPropertyReceiver,
                        requireReadable: true
                    )
                    if clrProp != nil {
                        let propertyReceiver = conversions.BindConversion(
                            ne.Location,
                            receiver,
                            importedPropertyReceiver!!
                        )
                        return ConversionClassifier.AutoDereferenceRefReturn(
                            ApplyMemberNarrowing(
                                BoundClrPropertyAccessExpression(
                                    nil,
                                    propertyReceiver,
                                    clrProp,
                                    GetInheritedClrMemberType(importedPropertyReceiver!!, clrProp)
                                )
                            )
                        )
                    }
                    if MemberLookup.GetInterfaceImportedBaseInstanceProperty(
                        ifaceSym,
                        ifaceMemberName,
                        out _,
                        requireReadable: false
                    ) != nil {
                        // Reject an unreadable inherited imported interface property (write-only or private getter)
                        // instead of falling through to an imported extension property (#6335).
                        ReportUnableToFindMemberOrNilableReceiver(receiver, ne, receiverSyntax, receiverStart)
                        return BoundErrorExpression.ForFailedMemberAccess(receiver, receiverSyntax)
                    }
                    for clrBaseIface in MemberLookup.GetTransitiveClrBaseInterfaces(ifaceSym) {
                        let clrFld FieldInfo? = ClrTypeUtilities.SafeGetField(
                            clrBaseIface,
                            ifaceMemberName,
                            BindingFlags.Public | BindingFlags.Instance
                        )
                        if clrFld != nil {
                            return ApplyMemberNarrowing(
                                BoundClrPropertyAccessExpression(
                                    nil,
                                    receiver,
                                    clrFld,
                                    GetInheritedClrMemberType(receiver.Type, clrFld)
                                )
                            )
                        }
                    }
                    // Issue #1181: an inherited imported-base-interface method
                    // named in method-group position (e.g. `b.Dispose` passed
                    // to a delegate) is captured against the bound receiver.
                    for clrBaseIface in MemberLookup.GetTransitiveClrBaseInterfaces(ifaceSym) {
                        if TryBindClrMethodGroup(
                            receiver,
                            clrBaseIface,
                            wantStatic: false,
                            ifaceMemberName,
                            out var ifaceClrGroup
                        ) {
                            return ifaceClrGroup
                        }
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else if receiver != nil && receiver.Type is TupleTypeSymbol tupleSym {
                    // Phase 4.5 / issue #2924: tuple element access via
                    // one-based Item1..ItemN or zero-based .0...N selectors.
                    let memberName = ne.IdentifierToken.ValueText
                    if TryGetTupleElementIndex(memberName, tupleSym, out var zeroBased) {
                        let resolvedTuple = cast[TupleTypeSymbol](TupleTypeSymbol.ResolveNilElements(tupleSym))
                        let resolvedReceiver = if object.ReferenceEquals(resolvedTuple, tupleSym) {
                            receiver
                        } else {
                            conversions.BindConversion(ne.Location, receiver, resolvedTuple)
                        }
                        return BoundTupleElementAccessExpression(nil, resolvedReceiver, resolvedTuple, zeroBased)
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else if receiver != nil &&
                    TryBindNullableInstanceMember(receiver, ne, out var nullableMember, receiverSyntax, receiverStart) {
                    return nullableMember
                } else if TryGetClrInstanceMemberReceiverType(
                    receiver,
                    out var clrInstanceReceiverType,
                    $scope.References
                ) {
                    // Phase 4 exit: read a public instance property or field on
                    // a CLR receiver (e.g. `lst.Count`, `sb.Length`,
                    // `kvp.Key`). Static members are reached through
                    // ImportedClassSymbol; this path covers instances. A
                    // receiver stated `T?` — source-declared, annotated
                    // imported metadata, or a nullable type argument — never
                    // reaches this arm and requires narrowing, `!!` or `?.`
                    // (see CanBindClrInstanceMember, #4356). An oblivious
                    // imported result arrives as a platform type `T!` under
                    // the default mode (ADR-0186), is checked and unwrapped by
                    // CheckPlatformReceiver before this dispatch, and reaches
                    // it as plain `T`. Issue #3311: an open-generic
                    // `map[K, V]` receiver (null ClrType) is normalized to its
                    // symbolic Dictionary view so `.Keys`/`.Count`/… resolve
                    // over the erased closed shape with symbolic [K, V]
                    // re-projection, exactly as on `Dictionary[K, V]`.
                    let declaredReceiverType = Invariant.Required(
                        MemberLookupHandleQueries.GetReflectionTypeOrNull(
                            clrInstanceReceiverType,
                            $scope.References,
                            allowSymbolicErasure: true
                        ),
                        "a CLR member receiver has a CLR type",
                        expression: "clrInstanceReceiverType"
                    )
                    let memberName = ne.IdentifierToken.ValueText
                    // Issue #4924: the members of the target framework's declaration.
                    if !$scope.References!!.TryGetMemberLookupType(declaredReceiverType, out var clrReceiverType) {
                        Diagnostics.ReportTargetFrameworkMemberUnavailable(
                            ne.Location,
                            (declaredReceiverType.FullName ?? declaredReceiverType.Name) + "." + memberName
                        )
                        return BoundErrorExpression(nil)
                    }
                    // Issue #529: use interface-aware lookup so that members
                    // declared on a base interface (e.g. IReadOnlyCollection<T>.Count
                    // surfaced through IReadOnlyList<T>) are found.
                    // Issue #3705: the read and the write path share one probe
                    // so the friend-`internal` widening cannot drift apart
                    // between them again (#3693 / #3702). The getter gate is
                    // the visible one — a `{ private get; … }` property is not
                    // readable here however the property itself was found.
                    SafeLookupVisibleInstancePropertyOrField(
                        clrReceiverType,
                        memberName,
                        out var prop,
                        out var fld,
                        out var blockedByUnavailable
                    )
                    if prop != nil && prop.GetIndexParameters().Length == 0 && GetVisibleGetter(prop) != nil {
                        // Issue #504 follow-up: properties with NRT
                        // annotations (e.g. `DirectoryInfo.Parent` is
                        // `DirectoryInfo?`) must surface as
                        // NullableTypeSymbol so callers can compare to
                        // `nil` without GS0129. ByRef-returning properties
                        // are rare on CLR types and stay on the existing
                        // MapClrMemberType path, which preserves the
                        // ByRefTypeSymbol wrapper.
                        // Issue #794: substitute the receiver's symbolic
                        // type arguments back through the property's open
                        // declaring type so e.g. `Dictionary[K, V]().Keys`
                        // surfaces as `ICollection[K]` (a generic shape
                        // containing the in-scope `K`) instead of the
                        // type-erased `ICollection<object>`.
                        var propType = if prop.PropertyType.IsByRef {
                            ClrNullability.GetPropertyTypeSymbol(prop)
                        } else {
                            MemberLookup.GetClrPropertyTypeSymbol(
                                clrInstanceReceiverType,
                                prop,
                                projectOnlyWhenSymbolicallyRequired: true
                            )
                        }
                        propType = NormalizeImportedSemanticAggregate(propType, prop)
                        return ConversionClassifier.AutoDereferenceRefReturn(
                            ApplyMemberNarrowing(BoundClrPropertyAccessExpression(nil, receiver!!, prop, propType))
                        )
                    }
                    if fld != nil {
                        if fld.FieldType.IsByRef {
                            return BindImportedRefField(
                                ne,
                                Invariant.Required(
                                    receiver,
                                    "an instance field has a receiver",
                                    expression: "receiver"
                                ),
                                fld
                            )
                        }
                        let fieldType = NormalizeImportedSemanticAggregate(
                            MemberLookup.GetClrFieldTypeSymbol(clrInstanceReceiverType, fld),
                            fld
                        )
                        return ApplyMemberNarrowing(
                            BoundClrPropertyAccessExpression(
                                nil,
                                Invariant.Required(
                                    receiver,
                                    "an instance field lookup has a receiver",
                                    expression: "receiver"
                                ),
                                fld,
                                fieldType
                            )
                        )
                    }
                    if blockedByUnavailable &&
                        TryReportMissingAssemblyReferenceForMember(
                            ne.IdentifierToken.Location,
                            clrReceiverType,
                            memberName,
                            isStatic: false,
                            canAccessProtectedOf: (t Type?) -> t != nil && IsFamilyAccessibleClrMember(t, receiver!!)
                        ) {
                        return BoundErrorExpression(nil)
                    }
                    // Issue #337: an instance member name that resolves to a
                    // method (not a field/property) is a method group bound to
                    // this receiver. In a delegate-conversion context it captures
                    // the receiver as the delegate target over the selected
                    // overload.
                    if TryBindClrMethodGroup(
                        Invariant.Required(
                            receiver,
                            "an instance member lookup has a receiver",
                            expression: "receiver"
                        ),
                        clrReceiverType,
                        wantStatic: false,
                        memberName,
                        out var instanceGroup
                    ) {
                        return instanceGroup
                    }
                    if TryReportProtectedClrInstanceDataMemberRead(
                        clrReceiverType,
                        memberName,
                        receiver,
                        ne.IdentifierToken.Location
                    ) {
                        return BoundErrorExpression(nil)
                    }
                    if prop != nil && prop.GetIndexParameters().Length == 0 {
                        // Reject an existing unreadable instance property (e.g. write-only or private getter)
                        // instead of falling through to an imported extension property (#6335).
                        ReportUnableToFindMemberOrNilableReceiver(receiver, ne, receiverSyntax, receiverStart)
                        return BoundErrorExpression.ForFailedMemberAccess(receiver, receiverSyntax)
                    }
                    if MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                        clrReceiverType,
                        $scope.References,
                        out var missingReceiverHierarchy
                    ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            ne.IdentifierToken.Location,
                            missingReceiverHierarchy.TypeName,
                            missingReceiverHierarchy.AssemblyName
                        )
                        return BoundErrorExpression(nil)
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else if receiver != nil &&
                    (receiver.Type is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol) &&
                    !MemberLookupHandleQueries.HasLegacyClrType(receiver.Type) {
                    // Issue #1162: a slice/array whose element is a
                    // same-compilation user type has a null backing
                    // ClrType during binding, so the CLR-property arm
                    // above (gated on `receiver.Type.ClrType != null`)
                    // cannot reflect `System.Array` members such as
                    // `.Length`/`.Rank`/`.LongLength`. The runtime
                    // receiver is the real `T[]`, which derives from
                    // `System.Array`, so reflect the member directly
                    // against `typeof(System.Array)` and bind it as an
                    // ordinary CLR property read; the IL is correct
                    // because the array genuinely exposes the member.
                    let arrayMemberName = ne.IdentifierToken.ValueText
                    let arrayProp PropertyInfo? = ClrTypeUtilities.SafeGetPropertyIncludingInterfaces(
                        typeof(Array),
                        arrayMemberName,
                        BindingFlags.Public | BindingFlags.Instance
                    )
                    if arrayProp != nil && arrayProp.GetIndexParameters().Length == 0 && arrayProp.CanRead {
                        return BoundClrPropertyAccessExpression(
                            nil,
                            receiver,
                            arrayProp,
                            ClrNullability.GetPropertyTypeSymbol(arrayProp)
                        )
                    }
                    if TryBindClrMethodGroup(
                        receiver,
                        typeof(Array),
                        wantStatic: false,
                        arrayMemberName,
                        out var arrayMethodGroup
                    ) {
                        return arrayMethodGroup
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else if receiver != nil &&
                    receiver.Type is DelegateTypeSymbol sourceDelegate &&
                    ne.IdentifierToken.ValueText == "Invoke" {
                    return BindSourceDelegateInvokeGroup(receiver, sourceDelegate, ne)
                } else if receiver != nil && receiver.Type is TypeParameterSymbol tpRecv {
                    // Issue #1235: a value whose static type is a type parameter
                    // constrained to a class (or interface) exposes that
                    // constraint's FULL instance member surface — fields and
                    // properties, not only methods (instance method calls are
                    // resolved through the constraint in ExpressionBinder.Calls).
                    // Field reads lower to a `box !!T; ldfld` against the
                    // constraint class; property reads dispatch through a
                    // verifiable `box !!T; callvirt get_X` (see the emitter).
                    let tpMember BoundExpression? = BindTypeParameterInstanceMemberAccess(tpRecv, receiver, ne)
                    if tpMember != nil {
                        return tpMember
                    }
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                } else {
                    return BindExtensionMethodGroupOrError(receiver, ne, receiverSyntax, receiverStart)
                }
            }
            default {
                return BoundErrorExpression(nil)
            }
        }
    }

    /// Binds `value.Invoke` on a source-declared delegate as a method group over the value (issue #7283).
    /// A source delegate has no CLR type at bind time, so reflection cannot find the method.
    /// As in C#, the new delegate's target is the delegate value at the time of the reference.
    private func BindSourceDelegateInvokeGroup(
        receiver BoundExpression,
        delegateType DelegateTypeSymbol,
        name NameExpressionSyntax
    ) BoundExpression {
        let invoke = FunctionSymbol(
            "Invoke",
            delegateType.Parameters,
            delegateType.ReturnType,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public,
            receiverType: cast[TypeSymbol?](delegateType)
        ){IsSourceDelegateInvoke = true}
        return BoundMethodGroupExpression(name, receiver, invoke, delegateType.EquivalentFunctionType)
    }

    private func TryBindNullableInstanceMember(
        receiver BoundExpression,
        name NameExpressionSyntax,
        @NotNullWhen(true) out member BoundExpression?,
        receiverSyntax ExpressionSyntax? = nil,
        receiverStart int32? = nil
    ) bool {
        member = nil
        if !receiver.Type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return false
        }
        let memberName = name.IdentifierToken.ValueText
        let nullableInnerClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            nullableUnderlying,
            $scope.References,
            allowSymbolicErasure: true
        )
        if nullableInnerClr?.IsValueType == true &&
            this.memberLookup.TryGetNullableConstructedType(nullableInnerClr, out var nullableClr) {
            let nullableProperty PropertyInfo? = ClrTypeUtilities.SafeGetProperty(
                nullableClr,
                memberName,
                BindingFlags.Public | BindingFlags.Instance
            )
            if nullableProperty != nil &&
                nullableProperty.GetIndexParameters().Length == 0 &&
                nullableProperty.CanRead {
                member = BoundClrPropertyAccessExpression(
                    nil,
                    receiver,
                    nullableProperty,
                    ClrNullability.GetPropertyTypeSymbol(nullableProperty)
                )
                return true
            }
            if TryBindClrMethodGroup(receiver, nullableClr, wantStatic: false, memberName, out var nullableGroup) {
                member = nullableGroup
                return true
            }
            member = BindExtensionMethodGroupOrError(receiver, name, receiverSyntax, receiverStart)
            return true
        }
        let openTypeParameter = nullableUnderlying as TypeParameterSymbol
        // Issues #4986 / #5030: a symbolic value-type nullable has no ClrType during binding.
        // Admit only its properties here because open method groups do not emit constructed `Nullable<T>` method references.
        if openTypeParameter?.HasValueTypeConstraint != true &&
            (
                !NullableLifting.RequiresSymbolicNullableGetValue(receiver.Type) ||
                    (memberName != "Value" && memberName != "HasValue")
            ) {
            return false
        }
        let openNullable = typeof(System.Nullable[_])
        let openProperty PropertyInfo? = ClrTypeUtilities.SafeGetProperty(
            openNullable,
            memberName,
            BindingFlags.Public | BindingFlags.Instance
        )
        if openProperty != nil && openProperty.GetIndexParameters().Length == 0 && openProperty.CanRead {
            let propertyType = if openProperty.PropertyType.IsGenericParameter {
                nullableUnderlying
            } else {
                ClrNullability.GetPropertyTypeSymbol(openProperty)
            }
            member = BoundClrPropertyAccessExpression(nil, receiver, openProperty, propertyType)
            return true
        }
        if TryBindClrMethodGroup(receiver, openNullable, wantStatic: false, memberName, out var openNullableGroup) {
            member = openNullableGroup
            return true
        }
        member = BindExtensionMethodGroupOrError(receiver, name, receiverSyntax, receiverStart)
        return true
    }

    /// Issue #2452: binds a receiver-style extension method reference used as a
    /// value (`receiver.Extension`) after ordinary fields, properties, and
    /// instance methods have all failed lookup. Calls already resolve extensions
    /// through the overload resolver; method-group lookup must use the same
    /// symbol tables instead of treating the name as a missing property.
    private func BindExtensionMethodGroupOrError(
        receiver BoundExpression?,
        name NameExpressionSyntax,
        receiverSyntax SyntaxNode? = nil,
        receiverStart int32? = nil
    ) BoundExpression {
        if receiver is BoundErrorExpression {
            return receiver
        }
        if receiver != nil {
            if TryBindImportedExtensionPropertyRead(receiver, name, out var importedExtProp) {
                return importedExtProp
            }
            let userCandidates = $scope.TryLookupExtensionFunctions(receiver.Type, name.IdentifierToken.ValueText)
            if !userCandidates.IsDefaultOrEmpty {
                if userCandidates.Length == 1 &&
                    userCandidates[0] is {IsExtension: true, TypeParameters: {IsDefaultOrEmpty: true}} single &&
                    single.Parameters.Length > 0 {
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        receiver.Type,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is {} srcExtRecvClr &&
                        TryReportMissingAssemblyReferenceForMember(
                            name.IdentifierToken.Location,
                            srcExtRecvClr,
                            name.IdentifierToken.ValueText,
                            isStatic: false,
                            callArgCount: single.Parameters.Length - 1,
                            exactArityOnly: true,
                            includeDataMembers: true,
                            canAccessProtectedOf: (t Type?) -> t != nil && IsFamilyAccessibleClrMember(t, receiver)
                        ) {
                        return BoundErrorExpression(nil)
                    }
                    let parameterTypes = ImmutableArray.CreateBuilder[TypeSymbol](single.Parameters.Length - 1)
                    for var i = 1; i < single.Parameters.Length; i++ {
                        parameterTypes.Add(single.Parameters[i].Type)
                    }
                    let functionType = FunctionTypeSymbol.Get(
                        parameterTypes.MoveToImmutable(),
                        this.MethodGroupObservableReturnType(single)
                    )
                    return BoundMethodGroupExpression(name, receiver, single, functionType)
                }
                return BoundMethodGroupExpression(name, receiver, userCandidates)
            }
            let importedCandidates = this.memberLookup.CollectImportedExtensionMethods(name.IdentifierToken.ValueText)
            if importedCandidates.Count > 0 &&
                ImportedExtensionMayApply(receiver.Type, name.IdentifierToken.ValueText, callSyntax: nil) {
                return BoundClrMethodGroupExpression(
                    name,
                    receiver,
                    declaringType: nil,
                    name.IdentifierToken.ValueText,
                    importedCandidates.ToImmutableArray()
                )
            }
        }
        ReportUnableToFindMemberOrNilableReceiver(receiver, name, receiverSyntax, receiverStart)
        return BoundErrorExpression.ForFailedMemberAccess(receiver, receiverSyntax)
    }

    private enum NilableMemberAccessKind {
        Read,
        Write,
        CompoundWrite,
        CompoundWriteOrEventAdd,
        CompoundWriteOrEventRemove
    }

    private var probingNullableUnderlyingMemberDepth int32

    private func ReportUnableToFindMemberOrNilableReceiver(
        receiver BoundExpression?,
        memberNameSyntax NameExpressionSyntax,
        receiverSyntax SyntaxNode? = nil,
        receiverStart int32? = nil,
        kind NilableMemberAccessKind = NilableMemberAccessKind.Read,
        compoundSyntax EventSubscriptionExpressionSyntax? = nil
    ) {
        let memberName = memberNameSyntax.IdentifierToken.ValueText
        let effectiveReceiverSyntax SyntaxNode? = receiverSyntax ?? receiver?.Syntax
        let receiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
            memberNameSyntax,
            effectiveReceiverSyntax,
            receiverStart,
            memberNameSyntax.Location.Text
        )
        let properties = DiagnosticPayloads.ForMissingMember(memberName, receiverSpan, receiver?.Type)
        if probingNullableUnderlyingMemberDepth == 0 && receiver != nil {
            if (
                receiver.Type.TryGetStatedNullableUnderlying(out var nullableRecvUnderlying) &&
                    IsApplicableNullableUnderlyingMember(
                        receiver,
                        nullableRecvUnderlying,
                        memberNameSyntax,
                        kind,
                        compoundSyntax
                    ) ||
                    receiver.Type is TypeParameterSymbol nullableTpRecv &&
                    !HasProvenNonNullTypeParameterReceiver(receiver, nullableTpRecv) &&
                    IsApplicableNullableUnderlyingMember(
                        receiver,
                        nullableTpRecv,
                        memberNameSyntax,
                        kind,
                        compoundSyntax
                    )
            ) {
                Diagnostics.ReportUnableToFindMember(
                    memberNameSyntax.Location,
                    memberName,
                    DescribeCallReceiver(receiver, effectiveReceiverSyntax, receiverStart),
                    allowNullConditional: kind == NilableMemberAccessKind.Read,
                    properties
                )
                return
            }
            if TryReportMissingAssemblyReferenceForMember(
                memberNameSyntax.Location,
                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    receiver.Type,
                    $scope.References,
                    allowSymbolicErasure: true
                ),
                memberName,
                isStatic: false,
                canAccessProtectedOf: (t Type?) -> t != nil && IsFamilyAccessibleClrMember(t, receiver)
            ) {
                return
            }
        }
        Diagnostics.ReportUnableToFindMember(memberNameSyntax.Location, memberName, properties)
    }

    private func TryReportMissingAssemblyReferenceForMember(
        location TextLocation,
        type Type?,
        memberName string,
        isStatic bool,
        callArgCount int32 = -1,
        explicitTypeArgCount int32 = 0,
        checkHierarchy bool = true,
        maxLevel Type? = nil,
        canAccessProtectedOf((Type?) -> bool)? = nil,
        exactArityOnly bool = false,
        includeDataMembers bool = false
    ) bool {
        if type != nil &&
            MissingAssemblyReferenceInspector.TryFindMissingMemberReference(
                type,
                memberName,
                isStatic,
                $scope.References,
                out var missing,
                canAccessInternalsOf: CanAccessInternalsOf,
                canAccessProtectedOf: canAccessProtectedOf,
                callArgCount: callArgCount,
                explicitTypeArgCount: explicitTypeArgCount,
                checkHierarchy: checkHierarchy,
                maxLevel: maxLevel,
                exactArityOnly: exactArityOnly,
                includeDataMembers: includeDataMembers
            ) {
            Diagnostics.ReportMissingAssemblyReference(location, missing.TypeName, missing.AssemblyName)
            return true
        }
        return false
    }

    private func TryReportMissingApplicableInstanceIndexer(
        location TextLocation,
        target BoundExpression,
        clrType Type?,
        indexArgCount int32,
        maxLevel Type? = nil
    ) bool {
        if clrType == nil {
            return false
        }
        if MissingAssemblyReferenceInspector.TryFindMissingIndexerReference(
            clrType,
            indexArgCount,
            CanAccessInternalsOf,
            fromDerivedType: IsFamilyAccessibleClrMember(clrType, target),
            $scope.References,
            out var missingIdxRef,
            maxLevel: maxLevel
        ) {
            Diagnostics.ReportMissingAssemblyReference(location, missingIdxRef.TypeName, missingIdxRef.AssemblyName)
            return true
        }
        if maxLevel == nil &&
            MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                clrType,
                $scope.References,
                out var missingHierarchyRef
            ) {
            Diagnostics.ReportMissingAssemblyReference(
                location,
                missingHierarchyRef.TypeName,
                missingHierarchyRef.AssemblyName
            )
            return true
        }
        return false
    }

    private func IsSourceInstanceMemberAccessible(
        accessibility Accessibility,
        declaringType TypeSymbol?,
        receiverType TypeSymbol
    ) bool -> AccessibilityChecker.IsAccessible(accessibility, declaringType, this.function) &&
        !AccessibilityChecker.ViolatesProtectedReceiverRule(accessibility, declaringType, receiverType, this.function)

    private func CanReadSourceProperty(
        prop PropertySymbol,
        propDeclaringType TypeSymbol,
        receiverType TypeSymbol
    ) bool -> prop.HasGetter &&
        IsSourceInstanceMemberAccessible(prop.GetterAccessibility, propDeclaringType, receiverType)

    private func CanWriteSourceProperty(
        prop PropertySymbol,
        propDeclaringType TypeSymbol,
        receiverType TypeSymbol,
        receiver BoundExpression
    ) bool {
        if prop.HasSetter {
            return (!prop.IsInitOnly || IsInitOnlyAssignmentContext(receiver)) &&
                IsSourceInstanceMemberAccessible(prop.SetterAccessibility, propDeclaringType, receiverType)
        }
        if IsGetOnlyAutoPropertyConstructorWrite(prop, propDeclaringType, receiver) {
            return IsSourceInstanceMemberAccessible(prop.GetterAccessibility, propDeclaringType, receiverType)
        }
        return prop.HasGetter &&
            prop.ReturnRefKind == RefKind.Ref &&
            IsSourceInstanceMemberAccessible(prop.GetterAccessibility, propDeclaringType, receiverType)
    }

    private func HasInPlaceCompoundAssignmentOperator(
        prop PropertySymbol,
        propDeclaringType TypeSymbol,
        receiverType TypeSymbol,
        compoundSyntax EventSubscriptionExpressionSyntax?
    ) bool {
        if compoundSyntax == nil || !(propDeclaringType is StructSymbol propOwnerStruct) {
            return false
        }
        let propertyType = if receiverType is StructSymbol recvStruct {
            recvStruct.SubstituteMemberType(prop.Type) ?? propOwnerStruct.SubstituteMemberType(prop.Type) ?? prop.Type
        } else {
            propOwnerStruct.SubstituteMemberType(prop.Type) ?? prop.Type
        }
        if propertyType is not StructSymbol targetStruct {
            return false
        }
        if compoundSyntax.IsIncrementDecrement && !targetStruct.IsClass && prop.ReturnRefKind != RefKind.Ref {
            return false
        }
        let operatorName string? = OperatorNames.TryGetCompoundAssignmentName(compoundSyntax.OperatorToken.Kind)
        if operatorName == nil ||
            !TypeMemberModel.TryGetMethodIncludingInherited(targetStruct, operatorName, out var op) ||
            op == nil ||
            op.IsStatic {
            return false
        }
        let parameterOffset = if op.ExplicitReceiverParameter == nil { 0 } else { 1 }
        if op.Parameters.Length != parameterOffset + 1 {
            return false
        }
        let parameterType = targetStruct.SubstituteMemberType(op.Parameters[parameterOffset].Type) ??
            op.Parameters[parameterOffset].Type
        let boundRhs = BindExpression(compoundSyntax.Value)
        return boundRhs.Type != TypeSymbol.Error && Conversion.Classify(boundRhs.Type, parameterType).Exists
    }

    private func SatisfiesSourcePropertyAccess(
        prop PropertySymbol,
        propDeclaringType TypeSymbol,
        receiverType TypeSymbol,
        receiver BoundExpression,
        kind NilableMemberAccessKind,
        compoundSyntax EventSubscriptionExpressionSyntax?
    ) bool -> if kind == NilableMemberAccessKind.Write {
        CanWriteSourceProperty(prop, propDeclaringType, receiverType, receiver)
    } else {
        CanReadSourceProperty(prop, propDeclaringType, receiverType) &&
            (
                HasInPlaceCompoundAssignmentOperator(prop, propDeclaringType, receiverType, compoundSyntax) ||
                    CanWriteSourceProperty(prop, propDeclaringType, receiverType, receiver)
            )
    }

    private func BindImportedRefField(syntax SyntaxNode, receiver BoundExpression, field FieldInfo) BoundExpression {
        let fieldType = MemberLookup.GetClrFieldTypeSymbol(receiver.Type, field)
        if fieldType is not ByRefTypeSymbol {
            Diagnostics.ReportManagedReference(syntax.Location, "cannot import ref field '${field.Name}'")
            return BoundErrorExpression(syntax)
        }
        return BoundDereferenceExpression(syntax, BoundClrPropertyAccessExpression(nil, receiver, field, fieldType))
    }

    private func SatisfiesSourceFieldAccess(
        field FieldSymbol,
        fieldDeclaringType TypeSymbol,
        receiverType TypeSymbol,
        receiver BoundExpression
    ) bool -> IsSourceInstanceMemberAccessible(field.Accessibility, fieldDeclaringType, receiverType) &&
        (
            !field.IsReadOnly ||
                IsReadOnlyFieldAssignmentAllowed(field, fieldDeclaringType, ReceiverExpressionIsThis(receiver))
        )

    private func SatisfiesClrDataMemberAccess(
        member MemberInfo,
        receiver BoundExpression,
        fromDerivedType bool,
        kind NilableMemberAccessKind
    ) bool {
        switch member {
            case clrProp is PropertyInfo {
                if clrProp.GetIndexParameters().Length != 0 {
                    return false
                }
                let familyAllowed = fromDerivedType && IsFamilyAccessibleClrMember(clrProp.DeclaringType, receiver)
                let canRead = GetVisibleGetter(clrProp, fromDerivedType: familyAllowed) != nil
                let setter = GetVisibleSetter(clrProp, fromDerivedType: familyAllowed)
                let canWrite = setter != nil &&
                    (!ImportedTypeSymbol.IsInitOnlySetter(setter) || IsInitOnlyAssignmentContext(receiver))
                return if kind == NilableMemberAccessKind.Write { canWrite } else { canRead && canWrite }
            }
            case clrFld is FieldInfo {
                let familyAllowed = fromDerivedType && IsFamilyAccessibleClrMember(clrFld.DeclaringType, receiver)
                let visible = ClrMemberVisibility.IsVisible(clrFld, CanAccessInternalsOf(clrFld.DeclaringType)) ||
                    familyAllowed
                return visible && !clrFld.IsInitOnly && !clrFld.IsLiteral
            }
            default {
                return false
            }
        }
    }

    private func IsApplicableNullableUnderlyingMember(
        receiver BoundExpression,
        underlyingType TypeSymbol,
        memberNameSyntax NameExpressionSyntax,
        kind NilableMemberAccessKind,
        compoundSyntax EventSubscriptionExpressionSyntax? = nil
    ) bool {
        if underlyingType.IsStatedNullable || underlyingType == TypeSymbol.Error {
            return false
        }
        let memberName = memberNameSyntax.IdentifierToken.ValueText
        let narrowedReceiver = BoundConversionExpression(receiver.Syntax, underlyingType, receiver)
        let diagnosticMark = Diagnostics.Count
        probingNullableUnderlyingMemberDepth++
        try {
            if kind != NilableMemberAccessKind.Read {
                return HasWritableOrEventUnderlyingMember(
                    narrowedReceiver,
                    underlyingType,
                    memberName,
                    kind,
                    compoundSyntax
                )
            }
            if underlyingType is TypeParameterSymbol tpRecv {
                let tpMember = BindTypeParameterInstanceMemberAccess(
                    tpRecv,
                    narrowedReceiver,
                    memberNameSyntax,
                    requireProvenNonNull: false
                )
                if tpMember != nil &&
                    !(tpMember is BoundErrorExpression) &&
                    !Diagnostics.HasErrorSince(diagnosticMark) {
                    if tpMember.Syntax == nil {
                        tpMember.AnchorSyntax(memberNameSyntax)
                    }
                    ProtectedReceiverDiagnostics.Report(tpMember, this.function, Diagnostics)
                    if !Diagnostics.HasErrorSince(diagnosticMark) {
                        return true
                    }
                }
                return !$scope.TryLookupExtensionFunctions(tpRecv, memberName).IsDefaultOrEmpty ||
                    ImportedExtensionMayApply(tpRecv, memberName, callSyntax: nil)
            }
            let probed = BindAccessorStepCore(narrowedReceiver, classSymbol: nil, memberNameSyntax)
            if !(probed is BoundErrorExpression) && !Diagnostics.HasErrorSince(diagnosticMark) {
                if probed.Syntax == nil {
                    probed.AnchorSyntax(memberNameSyntax)
                }
                ProtectedReceiverDiagnostics.Report(probed, this.function, Diagnostics)
                if Diagnostics.HasErrorSince(diagnosticMark) {
                    return false
                }
                if probed is BoundMethodGroupExpression userGroup {
                    let candidates = if userGroup.Function != nil {
                        ImmutableArray.Create(userGroup.Function)
                    } else {
                        userGroup.Candidates
                    }
                    return candidates.Any(
                        (m FunctionSymbol) -> m.IsExtension ||
                            IsSourceInstanceMemberAccessible(
                                m.Accessibility,
                                m.ReceiverType ?? underlyingType,
                                underlyingType
                            )
                    )
                }
                if probed is BoundClrMethodGroupExpression{DeclaringType: nil} {
                    return ImportedExtensionMayApply(underlyingType, memberName, callSyntax: nil)
                }
                return true
            }
            return false
        } finally {
            probingNullableUnderlyingMemberDepth--
            Diagnostics.TruncateTo(diagnosticMark)
        }
    }

    private func HasWritableOrEventUnderlyingMember(
        narrowedReceiver BoundExpression,
        underlyingType TypeSymbol,
        memberName string,
        kind NilableMemberAccessKind,
        compoundSyntax EventSubscriptionExpressionSyntax? = nil
    ) bool {
        let allowEvents = kind is NilableMemberAccessKind.CompoundWriteOrEventAdd or
            NilableMemberAccessKind.CompoundWriteOrEventRemove
        let isEventAdd = kind == NilableMemberAccessKind.CompoundWriteOrEventAdd
        if underlyingType is TupleTypeSymbol tupleSym {
            return TryGetTupleElementIndex(memberName, tupleSym, out _)
        }
        if underlyingType is StructSymbol structSym {
            if allowEvents &&
                !SourceValueMemberPrecedesInheritedEvent(structSym, memberName) &&
                TypeMemberModel.TryGetEvent(structSym, memberName, out var ev, out var evOwner) {
                return IsSourceInstanceMemberAccessible(ev.Accessibility, evOwner, underlyingType)
            }
            let hasProperty = TypeMemberModel.TryGetProperty(
                structSym,
                memberName,
                out var prop,
                out var propDeclaringType
            )
            let hasField = TypeMemberModel.TryGetFieldIncludingInherited(
                structSym,
                memberName,
                MemberQuery.Instance(MemberKinds.Field),
                out var field,
                out var fieldDeclaringType
            )
            if hasField &&
                (
                    !hasProperty ||
                        IsFieldAtLeastAsNearAsProperty(structSym, fieldDeclaringType!!, prop!!, propDeclaringType!!)
                ) {
                return SatisfiesSourceFieldAccess(field!!, fieldDeclaringType!!, underlyingType, narrowedReceiver)
            }
            if hasProperty {
                return SatisfiesSourcePropertyAccess(
                    prop!!,
                    propDeclaringType!!,
                    underlyingType,
                    narrowedReceiver,
                    kind,
                    compoundSyntax
                )
            }
            if GetInheritedClrBaseType(structSym) is Type inhClr {
                if allowEvents &&
                    MemberLookup.SafeGetEventIncludingSelfAndInterfaces(
                        inhClr,
                        memberName,
                        CanAccessInternalsOf(inhClr),
                        CanAccessInternalsOf,
                        (dt Type?) -> IsFamilyAccessibleClrMember(dt, narrowedReceiver)
                    ) is {} inhEvt {
                    let accessor = if isEventAdd { inhEvt.AddMethod } else { inhEvt.RemoveMethod }
                    return IsCallableClrEventAccessor(accessor, inhEvt.DeclaringType, narrowedReceiver)
                }
                var inhMember MemberInfo? = ClrTypeUtilities.SafeGetInheritedInstanceProperty(
                    inhClr,
                    memberName,
                    CanAccessInternalsOf
                )
                inhMember ??= ClrTypeUtilities.SafeGetInheritedInstanceField(inhClr, memberName, CanAccessInternalsOf)
                if inhMember != nil {
                    return SatisfiesClrDataMemberAccess(inhMember, narrowedReceiver, fromDerivedType: true, kind)
                }
            }
            return false
        }
        if underlyingType is InterfaceSymbol ifaceSym {
            if allowEvents && TypeMemberModel.TryGetEvent(ifaceSym, memberName, out var ifaceEv) {
                return AccessibilityChecker.IsAccessible(ifaceEv.Accessibility, ifaceSym, this.function)
            }
            if TypeMemberModel.TryGetPropertyWithOwner(ifaceSym, memberName, out var ifaceProp, out var ifaceOwner) &&
                ifaceOwner is InterfaceSymbol effIface {
                return SatisfiesSourcePropertyAccess(
                    ifaceProp,
                    effIface,
                    underlyingType,
                    narrowedReceiver,
                    kind,
                    compoundSyntax
                )
            }
            if allowEvents &&
                MemberLookup.GetInterfaceImportedBaseInstanceEvent(ifaceSym, memberName, out _) is {} ifaceClrEvt {
                let accessor = if isEventAdd { ifaceClrEvt.AddMethod } else { ifaceClrEvt.RemoveMethod }
                return IsCallableClrEventAccessor(accessor, ifaceClrEvt.DeclaringType, narrowedReceiver)
            }
            if MemberLookup.GetInterfaceImportedBaseInstanceProperty(
                ifaceSym,
                memberName,
                out _,
                requireReadable: false
            ) is {} ifaceClrProp {
                return SatisfiesClrDataMemberAccess(ifaceClrProp, narrowedReceiver, fromDerivedType: false, kind)
            }
            return false
        }
        if underlyingType is TypeParameterSymbol tpSym {
            if tpSym.UnwrappedClassConstraintStruct is StructSymbol tpClass &&
                HasWritableOrEventUnderlyingMember(narrowedReceiver, tpClass, memberName, kind, compoundSyntax) {
                return true
            }
            if tpSym.InterfaceConstraint is InterfaceSymbol tpIface &&
                HasWritableOrEventUnderlyingMember(narrowedReceiver, tpIface, memberName, kind, compoundSyntax) {
                return true
            }
            let tpImportedConstraint TypeSymbol? = tpSym.ClrInterfaceConstraint ?? tpSym.ClassConstraint
            if tpImportedConstraint != nil &&
                !(tpImportedConstraint is StructSymbol) &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    tpImportedConstraint,
                    $scope.References,
                    allowSymbolicErasure: true
                ) is Type tpClr {
                if allowEvents &&
                    ClrTypeUtilities.SafeGetEventIncludingInterfaces(
                        tpClr,
                        memberName,
                        BindingFlags.Public | BindingFlags.Instance
                    ) is {} tpEvt {
                    let accessor = if isEventAdd { tpEvt.AddMethod } else { tpEvt.RemoveMethod }
                    return IsCallableClrEventAccessor(accessor, tpEvt.DeclaringType, narrowedReceiver)
                }
                if ClrTypeUtilities.SafeGetPropertyIncludingInterfaces(
                    tpClr,
                    memberName,
                    BindingFlags.Public | BindingFlags.Instance
                ) is {} tpProp {
                    return SatisfiesClrDataMemberAccess(tpProp, narrowedReceiver, fromDerivedType: false, kind)
                }
            }
            return false
        }
        if TryGetClrInstanceMemberReceiverType(narrowedReceiver, out var clrInstanceReceiverType, $scope.References) &&
            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                clrInstanceReceiverType,
                $scope.References,
                allowSymbolicErasure: true
            ) is Type declaredClr &&
            $scope.References?.TryGetMemberLookupType(declaredClr, out var lookupClr) == true {
            if allowEvents &&
                MemberLookup.SafeGetEventIncludingSelfAndInterfaces(
                    lookupClr,
                    memberName,
                    CanAccessInternalsOf(lookupClr),
                    CanAccessInternalsOf,
                    (dt Type?) -> IsFamilyAccessibleClrMember(dt, narrowedReceiver)
                ) is {} clrEvt {
                let accessor = if isEventAdd { clrEvt.AddMethod } else { clrEvt.RemoveMethod }
                return IsCallableClrEventAccessor(accessor, clrEvt.DeclaringType, narrowedReceiver)
            }
            var clrMember MemberInfo? = SafeGetVisibleInstanceProperty(lookupClr, memberName)
            if clrMember is PropertyInfo idxProp && idxProp.GetIndexParameters().Length != 0 {
                clrMember = nil
            }
            clrMember ??= SafeGetVisibleInstanceField(lookupClr, memberName)
            if clrMember != nil {
                return SatisfiesClrDataMemberAccess(clrMember, narrowedReceiver, fromDerivedType: false, kind)
            }
        }
        return HasApplicableImportedExtensionProperty(
            narrowedReceiver,
            memberName,
            requireWrite: true,
            requireRead: kind != NilableMemberAccessKind.Write
        )
    }

    /// Issue #672: resolves a nested CLR type from the left part of an
    /// accessor expression when the enclosing type is already known (i.e.
    /// [`classSymbol`](paramref) is non-null). Supports single-level
    /// nesting (left part is a (cref:NameExpressionSyntax)) and
    /// multi-level nesting (left part is an (cref:AccessorExpressionSyntax)
    /// whose segments form a chain of nested types).
    private func TryResolveNestedTypeFromAccessorLeft(
        classSymbol ImportedClassSymbol,
        leftPart ExpressionSyntax,
        @NotNullWhen(true) out nestedClassSymbol ImportedClassSymbol?,
        out failureHandled bool,
        sourceContainer TypeSymbol? = nil
    ) bool {
        nestedClassSymbol = nil
        failureHandled = false
        if leftPart is NameExpressionSyntax nameExpr {
            let name = nameExpr.IdentifierToken.ValueText
            // Only resolve as a nested type when the name is NOT a static
            // field/property or method group — those take precedence.
            if classSymbol.TryLookupMember(name, nameExpr, out _) {
                return false
            }
            if !classSymbol.GetStaticMethodGroup(name).IsEmpty {
                return false
            }
            if TryResolveNestedClrTypeForUseSite(
                classSymbol.ClassType,
                name,
                out var nestedType,
                out var declaringContainer
            ) {
                if nestedType.IsGenericTypeDefinition && declaringContainer.IsConstructedGenericType {
                    let outerReceiver = classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver
                    GetEffectiveClrNestedEnclosingArguments(
                        classSymbol.ClassType,
                        outerReceiver,
                        declaringContainer,
                        out var enclosingClrArgs,
                        out var enclosingSymbolicArgs,
                        out _
                    )
                    if nestedType.GetGenericArguments().Length == enclosingClrArgs.Length {
                        return TryCloseImportedGenericTypeReceiver(
                            nestedType,
                            enclosingSymbolicArgs,
                            nameExpr,
                            out nestedClassSymbol,
                            out failureHandled
                        )
                    }
                }
                let nested = $scope.CreateImportedClassSymbol(nestedType, nameExpr)
                nestedClassSymbol = CloseImportedNestedType(
                    declaringContainer,
                    nested,
                    nameExpr,
                    classSymbol.SymbolicReceiver,
                    classSymbol.ConstructedReceiver
                )
                return true
            }
            return false
        }
        if leftPart is (GenericNameExpressionSyntax or IndexExpressionSyntax) &&
            TryGetGenericSegmentNameAndArity(leftPart, out var genericIdentifier, out var genericArity) {
            let genericName = genericIdentifier.ValueText
            if classSymbol.TryLookupMember(genericName, nil, out _) ||
                !classSymbol.GetStaticMethodGroup(genericName).IsEmpty {
                return false
            }
            if !TryResolveNestedClrTypeForUseSite(
                classSymbol.ClassType,
                genericName + "`" + genericArity.ToString(),
                out var nestedGenericType,
                out var declaringContainer
            ) {
                let isArityBlocked((int32) -> bool)? = if sourceContainer != nil {
                    (candidateArity int32) -> IsSourceNestedArityBlocked(sourceContainer, genericName, candidateArity)
                } else {
                    default(((int32) -> bool)?)
                }
                if TryFindNestedClrTypeExpectedArity(
                    classSymbol,
                    genericName,
                    genericArity,
                    out var clrExpectedArity,
                    isArityBlocked
                ) {
                    let sourceExpectedArity = if sourceContainer != nil {
                        $scope.GetNestedGenericTypeArityInHierarchy(sourceContainer, genericName, genericArity)
                    } else {
                        0
                    }
                    let expectedArity = if sourceExpectedArity > 0 &&
                        (clrExpectedArity == 0 || sourceExpectedArity < clrExpectedArity) {
                        sourceExpectedArity
                    } else {
                        clrExpectedArity
                    }
                    BindTypeArgumentsForRejectionRecovery(leftPart)
                    if expectedArity == 0 {
                        Diagnostics.ReportTypeNotGeneric(genericIdentifier.Location, genericName)
                    } else {
                        Diagnostics.ReportWrongTypeArgumentCount(
                            GetTypeReceiverTypeArgumentsLocation(leftPart),
                            genericName,
                            expectedArity,
                            genericArity
                        )
                    }
                    failureHandled = true
                }
                return false
            }
            let diagMark = Diagnostics.Count
            if !TryBindGenericImportSegmentTypeArguments(leftPart, genericArity, out var segmentTypeArgs) {
                Diagnostics.TruncateTo(diagMark)
                return false
            }
            let outerReceiver = classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver
            GetEffectiveClrNestedEnclosingArguments(
                classSymbol.ClassType,
                outerReceiver,
                declaringContainer,
                out var outerClrArgs,
                out var outerSymbolicArgs,
                out _
            )
            if nestedGenericType.GetGenericArguments().Length != outerClrArgs.Length + segmentTypeArgs.Length {
                return false
            }
            let combinedArgs = ImmutableArray.CreateBuilder[TypeSymbol](outerClrArgs.Length + segmentTypeArgs.Length)
            combinedArgs.AddRange(outerSymbolicArgs)
            combinedArgs.AddRange(segmentTypeArgs)
            return TryCloseImportedGenericTypeReceiver(
                nestedGenericType,
                combinedArgs.MoveToImmutable(),
                leftPart,
                out nestedClassSymbol,
                out failureHandled
            )
        }
        if leftPart is AccessorExpressionSyntax accessor {
            // Multi-level nesting: recursively resolve the left side first,
            // then resolve the right side as a nested type of that.
            if !TryResolveNestedTypeFromAccessorLeft(
                classSymbol,
                accessor.LeftPart,
                out var intermediateSymbol,
                out failureHandled
            ) {
                return false
            }
            return TryResolveNestedTypeFromAccessorLeft(
                intermediateSymbol,
                accessor.RightPart,
                out nestedClassSymbol,
                out failureHandled
            )
        }
        return false
    }

    private func BindIndexExpression(syntax IndexExpressionSyntax) BoundExpression {
        if syntax.IsNullConditional {
            // ADR-0073 / issue #710: `a?[i]` evaluates `a` once; if nil, the
            // whole expression is nil (without touching the indexer or the
            // index operand). Otherwise it indexes the captured value once.
            return BindNullConditionalIndexExpression(syntax)
        }
        // ADR-0225 D3 (#6452): a leading-dot member access can follow a constructed generic type
        // receiver (`Box[int32]\n.Default`) that ends at the last source token before the cut.
        let pushed = Diagnostics.PushStandaloneTypeReceiverContinuationIf(
            CanContinueAsMemberAccessTypeOrNamespaceReceiver(syntax)
        )
        try {
            let previousAllowedFixedBuffer = binderCtx.AllowedMovableFixedBufferSyntax
            if binderCtx.SuppressedMovableFixedBufferIndexSyntaxes?.Contains(syntax) != true &&
                syntax.Indices.Count == 1 &&
                !(syntax.Index is RangeExpressionSyntax) {
                binderCtx.AllowedMovableFixedBufferSyntax = GetRightmostMemberNameSyntax(syntax.Target)
            }
            var target BoundExpression
            try {
                target = BindExpression(syntax.Target)
            } finally {
                binderCtx.AllowedMovableFixedBufferSyntax = previousAllowedFixedBuffer
            }
            // #6179: a later indexer of a type in the target's hierarchy can be better. The target is recorded
            // before the index arguments convert, so their reports see it.
            PrefixRetarget.NoteIndexTarget(syntax.Target, target.Type)
            if syntax.Indices.Count > 1 || IsRectangularArrayType(target.Type) {
                return BindRectangularIndexAgainstTarget(target, syntax.Indices, syntax.Target.Location)
            }
            return BindIndexAgainstTarget(target, syntax.Index, syntax.Target.Location, targetSyntax: syntax.Target)
        } finally {
            Diagnostics.PopStandaloneTypeReceiverContinuationIf(pushed)
        }
    }

    private func BindRectangularIndexAgainstTarget(
        target BoundExpression,
        indexSyntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        targetLocation TextLocation
    ) BoundExpression {
        var target = PlatformCoercion.InsertCheck(target, targetLocation, "an indexer receiver")
        let targetAnchor SyntaxNode? = target.Syntax ??
            (
                if indexSyntaxes.Count > 0 {
                    (indexSyntaxes[0].Parent as IndexExpressionSyntax)?.Target ?? indexSyntaxes[0]
                } else {
                    default(SyntaxNode?)
                }
            )
        ApplySubExpressionNarrowingEffects(targetAnchor, target)
        if ReportUnresolvedTargetlessValues(target, targetLocation) {
            return BoundErrorExpression(nil)
        }
        let rectangular RectangularArrayTypeSymbol? = GetRectangularArrayTypeForBinding(target.Type)
        var preBoundMultiArguments = default(ImmutableArray[BoundExpression])
        if rectangular == nil && (target.Type is StructSymbol or InterfaceSymbol) {
            // ADR-0187 / issue #4350: a multi-parameter user indexer
            // (`this[index int32, fromEnd bool]`) is read with the same
            // comma-separated index list as a rectangular array.
            let BindAll = func() ImmutableArray[BoundExpression] {
                let bound = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
                for indexSyntax in indexSyntaxes {
                    bound.Add(BindIndexArgumentExpression(indexSyntax))
                }
                return bound.MoveToImmutable()
            }
            if TryResolveUserIndexer(
                target.Type,
                indexSyntaxes.Count,
                BindAll,
                targetLocation,
                out var multiIndexer,
                out var multiSubstitution,
                out var multiArguments,
                out var multiReported,
                out var multiView
            ) {
                var read = BindUserIndexerRead(
                    ViewIndexerReceiver(target, multiView, targetLocation),
                    multiIndexer,
                    multiSubstitution,
                    (i int32, parameterType TypeSymbol) -> BindUserIndexerArgument(
                        indexSyntaxes[i],
                        multiArguments,
                        nil,
                        multiIndexer!!.Parameters[i],
                        parameterType,
                        i
                    ),
                    targetLocation,
                    indexSyntaxes.Count,
                    receiverTypeOverride: target.Type,
                    indexSyntaxAt: (k int32) -> if k < indexSyntaxes.Count {
                        indexSyntaxes[k]
                    } else {
                        default(ExpressionSyntax?)
                    }
                )
                if verifyCallArgumentsAfterConversions != nil {
                    read = verifyCallArgumentsAfterConversions(
                        indexSyntaxes,
                        read,
                        () -> BindRectangularIndexAgainstTarget(target, indexSyntaxes, targetLocation)
                    ) ??
                        read
                }
                return read
            }
            if multiReported {
                return FailedMultiIndexError(target, multiArguments)
            }
            preBoundMultiArguments = multiArguments
        }
        let multiClrTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol multiStruct {
                    GetInheritedClrBaseType(multiStruct)
                } else {
                    default(Type?)
                }
            )
        if rectangular == nil &&
            (
                target.Type is ImportedTypeSymbol or
                    StructSymbol ||
                    target.Type.HasNullabilityAnnotation ||
                    ConversionMetadataHelpers.IsHandleBackedType(target.Type)
            ) &&
            multiClrTarget != nil {
            // Issue #4350: a multi-parameter IMPORTED indexer — the runtime's
            // `Slice<T>.this[int index, bool fromEnd]`, reached through the
            // native `slice[T]` view — resolves through the same CLR indexer
            // overload resolution as a single index.
            let multiClrArguments = if !preBoundMultiArguments.IsDefault {
                preBoundMultiArguments
            } else {
                let builder = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
                for indexSyntax in indexSyntaxes {
                    builder.Add(BindIndexArgumentExpression(indexSyntax))
                }
                builder.MoveToImmutable()
            }
            let allowProtectedMultiIndexer = IsFamilyAccessibleClrMember(multiClrTarget, target)
            let multiOutcome = this.memberLookup.TryResolveClrIndexer(
                target.Type,
                multiClrTarget,
                multiClrArguments,
                out var multiClrIndexer,
                out var multiResolvedArguments,
                fromDerivedType: allowProtectedMultiIndexer
            )
            if multiOutcome == ClrIndexerResolutionOutcome.Resolved &&
                multiClrIndexer != nil &&
                GetVisibleGetter(multiClrIndexer, fromDerivedType: allowProtectedMultiIndexer) != nil {
                if TryReportMissingApplicableInstanceIndexer(
                    targetLocation,
                    target,
                    multiClrTarget,
                    multiClrArguments.Length,
                    maxLevel: multiClrIndexer.DeclaringType
                ) {
                    return FailedMultiIndexError(target, multiClrArguments)
                }
                let elementType = if target.Type is ImportedTypeSymbol importedTarget {
                    MapErasedIndexerElementType(importedTarget, multiClrIndexer)
                } else {
                    MemberLookup.GetClrPropertyTypeSymbol(target.Type, multiClrIndexer)
                }
                let convertedArguments = BindClrIndexerArguments(
                    target.Type,
                    multiClrIndexer,
                    multiResolvedArguments,
                    targetLocation,
                    indexSyntaxes
                )
                var clrIndex BoundExpression = BoundClrIndexExpression(
                    nil,
                    target,
                    multiClrIndexer,
                    convertedArguments,
                    elementType
                )
                if verifyCallArgumentsAfterConversions != nil {
                    clrIndex = verifyCallArgumentsAfterConversions(
                        indexSyntaxes,
                        clrIndex,
                        () -> BindRectangularIndexAgainstTarget(target, indexSyntaxes, targetLocation)
                    ) ??
                        clrIndex
                }
                return ConversionClassifier.AutoDereferenceRefReturn(clrIndex)
            }
            if multiOutcome == ClrIndexerResolutionOutcome.Resolved &&
                multiClrIndexer != nil &&
                !allowProtectedMultiIndexer &&
                GetVisibleGetter(multiClrIndexer, fromDerivedType: true) != nil &&
                CanReportProtectedClrInstanceAccess(multiClrIndexer.DeclaringType, target) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    targetLocation,
                    multiClrIndexer.Name,
                    ClrTypeDisplayName(multiClrIndexer.DeclaringType ?? multiClrTarget)
                )
                return FailedMultiIndexError(target, multiClrArguments)
            }
            if multiOutcome == ClrIndexerResolutionOutcome.Resolved {
                Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                return FailedMultiIndexError(target, multiClrArguments)
            }
            if !allowProtectedMultiIndexer &&
                multiOutcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                this.memberLookup.TryResolveClrIndexer(
                    target.Type,
                    multiClrTarget,
                    multiClrArguments,
                    out var protMultiClrIndexer,
                    out _,
                    fromDerivedType: true
                ) == ClrIndexerResolutionOutcome.Resolved &&
                protMultiClrIndexer != nil &&
                GetVisibleGetter(protMultiClrIndexer, fromDerivedType: true) != nil &&
                GetVisibleGetter(protMultiClrIndexer) == nil &&
                CanReportProtectedClrInstanceAccess(protMultiClrIndexer.DeclaringType, target) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    targetLocation,
                    protMultiClrIndexer.Name,
                    ClrTypeDisplayName(protMultiClrIndexer.DeclaringType ?? multiClrTarget)
                )
                return FailedMultiIndexError(target, multiClrArguments)
            }
            if (
                multiOutcome == ClrIndexerResolutionOutcome.Ambiguous ||
                    multiOutcome == ClrIndexerResolutionOutcome.MissingAssemblyReference
            ) &&
                ReportClrIndexerResolutionFailure(multiOutcome, targetLocation) {
                return FailedMultiIndexError(target, multiClrArguments)
            }
            if TryReportMissingApplicableInstanceIndexer(
                targetLocation,
                target,
                multiClrTarget,
                multiClrArguments.Length
            ) {
                return FailedMultiIndexError(target, multiClrArguments)
            }
            if TryBindImportedExtensionIndexerRead(
                target,
                ExtractIndexLocations(indexSyntaxes),
                multiClrArguments,
                targetLocation,
                out var multiExtIdx,
                out _
            ) {
                return multiExtIdx
            }
            if ReportClrIndexerResolutionFailure(
                multiOutcome,
                targetLocation,
                multiClrTarget,
                multiClrArguments.Length
            ) {
                return FailedMultiIndexError(target, multiClrArguments)
            }
            preBoundMultiArguments = multiClrArguments
        }
        if rectangular == nil {
            let extMultiArgs = if !preBoundMultiArguments.IsDefault {
                preBoundMultiArguments
            } else {
                let builder = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
                for indexSyntax in indexSyntaxes {
                    builder.Add(BindIndexArgumentExpression(indexSyntax))
                }
                builder.MoveToImmutable()
            }
            let targetMultiReflectionClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                target.Type,
                $scope.References,
                allowSymbolicErasure: true
            )
            if TryReportMissingApplicableInstanceIndexer(
                targetLocation,
                target,
                targetMultiReflectionClr,
                extMultiArgs.Length
            ) {
                return FailedMultiIndexError(target, extMultiArgs)
            }
            if TryBindImportedExtensionIndexerRead(
                target,
                ExtractIndexLocations(indexSyntaxes),
                extMultiArgs,
                targetLocation,
                out var fallbackMultiExtIdx,
                out _
            ) {
                return fallbackMultiExtIdx
            }
            if targetMultiReflectionClr is {} multiMissingClr &&
                TryReportMissingAssemblyReferenceForMember(
                    targetLocation,
                    multiMissingClr,
                    "Item",
                    isStatic: false,
                    callArgCount: extMultiArgs.Length
                ) {
                return FailedMultiIndexError(target, extMultiArgs)
            }
            Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
            return FailedMultiIndexError(target, extMultiArgs)
        }
        if indexSyntaxes.Count != rectangular.Rank {
            Diagnostics.ReportRectangularArrayIndexRankMismatch(targetLocation, rectangular.Rank, indexSyntaxes.Count)
            return BoundErrorExpression(nil)
        }
        let indices = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
        for indexSyntax in indexSyntaxes {
            let boundIndex = BindRectangularArrayElementIndex(indexSyntax)
            ApplySubExpressionNarrowingEffects(indexSyntax, boundIndex)
            indices.Add(boundIndex)
        }
        return BoundIndexExpression(nil, target, indices.MoveToImmutable(), rectangular.ElementType)
    }

    // ADR-0073 / issue #710: bind `target?[index]`. The receiver is evaluated
    // exactly once into a synthetic capture local; the indexed access is then
    // bound against the capture and wrapped in a
    // BoundNullConditionalAccessExpression so the existing lowering and emit
    // pipeline (which already handles `?.`) covers the new form for free.
    private func BindNullConditionalIndexExpression(syntax IndexExpressionSyntax) BoundExpression {
        let receiver = BindExpression(syntax.Target)
        // #6179: see BindIndexExpression.
        PrefixRetarget.NoteIndexTarget(syntax.Target, receiver.Type)
        if receiver is BoundErrorExpression {
            return receiver
        }
        return BindNullConditionalIndexFromBoundTarget(receiver, syntax)
    }

    // ADR-0073 / issue #710: shared core for `?[i]` binding. Splits the
    // already-bound receiver into capture + indexed access so nested
    // accessor-chain entry points (e.g. the `IndexExpressionSyntax` case in
    // BindAccessorStep that handles `a.b?[i]`) can reuse the same logic.
    private func BindNullConditionalIndexFromBoundTarget(
        receiver BoundExpression,
        syntax IndexExpressionSyntax
    ) BoundExpression {
        if ReportUnresolvedTargetlessValues(receiver, syntax.Target.Location) {
            return BoundErrorExpression(nil)
        }
        let receiverType = receiver.Type
        var underlying TypeSymbol
        if receiverType.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            underlying = nullableUnderlying
        } else if receiverType.TryGetPlatformUnderlying(out var platformUnderlying) {
            underlying = platformUnderlying
        } else if receiverType is TypeParameterSymbol tp && !Binder.SatisfiesNotNullConstraint(tp) {
            underlying = tp
        } else if receiverType == TypeSymbol.Null {
            // `nil?[i]` is statically nil.
            return BoundLiteralExpression(nil, nil)
        } else {
            // GS0300 (warning): the receiver of `?[...]` is non-nullable, so
            // the null-check is dead code. Suggest the plain `[...]` form.
            Diagnostics.ReportNullConditionalIndexReceiverNotNullable(syntax.OpenBracketToken.Location, receiverType)
            underlying = receiverType
        }
        ApplySubExpressionNarrowingEffects(receiver.Syntax, receiver)
        let captureName = "$$ncap_" +
            (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
        let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: underlying)
        return BindPossiblySkippedOperand(
            () -> {
                // Push a temp scope so the capture is in scope while we bind the
                // indexed access against it.
                $scope = BoundScope($scope)
                $scope.TryDeclareVariable(capture)
                let captureRef = BoundVariableExpression(nil, capture)
                let whenNotNull = if syntax.Indices.Count > 1 || IsRectangularArrayType(captureRef.Type) {
                    BindRectangularIndexAgainstTarget(captureRef, syntax.Indices, syntax.Target.Location)
                } else {
                    BindIndexAgainstTarget(
                        captureRef,
                        syntax.Index,
                        syntax.Target.Location,
                        targetSyntax: syntax.Target
                    )
                }
                $scope = $scope.Pop()
                if whenNotNull is BoundErrorExpression || whenNotNull.Type == TypeSymbol.Error {
                    return BoundErrorExpression(nil)
                }
                let resultType = binderCtx.BindSourceNullable(
                    whenNotNull.Type,
                    syntax.OpenBracketToken.Location,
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
                return BoundNullConditionalAccessExpression(nil, receiver, capture, whenNotNull, resultType, resultSlot)
            }
        )
    }

    private func BindIndexAgainstTarget(
        target BoundExpression,
        indexSyntax ExpressionSyntax,
        targetLocation TextLocation,
        boundIndexOverride BoundExpression? = nil,
        capturedReceiverAddress BoundExpression? = nil,
        targetSyntax ExpressionSyntax? = nil
    ) BoundExpression {
        var target = target
        // ADR-0186 §4/§5: an indexer receiver is a receiver. Checked and
        // unwrapped here for the same two reasons `BindAccessorStep` does it
        // — see `CheckPlatformReceiver`. Without the unwrap, indexing a
        // platform receiver reported GS0116 "type 'List[int32]!' is not
        // indexable", which is §5a's failure in its plainest form: the
        // receiver's platform-ness changed what member lookup found.
        target = PlatformCoercion.InsertCheck(target, targetLocation, "an indexer receiver")
        let targetAnchor SyntaxNode = target.Syntax ??
            targetSyntax ??
            (indexSyntax.Parent as IndexExpressionSyntax)?.Target ??
            indexSyntax
        ApplySubExpressionNarrowingEffects(targetAnchor, target)
        if ReportUnresolvedTargetlessValues(target, targetLocation) {
            return BoundErrorExpression(nil)
        }
        // ADR-0122 / issue #1014: pointer indexing `p[i]` == `*(p + i)`.
        if target.Type is PointerTypeSymbol pointerTarget {
            // ADR-0122 §3 / issue #1033: a `*void` pointer has no element type,
            // so `p[i]` (which lowers to `*(p + i)`) is rejected (GS0403); cast
            // to a typed pointer `*T` first.
            if TypeSymbol.IsVoidPointer(target.Type) {
                Diagnostics.ReportVoidPointerOperationNotAllowed(targetLocation, "index")
                return BoundErrorExpression(nil)
            }
            var pointerIndex = boundIndexOverride ?? BindExpression(indexSyntax)
            if pointerIndex is BoundErrorExpression {
                return pointerIndex
            }
            if !IsPointerOffsetType(pointerIndex.Type) {
                pointerIndex = if boundIndexOverride != nil {
                    conversions.BindConversion(indexSyntax.Location, pointerIndex, TypeSymbol.NInt)
                } else {
                    conversions.BindConversion(indexSyntax, TypeSymbol.NInt)
                }
            }
            let elementPointer = LowerPointerOffset(target, pointerTarget, pointerIndex, subtract: false)
            return BoundDereferenceExpression(nil, elementPointer)
        }
        // Issue #1016: a range operand (`a[lo..hi]`) slices the target rather
        // than indexing a single element.
        if indexSyntax is RangeExpressionSyntax rangeSyntax {
            return BindRangeSlice(target, rangeSyntax, targetLocation, capturedReceiverAddress)
        }
        if NativeSliceTypes.TryGetElement(target.Type, out _, out _) {
            return BindNativeSliceIndex(target, indexSyntax, boundIndexOverride)
        }
        // Issue #1022: a from-end index (`a[^n]`) reads the single element
        // `length - n`.
        if boundIndexOverride != nil && MemberLookupHandleQueries.IsWellKnownSystemIndex(boundIndexOverride.Type) {
            return BindSystemIndexAccess(
                target,
                boundIndexOverride,
                targetLocation,
                indexSyntax,
                capturedReceiverAddress
            )
        }
        var unwrappedIndexSyntax = indexSyntax
        while unwrappedIndexSyntax is ParenthesizedExpressionSyntax parenthesized {
            unwrappedIndexSyntax = parenthesized.Expression
        }
        if boundIndexOverride == nil && unwrappedIndexSyntax is FromEndIndexExpressionSyntax fromEndSyntax {
            return BindFromEndIndex(target, fromEndSyntax, targetLocation, capturedReceiverAddress)
        }
        // Issue #1038: an index whose value is a `System.Range` slices the
        // target (`let r = 1..3; a[r]`, or the inline `a[(1..3)]`), dispatching
        // to the same array/string/span/`this[System.Range]` shapes used by the
        // syntactic `a[1..3]` form. Bind the index once here and reuse the bound
        // expression in the ordinary index paths below to avoid re-binding.
        // `default`/interpolated index syntaxes can never be a range value and
        // keep their dedicated conversion handling, so they are not pre-bound.
        var boundIndex BoundExpression? = boundIndexOverride
        if boundIndex == nil &&
            !(indexSyntax is DefaultExpressionSyntax) &&
            !(indexSyntax is InterpolatedStringExpressionSyntax) {
            boundIndex = BindIndexArgumentExpression(indexSyntax)
            if boundIndex is BoundErrorExpression && !IsDeferredBranchyArgumentPlaceholder(boundIndex, out _) {
                return BoundErrorExpression.WithFailedOperands(target, boundIndex)
            }
            if IsSystemRangeType(boundIndex.Type) {
                return BindRangeValueSlice(target, boundIndex, targetLocation, indexSyntax, capturedReceiverAddress)
            }
            if MemberLookupHandleQueries.IsWellKnownSystemIndex(boundIndex.Type) {
                return BindSystemIndexAccess(target, boundIndex, targetLocation, indexSyntax, capturedReceiverAddress)
            }
        }
        let ConvertIndex = func(conversionTargetType TypeSymbol) BoundExpression {
            return if boundIndex != nil {
                conversions.BindConversion(indexSyntax.Location, boundIndex, conversionTargetType)
            } else {
                conversions.BindConversion(indexSyntax, conversionTargetType)
            }
        }
        var cachedBoundIndexArg BoundExpression? = boundIndex
        let BoundIndexArg = func() BoundExpression {
            if cachedBoundIndexArg != nil {
                return cachedBoundIndexArg
            }
            let bound = BindIndexArgumentExpression(indexSyntax)
            cachedBoundIndexArg = bound
            return bound
        }
        // Phase 3.A.4: map indexing `m[k]` — key bound to K, result type V.
        // The Go convention "zero value if missing" applies at evaluation;
        // the bound representation reuses BoundIndexExpression with the
        // element type set to V.
        if target.Type is MapTypeSymbol mapType {
            let key = ConvertIndex(mapType.KeyType)
            return BoundIndexExpression(nil, target, key, mapType.ValueType)
        }
        let element TypeSymbol? = GetIndexElementType(target.Type)
        if element != nil {
            // Issue #1279: array/slice element access accepts any integer-typed
            // index (matching C#). `boundIndex` is non-null for every non-
            // default/interpolated index; those two carry no natural type and
            // keep the historical int32 conversion driven by the target type.
            let index = if boundIndex != nil && !IsDeferredBranchyArgumentPlaceholder(boundIndex, out _) {
                ConvertArrayElementIndex(indexSyntax.Location, boundIndex, target.Type)
            } else {
                ConvertIndex(TypeSymbol.Int32)
            }
            return BoundIndexExpression(nil, target, index, element)
        }
        // Issue #1129: `string` is the primitive `TypeSymbol.String` (not an
        // `ImportedTypeSymbol`), so it matches none of the indexer-resolution
        // branches below. Model `s[i]` against .NET's `String` indexer
        // (`char this[int]` / `get_Chars(int)`), yielding a `char`. Issue #1279:
        // any integer-typed index is accepted; because `get_Chars` takes an
        // int32, the wider integer types convert (narrow) to int32. Emit already
        // lowers a `BoundIndexExpression` whose target is `string` to `get_Chars`
        // (#537).
        if target.Type == TypeSymbol.String {
            let stringCandidateIndex = if boundIndex != nil {
                boundIndex
            } else if indexSyntax is InterpolatedStringExpressionSyntax {
                BoundIndexArg()
            } else {
                default(BoundExpression?)
            }
            if stringCandidateIndex != nil &&
                !IsDeferredBranchyArgumentPlaceholder(stringCandidateIndex, out _) &&
                !IsWideIntegerIndexType(stringCandidateIndex.Type) &&
                !Conversion.Classify(stringCandidateIndex.Type, TypeSymbol.Int32).IsImplicit &&
                TryBindImportedExtensionIndexerRead(
                    target,
                    ImmutableArray.Create(indexSyntax.Location),
                    ImmutableArray.Create(stringCandidateIndex),
                    targetLocation,
                    out var stringExtIndexer,
                    out _
                ) {
                return stringExtIndexer
            }
            let index = if boundIndex != nil && !IsDeferredBranchyArgumentPlaceholder(boundIndex, out _) {
                ConvertStringCharIndex(indexSyntax.Location, boundIndex)
            } else {
                ConvertIndex(TypeSymbol.Int32)
            }
            return BoundIndexExpression(nil, target, index, TypeSymbol.Char)
        }
        // Phase 4 exit: CLR indexer read on an imported reference type
        // (e.g. `d["k"]` on Dictionary[string, int]). Pick a public
        // instance indexer (a `PropertyInfo` whose `GetIndexParameters()`
        // matches the single argument by assignability).
        // Issue #209: when the target carries inner-position nullable flags,
        // use them to type the element correctly (e.g., `list[0]` on `List<string?>` → `string?`).
        var clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneFound
        if target.Type is TypeParameterSymbol tpIndexTarget &&
            HasProvenNonNullTypeParameterReceiver(target, tpIndexTarget) &&
            HasConstrainedIndexerConstraint(tpIndexTarget) {
            let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
            if TryBindConstrainedTypeParameterIndexerRead(
                tpIndexTarget,
                target,
                nativeTarget,
                BoundIndexArg(),
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var constrainedRead,
                out clrIndexerOutcome,
                deferUserNoApplicable: false,
                out _
            ) {
                return constrainedRead
            }
        }
        let clrAnnotIdx Type? = if target.Type.HasNullabilityAnnotation {
            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                target.Type,
                $scope.References,
                allowSymbolicErasure: true
            )
        } else {
            default(Type?)
        }
        if clrAnnotIdx != nil {
            let idxArgsAnnot = ImmutableArray.Create(BoundIndexArg())
            let outcome = this.memberLookup.TryResolveClrIndexer(
                target.Type,
                clrAnnotIdx,
                idxArgsAnnot,
                out var idxPropAnnot,
                out var resolvedIdxArgsAnnot
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexSyntax.Location,
                    target,
                    clrAnnotIdx,
                    1,
                    maxLevel: idxPropAnnot!!.DeclaringType
                ) {
                    return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
                }
                // A successful CLR indexer resolution establishes a non-null property.
                if ClrMemberVisibility.GetVisibleGetter(
                    idxPropAnnot!!,
                    CanAccessInternalsOf(idxPropAnnot!!.DeclaringType)
                ) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression(nil)
                }
                let elemTypeAnnot = MemberLookup.GetClrPropertyTypeSymbol(target.Type, idxPropAnnot!!)
                let convertedIdxArgsAnnot = BindClrIndexerArguments(
                    target.Type,
                    idxPropAnnot!!,
                    resolvedIdxArgsAnnot,
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                return ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(
                        nil,
                        ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress),
                        idxPropAnnot!!,
                        convertedIdxArgsAnnot,
                        elemTypeAnnot
                    )
                )
            }
            clrIndexerOutcome = outcome
        }
        if target.Type is InterfaceSymbol {
            let ifaceReadClrAncestors = CollectConcreteSourceClrAncestors(target.Type, nil)
            if ifaceReadClrAncestors.Count > 0 &&
                TryBindJointNativeSingleArgIndexerRead(
                    tpIndexTarget: nil,
                    List[TypeSymbol]{target.Type},
                    ifaceReadClrAncestors,
                    target,
                    target,
                    BoundIndexArg(),
                    indexSyntax,
                    targetLocation,
                    capturedReceiverAddress,
                    out var ifaceJointRead,
                    out clrIndexerOutcome,
                    deferUserNoApplicable: false,
                    out _
                ) {
                return ifaceJointRead
            }
        }
        // ADR-0118 / issue #944: index access on a user-defined type that
        // declares an indexer member (`prop this[i T] U`). Binds `obj[i]` to a
        // call of the indexer getter (`obj.get_Item(i)`). ADR-0149 follow-up
        // (issue #2370): an INTERFACE-typed receiver dispatches through the
        // interface's own get_Item slot the same way. ADR-0187 / issue #4350:
        // a type may declare several overloaded indexers; the one taking the
        // written argument is selected by ordinary overload resolution.
        if (target.Type is StructSymbol or InterfaceSymbol) {
            if TryResolveUserIndexer(
                target.Type,
                argumentCount: 1,
                () -> ImmutableArray.Create(BoundIndexArg()),
                indexSyntax.Location,
                out var readIndexer,
                out var readSubstitution,
                out var readArguments,
                out var readReported,
                out var readView
            ) {
                if binderCtx.TryGetNarrowedAccessPath(target, out var targetPath, out _) &&
                    !targetPath.HasMembers &&
                    !targetPath.Root.Type.IsStatedNullable &&
                    FindDeclaredIndexer(
                        targetPath.Root.Type,
                        readIndexer,
                        MemberOperation.Read,
                        target.Type,
                        readSubstitution
                    ) is {} declaredIndexer {
                    target = DeclaredReceiver(targetPath.Root, target.Syntax)
                    readIndexer = declaredIndexer.Indexer
                    readSubstitution = declaredIndexer.Substitution
                    readView = declaredIndexer.View ?? target.Type
                }
                return BindUserIndexerRead(
                    ViewIndexerReceiver(
                        ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress),
                        readView,
                        targetLocation
                    ),
                    readIndexer,
                    readSubstitution,
                    (i int32, parameterType TypeSymbol) -> BindUserIndexerArgument(
                        indexSyntax,
                        readArguments,
                        boundIndex,
                        readIndexer!!.Parameters[i],
                        parameterType,
                        i
                    ),
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: target.Type,
                    indexSyntaxAt: (_ int32) -> indexSyntax
                )
            }
            if readReported {
                return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
            }
        }
        let clrTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol structTarget {
                    GetInheritedClrBaseType(structTarget)
                } else {
                    default(Type?)
                }
            )
        if (
            target.Type is ImportedTypeSymbol ||
                target.Type is StructSymbol ||
                ConversionMetadataHelpers.IsHandleBackedType(target.Type)
        ) &&
            clrTarget != nil {
            let idxArgs = ImmutableArray.Create(BoundIndexArg())
            let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrTarget, target)
            let outcome = this.memberLookup.TryResolveClrIndexer(
                target.Type,
                clrTarget,
                idxArgs,
                out var idxProp,
                out var resolvedIdxArgs,
                fromDerivedType: allowProtectedIndexer
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexSyntax.Location,
                    target,
                    clrTarget,
                    1,
                    maxLevel: idxProp!!.DeclaringType
                ) {
                    return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
                }
                // A successful CLR indexer resolution establishes a non-null property.
                if GetVisibleGetter(idxProp!!, fromDerivedType: allowProtectedIndexer) == nil {
                    if GetVisibleGetter(idxProp!!, fromDerivedType: true) != nil &&
                        CanReportProtectedClrInstanceAccess(idxProp!!.DeclaringType, target) &&
                        !allowProtectedIndexer {
                        Diagnostics.ReportProtectedMemberInaccessible(
                            targetLocation,
                            idxProp!!.Name,
                            ClrTypeDisplayName(idxProp!!.DeclaringType ?? clrTarget)
                        )
                    } else {
                        Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    }
                    return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
                }
                let elementType = ResolveIndexerElementType(target.Type, idxProp!!)
                let convertedIdxArgs = BindClrIndexerArguments(
                    target.Type,
                    idxProp!!,
                    resolvedIdxArgs,
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                return ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(
                        nil,
                        ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress),
                        idxProp!!,
                        convertedIdxArgs,
                        elementType
                    )
                )
            }
            if !allowProtectedIndexer &&
                outcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                this.memberLookup.TryResolveClrIndexer(
                    target.Type,
                    clrTarget,
                    idxArgs,
                    out var protIdxProp,
                    out _,
                    fromDerivedType: true
                ) == ClrIndexerResolutionOutcome.Resolved &&
                protIdxProp != nil &&
                GetVisibleGetter(protIdxProp, fromDerivedType: true) != nil &&
                GetVisibleGetter(protIdxProp) == nil &&
                CanReportProtectedClrInstanceAccess(protIdxProp.DeclaringType, target) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    targetLocation,
                    protIdxProp.Name,
                    ClrTypeDisplayName(protIdxProp.DeclaringType ?? clrTarget)
                )
                return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
            }
            clrIndexerOutcome = outcome
        }
        let targetSingleReflectionClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        )
        if clrIndexerOutcome != ClrIndexerResolutionOutcome.Ambiguous &&
            clrIndexerOutcome != ClrIndexerResolutionOutcome.MissingAssemblyReference {
            let singleIndexArg = BoundIndexArg()
            if TryReportMissingApplicableInstanceIndexer(indexSyntax.Location, target, targetSingleReflectionClr, 1) {
                return BoundErrorExpression.WithFailedOperands(target, singleIndexArg)
            }
            if TryBindImportedExtensionIndexerRead(
                target,
                ImmutableArray.Create(indexSyntax.Location),
                ImmutableArray.Create(singleIndexArg),
                targetLocation,
                out var importedExtIndexerRead,
                out _,
                capturedReceiverAddress
            ) {
                return importedExtIndexerRead
            }
        }
        if boundIndex != nil && ReportUnresolvedTargetlessValues(boundIndex, indexSyntax.Location) {
            return BoundErrorExpression.WithFailedOperands(target, boundIndex)
        }
        if !ReportClrIndexerResolutionFailure(clrIndexerOutcome, indexSyntax.Location, targetSingleReflectionClr, 1) &&
            target.Type != TypeSymbol.Error {
            if targetSingleReflectionClr is {} singleMissingClr &&
                TryReportMissingAssemblyReferenceForMember(
                    targetLocation,
                    singleMissingClr,
                    "Item",
                    isStatic: false,
                    callArgCount: 1
                ) {
                return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
            }
            Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
        }
        return BoundErrorExpression.WithFailedOperands(target, cachedBoundIndexArg)
    }

    private func FailedMultiIndexError(
        target BoundExpression,
        indices ImmutableArray[BoundExpression]
    ) BoundErrorExpression {
        let error = BoundErrorExpression.WithFailedOperands(target)
        if !indices.IsDefaultOrEmpty {
            for index in indices {
                error.KeepOperands(index)
            }
        }
        return error
    }

    private func FindDeclaredIndexer(
        declaredType TypeSymbol,
        indexer PropertySymbol,
        operation MemberOperation,
        receiverType TypeSymbol,
        selectedSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]?
    ) VisibleUserIndexer? {
        var declaredType = declaredType
        declaredType = if declaredType.TryGetStatedNullableUnderlying(out var declaredUnderlying) {
            declaredUnderlying
        } else {
            declaredType
        }
        let candidates = GetVisibleUserIndexers(declaredType)
        var overridden PropertySymbol? = indexer
        while overridden != nil {
            for candidate in candidates {
                if object.ReferenceEquals(candidate.Indexer, overridden) ||
                    (
                        overridden.Declaration != nil &&
                            object.ReferenceEquals(candidate.Indexer.Declaration, overridden.Declaration)
                    ) {
                    // A covariant override has a different result type than the
                    // declared slot; keep the original binding (fail-safe).
                    return if SamePropertySlot(indexer, candidate.Indexer, operation, receiverType) &&
                        object.Equals(
                            SubstituteIndexerType(candidate.Indexer.Type, candidate.Substitution),
                            SubstituteIndexerType(indexer.Type, selectedSubstitution)
                        ) {
                        candidate
                    } else {
                        nil
                    }
                }
            }
            overridden = overridden.OverriddenProperty
        }
        if !(declaredType is InterfaceSymbol) {
            return nil
        }
        let interfaceMatches = candidates
            .Where(
                (candidate VisibleUserIndexer) -> CanRecoverInterfacePropertySlot(
                    indexer,
                    candidate.Indexer,
                    operation,
                    receiverType
                ) &&
                    HasSameIndexerSignature(candidate.Indexer, indexer, candidate.Substitution)
            )
            .Take(2)
            .ToArray()
        return if interfaceMatches.Length == 1 { interfaceMatches[0] } else { nil }
    }

    private func HasSameIndexerSignature(
        candidate PropertySymbol,
        selected PropertySymbol,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]?
    ) bool {
        if candidate.Parameters.Length != selected.Parameters.Length ||
            candidate.ReturnRefKind != selected.ReturnRefKind ||
            !object.Equals(SubstituteIndexerType(candidate.Type, substitution), selected.Type) {
            return false
        }
        for var i = 0; i < candidate.Parameters.Length; i++ {
            if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                candidate.Parameters[i].RefKind,
                selected.Parameters[i].RefKind
            ) ||
                !object.Equals(
                    SubstituteIndexerType(candidate.Parameters[i].Type, substitution),
                    selected.Parameters[i].Type
                ) {
                return false
            }
        }
        return true
    }

    /// ADR-0149 follow-up (issue #2370): the interface counterpart of
    /// (cref:TryGetUserIndexer(StructSymbol, out PropertySymbol, out Dictionary{TypeParameterSymbol,
    /// TypeSymbol})).
    /// Walks [`target`](paramref) and its base interfaces
    /// ((cref:InterfaceSymbol.SelfAndAllBaseInterfaces)) for the first
    /// declared indexer (an interface may declare at most one `this[...]`
    /// slot per ADR-0149's parameter-shape uniqueness rule — multiple
    /// interfaces with DIFFERENT indexer shapes are disambiguated by the
    /// static receiver TYPE at the call site, exactly like ordinary named
    /// members), building the type-parameter substitution for a constructed
    /// generic receiver (e.g. `IBox[int32]` over `interface IBox[T]`).
    private func BindIndexedWriteThroughChain(
        chainBase BoundExpression?,
        remainingChain ExpressionSyntax,
        indexSyntax ExpressionSyntax,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        compoundOperatorToken SyntaxToken?,
        compoundRhsSyntax ExpressionSyntax?,
        diagnosticLocation TextLocation,
        outerSyntax SyntaxNode
    ) BoundExpression {
        if TrySplitAtLeftmostNullConditional(remainingChain, out var leftSyntax, out var rightSyntax) {
            let boundLeft = if chainBase == nil {
                BindExpression(leftSyntax)
            } else {
                BindAccessorStep(chainBase, nil, leftSyntax)
            }
            if boundLeft is BoundErrorExpression || boundLeft.Type == TypeSymbol.Error {
                return BoundErrorExpression(nil)
            }
            ApplySubExpressionNarrowingEffects(leftSyntax, boundLeft)
            let postLeftNarrowing = CaptureNarrowingBindSnapshot()
            var underlying TypeSymbol
            if boundLeft.Type.TryGetStatedNullableUnderlying(out var leftUnderlying) {
                underlying = leftUnderlying
            } else if boundLeft.Type == TypeSymbol.Null {
                // Statically nil receiver: assignment is a no-op. Produce a
                // bound literal null so the surrounding expression sees a
                // well-typed value; lowering treats `null` literals as
                // statement-position no-ops.
                return BoundLiteralExpression(nil, nil)
            } else {
                // Non-nullable receiver: `?.` degenerates to `.`, but we still
                // produce a nullable result type for syntactic consistency
                // with the read-side null-conditional path.
                underlying = boundLeft.Type
            }
            let captureName = "$$ncap_" +
                (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
            let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: underlying)
            return BindPossiblySkippedOperand(
                () -> {
                    $scope = BoundScope($scope)
                    $scope.TryDeclareVariable(capture)
                    let captureRef = BoundVariableExpression(nil, capture)
                    let whenNotNull = BindIndexedWriteThroughChain(
                        chainBase: captureRef,
                        remainingChain: rightSyntax!!,
                        indexSyntax,
                        valueSyntax,
                        boundValueOverride,
                        compoundOperatorToken,
                        compoundRhsSyntax,
                        diagnosticLocation,
                        outerSyntax
                    )
                    $scope = $scope.Pop()
                    intersectNarrowingWithSnapshot?(postLeftNarrowing)
                    if whenNotNull is BoundErrorExpression {
                        return whenNotNull
                    }
                    let resultType = binderCtx.BindSourceNullable(
                        whenNotNull.Type,
                        diagnosticLocation,
                        isOperator: true
                    )
                    if resultType == TypeSymbol.Error {
                        return BoundErrorExpression(outerSyntax)
                    }
                    var resultSlot LocalVariableSymbol? = nil
                    if resultType.TryGetStatedNullableUnderlying(out var nullableResultUnderlying) &&
                        ReflectionMetadataEmitter.IsValueTypeSymbol(nullableResultUnderlying) {
                        let resultSlotName = "$$nres_" +
                            binderCtx.NullConditionalCaptureCounter.ToString(CultureInfo.InvariantCulture)
                        resultSlot = LocalVariableSymbol(resultSlotName, isReadOnly: false, type: resultType)
                    }
                    return BoundNullConditionalAccessExpression(
                        nil,
                        boundLeft,
                        capture,
                        whenNotNull,
                        resultType,
                        resultSlot
                    )
                }
            )
        }
        let previousAllowedFixedBuffer = binderCtx.AllowedMovableFixedBufferSyntax
        if !(indexSyntax is RangeExpressionSyntax) {
            binderCtx.AllowedMovableFixedBufferSyntax = GetRightmostMemberNameSyntax(remainingChain)
        }
        var boundReceiver BoundExpression
        try {
            boundReceiver = if chainBase == nil {
                BindExpression(remainingChain)
            } else {
                BindAccessorStep(chainBase, nil, remainingChain)
            }
        } finally {
            binderCtx.AllowedMovableFixedBufferSyntax = previousAllowedFixedBuffer
        }
        if boundReceiver is BoundErrorExpression || boundReceiver.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(boundReceiver, remainingChain.Location)
            return BoundErrorExpression(nil)
        }
        if GetRectangularArrayTypeForBinding(boundReceiver.Type) is {} rectangularReceiver {
            Diagnostics.ReportRectangularArrayIndexRankMismatch(
                diagnosticLocation,
                rectangularReceiver.Rank,
                indexCount: 1
            )
            return BoundErrorExpression(outerSyntax)
        }
        if NativeSliceTypes.TryGetElement(boundReceiver.Type, out _, out _) &&
            compoundOperatorToken != nil &&
            compoundRhsSyntax != nil {
            ApplySubExpressionNarrowingEffects(remainingChain, boundReceiver)
            return BindNativeSliceCompoundAssignment(
                outerSyntax,
                boundReceiver,
                indexSyntax,
                compoundOperatorToken,
                compoundRhsSyntax,
                outerSyntax is CompoundIndexAssignmentExpressionSyntax && outerSyntax.ReturnsPreviousValue == true,
                outerSyntax is CompoundIndexAssignmentExpressionSyntax && outerSyntax.IsIncrementDecrement == true
            )
        }
        let tempName = "<idxAsn${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
        let tempVar = LocalVariableSymbol(tempName, isReadOnly: true, boundReceiver.Type){
            IsManagedPointerSlot = ContainsFixedBufferPointer(boundReceiver)
        }
        if !$scope.TryDeclareVariable(tempVar) {
            // Defensive: synthesized names cannot collide with user identifiers
            // (the `<...>` prefix is not a valid identifier token), so a failure
            // here means a duplicate synthesized name within the same scope,
            // which Interlocked.Increment guarantees against. Treat as fatal.
            throw InvalidOperationException("Failed to declare synthesized index-assignment target local '$tempName'.")
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var capturedRefReceiver BoundExpression? = nil
        var tempInitializer = boundReceiver
        // Capture a value-type lvalue address once when a `ref`/`in` extension indexer or mutable
        // value-type struct / ref-struct indexer may bind (#6335, #6388).
        if !Binder.IsReferenceTypeForConstraint(boundReceiver.Type) && IsLvalue(boundReceiver) {
            let receiverStorageReadOnly = IsReadOnlyIndexerReceiverStorage(boundReceiver)
            var shouldCaptureRef = false
            var isReadOnlyCapture = false
            if !receiverStorageReadOnly {
                // Keep writable capture for mutable struct and ref-struct lvalues even when an
                // `in` extension indexer is also in scope, so native `this[object]` compound writes
                // mutate the live receiver rather than a copy (#6388).
                shouldCaptureRef = true
                isReadOnlyCapture = false
            } else if TryGetByRefExtensionIndexerCaptureKind(boundReceiver.Type, true, out var extReadOnlyCapture) {
                shouldCaptureRef = true
                isReadOnlyCapture = extReadOnlyCapture
            }
            if shouldCaptureRef {
                let refAddr = BoundAddressOfExpression(
                    boundReceiver.Syntax,
                    boundReceiver,
                    unmanaged: false,
                    isReadOnly: isReadOnlyCapture
                )
                let refLocalName = "<idxRef${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                let refLocal = LocalVariableSymbol(refLocalName, isReadOnly: true, refAddr.Type){
                    IsReadOnlyManagedPointer = isReadOnlyCapture
                }
                $scope.TryDeclareVariable(refLocal)
                statements.Add(BoundVariableDeclaration(outerSyntax, refLocal, refAddr))
                capturedRefReceiver = BoundVariableExpression(nil, refLocal)
                // For an unconstrained or interface-constrained generic type parameter `T`, snapshot
                // reference-type instantiations while preserving the live address for value-type
                // instantiations via the shared runtime-generic capture helper (#6388).
                if boundReceiver.Type.StripTopLevelPlatform() is TypeParameterSymbol tpReceiver &&
                    !tpReceiver.HasValueTypeConstraint {
                    let genericTarget = CaptureSavedStorageReceiver(
                        PlatformCoercion.InsertCheck(
                            BoundDereferenceExpression(nil, capturedRefReceiver),
                            diagnosticLocation,
                            "an indexer receiver"
                        ),
                        statements
                    )
                    if genericTarget is BoundDereferenceExpression{Operand: {} condAddr} {
                        let genRefLocalName = "<idxRefGen${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                        let genRefLocal = LocalVariableSymbol(genRefLocalName, isReadOnly: true, condAddr.Type){
                            IsReadOnlyManagedPointer = isReadOnlyCapture
                        }
                        $scope.TryDeclareVariable(genRefLocal)
                        statements.Add(BoundVariableDeclaration(outerSyntax, genRefLocal, condAddr))
                        capturedRefReceiver = BoundVariableExpression(nil, genRefLocal)
                    }
                }
                tempInitializer = BoundDereferenceExpression(nil, capturedRefReceiver)
            }
        }
        statements.Add(BoundVariableDeclaration(outerSyntax, tempVar, tempInitializer))
        ApplySubExpressionNarrowingEffects(remainingChain, boundReceiver)
        var assignment BoundExpression
        var previousDeclaration BoundVariableDeclaration? = nil
        var previousValue BoundVariableExpression? = nil
        if compoundOperatorToken != nil {
            if !SyntaxFacts.TryGetCompoundAssignmentBaseOperator(compoundOperatorToken.Kind, out var baseOpKind) {
                // Defensive: parser only emits this node for kinds recognised
                // by TryGetCompoundAssignmentBaseOperator above.
                return BoundErrorExpression(nil)
            }
            var sharedIndex BoundExpression? = nil
            var unwrappedIndexSyntax = indexSyntax
            while unwrappedIndexSyntax is ParenthesizedExpressionSyntax parenthesized {
                unwrappedIndexSyntax = parenthesized.Expression
            }
            if unwrappedIndexSyntax is FromEndIndexExpressionSyntax {
                if !TryBindSystemIndexValue(unwrappedIndexSyntax, out var boundSystemIndex) {
                    return BoundErrorExpression(nil)
                }
                let indexLocal = DeclareRangeTemp("index", boundSystemIndex.Type, boundSystemIndex, statements)
                sharedIndex = BoundVariableExpression(nil, indexLocal)
            }
            // Instance indexers and by-ref extensions use the captured location.
            // A by-value extension uses the receiver value evaluated before its index.
            let tempRef = BoundVariableExpression(nil, tempVar)
            var indexRead = BindIndexAgainstTarget(
                tempRef,
                indexSyntax,
                diagnosticLocation,
                sharedIndex,
                capturedRefReceiver
            )
            if indexRead is BoundErrorExpression {
                if compoundRhsSyntax != nil {
                    let _ = BindExpression(compoundRhsSyntax)
                }
                return indexRead
            }
            var indexRequiresSuspensionFreeCapture = false
            var sharedCountedOffset BoundExpression? = nil
            let isCountedIndexBlock = indexRead is BoundBlockExpression{Syntax: nil}
            if isCountedIndexBlock &&
                TryCaptureCompoundIndexArgument(
                    &indexRead,
                    statements,
                    out var capturedCountedOffset,
                    out indexRequiresSuspensionFreeCapture
                ) {
                sharedCountedOffset = capturedCountedOffset
                if sharedIndex == nil {
                    let indexSym = TypeSymbol.FromClrTypeWithoutNullability(
                        typeof(Index),
                        NullabilityFreeReason.TypeLiteral
                    )
                    sharedIndex = BoundDefaultExpression(nil, indexSym)
                }
            } else if (
                sharedIndex == nil ||
                    !(
                        (
                            indexRead is BoundClrIndexExpression clrDirect &&
                                clrDirect.Arguments.Length == 1 &&
                                object.ReferenceEquals(clrDirect.Arguments[0], sharedIndex)
                        ) ||
                            (
                                indexRead is BoundIndexExpression builtInDirect &&
                                    object.ReferenceEquals(builtInDirect.Index, sharedIndex)
                            ) ||
                            (
                                indexRead is BoundImportedCallExpression extDirect &&
                                    extDirect.Arguments.Length >= 2 &&
                                    object.ReferenceEquals(extDirect.Arguments[1], sharedIndex)
                            )
                    )
            ) &&
                TryCaptureCompoundIndexArgument(
                    &indexRead,
                    statements,
                    out var capturedIndex,
                    out indexRequiresSuspensionFreeCapture
                ) {
                sharedIndex = capturedIndex
            } else if sharedIndex == nil &&
                !(indexSyntax is DefaultExpressionSyntax) &&
                !(indexSyntax is RangeExpressionSyntax) {
                let boundIndex = BindIndexArgumentExpression(indexSyntax)
                if boundIndex is BoundErrorExpression {
                    return boundIndex
                }
                indexRequiresSuspensionFreeCapture = RequiresSuspensionFreeAddressCapture(boundIndex)
                let indexLocal = DeclareRangeTemp("index", boundIndex.Type, boundIndex, statements)
                sharedIndex = BoundVariableExpression(nil, indexLocal)
                indexRead = BindIndexAgainstTarget(
                    tempRef,
                    indexSyntax,
                    diagnosticLocation,
                    sharedIndex,
                    capturedRefReceiver
                )
                if indexRead is BoundErrorExpression {
                    return indexRead
                }
            }
            let compoundTarget = indexRead
            ApplySubExpressionNarrowingEffects(indexSyntax, compoundTarget)
            if compoundRhsSyntax is not{} resolvedCompoundRhsSyntax {
                return BoundErrorExpression(nil)
            }
            let rhsBound = BindExpression(resolvedCompoundRhsSyntax)
            if rhsBound is BoundErrorExpression || rhsBound.Type == TypeSymbol.Error {
                return BoundErrorExpression(nil)
            }
            if indexRequiresSuspensionFreeCapture && HasExtensionSuspension(rhsBound) {
                Diagnostics.ReportManagedReference(
                    resolvedCompoundRhsSyntax.Location,
                    "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
                )
                return BoundErrorExpression(outerSyntax)
            }
            // A user-defined `operator op=` mutates its receiver in place, so a
            // NON-addressable element read (a map or indexer `get` returns a
            // copy) has to be staged in a local and written back through the
            // setter below. The staging local is created BEFORE resolution so
            // the operator — and the conversion of its argument, which may
            // report diagnostics — is bound exactly once, against the target
            // that is actually mutated. It is materialised only if resolution
            // succeeds. A pointer dereference and an array-backed element are
            // already addressable, so they keep the in-place application; a
            // WRITABLE native ref-returning indexer (issue #4224) becomes
            // addressable by hoisting the reference its getter returns, which
            // also keeps that getter evaluated exactly once across the read,
            // the postfix capture, and the mutation.
            let refReturningElement = RefCapabilities.IsNativeRefReturningCall(compoundTarget) &&
                !RefCapabilities.IsReadOnlyStorage(compoundTarget) &&
                IsLvalue(compoundTarget)
            var addressTemp LocalVariableSymbol? = nil
            var elementAddress BoundExpression? = nil
            var valueTemp LocalVariableSymbol? = nil
            if refReturningElement {
                let boundAddress = BoundAddressOfExpression(nil, compoundTarget, unmanaged: false)
                elementAddress = boundAddress
                addressTemp = LocalVariableSymbol(
                    "<idxRef${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: true,
                    boundAddress.Type
                )
            } else if compoundTarget is BoundDereferenceExpression{
                Operand: BoundImportedCallExpression importedRefCall
            } &&
                importedRefCall.Function.ReturnRefKind == RefKind.Ref {
                // Hoist a writable ref-returning imported extension indexer getter once so read and store share one reference (#6335).
                elementAddress = importedRefCall
                addressTemp = LocalVariableSymbol(
                    "<idxRef${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: true,
                    importedRefCall.Type
                )
            } else if compoundTarget is BoundDereferenceExpression{Operand: BoundClrIndexExpression clrRefIndex} &&
                clrRefIndex.Type is ByRefTypeSymbol &&
                !IsReadOnlyRefReturn(clrRefIndex.Indexer) {
                // Hoist a writable ref-returning CLR/constrained-interface indexer getter once so
                // compound read and store share a single getter call (#6388).
                elementAddress = clrRefIndex
                addressTemp = LocalVariableSymbol(
                    "<idxRef${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: true,
                    clrRefIndex.Type
                )
            } else if ReflectionMetadataEmitter.IsValueTypeSymbol(compoundTarget.Type) &&
                !(compoundTarget is BoundDereferenceExpression) &&
                !(compoundTarget is BoundIndexExpression && compoundTarget.IsArrayBackedElementAccess == true) {
                valueTemp = LocalVariableSymbol(
                    "<idxCompound${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: false,
                    compoundTarget.Type
                )
            }
            var userCompoundTarget = compoundTarget
            if addressTemp != nil {
                userCompoundTarget = BoundDereferenceExpression(nil, BoundVariableExpression(nil, addressTemp))
            } else if valueTemp != nil {
                userCompoundTarget = BoundVariableExpression(nil, valueTemp)
            }
            let selectedExtensionIndexerCall = compoundTarget as BoundImportedCallExpression
            let selectedMultiArgClrIndexRead = if compoundTarget is BoundClrIndexExpression clrCompoundRead &&
                (
                    clrCompoundRead.Arguments.Length > 1 ||
                        (
                            clrCompoundRead.Arguments.Length == 1 &&
                                clrCompoundRead.Indexer.GetIndexParameters() is [var soleClrIdxParam] &&
                                ClrOverloadResolution.IsParamsArrayParameter(soleClrIdxParam)
                        )
                ) {
                clrCompoundRead
            } else {
                default(BoundClrIndexExpression?)
            }
            let BindCompoundWriteBack = func(newValue BoundExpression) BoundExpression {
                if selectedExtensionIndexerCall is {} extCall &&
                    extCall.Function.AssociatedExtensionIndexer != nil &&
                    extCall.Arguments.Length >= 2 {
                    return BindSelectedImportedExtensionIndexerWriteBack(
                        tempVar,
                        extCall,
                        newValue,
                        diagnosticLocation,
                        boundReceiver,
                        capturedRefReceiver
                    )
                }
                if selectedMultiArgClrIndexRead is {} clrRead {
                    if ReportTemporaryStructSetter(boundReceiver, diagnosticLocation, "this[]") {
                        return BoundErrorExpression.WithFailedOperands(boundReceiver, newValue)
                    }
                    let allowProt = IsFamilyAccessibleClrMember(clrRead.Indexer.DeclaringType, clrRead.Target)
                    if GetVisibleSetter(clrRead.Indexer, fromDerivedType: allowProt) == nil {
                        if GetVisibleSetter(clrRead.Indexer, fromDerivedType: true) != nil &&
                            CanReportProtectedClrInstanceAccess(clrRead.Indexer.DeclaringType, clrRead.Target) &&
                            !allowProt {
                            Diagnostics.ReportProtectedMemberInaccessible(
                                diagnosticLocation,
                                clrRead.Indexer.Name,
                                ClrTypeDisplayName(
                                    clrRead.Indexer.DeclaringType ??
                                        MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                            clrRead.Target.Type,
                                            $scope.References,
                                            allowSymbolicErasure: true
                                        )
                                )
                            )
                        } else {
                            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, boundReceiver.Type)
                        }
                        return BoundErrorExpression(nil)
                    }
                    if RefCapabilities.IsReadOnlyValueReference(boundReceiver) {
                        Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                        return BoundErrorExpression(nil)
                    }
                    let convertedNewValue = conversions.BindConversion(diagnosticLocation, newValue, clrRead.Type)
                    let liveClrWriteTarget = if clrRead.Target.Type is InterfaceSymbol ||
                        !object.ReferenceEquals(clrRead.Target.Type, boundReceiver.Type) {
                        clrRead.Target
                    } else {
                        ResolveCapturedWritableNativeReceiver(clrRead.Target, capturedRefReceiver)
                    }
                    return BoundClrIndexAssignmentExpression.WithExpressionTarget(
                        nil,
                        liveClrWriteTarget,
                        clrRead.Indexer,
                        clrRead.Arguments,
                        convertedNewValue,
                        clrRead.Type,
                        clrRead.ConstrainedReceiverTypeParameter,
                        clrRead.ConstrainedInterfaceType
                    )
                }
                return BindIndexedAssignmentToVariableWithBoundValue(
                    tempVar,
                    indexSyntax,
                    newValue,
                    diagnosticLocation,
                    sharedIndex,
                    boundReceiver,
                    sharedCountedOffset,
                    capturedRefReceiver
                )
            }
            let userCompound BoundExpression? = TryBindUserCompoundAssignmentOperator(
                compoundOperatorToken.Kind,
                userCompoundTarget,
                rhsBound,
                resolvedCompoundRhsSyntax.Location
            )
            if userCompound != nil {
                if addressTemp != nil {
                    // The captured managed pointer cannot survive a suspension
                    // of the enclosing async method, so an awaiting right-hand
                    // side is rejected exactly as it is for a ref-returning
                    // call or property target.
                    if HasExtensionSuspension(rhsBound) {
                        Diagnostics.ReportManagedReference(
                            resolvedCompoundRhsSyntax.Location,
                            "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
                        )
                        return BoundErrorExpression(outerSyntax)
                    }
                    $scope.TryDeclareVariable(addressTemp)
                    statements.Add(
                        BoundVariableDeclaration(
                            outerSyntax,
                            addressTemp,
                            Invariant.Required(
                                elementAddress,
                                "a hoisted element reference has an address",
                                expression: "elementAddress"
                            )
                        )
                    )
                } else if valueTemp != nil {
                    $scope.TryDeclareVariable(valueTemp)
                    statements.Add(BoundVariableDeclaration(outerSyntax, valueTemp, compoundTarget))
                }
                var previousRead = userCompoundTarget
                previousValue = CapturePostfixCompoundValue(
                    outerSyntax is CompoundIndexAssignmentExpressionSyntax && outerSyntax.ReturnsPreviousValue == true,
                    outerSyntax,
                    &previousRead,
                    out previousDeclaration
                )
                if valueTemp != nil {
                    if previousDeclaration != nil {
                        statements.Add(previousDeclaration)
                    }
                    statements.Add(BoundExpressionStatement(outerSyntax, userCompound))
                    let writeBack = BindCompoundWriteBack(userCompoundTarget)
                    if previousValue != nil {
                        statements.Add(BoundExpressionStatement(outerSyntax, writeBack))
                        return BoundBlockExpression(outerSyntax, statements.ToImmutable(), previousValue)
                    }
                    return BoundBlockExpression(outerSyntax, statements.ToImmutable(), writeBack)
                }
                return FinishUserCompoundIncrement(
                    outerSyntax,
                    outerSyntax is CompoundIndexAssignmentExpressionSyntax && outerSyntax.ReturnsPreviousValue == true,
                    outerSyntax is CompoundIndexAssignmentExpressionSyntax && outerSyntax.IsIncrementDecrement == true,
                    userCompoundTarget,
                    userCompound,
                    previousDeclaration,
                    previousValue,
                    statements
                )
            }
            // Review finding (#4350): a built-in operator over a writable
            // ref-returning element must also call the getter exactly once —
            // read and write through the hoisted reference rather than binding
            // a second getter call for the store.
            if addressTemp != nil {
                if HasExtensionSuspension(rhsBound) {
                    Diagnostics.ReportManagedReference(
                        resolvedCompoundRhsSyntax.Location,
                        "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
                    )
                    return BoundErrorExpression(outerSyntax)
                }
                $scope.TryDeclareVariable(addressTemp)
                statements.Add(
                    BoundVariableDeclaration(
                        outerSyntax,
                        addressTemp,
                        Invariant.Required(
                            elementAddress,
                            "a hoisted element reference has an address",
                            expression: "elementAddress"
                        )
                    )
                )
                indexRead = userCompoundTarget
            }
            previousValue = CapturePostfixCompoundValue(
                outerSyntax is CompoundIndexAssignmentExpressionSyntax && outerSyntax.ReturnsPreviousValue == true,
                outerSyntax,
                &indexRead,
                out previousDeclaration
            )
            // issue #1226 / #1246: the right operand of a compound element/indexer
            // assignment (`data[i] op= v`, including the synthetic `1` for
            // `++`/`--`) participates in the SAME constant-integer-literal
            // adaptation and implicit numeric widening as the equivalent binary
            // `data[i] op v`, via the shared adaptation helper.
            let combined BoundExpression? = TryBindCompoundBinaryOperation(
                baseOpKind,
                indexRead,
                rhsBound,
                resolvedCompoundRhsSyntax.Location
            )
            if combined == nil {
                Diagnostics.ReportUndefinedBinaryOperator(
                    compoundOperatorToken.Location,
                    compoundOperatorToken.Text,
                    indexRead.Type,
                    rhsBound.Type
                )
                // The receiver, the index and the value keep their answers in the semantic model
                // (#6187). The receiver and the index are in the temporaries' initializers.
                let failedCompound = BoundErrorExpression.WithFailedOperands(
                    previousDeclaration?.Initializer ?? indexRead,
                    rhsBound
                )
                KeepCapturedOperands(failedCompound, statements)
                return failedCompound
            }
            assignment = if addressTemp != nil {
                cast[BoundExpression](
                    BoundIndirectAssignmentExpression(
                        outerSyntax,
                        BoundVariableExpression(nil, addressTemp),
                        conversions.BindConversion(resolvedCompoundRhsSyntax.Location, combined, compoundTarget.Type)
                    )
                )
            } else {
                BindCompoundWriteBack(combined)
            }
        } else if boundValueOverride != nil {
            assignment = BindIndexedAssignmentToVariableWithBoundValue(
                tempVar,
                indexSyntax,
                boundValueOverride,
                diagnosticLocation,
                receiverCapabilitySource: boundReceiver,
                capturedReceiverAddress: capturedRefReceiver
            )
        } else {
            if valueSyntax is not{} resolvedValueSyntax {
                return BoundErrorExpression(nil)
            }
            assignment = BindIndexedAssignmentToVariable(
                tempVar,
                indexSyntax,
                resolvedValueSyntax,
                diagnosticLocation,
                boundReceiver,
                capturedRefReceiver
            )
        }
        if assignment is BoundErrorExpression {
            return assignment
        }
        return FinishPostfixCompoundAssignment(outerSyntax, statements, previousDeclaration, previousValue, assignment)
    }

    private func TryCaptureCompoundIndexArgument(
        ref indexRead BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        @NotNullWhen(true) out capturedIndex BoundExpression?,
        out requiresSuspensionFreeCapture bool
    ) bool {
        requiresSuspensionFreeCapture = false
        switch indexRead {
            case block is BoundBlockExpression when block.Expression is {} innerExpr {
                var unwrappedInner = innerExpr
                let innerStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                innerStatements.AddRange(block.Statements)
                if !TryCaptureCompoundIndexArgument(
                    &unwrappedInner,
                    innerStatements,
                    out capturedIndex,
                    out requiresSuspensionFreeCapture
                ) {
                    return false
                }
                statements.AddRange(innerStatements)
                indexRead = unwrappedInner
                return true
            }
            case clrIndex is BoundClrIndexExpression when clrIndex.Arguments.Length >= 1 {
                let updatedArgs = clrIndex.Arguments.ToBuilder()
                for var i = 0; i < updatedArgs.Count; i++ {
                    if RequiresSuspensionFreeAddressCapture(updatedArgs[i]) {
                        requiresSuspensionFreeCapture = true
                    }
                    updatedArgs[i] = CaptureUserIndexerArgument(updatedArgs[i], statements)
                }
                capturedIndex = updatedArgs[0]
                indexRead = BoundClrIndexExpression(
                    nil,
                    clrIndex.Target,
                    clrIndex.Indexer,
                    updatedArgs.MoveToImmutable(),
                    clrIndex.Type,
                    clrIndex.ConstrainedReceiverTypeParameter,
                    clrIndex.ConstrainedInterfaceType
                )
                return true
            }
            case BoundDereferenceExpression{Operand: BoundClrIndexExpression clrRefIndex} when clrRefIndex
                .Arguments
                .Length >= 1 {
                let updatedArgs = clrRefIndex.Arguments.ToBuilder()
                for var i = 0; i < updatedArgs.Count; i++ {
                    if RequiresSuspensionFreeAddressCapture(updatedArgs[i]) {
                        requiresSuspensionFreeCapture = true
                    }
                    updatedArgs[i] = CaptureUserIndexerArgument(updatedArgs[i], statements)
                }
                capturedIndex = updatedArgs[0]
                indexRead = BoundDereferenceExpression(
                    nil,
                    BoundClrIndexExpression(
                        nil,
                        clrRefIndex.Target,
                        clrRefIndex.Indexer,
                        updatedArgs.MoveToImmutable(),
                        clrRefIndex.Type,
                        clrRefIndex.ConstrainedReceiverTypeParameter,
                        clrRefIndex.ConstrainedInterfaceType
                    )
                )
                return true
            }
            case builtInIndex is BoundIndexExpression {
                requiresSuspensionFreeCapture = RequiresSuspensionFreeAddressCapture(builtInIndex.Index)
                capturedIndex = CaptureUserIndexerArgument(builtInIndex.Index, statements)
                indexRead = BoundIndexExpression(nil, builtInIndex.Target, capturedIndex!!, builtInIndex.Type)
                return true
            }
            case userIndex is BoundUserInstanceCallExpression when userIndex.Arguments.Length >= 1 {
                requiresSuspensionFreeCapture = RequiresSuspensionFreeAddressCapture(userIndex.Arguments[0])
                capturedIndex = CaptureUserIndexerArgument(userIndex.Arguments[0], statements)
                indexRead = BoundUserInstanceCallExpression(
                    nil,
                    userIndex.Receiver,
                    userIndex.Method,
                    userIndex.Arguments.SetItem(0, capturedIndex!!),
                    userIndex.Type,
                    userIndex.ConstrainedReceiverTypeParameter,
                    userIndex.ConstrainedInterfaceType
                ){MethodTypeArguments = userIndex.MethodTypeArguments}
                return true
            }
            case importedExtIndex is BoundImportedCallExpression when importedExtIndex.Arguments.Length >= 2 &&
                importedExtIndex.Function.AssociatedExtensionIndexer != nil {
                let updatedArgs = importedExtIndex.Arguments.ToBuilder()
                for var i = 1; i < updatedArgs.Count; i++ {
                    if RequiresSuspensionFreeAddressCapture(updatedArgs[i]) {
                        requiresSuspensionFreeCapture = true
                    }
                    updatedArgs[i] = CaptureUserIndexerArgument(updatedArgs[i], statements)
                }
                capturedIndex = updatedArgs[1]
                indexRead = BoundImportedCallExpression(
                    nil,
                    importedExtIndex.Function,
                    updatedArgs.MoveToImmutable(),
                    importedExtIndex.ArgumentRefKinds,
                    importedExtIndex.TypeArgumentSymbols,
                    importedExtIndex.StaticContainerType
                )
                return true
            }
            case BoundDereferenceExpression{Operand: BoundImportedCallExpression importedExtRefIndex} when
            importedExtRefIndex.Arguments.Length >= 2 &&
                importedExtRefIndex.Function.AssociatedExtensionIndexer != nil {
                let updatedArgs = importedExtRefIndex.Arguments.ToBuilder()
                for var i = 1; i < updatedArgs.Count; i++ {
                    if RequiresSuspensionFreeAddressCapture(updatedArgs[i]) {
                        requiresSuspensionFreeCapture = true
                    }
                    updatedArgs[i] = CaptureUserIndexerArgument(updatedArgs[i], statements)
                }
                capturedIndex = updatedArgs[1]
                indexRead = BoundDereferenceExpression(
                    nil,
                    BoundImportedCallExpression(
                        nil,
                        importedExtRefIndex.Function,
                        updatedArgs.MoveToImmutable(),
                        importedExtRefIndex.ArgumentRefKinds,
                        importedExtRefIndex.TypeArgumentSymbols,
                        importedExtRefIndex.StaticContainerType
                    )
                )
                return true
            }
            default {
                capturedIndex = nil
                return false
            }
        }
    }

    private func TrySplitAtLeftmostNullConditional(
        chain ExpressionSyntax,
        @NotNullWhen(true) out left ExpressionSyntax?,
        @NotNullWhen(true) out right ExpressionSyntax?
    ) bool {
        // ParseNameOrCallExpression makes accessor chains RIGHT-recursive: in
        // `a.b?.c.d`, the outer accessor is `.` with LeftPart `a` and RightPart
        // `AccessorExpression(b, ?., AccessorExpression(c, ., d))`. To find the
        // leftmost `?.` we walk the RIGHT spine: if the current node is itself
        // `?.`, it is the split point; otherwise recurse into RightPart and
        // rebuild the LEFT side by re-attaching the prefix with the inner
        // `?.` replaced by its own LeftPart.
        if chain is AccessorExpressionSyntax acc {
            if acc.IsNullConditional {
                left = acc.LeftPart
                right = acc.RightPart
                return true
            }
            if TrySplitAtLeftmostNullConditional(acc.RightPart, out var innerLeft, out var innerRight) {
                left = AccessorExpressionSyntax(acc.SyntaxTree, acc.LeftPart, acc.DotToken, innerLeft)
                right = innerRight
                return true
            }
        }
        left = nil
        right = nil
        return false
    }

    private func BindIndexedAssignmentToVariable(
        variable VariableSymbol,
        indexSyntax ExpressionSyntax,
        valueSyntax ExpressionSyntax,
        diagnosticLocation TextLocation,
        receiverCapabilitySource BoundExpression? = nil,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        let assignment = BindIndexedAssignmentToVariableCore(
            variable,
            indexSyntax,
            valueSyntax,
            boundValueOverride: nil,
            diagnosticLocation,
            out var receiver,
            receiverCapabilitySource: receiverCapabilitySource,
            capturedReceiverAddress: capturedReceiverAddress
        )
        return CheckIndexedSetterReceiver(assignment, receiver, diagnosticLocation)
    }

    private func BindIndexedAssignmentToVariableWithBoundValue(
        variable VariableSymbol,
        indexSyntax ExpressionSyntax,
        boundValue BoundExpression,
        diagnosticLocation TextLocation,
        boundIndexOverride BoundExpression? = nil,
        receiverCapabilitySource BoundExpression? = nil,
        boundCountedOffsetOverride BoundExpression? = nil,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        let assignment = BindIndexedAssignmentToVariableCore(
            variable,
            indexSyntax,
            valueSyntax: nil,
            boundValueOverride: boundValue,
            diagnosticLocation,
            out var receiver,
            boundIndexOverride,
            receiverCapabilitySource,
            boundCountedOffsetOverride,
            capturedReceiverAddress
        )
        return CheckIndexedSetterReceiver(assignment, receiver, diagnosticLocation)
    }

    private func CheckIndexedSetterReceiver(
        operation BoundExpression,
        receiver BoundExpression,
        location TextLocation
    ) BoundExpression {
        return if UsesIndexerSetter(operation) && ReportTemporaryStructSetter(receiver, location, "this[]") {
            BoundErrorExpression.WithFailedOperands(receiver, operation)
        } else {
            operation
        }
    }

    private func UsesIndexerSetter(operation BoundExpression) bool -> switch operation {
        case write is BoundClrIndexAssignmentExpression: write.Indexer.SetMethod != nil
        case call is BoundUserInstanceCallExpression: call.Method.Name.StartsWith("set_", StringComparison.Ordinal)
        case block is BoundBlockExpression: UsesIndexerSetter(block.Expression) ||
            (
                block.Statements.LastOrDefault() is BoundExpressionStatement statement &&
                    UsesIndexerSetter(statement.Expression)
            )
        default: false
    }

    private func BindIndexedAssignmentToVariableCore(
        variable VariableSymbol,
        indexSyntax ExpressionSyntax,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        diagnosticLocation TextLocation,
        out checkedReceiver BoundExpression,
        boundIndexOverride BoundExpression? = nil,
        receiverCapabilitySource BoundExpression? = nil,
        boundCountedOffsetOverride BoundExpression? = nil,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        // Issue #2488: direct indexed writes bypass the ordinary name-expression
        // read binder, so explicitly reuse its narrowed receiver construction.
        // Member/indexer lookup sees the effective type while loads still refer
        // to the original variable slot.
        var target = BuildNarrowedVariableRead(variable, diagnosticLocation)
        // ADR-0186 §4/§5, issue #4323: the indexer WRITE path needs the same
        // receiver check and unwrap the READ path gets in
        // `BindIndexAgainstTarget`. This is failure mode 1 of the ADR's own
        // catalogue — "the read path and the call path drifted" — recurring
        // one access kind over: `l[0]` bound correctly on a `List[string]!`
        // receiver while `l[0] = "q"` reported GS0116 "not indexable",
        // because only the read side had been taught to unwrap. It is the
        // same one-line call at both sites deliberately; a second copy of
        // the RULE is what the ADR forbids, not a second call to the one
        // implementation.
        target = PlatformCoercion.InsertCheck(target, diagnosticLocation, "an indexer receiver")
        let targetType = target.Type
        // #6229: a later indexer of an incomplete type in the target's hierarchy can be better.
        if PrefixBindingContext.Current != nil {
            PrefixRetarget.NoteIndexTarget(indexSyntax.Parent ?? indexSyntax, targetType)
        }
        checkedReceiver = receiverCapabilitySource ?? target
        let isReadOnlyReceiver = RefCapabilities.IsReadOnlyValueReference(checkedReceiver)
        let hasNarrowedTarget = target is not BoundVariableExpression targetVariable ||
            targetVariable.NarrowedType != nil
        if GetRectangularArrayTypeForBinding(targetType) is {} rectangularTarget {
            Diagnostics.ReportRectangularArrayIndexRankMismatch(
                diagnosticLocation,
                rectangularTarget.Rank,
                indexCount: 1
            )
            return BoundErrorExpression(indexSyntax)
        }
        let MakeIndexAssignment = func(
            index BoundExpression,
            value BoundExpression,
            elementType TypeSymbol
        ) BoundExpression {
            return if hasNarrowedTarget {
                BoundIndexAssignmentExpression.WithExpressionTarget(nil, target, index, value, elementType)
            } else {
                BoundIndexAssignmentExpression(nil, variable, index, value, elementType)
            }
        }
        let hasLiveValueReceiver = capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(targetType) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress)
        let liveNativeTarget = if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(targetType) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) {
            PlatformCoercion.InsertCheck(
                BoundDereferenceExpression(nil, capturedReceiverAddress),
                diagnosticLocation,
                "an indexer receiver"
            )
        } else {
            target
        }
        let useLiveNativeTarget = hasNarrowedTarget || hasLiveValueReceiver
        let MakeClrIndexAssignment = func(
            indexer PropertyInfo,
            arguments ImmutableArray[BoundExpression],
            value BoundExpression,
            resultType TypeSymbol,
            constrainedReceiverTypeParameter TypeParameterSymbol? = nil,
            constrainedInterfaceType TypeSymbol? = nil
        ) BoundExpression {
            if indexer.SetMethod != nil && isReadOnlyReceiver {
                Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                let error = BoundErrorExpression.WithFailedOperands(target, value)
                for argument in arguments {
                    error.KeepOperands(argument)
                }
                return error
            }
            for argument in arguments {
                if RequiresSuspensionFreeAddressCapture(argument) && HasExtensionSuspension(value) {
                    Diagnostics.ReportManagedReference(
                        diagnosticLocation,
                        "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
                    )
                    let error = BoundErrorExpression.WithFailedOperands(target, value)
                    for item in arguments {
                        error.KeepOperands(item)
                    }
                    return error
                }
            }
            binderCtx.UseSiteSelections(diagnosticLocation).Property(indexer, write: true)
            return if useLiveNativeTarget {
                BoundClrIndexAssignmentExpression.WithExpressionTarget(
                    nil,
                    liveNativeTarget,
                    indexer,
                    arguments,
                    value,
                    resultType,
                    constrainedReceiverTypeParameter,
                    constrainedInterfaceType
                )
            } else {
                BoundClrIndexAssignmentExpression(
                    nil,
                    variable,
                    indexer,
                    arguments,
                    value,
                    resultType,
                    constrainedReceiverTypeParameter,
                    constrainedInterfaceType
                )
            }
        }
        let MakeUserIndexAssignment = func(
            setter FunctionSymbol,
            index BoundExpression,
            value BoundExpression,
            elementType TypeSymbol,
            trailingDefaults ImmutableArray[BoundExpression]
        ) BoundExpression {
            if isReadOnlyReceiver {
                Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                return BoundErrorExpression(indexSyntax)
            }
            if RequiresSuspensionFreeAddressCapture(index) && HasExtensionSuspension(value) {
                Diagnostics.ReportManagedReference(
                    diagnosticLocation,
                    "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
                )
                return BoundErrorExpression(indexSyntax)
            }
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let capturedTarget = CaptureUserIndexerWriteReceiver(
                target,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let indexRead = CaptureUserIndexerArgument(index, statements)
            let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
            let result = LocalVariableSymbol(resultName, isReadOnly: true, elementType)
            $scope.TryDeclareVariable(result)
            let resultRead = BoundVariableExpression(nil, result)
            let call = BoundUserInstanceCallExpression(
                nil,
                capturedTarget,
                setter,
                trailingDefaults.Insert(0, indexRead).Add(resultRead)
            )
            statements.Add(BoundVariableDeclaration(nil, result, value))
            call.RecordSelectedUseSites(binderCtx.UseSiteSelections(diagnosticLocation))
            statements.Add(BoundExpressionStatement(nil, call))
            return BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
        }
        let BindValue = func(elementType TypeSymbol) BoundExpression {
            if boundValueOverride != nil {
                return conversions.BindConversion(diagnosticLocation, boundValueOverride, elementType)
            }
            return BindExpression(
                Invariant.Required(valueSyntax, "index assignments have a value expression", expression: "valueSyntax"),
                elementType
            )
        }
        if NativeSliceTypes.TryGetElement(targetType, out _, out _) {
            return BindNativeSliceAssignment(target, indexSyntax, BindValue, diagnosticLocation, boundIndexOverride)
        }
        if boundIndexOverride != nil && MemberLookupHandleQueries.IsWellKnownSystemIndex(boundIndexOverride.Type) {
            return BindSystemIndexAssignment(
                variable,
                target,
                targetType,
                hasNarrowedTarget,
                indexSyntax,
                boundIndexOverride,
                BindValue,
                diagnosticLocation,
                isReadOnlyReceiver,
                applyLengthEffects: false,
                precomputedCountedOffset: boundCountedOffsetOverride,
                valueSyntax: valueSyntax,
                boundValueOverride: boundValueOverride,
                capturedReceiverAddress: capturedReceiverAddress
            )
        }
        if boundIndexOverride == nil && TryBindSystemIndexValue(indexSyntax, out var systemIndex) {
            return BindSystemIndexAssignment(
                variable,
                target,
                targetType,
                hasNarrowedTarget,
                indexSyntax,
                systemIndex,
                BindValue,
                diagnosticLocation,
                isReadOnlyReceiver,
                applyLengthEffects: true,
                valueSyntax: valueSyntax,
                boundValueOverride: boundValueOverride,
                capturedReceiverAddress: capturedReceiverAddress
            )
        }
        var cachedIndexValue BoundExpression? = boundIndexOverride
        let BindIndexValue = func() BoundExpression {
            if cachedIndexValue != nil {
                return cachedIndexValue
            }
            let bound = BindIndexArgumentExpression(indexSyntax)
            ApplySubExpressionNarrowingEffects(indexSyntax, bound)
            cachedIndexValue = bound
            return bound
        }
        let ConvertIndexValue = func(targetType TypeSymbol) BoundExpression {
            if boundIndexOverride != nil {
                return conversions.BindConversion(indexSyntax.Location, boundIndexOverride, targetType)
            }
            let converted = conversions.BindConversion(indexSyntax, targetType)
            ApplySubExpressionNarrowingEffects(indexSyntax, converted)
            return converted
        }
        let element TypeSymbol? = GetIndexElementType(targetType)
        if element != nil {
            let index = if boundIndexOverride != nil {
                ConvertArrayElementIndex(indexSyntax.Location, boundIndexOverride, targetType)
            } else {
                let boundArrayIndex = BindArrayElementIndex(indexSyntax, targetType)
                ApplySubExpressionNarrowingEffects(indexSyntax, boundArrayIndex)
                boundArrayIndex
            }
            let value = BindValue(element)
            return MakeIndexAssignment(index, value, element)
        }
        // ADR-0122 / issue #1014: pointer indexed write `p[i] = v` == `*(p + i) = v`.
        if targetType is PointerTypeSymbol pointerType {
            // ADR-0122 §3 / issue #1033: a `*void` pointer has no element type,
            // so an indexed write `p[i] = v` is rejected (GS0403); cast to a
            // typed pointer `*T` first.
            if TypeSymbol.IsVoidPointer(targetType) {
                Diagnostics.ReportVoidPointerOperationNotAllowed(diagnosticLocation, "index")
                return BoundErrorExpression(nil)
            }
            var pointerIndex = BindIndexValue()
            if pointerIndex is BoundErrorExpression {
                return pointerIndex
            }
            if !IsPointerOffsetType(pointerIndex.Type) {
                pointerIndex = if boundIndexOverride != nil {
                    conversions.BindConversion(indexSyntax.Location, pointerIndex, TypeSymbol.NInt)
                } else {
                    conversions.BindConversion(indexSyntax, TypeSymbol.NInt)
                }
                ApplySubExpressionNarrowingEffects(indexSyntax, pointerIndex)
            }
            let elementPointer = LowerPointerOffset(target, pointerType, pointerIndex, subtract: false)
            let pointerValue = BindValue(pointerType.PointeeType)
            return BoundIndirectAssignmentExpression(nil, elementPointer, pointerValue)
        }
        // Phase 3.A.4: map indexed assignment `m[k] = v` — key bound to K,
        // value bound to V.
        if targetType is MapTypeSymbol mapType {
            let keyExpr = ConvertIndexValue(mapType.KeyType)
            let valExpr = BindValue(mapType.ValueType)
            return MakeIndexAssignment(keyExpr, valExpr, mapType.ValueType)
        }
        // Phase 4 exit: CLR indexer write on an imported reference type
        // (e.g. `d["k"] = 1` on Dictionary[string, int]).
        // Issue #209: honour inner-position nullable flags when present.
        var clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneFound
        if targetType is TypeParameterSymbol tpIndexTarget &&
            HasProvenNonNullTypeParameterReceiver(target, tpIndexTarget) &&
            HasConstrainedIndexerConstraint(tpIndexTarget) {
            if TryBindConstrainedTypeParameterIndexerWrite(
                tpIndexTarget,
                variable,
                target,
                liveNativeTarget,
                useLiveNativeTarget,
                targetType,
                indexSyntax,
                BindIndexValue(),
                BindValue,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                applyNarrowingToArgs: true,
                out var constrainedWrite,
                out clrIndexerOutcome,
                deferUserNoApplicable: false,
                out _
            ) {
                return constrainedWrite
            }
        } else if targetType.HasNullabilityAnnotation &&
            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                targetType,
                $scope.References,
                allowSymbolicErasure: true
            ) is Type clrAnnotWr {
            let idxArgsAnnotWr = ImmutableArray.Create(BindIndexValue())
            let outcome = this.memberLookup.TryResolveClrIndexer(
                targetType,
                clrAnnotWr,
                idxArgsAnnotWr,
                out var idxPropAnnotWr,
                out var resolvedIdxArgsAnnotWr
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexSyntax.Location,
                    target,
                    clrAnnotWr,
                    1,
                    maxLevel: idxPropAnnotWr!!.DeclaringType
                ) {
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    return BoundErrorExpression(nil)
                }
                // A successful CLR indexer resolution establishes a non-null property.
                if ClrMemberVisibility.GetVisibleSetter(
                    idxPropAnnotWr!!,
                    CanAccessInternalsOf(idxPropAnnotWr!!.DeclaringType)
                ) == nil {
                    Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    return BoundErrorExpression(nil)
                }
                let valueTypeAnnotWr = MemberLookup.GetClrPropertyTypeSymbol(targetType, idxPropAnnotWr!!)
                let convertedIdxArgsAnnotWr = BindClrIndexerArguments(
                    targetType,
                    idxPropAnnotWr!!,
                    resolvedIdxArgsAnnotWr,
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                for convertedArgAnnotWr in convertedIdxArgsAnnotWr {
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedArgAnnotWr)
                }
                let boundValueAnnotWr = BindValue(valueTypeAnnotWr)
                return MakeClrIndexAssignment(
                    idxPropAnnotWr!!,
                    convertedIdxArgsAnnotWr,
                    boundValueAnnotWr,
                    valueTypeAnnotWr,
                    constrainedReceiverTypeParameter: nil,
                    constrainedInterfaceType: nil
                )
            }
            clrIndexerOutcome = outcome
        }
        var handledIfaceClrAncestors = false
        if targetType is InterfaceSymbol {
            let ifaceWriteClrAncestors = CollectConcreteSourceClrAncestors(targetType, nil)
            if ifaceWriteClrAncestors.Count > 0 {
                handledIfaceClrAncestors = true
                if TryBindJointNativeSingleArgIndexerWrite(
                    tpIndexTarget: nil,
                    List[TypeSymbol]{targetType},
                    ifaceWriteClrAncestors,
                    variable,
                    target,
                    liveNativeTarget,
                    useLiveNativeTarget,
                    targetType,
                    indexSyntax,
                    BindIndexValue(),
                    BindValue,
                    valueSyntax,
                    boundValueOverride,
                    diagnosticLocation,
                    isReadOnlyReceiver,
                    capturedReceiverAddress,
                    applyNarrowingToArgs: true,
                    out var ifaceJointWrite,
                    out clrIndexerOutcome,
                    deferUserNoApplicable: false,
                    out _
                ) {
                    return ifaceJointWrite
                }
            }
        }
        // ADR-0118 / issue #944: index assignment on a user-defined type that
        // declares an indexer member. Binds `obj[i] = v` to a call of the
        // indexer setter (`obj.set_Item(i, v)`). ADR-0149 follow-up (issue
        // #2370): an INTERFACE-typed receiver dispatches through the
        // interface's own set_Item slot. ADR-0187 / issue #4350: overloaded
        // indexers are selected by the written index argument first.
        var deferredUserWriteNoApplicable = false
        if !handledIfaceClrAncestors && (targetType is StructSymbol or InterfaceSymbol) {
            if TryResolveUserIndexer(
                targetType,
                argumentCount: 1,
                () -> ImmutableArray.Create(BindIndexValue()),
                indexSyntax.Location,
                out var writeIndexer,
                out var writeSubstitution,
                out var writeArguments,
                out var writeReported,
                out var writeView,
                deferNoApplicableDiagnostic: true,
                out var writeNoApplicable
            ) {
                // Issue #6388: `TryResolveUserIndexer`'s single-candidate fast path returns a sole arity-matching
                // indexer (such as `this[string]`) without checking argument applicability; when writing a
                // `System.Index` / `System.Range` key that cannot convert to it, fall back to an applicable
                // imported extension indexer while preserving ordinary target-typed native precedence (e.g.
                // interpolated `FormattableString` indexers).
                if writeArguments.IsDefault &&
                    writeIndexer.Parameters.Length >= 1 &&
                    !(indexSyntax is InterpolatedStringExpressionSyntax) &&
                    !(indexSyntax is DefaultExpressionSyntax) {
                    let probeDiagMark = Diagnostics.Count
                    let preProbeSnapshot = CaptureNarrowingBindSnapshot()
                    let prevCachedIndex = cachedIndexValue
                    let soleWriteIdx = BindIndexValue()
                    let isIndexOrRangeWrite = MemberLookupHandleQueries.IsWellKnownSystemIndex(soleWriteIdx.Type) ||
                        MemberLookupHandleQueries.IsWellKnownSystemRange(soleWriteIdx.Type)
                    let soleWriteParam = writeIndexer.Parameters[0]
                    let soleWriteParamType = SubstituteIndexerType(soleWriteParam.Type, writeSubstitution)
                    if isIndexOrRangeWrite &&
                        !IsSingleUserIndexerArgumentApplicable(soleWriteIdx, soleWriteParam, soleWriteParamType) &&
                        TryBindImportedExtensionIndexerWrite(
                            target,
                            ImmutableArray.Create(indexSyntax.Location),
                            ImmutableArray.Create(soleWriteIdx),
                            valueSyntax,
                            boundValueOverride,
                            diagnosticLocation,
                            isReadOnlyReceiver,
                            capturedReceiverAddress,
                            out var extWriteFallback,
                            out _
                        ) {
                        return extWriteFallback
                    }
                    Diagnostics.TruncateTo(probeDiagMark)
                    RestoreNarrowingBindSnapshot(preProbeSnapshot)
                    cachedIndexValue = prevCachedIndex
                }
                if binderCtx.TryGetNarrowedAccessPath(target, out var targetPath, out _) &&
                    !targetPath.HasMembers &&
                    !targetPath.Root.Type.IsStatedNullable &&
                    FindDeclaredIndexer(
                        targetPath.Root.Type,
                        writeIndexer,
                        MemberOperation.Write,
                        target.Type,
                        writeSubstitution
                    ) is {} declaredIndexer {
                    target = DeclaredReceiver(targetPath.Root, target.Syntax)
                    writeIndexer = declaredIndexer.Indexer
                    writeSubstitution = declaredIndexer.Substitution
                    writeView = declaredIndexer.View ?? target.Type
                }
                target = ViewIndexerReceiver(liveNativeTarget, writeView, diagnosticLocation)
                let selectedIndexer = writeIndexer
                let paramType = SubstituteIndexerType(selectedIndexer.Parameters[0].Type, writeSubstitution)
                let ConvertWriteIndex = func() BoundExpression {
                    if boundIndexOverride != nil &&
                        RefCapabilities.IsReadOnlyParameterKind(selectedIndexer.Parameters[0].RefKind) &&
                        (boundIndexOverride is BoundAddressOfExpression || boundIndexOverride.Type is ByRefTypeSymbol) {
                        return boundIndexOverride
                    }
                    let receiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
                        nil,
                        receiverCapabilitySource?.Syntax ?? target.Syntax,
                        nil,
                        indexSyntax.Location.Text
                    ) ??
                        (
                            if object.ReferenceEquals(diagnosticLocation.Text, indexSyntax.Location.Text) &&
                                diagnosticLocation.Span.Length > 0 {
                                diagnosticLocation.Span
                            } else {
                                default(TextSpan?)
                            }
                        )
                    using let _ = Diagnostics.PushCallDiagnosticContext(
                        DiagnosticBag.CallDiagnosticContext(
                            callText: indexSyntax.Location.Text,
                            callSpan: indexSyntax.Location.Span,
                            calleeName: "this[]",
                            calleeProperty: selectedIndexer,
                            calleePropertyOwner: target.Type,
                            receiverSpan: receiverSpan,
                            receiverType: targetType
                        )
                    )
                    return BindUserIndexerArgument(
                        indexSyntax,
                        writeArguments,
                        boundIndexOverride,
                        selectedIndexer.Parameters[0],
                        paramType,
                        argumentIndex: 0
                    )
                }
                if selectedIndexer.SetterSymbol == nil {
                    // Issue #4224: a writable-ref-returning indexer getter (no
                    // setter, but `ReturnRefKind == Ref`) stores through the
                    // getter instead of failing outright, mirroring the
                    // named-property write-through path (TryBindRefGetterWriteThrough)
                    // and the existing imported/CLR ref-indexer write-through
                    // above. A `ref readonly` getter stays protected.
                    if targetType is StructSymbol &&
                        selectedIndexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} refIndexerGetter {
                        if isReadOnlyReceiver {
                            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                            return BoundErrorExpression(indexSyntax)
                        }
                        let refElementType = SubstituteIndexerType(refIndexerGetter.Type, writeSubstitution)
                        let refIndexArg = ConvertWriteIndex()
                        let refValue = BindValue(refElementType)
                        if !CheckUserIndexerAccessibility(
                            selectedIndexer,
                            requireGetter: true,
                            requireSetter: false,
                            diagnosticLocation
                        ) {
                            return BoundErrorExpression(nil)
                        }
                        let refGetCall = BoundUserInstanceCallExpression(
                            nil,
                            target,
                            refIndexerGetter,
                            TrailingIndexerDefaults(
                                selectedIndexer,
                                1,
                                writeSubstitution,
                                diagnosticLocation,
                                (_ int32) -> indexSyntax
                            ).Insert(0, refIndexArg),
                            refElementType
                        )
                        return BoundIndirectAssignmentExpression(
                            nil,
                            BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                            refValue
                        )
                    }
                    Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    return BoundErrorExpression(nil)
                }
                let elementType = SubstituteIndexerType(
                    selectedIndexer.SetterSymbol!!.Parameters[^1].Type,
                    writeSubstitution
                )
                let indexArg = ConvertWriteIndex()
                let value = BindValue(elementType)
                if !CheckUserIndexerAccessibility(
                    selectedIndexer,
                    requireGetter: false,
                    requireSetter: true,
                    diagnosticLocation
                ) {
                    return BoundErrorExpression(nil)
                }
                return MakeUserIndexAssignment(
                    selectedIndexer.SetterSymbol!!,
                    indexArg,
                    value,
                    elementType,
                    TrailingIndexerDefaults(
                        selectedIndexer,
                        1,
                        writeSubstitution,
                        diagnosticLocation,
                        (_ int32) -> indexSyntax
                    )
                )
            }
            if writeReported {
                return BoundErrorExpression(nil)
            }
            if writeNoApplicable {
                deferredUserWriteNoApplicable = true
            }
        }
        let clrWriteTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            targetType,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if targetType is StructSymbol structWriteTarget {
                    GetInheritedClrBaseType(structWriteTarget)
                } else {
                    default(Type?)
                }
            )
        if !(targetType is TypeParameterSymbol) &&
            !targetType.HasNullabilityAnnotation &&
            (
                targetType is ImportedTypeSymbol ||
                    targetType is StructSymbol ||
                    ConversionMetadataHelpers.IsHandleBackedType(targetType)
            ) &&
            clrWriteTarget is Type clrTarget {
            let idxArgs = ImmutableArray.Create(BindIndexValue())
            let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrTarget, target)
            let outcome = this.memberLookup.TryResolveClrIndexer(
                targetType,
                clrTarget,
                idxArgs,
                out var idxProp,
                out var resolvedIdxArgs,
                fromDerivedType: allowProtectedIndexer
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexSyntax.Location,
                    target,
                    clrTarget,
                    1,
                    maxLevel: idxProp!!.DeclaringType
                ) {
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    return BoundErrorExpression(nil)
                }
                // A successful CLR indexer resolution establishes a non-null property.
                let convertedIdxArgs = BindClrIndexerArguments(
                    targetType,
                    idxProp!!,
                    resolvedIdxArgs,
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                for convertedIdxArg in convertedIdxArgs {
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedIdxArg)
                }
                // ADR-0056 §2: span element write. `Span[T]` has no `set_Item`; its
                // indexer is a `ref T`-returning getter and writes go through that
                // managed pointer. Detect the ref-returning getter and store through
                // it. A `ReadOnlySpan[T]` getter is `ref readonly T` — writing is a
                // hard error (GS0226).
                if GetVisibleSetter(idxProp!!, fromDerivedType: allowProtectedIndexer) == nil {
                    let refGetter MethodInfo? = GetVisibleGetter(idxProp!!, fromDerivedType: allowProtectedIndexer)
                    if refGetter != nil && refGetter.ReturnType.IsByRef {
                        if IsReadOnlyRefReturn(idxProp!!) {
                            Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                            return BoundErrorExpression(nil)
                        }
                        let resolvedElementType = if targetType is ImportedTypeSymbol importedRefReturn {
                            MapErasedIndexerElementType(importedRefReturn, idxProp!!)
                        } else {
                            ResolveIndexerElementType(targetType, idxProp!!)
                        }
                        let pointeeType = if resolvedElementType is ByRefTypeSymbol byRef {
                            byRef.PointeeType
                        } else {
                            (
                                if ClrNullability.GetReturnTypeSymbol(refGetter) is ByRefTypeSymbol readByRef {
                                    readByRef.PointeeType
                                } else {
                                    TypeSymbol.Error
                                }
                            )
                        }
                        let refValue = BindValue(pointeeType)
                        return MakeClrIndexAssignment(
                            idxProp!!,
                            convertedIdxArgs,
                            refValue,
                            pointeeType,
                            constrainedReceiverTypeParameter: nil,
                            constrainedInterfaceType: nil
                        )
                    }
                    if !allowProtectedIndexer &&
                        CanReportProtectedClrInstanceAccess(idxProp!!.DeclaringType, target) &&
                        (
                            GetVisibleSetter(idxProp!!, fromDerivedType: true) != nil ||
                                (
                                    GetVisibleGetter(idxProp!!, fromDerivedType: true) is {
                                        ReturnType: {IsByRef: true}
                                    } &&
                                        !IsReadOnlyRefReturn(idxProp!!)
                                )
                        ) {
                        Diagnostics.ReportProtectedMemberInaccessible(
                            diagnosticLocation,
                            idxProp!!.Name,
                            ClrTypeDisplayName(idxProp!!.DeclaringType ?? clrTarget)
                        )
                        let _ = BindValue(ResolveIndexerElementType(targetType, idxProp!!))
                    } else {
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    }
                    return BoundErrorExpression(nil)
                }
                // Issue #968: recover the symbolic element type the same way
                // the READ path does (MapErasedIndexerElementType). On a
                // `List[T]` whose element `T` is the enclosing type's generic
                // parameter, `idxProp.PropertyType` is the type-erased CLR
                // `object` (T -> object). Typing the write value as `object`
                // here would reject the assignment `_items[i] = value` (where
                // `value: T`) with GS0155 ("Cannot convert type 'T' to
                // 'object'"). Substituting the open `set_Item` value parameter
                // back through the receiver's symbolic type arguments yields the
                // real element type (`T`), so the `T` value binds without a
                // spurious boxing conversion — the WRITE-path counterpart to the
                // READ-path element-type recovery (issues #313 / #671 / #957).
                let valueType = ResolveIndexerElementType(targetType, idxProp!!)
                let boundValue = BindValue(valueType)
                return MakeClrIndexAssignment(
                    idxProp!!,
                    convertedIdxArgs,
                    boundValue,
                    valueType,
                    constrainedReceiverTypeParameter: nil,
                    constrainedInterfaceType: nil
                )
            }
            if !allowProtectedIndexer &&
                outcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                this.memberLookup.TryResolveClrIndexer(
                    targetType,
                    clrTarget,
                    idxArgs,
                    out var protWriteIdxProp,
                    out _,
                    fromDerivedType: true
                ) == ClrIndexerResolutionOutcome.Resolved &&
                protWriteIdxProp != nil &&
                CanReportProtectedClrInstanceAccess(protWriteIdxProp.DeclaringType, target) &&
                (
                    (
                        GetVisibleSetter(protWriteIdxProp, fromDerivedType: true) != nil &&
                            GetVisibleSetter(protWriteIdxProp) == nil
                    ) ||
                        (
                            GetVisibleGetter(protWriteIdxProp, fromDerivedType: true) is {
                                ReturnType: {IsByRef: true}
                            } &&
                                GetVisibleGetter(protWriteIdxProp) == nil &&
                                !IsReadOnlyRefReturn(protWriteIdxProp)
                        )
                ) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    diagnosticLocation,
                    protWriteIdxProp.Name,
                    ClrTypeDisplayName(protWriteIdxProp.DeclaringType ?? clrTarget)
                )
                let _ = BindValue(ResolveIndexerElementType(targetType, protWriteIdxProp))
                return BoundErrorExpression(nil)
            }
            clrIndexerOutcome = outcome
        }
        // Built-in `string` indexing (`char this[int]`) is read-only and takes precedence over imported
        // extension indexers for integer or bare `default` index shapes (#6335).
        var blockStringBuiltInExtensionWrite = false
        if targetType == TypeSymbol.String {
            let candidateStringIdx = BindIndexValue()
            if IsWideIntegerIndexType(candidateStringIdx.Type) ||
                Conversion.Classify(candidateStringIdx.Type, TypeSymbol.Int32).IsImplicit ||
                (candidateStringIdx is BoundDefaultExpression{Type: var defType} && defType == TypeSymbol.Error) {
                blockStringBuiltInExtensionWrite = true
            }
        }
        let targetWriteReflectionClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            targetType,
            $scope.References,
            allowSymbolicErasure: true
        )
        if !blockStringBuiltInExtensionWrite &&
            clrIndexerOutcome != ClrIndexerResolutionOutcome.Ambiguous &&
            clrIndexerOutcome != ClrIndexerResolutionOutcome.MissingAssemblyReference {
            let writeIndexArg = BindIndexValue()
            if TryReportMissingApplicableInstanceIndexer(indexSyntax.Location, target, targetWriteReflectionClr, 1) {
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                return BoundErrorExpression(nil)
            }
            if TryBindImportedExtensionIndexerWrite(
                target,
                ImmutableArray.Create(indexSyntax.Location),
                ImmutableArray.Create(writeIndexArg),
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                out var importedExtIndexerWrite,
                out _
            ) {
                return importedExtIndexerWrite
            }
        }
        if deferredUserWriteNoApplicable {
            Diagnostics.ReportNoApplicableOverload(indexSyntax.Location, "this[]")
            if valueSyntax != nil {
                let _ = BindExpression(valueSyntax)
            }
            return BoundErrorExpression(nil)
        }
        if cachedIndexValue != nil && ReportUnresolvedTargetlessValues(cachedIndexValue, indexSyntax.Location) {
            return BoundErrorExpression(nil)
        }
        if !ReportClrIndexerResolutionFailure(clrIndexerOutcome, indexSyntax.Location, targetWriteReflectionClr, 1) &&
            targetType != TypeSymbol.Error {
            if targetWriteReflectionClr is {} writeMissingClr &&
                TryReportMissingAssemblyReferenceForMember(
                    diagnosticLocation,
                    writeMissingClr,
                    "Item",
                    isStatic: false,
                    callArgCount: 1
                ) {
                return BoundErrorExpression(nil)
            }
            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
        }
        return BoundErrorExpression(nil)
    }

    private func ReportClrIndexerResolutionFailure(
        outcome ClrIndexerResolutionOutcome,
        location TextLocation,
        targetClrType Type? = nil,
        indexArgCount int32 = -1
    ) bool {
        switch outcome {
            case ClrIndexerResolutionOutcome.NoneApplicable {
                if targetClrType != nil &&
                    TryReportMissingAssemblyReferenceForMember(
                        location,
                        targetClrType,
                        "Item",
                        isStatic: false,
                        callArgCount: indexArgCount
                    ) {
                    return true
                }
                Diagnostics.ReportNoApplicableOverload(location, "this[]")
                return true
            }
            case ClrIndexerResolutionOutcome.Ambiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(location, "this[]")
                return true
            }
            case ClrIndexerResolutionOutcome.MissingAssemblyReference {
                if this.memberLookup.LastMissingIndexerReference is {} missingIndexerRef {
                    Diagnostics.ReportMissingAssemblyReference(
                        location,
                        missingIndexerRef.TypeName,
                        missingIndexerRef.AssemblyName
                    )
                    return true
                }
                Diagnostics.ReportNoApplicableOverload(location, "this[]")
                return true
            }
            default {
                return false
            }
        }
    }

    private func BindClrIndexerArguments(
        targetType TypeSymbol,
        indexer PropertyInfo,
        arguments ImmutableArray[BoundExpression],
        diagnosticLocation TextLocation,
        indexSyntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax]? = nil,
        singleIndexSyntax ExpressionSyntax? = nil,
        alreadyPacked bool = false
    ) ImmutableArray[BoundExpression] {
        let indexParameters = indexer.GetIndexParameters()
        let ReadParameterType = func(index int32) TypeSymbol {
            let accessor = indexer.GetMethod ?? indexer.SetMethod
            if accessor != nil &&
                index == indexParameters.Length - 1 &&
                ClrOverloadResolution.IsParamsArrayParameter(indexParameters[index]) {
                return MemberLookup.GetClrMethodParameterTypeSymbol(targetType, accessor, index)
            }
            return MemberLookup.GetIndexerParameterTypeSymbol(targetType, indexer, index)
        }
        let suppliedIndexCount = if indexSyntaxes != nil {
            indexSyntaxes.Count
        } else if singleIndexSyntax != nil {
            1
        } else {
            arguments.Length
        }
        if !alreadyPacked &&
            indexParameters.Length > 0 &&
            arguments.Length == indexParameters.Length &&
            suppliedIndexCount < indexParameters.Length &&
            ClrOverloadResolution.IsParamsArrayParameter(indexParameters[^1]) &&
            !indexParameters[^1].ParameterType.IsArray &&
            arguments[^1] is BoundArrayCreationExpression{Elements: {IsDefaultOrEmpty: true}} emptyArray {
            let carrier = ReadParameterType(indexParameters.Length - 1)
            let element = VariadicCarriers.GetElementType(carrier)
            if element != TypeSymbol.Error {
                return BindClrIndexerArguments(
                    targetType,
                    indexer,
                    arguments.SetItem(
                        indexParameters.Length - 1,
                        VariadicCarriers.WrapImportedParams(
                            conversions,
                            Diagnostics,
                            emptyArray.Syntax,
                            indexParameters[^1].ParameterType,
                            carrier,
                            element,
                            emptyArray
                        )
                    ),
                    diagnosticLocation,
                    indexSyntaxes,
                    singleIndexSyntax,
                    alreadyPacked: true
                )
            }
        }
        // Issue #6388: pack expanded `params` indexer arguments (e.g. `this[params Index[] keys]`,
        // `this[params object[] keys]`, `this[params int[] keys]`) when called in expanded form.
        if !alreadyPacked &&
            indexParameters.Length > 0 &&
            ClrOverloadResolution.IsParamsArrayParameter(indexParameters[indexParameters.Length - 1]) &&
            arguments.Length >= indexParameters.Length - 1 {
            let paramsIndex = indexParameters.Length - 1
            let paramsParamInfo = indexParameters[paramsIndex]
            let rawParamsParamType = ReadParameterType(paramsIndex)
            let paramsElemType = VariadicCarriers.GetElementType(rawParamsParamType)
            let paramsParamType = if !paramsParamInfo.ParameterType.IsByRef &&
                ClrNullability.HasAllowNull(paramsParamInfo) {
                NullabilityImportRule.ApplyAllowNullInput(rawParamsParamType)
            } else {
                rawParamsParamType
            }
            let hasNormalFormConversion = if arguments.Length <= paramsIndex {
                false
            } else {
                let paramsArg = arguments[paramsIndex]
                let isBareDefault = paramsArg is BoundDefaultExpression &&
                    paramsArg.Type == TypeSymbol.Error &&
                    paramsArg.Syntax is DefaultExpressionSyntax{TypeClause: nil}
                let isNilLiteral = paramsArg is BoundLiteralExpression{Value: nil}
                isBareDefault ||
                    (isNilLiteral && paramsParamType.AdmitsNil) ||
                    Conversion.Classify(paramsArg.Type, paramsParamType).IsImplicit ||
                    ConversionClassifier.HasUserDefinedImplicitConversionForTypes(paramsArg.Type, paramsParamType)
            }
            let needsPacking = paramsElemType != TypeSymbol.Error &&
                (arguments.Length != indexParameters.Length || !hasNormalFormConversion)
            if needsPacking {
                let packedBuilder = ImmutableArray.CreateBuilder[BoundExpression](arguments.Length - paramsIndex)
                for var pi = paramsIndex; pi < arguments.Length; pi++ {
                    var argSyntax ExpressionSyntax? = nil
                    if indexSyntaxes != nil && pi < indexSyntaxes.Count {
                        argSyntax = indexSyntaxes[pi]
                    } else if pi == 0 {
                        argSyntax = singleIndexSyntax
                    }
                    let argLoc = argSyntax?.Location ?? diagnosticLocation
                    let rawArg = if arguments[pi].Syntax is InterpolatedStringExpressionSyntax interpArg &&
                        IsFormattableStringTargetType(paramsElemType) {
                        BindInterpolatedStringAsFormattable(interpArg, paramsElemType)
                    } else {
                        conversions.BindConversion(argLoc, arguments[pi], paramsElemType)
                    }
                    packedBuilder.Add(
                        VariadicCarriers.KeepOriginalAddElement(paramsParamInfo.ParameterType, arguments[pi], rawArg)
                    )
                }
                let packedArray = BoundArrayCreationExpression(
                    nil,
                    rawParamsParamType as SliceTypeSymbol ?? SliceTypeSymbol.Get(paramsElemType),
                    packedBuilder.MoveToImmutable()
                )
                let fixedBuilder = ImmutableArray.CreateBuilder[BoundExpression](indexParameters.Length)
                for var fi = 0; fi < paramsIndex; fi++ {
                    fixedBuilder.Add(arguments[fi])
                }
                fixedBuilder.Add(
                    VariadicCarriers.WrapImportedParams(
                        conversions,
                        Diagnostics,
                        packedArray.Syntax,
                        paramsParamInfo.ParameterType,
                        rawParamsParamType,
                        paramsElemType,
                        packedArray
                    )
                )
                if paramsIndex == 0 {
                    return fixedBuilder.MoveToImmutable()
                }
                return BindClrIndexerArguments(
                    targetType,
                    indexer,
                    fixedBuilder.MoveToImmutable(),
                    diagnosticLocation,
                    indexSyntaxes,
                    singleIndexSyntax,
                    alreadyPacked: true
                )
            }
        }
        let indexerCallerInfo = CallerInfo.ForPositionalClrCall(
            diagnosticLocation,
            getCurrentFunction(),
            indexParameters,
            (k int32) -> if indexSyntaxes != nil && k < indexSyntaxes.Count {
                indexSyntaxes[k]
            } else if k == 0 {
                singleIndexSyntax
            } else {
                default(ExpressionSyntax?)
            },
            suppliedIndexCount
        )
        var orderedArguments = arguments
        if arguments.Length < indexParameters.Length {
            let paramTypeOverrides = Dictionary[int32, TypeSymbol](indexParameters.Length - arguments.Length)
            for var i = arguments.Length; i < indexParameters.Length; i++ {
                var omittedParamType = ReadParameterType(i)
                if omittedParamType is ByRefTypeSymbol omittedByRef && indexParameters[i].ParameterType.IsByRef {
                    omittedParamType = omittedByRef.PointeeType
                }
                paramTypeOverrides[i] = omittedParamType
            }
            orderedArguments = OverloadResolver.BuildOrderedCallArguments(
                arguments,
                default(ImmutableArray[int32]),
                indexParameters,
                method: indexer.GetMethod ?? indexer.SetMethod,
                receiverType: targetType,
                parameterTypeOverrides: paramTypeOverrides,
                callerInfo: indexerCallerInfo
            )
        } else if suppliedIndexCount < indexParameters.Length {
            var rebuilt ImmutableArray[BoundExpression].Builder? = nil
            for var i = suppliedIndexCount; i < indexParameters.Length && i < orderedArguments.Length; i++ {
                if (indexParameters[i].IsOptional || indexParameters[i].HasDefaultValue) &&
                    CallerInfo.FromClrParameter(indexParameters[i]).HasAny {
                    var omittedParamType = ReadParameterType(i)
                    if omittedParamType is ByRefTypeSymbol omittedByRef && indexParameters[i].ParameterType.IsByRef {
                        omittedParamType = omittedByRef.PointeeType
                    }
                    rebuilt ??= orderedArguments.ToBuilder()
                    rebuilt[i] = ConversionClassifier.CreateOptionalDefaultArgument(
                        indexParameters[i],
                        indexer.GetMethod ?? indexer.SetMethod,
                        targetType,
                        parameterType: omittedParamType,
                        callerInfo: indexerCallerInfo
                    )
                }
            }
            if rebuilt != nil {
                orderedArguments = rebuilt.MoveToImmutable()
            }
        }
        if !alreadyPacked &&
            indexParameters.Length > 0 &&
            arguments.Length < indexParameters.Length &&
            ClrOverloadResolution.IsParamsArrayParameter(indexParameters[^1]) &&
            !indexParameters[^1].ParameterType.IsArray &&
            orderedArguments[^1] is BoundArrayCreationExpression{Elements: {IsDefaultOrEmpty: true}} emptyArray {
            let carrier = ReadParameterType(indexParameters.Length - 1)
            let element = VariadicCarriers.GetElementType(carrier)
            if element != TypeSymbol.Error {
                orderedArguments = orderedArguments.SetItem(
                    indexParameters.Length - 1,
                    VariadicCarriers.WrapImportedParams(
                        conversions,
                        Diagnostics,
                        emptyArray.Syntax,
                        indexParameters[^1].ParameterType,
                        carrier,
                        element,
                        emptyArray
                    )
                )
            }
        }
        let converted = ImmutableArray.CreateBuilder[BoundExpression](orderedArguments.Length)
        for var i = 0; i < orderedArguments.Length; i++ {
            var syntax ExpressionSyntax? = nil
            if indexSyntaxes != nil && i < indexSyntaxes.Count {
                syntax = indexSyntaxes[i]
            } else if i == 0 {
                syntax = singleIndexSyntax
            }
            let location = syntax?.Location ?? diagnosticLocation
            var parameterType = ReadParameterType(i)
            if i < indexParameters.Length &&
                !indexParameters[i].ParameterType.IsByRef &&
                ClrNullability.HasAllowNull(indexParameters[i]) {
                parameterType = NullabilityImportRule.ApplyAllowNullInput(parameterType)
            }
            let expectedRefKind = if i < indexParameters.Length {
                RefCapabilities.GetParameterRefKind(indexParameters[i])
            } else {
                RefKind.None
            }
            if syntax is RefArgumentExpressionSyntax refArgument {
                let argumentRefKind = Binder.GetRefKindFromModifier(refArgument.RefKindModifier)
                if !RefCapabilities.IsCompatibleArgumentRefKind(expectedRefKind, argumentRefKind) {
                    let parameterName = if i < indexParameters.Length {
                        indexParameters[i].Name ?? "index"
                    } else {
                        "index"
                    }
                    Diagnostics.ReportRefKindMismatch(
                        location,
                        i + 1,
                        parameterName,
                        Binder.RefKindToString(expectedRefKind),
                        Binder.RefKindToString(argumentRefKind)
                    )
                    converted.Add(BoundErrorExpression(syntax))
                    continue
                }
            }
            // Issue #4400 / #4421: an `in` index parameter takes a readonly reference;
            // the plain index argument is converted to the pointee and passed
            // by address (an lvalue's own, or a spilled temp's), as in C#, and
            // an explicit `in x` / `&x` address argument is validated against the
            // pointee storage type and kept as an address.
            if i < indexParameters.Length && indexParameters[i].ParameterType.IsByRef {
                let inPointee = if parameterType is ByRefTypeSymbol substitutedByRef {
                    substitutedByRef.PointeeType
                } else {
                    parameterType
                }
                if ConversionClassifier.IsImplicitInClrArgument(orderedArguments[i], indexParameters[i]) {
                    let implicitArg = if orderedArguments[
                        i
                    ].Syntax is InterpolatedStringExpressionSyntax interpolatedIn &&
                        IsFormattableStringTargetType(inPointee) {
                        BindInterpolatedStringAsFormattable(interpolatedIn, inPointee)
                    } else {
                        orderedArguments[i]
                    }
                    converted.Add(conversions.BindImplicitInArgument(location, implicitArg, inPointee, parameter: nil))
                    continue
                }
                let reference = ByRefStorageMatching.ResolveExplicitInArgument(
                    orderedArguments[i],
                    inPointee,
                    expectedRefKind
                )
                if reference.Type is ByRefTypeSymbol &&
                    ByRefStorageMatching.TryGetStorageType(reference) is {} storageType {
                    let parameter = RefCapabilities.CreateParameterSymbol(
                        indexParameters[i],
                        inPointee,
                        indexParameters[i].Name ?? "index"
                    )
                    if storageType == TypeSymbol.Error ||
                        inPointee == TypeSymbol.Error ||
                        conversions.CheckByRefArgumentStorage(location, parameter, storageType, inPointee, reference) {
                        converted.Add(reference)
                    } else {
                        let accessor MethodBase? = indexer.GetMethod ?? indexer.SetMethod
                        using let _ = Diagnostics.PushCallDiagnosticContext(
                            DiagnosticBag.CallDiagnosticContext(
                                callText: location.Text,
                                callSpan: location.Span,
                                calleeName: "this[]",
                                calleeMethod: accessor,
                                receiverType: targetType,
                                symbolicDeclaringType: targetType
                            )
                        )
                        conversions.ReportByRefStorageMismatch(location, parameter.Name, inPointee, storageType)
                        converted.Add(BoundErrorExpression(orderedArguments[i].Syntax))
                    }
                    continue
                }
            }
            if orderedArguments[i].Syntax is InterpolatedStringExpressionSyntax interpolatedIndex &&
                IsFormattableStringTargetType(parameterType) {
                converted.Add(BindInterpolatedStringAsFormattable(interpolatedIndex, parameterType))
                continue
            }
            converted.Add(conversions.BindConversion(location, orderedArguments[i], parameterType))
        }
        return converted.MoveToImmutable()
    }

    /// Issue #1354: maps an imported method's return type to a
    /// (cref:TypeSymbol), applying the reference-type nullability rule
    /// (oblivious/unannotated → `T?`, explicit `[Nullable(1)]` →
    /// non-null) via (cref:ClrNullability.GetReturnTypeSymbol). This is
    /// the call-return-type counterpart of the property readers:
    /// without it, the non-generic instance-method fallback chain would land on
    /// a bare (cref:TypeSymbol.FromClrType) and treat oblivious imported
    /// reference returns as non-null. The existing by-ref-return handling
    /// (e.g. `ref T` returns) is preserved.
    /// @param method The imported method whose return type to map.
    /// @returns The nullability-aware return type symbol.
    private func MapClrMethodReturnType(method MethodInfo?) TypeSymbol {
        if method == nil {
            return TypeSymbol.Void
        }
        return $scope.NormalizeSemanticAggregate(ClrNullability.GetReturnTypeSymbol(method), method.ReturnType)
    }

    private func NormalizeImportedSemanticAggregate(type TypeSymbol, member MemberInfo) TypeSymbol {
        let clrType = switch member {
            case property is PropertyInfo: property.PropertyType
            case field is FieldInfo: field.FieldType
            default: default(Type?)
        }
        return $scope.NormalizeSemanticAggregate(type, clrType)
    }

    // Issue #1016: bind a range/slice expression `target[lo..hi]` (and the
    // open-ended forms). The bound representation reuses existing nodes wrapped
    // in a BoundBlockExpression so emit and the interpreter both work without a
    // new bound-node kind. Sliceable shapes mirror C#:
    //   - arrays / slices (`[N]T`, `[]T`, CLR `T[]`) -> new T[len] + Array.Copy.
    //   - `string` -> Substring(start, len).
    //   - span-like types with `int Length`/`int Count` + `Slice(int, int)`.
    //   - types with a `this[System.Range]` indexer -> call it directly.
    // Issue #1022: bind a single from-end index `target[^n]` to the element at
    // `length - n`. The bound representation reuses existing nodes wrapped in a
    // BoundBlockExpression (no new bound-node kind). Indexable shapes mirror C#:
    //   - arrays / slices (`[N]T`, `[]T`, CLR `T[]`) -> `src[len(src) - n]`.
    //   - types with a `this[System.Index]` indexer -> call it with `^n`.
    //   - types with `int Length`/`int Count` + a `this[int]` indexer (string,
    //     List<T>, span-like) -> `src[Length - n]`.
    private func BindFromEndIndex(
        target BoundExpression,
        fromEnd FromEndIndexExpressionSyntax,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        if target is BoundErrorExpression || target.Type == TypeSymbol.Error || target.Type == nil {
            let _ = BindExpression(fromEnd.Operand)
            return BoundErrorExpression(nil)
        }
        if !TryBindSystemIndexValue(fromEnd, out var indexValue) {
            return BoundErrorExpression(nil)
        }
        return BindSystemIndexAccess(target, indexValue, targetLocation, fromEnd, capturedReceiverAddress)
    }

    private func TryBindSystemIndexValue(
        syntax ExpressionSyntax,
        @NotNullWhen(true) out indexValue BoundExpression?
    ) bool {
        var unwrappedSyntax = syntax
        while unwrappedSyntax is ParenthesizedExpressionSyntax parenthesized {
            unwrappedSyntax = parenthesized.Expression
        }
        if unwrappedSyntax is FromEndIndexExpressionSyntax fromEnd {
            let indexCtor = typeof(Index).GetConstructor([]Type{typeof(int32), typeof(bool)})
            let indexSym = TypeSymbol.FromClrTypeWithoutNullability(typeof(Index), NullabilityFreeReason.TypeLiteral)
            let offset = conversions.BindConversion(fromEnd.Operand, TypeSymbol.Int32)
            ApplySubExpressionNarrowingEffects(fromEnd.Operand, offset)
            indexValue = BoundClrConstructorCallExpression(
                fromEnd,
                typeof(Index),
                indexCtor!!,
                ImmutableArray.Create[BoundExpression](offset, BoundLiteralExpression(nil, true)),
                indexSym
            )
            return true
        }
        if syntax is RefArgumentExpressionSyntax ||
            IsTargetDependentBlockArgumentSyntax(syntax) ||
            unwrappedSyntax is DefaultExpressionSyntax ||
            unwrappedSyntax is InterpolatedStringExpressionSyntax {
            indexValue = nil
            return false
        }
        let diagMark = Diagnostics.Count
        let preProbe = CaptureNarrowingBindSnapshot()
        let bound = BindExpression(syntax)
        if !(bound is BoundErrorExpression) && MemberLookupHandleQueries.IsWellKnownSystemIndex(bound.Type) {
            ApplySubExpressionNarrowingEffects(syntax, bound)
            indexValue = bound
            return true
        }
        Diagnostics.TruncateTo(diagMark)
        RestoreNarrowingBindSnapshot(preProbe)
        indexValue = nil
        return false
    }

    private func BindSystemIndexAccess(
        target BoundExpression,
        indexValue BoundExpression,
        targetLocation TextLocation,
        indexSyntax SyntaxNode? = nil,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        let element TypeSymbol? = GetArraySliceElementType(target.Type)
        if element != nil {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let reuseTarget = TryGetNonNegativeConstantFromEndIndex(indexValue, out _) &&
                CanReuseCountedIndexReceiverWithoutSpill(target, allowCountedClr: false)
            let srcRef BoundExpression = if reuseTarget {
                target
            } else {
                let srcLocal = DeclareRangeTemp("src", target.Type, target, statements)
                BoundVariableExpression(nil, srcLocal)
            }
            let idx = BuildSystemIndexOffset(indexValue, BoundLenExpression(nil, srcRef), statements)
            let read = BoundIndexExpression(nil, srcRef, idx, element)
            if statements.Count == 0 {
                return read
            }
            return BoundBlockExpression(nil, statements.ToImmutable(), read)
        }
        // ADR-0187 / issue #4350: a user type that declares a
        // `this[System.Index]` indexer (among possibly several overloads)
        // receives the Index value directly, as C# binds it.
        let clrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol structIndexTarget {
                    GetInheritedClrBaseType(structIndexTarget)
                } else {
                    default(Type?)
                }
            )
        // ADR-0187 / issue #4350 / #6388: jointly resolve exact `this[System.Index]` across a
        // user type and its inherited CLR base/interfaces so exact CLR `this[Index]` beats
        // optional-trailing source `this[Index, int = 0]`, hiding applies before arity filtering,
        // and ties report GS0160.
        if target.Type is StructSymbol or InterfaceSymbol {
            if TryResolveConcreteExactIndexer(
                target.Type,
                clrType,
                target,
                typeof(Index),
                out var exactUser,
                out var exactClr,
                out var exactIndexAmbiguous
            ) {
                let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                if exactUser is {} eu {
                    let boundUserIdx = eu.Indexer
                    return BindUserIndexerRead(
                        ViewIndexerReceiver(nativeTarget, eu.View, targetLocation),
                        boundUserIdx,
                        eu.Sub,
                        (i int32, parameterType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                            targetLocation,
                            indexValue,
                            parameterType,
                            boundUserIdx.Parameters[i],
                            i + 1
                        ),
                        targetLocation,
                        writtenArgumentCount: 1,
                        receiverTypeOverride: target.Type,
                        indexSyntaxAt: (_ int32) -> indexValue.Syntax as ExpressionSyntax
                    )
                }
                let ec = exactClr!!
                let allowProt = IsFamilyAccessibleClrMember(ec.Property.DeclaringType, target)
                if GetVisibleGetter(ec.Property, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression.WithFailedOperands(target, indexValue)
                }
                let resultType = ResolveIndexerElementType(ec.Symbol, ec.Property)
                let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
                let convertedIdx = BindClrIndexerArguments(
                    ec.Symbol,
                    ec.Property,
                    ImmutableArray.Create(indexValue),
                    indexLocation,
                    singleIndexSyntax: indexSyntax as ExpressionSyntax
                )
                let clrExactReadTarget = ViewConcreteClrInterfaceReceiver(nativeTarget, ec.Symbol, targetLocation)
                return ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, clrExactReadTarget, ec.Property, convertedIdx, resultType)
                )
            }
            if exactIndexAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(
                    indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation,
                    "this[]"
                )
                return BoundErrorExpression.WithFailedOperands(target, indexValue)
            }
        }
        if clrType != nil && !(target.Type is StructSymbol or InterfaceSymbol) {
            let allowProtectedConcrete = IsFamilyAccessibleClrMember(clrType, target)
            if TryFindIndexIndexer(
                clrType,
                out var indexIndexer,
                out var indexIndexerAmbiguous,
                fromDerivedType: allowProtectedConcrete,
                receiverSymbol: target.Type
            ) {
                let allowProt = IsFamilyAccessibleClrMember(indexIndexer.DeclaringType, target)
                if GetVisibleGetter(indexIndexer, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression.WithFailedOperands(target, indexValue)
                }
                let resultType = ResolveIndexerElementType(target.Type, indexIndexer)
                let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
                let convertedIdx = BindClrIndexerArguments(
                    target.Type,
                    indexIndexer,
                    ImmutableArray.Create(indexValue),
                    indexLocation,
                    singleIndexSyntax: indexSyntax as ExpressionSyntax
                )
                let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                return ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, nativeTarget, indexIndexer, convertedIdx, resultType)
                )
            }
            if indexIndexerAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(
                    indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation,
                    "this[]"
                )
                return BoundErrorExpression.WithFailedOperands(target, indexValue)
            }
        }
        // Issue #6388: probe applicable native indexers convertible from `System.Index` (e.g. `this[object]`)
        // AFTER exact `this[Index]` checks (user + CLR) and BEFORE counted `Length`/`Count` + `this[int32]` shapes.
        if !(target.Type is TypeParameterSymbol) &&
            TryBindFallbackNativeOrExtensionIndexRead(
                target,
                indexValue,
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var nativeIndexRead,
                allowExtensions: false
            ) {
            return nativeIndexRead
        }
        if clrType != nil && !(target.Type is StructSymbol or InterfaceSymbol) {
            let allowProtectedConcrete = IsFamilyAccessibleClrMember(clrType, target)
            if TryFindCountedIntIndexer(
                clrType,
                out var lengthMember,
                out var intIndexer,
                out var countedReadAmbiguous,
                out var countedReadAmbiguousName,
                fromDerivedType: allowProtectedConcrete,
                receiverSymbol: target.Type
            ) {
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                let reuseTarget = !object.ReferenceEquals(nativeTarget, target) ||
                    (
                        TryGetNonNegativeConstantFromEndIndex(indexValue, out _) &&
                            CanReuseCountedIndexReceiverWithoutSpill(target, allowCountedClr: true)
                    )
                let srcRef BoundExpression = if reuseTarget {
                    nativeTarget
                } else {
                    let srcLocal = DeclareRangeTemp("src", nativeTarget.Type, nativeTarget, statements)
                    BoundVariableExpression(nil, srcLocal)
                }
                if !TryBuildCountedReceiverLength(
                    srcRef,
                    lengthMember,
                    targetLocation,
                    indexSyntax ?? indexValue.Syntax ?? target.Syntax,
                    out var lengthExpr
                ) {
                    return BoundErrorExpression(nil)
                }
                let idx = BuildSystemIndexOffset(
                    indexValue,
                    lengthExpr,
                    statements,
                    indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
                )
                let resultType = ResolveIndexerElementType(target.Type, intIndexer)
                let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
                let convertedIntArgs = BindClrIndexerArguments(
                    target.Type,
                    intIndexer,
                    ImmutableArray.Create[BoundExpression](idx),
                    indexLocation
                )
                let read = ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, srcRef, intIndexer, convertedIntArgs, resultType)
                )
                if statements.Count == 0 {
                    return read
                }
                return BoundBlockExpression(nil, statements.ToImmutable(), read)
            }
            if countedReadAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(
                    indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation,
                    countedReadAmbiguousName ?? "this[]"
                )
                return BoundErrorExpression.WithFailedOperands(target, indexValue)
            }
        }
        // Issue #6388: unified source + inherited CLR counted `Length`/`Count` + `this[int32]` resolution
        // for concrete source classes, structs, and interfaces (covering both split shapes, optional trailing
        // parameters, ancestry hiding, and GS0160 ambiguity on unrelated interfaces/equal optional overloads).
        if target.Type is StructSymbol or InterfaceSymbol {
            let srcUserList = List[TypeSymbol]{target.Type}
            let srcClrList = CollectConcreteSourceClrAncestors(target.Type, clrType)
            if TryResolveConstrainedCountProperty(
                srcUserList,
                srcClrList,
                target,
                out var srcUserCount,
                out var srcClrCount,
                out var srcCountAmbiguous,
                out var srcCountAmbiguousName
            ) &&
                (srcUserCount != nil || srcClrCount != nil) {
                if TryResolveConstrainedIndexerByParamType(
                    srcUserList,
                    srcClrList,
                    target,
                    typeof(int32),
                    out var srcIntUser,
                    out var srcIntClr,
                    out var srcIntAmbiguous
                ) {
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                    let srcRef = CaptureCountedReceiver(
                        nativeTarget,
                        statements,
                        alreadyCaptured: !object.ReferenceEquals(nativeTarget, target) || capturedReceiverAddress != nil
                    )
                    var lengthExpr BoundExpression
                    if srcUserCount != nil {
                        lengthExpr = BoundUserInstanceCallExpression(
                            nil,
                            ViewIndexerReceiver(srcRef, srcUserCount.Owner, targetLocation),
                            srcUserCount.Property.GetterSymbol!!,
                            ImmutableArray[BoundExpression].Empty,
                            TypeSymbol.Int32
                        )
                        ApplySubExpressionNarrowingEffects(
                            indexSyntax ?? indexValue.Syntax ?? target.Syntax,
                            lengthExpr
                        )
                    } else {
                        if !TryBuildCountedReceiverLength(
                            ViewConcreteClrInterfaceReceiver(srcRef, srcClrCount!!.Symbol, targetLocation),
                            srcClrCount!!.Member,
                            targetLocation,
                            indexSyntax ?? indexValue.Syntax ?? target.Syntax,
                            out var clrLengthExpr
                        ) {
                            return BoundErrorExpression(nil)
                        }
                        lengthExpr = clrLengthExpr
                    }
                    let idx = BuildSystemIndexOffset(
                        indexValue,
                        lengthExpr,
                        statements,
                        indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
                    )
                    if srcIntUser is {} siu {
                        let boundIntIdx = siu.Indexer
                        let userRead = BindUserIndexerRead(
                            ViewIndexerReceiver(srcRef, siu.View, targetLocation),
                            boundIntIdx,
                            siu.Sub,
                            (i int32, parameterType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                                targetLocation,
                                idx,
                                parameterType,
                                boundIntIdx.Parameters[i],
                                i + 1
                            ),
                            targetLocation,
                            writtenArgumentCount: 1,
                            receiverTypeOverride: srcRef.Type,
                            indexSyntaxAt: (_ int32) -> indexValue.Syntax as ExpressionSyntax
                        )
                        if statements.Count == 0 {
                            return userRead
                        }
                        return BoundBlockExpression(nil, statements.ToImmutable(), userRead)
                    }
                    let sic = srcIntClr!!
                    let allowProtInt = IsFamilyAccessibleClrMember(sic.Property.DeclaringType, target)
                    if GetVisibleGetter(sic.Property, fromDerivedType: allowProtInt) == nil {
                        Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                        return BoundErrorExpression.WithFailedOperands(target, indexValue)
                    }
                    let resultType = ResolveIndexerElementType(sic.Symbol, sic.Property)
                    let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
                    let convertedIntArgs = BindClrIndexerArguments(
                        sic.Symbol,
                        sic.Property,
                        ImmutableArray.Create[BoundExpression](idx),
                        indexLocation
                    )
                    let clrCountedReadTarget = ViewConcreteClrInterfaceReceiver(srcRef, sic.Symbol, targetLocation)
                    let read = ConversionClassifier.AutoDereferenceRefReturn(
                        BoundClrIndexExpression(nil, clrCountedReadTarget, sic.Property, convertedIntArgs, resultType)
                    )
                    if statements.Count == 0 {
                        return read
                    }
                    return BoundBlockExpression(nil, statements.ToImmutable(), read)
                }
                if srcIntAmbiguous {
                    Diagnostics.ReportAmbiguousOverloadResolution(
                        indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation,
                        "this[]"
                    )
                    return BoundErrorExpression.WithFailedOperands(target, indexValue)
                }
            } else if srcCountAmbiguous {
                let hasCompanionInt = TryResolveConstrainedIndexerByParamType(
                    srcUserList,
                    srcClrList,
                    target,
                    typeof(int32),
                    out _,
                    out _,
                    out var companionIntAmb
                ) ||
                    companionIntAmb
                if hasCompanionInt {
                    Diagnostics.ReportAmbiguousOverloadResolution(
                        indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation,
                        srcCountAmbiguousName ?? "this[]"
                    )
                    return BoundErrorExpression.WithFailedOperands(target, indexValue)
                }
            }
        }
        // Issue #6388: try constrained type-parameter exact `this[Index]` and counted `Length`/`Count` + `this[int]`
        // shapes before falling back to `this[object]` or imported extension indexers.
        if target.Type is TypeParameterSymbol tpSysIdx &&
            HasProvenNonNullTypeParameterReceiver(target, tpSysIdx) &&
            TryBindConstrainedSystemIndexRead(
                tpSysIdx,
                target,
                indexValue,
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var constrainedSysIdxRead
            ) {
            return constrainedSysIdxRead
        }
        // Issue #6388: try ordinary native indexers (e.g. `this[object]` via boxing) before falling back to
        // imported C# 15 extension indexers taking `System.Index`.
        if TryBindFallbackNativeOrExtensionIndexRead(
            target,
            indexValue,
            indexSyntax,
            targetLocation,
            capturedReceiverAddress,
            out var fallbackIndexRead
        ) {
            return fallbackIndexRead
        }
        Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
        return BoundErrorExpression(nil)
    }

    private func BindSystemIndexAssignment(
        variable VariableSymbol,
        target BoundExpression,
        targetType TypeSymbol,
        hasNarrowedTarget bool,
        indexSyntax ExpressionSyntax,
        indexValue BoundExpression,
        bindValue(TypeSymbol) -> BoundExpression,
        diagnosticLocation TextLocation,
        isReadOnlyReceiver bool,
        applyLengthEffects bool = true,
        precomputedCountedOffset BoundExpression? = nil,
        valueSyntax ExpressionSyntax? = nil,
        boundValueOverride BoundExpression? = nil,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        var target = target
        var hasNarrowedTarget = hasNarrowedTarget
        var liveWriteTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
        var useLiveWriteTarget = hasNarrowedTarget || !object.ReferenceEquals(liveWriteTarget, target)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let element TypeSymbol? = GetArraySliceElementType(targetType)
        if element != nil {
            let idx = precomputedCountedOffset ??
                BuildSystemIndexOffset(indexValue, BoundLenExpression(nil, target), statements)
            let assignment = if hasNarrowedTarget {
                BoundIndexAssignmentExpression.WithExpressionTarget(nil, target, idx, bindValue(element), element)
            } else {
                BoundIndexAssignmentExpression(nil, variable, idx, bindValue(element), element)
            }
            if statements.Count == 0 {
                return assignment
            }
            return BoundBlockExpression(nil, statements.ToImmutable(), assignment)
        }
        // ADR-0187 / issue #4350: a user `this[System.Index]` indexer
        // receives the Index value directly; a ref-returning getter with no
        // setter stores through the returned reference.
        let clrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            targetType,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if targetType is StructSymbol structIndexAssignTarget {
                    GetInheritedClrBaseType(structIndexAssignTarget)
                } else {
                    default(Type?)
                }
            )
        // ADR-0187 / issue #4350 / #6388: jointly resolve exact `this[System.Index]` across a
        // user type and its inherited CLR base/interfaces on writes as well as reads.
        if targetType is StructSymbol || targetType is InterfaceSymbol {
            if TryResolveConcreteExactIndexer(
                targetType,
                clrType,
                target,
                typeof(Index),
                out var exactWriteUser,
                out var exactWriteClr,
                out var userWriteIndexAmbiguous
            ) {
                if exactWriteUser is {} ewu {
                    let userIndexer = ewu.Indexer
                    let substitution = ewu.Sub
                    let parameterType = SubstituteIndexerType(userIndexer.Parameters[0].Type, substitution)
                    if userIndexer.SetterSymbol != nil {
                        if isReadOnlyReceiver {
                            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                            return BoundErrorExpression(nil)
                        }
                        let valueType = SubstituteIndexerType(
                            userIndexer.SetterSymbol!!.Parameters[^1].Type,
                            substitution
                        )
                        let convertedIndex = conversions.BindCallArgumentWithRefKind(
                            diagnosticLocation,
                            indexValue,
                            parameterType,
                            userIndexer.Parameters[0],
                            1
                        )
                        let value = bindValue(valueType)
                        if !CheckUserIndexerAccessibility(
                            userIndexer,
                            requireGetter: false,
                            requireSetter: true,
                            diagnosticLocation
                        ) {
                            return BoundErrorExpression(nil)
                        }
                        let capturedTarget = CaptureUserIndexerWriteReceiver(
                            liveWriteTarget,
                            statements,
                            alreadyCaptured: capturedReceiverAddress != nil
                        )
                        let capturedUserWriteTarget = ViewIndexerReceiver(capturedTarget, ewu.View, diagnosticLocation)
                        let indexRead = CaptureUserIndexerArgument(convertedIndex, statements)
                        let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                        let valLocal = LocalVariableSymbol(resultName, isReadOnly: true, valueType)
                        $scope.TryDeclareVariable(valLocal)
                        let valRead = BoundVariableExpression(nil, valLocal)
                        let call = BoundUserInstanceCallExpression(
                            nil,
                            capturedUserWriteTarget,
                            userIndexer.SetterSymbol!!,
                            TrailingIndexerDefaults(
                                userIndexer,
                                1,
                                substitution,
                                diagnosticLocation,
                                (_ int32) -> indexSyntax
                            )
                                .Insert(0, indexRead)
                                .Add(valRead)
                        )
                        statements.Add(BoundVariableDeclaration(nil, valLocal, value))
                        statements.Add(BoundExpressionStatement(nil, call))
                        return BoundBlockExpression(nil, statements.ToImmutable(), valRead)
                    }
                    if targetType is StructSymbol &&
                        userIndexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} refGetter {
                        let userWriteTarget = ViewIndexerReceiver(liveWriteTarget, ewu.View, diagnosticLocation)
                        if isReadOnlyReceiver {
                            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                            return BoundErrorExpression(nil)
                        }
                        let refElementType = SubstituteIndexerType(refGetter.Type, substitution)
                        let convertedIndex = conversions.BindCallArgumentWithRefKind(
                            diagnosticLocation,
                            indexValue,
                            parameterType,
                            userIndexer.Parameters[0],
                            1
                        )
                        if !CheckUserIndexerAccessibility(
                            userIndexer,
                            requireGetter: true,
                            requireSetter: false,
                            diagnosticLocation
                        ) {
                            return BoundErrorExpression(nil)
                        }
                        let refGetCall = BoundUserInstanceCallExpression(
                            nil,
                            userWriteTarget,
                            refGetter,
                            TrailingIndexerDefaults(
                                userIndexer,
                                1,
                                substitution,
                                diagnosticLocation,
                                (_ int32) -> indexSyntax
                            ).Insert(0, convertedIndex),
                            refElementType
                        )
                        ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refGetCall)
                        let value = bindValue(refElementType)
                        return BindRefReturnIndexerAssignment(
                            diagnosticLocation,
                            BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                            value
                        )
                    }
                    Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    return BoundErrorExpression(nil)
                }
                let ewc = exactWriteClr!!
                let clrExactProp = ewc.Property
                let exactClrArgs = BindClrIndexerArguments(
                    ewc.Symbol,
                    clrExactProp,
                    ImmutableArray.Create(indexValue),
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                let allowProtExact = IsFamilyAccessibleClrMember(clrExactProp.DeclaringType, target)
                let exactSetter = GetVisibleSetter(clrExactProp, fromDerivedType: allowProtExact)
                let exactValueType = ResolveIndexerElementType(ewc.Symbol, clrExactProp)
                if exactSetter == nil {
                    let exactGetter = GetVisibleGetter(clrExactProp, fromDerivedType: allowProtExact)
                    if exactGetter == nil || !exactGetter.ReturnType.IsByRef {
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                        if valueSyntax != nil {
                            let _ = BindExpression(valueSyntax)
                        }
                        return BoundErrorExpression(nil)
                    }
                    if isReadOnlyReceiver {
                        Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                        if valueSyntax != nil {
                            let _ = BindExpression(valueSyntax)
                        }
                        return BoundErrorExpression(nil)
                    }
                    if IsReadOnlyRefReturn(clrExactProp) {
                        Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                        return BoundErrorExpression(nil)
                    }
                    let refElementType = if exactValueType is ByRefTypeSymbol {
                        exactValueType
                    } else {
                        ByRefTypeSymbol.Get(exactValueType)
                    }
                    let pointeeType = if exactValueType is ByRefTypeSymbol byRef {
                        byRef.PointeeType
                    } else {
                        exactValueType
                    }
                    let capturedTarget = CaptureUserIndexerWriteReceiver(
                        liveWriteTarget,
                        statements,
                        alreadyCaptured: capturedReceiverAddress != nil
                    )
                    let clrExactRefTarget = ViewConcreteClrInterfaceReceiver(
                        capturedTarget,
                        ewc.Symbol,
                        diagnosticLocation
                    )
                    let refReadExpr = BoundClrIndexExpression(
                        nil,
                        clrExactRefTarget,
                        clrExactProp,
                        exactClrArgs,
                        refElementType
                    )
                    ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                    let refValue = bindValue(pointeeType)
                    return BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                }
                if isReadOnlyReceiver {
                    Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    return BoundErrorExpression(nil)
                }
                let clrExactWriteTarget = ViewConcreteClrInterfaceReceiver(
                    liveWriteTarget,
                    ewc.Symbol,
                    diagnosticLocation
                )
                return if useLiveWriteTarget || !object.ReferenceEquals(clrExactWriteTarget, liveWriteTarget) {
                    BoundClrIndexAssignmentExpression.WithExpressionTarget(
                        nil,
                        clrExactWriteTarget,
                        clrExactProp,
                        exactClrArgs,
                        bindValue(exactValueType),
                        exactValueType
                    )
                } else {
                    BoundClrIndexAssignmentExpression(
                        nil,
                        variable,
                        clrExactProp,
                        exactClrArgs,
                        bindValue(exactValueType),
                        exactValueType
                    )
                }
            }
            if userWriteIndexAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, "this[]")
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                return BoundErrorExpression(indexSyntax)
            }
        }
        if clrType != nil {
            var indexer PropertyInfo? = nil
            var arguments = ImmutableArray[BoundExpression].Empty
            var foundClrIndexer = false
            let allowProtectedConcreteWrite = IsFamilyAccessibleClrMember(clrType, target)
            if !(targetType is StructSymbol or InterfaceSymbol) &&
                TryFindIndexIndexer(
                    clrType,
                    out indexer,
                    out var indexWriteAmbiguous,
                    fromDerivedType: allowProtectedConcreteWrite,
                    receiverSymbol: targetType
                ) {
                arguments = BindClrIndexerArguments(
                    targetType,
                    indexer,
                    ImmutableArray.Create(indexValue),
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                foundClrIndexer = true
            } else if !(targetType is StructSymbol or InterfaceSymbol) && indexWriteAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, "this[]")
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                return BoundErrorExpression(indexSyntax)
            } else if !(targetType is TypeParameterSymbol) &&
                precomputedCountedOffset == nil &&
                TryBindFallbackNativeOrExtensionIndexWrite(
                    variable,
                    target,
                    targetType,
                    hasNarrowedTarget,
                    indexSyntax,
                    indexValue,
                    bindValue,
                    valueSyntax,
                    boundValueOverride,
                    diagnosticLocation,
                    isReadOnlyReceiver,
                    capturedReceiverAddress,
                    out var nativeClrIndexWrite,
                    allowExtensions: false
                ) {
                return nativeClrIndexWrite
            } else if !(targetType is StructSymbol or InterfaceSymbol) &&
                TryFindCountedIntIndexer(
                    clrType,
                    out var lengthMember,
                    out indexer,
                    out var countedWriteAmbiguous,
                    out var countedWriteAmbiguousName,
                    fromDerivedType: allowProtectedConcreteWrite,
                    receiverSymbol: targetType
                ) {
                foundClrIndexer = true
                var offsetExpr BoundExpression
                if precomputedCountedOffset != nil {
                    offsetExpr = if precomputedCountedOffset is BoundAddressOfExpression addrOffset {
                        addrOffset.Operand
                    } else {
                        precomputedCountedOffset
                    }
                } else {
                    if !ReflectionMetadataEmitter.IsValueTypeSymbol(targetType) {
                        let srcLocal = DeclareRangeTemp("src", targetType, target, statements)
                        target = BoundVariableExpression(nil, srcLocal)
                        hasNarrowedTarget = true
                        liveWriteTarget = target
                        useLiveWriteTarget = true
                    }
                    if !TryBuildCountedReceiverLength(
                        liveWriteTarget,
                        lengthMember,
                        diagnosticLocation,
                        indexSyntax,
                        out var lengthExpr,
                        applyLengthEffects
                    ) {
                        return BoundErrorExpression(nil)
                    }
                    offsetExpr = BuildSystemIndexOffset(indexValue, lengthExpr, statements, diagnosticLocation)
                }
                arguments = BindClrIndexerArguments(
                    targetType,
                    indexer,
                    ImmutableArray.Create(offsetExpr),
                    diagnosticLocation
                )
            } else if !(targetType is StructSymbol or InterfaceSymbol) && countedWriteAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(
                    indexSyntax.Location,
                    countedWriteAmbiguousName ?? "this[]"
                )
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                return BoundErrorExpression(indexSyntax)
            }
            if foundClrIndexer && indexer != nil {
                // Either indexer lookup succeeded, so the property is present here.
                let allowProt = IsFamilyAccessibleClrMember(indexer.DeclaringType, target)
                let visibleSetter = GetVisibleSetter(indexer, fromDerivedType: allowProt)
                let getter MethodInfo? = GetVisibleGetter(indexer, fromDerivedType: allowProt)
                var valueType = ResolveIndexerElementType(targetType, indexer)
                if visibleSetter != nil && isReadOnlyReceiver {
                    Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                    return BoundErrorExpression(indexValue.Syntax)
                }
                if visibleSetter == nil {
                    if getter == nil || !getter.ReturnType.IsByRef {
                        if GetVisibleSetter(indexer, fromDerivedType: true) != nil &&
                            CanReportProtectedClrInstanceAccess(indexer.DeclaringType, target) &&
                            !allowProt {
                            Diagnostics.ReportProtectedMemberInaccessible(
                                diagnosticLocation,
                                indexer.Name,
                                ClrTypeDisplayName(indexer.DeclaringType ?? clrType)
                            )
                        } else {
                            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                        }
                        if valueSyntax != nil {
                            let _ = BindExpression(valueSyntax)
                        }
                        return BoundErrorExpression(nil)
                    }
                    if IsReadOnlyRefReturn(indexer) {
                        Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                        return BoundErrorExpression(nil)
                    }
                    let refElementType = if valueType is ByRefTypeSymbol {
                        valueType
                    } else {
                        ByRefTypeSymbol.Get(valueType)
                    }
                    let pointeeType = if valueType is ByRefTypeSymbol byRef { byRef.PointeeType } else { valueType }
                    let capturedTarget = CaptureUserIndexerWriteReceiver(
                        liveWriteTarget,
                        statements,
                        alreadyCaptured: capturedReceiverAddress != nil || (useLiveWriteTarget && statements.Count > 0)
                    )
                    let refReadExpr = BoundClrIndexExpression(nil, capturedTarget, indexer, arguments, refElementType)
                    ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                    let refValue = bindValue(pointeeType)
                    return BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                }
                let assignment = if useLiveWriteTarget {
                    BoundClrIndexAssignmentExpression.WithExpressionTarget(
                        nil,
                        liveWriteTarget,
                        indexer,
                        arguments,
                        bindValue(valueType),
                        valueType
                    )
                } else {
                    BoundClrIndexAssignmentExpression(
                        nil,
                        variable,
                        indexer,
                        arguments,
                        bindValue(valueType),
                        valueType
                    )
                }
                if statements.Count == 0 {
                    return assignment
                }
                return BoundBlockExpression(nil, statements.ToImmutable(), assignment)
            }
        }
        // Issue #6388: try constrained type-parameter exact `this[Index]` and counted `Length`/`Count` + `this[int]`
        // shapes before falling back to `this[object]` or imported extension indexers.
        if targetType is TypeParameterSymbol tpSysIdxWrite &&
            HasProvenNonNullTypeParameterReceiver(target, tpSysIdxWrite) &&
            TryBindConstrainedSystemIndexWrite(
                tpSysIdxWrite,
                variable,
                target,
                targetType,
                hasNarrowedTarget,
                indexSyntax,
                indexValue,
                bindValue,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                precomputedCountedOffset,
                capturedReceiverAddress,
                out var constrainedSysIdxWrite
            ) {
            return constrainedSysIdxWrite
        }
        // Issue #6388: for pure source types (`clrType == nil`), probe applicable native indexers convertible from
        // `System.Index` (e.g. `this[object]`) BEFORE counted `Length`/`Count` + `this[int32]` shapes.
        if clrType == nil &&
            !(targetType is TypeParameterSymbol) &&
            precomputedCountedOffset == nil &&
            TryBindFallbackNativeOrExtensionIndexWrite(
                variable,
                target,
                targetType,
                hasNarrowedTarget,
                indexSyntax,
                indexValue,
                bindValue,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                out var nativeSourceIndexWrite,
                allowExtensions: false
            ) {
            return nativeSourceIndexWrite
        }
        // Issue #6388: unified source + inherited CLR counted `Length`/`Count` + `this[int32]` write resolution
        // for concrete source classes, structs, and interfaces (covering both split shapes, optional trailing
        // parameters, ancestry hiding, and GS0160 ambiguity on unrelated interfaces/equal optional overloads).
        if targetType is StructSymbol or InterfaceSymbol {
            let srcWriteUserList = List[TypeSymbol]{targetType}
            let srcWriteClrList = CollectConcreteSourceClrAncestors(targetType, clrType)
            if TryResolveConstrainedCountProperty(
                srcWriteUserList,
                srcWriteClrList,
                target,
                out var srcWriteUserCount,
                out var srcWriteClrCount,
                out var srcWriteCountAmbiguous,
                out var srcWriteCountAmbiguousName
            ) &&
                (srcWriteUserCount != nil || srcWriteClrCount != nil) {
                if TryResolveConstrainedIndexerByParamType(
                    srcWriteUserList,
                    srcWriteClrList,
                    target,
                    typeof(int32),
                    out var srcWriteIntUser,
                    out var srcWriteIntClr,
                    out var srcWriteIntAmbiguous
                ) {
                    var offsetExpr BoundExpression
                    if precomputedCountedOffset != nil {
                        offsetExpr = if precomputedCountedOffset is BoundAddressOfExpression addrOffset {
                            addrOffset.Operand
                        } else {
                            precomputedCountedOffset
                        }
                    } else {
                        if !ReflectionMetadataEmitter.IsValueTypeSymbol(targetType) && capturedReceiverAddress == nil {
                            let srcLocal = DeclareRangeTemp("src", targetType, target, statements)
                            target = BoundVariableExpression(nil, srcLocal)
                            hasNarrowedTarget = true
                            liveWriteTarget = target
                            useLiveWriteTarget = true
                        }
                        var lengthExpr BoundExpression
                        if srcWriteUserCount != nil {
                            lengthExpr = BoundUserInstanceCallExpression(
                                nil,
                                ViewIndexerReceiver(liveWriteTarget, srcWriteUserCount.Owner, diagnosticLocation),
                                srcWriteUserCount.Property.GetterSymbol!!,
                                ImmutableArray[BoundExpression].Empty,
                                TypeSymbol.Int32
                            )
                            if applyLengthEffects {
                                ApplySubExpressionNarrowingEffects(indexSyntax, lengthExpr)
                            }
                        } else {
                            if !TryBuildCountedReceiverLength(
                                ViewConcreteClrInterfaceReceiver(
                                    liveWriteTarget,
                                    srcWriteClrCount!!.Symbol,
                                    diagnosticLocation
                                ),
                                srcWriteClrCount!!.Member,
                                diagnosticLocation,
                                indexSyntax,
                                out var clrWriteLengthExpr,
                                applyLengthEffects
                            ) {
                                return BoundErrorExpression(nil)
                            }
                            lengthExpr = clrWriteLengthExpr
                        }
                        offsetExpr = BuildSystemIndexOffset(indexValue, lengthExpr, statements, diagnosticLocation)
                    }
                    if srcWriteIntUser is {} swiu {
                        let srcWriteIdx = swiu.Indexer
                        let offsetLocal = DeclareRangeTemp("offset", TypeSymbol.Int32, offsetExpr, statements)
                        let userTarget = ViewIndexerReceiver(liveWriteTarget, swiu.View, diagnosticLocation)
                        let intParameterType = SubstituteIndexerType(srcWriteIdx.Parameters[0].Type, swiu.Sub)
                        let convertedOffset = conversions.BindCallArgumentWithRefKind(
                            diagnosticLocation,
                            BoundVariableExpression(nil, offsetLocal),
                            intParameterType,
                            srcWriteIdx.Parameters[0],
                            1
                        )
                        if srcWriteIdx.SetterSymbol != nil {
                            if isReadOnlyReceiver {
                                Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                                return BoundErrorExpression(nil)
                            }
                            let intValueType = SubstituteIndexerType(
                                srcWriteIdx.SetterSymbol!!.Parameters[^1].Type,
                                swiu.Sub
                            )
                            let value = bindValue(intValueType)
                            if !CheckUserIndexerAccessibility(
                                srcWriteIdx,
                                requireGetter: false,
                                requireSetter: true,
                                diagnosticLocation
                            ) {
                                return BoundErrorExpression(nil)
                            }
                            let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                            let result = LocalVariableSymbol(resultName, isReadOnly: true, intValueType)
                            $scope.TryDeclareVariable(result)
                            let resultRead = BoundVariableExpression(nil, result)
                            let call = BoundUserInstanceCallExpression(
                                nil,
                                userTarget,
                                srcWriteIdx.SetterSymbol!!,
                                TrailingIndexerDefaults(
                                    srcWriteIdx,
                                    1,
                                    swiu.Sub,
                                    diagnosticLocation,
                                    (_ int32) -> indexSyntax
                                )
                                    .Insert(0, convertedOffset)
                                    .Add(resultRead)
                            )
                            statements.Add(BoundVariableDeclaration(nil, result, value))
                            statements.Add(BoundExpressionStatement(nil, call))
                            return BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
                        }
                        if targetType is StructSymbol &&
                            srcWriteIdx.GetterSymbol is {ReturnRefKind: RefKind.Ref} refIntGetter {
                            if isReadOnlyReceiver {
                                Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                                return BoundErrorExpression(nil)
                            }
                            let refElementType = SubstituteIndexerType(refIntGetter.Type, swiu.Sub)
                            if !CheckUserIndexerAccessibility(
                                srcWriteIdx,
                                requireGetter: true,
                                requireSetter: false,
                                diagnosticLocation
                            ) {
                                return BoundErrorExpression(nil)
                            }
                            let refGetCall = BoundUserInstanceCallExpression(
                                nil,
                                userTarget,
                                refIntGetter,
                                TrailingIndexerDefaults(
                                    srcWriteIdx,
                                    1,
                                    swiu.Sub,
                                    diagnosticLocation,
                                    (_ int32) -> indexSyntax
                                ).Insert(0, convertedOffset),
                                refElementType
                            )
                            ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refGetCall)
                            let value = bindValue(refElementType)
                            return BindRefReturnIndexerAssignment(
                                diagnosticLocation,
                                BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                                value,
                                statements
                            )
                        }
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                        return BoundErrorExpression(nil)
                    }
                    let swic = srcWriteIntClr!!
                    let clrIntProp = swic.Property
                    let clrIntArgs = BindClrIndexerArguments(
                        swic.Symbol,
                        clrIntProp,
                        ImmutableArray.Create[BoundExpression](offsetExpr),
                        diagnosticLocation
                    )
                    let allowProtWrite = IsFamilyAccessibleClrMember(clrIntProp.DeclaringType, target)
                    let clrSetter = GetVisibleSetter(clrIntProp, fromDerivedType: allowProtWrite)
                    let clrValueType = ResolveIndexerElementType(swic.Symbol, clrIntProp)
                    if clrSetter == nil {
                        let clrGetter = GetVisibleGetter(clrIntProp, fromDerivedType: allowProtWrite)
                        if clrGetter == nil || !clrGetter.ReturnType.IsByRef {
                            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                            if valueSyntax != nil {
                                let _ = BindExpression(valueSyntax)
                            }
                            return BoundErrorExpression(nil)
                        }
                        if isReadOnlyReceiver {
                            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                            if valueSyntax != nil {
                                let _ = BindExpression(valueSyntax)
                            }
                            return BoundErrorExpression(nil)
                        }
                        if IsReadOnlyRefReturn(clrIntProp) {
                            Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                            return BoundErrorExpression(nil)
                        }
                        let refElementType = if clrValueType is ByRefTypeSymbol {
                            clrValueType
                        } else {
                            ByRefTypeSymbol.Get(clrValueType)
                        }
                        let pointeeType = if clrValueType is ByRefTypeSymbol byRef {
                            byRef.PointeeType
                        } else {
                            clrValueType
                        }
                        let capturedTarget = CaptureUserIndexerWriteReceiver(
                            liveWriteTarget,
                            statements,
                            alreadyCaptured: capturedReceiverAddress != nil ||
                                (useLiveWriteTarget && statements.Count > 0)
                        )
                        let clrCountedRefTarget = ViewConcreteClrInterfaceReceiver(
                            capturedTarget,
                            swic.Symbol,
                            diagnosticLocation
                        )
                        let refReadExpr = BoundClrIndexExpression(
                            nil,
                            clrCountedRefTarget,
                            clrIntProp,
                            clrIntArgs,
                            refElementType
                        )
                        ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                        let refValue = bindValue(pointeeType)
                        return BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                    }
                    if isReadOnlyReceiver {
                        Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                        if valueSyntax != nil {
                            let _ = BindExpression(valueSyntax)
                        }
                        return BoundErrorExpression(nil)
                    }
                    let clrCountedWriteTarget = ViewConcreteClrInterfaceReceiver(
                        liveWriteTarget,
                        swic.Symbol,
                        diagnosticLocation
                    )
                    let clrAssign = if useLiveWriteTarget ||
                        !object.ReferenceEquals(clrCountedWriteTarget, liveWriteTarget) {
                        BoundClrIndexAssignmentExpression.WithExpressionTarget(
                            nil,
                            clrCountedWriteTarget,
                            clrIntProp,
                            clrIntArgs,
                            bindValue(clrValueType),
                            clrValueType
                        )
                    } else {
                        BoundClrIndexAssignmentExpression(
                            nil,
                            variable,
                            clrIntProp,
                            clrIntArgs,
                            bindValue(clrValueType),
                            clrValueType
                        )
                    }
                    if statements.Count == 0 {
                        return clrAssign
                    }
                    return BoundBlockExpression(nil, statements.ToImmutable(), clrAssign)
                }
                if srcWriteIntAmbiguous {
                    Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, "this[]")
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    return BoundErrorExpression(indexSyntax)
                }
            } else if srcWriteCountAmbiguous {
                let hasCompanionWriteInt = TryResolveConstrainedIndexerByParamType(
                    srcWriteUserList,
                    srcWriteClrList,
                    target,
                    typeof(int32),
                    out _,
                    out _,
                    out var companionWriteIntAmb
                ) ||
                    companionWriteIntAmb
                if hasCompanionWriteInt {
                    Diagnostics.ReportAmbiguousOverloadResolution(
                        indexSyntax.Location,
                        srcWriteCountAmbiguousName ?? "this[]"
                    )
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    return BoundErrorExpression(indexSyntax)
                }
            }
        }
        // Issue #6388: try ordinary native indexers (e.g. `this[object]` via boxing) before falling back to
        // imported C# 15 extension indexers taking `System.Index`.
        if TryBindFallbackNativeOrExtensionIndexWrite(
            variable,
            target,
            targetType,
            hasNarrowedTarget,
            indexSyntax,
            indexValue,
            bindValue,
            valueSyntax,
            boundValueOverride,
            diagnosticLocation,
            isReadOnlyReceiver,
            capturedReceiverAddress,
            out var fallbackIndexWrite
        ) {
            return fallbackIndexWrite
        }
        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
        return BoundErrorExpression(nil)
    }

    /// Resolves an ordinary native user/CLR indexer (such as `this[object]` via boxing) before falling back
    /// to imported C# 15 extension indexers for `System.Index` / `System.Range` reads, preserving native
    /// precedence, ambiguity, and accessor diagnostics (#6388).
    private func TryBindFallbackNativeOrExtensionIndexRead(
        target BoundExpression,
        indexValue BoundExpression,
        indexSyntax SyntaxNode?,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?,
        allowExtensions bool = true
    ) bool {
        result = nil
        let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
        let singleIndexSyntax = indexSyntax as ExpressionSyntax
        let idxArgs = ImmutableArray.Create(indexValue)
        let nativeTarget = if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(target.Type) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) {
            BoundDereferenceExpression(nil, capturedReceiverAddress)
        } else {
            target
        }
        var deferredUserNoApplicable = false
        var clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneFound
        if target.Type is TypeParameterSymbol tpIndexTarget &&
            HasProvenNonNullTypeParameterReceiver(target, tpIndexTarget) &&
            TryBindConstrainedTypeParameterIndexerRead(
                tpIndexTarget,
                target,
                nativeTarget,
                indexValue,
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var constrainedFallbackRead,
                out clrIndexerOutcome,
                deferUserNoApplicable: true,
                out deferredUserNoApplicable
            ) {
            result = constrainedFallbackRead
            return true
        }
        let clrAnnotIdx Type? = if target.Type.HasNullabilityAnnotation {
            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                target.Type,
                $scope.References,
                allowSymbolicErasure: true
            )
        } else {
            default(Type?)
        }
        if clrAnnotIdx != nil {
            let outcome = this.memberLookup.TryResolveClrIndexer(
                target.Type,
                clrAnnotIdx,
                idxArgs,
                out var idxPropAnnot,
                out var resolvedIdxArgsAnnot
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexLocation,
                    target,
                    clrAnnotIdx,
                    1,
                    maxLevel: idxPropAnnot!!.DeclaringType
                ) {
                    result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                    return true
                }
                if ClrMemberVisibility.GetVisibleGetter(
                    idxPropAnnot!!,
                    CanAccessInternalsOf(idxPropAnnot!!.DeclaringType)
                ) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                    return true
                }
                let elemTypeAnnot = MemberLookup.GetClrPropertyTypeSymbol(target.Type, idxPropAnnot!!)
                let convertedIdxArgsAnnot = BindClrIndexerArguments(
                    target.Type,
                    idxPropAnnot!!,
                    resolvedIdxArgsAnnot,
                    indexLocation,
                    singleIndexSyntax: singleIndexSyntax
                )
                result = ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, nativeTarget, idxPropAnnot!!, convertedIdxArgsAnnot, elemTypeAnnot)
                )
                return true
            }
            clrIndexerOutcome = outcome
        }
        let concreteClrTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol structConcreteTarget {
                    GetInheritedClrBaseType(structConcreteTarget)
                } else {
                    default(Type?)
                }
            )
        let concreteClrAncestors = if target.Type is StructSymbol or InterfaceSymbol {
            CollectConcreteSourceClrAncestors(target.Type, concreteClrTarget)
        } else {
            default(List[(Symbol TypeSymbol, RuntimeType Type)]?)
        }
        let usedConcreteJointRead = concreteClrAncestors != nil && concreteClrAncestors.Count > 0
        if usedConcreteJointRead &&
            TryBindJointNativeSingleArgIndexerRead(
                tpIndexTarget: nil,
                List[TypeSymbol]{target.Type},
                concreteClrAncestors!!,
                target,
                nativeTarget,
                indexValue,
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var concreteJointRead,
                out clrIndexerOutcome,
                deferUserNoApplicable: true,
                out deferredUserNoApplicable
            ) {
            result = concreteJointRead
            return true
        }
        if !usedConcreteJointRead && (target.Type is StructSymbol or InterfaceSymbol) {
            if TryResolveUserIndexer(
                target.Type,
                argumentCount: 1,
                () -> idxArgs,
                indexLocation,
                out var readIndexer,
                out var readSubstitution,
                out var readArguments,
                out var readReported,
                out var readView,
                deferNoApplicableDiagnostic: true,
                out var readNoApplicable
            ) {
                let resolvedReadArguments = if readArguments.IsDefault { idxArgs } else { readArguments }
                // Issue #6388: `TryResolveUserIndexer`'s single-candidate fast path returns a sole arity-matching
                // indexer (such as `this[string]`) without checking argument applicability; if `Index`/`Range`
                // cannot convert to it, allow an applicable imported extension indexer to bind instead.
                if readArguments.IsDefault && readIndexer.Parameters.Length >= 1 {
                    let soleParam = readIndexer.Parameters[0]
                    let soleParamType = SubstituteIndexerType(soleParam.Type, readSubstitution)
                    if !IsSingleUserIndexerArgumentApplicable(resolvedReadArguments[0], soleParam, soleParamType) {
                        if !allowExtensions {
                            return false
                        }
                        if TryBindImportedExtensionIndexerRead(
                            target,
                            ImmutableArray.Create(indexLocation),
                            idxArgs,
                            targetLocation,
                            out var extReadFallback,
                            out _,
                            capturedReceiverAddress
                        ) {
                            result = extReadFallback
                            return true
                        }
                    }
                }
                var effectiveTarget = nativeTarget
                if binderCtx.TryGetNarrowedAccessPath(effectiveTarget, out var targetPath, out _) &&
                    !targetPath.HasMembers &&
                    !targetPath.Root.Type.IsStatedNullable &&
                    FindDeclaredIndexer(
                        targetPath.Root.Type,
                        readIndexer,
                        MemberOperation.Read,
                        effectiveTarget.Type,
                        readSubstitution
                    ) is {} declaredIndexer {
                    effectiveTarget = DeclaredReceiver(targetPath.Root, effectiveTarget.Syntax)
                    readIndexer = declaredIndexer.Indexer
                    readSubstitution = declaredIndexer.Substitution
                    readView = declaredIndexer.View ?? effectiveTarget.Type
                }
                result = BindUserIndexerRead(
                    ViewIndexerReceiver(effectiveTarget, readView, targetLocation),
                    readIndexer,
                    readSubstitution,
                    (i int32, parameterType TypeSymbol) -> {
                        let parameter = readIndexer!!.Parameters[i]
                        return if parameter.IsVariadic {
                            PackUserIndexerArguments(indexSyntax, resolvedReadArguments, i, parameter, parameterType)
                        } else {
                            conversions.BindCallArgumentWithRefKind(
                                indexLocation,
                                resolvedReadArguments[i],
                                parameterType,
                                parameter,
                                i + 1
                            )
                        }
                    },
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: effectiveTarget.Type,
                    indexSyntaxAt: (_ int32) -> (indexSyntax as ExpressionSyntax) ??
                        (indexValue.Syntax as ExpressionSyntax)
                )
                return true
            }
            if readReported {
                result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                return true
            }
            if readNoApplicable {
                deferredUserNoApplicable = true
            }
        }
        let clrTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol structTarget {
                    GetInheritedClrBaseType(structTarget)
                } else {
                    default(Type?)
                }
            )
        if !usedConcreteJointRead &&
            (
                target.Type is ImportedTypeSymbol ||
                    target.Type is StructSymbol ||
                    ConversionMetadataHelpers.IsHandleBackedType(target.Type)
            ) &&
            clrTarget != nil {
            let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrTarget, target)
            let outcome = this.memberLookup.TryResolveClrIndexer(
                target.Type,
                clrTarget,
                idxArgs,
                out var idxProp,
                out var resolvedIdxArgs,
                fromDerivedType: allowProtectedIndexer
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexLocation,
                    target,
                    clrTarget,
                    1,
                    maxLevel: idxProp!!.DeclaringType
                ) {
                    result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                    return true
                }
                if GetVisibleGetter(idxProp!!, fromDerivedType: allowProtectedIndexer) == nil {
                    if GetVisibleGetter(idxProp!!, fromDerivedType: true) != nil &&
                        CanReportProtectedClrInstanceAccess(idxProp!!.DeclaringType, target) &&
                        !allowProtectedIndexer {
                        Diagnostics.ReportProtectedMemberInaccessible(
                            targetLocation,
                            idxProp!!.Name,
                            ClrTypeDisplayName(idxProp!!.DeclaringType ?? clrTarget)
                        )
                    } else {
                        Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    }
                    result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                    return true
                }
                let elementType = ResolveIndexerElementType(target.Type, idxProp!!)
                let convertedIdxArgs = BindClrIndexerArguments(
                    target.Type,
                    idxProp!!,
                    resolvedIdxArgs,
                    indexLocation,
                    singleIndexSyntax: singleIndexSyntax
                )
                result = ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, nativeTarget, idxProp!!, convertedIdxArgs, elementType)
                )
                return true
            }
            if !allowProtectedIndexer &&
                outcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                this.memberLookup.TryResolveClrIndexer(
                    target.Type,
                    clrTarget,
                    idxArgs,
                    out var protIdxProp,
                    out _,
                    fromDerivedType: true
                ) == ClrIndexerResolutionOutcome.Resolved &&
                protIdxProp != nil &&
                GetVisibleGetter(protIdxProp, fromDerivedType: true) != nil &&
                GetVisibleGetter(protIdxProp) == nil &&
                CanReportProtectedClrInstanceAccess(protIdxProp.DeclaringType, target) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    targetLocation,
                    protIdxProp.Name,
                    ClrTypeDisplayName(protIdxProp.DeclaringType ?? clrTarget)
                )
                result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                return true
            }
            clrIndexerOutcome = outcome
        }
        let fallbackReadReflectionClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        )
        if clrIndexerOutcome == ClrIndexerResolutionOutcome.Ambiguous ||
            clrIndexerOutcome == ClrIndexerResolutionOutcome.MissingAssemblyReference {
            let _ = ReportClrIndexerResolutionFailure(clrIndexerOutcome, indexLocation, fallbackReadReflectionClr, 1)
            result = BoundErrorExpression.WithFailedOperands(target, indexValue)
            return true
        }
        if !allowExtensions {
            return false
        }
        if TryReportMissingApplicableInstanceIndexer(indexLocation, target, fallbackReadReflectionClr, 1) {
            result = BoundErrorExpression.WithFailedOperands(target, indexValue)
            return true
        }
        if TryBindImportedExtensionIndexerRead(
            target,
            ImmutableArray.Create(indexLocation),
            idxArgs,
            targetLocation,
            out var extRead,
            out _,
            capturedReceiverAddress
        ) {
            result = extRead
            return true
        }
        if deferredUserNoApplicable {
            Diagnostics.ReportNoApplicableOverload(indexLocation, "this[]")
            result = BoundErrorExpression.WithFailedOperands(target, indexValue)
            return true
        }
        return false
    }

    /// Resolves an ordinary native user/CLR indexer write (such as `this[object]` via boxing) before falling
    /// back to imported C# 15 extension indexers for `System.Index` assignments, preserving native precedence,
    /// ambiguity, and accessor diagnostics (#6388).
    private func TryBindFallbackNativeOrExtensionIndexWrite(
        variable VariableSymbol,
        target BoundExpression,
        targetType TypeSymbol,
        hasNarrowedTarget bool,
        indexSyntax ExpressionSyntax,
        indexValue BoundExpression,
        bindValue(TypeSymbol) -> BoundExpression,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        diagnosticLocation TextLocation,
        isReadOnlyReceiver bool,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?,
        allowExtensions bool = true
    ) bool {
        result = nil
        let idxArgs = ImmutableArray.Create(indexValue)
        let hasLiveValueReceiver = capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(targetType) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress)
        let liveWriteTarget = if hasLiveValueReceiver {
            cast[BoundExpression](BoundDereferenceExpression(nil, capturedReceiverAddress!!))
        } else {
            target
        }
        let useLiveExpressionTarget = hasNarrowedTarget || hasLiveValueReceiver
        var deferredUserNoApplicable = false
        var clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneFound
        // Issue #6388: support constrained type-parameter receivers (CLR or user class/interface constraint) before extension fallback.
        if targetType is TypeParameterSymbol tpIndexTarget &&
            HasProvenNonNullTypeParameterReceiver(target, tpIndexTarget) &&
            TryBindConstrainedTypeParameterIndexerWrite(
                tpIndexTarget,
                variable,
                target,
                liveWriteTarget,
                useLiveExpressionTarget,
                targetType,
                indexSyntax,
                indexValue,
                bindValue,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                applyNarrowingToArgs: true,
                out var constrainedFallbackWrite,
                out clrIndexerOutcome,
                deferUserNoApplicable: true,
                out deferredUserNoApplicable
            ) {
            result = constrainedFallbackWrite
            return true
        }
        let concreteWriteClrTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            targetType,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if targetType is StructSymbol structConcreteWriteTarget {
                    GetInheritedClrBaseType(structConcreteWriteTarget)
                } else {
                    default(Type?)
                }
            )
        let concreteWriteClrAncestors = if targetType is StructSymbol or InterfaceSymbol {
            CollectConcreteSourceClrAncestors(targetType, concreteWriteClrTarget)
        } else {
            default(List[(Symbol TypeSymbol, RuntimeType Type)]?)
        }
        let usedConcreteJointWrite = concreteWriteClrAncestors != nil && concreteWriteClrAncestors.Count > 0
        if usedConcreteJointWrite &&
            TryBindJointNativeSingleArgIndexerWrite(
                tpIndexTarget: nil,
                List[TypeSymbol]{targetType},
                concreteWriteClrAncestors!!,
                variable,
                target,
                liveWriteTarget,
                useLiveExpressionTarget,
                targetType,
                indexSyntax,
                indexValue,
                bindValue,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                applyNarrowingToArgs: true,
                out var concreteJointWrite,
                out clrIndexerOutcome,
                deferUserNoApplicable: true,
                out deferredUserNoApplicable
            ) {
            result = concreteJointWrite
            return true
        }
        if !usedConcreteJointWrite && (targetType is StructSymbol or InterfaceSymbol) {
            if TryResolveUserIndexer(
                targetType,
                argumentCount: 1,
                () -> idxArgs,
                indexSyntax.Location,
                out var selectedIndexer,
                out var writeSubstitution,
                out var writeArguments,
                out var writeReported,
                out var writeView,
                deferNoApplicableDiagnostic: true,
                out var writeNoApplicable
            ) {
                let resolvedWriteArguments = if writeArguments.IsDefault { idxArgs } else { writeArguments }
                // Issue #6388: `TryResolveUserIndexer`'s single-candidate fast path returns a sole arity-matching
                // indexer (such as `this[string]`) without checking argument applicability; if `Index`/`Range`
                // cannot convert to it, allow an applicable imported extension indexer to bind instead.
                if writeArguments.IsDefault && selectedIndexer.Parameters.Length >= 1 {
                    let soleWriteParam = selectedIndexer.Parameters[0]
                    let soleWriteParamType = SubstituteIndexerType(soleWriteParam.Type, writeSubstitution)
                    if !IsSingleUserIndexerArgumentApplicable(
                        resolvedWriteArguments[0],
                        soleWriteParam,
                        soleWriteParamType
                    ) {
                        if !allowExtensions {
                            return false
                        }
                        if TryBindImportedExtensionIndexerWrite(
                            target,
                            ImmutableArray.Create(indexSyntax.Location),
                            idxArgs,
                            valueSyntax,
                            boundValueOverride,
                            diagnosticLocation,
                            isReadOnlyReceiver,
                            capturedReceiverAddress,
                            out var extWriteFallback,
                            out _
                        ) {
                            result = extWriteFallback
                            return true
                        }
                    }
                }
                let userIndexer = selectedIndexer
                let effectiveTarget = ViewIndexerReceiver(liveWriteTarget, writeView, diagnosticLocation)
                let parameterType = SubstituteIndexerType(userIndexer.Parameters[0].Type, writeSubstitution)
                if userIndexer.SetterSymbol != nil {
                    if isReadOnlyReceiver {
                        Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                        result = BoundErrorExpression(indexSyntax)
                        return true
                    }
                    let elementType = SubstituteIndexerType(
                        userIndexer.SetterSymbol!!.Parameters[^1].Type,
                        writeSubstitution
                    )
                    let convertedIndex = conversions.BindCallArgumentWithRefKind(
                        indexSyntax.Location,
                        resolvedWriteArguments[0],
                        parameterType,
                        userIndexer.Parameters[0],
                        1
                    )
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedIndex)
                    let value = bindValue(elementType)
                    if !CheckUserIndexerAccessibility(
                        userIndexer,
                        requireGetter: false,
                        requireSetter: true,
                        diagnosticLocation
                    ) {
                        result = BoundErrorExpression(nil)
                        return true
                    }
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let capturedTarget = CaptureUserIndexerWriteReceiver(
                        effectiveTarget,
                        statements,
                        alreadyCaptured: capturedReceiverAddress != nil
                    )
                    let indexRead = CaptureUserIndexerArgument(convertedIndex, statements)
                    let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                    let valLocal = LocalVariableSymbol(resultName, isReadOnly: true, elementType)
                    $scope.TryDeclareVariable(valLocal)
                    let valRead = BoundVariableExpression(nil, valLocal)
                    let call = BoundUserInstanceCallExpression(
                        nil,
                        capturedTarget,
                        userIndexer.SetterSymbol!!,
                        TrailingIndexerDefaults(
                            userIndexer,
                            1,
                            writeSubstitution,
                            diagnosticLocation,
                            (_ int32) -> indexSyntax
                        )
                            .Insert(0, indexRead)
                            .Add(valRead)
                    )
                    statements.Add(BoundVariableDeclaration(nil, valLocal, value))
                    statements.Add(BoundExpressionStatement(nil, call))
                    result = BoundBlockExpression(nil, statements.ToImmutable(), valRead)
                    return true
                }
                if targetType is StructSymbol &&
                    userIndexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} refIndexerGetter {
                    if isReadOnlyReceiver {
                        Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                        result = BoundErrorExpression(indexSyntax)
                        return true
                    }
                    let refElementType = SubstituteIndexerType(refIndexerGetter.Type, writeSubstitution)
                    let convertedIndex = conversions.BindCallArgumentWithRefKind(
                        indexSyntax.Location,
                        resolvedWriteArguments[0],
                        parameterType,
                        userIndexer.Parameters[0],
                        1
                    )
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedIndex)
                    if !CheckUserIndexerAccessibility(
                        userIndexer,
                        requireGetter: true,
                        requireSetter: false,
                        diagnosticLocation
                    ) {
                        result = BoundErrorExpression(nil)
                        return true
                    }
                    let refGetCall = BoundUserInstanceCallExpression(
                        nil,
                        effectiveTarget,
                        refIndexerGetter,
                        TrailingIndexerDefaults(
                            userIndexer,
                            1,
                            writeSubstitution,
                            diagnosticLocation,
                            (_ int32) -> indexSyntax
                        ).Insert(0, convertedIndex),
                        refElementType
                    )
                    ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refGetCall)
                    let refValue = bindValue(refElementType)
                    result = BindRefReturnIndexerAssignment(
                        diagnosticLocation,
                        BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                        refValue
                    )
                    return true
                }
                Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                result = BoundErrorExpression(nil)
                return true
            }
            if writeReported {
                result = BoundErrorExpression(nil)
                return true
            }
            if writeNoApplicable {
                deferredUserNoApplicable = true
            }
        }
        let clrWriteTarget Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            targetType,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if targetType is StructSymbol structWriteTarget {
                    GetInheritedClrBaseType(structWriteTarget)
                } else {
                    default(Type?)
                }
            )
        if !usedConcreteJointWrite &&
            !(targetType is TypeParameterSymbol) &&
            (
                targetType is ImportedTypeSymbol ||
                    targetType is StructSymbol ||
                    targetType.HasNullabilityAnnotation ||
                    ConversionMetadataHelpers.IsHandleBackedType(targetType)
            ) &&
            clrWriteTarget is Type clrTarget {
            let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrTarget, target)
            let outcome = this.memberLookup.TryResolveClrIndexer(
                targetType,
                clrTarget,
                idxArgs,
                out var idxProp,
                out var resolvedIdxArgs,
                fromDerivedType: allowProtectedIndexer
            )
            if outcome == ClrIndexerResolutionOutcome.Resolved {
                if TryReportMissingApplicableInstanceIndexer(
                    indexSyntax.Location,
                    target,
                    clrTarget,
                    1,
                    maxLevel: idxProp!!.DeclaringType
                ) {
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    result = BoundErrorExpression(nil)
                    return true
                }
                let convertedIdxArgs = BindClrIndexerArguments(
                    targetType,
                    idxProp!!,
                    resolvedIdxArgs,
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                for convertedArg in convertedIdxArgs {
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedArg)
                }
                if GetVisibleSetter(idxProp!!, fromDerivedType: allowProtectedIndexer) == nil {
                    let refGetter MethodInfo? = GetVisibleGetter(idxProp!!, fromDerivedType: allowProtectedIndexer)
                    if refGetter != nil && refGetter.ReturnType.IsByRef {
                        if IsReadOnlyRefReturn(idxProp!!) {
                            Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                            result = BoundErrorExpression(nil)
                            return true
                        }
                        let resolvedElementType = if targetType is ImportedTypeSymbol importedRefReturn {
                            MapErasedIndexerElementType(importedRefReturn, idxProp!!)
                        } else {
                            ResolveIndexerElementType(targetType, idxProp!!)
                        }
                        let pointeeType = if resolvedElementType is ByRefTypeSymbol byRef {
                            byRef.PointeeType
                        } else {
                            (
                                if ClrNullability.GetReturnTypeSymbol(refGetter) is ByRefTypeSymbol readByRef {
                                    readByRef.PointeeType
                                } else {
                                    TypeSymbol.Error
                                }
                            )
                        }
                        let refElementType = if resolvedElementType is ByRefTypeSymbol {
                            resolvedElementType
                        } else {
                            ByRefTypeSymbol.Get(pointeeType)
                        }
                        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                        let capturedTarget = CaptureUserIndexerWriteReceiver(
                            liveWriteTarget,
                            statements,
                            alreadyCaptured: capturedReceiverAddress != nil
                        )
                        let refReadExpr = BoundClrIndexExpression(
                            nil,
                            capturedTarget,
                            idxProp!!,
                            convertedIdxArgs,
                            refElementType
                        )
                        ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                        let refValue = bindValue(pointeeType)
                        result = BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                        return true
                    }
                    if !allowProtectedIndexer &&
                        CanReportProtectedClrInstanceAccess(idxProp!!.DeclaringType, target) &&
                        (
                            GetVisibleSetter(idxProp!!, fromDerivedType: true) != nil ||
                                (
                                    GetVisibleGetter(idxProp!!, fromDerivedType: true) is {
                                        ReturnType: {IsByRef: true}
                                    } &&
                                        !IsReadOnlyRefReturn(idxProp!!)
                                )
                        ) {
                        Diagnostics.ReportProtectedMemberInaccessible(
                            diagnosticLocation,
                            idxProp!!.Name,
                            ClrTypeDisplayName(idxProp!!.DeclaringType ?? clrTarget)
                        )
                        let _ = bindValue(ResolveIndexerElementType(targetType, idxProp!!))
                    } else {
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    }
                    result = BoundErrorExpression(nil)
                    return true
                }
                if isReadOnlyReceiver {
                    Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                    result = BoundErrorExpression(indexSyntax)
                    return true
                }
                let valueType = ResolveIndexerElementType(targetType, idxProp!!)
                let boundValue = bindValue(valueType)
                result = if useLiveExpressionTarget {
                    BoundClrIndexAssignmentExpression.WithExpressionTarget(
                        nil,
                        liveWriteTarget,
                        idxProp!!,
                        convertedIdxArgs,
                        boundValue,
                        valueType
                    )
                } else {
                    BoundClrIndexAssignmentExpression(nil, variable, idxProp!!, convertedIdxArgs, boundValue, valueType)
                }
                return true
            }
            if !allowProtectedIndexer &&
                outcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                this.memberLookup.TryResolveClrIndexer(
                    targetType,
                    clrTarget,
                    idxArgs,
                    out var protWriteIdxProp,
                    out _,
                    fromDerivedType: true
                ) == ClrIndexerResolutionOutcome.Resolved &&
                protWriteIdxProp != nil &&
                CanReportProtectedClrInstanceAccess(protWriteIdxProp.DeclaringType, target) &&
                (
                    (
                        GetVisibleSetter(protWriteIdxProp, fromDerivedType: true) != nil &&
                            GetVisibleSetter(protWriteIdxProp) == nil
                    ) ||
                        (
                            GetVisibleGetter(protWriteIdxProp, fromDerivedType: true) is {
                                ReturnType: {IsByRef: true}
                            } &&
                                GetVisibleGetter(protWriteIdxProp) == nil &&
                                !IsReadOnlyRefReturn(protWriteIdxProp)
                        )
                ) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    diagnosticLocation,
                    protWriteIdxProp.Name,
                    ClrTypeDisplayName(protWriteIdxProp.DeclaringType ?? clrTarget)
                )
                let _ = bindValue(ResolveIndexerElementType(targetType, protWriteIdxProp))
                result = BoundErrorExpression(nil)
                return true
            }
            clrIndexerOutcome = outcome
        }
        let fallbackWriteReflectionClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            targetType,
            $scope.References,
            allowSymbolicErasure: true
        )
        if clrIndexerOutcome == ClrIndexerResolutionOutcome.Ambiguous ||
            clrIndexerOutcome == ClrIndexerResolutionOutcome.MissingAssemblyReference {
            let _ = ReportClrIndexerResolutionFailure(
                clrIndexerOutcome,
                indexSyntax.Location,
                fallbackWriteReflectionClr,
                1
            )
            result = BoundErrorExpression(nil)
            return true
        }
        if !allowExtensions {
            return false
        }
        if TryReportMissingApplicableInstanceIndexer(indexSyntax.Location, target, fallbackWriteReflectionClr, 1) {
            if valueSyntax != nil {
                let _ = BindExpression(valueSyntax)
            }
            result = BoundErrorExpression(nil)
            return true
        }
        if TryBindImportedExtensionIndexerWrite(
            target,
            ImmutableArray.Create(indexSyntax.Location),
            idxArgs,
            valueSyntax,
            boundValueOverride,
            diagnosticLocation,
            isReadOnlyReceiver,
            capturedReceiverAddress,
            out var extIndexWrite,
            out _
        ) {
            result = extIndexWrite
            return true
        }
        if deferredUserNoApplicable {
            Diagnostics.ReportNoApplicableOverload(indexSyntax.Location, "this[]")
            if valueSyntax != nil {
                let _ = BindExpression(valueSyntax)
            }
            result = BoundErrorExpression(nil)
            return true
        }
        return false
    }

    /// Captures an indexer write receiver BEFORE evaluating index arguments and RHS value:
    /// - reference types snapshot the reference so RHS reassignment of the receiver variable does not
    ///   redirect the setter call;
    /// - unconstrained/interface-constrained generic type-parameter lvalues capture a runtime
    ///   reference-vs-value target (snapshot for classes, live address for structs);
    /// - known value types remain live storage so mutating setters persist (#6388).
    private func CaptureUserIndexerWriteReceiver(
        receiver BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        alreadyCaptured bool
    ) BoundExpression {
        if alreadyCaptured {
            return receiver
        }
        if Binder.IsReferenceTypeForConstraint(receiver.Type) {
            let recvLocal = DeclareRangeTemp("idxRecv", receiver.Type, receiver, statements)
            return BoundVariableExpression(nil, recvLocal)
        }
        // Readonly references (`in T`, `ref readonly` locals, readonly fields/ref-returns): make a
        // defensive copy so constrained reads/slices on mutable structs cannot mutate caller storage,
        // while ordinary `let`/`var` struct locals keep live storage matching G# receiver semantics (#6388).
        if IsReadOnlyIndexerReceiverStorage(receiver, forReceiverCall: true) {
            let copyLocal = DeclareRangeTemp("idxRoCopy", receiver.Type, receiver, statements)
            return BoundVariableExpression(nil, copyLocal)
        }
        if receiver.Type is TypeParameterSymbol tp && !tp.HasValueTypeConstraint && IsLvalue(receiver) {
            if receiver is BoundVariableExpression ||
                (receiver is BoundDereferenceExpression{Operand: BoundVariableExpression}) {
                return CaptureSavedStorageReceiver(receiver, statements)
            }
            let refAddr = BoundAddressOfExpression(receiver.Syntax, receiver, unmanaged: false, isReadOnly: false)
            let refLocalName = "<idxRecvRef${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
            let refLocal = LocalVariableSymbol(refLocalName, isReadOnly: true, refAddr.Type)
            $scope.TryDeclareVariable(refLocal)
            statements.Add(BoundVariableDeclaration(nil, refLocal, refAddr))
            let genericTarget = CaptureSavedStorageReceiver(
                BoundDereferenceExpression(nil, BoundVariableExpression(nil, refLocal)),
                statements
            )
            if genericTarget is BoundDereferenceExpression{Operand: {} condAddr} {
                let genRefLocalName = "<idxRecvGen${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                let genRefLocal = LocalVariableSymbol(genRefLocalName, isReadOnly: true, condAddr.Type)
                $scope.TryDeclareVariable(genRefLocal)
                statements.Add(BoundVariableDeclaration(nil, genRefLocal, condAddr))
                return BoundDereferenceExpression(nil, BoundVariableExpression(nil, genRefLocal))
            }
            return BoundDereferenceExpression(nil, BoundVariableExpression(nil, refLocal))
        }
        // Known value-type non-variable lvalues (e.g. `items[Next()]`): capture the storage address
        // once before evaluating index/bounds/RHS so receiver side effects run once on live storage (#6388).
        if IsLvalue(receiver) &&
            !(receiver is BoundVariableExpression) &&
            !(receiver is BoundDereferenceExpression{Operand: BoundVariableExpression}) {
            let refAddr = BoundAddressOfExpression(receiver.Syntax, receiver, unmanaged: false, isReadOnly: false)
            let refLocalName = "<idxRecvAddr${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
            let refLocal = LocalVariableSymbol(refLocalName, isReadOnly: true, refAddr.Type)
            $scope.TryDeclareVariable(refLocal)
            statements.Add(BoundVariableDeclaration(nil, refLocal, refAddr))
            return BoundDereferenceExpression(nil, BoundVariableExpression(nil, refLocal))
        }
        return receiver
    }

    private func IsReadOnlyIndexerReceiverStorage(receiver BoundExpression, forReceiverCall bool = false) bool {
        if receiver is BoundFieldAccessExpression field {
            if !IsReadOnlyFieldAssignmentAllowed(
                field.Field,
                field.StructType,
                ReceiverExpressionIsThis(field.Receiver)
            ) {
                return true
            }
            return field.Receiver is {} owner &&
                !Binder.IsReferenceTypeForConstraint(owner.Type) &&
                IsReadOnlyIndexerReceiverStorage(owner, forReceiverCall)
        }
        return if forReceiverCall {
            RefCapabilities.IsReadOnlyCallReceiverStorage(receiver)
        } else {
            !IsByValueParameter(receiver) && RefCapabilities.IsReadOnlyStorage(receiver)
        }
    }

    // A by-value parameter has a readonly name, but its own storage.
    // A simple indexed write changes that storage, so a compound write must change it too.
    private func IsByValueParameter(receiver BoundExpression) bool ->
    receiver is BoundVariableExpression variable &&
        variable.NarrowedType == nil &&
        variable.Variable is ParameterSymbol{RefKind: RefKind.None}

    /// Captures a counted-index receiver BEFORE evaluating index expressions or RHS values:
    /// snapshots reference receivers, uses runtime reference/value capture for unconstrained/interface
    /// generic lvalues, and spills non-lvalue rvalues once while keeping known value-type lvalues live (#6388).
    private func CaptureCountedReceiver(
        receiver BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        alreadyCaptured bool
    ) BoundExpression {
        let captured = CaptureUserIndexerWriteReceiver(receiver, statements, alreadyCaptured)
        if object.ReferenceEquals(captured, receiver) && !alreadyCaptured && !IsLvalue(receiver) {
            let srcLocal = DeclareRangeTemp("idxSrc", receiver.Type, receiver, statements)
            return BoundVariableExpression(nil, srcLocal)
        }
        return captured
    }

    /// Re-targets bare `default` and interpolated strings targeting `FormattableString`/`IFormattable`
    /// on single-candidate user indexer fast paths where multi-overload argument rebinding is bypassed.
    /// Checks `arg.Syntax` (not outer `indexSyntax`) so already-captured compound-assignment temps are reused (#6388).
    private func RebindSingleUserIndexerArgument(
        arg BoundExpression,
        indexSyntax ExpressionSyntax?,
        parameterType TypeSymbol
    ) BoundExpression {
        if arg is BoundDefaultExpression &&
            arg.Type == TypeSymbol.Error &&
            arg.Syntax is DefaultExpressionSyntax{TypeClause: nil} bareDefaultSyntax {
            return BoundDefaultExpression(bareDefaultSyntax, parameterType)
        }
        if arg.Syntax is InterpolatedStringExpressionSyntax interpSyntax &&
            IsFormattableStringTargetType(parameterType) {
            return BindInterpolatedStringAsFormattable(interpSyntax, parameterType)
        }
        return arg
    }

    /// Walks all direct and transitive (`TypeParameterBound`) constraints on a type parameter using a
    /// cycle-safe visited set and collects every reachable user (`StructSymbol`/`InterfaceSymbol`) and
    /// imported CLR constraint (walking base interfaces ONLY for interface constraints, never flattening
    /// a class constraint's implemented interfaces into visible members) in deterministic order (#6388).
    private func CollectConstrainedIndexerConstraints(
        tp TypeParameterSymbol,
        userConstraints List[TypeSymbol],
        clrConstraints List[(Symbol TypeSymbol, RuntimeType Type)]
    ) {
        let visited = HashSet[TypeParameterSymbol]()
        let seenUser = HashSet[TypeSymbol]()
        let seenClr = HashSet[TypeSymbol]()
        let AddClrConstraint = func(sym TypeSymbol, clrType Type) {
            if seenClr.Add(sym) {
                clrConstraints.Add((sym, clrType))
            }
        }
        let AddUserInterface = func(iface InterfaceSymbol) {
            if seenUser.Add(iface) {
                userConstraints.Add(iface)
            }
            let receiverSub = LevelSubstitution(iface, outer: nil)
            for baseIface in iface.SelfAndAllBaseInterfaces() {
                let biSub = if object.ReferenceEquals(baseIface, iface) {
                    receiverSub
                } else {
                    MergeSubstitutions(receiverSub, LevelSubstitution(baseIface, receiverSub))
                }
                for baseClr in baseIface.BaseClrInterfaces {
                    let effective = if biSub != nil { SubstituteIndexerType(baseClr, biSub) } else { baseClr }
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        effective,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is {} baseClrType {
                        AddClrConstraint(effective, baseClrType)
                    }
                }
            }
        }
        var current TypeParameterSymbol? = tp
        while current != nil && visited.Add(current) {
            let cur = current
            if cur.InterfaceConstraint is {} iface {
                AddUserInterface(iface)
            }
            if cur.ClrInterfaceConstraint is {} clrIface &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    clrIface,
                    $scope.References,
                    allowSymbolicErasure: true
                ) is {} clrIfaceType {
                AddClrConstraint(clrIface, clrIfaceType)
            }
            if cur.ClassConstraint is {} rawClass {
                let unwrappedClass = rawClass.UnwrapAnyNullability()
                if unwrappedClass is StructSymbol userClass {
                    if seenUser.Add(userClass) {
                        userConstraints.Add(userClass)
                    }
                    if GetInheritedClrBaseType(userClass) is {} inheritedClr {
                        AddClrConstraint(userClass, inheritedClr)
                    }
                } else if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    unwrappedClass,
                    $scope.References,
                    allowSymbolicErasure: true
                ) is {} clrClassType {
                    AddClrConstraint(unwrappedClass, clrClassType)
                }
            }
            current = cur.TypeParameterBound
        }
    }

    private func HasConstrainedIndexerConstraint(tp TypeParameterSymbol) bool {
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tp, userConstraints, clrConstraints)
        return userConstraints.Count > 0 || clrConstraints.Count > 0
    }

    /// Constructed-type declaration/interface ancestry check between two source types (`derived`
    /// strictly inherits or implements `baseType`) using `Binder.SameConstraintType` so distinct
    /// generic instantiations like `IDerived[string]` and `IBase[object]` remain ambiguous (#6388).
    private func UserTypeIsMoreDerived(derived TypeSymbol, baseType TypeSymbol) bool {
        if Binder.SameConstraintType(derived, baseType) {
            return false
        }
        if derived is StructSymbol derivedStruct {
            let derivedSub = LevelSubstitution(derivedStruct, outer: nil)
            if baseType is StructSymbol {
                var isFirst = true
                for level in derivedStruct.GetHierarchy() {
                    if isFirst {
                        isFirst = false
                        continue
                    }
                    let effectiveLevel = if derivedSub != nil {
                        SubstituteIndexerType(level, derivedSub)
                    } else {
                        cast[TypeSymbol](level)
                    }
                    if Binder.SameConstraintType(effectiveLevel, baseType) {
                        return true
                    }
                }
                return false
            }
            if baseType is InterfaceSymbol {
                for level in derivedStruct.GetHierarchy() {
                    let levelSub = MergeSubstitutions(derivedSub, LevelSubstitution(level, derivedSub))
                    for iface in level.Interfaces {
                        let effectiveIface = if levelSub != nil {
                            SubstituteIndexerType(iface, levelSub) as InterfaceSymbol ?? iface
                        } else {
                            iface
                        }
                        for bi in effectiveIface.SelfAndAllBaseInterfaces() {
                            if Binder.SameConstraintType(bi, baseType) {
                                return true
                            }
                        }
                    }
                }
                return false
            }
        } else if derived is InterfaceSymbol derivedIface && baseType is InterfaceSymbol {
            for bi in derivedIface.SelfAndAllBaseInterfaces() {
                if !Binder.SameConstraintType(bi, derivedIface) && Binder.SameConstraintType(bi, baseType) {
                    return true
                }
            }
        }
        return false
    }

    private func ViewConcreteClrInterfaceReceiver(
        receiver BoundExpression,
        clrSymbol TypeSymbol,
        location TextLocation
    ) BoundExpression -> if receiver.Type is InterfaceSymbol {
        ViewIndexerReceiver(receiver, clrSymbol, location)
    } else {
        receiver
    }

    /// Returns `true` when a source class/interface `userOwner` inherits from or implements `clrDeclaringType`
    /// (and, when provided, the constructed symbolic `clrDeclaringOwnerSymbol`), so a member declared on
    /// `userOwner` hides only its own inherited CLR instantiation while distinct generic instantiations such as
    /// `IIdx[A]` vs `IIdx[B]` remain ambiguous (#6388).
    private func UserConstraintHidesClrMember(
        userOwner TypeSymbol,
        clrDeclaringType Type?,
        clrDeclaringOwnerSymbol TypeSymbol? = nil
    ) bool {
        if clrDeclaringType == nil {
            return false
        }
        let MatchesClrTarget = func(candidateClrSym TypeSymbol) bool {
            if clrDeclaringOwnerSymbol != nil {
                return ClrSymbolicTypeInheritsOrEquals(candidateClrSym, clrDeclaringOwnerSymbol)
            }
            return MemberLookupHandleQueries.GetReflectionTypeOrNull(
                candidateClrSym,
                $scope.References,
                allowSymbolicErasure: true
            ) is {} ic &&
                (
                    ClrTypeUtilities.AreSame(ic, clrDeclaringType) ||
                        MemberLookup.IsMoreDerivedClrType(ic, clrDeclaringType)
                )
        }
        if userOwner is StructSymbol userStruct {
            let userSub = LevelSubstitution(userStruct, outer: nil)
            if TypeMemberModel.GetNearestImportedBase(userStruct) is {} importedBase {
                let effectiveBase = if userSub != nil {
                    SubstituteIndexerType(importedBase, userSub)
                } else {
                    cast[TypeSymbol](importedBase)
                }
                if MatchesClrTarget(effectiveBase) {
                    return true
                }
            } else if clrDeclaringOwnerSymbol == nil &&
                GetInheritedClrBaseType(userStruct) is {} inheritedClr &&
                (
                    ClrTypeUtilities.AreSame(inheritedClr, clrDeclaringType) ||
                        MemberLookup.IsMoreDerivedClrType(inheritedClr, clrDeclaringType)
                ) {
                return true
            }
            if clrDeclaringType.IsInterface {
                for level in userStruct.GetHierarchy() {
                    let levelSub = MergeSubstitutions(userSub, LevelSubstitution(level, userSub))
                    for implClr in level.ImplementedClrInterfaces {
                        let effectiveImpl = if levelSub != nil {
                            SubstituteIndexerType(implClr, levelSub)
                        } else {
                            implClr
                        }
                        if MatchesClrTarget(effectiveImpl) {
                            return true
                        }
                    }
                    for iface in level.Interfaces {
                        let effectiveIface = if levelSub != nil {
                            SubstituteIndexerType(iface, levelSub) as InterfaceSymbol ?? iface
                        } else {
                            iface
                        }
                        let ifaceSub = LevelSubstitution(effectiveIface, outer: nil)
                        for bi in effectiveIface.SelfAndAllBaseInterfaces() {
                            let biSub = if object.ReferenceEquals(bi, effectiveIface) {
                                ifaceSub
                            } else {
                                MergeSubstitutions(ifaceSub, LevelSubstitution(bi, ifaceSub))
                            }
                            for baseClr in bi.BaseClrInterfaces {
                                let effectiveBaseClr = if biSub != nil {
                                    SubstituteIndexerType(baseClr, biSub)
                                } else {
                                    baseClr
                                }
                                if MatchesClrTarget(effectiveBaseClr) {
                                    return true
                                }
                            }
                        }
                    }
                }
            }
        } else if userOwner is InterfaceSymbol userIface && clrDeclaringType.IsInterface {
            let receiverSub = LevelSubstitution(userIface, outer: nil)
            for bi in userIface.SelfAndAllBaseInterfaces() {
                let biSub = if object.ReferenceEquals(bi, userIface) {
                    receiverSub
                } else {
                    MergeSubstitutions(receiverSub, LevelSubstitution(bi, receiverSub))
                }
                for baseClr in bi.BaseClrInterfaces {
                    let effectiveBaseClr = if biSub != nil { SubstituteIndexerType(baseClr, biSub) } else { baseClr }
                    if MatchesClrTarget(effectiveBaseClr) {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func CollectConcreteSourceClrAncestors(receiverType TypeSymbol, clrType Type?) List[
        (Symbol TypeSymbol, RuntimeType Type)
    ] {
        let clrList = List[(Symbol TypeSymbol, RuntimeType Type)]()
        if clrType != nil {
            clrList.Add((receiverType, clrType))
        }
        if receiverType is InterfaceSymbol receiverIface {
            let receiverSub = LevelSubstitution(receiverIface, outer: nil)
            for bi in receiverIface.SelfAndAllBaseInterfaces() {
                let biSub = if object.ReferenceEquals(bi, receiverIface) {
                    receiverSub
                } else {
                    MergeSubstitutions(receiverSub, LevelSubstitution(bi, receiverSub))
                }
                for baseClr in bi.BaseClrInterfaces {
                    let effective = if biSub != nil { SubstituteIndexerType(baseClr, biSub) } else { baseClr }
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        effective,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is {} effectiveClr {
                        clrList.Add((effective, effectiveClr))
                    }
                }
            }
        }
        return clrList
    }

    private func ClrIndexerAcceptsSingleArg(indexParams []ParameterInfo) bool {
        if indexParams.Length == 0 {
            return false
        }
        for var i = 1; i < indexParams.Length; i++ {
            if !indexParams[i].IsOptional &&
                !(i == indexParams.Length - 1 && ClrOverloadResolution.IsParamsArrayParameter(indexParams[i])) {
                return false
            }
        }
        return true
    }

    private func SingleArgUserIndexerArityRank(indexer PropertySymbol) int32 {
        let len = indexer.Parameters.Length
        let usesExpandedParams = len > 1 && indexer.Parameters[len - 1].IsVariadic
        return if !usesExpandedParams { len } else if len == 2 { 100000 } else { 100002 }
    }

    private func SingleArgClrIndexerArityRank(property PropertyInfo) int32 {
        let indexParams = property.GetIndexParameters()
        let len = indexParams.Length
        let usesExpandedParams = len > 1 && ClrOverloadResolution.IsParamsArrayParameter(indexParams[len - 1])
        return if !usesExpandedParams { len } else if len == 2 { 100000 } else { 100002 }
    }

    private func UserIndexerSignatureMatchesClrIndexer(
        userProp PropertySymbol,
        userSub Dictionary[TypeParameterSymbol, TypeSymbol]?,
        clrReceiver TypeSymbol,
        clrProp PropertyInfo
    ) bool {
        let clrParams = clrProp.GetIndexParameters()
        if userProp.Parameters.Length != clrParams.Length {
            return false
        }
        for var i = 0; i < clrParams.Length; i++ {
            if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                userProp.Parameters[i].RefKind,
                RefCapabilities.GetParameterRefKind(clrParams[i])
            ) {
                return false
            }
            let userParamType = SubstituteIndexerType(userProp.Parameters[i].Type, userSub)
            var clrParamType = MemberLookup.GetIndexerParameterTypeSymbol(clrReceiver, clrProp, i)
            if clrParamType is ByRefTypeSymbol byRefClr && clrParams[i].ParameterType.IsByRef {
                clrParamType = byRefClr.PointeeType
            }
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(userParamType, clrParamType) {
                return false
            }
        }
        return true
    }

    /// Filters CLR member candidates by deduplicating metadata slots (preserving distinct constructed
    /// symbolic declaring owners such as `IIdx[A]` vs `IIdx[B]`) and hiding only along actual constructed
    /// declaration ancestry or a hiding source owner (#6388).
    private func FilterRemainingConstrainedClrMembers(
        clrCandidates List[(Symbol TypeSymbol, Member MemberInfo)],
        remainingUserOwners List[TypeSymbol],
        remainingUserIndexers List[(Property PropertySymbol, Sub Dictionary[TypeParameterSymbol, TypeSymbol]?)]? = nil
    ) List[(Symbol TypeSymbol, Member MemberInfo)] {
        let distinct = List[(Symbol TypeSymbol, Member MemberInfo, DeclaringOwner TypeSymbol)]()
        for candidate in clrCandidates {
            let candOwner = ResolveClrCandidateDeclaringOwner(candidate.Symbol, candidate.Member)
            var seen = false
            for existing in distinct {
                if object.ReferenceEquals(existing.Member.Module, candidate.Member.Module) &&
                    existing.Member.MetadataToken == candidate.Member.MetadataToken &&
                    ClrTypeUtilities.AreSame(existing.Member.DeclaringType, candidate.Member.DeclaringType) &&
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(existing.DeclaringOwner, candOwner) {
                    seen = true
                    break
                }
            }
            if !seen {
                distinct.Add((candidate.Symbol, candidate.Member, candOwner))
            }
        }
        let remaining = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for candidate in distinct {
            var hidden = false
            let candDecl = candidate.Member.DeclaringType
            if candDecl != nil {
                for var u = 0; u < remainingUserOwners.Count; u++ {
                    if UserConstraintHidesClrMember(remainingUserOwners[u], candDecl, candidate.DeclaringOwner) &&
                        (
                            remainingUserIndexers == nil ||
                                !(candidate.Member is PropertyInfo candProp) ||
                                UserIndexerSignatureMatchesClrIndexer(
                                    remainingUserIndexers[u].Property,
                                    remainingUserIndexers[u].Sub,
                                    candidate.Symbol,
                                    candProp
                                )
                        ) {
                        hidden = true
                        break
                    }
                }
                if !hidden {
                    for other in distinct {
                        let otherDecl = other.Member.DeclaringType
                        if otherDecl != nil &&
                            MemberLookup.IsMoreDerivedClrType(otherDecl, candDecl) &&
                            ClrSymbolicTypeStrictlyInherits(other.DeclaringOwner, candidate.DeclaringOwner) &&
                            SameClrIndexerRefKind(other.Symbol, other.Member, candidate.Symbol, candidate.Member) {
                            hidden = true
                            break
                        }
                    }
                }
            }
            if !hidden {
                remaining.Add((candidate.Symbol, candidate.Member))
            }
        }
        return remaining
    }

    /// Jointly resolves a single-argument-callable indexer taking `expectedParamClrType` (`Index`, `Range`, or `int32`)
    /// across ALL source and CLR types/constraints WITHOUT filtering by getter/setter availability, hiding only along
    /// true declaration ancestry with matching full substituted signature, preferring exact arity over optional-trailing
    /// parameters and by-value over `in` on related owners while reporting ambiguity on ties (#6388).
    private func TryResolveConstrainedIndexerByParamType(
        userConstraints List[TypeSymbol],
        clrConstraints List[(Symbol TypeSymbol, RuntimeType Type)],
        target BoundExpression?,
        expectedParamClrType Type,
        out userWinner(
            Constraint TypeSymbol,
            Owner TypeSymbol,
            Indexer PropertySymbol,
            Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
            View TypeSymbol?
        )?,
        out clrWinner(Symbol TypeSymbol, Property PropertyInfo)?,
        out ambiguous bool
    ) bool {
        userWinner = nil
        clrWinner = nil
        ambiguous = false
        let expectedParamSymbol = TypeSymbol.FromClrTypeWithoutNullability(
            expectedParamClrType,
            NullabilityFreeReason.TypeStructure
        )
        let userCandidates = List[
            (
                Constraint TypeSymbol,
                Owner TypeSymbol,
                Indexer PropertySymbol,
                Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                View TypeSymbol?
            )
        ]()
        let AddUserCandidate = func(
            constraint TypeSymbol,
            owner TypeSymbol,
            prop PropertySymbol,
            sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
            view TypeSymbol?
        ) {
            for existing in userCandidates {
                if object.ReferenceEquals(existing.Indexer, prop) && Binder.SameConstraintType(existing.Owner, owner) {
                    return
                }
            }
            userCandidates.Add((constraint, owner, prop, sub, view))
        }
        for userConstraint in userConstraints {
            if userConstraint is StructSymbol userStruct {
                for cand in GetVisibleUserIndexers(userStruct) {
                    if cand.Indexer.Parameters.Length < 1 {
                        continue
                    }
                    let rk = cand.Indexer.Parameters[0].RefKind
                    if rk != RefKind.None && !RefCapabilities.IsReadOnlyParameterKind(rk) {
                        continue
                    }
                    if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        SubstituteIndexerType(cand.Indexer.Parameters[0].Type, cand.Substitution),
                        expectedParamSymbol
                    ) {
                        continue
                    }
                    let rawOwner TypeSymbol = cand.View ?? cand.Indexer.ContainingType ?? userStruct
                    let owner TypeSymbol = if cand.View == nil &&
                        rawOwner is StructSymbol ownerStruct &&
                        object.ReferenceEquals(ownerStruct, userStruct.Definition ?? userStruct) {
                        cast[TypeSymbol](userStruct)
                    } else if cand.View == nil && cand.Substitution != nil {
                        SubstituteIndexerType(rawOwner, cand.Substitution)
                    } else {
                        rawOwner
                    }
                    AddUserCandidate(userStruct, owner, cand.Indexer, cand.Substitution, cand.View)
                }
            } else if userConstraint is InterfaceSymbol userIface {
                let receiverSub = LevelSubstitution(userIface, outer: nil)
                for bi in userIface.SelfAndAllBaseInterfaces() {
                    let isSelf = object.ReferenceEquals(bi, userIface)
                    let sub = if isSelf {
                        receiverSub
                    } else {
                        MergeSubstitutions(receiverSub, LevelSubstitution(bi, receiverSub))
                    }
                    let view TypeSymbol? = if !isSelf && LevelSubstitution(bi, outer: nil) != nil {
                        if receiverSub != nil {
                            SubstituteIndexerType(bi, receiverSub)
                        } else {
                            bi
                        }
                    } else {
                        bi
                    }
                    let props = (bi.Definition ?? bi).Properties
                    for p in props {
                        if !p.IsIndexer || p.IsStatic || p.HasExplicitInterfaceClause || p.Parameters.Length < 1 {
                            continue
                        }
                        let rk = p.Parameters[0].RefKind
                        if rk != RefKind.None && !RefCapabilities.IsReadOnlyParameterKind(rk) {
                            continue
                        }
                        if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                            SubstituteIndexerType(p.Parameters[0].Type, sub),
                            expectedParamSymbol
                        ) {
                            continue
                        }
                        AddUserCandidate(userIface, bi, p, sub, view)
                    }
                }
            }
        }
        // Apply full-signature ancestry hiding BEFORE filtering for single-argument applicability so a
        // derived declaration with required trailing parameters (`this[Index, int]`) still hides a base
        // declaration with optional/params trailing parameters (`this[Index, int = 0]`) (#6388).
        let unhiddenUsers = List[
            (
                Constraint TypeSymbol,
                Owner TypeSymbol,
                Indexer PropertySymbol,
                Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                View TypeSymbol?
            )
        ]()
        let unhiddenUserOwners = List[TypeSymbol]()
        let unhiddenUserIndexers = List[(Property PropertySymbol, Sub Dictionary[TypeParameterSymbol, TypeSymbol]?)]()
        for cand in userCandidates {
            var hidden = false
            for other in userCandidates {
                if UserTypeIsMoreDerived(other.Owner, cand.Owner) &&
                    SameSubstitutedIndexerSignature(
                        VisibleUserIndexer(other.Indexer, other.Sub, other.View),
                        cand.Indexer,
                        cand.Sub
                    ) {
                    hidden = true
                    break
                }
            }
            if !hidden {
                unhiddenUsers.Add(cand)
                unhiddenUserOwners.Add(cand.Owner)
                unhiddenUserIndexers.Add((cand.Indexer, cand.Sub))
            }
        }
        let clrCandidates = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for clrEntry in clrConstraints {
            let allowProt = target != nil && IsFamilyAccessibleClrMember(clrEntry.RuntimeType, target)
            for candidateType in EnumerateNativeShapeTypes(clrEntry.RuntimeType) {
                let flags = ClrMemberVisibility.Widen(
                    BindingFlags.Public | BindingFlags.Instance,
                    allowProt || CanAccessInternalsOf(candidateType)
                )
                for property in candidateType.GetProperties(flags) {
                    let indexParams = property.GetIndexParameters()
                    if indexParams.Length >= 1 &&
                        ConversionClassifier
                            .GetPlainValueClrParameterType(indexParams[0])
                            .IsSameAs(expectedParamClrType) &&
                        (
                            GetVisibleGetter(property, fromDerivedType: allowProt) != nil ||
                                GetVisibleSetter(property, fromDerivedType: allowProt) != nil
                        ) {
                        clrCandidates.Add((clrEntry.Symbol, property))
                    }
                }
            }
        }
        let unhiddenClrs = FilterRemainingConstrainedClrMembers(clrCandidates, unhiddenUserOwners, unhiddenUserIndexers)
        let remainingUsers = List[
            (
                Constraint TypeSymbol,
                Owner TypeSymbol,
                Indexer PropertySymbol,
                Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                View TypeSymbol?
            )
        ]()
        for u in unhiddenUsers {
            if AcceptsIndexArgumentCount(u.Indexer, 1) {
                remainingUsers.Add(u)
            }
        }
        let survivingClrs = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for c in unhiddenClrs {
            if c.Member is PropertyInfo cp && ClrIndexerAcceptsSingleArg(cp.GetIndexParameters()) {
                survivingClrs.Add(c)
            }
        }
        // Prefer non-expanded over expanded `params`, fewer omitted defaults in normal form, and more parameters in expanded form (#6388).
        var bestArityRank = int32.MaxValue
        for u in remainingUsers {
            let rank = SingleArgUserIndexerArityRank(u.Indexer)
            if rank < bestArityRank {
                bestArityRank = rank
            }
        }
        for c in survivingClrs {
            if c.Member is PropertyInfo cp {
                let rank = SingleArgClrIndexerArityRank(cp)
                if rank < bestArityRank {
                    bestArityRank = rank
                }
            }
        }
        let arityUsers = List[
            (
                Constraint TypeSymbol,
                Owner TypeSymbol,
                Indexer PropertySymbol,
                Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                View TypeSymbol?
            )
        ]()
        for u in remainingUsers {
            if SingleArgUserIndexerArityRank(u.Indexer) == bestArityRank {
                arityUsers.Add(u)
            }
        }
        let arityClrs = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for c in survivingClrs {
            if c.Member is PropertyInfo cp && SingleArgClrIndexerArityRank(cp) == bestArityRank {
                arityClrs.Add(c)
            }
        }
        // Prefer by-value over `in` when two surviving candidates come from the same or
        // inheritance-related declaring owners, while keeping unrelated interfaces ambiguous (#6388).
        let finalUsers = List[
            (
                Constraint TypeSymbol,
                Owner TypeSymbol,
                Indexer PropertySymbol,
                Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                View TypeSymbol?
            )
        ]()
        for cand in arityUsers {
            var beatenByRelatedByValue = false
            if RefCapabilities.IsReadOnlyParameterKind(cand.Indexer.Parameters[0].RefKind) {
                for other in arityUsers {
                    if other.Indexer.Parameters[0].RefKind == RefKind.None &&
                        (
                            Binder.SameConstraintType(other.Owner, cand.Owner) ||
                                UserTypeIsMoreDerived(other.Owner, cand.Owner) ||
                                UserTypeIsMoreDerived(cand.Owner, other.Owner)
                        ) {
                        beatenByRelatedByValue = true
                        break
                    }
                }
                if !beatenByRelatedByValue {
                    for clrOther in arityClrs {
                        if clrOther.Member is PropertyInfo otherProp &&
                            otherProp.DeclaringType is {} otherDecl &&
                            otherProp.GetIndexParameters() is {Length: >= 1} otherParams &&
                            !ConversionClassifier.IsImplicitInClrParameter(otherParams[0]) &&
                            UserConstraintHidesClrMember(
                                cand.Owner,
                                otherDecl,
                                ResolveClrCandidateDeclaringOwner(clrOther.Symbol, clrOther.Member)
                            ) {
                            beatenByRelatedByValue = true
                            break
                        }
                    }
                }
            }
            if !beatenByRelatedByValue {
                finalUsers.Add(cand)
            }
        }
        let finalClrs = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for cand in CollapseSameTypeByValueOverIn(arityClrs) {
            var beatenByRelatedUserByValue = false
            if cand.Member is PropertyInfo candProp &&
                candProp.DeclaringType is {} candDecl &&
                candProp.GetIndexParameters() is {Length: >= 1} candParams &&
                ConversionClassifier.IsImplicitInClrParameter(candParams[0]) {
                let candOwner = ResolveClrCandidateDeclaringOwner(cand.Symbol, cand.Member)
                for u in arityUsers {
                    if u.Indexer.Parameters[0].RefKind == RefKind.None &&
                        UserConstraintHidesClrMember(u.Owner, candDecl, candOwner) {
                        beatenByRelatedUserByValue = true
                        break
                    }
                }
            }
            if !beatenByRelatedUserByValue {
                finalClrs.Add(cand)
            }
        }
        let total = finalUsers.Count + finalClrs.Count
        if total == 1 {
            if finalUsers.Count == 1 {
                userWinner = finalUsers[0]
            } else {
                clrWinner = (finalClrs[0].Symbol, cast[PropertyInfo](finalClrs[0].Member))
            }
            return true
        }
        if total > 1 {
            ambiguous = true
        }
        return false
    }

    /// Jointly resolves an accessible `int32 Length` (preferred) or `int32 Count` property across ALL source
    /// and CLR constraints, respecting source-class hiding over CLR bases (e.g. `ShortList`), checking source
    /// getter accessibility, and reporting ambiguity on unrelated inherited slots (#6388).
    private func TryResolveConstrainedCountProperty(
        userConstraints List[TypeSymbol],
        clrConstraints List[(Symbol TypeSymbol, RuntimeType Type)],
        target BoundExpression,
        out userCount(Property PropertySymbol, Owner TypeSymbol)?,
        out clrCount(Symbol TypeSymbol, Member MemberInfo)?,
        out ambiguous bool,
        out ambiguousName string?
    ) bool {
        userCount = nil
        clrCount = nil
        ambiguous = false
        ambiguousName = nil
        for name in[]string{"Length", "Count"} {
            let userCandidates = List[
                (Property PropertySymbol, Owner TypeSymbol, DeclaringOwner TypeSymbol, Valid bool)
            ]()
            let AddUserCount = func(prop PropertySymbol, owner TypeSymbol, declOwner TypeSymbol, valid bool) {
                for existing in userCandidates {
                    if object.ReferenceEquals(existing.Property, prop) &&
                        object.ReferenceEquals(existing.DeclaringOwner, declOwner) {
                        return
                    }
                }
                userCandidates.Add((prop, owner, declOwner, valid))
            }
            for userConstraint in userConstraints {
                if userConstraint is StructSymbol userStruct {
                    if TryFindInstanceCountProperty(userStruct, name, out var foundProp, out var propOwner) &&
                        AccessibilityChecker.IsAccessible(foundProp.Accessibility, propOwner, this.function) {
                        let valid = SubstituteIndexerType(
                            foundProp.Type,
                            LevelSubstitution(propOwner, outer: nil)
                        ) == TypeSymbol.Int32 &&
                            foundProp.HasGetter &&
                            foundProp.GetterSymbol != nil &&
                            AccessibilityChecker.IsAccessible(foundProp.GetterAccessibility, propOwner, this.function)
                        AddUserCount(foundProp, userStruct, userStruct, valid)
                    }
                } else if userConstraint is InterfaceSymbol userIface {
                    for bi in userIface.SelfAndAllBaseInterfaces() {
                        for p in(bi.Definition ?? bi).Properties {
                            if !p.IsStatic &&
                                !p.IsIndexer &&
                                p.Name == name &&
                                AccessibilityChecker.IsAccessible(p.Accessibility, bi, this.function) {
                                let valid = p.HasGetter &&
                                    p.GetterSymbol != nil &&
                                    SubstituteIndexerType(
                                        p.Type,
                                        LevelSubstitution(bi, outer: nil)
                                    ) == TypeSymbol.Int32 &&
                                    AccessibilityChecker.IsAccessible(p.GetterAccessibility, bi, this.function)
                                AddUserCount(p, bi, bi, valid)
                            }
                        }
                    }
                }
            }
            let remainingUsers = List[
                (Property PropertySymbol, Owner TypeSymbol, DeclaringOwner TypeSymbol, Valid bool)
            ]()
            let remainingUserOwners = List[TypeSymbol]()
            for cand in userCandidates {
                var hidden = false
                for other in userCandidates {
                    if UserTypeIsMoreDerived(other.DeclaringOwner, cand.DeclaringOwner) {
                        hidden = true
                        break
                    }
                }
                if !hidden {
                    remainingUsers.Add(cand)
                    remainingUserOwners.Add(cand.DeclaringOwner)
                }
            }
            let clrCandidates = List[(Symbol TypeSymbol, Member MemberInfo)]()
            let clrAllowProt = Dictionary[MemberInfo, bool](ReferenceEqualityComparer.Instance)
            for clrEntry in clrConstraints {
                let allowProt = IsFamilyAccessibleClrMember(clrEntry.RuntimeType, target)
                for candidateType in EnumerateNativeShapeTypes(clrEntry.RuntimeType) {
                    let flags = ClrMemberVisibility.Widen(
                        BindingFlags.Public | BindingFlags.Instance,
                        allowProt || CanAccessInternalsOf(candidateType)
                    )
                    let beforeCount = clrCandidates.Count
                    CollectNonIndexedClrNamedProperties(
                        candidateType,
                        name,
                        flags,
                        fromDerivedType: allowProt,
                        clrEntry.Symbol,
                        clrCandidates
                    )
                    for var ci = beforeCount; ci < clrCandidates.Count; ci++ {
                        let m = clrCandidates[ci].Member
                        if !clrAllowProt.TryGetValue(m, out var prev) || allowProt {
                            clrAllowProt[m] = prev || allowProt
                        }
                    }
                }
            }
            let remainingClrs = FilterRemainingConstrainedClrMembers(clrCandidates, remainingUserOwners)
            let total = remainingUsers.Count + remainingClrs.Count
            if total == 0 {
                continue
            }
            if total == 1 {
                if remainingUsers.Count == 1 {
                    if !remainingUsers[0].Valid {
                        continue
                    }
                    userCount = (remainingUsers[0].Property, remainingUsers[0].Owner)
                    return true
                }
                let winProp = cast[PropertyInfo](remainingClrs[0].Member)
                let winAllowProt = clrAllowProt.TryGetValue(winProp, out var ap) && ap
                if !winProp.PropertyType.IsSameAs(typeof(int32)) ||
                    GetVisibleGetter(winProp, fromDerivedType: winAllowProt) == nil {
                    continue
                }
                clrCount = remainingClrs[0]
                return true
            }
            var anyValid = false
            for u in remainingUsers {
                if u.Valid {
                    anyValid = true
                    break
                }
            }
            if !anyValid {
                for c in remainingClrs {
                    let cp = cast[PropertyInfo](c.Member)
                    let cap = clrAllowProt.TryGetValue(cp, out var ap) && ap
                    if cp.PropertyType.IsSameAs(typeof(int32)) && GetVisibleGetter(cp, fromDerivedType: cap) != nil {
                        anyValid = true
                        break
                    }
                }
            }
            if !anyValid {
                continue
            }
            ambiguous = true
            ambiguousName = name
            return false
        }
        return false
    }

    /// Jointly resolves `Slice(int32, int32)` across ALL source and CLR constraints with unified hiding and
    /// ambiguity detection (#6388).
    private func TryResolveConstrainedSliceMethod(
        userConstraints List[TypeSymbol],
        clrConstraints List[(Symbol TypeSymbol, RuntimeType Type)],
        target BoundExpression,
        out userSlice(Method FunctionSymbol, Owner TypeSymbol, ReturnType TypeSymbol)?,
        out clrSlice(Symbol TypeSymbol, Method MethodInfo)?,
        out ambiguous bool
    ) bool {
        userSlice = nil
        clrSlice = nil
        ambiguous = false
        let userCandidates = List[(Method FunctionSymbol, Owner TypeSymbol, ReturnType TypeSymbol)]()
        let AddUserSlice = func(method FunctionSymbol, owner TypeSymbol, returnType TypeSymbol) {
            for existing in userCandidates {
                if object.ReferenceEquals(existing.Method, method) && object.ReferenceEquals(existing.Owner, owner) {
                    return
                }
            }
            userCandidates.Add((method, owner, returnType))
        }
        for userConstraint in userConstraints {
            if userConstraint is StructSymbol userStruct {
                var matched FunctionSymbol? = nil
                var matchedSub Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
                for level in userStruct.GetHierarchy() {
                    let sub = LevelSubstitution(level, outer: nil)
                    for m in(level.Definition ?? level).Methods {
                        if !m.IsStatic &&
                            !m.IsGeneric &&
                            MemberLookup.IsImplicitInterfaceImplementationCandidate(m) &&
                            m.Name == "Slice" &&
                            m.Parameters.Length == 2 &&
                            m.Parameters[0].RefKind == RefKind.None &&
                            m.Parameters[1].RefKind == RefKind.None &&
                            SubstituteIndexerType(m.Parameters[0].Type, sub) == TypeSymbol.Int32 &&
                            SubstituteIndexerType(m.Parameters[1].Type, sub) == TypeSymbol.Int32 &&
                            AccessibilityChecker.IsAccessible(m.Accessibility, level, this.function) {
                            matched = m
                            matchedSub = sub
                            break
                        }
                    }
                    if matched != nil {
                        break
                    }
                }
                if matched != nil {
                    let retType = SubstituteIndexerType(matched.Type, matchedSub)
                    AddUserSlice(matched, userStruct, retType)
                }
            } else if userConstraint is InterfaceSymbol userIface {
                let receiverSub = LevelSubstitution(userIface, outer: nil)
                for bi in userIface.SelfAndAllBaseInterfaces() {
                    let sub = if object.ReferenceEquals(bi, userIface) {
                        receiverSub
                    } else {
                        MergeSubstitutions(receiverSub, LevelSubstitution(bi, receiverSub))
                    }
                    for m in(bi.Definition ?? bi).Methods {
                        if !m.IsStatic &&
                            !m.IsGeneric &&
                            m.Name == "Slice" &&
                            m.Parameters.Length == 2 &&
                            m.Parameters[0].RefKind == RefKind.None &&
                            m.Parameters[1].RefKind == RefKind.None &&
                            SubstituteIndexerType(m.Parameters[0].Type, sub) == TypeSymbol.Int32 &&
                            SubstituteIndexerType(m.Parameters[1].Type, sub) == TypeSymbol.Int32 &&
                            AccessibilityChecker.IsAccessible(m.Accessibility, bi, this.function) {
                            let retType = SubstituteIndexerType(m.Type, sub)
                            AddUserSlice(m, bi, retType)
                        }
                    }
                }
            }
        }
        let remainingUsers = List[(Method FunctionSymbol, Owner TypeSymbol, ReturnType TypeSymbol)]()
        let remainingUserOwners = List[TypeSymbol]()
        for cand in userCandidates {
            var hidden = false
            for other in userCandidates {
                if UserTypeIsMoreDerived(other.Owner, cand.Owner) {
                    hidden = true
                    break
                }
            }
            if !hidden {
                remainingUsers.Add(cand)
                remainingUserOwners.Add(cand.Owner)
            }
        }
        let clrCandidates = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for clrEntry in clrConstraints {
            let allowProt = IsFamilyAccessibleClrMember(clrEntry.RuntimeType, target)
            for candidateType in EnumerateNativeShapeTypes(clrEntry.RuntimeType) {
                let flags = ClrMemberVisibility.Widen(
                    BindingFlags.Public | BindingFlags.Instance,
                    allowProt || CanAccessInternalsOf(candidateType)
                )
                for candidate in candidateType.GetMethods(flags) {
                    if candidate.Name != "Slice" || candidate.IsGenericMethod {
                        continue
                    }
                    let includeInternal = CanAccessInternalsOf(candidate.DeclaringType)
                    let isVisible = if allowProt {
                        ClrMemberVisibility.IsVisibleFromDerived(candidate, includeInternal)
                    } else {
                        ClrMemberVisibility.IsVisible(candidate, includeInternal)
                    }
                    if !isVisible {
                        continue
                    }
                    let sliceParams = candidate.GetParameters()
                    if sliceParams.Length == 2 &&
                        sliceParams[0].ParameterType.IsSameAs(typeof(int32)) &&
                        sliceParams[1].ParameterType.IsSameAs(typeof(int32)) {
                        clrCandidates.Add((clrEntry.Symbol, candidate))
                    }
                }
            }
        }
        let remainingClrs = FilterRemainingConstrainedClrMembers(clrCandidates, remainingUserOwners)
        let total = remainingUsers.Count + remainingClrs.Count
        if total == 1 {
            if remainingUsers.Count == 1 {
                userSlice = remainingUsers[0]
            } else {
                clrSlice = (remainingClrs[0].Symbol, cast[MethodInfo](remainingClrs[0].Member))
            }
            return true
        }
        if total > 1 {
            ambiguous = true
        }
        return false
    }

    private func BuildConstrainedCountExpression(
        tp TypeParameterSymbol,
        receiver BoundExpression,
        userCount(Property PropertySymbol, Owner TypeSymbol)?,
        clrCount(Symbol TypeSymbol, Member MemberInfo)?
    ) BoundExpression {
        if userCount is {} uc {
            return BoundUserInstanceCallExpression(
                nil,
                receiver,
                uc.Property.GetterSymbol!!,
                ImmutableArray[BoundExpression].Empty,
                TypeSymbol.Int32,
                tp,
                uc.Owner
            )
        }
        let cc = clrCount!!
        let lengthOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(cc.Symbol, cc.Member)
        return BoundClrPropertyAccessExpression(
            nil,
            receiver,
            cc.Member,
            TypeSymbol.Int32,
            constrainedReceiverTypeParameter: tp,
            constrainedInterfaceType: lengthOwner
        )
    }

    /// Binds a selected constrained CLR indexer read after resolution, diagnosing a missing or inaccessible
    /// getter as terminal instead of falling back to counted indexing or extensions (#6388).
    private func BindSelectedConstrainedClrIndexerRead(
        tp TypeParameterSymbol,
        target BoundExpression,
        nativeTarget BoundExpression,
        clrWinner(Symbol TypeSymbol, Property PropertyInfo),
        indexValue BoundExpression,
        indexSyntax SyntaxNode?,
        indexLocation TextLocation,
        targetLocation TextLocation
    ) BoundExpression {
        let allowProt = IsFamilyAccessibleClrMember(clrWinner.Property.DeclaringType, target)
        if GetVisibleGetter(clrWinner.Property, fromDerivedType: allowProt) == nil {
            if GetVisibleGetter(clrWinner.Property, fromDerivedType: true) != nil &&
                CanReportProtectedClrInstanceAccess(clrWinner.Property.DeclaringType, target) &&
                !allowProt {
                Diagnostics.ReportProtectedMemberInaccessible(
                    targetLocation,
                    clrWinner.Property.Name,
                    ClrTypeDisplayName(
                        clrWinner.Property.DeclaringType ??
                            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                clrWinner.Symbol,
                                $scope.References,
                                allowSymbolicErasure: true
                            )
                    )
                )
            } else {
                Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
            }
            return BoundErrorExpression.WithFailedOperands(target, indexValue)
        }
        let elementType = MemberLookup.GetClrPropertyTypeSymbol(clrWinner.Symbol, clrWinner.Property)
        let declaringOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(clrWinner.Symbol, clrWinner.Property)
        let convertedIdx = BindClrIndexerArguments(
            clrWinner.Symbol,
            clrWinner.Property,
            ImmutableArray.Create(indexValue),
            indexLocation,
            singleIndexSyntax: indexSyntax as ExpressionSyntax
        )
        return ConversionClassifier.AutoDereferenceRefReturn(
            BoundClrIndexExpression(
                nil,
                nativeTarget,
                clrWinner.Property,
                convertedIdx,
                elementType,
                tp,
                declaringOwner
            )
        )
    }

    /// Binds native `System.Index` shapes (exact `this[Index]` jointly across source/CLR constraints first,
    /// then combined counted `Length`/`Count` + `this[int32]` across source/CLR constraints) before falling
    /// back to `this[object]` or extension indexers (#6388).
    private func TryBindConstrainedSystemIndexRead(
        tp TypeParameterSymbol,
        target BoundExpression,
        indexValue BoundExpression,
        indexSyntax SyntaxNode?,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tp, userConstraints, clrConstraints)
        if userConstraints.Count == 0 && clrConstraints.Count == 0 {
            return false
        }
        let nativeTarget = if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(target.Type) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) {
            BoundDereferenceExpression(nil, capturedReceiverAddress)
        } else {
            target
        }
        let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
        // 1. Exact `this[Index]` jointly across source and CLR constraints (terminal even if getter is missing).
        if TryResolveConstrainedIndexerByParamType(
            userConstraints,
            clrConstraints,
            target,
            typeof(Index),
            out var exactUser,
            out var exactClr,
            out var exactAmbiguous
        ) {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let srcRef = CaptureCountedReceiver(
                nativeTarget,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let read BoundExpression = if exactUser is {} eu {
                let boundExactIdx = eu.Indexer
                BindUserIndexerRead(
                    srcRef,
                    boundExactIdx,
                    eu.Sub,
                    (i int32, pType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                        indexLocation,
                        indexValue,
                        pType,
                        boundExactIdx.Parameters[i],
                        i + 1
                    ),
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: eu.Constraint,
                    constrainedReceiverTypeParameter: tp,
                    constrainedInterfaceType: eu.View ?? eu.Constraint,
                    indexSyntaxAt: (_ int32) -> (indexSyntax as ExpressionSyntax) ??
                        (indexValue.Syntax as ExpressionSyntax)
                )
            } else {
                BindSelectedConstrainedClrIndexerRead(
                    tp,
                    target,
                    srcRef,
                    exactClr!!,
                    indexValue,
                    indexSyntax,
                    indexLocation,
                    targetLocation
                )
            }
            result = if statements.Count > 0 {
                BoundBlockExpression(indexSyntax, statements.ToImmutable(), read){IsSyntheticCapture = true}
            } else {
                read
            }
            return true
        }
        if exactAmbiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, "this[]")
            result = BoundErrorExpression.WithFailedOperands(target, indexValue)
            return true
        }
        // 1b. Applicable native convertible indexers (e.g. `this[object]` via boxing) take precedence over
        // counted `Length`/`Count` + `this[int32]` shapes, matching concrete receivers (#6388).
        if TryBindFallbackNativeOrExtensionIndexRead(
            target,
            indexValue,
            indexSyntax,
            targetLocation,
            capturedReceiverAddress,
            out var constrainedNativeRead,
            allowExtensions: false
        ) {
            result = constrainedNativeRead
            return true
        }
        // 2. Counted `Length`/`Count` + `this[int32]` jointly across source and CLR constraints (including split shapes).
        if TryResolveConstrainedCountProperty(
            userConstraints,
            clrConstraints,
            target,
            out var userCount,
            out var clrCount,
            out var countAmbiguous,
            out var countAmbiguousName
        ) {
            if TryResolveConstrainedIndexerByParamType(
                userConstraints,
                clrConstraints,
                target,
                typeof(int32),
                out var intUser,
                out var intClr,
                out var intAmbiguous
            ) {
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let srcRef = CaptureCountedReceiver(
                    nativeTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let lengthExpr = BuildConstrainedCountExpression(tp, srcRef, userCount, clrCount)
                let offsetExpr = BuildSystemIndexOffset(indexValue, lengthExpr, statements, indexLocation)
                if intUser is {} iu {
                    let boundIntIndexer = iu.Indexer
                    let read = BindUserIndexerRead(
                        srcRef,
                        boundIntIndexer,
                        iu.Sub,
                        (i int32, pType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                            indexLocation,
                            offsetExpr,
                            pType,
                            boundIntIndexer.Parameters[i],
                            i + 1
                        ),
                        targetLocation,
                        writtenArgumentCount: 1,
                        receiverTypeOverride: iu.Constraint,
                        constrainedReceiverTypeParameter: tp,
                        constrainedInterfaceType: iu.View ?? iu.Constraint,
                        indexSyntaxAt: (_ int32) -> (indexSyntax as ExpressionSyntax) ??
                            (indexValue.Syntax as ExpressionSyntax)
                    )
                    result = BoundBlockExpression(nil, statements.ToImmutable(), read)
                    return true
                }
                let ic = intClr!!
                let allowProt = IsFamilyAccessibleClrMember(ic.Property.DeclaringType, target)
                if GetVisibleGetter(ic.Property, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                    return true
                }
                let elementType = MemberLookup.GetClrPropertyTypeSymbol(ic.Symbol, ic.Property)
                let idxOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(ic.Symbol, ic.Property)
                let convertedIntArgs = BindClrIndexerArguments(
                    ic.Symbol,
                    ic.Property,
                    ImmutableArray.Create(offsetExpr),
                    indexLocation
                )
                let read = ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, srcRef, ic.Property, convertedIntArgs, elementType, tp, idxOwner)
                )
                result = BoundBlockExpression(nil, statements.ToImmutable(), read)
                return true
            }
            if intAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, "this[]")
                result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                return true
            }
        } else if countAmbiguous {
            let hasCompanionInt = TryResolveConstrainedIndexerByParamType(
                userConstraints,
                clrConstraints,
                target,
                typeof(int32),
                out _,
                out _,
                out var companionIntAmbiguous
            ) ||
                companionIntAmbiguous
            if hasCompanionInt {
                Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, countAmbiguousName ?? "Length")
                result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                return true
            }
        }
        return false
    }

    /// Binds native `System.Index` write shapes (deferring exact `this[Index]` to direct binding while
    /// detecting ambiguity, then binding combined counted `Length`/`Count` + `this[int32]` across source and
    /// CLR constraints with terminal missing-setter diagnostics) before falling back to extensions (#6388).
    private func TryBindConstrainedSystemIndexWrite(
        tp TypeParameterSymbol,
        variable VariableSymbol,
        target BoundExpression,
        targetType TypeSymbol,
        hasNarrowedTarget bool,
        indexSyntax ExpressionSyntax,
        indexValue BoundExpression,
        bindValue(TypeSymbol) -> BoundExpression,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        diagnosticLocation TextLocation,
        isReadOnlyReceiver bool,
        precomputedCountedOffset BoundExpression?,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tp, userConstraints, clrConstraints)
        if userConstraints.Count == 0 && clrConstraints.Count == 0 {
            return false
        }
        let liveWriteTarget = if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(targetType) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) {
            cast[BoundExpression](BoundDereferenceExpression(nil, capturedReceiverAddress))
        } else {
            target
        }
        // 1. Exact `this[Index]` jointly across source and CLR constraints takes precedence over counted
        // writes and over wider indexers like `this[object]`; bind the selected member directly so setter
        // validation never falls through to a less-specific indexer (#6388).
        if TryResolveConstrainedIndexerByParamType(
            userConstraints,
            clrConstraints,
            target,
            typeof(Index),
            out var exactUserWrite,
            out var exactClrWrite,
            out var exactWriteAmbiguous
        ) {
            if exactUserWrite is {} eu {
                let boundExactIdx = eu.Indexer
                let constrainedOwner = eu.View ?? eu.Constraint
                let paramType = SubstituteIndexerType(boundExactIdx.Parameters[0].Type, eu.Sub)
                if boundExactIdx.SetterSymbol != nil {
                    if isReadOnlyReceiver {
                        Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                        result = BoundErrorExpression(indexSyntax)
                        return true
                    }
                    if !CheckUserIndexerAccessibility(
                        boundExactIdx,
                        requireGetter: false,
                        requireSetter: true,
                        diagnosticLocation
                    ) {
                        result = BoundErrorExpression(nil)
                        return true
                    }
                    let elementType = SubstituteIndexerType(boundExactIdx.SetterSymbol!!.Parameters[^1].Type, eu.Sub)
                    let convertedIdx = conversions.BindCallArgumentWithRefKind(
                        indexSyntax.Location,
                        indexValue,
                        paramType,
                        boundExactIdx.Parameters[0],
                        1
                    )
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let capturedTarget = CaptureUserIndexerWriteReceiver(
                        liveWriteTarget,
                        statements,
                        alreadyCaptured: capturedReceiverAddress != nil
                    )
                    let indexRead = CaptureUserIndexerArgument(convertedIdx, statements)
                    let value = bindValue(elementType)
                    let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                    let valLocal = LocalVariableSymbol(resultName, isReadOnly: true, elementType)
                    $scope.TryDeclareVariable(valLocal)
                    let valRead = BoundVariableExpression(nil, valLocal)
                    let call = BoundUserInstanceCallExpression(
                        nil,
                        capturedTarget,
                        boundExactIdx.SetterSymbol!!,
                        TrailingIndexerDefaults(boundExactIdx, 1, eu.Sub, diagnosticLocation, (_ int32) -> indexSyntax)
                            .Insert(0, indexRead)
                            .Add(valRead),
                        TypeSymbol.Void,
                        tp,
                        constrainedOwner
                    )
                    statements.Add(BoundVariableDeclaration(nil, valLocal, value))
                    statements.Add(BoundExpressionStatement(nil, call))
                    result = BoundBlockExpression(nil, statements.ToImmutable(), valRead)
                    return true
                }
                if boundExactIdx.GetterSymbol is {ReturnRefKind: RefKind.Ref} refExactGetter {
                    if !CheckUserIndexerAccessibility(
                        boundExactIdx,
                        requireGetter: true,
                        requireSetter: false,
                        diagnosticLocation
                    ) {
                        result = BoundErrorExpression(nil)
                        return true
                    }
                    let refElementType = SubstituteIndexerType(refExactGetter.Type, eu.Sub)
                    let convertedIdx = conversions.BindCallArgumentWithRefKind(
                        indexSyntax.Location,
                        indexValue,
                        paramType,
                        boundExactIdx.Parameters[0],
                        1
                    )
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let capturedTarget = CaptureUserIndexerWriteReceiver(
                        liveWriteTarget,
                        statements,
                        alreadyCaptured: capturedReceiverAddress != nil
                    )
                    let refGetCall = BoundUserInstanceCallExpression(
                        nil,
                        capturedTarget,
                        refExactGetter,
                        TrailingIndexerDefaults(
                            boundExactIdx,
                            1,
                            eu.Sub,
                            diagnosticLocation,
                            (_ int32) -> indexSyntax
                        ).Insert(0, convertedIdx),
                        refElementType,
                        tp,
                        constrainedOwner
                    )
                    ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refGetCall)
                    let refValue = bindValue(refElementType)
                    result = BindRefReturnIndexerAssignment(
                        diagnosticLocation,
                        BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                        refValue,
                        statements
                    )
                    return true
                }
                if boundExactIdx.GetterSymbol is {ReturnRefKind: RefKind.RefReadOnly} {
                    Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                } else {
                    Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                }
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                result = BoundErrorExpression(indexSyntax)
                return true
            }
            let ec = exactClrWrite!!
            let exactProp = ec.Property
            let allowProt = IsFamilyAccessibleClrMember(exactProp.DeclaringType, target)
            let exactSetter = GetVisibleSetter(exactProp, fromDerivedType: allowProt)
            let exactRefGetter = if exactSetter == nil {
                GetVisibleGetter(exactProp, fromDerivedType: allowProt)
            } else {
                default(MethodInfo?)
            }
            if exactSetter == nil && (exactRefGetter == nil || !exactRefGetter.ReturnType.IsByRef) {
                if GetVisibleSetter(exactProp, fromDerivedType: true) != nil &&
                    CanReportProtectedClrInstanceAccess(exactProp.DeclaringType, target) &&
                    !allowProt {
                    Diagnostics.ReportProtectedMemberInaccessible(
                        diagnosticLocation,
                        exactProp.Name,
                        ClrTypeDisplayName(
                            exactProp.DeclaringType ??
                                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                    ec.Symbol,
                                    $scope.References,
                                    allowSymbolicErasure: true
                                )
                        )
                    )
                } else {
                    Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                }
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                result = BoundErrorExpression(indexSyntax)
                return true
            }
            if exactSetter != nil && isReadOnlyReceiver {
                Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                result = BoundErrorExpression(indexSyntax)
                return true
            }
            if exactSetter == nil && IsReadOnlyRefReturn(exactProp) {
                Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                result = BoundErrorExpression(indexSyntax)
                return true
            }
            let convertedExactArgs = BindClrIndexerArguments(
                ec.Symbol,
                exactProp,
                ImmutableArray.Create(indexValue),
                indexSyntax.Location,
                singleIndexSyntax: indexSyntax
            )
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let capturedTarget = CaptureUserIndexerWriteReceiver(
                liveWriteTarget,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let idxOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(ec.Symbol, exactProp)
            if exactSetter == nil {
                let refElementType = MemberLookup.GetClrPropertyTypeSymbol(ec.Symbol, exactProp)
                let pointeeType = if refElementType is ByRefTypeSymbol byRefElem {
                    byRefElem.PointeeType
                } else {
                    refElementType
                }
                let refReadExpr = BoundClrIndexExpression(
                    nil,
                    capturedTarget,
                    exactProp,
                    convertedExactArgs,
                    refElementType,
                    tp,
                    idxOwner
                )
                ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                let refValue = bindValue(pointeeType)
                result = BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                return true
            }
            let elementType = MemberLookup.GetClrPropertyTypeSymbol(ec.Symbol, exactProp)
            let value = bindValue(elementType)
            let assign = BoundClrIndexAssignmentExpression.WithExpressionTarget(
                nil,
                capturedTarget,
                exactProp,
                convertedExactArgs,
                value,
                elementType,
                tp,
                idxOwner
            )
            result = if statements.Count > 0 {
                BoundBlockExpression(nil, statements.ToImmutable(), assign)
            } else {
                assign
            }
            return true
        }
        if exactWriteAmbiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, "this[]")
            if valueSyntax != nil {
                let _ = BindExpression(valueSyntax)
            }
            result = BoundErrorExpression(indexSyntax)
            return true
        }
        // 1b. Applicable native convertible indexers (e.g. `this[object]` via boxing) take precedence over
        // counted `Length`/`Count` + `this[int32]` shapes on direct writes (compound counted assignments pass
        // `precomputedCountedOffset` and skip directly to the counted setter) (#6388).
        if precomputedCountedOffset == nil &&
            TryBindFallbackNativeOrExtensionIndexWrite(
                variable,
                target,
                targetType,
                hasNarrowedTarget,
                indexSyntax,
                indexValue,
                bindValue,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                out var constrainedNativeWrite,
                allowExtensions: false
            ) {
            result = constrainedNativeWrite
            return true
        }
        // 2. Counted `Length`/`Count` + `this[int32]` jointly across source and CLR constraints.
        if TryResolveConstrainedCountProperty(
            userConstraints,
            clrConstraints,
            target,
            out var userCount,
            out var clrCount,
            out var countWriteAmbiguous,
            out var countWriteAmbiguousName
        ) {
            if TryResolveConstrainedIndexerByParamType(
                userConstraints,
                clrConstraints,
                target,
                typeof(int32),
                out var intUser,
                out var intClr,
                out var intWriteAmbiguous
            ) {
                if intUser is {} iu {
                    let boundUserIntIndexer = iu.Indexer
                    let constrainedOwner = iu.View ?? iu.Constraint
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let BuildOffset = func(capturedTarget BoundExpression) BoundExpression {
                        let rawOffset = if precomputedCountedOffset != nil {
                            if precomputedCountedOffset is BoundAddressOfExpression addrOffset {
                                addrOffset.Operand
                            } else {
                                precomputedCountedOffset
                            }
                        } else {
                            let lengthExpr = BuildConstrainedCountExpression(tp, capturedTarget, userCount, clrCount)
                            ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, lengthExpr)
                            BuildSystemIndexOffset(indexValue, lengthExpr, statements, diagnosticLocation)
                        }
                        let offsetLocal = DeclareRangeTemp("offset", TypeSymbol.Int32, rawOffset, statements)
                        let intParamType = SubstituteIndexerType(boundUserIntIndexer.Parameters[0].Type, iu.Sub)
                        return conversions.BindCallArgumentWithRefKind(
                            diagnosticLocation,
                            BoundVariableExpression(nil, offsetLocal),
                            intParamType,
                            boundUserIntIndexer.Parameters[0],
                            1
                        )
                    }
                    if boundUserIntIndexer.SetterSymbol != nil {
                        if isReadOnlyReceiver {
                            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                            result = BoundErrorExpression(indexSyntax)
                            return true
                        }
                        if !CheckUserIndexerAccessibility(
                            boundUserIntIndexer,
                            requireGetter: false,
                            requireSetter: true,
                            diagnosticLocation
                        ) {
                            result = BoundErrorExpression(nil)
                            return true
                        }
                        let elementType = SubstituteIndexerType(
                            boundUserIntIndexer.SetterSymbol!!.Parameters[^1].Type,
                            iu.Sub
                        )
                        let capturedTarget = CaptureCountedReceiver(
                            liveWriteTarget,
                            statements,
                            alreadyCaptured: capturedReceiverAddress != nil
                        )
                        let convertedOffset = BuildOffset(capturedTarget)
                        let value = bindValue(elementType)
                        let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                        let valLocal = LocalVariableSymbol(resultName, isReadOnly: true, elementType)
                        $scope.TryDeclareVariable(valLocal)
                        let valRead = BoundVariableExpression(nil, valLocal)
                        let call = BoundUserInstanceCallExpression(
                            nil,
                            capturedTarget,
                            boundUserIntIndexer.SetterSymbol!!,
                            TrailingIndexerDefaults(
                                boundUserIntIndexer,
                                1,
                                iu.Sub,
                                diagnosticLocation,
                                (_ int32) -> indexSyntax
                            )
                                .Insert(0, convertedOffset)
                                .Add(valRead),
                            TypeSymbol.Void,
                            tp,
                            constrainedOwner
                        )
                        statements.Add(BoundVariableDeclaration(nil, valLocal, value))
                        statements.Add(BoundExpressionStatement(nil, call))
                        result = BoundBlockExpression(nil, statements.ToImmutable(), valRead)
                        return true
                    }
                    if boundUserIntIndexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} refIndexerGetter {
                        if !CheckUserIndexerAccessibility(
                            boundUserIntIndexer,
                            requireGetter: true,
                            requireSetter: false,
                            diagnosticLocation
                        ) {
                            result = BoundErrorExpression(nil)
                            return true
                        }
                        let refElementType = SubstituteIndexerType(refIndexerGetter.Type, iu.Sub)
                        let capturedTarget = CaptureCountedReceiver(
                            liveWriteTarget,
                            statements,
                            alreadyCaptured: capturedReceiverAddress != nil
                        )
                        let convertedOffset = BuildOffset(capturedTarget)
                        let refGetCall = BoundUserInstanceCallExpression(
                            nil,
                            capturedTarget,
                            refIndexerGetter,
                            TrailingIndexerDefaults(
                                boundUserIntIndexer,
                                1,
                                iu.Sub,
                                diagnosticLocation,
                                (_ int32) -> indexSyntax
                            ).Insert(0, convertedOffset),
                            refElementType,
                            tp,
                            constrainedOwner
                        )
                        ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refGetCall)
                        let refValue = bindValue(refElementType)
                        result = BindRefReturnIndexerAssignment(
                            diagnosticLocation,
                            BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                            refValue,
                            statements
                        )
                        return true
                    }
                    if boundUserIntIndexer.GetterSymbol is {ReturnRefKind: RefKind.RefReadOnly} {
                        Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                    } else {
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    }
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    result = BoundErrorExpression(indexSyntax)
                    return true
                }
                let ic = intClr!!
                let intIndexer = ic.Property
                let allowProt = IsFamilyAccessibleClrMember(intIndexer.DeclaringType, target)
                let setter = GetVisibleSetter(intIndexer, fromDerivedType: allowProt)
                let refGetter = if setter == nil {
                    GetVisibleGetter(intIndexer, fromDerivedType: allowProt)
                } else {
                    default(MethodInfo?)
                }
                if setter == nil && (refGetter == nil || !refGetter.ReturnType.IsByRef) {
                    if GetVisibleSetter(intIndexer, fromDerivedType: true) != nil &&
                        CanReportProtectedClrInstanceAccess(intIndexer.DeclaringType, target) &&
                        !allowProt {
                        Diagnostics.ReportProtectedMemberInaccessible(
                            diagnosticLocation,
                            intIndexer.Name,
                            ClrTypeDisplayName(
                                intIndexer.DeclaringType ??
                                    MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                        ic.Symbol,
                                        $scope.References,
                                        allowSymbolicErasure: true
                                    )
                            )
                        )
                    } else {
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    }
                    if valueSyntax != nil {
                        let _ = BindExpression(valueSyntax)
                    }
                    result = BoundErrorExpression(indexSyntax)
                    return true
                }
                if setter != nil && isReadOnlyReceiver {
                    Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                    result = BoundErrorExpression(indexSyntax)
                    return true
                }
                if setter == nil && IsReadOnlyRefReturn(intIndexer) {
                    Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                    result = BoundErrorExpression(indexSyntax)
                    return true
                }
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let capturedTarget = CaptureCountedReceiver(
                    liveWriteTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let offsetExpr = if precomputedCountedOffset != nil {
                    if precomputedCountedOffset is BoundAddressOfExpression addrOffset {
                        addrOffset.Operand
                    } else {
                        precomputedCountedOffset
                    }
                } else {
                    let lengthExpr = BuildConstrainedCountExpression(tp, capturedTarget, userCount, clrCount)
                    ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, lengthExpr)
                    BuildSystemIndexOffset(indexValue, lengthExpr, statements, diagnosticLocation)
                }
                let idxOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(ic.Symbol, intIndexer)
                let convertedIntArgs = BindClrIndexerArguments(
                    ic.Symbol,
                    intIndexer,
                    ImmutableArray.Create(offsetExpr),
                    diagnosticLocation
                )
                if setter == nil {
                    let refElementType = MemberLookup.GetClrPropertyTypeSymbol(ic.Symbol, intIndexer)
                    let pointeeType = if refElementType is ByRefTypeSymbol byRefElem {
                        byRefElem.PointeeType
                    } else {
                        refElementType
                    }
                    let refReadExpr = BoundClrIndexExpression(
                        nil,
                        capturedTarget,
                        intIndexer,
                        convertedIntArgs,
                        refElementType,
                        tp,
                        idxOwner
                    )
                    ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                    let refValue = bindValue(pointeeType)
                    result = BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                    return true
                }
                let elementType = MemberLookup.GetClrPropertyTypeSymbol(ic.Symbol, intIndexer)
                let value = bindValue(elementType)
                let assign = BoundClrIndexAssignmentExpression.WithExpressionTarget(
                    nil,
                    capturedTarget,
                    intIndexer,
                    convertedIntArgs,
                    value,
                    elementType,
                    tp,
                    idxOwner
                )
                result = BoundBlockExpression(nil, statements.ToImmutable(), assign)
                return true
            }
            if intWriteAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, "this[]")
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                result = BoundErrorExpression(indexSyntax)
                return true
            }
        } else if countWriteAmbiguous {
            let hasCompanionInt = TryResolveConstrainedIndexerByParamType(
                userConstraints,
                clrConstraints,
                target,
                typeof(int32),
                out _,
                out _,
                out var companionIntAmbiguous
            ) ||
                companionIntAmbiguous
            if hasCompanionInt {
                Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, countWriteAmbiguousName ?? "Length")
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                result = BoundErrorExpression(indexSyntax)
                return true
            }
        }
        return false
    }

    /// Binds native `System.Range` slice shapes (exact `this[Range]` jointly across source/CLR constraints,
    /// then combined `Length`/`Count` + `Slice(int32, int32)` across source/CLR constraints preserving live
    /// value-type storage and forwarded compound-assignment receiver capture) (#6388).
    private func TryBindConstrainedRangeSlice(
        tp TypeParameterSymbol,
        target BoundExpression,
        $range RangeExpressionSyntax,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tp, userConstraints, clrConstraints)
        if userConstraints.Count == 0 && clrConstraints.Count == 0 {
            return false
        }
        let nativeTarget = if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(target.Type) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) {
            BoundDereferenceExpression(nil, capturedReceiverAddress)
        } else {
            target
        }
        // 1. Exact `this[Range]` jointly across source and CLR constraints (terminal even if getter is missing).
        if TryResolveConstrainedIndexerByParamType(
            userConstraints,
            clrConstraints,
            target,
            typeof(Range),
            out var exactUser,
            out var exactClr,
            out var exactAmbiguous
        ) {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let srcRef = CaptureCountedReceiver(
                nativeTarget,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let rangeExpr = BuildSystemRangeValue($range)
            let read BoundExpression = if exactUser is {} eu {
                let boundExactRange = eu.Indexer
                BindUserIndexerRead(
                    srcRef,
                    boundExactRange,
                    eu.Sub,
                    (i int32, pType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                        $range.Location,
                        rangeExpr,
                        pType,
                        boundExactRange.Parameters[i],
                        i + 1
                    ),
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: eu.Constraint,
                    constrainedReceiverTypeParameter: tp,
                    constrainedInterfaceType: eu.View ?? eu.Constraint,
                    indexSyntaxAt: (_ int32) -> $range
                )
            } else {
                BindSelectedConstrainedClrIndexerRead(
                    tp,
                    target,
                    srcRef,
                    exactClr!!,
                    rangeExpr,
                    indexSyntax: nil,
                    $range.Location,
                    targetLocation
                )
            }
            result = if statements.Count > 0 {
                BoundBlockExpression($range, statements.ToImmutable(), read)
            } else {
                read
            }
            return true
        }
        if exactAmbiguous {
            Diagnostics.ReportAmbiguousOverloadResolution($range.Location, "this[]")
            result = BoundErrorExpression($range)
            return true
        }
        // 1b. Applicable native convertible indexers (e.g. `this[object]` via boxing) take precedence over
        // `Length`/`Count` + `Slice(int32, int32)` shapes (#6388).
        {
            let probeDiagMark = Diagnostics.Count
            let preProbeNarrowing = CaptureNarrowingBindSnapshot()
            let probeRangeValue = BuildSystemRangeValue($range)
            if TryBindFallbackNativeOrExtensionIndexRead(
                target,
                probeRangeValue,
                $range,
                targetLocation,
                capturedReceiverAddress,
                out var constrainedNativeRangeRead,
                allowExtensions: false
            ) {
                result = constrainedNativeRangeRead
                return true
            }
            Diagnostics.TruncateTo(probeDiagMark)
            RestoreNarrowingBindSnapshot(preProbeNarrowing)
        }
        // 2. Combined `Length`/`Count` + `Slice(int32, int32)` across source and CLR constraints.
        if TryResolveConstrainedCountProperty(
            userConstraints,
            clrConstraints,
            target,
            out var userCount,
            out var clrCount,
            out var countAmbiguous,
            out var countAmbiguousName
        ) {
            if TryResolveConstrainedSliceMethod(
                userConstraints,
                clrConstraints,
                target,
                out var userSlice,
                out var clrSlice,
                out var sliceAmbiguous
            ) {
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let capturedTarget = CaptureCountedReceiver(
                    nativeTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let (srcRef, startRef, lenRef) = BuildSliceBounds(
                    capturedTarget,
                    $range,
                    (src BoundExpression) -> BuildConstrainedCountExpression(tp, src, userCount, clrCount),
                    statements,
                    reuseCapturedTarget: true
                )
                let call BoundExpression = if userSlice is {} us {
                    BoundUserInstanceCallExpression(
                        $range,
                        srcRef,
                        us.Method,
                        ImmutableArray.Create[BoundExpression](startRef, lenRef),
                        us.ReturnType,
                        tp,
                        us.Owner
                    )
                } else {
                    let cs = clrSlice!!
                    let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(cs.Symbol, cs.Method)
                    let sliceOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(cs.Symbol, cs.Method)
                    BoundImportedInstanceCallExpression(
                        $range,
                        srcRef,
                        cs.Method,
                        returnType,
                        ImmutableArray.Create[BoundExpression](startRef, lenRef),
                        constrainedReceiverTypeParameter: tp,
                        constrainedInterfaceType: sliceOwner
                    )
                }
                result = BoundBlockExpression($range, statements.ToImmutable(), call)
                return true
            }
            if sliceAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution($range.Location, "Slice")
                result = BoundErrorExpression($range)
                return true
            }
        } else if countAmbiguous {
            let hasCompanionSlice = TryResolveConstrainedSliceMethod(
                userConstraints,
                clrConstraints,
                target,
                out _,
                out _,
                out var companionSliceAmbiguous
            ) ||
                companionSliceAmbiguous
            if hasCompanionSlice {
                Diagnostics.ReportAmbiguousOverloadResolution($range.Location, countAmbiguousName ?? "Length")
                result = BoundErrorExpression($range)
                return true
            }
        }
        return false
    }

    /// Value-form counterpart of `TryBindConstrainedRangeSlice` for runtime `System.Range` expressions (#6388).
    private func TryBindConstrainedRangeValueSlice(
        tp TypeParameterSymbol,
        target BoundExpression,
        rangeValue BoundExpression,
        indexSyntax SyntaxNode?,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tp, userConstraints, clrConstraints)
        if userConstraints.Count == 0 && clrConstraints.Count == 0 {
            return false
        }
        let nativeTarget = if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(target.Type) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) {
            BoundDereferenceExpression(nil, capturedReceiverAddress)
        } else {
            target
        }
        let indexLocation = indexSyntax?.Location ?? rangeValue.Syntax?.Location ?? targetLocation
        // 1. Exact `this[Range]` jointly across source and CLR constraints (terminal even if getter is missing).
        if TryResolveConstrainedIndexerByParamType(
            userConstraints,
            clrConstraints,
            target,
            typeof(Range),
            out var exactUser,
            out var exactClr,
            out var exactAmbiguous
        ) {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let srcRef = CaptureCountedReceiver(
                nativeTarget,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let read BoundExpression = if exactUser is {} eu {
                let boundExactRange = eu.Indexer
                BindUserIndexerRead(
                    srcRef,
                    boundExactRange,
                    eu.Sub,
                    (i int32, pType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                        indexLocation,
                        rangeValue,
                        pType,
                        boundExactRange.Parameters[i],
                        i + 1
                    ),
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: eu.Constraint,
                    constrainedReceiverTypeParameter: tp,
                    constrainedInterfaceType: eu.View ?? eu.Constraint,
                    indexSyntaxAt: (_ int32) -> (indexSyntax as ExpressionSyntax) ??
                        (rangeValue.Syntax as ExpressionSyntax)
                )
            } else {
                BindSelectedConstrainedClrIndexerRead(
                    tp,
                    target,
                    srcRef,
                    exactClr!!,
                    rangeValue,
                    indexSyntax,
                    indexLocation,
                    targetLocation
                )
            }
            result = if statements.Count > 0 {
                BoundBlockExpression(indexSyntax, statements.ToImmutable(), read){IsSyntheticCapture = true}
            } else {
                read
            }
            return true
        }
        if exactAmbiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, "this[]")
            result = BoundErrorExpression.WithFailedOperands(target, rangeValue)
            return true
        }
        // 1b. Applicable native convertible indexers (e.g. `this[object]` via boxing) take precedence over
        // `Length`/`Count` + `Slice(int32, int32)` shapes (#6388).
        if TryBindFallbackNativeOrExtensionIndexRead(
            target,
            rangeValue,
            indexSyntax,
            targetLocation,
            capturedReceiverAddress,
            out var constrainedNativeRangeValRead,
            allowExtensions: false
        ) {
            result = constrainedNativeRangeValRead
            return true
        }
        // 2. Combined `Length`/`Count` + `Slice(int32, int32)` across source and CLR constraints.
        if TryResolveConstrainedCountProperty(
            userConstraints,
            clrConstraints,
            target,
            out var userCount,
            out var clrCount,
            out var countAmbiguous,
            out var countAmbiguousName
        ) {
            if TryResolveConstrainedSliceMethod(
                userConstraints,
                clrConstraints,
                target,
                out var userSlice,
                out var clrSlice,
                out var sliceAmbiguous
            ) {
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let capturedTarget = CaptureCountedReceiver(
                    nativeTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let (srcRef, startRef, lenRef) = BuildRangeValueBounds(
                    capturedTarget,
                    rangeValue,
                    (src BoundExpression) -> BuildConstrainedCountExpression(tp, src, userCount, clrCount),
                    statements,
                    reuseCapturedTarget: true,
                    location: indexLocation
                )
                let call BoundExpression = if userSlice is {} us {
                    BoundUserInstanceCallExpression(
                        indexSyntax,
                        srcRef,
                        us.Method,
                        ImmutableArray.Create[BoundExpression](startRef, lenRef),
                        us.ReturnType,
                        tp,
                        us.Owner
                    )
                } else {
                    let cs = clrSlice!!
                    let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(cs.Symbol, cs.Method)
                    let sliceOwner = MemberLookup.GetClrMemberDeclaringTypeSymbol(cs.Symbol, cs.Method)
                    BoundImportedInstanceCallExpression(
                        indexSyntax,
                        srcRef,
                        cs.Method,
                        returnType,
                        ImmutableArray.Create[BoundExpression](startRef, lenRef),
                        constrainedReceiverTypeParameter: tp,
                        constrainedInterfaceType: sliceOwner
                    )
                }
                result = BoundBlockExpression(indexSyntax, statements.ToImmutable(), call)
                return true
            }
            if sliceAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, "Slice")
                result = BoundErrorExpression.WithFailedOperands(target, rangeValue)
                return true
            }
        } else if countAmbiguous {
            let hasCompanionSlice = TryResolveConstrainedSliceMethod(
                userConstraints,
                clrConstraints,
                target,
                out _,
                out _,
                out var companionSliceAmbiguous
            ) ||
                companionSliceAmbiguous
            if hasCompanionSlice {
                Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, countAmbiguousName ?? "Length")
                result = BoundErrorExpression.WithFailedOperands(target, rangeValue)
                return true
            }
        }
        return false
    }

    /// Checks whether two indexer parameter lists have the exact same runtime signature (arity,
    /// substituted runtime parameter types ignoring reference nullability, and ref kinds) for
    /// constrained ancestry hiding (#6388).
    private func SameFullIndexerSignature(a ImmutableArray[ParameterSymbol], b ImmutableArray[ParameterSymbol]) bool {
        if a.Length != b.Length {
            return false
        }
        for var i = 0; i < a.Length; i++ {
            if a[i].RefKind != b[i].RefKind ||
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a[i].Type, b[i].Type) {
                return false
            }
        }
        return true
    }

    /// Collects all visible single-argument-arity source indexers across every source constraint tagged
    /// with applicability to `idxArgs` without collapsing same-signature indexers from unrelated
    /// inherited source interfaces, so ancestry/runtime-signature hiding runs across ALL visible
    /// declarations BEFORE applicability filtering and joint source+CLR ranking (#6388).
    private func CollectApplicableConstrainedUserIndexers(
        userConstraints List[TypeSymbol],
        idxArgs ImmutableArray[BoundExpression],
        out anyVisible bool
    ) List[
        (
            Constraint TypeSymbol,
            Owner TypeSymbol,
            Indexer PropertySymbol,
            Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
            View TypeSymbol?,
            Synthetic FunctionSymbol,
            Applicable bool
        )
    ] {
        anyVisible = false
        let collected = List[
            (
                Constraint TypeSymbol,
                Owner TypeSymbol,
                Indexer PropertySymbol,
                Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                View TypeSymbol?,
                Synthetic FunctionSymbol,
                Applicable bool
            )
        ]()
        for userConstraint in userConstraints {
            let candidates = List[
                (
                    Owner TypeSymbol,
                    Indexer PropertySymbol,
                    Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
                    View TypeSymbol?
                )
            ]()
            if userConstraint is InterfaceSymbol userIface {
                let receiverSub = LevelSubstitution(userIface, outer: nil)
                for bi in userIface.SelfAndAllBaseInterfaces() {
                    let isSelf = object.ReferenceEquals(bi, userIface)
                    let sub = if isSelf {
                        receiverSub
                    } else {
                        MergeSubstitutions(receiverSub, LevelSubstitution(bi, receiverSub))
                    }
                    let view TypeSymbol? = if !isSelf && LevelSubstitution(bi, outer: nil) != nil {
                        if receiverSub != nil {
                            SubstituteIndexerType(bi, receiverSub)
                        } else {
                            bi
                        }
                    } else {
                        bi
                    }
                    for p in(bi.Definition ?? bi).Properties {
                        if !p.IsIndexer || p.IsStatic || p.HasExplicitInterfaceClause {
                            continue
                        }
                        candidates.Add((bi, p, sub, view))
                    }
                }
            } else {
                for visibleCandidate in GetVisibleUserIndexers(userConstraint) {
                    let rawOwner = visibleCandidate.View ??
                        visibleCandidate.Indexer.GetterSymbol?.ReceiverType ??
                        visibleCandidate.Indexer.SetterSymbol?.ReceiverType ??
                        userConstraint
                    let owner = if visibleCandidate.View == nil &&
                        userConstraint is StructSymbol userStructConstraint &&
                        rawOwner is StructSymbol ownerStruct &&
                        object.ReferenceEquals(ownerStruct, userStructConstraint.Definition ?? userStructConstraint) {
                        cast[TypeSymbol](userStructConstraint)
                    } else if visibleCandidate.View == nil && visibleCandidate.Substitution != nil {
                        SubstituteIndexerType(rawOwner, visibleCandidate.Substitution)
                    } else {
                        rawOwner
                    }
                    candidates.Add(
                        (owner, visibleCandidate.Indexer, visibleCandidate.Substitution, visibleCandidate.View)
                    )
                }
            }
            if candidates.Count == 0 {
                continue
            }
            anyVisible = true
            for cand in candidates {
                let candidate = cand.Indexer
                if candidate.Parameters.Length < 1 {
                    continue
                }
                let candidateSub = cand.Sub
                let parameters = ImmutableArray.CreateBuilder[ParameterSymbol](candidate.Parameters.Length)
                for parameter in candidate.Parameters {
                    let syntheticParameter = ParameterSymbol(
                        parameter,
                        SubstituteIndexerType(parameter.Type, candidateSub)
                    )
                    if parameter.HasExplicitDefaultValue {
                        syntheticParameter.SetExplicitDefaultValue(parameter.ExplicitDefaultValue)
                    }
                    parameters.Add(syntheticParameter)
                }
                let syntheticFunc = FunctionSymbol(
                    "this[]",
                    parameters.MoveToImmutable(),
                    SubstituteIndexerType(candidate.Type, candidateSub)
                )
                let param0Type = syntheticFunc.Parameters[0].Type
                let isApplicable = AcceptsIndexArgumentCount(candidate, 1) &&
                    (
                        overloads.IsUserCallableApplicable(syntheticFunc, 1, idxArgs) ||
                            IsSingleUserIndexerArgumentApplicable(idxArgs[0], candidate.Parameters[0], param0Type)
                    )
                var seen = false
                for existing in collected {
                    if object.ReferenceEquals(existing.Indexer, candidate) &&
                        Binder.SameConstraintType(existing.Owner, cand.Owner) {
                        seen = true
                        break
                    }
                }
                if !seen {
                    collected.Add(
                        (userConstraint, cand.Owner, candidate, candidateSub, cand.View, syntheticFunc, isApplicable)
                    )
                }
            }
        }
        return collected
    }

    /// Jointly selects a single winner across ALL visible source and CLR single-argument-arity constrained
    /// indexers: applies ancestry/runtime-signature hiding (`UserTypeIsMoreDerived`,
    /// `UserConstraintHidesClrMember`, `MemberLookup.IsMoreDerivedClrType`) across ALL visible declarations
    /// BEFORE filtering applicability (so an inapplicable derived declaration hides a base indexer with
    /// the same runtime signature), then ranks the surviving applicable set via
    /// `overloads.SelectBestInstanceOverload` (#6388).
    private func TrySelectJointConstrainedIndexerWinner(
        userMatches List[(Owner TypeSymbol, Synthetic FunctionSymbol, Applicable bool, Index int32)],
        clrMatches List[
            (Symbol TypeSymbol, Property PropertyInfo, Synthetic FunctionSymbol, Applicable bool, Index int32)
        ],
        idxArgs ImmutableArray[BoundExpression],
        out winnerIsUser bool,
        out winnerIndex int32,
        out ambiguous bool,
        out soleInapplicableUserIndex int32,
        out anySurvivingClr bool
    ) bool {
        winnerIsUser = false
        winnerIndex = -1
        ambiguous = false
        soleInapplicableUserIndex = -1
        anySurvivingClr = false
        let survivingUsers = List[(Owner TypeSymbol, Synthetic FunctionSymbol, Applicable bool, Index int32)]()
        for cand in userMatches {
            var hidden = false
            for other in userMatches {
                if UserTypeIsMoreDerived(other.Owner, cand.Owner) &&
                    SameFullIndexerSignature(other.Synthetic.Parameters, cand.Synthetic.Parameters) {
                    hidden = true
                    break
                }
            }
            if !hidden {
                survivingUsers.Add(cand)
            }
        }
        let distinctClrs = List[
            (
                Symbol TypeSymbol,
                Property PropertyInfo,
                DeclaringOwner TypeSymbol,
                Synthetic FunctionSymbol,
                Applicable bool,
                Index int32
            )
        ]()
        for cand in clrMatches {
            let candOwner = ResolveClrCandidateDeclaringOwner(cand.Symbol, cand.Property)
            var seen = false
            for existing in distinctClrs {
                if object.ReferenceEquals(existing.Property.Module, cand.Property.Module) &&
                    existing.Property.MetadataToken == cand.Property.MetadataToken &&
                    ClrTypeUtilities.AreSame(existing.Property.DeclaringType, cand.Property.DeclaringType) &&
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(existing.DeclaringOwner, candOwner) {
                    seen = true
                    break
                }
            }
            if !seen {
                distinctClrs.Add((cand.Symbol, cand.Property, candOwner, cand.Synthetic, cand.Applicable, cand.Index))
            }
        }
        let survivingClrs = List[
            (Symbol TypeSymbol, Property PropertyInfo, Synthetic FunctionSymbol, Applicable bool, Index int32)
        ]()
        for cand in distinctClrs {
            var hidden = false
            let candDecl = cand.Property.DeclaringType
            if candDecl != nil {
                for u in survivingUsers {
                    if UserConstraintHidesClrMember(u.Owner, candDecl, cand.DeclaringOwner) &&
                        SameFullIndexerSignature(u.Synthetic.Parameters, cand.Synthetic.Parameters) {
                        hidden = true
                        break
                    }
                }
                if !hidden {
                    for other in distinctClrs {
                        let otherDecl = other.Property.DeclaringType
                        if otherDecl != nil &&
                            MemberLookup.IsMoreDerivedClrType(otherDecl, candDecl) &&
                            ClrSymbolicTypeStrictlyInherits(other.DeclaringOwner, cand.DeclaringOwner) &&
                            SameFullIndexerSignature(other.Synthetic.Parameters, cand.Synthetic.Parameters) {
                            hidden = true
                            break
                        }
                    }
                }
            }
            if !hidden {
                survivingClrs.Add((cand.Symbol, cand.Property, cand.Synthetic, cand.Applicable, cand.Index))
            }
        }
        anySurvivingClr = survivingClrs.Count > 0
        let remUsers = List[(Owner TypeSymbol, Synthetic FunctionSymbol, Index int32)]()
        for u in survivingUsers {
            if u.Applicable {
                remUsers.Add((u.Owner, u.Synthetic, u.Index))
            }
        }
        let remClrs = List[(Symbol TypeSymbol, Property PropertyInfo, Synthetic FunctionSymbol, Index int32)]()
        for c in survivingClrs {
            if c.Applicable {
                remClrs.Add((c.Symbol, c.Property, c.Synthetic, c.Index))
            }
        }
        let total = remUsers.Count + remClrs.Count
        if total == 0 {
            if survivingUsers.Count == 1 && survivingClrs.Count == 0 {
                let soleParams = survivingUsers[0].Synthetic.Parameters
                var acceptsSingleArg = soleParams.Length >= 1
                for var pi = 1; pi < soleParams.Length; pi++ {
                    if !soleParams[pi].HasExplicitDefaultValue {
                        acceptsSingleArg = false
                        break
                    }
                }
                if acceptsSingleArg {
                    soleInapplicableUserIndex = survivingUsers[0].Index
                }
            }
            return false
        }
        if total == 1 {
            if remUsers.Count == 1 {
                winnerIsUser = true
                winnerIndex = remUsers[0].Index
            } else {
                winnerIsUser = false
                winnerIndex = remClrs[0].Index
            }
            return true
        }
        let synthetic = ImmutableArray.CreateBuilder[FunctionSymbol](total)
        let origins = Dictionary[
            FunctionSymbol,
            (IsUser bool, Index int32, Owner TypeSymbol?, ClrDecl Type?, ClrOwner TypeSymbol?)
        ](total)
        for u in remUsers {
            synthetic.Add(u.Synthetic)
            origins[u.Synthetic] = (true, u.Index, u.Owner, default(Type?), default(TypeSymbol?))
        }
        for c in remClrs {
            synthetic.Add(c.Synthetic)
            origins[c.Synthetic] = (
                false,
                c.Index,
                default(TypeSymbol?),
                c.Property.DeclaringType,
                ResolveClrCandidateDeclaringOwner(c.Symbol, c.Property)
            )
        }
        let selected = overloads.SelectBestInstanceOverload(
            synthetic.MoveToImmutable(),
            1,
            argumentNames: default(ImmutableArray[string]),
            idxArgs,
            out ambiguous,
            out _
        )
        if selected != nil {
            let origin = origins[selected]
            // Omitted-`in` tie-breaking (`RefKind.None` beating `RefKind.In`) applies only within
            // same or inheritance-related constructed declaring owners; unrelated interfaces declaring
            // `this[T]` vs `this[in T]` (including distinct generic instantiations `IIdx[A]` vs `IIdx[B]`)
            // must remain ambiguous (`GS0160`) while preserving ordinary conversion ranking (#6388).
            if selected.Parameters.Length > 0 && selected.Parameters[0].RefKind == RefKind.None {
                let AreJointOwnersRelated = func(
                    a(IsUser bool, Owner TypeSymbol?, ClrDecl Type?, ClrOwner TypeSymbol?),
                    b(IsUser bool, Owner TypeSymbol?, ClrDecl Type?, ClrOwner TypeSymbol?)
                ) bool {
                    if a.IsUser && b.IsUser {
                        return a.Owner is {} aOwner &&
                            b.Owner is {} bOwner &&
                            (
                                Binder.SameConstraintType(aOwner, bOwner) ||
                                    UserTypeIsMoreDerived(aOwner, bOwner) ||
                                    UserTypeIsMoreDerived(bOwner, aOwner)
                            )
                    }
                    if !a.IsUser && !b.IsUser {
                        return a.ClrOwner is {} aClrOwner &&
                            b.ClrOwner is {} bClrOwner &&
                            (
                                ClrSymbolicTypeInheritsOrEquals(aClrOwner, bClrOwner) ||
                                    ClrSymbolicTypeInheritsOrEquals(bClrOwner, aClrOwner)
                            )
                    }
                    let uOwner = if a.IsUser { a.Owner } else { b.Owner }
                    let cDecl = if a.IsUser { b.ClrDecl } else { a.ClrDecl }
                    let cOwner = if a.IsUser { b.ClrOwner } else { a.ClrOwner }
                    return uOwner is {} userOwner &&
                        cDecl is {} clrDecl &&
                        UserConstraintHidesClrMember(userOwner, clrDecl, cOwner)
                }
                for entry in origins {
                    let otherSynth = entry.Key
                    if object.ReferenceEquals(otherSynth, selected) ||
                        otherSynth.Parameters.Length == 0 ||
                        !RefCapabilities.IsReadOnlyParameterKind(otherSynth.Parameters[0].RefKind) {
                        continue
                    }
                    let otherOrigin = entry.Value
                    if AreJointOwnersRelated(
                        (origin.IsUser, origin.Owner, origin.ClrDecl, origin.ClrOwner),
                        (otherOrigin.IsUser, otherOrigin.Owner, otherOrigin.ClrDecl, otherOrigin.ClrOwner)
                    ) {
                        continue
                    }
                    let normParams = ImmutableArray.CreateBuilder[ParameterSymbol](otherSynth.Parameters.Length)
                    for var pi = 0; pi < otherSynth.Parameters.Length; pi++ {
                        let op = otherSynth.Parameters[pi]
                        let np = if pi == 0 { ParameterSymbol(op.Name, op.Type, refKind: RefKind.None) } else { op }
                        if pi == 0 && op.HasExplicitDefaultValue {
                            np.SetExplicitDefaultValue(op.ExplicitDefaultValue)
                        }
                        normParams.Add(np)
                    }
                    let normalizedOther = FunctionSymbol(otherSynth.Name, normParams.MoveToImmutable(), otherSynth.Type)
                    let pairWinner = overloads.SelectBestInstanceOverload(
                        ImmutableArray.Create[FunctionSymbol](selected, normalizedOther),
                        1,
                        argumentNames: default(ImmutableArray[string]),
                        idxArgs,
                        out var pairAmbiguous,
                        out _
                    )
                    if pairAmbiguous || !object.ReferenceEquals(pairWinner, selected) {
                        ambiguous = true
                        return false
                    }
                }
            }
            winnerIsUser = origin.IsUser
            winnerIndex = origin.Index
            return true
        }
        if !ambiguous {
            ambiguous = true
        }
        return false
    }

    /// Resolves a native indexer read through any constrained type-parameter bound (source interface,
    /// source class, imported CLR interface, imported CLR class, or transitive type-parameter bound)
    /// jointly across source and CLR constraints before extension indexer fallback (#6388).
    private func TryBindConstrainedTypeParameterIndexerRead(
        tpIndexTarget TypeParameterSymbol,
        target BoundExpression,
        nativeTarget BoundExpression,
        indexValue BoundExpression,
        indexSyntax SyntaxNode?,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?,
        out clrIndexerOutcome ClrIndexerResolutionOutcome,
        deferUserNoApplicable bool,
        out deferredUserNoApplicable bool
    ) bool {
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tpIndexTarget, userConstraints, clrConstraints)
        return TryBindJointNativeSingleArgIndexerRead(
            tpIndexTarget,
            userConstraints,
            clrConstraints,
            target,
            nativeTarget,
            indexValue,
            indexSyntax,
            targetLocation,
            capturedReceiverAddress,
            out result,
            out clrIndexerOutcome,
            deferUserNoApplicable,
            out deferredUserNoApplicable
        )
    }

    private func TryBindJointNativeSingleArgIndexerRead(
        tpIndexTarget TypeParameterSymbol?,
        userConstraints List[TypeSymbol],
        clrConstraints List[(Symbol TypeSymbol, RuntimeType Type)],
        target BoundExpression,
        nativeTarget BoundExpression,
        indexValue BoundExpression,
        indexSyntax SyntaxNode?,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?,
        out clrIndexerOutcome ClrIndexerResolutionOutcome,
        deferUserNoApplicable bool,
        out deferredUserNoApplicable bool
    ) bool {
        result = nil
        clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneFound
        deferredUserNoApplicable = false
        if userConstraints.Count == 0 && clrConstraints.Count == 0 {
            return false
        }
        let indexLocation = indexSyntax?.Location ?? indexValue.Syntax?.Location ?? targetLocation
        let singleIndexSyntax = indexSyntax as ExpressionSyntax
        let idxArgs = ImmutableArray.Create(indexValue)
        let visibleUsers = CollectApplicableConstrainedUserIndexers(userConstraints, idxArgs, out var anyVisibleUser)
        let userJointMeta = List[(Owner TypeSymbol, Synthetic FunctionSymbol, Applicable bool, Index int32)](
            visibleUsers.Count
        )
        for var i = 0; i < visibleUsers.Count; i++ {
            let u = visibleUsers[i]
            userJointMeta.Add((u.Owner, u.Synthetic, u.Applicable, i))
        }
        let resolvedClrs = List[
            (Symbol TypeSymbol, RuntimeType Type, Property PropertyInfo, Synthetic FunctionSymbol, AllowProt bool)
        ]()
        let clrJointMeta = List[
            (Symbol TypeSymbol, Property PropertyInfo, Synthetic FunctionSymbol, Applicable bool, Index int32)
        ]()
        var anyVisibleClr = false
        for clrEntry in clrConstraints {
            let clrConstraint = clrEntry.Symbol
            let clrConstraintType = clrEntry.RuntimeType
            let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrConstraintType, target)
            let clrMatches = this.memberLookup.CollectApplicableSingleArgClrIndexers(
                clrConstraint,
                clrConstraintType,
                indexValue,
                fromDerivedType: allowProtectedIndexer,
                out var constraintHasVisible,
                out var missingRef
            )
            if missingRef != nil {
                this.memberLookup.LastMissingIndexerReference = missingRef
                clrIndexerOutcome = ClrIndexerResolutionOutcome.MissingAssemblyReference
                return false
            }
            if constraintHasVisible {
                anyVisibleClr = true
            }
            for m in clrMatches {
                let cIdx = resolvedClrs.Count
                resolvedClrs.Add((clrConstraint, clrConstraintType, m.Property, m.Synthetic, allowProtectedIndexer))
                clrJointMeta.Add((clrConstraint, m.Property, m.Synthetic, m.Applicable, cIdx))
            }
        }
        if TrySelectJointConstrainedIndexerWinner(
            userJointMeta,
            clrJointMeta,
            idxArgs,
            out var readWinnerIsUser,
            out var readWinnerIndex,
            out var jointReadAmbiguous,
            out var soleInapplicableUserIndex,
            out var anySurvivingReadClr
        ) {
            if readWinnerIsUser {
                let u = visibleUsers[readWinnerIndex]
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let srcRef = CaptureCountedReceiver(
                    nativeTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let userReadReceiver = if tpIndexTarget != nil {
                    srcRef
                } else {
                    ViewIndexerReceiver(srcRef, u.View, targetLocation)
                }
                let read = BindUserIndexerRead(
                    userReadReceiver,
                    u.Indexer,
                    u.Sub,
                    (i int32, parameterType TypeSymbol) -> {
                        let parameter = u.Indexer.Parameters[i]
                        let argExpr = if parameter.IsVariadic {
                            idxArgs[i]
                        } else {
                            RebindSingleUserIndexerArgument(idxArgs[i], singleIndexSyntax, parameterType)
                        }
                        return BindConstrainedUserIndexerArgument(
                            indexLocation,
                            argExpr,
                            singleIndexSyntax,
                            parameter,
                            parameterType,
                            i
                        )
                    },
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: u.Constraint,
                    constrainedReceiverTypeParameter: tpIndexTarget,
                    constrainedInterfaceType: if tpIndexTarget != nil {
                        u.View ?? u.Constraint
                    } else {
                        default(TypeSymbol?)
                    },
                    indexSyntaxAt: (_ int32) -> singleIndexSyntax
                )
                result = if statements.Count > 0 {
                    BoundBlockExpression(indexSyntax, statements.ToImmutable(), read){IsSyntheticCapture = true}
                } else {
                    read
                }
                return true
            }
            let c = resolvedClrs[readWinnerIndex]
            if TryReportMissingApplicableInstanceIndexer(
                indexLocation,
                target,
                c.RuntimeType,
                1,
                maxLevel: c.Property.DeclaringType
            ) {
                result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                return true
            }
            if GetVisibleGetter(c.Property, fromDerivedType: c.AllowProt) == nil {
                if GetVisibleGetter(c.Property, fromDerivedType: true) != nil &&
                    CanReportProtectedClrInstanceAccess(c.Property.DeclaringType, target) &&
                    !c.AllowProt {
                    Diagnostics.ReportProtectedMemberInaccessible(
                        targetLocation,
                        c.Property.Name,
                        ClrTypeDisplayName(c.Property.DeclaringType ?? c.RuntimeType)
                    )
                } else {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                }
                result = BoundErrorExpression.WithFailedOperands(target, indexValue)
                return true
            }
            let elementType = MemberLookup.GetClrPropertyTypeSymbol(c.Symbol, c.Property)
            let declaringOwner = if tpIndexTarget != nil {
                MemberLookup.GetClrMemberDeclaringTypeSymbol(c.Symbol, c.Property)
            } else {
                default(TypeSymbol?)
            }
            let convertedIdxArgs = BindClrIndexerArguments(
                c.Symbol,
                c.Property,
                idxArgs,
                indexLocation,
                singleIndexSyntax: singleIndexSyntax
            )
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let srcRef = CaptureCountedReceiver(
                nativeTarget,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let clrReadTarget = if tpIndexTarget != nil {
                srcRef
            } else {
                ViewConcreteClrInterfaceReceiver(srcRef, c.Symbol, targetLocation)
            }
            let read = ConversionClassifier.AutoDereferenceRefReturn(
                BoundClrIndexExpression(
                    nil,
                    clrReadTarget,
                    c.Property,
                    convertedIdxArgs,
                    elementType,
                    tpIndexTarget,
                    declaringOwner
                )
            )
            result = if statements.Count > 0 {
                BoundBlockExpression(indexSyntax, statements.ToImmutable(), read){IsSyntheticCapture = true}
            } else {
                read
            }
            return true
        }
        if jointReadAmbiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(indexLocation, "this[]")
            result = BoundErrorExpression.WithFailedOperands(target, indexValue)
            return true
        }
        if anyVisibleClr || anySurvivingReadClr {
            clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneApplicable
        }
        if soleInapplicableUserIndex >= 0 {
            let fallbackUser = visibleUsers[soleInapplicableUserIndex]
            if !deferUserNoApplicable {
                if TryBindImportedExtensionIndexerRead(
                    target,
                    ImmutableArray.Create(indexLocation),
                    idxArgs,
                    targetLocation,
                    out var extReadFallback,
                    out _,
                    capturedReceiverAddress
                ) {
                    result = extReadFallback
                    return true
                }
                result = BindUserIndexerRead(
                    nativeTarget,
                    fallbackUser.Indexer,
                    fallbackUser.Sub,
                    (i int32, parameterType TypeSymbol) -> BindConstrainedUserIndexerArgument(
                        indexLocation,
                        idxArgs[i],
                        singleIndexSyntax,
                        fallbackUser.Indexer.Parameters[i],
                        parameterType,
                        i
                    ),
                    targetLocation,
                    writtenArgumentCount: 1,
                    receiverTypeOverride: fallbackUser.Constraint,
                    constrainedReceiverTypeParameter: tpIndexTarget,
                    constrainedInterfaceType: fallbackUser.View ?? fallbackUser.Constraint,
                    indexSyntaxAt: (_ int32) -> singleIndexSyntax
                )
                return true
            }
            deferredUserNoApplicable = true
        } else if anyVisibleUser {
            deferredUserNoApplicable = true
        }
        if deferredUserNoApplicable && !deferUserNoApplicable {
            if TryBindImportedExtensionIndexerRead(
                target,
                ImmutableArray.Create(indexLocation),
                idxArgs,
                targetLocation,
                out var extReadFallback2,
                out _,
                capturedReceiverAddress
            ) {
                result = extReadFallback2
                return true
            }
            Diagnostics.ReportNoApplicableOverload(indexLocation, "this[]")
            result = BoundErrorExpression.WithFailedOperands(target, indexValue)
            return true
        }
        return false
    }

    /// Resolves a native indexer write through any constrained type-parameter bound (source interface,
    /// source class, imported CLR interface, imported CLR class, or transitive type-parameter bound)
    /// before extension indexer fallback, preserving constrained native dispatch (#6388).
    private func TryBindConstrainedTypeParameterIndexerWrite(
        tpIndexTarget TypeParameterSymbol,
        variable VariableSymbol,
        target BoundExpression,
        liveWriteTarget BoundExpression,
        useLiveExpressionTarget bool,
        targetType TypeSymbol,
        indexSyntax ExpressionSyntax,
        indexValue BoundExpression,
        bindValue(TypeSymbol) -> BoundExpression,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        diagnosticLocation TextLocation,
        isReadOnlyReceiver bool,
        capturedReceiverAddress BoundExpression?,
        applyNarrowingToArgs bool,
        @NotNullWhen(true) out result BoundExpression?,
        out clrIndexerOutcome ClrIndexerResolutionOutcome,
        deferUserNoApplicable bool,
        out deferredUserNoApplicable bool
    ) bool {
        let userConstraints = List[TypeSymbol]()
        let clrConstraints = List[(Symbol TypeSymbol, RuntimeType Type)]()
        CollectConstrainedIndexerConstraints(tpIndexTarget, userConstraints, clrConstraints)
        return TryBindJointNativeSingleArgIndexerWrite(
            tpIndexTarget,
            userConstraints,
            clrConstraints,
            variable,
            target,
            liveWriteTarget,
            useLiveExpressionTarget,
            targetType,
            indexSyntax,
            indexValue,
            bindValue,
            valueSyntax,
            boundValueOverride,
            diagnosticLocation,
            isReadOnlyReceiver,
            capturedReceiverAddress,
            applyNarrowingToArgs,
            out result,
            out clrIndexerOutcome,
            deferUserNoApplicable,
            out deferredUserNoApplicable
        )
    }

    private func TryBindJointNativeSingleArgIndexerWrite(
        tpIndexTarget TypeParameterSymbol?,
        userConstraints List[TypeSymbol],
        clrConstraints List[(Symbol TypeSymbol, RuntimeType Type)],
        variable VariableSymbol,
        target BoundExpression,
        liveWriteTarget BoundExpression,
        useLiveExpressionTarget bool,
        targetType TypeSymbol,
        indexSyntax ExpressionSyntax,
        indexValue BoundExpression,
        bindValue(TypeSymbol) -> BoundExpression,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        diagnosticLocation TextLocation,
        isReadOnlyReceiver bool,
        capturedReceiverAddress BoundExpression?,
        applyNarrowingToArgs bool,
        @NotNullWhen(true) out result BoundExpression?,
        out clrIndexerOutcome ClrIndexerResolutionOutcome,
        deferUserNoApplicable bool,
        out deferredUserNoApplicable bool
    ) bool {
        result = nil
        clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneFound
        deferredUserNoApplicable = false
        if userConstraints.Count == 0 && clrConstraints.Count == 0 {
            return false
        }
        let idxArgs = ImmutableArray.Create(indexValue)
        let BindConstrainedUserWrite = func(
            userConstraint TypeSymbol,
            userIndexer PropertySymbol,
            writeSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
            resolvedWriteArguments ImmutableArray[BoundExpression],
            writeView TypeSymbol?,
            wasSingle bool
        ) BoundExpression {
            let constrainedOwner TypeSymbol? = if tpIndexTarget != nil {
                writeView ?? userConstraint
            } else {
                default(TypeSymbol?)
            }
            let parameterType = SubstituteIndexerType(userIndexer.Parameters[0].Type, writeSubstitution)
            let argExpr = if wasSingle && !userIndexer.Parameters[0].IsVariadic {
                RebindSingleUserIndexerArgument(resolvedWriteArguments[0], indexSyntax, parameterType)
            } else {
                resolvedWriteArguments[0]
            }
            if userIndexer.SetterSymbol != nil {
                if isReadOnlyReceiver {
                    Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                    return BoundErrorExpression(indexSyntax)
                }
                let elementType = SubstituteIndexerType(
                    userIndexer.SetterSymbol!!.Parameters[^1].Type,
                    writeSubstitution
                )
                let convertedIndex = BindConstrainedUserIndexerArgument(
                    indexSyntax.Location,
                    argExpr,
                    indexSyntax,
                    userIndexer.Parameters[0],
                    parameterType,
                    0
                )
                if applyNarrowingToArgs {
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedIndex)
                }
                let value = bindValue(elementType)
                if !CheckUserIndexerAccessibility(
                    userIndexer,
                    requireGetter: false,
                    requireSetter: true,
                    diagnosticLocation
                ) {
                    return BoundErrorExpression(nil)
                }
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let capturedTarget = CaptureUserIndexerWriteReceiver(
                    liveWriteTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let userWriteTarget = if tpIndexTarget != nil {
                    capturedTarget
                } else {
                    ViewIndexerReceiver(capturedTarget, writeView, diagnosticLocation)
                }
                let indexRead = CaptureUserIndexerArgument(convertedIndex, statements)
                let resultName = "<idxAsnValue${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
                let valLocal = LocalVariableSymbol(resultName, isReadOnly: true, elementType)
                $scope.TryDeclareVariable(valLocal)
                let valRead = BoundVariableExpression(nil, valLocal)
                let call = BoundUserInstanceCallExpression(
                    nil,
                    userWriteTarget,
                    userIndexer.SetterSymbol!!,
                    TrailingIndexerDefaults(
                        userIndexer,
                        1,
                        writeSubstitution,
                        diagnosticLocation,
                        (_ int32) -> indexSyntax
                    )
                        .Insert(0, indexRead)
                        .Add(valRead),
                    TypeSymbol.Void,
                    tpIndexTarget,
                    constrainedOwner
                )
                statements.Add(BoundVariableDeclaration(nil, valLocal, value))
                statements.Add(BoundExpressionStatement(nil, call))
                return BoundBlockExpression(nil, statements.ToImmutable(), valRead)
            }
            if userIndexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} refIndexerGetter {
                let refElementType = SubstituteIndexerType(refIndexerGetter.Type, writeSubstitution)
                let convertedIndex = BindConstrainedUserIndexerArgument(
                    indexSyntax.Location,
                    argExpr,
                    indexSyntax,
                    userIndexer.Parameters[0],
                    parameterType,
                    0
                )
                if applyNarrowingToArgs {
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedIndex)
                }
                if !CheckUserIndexerAccessibility(
                    userIndexer,
                    requireGetter: true,
                    requireSetter: false,
                    diagnosticLocation
                ) {
                    return BoundErrorExpression(nil)
                }
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let capturedTarget = CaptureUserIndexerWriteReceiver(
                    liveWriteTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let userRefTarget = if tpIndexTarget != nil {
                    capturedTarget
                } else {
                    ViewIndexerReceiver(capturedTarget, writeView, diagnosticLocation)
                }
                let refGetCall = BoundUserInstanceCallExpression(
                    nil,
                    userRefTarget,
                    refIndexerGetter,
                    TrailingIndexerDefaults(
                        userIndexer,
                        1,
                        writeSubstitution,
                        diagnosticLocation,
                        (_ int32) -> indexSyntax
                    ).Insert(0, convertedIndex),
                    refElementType,
                    tpIndexTarget,
                    constrainedOwner
                )
                ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refGetCall)
                let refValue = bindValue(refElementType)
                return BindRefReturnIndexerAssignment(
                    diagnosticLocation,
                    BoundAddressOfExpression(nil, refGetCall, unmanaged: false),
                    refValue,
                    statements
                )
            }
            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
            return BoundErrorExpression(nil)
        }
        let visibleWriteUsers = CollectApplicableConstrainedUserIndexers(
            userConstraints,
            idxArgs,
            out var anyVisibleWriteUser
        )
        let writeUserJointMeta = List[(Owner TypeSymbol, Synthetic FunctionSymbol, Applicable bool, Index int32)](
            visibleWriteUsers.Count
        )
        for var i = 0; i < visibleWriteUsers.Count; i++ {
            let u = visibleWriteUsers[i]
            writeUserJointMeta.Add((u.Owner, u.Synthetic, u.Applicable, i))
        }
        let resolvedWriteClrs = List[
            (Symbol TypeSymbol, RuntimeType Type, Property PropertyInfo, Synthetic FunctionSymbol, AllowProt bool)
        ]()
        let writeClrJointMeta = List[
            (Symbol TypeSymbol, Property PropertyInfo, Synthetic FunctionSymbol, Applicable bool, Index int32)
        ]()
        var anyVisibleWriteClr = false
        for clrEntry in clrConstraints {
            let clrConstraint = clrEntry.Symbol
            let clrConstraintType = clrEntry.RuntimeType
            let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrConstraintType, target)
            let clrMatches = this.memberLookup.CollectApplicableSingleArgClrIndexers(
                clrConstraint,
                clrConstraintType,
                indexValue,
                fromDerivedType: allowProtectedIndexer,
                out var constraintHasVisible,
                out var missingRef
            )
            if missingRef != nil {
                this.memberLookup.LastMissingIndexerReference = missingRef
                clrIndexerOutcome = ClrIndexerResolutionOutcome.MissingAssemblyReference
                return false
            }
            if constraintHasVisible {
                anyVisibleWriteClr = true
            }
            for m in clrMatches {
                let cIdx = resolvedWriteClrs.Count
                resolvedWriteClrs.Add(
                    (clrConstraint, clrConstraintType, m.Property, m.Synthetic, allowProtectedIndexer)
                )
                writeClrJointMeta.Add((clrConstraint, m.Property, m.Synthetic, m.Applicable, cIdx))
            }
        }
        if TrySelectJointConstrainedIndexerWinner(
            writeUserJointMeta,
            writeClrJointMeta,
            idxArgs,
            out var writeWinnerIsUser,
            out var writeWinnerIndex,
            out var jointWriteAmbiguous,
            out var soleInapplicableWriteUserIndex,
            out var anySurvivingWriteClr
        ) {
            if writeWinnerIsUser {
                let u = visibleWriteUsers[writeWinnerIndex]
                result = BindConstrainedUserWrite(u.Constraint, u.Indexer, u.Sub, idxArgs, u.View, wasSingle: true)
                return true
            }
            let c = resolvedWriteClrs[writeWinnerIndex]
            if TryReportMissingApplicableInstanceIndexer(
                indexSyntax.Location,
                target,
                c.RuntimeType,
                1,
                maxLevel: c.Property.DeclaringType
            ) {
                if valueSyntax != nil {
                    let _ = BindExpression(valueSyntax)
                }
                result = BoundErrorExpression(nil)
                return true
            }
            if GetVisibleSetter(c.Property, fromDerivedType: c.AllowProt) == nil {
                let refGetter = GetVisibleGetter(c.Property, fromDerivedType: c.AllowProt)
                if refGetter == nil || !refGetter.ReturnType.IsByRef {
                    if GetVisibleSetter(c.Property, fromDerivedType: true) != nil &&
                        CanReportProtectedClrInstanceAccess(c.Property.DeclaringType, target) &&
                        !c.AllowProt {
                        Diagnostics.ReportProtectedMemberInaccessible(
                            diagnosticLocation,
                            c.Property.Name,
                            ClrTypeDisplayName(c.Property.DeclaringType ?? c.RuntimeType)
                        )
                    } else {
                        Diagnostics.ReportTypeNotIndexable(diagnosticLocation, targetType)
                    }
                    result = BoundErrorExpression(nil)
                    return true
                }
                if IsReadOnlyRefReturn(c.Property) {
                    Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, targetType)
                    result = BoundErrorExpression(nil)
                    return true
                }
                let refElementType = MemberLookup.GetClrPropertyTypeSymbol(c.Symbol, c.Property)
                let pointeeType = if refElementType is ByRefTypeSymbol byRefElem {
                    byRefElem.PointeeType
                } else {
                    refElementType
                }
                let declaringOwner = if tpIndexTarget != nil {
                    MemberLookup.GetClrMemberDeclaringTypeSymbol(c.Symbol, c.Property)
                } else {
                    default(TypeSymbol?)
                }
                let convertedArgs = BindClrIndexerArguments(
                    c.Symbol,
                    c.Property,
                    idxArgs,
                    indexSyntax.Location,
                    singleIndexSyntax: indexSyntax
                )
                if applyNarrowingToArgs {
                    for convertedArg in convertedArgs {
                        ApplySubExpressionNarrowingEffects(indexSyntax, convertedArg)
                    }
                }
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                let capturedTarget = CaptureUserIndexerWriteReceiver(
                    liveWriteTarget,
                    statements,
                    alreadyCaptured: capturedReceiverAddress != nil
                )
                let clrRefWriteTarget = if tpIndexTarget != nil {
                    capturedTarget
                } else {
                    ViewConcreteClrInterfaceReceiver(capturedTarget, c.Symbol, diagnosticLocation)
                }
                let refReadExpr = BoundClrIndexExpression(
                    nil,
                    clrRefWriteTarget,
                    c.Property,
                    convertedArgs,
                    refElementType,
                    tpIndexTarget,
                    declaringOwner
                )
                ApplySubExpressionNarrowingEffects(target.Syntax ?? indexSyntax, refReadExpr)
                let refValue = bindValue(pointeeType)
                result = BindRefReturnIndexerAssignment(diagnosticLocation, refReadExpr, refValue, statements)
                return true
            }
            if isReadOnlyReceiver {
                Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                result = BoundErrorExpression(indexSyntax)
                return true
            }
            let elementType = MemberLookup.GetClrPropertyTypeSymbol(c.Symbol, c.Property)
            let declaringOwner = if tpIndexTarget != nil {
                MemberLookup.GetClrMemberDeclaringTypeSymbol(c.Symbol, c.Property)
            } else {
                default(TypeSymbol?)
            }
            let convertedArgs = BindClrIndexerArguments(
                c.Symbol,
                c.Property,
                idxArgs,
                indexSyntax.Location,
                singleIndexSyntax: indexSyntax
            )
            if applyNarrowingToArgs {
                for convertedArg in convertedArgs {
                    ApplySubExpressionNarrowingEffects(indexSyntax, convertedArg)
                }
            }
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let capturedTarget = CaptureUserIndexerWriteReceiver(
                liveWriteTarget,
                statements,
                alreadyCaptured: capturedReceiverAddress != nil
            )
            let clrWriteTarget = if tpIndexTarget != nil {
                capturedTarget
            } else {
                ViewConcreteClrInterfaceReceiver(capturedTarget, c.Symbol, diagnosticLocation)
            }
            let value = bindValue(elementType)
            let assign = if statements.Count > 0 ||
                useLiveExpressionTarget ||
                !object.ReferenceEquals(clrWriteTarget, capturedTarget) {
                BoundClrIndexAssignmentExpression.WithExpressionTarget(
                    nil,
                    clrWriteTarget,
                    c.Property,
                    convertedArgs,
                    value,
                    elementType,
                    tpIndexTarget,
                    declaringOwner
                )
            } else {
                BoundClrIndexAssignmentExpression(
                    nil,
                    variable,
                    c.Property,
                    convertedArgs,
                    value,
                    elementType,
                    tpIndexTarget,
                    declaringOwner
                )
            }
            result = if statements.Count > 0 {
                BoundBlockExpression(nil, statements.ToImmutable(), assign)
            } else {
                assign
            }
            return true
        }
        if jointWriteAmbiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(indexSyntax.Location, "this[]")
            if valueSyntax != nil {
                let _ = BindExpression(valueSyntax)
            }
            result = BoundErrorExpression(indexSyntax)
            return true
        }
        if anyVisibleWriteClr || anySurvivingWriteClr {
            clrIndexerOutcome = ClrIndexerResolutionOutcome.NoneApplicable
        }
        if soleInapplicableWriteUserIndex >= 0 {
            let fallbackUser = visibleWriteUsers[soleInapplicableWriteUserIndex]
            if !deferUserNoApplicable {
                let isIndexOrRangeWrite = MemberLookupHandleQueries.IsWellKnownSystemIndex(idxArgs[0].Type) ||
                    MemberLookupHandleQueries.IsWellKnownSystemRange(idxArgs[0].Type)
                if isIndexOrRangeWrite &&
                    TryBindImportedExtensionIndexerWrite(
                        target,
                        ImmutableArray.Create(indexSyntax.Location),
                        idxArgs,
                        valueSyntax,
                        boundValueOverride,
                        diagnosticLocation,
                        isReadOnlyReceiver,
                        capturedReceiverAddress,
                        out var extWriteFallback,
                        out _
                    ) {
                    result = extWriteFallback
                    return true
                }
                result = BindConstrainedUserWrite(
                    fallbackUser.Constraint,
                    fallbackUser.Indexer,
                    fallbackUser.Sub,
                    idxArgs,
                    fallbackUser.View,
                    wasSingle: true
                )
                return true
            }
            deferredUserNoApplicable = true
        } else if anyVisibleWriteUser {
            deferredUserNoApplicable = true
        }
        if deferredUserNoApplicable && !deferUserNoApplicable {
            if TryBindImportedExtensionIndexerWrite(
                target,
                ImmutableArray.Create(indexSyntax.Location),
                idxArgs,
                valueSyntax,
                boundValueOverride,
                diagnosticLocation,
                isReadOnlyReceiver,
                capturedReceiverAddress,
                out var extWriteFallback2,
                out _
            ) {
                result = extWriteFallback2
                return true
            }
            Diagnostics.ReportNoApplicableOverload(indexSyntax.Location, "this[]")
            if valueSyntax != nil {
                let _ = BindExpression(valueSyntax)
            }
            result = BoundErrorExpression(nil)
            return true
        }
        return false
    }

    /// Binds a constrained user-indexer argument while enforcing explicit `ref`/`out`/`in` modifier
    /// compatibility (matching `BindUserIndexerArgument`), so `out n` cannot silently bind to `in i` (#6388).
    private func BindConstrainedUserIndexerArgument(
        location TextLocation,
        argExpr BoundExpression,
        argSyntax ExpressionSyntax?,
        parameter ParameterSymbol,
        parameterType TypeSymbol,
        argumentIndex int32
    ) BoundExpression {
        let rawSyntax = argSyntax ?? argExpr.Syntax
        if rawSyntax is RefArgumentExpressionSyntax refArgument {
            let argumentRefKind = Binder.GetRefKindFromModifier(refArgument.RefKindModifier)
            if !RefCapabilities.IsCompatibleArgumentRefKind(parameter.RefKind, argumentRefKind) {
                Diagnostics.ReportRefKindMismatch(
                    location,
                    argumentIndex + 1,
                    parameter.Name,
                    Binder.RefKindToString(parameter.RefKind),
                    Binder.RefKindToString(argumentRefKind)
                )
                return BoundErrorExpression(rawSyntax)
            }
        }
        if parameter.IsVariadic {
            return PackUserIndexerArguments(rawSyntax, ImmutableArray.Create(argExpr), 0, parameter, parameterType)
        }
        return conversions.BindCallArgumentWithRefKind(location, argExpr, parameterType, parameter, argumentIndex + 1)
    }

    /// Shared applicability check for `TryResolveUserIndexer`'s single-candidate fast path, honoring
    /// by-ref storage matching, target-typed `default`, interpolated strings targeting `FormattableString`,
    /// implicit conversions, constant integer narrowing, and user-defined implicit conversions before
    /// considering imported extension indexer fallbacks (#6388).
    private func IsSingleUserIndexerArgumentApplicable(
        indexArg BoundExpression,
        param ParameterSymbol,
        paramType TypeSymbol
    ) bool {
        if indexArg.Syntax is RefArgumentExpressionSyntax refArgSyntax {
            let explicitRefKind = Binder.GetRefKindFromModifier(refArgSyntax.RefKindModifier)
            if explicitRefKind != RefKind.None && explicitRefKind != param.RefKind {
                return false
            }
        }
        if indexArg.Type is ByRefTypeSymbol {
            if param.RefKind == RefKind.None {
                return false
            }
            if ByRefStorageMatching.TryGetStorageType(indexArg) is {} storageType {
                return ByRefStorageMatching.IsApplicableStorage(indexArg, storageType, paramType, param.RefKind)
            }
            return true
        }
        if param.RefKind != RefKind.None && !RefCapabilities.IsReadOnlyParameterKind(param.RefKind) {
            return false
        }
        if indexArg is BoundDefaultExpression && indexArg.Type == TypeSymbol.Error {
            return true
        }
        if indexArg.Syntax is InterpolatedStringExpressionSyntax && IsFormattableStringTargetType(paramType) {
            return true
        }
        let conversion = conversions.ClassifyArgumentConversion(indexArg, paramType)
        if conversion.Exists && (conversion.IsImplicit || conversion.IsIdentity) {
            return true
        }
        if ExpressionBinder.IsImplicitConstantNarrowingArgument(indexArg, paramType) {
            return true
        }
        return conversions.CanApplyUserDefinedImplicitArgumentConversion(indexArg, paramType)
    }

    private func TryFindInstanceCountProperty(
        structReceiver StructSymbol,
        name string,
        @NotNullWhen(true) out property PropertySymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        for c in structReceiver.GetHierarchy() {
            for p in c.Properties {
                if !p.IsStatic && !p.IsIndexer && !p.HasExplicitInterfaceClause && p.Name == name {
                    property = p
                    declaringType = c
                    return true
                }
            }
        }
        if TypeMemberModel.TryGetProperty(structReceiver, name, out var inheritedProp, out var inheritedOwner) &&
            inheritedProp != nil &&
            !inheritedProp.IsStatic &&
            !inheritedProp.IsIndexer &&
            !inheritedProp.HasExplicitInterfaceClause &&
            inheritedOwner != nil {
            property = inheritedProp
            declaringType = inheritedOwner
            return true
        }
        property = nil
        declaringType = nil
        return false
    }

    private func TryBuildCountedReceiverLength(
        receiver BoundExpression,
        clrLengthMember MemberInfo,
        location TextLocation,
        syntax SyntaxNode?,
        @NotNullWhen(true) out lengthExpr BoundExpression?,
        applyLengthEffects bool = true
    ) bool {
        if receiver.Type is StructSymbol structReceiver {
            let names = if string.Equals(clrLengthMember.Name, "Length", StringComparison.Ordinal) {
                []string{"Length"}
            } else {
                []string{"Length", "Count"}
            }
            for name in names {
                if TryFindInstanceCountProperty(structReceiver, name, out var prop, out var propOwner) &&
                    SubstituteIndexerType(prop.Type, LevelSubstitution(propOwner, outer: nil)) == TypeSymbol.Int32 {
                    if !prop.HasGetter {
                        Diagnostics.ReportCannotAssign(location, name)
                        lengthExpr = nil
                        return false
                    }
                    if !AccessibilityChecker.IsAccessible(prop.GetterAccessibility, propOwner, this.function) {
                        Diagnostics.ReportMemberInaccessible(
                            location,
                            prop.Name,
                            propOwner.Name,
                            prop.GetterAccessibility
                        )
                        lengthExpr = nil
                        return false
                    }
                    let propAccess = BoundPropertyAccessExpression(
                        syntax,
                        receiver,
                        structReceiver,
                        prop,
                        TypeSymbol.Int32
                    )
                    if applyLengthEffects {
                        ApplySubExpressionNarrowingEffects(syntax, propAccess)
                    }
                    lengthExpr = propAccess
                    return true
                }
            }
        }
        let clrAccess = BoundClrPropertyAccessExpression(syntax, receiver, clrLengthMember, TypeSymbol.Int32)
        if applyLengthEffects {
            ApplySubExpressionNarrowingEffects(syntax, clrAccess)
        }
        lengthExpr = clrAccess
        return true
    }

    // Issue #6402: a direct `System.Index(c, true)` with a non-negative int32
    // constant cannot throw, so `length - c` preserves `length` evaluation and
    // matches `Index.GetOffset`. From-start indices stay on `Index.GetOffset`
    // so counted receivers still evaluate `Length`/`Count`.
    private func TryGetNonNegativeConstantFromEndIndex(indexValue BoundExpression, out constantOffset int32) bool {
        if indexValue is BoundClrConstructorCallExpression ctor &&
            MemberLookupHandleQueries.IsWellKnownSystemIndex(ctor.Type) &&
            ctor.Arguments.Length == 2 &&
            TryGetNonNegativeConstantInt32(ctor.Arguments[0], out var offset) &&
            ctor.Arguments[1] is BoundLiteralExpression{Value: true} {
            constantOffset = offset
            return true
        }
        constantOffset = 0
        return false
    }

    private func TryGetNonNegativeConstantInt32(expr BoundExpression, out value int32) bool {
        if expr is BoundLiteralExpression{Value: int32 lit} && lit >= 0 {
            value = lit
            return true
        }
        if expr is BoundVariableExpression{
            Variable: LocalVariableSymbol{IsConst: true, ConstantValue: int32 localConst}
        } &&
            localConst >= 0 {
            value = localConst
            return true
        }
        value = 0
        return false
    }

    // Issue #6402: reuse a local or parameter directly when the offset is a
    // non-negative constant and the receiver's length lookup is pure.
    private func CanReuseCountedIndexReceiverWithoutSpill(target BoundExpression, allowCountedClr bool) bool {
        if target is not BoundVariableExpression{NarrowedType: nil, Variable: LocalVariableSymbol or ParameterSymbol} {
            return false
        }
        if !allowCountedClr {
            return true
        }
        if target.Type == TypeSymbol.String {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(target.Type, out var defName) &&
            ConversionMetadataHelpers.IsCoreLibrarySymbol(target.Type) {
            return defName is "System.Span`1" or "System.ReadOnlySpan`1"
        }
        return false
    }

    private func BuildSystemIndexOffset(
        indexValue BoundExpression,
        length BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        location TextLocation? = nil
    ) BoundExpression {
        if (location ?? indexValue.Syntax?.Location) is {} selectedLocation {
            length.RecordSelectedUseSites(binderCtx.UseSiteSelections(selectedLocation))
        }
        if TryGetNonNegativeConstantFromEndIndex(indexValue, out var constantOffset) {
            let subtractOp = BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.Int32, TypeSymbol.Int32)!!
            return BoundBinaryExpression(nil, length, subtractOp, BoundLiteralExpression(nil, constantOffset))
        }
        let indexLocal = DeclareRangeTemp("index", indexValue.Type, indexValue, statements)
        // System.Index always declares the exact GetOffset(int) instance method.
        let getOffset = typeof(Index).GetMethod("GetOffset", []Type{typeof(int32)})!!
        return BoundImportedInstanceCallExpression(
            nil,
            BoundVariableExpression(nil, indexLocal),
            getOffset,
            TypeSymbol.Int32,
            ImmutableArray.Create(length)
        )
    }

    // `length - n` for a from-end index `^n`.
    private func MakeFromEndOffset(fromEnd FromEndIndexExpressionSyntax, lengthExpr BoundExpression) BoundExpression {
        let offset = conversions.BindConversion(fromEnd.Operand, TypeSymbol.Int32)
        let subtractOp = BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.Int32, TypeSymbol.Int32)!!
        return BoundBinaryExpression(nil, lengthExpr, subtractOp, offset)
    }

    private func BindRangeSlice(
        target BoundExpression,
        $range RangeExpressionSyntax,
        targetLocation TextLocation,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        if target is BoundErrorExpression || target.Type == TypeSymbol.Error || target.Type == nil {
            let error = BoundErrorExpression.WithFailedOperands(target)
            if $range.LowerBound != nil {
                error.KeepOperands(BindExpression($range.LowerBound))
            }
            if $range.UpperBound != nil {
                error.KeepOperands(BindExpression($range.UpperBound))
            }
            return error
        }
        if NativeSliceTypes.TryGetElement(target.Type, out _, out _) {
            return BindNativeSliceRange(target, $range)
        }
        let arrayElement TypeSymbol? = GetArraySliceElementType(target.Type)
        if arrayElement != nil {
            return BindArraySlice(target, $range, arrayElement)
        }
        if target.Type == TypeSymbol.String {
            return BindStringSlice(target, $range)
        }
        let clrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol structSliceTarget {
                    GetInheritedClrBaseType(structSliceTarget)
                } else {
                    default(Type?)
                }
            )
        if target.Type is StructSymbol or InterfaceSymbol {
            if TryResolveConcreteExactIndexer(
                target.Type,
                clrType,
                target,
                typeof(Range),
                out var exactRangeUser,
                out var exactRangeClr,
                out var userRangeAmbiguous
            ) {
                let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                if exactRangeUser is {} eru {
                    let boundRangeIdx = eru.Indexer
                    let rangeValue = BuildSystemRangeValue($range)
                    return BindUserIndexerRead(
                        ViewIndexerReceiver(nativeTarget, eru.View, targetLocation),
                        boundRangeIdx,
                        eru.Sub,
                        (i int32, parameterType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                            $range.Location,
                            rangeValue,
                            parameterType,
                            boundRangeIdx.Parameters[i],
                            i + 1
                        ),
                        targetLocation,
                        writtenArgumentCount: 1,
                        receiverTypeOverride: target.Type,
                        indexSyntaxAt: (_ int32) -> $range
                    )
                }
                let erc = exactRangeClr!!
                let allowProt = IsFamilyAccessibleClrMember(erc.Property.DeclaringType, target)
                if GetVisibleGetter(erc.Property, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression.WithFailedOperands(target)
                }
                return BindRangeIndexerSlice(
                    ViewConcreteClrInterfaceReceiver(nativeTarget, erc.Symbol, targetLocation),
                    $range,
                    erc.Property,
                    erc.Symbol
                )
            }
            if userRangeAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution($range.Location, "this[]")
                return BoundErrorExpression.WithFailedOperands(target)
            }
        }
        if clrType != nil {
            let allowProtectedRange = IsFamilyAccessibleClrMember(clrType, target)
            if !(target.Type is StructSymbol or InterfaceSymbol) &&
                TryFindRangeIndexer(
                    clrType,
                    out var rangeIndexer,
                    out var rangeIndexerAmbiguous,
                    fromDerivedType: allowProtectedRange,
                    receiverSymbol: target.Type
                ) {
                let allowProt = IsFamilyAccessibleClrMember(rangeIndexer.DeclaringType, target)
                if GetVisibleGetter(rangeIndexer, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression.WithFailedOperands(target)
                }
                return BindRangeIndexerSlice(
                    ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress),
                    $range,
                    rangeIndexer
                )
            }
            if !(target.Type is StructSymbol or InterfaceSymbol) && rangeIndexerAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution($range.Location, "this[]")
                return BoundErrorExpression($range)
            }
        }
        // Issue #6388: probe applicable native indexers convertible from `System.Range` (e.g. `this[object]`)
        // AFTER exact `this[Range]` checks (source + CLR) and BEFORE `Length`/`Count` + `Slice(int32, int32)` shapes.
        if !(target.Type is TypeParameterSymbol) &&
            (
                target.Type is StructSymbol or
                    InterfaceSymbol or
                    ImportedTypeSymbol ||
                    target.Type.HasNullabilityAnnotation
            ) {
            let probeDiagMark = Diagnostics.Count
            let preProbeNarrowing = CaptureNarrowingBindSnapshot()
            let probeRangeValue = BuildSystemRangeValue($range)
            if TryBindFallbackNativeOrExtensionIndexRead(
                target,
                probeRangeValue,
                $range,
                targetLocation,
                capturedReceiverAddress,
                out var nativeRangeRead,
                allowExtensions: false
            ) {
                return nativeRangeRead
            }
            Diagnostics.TruncateTo(probeDiagMark)
            RestoreNarrowingBindSnapshot(preProbeNarrowing)
        }
        if clrType != nil && !(target.Type is StructSymbol or InterfaceSymbol) {
            let allowProtectedRangeSlice = IsFamilyAccessibleClrMember(clrType, target)
            if TryFindSliceShape(
                clrType,
                out var lengthMember,
                out var sliceMethod,
                out var sliceShapeAmbiguous,
                out var sliceShapeAmbiguousName,
                fromDerivedType: allowProtectedRangeSlice
            ) {
                return BindSpanLikeSlice(target, $range, lengthMember, sliceMethod)
            }
            if sliceShapeAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution($range.Location, sliceShapeAmbiguousName ?? "Slice")
                return BoundErrorExpression($range)
            }
        }
        // Issue #6388: concrete source classes, structs, and interfaces (including split source/CLR
        // `Length`/`Count` + `Slice(int32, int32)` shapes) take precedence over extension range indexers.
        if target.Type is StructSymbol or InterfaceSymbol {
            let srcRangeUsers = List[TypeSymbol]{target.Type}
            let srcRangeClrs = CollectConcreteSourceClrAncestors(target.Type, clrType)
            if TryResolveConstrainedCountProperty(
                srcRangeUsers,
                srcRangeClrs,
                target,
                out var srcUserCount,
                out var srcClrCount,
                out var srcCountAmbiguous,
                out var srcCountAmbiguousName
            ) {
                if TryResolveConstrainedSliceMethod(
                    srcRangeUsers,
                    srcRangeClrs,
                    target,
                    out var srcUserSlice,
                    out var srcClrSlice,
                    out var srcSliceAmbiguous
                ) {
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                    let capturedTarget = CaptureCountedReceiver(
                        nativeTarget,
                        statements,
                        alreadyCaptured: !object.ReferenceEquals(nativeTarget, target) || capturedReceiverAddress != nil
                    )
                    var lengthReported = false
                    let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> {
                        if srcUserCount != nil {
                            let lenCall = BoundUserInstanceCallExpression(
                                nil,
                                ViewIndexerReceiver(src, srcUserCount.Owner, targetLocation),
                                srcUserCount.Property.GetterSymbol!!,
                                ImmutableArray[BoundExpression].Empty,
                                TypeSymbol.Int32
                            )
                            ApplySubExpressionNarrowingEffects($range, lenCall)
                            return lenCall
                        }
                        if TryBuildCountedReceiverLength(
                            ViewConcreteClrInterfaceReceiver(src, srcClrCount!!.Symbol, targetLocation),
                            srcClrCount!!.Member,
                            targetLocation,
                            $range,
                            out var clrLenExpr
                        ) {
                            return clrLenExpr
                        }
                        lengthReported = true
                        return BoundLiteralExpression(nil, 0)
                    }
                    let (srcRef, startRef, lenRef) = BuildSliceBounds(
                        capturedTarget,
                        $range,
                        lengthOf,
                        statements,
                        reuseCapturedTarget: true
                    )
                    if lengthReported {
                        return BoundErrorExpression($range)
                    }
                    let call BoundExpression = if srcUserSlice is {} us {
                        BoundUserInstanceCallExpression(
                            $range,
                            ViewIndexerReceiver(srcRef, us.Owner, targetLocation),
                            us.Method,
                            ImmutableArray.Create[BoundExpression](startRef, lenRef),
                            us.ReturnType
                        )
                    } else {
                        let cs = srcClrSlice!!
                        let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(cs.Symbol, cs.Method)
                        BoundImportedInstanceCallExpression(
                            $range,
                            ViewConcreteClrInterfaceReceiver(srcRef, cs.Symbol, targetLocation),
                            cs.Method,
                            returnType,
                            ImmutableArray.Create[BoundExpression](startRef, lenRef)
                        )
                    }
                    return BoundBlockExpression($range, statements.ToImmutable(), call)
                }
                if srcSliceAmbiguous {
                    Diagnostics.ReportAmbiguousOverloadResolution($range.Location, "Slice")
                    return BoundErrorExpression($range)
                }
            } else if srcCountAmbiguous {
                let hasCompanionSlice = TryResolveConstrainedSliceMethod(
                    srcRangeUsers,
                    srcRangeClrs,
                    target,
                    out _,
                    out _,
                    out var companionSliceAmb
                ) ||
                    companionSliceAmb
                if hasCompanionSlice {
                    Diagnostics.ReportAmbiguousOverloadResolution($range.Location, srcCountAmbiguousName ?? "Length")
                    return BoundErrorExpression($range)
                }
            }
        }
        // Issue #6388: try constrained type-parameter exact `this[Range]` and `Length`/`Count` + `Slice(int, int)`
        // native shapes before falling back to `this[object]` or imported extension indexers.
        if target.Type is TypeParameterSymbol tpRangeSlice &&
            HasProvenNonNullTypeParameterReceiver(target, tpRangeSlice) &&
            TryBindConstrainedRangeSlice(
                tpRangeSlice,
                target,
                $range,
                targetLocation,
                capturedReceiverAddress,
                out var constrainedRangeSlice
            ) {
            return constrainedRangeSlice
        }
        // Issue #6388: try ordinary native indexers (e.g. `this[object]` via boxing) before falling back to
        // imported C# 15 extension indexers taking `System.Range`.
        let mayHaveFallbackRangeIndexer = target.Type is StructSymbol or
            InterfaceSymbol or
            ImportedTypeSymbol or
            TypeParameterSymbol ||
            target.Type.HasNullabilityAnnotation ||
            this.memberLookup.CollectImportedExtensionIndexers().Count > 0
        if mayHaveFallbackRangeIndexer {
            let diagMark = Diagnostics.Count
            let preRangeNarrowing = CaptureNarrowingBindSnapshot()
            let rangeValue = BuildSystemRangeValue($range)
            if TryBindFallbackNativeOrExtensionIndexRead(
                target,
                rangeValue,
                $range,
                targetLocation,
                capturedReceiverAddress,
                out var fallbackRangeRead
            ) {
                return fallbackRangeRead
            }
            Diagnostics.TruncateTo(diagMark)
            RestoreNarrowingBindSnapshot(preRangeNarrowing)
        }
        Diagnostics.ReportTypeNotSliceable($range.Location, target.Type)
        return BoundErrorExpression.WithFailedOperands(target)
    }

    private func DeclareRangeTemp(
        role string,
        type TypeSymbol,
        initializer BoundExpression,
        statements ImmutableArray[BoundStatement].Builder
    ) LocalVariableSymbol {
        let name = "$$slice_" +
            role +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let local = LocalVariableSymbol(name, isReadOnly: true, type: type)
        $scope.TryDeclareVariable(local)
        statements.Add(BoundVariableDeclaration(nil, local, initializer))
        return local
    }

    // Binds the lower/upper bounds (each optional, each possibly a from-end
    // `^n` marker — issue #1022) as int32 expressions and emits the `src`,
    // source-length, `start`, and `len` temporaries shared by the array,
    // string, and span-like slicing paths. A from-end bound `^n` lowers to
    // `srcLen - n`; an open lower bound is `0` and an open upper bound is
    // `srcLen`. `len = upper - start`.
    private func BuildSliceBounds(
        target BoundExpression,
        $range RangeExpressionSyntax,
        lengthOf(BoundExpression) -> BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        reuseCapturedTarget bool = false
    )(Src BoundExpression, Start BoundExpression, Len BoundExpression) {
        let srcRef BoundExpression = if reuseCapturedTarget {
            target
        } else {
            let srcLocal = DeclareRangeTemp("src", target.Type, target, statements)
            BoundVariableExpression(nil, srcLocal)
        }
        let SrcRef = func() BoundExpression {
            return srcRef
        }
        let lower = BindRangeBound($range.LowerBound, statements)
        let upper = BindRangeBound($range.UpperBound, statements)
        // Compute the source length once after the receiver and written bounds;
        // required for open upper bounds and for any from-end (`^n`) bound, and
        // harmless otherwise.
        let length = lengthOf(SrcRef())
        length.RecordSelectedUseSites(binderCtx.UseSiteSelections($range.Location))
        let srcLenLocal = DeclareRangeTemp("srclen", TypeSymbol.Int32, length, statements)
        let SrcLenRef = func() BoundExpression {
            return BoundVariableExpression(nil, srcLenLocal)
        }
        let lowerBound = BindRangeBoundValue(lower, SrcLenRef, BoundLiteralExpression(nil, 0), statements)
        let startLocal = DeclareRangeTemp("start", TypeSymbol.Int32, lowerBound, statements)
        let startRef = BoundVariableExpression(nil, startLocal)
        let upperBound = BindRangeBoundValue(upper, SrcLenRef, SrcLenRef(), statements)
        let subtractOp = BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.Int32, TypeSymbol.Int32)!!
        let lengthExpr = BoundBinaryExpression(nil, upperBound, subtractOp, startRef)
        let lenLocal = DeclareRangeTemp("len", TypeSymbol.Int32, lengthExpr, statements)
        return (srcRef, BoundVariableExpression(nil, startLocal), BoundVariableExpression(nil, lenLocal))
    }

    // ADR-0187: bind one written range bound exactly once. A `^n` marker keeps
    // its int32 operand and from-end flag so the direct slicing paths can
    // resolve it against the source length; a bound that is already a
    // `System.Index` value (`i..j` over saved indices, `(^1)..`) is kept as an
    // Index; any other bound converts to an int32 from-start offset.
    private func BindRangeBound(
        boundSyntax ExpressionSyntax?,
        statements ImmutableArray[BoundStatement].Builder? = nil
    ) RangeBound? {
        if boundSyntax == nil {
            return nil
        }
        let Capture = func(bound RangeBound) RangeBound {
            if statements == nil || bound.Value is BoundLiteralExpression {
                return bound
            }
            let local = DeclareRangeTemp("bound", bound.Value.Type, bound.Value, statements)
            return RangeBound(BoundVariableExpression(nil, local), bound.FromEnd, bound.IsIndexValue)
        }
        if boundSyntax is FromEndIndexExpressionSyntax fromEnd {
            let convertedFromEnd = conversions.BindConversion(fromEnd.Operand, TypeSymbol.Int32)
            ApplySubExpressionNarrowingEffects(fromEnd.Operand, convertedFromEnd)
            return Capture(RangeBound(convertedFromEnd, FromEnd: true, IsIndexValue: false))
        }
        if (boundSyntax is DefaultExpressionSyntax or InterpolatedStringExpressionSyntax) {
            let convertedSpecial = conversions.BindConversion(boundSyntax, TypeSymbol.Int32)
            ApplySubExpressionNarrowingEffects(boundSyntax, convertedSpecial)
            return Capture(RangeBound(convertedSpecial, FromEnd: false, IsIndexValue: false))
        }
        let bound = BindExpression(boundSyntax)
        if !(bound is BoundErrorExpression) && MemberLookupHandleQueries.IsWellKnownSystemIndex(bound.Type) {
            ApplySubExpressionNarrowingEffects(boundSyntax, bound)
            return Capture(RangeBound(bound, FromEnd: false, IsIndexValue: true))
        }
        let converted = conversions.BindConversion(boundSyntax.Location, bound, TypeSymbol.Int32)
        ApplySubExpressionNarrowingEffects(boundSyntax, converted)
        return Capture(RangeBound(converted, FromEnd: false, IsIndexValue: false))
    }

    // Issue #1022: resolve a bound range bound to an int32 offset. A from-end
    // marker `^n` lowers to `srcLen - n`; an Index value resolves through
    // `Index.GetOffset(srcLen)` (ADR-0187); a missing bound uses
    // <paramref name="defaultValue"/>; otherwise the bound is the plain value.
    private func BindRangeBoundValue(
        bound RangeBound?,
        srcLenRef() -> BoundExpression,
        defaultValue BoundExpression,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundExpression {
        if bound is not{} value {
            return defaultValue
        }
        if value.IsIndexValue {
            return BuildSystemIndexOffset(value.Value, srcLenRef(), statements)
        }
        if value.FromEnd {
            let subtractOp = BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.Int32, TypeSymbol.Int32)!!
            return BoundBinaryExpression(nil, srcLenRef(), subtractOp, value.Value)
        }
        return value.Value
    }

    private func BindArraySlice(
        target BoundExpression,
        $range RangeExpressionSyntax,
        elementType TypeSymbol
    ) BoundExpression {
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> BoundLenExpression(nil, src)
        let (srcRef, startRef, lenRef) = BuildSliceBounds(target, $range, lengthOf, statements)
        let resultType = SliceTypeSymbol.Get(elementType)
        // dst = new T[len]
        let dstLocal = DeclareRangeTemp(
            "dst",
            resultType,
            BoundArrayCreationExpression(nil, resultType, lenRef),
            statements
        )
        let dstRef = BoundVariableExpression(nil, dstLocal)
        // Array.Copy(src, start, dst, 0, len)
        let copyMethod = typeof(Array).GetMethod(
            "Copy",
            []Type{typeof(Array), typeof(int32), typeof(Array), typeof(int32), typeof(int32)}
        )!!
        let copyCall = BoundClrStaticCallExpression(
            nil,
            copyMethod,
            TypeSymbol.Void,
            ImmutableArray.Create[BoundExpression](srcRef, startRef, dstRef, BoundLiteralExpression(nil, 0), lenRef)
        )
        statements.Add(BoundExpressionStatement(nil, copyCall))
        return BoundBlockExpression($range, statements.ToImmutable(), BoundVariableExpression(nil, dstLocal))
    }

    private func BindStringSlice(target BoundExpression, $range RangeExpressionSyntax) BoundExpression {
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> BoundLenExpression(nil, src)
        let (srcRef, startRef, lenRef) = BuildSliceBounds(target, $range, lengthOf, statements)
        // System.String always declares the exact Substring(int, int) method.
        let substring = typeof(string).GetMethod("Substring", []Type{typeof(int32), typeof(int32)})!!
        let call = BoundImportedInstanceCallExpression(
            nil,
            srcRef,
            substring,
            TypeSymbol.String,
            ImmutableArray.Create[BoundExpression](startRef, lenRef)
        )
        return BoundBlockExpression($range, statements.ToImmutable(), call)
    }

    private func BindSpanLikeSlice(
        target BoundExpression,
        $range RangeExpressionSyntax,
        lengthMember MemberInfo,
        sliceMethod MethodInfo
    ) BoundExpression {
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var lengthReported = false
        let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> {
            if TryBuildCountedReceiverLength(src, lengthMember, $range.Location, $range, out var lengthExpr) {
                return lengthExpr
            }
            lengthReported = true
            return BoundLiteralExpression(nil, 0)
        }
        let (srcRef, startRef, lenRef) = BuildSliceBounds(target, $range, lengthOf, statements)
        if lengthReported {
            return BoundErrorExpression(nil)
        }
        binderCtx.UseSiteSelections($range.Location).Member(sliceMethod)
        let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(target.Type, sliceMethod)
        let call = BoundImportedInstanceCallExpression(
            nil,
            srcRef,
            sliceMethod,
            returnType,
            ImmutableArray.Create[BoundExpression](startRef, lenRef)
        )
        return BoundBlockExpression($range, statements.ToImmutable(), call)
    }

    /// Reuses a captured writable value/generic receiver address for native indexer getters so compound
    /// assignments on mutable structs preserve getter mutations, while keeping defensive copies for readonly receivers (#6388).
    private func ResolveCapturedWritableNativeReceiver(
        target BoundExpression,
        capturedReceiverAddress BoundExpression?
    ) BoundExpression {
        if capturedReceiverAddress != nil &&
            !Binder.IsReferenceTypeForConstraint(target.Type) &&
            !RefCapabilities.IsReadOnlyValueReference(capturedReceiverAddress) &&
            !RefCapabilities.IsReadOnlyReference(target) &&
            !(
                target is BoundVariableExpression{Variable: ParameterSymbol{RefKind: RefKind.In or RefKind.RefReadOnly}}
            ) {
            return BoundDereferenceExpression(nil, capturedReceiverAddress)
        }
        return target
    }

    private func BindRangeIndexerSlice(
        target BoundExpression,
        $range RangeExpressionSyntax,
        indexer PropertyInfo,
        receiverTypeOverride TypeSymbol? = nil
    ) BoundExpression {
        let rangeValue = BuildSystemRangeValue($range)
        let effectiveType = receiverTypeOverride ?? target.Type
        let resultType = MemberLookup.GetClrPropertyTypeSymbol(effectiveType, indexer)
        let convertedRange = BindClrIndexerArguments(
            effectiveType,
            indexer,
            ImmutableArray.Create(rangeValue),
            $range.Location
        )
        return ConversionClassifier.AutoDereferenceRefReturn(
            BoundClrIndexExpression($range, target, indexer, convertedRange, resultType)
        )
    }

    // Issue #1016/#1022/#1038: construct a `System.Range` value from a range
    // expression's bounds. Each bound becomes a `System.Index`: an open lower
    // defaults to the start (`Index(0, fromEnd: false)`), an open upper to the
    // end (`Index(0, fromEnd: true)`), a `^n` marker to `Index(n, fromEnd:
    // true)`, a bound that is already a `System.Index` value is used as-is
    // (ADR-0187: `^3..^1`, `i..j`), and a plain value `v` to `Index(v,
    // fromEnd: false)`. Shared by the `this[System.Range]` indexer-slice path
    // (#1016), the native-slice path, and the standalone range value (#1038).
    // Bounds are bound, and therefore evaluated, exactly once, left to right.
    private func BuildSystemRangeValue($range RangeExpressionSyntax) BoundExpression {
        let lower = BindRangeBound($range.LowerBound)
        let upper = BindRangeBound($range.UpperBound)
        return BuildSystemRangeValue(lower, upper)
    }

    // ADR-0187: bind a first-class `^n` expression to a `System.Index` value.
    private func BindFromEndIndexValue(syntax FromEndIndexExpressionSyntax) BoundExpression {
        let _ = TryBindSystemIndexValue(syntax, out var indexValue)
        return Invariant.Required(
            indexValue,
            "TryBindSystemIndexValue always binds a from-end index expression",
            expression: "indexValue"
        )
    }

    // Issue #1038 / ADR-0187: bind a standalone range expression (`let r =
    // 1..3`, `^4..^1`, `..`) to a constructed `System.Range` value.
    private func BindStandaloneRange($range RangeExpressionSyntax) BoundExpression -> BuildSystemRangeValue($range)

    /// ADR-0187: one bound written in a range expression, bound exactly once.
    /// @param Value The bound int32 offset or `System.Index` value.
    /// @param FromEnd Whether [`Value`](paramref) is the operand of a written `^n` marker.
    /// @param IsIndexValue Whether [`Value`](paramref) is already a `System.Index`.
    private data struct RangeBound(Value BoundExpression, FromEnd bool, IsIndexValue bool) : IEquatable[RangeBound] { }

    // Issue #1038: slice a target by a runtime `System.Range` value (`a[r]`,
    // where `r : System.Range`). Mirrors the syntactic `a[1..3]` shapes from
    // #1016 but reads the concrete `start`/`length` from the range value via
    // `System.Index.GetOffset(length)` rather than from syntactic bounds:
    //   - arrays / slices (`[N]T`, `[]T`, CLR `T[]`) -> new T[len] + Array.Copy.
    //   - `string` -> Substring(start, len).
    //   - span-like types (`int Length`/`Count` + `Slice(int, int)`).
    //   - a type exposing `this[System.Range]` -> call it with the value directly.
    private func BindRangeValueSlice(
        target BoundExpression,
        rangeValue BoundExpression,
        targetLocation TextLocation,
        indexSyntax SyntaxNode? = nil,
        capturedReceiverAddress BoundExpression? = nil
    ) BoundExpression {
        let arrayElement TypeSymbol? = GetArraySliceElementType(target.Type)
        if arrayElement != nil {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> BoundLenExpression(nil, src)
            let (srcRef, startRef, lenRef) = BuildRangeValueBounds(target, rangeValue, lengthOf, statements)
            let resultType = SliceTypeSymbol.Get(arrayElement)
            let dstLocal = DeclareRangeTemp(
                "dst",
                resultType,
                BoundArrayCreationExpression(nil, resultType, lenRef),
                statements
            )
            let dstRef = BoundVariableExpression(nil, dstLocal)
            let copyMethod = typeof(Array).GetMethod(
                "Copy",
                []Type{typeof(Array), typeof(int32), typeof(Array), typeof(int32), typeof(int32)}
            )!!
            let copyCall = BoundClrStaticCallExpression(
                nil,
                copyMethod,
                TypeSymbol.Void,
                ImmutableArray.Create[BoundExpression](srcRef, startRef, dstRef, BoundLiteralExpression(nil, 0), lenRef)
            )
            statements.Add(BoundExpressionStatement(nil, copyCall))
            return BoundBlockExpression(nil, statements.ToImmutable(), BoundVariableExpression(nil, dstLocal))
        }
        if target.Type == TypeSymbol.String {
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> BoundLenExpression(nil, src)
            let (srcRef, startRef, lenRef) = BuildRangeValueBounds(target, rangeValue, lengthOf, statements)
            // System.String always declares the exact Substring(int, int) method.
            let substring = typeof(string).GetMethod("Substring", []Type{typeof(int32), typeof(int32)})!!
            let call = BoundImportedInstanceCallExpression(
                nil,
                srcRef,
                substring,
                TypeSymbol.String,
                ImmutableArray.Create[BoundExpression](startRef, lenRef)
            )
            return BoundBlockExpression(nil, statements.ToImmutable(), call)
        }
        let clrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            target.Type,
            $scope.References,
            allowSymbolicErasure: true
        ) ??
            (
                if target.Type is StructSymbol structRangeValueTarget {
                    GetInheritedClrBaseType(structRangeValueTarget)
                } else {
                    default(Type?)
                }
            )
        if target.Type is StructSymbol or InterfaceSymbol {
            if TryResolveConcreteExactIndexer(
                target.Type,
                clrType,
                target,
                typeof(Range),
                out var exactRangeValUser,
                out var exactRangeValClr,
                out var userRangeValueAmbiguous
            ) {
                let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                if exactRangeValUser is {} ervu {
                    let boundRangeValIdx = ervu.Indexer
                    return BindUserIndexerRead(
                        ViewIndexerReceiver(nativeTarget, ervu.View, targetLocation),
                        boundRangeValIdx,
                        ervu.Sub,
                        (i int32, parameterType TypeSymbol) -> conversions.BindCallArgumentWithRefKind(
                            targetLocation,
                            rangeValue,
                            parameterType,
                            boundRangeValIdx.Parameters[i],
                            i + 1
                        ),
                        targetLocation,
                        writtenArgumentCount: 1,
                        receiverTypeOverride: target.Type,
                        indexSyntaxAt: (_ int32) -> (indexSyntax as ExpressionSyntax) ??
                            (rangeValue.Syntax as ExpressionSyntax)
                    )
                }
                let ervc = exactRangeValClr!!
                let allowProt = IsFamilyAccessibleClrMember(ervc.Property.DeclaringType, target)
                if GetVisibleGetter(ervc.Property, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression.WithFailedOperands(target, rangeValue)
                }
                let resultType = MemberLookup.GetClrPropertyTypeSymbol(ervc.Symbol, ervc.Property)
                let indexLocation = indexSyntax?.Location ?? rangeValue.Syntax?.Location ?? targetLocation
                let convertedRangeVal = BindClrIndexerArguments(
                    ervc.Symbol,
                    ervc.Property,
                    ImmutableArray.Create(rangeValue),
                    indexLocation,
                    singleIndexSyntax: indexSyntax as ExpressionSyntax
                )
                let clrRangeValTarget = ViewConcreteClrInterfaceReceiver(nativeTarget, ervc.Symbol, targetLocation)
                return ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, clrRangeValTarget, ervc.Property, convertedRangeVal, resultType)
                )
            }
            if userRangeValueAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(rangeValue.Syntax?.Location ?? targetLocation, "this[]")
                return BoundErrorExpression.WithFailedOperands(target, rangeValue)
            }
        }
        if clrType != nil {
            let allowProtectedRangeVal = IsFamilyAccessibleClrMember(clrType, target)
            if !(target.Type is StructSymbol or InterfaceSymbol) &&
                TryFindRangeIndexer(
                    clrType,
                    out var rangeIndexer,
                    out var rangeValIndexerAmbiguous,
                    fromDerivedType: allowProtectedRangeVal,
                    receiverSymbol: target.Type
                ) {
                let allowProt = IsFamilyAccessibleClrMember(rangeIndexer.DeclaringType, target)
                if GetVisibleGetter(rangeIndexer, fromDerivedType: allowProt) == nil {
                    Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
                    return BoundErrorExpression.WithFailedOperands(target, rangeValue)
                }
                let resultType = MemberLookup.GetClrPropertyTypeSymbol(target.Type, rangeIndexer)
                let indexLocation = indexSyntax?.Location ?? rangeValue.Syntax?.Location ?? targetLocation
                let convertedRangeVal = BindClrIndexerArguments(
                    target.Type,
                    rangeIndexer,
                    ImmutableArray.Create(rangeValue),
                    indexLocation,
                    singleIndexSyntax: indexSyntax as ExpressionSyntax
                )
                let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                return ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrIndexExpression(nil, nativeTarget, rangeIndexer, convertedRangeVal, resultType)
                )
            }
            if !(target.Type is StructSymbol or InterfaceSymbol) && rangeValIndexerAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(
                    indexSyntax?.Location ?? rangeValue.Syntax?.Location ?? targetLocation,
                    "this[]"
                )
                return BoundErrorExpression.WithFailedOperands(target, rangeValue)
            }
        }
        // Issue #6388: probe applicable native indexers convertible from `System.Range` (e.g. `this[object]`)
        // AFTER exact `this[Range]` checks (source + CLR) and BEFORE `Length`/`Count` + `Slice(int32, int32)` shapes.
        if !(target.Type is TypeParameterSymbol) &&
            (
                target.Type is StructSymbol or
                    InterfaceSymbol or
                    ImportedTypeSymbol ||
                    target.Type.HasNullabilityAnnotation
            ) &&
            TryBindFallbackNativeOrExtensionIndexRead(
                target,
                rangeValue,
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var nativeRangeValRead,
                allowExtensions: false
            ) {
            return nativeRangeValRead
        }
        if clrType != nil && !(target.Type is StructSymbol or InterfaceSymbol) {
            let allowProtectedRangeValSlice = IsFamilyAccessibleClrMember(clrType, target)
            if TryFindSliceShape(
                clrType,
                out var lengthMember,
                out var sliceMethod,
                out var rangeValSliceAmbiguous,
                out var rangeValSliceAmbiguousName,
                fromDerivedType: allowProtectedRangeValSlice
            ) {
                let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                var lengthReported = false
                let sliceSyntax = indexSyntax ?? rangeValue.Syntax ?? target.Syntax
                let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> {
                    if TryBuildCountedReceiverLength(
                        src,
                        lengthMember!!,
                        targetLocation,
                        sliceSyntax,
                        out var lengthExpr
                    ) {
                        return lengthExpr
                    }
                    lengthReported = true
                    return BoundLiteralExpression(nil, 0)
                }
                let (srcRef, startRef, lenRef) = BuildRangeValueBounds(
                    target,
                    rangeValue,
                    lengthOf,
                    statements,
                    location: sliceSyntax?.Location ?? targetLocation
                )
                if lengthReported {
                    return BoundErrorExpression(nil)
                }
                let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(target.Type, sliceMethod)
                let call = BoundImportedInstanceCallExpression(
                    nil,
                    srcRef,
                    sliceMethod,
                    returnType,
                    ImmutableArray.Create[BoundExpression](startRef, lenRef)
                )
                return BoundBlockExpression(nil, statements.ToImmutable(), call)
            }
            if !(target.Type is StructSymbol or InterfaceSymbol) && rangeValSliceAmbiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(
                    indexSyntax?.Location ?? rangeValue.Syntax?.Location ?? targetLocation,
                    rangeValSliceAmbiguousName ?? "Slice"
                )
                return BoundErrorExpression.WithFailedOperands(target, rangeValue)
            }
        }
        // Issue #6388: concrete source classes, structs, and interfaces (including split source/CLR
        // `Length`/`Count` + `Slice(int32, int32)` shapes) take precedence over extension range indexers.
        if target.Type is StructSymbol or InterfaceSymbol {
            let srcRangeValUsers = List[TypeSymbol]{target.Type}
            let srcRangeValClrs = CollectConcreteSourceClrAncestors(target.Type, clrType)
            let rangeValLoc = indexSyntax?.Location ?? rangeValue.Syntax?.Location ?? targetLocation
            if TryResolveConstrainedCountProperty(
                srcRangeValUsers,
                srcRangeValClrs,
                target,
                out var srcUserCount,
                out var srcClrCount,
                out var srcCountAmbiguous,
                out var srcCountAmbiguousName
            ) {
                if TryResolveConstrainedSliceMethod(
                    srcRangeValUsers,
                    srcRangeValClrs,
                    target,
                    out var srcUserSlice,
                    out var srcClrSlice,
                    out var srcSliceAmbiguous
                ) {
                    let statements = ImmutableArray.CreateBuilder[BoundStatement]()
                    let nativeTarget = ResolveCapturedWritableNativeReceiver(target, capturedReceiverAddress)
                    let capturedTarget = CaptureCountedReceiver(
                        nativeTarget,
                        statements,
                        alreadyCaptured: !object.ReferenceEquals(nativeTarget, target) || capturedReceiverAddress != nil
                    )
                    var lengthReported = false
                    let sliceSyntax = indexSyntax ?? rangeValue.Syntax ?? target.Syntax
                    let lengthOf(BoundExpression) -> BoundExpression = (src BoundExpression) -> {
                        if srcUserCount != nil {
                            let lenCall = BoundUserInstanceCallExpression(
                                nil,
                                ViewIndexerReceiver(src, srcUserCount.Owner, targetLocation),
                                srcUserCount.Property.GetterSymbol!!,
                                ImmutableArray[BoundExpression].Empty,
                                TypeSymbol.Int32
                            )
                            ApplySubExpressionNarrowingEffects(sliceSyntax, lenCall)
                            return lenCall
                        }
                        if TryBuildCountedReceiverLength(
                            ViewConcreteClrInterfaceReceiver(src, srcClrCount!!.Symbol, targetLocation),
                            srcClrCount!!.Member,
                            targetLocation,
                            sliceSyntax,
                            out var clrLenExpr
                        ) {
                            return clrLenExpr
                        }
                        lengthReported = true
                        return BoundLiteralExpression(nil, 0)
                    }
                    let (srcRef, startRef, lenRef) = BuildRangeValueBounds(
                        capturedTarget,
                        rangeValue,
                        lengthOf,
                        statements,
                        reuseCapturedTarget: true,
                        location: rangeValLoc
                    )
                    if lengthReported {
                        return BoundErrorExpression.WithFailedOperands(target, rangeValue)
                    }
                    let call BoundExpression = if srcUserSlice is {} us {
                        BoundUserInstanceCallExpression(
                            nil,
                            ViewIndexerReceiver(srcRef, us.Owner, targetLocation),
                            us.Method,
                            ImmutableArray.Create[BoundExpression](startRef, lenRef),
                            us.ReturnType
                        )
                    } else {
                        let cs = srcClrSlice!!
                        let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(cs.Symbol, cs.Method)
                        BoundImportedInstanceCallExpression(
                            nil,
                            ViewConcreteClrInterfaceReceiver(srcRef, cs.Symbol, targetLocation),
                            cs.Method,
                            returnType,
                            ImmutableArray.Create[BoundExpression](startRef, lenRef)
                        )
                    }
                    return BoundBlockExpression(nil, statements.ToImmutable(), call)
                }
                if srcSliceAmbiguous {
                    Diagnostics.ReportAmbiguousOverloadResolution(rangeValLoc, "Slice")
                    return BoundErrorExpression.WithFailedOperands(target, rangeValue)
                }
            } else if srcCountAmbiguous {
                let hasCompanionSlice = TryResolveConstrainedSliceMethod(
                    srcRangeValUsers,
                    srcRangeValClrs,
                    target,
                    out _,
                    out _,
                    out var companionSliceAmb
                ) ||
                    companionSliceAmb
                if hasCompanionSlice {
                    Diagnostics.ReportAmbiguousOverloadResolution(rangeValLoc, srcCountAmbiguousName ?? "Length")
                    return BoundErrorExpression.WithFailedOperands(target, rangeValue)
                }
            }
        }
        // Issue #6388: try constrained type-parameter exact `this[Range]` and `Length`/`Count` + `Slice(int, int)`
        // native shapes before falling back to `this[object]` or imported extension indexers.
        if target.Type is TypeParameterSymbol tpRangeVal &&
            HasProvenNonNullTypeParameterReceiver(target, tpRangeVal) &&
            TryBindConstrainedRangeValueSlice(
                tpRangeVal,
                target,
                rangeValue,
                indexSyntax,
                targetLocation,
                capturedReceiverAddress,
                out var constrainedRangeValSlice
            ) {
            return constrainedRangeValSlice
        }
        // Issue #6388: try ordinary native indexers (e.g. `this[object]` via boxing) before falling back to
        // imported C# 15 extension indexers taking `System.Range`.
        if TryBindFallbackNativeOrExtensionIndexRead(
            target,
            rangeValue,
            indexSyntax,
            targetLocation,
            capturedReceiverAddress,
            out var fallbackRangeRead
        ) {
            return fallbackRangeRead
        }
        Diagnostics.ReportTypeNotSliceable(targetLocation, target.Type)
        return BoundErrorExpression(nil)
    }

    // Issue #1038: emit the `src`/`start`/`len` temporaries for slicing by a
    // runtime `System.Range` value. The source length is computed once; the
    // range's `Start`/`End` indices are resolved to concrete offsets via
    // `System.Index.GetOffset(length)`, and `len = end - start`.
    private func BuildRangeValueBounds(
        target BoundExpression,
        rangeValue BoundExpression,
        lengthOf(BoundExpression) -> BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        reuseCapturedTarget bool = false,
        location TextLocation? = nil
    )(Src BoundExpression, Start BoundExpression, Len BoundExpression) {
        let indexSym = TypeSymbol.FromClrTypeWithoutNullability(typeof(Index), NullabilityFreeReason.TypeLiteral)
        let startProp = typeof(Range).GetProperty("Start")!!
        let endProp = typeof(Range).GetProperty("End")!!
        let getOffset = typeof(Index).GetMethod("GetOffset", []Type{typeof(int32)})!!
        let srcRef BoundExpression = if reuseCapturedTarget {
            target
        } else {
            let srcLocal = DeclareRangeTemp("src", target.Type, target, statements)
            BoundVariableExpression(nil, srcLocal)
        }
        let SrcRef = func() BoundExpression {
            return srcRef
        }
        let rngLocal = DeclareRangeTemp("rng", rangeValue.Type, rangeValue, statements)
        let RngRef = func() BoundExpression {
            return BoundVariableExpression(nil, rngLocal)
        }
        let length = lengthOf(SrcRef())
        if (location ?? rangeValue.Syntax?.Location) is {} selectedLocation {
            length.RecordSelectedUseSites(binderCtx.UseSiteSelections(selectedLocation))
        }
        let srcLenLocal = DeclareRangeTemp("srclen", TypeSymbol.Int32, length, statements)
        let SrcLenRef = func() BoundExpression {
            return BoundVariableExpression(nil, srcLenLocal)
        }
        // Resolve Start/End (System.Index) into addressable locals so the
        // struct-receiver GetOffset call has an address to load.
        let startIdxLocal = DeclareRangeTemp(
            "startidx",
            indexSym,
            BoundClrPropertyAccessExpression(nil, RngRef(), startProp, indexSym),
            statements
        )
        let endIdxLocal = DeclareRangeTemp(
            "endidx",
            indexSym,
            BoundClrPropertyAccessExpression(nil, RngRef(), endProp, indexSym),
            statements
        )
        let startExpr = BoundImportedInstanceCallExpression(
            nil,
            BoundVariableExpression(nil, startIdxLocal),
            getOffset,
            TypeSymbol.Int32,
            ImmutableArray.Create[BoundExpression](SrcLenRef())
        )
        let startLocal = DeclareRangeTemp("start", TypeSymbol.Int32, startExpr, statements)
        let endExpr = BoundImportedInstanceCallExpression(
            nil,
            BoundVariableExpression(nil, endIdxLocal),
            getOffset,
            TypeSymbol.Int32,
            ImmutableArray.Create[BoundExpression](SrcLenRef())
        )
        let endLocal = DeclareRangeTemp("end", TypeSymbol.Int32, endExpr, statements)
        let subtractOp = BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.Int32, TypeSymbol.Int32)!!
        let lengthExpr = BoundBinaryExpression(
            nil,
            BoundVariableExpression(nil, endLocal),
            subtractOp,
            BoundVariableExpression(nil, startLocal)
        )
        let lenLocal = DeclareRangeTemp("len", TypeSymbol.Int32, lengthExpr, statements)
        return (srcRef, BoundVariableExpression(nil, startLocal), BoundVariableExpression(nil, lenLocal))
    }

    private func ConvertArrayElementIndex(
        location TextLocation,
        boundIndex BoundExpression,
        targetType TypeSymbol? = nil
    ) BoundExpression {
        if IsWideIntegerIndexType(boundIndex.Type) {
            let indexTarget = if targetType != nil &&
                DeclarationBinder.TryGetRankOneNonSzArrayElementType(targetType, out _) {
                TypeSymbol.Int32
            } else {
                TypeSymbol.NInt
            }
            return conversions.BindConversion(location, boundIndex, indexTarget, allowExplicit: true)
        }
        return conversions.BindConversion(location, boundIndex, TypeSymbol.Int32)
    }

    // Issue #1279: `string` char-indexing (`s[i]`) lowers to the CLR
    // `get_Chars(int32)` accessor, so any integer index converts to int32 (an
    // explicit narrowing for the wider integer types). Non-integer indices
    // report GS0156 via the implicit int32 conversion.
    private func ConvertStringCharIndex(location TextLocation, boundIndex BoundExpression) BoundExpression {
        return conversions.BindConversion(
            location,
            boundIndex,
            TypeSymbol.Int32,
            allowExplicit: IsWideIntegerIndexType(boundIndex.Type)
        )
    }

    // Issue #1279: bind an array/slice element index from syntax. A
    // default/interpolated index carries no natural type, so it keeps the
    // historical target-typed int32 conversion; every other index is bound and
    // then converted via the integer-aware element-index rule above.
    private func BindArrayElementIndex(indexSyntax ExpressionSyntax, targetType TypeSymbol? = nil) BoundExpression {
        if indexSyntax is DefaultExpressionSyntax || indexSyntax is InterpolatedStringExpressionSyntax {
            return conversions.BindConversion(indexSyntax, TypeSymbol.Int32)
        }
        let boundIndex = BindExpression(indexSyntax)
        if boundIndex is BoundErrorExpression {
            return boundIndex
        }
        return ConvertArrayElementIndex(indexSyntax.Location, boundIndex, targetType)
    }

    private func BindRectangularArrayElementIndex(indexSyntax ExpressionSyntax) BoundExpression {
        if indexSyntax is DefaultExpressionSyntax || indexSyntax is InterpolatedStringExpressionSyntax {
            return conversions.BindConversion(indexSyntax, TypeSymbol.Int32)
        }
        let boundIndex = BindExpression(indexSyntax)
        if boundIndex is BoundErrorExpression {
            return boundIndex
        }
        return conversions.BindConversion(
            indexSyntax.Location,
            boundIndex,
            TypeSymbol.Int32,
            allowExplicit: IsWideIntegerIndexType(boundIndex.Type)
        )
    }

    /// Issue #662: detect the pattern `valueTask.GetAwaiter().GetResult()` and
    /// emit warning GS0275. The pattern is unsafe due to ValueTask's single-await
    /// semantics. The safe form is `valueTask.AsTask().GetAwaiter().GetResult()`.
    private func CheckValueTaskGetAwaiterGetResult(boundCall BoundExpression, callSyntax CallExpressionSyntax) {
        // The outermost call must be GetResult() with 0 args on a CLR instance.
        if boundCall is not BoundImportedInstanceCallExpression getResultCall {
            return
        }
        if getResultCall.Method.Name != "GetResult" || getResultCall.Arguments.Length != 0 {
            return
        }
        // Its receiver must be a CLR instance call to GetAwaiter() with 0 args.
        if getResultCall.Receiver is not BoundImportedInstanceCallExpression getAwaiterCall {
            return
        }
        if getAwaiterCall.Method.Name != "GetAwaiter" || getAwaiterCall.Arguments.Length != 0 {
            return
        }
        // The receiver of GetAwaiter() must have a ValueTask or ValueTask<T> type.
        let awaiterReceiverSym = getAwaiterCall.Receiver?.Type
        if awaiterReceiverSym == nil {
            return
        }
        if ConversionMetadataHelpers.IsWellKnownValueTaskType(awaiterReceiverSym, $scope.References) ||
            (
                MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(awaiterReceiverSym, out var vtDefName) &&
                    vtDefName == "System.Threading.Tasks.ValueTask`1" &&
                    MemberLookupHandleQueries.IsTaskShapedReturnImported(awaiterReceiverSym)
            ) {
            Diagnostics.ReportValueTaskDirectGetResult(callSyntax.Identifier.Location)
        }
    }

    /// Issue #1235: resolves an instance field/property read named on a
    /// receiver whose static type is a (cref:TypeParameterSymbol),
    /// against the type parameter's class constraint (including inherited
    /// members) or interface constraint. Instance method <em>calls</em> are
    /// handled separately in `ExpressionBinder.Calls`; this surfaces the
    /// remaining member kinds (fields and properties) so a constrained type
    /// parameter exposes its constraint's full instance member surface.
    /// Returns `null` when no such member exists (so the caller
    /// reports GS0158).
    /// @param tpRecv The type-parameter receiver's type.
    /// @param receiver The bound receiver expression.
    /// @param ne The member-name syntax.
    /// @returns The bound member access, or `null`.
    private func BindTypeParameterInstanceMemberAccess(
        tpRecv TypeParameterSymbol,
        receiver BoundExpression,
        ne NameExpressionSyntax,
        requireProvenNonNull bool = true
    ) BoundExpression? {
        if requireProvenNonNull && !HasProvenNonNullTypeParameterReceiver(receiver, tpRecv) {
            return nil
        }
        let memberName = ne.IdentifierToken.ValueText
        // Class constraint (issue #1056 surfaced methods; this adds the rest):
        // fields and properties, walking the base chain of the constraint class.
        if tpRecv.UnwrappedClassConstraintStruct is StructSymbol classConstraint {
            if TypeMemberModel.TryGetFieldIncludingInherited(
                classConstraint,
                memberName,
                MemberQuery.Instance(MemberKinds.Field),
                out var field,
                out var fieldDeclaringType
            ) {
                reportObsoleteUseIfApplicable(
                    ne.IdentifierToken.Location,
                    field,
                    "${fieldDeclaringType.Name}.${field.Name}"
                )
                if !AccessibilityChecker.IsAccessible(field.Accessibility, fieldDeclaringType, this.function) {
                    Diagnostics.ReportMemberInaccessible(
                        ne.IdentifierToken.Location,
                        field.Name,
                        fieldDeclaringType.Name,
                        field.Accessibility
                    )
                }
                return ApplyMemberNarrowing(BoundFieldAccessExpression(nil, receiver, fieldDeclaringType, field))
            }
            if TypeMemberModel.TryGetProperty(classConstraint, memberName, out var prop, out var propDeclaringType) {
                propDeclaringType = Invariant.Required(
                    propDeclaringType,
                    "a constrained property has a declaring type",
                    expression: "propDeclaringType"
                )
                if !prop.HasGetter {
                    Diagnostics.ReportCannotAssign(ne.Location, memberName)
                    return BoundErrorExpression(nil)
                }
                if !AccessibilityChecker.IsAccessible(prop.GetterAccessibility, propDeclaringType, this.function) {
                    Diagnostics.ReportMemberInaccessible(
                        ne.IdentifierToken.Location,
                        prop.Name,
                        propDeclaringType.Name,
                        prop.GetterAccessibility
                    )
                }
                return ApplyMemberNarrowing(BoundPropertyAccessExpression(nil, receiver, propDeclaringType, prop))
            }
        }
        let importedClassConstraint TypeSymbol? = tpRecv.ClassConstraint
        let importedClass Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            importedClassConstraint,
            $scope.References,
            allowSymbolicErasure: true
        )
        if importedClassConstraint != nil && importedClass != nil {
            let clrProperty PropertyInfo? = ClrTypeUtilities.SafeGetPropertyIncludingInterfaces(
                importedClass,
                memberName,
                BindingFlags.Public | BindingFlags.Instance
            )
            if clrProperty != nil && clrProperty.GetIndexParameters().Length == 0 {
                if clrProperty.GetGetMethod(nonPublic: false) == nil {
                    Diagnostics.ReportCannotAssign(ne.Location, memberName)
                    return BoundErrorExpression(nil)
                }
                let propertyType = MemberLookup.GetClrPropertyTypeSymbol(importedClassConstraint, clrProperty)
                let declaringConstraint = MemberLookup.GetClrMemberDeclaringTypeSymbol(
                    importedClassConstraint,
                    clrProperty
                )
                return ConversionClassifier.AutoDereferenceRefReturn(
                    ApplyMemberNarrowing(
                        BoundClrPropertyAccessExpression(
                            nil,
                            receiver,
                            clrProperty,
                            propertyType,
                            constrainedReceiverTypeParameter: tpRecv,
                            constrainedInterfaceType: declaringConstraint
                        )
                    )
                )
            }
        }
        // Interface constraint: an instance property declared on the
        // interface or any base interface. The getter dispatches through a
        // verifiable `box !!T; callvirt I::get_X` in the emitter.
        if tpRecv.InterfaceConstraint is InterfaceSymbol interfaceConstraint &&
            this.BindSourceInterfacePropertyAccess(interfaceConstraint, receiver, ne) is {} propertyAccess {
            return propertyAccess
        }
        if tpRecv.ClrInterfaceConstraint is TypeSymbol clrInterfaceConstraint &&
            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                clrInterfaceConstraint,
                $scope.References,
                allowSymbolicErasure: true
            ) is Type clrInterface &&
            clrInterface.IsInterface {
            let clrProperty PropertyInfo? = ClrTypeUtilities.SafeGetPropertyIncludingInterfaces(
                clrInterface,
                memberName,
                BindingFlags.Public | BindingFlags.Instance
            )
            if clrProperty != nil && clrProperty.GetIndexParameters().Length == 0 {
                if clrProperty.GetGetMethod(nonPublic: false) == nil {
                    Diagnostics.ReportCannotAssign(ne.Location, memberName)
                    return BoundErrorExpression(nil)
                }
                let propertyType = MemberLookup.GetClrPropertyTypeSymbol(clrInterfaceConstraint, clrProperty)
                let declaringInterface = MemberLookup.GetClrMemberDeclaringTypeSymbol(
                    clrInterfaceConstraint,
                    clrProperty
                )
                return ConversionClassifier.AutoDereferenceRefReturn(
                    ApplyMemberNarrowing(
                        BoundClrPropertyAccessExpression(
                            nil,
                            receiver,
                            clrProperty,
                            propertyType,
                            constrainedReceiverTypeParameter: tpRecv,
                            constrainedInterfaceType: declaringInterface
                        )
                    )
                )
            }
        }
        return nil
    }

    private func BindSourceInterfacePropertyAccess(
        receiverType InterfaceSymbol,
        receiver BoundExpression,
        syntax NameExpressionSyntax
    ) BoundExpression? {
        if !TypeMemberModel.TryGetPropertyWithOwner(
            receiverType,
            syntax.IdentifierToken.ValueText,
            out var property,
            out var owner
        ) {
            return nil
        }
        if !property.HasGetter {
            Diagnostics.ReportCannotAssign(syntax.Location, syntax.IdentifierToken.ValueText)
            return BoundErrorExpression(nil)
        }
        if !AccessibilityChecker.IsAccessible(property.GetterAccessibility, owner, this.function) {
            Diagnostics.ReportMemberInaccessible(
                syntax.IdentifierToken.Location,
                property.Name,
                owner?.Name ?? receiverType.Name,
                property.GetterAccessibility
            )
        }
        let interfaceOwner = owner as InterfaceSymbol
        let propertyType = interfaceOwner?.SubstituteMemberType(property.Type) ?? property.Type
        return BoundPropertyAccessExpression(
            nil,
            receiver,
            nil,
            property,
            if object.ReferenceEquals(propertyType, property.Type) { default(TypeSymbol?) } else { propertyType },
            narrowedType: nil,
            interfaceType: interfaceOwner
        )
    }

    /// ADR-0089 / issue #755: resolves `T.Method(args)` against the
    /// static-virtual interface members of [`tpSym`](paramref)'s
    /// constraint. Produces a (cref:BoundConstrainedStaticCallExpression)
    /// at the call site; reports GS0333 when the named member is not a
    /// static-virtual on any constraint interface.
    private func BindTypeParameterStaticAccessorStep(
        tpSym TypeParameterSymbol,
        leftName NameExpressionSyntax,
        rightPart ExpressionSyntax
    ) BoundExpression {
        let frame = if rightPart is CallExpressionSyntax ce {
            binderCtx.ExpectCallArguments(ce.Arguments)
            CallCandidateRecorder.Begin(ce, tpSym.ClrInterfaceConstraint ?? tpSym.InterfaceConstraint)
        } else {
            default(CallCandidateRecorder.Frame?)
        }
        try {
            let result = BindTypeParameterStaticAccessorStepCore(tpSym, leftName, rightPart)
            RecordStaticTypeQualifier(result, tpSym, rightPart, leftName)
            if rightPart is CallExpressionSyntax call {
                binderCtx.CompleteCall(result, call.Arguments, call: call)
            }
            CallCandidateRecorder.Stamp(frame, result)
            return result
        } finally {
            CallCandidateRecorder.End(frame)
        }
    }

    private func BindTypeParameterStaticAccessorStepCore(
        tpSym TypeParameterSymbol,
        leftName NameExpressionSyntax,
        rightPart ExpressionSyntax
    ) BoundExpression {
        // Issue #3525: a type parameter constrained to an imported CLR
        // interface (e.g. `T : IParsable[T]`) has no InterfaceConstraint —
        // its static-virtual members are reached through ClrInterfaceConstraint
        // instead. Only bail out here when NEITHER constraint shape is present.
        if tpSym.InterfaceConstraint == nil && tpSym.ClrInterfaceConstraint == nil {
            Diagnostics.ReportStaticVirtualMemberNotFoundOnTypeParameter(
                leftName.Location,
                tpSym.Name,
                if rightPart is CallExpressionSyntax ce0 {
                    ce0.Identifier.ValueText
                } else {
                    (if rightPart is NameExpressionSyntax ne0 { ne0.IdentifierToken.ValueText } else { "?" })
                }
            )
            return BoundErrorExpression(nil)
        }
        switch rightPart {
            case nested is AccessorExpressionSyntax {
                // Issue #2962: the parser folds `T.V.Member` as
                // `T.(V.Member)`. Bind the constrained static property first,
                // then continue the remaining chain against its value.
                let head = BindTypeParameterStaticAccessorStep(tpSym, leftName, nested.LeftPart)
                if head is BoundErrorExpression {
                    return head
                }
                if nested.IsNullConditional {
                    return BindNullConditionalAccessExpressionCore(head, nested.RightPart, nested.DotToken.Location)
                }
                return BindAccessorStep(head, nil, nested.RightPart, nested.LeftPart, leftName.Span.Start)
            }
            case ix is IndexExpressionSyntax {
                let indexTarget = BindTypeParameterStaticAccessorStep(tpSym, leftName, ix.Target)
                return BindPostfix(indexTarget, ix)
            }
            case callSyntax is CallExpressionSyntax {
                {
                    let methodName = callSyntax.Identifier.ValueText
                    if tpSym.InterfaceConstraint != nil {
                        let candidates = TypeMemberModel.GetMethods(
                            tpSym.InterfaceConstraint!!,
                            methodName,
                            MemberQuery.Static(MemberKinds.Method)
                        )
                        CallCandidateRecorder.RecordFunctions(candidates, tpSym.InterfaceConstraint)
                        var slot FunctionSymbol? = nil
                        for candidate in candidates {
                            if candidate.Parameters.Length == callSyntax.Arguments.Count {
                                slot = candidate
                                break
                            }
                        }
                        if slot != nil {
                            let boundArgs = ImmutableArray.CreateBuilder[BoundExpression](callSyntax.Arguments.Count)
                            for var i = 0; i < callSyntax.Arguments.Count; i++ {
                                let argSyntax = callSyntax.Arguments[i]
                                let slotParameter = slot.Parameters[i]
                                if slotParameter.RefKind == RefKind.None {
                                    boundArgs.Add(BindExpression(argSyntax))
                                    continue
                                }
                                let parameterType = SubstituteThroughConstructedInterface(
                                    slotParameter.Type,
                                    tpSym.InterfaceConstraint!!
                                )
                                let parameter = ParameterSymbol(slotParameter, parameterType)
                                let bound = if argSyntax is RefArgumentExpressionSyntax refArgument {
                                    BindRefArgumentExpression(refArgument, parameter)
                                } else {
                                    BindExpression(argSyntax)
                                }
                                boundArgs.Add(
                                    conversions.BindCallArgumentWithRefKind(
                                        argSyntax.Location,
                                        bound,
                                        parameterType,
                                        parameter,
                                        i + 1
                                    )
                                )
                            }
                            // Substitute the slot's return type T → caller's T
                            // (which is also the receiver tpSym). The slot was
                            // bound on the open interface definition so its return
                            // type might still mention the interface's own type
                            // parameter symbol — translate it through the
                            // constructed interface's TypeArguments.
                            let returnType = SubstituteThroughConstructedInterface(
                                slot.Type,
                                tpSym.InterfaceConstraint!!
                            )
                            let slotArguments = boundArgs.MoveToImmutable()
                            overloads.ValidateRefArguments(
                                slotArguments,
                                ImmutableArray.CreateRange(slot.Parameters.Select((p ParameterSymbol) -> p.RefKind)),
                                methodName,
                                callSyntax.Location,
                                sourceParameters: slot.Parameters
                            )
                            return BoundConstrainedStaticCallExpression(
                                callSyntax,
                                tpSym,
                                slot,
                                slotArguments,
                                returnType
                            )
                        }
                    }
                    // Issue #3525: the constraint is (or also is) an imported CLR
                    // interface declaring a static-virtual member — e.g.
                    // `T : IParsable[T]` and `T.TryParse(...)`. Resolve the
                    // static method via reflection rather than TypeMemberModel,
                    // mirroring the imported-instance CLR path (issue #943).
                    if tpSym.ClrInterfaceConstraint is TypeSymbol clrConstraint &&
                        MemberLookupHandleQueries.GetReflectionTypeOrNull(
                            clrConstraint,
                            $scope.References,
                            allowSymbolicErasure: true
                        ) is Type clrInterface &&
                        clrInterface.IsInterface &&
                        TryBindTypeParameterStaticClrCall(
                            tpSym,
                            clrConstraint,
                            clrInterface,
                            methodName,
                            callSyntax,
                            out var clrCall
                        ) {
                        return clrCall
                    }
                    Diagnostics.ReportStaticVirtualMemberNotFoundOnTypeParameter(
                        leftName.Location,
                        tpSym.Name,
                        methodName
                    )
                    return BoundErrorExpression(nil)
                }
            }
            case ne is NameExpressionSyntax {
                {
                    // ADR-0089 / issue #1019: a static-virtual interface
                    // *property* read `T.Prop` dispatches through the
                    // property's getter accessor (a static-virtual slot),
                    // emitted as `constrained. !!T  call I::get_Prop()`.
                    let propName = ne.IdentifierToken.ValueText
                    let (slotProp, slotIface) = FindTypeParameterStaticProperty(tpSym, propName)
                    let getter = slotProp?.GetterSymbol
                    if slotProp == nil || getter == nil || slotIface == nil {
                        Diagnostics.ReportStaticVirtualMemberNotFoundOnTypeParameter(
                            leftName.Location,
                            tpSym.Name,
                            propName
                        )
                        return BoundErrorExpression(nil)
                    }
                    let propType = GetConstrainedStaticPropertyType(slotProp, slotIface)
                    return BoundConstrainedStaticCallExpression(
                        ne,
                        tpSym,
                        getter,
                        ImmutableArray[BoundExpression].Empty,
                        propType,
                        slotIface
                    )
                }
            }
            default {
                let accessText = rightPart.SyntaxTree.Text.ToString(rightPart.Span)
                Diagnostics.ReportStaticVirtualMemberNotFoundOnTypeParameter(rightPart.Location, tpSym.Name, accessText)
                return BoundErrorExpression(nil)
            }
        }
    }

    private func FindTypeParameterStaticProperty(parameter TypeParameterSymbol, name string)(
        Property PropertySymbol?,
        Owner InterfaceSymbol?
    ) {
        for iface in parameter.InterfaceConstraint?.SelfAndAllBaseInterfaces() ?? Enumerable.Empty[InterfaceSymbol]() {
            // The definition owns the accessor slots. The construction supplies their type arguments.
            let definition = iface.Definition ?? iface
            definition.EnsureMembersResolved()
            for candidate in definition.Properties {
                if candidate.IsStatic && candidate.Name == name {
                    return (candidate, iface)
                }
            }
        }
        return (nil, nil)
    }

    /// Issue #3525: resolves `T.Method(args)` against the static
    /// members declared by [`tp`](paramref)'s imported CLR interface
    /// constraint (e.g. `T.TryParse(...)` with `T : IParsable[T]`).
    /// Mirrors (cref:TryBindImportedInterfaceOrConstraintCall)'s instance-call
    /// overload resolution, but against static candidates and without a
    /// receiver expression.
    /// @param tp The receiver type parameter, carrying the CLR interface constraint.
    /// @param constraintType The symbolic (possibly constructed generic) interface constraint.
    /// @param clrInterface The reflected interface type backing [`constraintType`](paramref).
    /// @param methodName The invoked method name.
    /// @param callSyntax The originating call-expression syntax.
    /// @param result The bound constrained static call on success.
    /// @returns `true` when a matching static method was found and bound.
    private func TryBindTypeParameterStaticClrCall(
        tp TypeParameterSymbol,
        constraintType TypeSymbol,
        clrInterface Type,
        methodName string,
        callSyntax CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let candidates = List[MethodInfo]()
        for m in ClrTypeUtilities.SafeGetMethodsIncludingInterfaces(
            clrInterface,
            BindingFlags.Public | BindingFlags.Static
        ) {
            if m.IsStatic && ClrTypeUtilities.EmittedMemberNameMatches(m, methodName) {
                candidates.Add(m)
            }
        }
        if candidates.Count == 0 {
            return false
        }
        CallCandidateRecorder.RecordMethods(candidates, constraintType)
        if !overloads.TryAnalyzeCallArgumentLayout(callSyntax.Arguments, out _, out var argumentNames) {
            overloads.BindCallArgumentsForLayoutRecovery(callSyntax.Arguments)
            result = BoundErrorExpression(callSyntax)
            return true
        }
        let clrArgumentNames = if argumentNames.IsDefault {
            default(IReadOnlyList[string?]?)
        } else {
            cast[IReadOnlyList[string?]](argumentNames)
        }
        let boundArgs = ImmutableArray.CreateBuilder[BoundExpression](callSyntax.Arguments.Count)
        for var i = 0; i < callSyntax.Arguments.Count; i++ {
            let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(callSyntax.Arguments[i])
            boundArgs.Add(
                if argSyntax is RefArgumentExpressionSyntax refArgument {
                    BindRefArgumentExpression(refArgument, parameter: nil)
                } else {
                    BindExpression(argSyntax)
                }
            )
        }
        var arguments = boundArgs.MoveToImmutable()
        let argTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            if TryGetInlineOutVarArgument(callSyntax, i, out _) {
                argTypes[i] = ClrOverloadResolution.InlineOutVarArgumentType
                continue
            }
            let t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    return false
                }
            }
            argTypes[i] = t
        }
        let interpolatedStringArgs = ComputeInterpolatedStringArgFlags(callSyntax.Arguments, arguments.Length)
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
            let refinedArgs = RefineSymbolicArgsForMethodGroups(
                closed,
                arguments,
                symbolicArgTypes,
                receiverArgCount: 0,
                isExpanded: isExpanded,
                argumentNames: clrArgumentNames,
                parameterMapping: default(ImmutableArray[int32]),
                methodGroupSlots: out var recoverMethodGroupSlots,
                declaringTypeSymbol: constraintType
            )
            // Issue #4133 (hot-core translation guard finding): see
            // MergeMethodGroupArgumentSlots's doc.
            recoverMethodGroupSlots = MergeMethodGroupArgumentSlots(
                arguments,
                receiverArgCount: 0,
                refinedArgs.Length,
                recoverMethodGroupSlots
            )
            let recovered = MemberLookup.BuildSymbolicMethodTypeArgs(
                closed,
                default(ImmutableArray[TypeSymbol]),
                refinedArgs,
                isExpanded,
                clrArgumentNames,
                recoverMethodGroupSlots
            )
            let validated = MemberLookup.ValidateSymbolicMethodConstraintsWithReceiver(
                constraintType,
                closed,
                recovered
            )
            recoveredTypeArgsCache[(closed, isExpanded)] = validated
            return validated
        }
        let resolution = ClrOverloadResolution.Resolve(
            candidates,
            argTypes,
            nil,
            $scope.References!!.MapClrTypeToReferences,
            interpolatedStringArgs,
            argumentNames: clrArgumentNames,
            recoverTypeArgSymbols: recoverTypeArgSymbols,
            symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> MemberLookup
                .GetClrMethodParameterTypeSymbol(
                    constraintType ?? TypeSymbol.Error,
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
            symbolicArgTypes: symbolicArgTypes,
            symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                arguments,
                nativeConversions: conversions,
                receiverType: constraintType
            ),
            anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
            boundArguments: arguments
        )
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                callSyntax.Location,
                methodName,
                resolution.Ambiguous.Length,
                resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
            )
            result = BoundErrorExpression(callSyntax)
            return true
        }
        if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved || resolution.Best is not{} method {
            return false
        }
        let parameters = method.GetParameters()
        arguments = RebindInlineOutVarArguments(
            callSyntax,
            arguments,
            method,
            resolution.ParameterMapping,
            constraintType
        )
        let refinedSymbolicArgs = RefineSymbolicArgsForMethodGroups(
            method,
            arguments,
            symbolicArgTypes,
            receiverArgCount: 0,
            isExpanded: resolution.IsExpanded,
            argumentNames: clrArgumentNames,
            parameterMapping: resolution.ParameterMapping,
            methodGroupSlots: out var finalMethodGroupSlots,
            declaringTypeSymbol: constraintType
        )
        // Issue #4133 (hot-core translation guard finding): see
        // MergeMethodGroupArgumentSlots's doc.
        finalMethodGroupSlots = MergeMethodGroupArgumentSlots(
            arguments,
            receiverArgCount: 0,
            refinedSymbolicArgs.Length,
            finalMethodGroupSlots
        )
        let symbolicMethodTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
            method,
            default(ImmutableArray[TypeSymbol]),
            refinedSymbolicArgs,
            resolution.IsExpanded,
            clrArgumentNames,
            finalMethodGroupSlots
        )
        // Return type: a return that names the constraint type-variable is
        // recovered by projecting through the constructed constraint,
        // mirroring TryBindImportedInterfaceOrConstraintCall's instance-call handling.
        let returnType = MemberLookup.ResolveCallReturnTypeFromSymbolicTypeArgs(
            method,
            symbolicMethodTypeArgs,
            constraintType
        ) ??
            MemberLookup.GetClrMethodReturnTypeSymbol(constraintType, method)
        let declaringConstraint = MemberLookup.GetClrMemberDeclaringTypeSymbol(constraintType, method)
        var downstreamMapping = resolution.ParameterMapping
        let expandedArgumentLocations = CaptureExpandedArgumentLocations(
            callSyntax,
            arguments.Length,
            downstreamMapping,
            parameters.Length,
            receiverArgCount: 0,
            resolution.IsExpanded
        )
        arguments = RebindFormattableInterpolationArguments(
            arguments,
            callSyntax.Arguments,
            parameters,
            downstreamMapping,
            isExpanded: resolution.IsExpanded
        )
        // Reviewer finding on #4142: the same gap as constrained instance
        // dispatch (ExpressionBinder.Calls.Arguments.cs,
        // TryBindImportedInterfaceOrConstraintCall) — expanded resolution can select a
        // `params Handler[]` candidate for a custom
        // [InterpolatedStringHandler] element, but only FormattableString
        // rebinding ran here, so a handler-typed params element was packed
        // with an ordinary string interpolation and failed conversion
        // (measured: GS0155 "Cannot convert type 'string' to '<Handler>'").
        // Route it through the shared rewrite, BEFORE expansion, same as
        // every other resolved CLR call dispatch. There is no receiver at
        // all here (a constrained STATIC call), so the prelude/updated-
        // receiver outputs are discarded through the convenience overload.
        arguments = ApplyInterpolatedStringHandlers(
            parameters,
            arguments,
            receiver: nil,
            callSyntax.Location,
            downstreamMapping,
            resolution.IsExpanded
        )
        if resolution.IsExpanded {
            arguments = overloads.ExpandParamsArguments(
                arguments,
                parameters,
                callSyntax,
                parameterMapping: downstreamMapping,
                symbolicMethodTypeArgs: symbolicMethodTypeArgs,
                method: method,
                receiverType: constraintType
            )
            downstreamMapping = default(ImmutableArray[int32])
        }
        arguments = ApplySymbolicClrArgumentConversions(
            arguments,
            parameters,
            downstreamMapping,
            method,
            constraintType,
            symbolicMethodTypeArgs
        )
        arguments = if method.IsGenericMethod {
            conversions.BindClrParameterConversions(
                arguments,
                parameters,
                callSyntax,
                downstreamMapping,
                method: method,
                receiverType: constraintType,
                symbolicMethodTypeArgs: symbolicMethodTypeArgs,
                expandedParamsIndex: if resolution.IsExpanded { parameters.Length - 1 } else { -1 },
                parameterArgumentLocations: expandedArgumentLocations
            )
        } else {
            conversions.BindImplicitInClrArguments(
                arguments,
                parameters,
                callSyntax,
                downstreamMapping,
                method,
                constraintType,
                expandedArgumentLocations
            )
        }
        var orderedArgs = OverloadResolver.BuildOrderedCallArguments(
            arguments,
            downstreamMapping,
            parameters,
            method: method,
            receiverType: constraintType,
            symbolicMethodTypeArgs: symbolicMethodTypeArgs,
            callerInfo: CallerInfo.ForClrCall(
                callSyntax.Location,
                getCurrentFunction(),
                parameters,
                callSyntax.Arguments,
                downstreamMapping
            )
        )
        if resolution.IsExpanded {
            orderedArgs = OverloadResolver.PreserveExpandedArgumentEvaluationOrder(
                orderedArgs,
                resolution.ParameterMapping
            )
        }
        let refKinds = ComputeArgumentRefKinds(parameters)
        overloads.ValidateRefArguments(orderedArgs, refKinds, methodName, callSyntax.Location, parameters)
        result = BoundConstrainedStaticCallExpression(
            callSyntax,
            tp,
            method,
            orderedArgs,
            refKinds,
            returnType,
            declaringConstraint,
            symbolicMethodTypeArgs
        )
        return true
    }

    internal func BindFixedBufferPointer(
        receiver BoundExpression,
        declaringType StructSymbol,
        field FieldSymbol,
        syntax SyntaxNode?,
        allowMovablePointer bool = false
    ) BoundExpression {
        let requiresFixed = !allowMovablePointer &&
            (syntax == nil || !object.ReferenceEquals(syntax, binderCtx.AllowedMovableFixedBufferSyntax))
        let pointer = MakeFixedBufferPointer(
            receiver,
            declaringType,
            field,
            if requiresFixed { syntax } else { default(SyntaxNode?) },
            syntax
        )
        if requiresFixed &&
            TryGetFixedBufferFieldAccess(pointer, out var bufferAccess) &&
            !StatementBinder.IsFixedVariable(bufferAccess) {
            Diagnostics.ReportMovableFixedBufferRequiresFixed(syntax?.Location ?? default(TextLocation), field.Name)
        }
        return pointer
    }

    /// Concrete CLR single-parameter indexer lookup (`Index`, `Range`, or `int32`), normalizing implicit
    /// `in` parameters and including derived-family-accessible / internal members when visible (#6388).
    private func TryFindExactClrIndexer(
        clrType Type,
        expectedParamClrType Type,
        @NotNullWhen(true) out indexer PropertyInfo?,
        out ambiguous bool,
        fromDerivedType bool = false,
        receiverSymbol TypeSymbol? = nil
    ) bool {
        indexer = nil
        ambiguous = false
        let effectiveReceiverSym = receiverSymbol ??
            TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
        let candidates = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for candidateType in EnumerateNativeShapeTypes(clrType) {
            let flags = ClrMemberVisibility.Widen(
                BindingFlags.Public | BindingFlags.Instance,
                fromDerivedType || CanAccessInternalsOf(candidateType)
            )
            for property in candidateType.GetProperties(flags) {
                let indexParams = property.GetIndexParameters()
                if indexParams.Length >= 1 &&
                    ConversionClassifier.GetPlainValueClrParameterType(indexParams[0]).IsSameAs(expectedParamClrType) &&
                    (
                        GetVisibleGetter(property, fromDerivedType: fromDerivedType) != nil ||
                            GetVisibleSetter(property, fromDerivedType: fromDerivedType) != nil
                    ) {
                    candidates.Add((effectiveReceiverSym, property))
                }
            }
        }
        // Apply deduplication and ancestry hiding BEFORE single-argument applicability filtering so a
        // derived declaration with required trailing parameters hides an inherited optional/params base (#6388).
        let unhidden = FilterRemainingConstrainedClrMembers(candidates, List[TypeSymbol]())
        let applicable = List[(Symbol TypeSymbol, Member MemberInfo)]()
        var bestArityRank = int32.MaxValue
        for c in unhidden {
            if c.Member is PropertyInfo cp && ClrIndexerAcceptsSingleArg(cp.GetIndexParameters()) {
                applicable.Add(c)
                let rank = SingleArgClrIndexerArityRank(cp)
                if rank < bestArityRank {
                    bestArityRank = rank
                }
            }
        }
        let ranked = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for c in applicable {
            if c.Member is PropertyInfo cp && SingleArgClrIndexerArityRank(cp) == bestArityRank {
                ranked.Add(c)
            }
        }
        if TryResolveClrMemberCandidates(ranked, out var winner, out ambiguous) {
            indexer = cast[PropertyInfo](winner.Member)
            return true
        }
        return false
    }

    private func TryFindRangeIndexer(
        clrType Type,
        @NotNullWhen(true) out indexer PropertyInfo?,
        out ambiguous bool,
        fromDerivedType bool = false,
        receiverSymbol TypeSymbol? = nil
    ) bool -> TryFindExactClrIndexer(
        clrType,
        typeof(Range),
        out indexer,
        out ambiguous,
        fromDerivedType: fromDerivedType,
        receiverSymbol: receiverSymbol
    )

    // Issue #1022: a type that exposes a `this[System.Index]` indexer can serve
    // a from-end index directly (the indexer resolves `^n` at runtime).
    private func TryFindIndexIndexer(
        clrType Type,
        @NotNullWhen(true) out indexer PropertyInfo?,
        out ambiguous bool,
        fromDerivedType bool = false,
        receiverSymbol TypeSymbol? = nil
    ) bool -> TryFindExactClrIndexer(
        clrType,
        typeof(Index),
        out indexer,
        out ambiguous,
        fromDerivedType: fromDerivedType,
        receiverSymbol: receiverSymbol
    )

    private func BindRefReturnIndexerAssignment(
        location TextLocation,
        address BoundExpression,
        value BoundExpression,
        statements ImmutableArray[BoundStatement].Builder? = nil
    ) BoundExpression {
        if HasExtensionSuspension(value) {
            Diagnostics.ReportManagedReference(
                location,
                "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
            )
            return BoundErrorExpression(nil)
        }
        let assign = BoundIndirectAssignmentExpression(nil, address, value)
        return if statements != nil && statements.Count > 0 {
            BoundBlockExpression(nil, statements.ToImmutable(), assign)
        } else {
            assign
        }
    }

    /// Collects all visible non-indexed CLR properties named `name` WITHOUT pre-filtering by `int32`
    /// type or getter availability so ancestry hiding runs BEFORE validating the surviving winner
    /// (e.g. `IDerived.Length : string` hides `IBase.Length : int`) (#6388).
    private func CollectNonIndexedClrNamedProperties(
        candidateType Type,
        name string,
        flags BindingFlags,
        fromDerivedType bool,
        symbol TypeSymbol,
        destination List[(Symbol TypeSymbol, Member MemberInfo)]
    ) {
        for prop in ClrTypeUtilities.SafeGetProperties(candidateType, flags) {
            if string.Equals(prop.Name, name, StringComparison.Ordinal) &&
                prop.GetIndexParameters().Length == 0 &&
                (
                    GetVisibleGetter(prop, fromDerivedType: fromDerivedType) != nil ||
                        GetVisibleSetter(prop, fromDerivedType: fromDerivedType) != nil
                ) {
                destination.Add((symbol, prop))
            }
        }
    }

    private func TryFindClrLengthProperty(
        clrType Type,
        @NotNullWhen(true) out lengthMember PropertyInfo?,
        out ambiguous bool,
        out ambiguousName string?,
        fromDerivedType bool = false
    ) bool {
        lengthMember = nil
        ambiguous = false
        ambiguousName = nil
        let placeholderSym = TypeSymbol.Object
        for name in[]string{"Length", "Count"} {
            let candidates = List[(Symbol TypeSymbol, Member MemberInfo)]()
            for candidateType in EnumerateNativeShapeTypes(clrType) {
                let flags = ClrMemberVisibility.Widen(
                    BindingFlags.Public | BindingFlags.Instance,
                    fromDerivedType || CanAccessInternalsOf(candidateType)
                )
                CollectNonIndexedClrNamedProperties(
                    candidateType,
                    name,
                    flags,
                    fromDerivedType: fromDerivedType,
                    placeholderSym,
                    candidates
                )
            }
            if candidates.Count == 0 {
                continue
            }
            if TryResolveClrMemberCandidates(candidates, out var winner, out ambiguous) {
                let winProp = cast[PropertyInfo](winner.Member)
                if winProp.PropertyType.IsSameAs(typeof(int32)) &&
                    GetVisibleGetter(winProp, fromDerivedType: fromDerivedType) != nil {
                    lengthMember = winProp
                    return true
                }
                continue
            }
            if ambiguous {
                // Check ONLY surviving (unhidden) candidates so a hidden base `int Length` under
                // two surviving non-`int` properties does not block `Count` or extension fallback (#6388).
                let survivors = FilterRemainingConstrainedClrMembers(candidates, List[TypeSymbol]())
                var anyValid = false
                for c in survivors {
                    if c.Member is PropertyInfo cp &&
                        cp.PropertyType.IsSameAs(typeof(int32)) &&
                        GetVisibleGetter(cp, fromDerivedType: fromDerivedType) != nil {
                        anyValid = true
                        break
                    }
                }
                if !anyValid {
                    ambiguous = false
                    continue
                }
                ambiguousName = name
            }
            return false
        }
        return false
    }

    // Issue #1022: a type with an `int Length`/`int Count` property and a
    // `this[int]` indexer (string, List<T>, span-like) can serve a from-end
    // index as `this[Length - n]`.
    private func TryFindCountedIntIndexer(
        clrType Type,
        @NotNullWhen(true) out lengthMember MemberInfo?,
        @NotNullWhen(true) out intIndexer PropertyInfo?,
        out ambiguous bool,
        out ambiguousName string?,
        fromDerivedType bool = false,
        receiverSymbol TypeSymbol? = nil
    ) bool {
        lengthMember = nil
        intIndexer = nil
        ambiguous = false
        ambiguousName = nil
        let hasLength = TryFindClrLengthProperty(
            clrType,
            out var lengthProp,
            out var lengthAmbiguous,
            out var lengthAmbiguousName,
            fromDerivedType: fromDerivedType
        )
        let hasInt = TryFindExactClrIndexer(
            clrType,
            typeof(int32),
            out var resolvedInt,
            out var intAmbiguous,
            fromDerivedType: fromDerivedType,
            receiverSymbol: receiverSymbol
        )
        if hasLength && hasInt {
            lengthMember = lengthProp
            intIndexer = resolvedInt
            return true
        }
        if hasLength && intAmbiguous {
            ambiguous = true
            ambiguousName = "this[]"
        } else if lengthAmbiguous && (hasInt || intAmbiguous) {
            ambiguous = true
            ambiguousName = lengthAmbiguousName
        }
        return false
    }

    private func TryFindSliceShape(
        clrType Type,
        @NotNullWhen(true) out lengthMember MemberInfo?,
        @NotNullWhen(true) out sliceMethod MethodInfo?,
        out ambiguous bool,
        out ambiguousName string?,
        fromDerivedType bool = false
    ) bool {
        lengthMember = nil
        sliceMethod = nil
        ambiguous = false
        ambiguousName = nil
        let hasLength = TryFindClrLengthProperty(
            clrType,
            out var lengthProp,
            out var lengthAmbiguous,
            out var lengthAmbiguousName,
            fromDerivedType: fromDerivedType
        )
        // Issue #2114: probe for `Slice(int, int)` by enumerating candidates and
        // comparing parameter types with IsSameAs, rather than the reflection
        // overload that takes a runtime Type[]. Exclude generic `Slice<U>(int, int)` (#6388).
        let placeholderSym = TypeSymbol.Object
        let sliceCandidates = List[(Symbol TypeSymbol, Member MemberInfo)]()
        for candidateType in EnumerateNativeShapeTypes(clrType) {
            let flags = ClrMemberVisibility.Widen(
                BindingFlags.Public | BindingFlags.Instance,
                fromDerivedType || CanAccessInternalsOf(candidateType)
            )
            for candidate in candidateType.GetMethods(flags) {
                if candidate.Name != "Slice" || candidate.IsGenericMethod {
                    continue
                }
                let includeInternal = CanAccessInternalsOf(candidate.DeclaringType)
                let isVisible = if fromDerivedType {
                    ClrMemberVisibility.IsVisibleFromDerived(candidate, includeInternal)
                } else {
                    ClrMemberVisibility.IsVisible(candidate, includeInternal)
                }
                if !isVisible {
                    continue
                }
                let sliceParams = candidate.GetParameters()
                if sliceParams.Length == 2 &&
                    sliceParams[0].ParameterType.IsSameAs(typeof(int32)) &&
                    sliceParams[1].ParameterType.IsSameAs(typeof(int32)) {
                    sliceCandidates.Add((placeholderSym, candidate))
                }
            }
        }
        let hasSlice = TryResolveClrMemberCandidates(sliceCandidates, out var sliceWinner, out var sliceAmbiguous)
        if hasLength && hasSlice {
            lengthMember = lengthProp
            sliceMethod = cast[MethodInfo](sliceWinner.Member)
            return true
        }
        if hasLength && sliceAmbiguous {
            ambiguous = true
            ambiguousName = "Slice"
        } else if lengthAmbiguous && (hasSlice || sliceAmbiguous) {
            ambiguous = true
            ambiguousName = lengthAmbiguousName
        }
        return false
    }

    shared {
        /// Issue #4986: the names of the members `Nullable<T>` itself
        /// declares (`HasValue`, `Value`, `GetValueOrDefault`). Overrides of
        /// `object` members and accessor methods are left out, since every
        /// narrowed `T` has those already.
        private let NullableOnlyMemberNames HashSet[string] = HashSet[string](
            typeof(System.Nullable[_])
                .GetMembers(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                .Where(
                    (member MemberInfo) -> switch member {
                        case method is MethodInfo: !method.IsSpecialName &&
                            method.GetBaseDefinition().DeclaringType == method.DeclaringType
                        case _ is PropertyInfo: true
                        default: false
                    }
                )
                .Select((member MemberInfo) -> member.Name),
            StringComparer.Ordinal
        )

        /// Issue #4986: the identifier token that names the first member an
        /// accessor step looks up: `Value` in `n.Value.X`,
        /// `GetValueOrDefault` in `n.GetValueOrDefault(7)`.
        /// @param rightPart The syntax after the receiver's `.`.
        /// @param callSyntax The unbound head call, or `nil` for a method group.
        /// @returns The head identifier token, or `nil` without a member name
        /// or for explicit generic calls (`Nullable<T>` has no generic methods).
        private func AccessorHeadToken(rightPart ExpressionSyntax?, out callSyntax CallExpressionSyntax?) SyntaxToken? {
            callSyntax = nil
            switch rightPart {
                case name is NameExpressionSyntax {
                    return name.IdentifierToken
                }
                case call is CallExpressionSyntax when call.TypeArgumentList == nil {
                    callSyntax = call
                    return call.Identifier
                }
                case accessor is AccessorExpressionSyntax {
                    return AccessorHeadToken(accessor.LeftPart, out callSyntax)
                }
                case index is IndexExpressionSyntax {
                    return AccessorHeadToken(index.Target, out callSyntax)
                }
                case creation is ObjectCreationExpressionSyntax {
                    return AccessorHeadToken(creation.Target, out callSyntax)
                }
                case collection is CollectionInitializerExpressionSyntax {
                    return AccessorHeadToken(collection.Target, out callSyntax)
                }
                case unary is UnaryExpressionSyntax when unary.OperatorToken.Kind == SyntaxKind.BangBangToken {
                    return AccessorHeadToken(unary.Operand, out callSyntax)
                }
            }
            return nil
        }

        private func TryGetTupleElementIndex(memberName string, tupleType TupleTypeSymbol, out zeroBased int32) bool {
            if string.IsNullOrEmpty(memberName) {
                zeroBased = -1
                return false
            }
            // ADR-0172: a declared element name resolves to its position;
            // `ItemN` and the zero-based `.N` selectors below stay valid on
            // named tuples too.
            if tupleType.TryGetElementIndexByName(memberName, out zeroBased) {
                return true
            }
            if int32.TryParse(memberName, out var numericIndex) && numericIndex >= 0 && numericIndex < tupleType.Arity {
                zeroBased = numericIndex
                return true
            }
            if memberName.StartsWith("Item", StringComparison.Ordinal) &&
                int32.TryParse(memberName.Substring(4), out var oneBased) &&
                oneBased >= 1 &&
                oneBased <= tupleType.Arity {
                zeroBased = oneBased - 1
                return true
            }
            zeroBased = -1
            return false
        }

        private func RequiresSymbolicTupleElementInvocation(tupleType TupleTypeSymbol, index int32) bool {
            if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(tupleType.ElementTypes[index], out _) {
                return false
            }
            if !MemberLookupHandleQueries.TryGetLegacyClrType(tupleType, out var tupleClr) {
                return true
            }
            let fieldName = "Item" + (index + 1).ToString(CultureInfo.InvariantCulture)
            let field FieldInfo? = ClrTypeUtilities.SafeGetField(
                tupleClr,
                fieldName,
                BindingFlags.Public | BindingFlags.Instance
            )
            return field == nil || !ClrTypeUtilities.IsDelegateType(field.FieldType)
        }

        /// Issue #3649: a DECLARED tuple element name (ADR-0172 — `t.f(10)`)
        /// never exists as a member on the tuple's CLR backing (element names are
        /// metadata-only; only `ItemN` fields are real), so a call through a
        /// declared name must always bind as element read + indirect invocation.
        /// Without this, only the (cref:RequiresSymbolicTupleElementInvocation)
        /// cases took the indirect path and `t.f(10)` fell through to CLR
        /// method lookup on `ValueTuple`, reporting "Cannot find function f"
        /// even though `let a = t.f; a(10)` worked. Positional `ItemN` /
        /// `.N` spellings keep their existing paths.
        private func RequiresDeclaredNameTupleElementInvocation(
            memberName string,
            tupleType TupleTypeSymbol,
            index int32
        ) bool {
            if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(tupleType.ElementTypes[index], out _) {
                return false
            }
            // Only declared element names need the indirect path here; the
            // canonical `ItemN` spelling resolves against the real CLR field, and
            // a declared name that IS `ItemN` behaves identically either way.
            return tupleType.TryGetElementIndexByName(memberName, out var namedIndex) && namedIndex == index
        }

        private func RefersToSameMemberSlot(
            selected BoundExpression,
            declared BoundExpression,
            receiverType TypeSymbol
        ) bool {
            var selected = selected
            var declared = declared
            selected = UnwrapTransparentMemberResult(selected)
            declared = UnwrapTransparentMemberResult(declared)
            return switch (selected, declared) {
                case {
                    Item1: left is BoundFieldAccessExpression,
                    Item2: right is BoundFieldAccessExpression
                }: object.ReferenceEquals(left.Field, right.Field) ||
                    (
                        left.Field.Declaration != nil &&
                            object.ReferenceEquals(left.Field.Declaration, right.Field.Declaration)
                    )
                case {
                    Item1: left is BoundPropertyAccessExpression,
                    Item2: right is BoundPropertyAccessExpression
                }: SamePropertySlot(left.Property, right.Property, MemberOperation.Read, receiverType)
                case {
                    Item1: left is BoundClrPropertyAccessExpression,
                    Item2: right is BoundClrPropertyAccessExpression
                }: SameClrMemberSlot(left.Member, right.Member, MemberOperation.Read)
                case {Item1: left is BoundMethodGroupExpression, Item2: right is BoundMethodGroupExpression}: left
                    .Candidates
                    .Length == right
                    .Candidates
                    .Length &&
                    left.Candidates.All(
                        (candidate FunctionSymbol) -> right.Candidates.Any(
                            (other FunctionSymbol) -> SameMethodSlot(candidate, other)
                        )
                    )
                case {Item1: left is BoundClrMethodGroupExpression, Item2: right is BoundClrMethodGroupExpression}: left
                    .Candidates
                    .Length == right
                    .Candidates
                    .Length &&
                    left.Candidates.All(
                        (candidate MethodInfo) -> right.Candidates.Any(
                            (other MethodInfo) -> SameClrMethodSlot(candidate, other)
                        )
                    )
                default: false
            }
        }

        private func UnwrapTransparentMemberResult(expression BoundExpression) BoundExpression {
            var expression = expression
            while expression is BoundDereferenceExpression dereference {
                expression = dereference.Operand
            }
            return expression
        }

        private func IsFieldAtLeastAsNearAsProperty(
            receiver StructSymbol,
            fieldOwner StructSymbol,
            property PropertySymbol,
            propertyOwner StructSymbol
        ) bool {
            var propertyOwner = propertyOwner
            // Interface-field adapters are emitted on the implementing type but
            // represent the backing field's declaration for source lookup.
            if property.Declaration == nil && property.BackingField is {} backingField {
                if property.BackingFieldDeclaringType is {} backingOwner {
                    propertyOwner = backingOwner
                } else {
                    for candidate in receiver.GetHierarchy() {
                        if candidate.Fields.Any((field FieldSymbol) -> object.ReferenceEquals(field, backingField)) ||
                            (candidate.Definition ?? candidate).Fields.Any(
                                (field FieldSymbol) -> object.ReferenceEquals(field, backingField)
                            ) {
                            propertyOwner = candidate
                            break
                        }
                    }
                }
            }
            for candidate in receiver.GetHierarchy() {
                if object.ReferenceEquals(candidate, fieldOwner) ||
                    object.ReferenceEquals(candidate.Definition, fieldOwner.Definition ?? fieldOwner) {
                    return true
                }
                if object.ReferenceEquals(candidate, propertyOwner) ||
                    object.ReferenceEquals(candidate.Definition, propertyOwner.Definition ?? propertyOwner) {
                    return false
                }
            }
            return true
        }

        private func RewrapTransparentMemberResult(
            original BoundExpression,
            replacement BoundExpression
        ) BoundExpression -> if original is BoundDereferenceExpression dereference {
            cast[BoundExpression](
                BoundDereferenceExpression(
                    dereference.Syntax,
                    RewrapTransparentMemberResult(dereference.Operand, replacement)
                )
            )
        } else {
            replacement
        }

        private func SamePropertySlot(
            selected PropertySymbol,
            declared PropertySymbol,
            operation MemberOperation,
            receiverType TypeSymbol,
            declaredOwner InterfaceSymbol? = nil
        ) bool {
            let HasRequiredAccessor = func(property PropertySymbol, operation MemberOperation) bool {
                return if operation == MemberOperation.Read { property.HasGetter } else { property.HasSetter }
            }
            if !HasRequiredAccessor(selected, operation) || !HasRequiredAccessor(declared, operation) {
                return false
            }
            for var current PropertySymbol? = selected; current != nil; current = current!!.OverriddenProperty {
                if object.ReferenceEquals(current, declared) ||
                    (current.Declaration != nil && object.ReferenceEquals(current.Declaration, declared.Declaration)) {
                    return true
                }
            }
            let selectedAccessor FunctionSymbol? = if operation == MemberOperation.Read {
                selected.GetterSymbol
            } else {
                selected.SetterSymbol
            }
            let declaredAccessor FunctionSymbol? = if operation == MemberOperation.Read {
                declared.GetterSymbol
            } else {
                declared.SetterSymbol
            }
            if selectedAccessor != nil &&
                declaredAccessor != nil &&
                (
                    SameMethodSlot(selectedAccessor, declaredAccessor) ||
                        object.ReferenceEquals(selectedAccessor.ExplicitInterfaceMember, declaredAccessor) ||
                        object.ReferenceEquals(selected.ExplicitInterfaceMember, declared)
                ) {
                return true
            }
            if !CanRecoverInterfacePropertySlot(selected, declared, operation, receiverType) {
                return false
            }
            return selected.Name == declared.Name &&
                object.Equals(selected.Type, declaredOwner?.SubstituteMemberType(declared.Type) ?? declared.Type) &&
                selected.ReturnRefKind == declared.ReturnRefKind &&
                selected.Parameters.Length == declared.Parameters.Length &&
                selected
                    .Parameters
                    .Zip(declared.Parameters)
                    .All(
                        (
                            pair(First ParameterSymbol, Second ParameterSymbol)
                        ) -> RefCapabilities.DeclarationSlotRefKindsCompatible(
                            pair.First.RefKind,
                            pair.Second.RefKind
                        ) &&
                            object.Equals(
                                pair.First.Type,
                                declaredOwner?.SubstituteMemberType(pair.Second.Type) ?? pair.Second.Type
                            )
                    )
        }

        private func CanRecoverInterfacePropertySlot(
            selected PropertySymbol,
            declared PropertySymbol,
            operation MemberOperation,
            receiverType TypeSymbol
        ) bool {
            let selectedAccessor = if operation == MemberOperation.Read {
                selected.GetterSymbol
            } else {
                selected.SetterSymbol
            }
            let declaredAccessor = if operation == MemberOperation.Read {
                declared.GetterSymbol
            } else {
                declared.SetterSymbol
            }
            let declaredOwner = declared.ContainingType ?? declaredAccessor?.ContainingType
            if !(declaredOwner is InterfaceSymbol) ||
                selected.HasExplicitInterfaceClause ||
                (operation == MemberOperation.Read && (!selected.HasGetter || !declared.HasGetter)) ||
                (operation == MemberOperation.Write && (!selected.HasSetter || !declared.HasSetter)) {
                return false
            }
            // The competing explicit implementation must be looked up on the
            // narrowed receiver's own hierarchy: for an inherited public member the
            // selected owner is the base type, which cannot see a derived class
            // re-implementing the interface explicitly. An unresolvable receiver
            // keeps the concrete access (fail-safe).
            if GetReceiverStruct(receiverType) is not{} implementationType {
                return false
            }
            return !implementationType
                .GetHierarchy()
                .SelectMany(
                    func(type StructSymbol) IEnumerable[PropertySymbol] {
                        return type.Properties
                    }
                )
                .Any(
                    (property PropertySymbol) -> !object.ReferenceEquals(property, selected) &&
                        (
                            object.ReferenceEquals(property.ExplicitInterfaceMember, declared) ||
                                (
                                    operation == MemberOperation.Read &&
                                        object.ReferenceEquals(
                                            property.GetterSymbol?.ExplicitInterfaceMember,
                                            declared.GetterSymbol
                                        )
                                ) ||
                                (
                                    operation == MemberOperation.Write &&
                                        object.ReferenceEquals(
                                            property.SetterSymbol?.ExplicitInterfaceMember,
                                            declared.SetterSymbol
                                        )
                                )
                        )
                )
        }

        private func GetReceiverStruct(receiverType TypeSymbol) StructSymbol? -> (
            if receiverType.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                nullableUnderlying
            } else {
                receiverType
            }
        ) as StructSymbol

        private func SameMethodSlot(left FunctionSymbol, right FunctionSymbol) bool {
            for var current FunctionSymbol? = left; current != nil; current = current!!.OverriddenMethod {
                if object.ReferenceEquals(current, right) ||
                    (current.Declaration != nil && object.ReferenceEquals(current.Declaration, right.Declaration)) {
                    return true
                }
            }
            return false
        }

        private func SameClrMemberSlot(left MemberInfo, right MemberInfo, operation MemberOperation) bool {
            return switch left {
                case leftMethod is MethodInfo when right is MethodInfo rightMethod: SameClrMethodSlot(
                    leftMethod,
                    rightMethod
                )
                case leftProperty is PropertyInfo when right is PropertyInfo rightProperty: SameClrPropertySlot(
                    leftProperty,
                    rightProperty,
                    operation
                )
                default: left.MetadataToken == right.MetadataToken && object.ReferenceEquals(left.Module, right.Module)
            }
        }

        internal func SameClrMethodSlot(left MethodInfo, right MethodInfo) bool {
            let leftBase = ClrSignatureMetadata.GetBaseSlotDefinition(left)
            let rightBase = ClrSignatureMetadata.GetBaseSlotDefinition(right)
            if object.ReferenceEquals(leftBase, rightBase) {
                return true
            }
            if ClrTypeUtilities.IsUnfinishedEmitType(leftBase.DeclaringType) ||
                ClrTypeUtilities.IsUnfinishedEmitType(rightBase.DeclaringType) {
                return false
            }
            return leftBase.MetadataToken == rightBase.MetadataToken &&
                object.ReferenceEquals(leftBase.Module, rightBase.Module)
        }

        private func SameClrPropertySlot(left PropertyInfo, right PropertyInfo, operation MemberOperation) bool {
            let leftAccessor MethodInfo? = if operation == MemberOperation.Read {
                left.GetMethod
            } else {
                left.SetMethod
            }
            let rightAccessor MethodInfo? = if operation == MemberOperation.Read {
                right.GetMethod
            } else {
                right.SetMethod
            }
            return leftAccessor != nil && rightAccessor != nil && SameClrMethodSlot(leftAccessor, rightAccessor)
        }

        private func DeclaredReceiver(variable VariableSymbol, syntax SyntaxNode?) BoundExpression {
            return if variable.Type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                BoundVariableExpression(syntax, variable, nullableUnderlying)
            } else {
                BoundVariableExpression(syntax, variable)
            }
        }

        private func FindDeclaredMethod(
            declaredType TypeSymbol,
            name string,
            selected FunctionSymbol,
            receiverType TypeSymbol
        ) FunctionSymbol? {
            var declaredType = declaredType
            declaredType = if declaredType.TryGetStatedNullableUnderlying(out var declaredUnderlying) {
                declaredUnderlying
            } else {
                declaredType
            }
            var candidateArray = Array.Empty[FunctionSymbol]()
            if declaredType is StructSymbol structType {
                candidateArray = structType.GetMethodsIncludingInherited(name).ToArray()
            } else if declaredType is InterfaceSymbol interfaceType {
                candidateArray = interfaceType
                    .SelfAndAllBaseInterfaces()
                    .SelectMany(
                        func(current InterfaceSymbol) IEnumerable[FunctionSymbol] {
                            return current.GetMethods(name)
                        }
                    )
                    .ToArray()
            }
            var overridden FunctionSymbol? = selected
            while overridden != nil {
                let exact FunctionSymbol? = candidateArray.FirstOrDefault(
                    (candidate FunctionSymbol) -> object.ReferenceEquals(candidate, overridden) ||
                        (
                            overridden!!.Declaration != nil &&
                                object.ReferenceEquals(candidate.Declaration, overridden!!.Declaration)
                        )
                )
                if exact != nil {
                    return exact
                }
                overridden = overridden.OverriddenMethod
            }
            if selected.ExplicitInterfaceMember is {} explicitInterfaceMember {
                let exactInterfaceMatch FunctionSymbol? = candidateArray.FirstOrDefault(
                    (candidate FunctionSymbol) -> SameMethodSlot(explicitInterfaceMember, candidate)
                )
                if exactInterfaceMatch != nil {
                    return exactInterfaceMatch
                }
            }
            if !(declaredType is InterfaceSymbol) {
                return nil
            }
            let interfaceMatches = candidateArray
                .Where(
                    (candidate FunctionSymbol) -> HasSameCallableSignature(candidate, selected) &&
                        CanRecoverInterfaceMethodSlot(selected, candidate, receiverType)
                )
                .Take(2)
                .ToArray()
            return if interfaceMatches.Length == 1 { interfaceMatches[0] } else { default(FunctionSymbol?) }
        }

        private func CanRecoverInterfaceMethodSlot(
            selected FunctionSymbol,
            declared FunctionSymbol,
            receiverType TypeSymbol
        ) bool {
            if !(declared.ContainingType is InterfaceSymbol) || selected.HasExplicitInterfaceClause {
                return false
            }
            // Scan the narrowed receiver's hierarchy, not the selected member's
            // owner (the base type for an inherited public method); an
            // unresolvable receiver keeps the concrete call (fail-safe).
            if GetReceiverStruct(receiverType) is not{} implementationType {
                return false
            }
            return !implementationType
                .GetHierarchy()
                .SelectMany(
                    func(type StructSymbol) IEnumerable[FunctionSymbol] {
                        return type.Methods
                    }
                )
                .Any(
                    (method FunctionSymbol) -> !object.ReferenceEquals(method, selected) &&
                        method.ExplicitInterfaceMember is {} explicitMember &&
                        SameMethodSlot(explicitMember, declared)
                )
        }

        private func FindDeclaredClrMethod(
            declaredType TypeSymbol,
            selected MethodInfo,
            selectedReturnType TypeSymbol,
            receiverType TypeSymbol
        ) MethodInfo? {
            var declaredType = declaredType
            declaredType = if declaredType.TryGetStatedNullableUnderlying(out var declaredUnderlying) {
                declaredUnderlying
            } else {
                declaredType
            }
            let WithCompatibleReturn = func(method MethodInfo) MethodInfo? {
                return if object.Equals(
                    MemberLookup.GetClrMethodReturnTypeSymbol(declaredType, method),
                    selectedReturnType
                ) {
                    method
                } else {
                    default(MethodInfo?)
                }
            }
            let declaredClrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                declaredType,
                allowSymbolicErasure: true
            )
            if declaredClrType == nil {
                return if IsClrMethodAvailableOnSourceType(declaredType, selected) {
                    WithCompatibleReturn(selected)
                } else {
                    default(MethodInfo?)
                }
            }
            let selectedDefinition = if selected.IsGenericMethod {
                selected.GetGenericMethodDefinition()
            } else {
                selected
            }
            let flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
            let candidates = ClrTypeUtilities.SafeGetMethodsIncludingInterfaces(declaredClrType, flags)
            for candidate in candidates {
                let candidateDefinition = if candidate.IsGenericMethod {
                    candidate.GetGenericMethodDefinition()
                } else {
                    candidate
                }
                if !SameClrMethodSlot(selectedDefinition, candidateDefinition) {
                    continue
                }
                if candidateDefinition.IsGenericMethodDefinition && selected.IsGenericMethod {
                    try {
                        return WithCompatibleReturn(
                            candidateDefinition.MakeGenericMethod(selected.GetGenericArguments())
                        )
                    } catch (ArgumentException) {
                        return nil
                    }
                }
                return WithCompatibleReturn(candidate)
            }
            // Resolve the interface map and competing explicit implementations
            // against the narrowed receiver's CLR type; selected.DeclaringType is
            // the base type for an inherited method. An unresolvable receiver
            // (for example a source type) keeps the concrete call (fail-safe).
            let receiverClrType Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                if receiverType.TryGetStatedNullableUnderlying(out var nullableReceiverUnderlying) {
                    nullableReceiverUnderlying
                } else {
                    receiverType
                },
                allowSymbolicErasure: true
            )
            if !declaredClrType.IsInterface ||
                selected.DeclaringType == nil ||
                receiverClrType == nil ||
                !receiverClrType.IsSealed {
                return nil
            }
            if !ClrTypeUtilities.IsMetadataLoadContextMember(receiverClrType) {
                try {
                    let map_ = receiverClrType.GetInterfaceMap(declaredClrType)
                    for var i = 0; i < map_.TargetMethods.Length; i++ {
                        if SameClrMethodSlot(selectedDefinition, map_.TargetMethods[i]) {
                            return WithCompatibleReturn(map_.InterfaceMethods[i])
                        }
                    }
                    return nil
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) || ex is ArgumentException {
                    /* Continue method resolution without the interface map. */
                }
            }
            if TryFindExplicitMethodImplInterfaceTarget(
                receiverClrType,
                declaredClrType,
                selectedDefinition
            ) is {} explicitTarget {
                if explicitTarget.IsGenericMethodDefinition && selected.IsGenericMethod {
                    try {
                        return WithCompatibleReturn(explicitTarget.MakeGenericMethod(selected.GetGenericArguments()))
                    } catch (ArgumentException) {
                        return nil
                    }
                }
                return WithCompatibleReturn(explicitTarget)
            }
            let implicitMatches = candidates
                .Where(
                    (candidate MethodInfo) -> IsImplicitClrInterfaceImplementation(
                        declaredClrType,
                        receiverClrType,
                        selectedDefinition,
                        candidate
                    )
                )
                .Take(2)
                .ToArray()
            if implicitMatches.Length != 1 {
                return nil
            }
            let implicitMatch = implicitMatches[0]
            if implicitMatch.IsGenericMethodDefinition && selected.IsGenericMethod {
                try {
                    return WithCompatibleReturn(implicitMatch.MakeGenericMethod(selected.GetGenericArguments()))
                } catch (ArgumentException) {
                    return nil
                }
            }
            return WithCompatibleReturn(implicitMatch)
        }

        internal func TryFindExplicitMethodImplInterfaceTarget(
            receiverClrType Type,
            declaredInterfaceType Type,
            selected MethodInfo
        ) MethodInfo? {
            if ClrTypeUtilities.IsUnfinishedEmitType(selected.DeclaringType) {
                return nil
            }
            let selectedToken = selected.MetadataToken
            let selectedModule = selected.Module
            let supersededTargets = HashSet[(Module, int32)]()
            try {
                for var current Type? = receiverClrType; current != nil; current = current!!.BaseType {
                    if !ClrSignatureMetadata.TryGetMethodImplRows(current, out var rows, out var hasUnresolved) {
                        // Without PE metadata on a more-derived type we cannot rule out
                        // an intervening interface reimplementation; retain concrete dispatch.
                        return nil
                    }
                    for row in rows {
                        if !ClrSignatureMetadata.AreSameClrTypeIdentity(
                            row.Target.DeclaringType,
                            declaredInterfaceType
                        ) {
                            continue
                        }
                        let targetKey = (row.Target.Module, row.Target.MetadataToken)
                        if row.BodyToken == selectedToken && object.ReferenceEquals(row.BodyModule, selectedModule) {
                            if !supersededTargets.Contains(targetKey) {
                                return row.Target
                            }
                        } else {
                            supersededTargets.Add(targetKey)
                        }
                    }
                    if hasUnresolved {
                        return nil
                    }
                    // If this type directly declares the interface (or a sub-interface of it),
                    // any ancestor MethodImpl mapping for that interface is superseded by this
                    // reimplementation, so do not recover an ancestor target (#5174).
                    if !ClrSignatureMetadata.TryDeclaresInterfaceOrDerived(
                        current,
                        declaredInterfaceType,
                        out var declaresInterface
                    ) ||
                        declaresInterface {
                        return nil
                    }
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                /* An unreadable MethodImpl row cannot identify the interface target. */
            }
            return nil
        }

        internal func IsImplicitClrInterfaceImplementation(
            interfaceType Type,
            receiverClrType Type,
            selected MethodInfo,
            interfaceMethod MethodInfo
        ) bool {
            if !selected.IsPublic ||
                selected.IsStatic ||
                !selected.IsVirtual ||
                selected.DeclaringType == nil ||
                !ClrTypeUtilities.IsAssignableByName(interfaceType, receiverClrType) ||
                HasExplicitClrInterfaceImplementation(receiverClrType, selected, interfaceMethod) ||
                selected.Name != interfaceMethod.Name ||
                selected.GetGenericArguments().Length != interfaceMethod.GetGenericArguments().Length ||
                !SameClrSignatureType(selected.ReturnType, interfaceMethod.ReturnType) {
                return false
            }
            let selectedParameters = selected.GetParameters()
            let interfaceParameters = interfaceMethod.GetParameters()
            if selectedParameters.Length != interfaceParameters.Length ||
                !selectedParameters
                    .Zip(interfaceParameters)
                    .All(
                        (pair(First ParameterInfo, Second ParameterInfo)) -> SameClrSignatureType(
                            pair.First.ParameterType,
                            pair.Second.ParameterType
                        )
                    ) {
                return false
            }
            let effectiveImpl = FindEffectiveImplicitInterfaceImplementation(
                interfaceType,
                receiverClrType,
                interfaceMethod
            )
            return effectiveImpl != nil && SameClrMethodSlot(selected, effectiveImpl)
        }

        /// Finds the effective public virtual method bound to [`interfaceMethod`](paramref) at
        /// the most-derived class in [`receiverClrType`](paramref)'s hierarchy that directly
        /// declares [`interfaceType`](paramref) (or a sub-interface of it) (#5174).
        private func FindEffectiveImplicitInterfaceImplementation(
            interfaceType Type,
            receiverClrType Type,
            interfaceMethod MethodInfo
        ) MethodInfo? {
            var implementingOwner Type? = nil
            let visitedOwners = HashSet[(Module, int32)]()
            var current Type? = receiverClrType
            while current != nil {
                if !ClrTypeUtilities.IsUnfinishedEmitType(current) &&
                    !ClrTypeUtilities.IsTypeBuilderInstantiation(current) &&
                    !visitedOwners.Add((current.Module, current.MetadataToken)) {
                    break
                }
                if !ClrSignatureMetadata.TryDeclaresInterfaceOrDerived(current, interfaceType, out var declares) {
                    return nil
                }
                if declares {
                    implementingOwner = current
                    break
                }
                current = ClrTypeUtilities.SafeGetBaseType(current)
            }
            if implementingOwner == nil {
                return nil
            }
            let interfaceArity = interfaceMethod.GetGenericArguments().Length
            let interfaceParameters = interfaceMethod.GetParameters()
            const flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.DeclaredOnly
            let visitedBases = HashSet[(Module, int32)]()
            var effectiveMatch MethodInfo? = nil
            var walk Type? = implementingOwner
            while walk != nil {
                if !ClrTypeUtilities.IsUnfinishedEmitType(walk) &&
                    !ClrTypeUtilities.IsTypeBuilderInstantiation(walk) &&
                    !visitedBases.Add((walk.Module, walk.MetadataToken)) {
                    break
                }
                for candidate in ClrTypeUtilities.SafeGetMethods(walk, flags) {
                    if candidate.IsStatic ||
                        !candidate.IsVirtual ||
                        candidate.Name != interfaceMethod.Name ||
                        candidate.GetGenericArguments().Length != interfaceArity ||
                        !SameClrSignatureType(candidate.ReturnType, interfaceMethod.ReturnType) {
                        continue
                    }
                    let candidateParameters = candidate.GetParameters()
                    if candidateParameters.Length == interfaceParameters.Length &&
                        candidateParameters
                            .Zip(interfaceParameters)
                            .All(
                                (pair(First ParameterInfo, Second ParameterInfo)) -> SameClrSignatureType(
                                    pair.First.ParameterType,
                                    pair.Second.ParameterType
                                )
                            ) {
                        if effectiveMatch == nil {
                            effectiveMatch = candidate
                        } else if !SameClrMethodSlot(candidate, effectiveMatch) {
                            // Closed signatures collided across distinct virtual slots
                            // (for example Base<T>.M(T) and Base<T>.M(int) at T = int);
                            // retain concrete dispatch fail-safely (#5174).
                            return nil
                        }
                    }
                }
                walk = ClrTypeUtilities.SafeGetBaseType(walk)
            }
            return effectiveMatch
        }

        internal func HasExplicitClrInterfaceImplementation(
            receiverClrType Type,
            selected MethodInfo,
            interfaceMethod MethodInfo
        ) bool {
            let suffix = "." + interfaceMethod.Name
            let interfaceParameters = interfaceMethod.GetParameters()
            let selectedHasToken = !ClrTypeUtilities.IsUnfinishedEmitType(selected.DeclaringType)
            let interfaceHasToken = !ClrTypeUtilities.IsUnfinishedEmitType(interfaceMethod.DeclaringType)
            const flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            let HasExplicitImplementationInHierarchy = func() bool {
                for var current Type? = receiverClrType; current != nil; current = current!!.BaseType {
                    if interfaceHasToken &&
                        ClrSignatureMetadata.TryGetMethodImplRows(current, out var rows, out var hasUnresolved) {
                        let ifaceToken = interfaceMethod.MetadataToken
                        let ifaceModule = interfaceMethod.Module
                        for row in rows {
                            if row.Target.MetadataToken == ifaceToken &&
                                object.ReferenceEquals(row.Target.Module, ifaceModule) &&
                                ClrSignatureMetadata.AreSameClrTypeIdentity(
                                    row.Target.DeclaringType,
                                    interfaceMethod.DeclaringType
                                ) {
                                if selectedHasToken &&
                                    row.BodyToken == selected.MetadataToken &&
                                    object.ReferenceEquals(row.BodyModule, selected.Module) {
                                    return false
                                }
                                return true
                            }
                        }
                        if hasUnresolved {
                            return true
                        }
                        continue
                    }
                    if ClrTypeUtilities
                        .SafeGetMethods(current, flags)
                        .Any(
                            (candidate MethodInfo) -> !object.ReferenceEquals(candidate, selected) &&
                                candidate.IsPrivate &&
                                candidate.IsVirtual &&
                                candidate.IsFinal &&
                                candidate.Name.EndsWith(suffix, StringComparison.Ordinal) &&
                                candidate
                                    .GetGenericArguments()
                                    .Length == interfaceMethod
                                    .GetGenericArguments()
                                    .Length &&
                                SameClrSignatureType(candidate.ReturnType, interfaceMethod.ReturnType) &&
                                candidate.GetParameters() is {} parameters &&
                                parameters.Length == interfaceParameters.Length &&
                                parameters
                                    .Zip(interfaceParameters)
                                    .All(
                                        (pair(First ParameterInfo, Second ParameterInfo)) -> SameClrSignatureType(
                                            pair.First.ParameterType,
                                            pair.Second.ParameterType
                                        )
                                    )
                        ) {
                        return true
                    }
                }
                return false
            }
            // Walk the receiver's whole hierarchy: a derived class can re-implement
            // the interface explicitly over an inherited public method.
            try {
                return HasExplicitImplementationInHierarchy()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                // An unresolvable base type: assume an explicit implementation
                // exists so no interface slot is recovered (fail-safe).
                return true
            }
        }

        // Compares two signature types structurally. Under MetadataLoadContext the
        // T of I.Map<T> and the T of an implementation are distinct reflection
        // objects, so raw Type equality rejects valid generic methods. Generic
        // parameters compare by kind and ordinal; compound types recurse.
        private func SameClrSignatureType(left Type, right Type) bool {
            if object.ReferenceEquals(left, right) || left == right {
                return true
            }
            if left.IsGenericParameter || right.IsGenericParameter {
                // Only method-level parameters match by ordinal; a type-level
                // parameter of a different declaring type is a different type.
                return left.IsGenericParameter &&
                    right.IsGenericParameter &&
                    left.DeclaringMethod != nil &&
                    right.DeclaringMethod != nil &&
                    left.GenericParameterPosition == right.GenericParameterPosition
            }
            if left.HasElementType || right.HasElementType {
                return left.HasElementType &&
                    right.HasElementType &&
                    left.IsArray == right.IsArray &&
                    left.IsByRef == right.IsByRef &&
                    left.IsPointer == right.IsPointer &&
                    (!left.IsArray || left.GetArrayRank() == right.GetArrayRank()) &&
                    left.GetElementType() is {} leftElement &&
                    right.GetElementType() is {} rightElement &&
                    SameClrSignatureType(leftElement, rightElement)
            }
            if left.IsGenericType && right.IsGenericType {
                let leftArguments = left.GetGenericArguments()
                let rightArguments = right.GetGenericArguments()
                return leftArguments.Length == rightArguments.Length &&
                    left.GetGenericTypeDefinition() is {} leftDefinition &&
                    right.GetGenericTypeDefinition() is {} rightDefinition &&
                    (
                        leftDefinition == rightDefinition ||
                            ClrTypeUtilities.AreSameDefinition(leftDefinition, rightDefinition)
                    ) &&
                    leftArguments
                        .Zip(rightArguments)
                        .All((pair(First Type, Second Type)) -> SameClrSignatureType(pair.First, pair.Second))
            }
            return false
        }

        private func IsClrMethodAvailableOnSourceType(declaredType TypeSymbol, selected MethodInfo) bool {
            let declaringClrType Type? = selected.DeclaringType
            if declaringClrType == nil {
                return false
            }
            if declaringClrType.FullName == typeof(object).FullName {
                return true
            }
            if declaredType is not StructSymbol structType {
                return false
            }
            for current in structType.GetHierarchy() {
                if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    current.ImportedBaseType,
                    allowSymbolicErasure: true
                ) is {} importedBase &&
                    ClrTypeUtilities.IsAssignableByName(declaringClrType, importedBase) {
                    return true
                }
                if current.ImplementedClrInterfaces.Any(
                    (type TypeSymbol) -> MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        type,
                        allowSymbolicErasure: true
                    ) is {} clrInterface &&
                        ClrTypeUtilities.IsAssignableByName(declaringClrType, clrInterface)
                ) {
                    return true
                }
            }
            return false
        }

        private func HasSameCallableSignature(candidate FunctionSymbol, selected FunctionSymbol) bool {
            if candidate.Parameters.Length != selected.Parameters.Length ||
                candidate.TypeParameters.Length != selected.TypeParameters.Length ||
                candidate.ReturnRefKind != selected.ReturnRefKind {
                return false
            }
            let typeParameterMap = candidate
                .TypeParameters
                .Zip(selected.TypeParameters)
                .ToDictionary(
                    (pair(First TypeParameterSymbol, Second TypeParameterSymbol)) -> pair.First,
                    (pair(First TypeParameterSymbol, Second TypeParameterSymbol)) -> cast[TypeSymbol](pair.Second)
                )
            if !object.Equals(StructSymbol.SubstituteTypeParameters(candidate.Type, typeParameterMap), selected.Type) {
                return false
            }
            for var i = 0; i < candidate.Parameters.Length; i++ {
                if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                    candidate.Parameters[i].RefKind,
                    selected.Parameters[i].RefKind
                ) ||
                    !object.Equals(
                        StructSymbol.SubstituteTypeParameters(candidate.Parameters[i].Type, typeParameterMap),
                        selected.Parameters[i].Type
                    ) {
                    return false
                }
            }
            return true
        }

        /// Returns whether CLR instance lookup may continue through a receiver:
        /// the receiver has a loadable (cref:TypeSymbol.ClrType) and its
        /// type is not a (cref:NullableTypeSymbol) — that is, nobody has
        /// stated it `T?`. A receiver that IS stated nullable, whether a
        /// source-declared `T?`, an annotated-nullable imported member
        /// (`e.InnerException`) or a generic member substituted with a
        /// nullable type argument (`Box[string?].Value`), must be narrowed,
        /// asserted (`!!`) or read through `?.` first.
        ///
        /// This predicate never sees a (cref:PlatformTypeSymbol): both
        /// callers run `PlatformCoercion.InsertCheck` on the receiver first
        /// (the read path through `CheckPlatformReceiver`, the write path
        /// explicitly in `BindMemberFieldAssignmentExpression`), which inserts
        /// ADR-0186 §4's nil check and unwraps `T!` to its underlying
        /// `T`. That coercion, not this test, answers an oblivious receiver's
        /// safety question.
        ///
        /// <b>Issue #4356.</b> This test used to carry a second disjunct,
        /// `|| receiver is BoundClrPropertyAccessExpression`, which let lookup
        /// continue through ANY nullable receiver that happened to be an imported
        /// field or property read. It was added (#2459) for oblivious members,
        /// which ADR-0136 imported as `T?`; ADR-0186's `T!` now handles
        /// those. But it tested the kind of bound node rather than where the
        /// nullability came from, so it also waved through stated-nullable chains
        /// with no narrowing and no nil check. ADR-0186 step 4 kept it only because
        /// cs2gs output depended on it; #4356 fixed cs2gs and deleted it, along
        /// with its twin in (cref:TryGetUserInstanceMemberReceiverType).
        private func CanBindClrInstanceMember(receiver BoundExpression?) bool {
            return receiver?.Type != nil &&
                MemberLookupHandleQueries.HasImportedClrMemberSurface(receiver.Type) &&
                !receiver.Type.IsStatedNullable
        }

        /// Returns the G#-declared class or struct whose instance members a
        /// receiver reads. A stated-nullable receiver (`T?`) does not qualify
        /// here either (issue #4356): an imported read projected to a G# class
        /// through a nullable type argument (#4121) used to be accepted when it was
        /// a (cref:BoundClrPropertyAccessExpression), the same node-shape
        /// carve-out (cref:CanBindClrInstanceMember) carried.
        /// @param receiver The bound receiver.
        /// @param receiverType The receiver's G# struct/class symbol.
        /// @returns `true` when the receiver is a G# struct/class.
        private func TryGetUserInstanceMemberReceiverType(
            receiver BoundExpression,
            @NotNullWhen(true) out receiverType StructSymbol?
        ) bool {
            receiverType = receiver.Type as StructSymbol
            return receiverType != nil
        }

        /// Issue #3311: resolves the effective receiver type used for CLR
        /// instance-member lookup. A receiver with a loadable
        /// (cref:TypeSymbol.ClrType) is used as-is
        /// ((cref:CanBindClrInstanceMember)); an open-generic
        /// `map[K, V]` receiver — whose ClrType is null by construction when
        /// K or V is a type parameter — surfaces the symbolic constructed
        /// `Dictionary[K, V]` view instead, so the interop member surface
        /// (`.Keys`, `.Values`, `.Count`, method groups) resolves
        /// exactly as on an explicitly-typed `Dictionary[K, V]` receiver.
        /// @param receiver The bound receiver expression.
        /// @param effectiveType The effective lookup type, on success.
        /// @returns `true` when CLR instance lookup may proceed.
        private func TryGetClrInstanceMemberReceiverType(
            receiver BoundExpression?,
            @NotNullWhen(true) out effectiveType TypeSymbol?,
            references ReferenceResolver? = nil
        ) bool {
            if CanBindClrInstanceMember(receiver) {
                // CanBindClrInstanceMember proves that the receiver expression is present.
                effectiveType = receiver!!.Type
                return true
            }
            // Issue #3311 (open maps) and ADR-0174 D12 (channels over symbolic
            // elements): surface the symbolic constructed BCL view.
            if receiver?.Type is TypeSymbol receiverType &&
                MemberLookup.TryGetSymbolicOpenReceiverView(receiverType, references, out var symbolicView) {
                effectiveType = symbolicView
                return true
            }
            effectiveType = nil
            return false
        }

        private func IsRectangularArrayType(type TypeSymbol) bool -> GetRectangularArrayTypeForBinding(type) != nil

        private func GetRectangularArrayTypeForBinding(type TypeSymbol) RectangularArrayTypeSymbol? {
            if type is RectangularArrayTypeSymbol rectangular {
                return rectangular
            }
            if type.IsStatedNullable {
                return nil
            }
            return if MemberLookupHandleQueries.TryGetImportedArrayShape(type, out var rank, out _, out var elemSym) &&
                rank > 1 &&
                elemSym != nil {
                RectangularArrayTypeSymbol.Get(elemSym, rank)
            } else {
                default(RectangularArrayTypeSymbol?)
            }
        }

        private func TryGetUserIndexer(
            target InterfaceSymbol,
            @NotNullWhen(true) out indexer PropertySymbol?,
            out substitution Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) bool {
            indexer = nil
            substitution = nil
            for iface in target.SelfAndAllBaseInterfaces() {
                let def = iface.Definition ?? iface
                for p in def.Properties {
                    if p.IsIndexer {
                        indexer = p
                        break
                    }
                }
                if indexer != nil {
                    break
                }
            }
            if indexer == nil {
                return false
            }
            // Build the type-parameter substitution for a constructed generic
            // receiver (e.g. `IBox[int32]` over `interface IBox[T]`).
            if !target.TypeArguments.IsDefaultOrEmpty &&
                target.Definition is {} targetDef &&
                !object.ReferenceEquals(targetDef, target) {
                let defTps = targetDef.TypeParameters
                if !defTps.IsDefaultOrEmpty && defTps.Length == target.TypeArguments.Length {
                    substitution = Dictionary[TypeParameterSymbol, TypeSymbol](defTps.Length)
                    for var i = 0; i < defTps.Length; i++ {
                        substitution!![defTps[i]] = target.TypeArguments[i]
                    }
                }
            }
            return true
        }

        internal func MapErasedIndexerElementType(target ImportedTypeSymbol, closedIndexer PropertyInfo) TypeSymbol {
            // Issue #313 (HasTypeParameterArgument): substitute the open indexer's
            // generic-parameter result back through the target's symbolic type
            // arguments so `list[i]` on `List[T]` is typed as `T`.
            // Issue #671: also substitute when the target is a constructed
            // generic with G# user-defined or nested-symbolic type arguments
            // (e.g. `outer[0]` on `List[List[MyGs]]` -> `List[MyGs]`); without
            // this the element would type-erase to `List<object>` and downstream
            // member access on the result would emit against the wrong parent.
            // ADR-0172: `HasSubstitutableTypeArgument` only counts a DIRECT named
            // tuple argument; a named tuple nested deeper in the argument
            // (`List[[](a int32, b string)]`) still needs the substitution to
            // surface its names, so widen the gate here without changing the
            // property's broader (conversion/lowering) meaning.
            if (
                target.HasSubstitutableTypeArgument ||
                    (
                        !target.TypeArguments.IsDefaultOrEmpty &&
                            target.TypeArguments.Any(TypeSymbol.ContainsNamedTupleElements)
                    )
            ) &&
                target.OpenDefinition is Type openDefinition {
                try {
                    let openIndexer = MemberLookup.FindOpenIndexerDefinition(openDefinition, closedIndexer)
                    if openIndexer?.PropertyType is Type openElement {
                        // ADR-0056 §1/§2: a ref-returning indexer (e.g. `Span[T]`)
                        // surfaces its element as `T&`; map it through a
                        // `ByRefTypeSymbol` so §1 auto-dereference applies.
                        let openCore = if openElement.IsByRef { openElement.GetElementType()!! } else { openElement }
                        if openCore.IsGenericParameter {
                            let position = openCore.GenericParameterPosition
                            if position >= 0 && position < target.TypeArguments.Length {
                                let arg = target.TypeArguments[position]
                                return if openElement.IsByRef {
                                    cast[TypeSymbol](ByRefTypeSymbol.Get(arg))
                                } else {
                                    arg
                                }
                            }
                        }
                        // Issue #3501: an indexer whose result merely MENTIONS the
                        // receiver's type parameter inside a constructed generic —
                        // `ILookup[TKey, TElement].this[TKey]` returning
                        // `IEnumerable[TElement]` — fell through the bare-slot case
                        // above and used the erased closed shape, so a lookup over
                        // a same-compilation element type surfaced
                        // `IEnumerable[object]` and every member read on the
                        // iterated element failed GS0158. Recover the substituted
                        // shape via the same recursive projection the method-
                        // parameter path uses (#2365).
                        if openCore.ContainsGenericParameters {
                            // ADR-0193 Phase 2: merged, like every sibling
                            // indexer read (`GetClrPropertyTypeSymbol`).
                            var projected TypeSymbol? = MemberLookup.GetClrMemberValueTypeSymbol(
                                openIndexer,
                                openDefinition,
                                target.TypeArguments
                            )
                            if projected is ByRefTypeSymbol projectedByRef {
                                projected = projectedByRef.PointeeType
                            }
                            if projected != nil &&
                                projected != TypeSymbol.Error &&
                                (
                                    TypeSymbol.RequiresSymbolicProjection(projected) ||
                                        TypeSymbol.ContainsNamedTupleElements(projected)
                                ) {
                                return if openElement.IsByRef {
                                    cast[TypeSymbol](ByRefTypeSymbol.Get(projected))
                                } else {
                                    projected
                                }
                            }
                        }
                    }
                } catch (AmbiguousMatchException) {
                    // Fall back to the erased element type below.
                }
            }
            // Symbolic receivers were projected above. Preserve the remaining closed signature's array surface and modifiers.
            return ClrNullability.GetPropertyTypeSymbol(closedIndexer)
        }

        // Issue #1301: resolve the element type of a closed indexer against the
        // receiver's symbolic type arguments, mirroring the normal `this[int]`
        // index path. Routing the from-end (`a[^n]`) / `System.Index` indexer
        // paths through here keeps a user-defined element type `T` (whose
        // `ClrType` is null during binding) typed as `T` instead of erasing to
        // `object`.
        private func ResolveIndexerElementType(targetType TypeSymbol, indexer PropertyInfo) TypeSymbol {
            if targetType is ImportedTypeSymbol imported {
                return MapErasedIndexerElementType(imported, indexer)
            }
            return MemberLookup.GetClrPropertyTypeSymbol(targetType, indexer, projectOnlyWhenSymbolicallyRequired: true)
        }

        // ADR-0118 / issue #944: locate a user-declared indexer member on a (possibly
        // constructed-generic) user type and, for a constructed type, build the
        // type-parameter substitution from the receiver's type arguments. The
        // returned PropertySymbol is the OPEN indexer on the type definition so its
        // get_Item/set_Item accessors resolve to the emitted MethodDef handles.
        private func TryGetUserIndexer(
            target StructSymbol,
            @NotNullWhen(true) out indexer PropertySymbol?,
            out substitution Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) bool {
            indexer = nil
            substitution = nil
            let definition = target.Definition ?? target
            for c in definition.GetHierarchy() {
                for p in c.Properties {
                    if p.IsIndexer {
                        indexer = p
                        break
                    }
                }
                if indexer != nil {
                    break
                }
            }
            if indexer == nil {
                return false
            }
            // Build the type-parameter substitution for a constructed generic
            // receiver (e.g. `Repo[int32]` over `class Repo[T]`).
            if !target.TypeArguments.IsDefaultOrEmpty &&
                target.Definition != nil &&
                !object.ReferenceEquals(target.Definition, target) {
                let defTps = target.Definition!!.TypeParameters
                if !defTps.IsDefaultOrEmpty && defTps.Length == target.TypeArguments.Length {
                    substitution = Dictionary[TypeParameterSymbol, TypeSymbol](defTps.Length)
                    for var i = 0; i < defTps.Length; i++ {
                        substitution!![defTps[i]] = target.TypeArguments[i]
                    }
                }
            }
            return true
        }

        /// Issue #1330: recover the symbolic type of a static member read on a
        /// generic type constructed over an in-scope generic type parameter (e.g.
        /// `Comparer[TResult].Default`). The receiver's closed CLR shape is
        /// type-erased (`Comparer<object>`), so reflection reports the
        /// member's open type closed over `object`. Walk the open member on the
        /// receiver's (cref:ImportedTypeSymbol.OpenDefinition) and project its
        /// type using the receiver's symbolic (cref:ImportedTypeSymbol.TypeArguments).
        /// Returns `null` when no substitution applies.
        private func ResolveStaticMemberTypeFromSymbolicReceiver(
            symbolicReceiver ImportedTypeSymbol,
            closedMember MemberInfo?
        ) TypeSymbol? {
            if symbolicReceiver?.OpenDefinition == nil ||
                symbolicReceiver.TypeArguments.IsDefaultOrEmpty ||
                closedMember == nil {
                return nil
            }
            try {
                const staticFlags = BindingFlags.Public | BindingFlags.Static
                let openMember MemberInfo? = switch closedMember {
                    case _ is PropertyInfo: (
                        ClrTypeUtilities.SafeGetProperty(
                            symbolicReceiver.OpenDefinition,
                            closedMember.Name,
                            staticFlags
                        ) as MemberInfo?
                    )
                    case _ is FieldInfo: (
                        symbolicReceiver.OpenDefinition.GetField(closedMember.Name, staticFlags) as MemberInfo?
                    )
                    default: nil
                }
                let openMemberType Type? = switch openMember {
                    case openProperty is PropertyInfo: openProperty.PropertyType
                    case openField is FieldInfo: openField.FieldType
                    default: default(Type?)
                }
                if openMember == nil || openMemberType == nil {
                    return nil
                }
                let effectiveOpenType = if openMemberType.IsByRef {
                    openMemberType.GetElementType() ?? openMemberType
                } else {
                    openMemberType
                }
                // ADR-0193 Phase 2: merged, as the instance-member readers are.
                let mapped = MemberLookup.GetClrMemberValueTypeSymbol(
                    openMember,
                    symbolicReceiver.OpenDefinition,
                    symbolicReceiver.TypeArguments
                )
                let unwrappedMapped = if mapped is ByRefTypeSymbol byRefMapped {
                    byRefMapped.PointeeType
                } else {
                    mapped
                }
                return if TypeSymbol.ContainsTypeParameter(unwrappedMapped) ||
                    TypeSymbol.IsSameCompilationUserTypeTopLevel(unwrappedMapped) ||
                    effectiveOpenType.IsGenericParameter ||
                    effectiveOpenType.IsGenericType ||
                    effectiveOpenType.ContainsGenericParameters {
                    mapped
                } else {
                    default(TypeSymbol?)
                }
            } catch (AmbiguousMatchException) {
                return nil
            }
        }

        private func IsReadOnlyRefReturn(indexer PropertyInfo) bool -> RefCapabilities.GetReturnRefKind(
            indexer
        ) == RefKind.RefReadOnly

        // Element type for the array/slice slicing path, or null if the target is
        // not an array/slice. Result of slicing is always a `[]T` slice.
        // Issue #1951: internal (not private) so PatternBinder.BindListPattern can
        // reuse the same array/slice-or-metadata-array recognition for list
        // patterns instead of only accepting the in-compilation
        // ArrayTypeSymbol/SliceTypeSymbol.
        internal func GetArraySliceElementType(type TypeSymbol) TypeSymbol? {
            return switch type {
                case arr is ArrayTypeSymbol: arr.ElementType
                case slice is SliceTypeSymbol: slice.ElementType
                case metaArr is MetadataArrayTypeSymbol when metaArr.IsVector: metaArr.ElementType
                case imp is ImportedTypeSymbol when MemberLookupHandleQueries.TryGetLegacyClrType(
                    imp,
                    out var impClr
                ) &&
                    impClr.IsSZArray: if imp.TypeArguments.Length == 1 {
                        imp.TypeArguments[0]
                    } else {
                        ByRefStorageMatching.PreserveReferenceTupleIdentity(
                            impClr.GetElementType(),
                            TypeSymbol.FromClrTypeWithoutNullability(
                                impClr.GetElementType(),
                                NullabilityFreeReason.TypeStructure
                            )
                        )
                    }
                default: if MemberLookupHandleQueries.TryGetLegacyClrType(type, out var annotSzArray) &&
                    annotSzArray.IsSZArray &&
                    type.TryGetAnnotatedTypeArgumentForClrType(annotSzArray.GetElementType()!!, out var annotatedElem) {
                    ByRefStorageMatching.PreserveReferenceTupleIdentity(annotSzArray.GetElementType(), annotatedElem)
                } else {
                    default(TypeSymbol?)
                }
            }
        }

        /// Issue #3907: the static type of a range slice (`src[a..b]`) over an
        /// imported slice shape.
        /// @remarks The slice member is discovered by reflecting on the receiver's
        /// (cref:TypeSymbol.ClrType), and issue #658 erases a type argument
        /// that has no CLR representation while binding — so inside
        /// `class Holder[T]` a `Span[T]` receiver reflects as
        /// `Span<object>` and `Slice` reports that as its return
        /// type. Taking the reflected answer verbatim threw the symbolic `T`
        /// away: `destination[1..]` produced a `Span[object]` that no
        /// longer converted back into the `Span[T]` slot it was sliced
        /// from.
        private func BuildSystemRangeValue(lower RangeBound?, upper RangeBound?) BoundExpression {
            let indexCtor = typeof(Index).GetConstructor([]Type{typeof(int32), typeof(bool)})!!
            let rangeCtor = typeof(Range).GetConstructor([]Type{typeof(Index), typeof(Index)})!!
            let indexSym = TypeSymbol.FromClrTypeWithoutNullability(typeof(Index), NullabilityFreeReason.TypeLiteral)
            let rangeSym = TypeSymbol.FromClrTypeWithoutNullability(typeof(Range), NullabilityFreeReason.TypeLiteral)
            let MakeIndex = func(bound RangeBound?, defaultFromEnd bool) BoundExpression {
                if bound is {IsIndexValue: true} indexValue {
                    return indexValue.Value
                }
                // Issue #1022: a `^n` bound becomes System.Index(n, fromEnd: true);
                // the System.Range value resolves the concrete offset at runtime.
                let value = bound?.Value ?? BoundLiteralExpression(nil, 0)
                let fromEnd = bound?.FromEnd ?? defaultFromEnd
                return BoundClrConstructorCallExpression(
                    nil,
                    typeof(Index),
                    indexCtor,
                    ImmutableArray.Create[BoundExpression](value, BoundLiteralExpression(nil, fromEnd)),
                    indexSym
                )
            }
            // Open lower defaults to the start (0, from-start); open upper defaults
            // to the end (^0, i.e. value 0 from-end).
            let startIndex = MakeIndex(lower, defaultFromEnd: false)
            let endIndex = MakeIndex(upper, defaultFromEnd: true)
            return BoundClrConstructorCallExpression(
                nil,
                typeof(Range),
                rangeCtor,
                ImmutableArray.Create[BoundExpression](startIndex, endIndex),
                rangeSym
            )
        }

        // Issue #1038: a `System.Range`-typed value used as an index argument
        // (`a[r]`) slices the target. Uses ClrTypeUtilities.IsSameAs per the issue
        // #835 guard against reference-identity typeof comparisons.
        private func IsSystemRangeType(type TypeSymbol) bool -> MemberLookupHandleQueries.IsWellKnownSystemRange(type)

        private func EnumerateNativeShapeTypes(clrType Type) IEnumerable[Type] {
            if clrType.IsInterface {
                return MemberLookup.EnumerateSelfAndInterfaces(clrType)
            }
            return List[Type]{clrType}
        }

        private func SameClrIndexerRefKind(
            aReceiverSym TypeSymbol,
            a MemberInfo,
            bReceiverSym TypeSymbol,
            b MemberInfo
        ) bool {
            if a is PropertyInfo pa && b is PropertyInfo pb {
                let aParams = pa.GetIndexParameters()
                let bParams = pb.GetIndexParameters()
                if aParams.Length != bParams.Length {
                    return false
                }
                for var i = 0; i < aParams.Length; i++ {
                    if RefCapabilities.GetParameterRefKind(aParams[i]) !=
                    RefCapabilities.GetParameterRefKind(bParams[i]) {
                        return false
                    }
                    var aSym = MemberLookup.GetIndexerParameterTypeSymbol(aReceiverSym, pa, i)
                    if aSym is ByRefTypeSymbol aByRef && aParams[i].ParameterType.IsByRef {
                        aSym = aByRef.PointeeType
                    }
                    var bSym = MemberLookup.GetIndexerParameterTypeSymbol(bReceiverSym, pb, i)
                    if bSym is ByRefTypeSymbol bByRef && bParams[i].ParameterType.IsByRef {
                        bSym = bByRef.PointeeType
                    }
                    if aSym != TypeSymbol.Error && bSym != TypeSymbol.Error {
                        if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(aSym, bSym) {
                            return false
                        }
                    } else if !ClrTypeUtilities.AreSame(
                        ConversionClassifier.GetPlainValueClrParameterType(aParams[i]),
                        ConversionClassifier.GetPlainValueClrParameterType(bParams[i])
                    ) {
                        return false
                    }
                }
                return true
            }
            return true
        }

        private func ResolveClrCandidateDeclaringOwner(receiverSym TypeSymbol, member MemberInfo) TypeSymbol {
            let projected = MemberLookup.GetClrMemberDeclaringTypeSymbol(receiverSym, member)
            if member.DeclaringType is {} decl &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    projected,
                    allowSymbolicErasure: true
                ) is {} projClr &&
                !ClrTypeUtilities.AreSame(projClr, decl) {
                return TypeSymbol.FromClrTypeWithoutNullability(decl, NullabilityFreeReason.TypeStructure)
            }
            return projected
        }

        private func ClrSymbolicTypeInheritsOrEquals(candidateClrSym TypeSymbol, targetClrOwner TypeSymbol) bool {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(candidateClrSym, targetClrOwner) {
                return true
            }
            if MemberLookupHandleQueries.TryCheckMetadataConstraintAssignability(
                candidateClrSym,
                targetClrOwner,
                out var metaInherits
            ) &&
                metaInherits {
                return true
            }
            if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                candidateClrSym,
                allowSymbolicErasure: true
            ) is {} candClr &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    targetClrOwner,
                    allowSymbolicErasure: true
                ) is {} targetClr &&
                !targetClr.IsGenericType {
                return ClrTypeUtilities.AreSame(candClr, targetClr) ||
                    MemberLookup.IsMoreDerivedClrType(candClr, targetClr)
            }
            let visited = List[TypeSymbol]()
            let queue = Queue[TypeSymbol]()
            let Enqueue = func(sym TypeSymbol) {
                for seen in visited {
                    if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(seen, sym) {
                        return
                    }
                }
                visited.Add(sym)
                queue.Enqueue(sym)
            }
            Enqueue(candidateClrSym)
            while queue.Count > 0 {
                let current = queue.Dequeue()
                if MemberLookup.GetProjectionReceiverImportedType(current) is {} projected {
                    if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(projected, targetClrOwner) {
                        return true
                    }
                    for rel in MemberLookup.GetClrRelationshipTypeSymbols(projected) {
                        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(rel, targetClrOwner) {
                            return true
                        }
                        Enqueue(rel)
                    }
                }
            }
            return false
        }

        private func ClrSymbolicTypeStrictlyInherits(derivedClrSym TypeSymbol, baseClrOwner TypeSymbol) bool {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(derivedClrSym, baseClrOwner) {
                return false
            }
            return ClrSymbolicTypeInheritsOrEquals(derivedClrSym, baseClrOwner)
        }

        /// When same or inheritance-related declaring CLR types overload both `this[T]` and `this[in T]`,
        /// prefer the by-value overload for omitted-`in` indexing while preserving ambiguity across unrelated interfaces (#6388).
        private func CollapseSameTypeByValueOverIn(remaining List[(Symbol TypeSymbol, Member MemberInfo)]) List[
            (Symbol TypeSymbol, Member MemberInfo)
        ] {
            if remaining.Count <= 1 {
                return remaining
            }
            let filtered = List[(Symbol TypeSymbol, Member MemberInfo)]()
            for cand in remaining {
                var beatenByRelatedByValue = false
                if cand.Member is PropertyInfo candProp &&
                    candProp.DeclaringType is {} &&
                    candProp.GetIndexParameters() is {Length: >= 1} candParams &&
                    ConversionClassifier.IsImplicitInClrParameter(candParams[0]) {
                    let candOwner = ResolveClrCandidateDeclaringOwner(cand.Symbol, cand.Member)
                    for other in remaining {
                        if other.Member is PropertyInfo otherProp &&
                            otherProp.DeclaringType is {} &&
                            otherProp.GetIndexParameters() is {Length: >= 1} otherParams &&
                            !ConversionClassifier.IsImplicitInClrParameter(otherParams[0]) {
                            let otherOwner = ResolveClrCandidateDeclaringOwner(other.Symbol, other.Member)
                            if ClrSymbolicTypeInheritsOrEquals(candOwner, otherOwner) ||
                                ClrSymbolicTypeInheritsOrEquals(otherOwner, candOwner) {
                                beatenByRelatedByValue = true
                                break
                            }
                        }
                    }
                }
                if !beatenByRelatedByValue {
                    filtered.Add(cand)
                }
            }
            return filtered
        }

        /// Deduplicates reflected CLR members by metadata slot and hides only along actual
        /// declaration/interface ancestry (`MemberLookup.IsMoreDerivedClrType`) with matching
        /// parameter passing modes, never variance-aware assignability (so `ICov<string>` and
        /// `ICov<object>` remain ambiguous) (#6388).
        private func TryResolveClrMemberCandidates(
            candidates List[(Symbol TypeSymbol, Member MemberInfo)],
            out winner(Symbol TypeSymbol, Member MemberInfo),
            out ambiguous bool
        ) bool {
            winner = default((Symbol TypeSymbol, Member MemberInfo))
            ambiguous = false
            if candidates.Count == 0 {
                return false
            }
            let distinct = List[(Symbol TypeSymbol, Member MemberInfo)]()
            for candidate in candidates {
                var seen = false
                for existing in distinct {
                    if object.ReferenceEquals(existing.Member.Module, candidate.Member.Module) &&
                        existing.Member.MetadataToken == candidate.Member.MetadataToken &&
                        ClrTypeUtilities.AreSame(existing.Member.DeclaringType, candidate.Member.DeclaringType) {
                        seen = true
                        break
                    }
                }
                if !seen {
                    distinct.Add(candidate)
                }
            }
            let remaining = List[(Symbol TypeSymbol, Member MemberInfo)]()
            for candidate in distinct {
                var hidden = false
                let candDecl = candidate.Member.DeclaringType
                if candDecl != nil {
                    for other in distinct {
                        let otherDecl = other.Member.DeclaringType
                        if otherDecl != nil &&
                            MemberLookup.IsMoreDerivedClrType(otherDecl, candDecl) &&
                            SameClrIndexerRefKind(other.Symbol, other.Member, candidate.Symbol, candidate.Member) {
                            hidden = true
                            break
                        }
                    }
                }
                if !hidden {
                    remaining.Add(candidate)
                }
            }
            let resolved = CollapseSameTypeByValueOverIn(remaining)
            if resolved.Count == 1 {
                winner = resolved[0]
                return true
            }
            if resolved.Count > 1 {
                ambiguous = true
            }
            return false
        }

        // Issue #1279: array/slice element access accepts any integer-typed index
        // (matching C#). Integer types that implicitly widen to int32
        // (int8/uint8/int16/uint16/char/int32) convert to int32; the wider integer
        // types (uint32/int64/uint64/nint/nuint) convert to native int (nint),
        // which CIL ldelem/stelem/ldelema accept as the index operand. Non-integer
        // indices fall through to the int32 conversion, which reports GS0156.
        private func IsWideIntegerIndexType(type TypeSymbol) bool -> type == TypeSymbol.UInt32 ||
            type == TypeSymbol.Int64 ||
            type == TypeSymbol.UInt64 ||
            type == TypeSymbol.NInt ||
            type == TypeSymbol.NUInt

        internal func GetIndexElementType(type TypeSymbol) TypeSymbol? {
            return switch type {
                case arr is ArrayTypeSymbol: arr.ElementType
                case slice is SliceTypeSymbol: slice.ElementType
                case metaArr is MetadataArrayTypeSymbol: metaArr.ElementType
                case imp is ImportedTypeSymbol when MemberLookupHandleQueries.TryGetLegacyClrType(
                    imp,
                    out var impClr
                ) &&
                    impClr.IsArray &&
                    impClr.GetArrayRank() == 1: if imp.TypeArguments.Length == 1 {
                        imp.TypeArguments[0]
                    } else {
                        ByRefStorageMatching.PreserveReferenceTupleIdentity(
                            impClr.GetElementType(),
                            TypeSymbol.FromClrTypeWithoutNullability(
                                impClr.GetElementType(),
                                NullabilityFreeReason.TypeStructure
                            )
                        )
                    }
                default: if MemberLookupHandleQueries.TryGetLegacyClrType(type, out var annotArray) &&
                    annotArray.IsArray &&
                    annotArray.GetArrayRank() == 1 &&
                    type.TryGetAnnotatedTypeArgumentForClrType(annotArray.GetElementType()!!, out var annotatedElem) {
                    ByRefStorageMatching.PreserveReferenceTupleIdentity(annotArray.GetElementType(), annotatedElem)
                } else {
                    default(TypeSymbol?)
                }
            }
        }

        /// ADR-0089: substitute a type that may mention the constructed
        /// interface's open type parameter with the corresponding type
        /// argument from [`constructedIface`](paramref). Conservative —
        /// only rewrites a top-level (cref:TypeParameterSymbol)
        /// reference; leaves nested/generic shapes alone (the slot's
        /// signature is typically just `T` for the common math
        /// pattern).
        private func SubstituteThroughConstructedInterface(
            type TypeSymbol,
            constructedIface InterfaceSymbol
        ) TypeSymbol {
            if type is TypeParameterSymbol tp &&
                constructedIface?.Definition is {} ifaceDef &&
                !ifaceDef.TypeParameters.IsDefaultOrEmpty &&
                !constructedIface.TypeArguments.IsDefaultOrEmpty {
                for var i = 0; i < ifaceDef.TypeParameters.Length; i++ {
                    if object.ReferenceEquals(ifaceDef.TypeParameters[i], tp) {
                        return constructedIface.TypeArguments[i]
                    }
                }
            }
            return type
        }

        internal func GetRightmostMemberNameSyntax(syntax ExpressionSyntax) SyntaxNode {
            var current = syntax
            while true {
                if current is ParenthesizedExpressionSyntax parenthesized {
                    current = parenthesized.Expression
                } else if current is CheckedExpressionSyntax checkedExpr {
                    current = checkedExpr.Expression
                } else if current is BlockExpressionSyntax{Expression: {} blockExpr} {
                    current = blockExpr
                } else if current is AccessorExpressionSyntax accessor {
                    current = accessor.RightPart
                } else {
                    return current
                }
            }
        }

        /// ADR-0122 §10 / issue #1035: builds the `*T` value a fixed-size
        /// buffer field decays to — the address of the inline backing struct
        /// (whose first element sits at offset 0) reinterpreted to the element
        /// pointer type. Reuses the existing address-of + pointer-reinterpret
        /// machinery, so no new bound-node kind is required.
        /// @param receiver The receiver expression the buffer field is read from.
        /// @param declaringType The type that declares the buffer field.
        /// @param field The fixed-size buffer field.
        /// @returns A `*T`-typed bound expression to the first element.
        private func MakeFixedBufferPointer(
            receiver BoundExpression,
            declaringType StructSymbol,
            field FieldSymbol,
            escapeSyntax SyntaxNode? = nil,
            fixedBufferSyntax SyntaxNode? = nil
        ) BoundExpression {
            let fieldAccess = BoundFieldAccessExpression(nil, receiver, declaringType, field)
            // Preserve escaping-source syntax for validation after capture and state-machine promotion.
            let addressOf = BoundAddressOfExpression(nil, fieldAccess, unmanaged: true){
                FixedBufferEscapeSyntax = escapeSyntax,
                FixedBufferSyntax = fixedBufferSyntax ?? escapeSyntax
            }
            if field.FixedBufferElementType is not{} elementType {
                throw InvalidOperationException("Fixed-buffer field is missing its element type.")
            }
            let elementPointer = PointerTypeSymbol.Get(elementType)
            return BoundConversionExpression(nil, elementPointer, addressOf)
        }

        /// ADR-0125 amendment (issue #4378): recognises the `*T` decay that
        /// (cref:MakeFixedBufferPointer) builds for a fixed-size buffer field
        /// and recovers the underlying buffer field access, so the `fixed`
        /// statement can pin the buffer's containing storage instead of rejecting
        /// the already-decayed raw pointer. (cref:MakeFixedBufferPointer) is
        /// the only producer of this exact shape: source code cannot spell an
        /// address-of over an undecayed buffer field, because every reference to
        /// the field decays first.
        /// @param expression A bound `fixed` statement source.
        /// @param bufferAccess The fixed-size buffer field access, on success.
        /// @returns `true` when [`expression`](paramref) is a decayed fixed-size buffer field.
        internal func TryGetFixedBufferFieldAccess(
            expression BoundExpression,
            @NotNullWhen(true) out bufferAccess BoundFieldAccessExpression?
        ) bool {
            if expression is BoundConversionExpression{
                Type: PointerTypeSymbol,
                Expression: BoundAddressOfExpression{
                    IsUnmanaged: true,
                    Operand: BoundFieldAccessExpression{Field: {IsFixedBuffer: true}} access
                }
            } {
                bufferAccess = access
                return true
            }
            bufferAccess = nil
            return false
        }

        internal func ContainsFixedBufferPointer(expression BoundExpression) bool -> switch expression {
            case block is BoundBlockExpression: ContainsFixedBufferPointer(block.Expression)
            case conditional is BoundConditionalExpression: ContainsFixedBufferPointer(conditional.WhenTrue) ||
                ContainsFixedBufferPointer(conditional.WhenFalse)
            case binary is BoundBinaryExpression: ContainsFixedBufferPointer(binary.Left) ||
                ContainsFixedBufferPointer(binary.Right)
            case conversion is BoundConversionExpression: (
                TryGetFixedBufferFieldAccess(conversion, out var bufferAccess) &&
                    !StatementBinder.IsFixedVariable(
                        bufferAccess,
                        (_ VariableSymbol) -> true,
                        allowTemporaryValues: false
                    )
            ) ||
                ContainsFixedBufferPointer(conversion.Expression)
            case variable is BoundVariableExpression{Variable: LocalVariableSymbol{IsManagedPointerSlot: true}}: true
            default: TryGetFixedBufferFieldAccess(expression, out var defaultAccess) &&
                !StatementBinder.IsFixedVariable(defaultAccess, (_ VariableSymbol) -> true, allowTemporaryValues: false)
        }
    }
}
