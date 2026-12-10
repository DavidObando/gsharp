// <copyright file="SideEffectAnalyzer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Lowering

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols

/// Named purity modes for (cref:SideEffectAnalyzer.IsPure) (#5131).
internal enum ExpressionPurityMode {
    /// No observable side effect on re-evaluation (compound pure expressions allowed).
    NoObservableSideEffect,
    /// Single read of a readonly, non-ref local variable (cannot observe writes through an alias).
    StableLocalRead,
    /// Trivially repeatable leaf expression: literal, default, or non-ref-kind variable read.
    TriviallyRepeatable,
    /// Single-step leaf capture for interpolated-string handler forwarding: literal or variable read.
    HandlerCaptureLeaf
}

/// Issue #452 / #5131: classifies bound expressions by purity and repeatability.
/// Used by (cref:SideEffectSpiller), `RefInitializationHoister`, and
/// `ExpressionBinder` through explicit (cref:ExpressionPurityMode) options so all
/// purity queries share one conservative classifier.
/// @remarks The analyzer is intentionally conservative: any expression whose kind
/// is not explicitly recognised as pure for the requested mode is treated as impure.
///
/// "Side effect" in (cref:ExpressionPurityMode.NoObservableSideEffect) covers:
///
/// - Method / constructor / delegate invocations.
/// - Assignments (which themselves return the new value).
/// - Property reads (a user property getter can do anything).
/// - Indexer reads (a CLR or user indexer is also a property getter).
/// - `await` and yield-style suspensions.
/// - Allocations (`new T()`, struct literals) and array / map literals.
/// - Block / spill-sequence expressions (already contain effects).
/// - Anything the analyzer does not recognise.
internal shared class SideEffectAnalyzer {
    /// Returns `true` when [`expression`](paramref) satisfies the requested
    /// purity [`mode`](paramref).
    /// @param expression The expression to classify.
    /// @param mode The purity contract required by the caller.
    /// @returns `true` when the expression is pure under [`mode`](paramref).
    func IsPure(expression BoundExpression?, mode ExpressionPurityMode) bool {
        if expression == nil {
            return mode == ExpressionPurityMode.NoObservableSideEffect
        }
        switch expression.Kind {
            case BoundNodeKind.LiteralExpression {
                return mode != ExpressionPurityMode.StableLocalRead
            }
            case BoundNodeKind.DefaultExpression {
                return mode is ExpressionPurityMode.NoObservableSideEffect or ExpressionPurityMode.TriviallyRepeatable
            }
            case BoundNodeKind.VariableExpression {
                return IsVariableReadPure((cast[BoundVariableExpression](expression)).Variable, mode)
            }
            case BoundNodeKind.TypeOfExpression,
            BoundNodeKind.SizeOfExpression,
            BoundNodeKind.FunctionPointerFromMethodExpression,
            BoundNodeKind.MethodGroupExpression,
            BoundNodeKind.ClrMethodGroupExpression,
            BoundNodeKind.ErrorExpression,
            BoundNodeKind.PatternOperandExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect
            }
            case BoundNodeKind.ConversionExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundConversionExpression](expression)).Expression, mode)
            }
            case BoundNodeKind.UnaryExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundUnaryExpression](expression)).Operand, mode)
            }
            case BoundNodeKind.BinaryExpression {
                if mode != ExpressionPurityMode.NoObservableSideEffect {
                    return false
                }
                let b = cast[BoundBinaryExpression](expression)
                return IsPure(b.Left, mode) && IsPure(b.Right, mode)
            }
            case BoundNodeKind.AddressOfExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundAddressOfExpression](expression)).Operand, mode)
            }
            case BoundNodeKind.ConditionalAddressExpression {
                if mode != ExpressionPurityMode.NoObservableSideEffect {
                    return false
                }
                // ADR-0061: conditional address-of is pure when all three
                // sub-expressions are pure — the lowering is a CIL branch
                // around two address-of forms, with no user-visible writes.
                let ca = cast[BoundConditionalAddressExpression](expression)
                return IsPure(ca.Condition, mode) &&
                    IsPure(ca.WhenTrueOperand, mode) &&
                    IsPure(ca.WhenFalseOperand, mode)
            }
            case BoundNodeKind.ConditionalExpression {
                if mode != ExpressionPurityMode.NoObservableSideEffect {
                    return false
                }
                // ADR-0062: a general ternary is pure when all three
                // sub-expressions are pure — the lowering is a CIL branch
                // around two value-producing arms.
                let c = cast[BoundConditionalExpression](expression)
                return IsPure(c.Condition, mode) && IsPure(c.WhenTrue, mode) && IsPure(c.WhenFalse, mode)
            }
            case BoundNodeKind.DereferenceExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundDereferenceExpression](expression)).Operand, mode)
            }
            case BoundNodeKind.FieldAccessExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundFieldAccessExpression](expression)).Receiver, mode)
            }
            case BoundNodeKind.TupleElementAccessExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundTupleElementAccessExpression](expression)).Receiver, mode)
            }
            case BoundNodeKind.LenExpression {
                return mode == ExpressionPurityMode.NoObservableSideEffect &&
                    IsPure((cast[BoundLenExpression](expression)).Operand, mode)
            }
            default {
                return false
            }
        }
    }

    /// Returns `true` when re-evaluating [`expression`](paramref)
    /// could observably change program behaviour (i.e. it is unsafe to
    /// duplicate at an emit-time re-emission point without first spilling
    /// it to a temp).
    /// @param expression The expression to classify, or `null`
    /// for an absent optional operand such as a static access's receiver;
    /// a null expression evaluates nothing and so has no side effects.
    /// @returns `true` if the expression has observable side effects.
    func HasObservableSideEffect(expression BoundExpression?) bool -> !IsPure(
        expression,
        ExpressionPurityMode.NoObservableSideEffect
    )

    private func IsVariableReadPure(variable VariableSymbol, mode ExpressionPurityMode) bool -> switch mode {
        case ExpressionPurityMode.NoObservableSideEffect, ExpressionPurityMode.HandlerCaptureLeaf: true
        // A readonly ref alias can still observe writes through another alias.
        case ExpressionPurityMode.StableLocalRead: variable is LocalVariableSymbol{
            IsReadOnly: true,
            RefKind: RefKind.None
        }
        case ExpressionPurityMode.TriviallyRepeatable: !(
            variable is LocalVariableSymbol l && l.RefKind != RefKind.None
        ) &&
            !(variable is ParameterSymbol p && p.RefKind != RefKind.None)
        default: false
    }
}
