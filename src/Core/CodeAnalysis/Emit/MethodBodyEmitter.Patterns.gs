// <copyright file="MethodBodyEmitter.Patterns.cs" company="GSharp">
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
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Globalization
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// PR-E-11 partial of (cref:MethodBodyEmitter):
/// pattern-matching emission (BoundPattern, EmitPatternSwitchStatement, EmitSwitchExpression).
/// See `MethodBodyEmitter.cs` for the root partial (fields, constructor,
/// statement/expression dispatch, and small shared helpers).
internal partial class MethodBodyEmitter {
    // Phase B: emit IL for a BoundPatternSwitchStatement.
    //
    // Lowering shape (mirrors the interpreter's EvaluatePatternSwitchStatement):
    //   * evaluate the discriminant once into the pre-allocated temp slot;
    //   * for each non-default arm: emit pattern match — failure branches
    //     to the next-arm label, success falls through into arm body and
    //     ends with a branch to the end label;
    //   * if a default arm is present, emit its body last;
    //   * mark the end label.
    //
    // Pattern matching is delegated to EmitPattern which threads a
    // "loadValue" delegate so nested patterns (property fields, list
    // elements) compose without intermediate locals.
    private func EmitPatternSwitchStatement(node BoundPatternSwitchStatement) {
        let discriminantSlot = this.patternSwitchSlots[node]
        this.EmitExpression(node.Discriminant)
        this.il.StoreLocal(discriminantSlot)
        // Issue #2283: all-terminal switches still emit their uniform dead
        // branches/end label. EmitMethodBody must append a real ret at that
        // label so no branch targets the exact end of the method body.
        let endLabel = this.il.DefineLabel()
        var defaultArm BoundPatternSwitchArm? = nil
        for arm in node.Arms {
            if arm.IsDefault {
                defaultArm = arm
                continue
            }
            let nextArm = this.il.DefineLabel()
            this.EmitPattern(
                arm.Pattern!!,
                loadValue: () -> this.il.LoadLocal(discriminantSlot),
                valueType: node.Discriminant.Type,
                failLabel: nextArm
            )
            var guardNever = false
            if arm.Guard is {} armGuard {
                guardNever = armGuard.Type == TypeSymbol.Never
                this.EmitExpression(armGuard)
                if !guardNever {
                    this.il.Branch(ILOpCode.Brfalse, nextArm)
                }
            }
            if !guardNever || SlotPlanner.ContainsLabel(arm.Body) {
                this.EmitStatement(arm.Body)
                this.il.Branch(ILOpCode.Br, endLabel)
            }
            this.il.MarkLabel(nextArm)
        }
        if defaultArm != nil {
            this.EmitStatement(defaultArm.Body)
        }
        this.il.MarkLabel(endLabel)
    }

    // Phase C: switch-expression emit. Mirrors the pattern-switch
    // statement shape, but each arm body is a single result expression
    // that is stored into a pre-allocated result temp before branching
    // to the end label. The result temp is loaded once at the end to
    // produce the expression's value.
    private func EmitSwitchExpression(node BoundSwitchExpression) {
        let (resultSlot, discrSlot) = this.switchExpressionSlots[node]
        // Issue #4966 (ADR-0202): a void switch (or one whose every arm exits)
        // has no value to carry, so it has no result slot; see SlotPlanner.
        let hasResult = SlotPlanner.SwitchExpressionHasResult(node)
        this.EmitExpression(node.Discriminant)
        this.il.StoreLocal(discrSlot)
        let endLabel = this.il.DefineLabel()
        var defaultArm BoundSwitchExpressionArm? = nil
        for arm in node.Arms {
            if arm.IsDefault {
                defaultArm = arm
                continue
            }
            let nextArm = this.il.DefineLabel()
            this.EmitPattern(
                arm.Pattern!!,
                loadValue: () -> this.il.LoadLocal(discrSlot),
                valueType: node.Discriminant.Type,
                failLabel: nextArm
            )
            var guardNever = false
            if arm.Guard is {} armGuard {
                guardNever = armGuard.Type == TypeSymbol.Never
                this.EmitExpression(armGuard)
                if !guardNever {
                    this.il.Branch(ILOpCode.Brfalse, nextArm)
                }
            }
            if !guardNever || SlotPlanner.ContainsLabel(arm.Result) {
                this.EmitExpression(arm.Result)
                if arm.Result.Type != TypeSymbol.Never {
                    if hasResult {
                        this.il.StoreLocal(resultSlot)
                    }
                    this.il.Branch(ILOpCode.Br, endLabel)
                }
            }
            this.il.MarkLabel(nextArm)
        }
        if defaultArm != nil {
            this.EmitExpression(defaultArm.Result)
            if hasResult && defaultArm.Result.Type != TypeSymbol.Never {
                this.il.StoreLocal(resultSlot)
            }
        } else if node.Type != TypeSymbol.Void {
            // A value-producing switch with no match throws. The void switch
            // (like the switch statement) runs no arm for an unmatched value,
            // so it emits nothing here.
            const Message = "Unmatched switch expression value."
            let constructor = BclMember.Ctor(typeof(InvalidOperationException), typeof(string))
            this.il.LoadString(this.outer.emitCtx.Metadata.GetOrAddUserString(Message))
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(this.outer.memberRefs.GetCtorReference(constructor))
            this.il.OpCode(ILOpCode.Throw)
        }
        this.il.MarkLabel(endLabel)
        if hasResult {
            this.il.LoadLocal(resultSlot)
        }
    }

    // Emit IL that branches to failLabel when the pattern does not match
    // the value produced by loadValue, and falls through (with any
    // bindings stored) when it does. valueType is the static type of the
    // value loadValue pushes.
    private func EmitPattern(pattern BoundPattern, loadValue() -> void, valueType TypeSymbol, failLabel LabelHandle) {
        switch pattern {
            case BoundDiscardPattern{Variable: not nil} varPattern {
                // `var name` always matches and stores the unmodified input at
                // its static type.
                loadValue()
                this.EmitStoreVariable(varPattern.Variable!!)
            }
            case BoundDiscardPattern { }
            case cp is BoundConstantPattern {
                this.EmitConstantPattern(cp, loadValue, valueType, failLabel)
            }
            case tp is BoundTypePattern {
                this.EmitTypePattern(tp, loadValue, valueType, failLabel)
            }
            case pp is BoundPropertyPattern {
                this.EmitPropertyPattern(pp, loadValue, valueType, failLabel)
            }
            case rp is BoundRelationalPattern {
                this.EmitRelationalPattern(rp, loadValue, failLabel)
            }
            case lp is BoundListPattern {
                this.EmitListPattern(lp, loadValue, failLabel)
            }
            case BoundSlicePattern {
                // Slice subpatterns are emitted inline by EmitListPattern with
                // prefix/suffix context; they never reach the generic dispatch.
                throw InvalidOperationException(
                    "A slice subpattern ('..') is only valid inside a list pattern and is emitted by EmitListPattern."
                )
            }
            case bp is BoundBinaryPattern {
                this.EmitBinaryPattern(bp, loadValue, valueType, failLabel)
            }
            case np is BoundNotPattern {
                this.EmitNotPattern(np, loadValue, valueType, failLabel)
            }
            default {
                throw NotSupportedException("Pattern kind '${pattern.Kind}' is not yet supported by the emitter.")
            }
        }
    }

