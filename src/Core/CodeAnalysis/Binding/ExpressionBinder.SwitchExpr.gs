// <copyright file="ExpressionBinder.SwitchExpr.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Text
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis

internal partial class ExpressionBinder {
    private func BindSwitchExpression(syntax SwitchExpressionSyntax) BoundExpression -> BindSwitchExpression(
        syntax,
        targetType: nil
    )

    /// @param canBeVoid Issue #4966 §2 (ADR-0202): the switch is in a position
    /// whose value is discarded (an expression statement, a void arrow body, a
    /// lambda body). When an arm is then void, the whole switch is the void
    /// switch — the switch statement's meaning: arm values are discarded, and
    /// with no default arm an unmatched value does nothing (GS0176 is a
    /// value-position rule).
    private func BindSwitchExpression(
        syntax SwitchExpressionSyntax,
        targetType TypeSymbol?,
        canBeVoid bool = false
    ) BoundExpression {
        // Issue #1238: when this switch-expression is an eagerly-bound call
        // argument with no target type yet, defer a no-common-type unification
        // failure (instead of reporting GS0179) so the argument can be re-bound
        // against the resolved parameter type. The flag is read-and-cleared up
        // front so nested sub-expressions bind with normal semantics.
        let deferOnFailure = targetType == nil && binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = false
        return bindDeferrableConditional(
            syntax,
            deferOnFailure,
            () -> BindSwitchExpressionCore(syntax, targetType, canBeVoid, deferOnFailure)
        )
    }

