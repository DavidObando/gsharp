// <copyright file="MethodBodyEmitter.Conversions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Lowering.Iterators
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Immutable
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// PR-E-11 partial of (cref:MethodBodyEmitter):
/// conversion IL emission (absorbed from PR-E-5 Option B).
/// See `MethodBodyEmitter.cs` for the root partial (fields, constructor,
/// statement/expression dispatch, and small shared helpers).
internal partial class MethodBodyEmitter {
    private func EmitConversion(conv BoundConversionExpression) {
        RejectExpressionTreeStorageMismatch(conv.Expression, conv.Type, conv.Syntax)
        if conv.Expression is BoundFunctionLiteralExpression literal &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(literal.FunctionType, out var supplied) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(conv.Type, out var required) &&
            !Conversion.KeepsFunctionSlotReferences(supplied, required) {
            throw InvalidOperationException(
                "Delegate construction from '${supplied.Name}' to '${conv.Type.Name}' requires a compatible method signature."
            )
        }
        if conv.Expression.Type == TypeSymbol.Never {
            this.EmitExpression(conv.Expression)
            return
        }

        // ADR-0122 / issues #1014, #3268, and #3285: `nil` materialises a null
        // pointer as a zero native int. Emit it directly (the source `nil`
        // would otherwise push an object `ldnull`, which is not a pointer
        // value).
        if conv.Expression.Type == TypeSymbol.Null && this.TryEmitPointerLikeDefault(conv.Type, conv.Syntax) {
            return
        }
        // Issue #5767 (ADR-0219): a conversion of a constant floating-point operand to an integer type or
        // `char` emits the folded value. `conv.i1` and the other conversion opcodes give different results
        // for a value out of range on .NET 10 and on .NET 11, so `let a = unchecked(int8(300.5))` must not
        // depend on the runtime, and must give the same value as `const`. Outside explicit `unchecked`, the
        // binder reports GS0635 for a value out of range, so only an in-range value reaches a checked conversion.
        // A nullable target is a lift of the folded literal, which the nullable arms below emit.
        if ConstantExpressionEvaluator.TryFoldFloatingConstantConversionToLiteral(conv, out var folded) {
            this.EmitExpression(folded)
            return
        }
        if Conversion.HasErasedCheckedReferenceOverlap(conv.Expression.Type, conv.Type) &&
            !Conversion
                .ClassifyCore(
                    conv.Expression.Type,
                    conv.Type,
                    allowStructuralProjection: false,
                    allowExplicitReference: false
                )
                .IsImplicit {
            this.EmitExpression(conv.Expression)
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.ResolveElementTypeToken(conv.Type.StripReferenceNullability(deep: false)))
            return
        }
        if (
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(conv.Expression.Type, conv.Type) ||
                IsRepresentationPreservingPlatformWidening(conv.Expression.Type, conv.Type)
        ) &&
            !RequiresChannelConversionEmission(conv.Expression.Type, conv.Type) {
            this.EmitExpression(conv.Expression)
            return
        }
        if NativeProtocolOperations.GetProtocol(conv.Expression.Type) != nil &&
            NativeProtocolOperations.GetProtocol(conv.Type) is {} targetProtocol {
            this.EmitExpression(conv.Expression)
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.ResolveElementTypeToken(targetProtocol))
            return
        }
        // ADR-0174 D2: the channel lattice. Same direction is identity at the
        // IL level (`Chan<T>` IS a `Channel<T>`; a foreign `ChannelReader<T>`
        // IS an `in chan[T]`). Narrowing a bidirectional handle to a
        // directional one fetches the reader/writer view.
        //
        // Both operands go through the one recognizer. Issue #3958: it looks
        // through a nullable wrapper, so an `out chan[T]?` target lands here —
        // every channel shape is a class, so the wrapper is a binder-level
        // annotation over an identical CLR representation, which is why
        // `TryClassifyChannelConversion` declines a nullable operand and leaves
        // the pair to the lifted rules. Issue #3976: it also recognizes the
        // IMPORTED spellings, so a target that came back from metadata as
        // `ChannelWriter<T>`/`ChannelReader<T>`/`Channel<T>` — which is every
        // channel in another assembly's signature — reaches the view emission
        // instead of the unsupported-conversion throw below. Testing the target
        // for `is ChannelTypeSymbol` asked which NAME the author wrote; the
        // classifier no longer asks that, and neither does this.
        if ChannelTypeSymbol.TryGetChannelShape(
            conv.Type,
            out var targetElement,
            out var targetDirection,
            out var targetConstructed
        ) &&
            ChannelTypeSymbol.TryGetChannelShape(
                conv.Expression.Type,
                out _,
                out var sourceDirection,
                out var sourceConstructed
            ) {
            this.EmitExpression(conv.Expression)
            if sourceDirection == targetDirection {
                if targetConstructed && !sourceConstructed {
                    this.il.OpCode(ILOpCode.Castclass)
                    this.il.Token(this.ResolveElementTypeToken(conv.Type))
                }
                return
            }
            let elementClr = ResolveChannelElementClrType(targetElement)
            let channelClr = typeof(System.Threading.Channels.Channel[_]).MakeGenericType(elementClr)
            let view = BclMember.Getter(
                channelClr,
                if targetDirection == ChannelDirection.In { "Reader" } else { "Writer" }
            )
            this.il.OpCode(ILOpCode.Callvirt)
            this.il.Token(this.GetChannelMethodEntityHandle(view, targetElement))
            return
        }
        // Issue #2840 / #2841: a nullable wrapper over a REFERENCE type is a
        // binder-level annotation only — it erases to the underlying type's CLR
        // representation — so the delegate-materialisation arms below classify
        // on the unwrapped views. Both a structural function type and a named
        // delegate are unconditionally reference types (each materialises as a
        // delegate instance), so `((P…) -> R)?` and `D?` share the identical
        // representation with their bare forms. Genuine `Nullable<T>` value
        // shapes are left wrapped and fall through to the value-type arms
        // further down. The null-guarded adaptation helpers already tolerate a
        // null source, so a possibly-null function value stays correct.
        let delegateSourceType = UnwrapReferenceNullable(conv.Expression.Type)
        let delegateTargetType = UnwrapReferenceNullable(conv.Type)
        // The abstract delegate bases have no Invoke signature to adapt.
        if delegateTargetType is FunctionTypeSymbol &&
            ConversionMetadataHelpers.IsSystemDelegateBaseType(delegateSourceType) {
            this.EmitExpression(conv.Expression)
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.ResolveElementTypeToken(delegateTargetType))
            return
        }
        // Issue #5536: a function value or method group keeps its delegate. The binder admits it only when
        // `Conversion.KeepsFunctionValueDelegate` holds, or for an explicit checked cast. A checked cast is
        // `castclass`, which keeps the reference or throws. A value that is already a valid target reference needs
        // no IL. A method group is bound to the target delegate by the arms below.
        if delegateSourceType is FunctionTypeSymbol && !(conv.Expression is BoundFunctionLiteralExpression) {
            let targetIsHandleBacked = MethodBodyHandleQueries.IsHandleBackedDelegateType(delegateTargetType)
            let canReuseHandleBacked = MethodBodyHandleQueries.CanReuseHandleBackedDelegate(
                delegateSourceType,
                delegateTargetType
            )
            let keepsDelegate = canReuseHandleBacked ||
                (
                    if targetIsHandleBacked {
                        MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(
                            delegateSourceType,
                            delegateTargetType
                        )
                    } else {
                        Conversion.KeepsFunctionValueDelegate(conv.Expression.Type, conv.Type)
                    }
                )
            if !keepsDelegate {
                let checkedCastValid = if targetIsHandleBacked {
                    MethodBodyHandleQueries.CanReuseHandleBackedDelegate(delegateTargetType, delegateSourceType)
                } else {
                    Conversion.HasCheckedReferenceConversion(conv.Expression.Type, conv.Type) &&
                        Conversion.ChecksFunctionValueDelegate(conv.Expression.Type, conv.Type)
                }
                if !checkedCastValid {
                    throw InvalidOperationException(
                        "Conversion from '${conv.Expression.Type.Name}' to '${conv.Type.Name}' needs a function literal."
                    )
                }
                this.EmitExpression(conv.Expression)
                this.il.OpCode(ILOpCode.Castclass)
                this.il.Token(this.ResolveElementTypeToken(delegateTargetType))
                return
            }
            if !(conv.Expression is BoundMethodGroupExpression || conv.Expression is BoundClrMethodGroupExpression) &&
                (
                    canReuseHandleBacked ||
                        Conversion.ReusesFunctionValueDelegate(delegateSourceType, delegateTargetType)
                ) {
                this.EmitExpression(conv.Expression)
                return
            }
        }
        if delegateSourceType is FunctionTypeSymbol constructedDelegateSource &&
            MethodBodyHandleQueries.IsHandleBackedDelegateType(delegateTargetType) {
            if MethodBodyHandleQueries.IsSystemDelegateBase(delegateTargetType) {
                let naturalCtor = this.ResolveFunctionDelegateCtorRef(constructedDelegateSource)
                let naturalType = this.ResolveFunctionDelegateTypeSpec(constructedDelegateSource)
                this.EmitFunctionToSymbolicDelegateConversion(
                    conv.Expression,
                    constructedDelegateSource,
                    naturalCtor,
                    naturalType
                )
            } else {
                this.EmitFunctionToSymbolicDelegateConversion(
                    conv.Expression,
                    constructedDelegateSource,
                    this.ResolveHandleBackedDelegateCtorToken(delegateTargetType),
                    this.ResolveTypeOfToken(delegateTargetType)
                )
            }
            return
        }
        if delegateSourceType is FunctionTypeSymbol constructedDelegateSource &&
            delegateTargetType is ImportedTypeSymbol constructedDelegateTarget &&
            MethodBodyHandleQueries.IsConstructedLegacyDelegate(constructedDelegateTarget) {
            let constructedDelegateClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
                constructedDelegateTarget,
                this.outer.emitCtx.References,
                "a constructed delegate has a CLR representation"
            )
            this.EmitFunctionToDelegateConversion(
                conv.Expression,
                constructedDelegateSource,
                constructedDelegateClr,
                this.outer.memberRefs.GetConstructedDelegateCtorRef(constructedDelegateTarget),
                this.outer.memberRefs.GetConstructedDelegateTypeSpec(constructedDelegateTarget)
            )
            return
        }
        if delegateSourceType is FunctionTypeSymbol namedSourceFn &&
            delegateTargetType is DelegateTypeSymbol namedTargetDelegate {
            this.EmitFunctionToNamedDelegateConversion(conv.Expression, namedSourceFn, namedTargetDelegate)
            return
        }
        if delegateTargetType is FunctionTypeSymbol delegateTargetFn &&
            MethodBodyHandleQueries.IsHandleBackedDelegateType(delegateSourceType) {
            if Conversion.ReusesFunctionValueDelegate(delegateSourceType, delegateTargetType) ||
                MethodBodyHandleQueries.CanReuseHandleBackedDelegate(delegateSourceType, delegateTargetType) {
                this.EmitExpression(conv.Expression)
                return
            }
            if !MethodBodyHandleQueries.KeepsHandleBackedFunctionValueDelegate(delegateSourceType, delegateTargetType) {
                if MethodBodyHandleQueries.CanReuseHandleBackedDelegate(delegateTargetType, delegateSourceType) {
                    this.EmitExpression(conv.Expression)
                    this.il.OpCode(ILOpCode.Castclass)
                    this.il.Token(this.ResolveElementTypeToken(delegateTargetType))
                    return
                }
                throw InvalidOperationException(
                    "Conversion from '${conv.Expression.Type.Name}' to '${conv.Type.Name}' needs a function literal."
                )
            }
            let invokeHandle = this.ResolveHandleBackedDelegateInvokeToken(delegateSourceType)
            let ctor = if this.FunctionTypeRequiresSymbolicDelegate(delegateTargetFn) {
                this.ResolveFunctionDelegateCtorRef(delegateTargetFn)
            } else {
                EntityHandle(
                    this
                        .outer
                        .memberRefs
                        .GetDelegateCtorReference(this.outer.signatures.ResolveDelegateClrType(delegateTargetFn))
                )
            }
            this.EmitNullGuardedDelegateToDelegateAdaptation(conv.Expression, invokeHandle, ctor)
            return
        }
        if delegateTargetType is FunctionTypeSymbol delegateTargetFn &&
            delegateSourceType is ImportedTypeSymbol &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(delegateSourceType, out var importedDelegateSource) &&
            ClrTypeUtilities.IsDelegateType(importedDelegateSource) {
            if Conversion.ReusesFunctionValueDelegate(delegateSourceType, delegateTargetType) {
                this.EmitExpression(conv.Expression)
                return
            }
            let invoke = importedDelegateSource.GetMethod("Invoke") ??
                throw InvalidOperationException(
                    "Delegate type '${importedDelegateSource.FullName}' has no Invoke method."
                )
            let ctor = if this.FunctionTypeRequiresSymbolicDelegate(delegateTargetFn) {
                this.ResolveFunctionDelegateCtorRef(delegateTargetFn)
            } else {
                EntityHandle(
                    this
                        .outer
                        .memberRefs
                        .GetDelegateCtorReference(this.outer.signatures.ResolveDelegateClrType(delegateTargetFn))
                )
            }
            this.EmitNullGuardedDelegateToDelegateAdaptation(
                conv.Expression,
                this.outer.memberRefs.GetMethodReference(invoke),
                ctor
            )
            return
        }
        if delegateSourceType is FunctionTypeSymbol sourceFn &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(delegateTargetType, out var targetDelegateClr) &&
            ClrTypeUtilities.IsDelegateType(targetDelegateClr) {
            this.EmitFunctionToDelegateConversion(conv.Expression, sourceFn, targetDelegateClr)
            return
        }
        if delegateSourceType is FunctionTypeSymbol &&
            delegateTargetType is FunctionTypeSymbol &&
            Conversion.ReusesFunctionValueDelegate(delegateSourceType, delegateTargetType) {
            this.EmitExpression(conv.Expression)
            return
        }
        if delegateSourceType is not FunctionTypeSymbol &&
            ConversionClassifier.HaveExactDelegateSignatures(delegateSourceType, delegateTargetType) {
            let invoke EntityHandle = if delegateSourceType is DelegateTypeSymbol declared {
                this.outer.userTokens.ResolveDelegateInvokeToken(declared)
            } else if MethodBodyHandleQueries.IsHandleBackedDelegateType(delegateSourceType) {
                this.ResolveHandleBackedDelegateInvokeToken(delegateSourceType)
            } else {
                let clr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
                    delegateSourceType,
                    this.outer.emitCtx.References,
                    "a delegate has a CLR representation"
                )
                EntityHandle(
                    this
                        .outer
                        .memberRefs
                        .GetMethodReference(
                            clr.GetMethod("Invoke") ??
                                throw InvalidOperationException("A delegate has no Invoke method.")
                        )
                )
            }
            let ctor = if delegateTargetType is FunctionTypeSymbol functionType {
                this.ResolveFunctionDelegateCtorRef(functionType)
            } else if delegateTargetType is DelegateTypeSymbol declared {
                this.outer.userTokens.ResolveDelegateCtorToken(declared)
            } else if MethodBodyHandleQueries.IsHandleBackedDelegateType(delegateTargetType) {
                this.ResolveHandleBackedDelegateCtorToken(delegateTargetType)
            } else if delegateTargetType is ImportedTypeSymbol{OpenDefinition: not nil} constructed {
                this.outer.memberRefs.GetConstructedDelegateCtorRef(constructed)
            } else {
                let clr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
                    delegateTargetType,
                    this.outer.emitCtx.References,
                    "a delegate has a CLR representation"
                )
                cast[EntityHandle](this.outer.memberRefs.GetDelegateCtorReference(clr))
            }
            this.EmitNullGuardedDelegateToDelegateAdaptation(conv.Expression, invoke, ctor)
            return
        }
        if delegateSourceType is DelegateTypeSymbol{Declaration: nil} refSource &&
            !object.ReferenceEquals(delegateSourceType, delegateTargetType) &&
            !MethodBodyHandleQueries.IsSystemDelegateBase(delegateTargetType) &&
            MethodBodyHandleQueries.IsAnyDelegateType(delegateTargetType) {
            let ctor = if delegateTargetType is DelegateTypeSymbol namedTarget {
                this.outer.userTokens.ResolveDelegateCtorToken(namedTarget)
            } else if MethodBodyHandleQueries.IsHandleBackedDelegateType(delegateTargetType) {
                this.ResolveHandleBackedDelegateCtorToken(delegateTargetType)
            } else if delegateTargetType is ImportedTypeSymbol{OpenDefinition: not nil} importedTarget {
                this.outer.memberRefs.GetConstructedDelegateCtorRef(importedTarget)
            } else {
                let targetDelegateClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
                    delegateTargetType,
                    this.outer.emitCtx.References,
                    "a delegate conversion target has a CLR type"
                )
                EntityHandle(
                    this
                        .outer
                        .memberRefs
                        .GetDelegateCtorReference(this.outer.signatures.ResolveTargetDelegateClrType(targetDelegateClr))
                )
            }
            this.EmitNullGuardedDelegateToDelegateAdaptation(
                conv.Expression,
                this.outer.userTokens.ResolveDelegateInvokeToken(refSource),
                ctor
            )
            return
        }
        this.EmitExpression(conv.Expression)
        var from = conv.Expression.Type
        var to = conv.Type
        if from == to {
            return
        }
        // ADR-0186 §1: `T!` erases to `T` at emit, and — unlike `T?` — has no
        // value-type case to lower (§2: no `int32!`), so every arm below sees
        // the conversion between the underlying types. `nil -> T!` is first
        // answered on the wrapper, because stripping it would leave
        // `nil -> string`, which the nil arm below (deliberately narrow) does
        // not admit. Before ADR-0186 §9 a platform wrapper only ever reached
        // here over an imported type, whose `ClrType` let the CLR arms below
        // cope; a G#-declared class, interface or delegate under one
        // (`Derived! -> Base!`, `Dog -> Animal!`, a lambda to `Predicate!`)
        // fell through to the unsupported-conversion throw.
        if from == TypeSymbol.Null && to.ReferenceNullability == ReferenceNullabilityKind.Platform {
            return
        }
        from = from.StripTopLevelPlatform()
        to = to.StripTopLevelPlatform()
        if from == to {
            return
        }
        // ADR-0122 / issue #1014: unmanaged pointer conversions. Pointer and
        // native-int (`nint`/`nuint`/pointer) share the CLR native-int
        // representation, so pointer<->pointer and pointer<->nint are no-ops.
        // A narrower integer source (`int32`/`uint32`/etc.) is widened to a
        // native int via `conv.i`.
        if from is PointerTypeSymbol || to is PointerTypeSymbol {
            let partner = if to is PointerTypeSymbol { from } else { to }
            if partner == TypeSymbol.NInt ||
                partner == TypeSymbol.NUInt ||
                partner is PointerTypeSymbol or
                FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol {
                return
            }
            if to is PointerTypeSymbol {
                this.il.OpCode(ILOpCode.Conv_i)
            } else if to == TypeSymbol.Int64 || to == TypeSymbol.UInt64 {
                this.il.OpCode(ILOpCode.Conv_i8)
            } else {
                this.il.OpCode(ILOpCode.Conv_i4)
            }
            return
        }
        // Phase 3.C.2 / ADR-0001: `nil` flows into a nullable reference slot;
        // the IL value is already ldnull. A reference-typed `Nullable<T>` shares
        // the CLR representation of the underlying reference type, so ldnull is
        // a valid value for it too. Since issue #4316 the binder produces no
        // `nil ->` conversion for a bare (non-`?`) target, so none reaches here.
        // Value-type `Nullable<T>` is the CLR struct `System.Nullable<T>`;
        // the binder lowers `nil → Nullable<value-type>` to a
        // BoundDefaultExpression so emission can materialise the proper
        // `ldloca; initobj; ldloc` shape from a pre-allocated slot. The
        // explicit IsValueTypeNullable guard here is defensive — if any
        // future binder path forgets to lower, fail loudly instead of
        // silently emitting an `ldnull` against a value-type slot
        // (issue #504).
        // (ADR-0186 §3's `nil -> T!` row is answered above, before the
        // platform wrapper is stripped.)
        if from == TypeSymbol.Null && to.IsStatedNullable && !NullableLifting.IsValueTypeNullable(to) {
            return
        }
        if from == TypeSymbol.Null && NullableLifting.IsValueTypeNullable(to) {
            throw InvalidOperationException(
                "Conversion 'nil' -> '${to.Name}' (a value-type Nullable) must be lowered to a " +
                    "BoundDefaultExpression by the binder so emit can allocate a temp slot for " +
                    "ldloca/initobj/ldloc. Reaching EmitConversion indicates a missing lowering path."
            )
        }
        if to.TryGetStatedNullableUnderlying(out var toUserVtUnderlying) &&
            NullableLifting.RequiresSymbolicNullableGetValue(to) &&
            HasNullableLiftStorageIdentity(from, toUserVtUnderlying) {
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(
                if toUserVtUnderlying is TypeParameterSymbol {
                    this.outer.memberRefs.GetNullableCtorMemberRefForOpenTypeParameter(to)
                } else {
                    this.outer.memberRefs.GetNullableCtorMemberRefForUserValueType(to)
                }
            )
            return
        }
        if to.TryGetStatedNullableUnderlying(out var toValueLiftUnderlying) &&
            NullableLifting.IsValueTypeNullable(to) &&
            HasNullableLiftStorageIdentity(from, toValueLiftUnderlying) {
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(this.ResolveNullableCtorToken(to))
            return
        }
        if from.TryGetStatedNullableUnderlying(out var fromRefUnderlying) &&
            to.TryGetStatedNullableUnderlying(out var toRefUnderlying) &&
            !NullableLifting.IsValueTypeNullable(from) &&
            !NullableLifting.IsValueTypeNullable(to) &&
            IsReferenceCompatible(fromRefUnderlying, toRefUnderlying) {
            return
        }
        if to.TryGetStatedNullableUnderlying(out var toNullableUnderlying) &&
            !NullableLifting.IsValueTypeNullable(to) &&
            !MethodBodyHandleQueries.IsValueType(from) &&
            (
                Conversion.ClassifyNonStructural(from, toNullableUnderlying).IsIdentity ||
                    IsReferenceCompatible(from, toNullableUnderlying)
            ) {
            return
        }
        if from.TryGetStatedNullableUnderlying(out var fromNullableUnderlying) &&
            !NullableLifting.IsValueTypeNullable(from) &&
            IsReferenceCompatible(fromNullableUnderlying, to) {
            return
        }
        // Minimal numeric / to-string conversions sufficient for current language coverage.
        if to == TypeSymbol.Int32 && from == TypeSymbol.Bool {
            // bool already lives as i4 on the stack; no-op.
            return
        }
        if to == TypeSymbol.Bool && from == TypeSymbol.Int32 {
            this.il.LoadConstantI4(0)
            this.il.OpCode(ILOpCode.Ceq)
            this.il.LoadConstantI4(0)
            this.il.OpCode(ILOpCode.Ceq)
            return
        }
        if !from.IsStatedNullable &&
            to.TryGetStatedNullableUnderlying(out var toValueWidenUnderlying) &&
            NullableLifting.IsValueTypeNullable(to) &&
            from != toValueWidenUnderlying &&
            TryEmitNumericConversion(from, toValueWidenUnderlying, conv.IsChecked) {
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(this.ResolveNullableCtorToken(to))
            return
        }
        if from.TryGetStatedNullableUnderlying(out var fromValueLiftUnderlying) &&
            NullableLifting.IsValueTypeNullable(from) &&
            to.TryGetStatedNullableUnderlying(out var toValueLift2Underlying) &&
            NullableLifting.IsValueTypeNullable(to) &&
            fromValueLiftUnderlying != toValueLift2Underlying {
            this.EmitLiftedNullableConversion(conv, from, fromValueLiftUnderlying, to, toValueLift2Underlying)
            return
        }
        if TryEmitNumericConversion(from, to, conv.IsChecked) {
            return
        }
        if TryEmitEnumConversion(from, to, conv.IsChecked) {
            return
        }
        if from is TypeParameterSymbol sourceParameter &&
            to is TypeParameterSymbol targetParameter &&
            Conversion.TypeParameterCanForwardTo(sourceParameter, targetParameter) {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.ResolveElementTypeToken(sourceParameter))
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.ResolveElementTypeToken(targetParameter))
            return
        }
        if (MetadataTypeSymbolQueries.IsObjectType(to) || IsInterfaceTargetType(to)) &&
            MethodBodyHandleQueries.IsValueType(from) {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.ResolveElementTypeToken(from))
            return
        }
        if MethodBodyHandleQueries.IsValueType(from) && MethodBodyHandleQueries.IsValueTypeOrEnumBase(to) {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.ResolveElementTypeToken(from))
            return
        }
        let genericBoxSource TypeParameterSymbol? = from as TypeParameterSymbol ??
            (
                if from.TryGetStatedNullableUnderlying(out var fromBoxUnderlying) {
                    fromBoxUnderlying as TypeParameterSymbol
                } else {
                    default(TypeParameterSymbol?)
                }
            )
        if genericBoxSource != nil && (MetadataTypeSymbolQueries.IsObjectType(to) || IsInterfaceTargetType(to)) {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.ResolveElementTypeToken(from))
            let interfaceTarget = if to.TryGetStatedNullableUnderlying(out var toInterfaceUnderlying) {
                toInterfaceUnderlying
            } else {
                to
            }
            if IsInterfaceTargetType(interfaceTarget) &&
                !Conversion.Classify(genericBoxSource, interfaceTarget).IsImplicit {
                this.il.OpCode(ILOpCode.Castclass)
                this.il.Token(this.ResolveElementTypeToken(interfaceTarget))
            }
            return
        }
        if IsExplicitUnboxingSourceType(from) &&
            (to.IsValueTypeNullable || (!to.IsStatedNullable && MethodBodyHandleQueries.IsValueType(to))) {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.ResolveElementTypeToken(to))
            return
        }
        if IsExplicitUnboxingSourceType(from) &&
            (
                to is TypeParameterSymbol ||
                    (to.TryGetStatedNullableUnderlying(out var toTpUnderlying) && toTpUnderlying is TypeParameterSymbol)
            ) {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.ResolveElementTypeToken(to))
            return
        }
        if MetadataTypeSymbolQueries.IsObjectType(from) &&
            !MetadataTypeSymbolQueries.IsObjectType(to) &&
            !(to is TypeParameterSymbol) &&
            !MethodBodyHandleQueries.IsValueType(to) {
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.ResolveElementTypeToken(to))
            return
        }
        if MetadataTypeSymbolQueries.HasFullName(from, "System.Linq.Expressions.LambdaExpression") &&
            MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(to, out var toGenericDefName) &&
            string.Equals(toGenericDefName, "System.Linq.Expressions.Expression`1", StringComparison.Ordinal) {
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.ResolveElementTypeToken(to))
            return
        }
        // Issue #2519: box a class-constrained type parameter when widening it
        // to the constraint, one of its bases, or an implemented interface.
        // For a reference-type instantiation `box !T` is a runtime no-op, while
        // giving the verifier the constrained reference shape it requires.
        //
        // Issue #3236: the same widening reaches emit through reference-
        // nullable wrappers on either side — `T? → Animal?`, `T → Animal?`
        // under `[T Animal]`. A class-base-constrained T is provably a
        // reference type, so its `T?` is a binder-level annotation over the
        // bare `!!T` slot (never `Nullable<!!T>` — that shape is value-type-
        // constrained and excluded by IsValueTypeNullable), and a nullable
        // reference target likewise erases to its underlying representation.
        // The lifted conversion therefore degenerates to the identical
        // `box !!T`: a null reference boxes to null, so nil flows through
        // unchanged, and a live reference is a runtime no-op box.
        let classConstrainedBoxSource = if from.TryGetStatedNullableUnderlying(out var fromRefLiftBox) &&
            !NullableLifting.IsValueTypeNullable(from) {
            fromRefLiftBox
        } else {
            from
        }
        let classConstrainedBoxTarget = if to.TryGetStatedNullableUnderlying(out var toRefLiftBox) &&
            !NullableLifting.IsValueTypeNullable(to) {
            toRefLiftBox
        } else {
            to
        }
        if classConstrainedBoxSource is TypeParameterSymbol classConstrainedParameter &&
            classConstrainedParameter.ClassConstraint is TypeSymbol classConstraint &&
            IsReferenceCompatible(classConstraint, classConstrainedBoxTarget) {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.ResolveElementTypeToken(classConstrainedParameter))
            return
        }
        // Phase D: class → interface upcast is a CLR reference-level
        // no-op. The receiver already implements the interface; loading
        // the reference into an interface-typed slot needs no IL.
        if IsReferenceCompatible(from, to) {
            return
        }
        // Issue #3685: an explicitly spelled covariant one-dimensional array
        // upcast (`cast[[]FileSystemInfo](dirs)`). A G# slice IS a CLR SZ-array
        // (ADR-0016) and the CLR already treats a `D[]` reference as a `B[]`
        // for any base `B` of `D`, so the widening needs no IL at all — the
        // same no-op the class → base / class → interface arm above emits. The
        // `IsReferenceCompatible` probe misses it because a slice's element
        // relationship, not the slice symbol's own CLR backing, is what widens.
        if Conversion.IsCovariantArrayUpcast(from, to) {
            return
        }
        // Issue #3421: canonical `T(value)` reference downcasts use the CLR's
        // checked-cast operation. `castclass` preserves null, returns the same
        // reference on success, and throws InvalidCastException for an
        // incompatible non-null value. Reference-nullable targets erase to
        // their underlying type. A type-parameter target uses `unbox.any`,
        // matching C#'s generic cast lowering for both reference and value
        // instantiations.
        if Conversion.HasCheckedReferenceConversion(from, to) {
            let checkedTarget = if to.TryGetStatedNullableUnderlying(out var nullableCheckedTarget) &&
                Conversion.IsReferenceLikeTarget(nullableCheckedTarget) {
                nullableCheckedTarget
            } else {
                to
            }
            this.il.OpCode(if checkedTarget is TypeParameterSymbol { ILOpCode.Unbox_any } else { ILOpCode.Castclass })
            this.il.Token(this.ResolveElementTypeToken(checkedTarget))
            return
        }
        // Issue #663: fall back to user-defined op_Implicit / op_Explicit when
        // no built-in emit path fires.
        if (
            MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(from) ||
                MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(to)
        ) &&
            MethodBodyHandleQueries.TryResolveHandleBackedConversionOperator(
                from,
                to,
                allowExplicit: true,
                this.outer.emitCtx.ImportContext,
                out var mdConvMethod,
                out var mdConvOwner
            ) {
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(this.GetMetadataTokenResolverFor(mdConvOwner).ResolveMethodToken(mdConvMethod, mdConvOwner))
            return
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out _) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toUserConvClr) &&
            ClrOperatorResolution.TryResolveConversion(
                NullableLifting.GetEffectiveClrType(from),
                toUserConvClr,
                allowExplicit: true,
                out var userConvMethod,
                out _
            ) {
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(this.outer.memberRefs.GetMethodReference(userConvMethod))
            return
        }
        // Issue #1441: `string(charArray)` materialises through `System.String(char[])`.
        if MethodBodyHandleQueries.IsStringType(to) &&
            MethodBodyHandleQueries.TryGetArrayShape(from, out var fromArrayElem, out _, out var fromArrayIsVector) &&
            fromArrayIsVector &&
            MethodBodyHandleQueries.IsCharType(fromArrayElem) {
            if (
                MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(to) ||
                    MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(from)
            ) &&
                MethodBodyHandleQueries.TryFindMetadataStringCharArrayCtor(
                    to,
                    from,
                    out var mdStringCtor,
                    out var mdStringOwner
                ) {
                this.il.OpCode(ILOpCode.Newobj)
                this.il.Token(
                    this.GetMetadataTokenResolverFor(mdStringOwner).ResolveConstructorToken(mdStringCtor, mdStringOwner)
                )
                return
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toStringClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out var fromArrayClr) {
                let stringCtor ConstructorInfo? = toStringClr.GetConstructor([]Type{fromArrayClr})
                if stringCtor != nil {
                    this.il.OpCode(ILOpCode.Newobj)
                    this.il.Token(this.outer.memberRefs.GetCtorReference(stringCtor))
                    return
                }
            }
        }
        if MethodBodyHandleQueries.AreSameRuntimeType(from, to) && Conversion.Classify(from, to).IsIdentity {
            return
        }
        // Issue #3998 (review finding 2): the explicit `cast[[M]T]([N]T)` the
        // binder now offers. #3998 made a fixed array's declared LENGTH part
        // of its type precisely because both lengths are backed by the ONE
        // CLR SZ-array `T[]` — which is also why this cast is a pure
        // reinterpretation that needs no IL at all, exactly like the identity
        // arm above. Only a SAME-COMPILATION element reaches here: with a
        // CLR-backed element both symbols carry the same `ClrType` and the
        // reference-conversion arm answers first, whereas `[3]Foo` and
        // `[4]Foo` both have a null `ClrType` while binding, so no
        // `ClrType`-keyed arm can fire. Emitting nothing keeps the value —
        // and therefore its real `.Length` — unchanged, which is what the
        // spec says the cast does.
        if from is ArrayTypeSymbol fromFixedArrayCast &&
            to is ArrayTypeSymbol toFixedArrayCast &&
            Conversion.Classify(fromFixedArrayCast.ElementType, toFixedArrayCast.ElementType).IsIdentity {
            return
        }
        // Issue #4011: `map[K, V]` at one of the interfaces its
        // `Dictionary<K, V>` backing implements, over an OPEN key or value.
        // The value on the stack already IS that interface — a
        // `Dictionary<…>` reference implements all five — so, exactly like the
        // identity and fixed-array-cast arms above, the conversion is a
        // representation-preserving upcast that needs no IL. It reaches here
        // rather than the `HasCheckedReferenceConversion` arm for the reason
        // the issue exists: with an open element the map has NO `ClrType`, so
        // every `ClrType`-keyed arm declines. The CLOSED spelling does not
        // need this arm — it compiled and IL-verified before #4011, answered
        // earlier by one of the `ClrType`-keyed arms, and emits the same
        // nothing.
        //
        // The reference-nullable wrappers are stripped first, exactly as the
        // delegate arms above strip theirs: a `map[K, V]` IS a
        // `Dictionary<K, V>` reference, so `map[K, V]?` erases to the identical
        // representation and `(map[K, V])?` at an `(IDictionary[K, V])?` slot
        // is the same no-op. The classifier's own arm declines a nullable pair
        // by design — it leaves the lifted rules their say over the underlying
        // pair, and #3843's widening then routes it back here.
        if Conversion.IsMapInterfaceReferenceUpcast(UnwrapReferenceNullable(from), UnwrapReferenceNullable(to)) {
            return
        }
        EmitDiagnosticException.Wrap(
            conv.Syntax,
            NotSupportedException("Conversion from '${from.Name}' to '${to.Name}' is not yet supported by the emitter.")
        )
    }

    private func RejectExpressionTreeStorageMismatch(value BoundExpression, target TypeSymbol, anchor SyntaxNode?) {
        if MemberLookup.HasExpressionTreeRepresentationMismatch(value.Type, target) {
            EmitDiagnosticException.ThrowDiagnostic(
                value.Syntax ?? anchor,
                DiagnosticDescriptors.CannotConvert,
                SymbolDisplay.FormatTypeWithInnerNullability(value.Type),
                SymbolDisplay.FormatTypeWithInnerNullability(target),
                string.Empty
            )
        }
    }

    // Issues #1236/#3518: emit a lifted conversion between distinct value-type
    // nullable operands. On entry the source value is already on the stack.
    private func EmitLiftedNullableConversion(
        conv BoundConversionExpression,
        fromNullable TypeSymbol,
        fromUnderlying TypeSymbol,
        toNullable TypeSymbol,
        toUnderlying TypeSymbol
    ) {
        if !this.receiverSpillSlots.TryGet(SpillSlotPurpose.LiftedConversion, conv, out var srcSlot) {
            throw InvalidOperationException("No scratch slots allocated for a lifted nullable conversion.")
        }
        let dstSlot = srcSlot + 1
        let toCtor = this.ResolveNullableCtorToken(toNullable)
        let toNullableToken = this.ResolveNullableTypeToken(toNullable)
        let getHasValue = this.ResolveNullableHasValueToken(fromNullable)
        let getValueOrDefault = this.ResolveNullableGetValueOrDefaultToken(fromNullable)
        let nullBranch = this.il.DefineLabel()
        let end = this.il.DefineLabel()
        // Spill the source Nullable<T1> and branch on HasValue.
        this.il.StoreLocal(srcSlot)
        this.il.LoadLocalAddress(srcSlot)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(getHasValue)
        this.il.Branch(ILOpCode.Brfalse, nullBranch)
        // Present: unwrap, convert the underlying value, re-wrap as Nullable<T2>.
        this.il.LoadLocalAddress(srcSlot)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(getValueOrDefault)
        if !this.TryEmitNumericConversion(fromUnderlying, toUnderlying, conv.IsChecked) {
            if (
                MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(fromUnderlying) ||
                    MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(toUnderlying)
            ) &&
                MethodBodyHandleQueries.TryResolveHandleBackedConversionOperator(
                    fromUnderlying,
                    toUnderlying,
                    allowExplicit: false,
                    this.outer.emitCtx.ImportContext,
                    out var mdConv,
                    out var mdOwner
                ) {
                this.il.OpCode(ILOpCode.Call)
                this.il.Token(this.GetMetadataTokenResolverFor(mdOwner).ResolveMethodToken(mdConv, mdOwner))
            } else {
                let fromUnderlyingClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
                    fromUnderlying,
                    this.outer.emitCtx.References,
                    "Lifted Nullable<${fromUnderlying.Name}> widening: source underlying has no CLR type."
                )
                let toUnderlyingClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
                    toUnderlying,
                    this.outer.emitCtx.References,
                    "Lifted Nullable<${toUnderlying.Name}> widening: target underlying has no CLR type."
                )
                if !ClrOperatorResolution.TryResolveConversion(
                    fromUnderlyingClr,
                    toUnderlyingClr,
                    allowExplicit: false,
                    out var conversionMethod,
                    out _
                ) {
                    throw InvalidOperationException(
                        "Lifted Nullable<${fromUnderlying.Name}> to Nullable<${toUnderlying.Name}> conversion has no underlying conversion."
                    )
                }
                this.il.OpCode(ILOpCode.Call)
                this.il.Token(this.outer.memberRefs.GetMethodReference(conversionMethod))
            }
        }
        this.il.OpCode(ILOpCode.Newobj)
        this.il.Token(toCtor)
        this.il.Branch(ILOpCode.Br, end)
        // Absent: materialise default(Nullable<T2>).
        this.il.MarkLabel(nullBranch)
        this.il.LoadLocalAddress(dstSlot)
        this.il.OpCode(ILOpCode.Initobj)
        this.il.Token(toNullableToken)
        this.il.LoadLocal(dstSlot)
        this.il.MarkLabel(end)
    }

    private func EmitErasedObjectReturnWidening(runtimeReturnClr Type, expectedType TypeSymbol?) {
        if runtimeReturnClr.FullName == "System.Object" {
            this.EmitErasedObjectReturnWidening(TypeSymbol.Object, expectedType)
        }
    }

    private func EmitErasedObjectReturnWidening(runtimeReturnType TypeSymbol, expectedType TypeSymbol?) {
        if !IsObjectStackType(runtimeReturnType) ||
            expectedType == nil ||
            expectedType == TypeSymbol.Void ||
            expectedType == TypeSymbol.Error ||
            MetadataTypeSymbolQueries.IsObjectType(expectedType) {
            return
        }
        let coreExpected = expectedType.StripTopLevelPlatform()
        if coreExpected is TypeParameterSymbol expectedTp {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.ResolveElementTypeToken(expectedTp))
            return
        }
        if TypeSymbol.ContainsTypeParameter(expectedType) {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.ResolveElementTypeToken(expectedType))
            return
        }
        if MethodBodyHandleQueries.IsValueType(expectedType) {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.ResolveElementTypeToken(expectedType))
            return
        }
        this.il.OpCode(ILOpCode.Castclass)
        this.il.Token(this.ResolveElementTypeToken(expectedType))
    }

    private func TryEmitNumericConversion(fromSym TypeSymbol?, toSym TypeSymbol?, isChecked bool = false) bool {
        if !MethodBodyHandleQueries.TryGetNumericSpecialType(fromSym, out var from) ||
            !MethodBodyHandleQueries.TryGetNumericSpecialType(toSym, out var to) {
            return false
        }
        if to == SpecialType.Decimal || from == SpecialType.Decimal {
            return MethodBodyHandleQueries.TryGetHostNumericType(from, out var fromHost) &&
                MethodBodyHandleQueries.TryGetHostNumericType(to, out var toHost) &&
                TryEmitDecimalConversion(fromHost, toHost, isChecked)
        }
        if MethodBodyHandleQueries.IsUnsignedSpecialType(from) &&
            (to == SpecialType.Single || to == SpecialType.Double) {
            this.il.OpCode(ILOpCode.Conv_r_un)
            if to == SpecialType.Single {
                this.il.OpCode(ILOpCode.Conv_r4)
            }
            return true
        }
        if isChecked {
            return TryEmitCheckedNumericConversion(from, to)
        }
        var op ILOpCode? = nil
        if to == SpecialType.SByte {
            op = ILOpCode.Conv_i1
        } else if to == SpecialType.Byte {
            op = ILOpCode.Conv_u1
        } else if to == SpecialType.Int16 {
            op = ILOpCode.Conv_i2
        } else if to == SpecialType.UInt16 || to == SpecialType.Char {
            op = ILOpCode.Conv_u2
        } else if to == SpecialType.Int32 {
            if MethodBodyHandleQueries.Is32BitOrSmallerSpecialType(from) {
                return true
            }
            op = ILOpCode.Conv_i4
        } else if to == SpecialType.UInt32 {
            if MethodBodyHandleQueries.Is32BitOrSmallerSpecialType(from) {
                return true
            }
            op = ILOpCode.Conv_u4
        } else if to == SpecialType.Int64 ||
            to == SpecialType.UInt64 ||
            to == SpecialType.IntPtr ||
            to == SpecialType.UIntPtr {
            let fromFloat = from == SpecialType.Single || from == SpecialType.Double
            let useUnsigned = if fromFloat {
                to == SpecialType.UInt64 || to == SpecialType.UIntPtr
            } else {
                MethodBodyHandleQueries.IsUnsignedSpecialType(from)
            }
            if to == SpecialType.Int64 || to == SpecialType.UInt64 {
                op = if useUnsigned { ILOpCode.Conv_u8 } else { ILOpCode.Conv_i8 }
            } else {
                op = if useUnsigned { ILOpCode.Conv_u } else { ILOpCode.Conv_i }
            }
        } else if to == SpecialType.Single {
            op = ILOpCode.Conv_r4
        } else if to == SpecialType.Double {
            op = ILOpCode.Conv_r8
        }
        if op == nil {
            return false
        }
        this.il.OpCode(op)
        return true
    }

    // Issue #3755 listed the `typeof(decimal)` probes below as residual
    // host-`typeof` sites. Left as they are, deliberately: `from` and `to`
    // cannot be MetadataLoadContext types here. `TypeSymbol.FromClrType` maps
    // every numeric CLR type onto a built-in symbol BY FULL NAME precisely so
    // MLC primitives normalise (see its `case "System.Decimal": return Decimal`
    // switch), and `IsNumericClrType` — which the sole caller gates on — admits
    // nothing else. So `GetMethod(name, new[] { from })`, which could never
    // match across contexts, is only ever asked a host-to-host question, and
    // the emitted MemberRef's parent is projected by
    // `ImportedMemberRefFactory.GetTypeReference` regardless: compiling a
    // decimal conversion against NETStandard.Library.Ref 2.1.0 emits
    // `System.Decimal -> netstandard`. `System.Decimal` and its operators are
    // also present in every target framework, so there is no #3730-shaped
    // absence to guard. Recorded so a future sweep does not re-derive it.
    private func TryEmitDecimalConversion(from Type, to Type, isChecked bool) bool {
        // To decimal: every numeric source has either an `op_Implicit`
        // (integrals, char) or an `op_Explicit` (float, double).
        if to.IsSameAs(typeof(decimal)) {
            let carrier = if from.IsSameAs(typeof(nint)) {
                typeof(int64)
            } else if from.IsSameAs(typeof(nuint)) {
                typeof(uint64)
            } else {
                from
            }
            let op MethodInfo? = typeof(decimal).GetMethod("op_Implicit", []Type{carrier}) ??
                typeof(decimal).GetMethod("op_Explicit", []Type{carrier})
            if op == nil {
                return false
            }
            if from.IsSameAs(typeof(nint)) {
                this.il.OpCode(ILOpCode.Conv_i8)
            } else if from.IsSameAs(typeof(nuint)) {
                this.il.OpCode(ILOpCode.Conv_u8)
            }
            this.il.Call(this.outer.memberRefs.GetMethodEntityHandle(op))
            return true
        }
        // From decimal: every numeric target but the native integers has an
        // `op_Explicit`. As C# does, reach those through the 64-bit operator
        // of the same signedness, then narrow the result.
        if from.IsSameAs(typeof(decimal)) {
            let carrier = if to.IsSameAs(typeof(nint)) {
                typeof(int64)
            } else if to.IsSameAs(typeof(nuint)) {
                typeof(uint64)
            } else {
                to
            }
            // `System.Decimal` declares many `op_Explicit(decimal)`
            // overloads that differ ONLY by return type (decimal -> byte,
            // sbyte, short, ushort, int, uint, long, ulong, float, double,
            // char). `Type.GetMethod(name, Type[])` matches by parameter
            // signature alone and would throw `AmbiguousMatchException`, so
            // we must disambiguate by BOTH parameter and return type by
            // iterating the operator overloads ourselves.
            var op MethodInfo? = nil
            for m in typeof(decimal).GetMethods() {
                if m.Name == "op_Explicit" &&
                    m.ReturnType.IsSameAs(carrier) &&
                    m.GetParameters().Length == 1 &&
                    m.GetParameters()[0].ParameterType.IsSameAs(typeof(decimal)) {
                    op = m
                    break
                }
            }
            if op == nil {
                return false
            }
            this.il.Call(this.outer.memberRefs.GetMethodEntityHandle(op))
            if to.IsSameAs(typeof(nint)) {
                this.il.OpCode(if isChecked { ILOpCode.Conv_ovf_i } else { ILOpCode.Conv_i })
            } else if to.IsSameAs(typeof(nuint)) {
                this.il.OpCode(if isChecked { ILOpCode.Conv_ovf_u_un } else { ILOpCode.Conv_u })
            }
            return true
        }
        return false
    }

    // Issue #421 P2-5: emit a checked numeric narrowing using the
    // overflow-trapping `conv.ovf.*` opcodes. The `_un` variants are
    // selected when the *source* representation is unsigned (the
    // overflow check then treats the input as unsigned and the output
    // as the target's signedness).
    //
    // Floats have no `conv.ovf.r4 / r8`; checked float widening / float
    // → float narrowing is identical to the unchecked form, so we fall
    // back to `conv.r4 / conv.r8` for those targets. Source-is-float
    // narrowings to an integral still get `conv.ovf.*` so a NaN or
    // out-of-range float traps as overflow per ECMA-335.
    private func TryEmitCheckedNumericConversion(from SpecialType, to SpecialType) bool {
        let sourceUnsigned = MethodBodyHandleQueries.IsUnsignedSpecialType(from)
        var op ILOpCode? = nil
        if to == SpecialType.SByte {
            op = if sourceUnsigned { ILOpCode.Conv_ovf_i1_un } else { ILOpCode.Conv_ovf_i1 }
        } else if to == SpecialType.Byte {
            op = if sourceUnsigned { ILOpCode.Conv_ovf_u1_un } else { ILOpCode.Conv_ovf_u1 }
        } else if to == SpecialType.Int16 {
            op = if sourceUnsigned { ILOpCode.Conv_ovf_i2_un } else { ILOpCode.Conv_ovf_i2 }
        } else if to == SpecialType.UInt16 || to == SpecialType.Char {
            op = if sourceUnsigned { ILOpCode.Conv_ovf_u2_un } else { ILOpCode.Conv_ovf_u2 }
        } else if to == SpecialType.Int32 {
            if from == SpecialType.Int32 {
                return true
            }
            op = if sourceUnsigned { ILOpCode.Conv_ovf_i4_un } else { ILOpCode.Conv_ovf_i4 }
        } else if to == SpecialType.UInt32 {
            if from == SpecialType.UInt32 {
                return true
            }
            op = if sourceUnsigned { ILOpCode.Conv_ovf_u4_un } else { ILOpCode.Conv_ovf_u4 }
        } else if to == SpecialType.Int64 {
            if from == SpecialType.Int64 {
                return true
            }
            if sourceUnsigned {
                op = ILOpCode.Conv_ovf_i8_un
            } else if from == SpecialType.Single || from == SpecialType.Double {
                op = ILOpCode.Conv_ovf_i8
            } else {
                op = ILOpCode.Conv_i8
            }
        } else if to == SpecialType.UInt64 {
            if from == SpecialType.UInt64 {
                return true
            }
            op = if sourceUnsigned { ILOpCode.Conv_ovf_u8_un } else { ILOpCode.Conv_ovf_u8 }
        } else if to == SpecialType.IntPtr {
            op = if sourceUnsigned { ILOpCode.Conv_ovf_i_un } else { ILOpCode.Conv_ovf_i }
        } else if to == SpecialType.UIntPtr {
            op = if sourceUnsigned { ILOpCode.Conv_ovf_u_un } else { ILOpCode.Conv_ovf_u }
        } else if to == SpecialType.Single {
            op = ILOpCode.Conv_r4
        } else if to == SpecialType.Double {
            op = ILOpCode.Conv_r8
        }
        if op == nil {
            return false
        }
        this.il.OpCode(op)
        return true
    }

    private func TryEmitEnumConversion(from TypeSymbol, to TypeSymbol, isChecked bool) bool {
        let fromUnderlying TypeSymbol? = GetEnumUnderlyingTypeSymbol(from)
        let toUnderlying TypeSymbol? = GetEnumUnderlyingTypeSymbol(to)
        if fromUnderlying == nil && toUnderlying == nil {
            return false
        }
        let effectiveFrom = fromUnderlying ?? from
        let effectiveTo = toUnderlying ?? to
        if MethodBodyHandleQueries.TryGetNumericSpecialType(effectiveFrom, out var fromNum) &&
            MethodBodyHandleQueries.TryGetNumericSpecialType(effectiveTo, out var toNum) &&
            fromNum == toNum {
            return true
        }
        return TryEmitNumericConversion(effectiveFrom, effectiveTo, isChecked)
    }

    private func EmitDefault(node BoundDefaultExpression) {
        let type = node.Type
        if this.TryEmitPointerLikeDefault(type, node.Syntax) {
            return
        }
        let coreType = type.StripTopLevelPlatform()
        let typeParamLike = coreType is TypeParameterSymbol ||
            (coreType is ImportedTypeSymbol erasedGen && erasedGen.HasTypeParameterArgument) ||
            (coreType is ConstructedMetadataTypeSymbol mdGen && TypeSymbol.ContainsTypeParameter(mdGen)) ||
            (coreType.TryGetStatedNullableUnderlying(out var nullableTp) && nullableTp is TypeParameterSymbol)
        // Reference types: ldnull
        if !typeParamLike && !MethodBodyHandleQueries.IsValueType(coreType) {
            this.il.OpCode(ILOpCode.Ldnull)
            return
        }
        // Primitive value types: push zero constant
        if type == TypeSymbol.Int32 || type == TypeSymbol.Bool {
            this.il.LoadConstantI4(0)
            return
        }
        if !this.defaultExpressionSlots.TryGetValue(node, out var slot) {
            throw InvalidOperationException(
                "No slot populated for ${node.Kind} of value type '${type.Name}' — " +
                    "walker pre-pass missed this child? " +
                    "Check DefaultExpressionCollector and its ancestor walker."
            )
        }
        this.il.LoadLocalAddress(slot)
        this.il.OpCode(ILOpCode.Initobj)
        this.il.Token(this.ResolveElementTypeToken(type))
        this.il.LoadLocal(slot)
    }

    private func TryEmitPointerLikeDefault(type TypeSymbol, anchor SyntaxNode? = nil) bool {
        if type is ByRefTypeSymbol byRef {
            if !PinningShapes.TryGetUnsafeNullRef(
                this.outer.emitCtx.References,
                this.outer.emitCtx.ConsumerAssemblyName,
                out var openNullRef
            ) {
                EmitDiagnosticException.ThrowTargetFrameworkMemberUnavailable(
                    anchor,
                    PinningShapes.UnsafeNullRefSignature
                )
            }
            this.EmitUnsafeGenericHelperCall(openNullRef!!, "NullRef", byRef.PointeeType)
            return true
        }
        if !(type is PointerTypeSymbol) &&
            !(type is FunctionPointerTypeSymbol) &&
            !(type is MetadataFunctionPointerTypeSymbol) {
            return false
        }
        this.il.LoadConstantI4(0)
        this.il.OpCode(ILOpCode.Conv_i)
        return true
    }

    /// Issue #988: emits the construction of a type parameter `T` that carries a
    /// `new()` constraint — the G# spelling `T()`. Lowered to a reified
    /// `call !!0 [System.Runtime]System.Activator::CreateInstance<!!T>()`
    /// (ADR-0087). `Activator.CreateInstance<T>()` is the standard C#
    /// `new()`-constraint lowering and yields a real instance for both reference
    /// types with a public parameterless ctor and value types.
    private func EmitTypeParameterConstruction(node BoundTypeParameterConstructionExpression) {
        var openCreateInstance MethodInfo? = nil
        for method in typeof(Activator).GetMethods(BindingFlags.Public | BindingFlags.Static) {
            if method.Name == "CreateInstance" &&
                method.IsGenericMethodDefinition &&
                method.GetGenericArguments().Length == 1 &&
                method.GetParameters().Length == 0 {
                openCreateInstance = method
                break
            }
        }
        openCreateInstance = Invariant.Required(
            openCreateInstance,
            "Activator.CreateInstance<T>() is available",
            expression: "openCreateInstance"
        )
        // Close the open definition with a placeholder; GetMethodEntityHandle
        // re-encodes the real type argument (the in-scope type parameter, a
        // VAR/MVAR) into the MethodSpec via the symbolic-argument path.
        let closed = openCreateInstance.MakeGenericMethod(typeof(object))
        let symbolicTypeArguments = ImmutableArray.Create[TypeSymbol?](node.TypeParameter)
        let handle = this.outer.memberRefs.GetMethodEntityHandle(closed, typeArgSymbols: symbolicTypeArguments)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(handle)
    }

    private func EmitClrConversionCall(conv BoundClrConversionCallExpression) {
        if conv.IsLifted &&
            ConversionMetadataHelpers.TryGetValueNullableUnderlying(conv.Source.Type, out var liftedSourceUnderlying) &&
            conv.Type.TryGetStatedNullableUnderlying(out var liftedTargetUnderlying) {
            let sourceNullable = if conv.Source.Type.IsStatedNullable {
                conv.Source.Type
            } else {
                NullableLifting.WrapValueTypeNullable(liftedSourceUnderlying)
            }
            this.EmitLiftedNullableClrConversion(conv, sourceNullable, conv.Type, liftedTargetUnderlying)
            return
        }
        // Stream E emit parity: user-defined op_Implicit / op_Explicit is a
        // public-static method taking one arg, returning the target type.
        let method = Invariant.Required(
            conv.Method,
            "a non-lifted imported conversion carries a CLR method",
            expression: "conv.Method"
        )
        this.EmitExpression(conv.Source)
        this.EmitCallResolvedConversion(conv)
        if !TryGetSymbolicConversionReturnType(conv, out _) {
            this.EmitErasedObjectReturnWidening(method.ReturnType, conv.Type)
        }
        // Issue #663: when the operator returns a non-nullable value type T but the
        // target type is Nullable<T> (e.g. op_Explicit(JsonNode) → int, target int32?),
        // lift the result into Nullable<T> via newobj.
        if conv.Type.IsValueTypeNullable && !ReturnsValueTypeNullable(conv) {
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(this.GetNullableResultConstructor(conv.Type))
        }
    }

    private func EmitLiftedNullableClrConversion(
        conv BoundClrConversionCallExpression,
        sourceNullable TypeSymbol,
        targetNullable TypeSymbol,
        targetUnderlying TypeSymbol
    ) {
        if !this.receiverSpillSlots.TryGet(SpillSlotPurpose.LiftedConversion, conv, out var sourceSlot) {
            throw InvalidOperationException("No scratch slots allocated for a lifted nullable CLR conversion.")
        }
        let resultSlot = sourceSlot + 1
        let nullBranch = this.il.DefineLabel()
        let end = this.il.DefineLabel()
        this.EmitExpression(conv.Source)
        this.il.StoreLocal(sourceSlot)
        this.il.LoadLocalAddress(sourceSlot)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(this.GetNullableHasValueRef(sourceNullable))
        this.il.Branch(ILOpCode.Brfalse, nullBranch)
        this.EmitUnwrappedNullableValue(sourceSlot, sourceNullable)
        this.EmitCallResolvedConversion(conv)
        if targetNullable.IsValueTypeNullable && !ReturnsValueTypeNullable(conv) {
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(this.GetNullableResultConstructor(targetNullable))
        }
        this.il.Branch(ILOpCode.Br, end)
        this.il.MarkLabel(nullBranch)
        if targetNullable.IsValueTypeNullable || targetUnderlying is TypeParameterSymbol {
            // A class-constrained type parameter still needs a typed default
            // at the join, just as in EmitDefault (#814).
            this.il.LoadLocalAddress(resultSlot)
            this.il.OpCode(ILOpCode.Initobj)
            this.il.Token(this.ResolveElementTypeToken(targetNullable))
            this.il.LoadLocal(resultSlot)
        } else {
            this.il.OpCode(ILOpCode.Ldnull)
        }
        this.il.MarkLabel(end)
    }

    private func EmitCallResolvedConversion(conversion BoundClrConversionCallExpression) {
        if conversion.Function != nil {
            this.EmitCallResolvedUserFunction(conversion.Function, conversion.FunctionOwnerType)
            return
        }
        let conversionMethod = Invariant.Required(
            conversion.Method,
            "an imported conversion carries a CLR method",
            expression: "conversion.Method"
        )
        // Issue #3932: as in EmitClrConversionCall — a symbolically resolved
        // operator arrives as the OPEN method and must be parented at the
        // constructed TypeSpec rather than at the open definition.
        this.il.OpCode(ILOpCode.Call)
        let nativeOwner = if conversion.Type.TryGetStatedNullableUnderlying(out var nullableNativeOwner) {
            nullableNativeOwner
        } else {
            conversion.Type
        }
        let symbolicOwner = SymbolicConversionOwner(
            conversionMethod,
            UnwrapNullable(conversion.Source.Type),
            UnwrapNullable(conversion.Type)
        )
        this.il.Token(
            if NativeSliceTypes.IsDefinition(conversionMethod.DeclaringType, out _) &&
                NativeSliceTypes.TryGetElement(nativeOwner, out _, out _) {
                this.outer.memberRefs.GetMethodEntityHandle(conversionMethod, nativeOwner)
            } else {
                (
                    if conversionMethod.DeclaringType is {IsGenericTypeDefinition: true} ||
                        ConversionClassifier.NeedsSymbolicConversion(symbolicOwner) {
                        this
                            .outer
                            .memberRefs
                            .GetMethodEntityHandle(
                                conversionMethod,
                                default(ImmutableArray[TypeSymbol?]),
                                symbolicOwner
                            )
                    } else {
                        this.outer.memberRefs.GetMethodReference(conversionMethod)
                    }
                )
            }
        )
    }

    private func EmitZeroInit(slot int32, gsharpType TypeSymbol, clrType Type) {
        this.il.LoadLocalAddress(slot)
        this.il.OpCode(ILOpCode.Initobj)
        let initType = if ChannelElementNeedsSymbolicType(gsharpType) {
            gsharpType
        } else {
            TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.EmitShape)
        }
        this.il.Token(this.ResolveElementTypeToken(initType))
    }

    shared {
        private func HasNullableLiftStorageIdentity(from TypeSymbol, to TypeSymbol) bool -> Conversion
            .ClassifyNonStructural(from, to)
            .IsIdentity ||
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from, to) ||
            IsRepresentationPreservingPlatformWidening(from, to)

        // Metadata-only widening must not remove a runtime nil check or change Nullable<V> or boxing storage.
        private func IsRepresentationPreservingPlatformWidening(from TypeSymbol, to TypeSymbol) bool -> !(
            from.ReferenceNullability == ReferenceNullabilityKind.Platform &&
                to.ReferenceNullability == ReferenceNullabilityKind.NotNull
        ) &&
            MethodBodyHandleQueries.IsValueType(from.StripReferenceNullability(deep: false)) ==
        MethodBodyHandleQueries.IsValueType(to.StripReferenceNullability(deep: false)) &&
            from.IsValueTypeNullable == to.IsValueTypeNullable &&
            Conversion.TryRelatePlatformContainer(from, to, out var isImplicit, out _) &&
            isImplicit

        /// ADR-0174 D2: `chan[T]` to `in`/`out chan[T]` is a real
        /// conversion — `get_Reader` / `get_Writer` — even when the two
        /// sides look runtime-equivalent, which they do whenever the element is an
        /// open type parameter. Without this the view call is dropped and a generic
        /// function taking `in chan[T]` is handed a `Channel[T]`.
        /// @param from The source type.
        /// @param to The target type.
        /// @returns `true` when the channel conversion needs emitted IL.
        private func RequiresChannelConversionEmission(
            from TypeSymbol?,
            to TypeSymbol?
        ) bool -> ChannelTypeSymbol.TryGetChannelShape(from, out _, out var fromDirection, out var fromConstructed) &&
            ChannelTypeSymbol.TryGetChannelShape(to, out _, out var toDirection, out var toConstructed) &&
            (fromDirection != toDirection || (toConstructed && !fromConstructed))

        /// Issue #2840 / #2841: strips reference-nullable wrappers so the
        /// delegate-materialisation arms of (cref:EmitConversion) see the
        /// bare function / delegate shape. (The channel arm above needs no help:
        /// (cref:ChannelTypeSymbol.TryGetChannelShape) looks through both
        /// wrapper kinds itself.) A (cref:NullableTypeSymbol) over a
        /// reference type is a binder-level annotation that erases to the
        /// underlying type's CLR representation, so a `D?` or
        /// `((P…) -> R)?` slot
        /// materialises byte-identically to its bare form. Genuine
        /// `Nullable<T>` value shapes are left wrapped so they keep
        /// reaching the value-type arms.
        /// @param type The declared source or target type of the conversion.
        /// @returns The unwrapped type, or [`type`](paramref) when no reference-nullable wrapper applies.
        private func UnwrapReferenceNullable(type TypeSymbol) TypeSymbol -> type.StripTopLevelReferenceNullability()

        // Issue #4350 / ADR-0209: an open imported conversion operator is parented at the
        // symbolic TypeSpec of whichever side declares it — the target for
        // `Memory`1::op_Implicit(!0[])` (#3932), the source for
        // `Span`1::op_Implicit(Span<!0>) : ReadOnlySpan<!0>` or `Box[LocalPayload] -> int32`.
        private func SymbolicConversionOwner(method MethodInfo, source TypeSymbol, target TypeSymbol) TypeSymbol {
            let source = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(UnwrapNullable(source)) ??
                UnwrapNullable(source)
            let target = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(UnwrapNullable(target)) ??
                UnwrapNullable(target)
            let declaring = if method.DeclaringType is {IsGenericType: true} genericDeclaring {
                genericDeclaring.GetGenericTypeDefinition()
            } else {
                method.DeclaringType
            }
            let sourceMatches = MatchesOpenDeclaringType(source, declaring, out var sourceOpenArgs)
            let targetMatches = MatchesOpenDeclaringType(target, declaring, out _)
            if sourceMatches && !targetMatches {
                return source
            }
            if !sourceMatches {
                return target
            }
            if method.DeclaringType is {IsGenericType: true, IsGenericTypeDefinition: false} closedDeclaring {
                if MethodBodyHandleQueries.MatchesReflectionType(source, closedDeclaring) &&
                    !MethodBodyHandleQueries.MatchesReflectionType(target, closedDeclaring) {
                    return source
                }
                if MethodBodyHandleQueries.MatchesReflectionType(target, closedDeclaring) &&
                    !MethodBodyHandleQueries.MatchesReflectionType(source, closedDeclaring) {
                    return target
                }
            }
            return if declaring != nil &&
                SymbolicOperatorMatchesOwner(method, declaring, sourceOpenArgs, source, target) {
                source
            } else {
                target
            }
        }

        private func MatchesOpenDeclaringType(
            candidate TypeSymbol,
            declaring Type?,
            out ownerTypeArguments ImmutableArray[TypeSymbol]
        ) bool {
            ownerTypeArguments = ImmutableArray[TypeSymbol].Empty
            if declaring == nil {
                return false
            }
            if candidate is ImportedTypeSymbol{OpenDefinition: {} sourceOpen} imported &&
                ClrTypeUtilities.AreSame(sourceOpen, declaring) {
                ownerTypeArguments = imported.TypeArguments
                return true
            }
            if candidate is ConstructedMetadataTypeSymbol constructed &&
                ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(constructed.Definition, declaring) {
                ownerTypeArguments = constructed.TypeArguments
                return true
            }
            return false
        }

        private func SymbolicOperatorMatchesOwner(
            method MethodInfo,
            openDefinition Type,
            ownerTypeArguments ImmutableArray[TypeSymbol],
            source TypeSymbol,
            target TypeSymbol
        ) bool {
            if ownerTypeArguments.IsDefaultOrEmpty {
                return false
            }
            if ImportedMemberRefFactory.ResolveMethodOnOpenDefinition(openDefinition, method) is not{} openMethod {
                return false
            }
            let parameters = openMethod.GetParameters()
            if parameters.Length != 1 {
                return false
            }
            let mappedParameter = UnwrapNullable(
                MemberLookup
                    .GetClrOpenParameterPointeeTypeSymbol(parameters[0], openDefinition, ownerTypeArguments)
                    .StripToBareShape()
            )
            let mappedReturn = UnwrapNullable(
                MemberLookup
                    .GetClrOpenMethodReturnTypeSymbol(openMethod, openDefinition, ownerTypeArguments)
                    .StripToBareShape()
            )
            return ConversionClassifier.IsSameSymbolicType(mappedParameter, source) &&
                ConversionClassifier.IsSameSymbolicType(mappedReturn, target)
        }

        private func UnwrapNullable(type TypeSymbol) TypeSymbol -> type
            .UnwrapAnyNullabilityAndAnnotation()
            .StripReferenceNullability(deep: false)

        internal func HasMatchingSymbolicConversionOwner(method MethodInfo, source TypeSymbol, target TypeSymbol) bool {
            if method.DeclaringType is not{IsGenericType: true} genericDeclaring {
                return true
            }
            let unwrappedSource = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(UnwrapNullable(source)) ??
                UnwrapNullable(source)
            let unwrappedTarget = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(UnwrapNullable(target)) ??
                UnwrapNullable(target)
            let declaring = if genericDeclaring.IsGenericTypeDefinition {
                genericDeclaring
            } else {
                genericDeclaring.GetGenericTypeDefinition()
            }
            let sourceNeedsSymbolic = MatchesOpenDeclaringType(unwrappedSource, declaring, out var sourceArgs) &&
                ConversionClassifier.NeedsSymbolicConversion(unwrappedSource)
            let targetNeedsSymbolic = MatchesOpenDeclaringType(unwrappedTarget, declaring, out var targetArgs) &&
                ConversionClassifier.NeedsSymbolicConversion(unwrappedTarget)
            if !sourceNeedsSymbolic && !targetNeedsSymbolic {
                return true
            }
            if sourceNeedsSymbolic &&
                SymbolicOperatorMatchesOwner(method, declaring, sourceArgs, unwrappedSource, unwrappedTarget) {
                return true
            }
            return targetNeedsSymbolic &&
                SymbolicOperatorMatchesOwner(method, declaring, targetArgs, unwrappedSource, unwrappedTarget)
        }

        private func TryGetSymbolicConversionReturnType(
            conversion BoundClrConversionCallExpression,
            @NotNullWhen(true) out returnType TypeSymbol?
        ) bool {
            returnType = nil
            if conversion.Method is not{} method {
                return false
            }
            let owner = SymbolicConversionOwner(method, conversion.Source.Type, conversion.Type)
            let declaring = if method.DeclaringType is {IsGenericType: true} genericDeclaring {
                genericDeclaring.GetGenericTypeDefinition()
            } else {
                method.DeclaringType
            }
            if declaring == nil ||
                !MatchesOpenDeclaringType(owner, declaring, out var ownerTypeArguments) ||
                ownerTypeArguments.IsDefaultOrEmpty ||
                (
                    method.DeclaringType is not{IsGenericTypeDefinition: true} &&
                        !ConversionClassifier.NeedsSymbolicConversion(owner)
                ) {
                return false
            }
            if ImportedMemberRefFactory.ResolveMethodOnOpenDefinition(declaring, method) is not{} openMethod {
                return false
            }
            returnType = MemberLookup.GetClrOpenMethodReturnTypeSymbol(openMethod, declaring, ownerTypeArguments)
            return true
        }

        internal func ReturnsValueTypeNullable(conversion BoundClrConversionCallExpression) bool {
            if conversion.Function is {} conversionFunction {
                let resultType = conversion.FunctionOwnerType?.SubstituteMemberType(conversionFunction.Type) ??
                    conversionFunction.Type
                return resultType.IsValueTypeNullable
            }
            if TryGetSymbolicConversionReturnType(conversion, out var symbolicReturn) {
                return ConversionMetadataHelpers.IsValueTypeNullable(
                    symbolicReturn.StripReferenceNullability(deep: false)
                )
            }
            return conversion.Method != nil && NullableLifting.IsValueTypeNullableClr(conversion.Method.ReturnType)
        }
    }
}
