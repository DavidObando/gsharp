// <copyright file="RefCapabilities.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices

internal shared class RefCapabilities {
    private let UnscopedRefPropertyAccessors ConditionalWeakTable[
        Type,
        HashSet[(Module Module, MetadataToken int32)]
    ] = ConditionalWeakTable[Type, HashSet[(Module Module, MetadataToken int32)]]()
    private let ByRefParameterRefKinds ConditionalWeakTable[ParameterInfo, StrongBox[RefKind]] = ConditionalWeakTable[
        ParameterInfo,
        StrongBox[RefKind]
    ]()

    /// Issue #4224: true when [`expression`](paramref) is a ref-returning
    /// call/property node that retains its raw managed reference. This includes
    /// native calls and constrained static-interface calls. Ordinary imported
    /// calls are excluded because (cref:ConversionClassifier.AutoDereferenceRefReturn)
    /// wraps them in a (cref:BoundDereferenceExpression) at bind time.
    /// @param expression The bound expression to classify.
    /// @returns `true` when the expression is such a call/property read.
    internal func IsNativeRefReturningCall(expression BoundExpression) bool -> switch expression {
        case boundCallExpression is BoundCallExpression when boundCallExpression.IsConditionalElided == true: false
        case call is BoundCallExpression: call.Function.ReturnRefKind != RefKind.None
        case uic is BoundUserInstanceCallExpression: uic.Method.ReturnRefKind != RefKind.None
        case baseInterface is BoundBaseInterfaceCallExpression: baseInterface.Method.ReturnRefKind != RefKind.None
        case BoundBaseClassCallExpression{Method: {} method}: method.ReturnRefKind != RefKind.None
        case constrained is BoundConstrainedStaticCallExpression: (
            constrained.InterfaceMethod?.ReturnRefKind ?? GetReturnRefKind(constrained.ClrMethod)
        ) != RefKind.None
        case boundPropertyAccessExpression is BoundPropertyAccessExpression when boundPropertyAccessExpression.NarrowedType != nil: false
        case prop is BoundPropertyAccessExpression: prop.Property.ReturnRefKind != RefKind.None
        default: false
    }

    // CLR getters can retain ref-returning storage even when their bound type is the element type.
    internal func IsRefReturningAccess(expression BoundExpression) bool -> IsNativeRefReturningCall(expression) ||
        switch expression {
            case call is BoundFunctionPointerInvocationExpression: call
                .FunctionPointerType
                .ReturnRefKind != RefKind.None
            case call is BoundImportedCallExpression: GetReturnRefKind(call.Function.Method) != RefKind.None
            case call is BoundImportedInstanceCallExpression: GetReturnRefKind(call.Method) != RefKind.None
            case call is BoundClrStaticCallExpression: GetReturnRefKind(call.Method) != RefKind.None
            case BoundBaseClassCallExpression{Property: {} property}: property.ReturnRefKind != RefKind.None
            case index is BoundClrIndexExpression: GetReturnRefKind(index.Indexer) != RefKind.None
            case BoundClrPropertyAccessExpression{Member: PropertyInfo property}: GetReturnRefKind(
                property
            ) != RefKind.None
            case BoundClrPropertyAccessExpression{Member: FieldInfo, Type: ByRefTypeSymbol}: true
            default: false
        }

    // Receiver spilling can snapshot a heap owner or reconstruct a native slice element.
    internal func ReceiverNeedsBorrow(
        receiver BoundExpression,
        knownLocations HashSet[VariableSymbol]? = nil,
        reconstructNativeSlice bool = true
    ) bool {
        if Binder.IsReferenceTypeForConstraint(receiver.Type) {
            return false
        }
        return switch receiver {
            case field is BoundFieldAccessExpression when field.Receiver != nil:
            ReceiverNeedsBorrow(field.Receiver, knownLocations, reconstructNativeSlice)
            case BoundClrPropertyAccessExpression{Member: FieldInfo field, Receiver: {} owner}
            when !field.FieldType.IsByRef: ReceiverNeedsBorrow(owner, knownLocations, reconstructNativeSlice)
            case tuple is BoundTupleElementAccessExpression: ReceiverNeedsBorrow(
                tuple.Receiver,
                knownLocations,
                reconstructNativeSlice
            )
            case block is BoundBlockExpression: ReceiverNeedsBorrow(
                block.Expression,
                knownLocations,
                reconstructNativeSlice
            )
            case conditional is BoundConditionalExpression: ReceiverNeedsBorrow(
                conditional.WhenTrue,
                knownLocations,
                reconstructNativeSlice
            ) ||
                ReceiverNeedsBorrow(conditional.WhenFalse, knownLocations, reconstructNativeSlice)
            case address is BoundConditionalAddressExpression:
            ReceiverNeedsBorrow(address.WhenTrueOperand, knownLocations, reconstructNativeSlice) ||
                ReceiverNeedsBorrow(address.WhenFalseOperand, knownLocations, reconstructNativeSlice)
            case address is BoundAddressOfExpression:
            ReceiverNeedsBorrow(address.Operand, knownLocations, reconstructNativeSlice)
            case dereference is BoundDereferenceExpression when reconstructNativeSlice &&
                SideEffectSpiller.IsNativeSliceElementOperand(dereference.Operand): false
            case dereference is BoundDereferenceExpression: ReceiverNeedsBorrow(
                dereference.Operand,
                knownLocations,
                reconstructNativeSlice
            )
            case index is BoundClrIndexExpression when reconstructNativeSlice &&
                SideEffectSpiller.IsNativeSliceElementOperand(index): false
            case index is BoundIndexExpression when !reconstructNativeSlice && index.IsArrayBackedElementAccess:
            IsBorrowedLocation(index.Target, knownLocations, captureReferenceOwners: false)
            case variable is BoundVariableExpression: knownLocations?.Contains(variable.Variable) == true ||
                (
                    variable.Variable is LocalVariableSymbol{
                        RefKind: not RefKind.None,
                        ManagedReferenceOrigin: {} origin
                    } &&
                        ReceiverNeedsBorrow(origin, knownLocations, reconstructNativeSlice)
                )
            default: IsBorrowedLocation(receiver, knownLocations)
        }
    }

    internal func IsBorrowedLocation(
        expression BoundExpression,
        knownLocations HashSet[VariableSymbol]? = nil,
        captureReferenceOwners bool = true
    ) bool -> IsRefReturningAccess(expression) ||
        switch expression {
            case call is BoundImportedInstanceCallExpression: ManagedReferenceOrigins.IsHandleBorrow(call) ||
                call.Type is ByRefTypeSymbol
            case call is BoundUserInstanceCallExpression: call.Method.ReturnRefKind != RefKind.None &&
                IsBorrowedLocation(call.Receiver, knownLocations, captureReferenceOwners)
            case call is BoundBaseInterfaceCallExpression: call.Method.ReturnRefKind != RefKind.None
            case call is BoundBaseClassCallExpression: (
                call.Method?.ReturnRefKind ?? call.Property?.ReturnRefKind
            ) != RefKind.None
            case property is BoundPropertyAccessExpression: property.Property.ReturnRefKind != RefKind.None &&
                property.Receiver != nil &&
                IsBorrowedLocation(property.Receiver, knownLocations, captureReferenceOwners)
            case block is BoundBlockExpression: IsBorrowedLocation(
                block.Expression,
                knownLocations,
                captureReferenceOwners
            )
            case address is BoundAddressOfExpression: IsBorrowedLocation(
                address.Operand,
                knownLocations,
                captureReferenceOwners
            )
            case dereference is BoundDereferenceExpression: IsBorrowedLocation(
                dereference.Operand,
                knownLocations,
                captureReferenceOwners
            )
            case tuple is BoundTupleElementAccessExpression: IsBorrowedLocation(
                tuple.Receiver,
                knownLocations,
                captureReferenceOwners
            )
            case conditional is BoundConditionalAddressExpression: IsBorrowedLocation(
                conditional.WhenTrueOperand,
                knownLocations,
                captureReferenceOwners
            ) ||
                IsBorrowedLocation(conditional.WhenFalseOperand, knownLocations, captureReferenceOwners)
            case BoundFieldAccessExpression{Receiver: {} receiver}: (
                !captureReferenceOwners || !Binder.IsReferenceTypeForConstraint(receiver.Type)
            ) &&
                IsBorrowedLocation(receiver, knownLocations, captureReferenceOwners)
            case BoundClrPropertyAccessExpression{Receiver: {} receiver, Member: FieldInfo}: (
                !captureReferenceOwners || !Binder.IsReferenceTypeForConstraint(receiver.Type)
            ) &&
                IsBorrowedLocation(receiver, knownLocations, captureReferenceOwners)
            case index is BoundIndexExpression when index.IsArrayBackedElementAccess: !captureReferenceOwners &&
                IsBorrowedLocation(index.Target, knownLocations, captureReferenceOwners)
            case index is BoundClrIndexExpression when GetReturnRefKind(
                index.Indexer
            ) != RefKind.None: IsBorrowedLocation(index.Target, knownLocations, captureReferenceOwners)
            case BoundClrPropertyAccessExpression{
                Receiver: {} receiver,
                Member: PropertyInfo property
            } when GetReturnRefKind(property) != RefKind.None: IsBorrowedLocation(
                receiver,
                knownLocations,
                captureReferenceOwners
            )
            case variable is BoundVariableExpression: knownLocations?.Contains(variable.Variable) == true ||
                (
                    variable.Variable is LocalVariableSymbol{
                        RefKind: not RefKind.None,
                        ManagedReferenceOrigin: {} origin
                    } &&
                        IsBorrowedLocation(origin, knownLocations, captureReferenceOwners)
                )
            default: expression.Type is ByRefTypeSymbol
        }

    /// Issue #4224 (root cause #4) / #4265: decomposes a native ref-returning
    /// call or property read into the pieces the caller-side ref-safe-scope
    /// computation (`HasFunctionLocalRefScope`) needs — its instance
    /// receiver (whose storage the callee could be returning a reference
    /// into), the argument expressions passed to `ref`/`in`/
    /// `out` parameters (any of which the callee could likewise be
    /// returning), and — issue #4265 — the argument expressions passed to
    /// by-value BYREF-LIKE (ref struct, e.g. `Span[T]`) parameters,
    /// whose ENCAPSULATED REFERENT (not their own storage) the callee could
    /// be returning through, e.g. `func First(s Span[int32]) ref int32
    /// { return ref s[0] }`. These two argument kinds are kept in
    /// SEPARATE lists rather than merged, because the caller checks them
    /// with different scope semantics (`HasFunctionLocalRefScope` vs.
    /// `HasFunctionLocalReferentScope`) — conflating them would let a
    /// `ref` argument bound to a byref-like value smuggle a dangling
    /// reference through the wrong (too permissive) check. A `scoped`
    /// parameter of any of these three kinds is excluded: the callee's own
    /// signature promises not to return that reference, so the caller's
    /// argument does not contribute to the result's scope.
    /// @param expression The bound expression to decompose.
    /// @param receiver The instance receiver, or `null` for a static/no-receiver call.
    /// @param byRefArguments The underlying storage of each non-`scoped` ref/in/out argument.
    /// @param byValueByRefLikeArguments Each non-`scoped` by-value byref-like argument, unchanged.
    /// @returns `false` when [`expression`](paramref) is not a
    /// native ref-returning call/property (the out parameters are then empty).
    internal func TryGetRefReturnEscapeSources(
        expression BoundExpression,
        out receiver BoundExpression?,
        out byRefArguments ImmutableArray[BoundExpression],
        out byValueByRefLikeArguments ImmutableArray[BoundExpression]
    ) bool -> TryGetRefReturnEscapeSources(
        expression,
        out receiver,
        out _,
        out byRefArguments,
        out byValueByRefLikeArguments,
        out _
    )

    /// Decomposes any ref-returning call, property, or CLR indexer into its receiver,
    /// readonly-member status, and escape-contributing arguments (receiver + `ref`/`in`/`out`
    /// + by-value byref-like arguments + unmanaged-pointer flag).
    internal func TryGetRefReturnEscapeSources(
        expression BoundExpression,
        out receiver BoundExpression?,
        out isReadOnlyMember bool,
        out byRefArguments ImmutableArray[BoundExpression],
        out byValueByRefLikeArguments ImmutableArray[BoundExpression],
        out hasUnsafePointerArgument bool,
        widenUnverifiedOut bool = false
    ) bool -> TryGetMemberEscapeSources(
        expression,
        requireRefReturn: true,
        requireUpdatedImportedRules: false,
        widenUnverifiedOut,
        out receiver,
        out isReadOnlyMember,
        out byRefArguments,
        out byValueByRefLikeArguments,
        out hasUnsafePointerArgument
    )

    /// Decomposes a verified native callable or an imported
    /// `RefSafetyRulesAttribute(11)` call, property, indexer, conversion,
    /// operator, or constructor that produces a by-ref-like value into the
    /// inputs that can supply its encapsulated referent. Legacy imports,
    /// P/Invoke or bodyless declarations, and virtual or interface dispatch
    /// fail closed.
    internal func TryGetByRefLikeValueEscapeSources(
        expression BoundExpression,
        out receiver BoundExpression?,
        out isReadOnlyMember bool,
        out byRefArguments ImmutableArray[BoundExpression],
        out byValueByRefLikeArguments ImmutableArray[BoundExpression],
        out hasUnsafePointerArgument bool
    ) bool -> TryGetMemberEscapeSources(
        expression,
        requireRefReturn: false,
        requireUpdatedImportedRules: true,
        widenUnverifiedOut: true,
        out receiver,
        out isReadOnlyMember,
        out byRefArguments,
        out byValueByRefLikeArguments,
        out hasUnsafePointerArgument
    )

    private func TryGetMemberEscapeSources(
        expression BoundExpression,
        requireRefReturn bool,
        requireUpdatedImportedRules bool,
        widenUnverifiedOut bool,
        out receiver BoundExpression?,
        out isReadOnlyMember bool,
        out byRefArguments ImmutableArray[BoundExpression],
        out byValueByRefLikeArguments ImmutableArray[BoundExpression],
        out hasUnsafePointerArgument bool
    ) bool {
        receiver = nil
        isReadOnlyMember = false
        byRefArguments = ImmutableArray[BoundExpression].Empty
        byValueByRefLikeArguments = ImmutableArray[BoundExpression].Empty
        hasUnsafePointerArgument = false
        let trustParameterScopedContract = HasVerifiedParameterScopedContract(expression)
        switch expression {
            case call is BoundFunctionPointerInvocationExpression when requireRefReturn &&
                call.FunctionPointerType.ReturnRefKind != RefKind.None {
                hasUnsafePointerArgument = HasPointerArgument(call.Arguments)
                SelectEscapeArguments(
                    call.FunctionPointerType.GetParameters(),
                    call.Arguments,
                    requireRefReturn,
                    call.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: false,
                    widenUnverifiedOut: true
                )
                return true
            }
            // Native G# members decompose for `ref`-returning signatures and for
            // verified non-virtual by-value `ref struct` callables (#5242, #6393).
            case BoundCallExpression{IsConditionalElided: false} call when(
                requireRefReturn && call.Function.ReturnRefKind != RefKind.None
            ) ||
                (!requireRefReturn && IsVerifiedNativeFunction(call.Function)) {
                hasUnsafePointerArgument = HasPointerArgument(call.Arguments)
                SelectEscapeArguments(
                    call.Function.Parameters,
                    call.Arguments,
                    requireRefReturn,
                    call.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case BoundUserInstanceCallExpression{IsElidedConditionalCall: false} uic when(
                requireRefReturn && uic.Method.ReturnRefKind != RefKind.None
            ) ||
                (!requireRefReturn && IsVerifiedNativeInstanceCall(uic)) {
                receiver = uic.Receiver
                hasUnsafePointerArgument = HasPointerArgument(uic.Arguments)
                let paramOffset = GetExplicitReceiverParameterOffset(uic.Method, uic.Arguments.Length)
                SelectEscapeArguments(
                    uic.Method.Parameters,
                    uic.Arguments,
                    requireRefReturn,
                    uic.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    paramOffset,
                    trustParameterScopedContract,
                    widenUnverifiedOut
                )
                return true
            }
            case BoundPropertyAccessExpression{NarrowedType: nil} prop when(
                requireRefReturn && prop.Property.ReturnRefKind != RefKind.None
            ) ||
                (!requireRefReturn && IsVerifiedNativePropertyAccess(prop)) {
                receiver = prop.Receiver
                isReadOnlyMember = prop.Property.IsAutoProperty
                return true
            }
            case baseInterface is BoundBaseInterfaceCallExpression when(
                requireRefReturn && baseInterface.Method.ReturnRefKind != RefKind.None
            ) ||
                (!requireRefReturn && IsVerifiedNativeFunction(baseInterface.Method)) {
                // Emitting `base[I].M(...)` on an ordinary value struct boxes `this` onto the heap,
                // so a by-value call cannot escape the caller's stack storage through `this`.
                receiver = if !requireRefReturn &&
                    !Binder.IsReferenceTypeForConstraint(baseInterface.Receiver.Type) &&
                    !TypeSymbol.IsByRefLike(baseInterface.Receiver.Type) {
                    default(BoundExpression?)
                } else {
                    baseInterface.Receiver
                }
                hasUnsafePointerArgument = HasPointerArgument(baseInterface.Arguments)
                let paramOffset = GetExplicitReceiverParameterOffset(
                    baseInterface.Method,
                    baseInterface.Arguments.Length
                )
                SelectEscapeArguments(
                    baseInterface.Method.Parameters,
                    baseInterface.Arguments,
                    requireRefReturn,
                    baseInterface.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    paramOffset,
                    trustParameterScopedContract,
                    widenUnverifiedOut
                )
                return true
            }
            case BoundBaseClassCallExpression{Method: {} method} baseClass when(
                requireRefReturn && method.ReturnRefKind != RefKind.None
            ) ||
                (
                    !requireRefReturn &&
                        !MetadataTypeSymbolQueries.IsImportedAggregate(baseClass.BaseClass) &&
                        !MetadataTypeSymbolQueries.IsImportedAggregate(
                            baseClass.BaseClass.Definition ?? baseClass.BaseClass
                        ) &&
                        IsVerifiedNativeFunction(method)
                ) {
                receiver = baseClass.Receiver
                hasUnsafePointerArgument = HasPointerArgument(baseClass.Arguments)
                let paramOffset = GetExplicitReceiverParameterOffset(method, baseClass.Arguments.Length)
                SelectEscapeArguments(
                    method.Parameters,
                    baseClass.Arguments,
                    requireRefReturn,
                    baseClass.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    paramOffset,
                    trustParameterScopedContract,
                    widenUnverifiedOut
                )
                return true
            }
            case BoundBaseClassCallExpression{Property: {} property} baseClass when(
                requireRefReturn && property.ReturnRefKind != RefKind.None
            ) ||
                (
                    !requireRefReturn &&
                        !baseClass.IsSetterAccessor &&
                        !MetadataTypeSymbolQueries.IsImportedAggregate(baseClass.BaseClass) &&
                        !MetadataTypeSymbolQueries.IsImportedAggregate(
                            baseClass.BaseClass.Definition ?? baseClass.BaseClass
                        ) &&
                        IsVerifiedNativeProperty(property)
                ) {
                receiver = baseClass.Receiver
                isReadOnlyMember = property.IsAutoProperty
                return true
            }
            case BoundConstrainedStaticCallExpression{InterfaceMethod: {} method} constrained when requireRefReturn &&
                method.ReturnRefKind != RefKind.None {
                hasUnsafePointerArgument = HasPointerArgument(constrained.Arguments)
                SelectEscapeArguments(
                    method.Parameters,
                    constrained.Arguments,
                    requireRefReturn,
                    constrained.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case ctor is BoundConstructorCallExpression when !requireRefReturn &&
                IsVerifiedNativeConstructor(ctor, out var ctorParameters) {
                hasUnsafePointerArgument = HasPointerArgument(ctor.Arguments)
                SelectEscapeArguments(
                    ctorParameters,
                    ctor.Arguments,
                    requireRefReturn,
                    ctor.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case BoundConstrainedStaticCallExpression{ClrMethod: {} method} constrained when(
                !requireRefReturn || GetReturnRefKind(method) != RefKind.None
            ) &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(method)) {
                hasUnsafePointerArgument = HasPointerArgument(constrained.Arguments)
                SelectEscapeArguments(
                    ImportParameters(method.GetParameters()),
                    constrained.Arguments,
                    requireRefReturn,
                    constrained.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case imported is BoundImportedCallExpression when(
                !requireRefReturn || GetReturnRefKind(imported.Function.Method) != RefKind.None
            ) &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(imported.Function.Method)) {
                hasUnsafePointerArgument = HasPointerArgument(imported.Arguments)
                SelectEscapeArguments(
                    ImportParameters(imported.Function.Method.GetParameters()),
                    imported.Arguments,
                    requireRefReturn,
                    imported.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case imported is BoundImportedInstanceCallExpression when(
                !requireRefReturn || GetReturnRefKind(imported.Method) != RefKind.None
            ) &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(imported.Method)) {
                receiver = imported.Receiver
                isReadOnlyMember = IsReadOnlyMethod(imported.Method)
                hasUnsafePointerArgument = HasPointerArgument(imported.Arguments)
                SelectEscapeArguments(
                    ImportParameters(imported.Method.GetParameters()),
                    imported.Arguments,
                    requireRefReturn,
                    imported.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case imported is BoundClrStaticCallExpression when(
                !requireRefReturn || GetReturnRefKind(imported.Method) != RefKind.None
            ) &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(imported.Method)) {
                hasUnsafePointerArgument = HasPointerArgument(imported.Arguments)
                SelectEscapeArguments(
                    ImportParameters(imported.Method.GetParameters()),
                    imported.Arguments,
                    requireRefReturn,
                    imported.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case BoundClrPropertyAccessExpression{Member: PropertyInfo property} access when property.GetGetMethod(
                nonPublic: true
            ) is {} getter &&
                (!requireRefReturn || GetReturnRefKind(property) != RefKind.None) &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(getter)) {
                receiver = access.Receiver
                isReadOnlyMember = IsReadOnlyMethod(getter)
                return true
            }
            case index is BoundClrIndexExpression when index.Indexer.GetGetMethod(nonPublic: true) is {} getter &&
                (!requireRefReturn || GetReturnRefKind(index.Indexer) != RefKind.None) &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(getter)) {
                receiver = index.Target
                isReadOnlyMember = IsReadOnlyMethod(getter)
                hasUnsafePointerArgument = HasPointerArgument(index.Arguments)
                SelectEscapeArguments(
                    ImportParameters(getter.GetParameters()),
                    index.Arguments,
                    requireRefReturn,
                    index.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case conversion is BoundClrConversionCallExpression when !requireRefReturn &&
                conversion.Function is {} function &&
                IsVerifiedNativeFunction(function) {
                hasUnsafePointerArgument = conversion.Source.Type is PointerTypeSymbol
                SelectEscapeArguments(
                    function.Parameters,
                    ImmutableArray.Create(conversion.Source),
                    requireRefReturn,
                    conversion.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case conversion is BoundClrConversionCallExpression when !requireRefReturn &&
                conversion.Method is {} method &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(method)) {
                hasUnsafePointerArgument = conversion.Source.Type is PointerTypeSymbol
                SelectEscapeArguments(
                    ImportParameters(method.GetParameters()),
                    ImmutableArray.Create(conversion.Source),
                    requireRefReturn,
                    conversion.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case binary is BoundClrBinaryOperatorExpression when !requireRefReturn &&
                binary.Function is {} function &&
                IsVerifiedNativeFunction(function) {
                let args = ImmutableArray.Create(binary.Left, binary.Right)
                hasUnsafePointerArgument = HasPointerArgument(args)
                SelectEscapeArguments(
                    function.Parameters,
                    args,
                    requireRefReturn,
                    binary.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case binary is BoundClrBinaryOperatorExpression when !requireRefReturn &&
                binary.Method is {} method &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(method)) {
                let args = ImmutableArray.Create(binary.Left, binary.Right)
                hasUnsafePointerArgument = HasPointerArgument(args)
                SelectEscapeArguments(
                    ImportParameters(method.GetParameters()),
                    args,
                    requireRefReturn,
                    binary.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case unary is BoundClrUnaryOperatorExpression when !requireRefReturn &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(unary.Method)) {
                hasUnsafePointerArgument = unary.Operand.Type is PointerTypeSymbol
                SelectEscapeArguments(
                    ImportParameters(unary.Method.GetParameters()),
                    ImmutableArray.Create(unary.Operand),
                    requireRefReturn,
                    unary.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            case clrCtor is BoundClrConstructorCallExpression when !requireRefReturn &&
                (!requireUpdatedImportedRules || UsesUpdatedEscapeRules(clrCtor.Constructor)) {
                hasUnsafePointerArgument = HasPointerArgument(clrCtor.Arguments)
                SelectEscapeArguments(
                    ImportParameters(clrCtor.Constructor.GetParameters()),
                    clrCtor.Arguments,
                    requireRefReturn,
                    clrCtor.Type,
                    out byRefArguments,
                    out byValueByRefLikeArguments,
                    trustParameterScopedContract: trustParameterScopedContract,
                    widenUnverifiedOut: widenUnverifiedOut
                )
                return true
            }
            default {
                return false
            }
        }
    }

    internal func IsVerifiedNativeAutoPropertyAccess(prop BoundPropertyAccessExpression) bool {
        if prop.NarrowedType != nil || prop.InterfaceType != nil {
            return false
        }
        let def = prop.Property.OriginalDefinition ?? prop.Property
        if prop.Property.ImportedMember != nil ||
            def.ImportedMember != nil ||
            prop.Property.IsAbstract ||
            def.IsAbstract ||
            HasNativePropertyUnscopedRef(prop.Property) ||
            !(prop.Property.IsAutoProperty || def.IsAutoProperty) {
            return false
        }
        if prop.Receiver is not{} receiver || receiver.Type.StripToBareShape() is InterfaceSymbol {
            return false
        }
        return IsSealedOrNonVirtualNativeDispatch(
            receiver.Type,
            prop.Property.IsVirtual || prop.Property.IsOverride || prop.Property.IsAbstract
        )
    }

    /// Returns whether the runtime dispatch target of [`expression`](paramref) is
    /// fixed and guaranteed to enforce the `scoped` and `out` ref-safety contracts
    /// declared on the signature. Open virtual, interface, constrained static-virtual,
    /// delegate, function-pointer, and legacy imported dispatches fail closed (`false`).
    internal func HasVerifiedParameterScopedContract(expression BoundExpression) bool -> switch expression {
        case BoundCallExpression{IsConditionalElided: false} call: HasVerifiedNativeBody(call.Function)
        case BoundUserInstanceCallExpression{IsElidedConditionalCall: false} uic: HasVerifiedNativeInstanceBody(uic)
        case prop is BoundPropertyAccessExpression: HasVerifiedNativePropertyAccessBody(prop)
        case propAssign is BoundPropertyAssignmentExpression: HasVerifiedNativePropertyAssignmentBody(propAssign)
        case baseInterface is BoundBaseInterfaceCallExpression: HasVerifiedNativeBody(baseInterface.Method)
        case BoundBaseClassCallExpression{Method: {} method} baseClass: !MetadataTypeSymbolQueries.IsImportedAggregate(
            baseClass.BaseClass
        ) &&
            !MetadataTypeSymbolQueries.IsImportedAggregate(baseClass.BaseClass.Definition ?? baseClass.BaseClass) &&
            HasVerifiedNativeBody(method)
        case BoundBaseClassCallExpression{
            Property: {} property
        } baseClass: !MetadataTypeSymbolQueries.IsImportedAggregate(baseClass.BaseClass) &&
            !MetadataTypeSymbolQueries.IsImportedAggregate(baseClass.BaseClass.Definition ?? baseClass.BaseClass) &&
            HasVerifiedNativePropertyBody(property)
        case ctor is BoundConstructorCallExpression: IsVerifiedNativeConstructor(ctor, rejectUnscopedRef: false, out _)
        case chain is BoundConstructorChainingExpression: IsVerifiedNativeConstructorSymbol(
            chain.SelectedConstructor,
            rejectUnscopedRef: false
        )
        case conversion is BoundClrConversionCallExpression when conversion.Function is {} function: HasVerifiedNativeBody(
            function
        )
        case conversion is BoundClrConversionCallExpression when conversion.Method is {} method: UsesUpdatedEscapeRules(
            method
        )
        case binary is BoundClrBinaryOperatorExpression when binary.Function is {} function: HasVerifiedNativeBody(
            function
        )
        case binary is BoundClrBinaryOperatorExpression when binary.Method is {} method: UsesUpdatedEscapeRules(method)
        case unary is BoundClrUnaryOperatorExpression: UsesUpdatedEscapeRules(unary.Method)
        case imported is BoundImportedCallExpression: UsesUpdatedEscapeRules(imported.Function.Method)
        case imported is BoundImportedInstanceCallExpression: UsesUpdatedEscapeRules(imported.Method) &&
            (
                imported.IsNonVirtualBaseCall ||
                    (
                        imported.ConstrainedReceiverTypeParameter == nil &&
                            imported.ConstrainedInterfaceType == nil &&
                            IsFixedClrDispatch(imported.Receiver.Type, imported.Method)
                    )
            )
        case clrStatic is BoundClrStaticCallExpression: UsesUpdatedEscapeRules(clrStatic.Method)
        case clrCtor is BoundClrConstructorCallExpression: UsesUpdatedEscapeRules(clrCtor.Constructor)
        case BoundClrPropertyAccessExpression{Member: PropertyInfo property} access: property.GetGetMethod(
            nonPublic: true
        ) is {} getter &&
            UsesUpdatedEscapeRules(getter) &&
            (
                access.Receiver == nil ||
                    (
                        access.ConstrainedReceiverTypeParameter == nil &&
                            access.ConstrainedInterfaceType == nil &&
                            IsFixedClrDispatch(access.Receiver.Type, getter)
                    )
            )
        case BoundClrPropertyAssignmentExpression{Member: PropertyInfo property} assign: (
            property.GetSetMethod(nonPublic: true) ?? property.GetGetMethod(nonPublic: true)
        ) is {} accessor &&
            UsesUpdatedEscapeRules(accessor) &&
            (
                assign.Receiver == nil ||
                    (
                        assign.ConstrainedReceiverTypeParameter == nil &&
                            assign.ConstrainedInterfaceType == nil &&
                            IsFixedClrDispatch(assign.Receiver.Type, accessor)
                    )
            )
        case index is BoundClrIndexExpression: index.Indexer.GetGetMethod(nonPublic: true) is {} getter &&
            UsesUpdatedEscapeRules(getter) &&
            index.ConstrainedReceiverTypeParameter == nil &&
            index.ConstrainedInterfaceType == nil &&
            IsFixedClrDispatch(index.Target.Type, getter)
        case indexAssign is BoundClrIndexAssignmentExpression: (
            indexAssign.Indexer.GetSetMethod(nonPublic: true) ?? indexAssign.Indexer.GetGetMethod(nonPublic: true)
        ) is {} accessor &&
            UsesUpdatedEscapeRules(accessor) &&
            indexAssign.ConstrainedReceiverTypeParameter == nil &&
            indexAssign.ConstrainedInterfaceType == nil &&
            IsFixedClrDispatch(indexAssign.TargetExpression?.Type ?? indexAssign.Target?.Type, accessor)
        case clrEvSub is BoundClrEventSubscriptionExpression: (
            if clrEvSub.IsAdd {
                clrEvSub.Event.GetAddMethod(nonPublic: true)
            } else {
                clrEvSub.Event.GetRemoveMethod(nonPublic: true)
            }
        ) is {} accessor &&
            UsesUpdatedEscapeRules(accessor) &&
            (
                clrEvSub.Receiver == nil ||
                    clrEvSub.IsNonVirtualBaseCall ||
                    (
                        clrEvSub.ConstrainedReceiverTypeParameter == nil &&
                            clrEvSub.ConstrainedInterfaceType == nil &&
                            IsFixedClrDispatch(clrEvSub.Receiver.Type, accessor)
                    )
            )
        default: false
    }

    /// Returns the effective ref-safe-context of [`parameter`](paramref) at a call site.
    /// When [`trustParameterScopedContract`](paramref) is `false`, unverified `ref`/`in`
    /// parameters widen to `Caller` (an override could add `@UnscopedRef`), while
    /// function-local `out` parameters widen to `ReturnOnly` when [`widenUnverifiedOut`](paramref)
    /// or explicit `scoped` applies.
    internal func GetEffectiveParameterRefScope(
        parameter ParameterSymbol,
        trustParameterScopedContract bool,
        widenUnverifiedOut bool = true
    ) ParameterRefScope {
        let effective = parameter.GetEffectiveRefScope()
        if trustParameterScopedContract {
            return effective
        }
        if parameter.RefKind == RefKind.Out {
            return if effective == ParameterRefScope.FunctionLocal && (widenUnverifiedOut || parameter.IsScoped) {
                ParameterRefScope.ReturnOnly
            } else {
                effective
            }
        }
        if (parameter.RefKind == RefKind.Ref || IsReadOnlyParameterKind(parameter.RefKind)) {
            return ParameterRefScope.Caller
        }
        return effective
    }

    /// Returns whether [`parameter`](paramref)'s incoming by-ref-like value can escape
    /// to the caller at a call site whose parameter contracts are trusted according to
    /// [`trustParameterScopedContract`](paramref).
    internal func CanParameterEscapeIncomingValueToCaller(
        parameter ParameterSymbol,
        trustParameterScopedContract bool
    ) bool -> parameter.RefKind != RefKind.Out &&
        (!trustParameterScopedContract || parameter.CanEscapeIncomingValueToCaller())

    private func IsFixedClrDispatch(receiverType TypeSymbol?, method MethodInfo) bool {
        if !method.IsVirtual || method.IsFinal {
            return true
        }
        if receiverType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType.StripToBareShape())
        if bare is StructSymbol structType {
            return !structType.IsClass || (!structType.IsOpen && !structType.IsSealedHierarchy)
        }
        if bare is InterfaceSymbol || bare is TypeParameterSymbol {
            return false
        }
        if bare is MetadataTypeSymbol metaType {
            return !metaType.IsInterface && (metaType.Kinds.IsValueType || metaType.Kinds.IsSealed)
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.IsInterface &&
                (constructed.Definition.Kinds.IsValueType || constructed.Definition.Kinds.IsSealed)
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clrType) {
            return !clrType.IsInterface && !clrType.IsGenericParameter && (clrType.IsValueType || clrType.IsSealed)
        }
        return false
    }

    internal func IsSealedOrNonVirtualNativeDispatch(receiverType TypeSymbol?, isVirtualOrOverride bool) bool {
        if !isVirtualOrOverride {
            return true
        }
        if receiverType == nil {
            return false
        }
        let bare = receiverType.StripToBareShape()
        if bare is StructSymbol structType {
            return !structType.IsClass || (!structType.IsOpen && !structType.IsSealedHierarchy)
        }
        return false
    }

    internal func HasVerifiedNativeStructLiteralConstruction(lit BoundStructLiteralExpression) bool {
        let def = lit.StructType.Definition ?? lit.StructType
        if MetadataTypeSymbolQueries.IsImportedAggregate(lit.StructType) ||
            MetadataTypeSymbolQueries.IsImportedAggregate(def) ||
            def.ImportedBaseType != nil {
            return false
        }
        for explicitCtor in def.EffectiveExplicitConstructors {
            if explicitCtor.Parameters.IsEmpty && !IsVerifiedNativeConstructorSymbol(explicitCtor) {
                return false
            }
        }
        return true
    }

    internal func IsVerifiedNativeStructLiteralPropertyWrite(
        property PropertySymbol,
        structType StructSymbol,
        out setterValueParameter ParameterSymbol?
    ) bool {
        setterValueParameter = nil
        let def = property.OriginalDefinition ?? property
        if property.ImportedMember != nil || def.ImportedMember != nil || property.IsAbstract || def.IsAbstract {
            return false
        }
        if property.IsAutoProperty || def.IsAutoProperty {
            return IsSealedOrNonVirtualNativeDispatch(
                structType,
                property.IsVirtual || property.IsOverride || property.IsAbstract
            )
        }
        let setter = property.SetterSymbol ?? def.SetterSymbol
        let setterBody = property.SetterBodySyntax ?? def.SetterBodySyntax
        if setter == nil ||
            setterBody == nil ||
            setter.ImportedMember != nil ||
            setter.IsAbstract ||
            setter.IsPInvoke ||
            setter.HasUnscopedRef ||
            HasUnverifiedMethodImpl(setter.Attributes) ||
            HasUnverifiedMethodImpl(property.Attributes) ||
            HasUnverifiedMethodImpl(def.Attributes) ||
            !IsSealedOrNonVirtualNativeDispatch(
                structType,
                property.IsVirtual || property.IsOverride || property.IsAbstract
            ) {
            return false
        }
        if !setter.Parameters.IsDefaultOrEmpty {
            setterValueParameter = setter.Parameters[^1]
        }
        return true
    }

    private func IsVerifiedNativeFunction(function FunctionSymbol?) bool -> HasVerifiedNativeBody(function) &&
        !HasNativeUnscopedRef(function)

    private func HasVerifiedNativeBody(function FunctionSymbol?) bool {
        if function == nil {
            return false
        }
        let def = function.OriginalDefinition ?? function
        if function.ImportedMember != nil ||
            def.ImportedMember != nil ||
            function.IsPInvoke ||
            def.IsPInvoke ||
            function.IsAbstract ||
            def.IsAbstract ||
            HasUnverifiedMethodImpl(function.Attributes) ||
            HasUnverifiedMethodImpl(def.Attributes) {
            return false
        }
        if (function.AssociatedSymbol ?? def.AssociatedSymbol) is PropertySymbol property {
            let propDef = property.OriginalDefinition ?? property
            if object.ReferenceEquals(function, property.SetterSymbol) ||
                object.ReferenceEquals(def, propDef.SetterSymbol) {
                return HasVerifiedNativePropertySetterBody(property)
            }
            return HasVerifiedNativePropertyBody(property)
        }
        if (function.Declaration ?? def.Declaration) is {} decl {
            return decl.Body != nil && !decl.HasSemicolonBody
        }
        return function.LocalDeclaration != nil ||
            def.LocalDeclaration != nil ||
            function.IsLocalFunction ||
            def.IsLocalFunction
    }

    private func HasNativeUnscopedRef(function FunctionSymbol?) bool {
        if function == nil {
            return false
        }
        let def = function.OriginalDefinition ?? function
        if function.HasUnscopedRef || def.HasUnscopedRef {
            return true
        }
        if (function.AssociatedSymbol ?? def.AssociatedSymbol) is PropertySymbol property {
            return HasNativePropertyUnscopedRef(property)
        }
        return false
    }

    private func HasNativePropertyUnscopedRef(property PropertySymbol?) bool {
        if property == nil {
            return false
        }
        let def = property.OriginalDefinition ?? property
        return KnownAttributes.HasUnscopedRef(property.Attributes) ||
            KnownAttributes.HasUnscopedRef(def.Attributes) ||
            property.GetterSymbol?.HasUnscopedRef == true ||
            def.GetterSymbol?.HasUnscopedRef == true
    }

    private func IsVerifiedNativeProperty(property PropertySymbol?) bool -> HasVerifiedNativePropertyBody(property) &&
        !HasNativePropertyUnscopedRef(property)

    private func HasVerifiedNativePropertyBody(property PropertySymbol?) bool {
        if property == nil {
            return false
        }
        let def = property.OriginalDefinition ?? property
        if property.ImportedMember != nil || def.ImportedMember != nil || property.IsAbstract || def.IsAbstract {
            return false
        }
        if property.IsAutoProperty || def.IsAutoProperty {
            return true
        }
        let getter = property.GetterSymbol ?? def.GetterSymbol
        let getterBody = property.GetterBodySyntax ?? def.GetterBodySyntax
        return getter != nil &&
            getterBody != nil &&
            getter.ImportedMember == nil &&
            !getter.IsAbstract &&
            !getter.IsPInvoke &&
            !HasUnverifiedMethodImpl(getter.Attributes) &&
            !HasUnverifiedMethodImpl(property.Attributes) &&
            !HasUnverifiedMethodImpl(def.Attributes)
    }

    private func HasVerifiedNativePropertySetterBody(property PropertySymbol?) bool {
        if property == nil {
            return false
        }
        let def = property.OriginalDefinition ?? property
        if property.ImportedMember != nil || def.ImportedMember != nil || property.IsAbstract || def.IsAbstract {
            return false
        }
        if property.IsAutoProperty || def.IsAutoProperty {
            return true
        }
        let setter = property.SetterSymbol ?? def.SetterSymbol
        let setterBody = property.SetterBodySyntax ?? def.SetterBodySyntax
        return setter != nil &&
            setterBody != nil &&
            setter.ImportedMember == nil &&
            !setter.IsAbstract &&
            !setter.IsPInvoke &&
            !HasUnverifiedMethodImpl(setter.Attributes) &&
            !HasUnverifiedMethodImpl(property.Attributes) &&
            !HasUnverifiedMethodImpl(def.Attributes)
    }

    private func IsVerifiedNativeInstanceCall(
        uic BoundUserInstanceCallExpression
    ) bool -> HasVerifiedNativeInstanceBody(uic) &&
        !HasNativeUnscopedRef(uic.Method)

    private func HasVerifiedNativeInstanceBody(uic BoundUserInstanceCallExpression) bool {
        if uic.IsElidedConditionalCall ||
            uic.ConstrainedReceiverTypeParameter != nil ||
            uic.ConstrainedInterfaceType != nil ||
            uic.Receiver.Type.StripToBareShape() is InterfaceSymbol ||
            uic.Method.ReceiverType is InterfaceSymbol ||
            !HasVerifiedNativeBody(uic.Method) {
            return false
        }
        let isVirtualOrOverride = uic.Method.IsOpen ||
            uic.Method.IsOverride ||
            uic.Method.IsAbstract ||
            (
                uic.Method.AssociatedSymbol is PropertySymbol prop &&
                    (prop.IsVirtual || prop.IsOverride || prop.IsAbstract)
            )
        return IsSealedOrNonVirtualNativeDispatch(uic.Receiver.Type, isVirtualOrOverride)
    }

    private func IsVerifiedNativePropertyAccess(prop BoundPropertyAccessExpression) bool ->
    HasVerifiedNativePropertyAccessBody(prop) && !HasNativePropertyUnscopedRef(prop.Property)

    private func HasVerifiedNativePropertyAccessBody(prop BoundPropertyAccessExpression) bool {
        if !HasVerifiedNativePropertyBody(prop.Property) {
            return false
        }
        if prop.Receiver is not{} receiver {
            return true
        }
        if prop.InterfaceType != nil || receiver.Type.StripToBareShape() is InterfaceSymbol {
            return false
        }
        return IsSealedOrNonVirtualNativeDispatch(
            receiver.Type,
            prop.Property.IsVirtual || prop.Property.IsOverride || prop.Property.IsAbstract
        )
    }

    private func HasVerifiedNativePropertyAssignmentBody(propAssign BoundPropertyAssignmentExpression) bool {
        if !HasVerifiedNativePropertySetterBody(propAssign.Property) {
            return false
        }
        if propAssign.Receiver is not{} receiver {
            return true
        }
        if receiver.Type.StripToBareShape() is InterfaceSymbol {
            return false
        }
        return IsSealedOrNonVirtualNativeDispatch(
            receiver.Type,
            propAssign.Property.IsVirtual || propAssign.Property.IsOverride || propAssign.Property.IsAbstract
        )
    }

    private func IsVerifiedNativeConstructor(
        ctor BoundConstructorCallExpression,
        out parameters ImmutableArray[ParameterSymbol]
    ) bool -> IsVerifiedNativeConstructor(ctor, rejectUnscopedRef: true, out parameters)

    private func IsVerifiedNativeConstructor(
        ctor BoundConstructorCallExpression,
        rejectUnscopedRef bool,
        out parameters ImmutableArray[ParameterSymbol]
    ) bool {
        parameters = ImmutableArray[ParameterSymbol].Empty
        let def = ctor.StructType.Definition ?? ctor.StructType
        if MetadataTypeSymbolQueries.IsImportedAggregate(ctor.StructType) ||
            MetadataTypeSymbolQueries.IsImportedAggregate(def) ||
            def.ImportedBaseType != nil {
            return false
        }
        if ctor.SelectedConstructor is {} selected {
            if !IsVerifiedNativeConstructorSymbol(selected, rejectUnscopedRef) {
                return false
            }
            parameters = selected.Parameters
            return true
        }
        for explicitCtor in def.EffectiveExplicitConstructors {
            if explicitCtor.Parameters.IsEmpty && !IsVerifiedNativeConstructorSymbol(explicitCtor, rejectUnscopedRef) {
                return false
            }
        }
        parameters = ctor.StructType.PrimaryConstructorParameters
        return true
    }

    private func IsVerifiedNativeConstructorSymbol(ctor ConstructorSymbol, rejectUnscopedRef bool = true) bool {
        let fn = ctor.Function
        let fnDef = fn.OriginalDefinition ?? fn
        if fn.ImportedMember != nil ||
            fnDef.ImportedMember != nil ||
            fn.IsPInvoke ||
            fnDef.IsPInvoke ||
            fn.IsAbstract ||
            fnDef.IsAbstract ||
            (rejectUnscopedRef && (fn.HasUnscopedRef || fnDef.HasUnscopedRef)) ||
            HasUnverifiedMethodImpl(fn.Attributes) ||
            HasUnverifiedMethodImpl(fnDef.Attributes) {
            return false
        }
        return ctor.IsSynthesizedFromPrimaryConstructor || ctor.Declaration != nil
    }

    private func HasUnverifiedMethodImpl(attributes ImmutableArray[BoundAttribute]) bool {
        if KnownAttributes.FindMethodImpl(attributes) is {} methodImplAttr {
            let options = int32(KnownAttributes.GetMethodImplOptions(methodImplAttr))
            if (options & int32(MethodImplOptions.InternalCall)) != 0 {
                return true
            }
        }
        return false
    }

    private func GetExplicitReceiverParameterOffset(
        method FunctionSymbol,
        argumentCount int32
    ) int32 -> if method.ExplicitReceiverParameter != nil &&
        !method.Parameters.IsDefault &&
        method.Parameters.Length == argumentCount +
        1 {
        1
    } else {
        0
    }

    /// ADR-0187 / issue #4350 (the C# scoped-`this` rule): whether the
    /// REF-safe-context of [`receiver`](paramref) contributes to the
    /// reference or by-ref-like value a member hands back.
    /// @remarks Every struct instance member's `this` is implicitly
    /// `scoped ref` under updated ref-safety rules. A direct non-constrained
    /// member on a concrete native struct, or on a concrete imported struct
    /// whose module carries `RefSafetyRulesAttribute(11)`, contributes its
    /// receiver's storage only when the member carries `[UnscopedRef]`.
    /// Type-parameter dispatch, interface dispatch, base calls, legacy imports,
    /// and unrecognized nodes keep the conservative answer.
    /// @param expression The call, property, or indexer read.
    /// @param receiver Its instance receiver.
    /// @returns `true` when the receiver's storage can be the returned reference's source.
    internal func ReceiverContributesRefScope(expression BoundExpression, receiver BoundExpression) bool {
        switch expression {
            case call is BoundUserInstanceCallExpression {
                return receiver.Type is not(StructSymbol and {IsClass: false}) || call.Method.HasUnscopedRef
            }
            case chain is BoundConstructorChainingExpression {
                return receiver.Type is not(StructSymbol and {IsClass: false}) ||
                    chain.SelectedConstructor.Function.HasUnscopedRef
            }
            case property is BoundPropertyAccessExpression {
                let getter = property.Property.GetterSymbol
                return getter == nil || receiver.Type is not(StructSymbol and {IsClass: false}) || getter.HasUnscopedRef
            }
            case propertyAssign is BoundPropertyAssignmentExpression {
                let accessor = propertyAssign.Property.SetterSymbol ?? propertyAssign.Property.GetterSymbol
                return accessor == nil ||
                    receiver.Type is not(StructSymbol and {IsClass: false}) ||
                    accessor.HasUnscopedRef
            }
            case evSub is BoundEventSubscriptionExpression {
                let accessor = if evSub.IsAdd { evSub.Event.AddMethodSymbol } else { evSub.Event.RemoveMethodSymbol }
                return accessor == nil ||
                    receiver.Type is not(StructSymbol and {IsClass: false}) ||
                    accessor.HasUnscopedRef
            }
            case call is BoundImportedInstanceCallExpression when call.ConstrainedReceiverTypeParameter == nil &&
                call.ConstrainedInterfaceType == nil &&
                IsConcreteValueType(receiver.Type) &&
                UsesUpdatedEscapeRules(call.Method) {
                return HasUnscopedRef(call.Method)
            }
            case clrEvSub is BoundClrEventSubscriptionExpression when clrEvSub.ConstrainedReceiverTypeParameter == nil &&
                clrEvSub.ConstrainedInterfaceType == nil &&
                IsConcreteValueType(receiver.Type) {
                let accessor = if clrEvSub.IsAdd {
                    clrEvSub.Event.GetAddMethod(nonPublic: true)
                } else {
                    clrEvSub.Event.GetRemoveMethod(nonPublic: true)
                }
                if accessor != nil && UsesUpdatedEscapeRules(accessor) {
                    return HasUnscopedRef(accessor)
                }
                return true
            }
            case access is BoundClrPropertyAccessExpression when access.Member is PropertyInfo property &&
                access.ConstrainedReceiverTypeParameter == nil &&
                access.ConstrainedInterfaceType == nil &&
                IsConcreteValueType(receiver.Type) &&
                property.GetGetMethod(nonPublic: true) is {} getter &&
                UsesUpdatedEscapeRules(getter) {
                return HasUnscopedRef(getter)
            }
            case assign is BoundClrPropertyAssignmentExpression when assign.Member is PropertyInfo property &&
                assign.ConstrainedReceiverTypeParameter == nil &&
                assign.ConstrainedInterfaceType == nil &&
                IsConcreteValueType(receiver.Type) {
                if property.GetSetMethod(nonPublic: true) is {} setter && UsesUpdatedEscapeRules(setter) {
                    return HasUnscopedRef(setter)
                }
                if property.GetSetMethod(nonPublic: true) == nil &&
                    property.GetGetMethod(nonPublic: true) is {} getter &&
                    UsesUpdatedEscapeRules(getter) {
                    return HasUnscopedRef(getter)
                }
                return true
            }
            case index is BoundClrIndexExpression when index.ConstrainedReceiverTypeParameter == nil &&
                index.ConstrainedInterfaceType == nil &&
                IsConcreteValueType(receiver.Type) &&
                index.Indexer.GetGetMethod(nonPublic: true) is {} getter &&
                UsesUpdatedEscapeRules(getter) {
                return IsUnscopedRefIndexerGetter(index.Indexer)
            }
            case indexAssign is BoundClrIndexAssignmentExpression when indexAssign.ConstrainedReceiverTypeParameter == nil &&
                indexAssign.ConstrainedInterfaceType == nil &&
                IsConcreteValueType(receiver.Type) {
                if indexAssign.Indexer.GetSetMethod(nonPublic: true) is {} setter && UsesUpdatedEscapeRules(setter) {
                    return HasUnscopedRef(setter) ||
                        HasUnscopedRefAttribute(indexAssign.Indexer.GetCustomAttributesData())
                }
                if indexAssign.Indexer.GetSetMethod(nonPublic: true) == nil &&
                    indexAssign.Indexer.GetGetMethod(nonPublic: true) is {} getter &&
                    UsesUpdatedEscapeRules(getter) {
                    return IsUnscopedRefIndexerGetter(indexAssign.Indexer)
                }
                return true
            }
            default {
                return true
            }
        }
    }

    /// Whether a member call can store a reference to `this`'s own storage back
    /// into `this` itself (requires explicit `[UnscopedRef]` / `@UnscopedRef`;
    /// legacy pre-C# 11 assemblies without `RefSafetyRulesAttribute(11)` may
    /// still contribute receiver storage to return values via
    /// (cref:ReceiverContributesRefScope) without tainting the receiver itself).
    internal func ReceiverMayStoreOwnStorage(expression BoundExpression, receiver BoundExpression) bool {
        switch expression {
            case call is BoundUserInstanceCallExpression {
                return call.Method.HasUnscopedRef
            }
            case chain is BoundConstructorChainingExpression {
                return chain.SelectedConstructor.Function.HasUnscopedRef
            }
            case property is BoundPropertyAccessExpression {
                return property.Property.GetterSymbol is {} getter && getter.HasUnscopedRef
            }
            case propertyAssign is BoundPropertyAssignmentExpression {
                let accessor = propertyAssign.Property.SetterSymbol ?? propertyAssign.Property.GetterSymbol
                return accessor != nil && accessor.HasUnscopedRef
            }
            case evSub is BoundEventSubscriptionExpression {
                let accessor = if evSub.IsAdd { evSub.Event.AddMethodSymbol } else { evSub.Event.RemoveMethodSymbol }
                return accessor != nil && accessor.HasUnscopedRef
            }
            case call is BoundImportedInstanceCallExpression {
                return HasUnscopedRef(call.Method)
            }
            case clrEvSub is BoundClrEventSubscriptionExpression {
                let accessor = if clrEvSub.IsAdd {
                    clrEvSub.Event.GetAddMethod(nonPublic: true)
                } else {
                    clrEvSub.Event.GetRemoveMethod(nonPublic: true)
                }
                return accessor != nil && HasUnscopedRef(accessor)
            }
            case access is BoundClrPropertyAccessExpression when access.Member is PropertyInfo property {
                return property.GetGetMethod(nonPublic: true) is {} getter && HasUnscopedRef(getter)
            }
            case assign is BoundClrPropertyAssignmentExpression when assign.Member is PropertyInfo property {
                let accessor = property.GetSetMethod(nonPublic: true) ?? property.GetGetMethod(nonPublic: true)
                return accessor != nil && HasUnscopedRef(accessor)
            }
            case index is BoundClrIndexExpression {
                return IsUnscopedRefIndexerGetter(index.Indexer)
            }
            case indexAssign is BoundClrIndexAssignmentExpression {
                if indexAssign.Indexer.GetSetMethod(nonPublic: true) is {} setter {
                    return HasUnscopedRef(setter) ||
                        HasUnscopedRefAttribute(indexAssign.Indexer.GetCustomAttributesData())
                }
                return IsUnscopedRefIndexerGetter(indexAssign.Indexer)
            }
            default {
                return false
            }
        }
    }

    private func IsConcreteValueType(type TypeSymbol) bool -> ConversionMetadataHelpers.IsConcreteValueType(type)

    private func HasPointerArgument(arguments ImmutableArray[BoundExpression]) bool {
        if arguments.IsDefaultOrEmpty {
            return false
        }
        for arg in arguments {
            if arg.Type is PointerTypeSymbol {
                return true
            }
        }
        return false
    }

    internal func DescribeReturn(kind RefKind) string -> if kind == RefKind.RefReadOnly {
        "by ref readonly"
    } else {
        (if kind == RefKind.Ref { "by ref" } else { "by value" })
    }

    internal func IsReadOnlyReference(expression BoundExpression) bool -> switch expression {
        case {} wrapped when GSharp
            .Core
            .CodeAnalysis
            .Lowering
            .SideEffectSpiller
            .TryUnwrapPlatformOpenTypeParameterReceiver(wrapped, out var unwrapped, out _, out _, out _):
        IsReadOnlyReference(unwrapped)
        // Check a byref local's readonly-pointer flag before the generic ByRefTypeSymbol arm (#6335).
        case BoundVariableExpression{Variable: LocalVariableSymbol{IsReadOnlyManagedPointer: true}}: true
        case boundVariableExpression is BoundVariableExpression when boundVariableExpression.Type is ByRefTypeSymbol ||
            boundVariableExpression.Type is PointerTypeSymbol: false
        case BoundVariableExpression{Variable: LocalVariableSymbol local}: local.RefKind == RefKind.RefReadOnly ||
            local.RefKind == RefKind.In
        case _ is BoundVariableExpression: false
        case block is BoundBlockExpression: IsReadOnlyReference(block.Expression)
        case conditional is BoundConditionalAddressExpression: IsReadOnlyReference(conditional.WhenTrueOperand) ||
            IsReadOnlyReference(conditional.WhenFalseOperand)
        case tuple is BoundTupleElementAccessExpression: IsReadOnlyStorage(tuple) || IsReadOnlyReference(tuple.Receiver)
        case field is BoundFieldAccessExpression: field.Receiver != nil &&
            !Binder.IsReferenceTypeForConstraint(field.Receiver.Type) &&
            IsReadOnlyReference(field.Receiver)
        case clrField is BoundClrPropertyAccessExpression when clrField.Member is FieldInfo &&
            clrField.NarrowedType != nil &&
            Binder.IsReferenceTypeForConstraint(clrField.EffectiveDeclaredType.StripToBareShape()): false
        default: IsReadOnlyStorage(expression)
    }

    /// ADR-0184 amendment: the ONE condition under which the emitter replaces a
    /// value-type receiver with a defensive COPY in a function-local temp
    /// (`MethodBodyEmitter.EmitInstanceReceiver`,
    /// `MethodBodyEmitter.EmitConstrainedTypeParameterReceiver`,
    /// `ReflectionMetadataEmitter.NeedsRvalueReceiverSpill`). Any `ref`
    /// a member returns into its OWN receiver storage then points at that temp,
    /// which dies at function exit — so the binder's ref-safe-scope walk must
    /// treat such a forward as function-local
    /// (`StatementBinder.IsDefensivelyCopiedReceiverForwarding`). Before
    /// this helper existed the rule lived as three independently drifting
    /// copies in the emitter and nowhere at all in the binder, which is exactly
    /// how the caller-side dangling-reference hole got in.
    ///
    /// Every caller keeps its own value-type/reference-type guard; this helper
    /// is deliberately ONLY the shared core, so extracting it left the
    /// emitter's behaviour byte-for-byte unchanged.
    ///
    /// [`isReadOnlyMember`](paramref) is structurally `false`
    /// for every native G# member — G# has no `readonly func` — so it
    /// carries information only for CLR metadata members, whose
    /// `IsReadOnlyAttribute` (cref:IsReadOnlyMethod) reads.
    /// @param receiver The instance receiver expression.
    /// @param isReadOnlyMember Whether the called member is itself a `readonly` member.
    /// @returns `true` when the receiver is defensively copied before the call.
    internal func RequiresReadOnlyReceiverDefensiveCopy(
        receiver BoundExpression,
        isReadOnlyMember bool = false
    ) bool -> !isReadOnlyMember &&
        IsReadOnlyReference(receiver)

    /// Returns whether invoking a member with [`isReadOnlyMember`](paramref) on
    /// [`receiver`](paramref) can mutate the receiver's own value-type storage in place.
    /// Mirrors `MethodBodyEmitter.EmitInstanceReceiver`: ordinary `let`/`var` locals and
    /// by-value parameters are not `IsReadOnlyReference`, so non-readonly calls, property
    /// getters, and indexer getters pass their actual address unless a defensive copy
    /// shields the storage. Never gated on `RefSafetyRulesAttribute(11)`.
    internal func ReceiverMayBeMutatedByMemberAccess(
        receiver BoundExpression?,
        isReadOnlyMember bool
    ) bool -> receiver != nil &&
        !Binder.IsReferenceTypeForConstraint(receiver.Type) &&
        !isReadOnlyMember &&
        !RequiresReadOnlyReceiverDefensiveCopy(receiver, isReadOnlyMember)

    /// Returns whether [`type`](paramref) can store a retargetable by-ref-like referent
    /// (e.g. a `ReadOnlySpan<T>` field or an opaque `[ReferenceAssembly]` `ref struct`).
    /// Value types whose concrete instance fields hold only heap references, arrays, or
    /// non-byref-like primitives cannot retarget a stack referent.
    internal func CanHoldRetargetableReferent(type TypeSymbol?) bool -> CanHoldRetargetableReferent(type, visited: nil)

    private func CanHoldRetargetableReferent(type TypeSymbol?, visited HashSet[StructSymbol]?) bool {
        if type == nil {
            return true
        }
        let bare = type.StripToBareShape()
        if bare is ByRefTypeSymbol || bare is PointerTypeSymbol || bare is TypeParameterSymbol {
            return true
        }
        if bare is StructSymbol s {
            if s.IsClass {
                return false
            }
            let seen = visited ?? HashSet[StructSymbol](ReferenceEqualityComparer.Instance)
            if !seen.Add(s) {
                return false
            }
            try {
                for field in s.Fields {
                    if field.IsStatic {
                        continue
                    }
                    let fieldType = s.SubstituteMemberType(field.Type)
                    if TypeSymbol.IsByRefLike(fieldType) ||
                        fieldType is ByRefTypeSymbol ||
                        fieldType is PointerTypeSymbol ||
                        fieldType is TypeParameterSymbol ||
                        (
                            !Binder.IsReferenceTypeForConstraint(fieldType) &&
                                CanHoldRetargetableReferent(fieldType, seen)
                        ) {
                        return true
                    }
                }
                for propSym in s.Properties {
                    if propSym.IsStatic || !propSym.IsAutoProperty {
                        continue
                    }
                    let propType = s.SubstituteMemberType(propSym.Type)
                    if TypeSymbol.IsByRefLike(propType) ||
                        propType is ByRefTypeSymbol ||
                        propType is PointerTypeSymbol ||
                        propType is TypeParameterSymbol ||
                        (
                            !Binder.IsReferenceTypeForConstraint(propType) &&
                                CanHoldRetargetableReferent(propType, seen)
                        ) {
                        return true
                    }
                }
                return false
            } finally {
                seen.Remove(s)
            }
        }
        if !TypeSymbol.IsByRefLike(bare) {
            return false
        }
        let unwrappedBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(bare)
        if unwrappedBare != nil &&
            (unwrappedBare is MetadataTypeSymbol || unwrappedBare is ConstructedMetadataTypeSymbol) {
            return CanMetadataTypeHoldRetargetableReferent(unwrappedBare, visited: nil)
        }
        return !MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrappedBare, out var clrType) ||
            CanClrTypeHoldRetargetableReferent(clrType, visited: nil)
    }

    private func CanMetadataTypeHoldRetargetableReferent(type TypeSymbol, visited HashSet[TypeSymbol]?) bool {
        let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if unwrapped == nil || unwrapped is MissingTypeSymbol {
            return true
        }
        if unwrapped is ByRefTypeSymbol || unwrapped is PointerTypeSymbol || unwrapped is TypeParameterSymbol {
            return true
        }
        var def MetadataTypeSymbol? = nil
        var typeArgs = ImmutableArray[TypeSymbol].Empty
        var context CompilationImportContext? = nil
        if unwrapped is MetadataTypeSymbol metaDef {
            def = metaDef
            context = CompilationImportContext(metaDef.Module.Set)
        } else if unwrapped is ConstructedMetadataTypeSymbol con {
            def = con.Definition
            typeArgs = con.TypeArguments
            context = MetadataTypeSymbolQueries.GetOrCreateImportContext(
                con.OwnerImageSet ?? con.Definition.Module.Set,
                con
            )
        } else {
            return false
        }
        let set = def.Module.Set
        if !def.Kinds.IsValueType ||
            def.Kinds.IsEnum ||
            ConversionMetadataHelpers.IsClrPrimitiveSpecialType(
                MetadataTypeSubstitution.TryGetSpecialType(set, unwrapped)
            ) {
            return false
        }
        if ConversionMetadataHelpers.IsReferenceAssembly(def.Module) {
            return true
        }
        let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        if !seen.Add(unwrapped) {
            return false
        }
        try {
            for field in def.Fields {
                if (field.Flags & FieldAttributes.Static) != 0 {
                    continue
                }
                let rawFieldType = if !typeArgs.IsDefaultOrEmpty {
                    MetadataTypeSubstitution.SubstituteFieldType(set, field, typeArgs, context)
                } else {
                    field.FieldType
                }
                var fieldType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rawFieldType)
                if fieldType != nil &&
                    ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                        fieldType,
                        out var nullableFieldUnderlying
                    ) {
                    fieldType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(nullableFieldUnderlying)
                }
                if fieldType == nil ||
                    fieldType is MissingTypeSymbol ||
                    fieldType is ByRefTypeSymbol ||
                    fieldType is PointerTypeSymbol ||
                    fieldType is TypeParameterSymbol ||
                    TypeSymbol.IsByRefLike(fieldType) {
                    return true
                }
                if fieldType is MetadataTypeSymbol || fieldType is ConstructedMetadataTypeSymbol {
                    if CanMetadataTypeHoldRetargetableReferent(fieldType, seen) {
                        return true
                    }
                } else if fieldType is StructSymbol fieldStruct && !fieldStruct.IsClass {
                    if CanHoldRetargetableReferent(fieldStruct, visited: nil) {
                        return true
                    }
                } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(fieldType, out var legacyFieldClr) &&
                    ClrTypeUtilities.SafeIsValueType(legacyFieldClr) &&
                    !legacyFieldClr.IsPrimitive &&
                    !legacyFieldClr.IsEnum {
                    if CanClrTypeHoldRetargetableReferent(legacyFieldClr, visited: nil) {
                        return true
                    }
                }
            }
            return false
        } finally {
            seen.Remove(unwrapped)
        }
    }

    private func CanClrTypeHoldRetargetableReferent(clrType Type, visited HashSet[Type]?) bool {
        if clrType.IsByRef || clrType.IsPointer || clrType.IsGenericParameter {
            return true
        }
        if !clrType.IsValueType || clrType.IsPrimitive || clrType.IsEnum {
            return false
        }
        if ClrTypeUtilities.IsTypeBuilderInstantiation(clrType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(clrType) ||
            IsReferenceAssembly(clrType.Assembly) {
            return true
        }
        let seen = visited ?? HashSet[Type]()
        if !seen.Add(clrType) {
            return false
        }
        try {
            for field in clrType.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic) {
                let fieldType = field.FieldType
                if fieldType.IsByRef ||
                    fieldType.IsPointer ||
                    fieldType.IsGenericParameter ||
                    ClrTypeUtilities.IsByRefLike(fieldType) ||
                    (
                        fieldType.IsValueType &&
                            !fieldType.IsPrimitive &&
                            !fieldType.IsEnum &&
                            CanClrTypeHoldRetargetableReferent(fieldType, seen)
                    ) {
                    return true
                }
            }
            return false
        } catch {
            return true
        } finally {
            seen.Remove(clrType)
        }
    }

    private func IsReferenceAssembly(assembly Assembly?) bool {
        if assembly == nil {
            return true
        }
        try {
            return assembly
                .GetCustomAttributesData()
                .Any(
                    (attribute CustomAttributeData) -> attribute
                        .AttributeType
                        .FullName == "System.Runtime.CompilerServices.ReferenceAssemblyAttribute"
                )
        } catch {
            return true
        }
    }

    /// Returns whether [`type`](paramref) is an imported `readonly struct`.
    internal func IsReadOnlyType(type TypeSymbol?) bool {
        if ConversionMetadataHelpers.IsReadOnlyMetadataType(type) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type?.StripToBareShape(), out var clrType) &&
            SafeGetCustomAttributesData(clrType).Any(
                (attribute CustomAttributeData) -> attribute
                    .AttributeType
                    .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
            )
    }

    internal func IsReadOnlyMethod(method MethodInfo) bool {
        let metadataMethod = UnwrapMetadataMethod(method)
        return SafeGetCustomAttributesData(metadataMethod).Any(
            (attribute CustomAttributeData) -> attribute
                .AttributeType
                .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
        ) ||
            SafeGetCustomAttributesData(metadataMethod.DeclaringType).Any(
                (attribute CustomAttributeData) -> attribute
                    .AttributeType
                    .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
            )
    }

    /// Returns whether an imported method advertises `[UnscopedRef]`.
    /// @param method The imported method.
    /// @returns `true` when the method carries the attribute.
    internal func HasUnscopedRef(method MethodInfo) bool {
        let metadataMethod = UnwrapMetadataMethod(method)
        if HasUnscopedRefAttribute(SafeGetCustomAttributesData(metadataMethod)) {
            return true
        }
        if !IsPropertyAccessor(metadataMethod) || metadataMethod.DeclaringType == nil {
            return false
        }
        let declaringType = if metadataMethod.DeclaringType!!.IsGenericType &&
            !metadataMethod.DeclaringType!!.IsGenericTypeDefinition {
            metadataMethod.DeclaringType!!.GetGenericTypeDefinition()
        } else {
            metadataMethod.DeclaringType!!
        }
        if ClrTypeUtilities.IsTypeBuilderInstantiation(declaringType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(declaringType) {
            return false
        }
        return UnscopedRefPropertyAccessors
            .GetValue(
                declaringType,
                (owner Type) -> {
                    let accessors = HashSet[(Module Module, MetadataToken int32)]()
                    for property in ClrTypeUtilities.SafeGetProperties(
                        owner,
                        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static
                    ) {
                        if !HasUnscopedRefAttribute(SafeGetCustomAttributesData(property)) {
                            continue
                        }
                        if property.GetMethod != nil {
                            accessors.Add((property.GetMethod!!.Module, property.GetMethod!!.MetadataToken))
                        }
                        if property.SetMethod != nil {
                            accessors.Add((property.SetMethod!!.Module, property.SetMethod!!.MetadataToken))
                        }
                    }
                    return accessors
                }
            )
            .Contains((metadataMethod.Module, metadataMethod.MetadataToken))
    }

    internal func IsPropertyAccessor(method MethodInfo) bool {
        if !method.IsSpecialName {
            return false
        }
        let accessorName = method.Name.AsSpan(method.Name.LastIndexOf('.') + 1)
        return accessorName.StartsWith("get_", StringComparison.Ordinal) ||
            accessorName.StartsWith("set_", StringComparison.Ordinal)
    }

    /// Returns the by-reference kind encoded by an imported parameter.
    /// @param parameter The imported parameter.
    /// @returns The corresponding G# ref kind.
    internal func GetParameterRefKind(parameter ParameterInfo) RefKind {
        if !parameter.ParameterType.IsByRef {
            return RefKind.None
        }
        let declaringType = parameter.Member.DeclaringType
        if ClrTypeUtilities.IsTypeBuilderInstantiation(declaringType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(declaringType) {
            return ClassifyByRefParameter(parameter)
        }
        // Loaded metadata is immutable, so classify each byref parameter's markers once.
        return ByRefParameterRefKinds
            .GetValue(parameter, (p ParameterInfo) -> StrongBox[RefKind](ClassifyByRefParameter(p)))
            .Value
    }

    private func ClassifyByRefParameter(parameter ParameterInfo) RefKind {
        var hasReadOnlyAttribute = false
        var hasRequiresLocationAttribute = false
        for attribute in SafeGetCustomAttributesData(parameter) {
            let name = attribute.AttributeType.FullName
            if name == "System.Runtime.CompilerServices.IsReadOnlyAttribute" {
                hasReadOnlyAttribute = true
            } else if name == "System.Runtime.CompilerServices.RequiresLocationAttribute" {
                hasRequiresLocationAttribute = true
            }
        }
        return ClassifyParameterRefKind(
            true,
            parameter.IsIn,
            parameter.IsOut,
            hasReadOnlyAttribute || HasReadOnlyParameterModifier(parameter),
            hasRequiresLocationAttribute || HasRequiresLocationParameterModifier(parameter)
        )
    }

    internal func ClassifyParameterRefKind(
        isByRef bool,
        isIn bool,
        isOut bool,
        isReadOnly bool,
        requiresLocation bool
    ) RefKind {
        if !isByRef {
            return RefKind.None
        }
        if requiresLocation {
            return RefKind.RefReadOnly
        }
        if isReadOnly {
            return RefKind.In
        }
        if isOut && !isIn {
            return RefKind.Out
        }
        return RefKind.Ref
    }

    internal func IsByRefKind(kind RefKind) bool -> kind != RefKind.None

    internal func IsReadOnlyParameterKind(kind RefKind) bool -> kind is RefKind.In or RefKind.RefReadOnly

    internal func DeclarationSlotRefKindsCompatible(left RefKind, right RefKind) bool -> left == right ||
        (IsReadOnlyParameterKind(left) && IsReadOnlyParameterKind(right))

    internal func DeclarationSlotRefKindsCompatible(left ImmutableArray[RefKind], right ImmutableArray[RefKind]) bool {
        if left.IsDefault || right.IsDefault {
            return left.IsDefault && right.IsDefault
        }
        if left.Length != right.Length {
            return false
        }
        for var i = 0; i < left.Length; i++ {
            if !DeclarationSlotRefKindsCompatible(left[i], right[i]) {
                return false
            }
        }
        return true
    }

    internal func IsCompatibleArgumentRefKind(parameter RefKind, argument RefKind) bool -> parameter == argument ||
        (parameter == RefKind.RefReadOnly && argument is RefKind.In or RefKind.Ref)

    internal func GetFunctionPointerParameterRefKind(parameter ParameterInfo) RefKind -> GetParameterRefKind(parameter)

    /// Returns whether an imported parameter carries `[ScopedRef]`.
    /// @param parameter The imported parameter.
    /// @returns `true` when the parameter is explicitly scoped.
    internal func IsScoped(parameter ParameterInfo) bool -> SafeGetCustomAttributesData(parameter).Any(
        (attribute CustomAttributeData) -> KnownAttributes.IsScopedRef(attribute.AttributeType)
    )

    /// Returns whether an imported parameter carries `[UnscopedRef]`.
    /// @param parameter The imported parameter.
    /// @returns `true` when the parameter is explicitly unscoped.
    internal func HasUnscopedRef(parameter ParameterInfo) bool -> HasUnscopedRefAttribute(
        SafeGetCustomAttributesData(parameter)
    )

    /// Creates a parameter symbol that preserves imported ref-safety metadata.
    /// @param parameter The imported parameter.
    /// @param type The already-projected parameter type.
    /// @param fallbackName The name to use when metadata has no parameter name.
    /// @returns The imported parameter symbol.
    internal func CreateParameterSymbol(parameter ParameterInfo, type TypeSymbol, fallbackName string) ParameterSymbol {
        let pointeeType = if type is ByRefTypeSymbol byRef { byRef.PointeeType } else { type }
        let symbol = ParameterSymbol(
            parameter.Name ?? fallbackName,
            pointeeType,
            isScoped: IsScoped(parameter),
            refKind: GetParameterRefKind(parameter)
        )
        if !UsesUpdatedEscapeRules(parameter) {
            symbol.MarkLegacyRefSafetyRules()
        }
        if HasUnscopedRef(parameter) {
            symbol.MarkUnscopedRef()
        }
        return symbol
    }

    /// Returns whether two imported parameters expose the same effective ref/value-safety contract.
    /// @param target The target contract parameter.
    /// @param targetType The projected target parameter type.
    /// @param source The source implementation parameter.
    /// @param sourceType The projected source parameter type.
    /// @returns `true` when both effective contracts match.
    internal func ImportedParameterContractsMatch(
        target ParameterInfo,
        targetType TypeSymbol,
        source ParameterInfo,
        sourceType TypeSymbol
    ) bool -> CreateParameterSymbol(target, targetType, "target").HasSameRefContract(
        CreateParameterSymbol(source, sourceType, "source")
    )

    /// Returns whether the imported parameter's module opts into C# 11's
    /// updated ref-safety defaults.
    /// @param parameter The imported parameter.
    /// @returns `true` only for marker version 11.
    internal func UsesUpdatedEscapeRules(parameter ParameterInfo) bool -> UsesUpdatedEscapeRules(parameter.Member)

    /// Returns whether the imported member's module opts into C# 11's
    /// updated ref-safety defaults.
    /// @param member The imported member.
    /// @returns `true` only for marker version 11.
    internal func UsesUpdatedEscapeRules(member MemberInfo?) bool {
        if member == nil {
            return false
        }
        try {
            return member
                .Module
                .GetCustomAttributesData()
                .Any(
                    (attribute CustomAttributeData) -> KnownAttributes.IsRefSafetyRules(attribute.AttributeType) &&
                        attribute.ConstructorArguments.Count == 1 &&
                        attribute.ConstructorArguments[0].Value is 11
                )
        } catch {
            return false
        }
    }

    /// Issue #4265 soundness guard: true when [`indexer`](paramref) (or
    /// its getter) carries `[UnscopedRef]` (`System.Diagnostics.CodeAnalysis.UnscopedRefAttribute`).
    /// C# accepts the attribute on EITHER the accessor or the property itself
    /// — an expression-bodied indexer (`[UnscopedRef] public ref int this[int i] => ref _value;`)
    /// emits it on the property's own metadata row, not `get_Item`, so
    /// both must be checked (confirmed via `CustomAttributeData` against
    /// a real compiled indexer of each shape — checking only the getter
    /// missed the expression-bodied spelling entirely). (cref:StatementBinder)'s
    /// `BoundClrIndexExpression` case treats a byref-like CLR indexer's
    /// target as encapsulating a caller-supplied REFERENT (like `Span[T]`'s
    /// backing pointer) — safe to forward through a by-value parameter. That
    /// premise fails for an indexer explicitly marked `[UnscopedRef]`:
    /// the CLR author has declared it returns a reference into the
    /// RECEIVER'S OWN storage instead (exactly mirroring what `@UnscopedRef`
    /// signals for a native G# member — see `Binder.cs`'s
    /// `ThisParameter.IsScoped` handling), which a by-value receiver
    /// cannot safely yield. Real C# enforces the same distinction (CS8166:
    /// an `[UnscopedRef]` member invoked through a by-value parameter
    /// is rejected).
    /// @param indexer The resolved CLR indexer property.
    /// @returns `true` when the indexer or its getter carries `[UnscopedRef]`.
    internal func IsUnscopedRefIndexerGetter(indexer PropertyInfo) bool -> HasUnscopedRefAttribute(
        indexer.GetCustomAttributesData()
    ) ||
        HasUnscopedRefAttribute(indexer.GetGetMethod(nonPublic: true)?.GetCustomAttributesData())

    /// The type a method-call argument contributes to type-argument inference
    /// for [`parameter`](paramref).
    ///
    /// ADR-0186 §3, as amended by #4443: a by-value argument whose top level
    /// is `T!` contributes `T`, and the call then coerces it
    /// `T! → T`, which §4 checks. Only the top level is stripped; a
    /// platform position nested in the argument's type is part of an
    /// invariant container's identity and still infers `T!`. A
    /// by-reference argument keeps its exact type, because a `ref` has no
    /// coercion to carry the check. This is the one place that decision is
    /// made for G# callees; every method-call argument site routes through it
    /// or through (cref:GetValueArgumentInferenceType).
    /// @param parameter The parameter the argument binds to.
    /// @param argumentType The argument's type.
    /// @returns The type to unify against the parameter's type.
    internal func GetInferenceType(parameter ParameterSymbol, argumentType TypeSymbol) TypeSymbol {
        if parameter.RefKind != RefKind.None {
            return if argumentType is ByRefTypeSymbol byRef { byRef.PointeeType } else { argumentType }
        }
        return GetValueArgumentInferenceType(argumentType)
    }

    /// Gets the argument's inference view, using declared storage for an out parameter.
    /// @param parameter The parameter the argument binds to.
    /// @param argument The bound argument.
    internal func GetInferenceType(parameter ParameterSymbol, argument BoundExpression?) TypeSymbol {
        if parameter.RefKind == RefKind.Out &&
            ByRefStorageMatching.TryGetStorageType(argument, parameter.RefKind) is {} storage {
            return storage
        }
        return GetInferenceType(parameter, argument?.Type ?? TypeSymbol.Error)
    }

    /// (cref:GetInferenceType) for a by-value argument with no single
    /// parameter of its own (a variadic element, or a carrier passed through
    /// to a variadic slot): a top-level `T!` contributes `T`.
    /// @param argumentType The argument's type.
    /// @returns The type to unify against the parameter's type.
    internal func GetValueArgumentInferenceType(
        argumentType TypeSymbol
    ) TypeSymbol -> argumentType.StripTopLevelPlatform()

    internal func GetReturnRefKind(method MethodInfo?) RefKind {
        if method?.ReturnType.IsByRef != true {
            return RefKind.None
        }
        let parameter = method.ReturnParameter
        return if parameter
            .GetRequiredCustomModifiers()
            .Any((type Type) -> type.FullName == "System.Runtime.InteropServices.InAttribute") ||
            parameter
                .GetCustomAttributesData()
                .Any(
                    (attribute CustomAttributeData) -> attribute
                        .AttributeType
                        .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                ) {
            RefKind.RefReadOnly
        } else {
            RefKind.Ref
        }
    }

    internal func GetReturnRefKind(property PropertyInfo) RefKind -> if !property.PropertyType.IsByRef {
        RefKind.None
    } else {
        (
            if GetReturnRefKind(property.GetMethod) == RefKind.RefReadOnly ||
                property
                    .GetRequiredCustomModifiers()
                    .Any((type Type) -> type.FullName == "System.Runtime.InteropServices.InAttribute") ||
                property
                    .GetCustomAttributesData()
                    .Any(
                        (attribute CustomAttributeData) -> attribute
                            .AttributeType
                            .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                    ) {
                RefKind.RefReadOnly
            } else {
                RefKind.Ref
            }
        )
    }

    /// Returns whether the expression reads a constant of the source, which is
    /// an lvalue in form but has no storage whose address can be passed.
    /// O(1) time.
    /// @param expression The bound expression.
    /// @returns `true` for a global, local or member constant.
    internal func IsConstantRead(expression BoundExpression) bool -> switch expression {
        case BoundVariableExpression{Variable: GlobalVariableSymbol{IsConst: true}}: true
        case BoundVariableExpression{Variable: LocalVariableSymbol{IsConst: true}}: true
        case BoundFieldAccessExpression{Field: {IsConst: true}}: true
        default: false
    }

    /// Issue #4400: whether an argument written without a modifier at an
    /// `in` parameter passes its own storage's address (as C# does) —
    /// a variable (not a smart-cast narrowed read, whose storage has another
    /// type; not a compile-time constant; not a reference-type `this`),
    /// an addressable field (not an imported static initonly field), an array
    /// element, a dereference, or a native
    /// ref-returning call. Every other shape is an rvalue and is spilled to a
    /// readonly temp.
    /// @param value The converted argument.
    /// @returns `true` when its address is taken directly.
    internal func IsDirectlyAddressableForImplicitIn(value BoundExpression) bool -> switch value {
        case _ when IsConstantRead(value): false
        case tuple is BoundTupleElementAccessExpression: IsDirectlyAddressableForImplicitIn(tuple.Receiver)
        case BoundVariableExpression{
            Variable: ParameterSymbol{IsReceiverParameter: true}
        } receiver: !Binder.IsReferenceTypeForConstraint(receiver.Type) && receiver.NarrowedType == nil
        case variable is BoundVariableExpression: !BinderContext.NarrowedReadChangesRuntimeType(
            variable.Variable.Type,
            variable.NarrowedType
        )
        case BoundClrPropertyAccessExpression{Member: FieldInfo field} when field.IsLiteral ||
            (field.IsStatic && field.IsInitOnly): false
        case BoundFieldAccessExpression{Receiver: {} receiver} access: !BinderContext.NarrowedReadChangesRuntimeType(
            access.SubstitutedType ?? access.Field.Type,
            access.NarrowedType
        ) &&
            (Binder.IsReferenceTypeForConstraint(receiver.Type) || IsDirectlyAddressableForImplicitIn(receiver))
        case BoundClrPropertyAccessExpression{
            Member: FieldInfo,
            Receiver: {} receiver
        } access: !BinderContext.NarrowedReadChangesRuntimeType(access.EffectiveDeclaredType, access.NarrowedType) &&
            (Binder.IsReferenceTypeForConstraint(receiver.Type) || IsDirectlyAddressableForImplicitIn(receiver))
        case _ is BoundBlockExpression or _ is BoundConditionalExpression: false
        default: ExpressionBinder.IsLvalue(value)
    }

    internal func IsCapturedValueTypeReceiverStorage(
        expression BoundExpression,
        ownReceiver ParameterSymbol?
    ) bool -> switch expression {
        case BoundVariableExpression{
            Variable: ParameterSymbol{IsReceiverParameter: true} receiver
        }: !Binder.IsReferenceTypeForConstraint(expression.Type) && !object.ReferenceEquals(receiver, ownReceiver)
        case tuple is BoundTupleElementAccessExpression: IsCapturedValueTypeReceiverStorage(tuple.Receiver, ownReceiver)
        case block is BoundBlockExpression: IsCapturedValueTypeReceiverStorage(block.Expression, ownReceiver)
        case conditional is BoundConditionalExpression: IsCapturedValueTypeReceiverStorage(
            conditional.WhenTrue,
            ownReceiver
        ) ||
            IsCapturedValueTypeReceiverStorage(conditional.WhenFalse, ownReceiver)
        case conditionalAddress is BoundConditionalAddressExpression: IsCapturedValueTypeReceiverStorage(
            conditionalAddress.WhenTrueOperand,
            ownReceiver
        ) ||
            IsCapturedValueTypeReceiverStorage(conditionalAddress.WhenFalseOperand, ownReceiver)
        case BoundFieldAccessExpression{Receiver: {} fieldReceiver}: !Binder.IsReferenceTypeForConstraint(
            fieldReceiver.Type
        ) &&
            IsCapturedValueTypeReceiverStorage(fieldReceiver, ownReceiver)
        case BoundClrPropertyAccessExpression{
            Member: FieldInfo,
            Receiver: {} clrReceiver
        }: !Binder.IsReferenceTypeForConstraint(clrReceiver.Type) &&
            IsCapturedValueTypeReceiverStorage(clrReceiver, ownReceiver)
        default: false
    }

    internal func IsReadOnlyStorage(expression BoundExpression) bool ->
    IsReadOnlyStorage(expression, forReceiverCall: false)

    // Calling a member can mutate a by-value local or parameter with a readonly binding.
    internal func IsReadOnlyCallReceiverStorage(expression BoundExpression) bool ->
    IsReadOnlyStorage(expression, forReceiverCall: true)

    private func IsReadOnlyStorage(expression BoundExpression, forReceiverCall bool) bool -> switch expression {
        case {} wrapped when GSharp
            .Core
            .CodeAnalysis
            .Lowering
            .SideEffectSpiller
            .TryUnwrapPlatformOpenTypeParameterReceiver(wrapped, out var unwrapped, out _, out _, out _):
        IsReadOnlyStorage(unwrapped, forReceiverCall)
        case BoundVariableExpression{Variable: ParameterSymbol{IsReceiverParameter: true}} receiver: receiver
            .Variable
            .IsReadOnly &&
            Binder.IsReferenceTypeForConstraint(receiver.Type)
        case variable is BoundVariableExpression: if forReceiverCall {
            IsReadOnlyReference(variable)
        } else {
            variable.Variable.IsReadOnly ||
                variable.Variable is LocalVariableSymbol{RefKind: RefKind.RefReadOnly or RefKind.In}
        }
        case tuple is BoundTupleElementAccessExpression: IsReadOnlyValueReceiver(tuple.Receiver, forReceiverCall)
        case block is BoundBlockExpression: IsReadOnlyStorage(block.Expression, forReceiverCall)
        case conditional is BoundConditionalExpression: IsReadOnlyStorage(conditional.WhenTrue, forReceiverCall) ||
            IsReadOnlyStorage(conditional.WhenFalse, forReceiverCall)
        case conditional is BoundConditionalAddressExpression: IsReadOnlyStorage(
            conditional.WhenTrueOperand,
            forReceiverCall
        ) ||
            IsReadOnlyStorage(conditional.WhenFalseOperand, forReceiverCall)
        case field is BoundFieldAccessExpression: field.Field.IsReadOnly ||
            IsReadOnlyValueReceiver(field.Receiver, forReceiverCall)
        case address is BoundAddressOfExpression: address.IsReadOnly
        case dereference is BoundDereferenceExpression: IsReadOnlyReference(dereference.Operand)
        case property is BoundPropertyAccessExpression: property.Property.ReturnRefKind == RefKind.RefReadOnly ||
            (
                property.Property.ReturnRefKind == RefKind.Ref &&
                    IsReadOnlyValueReceiver(property.Receiver, forReceiverCall) &&
                    (property.Receiver == nil || ReceiverContributesRefScope(property, property.Receiver))
            )
        case call is BoundCallExpression: call.Function.ReturnRefKind == RefKind.RefReadOnly
        case call is BoundFunctionPointerInvocationExpression: call.FunctionPointerType.ReturnRefKind ==
        RefKind.RefReadOnly
        case call is BoundUserInstanceCallExpression: call.Method.ReturnRefKind == RefKind.RefReadOnly ||
            (
                call.Method.ReturnRefKind == RefKind.Ref &&
                    IsReadOnlyValueReceiver(call.Receiver, forReceiverCall) &&
                    ReceiverContributesRefScope(call, call.Receiver)
            )
        case call is BoundBaseInterfaceCallExpression: call.Method.ReturnRefKind == RefKind.RefReadOnly
        case call is BoundBaseClassCallExpression: (
            call.Method?.ReturnRefKind ?? call.Property?.ReturnRefKind
        ) == RefKind.RefReadOnly
        case call is BoundConstrainedStaticCallExpression: (
            call.InterfaceMethod?.ReturnRefKind ?? GetReturnRefKind(call.ClrMethod)
        ) == RefKind.RefReadOnly
        case call is BoundImportedCallExpression: GetReturnRefKind(call.Function.Method) == RefKind.RefReadOnly
        case call is BoundImportedInstanceCallExpression: GetReturnRefKind(call.Method) == RefKind.RefReadOnly
        case call is BoundClrStaticCallExpression: GetReturnRefKind(call.Method) == RefKind.RefReadOnly
        case index is BoundClrIndexExpression: GetReturnRefKind(index.Indexer) == RefKind.RefReadOnly
        case BoundClrPropertyAccessExpression{Member: PropertyInfo property}: GetReturnRefKind(
            property
        ) == RefKind.RefReadOnly
        case BoundClrPropertyAccessExpression{Member: FieldInfo field, Type: ByRefTypeSymbol}: field
            .GetCustomAttributesData()
            .Any(
                (attribute CustomAttributeData) -> attribute
                    .AttributeType
                    .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
            )
        case BoundClrPropertyAccessExpression{Member: FieldInfo field} access: field.IsInitOnly ||
            field.IsLiteral ||
            access.IsReadOnlySubmissionGlobal ||
            IsReadOnlyValueReceiver(access.Receiver, forReceiverCall)
        default: false
    }

    internal func IsReadOnlyValueReceiver(expression BoundExpression?) bool ->
    IsReadOnlyValueReceiver(expression, forReceiverCall: false)

    private func IsReadOnlyValueReceiver(expression BoundExpression?, forReceiverCall bool) bool -> expression != nil &&
        !Binder.IsReferenceTypeForConstraint(expression.Type) &&
        IsReadOnlyStorage(expression, forReceiverCall)

    internal func IsReadOnlyValueReference(expression BoundExpression) bool -> !Binder.IsReferenceTypeForConstraint(
        expression.Type
    ) &&
        IsReadOnlyReference(expression)

    /// Splits a call's arguments into the two escape-source kinds
    /// (cref:TryGetRefReturnEscapeSources) needs, keeping them in
    /// SEPARATE lists (issue #4265) because the caller checks them with
    /// different scope semantics: [`byRefArguments`](paramref) holds
    /// the operand each `ref`/`in`/`out` parameter whose
    /// effective ref scope can contribute to a return had its address taken
    /// of (checked against its own storage
    /// scope), and [`byValueByRefLikeArguments`](paramref) holds each
    /// non-`scoped` by-value byref-like (e.g. `Span[T]`) argument
    /// unchanged (checked against its ENCAPSULATED REFERENT's scope
    /// instead — see `StatementBinder.HasFunctionLocalReferentScope`).
    /// Conservative on any shape the caller-side scope walk cannot
    /// decompose (a conditional address, a parameter/argument count
    /// mismatch, or a ref/in/out argument that was not itself wrapped in a
    /// (cref:BoundAddressOfExpression)): the unrecognized argument
    /// expression itself is returned unchanged so the recursive
    /// `HasFunctionLocalRefScope` walk's default ("unrecognized shape
    /// is function-local, i.e. unsafe") still applies, rather than silently
    /// treating an undecomposable argument as safe to escape through.
    private func SelectEscapeArguments(
        parameters ImmutableArray[ParameterSymbol],
        arguments ImmutableArray[BoundExpression],
        requireRefReturn bool,
        returnType TypeSymbol?,
        out byRefArguments ImmutableArray[BoundExpression],
        out byValueByRefLikeArguments ImmutableArray[BoundExpression],
        paramOffset int32 = 0,
        trustParameterScopedContract bool = true,
        widenUnverifiedOut bool = false
    ) {
        if arguments.IsDefaultOrEmpty {
            byRefArguments = ImmutableArray[BoundExpression].Empty
            byValueByRefLikeArguments = ImmutableArray[BoundExpression].Empty
            return
        }
        let refBuilder = ImmutableArray.CreateBuilder[BoundExpression]()
        let byValueBuilder = ImmutableArray.CreateBuilder[BoundExpression]()
        let parameterCount = if parameters.IsDefault { 0 } else { parameters.Length }
        for var i = 0; i < arguments.Length; i++ {
            let arg = arguments[i]
            let paramIndex = i + paramOffset
            if paramIndex < 0 || paramIndex >= parameterCount {
                let unpairedIsByRef = arg is BoundAddressOfExpression || arg.Type is ByRefTypeSymbol
                let unpairedOperand = if arg is BoundAddressOfExpression unpairedAddr {
                    unpairedAddr.Operand
                } else {
                    arg
                }
                if unpairedIsByRef {
                    refBuilder.Add(unpairedOperand)
                }
                let unpairedPointeeType = UnwrapByRefType(unpairedOperand.Type)
                if TypeSymbol.IsByRefLike(unpairedPointeeType) &&
                    (
                        !unpairedIsByRef ||
                            !IsDescriptorForwardingRefReturn(requireRefReturn, returnType, unpairedPointeeType)
                    ) {
                    byValueBuilder.Add(unpairedOperand)
                }
                continue
            }
            let parameter = parameters[paramIndex]
            let isByRef = parameter.RefKind != RefKind.None ||
                parameter.Type is ByRefTypeSymbol ||
                arg.Type is ByRefTypeSymbol
            let argOperand = if isByRef && arg is BoundAddressOfExpression addr { addr.Operand } else { arg }
            let argPointeeType = UnwrapByRefType(argOperand.Type)
            let isByRefLike = TypeSymbol.IsByRefLike(parameter.Type) || TypeSymbol.IsByRefLike(argPointeeType)
            if isByRef &&
                GetEffectiveParameterRefScope(
                    parameter,
                    trustParameterScopedContract,
                    widenUnverifiedOut
                ) != ParameterRefScope.FunctionLocal {
                refBuilder.Add(argOperand)
            }
            if isByRefLike &&
                CanParameterEscapeIncomingValueToCaller(parameter, trustParameterScopedContract) &&
                (!isByRef || !IsDescriptorForwardingRefReturn(requireRefReturn, returnType, argPointeeType)) {
                byValueBuilder.Add(argOperand)
            }
        }
        byRefArguments = refBuilder.ToImmutable()
        byValueByRefLikeArguments = byValueBuilder.ToImmutable()
    }

    private func UnwrapByRefType(type TypeSymbol) TypeSymbol -> if type is ByRefTypeSymbol byRef {
        byRef.PointeeType
    } else {
        type
    }

    internal func IsDescriptorForwardingRefReturn(
        requireRefReturn bool,
        returnType TypeSymbol?,
        argType TypeSymbol
    ) bool {
        if !requireRefReturn || returnType == nil {
            return false
        }
        let pointeeReturn = UnwrapByRefType(returnType)
        let pointeeArg = UnwrapByRefType(argType)
        if !TypeSymbol.IsByRefLike(pointeeReturn) {
            return false
        }
        let bareReturn = pointeeReturn.StripToBareShape()
        let bareArg = pointeeArg.StripToBareShape()
        return NativeProtocolMetadata.TypesMatch(bareReturn, bareArg) && !MayContainByRefLikeRefField(bareArg)
    }

    internal func MayContainByRefLikeRefField(type TypeSymbol) bool {
        let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if unwrapped is StructSymbol {
            // G# forbids byref fields in native structs (GS9006).
            return false
        }
        if unwrapped is MetadataTypeSymbol || unwrapped is ConstructedMetadataTypeSymbol {
            var def MetadataTypeSymbol
            var typeArgs = ImmutableArray[TypeSymbol].Empty
            var context CompilationImportContext? = nil
            if unwrapped is MetadataTypeSymbol metaDef {
                def = metaDef
                context = CompilationImportContext(metaDef.Module.Set)
            } else {
                let con = cast[ConstructedMetadataTypeSymbol](unwrapped)
                def = con.Definition
                typeArgs = con.TypeArguments
                context = MetadataTypeSymbolQueries.GetOrCreateImportContext(
                    con.OwnerImageSet ?? con.Definition.Module.Set,
                    con
                )
            }
            let set = def.Module.Set
            for field in def.Fields {
                if (field.Flags & FieldAttributes.Static) != 0 {
                    continue
                }
                let rawFieldType = if !typeArgs.IsDefaultOrEmpty {
                    MetadataTypeSubstitution.SubstituteFieldType(set, field, typeArgs, context)
                } else {
                    field.FieldType
                }
                if MetadataTypeKeys.ContainsMissing(rawFieldType) {
                    return true
                }
                let fieldType = ConversionMetadataHelpers.StripModifiers(rawFieldType)
                if fieldType is ByRefTypeSymbol byRef && TypeSymbol.IsByRefLike(byRef.PointeeType) {
                    return true
                }
            }
            return false
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clrType) {
            return true
        }
        try {
            for field in clrType.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic) {
                if field.FieldType.IsByRef && ClrTypeUtilities.IsByRefLike(field.FieldType.GetElementType()) {
                    return true
                }
            }
            return false
        } catch {
            return true
        }
    }

    internal func ImportParameters(parameters []ParameterInfo) ImmutableArray[ParameterSymbol] -> parameters
        .Select(
            (parameter ParameterInfo) -> CreateParameterSymbol(
                parameter,
                ClrNullability.GetParameterTypeSymbol(parameter).StripToBareShape(),
                "arg${parameter.Position}"
            )
        )
        .ToImmutableArray()

    private func UnwrapMetadataMethod(method MethodInfo) MethodInfo {
        var current = if method.IsGenericMethod && !method.IsGenericMethodDefinition {
            method.GetGenericMethodDefinition()
        } else {
            method
        }
        if ClrTypeUtilities.TryGetMappedOpenMethod(current, out var openMethod) {
            return openMethod
        }
        return current
    }

    private func UnwrapMetadataParameter(parameter ParameterInfo) ParameterInfo {
        if parameter.Member is MethodInfo method {
            let unwrapped = UnwrapMetadataMethod(method)
            if !object.ReferenceEquals(unwrapped, method) {
                if parameter.Position < 0 {
                    return unwrapped.ReturnParameter
                }
                let unwrappedParams = unwrapped.GetParameters()
                if parameter.Position < unwrappedParams.Length {
                    return unwrappedParams[parameter.Position]
                }
            }
        }
        return parameter
    }

    private func SafeGetCustomAttributesData(member MemberInfo?) IList[CustomAttributeData] {
        if member == nil {
            return Array.Empty[CustomAttributeData]()
        }
        let target = if member is Type type && type.IsGenericType && !type.IsGenericTypeDefinition {
            type.GetGenericTypeDefinition()
        } else if member is MethodInfo method {
            UnwrapMetadataMethod(method)
        } else {
            member
        }
        if (
            target is Type targetType &&
                (
                    ClrTypeUtilities.IsTypeBuilderInstantiation(targetType) ||
                        ClrTypeUtilities.IsUnfinishedEmitType(targetType)
                )
        ) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(target.DeclaringType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(target.DeclaringType) {
            return Array.Empty[CustomAttributeData]()
        }
        try {
            return target.GetCustomAttributesData()
        } catch (exception Exception) when exception is NotImplementedException ||
            exception is NotSupportedException ||
            exception is InvalidOperationException {
            return Array.Empty[CustomAttributeData]()
        }
    }

    internal func SafeGetCustomAttributesData(parameter ParameterInfo?) IList[CustomAttributeData] {
        if parameter == nil {
            return Array.Empty[CustomAttributeData]()
        }
        let target = UnwrapMetadataParameter(parameter)
        if ClrTypeUtilities.IsTypeBuilderInstantiation(target.Member.DeclaringType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(target.Member.DeclaringType) {
            return Array.Empty[CustomAttributeData]()
        }
        try {
            return target.GetCustomAttributesData()
        } catch (exception Exception) when exception is NotImplementedException ||
            exception is NotSupportedException ||
            exception is InvalidOperationException {
            return Array.Empty[CustomAttributeData]()
        }
    }

    private func HasUnscopedRefAttribute(attributes IEnumerable[CustomAttributeData]?) bool -> attributes?.Any(
        (attribute CustomAttributeData) -> KnownAttributes.IsUnscopedRef(attribute.AttributeType)
    ) == true

    private func HasReadOnlyParameterModifier(parameter ParameterInfo) bool {
        try {
            return parameter
                .GetRequiredCustomModifiers()
                .Any(
                    (modifier Type) -> modifier.FullName == "System.Runtime.InteropServices.InAttribute" ||
                        modifier.FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                )
        } catch {
            return false
        }
    }

    private func HasRequiresLocationParameterModifier(parameter ParameterInfo) bool {
        try {
            return parameter
                .GetOptionalCustomModifiers()
                .Any(
                    (modifier Type) -> modifier.FullName == "System.Runtime.CompilerServices.RequiresLocationAttribute"
                )
        } catch {
            return false
        }
    }
}
