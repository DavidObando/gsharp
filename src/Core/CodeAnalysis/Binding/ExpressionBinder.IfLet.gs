// <copyright file="ExpressionBinder.IfLet.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Generic

/// ```xmldoc
/// <content>
/// ADR-0151: the value-producing <c>if let</c> EXPRESSION. It combines the
/// ADR-0071 nullable-binding header (shared with the statement form through
/// <see cref="IfLetBindingSupport" />) with the ADR-0064 if-expression branch
/// typing rules, and lowers entirely into the existing
/// <see cref="BoundBlockExpression" /> / <see cref="BoundConditionalExpression" />
/// pair — no new bound-node kind, no emitter or interpreter special case.
/// </content>
/// ```
internal partial class ExpressionBinder {
    /// ADR-0151: binds
    /// `if let a = e [, let b = e2]* [&& guard] { value } else { value }`.
    /// @remarks The lowered shape for `if let a = e0, let b = e1 && g { T } else { F }` is shown below.
    ///
    /// ```
    /// ({ let a = e0 } → a != nil ? ({ let b = e1 } → b != nil ? g : false) : false)
    /// ? T
    /// : F
    /// ```
    ///
    /// Each initializer therefore sits inside the arm that is only reached once
    /// every earlier binding matched, which is what gives ADR-0151's
    /// left-to-right short-circuit both under the interpreter (a
    /// (cref:BoundConditionalExpression) evaluates only the selected arm)
    /// and under IL emit (it branches). A `&&` chain could NOT be
    /// used for the same purpose: `Evaluator.EvaluateBinaryExpression`
    /// evaluates both operands of a logical operator before combining them.
    ///
    /// The then/else branches each appear exactly ONCE in the produced tree.
    /// Reusing a single bound-node instance in two positions would alias the
    /// emitter's identity-keyed slot dictionaries (see
    /// `SlotDictionaryAliasingAssertionTests`), so the nesting is put in
    /// the CONDITION rather than duplicating the arms per binding.
    private func BindIfLetExpression(
        syntax IfLetExpressionSyntax,
        targetType TypeSymbol?,
        canBeVoid bool = false
    ) BoundExpression {
        // Issue #1238 parity with BindIfExpression: a bare branchy argument
        // awaiting its parameter target type defers a no-common-type failure
        // instead of reporting it. Consume the flag immediately so nested
        // sub-expressions bind normally.
        let deferOnFailure = targetType == nil && binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = false
        let diagMark = Diagnostics.Count
        let suppressionMark = Diagnostics.SuppressionCount
        // ADR-0151: `else` is mandatory in value position, exactly as for the
        // ADR-0064 if-expression (GS0276).
        if syntax.ElseExpression == nil {
            ReportIfExpressionMissingElseAtCut(syntax, syntax.IfKeyword)
            return BoundErrorExpression(nil)
        }
        return bindDeferrableConditional(
            syntax,
            deferOnFailure,
            () -> BindIfLetExpressionCore(syntax, targetType, canBeVoid, deferOnFailure, diagMark)
        )
    }