    private func EmitConstantPattern(
        cp BoundConstantPattern,
        loadValue() -> void,
        valueType TypeSymbol,
        failLabel LabelHandle
    ) {
        if cp.UnionUnwrap is {} unwrap {
            this.EmitUnionConstantPattern(cp, unwrap, loadValue, valueType, failLabel)
            return
        }
        this.EmitConstantPatternCore(cp, loadValue, valueType, failLabel)
    }

    private func EmitUnionConstantPattern(
        cp BoundConstantPattern,
        unwrap UnionPatternUnwrapPlan,
        loadValue() -> void,
        valueType TypeSymbol,
        failLabel LabelHandle
    ) {
        if unwrap.Kind == UnionUnwrapKind.NullCheck {
            let matchLabel = this.il.DefineLabel()
            this.EmitUnionReceiverForAccess(unwrap, loadValue, valueType, onNullLabel: matchLabel)
            this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: nil)
            // Both `HasValue` (true when non-null) and `Value` (non-null ref when non-null) fail `nil` on brtrue.
            this.il.Branch(ILOpCode.Brtrue, failLabel)
            this.il.MarkLabel(matchLabel)
            return
        }
        if unwrap.Kind == UnionUnwrapKind.TryGetValue {
            let outSlot = this.locals[unwrap.OutLocal!!]
            let outType = unwrap.OutValueType!!
            this.EmitUnionReceiverForAccess(unwrap, loadValue, valueType, onNullLabel: failLabel)
            this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: () -> this.il.LoadLocalAddress(outSlot))
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            // Route type-parameter, non-string reference (for example IComparable or object), and broader reference
            // outputs through the object comparison path so value/generic operands are boxed and boxed-float rules hold (#6366).
            let compareType = if outType is TypeParameterSymbol ||
                (!ReflectionMetadataEmitter.IsValueTypeSymbol(outType) && outType != TypeSymbol.String) ||
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(outType, cp.Value.Type) {
                TypeSymbol.Object
            } else {
                outType
            }
            let loadForCompare() -> void = if compareType == TypeSymbol.Object &&
                (ReflectionMetadataEmitter.IsValueTypeSymbol(outType) || outType is TypeParameterSymbol) {
                () -> {
                    this.il.LoadLocal(outSlot)
                    this.il.OpCode(ILOpCode.Box)
                    this.il.Token(this.outer.memberRefs.GetElementTypeToken(outType))
                }
            } else {
                () -> this.il.LoadLocal(outSlot)
            }
            this.EmitConstantPatternCore(cp, loadForCompare, compareType, failLabel)
            return
        }
        let valueSlot = this.locals[unwrap.ValueLocal!!]
        this.EmitUnionReceiverForAccess(unwrap, loadValue, valueType, onNullLabel: failLabel)
        this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: nil)
        this.il.StoreLocal(valueSlot)
        this.EmitConstantPatternCore(cp, () -> this.il.LoadLocal(valueSlot), TypeSymbol.Object, failLabel)
    }

    private func EmitConstantPatternCore(
        cp BoundConstantPattern,
        loadValue() -> void,
        valueType TypeSymbol,
        failLabel LabelHandle
    ) {
        // ADR-0208 (#5593): the narrowing effect collector reads the same classification.
        let test = BoundConstantPattern.ClassifyTest(valueType, cp.Value)
        // Special-case `nil`: compare against null reference.
        if test == ConstantPatternTestKind.NullCheck {
            loadValue()
            this.il.Branch(ILOpCode.Brtrue, failLabel)
            return
        }
        if test == ConstantPatternTestKind.StringEquals {
            loadValue()
            this.EmitExpression(cp.Value)
            this.il.Call(this.outer.wellKnown.GetStringEqualsReference())
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            return
        }
        // Issue #421 (P2-3): `decimal` is a struct; per ECMA-335 §III.4
        // `ceq` is undefined on struct operands. Route through
        // `decimal.op_Equality` to produce verifiable IL.
        if test == ConstantPatternTestKind.DecimalEquals {
            loadValue()
            this.EmitExpression(cp.Value)
            this.TryEmitDecimalBinary(BoundBinaryOperatorKind.Equals)
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            return
        }
        let isValueNullable = valueType is NullableTypeSymbol nullable && ReflectionMetadataEmitter.IsValueTypeNullable(
            nullable
        )
        if test == ConstantPatternTestKind.BoxedFloatEquals || test == ConstantPatternTestKind.ObjectEquals {
            // PatternBinder adds at most one conversion to the discriminant type.
            // Strip only that carrier; inner conversions determine the runtime value type.
            let patternValue = BoundConstantPattern.UnwrapInputConversion(valueType, cp.Value)
            if test == ConstantPatternTestKind.BoxedFloatEquals {
                loadValue()
                if isValueNullable {
                    this.il.OpCode(ILOpCode.Box)
                    this.il.Token(this.outer.memberRefs.GetElementTypeToken(valueType))
                }
                this.il.OpCode(ILOpCode.Isinst)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(patternValue.Type))
                let typeMatched = this.il.DefineLabel()
                this.il.OpCode(ILOpCode.Dup)
                this.il.Branch(ILOpCode.Brtrue, typeMatched)
                this.il.OpCode(ILOpCode.Pop)
                this.il.Branch(ILOpCode.Br, failLabel)
                this.il.MarkLabel(typeMatched)
                this.il.OpCode(ILOpCode.Unbox_any)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(patternValue.Type))
                this.EmitExpression(patternValue)
                this.il.OpCode(ILOpCode.Ceq)
                this.il.Branch(ILOpCode.Brfalse, failLabel)
                return
            }
            loadValue()
            if isValueNullable || valueType is TypeParameterSymbol {
                this.il.OpCode(ILOpCode.Box)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(valueType))
            }
            this.EmitExpression(cp.Value)
            if isValueNullable || ReflectionMetadataEmitter.IsValueTypeSymbol(cp.Value.Type) ||
                cp.Value.Type is TypeParameterSymbol {
                this.il.OpCode(ILOpCode.Box)
                this.il.Token(
                    this
                        .outer
                        .memberRefs
                        .GetElementTypeToken(
                        if isValueNullable {
                            valueType
                        } else {
                            cp.Value.Type
                        }
                    )
                )
            }
            this.il.Call(this.outer.wellKnown.GetObjectStaticEqualsReference())
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            return
        }
        // int / bool / other primitives lowered to ceq + brfalse.
        loadValue()
        this.EmitExpression(cp.Value)
        this.il.OpCode(ILOpCode.Ceq)
        this.il.Branch(ILOpCode.Brfalse, failLabel)
    }

    private func EmitTypePattern(
        tp BoundTypePattern,
        loadValue() -> void,
        sourceType TypeSymbol,
        failLabel LabelHandle
    ) {
        if tp.UnionUnwrap is {} unwrap {
            this.EmitUnionTypePattern(tp, unwrap, loadValue, sourceType, failLabel)
            return
        }
        this.EmitTypePatternCore(tp, loadValue, sourceType, failLabel)
    }

    private func EmitUnionTypePattern(
        tp BoundTypePattern,
        unwrap UnionPatternUnwrapPlan,
        loadValue() -> void,
        sourceType TypeSymbol,
        failLabel LabelHandle
    ) {
        if unwrap.Kind == UnionUnwrapKind.TryGetValue {
            let outSlot = this.locals[unwrap.OutLocal!!]
            let outType = unwrap.OutValueType!!
            this.EmitUnionReceiverForAccess(unwrap, loadValue, sourceType, onNullLabel: failLabel)
            this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: () -> this.il.LoadLocalAddress(outSlot))
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(outType, tp.TargetType) {
                if !ReflectionMetadataEmitter.IsValueTypeSymbol(outType) {
                    this.il.LoadLocal(outSlot)
                    if outType is TypeParameterSymbol {
                        this.il.OpCode(ILOpCode.Box)
                        this.il.Token(this.outer.memberRefs.GetElementTypeToken(outType))
                    }
                    this.il.Branch(ILOpCode.Brfalse, failLabel)
                }
                this.il.LoadLocal(outSlot)
                this.EmitStoreVariable(tp.Variable)
                if tp.PropertyPattern is {} propertyPattern {
                    let variableSlot = this.locals[tp.Variable]
                    this.EmitPropertyPattern(
                        propertyPattern,
                        loadValue: () -> this.il.LoadLocal(variableSlot),
                        valueType: tp.TargetType,
                        failLabel
                    )
                }
                return
            }
            this.EmitTypePatternCore(tp, () -> this.il.LoadLocal(outSlot), outType, failLabel)
            return
        }
        let valueSlot = this.locals[unwrap.ValueLocal!!]
        this.EmitUnionReceiverForAccess(unwrap, loadValue, sourceType, onNullLabel: failLabel)
        this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: nil)
        this.il.StoreLocal(valueSlot)
        this.EmitTypePatternCore(tp, () -> this.il.LoadLocal(valueSlot), TypeSymbol.Object, failLabel)
    }

    private func EmitTypePatternCore(
        tp BoundTypePattern,
        loadValue() -> void,
        sourceType TypeSymbol,
        failLabel LabelHandle
    ) {
        // Strategy (uniform for ref + value targets):
        //   loadValue();
        //   if value-typed source: box;
        //   isinst targetType;     // [boxed-or-null]
        //   stloc scratch;
        //   ldloc scratch;
        //   brfalse failLabel;     // empty stack on failure path
        //   ldloc scratch;
        //   (value type) unbox.any | (ref type) leave as-is;
        //   stloc Variable
        //
        // Issue #420 (P3-2): the strategy above is INVALID when the
        // pattern target is `Nullable<T>` over a value type (i.e.
        // `NullableTypeSymbol` wrapping a CLR value type, which
        // `GetElementTypeToken` tokenises as `System.Nullable<T>`).
        // ECMA-335 §I.8.2.4 / §III.4.32 gives `Nullable<T>` special
        // boxing semantics: a non-null nullable boxes as a boxed `T`
        // (not as a boxed `Nullable<T>`), and a null nullable boxes
        // as the null reference. Consequently `isinst Nullable<T>`
        // is effectively never true at run time — a boxed value
        // either presents as `T` (matching `case T`) or as null.
        // Nullable-over-reference-type, by contrast, tokenises as
        // the bare underlying reference type and is handled
        // correctly by the strategy above.
        //
        // The binder today does not narrow a type pattern onto a
        // `Nullable<value-type>` target (type patterns narrow on the
        // underlying type), so this branch is unreachable from
        // surface syntax; this guard exists so that any future binder
        // change that lifts that restriction is forced to revisit the
        // emit strategy before this branch is entered with malformed
        // assumptions.
        if tp.TargetType is NullableTypeSymbol nullableTarget &&
            nullableTarget.UnderlyingType?.ClrType is {IsValueType: true} {
            throw InvalidOperationException(
                "Type-pattern emit does not support a Nullable<T> target type ('${tp.TargetType.Name}') over a value type. " +
                    "Per ECMA-335 the CLR boxes Nullable<T> as a boxed T (or null), so 'isinst Nullable<T>' " +
                    "would never match the boxed value; revisit EmitTypePattern before allowing this shape (issue #420 / P3-2)."
            )
        }
        let scratch = this.typePatternScratchSlots[tp]
        loadValue()
        // A value-typed source must be boxed before `isinst`. So must a bare
        // (unconstrained / class-constrained) type-parameter source: `isinst`
        // over an unboxed `!!T` is unverifiable ("Expected an ObjRef on the
        // stack, found T"), and `box !!T` is a verifiable no-op for a
        // reference-type closure — the same rule EmitSimpleTypeIsExpression
        // applies to `value is T`. ADR-0166 routes binding type tests over a
        // type parameter (`if value is IDisposable d`) through this path.
        var boxNeeded = ReflectionMetadataEmitter.IsValueTypeSymbol(sourceType)
        var boxType = sourceType
        if !boxNeeded {
            if sourceType is TypeParameterSymbol {
                boxNeeded = true
            } else if sourceType is NullableTypeSymbol{UnderlyingType: TypeParameterSymbol underlyingTypeParameter} {
                boxNeeded = true
                boxType = underlyingTypeParameter
            }
        }
        if boxNeeded {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(boxType))
        }
        this.il.OpCode(ILOpCode.Isinst)
        this.il.Token(this.outer.memberRefs.GetElementTypeToken(tp.TargetType))
        this.il.StoreLocal(scratch)
        this.il.LoadLocal(scratch)
        this.il.Branch(ILOpCode.Brfalse, failLabel)
        // Bind the narrowed value into Variable.
        //
        // Issue #2335 (audit follow-up): a bare (any-constraint) open
        // TYPE-PARAMETER pattern target — not just the struct/value-type-
        // constrained shape that motivated this issue — cannot pick between
        // `unbox.any` and `castclass` from its declared constraint alone: an
        // UNCONSTRAINED (or class/interface-constrained) `T` may still close
        // over a value type at a given call site (e.g. `case v is T` inside
        // `func F[T](value object, fallback T) T`, instantiated as
        // `F[int32]`), and `castclass !!T` is invalid IL — and silently wrong
        // at runtime under the JIT's shared generic-code instantiation — for
        // that closure. Per ECMA-335 III.4.32, `unbox.any` degrades to the
        // exact `castclass` behavior when the closed type is a reference
        // type, so it is the single opcode that is correct for every
        // constraint/closure combination. Route every bare type-parameter
        // target through it, in addition to the concrete value-type target
        // shapes `IsValueTypeSymbol` already recognises (struct, enum,
        // tuple, struct-constrained type parameter, etc.).
        this.il.LoadLocal(scratch)
        if ReflectionMetadataEmitter.IsValueTypeSymbol(tp.TargetType) || tp.TargetType is TypeParameterSymbol {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(tp.TargetType))
        } else if tp.TargetType.ClrType?.IsSameAs(typeof(object)) != true {
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(tp.TargetType))
        }
        this.EmitStoreVariable(tp.Variable)
        if tp.PropertyPattern is {} propertyPattern {
            let variableSlot = this.locals[tp.Variable]
            this.EmitPropertyPattern(
                propertyPattern,
                loadValue: () -> this.il.LoadLocal(variableSlot),
                valueType: tp.TargetType,
                failLabel
            )
        }
    }

    private func EmitPropertyPattern(
        pp BoundPropertyPattern,
        loadValue() -> void,
        valueType TypeSymbol,
        failLabel LabelHandle
    ) {
        var receiverSlot int32? = nil
        if pp.InputVariable != nil {
            receiverSlot = this.locals[pp.InputVariable]
            loadValue()
            this.il.StoreLocal(receiverSlot!!)
        }
        var receiverType = valueType
        if valueType is NullableTypeSymbol nullableValueType {
            if NullableLifting.IsAnyValueTypeNullable(nullableValueType) {
                let inputSlot = receiverSlot ??
                    throw InvalidOperationException("Nullable value property pattern requires an input slot.")
                this.il.LoadLocal(inputSlot)
                this.il.OpCode(ILOpCode.Box)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(nullableValueType))
                this.il.Branch(ILOpCode.Brfalse, failLabel)
                // The pattern allocates UnwrappedVariable under exactly the
                // condition tested above, but against its own Type rather than
                // the discriminant's; the two agree by construction.
                let unwrapped = Invariant.Required(
                    pp.UnwrappedVariable,
                    "a property pattern over a nullable value type allocates an unwrapped-value local",
                    expression: "pp.UnwrappedVariable"
                )
                receiverSlot = this.locals[unwrapped]
                this.il.LoadLocalAddress(inputSlot)
                if NullableLifting.RequiresSymbolicNullableGetValue(nullableValueType) {
                    this.il.OpCode(ILOpCode.Call)
                    this.il.Token(this.outer.memberRefs.GetNullableGetValueMemberRefForUserValueType(nullableValueType))
                } else {
                    let underlyingClr = nullableValueType.UnderlyingType.ClrType ??
                        throw InvalidOperationException(
                        "Nullable property-pattern input '$nullableValueType' has no CLR underlying type."
                    )
                    this.il.OpCode(ILOpCode.Call)
                    this.il.Token(this.outer.wellKnown.GetNullableGetValueOrDefaultReference(underlyingClr))
                }
                this.il.StoreLocal(receiverSlot!!)
            } else {
                if (receiverSlot != nil) {
                    this.il.LoadLocal(receiverSlot)
                } else {
                    loadValue()
                }
                this.il.Branch(ILOpCode.Brfalse, failLabel)
            }
            receiverType = nullableValueType.UnderlyingType
        } else if !ReflectionMetadataEmitter.IsValueTypeSymbol(valueType) {
            // Recursive patterns reject null even when the source annotation is
            // non-nullable; runtime values can still arrive from oblivious code.
            if (receiverSlot != nil) {
                this.il.LoadLocal(receiverSlot)
            } else {
                loadValue()
            }
            // A bare type-parameter value is not a verifiable `brfalse` operand
            // (ADR-0166: `value is { } present` over `T`); box it first — a
            // no-op for a reference-type closure, and a value-type closure can
            // never be null so the branch simply falls through.
            if valueType is TypeParameterSymbol {
                this.il.OpCode(ILOpCode.Box)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(valueType))
            }
            this.il.Branch(ILOpCode.Brfalse, failLabel)
        }
        var loadReceiver() -> void
        if (receiverSlot != nil) {
            let slot = receiverSlot
            loadReceiver = if ReflectionMetadataEmitter.IsValueTypeSymbol(receiverType) {
                () -> this.il.LoadLocalAddress(slot)
            } else {
                () -> this.il.LoadLocal(slot)
            }
        } else {
            loadReceiver = loadValue
        }
        if receiverType is TupleTypeSymbol tupleType {
            // Issue #1887: cs2gs lowers a C# positional pattern over a raw
            // tuple to a G# property pattern keyed on the tuple's Item1..ItemN
            // fields. ValueTuple exposes those as public fields, so each field
            // is a plain ldfld — same token resolution as EmitTupleElementAccess.
            let tupleClr Type? = tupleType.ClrType
            for field in pp.Fields {
                let fieldName = field.Name
                let loadTupleChild() -> void = () -> {
                    if tupleClr == nil {
                        let index = int32.Parse(fieldName.AsSpan("Item".Length), CultureInfo.InvariantCulture) - 1
                        this.EmitSymbolicTupleElementAccess(tupleType, index, loadReceiver, takeRestAddress: false)
                    } else {
                        loadReceiver()
                        this.il.OpCode(ILOpCode.Ldfld)
                        if tupleClr.IsConstructedGenericType {
                            this.il.Token(
                                this.outer.memberRefs.GetFieldReferenceOnConstructedGeneric(tupleClr, fieldName)
                            )
                        } else {
                            let clrField = tupleClr.GetField(fieldName) ??
                                throw InvalidOperationException(
                                "ValueTuple type '${tupleClr.FullName}' has no public field '$fieldName'."
                            )
                            this.il.Token(this.outer.memberRefs.GetFieldReference(clrField))
                        }
                    }
                }
                this.EmitPattern(field.Pattern, loadTupleChild, field.Type, failLabel)
            }
            return
        }
        for field in pp.Fields {
            if field.IsProperty {
                this.EmitPropertyPatternMember(field, receiverType, loadReceiver)
                let memberSlot = this.locals[field.ValueVariable!!]
                this.il.StoreLocal(memberSlot)
                this.EmitPattern(field.Pattern, () -> this.il.LoadLocal(memberSlot), field.Type, failLabel)
            } else {
                let loadMember() -> void = () -> this.EmitPropertyPatternMember(field, receiverType, loadReceiver)
                this.EmitPattern(field.Pattern, loadMember, field.Type, failLabel)
            }
        }
    }

    private func EmitPropertyPatternMember(
        field BoundPropertyPatternField,
        receiverType TypeSymbol,
        loadReceiver() -> void
    ) {
        let receiverIsValueType = ReflectionMetadataEmitter.IsValueTypeSymbol(receiverType)
        if field.ClrMember != nil {
            switch field.ClrMember {
                case property is PropertyInfo {
                    let getter = ImportedMemberRefFactory.GetTypeBuilderSafePropertyAccessor(
                        property,
                        wantSetter: false
                    ) ??
                        throw InvalidOperationException(
                        "Property '${property.DeclaringType?.FullName}.${property.Name}' has no public getter."
                    )
                    loadReceiver()
                    this.il.OpCode(
                        if receiverIsValueType {
                            ILOpCode.Call
                        } else {
                            ILOpCode.Callvirt
                        }
                    )
                    this.il.Token(this.outer.memberRefs.GetMethodEntityHandle(getter, receiverType))
                    let returnRefKind = RefCapabilities.GetReturnRefKind(property)
                    if returnRefKind != RefKind.None {
                        this.EmitRefReturnDereferenceIfNeeded(returnRefKind, field.Type)
                    } else if !this
                        .outer
                        .userTokens
                        .TryGetSymbolicSubstitutedPropertyReturn(receiverType, property, out _) {
                        this.EmitErasedObjectReturnWidening(getter.ReturnType, field.Type)
                    }
                    return
                }
                case clrField is FieldInfo {
                    loadReceiver()
                    this.il.OpCode(ILOpCode.Ldfld)
                    this.il.Token(this.outer.memberRefs.GetFieldReference(clrField))
                    return
                }
                default {
                    throw NotSupportedException(
                        "CLR property-pattern member '${field.ClrMember.GetType().Name}' is not supported."
                    )
                }
            }
        }
        if field.Property != nil {
            var getterHandle EntityHandle
            let declaringStruct = field.DeclaringType as StructSymbol
            let receiverStruct = receiverType as StructSymbol
            let getterContainer StructSymbol? = ResolvePropertyReferenceContainer(
                declaringStruct,
                receiverStruct,
                field.Property
            )
            if getterContainer != nil {
                getterHandle = this
                    .outer
                    .userTokens
                    .ResolveUserPropertyAccessorToken(getterContainer, field.Property!!, wantSetter: false)
            } else if this.outer.cache.PropertyAccessorHandles.TryGetValue(field.Property!!, out var handles) &&
                (handles.Getter != nil) {
                getterHandle = handles.Getter!!
            } else if declaringStruct?.ClrType != nil {
                getterHandle = this
                    .outer
                    .userTokens
                    .ResolveUserPropertyAccessorToken(declaringStruct, field.Property!!, wantSetter: false)
            } else {
                throw InvalidOperationException(
                    "Property pattern property '${field.Property!!.Name}' has no emitted getter."
                )
            }
            loadReceiver()
            this.il.OpCode(
                if receiverIsValueType {
                    ILOpCode.Call
                } else {
                    ILOpCode.Callvirt
                }
            )
            this.il.Token(getterHandle)
            this.EmitRefReturnDereferenceIfNeeded(field.Property!!.ReturnRefKind, field.Type)
            return
        }
        // Neither the CLR-member nor the property form matched, so this is the
        // field form: every constructor sets exactly one of ClrMember, Property
        // and Field, from a non-nullable parameter.
        let patternField = Invariant.Required(
            field.Field,
            "a property-pattern member that is neither CLR-backed nor property-backed is field-backed",
            expression: "field.Field"
        )
        var fieldHandle EntityHandle
        let fieldContainer StructSymbol? = ResolveFieldReferenceContainer(
            field.DeclaringType as StructSymbol,
            receiverType as StructSymbol,
            patternField
        )
        if fieldContainer != nil {
            fieldHandle = this.outer.userTokens.ResolveFieldToken(fieldContainer, patternField)
        } else if this.TryGetEmittedFieldDefHandle(patternField, out var fieldDefinition) {
            fieldHandle = fieldDefinition
        } else {
            throw InvalidOperationException("Property pattern field '${patternField.Name}' has no emitted field token.")
        }
        loadReceiver()
        this.il.OpCode(ILOpCode.Ldfld)
        this.il.Token(fieldHandle)
    }

    private func EmitRelationalPattern(rp BoundRelationalPattern, loadValue() -> void, failLabel LabelHandle) {
        if rp.UnionUnwrap is {} unwrap {
            this.EmitUnionRelationalPattern(rp, unwrap, loadValue, failLabel)
            return
        }
        this.EmitRelationalPatternCore(rp, loadValue, failLabel)
    }

    private func EmitUnionRelationalPattern(
        rp BoundRelationalPattern,
        unwrap UnionPatternUnwrapPlan,
        loadValue() -> void,
        failLabel LabelHandle
    ) {
        let inputType = unwrap.InputLocal!!.Type
        if unwrap.Kind == UnionUnwrapKind.TryGetValue {
            let outSlot = this.locals[unwrap.OutLocal!!]
            let outType = unwrap.OutValueType!!
            let caseType = unwrap.MatchedCaseType!!
            this.EmitUnionReceiverForAccess(unwrap, loadValue, inputType, onNullLabel: failLabel)
            this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: () -> this.il.LoadLocalAddress(outSlot))
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(outType, caseType) {
                this.EmitRelationalPatternCore(rp, () -> this.il.LoadLocal(outSlot), failLabel)
                return
            }
            // Narrow a broader reference TryGetValue output (for example object or IComparable) to the bound case type.
            let caseSlot = this.locals[unwrap.ValueLocal!!]
            let matchedLabel = this.il.DefineLabel()
            this.il.LoadLocal(outSlot)
            this.il.OpCode(ILOpCode.Isinst)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(caseType))
            this.il.OpCode(ILOpCode.Dup)
            this.il.Branch(ILOpCode.Brtrue, matchedLabel)
            this.il.OpCode(ILOpCode.Pop)
            this.il.Branch(ILOpCode.Br, failLabel)
            this.il.MarkLabel(matchedLabel)
            if ReflectionMetadataEmitter.IsValueTypeSymbol(caseType) || caseType is TypeParameterSymbol {
                this.il.OpCode(ILOpCode.Unbox_any)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(caseType))
            } else if caseType.ClrType?.IsSameAs(typeof(object)) != true {
                this.il.OpCode(ILOpCode.Castclass)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(caseType))
            }
            this.il.StoreLocal(caseSlot)
            this.EmitRelationalPatternCore(rp, () -> this.il.LoadLocal(caseSlot), failLabel)
            return
        }
        let valueSlot = this.locals[unwrap.ValueLocal!!]
        let outSlot = this.locals[unwrap.OutLocal!!]
        let caseType = unwrap.MatchedCaseType!!
        this.EmitUnionReceiverForAccess(unwrap, loadValue, inputType, onNullLabel: failLabel)
        this.EmitUnionAccessMethodCall(unwrap, pushExtraArg: nil)
        this.il.OpCode(ILOpCode.Isinst)
        this.il.Token(this.outer.memberRefs.GetElementTypeToken(caseType))
        this.il.StoreLocal(valueSlot)
        this.il.LoadLocal(valueSlot)
        this.il.Branch(ILOpCode.Brfalse, failLabel)
        this.il.LoadLocal(valueSlot)
        if ReflectionMetadataEmitter.IsValueTypeSymbol(caseType) || caseType is TypeParameterSymbol {
            this.il.OpCode(ILOpCode.Unbox_any)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(caseType))
        } else if caseType.ClrType?.IsSameAs(typeof(object)) != true {
            this.il.OpCode(ILOpCode.Castclass)
            this.il.Token(this.outer.memberRefs.GetElementTypeToken(caseType))
        }
        this.il.StoreLocal(outSlot)
        this.EmitRelationalPatternCore(rp, () -> this.il.LoadLocal(outSlot), failLabel)
    }

    // Loads the non-null union receiver onto the stack (managed pointer for struct unions, ref for class unions).
    // Branches to `onNullLabel` if a nullable struct union or class union carrier is null.
    private func EmitUnionReceiverForAccess(
        unwrap UnionPatternUnwrapPlan,
        loadValue() -> void,
        valueType TypeSymbol,
        onNullLabel LabelHandle
    ) {
        let inputSlot = this.locals[unwrap.InputLocal!!]
        loadValue()
        this.il.StoreLocal(inputSlot)
        if unwrap.IsNullableValueWrapper {
            var unwrappedInputType = valueType
            while true {
                if unwrappedInputType is NullabilityAnnotatedTypeSymbol annotated {
                    unwrappedInputType = annotated.BaseType
                    continue
                }
                if unwrappedInputType is PlatformTypeSymbol platform {
                    unwrappedInputType = platform.UnderlyingType
                    continue
                }
                break
            }
            let nullableInput = cast[NullableTypeSymbol](unwrappedInputType)
            let unwrappedSlot = this.locals[unwrap.UnwrappedLocal!!]
            this.il.LoadLocalAddress(inputSlot)
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(this.GetNullableHasValueRef(nullableInput))
            this.il.Branch(ILOpCode.Brfalse, onNullLabel)
            this.il.LoadLocalAddress(inputSlot)
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(this.GetNullableValueRef(nullableInput))
            this.il.StoreLocal(unwrappedSlot)
            this.il.LoadLocalAddress(unwrappedSlot)
            return
        }
        if unwrap.IsReferenceUnion {
            this.il.LoadLocal(inputSlot)
            this.il.Branch(ILOpCode.Brfalse, onNullLabel)
            this.il.LoadLocal(inputSlot)
            return
        }
        this.il.LoadLocalAddress(inputSlot)
    }

    // Invokes the union access method (`get_HasValue`, `TryGetValue`, or `get_Value`) on the receiver on stack.
    private func EmitUnionAccessMethodCall(unwrap UnionPatternUnwrapPlan, pushExtraArg(() -> void)?) {
        let methodHandle = this
            .outer
            .memberRefs
            .GetMethodEntityHandle(unwrap.AccessMethod, unwrap.DeclaringContainerType)
        if pushExtraArg != nil {
            pushExtraArg()
        }
        if unwrap.DeclaringInterfaceType != nil {
            if !unwrap.IsReferenceUnion {
                this.il.OpCode(ILOpCode.Constrained)
                this.il.Token(this.outer.memberRefs.GetElementTypeToken(unwrap.UnionType))
            }
            this.il.OpCode(ILOpCode.Callvirt)
            this.il.Token(methodHandle)
            return
        }
        this.il.OpCode(
            if unwrap.IsReferenceUnion {
                ILOpCode.Callvirt
            } else {
                ILOpCode.Call
            }
        )
        this.il.Token(methodHandle)
    }

    private func EmitRelationalPatternCore(rp BoundRelationalPattern, loadValue() -> void, failLabel LabelHandle) {
        if rp.Test is {} test {
            // Issue #5688: the test is the binary operation `input op value`. It converts the stored input, evaluates
            // the value, and applies the operator in the order of the expression.
            loadValue()
            this.il.StoreLocal(this.locals[rp.InputVariable!!])
            this.EmitExpression(test)
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            return
        }
        if rp.InputVariable is {} inputVariable {
            this.EmitNullableRelationalPattern(rp, inputVariable, loadValue, failLabel)
            return
        }
        loadValue()
        this.EmitExpression(rp.Value)
        this.EmitRelationalComparison(rp.Op.Kind, rp.Type)
        this.il.Branch(ILOpCode.Brfalse, failLabel)
    }

    // Issue #5681: an ordering pattern on a value-type `T?` input has the lifted operator result: it fails when an
    // operand is nil. Both operands are evaluated once, in source order, before the `HasValue` tests. A literal value
    // stays inline. A `==` or `!=` pattern has a test (issue #5688) and does not come here.
    private func EmitNullableRelationalPattern(
        rp BoundRelationalPattern,
        inputVariable LocalVariableSymbol,
        loadValue() -> void,
        failLabel LabelHandle
    ) {
        if rp.Value.Type == TypeSymbol.Never {
            // The value does not return, so no comparison follows.
            loadValue()
            this.il.OpCode(ILOpCode.Pop)
            this.EmitExpression(rp.Value)
            return
        }
        let nullableInput = cast[NullableTypeSymbol](rp.Type)
        let getHasValue = this.GetNullableHasValueRef(nullableInput)
        let getValue = this.GetNullableValueRef(nullableInput)
        let kind = rp.Op.Kind
        // The binder gives the value the type `T` when only the input can be nil.
        let valueIsNullable = rp.Value.Type != nullableInput.UnderlyingType
        let inputSlot = this.locals[inputVariable]
        loadValue()
        this.il.StoreLocal(inputSlot)
        var valueSlot = -1
        if rp.ValueVariable is {} valueVariable {
            valueSlot = this.locals[valueVariable]
            this.EmitExpression(rp.Value)
            this.il.StoreLocal(valueSlot)
        }
        this.il.LoadLocalAddress(inputSlot)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(getHasValue)
        if valueIsNullable {
            this.il.LoadLocalAddress(valueSlot)
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(getHasValue)
            this.il.OpCode(ILOpCode.And)
        }
        this.il.Branch(ILOpCode.Brfalse, failLabel)
        this.il.LoadLocalAddress(inputSlot)
        this.il.OpCode(ILOpCode.Call)
        this.il.Token(getValue)
        if valueIsNullable {
            this.il.LoadLocalAddress(valueSlot)
            this.il.OpCode(ILOpCode.Call)
            this.il.Token(getValue)
        } else if valueSlot >= 0 {
            this.il.LoadLocal(valueSlot)
        } else {
            this.EmitExpression(rp.Value)
        }
        this.EmitRelationalComparison(kind, nullableInput.UnderlyingType)
        this.il.Branch(ILOpCode.Brfalse, failLabel)
    }

    // Leaves the bool result of comparing the two `operandType` values on the stack.
    private func EmitRelationalComparison(kind BoundBinaryOperatorKind, operandType TypeSymbol) {
        switch kind {
            case BoundBinaryOperatorKind.Equals {
                this.EmitUnderlyingEqualityCeq(operandType)
            }
            case BoundBinaryOperatorKind.NotEquals {
                this.EmitUnderlyingEqualityCeq(operandType)
                this.il.LoadConstantI4(0)
                this.il.OpCode(ILOpCode.Ceq)
            }
            case BoundBinaryOperatorKind.Less,
            BoundBinaryOperatorKind.LessOrEquals,
            BoundBinaryOperatorKind.Greater,
            BoundBinaryOperatorKind.GreaterOrEquals {
                this.EmitUnderlyingOrdering(kind, operandType)
            }
            default {
                throw NotSupportedException("Relational pattern operator '$kind' is not supported by the emitter.")
            }
        }
    }

    private func EmitListPattern(lp BoundListPattern, loadValue() -> void, failLabel LabelHandle) {
        if lp.IndexerProperty != nil {
            this.EmitIndexableListPattern(lp, loadValue, failLabel)
            return
        }
        // Issue #1505: a list pattern may contain a single slice ("rest")
        // subpattern. Without a slice, the length is strict-equal to the element
        // count and elements are indexed 0..N-1 from the start. With a slice at
        // index `prefix`, require length >= prefix + suffix, match the prefix
        // elements from the start and the suffix elements from the end, and
        // (for a captured / sub-patterned slice) materialize the middle slice.
        var sliceIndex = -1
        for var i = 0; i < lp.Elements.Length; i++ {
            if lp.Elements[i] is BoundSlicePattern {
                sliceIndex = i
                break
            }
        }
        if sliceIndex < 0 {
            loadValue()
            this.il.OpCode(ILOpCode.Ldlen)
            this.il.OpCode(ILOpCode.Conv_i4)
            this.il.LoadConstantI4(lp.Elements.Length)
            this.il.OpCode(ILOpCode.Ceq)
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            for var i = 0; i < lp.Elements.Length; i++ {
                let index = i
                let loadElement() -> void = () -> {
                    loadValue()
                    this.il.LoadConstantI4(index)
                    this.EmitLoadElement(lp.ElementType)
                }
                this.EmitPattern(lp.Elements[index], loadElement, lp.ElementType, failLabel)
            }
            return
        }
        let prefix = sliceIndex
        let suffix = lp.Elements.Length - sliceIndex - 1
        // Require length >= prefix + suffix: fail when len < (prefix + suffix).
        loadValue()
        this.il.OpCode(ILOpCode.Ldlen)
        this.il.OpCode(ILOpCode.Conv_i4)
        this.il.LoadConstantI4(prefix + suffix)
        this.il.OpCode(ILOpCode.Clt)
        this.il.Branch(ILOpCode.Brtrue, failLabel)
        // Prefix elements indexed from the start: 0 .. prefix-1.
        for var i = 0; i < prefix; i++ {
            let index = i
            let loadElement() -> void = () -> {
                loadValue()
                this.il.LoadConstantI4(index)
                this.EmitLoadElement(lp.ElementType)
            }
            this.EmitPattern(lp.Elements[index], loadElement, lp.ElementType, failLabel)
        }
        // Suffix elements indexed from the end: element[sliceIndex+1+k] sits at
        // array index len - (suffix - k).
        for var k = 0; k < suffix; k++ {
            let fromEnd = suffix - k
            let element = lp.Elements[sliceIndex + 1 + k]
            let loadElement() -> void = () -> {
                loadValue()
                loadValue()
                this.il.OpCode(ILOpCode.Ldlen)
                this.il.OpCode(ILOpCode.Conv_i4)
                this.il.LoadConstantI4(fromEnd)
                this.il.OpCode(ILOpCode.Sub)
                this.EmitLoadElement(lp.ElementType)
            }
            this.EmitPattern(element, loadElement, lp.ElementType, failLabel)
        }
        let slice = cast[BoundSlicePattern](lp.Elements[sliceIndex])
        if slice.Variable != nil {
            let elementToken = this.outer.memberRefs.GetExactTypeToken(lp.ElementType)
            // dst = new T[len - (prefix + suffix)]
            loadValue()
            this.il.OpCode(ILOpCode.Ldlen)
            this.il.OpCode(ILOpCode.Conv_i4)
            this.il.LoadConstantI4(prefix + suffix)
            this.il.OpCode(ILOpCode.Sub)
            this.il.OpCode(ILOpCode.Newarr)
            this.il.Token(elementToken)
            this.EmitStoreVariable(slice.Variable!!)
            // Array.Copy(src, prefix, dst, 0, len - (prefix + suffix))
            loadValue()
            this.il.LoadConstantI4(prefix)
            this.EmitLoadVariable(slice.Variable!!)
            this.il.LoadConstantI4(0)
            loadValue()
            this.il.OpCode(ILOpCode.Ldlen)
            this.il.OpCode(ILOpCode.Conv_i4)
            this.il.LoadConstantI4(prefix + suffix)
            this.il.OpCode(ILOpCode.Sub)
            this.il.Call(this.outer.wellKnown.GetArrayCopyRangeReference())
            if slice.Pattern != nil {
                let sliceType = SliceTypeSymbol.Get(lp.ElementType)
                this.EmitPattern(slice.Pattern!!, () -> this.EmitLoadVariable(slice.Variable!!), sliceType, failLabel)
            }
        }
    }

    // Issue #3501: fixed-length list pattern over an indexable non-array
    // discriminant (e.g. `ImmutableArray[T]`): length via the bound
    // `Length`/`Count` getter, elements via the `this[int]` indexer. The rest
    // subpattern is always a pure `..` discard (the binder rejects captures),
    // so no middle slice is ever materialized.
    private func EmitIndexableListPattern(lp BoundListPattern, loadValue() -> void, failLabel LabelHandle) {
        let inputVariable = Invariant.Required(
            lp.InputVariable,
            "an indexable list pattern spills its discriminant to a synthesized local",
            expression: "lp.InputVariable"
        )
        let inputSlot = this.locals[inputVariable]
        loadValue()
        this.il.StoreLocal(inputSlot)
        let receiverIsValueType = ReflectionMetadataEmitter.IsValueTypeSymbol(lp.Type)
        let loadReceiver() -> void = if receiverIsValueType {
            () -> this.il.LoadLocalAddress(inputSlot)
        } else {
            () -> this.il.LoadLocal(inputSlot)
        }
        let lengthProperty = Invariant.Required(
            lp.LengthProperty,
            "an indexable list pattern resolves a Length/Count getter at bind time",
            expression: "lp.LengthProperty"
        )
        let lengthGetter = ImportedMemberRefFactory.GetTypeBuilderSafePropertyAccessor(
            lengthProperty,
            wantSetter: false
        ) ??
            throw InvalidOperationException(
            "Indexable list pattern length property '${lengthProperty.Name}' has no public getter."
        )
        let indexerProperty = Invariant.Required(
            lp.IndexerProperty,
            "the dispatcher enters the indexable path only when an indexer was resolved at bind time",
            expression: "lp.IndexerProperty"
        )
        let itemGetter = ImportedMemberRefFactory.GetTypeBuilderSafePropertyAccessor(
            indexerProperty,
            wantSetter: false
        ) ??
            throw InvalidOperationException("Indexable list pattern indexer has no public getter.")
        let EmitLength = func () {
            loadReceiver()
            this.il.OpCode(
                if receiverIsValueType {
                    ILOpCode.Call
                } else {
                    ILOpCode.Callvirt
                }
            )
            this.il.Token(this.outer.memberRefs.GetMethodEntityHandle(lengthGetter, lp.Type))
        }
        let EmitElementAt = func (loadIndex() -> void) {
            loadReceiver()
            loadIndex()
            this.il.OpCode(
                if receiverIsValueType {
                    ILOpCode.Call
                } else {
                    ILOpCode.Callvirt
                }
            )
            this.il.Token(this.outer.memberRefs.GetMethodEntityHandle(itemGetter, lp.Type))
            if itemGetter.ReturnType.IsByRef {
                this.EmitLoadIndirect(lp.ElementType)
            } else if !this.outer.userTokens.TryGetSymbolicSubstitutedPropertyReturn(lp.Type, indexerProperty, out _) {
                this.EmitErasedObjectReturnWidening(itemGetter.ReturnType, lp.ElementType)
            }
        }
        let EmitElementPattern = func (index int32, loadIndex() -> void) {
            let element = lp.Elements[index]
            if lp.ElementVariables[index] is not{} value {
                this.EmitPattern(element, () -> EmitElementAt(loadIndex), lp.ElementType, failLabel)
                return
            }
            let valueSlot = this.locals[value]
            let loadedSlot = this.locals[lp.ElementLoadedVariables[index]!!]
            this.il.LoadConstantI4(0)
            this.il.StoreLocal(loadedSlot)
            let loadElement() -> void = () -> {
                // A short-circuit branch can bypass the first lexical input read.
                let ready = this.il.DefineLabel()
                this.il.LoadLocal(loadedSlot)
                this.il.Branch(ILOpCode.Brtrue, ready)
                EmitElementAt(loadIndex)
                this.il.StoreLocal(valueSlot)
                this.il.LoadConstantI4(1)
                this.il.StoreLocal(loadedSlot)
                this.il.MarkLabel(ready)
                this.il.LoadLocal(valueSlot)
            }
            this.EmitPattern(element, loadElement, lp.ElementType, failLabel)
        }
        var sliceIndex = -1
        for var i = 0; i < lp.Elements.Length; i++ {
            if lp.Elements[i] is BoundSlicePattern {
                sliceIndex = i
                break
            }
        }
        if sliceIndex < 0 {
            EmitLength()
            this.il.LoadConstantI4(lp.Elements.Length)
            this.il.OpCode(ILOpCode.Ceq)
            this.il.Branch(ILOpCode.Brfalse, failLabel)
            for var i = 0; i < lp.Elements.Length; i++ {
                let index = i
                EmitElementPattern(index, () -> this.il.LoadConstantI4(index))
            }
            return
        }
        let prefix = sliceIndex
        let suffix = lp.Elements.Length - sliceIndex - 1
        EmitLength()
        this.il.LoadConstantI4(prefix + suffix)
        this.il.OpCode(ILOpCode.Clt)
        this.il.Branch(ILOpCode.Brtrue, failLabel)
        for var i = 0; i < prefix; i++ {
            let index = i
            EmitElementPattern(index, () -> this.il.LoadConstantI4(index))
        }
        for var k = 0; k < suffix; k++ {
            let fromEnd = suffix - k
            EmitElementPattern(
                sliceIndex + 1 + k,
                () -> {
                    EmitLength()
                    this.il.LoadConstantI4(fromEnd)
                    this.il.OpCode(ILOpCode.Sub)
                }
            )
        }
        let rest = cast[BoundSlicePattern](lp.Elements[sliceIndex])
        if rest.Variable != nil && NativeSliceTypes.TryGetElement(lp.Type, out _, out _) {
            let clrType = Invariant.Required(
                lp.Type.ClrType,
                "the enclosing TryGetElement success establishes the native CLR type",
                expression: "lp.Type.ClrType"
            )
            let subslice = clrType.GetMethods().Single(
                (method MethodInfo) -> method.Name == "Subslice" && method.GetParameters().Length == 2
            )
            loadReceiver()
            this.il.LoadConstantI4(prefix)
            EmitLength()
            this.il.LoadConstantI4(suffix)
            this.il.OpCode(ILOpCode.Sub)
            this.il.Call(this.outer.memberRefs.GetMethodEntityHandle(subslice, lp.Type))
            this.EmitStoreVariable(rest.Variable!!)
            if rest.Pattern != nil {
                this.EmitPattern(rest.Pattern, () -> this.EmitLoadVariable(rest.Variable!!), lp.Type, failLabel)
            }
        }
    }

    // Issue #992: combinator emit.
    //
    // `and` (conjunction): both sub-patterns must match. Emit the left with the
    // outer fail label, then the right with the same fail label. Either failing
    // branches to failLabel; falling through both means a match.
    //
    // `or` (disjunction): either sub-pattern matching succeeds (short-circuit).
    // Emit the left with a local "try-right" fail label; if it falls through
    // (match) jump to a local match label. Otherwise emit the right with the
    // outer fail label. A match on either path lands on the match label.
    private func EmitBinaryPattern(
        bp BoundBinaryPattern,
        loadValue() -> void,
        valueType TypeSymbol,
        failLabel LabelHandle
    ) {
        if bp.IsConjunction {
            this.EmitPattern(bp.Left, loadValue, valueType, failLabel)
            if bp.RightInputVariable is {} rightInput {
                let rightInputSlot = this.locals[rightInput]
                this.EmitPattern(
                    bp.Right,
                    loadValue: () -> this.il.LoadLocal(rightInputSlot),
                    valueType: rightInput.Type,
                    failLabel
                )
            } else {
                this.EmitPattern(bp.Right, loadValue, valueType, failLabel)
            }
            return
        }
        let matchLabel = this.il.DefineLabel()
        let tryRight = this.il.DefineLabel()
        this.EmitPattern(bp.Left, loadValue, valueType, tryRight)
        this.il.Branch(ILOpCode.Br, matchLabel)
        this.il.MarkLabel(tryRight)
        this.EmitPattern(bp.Right, loadValue, valueType, failLabel)
        this.il.MarkLabel(matchLabel)
    }

    // `not P` matches when P does not. Emit P with a local "P-did-not-match"
    // label; if P falls through (matched) jump to the outer fail label. The
    // A direct `is not T name` designation may store on P's matched path; that
    // is exactly the outer pattern's false path, where the binder exposes it.
    private func EmitNotPattern(np BoundNotPattern, loadValue() -> void, valueType TypeSymbol, failLabel LabelHandle) {
        let notMatched = this.il.DefineLabel()
        this.EmitPattern(np.Pattern, loadValue, valueType, notMatched)
        this.il.Branch(ILOpCode.Br, failLabel)
        this.il.MarkLabel(notMatched)
    }
}
