// <copyright file="CSharpToGSharpTranslator.ControlFlow.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import Microsoft.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        /// Lowers a `while`/`do-while` whose condition carries an
        /// `is`-pattern clause that would otherwise duplicate a side-effecting
        /// scrutinee or leak a binder the G# loop body cannot see (issue #914).
        ///
        /// C# allows a loop condition such as
        /// `M(out var n) is Frame child and not EmptyFrame`, binding
        /// `child`/`n` for the loop body. G# has no `and`/`not`
        /// pattern combinators (only `&&`/`!`), so the combinator
        /// lowering re-emits the scrutinee per sub-test — re-running the call and
        /// re-declaring `out var n` (→ GS0102). Pattern/out-var bindings
        /// that cannot use native `while let` are also invisible in an
        /// ordinary G# `while` body (GS0125).
        ///
        /// The condition is split on its top-level `&&` clauses. The
        /// leading side-effect-free clauses stay the real loop condition; from the
        /// first clause that binds or duplicates a side-effecting scrutinee onward,
        /// each clause is hoisted to the top of the loop body — the scrutinee
        /// evaluated once into a local, the remaining must-hold tests converted to
        /// `if !test { break }` guards:
        /// ```
        /// while a && b && M(out var n) is Frame child and not EmptyFrame { … }
        /// // becomes
        /// while a && b {
        /// let child = M(out var n)
        /// if child is EmptyFrame { break }
        /// …
        /// }
        /// ```
        /// Returns `false` (keep the plain `while cond { }`
        /// form) when no clause needs hoisting, so simple loops are unaffected.
        private func TryTranslateLoopWithConditionHoist(
            condition ExpressionSyntax,
            bodyStatement StatementSyntax,
            isDoWhile bool,
            out result IReadOnlyList[GStatement]?
        ) bool {
            result = nil
            // ADR-0166: a loop condition whose designations are native pattern
            // variables stays a plain `for cond { }`; the body sees the
            // when-true variables directly.
            if !this.ClauseRequiresOutPredeclaration(condition) && this.ConditionUsesNativePatternVariables(condition) {
                return false
            }
            if !isDoWhile && this.TryBuildWhileLetLoop(condition, bodyStatement, out var whileLet) {
                result = whileLet
                return true
            }
            if !this.TryBuildHoistedLoopCondition(
                condition,
                out var loopCondition,
                out var hoisted,
                out var hoistsAssignment,
                isDoWhile
            ) {
                return false
            }
            if isDoWhile && hoistsAssignment && BodyContainsOwnLoopContinue(bodyStatement) {
                // The tail-appended hoist runs where C# evaluates `cond` — AFTER the
                // body. But G# `do`/`while` lowers `continue` to a goto that lands
                // right after the whole body (ADR-0070's continueLabel), which is
                // now past the hoisted tail too. A `continue` targeting this loop
                // would therefore skip the hoisted assignment/break-guard, silently
                // re-using a stale value instead of re-evaluating it (issue #1723).
                // Plain `while` is unaffected: its hoist leads the body, so
                // `continue` re-enters it on the next iteration.
                this.context.ReportUnsupported(
                    condition,
                    "assignment inside a short-circuited '&&'/'||' operand or a conditional ('?:') branch has no side-effect-preserving G# lowering yet (issue #1723)."
                )
                return false
            }
            var originalBody = this.TranslateStatementAsBlock(bodyStatement)
            let bodyStatements = List[GStatement]()
            if isDoWhile {
                // C# `do { body } while (cond)` evaluates `cond` AFTER the body runs,
                // so the hoisted assignment/break-guard must trail the body (not lead
                // it), or the first body iteration would observe a write that hasn't
                // happened yet (issue #1723).
                let hasOwnContinue = BodyContainsOwnLoopContinue(bodyStatement)
                if hasOwnContinue {
                    let continueLabel = this.SyntheticLabelName("doContinue", condition)
                    originalBody = cast[BlockStatement](
                        this.RewriteOwnLoopContinue(
                            bodyStatement,
                            originalBody,
                            Array.Empty[GStatement](),
                            GotoStatement(continueLabel)
                        )
                    )
                    bodyStatements.Add(originalBody)
                    bodyStatements.Add(LabeledStatement(continueLabel, BlockStatement(hoisted!!)))
                } else {
                    bodyStatements.Add(originalBody)
                    bodyStatements.Add(BlockStatement(hoisted!!))
                }
            } else {
                bodyStatements.AddRange(hoisted!!)
                bodyStatements.AddRange(originalBody.Statements)
            }
            let body = BlockStatement(bodyStatements)
            result = if isDoWhile {
                []GStatement{DoWhileStatement(body, GuardBlockCondition(loopCondition!!))}
            } else {
                []GStatement{WhileStatement(GuardBlockCondition(loopCondition!!), body)}
            }
            return true
        }

        /// Splits [`condition`](paramref) into its top-level `&&` clauses and,
        /// if any clause needs hoisting (an `is`-pattern requiring a scrutinee
        /// local, or a value-position assignment), returns the leading
        /// side-effect-free clauses as [`loopCondition`](paramref) and the
        /// rest as body-prologue [`hoisted`](paramref) statements (a scrutinee
        /// local / hoisted assignment plus `if !test { break }` guards) — shared by
        /// `while`, `do`/`while`, and `for` loop translation (issue #914, #1723).
        /// Returns `false` (no hoisting needed) when every clause is plain.
        private func TryBuildHoistedLoopCondition(
            condition ExpressionSyntax?,
            out loopCondition GExpression?,
            out hoisted List[GStatement]?,
            out hoistsAssignment bool,
            isDoWhile bool = false
        ) bool {
            loopCondition = nil
            hoisted = nil
            hoistsAssignment = false
            let clauses = List[ExpressionSyntax]()
            FlattenAndClauses(condition, clauses)
            var firstHoist = -1
            for var i = 0; i < clauses.Count; i++ {
                if this.ClauseRequiresConditionHoist(clauses[i]) {
                    firstHoist = i
                    break
                }
            }
            if firstHoist < 0 {
                return false
            }
            if isDoWhile {
                firstHoist = 0
            }
            for var i = firstHoist; i < clauses.Count; i++ {
                if ClauseContainsAssignment(clauses[i]) {
                    hoistsAssignment = true
                    break
                }
            }
            // The leading side-effect-free clauses remain the real loop condition.
            var combined GExpression? = nil
            for var i = 0; i < firstHoist; i++ {
                let clause GExpression? = this.TranslateExpression(clauses[i])
                combined = if combined == nil {
                    clause
                } else {
                    cast[GExpression](BinaryExpression(combined, "&&", clause))
                }
            }
            combined ??= LiteralExpression.Bool(true)
            // The remaining clauses hoist to the top of the loop body as a single
            // scrutinee evaluation / assignment plus `if !test { break }` guards.
            let prologue = List[GStatement]()
            for var i = firstHoist; i < clauses.Count; i++ {
                this.HoistLoopConditionClause(clauses[i], prologue)
            }
            loopCondition = combined
            hoisted = prologue
            return true
        }

        // A loop-condition clause needs hoisting when it declares an `out var`
        // more than once (GS0102), or binds a pattern variable the G# loop body
        // cannot see (GS0125); or when it contains one of the few assignment
        // shapes that still lacks a native value-position form.
        private func ClauseRequiresConditionHoist(clause ExpressionSyntax) bool {
            return (
                UnwrapLogicalNot(clause, out _) is IsPatternExpressionSyntax isPattern &&
                    (
                        (
                            PatternIntroducesBinding(isPattern.Pattern) &&
                                !this.ConditionUsesNativePatternVariables(GetConditionRoot(isPattern))
                        ) ||
                            ExpressionDeclaresOutVar(isPattern.Expression)
                    )
            ) ||
                ClauseContainsAssignment(clause) ||
                this.ClauseRequiresOutPredeclaration(clause)
        }

        private func ClauseRequiresOutPredeclaration(clause ExpressionSyntax?) bool {
            if clause == nil {
                return false
            }
            for single in EagerExecutionNodes(clause).OfType[SingleVariableDesignationSyntax]() {
                if this.context.GetDeclaredSymbol(single) is ILocalSymbol local &&
                    this.OutDeclarationRequiresPredeclaration(single, local) {
                    return true
                }
            }
            return false
        }

        // Emits the fallback statements for a loop-condition clause that still
        // needs body scope: deconstruction assignments and binding patterns.
        private func HoistLoopConditionClause(clause ExpressionSyntax, into List[GStatement]) {
            // Any spill hoisted while translating `clause` (issue #1731 — e.g. a
            // non-trivial pattern scrutinee nested inside the
            // condition) must land in `into`, which runs at the START of each loop
            // iteration — NOT in the enclosing loop STATEMENT's own prologue (that
            // would evaluate the operand once, before the loop, instead of once
            // per iteration as C# does).
            let outerSpillPrologue List[GStatement]? = this.state.PendingSpillPrologue
            let outerOutDeclarations List[GStatement]? = this.state.FunctionArgumentOutDeclarations
            this.state.PendingSpillPrologue = into
            this.state.FunctionArgumentOutDeclarations = into
            try {
                this.HoistLoopConditionClauseCore(clause, into)
            } finally {
                this.state.PendingSpillPrologue = outerSpillPrologue
                this.state.FunctionArgumentOutDeclarations = outerOutDeclarations
            }
        }

        private func HoistLoopConditionClauseCore(clause ExpressionSyntax, into List[GStatement]) {
            if UnwrapLogicalNot(clause, out var negated) is not IsPatternExpressionSyntax isPattern {
                let replacements = List[ExpressionSyntax]()
                let embedded = this.HoistAssignmentsInOrder(clause, includeSelf: true, into, replacements)
                if embedded.Count == 0 {
                    into.Add(BreakIf(Negate(this.TranslateExpression(clause))))
                    return
                }
                try {
                    into.Add(BreakIf(Negate(this.TranslateExpression(clause))))
                } finally {
                    this.ReleaseHoistedAssignments(embedded, replacements)
                }
                return
            }
            this.BeginRecordPatternDecision(isPattern)
            let receiver GExpression? = this.TranslateExpression(isPattern.Expression)
            let scrutineeType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                isPattern.Expression,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let scrutineeIsNullable = this.IsNullableIfLetReceiver(isPattern.Expression) ||
                this.IsGSharpNullablePatternReceiver(receiver)
            // The hoist local reuses a top-level binder's name when present (so body
            // references to that binder print as the hoist local); otherwise a fresh
            // synthetic name is used.
            let wholeValueBinders = HashSet[ILocalSymbol](
                this.EnumerateWholeValuePatternBinders(isPattern.Pattern, negated),
                SymbolEqualityComparer.Default
            )
            let whenTrueBinders = HashSet[ILocalSymbol](
                this.EnumerateWhenTruePatternBinders(isPattern.Pattern, negated),
                SymbolEqualityComparer.Default
            )
            let mainBinder ILocalSymbol? = this.FindMainPatternBinder(isPattern.Pattern, negated)
            let binding = if mainBinder != nil && this.IsLocalReassigned(mainBinder) {
                BindingKind.Var
            } else {
                BindingKind.Let
            }
            let deferScrutineeCapture = this.PatternReceiverCanBeDuplicated(isPattern.Expression, receiver) &&
                this.PatternScrutineeMayChangeDuringMatch(isPattern)
            let separateMainBinder = mainBinder != nil &&
                (
                    deferScrutineeCapture ||
                        (
                            (!(!negated && isPattern.Pattern is VarPatternSyntax)) &&
                                (
                                    wholeValueBinders.Count > 1 ||
                                        binding == BindingKind.Var ||
                                        this.ShouldPromoteToNullableReference(mainBinder) ||
                                        scrutineeIsNullable ||
                                        !IsAssignableNonNull(
                                            scrutineeType,
                                            TranslationContext.GetRawCSharpLocalType(
                                                mainBinder,
                                                RawRoslynTypeReason.SyntaxDispatch
                                            )
                                        )
                                )
                        )
                )
            var idExpr GExpression
            if deferScrutineeCapture {
                idExpr = receiver!!
            } else {
                var hoistName string?
                if mainBinder != nil && !separateMainBinder {
                    hoistName = this.EmittedName(mainBinder, mainBinder.Name)
                } else {
                    hoistName = this.AllocateScopedSynthesizedLocalName("scrutinee", clause)
                }
                let hoistBinding = if separateMainBinder { BindingKind.Let } else { binding }
                var hoistType GTypeReference? = nil
                if !separateMainBinder && mainBinder != nil && this.InferredLocalDeclarationIsNullable(mainBinder) {
                    hoistType = MakeNullable(
                        this.PromoteIfUsedAsNullable(
                            this.typeMapper.MapExplicitType(
                                TranslationContext.GetRawCSharpLocalType(
                                    mainBinder,
                                    RawRoslynTypeReason.SyntaxDispatch
                                ),
                                this.context,
                                clause.GetLocation()
                            ),
                            mainBinder
                        )
                    )
                    this.InvalidateLocalPromotedValue(mainBinder)
                    if hoistType != nil {
                        this.state.EmittedLocalTypeClauses.Add(mainBinder)
                        if hoistType.IsNullable {
                            this.state.HoistedNullableGuardLocals.Add(mainBinder)
                        }
                    }
                    this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(
                        mainBinder,
                        hoistType != nil && hoistType.IsNullable
                    )
                    this.RecordEmittedLocalNullability(mainBinder, hoistType, nil, nil)
                }
                into.Add(LocalDeclarationStatement(hoistBinding, hoistName, type: hoistType, initializer: receiver))
                idExpr = IdentifierExpression(hoistName)
            }
            if scrutineeIsNullable {
                this.state.GSharpNullablePatternReceivers.Add(idExpr)
            }
            // Any secondary whole-value binder prints as the hoist local inside the body.
            for binder in wholeValueBinders {
                if !SymbolEqualityComparer.Default.Equals(binder, mainBinder) {
                    this.state.PatternBindings[binder] = idExpr
                }
            }
            let guards = List[GStatement]()
            this.EmitMustHoldGuards(
                idExpr,
                scrutineeType,
                scrutineeIsNullable,
                isPattern.Pattern,
                if separateMainBinder { default(ILocalSymbol?) } else { mainBinder },
                guards,
                negated,
                if deferScrutineeCapture { isPattern.Expression } else { default(ExpressionSyntax?) }
            )
            into.AddRange(this.RecordPatternCacheResets(isPattern))
            into.AddRange(guards)
            if separateMainBinder && mainBinder != nil {
                this.state.PatternBindings.TryGetValue(mainBinder, out var mainReplacement)
                this.state.PatternBindings.Remove(mainBinder)
                var sourceExpr GExpression = mainReplacement ?? idExpr
                if scrutineeIsNullable &&
                    sourceExpr is NonNullAssertionExpression nonNullSource &&
                    ExpressionReferencesIdentifier(nonNullSource.Operand, idExpr) {
                    sourceExpr = nonNullSource.Operand
                }
                let binderSyntax = mainBinder.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                let binderSymbolType = if !scrutineeIsNullable && binderSyntax?.Parent !is VarPatternSyntax {
                    NullabilityImportAdapter.WithDeclaredNonNull(
                        TranslationContext.GetRawCSharpLocalType(mainBinder, RawRoslynTypeReason.SyntaxDispatch)
                    )
                } else {
                    TranslationContext.GetRawCSharpLocalType(mainBinder, RawRoslynTypeReason.SyntaxDispatch)
                }
                let binderName = this.EmittedName(mainBinder, mainBinder.Name)
                var binderType = this.PromoteIfUsedAsNullable(
                    this.typeMapper.MapExplicitType(binderSymbolType, this.context, clause.GetLocation()),
                    mainBinder
                )
                if binderType != nil &&
                    !binderType.IsNullable &&
                    CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(
                        TranslationContext.GetRawCSharpLocalType(mainBinder, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    (
                        (
                            deferScrutineeCapture &&
                                scrutineeIsNullable &&
                                ExpressionReferencesIdentifier(sourceExpr, idExpr)
                        ) ||
                            (
                                binderSyntax?.Parent is VarPatternSyntax &&
                                    (
                                        this.InferredLocalDeclarationIsNullable(mainBinder) ||
                                            scrutineeIsNullable ||
                                            !this.TryGetVarCaptureStaticNonNull(mainBinder, out var mainVarIsNonNull) ||
                                            !mainVarIsNonNull
                                    )
                            )
                    ) {
                    binderType = MakeNullable(binderType)
                }
                this.InvalidateLocalPromotedValue(mainBinder)
                if binderType != nil {
                    this.state.EmittedLocalTypeClauses.Add(mainBinder)
                    if binderType.IsNullable {
                        this.state.HoistedNullableGuardLocals.Add(mainBinder)
                    }
                }
                this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(
                    mainBinder,
                    binderType != nil && binderType.IsNullable
                )
                this.RecordEmittedLocalNullability(mainBinder, binderType, nil, nil)
                let binderInit GExpression = if TranslationContext
                    .GetRawCSharpLocalType(mainBinder, RawRoslynTypeReason.SyntaxDispatch)
                    .IsValueType &&
                    scrutineeType?.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T &&
                    !SymbolEqualityComparer.Default.Equals(
                        scrutineeType,
                        TranslationContext.GetRawCSharpLocalType(mainBinder, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    binderType != nil {
                    cast[GExpression](ConversionExpression(binderType, sourceExpr, isCheckedReferenceCast: true))
                } else {
                    cast[GExpression](sourceExpr)
                }
                into.Add(LocalDeclarationStatement(binding, binderName, binderType, binderInit))
            }
            for nestedBinder in this.EnumeratePatternBinders(isPattern.Pattern) {
                if !whenTrueBinders.Contains(nestedBinder) {
                    this.state.PatternBindings.Remove(nestedBinder)
                    continue
                }
                if SymbolEqualityComparer.Default.Equals(nestedBinder, mainBinder) ||
                    !this.state.PatternBindings.TryGetValue(nestedBinder, out var projectedInit) {
                    continue
                }
                this.state.PatternBindings.Remove(nestedBinder)
                if wholeValueBinders.Contains(nestedBinder) &&
                    scrutineeIsNullable &&
                    projectedInit is NonNullAssertionExpression nonNullProjected &&
                    ExpressionReferencesIdentifier(nonNullProjected.Operand, idExpr) {
                    projectedInit = nonNullProjected.Operand
                }
                let nestedSyntax = nestedBinder.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                let nestedSymbolType = if wholeValueBinders.Contains(nestedBinder) &&
                    !scrutineeIsNullable &&
                    nestedSyntax?.Parent !is VarPatternSyntax {
                    NullabilityImportAdapter.WithDeclaredNonNull(
                        TranslationContext.GetRawCSharpLocalType(nestedBinder, RawRoslynTypeReason.SyntaxDispatch)
                    )
                } else {
                    TranslationContext.GetRawCSharpLocalType(nestedBinder, RawRoslynTypeReason.SyntaxDispatch)
                }
                let nestedBinding = if this.IsLocalReassigned(nestedBinder) { BindingKind.Var } else { BindingKind.Let }
                let nestedName = this.EmittedName(nestedBinder, nestedBinder.Name)
                var nestedType = this.PromoteIfUsedAsNullable(
                    this.typeMapper.MapExplicitType(nestedSymbolType, this.context, clause.GetLocation()),
                    nestedBinder
                )
                if nestedType != nil &&
                    !nestedType.IsNullable &&
                    CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(
                        TranslationContext.GetRawCSharpLocalType(nestedBinder, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    (
                        (
                            wholeValueBinders.Contains(nestedBinder) &&
                                deferScrutineeCapture &&
                                scrutineeIsNullable &&
                                ExpressionReferencesIdentifier(projectedInit, idExpr)
                        ) ||
                            (
                                nestedSyntax?.Parent is VarPatternSyntax &&
                                    (
                                        this.InferredLocalDeclarationIsNullable(nestedBinder) ||
                                            (wholeValueBinders.Contains(nestedBinder) && scrutineeIsNullable) ||
                                            this.state.StoredPatternCaptures.Contains(projectedInit) ||
                                            !this.TryGetVarCaptureStaticNonNull(nestedBinder, out var varIsNonNull) ||
                                            !varIsNonNull
                                    )
                            )
                    ) {
                    nestedType = MakeNullable(nestedType)
                }
                this.InvalidateLocalPromotedValue(nestedBinder)
                if nestedType != nil {
                    this.state.EmittedLocalTypeClauses.Add(nestedBinder)
                    if nestedType.IsNullable {
                        this.state.HoistedNullableGuardLocals.Add(nestedBinder)
                    }
                }
                this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(
                    nestedBinder,
                    nestedType != nil && nestedType.IsNullable
                )
                this.RecordEmittedLocalNullability(nestedBinder, nestedType, nil, nil)
                let nestedInit GExpression = if wholeValueBinders.Contains(nestedBinder) &&
                    TranslationContext
                        .GetRawCSharpLocalType(nestedBinder, RawRoslynTypeReason.SyntaxDispatch)
                        .IsValueType &&
                    scrutineeType?.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T &&
                    !SymbolEqualityComparer.Default.Equals(
                        scrutineeType,
                        TranslationContext.GetRawCSharpLocalType(nestedBinder, RawRoslynTypeReason.SyntaxDispatch)
                    ) &&
                    nestedType != nil {
                    cast[GExpression](ConversionExpression(nestedType, projectedInit, isCheckedReferenceCast: true))
                } else {
                    projectedInit
                }
                into.Add(LocalDeclarationStatement(nestedBinding, nestedName, nestedType, nestedInit))
            }
        }

        // Converts a must-hold pattern over the already-hoisted `idExpr` into a list
        // of `if !test { break }` guards. An `and` combinator splits into one guard
        // per side; a `not P` breaks when `P` matches; the main binder whose static
        // type already satisfies its type test is a bind-only (no guard).
        private func EmitMustHoldGuards(
            idExpr GExpression,
            scrutineeType ITypeSymbol?,
            scrutineeIsNullable bool,
            pattern PatternSyntax,
            mainBinder ILocalSymbol?,
            into List[GStatement],
            negated bool = false,
            scrutineeSyntax ExpressionSyntax? = nil
        ) {
            switch pattern {
                case parenthesized is ParenthesizedPatternSyntax {
                    this.EmitMustHoldGuards(
                        idExpr,
                        scrutineeType,
                        scrutineeIsNullable,
                        parenthesized.Pattern,
                        mainBinder,
                        into,
                        negated,
                        scrutineeSyntax
                    )
                    return
                }
                case notPattern is UnaryPatternSyntax when notPattern.IsKind(SyntaxKind.NotPattern) {
                    this.EmitMustHoldGuards(
                        idExpr,
                        scrutineeType,
                        scrutineeIsNullable,
                        notPattern.Pattern,
                        mainBinder,
                        into,
                        !negated,
                        scrutineeSyntax
                    )
                    return
                }
                case binaryPattern is BinaryPatternSyntax
                    when(
                        (!negated && binaryPattern.OperatorToken.IsKind(SyntaxKind.AndKeyword)) ||
                            (negated && binaryPattern.OperatorToken.IsKind(SyntaxKind.OrKeyword))
                    ) &&
                        scrutineeSyntax == nil {
                    this.EmitMustHoldGuards(
                        idExpr,
                        scrutineeType,
                        scrutineeIsNullable,
                        binaryPattern.Left,
                        mainBinder,
                        into,
                        negated,
                        scrutineeSyntax
                    )
                    this.EmitMustHoldGuards(
                        idExpr,
                        scrutineeType,
                        scrutineeIsNullable,
                        binaryPattern.Right,
                        mainBinder,
                        into,
                        negated,
                        scrutineeSyntax
                    )
                    return
                }
                case VarPatternSyntax{Designation: SingleVariableDesignationSyntax single}
                    when !negated &&
                        mainBinder != nil &&
                        SymbolEqualityComparer.Default.Equals(this.context.GetDeclaredSymbol(single), mainBinder) {
                    return
                }
                case declaration is DeclarationPatternSyntax
                    when !negated &&
                        this.IsBindOnlyMainBinder(declaration, scrutineeType, scrutineeIsNullable, mainBinder) {
                    // The main binder whose static type already satisfies the test is
                    // a non-null bind (e.g. a method returning a non-null `Frame`); no
                    // guard is needed and the binder prints as the hoist local.
                    return
                }
                case declaration is DeclarationPatternSyntax {
                    let typeTest = this.BuildTypeTestExpression(idExpr, declaration.Type, declaration)
                    into.Add(BreakIf(if negated { typeTest } else { Negate(typeTest) }))
                    return
                }
                default {
                    let patternTest = this.TranslatePatternTest(idExpr, pattern, scrutineeType, scrutineeSyntax)
                    into.Add(BreakIf(if negated { patternTest } else { Negate(patternTest) }))
                    return
                }
            }
        }

        // True when `declaration` binds the hoist local and the scrutinee's static
        // type already (non-nullably) satisfies the declared type — so the type test
        // is statically true and the pattern is a pure binding.
        private func IsBindOnlyMainBinder(
            declaration DeclarationPatternSyntax,
            scrutineeType ITypeSymbol?,
            scrutineeIsNullable bool,
            mainBinder ILocalSymbol?
        ) bool {
            if scrutineeIsNullable ||
                mainBinder == nil ||
                declaration.Designation is not SingleVariableDesignationSyntax single ||
                this.context.GetDeclaredSymbol(single) is not ILocalSymbol symbol ||
                !SymbolEqualityComparer.Default.Equals(symbol, mainBinder) {
                return false
            }
            let target ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                declaration.Type,
                RawRoslynTypeReason.SyntaxDispatch
            )
            return IsAssignableNonNull(scrutineeType, target)
        }

        private func FindMainPatternBinder(pattern PatternSyntax, negated bool = false) ILocalSymbol? -> this
            .EnumerateWholeValuePatternBinders(pattern, negated)
            .FirstOrDefault()

        private func EnumerateWholeValuePatternBinders(pattern PatternSyntax, negated bool = false) sequence[
            ILocalSymbol
        ] {
            switch pattern {
                case parenthesized is ParenthesizedPatternSyntax {
                    for binder in this.EnumerateWholeValuePatternBinders(parenthesized.Pattern, negated) {
                        yield binder
                    }
                }
                case notPattern is UnaryPatternSyntax when notPattern.IsKind(SyntaxKind.NotPattern) {
                    for binder in this.EnumerateWholeValuePatternBinders(notPattern.Pattern, !negated) {
                        yield binder
                    }
                }
                case binaryPattern is BinaryPatternSyntax
                    when(
                        (!negated && binaryPattern.OperatorToken.IsKind(SyntaxKind.AndKeyword)) ||
                            (negated && binaryPattern.OperatorToken.IsKind(SyntaxKind.OrKeyword))
                    ) {
                    for binder in this.EnumerateWholeValuePatternBinders(binaryPattern.Left, negated) {
                        yield binder
                    }
                    for binder in this.EnumerateWholeValuePatternBinders(binaryPattern.Right, negated) {
                        yield binder
                    }
                }
                case DeclarationPatternSyntax{Designation: SingleVariableDesignationSyntax single} when !negated {
                    if this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                }
                case VarPatternSyntax{Designation: SingleVariableDesignationSyntax single} when !negated {
                    if this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                }
                case RecursivePatternSyntax{Designation: SingleVariableDesignationSyntax single} when !negated {
                    if this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                }
                case ListPatternSyntax{Designation: SingleVariableDesignationSyntax single} when !negated {
                    if this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                }
                default { }
            }
        }

        private func EnumerateWhenTruePatternBinders(pattern PatternSyntax?, negated bool = false) sequence[
            ILocalSymbol
        ] {
            switch pattern {
                case parenthesized is ParenthesizedPatternSyntax {
                    for binder in this.EnumerateWhenTruePatternBinders(parenthesized.Pattern, negated) {
                        yield binder
                    }
                }
                case notPattern is UnaryPatternSyntax when notPattern.IsKind(SyntaxKind.NotPattern) {
                    for binder in this.EnumerateWhenTruePatternBinders(notPattern.Pattern, !negated) {
                        yield binder
                    }
                }
                case binaryPattern is BinaryPatternSyntax
                    when(
                        (!negated && binaryPattern.OperatorToken.IsKind(SyntaxKind.AndKeyword)) ||
                            (negated && binaryPattern.OperatorToken.IsKind(SyntaxKind.OrKeyword))
                    ) {
                    for binder in this.EnumerateWhenTruePatternBinders(binaryPattern.Left, negated) {
                        yield binder
                    }
                    for binder in this.EnumerateWhenTruePatternBinders(binaryPattern.Right, negated) {
                        yield binder
                    }
                }
                case DeclarationPatternSyntax{Designation: SingleVariableDesignationSyntax single} when !negated {
                    if this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                }
                case VarPatternSyntax{Designation: SingleVariableDesignationSyntax single} when !negated {
                    if this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                }
                case recursive is RecursivePatternSyntax when !negated {
                    if recursive.Designation is SingleVariableDesignationSyntax single &&
                        this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                    if recursive.PropertyPatternClause != nil {
                        for subpattern in recursive.PropertyPatternClause!!.Subpatterns {
                            for binder in this.EnumerateWhenTruePatternBinders(subpattern.Pattern, false) {
                                yield binder
                            }
                        }
                    }
                    if recursive.PositionalPatternClause != nil {
                        for subpattern in recursive.PositionalPatternClause!!.Subpatterns {
                            for binder in this.EnumerateWhenTruePatternBinders(subpattern.Pattern, false) {
                                yield binder
                            }
                        }
                    }
                }
                case list is ListPatternSyntax when !negated {
                    if list.Designation is SingleVariableDesignationSyntax single &&
                        this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                        yield symbol
                    }
                    for element in list.Patterns {
                        if element is SlicePatternSyntax slice {
                            for binder in this.EnumerateWhenTruePatternBinders(slice.Pattern, false) {
                                yield binder
                            }
                        } else {
                            for binder in this.EnumerateWhenTruePatternBinders(element, false) {
                                yield binder
                            }
                        }
                    }
                }
                default { }
            }
        }

        private func EnumeratePatternBinders(pattern PatternSyntax) sequence[ILocalSymbol] {
            for node in pattern.DescendantNodesAndSelf() {
                if node is SingleVariableDesignationSyntax single &&
                    this.context.GetDeclaredSymbol(single) is ILocalSymbol symbol {
                    yield symbol
                }
            }
        }

        /// Translates an `if` statement into one or more G# statements. A C#
        /// negated type-pattern guard with a designation (`if (x is not T t) {
        /// throw/return; }`) needs the binder `t` to remain in scope *after*
        /// the `if` (the then-block exits), and a property-path receiver cannot
        /// be smart-cast — so it is lowered to a hoisted nullable local plus a
        /// nil-guard ((cref:TryBuildNegatedGuardHoist)). Every other form maps
        /// to the single-statement (cref:TranslateIf).
        private func TranslateIfStatements(ifStatement IfStatementSyntax) IEnumerable[GStatement]? {
            // ADR-0166 / issue #3409: when every `is` designation in the condition
            // is a native G# pattern variable, the plain `if` keeps the C# shape
            // and names; the `if let` / guard-hoist lowerings below only serve
            // conditions the native scoping cannot express.
            if this.ConditionUsesNativePatternVariables(ifStatement.Condition) {
                return []GStatement{this.TranslateIf(ifStatement)}
            }
            // Issue #3359: `if (recv is { } name) { … }` has a canonical G# form —
            // the ADR-0071 `if let` statement — that binds the name at its
            // non-null type and evaluates `recv` exactly once by construction.
            // Tried FIRST because the general pattern lowering would otherwise
            // spill `recv` into a `let __spillN`, destroying the author's binder
            // name and adding a `!!` at every read. The helper is conservative
            // and translates nothing when it declines.
            if this.TryBuildIfLetGuard(ifStatement, out var ifLetHoisted) {
                return ifLetHoisted
            }
            if this.TryBuildNegatedGuardHoist(ifStatement, out var hoisted) {
                return hoisted
            }
            if this.TryBuildPositiveGuardHoist(ifStatement, out var positiveHoisted) {
                return positiveHoisted
            }
            return this.TranslateIfWithConditionPrologue(ifStatement)
        }

        private func TranslateElseStatement(statement StatementSyntax) GStatement {
            if statement is not IfStatementSyntax elseIf {
                return this.TranslateStatementAsBlock(statement)
            }
            let translated = this.TranslateIfStatements(elseIf)!!.ToList()
            return if translated.Count == 1 { translated[0] } else { cast[GStatement](BlockStatement(translated)) }
        }

        /// Lowers a C# positive type-pattern guard `if (receiver is T t) { … }`
        /// to a smart-cast-friendly G# local that preserves the declaration
        /// variable's identity.
        /// ```
        /// let t T? = receiver as T   // reference target
        /// if t != nil { … }
        ///
        /// let __spill0 = receiver    // value target
        /// var t T
        /// if __spill0 is T { t = T(__spill0); … }
        /// ```
        /// Value-pattern binders use a separate typed local so their reads do not
        /// rely on flow narrowing through an enclosing try/block. Reference targets
        /// retain the nullable-local lowering used for G# nil narrowing.
        ///
        /// Issue #4173 round 3: adapts a guard-hoist's plain `let t T? =
        /// receiver as T; if t != nil` scheme for one of the three shared-
        /// node analyzer types ((cref:IsPlainAccessAnalyzerType) /
        /// (cref:IsConditionalAccessAnalyzerType)), which every
        /// guard-hoist site ((cref:TryBuildPositiveGuardHoist),
        /// (cref:TryBuildNegatedGuardHoist),
        /// (cref:TryBuildMultipleNegatedGuardHoists)) otherwise reaches
        /// via a direct, unguarded `this.MapTypeSyntax(typeSyntax)` call
        /// that bypasses the discriminator/predicate entirely — the exact
        /// bug class this round fixes, reintroduced at the hoist level if left
        /// unhandled. CAE has no castable G# type at all (its faithful
        /// rewrite is the ALREADY-NULLABLE `AsNullConditionalHop`
        /// predicate, which drops straight into the existing hoist shape
        /// unchanged); a plain-access type keeps the ordinary `as`-cast
        /// but needs an extra `IsNullConditional` guard conjunct, which
        /// [`requiresNotNullConditional`](paramref) tells the caller to add
        /// (with the polarity appropriate to a POSITIVE guard — a negated
        /// caller inverts it).
        /// @param typeSyntax The pattern's tested type.
        /// @param receiver The translated scrutinee.
        /// @param targetType The hoisted local's non-nullable G# type.
        /// @param initializer The hoisted local's initializer expression.
        /// @param requiresNotNullConditional True when the caller must additionally guard on the hoisted
        /// local's `IsNullConditional` flag.
        /// @returns True when [`typeSyntax`](paramref) is one of the three shared-node types.
        private func TryBuildSharedNodeGuardHoistPieces(
            typeSyntax TypeSyntax?,
            receiver GExpression?,
            out targetType GTypeReference?,
            out initializer GExpression?,
            out requiresNotNullConditional bool
        ) bool {
            initializer = nil
            if !this.TryResolveSharedNodeGuardHoistType(
                typeSyntax,
                out targetType,
                out var isConditionalAccess,
                out requiresNotNullConditional
            ) {
                return false
            }
            initializer = if isConditionalAccess {
                this.InvokeNullConditionalChain("AsNullConditionalHop", receiver)
            } else {
                cast[GExpression](BinaryExpression(receiver, "as", TypeExpression(targetType)))
            }
            return true
        }

        /// The receiver-independent half of (cref:TryBuildSharedNodeGuardHoistPieces) —
        /// used by the `if let` family (`CSharpToGSharpTranslator.IfLet.cs`),
        /// whose eligibility checks resolve the target type before the
        /// receiver is translated.
        /// @param typeSyntax The pattern's tested type.
        /// @param targetType The hoisted local's non-nullable G# type.
        /// @param isConditionalAccess True when [`typeSyntax`](paramref) is the CAE type.
        /// @param requiresNotNullConditional True when the caller must additionally guard on the hoisted
        /// local's `IsNullConditional` flag.
        /// @returns True when [`typeSyntax`](paramref) is one of the three shared-node types.
        private func TryResolveSharedNodeGuardHoistType(
            typeSyntax TypeSyntax?,
            out targetType GTypeReference?,
            out isConditionalAccess bool,
            out requiresNotNullConditional bool
        ) bool {
            targetType = nil
            isConditionalAccess = false
            requiresNotNullConditional = false
            if this.IsConditionalAccessAnalyzerType(typeSyntax) {
                targetType = NamedTypeReference("ExpressionSyntax")
                isConditionalAccess = true
                return true
            }
            if this.IsPlainAccessAnalyzerType(typeSyntax, out var gsNodeName) {
                targetType = NamedTypeReference(gsNodeName)
                requiresNotNullConditional = true
                return true
            }
            return false
        }

        private func TryBuildPositiveGuardHoist(
            ifStatement IfStatementSyntax,
            out result IReadOnlyList[GStatement]?
        ) bool {
            result = nil
            DecomposeConjunction(ifStatement.Condition, out var leftmost, out var guards)
            if leftmost is not IsPatternExpressionSyntax isPattern ||
                !TryExtractSingleVarTypePattern(isPattern.Pattern, out var typeSyntax, out var single) ||
                this.IsVariableReferenceAnalyzerType(typeSyntax, out _) {
                return false
            }
            if guards.Any(
                ($guard ExpressionSyntax) -> ContainsSpillHoistingConstruct($guard, includeOutVarDeclarations: false)
            ) {
                return false
            }
            let targetSymbol ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                typeSyntax,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if targetSymbol == nil {
                return false
            }
            if this.context.GetDeclaredSymbol(single) is not ILocalSymbol patternSymbol {
                return false
            }
            let localName string? = this.EmittedName(single, single!!.Identifier)
            let receiver GExpression? = this.TranslateExpression(isPattern.Expression)
            // Issue #4173 round 3: a shared-node analyzer type has no room for
            // its IsNullConditional discriminator (or, for CAE, is not even a
            // castable G# type at all — its faithful rewrite is the
            // AsNullConditionalHop PREDICATE) in the plain `receiver as T`
            // this hoist otherwise emits. AsNullConditionalHop is already
            // nullable (nil when receiver is not a hop, the hop itself when it
            // is), so it drops straight into the existing `let t T? = <init>;
            // if t != nil` shape unchanged; a plain-access type keeps the
            // ordinary `as`-cast but needs an extra `!t.IsNullConditional`
            // guard conjunct.
            let isSharedNode = this.TryBuildSharedNodeGuardHoistPieces(
                typeSyntax,
                receiver,
                out var sharedTargetType,
                out var sharedInitializer,
                out var requiresNotNullConditional
            )
            if !isSharedNode && !CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(targetSymbol) {
                return false
            }
            let targetType GTypeReference? = if isSharedNode {
                sharedTargetType
            } else {
                this.MapTypeSyntax(typeSyntax)
            }
            if !isSharedNode && targetSymbol.IsValueType {
                this.RecordEmittedLocalNullability(patternSymbol, targetType, nil, nil)
                result = this.BuildPositiveValueGuardHoist(ifStatement, guards, localName, targetType, receiver)
                return true
            }
            // Record that this pattern variable is now a nullable G# local so an
            // assignment-LHS use inside the guard is null-forgiven (gsc narrows
            // reads but not write receivers).
            this.state.HoistedNullableGuardLocals.Add(patternSymbol)
            // `var t T? = receiver as T` when the leaked variable is reassigned
            // anywhere in the body (C# allows it); otherwise an immutable `let`.
            let binding = if this.IsLocalReassigned(patternSymbol) { BindingKind.Var } else { BindingKind.Let }
            let local = IdentifierExpression(localName)
            let localType GTypeReference? = MakeNullable(targetType)
            let initializer GExpression? = if isSharedNode {
                sharedInitializer
            } else {
                cast[GExpression](BinaryExpression(receiver, "as", TypeExpression(targetType)))
            }
            let hoist = LocalDeclarationStatement(binding, localName, localType, initializer)
            this.RecordEmittedLocalNullability(patternSymbol, localType, nil, nil)
            var guard_ GExpression = BinaryExpression(local, "!=", LiteralExpression.Null())
            if requiresNotNullConditional {
                guard_ = BinaryExpression(
                    guard_,
                    "&&",
                    UnaryExpression("!", MemberAccessExpression(local, "IsNullConditional", isArrow: false))
                )
            }
            for conjunct in guards {
                guard_ = BinaryExpression(guard_, "&&", this.TranslateExpression(conjunct))
            }
            let then = this.TranslateStatementAsBlock(ifStatement.Statement)
            var elseBranch GStatement? = nil
            if ifStatement.Else != nil {
                elseBranch = this.TranslateElseStatement(ifStatement.Else!!.Statement)
            }
            // gsc narrows `local` throughout the guarded block, but does not carry
            // that fact past the `if` when an exiting `else` makes C#'s pattern
            // variable definitely assigned afterward. Keep later reads tied to
            // the named local and materialize the already-proven target view.
            if targetSymbol.IsValueType && targetType is NamedTypeReference namedTarget {
                this
                    .state
                    .PatternBindings[patternSymbol] = InvocationExpression(
                        BuildNamedTypeCalleeExpression(namedTarget, namedTarget.Name),
                        []IdentifierExpression{local},
                        namedTarget.TypeArguments
                    )
            } else {
                this.state.PatternBindings[patternSymbol] = NonNullAssertionExpression(local)
            }
            result = []GStatement{hoist, IfStatement(guard_, then, elseBranch)}
            if elseBranch != nil {
                this.ReportPatternGuardControlTransferMismatch(ifStatement, result, []GStatement{then, elseBranch})
            }
            return true
        }

        private func BuildPositiveValueGuardHoist(
            ifStatement IfStatementSyntax,
            guards IReadOnlyList[ExpressionSyntax],
            localName string?,
            targetType GTypeReference?,
            receiver GExpression?
        ) IReadOnlyList[GStatement] {
            // Issue #3360: only a non-trivial receiver needs spilling. The
            // scrutinee is read twice below — once by the `is` guard and once by
            // the narrowing conversion — but a bare local/parameter/`this`/literal
            // is safe to duplicate, so spilling it only adds a `__spillN` nobody
            // needs. This mirrors `SpillOperand`'s own `IsTrivialOperand` check,
            // which this site bypassed by emitting the temp directly.
            //
            // The temp is NOT named after the C# binder (as
            // `HoistLoopConditionClauseCore` does): that name is already taken by
            // the typed binder local below. Collapsing the two into one smart-cast
            // local would free the name, but the separate typed local is
            // deliberate — see this method's summary — so that binder reads do not
            // depend on flow narrowing surviving an enclosing try/block.
            var scrutinee GExpression? = receiver
            var hoist LocalDeclarationStatement? = nil
            if !IsTrivialOperand(receiver!!) {
                let spillName = this.NewSpillName()
                scrutinee = IdentifierExpression(spillName)
                hoist = LocalDeclarationStatement(BindingKind.Let, spillName, type: nil, initializer: receiver)
            }
            let spill GExpression? = scrutinee
            let binder = LocalDeclarationStatement(BindingKind.Var, localName, targetType)
            let guard_ = BinaryExpression(spill, "is", TypeExpression(targetType))
            let narrowed GExpression = if targetType is NamedTypeReference namedTarget {
                cast[GExpression](
                    InvocationExpression(
                        BuildNamedTypeCalleeExpression(namedTarget, namedTarget.Name),
                        []GExpression{spill!!},
                        namedTarget.TypeArguments
                    )
                )
            } else {
                cast[GExpression](NonNullAssertionExpression(spill))
            }
            let thenStatements = List[GStatement]{AssignmentStatement(IdentifierExpression(localName), narrowed)}
            let elseBranch GStatement? = if ifStatement.Else == nil {
                default(GStatement?)
            } else {
                this.TranslateElseStatement(ifStatement.Else!!.Statement)
            }
            let body = this.TranslateStatementAsBlock(ifStatement.Statement)
            if guards.Count == 0 {
                thenStatements.AddRange(body.Statements)
            } else if elseBranch == nil {
                var guardExpression GExpression? = nil
                for guardClause in guards {
                    let translated GExpression? = this.TranslateExpression(guardClause)
                    guardExpression = if guardExpression == nil {
                        translated
                    } else {
                        cast[GExpression](BinaryExpression(guardExpression, "&&", translated))
                    }
                }
                thenStatements.Add(IfStatement(guardExpression, body, elseBranch))
            } else {
                var guardExpression GExpression? = nil
                for guardClause in guards {
                    let translated GExpression? = this.TranslateExpression(guardClause)
                    guardExpression = if guardExpression == nil {
                        translated
                    } else {
                        cast[GExpression](BinaryExpression(guardExpression, "&&", translated))
                    }
                }
                let endLabel = this.SyntheticLabelName("patternGuardEnd", ifStatement)
                let matchedBody = body.Statements.ToList()
                matchedBody.Add(GotoStatement(endLabel))
                thenStatements.Add(IfStatement(guardExpression, BlockStatement(matchedBody)))
                let guardedStatements = List[GStatement]()
                if hoist != nil {
                    guardedStatements.Add(hoist)
                }
                guardedStatements.Add(binder)
                guardedStatements.Add(IfStatement(guard_, BlockStatement(thenStatements)))
                guardedStatements.Add(elseBranch)
                guardedStatements.Add(LabeledStatement(endLabel, BlockStatement(List[GStatement]())))
                this.ReportPatternGuardControlTransferMismatch(
                    ifStatement,
                    guardedStatements,
                    []GStatement{body, elseBranch}
                )
                return guardedStatements
            }
            let statements = List[GStatement]()
            if hoist != nil {
                statements.Add(hoist)
            }
            statements.Add(binder)
            statements.Add(
                IfStatement(
                    guard_,
                    BlockStatement(thenStatements),
                    if guards.Count == 0 { elseBranch } else { default(GStatement?) }
                )
            )
            if elseBranch != nil {
                this.ReportPatternGuardControlTransferMismatch(ifStatement, statements, []GStatement{body, elseBranch})
            }
            return statements
        }

        /// A scrutinee is smart-castable by gsc only when it is a bare local or
        /// parameter reference; gsc narrows locals, not method-call results,
        /// member-access chains, or field references (ADR-0069). When the scrutinee
        /// is not smart-castable, an `x is T t` whose binder is used in the
        /// guarded block must hoist the scrutinee into a local (so the local
        /// smart-casts) rather than re-emit the expression at each use of `t`.
        private func IsSmartCastableScrutinee(expression ExpressionSyntax?) bool {
            let unwrapped = UnwrapParenthesesAndSuppressions(expression)
            if !(unwrapped is IdentifierNameSyntax) {
                return false
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(unwrapped).Symbol
            return symbol is ILocalSymbol || symbol is IParameterSymbol
        }

        /// Lowers a C# negated type-pattern guard `if (receiver is not T t) {
        /// … }` to the smart-cast-friendly G# form below.
        /// ```
        /// let t T? = receiver as T
        /// if t == nil { … }
        /// ```
        /// The binder `t` becomes a real hoisted local that survives past the
        /// `if` (so later `t.Member` uses bind to it under G#'s Kotlin-style
        /// smart cast), and a property-path receiver (`child.Header`) is
        /// evaluated once into the local. Applies to a negated declaration/recursive
        /// type-pattern with a single-variable designation over a reference (or
        /// nullable value) target type, where `as T` + nil-guard is valid, AND
        /// to a bare negated recursive pattern with no type test (`is not { } t`,
        /// issue #2233) — there `t`'s target type is the receiver's own
        /// (non-null) type, so no `as` conversion is emitted; the receiver is
        /// hoisted as-is into the nullable local (a nullable value-type receiver,
        /// e.g. a `DateTimeOffset?` field, unwraps to its non-null `T`).
        private func TryBuildNegatedGuardHoist(
            ifStatement IfStatementSyntax,
            out result IReadOnlyList[GStatement]?
        ) bool {
            result = nil
            let terms = List[ExpressionSyntax]()
            CollectLogicalOrTerms(ifStatement.Condition, terms)
            if this.TryBuildNestedNegatedGuardHoist(ifStatement, terms, out result) {
                return true
            }
            let negatedPatternCount = terms.Count(
                (term ExpressionSyntax) -> TryExtractNegatedGuardPattern(term, out _, out _, out _, out _)
            )
            if negatedPatternCount > 1 {
                return this.TryBuildMultipleNegatedGuardHoists(ifStatement, terms, out result)
            }
            var isPattern IsPatternExpressionSyntax? = nil
            var typeSyntax TypeSyntax? = nil
            var designation VariableDesignationSyntax? = nil
            var residualPattern RecursivePatternSyntax? = nil
            var patternIndex = -1
            for var i = 0; i < terms.Count; i++ {
                if !TryExtractNegatedGuardPattern(
                    terms[i],
                    out var candidatePattern,
                    out var candidateType,
                    out var candidateDesignation,
                    out var candidateResidualPattern
                ) {
                    continue
                }
                if patternIndex >= 0 {
                    return false
                }
                isPattern = candidatePattern
                typeSyntax = candidateType
                designation = candidateDesignation
                residualPattern = candidateResidualPattern
                patternIndex = i
            }
            if patternIndex < 0 {
                return false
            }
            if patternIndex > 0 && ifStatement.Else == nil && !StatementAlwaysExits(ifStatement.Statement) {
                return false
            }
            if designation is not SingleVariableDesignationSyntax single ||
                this.IsVariableReferenceAnalyzerType(typeSyntax, out _) {
                return false
            }
            let localName string? = this.EmittedName(single, single.Identifier)
            let receiver GExpression? = this.TranslateExpression(isPattern!!.Expression)
            var hoistInitializer GExpression?
            var targetType GTypeReference?
            var negatedRequiresNullConditionalGuard = false
            var canAnnotateHoistType = true
            if typeSyntax != nil {
                // The hoisted `as T` + `== nil` guard is only valid when T is a
                // reference type (or nullable value type); a non-nullable value-type
                // target keeps the existing then-block binding behaviour.
                let targetSymbol ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    typeSyntax,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                if targetSymbol == nil {
                    return false
                }
                // Issue #4173 round 3: see TryBuildSharedNodeGuardHoistPieces —
                // a shared-node analyzer type needs its discriminator/predicate
                // in this hoist's `as T` + nil-guard scheme, which a direct
                // MapTypeSyntax call bypasses entirely.
                let isSharedNode = this.TryBuildSharedNodeGuardHoistPieces(
                    typeSyntax,
                    receiver,
                    out var sharedTargetType,
                    out var sharedInitializer,
                    out negatedRequiresNullConditionalGuard
                )
                if !isSharedNode && !CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(targetSymbol) {
                    return false
                }
                targetType = if isSharedNode { sharedTargetType } else { this.MapTypeSyntax(typeSyntax) }
                if isSharedNode {
                    hoistInitializer = sharedInitializer
                } else if targetSymbol.IsValueType {
                    if this.context.GetRawCSharpExpressionType(
                        isPattern!!.Expression,
                        RawRoslynTypeReason.SyntaxDispatch
                    ) is INamedTypeSymbol receiverType &&
                        receiverType.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                        receiverType.TypeArguments.Length == 1 &&
                        SymbolEqualityComparer.Default.Equals(receiverType.TypeArguments[0], targetSymbol) {
                        hoistInitializer = receiver
                    } else {
                        hoistInitializer = BinaryExpression(receiver, "as", TypeExpression(MakeNullable(targetType)))
                    }
                } else {
                    hoistInitializer = BinaryExpression(receiver, "as", TypeExpression(targetType))
                }
            } else {
                // Bare `{ }` pattern: `t`'s type IS the receiver's own (non-null)
                // type — no downcast, so no `as` conversion is emitted (which also
                // sidesteps `as`'s reference-only restriction for a nullable
                // value-type receiver like `DateTimeOffset?`).
                let receiverType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    isPattern!!.Expression,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                if receiverType == nil {
                    return false
                }
                let nonNullTarget ITypeSymbol? = UnwrapNullable(receiverType)
                canAnnotateHoistType = CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(nonNullTarget)
                targetType = this.typeMapper.Map(nonNullTarget, this.context, isPattern!!.Expression.GetLocation())
                hoistInitializer = receiver
            }
            // `let t T? = receiver [as T]` — the local is declared nullable so the
            // `== nil` guard and the subsequent smart cast both type-check, while the
            // `as` cast (when present) keeps its non-nullable reference target (a
            // nullable `as T?` target is rejected at emit time).
            let designationSymbol ISymbol? = this.context.GetDeclaredSymbol(single)
            let binding = if designationSymbol != nil &&
                this.IsSymbolReassigned(designationSymbol, this.state.CurrentBodyScope ?? ifStatement) {
                BindingKind.Var
            } else {
                BindingKind.Let
            }
            let hoistType = if canAnnotateHoistType { MakeNullable(targetType) } else { targetType }
            let hoist = LocalDeclarationStatement(binding, localName, hoistType, hoistInitializer)
            this.RecordEmittedLocalNullability(designationSymbol as ILocalSymbol, hoist.Type, nil, nil)
            // `if t == nil { <then> }` reproduces the negated guard: when the cast
            // fails the local is nil, so the original then-block runs.
            var guard_ GExpression = BinaryExpression(IdentifierExpression(localName), "==", LiteralExpression.Null())
            if negatedRequiresNullConditionalGuard {
                // Issue #4173 round 3: De Morgan of the POSITIVE guard's
                // `!= nil && !IsNullConditional` — the then-block (typically an
                // early return) must ALSO run when the cast succeeded but the
                // hop turned out to be null-conditional.
                guard_ = BinaryExpression(
                    guard_,
                    "||",
                    MemberAccessExpression(IdentifierExpression(localName), "IsNullConditional", isArrow: false)
                )
            }
            if residualPattern != nil {
                if !this.TryTranslateIfLetResidualPattern(residualPattern, localName, out var residualGuard) {
                    return false
                }
                guard_ = BinaryExpression(guard_, "||", Negate(residualGuard))
            }
            for var i = patternIndex + 1; i < terms.Count; i++ {
                guard_ = BinaryExpression(guard_, "||", this.TranslateExpression(terms[i]))
            }
            let then = this.TranslateStatementAsBlock(ifStatement.Statement)
            var elseBranch GStatement? = nil
            if ifStatement.Else != nil {
                elseBranch = this.TranslateElseStatement(ifStatement.Else!!.Statement)
            }
            let statements = List[GStatement]()
            if patternIndex > 0 {
                var prefixGuard GExpression? = nil
                for var i = 0; i < patternIndex; i++ {
                    let translated GExpression? = this.TranslateExpression(terms[i])
                    prefixGuard = if prefixGuard == nil {
                        translated
                    } else {
                        cast[GExpression](BinaryExpression(prefixGuard, "||", translated))
                    }
                }
                if elseBranch != nil {
                    result = []GStatement{
                        IfStatement(
                            prefixGuard,
                            then,
                            BlockStatement([]GStatement{hoist, IfStatement(guard_, then, elseBranch)})
                        )
                    }
                    return true
                }
                statements.Add(IfStatement(prefixGuard, then))
            }
            statements.Add(hoist)
            statements.Add(IfStatement(guard_, then, elseBranch))
            result = statements
            return true
        }

        private func TryBuildNestedNegatedGuardHoist(
            ifStatement IfStatementSyntax,
            terms IReadOnlyList[ExpressionSyntax],
            out result IReadOnlyList[GStatement]?
        ) bool {
            result = nil
            if ifStatement.Else != nil || !StatementAlwaysExits(ifStatement.Statement) {
                return false
            }
            var isPattern IsPatternExpressionSyntax? = nil
            var positivePattern PatternSyntax? = nil
            var designation SingleVariableDesignationSyntax? = nil
            var patternIndex = -1
            for var i = 0; i < terms.Count; i++ {
                if !TryGetNegatedPattern(terms[i], out var candidatePattern, out var candidatePositive) {
                    continue
                }
                let designations = candidatePositive!!
                    .DescendantNodesAndSelf()
                    .OfType[SingleVariableDesignationSyntax]()
                    .ToList()
                if designations.Count != 1 ||
                    candidatePositive is DeclarationPatternSyntax ||
                    (
                        candidatePositive is RecursivePatternSyntax{
                            Designation: SingleVariableDesignationSyntax
                        } candidateRecursive &&
                            (
                                (
                                    candidateRecursive.PositionalPatternClause == nil &&
                                        candidateRecursive.PropertyPatternClause is nil or {Subpatterns: {Count: 0}}
                                ) ||
                                    this.TryTranslateIfLetResidualPattern(candidateRecursive, "_", out _)
                            )
                    ) {
                    continue
                }
                if patternIndex >= 0 {
                    return false
                }
                patternIndex = i
                isPattern = candidatePattern
                positivePattern = candidatePositive
                designation = designations[0]
            }
            if patternIndex < 0 ||
                this.context.GetDeclaredSymbol(designation) is not ILocalSymbol binder ||
                terms
                    .Where((_ ExpressionSyntax, index int32) -> index != patternIndex)
                    .Any(
                        (term ExpressionSyntax) -> term
                            .DescendantNodesAndSelf()
                            .OfType[IsPatternExpressionSyntax]()
                            .Any((pattern IsPatternExpressionSyntax) -> PatternIntroducesBinding(pattern.Pattern))
                    ) {
                return false
            }
            let then = this.TranslateStatementAsBlock(ifStatement.Statement)
            let statements = List[GStatement]()
            for var i = 0; i < patternIndex; i++ {
                statements.Add(IfStatement(this.TranslateExpression(terms[i]), then))
            }
            this.BeginRecordPatternDecision(isPattern!!)
            var receiver GExpression? = this.TranslateExpression(isPattern!!.Expression)
            if this.IsNativelyExpressiblePattern(positivePattern, topLevel: true) &&
                !this.PatternScrutineeMayChangeDuringMatch(isPattern!!) &&
                !this.PatternRequiresLoweredListTest(
                    positivePattern!!,
                    this.ResolveDeclaredReceiverType(
                        this.context.GetRawCSharpExpressionType(
                            isPattern!!.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        isPattern!!.Expression
                    )
                ) &&
                TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch).TypeKind !=
                    TypeKind.Error &&
                !TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch).IsRefLikeType {
                let mutableName string? = this.EmittedName(designation, designation!!.Identifier)
                let matchName = FreshPatternMatchName(mutableName, this.state.CurrentBodyScope ?? ifStatement)
                this.state.NativePatternVariableAliases[binder] = matchName
                var nativePattern GPattern
                try {
                    nativePattern = this.BuildNativePattern(positivePattern, List[ILocalSymbol]())
                } finally {
                    this.state.NativePatternVariableAliases.Remove(binder)
                }
                statements.Add(IfStatement(Negate(PatternTestExpression(receiver, nativePattern)), then))
                let mutableType GTypeReference? = this.typeMapper.Map(
                    TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch),
                    this.context,
                    designation!!.GetLocation()
                )
                this.RecordEmittedLocalNullability(binder, mutableType, nil, nil)
                statements.Add(
                    LocalDeclarationStatement(
                        BindingKind.Var,
                        mutableName,
                        mutableType,
                        IdentifierExpression(matchName)
                    )
                )
                this.state.PatternBindings[binder] = IdentifierExpression(mutableName)
                for var i = patternIndex + 1; i < terms.Count; i++ {
                    statements.Add(IfStatement(this.TranslateExpression(terms[i]), then))
                }
                result = statements
                return true
            }
            if !this.PatternReceiverCanBeDuplicated(isPattern!!.Expression, receiver) {
                let spillName = if this.RecordPatternRunsUserCode(isPattern!!.Pattern) {
                    this.AllocateRecordScopedLocalName("scrutinee", isPattern!!)
                } else {
                    this.NewSpillName()
                }
                statements.Add(LocalDeclarationStatement(BindingKind.Let, spillName, initializer: receiver))
                receiver = IdentifierExpression(spillName)
            }
            let outerSpillPrologue List[GStatement]? = this.state.PendingSpillPrologue
            this.state.PendingSpillPrologue = statements
            let hadPrevious = this.state.PatternBindings.TryGetValue(binder, out var previous)
            var positiveTest GExpression
            var replacement GExpression?
            try {
                positiveTest = this.ResetRecordPatternCaches(
                    isPattern!!,
                    this.TranslatePatternTest(
                        receiver,
                        positivePattern,
                        this.context.GetRawCSharpExpressionType(
                            isPattern!!.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        isPattern!!.Expression
                    )
                )!!
                this.state.PatternBindings.TryGetValue(binder, out replacement)
            } finally {
                this.state.PendingSpillPrologue = outerSpillPrologue
                if hadPrevious {
                    this.state.PatternBindings[binder] = previous
                } else {
                    this.state.PatternBindings.Remove(binder)
                }
            }
            if replacement == nil {
                return false
            }
            let localName string? = this.EmittedName(designation, designation!!.Identifier)
            let nullablePostMatchCapture = TranslationContext
                .GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch)
                .IsReferenceType &&
                this.ScrutineeStorageIsNullableInGSharp(isPattern!!.Expression) &&
                ExpressionReferencesIdentifier(replacement, receiver)
            if nullablePostMatchCapture &&
                replacement is NonNullAssertionExpression nonNullReplacement &&
                ExpressionReferencesIdentifier(nonNullReplacement.Operand, receiver) {
                replacement = nonNullReplacement.Operand
            }
            let localSymbolType = if !nullablePostMatchCapture &&
                (
                    designation!!.Parent !is VarPatternSyntax ||
                        (this.TryGetVarCaptureStaticNonNull(binder, out var inputIsNonNull) && inputIsNonNull)
                ) {
                NullabilityImportAdapter.WithDeclaredNonNull(
                    TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch)
                )
            } else {
                TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch)
            }
            var localType GTypeReference? = this.PromoteIfUsedAsNullable(
                this.typeMapper.Map(localSymbolType, this.context, designation!!.GetLocation()),
                binder
            )
            if nullablePostMatchCapture {
                localType = MakeNullable(localType)
                this.state.HoistedNullableGuardLocals.Add(binder)
            }
            let localId = IdentifierExpression(localName)
            if nullablePostMatchCapture {
                this.state.StoredPatternCaptures.Add(localId)
            }
            statements.Add(IfStatement(Negate(positiveTest), then))
            this.RecordEmittedLocalNullability(binder, localType, nil, nil)
            statements.Add(LocalDeclarationStatement(BindingKind.Var, localName, localType, replacement))
            this.state.PatternBindings[binder] = localId
            for var i = patternIndex + 1; i < terms.Count; i++ {
                statements.Add(IfStatement(this.TranslateExpression(terms[i]), then))
            }
            result = statements
            return true
        }

        private func TryBuildMultipleNegatedGuardHoists(
            ifStatement IfStatementSyntax,
            terms IReadOnlyList[ExpressionSyntax],
            out result IReadOnlyList[GStatement]?
        ) bool {
            result = nil
            if ifStatement.Else != nil || !StatementAlwaysExits(ifStatement.Statement) {
                return false
            }
            let then = this.TranslateStatementAsBlock(ifStatement.Statement)
            let statements = List[GStatement]()
            for term in terms {
                if !TryExtractNegatedGuardPattern(
                    term,
                    out var isPattern,
                    out var typeSyntax,
                    out var designation,
                    out var residualPattern
                ) {
                    statements.Add(IfStatement(this.TranslateExpression(term), then))
                    continue
                }
                if designation is not SingleVariableDesignationSyntax single ||
                    this.IsVariableReferenceAnalyzerType(typeSyntax, out _) {
                    return false
                }
                let localName string? = this.EmittedName(single, single.Identifier)
                let receiver GExpression? = this.TranslateExpression(isPattern!!.Expression)
                var initializer GExpression?
                var targetType GTypeReference?
                var requiresNullConditionalGuard = false
                var canAnnotateHoistType = true
                if typeSyntax != nil {
                    let targetSymbol ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        typeSyntax,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    if targetSymbol == nil {
                        return false
                    }
                    // Issue #4173 round 3: see TryBuildSharedNodeGuardHoistPieces.
                    let isSharedNode = this.TryBuildSharedNodeGuardHoistPieces(
                        typeSyntax,
                        receiver,
                        out var sharedTargetType,
                        out var sharedInitializer,
                        out requiresNullConditionalGuard
                    )
                    if !isSharedNode && !CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(targetSymbol) {
                        return false
                    }
                    targetType = if isSharedNode { sharedTargetType } else { this.MapTypeSyntax(typeSyntax) }
                    if isSharedNode {
                        initializer = sharedInitializer
                    } else if targetSymbol.IsValueType {
                        if this.context.GetRawCSharpExpressionType(
                            isPattern!!.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is not INamedTypeSymbol receiverType ||
                            receiverType.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T ||
                            receiverType.TypeArguments.Length != 1 ||
                            !SymbolEqualityComparer.Default.Equals(receiverType.TypeArguments[0], targetSymbol) {
                            return false
                        }
                        initializer = receiver
                    } else {
                        initializer = BinaryExpression(receiver, "as", TypeExpression(targetType))
                    }
                } else {
                    let receiverType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        isPattern!!.Expression,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    if receiverType == nil {
                        return false
                    }
                    let nonNullTarget ITypeSymbol? = UnwrapNullable(receiverType)
                    canAnnotateHoistType = CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(nonNullTarget)
                    targetType = this.typeMapper.Map(nonNullTarget, this.context, isPattern!!.Expression.GetLocation())
                    initializer = receiver
                }
                let designationSymbol ISymbol? = this.context.GetDeclaredSymbol(single)
                let binding = if designationSymbol != nil &&
                    this.IsSymbolReassigned(designationSymbol, this.state.CurrentBodyScope ?? ifStatement) {
                    BindingKind.Var
                } else {
                    BindingKind.Let
                }
                let localType = if canAnnotateHoistType { MakeNullable(targetType) } else { targetType }
                this.RecordEmittedLocalNullability(designationSymbol as ILocalSymbol, localType, nil, nil)
                statements.Add(LocalDeclarationStatement(binding, localName, localType, initializer))
                var guard_ GExpression = BinaryExpression(
                    IdentifierExpression(localName),
                    "==",
                    LiteralExpression.Null()
                )
                if requiresNullConditionalGuard {
                    // Issue #4173 round 3: De Morgan of the positive guard —
                    // see TryBuildNegatedGuardHoist's identical addition.
                    guard_ = BinaryExpression(
                        guard_,
                        "||",
                        MemberAccessExpression(IdentifierExpression(localName), "IsNullConditional", isArrow: false)
                    )
                }
                if residualPattern != nil {
                    if !this.TryTranslateIfLetResidualPattern(residualPattern, localName, out var residualGuard) {
                        return false
                    }
                    guard_ = BinaryExpression(guard_, "||", Negate(residualGuard))
                }
                statements.Add(IfStatement(guard_, then))
            }
            result = statements
            return true
        }

        private func TranslateIf(ifStatement IfStatementSyntax) GStatement {
            let translated = this.TranslateIfWithConditionPrologue(ifStatement)
            return if translated.Count == 1 { translated[0] } else { cast[GStatement](BlockStatement(translated)) }
        }

        private func TranslateIfWithConditionPrologue(ifStatement IfStatementSyntax) IReadOnlyList[GStatement] {
            // Translate the condition first so any `x is T t` declaration pattern
            // registers its Kotlin-style smart-cast binding before the guarded
            // block is translated; the binding is scoped to the then-block only.
            // Native assignment expressions stay in the condition; only an
            // embedded deconstruction assignment can populate the prologue.
            let bindingsBefore = HashSet[ISymbol](this.state.PatternBindings.Keys, SymbolEqualityComparer.Default)
            let conditionPrologue = List[GStatement]()
            let condition GExpression? = GuardBlockCondition(
                this.TranslateConditionWithHoist(ifStatement.Condition, conditionPrologue)!!
            )
            let then = this.TranslateStatementAsBlock(ifStatement.Statement)
            for added in this.state.PatternBindings.Keys.ToList() {
                if !bindingsBefore.Contains(added) {
                    this.state.PatternBindings.Remove(added)
                }
            }
            var elseBranch GStatement? = nil
            if ifStatement.Else != nil {
                elseBranch = this.TranslateElseStatement(ifStatement.Else!!.Statement)
            }
            conditionPrologue.Add(IfStatement(condition, then, elseBranch))
            return conditionPrologue
        }

        private func ForRequiresWhileLowering(forStatement ForStatementSyntax) bool {
            let declaratorCount = forStatement.Declaration?.Variables.Count ?? 0
            return declaratorCount > 1 ||
                forStatement.Initializers.Count > 1 ||
                forStatement.Incrementors.Count > 1 ||
                forStatement
                    .Initializers
                    .Concat(forStatement.Incrementors)
                    .Any(
                        (expr ExpressionSyntax) -> ClauseContainsAssignment(expr) ||
                            this.ClauseRequiresOutPredeclaration(expr)
                    ) ||
                this.ForConditionRequiresHoist(forStatement.Condition) ||
                (
                    forStatement.Declaration != nil &&
                        forStatement
                            .Declaration!!
                            .Variables
                            .Any(
                                (declarator VariableDeclaratorSyntax) -> declarator.Initializer != nil &&
                                    this.context.GetDeclaredSymbol(declarator) is ILocalSymbol forLocal &&
                                    this.state.SharedCaptureCells.ContainsKey(forLocal) &&
                                    this.InitializerReferencesSymbol(declarator.Initializer!!.Value, forLocal)
                            )
                )
        }

        private func TranslateForStatement(forStatement ForStatementSyntax) GStatement {
            // G#'s `for` carries a SINGLE init clause and a SINGLE incrementor, so
            // a C-style `for` with multiple declarators/initializers or multiple
            // incrementors cannot be represented directly. Lower those to a block
            // + `while` so every init runs once up front and every incrementor runs
            // at the end of each iteration (issue #914). A condition needing clause
            // hoisting (a value-position assignment, e.g. `for (…; (c = Next()) !=
            // -1; …)`, or an is-pattern requiring a scrutinee local) has the same
            // problem — G#'s single-expression `for` condition has nowhere to place
            // the hoisted statement — so it takes the same lowering (issue #1723).
            if this.ForRequiresWhileLowering(forStatement) {
                return this.LowerForToWhile(forStatement)
            }
            var initializer GStatement? = nil
            if forStatement.Declaration != nil {
                initializer = this.TranslateLocalDeclaration(forStatement.Declaration, isConst: false).FirstOrDefault()
            } else if forStatement.Initializers.Count > 0 {
                initializer = this.TranslateExpressionStatement(forStatement.Initializers[0])
            }
            let condition GExpression? = if forStatement.Condition == nil {
                default(GExpression?)
            } else {
                this.TranslateExpression(forStatement.Condition)
            }
            let incrementor GStatement? = if forStatement.Incrementors.Count > 0 {
                this.TranslateExpressionStatement(forStatement.Incrementors[0])
            } else {
                default(GStatement?)
            }
            return ForStatement(
                initializer,
                condition,
                incrementor,
                this.TranslateStatementAsBlock(forStatement.Statement)
            )
        }

        private func ForConditionRequiresHoist(condition ExpressionSyntax?) bool {
            if condition == nil {
                return false
            }
            let clauses = List[ExpressionSyntax]()
            FlattenAndClauses(condition, clauses)
            return clauses.Any(this.ClauseRequiresConditionHoist)
        }

        /// Lowers a C-style `for` that has more than one initializer/declarator
        /// or more than one incrementor — neither of which fits G#'s single-init,
        /// single-incrementor `for` — into an equivalent block + `while`:
        /// all inits run once before the loop, the body runs each iteration, then
        /// every incrementor runs at the end of the body (issue #914). A condition
        /// needing clause hoisting places its prologue (hoisted assignment /
        /// scrutinee local plus `if !test { break }` guards) at the TOP of the body,
        /// re-run every iteration exactly where C# would re-test the condition
        /// (issue #1723).
        ///
        /// In C# the incrementors also run when the body executes a loop-targeting
        /// `continue`, but a G# `continue` is a goto straight past the
        /// WHOLE lowered `while` body — so the trailing incrementors below
        /// would be silently skipped. When the body has such a `continue`, it
        /// is rewritten ((cref:DuplicateIncrementorsBeforeOwnLoopContinue)) to duplicate the
        /// incrementors immediately ahead of every own-loop `continue`, so they
        /// still run before the condition re-test either way (issue #1732). The one
        /// shape that rewrite cannot do faithfully — the `continue` sits inside
        /// a `try`/`finally`, where C# runs `finally` before the
        /// incrementors — is reported via `ReportUnsupported` instead of
        /// silently reordering that side effect.
        private func LowerForToWhile(forStatement ForStatementSyntax) GStatement {
            let outer = List[GStatement]()
            let outerSpillPrologue List[GStatement]? = this.state.PendingSpillPrologue
            let outerOutDeclarations List[GStatement]? = this.state.FunctionArgumentOutDeclarations
            this.state.PendingSpillPrologue = outer
            this.state.FunctionArgumentOutDeclarations = outer
            try {
                if forStatement.Declaration != nil {
                    outer.AddRange(this.TranslateLocalDeclaration(forStatement.Declaration, isConst: false))
                }
                for init in forStatement.Initializers {
                    outer.AddRange(this.TranslateExpressionStatements(init)!!)
                }
            } finally {
                this.state.PendingSpillPrologue = outerSpillPrologue
                this.state.FunctionArgumentOutDeclarations = outerOutDeclarations
            }
            var condition GExpression?
            var conditionPrologue List[GStatement]?
            if forStatement.Condition == nil {
                condition = LiteralExpression.Bool(true)
                conditionPrologue = List[GStatement]()
            } else if this.TryBuildHoistedLoopCondition(
                forStatement.Condition,
                out var hoistedCondition,
                out var hoisted,
                out _
            ) {
                condition = hoistedCondition
                conditionPrologue = hoisted
            } else {
                condition = this.TranslateExpression(forStatement.Condition)
                conditionPrologue = List[GStatement]()
            }
            let incrementorStatements = this.TranslateForIncrementors(forStatement)
            var translatedBody BlockStatement? = this.TranslateStatementAsBlock(forStatement.Statement)
            let bodyStatements = List[GStatement](conditionPrologue!!)
            let hasOwnContinue = incrementorStatements.Count > 0 && BodyContainsOwnLoopContinue(forStatement.Statement)
            let forHasPredeclaredOut = this.ClauseRequiresOutPredeclaration(forStatement.Condition) ||
                forStatement.Initializers.Concat(forStatement.Incrementors).Any(this.ClauseRequiresOutPredeclaration)
            if hasOwnContinue && !forHasPredeclaredOut && OwnLoopContinueCrossesFinally(forStatement.Statement) {
                this.context.ReportUnsupported(
                    forStatement,
                    "a 'continue' inside a 'try'/'finally' within this 'for' loop has no side-effect-preserving G# lowering yet (issue #1732)."
                )
                bodyStatements.AddRange(translatedBody!!.Statements)
                bodyStatements.AddRange(incrementorStatements)
            } else if hasOwnContinue && this.ForUsesSharedContinueIncrementors(forStatement) {
                let continueLabel = this.SyntheticLabelName("forContinue", forStatement)
                translatedBody = cast[BlockStatement](
                    this.RewriteOwnLoopContinue(
                        forStatement,
                        translatedBody,
                        Array.Empty[GStatement](),
                        GotoStatement(continueLabel)
                    )
                )
                bodyStatements.Add(translatedBody)
                bodyStatements.Add(LabeledStatement(continueLabel, BlockStatement(incrementorStatements)))
            } else {
                if hasOwnContinue {
                    translatedBody = this.DuplicateIncrementorsBeforeOwnLoopContinue(
                        forStatement,
                        translatedBody,
                        incrementorStatements
                    )
                }
                if incrementorStatements.Count > 0 &&
                    (
                        forHasPredeclaredOut ||
                            translatedBody!!.Statements.Any(
                                (s GStatement) -> s is LocalDeclarationStatement || s is LocalFunctionStatement
                            )
                    ) {
                    bodyStatements.Add(translatedBody!!)
                } else {
                    bodyStatements.AddRange(translatedBody!!.Statements)
                }
                bodyStatements.AddRange(incrementorStatements)
            }
            outer.Add(WhileStatement(GuardBlockCondition(condition!!), BlockStatement(bodyStatements)))
            return BlockStatement(outer)
        }

        private let continueSources Dictionary[GStatement, ContinueStatementSyntax] =
        Dictionary[GStatement, ContinueStatementSyntax](ReferenceEqualityComparer.Instance)
        private var incrementorLoop ForStatementSyntax?
        private var incrementorContinue ContinueStatementSyntax?

        private func TranslateForIncrementors(
            loop ForStatementSyntax,
            continuation ContinueStatementSyntax? = nil
        ) List[GStatement] {
            let statements = List[GStatement]()
            let oldSpills = this.state.PendingSpillPrologue
            let oldDeclarations = this.state.FunctionArgumentOutDeclarations
            let oldLoop = this.incrementorLoop
            let oldContinue = this.incrementorContinue
            this.state.PendingSpillPrologue = statements
            this.state.FunctionArgumentOutDeclarations = statements
            this.incrementorLoop = loop
            this.incrementorContinue = continuation
            try {
                for incrementor in loop.Incrementors {
                    statements.AddRange(this.TranslateExpressionStatements(incrementor)!!)
                }
            } finally {
                this.state.PendingSpillPrologue = oldSpills
                this.state.FunctionArgumentOutDeclarations = oldDeclarations
                this.incrementorLoop = oldLoop
                this.incrementorContinue = oldContinue
            }
            return statements
        }

        private func ForUsesSharedContinueIncrementors(loop ForStatementSyntax) bool ->
        this.ClauseRequiresOutPredeclaration(loop.Condition) ||
            loop.Initializers.Concat(loop.Incrementors).Any(this.ClauseRequiresOutPredeclaration) ||
            OwnLoopContinueCrossesTryOrUsing(loop.Statement)

        /// Emits a `for` loop's incrementor statements immediately ahead of every `continue` that targets
        /// THIS loop. G#'s while-lowering ((cref:LowerForToWhile)) appends
        /// the incrementors as trailing statements in the lowered `while`
        /// body, but a G# `continue` is a goto straight past the WHOLE body
        /// (ADR-0070's continueLabel) — so without this rewrite the trailing
        /// incrementors are silently skipped on `continue`, unlike C#'s
        /// `for`, which always runs them before re-testing the condition
        /// (issue #1732).
        ///
        /// Operates on the TRANSLATED G# statement tree, not the C# syntax tree:
        /// rebuilding a Roslyn syntax subtree to splice in the incrementors would
        /// re-parent untouched sibling nodes onto a detached tree, breaking any
        /// later `SemanticModel.GetSymbolInfo` call on them
        /// ((cref:ArgumentException) "Syntax node is not within syntax
        /// tree"). The G# AST has no such constraint, so the rewrite happens
        /// here, after translation. Incrementors retain their original Roslyn nodes and are translated for each
        /// source continue site, whose assignment facts can differ from the normal body exit.
        ///
        /// Descent stops at a nested loop ((cref:WhileStatement),
        /// (cref:ForStatement), (cref:DoWhileStatement),
        /// (cref:ForInStatement)) or a nested
        /// (cref:LocalFunctionStatement) — each is its own
        /// `continue` seam, mirroring (cref:BodyContainsOwnLoopContinue).
        /// A `finally` block is left untouched: C# forbids a jump statement
        /// leaving a `finally`, so it can never itself contain an own-loop
        /// `continue`.
        private func DuplicateIncrementorsBeforeOwnLoopContinue(
            forStatement StatementSyntax?,
            body BlockStatement?,
            incrementorStatements IReadOnlyList[GStatement]
        ) BlockStatement? {
            return cast[BlockStatement](this.RewriteOwnLoopContinue(forStatement, body, incrementorStatements))
        }

        private func RewriteOwnLoopContinue(
            forStatement StatementSyntax?,
            statement GStatement?,
            incrementorStatements IReadOnlyList[GStatement],
            replacement GStatement? = nil
        ) GStatement? {
            switch statement {
                case continuation is ContinueStatement {
                    {
                        if replacement != nil {
                            return replacement
                        }
                        let incrementors IReadOnlyList[GStatement] = if forStatement is ForStatementSyntax loop &&
                            this.continueSources.TryGetValue(continuation, out var source) {
                            this.TranslateForIncrementors(loop, source)
                        } else {
                            incrementorStatements
                        }
                        let replaced = List[GStatement](incrementors){statement}
                        return BlockStatement(replaced)
                    }
                }
                case block is BlockStatement {
                    {
                        let rewritten = List[GStatement](block.Statements.Count)
                        for inner in block.Statements {
                            rewritten.Add(
                                this.RewriteOwnLoopContinue(forStatement, inner, incrementorStatements, replacement)!!
                            )
                        }
                        return BlockStatement(rewritten, block.IsUnsafe, block.IsChecked, block.IsUnchecked){
                            SuppressedDiagnostics = block.SuppressedDiagnostics
                        }
                    }
                }
                case ifStatement is IfStatement {
                    {
                        let elseBranch GStatement? = if ifStatement.ElseBranch == nil {
                            default(GStatement?)
                        } else {
                            this.RewriteOwnLoopContinue(
                                forStatement,
                                ifStatement.ElseBranch,
                                incrementorStatements,
                                replacement
                            )
                        }
                        return IfStatement(
                            ifStatement.Condition,
                            cast[BlockStatement](
                                this.RewriteOwnLoopContinue(
                                    forStatement,
                                    ifStatement.Then,
                                    incrementorStatements,
                                    replacement
                                )
                            ),
                            elseBranch
                        )
                    }
                }
                case tryStatement is TryStatement {
                    {
                        let catchClauses = List[CatchClause](tryStatement.CatchClauses.Count)
                        for catchClause in tryStatement.CatchClauses {
                            catchClauses.Add(
                                CatchClause(
                                    catchClause.VariableName,
                                    catchClause.ExceptionType,
                                    cast[BlockStatement](
                                        this.RewriteOwnLoopContinue(
                                            forStatement,
                                            catchClause.Body,
                                            incrementorStatements,
                                            replacement
                                        )
                                    ),
                                    catchClause.Filter
                                )
                            )
                        }
                        return TryStatement(
                            cast[BlockStatement](
                                this.RewriteOwnLoopContinue(
                                    forStatement,
                                    tryStatement.TryBlock,
                                    incrementorStatements,
                                    replacement
                                )
                            ),
                            catchClauses,
                            tryStatement.FinallyBlock
                        )
                    }
                }
                case switchStatement is SwitchStatement {
                    {
                        let cases = List[SwitchStatementCase](switchStatement.Cases.Count)
                        for switchCase in switchStatement.Cases {
                            cases.Add(
                                SwitchStatementCase(
                                    switchCase.Pattern,
                                    cast[BlockStatement](
                                        this.RewriteOwnLoopContinue(
                                            forStatement,
                                            switchCase.Body,
                                            incrementorStatements,
                                            replacement
                                        )
                                    ),
                                    switchCase.Guard
                                )
                            )
                        }
                        return SwitchStatement(switchStatement.Subject, cases)
                    }
                }
                case ifLetStatement is IfLetStatement {
                    {
                        let elseBranch GStatement? = if ifLetStatement.Else == nil {
                            default(GStatement?)
                        } else {
                            this.RewriteOwnLoopContinue(
                                forStatement,
                                ifLetStatement.Else,
                                incrementorStatements,
                                replacement
                            )
                        }
                        return IfLetStatement(
                            ifLetStatement.Bindings,
                            cast[BlockStatement](
                                this.RewriteOwnLoopContinue(
                                    forStatement,
                                    ifLetStatement.Then,
                                    incrementorStatements,
                                    replacement
                                )
                            ),
                            elseBranch,
                            ifLetStatement.Guard
                        )
                    }
                }
                case lockStatement is LockStatement {
                    {
                        return LockStatement(
                            lockStatement.Target,
                            cast[BlockStatement](
                                this.RewriteOwnLoopContinue(
                                    forStatement,
                                    lockStatement.Body,
                                    incrementorStatements,
                                    replacement
                                )
                            )
                        )
                    }
                }
                case fixedStatement is FixedStatement {
                    {
                        return FixedStatement(
                            fixedStatement.Name,
                            fixedStatement.PointerType,
                            fixedStatement.Source,
                            cast[BlockStatement](
                                this.RewriteOwnLoopContinue(
                                    forStatement,
                                    fixedStatement.Body,
                                    incrementorStatements,
                                    replacement
                                )
                            )
                        )
                    }
                }
                case labeledStatement is LabeledStatement {
                    {
                        return LabeledStatement(
                            labeledStatement.Label,
                            this.RewriteOwnLoopContinue(
                                forStatement,
                                labeledStatement.Statement,
                                incrementorStatements,
                                replacement
                            )
                        )
                    }
                }
                case WhileStatement,
                WhileLetStatement,
                ForStatement,
                DoWhileStatement,
                ForInStatement,
                ForTupleInStatement,
                LocalFunctionStatement {
                    return statement
                }
                default {
                    // Any other body-carrying G# statement kind that reaches
                    // here was missed by the cases above. Silently returning
                    // it unchanged would let an own-loop `continue` buried
                    // inside it skip the duplicated incrementors — the same
                    // silent miscompile this rewrite exists to fix (issue
                    // #1732). Report it instead of guessing a lowering.
                    if ContainsOwnLoopContinue(statement) {
                        this.context.ReportUnsupported(
                            forStatement,
                            "a 'continue' inside a '${statement!!.GetType().Name}' within this 'for' loop has no incrementor-duplication lowering yet (issue #1732)."
                        )
                    }
                    return statement
                }
            }
        }

        private func IsLocalReassigned(local ILocalSymbol?) bool {
            // A local is mutable in G# (`var`) when it is assigned, incremented,
            // decremented, OR passed by `ref`/`out` (which cs2gs renders as an
            // address-of `&arg`): taking the address of an immutable `let` is
            // rejected by gsc with GS9005 ("Cannot take address of constant").
            // Delegate to the general symbol walk, which already covers the
            // `ref`/`out` argument case, so both paths stay consistent.
            return this.IsSymbolReassigned(local, this.state.CurrentBodyScope)
        }

        private func PatternBindingNeedsStorage(local ILocalSymbol) bool ->
        this.IsClosureAssignedVariable(local) ||
            this.GetStorageRefKind(
                local,
                this.state.CurrentBodyScope ?? local.DeclaringSyntaxReferences[0].SyntaxTree.GetRoot()
            ) != RefKind.None

        private func GetStorageRefKind(symbol ISymbol, scope_ SyntaxNode) RefKind -> if this.IsSymbolReassigned(
            symbol,
            scope_
        ) {
            RefKind.Ref
        } else if this.GetScopeWriteIndex(scope_).ReadonlyAddresses.ContainsKey(symbol) {
            RefKind.In
        } else {
            RefKind.None
        }

        private func PatternBindingStorageType(local ILocalSymbol) ITypeSymbol ->
        if this.effectiveTypes.TryGetProjectedLocalType(local, out var projectedType) && projectedType != nil {
            projectedType
        } else {
            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
        }

        private func BindsTo(expression ExpressionSyntax?, target ISymbol?) bool -> CSharpToGSharpTranslator.BindsTo(
            expression,
            target,
            this.context.SemanticModel
        )

        // Shared by declaration mutability and smart-cast invalidation so tuple,
        // ref/out, address-of, and ref-alias writes cannot drift apart. A write
        // through value-type storage (`x.N = 1`, `ref x.N`, or a mutating struct
        // call `x.Mutate()`) writes `x` itself (issue #4302).
        private func SyntaxNodeWritesSymbol(
            node SyntaxNode,
            symbol ISymbol?
        ) bool -> CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(node, symbol, this.context.SemanticModel)

        // Returns true when <paramref name="symbol"/> is assigned, incremented,
        // decremented, or passed by ref/out anywhere in <paramref name="scope"/>.
        // Generalises <see cref="IsLocalReassigned"/> to any symbol (used for
        // value parameters, which are read-only in G#).
        private func IsSymbolReassigned(symbol ISymbol?, $scope SyntaxNode?) bool {
            if $scope == nil {
                return false
            }
            let key = (symbol, $scope)
            if this.state.SymbolReassignedCache.TryGetValue(key, out var cached) {
                return cached
            }
            let result = this.ComputeIsSymbolReassigned(symbol, $scope)
            this.state.SymbolReassignedCache[key] = result
            return result
        }

        private let scopeWriteCandidates Dictionary[(SemanticModel, SyntaxNode), ScopeWriteIndex] = Dictionary[
            (SemanticModel, SyntaxNode),
            ScopeWriteIndex
        ]()

        private class ScopeWriteIndex {
            public let Writes Dictionary[ISymbol, List[SyntaxNode]] = Dictionary[ISymbol, List[SyntaxNode]](
                SymbolEqualityComparer.Default
            )
            public let Assignments Dictionary[ISymbol, List[AssignmentExpressionSyntax]] = Dictionary[
                ISymbol,
                List[AssignmentExpressionSyntax]
            ](SymbolEqualityComparer.Default)
            public let Declarations Dictionary[string, List[ISymbol]] = Dictionary[string, List[ISymbol]](
                StringComparer.Ordinal
            )
            public let AddressNames Dictionary[ISymbol, List[SyntaxNode]] = Dictionary[ISymbol, List[SyntaxNode]](
                SymbolEqualityComparer.Default
            )
            public let ReadonlyAddresses Dictionary[ISymbol, List[SyntaxNode]] = Dictionary[ISymbol, List[SyntaxNode]](
                SymbolEqualityComparer.Default
            )

            public func AssignmentsFor(symbol ISymbol?) IReadOnlyList[AssignmentExpressionSyntax] {
                return if symbol != nil && this.Assignments.TryGetValue(symbol, out var candidates) {
                    cast[IReadOnlyList[AssignmentExpressionSyntax]](candidates)
                } else {
                    Array.Empty[AssignmentExpressionSyntax]()
                }
            }
        }

        private func GetScopeWriteIndex(scope_ SyntaxNode) ScopeWriteIndex {
            if scope_.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                using let modelScope = this.context.UseSemanticModelFor(scope_.SyntaxTree)
                return this.GetScopeWriteIndex(scope_)
            }
            let key = (this.context.SemanticModel, scope_)
            if this.scopeWriteCandidates.TryGetValue(key, out var cached) {
                return cached
            }
            let index = ScopeWriteIndex()
            let bindings = Dictionary[ExpressionSyntax, ISymbol?](ReferenceEqualityComparer.Instance)
            // Include nested executables, as the original reassignment walk does.
            for node in scope_.DescendantNodesAndSelf() {
                CompilationMeasurements.Count("translation.reassignment_node_visits")
                let target ExpressionSyntax? = switch node {
                    case assignment is AssignmentExpressionSyntax: assignment.Left
                    case prefix is PrefixUnaryExpressionSyntax: prefix.Operand
                    case postfix is PostfixUnaryExpressionSyntax: postfix.Operand
                    case argument is ArgumentSyntax: argument.Expression
                    case InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax member}: member.Expression
                    case invocation is InvocationExpressionSyntax: DirectConditionalCallReceiver(invocation)
                    case reference is RefExpressionSyntax: reference.Expression
                    case member is MemberAccessExpressionSyntax: member.Expression
                    case element is ElementAccessExpressionSyntax: element.Expression
                    default: default(ExpressionSyntax?)
                }
                if target != nil {
                    this.IndexScopeWriteTarget(index.Writes, bindings, node, target)
                    if node is AssignmentExpressionSyntax assignment &&
                        CSharpToGSharpTranslator.UnwrapParenthesesAndSuppressions(assignment.Left) is {} directTarget &&
                        this.ScopeBoundSymbol(bindings, directTarget) is {} assignedSymbol {
                        if !index.Assignments.TryGetValue(assignedSymbol, out var assignments) {
                            assignments = List[AssignmentExpressionSyntax]()
                            index.Assignments.Add(assignedSymbol, assignments)
                        }
                        assignments.Add(assignment)
                    }
                }
                let declaredName string? = switch node {
                    case declaration is VariableDeclaratorSyntax: declaration.Identifier.ValueText
                    case designation is SingleVariableDesignationSyntax: designation.Identifier.ValueText
                    case loop is ForEachStatementSyntax: loop.Identifier.ValueText
                    case caught is CatchDeclarationSyntax: caught.Identifier.ValueText
                    case parameter is ParameterSyntax: parameter.Identifier.ValueText
                    default: default(string?)
                }
                if declaredName != nil {
                    CompilationMeasurements.Count("translation.scope_declaration_symbol_queries")
                    let declared = this.context.GetDeclaredSymbol(node)
                    if declared is ILocalSymbol or IParameterSymbol {
                        if !index.Declarations.TryGetValue(declaredName, out var declarations) {
                            declarations = List[ISymbol]()
                            index.Declarations.Add(declaredName, declarations)
                        }
                        declarations.Add(declared)
                    }
                }
                let addressOperand ExpressionSyntax? = switch node {
                    case reference is RefExpressionSyntax: reference.Expression
                    case prefix is PrefixUnaryExpressionSyntax when prefix.IsKind(SyntaxKind.AddressOfExpression):
                    prefix.Operand
                    default: default(ExpressionSyntax?)
                }
                if addressOperand != nil {
                    if node is RefExpressionSyntax reference && this.IsReadOnlyReference(reference) {
                        this.IndexScopeWriteTarget(index.ReadonlyAddresses, bindings, node, addressOperand)
                    }
                    // Keep every operand name, including indices, as CollectAddressTakenNames does.
                    for operandNode in addressOperand.DescendantNodesAndSelf() {
                        CompilationMeasurements.Count("translation.scope_address_node_visits")
                        if operandNode is IdentifierNameSyntax name &&
                            this.ScopeBoundSymbol(bindings, name) is {} addressed {
                            if !index.AddressNames.TryGetValue(addressed, out var addresses) {
                                addresses = List[SyntaxNode]()
                                index.AddressNames.Add(addressed, addresses)
                            }
                            addresses.Add(node)
                        }
                    }
                }
            }
            this.IndexReadonlyScopeStorage(scope_, index, bindings)
            this.scopeWriteCandidates.Add(key, index)
            CompilationMeasurements.Count("translation.scope_write_indexes")
            return index
        }

        private func IndexReadonlyScopeStorage(
            scope_ SyntaxNode,
            index ScopeWriteIndex,
            bindings Dictionary[ExpressionSyntax, ISymbol?]
        ) {
            let syntax = Stack[SyntaxNode]()
            let operations = Stack[IOperation]()
            syntax.Push(scope_)
            while syntax.Count > 0 {
                let node = syntax.Pop()
                if this.context.SemanticModel.GetOperation(node) is {} operation {
                    operations.Push(operation)
                } else {
                    for child in node.ChildNodes() {
                        syntax.Push(child)
                    }
                }
            }
            while operations.Count > 0 {
                let operation = operations.Pop()
                if operation is INameOfOperation {
                    continue
                }
                if operation is IArgumentOperation{Parameter: {} parameter, Value: {} value} argument &&
                    (parameter.RefKind == RefKind.In || parameter.RefKind == RefKind.RefReadOnlyParameter) &&
                    (
                        argument.Syntax is ArgumentSyntax explicitArgument &&
                            explicitArgument.RefKindKeyword.IsKind(SyntaxKind.InKeyword) ||
                            this.PassesInArgumentWithoutConversion(argument)
                    ) &&
                    value.Syntax is ExpressionSyntax operand {
                    this.IndexScopeWriteTarget(index.ReadonlyAddresses, bindings, operation.Syntax, operand)
                }
                let receiver IOperation? = switch operation {
                    case invocation is IInvocationOperation when invocation.TargetMethod.IsReadOnly: invocation.Instance
                    case property is IPropertyReferenceOperation when property.Property.GetMethod?.IsReadOnly == true:
                    property.Instance
                    default: default(IOperation?)
                }
                if receiver != nil &&
                    TranslationContext.GetRawCSharpOpType(receiver, RawRoslynTypeReason.SyntaxDispatch)?.IsValueType ==
                        true &&
                    IsVariableStorageOperation(receiver) &&
                    receiver.Syntax is ExpressionSyntax operand {
                    this.IndexScopeWriteTarget(index.ReadonlyAddresses, bindings, operation.Syntax, operand)
                }
                for child in operation.ChildOperations {
                    operations.Push(child)
                }
            }
        }

        private func ScopeBoundSymbol(
            bindings Dictionary[ExpressionSyntax, ISymbol?],
            expression ExpressionSyntax
        ) ISymbol? {
            if !bindings.TryGetValue(expression, out var symbol) {
                CompilationMeasurements.Count("translation.reassignment_symbol_queries")
                symbol = this.context.GetSymbolInfo(expression).Symbol
                bindings.Add(expression, symbol)
            }
            return symbol
        }

        // Index possible storage roots. SyntaxNodeWritesSymbol retains every semantic and readonly decision.
        private func IndexScopeWriteTarget(
            candidates Dictionary[ISymbol, List[SyntaxNode]],
            bindings Dictionary[ExpressionSyntax, ISymbol?],
            write SyntaxNode,
            target ExpressionSyntax
        ) {
            var current ExpressionSyntax? = target
            while current != nil {
                CompilationMeasurements.Count("translation.reassignment_storage_target_visits")
                current = CSharpToGSharpTranslator.UnwrapParenthesesAndSuppressions(current)
                let symbol = this.ScopeBoundSymbol(bindings, current!!)
                if symbol != nil {
                    if !candidates.TryGetValue(symbol, out var writes) {
                        writes = List[SyntaxNode]()
                        candidates.Add(symbol, writes)
                    }
                    if writes.Count == 0 || !object.ReferenceEquals(writes[writes.Count - 1], write) {
                        writes.Add(write)
                        CompilationMeasurements.Count("translation.scope_write_candidates")
                    }
                }
                if current is RefExpressionSyntax refExpr {
                    current = refExpr.Expression
                    continue
                }
                if current is ConditionalExpressionSyntax condExpr &&
                    (
                        CSharpToGSharpTranslator.UnwrapParenthesesAndSuppressions(
                            condExpr.WhenTrue
                        ) is RefExpressionSyntax ||
                            CSharpToGSharpTranslator.UnwrapParenthesesAndSuppressions(
                                condExpr.WhenFalse
                            ) is RefExpressionSyntax
                    ) {
                    this.IndexScopeWriteTarget(candidates, bindings, write, condExpr.WhenTrue)
                    this.IndexScopeWriteTarget(candidates, bindings, write, condExpr.WhenFalse)
                    return
                }
                if current is TupleExpressionSyntax tuple {
                    for argument in tuple.Arguments {
                        this.IndexScopeWriteTarget(candidates, bindings, write, argument.Expression)
                    }
                }
                let receiver ExpressionSyntax? = switch current {
                    case member is MemberAccessExpressionSyntax: member.Expression
                    case element is ElementAccessExpressionSyntax: element.Expression
                    default: default(ExpressionSyntax?)
                }
                if receiver != nil {
                    CompilationMeasurements.Count("translation.reassignment_receiver_type_queries")
                    // Unknown receiver types stay conservative in this index.
                    if CSharpToGSharpTranslator.IsReferenceStorageBoundary(
                        this.context.GetRawCSharpExpressionType(receiver, RawRoslynTypeReason.SyntaxDispatch)
                    ) {
                        return
                    }
                }
                current = receiver
            }
        }

        private func ComputeIsSymbolReassigned(symbol ISymbol?, $scope SyntaxNode) bool {
            for node in this.ScopeSymbolWriteCandidates($scope, symbol) {
                if this.SyntaxNodeWritesSymbol(node, symbol) {
                    return true
                }
            }
            return false
        }

        private func ScopeSymbolWriteCandidates(
            scope_ SyntaxNode,
            symbol ISymbol?,
            excludeNested bool = false,
            includeSelf bool = false
        ) sequence[SyntaxNode] {
            let index = this.GetScopeWriteIndex(scope_)
            if symbol != nil && index.Writes.TryGetValue(symbol, out var candidates) {
                for candidate in candidates {
                    CompilationMeasurements.Count("translation.reassignment_node_visits")
                    if !includeSelf && object.ReferenceEquals(candidate, scope_) {
                        continue
                    }
                    if this.IsEmittedScopeCandidate(candidate, scope_, excludeNested) {
                        yield candidate
                    }
                }
            }
        }

        private let emittedScopeCandidates Dictionary[
            (CSharpCompilation, SemanticModel, SyntaxNode, bool),
            Dictionary[SyntaxNode, bool]
        ] = Dictionary[(CSharpCompilation, SemanticModel, SyntaxNode, bool), Dictionary[SyntaxNode, bool]]()

        private func IsEmittedScopeCandidate(candidate SyntaxNode, scope_ SyntaxNode, excludeNested bool = false) bool {
            // Drop checks use raw bindings and source symbol state, not emission state.
            let key = (this.context.Compilation, this.context.SemanticModel, scope_, excludeNested)
            if !this.emittedScopeCandidates.TryGetValue(key, out var answers) {
                answers = Dictionary[SyntaxNode, bool](ReferenceEqualityComparer.Instance)
                this.emittedScopeCandidates.Add(key, answers)
            }
            if answers.TryGetValue(candidate, out var cached) {
                return cached
            }
            let visited = List[SyntaxNode]()
            var emitted = true
            for var ancestor SyntaxNode? = candidate; ancestor != nil; ancestor = ancestor!!.Parent {
                if answers.TryGetValue(ancestor, out var answer) {
                    emitted = answer
                    break
                }
                CompilationMeasurements.Count("translation.scope_boundary_visits")
                visited.Add(ancestor)
                if this.IsDroppedStatementOrLoopClause(ancestor) ||
                    (excludeNested && !object.ReferenceEquals(ancestor, scope_) && this.IsClosureBoundary(ancestor)) {
                    emitted = false
                    break
                }
                if object.ReferenceEquals(ancestor, scope_) {
                    break
                }
            }
            for ancestor in visited {
                answers.Add(ancestor, emitted)
            }
            return emitted
        }

        // Issue #4709: whether an uninitialized struct local is written through
        // one of its fields or elements inside the current body scope.
        private func RequiresStructFieldWiseDefaultInitializer(local ILocalSymbol?) bool {
            if local == nil ||
                TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch).TypeKind !=
                    TypeKind.Struct ||
                TranslationContext
                    .GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                    .OriginalDefinition
                    .SpecialType == SpecialType.System_Nullable_T ||
                this.state.CurrentBodyScope == nil {
                return false
            }
            for node in this.state.CurrentBodyScope!!.DescendantNodes() {
                if CSharpToGSharpTranslator.SyntaxNodeWritesMemberOfSymbol(node, local, this.context.SemanticModel) {
                    return true
                }
            }
            return false
        }

        shared {
            // True for a node that starts a NEW `continue` seam: a nested loop (its
            // own `continue` target) or a lambda/local function (C# forbids a jump
            // statement crossing that boundary at all). Shared by the do-while tail
            // hoist scan (issue #1723) and the for→while incrementor-on-continue fix
            // (issue #1732) so both agree on what "targets THIS loop" means. Note a
            // `switch` is NOT a boundary: `continue` (unlike `break`) passes through a
            // `switch` straight to the enclosing loop.
            private func IsOwnLoopContinueBoundary(node SyntaxNode) bool -> node is ForStatementSyntax ||
                node is ForEachStatementSyntax ||
                node is ForEachVariableStatementSyntax ||
                node is WhileStatementSyntax ||
                node is DoStatementSyntax ||
                node is AnonymousFunctionExpressionSyntax ||
                node is LocalFunctionStatementSyntax

            // True when `body` has a `continue` that targets THIS loop. Descent stops
            // at any nested loop/switch (its own `continue`/`break` seam) and at
            // nested lambdas/local functions (their own statement seam), so a
            // `continue` inside an inner `for`/`foreach`/`while`/`do`/`switch` does
            // NOT count — it never reaches this loop's do-while tail hoist (issue
            // #1723).
            private func BodyContainsOwnLoopContinue(body StatementSyntax) bool {
                let DescendGuard = func(node SyntaxNode) bool {
                    return !IsOwnLoopContinueBoundary(node)
                }
                return body
                    .DescendantNodesAndSelf(descendIntoChildren: DescendGuard)
                    .OfType[ContinueStatementSyntax]()
                    .Any()
            }

            // True when an own-loop `continue` inside `body` sits under a `try` that
            // has a `finally` clause (reachable without crossing this loop's own
            // boundary). C# runs that `finally` on the way out of the `continue`
            // BEFORE the for-loop's incrementors re-run; duplicating the incrementors
            // right before the `continue` (see
            // <see cref="DuplicateIncrementorsBeforeOwnLoopContinue"/>) would instead
            // run them BEFORE the `finally`, reordering an observable side effect.
            // This shape has no faithful lowering here, so the caller reports it
            // instead of silently reordering (issue #1732).
            private func OwnLoopContinueCrossesFinally(body StatementSyntax) bool {
                let DescendGuard = func(node SyntaxNode) bool {
                    return !IsOwnLoopContinueBoundary(node)
                }
                for continueStatement in body
                    .DescendantNodesAndSelf(descendIntoChildren: DescendGuard)
                    .OfType[ContinueStatementSyntax]() {
                    for var ancestor SyntaxNode? = continueStatement.Parent;
                        ancestor != nil;
                        ancestor = ancestor!!.Parent {
                        if ancestor is TryStatementSyntax tryStatement && tryStatement.Finally != nil {
                            return true
                        }
                        if ancestor == body {
                            break
                        }
                    }
                }
                return false
            }

            private func OwnLoopContinueCrossesTryOrUsing(body StatementSyntax) bool {
                let DescendGuard = func(node SyntaxNode) bool {
                    return !IsOwnLoopContinueBoundary(node)
                }
                for continueStatement in body
                    .DescendantNodesAndSelf(descendIntoChildren: DescendGuard)
                    .OfType[ContinueStatementSyntax]() {
                    for var ancestor SyntaxNode? = continueStatement.Parent;
                        ancestor != nil;
                        ancestor = ancestor!!.Parent {
                        if ancestor is TryStatementSyntax ||
                            ancestor is UsingStatementSyntax ||
                            ancestor is LockStatementSyntax {
                            return true
                        }
                        if ancestor is BlockSyntax block &&
                            block
                                .Statements
                                .OfType[LocalDeclarationStatementSyntax]()
                                .Any(
                                    (l LocalDeclarationStatementSyntax) -> l.UsingKeyword != default(SyntaxToken) &&
                                        l.SpanStart < continueStatement.SpanStart
                                ) {
                            return true
                        }
                        if ancestor == body {
                            break
                        }
                    }
                }
                return false
            }

            // Flattens the left-to-right top-level `&&` operands of a condition into
            // `clauses`. Parentheses are transparent for the split.
            private func FlattenAndClauses(expression ExpressionSyntax?, clauses List[ExpressionSyntax]) {
                var expr ExpressionSyntax? = expression
                while expr is ParenthesizedExpressionSyntax paren {
                    expr = paren.Expression
                }
                if expr is BinaryExpressionSyntax binary && binary.IsKind(SyntaxKind.LogicalAndExpression) {
                    FlattenAndClauses(binary.Left, clauses)
                    FlattenAndClauses(binary.Right, clauses)
                } else {
                    clauses.Add(expr!!)
                }
            }

            private func UnwrapLogicalNot(expression ExpressionSyntax, out negated bool) ExpressionSyntax {
                negated = false
                var current = expression
                while true {
                    if current is ParenthesizedExpressionSyntax paren {
                        current = paren.Expression
                    } else if current is PrefixUnaryExpressionSyntax prefix &&
                        prefix.IsKind(SyntaxKind.LogicalNotExpression) {
                        negated = !negated
                        current = prefix.Operand
                    } else {
                        return current
                    }
                }
            }

            // Cheap presence check used only to decide whether a clause needs the
            // hoist path at all; the short-circuit/`?:` safety analysis and the
            // actual hoisting happen once, in HoistLoopConditionClause.
            private func ClauseContainsAssignment(clause ExpressionSyntax) bool -> EagerExecutionNodes(clause)
                .OfType[AssignmentExpressionSyntax]()
                .Any(AssignmentRequiresStatementLowering)

            private func EagerExecutionNodes(node SyntaxNode?) sequence[SyntaxNode?] {
                if node is AnonymousFunctionExpressionSyntax || node is LocalFunctionStatementSyntax {
                    yield break
                }
                let children = if node is QueryExpressionSyntax query {
                    cast[IEnumerable[SyntaxNode]](EagerQuerySources(query))
                } else {
                    node!!.ChildNodes()
                }
                for child in children {
                    for descendant in EagerExecutionNodes(child) {
                        yield descendant
                    }
                }
                yield node
            }

            private func PatternIntroducesBinding(pattern PatternSyntax?) bool -> pattern!!
                .DescendantNodesAndSelf()
                .OfType[SingleVariableDesignationSyntax]()
                .Any()

            private func ExpressionDeclaresOutVar(expression ExpressionSyntax) bool -> expression
                .DescendantNodesAndSelf()
                .OfType[DeclarationExpressionSyntax]()
                .Any()

            // True when `scrutineeType` is a non-nullable reference convertible to
            // `target` by identity or base/interface — i.e. `scrutinee is target` is
            // statically guaranteed.
            private func IsAssignableNonNull(scrutineeType ITypeSymbol?, target ITypeSymbol?) bool {
                if scrutineeType == nil ||
                    target == nil ||
                    scrutineeType.TypeKind == TypeKind.TypeParameter ||
                    target.TypeKind == TypeKind.TypeParameter ||
                    NullabilityImportAdapter.IsDeclaredNullable(scrutineeType) {
                    return false
                }
                for var t ITypeSymbol? = scrutineeType; t != nil; t = t!!.BaseType {
                    if SymbolEqualityComparer.Default.Equals(t, target) {
                        return true
                    }
                }
                return scrutineeType.AllInterfaces.Any(
                    (i INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(i, target)
                )
            }

            private func BreakIf(condition GExpression) GStatement -> IfStatement(
                condition,
                BlockStatement([]GStatement{BreakStatement()})
            )

            private func Negate(expression GExpression?) GExpression -> UnaryExpression(
                "!",
                ParenthesizedExpression(expression)
            )

            // Extracts the target type and single-variable designation from a positive
            // declaration / recursive type-pattern (`x is T t`, `x is T { } t`). Returns
            // false for any other pattern shape (constant, relational, property
            // subpatterns, multi-variable designations).
            private func TryExtractSingleVarTypePattern(
                pattern PatternSyntax,
                out typeSyntax TypeSyntax?,
                out single SingleVariableDesignationSyntax?
            ) bool {
                typeSyntax = nil
                single = nil
                var designation VariableDesignationSyntax?
                switch pattern {
                    case declaration is DeclarationPatternSyntax {
                        typeSyntax = declaration.Type
                        designation = declaration.Designation
                    }
                    case RecursivePatternSyntax{Type: {} recursiveType} recursive
                        when(recursive.PropertyPatternClause is nil or {Subpatterns: {Count: 0}}) {
                        typeSyntax = recursiveType
                        designation = recursive.Designation
                    }
                    default {
                        return false
                    }
                }
                single = designation as SingleVariableDesignationSyntax
                return single != nil
            }

            private func CollectLogicalOrTerms(expression ExpressionSyntax, terms List[ExpressionSyntax]) {
                if expression is BinaryExpressionSyntax binary && binary.IsKind(SyntaxKind.LogicalOrExpression) {
                    CollectLogicalOrTerms(binary.Left, terms)
                    CollectLogicalOrTerms(binary.Right, terms)
                    return
                }
                terms.Add(expression)
            }

            private func TryExtractNegatedGuardPattern(
                condition ExpressionSyntax,
                out isPattern IsPatternExpressionSyntax?,
                out typeSyntax TypeSyntax?,
                out designation VariableDesignationSyntax?,
                out residualPattern RecursivePatternSyntax?
            ) bool {
                if !TryGetNegatedPattern(condition, out isPattern, out var negatedPattern) {
                    typeSyntax = nil
                    designation = nil
                    residualPattern = nil
                    return false
                }
                typeSyntax = nil
                designation = nil
                residualPattern = nil
                if isPattern == nil {
                    return false
                }
                switch negatedPattern {
                    case declaration is DeclarationPatternSyntax {
                        typeSyntax = declaration.Type
                        designation = declaration.Designation
                        return true
                    }
                    case RecursivePatternSyntax{Type: {} recursiveType} recursive {
                        typeSyntax = recursiveType
                        designation = recursive.Designation
                        if recursive.PositionalPatternClause != nil ||
                            recursive.PropertyPatternClause is {Subpatterns: {Count: > 0}} {
                            residualPattern = recursive
                        }
                        return true
                    }
                    case RecursivePatternSyntax{Type: nil} bareRecursive {
                        designation = bareRecursive.Designation
                        if bareRecursive.PositionalPatternClause != nil ||
                            bareRecursive.PropertyPatternClause is {Subpatterns: {Count: > 0}} {
                            residualPattern = bareRecursive
                        }
                        return true
                    }
                    default {
                        return false
                    }
                }
            }

            private func TryGetNegatedPattern(
                condition ExpressionSyntax?,
                out isPattern IsPatternExpressionSyntax?,
                out positivePattern PatternSyntax?
            ) bool {
                var condition = condition
                condition = Unparenthesize(condition)
                if condition is IsPatternExpressionSyntax directPattern &&
                    directPattern.Pattern is UnaryPatternSyntax notPattern &&
                    notPattern.IsKind(SyntaxKind.NotPattern) {
                    isPattern = directPattern
                    positivePattern = notPattern.Pattern
                    return true
                }
                if condition is PrefixUnaryExpressionSyntax logicalNot &&
                    logicalNot.IsKind(SyntaxKind.LogicalNotExpression) &&
                    Unparenthesize(logicalNot.Operand) is IsPatternExpressionSyntax parenthesizedPattern {
                    isPattern = parenthesizedPattern
                    positivePattern = parenthesizedPattern.Pattern
                    return true
                }
                isPattern = nil
                positivePattern = nil
                return false
            }

            private func StatementAlwaysExits(statement StatementSyntax) bool -> switch statement {
                case _ is ReturnStatementSyntax or
                    _ is ThrowStatementSyntax or
                    _ is BreakStatementSyntax or
                    _ is ContinueStatementSyntax or
                    _ is GotoStatementSyntax: true
                case yieldStmt is YieldStatementSyntax when yieldStmt.IsKind(SyntaxKind.YieldBreakStatement): true
                case BlockSyntax{Statements: {Count: > 0}} block: StatementAlwaysExits(
                    block.Statements[block.Statements.Count - 1]
                )
                default: false
            }

            private func FreshPatternMatchName(localName string?, $scope SyntaxNode) string {
                let used = HashSet[string](
                    $scope
                        .DescendantTokens()
                        .Where((token SyntaxToken) -> token.IsKind(SyntaxKind.IdentifierToken))
                        .Select((token SyntaxToken) -> token.ValueText),
                    StringComparer.Ordinal
                )
                let stem = localName + "Match"
                var candidate = stem
                for var suffix = 2; used.Contains(candidate); suffix++ {
                    candidate = stem + suffix.ToString()
                }
                return candidate
            }

            // Returns a nullable (`T?`) copy of a type reference, preserving the
            // concrete reference kind (named/array/pointer/tuple). Used when hoisting a
            // negated type-pattern guard local so the `== nil` test type-checks.
            private func MakeNullable(reference GTypeReference?) GTypeReference? {
                return switch reference {
                    case named is NamedTypeReference: cast[GTypeReference](
                        NamedTypeReference(named.Name, named.TypeArguments, named.ContainingType){IsNullable = true}
                    )
                    case array is ArrayTypeReference: cast[GTypeReference](
                        ArrayTypeReference(array.ElementType, array.Rank){IsNullable = true}
                    )
                    case pointer is PointerTypeReference: cast[GTypeReference](
                        PointerTypeReference(pointer.ElementType){IsNullable = true}
                    )
                    case slice is NativeSliceTypeReference: cast[GTypeReference](
                        NativeSliceTypeReference(slice.ElementType, slice.IsReadOnly){IsNullable = true}
                    )
                    case managed is ManagedReferenceTypeReference: cast[GTypeReference](
                        ManagedReferenceTypeReference(managed.ElementType, managed.IsReadOnly){IsNullable = true}
                    )
                    case tuple is TupleTypeReference: cast[GTypeReference](
                        TupleTypeReference(tuple.ElementTypes, tuple.ElementNames){IsNullable = true}
                    )
                    case arrow is ArrowTypeReference: cast[GTypeReference](
                        ArrowTypeReference(arrow.ParameterTypes, arrow.ReturnTypes, arrow.IsAsync){IsNullable = true}
                    )
                    default: reference
                }
            }

            // True when `statement` (a TRANSLATED G# node) transitively holds a
            // `ContinueStatement` that targets THIS loop, mirroring
            // <see cref="BodyContainsOwnLoopContinue"/> but walking the G# AST
            // instead of the C# syntax tree — used by <see
            // cref="RewriteOwnLoopContinue"/>'s `default` arm so an unhandled
            // body-carrying G# statement kind is reported (issue #1732) instead of
            // silently passing an unrewritten own-loop `continue` through (which
            // would skip the duplicated incrementors, reproducing the original
            // miscompile). Boundaries match <see cref="RewriteOwnLoopContinue"/>:
            // a nested loop or local function never contributes its own
            // `continue`s to this check.
            private func ContainsOwnLoopContinue(statement GStatement?) bool {
                switch statement {
                    case ContinueStatement {
                        return true
                    }
                    case block is BlockStatement {
                        for inner in block.Statements {
                            if ContainsOwnLoopContinue(inner) {
                                return true
                            }
                        }
                        return false
                    }
                    case ifStatement is IfStatement {
                        return ContainsOwnLoopContinue(ifStatement.Then) ||
                            (ifStatement.ElseBranch != nil && ContainsOwnLoopContinue(ifStatement.ElseBranch))
                    }
                    case tryStatement is TryStatement {
                        if ContainsOwnLoopContinue(tryStatement.TryBlock) {
                            return true
                        }
                        for catchClause in tryStatement.CatchClauses {
                            if ContainsOwnLoopContinue(catchClause.Body) {
                                return true
                            }
                        }
                        // FinallyBlock deliberately excluded: C# forbids a jump
                        // statement leaving a `finally`, so it can never itself
                        // hold an own-loop `continue`.
                        return false
                    }
                    case switchStatement is SwitchStatement {
                        for switchCase in switchStatement.Cases {
                            if ContainsOwnLoopContinue(switchCase.Body) {
                                return true
                            }
                        }
                        return false
                    }
                    case ifLetStatement is IfLetStatement {
                        return ContainsOwnLoopContinue(ifLetStatement.Then) ||
                            (ifLetStatement.Else != nil && ContainsOwnLoopContinue(ifLetStatement.Else))
                    }
                    case lockStatement is LockStatement {
                        return ContainsOwnLoopContinue(lockStatement.Body)
                    }
                    case fixedStatement is FixedStatement {
                        return ContainsOwnLoopContinue(fixedStatement.Body)
                    }
                    case labeledStatement is LabeledStatement {
                        return ContainsOwnLoopContinue(labeledStatement.Statement)
                    }
                    case WhileStatement,
                    WhileLetStatement,
                    ForStatement,
                    DoWhileStatement,
                    ForInStatement,
                    ForTupleInStatement,
                    LocalFunctionStatement {
                        return false
                    }
                    default {
                        return false
                    }
                }
            }
        }
    }

    shared {
        // Shared by declaration mutability, smart casts and taint guard proofs.
        internal func SyntaxNodeWritesSymbol(node SyntaxNode, symbol ISymbol?, model SemanticModel) bool {
            CompilationMeasurements.Count("translation.reassignment_write_probes")
            return switch node {
                case assignment is AssignmentExpressionSyntax when WritesStorageOf(assignment.Left, symbol, model): true
                case AssignmentExpressionSyntax{Left: TupleExpressionSyntax tuple}
                    when TupleAssignmentTargetsInclude(tuple, symbol, model): true
                case postfix is PostfixUnaryExpressionSyntax
                    when(
                        postfix.IsKind(SyntaxKind.PostIncrementExpression) ||
                            postfix.IsKind(SyntaxKind.PostDecrementExpression)
                    ) &&
                        WritesStorageOf(postfix.Operand, symbol, model): true
                case prefix is PrefixUnaryExpressionSyntax
                    when(
                        prefix.IsKind(SyntaxKind.PreIncrementExpression) ||
                            prefix.IsKind(SyntaxKind.PreDecrementExpression) ||
                            prefix.IsKind(SyntaxKind.AddressOfExpression)
                    ) &&
                        WritesStorageOf(prefix.Operand, symbol, model): true
                case argument is ArgumentSyntax
                    when(
                        argument.RefOrOutKeyword.IsKind(SyntaxKind.RefKeyword) ||
                            argument.RefOrOutKeyword.IsKind(SyntaxKind.OutKeyword)
                    ) &&
                        WritesStorageOf(argument.Expression, symbol, model): true
                case InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax member} invocation
                    when ExtensionReceiverWritesSymbol(invocation, member.Expression, symbol, model) ||
                        MutatingStructCallWritesSymbol(invocation, member.Expression, symbol, model): true
                case invocation is InvocationExpressionSyntax
                    when DirectConditionalCallReceiver(invocation) is {} receiver &&
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            receiver,
                            RawRoslynTypeReason.SyntaxDispatch
                        )
                is ITypeParameterSymbol{IsReferenceType: false} &&
                        MutatingStructCallWritesSymbol(invocation, receiver, symbol, model): true
                case refOf is RefExpressionSyntax
                    when WritesStorageOf(refOf.Expression, symbol, model) &&
                        !(
                            refOf.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} &&
                                model.GetDeclaredSymbol(declarator) is ILocalSymbol local &&
                                local.RefKind == RefKind.RefReadOnly
                        ): true
                case member is MemberAccessExpressionSyntax
                    when MutatingStructAccessorWritesSymbol(member, member.Expression, symbol, model): true
                case element is ElementAccessExpressionSyntax
                    when MutatingStructAccessorWritesSymbol(element, element.Expression, symbol, model): true
                default: false
            }
        }

        private func BindsTo(expression ExpressionSyntax?, target ISymbol?, model SemanticModel) bool {
            var expression = expression
            expression = UnwrapParenthesesAndSuppressions(expression)
            let symbol ISymbol? = model.GetSymbolInfo(expression!!).Symbol
            return symbol != nil && SymbolEqualityComparer.Default.Equals(symbol, target)
        }

        // Transparent wrappers change neither storage identity nor collection elements.
        private func UnwrapParenthesesAndSuppressions(expression ExpressionSyntax?) ExpressionSyntax? {
            var expression = expression
            while true {
                if expression is ParenthesizedExpressionSyntax parenthesized {
                    expression = parenthesized.Expression
                    continue
                }
                if expression is PostfixUnaryExpressionSyntax suppression &&
                    suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    expression = suppression.Operand
                    continue
                }
                return expression
            }
        }

        private func TupleAssignmentTargetsInclude(
            tuple TupleExpressionSyntax,
            symbol ISymbol?,
            model SemanticModel
        ) bool {
            for argument in tuple.Arguments {
                CompilationMeasurements.Count("translation.storage_write_tuple_visits")
                switch argument.Expression {
                    case nested is TupleExpressionSyntax when TupleAssignmentTargetsInclude(nested, symbol, model) {
                        return true
                    }
                    case DeclarationExpressionSyntax { }
                    default {
                        if WritesStorageOf(argument.Expression, symbol, model) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func IsReferenceStorageBoundary(type ITypeSymbol?) bool -> type?.IsReferenceType == true

        private func WritesStorageOf(target ExpressionSyntax?, symbol ISymbol?, model SemanticModel) bool {
            var target = target
            while true {
                CompilationMeasurements.Count("translation.storage_write_target_probes")
                target = UnwrapParenthesesAndSuppressions(target)
                if BindsTo(target, symbol, model) {
                    return true
                }
                if target is RefExpressionSyntax refTarget {
                    target = refTarget.Expression
                    continue
                }
                if target is ConditionalExpressionSyntax condTarget &&
                    (
                        UnwrapParenthesesAndSuppressions(condTarget.WhenTrue) is RefExpressionSyntax ||
                            UnwrapParenthesesAndSuppressions(condTarget.WhenFalse) is RefExpressionSyntax
                    ) {
                    return WritesStorageOf(condTarget.WhenTrue, symbol, model) ||
                        WritesStorageOf(condTarget.WhenFalse, symbol, model)
                }
                let receiver ExpressionSyntax? = switch target {
                    case member is MemberAccessExpressionSyntax
                        when member.IsKind(SyntaxKind.SimpleMemberAccessExpression): member.Expression
                    case element is ElementAccessExpressionSyntax: element.Expression
                    default: default(ExpressionSyntax?)
                }
                if receiver == nil {
                    return false
                }
                let receiverType = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    receiver,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                if receiverType == nil || IsReferenceStorageBoundary(receiverType) {
                    return false
                }
                target = receiver
            }
        }

        internal func SyntaxNodeWritesMemberOfSymbol(
            node SyntaxNode,
            symbol ISymbol?,
            model SemanticModel
        ) bool -> switch node {
            case assignment is AssignmentExpressionSyntax
                when WritesMemberStorageOf(assignment.Left, symbol, model): true
            case AssignmentExpressionSyntax{Left: TupleExpressionSyntax tuple}
                when TupleAssignmentTargetsIncludeMemberOf(tuple, symbol, model): true
            case postfix is PostfixUnaryExpressionSyntax
                when(
                    postfix.IsKind(SyntaxKind.PostIncrementExpression) ||
                        postfix.IsKind(SyntaxKind.PostDecrementExpression)
                ) &&
                    WritesMemberStorageOf(postfix.Operand, symbol, model): true
            case prefix is PrefixUnaryExpressionSyntax
                when(
                    prefix.IsKind(SyntaxKind.PreIncrementExpression) ||
                        prefix.IsKind(SyntaxKind.PreDecrementExpression) ||
                        prefix.IsKind(SyntaxKind.AddressOfExpression)
                ) &&
                    WritesMemberStorageOf(prefix.Operand, symbol, model): true
            case argument is ArgumentSyntax
                when(
                    argument.RefOrOutKeyword.IsKind(SyntaxKind.RefKeyword) ||
                        argument.RefOrOutKeyword.IsKind(SyntaxKind.OutKeyword)
                ) &&
                    WritesMemberStorageOf(argument.Expression, symbol, model): true
            case refOf is RefExpressionSyntax
                when WritesMemberStorageOf(refOf.Expression, symbol, model) &&
                    !(
                        refOf.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} &&
                            model.GetDeclaredSymbol(declarator) is ILocalSymbol local &&
                            local.RefKind == RefKind.RefReadOnly
                    ): true
            default: false
        }

        private func TupleAssignmentTargetsIncludeMemberOf(
            tuple TupleExpressionSyntax,
            symbol ISymbol?,
            model SemanticModel
        ) bool {
            for argument in tuple.Arguments {
                switch argument.Expression {
                    case nested is TupleExpressionSyntax
                        when TupleAssignmentTargetsIncludeMemberOf(nested, symbol, model) {
                        return true
                    }
                    case DeclarationExpressionSyntax { }
                    default {
                        if WritesMemberStorageOf(argument.Expression, symbol, model) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func WritesMemberStorageOf(
            target ExpressionSyntax?,
            symbol ISymbol?,
            model SemanticModel
        ) bool -> !BindsTo(target, symbol, model) &&
            WritesStorageOf(target, symbol, model)

        private func DirectConditionalCallReceiver(invocation InvocationExpressionSyntax) ExpressionSyntax? ->
        if invocation.Expression is MemberBindingExpressionSyntax &&
            invocation.Parent is ConditionalAccessExpressionSyntax conditional &&
            conditional.WhenNotNull == invocation {
            conditional.Expression
        } else {
            default(ExpressionSyntax?)
        }

        private func MutatingStructCallWritesSymbol(
            invocation InvocationExpressionSyntax,
            receiver ExpressionSyntax,
            symbol ISymbol?,
            model SemanticModel
        ) bool {
            if model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol method ||
                method.IsStatic ||
                method.IsReadOnly ||
                method.IsExtensionMethod ||
                (
                    method.ContainingType is {IsReferenceType: true} container &&
                        container.TypeKind != TypeKind.Interface
                ) {
                return false
            }
            let receiverType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                model,
                receiver,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let mutableValueReceiver = if receiverType is ITypeParameterSymbol typeParameter {
                !typeParameter.IsReferenceType
            } else {
                receiverType is INamedTypeSymbol named && named.TypeKind == TypeKind.Struct && !named.IsReadOnly
            }
            return mutableValueReceiver && WritesStorageOf(receiver, symbol, model)
        }

        private func MutatingStructAccessorWritesSymbol(
            access ExpressionSyntax,
            receiver ExpressionSyntax,
            symbol ISymbol?,
            model SemanticModel
        ) bool {
            if model.GetSymbolInfo(access).Symbol is not IPropertySymbol property ||
                property.GetMethod is not{IsReadOnly: false} ||
                (
                    property.ContainingType is {IsReferenceType: true} container &&
                        container.TypeKind != TypeKind.Interface
                ) {
                return false
            }
            let receiverType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                model,
                receiver,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let mutableValueReceiver = if receiverType is ITypeParameterSymbol typeParameter {
                !typeParameter.IsReferenceType
            } else {
                receiverType is INamedTypeSymbol named && named.TypeKind == TypeKind.Struct && !named.IsReadOnly
            }
            return mutableValueReceiver && WritesStorageOf(receiver, symbol, model)
        }

        internal func ExtensionMethodWritesReceiverByRef(method IMethodSymbol?) bool {
            if method == nil || !method.IsExtensionMethod {
                return false
            }
            let extensionMethod = method.ReducedFrom ?? method
            if extensionMethod.Parameters.IsEmpty {
                return false
            }
            let refKind = extensionMethod.Parameters[0].RefKind
            return refKind == RefKind.Ref || refKind == RefKind.Out
        }

        private func ExtensionReceiverWritesSymbol(
            invocation InvocationExpressionSyntax,
            receiver ExpressionSyntax,
            symbol ISymbol?,
            model SemanticModel
        ) bool {
            if !WritesStorageOf(receiver, symbol, model) ||
                model.GetOperation(invocation) is not IInvocationOperation operation {
                return false
            }
            return ExtensionMethodWritesReceiverByRef(operation.TargetMethod)
        }
    }
}