    private func BindSwitchExpressionCore(
        syntax SwitchExpressionSyntax,
        targetType TypeSymbol?,
        canBeVoid bool,
        deferOnFailure bool
    ) BoundExpression {
        let sourceNullableDiagnosticMark = Diagnostics.Count
        let suppressionMark = Diagnostics.SuppressionCount
        var discriminant = BindExpression(syntax.Expression)
        if discriminant.Type is TupleTypeSymbol{HasNilElement: true} unresolvedDiscriminantTuple {
            discriminant = conversions.BindConversion(
                syntax.Expression.Location,
                discriminant,
                TupleTypeSymbol.ResolveNilElements(unresolvedDiscriminantTuple)
            )
        }
        if NativeProtocolOperations.GetProtocol(discriminant.Type) != nil {
            Diagnostics.ReportNativeProtocol(
                syntax.Location,
                "native protocol switch patterns require an explicit is/as intermediate view"
            )
            let error = BoundErrorExpression(syntax)
            error.KeepOperands(discriminant)
            return error
        }
        ApplyConditionEffectsAndHeaderAliases(syntax.Expression, discriminant)
        let materializedSwitchType = TypeSymbol.MaterializeNeverFunctionReturns(discriminant.Type)
        if !object.ReferenceEquals(materializedSwitchType, discriminant.Type) {
            discriminant = conversions.BindConversion(syntax.Expression.Location, discriminant, materializedSwitchType)
        }
        let switchType = discriminant.Type
        if switchType == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(discriminant)
            return BoundErrorExpression.WithFailedOperands(discriminant)
        }
        if TypeSymbol.ContainsNeverType(switchType) {
            Diagnostics.ReportExpressionMustHaveValue(syntax.Expression.Location)
            return BoundErrorExpression.WithFailedOperands(discriminant)
        }
        if syntax.Arms.Length == 0 {
            // ADR-0225: a switch expression that is open at the cut can still get its arms.
            let emptyPushed = Diagnostics.PushPremiseIf(
                PrefixBindingContext.IsOpen(syntax),
                PrefixPremise.RestOfStatement
            )
            if ExhaustivenessAnalyzer.IsExhaustiveDiscriminant(switchType) {
                ExhaustivenessAnalyzer.AnalyzeSwitchExpression(
                    syntax.SwitchKeyword.Location,
                    switchType,
                    ImmutableArray[BoundSwitchExpressionArm].Empty,
                    $scope.GetDeclaredStructs(),
                    Diagnostics,
                    $scope.ConsumerAssemblyName,
                    CanAccessProtectedClrNestedType,
                    (declaringDef MetadataTypeSymbol) -> DeclarationBinderHandleQueries.HasMetadataFamilyAccess(
                        declaringDef,
                        getCurrentFunction()?.ContainingType
                    )
                )
            } else {
                Diagnostics.ReportSwitchExpressionMissingDefault(syntax.SwitchKeyword.Location)
            }
            Diagnostics.PopPremiseIf(emptyPushed)
            return BoundErrorExpression.WithFailedOperands(discriminant)
        }
        var hasDefault = false
        var hasCatchAll = false
        let boundArmBuilders = ImmutableArray
            .CreateBuilder[
                (
                    Syntax SwitchExpressionArmSyntax,
                    Pattern BoundPattern?,
                    Guard BoundExpression?,
                    Result BoundExpression
                )
            ]()
        // #5629: the patterns of the arms after a `default` that is not last bind before its result, which is evaluated
        // only after their tests fail; each arm reuses its pattern and scope.
        let earlyHeaders = [syntax.Arms.Length]StatementBinder.SwitchArmHeader?
        let earlyScopes = [syntax.Arms.Length]BoundScope?
        // #5629: whether a header so far can remove the discriminant's fact, in dispatch order.
        var discriminantStale = false
        let armExits = List[
            List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
        ](syntax.Arms.Length)
        let armExitFrames = List[Dictionary[AccessPath, TypeSymbol]?](syntax.Arms.Length)
        let armPatternVariables = List[ImmutableArray[LocalVariableSymbol]](syntax.Arms.Length)
        let armExitSnapshots = List[StatementBinder.NarrowingBindSnapshot](syntax.Arms.Length)
        for var armIndex = 0; armIndex < syntax.Arms.Length; armIndex++ {
            let armSyntax = syntax.Arms[armIndex]
            var pattern BoundPattern? = nil
            if armSyntax.IsDefault {
                if hasDefault {
                    Diagnostics.ReportDuplicateSwitchDefault(armSyntax.Keyword.Location)
                }
                hasDefault = true
                hasCatchAll = true
                let defaultIndex = armIndex
                var defaultExit List[
                    (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
                ]? = nil
                let beforeDefaultArm = CaptureExpressionNarrowingFrames()
                let postHeaderSnapshot = CaptureNarrowingBindSnapshot()
                var defaultExitSnapshot StatementBinder.NarrowingBindSnapshot? = nil
                let bindDefaultResult = func() BoundExpression {
                    var unwrappedDefault = armSyntax.Result
                    while unwrappedDefault is ParenthesizedExpressionSyntax parenthesizedDefault {
                        unwrappedDefault = parenthesizedDefault.Expression
                    }
                    let prevDefer = binderCtx.DeferTargetlessConditional
                    if deferOnFailure && targetType == nil && IsTargetTypedBranchyArgumentSyntax(unwrappedDefault) {
                        this.binderCtx.DeferTargetlessConditional = true
                    }
                    var boundDefault BoundExpression
                    try {
                        boundDefault = BindExpressionWithNarrowing(armSyntax.Result, nil, targetType, canBeVoid)
                    } finally {
                        this.binderCtx.DeferTargetlessConditional = prevDefer
                    }
                    ApplySubExpressionNarrowingEffects(armSyntax.Result, boundDefault)
                    defaultExitSnapshot = CaptureNarrowingBindSnapshot()
                    TruncateBranchSiblingExpressions(beforeDefaultArm)
                    defaultExit = CaptureExpressionNarrowingFrames()
                    return boundDefault
                }
                let result = if defaultIndex == syntax.Arms.Length - 1 {
                    bindDefaultResult()
                } else {
                    cast[BoundExpression](
                        bindAfterLaterArmTests(
                            func() {
                                for var later = defaultIndex + 1; later < syntax.Arms.Length; later++ {
                                    let laterSyntax = syntax.Arms[later]
                                    if laterSyntax.IsDefault {
                                        continue
                                    }
                                    let laterValue = Invariant.Required(
                                        laterSyntax.Value,
                                        "a non-default switch arm has a pattern value",
                                        expression: "laterSyntax.Value"
                                    )
                                    $scope = BoundScope($scope)
                                    let laterHeader = bindSwitchArmHeader(
                                        laterValue,
                                        laterSyntax.Guard,
                                        discriminant,
                                        discriminantStale
                                    )
                                    discriminantStale = discriminantStale || laterHeader.MayRemoveDiscriminantFact
                                    earlyHeaders[later] = laterHeader
                                    earlyScopes[later] = $scope
                                    $scope = $scope.Pop()
                                }
                            },
                            false,
                            func() BoundNode {
                                return bindDefaultResult()
                            }
                        )
                    )
                }
                armExits.Add(defaultExit)
                armExitFrames.Add(nil)
                armPatternVariables.Add(default(ImmutableArray[LocalVariableSymbol]))
                RestoreExpressionNarrowingFrames(beforeDefaultArm)
                if result.Type != TypeSymbol.Never {
                    armExitSnapshots.Add(defaultExitSnapshot ?? CaptureNarrowingBindSnapshot())
                }
                RestoreNarrowingBindSnapshot(postHeaderSnapshot)
                boundArmBuilders.Add((armSyntax, pattern, default(BoundExpression), result))
                continue
            }
            let patternSyntax = Invariant.Required(
                armSyntax.Value,
                "a non-default switch arm has a pattern value",
                expression: "armSyntax.Value"
            )
            // ADR-0208 R18 and R19 (#5629): the arm's header (its test and guard) runs after the headers before it and
            // before its result, as the statement form's does. A header bound before a `default` applies its effects
            // again here.
            let header = if earlyHeaders[armIndex] is {} early {
                $scope = earlyScopes[armIndex]!!
                reapplySwitchArmHeaderEffects(patternSyntax, armSyntax.Guard, early)
                let evaluatedSwitchValue = LocalVariableSymbol("<switch-value>", true, discriminant.Type)
                InvalidateExpressionNarrowingFrames(
                    BoundIsExpression(patternSyntax, BoundVariableExpression(nil, evaluatedSwitchValue), early.Pattern),
                    forceFullSubtree: true
                )
                if early.Guard is {} earlyGuard {
                    InvalidateExpressionNarrowingFrames(earlyGuard, forceFullSubtree: true)
                }
                early
            } else {
                $scope = BoundScope($scope)
                bindSwitchArmHeader(patternSyntax, armSyntax.Guard, discriminant, discriminantStale)
            }
            discriminantStale = discriminantStale || header.MayRemoveDiscriminantFact
            pattern = header.Pattern
            let frame = header.Frame
            let guard_ = header.Guard
            // Issue #991: a guarded arm (`when <bool>`) can always fail at
            // runtime, so it never contributes to exhaustiveness — in
            // particular a guarded discard `case _ when …` does NOT act as a
            // default/total arm.
            let hasGuard = armSyntax.Guard != nil
            if !hasGuard && BoundSwitchExpressionArm.MatchesAllInputs(pattern) {
                hasCatchAll = true
            }
            if pattern is BoundDiscardPattern && !hasGuard {
                if hasDefault {
                    Diagnostics.ReportDuplicateSwitchDefault(patternSyntax.Location)
                }
                hasDefault = true
            }
            let postHeaderSnapshot = CaptureNarrowingBindSnapshot()
            // ADR-0166: the arm result sees the guard's when-true pattern variables.
            let (guardWhenTrue, _) = PatternVariables.Classify(guard_)
            let beforeArmResult = CaptureExpressionNarrowingFrames()
            var armExitFrame Dictionary[AccessPath, TypeSymbol]? = nil
            let armResult = BindWithPatternVariables(
                guardWhenTrue,
                () -> {
                    var unwrappedArm = armSyntax.Result
                    while unwrappedArm is ParenthesizedExpressionSyntax parenthesizedArm {
                        unwrappedArm = parenthesizedArm.Expression
                    }
                    let prevDefer = binderCtx.DeferTargetlessConditional
                    if deferOnFailure && targetType == nil && IsTargetTypedBranchyArgumentSyntax(unwrappedArm) {
                        this.binderCtx.DeferTargetlessConditional = true
                    }
                    try {
                        return BindExpressionWithNarrowing(
                            armSyntax.Result,
                            frame,
                            out armExitFrame,
                            targetType,
                            canBeVoid
                        )
                    } finally {
                        this.binderCtx.DeferTargetlessConditional = prevDefer
                    }
                },
                armSyntax.Result
            )
            ApplySubExpressionNarrowingEffects(armSyntax.Result, armResult)
            if armResult.Type != TypeSymbol.Never {
                armExitSnapshots.Add(CaptureNarrowingBindSnapshot())
            }
            TruncateBranchSiblingExpressions(beforeArmResult)
            armExits.Add(CaptureExpressionNarrowingFrames())
            armExitFrames.Add(armExitFrame)
            armPatternVariables.Add(guardWhenTrue)
            RestoreExpressionNarrowingFrames(beforeArmResult)
            RestoreNarrowingBindSnapshot(postHeaderSnapshot)
            $scope = $scope.Pop()
            boundArmBuilders.Add((armSyntax, pattern, guard_, armResult))
        }
        let unmatchedExit = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
        let includeUnmatched = !hasDefault &&
            !ExhaustivenessAnalyzer.CoversAllVariants(
                switchType,
                boundArmBuilders
                    .Where(
                        (
                            a(
                                Syntax SwitchExpressionArmSyntax,
                                Pattern BoundPattern?,
                                Guard BoundExpression?,
                                Result BoundExpression
                            )
                        ) -> a.Guard == nil
                    )
                    .Select(
                        (
                            a(
                                Syntax SwitchExpressionArmSyntax,
                                Pattern BoundPattern?,
                                Guard BoundExpression?,
                                Result BoundExpression
                            )
                        ) -> a.Pattern
                    ),
                $scope.GetDeclaredStructs(),
                $scope.ConsumerAssemblyName,
                CanAccessProtectedClrNestedType,
                (declaringDef MetadataTypeSymbol) -> DeclarationBinderHandleQueries.HasMetadataFamilyAccess(
                    declaringDef,
                    getCurrentFunction()?.ContainingType
                )
            )
        JoinSwitchArmExpressionNarrowingFrames(armExits, boundArmBuilders, unmatchedExit, includeUnmatched)
        if armExitSnapshots.Count > 0 {
            let fallthroughNoMatchSnapshot = CaptureNarrowingBindSnapshot()
            RestoreNarrowingBindSnapshot(armExitSnapshots[0])
            for var i = 1; i < armExitSnapshots.Count; i++ {
                intersectNarrowingWithSnapshot?(armExitSnapshots[i])
            }
            if !hasDefault && !ExhaustivenessAnalyzer.IsExhaustiveDiscriminant(switchType) {
                intersectNarrowingWithSnapshot?(fallthroughNoMatchSnapshot)
            }
        }
        if targetType == nil {
            for var i = 0; i < boundArmBuilders.Count; i++ {
                let currentArm = boundArmBuilders[i]
                let unwrappedResult = UnwrapSynthesizedRefDelegateBranch(currentArm.Result)
                if !object.ReferenceEquals(unwrappedResult, currentArm.Result) {
                    boundArmBuilders[i] = (currentArm.Syntax, currentArm.Pattern, currentArm.Guard, unwrappedResult)
                }
            }
        }
        let armResults = List[BoundExpression](boundArmBuilders.Count)
        for arm in boundArmBuilders {
            armResults.Add(arm.Result)
        }
        if IsVoidInDiscardedPosition(canBeVoid, armResults) {
            if !hasDefault {
                MergeBranchExpressionNarrowingFrames(unmatchedExit)
            }
            let voidArms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](boundArmBuilders.Count)
            for arm in boundArmBuilders {
                voidArms.Add(BoundSwitchExpressionArm(nil, arm.Pattern, arm.Guard, DiscardValue(arm.Result)))
            }
            return BoundSwitchExpression(nil, discriminant, voidArms.MoveToImmutable(), TypeSymbol.Void)
        }
        if deferOnFailure &&
            armResults.Any(IsPendingResultArm) &&
            armResults.All(
                (arm BoundExpression) -> arm is not BoundErrorExpression ||
                    IsDeferredBranchyArgumentPlaceholder(arm, out _)
            ) {
            let pendingArms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](boundArmBuilders.Count)
            for arm in boundArmBuilders {
                pendingArms.Add(BoundSwitchExpressionArm(arm.Syntax, arm.Pattern, arm.Guard, arm.Result))
            }
            if hasCatchAll || !includeUnmatched {
                return DeferPendingResult(
                    syntax,
                    BoundSwitchExpression(syntax, discriminant, pendingArms.MoveToImmutable(), TypeSymbol.Error),
                    armResults,
                    sourceNullableDiagnosticMark,
                    suppressionMark
                )
            }
            Diagnostics.TruncateTo(sourceNullableDiagnosticMark)
            Diagnostics.RestoreSuppressionsTo(suppressionMark)
            return BoundErrorExpression.ForDeferredBranchy(syntax, armResults)
        }
        // ADR-0225: a switch expression that is open at the cut can still get the missing arms. Without a
        // target type, a later arm can also change the result type of the arms.
        let isOpen = PrefixBindingContext.IsOpen(syntax)
        let missingPushed = Diagnostics.PushPremiseIf(isOpen, PrefixPremise.RestOfStatement)
        if !hasCatchAll && !ExhaustivenessAnalyzer.IsExhaustiveDiscriminant(switchType) {
            Diagnostics.ReportSwitchExpressionMissingDefault(syntax.SwitchKeyword.Location)
        }
        Diagnostics.PopPremiseIf(missingPushed)
        let resultTypePushed = Diagnostics.PushPremiseIf(isOpen && targetType == nil, PrefixPremise.RestOfStatement)
        var resultType = ComputeSwitchExpressionResultType(boundArmBuilders, targetType, out var unresolvedCommonType)
        if !CanSupplyBareDefaultEqualityType(resultType) {
            for arm in armResults {
                if GetUntypedDefaultSyntax(arm) is {} bareDefault {
                    Diagnostics.ReportBareDefaultNoTargetType(bareDefault.Location)
                    Diagnostics.PopPremiseIf(resultTypePushed)
                    return FailedSwitch(discriminant, boundArmBuilders)
                }
            }
        }

        if !binderCtx.ValidateSourceNullableResult(
            resultType,
            syntax.SwitchKeyword.Location,
            boundArmBuilders.Select((arm) -> arm.Result.Type).Append(targetType ?? TypeSymbol.Error)
        ) {
            Diagnostics.PopPremiseIf(resultTypePushed)
            if deferOnFailure {
                Diagnostics.TruncateTo(sourceNullableDiagnosticMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, armResults)
            }
            return FailedSwitch(discriminant, boundArmBuilders)
        }
        if targetType == nil {
            resultType = MaterializeSynthesizedRefDelegateResultType(
                resultType,
                armResults,
                allowFirstArmFallback: true
            ) ??
                resultType
        }
        let diagMark = Diagnostics.Count
        var anyArmFailed = false
        let arms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](boundArmBuilders.Count)
        for var armIndex = 0; armIndex < boundArmBuilders.Count; armIndex++ {
            let arm = boundArmBuilders[armIndex]
            var result = arm.Result
            // Issue #1443: a bare `default` arm result (`case 0: default`) is
            // an untyped placeholder `BoundDefaultExpression(Error)` until a
            // target type is known — its concrete type is supplied by the
            // switch's result type, exactly like `default` in a return/arrow
            // body. Materialize it as `resultType` (which already honors any
            // outer target type and the other arms) so it materialises as
            // `default(resultType)`. Without this it would fall into the
            // conversion-failure branch below and be silently replaced by a
            // BoundErrorExpression that crashes emission (GS9998).
            if GetUntypedDefaultSyntax(result) != nil {
                result = MaterializeBareDefault(result, resultType)
                arms.Add(BoundSwitchExpressionArm(nil, arm.Pattern, arm.Guard, result))
                continue
            }
            let conversion = Conversion.Classify(result.Type, resultType)
            let hasUserImplicit = !conversion.IsImplicit &&
                ConversionClassifier.HasUserDefinedImplicitConversionForTypes(result.Type, resultType)
            let forceCommonTypeMismatch = unresolvedCommonType &&
                result.Type != TypeSymbol.Never &&
                result.Type != TypeSymbol.Null &&
                !AreEquivalentCommonTypeCandidates(result.Type, resultType)
            if forceCommonTypeMismatch || ((!conversion.Exists || conversion.IsExplicit) && !hasUserImplicit) {
                if result.Type != TypeSymbol.Error && resultType != TypeSymbol.Error {
                    Diagnostics.ReportSwitchExpressionArmTypeMismatch(
                        arm.Syntax.Result.Location,
                        result.Type,
                        resultType
                    )
                    anyArmFailed = true
                }
                result = if result is BoundErrorExpression {
                    result
                } else {
                    BoundErrorExpression.WithFailedOperands(result)
                }
            } else if !conversion.IsIdentity {
                // Issue #1151: route the materialised conversion through
                // BindConversion so value-type `nil → T?` arms are lowered to a
                // BoundDefaultExpression (the verifiable Nullable<T> default),
                // matching the if-expression path. The Conversion.Classify check
                // above still governs the GS0179 arm-mismatch diagnostic.
                RestoreExpressionNarrowingFrames(armExits[armIndex], truncateSiblings: false)
                result = ConvertConditionalBranchWithNarrowing(
                    BranchValueLocation(arm.Syntax.Result),
                    result,
                    resultType,
                    armExitFrames[armIndex],
                    armPatternVariables[armIndex]
                )
                armExits[armIndex] = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
            }
            arms.Add(BoundSwitchExpressionArm(nil, arm.Pattern, arm.Guard, result))
        }
        JoinSwitchArmExpressionNarrowingFrames(armExits, boundArmBuilders, unmatchedExit, includeUnmatched)
        let boundArms = arms.ToImmutable()
        // Issue #1238: a deferred argument switch-expression whose arms could not
        // unify without a target — suppress the GS0179 diagnostics and return a
        // syntax-carrying placeholder so the caller can re-bind against the
        // resolved parameter type.
        Diagnostics.PopPremiseIf(resultTypePushed)
        if anyArmFailed && deferOnFailure {
            Diagnostics.TruncateTo(sourceNullableDiagnosticMark)
            Diagnostics.RestoreSuppressionsTo(suppressionMark)
            return BoundErrorExpression.ForDeferredBranchy(syntax, armResults)
        }
        let exhaustivenessPushed = Diagnostics.PushPremiseIf(isOpen, PrefixPremise.RestOfStatement)
        ExhaustivenessAnalyzer.AnalyzeSwitchExpression(
            syntax.SwitchKeyword.Location,
            switchType,
            boundArms,
            $scope.GetDeclaredStructs(),
            Diagnostics,
            $scope.ConsumerAssemblyName,
            CanAccessProtectedClrNestedType,
            (declaringDef MetadataTypeSymbol) -> DeclarationBinderHandleQueries.HasMetadataFamilyAccess(
                declaringDef,
                getCurrentFunction()?.ContainingType
            )
        )
        Diagnostics.PopPremiseIf(exhaustivenessPushed)
        return BoundSwitchExpression(nil, discriminant, boundArms, resultType)
    }

    private func FailedSwitch(
        discriminant BoundExpression,
        armBuilders IReadOnlyList[
            (Syntax SwitchExpressionArmSyntax, Pattern BoundPattern?, Guard BoundExpression?, Result BoundExpression)
        ]
    ) BoundErrorExpression {
        let error = BoundErrorExpression.WithFailedOperands(discriminant)
        for arm in armBuilders {
            error.KeepPattern(arm.Pattern)
            if arm.Guard is {} armGuard {
                error.KeepOperands(armGuard)
            }
            error.KeepOperands(arm.Result)
        }
        return error
    }

    private func JoinSwitchArmExpressionNarrowingFrames(
        armExits List[
            List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
        ],
        armBuilders IReadOnlyList[
            (Syntax SwitchExpressionArmSyntax, Pattern BoundPattern?, Guard BoundExpression?, Result BoundExpression)
        ],
        unmatchedExit List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]?,
        includeUnmatched bool
    ) {
        if armExits.Count == 0 {
            RestoreExpressionNarrowingFrames(unmatchedExit, truncateSiblings: false)
            return
        }
        var firstCompleting = -1
        for var i = 0; i < armExits.Count; i++ {
            if i >= armBuilders.Count || armBuilders[i].Result.Type != TypeSymbol.Never {
                firstCompleting = i
                break
            }
        }
        if firstCompleting < 0 {
            if includeUnmatched {
                RestoreExpressionNarrowingFrames(unmatchedExit, truncateSiblings: false)
            } else {
                RestoreExpressionNarrowingFrames(armExits[0], truncateSiblings: false)
            }
            return
        }
        RestoreExpressionNarrowingFrames(armExits[firstCompleting], truncateSiblings: false)
        for var i = firstCompleting + 1; i < armExits.Count; i++ {
            if i < armBuilders.Count && armBuilders[i].Result.Type == TypeSymbol.Never {
                continue
            }
            MergeBranchExpressionNarrowingFrames(armExits[i])
        }
        if includeUnmatched {
            MergeBranchExpressionNarrowingFrames(unmatchedExit)
        }
    }

    shared {
        /// Issue #1112: computes the switch-expression result type. When a target
        /// type is available (C#-style target-typing from an enclosing typed local,
        /// function return type, or argument context) and every arm is implicitly
        /// convertible to it, the target type is used. Otherwise the best common
        /// type (least-upper-bound) across the arm types is computed by walking the
        /// base-class chain and implemented interfaces, falling back to
        /// `object`. When no common type exists the first arm's type is kept so
        /// the existing GS0179 arm-mismatch diagnostic fires for the offending arms.
        private func ComputeSwitchExpressionResultType(
            arms IReadOnlyList[
                (
                    Syntax SwitchExpressionArmSyntax,
                    Pattern BoundPattern?,
                    Guard BoundExpression?,
                    Result BoundExpression
                )
            ],
            targetType TypeSymbol?,
            out unresolvedCommonType bool
        ) TypeSymbol {
            unresolvedCommonType = false
            let armTypes = List[TypeSymbol](arms.Count)
            var anyNonNever = false
            var firstSignificant TypeSymbol? = nil
            for arm in arms {
                if GetUntypedDefaultSyntax(arm.Result) != nil {
                    continue
                }
                armTypes.Add(arm.Result.Type)
                if arm.Result.Type != TypeSymbol.Never {
                    anyNonNever = true
                    if firstSignificant == nil && arm.Result.Type != TypeSymbol.Null {
                        firstSignificant = arm.Result.Type
                    }
                }
            }
            if armTypes.Count == 0 && arms.Count > 0 {
                return targetType ?? TypeSymbol.Error
            }
            if !anyNonNever {
                return TypeSymbol.Never
            }
            // Target-typing: honor an explicit target when every arm converts to it.
            if targetType != nil &&
                targetType != TypeSymbol.Error &&
                targetType != TypeSymbol.Void &&
                AllArmsImplicitlyConvertTo(armTypes, targetType) {
                return targetType
            }
            let common TypeSymbol? = ComputeBestCommonType(armTypes)
            if common != nil {
                return common
            }
            unresolvedCommonType = firstSignificant != nil
            return firstSignificant ?? armTypes[0]
        }

        private func AllArmsImplicitlyConvertTo(armTypes IReadOnlyList[TypeSymbol], candidate TypeSymbol) bool {
            for armType in armTypes {
                if armType == TypeSymbol.Error || armType == TypeSymbol.Never || armType == TypeSymbol.Null {
                    // The bottom (`never`) and null-sentinel types convert to any
                    // reference/nullable target; an error arm is already diagnosed.
                    continue
                }
                let conversion = Conversion.Classify(armType, candidate)
                if !conversion.IsImplicit &&
                    !ConversionClassifier.HasUserDefinedImplicitConversionForTypes(armType, candidate) {
                    return false
                }
            }
            return true
        }

        /// Computes the unique best common type across the supplied arm types.
        /// Issue #5570: collects candidates from every significant arm and selects the unique
        /// most-specific candidate so arm order never changes the result. Returns `null` when
        /// no candidate accepts every arm or when multiple incomparable candidates tie.
        private func ComputeBestCommonType(armTypes IReadOnlyList[TypeSymbol]) TypeSymbol? {
            // Any error arm short-circuits to Error so callers suppress further
            // diagnostics.
            for t in armTypes {
                if t == TypeSymbol.Error {
                    return TypeSymbol.Error
                }
            }
            // Drop the trivial bottom / null-sentinel types — they convert to any
            // reference target and never constrain the common type. Issue #1151:
            // remember whether a `nil` arm was present so a value-type common type
            // can be lifted to its nullable form below. Issue #2202: a `T?` arm is
            // unwrapped to its underlying `T` before candidate enumeration below —
            // e.g. a `Component?` / `Book?` arm pair must unify via `Component`'s /
            // `Book`'s shared `IBookCommon` interface exactly as the non-nullable
            // pair would — and the nullable annotation is re-applied to whatever
            // common type is found afterward.
            let significant = List[TypeSymbol](armTypes.Count)
            var hasNullArm = false
            var hasNullableArm = false
            var hasPlatformArm = false
            for t in armTypes {
                if t == TypeSymbol.Null {
                    hasNullArm = true
                } else if t != TypeSymbol.Never {
                    if t.TryGetStatedNullableUnderlying(out var nullableArm) {
                        hasNullableArm = true
                        significant.Add(nullableArm)
                    } else if t.TryGetPlatformUnderlying(out var platformArm) {
                        hasPlatformArm = true
                        significant.Add(platformArm)
                    } else {
                        significant.Add(t)
                    }
                }
            }
            if significant.Count == 0 {
                return nil
            }
            // Fast path: all arms already share the same type.
            let first = significant[0]
            var allSame = true
            for var i = 1; i < significant.Count; i++ {
                if !object.ReferenceEquals(significant[i], first) {
                    allSame = false
                    break
                }
            }
            var common TypeSymbol?
            if allSame {
                common = first
            } else {
                // Issue #6663: candidates that keep every arm's value come first, then the element-wise
                // tuple joins, and only then a candidate that some arm reaches by rebuilding its value.
                // A preserving candidate set that has no unique best is ambiguous: it reports no common
                // type instead of falling back to a candidate that rebuilds an arm.
                let preserving = CollectBestCommonCandidates(significant, preservingOnly: true)
                common = SelectUniqueBestCommonCandidate(preserving)
                if common == nil {
                    common = JoinTupleArmsWithNilElements(significant)
                    if common == nil {
                        common = TryJoinTupleArmsElementWise(significant)
                    }
                    if common == nil && preserving.Count == 0 {
                        common = SelectUniqueBestCommonCandidate(
                            CollectBestCommonCandidates(significant, preservingOnly: false)
                        )
                        if common != nil {
                            common = RestoreUnconflictingTupleNames(common, significant)
                        }
                    }
                } else {
                    common = RestoreUnconflictingTupleNames(common, significant)
                }
            }
            // Issue #1151: when a `nil` arm was present and the common type of the
            // remaining arms is a non-nullable value type `T`, unify to `T?`.
            // A `T!` arm already admits `nil`, so the join stays `T!` (restored below) unless an arm is `T?`.
            if common != nil && hasNullArm && (!hasPlatformArm || hasNullableArm) {
                common = LiftForNilArm(common)
            }
            if common != nil {
                common = TypeSymbol.JoinReferenceNullability(common, armTypes)
            }
            return common
        }

        private func AllArmsImplicitlyConvertToForCommonType(
            armTypes IReadOnlyList[TypeSymbol],
            candidate TypeSymbol
        ) bool {
            for armType in armTypes {
                if armType == TypeSymbol.Error || armType == TypeSymbol.Never || armType == TypeSymbol.Null {
                    continue
                }
                if !HasImplicitCommonTypeConversion(armType, candidate) {
                    return false
                }
            }
            return true
        }

        private func HasImplicitCommonTypeConversion(source TypeSymbol, target TypeSymbol) bool {
            if object.ReferenceEquals(source, target) {
                return true
            }
            let conversion = Conversion.Classify(source, target)
            if conversion.IsImplicit {
                if source is FunctionTypeSymbol fnSource && target is FunctionTypeSymbol fnTarget {
                    return IsSoundFunctionTypeConversion(fnSource, fnTarget)
                }
                return true
            }
            return ConversionClassifier.HasUserDefinedImplicitConversionForTypes(source, target)
        }

        private func IsSoundFunctionTypeConversion(source FunctionTypeSymbol, target FunctionTypeSymbol) bool {
            if source.Arity != target.Arity || !target.AcceptsOptionalContract(source) {
                return false
            }
            if source.ReturnType == TypeSymbol.Never {
                // `never` widens to any return type, including `void`.
            } else if source.ReturnType == TypeSymbol.Void {
                if target.ReturnType != TypeSymbol.Void {
                    return false
                }
            } else if target.ReturnType == TypeSymbol.Void {
                return false
            } else if !HasImplicitCommonTypeConversion(source.ReturnType, target.ReturnType) {
                return false
            }
            for var i = 0; i < source.Arity; i++ {
                let sourceRefKind = if !source.Parameters.IsDefaultOrEmpty && i < source.Parameters.Length {
                    source.Parameters[i].RefKind
                } else {
                    RefKind.None
                }
                let targetRefKind = if !target.Parameters.IsDefaultOrEmpty && i < target.Parameters.Length {
                    target.Parameters[i].RefKind
                } else {
                    RefKind.None
                }
                if !RefCapabilities.DeclarationSlotRefKindsCompatible(sourceRefKind, targetRefKind) {
                    return false
                }
                if sourceRefKind != RefKind.None {
                    if !AreEquivalentCommonTypeCandidates(source.ParameterTypes[i], target.ParameterTypes[i]) {
                        return false
                    }
                } else if !HasImplicitCommonTypeConversion(target.ParameterTypes[i], source.ParameterTypes[i]) {
                    return false
                }
            }
            return true
        }

        private func HaveSameVariadicFlags(a FunctionTypeSymbol, b FunctionTypeSymbol) bool {
            if a.Arity != b.Arity || a.HasVariadic != b.HasVariadic {
                return false
            }
            for var i = 0; i < a.Arity; i++ {
                let aVar = !a.IsVariadic.IsDefaultOrEmpty && i < a.IsVariadic.Length && a.IsVariadic[i]
                let bVar = !b.IsVariadic.IsDefaultOrEmpty && i < b.IsVariadic.Length && b.IsVariadic[i]
                if aVar != bVar {
                    return false
                }
            }
            return true
        }

        private func AreEquivalentFunctionTypeCandidates(a FunctionTypeSymbol, b FunctionTypeSymbol) bool {
            if a.Arity != b.Arity || !HaveSameVariadicFlags(a, b) {
                return false
            }
            if !a.AcceptsOptionalContract(b) || !b.AcceptsOptionalContract(a) {
                return false
            }
            if !AreEquivalentCommonTypeCandidates(a.ReturnType, b.ReturnType) {
                return false
            }
            for var i = 0; i < a.Arity; i++ {
                let aRef = if !a.Parameters.IsDefaultOrEmpty && i < a.Parameters.Length {
                    a.Parameters[i].RefKind
                } else {
                    RefKind.None
                }
                let bRef = if !b.Parameters.IsDefaultOrEmpty && i < b.Parameters.Length {
                    b.Parameters[i].RefKind
                } else {
                    RefKind.None
                }
                if aRef != bRef || !AreEquivalentCommonTypeCandidates(a.ParameterTypes[i], b.ParameterTypes[i]) {
                    return false
                }
            }
            return true
        }

        private func AreEquivalentCommonTypeCandidates(a TypeSymbol, b TypeSymbol) bool {
            if object.ReferenceEquals(a, b) {
                return true
            }
            if a is TupleTypeSymbol ta &&
                b is TupleTypeSymbol tb &&
                object.ReferenceEquals(ta.WithoutNames(), tb.WithoutNames()) {
                return true
            }
            if a is FunctionTypeSymbol fnA &&
                b is FunctionTypeSymbol fnB &&
                AreEquivalentFunctionTypeCandidates(fnA, fnB) {
                return true
            }
            return Conversion.Classify(a, b).IsIdentity && Conversion.Classify(b, a).IsIdentity
        }

        private func IsImportedOrMetadataCandidate(type TypeSymbol) bool -> type is ImportedTypeSymbol ||
            type is MetadataTypeSymbol ||
            type is ConstructedMetadataTypeSymbol

        private func PickCanonicalEquivalentCandidate(a TypeSymbol, b TypeSymbol) TypeSymbol {
            if object.ReferenceEquals(a, b) {
                return a
            }
            if a.TryGetStatedNullableUnderlying(out var aNullable) &&
                b.TryGetStatedNullableUnderlying(out var bNullable) {
                return NullableTypeSymbol.Get(PickCanonicalEquivalentCandidate(aNullable, bNullable))
            }
            if a.TryGetPlatformUnderlying(out var aPlatform) && b.TryGetPlatformUnderlying(out var bPlatform) {
                return PlatformTypeSymbol.Get(PickCanonicalEquivalentCandidate(aPlatform, bPlatform))
            }
            if a is TupleTypeSymbol ta && b is TupleTypeSymbol tb && ta.Arity == tb.Arity {
                let elements = ImmutableArray.CreateBuilder[TypeSymbol](ta.Arity)
                for var i = 0; i < ta.Arity; i++ {
                    elements.Add(PickCanonicalEquivalentCandidate(ta.ElementTypes[i], tb.ElementTypes[i]))
                }
                return TupleTypeSymbol.Get(elements.MoveToImmutable())
            }
            if a is FunctionTypeSymbol fnA && b is FunctionTypeSymbol fnB && fnA.Arity == fnB.Arity {
                let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](fnA.Arity)
                for var i = 0; i < fnA.Arity; i++ {
                    paramTypes.Add(PickCanonicalEquivalentCandidate(fnA.ParameterTypes[i], fnB.ParameterTypes[i]))
                }
                let returnType = PickCanonicalEquivalentCandidate(fnA.ReturnType, fnB.ReturnType)
                let shape = FunctionTypeSymbol.Get(paramTypes.MoveToImmutable(), fnA.IsVariadic, returnType)
                if fnA.Parameters.IsDefaultOrEmpty || fnB.Parameters.IsDefaultOrEmpty {
                    return shape
                }
                // Issue #5570: pick one complete parameter-name list deterministically so
                // canonicalization never synthesizes duplicate parameter names across slots.
                let chosenParams = if CompareParameterNameLists(fnA.Parameters, fnB.Parameters) <= 0 {
                    fnA.Parameters
                } else {
                    fnB.Parameters
                }
                let parameters = ImmutableArray.CreateBuilder[ParameterSymbol](fnA.Arity)
                for var i = 0; i < fnA.Arity; i++ {
                    let chosen = chosenParams[i]
                    let param = ParameterSymbol(chosen, shape.ParameterTypes[i], chosen.DeclaringSyntax)
                    if chosen.HasExplicitDefaultValue {
                        param.SetExplicitDefaultValue(chosen.ExplicitDefaultValue)
                    }
                    param.SetAttributes(chosen.Attributes)
                    parameters.Add(param)
                }
                return shape.WithParameters(parameters.MoveToImmutable())
            }
            let aImported = IsImportedOrMetadataCandidate(a)
            let bImported = IsImportedOrMetadataCandidate(b)
            if aImported != bImported {
                return if aImported { b } else { a }
            }
            let nameCmp = StringComparer.Ordinal.Compare(a.Name, b.Name)
            if nameCmp != 0 {
                return if nameCmp < 0 { a } else { b }
            }
            return if StringComparer.Ordinal.Compare(a.GetType().FullName, b.GetType().FullName) <= 0 { a } else { b }
        }

        private func CompareParameterNameLists(
            a ImmutableArray[ParameterSymbol],
            b ImmutableArray[ParameterSymbol]
        ) int32 {
            let count = Math.Min(a.Length, b.Length)
            for var i = 0; i < count; i++ {
                let cmp = StringComparer.Ordinal.Compare(a[i].Name, b[i].Name)
                if cmp != 0 {
                    return cmp
                }
            }
            return a.Length.CompareTo(b.Length)
        }

        private func IsBetterCommonTypeCandidate(a TypeSymbol, b TypeSymbol) bool {
            let aToB = HasImplicitCommonTypeConversion(a, b)
            let bToA = HasImplicitCommonTypeConversion(b, a)
            if aToB && !bToA {
                return true
            }
            if bToA && !aToB {
                return false
            }
            if aToB && bToA {
                let cmp = CallBindingHandleQueries.CompareNumericTargetsForSymbols(a, b, source: a)
                if cmp != 0 {
                    return cmp < 0
                }
            }
            return false
        }

        /// Issue #5570: selects the unique most-specific candidate accepted by every arm,
        /// independent of arm order. Concrete candidates outrank interface candidates so a
        /// shared base class beats unrelated sibling interfaces. Returns `null` when no
        /// candidate accepts every arm or when multiple incomparable candidates tie.
        private func CollectBestCommonCandidates(significant IReadOnlyList[TypeSymbol], preservingOnly bool) List[
            TypeSymbol
        ] {
            let tested = HashSet[TypeSymbol]()
            let candidates = List[TypeSymbol]()
            for arm in significant {
                for candidate in EnumerateSupertypeCandidates(arm) {
                    if tested.Add(candidate) &&
                        AllArmsImplicitlyConvertToForCommonType(significant, candidate) &&
                        (!preservingOnly || !AnyArmRebuiltForCommonType(significant, candidate)) {
                        candidates.Add(candidate)
                    }
                }
            }
            return candidates
        }

        private func SelectUniqueBestCommonCandidate(candidates List[TypeSymbol]) TypeSymbol? {
            if candidates.Count == 0 {
                return nil
            }
            if candidates.Count == 1 {
                return candidates[0]
            }
            let deduped = List[TypeSymbol](candidates.Count)
            for candidate in candidates {
                var merged = false
                for var i = 0; i < deduped.Count; i++ {
                    if AreEquivalentCommonTypeCandidates(deduped[i], candidate) {
                        deduped[i] = PickCanonicalEquivalentCandidate(deduped[i], candidate)
                        merged = true
                        break
                    }
                }
                if !merged {
                    deduped.Add(candidate)
                }
            }
            if deduped.Count == 1 {
                return deduped[0]
            }
            var hasNonInterface = false
            for candidate in deduped {
                if !ConversionMetadataHelpers.IsInterfaceType(candidate) {
                    hasNonInterface = true
                    break
                }
            }
            let pool = if hasNonInterface {
                let nonInterfaces = List[TypeSymbol](deduped.Count)
                for candidate in deduped {
                    if !ConversionMetadataHelpers.IsInterfaceType(candidate) {
                        nonInterfaces.Add(candidate)
                    }
                }
                nonInterfaces
            } else {
                deduped
            }
            if pool.Count == 1 {
                return pool[0]
            }
            var best TypeSymbol? = nil
            for var i = 0; i < pool.Count; i++ {
                let candidate = pool[i]
                var beatsAll = true
                for var j = 0; j < pool.Count; j++ {
                    if i == j {
                        continue
                    }
                    if !IsBetterCommonTypeCandidate(candidate, pool[j]) {
                        beatsAll = false
                        break
                    }
                }
                if beatsAll {
                    if best != nil {
                        return nil
                    }
                    best = candidate
                }
            }
            return best
        }

        private func AnyArmRebuiltForCommonType(armTypes IReadOnlyList[TypeSymbol], candidate TypeSymbol) bool {
            for armType in armTypes {
                if RebuildsValueForCommonType(armType, candidate) {
                    return true
                }
            }
            return false
        }

        /// Issue #6663: the single answer, for `if`, `?:` and `switch` common types alike, to whether
        /// converting an arm to a candidate builds a new value through an ADR-0148 structural projection
        /// (directly or in any tuple element) instead of keeping the arm's value. A user-defined implicit
        /// operator is the conversion that binding applies, so it is not a rebuild here.
        /// @param source The arm type.
        /// @param target The candidate common type.
        /// @returns `true` when the conversion rebuilds the value.
        private func RebuildsValueForCommonType(source TypeSymbol, target TypeSymbol) bool {
            if object.ReferenceEquals(source, target) {
                return false
            }
            var sourceCore = source
            if source.TryGetStatedNullableUnderlying(out var sourceUnderlying) {
                sourceCore = sourceUnderlying
            }
            var targetCore = target
            if target.TryGetStatedNullableUnderlying(out var targetUnderlying) {
                targetCore = targetUnderlying
            }
            if sourceCore is TupleTypeSymbol sourceTuple &&
                targetCore is TupleTypeSymbol targetTuple &&
                sourceTuple.Arity == targetTuple.Arity {
                for var i = 0; i < sourceTuple.Arity; i++ {
                    if RebuildsValueForCommonType(sourceTuple.ElementTypes[i], targetTuple.ElementTypes[i]) {
                        return true
                    }
                }
                return false
            }
            if ConversionClassifier.HasUserDefinedImplicitConversionForTypes(source, target) {
                return false
            }
            return Conversion.Classify(source, target).IsStructuralProjection
        }

        /// Issue #5570: restores agreeing tuple element names recursively across tuples and
        /// callable signatures using all original arms at once so arm order cannot drop or
        /// keep conflicting names.
        private func RestoreUnconflictingTupleNames(common TypeSymbol, arms IReadOnlyList[TypeSymbol]) TypeSymbol {
            if arms.Count == 0 {
                return common
            }
            if common.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                let unwrappedArms = UnwrapNullabilityFromArms(arms)
                if unwrappedArms.Count == 0 {
                    return common
                }
                let restored = RestoreUnconflictingTupleNames(nullableUnderlying, unwrappedArms)
                return if object.ReferenceEquals(restored, nullableUnderlying) {
                    common
                } else {
                    NullableTypeSymbol.Get(restored)
                }
            }
            if common.TryGetPlatformUnderlying(out var platformUnderlying) {
                let unwrappedArms = UnwrapNullabilityFromArms(arms)
                if unwrappedArms.Count == 0 {
                    return common
                }
                let restored = RestoreUnconflictingTupleNames(platformUnderlying, unwrappedArms)
                return if object.ReferenceEquals(restored, platformUnderlying) {
                    common
                } else {
                    PlatformTypeSymbol.Get(restored)
                }
            }
            if common is TupleTypeSymbol commonTuple {
                return MergeUnconflictingTupleElementNames(commonTuple, arms)
            }
            if common is FunctionTypeSymbol commonFn {
                for arm in arms {
                    if arm is not FunctionTypeSymbol armFn || armFn.Arity != commonFn.Arity {
                        return common
                    }
                }
                let mergedParams = ImmutableArray.CreateBuilder[TypeSymbol](commonFn.Arity)
                var changed = false
                for var i = 0; i < commonFn.Arity; i++ {
                    let paramArms = List[TypeSymbol](arms.Count)
                    for arm in arms {
                        let armFn = cast[FunctionTypeSymbol](arm)
                        paramArms.Add(armFn.ParameterTypes[i])
                    }
                    let mergedParam = RestoreUnconflictingTupleNames(commonFn.ParameterTypes[i], paramArms)
                    changed |= !object.ReferenceEquals(mergedParam, commonFn.ParameterTypes[i])
                    mergedParams.Add(mergedParam)
                }
                let returnArms = List[TypeSymbol](arms.Count)
                for arm in arms {
                    let armFn = cast[FunctionTypeSymbol](arm)
                    if armFn.ReturnType != TypeSymbol.Null && armFn.ReturnType != TypeSymbol.Never {
                        returnArms.Add(armFn.ReturnType)
                    }
                }
                let mergedReturn = if returnArms.Count > 0 {
                    RestoreUnconflictingTupleNames(commonFn.ReturnType, returnArms)
                } else {
                    commonFn.ReturnType
                }
                changed |= !object.ReferenceEquals(mergedReturn, commonFn.ReturnType)
                return if changed {
                    commonFn.WithSignature(mergedParams.MoveToImmutable(), mergedReturn)
                } else {
                    common
                }
            }
            return common
        }

        private func UnwrapNullabilityFromArms(arms IReadOnlyList[TypeSymbol]) List[TypeSymbol] {
            let unwrapped = List[TypeSymbol](arms.Count)
            for arm in arms {
                if arm == TypeSymbol.Null || arm == TypeSymbol.Never {
                    continue
                }
                if arm.TryGetStatedNullableUnderlying(out var armNullable) {
                    unwrapped.Add(armNullable)
                } else if arm.TryGetPlatformUnderlying(out var armPlatform) {
                    unwrapped.Add(armPlatform)
                } else {
                    unwrapped.Add(arm)
                }
            }
            return unwrapped
        }

        private func MergeUnconflictingTupleElementNames(
            common TupleTypeSymbol,
            arms IReadOnlyList[TypeSymbol]
        ) TypeSymbol {
            for arm in arms {
                if arm is not TupleTypeSymbol tuple || tuple.Arity != common.Arity {
                    return common
                }
            }
            let mergedElements = ImmutableArray.CreateBuilder[TypeSymbol](common.Arity)
            var anyElementChanged = false
            for var i = 0; i < common.Arity; i++ {
                let slotArms = List[TypeSymbol](arms.Count)
                for arm in arms {
                    let armTuple = cast[TupleTypeSymbol](arm)
                    let armElem = armTuple.ElementTypes[i]
                    if armElem != TypeSymbol.Null && armElem != TypeSymbol.Never {
                        slotArms.Add(armElem)
                    }
                }
                let mergedElement = if slotArms.Count > 0 {
                    RestoreUnconflictingTupleNames(common.ElementTypes[i], slotArms)
                } else {
                    common.ElementTypes[i]
                }
                anyElementChanged |= !object.ReferenceEquals(mergedElement, common.ElementTypes[i])
                mergedElements.Add(mergedElement)
            }
            let finalElements = if anyElementChanged { mergedElements.MoveToImmutable() } else { common.ElementTypes }
            var anyNamedArm = false
            for arm in arms {
                let tuple = cast[TupleTypeSymbol](arm)
                anyNamedArm |= tuple.HasNames
            }
            if !anyNamedArm {
                return if anyElementChanged {
                    if common.HasNames {
                        TupleTypeSymbol.Get(finalElements, common.ElementNames)
                    } else {
                        TupleTypeSymbol.Get(finalElements)
                    }
                } else {
                    common
                }
            }
            let names = [common.Arity]string?
            let counts = Dictionary[string, int32](StringComparer.Ordinal)
            for var i = 0; i < common.Arity; i++ {
                var agreed string? = nil
                var conflict = false
                for arm in arms {
                    let tuple = cast[TupleTypeSymbol](arm)
                    if !tuple.HasNames || tuple.ElementNames[i] is not{} candidate {
                        continue
                    }
                    if agreed == nil {
                        agreed = candidate
                    } else if agreed != candidate {
                        conflict = true
                        break
                    }
                }
                if !conflict && agreed != nil {
                    names[i] = agreed
                    counts[agreed] = if counts.TryGetValue(agreed, out var existing) { existing + 1 } else { 1 }
                }
            }
            let builder = ImmutableArray.CreateBuilder[string?](common.Arity)
            var anyKept = false
            for var i = 0; i < common.Arity; i++ {
                let slotName string? = if names[i] is {} chosen && counts[chosen] == 1 { chosen } else { nil }
                anyKept |= slotName != nil
                builder.Add(slotName)
            }
            return if anyKept {
                TupleTypeSymbol.Get(finalElements, builder.MoveToImmutable())
            } else if common.HasNames || anyElementChanged {
                TupleTypeSymbol.Get(finalElements)
            } else {
                common
            }
        }

        /// Issue #5570: joins same-arity tuple arms element by element when no single arm tuple
        /// strictly dominates every other arm (for example `(string!, int32)` and `(string, int32)`).
        private func TryJoinTupleArmsElementWise(arms IReadOnlyList[TypeSymbol]) TypeSymbol? {
            if arms.Count < 2 || arms[0] is not TupleTypeSymbol first {
                return nil
            }
            for arm in arms {
                if arm is not TupleTypeSymbol tuple || tuple.Arity != first.Arity {
                    return nil
                }
            }
            let elements = ImmutableArray.CreateBuilder[TypeSymbol](first.Arity)
            for var i = 0; i < first.Arity; i++ {
                let column = List[TypeSymbol](arms.Count)
                for arm in arms {
                    let tuple = cast[TupleTypeSymbol](arm)
                    column.Add(tuple.ElementTypes[i])
                }
                let element TypeSymbol? = if column.All(
                    (t TypeSymbol) -> t == TypeSymbol.Null || t == TypeSymbol.Never
                ) &&
                    column.Any((t TypeSymbol) -> t == TypeSymbol.Null) {
                    TypeSymbol.Null
                } else if column.All((t TypeSymbol) -> t == TypeSymbol.Never) {
                    TypeSymbol.Never
                } else {
                    ComputeBestCommonType(column)
                }
                if element == nil {
                    return nil
                }
                elements.Add(element)
            }
            let joined = TupleTypeSymbol.Get(elements.MoveToImmutable())
            if !AllArmsImplicitlyConvertToForCommonType(arms, joined) {
                return nil
            }
            return RestoreUnconflictingTupleNames(joined, arms)
        }

        /// Issue #4316: tuple arms that hold a `nil` element join element by element, with the same
        /// join as scalar arms. `c ? (Box(), 1) : (nil, 2)` is `(Box?, int32)` exactly as
        /// `c ? Box() : nil` is `Box?`, because `nil` no longer converts to a bare `Box`. Each element
        /// joins the elements of every arm at once, so the arm order cannot change the result and a
        /// `T!` or `T?` element keeps its annotation.
        /// @param arms The tuple arm types, without `nil`, `never` or nullable wrappers.
        /// @returns The element-wise join, or `null` when an arm is not a tuple of the same arity,
        /// no arm holds a `nil` element, or an element has no common type.
        internal func JoinTupleArmsWithNilElements(arms IReadOnlyList[TypeSymbol]) TypeSymbol? {
            if arms.Count < 2 || arms[0] is not TupleTypeSymbol first {
                return nil
            }
            var holdsNil = false
            for arm in arms {
                if arm is not TupleTypeSymbol tuple || tuple.Arity != first.Arity {
                    return nil
                }
                holdsNil = holdsNil || tuple.HasNilElement
            }
            if !holdsNil {
                return nil
            }
            let elements = ImmutableArray.CreateBuilder[TypeSymbol](first.Arity)
            let names = ImmutableArray.CreateBuilder[string?](first.Arity)
            var anyName = false
            for var i = 0; i < first.Arity; i++ {
                let column = List[TypeSymbol](arms.Count)
                var name string? = if first.HasNames { first.ElementNames[i] } else { nil }
                for arm in arms {
                    let tuple = cast[TupleTypeSymbol](arm)
                    column.Add(tuple.ElementTypes[i])
                    // A name survives only when every arm gives the element the same name.
                    if !tuple.HasNames || tuple.ElementNames[i] != name {
                        name = nil
                    }
                }
                // Two arms join as a conditional does; more join as a switch does. An all-`nil`
                // column stays `TypeSymbol.Null` so an outer arm or target can still resolve it.
                let element TypeSymbol? = if column.All(
                    (t TypeSymbol) -> t == TypeSymbol.Null || t == TypeSymbol.Never
                ) &&
                    column.Any((t TypeSymbol) -> t == TypeSymbol.Null) {
                    TypeSymbol.Null
                } else if column.Count == 2 {
                    ComputeConditionalResultType(column[0], column[1], nil)
                } else {
                    ComputeBestCommonType(column)
                }
                if element == nil {
                    return nil
                }
                elements.Add(element)
                anyName = anyName || name != nil
                names.Add(name)
            }
            return if anyName {
                TupleTypeSymbol.Get(elements.MoveToImmutable(), names.MoveToImmutable())
            } else {
                TupleTypeSymbol.Get(elements.MoveToImmutable())
            }
        }

        /// Enumerates the candidate supertypes of [`type`](paramref) ordered
        /// most-specific first: the type itself, its base-class chain, then its
        /// directly implemented interfaces. Mirroring C# best-common-type, this
        /// deliberately does NOT invent `object` as a candidate — when arms
        /// share no common base/interface the result is left unresolved so the
        /// arm-mismatch diagnostic (GS0179) fires (an explicit target type can
        /// still unify to a wider type, including `object`).
        private func EnumerateSupertypeCandidates(type TypeSymbol) sequence[TypeSymbol] {
            yield type
            if type is StructSymbol structSymbol {
                let baseClassChain = structSymbol.GetHierarchy()
                for var level = 1; level < baseClassChain.Count; level++ {
                    yield baseClassChain[level]
                }
                // Issue #1274: a user class's transitive base chain may end in an
                // imported/BCL base class (e.g. `MyStream : System.IO.Stream`),
                // recorded as `ImportedBaseType` rather than in the `BaseClass`
                // chain. Surface that imported base and its non-trivial CLR base
                // chain so sibling subclasses unify to their shared imported base.
                for c in baseClassChain {
                    if c.ImportedBaseType != nil {
                        yield c.ImportedBaseType!!
                        for importedAncestor in EnumerateImportedBaseClassCandidates(c.ImportedBaseType!!) {
                            yield importedAncestor
                        }
                        break
                    }
                }
                // Issue #5570: walk interfaces across the base-class chain so subclasses
                // inherit base-class interfaces as common-type candidates.
                for c in baseClassChain {
                    if !c.Interfaces.IsDefaultOrEmpty {
                        for iface in c.Interfaces {
                            yield iface
                        }
                    }
                }
            } else if type is InterfaceSymbol ifaceSymbol {
                // Issue #5570: walk base interfaces so interface-typed arms unify to a shared base interface.
                for baseIface in ifaceSymbol.SelfAndAllBaseInterfaces() {
                    if !object.ReferenceEquals(baseIface, ifaceSymbol) {
                        yield baseIface
                    }
                }
            } else if MemberLookup.GetImportedTypeSymbol(type) != nil {
                // Issue #6480: walk the imported CLR class base chain (stopping
                // before System.Object/ValueType/Enum/Delegate) so sibling
                // imported classes sharing a concrete base class unify to it,
                // preserving generic type arguments and declared nullability.
                for importedAncestor in EnumerateImportedBaseClassCandidates(type) {
                    yield importedAncestor
                }
            }
        }

        private func EnumerateImportedBaseClassCandidates(type TypeSymbol) sequence[TypeSymbol] {
            if !BindingAuxHandleQueries.IsImportedNonEnumReferenceClass(type) {
                yield break
            }
            var current TypeSymbol? = type
            for var depth = 0; current != nil && depth < 64; depth++ {
                var nextBase TypeSymbol? = nil
                for relationship in MemberLookup.GetClrRelationshipTypeSymbols(current) {
                    if !ConversionMetadataHelpers.IsInterfaceType(relationship) {
                        nextBase = relationship
                        break
                    }
                }
                if nextBase == nil {
                    break
                }
                if BindingAuxHandleQueries.IsExcludedImportedCommonBase(nextBase) {
                    break
                }
                yield nextBase
                current = nextBase
            }
        }
    }
}
