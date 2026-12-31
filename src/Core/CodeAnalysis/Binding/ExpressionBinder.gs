// <copyright file="ExpressionBinder.cs" company="GSharp">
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
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis

/// Extracted from (cref:Binder) in PR-B-9 — the final Phase-1
/// component. Owns every per-expression-kind binder: the
/// `BindExpression` dispatch entry points, literals, operators,
/// member access (the `BindAccessor*` family), assignments, calls
/// (call-site glue that is NOT in (cref:OverloadResolver)),
/// indexers, ref-argument shaping, switch expressions, await /
/// event-subscription bindings, and the long tail of expression-only
/// helpers (interpolated-string lowering, conditional common-type
/// resolution, method-group resolution, narrowing-frame inspection,
/// etc.). Because the moved code is ≈5,700 LoC, the class is split
/// across nested partial files for reviewability:
/// (cref:ExpressionBinder) (this file: ctor + dispatch + name binding),
/// `ExpressionBinder.Literals.cs`,
/// `ExpressionBinder.Operators.cs`,
/// `ExpressionBinder.Calls.cs`,
/// `ExpressionBinder.Access.cs`,
/// `ExpressionBinder.Assignments.cs`,
/// `ExpressionBinder.Async.cs`,
/// `ExpressionBinder.SwitchExpr.cs`.
/// @remarks Composed via constructor injection and Func/Action callbacks; never
/// back-references (cref:Binder) except for the small set of
/// static helpers that remain on the root (
/// (cref:Binder.InferTypeArguments),
/// (cref:Binder.SubstituteType(TypeSymbol, Dictionary{TypeParameterSymbol, TypeSymbol})),
/// (cref:Binder.SatisfiesConstraint),
/// (cref:Binder.DescribeConstraint),
/// (cref:Binder.GetClrGenericArguments),
/// (cref:Binder.AttachDocumentation),
/// (cref:Binder.FormatOverloadSignature)).
internal partial class ExpressionBinder {
    private let binderCtx BinderContext
    private let memberLookup MemberLookup
    private let conversions ConversionClassifier
    private let overloads OverloadResolver
    private let patterns PatternBinder
    private let lambdas LambdaBinder
    private let bindTypeClause(TypeClauseSyntax) -> TypeSymbol?
    private let lookupType(string) -> TypeSymbol?
    private let lookupTypeToken(SyntaxToken) -> TypeSymbol?
    private let resolveClrTypeForGenericArg(TypeSymbol) -> Type?
    private let reportObsoleteUseIfApplicable(TextLocation, object, string) -> void
    private let isAsyncIteratorReturnType(TypeSymbol) -> bool
    private let getCurrentFunction() -> FunctionSymbol?
    private let bindStatementList(
        ImmutableArray[StatementSyntax],
        (() -> BoundStatement)?,
        SyntaxNode?,
        SyntaxNode?
    ) -> ImmutableArray[BoundStatement]
    private let bindRichAnonymousObject(AnonymousClassExpressionSyntax, StructSymbol) -> BoundExpression
    private let bindStructuralAdaptation(CallExpressionSyntax) -> BoundExpression
    private let bindNativeProtocolProbe(TextLocation, BoundExpression, TypeSymbol) -> BoundExpression
    private let bindSwitchArmHeader(
        PatternSyntax,
        ExpressionSyntax?,
        BoundExpression,
        bool
    ) -> StatementBinder.SwitchArmHeader
    private let reapplySwitchArmHeaderEffects(
        PatternSyntax,
        ExpressionSyntax?,
        StatementBinder.SwitchArmHeader
    ) -> HashSet[VariableSymbol]?
    private let bindAfterLaterArmTests(() -> void, bool, () -> BoundNode) -> BoundNode
    private let bindLocalVariable(SyntaxToken, bool, TypeSymbol) -> VariableSymbol
    private let bindDeferrableConditional(SyntaxNode, bool, () -> BoundExpression) -> BoundExpression
    private let applyShortCircuitOperandEffects(
        SyntaxNode,
        BoundExpression,
        IReadOnlyCollection[VariableSymbol]
    ) -> void
    private let classifyIsTestNarrowing(BoundIsExpression, IReadOnlyCollection[VariableSymbol]?) -> (
        Then Dictionary[AccessPath, TypeSymbol]?,
        Else Dictionary[AccessPath, TypeSymbol]?
    )
    private let clearAssignedRoots(
        BoundNode,
        Dictionary[AccessPath, TypeSymbol],
        IReadOnlyCollection[VariableSymbol]?
    ) -> void
    private let evolveAliases(BoundExpression, HashSet[VariableSymbol]) -> HashSet[VariableSymbol]
    private let applyExpressionEffects(
        BoundExpression,
        Dictionary[AccessPath, TypeSymbol],
        HashSet[VariableSymbol],
        HashSet[BoundExpression]?,
        Dictionary[BoundExpression, HashSet[VariableSymbol]]?,
        bool
    ) -> HashSet[VariableSymbol]
    private let recordExpressionNarrowingKill(NarrowingFrame, AccessPath, TypeSymbol) -> void
    private let getCallableAliases() -> HashSet[VariableSymbol]
    private let setCallableAliases(HashSet[VariableSymbol]) -> void
    private let dischargesNullableWidening(BoundExpression, AccessPath, TypeSymbol) -> bool
    private let classifyConditionNonNullAssignments(
        BoundExpression,
        IReadOnlyCollection[VariableSymbol]?
    ) -> Dictionary[AccessPath, TypeSymbol]?
    private var nextExpressionFrameId int32
    private var expressionNarrowingVersion int32
    private var expressionBindStep int32
    private var tupleConversionDepth int32
    private var isRebindingInvalidatedSiblings bool
    private var expressionNarrowingFrames List[
        (
            Id int32,
            Frame NarrowingFrame?,
            Aliases HashSet[VariableSymbol],
            SavedStatementAliases HashSet[VariableSymbol]
        )
    ] = List[
        (
            Id int32,
            Frame NarrowingFrame?,
            Aliases HashSet[VariableSymbol],
            SavedStatementAliases HashSet[VariableSymbol]
        )
    ]()
    private var processedExpressionEffects HashSet[BoundExpression] = HashSet[BoundExpression](
        ReferenceEqualityComparer.Instance
    )
    private var expressionExitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]] = Dictionary[
        BoundExpression,
        HashSet[VariableSymbol]
    ](ReferenceEqualityComparer.Instance)
    private var expressionExitSteps Dictionary[BoundExpression, int32] = Dictionary[BoundExpression, int32](
        ReferenceEqualityComparer.Instance
    )
    private var expressionScopes Dictionary[BoundExpression, BoundScope] = Dictionary[BoundExpression, BoundScope](
        ReferenceEqualityComparer.Instance
    )
    private let lambdaSyntaxScopes Dictionary[SyntaxNode, BoundScope] = Dictionary[SyntaxNode, BoundScope](
        ReferenceEqualityComparer.Instance
    )
    private var expressionExitSnapshots Dictionary[
        BoundExpression,
        List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
    ] = Dictionary[
        BoundExpression,
        List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
    ](ReferenceEqualityComparer.Instance)
    private let tupleConversionExitSnapshots Stack[
        List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
    ] = Stack[
        List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
    ]()
    private var boundSiblingExpressions List[
        (
            Syntax ExpressionSyntax,
            TargetType TypeSymbol?,
            CanBeVoid bool,
            EntryStep int32,
            ExitStep int32,
            Bound BoundExpression
        )
    ] = List[
        (
            Syntax ExpressionSyntax,
            TargetType TypeSymbol?,
            CanBeVoid bool,
            EntryStep int32,
            ExitStep int32,
            Bound BoundExpression
        )
    ]()
    private var reboundInvalidatedExpressions Dictionary[BoundExpression, BoundExpression] = Dictionary[
        BoundExpression,
        BoundExpression
    ](ReferenceEqualityComparer.Instance)
    private var snapshotSiblingCounts Dictionary[object, int32] = Dictionary[object, int32](
        ReferenceEqualityComparer.Instance
    )
    private let nestedLambdaExpressionFrameStack Stack[
        (
            Frames List[
                (
                    Id int32,
                    Frame NarrowingFrame?,
                    Aliases HashSet[VariableSymbol],
                    SavedStatementAliases HashSet[VariableSymbol]
                )
            ],
            Processed HashSet[BoundExpression],
            ExitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]],
            ExitSteps Dictionary[BoundExpression, int32],
            Scopes Dictionary[BoundExpression, BoundScope],
            ExitSnapshots Dictionary[
                BoundExpression,
                List[
                    (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
                ]?
            ],
            Siblings List[
                (
                    Syntax ExpressionSyntax,
                    TargetType TypeSymbol?,
                    CanBeVoid bool,
                    EntryStep int32,
                    ExitStep int32,
                    Bound BoundExpression
                )
            ],
            ReboundSiblings Dictionary[BoundExpression, BoundExpression],
            SnapshotSiblingCounts Dictionary[object, int32],
            BindStep int32,
            TupleConversionDepth int32,
            IsRebinding bool
        )
    ] = Stack[
        (
            Frames List[
                (
                    Id int32,
                    Frame NarrowingFrame?,
                    Aliases HashSet[VariableSymbol],
                    SavedStatementAliases HashSet[VariableSymbol]
                )
            ],
            Processed HashSet[BoundExpression],
            ExitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]],
            ExitSteps Dictionary[BoundExpression, int32],
            Scopes Dictionary[BoundExpression, BoundScope],
            ExitSnapshots Dictionary[
                BoundExpression,
                List[
                    (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
                ]?
            ],
            Siblings List[
                (
                    Syntax ExpressionSyntax,
                    TargetType TypeSymbol?,
                    CanBeVoid bool,
                    EntryStep int32,
                    ExitStep int32,
                    Bound BoundExpression
                )
            ],
            ReboundSiblings Dictionary[BoundExpression, BoundExpression],
            SnapshotSiblingCounts Dictionary[object, int32],
            BindStep int32,
            TupleConversionDepth int32,
            IsRebinding bool
        )
    ]()
    private let applySubExpressionEffects((SyntaxNode?, BoundExpression?) -> void)?
    private let applyConditionEffectsAndHeaderAliases((SyntaxNode, BoundExpression) -> void)?
    private let captureNarrowingSnapshot(() -> StatementBinder.NarrowingBindSnapshot)?
    private let restoreNarrowingSnapshot((StatementBinder.NarrowingBindSnapshot) -> void)?
    private let recordDeferredArgumentSnapshot((SyntaxNode) -> void)?
    private let joinBranchNarrowingSnapshots(
        (TypeSymbol?, StatementBinder.NarrowingBindSnapshot, TypeSymbol?, StatementBinder.NarrowingBindSnapshot) -> void
    )?
    private let intersectNarrowingWithSnapshot((StatementBinder.NarrowingBindSnapshot) -> void)?
    private let verifyCallArgumentsAfterConversions(
        (
            GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
            BoundExpression?,
            (() -> BoundExpression)?
        ) -> BoundExpression?
    )?
    private let rebindDeferredArgumentWithSnapshot((SyntaxNode, () -> BoundExpression) -> BoundExpression)?
    private let applyPendingMultiAssignmentValueSnapshot((SyntaxNode) -> void)?
    private let recordExpressionEntryAliases((BoundExpression?, HashSet[VariableSymbol]?) -> void)?
    private let recordAppliedBinaryLeft((BoundBinaryExpression, HashSet[VariableSymbol]?) -> void)?
    private let compoundRhsEntrySnapshots Dictionary[SyntaxNode, StatementBinder.NarrowingBindSnapshot] = Dictionary[
        SyntaxNode,
        StatementBinder.NarrowingBindSnapshot
    ](ReferenceEqualityComparer.Instance)

    // Issue #5569: the diagnostics of each discarded literal target bind in the calls that are binding now.
    private let literalTargetDiagnostics List[ImmutableArray[Diagnostic]] = List[ImmutableArray[Diagnostic]]()

    // Issue #1502 follow-up: when true, a same-compilation enum (or `Enum?`)
    // appearing inside a delegate shape is erased to `object` (the covariant
    // reference ride-through) instead of its default scalar ride-through
    // (`int`/`int?`, issue #661). This is only enabled while computing the
    // effective CLR delegate shape of a lambda that target-types a delegate
    // parameter of a *constructed-generic constructor* (e.g. `Lazy[Color]`
    // closes to `Lazy<object>` whose ctor wants `Func<object>`). For generic
    // *method* inference (LINQ `Where`/`Select` over `[]Color`) the enum must
    // stay `int` so the lambda's `Func<int,bool>` unifies with the source's
    // `IEnumerable<int>`; that path leaves this flag false.
    private var eraseDelegateInnerEnumToObject bool

    init(
        binderCtx BinderContext,
        memberLookup MemberLookup,
        conversions ConversionClassifier,
        overloads OverloadResolver,
        patterns PatternBinder,
        lambdas LambdaBinder,
        bindTypeClause(TypeClauseSyntax) -> TypeSymbol?,
        lookupType(string) -> TypeSymbol?,
        lookupTypeToken(SyntaxToken) -> TypeSymbol?,
        resolveClrTypeForGenericArg(TypeSymbol) -> Type?,
        reportObsoleteUseIfApplicable(TextLocation, object, string) -> void,
        isAsyncIteratorReturnType(TypeSymbol) -> bool,
        getCurrentFunction() -> FunctionSymbol?,
        bindStatementList(
            ImmutableArray[StatementSyntax],
            (() -> BoundStatement)?,
            SyntaxNode?,
            SyntaxNode?
        ) -> ImmutableArray[BoundStatement],
        bindLocalVariable(SyntaxToken, bool, TypeSymbol) -> VariableSymbol,
        bindRichAnonymousObject(AnonymousClassExpressionSyntax, StructSymbol) -> BoundExpression,
        bindStructuralAdaptation(CallExpressionSyntax) -> BoundExpression,
        bindNativeProtocolProbe(TextLocation, BoundExpression, TypeSymbol) -> BoundExpression,
        bindSwitchArmHeader(PatternSyntax, ExpressionSyntax?, BoundExpression, bool) -> StatementBinder.SwitchArmHeader,
        reapplySwitchArmHeaderEffects(PatternSyntax, ExpressionSyntax?, StatementBinder.SwitchArmHeader) -> HashSet[
            VariableSymbol
        ]?,
        bindAfterLaterArmTests(() -> void, bool, () -> BoundNode) -> BoundNode,
        bindDeferrableConditional(SyntaxNode, bool, () -> BoundExpression) -> BoundExpression,
        applyShortCircuitOperandEffects(SyntaxNode, BoundExpression, IReadOnlyCollection[VariableSymbol]) -> void,
        classifyIsTestNarrowing(BoundIsExpression, IReadOnlyCollection[VariableSymbol]?) -> (
            Then Dictionary[AccessPath, TypeSymbol]?,
            Else Dictionary[AccessPath, TypeSymbol]?
        ),
        clearAssignedRoots(BoundNode, Dictionary[AccessPath, TypeSymbol], IReadOnlyCollection[VariableSymbol]?) -> void,
        evolveAliases(BoundExpression, HashSet[VariableSymbol]) -> HashSet[VariableSymbol],
        applyExpressionEffects(
            BoundExpression,
            Dictionary[AccessPath, TypeSymbol],
            HashSet[VariableSymbol],
            HashSet[BoundExpression]?,
            Dictionary[BoundExpression, HashSet[VariableSymbol]]?,
            bool
        ) -> HashSet[VariableSymbol],
        recordExpressionNarrowingKill(NarrowingFrame, AccessPath, TypeSymbol) -> void,
        getCallableAliases() -> HashSet[VariableSymbol],
        setCallableAliases(HashSet[VariableSymbol]) -> void,
        dischargesNullableWidening(BoundExpression, AccessPath, TypeSymbol) -> bool,
        classifyConditionNonNullAssignments(BoundExpression, IReadOnlyCollection[VariableSymbol]?) -> Dictionary[
            AccessPath,
            TypeSymbol
        ]?,
        applySubExpressionEffects((SyntaxNode?, BoundExpression?) -> void)? = nil,
        applyConditionEffectsAndHeaderAliases((SyntaxNode, BoundExpression) -> void)? = nil,
        captureNarrowingSnapshot(() -> StatementBinder.NarrowingBindSnapshot)? = nil,
        restoreNarrowingSnapshot((StatementBinder.NarrowingBindSnapshot) -> void)? = nil,
        recordDeferredArgumentSnapshot((SyntaxNode) -> void)? = nil,
        joinBranchNarrowingSnapshots(
            (
                TypeSymbol?,
                StatementBinder.NarrowingBindSnapshot,
                TypeSymbol?,
                StatementBinder.NarrowingBindSnapshot
            ) -> void
        )? = nil,
        intersectNarrowingWithSnapshot((StatementBinder.NarrowingBindSnapshot) -> void)? = nil,
        verifyCallArgumentsAfterConversions(
            (
                GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
                BoundExpression?,
                (() -> BoundExpression)?
            ) -> BoundExpression?
        )? = nil,
        rebindDeferredArgumentWithSnapshot((SyntaxNode, () -> BoundExpression) -> BoundExpression)? = nil,
        applyPendingMultiAssignmentValueSnapshot((SyntaxNode) -> void)? = nil,
        recordExpressionEntryAliases((BoundExpression?, HashSet[VariableSymbol]?) -> void)? = nil,
        recordAppliedBinaryLeft((BoundBinaryExpression, HashSet[VariableSymbol]?) -> void)? = nil
    ) {
        this.binderCtx = binderCtx ?? throw ArgumentNullException("binderCtx")
        this.memberLookup = memberLookup ?? throw ArgumentNullException("memberLookup")
        this.conversions = conversions ?? throw ArgumentNullException("conversions")
        this.overloads = overloads ?? throw ArgumentNullException("overloads")
        this.patterns = patterns ?? throw ArgumentNullException("patterns")
        this.lambdas = lambdas ?? throw ArgumentNullException("lambdas")
        this.bindTypeClause = bindTypeClause ?? throw ArgumentNullException("bindTypeClause")
        this.lookupType = lookupType ?? throw ArgumentNullException("lookupType")
        this.lookupTypeToken = lookupTypeToken ?? throw ArgumentNullException("lookupTypeToken")
        this.resolveClrTypeForGenericArg = resolveClrTypeForGenericArg ??
            throw ArgumentNullException("resolveClrTypeForGenericArg")
        this.reportObsoleteUseIfApplicable = reportObsoleteUseIfApplicable ??
            throw ArgumentNullException("reportObsoleteUseIfApplicable")
        this.isAsyncIteratorReturnType = isAsyncIteratorReturnType ??
            throw ArgumentNullException("isAsyncIteratorReturnType")
        this.getCurrentFunction = getCurrentFunction ?? throw ArgumentNullException("getCurrentFunction")
        this.bindStatementList = bindStatementList
        this.bindLocalVariable = bindLocalVariable
        this.bindRichAnonymousObject = bindRichAnonymousObject
        this.bindStructuralAdaptation = bindStructuralAdaptation
        this.bindNativeProtocolProbe = bindNativeProtocolProbe
        this.bindSwitchArmHeader = bindSwitchArmHeader
        this.reapplySwitchArmHeaderEffects = reapplySwitchArmHeaderEffects
        this.bindAfterLaterArmTests = bindAfterLaterArmTests
        this.bindDeferrableConditional = bindDeferrableConditional
        this.applyShortCircuitOperandEffects = applyShortCircuitOperandEffects
        this.classifyIsTestNarrowing = classifyIsTestNarrowing
        this.clearAssignedRoots = clearAssignedRoots
        this.evolveAliases = evolveAliases
        this.applyExpressionEffects = applyExpressionEffects
        this.recordExpressionNarrowingKill = recordExpressionNarrowingKill
        this.getCallableAliases = getCallableAliases
        this.setCallableAliases = setCallableAliases
        this.dischargesNullableWidening = dischargesNullableWidening
        this.classifyConditionNonNullAssignments = classifyConditionNonNullAssignments
        this.applySubExpressionEffects = applySubExpressionEffects
        this.applyConditionEffectsAndHeaderAliases = applyConditionEffectsAndHeaderAliases
        this.captureNarrowingSnapshot = captureNarrowingSnapshot
        this.restoreNarrowingSnapshot = restoreNarrowingSnapshot
        this.recordDeferredArgumentSnapshot = recordDeferredArgumentSnapshot
        this.joinBranchNarrowingSnapshots = joinBranchNarrowingSnapshots
        this.intersectNarrowingWithSnapshot = intersectNarrowingWithSnapshot
        this.verifyCallArgumentsAfterConversions = verifyCallArgumentsAfterConversions
        this.rebindDeferredArgumentWithSnapshot = rebindDeferredArgumentWithSnapshot
        this.applyPendingMultiAssignmentValueSnapshot = applyPendingMultiAssignmentValueSnapshot
        this.recordExpressionEntryAliases = recordExpressionEntryAliases
        this.recordAppliedBinaryLeft = recordAppliedBinaryLeft
    }

    private func ApplySubExpressionNarrowingEffects(syntax SyntaxNode?, operand BoundExpression?) {
        applySubExpressionEffects?(syntax, operand)
    }

    private func ApplyConditionEffectsAndHeaderAliases(syntax SyntaxNode, condition BoundExpression) {
        applyConditionEffectsAndHeaderAliases?(syntax, condition)
    }

    private func CaptureNarrowingBindSnapshot() StatementBinder.NarrowingBindSnapshot -> if captureNarrowingSnapshot != nil {
        captureNarrowingSnapshot()
    } else {
        default(StatementBinder.NarrowingBindSnapshot)
    }

    private func RestoreNarrowingBindSnapshot(snapshot StatementBinder.NarrowingBindSnapshot) {
        restoreNarrowingSnapshot?(snapshot)
    }

    private func JoinBranchNarrowingSnapshots(
        whenTrueType TypeSymbol?,
        afterWhenTrue StatementBinder.NarrowingBindSnapshot,
        whenFalseType TypeSymbol?,
        afterWhenFalse StatementBinder.NarrowingBindSnapshot
    ) {
        joinBranchNarrowingSnapshots?(whenTrueType, afterWhenTrue, whenFalseType, afterWhenFalse)
    }

    private prop Diagnostics DiagnosticBag -> binderCtx.Diagnostics

    private prop $scope BoundScope {
        get -> binderCtx.RootScope
        set -> this.binderCtx.RootScope = value
    }

    private prop function FunctionSymbol? -> getCurrentFunction()

    private func CanUseSpanAlias(identifier SyntaxToken, expression bool = false) bool ->
    binderCtx.CanUseSpanAlias($scope, identifier, getCurrentFunction(), expression) &&
        (
            !expression ||
                (
                    !TryResolveInheritedClrInstanceMemberByBareName(identifier.ValueText, out _, out _) &&
                        !TryResolveInterfaceInstancePropertyByBareName(identifier.ValueText, out _, out _)
                )
        )

    /// Issue #1159: returns the implicit-`this` parameter that an
    /// unqualified instance-member reference should bind against. For a direct
    /// instance method body this is the enclosing function's own
    /// (cref:FunctionSymbol.ThisParameter). Inside a lambda body the
    /// enclosing function is a synthetic (cref:FunctionSymbol) with no
    /// receiver, so we fall back to the `this` still visible in the
    /// current lexical scope — the enclosing instance method's `this`,
    /// which the lambda's child scope inherits and which capture analysis
    /// already captures into the display class (mirroring explicit
    /// `this.X` and bare field/property reads). In a static context no
    /// `this` is in scope, so this returns `null` and the
    /// bare-name method-group path stays unchanged.
    private func GetEffectiveThisParameter() ParameterSymbol? -> GetEffectiveThisParameter(
        binderCtx,
        getCurrentFunction()
    )

    private func GetConstructorInitializerReceiverType() StructSymbol? {
        return (function?.ReceiverType as StructSymbol) ??
            (($scope.TryLookupSymbol("this") as ParameterSymbol)?.Type as StructSymbol)
    }

    private func IsConstructorInitializerInstanceDataMember(name string) bool {
        let receiverType StructSymbol? = GetConstructorInitializerReceiverType()
        return receiverType != nil &&
            (
                TypeMemberModel.TryGetFieldIncludingInherited(
                    receiverType,
                    name,
                    MemberQuery.Instance(MemberKinds.Field),
                    out _,
                    out _
                ) ||
                    TypeMemberModel.TryGetProperty(receiverType, name, out _)
            )
    }

    private func IsConstructorInitializerInstanceMethod(name string) bool {
        let receiverType StructSymbol? = GetConstructorInitializerReceiverType()
        return receiverType != nil &&
            !TypeMemberModel.GetMethods(receiverType, name, MemberQuery.Instance(MemberKinds.Method)).IsDefaultOrEmpty
    }

    /// Issue #2218 follow-up: reports whether [`receiver`](paramref) IS
    /// the current implicit/explicit `this` (i.e. an unqualified call,
    /// or an explicit `this.Method(...)` call) rather than some other
    /// receiver expression that merely happens to share the enclosing type.
    /// Used to gate admission of `protected`/`protected internal`
    /// inherited CLR members in (cref:TryBindInheritedClrInstanceCall):
    /// that helper is shared by the general qualified-accessor call path
    /// (any `receiver.Method(...)`), so without this check a protected
    /// inherited member would be reachable through an arbitrary receiver,
    /// leaking accessibility outside the derived class.
    private func IsCurrentThisReceiver(receiver BoundExpression?) bool {
        let effThis ParameterSymbol? = GetEffectiveThisParameter()
        return effThis != nil &&
            receiver is BoundVariableExpression bve &&
            object.ReferenceEquals(bve.Variable, effThis)
    }

    private func IsExpressionFrameActive(
        entry(
            Id int32,
            Frame NarrowingFrame?,
            Aliases HashSet[VariableSymbol],
            SavedStatementAliases HashSet[VariableSymbol]
        )
    ) bool {
        let frame = entry.Frame
        return frame == nil || frame.Owner != nil
    }

    internal prop ExpressionNarrowingVersion int32 -> expressionNarrowingVersion

    internal func EnterTupleConversion() {
        tupleConversionExitSnapshots.Push(CaptureExpressionNarrowingFrames())
        tupleConversionDepth++
    }

    internal func LeaveTupleConversion() {
        tupleConversionDepth--
        if tupleConversionExitSnapshots.Count > 0 {
            let savedExit = tupleConversionExitSnapshots.Pop()
            MergeBranchExpressionNarrowingFrames(savedExit)
        }
    }

    internal func TryGetReboundSibling(expression BoundExpression) BoundExpression? {
        if reboundInvalidatedExpressions.Count == 0 {
            return nil
        }
        var current = expression
        var found = false
        while reboundInvalidatedExpressions.TryGetValue(current, out var next) &&
            !object.ReferenceEquals(next, current) {
            current = next
            found = true
        }
        return if found { current } else { default(BoundExpression?) }
    }

    internal func IsolateExpressionNarrowingFramesForNestedLambda() {
        if HasActiveExpressionNarrowings() {
            setCallableAliases(GetCurrentExpressionCallableAliases())
        }
        nestedLambdaExpressionFrameStack.Push(
            (
                expressionNarrowingFrames,
                processedExpressionEffects,
                expressionExitAliases,
                expressionExitSteps,
                expressionScopes,
                expressionExitSnapshots,
                boundSiblingExpressions,
                reboundInvalidatedExpressions,
                snapshotSiblingCounts,
                expressionBindStep,
                tupleConversionDepth,
                isRebindingInvalidatedSiblings
            )
        )
        expressionNarrowingFrames = List[
            (
                Id int32,
                Frame NarrowingFrame?,
                Aliases HashSet[VariableSymbol],
                SavedStatementAliases HashSet[VariableSymbol]
            )
        ]()
        processedExpressionEffects = HashSet[BoundExpression](ReferenceEqualityComparer.Instance)
        expressionExitAliases = Dictionary[BoundExpression, HashSet[VariableSymbol]](ReferenceEqualityComparer.Instance)
        expressionExitSteps = Dictionary[BoundExpression, int32](ReferenceEqualityComparer.Instance)
        expressionScopes = Dictionary[BoundExpression, BoundScope](ReferenceEqualityComparer.Instance)
        expressionExitSnapshots = Dictionary[
            BoundExpression,
            List[(Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])]?
        ](ReferenceEqualityComparer.Instance)
        boundSiblingExpressions = List[
            (
                Syntax ExpressionSyntax,
                TargetType TypeSymbol?,
                CanBeVoid bool,
                EntryStep int32,
                ExitStep int32,
                Bound BoundExpression
            )
        ]()
        reboundInvalidatedExpressions = Dictionary[BoundExpression, BoundExpression](ReferenceEqualityComparer.Instance)
        snapshotSiblingCounts = Dictionary[object, int32](ReferenceEqualityComparer.Instance)
        expressionBindStep = 0
        tupleConversionDepth = 0
        isRebindingInvalidatedSiblings = false
    }

    internal func RestoreExpressionNarrowingFramesForNestedLambda() {
        if nestedLambdaExpressionFrameStack.Count == 0 {
            return
        }
        let (
            savedFrames,
            savedProcessed,
            savedExitAliases,
            savedExitSteps,
            savedScopes,
            savedExitSnapshots,
            savedSiblings,
            savedReboundSiblings,
            savedSnapshotSiblingCounts,
            savedBindStep,
            savedTupleDepth,
            savedIsRebinding
        ) = nestedLambdaExpressionFrameStack.Pop()
        expressionNarrowingFrames = savedFrames
        processedExpressionEffects = savedProcessed
        expressionExitAliases = savedExitAliases
        expressionExitSteps = savedExitSteps
        expressionScopes = savedScopes
        expressionExitSnapshots = savedExitSnapshots
        boundSiblingExpressions = savedSiblings
        reboundInvalidatedExpressions = savedReboundSiblings
        snapshotSiblingCounts = savedSnapshotSiblingCounts
        expressionBindStep = savedBindStep
        tupleConversionDepth = savedTupleDepth
        isRebindingInvalidatedSiblings = savedIsRebinding
        if HasActiveExpressionNarrowings() {
            setCallableAliases(GetCurrentExpressionCallableAliases())
        }
    }

    private let emptyCallableAliases HashSet[VariableSymbol] = HashSet[VariableSymbol]()

    internal func SyncActiveExpressionCallableAliases(aliases IReadOnlyCollection[VariableSymbol]) {
        for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
            let entry = expressionNarrowingFrames[i]
            if IsExpressionFrameActive(entry) {
                if aliases.Count == 0 && entry.Aliases.Count == 0 {
                    continue
                }
                entry.Aliases.Clear()
                for item in aliases {
                    entry.Aliases.Add(item)
                }
            }
        }
    }

    private func GetCurrentExpressionCallableAliases() HashSet[VariableSymbol] {
        for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
            let entry = expressionNarrowingFrames[i]
            if IsExpressionFrameActive(entry) {
                return if entry.Aliases.Count == 0 {
                    emptyCallableAliases
                } else {
                    HashSet[VariableSymbol](entry.Aliases)
                }
            }
        }
        return getCallableAliases()
    }

    private func IsTrackedExpressionFrame(target NarrowingFrame) bool {
        for entry in expressionNarrowingFrames {
            if object.ReferenceEquals(entry.Frame, target) {
                return true
            }
        }
        return false
    }

    private func HasUntrackedStatementNarrowings() bool {
        for stmtFrame in binderCtx.NarrowedVariables {
            if stmtFrame.Owner != nil && stmtFrame.Count > 0 && !IsTrackedExpressionFrame(stmtFrame) {
                return true
            }
        }
        return false
    }

    private func PushExpressionNarrowingFrame(
        frame Dictionary[AccessPath, TypeSymbol]?,
        aliases HashSet[VariableSymbol]? = nil
    ) NarrowingFrame? {
        let hadActive = HasActiveExpressionNarrowings()
        if !hadActive {
            processedExpressionEffects.Clear()
            expressionExitAliases.Clear()
            expressionExitSteps.Clear()
            expressionScopes.Clear()
            expressionExitSnapshots.Clear()
            boundSiblingExpressions.Clear()
            reboundInvalidatedExpressions.Clear()
            snapshotSiblingCounts.Clear()
            expressionBindStep = 0
        }
        let savedStatementAliases = getCallableAliases()
        let initialAliases = if aliases != nil {
            HashSet[VariableSymbol](aliases)
        } else {
            HashSet[VariableSymbol](GetCurrentExpressionCallableAliases())
        }
        setCallableAliases(initialAliases)
        var pushed NarrowingFrame? = nil
        if frame != nil && frame.Count > 0 {
            let refined = Dictionary[AccessPath, TypeSymbol]()
            for fact in frame {
                let held = binderCtx.NarrowedVariables.Query(fact.Key)
                // Preserve surviving stronger refinements, matching PushConditionNarrowingFrame.
                refined[fact.Key] = if !StatementBinder.IsNullableWidening(fact.Key, fact.Value) &&
                    held != nil &&
                    NarrowingState.IsNoStrongerThan(fact.Value, held) {
                    held
                } else {
                    fact.Value
                }
            }
            pushed = binderCtx.PushNarrowingFrame(refined)
        }
        nextExpressionFrameId += 1
        let id = nextExpressionFrameId
        expressionNarrowingFrames.Add((id, pushed, initialAliases, savedStatementAliases))
        return pushed
    }

    private func PopExpressionNarrowingFrame() {
        let popped = expressionNarrowingFrames[expressionNarrowingFrames.Count - 1]
        expressionNarrowingFrames.RemoveAt(expressionNarrowingFrames.Count - 1)
        if popped.Frame != nil {
            binderCtx.EndNarrowingProof()
        }
        if HasActiveExpressionNarrowings() {
            setCallableAliases(GetCurrentExpressionCallableAliases())
        } else {
            processedExpressionEffects.Clear()
            expressionExitAliases.Clear()
            expressionExitSteps.Clear()
            expressionScopes.Clear()
            expressionExitSnapshots.Clear()
            boundSiblingExpressions.Clear()
            reboundInvalidatedExpressions.Clear()
            snapshotSiblingCounts.Clear()
            expressionBindStep = 0
            setCallableAliases(popped.Aliases)
        }
    }

    private func HasActiveExpressionNarrowings() bool {
        for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
            if IsExpressionFrameActive(expressionNarrowingFrames[i]) {
                return true
            }
        }
        return false
    }

    private func CaptureExpressionNarrowingFrames(recordSiblingCount bool = true) List[
        (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
    ]? {
        if !HasActiveExpressionNarrowings() {
            return nil
        }
        let snapshot = List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ](expressionNarrowingFrames.Count + binderCtx.NarrowedVariables.Count)
        for stmtFrame in binderCtx.NarrowedVariables {
            if stmtFrame.Owner != nil && !IsTrackedExpressionFrame(stmtFrame) {
                let entries = if stmtFrame.Count > 0 {
                    stmtFrame.SnapshotEntries()
                } else {
                    default(NarrowingFrameSnapshot?)
                }
                snapshot.Add((-1, stmtFrame, entries, emptyCallableAliases))
            }
        }
        for entry in expressionNarrowingFrames {
            if IsExpressionFrameActive(entry) {
                let frame = entry.Frame
                let entries = if frame != nil && frame.Count > 0 {
                    frame.SnapshotEntries()
                } else {
                    default(NarrowingFrameSnapshot?)
                }
                let aliases = if entry.Aliases.Count == 0 {
                    emptyCallableAliases
                } else {
                    HashSet[VariableSymbol](entry.Aliases)
                }
                snapshot.Add((entry.Id, frame, entries, aliases))
            }
        }
        if recordSiblingCount {
            snapshotSiblingCounts[snapshot] = boundSiblingExpressions.Count
        }
        return snapshot
    }

    private func TruncateBranchSiblingExpressions(
        snapshot List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]?
    ) {
        if snapshot == nil || boundSiblingExpressions.Count == 0 {
            return
        }
        if snapshotSiblingCounts.TryGetValue(snapshot, out var recordedCount) &&
            boundSiblingExpressions.Count > recordedCount {
            boundSiblingExpressions.RemoveRange(recordedCount, boundSiblingExpressions.Count - recordedCount)
        }
    }

    private func RestoreExpressionNarrowingFrames(
        snapshot List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]?,
        truncateSiblings bool = true
    ) {
        if snapshot == nil {
            return
        }
        if truncateSiblings {
            TruncateBranchSiblingExpressions(snapshot)
        }
        for (id, frame, entries, aliases) in snapshot {
            if frame != nil && frame.Owner == nil {
                continue
            }
            if frame != nil {
                frame.RestoreTo(entries)
            }
            for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
                if expressionNarrowingFrames[i].Id == id {
                    let currentAliases = expressionNarrowingFrames[i].Aliases
                    if aliases.Count == 0 {
                        currentAliases.Clear()
                    } else {
                        currentAliases.Clear()
                        for item in aliases {
                            currentAliases.Add(item)
                        }
                    }
                    break
                }
            }
        }
        if HasActiveExpressionNarrowings() {
            setCallableAliases(GetCurrentExpressionCallableAliases())
        }
    }

    private func MergeBranchExpressionNarrowingFrames(
        snapshot List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]?
    ) {
        if snapshot == nil {
            return
        }
        TruncateBranchSiblingExpressions(snapshot)
        for (id, frame, branchEntries, branchAliases) in snapshot {
            if frame != nil && frame.Owner == nil {
                continue
            }
            if frame != nil {
                frame.ForEachChangedKey(
                    branchEntries,
                    (
                        key AccessPath,
                        currentExists bool,
                        currentType TypeSymbol?,
                        otherExists bool,
                        otherType TypeSymbol?
                    ) -> {
                        if currentExists && !otherExists && !StatementBinder.IsNullableWidening(key, currentType!!) {
                            recordExpressionNarrowingKill(frame, key, currentType!!)
                            frame.Remove(key)
                        } else if !currentExists &&
                            otherExists &&
                            StatementBinder.IsNullableWidening(key, otherType!!) {
                            frame[key] = otherType!!
                        }
                    }
                )
            }
            for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
                if expressionNarrowingFrames[i].Id == id {
                    let currentAliases = expressionNarrowingFrames[i].Aliases
                    if currentAliases.Count > 0 {
                        if branchAliases.Count == 0 {
                            currentAliases.Clear()
                        } else {
                            currentAliases.IntersectWith(branchAliases)
                        }
                    }
                    break
                }
            }
        }
        if HasActiveExpressionNarrowings() {
            setCallableAliases(GetCurrentExpressionCallableAliases())
        }
    }

    private func JoinConditionalBranchExpressionNarrowingFrames(
        thenExit List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]?,
        falseExit List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]?,
        trueCompletes bool,
        falseCompletes bool
    ) {
        if trueCompletes && falseCompletes {
            RestoreExpressionNarrowingFrames(falseExit, truncateSiblings: false)
            MergeBranchExpressionNarrowingFrames(thenExit)
        } else if trueCompletes {
            RestoreExpressionNarrowingFrames(thenExit, truncateSiblings: false)
        } else {
            RestoreExpressionNarrowingFrames(falseExit, truncateSiblings: false)
        }
    }

    private func IsPureExpressionWithProcessedChildren(bound BoundExpression) bool {
        if bound is BoundErrorExpression or
            BoundLiteralExpression or
            BoundVariableExpression or
            BoundDefaultExpression or
            BoundTypeOfExpression or
            BoundSizeOfExpression or
            BoundFunctionLiteralExpression or
            BoundConditionalAddressExpression or
            BoundConditionalExpression or
            BoundSwitchExpression {
            return true
        }
        if bound is BoundAddressOfExpression{IsReadOnly: true} {
            return true
        }
        if bound is BoundBlockExpression{Syntax: BlockExpressionSyntax} {
            return true
        }
        if StatementBinder.HasShallowExpressionEffects(bound) {
            return false
        }
        switch bound {
            case unary is BoundUnaryExpression {
                return processedExpressionEffects.Contains(unary.Operand)
            }
            case binary is BoundBinaryExpression {
                return processedExpressionEffects.Contains(binary.Left) &&
                    processedExpressionEffects.Contains(binary.Right)
            }
            case conversion is BoundConversionExpression {
                return processedExpressionEffects.Contains(conversion.Expression)
            }
            case asExpr is BoundAsExpression {
                return processedExpressionEffects.Contains(asExpr.Expression)
            }
            case fieldAccess is BoundFieldAccessExpression {
                return fieldAccess.Receiver == nil || processedExpressionEffects.Contains(fieldAccess.Receiver)
            }
            case tupleLit is BoundTupleLiteralExpression {
                for elem in tupleLit.Elements {
                    if !processedExpressionEffects.Contains(elem) {
                        return false
                    }
                }
                return true
            }
            default {
                return false
            }
        }
    }

    internal func BindPossiblySkippedOperand(bind() -> BoundExpression) BoundExpression {
        let before = CaptureExpressionNarrowingFrames()
        let preSkippedSnapshot = CaptureNarrowingBindSnapshot()
        let entryAliases = GetCurrentExpressionCallableAliases()
        let result = bind()
        if !(result is BoundErrorExpression) {
            InvalidateExpressionNarrowingFrames(result, entryAliases)
            MergeBranchExpressionNarrowingFrames(before)
            intersectNarrowingWithSnapshot?(preSkippedSnapshot)
            expressionExitAliases[result] = GetCurrentExpressionCallableAliases()
        }
        return result
    }

    private func InvalidateExpressionNarrowingFrames(
        bound BoundExpression,
        entryAliasesOverride HashSet[VariableSymbol]? = nil,
        forceFullSubtree bool = false
    ) {
        if !HasActiveExpressionNarrowings() {
            return
        }
        let hasActiveState = HasActiveNarrowingEntriesOrAliases()
        if !forceFullSubtree {
            if processedExpressionEffects.Count > 0 && processedExpressionEffects.Contains(bound) {
                return
            }
            if hasActiveState && IsPureExpressionWithProcessedChildren(bound) {
                processedExpressionEffects.Add(bound)
                expressionExitAliases[bound] = GetCurrentExpressionCallableAliases()
                return
            }
        }
        let canAddExternalAlias = bound is BoundAssignmentExpression || bound is BoundBlockExpression
        var activeCount = 0
        for entry in expressionNarrowingFrames {
            if !IsExpressionFrameActive(entry) {
                continue
            }
            let frame = entry.Frame
            let hasFacts = frame != nil && frame.Count > 0
            if hasFacts ||
                entry.Aliases.Count > 0 ||
                (entryAliasesOverride != nil && entryAliasesOverride.Count > 0) ||
                canAddExternalAlias {
                activeCount++
            }
        }
        if activeCount == 0 {
            if hasActiveState {
                processedExpressionEffects.Add(bound)
                expressionExitAliases[bound] = GetCurrentExpressionCallableAliases()
            }
            return
        }
        var seenActive = 0
        for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
            let entry = expressionNarrowingFrames[i]
            if !IsExpressionFrameActive(entry) {
                continue
            }
            let frame = entry.Frame
            let hasFacts = frame != nil && frame.Count > 0
            if !hasFacts &&
                entry.Aliases.Count == 0 &&
                (entryAliasesOverride == nil || entryAliasesOverride.Count == 0) &&
                !canAddExternalAlias {
                continue
            }
            seenActive++
            let processedSet = if forceFullSubtree {
                default(HashSet[BoundExpression]?)
            } else {
                processedExpressionEffects
            }
            let commitProcessed = !forceFullSubtree && seenActive == activeCount
            let temp = if frame != nil && frame.Count > 0 {
                Dictionary[AccessPath, TypeSymbol](frame.Entries)
            } else {
                Dictionary[AccessPath, TypeSymbol]()
            }
            let beforeAliases = entryAliasesOverride ?? entry.Aliases
            let aliases = applyExpressionEffects(
                bound,
                temp,
                beforeAliases,
                processedSet,
                expressionExitAliases,
                commitProcessed
            )
            if !HasSameSymbolSet(entry.Aliases, aliases) {
                expressionNarrowingVersion++
            }
            if frame != nil && frame.Count > 0 && temp.Count != frame.Count {
                for kv in frame.Entries.ToArray() {
                    if !temp.ContainsKey(kv.Key) &&
                        (
                            !StatementBinder.IsNullableWidening(kv.Key, kv.Value) ||
                                dischargesNullableWidening(bound, kv.Key, kv.Value)
                        ) {
                        recordExpressionNarrowingKill(frame, kv.Key, kv.Value)
                        frame.Remove(kv.Key)
                        expressionNarrowingVersion++
                    }
                }
            }
            expressionNarrowingFrames[i] = (entry.Id, frame, aliases, entry.SavedStatementAliases)
        }
        processedExpressionEffects.Add(bound)
        let currentAliases = GetCurrentExpressionCallableAliases()
        expressionExitAliases[bound] = currentAliases
        setCallableAliases(currentAliases)
    }

    private func HasSameSymbolSet(left HashSet[VariableSymbol], right HashSet[VariableSymbol]) bool {
        if left.Count != right.Count {
            return false
        }
        for item in left {
            if !right.Contains(item) {
                return false
            }
        }
        return true
    }

    private func IsPureConversionWrapper(original BoundExpression, converted BoundExpression) bool {
        var current = converted
        while true {
            if object.ReferenceEquals(current, original) {
                return true
            }
            if current is BoundConversionExpression conv {
                current = conv.Expression
                continue
            }
            if current is BoundAddressOfExpression{IsReadOnly: true} addr {
                current = addr.Operand
                continue
            }
            return current is BoundDefaultExpression or BoundLiteralExpression
        }
    }

    internal func OnConversionBound(original BoundExpression, converted BoundExpression, beforeVersion int32) {
        if object.ReferenceEquals(original, converted) || converted is BoundErrorExpression {
            return
        }
        if IsPureConversionWrapper(original, converted) {
            if processedExpressionEffects.Count > 0 && processedExpressionEffects.Contains(original) {
                processedExpressionEffects.Add(converted)
            }
            if expressionExitAliases.Count > 0 && expressionExitAliases.TryGetValue(original, out var origAliases) {
                expressionExitAliases[converted] = origAliases
            }
            if expressionExitSteps.Count > 0 && expressionExitSteps.TryGetValue(original, out var origStep) {
                expressionExitSteps[converted] = origStep
            }
            if expressionExitSnapshots.Count > 0 && expressionExitSnapshots.TryGetValue(original, out var origSnap) {
                expressionExitSnapshots[converted] = origSnap
            }
            return
        }
        if !HasActiveExpressionNarrowings() {
            return
        }
        if converted is BoundTupleLiteralExpression {
            processedExpressionEffects.Add(converted)
            expressionExitAliases[converted] = GetCurrentExpressionCallableAliases()
            if expressionExitSteps.TryGetValue(original, out var origTupleStep) {
                expressionExitSteps[converted] = origTupleStep
                if expressionNarrowingVersion != beforeVersion &&
                    tupleConversionDepth == 0 &&
                    !isRebindingInvalidatedSiblings {
                    RebindInvalidatedSiblingsAfter(origTupleStep)
                }
            }
            expressionExitSnapshots[converted] = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
            return
        }
        let currentSnapshot = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
        let hasOrigSnapshot = expressionExitSnapshots.TryGetValue(original, out var origSnapshot)
        if hasOrigSnapshot {
            RestoreExpressionNarrowingFrames(origSnapshot, truncateSiblings: false)
        }
        let checkVersion = expressionNarrowingVersion
        let entryAliases = if expressionExitAliases.TryGetValue(original, out var origAliases) {
            HashSet[VariableSymbol](origAliases)
        } else {
            GetCurrentExpressionCallableAliases()
        }
        InvalidateExpressionNarrowingFrames(converted, entryAliases)
        let changedNarrowing = expressionNarrowingVersion != checkVersion || expressionNarrowingVersion != beforeVersion
        expressionExitSnapshots[converted] = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
        if expressionExitSteps.TryGetValue(original, out var origExitStep) {
            expressionExitSteps[converted] = origExitStep
            if changedNarrowing && tupleConversionDepth == 0 && !isRebindingInvalidatedSiblings {
                RebindInvalidatedSiblingsAfter(origExitStep)
            }
        }
        if hasOrigSnapshot && tupleConversionDepth == 0 {
            if changedNarrowing {
                MergeBranchExpressionNarrowingFrames(currentSnapshot)
            } else {
                RestoreExpressionNarrowingFrames(currentSnapshot, truncateSiblings: false)
            }
        }
    }

    private func HasActiveNarrowingEntriesOrAliases() bool {
        for var i = expressionNarrowingFrames.Count - 1; i >= 0; i-- {
            let entry = expressionNarrowingFrames[i]
            if !IsExpressionFrameActive(entry) {
                continue
            }
            let frame = entry.Frame
            if frame != nil || entry.Aliases.Count > 0 {
                return true
            }
        }
        return false
    }

    internal func BindInSavedCheckedContext(syntax SyntaxNode?, bind() -> BoundExpression) BoundExpression {
        if syntax == nil || !syntax.SyntaxTree.MayContainCheckedExpressions {
            return bind()
        }
        var current = syntax.Parent
        while current != nil {
            if current is CheckedExpressionSyntax checkedExpr {
                using let scope_ = binderCtx.PushCheckedContext(checkedExpr.IsChecked)
                return bind()
            }
            if current is not ExpressionSyntax || current is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax {
                break
            }
            current = current.Parent
        }
        return bind()
    }

    internal func RebindInSavedScope(original BoundExpression, syntax ExpressionSyntax) BoundExpression {
        let savedRetriedLiterals = binderCtx.IsolateRetriedFunctionLiterals()
        Diagnostics.EnterSiblingRebind()
        try {
            if expressionScopes.TryGetValue(original, out var savedScope) {
                let currentScope = $scope
                $scope = savedScope
                try {
                    return BindInSavedCheckedContext(syntax, () -> BindExpression(syntax))
                } finally {
                    $scope = currentScope
                }
            }
            return BindInSavedCheckedContext(syntax, () -> BindExpression(syntax))
        } finally {
            Diagnostics.LeaveSiblingRebind()
            binderCtx.RestoreRetriedFunctionLiterals(savedRetriedLiterals)
        }
    }

    private func RebindInvalidatedSiblingsAfter(afterStep int32) {
        if boundSiblingExpressions.Count == 0 {
            return
        }
        let toRebind = List[
            (
                Syntax ExpressionSyntax,
                TargetType TypeSymbol?,
                CanBeVoid bool,
                EntryStep int32,
                ExitStep int32,
                Bound BoundExpression
            )
        ]()
        var minEnclosedEntry = int32.MaxValue
        var removeFromIndex = boundSiblingExpressions.Count
        for var i = boundSiblingExpressions.Count - 1; i >= 0; i-- {
            let item = boundSiblingExpressions[i]
            if item.EntryStep < afterStep {
                break
            }
            removeFromIndex = i
            if item.ExitStep < minEnclosedEntry {
                minEnclosedEntry = item.EntryStep
                if !(item.Bound is BoundErrorExpression) {
                    toRebind.Add(
                        (item.Syntax, item.TargetType, item.CanBeVoid, item.EntryStep, item.ExitStep, item.Bound)
                    )
                }
            }
        }
        if removeFromIndex < boundSiblingExpressions.Count {
            boundSiblingExpressions.RemoveRange(removeFromIndex, boundSiblingExpressions.Count - removeFromIndex)
        }
        if toRebind.Count == 0 {
            return
        }
        let savedRebinding = isRebindingInvalidatedSiblings
        isRebindingInvalidatedSiblings = true
        Diagnostics.EnterSiblingRebind()
        try {
            for var i = toRebind.Count - 1; i >= 0; i-- {
                let item = toRebind[i]
                Diagnostics.RemoveDiagnosticsIn(item.Syntax.Location)
                let currentScope = $scope
                if expressionScopes.TryGetValue(item.Bound, out var itemScope) {
                    $scope = itemScope
                }
                let savedRetriedLiterals = binderCtx.IsolateRetriedFunctionLiterals()
                var rebound BoundExpression
                try {
                    rebound = if item.TargetType is {} itemTargetType {
                        BindExpression(item.Syntax, itemTargetType)
                    } else {
                        BindExpression(item.Syntax, item.CanBeVoid)
                    }
                } finally {
                    binderCtx.RestoreRetriedFunctionLiterals(savedRetriedLiterals)
                    $scope = currentScope
                }
                expressionExitSteps[rebound] = item.ExitStep
                expressionScopes[rebound] = if expressionScopes.TryGetValue(item.Bound, out var s) { s } else { $scope }
                expressionExitSnapshots[rebound] = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
                boundSiblingExpressions.Add(
                    (item.Syntax, item.TargetType, item.CanBeVoid, item.EntryStep, item.ExitStep, rebound)
                )
                reboundInvalidatedExpressions[item.Bound] = rebound
            }
        } finally {
            Diagnostics.LeaveSiblingRebind()
            isRebindingInvalidatedSiblings = savedRebinding
        }
    }

    private func BindExpressionWithNarrowing(
        syntax ExpressionSyntax,
        frame Dictionary[AccessPath, TypeSymbol]?,
        targetType TypeSymbol? = nil,
        canBeVoid bool = false,
        aliases HashSet[VariableSymbol]? = nil
    ) BoundExpression -> BindExpressionWithNarrowing(syntax, frame, out _, targetType, canBeVoid, aliases)

    private func BindExpressionWithNarrowing(
        syntax ExpressionSyntax,
        frame Dictionary[AccessPath, TypeSymbol]?,
        out exitFrame Dictionary[AccessPath, TypeSymbol]?,
        targetType TypeSymbol? = nil,
        canBeVoid bool = false,
        aliases HashSet[VariableSymbol]? = nil
    ) BoundExpression {
        exitFrame = nil
        if (frame == nil || frame.Count == 0) && (aliases == nil || HasActiveExpressionNarrowings()) {
            if aliases != nil {
                SyncActiveExpressionCallableAliases(aliases)
                setCallableAliases(aliases)
            }
            return if targetType == nil {
                BindExpression(syntax, canBeVoid)
            } else {
                BindExpression(syntax, targetType)
            }
        }
        let pushed = PushExpressionNarrowingFrame(frame, aliases)
        try {
            return if targetType == nil {
                BindExpression(syntax, canBeVoid)
            } else {
                BindExpression(syntax, targetType)
            }
        } finally {
            if pushed != nil && pushed.Count > 0 {
                exitFrame = Dictionary[AccessPath, TypeSymbol](pushed.Entries)
            }
            PopExpressionNarrowingFrame()
        }
    }

    // Issue #991: bind a switch-arm `when` guard as a boolean expression. The
    // guard sees the same pattern narrowing / smart-cast frame as the arm body
    // (so `case x is T when …` observes `x` as `T`). A non-bool guard is
    // reported through the standard conversion diagnostic (GS0017).
    private func BindGuardExpression(
        syntax ExpressionSyntax,
        frame Dictionary[AccessPath, TypeSymbol]?
    ) BoundExpression {
        if frame == nil {
            return BindExpression(syntax, TypeSymbol.Bool)
        }
        PushExpressionNarrowingFrame(frame)
        try {
            return BindExpression(syntax, TypeSymbol.Bool)
        } finally {
            PopExpressionNarrowingFrame()
        }
    }

    internal func BindExpression(syntax ExpressionSyntax, targetType TypeSymbol) BoundExpression {
        applyPendingMultiAssignmentValueSnapshot?(syntax)
        let pushedRootFrame = !HasActiveExpressionNarrowings()
        if pushedRootFrame {
            PushExpressionNarrowingFrame(nil)
        }
        try {
            expressionBindStep++
            CompilerEventSource.Log.Count("binder.expressions")
            let entryStep = expressionBindStep
            let entryAliases = GetCurrentExpressionCallableAliases()
            // ADR-0169: guarantee the dispatch-level anchor (see the canBeVoid
            // overload for the BoundErrorExpression exemption rationale).
            binderCtx.ExpectCallSyntax(syntax)
            let result = BindExpressionWithTargetTypeCore(syntax, targetType)
            binderCtx.CompleteCallSyntax(syntax, result)
            binderCtx.CompleteUseSiteExpression?(syntax, result)
            binderCtx.RecordCallArgument(syntax, result)
            expressionBindStep++
            let exitStep = expressionBindStep
            if !(result is BoundErrorExpression) {
                result.AnchorSyntax(syntax)
                recordExpressionEntryAliases?(result, entryAliases)
                let hadNarrowingOrAliases = HasActiveNarrowingEntriesOrAliases()
                InvalidateExpressionNarrowingFrames(result, entryAliases)
                if hadNarrowingOrAliases || HasActiveNarrowingEntriesOrAliases() {
                    expressionExitSteps[result] = exitStep
                    expressionScopes[result] = $scope
                    expressionExitSnapshots[result] = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
                    if !isRebindingInvalidatedSiblings {
                        boundSiblingExpressions.Add((syntax, targetType, false, entryStep, exitStep, result))
                    }
                }
            }
            return result
        } finally {
            if pushedRootFrame {
                PopExpressionNarrowingFrame()
            }
        }
    }

    private func BindExpressionWithTargetTypeCore(syntax ExpressionSyntax, targetType TypeSymbol) BoundExpression {
        if IsNestedLambdaExpression(syntax) {
            if lambdaSyntaxScopes.TryGetValue(syntax, out var savedLambdaScope) &&
                IsStrictDescendantScope(savedLambdaScope, $scope) {
                let outerScope = $scope
                $scope = savedLambdaScope
                try {
                    return BindExpressionWithTargetTypeCoreInCurrentScope(syntax, targetType)
                } finally {
                    $scope = outerScope
                }
            }
            lambdaSyntaxScopes[syntax] = $scope
        }
        return BindExpressionWithTargetTypeCoreInCurrentScope(syntax, targetType)
    }

    private func BindExpressionWithTargetTypeCoreInCurrentScope(
        syntax ExpressionSyntax,
        targetType TypeSymbol
    ) BoundExpression {
        // Issue #3355: parentheses do not erase the expected type of a
        // general block expression or its trailing value.
        if syntax is ParenthesizedExpressionSyntax parenthesized {
            return BindExpression(parenthesized.Expression, targetType)
        }
        if syntax is CheckedExpressionSyntax checkedExpression {
            return BindCheckedExpression(checkedExpression, targetType)
        }
        // ADR-0124 / issue #1024: a `stackalloc [n]T` initialising an
        // unmanaged-pointer target (`*T`, only spellable in an unsafe context)
        // yields the raw `T*` pointer rather than the default `Span<T>`. The
        // target type must reach the stackalloc binder, so intercept before
        // the generic conversion path (which would bind the safe Span<T> form
        // and then fail to convert it to a pointer).
        if syntax is StackAllocExpressionSyntax stackAlloc && targetType is PointerTypeSymbol {
            return BindStackAllocExpression(stackAlloc, targetType)
        }
        if syntax is LambdaExpressionSyntax {
            if TryBindLambdaExpressionWithTargetType(syntax, targetType, out var targetTypedLambda) {
                return ConvertTargetTypedValue(syntax, targetTypedLambda, targetType)
            }
            return ConvertTargetTypedValue(syntax, BindExpression(syntax), targetType)
        }
        // Issue #3355: prefix statements bind normally; the expected type
        // flows into the trailing expression.
        if syntax is BlockExpressionSyntax blockExpression {
            return BindBlockExpressionValue(blockExpression, canBeVoid: false, targetType, preserveEmptyBlock: true)
        }
        if syntax is TupleLiteralExpressionSyntax tupleLiteral {
            let boundTuple = BindTupleLiteralExpression(tupleLiteral, targetType)
            return ConvertTargetTypedValue(syntax, boundTuple, targetType)
        }
        // Issue #1112: a switch-expression honors the target type (C#-style
        // target-typing) — bind it with the target so the result type can be
        // the target when every arm is implicitly convertible to it, then run
        // the standard conversion to shape/validate the overall result.
        if syntax is SwitchExpressionSyntax switchExpr {
            let boundSwitch = BindSwitchExpression(switchExpr, targetType)
            return ConvertTargetTypedValue(syntax, boundSwitch, targetType)
        }
        // Issue #1158: an if-expression and a ternary conditional likewise honor
        // the target type (C# 9+ target-typed conditional) — bind with the
        // target so sibling arms can unify to it, then run the standard
        // conversion to shape/validate the overall result.
        if syntax is IfExpressionSyntax ifExpr {
            let boundIf = BindIfExpression(ifExpr, targetType)
            return ConvertTargetTypedValue(syntax, boundIf, targetType)
        }
        // ADR-0151: the `if let` expression honors the target type on exactly
        // the same terms as the plain if-expression above — its branch tails
        // unify against the target before the standard conversion runs.
        if syntax is IfLetExpressionSyntax ifLetExpr {
            let boundIfLet = BindIfLetExpression(ifLetExpr, targetType)
            return ConvertTargetTypedValue(syntax, boundIfLet, targetType)
        }
        if syntax is ConditionalExpressionSyntax conditionalExpr {
            let boundConditional = BindConditionalExpression(conditionalExpr, targetType)
            return ConvertTargetTypedValue(syntax, boundConditional, targetType)
        }
        // Issue #1480: a null-coalescing operator (`a ?? b`) likewise honors the
        // contextual target type. When the operand underlyings share no natural
        // common type but both implicitly convert to the target (e.g. sibling
        // classes coalesced at a shared interface), bind with the target so the
        // result is target-typed rather than reported as GS0129.
        if syntax is BinaryExpressionSyntax binaryExpr &&
            binaryExpr.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken {
            let boundCoalesce = BindBinaryExpression(binaryExpr, targetType)
            return ConvertTargetTypedValue(syntax, boundCoalesce, targetType)
        }
        return conversions.BindConversion(syntax, targetType)
    }

    private func ConvertTargetTypedValue(
        syntax ExpressionSyntax,
        value BoundExpression,
        targetType TypeSymbol
    ) BoundExpression {
        // Keep the original value's provenance before the dispatch anchor can
        // belong to a contextual conversion wrapper instead.
        if value is not BoundErrorExpression {
            value.AnchorSyntax(syntax)
        }
        return conversions.BindConversion(syntax.Location, value, targetType)
    }

    private func IsStrictDescendantScope(candidate BoundScope?, ancestor BoundScope?) bool {
        if candidate == nil || ancestor == nil || object.ReferenceEquals(candidate, ancestor) {
            return false
        }
        var current = candidate.Parent
        while current != nil {
            if object.ReferenceEquals(current, ancestor) {
                return true
            }
            current = current.Parent
        }
        return false
    }

    private func TryBindLambdaExpressionWithTargetType(
        syntax ExpressionSyntax,
        targetType TypeSymbol?,
        @NotNullWhen(true) out bound BoundExpression?
    ) bool {
        // Keep event handlers and assignment RHS binding on one target-typing path.
        // An explicitly typed lambda already has a complete natural shape.
        // Preserve the regular conversion diagnostic for nullable delegate
        // targets instead of replacing it with target-parameter diagnostics.
        bound = nil
        if syntax is ParenthesizedExpressionSyntax parenthesized {
            return TryBindLambdaExpressionWithTargetType(parenthesized.Expression, targetType, out bound)
        }
        if syntax is CheckedExpressionSyntax checkedExpression {
            using let scope_ = binderCtx.PushCheckedContext(checkedExpression.IsChecked)
            return TryBindLambdaExpressionWithTargetType(checkedExpression.Expression, targetType, out bound)
        }
        let lambda LambdaExpressionSyntax? = syntax as LambdaExpressionSyntax
        if lambda == nil || targetType == nil {
            return false
        }
        if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var targetFunctionType) {
            return false
        }
        let isExpressionTreeTarget = MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out _)
        let mark = Diagnostics.Count
        let candidate = lambdas.BindLambdaExpression(
            Invariant.Required(lambda, "lambda target typing requires lambda syntax", expression: "lambda"),
            targetFunctionType,
            isExpressionTreeTarget: isExpressionTreeTarget
        )
        if Diagnostics.HasNilLambdaNoTargetSince(mark) {
            bound = BoundErrorExpression.WithFailedOperands(candidate)
            return true
        }
        if targetType.IsStatedNullable &&
            (candidate is BoundErrorExpression || lambda.Parameters.Count != targetFunctionType.Arity) {
            Diagnostics.TruncateTo(mark)
            return false
        }
        bound = candidate
        return true
    }

    internal func GetSavedEntrySnapshot(syntax SyntaxNode) StatementBinder.NarrowingBindSnapshot? {
        if compoundRhsEntrySnapshots.TryGetValue(syntax, out var snapshot) {
            return snapshot
        }
        return nil
    }

    internal func BindExpression(syntax ExpressionSyntax, canBeVoid bool = false) BoundExpression {
        applyPendingMultiAssignmentValueSnapshot?(syntax)
        if binderCtx.ShouldCaptureCompoundRhsEntrySnapshot(syntax) {
            compoundRhsEntrySnapshots[syntax] = CaptureNarrowingBindSnapshot()
        }
        let pushedRootFrame = !HasActiveExpressionNarrowings()
        if pushedRootFrame {
            PushExpressionNarrowingFrame(nil)
        }
        try {
            if IsNestedLambdaExpression(syntax) {
                lambdaSyntaxScopes[syntax] = $scope
            }
            expressionBindStep++
            CompilerEventSource.Log.Count("binder.expressions")
            let entryStep = expressionBindStep
            let entryAliases = GetCurrentExpressionCallableAliases()
            // Issue #2620: discard context must reach wrappers and tail-if arms,
            // not merely suppress the final void-result check.
            binderCtx.ExpectCallSyntax(syntax)
            let result = BindExpressionWithConditionalElision(syntax, canBeVoid)
            binderCtx.CompleteCallSyntax(syntax, result)
            binderCtx.CompleteUseSiteExpression?(syntax, result)
            binderCtx.RecordCallArgument(syntax, result)
            if !canBeVoid && result.Type == TypeSymbol.Void {
                Diagnostics.ReportExpressionMustHaveValue(syntax.Location)
                return BoundErrorExpression(nil)
            }
            expressionBindStep++
            let exitStep = expressionBindStep
            // ADR-0169: guarantee the dispatch-level anchor so semantic-model and
            // analyzer queries can resolve this expression by its syntax. Error
            // expressions are exempt: a BoundErrorExpression's null-vs-non-null
            // Syntax is the binder's defer-and-rebind sentinel (e.g. target-typed
            // lambda/conditional retry), so stamping one would trigger spurious
            // re-binds and duplicated diagnostics.
            if !(result is BoundErrorExpression) {
                result.AnchorSyntax(syntax)
                recordExpressionEntryAliases?(result, entryAliases)
                let hadNarrowingOrAliases = HasActiveNarrowingEntriesOrAliases()
                InvalidateExpressionNarrowingFrames(result, entryAliases)
                if hadNarrowingOrAliases || HasActiveNarrowingEntriesOrAliases() {
                    expressionExitSteps[result] = exitStep
                    expressionScopes[result] = $scope
                    expressionExitSnapshots[result] = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
                    if !isRebindingInvalidatedSiblings {
                        boundSiblingExpressions.Add((syntax, nil, canBeVoid, entryStep, exitStep, result))
                    }
                }
            }
            return result
        } finally {
            if pushedRootFrame {
                PopExpressionNarrowingFrame()
            }
        }
    }

    private func BindExpressionWithConditionalElision(syntax ExpressionSyntax, canBeVoid bool) BoundExpression {
        var callSyntax = syntax
        while callSyntax is AccessorExpressionSyntax accessor {
            callSyntax = accessor.RightPart
        }
        if callSyntax is not(
            CallExpressionSyntax or BaseClassCallExpressionSyntax or BaseInterfaceCallExpressionSyntax
        ) {
            let result = BindExpressionpublic(syntax, canBeVoid)
            return if result is BoundCallOperationExpression { ApplyConditionalCallElision(result) } else { result }
        }
        let narrowingSnapshot = CaptureNarrowingBindSnapshot()
        let expressionSnapshot = CaptureExpressionNarrowingFrames(recordSiblingCount: false)
        CompilationMeasurements.Count("conditional.rollback.snapshots", 2)
        let siblingCount = boundSiblingExpressions.Count
        let result = ApplyConditionalCallElision(BindExpressionpublic(syntax, canBeVoid))
        if result is BoundCallOperationExpression{IsElidedConditionalCall: true} {
            RestoreNarrowingBindSnapshot(narrowingSnapshot)
            RestoreExpressionNarrowingFrames(expressionSnapshot, truncateSiblings: false)
            if boundSiblingExpressions.Count > siblingCount {
                boundSiblingExpressions.RemoveRange(siblingCount, boundSiblingExpressions.Count - siblingCount)
            }
        }
        return result
    }

    private func BindExpressionpublic(syntax ExpressionSyntax, canBeVoid bool = false) BoundExpression {
        switch syntax.Kind {
            case SyntaxKind.DefinedExpression {
                let query = cast[DefinedExpressionSyntax](syntax)
                if !ConditionalCompilationMap.TryQuery(query, out var name) {
                    Diagnostics.ReportDefinedExpressionInvalid(query.Location)
                    return BoundErrorExpression(query)
                }
                return BoundLiteralExpression(query, $scope.ConditionalCompilation.SymbolsAt(query).Contains(name))
            }
            case SyntaxKind.ParenthesizedExpression {
                return BindParenthesizedExpression(cast[ParenthesizedExpressionSyntax](syntax), canBeVoid)
            }
            case SyntaxKind.CheckedExpression, SyntaxKind.UncheckedExpression {
                return BindCheckedExpression(cast[CheckedExpressionSyntax](syntax), canBeVoid)
            }
            case SyntaxKind.LiteralExpression {
                return BindLiteralExpression(cast[LiteralExpressionSyntax](syntax))
            }
            case SyntaxKind.InterpolatedStringExpression {
                return BindInterpolatedStringExpression(cast[InterpolatedStringExpressionSyntax](syntax))
            }
            case SyntaxKind.NameExpression {
                return BindNameExpression(cast[NameExpressionSyntax](syntax))
            }
            case SyntaxKind.AssignmentExpression {
                return BindAssignmentExpression(cast[AssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.NullCoalescingAssignmentExpression {
                return BindNullCoalescingAssignmentExpression(cast[NullCoalescingAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.UnaryExpression {
                return BindUnaryExpression(cast[UnaryExpressionSyntax](syntax))
            }
            case SyntaxKind.BinaryExpression {
                return BindBinaryExpression(cast[BinaryExpressionSyntax](syntax))
            }
            case SyntaxKind.CallExpression {
                return BindBufferAwareCallExpression(cast[CallExpressionSyntax](syntax))
            }
            case SyntaxKind.GenericNameExpression {
                return BindGenericNameExpression(cast[GenericNameExpressionSyntax](syntax))
            }
            case SyntaxKind.ObjectCreationExpression {
                return BindObjectCreationExpression(cast[ObjectCreationExpressionSyntax](syntax))
            }
            case SyntaxKind.CollectionInitializerExpression {
                return BindCollectionInitializerExpression(cast[CollectionInitializerExpressionSyntax](syntax))
            }
            case SyntaxKind.SpreadElementExpression {
                // Spread wrappers are normally consumed by their enclosing
                // array/collection literal binder. Binding the node directly
                // (e.g. a semantic-model query) yields its source expression.
                return BindExpression((cast[SpreadElementExpressionSyntax](syntax)).Expression, canBeVoid)
            }
            case SyntaxKind.AccessorExpression {
                let accessor = cast[AccessorExpressionSyntax](syntax)
                let boundAccess = BindAccessorExpression(accessor)
                // #6179: a later member of a type in a receiver's hierarchy can hide a member that the chain
                // reads.
                PrefixRetarget.NoteAccess(accessor, boundAccess)
                return boundAccess
            }
            case SyntaxKind.ArrayCreationExpression {
                return BindArrayCreationExpression(cast[ArrayCreationExpressionSyntax](syntax))
            }
            case SyntaxKind.StackAllocExpression {
                return BindStackAllocExpression(cast[StackAllocExpressionSyntax](syntax))
            }
            case SyntaxKind.MapCreationExpression {
                return BindMapCreationExpression(cast[MapCreationExpressionSyntax](syntax))
            }
            case SyntaxKind.IndexExpression {
                return BindIndexExpression(cast[IndexExpressionSyntax](syntax))
            }
            case SyntaxKind.IndexAssignmentExpression {
                return BindIndexAssignmentExpression(cast[IndexAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.MemberIndexAssignmentExpression {
                return BindMemberIndexAssignmentExpression(cast[MemberIndexAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.MemberFieldAssignmentExpression {
                return BindMemberFieldAssignmentExpression(cast[MemberFieldAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.CompoundIndexAssignmentExpression {
                return BindCompoundIndexAssignmentExpression(cast[CompoundIndexAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.StructLiteralExpression {
                return BindStructLiteralExpression(cast[StructLiteralExpressionSyntax](syntax))
            }
            case SyntaxKind.AnonymousClassExpression {
                return BindAnonymousClassExpression(cast[AnonymousClassExpressionSyntax](syntax))
            }
            case SyntaxKind.TupleLiteralExpression {
                return BindTupleLiteralExpression(cast[TupleLiteralExpressionSyntax](syntax))
            }
            case SyntaxKind.NamedTupleElement {
                // ADR-0172: a labeled element is only meaningful as a direct
                // tuple-literal child (unwrapped there); anywhere else the
                // label is stray — report and bind the value.
                let strayNamed = cast[NamedTupleElementSyntax](syntax)
                Diagnostics.ReportTupleElementNameOutsideTuple(strayNamed.NameToken.Location)
                return BindExpression(strayNamed.Expression)
            }
            case SyntaxKind.FunctionLiteralExpression {
                return lambdas.BindFunctionLiteralExpression(cast[FunctionLiteralExpressionSyntax](syntax))
            }
            case SyntaxKind.LambdaExpression {
                // ADR-0074 / issue #714: arrow lambda expression
                // `(x int32) -> body`. Bound to a BoundFunctionLiteralExpression
                // so closure capture, emit, interpreter, and lowering all work
                // through the existing function-literal pipeline.
                return lambdas.BindLambdaExpression(cast[LambdaExpressionSyntax](syntax))
            }
            case SyntaxKind.AwaitExpression {
                return BindAwaitExpression(cast[AwaitExpressionSyntax](syntax))
            }
            case SyntaxKind.SwitchExpression {
                return BindSwitchExpression(cast[SwitchExpressionSyntax](syntax), targetType: nil, canBeVoid: canBeVoid)
            }
            case SyntaxKind.MakeChannelExpression {
                return BindMakeChannelExpression(cast[MakeChannelExpressionSyntax](syntax))
            }
            case SyntaxKind.ChannelCreationExpression {
                return BindChannelCreationExpression(cast[ChannelCreationExpressionSyntax](syntax))
            }
            case SyntaxKind.TypeOfExpression {
                return BindTypeOfExpression(cast[TypeOfExpressionSyntax](syntax))
            }
            case SyntaxKind.SizeOfExpression {
                return BindSizeOfExpression(cast[SizeOfExpressionSyntax](syntax))
            }
            case SyntaxKind.NameOfExpression {
                return BindNameOfExpression(cast[NameOfExpressionSyntax](syntax))
            }
            case SyntaxKind.DefaultExpression {
                return BindDefaultExpression(cast[DefaultExpressionSyntax](syntax))
            }
            case SyntaxKind.FieldAssignmentExpression {
                return BindFieldAssignmentExpression(cast[FieldAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.EventSubscriptionExpression {
                return BindEventSubscriptionExpression(cast[EventSubscriptionExpressionSyntax](syntax))
            }
            case SyntaxKind.WithExpression {
                return BindWithExpression(cast[WithExpressionSyntax](syntax))
            }
            case SyntaxKind.NamedArgumentExpression {
                Diagnostics.ReportNamedArgumentOnlyValidForCopy(syntax.Location)
                return BoundErrorExpression(nil)
            }
            case SyntaxKind.RefArgumentExpression {
                // ADR-0060: a ref-kind argument expression is only valid at an
                // argument position; if it surfaces in any other expression
                // context it is rejected here. The call-site binder dispatches
                // to BindRefArgumentExpression directly before reaching this.
                Diagnostics.ReportOutDeclarationOutsideOutArgument(syntax.Location)
                return BoundErrorExpression(nil)
            }
            case SyntaxKind.ConditionalRefArgumentExpression {
                // ADR-0061: a legacy conditional ref-argument expression
                // (with inner ref-kind modifiers) is only valid as the
                // payload of a ref-kind modifier or as the operand of `&`.
                // Those sites dispatch to the dedicated binders below;
                // anywhere else is a hard error.
                Diagnostics.ReportConditionalRefArgumentOutsideRefContext(syntax.Location)
                return BoundErrorExpression(nil)
            }
            case SyntaxKind.ConditionalExpression {
                // ADR-0062: general two-arm conditional in value context.
                // In ref-kind argument payloads and as the operand of `&`,
                // the call sites short-circuit to BindConditionalAddressFromGeneral
                // before reaching this dispatch.
                return BindConditionalExpression(cast[ConditionalExpressionSyntax](syntax))
            }
            case SyntaxKind.IfExpression {
                return BindIfExpression(cast[IfExpressionSyntax](syntax), targetType: nil, canBeVoid: canBeVoid)
            }
            case SyntaxKind.IfLetExpression {
                // ADR-0151: value-producing `if let` — see ExpressionBinder.IfLet.cs.
                return BindIfLetExpression(cast[IfLetExpressionSyntax](syntax), targetType: nil, canBeVoid: canBeVoid)
            }
            case SyntaxKind.BlockExpression {
                // Issue #3355: block-with-trailing-expression in any value
                // position. Lambda and if branches reuse this binder.
                return BindBlockExpressionValue(
                    cast[BlockExpressionSyntax](syntax),
                    canBeVoid,
                    preserveEmptyBlock: true
                )
            }
            case SyntaxKind.ThrowExpression {
                return BindThrowExpression(cast[ThrowExpressionSyntax](syntax))
            }
            case SyntaxKind.IndirectAssignmentExpression {
                return BindIndirectAssignmentExpression(cast[IndirectAssignmentExpressionSyntax](syntax))
            }
            case SyntaxKind.IndirectCompoundAssignmentExpression {
                return BindIndirectCompoundAssignmentExpression(
                    cast[IndirectCompoundAssignmentExpressionSyntax](syntax)
                )
            }
            case SyntaxKind.IsExpression {
                return BindIsExpression(cast[IsExpressionSyntax](syntax))
            }
            case SyntaxKind.AsExpression {
                return BindAsExpression(cast[AsExpressionSyntax](syntax))
            }
            case SyntaxKind.BaseInterfaceCallExpression {
                // ADR-0091 / issue #757: explicit-base interface call
                // `base[IFoo].M(args)`. Binds inside any instance member of
                // a class/struct that implements `IFoo`; the resulting
                // BoundBaseInterfaceCallExpression emits a non-virtual call
                // into the interface's default body.
                return BindBaseInterfaceCallExpression(cast[BaseInterfaceCallExpressionSyntax](syntax))
            }
            case SyntaxKind.BaseClassCallExpression {
                return BindBaseClassCallExpression(cast[BaseClassCallExpressionSyntax](syntax))
            }
            case SyntaxKind.RangeExpression {
                // Issue #1038: a standalone range `lo..hi` (and the open forms)
                // binds to a constructed `System.Range` value.
                return BindStandaloneRange(cast[RangeExpressionSyntax](syntax))
            }
            case SyntaxKind.FromEndIndexExpression {
                // ADR-0187: `^n` is a first-class `System.Index` value in every
                // expression context (`let last = ^1`, `consume(^2)`).
                return BindFromEndIndexValue(cast[FromEndIndexExpressionSyntax](syntax))
            }
            default {
                throw Exception("Unexpected syntax ${syntax.Kind}")
            }
        }
    }

    private func BindParenthesizedExpression(syntax ParenthesizedExpressionSyntax, canBeVoid bool) BoundExpression {
        return BindExpression(syntax.Expression, canBeVoid)
    }

    // Issue #1881: `checked(expr)` / `unchecked(expr)` binds the inner
    // expression under the named overflow context — no dedicated bound node
    // is needed (mirrors Roslyn: the context only steers which opcodes the
    // arithmetic/conversions inside pick). Innermost nesting wins via the
    // save/restore scope.
    private func BindCheckedExpression(syntax CheckedExpressionSyntax, canBeVoid bool) BoundExpression {
        using let scope_ = binderCtx.PushCheckedContext(syntax.IsChecked)
        return BindExpression(syntax.Expression, canBeVoid)
    }

    private func BindCheckedExpression(syntax CheckedExpressionSyntax, targetType TypeSymbol) BoundExpression {
        using let scope_ = binderCtx.PushCheckedContext(syntax.IsChecked)
        return BindExpression(syntax.Expression, targetType)
    }

    private func BindNameExpression(syntax NameExpressionSyntax) BoundExpression {
        let bound = BindNameExpressionUnrecorded(syntax, out var isResolvedVariable)
        // #6179, #6229: a local whose type a later declaration can change, or a non-variable name
        // that a later local or global can hide, gives its references that premise.
        PrefixRetarget.NoteName(syntax, bound, isResolvedVariable)
        return bound
    }

    private func BindNameExpressionUnrecorded(
        syntax NameExpressionSyntax,
        out isResolvedVariable bool
    ) BoundExpression {
        let name = syntax.IdentifierToken.ValueText
        if syntax.IdentifierToken.Kind == SyntaxKind.UnderscoreKeyword {
            Diagnostics.ReportReservedUnderscore(syntax.IdentifierToken.Location)
            isResolvedVariable = false
            return BoundErrorExpression(syntax)
        }
        if syntax.IdentifierToken.IsMissing {
            // This means the token was inserted by the parser. We already
            // reported error so we can just return an error expression.
            isResolvedVariable = false
            return BoundErrorExpression(nil)
        }
        if binderCtx.InConstructorInitializer && name == "this" {
            Diagnostics.ReportConstructorInitializerCannotReferenceInstanceMember(syntax.IdentifierToken.Location, name)
            isResolvedVariable = false
            return BoundErrorExpression(nil)
        }
        let variable VariableSymbol? = BindVariableReference(
            name,
            syntax.IdentifierToken.Location,
            suppressNotAVariable: true,
            suppressUndefinedVariable: true
        )
        isResolvedVariable = variable != nil
        if variable == nil {
            if binderCtx.InConstructorInitializer &&
                ($scope.TryLookupSymbol(name) is ImplicitFieldVariableSymbol or ImplicitPropertyVariableSymbol) {
                return BoundErrorExpression(nil)
            }
            if binderCtx.InConstructorInitializer && IsConstructorInitializerInstanceDataMember(name) {
                Diagnostics.ReportConstructorInitializerCannotReferenceInstanceMember(
                    syntax.IdentifierToken.Location,
                    name
                )
                return BoundErrorExpression(nil)
            }
            // Issue #324: a bare identifier naming a free (package-level)
            // function is a method group. In a value context — e.g. assigning
            // to a `func(...)` or `Func[...]` slot — it converts to a delegate
            // over that function. We only synthesize the group here; the
            // conversion classifier decides whether the surrounding context
            // actually accepts it (otherwise a cannot-convert is reported).
            if TryBindMethodGroup(syntax, out var methodGroup) {
                return methodGroup
            }
            // ADR-0156 Phase 2: a bare identifier may name a top-level global
            // (static field) or function (static method group) of a prior
            // interactive submission's <Program> container, newest submission
            // first. Runs before the static-import fallbacks so prior cells'
            // declarations shadow static-import members, mirroring the
            // evaluator scope chain.
            // #6229: diagnostics emitted inside shadowable fallback lookups can be removed by a later
            // local or top-level global.
            let shadowingPushed = Diagnostics.PushPremiseIf(
                PrefixBindingContext.CanSimpleNameBeShadowed(syntax),
                PrefixPremise.LaterOverload
            )
            try {
                if SubmissionBinding.TryBindStaticMember(this, syntax, out var submissionMember) {
                    return submissionMember
                }
                // Issue #1201 (C# `using static`): an unqualified identifier may
                // name a `shared` (static) field, property, or method group of a
                // type brought into scope by a type import (`import Ns.Type`). This
                // is the value/method-group analog of the call-site resolution in
                // OverloadResolver and runs only after the name failed to resolve as
                // a variable or free-function method group.
                if TryBindImportedStaticMember(syntax, out var importedStaticMember) {
                    return importedStaticMember
                }
                // Issue #1582: a bare identifier inside an instance method of a G#
                // class that derives from a metadata base may name an inherited CLR
                // instance property/field (e.g. `return Message` in a class deriving
                // from System.Exception). Unqualified inherited METHODS already
                // resolve via the method-group path above; this mirrors that for
                // properties/fields so bare and `this.`-qualified access behave
                // identically for a metadata base, matching a user-defined base.
                if TryBindInheritedClrInstanceMemberByBareName(
                    syntax.IdentifierToken.ValueText,
                    out var inheritedClrMember
                ) {
                    return inheritedClrMember
                }
                // Issue #3840: a bare identifier inside a DEFAULT INTERFACE METHOD
                // body may name the enclosing interface's own instance property.
                // The implicit-member pseudo-variables are only seeded for a
                // StructSymbol receiver, so this is the interface analog — bare and
                // `this.`-qualified access behave identically in a DIM exactly as
                // they already do in a class body.
                if TryBindInterfaceInstancePropertyByBareName(syntax, out var interfaceMember) {
                    return interfaceMember
                }
            } finally {
                Diagnostics.PopPremiseIf(shadowingPushed)
            }
            if binderCtx.InConstructorInitializer && IsConstructorInitializerInstanceMethod(name) {
                Diagnostics.ReportConstructorInitializerCannotReferenceInstanceMember(
                    syntax.IdentifierToken.Location,
                    name
                )
                return BoundErrorExpression(nil)
            }
            // Not a method group: surface the suppressed diagnostics.
            var missingName Diagnostic? = nil
            if $scope.TryLookupSymbol(name) == nil {
                // ADR-0166: a pattern variable read outside the region its
                // match dominates is a definite-assignment error, not an
                // unknown name.
                if binderCtx.PatternVariableNames.Contains(name) {
                    Diagnostics.ReportPatternVariableNotDefinitelyAssigned(syntax.IdentifierToken.Location, name)
                } else {
                    // ADR-0225 D3 (#6452): a leading-dot member access can follow a type, namespace, or
                    // alias receiver that ends at the last source token before the cut.
                    let pushed = Diagnostics.PushStandaloneTypeReceiverContinuationIf(
                        CanContinueAsMemberAccessTypeOrNamespaceReceiver(syntax)
                    )
                    let mark = Diagnostics.Count
                    Diagnostics.ReportUndefinedVariable(syntax.IdentifierToken.Location, name, $scope, this.function)
                    if Diagnostics.Count > mark {
                        missingName = Diagnostics.LastAdded
                    }
                    Diagnostics.PopStandaloneTypeReceiverContinuationIf(pushed)
                }
            } else if !($scope.TryLookupSymbol(name) is VariableSymbol) {
                let pushed = Diagnostics.PushStandaloneTypeReceiverContinuationIf(
                    CanContinueAsMemberAccessTypeOrNamespaceReceiver(syntax)
                )
                Diagnostics.ReportNotAVariable(syntax.IdentifierToken.Location, name)
                Diagnostics.PopStandaloneTypeReceiverContinuationIf(pushed)
            }
            // Issue #721 / ADR-0081: when the unresolved identifier is the
            // literal text `null` and no symbol named `null` exists in scope,
            // synthesise a `nil` literal so that target-type contexts (e.g.
            // `let x string? = null`, `Foo(null)` where `Foo` takes `T?`,
            // and `x == null`) continue to typecheck without cascading
            // errors. The GS0273 "did you mean 'nil'?" diagnostic has
            // already been emitted by ReportUndefinedVariable above.
            if name == "null" && $scope.TryLookupSymbol(name) == nil {
                return BoundLiteralExpression(syntax, value: nil)
            }
            if missingName != nil {
                return BoundErrorExpression(syntax){RecoverableNameDiagnostic = missingName}
            }
            return BoundErrorExpression(nil)
        }
        if (variable is ImplicitPropertyVariableSymbol or ImplicitStaticPropertyVariableSymbol) &&
            AccessibilityChecker.TryGetInaccessibleImplicitMemberRead(
                variable,
                this.function,
                out var propertyOwner,
                out var propertyName,
                out var getterAccessibility
            ) {
            let owner = Invariant.Required(
                propertyOwner,
                "an inaccessible implicit property has a declaring owner",
                expression: "propertyOwner"
            )
            Diagnostics.ReportMemberInaccessible(
                syntax.IdentifierToken.Location,
                propertyName,
                owner.Name,
                getterAccessibility
            )
            return BoundErrorExpression(nil)
        }
        if variable is ImplicitFieldVariableSymbol implicitField {
            // Issue #186 / #175: bare field-name read inside a method fires
            // GS0204 if the underlying field carries `@Obsolete`.
            reportObsoleteUseIfApplicable(
                syntax.IdentifierToken.Location,
                implicitField.Field,
                "${implicitField.StructType.Name}.${implicitField.Field.Name}"
            )
            // Issue #4377 (ADR-0122 §10): a bare (implicit-`this`) fixed-size
            // buffer field decays to a `*T` to its first element exactly as the
            // explicit `this.name` member access does, so `name[i]` indexes and
            // `fixed p *T = name { … }` pins it (issue #4378).
            if implicitField.Field.IsFixedBuffer {
                return BindFixedBufferPointer(
                    BoundVariableExpression(nil, implicitField.Receiver),
                    implicitField.StructType,
                    implicitField.Field,
                    syntax
                )
            }
            // Issue #208: apply any [MemberNotNull] post-call narrowing so that
            // `field.Member` accesses after a [MemberNotNull] helper call are
            // accepted without a nil-guard.
            let narrowedFieldType = TryGetNarrowedType(implicitField)
            let makeNarrowedField(TypeSymbol) -> BoundExpression = (
                narrowedType TypeSymbol
            ) -> BoundFieldAccessExpression(
                nil,
                BoundVariableExpression(nil, implicitField.Receiver),
                implicitField.StructType,
                implicitField.Field,
                narrowedType
            )
            return ApplyMemberNarrowing(
                BuildNarrowedRead(
                    BoundFieldAccessExpression(
                        nil,
                        BoundVariableExpression(nil, implicitField.Receiver),
                        implicitField.StructType,
                        implicitField.Field
                    ),
                    implicitField.Field.Type,
                    narrowedFieldType,
                    makeNarrowedField
                )
            )
        }
        // Issue #261: bare static field name inside a shared method body.
        if variable is ImplicitStaticFieldVariableSymbol implicitStaticField {
            reportObsoleteUseIfApplicable(
                syntax.IdentifierToken.Location,
                implicitStaticField.Field,
                "${implicitStaticField.OwnerName}.${implicitStaticField.Field.Name}"
            )
            let staticFieldAccess = if implicitStaticField.InterfaceType != nil {
                BoundFieldAccessExpression(nil, implicitStaticField.Field, implicitStaticField.InterfaceType)
            } else {
                BoundFieldAccessExpression(
                    nil,
                    receiver: nil,
                    implicitStaticField.StructType,
                    implicitStaticField.Field
                )
            }
            return ApplyMemberNarrowing(staticFieldAccess)
        }
        // ADR-0053: bare static property name inside a method body (shared
        // or instance) of the enclosing type.
        if variable is ImplicitStaticPropertyVariableSymbol implicitStaticProp {
            reportObsoleteUseIfApplicable(
                syntax.IdentifierToken.Location,
                implicitStaticProp.Property,
                "${implicitStaticProp.StructType.Name}.${implicitStaticProp.Property.Name}"
            )
            if !implicitStaticProp.Property.HasGetter {
                Diagnostics.ReportCannotAssign(syntax.IdentifierToken.Location, implicitStaticProp.Property.Name)
                return BoundErrorExpression(nil)
            }
            return ApplyMemberNarrowing(
                BoundPropertyAccessExpression(
                    nil,
                    receiver: nil,
                    implicitStaticProp.StructType,
                    implicitStaticProp.Property
                )
            )
        }
        // Bare property name inside an instance method body resolves to
        // `this.<property>` (analogous to implicit field access).
        if variable is ImplicitPropertyVariableSymbol implicitProp {
            reportObsoleteUseIfApplicable(
                syntax.IdentifierToken.Location,
                implicitProp.Property,
                "${implicitProp.StructType.Name}.${implicitProp.Property.Name}"
            )
            if !implicitProp.Property.HasGetter {
                Diagnostics.ReportCannotAssign(syntax.IdentifierToken.Location, implicitProp.Property.Name)
                return BoundErrorExpression(nil)
            }
            return ApplyMemberNarrowing(
                BoundPropertyAccessExpression(
                    nil,
                    BoundVariableExpression(nil, implicitProp.Receiver),
                    implicitProp.StructType,
                    implicitProp.Property
                )
            )
        }
        return BuildNarrowedVariableRead(variable, syntax.IdentifierToken.Location, syntax)
    }

    private func BuildNarrowedVariableRead(
        variable VariableSymbol,
        location TextLocation? = nil,
        syntax SyntaxNode? = nil
    ) BoundExpression {
        let makeNarrowedVariable(TypeSymbol) -> BoundExpression = (narrowedType TypeSymbol) -> BoundVariableExpression(
            syntax,
            variable,
            narrowedType
        )
        return BuildNarrowedRead(
            BoundVariableExpression(syntax, variable),
            variable.Type,
            TryGetNarrowedType(variable, location),
            makeNarrowedVariable
        )
    }

    private func TryGetNarrowedType(variable VariableSymbol, location TextLocation? = nil) TypeSymbol? {
        let answer = LookUpNarrowedType(variable)
        return answer
    }

    private func LookUpNarrowedType(variable VariableSymbol) TypeSymbol? {
        // Phase 3.C.4: smart-cast narrowing map. The topmost narrowing wins.
        return binderCtx.NarrowedVariables.Query(AccessPath.ForVariable(variable))
    }

    /// ADR-0069 addendum / issue #1180: smart-cast narrowing lookup keyed by an
    /// (cref:AccessPath). Walks the active frame stack innermost-first so
    /// the topmost narrowing wins, mirroring the variable overload.
    /// @param path The stable access path to look up.
    /// @returns The narrowed type, or `null` when the path is not narrowed.
    private func TryGetNarrowedType(path AccessPath, declaredType TypeSymbol, location TextLocation?) TypeSymbol? {
        let answer = LookUpNarrowedType(path)
        return answer
    }

    private func TryGetNarrowedType(path AccessPath) TypeSymbol? -> LookUpNarrowedType(path)

    private func LookUpNarrowedType(path AccessPath) TypeSymbol? -> binderCtx.NarrowedVariables.Query(path)

    internal func HasProvenNonNullTypeParameterReceiver(receiver BoundExpression?, tp TypeParameterSymbol) bool {
        if Binder.SatisfiesNotNullConstraint(tp) {
            return true
        }
        if IsProvenNonNullTypeParameterExpression(receiver) {
            return true
        }
        var current = receiver
        while current is BoundConversionExpression conv && StatementBinder.IsFlowTransparentConversion(conv) {
            current = conv.Expression
        }
        if current is BoundVariableExpression varExpr && TryGetNarrowedType(varExpr.Variable) != nil {
            return true
        }
        if current != nil &&
            SmartCastStability.TryGetStableMemberPath(current, out var path, out _) &&
            path != nil &&
            LookUpNarrowedType(path) != nil {
            return true
        }
        return false
    }

    /// ADR-0069 addendum / issue #1180: if [`node`](paramref) reads a
    /// stable member-access path that an active smart-cast frame has narrowed,
    /// returns a copy of the read carrying the narrowed type so downstream
    /// member lookup, overload resolution, conversion, and emit see the tested
    /// type. Returns [`node`](paramref) unchanged otherwise. The narrowing
    /// never overrides an already-narrowed read (e.g. a `[MemberNotNull]`
    /// view).
    /// @param node A freshly bound field- or property-access read.
    /// @returns The possibly-narrowed read.
    private func ApplyMemberNarrowing(node BoundExpression) BoundExpression {
        if binderCtx.NarrowedVariables.Count == 0 {
            return node
        }
        let fieldAccess BoundFieldAccessExpression? = node as BoundFieldAccessExpression
        if fieldAccess != nil && fieldAccess.NarrowedType == nil {
            if !SmartCastStability.TryGetStableMemberPath(fieldAccess, out var path, out _) {
                return node
            }
            let stablePath = Invariant.Required(
                path,
                "a successful stable field-path lookup has a path",
                expression: "path"
            )
            let narrowed TypeSymbol? = TryGetNarrowedType(
                stablePath,
                fieldAccess.SubstitutedType ?? fieldAccess.Field.Type,
                fieldAccess.Syntax?.Location
            )
            if narrowed == nil {
                return node
            }
            let baseRead = BoundFieldAccessExpression(
                fieldAccess.Syntax,
                fieldAccess.Receiver,
                fieldAccess.StructType,
                fieldAccess.Field,
                fieldAccess.SubstitutedType,
                narrowedType: nil
            )
            let makeNarrowedField(TypeSymbol) -> BoundExpression = (
                narrowedType TypeSymbol
            ) -> BoundFieldAccessExpression(
                fieldAccess.Syntax,
                fieldAccess.Receiver,
                fieldAccess.StructType,
                fieldAccess.Field,
                fieldAccess.SubstitutedType,
                narrowedType
            )
            return BuildNarrowedRead(
                baseRead,
                fieldAccess.SubstitutedType ?? fieldAccess.Field.Type,
                narrowed,
                makeNarrowedField
            )
        }
        let propertyAccess BoundPropertyAccessExpression? = node as BoundPropertyAccessExpression
        if propertyAccess != nil && propertyAccess.NarrowedType == nil {
            if !SmartCastStability.TryGetStableMemberPath(propertyAccess, out var path, out _) {
                return node
            }
            let stablePath = Invariant.Required(
                path,
                "a successful stable property-path lookup has a path",
                expression: "path"
            )
            let narrowed TypeSymbol? = TryGetNarrowedType(
                stablePath,
                propertyAccess.SubstitutedType ?? propertyAccess.Property.Type,
                propertyAccess.Syntax?.Location
            )
            if narrowed == nil {
                return node
            }
            let baseRead = BoundPropertyAccessExpression(
                propertyAccess.Syntax,
                propertyAccess.Receiver,
                propertyAccess.StructType,
                propertyAccess.Property,
                propertyAccess.SubstitutedType,
                narrowedType: nil,
                interfaceType: propertyAccess.InterfaceType
            )
            let makeNarrowedProperty(TypeSymbol) -> BoundExpression = (
                narrowedType TypeSymbol
            ) -> BoundPropertyAccessExpression(
                nil,
                propertyAccess.Receiver,
                propertyAccess.StructType,
                propertyAccess.Property,
                propertyAccess.SubstitutedType,
                narrowedType,
                propertyAccess.InterfaceType
            )
            return BuildNarrowedRead(
                baseRead,
                propertyAccess.SubstitutedType ?? propertyAccess.Property.Type,
                narrowed,
                makeNarrowedProperty
            )
        }
        let clrAccess BoundClrPropertyAccessExpression? = node as BoundClrPropertyAccessExpression
        if clrAccess == nil || clrAccess.NarrowedType != nil {
            return node
        }
        if !SmartCastStability.TryGetStableMemberPath(clrAccess, out var clrPath, out _) {
            return node
        }
        let stableClrPath = Invariant.Required(
            clrPath,
            "a successful stable CLR member-path lookup has a path",
            expression: "clrPath"
        )
        let declaredClrType = clrAccess.EffectiveDeclaredType
        let clrNarrowed TypeSymbol? = TryGetNarrowedType(stableClrPath, declaredClrType, clrAccess.Syntax?.Location)
        if clrNarrowed == nil {
            return node
        }
        let clrBaseRead = BoundClrPropertyAccessExpression(
            clrAccess.Syntax,
            clrAccess.Receiver,
            clrAccess.Member,
            declaredClrType,
            clrAccess.StaticContainerType,
            clrAccess.ConstrainedReceiverTypeParameter,
            clrAccess.ConstrainedInterfaceType,
            clrAccess.IsAddressableStaticField,
            clrAccess.IsReadOnlySubmissionGlobal
        )
        let makeNarrowedClrProperty(TypeSymbol) -> BoundExpression = (
            narrowedType TypeSymbol
        ) -> BoundClrPropertyAccessExpression(
            nil,
            clrAccess.Receiver,
            clrAccess.Member,
            narrowedType,
            clrAccess.StaticContainerType,
            clrAccess.ConstrainedReceiverTypeParameter,
            clrAccess.ConstrainedInterfaceType,
            clrAccess.IsAddressableStaticField,
            clrAccess.IsReadOnlySubmissionGlobal
        ){NarrowedType = narrowedType, DeclaredType = declaredClrType}
        return BuildNarrowedRead(clrBaseRead, declaredClrType, clrNarrowed, makeNarrowedClrProperty)
    }

    /// ADR-0069 / issue #700: when binding an `&&` expression,
    /// derive the narrowing frame the right operand should bind under from
    /// the (already-bound) left operand. Recognises `x is T`,
    /// `!(x is T)`, and nested `&&` chains; returns
    /// `null` when no narrowing can be safely inferred.
    private func TryClassifyTypeTestNarrowingForAnd(
        boundLeft BoundExpression,
        leftEntryAliases HashSet[VariableSymbol],
        out whenTrueAliases HashSet[VariableSymbol],
        out whenFalseAliases HashSet[VariableSymbol]
    ) Dictionary[AccessPath, TypeSymbol]? {
        let (thenFrame, _, trueAliases, falseAliases) = ClassifyTypeTestNarrowingInOrder(
            boundLeft,
            leftEntryAliases,
            restrictBareVariableToLocalsAndParams: true
        )
        whenTrueAliases = trueAliases
        whenFalseAliases = falseAliases
        return if (thenFrame != nil && thenFrame.Count > 0) {
            thenFrame
        } else {
            default(Dictionary[AccessPath, TypeSymbol]?)
        }
    }

    /// ADR-0069 addendum / issue #712: when binding a `||` expression,
    /// derive the narrowing frame the right operand should bind under from
    /// the (already-bound) left operand. The right operand is only
    /// evaluated when the left was false, so the left operand's
    /// `else` frame (the negation of its narrowing) applies. This
    /// makes `!(x is T) || f(x)` bind `f(x)` with `x` narrowed to `T`.
    private func TryClassifyTypeTestNarrowingForOr(
        boundLeft BoundExpression,
        leftEntryAliases HashSet[VariableSymbol],
        out whenFalseAliases HashSet[VariableSymbol],
        out whenTrueAliases HashSet[VariableSymbol]
    ) Dictionary[AccessPath, TypeSymbol]? {
        let (_, elseFrame, trueAliases, falseAliases) = ClassifyTypeTestNarrowingInOrder(
            boundLeft,
            leftEntryAliases,
            restrictBareVariableToLocalsAndParams: true
        )
        whenFalseAliases = falseAliases
        whenTrueAliases = trueAliases
        return if (elseFrame != nil && elseFrame.Count > 0) {
            elseFrame
        } else {
            default(Dictionary[AccessPath, TypeSymbol]?)
        }
    }

    private func ClassifyTypeTestNarrowing(
        condition BoundExpression,
        restrictBareVariableToLocalsAndParams bool = true
    )(Then Dictionary[AccessPath, TypeSymbol]?, Else Dictionary[AccessPath, TypeSymbol]?) {
        let (thenFrame, elseFrame, _, _) = ClassifyTypeTestNarrowingInOrder(
            condition,
            GetCurrentExpressionCallableAliases(),
            restrictBareVariableToLocalsAndParams
        )
        return (thenFrame, elseFrame)
    }

    private func ClassifyTypeTestNarrowingInOrder(
        condition BoundExpression,
        beforeAliases HashSet[VariableSymbol],
        restrictBareVariableToLocalsAndParams bool = true
    )(
        Then Dictionary[AccessPath, TypeSymbol]?,
        Else Dictionary[AccessPath, TypeSymbol]?,
        WhenTrueAliases HashSet[VariableSymbol],
        WhenFalseAliases HashSet[VariableSymbol]
    ) {
        switch condition {
            case block is BoundBlockExpression {
                {
                    var prefixRefinements Dictionary[AccessPath, TypeSymbol]? = nil
                    let afterPrefix = if block.Statements.IsDefaultOrEmpty {
                        beforeAliases
                    } else {
                        let prefixShell = BoundBlockExpression(
                            block.Syntax,
                            block.Statements,
                            BoundLiteralExpression(nil, 0)
                        )
                        prefixRefinements = classifyConditionNonNullAssignments(prefixShell, beforeAliases)
                        let evolved = evolveAliases(prefixShell, beforeAliases)
                        if prefixRefinements != nil && prefixRefinements.Count > 0 {
                            prefixRefinements = Dictionary[AccessPath, TypeSymbol](prefixRefinements)
                            clearAssignedRoots(block.Expression, prefixRefinements, evolved)
                            if prefixRefinements.Count == 0 {
                                prefixRefinements = nil
                            }
                        }
                        evolved
                    }
                    let (innerThen, innerElse, trueAliases, falseAliases) = ClassifyTypeTestNarrowingInOrder(
                        block.Expression,
                        afterPrefix,
                        restrictBareVariableToLocalsAndParams
                    )
                    return (
                        StatementBinder.MergeNarrowingFrames(prefixRefinements, innerThen),
                        StatementBinder.MergeNarrowingFrames(prefixRefinements, innerElse),
                        trueAliases,
                        falseAliases
                    )
                }
            }
            case isExpr is BoundIsExpression {
                {
                    let assignRefinements = classifyConditionNonNullAssignments(condition, beforeAliases)
                    let afterIsAliases = evolveAliases(condition, beforeAliases)
                    let (isThen, isElse) = classifyIsTestNarrowing(isExpr, beforeAliases)
                    return (
                        StatementBinder.MergeNarrowingFrames(assignRefinements, isThen),
                        StatementBinder.MergeNarrowingFrames(assignRefinements, isElse),
                        afterIsAliases,
                        afterIsAliases
                    )
                }
            }
            case unary is BoundUnaryExpression when unary.Op.Kind == BoundUnaryOperatorKind.LogicalNegation {
                {
                    let (inThen, inElse, trueAliases, falseAliases) = ClassifyTypeTestNarrowingInOrder(
                        unary.Operand,
                        beforeAliases,
                        restrictBareVariableToLocalsAndParams
                    )
                    return (inElse, inThen, falseAliases, trueAliases)
                }
            }
            case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.LogicalAnd {
                {
                    let (leftThenRaw, leftElse, leftTrueAliases, leftFalseAliases) = ClassifyTypeTestNarrowingInOrder(
                        binary.Left,
                        beforeAliases,
                        restrictBareVariableToLocalsAndParams
                    )
                    var leftThen = leftThenRaw
                    if leftThen != nil && leftThen.Count > 0 {
                        leftThen = Dictionary[AccessPath, TypeSymbol](leftThen)
                        clearAssignedRoots(binary.Right, leftThen, leftTrueAliases)
                        if leftThen.Count == 0 {
                            leftThen = nil
                        }
                    }
                    let (rightThen, rightElse, rightTrueAliases, rightFalseAliases) = ClassifyTypeTestNarrowingInOrder(
                        binary.Right,
                        leftTrueAliases,
                        restrictBareVariableToLocalsAndParams
                    )
                    let (combinedThen, combinedElse) = StatementBinder.CombineLogicalAndNarrowings(
                        leftThenRaw,
                        leftThen,
                        leftElse,
                        rightThen,
                        rightElse
                    )
                    return (
                        combinedThen,
                        combinedElse,
                        rightTrueAliases,
                        StatementBinder.JoinCallableAliasSets(leftFalseAliases, rightFalseAliases)
                    )
                }
            }
            case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.LogicalOr {
                {
                    let (leftThen, leftElseRaw, leftTrueAliases, leftFalseAliases) = ClassifyTypeTestNarrowingInOrder(
                        binary.Left,
                        beforeAliases,
                        restrictBareVariableToLocalsAndParams
                    )
                    var leftElse = leftElseRaw
                    if leftElse != nil && leftElse.Count > 0 {
                        leftElse = Dictionary[AccessPath, TypeSymbol](leftElse)
                        clearAssignedRoots(binary.Right, leftElse, leftFalseAliases)
                        if leftElse.Count == 0 {
                            leftElse = nil
                        }
                    }
                    let (rightThen, rightElse, rightTrueAliases, rightFalseAliases) = ClassifyTypeTestNarrowingInOrder(
                        binary.Right,
                        leftFalseAliases,
                        restrictBareVariableToLocalsAndParams
                    )
                    let (combinedThen, combinedElse) = StatementBinder.CombineLogicalOrNarrowings(
                        leftThen,
                        leftElseRaw,
                        leftElse,
                        rightThen,
                        rightElse
                    )
                    return (
                        combinedThen,
                        combinedElse,
                        StatementBinder.JoinCallableAliasSets(leftTrueAliases, rightTrueAliases),
                        rightFalseAliases
                    )
                }
            }
        }
        // ADR-0069 addendum / issues #1545, #4969: nil-guard leaf. Threads
        // `x == nil` / `x != nil` narrowing into conditional branches and
        // the right operand of `&&`/`||`, mirroring the type-test (`x is T`)
        // cases above. Value-type nullables (`int32?`, struct?, enum?) are
        // unwrapped on read by `BuildNarrowedRead` (#4943).
        let assignRefinements = classifyConditionNonNullAssignments(condition, beforeAliases)
        if SmartCastStability.TryClassifyNilGuardLeaf(
            condition,
            restrictBareVariableToLocalsAndParams,
            out var nilTarget,
            out var nilUnderlying,
            out var nonNilWhenTrue
        ) {
            let afterNilAliases = evolveAliases(condition, beforeAliases)
            let nonNilFrame = Dictionary[AccessPath, TypeSymbol]{
                [nilTarget] = Invariant.Required(
                    nilUnderlying,
                    "a classified nil guard has an underlying type",
                    expression: "nilUnderlying"
                )
            }
            return if nonNilWhenTrue {
                (
                    StatementBinder.MergeNarrowingFrames(assignRefinements, nonNilFrame),
                    assignRefinements,
                    afterNilAliases,
                    afterNilAliases
                )
            } else {
                (
                    assignRefinements,
                    StatementBinder.MergeNarrowingFrames(assignRefinements, nonNilFrame),
                    afterNilAliases,
                    afterNilAliases
                )
            }
        }
        let (boolThen, boolElse) = StatementBinder.TryClassifyBoolCallNarrowingLeaf(
            condition,
            $scope,
            restrictBareVariableToLocalsAndParams,
            beforeAliases,
            clearAssignedRoots,
            evolveAliases
        )
        let (conditionalThen, conditionalElse) = StatementBinder.TryClassifyNullConditionalNarrowing(
            condition,
            restrictBareVariableToLocalsAndParams,
            beforeAliases,
            clearAssignedRoots
        )
        let afterAliases = evolveAliases(condition, beforeAliases)
        return (
            StatementBinder.MergeNarrowingFrames(
                assignRefinements,
                StatementBinder.MergeNarrowingFrames(boolThen, conditionalThen)
            ),
            StatementBinder.MergeNarrowingFrames(
                assignRefinements,
                StatementBinder.MergeNarrowingFrames(boolElse, conditionalElse)
            ),
            afterAliases,
            afterAliases
        )
    }

    /// Binds a name expression to produce its bound form without side effects
    /// (used by compound assignment fallback to read the current value).
    private func BindNameExpressionCore(syntax NameExpressionSyntax) BoundExpression {
        return BindNameExpression(syntax)
    }

    private func TryGetWritableClrMember(
        member MemberInfo?,
        @NotNullWhen(true) out targetType Type?,
        @NotNullWhen(true) out targetTypeSymbol TypeSymbol?,
        out writable bool,
        fromDerivedType bool = false
    ) bool -> TryGetWritableClrMember(
        member,
        receiverType: nil,
        out targetType,
        out targetTypeSymbol,
        out writable,
        fromDerivedType
    )

    private func TryGetWritableClrMember(
        member MemberInfo?,
        receiverType TypeSymbol?,
        @NotNullWhen(true) out targetType Type?,
        @NotNullWhen(true) out targetTypeSymbol TypeSymbol?,
        out writable bool,
        fromDerivedType bool = false
    ) bool {
        switch member {
            case p is PropertyInfo {
                targetType = p.PropertyType
                targetTypeSymbol = if receiverType == nil {
                    ClrNullability.GetPropertyTypeSymbol(p)
                } else {
                    MemberLookup.GetClrPropertyTypeSymbol(receiverType, p, projectOnlyWhenSymbolicallyRequired: true)
                }
                // Issue #3813: `fromDerivedType` marks the inherited-CLR-base
                // assignment paths (#319/#1582), where a `protected` setter on
                // the base IS reachable and must not be gated away as if this
                // were an outside caller.
                writable = p.CanWrite && GetVisibleSetter(p, fromDerivedType) != nil
                return writable
            }
            case f is FieldInfo {
                targetType = f.FieldType
                targetTypeSymbol = if receiverType == nil {
                    ClrNullability.GetFieldTypeSymbol(f)
                } else {
                    MemberLookup.GetClrFieldTypeSymbol(receiverType, f)
                }
                writable = !f.IsInitOnly && !f.IsLiteral && !f.FieldType.IsByRef
                return writable
            }
            default {
                targetType = nil
                targetTypeSymbol = nil
                writable = false
                return false
            }
        }
    }

    /// Issue #3705: whether this compilation may see the `internal`
    /// members declared by [`clrType`](paramref)'s assembly.
    /// @param clrType The declaring CLR type.
    /// @returns `true` when friend internals are visible.
    private func CanAccessInternalsOf(clrType Type?) bool -> clrType?.Assembly is {} assembly &&
        $scope.CanAccessInternalMembers(assembly)

    /// Issue #3705: the property's getter when this compilation may call it —
    /// public, or `internal` in a friend assembly. Member-lookup gates
    /// should use this rather than `GetGetMethod(nonPublic: false)`, which
    /// silently rejects a friend-visible accessor.
    /// @param property The imported CLR property.
    /// @returns The callable getter, or `null`.
    private func GetVisibleGetter(property PropertyInfo) MethodInfo? -> ClrMemberVisibility.GetVisibleGetter(
        property,
        CanAccessInternalsOf(property.DeclaringType)
    )

    private func GetVisibleGetter(property PropertyInfo, fromDerivedType bool) MethodInfo? -> if fromDerivedType {
        ClrMemberVisibility.GetDerivedVisibleGetter(property, CanAccessInternalsOf(property.DeclaringType))
    } else {
        ClrMemberVisibility.GetVisibleGetter(property, CanAccessInternalsOf(property.DeclaringType))
    }

    /// Issue #3705: the setter sibling of (cref:GetVisibleGetter(PropertyInfo)).
    /// @param property The imported CLR property.
    /// @returns The callable setter, or `null`.
    private func GetVisibleSetter(property PropertyInfo) MethodInfo? -> ClrMemberVisibility.GetVisibleSetter(
        property,
        CanAccessInternalsOf(property.DeclaringType)
    )

    /// Issue #3813: (cref:GetVisibleSetter(PropertyInfo)), widened to
    /// `protected` accessors when the write is being bound inside a type
    /// that derives from [`property`](paramref)'s declaring type.
    /// @param property The imported CLR property.
    /// @param fromDerivedType Whether the write site derives from the declaring type.
    /// @returns The callable setter, or `null`.
    private func GetVisibleSetter(property PropertyInfo, fromDerivedType bool) MethodInfo? -> if fromDerivedType {
        ClrMemberVisibility.GetDerivedVisibleSetter(property, CanAccessInternalsOf(property.DeclaringType))
    } else {
        ClrMemberVisibility.GetVisibleSetter(property, CanAccessInternalsOf(property.DeclaringType))
    }

    /// Issue #3705: the shared instance-property probe for CLR member lookup.
    ///
    /// #3693 widened the method probes and #3702 the writability test, but the
    /// property/field <em>lookups</em> on the assignment paths still ran
    /// `BindingFlags.Public`-only, so a friend assembly could read
    /// `internal T P { get; set; }` and never write it (GS0130). Both the
    /// read and the write path now come through here, so the two cannot drift
    /// apart again. Only metadata `assembly` accessibility is admitted —
    /// `private`, `protected`, `protected internal` and
    /// `private protected` stay invisible.
    /// @param clrReceiverType The receiver's CLR type.
    /// @param name The member name to find.
    /// @returns The visible property, or `null`.
    private func SafeGetVisibleInstanceProperty(clrReceiverType Type, name string) PropertyInfo? {
        SafeLookupVisibleInstancePropertyOrField(clrReceiverType, name, out var property, out _, out _)
        return property
    }

    /// Issue #3705 / #6425: unified level-by-level lookup of a visible instance
    /// non-indexer property or field on [`clrReceiverType`](paramref) (and its
    /// implemented interfaces). Checks both public and per-assembly friend-internal
    /// declarations (healthy and unavailable) at each hierarchy level before
    /// ascending to `BaseType`, so a visible unavailable property or field on a
    /// derived type blocks both property and field lookups on base types and
    /// interfaces while inaccessible (`private` or non-friend `internal`)
    /// declarations leave accessible base members available.
    private func SafeLookupVisibleInstancePropertyOrField(
        clrReceiverType Type,
        name string,
        out property PropertyInfo?,
        out field FieldInfo?,
        out blockedByUnavailable bool
    ) {
        property = nil
        field = nil
        blockedByUnavailable = false
        for var current Type? = clrReceiverType; current != nil; current = ClrTypeUtilities.SafeGetBaseType(current) {
            let allowInternal = CanAccessInternalsOf(current)
            let levelFlags = ClrMemberVisibility.Widen(BindingFlags.Public | BindingFlags.Instance, allowInternal) |
            BindingFlags.DeclaredOnly
            // Include `NonPublic` when enumerating properties so mixed-visibility
            // properties like `{ private get; public set; }` are surfaced and filtered
            // by `ClrMemberVisibility.IsVisible` (blocking extension-getter fallback, #6335).
            let propLevelFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance |
            BindingFlags.DeclaredOnly
            var foundField FieldInfo? = nil
            for candidate in ClrTypeUtilities.SafeGetFields(current, levelFlags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(candidate, name) &&
                    ClrMemberVisibility.IsVisible(candidate, allowInternal) {
                    foundField = candidate
                    break
                }
            }
            if foundField != nil {
                field = foundField
                return
            }
            var foundProp PropertyInfo? = nil
            for candidate in ClrTypeUtilities.SafeGetProperties(current, propLevelFlags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(candidate, name) &&
                    candidate.GetIndexParameters().Length == 0 &&
                    ClrMemberVisibility.IsVisible(candidate, allowInternal) {
                    foundProp = candidate
                    break
                }
            }
            if foundProp != nil {
                property = foundProp
                return
            }
            for uf in ClrTypeUtilities.GetUnavailableDeclaredFields(current, levelFlags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(uf, name) &&
                    ClrMemberVisibility.IsVisible(uf, allowInternal) {
                    blockedByUnavailable = true
                    return
                }
            }
            for up in ClrTypeUtilities.GetUnavailableDeclaredProperties(current, propLevelFlags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(up, name) &&
                    !MissingAssemblyReferenceInspector.IsIndexedPropertyInMetadata(up) &&
                    ClrMemberVisibility.IsVisible(up, allowInternal) {
                    blockedByUnavailable = true
                    return
                }
            }
        }
        for iface in ClrTypeUtilities.SafeGetInterfaces(clrReceiverType) {
            let allowInternal = CanAccessInternalsOf(iface)
            let ifaceFlags = ClrMemberVisibility.Widen(BindingFlags.Public | BindingFlags.Instance, allowInternal) |
            BindingFlags.DeclaredOnly
            let ifacePropFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance |
            BindingFlags.DeclaredOnly
            for candidate in ClrTypeUtilities.SafeGetProperties(iface, ifacePropFlags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(candidate, name) &&
                    candidate.GetIndexParameters().Length == 0 &&
                    ClrMemberVisibility.IsVisible(candidate, allowInternal) {
                    property = candidate
                    return
                }
            }
            for up in ClrTypeUtilities.GetUnavailableDeclaredProperties(iface, ifacePropFlags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(up, name) &&
                    !MissingAssemblyReferenceInspector.IsIndexedPropertyInMetadata(up) &&
                    ClrMemberVisibility.IsVisible(up, allowInternal) {
                    blockedByUnavailable = true
                    return
                }
            }
            if clrReceiverType.IsInterface {
                for candidate in ClrTypeUtilities.SafeGetFields(iface, ifaceFlags) {
                    if ClrTypeUtilities.EmittedMemberNameMatches(candidate, name) &&
                        ClrMemberVisibility.IsVisible(candidate, allowInternal) {
                        field = candidate
                        return
                    }
                }
                for uf in ClrTypeUtilities.GetUnavailableDeclaredFields(iface, ifaceFlags) {
                    if ClrTypeUtilities.EmittedMemberNameMatches(uf, name) &&
                        ClrMemberVisibility.IsVisible(uf, allowInternal) {
                        blockedByUnavailable = true
                        return
                    }
                }
            }
        }
    }

    /// Issue #3705: the shared instance-field probe for CLR member lookup —
    /// the field sibling of (cref:SafeGetVisibleInstanceProperty).
    /// @param clrReceiverType The receiver's CLR type.
    /// @param name The member name to find.
    /// @returns The visible field, or `null`.
    private func SafeGetVisibleInstanceField(clrReceiverType Type, name string) FieldInfo? {
        SafeLookupVisibleInstancePropertyOrField(clrReceiverType, name, out _, out var field, out _)
        return field
    }

    /// Issue #1238: binds a (named-argument-unwrapped) call argument value,
    /// deferring a no-common-type unification failure when the value is a
    /// target-typeable branchy expression (so it can be re-bound against the
    /// resolved parameter type). See (cref:BinderContext.DeferTargetlessConditional).
    internal func BindArgumentDeferringBranchy(inner ExpressionSyntax) BoundExpression {
        recordDeferredArgumentSnapshot?(inner)
        if IsTargetDependentBlockArgumentSyntax(inner) {
            return BoundErrorExpression(inner)
        }
        if !IsTargetTypedBranchyArgumentSyntax(inner) {
            return BindExpression(inner)
        }
        let previous = binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = true
        try {
            return BindExpression(inner)
        } finally {
            this.binderCtx.DeferTargetlessConditional = previous
        }
    }

    internal func BindVariableReference(name string, location TextLocation) VariableSymbol? {
        return BindVariableReference(name, location, suppressNotAVariable: false)
    }

    internal func BindVariableReference(name string, location TextLocation, suppressNotAVariable bool) VariableSymbol? {
        return BindVariableReference(name, location, suppressNotAVariable, suppressUndefinedVariable: false)
    }

    private func TryRejectNonHoistedGlobalAccess(variable VariableSymbol, location TextLocation) bool {
        // Issues #3215 / #6169: a top-level managed pointer (`*T`) or
        // by-ref-like (`ref struct`) variable cannot be hoisted to a static
        // field — it lives only as a local slot of the synthesized entry point
        // (see PlanFieldRows). A declared function, method, or lambda body has
        // no storage to reach it through; reject the reference with GS9004
        // instead of failing deep inside emit.
        if variable is GlobalVariableSymbol global &&
            global.RequiresEntryPointLocalStorage &&
            this.function?.IsTopLevelEntryPoint != true {
            let kindDescription = if variable.Type is ByRefTypeSymbol {
                "pointer variable '${variable.Name}' cannot be referenced from a function body; a managed pointer (*T)"
            } else {
                "by-ref-like variable '${variable.Name}' cannot be referenced from a function body; a 'ref struct'"
            }
            Diagnostics.ReportByRefCannotEscape(
                location,
                "the top-level $kindDescription cannot be stored in a global field"
            )
            return true
        }
        return false
    }

    internal func BindVariableReference(
        name string,
        location TextLocation,
        suppressNotAVariable bool,
        suppressUndefinedVariable bool
    ) VariableSymbol? {
        switch $scope.TryLookupSymbol(name) {
            case asyncLet is AsyncLetVariableSymbol {
                // ADR-0174 D15 / GS0569: the value may not have arrived. Every
                // read of an `async let` binding is spelled `await name`, which
                // BindAwaitExpression intercepts before the name ever binds.
                Diagnostics.ReportAsyncLetReadWithoutAwait(location, asyncLet.Name)
                return nil
            }
            case variable is VariableSymbol {
                if binderCtx.InConstructorInitializer &&
                    (
                        name == "this" ||
                            variable is ImplicitFieldVariableSymbol ||
                            variable is ImplicitPropertyVariableSymbol
                    ) {
                    Diagnostics.ReportConstructorInitializerCannotReferenceInstanceMember(location, name)
                    return nil
                }
                // Bare implicit fields use the same accessibility as their
                // qualified equivalents. Property reads are checked by
                // BindNameExpression so setter-only access remains valid.
                if !(variable is ImplicitPropertyVariableSymbol) &&
                    !(variable is ImplicitStaticPropertyVariableSymbol) &&
                    AccessibilityChecker.TryGetInaccessibleImplicitMemberRead(
                        variable,
                        this.function,
                        out var declaringOwner,
                        out var memberName,
                        out var memberAccessibility
                    ) {
                    let owner = Invariant.Required(
                        declaringOwner,
                        "an inaccessible implicit member has a declaring owner",
                        expression: "declaringOwner"
                    )
                    Diagnostics.ReportMemberInaccessible(location, memberName, owner.Name, memberAccessibility)
                    return nil
                }
                if TryRejectNonHoistedGlobalAccess(variable, location) {
                    return nil
                }
                reportObsoleteUseIfApplicable(location, variable, variable.Name)
                return variable
            }
            case nil {
                if !suppressUndefinedVariable {
                    Diagnostics.ReportUndefinedVariable(location, name, $scope, this.function)
                }
                return nil
            }
            default {
                if !suppressNotAVariable {
                    Diagnostics.ReportNotAVariable(location, name)
                }
                return nil
            }
        }
    }

    internal func TryRecoverBareMethodGroup(syntax NameExpressionSyntax, target TypeSymbol) BoundExpression? {
        if binderCtx.InConstructorInitializer || !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target, out _) {
            return nil
        }
        let receiver = GetEffectiveThisParameter()
        if (receiver?.Type ?? function?.StaticOwnerType ?? function?.LexicalEnclosingType) is not StructSymbol owner ||
            GetInheritedClrBaseType(owner, $scope.References) is not{} importedBase {
            return nil
        }
        let name = syntax.IdentifierToken.ValueText
        let Convert = func(group BoundExpression) BoundExpression? {
            let mark = Diagnostics.Count
            using let probe = Diagnostics.BeginTransaction()
            let result = conversions.BindConversion(syntax.Location, group, target)
            if result is BoundErrorExpression || Diagnostics.HasErrorSince(mark) {
                return nil
            }
            probe.Commit()
            return result
        }
        let TrySource = func(level StructSymbol, staticOnly bool) BoundExpression? {
            let methods = TypeMemberModel
                .GetMethods(level, name, MemberQuery(!staticOnly, staticOnly, false, MemberKinds.Method))
                .Where(
                    (fn FunctionSymbol) -> !fn.IsOverride &&
                        AccessibilityChecker.IsAccessible(fn.Accessibility, level, function)
                )
                .ToImmutableArray()
            if TryBuildUserMethodGroup(
                if staticOnly || receiver == nil { nil } else { BoundVariableExpression(nil, receiver) },
                methods,
                out var group,
                staticOwnerType: if staticOnly { level } else { nil }
            ) {
                return Convert(group)
            }
            return nil
        }
        let TryImported = func(staticOnly bool) BoundExpression? {
            let methods = CollectBareCallRecoveryMethods(importedBase, name, staticOnly, true)
                .Where((method MethodInfo) -> !method.IsSpecialName)
                .ToImmutableArray()
            if methods.IsEmpty {
                return nil
            }
            let symbolicBase = DeclarationBinderHandleQueries.GetNearestImportedBase(owner)
            return Convert(
                BoundClrMethodGroupExpression(
                    syntax,
                    if staticOnly || receiver == nil { nil } else { BoundVariableExpression(nil, receiver) },
                    importedBase,
                    name,
                    methods
                ){
                    DeclaringTypeSymbol = if symbolicBase != nil &&
                        TypeSymbol.RequiresSymbolicProjection(symbolicBase) {
                        symbolicBase
                    } else {
                        nil
                    }
                }
            )
        }
        if receiver != nil {
            for level in owner.GetHierarchy() {
                if TrySource(level, false) is {} source {
                    return source
                }
            }
            if TryImported(false) is {} instance {
                return instance
            }
        }
        for var level = owner.ContainingType; level != nil; level = level?.ContainingType {
            if level is StructSymbol enclosing && TrySource(enclosing, true) is {} outer {
                return outer
            }
        }
        for level in owner.GetHierarchy() {
            if TrySource(level, true) is {} source {
                return source
            }
        }
        return TryImported(true)
    }

    private func TryBindMethodGroup(
        syntax NameExpressionSyntax,
        @NotNullWhen(true) out methodGroup BoundExpression?
    ) bool {
        methodGroup = nil
        let name = syntax.IdentifierToken.ValueText
        // ADR-0063 §9: a name may resolve to multiple user-function overloads.
        // Gather every candidate so BindConversion can pick the one matching the
        // target delegate signature. Fall back to TryLookupSymbol for cases
        // where the name maps to a function not surfaced via the function
        // overload tables (legacy lookup behavior).
        let overloads = $scope.TryLookupFunctions(name)
        if !overloads.IsDefaultOrEmpty {
            let usable = ImmutableArray.CreateBuilder[FunctionSymbol]()
            for candidate in overloads {
                if !IsMethodGroupCandidateUsable(candidate) {
                    continue
                }
                usable.Add(candidate)
            }
            if usable.Count == 1 {
                return TryBindSingleMethodGroup(syntax, usable[0], out methodGroup)
            }
            if usable.Count > 1 {
                methodGroup = BoundMethodGroupExpression(syntax, usable.ToImmutable())
                return true
            }
        }
        // ADR-0112: a bare name inside a user type's method body may name a
        // sibling member of the enclosing type. An instance method is captured
        // against the implicit `this`; a shared (static) method forms a
        // null-receiver group. This mirrors how the event-subscription path
        // already resolves bare `this`-instance handlers, generalized to any
        // value (delegate-conversion) context.
        // Issue #1159: `effThis` is the enclosing instance method's `this`
        // even when this bare name sits inside a lambda body, so an unqualified
        // instance method group resolves and captures `this`.
        let enclosing FunctionSymbol? = this.function
        let effThis ParameterSymbol? = GetEffectiveThisParameter()
        if effThis != nil && effThis.Type is StructSymbol thisStruct {
            let instanceMethods = TypeMemberModel.GetMethods(thisStruct, name, MemberQuery.Instance(MemberKinds.Method))
            if TryBuildUserMethodGroup(BoundVariableExpression(nil, effThis), instanceMethods, out methodGroup) {
                return true
            }
        }
        if enclosing != nil {
            let enclosingType StructSymbol? = (enclosing.ReceiverType as StructSymbol) ??
                (enclosing.StaticOwnerType as StructSymbol) ??
                (enclosing.LexicalEnclosingType as StructSymbol)
            if enclosingType != nil {
                let sharedMethods = TypeMemberModel.GetMethods(
                    enclosingType,
                    name,
                    MemberQuery.Static(MemberKinds.Method)
                )
                if TryBuildUserMethodGroup(
                    receiver: nil,
                    sharedMethods,
                    out methodGroup,
                    staticOwnerType: enclosingType
                ) {
                    return true
                }
            }
        }
        if $scope.TryLookupSymbol(name) is not FunctionSymbol function {
            return false
        }
        return TryBindSingleMethodGroup(syntax, function, out methodGroup)
    }

    private func TryBindSingleMethodGroup(
        syntax NameExpressionSyntax,
        function FunctionSymbol,
        @NotNullWhen(true) out methodGroup BoundExpression?
    ) bool {
        methodGroup = nil
        if !IsMethodGroupCandidateUsable(function) {
            return false
        }
        // Issue #4219 (umbrella remainder), workstream B: a ref-returning
        // #4219 direct-call LOCAL function (LocalDeclaration != null) has no
        // tested/verified delegate-conversion support at all — unlike a
        // NAMED (package-level or member) ref-returning function, which
        // issue #4220/#4224 already exercise converting to an explicit,
        // genuinely ref-aware delegate type (e.g. an imported
        // `delegate ref readonly int Reader(ref int)` — confirmed by
        // Issue4220ReadOnlyRefInteropTests, which this guard must not
        // break). Scoped to the local-literal case only; a mismatched or
        // untyped conversion for a NAMED ref-returning function is left to
        // whatever existing diagnostic that pre-existing machinery already
        // produces.
        if MethodGroupDiagnostics.ReportUnsupportedLocalRefReturn(
            Diagnostics,
            function,
            syntax.IdentifierToken.Location
        ) {
            return false
        }
        if function.IsGeneric {
            methodGroup = BoundMethodGroupExpression(syntax, ImmutableArray.Create(function))
            return true
        }
        let parameterTypes = ImmutableArray.CreateBuilder[TypeSymbol](function.Parameters.Length)
        for parameter in function.Parameters {
            parameterTypes.Add(parameter.Type)
        }
        let fnType = FunctionTypeSymbol.Get(
            parameterTypes.MoveToImmutable(),
            this.MethodGroupObservableReturnType(function)
        )
        let group = BoundMethodGroupExpression(syntax, function, fnType)
        methodGroup = group
        if function.LocalDeclaration != nil {
            let value = $scope.GetLocalFunctionValue(function, fnType)
            if value.Type is DelegateTypeSymbol {
                methodGroup = BoundConversionExpression(nil, value.Type, group)
            }
        }
        return true
    }

    /// Issue #530: returns the effective CLR (cref:Type) to use when
    /// matching an argument in overload resolution. Delegates to
    /// (cref:NullableTypeSymbol.GetEffectiveClrType).
    internal func GetEffectiveArgumentClrType(typeSymbol TypeSymbol) Type? {
        return CallBindingHandleQueries.GetEffectiveReflectionTypeOrNull(typeSymbol, $scope.References)
    }

    /// Issue #658: returns a CLR (cref:Type) suitable for overload
    /// resolution even for user-defined G# class types (whose
    /// (cref:TypeSymbol.ClrType) is null at bind time). For such types
    /// the imported base type's CLR type is returned (or `typeof(object)`
    /// if none). Regular types delegate to
    /// (cref:GetEffectiveArgumentClrType).
    internal func GetEffectiveArgumentClrTypeForOverloadResolution(typeSymbol TypeSymbol) Type? {
        // Issue #4444, ADR-0186 §1 and §5a: `T!` has `T`'s signature, so a
        // platform argument rides through exactly as its underlying type does.
        // A platform type over a G#-declared class, interface or delegate
        // (value types are never wrapped) has a null ClrType, and no arm
        // below matched the wrapper, so overload resolution never ran for it.
        if typeSymbol.TryGetPlatformUnderlying(out var platformUnderlying) {
            return GetEffectiveArgumentClrTypeForOverloadResolution(platformUnderlying)
        }
        if typeSymbol == TypeSymbol.Never {
            return ClrOverloadResolution.NeverArgumentType
        }
        let clrType Type? = GetEffectiveArgumentClrType(typeSymbol)
        if clrType != nil {
            return clrType
        }
        if typeSymbol.TryGetReferenceNullableUnderlying(out var referenceUnderlying) {
            return GetEffectiveArgumentClrTypeForOverloadResolution(referenceUnderlying)
        }
        if typeSymbol is TypeParameterSymbol {
            return typeof(object)
        }
        let isStatedNullable = typeSymbol.TryGetStatedNullableUnderlying(out var statedNullableUnderlying)
        if isStatedNullable && statedNullableUnderlying is TypeParameterSymbol {
            return typeof(object)
        }
        // Issue #2614: a by-ref source type with no CLR identity still rides
        // through the same erased CLR type as its pointee.
        if typeSymbol is ByRefTypeSymbol byRef {
            return GetEffectiveArgumentClrTypeForOverloadResolution(byRef.PointeeType)?.MakeByRefType()
        }
        // Issue #2838: a pointer whose pointee has no CLR identity — canonically
        // `*T` under `T : unmanaged`, produced by `fixed p *T = span` — likewise
        // rides through its pointee's erasure. Without this the pointer argument
        // yielded no effective CLR type at all, so overload resolution never ran
        // and an imported generic call over it (e.g. `Vector256.Load(p)`) dead-
        // ended with GS0159. The inferred `object` erasure is re-projected back
        // to the symbolic type argument by the same recovery step that handles
        // every other erased inference.
        if typeSymbol is PointerTypeSymbol pointer {
            let pointeeClr Type? = GetEffectiveArgumentClrTypeForOverloadResolution(pointer.PointeeType)
            if pointeeClr != nil && !pointeeClr.IsByRef {
                return pointeeClr.MakePointerType()
            }
        }
        // Issue #2182: a G# slice `[]T` whose element type has no CLR backing
        // (a generic type parameter, or another same-compilation user type)
        // has a null `ClrType`, so `GetEffectiveArgumentClrType` returned null
        // above. Its runtime backing is still a CLR array whose element rides
        // through to its erasure — a type parameter erases to `object`
        // (ADR-0004 / #313), so `[]T` rides through to `object[]`. Surface that
        // erased array type so overload / constructor resolution can rank an
        // array-base parameter (`System.Array`,
        // `System.Collections.ICollection` / `IList` / `IEnumerable`, and their
        // generic forms) as applicable — reaching parity with a concrete
        // `[]int32` argument (whose `int[]` ClrType already flows through) and
        // with the `[]T -> System.Array` conversion that `Conversion.Classify`
        // already accepts in assignment / return position. Without this the
        // argument produced no effective CLR type, so overload resolution
        // never ran and the constructor-as-call lookup dead-ended with GS0159.
        if typeSymbol is SliceTypeSymbol slice {
            let elementClr Type? = GetEffectiveArgumentClrTypeForOverloadResolution(slice.ElementType)
            if elementClr != nil && !elementClr.IsByRef && !elementClr.IsPointer {
                return elementClr.MakeArrayType()
            }
        }
        // Issue #3876: ADR-0174 D2's `chan[T]` / `in chan[T]` / `out chan[T]`
        // over an element with no CLR backing — a type parameter, or another
        // same-compilation user type — is the same hole the slice arm above
        // closes for `[]T`. `ChannelTypeSymbol.MakeClrType` returns null the
        // moment the element's `ClrType` is null, so a channel argument inside
        // a generic function produced NO effective CLR type, and every probe
        // that ranks candidates on CLR shapes abandoned resolution before
        // examining a single one: the imported-constructor probe reported
        // GS0267 with no overload having been looked at, the imported
        // instance-method probe GS0159, the `: base(...)` probe GS0214.
        // Issue #3984 / ADR-0174 errata 44: this arm does NOT in fact reach the
        // `: base(...)` probe — that probe was handed the OTHER projection
        // entirely, so it never called this method. Fixed separately.
        // The erasure itself is not restated here — `TryProjectErasedClrType` is
        // the one place that knows a channel erases to
        // `Channel<…>`/`ChannelReader<…>`/`ChannelWriter<…>`, which is exactly
        // why the ONE probe that already consulted it (the imported
        // extension/static path, since issue #833) bound `Chunks.Of[T](ch, n)`
        // while the `ChunkReader[T](ch, n)` constructor beside it did not.
        // Direction is carried through, so each spelling stays applicable to
        // its own BCL type and to nothing else: the lattice's decisions are
        // made downstream by `Conversion`, not widened here.
        if (typeSymbol is ChannelTypeSymbol || isStatedNullable && statedNullableUnderlying is ChannelTypeSymbol) &&
            MemberLookup.TryProjectErasedClrType(typeSymbol, out var erasedChannel) {
            return erasedChannel
        }
        // Issue #4012: the FIXED-LENGTH array `[N]T` is the one G#-native array
        // shape this method never had an arm for. The `[]T` arm above (#2182)
        // and the `[N,M]T` arm below both ride their element through to its
        // erasure; `[N]T` did not, so a `[3]Foo` argument over a
        // same-compilation `Foo` (or an open `T`) produced NO effective CLR
        // type at all, the caller bailed with `return false` BEFORE overload
        // resolution ran, and `List[[3]Foo]().Add([3]Foo{…})` dead-ended with
        // GS0159 "Cannot find function Add" — while the very same call with a
        // `[]Foo` argument, or with a `[3]int32` whose `ClrType` is a real
        // `int32[]`, bound fine. That is the "needs BOTH a symbolic element
        // and the fixed-array shape" signature the issue reports, and this is
        // the whole of it: the length is not consulted here at all.
        //
        // `[N]T` and `[]T` share ONE runtime backing (the SZ-array `T[]`, see
        // #3962), so the erased ride-through is byte-identical to the slice
        // arm's. The declared length survives only in the symbol, and it is
        // still enforced downstream where the target slot is a G#-native
        // `[N]T` — at applicability by `Conversion`, and at a projected
        // generic member slot by
        // `ConversionClassifier.TrySubstituteParameterTypeFromReceiver`.
        if typeSymbol is ArrayTypeSymbol fixedLengthArray {
            let elementClr Type? = GetEffectiveArgumentClrTypeForOverloadResolution(fixedLengthArray.ElementType)
            if elementClr != nil && !elementClr.IsByRef && !elementClr.IsPointer {
                return elementClr.MakeArrayType()
            }
        }
        if typeSymbol is RectangularArrayTypeSymbol rectangular {
            let elementClr Type? = GetEffectiveArgumentClrTypeForOverloadResolution(rectangular.ElementType)
            if elementClr != nil && !elementClr.IsByRef && !elementClr.IsPointer {
                return elementClr.MakeArrayType(rectangular.Rank)
            }
        }
        // Issue #3303: a `map[K, V]` whose key or value has no CLR backing (a
        // generic type parameter or a same-compilation user type) has a null
        // `ClrType`, so `GetEffectiveArgumentClrType` returned null above. Its
        // runtime backing is still a `Dictionary<,>` reference whose key/value
        // ride through to their erasure (type parameter / user type →
        // `object`, enum → `int`), exactly like the slice arm above — so
        // surface the erased closed `Dictionary<…>` shape. Without this the
        // argument produced no effective CLR type at all, overload resolution
        // never ran, and `Console.WriteLine(items)` on a generic class's
        // `map[K, V]` field dead-ended with GS0159 while the monomorphic
        // equivalent bound fine. The emitter needs no adjustment: the
        // `map → object`-shaped parameter slots this unlocks are no-op
        // reference conversions (MethodBodyEmitter.IsReferenceCompatible).
        if typeSymbol is MapTypeSymbol openMapArg {
            let keyClr Type? = GetEffectiveArgumentClrTypeForOverloadResolution(openMapArg.KeyType)
            let valueClr Type? = GetEffectiveArgumentClrTypeForOverloadResolution(openMapArg.ValueType)
            if keyClr != nil &&
                valueClr != nil &&
                !keyClr.IsByRef &&
                !keyClr.IsPointer &&
                !valueClr.IsByRef &&
                !valueClr.IsPointer {
                return typeof(System.Collections.Generic.Dictionary[_, _]).MakeGenericType(keyClr, valueClr)
            }
        }
        // Issue #2142: a nullable user reference type (`UserClass?`) erases to
        // the same CLR ride-through as its non-nullable form — nullability is an
        // annotation only for reference types, so overload resolution (and the
        // erased-delegate build used for a lambda whose return is `UserClass?`,
        // e.g. `(e Book) -> e.Conversion` where `Conversion` is a
        // same-compilation class) must not bail out. Without this, a lambda
        // argument returning `UserClass?` produced no effective CLR type, so the
        // whole call failed overload resolution with GS0159 (e.g. EF Core's
        // `EntityTypeBuilder<Book>.HasOne((e) -> e.Conversion)` where the
        // navigation property is nullable).
        if isStatedNullable && statedNullableUnderlying is StructSymbol{IsClass: true} nullableUserClass {
            return MemberLookupHandleQueries.GetReflectionTypeOrNull(
                TypeMemberModel.GetNearestImportedBase(nullableUserClass),
                $scope.References,
                allowSymbolicErasure: true
            ) ??
                typeof(object)
        }
        // A nullable user value struct / interface / named delegate rides
        // through the same `object` boundary as its non-nullable form.
        if isStatedNullable &&
            (
                statedNullableUnderlying is StructSymbol ||
                    statedNullableUnderlying is InterfaceSymbol ||
                    statedNullableUnderlying is DelegateTypeSymbol
            ) {
            return typeof(object)
        }
        // User-defined G# class: provide the imported base type's CLR type
        // so that overload resolution can proceed (base-class assignability
        // and the supplementary interface check handle the rest).
        if typeSymbol is StructSymbol{IsClass: true} ss {
            // Issue #3745: the implemented imported INTERFACES a user class
            // carries are deliberately NOT surfaced here. The `object`
            // ride-through is what makes an erased type-parameter parameter
            // (`Do(ctx T, …)` on an imported `Jobb[T]`) applicable, so
            // projecting an interface unconditionally breaks calls that bind
            // today (#2840). The projection is applied only on the FAILURE path
            // — see TryProjectUserClassArgumentInterfaces.
            return MemberLookupHandleQueries.GetReflectionTypeOrNull(
                TypeMemberModel.GetNearestImportedBase(ss),
                $scope.References,
                allowSymbolicErasure: true
            ) ??
                typeof(object)
        }
        // ADR-0087 §3 R5 / issue #765: a user-defined G# data struct (value
        // type) appearing as an argument to an imported CLR generic method —
        // typically `List[Box[int32]]::Add(object)` — needs an effective CLR
        // type for overload resolution. The closed CLR shape was erased to
        // `object` upstream, so `object` is the correct ride-through. The
        // emitter materialises the right TypeSpec parent for the call.
        if typeSymbol is StructSymbol {
            return typeof(object)
        }
        // ADR-0087 §3 R5: a user-defined G# interface or named delegate
        // argument rides through the same `object` boundary as a struct.
        if typeSymbol is InterfaceSymbol || typeSymbol is DelegateTypeSymbol {
            return typeof(object)
        }
        // Issue #661: user-defined G# enum — backed by int32 at the CLR level.
        if typeSymbol is EnumSymbol {
            return typeof(int32)
        }
        // Issue #661: Nullable<UserEnum> — the underlying enum has no ClrType,
        // so GetEffectiveClrType returns null. Map to Nullable<int>.
        if isStatedNullable && statedNullableUnderlying is EnumSymbol {
            return typeof(int32?)
        }
        if (typeSymbol is TupleTypeSymbol || isStatedNullable && statedNullableUnderlying is TupleTypeSymbol) &&
            MemberLookup.TryProjectErasedClrType(typeSymbol, out var erasedTuple) {
            // Issue #3087: imported instance-method applicability still needs
            // the full erased ValueTuple shape when an element is symbolic.
            return erasedTuple
        }
        let functionType FunctionTypeSymbol? = (
            if typeSymbol.TryGetStatedNullableUnderlying(out var nullableFnUnderlying) {
                nullableFnUnderlying
            } else {
                typeSymbol
            }
        ) as FunctionTypeSymbol
        if functionType != nil && TryBuildErasedDelegateClrType(functionType, out var erasedDelegate) {
            return erasedDelegate
        }
        // Symbolic imported constructions mixing handle-backed and source-defined arguments
        // (e.g. `Dictionary[Widget, Local]`) fail exact projection above; fall back to erased
        // reflection backing after the source-array/channel/map/user-type fallbacks so overload
        // applicability still sees the constructed imported shape.
        let bareForImported = (if isStatedNullable { statedNullableUnderlying } else { typeSymbol })?.StripToBareShape()
        if bareForImported is ImportedTypeSymbol or ConstructedMetadataTypeSymbol {
            return CallBindingHandleQueries.GetEffectiveReflectionTypeOrNull(
                typeSymbol,
                $scope.References,
                allowSymbolicErasure: true
            )
        }
        return nil
    }

    /// Whether [`name`](paramref) is the contextual keyword `base`:
    /// spelled `base`, with nothing else of that name in scope. A local,
    /// parameter, field, function, source type or imported type named
    /// `base` keeps its ordinary meaning (`base.count` on a class
    /// named `base` is a static field read).
    /// @param name The receiver name.
    /// @returns `true` when the name means the base class.
    private func IsContextualBaseKeyword(name NameExpressionSyntax) bool {
        const BaseText = "base"
        if !string.Equals(name.IdentifierToken.ValueText, BaseText, StringComparison.Ordinal) ||
            $scope.TryLookupSymbol(BaseText) != nil {
            return false
        }
        return !binderCtx.TryLookupSourceType($scope, BaseText, preferredArity: 0, function, out _, out _) &&
            !$scope.TryLookupImportedClass(BaseText, declaration: nil, out _)
    }

    /// The CLR base type whose `protected` static members the current
    /// binding site may reach: the imported base of the enclosing source
    /// class, or of a class that lexically contains it. Function literals use
    /// the member they are nested in. `null` when no enclosing
    /// class derives from an imported type.
    /// @returns The imported CLR base, or `null`.
    internal func GetFamilyAccessBase() Type? {
        if function != nil && AccessibilityChecker.NormalizeAccessContext(function) == nil {
            return nil
        }
        let current = function
        let enclosing TypeSymbol? = current?.ReceiverType ??
            current?.StaticOwnerType ??
            current?.LexicalEnclosingType ??
            GetEffectiveThisParameter()?.Type
        for var type TypeSymbol? = enclosing; type != nil; type = type!!.ContainingType {
            if type is StructSymbol{IsClass: true} classSymbol &&
                GetInheritedClrBaseType(classSymbol, $scope.References) is {} clrBase {
                return clrBase
            }
        }
        return nil
    }

    /// Gives an imported class symbol used as a static-member receiver the
    /// family access of the current binding site (see
    /// (cref:GetFamilyAccessBase)), so a derived class can call an
    /// inherited `protected` static member by its type name.
    /// @param classSymbol The imported class receiver.
    /// @returns The receiver, carrying the site's family-access base.
    internal func WithFamilyAccess(
        classSymbol ImportedClassSymbol
    ) ImportedClassSymbol -> classSymbol.WithFamilyAccessBase(GetFamilyAccessBase())

    /// Issue #4394 / #4463: whether the current class may reach an imported
    /// `protected` member declared on [`declaringType`](paramref) through
    /// [`receiver`](paramref): an enclosing class derives from the declaring
    /// type and, for an instance member, the receiver is of that enclosing
    /// class (or a class derived from it), the C# CS1540 rule.
    internal func IsFamilyAccessibleClrMember(declaringType Type?, receiver BoundExpression?) bool {
        if declaringType == nil || (function != nil && AccessibilityChecker.NormalizeAccessContext(function) == nil) {
            return false
        }
        let current = function
        let start TypeSymbol? = current?.ReceiverType ??
            current?.StaticOwnerType ??
            current?.LexicalEnclosingType ??
            GetEffectiveThisParameter()?.Type
        for var type TypeSymbol? = start; type != nil; type = type!!.ContainingType {
            if type is not StructSymbol{IsClass: true} enclosingClass ||
                GetInheritedClrBaseType(enclosingClass, $scope.References) is not{} familyBase ||
                !IsSameOrDerivedClrType(familyBase, declaringType) {
                continue
            }
            if receiver == nil || AccessibilityChecker.IsReceiverWithinClass(receiver.Type, enclosingClass) {
                return true
            }
        }
        return false
    }

    private func CanReportProtectedClrInstanceAccess(declaringType Type?, receiver BoundExpression?) bool ->
    receiver?.Type is StructSymbol || IsFamilyAccessibleClrMember(declaringType, receiver: nil)

    private func TryReportProtectedClrInstanceDataMemberRead(
        clrReceiverType Type?,
        memberName string,
        receiver BoundExpression?,
        location TextLocation
    ) bool {
        if clrReceiverType == nil {
            return false
        }
        let clrProp PropertyInfo? = ClrTypeUtilities.SafeGetInheritedInstanceProperty(
            clrReceiverType,
            memberName,
            CanAccessInternalsOf
        )
        if clrProp != nil {
            if GetVisibleGetter(clrProp, fromDerivedType: true) != nil &&
                GetVisibleGetter(clrProp) == nil &&
                CanReportProtectedClrInstanceAccess(clrProp.DeclaringType, receiver) &&
                !IsFamilyAccessibleClrMember(clrProp.DeclaringType, receiver) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    location,
                    memberName,
                    ClrTypeDisplayName(clrProp.DeclaringType ?? clrReceiverType)
                )
                return true
            }
            return false
        }
        let clrFld FieldInfo? = ClrTypeUtilities.SafeGetInheritedInstanceField(
            clrReceiverType,
            memberName,
            CanAccessInternalsOf
        )
        if clrFld != nil &&
            !ClrMemberVisibility.IsVisible(clrFld, CanAccessInternalsOf(clrFld.DeclaringType)) &&
            CanReportProtectedClrInstanceAccess(clrFld.DeclaringType, receiver) &&
            !IsFamilyAccessibleClrMember(clrFld.DeclaringType, receiver) {
            Diagnostics.ReportProtectedMemberInaccessible(
                location,
                memberName,
                ClrTypeDisplayName(clrFld.DeclaringType ?? clrReceiverType)
            )
            return true
        }
        return false
    }

    private func TryReportProtectedClrInstanceMemberWrite(
        clrReceiverType Type?,
        memberName string,
        receiver BoundExpression?,
        location TextLocation
    ) bool {
        if clrReceiverType == nil {
            return false
        }
        let clrProp PropertyInfo? = ClrTypeUtilities.SafeGetInheritedInstanceProperty(
            clrReceiverType,
            memberName,
            CanAccessInternalsOf
        )
        if clrProp != nil {
            if GetVisibleSetter(clrProp) == nil &&
                (GetVisibleSetter(clrProp, fromDerivedType: true) != nil || GetVisibleGetter(clrProp) == nil) &&
                CanReportProtectedClrInstanceAccess(clrProp.DeclaringType, receiver) &&
                !IsFamilyAccessibleClrMember(clrProp.DeclaringType, receiver) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    location,
                    memberName,
                    ClrTypeDisplayName(clrProp.DeclaringType ?? clrReceiverType)
                )
                return true
            }
            return false
        }
        let clrFld FieldInfo? = ClrTypeUtilities.SafeGetInheritedInstanceField(
            clrReceiverType,
            memberName,
            CanAccessInternalsOf
        )
        if clrFld != nil &&
            !ClrMemberVisibility.IsVisible(clrFld, CanAccessInternalsOf(clrFld.DeclaringType)) &&
            CanReportProtectedClrInstanceAccess(clrFld.DeclaringType, receiver) &&
            !IsFamilyAccessibleClrMember(clrFld.DeclaringType, receiver) {
            Diagnostics.ReportProtectedMemberInaccessible(
                location,
                memberName,
                ClrTypeDisplayName(clrFld.DeclaringType ?? clrReceiverType)
            )
            return true
        }
        return false
    }

    private func TryReportProtectedClrInstanceMethodCall(
        clrReceiverType Type?,
        methodName string,
        argumentCount int32,
        publicCandidateCount int32,
        location TextLocation
    ) bool {
        if clrReceiverType == nil {
            return false
        }
        let protectedCandidates = CollectBaseClrMethodCandidates(clrReceiverType, methodName)
        var firstProtected MethodInfo? = nil
        for candidate in protectedCandidates {
            if ClrMemberVisibility.IsVisible(candidate, CanAccessInternalsOf(candidate.DeclaringType)) ||
                !IsFamilyAccessibleClrMember(candidate.DeclaringType, receiver: nil) {
                continue
            }
            firstProtected ??= candidate
            let parameters = candidate.GetParameters()
            if argumentCount > parameters.Length {
                continue
            }
            var requiredCount = 0
            for var i = 0; i < parameters.Length; i++ {
                if !parameters[i].IsOptional {
                    requiredCount = i + 1
                }
            }
            if argumentCount >= requiredCount {
                Diagnostics.ReportProtectedMemberInaccessible(
                    location,
                    methodName,
                    ClrTypeDisplayName(candidate.DeclaringType ?? clrReceiverType)
                )
                return true
            }
        }
        if publicCandidateCount == 0 && firstProtected != nil {
            Diagnostics.ReportProtectedMemberInaccessible(
                location,
                methodName,
                ClrTypeDisplayName(firstProtected.DeclaringType ?? clrReceiverType)
            )
            return true
        }
        return false
    }

    /// Requires a callable getter for a static property read through an
    /// imported class receiver: public, a friend assembly's internal, or
    /// protected when the receiver carries family access to the declaring
    /// type. Reports the member as inaccessible otherwise.
    /// @param classSymbol The imported class receiver.
    /// @param property The static property being read.
    /// @param location Where to report.
    /// @returns `true` when the getter may be called.
    private func TryRequireVisibleStaticGetter(
        classSymbol ImportedClassSymbol,
        property PropertyInfo,
        location TextLocation
    ) bool {
        if GetVisibleGetter(property, fromDerivedType: classSymbol.IsFamilyAccessible(property.DeclaringType)) != nil {
            return true
        }
        Diagnostics.ReportMemberInaccessible(
            location,
            property.Name,
            property.DeclaringType?.Name ?? classSymbol.ClassType.Name,
            AccessorAccessibility(property.GetMethod)
        )
        return false
    }

    /// Issue #6793: whether a bare name used as the receiver of a member or
    /// index write names nothing in scope but an instance property or field
    /// inherited from an imported base, so the write goes through
    /// `this.name`, as the bare read does.
    private func NamesOnlyInheritedClrInstanceMember(name string) bool -> $scope.TryLookupSymbol(name) == nil &&
        TryResolveInheritedClrInstanceMemberByBareName(name, out _, out _)

    /// Issue #1582: tries to bind a bare (unqualified) identifier inside an
    /// instance method to an inherited CLR instance property/field of the
    /// enclosing G# class's metadata base. The bound node reads through the
    /// effective `this` receiver, so it behaves identically to the
    /// `this.`-qualified access resolved in
    /// `ExpressionBinder.Access.cs`. Runs only after the name failed to
    /// resolve as a local/parameter/implicit member or a method group.
    /// @param name The bare identifier text.
    /// @param bound The bound member access on success.
    /// @returns `true` when an inherited CLR member was bound.
    private func TryBindInheritedClrInstanceMemberByBareName(
        name string,
        @NotNullWhen(true) out bound BoundExpression?
    ) bool {
        bound = nil
        if !TryResolveInheritedClrInstanceMemberByBareName(name, out var receiver, out var member) {
            return false
        }
        switch member {
            case clrProp is PropertyInfo when GetVisibleGetter(clrProp, fromDerivedType: true) != nil {
                bound = ConversionClassifier.AutoDereferenceRefReturn(
                    ApplyMemberNarrowing(
                        BoundClrPropertyAccessExpression(
                            nil,
                            receiver,
                            clrProp,
                            GetInheritedClrMemberType(receiver.Type, clrProp)
                        )
                    )
                )
                return true
            }
            case clrFld is FieldInfo {
                bound = ApplyMemberNarrowing(
                    BoundClrPropertyAccessExpression(
                        nil,
                        receiver,
                        clrFld,
                        GetInheritedClrMemberType(receiver.Type, clrFld)
                    )
                )
                return true
            }
            default {
                return false
            }
        }
    }

    /// Issue #3840: resolves a bare (unqualified) identifier inside a DEFAULT
    /// INTERFACE METHOD body to an instance property of the enclosing interface
    /// (or any base interface), returning the effective `this` receiver and
    /// the interface it is typed as. The implicit-member pseudo-variables seeded
    /// in (cref:Binder) only cover a (cref:StructSymbol) receiver,
    /// so inside a DIM the same spelling that works in a class body reported
    /// GS0125 — even though `this.Name` binds and dispatches correctly.
    /// Shared by the bare-name READ, WRITE and COMPOUND-WRITE fallbacks so all
    /// three behave identically to their `this.`-qualified paths, mirroring
    /// the inherited-CLR-member trio of issue #1584.
    /// @param name The bare identifier text.
    /// @param receiver The effective `this` receiver on success.
    /// @param interfaceType The enclosing interface the receiver is typed as, on success.
    /// @returns `true` when the enclosing interface declares or inherits an instance property of that name.
    private func TryResolveInterfaceInstancePropertyByBareName(
        name string,
        @NotNullWhen(true) out receiver BoundExpression?,
        @NotNullWhen(true) out interfaceType InterfaceSymbol?
    ) bool {
        receiver = nil
        if !TryResolveInterfaceInstancePropertyByBareName(
            binderCtx,
            getCurrentFunction(),
            name,
            out var effThis,
            out interfaceType
        ) {
            return false
        }
        receiver = BoundVariableExpression(nil, effThis)
        return true
    }

    /// Issue #3840: tries to bind a bare identifier inside a default interface
    /// method body as a read of the enclosing interface's own instance property,
    /// by routing it through the very same accessor step that binds
    /// `this.Name` — so accessibility, generic substitution and the
    /// `callvirt get_X` dispatch are resolved once, in one place.
    /// @param syntax The bare name syntax.
    /// @param bound The bound property read on success.
    /// @returns `true` when the name resolved to an interface property.
    private func TryBindInterfaceInstancePropertyByBareName(
        syntax NameExpressionSyntax,
        @NotNullWhen(true) out bound BoundExpression?
    ) bool {
        bound = nil
        if !TryResolveInterfaceInstancePropertyByBareName(syntax.IdentifierToken.ValueText, out var receiver, out _) {
            return false
        }
        bound = BindAccessorStep(receiver, classSymbol: nil, rightPart: syntax)
        if bound is {} selected && selected is not BoundErrorExpression {
            selected.AnchorSyntax(syntax)
        }
        return true
    }

    /// Issue #1584: resolves a bare (unqualified) identifier inside an instance
    /// method to an inherited CLR instance property/field of the enclosing G#
    /// class's metadata base, returning the effective `this` receiver and
    /// the resolved (cref:MemberInfo). Shared by the bare-name READ
    /// fallback ((cref:TryBindInheritedClrInstanceMemberByBareName)) and
    /// the bare-name WRITE / COMPOUND-WRITE fallbacks in
    /// `ExpressionBinder.Assignments.cs` so all three behave identically to
    /// the `this.`-qualified paths. A property is preferred over a field of
    /// the same name (mirroring the qualified member-lookup order).
    /// @param name The bare identifier text.
    /// @param receiver The effective `this` receiver on success.
    /// @param member The resolved inherited CLR member on success.
    /// @returns `true` when an inherited CLR member was resolved.
    private func TryResolveInheritedClrInstanceMemberByBareName(
        name string,
        @NotNullWhen(true) out receiver BoundExpression?,
        @NotNullWhen(true) out member MemberInfo?
    ) bool {
        receiver = nil
        if !TryResolveInheritedClrInstanceMemberByBareName(
            binderCtx,
            getCurrentFunction(),
            name,
            out var effThis,
            out member
        ) {
            return false
        }
        receiver = BoundVariableExpression(nil, effThis)
        return true
    }

    /// Issue #1584: tries to bind a bare (unqualified) simple write
    /// `member = value` inside an instance method to an inherited CLR
    /// instance property/field of the enclosing G# class's metadata base,
    /// producing a (cref:BoundClrPropertyAssignmentExpression) through the
    /// effective `this` receiver — identical to the `this.member =
    /// value` qualified path in (cref:BindMemberFieldAssignmentExpression).
    /// A resolved-but-unsettable member (get-only property / readonly field)
    /// reports `cannot assign` rather than GS0125, matching the qualified
    /// path. Runs only after the bare name failed to resolve as a
    /// local/parameter/implicit member.
    /// @param name The bare identifier text.
    /// @param valueSyntax The RHS value syntax.
    /// @param assignLocation The location of the assignment operator, for diagnostics.
    /// @param bound The bound assignment (or an error expression) on success.
    /// @returns `true` when an inherited CLR member was resolved.
    private func TryBindInheritedClrInstanceMemberWriteByBareName(
        name string,
        valueSyntax ExpressionSyntax,
        assignLocation TextLocation,
        @NotNullWhen(true) out bound BoundExpression?
    ) bool {
        bound = nil
        if !TryResolveInheritedClrInstanceMemberByBareName(name, out var receiver, out var member) {
            return false
        }
        // Issue #3815: the WRITE must see the same symbolically-projected member
        // type the READ path already builds through GetInheritedClrMemberType —
        // inside `class Wrap[T] : Channel[T]`, the inherited `Reader` is
        // `ChannelReader[T]`, not the erased `ChannelReader[object]`. Passing the
        // receiver (the derived class) routes the projection through the nearest
        // imported base; see MemberLookup.GetProjectionReceiverImportedType.
        if !TryGetWritableClrMember(member, receiver.Type, out _, out var targetSymbol, out _, fromDerivedType: true) {
            Diagnostics.ReportCannotAssign(assignLocation, name)
            let _ = BindExpression(valueSyntax)
            bound = BoundErrorExpression(nil)
            return true
        }
        let value = BindAssignmentRhs(valueSyntax, targetSymbol)
        let converted = conversions.BindConversion(valueSyntax.Location, value, targetSymbol)
        bound = BoundClrPropertyAssignmentExpression(
            nil,
            receiver,
            member,
            converted,
            targetSymbol,
            staticContainerType: nil
        )
        return true
    }

    /// Issue #903: builds a closed `System.Func<…>`/`System.Action<…>`
    /// CLR type for a (cref:FunctionTypeSymbol) whose own
    /// (cref:TypeSymbol.ClrType) is null because one of its parameter or
    /// return types is a same-compilation user type (still being compiled).
    /// Each inner type is erased through
    /// (cref:GetEffectiveArgumentClrTypeForOverloadResolution) (so a
    /// same-compilation struct/class becomes `object`, an enum becomes
    /// `int`, etc.) and the closed delegate shape is reconstructed via
    /// (cref:FunctionTypeSymbol.Get(System.Collections.Immutable.ImmutableArray{TypeSymbol}, TypeSymbol)),
    /// reusing its existing CLR delegate construction. Returns
    /// `false` when any inner type cannot be erased or the
    /// arity has no shipped delegate shape (>16 args).
    private func TryBuildErasedDelegateClrType(
        functionType FunctionTypeSymbol,
        @NotNullWhen(true) out erased Type?
    ) bool {
        erased = nil
        // A variadic function type has no straightforward closed delegate
        // erasure; leave it to the existing fallbacks.
        if functionType.HasVariadic {
            return false
        }
        let erasedParameters = ImmutableArray.CreateBuilder[TypeSymbol](functionType.ParameterTypes.Length)
        for parameterType in functionType.ParameterTypes {
            let parameterClr Type? = EraseDelegateInnerClrTypeForOverloadResolution(parameterType)
            if parameterClr == nil {
                return false
            }
            erasedParameters.Add(
                TypeSymbol.FromClrTypeWithoutNullability(parameterClr, NullabilityFreeReason.CompilerProduced)
            )
        }
        var erasedReturn TypeSymbol
        if FunctionTypeSymbol.IsVoidReturn(functionType.ReturnType) || functionType.ReturnType == TypeSymbol.Never {
            // Issue #3646: a throw-expression lambda's natural return is the
            // bottom (`never`) type, which has no CLR erasure. It satisfies
            // every result slot (issue #2716), so erase it like `void` — the
            // Action<...> shape — for applicability; the winning candidate's
            // conversion re-shapes the literal to the real delegate target
            // (ConversionClassifier's never-candidate arm). Without this the
            // lambda produced no effective CLR type at all, so an imported
            // generic call taking a delegate (e.g. Roslyn's
            // `RegisterSourceOutput(provider, (spc, x) -> throw ...)`) never
            // ran overload resolution and dead-ended with GS0159.
            erasedReturn = TypeSymbol.Void
        } else {
            let returnClr Type? = EraseDelegateInnerClrTypeForOverloadResolution(functionType.ReturnType)
            if returnClr == nil {
                return false
            }
            erasedReturn = TypeSymbol.FromClrTypeWithoutNullability(returnClr, NullabilityFreeReason.CompilerProduced)
        }
        erased = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
            FunctionTypeSymbol.Get(erasedParameters.ToImmutable(), erasedReturn),
            $scope.References
        )
        return erased != nil
    }

    private func EraseDelegateInnerClrTypeForOverloadResolution(typeSymbol TypeSymbol) Type? {
        if eraseDelegateInnerEnumToObject &&
            !CallBindingHandleQueries.HasConcreteClrBacking(typeSymbol) &&
            (
                typeSymbol is EnumSymbol ||
                    (
                        typeSymbol.TryGetStatedNullableUnderlying(out var nullableEnumUnderlying) &&
                            nullableEnumUnderlying is EnumSymbol
                    )
            ) {
            return typeof(object)
        }
        return GetEffectiveArgumentClrTypeForOverloadResolution(typeSymbol)
    }

    private func TryBindClrMethodGroup(
        receiver BoundExpression,
        declaringType Type?,
        wantStatic bool,
        name string,
        @NotNullWhen(true) out methodGroup BoundExpression?
    ) bool {
        methodGroup = nil
        if declaringType == nil {
            return false
        }
        var includeInternal = CanAccessInternalsOf(declaringType)
        for var ancestor Type? = ClrTypeUtilities.SafeGetBaseType(declaringType);
            ancestor != nil && !includeInternal;
            ancestor = ClrTypeUtilities.SafeGetBaseType(ancestor) {
            includeInternal = CanAccessInternalsOf(ancestor)
        }
        let flags = ClrMemberVisibility.Widen(
            BindingFlags.Public | (if wantStatic { BindingFlags.Static } else { BindingFlags.Instance }),
            includeInternal
        )
        let candidates = ImmutableArray.CreateBuilder[MethodInfo]()
        for method in ClrTypeUtilities.SafeGetMethodsIncludingInterfaces(declaringType, flags) {
            if !ClrTypeUtilities.EmittedMemberNameMatches(method, name) ||
                !ClrMemberVisibility.IsVisible(method, CanAccessInternalsOf(method.DeclaringType)) {
                continue
            }
            // Open generic methods and special-name accessors (property/event
            // get_/set_/add_/remove_) are not directly convertible method-group
            // members.
            if method.IsGenericMethodDefinition || method.IsSpecialName {
                continue
            }
            candidates.Add(method)
        }
        if !wantStatic {
            for protectedCandidate in CollectBaseClrMethodCandidates(declaringType, name) {
                if protectedCandidate.IsGenericMethodDefinition ||
                    protectedCandidate.IsSpecialName ||
                    (
                        !ClrMemberVisibility.IsVisible(
                            protectedCandidate,
                            CanAccessInternalsOf(protectedCandidate.DeclaringType)
                        ) &&
                            !IsFamilyAccessibleClrMember(protectedCandidate.DeclaringType, receiver)
                    ) ||
                    MemberLookup.HasSameSignature(candidates, protectedCandidate) {
                    continue
                }
                candidates.Add(protectedCandidate)
            }
        }
        if candidates.Count == 0 {
            return false
        }
        let visible = candidates.ToImmutable()
        var preferredGroups = default(ImmutableArray[BoundExpression])
        if !wantStatic &&
            visible.Any((candidate MethodInfo) -> MemberLookup.IsExplicitInterfaceMethod(declaringType, candidate)) {
            let preferred = ImmutableArray.CreateBuilder[BoundExpression]()
            let ordinary = visible
                .Where((candidate MethodInfo) -> !MemberLookup.IsExplicitInterfaceMethod(declaringType, candidate))
                .ToImmutableArray()
            if !ordinary.IsEmpty {
                preferred.Add(BoundClrMethodGroupExpression(nil, receiver, declaringType, name, ordinary))
            }
            let source = $scope.TryLookupExtensionFunctions(receiver.Type, name)
            if !source.IsDefaultOrEmpty {
                preferred.Add(BoundMethodGroupExpression(nil, receiver, source))
            } else {
                let imported = CollectApplicableExtensionTypeArgumentCandidates(
                    receiver.Type,
                    name,
                    hasDirectInstanceCandidates: true
                )
                if imported.Count > 0 {
                    preferred.Add(BoundClrMethodGroupExpression(nil, receiver, nil, name, imported.ToImmutableArray()))
                }
            }
            preferredGroups = preferred.ToImmutable()
        }
        methodGroup = BoundClrMethodGroupExpression(nil, receiver, declaringType, name, visible, preferredGroups)
        return true
    }

    private func BindIsExpression(syntax IsExpressionSyntax) BoundExpression {
        var expression = BindExpression(syntax.Expression)
        if ReportUnresolvedTargetlessValues(expression) {
            return BoundErrorExpression(syntax)
        }
        if expression.Type is TupleTypeSymbol{HasNilElement: true} unresolvedTuple {
            expression = conversions.BindConversion(
                syntax.Expression.Location,
                expression,
                TupleTypeSymbol.ResolveNilElements(unresolvedTuple)
            )
        }
        let materializedExpressionType = TypeSymbol.MaterializeNeverFunctionReturns(expression.Type)
        if !object.ReferenceEquals(materializedExpressionType, expression.Type) {
            expression = conversions.BindConversion(syntax.Expression.Location, expression, materializedExpressionType)
        }
        if TypeSymbol.ContainsNeverType(expression.Type) {
            Diagnostics.ReportExpressionMustHaveValue(syntax.Expression.Location)
            return BoundErrorExpression(syntax)
        }
        ApplySubExpressionNarrowingEffects(syntax.Expression, expression)
        var pattern = patterns.BindPattern(syntax.Pattern, expression.Type, allowBindings: false, preferTypeNames: true)
        if NativeProtocolOperations.GetProtocol(expression.Type) is {} sourceProtocol {
            let inspector = NativeProtocolPatternInspector(binderCtx.RootScope, sourceProtocol, syntax.Location)
            inspector.VisitPattern(pattern)
            if inspector.HasConcreteTests && (inspector.HasProtocolTests || inspector.HasCaptures) {
                Diagnostics.ReportNativeProtocol(
                    syntax.Location,
                    "mixed capability/capture and concrete compound patterns require an explicit intermediate view"
                )
                return BoundErrorExpression(syntax)
            }
            expression = NativeProtocolOperations.PrepareInput(
                binderCtx.RootScope,
                expression,
                recoverPayload: !inspector.HasProtocolTests && !inspector.HasCaptures
            )
        } else {
            let inspector = NativeProtocolPatternInspector(binderCtx.RootScope, nil, syntax.Location)
            inspector.VisitPattern(pattern)
            if inspector.HasProtocolTests {
                if inspector.HasConcreteTests || inspector.Targets.Count != 1 {
                    Diagnostics.ReportNativeProtocol(
                        syntax.Location,
                        "compound concrete capability probes require an explicit intermediate protocol value"
                    )
                    return BoundErrorExpression(syntax)
                }
                expression = bindNativeProtocolProbe(syntax.Location, expression, inspector.Targets.Single())
                pattern = patterns.BindPattern(
                    syntax.Pattern,
                    expression.Type,
                    allowBindings: false,
                    preferTypeNames: true
                )
            }
        }
        let result = BoundIsExpression(syntax, expression, pattern)
        // ADR-0166: designations are declared by the consumer of the
        // condition (see PatternVariables); here only record the names so a
        // read outside their region reports GS0532, and reject a name bound
        // twice by the same pattern (`{ A: T t, B: U t }`).
        let bindings = PatternVariables.CollectBindings(pattern)
        if !bindings.IsDefaultOrEmpty {
            let seen = HashSet[string](StringComparer.Ordinal)
            for variable in bindings {
                binderCtx.PatternVariableNames.Add(variable.Name)
                if !seen.Add(variable.Name) && variable.DeclaringSyntax is SyntaxNode declaring {
                    Diagnostics.ReportSymbolAlreadyDeclared(declaring.Location, variable.Name)
                }
            }
        }
        return result
    }

    /// ADR-0166: reports every variable in [`added`](paramref) whose name
    /// already occurs in [`existing`](paramref) — the C# CS0128 rule for
    /// a pattern variable that would be definitely assigned twice on the same
    /// path (`a is T t && b is U t`). Duplicates inside a single
    /// operand were reported when that operand was bound.
    private func ReportDuplicatePatternVariables(
        added ImmutableArray[LocalVariableSymbol],
        existing ImmutableArray[LocalVariableSymbol]
    ) {
        if added.IsDefaultOrEmpty || existing.IsDefaultOrEmpty {
            return
        }
        let seen = HashSet[string](StringComparer.Ordinal)
        for variable in existing {
            seen.Add(variable.Name)
        }
        for variable in added {
            if seen.Contains(variable.Name) && variable.DeclaringSyntax is SyntaxNode declaring {
                Diagnostics.ReportSymbolAlreadyDeclared(declaring.Location, variable.Name)
            }
        }
    }

    /// ADR-0166: binds [`bind`](paramref) with [`variables`](paramref)
    /// declared in a fresh child scope — the region in which those pattern
    /// variables are definitely assigned.
    private func BindWithPatternVariables(
        variables ImmutableArray[LocalVariableSymbol],
        bind() -> BoundExpression,
        regionSyntax SyntaxNode? = nil,
        regionOwner SyntaxNode? = nil
    ) BoundExpression -> PatternVariables.BindInScope(binderCtx, variables, bind, regionSyntax, regionOwner)

    private func BindAsExpression(syntax AsExpressionSyntax) BoundExpression {
        var expression = BindExpression(syntax.Expression)
        let materializedExpressionType = TypeSymbol.MaterializeNeverFunctionReturns(expression.Type)
        if !object.ReferenceEquals(materializedExpressionType, expression.Type) {
            expression = conversions.BindConversion(syntax.Expression.Location, expression, materializedExpressionType)
        }
        if TypeSymbol.ContainsNeverType(expression.Type) {
            Diagnostics.ReportExpressionMustHaveValue(syntax.Expression.Location)
            return BoundErrorExpression(syntax)
        }
        let targetType TypeSymbol? = bindTypeClause(syntax.TypeClause)
        if targetType == nil || targetType == TypeSymbol.Error {
            return BoundErrorExpression(nil)
        }
        if expression.Type is TupleTypeSymbol{HasNilElement: true} unresolvedTuple {
            expression = conversions.BindConversion(
                syntax.Expression.Location,
                expression,
                TupleTypeSymbol.ResolveNilElements(unresolvedTuple, targetType)
            )
        }
        // Per C# §11.11.10: the `as` operator requires that the target type be
        // either a reference type or a nullable value type. A non-nullable value
        // type target is illegal because `as` must be able to yield null on failure.
        if !targetType.IsStatedNullable && IsNonNullableValueType(targetType) {
            Diagnostics.ReportAsRequiresReferenceOrNullableType(syntax.Location, targetType.Name)
            return BoundErrorExpression(nil)
        }
        if NativeProtocolOperations.GetProtocol(expression.Type) == nil &&
            NativeProtocolOperations.GetProtocol(targetType) == nil &&
            !CanConvertViaAs(expression.Type, targetType) {
            let toCore = if targetType.TryGetStatedNullableUnderlying(out var targetUnderlying) {
                PeelPlatformType(targetUnderlying)
            } else {
                PeelPlatformType(targetType)
            }
            let explicitHint = if Conversion.Classify(expression.Type, toCore).Exists ||
                Conversion.Classify(expression.Type, targetType).Exists {
                " An explicit conversion exists; use 'cast[$toCore](...)' or '$toCore(...)' instead."
            } else {
                string.Empty
            }
            Diagnostics.ReportCannotConvertViaAs(syntax.Location, expression.Type, targetType, explicitHint)
            return BoundErrorExpression(syntax)
        }
        if NativeProtocolOperations.GetProtocol(expression.Type) is {} sourceProtocol {
            if NativeProtocolOperations.GetProtocol(targetType) is {} targetProtocol {
                NativeProtocolOperations.RequireCoverage(
                    binderCtx.RootScope,
                    sourceProtocol,
                    targetProtocol,
                    syntax.Location
                )
            } else {
                NativeProtocolOperations.RequirePayloadRecovery(
                    binderCtx.RootScope,
                    sourceProtocol,
                    targetType,
                    syntax.Location
                )
            }
            expression = NativeProtocolOperations.PrepareInput(
                binderCtx.RootScope,
                expression,
                recoverPayload: NativeProtocolOperations.GetProtocol(targetType) == nil
            )
        } else if NativeProtocolOperations.GetProtocol(targetType) is {} targetProtocol {
            expression = bindNativeProtocolProbe(syntax.Location, expression, targetProtocol)
        }
        // Issue #3349: `as` is a TESTING conversion — it yields nil when the test
        // fails, which is the entire reason the check above rejects a non-nullable
        // value-type target. Its result type must therefore be nullable too:
        // `x as T` is `T?`, not `T`. Typing it `T` let `let s string = o as string`
        // bind, silently handing a possibly-nil value to a non-nullable local, and
        // it forced `if let`/`guard let` to reject the idiomatic
        // `if let s = x as T` with GS0296 (the RHS looked non-nullable, so the
        // binding had "nothing to strip"). An explicitly nullable target (`as T?`)
        // is already nullable and is left alone rather than double-wrapped.
        let resultType = if targetType.IsStatedNullable {
            targetType
        } else {
            binderCtx.BindSourceNullable(targetType, syntax.AsKeyword.Location, isOperator: true)
        }
        return BoundAsExpression(syntax, expression, resultType)
    }

    private func PeelPlatformType(type TypeSymbol) TypeSymbol -> type.StripTopLevelPlatform()

    private func CanConvertViaAs(fromType TypeSymbol?, targetType TypeSymbol?) bool {
        let substitutions = Dictionary[TypeParameterSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
        return CanConvertViaAsCore(fromType, targetType, substitutions)
    }

    private func CanConvertViaAsCore(
        fromType TypeSymbol?,
        targetType TypeSymbol?,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if fromType == nil || targetType == nil || fromType == TypeSymbol.Error || targetType == TypeSymbol.Error {
            return true
        }
        if fromType == TypeSymbol.Null {
            return true
        }
        let from = PeelPlatformType(fromType)
        let to = PeelPlatformType(targetType)
        let fromCore = if from.TryGetStatedNullableUnderlying(out var fromUnderlying) {
            PeelPlatformType(fromUnderlying)
        } else {
            from
        }
        let toCore = if to.TryGetStatedNullableUnderlying(out var toUnderlying) {
            PeelPlatformType(toUnderlying)
        } else {
            to
        }
        let resolvedFrom = ResolveSubstitutedType(fromCore, substitutions) ?? fromCore
        let resolvedTo = ResolveSubstitutedType(toCore, substitutions) ?? toCore
        if resolvedFrom == TypeSymbol.Error || resolvedTo == TypeSymbol.Error {
            return true
        }
        if resolvedFrom is PointerTypeSymbol || resolvedTo is PointerTypeSymbol {
            return false
        }
        if resolvedFrom is TypeParameterSymbol fromTp {
            return CanTypeParameterConvertViaAs(fromTp, resolvedTo, substitutions)
        }
        if resolvedTo is TypeParameterSymbol toTp {
            return CanTypeParameterConvertViaAs(toTp, resolvedFrom, substitutions)
        }
        if resolvedTo is FunctionPointerTypeSymbol {
            return resolvedFrom is FunctionPointerTypeSymbol ||
                resolvedFrom == TypeSymbol.NInt ||
                resolvedFrom == TypeSymbol.Object ||
                ConversionMetadataHelpers.IsValueTypeBaseType(resolvedFrom)
        }
        if resolvedFrom is FunctionPointerTypeSymbol {
            return CanConvertViaAsCore(TypeSymbol.NInt, targetType, substitutions)
        }
        if Conversion.HasIncompatibleCheckedReferenceContract(resolvedFrom, resolvedTo) {
            return false
        }
        if Conversion.HasErasedCheckedReferenceOverlap(resolvedFrom, resolvedTo) {
            return true
        }
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(resolvedFrom, resolvedTo) ||
            Conversion.HaveIdenticalTypeArgumentContracts(resolvedFrom, resolvedTo) {
            return true
        }
        let hasTypeParameter = TypeSymbol.ContainsTypeParameter(resolvedFrom) ||
            TypeSymbol.ContainsTypeParameter(resolvedTo)
        let fromIsValue = resolvedFrom.IsValueType || resolvedFrom is TupleTypeSymbol
        let toIsValue = resolvedTo.IsValueType || resolvedTo is TupleTypeSymbol
        if fromIsValue && toIsValue {
            return hasTypeParameter && CanOpenValueTypesMatchForAs(resolvedFrom, resolvedTo, substitutions)
        }
        if fromIsValue {
            return HasBoxingConversionForAs(resolvedFrom, resolvedTo, hasTypeParameter, substitutions)
        }
        if toIsValue {
            return HasBoxingConversionForAs(resolvedTo, resolvedFrom, hasTypeParameter, substitutions)
        }
        if HasRuntimeReferenceConversion(resolvedFrom, resolvedTo) ||
            HasRuntimeReferenceConversion(resolvedTo, resolvedFrom) {
            return true
        }
        if HasSymbolicReferenceSupertypeConversion(resolvedFrom, resolvedTo) ||
            HasSymbolicReferenceSupertypeConversion(resolvedTo, resolvedFrom) {
            return true
        }
        return hasTypeParameter && CanOpenReferenceTypesMatchForAs(resolvedFrom, resolvedTo, substitutions)
    }

    private func IsTypeParameterConstrainedToValueType(tp TypeParameterSymbol) bool {
        var current TypeParameterSymbol? = tp
        var visited HashSet[TypeParameterSymbol]? = nil
        while current != nil {
            if current.HasValueTypeConstraint || current.HasUnmanagedConstraint {
                return true
            }
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(current) {
                break
            }
            current = current.TypeParameterBound
        }
        return false
    }

    private func IsTypeParameterConstrainedToReferenceType(tp TypeParameterSymbol) bool {
        return tp.ProvesNonUniversalReferenceConstraint
    }

    private func IsTypeParameterConstrainedToUnmanaged(tp TypeParameterSymbol) bool {
        var current TypeParameterSymbol? = tp
        var visited HashSet[TypeParameterSymbol]? = nil
        while current != nil {
            if current.HasUnmanagedConstraint {
                return true
            }
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(current) {
                break
            }
            current = current.TypeParameterBound
        }
        return false
    }

    private func IsTypeParameterConstrainedToDefaultConstructor(tp TypeParameterSymbol) bool {
        var current TypeParameterSymbol? = tp
        var visited HashSet[TypeParameterSymbol]? = nil
        while current != nil {
            if current.HasDefaultConstructorConstraint ||
                current.HasValueTypeConstraint ||
                current.HasUnmanagedConstraint {
                return true
            }
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(current) {
                break
            }
            current = current.TypeParameterBound
        }
        return false
    }

    private func TryGetTypeParameterEffectiveClassBound(tp TypeParameterSymbol) TypeSymbol? {
        var current TypeParameterSymbol? = tp
        var visited HashSet[TypeParameterSymbol]? = nil
        while current != nil {
            if current.ClassConstraint is {} cls {
                return cls
            }
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(current) {
                break
            }
            current = current.TypeParameterBound
        }
        return nil
    }

    private func EnumerateTypeParameterEffectiveInterfaces(tp TypeParameterSymbol) List[TypeSymbol] {
        let result = List[TypeSymbol]()
        var current TypeParameterSymbol? = tp
        var visited HashSet[TypeParameterSymbol]? = nil
        while current != nil {
            if current.ConstraintInterfaceType is {} iface {
                result.Add(iface)
            }
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(current) {
                break
            }
            current = current.TypeParameterBound
        }
        return result
    }

    private func CanTypeParameterConvertViaAs(
        tp TypeParameterSymbol,
        other TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if other == TypeSymbol.Error || other == TypeSymbol.Object {
            return true
        }
        if other is PointerTypeSymbol {
            return false
        }
        if other is TypeParameterSymbol otherTp {
            if tp == otherTp {
                return true
            }
            let tpIsVal = IsTypeParameterConstrainedToValueType(tp)
            let otherIsVal = IsTypeParameterConstrainedToValueType(otherTp)
            if tpIsVal && otherIsVal {
                return CanSingleTypeParameterSatisfyExactSubstitution(tp, otherTp, substitutions) &&
                    CanSingleTypeParameterSatisfyExactSubstitution(otherTp, tp, substitutions)
            }
            if tpIsVal {
                if TryGetTypeParameterEffectiveClassBound(otherTp) is {} otherClassBound &&
                    otherClassBound != TypeSymbol.Object &&
                    !ConversionMetadataHelpers.IsValueTypeBaseType(otherClassBound) &&
                    !ConversionMetadataHelpers.IsEnumBaseType(otherClassBound) {
                    return false
                }
                return true
            }
            if otherIsVal {
                if TryGetTypeParameterEffectiveClassBound(tp) is {} tpClassBound &&
                    tpClassBound != TypeSymbol.Object &&
                    !ConversionMetadataHelpers.IsValueTypeBaseType(tpClassBound) &&
                    !ConversionMetadataHelpers.IsEnumBaseType(tpClassBound) {
                    return false
                }
                return true
            }
            if TryGetTypeParameterEffectiveClassBound(tp) is {} clsA &&
                TryGetTypeParameterEffectiveClassBound(otherTp) is {} clsB &&
                !CanConvertViaAs(clsA, clsB) {
                return false
            }
            return true
        }
        if IsTypeParameterConstrainedToValueType(tp) {
            if ConversionMetadataHelpers.IsValueTypeBaseType(other) || ConversionMetadataHelpers.IsEnumBaseType(other) {
                return true
            }
            if other.IsValueType || other is TupleTypeSymbol || other is FunctionPointerTypeSymbol {
                if IsTypeParameterConstrainedToUnmanaged(tp) &&
                    !TypeSymbol.ContainsTypeParameter(other) &&
                    !Binder.IsUnmanagedTypeForConstraint(other) {
                    return false
                }
                let trial = CloneTypeParameterSubstitutions(substitutions)
                trial[tp] = other
                for reqIface in EnumerateTypeParameterEffectiveInterfaces(tp) {
                    let hasParam = TypeSymbol.ContainsTypeParameter(other) || TypeSymbol.ContainsTypeParameter(reqIface)
                    if !HasBoxingConversionForAs(other, reqIface, hasParam, trial) {
                        return false
                    }
                }
                return true
            }
            return Conversion.IsInterfaceLikeType(other)
        }
        let trial = CloneTypeParameterSubstitutions(substitutions)
        if other.IsValueType ||
            other is TupleTypeSymbol ||
            (Conversion.IsClassLikeReferenceType(other) && Conversion.IsSealedReferenceType(other)) {
            trial[tp] = other
        }
        if TryGetTypeParameterEffectiveClassBound(tp) is {} classBound &&
            !CanConvertViaAsCore(classBound, other, trial) {
            return false
        }
        for reqIface in EnumerateTypeParameterEffectiveInterfaces(tp) {
            if !CanConvertViaAsCore(reqIface, other, trial) {
                return false
            }
        }
        return true
    }

    private func CanTypeParameterSatisfyExactSubstitution(
        tp TypeParameterSymbol,
        target TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        let linkedParameters = List[TypeParameterSymbol]()
        for kvp in substitutions {
            if ResolveSubstitutedType(kvp.Value, substitutions) == tp {
                linkedParameters.Add(kvp.Key)
            }
        }
        let trial = CloneTypeParameterSubstitutions(substitutions)
        trial[tp] = target
        if !CanSingleTypeParameterSatisfyExactSubstitution(tp, target, trial) {
            return false
        }
        for linked in linkedParameters {
            if !CanSingleTypeParameterSatisfyExactSubstitution(linked, target, trial) {
                return false
            }
        }
        CommitTypeParameterSubstitutions(substitutions, trial)
        return true
    }

    private func CanSingleTypeParameterSatisfyExactSubstitution(
        tp TypeParameterSymbol,
        target TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if target == TypeSymbol.Error {
            return true
        }
        if target is PointerTypeSymbol {
            return false
        }
        if target is TypeParameterSymbol targetTp {
            if tp == targetTp {
                return true
            }
            if (IsTypeParameterConstrainedToValueType(tp) && IsTypeParameterConstrainedToReferenceType(targetTp)) ||
                (IsTypeParameterConstrainedToValueType(targetTp) && IsTypeParameterConstrainedToReferenceType(tp)) {
                return false
            }
            if TryGetTypeParameterEffectiveClassBound(tp) is {} clsA &&
                TryGetTypeParameterEffectiveClassBound(targetTp) is {} clsB &&
                !CanConvertViaAs(clsA, clsB) {
                return false
            }
            return true
        }
        let targetIsNonNullValue = (target.IsValueType || target is TupleTypeSymbol) && !target.IsStatedNullable
        if IsTypeParameterConstrainedToValueType(tp) {
            if !targetIsNonNullValue {
                return false
            }
            if IsTypeParameterConstrainedToUnmanaged(tp) &&
                !TypeSymbol.ContainsTypeParameter(target) &&
                !Binder.IsUnmanagedTypeForConstraint(target) {
                return false
            }
            for reqIface in EnumerateTypeParameterEffectiveInterfaces(tp) {
                let hasParam = TypeSymbol.ContainsTypeParameter(target) || TypeSymbol.ContainsTypeParameter(reqIface)
                if !HasBoxingConversionForAs(target, reqIface, hasParam, substitutions) {
                    return false
                }
            }
            return true
        }
        if IsTypeParameterConstrainedToDefaultConstructor(tp) &&
            !TypeSymbol.ContainsTypeParameter(target) &&
            target != TypeSymbol.Object &&
            !targetIsNonNullValue &&
            !Binder.HasDefaultConstructorForConstraint(target) {
            return false
        }
        if IsTypeParameterConstrainedToReferenceType(tp) {
            if target.IsValueType || target is TupleTypeSymbol || target is FunctionPointerTypeSymbol {
                return false
            }
        }
        if TryGetTypeParameterEffectiveClassBound(tp) is {} classBound {
            if target.IsValueType || target is TupleTypeSymbol || target is FunctionPointerTypeSymbol {
                return false
            }
            let hasParam = TypeSymbol.ContainsTypeParameter(target) || TypeSymbol.ContainsTypeParameter(classBound)
            if hasParam {
                if !CanOpenReferenceConvertDirectionallyForAs(target, classBound, substitutions) {
                    return false
                }
            } else if !Conversion.Classify(target, classBound).IsImplicit {
                return false
            }
        }
        for reqIface in EnumerateTypeParameterEffectiveInterfaces(tp) {
            let hasParam = TypeSymbol.ContainsTypeParameter(target) || TypeSymbol.ContainsTypeParameter(reqIface)
            if targetIsNonNullValue {
                if !HasBoxingConversionForAs(target, reqIface, hasParam, substitutions) {
                    return false
                }
            } else if hasParam {
                if !CanOpenReferenceConvertDirectionallyForAs(target, reqIface, substitutions) {
                    return false
                }
            } else if !Conversion.Classify(target, reqIface).IsImplicit {
                return false
            }
        }
        return true
    }

    private func TypeContainsTypeParameterWithSubstitutions(
        type TypeSymbol?,
        targetTp TypeParameterSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        let resolved = ResolveSubstitutedType(type, substitutions)
        if resolved == nil {
            return false
        }
        if resolved is TypeParameterSymbol tp {
            return tp == targetTp
        }
        if resolved.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return TypeContainsTypeParameterWithSubstitutions(nullableUnderlying, targetTp, substitutions)
        }
        if OneDimensionalElement(resolved) is {} elem {
            return TypeContainsTypeParameterWithSubstitutions(elem, targetTp, substitutions)
        }
        if resolved is RectangularArrayTypeSymbol rect {
            return TypeContainsTypeParameterWithSubstitutions(rect.ElementType, targetTp, substitutions)
        }
        if resolved is TupleTypeSymbol tuple {
            for item in tuple.ElementTypes {
                if TypeContainsTypeParameterWithSubstitutions(item, targetTp, substitutions) {
                    return true
                }
            }
            return false
        }
        if resolved is FunctionTypeSymbol fn {
            for param in fn.ParameterTypes {
                if TypeContainsTypeParameterWithSubstitutions(param, targetTp, substitutions) {
                    return true
                }
            }
            return TypeContainsTypeParameterWithSubstitutions(fn.ReturnType, targetTp, substitutions)
        }
        if resolved is StructSymbol s {
            for arg in Conversion.GetEffectiveStructTypeArguments(s) {
                if TypeContainsTypeParameterWithSubstitutions(arg, targetTp, substitutions) {
                    return true
                }
            }
            return false
        }
        if resolved is InterfaceSymbol iface {
            for arg in iface.TypeArguments {
                if TypeContainsTypeParameterWithSubstitutions(arg, targetTp, substitutions) {
                    return true
                }
            }
            return false
        }
        if resolved is DelegateTypeSymbol del {
            for arg in del.TypeArguments {
                if TypeContainsTypeParameterWithSubstitutions(arg, targetTp, substitutions) {
                    return true
                }
            }
            return false
        }
        for pos in resolved.GetElementPositions() {
            if TypeContainsTypeParameterWithSubstitutions(pos, targetTp, substitutions) {
                return true
            }
        }
        return false
    }

    private func HasRuntimeReferenceConversion(from TypeSymbol, to TypeSymbol) bool {
        if (from is FunctionTypeSymbol || to is FunctionTypeSymbol) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(from, out var fromFn) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(to, out var toFn) {
            if Conversion.ReusesFunctionValueDelegate(from, to) {
                return true
            }
            if IsNaturalFuncOrActionDelegateShape(from) && IsNaturalFuncOrActionDelegateShape(to) {
                return CanNaturalFunctionDelegatesOverlapAtRuntime(fromFn, toFn)
            }
            return false
        }
        return Conversion.HasCheckedReferenceConversion(from, to)
    }

    private func IsNaturalFuncOrActionDelegateShape(type TypeSymbol) bool {
        if type is FunctionTypeSymbol fn {
            return !fn.ParameterTypes.Any((p TypeSymbol) -> p is ByRefTypeSymbol || p is PointerTypeSymbol) &&
                !(fn.ReturnType is ByRefTypeSymbol || fn.ReturnType is PointerTypeSymbol)
        }
        if OpenClrTypeDefinition(type) is {} openClr && openClr.FullName is {} fullName {
            return fullName == "System.Action" ||
                fullName.StartsWith("System.Action`", StringComparison.Ordinal) ||
                fullName.StartsWith("System.Func`", StringComparison.Ordinal)
        }
        return false
    }

    private func CanNaturalFunctionDelegatesOverlapAtRuntime(fromFn FunctionTypeSymbol, toFn FunctionTypeSymbol) bool {
        if fromFn.ParameterTypes.Length != toFn.ParameterTypes.Length {
            return false
        }
        if (fromFn.ReturnType == TypeSymbol.Void) != (toFn.ReturnType == TypeSymbol.Void) {
            return false
        }
        for var i = 0; i < fromFn.ParameterTypes.Length; i++ {
            let pFrom = PeelReferenceNullableAndPlatform(fromFn.ParameterTypes[i])
            let pTo = PeelReferenceNullableAndPlatform(toFn.ParameterTypes[i])
            if pFrom == nil || pTo == nil {
                return false
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(pFrom, pTo) ||
                Conversion.HaveIdenticalTypeArgumentContracts(pFrom, pTo) {
                continue
            }
            if (pFrom.IsValueType || pFrom is TupleTypeSymbol) || (pTo.IsValueType || pTo is TupleTypeSymbol) {
                return false
            }
        }
        if fromFn.ReturnType != TypeSymbol.Void {
            let rFrom = PeelReferenceNullableAndPlatform(fromFn.ReturnType)
            let rTo = PeelReferenceNullableAndPlatform(toFn.ReturnType)
            if rFrom == nil || rTo == nil {
                return false
            }
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(rFrom, rTo) &&
                !Conversion.HaveIdenticalTypeArgumentContracts(rFrom, rTo) {
                if (rFrom.IsValueType || rFrom is TupleTypeSymbol) ||
                    (rTo.IsValueType || rTo is TupleTypeSymbol) ||
                    !CanConvertViaAs(rFrom, rTo) {
                    return false
                }
            }
        }
        return true
    }

    private func HasSymbolicReferenceSupertypeConversion(sub TypeSymbol, sup TypeSymbol) bool {
        if sub is FunctionTypeSymbol || sub is DelegateTypeSymbol {
            if ConversionMetadataHelpers.IsObjectType(sup) || ConversionMetadataHelpers.IsSystemDelegateBaseType(sup) {
                return true
            }
            return MemberLookupHandleQueries.TryGetReflectionType(sup, $scope.References, out var supClr) &&
                ClrTypeUtilities.IsAssignableByName(supClr, typeof(System.MulticastDelegate))
        }
        if sub is SliceTypeSymbol || sub is ArrayTypeSymbol || sub is RectangularArrayTypeSymbol {
            if sup is SliceTypeSymbol || sup is ArrayTypeSymbol || sup is RectangularArrayTypeSymbol {
                return false
            }
            if ConversionMetadataHelpers.IsObjectType(sup) ||
                ConversionMetadataHelpers.IsArrayBaseType(sup) ||
                ConversionMetadataHelpers.IsElementIndependentArrayInterface(sup) {
                return true
            }
            return MemberLookupHandleQueries.TryGetReflectionType(sup, $scope.References, out var supClr) &&
                !supClr.IsArray &&
                !supClr.IsGenericType &&
                ClrTypeUtilities.IsAssignableByName(supClr, typeof(int32).MakeArrayType())
        }
        return false
    }

    private func HasBoxingConversionForAs(
        valueType TypeSymbol,
        referenceType TypeSymbol,
        hasTypeParameter bool,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if referenceType == TypeSymbol.Object || ConversionMetadataHelpers.IsValueTypeBaseType(referenceType) {
            return true
        }
        if ConversionMetadataHelpers.IsEnumBaseType(referenceType) {
            return ConversionMetadataHelpers.IsEnumType(valueType)
        }
        if !Conversion.IsInterfaceLikeType(referenceType) {
            return false
        }
        if Conversion.Classify(valueType, referenceType).IsImplicit {
            return true
        }
        return hasTypeParameter &&
            (
                ValueTypeCanImplementOpenInterface(valueType, referenceType, substitutions) ||
                    (
                        !TypeSymbol.ContainsReferenceNullableAnnotation(valueType) &&
                            !TypeSymbol.ContainsReferenceNullableAnnotation(referenceType) &&
                            Conversion.IsConstructedImportedReferenceTarget(referenceType) &&
                            Conversion.TryProjectTypeArgumentsToSupertype(
                                valueType,
                                referenceType,
                                out _,
                                out var targetArguments,
                                includeAllPositions: true
                            ) &&
                            targetArguments.Any(
                                (argument TypeSymbol) -> argument.StripToBareShape() is TypeParameterSymbol
                            )
                    )
            )
    }

    private func CanOpenValueTypesMatchForAs(
        fromCore TypeSymbol,
        toCore TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if fromCore is TupleTypeSymbol fTuple && toCore is TupleTypeSymbol tTuple {
            return CanTypeArgumentsMatchForAs(fTuple.ElementTypes, tTuple.ElementTypes, varianceMode: 0, substitutions)
        }
        if fromCore is StructSymbol fStruct && toCore is StructSymbol tStruct {
            return (fStruct.Definition ?? fStruct) == (tStruct.Definition ?? tStruct) &&
                CanTypeArgumentsMatchForAs(
                    Conversion.GetEffectiveStructTypeArguments(fStruct),
                    Conversion.GetEffectiveStructTypeArguments(tStruct),
                    varianceMode: 0,
                    substitutions
                )
        }
        let fOpen = OpenClrTypeDefinition(fromCore)
        let tOpen = OpenClrTypeDefinition(toCore)
        return fOpen != nil &&
            tOpen != nil &&
            ClrTypeUtilities.AreSame(fOpen, tOpen) &&
            CanTypeArgumentsMatchForAs(
                fromCore.GetElementPositions(),
                toCore.GetElementPositions(),
                varianceMode: 0,
                substitutions
            )
    }

    private func CloneTypeParameterSubstitutions(source Dictionary[TypeParameterSymbol, TypeSymbol]) Dictionary[
        TypeParameterSymbol,
        TypeSymbol
    ] {
        let copy = Dictionary[TypeParameterSymbol, TypeSymbol](source.Count, ReferenceEqualityComparer.Instance)
        for kvp in source {
            copy[kvp.Key] = kvp.Value
        }
        return copy
    }

    private func CommitTypeParameterSubstitutions(
        target Dictionary[TypeParameterSymbol, TypeSymbol],
        source Dictionary[TypeParameterSymbol, TypeSymbol]
    ) {
        target.Clear()
        for kvp in source {
            target[kvp.Key] = kvp.Value
        }
    }

    private func ValueTypeCanImplementOpenInterface(
        valueType TypeSymbol,
        ifaceType TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if ifaceType is InterfaceSymbol userIface {
            let userIfaceDef = userIface.Definition ?? userIface
            if valueType is InterfaceSymbol srcIface {
                for ancestor in srcIface.SelfAndAllBaseInterfaces() {
                    if (ancestor.Definition ?? ancestor) != userIfaceDef {
                        continue
                    }
                    let trial = CloneTypeParameterSubstitutions(substitutions)
                    if CanSourceTypeArgumentsMatchForAs(
                        ancestor.TypeArguments,
                        userIface.TypeArguments,
                        userIfaceDef.TypeParameters,
                        directional: true,
                        allowVariance: true,
                        trial
                    ) {
                        CommitTypeParameterSubstitutions(substitutions, trial)
                        return true
                    }
                }
                return false
            }
            if valueType is StructSymbol valStruct {
                for holder in valStruct.GetHierarchy() {
                    for implemented in holder.Interfaces {
                        for ancestor in implemented.SelfAndAllBaseInterfaces() {
                            if (ancestor.Definition ?? ancestor) != userIfaceDef {
                                continue
                            }
                            let trial = CloneTypeParameterSubstitutions(substitutions)
                            if CanSourceTypeArgumentsMatchForAs(
                                ancestor.TypeArguments,
                                userIface.TypeArguments,
                                userIfaceDef.TypeParameters,
                                directional: true,
                                allowVariance: true,
                                trial
                            ) {
                                CommitTypeParameterSubstitutions(substitutions, trial)
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }
        let openIface = OpenClrTypeDefinition(ifaceType)
        if openIface == nil {
            return false
        }
        let ifaceArgs = ifaceType.GetElementPositions()
        if valueType is InterfaceSymbol srcUserIface {
            for ancestor in srcUserIface.SelfAndAllBaseInterfaces() {
                for clrIface in ancestor.BaseClrInterfaces {
                    if OpenClrTypeDefinition(clrIface) is {} candidateOpen &&
                        ClrTypeUtilities.AreSame(candidateOpen, openIface) {
                        let trial = CloneTypeParameterSubstitutions(substitutions)
                        if CanClrTypeArgumentsMatchForAs(
                            clrIface.GetElementPositions(),
                            ifaceArgs,
                            openIface,
                            directional: true,
                            allowVariance: true,
                            trial
                        ) {
                            CommitTypeParameterSubstitutions(substitutions, trial)
                            return true
                        }
                    }
                    for projectedArgs in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(
                        clrIface,
                        openIface
                    ) {
                        let trial = CloneTypeParameterSubstitutions(substitutions)
                        if CanClrTypeArgumentsMatchForAs(
                            projectedArgs,
                            ifaceArgs,
                            openIface,
                            directional: true,
                            allowVariance: true,
                            trial
                        ) {
                            CommitTypeParameterSubstitutions(substitutions, trial)
                            return true
                        }
                    }
                }
            }
            return false
        }
        if valueType is StructSymbol srcStruct {
            for holder in srcStruct.GetHierarchy() {
                for clrIface in holder.ImplementedClrInterfaces {
                    if OpenClrTypeDefinition(clrIface) is {} candidateOpen &&
                        ClrTypeUtilities.AreSame(candidateOpen, openIface) {
                        let trial = CloneTypeParameterSubstitutions(substitutions)
                        if CanClrTypeArgumentsMatchForAs(
                            clrIface.GetElementPositions(),
                            ifaceArgs,
                            openIface,
                            directional: true,
                            allowVariance: true,
                            trial
                        ) {
                            CommitTypeParameterSubstitutions(substitutions, trial)
                            return true
                        }
                    }
                    for projectedArgs in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(
                        clrIface,
                        openIface
                    ) {
                        let trial = CloneTypeParameterSubstitutions(substitutions)
                        if CanClrTypeArgumentsMatchForAs(
                            projectedArgs,
                            ifaceArgs,
                            openIface,
                            directional: true,
                            allowVariance: true,
                            trial
                        ) {
                            CommitTypeParameterSubstitutions(substitutions, trial)
                            return true
                        }
                    }
                }
                if holder.ImportedBaseType is {} importedBase {
                    for projectedArgs in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(
                        importedBase,
                        openIface
                    ) {
                        let trial = CloneTypeParameterSubstitutions(substitutions)
                        if CanClrTypeArgumentsMatchForAs(
                            projectedArgs,
                            ifaceArgs,
                            openIface,
                            directional: true,
                            allowVariance: true,
                            trial
                        ) {
                            CommitTypeParameterSubstitutions(substitutions, trial)
                            return true
                        }
                    }
                    if CallBindingHandleQueries.ImplementsNonGenericReflectionInterface(
                        importedBase,
                        openIface,
                        $scope.References
                    ) {
                        return true
                    }
                }
            }
            return false
        }
        for projectedArgs in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(valueType, openIface) {
            let trial = CloneTypeParameterSubstitutions(substitutions)
            if CanClrTypeArgumentsMatchForAs(
                projectedArgs,
                ifaceArgs,
                openIface,
                directional: true,
                allowVariance: true,
                trial
            ) {
                CommitTypeParameterSubstitutions(substitutions, trial)
                return true
            }
        }
        return CallBindingHandleQueries.ImplementsNonGenericReflectionInterface(valueType, openIface, $scope.References)
    }

    private func CanOpenReferenceTypesMatchForAs(
        fromCore TypeSymbol,
        toCore TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if OneDimensionalElement(fromCore) is {} fElem && OneDimensionalElement(toCore) is {} tElem {
            return CanSingleTypePositionMatchForAs(fElem, tElem, varianceMode: 3, substitutions)
        }
        if fromCore is RectangularArrayTypeSymbol fRect && toCore is RectangularArrayTypeSymbol tRect {
            return fRect.Rank == tRect.Rank &&
                CanSingleTypePositionMatchForAs(fRect.ElementType, tRect.ElementType, varianceMode: 3, substitutions)
        }
        if fromCore is FunctionTypeSymbol fFn && toCore is FunctionTypeSymbol tFn {
            return fFn.ParameterTypes.Length == tFn.ParameterTypes.Length &&
                (fFn.ReturnType == TypeSymbol.Void) == (tFn.ReturnType == TypeSymbol.Void) &&
                CanTypeArgumentsMatchForAs(fFn.ParameterTypes, tFn.ParameterTypes, varianceMode: 3, substitutions) &&
                CanSingleTypePositionMatchForAs(fFn.ReturnType, tFn.ReturnType, varianceMode: 3, substitutions)
        }
        if fromCore is DelegateTypeSymbol fDel && toCore is DelegateTypeSymbol tDel {
            let delDef = fDel.Definition ?? fDel
            return delDef == (tDel.Definition ?? tDel) &&
                CanSourceTypeArgumentsMatchForAs(
                    fDel.TypeArguments,
                    tDel.TypeArguments,
                    delDef.TypeParameters,
                    directional: false,
                    allowVariance: true,
                    substitutions
                )
        }
        if Conversion.IsInterfaceLikeType(fromCore) {
            if Conversion.IsClassLikeReferenceType(toCore) && !Conversion.IsSealedReferenceType(toCore) {
                return true
            }
            return ValueTypeCanImplementOpenInterface(toCore, fromCore, substitutions) ||
                ArrayImplementsOpenInterface(toCore, fromCore, substitutions)
        }
        if Conversion.IsInterfaceLikeType(toCore) {
            if Conversion.IsClassLikeReferenceType(fromCore) && !Conversion.IsSealedReferenceType(fromCore) {
                return true
            }
            return ValueTypeCanImplementOpenInterface(fromCore, toCore, substitutions) ||
                ArrayImplementsOpenInterface(fromCore, toCore, substitutions)
        }
        if fromCore is StructSymbol fClass && toCore is StructSymbol tClass {
            return StructHierarchyMatchesForAs(fClass, tClass, substitutions) ||
                StructHierarchyMatchesForAs(tClass, fClass, substitutions)
        }
        let fOpen = OpenClrTypeDefinition(fromCore)
        let tOpen = OpenClrTypeDefinition(toCore)
        if fOpen != nil && tOpen != nil {
            if ClrTypeUtilities.AreSame(fOpen, tOpen) {
                let allowVar = fOpen.IsInterface || ClrTypeUtilities.IsDelegateType(fOpen)
                return CanClrTypeArgumentsMatchForAs(
                    fromCore.GetElementPositions(),
                    toCore.GetElementPositions(),
                    fOpen,
                    directional: false,
                    allowVariance: allowVar,
                    substitutions
                )
            }
            for projected in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(fromCore, tOpen) {
                let trial = CloneTypeParameterSubstitutions(substitutions)
                if CanClrTypeArgumentsMatchForAs(
                    projected,
                    toCore.GetElementPositions(),
                    tOpen,
                    directional: true,
                    allowVariance: tOpen.IsInterface,
                    trial
                ) {
                    CommitTypeParameterSubstitutions(substitutions, trial)
                    return true
                }
            }
            for projected in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(toCore, fOpen) {
                let trial = CloneTypeParameterSubstitutions(substitutions)
                if CanClrTypeArgumentsMatchForAs(
                    projected,
                    fromCore.GetElementPositions(),
                    fOpen,
                    directional: true,
                    allowVariance: fOpen.IsInterface,
                    trial
                ) {
                    CommitTypeParameterSubstitutions(substitutions, trial)
                    return true
                }
            }
            if !tOpen.IsGenericType && ClrHierarchyContainsOpenDefinition(fOpen, tOpen) {
                return true
            }
            if !fOpen.IsGenericType && ClrHierarchyContainsOpenDefinition(tOpen, fOpen) {
                return true
            }
            return false
        }
        if fromCore is StructSymbol sFrom && tOpen != nil {
            for holder in sFrom.GetHierarchy() {
                if holder.ImportedBaseType is {} sFromBase &&
                    CanOpenReferenceTypesMatchForAs(sFromBase, toCore, substitutions) {
                    return true
                }
            }
        }
        if toCore is StructSymbol sTo && fOpen != nil {
            for holder in sTo.GetHierarchy() {
                if holder.ImportedBaseType is {} sToBase &&
                    CanOpenReferenceTypesMatchForAs(fromCore, sToBase, substitutions) {
                    return true
                }
            }
        }
        return false
    }

    private func CanOpenTypesUnifyExactlyForAs(
        fromCore TypeSymbol,
        toCore TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if OneDimensionalElement(fromCore) is {} fElem && OneDimensionalElement(toCore) is {} tElem {
            return CanSingleTypePositionMatchForAs(fElem, tElem, varianceMode: 0, substitutions)
        }
        if fromCore is RectangularArrayTypeSymbol fRect && toCore is RectangularArrayTypeSymbol tRect {
            return fRect.Rank == tRect.Rank &&
                CanSingleTypePositionMatchForAs(fRect.ElementType, tRect.ElementType, varianceMode: 0, substitutions)
        }
        if fromCore is FunctionTypeSymbol fFn && toCore is FunctionTypeSymbol tFn {
            return fFn.ParameterTypes.Length == tFn.ParameterTypes.Length &&
                (fFn.ReturnType == TypeSymbol.Void) == (tFn.ReturnType == TypeSymbol.Void) &&
                CanTypeArgumentsMatchForAs(fFn.ParameterTypes, tFn.ParameterTypes, varianceMode: 0, substitutions) &&
                CanSingleTypePositionMatchForAs(fFn.ReturnType, tFn.ReturnType, varianceMode: 0, substitutions)
        }
        if fromCore is DelegateTypeSymbol fDel && toCore is DelegateTypeSymbol tDel {
            return (fDel.Definition ?? fDel) == (tDel.Definition ?? tDel) &&
                CanTypeArgumentsMatchForAs(fDel.TypeArguments, tDel.TypeArguments, varianceMode: 0, substitutions)
        }
        if fromCore is InterfaceSymbol fIface && toCore is InterfaceSymbol tIface {
            return (fIface.Definition ?? fIface) == (tIface.Definition ?? tIface) &&
                CanTypeArgumentsMatchForAs(fIface.TypeArguments, tIface.TypeArguments, varianceMode: 0, substitutions)
        }
        if fromCore is StructSymbol fClass && toCore is StructSymbol tClass {
            return (fClass.Definition ?? fClass) == (tClass.Definition ?? tClass) &&
                CanTypeArgumentsMatchForAs(
                    Conversion.GetEffectiveStructTypeArguments(fClass),
                    Conversion.GetEffectiveStructTypeArguments(tClass),
                    varianceMode: 0,
                    substitutions
                )
        }
        let fOpen = OpenClrTypeDefinition(fromCore)
        let tOpen = OpenClrTypeDefinition(toCore)
        return fOpen != nil &&
            tOpen != nil &&
            ClrTypeUtilities.AreSame(fOpen, tOpen) &&
            CanTypeArgumentsMatchForAs(
                fromCore.GetElementPositions(),
                toCore.GetElementPositions(),
                varianceMode: 0,
                substitutions
            )
    }

    private func CanOpenReferenceConvertDirectionallyForAs(
        source TypeSymbol,
        target TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if target == TypeSymbol.Object || HasSymbolicReferenceSupertypeConversion(source, target) {
            return true
        }
        if OneDimensionalElement(source) is {} sElem && OneDimensionalElement(target) is {} tElem {
            return CanSingleTypePositionMatchForAs(sElem, tElem, varianceMode: 1, substitutions)
        }
        if source is RectangularArrayTypeSymbol sRect && target is RectangularArrayTypeSymbol tRect {
            return sRect.Rank == tRect.Rank &&
                CanSingleTypePositionMatchForAs(sRect.ElementType, tRect.ElementType, varianceMode: 1, substitutions)
        }
        if source is FunctionTypeSymbol sFn && target is FunctionTypeSymbol tFn {
            return sFn.ParameterTypes.Length == tFn.ParameterTypes.Length &&
                (sFn.ReturnType == TypeSymbol.Void) == (tFn.ReturnType == TypeSymbol.Void) &&
                CanTypeArgumentsMatchForAs(sFn.ParameterTypes, tFn.ParameterTypes, varianceMode: 2, substitutions) &&
                CanSingleTypePositionMatchForAs(sFn.ReturnType, tFn.ReturnType, varianceMode: 1, substitutions)
        }
        if source is DelegateTypeSymbol sDel && target is DelegateTypeSymbol tDel {
            let delDef = sDel.Definition ?? sDel
            return delDef == (tDel.Definition ?? tDel) &&
                CanSourceTypeArgumentsMatchForAs(
                    sDel.TypeArguments,
                    tDel.TypeArguments,
                    delDef.TypeParameters,
                    directional: true,
                    allowVariance: true,
                    substitutions
                )
        }
        if Conversion.IsInterfaceLikeType(target) {
            return ValueTypeCanImplementOpenInterface(source, target, substitutions) ||
                ArrayImplementsOpenInterface(source, target, substitutions)
        }
        if Conversion.IsInterfaceLikeType(source) {
            return false
        }
        if source is StructSymbol sClass && target is StructSymbol tClass {
            return StructHierarchyMatchesForAs(sClass, tClass, substitutions)
        }
        let sOpen = OpenClrTypeDefinition(source)
        let tOpen = OpenClrTypeDefinition(target)
        if sOpen != nil && tOpen != nil {
            if ClrTypeUtilities.AreSame(sOpen, tOpen) {
                let allowVar = sOpen.IsInterface || ClrTypeUtilities.IsDelegateType(sOpen)
                return CanClrTypeArgumentsMatchForAs(
                    source.GetElementPositions(),
                    target.GetElementPositions(),
                    sOpen,
                    directional: true,
                    allowVariance: allowVar,
                    substitutions
                )
            }
            for projected in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(source, tOpen) {
                let trial = CloneTypeParameterSubstitutions(substitutions)
                if CanClrTypeArgumentsMatchForAs(
                    projected,
                    target.GetElementPositions(),
                    tOpen,
                    directional: true,
                    allowVariance: tOpen.IsInterface,
                    trial
                ) {
                    CommitTypeParameterSubstitutions(substitutions, trial)
                    return true
                }
            }
            if !tOpen.IsGenericType && ClrHierarchyContainsOpenDefinition(sOpen, tOpen) {
                return true
            }
            return false
        }
        if source is StructSymbol sFrom && tOpen != nil {
            for holder in sFrom.GetHierarchy() {
                if holder.ImportedBaseType is {} sFromBase &&
                    CanOpenReferenceConvertDirectionallyForAs(sFromBase, target, substitutions) {
                    return true
                }
            }
        }
        return false
    }

    private func OneDimensionalElement(type TypeSymbol) TypeSymbol? {
        if type is SliceTypeSymbol slice {
            return slice.ElementType
        }
        if type is ArrayTypeSymbol arr {
            return arr.ElementType
        }
        return nil
    }

    private func ArrayImplementsOpenInterface(
        candidate TypeSymbol,
        ifaceType TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if OneDimensionalElement(candidate) is {} elem {
            let openIface = OpenClrTypeDefinition(ifaceType)
            if openIface == nil {
                return false
            }
            if !openIface.IsGenericType {
                return ClrTypeUtilities.IsAssignableByName(openIface, typeof(int32).MakeArrayType())
            }
            for clrIface in typeof(int32).MakeArrayType().GetInterfaces() {
                if clrIface.IsGenericType && ClrTypeUtilities.AreSame(clrIface.GetGenericTypeDefinition(), openIface) {
                    let trial = CloneTypeParameterSubstitutions(substitutions)
                    if CanClrTypeArgumentsMatchForAs(
                        ImmutableArray.Create(elem),
                        ifaceType.GetElementPositions(),
                        openIface,
                        directional: true,
                        allowVariance: true,
                        trial
                    ) {
                        CommitTypeParameterSubstitutions(substitutions, trial)
                        return true
                    }
                }
            }
            return false
        }
        if candidate is RectangularArrayTypeSymbol {
            let openIface = OpenClrTypeDefinition(ifaceType)
            return openIface != nil &&
                !openIface.IsGenericType &&
                ClrTypeUtilities.IsAssignableByName(openIface, typeof(int32).MakeArrayType())
        }
        return false
    }

    private func StructHierarchyMatchesForAs(
        current StructSymbol,
        target StructSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        let targetDef = target.Definition ?? target
        for ancestor in current.GetHierarchy() {
            if (ancestor.Definition ?? ancestor) != targetDef {
                continue
            }
            let trial = CloneTypeParameterSubstitutions(substitutions)
            if CanTypeArgumentsMatchForAs(
                Conversion.GetEffectiveStructTypeArguments(ancestor),
                Conversion.GetEffectiveStructTypeArguments(target),
                varianceMode: 0,
                trial
            ) {
                CommitTypeParameterSubstitutions(substitutions, trial)
                return true
            }
        }
        return false
    }

    private func CanSourceTypeArgumentsMatchForAs(
        leftArgs ImmutableArray[TypeSymbol],
        rightArgs ImmutableArray[TypeSymbol],
        typeParameters ImmutableArray[TypeParameterSymbol],
        directional bool,
        allowVariance bool,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if leftArgs.IsDefault || rightArgs.IsDefault {
            return true
        }
        if leftArgs.Length != rightArgs.Length {
            return false
        }
        for var i = 0; i < leftArgs.Length; i++ {
            var mode = 0
            if allowVariance && !typeParameters.IsDefault && i < typeParameters.Length {
                let variance = typeParameters[i].Variance
                if variance == TypeParameterVariance.Out {
                    mode = if directional { 1 } else { 3 }
                } else if variance == TypeParameterVariance.In {
                    mode = if directional { 2 } else { 3 }
                }
            }
            if !CanSingleTypePositionMatchForAs(leftArgs[i], rightArgs[i], mode, substitutions) {
                return false
            }
        }
        return true
    }

    private func CanClrTypeArgumentsMatchForAs(
        leftArgs ImmutableArray[TypeSymbol],
        rightArgs ImmutableArray[TypeSymbol],
        openClr Type?,
        directional bool,
        allowVariance bool,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if !allowVariance || openClr == nil || !openClr.IsGenericType {
            return CanTypeArgumentsMatchForAs(leftArgs, rightArgs, varianceMode: 0, substitutions)
        }
        if leftArgs.IsDefault || rightArgs.IsDefault {
            return true
        }
        if leftArgs.Length != rightArgs.Length {
            return false
        }
        let genericParams = openClr.GetGenericArguments()
        for var i = 0; i < leftArgs.Length; i++ {
            var mode = 0
            if i < genericParams.Length {
                let variance = genericParams[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                if variance == GenericParameterAttributes.Covariant {
                    mode = if directional { 1 } else { 3 }
                } else if variance == GenericParameterAttributes.Contravariant {
                    mode = if directional { 2 } else { 3 }
                }
            }
            if !CanSingleTypePositionMatchForAs(leftArgs[i], rightArgs[i], mode, substitutions) {
                return false
            }
        }
        return true
    }

    private func CanTypeArgumentsMatchForAs(
        leftArgs ImmutableArray[TypeSymbol],
        rightArgs ImmutableArray[TypeSymbol],
        varianceMode int32,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if leftArgs.IsDefault || rightArgs.IsDefault {
            return true
        }
        if leftArgs.Length != rightArgs.Length {
            return false
        }
        for var i = 0; i < leftArgs.Length; i++ {
            if !CanSingleTypePositionMatchForAs(leftArgs[i], rightArgs[i], varianceMode, substitutions) {
                return false
            }
        }
        return true
    }

    private func PeelReferenceNullableAndPlatform(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current != nil {
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
            } else if current.TryGetReferenceNullableUnderlying(out var refNullableUnderlying) &&
                !(refNullableUnderlying is TypeParameterSymbol tp && IsTypeParameterConstrainedToValueType(tp)) {
                current = refNullableUnderlying
            } else {
                return current
            }
        }
        return nil
    }

    private func ResolveSubstitutedType(
        type TypeSymbol?,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) TypeSymbol? {
        var current = PeelReferenceNullableAndPlatform(type)
        var visited HashSet[TypeParameterSymbol]? = nil
        while current is TypeParameterSymbol tp && substitutions.TryGetValue(tp, out var next) {
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(tp) {
                break
            }
            current = PeelReferenceNullableAndPlatform(next)
        }
        return current
    }

    private func CanSingleTypePositionMatchForAs(
        left TypeSymbol?,
        right TypeSymbol?,
        varianceMode int32,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        let a = ResolveSubstitutedType(left, substitutions)
        let b = ResolveSubstitutedType(right, substitutions)
        if a == nil || b == nil || a == TypeSymbol.Error || b == TypeSymbol.Error {
            return true
        }
        if a is TypeParameterSymbol tpA && b is TypeParameterSymbol tpB {
            if tpA == tpB {
                return true
            }
            if varianceMode == 0 ||
                IsTypeParameterConstrainedToValueType(tpA) ||
                IsTypeParameterConstrainedToValueType(tpB) {
                return CanTypeParameterSatisfyExactSubstitution(tpA, tpB, substitutions)
            }
            return CanTypeParameterConvertViaAs(tpA, tpB, substitutions)
        }
        if a is TypeParameterSymbol paramA {
            if varianceMode == 0 ||
                IsTypeParameterConstrainedToValueType(paramA) ||
                b.IsValueType ||
                b is TupleTypeSymbol ||
                b is FunctionPointerTypeSymbol ||
                b.IsStatedNullable {
                if TypeContainsTypeParameterWithSubstitutions(b, paramA, substitutions) ||
                    !CanTypeParameterSatisfyExactSubstitution(paramA, b, substitutions) {
                    return false
                }
                return true
            }
            return CanTypeParameterConvertViaAs(paramA, b, substitutions)
        }
        if b is TypeParameterSymbol paramB {
            if varianceMode == 0 ||
                IsTypeParameterConstrainedToValueType(paramB) ||
                a.IsValueType ||
                a is TupleTypeSymbol ||
                a is FunctionPointerTypeSymbol ||
                a.IsStatedNullable {
                if TypeContainsTypeParameterWithSubstitutions(a, paramB, substitutions) ||
                    !CanTypeParameterSatisfyExactSubstitution(paramB, a, substitutions) {
                    return false
                }
                return true
            }
            return CanTypeParameterConvertViaAs(paramB, a, substitutions)
        }
        let aIsNullable = a.TryGetStatedNullableUnderlying(out var aNullUnderlying)
        let bIsNullable = b.TryGetStatedNullableUnderlying(out var bNullUnderlying)
        if aIsNullable && bIsNullable {
            return CanSingleTypePositionMatchForAs(aNullUnderlying, bNullUnderlying, varianceMode: 0, substitutions)
        }
        if aIsNullable || bIsNullable {
            return false
        }
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a, b) ||
            Conversion.HaveIdenticalTypeArgumentContracts(a, b) {
            return true
        }
        let aIsValue = a.IsValueType || a is TupleTypeSymbol
        let bIsValue = b.IsValueType || b is TupleTypeSymbol
        let hasTypeParameter = TypeSymbol.ContainsTypeParameter(a) || TypeSymbol.ContainsTypeParameter(b)
        if !hasTypeParameter {
            if varianceMode == 0 || aIsValue || bIsValue {
                return false
            }
            if varianceMode == 1 {
                return Conversion.Classify(a, b).IsImplicit
            }
            if varianceMode == 2 {
                return Conversion.Classify(b, a).IsImplicit
            }
            return CanConvertViaAs(a, b)
        }
        if aIsValue || bIsValue {
            return aIsValue && bIsValue && CanOpenValueTypesMatchForAs(a, b, substitutions)
        }
        if varianceMode == 0 {
            return CanOpenTypesUnifyExactlyForAs(a, b, substitutions)
        }
        if varianceMode == 1 {
            return CanOpenReferenceConvertDirectionallyForAs(a, b, substitutions)
        }
        if varianceMode == 2 {
            return CanOpenReferenceConvertDirectionallyForAs(b, a, substitutions)
        }
        return CanOpenReferenceTypesMatchForAs(a, b, substitutions)
    }

    private func ClrHierarchyContainsOpenDefinition(startClr Type?, targetOpen Type) bool {
        var cursor = startClr
        while cursor != nil {
            let candidateOpen = if cursor.IsGenericType { cursor.GetGenericTypeDefinition() } else { cursor }
            if ClrTypeUtilities.AreSame(candidateOpen, targetOpen) {
                return true
            }
            cursor = cursor.BaseType
        }
        return false
    }

    private func OpenClrTypeDefinition(type TypeSymbol) Type? {
        if type is ImportedTypeSymbol imp && imp.OpenDefinition is {} openDef {
            return openDef
        }
        if type is SequenceTypeSymbol {
            return typeof(IEnumerable[_])
        }
        if type is AsyncSequenceTypeSymbol {
            return typeof(System.Collections.Generic.IAsyncEnumerable[_])
        }
        if type is MapTypeSymbol {
            return typeof(Dictionary[_, _])
        }
        if MemberLookupHandleQueries.TryGetReflectionType(
            type,
            $scope.References,
            out var clr,
            allowSymbolicErasure: true
        ) {
            return if clr.IsGenericType { clr.GetGenericTypeDefinition() } else { clr }
        }
        return nil
    }

    shared {
        internal func GetTargetTupleType(type TypeSymbol?) TupleTypeSymbol? ->
        type?.UnwrapAnyNullabilityAndAnnotation() as TupleTypeSymbol

        /// Issue #1547: builds a smart-cast-narrowed read from a bare (declared-type)
        /// read and its narrowed static type.
        ///
        /// For a nullable <em>value</em> type (e.g. `int32?` =
        /// `System.Nullable<int32>`) narrowed to its underlying type, the
        /// storage slot/field holds a `Nullable<T>` while the narrowed
        /// static type is the bare `T`. A plain narrowed load would leave a
        /// `Nullable<T>` on the stack where `T` is expected, which
        /// fails ilverify. Instead we wrap the bare read in a synthesized `!!`
        /// ((cref:BoundUnaryOperatorKind.NullAssertion)), reusing the proven
        /// value-type unwrap emit path (spill → `Nullable<T>::get_Value`).
        /// The nil-guard already proved the value non-nil, so the assertion can never
        /// throw at runtime.
        ///
        /// For a nullable <em>reference</em> type the narrowed type and its storage
        /// share the CLR representation, so narrowing is a metadata no-op and the
        /// bare narrowed read is produced unchanged (wrapping in `!!` would add a
        /// pointless runtime null-check).
        /// @param bareRead A read of the declared (un-narrowed) type.
        /// @param declaredType The variable/member's declared type.
        /// @param narrowedType The narrowed static type, or `null`.
        /// @param makeNarrowedNode Factory building the narrowed read node for
        /// the reference-nullable (metadata no-op) case.
        /// @returns The narrowed read (possibly a value-type unwrap).
        /// @remarks Issue #4943: this is the single place that builds a
        /// narrowed read. Call binding (`OverloadResolver.BuildCalleeLoad`)
        /// uses it too, because a narrowed `(unmanaged[CC] () -> R)?` callee
        /// is a value-type `Nullable<nint>` whose storage must be unwrapped
        /// before `calli`; the emitter rejects a narrowed node that skips it.
        internal func BuildNarrowedRead(
            bareRead BoundExpression,
            declaredType TypeSymbol,
            narrowedType TypeSymbol?,
            makeNarrowedNode(TypeSymbol) -> BoundExpression
        ) BoundExpression {
            if narrowedType == nil ||
                (
                    narrowedType == declaredType &&
                        !(declaredType is TypeParameterSymbol tp && !Binder.SatisfiesNotNullConstraint(tp))
                ) {
                return bareRead
            }
            // A value-type `Nullable<T>` narrowed to its (value-type) underlying `T`
            // needs the storage `Nullable<T>` unwrapped on load. Reference-type
            // nullables narrow to a reference underlying and share the CLR shape, so
            // they fall through to the bare narrowed read.
            //
            // Issue #1572: a user-declared value-type underlying (value-kind struct
            // or enum) diverges from its `Nullable<T>` storage exactly like a
            // primitive value-type nullable, but has a null ClrType so
            // `IsValueTypeNullable` misses it — include the symbol-aware predicate so
            // the narrowed read is wrapped in the `!!` unwrap.
            if declaredType.IsValueTypeNullable && !narrowedType.IsStatedNullable {
                // Bind's first arm unconditionally returns non-null for
                // BangBangToken (BoundUnaryOperator.cs), regardless of operandType.
                let op = BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, declaredType)!!
                let read = BoundUnaryExpression(nil, op, bareRead){IsNarrowingUnwrap = true}
                read.AnchorSyntax(bareRead.Syntax)
                return read
            }
            let read = makeNarrowedNode(narrowedType)
            read.AnchorSyntax(bareRead.Syntax)
            return read
        }

        internal func IsProvenNonNullTypeParameterExpression(receiver BoundExpression?) bool {
            var current = receiver
            while current is BoundConversionExpression conv && StatementBinder.IsFlowTransparentConversion(conv) {
                current = conv.Expression
            }
            if current == nil {
                return false
            }
            return switch current {
                case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}}: true
                case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.NullCoalesce:
                binary.Right.Type == TypeSymbol.Never || IsProvenNonNullTypeParameterExpression(binary.Right)
                case varExpr is BoundVariableExpression: varExpr.NarrowedType != nil ||
                    varExpr.Variable.HasDefinitelyNonNullValue ||
                    (
                        varExpr.Variable is LocalVariableSymbol local &&
                            local.Name.StartsWith("$$ncap_", StringComparison.Ordinal)
                    )
                case fieldAccess is BoundFieldAccessExpression: fieldAccess.NarrowedType != nil
                case propAccess is BoundPropertyAccessExpression: propAccess.NarrowedType != nil
                case clrAccess is BoundClrPropertyAccessExpression: clrAccess.NarrowedType != nil
                case _ is BoundConstructorCallExpression or
                    BoundClrConstructorCallExpression or
                    BoundTypeParameterConstructionExpression: true
                default: false
            }
        }

        /// Issue #3705 (family 3): whether a structural function type has exactly
        /// the signature of [`delegateType`](paramref).
        ///
        /// Every operand here can come from the compilation's
        /// (cref:System.Reflection.MetadataLoadContext) — both callers pass
        /// an `EventInfo.EventHandlerType`, which is always imported metadata
        /// — so all three questions must be asked across load contexts:
        /// `typeof(Delegate).IsAssignableFrom` answers `false`
        /// for an MLC delegate ((cref:ClrTypeUtilities.IsDelegateType) is
        /// the by-name walk that does not), the constructed `Invoke` may be
        /// unreachable (#3697 — (cref:ClrLoadContext.TryGetDelegateSignature)
        /// carries the open-definition fallback), and a raw `!=` on
        /// (cref:Type) is reference identity, never true across contexts
        /// (#835 — (cref:ClrTypeUtilities.IsSameAs) compares structurally).
        /// @param fn The structural function type.
        /// @param delegateType The candidate delegate type, typically imported.
        /// @returns `true` when the signatures match exactly.
        private func IsSignatureCompatibleWithDelegate(fn FunctionTypeSymbol, delegateType Type) bool {
            if !ClrTypeUtilities.IsDelegateType(delegateType) {
                return false
            }
            if !ClrLoadContext.TryGetDelegateSignature(delegateType, out var parms, out var invokeReturn) {
                return false
            }
            if parms.Length != fn.ParameterTypes.Length {
                return false
            }
            for var i = 0; i < parms.Length; i++ {
                if !CallBindingHandleQueries.SymbolMatchesDelegateReflectionSlot(fn.ParameterTypes[i], parms[i]) {
                    return false
                }
            }
            return CallBindingHandleQueries.SymbolMatchesDelegateReflectionSlot(fn.ReturnType, invokeReturn)
        }

        /// ADR-0039: Determines whether an expression is an lvalue (can have its address taken).
        internal func IsLvalue(expression BoundExpression) bool {
            if expression is BoundBlockExpression block {
                return IsLvalue(block.Expression)
            }
            if expression is BoundConditionalExpression conditional {
                return IsLvalue(conditional.WhenTrue) &&
                    IsLvalue(conditional.WhenFalse) &&
                    TryGetAddressedStorageType(conditional, out _)
            }
            return switch expression {
                case tuple is BoundTupleElementAccessExpression: IsLvalue(tuple.Receiver)
                case field is BoundFieldAccessExpression: IsAddressableFieldReceiver(field.Receiver)
                case BoundClrPropertyAccessExpression{Member: FieldInfo field} access: !field.IsLiteral &&
                    IsAddressableFieldReceiver(access.Receiver)
                case index is BoundIndexExpression: index.IsArrayBackedElementAccess
                case _ is BoundVariableExpression or _ is BoundDereferenceExpression: true
                case _ when RefCapabilities.IsNativeRefReturningCall(expression): true
                default: false
            }
        }

        private func IsAddressableFieldReceiver(receiver BoundExpression?) bool -> receiver == nil ||
            Binder.IsReferenceTypeForConstraint(receiver.Type) ||
            IsLvalue(receiver)

        private func ConditionalStorageTypesMatch(
            left TypeSymbol?,
            right TypeSymbol?,
            requireExactNullability bool = false
        ) bool {
            if object.ReferenceEquals(left, right) {
                return true
            }
            if left == nil || right == nil {
                return false
            }
            if !ByRefStorageMatching.AreSameStorageType(
                left,
                right,
                out var storageNullable,
                out var parameterNullable,
                out var nestedMismatch
            ) {
                return false
            }
            return !requireExactNullability ||
                (
                    left.ReferenceNullability == right.ReferenceNullability &&
                        !storageNullable &&
                        !parameterNullable &&
                        !nestedMismatch &&
                        !HasNestedReferenceNullabilityDifference(left, right)
                )
        }

        private func HasNestedReferenceNullabilityDifference(left TypeSymbol, right TypeSymbol) bool {
            let leftPositions = left.GetElementPositions()
            let rightPositions = right.GetElementPositions()
            if leftPositions.Length != rightPositions.Length {
                return false
            }
            for var i = 0; i < leftPositions.Length; i++ {
                let leftPos = leftPositions[i]
                let rightPos = rightPositions[i]
                if leftPos.ReferenceNullability != rightPos.ReferenceNullability ||
                    HasNestedReferenceNullabilityDifference(leftPos, rightPos) {
                    return true
                }
            }
            return false
        }

        private func MergeConditionalStorageType(left TypeSymbol?, right TypeSymbol?) TypeSymbol? {
            if left == nil {
                return right
            }
            if right == nil {
                return left
            }
            if left.ReferenceNullability == ReferenceNullabilityKind.Nullable {
                return left
            }
            if right.ReferenceNullability == ReferenceNullabilityKind.Nullable {
                return right
            }
            if left.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return left
            }
            if right.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return right
            }
            if left.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return left
            }
            if right.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return right
            }
            return left
        }

        internal func CollectConditionalAddressLeafStorageTypes(
            expression BoundExpression,
            sink List[(ReadStorage TypeSymbol, WriteStorage TypeSymbol)],
            binderCtx BinderContext? = nil
        ) {
            var current = expression
            while current is BoundBlockExpression block {
                current = block.Expression
            }
            if current is BoundConditionalAddressExpression condAddr {
                CollectConditionalAddressLeafStorageTypes(condAddr.WhenTrueOperand, sink, binderCtx)
                CollectConditionalAddressLeafStorageTypes(condAddr.WhenFalseOperand, sink, binderCtx)
                return
            }
            if current is BoundConditionalExpression conditional {
                CollectConditionalAddressLeafStorageTypes(conditional.WhenTrue, sink, binderCtx)
                CollectConditionalAddressLeafStorageTypes(conditional.WhenFalse, sink, binderCtx)
                return
            }
            sink.Add(
                (
                    ReadStorage: AddressedLeafStorageType(current, useEffectiveNullability: true, binderCtx),
                    WriteStorage: AddressedLeafStorageType(current, useEffectiveNullability: false, binderCtx)
                )
            )
        }

        internal func TryGetAddressedStorageType(
            expression BoundExpression,
            @NotNullWhen(true) out storageType TypeSymbol?,
            useEffectiveNullability bool = false
        ) bool {
            var current = expression
            while current is BoundBlockExpression block {
                current = block.Expression
            }
            if current is BoundConditionalExpression conditional {
                if !TryGetAddressedStorageType(conditional.WhenTrue, out var nestedTrue, useEffectiveNullability) ||
                    !TryGetAddressedStorageType(conditional.WhenFalse, out var nestedFalse, useEffectiveNullability) ||
                    !ConditionalStorageTypesMatch(
                        nestedTrue,
                        nestedFalse,
                        requireExactNullability: !useEffectiveNullability
                    ) {
                    storageType = nil
                    return false
                }
                storageType = MergeConditionalStorageType(nestedTrue, nestedFalse)
                return true
            }
            storageType = AddressedLeafStorageType(current, useEffectiveNullability: useEffectiveNullability)
            return true
        }

        internal func AddressedLeafStorageType(
            current BoundExpression,
            useEffectiveNullability bool = true,
            binderCtx BinderContext? = nil
        ) TypeSymbol {
            var current = current
            while current is BoundBlockExpression block {
                current = block.Expression
            }
            switch current {
                case bve is BoundVariableExpression {
                    let declaredType = bve.Variable.Type
                    var effectiveType = bve.Type
                    if useEffectiveNullability &&
                        effectiveType.TryGetStatedNullableUnderlying(out var nullableRefUnderlying) &&
                        !effectiveType.IsValueType &&
                        binderCtx != nil &&
                        binderCtx.HasNonNullByRefValue(bve.Variable) {
                        effectiveType = nullableRefUnderlying
                    }
                    let unboxesToValueType = bve.NarrowedType != nil &&
                        !ReflectionMetadataEmitter.IsValueTypeSymbol(declaredType) &&
                        !MemberLookupHandleQueries.IsImportedValueType(declaredType) &&
                        (
                            ReflectionMetadataEmitter.IsValueTypeSymbol(effectiveType) ||
                                MemberLookupHandleQueries.IsImportedValueType(effectiveType)
                        )
                    return if unboxesToValueType {
                        effectiveType
                    } else if useEffectiveNullability {
                        ApplyEffectiveReferenceNullability(declaredType, effectiveType)
                    } else {
                        declaredType
                    }
                }
                case fa is BoundFieldAccessExpression {
                    let declaredFieldType = fa.SubstitutedType ?? fa.Field.Type
                    return if useEffectiveNullability {
                        ApplyEffectiveReferenceNullability(declaredFieldType, fa.Type)
                    } else {
                        declaredFieldType
                    }
                }
                case BoundClrPropertyAccessExpression{Member: FieldInfo} access {
                    let declaredFieldType = access.EffectiveDeclaredType
                    return if useEffectiveNullability {
                        ApplyEffectiveReferenceNullability(declaredFieldType, access.Type)
                    } else {
                        declaredFieldType
                    }
                }
                case addr is BoundConditionalAddressExpression {
                    return addr.PointeeType
                }
                default {
                    return current.Type
                }
            }
        }

        internal func ApplyEffectiveReferenceNullability(
            declaredStorageType TypeSymbol,
            effectiveType TypeSymbol?
        ) TypeSymbol {
            if effectiveType == nil ||
                declaredStorageType.ReferenceNullability == ReferenceNullabilityKind.NotApplicable {
                return declaredStorageType
            }
            let effectiveNullability = effectiveType.ReferenceNullability
            if effectiveNullability == ReferenceNullabilityKind.NotApplicable ||
                effectiveNullability == declaredStorageType.ReferenceNullability {
                return declaredStorageType
            }
            let stripped = declaredStorageType.StripTopLevelReferenceNullability()
            return switch effectiveNullability {
                case ReferenceNullabilityKind.Nullable: NullableTypeSymbol.Get(stripped)
                case ReferenceNullabilityKind.Platform: PlatformTypeSymbol.Get(stripped)
                default: stripped
            }
        }

        internal func TryGetReadOnlyAddressTarget(
            expression BoundExpression,
            @NotNullWhen(true) out variable VariableSymbol?,
            ownReceiver ParameterSymbol? = nil
        ) bool {
            switch expression {
                case block is BoundBlockExpression {
                    return TryGetReadOnlyAddressTarget(block.Expression, out variable, ownReceiver)
                }
                case conditional is BoundConditionalExpression {
                    return TryGetReadOnlyAddressTarget(conditional.WhenTrue, out variable, ownReceiver) ||
                        TryGetReadOnlyAddressTarget(conditional.WhenFalse, out variable, ownReceiver)
                }
                case BoundVariableExpression{Variable: {IsReadOnly: true}} readOnly
                when RefCapabilities.IsReadOnlyStorage(readOnly) ||
                    RefCapabilities.IsCapturedValueTypeReceiverStorage(readOnly, ownReceiver) {
                    variable = readOnly.Variable
                    return true
                }
                default {
                    variable = nil
                    return false
                }
            }
        }

        /// Issue #1238: returns true when [`syntax`](paramref) (after peeling
        /// any enclosing parentheses) is a target-typeable branchy expression — an
        /// `if`/`else` expression, a ternary conditional, or a
        /// `switch`-expression. Such an expression, when used directly as a
        /// call/constructor argument, must be (re)bound with the corresponding
        /// parameter type as its target so each branch is target-typed (mirroring
        /// the `return`/typed-`let` paths).
        internal func IsTargetTypedBranchyArgumentSyntax(syntax SyntaxNode) bool {
            var syntax = syntax
            while true {
                if syntax is ParenthesizedExpressionSyntax parenthesized {
                    syntax = parenthesized.Expression
                } else if syntax is CheckedExpressionSyntax checkedExpr {
                    syntax = checkedExpr.Expression
                } else {
                    break
                }
            }
            return syntax is IfExpressionSyntax ||
                syntax is IfLetExpressionSyntax ||
                syntax is ConditionalExpressionSyntax ||
                syntax is SwitchExpressionSyntax ||
                syntax is BlockExpressionSyntax ||
                (
                    syntax is BinaryExpressionSyntax binary &&
                        binary.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken
                )
        }

        internal func HasBareDefaultBranch(syntax ExpressionSyntax) bool {
            var value = syntax
            while true {
                if value is ParenthesizedExpressionSyntax parenthesized {
                    value = parenthesized.Expression
                } else if value is CheckedExpressionSyntax checkedExpr {
                    value = checkedExpr.Expression
                } else if value is BlockExpressionSyntax{Expression: {} tail} {
                    value = tail
                } else {
                    break
                }
            }
            return IsTargetTypedBranchyArgumentSyntax(value) &&
                IsTargetDependentExpressionSyntax(value, onlyDefault: true)
        }

        internal func HasOnlyTargetlessResultArms(syntax ExpressionSyntax) bool {
            switch syntax {
                case parenthesized is ParenthesizedExpressionSyntax {
                    return HasOnlyTargetlessResultArms(parenthesized.Expression)
                }
                case checkedExpression is CheckedExpressionSyntax {
                    return HasOnlyTargetlessResultArms(checkedExpression.Expression)
                }
                case block is BlockExpressionSyntax {
                    if block.Expression is {} tail {
                        return HasOnlyTargetlessResultArms(tail)
                    }
                    return !block.Statements.IsEmpty &&
                        block.Statements[block.Statements.Length - 1] is ThrowStatementSyntax
                }
                case IfExpressionSyntax{ThenBlock: var left, ElseExpression: {} right} {
                    return HasOnlyTargetlessResultArms(left) && HasOnlyTargetlessResultArms(right)
                }
                case IfLetExpressionSyntax{ThenBlock: var left, ElseExpression: {} right} {
                    return HasOnlyTargetlessResultArms(left) && HasOnlyTargetlessResultArms(right)
                }
                case conditional is ConditionalExpressionSyntax {
                    return HasOnlyTargetlessResultArms(conditional.WhenTrue) &&
                        HasOnlyTargetlessResultArms(conditional.WhenFalse)
                }
                case switchExpression is SwitchExpressionSyntax {
                    return switchExpression.Arms.All(
                        (arm SwitchExpressionArmSyntax) -> HasOnlyTargetlessResultArms(arm.Result)
                    )
                }
                case DefaultExpressionSyntax{TypeClause: nil},
                LiteralExpressionSyntax{LiteralToken: {Kind: SyntaxKind.NilKeyword}},
                ThrowExpressionSyntax {
                    return true
                }
                default {
                    return false
                }
            }
        }

        /// Issue #3355: returns true when a block argument's trailing value cannot
        /// be bound before overload resolution supplies a parameter target type.
        /// Prefix statements do not affect that decision.
        internal func IsTargetDependentBlockArgumentSyntax(syntax ExpressionSyntax) bool {
            var syntax = syntax
            while syntax is ParenthesizedExpressionSyntax parenthesized {
                syntax = parenthesized.Expression
            }
            if syntax is not BlockExpressionSyntax block || block.Expression == nil {
                return false
            }
            return IsTargetDependentExpressionSyntax(block.Expression)
        }

        internal func IsTargetDependentExpressionSyntax(syntax ExpressionSyntax, onlyDefault bool = false) bool {
            var syntax = syntax
            while true {
                if syntax is ParenthesizedExpressionSyntax parenthesizedTail {
                    syntax = parenthesizedTail.Expression
                } else if onlyDefault && syntax is CheckedExpressionSyntax checkedTail {
                    syntax = checkedTail.Expression
                } else {
                    break
                }
            }
            switch syntax {
                case BlockExpressionSyntax{Expression: {} nestedTail} {
                    return IsTargetDependentExpressionSyntax(nestedTail, onlyDefault)
                }
                case defaultExpressionSyntax is DefaultExpressionSyntax when defaultExpressionSyntax.TypeClause == nil {
                    return true
                }
                case lambda is LambdaExpressionSyntax {
                    if onlyDefault {
                        return false
                    }
                    for parameter in lambda.Parameters {
                        if parameter.Type == nil {
                            return true
                        }
                    }
                    return IsTargetDependentExpressionSyntax(lambda.Body)
                }
                case conditional is ConditionalExpressionSyntax {
                    return IsTargetDependentExpressionSyntax(conditional.WhenTrue, onlyDefault) ||
                        IsTargetDependentExpressionSyntax(conditional.WhenFalse, onlyDefault)
                }
                case ifExpression is IfExpressionSyntax {
                    return IsTargetDependentExpressionSyntax(ifExpression.ThenBlock, onlyDefault) ||
                        (
                            ifExpression.ElseExpression != nil &&
                                IsTargetDependentExpressionSyntax(ifExpression.ElseExpression, onlyDefault)
                        )
                }
                case ifLetExpression is IfLetExpressionSyntax {
                    return IsTargetDependentExpressionSyntax(ifLetExpression.ThenBlock, onlyDefault) ||
                        (
                            ifLetExpression.ElseExpression != nil &&
                                IsTargetDependentExpressionSyntax(ifLetExpression.ElseExpression, onlyDefault)
                        )
                }
                case switchExpression is SwitchExpressionSyntax {
                    return switchExpression.Arms.Any(
                        (arm SwitchExpressionArmSyntax) -> IsTargetDependentExpressionSyntax(arm.Result, onlyDefault)
                    )
                }
                case binary is BinaryExpressionSyntax when binary
                    .OperatorToken
                    .Kind == SyntaxKind
                    .QuestionQuestionToken {
                    return IsTargetDependentExpressionSyntax(binary.Left, onlyDefault) ||
                        IsTargetDependentExpressionSyntax(binary.Right, onlyDefault)
                }
                default {
                    return false
                }
            }
        }

        /// Issue #3355: checks whether a target-dependent block argument can use
        /// the supplied parameter type without binding it speculatively.
        internal func CanTargetDependentBlockArgument(syntax ExpressionSyntax, targetType TypeSymbol) bool {
            var syntax = syntax
            while true {
                if syntax is ParenthesizedExpressionSyntax parenthesized {
                    syntax = parenthesized.Expression
                } else if syntax is CheckedExpressionSyntax checkedExpr {
                    syntax = checkedExpr.Expression
                } else {
                    break
                }
            }
            if !(syntax is BlockExpressionSyntax{Expression: {} tail}) {
                return CanTargetDependentExpression(syntax, targetType)
            }
            return CanTargetDependentExpression(tail, targetType)
        }

        private func CanTargetDependentExpression(syntax ExpressionSyntax, targetType TypeSymbol) bool {
            var syntax = syntax
            while true {
                if syntax is ParenthesizedExpressionSyntax parenthesizedTail {
                    syntax = parenthesizedTail.Expression
                } else if syntax is CheckedExpressionSyntax checkedTail {
                    syntax = checkedTail.Expression
                } else {
                    break
                }
            }
            switch syntax {
                case BlockExpressionSyntax{Expression: {} nestedTail} {
                    return CanTargetDependentExpression(nestedTail, targetType)
                }
                case defaultExpressionSyntax is DefaultExpressionSyntax when defaultExpressionSyntax.TypeClause == nil {
                    return targetType != TypeSymbol.Error && targetType != TypeSymbol.Void
                }
                case lambda is LambdaExpressionSyntax {
                    var allParametersTyped = true
                    for parameter in lambda.Parameters {
                        allParametersTyped &= parameter.Type != nil
                    }
                    if allParametersTyped {
                        return true
                    }
                    if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var functionType) ||
                        functionType == nil ||
                        functionType.Arity != lambda.Parameters.Count {
                        return false
                    }
                    for var i = 0; i < lambda.Parameters.Count; i++ {
                        let targetIsVariadic = !functionType.IsVariadic.IsDefaultOrEmpty && functionType.IsVariadic[i]
                        if lambda.Parameters[i].IsVariadic != targetIsVariadic {
                            return false
                        }
                    }
                    return true
                }
                case conditional is ConditionalExpressionSyntax {
                    return CanTargetDependentExpression(conditional.WhenTrue, targetType) &&
                        CanTargetDependentExpression(conditional.WhenFalse, targetType)
                }
                case ifExpression is IfExpressionSyntax {
                    return CanTargetDependentExpression(ifExpression.ThenBlock, targetType) &&
                        (
                            ifExpression.ElseExpression == nil ||
                                CanTargetDependentExpression(ifExpression.ElseExpression, targetType)
                        )
                }
                case ifLetExpression is IfLetExpressionSyntax {
                    return CanTargetDependentExpression(ifLetExpression.ThenBlock, targetType) &&
                        (
                            ifLetExpression.ElseExpression == nil ||
                                CanTargetDependentExpression(ifLetExpression.ElseExpression, targetType)
                        )
                }
                case switchExpression is SwitchExpressionSyntax {
                    return switchExpression.Arms.All(
                        (arm SwitchExpressionArmSyntax) -> CanTargetDependentExpression(arm.Result, targetType)
                    )
                }
                case binary is BinaryExpressionSyntax when binary
                    .OperatorToken
                    .Kind == SyntaxKind
                    .QuestionQuestionToken {
                    return CanTargetDependentExpression(binary.Left, targetType) &&
                        CanTargetDependentExpression(binary.Right, targetType)
                }
                default {
                    return true
                }
            }
        }

        /// Issue #1238: detects a deferred branchy-argument placeholder produced by
        /// the if/conditional/switch binders when they could not unify their
        /// branches without a target type. The placeholder is a
        /// (cref:BoundErrorExpression) that retains the original branchy
        /// syntax so the argument-conversion loops can re-bind it against the
        /// resolved parameter type.
        internal func IsDeferredBranchyArgumentPlaceholder(
            expression BoundExpression,
            @NotNullWhen(true) out branchySyntax ExpressionSyntax?
        ) bool {
            if expression is BoundErrorExpression{Syntax: ExpressionSyntax syntax} &&
                IsTargetTypedBranchyArgumentSyntax(syntax) {
                branchySyntax = syntax
                return true
            }
            branchySyntax = nil
            return false
        }

        /// Issue #6480: detects a deferred branchy placeholder that carries
        /// already-bound branch expressions (produced by `ForDeferredBranchy`),
        /// distinguishing real deferred conditionals from plain target-dependent
        /// block placeholders such as `{ default }` whose overload conflict
        /// semantics are owned by `IsTargetDependentBlockArgumentSyntax` (#6335).
        internal func IsDeferredBranchyClrArgumentPlaceholder(expression BoundExpression) bool ->
        expression is BoundErrorExpression deferred &&
            !deferred.DeferredBranches.IsDefaultOrEmpty &&
            IsDeferredBranchyArgumentPlaceholder(expression, out _)

        /// Issue #6480: reports whether a deferred branchy-argument placeholder
        /// can target-type to [`targetType`](paramref) across all of its already-
        /// bound branches. Shared by source and CLR overload resolution.
        internal func CanDeferredBranchyArgumentConvertTo(
            argument BoundExpression,
            targetType TypeSymbol,
            conversions ConversionClassifier? = nil
        ) bool -> ClassifyDeferredBranchyArgumentForClr(argument, targetType, conversions) != ClrOverloadResolution
            .ImplicitConversionKind
            .None

        /// Issue #6480: classifies a deferred branchy-argument placeholder
        /// against [`targetType`](paramref) by checking every already-bound
        /// branch and returning the weakest required implicit conversion. A target
        /// with a type parameter that inference can still fix takes every branch.
        internal func ClassifyDeferredBranchyArgumentForClr(
            argument BoundExpression,
            targetType TypeSymbol,
            conversions ConversionClassifier? = nil
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            return if TypeSymbol.ContainsTypeParameter(targetType) &&
                IsDeferredBranchyArgumentPlaceholder(argument, out var deferredSyntax) &&
                CanTargetDependentBlockArgument(deferredSyntax, targetType) {
                ClrOverloadResolution.ImplicitConversionKind.Reference
            } else {
                ClassifyDeferredBranches(argument, targetType, conversions)
            }
        }

        /// Issue #6933: classifies a waiting argument against a type that inference does not change any more, such as
        /// the parameter of a constructor. A type parameter in it belongs to the caller, and is a type like any other.
        internal func ClassifyDeferredBranches(
            argument BoundExpression,
            targetType TypeSymbol,
            conversions ConversionClassifier? = nil,
            stripTopLevelNullable bool = false
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            if !IsDeferredBranchyArgumentPlaceholder(argument, out var deferredSyntax) {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if targetType == TypeSymbol.Error || targetType == TypeSymbol.Void {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if !CanTargetDependentBlockArgument(deferredSyntax, targetType) {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            let errorExpr = argument as BoundErrorExpression
            if errorExpr == nil || errorExpr.DeferredBranches.IsDefaultOrEmpty {
                return ClrOverloadResolution.ImplicitConversionKind.Reference
            }
            let isNullCoalesce = deferredSyntax is BinaryExpressionSyntax{
                OperatorToken: {Kind: SyntaxKind.QuestionQuestionToken}
            }
            let leaves = List[(Branch BoundExpression, StripTopLevelNullable bool)]()
            for var i = 0; i < errorExpr.DeferredBranches.Length; i++ {
                CollectUnifiedBranchyLeaves(
                    errorExpr.DeferredBranches[i],
                    stripTopLevelNullable: stripTopLevelNullable || (isNullCoalesce && i == 0),
                    leaves
                )
            }
            var worst = ClrOverloadResolution.ImplicitConversionKind.Identity
            for entry in leaves {
                let branchKind = ClassifySingleBranchForTarget(
                    entry.Branch,
                    entry.StripTopLevelNullable,
                    targetType,
                    conversions
                )
                if branchKind == ClrOverloadResolution.ImplicitConversionKind.None {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if int32(branchKind) > int32(worst) {
                    worst = branchKind
                }
            }
            return worst
        }

        /// Issue #6480: extracts the original branchy syntax from a successfully
        /// bound branchy argument (`if`/`else`, `?:`, `switch`, `if let`, `??`)
        /// that may be rebound against a contextual parameter target when its
        /// natural unified type does not implicitly convert to that target.
        internal func TryGetUnifiedBranchySyntax(
            argument BoundExpression,
            @NotNullWhen(true) out branchySyntax ExpressionSyntax?
        ) bool {
            if argument is BoundErrorExpression || argument.Type == TypeSymbol.Error {
                branchySyntax = nil
                return false
            }
            var syntax ExpressionSyntax? = argument.Syntax as ExpressionSyntax
            while syntax is ParenthesizedExpressionSyntax parenthesized {
                syntax = parenthesized.Expression
            }
            if syntax != nil && IsTargetTypedBranchyArgumentSyntax(syntax) {
                branchySyntax = syntax
                return true
            }
            branchySyntax = nil
            return false
        }

        /// Issue #6480: reports whether a successfully unified branchy argument
        /// can be rebound against [`targetType`](paramref) across all of its
        /// leaf branches.
        internal func CanRebindUnifiedBranchyArgumentTo(
            argument BoundExpression,
            targetType TypeSymbol,
            conversions ConversionClassifier? = nil
        ) bool -> ClassifyUnifiedBranchyArgumentForClr(argument, targetType, conversions) != ClrOverloadResolution
            .ImplicitConversionKind
            .None

        /// Issue #6480: classifies a successfully unified branchy argument's
        /// leaf branches against [`targetType`](paramref) when its unified type
        /// (for example a shared base class `Base`) does not itself convert to
        /// [`targetType`](paramref) (for example a shared interface `IBlob`).
        internal func ClassifyUnifiedBranchyArgumentForClr(
            argument BoundExpression,
            targetType TypeSymbol,
            conversions ConversionClassifier? = nil
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            if !TryGetUnifiedBranchySyntax(argument, out var branchySyntax) {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if targetType == TypeSymbol.Error ||
                targetType == TypeSymbol.Void ||
                TypeSymbol.ContainsTypeParameter(targetType) {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if !CanTargetDependentBlockArgument(branchySyntax, targetType) {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            let leaves = List[(Branch BoundExpression, StripTopLevelNullable bool)]()
            CollectUnifiedBranchyLeaves(argument, stripTopLevelNullable: false, leaves)
            if leaves.Count == 0 {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            var worst = ClrOverloadResolution.ImplicitConversionKind.Identity
            for entry in leaves {
                let branchKind = ClassifySingleBranchForTarget(
                    entry.Branch,
                    entry.StripTopLevelNullable,
                    targetType,
                    conversions
                )
                if branchKind == ClrOverloadResolution.ImplicitConversionKind.None {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if int32(branchKind) > int32(worst) {
                    worst = branchKind
                }
            }
            return worst
        }

        private func CollectUnifiedBranchyLeaves(
            expression BoundExpression,
            stripTopLevelNullable bool,
            leaves List[(Branch BoundExpression, StripTopLevelNullable bool)]
        ) {
            switch expression {
                case conv is BoundConversionExpression when conv.Syntax is not CallExpressionSyntax &&
                    conv.Syntax is not AccessorExpressionSyntax &&
                    conv.Syntax is not AsExpressionSyntax {
                    CollectUnifiedBranchyLeaves(conv.Expression, stripTopLevelNullable, leaves)
                }
                case block is BoundBlockExpression {
                    if block.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultLocal} &&
                        resultLocal.Name.StartsWith("<blockResult", StringComparison.Ordinal) &&
                        DelegateRefKindUtilities.TryFindCleanupBlockResultInitializer(
                            block.Statements,
                            resultLocal
                        ) is {} initExpr {
                        CollectUnifiedBranchyLeaves(initExpr, stripTopLevelNullable, leaves)
                    } else {
                        CollectUnifiedBranchyLeaves(block.Expression, stripTopLevelNullable, leaves)
                    }
                }
                case cond is BoundConditionalExpression {
                    CollectUnifiedBranchyLeaves(cond.WhenTrue, stripTopLevelNullable, leaves)
                    CollectUnifiedBranchyLeaves(cond.WhenFalse, stripTopLevelNullable, leaves)
                }
                case sw is BoundSwitchExpression {
                    for arm in sw.Arms {
                        CollectUnifiedBranchyLeaves(arm.Result, stripTopLevelNullable, leaves)
                    }
                }
                case bin is BoundBinaryExpression when bin.Op.Kind == BoundBinaryOperatorKind.NullCoalesce {
                    CollectUnifiedBranchyLeaves(bin.Left, stripTopLevelNullable: true, leaves)
                    CollectUnifiedBranchyLeaves(bin.Right, stripTopLevelNullable, leaves)
                }
                default {
                    leaves.Add((expression, stripTopLevelNullable))
                }
            }
        }

        private func ClassifySingleBranchForTarget(
            branch BoundExpression,
            stripTopLevelNullable bool,
            targetType TypeSymbol,
            conversions ConversionClassifier?
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            if branch is BoundDefaultExpression && branch.Syntax is DefaultExpressionSyntax{TypeClause: nil} {
                return ClrOverloadResolution.ImplicitConversionKind.Identity
            }
            if branch.Type == TypeSymbol.Never {
                return ClrOverloadResolution.ImplicitConversionKind.Identity
            }
            if branch is BoundBlockExpression blockBranch && blockBranch.Type == TypeSymbol.Error {
                return ClassifySingleBranchForTarget(
                    blockBranch.Expression,
                    stripTopLevelNullable,
                    targetType,
                    conversions
                )
            }
            if IsDeferredBranchyArgumentPlaceholder(branch, out _) {
                return ClassifyDeferredBranches(
                    branch,
                    targetType,
                    conversions,
                    stripTopLevelNullable: stripTopLevelNullable
                )
            }
            if branch.Type == TypeSymbol.Error {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if stripTopLevelNullable && branch.Type == TypeSymbol.Null {
                return ClrOverloadResolution.ImplicitConversionKind.Identity
            }
            var branchType = branch.Type
            if stripTopLevelNullable && branchType.TryGetStatedNullableUnderlying(out var nonNullLeft) {
                branchType = nonNullLeft
            }
            let conv = if conversions != nil && object.ReferenceEquals(branchType, branch.Type) {
                conversions.ClassifyArgumentConversion(branch, targetType)
            } else {
                Conversion.Classify(branchType, targetType)
            }
            if conv.IsIdentity {
                return ClrOverloadResolution.ImplicitConversionKind.Identity
            }
            // ADR-0148, section F: a projection is weaker than every other conversion, also a user-defined one.
            if conv.IsStructuralProjection {
                return if ConversionClassifier.HasUserDefinedImplicitConversionForTypes(branchType, targetType) {
                    ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                } else {
                    ClrOverloadResolution.ImplicitConversionKind.StructuralProjection
                }
            }
            if conv.Exists && conv.IsImplicit {
                return if branchType.IsValueType && !targetType.IsValueType {
                    ClrOverloadResolution.ImplicitConversionKind.Boxing
                } else if branchType.IsValueType && targetType.IsValueType {
                    ClrOverloadResolution.ImplicitConversionKind.NumericWidening
                } else {
                    ClrOverloadResolution.ImplicitConversionKind.Reference
                }
            }
            if branch.Syntax is InterpolatedStringExpressionSyntax && IsFormattableStringTargetType(targetType) {
                return ClrOverloadResolution.ImplicitConversionKind.InterpolatedStringToFormattable
            }
            if IsImplicitConstantNarrowingArgument(branch, targetType) {
                return ClrOverloadResolution.ImplicitConversionKind.ConstantNarrowing
            }
            if ConversionClassifier.HasUserDefinedImplicitConversionForTypes(branchType, targetType) {
                return ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
            }
            return ClrOverloadResolution.ImplicitConversionKind.None
        }

        private func TryGetTaskElementType(type TypeSymbol, @NotNullWhen(true) out element TypeSymbol?) bool {
            var type = type
            element = nil
            // ADR-0186: whether an awaitable may itself be nil (`Task[string!]!`,
            // routine inside an ADR-0186 §9 oblivious scope) says nothing about
            // what it yields. Read through the wrapper so the symbolic arm below
            // sees the constructed awaitable instead of falling to the erased
            // CLR one, which would drop the awaited `string!` to `string`.
            type = PlatformTypeSymbol.StripTopLevel(type)
            // ADR-0172 / issue #4159: an imported awaitable whose signature
            // carries reference-nullability metadata arrives wrapped in a
            // NullabilityAnnotatedTypeSymbol, hiding the symbolic constructed
            // base from the fast path below. A prior version of this method
            // unwrapped straight to that symbolic base whenever a type argument
            // happened to be a named tuple (reasoning that "the base's arguments
            // already carry their element nullability") — but the symbolic
            // base's TypeArguments are built by a naive TypeSymbol.FromClrType
            // walk and carry NO nullability at all; only NullabilityAnnotatedTypeSymbol
            // itself (via GetTypeArgumentSymbol, which both applies the
            // [NullableAttribute] flags AND transfers tuple element names from
            // the symbolic base) can answer both concerns together. Unwrapping
            return CallBindingHandleQueries.TryGetAwaitableResultType(type, out element)
        }

        private func IsMethodGroupCandidateUsable(function FunctionSymbol) bool {
            // Value-used local functions reuse ordinary delegate storage and capture boxing.
            let isConvertibleLocalFunction = function.LocalDeclaration != nil && !function.IsGeneric
            if function.IsInstanceMethod ||
                function.IsExtension ||
                function.IsStatic ||
                function.StaticOwnerType != nil ||
                (function.Package == nil && !isConvertibleLocalFunction) {
                return false
            }
            return true
        }

        internal func MakeMethodGroupInference(
            arguments IReadOnlyList[BoundExpression]?,
            projectType(TypeSymbol) -> Type?,
            argumentOffset int32 = 0
        )((int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?)? {
            if arguments == nil || !arguments.Any(ClrOverloadResolution.IsMethodGroupArgument) {
                return nil
            }
            return (argumentIndex int32, delegateParameterTypes IReadOnlyList[Type]) -> {
                let sourceIndex = argumentIndex - argumentOffset
                if sourceIndex < 0 || sourceIndex >= arguments.Count {
                    return nil
                }
                let argument = arguments[sourceIndex]
                if ResolveMethodGroupInferenceSignature(argument, delegateParameterTypes, projectType) is {} signature {
                    return signature
                }
                if argument is BoundClrMethodGroupExpression group && !group.PreferredGroups.IsDefaultOrEmpty {
                    for preferred in group.PreferredGroups {
                        if ResolveMethodGroupInferenceSignature(
                            preferred,
                            delegateParameterTypes,
                            projectType
                        ) is {} preferredSignature {
                            return preferredSignature
                        }
                    }
                }
                return nil
            }
        }

        internal func MakeMethodGroupArgumentCheck(arguments IReadOnlyList[BoundExpression]?, argumentOffset int32 = 0)(
            (int32) -> bool
        )? {
            if arguments == nil || !arguments.Any(ClrOverloadResolution.IsMethodGroupArgument) {
                return nil
            }
            return (argumentIndex int32) -> {
                let sourceIndex = argumentIndex - argumentOffset
                return sourceIndex >= 0 &&
                    sourceIndex < arguments.Count &&
                    ClrOverloadResolution.IsMethodGroupArgument(arguments[sourceIndex])
            }
        }

        internal func BuildOpenLiteralInferenceFlags(
            arguments IReadOnlyList[BoundExpression],
            argumentOffset int32 = 0
        ) IReadOnlyList[bool]? {
            var flags []?bool = nil
            for var i = 0; i < arguments.Count; i++ {
                if !TypeSymbol.ContainsNullLiteralType(arguments[i].Type) {
                    continue
                }
                flags ??= [arguments.Count + argumentOffset]bool
                flags[i + argumentOffset] = true
            }
            return flags
        }

        internal func MakeOpenLiteralArgumentCheck(arguments IReadOnlyList[BoundExpression], argumentOffset int32 = 0)(
            (int32, Type) -> bool
        )? {
            if !arguments.Any((argument BoundExpression) -> TypeSymbol.ContainsNullLiteralType(argument.Type)) {
                return nil
            }
            return (index int32, targetClrType Type) -> {
                let argumentIndex = index - argumentOffset
                return argumentIndex >= 0 &&
                    argumentIndex < arguments.Count &&
                    OpenLiteralShapeConverts(
                        arguments[argumentIndex].Type,
                        TypeSymbol.FromClrTypeWithoutNullability(
                            targetClrType,
                            NullabilityFreeReason.IdentityComparison
                        )
                    )
            }
        }

        private func OpenLiteralShapeConverts(source TypeSymbol, target TypeSymbol) bool {
            if source == TypeSymbol.Null {
                return target.IsStatedNullable || Conversion.IsReferenceLikeTarget(target)
            }
            if source is TupleTypeSymbol sourceTuple &&
                target is TupleTypeSymbol targetTuple &&
                sourceTuple.Arity == targetTuple.Arity {
                for var i = 0; i < sourceTuple.Arity; i++ {
                    if !OpenLiteralShapeConverts(sourceTuple.ElementTypes[i], targetTuple.ElementTypes[i]) {
                        return false
                    }
                }
                return true
            }
            return Conversion.ClassifyNonStructural(source, target).IsImplicit
        }

        private func ProjectMethodGroupReturnClrType(
            candidate FunctionSymbol,
            declaredReturn TypeSymbol?,
            projectType(TypeSymbol) -> Type?
        ) Type? {
            let returnSymbol = declaredReturn ?? TypeSymbol.Void
            if !candidate.IsAsyncOrSuspending ||
                candidate.IsAsyncVoid ||
                AsyncIteratorDetection.IsAsyncIteratorReturnType(candidate.Type) {
                return projectType(returnSymbol)
            }
            if returnSymbol == TypeSymbol.Void {
                return if candidate.AsyncReturnsValueTask || candidate.IsSuspending {
                    typeof(System.Threading.Tasks.ValueTask)
                } else {
                    typeof(System.Threading.Tasks.Task)
                }
            }
            let projected Type? = projectType(returnSymbol)
            if projected == nil {
                return nil
            }
            let openTask = if candidate.AsyncReturnsValueTask || candidate.IsSuspending {
                typeof(System.Threading.Tasks.ValueTask[object]).GetGenericTypeDefinition()
            } else {
                typeof(System.Threading.Tasks.Task[object]).GetGenericTypeDefinition()
            }
            let targetOpenTask = if projected.Assembly != typeof(object).Assembly &&
                projected.Assembly.GetType(openTask.FullName!!) is {} foreignOpenTask {
                foreignOpenTask
            } else {
                openTask
            }
            return targetOpenTask.MakeGenericType(projected)
        }

        private func ResolveMethodGroupInferenceSignature(
            argument BoundExpression,
            delegateParameterTypes IReadOnlyList[Type],
            projectType(TypeSymbol) -> Type?
        )(Parameters[]Type, Return Type)? {
            if delegateParameterTypes.Any((type Type) -> type.ContainsGenericParameters) {
                return ResolveSingleMethodGroupInferenceSignature(argument, delegateParameterTypes.Count, projectType)
            }
            if argument is BoundClrMethodGroupExpression clrGroup {
                let receiver BoundExpression? = clrGroup.Receiver
                var closesExtensionReceiver = receiver != nil
                for candidate in clrGroup.Candidates {
                    closesExtensionReceiver &= candidate.IsStatic
                }
                let resolutionArguments = [
                    delegateParameterTypes.Count + (if closesExtensionReceiver { 1 } else { 0 })
                ]Type
                if closesExtensionReceiver {
                    // closesExtensionReceiver is only true when the `receiver != null`
                    // conjunct above held.
                    let receiverClr Type? = projectType(receiver!!.Type)
                    if receiverClr == nil {
                        return nil
                    }
                    resolutionArguments[0] = receiverClr
                }
                for var i = 0; i < delegateParameterTypes.Count; i++ {
                    resolutionArguments[i + (if closesExtensionReceiver { 1 } else { 0 })] = delegateParameterTypes[i]
                }
                using let _ = CallCandidateRecorder.Enter(false)
                let resolution = ClrOverloadResolution.Resolve(
                    clrGroup.Candidates,
                    resolutionArguments,
                    trailingParameterCountToIgnore: (candidate MethodBase) -> if candidate is MethodInfo method &&
                        ImportedFunctionSymbol.HasHiddenContextParameter(method) {
                        1
                    } else {
                        0
                    }
                )
                if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved ||
                    resolution.Best is not{} method {
                    return nil
                }
                let parameters = ImportedFunctionSymbol.GetLogicalParameters(method)
                let parameterOffset = if closesExtensionReceiver { 1 } else { 0 }
                let signatureParameters = [parameters.Length - parameterOffset]Type
                for var i = parameterOffset; i < parameters.Length; i++ {
                    signatureParameters[i - parameterOffset] = parameters[i].ParameterType
                }
                return (signatureParameters, method.ReturnType)
            }
            if argument is not BoundMethodGroupExpression userGroup {
                return nil
            }
            let matches = List[
                (
                    Method FunctionSymbol,
                    Signature(Parameters[]Type, Return Type),
                    Conversions[]ClrOverloadResolution.ImplicitConversionKind
                )
            ]()
            for candidate in userGroup.Candidates {
                let candidateOwner = if userGroup.StaticOwnerType != nil &&
                    candidate.StaticOwnerType is StructSymbol declaredOwner {
                    TypeMemberModel.ResolveStaticMemberOwner(userGroup.StaticOwnerType, declaredOwner)
                } else {
                    default(StructSymbol?)
                }
                let targetParameterTypes = delegateParameterTypes
                    .Select(
                        (type Type) -> TypeSymbol.FromClrTypeWithoutNullability(
                            type,
                            NullabilityFreeReason.IdentityComparison
                        )
                    )
                    .ToArray()
                if !TryCloseMethodGroupCandidate(
                    candidate,
                    userGroup.Receiver,
                    candidateOwner,
                    targetParameterTypes,
                    out var closedParameters,
                    out var closedReturn,
                    out _
                ) {
                    continue
                }
                let parameterTypes = [delegateParameterTypes.Count]Type
                let conversions = [delegateParameterTypes.Count]ClrOverloadResolution.ImplicitConversionKind
                var compatible = true
                for var i = 0; i < parameterTypes.Length; i++ {
                    let projected Type? = projectType(closedParameters[i])
                    if projected == nil {
                        compatible = false
                        break
                    }
                    // The method must ACCEPT what the delegate provides:
                    // ClassifyImplicit(target, source) with the METHOD parameter
                    // as the target admits contravariant groups
                    // (`Stringify(object?)` satisfies a `(string) -> string`
                    // slot; issue #3501 A5).
                    conversions[i] = ClrOverloadResolution.ClassifyImplicit(projected, delegateParameterTypes[i])
                    if conversions[i] == ClrOverloadResolution.ImplicitConversionKind.None {
                        compatible = false
                        break
                    }
                    parameterTypes[i] = projected
                }
                if !compatible {
                    continue
                }
                let returnType Type? = ProjectMethodGroupReturnClrType(candidate, closedReturn, projectType)
                if returnType == nil {
                    continue
                }
                matches.Add((candidate, (parameterTypes, returnType), conversions))
            }
            // Exclude the same source candidate by symbol identity; projected
            // parameter arrays are implementation details, not candidate identity.
            let best = matches
                .Where(
                    (
                        candidate(
                            Method FunctionSymbol,
                            Signature(Parameters[]Type, Return Type),
                            Conversions[]ClrOverloadResolution.ImplicitConversionKind
                        )
                    ) -> !matches
                        .Any(
                            (
                                other(
                                    Method FunctionSymbol,
                                    Signature(Parameters[]Type, Return Type),
                                    Conversions[]ClrOverloadResolution.ImplicitConversionKind
                                )
                            ) -> !object.ReferenceEquals(candidate.Method, other.Method) &&
                                IsBetterMethodGroupConversion(other.Conversions, candidate.Conversions)
                        )
                )
                .ToList()
            return if best.Count == 1 { best[0].Signature } else { nil }
        }

        private func ResolveSingleMethodGroupInferenceSignature(
            argument BoundExpression,
            delegateArity int32,
            projectType(TypeSymbol) -> Type?
        )(Parameters[]Type, Return Type)? {
            if argument is BoundClrMethodGroupExpression clrGroup {
                var method MethodInfo? = nil
                var parameterOffset = 0
                for possibleMethod in clrGroup.Candidates {
                    let candidateOffset = if clrGroup.Receiver != nil && possibleMethod.IsStatic { 1 } else { 0 }
                    if ImportedFunctionSymbol
                        .GetLogicalParameters(possibleMethod)
                        .Length - candidateOffset != delegateArity {
                        continue
                    }
                    if method != nil {
                        return nil
                    }
                    method = possibleMethod
                    parameterOffset = candidateOffset
                }
                if method == nil || method.ContainsGenericParameters {
                    return nil
                }
                let parameters = ImportedFunctionSymbol.GetLogicalParameters(method)
                let signatureParameters = [delegateArity]Type
                for var i = 0; i < signatureParameters.Length; i++ {
                    signatureParameters[i] = parameters[i + parameterOffset].ParameterType
                }
                return (signatureParameters, method.ReturnType)
            }
            if argument is not BoundMethodGroupExpression userGroup {
                return nil
            }
            if userGroup.Candidates.Length == 1 &&
                userGroup.FunctionType is {} naturalType &&
                naturalType.ParameterTypes.Length == delegateArity {
                let naturalParameters = [delegateArity]Type
                for var i = 0; i < naturalParameters.Length; i++ {
                    if projectType(naturalType.ParameterTypes[i]) is not{} projected {
                        return nil
                    }
                    naturalParameters[i] = projected
                }
                return if projectType(naturalType.ReturnType) is {} naturalReturn {
                    (naturalParameters, naturalReturn)
                } else {
                    nil
                }
            }
            var candidate FunctionSymbol? = nil
            for possibleCandidate in userGroup.Candidates {
                let candidateOffset = if possibleCandidate.IsExtension && userGroup.Receiver != nil { 1 } else { 0 }
                if possibleCandidate.Parameters.Length - candidateOffset != delegateArity {
                    continue
                }
                if candidate != nil {
                    return nil
                }
                candidate = possibleCandidate
            }
            if candidate == nil {
                return nil
            }
            let candidateOwner = if userGroup.StaticOwnerType != nil &&
                candidate.StaticOwnerType is StructSymbol declaredOwner {
                TypeMemberModel.ResolveStaticMemberOwner(userGroup.StaticOwnerType, declaredOwner)
            } else {
                default(StructSymbol?)
            }
            if !TryCloseMethodGroupCandidate(
                candidate,
                userGroup.Receiver,
                candidateOwner,
                delegateArity,
                out var closedParameters,
                out var closedReturn
            ) {
                return nil
            }
            let projectedParameters = [delegateArity]Type
            for var i = 0; i < projectedParameters.Length; i++ {
                if projectType(closedParameters[i]) is not{} projected {
                    return nil
                }
                projectedParameters[i] = projected
            }
            return if ProjectMethodGroupReturnClrType(candidate, closedReturn, projectType) is {} projectedReturn {
                (projectedParameters, projectedReturn)
            } else {
                nil
            }
        }

        internal func TryCloseMethodGroupCandidate(
            candidate FunctionSymbol,
            receiver BoundExpression?,
            candidateOwner StructSymbol?,
            delegateArity int32,
            @NotNullWhen(true) out closedParameters []?TypeSymbol,
            @NotNullWhen(true) out closedReturn TypeSymbol?
        ) bool -> TryCloseMethodGroupCandidateCore(
            candidate,
            receiver,
            candidateOwner,
            targetParameterTypes: nil,
            delegateArity,
            out closedParameters,
            out closedReturn,
            out _
        )

        internal func TryCloseMethodGroupCandidate(
            candidate FunctionSymbol,
            receiver BoundExpression?,
            candidateOwner StructSymbol?,
            targetParameterTypes IReadOnlyList[TypeSymbol],
            @NotNullWhen(true) out closedParameters []?TypeSymbol,
            @NotNullWhen(true) out closedReturn TypeSymbol?,
            out methodTypeArguments ImmutableArray[TypeSymbol]
        ) bool -> TryCloseMethodGroupCandidateCore(
            candidate,
            receiver,
            candidateOwner,
            targetParameterTypes,
            targetParameterTypes.Count,
            out closedParameters,
            out closedReturn,
            out methodTypeArguments
        )

        private func TryCloseMethodGroupCandidateCore(
            candidate FunctionSymbol,
            receiver BoundExpression?,
            candidateOwner StructSymbol?,
            targetParameterTypes IReadOnlyList[TypeSymbol]?,
            delegateArity int32,
            @NotNullWhen(true) out closedParameters []?TypeSymbol,
            @NotNullWhen(true) out closedReturn TypeSymbol?,
            out methodTypeArguments ImmutableArray[TypeSymbol]
        ) bool {
            var candidateOwner = candidateOwner
            closedParameters = nil
            closedReturn = nil
            methodTypeArguments = default(ImmutableArray[TypeSymbol])
            // ADR-0173: method groups match physical parameters in normal form, without variadic expansion or optional omission.
            let parameterOffset = if candidate.IsExtension && receiver != nil { 1 } else { 0 }
            if candidate.Parameters.Length - parameterOffset != delegateArity {
                return false
            }
            // Issue #3248: an instance method group's candidates come from the
            // receiver type's DEFINITION (a constructed StructSymbol forwards
            // `Methods` to it), so their parameter/return types still reference
            // the declaring class's own type parameters. Resolve the receiver's
            // construction of the declaring definition (walking the base chain)
            // and substitute the signature through it, so the closed signature —
            // and the delegate FunctionType the conversion builds from it —
            // carries the receiver's instantiation. Without this, a deferred
            // method group like `holder.Count` inside `GetCounter[T](holder
            // Holder[T])` kept `Holder`'s class type parameter in its function
            // type and the emitter encoded the delegate TypeSpec with a class
            // `Var` slot in a context that only has method generics (invalid
            // metadata; BadImageFormatException at runtime).
            if candidateOwner == nil &&
                !candidate.IsExtension &&
                receiver?.Type is StructSymbol receiverStruct &&
                candidate.ReceiverType is StructSymbol declaredReceiver {
                candidateOwner = TypeMemberModel.ResolveStaticMemberOwner(receiverStruct, declaredReceiver)
            }
            var substitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if candidate.IsGeneric {
                substitution = Dictionary[TypeParameterSymbol, TypeSymbol]()
                OverloadResolver.SeedFixedOwnerTypeParameters(
                    candidateOwner ?? candidate.StaticOwnerType ?? candidate.ReceiverType,
                    substitution
                )
                if parameterOffset == 1 {
                    let receiverParameter = candidateOwner?.SubstituteMemberType(candidate.Parameters[0].Type) ??
                        candidate.Parameters[0].Type
                    // parameterOffset is 1 only when `candidate.IsExtension && receiver != null` held above.
                    Binder.InferTypeArguments(receiverParameter, receiver!!.Type, substitution)
                }
                if targetParameterTypes != nil {
                    for var i = 0; i < targetParameterTypes.Count; i++ {
                        let parameter = candidateOwner?.SubstituteMemberType(
                            candidate.Parameters[i + parameterOffset].Type
                        ) ??
                            candidate.Parameters[i + parameterOffset].Type
                        Binder.InferTypeArguments(parameter, targetParameterTypes[i], substitution)
                    }
                }
                let typeArguments = ImmutableArray.CreateBuilder[TypeSymbol](candidate.TypeParameters.Length)
                for typeParameter in candidate.TypeParameters {
                    if !substitution.TryGetValue(typeParameter, out var typeArgument) ||
                        !Binder.SatisfiesConstraint(typeArgument, typeParameter, substitution) {
                        return false
                    }
                    typeArguments.Add(typeArgument)
                }
                methodTypeArguments = typeArguments.MoveToImmutable()
            }
            closedParameters = [delegateArity]TypeSymbol
            for var i = 0; i < closedParameters!!.Length; i++ {
                let parameter = candidateOwner?.SubstituteMemberType(candidate.Parameters[i + parameterOffset].Type) ??
                    candidate.Parameters[i + parameterOffset].Type
                closedParameters!![i] = if substitution == nil {
                    parameter
                } else {
                    Binder.SubstituteType(parameter, substitution)
                }
            }
            let returnType = candidateOwner?.SubstituteMemberType(candidate.Type) ?? candidate.Type ?? TypeSymbol.Void
            closedReturn = if substitution == nil {
                returnType
            } else {
                Binder.SubstituteType(returnType, substitution)
            }
            return true
        }

        private func IsBetterMethodGroupConversion(
            candidate IReadOnlyList[ClrOverloadResolution.ImplicitConversionKind],
            other IReadOnlyList[ClrOverloadResolution.ImplicitConversionKind]
        ) bool {
            var strictlyBetter = false
            for var i = 0; i < candidate.Count; i++ {
                if (candidate[i] > other[i]) {
                    return false
                }
                strictlyBetter |= candidate[i] < other[i]
            }
            return strictlyBetter
        }

        /// The G# accessibility that best describes a CLR accessor, for diagnostics.
        /// @param accessor The accessor, or `null` when there is none.
        /// @returns The accessibility.
        private func AccessorAccessibility(accessor MethodBase?) Accessibility -> switch accessor {
            case nil: Accessibility.Private
            case {IsPublic: true}: Accessibility.Public
            case {IsFamily: true} or {IsFamilyOrAssembly: true}: Accessibility.Protected
            case {IsAssembly: true} or {IsFamilyAndAssembly: true}: Accessibility.Internal
            default: Accessibility.Private
        }

        /// Issue #1582: resolves the CLR/metadata base type that a user-defined G#
        /// class (transitively) derives from, so inherited CLR members can be
        /// surfaced on instances of the derived type. Walks the user
        /// (cref:StructSymbol.BaseClass) chain and returns the first
        /// (cref:StructSymbol.ImportedBaseType)'s CLR type encountered — the
        /// point where the user inheritance chain meets metadata. From there,
        /// reflection walks the remainder of the CLR base chain, so this covers a
        /// direct metadata base (`class A : Exception`) as well as a metadata
        /// base reached through one or more user classes (`class B : A` where
        /// `A : Exception`). Returns `null` when the class
        /// derives only from other user classes / `System.Object`.
        /// @param structSymbol The user class to resolve the inherited CLR base for.
        /// @returns The inherited CLR base type, or `null` when there is none.
        internal func GetInheritedClrBaseType(structSymbol StructSymbol, references ReferenceResolver? = nil) Type? {
            for current in structSymbol.GetHierarchy() {
                let clr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    current.ImportedBaseType,
                    references,
                    allowSymbolicErasure: true
                )
                if clr != nil {
                    return clr
                }
            }
            return nil
        }

        internal func GetEffectiveThisParameter(binderCtx BinderContext, current FunctionSymbol?) ParameterSymbol? {
            if binderCtx.InConstructorInitializer {
                return nil
            }
            if current?.ThisParameter != nil {
                return current.ThisParameter
            }
            return binderCtx.RootScope.TryLookupSymbol("this") as ParameterSymbol
        }

        internal func ResolvesBareMethodGroup(
            entryScope BoundScope,
            binderCtx BinderContext,
            current FunctionSymbol?,
            name string
        ) bool {
            let overloads = entryScope.TryLookupFunctions(name)
            if !overloads.IsDefaultOrEmpty {
                var usableCount = 0
                var first FunctionSymbol? = nil
                for candidate in overloads {
                    if !IsMethodGroupCandidateUsable(candidate) {
                        continue
                    }
                    first ??= candidate
                    usableCount++
                }
                if usableCount == 1 {
                    return first!!.ReturnRefKind == RefKind.None || first!!.LocalDeclaration == nil
                }
                if usableCount > 1 {
                    return true
                }
            }
            let effThis ParameterSymbol? = GetEffectiveThisParameter(binderCtx, current)
            if effThis != nil && effThis.Type is StructSymbol thisStruct {
                if !TypeMemberModel
                    .GetMethods(thisStruct, name, MemberQuery.Instance(MemberKinds.Method))
                    .IsDefaultOrEmpty {
                    return true
                }
            }
            if current != nil {
                let enclosingType StructSymbol? = (current.ReceiverType as StructSymbol) ??
                    (current.StaticOwnerType as StructSymbol) ??
                    (current.LexicalEnclosingType as StructSymbol)
                if enclosingType != nil &&
                    !TypeMemberModel
                        .GetMethods(enclosingType, name, MemberQuery.Static(MemberKinds.Method))
                        .IsDefaultOrEmpty {
                    return true
                }
            }
            return entryScope.TryLookupSymbol(name) is FunctionSymbol single &&
                IsMethodGroupCandidateUsable(single) &&
                (single.ReturnRefKind == RefKind.None || single.LocalDeclaration == nil)
        }

        internal func TryResolveInterfaceInstancePropertyByBareName(
            binderCtx BinderContext,
            current FunctionSymbol?,
            name string,
            @NotNullWhen(true) out thisParameter ParameterSymbol?,
            @NotNullWhen(true) out interfaceType InterfaceSymbol?
        ) bool {
            thisParameter = nil
            interfaceType = nil
            let effThis = GetEffectiveThisParameter(binderCtx, current)
            if effThis?.Type is not InterfaceSymbol thisInterface {
                return false
            }
            // ADR-0118 / issue #944: an indexer has the CLR name `Item` but is never
            // reachable by bare name — only through `this[i]`.
            if (!TypeMemberModel.TryGetProperty(thisInterface, name, out var property, out _) || property.IsIndexer) &&
                MemberLookup.GetInterfaceImportedBaseInstanceProperty(thisInterface, name) == nil {
                return false
            }
            thisParameter = effThis
            interfaceType = thisInterface
            return true
        }

        internal func TryResolveInheritedClrInstanceMemberByBareName(
            binderCtx BinderContext,
            current FunctionSymbol?,
            name string,
            @NotNullWhen(true) out thisParameter ParameterSymbol?,
            @NotNullWhen(true) out member MemberInfo?
        ) bool {
            thisParameter = nil
            member = nil
            let effThis = GetEffectiveThisParameter(binderCtx, current)
            if effThis?.Type is not StructSymbol thisStruct {
                return false
            }
            if GetInheritedClrBaseType(thisStruct, binderCtx.References) is not Type clrBase {
                return false
            }
            let canAccessInternals = (clrType Type?) -> clrType?.Assembly is {} assembly &&
                binderCtx.CanAccessInternalMembers(assembly)
            member = ClrTypeUtilities.SafeGetInheritedInstanceProperty(clrBase, name, canAccessInternals)
            member ??= ClrTypeUtilities.SafeGetInheritedInstanceField(clrBase, name, canAccessInternals)
            if member == nil {
                return false
            }
            thisParameter = effThis
            return true
        }

        /// Resolves an inherited imported property or field through the same
        /// receiver-substitution and declaration-nullability readers as direct CLR
        /// member access. This is the shared read-side sibling of
        /// (cref:TryGetWritableClrMember(MemberInfo?, TypeSymbol?, out Type?, out TypeSymbol?, out bool,
        /// bool)).
        internal func GetInheritedClrMemberType(
            receiverType TypeSymbol,
            member MemberInfo
        ) TypeSymbol -> switch member {
            case property is PropertyInfo: MemberLookup.GetClrPropertyTypeSymbol(
                receiverType,
                property,
                projectOnlyWhenSymbolicallyRequired: true
            )
            case field is FieldInfo: MemberLookup.GetClrFieldTypeSymbol(receiverType, field)
            default: TypeSymbol.Error
        }

        private func IsNonNullableValueType(type TypeSymbol) bool {
            if type.IsStatedNullable {
                return false
            }
            // G# built-in value types.
            if type == TypeSymbol.Int32 ||
                type == TypeSymbol.Int64 ||
                type == TypeSymbol.Float32 ||
                type == TypeSymbol.Float64 ||
                type == TypeSymbol.Bool ||
                type == TypeSymbol.UInt8 ||
                type == TypeSymbol.Int8 ||
                type == TypeSymbol.Int16 ||
                type == TypeSymbol.UInt16 ||
                type == TypeSymbol.UInt32 ||
                type == TypeSymbol.UInt64 ||
                type == TypeSymbol.Decimal ||
                type == TypeSymbol.Char ||
                type == TypeSymbol.NInt ||
                type == TypeSymbol.NUInt {
                return true
            }
            // CLR value types resolved via imports.
            if MemberLookupHandleQueries.IsImportedValueType(type) {
                return true
            }
            return false
        }
    }
}
