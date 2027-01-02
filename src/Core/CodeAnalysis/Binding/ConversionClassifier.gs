// <copyright file="ConversionClassifier.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import System.Globalization
import System.Threading
import System.Threading.Tasks

/// PR-B-3: the binder-side facade that wraps the pure
/// (cref:Conversion.Classify(TypeSymbol, TypeSymbol)) type-pair
/// classifier in the diagnostic-emitting `BindConversion` family,
/// and owns the CLR-parameter conversion, method-group → delegate
/// resolution, ref-kind validation, default-value attachment,
/// optional-argument appending, conditional-ref argument shaping,
/// and user-defined implicit-conversion lookup that previously lived
/// directly on (cref:Binder).
/// @remarks This type is the binder-side wrapper: it consumes
/// (cref:BinderContext) for the diagnostics bag and reference
/// resolver, and (cref:MemberLookup) for delegate-type / member
/// shape probes. It never back-references (cref:Binder); the
/// few callbacks it needs (re-binding a sub-expression, the
/// interpolated-string / function-literal adapters) are injected
/// through narrow (cref:Func{T, TResult}) seams in the
/// constructor.
///
/// The pure value-shaped (cref:Conversion) type in
/// `Conversion.cs` is unchanged and continues to expose the static
/// (cref:Conversion.Classify(TypeSymbol, TypeSymbol)) entry
/// point. This class merely wraps that classifier with the diagnostic
/// emission and bound-tree shaping previously embedded in
/// (cref:Binder).
///
/// The slice-conversion-set-equals-array-conversion-set rule (#570) landed
/// in `Conversion.Classify` (PR 6.5) via a dedicated arm and the
/// `ClrTypeUtilities.ImplementsInterfaceByName` cross-context helper.
/// The lifted `T → T?` conversion (#571) and the related Wave-3
/// architectural fixes from `~/gsharp-bug-overview.md` will land
/// in this class in a follow-up PR after the full Binder decomposition
/// is complete.
internal class ConversionClassifier {
    // Issue #1482: the numeric-primitive set and widening lattice live in the
    // single authoritative `NumericWideningLattice` helper; this facade queries
    // it (via `NumericWideningLattice.IsNumericPrimitive`) instead of carrying a
    // private copy that could drift.
    private let binderCtx BinderContext

    // Issue #5767 (ADR-0219): the GS0635 checks whose operand was not constant yet when the conversion was
    // bound, for the const field initializer that is being bound (cref:BeginDeferredFloatingConstantChecks).
    private var deferredFloatingConstantChecks List[(Location TextLocation, Conversion BoundConversionExpression)]?

    private let memberLookup MemberLookup

    internal prop MemberLookup MemberLookup -> memberLookup
    internal prop References ReferenceResolver? -> binderCtx.References
    internal prop CurrentFunction FunctionSymbol? -> getCurrentFunction()
    internal prop EntryPoint FunctionSymbol? -> binderCtx.RootScope.GetBindingServices().EntryPoint
    internal prop IsInScopeBody bool -> binderCtx.ScopeFrames.Count > 0

    /// Issue #6625: a unique synthetic local name for a binder-produced temporary.
    /// @param prefix The name prefix.
    /// @returns The synthetic local name.
    internal func NextSyntheticLocalName(prefix string) string ->
    "<${prefix}${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"

    internal func IsAccessibleBuilder(method MethodBase) bool {
        let owner = method.DeclaringType
        if owner == nil {
            return false
        }
        let includeInternal = binderCtx.CanAccessInternalMembers(owner.Assembly)
        if !ClrMemberVisibility.IsVisible(method, includeInternal) &&
            !(
                binderCtx.HasClrFamilyAccess(owner, getCurrentFunction()) &&
                    (
                        ClrMemberVisibility.IsVisibleFromDerived(method, includeInternal) ||
                            (includeInternal && method.IsFamilyAndAssembly)
                    )
            ) {
            return false
        }
        var current Type? = owner
        while current != nil {
            if current.IsNested {
                if !ClrMemberVisibility.IsNestedTypeVisible(
                    current,
                    includeInternal,
                    binderCtx.HasClrFamilyAccess(current.DeclaringType, getCurrentFunction())
                ) {
                    return false
                }
            } else if !current.IsPublic && !includeInternal {
                return false
            }
            current = current.DeclaringType
        }
        return true
    }
    private let bindExpression(ExpressionSyntax) -> BoundExpression
    private let bindExpressionWithTargetType(ExpressionSyntax, TypeSymbol) -> BoundExpression
    private let recoverBareMethodGroup((NameExpressionSyntax, TypeSymbol) -> BoundExpression?)?
    private let isFormattableStringTargetType(TypeSymbol) -> bool
    private let bindInterpolatedStringAsFormattable(InterpolatedStringExpressionSyntax, TypeSymbol) -> BoundExpression
    private let createErasedFunctionLiteralAdapter(
        BoundFunctionLiteralExpression,
        FunctionTypeSymbol,
        bool
    ) -> BoundFunctionLiteralExpression
    private let createClrMethodGroupAdapter(BoundClrMethodGroupExpression, FunctionTypeSymbol) -> BoundExpression
    private let createUserMethodGroupAdapter(BoundMethodGroupExpression) -> BoundExpression
    private let getMethodGroupObservableReturnType(FunctionSymbol, TypeSymbol) -> TypeSymbol
    private let getRefKindFromModifier(SyntaxToken?) -> RefKind
    private let refKindToString(RefKind) -> string
    private let bindNativeProtocolConversion(TextLocation, BoundExpression, TypeSymbol) -> BoundExpression
    private let canConvertNativeProtocol(TypeSymbol, TypeSymbol) -> bool
    private let getCurrentFunction() -> FunctionSymbol?
    private var expressionNarrowingVersion(() -> int32)?
    private var onConversionBound((BoundExpression, BoundExpression, int32) -> void)?
    private var tryGetReboundSibling((BoundExpression) -> BoundExpression?)?
    private var enterTupleConversion(() -> void)?
    private var leaveTupleConversion(() -> void)?
    private var rebindTupleElement((BoundExpression, ExpressionSyntax) -> BoundExpression)?
    private var wasNarrowedBeforeBackwardJump((SyntaxNode, AccessPath) -> bool)?
    private var isFamilyAccessibleClrMember((Type?, BoundExpression?) -> bool)?
    private var bindLambdaWithTarget((LambdaExpressionSyntax, FunctionTypeSymbol, bool) -> BoundExpression)?
    private var nilLambdaRebinds HashSet[LambdaExpressionSyntax]?
    private var expressionTreeReturnRebinds HashSet[LambdaExpressionSyntax]?

    /// Issue #6747: sets the binder of a function literal against a delegate target, which the binder
    /// creates after this classifier.
    /// @param bind Binds a function literal against a delegate target, optionally inferring the return type from
    /// the body.
    internal func SetLambdaBinder(bind(LambdaExpressionSyntax, FunctionTypeSymbol, bool) -> BoundExpression) {
        bindLambdaWithTarget = bind
    }

    /// Issue #6747 / #6748: binds [`lambda`](paramref) against one candidate's delegate target, as C# does for
    /// each candidate, and reports whether the body and its returns convert without an error. Source and
    /// imported overload resolution share this check.
    /// @param lambda The function literal.
    /// @param target The candidate's delegate shape.
    /// @param parameterType The candidate's parameter type.
    /// @param natural The literal already bound without the candidate's target, if available.
    /// @returns `true` when the literal converts to the candidate's parameter.
    internal func IsLambdaApplicableToTarget(
        lambda LambdaExpressionSyntax,
        target FunctionTypeSymbol,
        parameterType TypeSymbol,
        natural BoundExpression? = nil
    ) bool {
        if natural is BoundFunctionLiteralExpression{HasTargetIndependentNilReturns: true} literal &&
            TryClassifyNilLambdaResult(lambda, literal, target, parameterType) is {} applicable {
            return applicable
        }
        let diagnosticMark = Diagnostics.Count
        try {
            if natural is BoundFunctionLiteralExpression{FunctionType: FunctionTypeSymbol naturalType} &&
                !lambda.IsAsync &&
                naturalType.ReturnType == target.ReturnType &&
                naturalType.ParameterTypes.SequenceEqual(target.ParameterTypes) {
                let convertedNatural = BindConversion(lambda.Location, natural, parameterType, trackNarrowing: false)
                return convertedNatural is not BoundErrorExpression && !Diagnostics.HasErrorSince(diagnosticMark)
            }
            let bound = Invariant.Required(
                bindLambdaWithTarget,
                "per-candidate literal applicability requires a lambda binder",
                expression: "bindLambdaWithTarget"
            )(lambda, target, false)
            let converted = BindConversion(lambda.Location, bound, parameterType)
            return !(converted is BoundErrorExpression) && !Diagnostics.HasErrorSince(diagnosticMark)
        } finally {
            Diagnostics.TruncateTo(diagnosticMark)
        }
    }

    internal func HasConvertibleBoundLambdaReturns(
        literal BoundFunctionLiteralExpression,
        natural FunctionTypeSymbol,
        target FunctionTypeSymbol,
        parameterType TypeSymbol
    ) bool {
        if FunctionTypeSymbol.IsVoidReturn(target.ReturnType) ||
            target.ReturnType == TypeSymbol.Error ||
            !natural.ParameterTypes.SequenceEqual(target.ParameterTypes) ||
            HasDelegateParameterRefKindMismatch(parameterType, literal) ||
            HasByRefDelegateReturn(parameterType) {
            return false
        }
        // The inputs are unchanged. Test the already bound returns without
        // rebinding the body or repeating nested overload resolution.
        let returns = LambdaBinder.ReturnTypeCollector()
        returns.Visit(literal.Body)
        return returns.ReturnExpressions.Count > 0 &&
            returns.ReturnTypes.Count == returns.ReturnExpressions.Count &&
            returns.ReturnExpressions.All(
                (value BoundExpression) -> this.ClassifyArgumentConversion(value, target.ReturnType).IsImplicit ||
                    ExpressionBinder.IsImplicitConstantNarrowingArgument(value, target.ReturnType) ||
                    value is BoundSwitchExpression &&
                    ExpressionBinder.ClassifyUnifiedBranchyArgumentForClr(value, target.ReturnType, this) !=
                ClrOverloadResolution.ImplicitConversionKind.None
            )
    }

    /// Whether the returns of a literal convert to the result of the target only by value: a constant that fits a
    /// narrower integer type, also as an arm of a `switch`. The natural result type has no such conversion.
    internal func HasNarrowedLambdaReturns(
        literal BoundFunctionLiteralExpression,
        natural FunctionTypeSymbol,
        target FunctionTypeSymbol,
        parameterType TypeSymbol
    ) bool -> !Conversion
        .ClassifyNonStructural(natural.ReturnType, target.ReturnType)
        .IsImplicit &&
        HasConvertibleBoundLambdaReturns(literal, natural, target, parameterType)

    internal func TryClassifyNilLambdaResult(
        lambda LambdaExpressionSyntax,
        literal BoundFunctionLiteralExpression,
        target FunctionTypeSymbol,
        parameterType TypeSymbol
    ) bool? {
        if ConversionMetadataHelpers.ContainsOpenGenericParameters(target) {
            return nil
        }
        var result = target.ReturnType
        if literal.Function.IsAsync {
            if !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(result, out var awaited) {
                return nil
            }
            result = awaited
        }
        let isTree = MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(parameterType, out var treeDelegate)
        if !literal.Function.IsAsync && lambda.Body is not BlockExpressionSyntax {
            if literal.FunctionType is not FunctionTypeSymbol source ||
                !CallBindingHandleQueries.HasExactExpressionTreeInputs(literal, source, target) {
                return if isTree { false } else { default(bool?) }
            }
            if isTree && result == TypeSymbol.Void {
                return false
            }
        } else if target.Arity != 0 || !literal.Function.Parameters.IsEmpty {
            return nil
        }
        if result == TypeSymbol.Void ||
            result == TypeSymbol.Error ||
            binderCtx.ContainsOutOfScopeTypeParameter(result, getCurrentFunction()) ||
            HasByRefDelegateReturn(treeDelegate ?? parameterType) ||
            (isTree && (literal.Function.IsAsync || lambda.Body is BlockExpressionSyntax)) {
            return nil
        }
        if isTree &&
            (
                result.StripToBareShape() is TupleTypeSymbol or
                    ByRefTypeSymbol or
                    PointerTypeSymbol ||
                    TypeSymbol.IsByRefLike(result)
            ) {
            return nil
        }
        // Use the ordinary nil conversion. Bind the selected lambda normally to retain its diagnostics.
        let mark = Diagnostics.Count
        try {
            if !binderCtx.ValidateSourceNullableResult(result, lambda.ArrowToken.Location) {
                return false
            }
            let nilValue = BoundLiteralExpression(nil, nil, TypeSymbol.Null)
            let converted = BindConversionCore(
                lambda.Body.Location,
                nilValue,
                result,
                allowExplicit: false,
                callParameter: nil,
                trackNarrowing: false
            )
            return converted is not BoundErrorExpression && !Diagnostics.HasErrorSince(mark)
        } finally {
            Diagnostics.TruncateTo(mark)
        }
    }

    /// Issue #6748: binds [`lambda`](paramref) with one candidate's parameter types and infers its return type
    /// from the body, as C# does to rank a lambda argument against each candidate.
    /// @param lambda The implicitly typed function literal.
    /// @param parameterTypes The candidate's delegate parameter types.
    /// @returns The inferred function type, or `null` when the body does not bind without an error.
    internal func InferLambdaFunctionType(
        lambda LambdaExpressionSyntax,
        parameterTypes ImmutableArray[TypeSymbol]
    ) FunctionTypeSymbol? {
        let diagnosticMark = Diagnostics.Count
        try {
            let bound = Invariant.Required(
                bindLambdaWithTarget,
                "lambda return inference requires a lambda binder",
                expression: "bindLambdaWithTarget"
            )(lambda, FunctionTypeSymbol.Get(parameterTypes, default(ImmutableArray[bool]), TypeSymbol.Object), true)
            return if !Diagnostics.HasErrorSince(diagnosticMark) &&
                bound is BoundFunctionLiteralExpression literal &&
                literal.FunctionType is FunctionTypeSymbol inferred &&
                inferred.ReturnType != TypeSymbol.Error {
                inferred
            } else {
                nil
            }
        } finally {
            Diagnostics.TruncateTo(diagnosticMark)
        }
    }

    internal func SetExpressionNarrowingHooks(
        expressionNarrowingVersion() -> int32,
        onConversionBound(BoundExpression, BoundExpression, int32) -> void,
        tryGetReboundSibling(BoundExpression) -> BoundExpression?,
        enterTupleConversion() -> void,
        leaveTupleConversion() -> void,
        rebindTupleElement(BoundExpression, ExpressionSyntax) -> BoundExpression,
        wasNarrowedBeforeBackwardJump(SyntaxNode, AccessPath) -> bool,
        isFamilyAccessibleClrMember((Type?, BoundExpression?) -> bool)? = nil
    ) {
        this.expressionNarrowingVersion = expressionNarrowingVersion
        this.onConversionBound = onConversionBound
        this.tryGetReboundSibling = tryGetReboundSibling
        this.enterTupleConversion = enterTupleConversion
        this.leaveTupleConversion = leaveTupleConversion
        this.rebindTupleElement = rebindTupleElement
        this.wasNarrowedBeforeBackwardJump = wasNarrowedBeforeBackwardJump
        this.isFamilyAccessibleClrMember = isFamilyAccessibleClrMember
    }

    internal func ResolveReboundSibling(expression BoundExpression) BoundExpression {
        if tryGetReboundSibling != nil && tryGetReboundSibling!!(expression) is {} reboundSibling {
            return reboundSibling
        }
        if expression is BoundArrayCreationExpression arr {
            var builder ImmutableArray[BoundExpression].Builder? = nil
            for var i = 0; i < arr.Elements.Length; i++ {
                let elem = arr.Elements[i]
                let resolvedElem = ResolveReboundArgument(elem)
                if !object.ReferenceEquals(resolvedElem, elem) {
                    builder ??= arr.Elements.ToBuilder()
                    builder[i] = resolvedElem
                }
            }
            if builder != nil {
                return BoundArrayCreationExpression(arr.Syntax, arr.Type, builder.ToImmutable())
            }
        } else if expression is BoundConversionExpression conv && conv.Expression is BoundArrayCreationExpression {
            let resolvedInner = ResolveReboundSibling(conv.Expression)
            if !object.ReferenceEquals(resolvedInner, conv.Expression) {
                return BindConversion(conv.Syntax?.Location ?? default(TextLocation), resolvedInner, conv.Type)
            }
        } else if expression is BoundClrConstructorCallExpression ctorCall &&
            ctorCall.Arguments.Length == 1 &&
            ctorCall.Arguments[0] is BoundArrayCreationExpression {
            let resolvedInner = ResolveReboundSibling(ctorCall.Arguments[0])
            if !object.ReferenceEquals(resolvedInner, ctorCall.Arguments[0]) {
                return ctorCall.WithArguments(ImmutableArray.Create(resolvedInner))
            }
        }
        return expression
    }

    internal func ResolveReboundArgument(argument BoundExpression) BoundExpression {
        if tryGetReboundSibling == nil {
            return argument
        }
        if tryGetReboundSibling!!(argument) is {} directRebound {
            if directRebound.Type == argument.Type || argument.Type == TypeSymbol.Error {
                return directRebound
            }
            return BindConversion(directRebound.Syntax?.Location ?? default(TextLocation), directRebound, argument.Type)
        }
        if argument.ImplicitConversionOperand is {} origOperand &&
            tryGetReboundSibling!!(origOperand) is {} reboundOperand {
            return BindConversion(
                reboundOperand.Syntax?.Location ?? default(TextLocation),
                reboundOperand,
                argument.Type
            )
        }
        if argument is BoundConversionExpression conv &&
            tryGetReboundSibling!!(conv.Expression) is {} reboundConvInner {
            return BindConversion(
                reboundConvInner.Syntax?.Location ?? conv.Syntax?.Location ?? default(TextLocation),
                reboundConvInner,
                conv.Type
            )
        }
        if argument is BoundAddressOfExpression{IsReadOnly: true} addr {
            let pointeeType = addr.Operand.Type
            if tryGetReboundSibling!!(addr.Operand) is {} reboundAddrOp {
                let convertedAddrOp = if reboundAddrOp.Type == pointeeType {
                    reboundAddrOp
                } else {
                    BindConversion(reboundAddrOp.Syntax?.Location ?? default(TextLocation), reboundAddrOp, pointeeType)
                }
                return CreateImplicitInReference(convertedAddrOp, pointeeType)
            }
            if OverloadResolver.TryGetImplicitInSpilledValue(addr, out var spilled) && spilled != nil {
                let resolvedSpilled = ResolveReboundArgument(spilled)
                if !object.ReferenceEquals(resolvedSpilled, spilled) {
                    return CreateImplicitInReference(resolvedSpilled, pointeeType)
                }
            }
        }
        return ResolveReboundSibling(argument)
    }

    internal func TryRefreshReboundArguments(
        arguments ImmutableArray[BoundExpression],
        out refreshed ImmutableArray[BoundExpression]
    ) bool {
        refreshed = arguments
        if tryGetReboundSibling == nil {
            return false
        }
        var builder ImmutableArray[BoundExpression].Builder? = nil
        for var i = 0; i < arguments.Length; i++ {
            let orig = arguments[i]
            let reb = ResolveReboundSibling(orig)
            if !object.ReferenceEquals(reb, orig) {
                if reb is BoundErrorExpression || reb.Type == TypeSymbol.Error {
                    return false
                }
                builder ??= arguments.ToBuilder()
                builder[i] = reb
            }
        }
        if builder == nil {
            return false
        }
        refreshed = builder.ToImmutable()
        return true
    }

    private let rebindDeferredArgumentWithSnapshot((SyntaxNode, () -> BoundExpression) -> BoundExpression)?
    private let recordConvertedArgument((BoundExpression?, BoundExpression?) -> void)?
    private let verifyCallArgumentsAfterConversions(
        (
            GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
            BoundExpression?,
            (() -> BoundExpression)?
        ) -> BoundExpression?
    )?

    /// Initializes a new instance of the (cref:ConversionClassifier)
    /// class.
    /// @param binderCtx The shared binder context that exposes the
    /// diagnostics bag and reference resolver.
    /// @param memberLookup The binder-side member-lookup facade used
    /// for delegate-shape probes during method-group → delegate conversion
    /// (the (cref:MemberLookup.TryGetDelegateFunctionType) seam).
    /// @param bindExpression Callback to re-bind a sub-expression
    /// through the still-on-Binder expression-binding entry point.
    /// @param bindExpressionWithTargetType Callback to bind a sub-
    /// expression with a target-type hint.
    /// @param isFormattableStringTargetType Callback to test whether
    /// a target type is one of the ADR-0055 Tier 4 formattable-string
    /// shapes (`IFormattable` / `FormattableString`). Kept on
    /// (cref:Binder) because the interpolated-string binder uses
    /// it from multiple non-conversion call sites.
    /// @param bindInterpolatedStringAsFormattable Callback that
    /// performs the ADR-0055 Tier 4 contextual conversion of an
    /// interpolated string to `IFormattable`/`FormattableString`.
    /// @param createErasedFunctionLiteralAdapter Callback that
    /// wraps a function-literal expression in an erased-signature adapter
    /// for the target generic function type. Owned by the lambda binder
    /// (which holds the nested rewriter), surfaced here as a callback.
    /// @param createClrMethodGroupAdapter Callback that wraps a
    /// resolved CLR method group when its exact signature differs from the
    /// structural function target.
    /// @param createUserMethodGroupAdapter Callback that wraps method
    /// groups requiring an ABI adapter in a capturing lambda.
    /// @param getMethodGroupObservableReturnType Callback that widens
    /// an async method's declared result to its emitted Task/ValueTask shape.
    /// @param getRefKindFromModifier Callback that maps a
    /// `ref`/`out`/`in` modifier token to a
    /// (cref:RefKind).
    /// @param refKindToString Callback used only for the
    /// human-readable diagnostic message when an optional parameter
    /// also carries a ref-kind modifier.
    init(
        binderCtx BinderContext,
        memberLookup MemberLookup,
        bindExpression(ExpressionSyntax) -> BoundExpression,
        bindExpressionWithTargetType(ExpressionSyntax, TypeSymbol) -> BoundExpression,
        isFormattableStringTargetType(TypeSymbol) -> bool,
        bindInterpolatedStringAsFormattable(InterpolatedStringExpressionSyntax, TypeSymbol) -> BoundExpression,
        createErasedFunctionLiteralAdapter(
            BoundFunctionLiteralExpression,
            FunctionTypeSymbol,
            bool
        ) -> BoundFunctionLiteralExpression,
        createClrMethodGroupAdapter(BoundClrMethodGroupExpression, FunctionTypeSymbol) -> BoundExpression,
        createUserMethodGroupAdapter(BoundMethodGroupExpression) -> BoundExpression,
        getMethodGroupObservableReturnType(FunctionSymbol, TypeSymbol) -> TypeSymbol,
        getRefKindFromModifier(SyntaxToken?) -> RefKind,
        refKindToString(RefKind) -> string,
        bindNativeProtocolConversion(TextLocation, BoundExpression, TypeSymbol) -> BoundExpression,
        canConvertNativeProtocol(TypeSymbol, TypeSymbol) -> bool,
        getCurrentFunction() -> FunctionSymbol?,
        rebindDeferredArgumentWithSnapshot((SyntaxNode, () -> BoundExpression) -> BoundExpression)? = nil,
        recordConvertedArgument((BoundExpression?, BoundExpression?) -> void)? = nil,
        verifyCallArgumentsAfterConversions(
            (
                GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
                BoundExpression?,
                (() -> BoundExpression)?
            ) -> BoundExpression?
        )? = nil,
        recoverBareMethodGroup((NameExpressionSyntax, TypeSymbol) -> BoundExpression?)? = nil
    ) {
        this.binderCtx = binderCtx ?? throw ArgumentNullException("binderCtx")
        this.getCurrentFunction = getCurrentFunction
        this.memberLookup = memberLookup ?? throw ArgumentNullException("memberLookup")
        this.bindExpression = bindExpression ?? throw ArgumentNullException("bindExpression")
        this.bindExpressionWithTargetType = bindExpressionWithTargetType ??
            throw ArgumentNullException("bindExpressionWithTargetType")
        this.recoverBareMethodGroup = recoverBareMethodGroup
        this.isFormattableStringTargetType = isFormattableStringTargetType ??
            throw ArgumentNullException("isFormattableStringTargetType")
        this.bindInterpolatedStringAsFormattable = bindInterpolatedStringAsFormattable ??
            throw ArgumentNullException("bindInterpolatedStringAsFormattable")
        this.createErasedFunctionLiteralAdapter = createErasedFunctionLiteralAdapter ??
            throw ArgumentNullException("createErasedFunctionLiteralAdapter")
        this.createClrMethodGroupAdapter = createClrMethodGroupAdapter ??
            throw ArgumentNullException("createClrMethodGroupAdapter")
        this.createUserMethodGroupAdapter = createUserMethodGroupAdapter ??
            throw ArgumentNullException("createUserMethodGroupAdapter")
        this.getMethodGroupObservableReturnType = getMethodGroupObservableReturnType ??
            throw ArgumentNullException("getMethodGroupObservableReturnType")
        this.getRefKindFromModifier = getRefKindFromModifier ?? throw ArgumentNullException("getRefKindFromModifier")
        this.refKindToString = refKindToString ?? throw ArgumentNullException("refKindToString")
        this.bindNativeProtocolConversion = bindNativeProtocolConversion
        this.canConvertNativeProtocol = canConvertNativeProtocol
        this.rebindDeferredArgumentWithSnapshot = rebindDeferredArgumentWithSnapshot
        this.recordConvertedArgument = recordConvertedArgument
        this.verifyCallArgumentsAfterConversions = verifyCallArgumentsAfterConversions
    }

    internal func ClassifyArgumentConversion(source TypeSymbol, target TypeSymbol) Conversion {
        if source != TypeSymbol.Null && NativeProtocolOperations.GetProtocol(target) != nil {
            return if canConvertNativeProtocol(source, target) { Conversion.Implicit } else { Conversion.None }
        }
        return Conversion.Classify(source, target)
    }

    /// Issue #5536: classifies an argument with the function-value rule of (cref:BindConversion), so overload
    /// resolution does not select a candidate that the argument conversion then rejects.
    /// @param argument The bound argument.
    /// @param target The parameter type.
    /// @returns The conversion, or (cref:Conversion.None) when a function value cannot keep its delegate.
    internal func ClassifyArgumentConversion(
        argument BoundExpression,
        target TypeSymbol,
        allowStandardLiteralReturn bool = true
    ) Conversion ->
    ClassifyConvertedDelegate(
        argument,
        target,
        ClassifyArgumentConversion(argument.Type, target),
        allowStandardLiteralReturn
    )

    private prop Diagnostics DiagnosticBag -> binderCtx.Diagnostics

    // ----- Core conversion entry points -----
    /// Binds [`syntax`](paramref) as an expression and converts it to
    /// [`type`](paramref). Mirrors the
    /// (cref:BindConversion(TextLocation, BoundExpression, TypeSymbol, bool, ParameterSymbol))
    /// core overload after delegating to the still-on-(cref:Binder)
    /// expression-binder for the initial bind.
    /// @param syntax The expression syntax to bind and convert.
    /// @param type The target conversion type.
    /// @param allowExplicit When `true`, suppresses
    /// the "implicit conversion required" diagnostic for an explicit-only
    /// classification.
    /// @returns The converted bound expression (or a
    /// (cref:BoundErrorExpression) on failure with diagnostics
    /// already reported).
    func BindConversion(syntax ExpressionSyntax, type TypeSymbol?, allowExplicit bool = false) BoundExpression {
        // Issue #3355: bind a block against its target before converting so
        // target-only trailing forms (`default`, untyped lambdas, branchy
        // expressions) receive their expected type.
        let targetsLambda = type != nil &&
            ContainsNestedLambdaSyntax(syntax) &&
            (!allowExplicit || MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type, out _))
        if syntax is BlockExpressionSyntax || targetsLambda {
            return bindExpressionWithTargetType(syntax, type!!)
        }
        // ADR-0055 Tier 4: contextual conversion of an interpolated string to
        // IFormattable/FormattableString. Handled here, before eager string
        // lowering, so the format/alignment intent is preserved.
        if syntax is InterpolatedStringExpressionSyntax interpolated && isFormattableStringTargetType(type!!) {
            return bindInterpolatedStringAsFormattable(interpolated, type!!)
        }
        // ADR-0100 / issue #795: bare `default` (no type clause) takes its
        // type from the surrounding target type. The explicit `default(T)`
        // form is bound through the regular dispatcher because its type
        // comes from the type-clause argument and overload resolution
        // should see a typed expression.
        if syntax is DefaultExpressionSyntax defaultExpr && defaultExpr.TypeClause == nil {
            if type == nil || type == TypeSymbol.Error {
                Diagnostics.ReportBareDefaultNoTargetType(defaultExpr.DefaultKeyword.Location)
                return BoundErrorExpression(defaultExpr)
            }
            return BoundDefaultExpression(defaultExpr, type)
        }
        let expression = bindExpression(syntax)
        return BindConversion(syntax.Location, expression, type, allowExplicit)
    }

    /// Binds an explicit ADR-0148 spread projection.
    /// @param diagnosticLocation The source location for conversion diagnostics.
    /// @param expression The spread source.
    /// @param targetType The concrete target type.
    /// @param strict Whether every writable target slot must be covered.
    /// @param explicitValues Explicit target values keyed by exact member name.
    /// @param explicitOrder Explicit member names in lexical evaluation order.
    /// @returns The lowered projection expression.
    func BindStructuralProjection(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol,
        strict bool,
        explicitValues IReadOnlyDictionary[string, BoundExpression]?,
        explicitOrder ImmutableArray[string]
    ) BoundExpression -> BindStructuralProjectionCore(
        diagnosticLocation,
        expression,
        targetType,
        strict,
        explicitValues,
        explicitOrder,
        constructionSyntax: nil
    )

    func BindStructuralProjection(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol,
        strict bool,
        explicitValues IReadOnlyDictionary[string, BoundExpression]?,
        explicitOrder ImmutableArray[string],
        constructionSyntax SyntaxNode?
    ) BoundExpression -> BindStructuralProjectionCore(
        diagnosticLocation,
        expression,
        targetType,
        strict,
        explicitValues,
        explicitOrder,
        constructionSyntax
    )

    /// Checks whether an implicit user conversion should outrank structural projection.
    /// @param sourceType The source type.
    /// @param targetType The target type.
    /// @returns `true` when a symbolic or CLR conversion operator applies.
    func HasUserDefinedImplicitConversion(
        sourceType TypeSymbol,
        targetType TypeSymbol
    ) bool -> HasUserDefinedImplicitConversionForTypes(sourceType, targetType)

    /// Checks whether an implicit or explicit conversion operator applies.
    /// @param sourceType The source type.
    /// @param targetType The conversion target.
    /// @param allowExplicit Whether explicit operators can apply.
    /// @returns Whether a conversion operator can apply.
    func HasUserDefinedConversion(
        sourceType TypeSymbol,
        targetType TypeSymbol,
        allowExplicit bool
    ) bool -> HasUserDefinedConversionForTypes(sourceType, targetType, allowExplicit)

    /// Converts a value that no target types to its (cref:UntargetedType), and leaves any other value as it is.
    /// @param location The location of the value.
    /// @param value The bound value.
    /// @returns The value with a type that it can be stored as; `never` itself stays.
    internal func MaterializeUntargetedValue(location TextLocation, value BoundExpression) BoundExpression {
        let stored = MaterializeRefKindLiteral(location, value)
        let type = UntargetedType(stored.Type)
        return if object.ReferenceEquals(type, stored.Type) { stored } else { BindConversion(location, stored, type) }
    }

    /// Converts a function literal with `ref`, `out` or `in` parameters to the delegate that is synthesized
    /// for its shape, because no function type can state them, and leaves any other value as it is.
    /// @param location The location of the value.
    /// @param value The bound value.
    /// @returns The value with a type that states its ref kinds.
    internal func MaterializeRefKindLiteral(location TextLocation, value BoundExpression) BoundExpression ->
    if value is BoundFunctionLiteralExpression literal &&
        binderCtx.RootScope.TryGetSynthesizedRefDelegateForLiteral(
            literal.Function,
            literal.FunctionType.ReturnType
        ) is {} refDelegate {
        BindConversion(location, value, refDelegate)
    } else {
        value
    }

    /// Core `BindConversion` overload: classifies the conversion from
    /// [`expression`](paramref)'s static type to [`type`](paramref),
    /// surfaces the appropriate diagnostic when the classification is
    /// missing or implicit-only at an explicit target, and produces the
    /// shaped (cref:BoundExpression).
    /// @param diagnosticLocation The location used for reported
    /// diagnostics.
    /// @param expression The bound source expression.
    /// @param type The target conversion type.
    /// @param allowExplicit When `true`, suppresses
    /// the "implicit conversion required" diagnostic for an explicit-only
    /// classification.
    /// @param callParameter The target parameter when binding a call
    /// argument; supplies the call-specific GS0154 diagnostic contract.
    /// @param trackNarrowing When `false`, the caller has decided the
    /// backward `goto` check of a narrowed read (issue #5613).
    /// @returns The shaped bound expression.
    func BindConversion(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        type TypeSymbol?,
        allowExplicit bool = false,
        callParameter ParameterSymbol? = nil,
        trackNarrowing bool = true,
        rejection(Call CallExpressionSyntax, Candidate object)? = nil
    ) BoundExpression {
        var expression = expression
        if tryGetReboundSibling != nil && tryGetReboundSibling!!(expression) is {} reboundSibling {
            expression = reboundSibling
        }
        let beforeVersion = expressionNarrowingVersion?.Invoke() ?? 0
        var result = BindConversionCore(
            diagnosticLocation,
            expression,
            type,
            allowExplicit,
            callParameter,
            trackNarrowing,
            rejection
        )
        if result is BoundErrorExpression &&
            type != nil &&
            expression is BoundErrorExpression{
                Syntax: NameExpressionSyntax name,
                RecoverableNameDiagnostic: {} missing
            } &&
            recoverBareMethodGroup?(name, type) is {} recovered &&
            recovered is not BoundErrorExpression {
            Diagnostics.SuppressRecoveredDiagnostic(missing)
            result = recovered
        }
        if result is BoundErrorExpression conversionError {
            result = PreserveFailedConversionOperand(conversionError, expression)
        }
        // Preserve the requested static contract after identity conversions and runtime-equivalent function adapters.
        if type != nil &&
            result.Type is {} resultType &&
            resultType != TypeSymbol.Error &&
            !object.ReferenceEquals(resultType, type) &&
            FunctionTypeSymbol.ContainsOptionalContract(resultType) &&
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(resultType, type) {
            result = BoundConversionExpression(nil, type, result, binderCtx.IsCheckedContext)
        }
        if !allowExplicit &&
            expression.Type != TypeSymbol.Error &&
            result.Type != TypeSymbol.Error &&
            expression.Type != result.Type &&
            !object.ReferenceEquals(result, expression) {
            // The outer conversion owns the original operand even when its
            // implementation builds calls or chains through other conversions.
            result.ImplicitConversionOperand = expression
        }
        if !object.ReferenceEquals(result, expression) {
            // An identity conversion returns its operand. Its conversion was checked where it was bound,
            // in its own checked or unchecked context.
            ReportOutOfRangeFloatingConstantConversion(diagnosticLocation, result)
            if result is BoundClrConversionCallExpression {
                result.RecordSelectedUseSites(binderCtx.UseSiteSelections(diagnosticLocation))
            } else if result is BoundMethodReferenceOperationExpression or BoundFunctionPointerFromMethodExpression {
                if (result.Syntax ?? expression.Syntax) is {} selectedSyntax {
                    binderCtx.RecordImplicitUseSiteExpression?(selectedSyntax, result)
                } else {
                    result.RecordSelectedUseSites(binderCtx.UseSiteSelections(diagnosticLocation))
                }
            }
        }
        onConversionBound?.Invoke(expression, result, beforeVersion)
        recordConvertedArgument?(expression, result)
        return result
    }

    /// Keeps the unconverted operand on a conversion error for the semantic model only (#6190).
    /// When the error anchors at the operand's syntax, wraps it in a syntaxless error so the
    /// semantic model indexes the operand instead of the error.
    private func PreserveFailedConversionOperand(
        error BoundErrorExpression,
        operand BoundExpression
    ) BoundErrorExpression {
        if object.ReferenceEquals(error, operand) {
            return error
        }
        if operand is BoundDefaultExpression{Type: var defaultType, Syntax: DefaultExpressionSyntax{TypeClause: nil}} &&
            defaultType == TypeSymbol.Error {
            return error
        }
        if operand is BoundErrorExpression operandError && !operandError.HasFailedRecords {
            return error
        }
        if error.Syntax != nil && object.ReferenceEquals(error.Syntax, operand.Syntax) {
            let wrapper = BoundErrorExpression.WithFailedOperands(operand)
            if error.HasFailedRecords {
                wrapper.KeepOperands(error)
            }
            return wrapper
        }
        error.KeepOperands(operand)
        return error
    }

    /// Reports GS0635 when a constant floating-point value that is NaN or out of range converts to an
    /// integer, `char`, or enum type outside an explicit `unchecked` context (#5767, ADR-0219). C# reports
    /// CS0221 here. The value is folded with the rule of (cref:ConstantExpressionEvaluator.TryConvertFloatingConstant)
    /// in every context, so the compiler that runs on .NET 10 and on .NET 11 emits the same constant. When the
    /// operand refers to a const field that has no value yet, the check is deferred to
    /// (cref:ReportDeferredFloatingConstantChecks) if a const field initializer is being bound.
    /// @param location The conversion location.
    /// @param result The bound conversion.
    private func ReportOutOfRangeFloatingConstantConversion(location TextLocation, result BoundExpression) {
        if binderCtx.IsUncheckedContext || result is not BoundConversionExpression {
            return
        }
        let conversion = cast[BoundConversionExpression](result)
        if !ConstantExpressionEvaluator.IsFloatingConstantConversionCandidate(conversion) {
            return
        }
        if !TryReportOutOfRangeFloatingConstantConversion(location, conversion) {
            deferredFloatingConstantChecks?.Add((location, conversion))
        }
    }

    /// Reports GS0635 when the operand of [`conversion`](paramref) is a constant that is NaN or out of range.
    /// @param location The conversion location.
    /// @param conversion The bound conversion, bound outside an explicit `unchecked` context.
    /// @returns `false` when the operand is not constant.
    private func TryReportOutOfRangeFloatingConstantConversion(
        location TextLocation,
        conversion BoundConversionExpression
    ) bool {
        if !ConstantExpressionEvaluator.TryFoldFloatingConstantConversion(
            conversion,
            out var value,
            out _,
            out var inRange
        ) {
            return false
        }
        if !inRange {
            Diagnostics.ReportConstantFloatingConversionOutOfRange(
                location,
                Convert.ToString(value, CultureInfo.InvariantCulture)!!,
                conversion.Type
            )
        }
        return true
    }

    /// Starts to record the GS0635 checks that cannot run yet, because the operand refers to a const field
    /// whose value the const fixpoint calculates later (#5767). Only the conversions bound outside an explicit
    /// `unchecked` context are recorded, so each check keeps its own overflow context.
    /// @returns The recording of an enclosing initializer, to give to (cref:EndDeferredFloatingConstantChecks).
    func BeginDeferredFloatingConstantChecks() List[(Location TextLocation, Conversion BoundConversionExpression)]? {
        let previous = deferredFloatingConstantChecks
        deferredFloatingConstantChecks = List[(Location TextLocation, Conversion BoundConversionExpression)]()
        return previous
    }

    /// Stops the recording that (cref:BeginDeferredFloatingConstantChecks) started.
    /// @param previous The value that (cref:BeginDeferredFloatingConstantChecks) returned.
    /// @returns The deferred checks, in binding order.
    func EndDeferredFloatingConstantChecks(
        previous List[(Location TextLocation, Conversion BoundConversionExpression)]?
    ) ImmutableArray[(Location TextLocation, Conversion BoundConversionExpression)] {
        let checks = deferredFloatingConstantChecks
        deferredFloatingConstantChecks = previous
        return if checks == nil {
            ImmutableArray[(Location TextLocation, Conversion BoundConversionExpression)].Empty
        } else {
            checks.ToImmutableArray()
        }
    }

    /// Runs the GS0635 checks that (cref:EndDeferredFloatingConstantChecks) returned, after the const fixpoint
    /// calculated the values that their operands refer to.
    /// @param checks The deferred checks.
    func ReportDeferredFloatingConstantChecks(
        checks ImmutableArray[(Location TextLocation, Conversion BoundConversionExpression)]
    ) {
        for (location, conversion) in checks {
            TryReportOutOfRangeFloatingConstantConversion(location, conversion)
        }
    }

    internal func CaptureNarrowedValue(expression BoundExpression, syntax SyntaxNode) BoundExpression? {
        if expression is BoundBlockExpression block {
            if block.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultVar} &&
                resultVar.Name.StartsWith("<blockResult", StringComparison.Ordinal) {
                var captured BoundExpression? = nil
                let _ = RewriteCleanupBlockExpression(
                    block,
                    resultVar,
                    (initializer BoundExpression) -> {
                        captured = CaptureNarrowedValue(initializer, initializer.Syntax ?? syntax)
                        return initializer
                    }
                )
                return captured
            }
            return CaptureNarrowedValue(block.Expression, block.Expression.Syntax ?? syntax)
        }
        if binderCtx.TryGetNarrowedAccessPath(expression, out _, out _) {
            return expression
        }
        var path AccessPath? = nil
        if expression is BoundVariableExpression variable {
            path = AccessPath.ForVariable(variable.Variable)
        } else {
            let _ = SmartCastStability.TryGetStableMemberPath(expression, out path, out _)
        }
        return if path != nil && wasNarrowedBeforeBackwardJump?.Invoke(expression.Syntax ?? syntax, path) == true {
            expression
        } else {
            default(BoundExpression?)
        }
    }

    /// Resolves block tails and captured tuple element reads at the consumer's target type.
    /// Replaces a narrowed member read with its declared read when the conversion to [`target`](paramref)
    /// does not need the narrowing (cref:TryRecoverDeclaredMemberRead).
    /// @param diagnosticLocation The location of the use.
    /// @param expression The value.
    /// @param target The conversion target.
    /// @param allowExplicit Whether explicit element conversions are allowed.
    /// @param capturedRead The read captured when a tuple element bound.
    /// @returns The value, with the declared read when it replaces the narrowed read.
    func ResolveNarrowedValue(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        target TypeSymbol?,
        allowExplicit bool = false,
        capturedRead BoundExpression? = nil
    ) BoundExpression {
        if expression is BoundBlockExpression block {
            if block.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultVar} &&
                resultVar.Name.StartsWith("<blockResult", StringComparison.Ordinal) {
                if TryResolveCleanupBlockValue(
                    diagnosticLocation,
                    block.Statements,
                    resultVar,
                    target,
                    allowExplicit,
                    capturedRead,
                    out var rewrittenStatements,
                    out var newResultVar
                ) {
                    return BoundBlockExpression(
                        block.Syntax,
                        rewrittenStatements,
                        BoundVariableExpression(block.Expression.Syntax, newResultVar!!)
                    )
                }
                // Cleanup already saved the value. Do not read its source again after cleanup.
                return expression
            }
            let recoveredTail = ResolveNarrowedValue(
                diagnosticLocation,
                block.Expression,
                target,
                allowExplicit,
                capturedRead
            )
            if !object.ReferenceEquals(recoveredTail, block.Expression) {
                return BoundBlockExpression(block.Syntax, block.Statements, recoveredTail)
            }
            return expression
        }
        if capturedRead != nil {
            return BindConversion(
                capturedRead.Syntax?.Location ?? diagnosticLocation,
                capturedRead,
                target,
                allowExplicit
            )
        }
        if expression is BoundTupleLiteralExpression literal &&
            ExpressionBinder.GetTargetTupleType(target) is {} targetTuple &&
            literal.TupleType.Arity == targetTuple.Arity &&
            (
                Conversion.Classify(literal.TupleType, targetTuple).IsImplicit ||
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(literal.TupleType, targetTuple)
            ) {
            var rewritten ImmutableArray[BoundExpression].Builder? = nil
            var consumedCaptures = false
            for var index = 0; index < literal.Elements.Length; index++ {
                let original = literal.Elements[index]
                let read = if literal.NarrowedElementReads.IsDefaultOrEmpty {
                    default(BoundExpression?)
                } else {
                    literal.NarrowedElementReads[index]
                }
                consumedCaptures = consumedCaptures || read != nil
                let resolved = ResolveNarrowedValue(
                    diagnosticLocation,
                    original,
                    targetTuple.ElementTypes[index],
                    allowExplicit,
                    read
                )
                if resolved.Type == TypeSymbol.Error {
                    return BoundErrorExpression(literal.Syntax)
                }
                if !object.ReferenceEquals(original, resolved) && rewritten == nil {
                    rewritten = ImmutableArray.CreateBuilder[BoundExpression](literal.Elements.Length)
                    for var previous = 0; previous < index; previous++ {
                        rewritten.Add(literal.Elements[previous])
                    }
                }
                rewritten?.Add(resolved)
            }
            if rewritten != nil || consumedCaptures {
                let elements = rewritten?.MoveToImmutable() ?? literal.Elements
                let tupleType = TupleTypeSymbol.Get(
                    elements.Select((element BoundExpression) -> element.Type).ToImmutableArray(),
                    literal.TupleType.ElementNames
                )
                // A committed conversion must not replay the element's captured source.
                return BoundTupleLiteralExpression(literal.Syntax, tupleType, elements)
            }
            return expression
        }
        if !binderCtx.TryGetNarrowedAccessPath(expression, out var path, out var narrowedType) {
            return expression
        }
        let narrowedPath = Invariant.Required(path, "a narrowed conversion has an access path", expression: "path")
        let narrowedSourceType = Invariant.Required(
            narrowedType,
            "a narrowed conversion has a narrowed type",
            expression: "narrowedType"
        )
        if TryRecoverDeclaredMemberRead(expression, narrowedPath, narrowedSourceType, target, out var declaredRead) {
            return declaredRead
        }
        return expression
    }

    private func TryResolveCleanupBlockValue(
        diagnosticLocation TextLocation,
        statements ImmutableArray[BoundStatement],
        resultVar LocalVariableSymbol,
        target TypeSymbol?,
        allowExplicit bool,
        capturedRead BoundExpression?,
        out rewritten ImmutableArray[BoundStatement],
        out newResultVar LocalVariableSymbol?
    ) bool {
        let builder = ImmutableArray.CreateBuilder[BoundStatement](statements.Length)
        newResultVar = nil
        var changed = false
        for stmt in statements {
            if !changed &&
                stmt is BoundVariableDeclaration decl &&
                object.ReferenceEquals(decl.Variable, resultVar) &&
                decl.Initializer is {} initializer {
                let recoveredInit = ResolveNarrowedValue(
                    diagnosticLocation,
                    initializer,
                    target,
                    allowExplicit,
                    capturedRead
                )
                if !object.ReferenceEquals(recoveredInit, initializer) {
                    let updatedVar = LocalVariableSymbol(
                        resultVar.Name,
                        resultVar.IsReadOnly,
                        recoveredInit.Type ?? TypeSymbol.Error
                    ){CallableParameterNameTree = StatementBinder.BuildCallableParameterNameTree(recoveredInit)}
                    newResultVar = updatedVar
                    builder.Add(BoundVariableDeclaration(decl.Syntax, updatedVar, recoveredInit))
                    changed = true
                    continue
                }
            } else if !changed &&
                stmt is BoundBlockStatement innerBlock &&
                TryResolveCleanupBlockValue(
                    diagnosticLocation,
                    innerBlock.Statements,
                    resultVar,
                    target,
                    allowExplicit,
                    capturedRead,
                    out var innerStatements,
                    out newResultVar
                ) {
                builder.Add(BoundBlockStatement(innerBlock.Syntax, innerStatements))
                changed = true
                continue
            } else if !changed &&
                stmt is BoundTryStatement tryStmt &&
                tryStmt.TryBlock is BoundBlockStatement tryBlock &&
                TryResolveCleanupBlockValue(
                    diagnosticLocation,
                    tryBlock.Statements,
                    resultVar,
                    target,
                    allowExplicit,
                    capturedRead,
                    out var tryStatements,
                    out newResultVar
                ) {
                builder.Add(
                    BoundTryStatement(
                        tryStmt.Syntax,
                        BoundBlockStatement(tryBlock.Syntax, tryStatements),
                        tryStmt.CatchClauses,
                        tryStmt.FinallyBlock
                    )
                )
                changed = true
                continue
            }
            builder.Add(stmt)
        }
        rewritten = if changed { builder.MoveToImmutable() } else { statements }
        return changed
    }

    private func BindConversionCore(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        type TypeSymbol?,
        allowExplicit bool,
        callParameter ParameterSymbol?,
        trackNarrowing bool,
        rejection(Call CallExpressionSyntax, Candidate object)? = nil
    ) BoundExpression {
        var expression = expression
        var type = ConversionMetadataHelpers.CanonicalizeValueNullable(type)
        if expression.Type != nil &&
            !expression.Type.IsStatedNullable &&
            ConversionMetadataHelpers.TryGetValueNullableUnderlying(expression.Type, out _) &&
            type != nil &&
            type != TypeSymbol.Error &&
            !Conversion.Classify(expression.Type, type).IsIdentity {
            let canonicalSource = ConversionMetadataHelpers.CanonicalizeValueNullable(expression.Type)!!
            expression = BoundConversionExpression(expression.Syntax, canonicalSource, expression)
        }
        if (callParameter == nil || callParameter.RefKind == RefKind.None) && type is PointerTypeSymbol {
            binderCtx.RecordPointerEscapedArgument(expression)
        }
        if type != nil &&
            NativeProtocolOperations.GetProtocol(type) != nil &&
            expression.Type != type &&
            expression.Type != TypeSymbol.Error {
            return bindNativeProtocolConversion(diagnosticLocation, expression, type)
        }
        // Issue #5603: the decision is shared with the deferred conversion of an inferred lambda result. Issue #5613:
        // a branch value converts to the common type without it, because the branch decided it where the read binds.
        if trackNarrowing {
            expression = ResolveNarrowedValue(diagnosticLocation, expression, type, allowExplicit)
        }
        if NativeSliceTypes.HaveIncompatibleElements(expression.Type, type) ||
            ManagedReferenceTypes.HaveIncompatibleElements(expression.Type, type!!) {
            Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type!!)
            return BoundErrorExpression(expression.Syntax)
        }
        // Issue #1238: a deferred target-typed conditional/if/switch argument
        // placeholder (a BoundErrorExpression retaining the branchy syntax,
        // produced when the branches could not unify without a target type).
        // Re-bind the retained syntax against the now-known target so each
        // branch is target-typed (e.g. a `nil` arm widens to the parameter's
        // nullable type). When the target is missing/in error, re-bind without
        // a target so the original no-common-type diagnostic — suppressed at the
        // deferral point — surfaces. This is the central finalization path that
        // covers every call/constructor argument site routed through
        // BindConversion.
        if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(expression, out var branchySyntax) {
            let syntaxToBind ExpressionSyntax = branchySyntax
            let rebind() -> BoundExpression = () -> if type == nil ||
                type == TypeSymbol.Error ||
                type == TypeSymbol.Void {
                bindExpression(syntaxToBind)
            } else {
                bindExpressionWithTargetType(syntaxToBind, type)
            }
            return if rebindDeferredArgumentWithSnapshot != nil {
                rebindDeferredArgumentWithSnapshot(syntaxToBind, rebind)
            } else {
                rebind()
            }
        }
        if (
            expression is BoundBinaryExpression ||
                expression is BoundConditionalExpression ||
                expression is BoundBlockExpression ||
                expression is BoundSwitchExpression
        ) &&
            type != nil &&
            type != TypeSymbol.Error &&
            type != TypeSymbol.Void &&
            !TypeSymbol.ContainsTypeParameter(type) &&
            expression.Type != TypeSymbol.Error &&
            expression.Type != type &&
            Conversion.Classify(expression.Type, type).IsImplicit &&
            RetargetSiblingDefault(expression, type) is {} retargeted {
            return retargeted
        }
        // Issue #1018: a throw-expression has the bottom (`never`) type and is
        // implicitly convertible to any target. Return it unwrapped — there is
        // no value to convert, and wrapping it in a BoundConversionExpression
        // would emit a bogus cast after the CIL `throw`.
        if expression.Type == TypeSymbol.Never {
            return expression
        }
        if type != nil &&
            type != TypeSymbol.Error &&
            type != TypeSymbol.Void &&
            !TypeSymbol.ContainsNeverType(type) &&
            TypeSymbol.ContainsNeverType(expression.Type) {
            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type, out _) &&
                !(type.StripToBareShape() is TupleTypeSymbol) {
                let materialized = TypeSymbol.MaterializeNeverFunctionReturns(expression.Type)
                if !object.ReferenceEquals(materialized, expression.Type) &&
                    !object.ReferenceEquals(materialized, type) {
                    expression = BindConversion(
                        diagnosticLocation,
                        expression,
                        materialized,
                        allowExplicit,
                        callParameter,
                        trackNarrowing
                    )
                }
            }
            if expression is BoundDefaultExpression neverDefault {
                return BoundDefaultExpression(neverDefault.Syntax, type)
            }
            if expression is BoundConversionExpression neverConversion {
                return BindConversion(
                    diagnosticLocation,
                    neverConversion.Expression,
                    type,
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
            }
            if expression.Type is TupleTypeSymbol &&
                type != nil &&
                type.TryGetStatedNullableUnderlying(out var typeUnderlying) &&
                typeUnderlying is TupleTypeSymbol targetTuple {
                let convertedTuple = BindConversion(
                    diagnosticLocation,
                    expression,
                    targetTuple,
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
                return BoundConversionExpression(nil, type, convertedTuple, binderCtx.IsCheckedContext)
            }
            if expression is BoundUnaryExpression neverAssertion &&
                neverAssertion.Op.Kind == BoundUnaryOperatorKind.NullAssertion {
                let convertedOperand = BindConversion(
                    diagnosticLocation,
                    neverAssertion.Operand,
                    NullableTypeSymbol.Get(type),
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
                if BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, convertedOperand.Type) is {} rebuiltOp {
                    return BoundUnaryExpression(
                        neverAssertion.Syntax,
                        rebuiltOp,
                        convertedOperand,
                        neverAssertion.IsChecked
                    ){
                        IsConversionUnwrap = neverAssertion.IsConversionUnwrap,
                        IsNarrowingUnwrap = neverAssertion.IsNarrowingUnwrap
                    }
                }
            }
            if expression is BoundBinaryExpression neverCoalesce &&
                neverCoalesce.Op.Kind == BoundBinaryOperatorKind.NullCoalesce {
                let convertedLeft = BindConversion(
                    diagnosticLocation,
                    neverCoalesce.Left,
                    NullableTypeSymbol.Get(type),
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
                let convertedRight = BindConversion(
                    diagnosticLocation,
                    neverCoalesce.Right,
                    type,
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
                return BoundBinaryExpression(
                    neverCoalesce.Syntax,
                    convertedLeft,
                    BoundBinaryOperator.MakeNullCoalesce(convertedLeft.Type, convertedRight.Type, type),
                    convertedRight,
                    neverCoalesce.IsChecked
                )
            }
            if expression is BoundBlockExpression neverBlock {
                return ConvertNeverBlockExpression(
                    neverBlock,
                    diagnosticLocation,
                    type,
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
            }
            if expression is BoundConditionalExpression neverConditional {
                return BoundConditionalExpression(
                    neverConditional.Syntax,
                    neverConditional.Condition,
                    BindConversion(
                        diagnosticLocation,
                        neverConditional.WhenTrue,
                        type,
                        allowExplicit,
                        callParameter,
                        trackNarrowing
                    ),
                    BindConversion(
                        diagnosticLocation,
                        neverConditional.WhenFalse,
                        type,
                        allowExplicit,
                        callParameter,
                        trackNarrowing
                    ),
                    type
                )
            }
            if expression is BoundSwitchExpression neverSwitch {
                let convertedArms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](neverSwitch.Arms.Length)
                for arm in neverSwitch.Arms {
                    convertedArms.Add(
                        BoundSwitchExpressionArm(
                            arm.Syntax,
                            arm.Pattern,
                            arm.Guard,
                            BindConversion(
                                diagnosticLocation,
                                arm.Result,
                                type,
                                allowExplicit,
                                callParameter,
                                trackNarrowing
                            )
                        )
                    )
                }
                return BoundSwitchExpression(
                    neverSwitch.Syntax,
                    neverSwitch.Discriminant,
                    convertedArms.MoveToImmutable(),
                    type
                )
            }
        }
        if type != nil &&
            type != TypeSymbol.Error &&
            type != TypeSymbol.Void &&
            !object.ReferenceEquals(expression.Type, type) &&
            (
                (
                    expression.Type.StripToBareShape() is FunctionTypeSymbol &&
                        DelegateRefKindUtilities.HasNonNoneSourceParameterRefKinds(expression)
                ) ||
                    CanAdaptSynthesizedRefDelegateValue(expression, type)
            ) {
            if expression is BoundConversionExpression{
                Type: DelegateTypeSymbol{Declaration: nil},
                Expression: {} innerRefExpr
            } {
                return BindConversion(
                    diagnosticLocation,
                    innerRefExpr,
                    type,
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
            }
            if expression is BoundBlockExpression refBlock {
                return ConvertNeverBlockExpression(
                    refBlock,
                    diagnosticLocation,
                    type,
                    allowExplicit,
                    callParameter,
                    trackNarrowing
                )
            }
            if expression is BoundConditionalExpression refConditional {
                return BoundConditionalExpression(
                    refConditional.Syntax,
                    refConditional.Condition,
                    BindConversion(
                        diagnosticLocation,
                        DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(refConditional.WhenTrue, this),
                        type,
                        allowExplicit,
                        callParameter,
                        trackNarrowing
                    ),
                    BindConversion(
                        diagnosticLocation,
                        DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(refConditional.WhenFalse, this),
                        type,
                        allowExplicit,
                        callParameter,
                        trackNarrowing
                    ),
                    type
                )
            }
            if expression is BoundSwitchExpression refSwitch {
                let convertedArms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](refSwitch.Arms.Length)
                for arm in refSwitch.Arms {
                    convertedArms.Add(
                        BoundSwitchExpressionArm(
                            arm.Syntax,
                            arm.Pattern,
                            arm.Guard,
                            BindConversion(
                                diagnosticLocation,
                                DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(arm.Result, this),
                                type,
                                allowExplicit,
                                callParameter,
                                trackNarrowing
                            )
                        )
                    )
                }
                return BoundSwitchExpression(
                    refSwitch.Syntax,
                    refSwitch.Discriminant,
                    convertedArms.MoveToImmutable(),
                    type
                )
            }
        }
        // ADR-0100 / issue #795: a typeless bare-`default` placeholder
        // (produced by ExpressionBinder.BindDefaultExpression when the
        // syntax has no type-clause) takes its concrete type from the
        // target. When the target is missing or itself in error, surface
        // GS0362 instead of the generic "cannot convert ? → ?"
        // diagnostic. The explicit `default(T)` form is already typed and
        // flows through the regular conversion machinery below.
        if expression is BoundDefaultExpression placeholderDefault {
            let barePlaceholder DefaultExpressionSyntax? = placeholderDefault.Syntax as DefaultExpressionSyntax
            if placeholderDefault.Type == TypeSymbol.Error &&
                barePlaceholder != nil &&
                barePlaceholder.TypeClause == nil {
                if type == nil || type == TypeSymbol.Error {
                    Diagnostics.ReportBareDefaultNoTargetType(barePlaceholder.DefaultKeyword.Location)
                    return BoundErrorExpression(barePlaceholder)
                }
                return BoundDefaultExpression(barePlaceholder, type)
            }
        }
        // An error target already has its own declaration/type diagnostic.
        // Leave targetless inference to the declaration binder's dedicated
        // GS0582 path instead of cascading here.
        if type == TypeSymbol.Error &&
            (expression is BoundMethodGroupExpression || expression is BoundClrMethodGroupExpression) {
            return BoundErrorExpression(expression.Syntax)
        }
        if expression is BoundMethodGroupExpression userGroupWithoutDelegateTarget &&
            !(type is FunctionTypeSymbol) &&
            !(type is DelegateTypeSymbol) &&
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type!!, out _) {
            return MethodGroupDiagnostics.ReportRequiresTarget(
                Diagnostics,
                userGroupWithoutDelegateTarget,
                diagnosticLocation
            )
        }
        let methodGroupReceiver = switch expression {
            case userGroup is BoundMethodGroupExpression: userGroup.Receiver
            case clrGroup is BoundClrMethodGroupExpression: clrGroup.Receiver
            default: default(BoundExpression?)
        }
        let methodGroupReceiverType TypeSymbol? = if methodGroupReceiver?.Type is ByRefTypeSymbol byRefReceiver {
            byRefReceiver.PointeeType
        } else {
            methodGroupReceiver?.Type
        }
        if methodGroupReceiverType != nil && NativeProtocolSafety.ContainsSavedProtocol(methodGroupReceiverType) {
            Diagnostics.ReportNativeProtocol(
                diagnosticLocation,
                "native-bearing method-group export requires a separately admitted delegate contract"
            )
            return BoundErrorExpression(expression.Syntax)
        }
        if methodGroupReceiverType != nil && TypeSymbol.IsByRefLike(methodGroupReceiverType) {
            Diagnostics.ReportByRefLikeEscape(
                diagnosticLocation,
                methodGroupReceiverType,
                "be captured as a delegate target because that requires boxing the receiver"
            )
            return BoundErrorExpression(nil)
        }
        // Issue #337: a CLR member method group has no fixed type until the
        // target delegate signature drives overload selection. Resolve it here,
        // where the expected type is known, before classifying conversions.
        if expression is BoundClrMethodGroupExpression{ResolvedMethod: nil} clrMethodGroup {
            if !clrMethodGroup.PreferredGroups.IsDefaultOrEmpty {
                for preferred in clrMethodGroup.PreferredGroups {
                    let mark = Diagnostics.Count
                    var ambiguous = false
                    let MarkAmbiguous = () -> {
                        ambiguous = true
                    }
                    let converted = switch preferred {
                        case imported is BoundClrMethodGroupExpression:
                        BindClrMethodGroupConversion(diagnosticLocation, imported, type!!, MarkAmbiguous)
                        case source is BoundMethodGroupExpression:
                        BindUserMethodGroupConversion(diagnosticLocation, source, type!!, MarkAmbiguous)
                        default: BoundErrorExpression(nil)
                    }
                    if ambiguous || (converted is not BoundErrorExpression && !Diagnostics.HasErrorSince(mark)) {
                        return converted
                    }
                    Diagnostics.TruncateTo(mark)
                }
            }
            return BindClrMethodGroupConversion(diagnosticLocation, clrMethodGroup, type!!)
        }
        // ADR-0063 §9: a user-function method group with multiple candidates
        // resolves here against the target delegate/function-type signature.
        // Issue #3505: an ALREADY-resolved group whose function type differs
        // from a native function-type target re-resolves here too, so a
        // reference-variant slot binds the delegate AT the target type — the
        // fall-through path would wrap it in a delegate-to-delegate variance
        // conversion the emitter cannot express.
        // Owner-aware groups retain natural typing. A callable target still selects their physical signature.
        if expression is BoundMethodGroupExpression userMethodGroup &&
            (
                userMethodGroup.FunctionType == nil ||
                    (
                        userMethodGroup.StaticOwnerType != nil &&
                            !userMethodGroup.HasTargetDelegateType &&
                            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type!!, out _)
                    ) ||
                    userMethodGroup.Function?.ReturnRefKind != RefKind.None ||
                    HasByRefDelegateReturn(type!!) ||
                    (
                        type is FunctionTypeSymbol targetFn &&
                            HasReferenceVariantSlotMismatch(userMethodGroup.FunctionType, targetFn)
                    )
            ) {
            return BindUserMethodGroupConversion(diagnosticLocation, userMethodGroup, type!!)
        }
        if (
            TryGetOpenNilLambda(expression, type, out var nilLambda, out _) ||
                TryClassifyNestedNilLambda(expression, type, out nilLambda) == true
        ) &&
            nilLambda != nil {
            let active = nilLambdaRebinds ?? HashSet[LambdaExpressionSyntax]()
            nilLambdaRebinds = active
            if !active.Add(nilLambda) {
                Diagnostics.ReportCannotConvert(nilLambda.Location, expression.Type, type!!)
                return BoundErrorExpression(nilLambda)
            }
            try {
                return bindExpressionWithTargetType(nilLambda, type!!)
            } finally {
                active.Remove(nilLambda)
            }
        }
        if type != nil && RejectUntargetedLambdaResult(expression, type) {
            return BoundErrorExpression(nil)
        }
        if expression is BoundFunctionLiteralExpression expressionTreeLiteral &&
            MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(type, out var expressionTreeDelegateType) {
            if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(
                expressionTreeDelegateType,
                out var expressionTreeTargetFunction
            ) {
                Diagnostics.ReportExpressionTreeTargetMustBeDelegate(diagnosticLocation, type!!)
                return BoundErrorExpression(nil)
            }
            if expressionTreeLiteral.FunctionType is FunctionTypeSymbol boundShape &&
                !CallBindingHandleQueries.HasExactExpressionTreeInputs(
                    expressionTreeLiteral,
                    boundShape,
                    expressionTreeTargetFunction
                ) {
                Diagnostics.ReportCannotConvert(diagnosticLocation, boundShape, type!!)
                return BoundErrorExpression(expressionTreeLiteral.Syntax)
            }
            // Issue #3518/#6764: expression-tree returns initially retain a lambda's
            // natural body shape. When the return needs an implicit conversion that
            // changes the value's representation (numeric, nullable, boxing or
            // user-defined), rebind against the target, as the delegate path does,
            // so the body carries the conversion (`Expression.Convert`). A reference
            // upcast keeps the natural body, as in C#.
            if expressionTreeLiteral.Syntax is LambdaExpressionSyntax lambdaSyntax &&
                expressionTreeLiteral.FunctionType is FunctionTypeSymbol sourceFunction &&
                sourceFunction.ReturnType != TypeSymbol.Error &&
                (
                    RequiresExpressionTreeReturnConversion(
                        sourceFunction.ReturnType,
                        expressionTreeTargetFunction.ReturnType
                    ) ||
                        HasNarrowedLambdaReturns(
                            expressionTreeLiteral,
                            sourceFunction,
                            expressionTreeTargetFunction,
                            type!!
                        ) ||
                        (
                            expressionTreeTargetFunction.ReturnType == TypeSymbol.Void &&
                                sourceFunction.ReturnType != TypeSymbol.Void &&
                                lambdaSyntax.Body is not ParenthesizedExpressionSyntax &&
                                AssignmentTargetSyntaxFacts.IsCallResult(lambdaSyntax.Body)
                        )
                ) {
                let active = expressionTreeReturnRebinds ?? HashSet[LambdaExpressionSyntax]()
                expressionTreeReturnRebinds = active
                if !active.Add(lambdaSyntax) {
                    Diagnostics.ReportCannotConvert(
                        lambdaSyntax.Body.Location,
                        sourceFunction.ReturnType,
                        expressionTreeTargetFunction.ReturnType
                    )
                    return BoundErrorExpression(lambdaSyntax)
                }
                try {
                    return bindExpressionWithTargetType(lambdaSyntax, type!!)
                } finally {
                    active.Remove(lambdaSyntax)
                }
            }
            if expressionTreeLiteral.FunctionType is FunctionTypeSymbol treeFunction &&
                treeFunction.ReturnType != TypeSymbol.Error &&
                expressionTreeTargetFunction.ReturnType != TypeSymbol.Void &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    treeFunction.ReturnType,
                    expressionTreeTargetFunction.ReturnType
                ) &&
                !Conversion.IsRepresentationPreservingImplicit(
                    treeFunction.ReturnType,
                    expressionTreeTargetFunction.ReturnType
                ) {
                let location = (expressionTreeLiteral.Syntax as LambdaExpressionSyntax)?.Body.Location ??
                    diagnosticLocation
                Diagnostics.ReportCannotConvert(
                    location,
                    treeFunction.ReturnType,
                    expressionTreeTargetFunction.ReturnType
                )
                return BoundErrorExpression(expressionTreeLiteral.Syntax)
            }
            ExpressionTreeRestrictionValidator.Validate(expressionTreeLiteral, type!!, Diagnostics)
            let bodyFunction = expressionTreeLiteral.BodyBindingFunction ?? expressionTreeLiteral.Function
            bodyFunction.IsExpressionTreeBody = true
            return BoundConversionExpression(nil, type!!, expressionTreeLiteral)
        }
        if type != nil && MemberLookup.HasExpressionTreeRepresentationMismatch(expression.Type, type) {
            if TryBindExpressionTreeTupleArgument(expression, type, out var tuple) {
                return tuple
            }
            Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type)
            return BoundErrorExpression(expression.Syntax)
        }
        if RequiresRuntimeDelegateReturnValidation(expression, type, out var runtimeLambdaSyntax) {
            return bindExpressionWithTargetType(runtimeLambdaSyntax, type!!)
        }
        if expression is BoundFunctionLiteralExpression refUpcastLiteral &&
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type!!, out _) &&
            !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(type!!, out _) &&
            TypeSymbol.MaterializeNeverFunctionReturns(
                refUpcastLiteral.FunctionType
            ) is FunctionTypeSymbol materializedRefUpcastFnType &&
            binderCtx.RootScope.TryGetSynthesizedRefDelegateForLiteral(
                refUpcastLiteral.Function,
                materializedRefUpcastFnType.ReturnType
            ) is {} synthesizedRefUpcastDelegate {
            expression = BindConversion(
                diagnosticLocation,
                refUpcastLiteral,
                synthesizedRefUpcastDelegate,
                allowExplicit,
                callParameter,
                trackNarrowing: false
            )
        }
        if expression is BoundFunctionLiteralExpression refContractLiteral {
            GetMethodGroupTargetRefKinds(
                type!!,
                refContractLiteral.Function.Parameters.Length,
                out var targetReturnKind
            )
            if refContractLiteral.Function.ReturnRefKind != targetReturnKind {
                Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type!!)
                return BoundErrorExpression(expression.Syntax)
            }
        }
        if HasDelegateParameterRefKindMismatch(type!!, expression) {
            if callParameter == nil {
                Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type!!)
            } else {
                ReportCallArgumentConversionFailure(
                    diagnosticLocation,
                    callParameter,
                    type!!,
                    expression.Type,
                    rejection
                )
            }
            return BoundErrorExpression(expression.Syntax)
        }
        var resolvedUserMethodGroup BoundMethodGroupExpression? = expression as BoundMethodGroupExpression
        let isUserMethodGroupSource = resolvedUserMethodGroup != nil
        if resolvedUserMethodGroup != nil && !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(type, out _) {
            resolvedUserMethodGroup = BoundMethodGroupExpression(
                resolvedUserMethodGroup.Syntax,
                resolvedUserMethodGroup.Receiver,
                Invariant.Required(
                    resolvedUserMethodGroup.Function,
                    "a resolved method group has a function",
                    expression: "resolvedUserMethodGroup.Function"
                ),
                Invariant.Required(
                    resolvedUserMethodGroup.FunctionType,
                    "a resolved method group has a function type",
                    expression: "resolvedUserMethodGroup.FunctionType"
                ),
                resolvedUserMethodGroup.StaticOwnerType,
                resolvedUserMethodGroup.MethodTypeArguments
            ){ForceNonVirtualDispatch = resolvedUserMethodGroup.ForceNonVirtualDispatch, HasTargetDelegateType = true}
            expression = this.createUserMethodGroupAdapter(resolvedUserMethodGroup)
        }
        if type != nil &&
            expression is BoundFunctionLiteralExpression nullableResultLiteral &&
            TryGetFunctionLiteralValueReturnLift(nullableResultLiteral, type, out var liftedResultTarget) {
            expression = createErasedFunctionLiteralAdapter(nullableResultLiteral, liftedResultTarget, true)
        }
        if expression is BoundFunctionLiteralExpression &&
            expression.Type != nil &&
            type != nil &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type, out _) &&
            !Conversion.HaveCompatibleOptionalContracts(expression.Type, type) {
            Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type)
            return BoundErrorExpression(expression.Syntax)
        }
        if !isUserMethodGroupSource &&
            expression is BoundFunctionLiteralExpression literal &&
            literal.FunctionType is FunctionTypeSymbol sourceFunction &&
            sourceFunction.ReturnType != TypeSymbol.Error &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(type!!, out var targetFunctionType) &&
            targetFunctionType.ReturnType != TypeSymbol.Error &&
            RequiresLiteralDelegateAdapter(literal, targetFunctionType) {
            if (sourceFunction.ReturnType == TypeSymbol.Void && targetFunctionType.ReturnType != TypeSymbol.Void) ||
                LambdaBinder.IsUnadaptedAsyncVoidLiteral(literal, targetFunctionType) ||
                !AreRuntimeDelegateParametersCompatible(literal, sourceFunction, targetFunctionType) {
                if callParameter == nil {
                    Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type!!)
                } else {
                    ReportCallArgumentConversionFailure(
                        diagnosticLocation,
                        callParameter,
                        type!!,
                        expression.Type,
                        rejection
                    )
                }
                return BoundErrorExpression.WithFailedOperands(expression)
            }
            let mark = Diagnostics.Count
            let adapted = createErasedFunctionLiteralAdapter(
                literal,
                targetFunctionType,
                !TypeSymbol.ContainsTypeParameter(targetFunctionType.ReturnType)
            )
            if Diagnostics.HasErrorSince(mark) {
                if literal.Syntax is FunctionLiteralExpressionSyntax {
                    Diagnostics.TruncateTo(mark)
                    if callParameter == nil {
                        Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, type!!)
                    } else {
                        ReportCallArgumentConversionFailure(
                            diagnosticLocation,
                            callParameter,
                            type!!,
                            expression.Type,
                            rejection
                        )
                    }
                }
                return BoundErrorExpression.WithFailedOperands(expression)
            }
            expression = adapted
        }
        // Issues #3518/#4741: lift a same-compilation value conversion S -> T
        // to S? -> T?, including reference results. The conversion node owns
        // the effective result type and the shared null-bypass decision.
        if expression.Type.IsStatedNullable &&
            TryResolveLiftedUserDefinedSymbolConversion(
                expression.Type,
                type!!,
                allowExplicit,
                out var liftedMethod,
                out var liftedOwner
            ) {
            return BoundClrConversionCallExpression(nil, expression, liftedMethod, liftedOwner, type!!)
        }
        var conversion = Conversion.Classify(expression.Type, type!!)
        if !conversion.IsImplicit &&
            expression.Type is TypeParameterSymbol tpSource &&
            type?.IsStatedNullable != true &&
            !(type is TypeParameterSymbol) &&
            (
                ExpressionBinder.IsProvenNonNullTypeParameterExpression(expression) ||
                    (
                        SmartCastStability.TryGetStableMemberPath(expression, out var memberPath, out _) &&
                            memberPath != nil &&
                            binderCtx.NarrowedVariables.Query(memberPath) != nil
                    )
            ) &&
            Conversion.Classify(tpSource, NullableTypeSymbol.Get(type!!)).IsImplicit {
            conversion = Conversion.Implicit
        }
        conversion = ClassifyConvertedDelegate(expression, type!!, conversion)
        if isUserMethodGroupSource &&
            !conversion.IsImplicit &&
            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(expression.Type, type) {
            conversion = Conversion.None
        }
        if !conversion.Exists &&
            allowExplicit &&
            !isUserMethodGroupSource &&
            (
                (
                    Conversion.HasCheckedReferenceConversion(expression.Type, type) &&
                        Conversion.ChecksFunctionValueDelegate(expression.Type, type!!)
                ) ||
                    Conversion.HasExplicitNullableValueUnwrap(expression.Type, type)
            ) {
            conversion = Conversion.Explicit
        }
        // Issue #1183: C# §10.2.11 implicit constant expression conversion.
        // A *constant* integer expression (an integer literal, or unary +/-
        // applied to one) whose value lies within the target integer type's
        // range converts implicitly — no cast required — even when the
        // type-pair classification above is only an explicit (narrowing)
        // conversion (e.g. `uint8 x = 42`, `int16 s = 100`, `int8 a = -5`).
        // The value is re-materialised as a literal of EXACTLY the target type
        // (so emit produces a correctly-typed constant). Out-of-range constants
        // are NOT adapted (TryAdaptIntegerLiteral fails), so they keep flowing
        // through the explicit-only path below and remain an error unless an
        // explicit cast is requested. Identity/already-implicit (widening)
        // conversions are left untouched so existing behaviour is preserved.
        if !conversion.IsImplicit &&
            ExpressionBinder.TryAdaptConstantInteger(expression, type, out var adaptedConstant, out var integerType) {
            // Adapt the constant before the ordinary value-nullable lift (#5414).
            return BindConversion(
                diagnosticLocation,
                BoundLiteralExpression.Adapt(expression.Syntax, adaptedConstant, integerType, expression),
                type,
                allowExplicit,
                callParameter
            )
        }
        // Issue #4350: a tuple literal can be contextually convertible even
        // when its natural tuple TYPE is not. Preserve the literal elements so
        // per-element binding can apply implicit constant narrowing before a
        // general tuple conversion would spill them into non-constant ItemN
        // reads. Identity tuple conversions (including label warnings) have
        // already returned above.
        if !conversion.Exists &&
            expression is BoundTupleLiteralExpression sourceTupleLiteral &&
            type is TupleTypeSymbol targetTupleLiteral &&
            sourceTupleLiteral.Elements.Length == targetTupleLiteral.Arity {
            return BindTupleConversion(
                diagnosticLocation,
                expression,
                sourceTupleLiteral.TupleType,
                targetTupleLiteral,
                allowExplicit
            )
        }
        if !conversion.Exists {
            // Issue #3907: the target parameter is annotated `@AllowNull`, so
            // a `T?` argument is exactly what it declares itself willing to
            // receive. See AcceptsNilAnnotatedArgument for why this is
            // annotation-only and why it cannot reshape the emitted call.
            if AcceptsNilAnnotatedArgument(callParameter, expression.Type, type) {
                return expression
            }
            // Issue #1017: a user-defined conversion operator declared on a
            // same-package struct/class is modelled as a static op_Implicit /
            // op_Explicit FunctionSymbol — those types have no reflectible
            // ClrType during binding, so resolve them symbolically first.
            if TryResolveUserDefinedSymbolConversion(
                expression.Type,
                type,
                allowExplicit,
                out var userConvOp,
                out var userConvOwner
            ) {
                return BindUserDefinedSymbolConversion(
                    diagnosticLocation,
                    expression,
                    type!!,
                    userConvOp,
                    userConvOwner,
                    allowExplicit
                )
            }
            // Stream E: fall back to a user-defined op_Implicit (and
            // op_Explicit when allowed) on either source or target CLR type.
            // Issue #4350: a conversion between symbolic generics (`Span[T]` ->
            // `ReadOnlySpan[T]`) resolves on the open definition first; the
            // CLR branch below would pick the erased `<object>` operator.
            if TryResolveSymbolicImportedConversion(expression.Type, type, out var symbolicConvMethod, allowExplicit) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            expression.Type,
                            type!!,
                            symbolicConvMethod
                        )
                ) {
                return BoundClrConversionCallExpression(nil, expression, symbolicConvMethod, type!!)
            }
            if TryResolveMetadataImportedConversionMethod(
                expression.Type,
                type,
                allowExplicit,
                out var metaConvMethod
            ) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            expression.Type,
                            type!!,
                            metaConvMethod
                        )
                ) {
                return BoundClrConversionCallExpression(nil, expression, metaConvMethod, type!!)
            }
            if type != nil &&
                MetadataTypeSymbolQueries.HasLegacyClrType(expression.Type) &&
                MetadataTypeSymbolQueries.HasLegacyClrType(type) &&
                ClrOperatorResolution.TryResolveConversionForTypes(
                    expression.Type,
                    type,
                    allowExplicit,
                    out var convMethod,
                    out var isExplicit
                ) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            expression.Type,
                            type,
                            convMethod
                        )
                ) {
                return BoundClrConversionCallExpression(nil, expression, convMethod, type)
            }
            if UnionTypeOperations.TryResolveUnionConversion(
                expression.Type,
                type,
                expression,
                out var unionCase,
                out var unionStatus,
                out var targetUnionType,
                out var unionInfo,
                out var wrapUnionNullable,
                binderCtx.References
            ) &&
                unionCase != nil &&
                unionInfo != nil {
                return UnionTypeOperations.BindUnionConversion(
                    this,
                    diagnosticLocation,
                    expression,
                    type!!,
                    unionCase,
                    targetUnionType,
                    unionInfo,
                    wrapUnionNullable,
                    binderCtx.References
                )
            }
            if unionStatus == UnionConversionStatus.Ambiguous &&
                expression.Type is {} ambiguousSource &&
                type is {} ambiguousTarget {
                if callParameter == nil {
                    Diagnostics.ReportCannotConvert(diagnosticLocation, ambiguousSource, ambiguousTarget)
                } else {
                    ReportCallArgumentConversionFailure(
                        diagnosticLocation,
                        callParameter,
                        ambiguousTarget,
                        ambiguousSource
                    )
                }
                return if expression is BoundErrorExpression {
                    expression
                } else {
                    BoundErrorExpression.WithFailedOperands(expression)
                }
            }
            if expression.Type is {} sourceType &&
                type is {} targetType &&
                sourceType != TypeSymbol.Error &&
                targetType != TypeSymbol.Error {
                if !conversion.IsInvariantArgumentMismatch &&
                    !Conversion.HasIncompatibleCheckedDowncastView(sourceType, targetType) &&
                    (callParameter == nil || !Conversion.ShareImportedGenericDefinition(sourceType, targetType)) &&
                    !StructuralProjectionPlanner.TryCreate(
                        sourceType,
                        targetType,
                        strict: true,
                        explicitMemberNames: nil,
                        out _,
                        out var projectionFailure,
                        binderCtx.References
                    ) &&
                    !string.IsNullOrEmpty(projectionFailure) {
                    Diagnostics.ReportStructuralProjectionFailure(
                        diagnosticLocation,
                        sourceType,
                        targetType,
                        projectionFailure
                    )
                } else {
                    if callParameter == nil {
                        Diagnostics.ReportCannotConvert(diagnosticLocation, sourceType, targetType)
                    } else {
                        ReportCallArgumentConversionFailure(
                            diagnosticLocation,
                            callParameter,
                            targetType,
                            sourceType,
                            rejection
                        )
                    }
                }
            }
            return if expression is BoundErrorExpression {
                expression
            } else {
                BoundErrorExpression.WithFailedOperands(expression)
            }
        }
        if !allowExplicit && conversion.IsExplicit {
            // In implicit contexts targeting an imported union (such as `object` to `[Union] struct U(object)`
            // or `[Union] struct U<T>` declaring `implicit operator U<T>(T)`), an explicit-only standard unboxing
            // or downcast must not block a valid implicit operator or union conversion; explicit casts
            // (`allowExplicit == true`) continue to use the standard explicit conversion (#6366).
            if UnionTypeOperations.TryGetUnionType(type, out _, out _, out _, out _) &&
                TryApplyUserDefinedImplicitArgumentConversionCore(expression, type, out var implicitUnionConverted) {
                return implicitUnionConverted
            }
            if callParameter == nil {
                Diagnostics.ReportCannotConvertImplicitly(diagnosticLocation, expression.Type, type!!)
            } else {
                ReportCallArgumentConversionFailure(
                    diagnosticLocation,
                    callParameter,
                    type!!,
                    expression.Type,
                    rejection
                )
            }
        }
        if conversion.IsIdentity {
            // ADR-0172 (as amended by issue #3643): same-shape tuples
            // differing only in element names are identity-convertible.
            // Warn (GS0541) only when the source is a tuple LITERAL whose
            // explicit `name:` label disagrees with the name the target
            // declares at that position — mirroring C#'s CS8123. Converting
            // a named-tuple-typed VALUE to a differently-named target is
            // silent: names are metadata over the positional shape.
            if expression is BoundTupleLiteralExpression identityTupleLiteral &&
                expression.Type is TupleTypeSymbol identitySourceTuple &&
                type is TupleTypeSymbol identityTargetTuple &&
                !object.ReferenceEquals(identitySourceTuple, identityTargetTuple) {
                if identitySourceTuple.HasNames && identityTargetTuple.HasNames {
                    for var i = 0; i < identitySourceTuple.Arity; i++ {
                        let sourceName string? = identitySourceTuple.ElementNames[i]
                        let targetName string? = identityTargetTuple.ElementNames[i]
                        if sourceName != nil &&
                            targetName != nil &&
                            !string.Equals(sourceName, targetName, StringComparison.Ordinal) {
                            Diagnostics.ReportTupleElementNameMismatch(diagnosticLocation, sourceName, targetName)
                        }
                    }
                }
                if !object.ReferenceEquals(identitySourceTuple.WithoutNames(), identityTargetTuple.WithoutNames()) &&
                    identitySourceTuple.Arity == identityTargetTuple.Arity &&
                    ContainsTupleFunctionLiteral(identityTupleLiteral) {
                    return BindTupleConversion(
                        diagnosticLocation,
                        expression,
                        identitySourceTuple,
                        identityTargetTuple,
                        allowExplicit
                    )
                }
            }
            return expression
        }
        // ADR-0186 §4: the coercion check. `Conversion.Classify` already
        // decided whether this pairing is "a platform value into a
        // destination whose declared type is a non-null reference type", so
        // this site does not re-derive it — the one place the rule is stated
        // is the classifier, and every call site that funnels through
        // `BindConversion` (a declared-type `let`/`var`, a field or property
        // store, an array/slice element store, an `out`/`ref` target, a call
        // argument — INCLUDING an extension method's receiver, which is
        // argument 0 — a `return`, a `throw` operand, a `lock` subject and a
        // `foreach` source) inherits it for free.
        if conversion.RequiresPlatformNilCheck {
            return BindPlatformCoercionCheck(diagnosticLocation, expression, type!!)
        }
        // Issues #2732/#5400: extract the nullable value before conversion and async hoisting.
        // The shared unwrap throws InvalidOperationException for a missing value.
        if expression.Type.TryGetValueNullableUnderlying(out var sourceValueUnderlying) &&
            type?.IsStatedNullable != true &&
            !Conversion.IsReferenceLikeTarget(type!!) &&
            Conversion.ClassifyNonStructural(sourceValueUnderlying, type!!).Exists {
            let unwrap = Invariant.Required(
                BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, expression.Type),
                "nullable-to-underlying conversion has a bound bang-bang operator",
                expression: "BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, expression.Type)"
            )
            return BindConversion(
                diagnosticLocation,
                BoundUnaryExpression(nil, unwrap, expression){IsConversionUnwrap = true},
                type,
                allowExplicit: true,
                callParameter
            )
        }
        if conversion.IsStructuralProjection {
            if TryResolveUserDefinedSymbolConversion(
                expression.Type,
                type,
                allowExplicit,
                out var projectionUserConvOp,
                out var projectionUserConvOwner
            ) {
                return BindUserDefinedSymbolConversion(
                    diagnosticLocation,
                    expression,
                    type!!,
                    projectionUserConvOp,
                    projectionUserConvOwner,
                    allowExplicit
                )
            }
            if TryResolveSymbolicImportedConversion(
                expression.Type,
                type,
                out var projectionSymbolicConvMethod,
                allowExplicit
            ) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            expression.Type,
                            type!!,
                            projectionSymbolicConvMethod
                        )
                ) {
                return BoundClrConversionCallExpression(nil, expression, projectionSymbolicConvMethod, type!!)
            }
            if TryResolveMetadataImportedConversionMethod(
                expression.Type,
                type,
                allowExplicit,
                out var projectionMetaConvMethod
            ) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            expression.Type,
                            type!!,
                            projectionMetaConvMethod
                        )
                ) {
                return BoundClrConversionCallExpression(nil, expression, projectionMetaConvMethod, type!!)
            }
            if type != nil &&
                MetadataTypeSymbolQueries.HasLegacyClrType(expression.Type) &&
                MetadataTypeSymbolQueries.HasLegacyClrType(type) &&
                ClrOperatorResolution.TryResolveConversionForTypes(
                    expression.Type,
                    type,
                    allowExplicit,
                    out var projectionConvMethod,
                    out _
                ) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            expression.Type,
                            type,
                            projectionConvMethod
                        )
                ) {
                return BoundClrConversionCallExpression(nil, expression, projectionConvMethod, type)
            }
            if UnionTypeOperations.TryResolveUnionConversion(
                expression.Type,
                type,
                expression,
                out var projectionUnionCase,
                out _,
                out var projectionTargetUnionType,
                out var projectionUnionInfo,
                out var projectionWrapUnionNullable,
                binderCtx.References
            ) &&
                projectionUnionCase != nil &&
                projectionUnionInfo != nil {
                return UnionTypeOperations.BindUnionConversion(
                    this,
                    diagnosticLocation,
                    expression,
                    type!!,
                    projectionUnionCase,
                    projectionTargetUnionType,
                    projectionUnionInfo,
                    projectionWrapUnionNullable,
                    binderCtx.References
                )
            }
            // Issue #3218: a nullable annotation over a reference-like target
            // (e.g. an imported method's `System.Uri?` parameter) is
            // metadata-only — the projection constructs the bare underlying
            // type, and the `T → T?` widening is a representation-preserving
            // no-op both engines already lower. The planner itself only
            // understands concrete targets, so unwrap before planning and
            // re-wrap the projected value to keep the bound tree's type honest.
            // ADR-0186: a platform target (`Person!`, routine for a slot
            // declared in an ADR-0186 §9 oblivious scope) is unwrapped the
            // same way — the projected value is never nil.
            let projectionTargetType = if type != nil &&
                type.TryGetStatedNullableUnderlying(out var projectionNullableUnderlying) &&
                Conversion.IsReferenceLikeTarget(projectionNullableUnderlying) {
                projectionNullableUnderlying
            } else {
                (
                    if type != nil && type.TryGetPlatformUnderlying(out var projectionPlatformUnderlying) {
                        projectionPlatformUnderlying
                    } else {
                        Invariant.Required(
                            type,
                            "conversion targets are established before structural projection",
                            expression: "type"
                        )
                    }
                )
            }
            let projected = BindStructuralProjectionCore(
                diagnosticLocation,
                expression,
                projectionTargetType,
                strict: true,
                explicitValues: nil,
                explicitOrder: default(ImmutableArray[string]),
                constructionSyntax: nil
            )
            return if object.ReferenceEquals(projectionTargetType, type) || projected is BoundErrorExpression {
                projected
            } else {
                cast[BoundExpression](
                    BoundConversionExpression(
                        nil,
                        Invariant.Required(
                            type,
                            "conversion targets are established before structural projection",
                            expression: "type"
                        ),
                        projected
                    )
                )
            }
        }
        // Issue #367: a by-ref-like (`ref struct`) value boxes when converted to
        // a reference type (`object`, an interface, a delegate base, etc.), which
        // the CLR forbids. The `(string)span` form is excluded: it lowers to a
        // `ToString()` call rather than a box. Identity conversions (ref struct to
        // the same ref struct) already returned above.
        if TypeSymbol.IsByRefLike(expression.Type) &&
            type != TypeSymbol.String &&
            Conversion.IsReferenceLikeTarget(type!!) &&
            expression.Type != TypeSymbol.Error {
            Diagnostics.ReportByRefLikeEscape(
                diagnosticLocation,
                expression.Type,
                "be boxed or converted to the reference type '$type'"
            )
            return BoundErrorExpression(nil)
        }
        // Issue #4316: a `nil` from a block, a conditional, a switch or `??` converts at each result (see
        // `TryConvertEachResult`), so the effects before the `nil` still run.
        if expression.Type == TypeSymbol.Null &&
            TryConvertEachResult(diagnosticLocation, expression, type!!, allowExplicit) is {} convertedResults {
            return convertedResults
        }
        // Issue #504: lower `nil → Nullable<value-type>` to a
        // BoundDefaultExpression of the target Nullable<T>. Value-type
        // Nullable<T> is a CLR struct distinct from T; emitting `ldnull`
        // against a `valuetype System.Nullable<T>` slot produces invalid IL
        // ("Common Language Runtime detected an invalid program"). The
        // default-expression emit path materialises `default(Nullable<T>)`
        // via a pre-allocated `ldloca/initobj/ldloc` slot, which is the
        // verifiable representation of a missing-value Nullable<T>. The
        // reference-type Nullable<T> case (e.g. `nil → string?`) still
        // shares the CLR representation of `T` and is fine emitting `ldnull`,
        // so it continues through the normal BoundConversionExpression path
        // below.
        //
        // Issue #814 / ADR-0084 §L5: the same lowering also applies when the
        // underlying type is an open type parameter — for `[T struct]` the
        // representation is `Nullable<!!T>` (which requires `initobj`), and
        // for `[T class]` an open `T` slot is verifier-strict (the C#
        // compiler also emits `ldloca; initobj !!T` instead of `ldnull`
        // even with a `class` constraint, since `ldnull → !!T` is rejected
        // by ECMA-335 stack typing). Routing both constraint kinds through
        // BoundDefaultExpression produces uniformly verifiable IL.
        //
        // Issue #4027: the BARE (unwrapped) open type parameter needs exactly
        // the same lowering, and #814 reached only the `T?` spelling. A
        // reference-constrained `[T class]` slot accepted `nil` (since
        // #4316 only `T?` does, and the lowering below serves both) — but the ARGUMENT was still emitted
        // as a bare `ldnull`, whose stack type is `Nullobjref` where the slot's
        // signature type is `!!T`. ECMA-335 III.1.8.1.3 has no rule that lets a
        // null reference match a generic-parameter slot, constraint or no
        // constraint, so ILVerify reported
        // `[StackUnexpected] [found Nullobjref] [expected value 'T']` for every
        // sink (argument, local initialiser, assignment, return, and the `!T`
        // form on a generic class's own member). Measured: `csc` emits
        // `ldloca.s N; initobj !!T; ldloc.N` for C#'s `Takes<T>(null)` under
        // `where T : class`, and that output verifies — so this mirrors the
        // reference implementation rather than inventing a shape. `default(T)`
        // is also the right MEANING: for a `[T class]` slot it is the null
        // reference in every instantiation, so the `nil` still arrives.
        if expression.Type == TypeSymbol.Null &&
            (
                type is TypeParameterSymbol ||
                    (
                        type != nil &&
                            (
                                (
                                    type.TryGetStatedNullableUnderlying(out var nilTargetUnderlying) &&
                                        (type.IsValueTypeNullable || nilTargetUnderlying is TypeParameterSymbol)
                                ) ||
                                    (
                                        type.TryGetPlatformUnderlying(out var nilPlatformUnderlying) &&
                                            nilPlatformUnderlying is TypeParameterSymbol
                                    )
                            )
                    )
            ) {
            // A `nil` that an expression with effects produces (`if c { Log()\n nil } else { nil }`)
            // still runs that expression; only a bare `nil` is replaced outright.
            let zero = BoundDefaultExpression(nil, type!!)
            return if StatementBinder.IsNilLiteral(expression) {
                cast[BoundExpression](zero)
            } else {
                BoundBlockExpression(
                    expression.Syntax,
                    ImmutableArray.Create[BoundStatement](BoundExpressionStatement(expression.Syntax, expression)),
                    zero
                )
            }
        }
        // Issue #1256: element-wise tuple conversion lowering. When the source
        // and target are tuple types of the same arity and the classifier above
        // accepted a non-identity (implicit) tuple conversion, the underlying
        // `ValueTuple<…>` instantiations differ at the CLR level, so a direct
        // reinterpret is not verifiable IL. Lower the conversion into a tuple
        // literal whose elements are the per-element converted accesses of the
        // source. The source is evaluated exactly once (spilled into a temp
        // local when it is not already a tuple literal), and each element flows
        // through `BindConversion` recursively so it picks up the correct
        // element conversion (reference upcast no-op, boxing, numeric widening,
        // nullable-reference upcast, …). The emitter then materialises this as a
        // normal `newobj ValueTuple<…>` over the converted element values.
        if expression.Type is TupleTypeSymbol sourceTuple {
            if type is TupleTypeSymbol targetTuple && sourceTuple.Arity == targetTuple.Arity {
                return BindTupleConversion(diagnosticLocation, expression, sourceTuple, targetTuple, allowExplicit)
            }
            if type != nil &&
                type.TryGetStatedNullableUnderlying(out var nullableTargetUnderlying) &&
                nullableTargetUnderlying is TupleTypeSymbol innerTargetTuple &&
                innerTargetTuple.Arity == sourceTuple.Arity &&
                (
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceTuple, innerTargetTuple) ||
                        (
                            expression is BoundTupleLiteralExpression nullableTupleLiteral &&
                                ContainsTupleFunctionLiteral(nullableTupleLiteral)
                        )
                ) {
                expression = BindTupleConversion(
                    diagnosticLocation,
                    expression,
                    sourceTuple,
                    innerTargetTuple,
                    allowExplicit
                )
                if expression is BoundErrorExpression {
                    return expression
                }
            } else if sourceTuple.HasNilElement {
                let targetTuple = if type != nil &&
                    type.TryGetStatedNullableUnderlying(out var innerTargetCandidate) &&
                    innerTargetCandidate is TupleTypeSymbol innerTarget &&
                    innerTarget.Arity == sourceTuple.Arity {
                    innerTarget
                } else {
                    cast[TupleTypeSymbol](TupleTypeSymbol.ResolveNilElements(sourceTuple))
                }
                expression = BindTupleConversion(
                    diagnosticLocation,
                    expression,
                    sourceTuple,
                    targetTuple,
                    allowExplicit
                )
            }
        }
        // Issue #1881: a conversion bound inside a `checked(...)`/`checked { }`
        // context traps on narrowing overflow via the emitter's `conv.ovf.*`
        // opcodes (and the interpreter's checked numeric convert) instead of
        // truncating. Harmless for non-numeric / widening conversions, which
        // never consult the flag.
        return BoundConversionExpression(nil, type!!, expression, binderCtx.IsCheckedContext)
    }

    // ----- CLR parameter / argument conversions -----
    /// Issue #506 / ADR-0056: rebinds positional arguments whose declared
    /// CLR parameter type needs an actual IL-visible conversion (boxing,
    /// numeric coercion, func→delegate materialisation, ...). Returns the
    /// input array unchanged when no rebinding is required.
    /// @param arguments The source-order bound arguments.
    /// @param parameters The resolved CLR method's parameter list.
    /// @param call The originating call expression (used for argument-
    /// site diagnostic locations).
    /// @param parameterMapping Optional per-source-argument → parameter
    /// index map for named-argument call shapes.
    /// @param receiverArgCount Number of leading argument slots
    /// reserved for a synthesised receiver (0 for plain calls, 1 for
    /// imported extension calls).
    /// @param method Optional resolved CLR method whose declaring type
    /// may be a constructed generic with symbolic user-defined type
    /// arguments (ADR-0087 §3 R5 / issue #765). When supplied alongside
    /// [`receiverType`](paramref), parameter targets whose open-def
    /// position is a generic type parameter substitute to the receiver's
    /// symbolic argument so an identity argument (a user-defined struct
    /// passed to `List[Box[int32]]::Add`) is not boxed at the bind
    /// boundary.
    /// @param receiverType Optional receiver type carrying the
    /// symbolic type arguments referenced by [`method`](paramref)'s
    /// declaring generic.
    /// @param symbolicMethodTypeArgs Optional symbolic method
    /// type-argument vector (issue #1471). Recovers the real parameter type for
    /// a bare `default` argument when a method type-argument erased to the
    /// reference-context `object` placeholder (e.g.
    /// `Task.FromResult[T?](default)`).
    /// @param parameterTypeOverrides Optional symbolic parameter types
    /// keyed by resolved parameter index. Constructed generic constructors use
    /// this to retain delegate targets such as `Func<Foo>` when
    /// reflection exposes only the erased `Func<object>` shape.
    /// @param expandedParamsIndex The parameter index whose already
    /// converted expanded elements were packed into a synthesized array, or
    /// `-1` when the call was not expanded.
    /// @param parameterArgumentLocations Original source locations keyed
    /// by parameter index after expanded named arguments were reordered.
    /// @returns The (possibly rebound) argument array.
    func BindClrParameterConversions(
        arguments ImmutableArray[BoundExpression],
        parameters []ParameterInfo,
        call CallExpressionSyntax?,
        parameterMapping ImmutableArray[int32] = default(ImmutableArray[int32]),
        receiverArgCount int32 = 0,
        method MethodInfo? = nil,
        receiverType TypeSymbol? = nil,
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        parameterTypeOverrides IReadOnlyDictionary[int32, TypeSymbol]? = nil,
        expandedParamsIndex int32 = -1,
        parameterArgumentLocations ImmutableArray[TextLocation?] = default(ImmutableArray[TextLocation?]),
        checkConstrainedNullableArguments bool = false
    ) ImmutableArray[BoundExpression] {
        var builder ImmutableArray[BoundExpression].Builder? = nil
        for var i = 0; i < arguments.Length; i++ {
            let paramIndex = if parameterMapping.IsDefault { i } else { parameterMapping[i] }
            var argument = arguments[i]
            if tryGetReboundSibling != nil && tryGetReboundSibling!!(argument) is {} reboundSibling {
                argument = reboundSibling
            }
            // Issue #5635: a method type argument that inference reads from the argument at a bare type-parameter
            // slot can take the narrowed type of a narrowed read. The read is decided for the slot under the inferred
            // type arguments, with the slot's declared `?` applied, as `let t = s` is. The imported slot itself takes
            // nil, so its conversion does not decide the read. A null default (`T value = default`) does not make the
            // slot nullable. The declared read replaces the narrowed read when the slot takes it.
            if paramIndex < parameters.Length &&
                call?.TypeArgumentList == nil &&
                method is {IsGenericMethod: true} genericMethod &&
                !parameters[paramIndex].ParameterType.IsByRef &&
                (
                    if genericMethod.IsGenericMethodDefinition {
                        genericMethod
                    } else {
                        genericMethod.GetGenericMethodDefinition()
                    }
                ).GetParameters()[paramIndex] is {} openParameter &&
                openParameter.ParameterType.IsGenericMethodParameter {
                let sourceIndex = i - receiverArgCount
                let slotType = TrySubstituteParameterTypeFromMethodTypeArgs(
                    method,
                    paramIndex,
                    symbolicMethodTypeArgs,
                    allowConcreteSymbolic: true
                ) ??
                    argument.Type
                argument = ResolveNarrowedValue(
                    if !parameterArgumentLocations.IsDefault &&
                        paramIndex < parameterArgumentLocations.Length &&
                        parameterArgumentLocations[paramIndex] is {} inferredLocation {
                        inferredLocation
                    } else if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                        call.Arguments[sourceIndex].Location
                    } else {
                        argument.Syntax?.Location ?? call?.Location ?? default(TextLocation)
                    },
                    argument,
                    NullabilityImportRule.ApplyOpenSlot(
                        slotType,
                        ClrNullability.GetParameterDeclaredState(openParameter)
                    )
                )
            }
            var rebound = argument
            if paramIndex < parameters.Length {
                let parameterType = parameters[paramIndex].ParameterType
                // Issue #1391: an untyped `default` literal (bound as a
                // BoundDefaultExpression with the Error sentinel type) survives
                // overload resolution against an imported method via the
                // DefaultLiteralArgumentType wildcard. Materialize it here at the
                // resolved (substituted) parameter type so the emitter lowers it
                // to the correct typed default — `default(int32)` = 0 for
                // `Task.FromResult[int32](default)` — instead of leaking an
                // Error-typed default that produces invalid IL.
                if !parameterType.IsByRef &&
                    argument is BoundDefaultExpression{Type: var defType} &&
                    defType == TypeSymbol.Error {
                    // Issue #1471: a generic-method call closed over an open
                    // type parameter (e.g. `Task.FromResult[T?](default)` for an
                    // unconstrained `T`) erases its method type-argument to the
                    // reference-context `object` placeholder, so the closed CLR
                    // parameter type is `object` and `default` would lower to a
                    // `BoundDefaultExpression(object)` → `ldnull`. For an open
                    // `T` (or `T?` over an open `T`) that is unverifiable and
                    // throws `InvalidProgramException` at runtime. Recover the
                    // symbolic parameter type from the method's type-argument
                    // vector so the default lowers against the real type
                    // parameter and emits the verifiable `ldloca; initobj; ldloc`
                    // slot shape uniformly for ref and value instantiations.
                    var overrideDefaultTarget TypeSymbol? = nil
                    let defSubstituted TypeSymbol? = (
                        if parameterTypeOverrides != nil &&
                            parameterTypeOverrides.TryGetValue(paramIndex, out overrideDefaultTarget) {
                            overrideDefaultTarget
                        } else {
                            nil
                        }
                    ) ??
                        TrySubstituteParameterTypeFromReceiver(
                            method,
                            paramIndex,
                            receiverType,
                            symbolicMethodTypeArgs
                        ) ??
                        TrySubstituteParameterTypeFromMethodTypeArgs(method, paramIndex, symbolicMethodTypeArgs)
                    let defTargetType TypeSymbol? = defSubstituted ??
                        GetClrParameterTargetType(argument.Type, parameters[paramIndex])
                    if defTargetType != nil && defTargetType != TypeSymbol.Error {
                        rebound = BoundDefaultExpression(argument.Syntax, defTargetType)
                    }
                } else if !parameterType.IsByRef &&
                    ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _) {
                    // Issue #6480: re-bind a deferred branchy argument (`if`/`else`,
                    // `?:`, `switch`, `if let`, `??`) against the resolved receiver-
                    // aware symbolic parameter type.
                    let sourceIndex = i - receiverArgCount
                    let deferredLocation = if !parameterArgumentLocations.IsDefault &&
                        paramIndex < parameterArgumentLocations.Length &&
                        parameterArgumentLocations[paramIndex] is {} mappedLocation {
                        mappedLocation
                    } else if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                        call.Arguments[sourceIndex].Location
                    } else {
                        argument.Syntax?.Location ?? call?.Location ?? default(TextLocation)
                    }
                    var deferredTarget TypeSymbol? = nil
                    parameterTypeOverrides?.TryGetValue(paramIndex, out deferredTarget)
                    if deferredTarget == nil && method != nil {
                        deferredTarget = MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                            receiverType,
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs
                        ) ??
                            TrySubstituteParameterTypeFromReceiver(
                                method,
                                paramIndex,
                                receiverType,
                                symbolicMethodTypeArgs
                            ) ??
                            TrySubstituteParameterTypeFromMethodTypeArgs(method, paramIndex, symbolicMethodTypeArgs) ??
                            (
                                if receiverType != nil {
                                    MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, method, paramIndex)
                                } else {
                                    default(TypeSymbol?)
                                }
                            )
                    }
                    deferredTarget ??= ClrNullability.GetParameterTypeSymbol(parameters[paramIndex])
                    if paramIndex != expandedParamsIndex &&
                        !parameters[paramIndex].ParameterType.IsByRef &&
                        ClrNullability.HasAllowNull(parameters[paramIndex]) {
                        deferredTarget = NullabilityImportRule.ApplyAllowNullInput(deferredTarget)
                    }
                    rebound = BindConversion(deferredLocation, argument, deferredTarget)
                } else if IsImplicitInClrArgument(argument, parameters[paramIndex]) {
                    // Issue #4400: a plain argument at an imported `in`
                    // parameter is converted to the pointee type and passed
                    // by readonly reference, as in C#.
                    let sourceIndex = i - receiverArgCount
                    let location = if !parameterArgumentLocations.IsDefault &&
                        paramIndex < parameterArgumentLocations.Length &&
                        parameterArgumentLocations[paramIndex] is {} mappedLocation {
                        mappedLocation
                    } else {
                        (
                            if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                                call.Arguments[sourceIndex].Location
                            } else {
                                call?.Location ?? default(TextLocation)
                            }
                        )
                    }
                    var inPointeeOverride TypeSymbol? = nil
                    parameterTypeOverrides?.TryGetValue(paramIndex, out inPointeeOverride)
                    let inPointee = inPointeeOverride ??
                        GetImplicitInClrPointeeType(
                            parameters[paramIndex],
                            paramIndex,
                            method,
                            receiverType,
                            symbolicMethodTypeArgs,
                            argument
                        )
                    rebound = if TryRejectClrPlatformContainerArgument(
                        argument,
                        parameters[paramIndex],
                        inPointee,
                        location,
                        out var rejectedArgument
                    ) {
                        rejectedArgument
                    } else {
                        BindImplicitInArgument(
                            location,
                            argument,
                            inPointee,
                            parameter: nil,
                            importedRefReadonly: RefCapabilities.GetParameterRefKind(
                                parameters[paramIndex]
                            ) == RefKind.RefReadOnly
                        )
                    }
                } else if parameterType.IsByRef &&
                    ByRefStorageMatching.TryGetStorageType(argument) is {} initialStorage {
                    // Issue #5558: an explicit address at an imported by-reference
                    // parameter must match the substituted storage type.
                    var byRefPointeeOverride TypeSymbol? = nil
                    parameterTypeOverrides?.TryGetValue(paramIndex, out byRefPointeeOverride)
                    let byRefPointee = ByRefStorageMatching.PreserveNominalClrPointeeType(
                        parameterType,
                        byRefPointeeOverride ??
                            GetImplicitInClrPointeeType(
                                parameters[paramIndex],
                                paramIndex,
                                method,
                                receiverType,
                                symbolicMethodTypeArgs,
                                argument
                            )
                    )
                    rebound = ByRefStorageMatching.ResolveExplicitInArgument(
                        argument,
                        byRefPointee,
                        RefCapabilities.GetParameterRefKind(parameters[paramIndex])
                    )
                    let storageType = ByRefStorageMatching.TryGetStorageType(rebound) ?? initialStorage
                    if byRefPointee != TypeSymbol.Error &&
                        !ByRefStorageMatching.AreSameStorageType(storageType, byRefPointee, out _, out _, out _) {
                        let sourceIndex = i - receiverArgCount
                        let location = if !parameterArgumentLocations.IsDefault &&
                            paramIndex < parameterArgumentLocations.Length &&
                            parameterArgumentLocations[paramIndex] is {} mappedLocation {
                            mappedLocation
                        } else {
                            (
                                if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                                    call.Arguments[sourceIndex].Location
                                } else {
                                    call?.Location ?? default(TextLocation)
                                }
                            )
                        }
                        ReportByRefStorageMismatch(
                            location,
                            parameters[paramIndex].Name ?? "value",
                            byRefPointee,
                            storageType
                        )
                        rebound = BoundErrorExpression.WithFailedOperands(argument)
                    }
                } else if !parameterType.IsByRef &&
                    (
                        argument.Type != TypeSymbol.Error ||
                            ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument)
                    ) {
                    // ADR-0087 §3 R5 / issue #765: when the call dispatches
                    // through a constructed CLR generic whose type arguments
                    // include user-defined symbolic types (e.g. xs.Add(...)
                    // where xs: List[Box[int32]] and Box is user-defined),
                    // the parameter's open-def type may be a generic type
                    // parameter slot. The closed CLR shape erases that slot
                    // to System.Object, but at emit the receiver materialises
                    // a TypeSpec for `List<Box`1<int32>>` whose Add(!0) really
                    // accepts a Box[int32]. Substitute receiver type-args
                    // into the open parameter so an identity argument is not
                    // boxed at the bind boundary (which would leave a
                    // verifier-rejecting `box T → !0 expected value` IL
                    // sequence at the call site).
                    var substituted TypeSymbol? = nil
                    if parameterTypeOverrides != nil {
                        parameterTypeOverrides.TryGetValue(paramIndex, out substituted)
                    }
                    let selectedSlot = if method != nil {
                        MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                            receiverType,
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs
                        )
                    } else {
                        default(TypeSymbol?)
                    }
                    if substituted == nil &&
                        paramIndex != expandedParamsIndex &&
                        selectedSlot != nil &&
                        Conversion.NeedsSymbolicNominalProof(selectedSlot) &&
                        !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(argument.Type, selectedSlot) &&
                        !(
                            Conversion.IsReferenceLikeTarget(argument.Type.StripToBareShape()) &&
                                Conversion.HasClrArgumentRuntimeRelation(argument.Type, selectedSlot)
                        ) {
                        substituted = selectedSlot
                    }
                    if substituted == nil {
                        substituted = TrySubstituteParameterTypeFromReceiver(
                            method,
                            paramIndex,
                            receiverType,
                            symbolicMethodTypeArgs
                        )
                    }
                    // Issue #1512/#2643: a function-typed argument bound to a
                    // generic method's delegate parameter (e.g.
                    // `Func<Task,TResult>`) must convert
                    // to the SYMBOLIC delegate target recovered from the method's
                    // inferred type arguments (`Func<Task,T>`), not the closed CLR
                    // erasure (`Func<Task,object>`). Converting to the erased shape
                    // rebinds the literal's return to `object`, so the emitted
                    // delegate is `Func<Task,object>` and fails ilverify at the
                    // call's `newobj`. Only applied to function-literal arguments
                    // so non-lambda argument coercion is unaffected.
                    // Issue #2347: an unresolved method group (deferred through
                    // overload resolution the same way a lambda is deferred, see
                    // ClrOverloadResolution.IsUnresolvedMethodGroupArgument) needs
                    // the identical symbolic-target recovery — its resolved
                    // MethodInfo is picked below against whichever delegate
                    // target is recovered here, so a generic method whose
                    // delegate parameter closes over the method's own (still
                    // open) type argument must see the symbolic shape too.
                    if substituted == nil &&
                        (
                            argument.Type is FunctionTypeSymbol ||
                                ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument)
                        ) {
                        substituted = TrySubstituteParameterTypeFromMethodTypeArgs(
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs
                        )
                    }
                    // Issue #1540: recover an ERASED open type-parameter slot
                    // whose receiver type argument is itself a bare type
                    // parameter (e.g. `List[T].Add(!0)` compiled INSIDE the
                    // generic method that declares `T`). `TrySubstituteParameter
                    // TypeFromReceiver` above deliberately bails for a bare
                    // type-parameter receiver arg (its #765 filter only rewrites
                    // user symbolic types), so the closed CLR parameter stays
                    // erased to `object`. Left alone, the new #1540 `T -> object`
                    // implicit rule would classify the argument as a boxing
                    // conversion and inject a spurious `box T` before the call,
                    // reproducing the #1196 invalid-IL regression. Recovering the
                    // real `T` slot here makes the argument `T -> T` identity
                    // (no conversion node, no box), byte-identical to today.
                    // A GENUINE `object` slot (real `System.Object` parameter, or
                    // a `List[object]` whose `!0` maps to `object`) is NOT a type
                    // parameter, so this recovery returns null and the argument
                    // still boxes correctly.
                    //
                    // Issue #2117: the same erased-`object` slot recovery is
                    // required when the argument is `T?` — a `NullableTypeSymbol`
                    // over an unconstrained/reference type parameter — not just a
                    // bare `T`. For an unconstrained `T`, the `?` annotation is a
                    // static-only nullability marker: `T?` shares `T`'s CLR
                    // representation (there is no `Nullable<T>` box because `T`
                    // may close to a reference type), so `default(T?)` must flow
                    // into the reified generic slot IDENTICALLY to `default(T)`.
                    // Without recovering the real `T?` slot here, the closed CLR
                    // parameter stays erased to `object`, the `T? -> object`
                    // implicit rule classifies the argument as a boxing
                    // conversion, and a spurious `box !T` is emitted ahead of a
                    // call whose symbolically re-closed signature (`FromResult<!T>
                    // (!!0)`) expects the raw value — the ilverify StackUnexpected
                    // ("found ref 'T' expected value 'T'") reported in #2117. The
                    // recovered `T?` slot makes the argument `T? -> T?` identity
                    // (no conversion node, no box), byte-identical to the working
                    // `default(T)` control. A value-type-constrained `[T struct]`
                    // (where `T?` genuinely IS `Nullable<T>`) is likewise reified
                    // over the real slot, so its proper nullable default is
                    // preserved; a GENUINE `object` slot still recovers null and
                    // boxes correctly.
                    if substituted == nil &&
                        (
                            argument.Type is TypeParameterSymbol ||
                                (
                                    argument.Type.TryGetStatedNullableUnderlying(out var argTpUnderlying) &&
                                        argTpUnderlying is TypeParameterSymbol
                                )
                        ) {
                        // The erased `object` slot may originate either from the
                        // receiver's generic type arguments (`List[T].Add(!0)`)
                        // or from the method's OWN type arguments — e.g. a static
                        // generic call `Enumerable.Repeat[T](v, n)` whose element
                        // parameter `TSource` closes over the enclosing open `T`.
                        // Both present as `System.Object` at the raw CLR signature
                        // level, so recover the real `T` slot from whichever
                        // applies, keeping the argument `T -> T` identity (no box).
                        substituted = TrySubstituteParameterTypeFromMethodTypeArgs(
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs
                        ) ??
                            TryRecoverReceiverTypeParameterSlot(method, paramIndex, receiverType)
                    }
                    // Issue #1819: the argument may already be bound to a
                    // CONCRETE same-compilation user type (struct/enum,
                    // possibly `Nullable<T>`-wrapped) rather than a bare
                    // `TypeParameterSymbol` — e.g. `Task.FromResult(Pt(42))`
                    // where `Pt` is a same-compilation struct. The closed CLR
                    // method still erases the generic slot to `object`
                    // (same-compilation user types have no CLR backing yet),
                    // but the call is re-instantiated at emit over the REAL
                    // symbolic type argument recovered from
                    // `symbolicMethodTypeArgs` (see
                    // `BoundImportedCallExpression.TypeArgumentSymbols` and its
                    // consumer `GetMethodEntityHandle`), which produces a
                    // MethodSpec closed over the real value/enum type — e.g.
                    // `Task<Pt>::FromResult<Pt>(!!0)`. Left unrecovered, the
                    // erased `object` target below classifies the argument as
                    // a boxing conversion and inserts a `box Pt` ahead of a
                    // call whose actual (symbolically re-closed) signature
                    // expects the raw value on the stack — an ilverify
                    // StackUnexpected ("found ref 'Pt' expected value 'Pt'")
                    // at the call site, and the identical class of bug for
                    // any consumer of the awaited/returned result (a local,
                    // a field, a member-access receiver, or a `??` operand)
                    // since the erroneous `box` already corrupted the value
                    // flowing out of the call/await before it ever reaches
                    // those consumers.
                    if substituted == nil && TypeSymbol.IsSameCompilationUserTypeTopLevel(argument.Type) {
                        substituted = TrySubstituteParameterTypeFromMethodTypeArgs(
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs
                        )
                    }
                    // Issue #3982 / ADR-0174 D2: the #1819 arm above recovers
                    // the erased slot when the ARGUMENT ITSELF is the
                    // same-compilation type that erased it. A channel is the
                    // same erasure one level in: `chan[Pair]` presents as
                    // `Chan<object>`, so the generic slot of a
                    // `CountSoFar[T](this ChannelReader[T])` closed to
                    // `ChannelReader<object>` — and unlike #1819's case the
                    // argument's own top-level type is an imported
                    // `Chan[Pair]`, so none of the arms above fire. Left
                    // unrecovered the target stays `ChannelReader[object]`,
                    // the D2 lattice correctly refuses it on the element, no
                    // conversion node is produced, and the raw `Chan<Pair>` is
                    // pushed at a call whose MethodSpec — closed over the REAL
                    // `Pair` recovered by `InferSymbolicMethodTypeArguments` —
                    // wants a `ChannelReader<Pair>`: ilverify StackUnexpected
                    // at the call site, with no `get_Reader` in sight. Recover
                    // the real slot so the argument converts against
                    // `ChannelReader[Pair]` and the view is emitted, exactly as
                    // it already is for a `chan[int32]` where nothing erased.
                    if substituted == nil &&
                        ChannelTypeSymbol.TryGetChannelShape(
                            argument.Type,
                            out var channelArgumentElement,
                            out _,
                            out _
                        ) &&
                        (
                            TypeSymbol.ContainsTypeParameter(channelArgumentElement) ||
                                TypeSymbol.ContainsSameCompilationUserType(channelArgumentElement)
                        ) {
                        substituted = TrySubstituteParameterTypeFromMethodTypeArgs(
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs
                        )
                    }
                    // Issue #4000: a TUPLE is the same erasure as the channel
                    // arm above, one level in. A G# `(int32, T)` IS a
                    // `System.ValueTuple<int32, T>` (ADR-0158 identity), but an
                    // open element leaves the candidate's CLOSED parameter type
                    // erased to `ValueTuple<int32, object>` — and the argument's
                    // own top-level type is a `TupleTypeSymbol`, so none of the
                    // arms above fire. Unlike the map sibling of the same call
                    // — `Dictionary<K, V>` has no element-wise rebuild path, so
                    // `Conversion` says None, the argument is left alone, and
                    // the raw value it pushes happens to be right — a tuple DOES
                    // have one: the conversion machinery faithfully rebuilt the
                    // tuple at the erased target (`box !!T; newobj
                    // ValueTuple<int32, object>`) and handed it to a MethodSpec
                    // closed over the REAL `T`, which wants
                    // `ValueTuple<int32, !!0>`. That is correct machinery aimed
                    // at the wrong shape: ILVerify StackUnexpected, and the
                    // program still prints the right answer, which is what made
                    // it invisible. Recovering the real slot makes the argument
                    // `(int32, T) -> (int32, T)` identity — no rebuild, no box —
                    // exactly as it already is where nothing erased.
                    //
                    // The recovery is asked for EVERY tuple-shaped argument,
                    // not only one whose own elements are symbolic. Review
                    // feedback on #4019 found the mirror of the reported case,
                    // measured and confirmed: inside
                    // `func bad[T](pair (int32, object))`,
                    // `Probes.FirstOf[T](pair)` kept the erased
                    // `(int32, object)` target — which here is also the
                    // argument's own type, so the conversion is identity and
                    // NOTHING is rebuilt — and pushed it straight at a
                    // MethodSpec wanting `ValueTuple<int32, !!0>`. Same
                    // `StackUnexpected`, reached from the concrete side. The
                    // question that decides both is what the SLOT is, not what
                    // the argument is, so the argument-shape test was the wrong
                    // guard.
                    //
                    // Widening it costs nothing where the slot is concrete:
                    // `TrySubstituteParameterTypeFromMethodTypeArgs` returns
                    // null unless the mapped parameter still
                    // `ContainsTypeParameter` or
                    // `ContainsSameCompilationUserType`, so a fully closed
                    // `FirstOf[string]((9, "z"))` recovers `(int32, string)`,
                    // fails that test, and falls through to
                    // `GetClrParameterTargetType` exactly as before. What it
                    // adds is the refusal #3984 and #3987 already reach in the
                    // constructor and `: base(...)` positions — a tuple whose
                    // element does not match the target's type argument has no
                    // runtime conversion to emit, so `(int32, object)` at a
                    // `(int32, T)` slot now reports `GS0155` instead of
                    // emitting IL that does not verify.
                    if substituted == nil && argument.Type is TupleTypeSymbol {
                        substituted = TrySubstituteParameterTypeFromMethodTypeArgs(
                            method,
                            paramIndex,
                            symbolicMethodTypeArgs,
                            allowConcreteSymbolic: TypeSymbol.ContainsNullLiteralType(argument.Type)
                        )
                    }
                    // #4451 (ADR-0193 amendment): a slot that IS a method type
                    // parameter bound to a platform type (an explicit argument
                    // at an oblivious declaration) is `T!`, and takes a nil
                    // unchecked. The closed CLR parameter says only `string`.
                    if substituted == nil &&
                        method != nil &&
                        method.IsGenericMethod == true &&
                        symbolicMethodTypeArgs is {IsDefaultOrEmpty: false} methodTypeArguments &&
                        (if method.IsGenericMethodDefinition { method } else { method.GetGenericMethodDefinition() })
                            .GetParameters()[paramIndex]
                            .ParameterType is {IsGenericParameter: true, DeclaringMethod: not nil} openSlot &&
                        openSlot.GenericParameterPosition < methodTypeArguments.Length &&
                        methodTypeArguments[openSlot.GenericParameterPosition] is {} slotType &&
                        slotType.ReferenceNullability == ReferenceNullabilityKind.Platform {
                        substituted = slotType
                    }
                    if i >= receiverArgCount &&
                        method != nil &&
                        (
                            TypeSymbol.ContainsNullLiteralType(argument.Type) ||
                                (
                                    argument.Type.IsStatedNullable &&
                                        ExpressionBinder.IsSynthesizedCollectionAddCall(call)
                                )
                        ) &&
                        selectedSlot is {} nilTarget {
                        substituted = nilTarget
                    }
                    let methodSlot TypeSymbol? = substituted ??
                        TrySubstituteParameterTypeFromMethodTypeArgs(method, paramIndex, symbolicMethodTypeArgs)
                    let requiresRuntimeContract = substituted == nil &&
                        methodSlot != nil &&
                        !Conversion.HasClrArgumentRuntimeRelation(argument.Type, methodSlot)
                    if requiresRuntimeContract {
                        substituted = methodSlot
                    }
                    // CLR applicability has already decided reference annotations;
                    // reification must still reject a genuinely different runtime shape.
                    let targetType = substituted ??
                        methodSlot ??
                        GetClrParameterTargetType(argument.Type, parameters[paramIndex])
                    let rejectionTargetType = substituted ??
                        selectedSlot ??
                        (
                            if method != nil && receiverType != nil {
                                MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, method, paramIndex)
                            } else {
                                default(TypeSymbol?)
                            }
                        ) ??
                        targetType
                    // Issue #2142 (follow-up to #2130/#2139): a lambda/arrow
                    // literal flowing into an imported method's
                    // `Expression<Func<…>>` parameter must be routed through
                    // `BindConversion`, which lowers it to an expression tree
                    // (#2139). The general `Conversion.Classify` gate below does
                    // NOT recognise a function-literal → `Expression<TDelegate>`
                    // conversion (that classification lives only inside
                    // `BindConversion` itself), so without this the argument was
                    // left as a bare `Func<…>` delegate and either mismatched the
                    // parameter (verifier failure) or, for imported generic-class
                    // instance methods whose delegate depends on the receiver's
                    // class type argument, caused the candidate to be dropped
                    // entirely (GS0159). Scoping the routing to this imported-call
                    // site keeps the same-compilation user-method path (which has
                    // its own expression-tree handling) unchanged.
                    let isExpressionTreeLiteralTarget = argument is BoundFunctionLiteralExpression &&
                        MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out _)
                    let isRuntimeDelegateReturnMismatch = !isExpressionTreeLiteralTarget &&
                        RequiresRuntimeDelegateReturnValidation(
                            argument,
                            rejectionTargetType,
                            out _,
                            method,
                            paramIndex,
                            call
                        )
                    // Issue #2347: an unresolved method group's natural type is
                    // the Error sentinel (see
                    // ClrOverloadResolution.IsUnresolvedMethodGroupArgument), so
                    // Conversion.Classify below — which deliberately treats
                    // Error as convertible to nothing, to avoid cascading
                    // diagnostics — never reports it as convertible to the
                    // resolved delegate parameter. Route it through
                    // BindConversion directly instead: that is exactly the
                    // mechanism (ConversionClassifier.BindClrMethodGroupConversion
                    // / BindUserMethodGroupConversion) that picks the single
                    // MethodInfo/function overload matching targetType's
                    // Invoke signature, the same way it already does for a
                    // user-defined generic function's method-group argument.
                    let isMethodGroupTarget = (argument is BoundMethodGroupExpression or BoundClrMethodGroupExpression)
                    var effectiveTargetType = if isMethodGroupTarget {
                        rejectionTargetType
                    } else {
                        PreserveImportedGenericReferenceInput(parameters[paramIndex], argument.Type, targetType)
                    }
                    var parameterConversion = ClassifyArgumentConversion(argument, effectiveTargetType)
                    if !object.ReferenceEquals(rejectionTargetType, effectiveTargetType) &&
                        (!parameterConversion.IsImplicit || argument is BoundFunctionLiteralExpression) {
                        let projectedConversion = ClassifyArgumentConversion(argument, rejectionTargetType)
                        if projectedConversion.IsImplicit ||
                            (!parameterConversion.Exists || argument is BoundFunctionLiteralExpression) &&
                            projectedConversion.Exists {
                            effectiveTargetType = rejectionTargetType
                            parameterConversion = projectedConversion
                        }
                    }
                    let rejectionSourceIndex = i - receiverArgCount
                    let rejectionLocation = if !parameterArgumentLocations.IsDefault &&
                        paramIndex < parameterArgumentLocations.Length &&
                        parameterArgumentLocations[paramIndex] is {} mappedLocation {
                        mappedLocation
                    } else {
                        (
                            if call != nil && rejectionSourceIndex >= 0 && rejectionSourceIndex < call.Arguments.Count {
                                call.Arguments[rejectionSourceIndex].Location
                            } else {
                                call?.Location ?? default(TextLocation)
                            }
                        )
                    }
                    let unifiedBranchyTarget = if paramIndex != expandedParamsIndex &&
                        !parameters[paramIndex].ParameterType.IsByRef &&
                        ClrNullability.HasAllowNull(parameters[paramIndex]) {
                        NullabilityImportRule.ApplyAllowNullInput(rejectionTargetType)
                    } else {
                        rejectionTargetType
                    }
                    if Conversion.IsNonNominalChannelArrayView(argument.Type, rejectionTargetType) ||
                        HasIncompatibleStoredDelegateSlots(argument, rejectionTargetType) {
                        Diagnostics.ReportCannotConvert(rejectionLocation, argument.Type, rejectionTargetType)
                        rebound = BoundErrorExpression.WithFailedOperands(argument)
                    } else if paramIndex != expandedParamsIndex &&
                        !parameters[paramIndex].ParameterType.IsByRef &&
                        !argument.Type.IsValueTypeNullable &&
                        rejectionTargetType.TryGetValueNullableUnderlying(out var liftUnderlying) &&
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(argument.Type, liftUnderlying) {
                        // The selected slot requires a different value representation.
                        rebound = BindConversion(rejectionLocation, argument, rejectionTargetType)
                    } else if VariadicCarriers.GetImplicitArraySpanOperand(argument.Type, rejectionTargetType) != nil &&
                        TryApplyUserDefinedImplicitArgumentConversion(
                            argument,
                            rejectionTargetType,
                            out var spanArgument
                        ) {
                        let spanCall = if spanArgument is BoundConversionExpression conversion {
                            conversion.Expression
                        } else {
                            spanArgument
                        }
                        if spanCall is BoundClrConversionCallExpression {
                            spanCall.ImplicitConversionOperand = argument
                        }
                        rebound = spanArgument
                    } else if (checkConstrainedNullableArguments || IsDelegateInvoke(method)) &&
                        (TypeSymbol.ContainsNullLiteralType(argument.Type) || argument.Type.IsStatedNullable) &&
                        !Conversion.Classify(argument.Type, unifiedBranchyTarget).IsImplicit {
                        rebound = BindConversion(rejectionLocation, argument, unifiedBranchyTarget)
                    } else if parameterTypeOverrides != nil &&
                        Conversion.IsCovariantArrayUpcast(
                            argument.Type,
                            rejectionTargetType.StripReferenceNullability(deep: false)
                        ) {
                        rebound = BindConversion(rejectionLocation, argument, rejectionTargetType, allowExplicit: true)
                    } else if TryGetOpenNilLambda(argument, rejectionTargetType, out _, out _) ||
                        TryClassifyNestedNilLambda(argument, rejectionTargetType, out _) == true {
                        // A nil-only result supplies no bound. Bind it against the selected delegate.
                        rebound = BindConversion(rejectionLocation, argument, rejectionTargetType)
                    } else if !isExpressionTreeLiteralTarget &&
                        MemberLookup.HasExpressionTreeRepresentationMismatch(argument.Type, rejectionTargetType) {
                        let sourceArgument = if call != nil &&
                            rejectionSourceIndex >= 0 &&
                            rejectionSourceIndex < call.Arguments.Count {
                            call.Arguments[rejectionSourceIndex]
                        } else {
                            argument.Syntax as ExpressionSyntax
                        }
                        rebound = if !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                            rejectionTargetType,
                            out _
                        ) &&
                            sourceArgument != nil &&
                            OverloadResolver.GetLambdaArgumentSyntax(sourceArgument) is {} lambda {
                            Diagnostics.ReplaceDiagnosticsIn(
                                lambda.Location,
                                () -> bindExpressionWithTargetType(lambda, rejectionTargetType)
                            )
                        } else {
                            BindConversion(rejectionLocation, argument, rejectionTargetType)
                        }
                    } else if substituted != nil &&
                        TypeSymbol.ContainsNullLiteralType(argument.Type) &&
                        argument is BoundTupleLiteralExpression &&
                        targetType is TupleTypeSymbol {
                        let sourceIndex = i - receiverArgCount
                        let location = if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                            call.Arguments[sourceIndex].Location
                        } else {
                            call?.Location ?? default(TextLocation)
                        }
                        rebound = BindContextualOpenLiteral(location, argument, targetType)
                    } else if isRuntimeDelegateReturnMismatch {
                        rebound = BindConversion(rejectionLocation, argument, rejectionTargetType, allowExplicit: false)
                    } else if !parameters[paramIndex].ParameterType.IsByRef &&
                        LambdaBinder.TryGetFunctionLiteral(argument, out var callableLiteral) &&
                        MemberLookup.TryGetDelegateFunctionTypeFromSymbol(rejectionTargetType, out var callableShape) &&
                        RequiresLiteralDelegateAdapter(callableLiteral, callableShape) {
                        rebound = BindSelectedDelegateValue(rejectionLocation, callableLiteral, rejectionTargetType)
                    } else if !parameterConversion.IsImplicit &&
                        !CanApplyUserDefinedImplicitArgumentConversion(argument, unifiedBranchyTarget) &&
                        !CanApplyUserDefinedImplicitArgumentConversion(argument, rejectionTargetType) &&
                        ExpressionBinder.TryGetUnifiedBranchySyntax(argument, out var unifiedBranchySyntax) &&
                        ExpressionBinder.CanRebindUnifiedBranchyArgumentTo(argument, unifiedBranchyTarget, this) {
                        // Issue #6480: a branchy argument whose natural unified
                        // type (e.g. a shared base class) does not implicitly
                        // convert to the resolved parameter target (e.g. a
                        // shared interface) is rebound against that target.
                        let syntaxToRebind = unifiedBranchySyntax
                        let rebind() -> BoundExpression = () -> bindExpressionWithTargetType(
                            syntaxToRebind,
                            unifiedBranchyTarget
                        )
                        rebound = if rebindDeferredArgumentWithSnapshot != nil {
                            rebindDeferredArgumentWithSnapshot(syntaxToRebind, rebind)
                        } else {
                            rebind()
                        }
                    } else if argument.Type != rejectionTargetType &&
                        parameterConversion.IsExplicit &&
                        TryApplyUserDefinedImplicitArgumentConversion(
                            argument,
                            rejectionTargetType,
                            out var implicitArg
                        ) {
                        rebound = implicitArg
                    } else if paramIndex != expandedParamsIndex &&
                        ClrOverloadResolution.IsParamsArrayParameter(parameters[paramIndex]) &&
                        VariadicCarriers.CanUseClrParamsArrayView(
                            argument.Type,
                            rejectionTargetType,
                            if substituted == nil { parameters[paramIndex] } else { nil }
                        ) {
                        rebound = argument
                    } else if paramIndex != expandedParamsIndex &&
                        TryRejectClrPlatformContainerArgument(
                            argument,
                            parameters[paramIndex],
                            rejectionTargetType,
                            rejectionLocation,
                            out var rejectedArgument
                        ) {
                        rebound = rejectedArgument
                    } else if paramIndex != expandedParamsIndex &&
                        Conversion.CanUseObliviousClrArgumentView(argument.Type, rejectionTargetType) {
                        rebound = argument
                    } else if argument.Type != effectiveTargetType &&
                        (parameterConversion.Exists || isExpressionTreeLiteralTarget || isMethodGroupTarget) &&
                        !IsNaturalStructuralDelegateTarget(argument.Type, effectiveTargetType) &&
                        (
                            NeedsBindClrParameterConversion(argument.Type, parameterType, substituted) ||
                                parameterConversion.RequiresPlatformNilCheck
                        ) {
                        // Issue #506: the source-argument list may not align with
                        // the bound-argument list when a synthesised receiver
                        // occupies leading slots (imported extension calls) or
                        // when params expansion has replaced N positional source
                        // args with one synthesised array. Fall back to the
                        // overall call location when the source slot is absent.
                        let sourceIndex = i - receiverArgCount
                        let location = if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                            call.Arguments[sourceIndex].Location
                        } else {
                            call?.Location ?? default(TextLocation)
                        }
                        // Issue #4012: `allowExplicit: true` is this path's
                        // standing leniency — a CLR argument slot accepts a
                        // conversion the author did not write, because
                        // applicability already ranked the candidate on shapes
                        // and refusing here would only produce a worse
                        // diagnostic. A G#-native `[N]T` target is the one slot
                        // where that leniency erases the very fact #3998 made
                        // part of the type: `[4]Foo -> [3]Foo` is EXPLICIT by
                        // design (the `cast[[3]Foo](…)` reinterprets and does
                        // not resize), so applying it silently accepts an
                        // argument of the wrong length at
                        // `List[[3]Foo]().Add(…)` and hands the receiver a
                        // four-element array. The pair with a CLR-backed
                        // element (`[4]int32` at `[3]int32`) never reached this
                        // arm at all — `NeedsBindClrParameterConversion` sees
                        // one `int32[]` on both sides and says "nothing to do",
                        // so it fell to the #2391 arm below and reported
                        // GS0156. Withdrawing the leniency for a fixed-array
                        // target makes the two spellings agree on GS0156, and
                        // the cast the diagnostic names is still available.
                        // Only a `[N]T` target is affected; a target recovered
                        // from reflection is never an `ArrayTypeSymbol`
                        // (metadata records no length — #3962's
                        // `ContainsMetadataRecoveredArray` line), so this
                        // cannot fire on an interop slot.
                        // Issue #6729: an explicit conversion that can fail at
                        // run time (downcast, unboxing, explicit user-defined)
                        // is never applied silently; C# reports CS1503. The
                        // extension receiver keeps #3673's `int32?` → `int32`
                        // unwrap.
                        let allowExplicitArgument = !parameterConversion.IsStructuralProjection &&
                            !(effectiveTargetType is ArrayTypeSymbol) &&
                            !requiresRuntimeContract &&
                            (
                                i < receiverArgCount ||
                                    IsNonThrowingExplicitArgumentConversion(argument, effectiveTargetType)
                            )
                        rebound = BindConversion(
                            location,
                            argument,
                            effectiveTargetType,
                            allowExplicit: allowExplicitArgument
                        )
                    } else if argument.Type != rejectionTargetType &&
                        TryApplyUserDefinedImplicitArgumentConversion(argument, rejectionTargetType, out var udcArg) {
                        // Issue #1459: the resolved parameter type is reachable
                        // only through a user-defined / BCL `op_Implicit` (e.g.
                        // `[]uint8 -> System.ReadOnlySpan[uint8]`,
                        // `Span[uint8] -> ReadOnlySpan[uint8]`,
                        // `Memory[T] -> ReadOnlyMemory[T]`). Built-in
                        // conversions classify above and never reach this
                        // fallback, so existing imported-call overloads keep
                        // selecting unchanged; this only inserts the missing
                        // `op_Implicit` call (as a BoundClrConversionCallExpression)
                        // that the emitter already knows how to lower, mirroring
                        // the user-function argument-coercion path. Without it
                        // the emitter pushed the source type directly and
                        // produced unverifiable IL at imported call sites.
                        rebound = udcArg
                    } else if substituted != nil &&
                        argument.Type != effectiveTargetType &&
                        !IsNaturalStructuralDelegateTarget(argument.Type, effectiveTargetType) &&
                        (
                            !(
                                argument is BoundFunctionLiteralExpression ||
                                    ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument)
                            ) ||
                                !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(effectiveTargetType, out _)
                        ) {
                        // Issue #2391: overload resolution necessarily sees the
                        // receiver's erased CLR signature, but conversion must
                        // still honor the symbolic closed parameter recovered
                        // above. Do not silently pass an unrelated source type
                        // merely because both types share the same erasure
                        // (for example Other? and Color? both riding through
                        // Nullable<Int32>).
                        let sourceIndex = i - receiverArgCount
                        let location = if call != nil && sourceIndex >= 0 && sourceIndex < call.Arguments.Count {
                            call.Arguments[sourceIndex].Location
                        } else {
                            call?.Location ?? default(TextLocation)
                        }
                        rebound = BindConversion(location, argument, effectiveTargetType)
                    } else if argument.Type != targetType &&
                        NeedsBindClrParameterConversion(argument.Type, parameterType, substituted) &&
                        ChannelTypeSymbol.TryGetChannelShape(argument.Type, out _, out _, out _) &&
                        ChannelTypeSymbol.TryGetChannelShape(targetType, out _, out _, out _) {
                        // Issue #3982: the arms above all end in "leave the
                        // argument alone", which is how G# stays lenient about a
                        // CLR parameter's declared nullability (a `string?`
                        // reaches a `string` parameter because nothing here
                        // classifies and nothing here complains). For a channel
                        // pair that silence is not leniency, it is invalid IL:
                        // the ADR-0174 D2 lattice is the ONLY thing that turns a
                        // `Chan<T>` into the `ChannelReader<T>`/`ChannelWriter<T>`
                        // the parameter wants, so if it declined there is no
                        // `get_Reader` to emit and the raw channel is pushed at a
                        // slot that cannot accept it (ilverify StackUnexpected,
                        // and a hard crash at run time). Applicability now ranks
                        // a channel candidate on ERASED shapes, where an element
                        // with no CLR identity is indistinguishable from a
                        // genuine `object` — so a `chan[Pair]` can reach a
                        // genuinely non-generic `ChannelReader[object]`
                        // parameter. Diagnose that pair by name here instead of
                        // emitting it. `NeedsBindClrParameterConversion` keeps a
                        // pair that is already CLR-identical (a `chan[int32]`
                        // argument at a `Chan[int32]` parameter) on the silent
                        // path it has always taken.
                        let channelSourceIndex = i - receiverArgCount
                        let channelLocation = if call != nil &&
                            channelSourceIndex >= 0 &&
                            channelSourceIndex < call.Arguments.Count {
                            call.Arguments[channelSourceIndex].Location
                        } else {
                            call?.Location ?? default(TextLocation)
                        }
                        rebound = BindConversion(channelLocation, argument, targetType)
                    } else if argument.Type != rejectionTargetType &&
                        (
                            Conversion.NeedsSymbolicNominalProof(argument.Type) ||
                                Conversion.NeedsSymbolicNominalProof(rejectionTargetType)
                        ) &&
                        !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                            argument.Type,
                            rejectionTargetType
                        ) {
                        // CLR argument applicability admits nominal array covariance.
                        let covariantArray = Conversion.IsCovariantArrayUpcast(
                            argument.Type.StripReferenceNullability(deep: true),
                            unifiedBranchyTarget.StripReferenceNullability(deep: true)
                        )
                        rebound = BindConversion(
                            rejectionLocation,
                            argument,
                            unifiedBranchyTarget,
                            allowExplicit: covariantArray
                        )
                    }
                }
            }
            if rebound != arguments[i] && builder == nil {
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

    /// ADR-0056 (#344), low-hanging-fruit item #3: a call argument whose
    /// declared parameter type is reachable only through a user-defined CLR
    /// `op_Implicit` (e.g. `[]T -> System.ReadOnlySpan[T]` /
    /// `Span[T]`) is converted here, the same way local-init / explicit-
    /// target conversions go through (cref:BindConversion(TextLocation, BoundExpression, TypeSymbol, bool,
    /// ParameterSymbol)).
    /// Built-in conversions (identity, numeric widening, ...) classify
    /// earlier and never reach this fallback, so existing overloads keep
    /// selecting unchanged. Returns true and emits a
    /// (cref:BoundClrConversionCallExpression) when a user-defined
    /// implicit conversion applies; false leaves the argument as-is.
    /// @param argument The bound source argument.
    /// @param expectedType The expected parameter type.
    /// @param converted On `true`, the rebound
    /// argument carrying the user-defined conversion call.
    /// @returns Whether a user-defined implicit conversion was applied.
    func TryApplyUserDefinedImplicitArgumentConversion(
        argument BoundExpression,
        expectedType TypeSymbol?,
        out converted BoundExpression
    ) bool {
        var argument = argument
        if tryGetReboundSibling != nil && tryGetReboundSibling!!(argument) is {} reboundSibling {
            argument = reboundSibling
        }
        let beforeVersion = expressionNarrowingVersion?.Invoke() ?? 0
        if TryApplyUserDefinedImplicitArgumentConversionCore(argument, expectedType, out converted) {
            onConversionBound?.Invoke(argument, converted, beforeVersion)
            return true
        }
        return false
    }

    /// Issue #4321: applies the source operator that waived an inner-nullability
    /// container rejection (cref:IsContainerNullabilityRejection) for this
    /// argument. A call that accepts such an argument must run this operator; an
    /// unconverted argument would alias the strict container through the nullable view.
    /// @param argument The bound argument.
    /// @param targetType The nullability-aware parameter type.
    /// @param converted The converted argument on success.
    /// @returns `true` when the rejection applies and the selected operator was bound.
    func TryApplyContainerWaivingOperator(
        argument BoundExpression,
        targetType TypeSymbol,
        out converted BoundExpression
    ) bool {
        converted = argument
        if argument.Type is not{} sourceType ||
            !IsBuiltInContainerNullabilityRejection(sourceType, targetType) ||
            !TrySelectContainerWaivingOperator(sourceType, targetType, out var method, out var owner, out var lifted) {
            return false
        }
        converted = if lifted {
            cast[BoundExpression](BoundClrConversionCallExpression(nil, argument, method, owner, targetType))
        } else {
            BindUserDefinedSymbolConversion(
                argument.Syntax?.Location ?? default(TextLocation),
                argument,
                targetType,
                method,
                owner,
                allowExplicit: false
            )
        }
        recordConvertedArgument?(argument, converted)
        return true
    }

    func CanApplyUserDefinedImplicitArgumentConversion(argument BoundExpression?, expectedType TypeSymbol?) bool {
        if argument == nil || expectedType == nil {
            return false
        }
        if argument.Type.IsStatedNullable &&
            TryResolveLiftedUserDefinedSymbolConversion(
                argument.Type,
                expectedType,
                allowExplicit: false,
                out _,
                out _
            ) {
            return true
        }
        if argument.Type != TypeSymbol.Error &&
            TryResolveSymbolicImportedConversion(argument.Type, expectedType, out var symbolicConvMethod) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                argument.Type,
                expectedType,
                symbolicConvMethod
            ) {
            return true
        }
        if argument.Type != TypeSymbol.Error &&
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                argument.Type,
                expectedType,
                allowExplicit: false,
                out var metaArgConv
            ) &&
            !metaArgConv.FailsNullabilityContract {
            return true
        }
        if MetadataTypeSymbolQueries.HasLegacyClrType(argument.Type) &&
            MetadataTypeSymbolQueries.HasLegacyClrType(expectedType) &&
            argument.Type != TypeSymbol.Error &&
            ClrOperatorResolution.TryResolveConversionForTypes(
                argument.Type,
                expectedType,
                allowExplicit: false,
                out var convMethod,
                out _
            ) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(argument.Type, expectedType, convMethod) {
            return true
        }
        if argument.Type != nil &&
            argument.Type != TypeSymbol.Error &&
            TryResolveSymbolicImportedConversion(argument.Type, expectedType, out var openConvMethod) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                argument.Type,
                expectedType,
                openConvMethod
            ) {
            return true
        }
        if argument.Type != nil &&
            argument.Type != TypeSymbol.Error &&
            TryResolveUserDefinedSymbolConversion(argument.Type, expectedType, allowExplicit: false, out _, out _) {
            return true
        }
        return argument.Type != nil &&
            argument.Type != TypeSymbol.Error &&
            UnionTypeOperations.TryResolveUnionConversion(
                argument.Type,
                expectedType,
                argument,
                out _,
                out var unionArgStatus,
                out _,
                out _,
                out _
            ) &&
            unionArgStatus == UnionConversionStatus.Unique
    }

    private func TryApplyUserDefinedImplicitArgumentConversionCore(
        argument BoundExpression,
        expectedType TypeSymbol?,
        out converted BoundExpression
    ) bool {
        if expectedType != nil &&
            VariadicCarriers.GetImplicitArraySpanOperand(argument.Type, expectedType) is {} operandType {
            let bareSource = argument.Type.StripReferenceNullability(deep: true)
            let bareTarget = expectedType.StripReferenceNullability(deep: true)
            let bareOperand = operandType.StripReferenceNullability(deep: true)
            if bareOperand != argument.Type || bareTarget != expectedType {
                var spanOperand = argument
                if bareSource != argument.Type {
                    spanOperand = BoundConversionExpression(nil, bareSource, spanOperand)
                }
                if bareOperand != bareSource {
                    spanOperand = BoundConversionExpression(nil, bareOperand, spanOperand)
                }
                if TryApplyImplicitArgumentOperator(spanOperand, bareTarget, out converted) {
                    if bareTarget != expectedType {
                        converted = BoundConversionExpression(nil, expectedType, converted)
                    }
                    recordConvertedArgument?(argument, converted)
                    return true
                }
            }
        }
        return TryApplyImplicitArgumentOperator(argument, expectedType, out converted)
    }

    private func TryApplyImplicitArgumentOperator(
        argument BoundExpression,
        expectedType TypeSymbol?,
        out converted BoundExpression
    ) bool {
        if argument.Type.IsStatedNullable &&
            TryResolveLiftedUserDefinedSymbolConversion(
                argument.Type,
                expectedType!!,
                allowExplicit: false,
                out var liftedMethod,
                out var liftedOwner
            ) {
            converted = BoundClrConversionCallExpression(nil, argument, liftedMethod, liftedOwner, expectedType!!)
            recordConvertedArgument?(argument, converted)
            return true
        }
        // Issue #4350: resolve symbolic generic pairs before the erased CLR
        // branch can bind the `<object>` operator.
        if argument.Type != TypeSymbol.Error &&
            TryResolveSymbolicImportedConversion(argument.Type, expectedType, out var symbolicConvMethod) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                argument.Type,
                expectedType!!,
                symbolicConvMethod
            ) {
            converted = BoundClrConversionCallExpression(nil, argument, symbolicConvMethod, expectedType!!)
            recordConvertedArgument?(argument, converted)
            return true
        }
        if argument.Type != TypeSymbol.Error &&
            TryResolveMetadataImportedConversionMethod(
                argument.Type,
                expectedType,
                allowExplicit: false,
                out var metaArgMethod
            ) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                argument.Type,
                expectedType!!,
                metaArgMethod
            ) {
            converted = BoundClrConversionCallExpression(nil, argument, metaArgMethod, expectedType!!)
            recordConvertedArgument?(argument, converted)
            return true
        }
        if MetadataTypeSymbolQueries.HasLegacyClrType(argument.Type) &&
            MetadataTypeSymbolQueries.HasLegacyClrType(expectedType) &&
            argument.Type != TypeSymbol.Error &&
            ClrOperatorResolution.TryResolveConversionForTypes(
                argument.Type,
                expectedType,
                allowExplicit: false,
                out var convMethod,
                out _
            ) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(argument.Type, expectedType!!, convMethod) {
            converted = BoundClrConversionCallExpression(nil, argument, convMethod, expectedType!!)
            recordConvertedArgument?(argument, converted)
            return true
        }
        // Issue #3932: an IMPORTED conversion operator whose declaring generic
        // is closed over an OPEN type parameter — `[]T -> Memory[T]` — reaches
        // neither branch here. The CLR branch above needs both sides to have a
        // reflectible `ClrType` and an open `[]T` has none; the symbolic branch
        // below only knows same-package operators. So the conversion was simply
        // dropped and the emitter wrote the raw array into a `Memory[T]` slot.
        // Resolve it off the target's OPEN definition instead, which is where
        // `Memory`1::op_Implicit(!0[])` actually lives.
        if argument.Type != nil &&
            expectedType != nil &&
            argument.Type != TypeSymbol.Error &&
            TryResolveSymbolicImportedConversion(argument.Type, expectedType, out var openConvMethod) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                argument.Type,
                expectedType,
                openConvMethod
            ) {
            converted = BoundClrConversionCallExpression(nil, argument, openConvMethod, expectedType)
            recordConvertedArgument?(argument, converted)
            return true
        }
        // Issue #1017: same-package user-defined implicit conversion operators
        // are modelled as static op_Implicit FunctionSymbols and have no
        // reflectible ClrType during binding, so resolve them symbolically.
        if argument.Type != nil &&
            expectedType != nil &&
            argument.Type != TypeSymbol.Error &&
            TryResolveUserDefinedSymbolConversion(
                argument.Type,
                expectedType,
                allowExplicit: false,
                out var userConvOp,
                out var userConvOwner
            ) {
            converted = BindUserDefinedSymbolConversion(
                argument.Syntax?.Location ?? default(TextLocation),
                argument,
                expectedType,
                userConvOp,
                userConvOwner,
                allowExplicit: false
            )
            recordConvertedArgument?(argument, converted)
            return true
        }
        if argument.Type != nil &&
            expectedType != nil &&
            argument.Type != TypeSymbol.Error &&
            UnionTypeOperations.TryResolveUnionConversion(
                argument.Type,
                expectedType,
                argument,
                out var argUnionCase,
                out _,
                out var argTargetUnionType,
                out var argUnionInfo,
                out var argWrapNullable,
                binderCtx.References
            ) &&
            argUnionCase != nil &&
            argUnionInfo != nil {
            converted = UnionTypeOperations.BindUnionConversion(
                this,
                argument.Syntax?.Location ?? default(TextLocation),
                argument,
                expectedType,
                argUnionCase,
                argTargetUnionType,
                argUnionInfo,
                argWrapNullable,
                binderCtx.References
            )
            recordConvertedArgument?(argument, converted)
            return true
        }
        converted = argument
        return false
    }

    // ----- Method-group → delegate conversions -----
    /// Issue #337: resolves a CLR member method group whose target delegate
    /// signature drives overload selection. Produces a
    /// (cref:BoundClrMethodGroupExpression) carrying the resolved
    /// (cref:MethodInfo) (or a (cref:BoundErrorExpression)
    /// with a diagnostic when no compatible candidate exists).
    /// @param diagnosticLocation The location for reported diagnostics.
    /// @param group The unresolved CLR method group.
    /// @param targetType The target delegate type.
    /// @returns The shaped bound expression.
    func BindClrMethodGroupConversion(
        diagnosticLocation TextLocation,
        group BoundClrMethodGroupExpression,
        targetType TypeSymbol,
        markAmbiguous(() -> void)? = nil
    ) BoundExpression {
        let delegateClr Type? = if MetadataTypeSymbolQueries.TryGetReflectionType(
            targetType,
            binderCtx.References,
            out var resolvedDelegateClr,
            allowSymbolicErasure: true
        ) {
            resolvedDelegateClr
        } else {
            nil
        }
        var invokeParameterTypes []Type
        var invokeReturnType Type
        var targetParameterRefKinds ImmutableArray[RefKind]
        var targetReturnRefKind = RefKind.None
        if delegateClr != nil && ClrTypeUtilities.IsDelegateType(delegateClr) {
            // Issue #3752 (#3705, family 3): the direct `Invoke` probe is the fast
            // path, but it is unreachable whenever the target's CLR type closed a
            // live `System.Func`n`/`Action`n` over a type projected from the
            // compilation's MetadataLoadContext — `(Type) -> Type` under any
            // `/reference:` compile. `MakeGenericType` then yields a
            // `TypeBuilderInstantiation`, whose `GetMethod("Invoke")` throws
            // `NotSupportedException` and whose `GetMethodSafe` wrapper answers
            // null, so EVERY method-group conversion at a function type over an
            // imported type failed with GS0218 while the same conversion over
            // `string`/`int32` (host runtime types) succeeded. `ClrLoadContext`
            // already carries the cross-context decomposition the sibling delegate
            // probes (#932, #3681, #3697) go through; this one was the outlier.
            let invoke MethodInfo? = delegateClr.GetMethodSafe("Invoke")
            if invoke != nil {
                let invokeParams = invoke.GetParameters()
                invokeParameterTypes = [invokeParams.Length]Type
                for var i = 0; i < invokeParams.Length; i++ {
                    invokeParameterTypes[i] = invokeParams[i].ParameterType
                }
                invokeReturnType = invoke.ReturnType
                targetParameterRefKinds = DelegateRefKindUtilities.GetParameterRefKinds(invoke)
                targetReturnRefKind = RefCapabilities.GetReturnRefKind(invoke)
            } else if ClrLoadContext.TryGetDelegateSignature(
                delegateClr,
                out var crossContextParams,
                out var crossContextReturn
            ) {
                targetParameterRefKinds = DelegateRefKindUtilities.GetDelegateParameterRefKinds(
                    delegateClr,
                    crossContextParams.Length,
                    out targetReturnRefKind
                )
                if targetParameterRefKinds.Length != crossContextParams.Length {
                    targetParameterRefKinds = ImmutableArray.CreateRange(
                        Enumerable.Repeat(RefKind.None, crossContextParams.Length)
                    )
                }
                // TryGetDelegateSignature reduces by-ref slots to their pointee
                // (#2802); candidate `MethodInfo`s still spell them `T&`, so
                // re-form the managed-pointer shape for the ref-kind-bearing slots
                // before overload resolution compares them.
                invokeParameterTypes = [crossContextParams.Length]Type
                for var i = 0; i < crossContextParams.Length; i++ {
                    invokeParameterTypes[i] = if targetParameterRefKinds[i] == RefKind.None {
                        crossContextParams[i]
                    } else {
                        crossContextParams[i].MakeByRefType()
                    }
                }
                invokeReturnType = if targetReturnRefKind == RefKind.None || crossContextReturn.IsByRef {
                    crossContextReturn
                } else {
                    crossContextReturn.MakeByRefType()
                }
            } else {
                Diagnostics.ReportCannotConvertMethodGroup(
                    diagnosticLocation,
                    group.MethodName,
                    Invariant.Required(
                        targetType,
                        "method-group conversion has a target type",
                        expression: "targetType"
                    )
                )
                return BoundErrorExpression(nil)
            }
        } else if targetType != nil &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var symbolicTargetFn) &&
            symbolicTargetFn != nil {
            // Synthesized by-ref function types `(ref int32) -> R` and user-declared
            // G# delegates have `ClrType == nil`; project their symbolic signature to
            // CLR parameter/return shapes so method-group resolution binds them identically
            // to CLR delegate targets.
            targetParameterRefKinds = GetMethodGroupTargetRefKinds(
                targetType,
                symbolicTargetFn.ParameterTypes.Length,
                out targetReturnRefKind
            )
            invokeParameterTypes = [symbolicTargetFn.ParameterTypes.Length]Type
            for var i = 0; i < symbolicTargetFn.ParameterTypes.Length; i++ {
                let rawParam = symbolicTargetFn.ParameterTypes[i]
                let paramPointee = if rawParam is ByRefTypeSymbol byRefParam {
                    byRefParam.PointeeType
                } else {
                    rawParam
                }
                var paramClr Type? = NullableTypeSymbol.GetEffectiveClrType(paramPointee)
                if paramClr == nil && !MemberLookup.TryProjectErasedClrType(paramPointee, out paramClr) {
                    Diagnostics.ReportCannotConvertMethodGroup(diagnosticLocation, group.MethodName, targetType)
                    return BoundErrorExpression(nil)
                }
                invokeParameterTypes[i] = if targetParameterRefKinds[i] == RefKind.None || paramClr.IsByRef {
                    paramClr
                } else {
                    paramClr.MakeByRefType()
                }
            }
            if symbolicTargetFn.ReturnType == TypeSymbol.Void {
                invokeReturnType = typeof(Void)
            } else {
                let rawReturn = symbolicTargetFn.ReturnType
                let returnPointee = if rawReturn is ByRefTypeSymbol byRefRet { byRefRet.PointeeType } else { rawReturn }
                var returnClr Type? = NullableTypeSymbol.GetEffectiveClrType(returnPointee)
                if returnClr == nil && !MemberLookup.TryProjectErasedClrType(returnPointee, out returnClr) {
                    Diagnostics.ReportCannotConvertMethodGroup(diagnosticLocation, group.MethodName, targetType)
                    return BoundErrorExpression(nil)
                }
                invokeReturnType = if targetReturnRefKind == RefKind.None || returnClr.IsByRef {
                    returnClr
                } else {
                    returnClr.MakeByRefType()
                }
            }
        } else {
            return MethodGroupDiagnostics.ReportRequiresTarget(Diagnostics, group, diagnosticLocation)
        }
        var closesExtensionReceiver = group.Receiver != nil
        for candidate in group.Candidates {
            closesExtensionReceiver &= candidate.IsStatic
        }
        let targetFunctionForSymbols FunctionTypeSymbol? = if targetType != nil &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var lambdaTargetFn) {
            lambdaTargetFn
        } else {
            nil
        }
        let argTypes = [invokeParameterTypes.Length + (if closesExtensionReceiver { 1 } else { 0 })]Type
        if closesExtensionReceiver {
            let receiver = Invariant.Required(
                group.Receiver,
                "a static method-group extension receiver was established",
                expression: "group.Receiver"
            )
            var receiverClr Type? = NullableTypeSymbol.GetEffectiveClrType(receiver.Type)
            if receiverClr == nil && !MemberLookup.TryProjectErasedClrType(receiver.Type, out receiverClr) {
                Diagnostics.ReportCannotConvertMethodGroup(
                    diagnosticLocation,
                    group.MethodName,
                    Invariant.Required(
                        targetType,
                        "method-group conversion has a target type",
                        expression: "targetType"
                    )
                )
                return BoundErrorExpression(nil)
            }
            argTypes[0] = receiverClr
        }
        for var i = 0; i < invokeParameterTypes.Length; i++ {
            var argumentType = invokeParameterTypes[i]
            // Project the reduced receiver and delegate inputs consistently.
            // The symbolic slot check still verifies their real types.
            if closesExtensionReceiver &&
                targetParameterRefKinds[i] == RefKind.None &&
                targetFunctionForSymbols != nil &&
                i < targetFunctionForSymbols.ParameterTypes.Length &&
                TypeSymbol.ContainsSameCompilationUserType(targetFunctionForSymbols.ParameterTypes[i]) &&
                MemberLookup.TryProjectErasedClrType(
                    targetFunctionForSymbols.ParameterTypes[i],
                    binderCtx.References,
                    out var projectedArgument
                ) {
                argumentType = projectedArgument
            }
            argTypes[i + (if closesExtensionReceiver { 1 } else { 0 })] = argumentType
        }
        let hasByRefTarget = targetParameterRefKinds.Any((kind RefKind) -> kind != RefKind.None)
        let applicable = List[MethodInfo]()
        var missingCandidateArgRef MissingAssemblyReferenceInfo? = nil
        for candidate in group.Candidates {
            let candidateParameters = ImportedFunctionSymbol.GetLogicalParameters(candidate, out var hasHiddenContext)
            if candidateParameters.Length != argTypes.Length {
                continue
            }
            if closesExtensionReceiver && DelegateRefKindUtilities.GetParameterRefKinds(candidate)[0] != RefKind.None {
                continue
            }
            let deferGenericParameterChecks = candidate.IsGenericMethodDefinition &&
                (!hasHiddenContext || !hasByRefTarget)
            if RefCapabilities.GetReturnRefKind(candidate) != targetReturnRefKind ||
                (
                    !(deferGenericParameterChecks && candidate.ReturnType.ContainsGenericParameters) &&
                        !IsMethodGroupReturnCompatible(candidate.ReturnType, invokeReturnType)
                ) {
                continue
            }
            var candidateRefKinds = DelegateRefKindUtilities.GetParameterRefKinds(
                candidate,
                skipFirstParameter: closesExtensionReceiver
            )
            if hasHiddenContext {
                candidateRefKinds = candidateRefKinds.RemoveAt(candidateRefKinds.Length - 1)
            }
            if !RefCapabilities.DeclarationSlotRefKindsCompatible(candidateRefKinds, targetParameterRefKinds) {
                continue
            }
            var parameterTypesMatch = true
            // Ordinary open generic methods defer slot compatibility until
            // inference closes them. Hidden-context by-ref adapters do not yet
            // support generic closure, so keep rejecting those safely.
            for var i = 0; i < targetParameterRefKinds.Length; i++ {
                let candidateParameterType = candidateParameters[
                    i + (if closesExtensionReceiver { 1 } else { 0 })
                ].ParameterType
                if if targetParameterRefKinds[i] != RefKind.None {
                    !deferGenericParameterChecks && !candidateParameterType.IsSameAs(invokeParameterTypes[i])
                } else {
                    !deferGenericParameterChecks &&
                        ClrOverloadResolution.ClassifyImplicit(
                            candidateParameterType,
                            invokeParameterTypes[i]
                        ) == ClrOverloadResolution
                            .ImplicitConversionKind
                            .None
                } {
                    if targetParameterRefKinds[i] == RefKind.None &&
                        missingCandidateArgRef == nil &&
                        MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                            invokeParameterTypes[i],
                            binderCtx.References,
                            out var failedCandidateArgMissing
                        ) {
                        missingCandidateArgRef = failedCandidateArgMissing
                    }
                    parameterTypesMatch = false
                    break
                }
            }
            if !parameterTypesMatch {
                continue
            }
            applicable.Add(candidate)
        }
        if missingCandidateArgRef is {} missingArgFromFilter {
            Diagnostics.ReportMissingAssemblyReference(
                diagnosticLocation,
                missingArgFromFilter.TypeName,
                missingArgFromFilter.AssemblyName
            )
            return BoundErrorExpression(nil)
        }
        if applicable.Count > 0 {
            // Issue #1812: no interpolatedStringArgs flag applies here — this
            // resolves a method-GROUP-to-delegate conversion (e.g. `var x
            // Action = SomeClass.SomeMethod;`), matching candidate overloads
            // against the target delegate's Invoke parameter shape. There is
            // no user-supplied call-argument syntax at all (argTypes are the
            // delegate's own parameter types), so no argument could ever be an
            // interpolated-string literal in the first place.
            // The same applies to constant-narrowing: there are no bound call
            // arguments here, only the target delegate signature.
            // The CLR resolver models by-ref arguments as addresses, while a
            // delegate signature supplies pointee types. The filter above has
            // already checked every closed slot, so a sole closed by-ref
            // candidate is final. Open generic candidates still need inference.
            using let _ = CallCandidateRecorder.Enter(false)
            var symbolicMethodGroupArgs = default(ImmutableArray[TypeSymbol])
            let declaringOwnerType TypeSymbol? = if !closesExtensionReceiver {
                let rawOwner = group.Receiver?.Type ?? group.DeclaringTypeSymbol
                if rawOwner is ByRefTypeSymbol byRefOwner {
                    byRefOwner.PointeeType
                } else {
                    rawOwner
                }
            } else {
                default(TypeSymbol?)
            }
            if (closesExtensionReceiver && group.Receiver != nil) || targetFunctionForSymbols != nil {
                let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol](argTypes.Length)
                if closesExtensionReceiver && group.Receiver is {} extensionReceiver {
                    symBuilder.Add(extensionReceiver.Type)
                }
                for var i = 0; i < invokeParameterTypes.Length; i++ {
                    let symParam TypeSymbol = if targetFunctionForSymbols != nil &&
                        i < targetFunctionForSymbols.ParameterTypes.Length {
                        let candidateParam = targetFunctionForSymbols.ParameterTypes[i]
                        if targetParameterRefKinds[i] != RefKind.None && candidateParam is ByRefTypeSymbol byRefParam {
                            byRefParam.PointeeType
                        } else {
                            candidateParam
                        }
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(
                            invokeParameterTypes[i],
                            NullabilityFreeReason.TypeStructure
                        )
                    }
                    symBuilder.Add(symParam)
                }
                symbolicMethodGroupArgs = symBuilder.MoveToImmutable()
            }
            let openParamOffset = if closesExtensionReceiver { 1 } else { 0 }
            let BuildEffectiveMethodArgs = func(
                closedMethod MethodInfo,
                candidateSymbolicArgs ImmutableArray[TypeSymbol?]
            ) ImmutableArray[TypeSymbol?] {
                let closedMethodArgsForSig = closedMethod.GetGenericArguments()
                let effectiveMethodArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](
                    closedMethodArgsForSig.Length
                )
                for var j = 0; j < closedMethodArgsForSig.Length; j++ {
                    let symArg TypeSymbol? = if !candidateSymbolicArgs.IsDefaultOrEmpty &&
                        j < candidateSymbolicArgs.Length &&
                        candidateSymbolicArgs[j] != nil {
                        candidateSymbolicArgs[j]
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(
                            closedMethodArgsForSig[j],
                            NullabilityFreeReason.TypeStructure
                        )
                    }
                    effectiveMethodArgsBuilder.Add(symArg)
                }
                return effectiveMethodArgsBuilder.MoveToImmutable()
            }
            let IsSlotConversionSafe = func(source TypeSymbol, target TypeSymbol) bool {
                return ConversionClassifier.IsClrMethodGroupSlotConversionSafe(source, target)
            }
            let IsSymbolicInputSlotCompatible = func(
                closedCandidate MethodInfo,
                argIndex int32,
                candidateSymbolicArgs ImmutableArray[TypeSymbol?]
            ) bool {
                return ConversionClassifier.IsClrMethodGroupInputSlotCompatible(
                    closedCandidate,
                    argIndex,
                    candidateSymbolicArgs,
                    declaringOwnerType,
                    closesExtensionReceiver,
                    group.Receiver?.Type,
                    if targetFunctionForSymbols != nil {
                        targetFunctionForSymbols.ParameterTypes
                    } else {
                        default(ImmutableArray[TypeSymbol])
                    },
                    targetParameterRefKinds
                )
            }
            var groupResolution ClrOverloadResolution.Result[MethodInfo]? = nil
            var resolvedMethod MethodInfo? = if hasByRefTarget &&
                applicable.Count == 1 &&
                !applicable[0].IsGenericMethodDefinition {
                applicable[0]
            } else {
                let resolvedResult = ClrOverloadResolution.Resolve(
                    applicable,
                    argTypes,
                    projectTypeArgument: binderCtx.References?.MapClrTypeToReferences,
                    recoverTypeArgSymbols: if !symbolicMethodGroupArgs.IsDefaultOrEmpty {
                        (closed MethodInfo, isExpanded bool) -> MemberLookup.BuildSymbolicMethodTypeArgs(
                            closed,
                            ImmutableArray[TypeSymbol].Empty,
                            symbolicMethodGroupArgs,
                            isExpanded
                        )
                    } else {
                        default(((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?)
                    },
                    symbolicArgTypes: if !symbolicMethodGroupArgs.IsDefaultOrEmpty {
                        symbolicMethodGroupArgs
                    } else {
                        default(IReadOnlyList[TypeSymbol]?)
                    },
                    symbolicArgumentConversionClassifier: if !symbolicMethodGroupArgs.IsDefaultOrEmpty {
                        (
                            argIndex int32,
                            _ Type,
                            candidateParam ParameterInfo,
                            candidateSymbolicArgs ImmutableArray[TypeSymbol?]
                        ) -> if candidateParam.Member is MethodInfo closedCandidate &&
                            !IsSymbolicInputSlotCompatible(closedCandidate, argIndex, candidateSymbolicArgs) {
                            cast[ClrOverloadResolution.ImplicitConversionKind?](
                                ClrOverloadResolution.ImplicitConversionKind.None
                            )
                        } else {
                            default(ClrOverloadResolution.ImplicitConversionKind?)
                        }
                    } else {
                        default(
                            (
                                (
                                    int32,
                                    Type,
                                    ParameterInfo,
                                    ImmutableArray[TypeSymbol?]
                                ) -> ClrOverloadResolution.ImplicitConversionKind?
                            )?
                        )
                    },
                    trailingParameterCountToIgnore: (candidate MethodBase) -> if candidate is MethodInfo method &&
                        ImportedFunctionSymbol.HasHiddenContextParameter(method) {
                        1
                    } else {
                        0
                    }
                )
                groupResolution = resolvedResult
                resolvedResult.Best
            }
            if resolvedMethod != nil && !IsMethodGroupReturnCompatible(resolvedMethod.ReturnType, invokeReturnType) {
                resolvedMethod = nil
            }
            var resolvedSymbolicArgs = default(ImmutableArray[TypeSymbol?])
            if resolvedMethod != nil && (targetFunctionForSymbols != nil || !symbolicMethodGroupArgs.IsDefaultOrEmpty) {
                let selectedMethod = resolvedMethod
                if selectedMethod.IsGenericMethod && !symbolicMethodGroupArgs.IsDefaultOrEmpty {
                    resolvedSymbolicArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                        selectedMethod,
                        ImmutableArray[TypeSymbol].Empty,
                        symbolicMethodGroupArgs,
                        isExpanded: false
                    )
                }
                let selectedParameters = ImportedFunctionSymbol.GetLogicalParameters(selectedMethod, out _)
                if closesExtensionReceiver &&
                    selectedParameters.Length > 0 &&
                    !IsSymbolicInputSlotCompatible(selectedMethod, 0, resolvedSymbolicArgs) {
                    resolvedMethod = nil
                }
                if resolvedMethod != nil && targetFunctionForSymbols != nil {
                    for var i = 0; i < targetFunctionForSymbols.ParameterTypes.Length; i++ {
                        if !IsSymbolicInputSlotCompatible(selectedMethod, i + openParamOffset, resolvedSymbolicArgs) {
                            resolvedMethod = nil
                            break
                        }
                    }
                }
                if resolvedMethod != nil &&
                    targetFunctionForSymbols != nil &&
                    targetFunctionForSymbols.ReturnType != TypeSymbol.Void &&
                    targetFunctionForSymbols.ReturnType != TypeSymbol.Error &&
                    !selectedMethod.ReturnType.IsSameAs(typeof(Void)) {
                    let symbolicReturn TypeSymbol = if selectedMethod.IsGenericMethod {
                        let openMethodForSig = if selectedMethod.IsGenericMethodDefinition {
                            selectedMethod
                        } else {
                            selectedMethod.GetGenericMethodDefinition()
                        }
                        let effectiveMethodArgsForSig = BuildEffectiveMethodArgs(selectedMethod, resolvedSymbolicArgs)
                        if declaringOwnerType != nil {
                            MemberLookup.GetClrMethodReturnTypeSymbol(
                                declaringOwnerType,
                                selectedMethod,
                                effectiveMethodArgsForSig
                            )
                        } else {
                            MemberLookup.GetClrOpenMethodReturnTypeSymbol(
                                openMethodForSig,
                                openMethodForSig.DeclaringType,
                                ImmutableArray[TypeSymbol].Empty,
                                effectiveMethodArgsForSig
                            )
                        }
                    } else if declaringOwnerType != nil {
                        MemberLookup.GetClrMethodReturnTypeSymbol(declaringOwnerType, selectedMethod)
                    } else {
                        ClrNullability.GetReturnTypeSymbol(selectedMethod)
                    }
                    if symbolicReturn != TypeSymbol.Void && symbolicReturn != TypeSymbol.Error {
                        if selectedMethod.ReturnType.IsByRef || symbolicReturn is ByRefTypeSymbol {
                            let returnPointee = if symbolicReturn is ByRefTypeSymbol br {
                                br.PointeeType
                            } else {
                                symbolicReturn
                            }
                            let targetPointee = if targetFunctionForSymbols.ReturnType is ByRefTypeSymbol tbr {
                                tbr.PointeeType
                            } else {
                                targetFunctionForSymbols.ReturnType
                            }
                            if !Binder.SameConstraintType(returnPointee, targetPointee) {
                                resolvedMethod = nil
                            }
                        } else {
                            let effectiveInputTypes = ConditionalReturnNarrowing.BuildMethodGroupInputTypes(
                                if closesExtensionReceiver { group.Receiver?.Type } else { default(TypeSymbol?) },
                                targetFunctionForSymbols.ParameterTypes
                            )
                            let effectiveReturn = ConditionalReturnNarrowing.ApplyForParameterTypes(
                                selectedMethod,
                                effectiveInputTypes,
                                symbolicReturn
                            )
                            if !IsSlotConversionSafe(effectiveReturn, targetFunctionForSymbols.ReturnType) {
                                resolvedMethod = nil
                            }
                        }
                    }
                }
            }
            if resolvedMethod != nil && hasByRefTarget {
                let resolvedParameters = ImportedFunctionSymbol.GetLogicalParameters(resolvedMethod, out _)
                for var i = 0; i < targetParameterRefKinds.Length; i++ {
                    if targetParameterRefKinds[i] != RefKind.None &&
                        !resolvedParameters[i + (if closesExtensionReceiver { 1 } else { 0 })].ParameterType.IsSameAs(
                            invokeParameterTypes[i]
                        ) {
                        resolvedMethod = nil
                        break
                    }
                }
            }
            let canAccessInternals = (t Type?) -> t != nil && binderCtx.CanAccessInternalMembers(t.Assembly)
            let canAccessProtected = (t Type?) -> t != nil &&
                isFamilyAccessibleClrMember?.Invoke(t, group.Receiver) == true
            let methodGroupReceiverClr Type? = if MetadataTypeSymbolQueries.TryGetReflectionType(
                group.Receiver?.Type,
                binderCtx.References,
                out var resolvedGroupRecvClr,
                allowSymbolicErasure: true
            ) {
                resolvedGroupRecvClr
            } else {
                group.DeclaringType
            }
            if resolvedMethod != nil {
                if !closesExtensionReceiver {
                    if group.DeclaringType != nil &&
                        MissingAssemblyReferenceInspector.TryFindMissingMemberReference(
                            group.DeclaringType,
                            group.MethodName,
                            isStatic: resolvedMethod.IsStatic,
                            binderCtx.References,
                            out var missingGroupRef,
                            canAccessInternalsOf: canAccessInternals,
                            canAccessProtectedOf: canAccessProtected,
                            callArgCount: invokeParameterTypes.Length,
                            checkHierarchy: false,
                            maxLevel: resolvedMethod.DeclaringType,
                            exactArityOnly: true,
                            includeDataMembers: true
                        ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            diagnosticLocation,
                            missingGroupRef.TypeName,
                            missingGroupRef.AssemblyName
                        )
                        return BoundErrorExpression(nil)
                    }
                } else {
                    if methodGroupReceiverClr != nil &&
                        MissingAssemblyReferenceInspector.TryFindMissingMemberReference(
                            methodGroupReceiverClr,
                            group.MethodName,
                            isStatic: false,
                            binderCtx.References,
                            out var missingExtInstanceRef,
                            canAccessInternalsOf: canAccessInternals,
                            canAccessProtectedOf: canAccessProtected,
                            callArgCount: invokeParameterTypes.Length,
                            checkHierarchy: true,
                            exactArityOnly: true,
                            includeDataMembers: true
                        ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            diagnosticLocation,
                            missingExtInstanceRef.TypeName,
                            missingExtInstanceRef.AssemblyName
                        )
                        return BoundErrorExpression(nil)
                    }
                    if memberLookup.TryFindMissingImportedExtensionMethod(
                        methodGroupReceiverClr,
                        group.MethodName,
                        invokeParameterTypes.Length,
                        explicitTypeArgCount: 0,
                        out var missingExtGroupRef,
                        exactArityOnly: true
                    ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            diagnosticLocation,
                            missingExtGroupRef.TypeName,
                            missingExtGroupRef.AssemblyName
                        )
                        return BoundErrorExpression(nil)
                    }
                }
                let resolved = BoundClrMethodGroupExpression(
                    group.Syntax,
                    group.Receiver,
                    resolvedMethod,
                    Invariant.Required(
                        targetType,
                        "method-group conversion has a target type",
                        expression: "targetType"
                    ),
                    resolvedSymbolicArgs
                ){DeclaringTypeSymbol = group.DeclaringTypeSymbol}
                let requiredTargetType = Invariant.Required(
                    targetType,
                    "method-group conversion has a target type",
                    expression: "targetType"
                )
                if MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(requiredTargetType, out var functionTarget) {
                    let adapted = this.createClrMethodGroupAdapter(resolved, functionTarget)
                    if !object.ReferenceEquals(adapted, resolved) {
                        return if targetType is FunctionTypeSymbol {
                            adapted
                        } else {
                            cast[BoundExpression](BoundConversionExpression(group.Syntax, requiredTargetType, adapted))
                        }
                    }
                }
                return resolved
            }
            if groupResolution is {} failedRes {
                if failedRes.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                    markAmbiguous?.Invoke()
                }
                if failedRes.MissingAssemblyReference is {} failedMissingAsm {
                    Diagnostics.ReportMissingAssemblyReference(
                        diagnosticLocation,
                        failedMissingAsm.TypeName,
                        failedMissingAsm.AssemblyName
                    )
                    return BoundErrorExpression(nil)
                }
                if failedRes.MissingConstraintMethod != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                        failedRes.MissingConstraintMethod,
                        binderCtx.References,
                        out var failedConstraintMissing
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        diagnosticLocation,
                        failedConstraintMissing.TypeName,
                        failedConstraintMissing.AssemblyName
                    )
                    return BoundErrorExpression(nil)
                }
                if failedRes.MissingArgumentHierarchyType != nil &&
                    MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                        failedRes.MissingArgumentHierarchyType,
                        binderCtx.References,
                        out var failedArgMissing
                    ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        diagnosticLocation,
                        failedArgMissing.TypeName,
                        failedArgMissing.AssemblyName
                    )
                    return BoundErrorExpression(nil)
                }
            }
            let failedGroupOwnerClr Type? = group.DeclaringType ?? methodGroupReceiverClr
            if failedGroupOwnerClr != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingMemberReference(
                    failedGroupOwnerClr,
                    group.MethodName,
                    isStatic: group.Receiver == nil,
                    binderCtx.References,
                    out var missingFailedGroupRef,
                    canAccessInternalsOf: canAccessInternals,
                    canAccessProtectedOf: canAccessProtected,
                    callArgCount: invokeParameterTypes.Length,
                    checkHierarchy: true,
                    exactArityOnly: true
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    diagnosticLocation,
                    missingFailedGroupRef.TypeName,
                    missingFailedGroupRef.AssemblyName
                )
                return BoundErrorExpression(nil)
            }
            if group.Receiver != nil &&
                memberLookup.TryFindMissingImportedExtensionMethod(
                    methodGroupReceiverClr,
                    group.MethodName,
                    invokeParameterTypes.Length,
                    explicitTypeArgCount: 0,
                    out var missingFailedExtGroupRef,
                    exactArityOnly: true
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    diagnosticLocation,
                    missingFailedExtGroupRef.TypeName,
                    missingFailedExtGroupRef.AssemblyName
                )
                return BoundErrorExpression(nil)
            }
        }
        Diagnostics.ReportCannotConvertMethodGroup(
            diagnosticLocation,
            group.MethodName,
            Invariant.Required(targetType, "method-group conversion has a target type", expression: "targetType")
        )
        return BoundErrorExpression(nil)
    }

    /// ADR-0063 §9: resolves a multi-overload user-function method group
    /// against a target delegate or native function type. The pick is the
    /// unique candidate whose parameter types and return type exactly match
    /// the target's invoke signature. When zero or multiple candidates
    /// match, a `GS0218` ("cannot convert method group") diagnostic
    /// is reported.
    /// @param diagnosticLocation The location for reported diagnostics.
    /// @param group The unresolved user-function method group.
    /// @param targetType The target delegate / function type.
    /// @returns The shaped bound expression.
    func BindUserMethodGroupConversion(
        diagnosticLocation TextLocation,
        group BoundMethodGroupExpression,
        targetType TypeSymbol,
        markAmbiguous(() -> void)? = nil
    ) BoundExpression {
        let groupName = group.Function?.Name ?? "<method group>"
        var targetParameterTypes ImmutableArray[TypeSymbol]
        var targetReturnType TypeSymbol
        if targetType is FunctionTypeSymbol nativeFn {
            targetParameterTypes = nativeFn.ParameterTypes
            targetReturnType = nativeFn.ReturnType
        } else if targetType is DelegateTypeSymbol userDelegate {
            let pb = ImmutableArray.CreateBuilder[TypeSymbol](userDelegate.Parameters.Length)
            for p in userDelegate.Parameters {
                pb.Add(p.Type)
            }
            targetParameterTypes = pb.MoveToImmutable()
            targetReturnType = userDelegate.ReturnType
        } else if MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var importedDelegate) {
            targetParameterTypes = importedDelegate.ParameterTypes
            targetReturnType = importedDelegate.ReturnType
        } else {
            return MethodGroupDiagnostics.ReportRequiresTarget(Diagnostics, group, diagnosticLocation)
        }
        let targetParameterRefKinds = GetMethodGroupTargetRefKinds(
            targetType,
            targetParameterTypes.Length,
            out var targetReturnRefKind
        )
        targetParameterTypes = targetParameterTypes
            .Select(
                (type TypeSymbol, index int32) -> if targetParameterRefKinds[index] != RefKind.None &&
                    type is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    type
                }
            )
            .ToImmutableArray()
        if targetReturnRefKind != RefKind.None && targetReturnType is ByRefTypeSymbol byRefReturn {
            targetReturnType = byRefReturn.PointeeType
        }
        var pick FunctionSymbol? = nil
        var pickOwner StructSymbol? = nil
        var pickMethodTypeArguments = default(ImmutableArray[TypeSymbol])
        var pickParameterTypes []?TypeSymbol = nil
        var pickReturnType TypeSymbol? = nil
        // Issue #3505: exact-signature candidates are preferred; the
        // reference-variance relaxation only runs as a second pass when no
        // candidate matched exactly, mirroring C#'s better-function-member
        // preference for identity conversions.
        for var selectionPass = 0; selectionPass < 2 && pick == nil; selectionPass++ {
            let allowVariance = selectionPass == 1
            for candidate in group.Candidates {
                let candidateOwner = if group.StaticOwnerType != nil &&
                    candidate.StaticOwnerType is StructSymbol declaredOwner {
                    TypeMemberModel.ResolveStaticMemberOwner(group.StaticOwnerType, declaredOwner)
                } else {
                    default(StructSymbol?)
                }
                if !ExpressionBinder.TryCloseMethodGroupCandidate(
                    candidate,
                    group.Receiver,
                    candidateOwner,
                    targetParameterTypes,
                    out var candidateParameterTypes,
                    out var candidateReturn,
                    out var candidateMethodTypeArguments
                ) {
                    continue
                }
                candidateReturn = getMethodGroupObservableReturnType(candidate, candidateReturn)
                var canonicalCandidateReturn = Invariant.Required(
                    candidateReturn,
                    "a successfully closed method-group candidate has a return type",
                    expression: "candidateReturn"
                )
                let parameterOffset = if candidate.IsExtension && group.Receiver != nil { 1 } else { 0 }
                if candidate.ReturnRefKind != targetReturnRefKind {
                    continue
                }
                var paramsMatch = true
                for var i = 0; i < targetParameterTypes.Length; i++ {
                    if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                        candidate.Parameters[i + parameterOffset].RefKind,
                        targetParameterRefKinds[i]
                    ) ||
                        !TryCanonicalizeMethodGroupType(
                            candidateParameterTypes[i],
                            targetParameterTypes[i],
                            &candidateParameterTypes[i],
                            parameterPosition: true,
                            allowVariance: allowVariance && targetParameterRefKinds[i] == RefKind.None
                        ) {
                        paramsMatch = false
                        break
                    }
                }
                if !paramsMatch {
                    continue
                }
                if !TryCanonicalizeMethodGroupType(
                    canonicalCandidateReturn,
                    targetReturnType,
                    out canonicalCandidateReturn,
                    parameterPosition: false,
                    allowVariance: allowVariance && targetReturnRefKind == RefKind.None
                ) {
                    continue
                }
                if pick != nil {
                    let pickDefinition StructSymbol? = if pick.StaticOwnerType is StructSymbol pickDeclared {
                        pickDeclared.Definition ?? pickDeclared
                    } else {
                        default(StructSymbol?)
                    }
                    let candidateDefinition StructSymbol? = if candidate.StaticOwnerType is StructSymbol candidateDeclared {
                        candidateDeclared.Definition ?? candidateDeclared
                    } else {
                        default(StructSymbol?)
                    }
                    if pickDefinition != nil &&
                        candidateDefinition != nil &&
                        !object.ReferenceEquals(pickDefinition, candidateDefinition) {
                        continue
                    }
                    markAmbiguous?.Invoke()
                    Diagnostics.ReportCannotConvertMethodGroup(
                        diagnosticLocation,
                        groupName,
                        Invariant.Required(
                            targetType,
                            "method-group conversion has a target type",
                            expression: "targetType"
                        )
                    )
                    return BoundErrorExpression(nil)
                }
                pick = candidate
                pickOwner = candidateOwner
                pickMethodTypeArguments = candidateMethodTypeArguments
                pickParameterTypes = candidateParameterTypes
                pickReturnType = canonicalCandidateReturn
            }
        }
        if pick == nil {
            Diagnostics.ReportCannotConvertMethodGroup(
                diagnosticLocation,
                groupName,
                Invariant.Required(targetType, "method-group conversion has a target type", expression: "targetType")
            )
            return BoundErrorExpression(nil)
        }
        if MethodGroupDiagnostics.ReportUnsupportedLocalRefReturn(Diagnostics, pick, diagnosticLocation) {
            return BoundErrorExpression(group.Syntax)
        }
        if group.Receiver != nil &&
            MetadataTypeSymbolQueries.TryGetReflectionType(
                group.Receiver.Type,
                binderCtx.References,
                out var userExtRecvClr,
                allowSymbolicErasure: true
            ) &&
            MissingAssemblyReferenceInspector.TryFindMissingMemberReference(
                userExtRecvClr,
                groupName,
                isStatic: false,
                binderCtx.References,
                out var missingUserExtRef,
                canAccessInternalsOf: (t Type?) -> t != nil && binderCtx.CanAccessInternalMembers(t.Assembly),
                canAccessProtectedOf: (t Type?) -> t != nil &&
                    isFamilyAccessibleClrMember?.Invoke(t, group.Receiver) == true,
                callArgCount: targetParameterTypes.Length,
                checkHierarchy: true,
                exactArityOnly: true,
                includeDataMembers: true
            ) {
            Diagnostics.ReportMissingAssemblyReference(
                diagnosticLocation,
                missingUserExtRef.TypeName,
                missingUserExtRef.AssemblyName
            )
            return BoundErrorExpression(nil)
        }
        if pick.LocalDeclaration != nil && !pick.IsGeneric {
            binderCtx.RootScope.GetLocalFunctionValue(
                pick,
                FunctionTypeSymbol.Get(
                    pick.Parameters.Select((parameter ParameterSymbol) -> parameter.Type).ToImmutableArray(),
                    getMethodGroupObservableReturnType(pick, pick.Type)
                )
            )
        }
        let pickFnType = FunctionTypeSymbol.Get(
            ImmutableArray.CreateRange(
                Invariant.Required(
                    pickParameterTypes,
                    "a selected method group has parameter types",
                    expression: "pickParameterTypes"
                )
            ),
            Invariant.Required(
                pickReturnType,
                "a selected method group has a return type",
                expression: "pickReturnType"
            )
        )
        let resolvedGroup = BoundMethodGroupExpression(
            group.Syntax,
            group.Receiver,
            pick,
            pickFnType,
            pickOwner,
            pickMethodTypeArguments
        ){ForceNonVirtualDispatch = group.ForceNonVirtualDispatch, HasTargetDelegateType = true}
        let resolvedValue = if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out _) {
            cast[BoundExpression](resolvedGroup)
        } else {
            this.createUserMethodGroupAdapter(resolvedGroup)
        }
        // If the target is the native function type matching the pick exactly,
        // identity-convert; otherwise let the regular conversion machinery turn
        // the function-typed value into the user delegate.
        if object.ReferenceEquals(targetType, pickFnType) {
            return resolvedValue
        }
        if targetReturnRefKind != RefKind.None || targetParameterRefKinds.Any((kind RefKind) -> kind != RefKind.None) {
            return BoundConversionExpression(nil, targetType, resolvedValue)
        }
        let conversion = Conversion.Classify(pickFnType, targetType)
        if !conversion.Exists {
            Diagnostics.ReportCannotConvertMethodGroup(
                diagnosticLocation,
                groupName,
                Invariant.Required(targetType, "method-group conversion has a target type", expression: "targetType")
            )
            return BoundErrorExpression(nil)
        }
        if conversion.IsIdentity {
            return resolvedValue
        }
        return BoundConversionExpression(nil, targetType, resolvedValue)
    }

    // ----- Ref-kind argument validation -----
    /// ADR-0062: binds a conditional ref-argument
    /// (`cond ? &a : &b`): validates the inner / outer ref-kind compatibility,
    /// and leaves the branches to [`bindConditionalAddress`](paramref).
    /// @param syntax The conditional ref-argument syntax.
    /// @param outerModifier The outer ref-kind modifier token, or
    /// `null` for the bare `&` operand form.
    /// @param bindConditionalAddress Callback that binds the condition and both branches, and
    /// validates that the branches are l-values, agree in type and are writable where the
    /// outer modifier needs it.
    /// @returns The shaped bound expression.
    func BindConditionalRefArgument(
        syntax ConditionalRefArgumentExpressionSyntax,
        outerModifier SyntaxToken?,
        bindConditionalAddress(
            ExpressionSyntax,
            ExpressionSyntax,
            ExpressionSyntax,
            TextLocation,
            SyntaxToken?
        ) -> BoundExpression
    ) BoundExpression {
        // Inner-modifier matching (GS0262). The outer modifier text is `ref`,
        // `out`, `in`, or `&`. The bare `&` form (outerModifier == null) maps
        // to `ref`/`&` semantics; an inner `in`/`out` on a `&` operand is a
        // mismatch since `&` already denotes mutable byref.
        let outerText = outerModifier?.Text ?? "&"
        if syntax.WhenTrueRefKindModifier is {} wtMod && !InnerModifierMatchesOuter(wtMod.Text, outerText) {
            let _ = bindExpressionWithTargetType(syntax.Condition, TypeSymbol.Bool)
            Diagnostics.ReportConditionalRefArgumentInnerModifierMismatch(wtMod.Location, outerText, wtMod.Text)
            return BoundErrorExpression(nil)
        }
        if syntax.WhenFalseRefKindModifier is {} wfMod && !InnerModifierMatchesOuter(wfMod.Text, outerText) {
            let _ = bindExpressionWithTargetType(syntax.Condition, TypeSymbol.Bool)
            Diagnostics.ReportConditionalRefArgumentInnerModifierMismatch(wfMod.Location, outerText, wfMod.Text)
            return BoundErrorExpression(nil)
        }
        // An inline declaration in a branch is rejected (GS0261) before any
        // branch is bound. The callback checks the branches themselves.
        if syntax.WhenTrue is RefArgumentExpressionSyntax wtRefArg && wtRefArg.IsInlineDeclaration {
            let _ = bindExpressionWithTargetType(syntax.Condition, TypeSymbol.Bool)
            Diagnostics.ReportInlineDeclarationInConditionalRefBranch(wtRefArg.Location)
            return BoundErrorExpression(nil)
        }
        if syntax.WhenFalse is RefArgumentExpressionSyntax wfRefArg && wfRefArg.IsInlineDeclaration {
            let _ = bindExpressionWithTargetType(syntax.Condition, TypeSymbol.Bool)
            Diagnostics.ReportInlineDeclarationInConditionalRefBranch(wfRefArg.Location)
            return BoundErrorExpression(nil)
        }
        return bindConditionalAddress(
            syntax.Condition,
            syntax.WhenTrue,
            syntax.WhenFalse,
            syntax.Location,
            outerModifier
        )
    }

    /// ADR-0060: validates a parameter's (cref:RefKind) against the
    /// surrounding declaration shape (pointer-typed parameters, variadic
    /// parameters, async/iterator functions). Surfaces the corresponding
    /// diagnostic for each violation and returns the (possibly downgraded)
    /// (cref:RefKind).
    /// @param parameterSyntax The parameter syntax.
    /// @param parameterName The parameter's declared name.
    /// @param parameterType The bound parameter type.
    /// @param isVariadic Whether the parameter is variadic.
    /// @param asyncOrIteratorKind A non-`null` kind
    /// label (`"async"` / `"iterator"`) when the surrounding
    /// function is a state-machine kickoff that cannot host a managed
    /// pointer.
    /// @returns The validated ref-kind.
    func BindAndValidateParameterRefKind(
        parameterSyntax ParameterSyntax,
        parameterName string,
        parameterType TypeSymbol,
        isVariadic bool,
        asyncOrIteratorKind string?
    ) RefKind {
        var parameterRefKind = getRefKindFromModifier(parameterSyntax.RefKindModifier)
        // ADR-0060 §2: a `*T` type cannot appear as a parameter type. The CLR's
        // managed-pointer-typed parameter slot would normally surface as `T&`
        // via the keyword form; suggest the rewrite.
        if parameterType is ByRefTypeSymbol pointerParamType {
            Diagnostics.ReportPointerTypeCannotBeParameterType(
                Invariant
                    .Required(
                        parameterSyntax.Type,
                        "bound parameters have a type clause",
                        expression: "parameterSyntax.Type"
                    )
                    .Location,
                parameterName,
                pointerParamType.PointeeType.Name
            )
        }
        // ADR-0060 §8: a variadic parameter (`...T`) cannot also carry a ref-kind
        // modifier — the CLR cannot represent an array of managed pointers.
        if parameterRefKind != RefKind.None && isVariadic {
            Diagnostics.ReportRefKindOnVariadicParameter(parameterSyntax.Location, parameterName)
            parameterRefKind = RefKind.None
        }
        // ADR-0060 §10: ban ref-kind parameters on async / iterator (sequence) functions.
        // The state-machine rewriter cannot hoist a managed pointer into a field.
        if parameterRefKind != RefKind.None && asyncOrIteratorKind != nil {
            Diagnostics.ReportRefKindOnAsyncOrIterator(parameterSyntax.Location, parameterName, asyncOrIteratorKind)
            parameterRefKind = RefKind.None
        }
        return parameterRefKind
    }

    /// ADR-0060: at call sites that target a G#-authored
    /// function/method/constructor with a `ref`/`out`/`in`
    /// parameter, the bound argument should already be a
    /// (cref:BoundAddressOfExpression) whose operand type matches
    /// the parameter's pointee type. In that case we pass the argument
    /// through unchanged — the conversion machinery would otherwise try
    /// to coerce `*T` into `T` and fail.
    /// @param location The diagnostic location for any conversion
    /// error.
    /// @param argument The bound argument.
    /// @param expectedType The (substituted) parameter type.
    /// @param parameter The target parameter (carrying
    /// (cref:RefKind)).
    /// @param argumentIndex The 1-based argument position, for diagnostics.
    /// @returns The argument, possibly with a normal conversion applied.
    func BindCallArgumentWithRefKind(
        location TextLocation,
        argument BoundExpression,
        expectedType TypeSymbol,
        parameter ParameterSymbol?,
        argumentIndex int32,
        rejection(Call CallExpressionSyntax, Candidate object)? = nil
    ) BoundExpression {
        let argument = if parameter != nil {
            ByRefStorageMatching.ResolveExplicitInArgument(argument, expectedType, parameter.RefKind)
        } else {
            argument
        }
        if (parameter == nil || parameter.RefKind == RefKind.None) && expectedType is PointerTypeSymbol {
            binderCtx.RecordPointerEscapedArgument(argument)
        }
        if parameter != nil && parameter.RefKind != RefKind.None {
            if argument is BoundAddressOfExpression addr {
                // An in-pointer parameter can instead consume the raw pointer value through an implicit readonly temporary.
                if addr.IsUnmanaged &&
                    RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                    Conversion.Classify(addr.Type, expectedType).IsImplicit {
                    return BindImplicitInArgument(location, argument, expectedType, parameter)
                }
                // A ref-kind parameter gives bare address-of its managed-reference context, including inside unsafe code.
                let reference = if addr.IsUnmanaged {
                    BoundAddressOfExpression(addr.Syntax, addr.Operand, unmanaged: false, isReadOnly: addr.IsReadOnly){
                        FixedBufferEscapeSyntax = addr.FixedBufferEscapeSyntax,
                        FixedBufferSyntax = addr.FixedBufferSyntax
                    }
                } else {
                    addr
                }
                let operandType TypeSymbol? = ByRefStorageMatching.TryGetStorageType(addr, parameter.RefKind) ??
                    addr.Operand?.Type
                if operandType == TypeSymbol.Error ||
                    expectedType == TypeSymbol.Error ||
                    (
                        operandType != nil &&
                            CheckByRefArgumentStorage(location, parameter, operandType, expectedType, reference)
                    ) {
                    return reference
                }
                // Issue #4422: report the mismatch against the storage type
                // rather than letting BindConversion report the `*T` address.
                if operandType != nil {
                    ReportByRefStorageMismatch(location, parameter.Name, expectedType, operandType)
                    return BoundErrorExpression.WithFailedOperands(argument)
                }
            } else if argument is BoundConditionalAddressExpression condAddr {
                // ADR-0061: conditional address-of also accepted at ref-kind
                // parameter positions. The shared pointee type was validated
                // by ExpressionBinder.BindConditionalAddressCore.
                let pointeeType = condAddr.PointeeType
                if pointeeType == TypeSymbol.Error ||
                    expectedType == TypeSymbol.Error ||
                    CheckByRefArgumentStorage(location, parameter, pointeeType, expectedType, condAddr) {
                    return argument
                }
                ReportByRefStorageMismatch(location, parameter.Name, expectedType, pointeeType)
                return BoundErrorExpression.WithFailedOperands(argument)
            } else if argument is BoundVariableExpression{
                Variable: LocalVariableSymbol{ManagedReferenceOrigin: != nil}
            } &&
                argument.Type is ByRefTypeSymbol capturedByRef {
                // Issue #6388: reuse a captured managed-reference local (e.g. compound `x[in i] += 1`
                // or `x[ref i] += 1` after `CaptureUserIndexerArgument`) instead of re-converting as a value.
                let pointeeType = capturedByRef.PointeeType
                if pointeeType == TypeSymbol.Error ||
                    expectedType == TypeSymbol.Error ||
                    CheckByRefArgumentStorage(location, parameter, pointeeType, expectedType, argument) {
                    return argument
                }
                ReportByRefStorageMismatch(location, parameter.Name, expectedType, pointeeType)
                return BoundErrorExpression.WithFailedOperands(argument)
            } else if argument is BoundInterpolatedStringExpression && argument.Handler != nil {
                // Issue #377: a by-ref interpolated-string handler argument is
                // lowered to the handler local's address later.
                return BindConversion(location, argument, expectedType, callParameter: parameter, rejection: rejection)
            } else if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                // Issue #4400: an `in` parameter given a plain argument (no
                // call-site modifier) is passed by readonly reference.
                return BindImplicitInArgument(location, argument, expectedType, parameter)
            } else if IsPlainValueArgument(argument) {
                // Issue #4400: a `ref`/`out` parameter given a plain value
                // (no modifier) has no address to pass. Report the same
                // GS0235 the free-function path reports instead of letting the
                // value reach the emitter as unverifiable IL.
                Diagnostics.ReportRefKindMismatch(
                    location,
                    argumentIndex,
                    parameter.Name,
                    if parameter.RefKind == RefKind.Out { "out" } else { "ref" },
                    "none"
                )
                return BoundErrorExpression.WithFailedOperands(argument)
            }
        }
        return BindConversion(location, argument, expectedType, callParameter: parameter, rejection: rejection)
    }

    /// Issue #4422: the by-reference argument gate for a G# callee. The
    /// storage behind `&x` must have the parameter's type; it may
    /// differ only in reference nullability, as in C#, and then GS0612 warns in
    /// the direction a nil can flow through the shared storage:
    /// - `ref`: any difference.
    /// - `in`: nullable storage at a non-null parameter (the callee reads a nil as non-null), or a nested
    /// difference.
    /// - `out`: a nullable parameter over non-null storage (the callee may write nil), or a nested
    /// difference.
    /// A platform (`T!`) position states nothing and never warns
    /// (ADR-0186). The caller reports GS0154 when this returns
    /// `false`.
    /// @param location The argument's location.
    /// @param parameter The target parameter (carrying its ref kind).
    /// @param storageType The type of the storage the argument addresses.
    /// @param parameterType The (substituted) parameter type.
    /// @param argument The addressed expression, used for declared out storage.
    /// @returns `true` when the storage is accepted.
    func CheckByRefArgumentStorage(
        location TextLocation,
        parameter ParameterSymbol,
        storageType TypeSymbol,
        parameterType TypeSymbol,
        argument BoundExpression? = nil
    ) bool {
        let checkedStorageType = ByRefStorageMatching.TryGetStorageType(argument, parameter.RefKind) ?? storageType
        var storageNullable = false
        var parameterNullable = false
        var nestedMismatch = false
        var mismatchStorageType = checkedStorageType
        if argument is BoundConditionalAddressExpression condAddr {
            let leaves = List[(ReadStorage TypeSymbol, WriteStorage TypeSymbol)]()
            ExpressionBinder.CollectConditionalAddressLeafStorageTypes(condAddr, leaves, binderCtx)
            for leaf in leaves {
                if !ByRefStorageMatching.AreSameStorageType(
                    leaf.ReadStorage,
                    parameterType,
                    out var branchStorageNullable,
                    out _,
                    out var branchNestedMismatch
                ) ||
                    !ByRefStorageMatching.AreSameStorageType(
                        leaf.WriteStorage,
                        parameterType,
                        out _,
                        out var branchParameterNullable,
                        out var writeNestedMismatch
                    ) {
                    return false
                }
                if (branchNestedMismatch || writeNestedMismatch) && !nestedMismatch {
                    nestedMismatch = true
                    mismatchStorageType = leaf.WriteStorage
                }
                if branchStorageNullable && parameter.RefKind != RefKind.Out && !nestedMismatch && !storageNullable {
                    storageNullable = true
                    mismatchStorageType = leaf.ReadStorage
                }
                if branchParameterNullable &&
                    !RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
                    !nestedMismatch &&
                    !storageNullable &&
                    !parameterNullable {
                    parameterNullable = true
                    mismatchStorageType = leaf.WriteStorage
                }
            }
        } else if !ByRefStorageMatching.AreSameStorageType(
            checkedStorageType,
            parameterType,
            out storageNullable,
            out parameterNullable,
            out nestedMismatch
        ) {
            return false
        }
        // Issue #4454: when a ref/in argument addresses a nullable-declared local
        // whose current value is proven non-null, passing it to a non-null parameter
        // cannot deliver nil to the callee (and a ref T callee only writes non-null T).
        if storageNullable &&
            parameter.RefKind != RefKind.Out &&
            argument is BoundAddressOfExpression addr &&
            IsAddressOperandProvenNonNull(addr.Operand) {
            storageNullable = false
        }
        var reason string? = nil
        let refKind = parameter.RefKind
        if nestedMismatch {
            reason = "a nested type argument or element differs in nullability, and both views share one object"
        } else if storageNullable && refKind != RefKind.Out {
            reason = "a nil in the storage reaches the callee as a non-null value"
        } else if parameterNullable && !RefCapabilities.IsReadOnlyParameterKind(refKind) {
            reason = "the callee may store nil into storage declared non-null"
        }
        if reason != nil {
            let refKindText = if refKind == RefKind.Out {
                "out"
            } else {
                (if RefCapabilities.IsReadOnlyParameterKind(refKind) { "in" } else { "ref" })
            }
            Diagnostics.ReportByRefArgumentNullabilityMismatch(
                location,
                refKindText,
                parameter.Name,
                parameterType,
                mismatchStorageType,
                reason
            )
        }
        return true
    }

    /// Issue #4422: reports GS0154 for by-reference storage the gate rejected,
    /// naming the storage type (not the `*T` address type). When the
    /// only difference is value-type nullability (`int32?` storage at
    /// `ref int32`, or the reverse) the text says the two are different
    /// runtime types.
    /// @param location The argument's location.
    /// @param parameterName The parameter name.
    /// @param parameterType The (substituted) parameter type.
    /// @param storageType The storage type.
    func ReportByRefStorageMismatch(
        location TextLocation,
        parameterName string,
        parameterType TypeSymbol,
        storageType TypeSymbol
    ) {
        let IsValueNullableOf = func(nullable TypeSymbol, other TypeSymbol) bool {
            return nullable.TryGetValueNullableUnderlying(out var valueUnderlying) &&
                !other.IsStatedNullable &&
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(valueUnderlying, other)
        }
        if IsValueNullableOf(storageType, parameterType) || IsValueNullableOf(parameterType, storageType) {
            Diagnostics.ReportWrongValueNullableByRefArgument(location, parameterName, parameterType, storageType)
            return
        }
        Diagnostics.ReportWrongArgumentType(location, parameterName, parameterType, storageType)
    }

    // A delegate parameter states its nullability through the delegate type.
    // Thus a delegate value rejects a nilable argument, as a G# function does (#7354).
    // Direct calls to imported methods do not yet reject it (#7377).
    private func IsDelegateInvoke(method MethodInfo?) bool -> method != nil &&
        method.Name == "Invoke" &&
        ClrTypeUtilities.IsDelegateType(method.DeclaringType)

    private func IsAddressOperandProvenNonNull(operand BoundExpression?) bool {
        var current = operand
        while current is BoundBlockExpression block {
            current = block.Expression
        }
        if current is BoundVariableExpression bve {
            return binderCtx.HasNonNullByRefValue(bve.Variable)
        }
        return false
    }

    /// Issue #6480: rebinds a deferred branchy placeholder or a unified branchy
    /// argument whose natural common type does not implicitly convert to
    /// [`targetType`](paramref) (such as a `params` / variadic element targeting
    /// an interface). Returns `false` when no contextual rebind is needed.
    internal func TryRebindBranchyArgument(
        argument BoundExpression,
        targetType TypeSymbol,
        @NotNullWhen(true) out rebound BoundExpression?
    ) bool {
        rebound = nil
        if targetType == TypeSymbol.Error ||
            targetType == TypeSymbol.Void ||
            TypeSymbol.ContainsTypeParameter(targetType) {
            return false
        }
        if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out var deferredSyntax) {
            let syntaxToRebind = deferredSyntax
            let rebind() -> BoundExpression = () -> bindExpressionWithTargetType(syntaxToRebind, targetType)
            rebound = if rebindDeferredArgumentWithSnapshot != nil {
                rebindDeferredArgumentWithSnapshot(syntaxToRebind, rebind)
            } else {
                rebind()
            }
            return true
        }
        if !ClassifyArgumentConversion(argument, targetType).IsImplicit &&
            !CanApplyUserDefinedImplicitArgumentConversion(argument, targetType) &&
            ExpressionBinder.TryGetUnifiedBranchySyntax(argument, out var unifiedSyntax) &&
            ExpressionBinder.CanRebindUnifiedBranchyArgumentTo(argument, targetType, this) {
            let syntaxToRebind = unifiedSyntax
            let rebind() -> BoundExpression = () -> bindExpressionWithTargetType(syntaxToRebind, targetType)
            rebound = if rebindDeferredArgumentWithSnapshot != nil {
                rebindDeferredArgumentWithSnapshot(syntaxToRebind, rebind)
            } else {
                rebind()
            }
            return true
        }
        return false
    }

    /// Issue #7336: an argument whose type has no type parameter, such as `object`, has a target
    /// with the same nil. A parameter of that type needs no conversion, so the `??` gets the
    /// target here, where the argument is bound.
    /// @param syntax The syntax that [`value`](paramref) was bound from.
    /// @param value The bound expression.
    /// @returns The argument with the nil of its target, or [`value`](paramref) unchanged.
    internal func RetargetArgumentDefault(syntax ExpressionSyntax, value BoundExpression) BoundExpression {
        if value is not BoundBinaryExpression &&
            value is not BoundConditionalExpression &&
            value is not BoundBlockExpression &&
            value is not BoundSwitchExpression {
            return value
        }
        if value.Type == TypeSymbol.Error ||
            value.Type == TypeSymbol.Void ||
            TypeSymbol.ContainsTypeParameter(value.Type) {
            return value
        }
        // The parent lookup can build an index of the whole tree, so do it only for a match.
        return if RetargetSiblingDefault(value, value.Type) is {} retargeted && IsArgumentSyntax(syntax) {
            retargeted
        } else {
            value
        }
    }

    private func IsArgumentSyntax(syntax ExpressionSyntax) bool {
        var parent = syntax.Parent
        if parent is NamedArgumentExpressionSyntax {
            parent = parent.Parent
        }
        return switch parent {
            case CallExpressionSyntax: true
            case BaseInterfaceCallExpressionSyntax: true
            // The only expression children of these declarations are base constructor arguments.
            case ConstructorDeclarationSyntax: true
            case StructDeclarationSyntax: true
            case AnonymousClassExpressionSyntax: true
            case IndexAssignmentExpressionSyntax: true
            case MemberIndexAssignmentExpressionSyntax: true
            // An element of a typed collection initializer is an argument of `Add` or of an indexer.
            case element is CollectionElementSyntax: element.Parent is CollectionInitializerExpressionSyntax
            case index is IndexExpressionSyntax: !object.ReferenceEquals(index.Target, syntax)
            default: false
        }
    }

    /// Issue #7336: `(c ? default : v) ?? w` without a target types `default` from `v`. When `v`
    /// has a type parameter type, that is a zero for a value type argument, but a target such as
    /// `object` makes it nil. This pushes such a target into the bound `??`, as if its operands were
    /// bound with the target: they convert before the nil test, and their bare `default` is nil. The tree is rewritten, not bound again: the names,
    /// narrowings and diagnostics of the first binding stay as they are.
    /// @param value The bound value to convert.
    /// @param target The type that the value converts to.
    /// @param inCoalesce Whether [`value`](paramref) is an operand of a `??`. A `default` outside a
    /// `??` keeps the type of its sibling.
    /// @returns The value with the type of the target, or `nil` when no such `??` supplies the value.
    private func RetargetSiblingDefault(
        value BoundExpression,
        target TypeSymbol,
        inCoalesce bool = false
    ) BoundExpression? {
        switch value {
            case bare is BoundDefaultExpression when inCoalesce &&
                bare.Syntax is DefaultExpressionSyntax{TypeClause: nil} &&
                bare.Type.UnwrapAnyNullability() is TypeParameterSymbol {
                return bare.WithType(target)
            }
            case coalesce is BoundBinaryExpression when coalesce.Op.Kind == BoundBinaryOperatorKind.NullCoalesce {
                let nilable = MakeNilable(target)
                let newLeft = RetargetSiblingDefault(coalesce.Left, nilable, true)
                let newRight = RetargetSiblingDefault(coalesce.Right, target, true)
                if newLeft == nil && newRight == nil {
                    return nil
                }
                let left = newLeft ?? ConvertOperand(coalesce.Left, nilable)
                let right = newRight ?? ConvertOperand(coalesce.Right, target)
                return BoundBinaryExpression(
                    coalesce.Syntax,
                    left,
                    BoundBinaryOperator.MakeNullCoalesce(left.Type, right.Type, target),
                    right,
                    coalesce.IsChecked
                )
            }
            case conditional is BoundConditionalExpression {
                let whenTrue = RetargetSiblingDefault(conditional.WhenTrue, target, inCoalesce)
                let whenFalse = RetargetSiblingDefault(conditional.WhenFalse, target, inCoalesce)
                if whenTrue == nil && whenFalse == nil {
                    return nil
                }
                return BoundConditionalExpression(
                    conditional.Syntax,
                    conditional.Condition,
                    whenTrue ?? ConvertOperand(conditional.WhenTrue, target),
                    whenFalse ?? ConvertOperand(conditional.WhenFalse, target),
                    target
                )
            }
            // A `??` that converts its left operand is already a temporary and a conditional. The nil
            // test there reads the unconverted value, so rebuild it from its two operands.
            case block is BoundBlockExpression when block.IsConvertedCoalesce {
                let saved = cast[BoundVariableDeclaration](block.Statements[0])
                let branch = cast[BoundConditionalExpression](block.Expression)
                let nilable = MakeNilable(target)
                let newLeft = RetargetSiblingDefault(saved.Initializer!!, nilable, true)
                let newRight = RetargetSiblingDefault(branch.WhenFalse, target, true)
                if newLeft == nil && newRight == nil {
                    return nil
                }
                let left = newLeft ?? ConvertOperand(saved.Initializer!!, nilable)
                let right = newRight ?? ConvertOperand(branch.WhenFalse, target)
                return BoundBinaryExpression(
                    block.Syntax,
                    left,
                    BoundBinaryOperator.MakeNullCoalesce(left.Type, right.Type, target),
                    right
                )
            }
            case block is BoundBlockExpression when !block.IsSyntheticCapture {
                let tail = RetargetSiblingDefault(block.Expression, target, inCoalesce)
                return if tail == nil { nil } else { RetargetBlock(block, tail) }
            }
            case switchExpression is BoundSwitchExpression {
                let results = switchExpression
                    .Arms
                    .Select((arm BoundSwitchExpressionArm) -> RetargetSiblingDefault(arm.Result, target, inCoalesce))
                    .ToArray()
                if results.All((result BoundExpression?) -> result == nil) {
                    return nil
                }
                let arms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](results.Length)
                for var i = 0; i < results.Length; i++ {
                    let arm = switchExpression.Arms[i]
                    arms.Add(
                        BoundSwitchExpressionArm(
                            arm.Syntax,
                            arm.Pattern,
                            arm.Guard,
                            results[i] ?? ConvertOperand(arm.Result, target)
                        )
                    )
                }
                return BoundSwitchExpression(
                    switchExpression.Syntax,
                    switchExpression.Discriminant,
                    arms.MoveToImmutable(),
                    target
                )
            }
            default {
                return nil
            }
        }
    }

    private func RetargetBlock(block BoundBlockExpression, tail BoundExpression) BoundExpression ->
    BoundBlockExpression(block.Syntax, block.Statements, tail){
        CapturedIndexExpression = block.CapturedIndexExpression,
        ParamsAddCarrierElements = block.ParamsAddCarrierElements
    }

    private func MakeNilable(type TypeSymbol) TypeSymbol -> if type.AdmitsNil {
        type
    } else {
        cast[TypeSymbol](NullableTypeSymbol.Get(type))
    }

    private func ConvertOperand(value BoundExpression, target TypeSymbol) BoundExpression ->
    if value.Type == target || value.Type == TypeSymbol.Never {
        value
    } else {
        BindConversion(value.Syntax?.Location ?? default(TextLocation), value, target, trackNarrowing: false)
    }

    /// Issue #4400 (ADR-0060 amendment): binds an argument written WITHOUT a
    /// call-site modifier against an `in` parameter, matching C#. The
    /// argument is first converted to the parameter type exactly as a by-value
    /// argument would be (so an argument with no implicit conversion reports
    /// the usual GS0154/GS0155), then passed by readonly reference: the
    /// address of the converted value when it is still an addressable lvalue
    /// of the parameter type, otherwise the address of a synthesized readonly
    /// temp holding the value.
    /// @param location The diagnostic location for a conversion error.
    /// @param argument The bound argument (not an address-of).
    /// @param expectedType The (substituted) parameter pointee type.
    /// @param parameter The target parameter, when it is a G# symbol.
    /// @returns A (cref:BoundAddressOfExpression) of type `T&`,
    /// or the conversion's error expression.
    func BindImplicitInArgument(
        location TextLocation,
        argument BoundExpression,
        expectedType TypeSymbol,
        parameter ParameterSymbol?,
        importedRefReadonly bool = false
    ) BoundExpression {
        var argument = argument
        let isDeferredBranchy = ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _)
        if expectedType == TypeSymbol.Error || (argument is BoundErrorExpression && !isDeferredBranchy) {
            return argument
        }
        // An untyped `default` (ADR-0100 placeholder) takes the pointee type,
        // exactly as it takes a by-value parameter's type.
        if argument is BoundDefaultExpression{Type: var defaultType} && defaultType == TypeSymbol.Error {
            argument = BoundDefaultExpression(argument.Syntax, expectedType)
        }
        if !isDeferredBranchy &&
            !ClassifyArgumentConversion(argument, expectedType).IsImplicit &&
            !CanApplyUserDefinedImplicitArgumentConversion(argument, expectedType) &&
            ExpressionBinder.TryGetUnifiedBranchySyntax(argument, out var unifiedBranchySyntax) &&
            ExpressionBinder.CanRebindUnifiedBranchyArgumentTo(argument, expectedType, this) {
            let syntaxToRebind = unifiedBranchySyntax
            let rebind() -> BoundExpression = () -> bindExpressionWithTargetType(syntaxToRebind, expectedType)
            argument = if rebindDeferredArgumentWithSnapshot != nil {
                rebindDeferredArgumentWithSnapshot(syntaxToRebind, rebind)
            } else {
                rebind()
            }
        }
        let converted = BindConversion(location, argument, expectedType, callParameter: parameter)
        if converted is BoundErrorExpression || converted.Type == TypeSymbol.Error {
            return converted
        }
        if (parameter?.RefKind == RefKind.RefReadOnly || importedRefReadonly) &&
            argument.Syntax != nil &&
            !(argument.Syntax is RefArgumentExpressionSyntax) {
            Diagnostics.ReportRefReadonlyArgumentWithoutModifier(location)
        }
        return CreateImplicitInReference(converted, expectedType)
    }

    /// Issue #4400: wraps an already-converted [`value`](paramref) as a
    /// readonly reference for an `in` parameter — its own address when it
    /// is addressable storage of exactly [`parameterType`](paramref)
    /// (C# passes the variable itself, so the callee aliases it), else the
    /// address of a fresh readonly temp initialized with the value (an rvalue,
    /// or an lvalue that needed a conversion).
    /// @param value The converted argument value.
    /// @param parameterType The parameter pointee type.
    /// @returns The readonly address-of expression.
    func CreateImplicitInReference(value BoundExpression, parameterType TypeSymbol) BoundAddressOfExpression {
        if RefCapabilities.IsDirectlyAddressableForImplicitIn(value) &&
            DeclarationBinder.TypeSignaturesEquivalent(value.Type, parameterType) {
            return BoundAddressOfExpression(value.Syntax, value, unmanaged: false, isReadOnly: true)
        }
        return CreateImplicitInTemporary(
            value,
            parameterType,
            "$ImplicitInTempPrefix${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
        )
    }

    /// Issue #4400: the final by-ref check for an argument that a call path's
    /// early branch (an open type-parameter pass-through, a function-literal
    /// adapter, a target-typed lambda) produced without going through
    /// (cref:BindCallArgumentWithRefKind). A plain value at an
    /// `in` slot is passed by readonly reference; one at a `ref` or
    /// `out` slot reports GS0235 and becomes an error expression, since it
    /// has no storage to pass. Anything else is returned unchanged.
    /// @param argument The bound argument as the early branch left it.
    /// @param parameter The target parameter.
    /// @param expectedType The (substituted) parameter type.
    /// @param location The argument's location, for GS0235.
    /// @param argumentIndex The 1-based argument position, for GS0235.
    /// @returns The argument ready for a by-ref slot, or an error expression.
    func FinishByRefArgument(
        argument BoundExpression,
        parameter ParameterSymbol,
        expectedType TypeSymbol,
        location TextLocation,
        argumentIndex int32
    ) BoundExpression {
        if parameter.RefKind == RefKind.None {
            return argument
        }
        if argument is BoundAddressOfExpression{IsUnmanaged: true} ||
            (
                argument is BoundAddressOfExpression{DeclaredInStorage: != nil} &&
                    ByRefStorageMatching.TryGetStorageType(argument, parameter.RefKind) is {} storageType &&
                    ByRefStorageMatching.IsExactStorageMatch(storageType, expectedType) == nil
            ) {
            return BindCallArgumentWithRefKind(location, argument, expectedType, parameter, argumentIndex)
        }
        if !IsPlainValueArgument(argument) {
            return argument
        }
        if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
            let value = if argument is BoundDefaultExpression{Type: var defaultType} &&
                defaultType == TypeSymbol.Error {
                cast[BoundExpression](BoundDefaultExpression(argument.Syntax, expectedType))
            } else {
                argument
            }
            return CreateImplicitInReference(value, expectedType)
        }
        Diagnostics.ReportRefKindMismatch(
            location,
            argumentIndex,
            parameter.Name,
            if parameter.RefKind == RefKind.Out { "out" } else { "ref" },
            "none"
        )
        return BoundErrorExpression.WithFailedOperands(argument)
    }

    /// Issue #4400: applies only the implicit-`in` rewrite to a CLR call's
    /// arguments, for call paths that otherwise pass their arguments through
    /// unconverted (a non-generic interface-constrained instance call).
    /// @param arguments The source-order bound arguments.
    /// @param parameters The resolved CLR method's parameters.
    /// @param call The originating call, for argument locations.
    /// @param parameterMapping Optional source-argument to parameter map.
    /// @param method The resolved CLR method, for symbolic slot recovery.
    /// @param receiverType The receiver/constraint type carrying symbolic type arguments.
    /// @param parameterArgumentLocations Original source locations keyed
    /// by parameter index after expanded named arguments were reordered.
    /// @returns The arguments, with each plain `in` argument passed by readonly reference.
    func BindImplicitInClrArguments(
        arguments ImmutableArray[BoundExpression],
        parameters []ParameterInfo,
        call CallExpressionSyntax,
        parameterMapping ImmutableArray[int32],
        method MethodInfo?,
        receiverType TypeSymbol?,
        parameterArgumentLocations ImmutableArray[TextLocation?] = default(ImmutableArray[TextLocation?])
    ) ImmutableArray[BoundExpression] {
        var builder ImmutableArray[BoundExpression].Builder? = nil
        for var i = 0; i < arguments.Length; i++ {
            let argument = ResolveReboundSibling(arguments[i])
            if !object.ReferenceEquals(argument, arguments[i]) {
                builder ??= arguments.ToBuilder()
                builder[i] = argument
            }
            let paramIndex = if parameterMapping.IsDefault { i } else { parameterMapping[i] }
            let location = if !parameterArgumentLocations.IsDefault &&
                paramIndex < parameterArgumentLocations.Length &&
                parameterArgumentLocations[paramIndex] is {} mappedLocation {
                mappedLocation
            } else {
                (if i < call.Arguments.Count { call.Arguments[i].Location } else { call.Location })
            }
            let parameterType TypeSymbol? = if paramIndex < parameters.Length &&
                parameters[paramIndex].ParameterType is {IsByRef: false} &&
                method != nil &&
                receiverType != nil {
                MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, method, paramIndex)
            } else {
                default(TypeSymbol?)
            }
            if paramIndex < parameters.Length && IsImplicitInClrArgument(argument, parameters[paramIndex]) {
                let pointeeType = GetImplicitInClrPointeeType(
                    parameters[paramIndex],
                    paramIndex,
                    method,
                    receiverType,
                    symbolicMethodTypeArgs: default(ImmutableArray[TypeSymbol?]),
                    argument
                )
                builder ??= arguments.ToBuilder()
                builder[i] = if TryRejectClrPlatformContainerArgument(
                    argument,
                    parameters[paramIndex],
                    pointeeType,
                    location,
                    out var rejectedArgument
                ) {
                    rejectedArgument
                } else {
                    BindImplicitInArgument(
                        location,
                        argument,
                        pointeeType,
                        parameter: nil,
                        importedRefReadonly: RefCapabilities.GetParameterRefKind(
                            parameters[paramIndex]
                        ) == RefKind.RefReadOnly
                    )
                }
            } else if paramIndex < parameters.Length &&
                argument is BoundAddressOfExpression{DeclaredInStorage: != nil} &&
                IsImplicitInClrParameter(parameters[paramIndex]) {
                let pointeeType = GetImplicitInClrPointeeType(
                    parameters[paramIndex],
                    paramIndex,
                    method,
                    receiverType,
                    symbolicMethodTypeArgs: default(ImmutableArray[TypeSymbol?]),
                    argument
                )
                let parameter = RefCapabilities.CreateParameterSymbol(
                    parameters[paramIndex],
                    pointeeType,
                    parameters[paramIndex].Name ?? "value"
                )
                builder ??= arguments.ToBuilder()
                builder[i] = BindCallArgumentWithRefKind(location, argument, pointeeType, parameter, i + 1)
            } else if paramIndex < parameters.Length && parameterType != nil {
                if TryRejectClrPlatformContainerArgument(
                    argument,
                    parameters[paramIndex],
                    parameterType,
                    location,
                    out var rejectedArgument
                ) {
                    builder ??= arguments.ToBuilder()
                    builder[i] = rejectedArgument
                } else if (TypeSymbol.ContainsNullLiteralType(argument.Type) || argument.Type.IsStatedNullable) &&
                    !Conversion.Classify(argument.Type, parameterType).IsImplicit {
                    builder ??= arguments.ToBuilder()
                    builder[i] = BindConversion(location, argument, parameterType)
                } else if !parameters[paramIndex].ParameterType.IsGenericParameter &&
                    argument.Type.ReferenceNullability == ReferenceNullabilityKind.Platform &&
                    Conversion.Classify(argument.Type, parameterType).RequiresPlatformNilCheck {
                    // ADR-0186 §4, #4451: a platform argument at a non-null
                    // parameter of a constrained call is a coercion point like
                    // any other. This path otherwise passes arguments
                    // unconverted (the `!0` slots are reified), so it inserts
                    // only the check and leaves the value's CLR shape alone.
                    builder ??= arguments.ToBuilder()
                    builder[i] = PlatformCoercion.InsertCheck(
                        argument,
                        location,
                        "a conversion to the non-null type '${parameterType.Name}'"
                    )
                }
            }
        }
        return builder?.ToImmutable() ?? arguments
    }

    /// Reports a rejected call argument through the shared GS0154 contract.
    /// @param location The offending argument's location.
    /// @param parameter The target parameter.
    /// @param expectedType The substituted parameter type.
    /// @param actualType The argument type.
    func ReportCallArgumentConversionFailure(
        location TextLocation,
        parameter ParameterSymbol,
        expectedType TypeSymbol,
        actualType TypeSymbol,
        rejection(Call CallExpressionSyntax, Candidate object)? = nil
    ) {
        if rejection is {} failed {
            Diagnostics.ReportInapplicableCall(
                failed.Call,
                () -> Diagnostics.ReportWrongArgumentType(location, parameter.Name, expectedType, actualType),
                failed.Candidate
            )
        } else {
            Diagnostics.ReportWrongArgumentType(location, parameter.Name, expectedType, actualType)
        }
    }

    // The selected interop slot supplies the actual delegate type, not its CLR erasure.
    internal func BindSelectedDelegateValue(
        location TextLocation,
        argument BoundExpression,
        target TypeSymbol
    ) BoundExpression {
        if LambdaBinder.TryGetFunctionLiteral(argument, out var literal) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out var shape) &&
            LambdaBinder.IsUnadaptedAsyncVoidLiteral(literal, shape) {
            let adapted = createErasedFunctionLiteralAdapter(literal, shape, true)
            return BindConversion(location, adapted, target)
        }
        return BindConversion(location, argument, target)
    }

    // ----- Optional / default-value argument shaping -----
    /// ADR-0063: binds, validates, and (when valid) records a user-declared
    /// optional default value on [`parameter`](paramref). Enforces the
    /// v1 restrictions: the default must be a compile-time constant
    /// representable in CLR parameter metadata, the parameter must not be
    /// `ref`/`out`/`in`, must not be variadic, and must not
    /// be the receiver parameter. Reports
    /// (cref:DiagnosticBag.ReportInvalidOptionalParameter) on misuse.
    /// @param parameterSyntax The parameter syntax carrying the
    /// default clause.
    /// @param parameter The bound parameter symbol to attach the
    /// default to.
    /// @param isReceiver True when the parameter is a method's source
    /// receiver.
    func BindAndAttachParameterDefaultValue(
        parameterSyntax ParameterSyntax?,
        parameter ParameterSymbol?,
        isReceiver bool = false
    ) {
        if parameterSyntax == nil || !parameterSyntax.HasDefaultValue || parameter == nil {
            return
        }
        let location = parameterSyntax.DefaultValue?.Location ?? parameterSyntax.Location
        if isReceiver {
            Diagnostics.ReportInvalidOptionalParameter(
                location,
                parameter.Name,
                "the receiver parameter cannot declare a default value."
            )
            return
        }
        if parameter.IsVariadic {
            Diagnostics.ReportInvalidOptionalParameter(
                location,
                parameter.Name,
                "a variadic parameter cannot declare a default value."
            )
            return
        }
        if parameter.RefKind != RefKind.None {
            Diagnostics.ReportInvalidOptionalParameter(
                location,
                parameter.Name,
                "a '${refKindToString(parameter.RefKind)}' parameter cannot declare a default value."
            )
            return
        }
        // Bind the default-value expression in the surrounding scope. Diagnostics
        // (undefined symbol, etc.) bubble through normally.
        let defaultValue ExpressionSyntax? = parameterSyntax.DefaultValue
        if defaultValue == nil {
            return
        }
        if binderCtx.Services.HasPrematureBody(defaultValue) {
            Diagnostics.ReportInvalidOptionalParameter(
                location,
                parameter.Name,
                "the default value must be a compile-time constant."
            )
            return
        }
        // Issue #3336: this expression can belong to a non-primary partial part.
        let bindingScope = binderCtx.RootScope
        let previousTree = bindingScope.SetCurrentReferencingSyntaxTree(defaultValue.SyntaxTree)
        var bound BoundExpression?
        try {
            bound = bindExpression(defaultValue)
        } finally {
            bindingScope.SetCurrentReferencingSyntaxTree(previousTree)
        }
        if bound == nil || bound is BoundErrorExpression || parameter.Type == TypeSymbol.Error {
            return
        }
        CompilerFeatureRequiredAnalyzer.AnalyzeExpression(bound, defaultValue, Diagnostics)
        // The default must be a compile-time constant of one of the kinds the CLR
        // parameter Constant table can represent.
        if !TryExtractConstantDefault(bound, parameter.Type, out var constant, out var reason) {
            Diagnostics.ReportInvalidOptionalParameter(location, parameter.Name, reason)
            return
        }
        parameter.SetExplicitDefaultValue(constant)
    }

    // ----- using-statement helper -----
    /// ADR-0048 / using-statement support: builds a `variable.Dispose()`
    /// call against `IDisposable.Dispose` (when the type implements
    /// `System.IDisposable`) or a pattern-based `Dispose()` method.
    /// Reports (cref:DiagnosticBag.ReportTypeNotDisposable) when the
    /// type cannot be disposed.
    /// @param variable The variable to dispose.
    /// @param location The diagnostic location.
    /// @returns The bound call expression, or `null` on
    /// failure.
    func TryBuildDisposeCall(variable VariableSymbol, location TextLocation) BoundExpression? {
        let variableType = Invariant.Required(
            variable.Type,
            "disposable variables have a bound type",
            expression: "variable.Type"
        )
        let (resourceType, receiver) = UnwrapDisposableReceiver(variable, variableType)
        // Interface path (C# spec §13.14 / issue #6423): when the resource implements
        // System.IDisposable, dispatch through IDisposable.Dispose() so explicit
        // interface implementations never emit a direct call to a private method, and
        // value types / type parameters emit verifiable non-boxing `constrained.` calls.
        if TryResolveDisposableInterfaceMethod(
            "System.IDisposable",
            typeof(IDisposable),
            "Dispose",
            out var disposableClrType,
            out var idisposableDispose
        ) &&
            TypeImplementsClrInterface(resourceType, disposableClrType) {
            return BuildInterfaceDisposalCall(
                receiver,
                resourceType,
                disposableClrType,
                idisposableDispose,
                TypeSymbol.Void
            )
        }
        // Pattern-based fallback (ref struct / duck-typed Dispose() without IDisposable).
        if resourceType is StructSymbol userType &&
            TryFindUserPatternDisposeMethod(userType, "Dispose", isAsync: false, out var userDispose) {
            return BoundUserInstanceCallExpression(nil, receiver, userDispose, ImmutableArray[BoundExpression].Empty)
        }
        // Extended CLR-type fallback (imported ref struct / duck-typed Dispose, #2148).
        let clrType Type? = if MetadataTypeSymbolQueries.TryGetReflectionType(
            resourceType,
            binderCtx.References,
            out var directDisposeClr,
            allowSymbolicErasure: true
        ) {
            directDisposeClr
        } else {
            GetNearestImportedBaseClrType(resourceType, binderCtx.References)
        }
        if clrType == nil {
            Diagnostics.ReportTypeNotDisposable(location, variableType)
            return nil
        }
        let disposeMethod MethodInfo? = MemberLookup.SafeGetMethodIncludingSelfAndInterfaces(
            clrType,
            "Dispose",
            Type.EmptyTypes
        )
        if disposeMethod == nil || disposeMethod.IsGenericMethod || !disposeMethod.ReturnType.IsSameAs(typeof(Void)) {
            Diagnostics.ReportTypeNotDisposable(location, variableType)
            return nil
        }
        return BoundImportedInstanceCallExpression(
            nil,
            receiver,
            disposeMethod,
            TypeSymbol.Void,
            ImmutableArray[BoundExpression].Empty
        )
    }

    /// Issue #605: builds a bound `await receiver.DisposeAsync()` expression.
    /// Dispatches through `IAsyncDisposable.DisposeAsync()` when the type
    /// implements `System.IAsyncDisposable`, or falls back to a pattern-based
    /// public parameterless `DisposeAsync()` returning `ValueTask`.
    /// Reports (cref:DiagnosticBag.ReportTypeNotAsyncDisposable) on failure.
    /// @param variable The variable to async-dispose.
    /// @param location The diagnostic location.
    /// @returns A (cref:BoundAwaitExpression) wrapping the DisposeAsync call, or `null` on failure.
    func TryBuildDisposeAsyncCall(
        variable VariableSymbol,
        location TextLocation,
        syntax SyntaxNode? = nil
    ) BoundExpression? {
        let awaitSyntax = syntax ?? variable.DeclaringSyntax
        let variableType = Invariant.Required(
            variable.Type,
            "async-disposable variables have a bound type",
            expression: "variable.Type"
        )
        let (resourceType, receiver) = UnwrapDisposableReceiver(variable, variableType)
        // Interface path (issue #6423): dispatch through IAsyncDisposable.DisposeAsync().
        if TryResolveDisposableInterfaceMethod(
            "System.IAsyncDisposable",
            typeof(IAsyncDisposable),
            "DisposeAsync",
            out var asyncDisposableClrType,
            out var iasyncDisposableDisposeAsync
        ) &&
            iasyncDisposableDisposeAsync.ReturnType.FullName == "System.Threading.Tasks.ValueTask" &&
            TypeImplementsClrInterface(resourceType, asyncDisposableClrType) {
            let valueTaskType = ClrNullability.GetReturnTypeSymbol(iasyncDisposableDisposeAsync).StripToBareShape()
            let call = BuildInterfaceDisposalCall(
                receiver,
                resourceType,
                asyncDisposableClrType,
                iasyncDisposableDisposeAsync,
                valueTaskType
            )
            return BoundAwaitExpression(awaitSyntax, call, TypeSymbol.Void)
        }
        // Pattern-based fallback (ref struct / duck-typed DisposeAsync() without IAsyncDisposable).
        if resourceType is StructSymbol userType &&
            TryFindUserPatternDisposeMethod(userType, "DisposeAsync", isAsync: true, out var userDisposeAsync) {
            let call = BoundUserInstanceCallExpression(
                nil,
                receiver,
                userDisposeAsync,
                ImmutableArray[BoundExpression].Empty,
                getMethodGroupObservableReturnType(userDisposeAsync, userDisposeAsync.Type)
            )
            return BoundAwaitExpression(awaitSyntax, call, TypeSymbol.Void)
        }
        // Extended CLR-type fallback (imported ref struct / duck-typed DisposeAsync, #2148).
        let clrType Type? = if MetadataTypeSymbolQueries.TryGetReflectionType(
            resourceType,
            binderCtx.References,
            out var directDisposeAsyncClr,
            allowSymbolicErasure: true
        ) {
            directDisposeAsyncClr
        } else {
            GetNearestImportedBaseClrType(resourceType, binderCtx.References)
        }
        if clrType == nil {
            Diagnostics.ReportTypeNotAsyncDisposable(location, variableType)
            return nil
        }
        let disposeAsyncMethod MethodInfo? = MemberLookup.SafeGetMethodIncludingSelfAndInterfaces(
            clrType,
            "DisposeAsync",
            Type.EmptyTypes
        )
        if disposeAsyncMethod != nil && NullableLifting.IsValueTypeNullableClr(disposeAsyncMethod.ReturnType) {
            Diagnostics.ReportTypeIsNotAwaitable(location, ClrNullability.GetReturnTypeSymbol(disposeAsyncMethod))
            return nil
        }
        if disposeAsyncMethod == nil ||
            disposeAsyncMethod.IsGenericMethod ||
            disposeAsyncMethod.ReturnType.FullName != "System.Threading.Tasks.ValueTask" {
            Diagnostics.ReportTypeNotAsyncDisposable(location, variableType)
            return nil
        }
        let valueTaskType = ClrNullability.GetReturnTypeSymbol(disposeAsyncMethod).StripToBareShape()
        let clrCall = BoundImportedInstanceCallExpression(
            nil,
            receiver,
            disposeAsyncMethod,
            valueTaskType,
            ImmutableArray[BoundExpression].Empty
        )
        return BoundAwaitExpression(awaitSyntax, clrCall, TypeSymbol.Void)
    }

    private func UnwrapDisposableReceiver(variable VariableSymbol, variableType TypeSymbol)(
        ResourceType TypeSymbol,
        Receiver BoundExpression
    ) {
        var resourceType = variableType.StripToBareShape()
        var receiver BoundExpression = BoundVariableExpression(nil, variable)
        if (
            resourceType.ReferenceNullability != ReferenceNullabilityKind.NotApplicable ||
                resourceType is TypeParameterSymbol
        ) &&
            !object.ReferenceEquals(resourceType, variableType) {
            receiver = BoundConversionExpression(nil, resourceType, receiver)
        }
        if resourceType.TryGetValueNullableUnderlying(out var resourceValueUnderlying) {
            if !object.ReferenceEquals(receiver.Type, resourceType) {
                receiver = BoundConversionExpression(nil, resourceType, receiver)
            }
            let unwrapOp = Invariant.Required(
                BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, resourceType),
                "Nullable<T> supports non-null unwrap",
                expression: "BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, resourceType)"
            )
            receiver = BoundUnaryExpression(nil, unwrapOp, receiver)
            resourceType = resourceValueUnderlying.StripReferenceNullability(deep: false)
        }
        return (resourceType, receiver)
    }

    private func TryResolveDisposableInterfaceMethod(
        interfaceFullName string,
        fallbackHostType Type,
        methodName string,
        @NotNullWhen(true) out interfaceClrType Type?,
        @NotNullWhen(true) out method MethodInfo?
    ) bool {
        var resolved Type? = nil
        if binderCtx.References?.TryResolveType(interfaceFullName, requireExternalVisibility: false, out resolved) !=
        true || resolved == nil {
            resolved = fallbackHostType
        }
        let found = resolved.GetMethod(
            methodName,
            BindingFlags.Public | BindingFlags.Instance,
            binder: nil,
            types: Type.EmptyTypes,
            modifiers: nil
        )
        if found == nil {
            interfaceClrType = nil
            method = nil
            return false
        }
        interfaceClrType = resolved
        method = found
        return true
    }

    private func BuildInterfaceDisposalCall(
        receiver BoundExpression,
        resourceType TypeSymbol,
        interfaceClrType Type,
        interfaceMethod MethodInfo,
        returnType TypeSymbol
    ) BoundImportedInstanceCallExpression {
        if resourceType is TypeParameterSymbol tp {
            let interfaceSymbol = TypeSymbol.FromClrTypeWithoutNullability(
                interfaceClrType,
                NullabilityFreeReason.TypeLiteral
            )
            return BoundImportedInstanceCallExpression(
                nil,
                receiver,
                interfaceMethod,
                returnType,
                ImmutableArray[BoundExpression].Empty,
                constrainedReceiverTypeParameter: tp,
                constrainedInterfaceType: interfaceSymbol
            )
        }
        return BoundImportedInstanceCallExpression(
            nil,
            receiver,
            interfaceMethod,
            returnType,
            ImmutableArray[BoundExpression].Empty
        )
    }

    private func TryFindUserPatternDisposeMethod(
        userType StructSymbol,
        name string,
        isAsync bool,
        @NotNullWhen(true) out method FunctionSymbol?
    ) bool {
        for current in userType.GetHierarchy() {
            if current.Methods.IsDefaultOrEmpty {
                continue
            }
            for candidate in current.Methods {
                if candidate.HasExplicitInterfaceClause ||
                    candidate.Name != name ||
                    candidate.IsGeneric ||
                    candidate.Parameters.Length != 0 ||
                    candidate.Accessibility != Accessibility.Public {
                    continue
                }
                if isAsync {
                    let returnType = getMethodGroupObservableReturnType(candidate, candidate.Type)
                    if !ConversionMetadataHelpers.IsWellKnownValueTaskType(returnType, binderCtx.References) {
                        continue
                    }
                } else if candidate.Type != TypeSymbol.Void && candidate.Type != nil {
                    continue
                }
                method = candidate
                return true
            }
        }
        method = nil
        return false
    }

    private func TryResolveMetadataImportedConversionMethod(
        source TypeSymbol?,
        target TypeSymbol?,
        allowExplicit bool,
        @NotNullWhen(true) out method MethodInfo?
    ) bool {
        method = nil
        return ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
            source,
            target,
            allowExplicit,
            out var resolution
        ) &&
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                resolution.OwnerType,
                resolution.Method,
                binderCtx.References,
                out method
            )
    }

    private func TypeImplementsClrInterface(type TypeSymbol?, targetInterface Type) bool ->
    TypeImplementsClrInterface(type, targetInterface, visited: nil)

    private func TypeImplementsClrInterface(
        type TypeSymbol?,
        targetInterface Type,
        visited HashSet[TypeParameterSymbol]?
    ) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type.StripToBareShape()) ??
            type.StripToBareShape()
        if bare is StructSymbol structSym {
            for current in structSym.GetHierarchy() {
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var ownClr) &&
                    ClrMatchesOrImplementsInterface(ownClr, targetInterface) {
                    return true
                }
                for iface in current.ImplementedClrInterfaces {
                    if SymbolMatchesOrImplementsClrInterface(iface, targetInterface) {
                        return true
                    }
                }
                for userIface in current.Interfaces {
                    if UserInterfaceImplementsClrInterface(userIface, targetInterface) {
                        return true
                    }
                }
                if current.ImportedBaseType is {} importedBase &&
                    SymbolMatchesOrImplementsClrInterface(importedBase, targetInterface) {
                    return true
                }
            }
            return false
        }
        if bare is InterfaceSymbol userIface {
            return UserInterfaceImplementsClrInterface(userIface, targetInterface)
        }
        if bare is TypeParameterSymbol tp {
            let seen = visited ?? HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !seen.Add(tp) {
                return false
            }
            if tp.ClrInterfaceConstraint is {} clrIfaceConstraint &&
                TypeImplementsClrInterface(clrIfaceConstraint, targetInterface, seen) {
                return true
            }
            if tp.InterfaceConstraint is {} userIfaceConstraint &&
                UserInterfaceImplementsClrInterface(userIfaceConstraint, targetInterface) {
                return true
            }
            if tp.ClassConstraint is {} classConstraint &&
                TypeImplementsClrInterface(classConstraint, targetInterface, seen) {
                return true
            }
            if tp.TypeParameterBound is {} tpBound && TypeImplementsClrInterface(tpBound, targetInterface, seen) {
                return true
            }
            if !tp.MetadataConstraintTypes.IsDefaultOrEmpty {
                for constraint in tp.MetadataConstraintTypes {
                    if TypeImplementsClrInterface(constraint, targetInterface, seen) {
                        return true
                    }
                }
            }
            return false
        }
        return SymbolMatchesOrImplementsClrInterface(bare, targetInterface)
    }

    private func SymbolMatchesOrImplementsClrInterface(candidate TypeSymbol, targetInterface Type) bool {
        if ConversionMetadataHelpers.TryGetOwnerImageSet(candidate, out var set) &&
            targetInterface.FullName is {} targetFullName &&
            set.TryResolveName(targetFullName) is {} resolvedTarget &&
            set.GetTypeSymbol(resolvedTarget) is {} targetMetaDef {
            if MetadataAssignability.IsAssignableTo(
                set,
                candidate,
                targetMetaDef,
                CompilationImportContext(set),
                allowNullableLift: false
            ) {
                return true
            }
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(candidate, out var clrType) &&
            ClrMatchesOrImplementsInterface(clrType, targetInterface)
    }

    private func UserInterfaceImplementsClrInterface(userIface InterfaceSymbol, targetInterface Type) bool {
        for baseIface in userIface.SelfAndAllBaseInterfaces() {
            for clrIface in baseIface.BaseClrInterfaces {
                if SymbolMatchesOrImplementsClrInterface(clrIface, targetInterface) {
                    return true
                }
            }
        }
        return false
    }

    private func ClrMatchesOrImplementsInterface(candidate Type, targetInterface Type) bool ->
    ClrTypeUtilities.AreSame(candidate, targetInterface) ||
        ClrTypeUtilities.ImplementsInterfaceByName(candidate, targetInterface)

    /// Issue #6729: tells whether the CLR-argument leniency (#481/#4012) may apply
    /// an explicit [`argument`](paramref) → [`target`](paramref) conversion. Only
    /// conversions that cannot fail at run time qualify: dropping reference
    /// nullability, a pointer to `*void` (C# §23.5.1), a covariant array reference upcast (C# §10.2.8),
    /// an integer constant that fits the target (C# §10.2.11), and an enum that widens
    /// through its underlying type. Reference downcasts, unboxing, interface → class,
    /// nullable-value unwrapping, non-constant numeric narrowing and explicit
    /// user-defined conversions do not, so they report GS0156 like any other argument.
    /// @param argument The bound argument.
    /// @param target The resolved parameter type.
    /// @returns Whether the explicit conversion is safe to apply implicitly.
    internal func IsNonThrowingExplicitArgumentConversion(argument BoundExpression, target TypeSymbol) bool {
        let source = argument.Type.StripReferenceNullability(deep: true)
        let destination = target.StripReferenceNullability(deep: true)
        if Conversion.Classify(source, destination).IsImplicit {
            return true
        }
        if source is PointerTypeSymbol && TypeSymbol.IsVoidPointer(destination) {
            return true
        }
        // G# arrays are invariant (#2516), but a CLR array reference upcast never fails
        // at the conversion site, and C# accepts it implicitly (§10.2.8).
        if Conversion.IsCovariantArrayUpcast(source, destination) {
            return true
        }
        if ExpressionBinder.IsImplicitConstantNarrowingArgument(argument, destination) {
            return true
        }
        return ConversionMetadataHelpers.TryGetEnumUnderlyingType(source, out var underlying) &&
            ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(destination, out _) &&
            Conversion.Classify(underlying, destination).IsImplicit
    }

    /// Issue #6618: converts one expanded `params` element to the element type with the implicit
    /// argument conversion every imported argument needs. An explicit-only conversion is reported
    /// here, because a silent downcast would throw at run time.
    /// @param location The element's argument location.
    /// @param element The bound element.
    /// @param parameter The imported `params` parameter.
    /// @param elementType The symbolic element type.
    /// @returns The converted element or an error expression.
    internal func BindParamsElementConversion(
        location TextLocation,
        element BoundExpression,
        parameter ParameterInfo,
        elementType TypeSymbol
    ) BoundExpression {
        if element is BoundErrorExpression || element.Type == elementType {
            return element
        }
        if element.Type == nil || element.Type == TypeSymbol.Error {
            // A target-typed placeholder (bare `default`) takes the element type
            // through the same conversion an ordinary argument uses.
            return BindConversion(location, element, elementType)
        }
        let conversion = Conversion.Classify(element.Type, elementType)
        if TryRejectClrPlatformContainerArgument(
            element,
            parameter,
            elementType,
            location,
            out var rejected,
            conversion
        ) {
            return rejected
        }
        if !conversion.IsImplicit && TryApplyUserDefinedImplicitArgumentConversion(element, elementType, out var udc) {
            return udc
        }
        return BindConversion(location, element, elementType)
    }

    internal func BindCarrierAddValue(
        location TextLocation,
        value BoundExpression,
        parameter ParameterInfo,
        target TypeSymbol
    ) BoundExpression {
        if VariadicCarriers.GetInterpolationSyntax(value) is {} interpolation && isFormattableStringTargetType(target) {
            return bindInterpolatedStringAsFormattable(interpolation, target)
        }
        return BindParamsElementConversion(location, value, parameter, target)
    }

    internal func PreserveImportedGenericReferenceInput(
        parameter ParameterInfo,
        source TypeSymbol,
        target TypeSymbol
    ) TypeSymbol {
        if source.TryGetReferenceNullableUnderlying(out var sourceBase) &&
            !target.IsStatedNullable &&
            ClrNullability.GetOpenParameterDefinition(parameter).ParameterType.IsGenericMethodParameter &&
            (
                ClrNullability.GetParameterDeclaredState(parameter) != ClrNullabilityState.NotAnnotated ||
                    (target.StripToBareShape() is not TypeParameterSymbol && TypeSymbol.ContainsTypeParameter(target))
            ) &&
            Conversion.HaveIdenticalTypeArgumentContracts(sourceBase, target.StripToBareShape()) &&
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceBase, target) {
            return NullabilityImportRule.ApplyAllowNullInput(target.StripToBareShape())
        }
        return target
    }

    /// Issue #4480: reports the imported-call form of ADR-0186 §3 rule 3 at an
    /// explicitly supplied argument location.
    /// @param argument The bound argument.
    /// @param parameter The resolved imported parameter.
    /// @param targetType The nullability-aware parameter type.
    /// @param location The offending argument's location.
    /// @param rebound The error expression when the argument is rejected.
    /// @param classifiedConversion An already-classified conversion, when the caller has one.
    /// @returns `true` when rule 3 rejected the argument.
    internal func TryRejectClrPlatformContainerArgument(
        argument BoundExpression,
        parameter ParameterInfo,
        targetType TypeSymbol,
        location TextLocation,
        out rebound BoundExpression,
        classifiedConversion Conversion? = nil
    ) bool {
        rebound = argument
        let sourceType TypeSymbol? = argument.Type
        if sourceType == nil ||
            !(
                IsContainerNullabilityRejection(sourceType, targetType, classifiedConversion) ||
                    IsUserDefinedImplicitConversionNullabilityRejection(sourceType, targetType, classifiedConversion)
            ) {
            return false
        }
        let activeContext = Diagnostics.TryGetActiveCallDiagnosticContext(location)
        let matchingActiveContext = if activeContext is {} active &&
            active.CalleeMethod is {} activeMethod &&
            parameter.Member is MethodBase targetMethod &&
            AreSameClrMethodTarget(activeMethod, targetMethod) {
            activeContext
        } else {
            default(DiagnosticBag.CallDiagnosticContext?)
        }
        let effectiveContext = matchingActiveContext ??
            (
                if parameter.Member is MethodBase clrMethod {
                    DiagnosticBag.CallDiagnosticContext(
                        callText: location.Text,
                        callSpan: location.Span,
                        calleeName: if clrMethod.IsConstructor {
                            clrMethod.DeclaringType?.Name ?? "init"
                        } else {
                            clrMethod.Name
                        },
                        calleeMethod: clrMethod
                    )
                } else {
                    default(DiagnosticBag.CallDiagnosticContext?)
                }
            )
        if effectiveContext is {} ctx {
            Diagnostics.ReportWrongArgumentType(
                location,
                parameter.Name ?? "arg${parameter.Position}",
                targetType,
                argument.Type,
                ctx
            )
        } else {
            Diagnostics.ReportWrongArgumentType(
                location,
                parameter.Name ?? "arg${parameter.Position}",
                targetType,
                argument.Type
            )
        }
        rebound = BoundErrorExpression.WithFailedOperands(argument)
        return true
    }

    private func AreSameClrMethodTarget(left MethodBase, right MethodBase) bool -> object.ReferenceEquals(
        left,
        right
    ) ||
        (object.ReferenceEquals(left.Module, right.Module) && left.MetadataToken == right.MetadataToken)

    // ----- Private helpers (kept here because they are only used by methods in this class) -----
    /// ADR-0186 §4: materialises the coercion check for a
    /// (cref:Conversion.RequiresPlatformNilCheck) classification, then
    /// finishes the conversion from the now-checked, non-platform value.
    /// @param diagnosticLocation The coercion site.
    /// @param expression The platform-typed source expression.
    /// @param type The non-null reference destination.
    /// @returns The checked (and, for an upcast, converted) expression.
    private func BindPlatformCoercionCheck(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        type TypeSymbol
    ) BoundExpression {
        let checkedExpression = PlatformCoercion.InsertCheck(
            expression,
            diagnosticLocation,
            "a conversion to the non-null type '${type.Name}'"
        )
        if object.ReferenceEquals(checkedExpression, expression) {
            // Defensive: `InsertCheck` declines only when it cannot bind the
            // operator at all. Under `--platform-nil-checks=off` it still
            // unwraps (to a conversion node), so that switch does not reach
            // here.
            return expression
        }
        // The destination may be a SUPERTYPE (`object`, a base class, an
        // interface) rather than `T` itself — §3's upcast rows, which check
        // precisely because a non-null destination is a non-null destination.
        // The remaining `T -> object` step is an ordinary reference upcast
        // and cannot re-enter this arm, because the checked expression's type
        // is the bare underlying and carries no platform wrapper.
        return if checkedExpression.Type == type {
            checkedExpression
        } else {
            BindConversion(diagnosticLocation, checkedExpression, type, allowExplicit: true)
        }
    }

    private func BindUserDefinedSymbolConversion(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol,
        method FunctionSymbol,
        methodOwner StructSymbol,
        allowExplicit bool
    ) BoundExpression {
        let parameterType = GetUserConversionEffectiveInputType(
            method.Parameters[0],
            methodOwner.SubstituteMemberType(method.Parameters[0].Type)!!
        )
        let resultType = methodOwner.SubstituteMemberType(method.Type)
        let operand = BindConversion(
            diagnosticLocation,
            expression,
            parameterType,
            allowExplicit: false,
            trackNarrowing: false
        )
        let call = BoundCallExpression(nil, method, ImmutableArray.Create(operand), resultType){
            IsUserConversion = true,
            StaticGenericOwnerType = if !methodOwner.TypeArguments.IsDefaultOrEmpty ||
                !(methodOwner.Definition ?? methodOwner).TypeParameters.IsDefaultOrEmpty {
                methodOwner
            } else {
                default(StructSymbol?)
            }
        }
        return BindConversion(diagnosticLocation, call, targetType, allowExplicit, trackNarrowing: false)
    }

    internal func RejectUntargetedLambdaResult(expression BoundExpression, targetType TypeSymbol) bool ->
    targetType != TypeSymbol.Error &&
        expression.Type is (FunctionTypeSymbol or TupleTypeSymbol) &&
        targetType.StripToBareShape() is not TupleTypeSymbol &&
        !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out _) &&
        LambdaBinder.ReportUntargetedNilLambdas(expression, Diagnostics)

    internal func TryGetOpenNilLambda(
        expression BoundExpression,
        targetType TypeSymbol?,
        @NotNullWhen(true) out syntax LambdaExpressionSyntax?,
        @NotNullWhen(true) out target FunctionTypeSymbol?
    ) bool {
        syntax = nil
        target = nil
        if targetType == nil ||
            !LambdaBinder.TryGetNilOnlyLambda(expression, out var lambda) ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var functionType) ||
            functionType.ReturnType == TypeSymbol.Error ||
            ConversionMetadataHelpers.ContainsOpenGenericParameters(functionType) ||
            TypeSymbol.ContainsNullLiteralType(functionType.ReturnType) {
            return false
        }
        let isTaskTarget = lambda.IsAsync &&
            AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(functionType.ReturnType, out var awaited)
        let effectiveReturn = if isTaskTarget { awaited } else { functionType.ReturnType }
        if effectiveReturn == TypeSymbol.Void &&
            lambda.Body is BlockExpressionSyntax block &&
            (
                !isTaskTarget ||
                    block.Expression == nil ||
                    OverloadResolver.EnumerateExplicitReturns(block, includeTail: true).Any()
            ) {
            return false
        }
        syntax = lambda
        target = functionType
        return true
    }

    // Compare a chain of parameterless expression-bodied lambdas without rebinding any body.
    internal func TryClassifyNestedNilLambda(
        expression BoundExpression,
        targetType TypeSymbol?,
        out syntax LambdaExpressionSyntax?
    ) bool? {
        syntax = nil
        if expression is not BoundFunctionLiteralExpression outer ||
            outer.Syntax is not LambdaExpressionSyntax lambda ||
            lambda.Body is not LambdaExpressionSyntax ||
            outer.Function.IsAsync ||
            !outer.Function.Parameters.IsEmpty ||
            !TypeSymbol.ContainsNullLiteralType(outer.Function.Type) ||
            outer.Body.Statements.Length != 1 ||
            targetType == nil ||
            !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var target) ||
            target.Arity != 0 ||
            ConversionMetadataHelpers.ContainsOpenGenericParameters(target) {
            return nil
        }
        let isTree = MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out var treeDelegate)
        if HasByRefDelegateReturn(treeDelegate ?? targetType) {
            return nil
        }
        if outer.Body.Statements[0] is not BoundReturnStatement nestedReturn ||
            nestedReturn.Expression is not BoundFunctionLiteralExpression inner {
            return nil
        }
        if isTree && inner.Function.IsAsync {
            return nil
        }
        let result = if inner.HasTargetIndependentNilReturns &&
            inner.Syntax is LambdaExpressionSyntax innerSyntax &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target.ReturnType, out var innerTarget) {
            TryClassifyNilLambdaResult(innerSyntax, inner, innerTarget, target.ReturnType)
        } else {
            TryClassifyNestedNilLambda(inner, target.ReturnType, out _)
        }
        if result == true {
            syntax = lambda
        }
        return result
    }

    internal func RequiresRuntimeDelegateReturnValidation(
        expression BoundExpression,
        targetType TypeSymbol?,
        @NotNullWhen(true) out lambdaSyntax LambdaExpressionSyntax?,
        method MethodInfo? = nil,
        paramIndex int32 = -1,
        call CallExpressionSyntax? = nil
    ) bool {
        lambdaSyntax = nil
        if targetType == nil || MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out _) {
            return false
        }
        if !TryGetEligibleRuntimeDelegateFunctionLiteral(expression, out var literal) || literal == nil {
            return false
        }
        let syntax = literal.Syntax as LambdaExpressionSyntax
        let sourceFunction = literal.FunctionType as FunctionTypeSymbol
        if syntax == nil ||
            sourceFunction == nil ||
            !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(targetType, out var targetFunction) ||
            targetFunction == nil {
            return false
        }
        if !AreRuntimeDelegateParametersCompatible(literal, sourceFunction, targetFunction) {
            return false
        }
        var sourceReturn = sourceFunction.ReturnType
        var targetReturn = targetFunction.ReturnType
        if literal.Function.IsAsync {
            if !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(sourceReturn, out var unwrappedSource) ||
                !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(targetReturn, out var unwrappedTarget) ||
                unwrappedSource == nil ||
                unwrappedTarget == nil {
                return false
            }
            sourceReturn = unwrappedSource
            targetReturn = unwrappedTarget
        }
        let openReturnClrType = GetInferredOpenDelegateReturnClrType(method, paramIndex, call, literal.Function.IsAsync)
        let isInferredMethodReturnTypeParameter = openReturnClrType != nil &&
            openReturnClrType.IsGenericParameter &&
            openReturnClrType.DeclaringMethod != nil
        if !HasReferenceNullabilityReturnMismatch(sourceReturn, targetReturn, openReturnClrType) &&
            (
                isInferredMethodReturnTypeParameter ||
                    sourceReturn == targetReturn ||
                    !HasUserDefinedImplicitConversionForTypes(sourceReturn, targetReturn)
            ) {
            return false
        }
        lambdaSyntax = syntax
        return true
    }

    internal func BuildRuntimeDelegateValidationTarget(
        expression BoundExpression,
        targetType TypeSymbol,
        method MethodInfo? = nil,
        paramIndex int32 = -1,
        call CallExpressionSyntax? = nil
    ) TypeSymbol {
        if !LambdaBinder.TryGetFunctionLiteral(expression, out var literal) ||
            literal == nil ||
            literal.FunctionType is not FunctionTypeSymbol sourceFunction ||
            !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(targetType, out var targetFunction) ||
            targetFunction == nil {
            return targetType
        }
        let openReturnClrType = GetInferredOpenDelegateReturnClrType(method, paramIndex, call, literal.Function.IsAsync)
        if openReturnClrType == nil || literal.Function.IsAsync {
            return targetType
        }
        let mergedReturn = MergeInferredTupleReturnPositions(
            sourceFunction.ReturnType,
            targetFunction.ReturnType,
            openReturnClrType
        )
        if object.ReferenceEquals(mergedReturn, targetFunction.ReturnType) {
            return targetType
        }
        return FunctionTypeSymbol.Get(targetFunction.ParameterTypes, targetFunction.IsVariadic, mergedReturn)
    }

    private func GetInferredOpenDelegateReturnClrType(
        method MethodInfo?,
        paramIndex int32,
        call CallExpressionSyntax?,
        isAsync bool
    ) Type? {
        if method == nil {
            return nil
        }
        if !method.IsGenericMethod {
            return nil
        }
        if call?.TypeArgumentList is {} typeArgs && typeArgs.Arguments.Count > 0 {
            return nil
        }
        var openMethod MethodInfo
        var openParameters []ParameterInfo
        try {
            openMethod = if method.IsGenericMethodDefinition { method } else { method.GetGenericMethodDefinition() }
            openParameters = openMethod.GetParameters()
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
        if paramIndex < 0 || paramIndex >= openParameters.Length {
            return nil
        }
        var openParameterType Type? = GetPlainValueClrParameterType(openParameters[paramIndex])
        if MemberLookup.TryGetExpressionTreeDelegateType(openParameterType, out var innerDelegate) {
            openParameterType = innerDelegate
        }
        let invoke MethodInfo? = openParameterType?.GetMethodSafe("Invoke")
        var openReturn Type? = invoke?.ReturnType
        if isAsync && openReturn != nil && openReturn.IsGenericType {
            let taskArgs = openReturn.GetGenericArguments()
            if taskArgs.Length == 1 {
                openReturn = taskArgs[0]
            }
        }
        return openReturn
    }

    private func MergeInferredTupleReturnPositions(
        sourceReturn TypeSymbol,
        targetReturn TypeSymbol,
        openReturnClrType Type?
    ) TypeSymbol {
        if openReturnClrType == nil {
            return targetReturn
        }
        if openReturnClrType.IsGenericParameter && openReturnClrType.DeclaringMethod != nil {
            return sourceReturn
        }
        let unwrappedSourceTuple = if sourceReturn is TupleTypeSymbol directSourceTuple {
            directSourceTuple
        } else if sourceReturn.TryGetStatedNullableUnderlying(out var sourceReturnUnderlying) &&
            sourceReturnUnderlying is TupleTypeSymbol nullableSourceTuple {
            nullableSourceTuple
        } else {
            default(TupleTypeSymbol?)
        }
        let unwrappedTargetTuple = if targetReturn is TupleTypeSymbol directTargetTuple {
            directTargetTuple
        } else if targetReturn.TryGetStatedNullableUnderlying(out var targetReturnUnderlying) &&
            targetReturnUnderlying is TupleTypeSymbol nullableTargetTuple {
            nullableTargetTuple
        } else {
            default(TupleTypeSymbol?)
        }
        if unwrappedSourceTuple == nil ||
            unwrappedTargetTuple == nil ||
            unwrappedSourceTuple.Arity != unwrappedTargetTuple.Arity {
            return targetReturn
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](unwrappedTargetTuple.Arity)
        var changed = false
        for var i = 0; i < unwrappedTargetTuple.Arity; i++ {
            let existing = unwrappedTargetTuple.ElementTypes[i]
            let mergedElem = MergeInferredTupleReturnPositions(
                unwrappedSourceTuple.ElementTypes[i],
                existing,
                GetOpenTupleElementClrType(openReturnClrType, i)
            )
            if !object.ReferenceEquals(mergedElem, existing) {
                changed = true
            }
            builder.Add(mergedElem)
        }
        if !changed {
            return targetReturn
        }
        let rebuiltTuple = TupleTypeSymbol.Get(builder.MoveToImmutable(), unwrappedTargetTuple.ElementNames)
        return if targetReturn.IsStatedNullable { NullableTypeSymbol.Get(rebuiltTuple) } else { rebuiltTuple }
    }

    internal func BindLambdaReturnTupleConversion(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol
    ) BoundExpression {
        let targetTupleCandidate = if targetType is TupleTypeSymbol directTarget {
            directTarget
        } else if targetType.TryGetStatedNullableUnderlying(out var targetUnderlying) {
            targetUnderlying as TupleTypeSymbol
        } else {
            default(TupleTypeSymbol?)
        }
        if expression is BoundTupleLiteralExpression &&
            expression.Type is TupleTypeSymbol sourceTuple &&
            targetTupleCandidate is {} targetTuple {
            if sourceTuple.Arity == targetTuple.Arity {
                let convertedTuple = BindTupleConversion(
                    diagnosticLocation,
                    expression,
                    sourceTuple,
                    targetTuple,
                    allowExplicit: false
                )
                return if convertedTuple is BoundErrorExpression || object.ReferenceEquals(targetType, targetTuple) {
                    convertedTuple
                } else {
                    BoundConversionExpression(nil, targetType, convertedTuple, binderCtx.IsCheckedContext)
                }
            }
        }
        Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, targetType)
        return BoundErrorExpression.WithFailedOperands(expression)
    }

    private func ContainsTupleFunctionLiteral(tuple BoundTupleLiteralExpression) bool {
        for element in tuple.Elements {
            if ContainsResultFunctionLiteral(element) {
                return true
            }
        }
        return false
    }

    private func ContainsResultFunctionLiteral(expression BoundExpression?) bool {
        return switch expression {
            case nil: false
            case _ is BoundFunctionLiteralExpression: true
            case tuple is BoundTupleLiteralExpression: ContainsTupleFunctionLiteral(tuple)
            case conditional is BoundConditionalExpression: ContainsResultFunctionLiteral(conditional.WhenTrue) ||
                ContainsResultFunctionLiteral(conditional.WhenFalse)
            case switchExpr is BoundSwitchExpression: switchExpr.Arms.Any(
                (arm BoundSwitchExpressionArm) -> ContainsResultFunctionLiteral(arm.Result)
            )
            case block is BoundBlockExpression: ContainsResultFunctionLiteral(block.Expression)
            case binary is BoundBinaryExpression: ContainsResultFunctionLiteral(binary.Left) ||
                ContainsResultFunctionLiteral(binary.Right)
            case conv is BoundConversionExpression: ContainsResultFunctionLiteral(conv.Expression)
            default: false
        }
    }

    internal func ContainsNestedLambdaSyntax(syntax ExpressionSyntax) bool {
        var syntax = syntax
        while syntax is ParenthesizedExpressionSyntax || syntax is CheckedExpressionSyntax {
            syntax = if syntax is ParenthesizedExpressionSyntax parenthesized {
                parenthesized.Expression
            } else {
                cast[CheckedExpressionSyntax](syntax).Expression
            }
        }
        return switch syntax {
            case _ is LambdaExpressionSyntax: true
            case BlockExpressionSyntax{Expression: {} tail}: ContainsNestedLambdaSyntax(tail)
            case conditional is ConditionalExpressionSyntax: ContainsNestedLambdaSyntax(conditional.WhenTrue) ||
                ContainsNestedLambdaSyntax(conditional.WhenFalse)
            case ifExpression is IfExpressionSyntax: ContainsNestedLambdaSyntax(ifExpression.ThenBlock) ||
                (ifExpression.ElseExpression != nil && ContainsNestedLambdaSyntax(ifExpression.ElseExpression))
            case ifLetExpression is IfLetExpressionSyntax: ContainsNestedLambdaSyntax(ifLetExpression.ThenBlock) ||
                (ifLetExpression.ElseExpression != nil && ContainsNestedLambdaSyntax(ifLetExpression.ElseExpression))
            case switchExpression is SwitchExpressionSyntax: switchExpression.Arms.Any(
                (arm SwitchExpressionArmSyntax) -> ContainsNestedLambdaSyntax(arm.Result)
            )
            case binary is BinaryExpressionSyntax when binary
                .OperatorToken
                .Kind == SyntaxKind.QuestionQuestionToken: ContainsNestedLambdaSyntax(binary.Left) ||
                ContainsNestedLambdaSyntax(binary.Right)
            case tupleLiteral is TupleLiteralExpressionSyntax: tupleLiteral.Elements.Any(
                (element ExpressionSyntax) -> ContainsNestedLambdaSyntax(
                    if element is NamedTupleElementSyntax named { named.Expression } else { element }
                )
            )
            default: false
        }
    }

    internal func TryBindExpressionTreeTupleArgument(
        argument BoundExpression,
        target TypeSymbol?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if argument is not BoundTupleLiteralExpression literal ||
            literal.Syntax is not TupleLiteralExpressionSyntax syntax ||
            target is not TupleTypeSymbol tuple ||
            literal.TupleType.Arity != tuple.Arity ||
            !MemberLookup.HasExpressionTreeRepresentationMismatch(literal.Type, tuple) ||
            !ContainsNestedLambdaSyntax(syntax) {
            return false
        }
        result = BindTupleConversion(syntax.Location, literal, literal.TupleType, tuple, allowExplicit: false)
        return true
    }

    /// Issue #1256: lowers a non-identity implicit tuple-to-tuple conversion
    /// into a tuple literal of per-element converted accesses, rebuilding the
    /// target (cref:System.ValueTuple) so the emitted IL is verifiable.
    /// @param diagnosticLocation The diagnostic location.
    /// @param expression The source tuple expression.
    /// @param sourceTuple The source tuple type.
    /// @param targetTuple The target tuple type.
    /// @param allowExplicit Whether explicit element conversions are allowed.
    /// @returns The lowered expression building the target tuple.
    private func BindTupleConversion(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        sourceTuple TupleTypeSymbol,
        targetTuple TupleTypeSymbol,
        allowExplicit bool
    ) BoundExpression {
        let arity = sourceTuple.Arity
        // Fast path: the source is already a tuple literal, so its element
        // expressions are directly available — re-convert each to the target
        // element type without introducing a temp or element accesses.
        if expression is BoundTupleLiteralExpression literalSource && literalSource.Elements.Length == arity {
            let convertedLiteralElements = ImmutableArray.CreateBuilder[BoundExpression](arity)
            var earlierElementChangedNarrowing = false
            enterTupleConversion?.Invoke()
            try {
                for var i = 0; i < arity; i++ {
                    var element = literalSource.Elements[i]
                    if element is BoundConversionExpression{
                        Type: DelegateTypeSymbol{Declaration: nil},
                        Expression: BoundFunctionLiteralExpression synthesizedRefLiteral
                    } &&
                        !object.ReferenceEquals(element.Type, targetTuple.ElementTypes[i]) &&
                        (
                            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetTuple.ElementTypes[i], out _) ||
                                MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
                                    targetTuple.ElementTypes[i],
                                    out _
                                )
                        ) {
                        element = synthesizedRefLiteral
                    }
                    let elementSyntax ExpressionSyntax? = if literalSource.Syntax is TupleLiteralExpressionSyntax tupleSyntax &&
                        i < tupleSyntax.Elements.Count {
                        tupleSyntax.Elements[i]
                    } else {
                        element.Syntax as ExpressionSyntax
                    }
                    if elementSyntax != nil {
                        let unwrappedSyntax = if elementSyntax is NamedTupleElementSyntax named {
                            named.Expression
                        } else {
                            elementSyntax
                        }
                        let elementTargetsLambda = ContainsNestedLambdaSyntax(unwrappedSyntax) &&
                            (
                                !allowExplicit ||
                                    MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(
                                        targetTuple.ElementTypes[i],
                                        out _
                                    )
                            )
                        if earlierElementChangedNarrowing {
                            Diagnostics.RemoveDiagnosticsIn(unwrappedSyntax.Location)
                            element = if elementTargetsLambda {
                                bindExpressionWithTargetType(unwrappedSyntax, targetTuple.ElementTypes[i])
                            } else if rebindTupleElement != nil {
                                rebindTupleElement!!(element, unwrappedSyntax)
                            } else {
                                bindExpression(unwrappedSyntax)
                            }
                        } else if elementTargetsLambda &&
                            !object.ReferenceEquals(element.Type, targetTuple.ElementTypes[i]) {
                            Diagnostics.RemoveDiagnosticsIn(unwrappedSyntax.Location)
                            element = bindExpressionWithTargetType(unwrappedSyntax, targetTuple.ElementTypes[i])
                        }
                    }
                    let beforeVersion = expressionNarrowingVersion?.Invoke() ?? 0
                    let convertedElement = BindConversion(
                        diagnosticLocation,
                        element,
                        targetTuple.ElementTypes[i],
                        allowExplicit
                    )
                    if (expressionNarrowingVersion?.Invoke() ?? 0) != beforeVersion {
                        earlierElementChangedNarrowing = true
                    }
                    convertedLiteralElements.Add(convertedElement)
                }
            } finally {
                leaveTupleConversion?.Invoke()
            }
            var resultTuple BoundExpression = BoundTupleLiteralExpression(
                expression.Syntax,
                targetTuple,
                convertedLiteralElements.ToImmutable()
            )
            if expression.Syntax is TupleLiteralExpressionSyntax tupleSyntax &&
                tupleSyntax.Elements.Count == arity &&
                verifyCallArgumentsAfterConversions != nil {
                resultTuple = verifyCallArgumentsAfterConversions(
                    tupleSyntax.Elements,
                    resultTuple,
                    () -> {
                        let reboundSource = if rebindTupleElement != nil {
                            rebindTupleElement!!(expression, tupleSyntax)
                        } else {
                            bindExpression(tupleSyntax)
                        }
                        if reboundSource.Type is TupleTypeSymbol reboundSourceTuple {
                            return BindTupleConversion(
                                diagnosticLocation,
                                reboundSource,
                                reboundSourceTuple,
                                targetTuple,
                                allowExplicit
                            )
                        }
                        return reboundSource
                    }
                ) ??
                    resultTuple
            }
            return resultTuple
        }
        // Issue #4316: a `(nil, int32)` source cannot be spilled into a temp of its own type.
        if sourceTuple.HasNilElement &&
            TryConvertEachResult(diagnosticLocation, expression, targetTuple, allowExplicit) is {} converted {
            return converted
        }
        // General path: evaluate the source once into a temp local, then build
        // a tuple literal of converted `ItemN` accesses off that local.
        let temp = LocalVariableSymbol("<>tupleConv", isReadOnly: true, type: sourceTuple){
            CallableParameterNameTree = StatementBinder.BuildCallableParameterNameTree(expression)
        }
        let declaration = BoundVariableDeclaration(expression.Syntax, temp, expression)
        let convertedElements = ImmutableArray.CreateBuilder[BoundExpression](arity)
        for var i = 0; i < arity; i++ {
            let elementAccess = BoundTupleElementAccessExpression(
                expression.Syntax,
                BoundVariableExpression(expression.Syntax, temp),
                sourceTuple,
                i
            )
            convertedElements.Add(
                BindConversion(diagnosticLocation, elementAccess, targetTuple.ElementTypes[i], allowExplicit)
            )
        }
        let rebuilt = BoundTupleLiteralExpression(expression.Syntax, targetTuple, convertedElements.ToImmutable())
        return BoundBlockExpression(expression.Syntax, ImmutableArray.Create[BoundStatement](declaration), rebuilt)
    }

    /// Issue #4316: `nil` and a tuple with a `nil` element (`(nil, int32)`) have no runtime
    /// representation, so no temp, result local or slot may take that type. A source of such a type
    /// that has several possible values converts each of them instead: a block's trailing value,
    /// both conditional arms, every switch result and a `nil ?? rhs` fallback. The block statements,
    /// the condition, the discriminant, the guards and a `nil`-typed left operand stay where they
    /// are and run once; each result goes back through `BindConversion`, so nested forms recurse
    /// down to the `nil` literals.
    /// @param diagnosticLocation The conversion site.
    /// @param expression The source, typed `nil` or a tuple with a `nil` element.
    /// @param type The target type.
    /// @param allowExplicit Whether explicit conversions are allowed.
    /// @returns The source with each result converted, or `null` when the source has no such results.
    private func TryConvertEachResult(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        type TypeSymbol,
        allowExplicit bool
    ) BoundExpression? {
        switch expression {
            case block is BoundBlockExpression {
                if block.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultVar} &&
                    resultVar.Name.StartsWith("<blockResult", StringComparison.Ordinal) &&
                    TryRewriteCleanupBlockResult(
                        block.Statements,
                        resultVar,
                        diagnosticLocation,
                        type,
                        allowExplicit,
                        out var rewrittenStatements,
                        out var newResultVar
                    ) {
                    return BoundBlockExpression(
                        block.Syntax,
                        rewrittenStatements,
                        BoundVariableExpression(block.Expression.Syntax, newResultVar!!)
                    )
                }
                return BoundBlockExpression(
                    block.Syntax,
                    block.Statements,
                    BindConversion(diagnosticLocation, block.Expression, type, allowExplicit)
                )
            }
            case conditional is BoundConditionalExpression {
                return BoundConditionalExpression(
                    conditional.Syntax,
                    conditional.Condition,
                    BindConversion(diagnosticLocation, conditional.WhenTrue, type, allowExplicit),
                    BindConversion(diagnosticLocation, conditional.WhenFalse, type, allowExplicit),
                    type
                )
            }
            case switchExpression is BoundSwitchExpression {
                let arms = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](switchExpression.Arms.Length)
                for arm in switchExpression.Arms {
                    arms.Add(
                        BoundSwitchExpressionArm(
                            arm.Syntax,
                            arm.Pattern,
                            arm.Guard,
                            BindConversion(diagnosticLocation, arm.Result, type, allowExplicit)
                        )
                    )
                }
                return BoundSwitchExpression(
                    switchExpression.Syntax,
                    switchExpression.Discriminant,
                    arms.MoveToImmutable(),
                    type
                )
            }
            case coalesce is BoundBinaryExpression when coalesce.Op.Kind == BoundBinaryOperatorKind.NullCoalesce &&
                coalesce.Left.Type == TypeSymbol.Null {
                let right = BindConversion(diagnosticLocation, coalesce.Right, type, allowExplicit)
                return if StatementBinder.IsNilLiteral(coalesce.Left) {
                    right
                } else {
                    BoundBlockExpression(
                        coalesce.Syntax,
                        ImmutableArray.Create[BoundStatement](
                            BoundExpressionStatement(
                                coalesce.Left.Syntax,
                                BindConversion(
                                    diagnosticLocation,
                                    coalesce.Left,
                                    NullableTypeSymbol.Get(TypeSymbol.Object),
                                    allowExplicit
                                )
                            )
                        ),
                        right
                    )
                }
            }
            default {
                return nil
            }
        }
    }

    private func TryRewriteCleanupBlockResult(
        statements ImmutableArray[BoundStatement],
        resultVar LocalVariableSymbol,
        diagnosticLocation TextLocation,
        type TypeSymbol,
        allowExplicit bool,
        out rewritten ImmutableArray[BoundStatement],
        out newResultVar LocalVariableSymbol?
    ) bool {
        let builder = ImmutableArray.CreateBuilder[BoundStatement](statements.Length)
        newResultVar = nil
        var changed = false
        for stmt in statements {
            if !changed &&
                stmt is BoundVariableDeclaration decl &&
                object.ReferenceEquals(decl.Variable, resultVar) &&
                decl.Initializer is {} initializer {
                let updatedVar = LocalVariableSymbol(resultVar.Name, resultVar.IsReadOnly, type)
                newResultVar = updatedVar
                builder.Add(
                    BoundVariableDeclaration(
                        decl.Syntax,
                        updatedVar,
                        BindConversion(diagnosticLocation, initializer, type, allowExplicit)
                    )
                )
                changed = true
            } else if !changed &&
                stmt is BoundBlockStatement innerBlock &&
                TryRewriteCleanupBlockResult(
                    innerBlock.Statements,
                    resultVar,
                    diagnosticLocation,
                    type,
                    allowExplicit,
                    out var innerStatements,
                    out newResultVar
                ) {
                builder.Add(BoundBlockStatement(innerBlock.Syntax, innerStatements))
                changed = true
            } else if !changed &&
                stmt is BoundTryStatement tryStmt &&
                tryStmt.TryBlock is BoundBlockStatement tryBlock &&
                TryRewriteCleanupBlockResult(
                    tryBlock.Statements,
                    resultVar,
                    diagnosticLocation,
                    type,
                    allowExplicit,
                    out var tryStatements,
                    out newResultVar
                ) {
                builder.Add(
                    BoundTryStatement(
                        tryStmt.Syntax,
                        BoundBlockStatement(tryBlock.Syntax, tryStatements),
                        tryStmt.CatchClauses,
                        tryStmt.FinallyBlock
                    )
                )
                changed = true
            } else {
                builder.Add(stmt)
            }
        }
        rewritten = if changed { builder.MoveToImmutable() } else { statements }
        return changed
    }

    private func BindContextualOpenLiteral(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol
    ) BoundExpression {
        if StatementBinder.IsNilLiteral(expression) {
            // Issue #4316: only a `T?` target takes the bare `nil`; any other target asks the shared rule.
            return if targetType.IsStatedNullable {
                cast[BoundExpression](BoundDefaultExpression(expression.Syntax, targetType))
            } else {
                BindConversion(diagnosticLocation, expression, targetType)
            }
        }
        if expression is BoundTupleLiteralExpression sourceTuple &&
            targetType is TupleTypeSymbol targetTuple &&
            sourceTuple.Elements.Length == targetTuple.Arity {
            let elements = ImmutableArray.CreateBuilder[BoundExpression](targetTuple.Arity)
            for var i = 0; i < targetTuple.Arity; i++ {
                elements.Add(
                    BindContextualOpenLiteral(diagnosticLocation, sourceTuple.Elements[i], targetTuple.ElementTypes[i])
                )
            }
            return BoundTupleLiteralExpression(expression.Syntax, targetTuple, elements.MoveToImmutable())
        }
        return BindConversion(diagnosticLocation, expression, targetType, allowExplicit: true)
    }

    private func BindStructuralProjectionCore(
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol,
        strict bool,
        explicitValues IReadOnlyDictionary[string, BoundExpression]?,
        explicitOrder ImmutableArray[string],
        constructionSyntax SyntaxNode?
    ) BoundExpression {
        let explicitNames = if explicitValues == nil {
            default(HashSet[string]?)
        } else {
            HashSet[string](explicitValues.Keys, StringComparer.Ordinal)
        }
        if !StructuralProjectionPlanner.TryCreate(
            expression.Type,
            targetType,
            strict,
            explicitNames,
            out var plan,
            out var failure,
            binderCtx.References
        ) ||
            plan is not{} resolvedPlan {
            if expression.Type != TypeSymbol.Error && targetType != TypeSymbol.Error {
                if !string.IsNullOrEmpty(failure) {
                    Diagnostics.ReportStructuralProjectionFailure(
                        diagnosticLocation,
                        expression.Type,
                        targetType,
                        failure
                    )
                } else {
                    Diagnostics.ReportCannotConvert(diagnosticLocation, expression.Type, targetType)
                }
            }
            return CreateFailedStructuralProjectionError(expression, explicitValues, explicitOrder)
        }
        plan = resolvedPlan
        let ownsDataInitialization = resolvedPlan.Construction.UserType?.UsesConstructorOwnedDataConstruction == true
        let usesPrimaryConstruction = ownsDataInitialization || resolvedPlan.Construction.UserType is {IsClass: true}
        // Check collection omissions before applying optional-call defaults.
        let usesPrimaryZero = ownsDataInitialization ||
            usesPrimaryConstruction &&
            constructionSyntax is StructLiteralExpressionSyntax
        if ownsDataInitialization &&
            !BoundStructLiteralExpression.ValidateDataConstructor(
                resolvedPlan.Construction.UserType!!,
                Diagnostics,
                constructionSyntax ?? expression.Syntax,
                getCurrentFunction(),
                MetadataTypeSymbolQueries.TryGetReflectionType(
                    resolvedPlan.Construction.UserType!!,
                    binderCtx.References,
                    out var constructorType,
                    allowSymbolicErasure: true
                ) &&
                    binderCtx.CanAccessInternalMembers(constructorType.Assembly),
                suppliedPrimaryInputs: resolvedPlan
                    .ConstructorSlots
                    .Where(
                        (slot StructuralProjectionSlot) -> slot.Source != nil ||
                            explicitNames?.Contains(slot.Name) == true
                    )
                    .Select((slot StructuralProjectionSlot) -> slot.Name)
            ) {
            return CreateFailedStructuralProjectionError(expression, explicitValues, explicitOrder)
        }
        let sourceTemp = LocalVariableSymbol(
            "<projectionSource${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
            isReadOnly: true,
            expression.Type
        )
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundVariableDeclaration(expression.Syntax, sourceTemp, expression))
        var explicitReads Dictionary[string, BoundExpression]? = nil
        if explicitValues != nil {
            explicitReads = Dictionary[string, BoundExpression](StringComparer.Ordinal)
            for name in explicitOrder {
                if !explicitValues.TryGetValue(name, out var value) || explicitReads!!.ContainsKey(name) {
                    continue
                }
                if usesPrimaryConstruction &&
                    !plan!!.ConstructorSlots.Any((slot StructuralProjectionSlot) -> slot.Name == name) {
                    explicitReads!!.Add(name, value)
                    continue
                }
                let explicitTemp = LocalVariableSymbol(
                    "<projectionOverride${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: true,
                    value.Type
                )
                statements.Add(BoundVariableDeclaration(value.Syntax, explicitTemp, value))
                explicitReads!!.Add(name, BoundVariableExpression(value.Syntax, explicitTemp))
            }
        }
        let constructorArguments = ImmutableArray.CreateBuilder[BoundExpression](plan!!.ConstructorSlots.Length)
        for slot in plan!!.ConstructorSlots {
            if usesPrimaryZero &&
                slot.Source == nil &&
                explicitNames?.Contains(slot.Name) != true &&
                resolvedPlan
                    .Construction
                    .UserType!!
                    .PrimaryConstructorParameters
                    .FirstOrDefault((parameter ParameterSymbol) -> parameter.Name == slot.Name) is {} parameter {
                let owner = resolvedPlan.Construction.UserType!!
                let zero = MagicCollectionZeroValue.TrySynthesizePrimaryArgument(
                    constructionSyntax ?? expression.Syntax,
                    owner,
                    parameter,
                    out var missingDeclarationShape,
                    slot.TargetType,
                    if owner.IsClass { resolvedPlan.Construction.ClrConstructor } else { default(ConstructorInfo?) },
                    targetType
                )
                if missingDeclarationShape {
                    Diagnostics.ReportNoApplicableOverload(
                        if constructionSyntax is StructLiteralExpressionSyntax literal {
                            literal.TypeIdentifier.Location
                        } else {
                            diagnosticLocation
                        },
                        owner.Name
                    )
                    return CreateFailedStructuralProjectionError(expression, explicitValues, explicitOrder)
                }
                if zero != nil || ownsDataInitialization {
                    constructorArguments.Add(zero ?? BoundDefaultExpression(expression.Syntax, slot.TargetType))
                    continue
                }
            }
            constructorArguments.Add(
                BindStructuralProjectionSlot(diagnosticLocation, expression.Syntax, sourceTemp, slot, explicitReads)
            )
        }
        var initializerSlots = plan!!.InitializerSlots
        if usesPrimaryConstruction && !explicitOrder.IsDefaultOrEmpty {
            let ordered = ImmutableArray.CreateBuilder[StructuralProjectionSlot](initializerSlots.Length)
            ordered.AddRange(
                initializerSlots.Where((slot StructuralProjectionSlot) -> explicitNames?.Contains(slot.Name) != true)
            )
            for name in explicitOrder {
                ordered.AddRange(initializerSlots.Where((slot StructuralProjectionSlot) -> slot.Name == name))
            }
            initializerSlots = ordered.ToImmutable()
        }
        if targetType is StructSymbol &&
            (ownsDataInitialization || plan!!.Construction.Kind == StructuralProjectionConstructionKind.UserDefault) &&
            plan!!.Construction.UserType is {IsClass: false} userType {
            let initializers = ImmutableArray.CreateBuilder[BoundFieldInitializer](plan!!.InitializerSlots.Length)
            let initializedFields = HashSet[FieldSymbol]()
            for var i = 0; i < plan!!.ConstructorSlots.Length; i++ {
                let member = BoundStructLiteralExpression.GetPrimaryMember(userType, plan!!.ConstructorSlots[i].Name)
                initializers.Add(
                    if member is FieldSymbol field {
                        BoundFieldInitializer(field, constructorArguments[i])
                    } else {
                        BoundFieldInitializer(
                            Invariant.Required(
                                member as PropertySymbol,
                                "a primary projection input has a mapped storage member",
                                expression: "member as PropertySymbol"
                            ),
                            constructorArguments[i]
                        )
                    }
                )
            }
            for slot in initializerSlots {
                let value = BindStructuralProjectionSlot(
                    diagnosticLocation,
                    expression.Syntax,
                    sourceTemp,
                    slot,
                    explicitReads
                )
                initializers.Add(
                    if slot.TargetField != nil {
                        BoundFieldInitializer(slot.TargetField, value)
                    } else {
                        BoundFieldInitializer(
                            Invariant.Required(
                                slot.TargetProperty,
                                "a non-field projection slot has a target property",
                                expression: "slot.TargetProperty"
                            ),
                            value
                        )
                    }
                )
                if slot.TargetField != nil {
                    initializedFields.Add(slot.TargetField)
                } else if slot.TargetProperty?.BackingField != nil {
                    initializedFields.Add(slot.TargetProperty.BackingField!!)
                }
            }
            for field in userType.Fields {
                if ownsDataInitialization || initializedFields.Contains(field) {
                    continue
                }
                binderCtx.EnsureStructFieldInitializerBound?.Invoke(plan!!.Construction.UserType!!, field)
                if TryGetStructuralProjectionFieldInitializer(
                    plan!!.Construction.UserType!!,
                    field,
                    out var initializer
                ) {
                    initializers.Add(BoundFieldInitializer(field, initializer){IsDeclarationInitializer = true})
                } else if field.Type == TypeSymbol.String {
                    initializers.Add(
                        BoundFieldInitializer(
                            field,
                            BoundLiteralExpression(expression.Syntax, string.Empty, TypeSymbol.String)
                        )
                    )
                }
            }
            let literal = BoundStructLiteralExpression(expression.Syntax, userType, initializers.ToImmutable())
            RequiredMembersMetadata.RecordProjectionAssignments(literal, initializerSlots)
            return BoundBlockExpression(expression.Syntax, statements.ToImmutable(), literal)
        }
        let construction BoundExpression = switch plan!!.Construction.Kind {
            case StructuralProjectionConstructionKind.UserDefault: cast[BoundExpression](
                BoundConstructorCallExpression(
                    expression.Syntax,
                    Invariant.Required(
                        plan!!.Construction.UserType,
                        "a user default projection has a target type",
                        expression: "plan.Construction.UserType"
                    ),
                    ImmutableArray[BoundExpression].Empty
                )
            )
            case StructuralProjectionConstructionKind.UserPrimary: cast[BoundExpression](
                BoundConstructorCallExpression(
                    expression.Syntax,
                    Invariant.Required(
                        plan!!.Construction.UserType,
                        "a user primary projection has a target type",
                        expression: "plan.Construction.UserType"
                    ),
                    constructorArguments.ToImmutable()
                )
            )
            case StructuralProjectionConstructionKind.UserExplicit: cast[BoundExpression](
                BoundConstructorCallExpression(
                    expression.Syntax,
                    Invariant.Required(
                        plan!!.Construction.UserType,
                        "a user explicit projection has a target type",
                        expression: "plan.Construction.UserType"
                    ),
                    constructorArguments.ToImmutable(),
                    plan!!.Construction.UserConstructor
                )
            )
            case StructuralProjectionConstructionKind.ClrConstructor: cast[BoundExpression](
                BoundClrConstructorCallExpression(
                    expression.Syntax,
                    if MetadataTypeSymbolQueries.TryGetReflectionType(
                        targetType,
                        binderCtx.References,
                        out var resolvedTargetClr,
                        allowSymbolicErasure: true
                    ) {
                        resolvedTargetClr
                    } else {
                        Invariant.Required(
                            plan!!.Construction.ClrConstructor?.DeclaringType,
                            "a CLR projection has a CLR target type",
                            expression: "plan.Construction.ClrConstructor?.DeclaringType"
                        )
                    },
                    Invariant.Required(
                        plan!!.Construction.ClrConstructor,
                        "a CLR constructor projection has a constructor",
                        expression: "plan.Construction.ClrConstructor"
                    ),
                    constructorArguments.ToImmutable(),
                    targetType
                )
            )
            case StructuralProjectionConstructionKind.ClrDefaultValue: cast[BoundExpression](
                BoundDefaultExpression(expression.Syntax, targetType)
            )
            default: throw InvalidOperationException("Unsupported structural projection construction.")
        }
        if construction is BoundDefaultExpression zero &&
            MetadataTypeSymbolQueries.TryGetReflectionType(
                targetType,
                binderCtx.References,
                out var projectedClrType,
                allowSymbolicErasure: true
            ) {
            zero.RequiredMemberConstructionType = projectedClrType
        }
        RequiredMembersMetadata.RecordProjectionAssignments(construction, initializerSlots)
        if plan!!.InitializerSlots.IsDefaultOrEmpty {
            return BoundBlockExpression(expression.Syntax, statements.ToImmutable(), construction)
        }
        let targetTemp = LocalVariableSymbol(
            "<projectionTarget${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
            isReadOnly: false,
            targetType
        )
        statements.Add(BoundVariableDeclaration(expression.Syntax, targetTemp, construction))
        for slot in initializerSlots {
            let receiver = BoundVariableExpression(expression.Syntax, targetTemp)
            let value = BindStructuralProjectionSlot(
                diagnosticLocation,
                expression.Syntax,
                sourceTemp,
                slot,
                explicitReads
            )
            var assignment BoundExpression
            if slot.TargetField is {} targetField {
                assignment = BoundFieldAssignmentExpression(
                    expression.Syntax,
                    targetTemp,
                    Invariant.Required(
                        slot.TargetDeclaringType,
                        "a user field projection has a declaring type",
                        expression: "slot.TargetDeclaringType"
                    ),
                    targetField,
                    value
                )
            } else if slot.TargetProperty is {} targetProperty {
                assignment = BoundPropertyAssignmentExpression(
                    expression.Syntax,
                    receiver,
                    Invariant.Required(
                        slot.TargetDeclaringType,
                        "a user property projection has a declaring type",
                        expression: "slot.TargetDeclaringType"
                    ),
                    targetProperty,
                    value
                )
            } else {
                assignment = BoundClrPropertyAssignmentExpression(
                    expression.Syntax,
                    receiver,
                    Invariant.Required(
                        slot.TargetClrMember,
                        "a CLR projection has a target member",
                        expression: "slot.TargetClrMember"
                    ),
                    value,
                    slot.TargetType,
                    staticContainerType: nil
                )
            }
            statements.Add(BoundExpressionStatement(expression.Syntax, assignment))
        }
        return BoundBlockExpression(
            expression.Syntax,
            statements.ToImmutable(),
            BoundVariableExpression(expression.Syntax, targetTemp)
        )
    }

    private func CreateFailedStructuralProjectionError(
        expression BoundExpression,
        explicitValues IReadOnlyDictionary[string, BoundExpression]?,
        explicitOrder ImmutableArray[string]
    ) BoundErrorExpression {
        let error = BoundErrorExpression.WithFailedOperands(expression)
        if explicitValues != nil && !explicitOrder.IsDefaultOrEmpty {
            for name in explicitOrder {
                if explicitValues.TryGetValue(name, out var value) {
                    error.KeepOperands(value)
                }
            }
        }
        return error
    }

    private func BindStructuralProjectionSlot(
        diagnosticLocation TextLocation,
        syntax SyntaxNode?,
        sourceTemp VariableSymbol,
        slot StructuralProjectionSlot,
        explicitReads IReadOnlyDictionary[string, BoundExpression]?
    ) BoundExpression {
        if slot.Source == nil {
            if explicitReads != nil && explicitReads.TryGetValue(slot.Name, out var explicitRead) {
                return explicitRead
            }
            if slot.UserDefaultParameter != nil {
                return OverloadResolver.CreateOptionalUserDefaultArgument(slot.UserDefaultParameter, slot.TargetType)
            }
            if slot.ClrDefaultParameter != nil {
                return CreateOptionalDefaultArgument(slot.ClrDefaultParameter)
            }
            throw InvalidOperationException("Structural projection slot '${slot.Name}' has no value.")
        }
        let source = slot.Source
        let receiver = BoundVariableExpression(syntax, sourceTemp)
        var read BoundExpression
        if source.Field != nil {
            read = BoundFieldAccessExpression(
                syntax,
                receiver,
                Invariant.Required(
                    source.DeclaringType,
                    "a user projection field has a declaring type",
                    expression: "source.DeclaringType"
                ),
                source.Field!!
            )
        } else if source.Property != nil {
            read = BoundPropertyAccessExpression(
                syntax,
                receiver,
                Invariant.Required(
                    source.DeclaringType,
                    "a user projection property has a declaring type",
                    expression: "source.DeclaringType"
                ),
                source.Property!!
            )
        } else {
            read = BoundClrPropertyAccessExpression(
                syntax,
                receiver,
                Invariant.Required(
                    source.ClrMember,
                    "a CLR projection source has a member",
                    expression: "source.ClrMember"
                ),
                source.Type
            )
        }
        return BindConversion(diagnosticLocation, read, slot.TargetType)
    }

    private func ConvertNeverBlockExpression(
        neverBlock BoundBlockExpression,
        diagnosticLocation TextLocation,
        type TypeSymbol,
        allowExplicit bool,
        callParameter ParameterSymbol?,
        trackNarrowing bool
    ) BoundExpression {
        if neverBlock.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultLocal} &&
            resultLocal.Name.StartsWith("<blockResult", StringComparison.Ordinal) {
            let needsRewrite = TypeSymbol.ContainsNeverType(resultLocal.Type) ||
                DelegateRefKindUtilities.HasNonNoneSourceParameterRefKinds(neverBlock)
            if needsRewrite &&
                RewriteCleanupBlockExpression(
                    neverBlock,
                    resultLocal,
                    (initializer BoundExpression) -> BindConversion(
                        diagnosticLocation,
                        DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(initializer, this),
                        type,
                        allowExplicit,
                        callParameter,
                        trackNarrowing
                    ),
                    type
                ) is {} rewrittenBlock {
                return rewrittenBlock
            }
        }
        return BoundBlockExpression(
            neverBlock.Syntax,
            neverBlock.Statements,
            BindConversion(
                diagnosticLocation,
                DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(neverBlock.Expression, this),
                type,
                allowExplicit,
                callParameter,
                trackNarrowing
            )
        )
    }

    internal func RewriteCleanupBlockExpression(
        block BoundBlockExpression,
        resultLocal LocalVariableSymbol,
        rewriteInitializer(BoundExpression) -> BoundExpression,
        targetType TypeSymbol? = nil
    ) BoundBlockExpression? {
        if block.Expression is not BoundVariableExpression resultRead {
            return nil
        }
        let rewriter = CleanupBlockResultRewriter(resultLocal, rewriteInitializer, targetType)
        let statements = ImmutableArray.CreateBuilder[BoundStatement](block.Statements.Length)
        for statement in block.Statements {
            statements.Add(rewriter.RewriteStatement(statement))
        }
        if rewriter.ReplacedLocal is {} replacedLocal {
            return BoundBlockExpression(
                block.Syntax,
                statements.MoveToImmutable(),
                BoundVariableExpression(resultRead.Syntax, replacedLocal)
            )
        }
        return nil
    }

    private class CleanupBlockResultRewriter : BoundTreeRewriter {
        private let targetLocal LocalVariableSymbol
        private let convertInitializer(BoundExpression) -> BoundExpression
        private let targetType TypeSymbol?

        init(
            targetLocal LocalVariableSymbol,
            convertInitializer(BoundExpression) -> BoundExpression,
            targetType TypeSymbol? = nil
        ) {
            this.targetLocal = targetLocal
            this.convertInitializer = convertInitializer
            this.targetType = targetType
        }

        prop ReplacedLocal LocalVariableSymbol? {
            get;
            private set;
        }

        protected override func RewriteVariableDeclaration(node BoundVariableDeclaration) BoundStatement {
            let rewritten = cast[BoundVariableDeclaration](base.RewriteVariableDeclaration(node))
            if object.ReferenceEquals(rewritten.Variable, this.targetLocal) && rewritten.Initializer is {} initializer {
                let convertedInitializer = this.convertInitializer(initializer)
                if object.ReferenceEquals(convertedInitializer, initializer) &&
                    (this.targetType == nil || object.ReferenceEquals(this.targetLocal.Type, this.targetType)) {
                    return rewritten
                }
                let updatedType = if convertedInitializer.Type == TypeSymbol.Never && this.targetType != nil {
                    this.targetType
                } else {
                    convertedInitializer.Type
                }
                let replaced = LocalVariableSymbol(
                    this.targetLocal.Name,
                    this.targetLocal.IsReadOnly,
                    updatedType,
                    this.targetLocal.DeclaringSyntax
                ){CallableParameterNameTree = StatementBinder.BuildCallableParameterNameTree(convertedInitializer)}
                this.ReplacedLocal = replaced
                return BoundVariableDeclaration(
                    rewritten.Syntax,
                    replaced,
                    convertedInitializer,
                    rewritten.ConstantValue
                )
            }
            return rewritten
        }
    }

    shared {
        /// Marks a conversion that the source states.
        /// @param expression The result of an explicit conversion.
        /// @returns The same expression.
        internal func MarkAuthored(expression BoundExpression) BoundExpression {
            if expression is BoundConversionExpression conversion {
                conversion.IsAuthored = true
            }
            return expression
        }

        /// Gives the type that a value without a target is stored as: only the compiler knows the type of `nil`,
        /// and of a function that never returns. O(n) time in the size of the type.
        /// @param type The type of the value.
        /// @returns The type with `object?` for `nil`, and `void` for the result of such a function.
        internal func UntargetedType(type TypeSymbol) TypeSymbol ->
        TypeSymbol.MaterializeNeverFunctionReturns(TupleTypeSymbol.ResolveNilElements(type))

        internal func IsClrMethodGroupSlotConversionSafe(source TypeSymbol, target TypeSymbol) bool -> !(
            source.ReferenceNullability == ReferenceNullabilityKind.Nullable &&
                target.ReferenceNullability == ReferenceNullabilityKind.NotNull
        ) &&
            Conversion.Classify(source, target).IsImplicit

        internal func IsClrMethodGroupInputSlotCompatible(
            closedCandidate MethodInfo,
            argIndex int32,
            candidateSymbolicArgs ImmutableArray[TypeSymbol?],
            declaringOwnerType TypeSymbol?,
            closesExtensionReceiver bool,
            extensionReceiverType TypeSymbol?,
            targetParameterTypes ImmutableArray[TypeSymbol],
            targetParameterRefKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind]),
            deferUnresolvedInferenceTypes bool = false
        ) bool {
            var substitutedParam TypeSymbol
            var parameterInfo ParameterInfo
            if closedCandidate.IsGenericMethod {
                let openMethodForSig = if closedCandidate.IsGenericMethodDefinition {
                    closedCandidate
                } else {
                    closedCandidate.GetGenericMethodDefinition()
                }
                let openParametersForSig = ImportedFunctionSymbol.GetLogicalParameters(openMethodForSig, out _)
                if argIndex < 0 || argIndex >= openParametersForSig.Length {
                    return false
                }
                parameterInfo = openParametersForSig[argIndex]
                let closedMethodArgsForSig = closedCandidate.GetGenericArguments()
                let effectiveMethodArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](
                    closedMethodArgsForSig.Length
                )
                for var j = 0; j < closedMethodArgsForSig.Length; j++ {
                    let symArg TypeSymbol? = if !candidateSymbolicArgs.IsDefaultOrEmpty &&
                        j < candidateSymbolicArgs.Length &&
                        candidateSymbolicArgs[j] != nil {
                        candidateSymbolicArgs[j]
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(
                            closedMethodArgsForSig[j],
                            NullabilityFreeReason.TypeStructure
                        )
                    }
                    effectiveMethodArgsBuilder.Add(symArg)
                }
                let effectiveMethodArgsForSig = effectiveMethodArgsBuilder.MoveToImmutable()
                substitutedParam = if declaringOwnerType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(
                        declaringOwnerType,
                        closedCandidate,
                        argIndex,
                        effectiveMethodArgsForSig
                    )
                } else {
                    MemberLookup.GetClrOpenParameterTypeSymbol(
                        parameterInfo,
                        openMethodForSig.DeclaringType,
                        ImmutableArray[TypeSymbol].Empty,
                        openMethodForSig,
                        effectiveMethodArgsForSig
                    )
                }
            } else {
                let closedParametersForSig = ImportedFunctionSymbol.GetLogicalParameters(closedCandidate, out _)
                if argIndex < 0 || argIndex >= closedParametersForSig.Length {
                    return false
                }
                parameterInfo = closedParametersForSig[argIndex]
                substitutedParam = if declaringOwnerType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(declaringOwnerType, closedCandidate, argIndex)
                } else {
                    ClrNullability.GetParameterTypeSymbol(parameterInfo)
                }
            }
            if !parameterInfo.ParameterType.IsByRef && ClrNullability.HasAllowNull(parameterInfo) {
                substitutedParam = NullabilityImportRule.ApplyAllowNullInput(substitutedParam)
            }
            if closesExtensionReceiver && argIndex == 0 {
                if extensionReceiverType != nil {
                    let effectiveReceiverType = if extensionReceiverType.TryGetStatedNullableUnderlying(
                        out var nullableReceiverUnderlying
                    ) &&
                        !NullableLifting.IsValueTypeNullable(extensionReceiverType) {
                        nullableReceiverUnderlying
                    } else {
                        extensionReceiverType
                    }
                    let recvConversion = Conversion.Classify(effectiveReceiverType, substitutedParam)
                    return recvConversion.IsImplicit && !recvConversion.RequiresPlatformNilCheck
                }
                return true
            }
            let openParamOffset = if closesExtensionReceiver { 1 } else { 0 }
            let delegateIndex = argIndex - openParamOffset
            if targetParameterTypes.IsDefault || delegateIndex < 0 || delegateIndex >= targetParameterTypes.Length {
                return true
            }
            let delegateParam = targetParameterTypes[delegateIndex]
            if delegateParam == TypeSymbol.Error ||
                (deferUnresolvedInferenceTypes && TypeSymbol.ContainsUnresolvedClrGenericParameter(delegateParam)) {
                return true
            }
            if !targetParameterRefKinds.IsDefault &&
                delegateIndex < targetParameterRefKinds.Length &&
                targetParameterRefKinds[delegateIndex] != RefKind.None {
                let delegatePointee = if delegateParam is ByRefTypeSymbol br { br.PointeeType } else { delegateParam }
                let methodPointee = if substitutedParam is ByRefTypeSymbol mbr {
                    mbr.PointeeType
                } else {
                    substitutedParam
                }
                return Binder.SameConstraintType(delegatePointee, methodPointee)
            }
            return IsClrMethodGroupSlotConversionSafe(delegateParam, substitutedParam)
        }

        /// Gets a value indicating whether a conversion of a narrowed read to [`target`](paramref) needs the
        /// narrowing, so a backward `goto` that removes it is checked. Issue #5603: an eager conversion, the
        /// conversion of a `return` value to an inferred lambda result and the natural result of a speculative lambda
        /// (issue #5569) use this one decision. A nullability narrowing reads the declared value, which a nullable or
        /// platform target takes. A type test or an optional value narrowing casts or unwraps the value. The declared
        /// read (cref:TryRecoverDeclaredMemberRead) replaces it when the declared type converts to the target with no
        /// change of representation, or, for an optional value, when the target takes nil.
        /// @param declaredType The declared type of the read.
        /// @param narrowedType The narrowed type of the read.
        /// @param target The conversion target.
        /// @returns `true` when the conversion needs the narrowed source.
        func ConversionNeedsNarrowedSource(declaredType TypeSymbol, narrowedType TypeSymbol, target TypeSymbol?) bool {
            if target == nil {
                return true
            }
            if !BinderContext.NarrowedReadChangesRuntimeType(declaredType, narrowedType) {
                return !target.IsStatedNullable && target.ReferenceNullability != ReferenceNullabilityKind.Platform
            }
            // An optional value whose read unwraps it: the stored value converts to a target that takes nil.
            if declaredType.IsValueTypeNullable {
                return !target.IsStatedNullable || !Conversion.Classify(declaredType, target).IsImplicit
            }
            return !Conversion.IsRepresentationPreservingImplicit(declaredType, target)
        }

        /// Issue #5603 / #5631: replaces a narrowed read that casts or unwraps with its declared read, when the
        /// conversion to [`target`](paramref) does not need the narrowing (cref:ConversionNeedsNarrowedSource). The
        /// declared read is correct whether or not a backward `goto` removes the narrowing.
        /// @param expression The narrowed read.
        /// @param path The access path of the read.
        /// @param narrowedType The narrowed type of the read.
        /// @param target The conversion target.
        /// @param declaredRead The declared read, when the result is `true`.
        /// @returns `true` when the declared read replaces the narrowed read.
        func TryRecoverDeclaredMemberRead(
            expression BoundExpression,
            path AccessPath,
            narrowedType TypeSymbol,
            target TypeSymbol?,
            @NotNullWhen(true) out declaredRead BoundExpression?
        ) bool {
            let declaredType = if expression is BoundClrPropertyAccessExpression clrExpr {
                clrExpr.EffectiveDeclaredType
            } else {
                MemberLookup.GetDeclaredAccessPathType(path, narrowedType)
            }
            if !BinderContext.NarrowedReadChangesRuntimeType(declaredType, narrowedType) ||
                ConversionNeedsNarrowedSource(declaredType, narrowedType, target) {
                declaredRead = nil
                return false
            }
            declaredRead = switch expression {
                case unwrap is BoundUnaryExpression when unwrap.IsNarrowingUnwrap: unwrap.Operand
                case variable is BoundVariableExpression when variable.NarrowedType != nil: cast[BoundExpression](
                    BoundVariableExpression(variable.Syntax, variable.Variable)
                )
                case field is BoundFieldAccessExpression: cast[BoundExpression](
                    BoundFieldAccessExpression(
                        field.Syntax,
                        field.Receiver,
                        field.StructType,
                        field.Field,
                        field.SubstitutedType,
                        narrowedType: nil
                    )
                )
                case property is BoundPropertyAccessExpression: cast[BoundExpression](
                    BoundPropertyAccessExpression(
                        property.Syntax,
                        property.Receiver,
                        property.StructType,
                        property.Property,
                        property.SubstitutedType,
                        narrowedType: nil,
                        property.InterfaceType
                    )
                )
                case property is BoundClrPropertyAccessExpression: cast[BoundExpression](
                    BoundClrPropertyAccessExpression(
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
                )
                default: nil
            }
            return declaredRead != nil
        }

        // Issue #4400: name prefix of the readonly temp an implicit-`in` rvalue is
        // spilled into (see CreateImplicitInReference / IsImplicitInTemp).
        private const ImplicitInTempPrefix string = "<inArgument"

        internal func CreateImplicitInTemporary(
            value BoundExpression,
            parameterType TypeSymbol,
            tempName string
        ) BoundAddressOfExpression {
            // The slot determines the temporary's type after implicit reference conversions.
            let tempType = if parameterType != TypeSymbol.Error { parameterType } else { value.Type }
            let temp = LocalVariableSymbol(tempName, isReadOnly: true, type: tempType)
            let spill = BoundBlockExpression(
                value.Syntax,
                ImmutableArray.Create[BoundStatement](BoundVariableDeclaration(value.Syntax, temp, value)),
                BoundVariableExpression(value.Syntax, temp)
            )
            return BoundAddressOfExpression(value.Syntax, spill, unmanaged: false, isReadOnly: true)
        }

        // ----- Pure static helpers (no instance state) -----
        /// Issue #327/#321: appends synthesized default-value arguments for any
        /// trailing optional parameters the call site omitted.
        /// [`parameters`](paramref) is the full parameter list of the
        /// resolved CLR method/constructor; [`suppliedArguments`](paramref)
        /// are the arguments already bound for the leading parameters (for
        /// instance/extension calls this includes the receiver mapped onto the
        /// first parameter). When no parameters are omitted, the supplied array
        /// is returned unchanged.
        /// @param suppliedArguments Bound arguments mapped to the leading
        /// parameters.
        /// @param parameters The resolved method's full parameter list.
        /// @param method The resolved method, when available.
        /// @param receiverType The symbolic receiver type.
        /// @param symbolicMethodTypeArgs The real method type arguments.
        /// @param parameterTypeOverrides Constructor parameter types recovered from symbolic type arguments.
        /// @returns The argument array padded to the parameter count with
        /// defaults.
        func AppendOmittedOptionalArguments(
            suppliedArguments ImmutableArray[BoundExpression],
            parameters []ParameterInfo,
            method MethodInfo? = nil,
            receiverType TypeSymbol? = nil,
            symbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
            parameterTypeOverrides IReadOnlyDictionary[int32, TypeSymbol]? = nil,
            callerInfo CallerInfoContext = default(CallerInfoContext)
        ) ImmutableArray[BoundExpression] {
            if suppliedArguments.Length >= parameters.Length {
                return suppliedArguments
            }
            let builder = ImmutableArray.CreateBuilder[BoundExpression](parameters.Length)
            builder.AddRange(suppliedArguments)
            for var i = suppliedArguments.Length; i < parameters.Length; i++ {
                var parameterType TypeSymbol? = nil
                parameterTypeOverrides?.TryGetValue(i, out parameterType)
                builder.Add(
                    CreateOptionalDefaultArgument(
                        parameters[i],
                        method,
                        receiverType,
                        symbolicMethodTypeArgs,
                        parameterType,
                        callerInfo
                    )
                )
            }
            return builder.MoveToImmutable()
        }

        /// Issue #327/#321: builds the bound expression for an omitted optional
        /// parameter. An explicit constant default (e.g. `int x = 5`)
        /// becomes the corresponding literal; `= default`/`= null` and
        /// constant-less `[Optional]` parameters (e.g.
        /// `CancellationToken cancellationToken = default`) become the zero
        /// value of the parameter type.
        /// @param parameter The omitted optional parameter.
        /// @param method The resolved method, when available.
        /// @param receiverType The symbolic receiver type.
        /// @param symbolicMethodTypeArgs The real method type arguments.
        /// @param parameterType The recovered parameter value type, when available.
        /// @param callerInfo Call-site context for `[Caller*]` attribute substitution.
        /// @returns The bound default-value argument.
        func CreateOptionalDefaultArgument(
            parameter ParameterInfo,
            method MethodInfo? = nil,
            receiverType TypeSymbol? = nil,
            symbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
            parameterType TypeSymbol? = nil,
            callerInfo CallerInfoContext = default(CallerInfoContext)
        ) BoundExpression {
            let typeSymbol = parameterType ??
                (
                    if IsImplicitInClrParameter(parameter) {
                        GetImplicitInClrPointeeType(
                            parameter,
                            parameter.Position,
                            method,
                            receiverType,
                            symbolicMethodTypeArgs
                        )
                    } else {
                        ClrNullability.GetParameterTypeSymbol(parameter)
                    }
                )
            let value = CreateOptionalDefaultValueArgument(parameter, typeSymbol, callerInfo)
            return if IsImplicitInClrParameter(parameter) {
                CreateImplicitInTemporary(value, typeSymbol, "${ImplicitInTempPrefix}Default${parameter.Position}>")
            } else {
                value
            }
        }

        private func CreateOptionalDefaultValueArgument(
            parameter ParameterInfo,
            typeSymbol TypeSymbol,
            callerInfo CallerInfoContext
        ) BoundExpression {
            if !parameter.IsOptional && ClrOverloadResolution.IsParamsArrayParameter(parameter) {
                let elem = VariadicCarriers.GetElementType(typeSymbol)
                if elem != TypeSymbol.Error {
                    return BoundArrayCreationExpression(
                        nil,
                        typeSymbol as SliceTypeSymbol ?? SliceTypeSymbol.Get(elem),
                        ImmutableArray[BoundExpression].Empty
                    )
                }
            }
            if (parameter.IsOptional || parameter.HasDefaultValue) &&
                callerInfo.HasCallSite &&
                CallerInfo.TryCreateArgument(
                    CallerInfo.FromClrParameter(parameter),
                    parameter.Name,
                    typeSymbol,
                    callerInfo
                ) is {} callerInfoArgument {
                return callerInfoArgument
            }
            let valueTypeSymbol = GetOptionalDefaultValueType(typeSymbol)
            let parameterValueType = if parameter.ParameterType.IsByRef {
                parameter.ParameterType.GetElementType()!!
            } else {
                parameter.ParameterType
            }
            let valueClrType = NullableLifting.GetValueTypeNullableUnderlyingClr(parameterValueType) ??
                parameterValueType
            if TryGetDateTimeParameterDefault(parameter, valueClrType, out var dateTime) {
                let constructor ConstructorInfo? = valueClrType
                    .GetConstructors()
                    .FirstOrDefault(
                        (candidate ConstructorInfo) -> candidate.GetParameters() is [
                            {ParameterType: {FullName: "System.Int64"}}
                        ]
                    )
                if constructor != nil {
                    return LiftOptionalDefaultValue(
                        BoundClrConstructorCallExpression(
                            nil,
                            valueClrType,
                            constructor,
                            ImmutableArray.Create[BoundExpression](BoundLiteralExpression(nil, dateTime.Ticks)),
                            valueTypeSymbol
                        ),
                        typeSymbol
                    )
                }
            }
            if TryGetConstantParameterDefault(parameter, out var constant) {
                let literal = BoundLiteralExpression(nil, constant)
                // Metadata constants retain their value type; object slots therefore require boxing.
                return LiftOptionalDefaultValue(
                    if literal.Type != valueTypeSymbol {
                        cast[BoundExpression](BoundConversionExpression(nil, valueTypeSymbol, literal))
                    } else {
                        cast[BoundExpression](literal)
                    },
                    typeSymbol
                )
            }
            if IsMissingParameterDefault(parameter) {
                let missingType = parameter.ParameterType.Assembly.GetType("System.Reflection.Missing")
                let valueField FieldInfo? = missingType?.GetField("Value", BindingFlags.Public | BindingFlags.Static)
                if valueField != nil {
                    return BoundClrPropertyAccessExpression(nil, nil, valueField, typeSymbol)
                }
            }
            return BoundDefaultExpression(nil, typeSymbol)
        }

        /// Issue #5589: builds the omitted argument for a constant default that a G#
        /// parameter records. The constant has the CLR form of the parameter's value type.
        /// @param value The recorded constant, or `null` for a `nil` or `default(T)` default.
        /// @param parameterType The parameter type at the call site.
        /// @returns The bound default-value argument.
        internal func CreateConstantDefaultArgument(value object?, parameterType TypeSymbol) BoundExpression {
            if value == nil {
                return BoundDefaultExpression(nil, parameterType)
            }
            let valueType = GetOptionalDefaultValueType(parameterType)
            if valueType.StripToBareShape() == TypeSymbol.Object ||
                valueType == TypeSymbol.NInt ||
                valueType == TypeSymbol.NUInt {
                let literal = BoundLiteralExpression(nil, value)
                if literal.Type != valueType {
                    return LiftOptionalDefaultValue(BoundConversionExpression(nil, valueType, literal), parameterType)
                }
            }
            return LiftOptionalDefaultValue(BoundLiteralExpression(nil, value, valueType), parameterType)
        }

        // Issue #5589: a non-null default of a value-type `T?` parameter is a `T` value.
        // The constant tables keep the `T` form, as C# does.
        private func GetOptionalDefaultValueType(
            parameterType TypeSymbol
        ) TypeSymbol -> if parameterType.TryGetValueNullableUnderlying(out var underlying) {
            underlying
        } else {
            parameterType
        }

        // Issue #5589: every omitted value-type `T?` argument goes through the `T -> T?`
        // conversion. A bare `T` in a `Nullable<T>` slot is invalid IL.
        private func LiftOptionalDefaultValue(
            value BoundExpression,
            parameterType TypeSymbol
        ) BoundExpression -> if object.ReferenceEquals(GetOptionalDefaultValueType(parameterType), parameterType) {
            value
        } else {
            BoundConversionExpression(nil, parameterType, value)
        }

        /// ADR-0056 §1: when a CLR member returns a (cref:ByRefTypeSymbol)
        /// (e.g. `ref T` from a span indexer or a ref-returning property /
        /// method), automatically dereference at the use site so that downstream
        /// code observes the pointee type. Returns the expression unchanged
        /// otherwise.
        /// @param expression The bound member-access / call / index
        /// expression.
        /// @returns The (possibly dereferenced) bound expression.
        func AutoDereferenceRefReturn(expression BoundExpression) BoundExpression {
            return if expression.Type is ByRefTypeSymbol {
                cast[BoundExpression](BoundDereferenceExpression(nil, expression))
            } else {
                expression
            }
        }

        private func GetOpenTupleElementClrType(openType Type?, index int32) Type? {
            if openType == nil || index < 0 {
                return nil
            }
            var current Type = openType
            if current.IsGenericType &&
                string.Equals(
                    current.GetGenericTypeDefinition().FullName,
                    "System.Nullable`1",
                    StringComparison.Ordinal
                ) {
                let nullableArgs = current.GetGenericArguments()
                if nullableArgs.Length == 1 {
                    current = nullableArgs[0]
                }
            }
            var remaining = index
            while current.IsGenericType {
                let defName = current.GetGenericTypeDefinition().FullName
                if defName == nil || !defName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) {
                    return nil
                }
                let args = current.GetGenericArguments()
                if remaining < 7 {
                    return if remaining < args.Length { args[remaining] } else { default(Type?) }
                }
                if args.Length < 8 {
                    return nil
                }
                current = args[7]
                remaining -= 7
            }
            return nil
        }

        func HasReferenceNullabilityReturnMismatch(
            sourceReturn TypeSymbol,
            targetReturn TypeSymbol,
            openReturnClrType Type? = nil
        ) bool {
            if openReturnClrType != nil &&
                openReturnClrType.IsGenericParameter &&
                openReturnClrType.DeclaringMethod != nil {
                return false
            }
            let unwrappedSourceTuple = if sourceReturn is TupleTypeSymbol directSourceTuple {
                directSourceTuple
            } else if sourceReturn.TryGetStatedNullableUnderlying(out var sourceReturnUnderlying) &&
                sourceReturnUnderlying is TupleTypeSymbol nullableSourceTuple {
                nullableSourceTuple
            } else {
                default(TupleTypeSymbol?)
            }
            let unwrappedTargetTuple = if targetReturn is TupleTypeSymbol directTargetTuple {
                directTargetTuple
            } else if targetReturn.TryGetStatedNullableUnderlying(out var targetReturnUnderlying) &&
                targetReturnUnderlying is TupleTypeSymbol nullableTargetTuple {
                nullableTargetTuple
            } else {
                default(TupleTypeSymbol?)
            }
            if unwrappedSourceTuple != nil &&
                unwrappedTargetTuple != nil &&
                unwrappedSourceTuple.Arity == unwrappedTargetTuple.Arity {
                for var i = 0; i < unwrappedSourceTuple.Arity; i++ {
                    if HasReferenceNullabilityReturnMismatch(
                        unwrappedSourceTuple.ElementTypes[i],
                        unwrappedTargetTuple.ElementTypes[i],
                        GetOpenTupleElementClrType(openReturnClrType, i)
                    ) {
                        return true
                    }
                }
                return false
            }
            if sourceReturn == TypeSymbol.Void ||
                sourceReturn == TypeSymbol.Error ||
                targetReturn == TypeSymbol.Void ||
                targetReturn == TypeSymbol.Error ||
                ConversionMetadataHelpers.ContainsOpenGenericParameters(targetReturn) ||
                object.ReferenceEquals(sourceReturn, targetReturn) ||
                sourceReturn.IsValueTypeNullable ||
                targetReturn.IsValueTypeNullable ||
                targetReturn.IsStatedNullable ||
                targetReturn.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return false
            }
            if Conversion.Classify(sourceReturn, targetReturn).IsImplicit ||
                HasUserDefinedImplicitConversionForTypes(sourceReturn, targetReturn) {
                return false
            }
            if sourceReturn == TypeSymbol.Null {
                return Conversion.Classify(TypeSymbol.Null, NullableTypeSymbol.Get(targetReturn)).IsImplicit
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceReturn, targetReturn) {
                return true
            }
            if sourceReturn.TryGetStatedNullableUnderlying(out var sourceNullableUnderlying) {
                return Conversion.Classify(sourceNullableUnderlying, targetReturn).IsImplicit
            }
            return false
        }

        /// Issue #4321: whether only inner container nullability rejects a CLR argument.
        /// No built-in conversion exists, and no G# source implicit operator converts to
        /// the nullability-aware parameter type. Overload ranking and argument lowering share it.
        ///
        /// Only source operators count, plain or lifted. Their result is checked against the
        /// full target. A CLR operator is matched on erased types, so it does not prove the
        /// result nullability and does not lift the rejection (#6311 tracks that resolver).
        /// A caller that accepts the argument must apply the selected operator through
        /// (cref:TryApplyContainerWaivingOperator).
        /// @param sourceType The argument type.
        /// @param targetType The nullability-aware parameter type.
        /// @param classifiedConversion The built-in conversion, when the caller has it.
        /// @returns `true` when the argument is rejected for its inner nullability.
        func IsContainerNullabilityRejection(
            sourceType TypeSymbol,
            targetType TypeSymbol,
            classifiedConversion Conversion? = nil
        ) bool -> IsBuiltInContainerNullabilityRejection(sourceType, targetType, classifiedConversion) &&
            !TrySelectContainerWaivingOperator(sourceType, targetType, out _, out _, out _)

        /// Issue #6311: checks whether [`sourceType`](paramref) has a user-defined
        /// implicit operator that fails only the nullability-aware target contract.
        /// @param sourceType The argument type.
        /// @param targetType The nullability-aware parameter type.
        /// @param classifiedConversion The built-in conversion, when the caller has it.
        /// @returns `true` when an implicit operator exists on the bare shape but fails nullability.
        func IsUserDefinedImplicitConversionNullabilityRejection(
            sourceType TypeSymbol,
            targetType TypeSymbol,
            classifiedConversion Conversion? = nil
        ) bool {
            if sourceType == TypeSymbol.Error ||
                targetType == TypeSymbol.Error ||
                (classifiedConversion ?? Conversion.Classify(sourceType, targetType)).Exists ||
                HasUserDefinedImplicitConversionForTypes(sourceType, targetType) {
                return false
            }
            if HasRejectedUserDefinedSymbolImplicitConversion(sourceType, targetType) {
                return true
            }
            if sourceType.TryGetValueNullableUnderlying(out var liftedSourceUnderlying) &&
                targetType.TryGetStatedNullableUnderlying(out var liftedTargetUnderlying) &&
                HasRejectedUserDefinedSymbolImplicitConversion(liftedSourceUnderlying, liftedTargetUnderlying) {
                return true
            }
            if TryResolveSymbolicImportedConversion(
                sourceType,
                targetType,
                out var symbolicMethod,
                allowExplicit: false
            ) &&
                !BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                    sourceType,
                    targetType,
                    symbolicMethod
                ) {
                return true
            }
            if ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                sourceType,
                targetType,
                allowExplicit: false,
                out var metaConvRejection
            ) {
                return metaConvRejection.FailsNullabilityContract
            }
            return MetadataTypeSymbolQueries.HasLegacyClrType(sourceType) &&
                MetadataTypeSymbolQueries.HasLegacyClrType(targetType) &&
                ClrOperatorResolution.TryResolveConversionForTypes(
                    sourceType,
                    targetType,
                    allowExplicit: false,
                    out var clrMethod,
                    out _
                ) &&
                !BoundClrConversionCallExpression.CanApplyImplicitClrConversion(sourceType, targetType, clrMethod)
        }

        private func HasRejectedUserDefinedSymbolImplicitConversion(sourceType TypeSymbol, targetType TypeSymbol) bool {
            var foundNullabilityRejection = false
            let InspectOwner = func(owner StructSymbol?) bool {
                if owner == nil || owner.StaticMethods.IsDefaultOrEmpty {
                    return false
                }
                for candidate in owner.StaticMethods {
                    if !string.Equals(candidate.Name, "op_Implicit", StringComparison.Ordinal) ||
                        candidate.Parameters.Length != 1 {
                        continue
                    }
                    let parameterType = GetUserConversionEffectiveInputType(
                        candidate.Parameters[0],
                        owner.SubstituteMemberType(candidate.Parameters[0].Type)!!
                    )
                    let resultType = owner.SubstituteMemberType(candidate.Type)
                    let sourceConversion = Conversion.ClassifyNonStructural(sourceType, parameterType)
                    if !sourceConversion.Exists || !sourceConversion.IsImplicit {
                        continue
                    }
                    let targetConversion = Conversion.ClassifyNonStructural(resultType!!, targetType)
                    if targetConversion.Exists && targetConversion.IsImplicit {
                        // A valid candidate exists (only ambiguity could have blocked selection).
                        return true
                    }
                    if targetConversion.IsInvariantArgumentMismatch ||
                        (
                            Conversion.TryRelatePlatformContainer(
                                resultType!!,
                                targetType,
                                out var platformImplicit,
                                out _
                            ) &&
                                !platformImplicit
                        ) ||
                        (
                            targetConversion.IsExplicit &&
                                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(resultType!!, targetType) &&
                                !resultType!!.IsValueTypeNullable
                        ) {
                        foundNullabilityRejection = true
                    }
                }
                return false
            }
            if InspectOwner(GetUserConversionOwner(sourceType)) || InspectOwner(GetUserConversionOwner(targetType)) {
                return false
            }
            return foundNullabilityRejection
        }

        // No built-in conversion exists, and only inner container nullability blocks one.
        private func IsBuiltInContainerNullabilityRejection(
            sourceType TypeSymbol,
            targetType TypeSymbol,
            classifiedConversion Conversion? = nil
        ) bool {
            if (classifiedConversion ?? Conversion.Classify(sourceType, targetType)).Exists ||
                !Conversion.TryRelatePlatformContainer(
                    sourceType,
                    targetType,
                    out var isImplicit,
                    out var rejectsImportedParameter
                ) ||
                isImplicit ||
                !rejectsImportedParameter {
                return false
            }
            return true
        }

        // The source operator, plain or lifted, whose checked result reaches the full target.
        private func TrySelectContainerWaivingOperator(
            sourceType TypeSymbol,
            targetType TypeSymbol,
            @NotNullWhen(true) out method FunctionSymbol?,
            @NotNullWhen(true) out methodOwner StructSymbol?,
            out lifted bool
        ) bool {
            lifted = false
            if sourceType.IsStatedNullable &&
                TryResolveLiftedUserDefinedSymbolConversion(
                    sourceType,
                    targetType,
                    allowExplicit: false,
                    out method,
                    out methodOwner
                ) {
                lifted = true
                return true
            }
            return TryResolveUserDefinedSymbolConversion(
                sourceType,
                targetType,
                allowExplicit: false,
                out method,
                out methodOwner
            )
        }

        /// Checks the symbolic and CLR implicit conversion operators for a type pair.
        /// @param sourceType The source type.
        /// @param targetType The target type.
        /// @returns `true` when an implicit conversion operator applies.
        func HasUserDefinedImplicitConversionForTypes(sourceType TypeSymbol, targetType TypeSymbol) bool ->
        HasUserDefinedConversionForTypes(sourceType, targetType, allowExplicit: false)

        /// Checks symbolic, lifted and imported conversion operators (excluding union conversions) through shared resolution.
        internal func HasUserDefinedOperatorForTypes(
            sourceType TypeSymbol,
            targetType TypeSymbol,
            allowExplicit bool
        ) bool {
            if sourceType.IsStatedNullable &&
                TryResolveLiftedUserDefinedSymbolConversion(sourceType, targetType, allowExplicit, out _, out _) {
                return true
            }
            if TryResolveUserDefinedSymbolConversion(sourceType, targetType, allowExplicit, out _) {
                return true
            }
            if TryResolveSymbolicImportedConversion(sourceType, targetType, out var symbolicMethod, allowExplicit) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                            sourceType,
                            targetType,
                            symbolicMethod
                        )
                ) {
                return true
            }
            if ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                sourceType,
                targetType,
                allowExplicit,
                out var metaOperatorResolution
            ) &&
                (allowExplicit || !metaOperatorResolution.FailsNullabilityContract) {
                return true
            }
            return MetadataTypeSymbolQueries.HasLegacyClrType(sourceType) &&
                MetadataTypeSymbolQueries.HasLegacyClrType(targetType) &&
                ClrOperatorResolution.TryResolveConversionForTypes(
                    sourceType,
                    targetType,
                    allowExplicit,
                    out var method,
                    out _
                ) &&
                (
                    allowExplicit ||
                        BoundClrConversionCallExpression.CanApplyImplicitClrConversion(sourceType, targetType, method)
                )
        }

        /// Checks symbolic, lifted and imported conversion operators through the binder's shared resolution.
        /// @param sourceType The source type.
        /// @param targetType The conversion target.
        /// @param allowExplicit Whether explicit operators can apply.
        /// @returns Whether a conversion operator can apply.
        func HasUserDefinedConversionForTypes(sourceType TypeSymbol, targetType TypeSymbol, allowExplicit bool) bool ->
        HasUserDefinedOperatorForTypes(sourceType, targetType, allowExplicit) ||
            UnionTypeOperations.HasImplicitUnionConversion(sourceType, targetType)

        /// ADR-0087 §3 R5 / issue #765: when a method is invoked on a constructed
        /// generic whose type arguments require symbolic projection,
        /// return the substituted symbolic parameter type for the call site so
        /// the binder does not insert a box conversion to the type-erased
        /// (cref:object) shape. Returns `null` when no
        /// substitution applies.
        /// @param method The resolved CLR method (may be null).
        /// @param paramIndex Zero-based index into the method's parameter list.
        /// @param receiverType The receiver's bound type symbol.
        /// @param symbolicMethodTypeArgs Issue #2375: the symbolic method
        /// type-argument vector (e.g. `[Conversion]` for
        /// `Builder[Book].HasOneRequired[Conversion](...)`), threaded through
        /// alongside the receiver's own `TypeArguments` so a parameter type
        /// that mentions BOTH the declaring generic type's parameter (`TEntity`)
        /// AND the method's own type parameter (`TRelated`) — e.g.
        /// `Expression<Func<TEntity,TRelated>>` — is substituted in
        /// a single pass. Without this, a method-level generic parameter whose
        /// (cref:Type.GenericParameterPosition) coincides with the
        /// receiver's own type-parameter position (both commonly `0` for a
        /// single-type-parameter type and a single-method-type-parameter method)
        /// was previously left as an unresolved open `!!0` reference (or,
        /// before the companion fix, silently and incorrectly matched against the
        /// receiver's own argument). May be default/empty when the method is
        /// non-generic or its type arguments could not be recovered.
        /// @returns The substituted target symbol or `null`.
        func TrySubstituteParameterTypeFromReceiver(
            method MethodInfo?,
            paramIndex int32,
            receiverType TypeSymbol?,
            symbolicMethodTypeArgs ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
        ) TypeSymbol? {
            // Issues #2385/#2664: the receiver type-argument gate previously only
            // matched a same-compilation user type when it was DIRECTLY a
            // StructSymbol/InterfaceSymbol/EnumSymbol/DelegateTypeSymbol (or
            // nested inside another ImportedTypeSymbol). A same-compilation
            // struct/enum WRAPPED in Nullable<T> (e.g. `List[Point?]` — the
            // receiver type argument is a NullableTypeSymbol over the struct, not
            // the struct itself) matched none of those cases, so the gate bailed
            // out (`return null`) before ever attempting the substitution. The
            // call then fell back to the erased CLR parameter type (`object`),
            // misclassifying the argument as a boxing conversion and emitting an
            // invalid `box`/`ldnull` sequence against a value-type
            // `Nullable<T>` generic parameter slot (InvalidProgramException at
            // runtime — see #2385). `TypeSymbol.RequiresSymbolicProjection`
            // is the general, already-established predicate for exactly this
            // shape (it recurses through NullableTypeSymbol/SliceTypeSymbol/
            // ArrayTypeSymbol/TupleTypeSymbol/nested ImportedTypeSymbol
            // uniformly — the same predicate reused to fix the analogous #2381
            // async-return-erasure bug), and is a structural superset of the old
            // ad hoc list, so replacing it here also generalizes to
            // same-compilation enums and array/tuple-wrapped shapes used as a
            // generic type argument, and also retains nullable-reference
            // annotations whose CLR type is otherwise identical to its underlying
            // non-null reference. Issue #3560 also retains fully CLR-backed tuple
            // arguments because their element-wise conversion semantics cannot be
            // recovered from the nominal ValueTuple reflection type alone.
            // Issue #4012: a FIXED-LENGTH array type argument is retained on the
            // receiver (#3962 keeps `[3]int32` in `List[[3]int32]`'s symbolic
            // `TypeArguments`) but satisfied NEITHER of the two tests above:
            // `[3]int32` has a real `int32[]` `ClrType`, so
            // `RequiresSymbolicProjection` says no, and it is not a tuple. So this
            // helper bailed before ever mapping the slot, `Add`'s parameter stayed
            // the `int32[]` reflection reports off the erased `List<System.Int32[]>`,
            // and `xs.Add([4]int32{…})` was accepted at a `List[[3]int32]` — the
            // declared length #3998 made part of the type was simply not in the
            // picture. `ContainsFixedLengthArray` is the #3962 predicate for
            // exactly this shape and recurses the same way, so a nested
            // `List[[][3]int32]` is covered too.
            //
            // This is NOT `ImportedTypeSymbol.HasSubstitutableTypeArgument`
            // (ImportedTypeSymbol.cs:91). #4002's hand-off predicted that widening
            // THAT property would close this row; #3998 applied the widening,
            // measured it, and it changed nothing — the ordinary imported
            // instance-call path never consults it for parameter types. The gate
            // that actually decides is this inline one.
            // Issue #4738: source classes inherit the same symbolic imported slots.
            // Project through the actual declaring owner, not the receiver's
            // argument order (an imported base may reorder or nest those arguments).
            if method == nil ||
                receiverType == nil ||
                MemberLookup.GetProjectionReceiverImportedType(receiverType) is not ImportedTypeSymbol imported ||
                imported.TypeArguments.IsDefaultOrEmpty ||
                !imported.TypeArguments.Any(
                    (argument TypeSymbol) -> TypeSymbol.RequiresSymbolicProjection(argument) ||
                        TypeSymbol.ContainsFixedLengthArray(argument) ||
                        argument is TupleTypeSymbol
                ) {
                return nil
            }
            let declaring Type? = method.DeclaringType
            if declaring == nil || !declaring.IsConstructedGenericType {
                return nil
            }
            if !MemberLookup.TryGetSymbolicDeclaringContext(
                imported,
                declaring,
                out var openDef,
                out var declaringTypeArguments
            ) ||
                openDef == nil {
                return nil
            }
            var openMethod MethodInfo? = nil
            for candidate in openDef.GetMethods(
                BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
            ) {
                if candidate.MetadataToken == method.MetadataToken && candidate.Module == method.Module {
                    openMethod = candidate
                    break
                }
            }
            if openMethod == nil {
                return nil
            }
            let openParams = openMethod.GetParameters()
            if paramIndex < 0 || paramIndex >= openParams.Length {
                return nil
            }
            var openParamType Type? = openParams[paramIndex].ParameterType
            if openParamType!!.IsByRef {
                openParamType = openParamType!!.GetElementType()
            }
            if openParamType == nil {
                return nil
            }
            // Issue #2365: the bare-slot check above only covers a parameter whose
            // OWN type IS the declaring type's generic parameter directly (`!0` of
            // `List[T].Add(!0)`). A parameter that merely MENTIONS that type
            // parameter nested inside a constructed generic — e.g.
            // `Expression<Func<TColumns,object>>` on
            // `CreateTableBuilder[TColumns].PrimaryKey` — falls through unhandled,
            // so the closed CLR shape (`Expression<Func<object,object>>`) is used
            // as the conversion target, erasing the lambda's expression-tree
            // delegate to `object` even though the earlier delegate-rebind step
            // (see `TryBuildSymbolicDelegateTargetForMethodParam`) already
            // recovered the correct symbolic literal shape. Recover the full
            // substituted shape via the same general recursive projection used by
            // the method-type-argument sibling below
            // (<see cref="TrySubstituteParameterTypeFromMethodTypeArgs"/>), which
            // already understands arrays, tuples, nullable, and arbitrarily nested
            // constructed generics (delegates, `Expression&lt;&gt;`, ...).
            //
            // Issue #2375: pass `openMethod`/`symbolicMethodTypeArgs` alongside the
            // receiver's own `openDef`/`imported.TypeArguments` so a parameter type
            // that mentions the method's OWN generic parameter (e.g. `TRelated` in
            // `Expression<Func<TEntity,TRelated>>`) is substituted in the SAME pass
            // as the receiver's `TEntity` — rather than only ever substituting one
            // or the other depending on which happens to be tried first.
            var effectiveMethodTypeArgs = symbolicMethodTypeArgs
            if effectiveMethodTypeArgs.IsDefaultOrEmpty && method.IsGenericMethod && !method.ContainsGenericParameters {
                let closedArguments = method.GetGenericArguments()
                let mappedArguments = ImmutableArray.CreateBuilder[TypeSymbol?](closedArguments.Length)
                for argument in closedArguments {
                    mappedArguments.Add(
                        TypeSymbol.FromClrTypeWithoutNullability(argument, NullabilityFreeReason.TypeStructure)
                    )
                }
                effectiveMethodTypeArgs = mappedArguments.MoveToImmutable()
            }
            let mapped TypeSymbol? = MemberLookup.GetClrOpenParameterConversionTargetTypeSymbol(
                openParams[paramIndex],
                openDef,
                declaringTypeArguments,
                openMethod,
                effectiveMethodTypeArgs
            )
            // Issue #4012: the exit filter is the entry gate's twin and needed the
            // same widening. Without it the mapped `[3]int32` — recovered
            // correctly, right here — was discarded as "nothing symbolic to keep"
            // and the caller fell back to the erased `int32[]` anyway.
            return if mapped != nil &&
                mapped != TypeSymbol.Error &&
                (
                    TypeSymbol.RequiresSymbolicProjection(mapped) ||
                        mapped is TupleTypeSymbol ||
                        TypeSymbol.ContainsFixedLengthArray(mapped) ||
                        TypeSymbol.ContainsNamedTupleElements(mapped)
                ) {
                mapped
            } else {
                default(TypeSymbol?)
            }
        }

        /// Issue #3932: resolves an IMPORTED user-defined implicit conversion
        /// operator whose declaring generic type is closed over a symbolic or open
        /// type argument — the `[]T -> System.Memory[T]` shape that
        /// (cref:ClrOperatorResolution) cannot see because an open
        /// `[]T` has no reflectible (cref:Type).
        ///
        /// The operator is looked up on the target's OPEN definition
        /// (`Memory`1::op_Implicit(!0[])`) and accepted only when BOTH its
        /// parameter and its return type, mapped through the target's symbolic type
        /// arguments, match the source and the target exactly. That two-sided match
        /// is what keeps this from firing on an unrelated operator that merely
        /// happens to be named `op_Implicit`.
        ///
        /// The returned (cref:MethodInfo) is the OPEN one, which the
        /// emitter recognises (see `MethodBodyEmitter.EmitCallResolvedConversion`)
        /// as its signal to parent the MemberRef at the symbolic TypeSpec rather
        /// than at the erased `Memory<object>`.
        /// @param source The source type symbol.
        /// @param target The conversion target type symbol.
        /// @param conversion The resolved OPEN conversion operator.
        /// @returns Whether a symbolic imported implicit conversion applies.
        func TryResolveSymbolicImportedConversion(
            source TypeSymbol?,
            target TypeSymbol?,
            @NotNullWhen(true) out conversion MethodInfo?,
            allowExplicit bool = false
        ) bool {
            conversion = nil
            if source == nil || target == nil {
                return false
            }
            let bareSource = source.StripToBareShape()
            let bareTarget = target.StripToBareShape()
            // Only the symbolic/open case is in scope: a fully CLR-backed pair
            // already resolves through ClrOperatorResolution, and re-resolving it
            // here would change which operator a concrete call site picks.
            if !NeedsSymbolicConversion(bareTarget) && !NeedsSymbolicConversion(bareSource) {
                return false
            }
            // Issue #3932: the operator declared on the TARGET's open definition
            // (`Memory`1::op_Implicit(!0[])`).
            if bareTarget is ImportedTypeSymbol{OpenDefinition: {} targetOpen} importedTarget &&
                !importedTarget.TypeArguments.IsDefaultOrEmpty &&
                TryFindSymbolicOperator(
                    targetOpen,
                    importedTarget.TypeArguments,
                    bareSource,
                    bareTarget,
                    "op_Implicit",
                    out conversion
                ) {
                return true
            }
            // Issue #4350: the operator declared on the SOURCE's open definition
            // (`Span`1::op_Implicit(Span<!0>) : ReadOnlySpan<!0>`). The erased CLR
            // branch would otherwise bind `Span<object>`'s operator inside a
            // generic body and emit unverifiable IL.
            if bareSource is ImportedTypeSymbol{OpenDefinition: {} sourceOpen} importedSource &&
                !importedSource.TypeArguments.IsDefaultOrEmpty &&
                TryFindSymbolicOperator(
                    sourceOpen,
                    importedSource.TypeArguments,
                    bareSource,
                    bareTarget,
                    "op_Implicit",
                    out conversion
                ) {
                return true
            }
            if !allowExplicit {
                return false
            }
            if bareTarget is ImportedTypeSymbol{OpenDefinition: {} explicitTargetOpen} explicitImportedTarget &&
                !explicitImportedTarget.TypeArguments.IsDefaultOrEmpty &&
                TryFindSymbolicOperator(
                    explicitTargetOpen,
                    explicitImportedTarget.TypeArguments,
                    bareSource,
                    bareTarget,
                    "op_Explicit",
                    out conversion
                ) {
                return true
            }
            return bareSource is ImportedTypeSymbol{OpenDefinition: {} explicitSourceOpen} explicitImportedSource &&
                !explicitImportedSource.TypeArguments.IsDefaultOrEmpty &&
                TryFindSymbolicOperator(
                    explicitSourceOpen,
                    explicitImportedSource.TypeArguments,
                    bareSource,
                    bareTarget,
                    "op_Explicit",
                    out conversion
                )
        }

        /// Issue #3932: the `newobj` analogue of
        /// (cref:TrySubstituteParameterTypeFromReceiver) and
        /// (cref:TryRecoverReceiverTypeParameterSlot). A constructor has no
        /// receiver, so neither of those helpers can fire and a CLR ctor parameter
        /// declared as the declaring generic's own slot (`ValueTask<T>(!0)`)
        /// stayed at the type-erased closed shape — `object` — for the whole
        /// argument-conversion pass. The argument was then classified as a boxing
        /// conversion, so gsc emitted `box !!T` in front of a `newobj`
        /// whose parent TypeSpec is the correctly symbolic `ValueTask`1<!!T>`
        /// — invalid IL that ILVerify reports as
        /// `[found ref 'T'][expected value 'T']`. The equivalent method call
        /// (`List[T].Add(v)`) has always emitted the raw `T`, so this is a
        /// ctor-only hole in machinery gsc already had.
        ///
        /// Mapping the OPEN constructor's parameter type through the
        /// construction's symbolic type arguments recovers the real slot. Bare type
        /// parameters are accepted here (unlike the #765 receiver gate, which
        /// deliberately skips them and leaves that case to #1540's helper) because
        /// for a ctor there is no second pass to fall back to.
        /// @param openGenericDefinition The open generic definition being constructed, if any.
        /// @param symbolicTypeArgs The construction's symbolic type arguments.
        /// @param closedConstructor The resolved (closed, erased) CLR constructor.
        /// @param paramIndex Zero-based index into the constructor's parameter list.
        /// @param peelByRef Issue #4400: map a by-ref slot's POINTEE instead
        /// of skipping it, for an implicit `in` argument that must be spilled
        /// or addressed at the symbolic type (`Holder<T>(in !0)`).
        /// @returns The recovered symbolic parameter type, or `null`.
        func TrySubstituteCtorParameterTypeFromConstructedType(
            openGenericDefinition Type?,
            symbolicTypeArgs ImmutableArray[TypeSymbol],
            closedConstructor ConstructorInfo?,
            paramIndex int32,
            peelByRef bool = false
        ) TypeSymbol? {
            // Whether an open CLR type mentions a TYPE-level generic parameter
            // anywhere in its shape (directly, or nested through arrays, by-ref,
            // pointers and constructed generics).
            let MentionsTypeGenericParameter = func(type Type?) bool {
                if type == nil {
                    return false
                }
                if type.IsGenericParameter {
                    return type.DeclaringMethod == nil
                }
                if type.HasElementType {
                    return MentionsTypeGenericParameter(type.GetElementType())
                }
                if type.IsGenericType {
                    for argument in type.GetGenericArguments() {
                        if MentionsTypeGenericParameter(argument) {
                            return true
                        }
                    }
                }
                return false
            }
            if openGenericDefinition == nil ||
                closedConstructor == nil ||
                symbolicTypeArgs.IsDefaultOrEmpty ||
                paramIndex < 0 {
                return nil
            }
            var openCtor ConstructorInfo? = nil
            try {
                for candidate in openGenericDefinition.GetConstructors(
                    BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
                ) {
                    if candidate.MetadataToken == closedConstructor.MetadataToken &&
                        candidate.Module == closedConstructor.Module {
                        openCtor = candidate
                        break
                    }
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return nil
            }
            if openCtor == nil {
                return nil
            }
            let openParams = openCtor.GetParameters()
            if paramIndex >= openParams.Length {
                return nil
            }
            var openParamType = openParams[paramIndex].ParameterType
            if openParamType.IsByRef != peelByRef {
                // A by-ref ctor slot is emitted as an address, never boxed, so it
                // is already correct and rewriting it here would change RefKind
                // handling downstream. Only the implicit-`in` caller asks for it.
                return nil
            }
            if peelByRef {
                openParamType = Invariant.Required(
                    openParamType.GetElementType(),
                    "a by-ref parameter has an element type",
                    expression: "openParamType.GetElementType()"
                )
            }
            // Only a parameter that actually MENTIONS the declaring generic's own
            // parameters can have been erased. A genuine `object` slot (e.g.
            // `List[T](object)`) has no generic parameter in it and must keep
            // boxing, so leaving it alone here is what preserves #1196.
            if !MentionsTypeGenericParameter(openParamType) {
                return nil
            }
            let mapped TypeSymbol? = MemberLookup.GetClrOpenParameterConversionTargetTypeSymbol(
                openParams[paramIndex],
                openGenericDefinition,
                symbolicTypeArgs
            )
            return if mapped != nil && mapped != TypeSymbol.Error { mapped } else { default(TypeSymbol?) }
        }

        /// Issue #1540: recovers the receiver's type argument for an erased open
        /// type-parameter slot (e.g. the `!0` element type of
        /// `List[T].Add(!0)`) when that argument is itself a type parameter —
        /// the case (cref:TrySubstituteParameterTypeFromReceiver) deliberately
        /// skips (its #765 filter rewrites only user symbolic type arguments). This
        /// lets the caller re-target a `T` argument onto the real `T` slot
        /// so it is classified as an identity conversion (no spurious box), matching
        /// the pre-#1540 behaviour and keeping the #1196 invariant. Returns
        /// `null` for a genuine `object` slot (or any non
        /// type-parameter type argument), so those arguments still box correctly.
        /// @param method The resolved (closed) CLR method (may be null).
        /// @param paramIndex Zero-based index into the method's parameter list.
        /// @param receiverType The receiver's (symbolic) type.
        /// @returns The recovered type-parameter slot, or `null`.
        func TryRecoverReceiverTypeParameterSlot(
            method MethodInfo?,
            paramIndex int32,
            receiverType TypeSymbol?
        ) TypeSymbol? {
            if method == nil ||
                receiverType is not ImportedTypeSymbol imported ||
                imported.TypeArguments.IsDefaultOrEmpty {
                return nil
            }
            let declaring Type? = method.DeclaringType
            if declaring == nil || !declaring.IsConstructedGenericType {
                return nil
            }
            let openDef = declaring.GetGenericTypeDefinition()
            var openMethod MethodInfo? = nil
            for candidate in openDef.GetMethods(
                BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
            ) {
                if candidate.MetadataToken == method.MetadataToken && candidate.Module == method.Module {
                    openMethod = candidate
                    break
                }
            }
            if openMethod == nil {
                return nil
            }
            let openParams = openMethod.GetParameters()
            if paramIndex < 0 || paramIndex >= openParams.Length {
                return nil
            }
            var openParamType = openParams[paramIndex].ParameterType
            // Issue #4400: an `in` slot (`T&`) recovers its pointee's slot. The
            // by-value callers never pass a by-ref parameter here.
            if openParamType.IsByRef {
                openParamType = Invariant.Required(
                    openParamType.GetElementType(),
                    "a by-ref parameter has an element type",
                    expression: "openParamType.GetElementType()"
                )
            }
            if openParamType.IsGenericParameter &&
                openParamType.DeclaringMethod == nil &&
                openParamType.GenericParameterPosition < imported.TypeArguments.Length &&
                imported.TypeArguments[openParamType.GenericParameterPosition] is TypeParameterSymbol recovered {
                return recovered
            }
            return nil
        }

        /// Issue #1471: recovers the symbolic parameter type for a generic CLR
        /// method invoked with a method-level type-argument vector that includes an
        /// open type parameter (or a same-compilation user type). The closed CLR
        /// method erases such arguments to the reference-context (cref:object)
        /// placeholder, so the closed parameter type is `object`; mapping the
        /// open method parameter through [`methodTypeArgs`](paramref) recovers
        /// the real symbol (e.g. `T?` for `Task.FromResult[T?]`). Returns
        /// `null` when no symbolic recovery applies, so concrete
        /// instantiations keep flowing through the erased CLR shape unchanged.
        /// @param method The resolved (closed) CLR method (may be null).
        /// @param paramIndex Zero-based index into the method's parameter list.
        /// @param methodTypeArgs The symbolic method type-argument vector.
        /// @param allowConcreteSymbolic Whether a fully concrete symbolic target is still required for
        /// contextual literal conversion.
        /// @returns The recovered symbolic parameter type, or `null`.
        func TrySubstituteParameterTypeFromMethodTypeArgs(
            method MethodInfo?,
            paramIndex int32,
            methodTypeArgs ImmutableArray[TypeSymbol?],
            allowConcreteSymbolic bool = false
        ) TypeSymbol? {
            if method == nil || !method.IsGenericMethod || methodTypeArgs.IsDefaultOrEmpty || paramIndex < 0 {
                return nil
            }
            let openMethod = if method.IsGenericMethodDefinition { method } else { method.GetGenericMethodDefinition() }
            let openParams = openMethod.GetParameters()
            if paramIndex >= openParams.Length {
                return nil
            }
            var openParamType Type? = openParams[paramIndex].ParameterType
            if openParamType!!.IsByRef {
                openParamType = openParamType!!.GetElementType()
            }
            if openParamType == nil {
                return nil
            }
            // Symbolic inference can leave an Error/null slot when a deferred
            // method group supplies that type only to CLR inference. Preserve the
            // symbolic slots and fill unresolved ones from the selected closure.
            var effectiveMethodTypeArgs = methodTypeArgs
            if !method.IsGenericMethodDefinition &&
                methodTypeArgs.Any((type TypeSymbol?) -> type == nil || type == TypeSymbol.Error) {
                let closedTypeArgs = method.GetGenericArguments()
                let merged = ImmutableArray.CreateBuilder[TypeSymbol?](methodTypeArgs.Length)
                for var i = 0; i < methodTypeArgs.Length; i++ {
                    let symbolicType TypeSymbol? = methodTypeArgs[i]
                    merged.Add(
                        if symbolicType != nil && symbolicType != TypeSymbol.Error {
                            symbolicType
                        } else {
                            (
                                if uint32(i) < uint32(closedTypeArgs.Length) {
                                    TypeSymbol.FromClrTypeWithoutNullability(
                                        closedTypeArgs[i],
                                        NullabilityFreeReason.TypeStructure
                                    )
                                } else {
                                    default(TypeSymbol?)
                                }
                            )
                        }
                    )
                }
                effectiveMethodTypeArgs = merged.MoveToImmutable()
            }
            let mapped TypeSymbol? = MemberLookup.GetClrOpenParameterConversionTargetTypeSymbol(
                openParams[paramIndex],
                openDefinition: nil,
                typeArguments: default(ImmutableArray[TypeSymbol]),
                openMethod,
                effectiveMethodTypeArgs
            )
            return if mapped != nil &&
                mapped != TypeSymbol.Error &&
                (
                    allowConcreteSymbolic ||
                        TypeSymbol.ContainsTypeParameter(mapped) ||
                        TypeSymbol.ContainsSameCompilationUserType(mapped) ||
                        TypeSymbol.ContainsFunctionPointer(mapped)
                ) {
                mapped
            } else {
                default(TypeSymbol?)
            }
        }

        /// Issue #4400: whether [`variable`](paramref) is the readonly temp
        /// (cref:CreateImplicitInReference) spills an rvalue into.
        /// @param variable The variable to test.
        /// @returns `true` for an implicit-`in` spill temp.
        func IsImplicitInTemp(variable VariableSymbol) bool -> variable is LocalVariableSymbol &&
            variable.Name.StartsWith(ImplicitInTempPrefix, StringComparison.Ordinal)

        /// Issue #4400: whether [`argument`](paramref) is a plain value at an
        /// imported `in` (or `ref readonly`) parameter — one that still
        /// needs the readonly reference a call-site `in` would have produced.
        /// @param argument The bound argument.
        /// @param parameter The imported CLR parameter.
        /// @returns `true` when the argument must be passed by implicit readonly reference.
        func IsImplicitInClrArgument(
            argument BoundExpression,
            parameter ParameterInfo
        ) bool -> IsImplicitInClrParameter(parameter) &&
            (
                IsPlainValueArgument(argument) ||
                    ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument) ||
                    ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _)
            )

        /// Issue #4400: whether an imported parameter is an `in` (or `ref readonly`) slot. Such a slot
        /// accepts a plain value by implicit readonly reference.
        /// @param parameter The imported CLR parameter.
        /// @returns `true` for an `in` or `ref readonly` parameter.
        func IsImplicitInClrParameter(parameter ParameterInfo) bool ->
        RefCapabilities.IsReadOnlyParameterKind(RefCapabilities.GetParameterRefKind(parameter))

        /// Issue #5543: the CLR type that a plain value argument converts to at an imported parameter. This is
        /// the pointee of an `in` or `ref readonly` slot, and the parameter type otherwise. Function-literal
        /// target typing uses it, so a literal at an `in` delegate slot binds to the delegate, as in C#.
        /// A `ref` or `out` slot keeps its by-reference type, because only an address can reach it.
        /// @param parameter The imported CLR parameter.
        /// @returns The type that a plain value converts to.
        func GetPlainValueClrParameterType(parameter ParameterInfo) Type -> if IsImplicitInClrParameter(parameter) {
            parameter.ParameterType.GetElementType() ?? parameter.ParameterType
        } else {
            parameter.ParameterType
        }

        /// Issue #4400: whether a bound argument is a plain VALUE — not already an
        /// address (`in x`, `&x`, a conditional address, a `*T`),
        /// not a by-ref interpolated-string handler (lowered to an address later),
        /// and not an error. An untyped `default` placeholder counts: it is
        /// materialized at the pointee type.
        /// @param argument The bound argument.
        /// @returns `true` when an `in` slot needs it passed by implicit reference.
        func IsPlainValueArgument(argument BoundExpression) bool -> !(
            (
                argument is BoundAddressOfExpression{IsUnmanaged: false} ||
                    argument is BoundConditionalAddressExpression ||
                    argument is BoundErrorExpression
            )
        ) &&
            !(argument is BoundInterpolatedStringExpression && argument.Handler != nil) &&
            argument.Type is not ByRefTypeSymbol &&
            (argument.Type != TypeSymbol.Error || argument is BoundDefaultExpression)

        /// Issue #4400: the pointee type an implicit `in` argument converts to
        /// at an imported by-reference parameter, recovering a symbolic
        /// (same-compilation) type argument the closed CLR signature erased.
        /// @param parameter The imported CLR parameter.
        /// @param paramIndex The parameter's index.
        /// @param method The resolved CLR method, when known.
        /// @param receiverType The receiver type carrying symbolic type arguments.
        /// @param symbolicMethodTypeArgs The symbolic method type arguments.
        /// @param argument The argument whose nil-containing target may need full projection.
        /// @returns The pointee type.
        func GetImplicitInClrPointeeType(
            parameter ParameterInfo,
            paramIndex int32,
            method MethodInfo?,
            receiverType TypeSymbol?,
            symbolicMethodTypeArgs ImmutableArray[TypeSymbol?],
            argument BoundExpression? = nil
        ) TypeSymbol {
            // Each of these readers already peels the by-ref slot and returns the
            // (nullability-annotated) pointee — `in string?` stays `string?`, and
            // an `in int*` pointee stays a pointer — so none is re-peeled here.
            if method != nil &&
                argument != nil &&
                TypeSymbol.ContainsNullLiteralType(argument.Type) &&
                MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                    receiverType,
                    method,
                    paramIndex,
                    symbolicMethodTypeArgs
                ) is {} nilTarget {
                return nilTarget
            }
            return TrySubstituteParameterTypeFromReceiver(method, paramIndex, receiverType, symbolicMethodTypeArgs) ??
                TrySubstituteParameterTypeFromMethodTypeArgs(method, paramIndex, symbolicMethodTypeArgs) ??
                TryRecoverReceiverTypeParameterSlot(method, paramIndex, receiverType) ??
                ClrNullability.GetParameterTypeSymbol(parameter)
        }

        // Issue #1334: shared accessor so the generic-LINQ delegate-argument rebind
        // path (ExpressionBinder.Calls) can apply the same NUMERIC-only return
        // widening gate used by BindConversion, rather than an over-broad implicit
        // conversion check that erased same-compilation user-type projections.
        internal func IsNumericReturnWidening(source TypeSymbol, target TypeSymbol) bool {
            return IsNumericReturnWideningCore(source, target)
        }

        /// Issue #3907: true when [`parameter`](paramref) is annotated
        /// `@AllowNull` and [`sourceType`](paramref) is the nullable
        /// spelling of the parameter's own [`targetType`](paramref) — i.e.
        /// the argument is precisely the `nil`-carrying input the annotation
        /// declares the parameter accepts.
        /// @remarks Two properties make this safe, and both are load-bearing.
        ///
        /// <b>It is annotation-only.</b> The parameter's own
        /// declared type is never widened. Widening it would make a
        /// value-type `T` emit a `Nullable<T>` signature slot where
        /// `T` is expected — wrong IL that ILVerify does not catch, because
        /// the metadata is internally consistent and simply describes a different
        /// method. Keeping the slot at `T` also preserves the asymmetry the
        /// attribute exists for: reads of the parameter inside the body still see
        /// a non-nullable `T` and still need the author's `!!`.
        ///
        /// <b>It never reshapes the emitted call.</b> The relaxation is
        /// gated on (cref:NullableLifting.IsAnyValueTypeNullable) being
        /// false, so the source nullable is one whose runtime representation is
        /// identical to its underlying (ADR-0001 §Phase 3.C.1: for a reference
        /// type or an unconstrained type parameter, `T?` relays `T`'s
        /// `ClrType` and the IL value is the same reference either way). A
        /// value-type nullable — `int32?` into an `@AllowNull`
        /// `int32` slot — really is `Nullable<int32>` on the
        /// stack, is rejected by C# too, and stays rejected here. The underlying
        /// must also be IDENTICAL to the target rather than merely convertible to
        /// it, so this admits exactly `T?` at a `T` slot and no other
        /// shape; the argument is returned unchanged, with no synthesized
        /// conversion node.
        /// @param parameter The target parameter, or `null` when not binding a call argument.
        /// @param sourceType The argument's static type.
        /// @param targetType The parameter's (substituted) declared type.
        /// @returns `true` when the argument is accepted as-is.
        internal func AcceptsNilAnnotatedArgument(
            parameter ParameterSymbol?,
            sourceType TypeSymbol?,
            targetType TypeSymbol?
        ) bool {
            if !(parameter != nil && parameter.AllowsNullArgument == true) ||
                targetType == nil ||
                targetType == TypeSymbol.Error ||
                sourceType == nil ||
                !sourceType.TryGetReferenceNullableUnderlying(out var underlying) {
                return false
            }
            return underlying != TypeSymbol.Error && Conversion.Classify(underlying, targetType).IsIdentity
        }

        private func IsNaturalStructuralDelegateTarget(
            source TypeSymbol,
            target TypeSymbol
        ) bool -> MemberLookup.IsNaturalStructuralDelegateTarget(source, target)

        /// Issue #2148: returns the (cref:TypeSymbol.ClrType) of the nearest
        /// imported base class in [`type`](paramref)'s inheritance chain, or
        /// `null` if none exists. A same-compilation user class has
        /// no `ClrType` of its own; when it derives (transitively) from an
        /// imported CLR base, that base's reflectible type carries the inherited
        /// members (e.g. `Dispose`/`DisposeAsync`) that duck-typed
        /// protocol probes need to see.
        private func GetNearestImportedBaseClrType(type TypeSymbol?, references ReferenceResolver?) Type? {
            if type is StructSymbol structSymbol {
                for current in structSymbol.GetHierarchy() {
                    if MetadataTypeSymbolQueries.TryGetReflectionType(
                        current,
                        references,
                        out var ownClr,
                        allowSymbolicErasure: true
                    ) {
                        return ownClr
                    }
                    if current.ImportedBaseType is {} importedBase &&
                        MetadataTypeSymbolQueries.TryGetReflectionType(
                            importedBase,
                            references,
                            out var baseClr,
                            allowSymbolicErasure: true
                        ) {
                        return baseClr
                    }
                }
            }
            return nil
        }

        /// Issue #1017: resolves a user-defined conversion declared on a
        /// same-package struct/class as a static `op_Implicit` /
        /// `op_Explicit` method. Searches both the source and target type's
        /// static methods, preferring implicit conversions over explicit ones, just
        /// like C#. A candidate is applicable when standard implicit conversions
        /// reach its operand and leave its result; this admits numeric/reference
        /// adaptation and nullable result lifting without chaining user operators.
        /// Ambiguous candidate sets are rejected rather than depending on member
        /// declaration order. These symbols have no reflectible CLR type during
        /// binding, so the lookup is symbolic.
        /// @param sourceType The type of the value being converted.
        /// @param targetType The type being converted to.
        /// @param allowExplicit Whether `op_Explicit` is acceptable.
        /// @param method The resolved conversion method on success.
        /// @returns `true` if a conversion was found.
        private func TryResolveUserDefinedSymbolConversion(
            sourceType TypeSymbol?,
            targetType TypeSymbol?,
            allowExplicit bool,
            @NotNullWhen(true) out method FunctionSymbol?
        ) bool -> TryResolveUserDefinedSymbolConversion(sourceType, targetType, allowExplicit, out method, out _)

        private func TryResolveLiftedUserDefinedSymbolConversion(
            source TypeSymbol,
            target TypeSymbol,
            allowExplicit bool,
            @NotNullWhen(true) out method FunctionSymbol?,
            @NotNullWhen(true) out methodOwner StructSymbol?
        ) bool {
            method = nil
            methodOwner = nil
            if !source.TryGetValueNullableUnderlying(out var sourceUnderlying) {
                return false
            }
            if TryResolveUserDefinedSymbolConversion(
                source,
                target,
                allowExplicit,
                out var ordinary,
                out var ordinaryOwner
            ) &&
                Conversion
                    .ClassifyNonStructural(source, ordinaryOwner.SubstituteMemberType(ordinary.Parameters[0].Type)!!)
                    .IsIdentity {
                return false
            }
            let targetUnderlying = if target.TryGetStatedNullableUnderlying(out var nullable) {
                nullable
            } else {
                target
            }
            var resolvedMethod FunctionSymbol? = nil
            var resolvedOwner StructSymbol? = nil
            let matched = BoundClrConversionCallExpression.CanLiftTo(target) &&
                (allowExplicit || BoundClrConversionCallExpression.CanLiftImplicitlyTo(target)) &&
                !TypeSymbol.IsByRefLike(source) &&
                !TypeSymbol.IsByRefLike(target) &&
                (
                    TryResolveUserDefinedSymbolConversion(
                        sourceUnderlying,
                        targetUnderlying,
                        allowExplicit,
                        out resolvedMethod,
                        out resolvedOwner
                    ) ||
                        TryResolveUserDefinedSymbolConversion(
                            sourceUnderlying,
                            target,
                            allowExplicit,
                            out resolvedMethod,
                            out resolvedOwner
                        )
                ) &&
                resolvedOwner != nil &&
                !MetadataTypeSymbolQueries.IsImportedAggregate(resolvedOwner) &&
                resolvedMethod.Parameters.Length == 1 &&
                resolvedMethod.Parameters[0].RefKind == RefKind.None &&
                resolvedMethod.ReturnRefKind == RefKind.None &&
                Conversion
                    .ClassifyNonStructural(
                        sourceUnderlying,
                        resolvedOwner.SubstituteMemberType(resolvedMethod.Parameters[0].Type)!!
                    )
                    .IsIdentity &&
                (
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        resolvedOwner.SubstituteMemberType(resolvedMethod.Type),
                        targetUnderlying
                    ) ||
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                            resolvedOwner.SubstituteMemberType(resolvedMethod.Type),
                            target
                        )
                )
            method = resolvedMethod
            methodOwner = resolvedOwner
            return matched
        }

        private func TryResolveUserDefinedSymbolConversion(
            sourceType TypeSymbol?,
            targetType TypeSymbol?,
            allowExplicit bool,
            @NotNullWhen(true) out method FunctionSymbol?,
            @NotNullWhen(true) out methodOwner StructSymbol?
        ) bool {
            method = nil
            methodOwner = nil
            if sourceType == nil ||
                targetType == nil ||
                sourceType == TypeSymbol.Error ||
                targetType == TypeSymbol.Error {
                return false
            }
            if allowExplicit &&
                TryFindExplicitContextUserConversion(sourceType, targetType, out method, out methodOwner) {
                return true
            }
            let foundImplicit = TryFindUserConversion(
                sourceType,
                targetType,
                "op_Implicit",
                out method,
                out methodOwner,
                out var ambiguousImplicit
            )
            if foundImplicit || ambiguousImplicit {
                return foundImplicit
            }
            if !allowExplicit {
                return false
            }
            return TryFindUserConversion(sourceType, targetType, "op_Explicit", out method, out methodOwner, out _)
        }

        private func TryFindUserConversion(
            source TypeSymbol,
            target TypeSymbol,
            opName string,
            @NotNullWhen(true) out method FunctionSymbol?,
            @NotNullWhen(true) out methodOwner StructSymbol?,
            out ambiguous bool
        ) bool {
            method = nil
            methodOwner = nil
            ambiguous = false
            let candidates = List[(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)]()
            CollectUserConversions(GetUserConversionOwner(source), opName, source, target, candidates)
            CollectUserConversions(GetUserConversionOwner(target), opName, source, target, candidates)
            if candidates.Count == 0 {
                return false
            }
            let best = List[(Method FunctionSymbol, Owner StructSymbol)]()
            for var i = 0; i < candidates.Count; i++ {
                var dominated = false
                for var j = 0; j < candidates.Count; j++ {
                    if i == j {
                        continue
                    }
                    let other = candidates[j]
                    let candidate = candidates[i]
                    if other.SourceRank <= candidate.SourceRank &&
                        other.TargetRank <= candidate.TargetRank &&
                        (other.SourceRank < candidate.SourceRank || other.TargetRank < candidate.TargetRank) {
                        dominated = true
                        break
                    }
                }
                if !dominated {
                    best.Add((candidates[i].Method, candidates[i].Owner))
                }
            }
            if best.Count != 1 {
                ambiguous = best.Count > 1
                return false
            }
            method, methodOwner = best[0]
            return true
        }

        /// Issue #7361: selects the operator for a cast, as C# does (C# specification 10.5.5).
        /// Implicit and explicit operators compete in one candidate set. An exact source or target type
        /// wins. Without one, the most encompassed source and the most encompassing target win.
        /// A set without explicit operators, or without one best operator, keeps the implicit-first rules.
        private func TryFindExplicitContextUserConversion(
            source TypeSymbol,
            target TypeSymbol,
            @NotNullWhen(true) out method FunctionSymbol?,
            @NotNullWhen(true) out methodOwner StructSymbol?
        ) bool {
            method = nil
            methodOwner = nil
            let candidates = List[(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)]()
            CollectUserConversions(GetUserConversionOwner(source), "op_Explicit", source, target, candidates)
            CollectUserConversions(GetUserConversionOwner(target), "op_Explicit", source, target, candidates)
            if candidates.Count == 0 {
                return false
            }
            CollectUserConversions(GetUserConversionOwner(source), "op_Implicit", source, target, candidates)
            CollectUserConversions(GetUserConversionOwner(target), "op_Implicit", source, target, candidates)
            let exactSource = candidates.Any(
                (c(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)) -> c.SourceRank == 0
            )
            let exactTarget = candidates.Any(
                (c(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)) -> c.TargetRank == 0
            )
            var bestCount = 0
            for candidate in candidates {
                let isBestSource = if exactSource {
                    candidate.SourceRank == 0
                } else {
                    candidates.All(
                        (other(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)) ->
                        Conversion
                            .ClassifyNonStructural(
                                candidate.Owner.SubstituteMemberType(candidate.Method.Parameters[0].Type)!!,
                                other.Owner.SubstituteMemberType(other.Method.Parameters[0].Type)!!
                            )
                            .IsImplicit
                    )
                }
                let isBestTarget = if exactTarget {
                    candidate.TargetRank == 0
                } else {
                    candidates.All(
                        (other(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)) ->
                        Conversion
                            .ClassifyNonStructural(
                                other.Owner.SubstituteMemberType(other.Method.Type)!!,
                                candidate.Owner.SubstituteMemberType(candidate.Method.Type)!!
                            )
                            .IsImplicit
                    )
                }
                if isBestSource && isBestTarget {
                    bestCount++
                    method = candidate.Method
                    methodOwner = candidate.Owner
                }
            }
            if bestCount == 1 {
                return true
            }
            method = nil
            methodOwner = nil
            return false
        }

        private func GetUserConversionOwner(
            type TypeSymbol
        ) StructSymbol? -> type.UnwrapAnyNullability() as StructSymbol

        private func GetUserConversionEffectiveInputType(
            parameter ParameterSymbol,
            substitutedParameterType TypeSymbol
        ) TypeSymbol -> if parameter.AllowsNullArgument {
            NullabilityImportRule.ApplyAllowNullInput(substitutedParameterType)
        } else {
            substitutedParameterType
        }

        private func CollectUserConversions(
            owner StructSymbol?,
            opName string,
            source TypeSymbol,
            target TypeSymbol,
            candidates List[(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)]
        ) {
            if owner == nil || owner.StaticMethods.IsDefaultOrEmpty {
                return
            }
            for candidate in owner.StaticMethods {
                if !string.Equals(candidate.Name, opName, StringComparison.Ordinal) ||
                    candidate.Parameters.Length != 1 ||
                    candidates.Any(
                        (
                            c(Method FunctionSymbol, Owner StructSymbol, SourceRank int32, TargetRank int32)
                        ) -> object.ReferenceEquals(c.Method, candidate) &&
                            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(c.Owner, owner)
                    ) {
                    continue
                }
                let parameterType = GetUserConversionEffectiveInputType(
                    candidate.Parameters[0],
                    owner.SubstituteMemberType(candidate.Parameters[0].Type)!!
                )
                let resultType = owner.SubstituteMemberType(candidate.Type)
                let sourceConversion = Conversion.ClassifyNonStructural(source, parameterType)
                let targetConversion = Conversion.ClassifyNonStructural(resultType!!, target)
                if !sourceConversion.Exists ||
                    !sourceConversion.IsImplicit ||
                    !targetConversion.Exists ||
                    !targetConversion.IsImplicit {
                    continue
                }
                candidates.Add(
                    (
                        candidate,
                        owner,
                        if sourceConversion.IsIdentity { 0 } else { 1 },
                        if targetConversion.IsIdentity { 0 } else { 1 }
                    )
                )
            }
        }

        private func HasDelegateParameterRefKindMismatch(targetType TypeSymbol, expression BoundExpression) bool {
            let bareTarget = targetType.StripToBareShape()
            if bareTarget is not(DelegateTypeSymbol or FunctionTypeSymbol) &&
                !ConversionMetadataHelpers.IsDelegateType(bareTarget) {
                return false
            }
            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(bareTarget, out _) {
                return false
            }
            if !DelegateRefKindUtilities.TryGetSourceParameterRefKinds(expression, out var sourceRefKinds) {
                return false
            }
            let targetRefKinds = GetMethodGroupTargetRefKinds(bareTarget, sourceRefKinds.Length, out _)
            if targetRefKinds.Length != sourceRefKinds.Length {
                return false
            }
            let sourceFn = expression.Type.StripToBareShape() as FunctionTypeSymbol
            var targetFn FunctionTypeSymbol? = nil
            if sourceFn != nil {
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(bareTarget, out targetFn)
            }
            for var i = 0; i < sourceRefKinds.Length; i++ {
                if !RefCapabilities.DeclarationSlotRefKindsCompatible(sourceRefKinds[i], targetRefKinds[i]) {
                    return true
                }
                if targetRefKinds[i] != RefKind.None &&
                    sourceFn != nil &&
                    targetFn != nil &&
                    i < sourceFn.Arity &&
                    i < targetFn.Arity &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        sourceFn.ParameterTypes[i],
                        targetFn.ParameterTypes[i]
                    ) {
                    return true
                }
            }
            return false
        }

        /// Issue #506 follow-up: returns `true` when the bound
        /// argument's static type needs an actual IL-visible conversion to land in
        /// the CLR parameter's slot (boxing, numeric coercion, func→delegate
        /// materialisation, etc.). Skips no-op rewraps where the source and
        /// destination share the same CLR type — for example
        /// `string?` → `string`, where the difference is purely the
        /// nullability wrapper and emit is identical. Those no-op rewraps would
        /// otherwise wrap a (cref:BoundVariableExpression) argument in a
        /// (cref:BoundConversionExpression), defeating nullable-flow
        /// narrowing patterns (e.g. `!String.IsNullOrEmpty(s)` can no longer
        /// strip `s`'s nullability).
        /// @param from The bound argument's static type.
        /// @param targetParameterType The CLR parameter type.
        /// @param substitutedTarget Optional substituted target type
        /// recovered from the receiver's symbolic type arguments
        /// (ADR-0087 §3 R5 / issue #765). When non-null and equal to
        /// [`from`](paramref), the conversion is treated as identity.
        /// @returns Whether a rebinding conversion is required.
        private func NeedsBindClrParameterConversion(
            from TypeSymbol?,
            targetParameterType Type?,
            substitutedTarget TypeSymbol? = nil
        ) bool {
            if from == nil || targetParameterType == nil {
                return false
            }
            if substitutedTarget != nil && from == substitutedTarget {
                return false
            }
            if from is FunctionPointerTypeSymbol && targetParameterType.IsFunctionPointer {
                return false
            }
            if MetadataTypeSymbolQueries.TryGetReflectionType(from, references: nil, out var fromClr) {
                return !ClrTypeUtilities.AreSame(fromClr, targetParameterType)
            }
            // FunctionTypeSymbol and source types carry no reflection type and still need
            // conversion/materialisation when handed to a CLR parameter.
            return true
        }

        private func GetClrParameterTargetType(argumentType TypeSymbol, parameter ParameterInfo) TypeSymbol {
            if !ClrTypeUtilities.SafeIsValueType(parameter.ParameterType) &&
                argumentType.TryGetStatedNullableUnderlying(out var argUnderlying) &&
                (argumentType.IsValueTypeNullable || argUnderlying is TypeParameterSymbol) {
                return ClrNullability.GetParameterTypeSymbol(parameter).StripReferenceNullability(deep: false)
            }
            return ClrNullability.GetParameterTypeSymbol(parameter)
        }

        // Issue #1150: a func/arrow literal's natural numeric return type
        // implicitly, losslessly widens to a target delegate's numeric return type
        // per the standard widening lattice. Both types must be numeric CLR
        // primitives and the conversion classified implicit (i.e. directional
        // widening — narrowing and signed/unsigned same-width pairs are excluded).
        private func IsNumericReturnWideningCore(source TypeSymbol, target TypeSymbol) bool {
            if ConversionMetadataHelpers.IsValueTypeNullable(source) ||
                ConversionMetadataHelpers.IsValueTypeNullable(target) {
                return false
            }
            if !ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(source, out _) ||
                !ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(target, out _) {
                return false
            }
            let conversion = Conversion.Classify(
                Invariant.Required(source, "numeric return widening has a source type", expression: "source"),
                Invariant.Required(target, "numeric return widening has a target type", expression: "target")
            )
            return conversion.Exists && conversion.IsImplicit
        }

        // Issue #337: a method-group overload's return type is compatible with a
        // delegate's Invoke return type when both are void, or when the method's
        // (non-void) return is identity / implicitly reference- or value-convertible
        // (by name, MetadataLoadContext-safe) to the delegate's (non-void) return.
        private func IsMethodGroupReturnCompatible(methodReturn Type?, invokeReturn Type?) bool {
            let invokeVoid = invokeReturn == nil ||
                string.Equals(invokeReturn.FullName, "System.Void", StringComparison.Ordinal)
            let methodVoid = methodReturn == nil ||
                string.Equals(methodReturn.FullName, "System.Void", StringComparison.Ordinal)
            if invokeVoid || methodVoid {
                return invokeVoid && methodVoid
            }
            return ClrTypeUtilities.IsAssignableByName(invokeReturn, methodReturn)
        }

        internal func HaveExactDelegateSignatures(source TypeSymbol, target TypeSymbol) bool {
            if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(source, out var left) ||
                !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out var right) ||
                left.Arity != right.Arity ||
                !left.IsVariadic.SequenceEqual(right.IsVariadic) ||
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(left.ReturnType, right.ReturnType) {
                return false
            }
            let leftKinds = GetMethodGroupTargetRefKinds(source, left.Arity, out var leftReturn)
            let rightKinds = GetMethodGroupTargetRefKinds(target, right.Arity, out var rightReturn)
            if leftReturn != rightReturn || !leftKinds.SequenceEqual(rightKinds) {
                return false
            }
            for var i = 0; i < left.Arity; i++ {
                if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    left.ParameterTypes[i],
                    right.ParameterTypes[i]
                ) {
                    return false
                }
            }
            return true
        }

        private func RequiresLiteralDelegateAdapter(
            literal BoundFunctionLiteralExpression,
            target FunctionTypeSymbol
        ) bool {
            let source = literal.FunctionType
            if !HaveExactDelegateSignatures(source, target) {
                return true
            }
            if Conversion.Classify(source.ReturnType, target.ReturnType).RequiresPlatformNilCheck {
                return true
            }
            for var i = 0; i < target.Arity; i++ {
                if Conversion.Classify(target.ParameterTypes[i], source.ParameterTypes[i]).RequiresPlatformNilCheck {
                    return true
                }
            }
            return false
        }

        internal func CanAdaptLiteralParameter(
            incoming TypeSymbol,
            written TypeSymbol,
            refKind RefKind,
            allowExactDelegateView bool = true
        ) bool {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(incoming, written) {
                return true
            }
            if refKind != RefKind.None {
                return false
            }
            if MemberLookup.TryGetDelegateFunctionTypeFromSymbol(incoming, out _) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(written, out _) {
                return allowExactDelegateView && HaveExactDelegateSignatures(incoming, written)
            }
            return Conversion.ClassifyNonStructural(incoming, written).IsImplicit ||
                HasUserDefinedImplicitConversionForTypes(incoming, written)
        }

        /// Issue #5536: a function literal binds its body to the target shape, so it can convert its result. Every
        /// other function value keeps its delegate, which emission can reuse or bind again but cannot convert.
        /// @param expression The converted expression.
        /// @param target The conversion target.
        /// @returns `false` when the conversion needs a new function body.
        internal func KeepsConvertedDelegate(
            expression BoundExpression,
            target TypeSymbol
        ) bool -> expression is BoundFunctionLiteralExpression ||
            CanAdaptNeverDelegateValue(expression) ||
            CanAdaptSynthesizedRefDelegateValue(expression, target) ||
            Conversion.KeepsFunctionValueDelegate(expression.Type, target)

        internal func CanAdaptSynthesizedRefDelegateValue(expression BoundExpression, target TypeSymbol) bool {
            if object.ReferenceEquals(expression.Type.StripToBareShape(), target.StripToBareShape()) {
                return false
            }
            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target, out _) {
                return false
            }
            if expression.Type.StripToBareShape() is not(FunctionTypeSymbol or DelegateTypeSymbol{Declaration: nil}) {
                return false
            }
            if !DelegateRefKindUtilities.HasNonNoneSourceParameterRefKinds(expression) {
                return false
            }
            return CanAdaptSynthesizedRefDelegateBranch(expression, target)
        }

        private func CanAdaptSynthesizedRefDelegateBranch(branch BoundExpression, target TypeSymbol) bool {
            switch branch {
                case BoundFunctionLiteralExpression or BoundMethodGroupExpression{FunctionType: not nil} {
                    return !HasDelegateParameterRefKindMismatch(target, branch) &&
                        Conversion.Classify(branch.Type, target).IsImplicit
                }
                case conversion is BoundConversionExpression {
                    if conversion.Expression.Type == TypeSymbol.Null || conversion.Expression.Type == TypeSymbol.Never {
                        return Conversion.Classify(conversion.Expression.Type, target).IsImplicit
                    }
                    if conversion.Type.StripToBareShape() is DelegateTypeSymbol{Declaration: nil} {
                        return CanAdaptSynthesizedRefDelegateBranch(conversion.Expression, target)
                    }
                    return Conversion.Classify(conversion.Type, target).IsImplicit
                }
                case block is BoundBlockExpression {
                    if block.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultLocal} &&
                        resultLocal.Name.StartsWith("<blockResult", StringComparison.Ordinal) &&
                        DelegateRefKindUtilities.TryFindCleanupBlockResultInitializer(
                            block.Statements,
                            resultLocal
                        ) is {} initExpr {
                        return CanAdaptSynthesizedRefDelegateBranch(initExpr, target)
                    }
                    return CanAdaptSynthesizedRefDelegateBranch(block.Expression, target)
                }
                case conditional is BoundConditionalExpression {
                    return CanAdaptSynthesizedRefDelegateBranch(conditional.WhenTrue, target) &&
                        CanAdaptSynthesizedRefDelegateBranch(conditional.WhenFalse, target)
                }
                case switchExpr is BoundSwitchExpression {
                    for arm in switchExpr.Arms {
                        if !CanAdaptSynthesizedRefDelegateBranch(arm.Result, target) {
                            return false
                        }
                    }
                    return switchExpr.Arms.Length > 0
                }
                default {
                    return (branch.Type == TypeSymbol.Null || branch.Type == TypeSymbol.Never) &&
                        Conversion.Classify(branch.Type, target).IsImplicit
                }
            }
        }

        private func CanAdaptNeverDelegateValue(expression BoundExpression) bool {
            if !TypeSymbol.ContainsNeverType(expression.Type) {
                return false
            }
            switch expression {
                case BoundFunctionLiteralExpression {
                    return true
                }
                case conversion is BoundConversionExpression {
                    return conversion.Expression.Type == TypeSymbol.Null ||
                        conversion.Expression.Type == TypeSymbol.Never ||
                        CanAdaptNeverDelegateValue(conversion.Expression)
                }
                case unary is BoundUnaryExpression when unary.Op.Kind == BoundUnaryOperatorKind.NullAssertion {
                    return CanAdaptNeverDelegateValue(unary.Operand)
                }
                case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.NullCoalesce {
                    return CanAdaptNeverDelegateValue(binary.Left) &&
                        (binary.Right.Type == TypeSymbol.Never || CanAdaptNeverDelegateValue(binary.Right))
                }
                case block is BoundBlockExpression {
                    if block.Expression is BoundVariableExpression{Variable: LocalVariableSymbol resultLocal} &&
                        resultLocal.Name.StartsWith("<blockResult", StringComparison.Ordinal) {
                        return TypeSymbol.ContainsNeverType(resultLocal.Type)
                    }
                    return CanAdaptNeverDelegateValue(block.Expression)
                }
                case conditional is BoundConditionalExpression {
                    return (
                        conditional.WhenTrue.Type == TypeSymbol.Null ||
                            conditional.WhenTrue.Type == TypeSymbol.Never ||
                            CanAdaptNeverDelegateValue(conditional.WhenTrue)
                    ) &&
                        (
                            conditional.WhenFalse.Type == TypeSymbol.Null ||
                                conditional.WhenFalse.Type == TypeSymbol.Never ||
                                CanAdaptNeverDelegateValue(conditional.WhenFalse)
                        )
                }
                case switchExpr is BoundSwitchExpression {
                    for arm in switchExpr.Arms {
                        if arm.Result.Type != TypeSymbol.Null &&
                            arm.Result.Type != TypeSymbol.Never &&
                            !CanAdaptNeverDelegateValue(arm.Result) {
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

        /// Issue #5536: adjusts the type-pair classification of [`expression`](paramref) for a function value
        /// that keeps its delegate. An implicit conversion that needs a new body does not exist for a function
        /// value. An explicit one exists only as a checked `castclass` downcast
        /// ((cref:Conversion.ChecksFunctionValueDelegate)), so an implicit use reports the cast-required
        /// diagnostic.
        /// @param expression The converted expression.
        /// @param target The conversion target.
        /// @param conversion The type-pair classification.
        /// @returns The classification that binding and overload applicability use.
        internal func ClassifyConvertedDelegate(
            expression BoundExpression,
            target TypeSymbol,
            conversion Conversion,
            allowStandardLiteralReturn bool = true
        ) Conversion {
            if HasDelegateParameterRefKindMismatch(target, expression) {
                return Conversion.None
            }
            if HasIncompatibleStoredDelegateSlots(expression, target) {
                return if conversion.IsExplicit &&
                    Conversion.HasCheckedReferenceConversion(expression.Type, target) &&
                    Conversion.ChecksFunctionValueDelegate(expression.Type, target) {
                    conversion
                } else {
                    Conversion.None
                }
            }
            if (expression is BoundMethodGroupExpression or BoundClrMethodGroupExpression) &&
                !conversion.IsImplicit &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(expression.Type, target) {
                return Conversion.None
            }
            if !conversion.IsImplicit &&
                expression is BoundFunctionLiteralExpression literal &&
                TryGetFunctionLiteralValueReturnLift(literal, target, out _) {
                return Conversion.Implicit
            }
            if !conversion.Exists &&
                (
                    CanAdaptSynthesizedRefDelegateValue(expression, target) ||
                        CanConvertFunctionLiteralReturn(expression, target, allowStandard: allowStandardLiteralReturn)
                ) {
                return Conversion.Implicit
            }
            if !conversion.Exists || conversion.IsIdentity || KeepsConvertedDelegate(expression, target) {
                return conversion
            }
            return if Conversion.HasCheckedReferenceConversion(expression.Type, target) &&
                Conversion.ChecksFunctionValueDelegate(expression.Type, target) {
                Conversion.Explicit
            } else {
                Conversion.None
            }
        }

        private func TryGetFunctionLiteralValueReturnLift(
            literal BoundFunctionLiteralExpression,
            target TypeSymbol,
            @NotNullWhen(true) out signature FunctionTypeSymbol?
        ) bool {
            signature = nil
            if literal.FunctionType is FunctionTypeSymbol source &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target, out var candidate) &&
                candidate.ReturnType.TryGetStatedNullableUnderlying(out var underlying) &&
                underlying is TypeParameterSymbol{HasValueTypeConstraint: true} &&
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source.ReturnType, underlying) &&
                AreRuntimeDelegateParametersCompatible(literal, source, candidate) {
                signature = candidate
                return true
            }
            return false
        }

        private func HasIncompatibleStoredDelegateSlots(expression BoundExpression, target TypeSymbol) bool ->
        !object.ReferenceEquals(expression.Type, target) &&
            expression is not(
                BoundFunctionLiteralExpression or BoundMethodGroupExpression or BoundClrMethodGroupExpression
            ) &&
            !LambdaBinder.TryGetFunctionLiteral(expression, out _) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(expression.Type, out var supplied) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out var required) &&
            (
                HasDelegateParameterRefKindMismatch(target, expression) ||
                    !Conversion.KeepsFunctionSlotReferences(supplied, required)
            )

        internal func CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
            expression BoundExpression,
            targetType TypeSymbol?
        ) bool -> CanConvertFunctionLiteralReturn(expression, targetType, allowStandard: false)

        // Issue #6705: `allowStandard` also accepts a standard implicit return conversion, such as the nullable
        // widening `uint32 -> int64?`, which the type-pair classification of a function literal does not report.
        private func CanConvertFunctionLiteralReturn(
            expression BoundExpression,
            targetType TypeSymbol?,
            allowStandard bool
        ) bool {
            if targetType == nil ||
                !TryGetEligibleRuntimeDelegateFunctionLiteral(expression, out var literal) ||
                literal == nil {
                return false
            }
            let syntax = literal.Syntax as LambdaExpressionSyntax
            let sourceFunction = literal.FunctionType as FunctionTypeSymbol
            if syntax == nil ||
                sourceFunction == nil ||
                !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out var targetFunction) ||
                targetFunction == nil ||
                !AreRuntimeDelegateParametersCompatible(literal, sourceFunction, targetFunction) {
                return false
            }
            var sourceReturn = sourceFunction.ReturnType
            var targetReturn = targetFunction.ReturnType
            if literal.Function.IsAsync && !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(targetType, out _) {
                if !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(sourceReturn, out var unwrappedSource) ||
                    !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(targetReturn, out var unwrappedTarget) ||
                    unwrappedSource == nil ||
                    unwrappedTarget == nil {
                    return false
                }
                sourceReturn = unwrappedSource
                targetReturn = unwrappedTarget
            }
            if sourceReturn == targetReturn {
                return false
            }
            if allowStandard && Conversion.ClassifyNonStructural(sourceReturn, targetReturn).IsImplicit {
                return true
            }
            return HasUserDefinedImplicitConversionForTypes(sourceReturn, targetReturn)
        }

        private func RequiresExpressionTreeReturnConversion(sourceReturn TypeSymbol, targetReturn TypeSymbol) bool {
            if sourceReturn == TypeSymbol.Error ||
                targetReturn == TypeSymbol.Error ||
                targetReturn == TypeSymbol.Void ||
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceReturn, targetReturn) ||
                Conversion.IsRepresentationPreservingImplicit(sourceReturn, targetReturn) {
                return false
            }
            return Conversion.ClassifyNonStructural(sourceReturn, targetReturn).IsImplicit ||
                HasUserDefinedImplicitConversionForTypes(sourceReturn, targetReturn)
        }

        private func TryGetEligibleRuntimeDelegateFunctionLiteral(
            expression BoundExpression,
            @NotNullWhen(true) out literal BoundFunctionLiteralExpression?
        ) bool {
            literal = nil
            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(expression.Type, out _) ||
                MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(expression.Type, out _) ||
                !LambdaBinder.TryGetFunctionLiteral(expression, out var candidate) ||
                candidate == nil ||
                !candidate.DeferredExpressionTreeReturnValidation {
                return false
            }
            literal = candidate
            return true
        }

        private func AreRuntimeDelegateParametersCompatible(
            literal BoundFunctionLiteralExpression,
            sourceFunction FunctionTypeSymbol,
            targetFunction FunctionTypeSymbol
        ) bool {
            if sourceFunction.Arity != targetFunction.Arity {
                return false
            }
            for var i = 0; i < sourceFunction.Arity; i++ {
                let parameterType = sourceFunction.ParameterTypes[i]
                let targetParameterType = targetFunction.ParameterTypes[i]
                if parameterType == TypeSymbol.Error || targetParameterType == TypeSymbol.Error {
                    return false
                }
                let refKind = if i < literal.Function.Parameters.Length {
                    literal.Function.Parameters[i].RefKind
                } else {
                    RefKind.None
                }
                if !CanAdaptLiteralParameter(targetParameterType, parameterType, refKind) {
                    return false
                }
            }
            return true
        }

        /// Issue #3505: true when [`from`](paramref) and [`to`](paramref)
        /// share an arity and differ in at least one slot by a strict implicit
        /// REFERENCE conversion (contravariant parameters, covariant return) with
        /// every remaining slot runtime-equivalent. Such a group must re-resolve
        /// AT the target type — the generic conversion path would wrap it in a
        /// delegate-to-delegate variance conversion the emitter cannot express.
        /// Shapes that differ any other way stay on the generic path so its
        /// richer equivalence rules (and diagnostics) apply.
        private func HasReferenceVariantSlotMismatch(from FunctionTypeSymbol?, to FunctionTypeSymbol?) bool {
            if from == nil || to == nil || from.Arity != to.Arity {
                return false
            }
            var anyVariant = false
            for var i = 0; i < from.Arity; i++ {
                if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    from.ParameterTypes[i],
                    to.ParameterTypes[i]
                ) {
                    continue
                }
                if Conversion.IsImplicitReferenceVariantSlot(to.ParameterTypes[i], from.ParameterTypes[i]) {
                    anyVariant = true
                    continue
                }
                return false
            }
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from.ReturnType, to.ReturnType) {
                if !Conversion.IsImplicitReferenceVariantSlot(from.ReturnType, to.ReturnType) {
                    return false
                }
                anyVariant = true
            }
            return anyVariant
        }

        private func TryCanonicalizeMethodGroupType(
            actual TypeSymbol,
            expected TypeSymbol,
            out canonical TypeSymbol,
            parameterPosition bool = false,
            allowVariance bool = true
        ) bool {
            canonical = actual
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(actual, expected) {
                return true
            }
            if MemberLookup.TryCanonicalizeStructuralFunctionType(actual, expected, out canonical) &&
                ConversionMetadataHelpers.AreSameTypeIdentity(actual, expected) {
                return true
            }
            // Issue #3505: a reference-variant slot canonicalizes to the TARGET's
            // slot type, so the resolved group is built AT the target function
            // type and the emitter creates the target-typed delegate directly
            // over the method (plain ldftn+newobj — valid IL for reference
            // variance; a delegate-to-delegate variance conversion is not).
            // Parameters are contravariant (target flows into the candidate),
            // returns covariant (candidate flows into the target); value-typed
            // slots stay exact — CLR delegate variance is reference-only.
            let (variantFrom, variantTo) = if parameterPosition { (expected, actual) } else { (actual, expected) }
            if allowVariance && Conversion.IsImplicitReferenceVariantSlot(variantFrom, variantTo) {
                canonical = expected
                return true
            }
            canonical = actual
            return false
        }

        private func HasByRefDelegateReturn(targetType TypeSymbol) bool {
            GetMethodGroupTargetRefKinds(targetType, 0, out var returnRefKind)
            return returnRefKind != RefKind.None
        }

        internal func GetMethodGroupTargetRefKinds(
            targetType TypeSymbol,
            parameterCount int32,
            out returnRefKind RefKind
        ) ImmutableArray[RefKind] {
            returnRefKind = RefKind.None
            let bareTarget = targetType.StripToBareShape()
            if bareTarget is DelegateTypeSymbol userDelegate {
                return userDelegate
                    .Parameters
                    .Select((parameter ParameterSymbol) -> parameter.RefKind)
                    .ToImmutableArray()
            }
            // Issue #3752: the sibling of the probe in
            // `BindClrMethodGroupConversion`, sharing its omission — a direct
            // `Invoke` reflection that answers null for every cross-reflection-
            // context closure, here silently degrading a by-ref target signature
            // to all-by-value rather than failing loudly. Both now read the ref
            // kinds through the same load-context-tolerant helper.
            if ConversionMetadataHelpers.TryGetMetadataDelegateSignature(
                bareTarget,
                out _,
                out _,
                out var metaRefKinds,
                out returnRefKind
            ) {
                return if metaRefKinds.Length == parameterCount {
                    metaRefKinds
                } else {
                    ImmutableArray.CreateRange(Enumerable.Repeat(RefKind.None, parameterCount))
                }
            }
            let delegateClr Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(bareTarget, out var legacyDelClr) {
                legacyDelClr
            } else {
                (bareTarget as ImportedTypeSymbol)?.OpenDefinition
            }
            if delegateClr == nil || !ClrTypeUtilities.IsDelegateType(delegateClr) {
                return ImmutableArray.CreateRange(Enumerable.Repeat(RefKind.None, parameterCount))
            }
            return DelegateRefKindUtilities.GetDelegateParameterRefKinds(delegateClr, parameterCount, out returnRefKind)
        }

        // ADR-0062: an inner ref-kind modifier on a conditional ref-argument branch
        // must agree with the outer modifier text (`ref`, `out`, `in`, or `&`).
        // The bare `&` form is compatible only with `ref` / `&` semantics.
        private func InnerModifierMatchesOuter(inner string, outer string) bool {
            if string.Equals(inner, outer, StringComparison.Ordinal) {
                return true
            }
            if string.Equals(outer, "&", StringComparison.Ordinal) {
                return string.Equals(inner, "ref", StringComparison.Ordinal)
            }
            if string.Equals(inner, "&", StringComparison.Ordinal) {
                return string.Equals(outer, "ref", StringComparison.Ordinal)
            }
            return false
        }

        // Issue #327/#321/#2451: extracts the CLR `RawDefaultValue` for an optional
        // parameter when it is a literal kind that BoundLiteralExpression carries.
        private func TryGetConstantParameterDefault(
            parameter ParameterInfo,
            @NotNullWhen(true) out value object?
        ) bool {
            value = nil
            var raw object? = nil
            try {
                raw = parameter.RawDefaultValue
            } catch {
                /* An unreadable raw default does not prevent checking constant attributes. */
            }
            if raw == nil || raw is DBNull || raw is Missing || raw.GetType().FullName == "System.Reflection.Missing" {
                try {
                    if ConstantExpressionEvaluator.TryGetDecimalConstantAttributeValue(
                        parameter.GetCustomAttributesData(),
                        out var decimalValue
                    ) {
                        value = decimalValue
                        return true
                    }
                } catch {
                    /* There is no usable decimal constant when its attribute cannot be read. */
                }
                return false
            }
            // Only primitive/string constants flow through BoundLiteralExpression's
            // known value kinds; the constant's CLR type is also the IL form for an
            // enum parameter (whose default is encoded as its underlying integral).
            switch raw {
                case _ is bool {
                    value = raw
                    return true
                }
                case _ is int8 {
                    value = raw
                    return true
                }
                case _ is uint8 {
                    value = raw
                    return true
                }
                case _ is int16 {
                    value = raw
                    return true
                }
                case _ is uint16 {
                    value = raw
                    return true
                }
                case _ is int32 {
                    value = raw
                    return true
                }
                case _ is uint32 {
                    value = raw
                    return true
                }
                case _ is int64 {
                    value = raw
                    return true
                }
                case _ is uint64 {
                    value = raw
                    return true
                }
                case _ is float32 {
                    value = raw
                    return true
                }
                case _ is float64 {
                    value = raw
                    return true
                }
                case _ is decimal {
                    value = raw
                    return true
                }
                case _ is char {
                    value = raw
                    return true
                }
                case _ is string {
                    value = raw
                    return true
                }
                default {
                    return false
                }
            }
        }

        private func TryGetDateTimeParameterDefault(
            parameter ParameterInfo,
            valueClrType Type,
            out value DateTime
        ) bool {
            try {
                if valueClrType.FullName == "System.DateTime" {
                    if parameter.RawDefaultValue is int64 ticks {
                        value = DateTime(ticks)
                        return true
                    }
                }
                var attribute CustomAttributeData? = nil
                for candidate in parameter.GetCustomAttributesData() {
                    if candidate.AttributeType.FullName == "System.Runtime.CompilerServices.DateTimeConstantAttribute" {
                        attribute = candidate
                        break
                    }
                }
                if attribute != nil && attribute.ConstructorArguments.Count == 1 {
                    let attributeTicks = Convert.ToInt64(
                        attribute.ConstructorArguments[0].Value,
                        CultureInfo.InvariantCulture
                    )
                    value = DateTime(attributeTicks)
                    return true
                }
            } catch {
                /* An unreadable date constant is not a usable parameter default. */
            }
            value = default(DateTime)
            return false
        }

        private func IsMissingParameterDefault(parameter ParameterInfo) bool {
            try {
                let raw = parameter.RawDefaultValue
                return raw is Missing ||
                    raw?.GetType().FullName == "System.Reflection.Missing" ||
                    (
                        parameter.ParameterType.FullName == "System.Object" &&
                            parameter.IsOptional &&
                            (raw is DBNull || !parameter.HasDefaultValue)
                    )
            } catch {
                return false
            }
        }

        // ADR-0063: extracts a CLR-Constant-table representable default value from a
        // bound expression, applying limited implicit conversion to the parameter type
        // (numeric widening / nil → reference|nullable). Returns false with a
        // human-visible reason otherwise.
        private func TryExtractConstantDefault(
            bound BoundExpression,
            parameterType TypeSymbol,
            out value object?,
            @NotNullWhen(false) out reason string?
        ) bool {
            value = nil
            reason = nil
            let expressionType = bound.Type
            let projected = ProjectValueNullableConversions(bound)
            if (!expressionType.IsStatedNullable || parameterType.IsStatedNullable) &&
                ExpressionBinder.IsIntegerType(projected.Type) &&
                (
                    ExpressionBinder.TryGetConstantIntegerValue(projected, out var integerValue) ||
                        (
                            ConstantExpressionEvaluator.TryEvaluate(projected, out var evaluatedInt) &&
                                ExpressionBinder.IsIntegerLiteralValue(evaluatedInt) &&
                                (integerValue = ExpressionBinder.ToBigInteger(evaluatedInt)) == integerValue
                        )
                ) &&
                TryGetIntegralMetadataTarget(parameterType, out var integralTarget) {
                if integralTarget == TypeSymbol.Char &&
                    integerValue >= int64(char.MinValue) &&
                    integerValue <= int64(char.MaxValue) {
                    value = char(uint16(integerValue))
                    return true
                }
                if ExpressionBinder.TryAdaptIntegerLiteral(integerValue, integralTarget, out value) {
                    return true
                }
                reason = "integer constant '$integerValue' is outside the range of parameter type '${parameterType.Name}'."
                value = nil
                return false
            } else if projected is BoundLiteralExpression lit {
                value = lit.Value
            } else if projected is BoundDefaultExpression def {
                // Issue #1182: a value-type `default(T)` (and the zero-value `T()`
                // form, which the binder also lowers to a BoundDefaultExpression for
                // value types with no surfaced parameterless constructor) is a valid
                // compile-time constant — the type's all-zero value. Accept it and
                // record a constant the call site can materialize, mirroring C#.
                return TryExtractValueTypeDefaultConstant(def, parameterType, out value, out reason)
            } else if IsConvertedNilConstant(projected) {
                value = nil
            } else if ConstantExpressionEvaluator.TryEvaluate(projected, out var evaluated) {
                value = evaluated
            } else {
                reason = "the default value must be a compile-time constant (numeric, bool, char, string, enum, nil, or a value-type default(T))."
                return false
            }
            // `nil` is only valid for a reference-compatible, pointer, or nullable parameter type.
            if value == nil {
                if parameterType.IsStatedNullable ||
                    parameterType is PointerTypeSymbol ||
                    parameterType is FunctionPointerTypeSymbol ||
                    parameterType is MetadataFunctionPointerTypeSymbol ||
                    ConversionMetadataHelpers.IsImportedReferenceBacking(parameterType) {
                    if expressionType != TypeSymbol.Null &&
                        !Conversion.Classify(expressionType, parameterType).IsImplicit {
                        reason = "the default value of type '${expressionType.Name}' is not implicitly convertible to parameter type '${parameterType.Name}'."
                        return false
                    }
                    return true
                }
                reason = "'nil' is not a valid default for value-type parameter of type '${parameterType.Name}'."
                value = nil
                return false
            }
            if !Conversion.Classify(expressionType, parameterType).IsImplicit {
                reason = "the default value of type '${expressionType.Name}' is not implicitly convertible to parameter type '${parameterType.Name}'."
                value = nil
                return false
            }
            return TryNormalizeMetadataConstant(value!!, parameterType, out value, out reason)
        }

        private func ProjectValueNullableConversions(expression BoundExpression) BoundExpression {
            if expression is BoundConversionExpression conversion {
                let inner = ProjectValueNullableConversions(conversion.Expression)
                let targetType = if conversion.Type.TryGetValueNullableUnderlying(out var targetValueUnderlying) {
                    targetValueUnderlying
                } else {
                    conversion.Type
                }
                if inner is BoundDefaultExpression innerDef && DefaultTypeMatchesParameter(innerDef.Type, targetType) {
                    return innerDef
                }
                if object.ReferenceEquals(inner, conversion.Expression) &&
                    object.ReferenceEquals(targetType, conversion.Type) {
                    return conversion
                }
                return BoundConversionExpression(conversion.Syntax, targetType, inner, conversion.IsChecked)
            }
            return expression
        }

        private func IsConvertedNilConstant(expression BoundExpression) bool -> switch expression {
            case BoundConversionExpression{Type: {IsValueType: false}} conversion:
            IsConvertedNilConstant(conversion.Expression)
            case BoundLiteralExpression{Value: nil}: true
            default: false
        }

        private func TryGetIntegralMetadataTarget(parameterType TypeSymbol, out target TypeSymbol) bool {
            target = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(parameterType, out var valNullable) {
                valNullable
            } else if parameterType.TryGetStatedNullableUnderlying(out var nullable) {
                nullable
            } else {
                parameterType
            }
            if ConversionMetadataHelpers.TryGetEnumUnderlyingType(target, out var enumUnderlying) {
                target = enumUnderlying
            }
            if target is MetadataTypeSymbol metaTarget &&
                ConversionMetadataHelpers.TryGetBuiltInSymbolForSpecialType(
                    MetadataTypeSubstitution.TryGetSpecialType(metaTarget.Module.Set, metaTarget),
                    out var builtInTarget
                ) {
                target = builtInTarget
            }
            // ECMA-335 has no native-int Constant element type; match Roslyn's
            // int32 / uint32 Constant-table encoding and 32-bit range rules.
            if target == TypeSymbol.NInt {
                target = TypeSymbol.Int32
            } else if target == TypeSymbol.NUInt {
                target = TypeSymbol.UInt32
            }
            return target == TypeSymbol.Char || ExpressionBinder.IsIntegerType(target)
        }

        // Constant rows carry the parameter's converted primitive value, not the
        // source literal's type (for example, `int64 x = 1` requires an I8 row).
        private func TryNormalizeMetadataConstant(
            value object,
            parameterType TypeSymbol,
            @NotNullWhen(true) out normalized object?,
            @NotNullWhen(false) out reason string?
        ) bool {
            normalized = nil
            reason = nil
            let target = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                parameterType,
                out var valNullable
            ) {
                valNullable
            } else if parameterType.TryGetStatedNullableUnderlying(out var nullable) {
                nullable
            } else {
                parameterType
            }
            try {
                if (target == TypeSymbol.NInt || target == TypeSymbol.NUInt) &&
                    TryNormalizeClrConstant(
                        value,
                        if target == TypeSymbol.NInt { typeof(int32) } else { typeof(uint32) },
                        out normalized
                    ) {
                    return true
                } else if ConversionMetadataHelpers.IsHandleBackedType(target) &&
                    ConversionMetadataHelpers.TryNormalizeMetadataConstant(value, target, out normalized) {
                    return true
                } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var clrType) &&
                    TryNormalizeClrConstant(value, clrType, out normalized) {
                    return true
                } else if target is EnumSymbol {
                    normalized = Convert.ToInt32(value, CultureInfo.InvariantCulture)
                }
            } catch (Exception) {
                normalized = nil
            }
            if normalized != nil {
                return true
            }
            reason = "the default value type '${value.GetType().Name}' is not representable for parameter type '${parameterType.Name}' in CLR metadata."
            return false
        }

        private func TryNormalizeClrConstant(
            value object,
            targetType Type,
            @NotNullWhen(true) out normalized object?
        ) bool {
            var targetType = targetType
            normalized = nil
            if targetType.IsEnum {
                targetType = Enum.GetUnderlyingType(targetType)
            }
            let typeCode = Type.GetTypeCode(targetType)
            let convertible = if value is char ch && typeCode != TypeCode.Char {
                cast[object](uint16(ch))
            } else if value is nint ni {
                cast[object](int64(ni))
            } else if value is nuint nu {
                cast[object](uint64(nu))
            } else {
                value
            }
            normalized = switch typeCode {
                case TypeCode.Boolean when value is bool: value
                case TypeCode.Char when value is char: value
                case TypeCode.SByte: Convert.ToSByte(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Byte: Convert.ToByte(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Int16: Convert.ToInt16(convertible, CultureInfo.InvariantCulture)
                case TypeCode.UInt16: Convert.ToUInt16(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Int32: Convert.ToInt32(convertible, CultureInfo.InvariantCulture)
                case TypeCode.UInt32: Convert.ToUInt32(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Int64: Convert.ToInt64(convertible, CultureInfo.InvariantCulture)
                case TypeCode.UInt64: Convert.ToUInt64(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Single: Convert.ToSingle(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Double: Convert.ToDouble(convertible, CultureInfo.InvariantCulture)
                case TypeCode.Decimal: Convert.ToDecimal(convertible, CultureInfo.InvariantCulture)
                case TypeCode.String when value is string: value
                default: default(object?)
            }
            return normalized != nil
        }

        // Issue #1182: extracts the constant default for a value-type `default(T)` /
        // zero-value `T()` optional default. The written `default(T)` must denote the
        // parameter's own type. Primitive and enum defaults record typed zero; decimal zero uses DecimalConstantAttribute.
        // Non-simple structs use nullref metadata only for non-nullable parameters.
        private func TryExtractValueTypeDefaultConstant(
            def BoundDefaultExpression,
            parameterType TypeSymbol,
            out value object?,
            @NotNullWhen(false) out reason string?
        ) bool {
            value = nil
            reason = nil
            let paramUnderlying = if parameterType.TryGetStatedNullableUnderlying(out var pn) {
                pn
            } else {
                parameterType
            }
            let defUnderlying = if def.Type.TryGetStatedNullableUnderlying(out var dn) { dn } else { def.Type }
            let defaultIsNullable = def.Type.IsValueTypeNullable
            let parameterIsNullable = parameterType.IsValueTypeNullable
            // The written `default(T)` / `T()` must denote the parameter's own type;
            // no implicit conversion of a value-type default is supported.
            if !DefaultTypeMatchesParameter(defUnderlying, paramUnderlying) ||
                (defaultIsNullable && !parameterIsNullable) {
                reason = "the default value 'default(${def.Type?.Name})' does not match the parameter type '${parameterType.Name}'."
                return false
            }
            // Only default(T?) is missing. default(T) must retain its value when lifted to T?.
            if defaultIsNullable || !IsValueTypeForDefault(paramUnderlying) {
                value = nil
                return true
            }
            // Primitive value types are CLR Constant-table representable as their typed
            // zero — emit the same constant as the `= 0` form.
            if TryGetPrimitiveZero(paramUnderlying, out var primitiveZero) ||
                (
                    TryGetIntegralMetadataTarget(paramUnderlying, out var integralType) &&
                        TryGetPrimitiveZero(integralType, out primitiveZero)
                ) {
                value = primitiveZero
                return true
            }
            if ConversionMetadataHelpers.IsDecimalType(paramUnderlying) {
                value = decimal.Zero
                return true
            }
            if parameterIsNullable {
                reason = "a non-null value-type default for '${parameterType.Name}' is not representable in CLR parameter metadata."
                return false
            }
            // Arbitrary value type (TimeSpan, user struct, tuple): materialized at
            // the call site via BoundDefaultExpression; metadata Constant is nullref.
            value = nil
            return true
        }

        // Issue #1182: the written `default(T)` / `T()` must denote the same type as the
        // parameter. Symbol identity covers the common case (including user value types
        // whose <see cref="TypeSymbol.ClrType"/> is null pre-emit); the CLR runtime-identity and
        // name fallbacks cover imported types and re-resolved symbol instances.
        private func DefaultTypeMatchesParameter(defType TypeSymbol?, paramType TypeSymbol?) bool {
            if defType == nil || paramType == nil {
                return false
            }
            if object.ReferenceEquals(defType, paramType) || object.Equals(defType, paramType) {
                return true
            }
            if ConversionMetadataHelpers.IsHandleBackedType(defType) ||
                ConversionMetadataHelpers.IsHandleBackedType(paramType) {
                return ConversionMetadataHelpers.AreSameTypeIdentity(defType, paramType)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(defType, out var defClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(paramType, out var paramClr) {
                return ClrTypeUtilities.AreSame(defClr, paramClr)
            }
            return string.Equals(defType.Name, paramType.Name, StringComparison.Ordinal)
        }

        // Use the shared type-kind classifier for concrete values and constrained type parameters.
        private func IsValueTypeForDefault(type TypeSymbol) bool ->
        NullabilityImportRule.ClassifyArgument(type) == TypeArgumentKind.Value

        // Issue #1182: returns the typed CLR zero for a primitive value-type symbol so a
        // `default(T)` optional default emits the same CLR Constant row as `= 0`.
        private func TryGetPrimitiveZero(type TypeSymbol, @NotNullWhen(true) out zero object?) bool {
            zero = nil
            if type == TypeSymbol.Bool {
                zero = false
            } else if type == TypeSymbol.Int8 {
                zero = int8(0)
            } else if type == TypeSymbol.UInt8 {
                zero = uint8(0)
            } else if type == TypeSymbol.Int16 {
                zero = int16(0)
            } else if type == TypeSymbol.UInt16 {
                zero = uint16(0)
            } else if type == TypeSymbol.Int32 {
                zero = 0
            } else if type == TypeSymbol.UInt32 {
                zero = 0u
            } else if type == TypeSymbol.Int64 {
                zero = 0L
            } else if type == TypeSymbol.UInt64 {
                zero = 0UL
            } else if type == TypeSymbol.Float32 {
                zero = 0f
            } else if type == TypeSymbol.Float64 {
                zero = 0d
            } else if type == TypeSymbol.Char {
                zero = '\u0000'
            }
            return zero != nil
        }

        private func TryGetStructuralProjectionFieldInitializer(
            type StructSymbol,
            field FieldSymbol,
            @NotNullWhen(true) out initializer BoundExpression?
        ) bool {
            if type.InstanceFieldInitializers.TryGetValue(field, out var stored) {
                initializer = BoundTreeRewriter.Clone(stored)
                return true
            }
            if type.Definition != nil {
                for candidate in type.Definition!!.InstanceFieldInitializers {
                    if string.Equals(candidate.Key.Name, field.Name, StringComparison.Ordinal) {
                        initializer = BoundTreeRewriter.Clone(candidate.Value)
                        return true
                    }
                }
            }
            initializer = nil
            return false
        }

        internal func NeedsSymbolicConversion(type TypeSymbol) bool {
            if type.StripToBareShape() is not ImportedTypeSymbol{OpenDefinition: not nil} imported ||
                imported.TypeArguments.IsDefaultOrEmpty {
                return false
            }
            for typeArgument in imported.TypeArguments {
                if TypeSymbol.ContainsTypeParameter(typeArgument) ||
                    TypeSymbol.RequiresSymbolicProjection(typeArgument) {
                    return true
                }
            }
            return false
        }

        private func TryFindSymbolicOperator(
            openDefinition Type,
            ownerTypeArguments ImmutableArray[TypeSymbol],
            source TypeSymbol,
            target TypeSymbol,
            operatorName string,
            @NotNullWhen(true) out conversion MethodInfo?
        ) bool {
            conversion = nil
            var candidates []MethodInfo
            try {
                candidates = openDefinition.GetMethods(BindingFlags.Public | BindingFlags.Static)
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
            for candidate in candidates {
                if !string.Equals(candidate.Name, operatorName, StringComparison.Ordinal) {
                    continue
                }
                let parameters = candidate.GetParameters()
                if parameters.Length != 1 {
                    continue
                }
                // Matched by shape: the BCL declares `op_Implicit(T[]? array)`,
                // and the operator applies to a non-null source just the same,
                // so each side's own top-level `?`/`!` is dropped before the
                // exact comparison below.
                let mappedParameter = MemberLookup
                    .GetClrOpenParameterPointeeTypeSymbol(parameters[0], openDefinition, ownerTypeArguments)
                    .StripToBareShape()
                let mappedReturn = MemberLookup
                    .GetClrOpenMethodReturnTypeSymbol(candidate, openDefinition, ownerTypeArguments)
                    .StripToBareShape()
                // Both sides must match exactly. A mapped projection is a fresh
                // ImportedTypeSymbol that never reference-equals the declared
                // `Memory[T]`/`ReadOnlySpan[T]` even when it is structurally the
                // same type, so constructed generics compare by open definition
                // and type arguments.
                if !IsSameSymbolicType(mappedParameter, source) || !IsSameSymbolicType(mappedReturn, target) {
                    continue
                }
                conversion = candidate
                return true
            }
            return false
        }

        internal func IsSameSymbolicType(mapped TypeSymbol?, expected TypeSymbol) bool {
            if mapped == nil || mapped == TypeSymbol.Error {
                return false
            }
            if mapped.Equals(expected) {
                return true
            }
            if mapped.TryGetStatedNullableUnderlying(out var mappedUnderlying) &&
                expected.TryGetStatedNullableUnderlying(out var expectedUnderlying) &&
                mapped.IsValueTypeNullable == expected.IsValueTypeNullable {
                return IsSameSymbolicType(mappedUnderlying, expectedUnderlying)
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                mapped,
                out var mappedMetaDef,
                out var mappedMetaArgs
            ) &&
                ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                    expected,
                    out var expectedMetaDef,
                    out var expectedMetaArgs
                ) {
                if !MetadataTypeSymbolQueries.AreSameDefinition(mappedMetaDef, expectedMetaDef) ||
                    mappedMetaArgs.Length != expectedMetaArgs.Length {
                    return false
                }
                for var i = 0; i < mappedMetaArgs.Length; i++ {
                    if !IsSameSymbolicType(mappedMetaArgs[i], expectedMetaArgs[i]) {
                        return false
                    }
                }
                return true
            }
            if ConversionMetadataHelpers.IsHandleBackedType(mapped) ||
                ConversionMetadataHelpers.IsHandleBackedType(expected) {
                return ConversionMetadataHelpers.AreSameTypeIdentity(mapped, expected)
            }
            if mapped is not ImportedTypeSymbol mappedImported || expected is not ImportedTypeSymbol expectedImported {
                return false
            }
            let mappedOpen Type? = mappedImported.OpenDefinition ??
                (
                    if MetadataTypeSymbolQueries.TryGetLegacyClrType(mappedImported, out var mappedClr) &&
                        mappedClr.IsGenericType {
                        mappedClr.GetGenericTypeDefinition()
                    } else {
                        default(Type?)
                    }
                )
            let expectedOpen Type? = expectedImported.OpenDefinition ??
                (
                    if MetadataTypeSymbolQueries.TryGetLegacyClrType(expectedImported, out var expectedClr) &&
                        expectedClr.IsGenericType {
                        expectedClr.GetGenericTypeDefinition()
                    } else {
                        default(Type?)
                    }
                )
            if mappedOpen == nil || expectedOpen == nil || !ClrTypeUtilities.AreSame(mappedOpen, expectedOpen) {
                return false
            }
            let mappedArgs = mappedImported.ConstructedTypeArguments
            let expectedArgs = expectedImported.ConstructedTypeArguments
            if mappedArgs.Length != expectedArgs.Length {
                return false
            }
            for var i = 0; i < mappedArgs.Length; i++ {
                if !IsSameSymbolicType(mappedArgs[i], expectedArgs[i]) {
                    return false
                }
            }
            return true
        }
    }
}