    private func BindIfLetExpressionCore(
        syntax IfLetExpressionSyntax,
        targetType TypeSymbol?,
        canBeVoid bool,
        deferOnFailure bool,
        diagMark int32
    ) BoundExpression {
        // Issue #4961 / ADR-0201: the bindings, the guard, and the branches
        // are bound through the header helper the STATEMENT form shares, so
        // scoping (then-region only, never the else branch), progressive
        // narrowing, and the guard rules cannot drift between the forms.
        let suppressionMark = Diagnostics.SuppressionCount
        let afterBindingInitializers = List[
            List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
        ]()
        var afterHeader List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]? = nil
        var guardEntryAliases HashSet[VariableSymbol]? = nil
        var guardTrueAliases HashSet[VariableSymbol]? = nil
        var thenArmExitFrame Dictionary[AccessPath, TypeSymbol]? = nil
        var postHeaderNarrowing StatementBinder.NarrowingBindSnapshot? = nil
        var trueExitNarrowing StatementBinder.NarrowingBindSnapshot? = nil
        let (clauses, guard_, whenTrueBound) = IfLetBindingSupport.BindHeader(
            binderCtx,
            syntax.Bindings,
            syntax.Guard,
            Diagnostics,
            conversions,
            bindTypeClause,
            (initializer ExpressionSyntax) -> {
                let initEntryAliases = GetCurrentExpressionCallableAliases()
                let boundInit = BindExpression(initializer)
                applyShortCircuitOperandEffects(initializer, boundInit, initEntryAliases)
                return boundInit
            },
            (identifier SyntaxToken, isReadOnly bool, type TypeSymbol) -> {
                afterBindingInitializers.Add(CaptureExpressionNarrowingFrames())
                return DeclareIfLetLocal(identifier, isReadOnly, type)
            },
            (guardSyntax ExpressionSyntax) -> {
                guardEntryAliases = GetCurrentExpressionCallableAliases()
                let boundGuard = BindExpression(guardSyntax, TypeSymbol.Bool)
                applyShortCircuitOperandEffects(guardSyntax, boundGuard, guardEntryAliases!!)
                ApplyConditionEffectsAndHeaderAliases(guardSyntax, boundGuard)
                return boundGuard
            },
            (boundGuard BoundExpression) -> {
                let classified = ClassifyConditionalNarrowing(boundGuard, guardEntryAliases)
                guardTrueAliases = classified.WhenTrueAliases
                return classified.WhenTrue
            },
            () -> {
                afterHeader = CaptureExpressionNarrowingFrames()
                postHeaderNarrowing = CaptureNarrowingBindSnapshot()
                let savedStatementAliases = getCallableAliases()
                let initialAliases = HashSet[VariableSymbol](guardTrueAliases ?? GetCurrentExpressionCallableAliases())
                setCallableAliases(initialAliases)
                let topFrame = binderCtx.NarrowedVariables[binderCtx.NarrowedVariables.Count - 1]
                nextExpressionFrameId += 1
                let id = nextExpressionFrameId
                expressionNarrowingFrames.Add((id, topFrame, initialAliases, savedStatementAliases))
                try {
                    let prevDefer = binderCtx.DeferTargetlessConditional
                    if deferOnFailure && targetType == nil {
                        this.binderCtx.DeferTargetlessConditional = true
                    }
                    var bound BoundExpression
                    try {
                        bound = BindBlockExpressionValue(syntax.ThenBlock, canBeVoid, targetType)
                    } finally {
                        this.binderCtx.DeferTargetlessConditional = prevDefer
                    }
                    ApplySubExpressionNarrowingEffects(syntax.ThenBlock, bound)
                    trueExitNarrowing = CaptureNarrowingBindSnapshot()
                    RestoreNarrowingBindSnapshot(postHeaderNarrowing!!)
                    return bound
                } finally {
                    if topFrame.Count > 0 {
                        thenArmExitFrame = Dictionary[AccessPath, TypeSymbol](topFrame.Entries)
                    }
                    expressionNarrowingFrames.RemoveAt(expressionNarrowingFrames.Count - 1)
                    if HasActiveExpressionNarrowings() {
                        setCallableAliases(GetCurrentExpressionCallableAliases())
                    } else {
                        setCallableAliases(savedStatementAliases)
                    }
                }
            },
            syntax.ThenBlock,
            (clauseSyntax IfLetBindingClauseSyntax, bound IfLetBindingSupport.BoundIfLetBinding) -> {
                ApplyConditionEffectsAndHeaderAliases(clauseSyntax.Initializer, bound.Initializer)
            }
        )
        var whenTrue = whenTrueBound
        var anyInvalid = false
        for clause in clauses {
            if !clause.Binding.IsValid {
                anyInvalid = true
            }
        }
        let postConditionNarrowing = postHeaderNarrowing ?? CaptureNarrowingBindSnapshot()
        // Bound AFTER the binding scope/frame is popped: the else branch never
        // sees the bindings.
        TruncateBranchSiblingExpressions(afterHeader)
        var thenExit = CaptureExpressionNarrowingFrames()
        RestoreExpressionNarrowingFrames(afterHeader)
        for initExit in afterBindingInitializers {
            MergeBranchExpressionNarrowingFrames(initExit)
        }
        var whenFalse = BindIfLetElseBranch(syntax.ElseExpression!!, canBeVoid, targetType, deferOnFailure)
        ApplySubExpressionNarrowingEffects(syntax.ElseExpression!!, whenFalse)
        let falseExitNarrowing = CaptureNarrowingBindSnapshot()
        TruncateBranchSiblingExpressions(afterHeader)
        let falseExit = CaptureExpressionNarrowingFrames()
        let thenCompletes = whenTrue.Type != TypeSymbol.Never
        let falseCompletes = whenFalse.Type != TypeSymbol.Never
        JoinConditionalBranchExpressionNarrowingFrames(thenExit, falseExit, thenCompletes, falseCompletes)
        JoinBranchNarrowingSnapshots(
            whenTrue.Type,
            trueExitNarrowing ?? postConditionNarrowing,
            whenFalse.Type,
            falseExitNarrowing
        )
        if deferOnFailure &&
            !anyInvalid &&
            clauses.Length > 0 &&
            guard_ is not BoundErrorExpression &&
            (
                IsDeferredBranchyArgumentPlaceholder(whenTrue, out _) ||
                    IsDeferredBranchyArgumentPlaceholder(whenFalse, out _) ||
                    GetUntypedDefaultSyntax(whenTrue) != nil ||
                    GetUntypedDefaultSyntax(whenFalse) != nil
            ) &&
            (whenTrue is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(whenTrue, out _)) &&
            (whenFalse is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(whenFalse, out _)) {
            Diagnostics.TruncateTo(diagMark)
            Diagnostics.RestoreSuppressionsTo(suppressionMark)
            return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
        }
        if anyInvalid ||
            clauses.Length == 0 ||
            guard_ is BoundErrorExpression ||
            whenTrue is BoundErrorExpression ||
            whenFalse is BoundErrorExpression {
            return FailedIfLet(clauses, guard_, whenTrue, whenFalse)
        }
        let condition = IfLetBindingSupport.BuildShortCircuitCondition(clauses, 0, guard_)
        if IsVoidInDiscardedPosition(canBeVoid, []BoundExpression{whenTrue, whenFalse}) {
            // ADR-0202: the void if-let, as for the plain if-expression.
            return BoundConditionalExpression(
                nil,
                condition,
                DiscardValue(whenTrue),
                DiscardValue(whenFalse),
                TypeSymbol.Void
            )
        }
        TryAdaptConditionalIntegerLiteralArm(&whenTrue, &whenFalse)
        if targetType == nil {
            whenTrue = UnwrapSynthesizedRefDelegateBranch(whenTrue)
            whenFalse = UnwrapSynthesizedRefDelegateBranch(whenFalse)
        }
        if !TryMaterializeConditionalDefaults(&whenTrue, &whenFalse, targetType) {
            return FailedIfLet(clauses, guard_, whenTrue, whenFalse)
        }
        var resultType TypeSymbol? = ComputeConditionalResultType(whenTrue.Type, whenFalse.Type, targetType)
        if !binderCtx.ValidateSourceNullableResult(
            resultType,
            syntax.IfKeyword.Location,
            []TypeSymbol{whenTrue.Type, whenFalse.Type, targetType ?? TypeSymbol.Error}
        ) {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            return FailedIfLet(clauses, guard_, whenTrue, whenFalse)
        }
        if targetType == nil {
            resultType = MaterializeSynthesizedRefDelegateResultType(resultType, []BoundExpression{whenTrue, whenFalse})
        }
        if resultType == nil {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            ReportConditionalNoCommonResultTypeAtCut(syntax, whenTrue.Type?.Name ?? "?", whenFalse.Type?.Name ?? "?")
            return FailedIfLet(clauses, guard_, whenTrue, whenFalse)
        }
        RestoreExpressionNarrowingFrames(thenExit)
        let convertedTrue = ConvertConditionalBranchWithNarrowing(
            BranchValueLocation(syntax.ThenBlock),
            whenTrue,
            resultType,
            thenArmExitFrame,
            PatternVariables.Classify(guard_).WhenTrue
        )
        thenExit = CaptureExpressionNarrowingFrames()
        RestoreExpressionNarrowingFrames(falseExit)
        let convertedFalse = ConvertConditionalBranch(
            BranchValueLocation(syntax.ElseExpression!!),
            whenFalse,
            resultType
        )
        let finalFalseExit = CaptureExpressionNarrowingFrames()
        JoinConditionalBranchExpressionNarrowingFrames(thenExit, finalFalseExit, thenCompletes, falseCompletes)
        if convertedTrue is BoundErrorExpression || convertedFalse is BoundErrorExpression {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            return FailedIfLet(clauses, guard_, whenTrue, whenFalse)
        }
        return BoundConditionalExpression(nil, condition, convertedTrue, convertedFalse, resultType)
    }

    private func FailedIfLet(
        clauses System.Collections.Immutable.ImmutableArray[IfLetBindingSupport.BoundIfLetClause],
        guard_ BoundExpression?,
        whenTrue BoundExpression,
        whenFalse BoundExpression
    ) BoundErrorExpression {
        let error = BoundErrorExpression.WithFailedOperands(whenTrue, whenFalse)
        if !clauses.IsDefaultOrEmpty {
            let declarations = System.Collections.Immutable.ImmutableArray.CreateBuilder[BoundStatement](clauses.Length)
            for clause in clauses {
                declarations.Add(
                    BoundVariableDeclaration(clause.Syntax, clause.Binding.Variable, clause.Binding.Initializer)
                )
            }
            error.KeepStatements(declarations.MoveToImmutable())
        }
        if guard_ != nil {
            error.KeepOperands(guard_)
        }
        return error
    }

    private func DeclareIfLetLocal(identifier SyntaxToken, isReadOnly bool, type TypeSymbol) VariableSymbol {
        if bindLocalVariable != nil {
            return bindLocalVariable(identifier, isReadOnly, type)
        }
        let fallback = LocalVariableSymbol(identifier.ValueText ?? "?", isReadOnly, type, declaringSyntax: identifier)
        $scope.TryDeclareVariable(fallback)
        return fallback
    }

    /// Binds the branch after `else`: a chained `else if` /
    /// `else if let`, or a plain block expression. Delegates to the
    /// ADR-0064 helper, which already recognises both chain kinds.
    private func BindIfLetElseBranch(
        elseSyntax ExpressionSyntax,
        canBeVoid bool,
        targetType TypeSymbol? = nil,
        deferOnFailure bool = false
    ) BoundExpression -> BindIfExpressionElseBranch(elseSyntax, canBeVoid, targetType, deferOnFailure)
}
