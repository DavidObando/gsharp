// <copyright file="Binder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Linq
import System.Reflection
import System.Text
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.Suspension
import GSharp.Core.CodeAnalysis.Emit
import System.Diagnostics
import System.Runtime.InteropServices
import GSharp.Core.CodeAnalysis.Compilation

/// Binder.
partial class Binder {
    // PR-B-1: cross-cutting binder state lives on BinderContext so the
    // upcoming Binder-component extractions (MemberLookup, ConversionClassifier,
    // OverloadResolver, …) can consume it via constructor injection. The
    // `scope` member is kept as a forwarding property here purely to limit the
    // diff in this PR; subsequent extractions will switch to `binderCtx.RootScope`.
    private let binderCtx BinderContext

    // PR-B-2: the pure "given a type T and a name N, return the candidates"
    // facade. Consumes the BinderContext for the reference resolver / scope
    // and delegates low-level CLR member walks to ClrTypeUtilities. Composed,
    // not inherited; MemberLookup never back-references Binder.
    private let memberLookup MemberLookup

    // PR-B-3: the binder-side wrapper around Conversion.Classify. Owns the
    // BindConversion / BindClr*Conversion family, the CLR-parameter conversion
    // / argument-shaping helpers, the method-group → delegate resolution, the
    // ref-kind argument validation, and the default-value attachment that
    // previously lived directly on Binder. Composed via narrow Func callbacks
    // for the still-on-Binder helpers it needs to call back into; never
    // back-references Binder.
    private let conversions ConversionClassifier

    // PR-B-4: the binder-side facade for call-site overload resolution.
    // Owns BindCallExpression / BindConstructorCallExpression /
    // BindExtensionFunctionCall / BindUserInstanceCall plus their
    // supporting machinery (named-argument reordering, default-value
    // fill, params lowering, generic type-argument inference, candidate
    // selection, and diagnostic emission). Wraps the pure reflection-level
    // resolver in ClrOverloadResolution.cs (which is unchanged). Composed
    // via Func / custom-delegate callbacks; never back-references Binder.
    private let overloads OverloadResolver

    // PR-B-5: the binder-side facade for per-pattern-kind binding.
    // Owns BindPattern dispatch plus BindConstantPattern / BindTypePattern
    // / BindPropertyPattern / BindRelationalPattern / BindListPattern.
    // Switch-statement / switch-expression glue (discriminant binding,
    // arm walking, exhaustiveness reporting, narrowing-frame management)
    // stays on Binder for now and will move to StatementBinder (B-7) and
    // ExpressionBinder (B-9). Composed via narrow Func callbacks; never
    // back-references Binder.
    private let patterns PatternBinder

    // PR-B-6: the binder-side facade for function-literal (lambda)
    // binding. Owns BindFunctionLiteralExpression, the captured-variable
    // analysis (CapturedVariableCollector), the erased-adapter
    // synthesizer (CreateErasedFunctionLiteralAdapter +
    // ErasedFunctionLiteralAdapterRewriter), the async-return-type
    // widening helper (WrapAsTask), and the TryGetFunctionLiteral
    // unwrap helper. Composed via narrow Func / Action callbacks;
    // never back-references Binder. TryGetFunctionLiteral remains
    // accessible as `LambdaBinder.TryGetFunctionLiteral` so this
    // constructor can keep forwarding it as the
    // `OverloadResolver.TryGetFunctionLiteralDelegate` wired into
    // `OverloadResolver`'s constructor below.
    private let lambdas LambdaBinder

    // PR-B-7: the binder-side facade for per-statement-kind binding. Owns
    // every Bind*Statement (block / variable declaration / if / for-family /
    // try / throw / using / defer / go / channel-send / select / scope /
    // yield / break / continue / return / expression-statement) plus the
    // narrowing helpers (nil-guard, MemberNotNullWhen merging, pattern
    // narrowing) and several deferred-call bookkeeping helpers consumed
    // only by statement binders. Composed via narrow Func / delegate
    // callbacks; never back-references Binder.
    private let statements StatementBinder

    // PR-B-8: the binder-side facade for per-declaration-kind binding. Owns
    // every Bind*Declaration (type alias, named delegate, enum, struct,
    // interface, function), `BindStructDeclarationBody` plus its
    // interface-implementation verification pass, `BindConstructorDeclarations`
    // and the `: base(...)` initializer resolvers, `BindTypeParameterList`,
    // the two symbol-construction `BindVariableDeclaration` overloads, the
    // declaration-side attribute binder (`BindAttributes` / `BindAttribute`),
    // and the queue of pending struct→interface implementation checks. Composed
    // via narrow Func / delegate callbacks; never back-references Binder.
    private let declarations DeclarationBinder

    // PR-B-9: the binder-side facade for per-expression-kind binding. Owns
    // every Bind*Expression (literals, operators, name/member access, calls,
    // assignments, indexers, switch expressions, await/event subscription
    // bindings) plus the long tail of expression-only helpers. Split across
    // nested partial files: ExpressionBinder.cs (ctor + dispatch + name
    // binding) and ExpressionBinder.{Literals,Operators,Calls,Access,
    // Assignments,Async,SwitchExpr}.cs. Composed via narrow Func / Action
    // callbacks; never back-references Binder.
    private let expressions ExpressionBinder

    private var function FunctionSymbol?

    private func ProbeLoopCaptureBody(syntax StatementSyntax, facts StatementBinder.LoopNilCaptures) BoundStatement? {
        // Reuse declarations, not the live binder's scopes, caches or diagnostic bag.
        let parent = $scope.CreateBodyPassBoundaryScope()
        parent.SetCurrentReferencingSyntaxTree(syntax.SyntaxTree)
        parent.SetCurrentDeclaringPackage($scope.GetCurrentDeclaringPackageName())
        let services = binderCtx.Services
        let probeServices = parent.GetBindingServices()
        probeServices.AttributeUseSiteOptions = services.AttributeUseSiteOptions
        probeServices.AttributeUseSiteInterceptors = services.AttributeUseSiteInterceptors
        probeServices.InterceptorIndex = services.InterceptorIndex
        probeServices.InterceptorsInitialized = services.InterceptorsInitialized
        probeServices.AttributeUseSiteContextTable = services.AttributeUseSiteContextTable
        probeServices.AttributeUseSiteAssemblyAttributes = services.AttributeUseSiteAssemblyAttributes
        probeServices.AttributeUseSiteModuleAttributes = services.AttributeUseSiteModuleAttributes
        probeServices.SpeculativeBodies = services.SpeculativeBodies
        using let recording = CallCandidateRecorder.Enter(false)
        let probe = Binder(parent, function: nil)
        probe.function = function
        probe.statements.ProbeLoopCaptures = nil
        probe.statements.SetLoopCaptureFacts(facts)
        probe.binderCtx.CurrentTypeParameters = binderCtx.CurrentTypeParameters
        probe.binderCtx.EnclosingMemberDeclaration = binderCtx.EnclosingMemberDeclaration
        probe.binderCtx.EnclosingMemberInUnsafeType = binderCtx.EnclosingMemberInUnsafeType
        probe.binderCtx.FunctionContainsUserGotoOrLabel = binderCtx.FunctionContainsUserGotoOrLabel
        probe.binderCtx.UnsafeDepth = binderCtx.UnsafeDepth
        using let arithmetic = probe.binderCtx.PushCheckedContextState(
            binderCtx.IsCheckedContext,
            binderCtx.IsUncheckedContext
        )
        let snapshot = statements.CaptureNarrowingBindSnapshot()
        probe.statements.RestoreNarrowingBindSnapshot(
            StatementBinder.NarrowingBindSnapshot(nil, snapshot.Aliases, nil, NonNullByRef: snapshot.NonNullByRef)
        )
        // A frame snapshot can only roll back the frame that made it.
        if snapshot.Frames is {} frames {
            for frame in frames {
                probe.binderCtx.PushNarrowingFrame(
                    if frame == nil {
                        Dictionary[AccessPath, TypeSymbol]()
                    } else {
                        Dictionary[AccessPath, TypeSymbol](frame.GetMap())
                    }
                )
            }
        }
        return probe.statements.BindStatement(syntax)
    }

    /// Initializes a new instance of the (cref:Binder) class.
    /// @param parent The parent scope.
    /// @param function The function to bind.
    init(parent BoundScope, function FunctionSymbol?) {
        // ADR-0176 (#3897): a lambda / local-function body is emitted as its own
        // method, so the enclosing catch handlers are not in scope for a
        // `rethrow` written inside it.
        let BindNestedFunctionBodyForLambdas = func(syntax BlockStatementSyntax) BoundStatement {
            return Statements.BindNestedFunctionBody(syntax)
        }
        let BindLambdaBodyExpressionForLambdas = func(syntax ExpressionSyntax, targetType TypeSymbol?) BoundExpression {
            return Statements.BindNestedFunctionBody(
                () -> {
                    if syntax !is BlockExpressionSyntax {
                        Statements.EnterBackwardJumpSpanIfFirstStatement(syntax)
                    }
                    var bodyValue = syntax
                    while bodyValue is ParenthesizedExpressionSyntax parenthesized {
                        bodyValue = parenthesized.Expression
                    }
                    if bodyValue is InterpolatedStringExpressionSyntax interpolated &&
                        targetType != nil &&
                        ExpressionBinder.IsFormattableStringTargetType(targetType) {
                        return Statements.BindFormattableReturnValue(interpolated, interpolated, targetType)
                    }
                    return Expressions.BindLambdaBodyExpression(syntax, targetType)
                }
            )
        }
        binderCtx = BinderContext(parent)
        binderCtx.RecordAttributeApplication = RecordAttributeApplication
        binderCtx.RecordUseSiteSelection = RecordUseSiteSelection
        binderCtx.ReportIncompatibleCoreUse = ReportIncompatibleCoreUse
        binderCtx.CompleteUseSiteExpression = CompleteUseSiteExpression
        binderCtx.RecordImplicitUseSiteExpression = RecordResolvedExpression
        useSiteAssemblyAttributes = binderCtx.Services.AttributeUseSiteAssemblyAttributes
        useSiteModuleAttributes = binderCtx.Services.AttributeUseSiteModuleAttributes
        // Declaration binding captures lexical unsafe context. Metadata ownership does not establish that context.
        binderCtx.UnsafeDepth = if function?.IsUnsafe == true { 1 } else { 0 }
        memberLookup = MemberLookup(binderCtx)
        conversions = ConversionClassifier(
            binderCtx,
            memberLookup,
            bindExpression: (syntax ExpressionSyntax) -> Expressions.BindExpression(syntax),
            bindExpressionWithTargetType: (
                syntax ExpressionSyntax,
                targetType TypeSymbol
            ) -> Expressions.BindExpression(syntax, targetType),
            recoverBareMethodGroup: (name NameExpressionSyntax, target TypeSymbol) ->
            Expressions.TryRecoverBareMethodGroup(name, target),
            isFormattableStringTargetType: ExpressionBinder.IsFormattableStringTargetType,
            bindInterpolatedStringAsFormattable: (syntax InterpolatedStringExpressionSyntax, targetType TypeSymbol) -> {
                return Expressions.BindInterpolatedStringAsFormattable(syntax, targetType)
            },
            createErasedFunctionLiteralAdapter: (
                literal BoundFunctionLiteralExpression,
                targetFunctionType FunctionTypeSymbol,
                exactTargetReturnType bool
            ) -> Lambdas
                .CreateErasedFunctionLiteralAdapter(
                    literal,
                    targetFunctionType,
                    exactTargetReturnType: exactTargetReturnType,
                    exactSourceSlots: TypeSymbol.ContainsTypeParameter(targetFunctionType)
                ),
            createClrMethodGroupAdapter: (
                group BoundClrMethodGroupExpression,
                targetFunctionType FunctionTypeSymbol
            ) -> Lambdas.CreateClrMethodGroupAdapter(group, targetFunctionType),
            createUserMethodGroupAdapter: (group BoundMethodGroupExpression) -> Lambdas.CreateUserMethodGroupAdapter(
                group
            ),
            getMethodGroupObservableReturnType: (
                method FunctionSymbol,
                returnType TypeSymbol
            ) -> if method.IsAsyncOrSuspending &&
                !method.IsAsyncVoid &&
                !IsAsyncIteratorReturnType(method.Type) {
                Lambdas.WrapAsTask(returnType, method.AsyncReturnsValueTask)
            } else {
                returnType
            },
            getRefKindFromModifier: GetRefKindFromModifier,
            refKindToString: RefKindToString,
            bindNativeProtocolConversion: (location TextLocation, source BoundExpression, target TypeSymbol) ->
            BindNativeProtocolConversion(location, source, target),
            canConvertNativeProtocol: CanConvertNativeProtocol,
            getCurrentFunction: () -> this.function,
            rebindDeferredArgumentWithSnapshot: (syntax SyntaxNode, bind() -> BoundExpression) ->
            Statements.RebindDeferredArgumentWithSnapshot(
                syntax,
                () -> Expressions.BindInSavedCheckedContext(syntax, bind)
            ),
            recordConvertedArgument: (original BoundExpression?, converted BoundExpression?) ->
            Statements.RecordConvertedArgument(original, converted),
            verifyCallArgumentsAfterConversions: (
                arguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
                boundCall BoundExpression?,
                rebindCall(() -> BoundExpression)?
            ) -> Statements.VerifyCallArgumentsAfterConversions(arguments, boundCall, rebindCall)
        )
        overloads = OverloadResolver(
            binderCtx,
            memberLookup,
            conversions,
            bindExpression: (syntax ExpressionSyntax) -> Expressions.BindExpression(syntax),
            bindExpressionWithTargetType: (
                syntax ExpressionSyntax,
                targetType TypeSymbol
            ) -> Expressions.BindExpression(syntax, targetType),
            bindExplicitConversionOperand: (
                syntax ExpressionSyntax,
                targetType TypeSymbol
            ) -> Expressions.BindExplicitCastOperand(syntax, targetType),
            bindRefArgumentExpression: (
                refSyntax RefArgumentExpressionSyntax,
                parameter ParameterSymbol?
            ) -> Expressions.BindRefArgumentExpression(refSyntax, parameter),
            tryRebindInlineOutVarPlaceholder: (
                boundArg BoundExpression,
                slotSyntax ExpressionSyntax,
                resolvedParameter ParameterSymbol,
                substitutedPointeeType TypeSymbol
            ) -> Expressions.TryRebindInlineOutVarPlaceholder(
                boundArg,
                slotSyntax,
                resolvedParameter,
                substitutedPointeeType
            ),
            bindTypeClause: BindTypeClause,
            lookupType: LookupType,
            lookupTypeWithArity: LookupType,
            reportObsoleteUseIfApplicable: ReportObsoleteUseIfApplicable,
            tryBindClrConstructorCall: (
                syntax CallExpressionSyntax,
                @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out result BoundExpression?
            ) -> {
                return Expressions.TryBindClrConstructorCall(syntax, out result)
            },
            tryBindIntrinsicCall: (
                syntax CallExpressionSyntax,
                @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out result BoundExpression?
            ) -> {
                return Expressions.TryBindIntrinsicCall(syntax, out result)
            },
            tryBindInheritedClrInstanceCall: (
                receiver BoundExpression,
                importedBaseClr Type?,
                methodName string,
                arguments ImmutableArray[BoundExpression],
                ce CallExpressionSyntax,
                @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out result BoundExpression?,
                explicitTypeArgs []?Type,
                typeArgSymbols ImmutableArray[TypeSymbol],
                argumentNames ImmutableArray[string],
                allowProtectedInherited bool,
                recoveryStatic bool?
            ) -> {
                result = nil
                let success = Expressions.TryBindInheritedClrInstanceCall(
                    receiver,
                    importedBaseClr,
                    methodName,
                    arguments,
                    ce,
                    out result,
                    explicitTypeArgs,
                    typeArgSymbols,
                    argumentNames,
                    allowProtectedInherited: allowProtectedInherited,
                    recoveryStatic: recoveryStatic
                )
                return success
            },
            isFormattableStringTargetType: ExpressionBinder.IsFormattableStringTargetType,
            bindInterpolatedStringAsFormattable: (syntax InterpolatedStringExpressionSyntax, targetType TypeSymbol) -> {
                return Expressions.BindInterpolatedStringAsFormattable(syntax, targetType)
            },
            getRefKindFromModifier: GetRefKindFromModifier,
            refKindToString: RefKindToString,
            createErasedFunctionLiteralAdapter: (
                literal BoundFunctionLiteralExpression,
                targetFunctionType FunctionTypeSymbol
            ) -> Lambdas.AdaptFunctionLiteralToSourceTarget(literal, targetFunctionType),
            wrapAsTask: (t TypeSymbol, useValueTask bool) -> Lambdas.WrapAsTask(t, useValueTask),
            isAsyncIteratorReturnType: IsAsyncIteratorReturnType,
            completeSuspendingCall: (
                call BoundExpression,
                logicalType TypeSymbol,
                location TextLocation,
                calleeName string
            ) -> Expressions.CompleteSuspendingCall(call, logicalType, location, calleeName),
            tryGetFunctionLiteral: LambdaBinder.TryGetFunctionLiteral,
            inferTypeArguments: InferTypeArguments,
            substituteType: (t TypeSymbol, subst Dictionary[TypeParameterSymbol, TypeSymbol]) -> SubstituteType(
                t,
                subst,
                $scope.References!!.MapClrTypeToReferences
            ),
            satisfiesConstraint: SatisfiesConstraint,
            describeConstraint: DescribeConstraint,
            getCurrentFunction: () -> this.function,
            bindLambdaWithTarget: (syntax LambdaExpressionSyntax, targetType FunctionTypeSymbol) -> {
                return Diagnostics.SuppressDuplicateDiagnosticsIn(
                    syntax.Location,
                    () -> Lambdas.BindLambdaExpression(syntax, targetType)
                )
            },
            bindLambdaInferringReturn: (
                syntax LambdaExpressionSyntax,
                targetType FunctionTypeSymbol
            ) -> Lambdas.BindLambdaExpression(syntax, targetType, inferReturnTypeFromBody: true),
            reportExplicitLambdaParameterMismatches: (
                syntax LambdaExpressionSyntax,
                boundLiteral BoundFunctionLiteralExpression,
                targetType FunctionTypeSymbol,
                targetRefKinds ImmutableArray[RefKind]
            ) -> Lambdas.TryReportExplicitParameterMismatchesAgainstTarget(
                syntax,
                boundLiteral,
                targetType,
                targetRefKinds
            ),
            bindUserTypeStaticCall: (
                structSym StructSymbol,
                ce CallExpressionSyntax,
                arguments ImmutableArray[BoundExpression],
                preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot,
                selectedOverload FunctionSymbol?
            ) -> {
                if selectedOverload != nil {
                    return Expressions.BindSelectedBareStaticCall(
                        structSym,
                        ce,
                        arguments,
                        preArgumentsNarrowing,
                        selectedOverload
                    )
                }
                return Expressions.BindUserTypeStaticCall(
                    structSym,
                    ce,
                    arguments,
                    preArgumentsNarrowing,
                    hasStaticQualifier: false
                )
            },
            bindImportedClrStaticCall: (clrType Type, ce CallExpressionSyntax) -> {
                return Expressions.BindAccessorCall(receiver: nil, $scope.CreateImportedClassSymbol(clrType, ce), ce)
            },
            bindInheritedClrInstanceCall: (receiver BoundExpression, ce CallExpressionSyntax, beforeRebind() -> void) ->
            Expressions.TryBindInheritedClrInstanceCallSyntax(receiver, ce, beforeRebind),
            applySubExpressionEffects: (syntax SyntaxNode?, operand BoundExpression?) ->
            Statements.ApplySubExpressionNarrowingEffects(syntax, operand),
            captureNarrowingSnapshot: () -> Statements.CaptureNarrowingBindSnapshot(),
            restoreNarrowingSnapshot: (snapshot StatementBinder.NarrowingBindSnapshot) ->
            Statements.RestoreNarrowingBindSnapshot(snapshot),
            recordDeferredArgumentSnapshot: (syntax SyntaxNode) -> Statements.RecordDeferredArgumentSnapshot(syntax),
            rebindDeferredArgumentWithSnapshot: (syntax SyntaxNode, bind() -> BoundExpression) ->
            Statements.RebindDeferredArgumentWithSnapshot(
                syntax,
                () -> Expressions.BindInSavedCheckedContext(syntax, bind)
            ),
            intersectNarrowingWithSnapshot: (snapshot StatementBinder.NarrowingBindSnapshot) ->
            Statements.IntersectNarrowingWithSnapshot(snapshot),
            verifyCallArgumentsAfterConversions: (
                arguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
                boundCall BoundExpression?,
                rebindCall(() -> BoundExpression)?
            ) -> Statements.VerifyCallArgumentsAfterConversions(arguments, boundCall, rebindCall),
            captureCallArgumentPrebindRollback: (syntax SyntaxNode) -> {
                return Statements.CaptureCallArgumentPrebindRollback(syntax)
            }
        )
        patterns = PatternBinder(
            binderCtx,
            conversions,
            bindExpression: (syntax ExpressionSyntax) -> Expressions.BindExpression(syntax),
            bindTypeClause: BindTypeClause,
            isNilLiteral: StatementBinder.IsNilLiteral,
            bindEqualityOperation: (syntax RelationalPatternSyntax, input BoundExpression, value BoundExpression) -> {
                return Expressions.BindBinaryOperation(
                    syntax,
                    syntax.OperatorToken.Kind,
                    syntax.OperatorToken.Location,
                    syntax.OperatorToken.Text,
                    syntax.Location,
                    input,
                    value,
                    syntax.Location,
                    syntax.Expression.Location,
                    preLeftEffectsNarrowing: Expressions.GetSavedEntrySnapshot(syntax.Expression)
                )
            },
            applyPatternEffects: (syntax SyntaxNode, discriminantType TypeSymbol, pattern BoundPattern) ->
            Statements.ApplySwitchArmTestEffects(syntax, discriminantType, pattern)
        )
        // ADR-0185: bindLocalVariable/bindTupleDestructuringPrelude below
        // reuse StatementBinder's own local-declaration callback and its
        // BindForTupleLoopPrelude helper for a destructured arrow-lambda
        // parameter — see LambdaBinder's own ctor doc. `Statements` is
        // assigned below in this same constructor, but these are closures
        // (not invoked until an actual lambda is bound, well after
        // construction finishes), matching the existing `Lambdas.*`
        // back-references from the `statements =` call further down.
        lambdas = LambdaBinder(
            binderCtx,
            conversions,
            bindBlockStatement: BindNestedFunctionBodyForLambdas,
            bindTypeClause: BindTypeClause,
            bindReturnTypeClause: (syntax TypeClauseSyntax, isAsync bool) -> BindReturnTypeClause(syntax, isAsync),
            isIteratorReturnType: IsIteratorReturnType,
            isAsyncIteratorReturnType: IsAsyncIteratorReturnType,
            resolveClrTypeForGenericArg: ResolveClrTypeForGenericArg,
            getCurrentFunction: () -> this.function,
            setCurrentFunction: (fn FunctionSymbol?) -> {
                this.function = fn
            },
            bindParameterAttributes: (syntax ParameterSyntax) -> Declarations.BindAttributes(
                syntax.Annotations,
                AttributeTargetKind.Param,
                ParameterAllowedTargets,
                "a parameter declaration",
                AttributeTargets.Parameter
            ),
            isolateExternalCallableAliases: () -> {
                Expressions.IsolateExpressionNarrowingFramesForNestedLambda()
                return Statements.IsolateExternalCallableAliases()
            },
            restoreExternalCallableAliases: (saved HashSet[VariableSymbol]) -> {
                Statements.RestoreExternalCallableAliases(saved)
                Expressions.RestoreExpressionNarrowingFramesForNestedLambda()
            },
            bindLocalVariable: (identifier SyntaxToken, isReadOnly bool, type TypeSymbol) -> {
                return Declarations.BindVariableDeclaration(identifier, isReadOnly, type)
            },
            bindTupleDestructuringPrelude: (
                identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
                closeParenLocation TextLocation,
                openParenLocation TextLocation,
                elementVariable VariableSymbol
            ) -> {
                return Statements.BindForTupleLoopPrelude(
                    identifiers,
                    closeParenLocation,
                    openParenLocation,
                    elementVariable
                )
            },
            bindLambdaBodyExpression: BindLambdaBodyExpressionForLambdas,
            bindTypeParameterList: (syntax TypeParameterListSyntax) -> {
                return Declarations.BindTypeParameterList(syntax)
            }
        )
        let BindExpressionWithTargetTypeForStatements = func(
            syntax ExpressionSyntax,
            targetType TypeSymbol
        ) BoundExpression {
            return Expressions.BindExpression(syntax, targetType)
        }
        statements = StatementBinder(
            binderCtx,
            conversions,
            patterns,
            bindExpression: (syntax ExpressionSyntax, canBeVoid bool) -> {
                return Expressions.BindExpression(syntax, canBeVoid)
            },
            bindExpressionWithTargetType: BindExpressionWithTargetTypeForStatements,
            bindTypeClause: BindTypeClause,
            bindLocalVariable: (identifier SyntaxToken, isReadOnly bool, type TypeSymbol) -> {
                return Declarations.BindVariableDeclaration(identifier, isReadOnly, type)
            },
            bindLocalVariableWithAccessibility: (
                identifier SyntaxToken,
                isReadOnly bool,
                type TypeSymbol,
                accessibility Accessibility
            ) -> {
                return Declarations.BindVariableDeclaration(identifier, isReadOnly, type, accessibility)
            },
            bindVariableReference: (name string, location TextLocation) -> {
                return Expressions.BindVariableReference(name, location)
            },
            bindInterpolatedStringAsFormattable: (syntax InterpolatedStringExpressionSyntax, targetType TypeSymbol) -> {
                return Expressions.BindInterpolatedStringAsFormattable(syntax, targetType)
            },
            isFormattableStringTargetType: ExpressionBinder.IsFormattableStringTargetType,
            isLvalue: ExpressionBinder.IsLvalue,
            isIteratorReturnType: IsIteratorReturnType,
            resolveAccessibility: ResolveAccessibility,
            bindVariableDeclarationAttributes: (
                annotations ImmutableArray[AnnotationSyntax],
                positionDescription string
            ) -> {
                return Declarations.BindAttributes(
                    annotations,
                    AttributeTargetKind.Field,
                    VariableDeclarationAllowedTargets,
                    positionDescription,
                    AttributeTargets.Field
                )
            },
            getCurrentFunction: () -> this.function,
            bindLambdaWithTargetType: (syntax LambdaExpressionSyntax, targetType FunctionTypeSymbol) -> {
                return Lambdas.BindLambdaExpression(syntax, targetType)
            },
            prepareGenericLocalFunctionDeclaration: (syntax VariableDeclarationSyntax) -> {
                return Lambdas.PrepareGenericLocalFunctionDeclaration(syntax)
            },
            checkNonGenericLocalFunctionEnclosingTypeParameterReference: (
                location TextLocation,
                name string,
                literal BoundFunctionLiteralExpression
            ) -> Lambdas.CheckAsyncNonGenericLocalFunctionEnclosingTypeParameterInParameter(location, name, literal),
            bindFunctionLiteralWithSelfDeclaration: (
                literalSyntax FunctionLiteralExpressionSyntax,
                onSignatureBound(FunctionSymbol, FunctionTypeSymbol) -> void
            ) -> {
                return Lambdas.BindFunctionLiteralExpression(
                    literalSyntax,
                    explicitName: nil,
                    onSignatureBound: onSignatureBound
                )
            },
            reconcileGenericLocalFunctionGroupCaptures: (group IReadOnlyList[BoundFunctionLiteralExpression]) -> {
                Lambdas.ReconcileGenericLocalFunctionGroupCaptures(group)
            },
            bindNullCoalescingAssignmentStatement: (
                statement ExpressionStatementSyntax,
                syntax NullCoalescingAssignmentExpressionSyntax
            ) -> {
                return Expressions.BindNullCoalescingAssignmentStatement(
                    statement,
                    syntax,
                    (rhs BoundExpression) -> Statements.CreateExpressionVariableMutationChecker(statement, rhs)
                )
            },
            bindRefArgumentExpression: (refArg RefArgumentExpressionSyntax) ->
            Expressions.BindRefArgumentExpression(refArg, parameter: nil)
        )
        let BindTypeOfExpressionForDeclarations = func(syntax TypeOfExpressionSyntax) BoundExpression {
            return Expressions.BindTypeOfExpression(syntax)
        }
        let BindExpressionForDeclarations = func(syntax ExpressionSyntax) BoundExpression {
            if syntax is RefArgumentExpressionSyntax refArgument {
                return Expressions.BindRefArgumentExpression(refArgument, parameter: nil)
            }
            return Expressions.BindExpression(syntax)
        }
        declarations = DeclarationBinder(
            binderCtx,
            conversions,
            bindExpression: BindExpressionForDeclarations,
            bindTypeClause: BindTypeClause,
            bindReturnTypeClause: (syntax TypeClauseSyntax?, isAsync bool) -> {
                return BindReturnTypeClause(syntax, isAsync)
            },
            bindTypeOfExpression: BindTypeOfExpressionForDeclarations,
            bindArrayCreationExpression: (syntax ArrayCreationExpressionSyntax) -> {
                return Expressions.BindArrayCreationExpression(syntax)
            },
            resolveAccessibility: ResolveAccessibility,
            lookupType: LookupType,
            lookupTypeWithArity: LookupType,
            getEffectiveArgumentClrTypeForOverloadResolution: (t TypeSymbol) -> {
                // Issue #3984: the two DeclarationBinder consumers of this
                // delegate are BOTH applicability probes — they build a
                // `System.Type?[]` for `ClrOverloadResolution` and use it for
                // nothing else — so they need the same erasure ride-throughs
                // every ExpressionBinder probe already gets. The plain
                // `GetEffectiveArgumentClrType` is honest CLR identity and
                // returns null for a type with no CLR backing of its own
                // (`[]T`, `map[K, V]`, `chan[T]`, a symbolic tuple, a
                // same-compilation user type); a `: base(...)` argument of such
                // a type therefore set `argsAllTyped = false` and resolution
                // never ran at all, so GS0214 reported an arity that was in
                // fact present. Ranking on the erased shape is safe because
                // the selected constructor's parameters are re-bound through
                // `Conversion` against the SYMBOLIC parameter type afterwards
                // (see the per-parameter loop in ResolveClrBaseConstructor),
                // exactly as the ExpressionBinder probes re-project their
                // arguments after ranking: the erasure decides what may be
                // examined, never what is accepted.
                return Expressions.GetEffectiveArgumentClrTypeForOverloadResolution(t)
            },
            isAsyncIteratorReturnType: IsAsyncIteratorReturnType,
            isAsyncSequenceReturnType: IsAsyncSequenceReturnType,
            isPrimitiveTypeName: IsPrimitiveTypeName,
            refKindToString: RefKindToString,
            getCurrentFunction: () -> this.function,
            setCurrentFunction: (fn FunctionSymbol?) -> {
                this.function = fn
            },
            overloads: overloads,
            bindInterpolatedStringAsFormattable: (
                syntax InterpolatedStringExpressionSyntax,
                targetType TypeSymbol?
            ) -> {
                return Expressions.BindInterpolatedStringAsFormattable(syntax, targetType)
            }
        )
        expressions = ExpressionBinder(
            binderCtx,
            memberLookup,
            conversions,
            overloads,
            patterns,
            lambdas,
            bindTypeClause: BindTypeClause,
            lookupType: LookupType,
            lookupTypeToken: (identifier SyntaxToken) -> LookupType(identifier, -1),
            resolveClrTypeForGenericArg: ResolveClrTypeForGenericArg,
            reportObsoleteUseIfApplicable: ReportObsoleteUseIfApplicable,
            isAsyncIteratorReturnType: IsAsyncIteratorReturnType,
            getCurrentFunction: () -> this.function,
            bindStatementList: (
                syntax ImmutableArray[StatementSyntax],
                trailing(() -> BoundStatement)?,
                trailingSyntax SyntaxNode?,
                enclosingBlock SyntaxNode?
            ) -> Statements
                .BindStatementList(
                    syntax,
                    trailingStatement: trailing,
                    trailingSyntax: trailingSyntax,
                    enclosingBlock: enclosingBlock
                ),
            bindLocalVariable: (
                identifier SyntaxToken,
                isReadOnly bool,
                type TypeSymbol
            ) -> Declarations.BindVariableDeclaration(identifier, isReadOnly, type),
            bindRichAnonymousObject: BindRichAnonymousObject,
            bindStructuralAdaptation: BindStructuralAdaptation,
            bindNativeProtocolProbe: (location TextLocation, source BoundExpression, target TypeSymbol) ->
            BindNativeProtocolConversion(location, source, target, testOnly: true),
            bindSwitchArmHeader: (
                valueSyntax PatternSyntax,
                guardSyntax ExpressionSyntax?,
                discriminant BoundExpression,
                discriminantStale bool
            ) -> Statements.BindSwitchArmHeader(valueSyntax, guardSyntax, discriminant, discriminantStale),
            reapplySwitchArmHeaderEffects: (
                valueSyntax PatternSyntax,
                guardSyntax ExpressionSyntax?,
                header StatementBinder.SwitchArmHeader
            ) -> Statements.ReapplySwitchArmHeaderEffects(valueSyntax, guardSyntax, header),
            bindAfterLaterArmTests: (bindLaterTests() -> void, fallsThrough bool, bind() -> BoundNode) ->
            Statements.BindAfterLaterArmTests(bindLaterTests, fallsThrough, bind),
            bindDeferrableConditional: (syntax SyntaxNode, deferOnFailure bool, bind() -> BoundExpression) ->
            Statements.BindDeferrableConditional(syntax, deferOnFailure, bind),
            applyShortCircuitOperandEffects: (
                syntax SyntaxNode,
                expression BoundExpression,
                aliases IReadOnlyCollection[VariableSymbol]
            ) -> Statements.ApplyShortCircuitOperandEffects(syntax, expression, aliases),
            classifyIsTestNarrowing: (isExpr BoundIsExpression, aliases IReadOnlyCollection[VariableSymbol]?) ->
            Statements.TryClassifyActiveIsExpressionNarrowing(isExpr, aliases),
            clearAssignedRoots: (
                node BoundNode,
                state Dictionary[AccessPath, TypeSymbol],
                aliases IReadOnlyCollection[VariableSymbol]?
            ) -> Statements.ClearAssignedRootsForConditionOperand(node, state, aliases),
            evolveAliases: (expr BoundExpression, aliases HashSet[VariableSymbol]) ->
            Statements.EvolveCallableAliases(expr, aliases),
            applyExpressionEffects: (
                bound BoundExpression,
                state Dictionary[AccessPath, TypeSymbol],
                beforeAliases HashSet[VariableSymbol],
                alreadyProcessed HashSet[BoundExpression]?,
                exitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]]?,
                commitProcessed bool
            ) -> Statements.ApplyExpressionEffects(
                bound,
                state,
                beforeAliases,
                alreadyProcessed,
                exitAliases,
                commitProcessed
            ),
            recordExpressionNarrowingKill: (frame NarrowingFrame, path AccessPath, type TypeSymbol) ->
            Statements.RecordExpressionNarrowingKill(frame, path, type),
            getCallableAliases: () -> Statements.CaptureExternalCallableAliasesForExpression(),
            setCallableAliases: (aliases HashSet[VariableSymbol]) ->
            Statements.SetExternalCallableAliasesFromExpression(aliases),
            dischargesNullableWidening: (bound BoundExpression, path AccessPath, widenedType TypeSymbol) ->
            Statements.DischargesNullableWidening(bound, path, widenedType),
            classifyConditionNonNullAssignments: (
                condition BoundExpression,
                aliases IReadOnlyCollection[VariableSymbol]?
            ) -> Statements.TryClassifyConditionNonNullAssignments(condition, aliases),
            applySubExpressionEffects: (syntax SyntaxNode?, operand BoundExpression?) ->
            Statements.ApplySubExpressionNarrowingEffects(syntax, operand),
            applyConditionEffectsAndHeaderAliases: (syntax SyntaxNode, condition BoundExpression) ->
            Statements.ApplyConditionEffectsAndHeaderAliases(syntax, condition),
            captureNarrowingSnapshot: () -> Statements.CaptureNarrowingBindSnapshot(),
            restoreNarrowingSnapshot: (snapshot StatementBinder.NarrowingBindSnapshot) ->
            Statements.RestoreNarrowingBindSnapshot(snapshot),
            recordDeferredArgumentSnapshot: (syntax SyntaxNode) -> Statements.RecordDeferredArgumentSnapshot(syntax),
            joinBranchNarrowingSnapshots: (
                whenTrueType TypeSymbol?,
                afterWhenTrue StatementBinder.NarrowingBindSnapshot,
                whenFalseType TypeSymbol?,
                afterWhenFalse StatementBinder.NarrowingBindSnapshot
            ) -> Statements.JoinBranchNarrowingSnapshots(whenTrueType, afterWhenTrue, whenFalseType, afterWhenFalse),
            intersectNarrowingWithSnapshot: (other StatementBinder.NarrowingBindSnapshot) ->
            Statements.IntersectNarrowingWithSnapshot(other),
            verifyCallArgumentsAfterConversions: (
                arguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
                boundCall BoundExpression?,
                rebindCall(() -> BoundExpression)?
            ) -> Statements.VerifyCallArgumentsAfterConversions(arguments, boundCall, rebindCall),
            rebindDeferredArgumentWithSnapshot: (syntax SyntaxNode, bind() -> BoundExpression) ->
            Statements.RebindDeferredArgumentWithSnapshot(
                syntax,
                () -> Expressions.BindInSavedCheckedContext(syntax, bind)
            ),
            applyPendingMultiAssignmentValueSnapshot: (syntax SyntaxNode) ->
            Statements.ApplyPendingMultiAssignmentValueSnapshot(syntax),
            recordExpressionEntryAliases: (expression BoundExpression?, entryAliases HashSet[VariableSymbol]?) ->
            Statements.RecordExpressionEntryAliases(expression, entryAliases),
            recordAppliedBinaryLeft: (binary BoundBinaryExpression, rightEntryAliases HashSet[VariableSymbol]?) ->
            Statements.RecordAppliedBinaryLeft(binary, rightEntryAliases)
        )
        Statements.SetSyncExpressionCallableAliases(
            (aliases IReadOnlyCollection[VariableSymbol]) -> expressions.SyncActiveExpressionCallableAliases(aliases)
        )
        conversions.SetExpressionNarrowingHooks(
            () -> expressions.ExpressionNarrowingVersion,
            (original BoundExpression, converted BoundExpression, beforeVersion int32) ->
            expressions.OnConversionBound(original, converted, beforeVersion),
            (expression BoundExpression) -> expressions.TryGetReboundSibling(expression),
            () -> expressions.EnterTupleConversion(),
            () -> expressions.LeaveTupleConversion(),
            (original BoundExpression, syntax ExpressionSyntax) -> expressions.RebindInSavedScope(original, syntax),
            (syntax SyntaxNode, path AccessPath) -> Statements.WasNarrowedBeforeBackwardJump(syntax, path),
            (declaringType Type?, receiver BoundExpression?) ->
            expressions.IsFamilyAccessibleClrMember(declaringType, receiver)
        )
        // statements/declarations still reference this.expressions through
        // the callbacks above; expressions is wired last so its constructor
        // sees fully-initialized siblings.
        conversions.SetLambdaBinder(
            (syntax LambdaExpressionSyntax, targetType FunctionTypeSymbol, inferReturn bool) ->
            Diagnostics.SuppressDuplicateDiagnosticsIn(
                syntax.Location,
                () -> Lambdas.BindLambdaExpression(syntax, targetType, inferReturnTypeFromBody: inferReturn)
            )
        )
        statements.Overloads = overloads
        statements.Expressions = expressions
        statements.ProbeLoopCaptures = ProbeLoopCaptureBody
        this.function = function
        if function != nil {
            // Pre-compute parameter names once so both instance-member and
            // static-member seeding can defer to parameters (parameter wins
            // on name collision with a sibling static member; the existing
            // instance-vs-parameter precedence — instance pseudo-vars win
            // today via TryDeclareVariable's silent-skip — is preserved
            // verbatim for backward compatibility).
            let paramNames = HashSet[string](
                function.Parameters.Where((p ParameterSymbol) -> !p.IsDiscard).Select((p ParameterSymbol) -> p.Name)
            )
            // `seenMembers` tracks names already consumed by an instance
            // field/property so we can refuse to expose a same-named static
            // member by bare name (instance wins). It is also reused as the
            // de-dup set within the instance-member inheritance walk below.
            let seenMembers = HashSet[string]()
            if function.ThisParameter is {} thisParameter {
                if !thisParameter.IsDiscard {
                    $scope.TryDeclareVariable(thisParameter)
                }
                // ADR-0058 / ADR-0184 / issue #376: EVERY struct instance member's
                // `this` is implicitly `scoped ref` in C#, not just a `ref struct`'s
                // — its REF-safe-context is the method body, so a reference into the
                // receiver's own storage may not be returned. `@UnscopedRef` is the
                // opt-out, and it is now recognised by TYPE IDENTITY off the bound
                // attribute list (ADR-0084 §L5) rather than by matching the
                // annotation's spelling.
                //
                // The two facts are carried on SEPARATE flags on purpose:
                //   * IsScoped restricts the receiver's VALUE-scope
                //     (safe-to-escape) and is read by HasFunctionLocalReferentScope
                //     and RefCapabilities.SelectEscapeArguments, both of which only
                //     ever look at byref-like values — so widening the implicit
                //     `scoped` from `ref struct` receivers to all struct receivers
                //     is behaviour-neutral for an ordinary struct.
                //   * IsUnscopedRefReceiver governs the receiver's REF-scope, which
                //     is what `return ref this.<field>` actually depends on (see
                //     StatementBinder.HasFunctionLocalRefScope). The pre-ADR-0184
                //     code only ever cleared IsScoped, which is why `@UnscopedRef`
                //     changed nothing for a ref return.
                if TypeSymbol.IsByRefLike(function.ReceiverType) ||
                    (function.ReceiverType is StructSymbol and {IsClass: false}) {
                    if function.HasUnscopedRef {
                        function.ThisParameter!!.IsUnscopedRefReceiver = true
                    } else {
                        function.ThisParameter!!.IsScoped = true
                    }
                }
                // Phase 3.B.3 sub-step 2b: expose each field on the receiver
                // as a bare name inside the method body. Field access lowers
                // to `this.<field>` at name resolution time.
                // Sub-step 3: walk inheritance chain so inherited fields are
                // also accessible via bare name. Derived shadowing wins.
                if function.ReceiverType is StructSymbol receiverStruct {
                    for t in receiverStruct.GetHierarchy() {
                        if !t.Fields.IsDefaultOrEmpty {
                            for fld in t.Fields {
                                // Issue #1240: a method/constructor parameter named
                                // like an instance field shadows that field for bare
                                // (unqualified) access — matching C# semantics and the
                                // parameter > instance member > static member precedence
                                // already enforced for static members below. The field
                                // remains reachable as `this.<field>`. Without this
                                // guard the field's pseudo-variable is seeded first and
                                // TryDeclareVariable silently drops the later parameter,
                                // so the parameter is wrongly ignored.
                                if paramNames.Contains(fld.Name) {
                                    continue
                                }
                                // Issue #2060 (follow-up to #2044): `private` is
                                // not inherited (unlike `protected`), but the
                                // pseudo-variable is still declared here for an
                                // inherited private field so bare-name access
                                // resolves to it — BindVariableReference then
                                // runs it through AccessibilityChecker.IsAccessible
                                // and reports GS0472, instead of silently
                                // dropping the name (which used to surface as a
                                // misleading "undefined variable").
                                if seenMembers.Add(fld.Name) {
                                    $scope.TryDeclareVariable(
                                        ImplicitFieldVariableSymbol(function.ThisParameter!!, t, fld)
                                    )
                                }
                            }
                        }
                        if !t.Properties.IsDefaultOrEmpty {
                            for prop in t.Properties {
                                // ADR-0118 / issue #944: an indexer member has the
                                // CLR name `Item` but is not accessible by bare name —
                                // it is reached only through `this[i]` index access.
                                if prop.IsIndexer || prop.HasExplicitInterfaceClause {
                                    continue
                                }
                                // Issue #1240: a parameter named like an instance
                                // property shadows that property for bare access; the
                                // property stays reachable as `this.<property>`.
                                if paramNames.Contains(prop.Name) {
                                    continue
                                }
                                // Issue #2044: a base class's private property must
                                // not be exposed as a bare name inside a derived
                                // type's methods (private is not inherited).
                                if prop.Accessibility == Accessibility.Private &&
                                    !object.ReferenceEquals(t, receiverStruct) {
                                    continue
                                }
                                if seenMembers.Add(prop.Name) {
                                    $scope.TryDeclareVariable(
                                        ImplicitPropertyVariableSymbol(function.ThisParameter!!, t, prop)
                                    )
                                }
                            }
                        }
                        // Issue #1213 / #1221: expose a field-like event of the
                        // receiver type *or any base class* as a bare name inside
                        // method bodies, bound to the event's backing delegate
                        // field. This lets the canonical raise pattern
                        // `MyEvent?.Invoke(args)` resolve, exactly as C# compiles
                        // it to a read of the backing field. Issue #1213 enabled
                        // this for the declaring type; issue #1221 extends it to
                        // derived types so an inherited event can be raised from a
                        // derived class (the inheritance walk binds to the base
                        // type `t` that declares the field). A bare
                        // `MyEvent += handler` still routes to the event-
                        // subscription path, which is checked first in
                        // BindBareEventOrCompoundAssignment.
                        if !t.Events.IsDefaultOrEmpty {
                            for evt in t.Events {
                                if evt.IsFieldLike &&
                                    !evt.HasExplicitInterfaceClause &&
                                    evt.BackingField != nil &&
                                    !paramNames.Contains(evt.Name) &&
                                    seenMembers.Add(evt.Name) {
                                    $scope.TryDeclareVariable(
                                        ImplicitFieldVariableSymbol(function.ThisParameter!!, t, evt.BackingField!!)
                                    )
                                }
                            }
                        }
                    }
                }
            }
            // Issue #261 / ADR-0053: expose sibling static fields and static
            // properties of the enclosing user type as bare names inside both
            // shared method bodies AND instance method bodies, so that
            //
            //     class Counter {
            //         shared { prop CallCount int32 }
            //         func Bump() { CallCount += 1 }    // bare access OK
            //     }
            //
            // Resolve lexical owners from the innermost type outward (#5262).
            // Keep each member's declaring owner and do not inherit static members.
            //
            // Shadowing precedence (enforced by paramNames/seenMembers):
            //   parameter > instance member > static member.
            let lexicalOwner = function.StaticOwnerType ?? function.ReceiverType
            // Reserve hidden names too. A nearer member hides every farther lexical candidate.
            for var owner = lexicalOwner; owner != nil; owner = owner!!.ContainingType {
                let isOuterOwner = !object.ReferenceEquals(owner, lexicalOwner)
                if owner is InterfaceSymbol ownerInterface {
                    for field in ownerInterface.StaticFields.Concat(ownerInterface.ConstFields) {
                        if paramNames.Contains(field.Name) ||
                            !seenMembers.Add(field.Name) ||
                            (
                                isOuterOwner &&
                                    !object.ReferenceEquals(
                                        memberLookup.FindLexicalMemberOwner(lexicalOwner!!, field.Name),
                                        ownerInterface
                                    )
                            ) {
                            continue
                        }
                        $scope.TryDeclareVariable(ImplicitStaticFieldVariableSymbol(ownerInterface, field))
                    }
                }
                if owner is not StructSymbol ownerStruct {
                    continue
                }
                if !ownerStruct.StaticFields.IsDefaultOrEmpty {
                    for fld in ownerStruct.StaticFields {
                        if paramNames.Contains(fld.Name) ||
                            !seenMembers.Add(fld.Name) ||
                            (
                                isOuterOwner &&
                                    !object.ReferenceEquals(
                                        memberLookup.FindLexicalMemberOwner(lexicalOwner!!, fld.Name),
                                        ownerStruct
                                    )
                            ) {
                            continue
                        }
                        $scope.TryDeclareVariable(ImplicitStaticFieldVariableSymbol(ownerStruct, fld))
                    }
                }
                // Issue #948: const fields are static for bare-name resolution
                // inside the declaring type's members. Their reads are inlined
                // as the compile-time constant value by the emitter/interpreter.
                if !ownerStruct.ConstFields.IsDefaultOrEmpty {
                    for fld in ownerStruct.ConstFields {
                        if paramNames.Contains(fld.Name) ||
                            !seenMembers.Add(fld.Name) ||
                            (
                                isOuterOwner &&
                                    !object.ReferenceEquals(
                                        memberLookup.FindLexicalMemberOwner(lexicalOwner!!, fld.Name),
                                        ownerStruct
                                    )
                            ) {
                            continue
                        }
                        $scope.TryDeclareVariable(ImplicitStaticFieldVariableSymbol(ownerStruct, fld))
                    }
                }
                if !ownerStruct.StaticProperties.IsDefaultOrEmpty {
                    for prop in ownerStruct.StaticProperties {
                        if prop.HasExplicitInterfaceClause ||
                            paramNames.Contains(prop.Name) ||
                            !seenMembers.Add(prop.Name) ||
                            (
                                isOuterOwner &&
                                    !object.ReferenceEquals(
                                        memberLookup.FindLexicalMemberOwner(lexicalOwner!!, prop.Name),
                                        ownerStruct
                                    )
                            ) {
                            continue
                        }
                        $scope.TryDeclareVariable(ImplicitStaticPropertyVariableSymbol(ownerStruct, prop))
                    }
                }
                // Issue #3907 / #3911: expose a field-like STATIC event of the
                // enclosing type as a bare name, bound to its backing delegate
                // field — the exact static counterpart of the instance
                // exposure above (issues #1213 / #1221), and what makes the
                // canonical raise pattern
                //
                //     shared { event Ticked EventHandler? }
                //     shared func Raise() { Ticked?(nil, EventArgs.Empty) }
                //
                // resolve, precisely as C# compiles a field-like event access
                // inside its declaring type to a read of the backing field.
                //
                // Static events were fully implemented by issue #263 —
                // declaration, accessor emission with the #256
                // Interlocked.CompareExchange loop, EventDef/MethodSemantics
                // metadata, and `Type.Event += handler` subscription all work.
                // This ONE lookup step was the omission, so a static event
                // could be declared and subscribed to but never read or raised.
                // ADR-0052's "Static events on user types" follow-up entry is
                // amended accordingly.
                //
                // A bare `Ticked += handler`
                // still routes to the event-subscription path, which
                // BindBareEventOrCompoundAssignment checks before it consults
                // this variable.
                if !ownerStruct.StaticEvents.IsDefaultOrEmpty {
                    for evt in ownerStruct.StaticEvents {
                        if !evt.IsFieldLike ||
                            evt.HasExplicitInterfaceClause ||
                            evt.BackingField == nil ||
                            paramNames.Contains(evt.Name) ||
                            !seenMembers.Add(evt.Name) ||
                            (
                                isOuterOwner &&
                                    !object.ReferenceEquals(
                                        memberLookup.FindLexicalMemberOwner(lexicalOwner!!, evt.Name),
                                        ownerStruct
                                    )
                            ) {
                            continue
                        }
                        $scope.TryDeclareVariable(ImplicitStaticFieldVariableSymbol(ownerStruct, evt.BackingField!!))
                    }
                }
            }
            for p in function.Parameters {
                if object.ReferenceEquals(p, function.ThisParameter) {
                    continue
                }
                // Issue #1262: a discard parameter (`_`) is non-referenceable —
                // it occupies a positional slot in the signature but is not
                // added to the body's lookup scope, so `_` does not resolve to
                // a parameter and repeated `_` parameters never collide.
                if p.IsDiscard {
                    continue
                }
                $scope.TryDeclareVariable(p)
            }
            // Phase 4.1 / ADR-0020: expose declared generic type parameters
            // when binding the function body so that `T` resolves inside the
            // body to the TypeParameterSymbol. Issue #312: a method may carry
            // both the enclosing type's type parameters (when it is a member of
            // a generic class or interface) and its own method-level type parameters; seed
            // the full enclosing type chain first, then the method's own so
            // each inner scope shadows outer names on collision.
            let enclosingGenericOwner = function.ReceiverType ?? function.StaticOwnerType
            let outerTypeParams = if enclosingGenericOwner == nil {
                ImmutableArray[TypeParameterSymbol].Empty
            } else {
                StructSymbol.CollectEnclosingTypeParameters(enclosingGenericOwner)
            }
            let ownerTypeParams = switch enclosingGenericOwner {
                case owner is StructSymbol: (owner.Definition ?? owner).TypeParameters
                case owner is InterfaceSymbol: (owner.Definition ?? owner).TypeParameters
                default: ImmutableArray[TypeParameterSymbol].Empty
            }
            if !outerTypeParams.IsDefaultOrEmpty || !ownerTypeParams.IsDefaultOrEmpty || function.IsGeneric {
                this.binderCtx.CurrentTypeParameters = Dictionary[string, TypeParameterSymbol]()
                for tp in outerTypeParams {
                    binderCtx.CurrentTypeParameters!![tp.Name] = tp
                }
                for tp in ownerTypeParams {
                    binderCtx.CurrentTypeParameters!![tp.Name] = tp
                }
                for tp in function.TypeParameters {
                    binderCtx.CurrentTypeParameters!![tp.Name] = tp
                }
            }
        }
    }

    // The seven sub-binders above are mutually referential (e.g. `expressions`
    // needs `conversions`, `conversions` needs `expressions`), so the
    // constructor wires each one's dependencies as closures over the
    // still-unassigned sibling fields — every closure is stored, not invoked,
    // and none of them runs until construction has fully completed (the rest
    // of the constructor after the wiring block only seeds `scope`, which
    // never calls back into a sub-binder). Reading a not-yet-assigned field
    // directly inside the SAME constructor makes the compiler's flow analysis
    // treat it as "maybe null" at that lexical point even though its declared
    // type is non-nullable and it is always non-null once this constructor
    // returns. The property accessors below exist only to break that
    // constructor-local flow tracking: as ordinary members (not the
    // constructor body performing the phased assignment) they see each field
    // solely through its declared, non-nullable type. Use these accessors —
    // not the bare field — from inside the wiring closures above.
    private prop Conversions ConversionClassifier -> conversions

    private prop Overloads OverloadResolver -> overloads
    private prop Patterns PatternBinder -> patterns
    private prop Lambdas LambdaBinder -> lambdas
    private prop Statements StatementBinder -> statements
    private prop Declarations DeclarationBinder -> declarations
    private prop Expressions ExpressionBinder -> expressions

    /// Gets the diagnostics bag.
    prop Diagnostics DiagnosticBag -> binderCtx.Diagnostics

    private prop $scope BoundScope {
        get -> binderCtx.RootScope
        set -> this.binderCtx.RootScope = value
    }

    private func BindRichAnonymousObject(
        syntax AnonymousClassExpressionSyntax,
        classSymbol StructSymbol
    ) BoundExpression {
        let plans = $scope.GetRichAnonymousObjectPlans()
        let planKey = RichAnonymousObjectBindingKey(classSymbol, function)
        if !plans.TryGetValue(planKey, out var existing) {
            let _ = $scope.GetLatestRichAnonymousObjectPlans().TryGetValue(classSymbol, out existing)
        }
        // Rebind methods that require synthesized types and bodies from the current binding.
        if existing != nil &&
            !classSymbol.Methods.Any(
                (method FunctionSymbol) -> method.Declaration?.Body is {} body && ContainsSyntheticBodySideEffects(body)
            ) {
            return BindRichAnonymousObjectFromPlan(syntax, classSymbol, existing)
        }
        let (outerToClassTypeParameters, classToOuterTypeParameters) = BuildRichTypeParameterMaps(classSymbol)
        let snapshotFields = ImmutableArray.CreateBuilder[FieldSymbol]()
        let snapshotParameters = ImmutableArray.CreateBuilder[ParameterSymbol]()
        let snapshotArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        for member in syntax.Members.OfType[AnonymousClassMemberInitializerSyntax]() {
            let declaredType TypeSymbol? = if member.TypeClause == nil {
                default(TypeSymbol?)
            } else {
                BindTypeClause(member.TypeClause)
            }
            var value = if declaredType == nil {
                Expressions.BindExpression(member.Value)
            } else {
                Expressions.BindExpression(member.Value, declaredType)
            }
            if declaredType == nil {
                if value is not BoundErrorExpression && value.Type is TupleTypeSymbol{HasNilElement: true} {
                    value = Conversions.BindConversion(
                        member.Value.Location,
                        value,
                        TupleTypeSymbol.ResolveNilElements(value.Type)
                    )
                }
                let materializedFieldType = TypeSymbol.MaterializeNeverFunctionReturns(value.Type)
                if !object.ReferenceEquals(materializedFieldType, value.Type) {
                    value = Conversions.BindConversion(member.Value.Location, value, materializedFieldType)
                }
            }
            if value is BoundErrorExpression ||
                value.Type == TypeSymbol.Null ||
                value.Type == TypeSymbol.Void ||
                (declaredType == nil && TypeSymbol.ContainsNeverType(value.Type)) {
                if declaredType == nil {
                    Diagnostics.ReportRichAnonymousFieldInference(
                        member.Identifier.Location,
                        member.Identifier.ValueText
                    )
                }
                return BoundErrorExpression(syntax)
            }
            if ManagedReferenceOrigins.IsScopedHandle(value) {
                Diagnostics.ReportManagedReference(
                    member.Value.Location,
                    "a scoped managed handle cannot be stored in rich anonymous field '${member.Identifier.ValueText}'"
                )
                return BoundErrorExpression(syntax)
            }
            if value is BoundVariableExpression receiverValue &&
                (receiverValue.Variable is ParameterSymbol and {IsReceiverParameter: true}) &&
                value.Type.IsValueType {
                Diagnostics.ReportManagedReference(
                    member.Value.Location,
                    "a borrowed struct receiver cannot be captured; copy it to an ordinary local before the rich object"
                )
                return BoundErrorExpression(syntax)
            }
            let fieldType = declaredType ?? value.Type
            if TypeSymbol.IsByRefLike(fieldType) ||
                (fieldType is ByRefTypeSymbol or PointerTypeSymbol or FunctionPointerTypeSymbol) {
                Diagnostics.ReportByRefLikeEscape(
                    member.Identifier.Location,
                    fieldType,
                    "be stored in rich anonymous field '${member.Identifier.ValueText}'"
                )
                return BoundErrorExpression(syntax)
            }
            let definitionFieldType = SubstituteRichType(fieldType, outerToClassTypeParameters)
            var field FieldSymbol? = classSymbol.Fields.FirstOrDefault(
                (candidate FieldSymbol) -> candidate.Name == member.Identifier.ValueText
            )
            if field == nil {
                field = FieldSymbol(
                    member.Identifier.ValueText,
                    definitionFieldType,
                    Accessibility.Public,
                    isReadOnly: member.LetOrVarKeyword!!.Kind == SyntaxKind.LetKeyword,
                    declaration: member
                )
            } else {
                field.SetRichAnonymousType(definitionFieldType)
            }
            snapshotFields.Add(field)
            snapshotParameters.Add(ParameterSymbol(field.Name, field.Type, declaringSyntax: member.Identifier))
            snapshotArguments.Add(value)
        }
        let baseArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        for argument in syntax.BaseConstructorArguments {
            let boundArgument = Expressions.BindExpression(argument)
            if ManagedReferenceOrigins.IsScopedHandle(boundArgument) {
                Diagnostics.ReportManagedReference(
                    argument.Location,
                    "a scoped managed handle cannot be retained as a rich-object base argument"
                )
                return BoundErrorExpression(syntax)
            }
            if boundArgument is BoundVariableExpression receiverArgument &&
                (receiverArgument.Variable is ParameterSymbol and {IsReceiverParameter: true}) &&
                boundArgument.Type.IsValueType {
                Diagnostics.ReportManagedReference(
                    argument.Location,
                    "a borrowed struct receiver cannot be retained as a rich-object base argument; copy it first"
                )
                return BoundErrorExpression(syntax)
            }
            baseArguments.Add(boundArgument)
        }
        var baseInitializer BaseConstructorInitializer? = nil
        if syntax.HasBaseType {
            let hasExplicitBaseArgs = syntax.BaseConstructorOpenParenthesisToken != nil
            let baseArgSyntax((int32) -> ExpressionSyntax)? = if hasExplicitBaseArgs {
                (i int32) -> syntax.BaseConstructorArguments[i]
            } else {
                default(((int32) -> ExpressionSyntax)?)
            }
            baseInitializer = declarations.ResolveRichAnonymousBaseConstructor(
                classSymbol,
                baseArguments.ToImmutable(),
                syntax.BaseConstructorOpenParenthesisToken?.Location ??
                    syntax.BaseTypeClause?.Location ??
                    syntax.Location,
                baseArgSyntax,
                substituteCallerInfo: hasExplicitBaseArgs
            )
        }
        let baseFields = ImmutableArray.CreateBuilder[FieldSymbol]()
        let baseParameters = ImmutableArray.CreateBuilder[ParameterSymbol]()
        if baseInitializer != nil {
            let forwarded = ImmutableArray.CreateBuilder[BoundExpression](baseInitializer.Arguments.Length)
            for var i = 0; i < baseInitializer.Arguments.Length; i++ {
                let argument = baseInitializer.Arguments[i]
                if IsUnsupportedRichBaseArgument(baseInitializer, i, argument.Type) {
                    Diagnostics.ReportManagedReference(
                        if i < syntax.BaseConstructorArguments.Count {
                            syntax.BaseConstructorArguments[i].Location
                        } else {
                            syntax.Location
                        },
                        "ref, pointer, and ref-like base-constructor arguments cannot be retained by a rich anonymous object"
                    )
                    return BoundErrorExpression(syntax)
                }
                let definitionArgumentType = SubstituteRichType(argument.Type, outerToClassTypeParameters)
                let field = FieldSymbol("<>base$i", definitionArgumentType, Accessibility.Private, isReadOnly: true)
                let parameter = ParameterSymbol(field.Name, definitionArgumentType)
                baseFields.Add(field)
                baseParameters.Add(parameter)
                forwarded.Add(BoundVariableExpression(syntax, parameter))
            }
            classSymbol.SetBaseConstructorInitializer(baseInitializer.WithArguments(forwarded.MoveToImmutable()))
        }
        classSymbol.SetInstanceFieldsAndPrimaryConstructorParameters(
            baseFields.Concat(snapshotFields).ToImmutableArray(),
            baseParameters.Concat(snapshotParameters).ToImmutableArray()
        )
        let methodBodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
        let methodDiagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
        let methodUseSites = ImmutableArray.CreateBuilder[PendingUseSite]()
        for method in classSymbol.Methods {
            if method.IsAbstract || method.Declaration?.Body == nil {
                continue
            }
            let bindingMethod = CreateRichBindingMethod(method, classToOuterTypeParameters, out var bindingParameterMap)
            let child = Binder($scope, bindingMethod)
            child.binderCtx.FunctionContainsUserGotoOrLabel = StatementBinder.ContainsUserGotoOrLabel(
                method.Declaration!!.Body,
                child.$scope.ConditionalCompilation
            )
            let body = child.statements.BindBlockStatement(method.Declaration!!.Body!!)
            // ADR-0225: a label after the cut of an open body can still resolve a goto.
            let labelsPushed = child.Diagnostics.PushPremiseIf(
                PrefixBindingContext.IsOpen(method.Declaration!!.Body),
                PrefixPremise.RestOfBody
            )
            child.statements.FinalizeUserLabels()
            child.Diagnostics.PopPremiseIf(labelsPushed)
            child.CollectAttributeUseSites()
            child.CollectExpressionUseSites()
            methodUseSites.AddRange(child.pendingUseSites)
            var lowered = Lowerer.Lower(body, classSymbol, $scope.References)
            StatementBinder.ValidateRefReturnEscapes(
                body,
                lowered.PreEmitAnalysisBody ?? lowered,
                bindingMethod,
                child.Diagnostics
            )
            if bindingParameterMap.Count > 0 {
                let rebound = cast[BoundBlockStatement](
                    RichBindingParameterRewriter(bindingParameterMap).RewriteStatement(lowered)
                )
                BodyFacts.PreserveContainsYield(lowered, rebound)
                lowered = rebound
            }
            if method.Type != TypeSymbol.Void &&
                !IsIteratorReturnType(method.Type) &&
                !child.statements.HasInvalidUserGoto &&
                !ControlFlowGraph.AllPathsReturn(lowered) {
                let pushed = child.Diagnostics.PushPremiseIf(
                    PrefixBindingContext.IsOpen(method.Declaration!!.Body),
                    PrefixPremise.RestOfBody
                )
                child.Diagnostics.ReportAllPathsMustReturn(method.Declaration!!.Identifier.Location)
                child.Diagnostics.PopPremiseIf(pushed)
            }
            AnalyzeFunctionBody(body, lowered, method, child.Diagnostics, child.binderCtx.References)
            let bodyDiagnostics = child.Diagnostics.ToImmutableArray()
            Diagnostics.AddRange(bodyDiagnostics)
            methodDiagnostics.AddRange(bodyDiagnostics)
            methodBodies[method] = lowered
        }
        let captures = RichAnonymousCaptureCollector.Collect(methodBodies)
        let captureFields = ImmutableArray.CreateBuilder[FieldSymbol]()
        let captureParameters = ImmutableArray.CreateBuilder[ParameterSymbol]()
        let captureArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        let captureDescriptors = ImmutableArray.CreateBuilder[(Name string, IsMutable bool, Field FieldSymbol)]()
        let captureMap = Dictionary[VariableSymbol, RichAnonymousCapture]()
        var captureIndex = 0
        for variable in captures {
            if variable is GlobalVariableSymbol {
                continue
            }
            let borrowedReason string? = switch variable {
                case ParameterSymbol{IsReceiverParameter: true} receiver when receiver
                    .Type
                    .IsValueType: "a borrowed struct receiver cannot be captured by a rich anonymous object; copy it first"
                case parameterSymbol is ParameterSymbol when parameterSymbol.RefKind != RefKind.None: "ref, in, and out parameters cannot be captured by a rich anonymous object; copy a scalar value or retain an explicit managed handle"
                case localVariableSymbol is LocalVariableSymbol when localVariableSymbol.RefKind != RefKind.None: "ref and ref readonly locals cannot be captured by a rich anonymous object; retain an explicit managed handle instead"
                default: default(string?)
            }
            if borrowedReason != nil {
                Diagnostics.ReportManagedReference(
                    variable.DeclaringSyntax?.Location ?? syntax.Location,
                    borrowedReason
                )
                return BoundErrorExpression(syntax)
            }
            if ManagedReferenceOrigins.IsScopedHandle(variable) {
                Diagnostics.ReportManagedReference(
                    variable.DeclaringSyntax?.Location ?? syntax.Location,
                    "a scoped managed handle cannot be captured by a rich anonymous object"
                )
                return BoundErrorExpression(syntax)
            }
            if TypeSymbol.IsByRefLike(variable.Type) ||
                (variable.Type is ByRefTypeSymbol or PointerTypeSymbol or FunctionPointerTypeSymbol) {
                Diagnostics.ReportByRefLikeEscape(
                    variable.DeclaringSyntax?.Location ?? syntax.Location,
                    variable.Type,
                    "be captured by a rich anonymous object"
                )
                return BoundErrorExpression(syntax)
            }
            let mutable = !variable.IsReadOnly
            var storedType = SubstituteRichType(variable.Type, outerToClassTypeParameters)
            var argument BoundExpression = BoundVariableExpression(syntax, variable)
            if mutable {
                if ManagedReferenceOrigins.Rejection(argument) is {} reason {
                    Diagnostics.ReportManagedReference(variable.DeclaringSyntax?.Location ?? syntax.Location, reason)
                    return BoundErrorExpression(syntax)
                }
                if !ManagedReferenceTypes.TryResolveDefinition(
                    $scope.References!!,
                    readOnly: false,
                    out var definition
                ) {
                    Diagnostics.ReportManagedReference(
                        syntax.Location,
                        "reference the matching Gsharp.Runtime.Values runtime"
                    )
                    return BoundErrorExpression(syntax)
                }
                storedType = ManagedReferenceTypes.Construct(definition, storedType, $scope.References!!)
                let argumentType = ManagedReferenceTypes.Construct(definition, variable.Type, $scope.References!!)
                argument = BoundManagedReferenceExpression(
                    syntax,
                    ManagedReferenceOrigins.PrepareAliases(argument, $scope.References!!),
                    argumentType,
                    readOnly: false,
                    retainForCapture: true
                )
            }
            let field = FieldSymbol(
                "<>capture${captureIndex++}_${variable.Name}",
                storedType,
                Accessibility.Private,
                isReadOnly: true
            )
            let parameter = ParameterSymbol(field.Name, storedType)
            captureFields.Add(field)
            captureParameters.Add(parameter)
            captureArguments.Add(argument)
            captureDescriptors.Add((variable.Name, mutable, field))
            captureMap.Add(variable, RichAnonymousCapture(field, mutable))
        }
        if syntax.IsData && captureMap.Count > 0 {
            Diagnostics.ReportManagedReference(
                syntax.Location,
                "capturing rich data objects require a separate value/equality design; use a plain rich object"
            )
            return BoundErrorExpression(syntax)
        }
        if captureMap.Count > 0 {
            for pair in methodBodies.ToArray() {
                let rewritten = cast[BoundBlockStatement](
                    RichAnonymousCaptureRewriter(classSymbol, pair.Key, captureMap).RewriteStatement(pair.Value)
                )
                BodyFacts.PreserveContainsYield(pair.Value, rewritten)
                methodBodies[pair.Key] = rewritten
            }
        }
        let fields = captureFields.Concat(baseFields).Concat(snapshotFields).ToImmutableArray()
        let parameters = captureParameters.Concat(baseParameters).Concat(snapshotParameters).ToImmutableArray()
        classSymbol.SetInstanceFieldsAndPrimaryConstructorParameters(fields, parameters)
        let arguments = captureArguments
            .Concat(baseInitializer?.Arguments ?? ImmutableArray[BoundExpression].Empty)
            .Concat(snapshotArguments)
            .ToImmutableArray()
        let referencedTypes = fields
            .Select((field FieldSymbol) -> field.Type)
            .Concat(parameters.Select((parameter ParameterSymbol) -> parameter.Type))
            .Concat(
                classSymbol.Methods.SelectMany(
                    (method FunctionSymbol) -> method
                        .Parameters
                        .Select((parameter ParameterSymbol) -> parameter.Type)
                        .Append(method.Type)
                )
            )
            .Concat(classSymbol.Interfaces.Cast[TypeSymbol]())
        let ownMethodTypeParameters = classSymbol
            .Methods
            .SelectMany(
                func(method FunctionSymbol) IEnumerable[TypeParameterSymbol] {
                    return method.TypeParameters
                }
            )
            .ToHashSet(ReferenceEqualityComparer.Instance)
        let referencedTypeParameters = SynthesizedClosureReifier
            .CollectOrdered(referencedTypes)
            .Where((parameter TypeParameterSymbol) -> !ownMethodTypeParameters.Contains(parameter))
            .ToImmutableArray()
        let constructedType = ConstructRichAnonymousObjectType(
            classSymbol,
            classToOuterTypeParameters,
            referencedTypeParameters
        )
        UpdateInferredRichAnonymousReturn(syntax, classSymbol, constructedType)
        let plan = RichAnonymousObjectPlan(
            captureDescriptors.ToImmutable(),
            referencedTypeParameters,
            methodBodies,
            methodDiagnostics.ToImmutable(),
            methodUseSites.ToImmutable()
        )
        plans[planKey] = plan
        $scope.GetLatestRichAnonymousObjectPlans()[classSymbol] = plan
        return BoundConstructorCallExpression(syntax, constructedType, arguments){RichObjectPlan = plan}
    }

    private func BindRichAnonymousObjectFromPlan(
        syntax AnonymousClassExpressionSyntax,
        classSymbol StructSymbol,
        plan RichAnonymousObjectPlan
    ) BoundExpression {
        Diagnostics.AddRange(plan.MethodDiagnostics)
        let (_, classToOuterTypeParameters) = BuildRichTypeParameterMaps(classSymbol)
        let snapshotArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        for member in syntax.Members.OfType[AnonymousClassMemberInitializerSyntax]() {
            let declaredType TypeSymbol? = if member.TypeClause == nil {
                default(TypeSymbol?)
            } else {
                BindTypeClause(member.TypeClause)
            }
            var value = if declaredType == nil {
                Expressions.BindExpression(member.Value)
            } else {
                Expressions.BindExpression(member.Value, declaredType)
            }
            if declaredType == nil {
                if value is not BoundErrorExpression && value.Type is TupleTypeSymbol{HasNilElement: true} {
                    value = Conversions.BindConversion(
                        member.Value.Location,
                        value,
                        TupleTypeSymbol.ResolveNilElements(value.Type)
                    )
                }
                let materializedFieldType = TypeSymbol.MaterializeNeverFunctionReturns(value.Type)
                if !object.ReferenceEquals(materializedFieldType, value.Type) {
                    value = Conversions.BindConversion(member.Value.Location, value, materializedFieldType)
                }
            }
            if value is BoundErrorExpression {
                return BoundErrorExpression(syntax)
            }
            snapshotArguments.Add(value)
        }
        let baseArguments = ImmutableArray.CreateBuilder[BoundExpression]()
        for argument in syntax.BaseConstructorArguments {
            let boundArgument = Expressions.BindExpression(argument)
            if boundArgument is BoundErrorExpression {
                return BoundErrorExpression(syntax)
            }
            baseArguments.Add(boundArgument)
        }
        var baseInitializer BaseConstructorInitializer? = nil
        if syntax.HasBaseType {
            let hasExplicitBaseArgs = syntax.BaseConstructorOpenParenthesisToken != nil
            let baseArgSyntax((int32) -> ExpressionSyntax)? = if hasExplicitBaseArgs {
                (i int32) -> syntax.BaseConstructorArguments[i]
            } else {
                default(((int32) -> ExpressionSyntax)?)
            }
            baseInitializer = declarations.ResolveRichAnonymousBaseConstructor(
                classSymbol,
                baseArguments.ToImmutable(),
                syntax.BaseConstructorOpenParenthesisToken?.Location ??
                    syntax.BaseTypeClause?.Location ??
                    syntax.Location,
                baseArgSyntax,
                substituteCallerInfo: hasExplicitBaseArgs
            )
        }
        let captureArguments = ImmutableArray.CreateBuilder[BoundExpression](plan.CaptureDescriptors.Length)
        for descriptor in plan.CaptureDescriptors {
            let variable VariableSymbol? = $scope.TryLookupSymbol(descriptor.Name) as VariableSymbol
            if variable == nil {
                return BoundErrorExpression(syntax)
            }
            var argument BoundExpression = BoundVariableExpression(syntax, variable)
            if descriptor.IsMutable {
                if !ManagedReferenceTypes.TryResolveDefinition(
                    $scope.References!!,
                    readOnly: false,
                    out var definition
                ) {
                    return BoundErrorExpression(syntax)
                }
                let argumentType = ManagedReferenceTypes.Construct(definition, variable.Type, $scope.References!!)
                argument = BoundManagedReferenceExpression(
                    syntax,
                    ManagedReferenceOrigins.PrepareAliases(argument, $scope.References!!),
                    argumentType,
                    readOnly: false,
                    retainForCapture: true
                )
            }
            captureArguments.Add(argument)
        }
        let arguments = captureArguments
            .Concat(baseInitializer?.Arguments ?? baseArguments.ToImmutable())
            .Concat(snapshotArguments)
            .ToImmutableArray()
        let constructedType = ConstructRichAnonymousObjectType(
            classSymbol,
            classToOuterTypeParameters,
            plan.ReferencedTypeParameters
        )
        UpdateInferredRichAnonymousReturn(syntax, classSymbol, constructedType)
        $scope.GetRichAnonymousObjectPlans()[RichAnonymousObjectBindingKey(classSymbol, function)] = plan
        return BoundConstructorCallExpression(syntax, constructedType, arguments){RichObjectPlan = plan}
    }

    private func ConstructRichAnonymousObjectType(
        classSymbol StructSymbol,
        classToOuterTypeParameters Dictionary[TypeParameterSymbol, TypeSymbol],
        referencedTypeParameters ImmutableArray[TypeParameterSymbol]
    ) StructSymbol {
        let shellTypeParameterCount = classSymbol.Declaration?.RichAnonymousShellTypeParameterCount ??
            classSymbol.TypeParameters.Length
        let shellTypeParameters = classSymbol.TypeParameters.Take(shellTypeParameterCount).ToImmutableArray()
        if !shellTypeParameters.IsDefaultOrEmpty && classToOuterTypeParameters.Count == shellTypeParameters.Length {
            let argumentsForConstruction = shellTypeParameters
                .Select((parameter TypeParameterSymbol) -> classToOuterTypeParameters[parameter])
                .ToImmutableArray()
            let shellParameters = shellTypeParameters.ToHashSet(ReferenceEqualityComparer.Instance)
            let appendedParameters = referencedTypeParameters
                .Where((parameter TypeParameterSymbol) -> !shellParameters.Contains(parameter))
                .ToImmutableArray()
            if !classSymbol.ReifiedFromTypeParameters.IsDefaultOrEmpty {
                return StructSymbol.Construct(
                    classSymbol,
                    argumentsForConstruction.AddRange(classSymbol.ReifiedFromTypeParameters.Cast[TypeSymbol]()),
                    $scope.References!!.MapClrTypeToReferences
                )!!
            }
            if !appendedParameters.IsDefaultOrEmpty {
                return SynthesizedClosureReifier.ReifyAppending(
                    classSymbol,
                    argumentsForConstruction,
                    appendedParameters,
                    $scope.References!!.MapClrTypeToReferences
                )
            }
            return StructSymbol.Construct(
                classSymbol,
                argumentsForConstruction,
                $scope.References!!.MapClrTypeToReferences
            )!!
        }
        return if referencedTypeParameters.IsDefaultOrEmpty {
            classSymbol
        } else if !classSymbol.ReifiedFromTypeParameters.IsDefaultOrEmpty {
            StructSymbol.Construct(
                classSymbol,
                classSymbol.ReifiedFromTypeParameters.Cast[TypeSymbol]().ToImmutableArray(),
                $scope.References!!.MapClrTypeToReferences
            )!!
        } else {
            SynthesizedClosureReifier.Reify(
                classSymbol,
                referencedTypeParameters,
                $scope.References!!.MapClrTypeToReferences
            )
        }
    }

    private func UpdateInferredRichAnonymousReturn(
        syntax AnonymousClassExpressionSyntax,
        classSymbol StructSymbol,
        constructedType StructSymbol
    ) {
        if function?.Type is StructSymbol inferredReturn &&
            (
                object.ReferenceEquals(inferredReturn, classSymbol) ||
                    object.ReferenceEquals(inferredReturn.Definition, classSymbol)
            ) &&
            function!!.Declaration is {Type: nil, Body: {Statements: {Length: 1}}} declaration &&
            declaration.Body!!.Statements[0] is ReturnStatementSyntax{Expression: var returned} &&
            object.ReferenceEquals(returned, syntax) {
            function!!.SetRichAnonymousReturnType(constructedType)
        }
    }

    private func BuildRichTypeParameterMaps(classSymbol StructSymbol)(
        OuterToClass Dictionary[TypeParameterSymbol, TypeSymbol],
        ClassToOuter Dictionary[TypeParameterSymbol, TypeSymbol]
    ) {
        let outer = List[TypeParameterSymbol]()
        let owner = function?.ReceiverType ?? function?.StaticOwnerType
        if owner is StructSymbol receiver {
            if !receiver.EnclosingTypeArguments.IsDefaultOrEmpty {
                outer.AddRange(receiver.EnclosingTypeArguments.OfType[TypeParameterSymbol]())
            } else {
                outer.AddRange(StructSymbol.CollectEnclosingTypeParameters(receiver))
            }
            if !receiver.TypeArguments.IsDefaultOrEmpty {
                outer.AddRange(receiver.TypeArguments.OfType[TypeParameterSymbol]())
            } else {
                outer.AddRange(receiver.TypeParameters)
            }
        } else if owner is InterfaceSymbol iface {
            outer.AddRange(StructSymbol.CollectEnclosingTypeParameters(iface))
            if !iface.TypeArguments.IsDefaultOrEmpty {
                outer.AddRange(iface.TypeArguments.OfType[TypeParameterSymbol]())
            } else {
                outer.AddRange((iface.Definition ?? iface).TypeParameters)
            }
        }
        if function != nil {
            outer.AddRange(function!!.TypeParameters)
        }
        let outerToClass = Dictionary[TypeParameterSymbol, TypeSymbol]()
        let classToOuter = Dictionary[TypeParameterSymbol, TypeSymbol]()
        let shellParameterCount = classSymbol.Declaration?.RichAnonymousShellTypeParameterCount ??
            classSymbol.TypeParameters.Length
        for classParameter in classSymbol.TypeParameters.Take(shellParameterCount) {
            var match TypeParameterSymbol? = nil
            if binderCtx.CurrentTypeParameters == nil ||
                !binderCtx.CurrentTypeParameters!!.TryGetValue(classParameter.Name, out match) {
                match = outer.LastOrDefault((candidate TypeParameterSymbol) -> candidate.Name == classParameter.Name)
            }
            if match == nil {
                continue
            }
            outerToClass[match] = classParameter
            classToOuter[classParameter] = match
        }
        return (outerToClass, classToOuter)
    }

    private func SubstituteRichType(
        type TypeSymbol,
        substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
    ) TypeSymbol -> if substitutions.Count == 0 {
        type
    } else {
        SubstituteType(type, substitutions, $scope.References!!.MapClrTypeToReferences)
    }

    private class RichBindingParameterRewriter : BoundTreeRewriter {
        private let $map Dictionary[VariableSymbol, VariableSymbol]

        internal init($map Dictionary[VariableSymbol, VariableSymbol]) {
            this.$map = $map
        }

        protected override func RewriteVariableExpression(
            node BoundVariableExpression
        ) BoundExpression -> if $map.TryGetValue(node.Variable, out var replacement) {
            BoundVariableExpression(node.Syntax, replacement, node.NarrowedType)
        } else {
            node
        }

        protected override func RewriteAssignmentExpression(node BoundAssignmentExpression) BoundExpression -> if $map
            .TryGetValue(node.Variable, out var replacement) {
            cast[BoundExpression](
                BoundAssignmentExpression(
                    node.Syntax,
                    replacement,
                    RewriteExpression(node.Expression),
                    node.AssignedValueType
                )
            )
        } else {
            base.RewriteAssignmentExpression(node)
        }

        protected override func RewriteFunctionLiteralExpression(node BoundFunctionLiteralExpression) BoundExpression {
            let body = cast[BoundBlockStatement](RewriteStatement(node.Body))
            let closedArg BoundExpression? = if node.ClosedFirstArgument != nil {
                RewriteExpression(node.ClosedFirstArgument)
            } else {
                default(BoundExpression?)
            }
            let captures = node
                .CapturedVariables
                .Select(
                    (variable VariableSymbol) -> if $map.TryGetValue(variable, out var replacement) {
                        replacement
                    } else {
                        variable
                    }
                )
                .ToImmutableArray()
            return node.WithRewritten(body, captures, closedArg)
        }
    }

    private func BindStructuralAdaptation(syntax CallExpressionSyntax) BoundExpression {
        if syntax.TypeArgumentList == nil || syntax.TypeArgumentList.Arguments.Count != 1 {
            Diagnostics.ReportWrongTypeArgumentCount(
                syntax.TypeArgumentList?.Location ?? syntax.Identifier.Location,
                "adapt",
                expectedCount: 1,
                actualCount: syntax.TypeArgumentList?.Arguments.Count ?? 0
            )
            return BoundErrorExpression(syntax)
        }
        if syntax.Arguments.Count != 1 {
            Diagnostics.ReportWrongArgumentCount(
                syntax.Identifier.Location,
                "adapt",
                expectedCount: 1,
                actualCount: syntax.Arguments.Count
            )
            return BoundErrorExpression(syntax)
        }
        var target TypeSymbol? = BindTypeClause(syntax.TypeArgumentList!!.Arguments[0])
        if target == nil {
            return BoundErrorExpression(syntax)
        }
        // ADR-0186 §9: `adapt[I]`'s argument names the interface to
        // synthesize, not a slot, so an oblivious scope's platform wrapper on
        // it is read through (its nested positions keep theirs).
        target = PlatformTypeSymbol.StripTopLevel(target)
        if NativeProtocolSafety.ContainsProtocol(target) {
            Diagnostics.ReportNativeProtocol(
                syntax.Location,
                "adapt remains a nominal CLR bridge; use a native target-typed conversion instead"
            )
            return BoundErrorExpression(syntax)
        }
        let userTarget InterfaceSymbol? = target as InterfaceSymbol
        let clrTarget TypeSymbol? = if MetadataTypeSymbolQueries.IsImportedInterface(target) {
            target
        } else {
            default(TypeSymbol?)
        }
        if userTarget == nil && clrTarget == nil {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                "<unknown>",
                target.Name,
                "the target must be an interface"
            )
            return BoundErrorExpression(syntax)
        }
        if !TryValidateStructuralAdaptationSource(
            syntax,
            target,
            out var source,
            out var sourceMemberType,
            out var handleMode,
            out var readOnlyHandle
        ) {
            return BoundErrorExpression(syntax)
        }
        let registry = $scope.GetStructuralAdapterRegistry()
        let packageName = function?.Package?.Name ?? $scope.GetCurrentDeclaringPackageName() ?? string.Empty
        let adapter = StructSymbol(
            "<>Adapter${registry.Counter++}",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Internal,
            declaration: nil,
            packageName,
            isData: false,
            isInline: false,
            isClass: true
        )
        if userTarget != nil {
            adapter.SetInterfaces(userTarget.SelfAndAllBaseInterfaces().ToImmutableArray())
        } else {
            adapter.SetImplementedClrInterfaces(ImmutableArray.Create(target))
        }
        let sourceField = FieldSymbol(
            "<>source",
            source.Type,
            Accessibility.Private,
            isReadOnly: !sourceMemberType.IsValueType || handleMode
        )
        let sourceParameter = ParameterSymbol(sourceField.Name, source.Type)
        adapter.SetInstanceFieldsAndPrimaryConstructorParameters(
            ImmutableArray.Create(sourceField),
            ImmutableArray.Create(sourceParameter)
        )
        let methods = ImmutableArray.CreateBuilder[FunctionSymbol]()
        let properties = ImmutableArray.CreateBuilder[PropertySymbol]()
        let events = ImmutableArray.CreateBuilder[EventSymbol]()
        var failed = false
        if userTarget != nil {
            let unmatchedDefaults = List[(Owner InterfaceSymbol, Slot FunctionSymbol)]()
            let unmatchedDefaultProperties = List[(Owner InterfaceSymbol, Slot PropertySymbol)]()
            let unmatchedDefaultEvents = List[(Owner InterfaceSymbol, Slot EventSymbol)]()
            for iface in userTarget.SelfAndAllBaseInterfaces() {
                iface.EnsureMembersResolved()
                if !iface.StaticMethods.IsDefaultOrEmpty {
                    Diagnostics.ReportStructuralAdaptation(
                        syntax.Location,
                        sourceMemberType.Name,
                        target.Name,
                        "interface '${iface.Name}' has static abstract/virtual requirements, which need a separate design"
                    )
                    failed = true
                }
                let eventSlots = if iface.Definition is {} eventDef && !object.ReferenceEquals(eventDef, iface) {
                    eventDef.Events
                } else {
                    iface.Events
                }
                for slot in eventSlots {
                    let contract = GetUserAdapterEventContract(iface, slot)
                    if slot.IsStatic {
                        if slot.AddMethodSymbol?.IsAbstract == true ||
                            slot.RemoveMethodSymbol?.IsAbstract == true ||
                            slot.IsVirtual ||
                            !iface.IsSealed {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "static interface event requirement '${slot.Name}' is unsupported"
                            )
                            failed = true
                        }
                        continue
                    }
                    let eventRequired = slot.IsFieldLike ||
                        slot.AddMethodSymbol?.IsAbstract != false ||
                        slot.RemoveMethodSymbol?.IsAbstract != false
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        sourceMemberType,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is Type importedSource {
                        let importedCandidates = GetImportedSourceEvents(importedSource)
                            .Where(
                                (candidate EventInfo) -> candidate.Name == slot.Name &&
                                    ImportedEventMetadataSupported(candidate) &&
                                    EventContractsMatch(
                                        contract,
                                        CreateImportedAdapterContractEvent(candidate, sourceMemberType)
                                    )
                            )
                            .ToArray()
                        if importedCandidates.Length == 0 {
                            if !eventRequired {
                                unmatchedDefaultEvents.Add((iface, contract))
                                continue
                            }
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "missing public event '${slot.Name}' with exact add/remove contract"
                            )
                            failed = true
                            continue
                        }
                        if readOnlyHandle {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "readonly managed-handle adaptation cannot forward event '${slot.Name}'"
                            )
                            failed = true
                            continue
                        }
                        if importedCandidates.Length > 1 {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "event '${slot.Name}' is ambiguous"
                            )
                            failed = true
                            continue
                        }
                        let importedGenerated = CreateUserTargetImportedSourceAdapterEvent(
                            adapter,
                            sourceField,
                            sourceMemberType,
                            handleMode,
                            contract,
                            iface,
                            slot,
                            importedCandidates[0]
                        )
                        events.Add(importedGenerated.Event)
                        for body in importedGenerated.Bodies {
                            registry.MethodBodies[body.Key] = body.Value
                        }
                        continue
                    }
                    let candidates = GetUserSourceAdapterEvents(sourceMemberType)
                        .Where(
                            (candidate(Owner TypeSymbol, Event EventSymbol)) -> candidate.Event.Name == slot.Name &&
                                candidate.Event.Accessibility == Accessibility.Public &&
                                EventContractsMatch(contract, candidate.Event, candidate.Owner)
                        )
                        .ToImmutableArray()
                    if candidates.Length == 0 {
                        if !eventRequired {
                            unmatchedDefaultEvents.Add((iface, contract))
                            continue
                        }
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "missing public event '${slot.Name}' with exact add/remove contract"
                        )
                        failed = true
                        continue
                    }
                    if candidates.Length > 1 {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "event '${slot.Name}' is ambiguous"
                        )
                        failed = true
                        continue
                    }
                    let generated = CreateUserAdapterEvent(
                        adapter,
                        sourceField,
                        sourceMemberType,
                        handleMode,
                        contract,
                        iface,
                        slot,
                        candidates[0].Event,
                        candidates[0].Owner
                    )
                    events.Add(generated.Event)
                    for body in generated.Bodies {
                        registry.MethodBodies[body.Key] = body.Value
                    }
                }
                let propertySlots = if iface.Definition is {} propDef && !object.ReferenceEquals(propDef, iface) {
                    propDef.Properties
                } else {
                    iface.Properties
                }
                for slot in propertySlots {
                    let contract = GetUserAdapterPropertyContract(iface, slot)
                    if slot.IsStatic {
                        if slot.GetterSymbol?.IsAbstract == true ||
                            slot.SetterSymbol?.IsAbstract == true ||
                            slot.IsVirtual ||
                            !iface.IsSealed {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "static interface property requirement '${slot.Name}' is unsupported"
                            )
                            failed = true
                        }
                        continue
                    }
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        sourceMemberType,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is Type importedSource {
                        let importedCandidates = GetImportedSourceProperties(importedSource)
                            .Where(
                                (candidate PropertyInfo) -> candidate.Name == slot.Name &&
                                    ImportedPropertyMetadataSupported(candidate) &&
                                    (
                                        !readOnlyHandle ||
                                            (
                                                !contract.HasSetter &&
                                                    candidate.GetMethod != nil &&
                                                    RefCapabilities.IsReadOnlyMethod(candidate.GetMethod!!)
                                            )
                                    ) &&
                                    PropertyContractsMatch(
                                        contract,
                                        CreateImportedAdapterContractProperty(candidate, sourceMemberType)
                                    )
                            )
                            .ToArray()
                        if importedCandidates.Length == 0 {
                            let importedRequired = slot.GetterSymbol?.IsAbstract == true ||
                                slot.SetterSymbol?.IsAbstract == true
                            if !importedRequired {
                                unmatchedDefaultProperties.Add((iface, contract))
                                continue
                            }
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "missing public property/indexer '${slot.Name}' with the required accessor contract"
                            )
                            failed = true
                            continue
                        }
                        if importedCandidates.Length > 1 {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "property/indexer '${slot.Name}' is ambiguous"
                            )
                            failed = true
                            continue
                        }
                        let importedGenerated = CreateUserTargetImportedSourceAdapterProperty(
                            adapter,
                            sourceField,
                            sourceMemberType,
                            handleMode,
                            contract,
                            iface,
                            slot,
                            importedCandidates[0]
                        )
                        properties.Add(importedGenerated.Property)
                        for body in importedGenerated.Bodies {
                            registry.MethodBodies[body.Key] = body.Value
                        }
                        continue
                    }
                    let candidates = GetUserSourceAdapterProperties(sourceMemberType)
                        .Where(
                            (candidate(Owner TypeSymbol, Property PropertySymbol)) -> candidate
                                .Property
                                .Name == slot.Name &&
                                candidate.Property.Accessibility == Accessibility.Public &&
                                PropertyContractsMatch(contract, candidate.Property, candidate.Owner)
                        )
                        .ToImmutableArray()
                    if candidates.Length == 0 {
                        let required = slot.GetterSymbol?.IsAbstract == true || slot.SetterSymbol?.IsAbstract == true
                        if !required {
                            unmatchedDefaultProperties.Add((iface, contract))
                            continue
                        }
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "missing public property/indexer '${slot.Name}' with the required accessor contract"
                        )
                        failed = true
                        continue
                    }
                    if candidates.Length > 1 {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "property/indexer '${slot.Name}' is ambiguous"
                        )
                        failed = true
                        continue
                    }
                    let generated = CreateUserAdapterProperty(
                        adapter,
                        sourceField,
                        sourceMemberType,
                        handleMode,
                        contract,
                        iface,
                        slot,
                        candidates[0].Property,
                        candidates[0].Owner
                    )
                    properties.Add(generated.Property)
                    for body in generated.Bodies {
                        registry.MethodBodies[body.Key] = body.Value
                    }
                }
                for rawSlot in iface.Methods {
                    let slot = GetUserAdapterMethodContract(iface, rawSlot)
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        sourceMemberType,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is Type importedSource {
                        let importedCandidates = MemberLookup
                            .SafeGetMethodsIncludingSelfAndInterfaces(importedSource, slot.Name)
                            .Where(
                                (candidate MethodInfo) -> candidate.IsPublic &&
                                    !candidate.IsStatic &&
                                    ImportedMethodMetadataSupported(candidate) &&
                                    !TryDescribeUnsupportedImportedAdapterConstraints(candidate, out _) &&
                                    (!readOnlyHandle || RefCapabilities.IsReadOnlyMethod(candidate)) &&
                                    MethodContractsMatch(
                                        slot,
                                        CreateImportedAdapterContractMethod(candidate, sourceMemberType),
                                        sourceMemberType
                                    )
                            )
                            .ToArray()
                        if importedCandidates.Length == 0 {
                            if rawSlot.Declaration?.Body != nil {
                                unmatchedDefaults.Add((iface, slot))
                                continue
                            }
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "missing public instance method '${FormatAdapterSlot(slot)}'"
                            )
                            failed = true
                            continue
                        }
                        if importedCandidates.Length > 1 {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "method '${FormatAdapterSlot(slot)}' is ambiguous"
                            )
                            failed = true
                            continue
                        }
                        let importedGenerated = CreateUserTargetImportedSourceAdapterMethod(
                            syntax,
                            adapter,
                            sourceField,
                            sourceMemberType,
                            handleMode,
                            slot,
                            iface,
                            importedCandidates[0],
                            rawSlot
                        )
                        methods.Add(importedGenerated.Method)
                        registry.MethodBodies[importedGenerated.Method] = importedGenerated.Body
                        continue
                    }
                    let candidates = GetUserSourceAdapterMethods(sourceMemberType, slot.Name)
                        .Where(
                            (candidate(Owner TypeSymbol, Method FunctionSymbol)) -> MethodContractsMatch(
                                slot,
                                candidate.Method,
                                candidate.Owner
                            )
                        )
                        .ToImmutableArray()
                    if candidates.Length == 0 {
                        if rawSlot.Declaration?.Body != nil {
                            unmatchedDefaults.Add((iface, slot))
                            continue
                        }
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "missing public instance method '${FormatAdapterSlot(slot)}'"
                        )
                        failed = true
                        continue
                    }
                    if candidates.Length > 1 {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "method '${FormatAdapterSlot(slot)}' is ambiguous"
                        )
                        failed = true
                        continue
                    }
                    let generated = CreateUserAdapterMethod(
                        syntax,
                        adapter,
                        sourceField,
                        sourceMemberType,
                        handleMode,
                        slot,
                        iface,
                        candidates[0].Method,
                        rawSlot
                    )
                    methods.Add(generated.Method)
                    registry.MethodBodies[generated.Method] = generated.Body
                }
            }
            for var i = 0; i < unmatchedDefaults.Count; i++ {
                let current = unmatchedDefaults[i]
                let conflicts = unmatchedDefaults
                    .Where(
                        (candidate(Owner InterfaceSymbol, Slot FunctionSymbol)) -> UserAdapterSlotsEquivalent(
                            current.Slot,
                            candidate.Slot
                        )
                    )
                    .ToArray()
                if conflicts.Length < 2 || !object.ReferenceEquals(conflicts[0].Slot, current.Slot) {
                    continue
                }
                let mostSpecific = conflicts
                    .Where(
                        (candidate(Owner InterfaceSymbol, Slot FunctionSymbol)) -> conflicts.All(
                            (other(Owner InterfaceSymbol, Slot FunctionSymbol)) -> object.ReferenceEquals(
                                candidate.Owner,
                                other.Owner
                            ) ||
                                candidate.Owner.SelfAndAllBaseInterfaces().Contains(other.Owner)
                        )
                    )
                    .ToArray()
                if mostSpecific.Length != 1 {
                    Diagnostics.ReportStructuralAdaptation(
                        syntax.Location,
                        sourceMemberType.Name,
                        target.Name,
                        "default interface method '${current.Slot.Name}' has no unique most-specific implementation"
                    )
                    failed = true
                }
            }
            for var i = 0; i < unmatchedDefaultProperties.Count; i++ {
                let current = unmatchedDefaultProperties[i]
                let conflicts = unmatchedDefaultProperties
                    .Where(
                        (candidate(Owner InterfaceSymbol, Slot PropertySymbol)) -> UserAdapterPropertySlotsEquivalent(
                            current.Slot,
                            candidate.Slot
                        )
                    )
                    .ToArray()
                if conflicts.Length < 2 || !object.ReferenceEquals(conflicts[0].Slot, current.Slot) {
                    continue
                }
                let mostSpecific = conflicts
                    .Where(
                        (candidate(Owner InterfaceSymbol, Slot PropertySymbol)) -> conflicts.All(
                            (other(Owner InterfaceSymbol, Slot PropertySymbol)) -> object.ReferenceEquals(
                                candidate.Owner,
                                other.Owner
                            ) ||
                                candidate.Owner.SelfAndAllBaseInterfaces().Contains(other.Owner)
                        )
                    )
                    .ToArray()
                if mostSpecific.Length != 1 {
                    Diagnostics.ReportStructuralAdaptation(
                        syntax.Location,
                        sourceMemberType.Name,
                        target.Name,
                        "default interface property/indexer '${current.Slot.Name}' has no unique most-specific implementation"
                    )
                    failed = true
                }
            }
            for var i = 0; i < unmatchedDefaultEvents.Count; i++ {
                let current = unmatchedDefaultEvents[i]
                let conflicts = unmatchedDefaultEvents
                    .Where(
                        (candidate(Owner InterfaceSymbol, Slot EventSymbol)) -> current
                            .Slot
                            .Name == candidate
                            .Slot
                            .Name &&
                            AdapterTypesMatch(current.Slot.Type, candidate.Slot.Type)
                    )
                    .ToArray()
                if conflicts.Length < 2 || !object.ReferenceEquals(conflicts[0].Slot, current.Slot) {
                    continue
                }
                let mostSpecific = conflicts
                    .Where(
                        (candidate(Owner InterfaceSymbol, Slot EventSymbol)) -> conflicts.All(
                            (other(Owner InterfaceSymbol, Slot EventSymbol)) -> object.ReferenceEquals(
                                candidate.Owner,
                                other.Owner
                            ) ||
                                candidate.Owner.SelfAndAllBaseInterfaces().Contains(other.Owner)
                        )
                    )
                    .ToArray()
                if mostSpecific.Length != 1 {
                    Diagnostics.ReportStructuralAdaptation(
                        syntax.Location,
                        sourceMemberType.Name,
                        target.Name,
                        "default interface event '${current.Slot.Name}' has no unique most-specific implementation"
                    )
                    failed = true
                }
            }
            failed |= BindImportedAdapterInterfaceSlots(
                syntax,
                target,
                userTarget.SelfAndAllBaseInterfaces().SelectMany(
                    func(candidate InterfaceSymbol) IEnumerable[TypeSymbol] {
                        return candidate.BaseClrInterfaces
                    }
                ),
                sourceMemberType,
                readOnlyHandle,
                handleMode,
                adapter,
                sourceField,
                registry,
                methods,
                properties,
                events
            )
        } else {
            failed |= BindImportedAdapterInterfaceSlots(
                syntax,
                target,
                ImmutableArray.Create(target),
                sourceMemberType,
                readOnlyHandle,
                handleMode,
                adapter,
                sourceField,
                registry,
                methods,
                properties,
                events
            )
        }
        if failed {
            return BoundErrorExpression(syntax)
        }
        adapter.SetMethods(methods.ToImmutable())
        adapter.SetProperties(properties.ToImmutable())
        adapter.SetEvents(events.ToImmutable())
        let adapterReferencedTypes = adapter
            .Fields
            .Select((field FieldSymbol) -> field.Type)
            .Concat(
                adapter.Methods.SelectMany(
                    (method FunctionSymbol) -> method
                        .Parameters
                        .Select((parameter ParameterSymbol) -> parameter.Type)
                        .Append(method.Type)
                )
            )
            .Concat(adapter.Interfaces.Cast[TypeSymbol]())
            .Concat(adapter.ImplementedClrInterfaces)
        let adapterMethodTypeParameters = adapter
            .Methods
            .SelectMany(
                func(method FunctionSymbol) IEnumerable[TypeParameterSymbol] {
                    return method.TypeParameters
                }
            )
            .ToHashSet(ReferenceEqualityComparer.Instance)
        let adapterTypeParameters = SynthesizedClosureReifier
            .CollectOrdered(adapterReferencedTypes)
            .Where((parameter TypeParameterSymbol) -> !adapterMethodTypeParameters.Contains(parameter))
            .ToImmutableArray()
        let constructedAdapter = if adapterTypeParameters.IsDefaultOrEmpty {
            adapter
        } else {
            SynthesizedClosureReifier.Reify(adapter, adapterTypeParameters, $scope.References!!.MapClrTypeToReferences)
        }
        registry.Types.Add(adapter)
        if !handleMode &&
            (
                IsReferenceTypeForConstraint(sourceMemberType) ||
                    sourceMemberType is TypeParameterSymbol &&
                    sourceMemberType.HasValueTypeConstraint == false
            ) {
            let saved = LocalVariableSymbol("<>adaptSource${registry.Counter}", isReadOnly: true, source.Type)
            let read = BoundVariableExpression(syntax, saved)
            let throwIfNull = Invariant.Required(
                typeof(ArgumentNullException).GetMethod("ThrowIfNull", []Type{typeof(object), typeof(string)}),
                "ArgumentNullException.ThrowIfNull(object, string) is available",
                expression: `typeof(ArgumentNullException).GetMethod(
                    nameof(ArgumentNullException.ThrowIfNull),
                    new[] { typeof(object), typeof(string) })`
            )
            let check = BoundClrStaticCallExpression(
                syntax,
                throwIfNull,
                TypeSymbol.Void,
                ImmutableArray.Create[BoundExpression](
                    BoundConversionExpression(syntax, TypeSymbol.Object, read),
                    BoundLiteralExpression(syntax, "source")
                )
            )
            let construction = BoundConstructorCallExpression(
                syntax,
                constructedAdapter,
                ImmutableArray.Create[BoundExpression](read)
            )
            return BoundBlockExpression(
                syntax,
                ImmutableArray.Create[BoundStatement](
                    BoundVariableDeclaration(syntax, saved, source),
                    BoundExpressionStatement(syntax, check)
                ),
                BoundConversionExpression(syntax, target, construction)
            )
        }
        return BoundConversionExpression(
            syntax,
            target,
            BoundConstructorCallExpression(syntax, constructedAdapter, ImmutableArray.Create(source))
        )
    }

    private func BindImportedAdapterInterfaceSlots(
        syntax CallExpressionSyntax,
        target TypeSymbol,
        roots IEnumerable[TypeSymbol],
        sourceMemberType TypeSymbol,
        readOnlyHandle bool,
        handleMode bool,
        adapter StructSymbol,
        sourceField FieldSymbol,
        registry StructuralAdapterRegistry,
        methods ImmutableArray[FunctionSymbol].Builder,
        properties ImmutableArray[PropertySymbol].Builder,
        events ImmutableArray[EventSymbol].Builder
    ) bool {
        var failed = false
        let unmatchedDefaults = List[(Owner Type, Slot MethodInfo)]()
        let unmatchedDefaultProperties = List[(Owner Type, Slot PropertyInfo)]()
        let unmatchedDefaultEvents = List[(Owner Type, Slot EventInfo)]()
        let seenRoots = HashSet[string](StringComparer.Ordinal)
        for root in roots {
            if !seenRoots.Add(root.ToDisplayString(DisplayFormat.FullyQualified)) {
                continue
            }
            let rootClr Type? = if MemberLookup.TryGetSymbolicClrGenericInterface(root, out var openRoot, out _) {
                Invariant.Required(
                    openRoot,
                    "a symbolic imported interface has an open definition",
                    expression: "openRoot"
                )
            } else {
                MemberLookupHandleQueries.GetReflectionTypeOrNull(root, $scope.References, allowSymbolicErasure: true)
            }
            if rootClr == nil {
                continue
            }
            for targetInterface in rootClr.GetInterfaces().Prepend(rootClr) {
                for slot in targetInterface.GetMethods() {
                    let slotOwner = if ClrTypeUtilities.AreSame(targetInterface, rootClr) {
                        root
                    } else {
                        MemberLookup.GetClrMemberDeclaringTypeSymbol(root, slot)
                    }
                    if slot.IsStatic {
                        if slot.IsAbstract || slot.IsVirtual {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "static interface requirement '${slot.Name}' is unsupported"
                            )
                            failed = true
                        }
                        continue
                    }
                    if slot.IsSpecialName {
                        continue
                    }
                    if !ImportedMethodMetadataSupported(slot) {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "method '${slot.Name}' has unsupported required/custom modifier metadata"
                        )
                        failed = true
                        continue
                    }
                    if TryDescribeUnsupportedImportedAdapterConstraints(slot, out var constraintReason) {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            constraintReason
                        )
                        failed = true
                        continue
                    }
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        sourceMemberType,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is Type sourceClr {
                        let candidates = MemberLookup
                            .SafeGetMethodsIncludingSelfAndInterfaces(sourceClr, slot.Name)
                            .Where(
                                (candidate MethodInfo) -> candidate.IsPublic &&
                                    !candidate.IsStatic &&
                                    ImportedMethodMetadataSupported(candidate) &&
                                    (!readOnlyHandle || RefCapabilities.IsReadOnlyMethod(candidate)) &&
                                    ImportedMethodContractsMatch(slot, slotOwner, candidate, sourceMemberType)
                            )
                            .ToArray()
                        if candidates.Length == 0 {
                            if !slot.IsAbstract {
                                unmatchedDefaults.Add((targetInterface, slot))
                                continue
                            }
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "missing public instance method '$slot'"
                            )
                            failed = true
                            continue
                        }
                        if candidates.Length > 1 {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "method '$slot' is ambiguous"
                            )
                            failed = true
                            continue
                        }
                        let generated = CreateImportedAdapterMethod(
                            adapter,
                            sourceField,
                            sourceMemberType,
                            handleMode,
                            slot,
                            slotOwner,
                            candidates[0]
                        )
                        methods.Add(generated.Method)
                        registry.MethodBodies[generated.Method] = generated.Body
                        continue
                    }
                    let contract = CreateImportedAdapterContractMethod(slot, slotOwner)
                    let userCandidates = GetUserSourceAdapterMethods(sourceMemberType, slot.Name)
                        .Where(
                            (candidate(Owner TypeSymbol, Method FunctionSymbol)) -> MethodContractsMatch(
                                contract,
                                candidate.Method,
                                candidate.Owner
                            )
                        )
                        .ToImmutableArray()
                    if userCandidates.Length == 0 {
                        if !slot.IsAbstract {
                            unmatchedDefaults.Add((targetInterface, slot))
                            continue
                        }
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "missing public instance method '$slot'"
                        )
                        failed = true
                        continue
                    }
                    if userCandidates.Length > 1 {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "method '$slot' is ambiguous"
                        )
                        failed = true
                        continue
                    }
                    let userGenerated = CreateImportedTargetUserSourceAdapterMethod(
                        adapter,
                        sourceField,
                        sourceMemberType,
                        handleMode,
                        slot,
                        slotOwner,
                        userCandidates[0].Method
                    )
                    methods.Add(userGenerated.Method)
                    registry.MethodBodies[userGenerated.Method] = userGenerated.Body
                }
                for slot in targetInterface.GetProperties() {
                    if slot.GetMethod?.IsStatic == true || slot.SetMethod?.IsStatic == true {
                        continue
                    }
                    if !ImportedPropertyMetadataSupported(slot) {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "property/indexer '${slot.Name}' has unsupported required/custom modifier metadata"
                        )
                        failed = true
                        continue
                    }
                    let slotOwner = if ClrTypeUtilities.AreSame(targetInterface, rootClr) {
                        root
                    } else {
                        MemberLookup.GetClrMemberDeclaringTypeSymbol(root, slot)
                    }
                    let required = (slot.GetMethod?.IsAbstract ?? false) || (slot.SetMethod?.IsAbstract ?? false)
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        sourceMemberType,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is Type sourceClr {
                        let candidates = GetImportedSourceProperties(sourceClr)
                            .Where(
                                (candidate PropertyInfo) -> candidate.Name == slot.Name &&
                                    ImportedPropertyMetadataSupported(candidate) &&
                                    (
                                        !readOnlyHandle ||
                                            (
                                                !slot.CanWrite &&
                                                    candidate.GetMethod != nil &&
                                                    RefCapabilities.IsReadOnlyMethod(candidate.GetMethod!!)
                                            )
                                    ) &&
                                    ImportedPropertyContractsMatch(slot, slotOwner, candidate, sourceMemberType)
                            )
                            .ToArray()
                        if candidates.Length == 0 {
                            if !required {
                                unmatchedDefaultProperties.Add((targetInterface, slot))
                                continue
                            }
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "missing public property/indexer '${slot.Name}' with the required accessor contract"
                            )
                            failed = true
                            continue
                        }
                        if candidates.Length > 1 {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "property/indexer '${slot.Name}' is ambiguous"
                            )
                            failed = true
                            continue
                        }
                        let generated = CreateImportedAdapterProperty(
                            adapter,
                            sourceField,
                            sourceMemberType,
                            handleMode,
                            slot,
                            slotOwner,
                            candidates[0]
                        )
                        properties.Add(generated.Property)
                        for body in generated.Bodies {
                            registry.MethodBodies[body.Key] = body.Value
                        }
                        continue
                    }
                    let contract = CreateImportedAdapterContractProperty(slot, slotOwner)
                    let userCandidates = GetUserSourceAdapterProperties(sourceMemberType)
                        .Where(
                            (candidate(Owner TypeSymbol, Property PropertySymbol)) -> candidate
                                .Property
                                .Name == slot.Name &&
                                candidate.Property.Accessibility == Accessibility.Public &&
                                PropertyContractsMatch(contract, candidate.Property, candidate.Owner)
                        )
                        .ToImmutableArray()
                    if userCandidates.Length == 0 {
                        if !required {
                            unmatchedDefaultProperties.Add((targetInterface, slot))
                            continue
                        }
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "missing public property/indexer '${slot.Name}' with the required accessor contract"
                        )
                        failed = true
                        continue
                    }
                    if userCandidates.Length > 1 {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "property/indexer '${slot.Name}' is ambiguous"
                        )
                        failed = true
                        continue
                    }
                    let userGenerated = CreateImportedTargetUserSourceAdapterProperty(
                        adapter,
                        sourceField,
                        sourceMemberType,
                        handleMode,
                        slot,
                        slotOwner,
                        userCandidates[0].Property,
                        userCandidates[0].Owner
                    )
                    properties.Add(userGenerated.Property)
                    for body in userGenerated.Bodies {
                        registry.MethodBodies[body.Key] = body.Value
                    }
                }
                for slot in targetInterface.GetEvents() {
                    if slot.AddMethod?.IsStatic == true || slot.RemoveMethod?.IsStatic == true {
                        continue
                    }
                    if !ImportedEventMetadataSupported(slot) {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "event '${slot.Name}' has unsupported required/custom modifier metadata"
                        )
                        failed = true
                        continue
                    }
                    let slotOwner = if ClrTypeUtilities.AreSame(targetInterface, rootClr) {
                        root
                    } else {
                        MemberLookup.GetClrMemberDeclaringTypeSymbol(root, slot)
                    }
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        sourceMemberType,
                        $scope.References,
                        allowSymbolicErasure: true
                    ) is Type sourceClr {
                        let candidates = GetImportedSourceEvents(sourceClr)
                            .Where(
                                (candidate EventInfo) -> candidate.Name == slot.Name &&
                                    ImportedEventMetadataSupported(candidate) &&
                                    ImportedEventContractsMatch(slot, slotOwner, candidate, sourceMemberType)
                            )
                            .ToArray()
                        if candidates.Length == 0 {
                            if slot.AddMethod is {IsAbstract: false} && slot.RemoveMethod is {IsAbstract: false} {
                                unmatchedDefaultEvents.Add((targetInterface, slot))
                                continue
                            }
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "missing public event '${slot.Name}' with exact add/remove contract"
                            )
                            failed = true
                            continue
                        }
                        if readOnlyHandle {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "readonly managed-handle adaptation cannot forward event '${slot.Name}'"
                            )
                            failed = true
                            continue
                        }
                        if candidates.Length > 1 {
                            Diagnostics.ReportStructuralAdaptation(
                                syntax.Location,
                                sourceMemberType.Name,
                                target.Name,
                                "event '${slot.Name}' is ambiguous"
                            )
                            failed = true
                            continue
                        }
                        let generated = CreateImportedAdapterEvent(
                            adapter,
                            sourceField,
                            sourceMemberType,
                            handleMode,
                            slot,
                            slotOwner,
                            candidates[0]
                        )
                        events.Add(generated.Event)
                        for body in generated.Bodies {
                            registry.MethodBodies[body.Key] = body.Value
                        }
                        continue
                    }
                    let contract = CreateImportedAdapterContractEvent(slot, slotOwner)
                    let userCandidates = GetUserSourceAdapterEvents(sourceMemberType)
                        .Where(
                            (candidate(Owner TypeSymbol, Event EventSymbol)) -> candidate.Event.Name == slot.Name &&
                                candidate.Event.Accessibility == Accessibility.Public &&
                                EventContractsMatch(contract, candidate.Event, candidate.Owner)
                        )
                        .ToImmutableArray()
                    if userCandidates.Length == 0 {
                        if slot.AddMethod is {IsAbstract: false} && slot.RemoveMethod is {IsAbstract: false} {
                            unmatchedDefaultEvents.Add((targetInterface, slot))
                            continue
                        }
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "missing public event '${slot.Name}' with exact add/remove contract"
                        )
                        failed = true
                        continue
                    }
                    if userCandidates.Length > 1 {
                        Diagnostics.ReportStructuralAdaptation(
                            syntax.Location,
                            sourceMemberType.Name,
                            target.Name,
                            "event '${slot.Name}' is ambiguous"
                        )
                        failed = true
                        continue
                    }
                    let userGenerated = CreateImportedTargetUserSourceAdapterEvent(
                        adapter,
                        sourceField,
                        sourceMemberType,
                        handleMode,
                        slot,
                        slotOwner,
                        userCandidates[0].Event,
                        userCandidates[0].Owner
                    )
                    events.Add(userGenerated.Event)
                    for body in userGenerated.Bodies {
                        registry.MethodBodies[body.Key] = body.Value
                    }
                }
            }
        }
        for current in unmatchedDefaults {
            let conflicts = unmatchedDefaults
                .Where(
                    (candidate(Owner Type, Slot MethodInfo)) -> current.Slot.Name == candidate.Slot.Name &&
                        ImportedMethodContractsMatch(current.Slot, candidate.Slot)
                )
                .ToArray()
            if conflicts.Length < 2 || !object.ReferenceEquals(conflicts[0].Slot, current.Slot) {
                continue
            }
            let mostSpecific = conflicts
                .Where(
                    (candidate(Owner Type, Slot MethodInfo)) -> conflicts.All(
                        (other(Owner Type, Slot MethodInfo)) -> ClrTypeUtilities.AreSame(
                            candidate.Owner,
                            other.Owner
                        ) ||
                            other.Owner.IsAssignableFrom(candidate.Owner)
                    )
                )
                .ToArray()
            if mostSpecific.Length != 1 {
                Diagnostics.ReportStructuralAdaptation(
                    syntax.Location,
                    sourceMemberType.Name,
                    target.Name,
                    "default interface method '${current.Slot.Name}' has no unique most-specific implementation"
                )
                failed = true
            }
        }
        for current in unmatchedDefaultProperties {
            let conflicts = unmatchedDefaultProperties
                .Where(
                    (candidate(Owner Type, Slot PropertyInfo)) -> ImportedPropertySlotsEquivalent(
                        current.Slot,
                        candidate.Slot
                    )
                )
                .ToArray()
            if conflicts.Length < 2 || !object.ReferenceEquals(conflicts[0].Slot, current.Slot) {
                continue
            }
            let mostSpecific = conflicts
                .Where(
                    (candidate(Owner Type, Slot PropertyInfo)) -> conflicts.All(
                        (other(Owner Type, Slot PropertyInfo)) -> ClrTypeUtilities.AreSame(
                            candidate.Owner,
                            other.Owner
                        ) ||
                            other.Owner.IsAssignableFrom(candidate.Owner)
                    )
                )
                .ToArray()
            if mostSpecific.Length != 1 {
                Diagnostics.ReportStructuralAdaptation(
                    syntax.Location,
                    sourceMemberType.Name,
                    target.Name,
                    "default interface property/indexer '${current.Slot.Name}' has no unique most-specific implementation"
                )
                failed = true
            }
        }
        for current in unmatchedDefaultEvents {
            let conflicts = unmatchedDefaultEvents
                .Where(
                    (candidate(Owner Type, Slot EventInfo)) -> ImportedEventSlotsEquivalent(
                        current.Slot,
                        candidate.Slot
                    )
                )
                .ToArray()
            if conflicts.Length < 2 || !object.ReferenceEquals(conflicts[0].Slot, current.Slot) {
                continue
            }
            let mostSpecific = conflicts
                .Where(
                    (candidate(Owner Type, Slot EventInfo)) -> conflicts.All(
                        (other(Owner Type, Slot EventInfo)) -> ClrTypeUtilities.AreSame(candidate.Owner, other.Owner) ||
                            other.Owner.IsAssignableFrom(candidate.Owner)
                    )
                )
                .ToArray()
            if mostSpecific.Length != 1 {
                Diagnostics.ReportStructuralAdaptation(
                    syntax.Location,
                    sourceMemberType.Name,
                    target.Name,
                    "default interface event '${current.Slot.Name}' has no unique most-specific implementation"
                )
                failed = true
            }
        }
        return failed
    }

    private func CreateImportedTargetUserSourceAdapterMethod(
        adapter StructSymbol,
        sourceField FieldSymbol,
        sourceMemberType TypeSymbol,
        handleMode bool,
        slot MethodInfo,
        slotOwner TypeSymbol,
        sourceMethod FunctionSymbol
    )(Method FunctionSymbol, Body BoundBlockStatement) {
        let contract = CreateImportedAdapterContractMethod(slot, slotOwner)
        let parameters = contract
            .Parameters
            .Select((parameter ParameterSymbol) -> ParameterSymbol(parameter, parameter.Type))
            .ToImmutableArray()
        let method = FunctionSymbol(
            slot.Name,
            parameters,
            contract.Type,
            declaration: nil,
            $package: nil,
            Accessibility.Private,
            adapter
        ){
            ReturnRefKind = contract.ReturnRefKind,
            ExplicitInterfaceSlot = slot,
            ExplicitInterfaceSlotContainingType = slotOwner,
            TypeParameters = contract.TypeParameters
        }
        if contract.HasUnscopedRef {
            method.MarkUnscopedRef()
        }
        let receiver = AdapterSourceReceiver(adapter, method, sourceField, sourceMemberType, handleMode)
        let call = BoundUserInstanceCallExpression(
            nil,
            receiver,
            sourceMethod,
            parameters
                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                .ToImmutableArray(),
            contract.Type
        ){MethodTypeArguments = method.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()}
        return (method, AdapterMethodBody(call, contract.Type, contract.ReturnRefKind))
    }

    private func CreateImportedAdapterMethod(
        adapter StructSymbol,
        sourceField FieldSymbol,
        sourceMemberType TypeSymbol,
        handleMode bool,
        slot MethodInfo,
        slotOwner TypeSymbol,
        sourceMethod MethodInfo
    )(Method FunctionSymbol, Body BoundBlockStatement) {
        let slotParameters = slot.GetParameters()
        var typeParameters = ImmutableArray[TypeParameterSymbol].Empty
        if slot.IsGenericMethodDefinition {
            let builder = ImmutableArray.CreateBuilder[TypeParameterSymbol]()
            for parameter in slot.GetGenericArguments() {
                let generated = TypeParameterSymbol(
                    parameter.Name,
                    parameter.GenericParameterPosition,
                    TypeParameterConstraint.Any,
                    TypeParameterVariance.None
                )
                builder.Add(generated)
            }
            typeParameters = builder.ToImmutable()
            ApplyImportedGenericConstraints(
                slot.GetGenericArguments(),
                typeParameters,
                CreateImportedMethodTypeParameterMap(
                    slot.GetGenericArguments(),
                    typeParameters,
                    slot.DeclaringType,
                    slotOwner
                ),
                slotOwner
            )
        }
        let parameters = slotParameters
            .Select(
                (parameter ParameterInfo, index int32) -> RefCapabilities.CreateParameterSymbol(
                    parameter,
                    GetImportedAdapterMethodType(slotOwner, slot, index, typeParameters),
                    "arg${parameter.Position}"
                )
            )
            .ToImmutableArray()
        let returnType = GetImportedAdapterMethodType(slotOwner, slot, parameterIndex: nil, typeParameters)
        let method = FunctionSymbol(
            slot.Name,
            parameters,
            returnType,
            declaration: nil,
            $package: nil,
            Accessibility.Private,
            adapter
        ){
            ReturnRefKind = RefCapabilities.GetReturnRefKind(slot),
            ExplicitInterfaceSlot = slot,
            ExplicitInterfaceSlotContainingType = slotOwner
        }
        if HasAdapterMethodUnscopedRef(slot) {
            method.MarkUnscopedRef()
        }
        method.TypeParameters = typeParameters
        let receiver = AdapterSourceReceiver(adapter, method, sourceField, sourceMemberType, handleMode)
        let arguments = parameters
            .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
            .ToImmutableArray()
        let callableSourceMethod = if sourceMethod.IsGenericMethodDefinition {
            sourceMethod.MakeGenericMethod(sourceMethod.GetGenericArguments())
        } else {
            sourceMethod
        }
        let call = BoundImportedInstanceCallExpression(
            nil,
            receiver,
            callableSourceMethod,
            returnType,
            arguments,
            callableSourceMethod.GetParameters().Select(GetAdapterRefKind).ToImmutableArray(),
            typeArgumentSymbols: typeParameters.Cast[TypeSymbol?]().ToImmutableArray()
        )
        return (method, AdapterMethodBody(call, returnType, method.ReturnRefKind))
    }

    private func CreateImportedAdapterContractMethod(method MethodInfo, owner TypeSymbol) FunctionSymbol {
        let typeParameters = ImportMethodTypeParameters(method, owner)
        let parameters = method
            .GetParameters()
            .Select(
                (parameter ParameterInfo, index int32) -> RefCapabilities.CreateParameterSymbol(
                    parameter,
                    GetImportedAdapterMethodType(owner, method, index, typeParameters),
                    "arg${parameter.Position}"
                )
            )
            .ToImmutableArray()
        let contract = FunctionSymbol(
            method.Name,
            parameters,
            GetImportedAdapterMethodType(owner, method, parameterIndex: nil, typeParameters),
            declaration: nil,
            $package: nil,
            Accessibility.Public
        ){ReturnRefKind = RefCapabilities.GetReturnRefKind(method), TypeParameters = typeParameters}
        if HasAdapterMethodUnscopedRef(method) {
            contract.MarkUnscopedRef()
        }
        return contract
    }

    private func CreateImportedAdapterContractProperty(property PropertyInfo, owner TypeSymbol) PropertySymbol {
        let indexParameters = property
            .GetIndexParameters()
            .Select(
                (parameter ParameterInfo, index int32) -> RefCapabilities.CreateParameterSymbol(
                    parameter,
                    MemberLookup.GetIndexerParameterTypeSymbol(owner, property, index),
                    "arg${parameter.Position}"
                )
            )
            .ToImmutableArray()
        var propertyType = MemberLookup.GetClrPropertyTypeSymbol(owner, property)
        if propertyType is ByRefTypeSymbol byRef {
            propertyType = byRef.PointeeType
        }
        let contract = PropertySymbol(
            property.Name,
            propertyType,
            Accessibility.Public,
            property.GetMethod?.IsPublic == true,
            property.SetMethod?.IsPublic == true,
            isAutoProperty: false,
            isVirtual: false,
            isOverride: false,
            isInitOnly: property.SetMethod?.IsPublic == true && IsAdapterInitOnly(property.SetMethod!!)
        ){
            IsIndexer = indexParameters.Length > 0,
            Parameters = indexParameters,
            ReturnRefKind = if property.GetMethod == nil {
                RefKind.None
            } else {
                RefCapabilities.GetReturnRefKind(property.GetMethod)
            }
        }
        if property.GetMethod?.IsPublic == true {
            let getter = FunctionSymbol(
                "get_${property.Name}",
                indexParameters,
                propertyType,
                declaration: nil,
                $package: nil,
                Accessibility.Public
            ){IsSpecialName = true, ReturnRefKind = contract.ReturnRefKind}
            if HasAdapterMethodUnscopedRef(property.GetMethod!!) {
                getter.MarkUnscopedRef()
            }
            contract.GetterSymbol = getter
        }
        if property.SetMethod?.IsPublic == true {
            contract.SetterSymbol = FunctionSymbol(
                "set_${property.Name}",
                indexParameters.Add(ParameterSymbol("value", propertyType)),
                TypeSymbol.Void,
                declaration: nil,
                $package: nil,
                Accessibility.Public
            ){IsSpecialName = true, IsInitOnlySetter = contract.IsInitOnly}
        }
        return contract
    }

    private func CreateImportedTargetUserSourceAdapterProperty(
        adapter StructSymbol,
        sourceField FieldSymbol,
        sourceMemberType TypeSymbol,
        handleMode bool,
        slot PropertyInfo,
        slotOwner TypeSymbol,
        sourceProperty PropertySymbol,
        sourcePropertyOwner TypeSymbol
    )(Property PropertySymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
        let contract = CreateImportedAdapterContractProperty(slot, slotOwner)
        let indexParameters = contract
            .Parameters
            .Select((parameter ParameterSymbol) -> ParameterSymbol(parameter, parameter.Type))
            .ToImmutableArray()
        let property = PropertySymbol(
            slot.Name,
            contract.Type,
            Accessibility.Private,
            contract.HasGetter,
            contract.HasSetter,
            isAutoProperty: false,
            isVirtual: false,
            isOverride: false,
            isInitOnly: contract.IsInitOnly
        ){
            IsIndexer = contract.IsIndexer,
            Parameters = indexParameters,
            ReturnRefKind = contract.ReturnRefKind,
            ExplicitInterfaceGetterSlot = slot.GetMethod,
            ExplicitInterfaceSetterSlot = slot.SetMethod,
            ExplicitInterfaceSlotContainingType = slotOwner
        }
        let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
        if contract.HasGetter {
            let getter = FunctionSymbol(
                "get_${slot.Name}",
                indexParameters,
                contract.Type,
                declaration: nil,
                $package: nil,
                Accessibility.Private,
                adapter
            ){ReturnRefKind = contract.ReturnRefKind, IsSpecialName = true}
            if contract.GetterSymbol?.HasUnscopedRef == true {
                getter.MarkUnscopedRef()
            }
            property.GetterSymbol = getter
            let receiver = AdapterSourceReceiver(adapter, getter, sourceField, sourceMemberType, handleMode)
            let indexerReceiver = if !object.ReferenceEquals(sourcePropertyOwner, receiver.Type) {
                cast[BoundExpression](BoundConversionExpression(nil, sourcePropertyOwner, receiver))
            } else {
                receiver
            }
            let access BoundExpression = if contract.IsIndexer {
                cast[BoundExpression](
                    BoundUserInstanceCallExpression(
                        nil,
                        indexerReceiver,
                        Invariant.Required(
                            sourceProperty.GetterSymbol,
                            "a matched getter contract has a source getter",
                            expression: "sourceProperty.GetterSymbol"
                        ),
                        indexParameters
                            .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                            .ToImmutableArray(),
                        contract.Type
                    )
                )
            } else {
                cast[BoundExpression](
                    BoundPropertyAccessExpression(
                        nil,
                        receiver,
                        sourcePropertyOwner as StructSymbol,
                        sourceProperty,
                        substitutedType: contract.Type,
                        narrowedType: nil,
                        interfaceType: sourcePropertyOwner as InterfaceSymbol
                    )
                )
            }
            bodies[getter] = AdapterMethodBody(access, contract.Type, contract.ReturnRefKind)
        }
        if contract.HasSetter {
            let value = ParameterSymbol("value", contract.Type)
            let setter = FunctionSymbol(
                "set_${slot.Name}",
                indexParameters.Add(value),
                TypeSymbol.Void,
                declaration: nil,
                $package: nil,
                Accessibility.Private,
                adapter
            ){IsSpecialName = true, IsInitOnlySetter = contract.IsInitOnly}
            property.SetterSymbol = setter
            let receiver = AdapterSourceReceiver(adapter, setter, sourceField, sourceMemberType, handleMode)
            let indexerReceiver = if !object.ReferenceEquals(sourcePropertyOwner, receiver.Type) {
                cast[BoundExpression](BoundConversionExpression(nil, sourcePropertyOwner, receiver))
            } else {
                receiver
            }
            let assignment BoundExpression = if contract.IsIndexer {
                cast[BoundExpression](
                    BoundUserInstanceCallExpression(
                        nil,
                        indexerReceiver,
                        Invariant.Required(
                            sourceProperty.SetterSymbol,
                            "a matched setter contract has a source setter",
                            expression: "sourceProperty.SetterSymbol"
                        ),
                        indexParameters
                            .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                            .Append(BoundVariableExpression(nil, value))
                            .ToImmutableArray(),
                        TypeSymbol.Void
                    )
                )
            } else {
                cast[BoundExpression](
                    BoundPropertyAssignmentExpression(
                        nil,
                        receiver,
                        sourcePropertyOwner as StructSymbol,
                        sourceProperty,
                        BoundVariableExpression(nil, value),
                        substitutedType: contract.Type,
                        interfaceType: sourcePropertyOwner as InterfaceSymbol
                    )
                )
            }
            bodies[setter] = AdapterMethodBody(assignment, TypeSymbol.Void)
        }
        return (property, bodies)
    }

    private func CreateImportedTargetUserSourceAdapterEvent(
        adapter StructSymbol,
        sourceField FieldSymbol,
        sourceMemberType TypeSymbol,
        handleMode bool,
        slot EventInfo,
        slotOwner TypeSymbol,
        sourceEvent EventSymbol,
        sourceEventOwner TypeSymbol
    )(Event EventSymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
        let contract = CreateImportedAdapterContractEvent(slot, slotOwner)
        let eventSymbol = EventSymbol(
            slot.Name,
            contract.Type,
            Accessibility.Private,
            isFieldLike: false,
            isVirtual: false,
            isOverride: false
        ){
            ExplicitInterfaceAddSlot = slot.AddMethod,
            ExplicitInterfaceRemoveSlot = slot.RemoveMethod,
            ExplicitInterfaceSlotContainingType = slotOwner
        }
        let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
        if slot.AddMethod != nil && sourceEvent.AddMethodSymbol != nil {
            let parameter = ParameterSymbol("value", contract.Type)
            let add = FunctionSymbol(
                "add_${slot.Name}",
                ImmutableArray.Create(parameter),
                TypeSymbol.Void,
                declaration: nil,
                $package: nil,
                Accessibility.Private,
                adapter
            ){IsSpecialName = true}
            eventSymbol.AddMethodSymbol = add
            let receiver = AdapterSourceReceiver(adapter, add, sourceField, sourceMemberType, handleMode)
            let call = BoundEventSubscriptionExpression(
                nil,
                receiver,
                sourceEventOwner,
                sourceEvent,
                BoundVariableExpression(nil, parameter),
                isAdd: true,
                contract.Type
            )
            bodies[add] = AdapterMethodBody(call, TypeSymbol.Void)
        }
        if slot.RemoveMethod != nil && sourceEvent.RemoveMethodSymbol != nil {
            let parameter = ParameterSymbol("value", contract.Type)
            let remove = FunctionSymbol(
                "remove_${slot.Name}",
                ImmutableArray.Create(parameter),
                TypeSymbol.Void,
                declaration: nil,
                $package: nil,
                Accessibility.Private,
                adapter
            ){IsSpecialName = true}
            eventSymbol.RemoveMethodSymbol = remove
            let receiver = AdapterSourceReceiver(adapter, remove, sourceField, sourceMemberType, handleMode)
            let call = BoundEventSubscriptionExpression(
                nil,
                receiver,
                sourceEventOwner,
                sourceEvent,
                BoundVariableExpression(nil, parameter),
                isAdd: false,
                contract.Type
            )
            bodies[remove] = AdapterMethodBody(call, TypeSymbol.Void)
        }
        return (eventSymbol, bodies)
    }

    private func GetUserSourceAdapterMethods(sourceMemberType TypeSymbol, name string) ImmutableArray[
        (Owner TypeSymbol, Method FunctionSymbol)
    ] {
        if sourceMemberType is InterfaceSymbol sourceInterface {
            let results = ImmutableArray.CreateBuilder[(Owner TypeSymbol, Method FunctionSymbol)]()
            for iface in sourceInterface.SelfAndAllBaseInterfaces() {
                iface.EnsureMembersResolved()
                for method in iface.Methods {
                    if method.Name != name ||
                        method.Accessibility != Accessibility.Public ||
                        method.HasExplicitInterfaceClause ||
                        method.ExplicitInterfaceClauseTarget != nil {
                        continue
                    }
                    if results.Any(
                        (candidate(Owner TypeSymbol, Method FunctionSymbol)) -> UserInterfaceAdapterMethodHides(
                            cast[InterfaceSymbol](candidate.Owner),
                            candidate.Method,
                            iface,
                            method
                        )
                    ) {
                        continue
                    }
                    // A base can precede its redeclaration through another inheritance branch.
                    for var i = results.Count - 1; i >= 0; i-- {
                        let candidate = results[i]
                        if UserInterfaceAdapterMethodHides(
                            iface,
                            method,
                            cast[InterfaceSymbol](candidate.Owner),
                            candidate.Method
                        ) {
                            results.RemoveAt(i)
                        }
                    }
                    results.Add((iface, method))
                }
            }
            return results.ToImmutable()
        }
        if sourceMemberType is StructSymbol sourceStruct {
            let results = ImmutableArray.CreateBuilder[(Owner TypeSymbol, Method FunctionSymbol)]()
            let effectiveMethods = TypeMemberModel
                .GetMethods(sourceStruct, name, MemberQuery.Instance(MemberKinds.Method))
                .ToHashSet()
            for ancestor in sourceStruct.GetHierarchy() {
                for method in ancestor.GetDeclaredInstanceMethods() {
                    if effectiveMethods.Contains(method) && method.Accessibility == Accessibility.Public {
                        results.Add((ancestor, method))
                    }
                }
            }
            return results.ToImmutable()
        }
        return TypeMemberModel
            .GetMethods(sourceMemberType, name, MemberQuery.Instance(MemberKinds.Method))
            .Where((candidate FunctionSymbol) -> candidate.Accessibility == Accessibility.Public)
            .Select((candidate FunctionSymbol) -> (candidate.ContainingType ?? sourceMemberType, candidate))
            .ToImmutableArray()
    }

    private func UserInterfaceAdapterMethodHides(
        owner InterfaceSymbol,
        method FunctionSymbol,
        inheritedOwner InterfaceSymbol,
        inheritedMethod FunctionSymbol
    ) bool {
        if object.ReferenceEquals(owner, inheritedOwner) {
            return object.ReferenceEquals(method, inheritedMethod)
        }
        // Equal contracts on unrelated constructed owners retain independent dispatch slots (ADR-0189).
        return owner
            .SelfAndAllBaseInterfaces()
            .Any((ancestor InterfaceSymbol) -> object.ReferenceEquals(ancestor, inheritedOwner)) &&
            BoundScope.FunctionSignaturesEqual(method, inheritedMethod) &&
            MethodContractsMatch(GetUserAdapterMethodContract(owner, method), inheritedMethod, inheritedOwner) &&
            MethodContractsMatch(GetUserAdapterMethodContract(inheritedOwner, inheritedMethod), method, owner)
    }

    private func MethodContractsMatch(
        target FunctionSymbol,
        source FunctionSymbol,
        sourceContainingType TypeSymbol
    ) bool {
        if target.TypeParameters.Length != source.TypeParameters.Length ||
            target.Parameters.Length != source.Parameters.Length ||
            target.ReturnRefKind != source.ReturnRefKind ||
            target.HasUnscopedRef != source.HasUnscopedRef {
            return false
        }
        let substitutions = Dictionary[TypeParameterSymbol, TypeSymbol]()
        AddAdapterOwnerSubstitutions(sourceContainingType, substitutions)
        for var i = 0; i < target.TypeParameters.Length; i++ {
            substitutions[source.TypeParameters[i]] = target.TypeParameters[i]
        }
        for var i = 0; i < target.TypeParameters.Length; i++ {
            if !AdapterGenericConstraintsMatch(target.TypeParameters[i], source.TypeParameters[i], substitutions) {
                return false
            }
        }
        if !AdapterTypesMatch(
            target.Type,
            SubstituteType(source.Type, substitutions, $scope.References!!.MapClrTypeToReferences)
        ) {
            return false
        }
        for var i = 0; i < target.Parameters.Length; i++ {
            if !target.Parameters[i].HasSameRefContract(source.Parameters[i]) ||
                !AdapterTypesMatch(
                    target.Parameters[i].Type,
                    SubstituteType(source.Parameters[i].Type, substitutions, $scope.References!!.MapClrTypeToReferences)
                ) {
                return false
            }
        }
        return true
    }

    private func AdapterGenericConstraintsMatch(
        target TypeParameterSymbol,
        source TypeParameterSymbol,
        substitutions IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if target.Constraint != source.Constraint ||
            target.HasReferenceTypeConstraint != source.HasReferenceTypeConstraint ||
            target.HasNullableReferenceTypeConstraint != source.HasNullableReferenceTypeConstraint ||
            target.HasNotNullConstraint != source.HasNotNullConstraint ||
            target.HasValueTypeConstraint != source.HasValueTypeConstraint ||
            target.HasDefaultConstructorConstraint != source.HasDefaultConstructorConstraint ||
            target.HasUnmanagedConstraint != source.HasUnmanagedConstraint {
            return false
        }
        let targetBounds = GetAdapterTypeParameterBounds(target, nil)
        let sourceBounds = GetAdapterTypeParameterBounds(source, substitutions)
        if targetBounds.Length != sourceBounds.Length {
            return false
        }
        for targetBound in targetBounds {
            if !sourceBounds.Any((sourceBound TypeSymbol) -> AdapterTypesMatch(targetBound, sourceBound)) {
                return false
            }
        }
        return true
    }

    private func GetAdapterTypeParameterBounds(
        parameter TypeParameterSymbol,
        substitutions IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]?
    ) ImmutableArray[TypeSymbol] {
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](3)
        let subst = if substitutions == nil {
            default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
        } else {
            Dictionary[TypeParameterSymbol, TypeSymbol](substitutions)
        }
        let mapClrType = $scope.References!!.MapClrTypeToReferences
        if parameter.ConstraintInterfaceType is {} interfaceBound {
            builder.Add(if subst == nil { interfaceBound } else { SubstituteType(interfaceBound, subst, mapClrType) })
        }
        if parameter.EffectiveClassConstraint is {} classBound {
            builder.Add(if subst == nil { classBound } else { SubstituteType(classBound, subst, mapClrType) })
        }
        if parameter.TypeParameterBound is {} dependentBound {
            let effectiveDependent TypeSymbol = if parameter.HasNullableClassBound {
                NullableTypeSymbol.Get(dependentBound)
            } else {
                dependentBound
            }
            builder.Add(
                if subst == nil { effectiveDependent } else { SubstituteType(effectiveDependent, subst, mapClrType) }
            )
        }
        return builder.ToImmutable()
    }

    private func ImportedMethodContractsMatch(
        target MethodInfo,
        targetOwner TypeSymbol,
        source MethodInfo,
        sourceOwner TypeSymbol
    ) bool {
        if target.IsGenericMethodDefinition != source.IsGenericMethodDefinition ||
            target.GetGenericArguments().Length != source.GetGenericArguments().Length ||
            RefCapabilities.GetReturnRefKind(target) != RefCapabilities.GetReturnRefKind(source) ||
            HasAdapterMethodUnscopedRef(target) != HasAdapterMethodUnscopedRef(source) ||
            !AdapterParameterMetadataSupported(target.ReturnParameter) ||
            !AdapterParameterMetadataSupported(source.ReturnParameter) ||
            !AdapterParameterMetadataMatches(target.ReturnParameter, source.ReturnParameter) ||
            TryDescribeUnsupportedImportedAdapterConstraints(target, out _) ||
            TryDescribeUnsupportedImportedAdapterConstraints(source, out _) {
            return false
        }
        let methodTypeParameters = target
            .GetGenericArguments()
            .Select(
                (parameter Type, index int32) -> TypeParameterSymbol(
                    parameter.Name,
                    index,
                    TypeParameterConstraint.Any,
                    TypeParameterVariance.None
                ){IsMethodTypeParameter = true}
            )
            .ToImmutableArray()
        if !methodTypeParameters.IsDefaultOrEmpty {
            let sourceTypeParameters = source
                .GetGenericArguments()
                .Select(
                    (parameter Type, index int32) -> TypeParameterSymbol(
                        parameter.Name,
                        index,
                        TypeParameterConstraint.Any,
                        TypeParameterVariance.None
                    ){IsMethodTypeParameter = true}
                )
                .ToImmutableArray()
            ApplyImportedGenericConstraints(
                target.GetGenericArguments(),
                methodTypeParameters,
                CreateImportedMethodTypeParameterMap(
                    target.GetGenericArguments(),
                    methodTypeParameters,
                    target.DeclaringType,
                    targetOwner
                ),
                targetOwner
            )
            ApplyImportedGenericConstraints(
                source.GetGenericArguments(),
                sourceTypeParameters,
                CreateImportedMethodTypeParameterMap(
                    source.GetGenericArguments(),
                    sourceTypeParameters,
                    source.DeclaringType,
                    sourceOwner
                ),
                sourceOwner
            )
            let constraintSubstitutions = Dictionary[TypeParameterSymbol, TypeSymbol]()
            for var i = 0; i < methodTypeParameters.Length; i++ {
                constraintSubstitutions[sourceTypeParameters[i]] = methodTypeParameters[i]
            }
            for var i = 0; i < methodTypeParameters.Length; i++ {
                if !AdapterGenericConstraintsMatch(
                    methodTypeParameters[i],
                    sourceTypeParameters[i],
                    constraintSubstitutions
                ) {
                    return false
                }
            }
        }
        if !AdapterTypesMatch(
            GetImportedAdapterMethodType(targetOwner, target, parameterIndex: nil, methodTypeParameters),
            GetImportedAdapterMethodType(sourceOwner, source, parameterIndex: nil, methodTypeParameters)
        ) {
            return false
        }
        let targetParameters = target.GetParameters()
        let sourceParameters = source.GetParameters()
        if targetParameters.Length != sourceParameters.Length {
            return false
        }
        for var i = 0; i < targetParameters.Length; i++ {
            let targetType = GetImportedAdapterMethodType(targetOwner, target, i, methodTypeParameters)
            let sourceType = GetImportedAdapterMethodType(sourceOwner, source, i, methodTypeParameters)
            if !RefCapabilities.ImportedParameterContractsMatch(
                targetParameters[i],
                targetType,
                sourceParameters[i],
                sourceType
            ) ||
                !AdapterParameterMetadataSupported(targetParameters[i]) ||
                !AdapterParameterMetadataSupported(sourceParameters[i]) ||
                !AdapterParameterMetadataMatches(targetParameters[i], sourceParameters[i]) ||
                !AdapterTypesMatch(targetType, sourceType) {
                return false
            }
        }
        return true
    }

    private func GetImportedAdapterMethodType(
        owner TypeSymbol,
        method MethodInfo,
        parameterIndex int32?,
        methodTypeParameters ImmutableArray[TypeParameterSymbol]
    ) TypeSymbol {
        var type = if parameterIndex is int32 index {
            MemberLookup.GetClrMethodParameterTypeSymbol(owner, method, index)
        } else {
            MemberLookup.GetClrMethodReturnTypeSymbol(owner, method)
        }
        if type is ByRefTypeSymbol byRef {
            type = byRef.PointeeType
        }
        return RemapImportedMethodTypeParameters(type, methodTypeParameters)
    }

    private func RemapImportedMethodTypeParameters(
        type TypeSymbol,
        methodTypeParameters ImmutableArray[TypeParameterSymbol]
    ) TypeSymbol {
        if methodTypeParameters.IsDefaultOrEmpty {
            return type
        }
        switch type {
            case parameter is TypeParameterSymbol when parameter.IsMethodTypeParameter &&
                uint32(parameter.Ordinal) < uint32(methodTypeParameters.Length) {
                return methodTypeParameters[parameter.Ordinal]
            }
            case imported is ImportedTypeSymbol when imported.Type.IsGenericParameter &&
                imported.Type.DeclaringMethod != nil &&
                uint32(imported.Type.GenericParameterPosition) < uint32(methodTypeParameters.Length) {
                return methodTypeParameters[imported.Type.GenericParameterPosition]
            }
            case imported is ImportedTypeSymbol when imported.OpenDefinition != nil &&
                !imported.TypeArguments.IsDefaultOrEmpty {
                return ImportedTypeSymbol.GetConstructed(
                    imported.Type,
                    imported.OpenDefinition,
                    imported
                        .TypeArguments
                        .Select(
                            (argument TypeSymbol) -> RemapImportedMethodTypeParameters(argument, methodTypeParameters)
                        )
                        .ToImmutableArray()
                )
            }
            default {
                if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    return NullableTypeSymbol.Get(
                        RemapImportedMethodTypeParameters(nullableUnderlying, methodTypeParameters)
                    )
                }
                if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                    return PlatformTypeSymbol.Get(
                        RemapImportedMethodTypeParameters(platformUnderlying, methodTypeParameters)
                    )
                }
                if type.TryGetNullabilityAnnotationBase(out var annotatedBase) &&
                    type.TryGetAnnotatedNullableFlags(out var annotatedFlags) {
                    return NullabilityAnnotatedTypeSymbol(
                        RemapImportedMethodTypeParameters(annotatedBase, methodTypeParameters),
                        annotatedFlags
                    )
                }
                if TypeSymbol.TrySubstituteCompositeType(
                    type,
                    (nested TypeSymbol) -> RemapImportedMethodTypeParameters(nested, methodTypeParameters),
                    out var composite
                ) {
                    return composite
                }
                return type
            }
        }
    }

    private func TryValidateStructuralAdaptationSource(
        syntax CallExpressionSyntax,
        target TypeSymbol,
        out source BoundExpression,
        out sourceMemberType TypeSymbol,
        out handleMode bool,
        out readOnlyHandle bool
    ) bool {
        let sourceSyntax = syntax.Arguments[0]
        handleMode = sourceSyntax is RefArgumentExpressionSyntax
        readOnlyHandle = false
        if sourceSyntax is RefArgumentExpressionSyntax refArgument {
            if refArgument.RefKindModifier.Text != "ref" || refArgument.Expression == nil {
                Diagnostics.ReportStructuralAdaptation(
                    syntax.Location,
                    "<invalid>",
                    target.Name,
                    "persistent-location adaptation requires 'ref' followed by a managed handle"
                )
                source = BoundErrorExpression(syntax)
                sourceMemberType = TypeSymbol.Error
                return false
            }
            source = Expressions.BindExpression(refArgument.Expression!!)
            if source is BoundErrorExpression {
                sourceMemberType = TypeSymbol.Error
                return false
            }
            if !ManagedReferenceTypes.TryGetElement(source.Type, out var element, out readOnlyHandle) {
                Diagnostics.ReportStructuralAdaptation(
                    syntax.Location,
                    source.Type.Name,
                    target.Name,
                    "the 'ref' operand must have type managed[T] or readonly managed[T]"
                )
                sourceMemberType = TypeSymbol.Error
                return false
            }
            sourceMemberType = element
            if !sourceMemberType.IsValueType {
                Diagnostics.ReportStructuralAdaptation(
                    syntax.Location,
                    source.Type.Name,
                    target.Name,
                    "class-valued handles are ambiguous; adapt the explicit dereference instead"
                )
                return false
            }
        } else {
            source = Expressions.BindExpression(sourceSyntax)
            sourceMemberType = source.Type
            if source is BoundErrorExpression {
                return false
            }
        }
        if ManagedReferenceOrigins.IsScopedHandle(source) {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                source.Type.Name,
                target.Name,
                "a scoped managed handle cannot be retained by an adapter"
            )
            return false
        }
        if NativeProtocolSafety.ContainsSavedProtocol(sourceMemberType) ||
            NativeProtocolSafety.ContainsSavedProtocol(source.Type) {
            Diagnostics.ReportNativeProtocol(
                syntax.Location,
                "native protocol values cannot escape through nominal adapt bridges"
            )
            return false
        }
        if sourceMemberType == TypeSymbol.Null || IsDefinitelyNullAdaptationSource(source) {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                sourceMemberType.Name,
                target.Name,
                "the null literal cannot be adapted to a non-null interface"
            )
            return false
        }
        if sourceMemberType.IsStatedNullable {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                sourceMemberType.Name,
                target.Name,
                "nullable sources must be narrowed before adaptation"
            )
            return false
        }
        if sourceMemberType == TypeSymbol.Void ||
            TypeSymbol.ContainsNeverType(sourceMemberType) ||
            sourceMemberType is StructSymbol{IsSharedClass: true} ||
            MemberLookupHandleQueries.IsImportedStaticClass(sourceMemberType) {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                sourceMemberType.Name,
                target.Name,
                "the source value cannot be retained as an adapter field"
            )
            return false
        }
        if sourceMemberType is ByRefTypeSymbol ||
            sourceMemberType is PointerTypeSymbol ||
            sourceMemberType is FunctionPointerTypeSymbol ||
            TypeSymbol.IsByRefLike(sourceMemberType) {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                sourceMemberType.Name,
                target.Name,
                "borrowed and ref-like sources cannot be retained by a heap adapter"
            )
            return false
        }
        if readOnlyHandle && !MemberLookupHandleQueries.HasImportedClrMemberSurface(sourceMemberType) {
            Diagnostics.ReportStructuralAdaptation(
                syntax.Location,
                sourceMemberType.Name,
                target.Name,
                "readonly managed-handle adaptation requires metadata-proven readonly source members"
            )
            return false
        }
        return true
    }

    private func IsDefinitelyNullAdaptationSource(expression BoundExpression) bool -> switch expression {
        case BoundLiteralExpression{Value: nil}: true
        case conversion is BoundConversionExpression: conversion.Expression.Type == TypeSymbol.Null ||
            IsDefinitelyNullAdaptationSource(conversion.Expression)
        case conditional is BoundConditionalExpression: IsDefinitelyNullAdaptationSource(conditional.WhenTrue) &&
            IsDefinitelyNullAdaptationSource(conditional.WhenFalse)
        default: false
    }

    private data class RichAnonymousCapture(Field FieldSymbol, IsMutable bool) : IEquatable[RichAnonymousCapture] { }

    private class RichAnonymousCaptureCollector : BoundTreeWalker {
        private let declared HashSet[VariableSymbol] = HashSet[VariableSymbol]()
        private let referenced HashSet[VariableSymbol] = HashSet[VariableSymbol]()

        protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
            declared.Add(node.Variable)
            base.VisitVariableDeclaration(node)
        }

        override func VisitExpression(node BoundExpression?) {
            if node is BoundVariableExpression variable {
                referenced.Add(variable.Variable)
                return
            }
            if node is BoundFunctionLiteralExpression literal {
                if literal.ClosedFirstArgument is {} closedArg {
                    VisitExpression(closedArg)
                }
                declared.UnionWith(literal.Function.Parameters)
                Visit(literal.Body)
                return
            }
            base.VisitExpression(node)
        }

        protected override func VisitAssignmentExpression(node BoundAssignmentExpression) {
            referenced.Add(node.Variable)
            base.VisitAssignmentExpression(node)
        }

        shared {
            internal func Collect(bodies Dictionary[FunctionSymbol, BoundBlockStatement]) ImmutableArray[
                VariableSymbol
            ] {
                let collector = RichAnonymousCaptureCollector()
                for (method, body) in bodies {
                    collector.declared.UnionWith(method.Parameters)
                    if method.ThisParameter != nil {
                        collector.declared.Add(method.ThisParameter)
                    }
                    collector.Visit(body)
                }
                return collector
                    .referenced
                    .Where((variable VariableSymbol) -> !collector.declared.Contains(variable))
                    .OrderBy((variable VariableSymbol) -> variable.DeclaringSyntax?.Span.Start ?? int32.MaxValue)
                    .ThenBy((variable VariableSymbol) -> variable.Name, StringComparer.Ordinal)
                    .ToImmutableArray()
            }
        }
    }

    private class RichAnonymousCaptureRewriter : BoundTreeRewriter {
        private let owner StructSymbol
        private let method FunctionSymbol
        private let captures Dictionary[VariableSymbol, RichAnonymousCapture]

        internal init(
            owner StructSymbol,
            method FunctionSymbol,
            captures Dictionary[VariableSymbol, RichAnonymousCapture]
        ) {
            this.owner = owner
            this.method = method
            this.captures = captures
        }

        protected override func RewriteVariableExpression(
            node BoundVariableExpression
        ) BoundExpression -> if captures.TryGetValue(node.Variable, out var capture) {
            ReadCapture(capture)
        } else {
            cast[BoundExpression](node)
        }

        protected override func RewriteAssignmentExpression(node BoundAssignmentExpression) BoundExpression {
            if !captures.TryGetValue(node.Variable, out var capture) || !capture.IsMutable {
                return base.RewriteAssignmentExpression(node)
            }
            return BoundIndirectAssignmentExpression(
                node.Syntax,
                ManagedReferenceTypes.Borrow(ReadCaptureField(capture)),
                RewriteExpression(node.Expression)
            )
        }

        protected override func RewriteFunctionLiteralExpression(node BoundFunctionLiteralExpression) BoundExpression {
            let body = cast[BoundBlockStatement](RewriteStatement(node.Body))
            let closedArg BoundExpression? = if node.ClosedFirstArgument != nil {
                RewriteExpression(node.ClosedFirstArgument)
            } else {
                default(BoundExpression?)
            }
            let captured = node
                .CapturedVariables
                .Where((variable VariableSymbol) -> !captures.ContainsKey(variable))
                .ToImmutableArray()
                .ToBuilder()
            if node.CapturedVariables.Any((variable VariableSymbol) -> captures.ContainsKey(variable)) &&
                method.ThisParameter != nil &&
                !captured.Contains(method.ThisParameter) {
                captured.Add(method.ThisParameter)
            }
            return node.WithRewritten(body, captured.ToImmutable(), closedArg)
        }

        private func ReadCapture(capture RichAnonymousCapture) BoundExpression {
            let field = ReadCaptureField(capture)
            return if capture.IsMutable {
                cast[BoundExpression](BoundDereferenceExpression(nil, ManagedReferenceTypes.Borrow(field)))
            } else {
                cast[BoundExpression](field)
            }
        }

        private func ReadCaptureField(
            capture RichAnonymousCapture
        ) BoundFieldAccessExpression -> BoundFieldAccessExpression(
            nil,
            BoundVariableExpression(
                nil,
                Invariant.Required(
                    method.ThisParameter,
                    "rich anonymous methods have a receiver",
                    expression: "method.ThisParameter"
                )
            ),
            owner,
            capture.Field
        )
    }

    private func BindImport($import ImportSyntax) {
        let sb = StringBuilder()
        for i in $import.IdentifiersWithDots {
            // ADR-0170: escaped segments (`import $class`) contribute their
            // unescaped name; dot separators pass through unchanged.
            sb.Append(i.ValueText)
        }
        let targetPath = sb.ToString()
        let localName = $import.AliasIdentifier?.ValueText ?? targetPath
        let importSymbol = ImportSymbol(localName, targetPath, $import)
        AttachDocumentation(importSymbol, $import)
        $scope.TryImport(importSymbol)
    }

    private func BindNonNullableTypeClause(syntax TypeClauseSyntax?) TypeSymbol? {
        if syntax == nil {
            return nil
        }
        if syntax.IsFunctionPointer {
            // ADR-0095 / issue #761: raw function-pointer type clause
            // `unmanaged[CC] (T1, T2, ...) -> R`. Bind the inner
            // parameter/return types eagerly so structural identity holds
            // across declarations even when the user spells the same
            // signature differently elsewhere.
            let fpParameterTypes = Invariant.Required(
                syntax.FunctionParameterTypes,
                "a function-pointer type clause (IsFunctionPointer) always carries its parameter-type list from the parser",
                expression: "syntax.FunctionParameterTypes"
            )
            let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](fpParameterTypes.Count)
            for var i = 0; i < fpParameterTypes.Count; i++ {
                let pt TypeSymbol? = BindTypeClause(fpParameterTypes[i])
                if pt == nil {
                    return nil
                }
                paramTypes.Add(pt)
            }
            let fpRet TypeSymbol? = if syntax.ReturnTypeClause != nil {
                BindTypeClause(syntax.ReturnTypeClause)
            } else {
                TypeSymbol.Void
            }
            if fpRet == nil {
                return nil
            }
            // ADR-0122 §9 / issue #1035: the managed function pointer
            // `*func(T1, T2) R` is callable directly via `calli`. Like the
            // `*T` raw pointer it is only legal inside an `unsafe` context.
            if syntax.IsManagedFunctionPointer {
                if !binderCtx.InUnsafeContext {
                    Diagnostics.ReportUnmanagedPointerOutsideUnsafe(
                        Invariant
                            .Required(
                                syntax.ManagedFunctionPointerStarToken,
                                "the parser sets the star token whenever IsManagedFunctionPointer (ManagedFunctionPointerFuncKeyword) is set",
                                expression: "syntax.ManagedFunctionPointerStarToken"
                            )
                            .Location
                    )
                    return nil
                }
                return FunctionPointerTypeSymbol.GetManaged(paramTypes.MoveToImmutable(), fpRet)
            }
            // ADR-0095 v2 / issue #3611 — the open CLR calling-convention
            // model. Collect the slot's identifiers in source order: the
            // first rides the dedicated token, the rest alternate with
            // comma separators on CallingConventionRestTokens.
            let conventionTokens = List[SyntaxToken]()
            if syntax.CallingConventionIdentifierToken != nil {
                conventionTokens.Add(syntax.CallingConventionIdentifierToken)
                for rest in syntax.CallingConventionRestTokens {
                    if rest is SyntaxToken{Kind: SyntaxKind.IdentifierToken} restIdentifier {
                        conventionTokens.Add(restIdentifier)
                    }
                }
            }
            // A single legacy name keeps the v1 closed-enum path — it
            // encodes as the legacy SignatureCallingConvention literal with
            // no modopts, byte-identical to what csc emits for
            // `delegate* unmanaged[Cdecl]<...>`.
            if conventionTokens.Count == 1 {
                let legacy CallingConvention? = switch conventionTokens[0].Text {
                    case "Cdecl": CallingConvention.Cdecl
                    case "Stdcall": CallingConvention.StdCall
                    case "Thiscall": CallingConvention.ThisCall
                    case "Fastcall": CallingConvention.FastCall
                    default: nil
                }
                if legacy is {} legacyConvention {
                    return FunctionPointerTypeSymbol.Get(legacyConvention, paramTypes.MoveToImmutable(), fpRet)
                }
            }
            // Every other slot shape — empty (bare platform default), a
            // single non-legacy name, or a combined list — resolves each
            // name against `System.Runtime.CompilerServices.CallConv{Name}`
            // (C#'s rule) and encodes as SignatureCallingConvention.Unmanaged
            // with the resolved types as return-type modopts in source order.
            let conventionNames = ImmutableArray.CreateBuilder[string](conventionTokens.Count)
            let conventionClrTypes = ImmutableArray.CreateBuilder[Type](conventionTokens.Count)
            for conventionToken in conventionTokens {
                let metadataName = "System.Runtime.CompilerServices.CallConv" + conventionToken.Text
                if !binderCtx.TryResolveType(metadataName, out var callConvType) {
                    Diagnostics.ReportFunctionPointerUnknownCallingConvention(
                        conventionToken.Location,
                        conventionToken.Text
                    )
                    return nil
                }
                conventionNames.Add(conventionToken.Text)
                conventionClrTypes.Add(callConvType)
            }
            return FunctionPointerTypeSymbol.GetUnmanagedExtended(
                conventionNames.MoveToImmutable(),
                conventionClrTypes.MoveToImmutable(),
                paramTypes.MoveToImmutable(),
                fpRet
            )
        }
        if syntax.IsFunction {
            // Phase 4.7: function-type clause `func(T1, T2, ...) R?`.
            // ADR-0043: `async func(P) R` aliases to `func(P) Task[R]` (with
            // carve-outs for void → Task and IAsyncEnumerable[T] → unchanged).
            // ADR-0102 follow-up / issue #818: the parameter list may
            // declare a trailing variadic slot `...T`. The structural rules
            // (at most one, last position, slice-typed) are enforced here
            // and the per-slot variadic flag is threaded into the cached
            // `FunctionTypeSymbol` so call-site pack / pass-through can
            // consult it.
            let fnParameterTypes = Invariant.Required(
                syntax.FunctionParameterTypes,
                "a function type clause (IsFunction) always carries its parameter-type list from the parser",
                expression: "syntax.FunctionParameterTypes"
            )
            let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](fnParameterTypes.Count)
            let variadicFlagsBuilder = ImmutableArray.CreateBuilder[bool](fnParameterTypes.Count)
            var anyVariadic = false
            var firstVariadicSeen = false
            for var i = 0; i < fnParameterTypes.Count; i++ {
                let paramSyntax = fnParameterTypes[i]
                var pt TypeSymbol? = BindTypeClause(paramSyntax)
                if pt == nil {
                    return nil
                }
                let isVariadicSlot = syntax.IsParameterVariadic(i)
                if isVariadicSlot {
                    anyVariadic = true
                    if firstVariadicSeen {
                        Diagnostics.ReportMultipleVariadicParameters(paramSyntax.Location, "<arg$i>")
                    }
                    firstVariadicSeen = true
                    if i < fnParameterTypes.Count - 1 {
                        Diagnostics.ReportVariadicParameterMustBeLast(paramSyntax.Location, "<arg$i>")
                    }
                    // ADR-0102 follow-up / issue #818: the user writes
                    // `...T` and the stored parameter type is the slice
                    // `[]T`, matching the named-delegate convention so
                    // call-site pack / pass-through can share machinery.
                    if pt != TypeSymbol.Error {
                        pt = VariadicCarriers.ResolveDeclaredParameterType(pt)
                    }
                }
                paramTypes.Add(pt)
                variadicFlagsBuilder.Add(isVariadicSlot)
            }
            let fnReturnTypeClauseSyntax TypeClauseSyntax? = syntax.ReturnTypeClause
            var ret TypeSymbol? = if fnReturnTypeClauseSyntax != nil {
                BindTypeClause(fnReturnTypeClauseSyntax)
            } else {
                TypeSymbol.Void
            }
            if ret == nil {
                return nil
            }
            if syntax.IsAsyncFunction {
                if IsTaskShapedReturn(ret) {
                    Diagnostics.ReportAsyncFunctionTypeClauseHasExplicitTaskReturn(
                        Invariant
                            .Required(
                                fnReturnTypeClauseSyntax,
                                "ret is task-shaped only when it was bound from an explicit return-type clause above",
                                expression: "fnReturnTypeClauseSyntax"
                            )
                            .Location,
                        ret.Name
                    )
                    return nil
                }
                // ADR-0041 iterator carve-out — same logic as
                // BindReturnTypeClause(isAsync=true) at function declarations.
                let asyncRet = ret
                if asyncRet is SequenceTypeSymbol seq {
                    ret = AsyncSequenceTypeSymbol.Get(seq.ElementType)
                } else if ret.TryGetPlatformUnderlying(out var platformUnderlying) &&
                    platformUnderlying is SequenceTypeSymbol platformSeq {
                    ret = PlatformTypeSymbol.Get(AsyncSequenceTypeSymbol.Get(platformSeq.ElementType))
                } else if asyncRet.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                    nullableUnderlying is SequenceTypeSymbol innerSeq {
                    ret = NullableTypeSymbol.Get(AsyncSequenceTypeSymbol.Get(innerSeq.ElementType))
                } else if !IsAsyncIteratorReturnType(asyncRet) {
                    ret = lambdas.WrapAsTask(asyncRet)
                }
            }
            // Issue #3501 A2: a parameter slot may carry the ADR-0060
            // `ref`/`out`/`in` modifier — `(ref int32) -> void`. Func/Action
            // cannot represent by-ref type arguments, so such a shape binds
            // to a compiler-synthesized delegate (cached per shape, emitted
            // through the ADR-0059 named-delegate path) instead of a
            // FunctionTypeSymbol.
            if !syntax.FunctionParameterRefKindTokens.IsDefaultOrEmpty &&
                syntax.FunctionParameterRefKindTokens.Any((token SyntaxToken?) -> token != nil) {
                let boundParamTypes = paramTypes.MoveToImmutable()
                let refParameters = ImmutableArray.CreateBuilder[ParameterSymbol](boundParamTypes.Length)
                for var i = 0; i < boundParamTypes.Length; i++ {
                    let refKindToken = syntax.FunctionParameterRefKindToken(i)
                    var refKind = switch refKindToken?.Text {
                        case "ref": RefKind.Ref
                        case "out": RefKind.Out
                        case "in": RefKind.In
                        default: RefKind.None
                    }
                    if refKind != RefKind.None && syntax.IsParameterVariadic(i) {
                        // ADR-0060 §8: a variadic slot cannot also carry a
                        // ref-kind modifier — same rule as declared parameters.
                        Diagnostics.ReportRefKindOnVariadicParameter(fnParameterTypes[i].Location, "<arg$i>")
                        refKind = RefKind.None
                    }
                    refParameters.Add(ParameterSymbol("arg$i", boundParamTypes[i], refKind: refKind))
                }
                return $scope
                    .GetSynthesizedRefDelegateCache()
                    .GetOrCreate(
                        refParameters.MoveToImmutable(),
                        ret ?? TypeSymbol.Void,
                        $scope.GetCurrentDeclaringPackageName()
                    )
            }
            let variadicFlags = if anyVariadic {
                variadicFlagsBuilder.MoveToImmutable()
            } else {
                default(ImmutableArray[bool])
            }
            let functionType = FunctionTypeSymbol.Get(
                paramTypes.MoveToImmutable(),
                variadicFlags,
                ret ?? TypeSymbol.Void
            )
            return functionType
        }
        if syntax.IsTuple {
            // Phase 4.5: tuple type clause `(T1, T2, ...)`. IsTuple implies the
            // parser set TupleElements and CloseParenToken.
            let tupleElements = Invariant.Required(
                syntax.TupleElements,
                "IsTuple implies the parser set TupleElements",
                expression: "syntax.TupleElements"
            )
            if tupleElements.Count < 2 {
                let closeParenToken = Invariant.Required(
                    syntax.CloseParenToken,
                    "IsTuple implies the parser set CloseParenToken",
                    expression: "syntax.CloseParenToken"
                )
                Diagnostics.ReportUnexpectedToken(
                    closeParenToken.Location,
                    closeParenToken.Kind,
                    SyntaxKind.IdentifierToken
                )
                return nil
            }
            let elements = ImmutableArray.CreateBuilder[TypeSymbol](tupleElements.Count)
            let elementNames = ImmutableArray.CreateBuilder[string?](tupleElements.Count)
            var anyElementName = false
            for var i = 0; i < tupleElements.Count; i++ {
                let elementType TypeSymbol? = BindTypeClause(tupleElements[i])
                if elementType == nil {
                    return nil
                }
                elements.Add(elementType)
                // ADR-0172: `(line int32, column int32)` — the parser stored
                // each element's optional name on the element clause.
                let nameToken SyntaxToken? = tupleElements[i].TupleElementNameToken
                elementNames.Add(nameToken?.ValueText)
                anyElementName |= nameToken != nil
            }
            let names = if anyElementName { elementNames.MoveToImmutable() } else { ImmutableArray[string?].Empty }
            if anyElementName {
                TupleElementNameValidation.Validate(
                    Diagnostics,
                    names,
                    (i int32) -> Invariant
                        .Required(
                            tupleElements[i].TupleElementNameToken,
                            "validation only visits named elements",
                            expression: "tupleElements[i].TupleElementNameToken"
                        )
                        .Location
                )
            }
            return TupleTypeSymbol.Get(elements.MoveToImmutable(), names)
        }
        if syntax.IsMap {
            // ADR-0104: map type clause `map[K,V]`. IsMap implies the parser
            // set MapKeyType/MapValueType.
            let keyType TypeSymbol? = BindTypeClause(
                Invariant.Required(
                    syntax.MapKeyType,
                    "IsMap implies the parser set MapKeyType",
                    expression: "syntax.MapKeyType"
                )
            )
            let valueType TypeSymbol? = BindTypeClause(
                Invariant.Required(
                    syntax.MapValueType,
                    "IsMap implies the parser set MapValueType",
                    expression: "syntax.MapValueType"
                )
            )
            if keyType == nil || valueType == nil {
                return nil
            }
            return MapTypeSymbol.Get(keyType, valueType)
        }
        if !syntax.HasQualifier &&
            !syntax.HasTypeArguments &&
            syntax.Identifier is {Text: "bytestring"} byteStringName &&
            binderCtx.CanUseIntrinsicAlias($scope, byteStringName, function) {
            return ApplyArraySuffix(syntax, LookupType(byteStringName, -1)!!)
        }
        if !syntax.HasQualifier &&
            syntax.HasTypeArguments &&
            syntax.Identifier is {} spanName &&
            binderCtx.CanUseSpanAlias($scope, spanName, function) {
            let arguments = Invariant.Required(
                syntax.TypeArguments,
                "HasTypeArguments establishes the span argument list",
                expression: "syntax.TypeArguments"
            )
            if arguments.Count != 1 {
                Diagnostics.ReportNativeSpanType(
                    syntax.Location,
                    "span[T] and readonly span[T] require exactly one element type"
                )
                return nil
            }
            let element = BindTypeClause(arguments[0])
            if element == nil || element == TypeSymbol.Error {
                return nil
            }
            if element == TypeSymbol.Void ||
                (element is ByRefTypeSymbol or PointerTypeSymbol or FunctionPointerTypeSymbol) ||
                TypeSymbol.IsByRefLike(element) {
                Diagnostics.ReportNativeSpanType(
                    arguments[0].Location,
                    "CLR spans require an ordinary heap-storable element type"
                )
                return nil
            }
            if !ClrSpanTypes.TryResolveDefinition(
                $scope.References!!,
                syntax.ReadOnlySpanModifier != nil,
                out var definition
            ) {
                Diagnostics.ReportNativeSpanType(
                    syntax.Location,
                    "the target core library must provide CLR Span[T] and ReadOnlySpan[T]"
                )
                return nil
            }
            var symbolic = false
            let erasedElement = if element is EnumSymbol { typeof(int32) } else { typeof(object) }
            return ApplyArraySuffix(
                syntax,
                ImportedTypeSymbol.GetConstructed(
                    definition.MakeGenericType(ProjectGenericArgument(element, erasedElement, &symbolic)),
                    definition,
                    ImmutableArray.Create(element)
                )
            )
        }
        if !syntax.HasQualifier &&
            syntax.HasTypeArguments &&
            syntax.Identifier is {Text: "managed"} managedName &&
            binderCtx.CanUseIntrinsicAlias($scope, managedName, function) {
            let arguments = Invariant.Required(
                syntax.TypeArguments,
                "HasTypeArguments establishes the argument list",
                expression: "syntax.TypeArguments"
            )
            if arguments.Count != 1 {
                Diagnostics.ReportManagedReference(
                    syntax.Location,
                    "managed[T] and readonly managed[T] require one referent type"
                )
                return nil
            }
            let managedElement TypeSymbol? = BindTypeClause(arguments[0])
            if managedElement == nil || managedElement == TypeSymbol.Error {
                return nil
            }
            if managedElement == TypeSymbol.Void ||
                (managedElement is ByRefTypeSymbol or PointerTypeSymbol or FunctionPointerTypeSymbol) ||
                TypeSymbol.IsByRefLike(managedElement) {
                Diagnostics.ReportManagedReference(
                    arguments[0].Location,
                    "the referent must be an ordinary heap-storable type"
                )
                return nil
            }
            if !ManagedReferenceTypes.TryResolveDefinition(
                $scope.References!!,
                syntax.ReadOnlyManagedModifier != nil,
                out var definition
            ) {
                Diagnostics.ReportManagedReference(
                    syntax.Location,
                    "reference the matching Gsharp.Runtime.Values runtime"
                )
                return nil
            }
            var symbolic = false
            let clrElement = ProjectGenericArgument(managedElement, typeof(object), &symbolic)
            return ApplyArraySuffix(
                syntax,
                ImportedTypeSymbol.GetConstructed(
                    definition.MakeGenericType(clrElement),
                    definition,
                    ImmutableArray.Create(managedElement)
                )
            )
        }
        if !syntax.HasQualifier &&
            syntax.HasTypeArguments &&
            syntax.Identifier is {} nativeName &&
            binderCtx.CanUseNativeBufferAlias($scope, nativeName, function) {
            let arguments = Invariant.Required(
                syntax.TypeArguments,
                "HasTypeArguments means the parser supplied a generic argument list",
                expression: "syntax.TypeArguments"
            )
            if arguments.Count != 1 {
                Diagnostics.ReportNativeSliceType(
                    syntax.Location,
                    "slice[T] and array[T] require exactly one element type"
                )
                return nil
            }
            let bufferElement TypeSymbol? = BindTypeClause(arguments[0])
            if bufferElement == nil || bufferElement == TypeSymbol.Error {
                return nil
            }
            if syntax.Identifier!!.ValueText == "array" {
                return ApplyArraySuffix(syntax, SliceTypeSymbol.Get(bufferElement))
            }
            if bufferElement == TypeSymbol.Void ||
                (bufferElement is ByRefTypeSymbol or PointerTypeSymbol or FunctionPointerTypeSymbol) ||
                TypeSymbol.IsByRefLike(bufferElement) {
                Diagnostics.ReportNativeSliceType(
                    arguments[0].Location,
                    "native slices require an ordinary heap-storable element type"
                )
                return nil
            }
            if !NativeSliceTypes.TryResolveDefinition(
                $scope.References!!,
                syntax.ReadOnlySliceModifier != nil,
                out var definition
            ) {
                Diagnostics.ReportNativeSliceRuntime(syntax.Location)
                return nil
            }
            var symbolic = false
            let clrElement = ProjectGenericArgument(bufferElement, typeof(object), &symbolic)
            return ApplyArraySuffix(
                syntax,
                ImportedTypeSymbol.GetConstructed(
                    definition.MakeGenericType(clrElement),
                    definition,
                    ImmutableArray.Create(bufferElement)
                )
            )
        }
        if syntax.IsChannel {
            // ADR-0174 D2: `chan[T]` / `in chan[T]` / `out chan[T]`. The
            // parser recovers the retired `chan T` shape under GS0567 and it
            // binds here as if the canonical spelling had been written.
            let elementType TypeSymbol? = BindTypeClause(
                Invariant.Required(
                    syntax.ChanElementType,
                    "IsChannel implies the parser set ChanElementType",
                    expression: "syntax.ChanElementType"
                )
            )
            if elementType == nil {
                return nil
            }
            let direction = switch syntax.ChanDirectionToken?.Text {
                case "in": ChannelDirection.In
                case "out": ChannelDirection.Out
                default: ChannelDirection.Both
            }
            return ChannelTypeSymbol.Get(elementType, direction)
        }
        // Issue #1046: an array/slice whose element is itself a (non-identifier)
        // nested type clause — jagged arrays `[][]T`, arrays of pointers `[]*T`,
        // arrays of maps `[]map[K,V]`, etc. The element is bound recursively and
        // wrapped in the appropriate slice/array symbol, mirroring the flat
        // identifier-element path below.
        if syntax.IsArray && syntax.HasNestedArrayElement {
            let nestedElement TypeSymbol? = BindTypeClause(syntax.ArrayElementType)
            if nestedElement == nil {
                return nil
            }
            return ApplyArraySuffix(syntax, nestedElement)
        }
        // ADR-0040: sequence type clause `sequence[T]`.
        // ADR-0042: `async sequence[T]` resolves to IAsyncEnumerable[T] in any
        // type-clause position; the unmodified `sequence[T]` stays IEnumerable[T]
        // (with the ADR-0041 implicit swap applied separately at function
        // return-type binding sites).
        if syntax.IsSequence {
            let elementType TypeSymbol? = BindTypeClause(syntax.SequenceElementType)
            if elementType == nil {
                return nil
            }
            if syntax.IsAsyncSequence {
                return AsyncSequenceTypeSymbol.Get(elementType)
            }
            return SequenceTypeSymbol.Get(elementType)
        }
        // ADR-0039: pointer type clause `*T`.
        if syntax.IsPointer {
            let pointeeType TypeSymbol? = BindTypeClause(syntax.PointerPointeeType)
            if pointeeType == nil {
                return nil
            }
            // ADR-0122 / issue #1014: inside an `unsafe` context the prefix
            // `*T` denotes an *unmanaged* raw pointer (CLR ELEMENT_TYPE_PTR),
            // which — unlike the managed by-ref form — is legal as a field,
            // local, and plain P/Invoke parameter type. Outside an unsafe
            // context `*T` keeps its historical meaning of a managed by-ref
            // pointer (ELEMENT_TYPE_BYREF, `T&`).
            if binderCtx.InUnsafeContext {
                // ADR-0122 §3 / issue #1033: `*void` is the true void-element
                // pointer (CLR ELEMENT_TYPE_PTR over ELEMENT_TYPE_VOID), the
                // faithful mapping of C# `void*`. It is an explicitly legal
                // pointer type even though `void` is not a blittable pointee:
                // it may not be dereferenced/indexed/advanced (the binder
                // rejects those — GS0403) but it round-trips through
                // `nint`/`IntPtr` and casts to/from typed pointers `*T`.
                let location = Invariant
                    .Required(
                        syntax.PointerPointeeType,
                        "IsPointer implies the parser set PointerPointeeType",
                        expression: "syntax.PointerPointeeType"
                    )
                    .Location
                if $scope.IsDeferringUserGenericConstraintChecks() {
                    $scope
                        .GetPendingUserGenericConstraintChecks()
                        .Add(
                            PendingUserGenericConstraintCheck(
                                Diagnostics,
                                ImmutableArray[TypeParameterSymbol].Empty,
                                ImmutableArray.Create[TypeSymbol](pointeeType),
                                location,
                                () -> ReportIllegalUnmanagedPointee(pointeeType, location)
                            )
                        )
                } else {
                    ReportIllegalUnmanagedPointee(pointeeType, location)
                }
                return PointerTypeSymbol.Get(pointeeType)
            }
            return ByRefTypeSymbol.Get(pointeeType)
        }
        // Phase 4.4 / ADR-0020: if the type clause carries a type-argument list,
        // first try to resolve the identifier as an open generic CLR type via
        // imports (mangled name `Name`N`). This lets users write `List[int]` or
        // `Dictionary[string, int]` directly. Falls through to the regular
        // identifier lookup (covering GSharp generic interfaces/structs) when
        // the import-search does not produce a match.
        // Issue #526: only enter this path for the simple single-identifier form;
        // dotted-qualifier names (`Outer.Inner`) are routed through
        // <see cref="BindQualifiedTypeName"/> below, which handles the
        // arity-mangled lookup for a generic NESTED type itself.
        // HasTypeArguments implies the parser set TypeArguments; the
        // single-identifier form (HasQualifier false) implies Identifier is
        // set (both are dereferenced unconditionally by the fallthrough
        // identifier-lookup path below too).
        let identifierToken = Invariant.Required(
            syntax.Identifier,
            "the single-identifier type-clause form has an Identifier token",
            expression: "syntax.Identifier"
        )
        let topLevelTypeArgumentCount = if syntax.HasTypeArguments {
            Invariant
                .Required(
                    syntax.TypeArguments,
                    "HasTypeArguments implies the parser set TypeArguments",
                    expression: "syntax.TypeArguments"
                )
                .Count
        } else {
            0
        }
        if !syntax.HasQualifier &&
            syntax.HasTypeArguments &&
            $scope.TryLookupImportedGenericClass(
                identifierToken.ValueText,
                topLevelTypeArgumentCount,
                out var clrOpenType,
                out var genericAmbiguity
            ) &&
            ImportedGenericTypeHasPrecedence(identifierToken.ValueText, topLevelTypeArgumentCount, clrOpenType) {
            if genericAmbiguity != nil {
                Diagnostics.ReportAmbiguousImportedTypeReference(
                    identifierToken.Location,
                    identifierToken.ValueText,
                    genericAmbiguity
                )
                return nil
            }
            ReportUnsupportedCompilerFeatureTypeDefinition(identifierToken.Location, clrOpenType)
            let topLevelTypeArguments = Invariant.Required(
                syntax.TypeArguments,
                "HasTypeArguments implies the parser set TypeArguments",
                expression: "syntax.TypeArguments"
            )
            let clrArgs = [topLevelTypeArguments.Count]Type
            let symbolicArgs = ImmutableArray.CreateBuilder[TypeSymbol](topLevelTypeArguments.Count)
            var hasSymbolicArg = false
            for var i = 0; i < topLevelTypeArguments.Count; i++ {
                let ta TypeSymbol? = BindTypeClause(topLevelTypeArguments[i])
                if ta == nil {
                    return nil
                }
                symbolicArgs.Add(ta)
                if ReportByRefLikeGenericTypeArgument(
                    Diagnostics,
                    ta,
                    topLevelTypeArguments[i].Identifier?.Location ?? identifierToken.Location,
                    clrOpenType,
                    i
                ) {
                    return nil
                }
                // Issue #2391: this caller alone retains the established Int32
                // ride-through for a top-level source enum.
                let erasedArgument = if ta is EnumSymbol { typeof(int32) } else { typeof(object) }
                clrArgs[i] = ProjectGenericArgument(ta, erasedArgument, &hasSymbolicArg)
            }
            // Issue #4032: MetadataLoadContext's MakeGenericType does not
            // validate constraints, so ask them here.
            if ReportUnsatisfiedGenericTypeConstraint(
                Diagnostics,
                clrOpenType,
                clrArgs,
                symbolicArgs.ToImmutable(),
                identifierToken.Location,
                bindingScope: $scope
            ) {
                return nil
            }
            try {
                let closed = clrOpenType.MakeGenericType(clrArgs)
                if hasSymbolicArg ||
                    clrOpenType.FullName?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true ||
                    NativeSliceTypes.IsDefinition(closed, out _) ||
                    ManagedReferenceTypes.IsDefinition(closed, out _) {
                    // #313 / #671: keep the symbolic type arguments alongside
                    // the type-erased closed CLR shape so call-site inference,
                    // return-type substitution, and user-type emit can recover
                    // the real type argument.
                    return ApplyArraySuffix(
                        syntax,
                        ImportedTypeSymbol.GetConstructed(closed, clrOpenType, symbolicArgs.MoveToImmutable())
                    )
                }
                // Issue #1354: a fully-concrete closed generic whose argument is a
                // nullable *reference* type (e.g. `List[string?]`) loses the inner
                // `?` when projected onto the CLR closed type (`string?` collapses
                // to `string`). Preserve it by attaching the DFS nullable-flags
                // array — the exact shape the metadata importer produces for
                // imported members (see ClrNullability) — so the emitter re-stamps
                // a `[NullableAttribute]` and the inner nullability round-trips.
                let concrete = ResolveClrTypeClauseSymbol(closed)
                if !closed.IsValueType {
                    let symArgs = symbolicArgs.ToImmutable()
                    let flagsBuilder = ImmutableArray.CreateBuilder[uint8]()
                    flagsBuilder.Add(uint8(1))
                    for symArg in symArgs {
                        flagsBuilder.AddRange(NullableFlagsBuilder.Build(symArg))
                    }
                    let flags = flagsBuilder.ToImmutable()
                    if flags.Contains(uint8(2)) {
                        return ApplyArraySuffix(syntax, NullabilityAnnotatedTypeSymbol(concrete, flags))
                    }
                }
                return ApplyArraySuffix(syntax, concrete)
            } catch (ArgumentException) {
                Diagnostics.ReportTypeNotGeneric(identifierToken.Location, identifierToken.ValueText)
                return nil
            }
        }
        var element TypeSymbol?
        if syntax.HasQualifier {
            // Issue #526: dotted-qualifier name `Outer.Inner` (or `A.B.C`).
            // Resolves to a (possibly nested) CLR type, honoring imports for
            // the outer prefix and `Type.GetNestedType` for the remaining
            // segments. When the deepest segment is generic and the clause
            // carries a type-argument list, `BindQualifiedTypeName` constructs
            // the closed type via `MakeGenericType`.
            element = BindQualifiedTypeName(syntax)
            if element == nil {
                return nil
            }
            // ADR-0047 §6 / #175: obsolete-use reporting still applies.
            ReportObsoleteUseIfApplicable(identifierToken.Location, element, element.Name)
            ReportUnsupportedCompilerFeatureTypeDefinition(identifierToken.Location, element)
            // BindQualifiedTypeName already consumed `syntax.TypeArguments` if
            // there was an arity match; skip the single-identifier generic
            // construction branch below by falling straight through to the
            // array-suffix path at the end of this method.
        } else {
            // Issue #1051: resolve by (name, arity) so that a same-named type
            // and a generic of different arity coexist. With a type-argument
            // list, prefer the matching generic definition; without one, prefer
            // the arity-0 type.
            let requestedArity = if syntax.HasTypeArguments {
                Invariant
                    .Required(
                        syntax.TypeArguments,
                        "HasTypeArguments implies the parser set TypeArguments",
                        expression: "syntax.TypeArguments"
                    )
                    .Count
            } else {
                0
            }
            element = LookupType(
                identifierToken.ValueText,
                requestedArity,
                out var ambiguousAcrossImportedPackages,
                out var importedTypeAmbiguity
            )
            // Issue #3734: unlike the source-type collision below, an imported
            // homonym still RESOLVES — first-import-wins — so the reference is
            // reported and binding continues with the chosen candidate.
            if importedTypeAmbiguity != nil {
                Diagnostics.ReportAmbiguousImportedTypeReference(
                    identifierToken.Location,
                    identifierToken.ValueText,
                    importedTypeAmbiguity
                )
            }
            if element == nil {
                let ambiguousAtRequestedArity = ambiguousAcrossImportedPackages &&
                    $scope.IsImportedSourceTypeAmbiguousAtArity(identifierToken.ValueText, requestedArity)
                if !ambiguousAtRequestedArity && syntax.HasTypeArguments {
                    let missingExpectedArity = GetTypeClauseExpectedArityForUnqualified(
                        identifierToken,
                        nil,
                        requestedArity
                    )
                    if missingExpectedArity > 0 {
                        let failedArgs = Invariant.Required(
                            syntax.TypeArguments,
                            "HasTypeArguments implies the parser set TypeArguments",
                            expression: "syntax.TypeArguments"
                        )
                        BindTypeClauseArgumentsForRejectionRecovery(failedArgs)
                        ReportInvalidTypeClauseTypeArguments(
                            identifierToken.Location,
                            identifierToken.ValueText,
                            missingExpectedArity,
                            requestedArity
                        )
                        return nil
                    }
                }
                // Issue #2455: "ambiguous between imported packages" and "no
                // match at all" are different failure modes and deserve
                // different diagnostics — ambiguous means two or more
                // colliding same-named top-level types are each imported, not
                // that the type is undefined.
                if ambiguousAcrossImportedPackages {
                    if syntax.HasTypeArguments && syntax.TypeArguments is {} ambiguousArgs {
                        BindTypeClauseArgumentsForRejectionRecovery(ambiguousArgs)
                    }
                    Diagnostics.ReportAmbiguousSourceType(identifierToken.Location, identifierToken.ValueText)
                } else {
                    Diagnostics.ReportUndefinedType(identifierToken.Location, identifierToken.ValueText)
                }
                return nil
            }
            // ADR-0047 §6 / #175: report obsolete-use for any named struct,
            // class, interface, or enum reference appearing in type position
            // (parameter types, return types, field types, generic-argument
            // positions, type aliases, etc.).
            ReportObsoleteUseIfApplicable(identifierToken.Location, element, element.Name)
            ReportUnsupportedCompilerFeatureTypeDefinition(identifierToken.Location, element)
            if element is EnumSymbol nestedEnum {
                element = EnumSymbol.ConstructNestedFromTypeParameterScope(nestedEnum, binderCtx.CurrentTypeParameters)
            }
            // Phase 4.3c / ADR-0020: handle generic type construction `Foo[T1, T2]` in
            // type position (currently interfaces; structs follow up later).
            if syntax.HasTypeArguments {
                let elementTypeArguments = Invariant.Required(
                    syntax.TypeArguments,
                    "HasTypeArguments implies the parser set TypeArguments",
                    expression: "syntax.TypeArguments"
                )
                let openArity = GetOpenGenericTypeArity(element)
                if openArity != elementTypeArguments.Count {
                    BindTypeClauseArgumentsForRejectionRecovery(elementTypeArguments)
                    let expectedArity = GetTypeClauseExpectedArityForUnqualified(
                        identifierToken,
                        element,
                        elementTypeArguments.Count
                    )
                    ReportInvalidTypeClauseTypeArguments(
                        identifierToken.Location,
                        identifierToken.ValueText,
                        expectedArity,
                        elementTypeArguments.Count
                    )
                    return nil
                }
                let typeArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](elementTypeArguments.Count)
                var anyArgFailed = false
                for var i = 0; i < elementTypeArguments.Count; i++ {
                    let ta TypeSymbol? = BindTypeClause(elementTypeArguments[i])
                    if ta == nil {
                        anyArgFailed = true
                        continue
                    }
                    if ReportByRefLikeGenericTypeArgument(
                        Diagnostics,
                        ta,
                        elementTypeArguments[i].Identifier?.Location ?? identifierToken.Location
                    ) {
                        anyArgFailed = true
                        continue
                    }
                    typeArgsBuilder.Add(ta)
                }
                if anyArgFailed {
                    return nil
                }
                let typeArgs = typeArgsBuilder.MoveToImmutable()
                if element is InterfaceSymbol iface {
                    // Issues #4089/#4090: a G#-declared generic INTERFACE
                    // reaches the same symbolic construction as a class, and
                    // was never constraint-checked at all — its type-parameter
                    // constraints are resolved only when its members bind,
                    // which is after every class body (#2519).
                    let def = iface.Definition ?? iface
                    let ownParams = def.DeclaredTypeParameters
                    let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
                    let effectiveEnclosingArgs = if !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                        iface.EnclosingTypeArguments
                    } else {
                        enclosingParams.CastArray[TypeSymbol]()
                    }
                    let (checkParams, checkArgs) = if !enclosingParams.IsDefaultOrEmpty &&
                        effectiveEnclosingArgs.Length == enclosingParams.Length {
                        (enclosingParams.AddRange(ownParams), effectiveEnclosingArgs.AddRange(typeArgs))
                    } else {
                        (ownParams, typeArgs)
                    }
                    CheckUserGenericTypeClauseConstraints(checkParams, checkArgs, identifierToken.Location)
                    element = InterfaceSymbol.Construct(iface, typeArgs, $scope.References!!.MapClrTypeToReferences)
                } else if element is StructSymbol genericStruct {
                    // Issue #4067: the G#-declared twin of #4037's rule. This
                    // is the site `class Unf[T] : GsHandler[T]` reaches — a
                    // source generic base is closed by symbol substitution
                    // here, never by `Type.MakeGenericType`, so #4037's
                    // checker never sees it. Issues #4089/#4090: queued rather
                    // than asked here, and now also asks the CLOSED question.
                    let def = genericStruct.Definition ?? genericStruct
                    let ownParams = def.DeclaredTypeParameters
                    let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
                    let effectiveEnclosingArgs = if !genericStruct.EnclosingTypeArguments.IsDefaultOrEmpty {
                        genericStruct.EnclosingTypeArguments
                    } else {
                        enclosingParams.CastArray[TypeSymbol]()
                    }
                    let (checkParams, checkArgs) = if !enclosingParams.IsDefaultOrEmpty &&
                        effectiveEnclosingArgs.Length == enclosingParams.Length {
                        (enclosingParams.AddRange(ownParams), effectiveEnclosingArgs.AddRange(typeArgs))
                    } else {
                        (ownParams, typeArgs)
                    }
                    CheckUserGenericTypeClauseConstraints(checkParams, checkArgs, identifierToken.Location)
                    element = StructSymbol.Construct(
                        genericStruct,
                        typeArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else if element is DelegateTypeSymbol genericDelegate {
                    // Issue #1503: a generic named delegate construction
                    // `Predicate[int32]` resolves to a constructed
                    // DelegateTypeSymbol whose parameter/return types are
                    // substituted with the supplied type arguments.
                    // Issue #4762: validate generic named-delegate type arguments against
                    // the definition's type-parameter constraints.
                    CheckUserGenericTypeClauseConstraints(
                        (genericDelegate.Definition ?? genericDelegate).TypeParameters,
                        typeArgs,
                        identifierToken.Location
                    )
                    element = DelegateTypeSymbol.Construct(genericDelegate, typeArgs)
                }
            }
        }
        return ApplyArraySuffix(syntax, element)
    }

    /// Wraps a resolved element type in the slice/array symbol implied by the
    /// array prefix of [`syntax`](paramref) (`[]T` → slice, `[N]T`
    /// → fixed-length array), or returns the element unchanged when the clause
    /// has no array prefix. Reports an invalid-array-length diagnostic and
    /// returns `null` when a fixed-length prefix carries a malformed length.
    /// @param syntax The (possibly array-prefixed) type clause.
    /// @param element The already-resolved element type.
    /// @returns The slice/array symbol, the element itself, or `null` on error.
    private func ApplyArraySuffix(syntax TypeClauseSyntax, element TypeSymbol?) TypeSymbol? {
        var element = element
        if element == nil || !syntax.IsArray {
            return element
        }
        // Issue #1212: a trailing `?` on an array/slice clause (`[]T?`,
        // `[N]T?`) binds to the *element* type, yielding an array whose
        // elements are nullable (`Slice(Nullable(T))` / `Array(Nullable(T))`).
        // This is orthogonal to a *nullable array reference* (`[]?T`), spelled
        // with a `?` right after `]` and handled by the outer NullableTypeSymbol
        // wrap in BindTypeClause. Element-nullable arrays stay indexable (the
        // array itself is non-nil), reading/writing `T?`.
        // ADR-0186 §9: an array or slice element is a nested position, so an
        // oblivious scope leaves it as written (`[]string` there is
        // `[]!string`); only the array itself, as the slot's top level, is
        // made platform by BindTypeClause.
        if syntax.IsNullable {
            element = binderCtx.BindSourceNullable(element, syntax.QuestionToken!!.Location)
        }
        if syntax.IsSlice {
            return SliceTypeSymbol.Get(element)
        }
        if syntax.RectangularRank > 1 {
            if syntax.RectangularRank > 32 {
                Diagnostics.ReportRectangularArrayRankTooLarge(syntax.Location, syntax.RectangularRank)
                return nil
            }
            return RectangularArrayTypeSymbol.Get(element, syntax.RectangularRank)
        }
        // IsSlice (checked above, false here) is exactly "bracketed AND no
        // length token", so a non-slice array clause has a length token.
        let lengthToken = Invariant.Required(
            syntax.LengthToken,
            "a non-slice array type clause has a length token",
            expression: "syntax.LengthToken"
        )
        if !int32.TryParse(lengthToken.Text, out var length) || length < 0 {
            Diagnostics.ReportInvalidArrayLength(lengthToken.Location, lengthToken.Text)
            return nil
        }
        return ArrayTypeSymbol.Get(element, length)
    }

    private func ReportIllegalUnmanagedPointee(pointeeType TypeSymbol, location TextLocation) bool {
        if pointeeType == TypeSymbol.Void ||
            TypeSymbol.IsLegalPointeeType(pointeeType) ||
            pointeeType is PointerTypeSymbol ||
            BlittableDetector.IsBlittableValueStructPointee(pointeeType) ||
            (pointeeType is TypeParameterSymbol && pointeeType.HasUnmanagedConstraint == true) {
            return false
        }
        Diagnostics.ReportUnmanagedPointerIllegalPointee(location, pointeeType.Name)
        return true
    }

    private func BindTypeClause(syntax TypeClauseSyntax?) TypeSymbol? {
        if syntax == nil {
            return nil
        }
        if syntax.Identifier is {Kind: SyntaxKind.UnderscoreKeyword} placeholder {
            Diagnostics.ReportReservedUnderscore(placeholder.Location)
            return nil
        }
        // Issue #3336: merged partial type clauses retain the declaring part's tree.
        let bindingScope = $scope
        let previousTree = bindingScope.SetCurrentReferencingSyntaxTree(syntax.SyntaxTree)
        try {
            if syntax.ReadOnlySpanModifier != nil &&
                (
                    syntax.HasQualifier ||
                        syntax.Identifier is not{} spanIdentifier ||
                        !binderCtx.CanUseSpanAlias($scope, spanIdentifier, function)
                ) {
                Diagnostics.ReportNativeSpanType(
                    syntax.ReadOnlySpanModifier!!.Location,
                    "readonly requires the unshadowed native span alias; use System.ReadOnlySpan[T] explicitly when span is shadowed"
                )
                return nil
            }
            var bound TypeSymbol? = BindNonNullableTypeClause(syntax)
            if bound == nil {
                return nil
            }
            if ReportIncompatibleCoreUse(syntax.Identifier?.Location ?? syntax.Location, bound) {
                return TypeSymbol.Error
            }
            if syntax.ReadOnlyManagedModifier != nil {
                if !ManagedReferenceTypes.TryGetElement(bound, out var element, out var alreadyReadOnly) {
                    Diagnostics.ReportManagedReference(
                        syntax.ReadOnlyManagedModifier!!.Location,
                        "readonly requires the native managed-reference category; use Gsharp.Values.ReadOnlyManagedRef[T] explicitly when managed is shadowed"
                    )
                    return nil
                }
                if !alreadyReadOnly {
                    if !ManagedReferenceTypes.TryResolveDefinition($scope.References!!, true, out var definition) {
                        Diagnostics.ReportManagedReference(
                            syntax.Location,
                            "reference the matching Gsharp.Runtime.Values runtime"
                        )
                        return nil
                    }
                    var symbolic = false
                    bound = ImportedTypeSymbol.GetConstructed(
                        definition.MakeGenericType(ProjectGenericArgument(element, typeof(object), &symbolic)),
                        definition,
                        ImmutableArray.Create(element)
                    )
                }
            }
            if syntax.ReadOnlySliceModifier != nil {
                if !NativeSliceTypes.TryGetElement(bound, out var nativeElement, out var alreadyReadOnly) {
                    Diagnostics.ReportNativeSliceType(
                        syntax.ReadOnlySliceModifier!!.Location,
                        "readonly requires the native slice category; use Gsharp.Values.ReadOnlySlice[T] explicitly when slice is shadowed"
                    )
                    return nil
                }
                if !alreadyReadOnly {
                    if !NativeSliceTypes.TryResolveDefinition($scope.References!!, true, out var readOnlyDefinition) {
                        Diagnostics.ReportNativeSliceRuntime(syntax.Location)
                        return nil
                    }
                    var symbolic = false
                    bound = ImportedTypeSymbol.GetConstructed(
                        readOnlyDefinition.MakeGenericType(
                            ProjectGenericArgument(nativeElement, typeof(object), &symbolic)
                        ),
                        readOnlyDefinition,
                        ImmutableArray.Create(nativeElement)
                    )
                }
            }
            // Issue #1212: for an array/slice clause the trailing `?` is consumed
            // by ApplyArraySuffix and applied to the element type (`[]T?`), so it
            // must not also wrap the whole array. The *array* is made nullable only
            // by an explicit `?` right after `]` (`[]?T` → `ArrayQuestionToken`).
            if syntax.IsArray {
                bound = if syntax.IsArrayNullable { cast[TypeSymbol](NullableTypeSymbol.Get(bound)) } else { bound }
            } else if syntax.IsNullable {
                bound = binderCtx.BindSourceNullable(bound, syntax.QuestionToken!!.Location)
            }
            // Issue #3315 / ADR-0159 addendum: the `?` after the closing `)` of a
            // parenthesized type clause marks the WHOLE inner type nullable —
            // `(chan int32)?` is a nullable channel, `([]T)?` equals `[]?T`. The
            // already-nullable guard makes redundant spellings like `(int32?)?`
            // collapse instead of double-wrapping.
            if syntax.IsParenthesizedNullable && bound?.IsStatedNullable != true {
                bound = binderCtx.BindSourceNullable(bound!!, syntax.ParenthesizedQuestionToken!!.Location)
            }
            // ADR-0186 §9: inside an oblivious scope (`--nullability=oblivious`
            // or an enclosing `@Oblivious`), an unadorned reference type
            // written as the top level of a value position means `T!`.
            // Nested positions are bound through this same method but stay
            // as written (ObliviousScope.IsValuePosition). A `?` already
            // applied above wins — `ObliviousScope.Wrap` leaves a `T?` alone.
            return ObliviousScope.ApplyToClause(syntax, bound!!)
        } finally {
            bindingScope.SetCurrentReferencingSyntaxTree(previousTree)
        }
    }

    /// Issue #1069 / #1506: resolves a dotted type clause (`Outer.Entry`,
    /// `Outer.Middle.Inner`, `Outer[int32].Inner`) to a user-defined nested type
    /// declared in the current compilation, by walking the enclosing-type chain. Each segment
    /// after the first must name a type whose enclosing type is the symbol resolved for the
    /// preceding segment. Type arguments may appear on <em>any</em> segment (issue #1506): the
    /// deepest segment's arguments construct the returned closed generic, and every earlier
    /// (outer) generic segment's arguments are bound and validated against that segment's
    /// definition. Returns `null` when the chain does not resolve to such a user nested
    /// type, letting the caller fall back to the reflection-based CLR nested-type walk. Array
    /// suffixes are applied by the caller.
    private func GetOpenGenericTypeArity(type TypeSymbol?) int32 -> switch type {
        case s is StructSymbol when s.IsGenericDefinition: s.TypeParameters.Length
        case iface is InterfaceSymbol when iface.IsGenericDefinition: iface.TypeParameters.Length
        case del is DelegateTypeSymbol when del.IsGenericDefinition: del.TypeParameters.Length
        default: 0
    }

    private func BindTypeClauseArgumentsForRejectionRecovery(
        arguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]
    ) {
        for argument in arguments {
            let _ = BindTypeClause(argument)
        }
    }

    private func ReportInvalidTypeClauseTypeArguments(
        location TextLocation,
        displayName string,
        expectedArity int32,
        actualCount int32
    ) {
        if expectedArity > 0 {
            Diagnostics.ReportWrongTypeArgumentCount(location, displayName, expectedArity, actualCount)
        } else {
            Diagnostics.ReportTypeNotGeneric(location, displayName)
        }
    }

    private func GetTypeClauseExpectedArityForUnqualified(
        identifierToken SyntaxToken,
        element TypeSymbol?,
        excludedArity int32
    ) int32 {
        if element is TypeParameterSymbol {
            return 0
        }
        let openArity = GetOpenGenericTypeArity(element)
        if openArity > 0 && openArity != excludedArity {
            return openArity
        }
        let name = identifierToken.ValueText
        let sourceExpectedArity = $scope.GetGenericArityOfName(
            name,
            excludedArity,
            (arity int32) -> LookupType(identifierToken, arity)
        )
        if sourceExpectedArity > 0 {
            return sourceExpectedArity
        }
        if !$scope.IsExplicitTypeAliasName(name) {
            for arity in $scope.GetImportedGenericClassArities(name) {
                if arity != excludedArity &&
                    $scope.TryLookupImportedGenericClass(name, arity, out var importedOpen, out _) &&
                    ImportedGenericTypeHasPrecedence(name, arity, importedOpen) {
                    return arity
                }
            }
        }
        return 0
    }

    private func CanAccessProtectedClrNestedType(declaringType Type) bool -> binderCtx.HasClrFamilyAccess(
        declaringType,
        function
    )

    private func TryResolveNestedClrTypeInBinder(
        containingType Type?,
        nestedName string,
        @NotNullWhen(true) out nestedType Type?,
        @NotNullWhen(true) out declaringContainer Type?
    ) bool -> $scope
        .TryResolveNestedClrType(
            containingType,
            nestedName,
            out nestedType,
            out declaringContainer,
            CanAccessProtectedClrNestedType
        )

    private func GetOuterPrefixGenericArities(segmentTexts []string, outerLen int32) ImmutableArray[int32] {
        if outerLen == 1 {
            return $scope.GetImportedGenericClassArities(segmentTexts[0])
        }
        let prefix = $scope.ExpandQualifiedTypeName(segmentTexts, outerLen)
        var arities SortedSet[int32]? = nil
        for arity in $scope.GetClrGenericArities(prefix) {
            arities ??= SortedSet[int32]()
            arities.Add(arity)
        }
        for import_ in $scope.GetDeclaredImports() {
            if string.IsNullOrEmpty(import_.Target) {
                continue
            }
            for arity in $scope.GetClrGenericArities(import_.Target + "." + prefix) {
                arities ??= SortedSet[int32]()
                arities.Add(arity)
            }
        }
        if arities == nil || arities.Count == 0 {
            return ImmutableArray[int32].Empty
        }
        return arities.ToImmutableArray()
    }

    private func TryFindQualifiedClrTypeClauseExpectedArity(
        segmentTexts []string,
        outerLen int32,
        excludedArity int32,
        out expectedArity int32
    ) bool {
        expectedArity = 0
        if outerLen == segmentTexts.Length {
            for arity in GetOuterPrefixGenericArities(segmentTexts, outerLen) {
                if arity != excludedArity &&
                    TryResolveOuterPrefix(segmentTexts, outerLen, arity) is {IsGenericTypeDefinition: true} {
                    expectedArity = arity
                    return true
                }
            }
            if TryResolveOuterPrefix(segmentTexts, outerLen, 0) != nil {
                return true
            }
            return false
        }
        let outerClrType = TryResolveOuterPrefix(segmentTexts, outerLen, 0)
        if outerClrType == nil {
            return false
        }
        let parent = WalkNestedSegments(
            outerClrType,
            segmentTexts,
            outerLen,
            segmentTexts.Length - 1,
            0,
            out _,
            out _,
            out _
        )
        if parent == nil {
            return false
        }
        let lastName = segmentTexts[segmentTexts.Length - 1]
        for arity in $scope.GetNestedClrGenericArities(parent, lastName) {
            if arity != excludedArity &&
                TryResolveNestedClrTypeInBinder(
                    parent,
                    lastName + "`" + arity.ToString(),
                    out var candidate,
                    out var candidateDeclaring
                ) {
                let enclosingArity = if candidateDeclaring.IsGenericType {
                    candidateDeclaring.GetGenericArguments().Length
                } else {
                    0
                }
                let ownArity = candidate.GetGenericArguments().Length - enclosingArity
                if ownArity > 0 && ownArity != excludedArity {
                    expectedArity = ownArity
                    return true
                }
            }
        }
        if TryResolveNestedClrTypeInBinder(parent, lastName, out _, out _) {
            return true
        }
        return false
    }

    private func TryFindInheritedImportedClrNestedGenericArity(
        container StructSymbol,
        nestedName string,
        excludedArity int32,
        out expectedArity int32
    ) bool {
        expectedArity = 0
        let importedBase = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            TypeMemberModel.GetNearestImportedBase(container),
            $scope.References,
            allowSymbolicErasure: true
        )
        if importedBase == nil {
            return false
        }
        for arity in $scope.GetNestedClrGenericArities(importedBase, nestedName) {
            if arity != excludedArity &&
                TryResolveNestedClrTypeInBinder(
                    importedBase,
                    nestedName + "`" + arity.ToString(),
                    out var candidate,
                    out var declaring
                ) {
                let enclosingArity = if declaring.IsGenericType { declaring.GetGenericArguments().Length } else { 0 }
                let ownArity = candidate.GetGenericArguments().Length - enclosingArity
                if ownArity > 0 && ownArity != excludedArity {
                    let _ = $scope.TryLookupNestedTypeAliasInHierarchy(
                        container,
                        nestedName,
                        ownArity,
                        out _,
                        out _,
                        out var blockedByHiding
                    )
                    if blockedByHiding {
                        continue
                    }
                    expectedArity = ownArity
                    return true
                }
            }
        }
        return false
    }

    private func TryResolveUserNestedTypeChain(
        syntax TypeClauseSyntax,
        segmentTexts []string,
        out failureHandled bool
    ) TypeSymbol? {
        failureHandled = false
        if segmentTexts.Length < 2 {
            return nil
        }
        // SegmentHasTypeArguments(i) true implies GetSegmentTypeArguments(i)
        // is non-null (both read the same underlying per-segment slot).
        let SegmentTypeArguments = func(index int32) GSharp
            .Core
            .CodeAnalysis
            .Syntax
            .SeparatedSyntaxList[TypeClauseSyntax] {
            return Invariant.Required(
                syntax.GetSegmentTypeArguments(index),
                "SegmentHasTypeArguments(index) was true, and both read the same per-segment slot",
                expression: "syntax.GetSegmentTypeArguments(index)"
            )
        }
        let headIdentifier = Invariant.Required(
            syntax.Identifier,
            "a dotted-qualifier type-clause chain has a head Identifier",
            expression: "syntax.Identifier"
        )
        let definitions = [segmentTexts.Length]TypeSymbol?
        let inheritedDeclaringContainers = [segmentTexts.Length]StructSymbol?
        var headIndex = -1
        var importedTailIndex = -1
        var headPackageQualifiedName string? = nil
        for var candidateHead = 0; candidateHead < segmentTexts.Length - 1; candidateHead++ {
            if candidateHead > 0 && syntax.SegmentHasTypeArguments(candidateHead - 1) {
                break
            }
            let headHasArgs = syntax.SegmentHasTypeArguments(candidateHead)
            let headArity = if headHasArgs { SegmentTypeArguments(candidateHead).Count } else { 0 }
            var headDef TypeSymbol? = nil
            var candidateQualifiedName string? = nil
            if candidateHead == 0 {
                headDef = LookupType(segmentTexts[0], if headHasArgs { headArity } else { -1 })
            } else {
                candidateQualifiedName = $scope.ExpandQualifiedTypeName(segmentTexts, candidateHead + 1)
                if $scope.TryLookupQualifiedSourceType(candidateQualifiedName, headArity, out var exactHead) &&
                    !binderCtx.HasUnclosedEnclosingTypeParameters(exactHead, function) {
                    headDef = exactHead
                } else if headHasArgs &&
                    !$scope.TryResolveType(candidateQualifiedName + "`" + headArity.ToString(), out _) &&
                    $scope.TryLookupQualifiedSourceType(
                        candidateQualifiedName,
                        preferredArity: -1,
                        out var fallbackHead
                    ) &&
                    !binderCtx.HasUnclosedEnclosingTypeParameters(fallbackHead, function) {
                    headDef = fallbackHead
                }
            }
            if headDef == nil {
                continue
            }
            Array.Clear(definitions, 0, definitions.Length)
            Array.Clear(inheritedDeclaringContainers, 0, inheritedDeclaringContainers.Length)
            definitions[candidateHead] = headDef
            var candidateImportedTailIndex = -1
            var allResolved = true
            for var i = candidateHead + 1; i < segmentTexts.Length; i++ {
                // Issue #1174 / #1506 / #6289: resolve each non-head segment as a nested
                // type of the previously-resolved container, filtering by arity before hiding.
                // Continue exact-arity lookup into an inherited imported CLR base before falling
                // back to a different-arity source namesake (#6289).
                let requestedArity = if syntax.SegmentHasTypeArguments(i) { SegmentTypeArguments(i).Count } else { 0 }
                let previousDefinition = definitions[i - 1]!!
                var nested TypeSymbol? = nil
                var resolvedOwner TypeSymbol? = nil
                if !$scope.TryLookupNestedTypeAliasInHierarchy(
                    previousDefinition,
                    segmentTexts[i],
                    requestedArity,
                    out nested,
                    out resolvedOwner,
                    out var blockedByHiding
                ) {
                    if !blockedByHiding &&
                        previousDefinition is StructSymbol prevStruct &&
                        MemberLookupHandleQueries.GetReflectionTypeOrNull(
                            TypeMemberModel.GetNearestImportedBase(prevStruct),
                            $scope.References,
                            allowSymbolicErasure: true
                        ) is {} importedBaseClr {
                        let metaName = if requestedArity > 0 {
                            segmentTexts[i] + "`" + requestedArity.ToString()
                        } else {
                            segmentTexts[i]
                        }
                        if TryResolveNestedClrTypeInBinder(importedBaseClr, metaName, out _, out _) {
                            candidateImportedTailIndex = i
                            break
                        }
                    }
                    if !$scope.TryLookupNestedTypeAliasInHierarchy(
                        previousDefinition,
                        segmentTexts[i],
                        preferredArity: -1,
                        out nested,
                        out resolvedOwner
                    ) {
                        if !blockedByHiding &&
                            syntax.SegmentHasTypeArguments(i) &&
                            previousDefinition is StructSymbol fallbackPrevStruct &&
                            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                TypeMemberModel.GetNearestImportedBase(fallbackPrevStruct),
                                $scope.References,
                                allowSymbolicErasure: true
                            ) is {} fallbackClrBase &&
                            (
                                TryFindInheritedImportedClrNestedGenericArity(
                                    fallbackPrevStruct,
                                    segmentTexts[i],
                                    requestedArity,
                                    out _
                                ) ||
                                    TryResolveNestedClrTypeInBinder(fallbackClrBase, segmentTexts[i], out _, out _)
                            ) {
                            candidateImportedTailIndex = i
                            break
                        }
                        allResolved = false
                        break
                    }
                }
                if !object.ReferenceEquals(resolvedOwner, previousDefinition) &&
                    resolvedOwner is StructSymbol inheritedOwner {
                    inheritedDeclaringContainers[i - 1] = inheritedOwner
                }
                definitions[i] = nested
            }
            if allResolved {
                headIndex = candidateHead
                importedTailIndex = candidateImportedTailIndex
                headPackageQualifiedName = candidateQualifiedName
                break
            }
        }
        if headIndex < 0 {
            return nil
        }
        let ResolvedDefinition = func(index int32) TypeSymbol {
            return Invariant.Required(
                definitions[index],
                "the segment-resolution loop above populates definitions[headIndex..end]",
                expression: "definitions[index]"
            )
        }
        // The chain resolved to a user nested type. Construct generic segments
        // against their definitions: the deepest segment yields the returned
        // closed type; every earlier (outer) generic segment is bound and
        // validated so a malformed `Outer[bad].Inner` is diagnosed here rather
        // than falling through to a confusing CLR-path error.
        let sourceEnd = if importedTailIndex >= 0 { importedTailIndex } else { segmentTexts.Length }
        var deepest = ResolvedDefinition(sourceEnd - 1)
        let constructedSegments = [segmentTexts.Length]TypeSymbol
        for var i = headIndex; i < sourceEnd; i++ {
            constructedSegments[i] = ResolvedDefinition(i)
            let precedingEnclosingArgs = if i > headIndex {
                CollectConstructedEnclosingArguments(constructedSegments, inheritedDeclaringContainers, headIndex, i)
            } else {
                default(ImmutableArray[TypeSymbol])
            }
            if syntax.SegmentHasTypeArguments(i) {
                let segmentName = segmentTexts[i]
                let segmentLocation = if i == 0 {
                    headIdentifier.Location
                } else {
                    syntax.QualifierIdentifierTokens[i - 1].Location
                }
                let segmentArgs = SegmentTypeArguments(i)
                let segmentDef = ResolvedDefinition(i)
                var expectedArity = if GetOpenGenericTypeArity(segmentDef) == segmentArgs.Count {
                    segmentArgs.Count
                } else if i == headIndex {
                    if headIndex == 0 {
                        GetTypeClauseExpectedArityForUnqualified(headIdentifier, segmentDef, segmentArgs.Count)
                    } else {
                        let openArity = GetOpenGenericTypeArity(segmentDef)
                        if openArity > 0 && openArity != segmentArgs.Count {
                            openArity
                        } else {
                            $scope.GetQualifiedSourceGenericTypeArity(headPackageQualifiedName!!, segmentArgs.Count)
                        }
                    }
                } else {
                    $scope.GetNestedGenericTypeArityInHierarchy(
                        ResolvedDefinition(i - 1),
                        segmentTexts[i],
                        segmentArgs.Count
                    )
                }
                if i > headIndex &&
                    GetOpenGenericTypeArity(segmentDef) != segmentArgs.Count &&
                    ResolvedDefinition(i - 1) is StructSymbol prevStruct &&
                    TryFindInheritedImportedClrNestedGenericArity(
                        prevStruct,
                        segmentTexts[i],
                        segmentArgs.Count,
                        out var inheritedClrExpectedArity
                    ) &&
                    (expectedArity == 0 || inheritedClrExpectedArity < expectedArity) {
                    expectedArity = inheritedClrExpectedArity
                }
                let constructed TypeSymbol? = BindAndConstructUserGenericSegment(
                    syntax,
                    segmentDef,
                    segmentArgs,
                    segmentLocation,
                    segmentName,
                    expectedArity,
                    precedingEnclosingArgs
                )
                if constructed == nil {
                    for var j = i + 1; j < segmentTexts.Length; j++ {
                        if syntax.SegmentHasTypeArguments(j) {
                            BindTypeClauseArgumentsForRejectionRecovery(SegmentTypeArguments(j))
                        }
                    }
                    failureHandled = true
                    return nil
                }
                constructedSegments[i] = constructed
                if i == sourceEnd - 1 {
                    deepest = constructed
                }
            }
            if inheritedDeclaringContainers[i] is {} declaredOwner &&
                constructedSegments[i] is StructSymbol constructedContainer {
                var resolvedContainer = constructedContainer
                if !precedingEnclosingArgs.IsDefaultOrEmpty {
                    let ownArgs = resolvedContainer.TypeArguments
                    resolvedContainer = if ownArgs.IsDefaultOrEmpty {
                        StructSymbol.ConstructNested(
                            resolvedContainer.Definition ?? resolvedContainer,
                            precedingEnclosingArgs,
                            $scope.References!!.MapClrTypeToReferences
                        )!!
                    } else {
                        StructSymbol.ConstructNestedGeneric(
                            resolvedContainer.Definition ?? resolvedContainer,
                            precedingEnclosingArgs,
                            ownArgs,
                            $scope.References!!.MapClrTypeToReferences
                        )!!
                    }
                }
                constructedSegments[i] = TypeMemberModel.ResolveStaticMemberOwner(resolvedContainer, declaredOwner)
            }
        }
        if importedTailIndex >= 0 {
            let sourceEnclosingArgs = CollectConstructedEnclosingArguments(
                constructedSegments,
                inheritedDeclaringContainers,
                headIndex,
                sourceEnd - 1
            )
            var ownerStruct = constructedSegments[sourceEnd - 1] as StructSymbol
            if ownerStruct != nil && !sourceEnclosingArgs.IsDefaultOrEmpty {
                let ownArgs = ownerStruct.TypeArguments
                ownerStruct = if ownArgs.IsDefaultOrEmpty {
                    StructSymbol.ConstructNested(
                        ownerStruct.Definition ?? ownerStruct,
                        sourceEnclosingArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else {
                    StructSymbol.ConstructNestedGeneric(
                        ownerStruct.Definition ?? ownerStruct,
                        sourceEnclosingArgs,
                        ownArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                }
            }
            let importedBaseSymbol = if ownerStruct != nil {
                TypeMemberModel.GetNearestImportedBase(ownerStruct)
            } else {
                default(TypeSymbol?)
            }
            if !MemberLookupHandleQueries.TryGetReflectionType(
                importedBaseSymbol,
                $scope.References,
                out var importedBaseClr,
                allowSymbolicErasure: true
            ) {
                return nil
            }
            return TryConstructClrNestedTail(
                syntax,
                segmentTexts,
                importedBaseClr,
                MemberLookup.GetProjectionReceiverImportedType(importedBaseSymbol!!),
                importedTailIndex,
                segmentTexts.Length,
                out failureHandled
            )
        }
        // Issue #1521 / #1537: thread enclosing construction arguments onto the deepest segment.
        let enclosingArgs = CollectConstructedEnclosingArguments(
            constructedSegments,
            inheritedDeclaringContainers,
            headIndex,
            segmentTexts.Length - 1
        )
        if deepest is StructSymbol deepestStruct {
            if !enclosingArgs.IsDefaultOrEmpty {
                let ownArgs = deepestStruct.TypeArguments
                deepest = if ownArgs.IsDefaultOrEmpty {
                    StructSymbol.ConstructNested(
                        deepestStruct.Definition ?? deepestStruct,
                        enclosingArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )!!
                } else {
                    StructSymbol.ConstructNestedGeneric(
                        deepestStruct.Definition ?? deepestStruct,
                        enclosingArgs,
                        ownArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )!!
                }
            }
        } else if deepest is EnumSymbol deepestEnum && !enclosingArgs.IsDefaultOrEmpty {
            deepest = EnumSymbol.ConstructNested(deepestEnum.Definition ?? deepestEnum, enclosingArgs)!!
        } else if deepest is InterfaceSymbol deepestInterface && !enclosingArgs.IsDefaultOrEmpty {
            let ownArgs = deepestInterface.TypeArguments
            deepest = if ownArgs.IsDefaultOrEmpty {
                InterfaceSymbol.ConstructNested(
                    deepestInterface.Definition ?? deepestInterface,
                    enclosingArgs,
                    $scope.References!!.MapClrTypeToReferences
                )!!
            } else {
                InterfaceSymbol.ConstructNestedGeneric(
                    deepestInterface.Definition ?? deepestInterface,
                    enclosingArgs,
                    ownArgs,
                    $scope.References!!.MapClrTypeToReferences
                )!!
            }
        }
        if binderCtx.HasUnclosedEnclosingTypeParameters(deepest, function) {
            return nil
        }
        return deepest
    }

    /// Issue #1506: binds the type-argument clauses of one segment of a user-defined dotted
    /// type name and constructs the corresponding closed generic ((cref:StructSymbol),
    /// (cref:InterfaceSymbol), or (cref:DelegateTypeSymbol)). Reports the usual
    /// by-ref-like, wrong-arity, and not-generic diagnostics and returns `null` on error.
    private func BindAndConstructUserGenericSegment(
        syntax TypeClauseSyntax,
        definition TypeSymbol,
        argumentList GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax],
        location TextLocation,
        displayName string,
        expectedArity int32,
        enclosingArgs ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) TypeSymbol? {
        if GetOpenGenericTypeArity(definition) != argumentList.Count {
            BindTypeClauseArgumentsForRejectionRecovery(argumentList)
            ReportInvalidTypeClauseTypeArguments(location, displayName, expectedArity, argumentList.Count)
            return nil
        }
        let typeArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](argumentList.Count)
        var anyArgFailed = false
        for taSyntax in argumentList {
            let ta TypeSymbol? = BindTypeClause(taSyntax)
            if ta == nil {
                anyArgFailed = true
                continue
            }
            if ReportByRefLikeGenericTypeArgument(Diagnostics, ta, taSyntax.Identifier?.Location ?? location) {
                anyArgFailed = true
                continue
            }
            typeArgsBuilder.Add(ta)
        }
        if anyArgFailed {
            return nil
        }
        let typeArgs = typeArgsBuilder.MoveToImmutable()
        switch definition {
            case genericStruct is StructSymbol when genericStruct.IsGenericDefinition &&
                genericStruct.TypeParameters.Length == typeArgs.Length {
                let def = genericStruct.Definition ?? genericStruct
                let ownParams = def.DeclaredTypeParameters
                let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
                let effectiveEnclosingArgs = if !enclosingArgs.IsDefaultOrEmpty {
                    enclosingArgs
                } else {
                    enclosingParams.CastArray[TypeSymbol]()
                }
                let (checkParams, checkArgs) = if !enclosingParams.IsDefaultOrEmpty &&
                    effectiveEnclosingArgs.Length == enclosingParams.Length {
                    (enclosingParams.AddRange(ownParams), effectiveEnclosingArgs.AddRange(typeArgs))
                } else {
                    (ownParams, typeArgs)
                }
                // Issue #4067: the qualified spelling of the same construction.
                // Issues #4089/#4090: queued, and the CLOSED question asked too.
                CheckUserGenericTypeClauseConstraints(checkParams, checkArgs, location)
                return StructSymbol.Construct(genericStruct, typeArgs, $scope.References!!.MapClrTypeToReferences)!!
            }
            case genericIface is InterfaceSymbol when genericIface.IsGenericDefinition &&
                genericIface.TypeParameters.Length == typeArgs.Length {
                let def = genericIface.Definition ?? genericIface
                let ownParams = def.DeclaredTypeParameters
                let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
                let effectiveEnclosingArgs = if !enclosingArgs.IsDefaultOrEmpty {
                    enclosingArgs
                } else {
                    enclosingParams.CastArray[TypeSymbol]()
                }
                let (checkParams, checkArgs) = if !enclosingParams.IsDefaultOrEmpty &&
                    effectiveEnclosingArgs.Length == enclosingParams.Length {
                    (enclosingParams.AddRange(ownParams), effectiveEnclosingArgs.AddRange(typeArgs))
                } else {
                    (ownParams, typeArgs)
                }
                // Issues #4089/#4090: the qualified spelling of the interface
                // construction, which asked nothing at all before.
                CheckUserGenericTypeClauseConstraints(checkParams, checkArgs, location)
                return InterfaceSymbol.Construct(genericIface, typeArgs, $scope.References!!.MapClrTypeToReferences)!!
            }
            case genericDelegate is DelegateTypeSymbol when genericDelegate.IsGenericDefinition &&
                genericDelegate.TypeParameters.Length == typeArgs.Length {
                // Issue #4762: validate qualified generic named-delegate constructions.
                CheckUserGenericTypeClauseConstraints(
                    (genericDelegate.Definition ?? genericDelegate).TypeParameters,
                    typeArgs,
                    location
                )
                return DelegateTypeSymbol.Construct(genericDelegate, typeArgs)!!
            }
            default {
                ReportInvalidTypeClauseTypeArguments(location, displayName, expectedArity, typeArgs.Length)
                return nil
            }
        }
    }

    private func BindQualifiedTypeName(syntax TypeClauseSyntax) TypeSymbol? {
        // Callers only reach this method for a dotted-qualifier name
        // (syntax.HasQualifier), which always has a head Identifier.
        let qualifiedIdentifier = Invariant.Required(
            syntax.Identifier,
            "a dotted-qualifier type clause has a head Identifier",
            expression: "syntax.Identifier"
        )
        let totalSegments = 1 + syntax.QualifierIdentifierTokens.Length
        let segmentTexts = [totalSegments]string
        segmentTexts[0] = qualifiedIdentifier.ValueText
        for var i = 0; i < syntax.QualifierIdentifierTokens.Length; i++ {
            segmentTexts[1 + i] = syntax.QualifierIdentifierTokens[i].ValueText
        }
        // HasTypeArguments implies the parser set TypeArguments.
        let qualifiedTypeArguments = syntax.TypeArguments
        let targetArity = if syntax.HasTypeArguments {
            Invariant
                .Required(
                    qualifiedTypeArguments,
                    "HasTypeArguments implies the parser set TypeArguments",
                    expression: "qualifiedTypeArguments"
                )
                .Count
        } else {
            0
        }
        // Issue #1069: a dotted name may reference a *user-defined* nested type
        // declared in the current compilation (e.g. `Outer.Entry`,
        // `Outer.Color`). Such types have no reflectable CLR `Type` while we are
        // still binding, so the reflection-based prefix walk below cannot see
        // them. Resolve them symbolically through the enclosing-type chain first.
        let userNested TypeSymbol? = TryResolveUserNestedTypeChain(
            syntax,
            segmentTexts,
            out var userNestedFailureHandled
        )
        if userNested != nil {
            return userNested
        }
        if userNestedFailureHandled {
            return nil
        }
        // Issue #1506: a nested type named on a *constructed* generic outer —
        // `List[int32].Enumerator`, `Dictionary[string, int32].Enumerator`,
        // `A[T].B[U].C` — places type arguments on an outer segment and then dots
        // into a nested type. Resolve the nested type against the constructed
        // outer (the nested CLR type def closed over the outer's arguments plus
        // each nested segment's own arguments). Only the genuinely per-segment
        // form takes this path; the single-trailing-list and non-generic dotted
        // forms keep the greedy prefix walk below unchanged.
        if syntax.HasOuterSegmentTypeArguments {
            return BindPerSegmentClrQualifiedTypeName(syntax, segmentTexts)
        }
        let lastSegmentLocation = syntax.QualifierIdentifierTokens[totalSegments - 2].Location
        let lastSegmentName = segmentTexts[totalSegments - 1]
        // Issue #3907: a SOURCE declaration outranks an imported one carrying
        // the same fully-qualified name. The greedy reflection walk below only
        // sees types with a CLR representation, and a same-compilation type has
        // none while binding — so whenever the reference set happens to contain
        // `Pkg.Name` too, the walk bound the METADATA type and the source
        // declaration was never consulted. That is backwards from C#, which
        // resolves the collision in favour of source (Roslyn reports CS0436 and
        // uses the source type).
        //
        // It bites hardest when an assembly is compiled against a build of
        // ITSELF, which is the normal state for `Gsharp.Runtime.Channels`: gsc
        // appends the bundled channel runtime to every reference set
        // (ReferenceResolver.FindBundledChannelsRuntimePath), so while compiling
        // the runtime's own sources every `Gsharp.Concurrency.X` in a base
        // clause resolved to the PREVIOUS build's `X`. `class TaskArm[T] :
        // Gsharp.Concurrency.TaskArm` therefore linked its base to another
        // assembly's `TaskArm`, and the three diagnostics that followed —
        // GS0214 (no accessible 2-arg base constructor), GS0185 (override does
        // not match the base), GS0155 (`TaskArm[T]` is not an `ArmDescriptor`)
        // — were all one wrong base link. The bare-name spelling was already
        // correct, which is why only the QUALIFIED spelling failed.
        //
        // The qualifier and arity must identify the source declaration exactly.
        // Without a metadata homonym, the exact source lookup below handles it.
        let qualifiedName = $scope.ExpandQualifiedTypeName(segmentTexts, totalSegments)
        if $scope.TryLookupQualifiedSourceType(qualifiedName, targetArity, out var packageQualifiedSourceType) &&
            !binderCtx.HasUnclosedEnclosingTypeParameters(packageQualifiedSourceType, function) &&
            TryResolveOuterPrefix(segmentTexts, totalSegments, targetArity) != nil {
            if targetArity == 0 {
                return packageQualifiedSourceType
            }
            return BindAndConstructUserGenericSegment(
                syntax,
                packageQualifiedSourceType,
                Invariant.Required(
                    qualifiedTypeArguments,
                    "targetArity != 0 implies HasTypeArguments was true, so TypeArguments is non-null",
                    expression: "qualifiedTypeArguments"
                ),
                lastSegmentLocation,
                lastSegmentName,
                targetArity
            )
        }
        // Greedy: prefer the longest outer prefix that resolves to a real type,
        // then walk the remaining segments as nested types. Going longest-first
        // lets a fully-qualified `Probe.CSharp.Outer` win without being misled
        // by a single-name `Probe` that happens to exist somewhere.
        for var outerLen = totalSegments; outerLen >= 1; outerLen-- {
            // When the whole dotted name IS the (generic) type — the trailing
            // type-argument list belongs to the deepest prefix segment — the
            // metadata name is arity-mangled (`Ns.IFoo`1`). Pass the target
            // arity so a namespace-qualified generic user/CLR type resolves
            // (issue: qualified generic type-name/constraint resolution).
            let prefixArity = if outerLen == totalSegments { targetArity } else { 0 }
            let clrType Type? = TryResolveOuterPrefix(segmentTexts, outerLen, prefixArity)
            if clrType == nil {
                continue
            }
            // Walk remaining segments as nested types. For the deepest segment,
            // if the clause has type arguments, prefer the arity-mangled
            // generic nested type so `Outer.Generic[T]` matches `Outer+Generic`1`.
            let walked Type? = WalkNestedSegments(
                clrType,
                segmentTexts,
                outerLen,
                totalSegments,
                targetArity,
                out var walkedParentContainer,
                out var walkedParentSymbolic,
                out var walkedDeclaringContainer
            )
            if walked != nil {
                let enclosingArity = if walkedDeclaringContainer != nil &&
                    walkedDeclaringContainer.IsConstructedGenericType {
                    walkedDeclaringContainer.GetGenericArguments().Length
                } else {
                    0
                }
                let exactArityMatch = if targetArity == 0 {
                    !walked.IsGenericTypeDefinition || walked.GetGenericArguments().Length == enclosingArity
                } else {
                    walked.IsGenericTypeDefinition &&
                        walked.GetGenericArguments().Length == enclosingArity +
                        targetArity
                }
                if exactArityMatch {
                    return ConstructIfGeneric(
                        walked,
                        syntax,
                        targetArity,
                        segmentTexts,
                        outerLen,
                        walkedParentContainer,
                        walkedParentSymbolic,
                        walkedDeclaringContainer
                    )
                }
            }
        }
        // Source types have no CLR representation while binding. Preserve the
        // complete name: an enum member must not resolve as an unrelated type.
        if $scope.TryLookupQualifiedSourceType(qualifiedName, targetArity, out var sourceType) &&
            !binderCtx.HasUnclosedEnclosingTypeParameters(sourceType, function) {
            if targetArity == 0 {
                return sourceType
            }
            return BindAndConstructUserGenericSegment(
                syntax,
                sourceType,
                Invariant.Required(
                    qualifiedTypeArguments,
                    "targetArity != 0 implies HasTypeArguments was true, so TypeArguments is non-null",
                    expression: "qualifiedTypeArguments"
                ),
                lastSegmentLocation,
                lastSegmentName,
                targetArity
            )
        }
        if targetArity > 0 {
            let suppliedArgs = Invariant.Required(
                qualifiedTypeArguments,
                "targetArity > 0 implies HasTypeArguments was true, so TypeArguments is non-null",
                expression: "qualifiedTypeArguments"
            )
            if $scope.TryLookupQualifiedSourceType(qualifiedName, preferredArity: -1, out var fallbackSourceType) &&
                !binderCtx.HasUnclosedEnclosingTypeParameters(fallbackSourceType, function) {
                BindTypeClauseArgumentsForRejectionRecovery(suppliedArgs)
                let openArity = GetOpenGenericTypeArity(fallbackSourceType)
                let expectedArity = if openArity > 0 && openArity != targetArity {
                    openArity
                } else {
                    $scope.GetQualifiedSourceGenericTypeArity(qualifiedName, targetArity)
                }
                ReportInvalidTypeClauseTypeArguments(lastSegmentLocation, lastSegmentName, expectedArity, targetArity)
                return nil
            }
            var foundClrCandidate = false
            var bestClrExpectedArity = 0
            for var outerLen = totalSegments; outerLen >= 1; outerLen-- {
                if TryFindQualifiedClrTypeClauseExpectedArity(
                    segmentTexts,
                    outerLen,
                    targetArity,
                    out var clrExpectedArity
                ) {
                    foundClrCandidate = true
                    if clrExpectedArity > 0 && (bestClrExpectedArity == 0 || clrExpectedArity < bestClrExpectedArity) {
                        bestClrExpectedArity = clrExpectedArity
                    }
                }
            }
            if foundClrCandidate {
                BindTypeClauseArgumentsForRejectionRecovery(suppliedArgs)
                ReportInvalidTypeClauseTypeArguments(
                    lastSegmentLocation,
                    lastSegmentName,
                    bestClrExpectedArity,
                    targetArity
                )
                return nil
            }
        }
        // Could not resolve. Pinpoint the failing segment so the diagnostic is
        // actionable: if even the outermost simple name doesn't exist, report
        // a regular "undefined type". Otherwise walk from the outermost
        // resolvable segment and emit "Outer does not contain a nested type
        // 'X'" for the first failing segment.
        let outermost TypeSymbol? = LookupType(qualifiedIdentifier.ValueText)
        if outermost == nil {
            Diagnostics.ReportUndefinedType(qualifiedIdentifier.Location, syntax.DottedName)
            return nil
        }
        var current Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(outermost, $scope.References)
        if current == nil {
            // Outer is a built-in / GSharp-defined type with no CLR
            // representation reachable here; just report it as undefined.
            Diagnostics.ReportUndefinedType(qualifiedIdentifier.Location, syntax.DottedName)
            return nil
        }
        var lastGoodName = qualifiedIdentifier.ValueText
        for var i = 0; i < syntax.QualifierIdentifierTokens.Length; i++ {
            let segmentText = syntax.QualifierIdentifierTokens[i].ValueText
            let isLast = i == syntax.QualifierIdentifierTokens.Length - 1
            var next Type? = nil
            if isLast && targetArity > 0 {
                let _ = TryResolveNestedClrTypeInBinder(
                    current,
                    segmentText + "`" + targetArity.ToString(),
                    out next,
                    out _
                )
            }
            if next == nil {
                let _ = TryResolveNestedClrTypeInBinder(current, segmentText, out next, out _)
            }
            if next == nil {
                Diagnostics.ReportUndefinedNestedType(
                    syntax.QualifierIdentifierTokens[i].Location,
                    lastGoodName,
                    segmentText
                )
                return nil
            }
            current = next
            lastGoodName = lastGoodName + "." + segmentText
        }
        // Walk succeeded but ConstructIfGeneric must have failed; surface a
        // generic-mismatch diagnostic as a fallback.
        Diagnostics.ReportTypeNotGeneric(qualifiedIdentifier.Location, syntax.DottedName)
        return nil
    }

    /// Issue #526: resolves the first [`outerLen`](paramref) segments of
    /// [`segmentTexts`](paramref) joined by `.` to a single CLR
    /// type. Honors aliases and the active import set for one-segment
    /// prefixes, and the active import set as a namespace prefix for
    /// multi-segment prefixes.
    private func TryResolveOuterPrefix(segmentTexts []string, outerLen int32, lastSegmentArity int32 = 0) Type? {
        if outerLen == 1 {
            let symbol = LookupType(segmentTexts[0], if lastSegmentArity > 0 { lastSegmentArity } else { -1 })
            return MemberLookupHandleQueries.GetReflectionTypeOrNull(symbol, $scope.References)
        }
        let prefix = $scope.ExpandQualifiedTypeName(segmentTexts, outerLen)
        // A generic type's metadata name is arity-mangled (`Ns.IFoo`1`); when
        // the deepest prefix segment carries the trailing type-argument list,
        // try the mangled name first so a namespace-qualified generic type
        // resolves to its open definition (closed later by ConstructIfGeneric).
        if lastSegmentArity > 0 {
            let mangled = prefix + "`" + lastSegmentArity.ToString()
            if $scope.TryResolveType(mangled, out var directGeneric) {
                return directGeneric
            }
            for import_ in $scope.GetDeclaredImports() {
                if $scope.TryResolveType(import_.Target + "." + mangled, out var viaImportGeneric) {
                    return viaImportGeneric
                }
            }
        }
        if $scope.TryResolveType(prefix, out var direct) {
            return direct
        }
        for import_ in $scope.GetDeclaredImports() {
            if $scope.TryResolveType(import_.Target + "." + prefix, out var viaImport) {
                return viaImport
            }
        }
        return nil
    }

    /// Issue #526: walks [`segmentTexts`](paramref) starting at
    /// [`start`](paramref), treating each remaining segment as a nested
    /// type on [`container`](paramref). For the deepest segment, when
    /// [`targetArity`](paramref) > 0 the arity-mangled name
    /// (`Name`N`) is preferred so a nested generic such as
    /// `Outer.Generic[T]` matches.
    /// Returns `null` when any segment fails to resolve.
    private func WalkNestedSegments(
        container Type,
        segmentTexts []string,
        start int32,
        end int32,
        targetArity int32,
        out lastParentContainer Type?,
        out lastParentSymbolic ImportedTypeSymbol?,
        out lastDeclaringContainer Type?
    ) Type? {
        lastParentContainer = nil
        lastParentSymbolic = nil
        lastDeclaringContainer = nil
        var current = container
        var currentSymbolic ImportedTypeSymbol? = nil
        for var i = start; i < end; i++ {
            let name = segmentTexts[i]
            let isLast = i == end - 1
            let parentBeforeStep = current
            let parentSymbolicBeforeStep = currentSymbolic
            var next Type? = nil
            var declaring Type? = nil
            if isLast && targetArity > 0 {
                let _ = TryResolveNestedClrTypeInBinder(
                    current,
                    name + "`" + targetArity.ToString(),
                    out next,
                    out declaring
                )
            }
            if next == nil {
                let _ = TryResolveNestedClrTypeInBinder(current, name, out next, out declaring)
            }
            if next == nil {
                return nil
            }
            if !isLast && next.IsGenericTypeDefinition && declaring != nil && declaring.IsConstructedGenericType {
                MemberLookup.TryGetEffectiveClrNestedEnclosingArguments(
                    current,
                    currentSymbolic,
                    declaring,
                    out var stepSymbolicArgs,
                    out var stepHasSymbolic
                )
                if next.GetGenericArguments().Length == stepSymbolicArgs.Length {
                    let stepClrArgs = [stepSymbolicArgs.Length]Type
                    for var k = 0; k < stepSymbolicArgs.Length; k++ {
                        stepClrArgs[k] = ProjectGenericArgument(stepSymbolicArgs[k], typeof(object), &stepHasSymbolic)
                    }
                    try {
                        let closedStep = next.MakeGenericType(stepClrArgs)
                        currentSymbolic = if stepHasSymbolic {
                            ImportedTypeSymbol.GetConstructed(closedStep, next, stepSymbolicArgs)
                        } else {
                            nil
                        }
                        next = closedStep
                    } catch (ArgumentException) {
                        return nil
                    }
                } else {
                    currentSymbolic = nil
                }
            } else if !isLast {
                currentSymbolic = nil
            }
            current = next
            lastParentContainer = parentBeforeStep
            lastParentSymbolic = parentSymbolicBeforeStep
            lastDeclaringContainer = declaring
        }
        return current
    }

    /// Issue #526: when the resolved CLR [`clrType`](paramref) is a
    /// generic type definition and the clause carries a type-argument list,
    /// binds each argument and calls (cref:Type.MakeGenericType(Type[]))
    /// to produce the constructed type. Non-generic resolutions pass through
    /// unchanged. A type-arguments-on-a-non-generic mismatch surfaces a
    /// `ReportTypeNotGeneric` diagnostic.
    private func ConstructIfGeneric(
        clrType Type,
        syntax TypeClauseSyntax,
        targetArity int32,
        segmentTexts []string,
        outerLen int32,
        parentContainer Type? = nil,
        parentSymbolic ImportedTypeSymbol? = nil,
        declaringContainer Type? = nil
    ) TypeSymbol? {
        var enclosingClrArgs = Array.Empty[Type]()
        var enclosingSymbolicArgs = ImmutableArray[TypeSymbol].Empty
        var enclosingHasSymbolic = false
        if declaringContainer != nil && declaringContainer.IsConstructedGenericType {
            MemberLookup.TryGetEffectiveClrNestedEnclosingArguments(
                parentContainer ?? declaringContainer,
                outerReceiver: parentSymbolic,
                declaringContainer,
                out enclosingSymbolicArgs,
                out enclosingHasSymbolic
            )
            let projectedClr = [enclosingSymbolicArgs.Length]Type
            for var k = 0; k < enclosingSymbolicArgs.Length; k++ {
                projectedClr[k] = ProjectGenericArgument(
                    enclosingSymbolicArgs[k],
                    typeof(object),
                    &enclosingHasSymbolic
                )
            }
            enclosingClrArgs = projectedClr
        }
        if targetArity == 0 {
            if clrType.IsGenericTypeDefinition &&
                enclosingClrArgs.Length > 0 &&
                clrType.GetGenericArguments().Length == enclosingClrArgs.Length {
                try {
                    let closedPlain = clrType.MakeGenericType(enclosingClrArgs)
                    if enclosingHasSymbolic ||
                        clrType.FullName?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true ||
                        NativeSliceTypes.IsDefinition(closedPlain, out _) ||
                        ManagedReferenceTypes.IsDefinition(closedPlain, out _) {
                        return ImportedTypeSymbol.GetConstructed(closedPlain, clrType, enclosingSymbolicArgs)
                    }
                    return ResolveClrTypeClauseSymbol(closedPlain)
                } catch (ArgumentException) {
                    return nil
                }
            }
            return ResolveClrTypeClauseSymbol(clrType)
        }
        // targetArity > 0 is only ever computed from HasTypeArguments (or an
        // equivalent per-segment discriminator) being true, which implies the
        // parser set both Identifier and TypeArguments.
        let identifierToken = Invariant.Required(
            syntax.Identifier,
            "targetArity > 0 implies a type-argument-bearing clause, which has an Identifier",
            expression: "syntax.Identifier"
        )
        let typeArguments = Invariant.Required(
            syntax.TypeArguments,
            "targetArity > 0 implies the parser set TypeArguments",
            expression: "syntax.TypeArguments"
        )
        let lastSegmentLocation = if syntax.QualifierIdentifierTokens.IsDefaultOrEmpty {
            identifierToken.Location
        } else {
            syntax.QualifierIdentifierTokens[syntax.QualifierIdentifierTokens.Length - 1].Location
        }
        let lastSegmentName = if segmentTexts.Length > 0 {
            segmentTexts[segmentTexts.Length - 1]
        } else {
            syntax.DottedName
        }
        if !clrType.IsGenericTypeDefinition ||
            clrType.GetGenericArguments().Length != enclosingClrArgs.Length +
            targetArity {
            BindTypeClauseArgumentsForRejectionRecovery(typeArguments)
            var expectedArity = 0
            let _ = TryFindQualifiedClrTypeClauseExpectedArity(segmentTexts, outerLen, targetArity, out expectedArity)
            ReportInvalidTypeClauseTypeArguments(lastSegmentLocation, lastSegmentName, expectedArity, targetArity)
            return nil
        }
        let totalArity = enclosingClrArgs.Length + targetArity
        let clrArgs = [totalArity]Type
        let symbolicArgs = ImmutableArray.CreateBuilder[TypeSymbol](totalArity)
        var hasSymbolicArg = enclosingHasSymbolic
        for var i = 0; i < enclosingClrArgs.Length; i++ {
            clrArgs[i] = enclosingClrArgs[i]
            symbolicArgs.Add(enclosingSymbolicArgs[i])
        }
        var anyArgFailed = false
        for var i = 0; i < targetArity; i++ {
            let ta TypeSymbol? = BindTypeClause(typeArguments[i])
            if ta == nil {
                anyArgFailed = true
                continue
            }
            symbolicArgs.Add(ta)
            if ReportByRefLikeGenericTypeArgument(
                Diagnostics,
                ta,
                typeArguments[i].Identifier?.Location ?? identifierToken.Location,
                clrType,
                enclosingClrArgs.Length + i
            ) {
                anyArgFailed = true
                continue
            }
            let erasedArgument = if ta is EnumSymbol &&
                (clrType.FullName == "System.Span`1" || clrType.FullName == "System.ReadOnlySpan`1") {
                typeof(int32)
            } else {
                typeof(object)
            }
            clrArgs[enclosingClrArgs.Length + i] = ProjectGenericArgument(ta, erasedArgument, &hasSymbolicArg)
        }
        if anyArgFailed {
            return nil
        }
        // Issue #4032: MetadataLoadContext's MakeGenericType does not validate
        // constraints, so ask them here.
        if ReportUnsatisfiedGenericTypeConstraint(
            Diagnostics,
            clrType,
            clrArgs,
            symbolicArgs.ToImmutable(),
            identifierToken.Location,
            bindingScope: $scope
        ) {
            return nil
        }
        try {
            let closed = clrType.MakeGenericType(clrArgs)
            if hasSymbolicArg ||
                clrType.FullName?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true ||
                NativeSliceTypes.IsDefinition(closed, out _) ||
                ManagedReferenceTypes.IsDefinition(closed, out _) {
                return ImportedTypeSymbol.GetConstructed(closed, clrType, symbolicArgs.MoveToImmutable())
            }
            return ResolveClrTypeClauseSymbol(closed)
        } catch (ArgumentException) {
            Diagnostics.ReportTypeNotGeneric(lastSegmentLocation, lastSegmentName)
            return nil
        }
    }

    /// Issue #1506: resolves a dotted type clause that places type arguments on an OUTER
    /// segment and then dots into a nested type — `List[int32].Enumerator`,
    /// `Dictionary[string, int32].Enumerator`, `A[T].B[U].C` — to the nested CLR
    /// type closed over the <em>constructed</em> outer.
    ///
    /// A nested type of a generic outer is reflected as the outer's open nested type
    /// definition (e.g. `List`1+Enumerator`), which inherits the outer's generic
    /// parameters. Resolution therefore (1) finds the longest viable outer prefix —
    /// whose trailing segment may be a generic type carrying the outer's arguments while
    /// every earlier prefix segment is a plain namespace component — keeping it OPEN, then
    /// (2) walks the remaining segments as nested types (each preferring its OWN
    /// arity-mangled name), and finally (3) constructs the deepest definition via
    /// (cref:Type.MakeGenericType(Type[])) over the cumulative argument vector
    /// (outer segment's arguments followed, in source order, by each nested segment's own
    /// arguments) — matching how reflection orders (cref:Type.GetGenericArguments).
    private func BindPerSegmentClrQualifiedTypeName(syntax TypeClauseSyntax, segmentTexts []string) TypeSymbol? {
        let segmentCount = segmentTexts.Length
        // Greedy longest-prefix: segments[0..outerLen-1] form a (possibly generic)
        // outer type name; segments[outerLen..] are nested types of it. Type
        // arguments may appear only on the LAST prefix segment (the generic outer);
        // earlier prefix segments are namespace components and cannot be generic.
        for var outerLen = segmentCount; outerLen >= 1; outerLen-- {
            var prefixOk = true
            for var i = 0; i < outerLen - 1; i++ {
                if syntax.SegmentHasTypeArguments(i) {
                    prefixOk = false
                    break
                }
            }
            if !prefixOk {
                continue
            }
            let outerArity = if syntax.SegmentHasTypeArguments(outerLen - 1) {
                Invariant
                    .Required(
                        syntax.GetSegmentTypeArguments(outerLen - 1),
                        "SegmentHasTypeArguments(outerLen - 1) was true, and both read the same per-segment slot",
                        expression: "syntax.GetSegmentTypeArguments(outerLen - 1)"
                    )
                    .Count
            } else {
                0
            }
            let outerClrType Type? = TryResolveOuterPrefixWithArity(segmentTexts, outerLen, outerArity)
            if outerClrType == nil {
                continue
            }
            let constructed TypeSymbol? = TryConstructPerSegmentClrNestedType(
                syntax,
                segmentTexts,
                outerClrType,
                outerLen - 1,
                segmentCount,
                out var segmentFailureHandled
            )
            if constructed != nil || segmentFailureHandled {
                return constructed
            }
        }
        Diagnostics.ReportUndefinedType(
            Invariant
                .Required(
                    syntax.Identifier,
                    "a dotted-qualifier type clause has a head Identifier",
                    expression: "syntax.Identifier"
                )
                .Location,
            syntax.DottedName
        )
        return nil
    }

    private func TryConstructPerSegmentClrNestedType(
        syntax TypeClauseSyntax,
        segmentTexts []string,
        outerClrType Type,
        firstArgSegment int32,
        segmentCount int32,
        out failureHandled bool
    ) TypeSymbol? {
        failureHandled = false
        let identifierToken = Invariant.Required(
            syntax.Identifier,
            "a dotted-qualifier type clause has a head Identifier",
            expression: "syntax.Identifier"
        )
        // Walk and close segment-by-segment so inherited nested types declared on a generic base
        // receive the base's effective type arguments (including symbolic arguments) (#6289).
        var currentClr Type = outerClrType
        var currentSymbolic ImportedTypeSymbol? = nil
        if syntax.SegmentHasTypeArguments(firstArgSegment) {
            let outerArgs = Invariant.Required(
                syntax.GetSegmentTypeArguments(firstArgSegment),
                "SegmentHasTypeArguments(firstArgSegment) was true",
                expression: "syntax.GetSegmentTypeArguments(firstArgSegment)"
            )
            if !outerClrType.IsGenericTypeDefinition || outerClrType.GetGenericArguments().Length != outerArgs.Count {
                return nil
            }
            let outerClrArgs = [outerArgs.Count]Type
            let outerSymbolicBuilder = ImmutableArray.CreateBuilder[TypeSymbol](outerArgs.Count)
            var outerHasSymbolic = false
            var anyOuterFailed = false
            for var j = 0; j < outerArgs.Count; j++ {
                let ta TypeSymbol? = BindTypeClause(outerArgs[j])
                if ta == nil {
                    anyOuterFailed = true
                    continue
                }
                outerSymbolicBuilder.Add(ta)
                if ReportByRefLikeGenericTypeArgument(
                    Diagnostics,
                    ta,
                    outerArgs[j].Identifier?.Location ?? identifierToken.Location,
                    outerClrType,
                    j
                ) {
                    anyOuterFailed = true
                    continue
                }
                outerClrArgs[j] = ProjectGenericArgument(ta, typeof(object), &outerHasSymbolic)
            }
            if anyOuterFailed {
                failureHandled = true
                return nil
            }
            let outerSymbolic = outerSymbolicBuilder.MoveToImmutable()
            if ReportUnsatisfiedGenericTypeConstraint(
                Diagnostics,
                outerClrType,
                outerClrArgs,
                outerSymbolic,
                identifierToken.Location,
                bindingScope: $scope
            ) {
                failureHandled = true
                return nil
            }
            try {
                currentClr = outerClrType.MakeGenericType(outerClrArgs)
            } catch (ArgumentException) {
                failureHandled = true
                Diagnostics.ReportTypeNotGeneric(identifierToken.Location, syntax.DottedName)
                return nil
            }
            if outerHasSymbolic {
                currentSymbolic = ImportedTypeSymbol.GetConstructed(currentClr, outerClrType, outerSymbolic)
            }
        }
        return TryConstructClrNestedTail(
            syntax,
            segmentTexts,
            currentClr,
            currentSymbolic,
            firstArgSegment + 1,
            segmentCount,
            out failureHandled
        )
    }

    private func BindTrailingSegmentTypeArgumentsForRejectionRecovery(
        syntax TypeClauseSyntax,
        startSegment int32,
        segmentCount int32
    ) {
        for var j = startSegment; j < segmentCount; j++ {
            if syntax.SegmentHasTypeArguments(j) {
                BindTypeClauseArgumentsForRejectionRecovery(
                    Invariant.Required(
                        syntax.GetSegmentTypeArguments(j),
                        "SegmentHasTypeArguments(j) was true",
                        expression: "syntax.GetSegmentTypeArguments(j)"
                    )
                )
            }
        }
    }

    private func TryConstructClrNestedTail(
        syntax TypeClauseSyntax,
        segmentTexts []string,
        initialClr Type,
        initialSymbolic ImportedTypeSymbol?,
        startSegment int32,
        segmentCount int32,
        out failureHandled bool
    ) TypeSymbol? {
        failureHandled = false
        var currentClr = initialClr
        var currentSymbolic = initialSymbolic
        for var i = startSegment; i < segmentCount; i++ {
            let name = segmentTexts[i]
            let segLocation = syntax.QualifierIdentifierTokens[i - 1].Location
            let ownArgsList = if syntax.SegmentHasTypeArguments(i) {
                Invariant.Required(
                    syntax.GetSegmentTypeArguments(i),
                    "SegmentHasTypeArguments(i) was true",
                    expression: "syntax.GetSegmentTypeArguments(i)"
                )
            } else {
                default(GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]?)
            }
            let ownArity = ownArgsList?.Count ?? 0
            var nestedDef Type? = nil
            var declaringContainer Type? = nil
            if ownArity > 0 {
                let _ = TryResolveNestedClrTypeInBinder(
                    currentClr,
                    name + "`" + ownArity.ToString(),
                    out nestedDef,
                    out declaringContainer
                )
            }
            if nestedDef == nil {
                let _ = TryResolveNestedClrTypeInBinder(currentClr, name, out nestedDef, out declaringContainer)
            }
            if nestedDef == nil || declaringContainer == nil {
                if ownArgsList is {} missingArityArgs {
                    for candidateArity in $scope.GetNestedClrGenericArities(currentClr, name) {
                        if candidateArity != ownArity &&
                            TryResolveNestedClrTypeInBinder(
                                currentClr,
                                name + "`" + candidateArity.ToString(),
                                out var otherDef,
                                out var otherDeclaring
                            ) {
                            let otherEnclosing = if otherDeclaring.IsGenericType {
                                otherDeclaring.GetGenericArguments().Length
                            } else {
                                0
                            }
                            let otherOwn = otherDef.GetGenericArguments().Length - otherEnclosing
                            if otherOwn > 0 && otherOwn != ownArity {
                                BindTypeClauseArgumentsForRejectionRecovery(missingArityArgs)
                                BindTrailingSegmentTypeArgumentsForRejectionRecovery(syntax, i + 1, segmentCount)
                                ReportInvalidTypeClauseTypeArguments(segLocation, name, otherOwn, ownArity)
                                failureHandled = true
                                return nil
                            }
                        }
                    }
                }
                return nil
            }
            var enclosingClrArgs = Array.Empty[Type]()
            MemberLookup.TryGetEffectiveClrNestedEnclosingArguments(
                currentClr,
                currentSymbolic,
                declaringContainer,
                out var enclosingSymbolicArgs,
                out var enclosingHasSymbolic
            )
            if !enclosingSymbolicArgs.IsDefaultOrEmpty {
                let projectedClr = [enclosingSymbolicArgs.Length]Type
                for var k = 0; k < enclosingSymbolicArgs.Length; k++ {
                    projectedClr[k] = ProjectGenericArgument(
                        enclosingSymbolicArgs[k],
                        typeof(object),
                        &enclosingHasSymbolic
                    )
                }
                enclosingClrArgs = projectedClr
            }
            let expectedTotal = if nestedDef.IsGenericTypeDefinition {
                nestedDef.GetGenericArguments().Length
            } else {
                0
            }
            if expectedTotal != enclosingClrArgs.Length + ownArity {
                if ownArgsList is {} badArgs {
                    BindTypeClauseArgumentsForRejectionRecovery(badArgs)
                    BindTrailingSegmentTypeArgumentsForRejectionRecovery(syntax, i + 1, segmentCount)
                    var nestedExpectedArity = 0
                    for candidateArity in $scope.GetNestedClrGenericArities(currentClr, name) {
                        if candidateArity != ownArity &&
                            TryResolveNestedClrTypeInBinder(
                                currentClr,
                                name + "`" + candidateArity.ToString(),
                                out var otherDef,
                                out var otherDeclaring
                            ) {
                            let otherEnclosing = if otherDeclaring.IsGenericType {
                                otherDeclaring.GetGenericArguments().Length
                            } else {
                                0
                            }
                            let otherOwn = otherDef.GetGenericArguments().Length - otherEnclosing
                            if otherOwn > 0 && otherOwn != ownArity {
                                nestedExpectedArity = otherOwn
                                break
                            }
                        }
                    }
                    ReportInvalidTypeClauseTypeArguments(segLocation, name, nestedExpectedArity, ownArity)
                    failureHandled = true
                    return nil
                }
                return nil
            }
            if !nestedDef.IsGenericTypeDefinition {
                currentClr = nestedDef
                currentSymbolic = nil
                continue
            }
            let totalArity = enclosingClrArgs.Length + ownArity
            let combinedClr = [totalArity]Type
            let combinedSymbolic = ImmutableArray.CreateBuilder[TypeSymbol](totalArity)
            var combinedHasSymbolic = enclosingHasSymbolic
            for var k = 0; k < enclosingClrArgs.Length; k++ {
                combinedClr[k] = enclosingClrArgs[k]
                combinedSymbolic.Add(enclosingSymbolicArgs[k])
            }
            var anyOwnFailed = false
            if ownArgsList is {} ownArgs {
                for var k = 0; k < ownArity; k++ {
                    let ta TypeSymbol? = BindTypeClause(ownArgs[k])
                    if ta == nil {
                        anyOwnFailed = true
                        continue
                    }
                    combinedSymbolic.Add(ta)
                    if ReportByRefLikeGenericTypeArgument(
                        Diagnostics,
                        ta,
                        ownArgs[k].Identifier?.Location ?? segLocation,
                        nestedDef,
                        enclosingClrArgs.Length + k
                    ) {
                        anyOwnFailed = true
                        continue
                    }
                    combinedClr[enclosingClrArgs.Length + k] = ProjectGenericArgument(
                        ta,
                        typeof(object),
                        &combinedHasSymbolic
                    )
                }
            }
            if anyOwnFailed {
                BindTrailingSegmentTypeArgumentsForRejectionRecovery(syntax, i + 1, segmentCount)
                failureHandled = true
                return nil
            }
            let finalSymbolic = combinedSymbolic.MoveToImmutable()
            if ReportUnsatisfiedGenericTypeConstraint(
                Diagnostics,
                nestedDef,
                combinedClr,
                finalSymbolic,
                segLocation,
                bindingScope: $scope
            ) {
                failureHandled = true
                return nil
            }
            try {
                let closed = nestedDef.MakeGenericType(combinedClr)
                currentClr = closed
                currentSymbolic = if combinedHasSymbolic ||
                    nestedDef.FullName?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true ||
                    NativeSliceTypes.IsDefinition(closed, out _) ||
                    ManagedReferenceTypes.IsDefinition(closed, out _) {
                    ImportedTypeSymbol.GetConstructed(closed, nestedDef, finalSymbolic)
                } else {
                    nil
                }
            } catch (ArgumentException) {
                Diagnostics.ReportTypeNotGeneric(segLocation, name)
                failureHandled = true
                return nil
            }
        }
        return currentSymbolic ?? ResolveClrTypeClauseSymbol(currentClr)
    }

    /// Issue #1506: resolves the first [`outerLen`](paramref) segments to a single
    /// CLR type, honoring aliases and imports like (cref:TryResolveOuterPrefix) but
    /// driving the trailing segment's arity from [`arity`](paramref) so a constructed
    /// generic outer (`List[int32]` → `List`1`) resolves to its OPEN definition.
    private func TryResolveOuterPrefixWithArity(segmentTexts []string, outerLen int32, arity int32) Type? {
        if outerLen == 1 {
            if arity > 0 {
                if $scope.TryLookupImportedGenericClass(segmentTexts[0], arity, out var imported) &&
                    ImportedGenericTypeHasPrecedence(segmentTexts[0], arity, imported) {
                    return imported
                }
                return MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    LookupType(segmentTexts[0], arity),
                    $scope.References
                )
            }
            return MemberLookupHandleQueries.GetReflectionTypeOrNull(LookupType(segmentTexts[0]), $scope.References)
        }
        var prefix = $scope.ExpandQualifiedTypeName(segmentTexts, outerLen)
        if arity > 0 {
            prefix += "`" + arity.ToString()
        }
        if $scope.TryResolveType(prefix, out var direct) {
            return direct
        }
        for import_ in $scope.GetDeclaredImports() {
            if $scope.TryResolveType(import_.Target + "." + prefix, out var viaImport) {
                return viaImport
            }
        }
        return nil
    }

    private func ImportedGenericTypeHasPrecedence(name string, arity int32, importedType Type) bool {
        if !binderCtx.TryLookupSourceType(
            $scope,
            name,
            arity,
            function,
            out var sourceType,
            out var ambiguousAcrossImportedPackages
        ) {
            return !ambiguousAcrossImportedPackages
        }
        return binderCtx.ImportedTypeOverridesSourceType($scope, name, sourceType, arity, function, importedType)
    }

    /// Projects a symbolic generic argument onto a closed CLR type while
    /// retaining any type information that the CLR shape cannot represent.
    /// @param type The symbolic generic argument.
    /// @param erasedArgument The caller-specific CLR surrogate for a same-compilation user type.
    /// @param hasSymbolicArgument Set when the symbolic argument must be retained beside the CLR shape.
    /// @returns The reference-context CLR argument used to close the generic.
    private func ProjectGenericArgument(type TypeSymbol, erasedArgument Type, ref hasSymbolicArgument bool) Type {
        // #313 / #671 / #3560: preserve symbolic type parameters, user types,
        // and tuple conversion semantics beside their CLR form.
        // ADR-0172: a named-tuple-bearing argument at ANY nesting depth
        // (`List[(a int32, b string)]`, `[](a int32, b string)`) shares its
        // CLR backing with the unnamed shape — only the symbolic argument
        // preserves the names on projected members.
        // Issue #3962: a fixed-length array `[N]T` is backed by the plain
        // SZ-array `T[]` — the same CLR type as `[]T` and as an array of every
        // other length — so its declared length survives ONLY in the symbol.
        // Without keeping the symbolic argument, `List[[3]int32]` and
        // `List[[4]int32]` both resolve to the ONE cached ImportedTypeSymbol
        // for `List<System.Int32[]>` and become literally the same type, and no
        // downstream conversion check can tell them apart again. Same reason
        // named tuples are listed above, and the same erased CLR argument is
        // still projected below, so the closed shape (and the emitted
        // signature) is unchanged.
        // Issue #4024: the SLICE spelling `[]T` shares that one SZ-array
        // backing, so it needs retaining for the same reason and by the same
        // gate. #3962 retained only `[N]T`, which left `List[[]int32]` with an
        // EMPTY symbolic argument vector — indistinguishable from a
        // metadata-recovered `List<int[]>`, whose shape genuinely IS
        // unknowable — so `ContainsMetadataRecoveredArray` kept the lenient CLR
        // comparison and `List[[]int32]` still converted to `List[[3]int32]`.
        // `ContainsSourceArrayShape` is `ContainsFixedLengthArray` widened to
        // both spellings; see its remarks for why this is a representation
        // change and not a rule change.
        let resolvedTypeClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(type, $scope.References)
        if TypeSymbol.RequiresSymbolicProjection(type) ||
            resolvedTypeClr == nil ||
            TypeSymbol.ContainsTupleType(type) ||
            TypeSymbol.ContainsSourceArrayShape(type) ||
            MemberLookup.ContainsReferenceTuple(type) {
            hasSymbolicArgument = true
            // Issue #2919 follow-up: a nullable source enum keeps the same
            // caller-selected leaf surrogate as the bare enum. A caller that
            // erases Mode to object must therefore erase Mode? to object too;
            // only callers selecting the Int32 backing may use Nullable<Int32>.
            if type.TryGetStatedNullableUnderlying(out var nullableEnumUnderlying) &&
                nullableEnumUnderlying is EnumSymbol &&
                !erasedArgument.IsValueType {
                return $scope.References!!.MapClrTypeToReferences(erasedArgument)!!
            }
            if (
                type is SliceTypeSymbol ||
                    type is ArrayTypeSymbol ||
                    type is RectangularArrayTypeSymbol ||
                    type is TupleTypeSymbol ||
                    type is MapTypeSymbol ||
                    type is FunctionTypeSymbol ||
                    type is SequenceTypeSymbol ||
                    type is AsyncSequenceTypeSymbol ||
                    type is ChannelTypeSymbol ||
                    type.IsStatedNullable ||
                    type is ImportedTypeSymbol ||
                    type is ConstructedMetadataTypeSymbol ||
                    type is MetadataArrayTypeSymbol
            ) &&
                MemberLookup.TryProjectErasedClrType(type, $scope.References, out var projected) {
                return $scope.MapClrTypeToReferences(projected)!!
            }
            return if TypeSymbol.ContainsTypeParameter(type) ||
                TypeSymbol.ContainsSameCompilationUserType(type) ||
                resolvedTypeClr == nil {
                $scope.MapClrTypeToReferences(erasedArgument)!!
            } else {
                (ResolveClrTypeForGenericArg(type) ?? $scope.MapClrTypeToReferences(resolvedTypeClr))!!
            }
        }
        return (ResolveClrTypeForGenericArg(type) ?? $scope.MapClrTypeToReferences(resolvedTypeClr))!!
    }

    /// Issues #4089/#4090: asks both constraint questions of a G#-declared
    /// generic TYPE-CLAUSE construction — does an OPEN argument forward the
    /// declared bound (`GS0580`, #4067), and does a CLOSED argument
    /// satisfy it (`GS0152`, #4090) — deferring the ask until every
    /// same-compilation declaration's type-parameter constraints are resolved.
    /// @remarks <b>Why it cannot be asked here.</b> A declaration's type-parameter
    /// constraints are resolved by `ResolvePartialTypeParameterConstraints`
    /// when that declaration's own body (a class) or members (an interface) are
    /// bound — #2519's aggregate-shell lifecycle, which exists so a constraint
    /// may name any same-compilation type and so CRTP works. A type clause in
    /// ANOTHER declaration may bind before that, and then the declared
    /// parameter still reads no constraints at all, which both checkers read as
    /// "nothing to violate" and accept. That is not a conservative default; it
    /// is a silent hole whose shape is source order.
    ///
    /// <b>Both defects are that one hole.</b> Interface members bind
    /// after every class body, so a G#-declared generic INTERFACE was NEVER
    /// checked (#4089). A class is ordered base-first
    /// (`AddBaseFirst`), so `class Unf[T] : GsHandler[T]` happened to
    /// work — but a FIELD type has no such ordering, and
    /// `class Unf[T] { var f GsHandler[T] }` was accepted whenever
    /// `GsHandler` was declared below it. Measured both ways.
    ///
    /// <b>Deferral, not lifecycle surgery.</b> The alternative — resolving
    /// interface type-parameter constraints before class bodies bind — is the
    /// #2519 CRTP shell lifecycle, and moving it is a far larger change than
    /// the rule needs. Queuing costs one list per compilation and answers with
    /// exactly the same code. Once (cref:FlushPendingUserGenericConstraintChecks)
    /// has run, later constructions — member bodies, which `BindProgram`
    /// binds through a freshly derived scope chain, and any subsequent
    /// passes — are answered in place. The deferred base and
    /// field initialisers bind BEFORE the flush and so ride the queue.
    /// @param declaredParameters The definition's own type parameters.
    /// @param typeArgs The symbolic arguments, in declaration order.
    /// @param location Where to anchor the diagnostic.
    private func CheckUserGenericTypeClauseConstraints(
        declaredParameters ImmutableArray[TypeParameterSymbol],
        typeArgs ImmutableArray[TypeSymbol],
        location TextLocation
    ) {
        CheckUserGenericTypeClauseConstraints($scope, Diagnostics, declaredParameters, typeArgs, location)
    }

    /// ADR-0041: binds the return-type clause of a function (declaration,
    /// method, extension, or lambda). When [`isAsync`](paramref) is
    /// `true` and the clause is the top-level `sequence[T]` alias
    /// (optionally nullable), the alias resolves to
    /// (cref:AsyncSequenceTypeSymbol) (i.e. `IAsyncEnumerable[T]`)
    /// rather than the synchronous (cref:SequenceTypeSymbol).
    /// In every other position — parameter types, locals, generic arguments,
    /// nested type clauses — `sequence[T]` continues to mean
    /// `IEnumerable[T]` (ADR-0040).
    private func BindReturnTypeClause(syntax TypeClauseSyntax?, isAsync bool) TypeSymbol? {
        let bound TypeSymbol? = BindTypeClause(syntax)
        if !isAsync || bound == nil {
            return bound
        }
        if bound is SequenceTypeSymbol seq {
            return AsyncSequenceTypeSymbol.Get(seq.ElementType)
        }
        if bound.TryGetPlatformUnderlying(out var platformUnderlying) &&
            platformUnderlying is SequenceTypeSymbol platformSeq {
            return PlatformTypeSymbol.Get(AsyncSequenceTypeSymbol.Get(platformSeq.ElementType))
        }
        if bound.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
            nullableUnderlying is SequenceTypeSymbol innerSeq {
            return NullableTypeSymbol.Get(AsyncSequenceTypeSymbol.Get(innerSeq.ElementType))
        }
        return bound
    }

    // Issue #507 follow-up: shared core for binding a `?.<rhs>` access against
    // an already-bound receiver expression. Used by BindNullConditionalAccessExpression
    // (when the receiver is the left side of the outermost accessor) and by the
    // BindAccessorStep nested-accessor case (when a `?.` accessor appears as the
    // right side of an outer `.` chain — e.g. `o.InnerObj?.Map`, which
    // ParseNameOrCallExpression folds into `AccessorExpression(o, ., AccessorExpression(InnerObj, ?., Map))`).
    // Issue #507 follow-up: the read-side counterpart to BindIndexedAssignmentToVariable.
    // Routes a bound target + index syntax through map / array / CLR-indexer
    // resolution and returns the bound index read. Extracted from
    // BindIndexExpression so the BindAccessorStep arm that handles
    // `receiver.Member[k]` (where the parser folds `[...]` into the right side
    // of the trailing `.`) can produce the same bound shape without re-running
    // the accessor chain.
    // Issue #507: indexer assignment whose target is an arbitrary expression
    // (e.g. `obj.Member[k] = v`). The parser produces this node for any LHS
    // shape that parses as an IndexExpression and is followed by `=`. We
    // mirror the user-visible workaround (bind the indexed property to a
    // local first) by synthesizing a temp local that holds the bound target
    // value, then routing the indexer assignment through that temp via the
    // existing variable-rooted path. This reuses every downstream code path
    // (lowering, async spilling, side-effect spilling, evaluation, IL emit)
    // without modification.
    //
    // Follow-up: also handles null-conditional receiver chains
    // (`obj.A?.B[k] = v`). The receiver chain is split at the leftmost `?.`;
    // the left part is captured into a synthetic null-check local and the
    // write is wrapped in a `BoundNullConditionalAccessExpression` so the
    // assignment no-ops when an intermediate is `nil`.
    // Issue #507 follow-up: compound indexer assignment via member chain
    // (`obj.Map[k] += v`, `d[k] -= 1`, ...). Shares the same chain-walking
    // machinery as the plain `=` form so the receiver is evaluated exactly
    // once. The synthesized binary expression (`tmp[k] op v`) is built inside
    // BindIndexedWriteThroughChain after the receiver temp is established.
    // Issue #507 follow-up: shared driver for indexer assignment through a
    // member chain. Handles three orthogonal axes:
    //   * `chainBase` is non-null when recursing past a `?.` capture; the
    //     remainingChain is then bound against the capture via BindAccessorStep
    //     rather than a fresh BindExpression on the syntax tree.
    //   * `compoundOperatorToken` is non-null for `op=` forms; the helper then
    //     synthesizes the `tmp[k] op rhs` binary expression after the receiver
    //     temp is established.
    //   * `boundValueOverride` is non-null when the caller already bound the
    //     RHS (currently unused at top-level, kept for symmetry/future reuse).
    //
    // Null-conditional behaviour: if the chain contains a `?.`, the leftmost
    // occurrence splits the chain. The left side is captured into a synthetic
    // local; the right side (plus the indexer write) becomes the whenNotNull
    // body of a `BoundNullConditionalAccessExpression`. Nested `?.` is handled
    // by recursive splitting.
    //
    // Receiver evaluation: the chain receiver is evaluated exactly once. The
    // index expression is bound twice for compound assignment (once for the
    // read, once for the write) because both target the same syntax node;
    // callers passing side-effecting index expressions should pre-bind them
    // to a local. This matches the precedent set by the local compound
    // assignment desugar (`x += 1` lowers to `x = x + 1` and double-evaluates
    // `x` syntactically).
    // Issue #507 follow-up: walks a left-recursive accessor chain to find the
    // leftmost `?.` in source order. When found, splits the chain into the
    // sub-expression LEFT of the `?.` (which is captured for null-checking)
    // and the sub-expression to its RIGHT (which is bound against the
    // capture). Returns false when the chain contains no `?.` at all.
    // Issue #507 follow-up: compound assignment (`tmp[k] += v`) supplies a
    // pre-bound RHS (the synthesized `tmp[k] op v` binary expression) so the
    // shared body must skip re-binding the value syntax and just convert the
    // bound value to the element type. Carries `diagnosticLocation` for the
    // conversion error site, matching the caller's user-visible operator.
    // #313: for an erased generic indexed in a generic body (e.g. `items[0]`
    // where `items: List[T]`), the closed CLR indexer reports its element type
    // as `object` because the symbol is erased to `List<object>`. Recover the
    // symbolic element type by resolving the indexer on the open definition: if
    // its property type is a generic parameter, map it back to the matching
    // symbolic argument so the result binds as `T` rather than `object`.
    // ADR-0056 §1: map a CLR member's return/field type to a `TypeSymbol`,
    // surfacing a `T&` return as a `ByRefTypeSymbol` over the pointee so that
    // `AutoDereferenceRefReturn` can apply the §1 rule generally to ref-returning
    // methods and properties (not just the span indexer).
    // ADR-0056 §2: a `ref readonly T` return (e.g. `ReadOnlySpan[T].get_Item`)
    // carries a required custom modifier `System.Runtime.InteropServices.InAttribute`
    // on the indexer property / getter return, whereas a `ref T` return
    // (`Span[T].get_Item`) carries none. This distinguishes a writable span
    // element from a read-only one.
    // Issue #324: build a method-group expression for a bare identifier that
    // names a free (package-level) function. Returns false for anything that
    // cannot be materialized as a simple `ldftn` over a static method def:
    // instance methods, generics, variadics, and class statics are excluded.
    /// Issue #530: returns the CLR type to use when [`typeSymbol`](paramref)
    /// appears as a generic type argument (e.g. `Task[int32?]` or
    /// `FromResult[string?]`). For a (cref:NullableTypeSymbol)
    /// wrapping a value type the result is `Nullable<T>`; for a
    /// nullable reference type the result is the underlying reference type
    /// (since CLR has no separate `string?` type).
    /// @param typeSymbol The type symbol to resolve.
    /// @returns The CLR type projected onto the reference load context, or `null`
    /// when the symbol has no CLR type.
    private func ResolveClrTypeForGenericArg(
        typeSymbol TypeSymbol
    ) Type? -> NullableLifting.ResolveClrTypeForGenericArg(
        this.$scope.References!!,
        typeSymbol,
        this.$scope.ConsumerAssemblyName
    )

    /// Resolves a CLR type used in a type clause to its semantic aggregate when
    /// it is an imported data class/data struct. This keeps simple, qualified,
    /// nested, and closed-generic spellings on the same symbol identity.
    /// @param type The resolved CLR type.
    /// @returns The semantic aggregate when [`type`](paramref) is a marked data type; otherwise the
    /// ordinary imported-type projection.
    private func ResolveClrTypeClauseSymbol(type Type) TypeSymbol {
        return if this.$scope.TryCreateSemanticAggregate(type, out var aggregate) {
            cast[TypeSymbol](aggregate)
        } else {
            TypeSymbol.FromClrTypeWithoutNullability(type, NullabilityFreeReason.ResolvedTypeName)
        }
    }

    // Issue #337: build an (unresolved) CLR member method-group expression for a
    // member name that resolves to a method on an imported static type or a CLR
    // instance receiver. Collects every accessible name-matching overload of the
    // requested static-ness; overload selection happens later in BindConversion
    // once the target delegate signature is known. Returns false when the type
    // exposes no method of that name (so the caller surfaces the member
    // diagnostic).
    // ADR-0047 §6 / #175: if <paramref name="symbol"/> carries an
    // [Obsolete] attribute, surface a use-site diagnostic at
    // <paramref name="location"/>. Severity is Warning by default,
    // promoted to Error when the attribute's second positional
    // argument (IsError) is true.
    private var processingUseSiteChecks bool

    internal data struct PendingUseSite(
        Location TextLocation,
        Target object,
        DisplayName string,
        Context FunctionSymbol?,
        Owner TypeSymbol?,
        Premise PrefixPremise?,
        Call BoundCallOperationExpression?,
        DirectCall bool
    ) { }

    private prop pendingUseSites List[PendingUseSite] -> binderCtx.PendingUseSites
    private var interceptionUseSites List[InterceptionUseSite]?
    private var interceptionUseSiteKeys HashSet[string]?
    private let attributeApplications List[(Attribute BoundAttribute, Context FunctionSymbol?, Owner TypeSymbol?)] =
    List[(BoundAttribute, FunctionSymbol?, TypeSymbol?)]()
    private let expressionUseSites Dictionary[SyntaxNode, (Sites ImmutableArray[PendingUseSite], Order int32)] =
    Dictionary[SyntaxNode, (ImmutableArray[PendingUseSite], int32)](ReferenceEqualityComparer.Instance)
    private var expressionSelectionOrder int32
    private var recordingExpressionSites ImmutableArray[PendingUseSite].Builder?
    private var recordingExpressionSelection bool
    private var recordingUseSiteCall BoundCallOperationExpression?
    private var requiresUseSiteTarget object?

    private func RecordAttributeApplication(attribute BoundAttribute) {
        attributeApplications.Add((attribute, function, binderCtx.CurrentContainingType))
    }

    private func CollectAttributeUseSites() {
        let savedFunction = function
        let savedOwner = binderCtx.CurrentContainingType
        try {
            for (attribute, context, owner) in attributeApplications {
                function = context
                binderCtx.CurrentContainingType = owner
                attribute.BindUseSiteSelection()
                if attribute.Syntax is {} syntax {
                    RecordUseSiteSelection(syntax.Location, attribute.AttributeType, nil)
                    RecordUseSiteSelection(syntax.Location, attribute.SelectedConstructor, nil)
                    for (argument, member) in attribute.SelectedNamedMembers {
                        if argument.Syntax is {} argumentSyntax {
                            binderCtx.UseSiteSelections(argumentSyntax.Location).Property(member, write: true)
                        }
                    }
                }
            }
        } finally {
            attributeApplications.Clear()
            function = savedFunction
            binderCtx.CurrentContainingType = savedOwner
        }
    }

    private func CollectExpressionUseSites() {
        for entry in expressionUseSites.Values.OrderBy(
            (entry(Sites ImmutableArray[PendingUseSite], Order int32)) -> entry.Order
        ) {
            pendingUseSites.AddRange(entry.Sites)
        }
        expressionUseSites.Clear()
    }
    private prop useSiteContexts Dictionary[SyntaxNode, Symbol] -> binderCtx.Services.AttributeUseSiteContexts
    private var useSitePremises Dictionary[(TextLocation, object), PrefixPremise]?
    private var useSitePremise PrefixPremise?
    private var useSiteLocation TextLocation
    private var useSiteAssemblyAttributes ImmutableArray[BoundAttribute]
    private var useSiteModuleAttributes ImmutableArray[BoundAttribute]

    private func ReportUnsupportedCompilerFeatureTypeDefinition(location TextLocation, clrType Type?) {
        if ReportIncompatibleCoreUse(location, clrType) {
            return
        }
        if clrType != nil &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeDefinitionFeature(clrType, out var unsupported) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ReportUnsupportedCompilerFeatureTypeDefinition(location TextLocation, type TypeSymbol?) {
        if ReportIncompatibleCoreUse(location, type) {
            return
        }
        if type != nil &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(
                type,
                out var unsupported,
                includeTypeArguments: false
            ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func UseSiteDefinition(candidate object) object -> switch candidate {
        case structSym is StructSymbol: structSym.Definition ?? structSym
        case ifaceSym is InterfaceSymbol: ifaceSym.Definition ?? ifaceSym
        case delegateSym is DelegateTypeSymbol: delegateSym.Definition ?? delegateSym
        case enumSym is EnumSymbol: enumSym.Definition ?? enumSym
        default: candidate
    }

    // #6685: the checks of ReportObsoleteUseIfApplicable, without the lexical-context work it needs to report.
    private func MayReportUseSite(candidate object) bool {
        let target = UseSiteDefinition(candidate)
        let requiresTarget = requiresUseSiteTarget ?? target
        let options = binderCtx.Services.AttributeUseSiteOptions
        return TryGetUseSiteAttribute(target, UseSiteAttributeKind.Obsolete, out _) ||
            TryGetUseSiteAttribute(target, UseSiteAttributeKind.Experimental, out _) ||
            (
                options.EnableTrimAnalyzer &&
                    TryGetUseSiteAttribute(requiresTarget, UseSiteAttributeKind.RequiresUnreferencedCode, out _)
            ) ||
            (
                options.EnableAotAnalyzer &&
                    TryGetUseSiteAttribute(requiresTarget, UseSiteAttributeKind.RequiresDynamicCode, out _)
            ) ||
            (
                options.EnableSingleFileAnalyzer &&
                    TryGetUseSiteAttribute(requiresTarget, UseSiteAttributeKind.RequiresAssemblyFiles, out _)
            )
    }

    private func ReportObsoleteUseIfApplicable(location TextLocation, candidate object?, displayName string) ->
    ReportObsoleteUseIfApplicable(location, candidate, displayName, directCall: false)

    private func ReportObsoleteUseIfApplicable(
        location TextLocation,
        candidate object?,
        displayName string,
        directCall bool,
        call BoundCallOperationExpression? = nil
    ) {
        if candidate == nil {
            return
        }
        let target = UseSiteDefinition(candidate)
        if !processingUseSiteChecks {
            // Preserve the premise at the selected-candidate hook, while call frames are still active.
            if PrefixBindingContext.Current != nil &&
                Diagnostics.GetReportPremise(location, DiagnosticDescriptors.ObsoleteUse) is {} premise {
                useSitePremises ??= Dictionary[(TextLocation, object), PrefixPremise]()
                useSitePremises!![(location, target)] = premise
            }
            if target is not TypeSymbol && target is not EnumMemberSymbol {
                return
            }
            QueueUseSite(location, target, displayName)
            return
        }
        useSiteLocation = location

        if TryGetUseSiteAttribute(target, UseSiteAttributeKind.Obsolete, out var obsolete) &&
            !(
                string.IsNullOrEmpty(obsolete.DiagnosticId) &&
                    string.IsNullOrEmpty(obsolete.UrlFormat) &&
                    target is ConstructorInfo constructor &&
                    RequiredMembersMetadata.IsSyntheticObsolete(constructor, obsolete.Message, obsolete.IsError)
            ) {
            let customId = obsolete.DiagnosticId
            let obsoleteId = if string.IsNullOrWhiteSpace(customId) { "GS0204" } else { customId }
            if !AttributeUseSiteIsSuppressed(location, obsoleteId) {
                ReportAttributeUse(
                    location,
                    obsoleteId,
                    AttributeUseSiteSeverity(
                        location,
                        obsoleteId,
                        if obsolete.IsError { DiagnosticSeverity.Error } else { DiagnosticSeverity.Warning }
                    ),
                    DiagnosticDescriptors.ObsoleteUse.MessageFormat,
                    displayName,
                    if string.IsNullOrEmpty(obsolete.Message) {
                        string.Empty
                    } else {
                        string.Format(DiagnosticDescriptors.ObsoleteUseDetailMessageFormat, obsolete.Message)
                    },
                    FormatAttributeHelpLink(obsolete.UrlFormat, obsoleteId)
                )
            }
        }

        if TryGetUseSiteAttribute(target, UseSiteAttributeKind.Experimental, out var experimental) {
            let experimentalId = experimental.DiagnosticId ?? string.Empty
            if !string.IsNullOrWhiteSpace(experimentalId) &&
                !CallerHasUseSiteAttribute(UseSiteAttributeKind.Experimental, experimentalId) &&
                !CallerSuppresses(experimentalId) &&
                !AttributeUseSiteIsSuppressed(location, experimentalId) {
                ReportAttributeUse(
                    location,
                    experimentalId,
                    AttributeUseSiteSeverity(location, experimentalId, DiagnosticSeverity.Error),
                    "'{0}' is for evaluation purposes and is subject to change or removal.",
                    displayName,
                    nil,
                    FormatAttributeHelpLink(experimental.UrlFormat, experimentalId)
                )
            }
        }

        let options = binderCtx.Services.AttributeUseSiteOptions
        let requiresTarget = requiresUseSiteTarget ?? target
        let requiresName = if requiresTarget is Symbol selected { selected.Name } else { displayName }
        ReportRequiresUseIfApplicable(
            location,
            requiresTarget,
            requiresName,
            UseSiteAttributeKind.RequiresUnreferencedCode,
            "IL2026",
            options.EnableTrimAnalyzer,
            "Using member '{0}' which has 'RequiresUnreferencedCodeAttribute' can break functionality when trimming.",
            directCall: directCall,
            call: call
        )
        ReportRequiresUseIfApplicable(
            location,
            requiresTarget,
            requiresName,
            UseSiteAttributeKind.RequiresDynamicCode,
            "IL3050",
            options.EnableAotAnalyzer,
            "Using member '{0}' which has 'RequiresDynamicCodeAttribute' can break functionality when AOT compiling."
        )
        ReportRequiresUseIfApplicable(
            location,
            requiresTarget,
            requiresName,
            UseSiteAttributeKind.RequiresAssemblyFiles,
            "IL3002",
            options.EnableSingleFileAnalyzer,
            "Avoid calling '{0}', which has 'RequiresAssemblyFilesAttribute', when publishing as a single file."
        )
    }

    private func ReportAttributeUse(
        location TextLocation,
        id string,
        severity DiagnosticSeverity,
        messageFormat string,
        displayName string,
        detail string?,
        helpLink string?
    ) {
        let descriptor = DiagnosticDescriptor(
            id,
            id,
            messageFormat,
            "AttributeUseSite",
            severity,
            true,
            helpLinkUri: helpLink
        )
        if !Diagnostics.Any(
            (diagnostic Diagnostic) -> diagnostic.Id == id &&
                diagnostic.Severity == severity &&
                diagnostic.Location.Equals(location)
        ) {
            let created = Diagnostic.CreateReported(descriptor, location, severity, []object? {displayName, detail})
            Diagnostics.Report(
                if useSitePremise is {} premise {
                    created.WithPrefixFinality(premise.Finality, premise.Reason)
                } else {
                    created
                }
            )
        }
    }

    private func ReportRequiresUseIfApplicable(
        location TextLocation,
        target object,
        displayName string,
        kind UseSiteAttributeKind,
        diagnosticId string,
        enabled bool,
        messageFormat string,
        directCall bool = false,
        call BoundCallOperationExpression? = nil
    ) {
        if !enabled ||
            !TryGetUseSiteAttribute(target, kind, out var info) ||
            CallerHasUseSiteAttribute(kind, nil) ||
            CallerSuppresses(diagnosticId) ||
            AttributeUseSiteIsSuppressed(location, diagnosticId) {
            return
        }
        if directCall &&
            kind == UseSiteAttributeKind.RequiresUnreferencedCode &&
            target is MethodInfo method &&
            TrimIntrinsicUseSite.ReplacesRequiresUnreferencedCode(method, call) {
            return
        }
        ReportAttributeUse(
            location,
            diagnosticId,
            AttributeUseSiteSeverity(location, diagnosticId, DiagnosticSeverity.Warning),
            if string.IsNullOrEmpty(info.Message) { messageFormat } else { messageFormat + " {1}" },
            displayName,
            info.Message,
            FormatAttributeHelpLink(info.UrlFormat, diagnosticId)
        )
    }

    private func AttributeUseSiteSeverity(
        location TextLocation,
        diagnosticId string,
        defaultSeverity DiagnosticSeverity
    ) DiagnosticSeverity {
        if binderCtx.Services.AttributeUseSiteOptions.SeverityOptions is {} options {
            return options.GetEffectiveSeverity(Diagnostic(location, diagnosticId, defaultSeverity, string.Empty)) ??
                defaultSeverity
        }
        return defaultSeverity
    }

    private func AttributeUseSiteIsSuppressed(location TextLocation, diagnosticId string) bool {
        let options = binderCtx.Services.AttributeUseSiteOptions
        if options.SeverityOptions is {} severity && severity.SuppressesAttributeUseSite(diagnosticId) {
            return true
        }
        return options.DiagnosticSuppressions is {} suppressions &&
            suppressions.IsSuppressed(Diagnostic(location, diagnosticId, DiagnosticSeverity.Error, string.Empty))
    }

    private func TryGetUseSiteAttribute(
        target object,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        // #6703: a reflected member, a built-in singleton such as `int32` and an imported CLR type
        // are all metadata whose attributes never change during a compilation, so they are cached.
        // A source symbol is not cached: binding can still add attributes to it.
        let cacheKey = UseSiteAttributeCacheKey(target)
        let cache = binderCtx.Services.AttributeUseSiteCache
        if cacheKey is {} lookupKey && cache.TryGetValue((lookupKey, kind), out info) {
            return info != nil
        }
        var found = false
        if target is MemberInfo member {
            found = KnownAttributes.TryGetUseSiteAttribute(member, kind, out info)
        } else if target is Symbol symbol {
            found = KnownAttributes.TryGetUseSiteAttribute(symbol, kind, out info)
        }
        if !found {
            info = nil
        }
        if cacheKey is {} key {
            cache[(key, kind)] = info
        }
        return found
    }

    /// #6703: the stable cache key for [`target`](paramref), or `null` when its use-site attributes
    /// are not stable enough to cache. An imported CLR type is keyed by its canonical CLR definition,
    /// so every instantiation and every symbol wrapper over the same metadata shares one entry.
    /// @param target The member or symbol whose use-site attributes are read.
    /// @returns The cache key, or `null`.
    private func UseSiteAttributeCacheKey(target object) object? {
        if target is MemberInfo {
            return target
        }
        if target is not TypeSymbol type {
            return nil
        }
        if type.IsBuiltInSingleton {
            return type
        }
        if type is not ImportedTypeSymbol && type is not MetadataTypeSymbol && type is not
        ConstructedMetadataTypeSymbol {
            return nil
        }
        // ADR-0209: the key is read through the symbolic queries, never through a legacy CLR
        // handle. A handle-backed metadata symbol is interned by its reference image set, so its
        // definition symbol is the canonical key; an imported symbol carries its own CLR
        // definition.
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition
        }
        if type is not ImportedTypeSymbol imported {
            return type
        }
        let importedType = imported.Type
        return if importedType.IsGenericType && !importedType.IsGenericTypeDefinition {
            importedType.GetGenericTypeDefinition()
        } else {
            importedType
        }
    }

    // #6703: a built-in type such as `int32` is checked once per kind through the use-site cache.
    private func HasBuiltInUseSiteAttribute(type TypeSymbol) bool ->
    TryGetUseSiteAttribute(type, UseSiteAttributeKind.Obsolete, out _) ||
        TryGetUseSiteAttribute(type, UseSiteAttributeKind.Experimental, out _) ||
        TryGetUseSiteAttribute(type, UseSiteAttributeKind.RequiresUnreferencedCode, out _) ||
        TryGetUseSiteAttribute(type, UseSiteAttributeKind.RequiresDynamicCode, out _) ||
        TryGetUseSiteAttribute(type, UseSiteAttributeKind.RequiresAssemblyFiles, out _)

    private func HasUseSiteAttribute(member MemberInfo) bool {
        let options = binderCtx.Services.AttributeUseSiteOptions
        let key = (member, options.EnableTrimAnalyzer, options.EnableAotAnalyzer, options.EnableSingleFileAnalyzer)
        let cache = binderCtx.Services.AttributeUseSitePresenceCache
        if cache.TryGetValue(key, out var present) {
            return present
        }
        var cacheable bool
        present = KnownAttributes.HasUseSiteAttribute(
            member,
            options.EnableTrimAnalyzer,
            options.EnableAotAnalyzer,
            options.EnableSingleFileAnalyzer,
            binderCtx.Services.AttributeUseSiteModuleCache,
            out cacheable
        )
        if present || cacheable {
            cache[key] = present
        }
        return present || !cacheable
    }

    private func CallerHasUseSiteAttribute(kind UseSiteAttributeKind, diagnosticId string?) bool {
        for context in GetLexicalUseSiteSymbols() {
            if KnownAttributes.HasUseSiteAttribute(context.Attributes, kind, diagnosticId) {
                return true
            }
        }
        var containing = binderCtx.CurrentContainingType ?? function?.ContainingType ?? function?.LexicalEnclosingType
        while containing != nil {
            if KnownAttributes.HasUseSiteAttribute(containing.Attributes, kind, diagnosticId) {
                return true
            }
            containing = containing.ContainingType
        }
        let options = binderCtx.Services.AttributeUseSiteOptions
        return KnownAttributes.HasUseSiteAttribute(useSiteAssemblyAttributes, kind, diagnosticId) ||
            KnownAttributes.HasUseSiteAttribute(options.AssemblyAttributes, kind, diagnosticId) ||
            KnownAttributes.HasUseSiteAttribute(useSiteModuleAttributes, kind, diagnosticId) ||
            KnownAttributes.HasUseSiteAttribute(options.ModuleAttributes, kind, diagnosticId)
    }

    private func CallerSuppresses(diagnosticId string) bool {
        let contexts = GetLexicalUseSiteSymbols()
        for context in contexts {
            if KnownAttributes.HasUnconditionalSuppression(context.Attributes, diagnosticId) {
                return true
            }
        }
        var containing = binderCtx.CurrentContainingType ?? function?.ContainingType ?? function?.LexicalEnclosingType
        while containing != nil {
            if KnownAttributes.HasUnconditionalSuppression(containing.Attributes, diagnosticId) {
                return true
            }
            containing = containing.ContainingType
        }
        let owner = binderCtx.CurrentContainingType ?? function?.ContainingType ?? function?.LexicalEnclosingType
        let options = binderCtx.Services.AttributeUseSiteOptions
        return KnownAttributes.HasUnconditionalSuppression(useSiteAssemblyAttributes, diagnosticId, contexts, owner) ||
            KnownAttributes.HasUnconditionalSuppression(useSiteModuleAttributes, diagnosticId, contexts, owner) ||
            KnownAttributes.HasUnconditionalSuppression(options.AssemblyAttributes, diagnosticId, contexts, owner) ||
            KnownAttributes.HasUnconditionalSuppression(options.ModuleAttributes, diagnosticId, contexts, owner)
    }

    private func FormatAttributeHelpLink(format string?, diagnosticId string) string? {
        if string.IsNullOrWhiteSpace(format) {
            return nil
        }
        return format.Replace("{0}", diagnosticId, StringComparison.Ordinal)
    }

    private func GetLexicalUseSiteSymbols() List[Symbol] {
        let symbols = List[Symbol]()
        for var current = function; current != nil; current = current?.LexicalEnclosingFunction {
            symbols.Add(current)
        }
        // Retain annotations on every enclosing declaration, including signatures.
        for context in useSiteContexts {
            if object.ReferenceEquals(context.Key.SyntaxTree.Text, useSiteLocation.Text) &&
                context.Key.Span.Start <= useSiteLocation.Span.Start &&
                context.Key.Span.End >= useSiteLocation.Span.End {
                symbols.Add(context.Value)
            }
        }
        return symbols
    }

    private func QueueUseSite(location TextLocation, target object, displayName string, directCall bool = false) {
        let pendingTarget = switch target {
            case imported is ImportedFunctionSymbol: imported.Method
            case imported is ImportedConstructorSymbol: imported.Constructor
            case imported is ImportedClassSymbol: imported.ClassType
            case imported is ImportedTypeSymbol: imported.Type
            case field is FieldSymbol when field.ImportedMember is {} member: member
            case property is PropertySymbol when property.ImportedMember is {} member: member
            case function is FunctionSymbol when function.ImportedMember is {} member: member
            default: target
        }
        if (
            (pendingTarget is MemberInfo member && !HasUseSiteAttribute(member)) ||
                (pendingTarget is TypeSymbol type && type.IsBuiltInSingleton && !HasBuiltInUseSiteAttribute(type))
        ) &&
            IncompatibleCoreLibrary(pendingTarget) == nil &&
            (recordingUseSiteCall == nil || binderCtx.Services.AttributeUseSiteInterceptors.IsDefaultOrEmpty) {
            return
        }
        CompilerEventSource.Log.Count("use-site.queued")
        let captured = if useSitePremises is {} capturedPremises &&
            capturedPremises.TryGetValue((location, target), out var premise) {
            premise
        } else {
            nil
        }

        let selection = PendingUseSite(
            location,
            pendingTarget,
            displayName,
            function,
            binderCtx.CurrentContainingType,
            captured,
            recordingUseSiteCall,
            directCall
        )
        if recordingExpressionSelection {
            recordingExpressionSites ??= ImmutableArray.CreateBuilder[PendingUseSite]()
            recordingExpressionSites!!.Add(selection)
        } else {
            pendingUseSites.Add(selection)
        }
    }

    private func ReportIncompatibleCoreUse(location TextLocation, target object?) bool {
        if IncompatibleCoreLibrary(target) is {} library {
            Diagnostics.ReportIncompatibleCoreLibrary(location, library)
            return true
        }
        return false
    }

    private func IncompatibleCoreLibrary(target object?) string? {
        if $scope.References is not{ChecksImplementationCoreReferences: true} references {
            return nil
        }
        let consumer = $scope.ConsumerAssemblyName
        return switch target {
            case method is MetadataMethodSymbol: references.GetIncompatibleCoreLibrary(method.Owner.Module, consumer)
            case field is MetadataFieldSymbol: references.GetIncompatibleCoreLibrary(field.Owner.Module, consumer)
            case property is MetadataPropertySymbol: references.GetIncompatibleCoreLibrary(
                property.Owner.Module,
                consumer
            )
            case event_ is MetadataEventSymbol: references.GetIncompatibleCoreLibrary(event_.Owner.Module, consumer)
            case imported is ImportedClassSymbol: IncompatibleCoreClrType(imported.ClassType, references)
            case clr is Type: IncompatibleCoreClrType(clr, references)
            case method is MethodBase: IncompatibleCoreMethod(method, references)
            case member is MemberInfo: references.GetIncompatibleCoreLibrary(member.Module.Assembly, consumer)
            case type is TypeSymbol: IncompatibleCoreType(type, references)
            default: nil
        }
    }

    private func IncompatibleCoreMethod(method MethodBase, references ReferenceResolver) string? {
        if references.GetIncompatibleCoreLibrary(method.Module.Assembly, $scope.ConsumerAssemblyName) is {} library {
            return library
        }
        try {
            for parameter in method.GetParameters() {
                if IncompatibleCoreClrType(parameter.ParameterType, references) is {} parameterLibrary {
                    return parameterLibrary
                }
            }
            return if method is MethodInfo info { IncompatibleCoreClrType(info.ReturnType, references) } else { nil }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
    }

    private func IncompatibleCoreClrType(type Type, references ReferenceResolver) string? {
        if type.HasElementType && type.GetElementType() is {} element {
            return IncompatibleCoreClrType(element, references)
        }
        if references.GetIncompatibleCoreLibrary(type.Assembly, $scope.ConsumerAssemblyName) is {} library {
            return library
        }
        if type.IsConstructedGenericType {
            for argument in type.GetGenericArguments() {
                if IncompatibleCoreClrType(argument, references) is {} argumentLibrary {
                    return argumentLibrary
                }
            }
        }
        return nil
    }

    private func IncompatibleCoreType(type TypeSymbol, references ReferenceResolver) string? {
        if type.IsBuiltInSingleton {
            return nil
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type) ?? type
        if bare is MetadataTypeSymbol definition {
            return references.GetIncompatibleCoreLibrary(definition.Module, $scope.ConsumerAssemblyName)
        }
        if bare is ConstructedMetadataTypeSymbol constructed &&
            references.GetIncompatibleCoreLibrary(
                constructed.Definition.Module,
                $scope.ConsumerAssemblyName
            ) is {} library {
            return library
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            IncompatibleCoreClrType(clr, references) is {} clrLibrary {
            return clrLibrary
        }
        for part in MetadataTypeKeys.Parts(bare) {
            if IncompatibleCoreType(part, references) is {} partLibrary {
                return partLibrary
            }
        }
        return nil
    }

    private func FlushPendingUseSites() {
        CollectAttributeUseSites()
        CollectExpressionUseSites()
        processingUseSiteChecks = true
        let previousFunction = function
        let previousOwner = binderCtx.CurrentContainingType
        try {
            for pending in pendingUseSites {
                CompilerEventSource.Log.Count("use-site.checked")
                if IncompatibleCoreLibrary(pending.Target) is {} incompatibleLibrary {
                    Diagnostics.ReportIncompatibleCoreLibrary(pending.Location, incompatibleLibrary)
                    continue
                }
                requiresUseSiteTarget = nil
                if binderCtx.Services.InterceptorIndex is {} index &&
                    pending.Call is {} call &&
                    InvocationInterception.Key(call.Syntax) is {} key {
                    let target = InvocationInterceptorLowerer.SelectedTarget(call, index)
                    let keys = interceptionUseSiteKeys ?? HashSet[string](StringComparer.Ordinal)
                    interceptionUseSiteKeys = keys
                    if keys.Add(key) {
                        let sites = interceptionUseSites ?? List[InterceptionUseSite]()
                        interceptionUseSites = sites
                        sites.Add(InterceptionUseSite(key, target))
                    }
                    requiresUseSiteTarget = target
                }
                if !MayReportUseSite(pending.Target) {
                    continue
                }
                CompilerEventSource.Log.Count("use-site.context-entries", useSiteContexts.Count)
                function = pending.Context
                binderCtx.CurrentContainingType = pending.Owner
                var functionSpan = int32.MaxValue
                var ownerSpan = int32.MaxValue
                for context in useSiteContexts {
                    if !object.ReferenceEquals(context.Key.SyntaxTree.Text, pending.Location.Text) ||
                        context.Key.Span.Start > pending.Location.Span.Start ||
                        context.Key.Span.End < pending.Location.Span.End {
                        continue
                    }
                    if pending.Context == nil &&
                        context.Value is FunctionSymbol candidate &&
                        context.Key.Span.Length < functionSpan {
                        function = candidate
                        functionSpan = context.Key.Span.Length
                    }
                    if pending.Owner == nil &&
                        context.Value is TypeSymbol candidateOwner &&
                        context.Key.Span.Length < ownerSpan {
                        binderCtx.CurrentContainingType = candidateOwner
                        ownerSpan = context.Key.Span.Length
                    }
                }
                useSitePremise = pending.Premise
                ReportObsoleteUseIfApplicable(
                    pending.Location,
                    pending.Target,
                    pending.DisplayName,
                    directCall: pending.DirectCall && pending.Context?.IsExpressionTreeBody != true,
                    call: pending.Call
                )
            }
            pendingUseSites.Clear()
        } finally {
            function = previousFunction
            binderCtx.CurrentContainingType = previousOwner
            processingUseSiteChecks = false
            useSitePremise = nil
            requiresUseSiteTarget = nil
        }
    }

    // ADR-0241 slice 2: IL2067/IL2070 for bare parameter operands, with the ADR-0234 suppression policy.
    private func ReportDynamicallyAccessedMembersUses(body BoundNode, context FunctionSymbol? = nil) {
        if !binderCtx.Services.AttributeUseSiteOptions.EnableTrimAnalyzer {
            return
        }
        let sites = DynamicallyAccessedMembersDataflow.Collect(
            body,
            context ?? function,
            binderCtx.Services.DynamicallyAccessedMembersCache,
            binderCtx.Services.DynamicallyAccessedMembersReturnCache
        )
        let previousFunction = function
        try {
            for site in sites {
                function = site.Context
                useSiteLocation = site.Location
                if CallerHasUseSiteAttribute(UseSiteAttributeKind.RequiresUnreferencedCode, nil) ||
                    CallerSuppresses(site.Id) ||
                    AttributeUseSiteIsSuppressed(site.Location, site.Id) {
                    continue
                }
                ReportAttributeUse(
                    site.Location,
                    site.Id,
                    AttributeUseSiteSeverity(site.Location, site.Id, DiagnosticSeverity.Warning),
                    "{0}",
                    site.Message,
                    nil,
                    "https://learn.microsoft.com/dotnet/core/deploying/trimming/trim-warnings/${site.Id.ToLowerInvariant()}"
                )
            }
        } finally {
            function = previousFunction
        }
    }

    private func UseLocation(syntax SyntaxNode) TextLocation {
        return switch syntax {
            case call is CallExpressionSyntax: call.Identifier.Location
            case name is NameExpressionSyntax: name.IdentifierToken.Location
            case access is AccessorExpressionSyntax: UseLocation(access.RightPart)
            case assignment is FieldAssignmentExpressionSyntax: assignment.FieldIdentifier.Location
            case assignment is MemberFieldAssignmentExpressionSyntax: assignment.FieldIdentifier.Location
            case subscription is EventSubscriptionExpressionSyntax: UseLocation(subscription.LeftHandSide)
            case call is BaseInterfaceCallExpressionSyntax: call.MethodIdentifier.Location
            case call is BaseClassCallExpressionSyntax: call.Call.Identifier.Location
            case field is PropertyPatternFieldSyntax: field.Identifier.Location
            case field is FieldInitializerSyntax: field.FieldIdentifier.Location
            case argument is NamedArgumentExpressionSyntax: argument.NameToken.Location
            case literal is StructLiteralExpressionSyntax: literal.TypeIdentifier.Location
            case constructor is ConstructorDeclarationSyntax: constructor.BaseKeyword?.Location ??
                constructor.InitKeyword.Location
            case owner is StructDeclarationSyntax: owner.BaseTypeIdentifier?.Location ?? owner.Identifier.Location
            default: syntax.Location
        }
    }

    private func RecordUseSiteSelection(
        location TextLocation,
        target object?,
        displayName string?,
        directCall bool = false
    ) {
        if target == nil {
            return
        }
        let name = switch target {
            case symbol is Symbol: symbol.Name
            case member is MemberInfo: member.Name
            default: string.Empty
        }
        QueueUseSite(location, target, displayName ?? name, directCall: directCall)
        if target is FunctionSymbol selected {
            let properties = switch (selected.ReceiverType ?? selected.StaticOwnerType) {
                case owner is StructSymbol: owner.Properties.AddRange(owner.StaticProperties)
                case owner is InterfaceSymbol: owner.Properties
                default: ImmutableArray[PropertySymbol].Empty
            }
            for property in properties {
                if object.ReferenceEquals(property.GetterSymbol, selected) ||
                    object.ReferenceEquals(property.SetterSymbol, selected) {
                    QueueUseSite(location, property, property.Name)
                }
            }
        }
    }

    // A contextual rebind replaces the previous selection of the same expression.
    private func CompleteUseSiteExpression(syntax SyntaxNode, expression BoundExpression) {
        let previous = recordingExpressionSites
        let wasRecording = recordingExpressionSelection
        recordingExpressionSelection = true
        recordingExpressionSites = nil
        try {
            RecordResolvedExpression(expression.Syntax ?? syntax, expression)
            if recordingExpressionSites is {Count: > 0} sites {
                expressionUseSites[syntax] = (sites.ToImmutable(), expressionSelectionOrder++)
            } else {
                let _ = expressionUseSites.Remove(syntax)
            }
        } finally {
            recordingExpressionSites = previous
            recordingExpressionSelection = wasRecording
        }
    }

    private func RecordResolvedExpression(syntax SyntaxNode, expression BoundExpression) {
        let location = UseLocation(syntax)
        let services = binderCtx.Services
        // Before discovery completes, retain selections for interceptors declared later.
        if services.InterceptorsInitialized &&
            services.AttributeUseSiteInterceptors.IsDefaultOrEmpty &&
            !services.AttributeUseSiteOptions.EnableTrimAnalyzer {
            expression.RecordSelectedUseSites(binderCtx.UseSiteSelections(location))
        } else {
            let previousCall = recordingUseSiteCall
            var selected = expression
            while selected is BoundConversionExpression conversion {
                selected = conversion.Expression
            }
            recordingUseSiteCall = selected as BoundCallOperationExpression
            try {
                expression.RecordSelectedUseSites(binderCtx.UseSiteSelections(location))
            } finally {
                recordingUseSiteCall = previousCall
            }
        }
        if expression.StaticQualifierType is {} qualifier && expression.StaticQualifierSyntax is {} qualifierSyntax {
            RecordUseSiteSelection(qualifierSyntax.Location, qualifier, nil)
        }
        if expression is BoundConstructorCallExpression{RichObjectPlan: {} plan} {
            recordingExpressionSites ??= ImmutableArray.CreateBuilder[PendingUseSite]()
            recordingExpressionSites!!.AddRange(plan.MethodUseSites)
        }
    }

    private func LookupType(identifier SyntaxToken, preferredArity int32) TypeSymbol? {
        if preferredArity <= 0 &&
            identifier.Text == "bytestring" &&
            binderCtx.CanUseIntrinsicAlias($scope, identifier, function) {
            if !ByteStringTypes.TryResolveDefinition($scope.References!!, out var byteStringType) {
                Diagnostics.ReportByteStringRuntime(identifier.Location)
                return TypeSymbol.Error
            }
            return TypeSymbol.FromClrTypeWithoutNullability(byteStringType, NullabilityFreeReason.ResolvedTypeName)
        }
        return LookupType(identifier.ValueText, preferredArity)
    }

    private func LookupType(name string) TypeSymbol? -> LookupType(name, preferredArity: -1)

    private func LookupType(name string, preferredArity int32) TypeSymbol? -> LookupType(name, preferredArity, out _)

    private func LookupType(
        name string,
        preferredArity int32,
        out ambiguousAcrossImportedPackages bool
    ) TypeSymbol? -> LookupType(name, preferredArity, out ambiguousAcrossImportedPackages, out _)

    /// Issue #2455: same as (cref:LookupType(string, int)), but also
    /// reports (via [`ambiguousAcrossImportedPackages`](paramref)) when
    /// the bare simple name collides between two or more different top-level
    /// packages that are EACH visible via a compilation-wide `import`
    /// (see (cref:BoundScope.TryLookupTypeAlias(string, int, out TypeSymbol, out bool))).
    /// Used by the bare-name branch of (cref:BindNonNullableTypeClause)
    /// so it can surface a dedicated ambiguity diagnostic (GS0496) instead of
    /// the generic "cannot find type" (GS0157) that a null result otherwise
    /// produces.
    /// @param name The simple type name.
    /// @param preferredArity The preferred generic arity, or -1 for none.
    /// @param ambiguousAcrossImportedPackages Whether the miss was specifically a cross-package import
    /// ambiguity.
    /// @param importedTypeAmbiguity Issue #3734: the colliding imported CLR candidates when the name
    /// resolved first-import-wins between two different imported types.
    /// @returns The resolved type, or `null` when unresolved or ambiguous.
    private func LookupType(
        name string,
        preferredArity int32,
        out ambiguousAcrossImportedPackages bool,
        out importedTypeAmbiguity ImportedTypeAmbiguity?
    ) TypeSymbol? {
        ambiguousAcrossImportedPackages = false
        importedTypeAmbiguity = nil
        // Issue #944: a parse-recovery artifact (e.g. a malformed type clause
        // with no identifier) can reach here with a null/empty name. Treat it
        // as unresolved and let the caller surface the ordinary GS0113
        // diagnostic, rather than indexing a name-keyed dictionary with a null
        // key (which threw ArgumentNullException → GS9998 ICE).
        if string.IsNullOrEmpty(name) {
            return nil
        }
        // Phase 4.1 / ADR-0020: a generic function's type parameters shadow
        // outer type names while we are binding its signature and body.
        if binderCtx.CurrentTypeParameters != nil && binderCtx.CurrentTypeParameters!!.TryGetValue(name, out var tp) {
            return tp
        }
        switch name {
            case "bool" {
                return TypeSymbol.Bool
            }
            case "uint8", "byte" {
                return TypeSymbol.UInt8
            }
            case "int8", "sbyte" {
                return TypeSymbol.Int8
            }
            case "int16", "short" {
                return TypeSymbol.Int16
            }
            case "uint16", "ushort" {
                return TypeSymbol.UInt16
            }
            case "int32", "int" {
                return TypeSymbol.Int32
            }
            case "uint32", "uint" {
                return TypeSymbol.UInt32
            }
            case "int64", "long" {
                return TypeSymbol.Int64
            }
            case "uint64", "ulong" {
                return TypeSymbol.UInt64
            }
            case "nint" {
                return TypeSymbol.NInt
            }
            case "nuint" {
                return TypeSymbol.NUInt
            }
            case "float32", "float" {
                return TypeSymbol.Float32
            }
            case "float64", "double" {
                return TypeSymbol.Float64
            }
            case "decimal" {
                return TypeSymbol.Decimal
            }
            case "char" {
                return TypeSymbol.Char
            }
            case "string" {
                return TypeSymbol.String
            }
            case "object" {
                return TypeSymbol.Object
            }
            case "void" {
                // ADR-0075 / issue #715: `void` is a recognised type-clause
                // name so the arrow-form function type clause can spell its
                // void-returning shape `() -> void`. Downstream binder checks
                // reject `void` in positions where it is meaningless
                // (parameter types, variable types, generic arguments).
                return TypeSymbol.Void
            }
        }
        if binderCtx.TryLookupSourceType(
            $scope,
            name,
            preferredArity,
            function,
            out var aliased,
            out ambiguousAcrossImportedPackages
        ) {
            // Issue #3466: nested source types may retain a bare lookup key so
            // their containing type can use the short name. Outside that
            // lexical scope, an explicit alias (including one targeting a
            // nested CLR type) or a same-named top-level import wins.
            if $scope.TryLookupImportedClassByArity(
                name,
                preferredArity,
                declaration: nil,
                out var importedType,
                out importedTypeAmbiguity
            ) &&
                binderCtx.ImportedTypeOverridesSourceType(
                    $scope,
                    name,
                    aliased,
                    preferredArity,
                    function,
                    importedType.ClassType
                ) {
                if $scope.TryCreateSemanticAggregate(importedType.ClassType, out var importedAggregate) {
                    return importedAggregate
                }
                return TypeSymbol.FromClrTypeWithoutNullability(
                    importedType.ClassType,
                    NullabilityFreeReason.ResolvedTypeName
                )
            }
            // Issue #3734: the source type won, so no imported candidate was
            // chosen and the cross-import collision is not what this reference
            // means.
            importedTypeAmbiguity = nil
            return aliased
        }
        if name.IndexOf('.') >= 0 &&
            $scope.TryLookupQualifiedSourceType(name, preferredArity, out var qualifiedSourceType) {
            return qualifiedSourceType
        }
        if ambiguousAcrossImportedPackages {
            // Issue #2455: a genuine cross-package collision where two or more
            // colliding packages are each imported. Do not fall through to the
            // CLR-imported-class / alias-import paths below — those cannot
            // possibly be what a colliding SOURCE type reference means — and
            // let the caller report the dedicated ambiguity diagnostic.
            return nil
        }
        if TryResolvePriorCellType($scope, name, preferredArity, out var priorCellType) {
            return priorCellType
        }
        if $scope.TryLookupImportedClass(name, declaration: nil, out var importedClass, out importedTypeAmbiguity) {
            if $scope.TryCreateSemanticAggregate(importedClass.ClassType, out var aggregate) {
                return aggregate
            }
            return TypeSymbol.FromClrTypeWithoutNullability(
                importedClass.ClassType,
                NullabilityFreeReason.ResolvedTypeName
            )
        }
        // Issue #2273: `import R = Namespace.Type` names a TYPE outright (not a
        // namespace) — a C# `using R = Some.Type;` analog. Unlike a plain
        // `import Some.Namespace`, whose target is never itself a type, an
        // ALIAS's target is resolved directly as a type so `R` is usable
        // anywhere the aliased type's own name would be: here (type-clause
        // position, e.g. `var x R = ...`), and — via this same method — at
        // static-member/nested-type use sites that fall back to it. Handles
        // both an imported CLR type (`import R = System.Math` then `R.PI`) and
        // a same-compilation SOURCE type declared in another package (the
        // conventional resx `import R = ...Properties.Resources` pattern),
        // generalized to any namespace depth.
        if $scope.TryLookupImport(name, out var aliasImport) && aliasImport.IsAlias {
            let aliasTarget = aliasImport.Target
            if $scope.TryResolveType(aliasTarget, out var clrAliasType) {
                if $scope.TryCreateSemanticAggregate(clrAliasType, out var clrAggregate) {
                    return clrAggregate
                }
                return TypeSymbol.FromClrTypeWithoutNullability(clrAliasType, NullabilityFreeReason.ResolvedTypeName)
            }
            // Source types have no reflectable CLR type while binding, so
            // resolve the alias through the scope's explicit source-alias
            // table and package-qualified source lookup instead of a bare
            // simple-name lookup that could match a lexical nested class.
            if $scope.TryResolveExplicitSourceTypeAlias(name, preferredArity, out var explicitSourceAlias) &&
                !binderCtx.HasUnclosedEnclosingTypeParameters(explicitSourceAlias, function) {
                return explicitSourceAlias
            }
            if $scope.TryLookupSourceTypeAliasTarget(aliasImport, preferredArity, out var aliasedSourceType) &&
                !binderCtx.HasUnclosedEnclosingTypeParameters(aliasedSourceType, function) {
                return aliasedSourceType
            }
        }
        return nil
    }

    /// Issue #525: resolves a class declaration's base-type identifier to an
    /// imported CLR interface. Honors imports and aliases (via
    /// (cref:LookupType(string))) for simple names and falls back to direct
    /// fully-qualified resolution against the reference set. Only public
    /// CLR interface types are accepted; classes, value types, and other
    /// references are rejected so the regular "cannot find type" diagnostic
    /// still applies.
    /// @param name The identifier text as written in the base clause.
    /// @param importedInterface The resolved CLR interface type symbol on success.
    /// @returns `true` when the name resolves to an imported CLR interface; otherwise `false`.
    private func TryResolveImportedInterface(
        name string,
        @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out importedInterface TypeSymbol?
    ) bool {
        importedInterface = nil
        // Simple name honoring imports/aliases. This is the same path used
        // by expression-type contexts (e.g. `var g IClrInterface = ...`),
        // which is why those contexts already find the interface today.
        var candidate Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(LookupType(name), $scope.References)
        // Fully-qualified fallback against the reference set
        // (e.g. `System.IDisposable`).
        if candidate == nil && $scope.TryResolveType(name, out var resolved) {
            candidate = resolved
        }
        // Issue #526: dotted-qualifier names such as `Outer.INested` or
        // `Probe.CSharp.Outer.INested` mean a NESTED CLR interface — walk the
        // dotted name with Type.GetNestedType for the tail segments.
        if candidate == nil && name.Contains('.') {
            candidate = TryResolveDottedClrType(name)
        }
        // TODO(issue-525): generic CLR interfaces (e.g. `IComparable<T>`)
        // require a base-type clause grammar that accepts a type-argument
        // list. The single-identifier base-type syntax can only name the
        // open definition, which is rejected here; closing it requires
        // additional parser work and is left for a follow-up issue.
        if candidate == nil || !candidate.IsInterface || candidate.IsGenericTypeDefinition {
            return false
        }
        importedInterface = TypeSymbol.FromClrTypeWithoutNullability(candidate, NullabilityFreeReason.ResolvedTypeName)
        return MemberLookupHandleQueries.HasImportedClrMemberSurface(importedInterface)
    }

    /// Issue #296: resolves a class declaration's base-type name to an imported
    /// CLR base class. Honors imports and aliases (via (cref:LookupType(string)))
    /// for simple names and falls back to direct fully-qualified resolution.
    /// Only non-sealed reference (class) types are accepted as a base; CLR
    /// interfaces, value types, and sealed classes are rejected so the regular
    /// "cannot find type" / single-inheritance diagnostics still apply.
    private func TryResolveImportedBaseType(
        baseName string,
        @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out importedBaseType TypeSymbol?
    ) bool {
        importedBaseType = nil
        // Simple name honoring imports/aliases, e.g. `MemoryStream` with
        // `import System.IO`. This is the same path used to resolve imported
        // types for construction and static access.
        var candidate Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(LookupType(baseName), $scope.References)
        // Fully-qualified name, e.g. `System.IO.MemoryStream`, resolved directly
        // against the reference set.
        if candidate == nil && $scope.TryResolveType(baseName, out var resolvedType) {
            candidate = resolvedType
        }
        // Issue #526: dotted-qualifier names such as `Outer.NestedClass` mean a
        // NESTED CLR class — walk the dotted name with Type.GetNestedType.
        if candidate == nil && baseName.Contains('.') {
            candidate = TryResolveDottedClrType(baseName)
        }
        if candidate == nil || !candidate.IsClass || candidate.IsInterface || candidate.IsSealed {
            return false
        }
        importedBaseType = TypeSymbol.FromClrTypeWithoutNullability(candidate, NullabilityFreeReason.ResolvedTypeName)
        return MemberLookupHandleQueries.HasImportedClrMemberSurface(importedBaseType)
    }

    /// Issue #526: resolves a dotted-string CLR type name such as
    /// `Outer.Inner` or `Probe.CSharp.Outer.Inner` into a
    /// (cref:System.Type). Strategy: take increasingly long prefixes
    /// (joined by `.`) as the outer type and walk the remaining
    /// segments as nested types via (cref:Type.GetNestedType(string, BindingFlags)),
    /// returning the deepest match. Honors imports as a namespace prefix on
    /// the outer portion, matching (cref:BindQualifiedTypeName).
    /// Returns `null` when no split yields a fully resolvable type chain.
    private func TryResolveDottedClrType(dottedName string) Type? {
        if string.IsNullOrEmpty(dottedName) || !dottedName.Contains('.') {
            return nil
        }
        let segments = dottedName.Split('.')
        for var outerLen = segments.Length; outerLen >= 1; outerLen-- {
            var outer Type?
            if outerLen == 1 {
                outer = MemberLookupHandleQueries.GetReflectionTypeOrNull(LookupType(segments[0]), $scope.References)
            } else {
                let prefix = $scope.ExpandQualifiedTypeName(segments, outerLen)
                if !$scope.TryResolveType(prefix, out outer) {
                    outer = nil
                }
                if outer == nil {
                    for import_ in $scope.GetDeclaredImports() {
                        if $scope.TryResolveType(import_.Target + "." + prefix, out var viaImport) {
                            outer = viaImport
                            break
                        }
                    }
                }
            }
            if outer == nil {
                continue
            }
            var current = outer
            var resolved = true
            for var i = outerLen; i < segments.Length; i++ {
                if !TryResolveNestedClrTypeInBinder(current, segments[i], out var next, out var declaring) {
                    resolved = false
                    break
                }
                if next.IsGenericTypeDefinition && declaring.IsConstructedGenericType {
                    let baseArgs = declaring.GetGenericArguments()
                    if next.GetGenericArguments().Length == baseArgs.Length {
                        try {
                            next = next.MakeGenericType(baseArgs)
                        } catch (ArgumentException) {
                            resolved = false
                            break
                        }
                    }
                }
                current = next
            }
            if resolved {
                return current
            }
        }
        return nil
    }

    private data struct BodyBindResult(Body BoundBlockStatement, Diagnostics ImmutableArray[Diagnostic]) : IEquatable[
        BodyBindResult
    ] { }

    /// Records a declaration type-contract check until source signatures, members, and layouts are complete.
    /// @remarks The (cref:DiagnosticBag) is captured rather than looked up at
    /// flush time: a binder's bag is its own, and a type clause bound inside a
    /// field initializer or a lambda during the declaration phase belongs to a
    /// different bag from the root binder's.
    internal struct PendingUserGenericConstraintCheck {
        init(
            diagnostics DiagnosticBag,
            declaredParameters ImmutableArray[TypeParameterSymbol],
            typeArgs ImmutableArray[TypeSymbol],
            location TextLocation,
            deferredCheck(() -> bool)? = nil
        ) {
            Diagnostics = diagnostics
            DeclaredParameters = declaredParameters
            TypeArgs = typeArgs
            Location = location
            DeferredCheck = deferredCheck
        }

        /// Gets the bag the diagnostic is reported into.
        prop Diagnostics DiagnosticBag {
            get;
        }

        /// Gets the definition's own type parameters.
        prop DeclaredParameters ImmutableArray[TypeParameterSymbol] {
            get;
        }

        /// Gets the symbolic arguments, in declaration order.
        prop TypeArgs ImmutableArray[TypeSymbol] {
            get;
        }

        /// Gets the location the diagnostic is anchored to.
        prop Location TextLocation {
            get;
        }

        prop DeferredCheck(() -> bool)? {
            get;
        }
    }

    shared {
        /// Targets permitted on a function declaration (member or free):
        /// `method` by default; `return` via use-site qualifier.
        internal let FunctionDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Method,
            AttributeTargetKind.Return
        )

        /// Targets permitted on a parameter: only `param`.
        internal let ParameterAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Param
        )

        /// Targets permitted on a type-shaped declaration
        /// (`struct` / `interface` / `enum` / type alias).
        internal let TypeDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Type
        )

        /// Targets permitted on a delegate: `type` by default, or `return` for `Invoke`.
        internal let DelegateDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Type,
            AttributeTargetKind.Return
        )

        /// Targets permitted on a field declaration: only `field`.
        internal let FieldDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Field
        )

        /// Targets permitted on a property declaration (ADR-0051):
        /// `property` by default; `field` for the backing field;
        /// `method` for the synthesized accessors.
        internal let PropertyDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Property,
            AttributeTargetKind.Field,
            AttributeTargetKind.Method
        )

        /// Targets permitted on an event declaration (ADR-0052):
        /// `event` by default; `field` for the backing field;
        /// `method` for the synthesized add/remove accessors.
        internal let EventDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Event,
            AttributeTargetKind.Field,
            AttributeTargetKind.Method
        )

        /// Targets permitted on a `var`/`let`/`const` variable
        /// declaration. ADR-0047 §2 assigns the default target `field` to
        /// these declarations (both at top level — where the variable becomes a
        /// CLR static field — and in local scope — where the attribute carries
        /// compiler-recognised semantics like `@Obsolete` for use-site
        /// diagnostics).
        internal let VariableDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Field
        )

        /// Targets permitted on a file-level annotation lead-in (ADR-0047 §2):
        /// `assembly` and `module`.
        internal let FileDeclarationAllowedTargets ImmutableHashSet[AttributeTargetKind] = ImmutableHashSet.Create(
            AttributeTargetKind.Assembly,
            AttributeTargetKind.Module
        )

        // SA1202 exempt: static initializer placement matches Binder's design.
        // Static-initializer hook for (cref:Binder).
        init {
            // Stream E: let overload-resolution see user-defined op_Implicit when
            // built-in conversions don't apply. Implicit-only here — explicit
            // conversions never participate in overload tie-breaking.
            ClrOverloadResolution.UserDefinedImplicitConversionLookup ??= (source Type, target Type) -> {
                return ClrOperatorResolution.HasImplicitConversion(source, target) ||
                    UnionTypeOperations.HasImplicitClrUnionConversion(source, target)
            }
        }

        /// Binds a set of syntax trees to the previous global scope, resulting in a new chained global scope.
        /// @param previous The previous global scope.
        /// @param syntaxTrees The new syntax trees.
        /// @returns The new chained bound global scope.
        func BindGlobalScope(
            previous BoundGlobalScope?,
            syntaxTrees ImmutableArray[SyntaxTree]
        ) BoundGlobalScope -> BindGlobalScope(previous, syntaxTrees, references: nil, implicitSystemImport: true)

        /// Binds a set of syntax trees to the previous global scope, resulting in
        /// a new chained global scope, using the supplied reference resolver to
        /// look up imported CLR types.
        /// @param previous The previous global scope.
        /// @param syntaxTrees The new syntax trees.
        /// @param references The reference resolver; `null` selects (cref:ReferenceResolver.Default).
        /// @returns The new chained bound global scope.
        func BindGlobalScope(
            previous BoundGlobalScope?,
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?
        ) BoundGlobalScope -> BindGlobalScope(previous, syntaxTrees, references, implicitSystemImport: true)

        /// Binds a set of syntax trees to the previous global scope, with full control over implicit-import
        /// seeding.
        /// @param previous The previous global scope.
        /// @param syntaxTrees The new syntax trees.
        /// @param references The reference resolver; `null` selects (cref:ReferenceResolver.Default).
        /// @param implicitSystemImport When `true`, an implicit `import System` is seeded before user imports
        /// are processed.
        /// @returns The new chained bound global scope.
        func BindGlobalScope(
            previous BoundGlobalScope?,
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?,
            implicitSystemImport bool
        ) BoundGlobalScope -> BindGlobalScope(
            previous,
            syntaxTrees,
            references,
            implicitSystemImport,
            preprocessorSymbols: nil
        )

        /// Binds a set of syntax trees to the previous global scope, with full
        /// control over implicit-import seeding and the active preprocessor
        /// symbol set used by `[Conditional("SYMBOL")]` call-site elision
        /// (ADR-0047 §6 / issue #176).
        /// @param previous The previous global scope.
        /// @param syntaxTrees The new syntax trees.
        /// @param references The reference resolver; `null` selects (cref:ReferenceResolver.Default).
        /// @param implicitSystemImport When `true`, an implicit `import System` is seeded before user imports
        /// are processed.
        /// @param preprocessorSymbols The active preprocessor symbol set; `null` means the empty set.
        /// @returns The new chained bound global scope.
        func BindGlobalScope(
            previous BoundGlobalScope?,
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?,
            implicitSystemImport bool,
            preprocessorSymbols ImmutableHashSet[string]?
        ) BoundGlobalScope -> BindGlobalScope(
            previous,
            syntaxTrees,
            references,
            implicitSystemImport,
            preprocessorSymbols,
            isLibrary: false
        )

        /// Binds a set of syntax trees to the previous global scope, with full
        /// control over implicit-import seeding, the active preprocessor symbol
        /// set, and whether the compilation is a library (ADR-0066 deferred
        /// decision D4 — top-level statements in a library are an error,
        /// matching C#'s CS8805).
        /// @param previous The previous global scope.
        /// @param syntaxTrees The new syntax trees.
        /// @param references The reference resolver; `null` selects (cref:ReferenceResolver.Default).
        /// @param implicitSystemImport When `true`, an implicit `import System` is seeded before user imports
        /// are processed.
        /// @param preprocessorSymbols The active preprocessor symbol set; `null` means the empty set.
        /// @param isLibrary When `true`, the compilation produces a library and top-level statements are
        /// reported as `GS0285` at the first global statement.
        /// @returns The new chained bound global scope.
        func BindGlobalScope(
            previous BoundGlobalScope?,
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?,
            implicitSystemImport bool,
            preprocessorSymbols ImmutableHashSet[string]?,
            isLibrary bool
        ) BoundGlobalScope -> BindGlobalScopeWithRoot(
            previous,
            syntaxTrees,
            references,
            implicitSystemImport,
            preprocessorSymbols,
            isLibrary,
            configureRoot: nil
        )

        private func BindGlobalScopeWithRoot(
            previous BoundGlobalScope?,
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?,
            implicitSystemImport bool,
            preprocessorSymbols ImmutableHashSet[string]?,
            isLibrary bool,
            configureRoot((BoundScope) -> void)?
        ) BoundGlobalScope {
            // ADR-0212 Q2 / S8: chaining through `previous` is retired (no caller
            // passed a non-nil value; the REPL chains through emitted metadata).
            // The parameter stays on the public overloads and rejects a chain.
            if previous != nil {
                throw ArgumentException(
                    "Chaining a global scope through 'previous' is not supported; pass nil.",
                    "previous"
                )
            }
            var result = BindGlobalScopeCore(
                syntaxTrees,
                references,
                implicitSystemImport,
                preprocessorSymbols,
                isLibrary,
                configureRoot,
                nativeCoverage: nil
            )
            if !result.Interfaces.Any((item InterfaceSymbol) -> item.IsProtocol) &&
                !result.StructuralAdapters.HasNativeProtocolDeclarations &&
                result.StructuralAdapters.ImportedProtocolEntries.Count == 0 &&
                result.StructuralAdapters.ProtocolOperations.Count == 0 {
                return result
            }
            // Discover actual insertions across all bodies before committing overload choices,
            // including choices in TLS. Rebinding uses facts only, never old symbols or witnesses.
            let seen = HashSet[string](StringComparer.Ordinal)
            while true {
                BindProgram(result, references)
                let coverage = result.StructuralAdapters.CollectedProtocolCoverage!!
                let fingerprint = string.Join(
                    "\n",
                    coverage
                        .OrderBy((item KeyValuePair[string, bool]) -> item.Key, StringComparer.Ordinal)
                        .Select((item KeyValuePair[string, bool]) -> item.Key + ":" + item.Value.ToString())
                )
                if result.StructuralAdapters.ProtocolCoverage is {} previousCoverage &&
                    previousCoverage.Count == coverage.Count &&
                    coverage.All(
                        (item KeyValuePair[string, bool]) -> previousCoverage.TryGetValue(item.Key, out var value) &&
                            value == item.Value
                    ) {
                    return result
                }
                if !seen.Add(fingerprint) {
                    result.StructuralAdapters.ProtocolCoverageFailed = true
                    return result
                }
                result = BindGlobalScopeCore(
                    syntaxTrees,
                    references,
                    implicitSystemImport,
                    preprocessorSymbols,
                    isLibrary,
                    configureRoot,
                    coverage
                )
            }
        }

        private func BindGlobalScopeCore(
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?,
            implicitSystemImport bool,
            preprocessorSymbols ImmutableHashSet[string]?,
            isLibrary bool,
            configureRoot((BoundScope) -> void)?,
            nativeCoverage ImmutableDictionary[string, bool]?
        ) BoundGlobalScope {
            try {
                return BindGlobalScopeCoreUnchecked(
                    syntaxTrees,
                    references,
                    implicitSystemImport,
                    preprocessorSymbols,
                    isLibrary,
                    configureRoot,
                    nativeCoverage
                )
            } catch (failure DeclarationDependencyStackLimitException) {
                // Discard incomplete symbols. Reporting after unwinding cannot re-enter their identity or base fallbacks.
                let diagnostics = DiagnosticBag()
                diagnostics.ReportDeclarationDependencyTooDeep(failure.Location)
                let failedPackage = PackageSymbol("Default", nil)
                return BoundGlobalScope(
                    nil,
                    failedPackage,
                    ImmutableArray.Create[PackageSymbol](failedPackage),
                    diagnostics.ToImmutableArray(),
                    ImmutableArray[ImportSymbol].Empty,
                    ImmutableArray[FunctionSymbol].Empty,
                    ImmutableArray[VariableSymbol].Empty,
                    nil,
                    ImmutableArray[BoundStatement].Empty
                )
            }
        }

        private func BindGlobalScopeCoreUnchecked(
            syntaxTrees ImmutableArray[SyntaxTree],
            references ReferenceResolver?,
            implicitSystemImport bool,
            preprocessorSymbols ImmutableHashSet[string]?,
            isLibrary bool,
            configureRoot((BoundScope) -> void)?,
            nativeCoverage ImmutableDictionary[string, bool]?
        ) BoundGlobalScope {
            let parentScope = CreateRootScope(references, preprocessorSymbols)
            configureRoot?(parentScope)
            let binder = Binder(parentScope, function: nil)
            if !syntaxTrees.Any((tree SyntaxTree) -> tree.Text.ToString().Contains("@", StringComparison.Ordinal)) {
                binder.binderCtx.Services.SetInterceptors(ImmutableArray[FunctionSymbol].Empty)
            }
            for tree in syntaxTrees {
                binder.$scope.ConditionalCompilation.Validate(tree, binder.Diagnostics)
            }
            binder.binderCtx.IsLibrary = isLibrary
            binder.binderCtx.SourceNullableConstraintDepth++
            binder.$scope.GetStructuralAdapterRegistry().ProtocolCoverage = nativeCoverage
            let importLocation = syntaxTrees.FirstOrDefault()?.Root.Location ?? default(TextLocation)
            binder.ValidateFixedArrayImports(importLocation)
            if binder.$scope.GetStructuralAdapterRegistry().HasFixedArrayValidationFailure {
                // Stop declaration and body binding once fixed-array preflight fails so untrusted
                // or malformed referenced assemblies cannot reach recursive reflection later.
                let failedPackage = PackageSymbol(GetDefaultPackageName(binder.$scope), nil)
                return BoundGlobalScope(
                    nil,
                    failedPackage,
                    ImmutableArray.Create[PackageSymbol](failedPackage),
                    binder.Diagnostics.ToImmutableArray(),
                    ImmutableArray[ImportSymbol].Empty,
                    ImmutableArray[FunctionSymbol].Empty,
                    ImmutableArray[VariableSymbol].Empty,
                    nil,
                    ImmutableArray[BoundStatement].Empty
                ){StructuralAdapters = binder.$scope.GetStructuralAdapterRegistry()}
            }
            binder.ImportNativeProtocols(importLocation)
            // Issues #4089/#4090: the declaration phase binds type clauses before
            // every same-compilation declaration's type-parameter constraints are
            // resolved, so the G#-declared generic constraint checks are queued
            // here and answered by FlushPendingUserGenericConstraintChecks below.
            binder.$scope.SetDeferUserGenericConstraintChecks(true)
            ReplayPriorCellImports(binder.$scope)
            if implicitSystemImport {
                // Seed an implicit `import System` so common BCL types (Console,
                // String, Int32, ...) resolve without an explicit import. The user
                // may still write `import System` redundantly; lookup short-circuits
                // on the first matching import so duplicates are harmless.
                binder.$scope.TryImport(ImportSymbol("System", "System", declaration: nil))
                // ADR-0174 D9/D13: the concurrency library namespace is implicitly
                // imported whenever the runtime assembly is in the reference set,
                // so `Chan.Unbounded[T]()`, `ch.Close()` (an extension on a
                // `chan[T]`), and the D9 helpers resolve with no import — the
                // syntax (`go`, `chan[T]`, `<-`, `select`) never needed one.
                if binder.$scope.TryResolveType(ChannelRuntimeBinder.ChanTypeName, out _) {
                    binder.$scope.TryImport(
                        ImportSymbol("Gsharp.Concurrency", "Gsharp.Concurrency", declaration: nil, hoistsStatics: true)
                    )
                }
            }
            // Resolve each syntax tree's package declaration to a PackageSymbol.
            // Trees without a `package X` declaration fall into the implicit
            // "Default" package; trees that share a textual package name share a
            // PackageSymbol instance. The set of distinct packages, in first-seen
            // order, becomes BoundGlobalScope.Packages.
            let packagesByName = Dictionary[string, PackageSymbol](StringComparer.Ordinal)
            let packagesInOrder = ImmutableArray.CreateBuilder[PackageSymbol]()
            let packageByTree = Dictionary[SyntaxTree, PackageSymbol]()
            let defaultPackageName = GetDefaultPackageName(binder.$scope)
            for tree in syntaxTrees {
                let packageSyntax PackageSyntax? = tree.Root.Members.OfType[PackageSyntax]().FirstOrDefault()
                let packageName = PackageNameOfTree(tree, defaultPackageName)
                if !packagesByName.TryGetValue(packageName, out var packageSymbol) {
                    packageSymbol = PackageSymbol(packageName, packageSyntax)
                    packagesByName[packageName] = packageSymbol
                    packagesInOrder.Add(packageSymbol)
                    AttachDocumentation(packageSymbol, packageSyntax)
                } else if packageSyntax != nil {
                    packageSymbol.MarkExplicitlyDeclared()
                }
                packageByTree[tree] = packageSymbol
            }
            for packageSymbol in packagesInOrder {
                if packageSymbol.IsExplicitlyDeclared {
                    binder.$scope.RegisterSourcePackage(packageSymbol.Name)
                }
            }
            // Issue #2342: runs `action` with `pkg`'s name set as the ambient
            // "current declaring package" (see `BoundScope.SetCurrentDeclaringPackage`)
            // so a type-alias lookup started from within `action` prefers that
            // package's own same-simple-name type over an unrelated package's
            // homonym, then restores the previous ambient value. Used to wrap
            // every per-declaration shell/body binding call below.
            //
            // Issue #2456 (per-file import scoping / #2395 follow-up): ALSO runs
            // `action` with `tree` set as the ambient "current referencing syntax
            // tree" (see `BoundScope.SetCurrentReferencingSyntaxTree`), so a
            // same-simple-name collision encountered while binding `tree`'s own
            // declaration is only disambiguated by an import declared in `tree`
            // itself — never a sibling file's import, which issue #2395 already
            // documents as leaking compilation-wide.
            let RunWithPackage = func(pkg PackageSymbol, tree SyntaxTree, action() -> void) {
                let previousPackage = binder.$scope.SetCurrentDeclaringPackage(pkg?.Name)
                let previousTree = binder.$scope.SetCurrentReferencingSyntaxTree(tree)
                try {
                    action()
                } finally {
                    binder.$scope.SetCurrentDeclaringPackage(previousPackage)
                    binder.$scope.SetCurrentReferencingSyntaxTree(previousTree)
                }
            }
            let activeMembers = syntaxTrees
                .SelectMany((st SyntaxTree) -> st.Root.Members.AsEnumerable())
                .Where((member MemberSyntax) -> binder.$scope.ConditionalCompilation.IsActive(member))
                .ToArray()
            let importDeclarations = activeMembers.OfType[ImportSyntax]()
            for import_ in importDeclarations {
                binder.BindImport(import_)
            }
            // Declare named delegate type-name shells before other type bodies so
            // their members can reference delegates. Signatures are bound after all
            // interface/enum/struct shells exist, making delegate constraints,
            // parameters, and returns independent of syntax-tree order.
            let delegateDeclarations = activeMembers.OfType[DelegateDeclarationSyntax]().ToList()
            let declaredDelegates = List[(Syntax DelegateDeclarationSyntax, Symbol DelegateTypeSymbol)]()
            for delegateSyntax in delegateDeclarations {
                let owningPackage = packageByTree[delegateSyntax.SyntaxTree]
                binder.declarations.ValidateTopLevelProtected(delegateSyntax.AccessibilityModifier)
                var sym DelegateTypeSymbol? = nil
                RunWithPackage(
                    owningPackage,
                    delegateSyntax.SyntaxTree,
                    () -> {
                        sym = binder.declarations.DeclareDelegateSymbol(delegateSyntax, owningPackage)
                    }
                )
                if sym != nil {
                    declaredDelegates.Add((delegateSyntax, sym))
                }
            }
            let interfaceDeclarations = PartialTypeMerger.MergeInterfaces(
                activeMembers.OfType[InterfaceDeclarationSyntax](),
                packageByTree,
                binder.Diagnostics
            )
            // Phase 3 exit: register interface type aliases up front so structs
            // declared in subsequent passes can implement them, *and* defer the
            // resolution of interface method signatures until after structs have
            // been registered — interface methods may reference user struct/class
            // types as parameter or return types (e.g. `func Find(...) Contact?`).
            let declaredInterfaces = List[(Syntax InterfaceDeclarationSyntax, Symbol InterfaceSymbol)]()
            for ifaceSyntax in interfaceDeclarations {
                let owningPackage = packageByTree[ifaceSyntax.SyntaxTree]
                binder.declarations.ValidateTopLevelProtected(ifaceSyntax.AccessibilityModifier)
                var sym InterfaceSymbol? = nil
                RunWithPackage(
                    owningPackage,
                    ifaceSyntax.SyntaxTree,
                    () -> {
                        sym = binder.declarations.DeclareInterfaceSymbol(ifaceSyntax, owningPackage)
                    }
                )
                if sym != nil {
                    declaredInterfaces.Add((ifaceSyntax, sym))
                }
            }
            let enumDeclarations = activeMembers.OfType[EnumDeclarationSyntax]()
            for enumSyntax in enumDeclarations {
                let owningPackage = packageByTree[enumSyntax.SyntaxTree]
                binder.declarations.ValidateTopLevelProtected(enumSyntax.AccessibilityModifier)
                RunWithPackage(
                    owningPackage,
                    enumSyntax.SyntaxTree,
                    () -> binder.declarations.BindEnumDeclaration(enumSyntax, owningPackage)
                )
            }
            // Issue #973: declare all struct/class type-name shells first (phase 1),
            // then bind their bodies (phase 2). Splitting declaration from body
            // binding lets a field/parameter/base-clause type forward-reference a
            // user struct or class declared later in the same compilation —
            // e.g. a `class` whose field type is a `struct` declared below it —
            // mirroring the two-phase scheme already used for interfaces above.
            //
            // ADR-0146 / issue #2243: "rich" anonymous-object literals (those
            // carrying a base/interface clause, methods, or events) are desugared
            // here into compiler-synthesized top-level class declarations and fed
            // through the SAME struct/class binding pipeline (shell, body,
            // interface/override verification, method-body binding, emit) as
            // user-named classes — no bespoke binder or emitter code path. The
            // literal site later binds to a parameterless construction of the
            // synthesized class (see ExpressionBinder.BindRichAnonymousClassExpression).
            let mergedStructDeclarations = PartialTypeMerger.MergeStructs(
                activeMembers.OfType[StructDeclarationSyntax](),
                packageByTree,
                binder.Diagnostics,
                binder.$scope.ConditionalCompilation
            )
            var anonClassCounter = 0
            let richAnonymousClasses = List[
                (Node AnonymousClassExpressionSyntax, Declaration StructDeclarationSyntax)
            ]()
            {
                using let discovery = CompilationMeasurements.BeginPhase("declarations.rich-anonymous-discovery")
                var unsafeMergedSpans HashSet[(SourceText, TextSpan)]? = nil
                for tree in syntaxTrees {
                    if !tree.MayContainAnonymousClasses {
                        CompilationMeasurements.Count("declarations.rich-anonymous.skipped-trees")
                        continue
                    }
                    if unsafeMergedSpans == nil {
                        unsafeMergedSpans = HashSet[(SourceText, TextSpan)]()
                        CollectMergedUnsafeSpans(mergedStructDeclarations, unsafeMergedSpans)
                    }
                    CompilationMeasurements.Count("declarations.rich-anonymous.scanned-trees")
                    CollectRichAnonymousObjectDeclarations(
                        tree.Root,
                        tree,
                        richAnonymousClasses,
                        binder.Diagnostics,
                        &anonClassCounter,
                        enclosingTypeParameters: ImmutableArray[TypeParameterListSyntax].Empty,
                        inUnsafeContext: false,
                        unsafeMergedSpans: unsafeMergedSpans,
                        activeCode: binder.$scope.ConditionalCompilation
                    )
                }
            }
            let structDeclarations = mergedStructDeclarations
                .Concat(
                    richAnonymousClasses.Select(
                        (r(Node AnonymousClassExpressionSyntax, Declaration StructDeclarationSyntax)) -> r.Declaration
                    )
                )
                .ToList()
            let declaredStructs = List[(Syntax StructDeclarationSyntax, Symbol StructSymbol)]()
            let syntheticDeclToSymbol = Dictionary[StructDeclarationSyntax, StructSymbol]()
            for structSyntax in structDeclarations {
                let owningPackage = packageByTree[structSyntax.SyntaxTree]
                binder.declarations.ValidateTopLevelProtected(structSyntax.AccessibilityModifier)
                var structSymbol StructSymbol? = nil
                RunWithPackage(
                    owningPackage,
                    structSyntax.SyntaxTree,
                    () -> {
                        structSymbol = binder.declarations.DeclareStructShell(structSyntax, owningPackage)
                        if structSymbol != nil {
                            // Issue #1069: declare the type-name shells of any nested types
                            // (recursively) right after the enclosing shell, so a sibling
                            // member signature can forward-reference a nested type by name.
                            // The bodies are bound later in phase 2 (BindNestedTypeBodies).
                            binder.declarations.DeclareNestedTypeShells(structSyntax, structSymbol, owningPackage)
                        }
                    }
                )
                // ADR-0208 R15 (#5237): a closure assigns `structSymbol`, so a call kills its fact; a `let` keeps it.
                let declaredStruct = structSymbol
                if declaredStruct != nil {
                    declaredStructs.Add((structSyntax, declaredStruct))
                    syntheticDeclToSymbol[structSyntax] = declaredStruct
                }
            }
            // Issue #5358: bind declared type aliases after all type shells exist.
            let typeAliasDeclarations = activeMembers.OfType[TypeAliasDeclarationSyntax]()
            let declaredTypeAliases = ImmutableArray.CreateBuilder[TypeAliasSymbol]()
            for typeAlias in typeAliasDeclarations {
                let owningPackage = packageByTree[typeAlias.SyntaxTree]
                binder.declarations.ValidateTopLevelProtected(typeAlias.AccessibilityModifier)
                var aliasSymbol TypeAliasSymbol? = nil
                RunWithPackage(
                    owningPackage,
                    typeAlias.SyntaxTree,
                    () -> {
                        aliasSymbol = binder.declarations.BindTypeAliasDeclaration(typeAlias, owningPackage)
                    }
                )
                let declaredAlias = aliasSymbol
                if declaredAlias != nil {
                    declaredTypeAliases.Add(declaredAlias)
                }
            }
            binder.declarations.BindSourceStructHeaders()
            binder.declarations.BindPendingShellAttributes()
            for (delegateSyntax, delegateSymbol) in declaredDelegates {
                let owningPackage = packageByTree[delegateSyntax.SyntaxTree]
                RunWithPackage(
                    owningPackage,
                    delegateSyntax.SyntaxTree,
                    () -> binder.declarations.BindDelegateDeclarationBody(delegateSyntax, delegateSymbol)
                )
            }
            // ADR-0146 / issue #2243: publish the rich anonymous-object literal →
            // synthesized-class map so the literal-site binder can construct the
            // right synthesized class. Keyed by the literal's syntax-node identity.
            let richAnonymousMap = binder.$scope.GetRichAnonymousClassMap()
            for (node, decl) in richAnonymousClasses {
                if syntheticDeclToSymbol.TryGetValue(decl, out var sym) {
                    richAnonymousMap[node] = sym
                }
            }
            // The declaration scheduler resolves semantic bases and resumes members without native-stack dependencies.
            for (structSyntax, structSymbol) in declaredStructs {
                let owningPackage = packageByTree[structSyntax.SyntaxTree]
                RunWithPackage(
                    owningPackage,
                    structSyntax.SyntaxTree,
                    () -> binder.declarations.BindStructDeclarationBody(structSyntax, owningPackage, structSymbol)
                )
            }
            binder.declarations.CheckPendingAttributeUsage()
            binder.declarations.ReportExplicitLayoutReferenceOverlaps(
                declaredStructs.Select(
                    (declaration(Syntax StructDeclarationSyntax, Symbol StructSymbol)) -> declaration.Symbol
                )
            )
            // Issue #1085 / #1194: base-constructor-initializer and field-initializer
            // argument binding is deferred until AFTER all top-level functions are
            // declared (below), so those expressions can resolve unqualified
            // free-function and sibling static-member calls in addition to other
            // user types' constructors. The actual binding runs after the function
            // declaration loop.
            // Issue #973: now that every class shell has had its base clause bound
            // and its base class installed, screen the resolved base relation for
            // transitive inheritance cycles (e.g. `class B : C` / `class C : B`).
            // The two-phase split declares all type-name shells before any base
            // clause is bound — which is what makes legitimate forward references
            // work — so such cycles can no longer be rejected by declaration order
            // and must be detected explicitly here.
            binder.declarations.DetectClassInheritanceCycles(
                declaredStructs
                    .Where((d(Syntax StructDeclarationSyntax, Symbol StructSymbol)) -> d.Symbol.IsClass)
                    .Select((d(Syntax StructDeclarationSyntax, Symbol StructSymbol)) -> d.Symbol)
            )
            // Issue #4183 (Copilot finding on PR #4192): drain default-parameter-
            // value expressions HERE, before interfaces and top-level functions
            // bind their own members below, rather than after (as originally
            // landed). Every struct's static-member surface already exists at
            // this point (that is what let #4183 defer past the per-struct
            // declaration-body pass at all), so moving the drain earlier loses
            // nothing a class default value could legitimately reach — a default
            // value was never able to call a not-yet-declared top-level function
            // either before or after #4183, since eager binding originally ran
            // during the per-struct pass, well before any top-level function
            // exists. What the LATER drain position broke: BindInterfaceMembers
            // and BindFunctionDeclaration below still bind their OWN parameters'
            // default values eagerly (inline), and an eager default expression
            // that resolves a call against a class method/constructor (e.g.
            // `C.F()` where `F(x int32 = 1)`) reads
            // ParameterSymbol.HasExplicitDefaultValue during overload resolution.
            // Draining after those loops left that flag false for every
            // not-yet-drained class parameter, so such a call was wrongly
            // rejected instead of reaching the intended diagnostic.
            for (ifaceSyntax, ifaceSymbol) in declaredInterfaces {
                let owningPackage = packageByTree[ifaceSyntax.SyntaxTree]
                RunWithPackage(
                    owningPackage,
                    ifaceSyntax.SyntaxTree,
                    () -> binder.declarations.BindInterfaceMembers(ifaceSyntax, ifaceSymbol, owningPackage)
                )
            }
            binder.declarations.BindPendingConstInitializers()
            binder.declarations.BindPendingParameterDefaultValues()
            let functionDeclarations = activeMembers.OfType[FunctionDeclarationSyntax]()
            for function in functionDeclarations {
                let owningPackage = packageByTree[function.SyntaxTree]
                binder.declarations.ValidateTopLevelProtected(function.AccessibilityModifier)
                RunWithPackage(
                    owningPackage,
                    function.SyntaxTree,
                    () -> binder.declarations.BindFunctionDeclaration(function, owningPackage)
                )
            }
            // All callable declarations and their attributes are now bound. Discover interceptors
            // before any deferred initializer can bind a lambda or compute call-effect summaries.
            if !binder.binderCtx.Services.InterceptorsInitialized {
                let interceptorContexts = CreateUseSiteContexts(
                    binder.$scope.GetDeclaredStructs(),
                    binder.$scope.GetDeclaredInterfaces(),
                    binder.$scope.GetDeclaredFunctions().AddRange(binder.$scope.GetDeclaredExtensionFunctions()),
                    binder.$scope.GetDeclaredDelegates(),
                    binder.$scope.GetDeclaredEnums(),
                    binder.$scope.GetDeclaredVariables()
                )
                binder
                    .binderCtx
                    .Services
                    .SetInterceptors(
                        InvocationInterceptorLowerer.CandidateFunctions(
                            interceptorContexts.Values.OfType[FunctionSymbol]()
                        )
                    )
            }
            // Issue #1085 / #1194: now that every type body is bound (explicit
            // constructors populated) AND every top-level function is declared,
            // bind the deferred base-constructor-initializer (`: base(...)`) and
            // field-initializer expressions. Deferring past function declaration
            // lets these expressions resolve unqualified free-function and sibling
            // static-member calls, matching the visibility a constructor body has.
            // (Parameter default values already drained above, before this
            // point — see the #4183/#4192 comment above DetectClassInheritanceCycles.)
            binder.declarations.BindPendingFieldInitializers()
            binder.declarations.BindPendingBaseInitializers()
            binder.declarations.ExpandStructInterfaceClosures()
            // Issue #4481: every class's base class, every source interface's base
            // clause and every class's implemented-interface closure are populated
            // now, so a property override's narrowed type (a class, or a source
            // interface reached transitively) can be tested against its base
            // type. Only the emitter reads the result.
            binder.declarations.CheckPendingCovariantPropertyOverrides()
            // Issues #4089/#4090: every same-compilation declaration's
            // type-parameter constraints are now resolved (class bodies, then
            // interface members) and every class's implemented-interface closure is
            // populated, so the G#-declared generic type-clause constraint checks
            // recorded during the declaration phase can finally be answered. Asking
            // them at their construction sites made the answer a function of source
            // order — see CheckUserGenericTypeClauseConstraints. Constructions bound
            // after this point (method bodies, later passes) are answered in
            // place.
            FlushPendingUserGenericConstraintChecks(binder.$scope, binder.Diagnostics)
            // ADR-0149: bind every explicit-interface qualifier clause
            // (`func (IFoo) M(...)` / `prop (IFoo) P T`) to its target interface
            // before VerifyInterfaceImplementations resolves them against each
            // interface's own abstract members.
            binder.declarations.ResolveExplicitInterfaceClauses()
            binder.declarations.VerifyInterfaceImplementations()
            // Issue #987: verify the abstract-member contract — a concrete class
            // must override every inherited abstract method.
            binder.declarations.VerifyAbstractMethodImplementations()
            binder.declarations.ReportDeferredPartialMemberDiagnostics()
            // Interop declarations use the resolved assembly attribute, not its spelling.
            let otherFileAnnotations = FriendAssemblyDeclarations.CollectOtherAnnotations(
                syntaxTrees,
                binder.$scope.ConditionalCompilation
            )
            let boundFileAttributes = binder.declarations.BindAttributes(
                otherFileAnnotations,
                AttributeTargetKind.Assembly,
                FileDeclarationAllowedTargets,
                "file-level declaration",
                AttributeTargets.Assembly
            )
            let boundAssemblyAttributes = boundFileAttributes
                .Where((attribute BoundAttribute) -> attribute.Target == AttributeTargetKind.Assembly)
                .ToImmutableArray()
            let boundModuleAttributes = boundFileAttributes
                .Where((attribute BoundAttribute) -> attribute.Target == AttributeTargetKind.Module)
                .ToImmutableArray()
            // Layouts, backing storage, and inferred constant types are final here.
            // Validate interop once, never against a partially populated type shell.
            binder.declarations.ValidateComImportMembers(
                binder.$scope.GetDeclaredStructs(),
                binder.$scope.GetDeclaredInterfaces()
            )
            binder.declarations.ValidateInteropDeclarations(
                binder.$scope.GetDeclaredFunctions().AddRange(binder.$scope.GetDeclaredExtensionFunctions()),
                binder.$scope.GetDeclaredStructs(),
                binder.$scope.GetDeclaredInterfaces(),
                KnownAttributes.HasDisableRuntimeMarshalling(boundAssemblyAttributes)
            )
            // ADR-0066 §2 (deferred decision D7): sort the contributing syntax
            // trees by source path before concatenating top-level statements
            // across files, so cross-file TLS ordering is identical regardless
            // of how the build tool populates @(Compile) or how a test
            // permutes the input order. Trees without a file path (in-memory
            // SyntaxTree.Parse calls) sort stably among themselves by
            // SelectMany's iteration order.
            let globalStatements = syntaxTrees
                .OrderBy((st SyntaxTree) -> st.Text?.FileName ?? string.Empty, StringComparer.Ordinal)
                .SelectMany((st SyntaxTree) -> st.Root.Members.AsEnumerable())
                .Where((member MemberSyntax) -> binder.$scope.ConditionalCompilation.IsActive(member))
                .OfType[GlobalStatementSyntax]()
                .ToArray()
            // ADR-0066 deferred decision D4 (mirrors C# CS8805): top-level
            // statements are not allowed in a library compilation. Report once
            // at the first global statement and continue binding so the rest of
            // the flow (synthesized <Main>$, etc.) still runs — the diagnostic
            // makes the compilation fail, but downstream consumers see a
            // complete bound tree.
            if globalStatements.Length > 0 && isLibrary {
                binder.Diagnostics.ReportTopLevelStatementsInLibrary(globalStatements[0].Location)
            }
            // ADR-0066 D1: when top-level statements exist, synthesize the
            // entry-point FunctionSymbol BEFORE binding the statements so the
            // statements can be bound through a function-scoped Binder. That
            // binder declares the implicit `args string[]` parameter and exposes
            // a non-null `function` for downstream return-type checks (D2/D3
            // build on this).
            var synthesizedEntryPoint FunctionSymbol? = nil
            var synthesizedEntryPointPackage PackageSymbol? = nil
            if globalStatements.Length > 0 {
                synthesizedEntryPointPackage = packageByTree[globalStatements[0].SyntaxTree]
                // D1: every TLS-synthesized `<Main>$` carries an implicit
                // `args string[]` parameter so user code may reference `args`
                // and the emitted CLR signature matches the standard
                // `static T Main(string[])` shape that the .NET runtime hosts.
                let argsType = SliceTypeSymbol.Get(TypeSymbol.String)
                let argsParameter = ParameterSymbol("args", argsType)
                let entryPointParameters = ImmutableArray.Create(argsParameter)
                // ADR-0066 D2/D3: pre-scan TLS for `return` shapes (bare vs
                // value-returning) so the synthesized entry point's return type
                // is inferred BEFORE binding. Any value-returning return → `int`;
                // any mix → GS0287 at the first offending site, with the first
                // shape seen winning recovery. D3: also detect any `await` so
                // the entry point is flagged async (its kickoff signature is
                // wrapped to Task / Task<int> by the async lowerer).
                let entryPointReturnType = InferTopLevelEntryPointReturnType(
                    globalStatements,
                    binder.Diagnostics,
                    out var awaitFound,
                    binder.$scope.ConditionalCompilation
                )
                synthesizedEntryPoint = FunctionSymbol(
                    name: "<Main>$$",
                    parameters: entryPointParameters,
                    type: entryPointReturnType,
                    declaration: nil,
                    $package: synthesizedEntryPointPackage
                )
                synthesizedEntryPoint.IsTopLevelEntryPoint = true
                if awaitFound {
                    // ADR-0066 D3: any TLS `await` makes the synthesized
                    // entry point async. The state-machine lowering pass
                    // (ADR-0023) already keys off `FunctionSymbol.IsAsync`,
                    // and the emitter wraps the kickoff method's return type
                    // through `AsyncStateMachineTypeBuilder.ResolveAsyncReturnClrType`
                    // (Void → Task, T → Task<T>). The raw `Type` stays Void/Int32.
                    synthesizedEntryPoint.IsAsync = true
                }
            }
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            var topLevelCallEffects CallEffectDependencySnapshot? = nil
            let globalStatementTreesBuilder = ImmutableArray.CreateBuilder[SyntaxTree]()
            if globalStatements.Length > 0 {
                let seenGlobalTrees = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
                for gs in globalStatements {
                    if seenGlobalTrees.Add(gs.SyntaxTree) {
                        globalStatementTreesBuilder.Add(gs.SyntaxTree)
                    }
                }
            }
            let globalStatementTrees = globalStatementTreesBuilder.ToImmutable()
            if synthesizedEntryPoint != nil {
                // Bind TLS through a function-scoped Binder. Its RootScope's
                // parent is `binder.scope`, so all globally-declared imports /
                // types / functions remain visible while the new binder's own
                // RootScope owns the `args` parameter declaration.
                let tlsBinder = Binder(binder.$scope, synthesizedEntryPoint)
                tlsBinder.binderCtx.IsLibrary = isLibrary
                let tlsServices = binder.$scope.GetBindingServices()
                // Clear summaries warmed by BindPendingFieldInitializers so transitive callees
                // (e.g. Wrapper -> Leaf) are traversed and recorded in TopLevelCallEffects (#6178).
                tlsServices.ClearCallEffectSummaries()
                tlsServices.CachedBoundCallEffectSummaries.Clear()
                let prevRecorder = tlsServices.CallEffectQueryRecorder
                let prevConsumer = tlsServices.CurrentCallEffectConsumer
                let tlsCallEffectRecorder = CallEffectQueryRecorder()
                tlsServices.CallEffectQueryRecorder = tlsCallEffectRecorder
                tlsServices.CurrentCallEffectConsumer = synthesizedEntryPoint
                var previousPackage string? = nil
                var previousTree SyntaxTree? = nil
                var contextSet = false
                try {
                    let topLevelStatements = ImmutableArray.CreateBuilder[StatementSyntax](globalStatements.Length)
                    for globalStatement in globalStatements {
                        topLevelStatements.Add(globalStatement.Statement)
                    }
                    let topLevelStatementsBuilt = topLevelStatements.MoveToImmutable()
                    // Issue #4285: all TLS global statements share one goto/label
                    // namespace (see the FinalizeUserLabels call below), so the
                    // narrowing-lift guard must see whether ANY of them contains
                    // a goto/label, not just the one currently being bound.
                    tlsBinder.binderCtx.FunctionContainsUserGotoOrLabel = topLevelStatementsBuilt.Any(
                        (statement StatementSyntax) -> StatementBinder.ContainsUserGotoOrLabel(
                            statement,
                            tlsBinder.$scope.ConditionalCompilation
                        )
                    )
                    statements.AddRange(
                        tlsBinder.statements.BindStatementList(
                            topLevelStatementsBuilt,
                            (statement StatementSyntax) -> {
                                let tree = statement.SyntaxTree
                                if !contextSet {
                                    previousPackage = binder.$scope.SetCurrentDeclaringPackage(
                                        packageByTree[tree]?.Name
                                    )
                                    previousTree = binder.$scope.SetCurrentReferencingSyntaxTree(tree)
                                    contextSet = true
                                } else {
                                    binder.$scope.SetCurrentDeclaringPackage(packageByTree[tree]?.Name)
                                    binder.$scope.SetCurrentReferencingSyntaxTree(tree)
                                }
                                return
                            },
                            isTopLevelOrStaticInitializer: true,
                            useStatementTreeRootAsEnclosingBlock: true
                        )
                    )
                } finally {
                    tlsServices.CallEffectQueryRecorder = prevRecorder
                    tlsServices.CurrentCallEffectConsumer = prevConsumer
                    if contextSet {
                        binder.$scope.SetCurrentDeclaringPackage(previousPackage)
                        binder.$scope.SetCurrentReferencingSyntaxTree(previousTree)
                    }
                }
                if !tlsCallEffectRecorder.IsEmpty {
                    topLevelCallEffects = tlsCallEffectRecorder.ToSnapshot()
                }
                // Issue #1884: all TLS global statements share the synthesized
                // entry point's label namespace, so undefined `goto` targets are
                // only checked once every global statement has been bound.
                // ADR-0225: a later top-level statement can define the label.
                let labelsPushed = tlsBinder.Diagnostics.PushPremiseIf(
                    PrefixBindingContext.TopLevelStatementsCanFollow,
                    PrefixPremise.RestOfBody
                )
                tlsBinder.statements.FinalizeUserLabels()
                tlsBinder.Diagnostics.PopPremiseIf(labelsPushed)
                // Forward the per-function binder's diagnostics back into the
                // global diagnostic bag so callers see them on
                // BoundGlobalScope.Diagnostics.
                binder.Diagnostics.AddRange(tlsBinder.Diagnostics)
                // ADR-0066 D1: variables declared at the top of TLS are
                // GlobalVariableSymbols (see BindVariableDeclaration's
                // IsTopLevelEntryPoint fallback), but they were declared on the
                // per-function tlsBinder root scope. Republish them onto the
                // global binder scope so BoundGlobalScope.Variables sees them
                // (the emitter and evaluator both consume globals from there).
                for v in tlsBinder.$scope.GetDeclaredVariables() {
                    if v is GlobalVariableSymbol {
                        binder.$scope.TryDeclareVariable(v)
                    }
                }
                CaptureTrailingCellValue(binder.$scope, statements)
                tlsBinder.CollectExpressionUseSites()
                binder.pendingUseSites.AddRange(tlsBinder.pendingUseSites)
                binder.attributeApplications.AddRange(tlsBinder.attributeApplications)
            }
            let imports = binder.$scope.GetOwnDeclaredImports()
            var functions = binder.$scope.GetDeclaredFunctions()
            let extensionFunctions = binder.$scope.GetDeclaredExtensionFunctions()
            if !extensionFunctions.IsDefaultOrEmpty {
                functions = functions.AddRange(extensionFunctions)
            }
            let variables = binder.$scope.GetDeclaredVariables()
            let typeAliases = binder.$scope.GetDeclaredTypeAliases()
            let structs = binder.$scope.GetDeclaredStructs()
            let interfaces = binder.$scope.GetDeclaredInterfaces()
            let enums = binder.$scope.GetDeclaredEnums()
            // Entry-point package: the package owning the top-level statements
            // (if any) or the package owning explicit Main (if any) or, lacking
            // both, the first declared package. This becomes Package — the
            // legacy single-package accessor — and the namespace that owns the
            // synthesized <Main>$ in emit.
            let entryPointPackage = synthesizedEntryPointPackage ??
                ResolveEntryPointPackage(packageByTree, globalStatements, functions, packagesInOrder)
            // Issue #3883: a library has no entry point to resolve. Scanning for a
            // user-declared static `Main` under /target:library used to pick one
            // anyway, and the emitter then applied the CLR entry-point signature
            // rewrite to it — erasing `Task<T>` from an `async func Main` in a DLL
            // that can never be started as a process.
            //
            // TLS in a library is a different case and keeps its existing shape:
            // ADR-0066 D4 reports GS0285 and then CONTINUES, so the synthesized
            // `<Main>$` is still produced and downstream consumers see a complete
            // bound tree (BinderEntryPointTests pins this).
            var entryPoint = if isLibrary && globalStatements.Length == 0 {
                default(FunctionSymbol?)
            } else {
                ResolveEntryPoint(
                    binder,
                    functions,
                    structs,
                    globalStatements,
                    syntaxTrees,
                    entryPointPackage,
                    synthesizedEntryPoint
                )
            }
            entryPoint = FilterEntryPointForCell(binder.$scope, entryPoint, synthesizedEntryPoint)
            // Issue #4065: top-level statements do not pass through
            // AnalyzeFunctionBody, so reject any unresolved method group retained
            // by inference/conditional binding before the global diagnostic
            // snapshot is taken.
            let topLevelBlock = BoundBlockStatement(nil, statements.ToImmutable())
            MethodGroupDiagnostics.ReportUnresolved(topLevelBlock, binder.Diagnostics)
            LambdaBinder.ReportUnmaterializedNilLambdas(topLevelBlock, binder.Diagnostics)
            // Issue #4453: top-level statements do not pass through
            // AnalyzeFunctionBody either; check their member accesses too.
            ProtectedReceiverDiagnostics.Report(topLevelBlock, synthesizedEntryPoint, binder.Diagnostics)
            // Top-level statements belong to the synthesized entry point, which is also their suppression context.
            binder.ReportDynamicallyAccessedMembersUses(topLevelBlock, synthesizedEntryPoint)
            binder.binderCtx.CompleteSourceNullableConstraints()
            binder.useSiteAssemblyAttributes = boundAssemblyAttributes
            binder.useSiteModuleAttributes = boundModuleAttributes
            binder
                .binderCtx
                .Services
                .AttributeUseSiteContextTable = Lazy[Dictionary[SyntaxNode, Symbol]](
                    CreateUseSiteContexts(
                        structs,
                        interfaces,
                        functions,
                        binder.$scope.GetDeclaredDelegates(),
                        enums,
                        variables
                    )
                )
            binder.FlushPendingUseSites()
            let diagnostics = binder.Diagnostics.ToImmutableArray()
            // Issue #3501 A2: synthesized ref-kind delegates (see
            // SynthesizedRefDelegateCache) join the declared named delegates so
            // the emitter stamps their TypeDefs through the same ADR-0059 path.
            let delegates = binder
                .$scope
                .GetDeclaredDelegates()
                .AddRange(binder.$scope.GetSynthesizedRefDelegateCache().Symbols)
            var result = BoundGlobalScope(
                nil,
                entryPointPackage,
                packagesInOrder.ToImmutable(),
                diagnostics,
                imports,
                functions,
                variables,
                typeAliases,
                structs,
                interfaces,
                enums,
                delegates,
                entryPoint,
                statements.ToImmutable()
            )
            result.InterceptorFunctions = binder.binderCtx.Services.AttributeUseSiteInterceptors
            result.InterceptorIndex = binder.binderCtx.Services.InterceptorIndex
            result.References = references ?? binder.$scope.References
            result.ConsumerAssemblyName = binder.$scope.ConsumerAssemblyName
            result.HasExplicitConsumerAssemblyName = binder.$scope.HasExplicitConsumerAssemblyName
            result.SourceNullableAnnotationErrors = binder.binderCtx.SourceNullableAnnotationErrors
            result.PreprocessorSymbols = preprocessorSymbols ?? ImmutableHashSet[string].Empty
            result.ConditionalCompilation = binder.$scope.ConditionalCompilation
            result.DeclaredTypeAliases = declaredTypeAliases.ToImmutable()
            result.AliasDeclaringPackages = binder.$scope.GetAliasDeclaringPackages()
            result.AssemblyAttributes = boundAssemblyAttributes
            result.ModuleAttributes = boundModuleAttributes
            // Issue #2224: anonymous-class literals (`object { let ... }`) bound
            // anywhere during this pass — top-level statements included —
            // synthesize their backing StructSymbol into binder.scope's shared
            // AnonymousTypeCache (see BoundScope.GetAnonymousTypeCache). Snapshot
            // it here so BindProgram can union it into BoundProgram.Structs even
            // though function/method bodies (bound later, in BindProgram) use a
            // freshly-derived scope chain with its own cache instance.
            result.AnonymousTypes = binder.$scope.GetAnonymousTypeCache().Symbols.ToImmutableArray()
            // ADR-0146 / issue #2243: snapshot the rich anonymous-object literal →
            // synthesized-class map so BindProgram (which binds function/method
            // bodies against a freshly-derived scope chain) can rehydrate it and
            // bind literals appearing inside those bodies.
            result.RichAnonymousClassMap = binder.$scope.GetRichAnonymousClassMap()
            result.RichAnonymousObjectPlans = binder.$scope.GetRichAnonymousObjectPlans()
            result.LatestRichAnonymousObjectPlans = binder.$scope.GetLatestRichAnonymousObjectPlans()
            result.StructuralAdapters = binder.$scope.GetStructuralAdapterRegistry()
            // Issue #3501 A2: carry the ref-kind delegate cache itself (not just
            // a snapshot) so BindProgram can install it on its freshly-derived
            // scope chain — a type clause bound in this pass and a literal bound
            // in a method body must unify to the SAME synthesized delegate.
            result.RefDelegateCache = binder.$scope.GetSynthesizedRefDelegateCache()
            result.AnonymousTypeCache = binder.$scope.GetAnonymousTypeCache()
            result.TopLevelCallEffects = topLevelCallEffects
            result.GlobalStatementTrees = globalStatementTrees
            // Issue #1929/#1953: collect producer-declared friend assemblies
            // (`@assembly:InternalsVisibleTo("...")`) so the emitter can write
            // real InternalsVisibleToAttribute rows. Diagnostics for malformed
            // declarations report through binder.Diagnostics above, but that bag
            // was already snapshotted into `diagnostics`, so append here too.
            let friendDiagnostics = DiagnosticBag()
            let friendAssemblies = FriendAssemblyDeclarations.Collect(
                syntaxTrees,
                friendDiagnostics,
                binder.$scope.ConditionalCompilation
            )
            result.FriendAssemblies = friendAssemblies
            if friendDiagnostics.Any() {
                result = BoundGlobalScope(
                    nil,
                    entryPointPackage,
                    packagesInOrder.ToImmutable(),
                    diagnostics.AddRange(friendDiagnostics),
                    imports,
                    functions,
                    variables,
                    typeAliases,
                    structs,
                    interfaces,
                    enums,
                    delegates,
                    entryPoint,
                    statements.ToImmutable()
                ){
                    References = result.References,
                    ConsumerAssemblyName = result.ConsumerAssemblyName,
                    HasExplicitConsumerAssemblyName = result.HasExplicitConsumerAssemblyName,
                    SourceNullableAnnotationErrors = result.SourceNullableAnnotationErrors,
                    PreprocessorSymbols = result.PreprocessorSymbols,
                    DeclaredTypeAliases = result.DeclaredTypeAliases,
                    AliasDeclaringPackages = result.AliasDeclaringPackages,
                    FriendAssemblies = result.FriendAssemblies,
                    AssemblyAttributes = result.AssemblyAttributes,
                    ModuleAttributes = result.ModuleAttributes,
                    AnonymousTypes = result.AnonymousTypes,
                    RichAnonymousClassMap = result.RichAnonymousClassMap,
                    RichAnonymousObjectPlans = result.RichAnonymousObjectPlans,
                    LatestRichAnonymousObjectPlans = result.LatestRichAnonymousObjectPlans,
                    StructuralAdapters = result.StructuralAdapters,
                    RefDelegateCache = result.RefDelegateCache,
                    AnonymousTypeCache = result.AnonymousTypeCache,
                    TopLevelCallEffects = result.TopLevelCallEffects,
                    GlobalStatementTrees = result.GlobalStatementTrees
                }
            }
            AttachPriorCellImports(binder.$scope, result)
            return result
        }

        /// Produces a bound program from the specified global scope.
        /// @param globalScope The global scope.
        /// @param references The reference resolver used to resolve imported CLR types inside function and
        /// method bodies. When omitted, function-body scopes fall back to
        /// (cref:ReferenceResolver.Default), which only carries core/System
        /// assemblies — causing imports of non-System namespaces (e.g. types from
        /// referenced libraries or third-party packages) to fail inside bodies.
        /// @returns A bound program.
        func BindProgram(globalScope BoundGlobalScope, references ReferenceResolver? = nil) BoundProgram {
            return BindProgram(globalScope, references, default(BodyBindingOptions), workBudget: nil)
        }

        /// Binds bodies using one request-owned worker budget after declarations have completed.
        internal func BindProgram(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            bodyOptions BodyBindingOptions,
            workBudget CompilationWorkBudget? = nil
        ) BoundProgram {
            if globalScope.StructuralAdapters.HasFixedArrayValidationFailure {
                return BoundProgram(
                    globalScope.Package,
                    globalScope.Packages,
                    ImmutableArray[Diagnostic].Empty,
                    ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Empty,
                    nil,
                    BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
                    ImmutableArray[StructSymbol].Empty,
                    ImmutableArray[InterfaceSymbol].Empty,
                    ImmutableArray[EnumSymbol].Empty,
                    ImmutableArray[GlobalVariableSymbol].Empty,
                    ImmutableArray[DelegateTypeSymbol].Empty
                )
            }
            if TryBindProgramDelta(
                globalScope,
                references,
                bodyOptions,
                workBudget,
                out var expandedFallbackDirty
            ) is {} deltaProgram {
                return deltaProgram
            }
            let effectiveBodyOptions = if expandedFallbackDirty != nil {
                if expandedFallbackDirty.IsEmpty {
                    // Delta bailed conservatively on cyclic/unmapped cross-body dependencies: disable body reuse.
                    BodyBindingOptions(
                        nil,
                        bodyOptions.DirtyTrees,
                        BaseProgram: nil,
                        DirtyMembers: bodyOptions.DirtyMembers,
                        IsFork: bodyOptions.IsFork,
                        ReuseCounter: bodyOptions.ReuseCounter,
                        IsBodyOnlyDelta: false,
                        DirtyMembersOnly: false,
                        EnableTrimAnalyzer: bodyOptions.EnableTrimAnalyzer,
                        EnableAotAnalyzer: bodyOptions.EnableAotAnalyzer,
                        EnableSingleFileAnalyzer: bodyOptions.EnableSingleFileAnalyzer,
                        SeverityOptions: bodyOptions.SeverityOptions,
                        DiagnosticSuppressions: bodyOptions.DiagnosticSuppressions,
                        AssemblyAttributes: bodyOptions.AssemblyAttributes,
                        ModuleAttributes: bodyOptions.ModuleAttributes
                    )
                } else {
                    let mergedDirty = if bodyOptions.DirtyMembers is {} existing {
                        existing.Union(expandedFallbackDirty)
                    } else {
                        expandedFallbackDirty
                    }
                    BodyBindingOptions(
                        bodyOptions.Cache,
                        bodyOptions.DirtyTrees,
                        BaseProgram: bodyOptions.BaseProgram,
                        DirtyMembers: mergedDirty,
                        IsFork: bodyOptions.IsFork,
                        ReuseCounter: bodyOptions.ReuseCounter,
                        IsBodyOnlyDelta: false,
                        DirtyMembersOnly: false,
                        EnableTrimAnalyzer: bodyOptions.EnableTrimAnalyzer,
                        EnableAotAnalyzer: bodyOptions.EnableAotAnalyzer,
                        EnableSingleFileAnalyzer: bodyOptions.EnableSingleFileAnalyzer,
                        SeverityOptions: bodyOptions.SeverityOptions,
                        DiagnosticSuppressions: bodyOptions.DiagnosticSuppressions,
                        AssemblyAttributes: bodyOptions.AssemblyAttributes,
                        ModuleAttributes: bodyOptions.ModuleAttributes
                    )
                }
            } else {
                bodyOptions
            }
            CompilationMeasurements.Count("bodies.full-program-passes")
            let recordedBodyDiagnostics = ConcurrentDictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            let recordedBodyFailedCalls = if CallCandidateRecorder.IsEnabled {
                ConcurrentDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]](
                    ReferenceEqualityComparer.Instance
                )
            } else {
                default(ConcurrentDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]]?)
            }
            let parentScope = CreateBodyPassScope(
                globalScope,
                references,
                effectiveBodyOptions,
                recordedBodyDiagnostics,
                recordedBodyFailedCalls,
                speculative: false
            )
            let functionBodies = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
            let diagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
            let deltaRecorder = if !globalScope.HasNativeProtocols {
                DeltaSnapshotRecorder()
            } else {
                default(DeltaSnapshotRecorder?)
            }
            let callEffectRecorder = if deltaRecorder != nil {
                let rec = CallEffectQueryRecorder()
                parentScope.GetBindingServices().CallEffectQueryRecorder = rec
                rec
            } else {
                default(CallEffectQueryRecorder?)
            }
            let anonCache = parentScope.GetAnonymousTypeCache()
            let refDelCache = parentScope.GetSynthesizedRefDelegateCache()
            let adapterReg = parentScope.GetStructuralAdapterRegistry()
            let getSynthCount = () -> anonCache.Symbols.Count +
                refDelCache.Symbols.Count +
                adapterReg.Types.Count +
                adapterReg.MethodBodies.Count
            let sliceDiags = (start int32) -> {
                if diagnostics.Count <= start {
                    return ImmutableArray[Diagnostic].Empty
                }
                let slice = ImmutableArray.CreateBuilder[Diagnostic](diagnostics.Count - start)
                for var idx = start; idx < diagnostics.Count; idx++ {
                    slice.Add(diagnostics[idx])
                }
                return slice.MoveToImmutable()
            }
            let nativeBinder = Binder(parentScope, function: nil)
            RegisterNativeProtocolOperations(globalScope, parentScope)
            nativeBinder.CheckExplicitNativeProtocolConformance(globalScope.Structs)
            using let nativeProtocolBodyMemoScope = NativeProtocolSafety.EnterSharedBodyMemo(
                NativeProtocolSafety.CreateSharedBodyMemo()
            )
            for member in GetDeclaredBodyFunctions(globalScope) {
                let function = member.Function
                if function.Declaration?.Body != nil && HasInferredRichAnonymousReturn(function, parentScope) {
                    let diagStart = diagnostics.Count
                    let synthStart = getSynthCount()
                    functionBodies[function] = BindDeclaredFunctionBody(
                        parentScope,
                        function,
                        member.Owner,
                        diagnostics
                    )
                    deltaRecorder?.RecordMember(
                        function,
                        if member.Owner == nil {
                            MemberBindKind.TopLevelFunction
                        } else if function.IsStatic {
                            MemberBindKind.StructStaticMethod
                        } else {
                            MemberBindKind.StructMethod
                        },
                        sliceDiags(diagStart),
                        getSynthCount() > synthStart,
                        owner: member.Owner,
                        isInferredRichAnonymousReturn: true
                    )
                }
            }
            // Declarations, field initializers, and rich inferred returns are complete.
            // Workers cannot reach synthesis registries; dependent bodies retain their established order.
            let independentBodies = BindIndependentBodies(globalScope, parentScope, functionBodies, workBudget)
            for function in globalScope.Functions {
                if functionBodies.ContainsKey(function) {
                    continue
                }
                if independentBodies.TryGetValue(function, out var independent) {
                    let diagStart = diagnostics.Count
                    functionBodies.Add(function, independent.Body)
                    AppendBodyDiagnostics(diagnostics, independent.Diagnostics, function)
                    deltaRecorder?.RecordMember(
                        function,
                        MemberBindKind.TopLevelFunction,
                        sliceDiags(diagStart),
                        synthesized: false
                    )
                    continue
                }
                // Extern functions have no G# body to bind. We still register
                // a function body entry with an empty synthetic block so the
                // emitter's method-row planner produces a MethodDef handle.
                // Issue #6116: invalid body-less declarations also skip body
                // binding because declaration binding already reported GS0325.
                if function.IsExtern || function.Declaration?.Body == nil {
                    functionBodies.Add(
                        function,
                        BoundBlockStatement(function.Declaration, ImmutableArray[BoundStatement].Empty)
                    )
                    continue
                }
                let diagStart = diagnostics.Count
                let synthStart = getSynthCount()
                functionBodies.Add(function, BindDeclaredFunctionBody(parentScope, function, owner: nil, diagnostics))
                deltaRecorder?.RecordMember(
                    function,
                    MemberBindKind.TopLevelFunction,
                    sliceDiags(diagStart),
                    getSynthCount() > synthStart
                )
            }
            // Phase 3.B.3 sub-step 2b: bind class method bodies. Methods are not
            // in globalScope.Functions (they're addressed via the dot operator),
            // so we walk Structs explicitly here. globalScope is this method's
            // own non-nullable parameter, never reassigned above.
            if !bodyOptions.IsFork {
                for kv in parentScope.GetLatestRichAnonymousObjectPlans() {
                    globalScope.LatestRichAnonymousObjectPlans[kv.Key] = kv.Value
                }
            }
            for structSym in globalScope.Structs {
                if structSym.Methods.IsDefaultOrEmpty {
                    continue
                }
                for method in structSym.Methods {
                    if functionBodies.ContainsKey(method) {
                        continue
                    }
                    if independentBodies.TryGetValue(method, out var independent) {
                        let diagStart = diagnostics.Count
                        functionBodies.Add(method, independent.Body)
                        AppendBodyDiagnostics(diagnostics, independent.Diagnostics, method)
                        deltaRecorder?.RecordMember(
                            method,
                            MemberBindKind.StructMethod,
                            sliceDiags(diagStart),
                            synthesized: false,
                            owner: structSym
                        )
                        continue
                    }
                    if parentScope.GetLatestRichAnonymousObjectPlans().TryGetValue(structSym, out var richPlan) &&
                        richPlan.MethodBodies.TryGetValue(method, out var richBody) {
                        functionBodies[method] = richBody
                        continue
                    }
                    // Issue #987: abstract methods (a no-body `open func F() R;`)
                    // have no managed body — register an empty synthetic block so
                    // the emitter still mints a MethodDef handle (it writes an
                    // abstract virtual slot with no IL body) and skip body binding,
                    // which would otherwise dereference the null `Declaration.Body`
                    // and crash with GS9998 (the original ICE in issue #987).
                    // Issue #6116: bodyless non-abstract instance methods also
                    // skip body binding after declaration binding reports GS0325.
                    if method.IsAbstract || method.Declaration?.Body == nil {
                        functionBodies.Add(
                            method,
                            BoundBlockStatement(method.Declaration, ImmutableArray[BoundStatement].Empty)
                        )
                        continue
                    }
                    let diagStart = diagnostics.Count
                    let synthStart = getSynthCount()
                    functionBodies.Add(method, BindDeclaredFunctionBody(parentScope, method, structSym, diagnostics))
                    deltaRecorder?.RecordMember(
                        method,
                        MemberBindKind.StructMethod,
                        sliceDiags(diagStart),
                        getSynthCount() > synthStart,
                        owner: structSym
                    )
                }
            }
            // ADR-0085 / issue #726: bind default-interface-method bodies. An
            // interface method whose declaration carries a non-null Body is a
            // DIM; bind it through the same pipeline as a class method so the
            // resulting BoundBlockStatement is registered in functionBodies
            // (interpreter + emit both look it up by FunctionSymbol). Abstract
            // interface methods (no body) are skipped — they remain abstract
            // MethodDef rows in metadata and have no entry in functionBodies.
            for ifaceSym in globalScope.Interfaces {
                if ifaceSym.Methods.IsDefaultOrEmpty {
                    continue
                }
                for method in ifaceSym.Methods {
                    if method?.Declaration?.Body == nil {
                        continue
                    }
                    if functionBodies.ContainsKey(method) {
                        continue
                    }
                    let diagStart = diagnostics.Count
                    let synthStart = getSynthCount()
                    BindInterfaceMethodBody(parentScope, method, functionBodies, diagnostics)
                    deltaRecorder?.RecordMember(
                        method,
                        MemberBindKind.InterfaceMethod,
                        sliceDiags(diagStart),
                        getSynthCount() > synthStart
                    )
                }
            }
            // ADR-0089 / issue #755: bind default bodies on static-virtual
            // interface methods. The shape mirrors the DIM loop above but
            // walks StaticMethods. Abstract static-virtuals (no body) skip
            // body binding and leave only the abstract MethodDef row.
            for ifaceSym in globalScope.Interfaces {
                if ifaceSym.StaticMethods.IsDefaultOrEmpty {
                    continue
                }
                for method in ifaceSym.StaticMethods {
                    if method?.Declaration?.Body == nil {
                        continue
                    }
                    if functionBodies.ContainsKey(method) {
                        continue
                    }
                    let diagStart = diagnostics.Count
                    let synthStart = getSynthCount()
                    BindInterfaceMethodBody(parentScope, method, functionBodies, diagnostics)
                    deltaRecorder?.RecordMember(
                        method,
                        MemberBindKind.InterfaceStaticMethod,
                        sliceDiags(diagStart),
                        getSynthCount() > synthStart
                    )
                }
            }
            // Issue #1030 / #2293: bind default bodies on interface *property*
            // accessors (get_/set_), both static-virtual and ordinary instance
            // properties. This mirrors the default-interface-method loop above: a
            // default-bodied accessor (arrow `->` or block body) is a
            // non-abstract Virtual slot whose lowered body is registered in
            // functionBodies keyed by the accessor FunctionSymbol. Abstract
            // accessors (no body) are skipped and remain abstract MethodDef rows.
            for ifaceSym in globalScope.Interfaces {
                if ifaceSym.Properties.IsDefaultOrEmpty {
                    continue
                }
                for prop in ifaceSym.Properties {
                    if prop.GetterSymbol != nil && prop.GetterBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindInterfaceAccessorBody(
                            parentScope,
                            prop.GetterSymbol!!,
                            prop.GetterBodySyntax!!,
                            functionBodies,
                            diagnostics,
                            requireAllPathsReturn: true
                        )
                        deltaRecorder?.RecordMember(
                            prop.GetterSymbol!!,
                            MemberBindKind.InterfacePropertyGetter,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            property: prop
                        )
                    }
                    if prop.SetterSymbol != nil && prop.SetterBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindInterfaceAccessorBody(
                            parentScope,
                            prop.SetterSymbol!!,
                            prop.SetterBodySyntax!!,
                            functionBodies,
                            diagnostics,
                            requireAllPathsReturn: false
                        )
                        deltaRecorder?.RecordMember(
                            prop.SetterSymbol!!,
                            MemberBindKind.InterfacePropertySetter,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            property: prop
                        )
                    }
                }
            }
            for ifaceSym in globalScope.Interfaces {
                for ev in ifaceSym.Events {
                    if ev.AddMethodSymbol != nil && ev.AddBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindInterfaceAccessorBody(
                            parentScope,
                            ev.AddMethodSymbol!!,
                            ev.AddBodySyntax!!,
                            functionBodies,
                            diagnostics,
                            requireAllPathsReturn: false
                        )
                        deltaRecorder?.RecordMember(
                            ev.AddMethodSymbol!!,
                            MemberBindKind.InterfaceEventAdd,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            ev: ev
                        )
                    }
                    if ev.RemoveMethodSymbol != nil && ev.RemoveBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindInterfaceAccessorBody(
                            parentScope,
                            ev.RemoveMethodSymbol!!,
                            ev.RemoveBodySyntax!!,
                            functionBodies,
                            diagnostics,
                            requireAllPathsReturn: false
                        )
                        deltaRecorder?.RecordMember(
                            ev.RemoveMethodSymbol!!,
                            MemberBindKind.InterfaceEventRemove,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            ev: ev
                        )
                    }
                }
            }
            // ADR-0090 / issue #756: bind bodies on private interface helper
            // methods (both instance and static). Private helpers are required
            // to carry a body (GS0335 fires when the body is omitted), so a
            // missing body here is an already-diagnosed surface error — we
            // simply skip it rather than re-diagnose.
            for ifaceSym in globalScope.Interfaces {
                if !ifaceSym.PrivateMethods.IsDefaultOrEmpty {
                    for method in ifaceSym.PrivateMethods {
                        if method?.Declaration?.Body == nil {
                            continue
                        }
                        if functionBodies.ContainsKey(method) {
                            continue
                        }
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindInterfaceMethodBody(parentScope, method, functionBodies, diagnostics)
                        deltaRecorder?.RecordMember(
                            method,
                            MemberBindKind.InterfacePrivateMethod,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart
                        )
                    }
                }
                if !ifaceSym.StaticPrivateMethods.IsDefaultOrEmpty {
                    for method in ifaceSym.StaticPrivateMethods {
                        if method?.Declaration?.Body == nil {
                            continue
                        }
                        if functionBodies.ContainsKey(method) {
                            continue
                        }
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindInterfaceMethodBody(parentScope, method, functionBodies, diagnostics)
                        deltaRecorder?.RecordMember(
                            method,
                            MemberBindKind.InterfaceStaticPrivateMethod,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart
                        )
                    }
                }
            }
            // Issue #306: bind standalone user-defined constructor bodies. Like
            // instance methods, the constructor body sees `this`, the constructor
            // parameters, and the aggregate's fields (via bare names). The body is keyed
            // in functionBodies by the constructor's underlying FunctionSymbol.
            // ADR-0063 §9 / issue #2766: an aggregate may declare multiple init(...) constructors; each
            // body is bound independently.
            for structSym in globalScope.Structs {
                let byRefDiagStart = diagnostics.Count
                StatementBinder.ValidateByRefLikeStructInitialization(structSym, diagnostics)
                if diagnostics.Count > byRefDiagStart {
                    deltaRecorder?.RecordFixedPhaseDiagnostics(sliceDiags(byRefDiagStart))
                }
                if structSym.ExplicitConstructors.IsDefaultOrEmpty {
                    continue
                }
                for ctor in structSym.ExplicitConstructors {
                    // ADR-0065 §5: skip synthesized primary-ctor symbols; the
                    // emitter materializes their field-assignment body directly.
                    let ctorDeclaration ConstructorDeclarationSyntax? = ctor.Declaration
                    if ctor.IsSynthesizedFromPrimaryConstructor || ctorDeclaration == nil {
                        continue
                    }
                    let diagStart = diagnostics.Count
                    let synthStart = getSynthCount()
                    let ctorLoweredBody = BindBodyWithCache(
                        parentScope,
                        structSym.PackageName,
                        ctor.Function,
                        ctorDeclaration.Body,
                        ctorDeclaration.Body,
                        structSym,
                        allPathsReturnLocation: nil,
                        ctor,
                        diagnostics
                    )
                    functionBodies.Add(ctor.Function, ctorLoweredBody)
                    deltaRecorder?.RecordMember(
                        ctor.Function,
                        MemberBindKind.ExplicitConstructor,
                        sliceDiags(diagStart),
                        getSynthCount() > synthStart,
                        owner: structSym,
                        constructor: ctor
                    )
                }
            }
            // ADR-0068 / issue #698: bind class destructor (`deinit { … }`) bodies.
            // The body sees `this` and the class's fields (via bare names) — just
            // like an instance-method or constructor body. The emitter wraps the
            // bound body in `try { … } finally { base.Finalize(); }` directly in
            // IL, so we do not synthesize the wrapper here.
            for structSym in globalScope.Structs {
                let deinit DeinitSymbol? = structSym.Deinitializer
                if deinit == nil || deinit.Declaration == nil {
                    continue
                }
                let diagStart = diagnostics.Count
                let synthStart = getSynthCount()
                BindStructMemberBody(
                    parentScope,
                    deinit.Function,
                    deinit.Declaration.Body,
                    structSym,
                    functionBodies,
                    diagnostics
                )
                deltaRecorder?.RecordMember(
                    deinit.Function,
                    MemberBindKind.Deinitializer,
                    sliceDiags(diagStart),
                    getSynthCount() > synthStart,
                    owner: structSym
                )
            }
            // ADR-0051: bind computed property accessor bodies. These are analogous
            // to method bodies but hang off PropertySymbol.GetterSymbol/SetterSymbol.
            for structSym in globalScope.Structs {
                if !structSym.Properties.IsDefaultOrEmpty {
                    for prop in structSym.Properties {
                        if prop.IsAutoProperty {
                            continue
                        }
                        if prop.GetterSymbol != nil && prop.GetterBodySyntax != nil {
                            let diagStart = diagnostics.Count
                            let synthStart = getSynthCount()
                            BindStructMemberBody(
                                parentScope,
                                prop.GetterSymbol!!,
                                prop.GetterBodySyntax!!,
                                structSym,
                                functionBodies,
                                diagnostics,
                                prop.GetterBodySyntax!!.OpenBraceToken.Location
                            )
                            deltaRecorder?.RecordMember(
                                prop.GetterSymbol!!,
                                MemberBindKind.StructPropertyGetter,
                                sliceDiags(diagStart),
                                getSynthCount() > synthStart,
                                owner: structSym,
                                property: prop
                            )
                        }
                        if prop.SetterSymbol != nil && prop.SetterBodySyntax != nil {
                            let diagStart = diagnostics.Count
                            let synthStart = getSynthCount()
                            BindStructMemberBody(
                                parentScope,
                                prop.SetterSymbol!!,
                                prop.SetterBodySyntax!!,
                                structSym,
                                functionBodies,
                                diagnostics
                            )
                            deltaRecorder?.RecordMember(
                                prop.SetterSymbol!!,
                                MemberBindKind.StructPropertySetter,
                                sliceDiags(diagStart),
                                getSynthCount() > synthStart,
                                owner: structSym,
                                property: prop
                            )
                        }
                    }
                }
                // ADR-0052: bind explicit event accessor bodies (add/remove/raise).
                if !structSym.Events.IsDefaultOrEmpty {
                    for ev in structSym.Events {
                        if ev.IsFieldLike {
                            continue
                        }
                        if ev.AddMethodSymbol != nil && ev.AddBodySyntax != nil {
                            let diagStart = diagnostics.Count
                            let synthStart = getSynthCount()
                            BindStructMemberBody(
                                parentScope,
                                ev.AddMethodSymbol!!,
                                ev.AddBodySyntax!!,
                                structSym,
                                functionBodies,
                                diagnostics
                            )
                            deltaRecorder?.RecordMember(
                                ev.AddMethodSymbol!!,
                                MemberBindKind.StructEventAdd,
                                sliceDiags(diagStart),
                                getSynthCount() > synthStart,
                                owner: structSym,
                                ev: ev
                            )
                        }
                        if ev.RemoveMethodSymbol != nil && ev.RemoveBodySyntax != nil {
                            let diagStart = diagnostics.Count
                            let synthStart = getSynthCount()
                            BindStructMemberBody(
                                parentScope,
                                ev.RemoveMethodSymbol!!,
                                ev.RemoveBodySyntax!!,
                                structSym,
                                functionBodies,
                                diagnostics
                            )
                            deltaRecorder?.RecordMember(
                                ev.RemoveMethodSymbol!!,
                                MemberBindKind.StructEventRemove,
                                sliceDiags(diagStart),
                                getSynthCount() > synthStart,
                                owner: structSym,
                                ev: ev
                            )
                        }
                        // Issue #257: bind raise accessor body.
                        if ev.RaiseMethodSymbol != nil && ev.RaiseBodySyntax != nil {
                            let diagStart = diagnostics.Count
                            let synthStart = getSynthCount()
                            BindStructMemberBody(
                                parentScope,
                                ev.RaiseMethodSymbol!!,
                                ev.RaiseBodySyntax!!,
                                structSym,
                                functionBodies,
                                diagnostics
                            )
                            deltaRecorder?.RecordMember(
                                ev.RaiseMethodSymbol!!,
                                MemberBindKind.StructEventRaise,
                                sliceDiags(diagStart),
                                getSynthCount() > synthStart,
                                owner: structSym,
                                ev: ev
                            )
                        }
                    }
                }
            }
            // Issue #263: bind static property accessor bodies declared in `shared` blocks.
            for structSym in globalScope.Structs {
                if structSym.StaticProperties.IsDefaultOrEmpty {
                    continue
                }
                for prop in structSym.StaticProperties {
                    if prop.IsAutoProperty {
                        continue
                    }
                    if prop.GetterSymbol != nil && prop.GetterBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindStructMemberBody(
                            parentScope,
                            prop.GetterSymbol!!,
                            prop.GetterBodySyntax!!,
                            structSym,
                            functionBodies,
                            diagnostics,
                            prop.GetterBodySyntax!!.OpenBraceToken.Location
                        )
                        deltaRecorder?.RecordMember(
                            prop.GetterSymbol!!,
                            MemberBindKind.StructStaticPropertyGetter,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            owner: structSym,
                            property: prop
                        )
                    }
                    if prop.SetterSymbol != nil && prop.SetterBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindStructMemberBody(
                            parentScope,
                            prop.SetterSymbol!!,
                            prop.SetterBodySyntax!!,
                            structSym,
                            functionBodies,
                            diagnostics
                        )
                        deltaRecorder?.RecordMember(
                            prop.SetterSymbol!!,
                            MemberBindKind.StructStaticPropertySetter,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            owner: structSym,
                            property: prop
                        )
                    }
                }
            }
            // Issue #263: bind static event accessor bodies declared in `shared` blocks.
            for structSym in globalScope.Structs {
                if structSym.StaticEvents.IsDefaultOrEmpty {
                    continue
                }
                for ev in structSym.StaticEvents {
                    if ev.IsFieldLike {
                        continue
                    }
                    if ev.AddMethodSymbol != nil && ev.AddBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindStructMemberBody(
                            parentScope,
                            ev.AddMethodSymbol!!,
                            ev.AddBodySyntax!!,
                            structSym,
                            functionBodies,
                            diagnostics
                        )
                        deltaRecorder?.RecordMember(
                            ev.AddMethodSymbol!!,
                            MemberBindKind.StructStaticEventAdd,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            owner: structSym,
                            ev: ev
                        )
                    }
                    if ev.RemoveMethodSymbol != nil && ev.RemoveBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindStructMemberBody(
                            parentScope,
                            ev.RemoveMethodSymbol!!,
                            ev.RemoveBodySyntax!!,
                            structSym,
                            functionBodies,
                            diagnostics
                        )
                        deltaRecorder?.RecordMember(
                            ev.RemoveMethodSymbol!!,
                            MemberBindKind.StructStaticEventRemove,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            owner: structSym,
                            ev: ev
                        )
                    }
                    // Issue #257: bind raise accessor body for static events.
                    if ev.RaiseMethodSymbol != nil && ev.RaiseBodySyntax != nil {
                        let diagStart = diagnostics.Count
                        let synthStart = getSynthCount()
                        BindStructMemberBody(
                            parentScope,
                            ev.RaiseMethodSymbol!!,
                            ev.RaiseBodySyntax!!,
                            structSym,
                            functionBodies,
                            diagnostics
                        )
                        deltaRecorder?.RecordMember(
                            ev.RaiseMethodSymbol!!,
                            MemberBindKind.StructStaticEventRaise,
                            sliceDiags(diagStart),
                            getSynthCount() > synthStart,
                            owner: structSym,
                            ev: ev
                        )
                    }
                }
            }
            // ADR-0053 Phase D: bind static method bodies declared in `shared` blocks.
            for structSym in globalScope.Structs {
                if structSym.StaticMethods.IsDefaultOrEmpty {
                    continue
                }
                for method in structSym.StaticMethods {
                    if method.Declaration == nil {
                        continue
                    }
                    // Issue #4234: an `@ExtensionOwner`-routed extension function
                    // (DeclarationBinder.Functions.cs) is added to
                    // `structSym.StaticMethods` purely so the emitter hosts its
                    // MethodDef here instead of the package's `<Program>` — it is
                    // still a genuine top-level declaration, registered (and
                    // already body-bound, with no `structSym` lowering context,
                    // which it does not need) through the ordinary
                    // `globalScope.Functions` loop above via
                    // `scope.TryDeclareExtensionFunction`. Binding it again here
                    // would both waste work and throw on the second
                    // `functionBodies.Add` for the same key.
                    if method.IsExtension {
                        continue
                    }
                    if functionBodies.ContainsKey(method) {
                        continue
                    }
                    if independentBodies.TryGetValue(method, out var independent) {
                        let diagStart = diagnostics.Count
                        functionBodies.Add(method, independent.Body)
                        AppendBodyDiagnostics(diagnostics, independent.Diagnostics, method)
                        deltaRecorder?.RecordMember(
                            method,
                            MemberBindKind.StructStaticMethod,
                            sliceDiags(diagStart),
                            synthesized: false,
                            owner: structSym
                        )
                        continue
                    }
                    // ADR-0086 / issue #1203: a bodyless `shared`-block method (a
                    // static `@DllImport` P/Invoke extern) has no managed body to
                    // bind. Register an empty synthetic block so the emitter still
                    // mints a MethodDef handle (it routes P/Invokes through the
                    // ImplMap path and writes no IL body) and skip body binding,
                    // which would otherwise dereference the null `Declaration.Body`
                    // and crash with GS9998 (the static-path analogue of issue #987).
                    if method.Declaration!!.Body == nil {
                        functionBodies.Add(
                            method,
                            BoundBlockStatement(method.Declaration, ImmutableArray[BoundStatement].Empty)
                        )
                        continue
                    }
                    let diagStart = diagnostics.Count
                    let synthStart = getSynthCount()
                    BindStructMethodBody(parentScope, method, structSym, functionBodies, diagnostics)
                    deltaRecorder?.RecordMember(
                        method,
                        MemberBindKind.StructStaticMethod,
                        sliceDiags(diagStart),
                        getSynthCount() > synthStart,
                        owner: structSym
                    )
                }
            }
            // ADR-0140 / issue #2131: bind `shared { init { … } }` static-initializer
            // blocks. Their statements run in the type's `.cctor` after the
            // static-field initializers. Bound in a static context whose owner is
            // the enclosing type so bare static-member names resolve (and are
            // assignable), then lowered once and stored on the type symbol.
            for structSym in globalScope.Structs {
                let staticInitDiagStart = diagnostics.Count
                BindStaticInitializerBlocks(parentScope, structSym, diagnostics)
                if diagnostics.Count > staticInitDiagStart {
                    deltaRecorder?.RecordFixedPhaseDiagnostics(sliceDiags(staticInitDiagStart))
                }
            }
            let topLevelDiagStart = diagnostics.Count
            let unloweredTopLevel = BoundBlockStatement(nil, globalScope.Statements)
            let topLevelRelocator = if bodyOptions.IsFork {
                SymbolMemberOverlayContext.Active?.TopLevelDiagnosticRelocator
            } else {
                default(((Diagnostic) -> Diagnostic?)?)
            }
            let topLevelFeatureDiagnostics = DiagnosticBag()
            CompilerFeatureRequiredAnalyzer.AnalyzeStatement(
                unloweredTopLevel,
                unloweredTopLevel.Syntax,
                diagnostics,
                topLevelFeatureDiagnostics,
                references
            )
            if topLevelRelocator != nil {
                diagnostics.AddRange(
                    topLevelFeatureDiagnostics.Select((d Diagnostic) -> topLevelRelocator.Invoke(d) ?? d)
                )
            } else {
                diagnostics.AddRange(topLevelFeatureDiagnostics.ToImmutableArray())
            }
            var statement = Lowerer.Lower(unloweredTopLevel, references)
            let topLevelEscapeDiagnostics = DiagnosticBag()
            StatementBinder.ValidateByRefLikeEscapes(
                statement.PreEmitAnalysisBody ?? statement,
                globalScope.EntryPoint,
                topLevelEscapeDiagnostics
            )
            if topLevelRelocator != nil {
                diagnostics.AddRange(
                    topLevelEscapeDiagnostics.Select((d Diagnostic) -> topLevelRelocator.Invoke(d) ?? d)
                )
            } else {
                diagnostics.AddRange(topLevelEscapeDiagnostics.ToImmutableArray())
            }
            let recordedTopLevelDiags = sliceDiags(topLevelDiagStart)
            // If the entry point is the synthesized top-level function, its body is
            // the lowered top-level statements block. Register it under EntryPoint so
            // the emitter sees a uniform "Functions[EntryPoint]" view.
            if globalScope.EntryPoint != nil && globalScope.EntryPoint.Declaration == nil {
                functionBodies[globalScope.EntryPoint] = statement
            }
            // #191: surface user-declared top-level var/let/const so the emitter can
            // round-trip them as CLR static fields on <Program>. Filter out
            // compiler-synthesized temps (e.g. tuple-destructuring "<>m_..." vars)
            // by the C#-style "<>" name prefix — those remain local-slot scoped.
            let globals = globalScope
                .Variables
                .OfType[GlobalVariableSymbol]()
                .Where((g GlobalVariableSymbol) -> !g.Name.StartsWith("<>"))
                .ToImmutableArray()
            NativeProtocolOperations.Complete(parentScope, nativeBinder.Diagnostics)
            if !bodyOptions.IsFork {
                globalScope.StructuralAdapters.CollectedProtocolCoverage = NativeProtocolOperations.CaptureCoverage(
                    parentScope.GetStructuralAdapterRegistry()
                )
            }
            if parentScope.GetStructuralAdapterRegistry().ProtocolCoverageFailed {
                nativeBinder.Diagnostics.ReportNativeProtocol(
                    globalScope.Interfaces.FirstOrDefault()?.Declaration.Location ?? default(TextLocation),
                    "native insertion coverage did not reach a stable finite closure"
                )
            }
            let recordedNativeDiags = nativeBinder.Diagnostics.ToImmutableArray()
            diagnostics.AddRange(recordedNativeDiags)
            for pair in parentScope.GetStructuralAdapterRegistry().MethodBodies {
                functionBodies[pair.Key] = pair.Value
            }
            // Issue #2224: union the anonymous-class types synthesized while
            // binding top-level statements (globalScope.AnonymousTypes) with
            // those synthesized while binding function/method bodies just above
            // (parentScope's own AnonymousTypeCache — a fresh scope chain
            // derived from globalScope, so it has its own cache instance) into
            // BoundProgram.Structs. Everything downstream (TypeDef planning,
            // field rows, the data-class Equals/GetHashCode/ToString/ctor
            // synthesizer) drives entirely off BoundProgram.Structs, so no
            // further emitter changes are needed to give each synthesized shape
            // a real CLR type.
            // Issue #5281: the body pass continues the declaration pass's cache, so its symbols
            // already include globalScope.AnonymousTypes; add each type exactly once, in creation order.
            let anonymousTypes = List[StructSymbol](globalScope.AnonymousTypes)
            let seenAnonymous = HashSet[StructSymbol](ReferenceEqualityComparer.Instance)
            for anonymous in globalScope.AnonymousTypes {
                seenAnonymous.Add(anonymous)
            }
            for anonymous in parentScope.GetAnonymousTypeCache().Symbols {
                if seenAnonymous.Add(anonymous) {
                    anonymousTypes.Add(anonymous)
                }
            }
            let allStructs = globalScope
                .Structs
                .AddRange(anonymousTypes)
                .AddRange(parentScope.GetStructuralAdapterRegistry().Types)
            // ADR-0169: guarantee a syntax anchor on every dispatchable bound node
            // the program exposes. Construction sites and the bind dispatchers
            // anchor most nodes precisely; nodes synthesized during binding or
            // per-member lowering inherit the nearest anchored ancestor here.
            for (function, body) in functionBodies {
                if effectiveBodyOptions.BaseProgram is {} baseProgram &&
                    baseProgram.Functions.TryGetValue(function, out var baseBody) &&
                    object.ReferenceEquals(baseBody, body) {
                    continue
                }
                SyntaxAnchoringWalker.Anchor(body, function.Declaration)
            }
            // The synthesized top-level block has no syntax of its own; anchor it
            // (and any synthesized statements inside it) at the first top-level
            // statement that has one. A program with no top-level statements keeps
            // the empty synthetic block unanchored — there is nothing to point at.
            SyntaxAnchoringWalker.Anchor(
                statement,
                statement.Statements.FirstOrDefault((s BoundStatement) -> s.Syntax != nil)?.Syntax
            )
            // ADR-0174 D4: infer which functions suspend, retype the calls to them,
            // and complete those calls (implicit await / blocking root bridge).
            // Runs after every body is bound and anchored, so the fixed point sees
            // the whole call graph; the entry point's body is one of the bodies.
            using let analysisPhase = CompilationMeasurements.BeginPhase("bodies.whole-program-analyses")
            CompilationMeasurements.Count("bodies.whole-program-analyzer-sweeps")
            let entryBodyWasTheStatementBlock = globalScope.EntryPoint is {} entryBefore &&
                functionBodies.TryGetValue(entryBefore, out var entryBodyBefore) &&
                object.ReferenceEquals(entryBodyBefore, statement)
            // The root scope already fell back to ReferenceResolver.Default() when
            // the caller passed none; inference must see the same references the
            // bodies were bound against, or a references-less compilation would
            // bind channel operations yet never colour the functions around them.
            let inferenceBinders = Dictionary[FunctionSymbol, Binder]()
            let suspensionDiagStart = diagnostics.Count
            let newlySuspending = SuspensionInference.Run(
                functionBodies,
                globalScope.EntryPoint,
                parentScope.References,
                diagnostics,
                (container FunctionSymbol, group BoundMethodGroupExpression) -> {
                    if !inferenceBinders.TryGetValue(container, out var inferenceBinder) {
                        inferenceBinder = Binder(parentScope, container)
                        inferenceBinders.Add(container, inferenceBinder)
                    }
                    return inferenceBinder.Lambdas.CreateUserMethodGroupAdapter(group)
                },
                allStructs,
                globalScope.Interfaces
            )
            let recordedSuspensionDiags = sliceDiags(suspensionDiagStart)
            var hasAnySuspending = !newlySuspending.IsEmpty
            if !hasAnySuspending && deltaRecorder != nil {
                for fn in functionBodies.Keys {
                    if fn.IsSuspending {
                        hasAnySuspending = true
                        break
                    }
                }
            }
            let orderedFunctions = BoundProgramOrder.SortFunctions(functionBodies.ToImmutable())
            // ADR-0174 D10 / GS0562: batching a rendezvous channel is correct and
            // pointless. Reported here, over the bound bodies, because the question
            // is about the receiver's declaration rather than the call.
            let rendezvousPerBody = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            RendezvousBatchAnalyzer.Run(
                orderedFunctions,
                diagnostics,
                if deltaRecorder != nil {
                    rendezvousPerBody
                } else {
                    default(Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]]?)
                }
            )
            nativeProtocolBodyMemoScope.Dispose()
            let managedReferenceDiagnostics = DiagnosticBag()
            for named in globalScope.Delegates {
                let location = named.Declaration?.Location ?? default(TextLocation)
                NativeProtocolSafety.ValidateStorageType(named, location, managedReferenceDiagnostics)
                if named.Accessibility == Accessibility.Public {
                    NativeProtocolSafety.ValidatePublicContractType(named, location, managedReferenceDiagnostics)
                }
            }
            let delegateManagedRefCount = managedReferenceDiagnostics.Count
            let managedRefPerBody = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            let managedRefNonBody = List[Diagnostic]()
            ManagedReferenceSafetyAnalyzer.Analyze(
                functionBodies,
                orderedFunctions,
                allStructs,
                globalScope.Interfaces,
                managedReferenceDiagnostics,
                if deltaRecorder != nil {
                    managedRefPerBody
                } else {
                    default(Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]]?)
                },
                if deltaRecorder != nil { managedRefNonBody } else { default(List[Diagnostic]?) },
                out var hasRequiredCtorPathCheck
            )
            diagnostics.AddRange(managedReferenceDiagnostics.ToImmutableArray())
            analysisPhase?.Dispose()
            if entryBodyWasTheStatementBlock &&
                functionBodies.TryGetValue(globalScope.EntryPoint!!, out var inferredEntryBody) {
                // The synthesized top-level block IS the entry point's body; a user
                // `func Main()` keeps its own body and the (empty) statement block.
                statement = inferredEntryBody
            }
            let receiverPerBody = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            ReadonlyReceiverDiagnostics.Analyze(
                functionBodies,
                statement,
                diagnostics,
                if deltaRecorder != nil {
                    receiverPerBody
                } else {
                    default(Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]]?)
                }
            )
            let refStructPerBody = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            let refStructNonBody = List[Diagnostic]()
            RefStructAsyncLivenessAnalyzer.AnalyzeProgram(
                orderedFunctions,
                statement,
                allStructs,
                globalScope.Interfaces,
                diagnostics,
                parentScope.References,
                if deltaRecorder != nil {
                    refStructPerBody
                } else {
                    default(Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]]?)
                },
                if deltaRecorder != nil { refStructNonBody } else { default(List[Diagnostic]?) }
            )
            let featureDiagnostics = DiagnosticBag()
            CompilerFeatureRequiredAnalyzer.AnalyzeDeclarationInitializers(
                allStructs,
                globalScope.Interfaces,
                diagnostics,
                featureDiagnostics
            )
            let recordedFeatureDeclDiags = featureDiagnostics.ToImmutableArray()
            diagnostics.AddRange(recordedFeatureDeclDiags)
            // Issue #3501 A2: union the ref-kind delegates synthesized while
            // binding top-level statements (already in globalScope.Delegates via
            // BindGlobalScope) with those synthesized while binding
            // function/method bodies just above (parentScope's own cache — a
            // fresh scope chain, mirroring the anonymous-type union above).
            let allDelegates = globalScope.Delegates.AddRange(
                parentScope
                    .GetSynthesizedRefDelegateCache()
                    .Symbols
                    .Where((d DelegateTypeSymbol) -> !globalScope.Delegates.Contains(d))
            )
            let immutableFunctions = functionBodies.ToImmutable()
            if bodyOptions.Cache != nil && !(workBudget?.CancellationToken.IsCancellationRequested ?? false) {
                bodyOptions.Cache.RetainOnlyMembers(immutableFunctions)
            }
            let hasUncapturedReuse = callEffectRecorder?.HasUncapturedReuse == true
            let callEffectSnapshot = if callEffectRecorder != nil && !hasUncapturedReuse {
                let reusedFromBase = callEffectRecorder.CopyReusedFromBase()
                if reusedFromBase.Count > 0 {
                    if effectiveBodyOptions.BaseProgram?.DeltaSnapshot is {} prevDelta {
                        prevDelta.CallEffects.CarryForwardForReusedBodies(reusedFromBase, callEffectRecorder)
                    } else {
                        default(CallEffectDependencySnapshot?)
                    }
                } else {
                    callEffectRecorder.ToSnapshot()
                }
            } else {
                default(CallEffectDependencySnapshot?)
            }
            let deltaSnapshot = if deltaRecorder is {} recorder &&
                delegateManagedRefCount == 0 &&
                callEffectSnapshot != nil {
                recorder.Build(
                    recordedTopLevelDiags,
                    recordedNativeDiags,
                    hasAnySuspending,
                    recordedSuspensionDiags,
                    rendezvousPerBody,
                    managedRefPerBody,
                    managedRefNonBody,
                    refStructPerBody,
                    refStructNonBody,
                    recordedFeatureDeclDiags,
                    recordedBodyFailedCalls,
                    hasRequiredCtorPathCheck,
                    callEffectSnapshot,
                    receiverPerBody
                )
            } else {
                default(IncrementalDeltaSnapshot?)
            }
            let bodyPassAnonCache = if anonCache.Symbols.Count > (globalScope.AnonymousTypeCache?.Symbols.Count ?? 0) {
                anonCache.CreateBodyPassCopy()
            } else {
                default(AnonymousTypeCache?)
            }
            let bodyPassRefDelCache = if refDelCache
                .Symbols
                .Count > (globalScope.RefDelegateCache?.Symbols.Count ?? 0) {
                refDelCache.CreateSpeculativeCopy()
            } else {
                default(SynthesizedRefDelegateCache?)
            }
            return BoundProgram(
                globalScope.Package,
                globalScope.Packages,
                diagnostics.ToImmutable(),
                immutableFunctions,
                globalScope.EntryPoint,
                statement,
                allStructs,
                globalScope.Interfaces,
                globalScope.Enums,
                globals,
                allDelegates
            ){
                OrderedFunctions = orderedFunctions,
                BodyDiagnostics = recordedBodyDiagnostics,
                InterceptionUseSites = RetainInterceptionUseSites(parentScope, immutableFunctions),
                BodyFailedCalls = recordedBodyFailedCalls,
                RecordedMemberGroups = CallCandidateRecorder.IsEnabled,
                BodyPassAnonymousTypeCache = bodyPassAnonCache,
                BodyPassRefDelegateCache = bodyPassRefDelCache,
                DeltaSnapshot = deltaSnapshot,
                Imports = globalScope.Imports,
                FriendAssemblies = globalScope.FriendAssemblies,
                AssemblyAttributes = globalScope.AssemblyAttributes,
                ModuleAttributes = globalScope.ModuleAttributes,
                ConsumerAssemblyName = parentScope.ConsumerAssemblyName,
                HasExplicitConsumerAssemblyName = parentScope.HasExplicitConsumerAssemblyName,
                NativeProtocols = NativeProtocolCompilationPlan(
                    parentScope.GetStructuralAdapterRegistry().ProtocolOperations.ToImmutableDictionary(),
                    parentScope.GetStructuralAdapterRegistry().ImportedProtocolEntries.ToImmutableArray()
                )
            }
        }

        private func CreateUseSiteContexts(
            structs IEnumerable[StructSymbol],
            interfaces IEnumerable[InterfaceSymbol],
            functions IEnumerable[FunctionSymbol],
            delegates IEnumerable[DelegateTypeSymbol],
            enums IEnumerable[EnumSymbol],
            variables IEnumerable[VariableSymbol]
        ) Dictionary[SyntaxNode, Symbol] {
            let contexts = Dictionary[SyntaxNode, Symbol](ReferenceEqualityComparer.Instance)
            for owner in structs {
                if owner.Declaration is {} syntax {
                    contexts[syntax] = owner
                }
                for member in owner.GetDeclaredInstanceMethods().AddRange(owner.StaticMethods) {
                    if member.Declaration is {} syntax {
                        contexts[syntax] = member
                    }
                }
                for property in owner.Properties.AddRange(owner.StaticProperties) {
                    if property.Declaration is {} syntax {
                        contexts[syntax] = property
                    }
                }
                for eventSymbol in owner.Events.AddRange(owner.StaticEvents) {
                    if eventSymbol.Declaration is {} syntax {
                        contexts[syntax] = eventSymbol
                    }
                }
                for field in owner.Fields.AddRange(owner.StaticFields).AddRange(owner.ConstFields) {
                    if field.Declaration is {} syntax {
                        contexts[syntax] = field
                    }
                }
                for constructor in owner.ExplicitConstructors {
                    if constructor.Declaration is {} syntax {
                        contexts[syntax] = constructor.Function
                    }
                }
            }
            for member in functions {
                if member.Declaration is {} syntax {
                    contexts[syntax] = member
                }
            }
            for owner in interfaces {
                if owner.Declaration is {} syntax {
                    contexts[syntax] = owner
                }
                for member in owner
                    .Methods
                    .AddRange(owner.StaticMethods)
                    .AddRange(owner.PrivateMethods)
                    .AddRange(owner.StaticPrivateMethods) {
                    if member.Declaration is {} syntax {
                        contexts[syntax] = member
                    }
                }
                for eventSymbol in owner.Events {
                    if eventSymbol.Declaration is {} syntax {
                        contexts[syntax] = eventSymbol
                    }
                }
                for field in owner.StaticFields.AddRange(owner.ConstFields) {
                    if field.Declaration is {} syntax {
                        contexts[syntax] = field
                    }
                }
                for property in owner.Properties {
                    if property.Declaration is {} syntax {
                        contexts[syntax] = property
                    }
                }
            }
            for member in delegates {
                if member.Declaration is {} syntax {
                    contexts[syntax] = member
                }
            }
            for owner in enums {
                contexts[owner.Declaration] = owner
                for member in owner.Members {
                    if member.Declaration is {} syntax {
                        contexts[syntax] = member
                    }
                }
            }
            for variable in variables {
                if variable.DeclaringSyntax is {} syntax {
                    contexts[syntax] = variable
                }
            }
            CompilationMeasurements.Count("binding.use-site-context-entries", int64(contexts.Count))
            return contexts
        }

        private func RetainInterceptionUseSites(
            bodyScope BoundScope,
            functions ImmutableDictionary[FunctionSymbol, BoundBlockStatement]
        ) IReadOnlyDictionary[FunctionSymbol, ImmutableArray[InterceptionUseSite]]? {
            let recorded = bodyScope.GetBindingServices().RecordedInterceptionUseSites
            if recorded == nil {
                return nil
            }
            for entry in recorded {
                if !functions.ContainsKey(entry.Key) || entry.Value.IsDefaultOrEmpty {
                    recorded.TryRemove(entry.Key, out _)
                }
            }
            return recorded
        }

        // The scope chain of a body pass over [`globalScope`](paramref): the declarations, the
        // synthesis registries that the declaration pass started, and the body-binding options. A
        // speculative pass (ADR-0227 D4, issue #6128) gets copies of every registry, so it cannot
        // change the compilation that it binds against.
        private func CreateBodyPassScope(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            bodyOptions BodyBindingOptions,
            recordedBodyDiagnostics ConcurrentDictionary[FunctionSymbol, ImmutableArray[Diagnostic]]?,
            recordedBodyFailedCalls ConcurrentDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]]?,
            speculative bool,
            includeVariables bool = true
        ) BoundScope {
            let effectiveRefs = references ?? globalScope?.References
            let parentScope = if globalScope != nil && includeVariables {
                let sharedDeclScope = globalScope.GetOrCreateCachedBodyParentScope(
                    effectiveRefs,
                    () -> CreateParentScope(
                        globalScope,
                        effectiveRefs,
                        preprocessorSymbols: globalScope.PreprocessorSymbols,
                        preserveLatestImportSyntaxTrees: true,
                        includeVariables: true
                    )
                )
                sharedDeclScope.CreateBodyPassBoundaryScope()
            } else {
                CreateParentScope(
                    globalScope,
                    effectiveRefs,
                    preprocessorSymbols: globalScope?.PreprocessorSymbols,
                    preserveLatestImportSyntaxTrees: true,
                    includeVariables: includeVariables
                )
            }
            parentScope.GetBindingServices().AttributeUseSiteOptions = bodyOptions
            parentScope
                .GetBindingServices()
                .AttributeUseSiteContextTable = Lazy[Dictionary[SyntaxNode, Symbol]](
                    () -> CreateUseSiteContexts(
                        globalScope.Structs,
                        globalScope.Interfaces,
                        globalScope.Functions,
                        globalScope.Delegates,
                        globalScope.Enums,
                        globalScope.Variables
                    )
                )
            if globalScope.InterceptorFunctions.IsDefault {
                let services = parentScope.GetBindingServices()
                services.SetInterceptors(
                    InvocationInterceptorLowerer.CandidateFunctions(
                        services.AttributeUseSiteContexts.Values.OfType[FunctionSymbol]()
                    )
                )
                // #6765: a rediscovered set is a bound fact of this scope, so record it. `IsDefault`
                // then means "never bound" rather than "forked", which the body-local gate relies on.
                globalScope.InterceptorFunctions = services.AttributeUseSiteInterceptors
                globalScope.InterceptorIndex = services.InterceptorIndex
            } else {
                let services = parentScope.GetBindingServices()
                services.AttributeUseSiteInterceptors = globalScope.InterceptorFunctions
                services.InterceptorIndex = globalScope.InterceptorIndex
                services.InterceptorsInitialized = true
            }
            parentScope.GetBindingServices().AttributeUseSiteAssemblyAttributes = globalScope.AssemblyAttributes
            parentScope.GetBindingServices().AttributeUseSiteModuleAttributes = globalScope.ModuleAttributes
            if !globalScope.HasNativeProtocols {
                parentScope.GetBindingServices().BodyBindingOptions = bodyOptions
            }
            // ADR-0227 D4 (issue #6128): the diagnostics of each member body, for the body-local
            // check of the diagnostic-delta gate.
            var recordedInterceptionSites ConcurrentDictionary[FunctionSymbol, ImmutableArray[InterceptionUseSite]]?
            if !parentScope.GetBindingServices().AttributeUseSiteInterceptors.IsDefaultOrEmpty {
                recordedInterceptionSites = ConcurrentDictionary[FunctionSymbol, ImmutableArray[InterceptionUseSite]](
                    ReferenceEqualityComparer.Instance
                )
                if bodyOptions.BaseProgram?.InterceptionUseSites is {} previousSites {
                    for entry in previousSites {
                        recordedInterceptionSites[entry.Key] = entry.Value
                    }
                }
            }
            parentScope.GetBindingServices().RecordedInterceptionUseSites = recordedInterceptionSites
            // ADR-0227 D4 (issue #6128): the diagnostics of each member body, for the body-local
            // check of the diagnostic-delta gate.
            parentScope.GetBindingServices().RecordedBodyDiagnostics = recordedBodyDiagnostics
            parentScope.GetBindingServices().RecordedBodyFailedCalls = recordedBodyFailedCalls
            // Issue #3501 A2: reuse the global-scope pass's ref-kind delegate
            // cache on this pass's scope chain, so a shape spelled in a
            // declaration's type clause and the same shape appearing inside a
            // method body resolve to ONE synthesized delegate symbol.
            // Copy the declaration pass's ref-kind delegate cache for every body pass so body-time
            // synthesis never mutates globalScope.RefDelegateCache or contaminates later forks (#6269).
            // Do not seed body-pass caches from baseProgram (#6269): bodies that synthesize anonymous types
            // or ref-kind delegates re-bind in deterministic fresh-bind order so ordinals stay exact.
            if globalScope?.RefDelegateCache != nil {
                parentScope.InstallSynthesizedRefDelegateCache(globalScope.RefDelegateCache!!.CreateSpeculativeCopy())
            }
            // Issue #5281: continue the declaration pass's anonymous-type cache so a shape
            // used at top level and in a body is ONE type and no two types share a name.
            if globalScope?.AnonymousTypeCache != nil {
                parentScope.InstallAnonymousTypeCache(globalScope.AnonymousTypeCache!!.CreateBodyPassCopy())
            }
            // ADR-0146 / issue #2243: rehydrate the rich anonymous-object literal →
            // synthesized-class map onto this pass's scope chain so a literal
            // inside a function or method body binds to its synthesized class (the
            // map was built while binding the global scope, on a scope chain that
            // is not reused here).
            if globalScope?.RichAnonymousClassMap != nil && globalScope.RichAnonymousClassMap.Count > 0 {
                let richMap = parentScope.GetRichAnonymousClassMap()
                for kv in globalScope.RichAnonymousClassMap {
                    richMap[kv.Key] = kv.Value
                }
            }
            if globalScope?.RichAnonymousObjectPlans != nil && globalScope.RichAnonymousObjectPlans.Count > 0 {
                let richPlans = parentScope.GetRichAnonymousObjectPlans()
                for kv in globalScope.RichAnonymousObjectPlans {
                    richPlans[kv.Key] = kv.Value
                }
            }
            if globalScope?.LatestRichAnonymousObjectPlans != nil &&
                globalScope.LatestRichAnonymousObjectPlans.Count > 0 {
                let latestRichPlans = parentScope.GetLatestRichAnonymousObjectPlans()
                for kv in globalScope.LatestRichAnonymousObjectPlans {
                    latestRichPlans[kv.Key] = kv.Value
                }
            }
            if globalScope?.StructuralAdapters != nil {
                let adapters = parentScope.GetStructuralAdapterRegistry()
                adapters.ProtocolCoverage = globalScope.StructuralAdapters.ProtocolCoverage
                adapters.ProtocolCoverageFailed = globalScope.StructuralAdapters.ProtocolCoverageFailed
                adapters.Counter = Math.Max(adapters.Counter, globalScope.StructuralAdapters.Counter)
                adapters.Types.AddRange(globalScope.StructuralAdapters.Types)
                adapters.ProtocolEntries.AddRange(globalScope.StructuralAdapters.ProtocolEntries)
                adapters.ImportedProtocolEntries.AddRange(globalScope.StructuralAdapters.ImportedProtocolEntries)
                adapters.ProtocolQueries.AddRange(globalScope.StructuralAdapters.ProtocolQueries)
                adapters.HasFixedArrayValidationFailure = globalScope.StructuralAdapters.HasFixedArrayValidationFailure
                for operation in globalScope.StructuralAdapters.ProtocolOperations {
                    adapters.ProtocolOperations[operation.Key] = operation.Value
                }
                for pair in globalScope.StructuralAdapters.MethodBodies {
                    adapters.MethodBodies[pair.Key] = pair.Value
                }
            }
            return parentScope
        }

        // Creates the operations of every native protocol that a body pass can see, in the order
        // that the body pass uses.
        private func RegisterNativeProtocolOperations(globalScope BoundGlobalScope, parentScope BoundScope) {
            for protocol in globalScope.Interfaces.Where((item InterfaceSymbol) -> item.IsProtocol) {
                NativeProtocolOperations.GetOrCreate(parentScope, protocol)
            }
            if parentScope.References is {} nativeReferences &&
                !parentScope.GetStructuralAdapterRegistry().HasFixedArrayValidationFailure {
                for assembly in nativeReferences.Assemblies.OrderBy(
                    (item Assembly) -> item.FullName,
                    StringComparer.Ordinal
                ) {
                    for protocol in NativeProtocolMetadata
                        .Read(assembly)
                        .Protocols
                        .Where((item Type) -> item.IsVisible) {
                        NativeProtocolOperations.GetOrCreate(
                            parentScope,
                            TypeSymbol.FromClrTypeWithoutNullability(protocol, NullabilityFreeReason.ResolvedTypeName)
                        )
                    }
                }
            }
        }

        /// Asserts that [`function`](paramref) has a source declaration with
        /// a body, for the member-body binding loops in (cref:BindProgram(BoundGlobalScope, ReferenceResolver?))
        /// and (cref:BindInterfaceMethodBody)/(cref:BindStructMemberBody)
        /// and friends. Every caller has already skipped members with no body
        /// (P/Invoke, abstract, or an explicit `Declaration?.Body == null`
        /// check) before reaching this call.
        /// @param function The member symbol whose declaration and body are required.
        /// @returns The member's non-null declaration and body.
        private func RequireDeclaredBody(function FunctionSymbol)(
            Declaration FunctionDeclarationSyntax,
            Body BlockStatementSyntax
        ) {
            let declaration = Invariant.Required(
                function.Declaration,
                "the caller has already skipped members with no source declaration",
                expression: "function.Declaration"
            )
            let body = Invariant.Required(
                declaration.Body,
                "the caller has already skipped members with no body (abstract/PInvoke/extern)",
                expression: "declaration.Body"
            )
            return (declaration, body)
        }

        /// ADR-0105 / ADR-0212 slice S8 helper shared by every member-body bind site in
        /// (cref:BindProgram(BoundGlobalScope, ReferenceResolver?)).
        /// Sets the declaring package and referencing syntax tree on [`parentScope`](paramref),
        /// reuses the cached lowered body and per-body diagnostics on a sound cache hit, or binds,
        /// lowers, and stores the body from scratch.
        private func BindBodyWithCache(
            parentScope BoundScope,
            packageName string?,
            member FunctionSymbol,
            bodySyntax StatementSyntax,
            blockSyntax BlockStatementSyntax?,
            owner StructSymbol?,
            allPathsReturnLocation TextLocation?,
            convenienceConstructor ConstructorSymbol?,
            diagnostics ImmutableArray[Diagnostic].Builder
        ) BoundBlockStatement {
            let previousPackage = parentScope.SetCurrentDeclaringPackage(packageName)
            let previousTree = parentScope.SetCurrentReferencingSyntaxTree(bodySyntax.SyntaxTree)
            try {
                let bodyOptions = parentScope.GetBindingServices().BodyBindingOptions
                let isDirty = bodyOptions.IsDirty(bodySyntax.SyntaxTree, member)
                let baseProgram = bodyOptions.BaseProgram
                let cache = bodyOptions.Cache
                // Without a base program or body cache there is nothing to reuse or store, so the
                // syntax walk that decides cacheability is skipped (the `gsc` path).
                if baseProgram == nil && cache == nil {
                    let bodyFailedCalls = CallCandidateRecorder.BeginBody()
                    var recordedFailedCalls = ImmutableArray[BoundErrorExpression].Empty
                    var uncachedResult BodyBindResult
                    try {
                        uncachedResult = BindAndLowerMemberBody(
                            parentScope,
                            member,
                            bodySyntax,
                            blockSyntax,
                            owner,
                            allPathsReturnLocation,
                            convenienceConstructor
                        )
                    } finally {
                        recordedFailedCalls = CallCandidateRecorder.EndBody(bodyFailedCalls)
                    }
                    RecordBodyDiagnostics(parentScope, member, uncachedResult.Diagnostics)
                    RecordBodyFailedCalls(parentScope, member, recordedFailedCalls)
                    AppendBodyDiagnostics(diagnostics, uncachedResult.Diagnostics, member)
                    bodyOptions.ReuseCounter?.IncrementRebound()
                    return uncachedResult.Body
                }
                // #6269: bodies with anonymous objects, ref-kind function types, or `adapt[I](...)`
                // register synthesized types and bodies on the pass scope, so they must bind again.
                // The body key does not include the base initializer that can assign out parameters.
                let cacheable = !ContainsSyntheticBodySideEffects(bodySyntax) &&
                    !(
                        convenienceConstructor?.Declaration?.HasBaseInitializer == true &&
                            member.Parameters.Any((parameter ParameterSymbol) -> parameter.RefKind == RefKind.Out)
                    )
                // Direct read-only reuse from an immutable base BoundProgram avoids SHA-256 hashing (#6269).
                // When member-group recording is enabled on the fork, only reuse base bodies that were
                // also bound with recording enabled so GetMemberGroup retains full overload/failed-call data.
                if !isDirty &&
                    cacheable &&
                    baseProgram != nil &&
                    (!CallCandidateRecorder.IsEnabled || baseProgram.RecordedMemberGroups) &&
                    baseProgram.BodyDiagnostics is {} baseBodyDiags &&
                    baseProgram.Functions.TryGetValue(member, out var baseBody) &&
                    baseBodyDiags.TryGetValue(member, out var baseDiags) &&
                    !baseDiags.IsDefault {
                    RecordBodyDiagnostics(parentScope, member, baseDiags)
                    if baseProgram.BodyFailedCalls is {} baseFailedCalls &&
                        baseFailedCalls.TryGetValue(member, out var reusedFailedCalls) {
                        CallCandidateRecorder.ReplayFailedCalls(reusedFailedCalls)
                        RecordBodyFailedCalls(parentScope, member, reusedFailedCalls)
                    }
                    AppendBodyDiagnostics(diagnostics, baseDiags, member)
                    bodyOptions.ReuseCounter?.IncrementReused()
                    parentScope.GetBindingServices().CallEffectQueryRecorder?.RecordReusedFromBase(member)
                    CompilationMeasurements.Count("bodies.cache-hits")
                    return baseBody
                }
                if !isDirty &&
                    cacheable &&
                    cache != nil &&
                    cache.TryReuse(
                        member,
                        bodySyntax,
                        out var reusedBody,
                        out var reusedDiagnostics,
                        out var reusedFailedCalls
                    ) {
                    RecordBodyDiagnostics(parentScope, member, reusedDiagnostics)
                    RecordBodyFailedCalls(parentScope, member, reusedFailedCalls)
                    AppendBodyDiagnostics(diagnostics, reusedDiagnostics, member)
                    bodyOptions.ReuseCounter?.IncrementReused()
                    parentScope.GetBindingServices().CallEffectQueryRecorder?.MarkUncapturedReuse()
                    return reusedBody!!
                }
                let bodyFailedCalls = CallCandidateRecorder.BeginBody()
                var recordedFailedCalls = ImmutableArray[BoundErrorExpression].Empty
                var result BodyBindResult
                try {
                    result = BindAndLowerMemberBody(
                        parentScope,
                        member,
                        bodySyntax,
                        blockSyntax,
                        owner,
                        allPathsReturnLocation,
                        convenienceConstructor
                    )
                } finally {
                    recordedFailedCalls = CallCandidateRecorder.EndBody(bodyFailedCalls)
                }
                RecordBodyDiagnostics(parentScope, member, result.Diagnostics)
                RecordBodyFailedCalls(parentScope, member, recordedFailedCalls)
                AppendBodyDiagnostics(diagnostics, result.Diagnostics, member)
                bodyOptions.ReuseCounter?.IncrementRebound()
                if cacheable && cache != nil && !bodyOptions.IsFork {
                    cache.Store(member, bodySyntax, result.Body, result.Diagnostics, recordedFailedCalls)
                }
                return result.Body
            } finally {
                parentScope.SetCurrentDeclaringPackage(previousPackage)
                parentScope.SetCurrentReferencingSyntaxTree(previousTree)
            }
        }

        private func ResolveEnclosingMemberDeclaration(
            member FunctionSymbol,
            bodySyntax StatementSyntax,
            owner StructSymbol?,
            convenienceConstructor ConstructorSymbol?
        ) SyntaxNode? {
            if member.Declaration is {} fnDecl {
                return fnDecl
            }
            if convenienceConstructor?.Declaration is {} ctorDecl {
                return ctorDecl
            }
            if owner != nil {
                if owner.Deinitializer is {} deinit && object.ReferenceEquals(deinit.Function, member) {
                    return deinit.Declaration
                }
                if !owner.Properties.IsDefaultOrEmpty {
                    for prop in owner.Properties {
                        if (
                            object.ReferenceEquals(prop.GetterSymbol, member) ||
                                object.ReferenceEquals(prop.SetterSymbol, member)
                        ) &&
                            prop.Declaration is {} propDecl {
                            for accessor in propDecl.Accessors {
                                if object.ReferenceEquals(accessor.Body, bodySyntax) {
                                    return accessor
                                }
                            }
                        }
                    }
                }
                if !owner.Events.IsDefaultOrEmpty {
                    for ev in owner.Events {
                        if (
                            object.ReferenceEquals(ev.AddMethodSymbol, member) ||
                                object.ReferenceEquals(ev.RemoveMethodSymbol, member)
                        ) &&
                            ev.Declaration is {} evDecl {
                            for accessor in evDecl.Accessors {
                                if object.ReferenceEquals(accessor.Body, bodySyntax) {
                                    return accessor
                                }
                            }
                        }
                    }
                }
            }
            return nil
        }

        private func BindAndLowerMemberBody(
            parentScope BoundScope,
            member FunctionSymbol,
            bodySyntax StatementSyntax,
            blockSyntax BlockStatementSyntax?,
            owner StructSymbol?,
            allPathsReturnLocation TextLocation?,
            convenienceConstructor ConstructorSymbol?
        ) BodyBindResult {
            CompilationMeasurements.Count("bodies.bound")
            let services = parentScope.GetBindingServices()
            let previousConsumer = services.CurrentCallEffectConsumer
            services.CurrentCallEffectConsumer = member
            try {
                let binder = Binder(parentScope, member)
                binder
                    .binderCtx
                    .EnclosingMemberDeclaration = ResolveEnclosingMemberDeclaration(
                        member,
                        bodySyntax,
                        owner,
                        convenienceConstructor
                    )
                binder.binderCtx.EnclosingMemberInUnsafeType = owner?.Declaration?.IsUnsafe == true
                binder.binderCtx.FunctionContainsUserGotoOrLabel = StatementBinder.ContainsUserGotoOrLabel(
                    bodySyntax,
                    binder.$scope.ConditionalCompilation
                )
                let body = if blockSyntax != nil {
                    binder.statements.BindBlockStatement(blockSyntax)
                } else {
                    // BindStatement returns null only for a SyntaxKind.CommentToken
                    // node; a member body is never a bare comment.
                    Invariant.Required(
                        binder.statements.BindStatement(bodySyntax),
                        "a member body statement is never a bare comment token",
                        expression: "binder.statements.BindStatement(bodySyntax)"
                    )
                }
                // ADR-0225: a label after the cut of an open body can still resolve a goto.
                let labelsPushed = binder.Diagnostics.PushPremiseIf(
                    PrefixBindingContext.IsOpen(bodySyntax),
                    PrefixPremise.RestOfBody
                )
                binder.statements.FinalizeUserLabels()
                binder.Diagnostics.PopPremiseIf(labelsPushed)
                // ADR-0065 §2 Rule 3: a `convenience init` body must begin
                // with a `init(args)` self-delegation expression-statement.
                if convenienceConstructor != nil && convenienceConstructor.IsConvenience {
                    VerifyConvenienceInitDelegatesFirst(convenienceConstructor, body, binder.Diagnostics)
                }
                binder.ReportDynamicallyAccessedMembersUses(body)
                binder.FlushPendingUseSites()
                if parentScope.GetBindingServices().RecordedInterceptionUseSites is {} recordedSites {
                    if binder.interceptionUseSites is {} sites {
                        recordedSites[member] = sites.ToImmutableArray()
                    } else {
                        recordedSites.TryRemove(member, out _)
                    }
                }
                let lowered = if owner == nil {
                    Lowerer.Lower(body, binder.$scope.References)
                } else {
                    Lowerer.Lower(body, owner, binder.$scope.References)
                }
                StatementBinder.ValidateRefReturnEscapes(
                    body,
                    lowered.PreEmitAnalysisBody ?? lowered,
                    member,
                    binder.Diagnostics
                )
                if allPathsReturnLocation != nil &&
                    !IsIteratorReturnType(member.Type) &&
                    !binder.statements.HasInvalidUserGoto &&
                    !ControlFlowGraph.AllPathsReturn(lowered) {
                    // ADR-0225: a body that is open at the cut can still end in a return.
                    let pushed = binder.Diagnostics.PushPremiseIf(
                        PrefixBindingContext.IsOpen(bodySyntax),
                        PrefixPremise.RestOfBody
                    )
                    binder.Diagnostics.ReportAllPathsMustReturn(allPathsReturnLocation)
                    binder.Diagnostics.PopPremiseIf(pushed)
                }
                AnalyzeFunctionBody(
                    body,
                    lowered,
                    member,
                    binder.Diagnostics,
                    binder.binderCtx.References,
                    convenienceConstructor?.BaseInitializer
                )
                return BodyBindResult(lowered, binder.Diagnostics.ToImmutableArray())
            } finally {
                services.CurrentCallEffectConsumer = previousConsumer
            }
        }

        private func ContainsSyntheticBodySideEffects(node SyntaxNode) bool {
            CompilationMeasurements.Count("binding.body-cacheability-walks")
            return WalkSyntheticBodySideEffects(node)
        }

        private func WalkSyntheticBodySideEffects(node SyntaxNode) bool {
            if node is AnonymousClassExpressionSyntax {
                return true
            }
            if node is CallExpressionSyntax call && call.Identifier.Text == "adapt" {
                return true
            }
            if node is TypeClauseSyntax typeClause &&
                typeClause.IsFunction &&
                !typeClause.FunctionParameterRefKindTokens.IsDefaultOrEmpty {
                for token in typeClause.FunctionParameterRefKindTokens {
                    if token != nil {
                        return true
                    }
                }
            }
            if node is ParameterSyntax param && param.HasRefKindModifier {
                return true
            }
            for child in node.GetChildren() {
                if WalkSyntheticBodySideEffects(child) {
                    return true
                }
            }
            return false
        }

        private func RecordBodyFailedCalls(
            parentScope BoundScope,
            member FunctionSymbol,
            failedCalls ImmutableArray[BoundErrorExpression]
        ) {
            if !failedCalls.IsDefaultOrEmpty &&
                parentScope.GetBindingServices().RecordedBodyFailedCalls is {} recorded {
                recorded[member] = failedCalls
            }
        }

        // ADR-0227 D4 (issue #6128): a member bound twice in one pass keeps no entry, so the
        // body-local check falls back to the full check for it.
        private func RecordBodyDiagnostics(
            parentScope BoundScope,
            member FunctionSymbol,
            bodyDiagnostics ImmutableArray[Diagnostic]
        ) {
            if parentScope.GetBindingServices().RecordedBodyDiagnostics is {} recorded {
                if !recorded.TryAdd(member, bodyDiagnostics) {
                    recorded[member] = default(ImmutableArray[Diagnostic])
                }
            }
        }

        private func AppendBodyDiagnostics(
            diagnostics ImmutableArray[Diagnostic].Builder,
            bodyDiagnostics ImmutableArray[Diagnostic],
            member FunctionSymbol
        ) {
            for diagnostic in bodyDiagnostics {
                if member.NullableSequenceSpecialization != NullableSequenceSpecializationKind.None &&
                    diagnostics.Any(
                        (existing Diagnostic) -> existing.Id == diagnostic.Id &&
                            existing.Severity == diagnostic.Severity &&
                            existing.Message == diagnostic.Message &&
                            existing.Location.CompareTo(diagnostic.Location) == 0
                    ) {
                    continue
                }
                diagnostics.Add(diagnostic)
            }
        }

        /// Helper for the four structurally identical interface member-body bind loops
        /// (default-interface methods, static-virtual defaults, and private instance/static helpers).
        /// Each lowers without a declaring-type context and runs the all-paths-return check, then
        /// routes through (cref:BindBodyWithCache) and registers the body.
        /// @param parentScope The parent scope bodies are bound against.
        /// @param method The interface method whose body is being bound.
        /// @param functionBodies The function-body map to register the lowered body in.
        /// @param diagnostics The program-level diagnostics accumulator.
        private func BindInterfaceMethodBody(
            parentScope BoundScope,
            method FunctionSymbol,
            functionBodies ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder,
            diagnostics ImmutableArray[Diagnostic].Builder
        ) {
            functionBodies.Add(method, BindDeclaredFunctionBody(parentScope, method, owner: nil, diagnostics))
        }

        private func HasInferredRichAnonymousReturn(
            function FunctionSymbol,
            parentScope BoundScope
        ) bool -> function.Declaration is {Type: nil, Body: {Statements: {Length: 1}}} declaration &&
            declaration
                .Body!!
                .Statements[0] is ReturnStatementSyntax{Expression: AnonymousClassExpressionSyntax anonymous} &&
            parentScope.GetRichAnonymousClassMap().ContainsKey(anonymous)

        private func GetDeclaredBodyFunctions(globalScope BoundGlobalScope) List[
            (Function FunctionSymbol, Owner StructSymbol?)
        ] {
            let result = List[(Function FunctionSymbol, Owner StructSymbol?)]()
            for function in globalScope.Functions {
                result.Add((function, default(StructSymbol?)))
            }
            for owner in globalScope.Structs {
                for method in owner.Methods.Concat(owner.StaticMethods) {
                    if !method.IsExtension {
                        result.Add((method, owner))
                    }
                }
            }
            for owner in globalScope.Interfaces {
                for method in owner
                    .Methods
                    .Concat(owner.StaticMethods)
                    .Concat(owner.PrivateMethods)
                    .Concat(owner.StaticPrivateMethods) {
                    result.Add((method, default(StructSymbol?)))
                }
            }
            return result
        }

        private func BindIndependentBodies(
            globalScope BoundGlobalScope,
            parentScope BoundScope,
            boundBodies ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder,
            budget CompilationWorkBudget?
        ) Dictionary[FunctionSymbol, BodyBindResult] {
            let results = Dictionary[FunctionSymbol, BodyBindResult]()
            if budget == nil ||
                budget.MaxWorkers <= 1 ||
                globalScope.Interfaces.Any((item InterfaceSymbol) -> item.IsProtocol) ||
                parentScope.GetStructuralAdapterRegistry().ProtocolOperations.Count > 0 {
                return results
            }
            let bodyOptions = parentScope.GetBindingServices().BodyBindingOptions
            let jobs = List[(Function FunctionSymbol, Owner StructSymbol?)]()
            let seen = HashSet[FunctionSymbol]()
            var largestBody int64 = 0
            let add = func(function FunctionSymbol, owner StructSymbol?) {
                if owner != nil &&
                    parentScope.GetLatestRichAnonymousObjectPlans().TryGetValue(owner, out var plan) &&
                    plan.MethodBodies.ContainsKey(function) {
                    return
                }
                if !boundBodies.ContainsKey(function) && seen.Add(function) && function.Declaration?.Body is {} body {
                    if !bodyOptions.IsDirty(body.SyntaxTree, function) &&
                        bodyOptions.BaseProgram is {} baseProgram &&
                        (!CallCandidateRecorder.IsEnabled || baseProgram.RecordedMemberGroups) &&
                        baseProgram.Functions.ContainsKey(function) &&
                        !ContainsSyntheticBodySideEffects(body) {
                        return
                    }
                    jobs.Add((function, owner))
                    largestBody = Math.Max(largestBody, body.Span.Length)
                }
            }
            for function in globalScope.Functions {
                add(function, nil)
            }
            for owner in globalScope.Structs {
                for method in owner.Methods {
                    add(method, owner)
                }
                for method in owner.StaticMethods {
                    if !method.IsExtension {
                        add(method, owner)
                    }
                }
            }
            // Cold scheduling and eligibility checks cost more than binding a few small bodies.
            if jobs.Count < 8 && largestBody < 8192 {
                return results
            }
            largestBody = 0
            for var index = jobs.Count - 1; index >= 0; index-- {
                let function = jobs[index].Function
                let previousPackage = parentScope.SetCurrentDeclaringPackage(
                    jobs[index].Owner?.PackageName ?? function.Package?.Name
                )
                let previousTree = parentScope.SetCurrentReferencingSyntaxTree(function.Declaration!!.SyntaxTree)
                var eligible bool
                try {
                    eligible = IndependentBodyClassifier.CanBind(function, parentScope)
                } finally {
                    parentScope.SetCurrentReferencingSyntaxTree(previousTree)
                    parentScope.SetCurrentDeclaringPackage(previousPackage)
                }
                if !eligible {
                    jobs.RemoveAt(index)
                } else {
                    largestBody = Math.Max(largestBody, function.Declaration!!.Body!!.Span.Length)
                }
            }
            CompilationMeasurements.Count("bodies.independent", jobs.Count)
            parentScope.GetDeclaredStructs()
            parentScope.GetBindingServices()
            let outputs = [jobs.Count]BodyBindResult
            let mode = NullabilityOptions.Mode
            let checks = NullabilityOptions.PlatformNilChecksEnabled
            let activeOverlay = SymbolMemberOverlayContext.Active
            let activeBodyMemo = NativeProtocolSafety.CurrentSharedBodyMemo
            budget.Run(
                jobs.Count,
                (index int32) -> {
                    using let nullabilityScope = NullabilityOptions.Enter(mode, checks)
                    using let overlayScope = SymbolMemberOverlayContext.Enter(activeOverlay)
                    using let bodyMemoScope = NativeProtocolSafety.EnterSharedBodyMemo(activeBodyMemo)
                    let job = jobs[index]
                    let bodyDiagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
                    let body = BindDeclaredFunctionBody(
                        parentScope.CreateIndependentBodyScope(),
                        job.Function,
                        job.Owner,
                        bodyDiagnostics
                    )
                    outputs[index] = BodyBindResult(body, bodyDiagnostics.ToImmutable())
                },
                workspaceBytes: Math.Max(100663296, largestBody * 128),
                allowParallel: jobs.Count >= 8 || largestBody >= 8192
            )
            CompilationMeasurements.Count("bodies.workers.active", budget.LastObservedWorkers)
            for var index = 0; index < jobs.Count; index++ {
                results.Add(jobs[index].Function, outputs[index])
            }
            return results
        }

        private func BindDeclaredFunctionBody(
            parentScope BoundScope,
            function FunctionSymbol,
            owner StructSymbol?,
            diagnostics ImmutableArray[Diagnostic].Builder
        ) BoundBlockStatement {
            let (declaration, bodySyntax) = RequireDeclaredBody(function)
            let allPathsReturnLocation = if function.Type != TypeSymbol.Void {
                declaration.Identifier.Location
            } else {
                default(TextLocation?)
            }
            return BindBodyWithCache(
                parentScope,
                owner?.PackageName ?? function.Package?.Name,
                function,
                bodySyntax,
                bodySyntax,
                owner,
                allPathsReturnLocation,
                convenienceConstructor: nil,
                diagnostics
            )
        }

        /// Issue #1030: binds the default body of a static-virtual interface
        /// property accessor (`get_Name` / `set_Name`). Like
        /// (cref:BindInterfaceMethodBody) the body is lowered without a
        /// declaring-type context (a static accessor has no instance `this`),
        /// the getter's value-returning paths are checked, and the lowered body is
        /// registered in [`functionBodies`](paramref) keyed by the accessor.
        /// @param parentScope The parent scope bodies are bound against.
        /// @param accessor The static accessor FunctionSymbol whose body is being bound.
        /// @param bodySyntax The accessor body block syntax.
        /// @param functionBodies The function-body map to register the lowered body in.
        /// @param diagnostics The program-level diagnostics accumulator.
        /// @param requireAllPathsReturn When true (a getter), all code paths must return a value.
        private func BindInterfaceAccessorBody(
            parentScope BoundScope,
            accessor FunctionSymbol,
            bodySyntax BlockStatementSyntax,
            functionBodies ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder,
            diagnostics ImmutableArray[Diagnostic].Builder,
            requireAllPathsReturn bool
        ) {
            let allPathsReturnLocation = if requireAllPathsReturn {
                bodySyntax.OpenBraceToken.Location
            } else {
                default(TextLocation?)
            }
            let loweredBody = BindBodyWithCache(
                parentScope,
                accessor.Package?.Name,
                accessor,
                bodySyntax,
                bodySyntax,
                owner: nil,
                allPathsReturnLocation,
                convenienceConstructor: nil,
                diagnostics
            )
            functionBodies.Add(accessor, loweredBody)
        }

        /// Helper for struct/class member bodies bound with a declaring-type lowering context
        /// (computed-property accessors, event accessors and destructors). Optionally runs the
        /// all-paths-return check at [`allPathsReturnLocation`](paramref) when supplied. Routes
        /// through (cref:BindBodyWithCache) and registers the body.
        /// @param parentScope The parent scope bodies are bound against.
        /// @param member The member whose body is being bound.
        /// @param bodySyntax The body syntax to bind and lower.
        /// @param structSym The declaring type used as the lowering context.
        /// @param functionBodies The function-body map to register the lowered body in.
        /// @param diagnostics The program-level diagnostics accumulator.
        /// @param allPathsReturnLocation When non-null, the location at which to report a missing all-paths
        /// return.
        private func BindStructMemberBody(
            parentScope BoundScope,
            member FunctionSymbol,
            bodySyntax StatementSyntax,
            structSym StructSymbol,
            functionBodies ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder,
            diagnostics ImmutableArray[Diagnostic].Builder,
            allPathsReturnLocation TextLocation? = nil
        ) {
            let loweredBody = BindBodyWithCache(
                parentScope,
                structSym.PackageName,
                member,
                bodySyntax,
                blockSyntax: nil,
                structSym,
                allPathsReturnLocation,
                convenienceConstructor: nil,
                diagnostics
            )
            functionBodies.Add(member, loweredBody)
        }

        /// Helper for struct/class <em>method</em> bodies bound with a declaring-type lowering context
        /// (instance methods and `shared` static methods). Runs the void/iterator-guarded
        /// all-paths-return check, routes through (cref:BindBodyWithCache) and registers the body.
        /// @param parentScope The parent scope bodies are bound against.
        /// @param method The method whose body is being bound.
        /// @param structSym The declaring type used as the lowering context.
        /// @param functionBodies The function-body map to register the lowered body in.
        /// @param diagnostics The program-level diagnostics accumulator.
        private func BindStructMethodBody(
            parentScope BoundScope,
            method FunctionSymbol,
            structSym StructSymbol,
            functionBodies ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder,
            diagnostics ImmutableArray[Diagnostic].Builder
        ) {
            let (structMethodDeclaration, structMethodBody) = RequireDeclaredBody(method)
            let allPathsReturnLocation = if method.Type != TypeSymbol.Void {
                structMethodDeclaration.Identifier.Location
            } else {
                default(TextLocation?)
            }
            let loweredBody = BindBodyWithCache(
                parentScope,
                structSym.PackageName,
                method,
                structMethodBody,
                structMethodBody,
                structSym,
                allPathsReturnLocation,
                convenienceConstructor: nil,
                diagnostics
            )
            functionBodies.Add(method, loweredBody)
        }

        private func AnalyzeFunctionBody(
            bound BoundStatement,
            lowered BoundBlockStatement,
            function FunctionSymbol,
            diagnostics DiagnosticBag,
            references ReferenceResolver,
            baseInitializer BaseConstructorInitializer? = nil
        ) {
            // Issue #4453: the protected-receiver rule reads the bound body, where
            // every receiver still has the static type the source gave it.
            ProtectedReceiverDiagnostics.Report(bound, function, diagnostics)
            // Analyze required features before destructive lowering discards constant-switch arms or protocol nodes (#6331).
            CompilerFeatureRequiredAnalyzer.AnalyzeStatement(bound, function.Declaration, diagnostics, references)
            let body = lowered.PreEmitAnalysisBody ?? lowered
            MethodGroupDiagnostics.ReportUnresolved(body, diagnostics)
            LambdaBinder.ReportUnmaterializedNilLambdas(bound, diagnostics)
            let assignmentBody = if baseInitializer is BaseConstructorInitializer{
                ClrConstructor: {} ctor
            } initializer &&
                ctor.DeclaringType is {} owner &&
                !initializer.Arguments.IsDefaultOrEmpty &&
                function.Parameters.Any((parameter ParameterSymbol) -> parameter.RefKind == RefKind.Out) {
                let syntax = initializer.Arguments[0].Syntax
                let call = BoundClrConstructorCallExpression(
                    syntax,
                    owner,
                    ctor,
                    initializer.Arguments,
                    TypeSymbol.Void,
                    initializer.ArgumentRefKinds
                )
                let loweredCall = Lowerer.Lower(BoundExpressionStatement(syntax, call), references)
                let prelude = loweredCall.PreEmitAnalysisBody ?? loweredCall
                BoundBlockStatement(body.Syntax, prelude.Statements.AddRange(body.Statements))
            } else {
                body
            }
            DefiniteAssignmentAnalyzer.Analyze(assignmentBody, function, diagnostics)
            RefStructAsyncLivenessAnalyzer.Analyze(
                body,
                function,
                diagnostics,
                references,
                includeOperandTemporaries: false
            )
        }

        /// ADR-0140 / issue #2131: binds the `shared { init { … } }`
        /// static-initializer block(s) of [`structSym`](paramref) and records
        /// the bound, lowered statements on the symbol. The statements are bound in
        /// a static context whose (cref:FunctionSymbol.StaticOwnerType) is the
        /// enclosing type, so bare static-field/property names resolve and are
        /// assignable — matching a C# static-constructor body. Multiple blocks are
        /// concatenated in source order and lowered as a single block so generated
        /// labels stay unique.
        /// @param parentScope The parent scope the block is bound against.
        /// @param structSym The type whose init block(s) are being bound.
        /// @param diagnostics The program-level diagnostics accumulator.
        private func BindStaticInitializerBlocks(
            parentScope BoundScope,
            structSym StructSymbol,
            diagnostics ImmutableArray[Diagnostic].Builder
        ) {
            var structDeclaration = structSym.Declaration
            let initBlocks = structDeclaration?.SharedBlock?.InitBlocks ??
                ImmutableArray[StaticInitializerBlockSyntax].Empty
            if initBlocks.IsDefaultOrEmpty {
                return
            }
            // Non-empty initBlocks came from structDeclaration?.SharedBlock?.InitBlocks,
            // so structDeclaration is non-null here.
            structDeclaration = Invariant.Required(
                structDeclaration,
                "initBlocks is only non-empty when structDeclaration is non-null",
                expression: "structDeclaration"
            )
            let context = Invariant.Required(
                structSym.StaticInitializerFunction,
                "a declared static initializer has a captured lexical binding context",
                expression: "structSym.StaticInitializerFunction"
            )
            let previousPackage = parentScope.SetCurrentDeclaringPackage(structSym.PackageName)
            let previousTree = parentScope.SetCurrentReferencingSyntaxTree(structDeclaration.SyntaxTree)
            let services = parentScope.GetBindingServices()
            let previousConsumer = services.CurrentCallEffectConsumer
            services.CurrentCallEffectConsumer = context
            try {
                let binder = Binder(parentScope, context)
                // Issue #4285: merged partial static-initializer blocks share
                // one goto/label namespace (see the FinalizeUserLabels call
                // below), so the narrowing-lift guard must see whether ANY
                // block contains a goto/label, not just the one currently being
                // bound.
                binder.binderCtx.FunctionContainsUserGotoOrLabel = initBlocks.Any(
                    (b StaticInitializerBlockSyntax) -> StatementBinder.ContainsUserGotoOrLabel(
                        b.Body,
                        binder.$scope.ConditionalCompilation
                    )
                )
                let staticInitBodies = initBlocks
                    .Select((b StaticInitializerBlockSyntax) -> cast[StatementSyntax](b.Body))
                    .ToImmutableArray()
                let boundBlocks = binder.statements.BindStatementList(
                    staticInitBodies,
                    (statement StatementSyntax) -> {
                        // Issue #3336: merged partial blocks retain the declaring part's tree.
                        parentScope.SetCurrentReferencingSyntaxTree(statement.SyntaxTree)
                        return
                    },
                    isTopLevelOrStaticInitializer: true
                )
                // ADR-0225: an open block, or a later part of the type, can still define the label.
                let labelsPushed = binder.Diagnostics.PushPremiseIf(
                    initBlocks.Any((b StaticInitializerBlockSyntax) -> PrefixBindingContext.IsOpen(b.Body)) ||
                        structDeclaration != nil &&
                        PrefixBindingContext.IsIncompleteType(structDeclaration),
                    PrefixPremise.RestOfBody
                )
                binder.statements.FinalizeUserLabels()
                binder.Diagnostics.PopPremiseIf(labelsPushed)
                let combined = BoundBlockStatement(nil, boundBlocks)
                ProtectedReceiverDiagnostics.Report(combined, context, binder.Diagnostics)
                CompilerFeatureRequiredAnalyzer.AnalyzeStatement(
                    combined,
                    structSym.Declaration,
                    binder.Diagnostics,
                    parentScope.References
                )
                let lowered = Lowerer.Lower(combined, structSym, parentScope.References)
                StatementBinder.ValidateByRefLikeEscapes(
                    lowered.PreEmitAnalysisBody ?? lowered,
                    context,
                    binder.Diagnostics
                )
                MethodGroupDiagnostics.ReportUnresolved(lowered, binder.Diagnostics)
                LambdaBinder.ReportUnmaterializedNilLambdas(combined, binder.Diagnostics)
                diagnostics.AddRange(binder.Diagnostics.ToImmutableArray())
                if parentScope.GetBindingServices().BodyBindingOptions.IsFork &&
                    SymbolMemberOverlayContext.Active is {} activeOverlay {
                    activeOverlay.SetStaticInitializerStatements(structSym, lowered.Statements)
                } else {
                    structSym.SetStaticInitializerStatements(lowered.Statements)
                }
            } finally {
                services.CurrentCallEffectConsumer = previousConsumer
                parentScope.SetCurrentDeclaringPackage(previousPackage)
                parentScope.SetCurrentReferencingSyntaxTree(previousTree)
            }
        }

        /// Speculatively binds [`expression`](paramref) against the program's
        /// scope to read its (cref:TypeSymbol), discarding any diagnostics. The
        /// one engine of (cref:SemanticModel.GetSpeculativeTypeInfo) (ADR-0212).
        /// Top-level variables are reachable through the reconstructed parent
        /// scope; locals/parameters of an enclosing function must be supplied
        /// via [`additionalLocals`](paramref). The binder starts with empty
        /// narrowing state (ADR-0212 Q15).
        /// @param globalScope The bound global scope of the compilation.
        /// @param references The reference resolver supplying imported types.
        /// @param containingFunction The function enclosing the expression, or `null` for top-level statements.
        /// @param additionalLocals In-scope locals/parameters to declare before binding, or `null`.
        /// @param additionalFunctionScopes In-scope local functions grouped by lexical block depth from outermost
        /// to innermost, or `null`.
        /// @param expression The expression to read a type for.
        /// @param referencingTree The tree (file) the expression stands in; its imports apply. An expression
        /// parsed on its own would otherwise look up names through its own, import-less tree.
        /// @param inConstructorInitializer Whether the expression stands in the arguments of a constructor's
        /// `: base(...)` or `: this(...)`; the binder then applies the restrictions of that context (no receiver,
        /// so instance access is rejected and the static members stay reachable).
        /// @param additionalTypeParameters Type parameters of enclosing generic local functions from outermost
        /// to innermost, or `null`.
        /// @returns The non-error, non-void type, or `null` when binding fails.
        internal func BindSpeculativeExpressionType(
            globalScope BoundGlobalScope?,
            references ReferenceResolver,
            containingFunction FunctionSymbol?,
            additionalLocals IEnumerable[VariableSymbol]?,
            additionalFunctionScopes IEnumerable[ImmutableArray[FunctionSymbol]]?,
            expression ExpressionSyntax?,
            referencingTree SyntaxTree,
            inConstructorInitializer bool = false,
            additionalTypeParameters IEnumerable[TypeParameterSymbol]? = nil,
            conditionalSymbols ImmutableHashSet[string]? = nil
        ) TypeSymbol? {
            if globalScope == nil || expression == nil {
                return nil
            }
            try {
                let parentScope = CreateParentScope(
                    globalScope,
                    references,
                    globalScope.PreprocessorSymbols,
                    preserveLatestImportSyntaxTrees: true
                )
                if conditionalSymbols != nil {
                    parentScope.ConditionalCompilation = ConditionalCompilationMap(conditionalSymbols)
                }
                let binder = Binder(parentScope, containingFunction)
                if !object.ReferenceEquals(expression.SyntaxTree, referencingTree) {
                    parentScope.SetSpeculativeTreeAlias(expression.SyntaxTree, referencingTree)
                }
                let previousPackage = parentScope.SetCurrentDeclaringPackage(containingFunction?.Package?.Name)
                let previousTree = parentScope.SetCurrentReferencingSyntaxTree(referencingTree)
                try {
                    if additionalLocals != nil {
                        // The locals go in a child scope, as a body's block scope is a child of the
                        // function scope that holds the implicit members, so a local shadows a field.
                        binder.$scope = BoundScope(binder.$scope)
                        for local in additionalLocals {
                            if local != nil {
                                binder.$scope.TryDeclareVariable(local)
                            }
                        }
                    }
                    if additionalFunctionScopes != nil {
                        // Each lexical block depth gets its own child scope from outermost to innermost,
                        // so an inner local function with the same signature does not drop an outer one
                        // whose defaults or type-parameter constraints differ.
                        for functionScope in additionalFunctionScopes {
                            if functionScope.IsDefaultOrEmpty {
                                continue
                            }
                            binder.$scope = BoundScope(binder.$scope)
                            for localFunction in functionScope {
                                if localFunction != nil {
                                    binder.$scope.TryDeclareFunction(localFunction)
                                }
                            }
                        }
                    }
                    if additionalTypeParameters != nil {
                        for typeParameter in additionalTypeParameters {
                            if typeParameter != nil {
                                binder.binderCtx.CurrentTypeParameters ??= Dictionary[string, TypeParameterSymbol]()
                                binder.binderCtx.CurrentTypeParameters!![typeParameter.Name] = typeParameter
                            }
                        }
                    }
                    if inConstructorInitializer {
                        binder.binderCtx.PushConstructorInitializerContext()
                    }
                    let bound = binder.expressions.BindExpression(expression)
                    let type TypeSymbol? = bound?.Type
                    return if type == nil ||
                        object.ReferenceEquals(type, TypeSymbol.Error) ||
                        object.ReferenceEquals(type, TypeSymbol.Void) {
                        default(TypeSymbol?)
                    } else {
                        type
                    }
                } finally {
                    if inConstructorInitializer {
                        binder.binderCtx.LeaveConstructorInitializerContext()
                    }
                    parentScope.SetCurrentDeclaringPackage(previousPackage)
                    parentScope.SetCurrentReferencingSyntaxTree(previousTree)
                }
            } catch (Exception) {
                // Speculation must never throw into the editor pipeline.
                return nil
            }
        }

        /// Speculatively binds [`typeClause`](paramref) against the program's scope to read its
        /// (cref:TypeSymbol), discarding any diagnostics (#6223).
        /// @param globalScope The bound global scope of the compilation.
        /// @param references The reference resolver supplying imported types.
        /// @param containingFunction The function enclosing the clause, or `null` for top-level statements.
        /// @param typeClause The type clause to bind.
        /// @param referencingTree The tree (file) whose imports apply.
        /// @param additionalTypeParameters Type parameters of enclosing generic local functions from outermost
        /// to innermost, or `null`.
        /// @returns The non-error type symbol, or `null` when binding fails.
        internal func BindSpeculativeTypeClause(
            globalScope BoundGlobalScope?,
            references ReferenceResolver,
            containingFunction FunctionSymbol?,
            typeClause TypeClauseSyntax?,
            referencingTree SyntaxTree,
            additionalTypeParameters IEnumerable[TypeParameterSymbol]? = nil
        ) TypeSymbol? {
            if globalScope == nil || typeClause == nil {
                return nil
            }
            try {
                let parentScope = CreateParentScope(
                    globalScope,
                    references,
                    globalScope.PreprocessorSymbols,
                    preserveLatestImportSyntaxTrees: true
                )
                let binder = Binder(parentScope, containingFunction)
                let previousPackage = parentScope.SetCurrentDeclaringPackage(containingFunction?.Package?.Name)
                let previousTree = parentScope.SetCurrentReferencingSyntaxTree(referencingTree)
                try {
                    if additionalTypeParameters != nil {
                        for typeParameter in additionalTypeParameters {
                            if typeParameter != nil {
                                binder.binderCtx.CurrentTypeParameters ??= Dictionary[string, TypeParameterSymbol]()
                                binder.binderCtx.CurrentTypeParameters!![typeParameter.Name] = typeParameter
                            }
                        }
                    }
                    let bound TypeSymbol? = binder.BindTypeClause(typeClause)
                    return if bound == nil || object.ReferenceEquals(bound, TypeSymbol.Error) {
                        default(TypeSymbol?)
                    } else {
                        bound
                    }
                } finally {
                    parentScope.SetCurrentDeclaringPackage(previousPackage)
                    parentScope.SetCurrentReferencingSyntaxTree(previousTree)
                }
            } catch (Exception) {
                return nil
            }
        }

        /// Gets the name of the package a tree belongs to: its `package` declaration, else the default package.
        /// @param tree The tree.
        /// @param defaultPackageName The name of the package of a tree that declares none.
        /// @returns The package name.
        internal func PackageNameOfTree(tree SyntaxTree, defaultPackageName string) string {
            let packageSyntax PackageSyntax? = tree.Root.Members.OfType[PackageSyntax]().FirstOrDefault()
            return if packageSyntax != nil {
                string.Concat(packageSyntax.IdentifiersWithDots.Select((t SyntaxToken) -> t.ValueText))
            } else {
                defaultPackageName
            }
        }

        /// Collects the extension functions and extension methods in scope at a file that a member access on
        /// [`receiverType`](paramref) could name (ADR-0212 question 12). Source extensions go through the
        /// scope's own lookup and imported ones through the import-aware holder index and
        /// `ClrOverloadResolution.MayAcceptExtensionReceiver`, the rules a call applies. Nothing is bound.
        /// @param globalScope The bound global scope of the compilation.
        /// @param references The reference resolver supplying imported types.
        /// @param containingFunction The function enclosing the position, or `null`.
        /// @param receiverType The receiver type, without nullability wrappers.
        /// @param name When given, only extensions of this name.
        /// @param referencingTree The tree (file) whose imports apply.
        /// @param defaultPackageName The package of a tree that declares none, for a position outside any function.
        /// @returns The source extension functions and the imported extension methods, or empty arrays when the
        /// lookup fails.
        internal func CollectExtensionMembers(
            globalScope BoundGlobalScope?,
            references ReferenceResolver,
            containingFunction FunctionSymbol?,
            receiverType TypeSymbol,
            name string?,
            referencingTree SyntaxTree,
            defaultPackageName string
        )(
            Source ImmutableArray[FunctionSymbol],
            Imported ImmutableArray[MethodInfo],
            ImportedProperties ImmutableArray[ImportedExtensionProperty],
            ImportedIndexers ImmutableArray[ImportedExtensionIndexer],
            ImportedStaticProperties ImmutableArray[
                (Property ImportedExtensionProperty, SymbolicArgs ImmutableArray[TypeSymbol?])
            ],
            ImportedStaticMethods ImmutableArray[
                (Method MethodInfo, HolderType Type, SymbolicArgs ImmutableArray[TypeSymbol?])
            ]
        ) {
            if globalScope == nil {
                return (
                    ImmutableArray[FunctionSymbol].Empty,
                    ImmutableArray[MethodInfo].Empty,
                    ImmutableArray[ImportedExtensionProperty].Empty,
                    ImmutableArray[ImportedExtensionIndexer].Empty,
                    ImmutableArray[
                        (Property ImportedExtensionProperty, SymbolicArgs ImmutableArray[TypeSymbol?])
                    ].Empty,
                    ImmutableArray[(Method MethodInfo, HolderType Type, SymbolicArgs ImmutableArray[TypeSymbol?])].Empty
                )
            }
            try {
                let parentScope = CreateParentScope(
                    globalScope,
                    references,
                    globalScope.PreprocessorSymbols,
                    preserveLatestImportSyntaxTrees: true
                )
                let binder = Binder(parentScope, containingFunction)
                // A top-level statement or an initializer has no function; its package is its file's.
                let previousPackage = parentScope.SetCurrentDeclaringPackage(
                    containingFunction?.Package?.Name ?? PackageNameOfTree(referencingTree, defaultPackageName)
                )
                let previousTree = parentScope.SetCurrentReferencingSyntaxTree(referencingTree)
                try {
                    let unwrappedReceiver = UnwrapReceiverNullability(receiverType)
                    let directSource = if name == nil {
                        binder.$scope.TryLookupAllExtensionFunctions(receiverType)
                    } else {
                        binder.$scope.TryLookupExtensionFunctions(receiverType, name)
                    }
                    let source = if !object.ReferenceEquals(unwrappedReceiver, receiverType) {
                        let extraSource = if name == nil {
                            binder.$scope.TryLookupAllExtensionFunctions(unwrappedReceiver)
                        } else {
                            binder.$scope.TryLookupExtensionFunctions(unwrappedReceiver, name)
                        }
                        if extraSource.IsEmpty {
                            directSource
                        } else if directSource.IsEmpty {
                            extraSource
                        } else {
                            let merged = ImmutableArray.CreateBuilder[FunctionSymbol](
                                directSource.Length + extraSource.Length
                            )
                            let seen = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                            for fn in directSource {
                                if seen.Add(fn) {
                                    merged.Add(fn)
                                }
                            }
                            for fn in extraSource {
                                if seen.Add(fn) {
                                    merged.Add(fn)
                                }
                            }
                            merged.ToImmutable()
                        }
                    } else {
                        directSource
                    }
                    let candidates = if name == nil {
                        binder.memberLookup.CollectAllImportedExtensionMethods()
                    } else {
                        binder.memberLookup.CollectImportedExtensionMethods(name)
                    }
                    let imported = FilterImportedExtensionMethods(candidates, receiverType, references)
                    let propertyCandidates = if name == nil {
                        binder.memberLookup.CollectAllImportedExtensionProperties()
                    } else {
                        binder.memberLookup.CollectImportedExtensionProperties(name)
                    }
                    let importedProperties = FilterImportedExtensionProperties(
                        propertyCandidates,
                        receiverType,
                        references
                    )
                    let allIndexerCandidates = binder.memberLookup.CollectImportedExtensionIndexers()
                    let matchingIndexers = if name == nil {
                        allIndexerCandidates
                    } else {
                        allIndexerCandidates
                            .Where(
                                (idx ImportedExtensionIndexer) -> string.Equals(
                                    idx.Name,
                                    name,
                                    StringComparison.Ordinal
                                )
                            )
                            .ToList()
                    }
                    let importedIndexers = FilterImportedExtensionIndexers(matchingIndexers, receiverType, references)
                    let staticPropCandidates = if name == nil {
                        binder.memberLookup.CollectAllImportedStaticExtensionProperties()
                    } else {
                        binder.memberLookup.CollectImportedStaticExtensionProperties(name)
                    }
                    let staticProps = ImmutableArray.CreateBuilder[
                        (Property ImportedExtensionProperty, SymbolicArgs ImmutableArray[TypeSymbol?])
                    ]()
                    for candidate in staticPropCandidates {
                        let primaryAccessor = candidate.Getter ?? candidate.Setter
                        if primaryAccessor == nil {
                            continue
                        }
                        try {
                            if binder.expressions.TryMatchStaticExtensionMemberForLookup(
                                candidate.GroupingType,
                                candidate.MarkerMethod,
                                primaryAccessor,
                                receiverType,
                                out _,
                                out var symArgs
                            ) {
                                staticProps.Add((candidate, symArgs))
                            }
                        } catch (ex Exception) when !(ex is OutOfMemoryException) {
                            continue
                        }
                    }
                    let staticMethodCandidates = if name == nil {
                        binder.memberLookup.CollectAllImportedStaticExtensionMethods()
                    } else {
                        binder.memberLookup.CollectImportedStaticExtensionMethods(name)
                    }
                    let staticMethods = ImmutableArray.CreateBuilder[
                        (Method MethodInfo, HolderType Type, SymbolicArgs ImmutableArray[TypeSymbol?])
                    ]()
                    for candidate in staticMethodCandidates {
                        try {
                            if binder.expressions.TryMatchStaticExtensionMemberForLookup(
                                candidate.GroupingType,
                                candidate.MarkerMethod,
                                candidate.Implementation,
                                receiverType,
                                out var resolvedMethod,
                                out var symArgs
                            ) &&
                                resolvedMethod != nil {
                                staticMethods.Add((resolvedMethod, candidate.HolderType, symArgs))
                            }
                        } catch (ex Exception) when !(ex is OutOfMemoryException) {
                            continue
                        }
                    }
                    return (
                        source,
                        imported,
                        importedProperties,
                        importedIndexers,
                        staticProps.ToImmutable(),
                        staticMethods.ToImmutable()
                    )
                } finally {
                    parentScope.SetCurrentDeclaringPackage(previousPackage)
                    parentScope.SetCurrentReferencingSyntaxTree(previousTree)
                }
            } catch (Exception) {
                // The query must never throw into the editor pipeline.
                return (
                    ImmutableArray[FunctionSymbol].Empty,
                    ImmutableArray[MethodInfo].Empty,
                    ImmutableArray[ImportedExtensionProperty].Empty,
                    ImmutableArray[ImportedExtensionIndexer].Empty,
                    ImmutableArray[
                        (Property ImportedExtensionProperty, SymbolicArgs ImmutableArray[TypeSymbol?])
                    ].Empty,
                    ImmutableArray[(Method MethodInfo, HolderType Type, SymbolicArgs ImmutableArray[TypeSymbol?])].Empty
                )
            }
        }

        /// Filters [`candidates`](paramref) to C# 15 imported extension indexers whose receiver accepts [`receiverType`](paramref) (#6335).
        internal func FilterImportedExtensionIndexers(
            candidates IEnumerable[ImportedExtensionIndexer],
            receiverType TypeSymbol,
            references ReferenceResolver? = nil
        ) ImmutableArray[ImportedExtensionIndexer] {
            let probe = ImportedExtensionProbeReceiver(UnwrapReceiverNullability(receiverType), references)
            if probe == nil {
                return ImmutableArray[ImportedExtensionIndexer].Empty
            }
            let liftedProbe = if receiverType.IsStatedNullable &&
                NullableLifting.GetEffectiveClrType(receiverType) is {} liftedClr &&
                (
                    !MemberLookupHandleQueries.TryGetLegacyClrType(probe, out var probeClr) ||
                        !ClrTypeUtilities.AreSame(liftedClr, probeClr)
                ) {
                ImportedTypeSymbol.GetWithoutNullability(liftedClr, NullabilityFreeReason.TypeStructure)
            } else {
                default(TypeSymbol?)
            }
            let hasErasedReceiverPart = TypeSymbol.ContainsSameCompilationUserType(receiverType) ||
                TypeSymbol.ContainsTypeParameter(receiverType)
            let imported = ImmutableArray.CreateBuilder[ImportedExtensionIndexer]()
            for candidate in candidates {
                let primaryAccessor = candidate.Getter ?? candidate.Setter
                if primaryAccessor == nil {
                    continue
                }
                try {
                    let matchedDirect = (
                        hasErasedReceiverPart ||
                            ClrOverloadResolution.MayAcceptExtensionReceiver(primaryAccessor, probe, nil, nil)
                    ) &&
                        AcceptsSymbolicExtensionReceiver(
                            primaryAccessor,
                            receiverType,
                            matchedLifted: false,
                            allowUnresolvedArgumentTypeParameters: true
                        )
                    let matchedLifted = !matchedDirect &&
                        liftedProbe != nil &&
                        (
                            hasErasedReceiverPart ||
                                ClrOverloadResolution.MayAcceptExtensionReceiver(primaryAccessor, liftedProbe, nil, nil)
                        ) &&
                        AcceptsSymbolicExtensionReceiver(
                            primaryAccessor,
                            receiverType,
                            matchedLifted: true,
                            allowUnresolvedArgumentTypeParameters: true
                        )
                    if matchedDirect || matchedLifted {
                        imported.Add(candidate)
                    }
                } catch (ex Exception) when !(ex is OutOfMemoryException) {
                    continue
                }
            }
            return imported.ToImmutable()
        }

        /// Filters [`candidates`](paramref) to C# 14/15 imported extension properties whose receiver accepts [`receiverType`](paramref) (#6335).
        internal func FilterImportedExtensionProperties(
            candidates IEnumerable[ImportedExtensionProperty],
            receiverType TypeSymbol,
            references ReferenceResolver? = nil
        ) ImmutableArray[ImportedExtensionProperty] {
            let probe = ImportedExtensionProbeReceiver(UnwrapReceiverNullability(receiverType), references)
            if probe == nil {
                return ImmutableArray[ImportedExtensionProperty].Empty
            }
            let liftedProbe = if receiverType.IsStatedNullable &&
                NullableLifting.GetEffectiveClrType(receiverType) is {} liftedClr &&
                (
                    !MemberLookupHandleQueries.TryGetLegacyClrType(probe, out var probeClr) ||
                        !ClrTypeUtilities.AreSame(liftedClr, probeClr)
                ) {
                ImportedTypeSymbol.GetWithoutNullability(liftedClr, NullabilityFreeReason.TypeStructure)
            } else {
                default(TypeSymbol?)
            }
            let imported = ImmutableArray.CreateBuilder[ImportedExtensionProperty]()
            for candidate in candidates {
                let primaryAccessor = candidate.Getter ?? candidate.Setter
                if primaryAccessor == nil {
                    continue
                }
                try {
                    let matchedDirect = ClrOverloadResolution.MayAcceptExtensionReceiver(
                        primaryAccessor,
                        probe,
                        nil,
                        nil
                    ) &&
                        AcceptsSymbolicExtensionReceiver(primaryAccessor, receiverType, matchedLifted: false)
                    let matchedLifted = !matchedDirect &&
                        liftedProbe != nil &&
                        ClrOverloadResolution.MayAcceptExtensionReceiver(primaryAccessor, liftedProbe, nil, nil) &&
                        AcceptsSymbolicExtensionReceiver(primaryAccessor, receiverType, matchedLifted: true)
                    if matchedDirect || matchedLifted {
                        imported.Add(candidate)
                    }
                } catch (ex Exception) when !(ex is OutOfMemoryException) {
                    continue
                }
            }
            return imported.ToImmutable()
        }

        /// Validates the original symbolic [`receiverType`](paramref) against [`primaryAccessor`](paramref)'s
        /// receiver parameter so erased CLR matches (e.g. `Cell[MyItem]` against `ref Cell<object>`) do not leak
        /// into `LookupMembers` (#6335).
        private func AcceptsSymbolicExtensionReceiver(
            primaryAccessor MethodInfo,
            receiverType TypeSymbol,
            matchedLifted bool,
            allowUnresolvedArgumentTypeParameters bool = false
        ) bool {
            let parameters = primaryAccessor.GetParameters()
            if parameters.Length == 0 {
                return false
            }
            let effectiveReceiver = if matchedLifted { receiverType } else { UnwrapReceiverNullability(receiverType) }
            var symTypeArgs = default(ImmutableArray[TypeSymbol?])
            if primaryAccessor.IsGenericMethodDefinition {
                let methodTypeParams = primaryAccessor.GetGenericArguments()
                let probeArgs = ImmutableArray.CreateBuilder[TypeSymbol?](parameters.Length)
                probeArgs.Add(effectiveReceiver)
                for var i = 1; i < parameters.Length; i++ {
                    probeArgs.Add(nil)
                }
                let inferred = MemberLookup.InferSymbolicMethodTypeArguments(
                    primaryAccessor,
                    probeArgs.MoveToImmutable()
                )
                if inferred.Length != methodTypeParams.Length {
                    return false
                }
                let clrTypeArgs = [methodTypeParams.Length]Type
                for var i = 0; i < methodTypeParams.Length; i++ {
                    let bound = inferred[i]
                    if bound == TypeSymbol.Error || MemberLookup.IsSymbolicInferenceConflict(bound) {
                        return false
                    }
                    if bound == nil {
                        // Issue #6388: preserve argument-inferred block type parameters as open symbols
                        // during indexer enumeration while requiring all receiver-mentioned parameters to bind.
                        if !allowUnresolvedArgumentTypeParameters ||
                            ClrOverloadResolution.MentionsGenericParameter(
                                parameters[0].ParameterType,
                                methodTypeParams[i]
                            ) {
                            return false
                        }
                        clrTypeArgs[i] = methodTypeParams[i]
                    } else {
                        clrTypeArgs[i] = NullableLifting.GetEffectiveClrType(bound) ??
                            MemberLookupHandleQueries.GetReflectionTypeOrNull(bound, allowSymbolicErasure: true) ??
                            typeof(object)
                    }
                }
                symTypeArgs = ImmutableArray.CreateRange(inferred)
                if !ClrOverloadResolution.SatisfiesGenericConstraints(
                    primaryAccessor,
                    clrTypeArgs,
                    symTypeArgs,
                    allowPartialUnresolvedTypeArgs: true
                ) {
                    return false
                }
            }
            var targetParamType = MemberLookup.GetClrMethodParameterTypeSymbol(
                effectiveReceiver,
                primaryAccessor,
                0,
                symTypeArgs
            )
            if targetParamType is ByRefTypeSymbol byRef && parameters[0].ParameterType.IsByRef {
                targetParamType = byRef.PointeeType
            }
            if targetParamType == TypeSymbol.Error {
                return false
            }
            if RefCapabilities.GetParameterRefKind(parameters[0]) == RefKind.Ref {
                return ByRefStorageMatching.AreSameStorageType(effectiveReceiver, targetParamType, out _, out _, out _)
            }
            return Conversion.Classify(effectiveReceiver, targetParamType).IsImplicit
        }

        /// Filters [`candidates`](paramref) to the imported extension methods whose first parameter can take
        /// [`receiverType`](paramref) (ADR-0212 question 12, issue #5480).
        /// @param candidates The imported extension methods in scope.
        /// @param receiverType The call or member-access receiver type.
        /// @returns The applicable extension methods, in the order of [`candidates`](paramref).
        internal func FilterImportedExtensionMethods(
            candidates IEnumerable[MethodInfo],
            receiverType TypeSymbol,
            references ReferenceResolver? = nil
        ) ImmutableArray[MethodInfo] {
            let probe = ImportedExtensionProbeReceiver(UnwrapReceiverNullability(receiverType), references)
            if probe == nil {
                return ImmutableArray[MethodInfo].Empty
            }
            let liftedProbe = if receiverType.IsStatedNullable &&
                NullableLifting.GetEffectiveClrType(receiverType) is {} liftedClr &&
                (
                    !MemberLookupHandleQueries.TryGetLegacyClrType(probe, out var probeClr) ||
                        !ClrTypeUtilities.AreSame(liftedClr, probeClr)
                ) {
                ImportedTypeSymbol.GetWithoutNullability(liftedClr, NullabilityFreeReason.TypeStructure)
            } else {
                default(TypeSymbol?)
            }
            let imported = ImmutableArray.CreateBuilder[MethodInfo]()
            for candidate in candidates {
                // Whether a generic candidate's constraints hold is found by closing it, and a
                // closing that the runtime rejects (a `MemoryExtensions` overload over a
                // string, say) means the candidate does not apply. One such candidate must not
                // drop the others.
                try {
                    if ClrOverloadResolution.MayAcceptExtensionReceiver(candidate, probe, nil, nil) ||
                        (
                            liftedProbe != nil &&
                                ClrOverloadResolution.MayAcceptExtensionReceiver(candidate, liftedProbe, nil, nil)
                        ) {
                        imported.Add(candidate)
                    }
                } catch (ex Exception) when !(ex is OutOfMemoryException) {
                    continue
                }
            }
            return imported.ToImmutable()
        }

        private func UnwrapReceiverNullability(type TypeSymbol) TypeSymbol -> type.UnwrapAnyNullability()

        // A receiver without a CLR shape of its own is probed through the shape a call projects it to (see
        // `ExpressionBinder.TryBindImportedExtensionCall`): its erased CLR type, and for a declared class whose
        // erasure is absent or `object`, the interface it implements.
        private func ImportedExtensionProbeReceiver(
            receiverType TypeSymbol,
            references ReferenceResolver? = nil
        ) TypeSymbol? {
            if MemberLookupHandleQueries.HasLegacyClrType(receiverType) &&
                !TypeSymbol.ContainsSameCompilationUserType(receiverType) {
                return receiverType
            }
            var projected Type? = nil
            if TryProjectMetadataReceiverToClrType(receiverType, references, out var metadataClr) &&
                metadataClr != nil {
                projected = metadataClr
            } else if !MemberLookup.TryProjectErasedClrType(receiverType, references, out projected) {
                projected = nil
            }
            if receiverType is StructSymbol{IsClass: true} userClass &&
                (projected == nil || projected.IsSameAs(typeof(object))) &&
                ExpressionBinder.TryProjectUserClassReceiverInterface(userClass, out var implemented) {
                projected = implemented
            }
            return if projected == nil {
                default(TypeSymbol?)
            } else {
                ImportedTypeSymbol.GetWithoutNullability(projected, NullabilityFreeReason.TypeStructure)
            }
        }

        // Projects a handle-backed metadata receiver onto the active resolver's CLR shape so
        // imported extension-member filtering covers handle-backed types while preserving
        // value-type Nullable<T> arguments and array elements (ADR-0209 PR 6b).
        private func TryProjectMetadataReceiverToClrType(
            type TypeSymbol,
            references ReferenceResolver?,
            out clrType Type?
        ) bool {
            clrType = nil
            let resolver = references ?? ReferenceResolver.Default()
            let unwrapped = MetadataMemberLookup.StripModifiers(type.StripReferenceNullability(deep: false))
            if unwrapped.TryGetValueNullableUnderlying(out var valueUnderlying) {
                if !TryProjectMetadataReceiverToClrType(valueUnderlying, resolver, out var underlyingClr) ||
                    underlyingClr == nil {
                    return false
                }
                return NullableLifting.TryConstructNullable(resolver, underlyingClr, out clrType)
            }
            switch unwrapped {
                case def is MetadataTypeSymbol {
                    return resolver.TryResolveMetadataType(def, out clrType)
                }
                case constructed is ConstructedMetadataTypeSymbol {
                    if !resolver.TryResolveMetadataType(constructed.Definition, out var openClr) || openClr == nil {
                        return false
                    }
                    let clrArgs = [constructed.TypeArguments.Length]Type
                    for var i = 0; i < constructed.TypeArguments.Length; i++ {
                        let arg = constructed.TypeArguments[i]
                        if TryProjectMetadataReceiverToClrType(arg, resolver, out var mappedArg) && mappedArg != nil {
                            clrArgs[i] = mappedArg
                        } else if MemberLookupHandleQueries.TryGetLegacyClrType(arg, out var rawArgClr) &&
                            resolver.TryMapClrTypeToReferences(rawArgClr, out var remappedArg) &&
                            remappedArg != nil {
                            clrArgs[i] = remappedArg
                        } else if resolver.TryResolveType(
                            "System.Object",
                            requireExternalVisibility: false,
                            out var objClr
                        ) &&
                            objClr != nil {
                            clrArgs[i] = objClr
                        } else {
                            return false
                        }
                    }
                    try {
                        clrType = openClr.MakeGenericType(clrArgs)
                        return true
                    } catch (Exception) {
                        return false
                    }
                }
                case arr is MetadataArrayTypeSymbol {
                    if !TryProjectMetadataReceiverToClrType(arr.ElementType, resolver, out var elemClr) ||
                        elemClr == nil {
                        return false
                    }
                    clrType = if arr.IsVector { elemClr.MakeArrayType() } else { elemClr.MakeArrayType(1) }
                    return true
                }
                case rect is RectangularArrayTypeSymbol when !MemberLookupHandleQueries.HasLegacyClrType(rect) {
                    if !TryProjectMetadataReceiverToClrType(rect.ElementType, resolver, out var elemClr) ||
                        elemClr == nil {
                        return false
                    }
                    clrType = elemClr.MakeArrayType(rect.Rank)
                    return true
                }
                default {
                    if MemberLookupHandleQueries.TryGetLegacyClrType(unwrapped, out var builtInClr) &&
                        resolver.TryMapClrTypeToReferences(builtInClr, out var mapped) &&
                        mapped != nil {
                        clrType = mapped
                        return true
                    }
                    return false
                }
            }
        }

        internal func IsUnsupportedRichBaseArgument(
            initializer BaseConstructorInitializer,
            argumentIndex int32,
            argumentType TypeSymbol
        ) bool -> GetRichBaseArgumentRefKind(initializer, argumentIndex) != RefKind.None ||
            argumentType is ByRefTypeSymbol ||
            argumentType is PointerTypeSymbol ||
            argumentType is FunctionPointerTypeSymbol ||
            TypeSymbol.IsByRefLike(argumentType)

        private func GetRichBaseArgumentRefKind(initializer BaseConstructorInitializer, argumentIndex int32) RefKind {
            if argumentIndex < initializer.ArgumentRefKinds.Length {
                return initializer.ArgumentRefKinds[argumentIndex]
            }
            let parameters = initializer.GSharpConstructor?.Parameters ??
                initializer.GSharpBaseType?.PrimaryConstructorParameters ??
                ImmutableArray[ParameterSymbol].Empty
            return if argumentIndex < parameters.Length { parameters[argumentIndex].RefKind } else { RefKind.None }
        }

        private func CreateRichBindingMethod(
            method FunctionSymbol,
            classToOuterTypeParameters Dictionary[TypeParameterSymbol, TypeSymbol],
            out parameterMap Dictionary[VariableSymbol, VariableSymbol]
        ) FunctionSymbol {
            parameterMap = Dictionary[VariableSymbol, VariableSymbol]()
            if classToOuterTypeParameters.Count == 0 {
                return method
            }
            let parameters = method
                .Parameters
                .Select(
                    (parameter ParameterSymbol) -> ParameterSymbol(
                        parameter,
                        StructSymbol.SubstituteTypeParameters(parameter.Type, classToOuterTypeParameters)!!,
                        parameter.DeclaringSyntax
                    )
                )
                .ToImmutableArray()
            let binding = FunctionSymbol(
                method.Name,
                parameters,
                StructSymbol.SubstituteTypeParameters(method.Type, classToOuterTypeParameters)!!,
                method.Declaration,
                method.Package,
                method.Accessibility,
                method.ReceiverType,
                method.IsOpen,
                method.IsOverride
            ){ReturnRefKind = method.ReturnRefKind, IsAsync = method.IsAsync, IsUnsafe = method.IsUnsafe}
            binding.TypeParameters = method.TypeParameters
            binding.SetAttributes(method.Attributes)
            for var i = 0; i < parameters.Length; i++ {
                parameterMap[parameters[i]] = method.Parameters[i]
            }
            if binding.ThisParameter is {} bindingThis && method.ThisParameter is {} methodThis {
                parameterMap[bindingThis] = methodThis
            }
            return binding
        }

        private func CreateUserAdapterMethod(
            syntax SyntaxNode,
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot FunctionSymbol,
            slotOwner InterfaceSymbol,
            sourceMethod FunctionSymbol,
            interfaceSlot FunctionSymbol? = nil
        )(Method FunctionSymbol, Body BoundBlockStatement) {
            let parameters = slot
                .Parameters
                .Select((parameter ParameterSymbol) -> ParameterSymbol(parameter, parameter.Type))
                .ToImmutableArray()
            let method = FunctionSymbol(
                slot.Name,
                parameters,
                slot.Type,
                declaration: nil,
                slot.Package,
                Accessibility.Private,
                adapter
            ){
                ReturnRefKind = slot.ReturnRefKind,
                ExplicitInterfaceMember = interfaceSlot ?? slot,
                ExplicitInterfaceClauseTarget = slotOwner
            }
            if slot.HasUnscopedRef {
                method.MarkUnscopedRef()
            }
            method.TypeParameters = slot.TypeParameters
            let receiver = AdapterSourceReceiver(adapter, method, sourceField, sourceMemberType, handleMode)
            let arguments = parameters
                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, syntax))
                .ToImmutableArray()
            let call = BoundUserInstanceCallExpression(syntax, receiver, sourceMethod, arguments, slot.Type){
                MethodTypeArguments = slot.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()
            }
            return (method, AdapterMethodBody(call, slot.Type, slot.ReturnRefKind))
        }

        private func CreateUserTargetImportedSourceAdapterMethod(
            syntax SyntaxNode,
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot FunctionSymbol,
            slotOwner InterfaceSymbol,
            sourceMethod MethodInfo,
            interfaceSlot FunctionSymbol? = nil
        )(Method FunctionSymbol, Body BoundBlockStatement) {
            let parameters = slot
                .Parameters
                .Select((parameter ParameterSymbol) -> ParameterSymbol(parameter, parameter.Type))
                .ToImmutableArray()
            let method = FunctionSymbol(
                slot.Name,
                parameters,
                slot.Type,
                declaration: nil,
                slot.Package,
                Accessibility.Private,
                adapter
            ){
                ReturnRefKind = slot.ReturnRefKind,
                ExplicitInterfaceMember = interfaceSlot ?? slot,
                ExplicitInterfaceClauseTarget = slotOwner,
                TypeParameters = slot.TypeParameters
            }
            if slot.HasUnscopedRef {
                method.MarkUnscopedRef()
            }
            let receiver = AdapterSourceReceiver(adapter, method, sourceField, sourceMemberType, handleMode)
            let callableSourceMethod = if sourceMethod.IsGenericMethodDefinition {
                sourceMethod.MakeGenericMethod(sourceMethod.GetGenericArguments())
            } else {
                sourceMethod
            }
            let call = BoundImportedInstanceCallExpression(
                syntax,
                receiver,
                callableSourceMethod,
                slot.Type,
                parameters
                    .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, syntax))
                    .ToImmutableArray(),
                callableSourceMethod.GetParameters().Select(GetAdapterRefKind).ToImmutableArray(),
                typeArgumentSymbols: slot.TypeParameters.Cast[TypeSymbol?]().ToImmutableArray()
            )
            return (method, AdapterMethodBody(call, slot.Type, slot.ReturnRefKind))
        }

        private func CreateImportedAdapterContractEvent(eventInfo EventInfo, owner TypeSymbol) EventSymbol {
            var eventType = MemberLookup.GetClrEventHandlerTypeSymbol(owner, eventInfo)
            if MemberLookup.TryGetDelegateFunctionTypeFromSymbol(eventType, out var functionType) {
                eventType = functionType
            }
            let contract = EventSymbol(
                eventInfo.Name,
                eventType,
                Accessibility.Public,
                isFieldLike: false,
                isVirtual: false,
                isOverride: false
            )
            if eventInfo.AddMethod?.IsPublic == true {
                contract.AddMethodSymbol = FunctionSymbol(
                    "add_${eventInfo.Name}",
                    ImmutableArray.Create(ParameterSymbol("value", eventType)),
                    TypeSymbol.Void,
                    declaration: nil,
                    $package: nil,
                    Accessibility.Public
                ){IsSpecialName = true}
            }
            if eventInfo.RemoveMethod?.IsPublic == true {
                contract.RemoveMethodSymbol = FunctionSymbol(
                    "remove_${eventInfo.Name}",
                    ImmutableArray.Create(ParameterSymbol("value", eventType)),
                    TypeSymbol.Void,
                    declaration: nil,
                    $package: nil,
                    Accessibility.Public
                ){IsSpecialName = true}
            }
            return contract
        }

        private func CreateUserAdapterProperty(
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot PropertySymbol,
            slotOwner InterfaceSymbol,
            interfaceSlot PropertySymbol,
            sourceProperty PropertySymbol,
            sourcePropertyOwner TypeSymbol
        )(Property PropertySymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
            let indexParameters = slot
                .Parameters
                .Select((parameter ParameterSymbol) -> ParameterSymbol(parameter, parameter.Type))
                .ToImmutableArray()
            let property = PropertySymbol(
                slot.Name,
                slot.Type,
                Accessibility.Private,
                slot.HasGetter,
                slot.HasSetter,
                isAutoProperty: false,
                isVirtual: false,
                isOverride: false,
                setterParameterName: slot.SetterParameterName
            ){
                IsIndexer = slot.IsIndexer,
                Parameters = indexParameters,
                ReturnRefKind = slot.ReturnRefKind,
                ExplicitInterfaceMember = interfaceSlot,
                ExplicitInterfaceClauseTarget = slotOwner
            }
            let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
            if slot.HasGetter {
                let getter = FunctionSymbol(
                    "get_${slot.Name}",
                    indexParameters,
                    slot.Type,
                    declaration: nil,
                    slot.GetterSymbol?.Package,
                    Accessibility.Private,
                    adapter
                ){ReturnRefKind = slot.ReturnRefKind, IsSpecialName = true}
                if slot.GetterSymbol?.HasUnscopedRef == true {
                    getter.MarkUnscopedRef()
                }
                property.GetterSymbol = getter
                let receiver = AdapterSourceReceiver(adapter, getter, sourceField, sourceMemberType, handleMode)
                let indexerReceiver = if !object.ReferenceEquals(sourcePropertyOwner, receiver.Type) {
                    cast[BoundExpression](BoundConversionExpression(nil, sourcePropertyOwner, receiver))
                } else {
                    receiver
                }
                let access BoundExpression = if slot.IsIndexer {
                    cast[BoundExpression](
                        BoundUserInstanceCallExpression(
                            nil,
                            indexerReceiver,
                            Invariant.Required(
                                sourceProperty.GetterSymbol,
                                "a matched getter contract has a source getter",
                                expression: "sourceProperty.GetterSymbol"
                            ),
                            indexParameters
                                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                                .ToImmutableArray(),
                            slot.Type
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundPropertyAccessExpression(
                            nil,
                            receiver,
                            sourcePropertyOwner as StructSymbol,
                            sourceProperty,
                            substitutedType: slot.Type,
                            narrowedType: nil,
                            interfaceType: sourcePropertyOwner as InterfaceSymbol
                        )
                    )
                }
                bodies[getter] = AdapterMethodBody(access, slot.Type, slot.ReturnRefKind)
            }
            if slot.HasSetter {
                let value = ParameterSymbol(slot.SetterParameterName, slot.Type)
                let setterParameters = indexParameters.Add(value)
                let setter = FunctionSymbol(
                    "set_${slot.Name}",
                    setterParameters,
                    TypeSymbol.Void,
                    declaration: nil,
                    slot.SetterSymbol?.Package,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true, IsInitOnlySetter = slot.IsInitOnly}
                property.SetterSymbol = setter
                let receiver = AdapterSourceReceiver(adapter, setter, sourceField, sourceMemberType, handleMode)
                let indexerReceiver = if !object.ReferenceEquals(sourcePropertyOwner, receiver.Type) {
                    cast[BoundExpression](BoundConversionExpression(nil, sourcePropertyOwner, receiver))
                } else {
                    receiver
                }
                let assignment BoundExpression = if slot.IsIndexer {
                    cast[BoundExpression](
                        BoundUserInstanceCallExpression(
                            nil,
                            indexerReceiver,
                            Invariant.Required(
                                sourceProperty.SetterSymbol,
                                "a matched setter contract has a source setter",
                                expression: "sourceProperty.SetterSymbol"
                            ),
                            indexParameters
                                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                                .Append(BoundVariableExpression(nil, value))
                                .ToImmutableArray(),
                            TypeSymbol.Void
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundPropertyAssignmentExpression(
                            nil,
                            receiver,
                            sourcePropertyOwner as StructSymbol,
                            sourceProperty,
                            BoundVariableExpression(nil, value),
                            substitutedType: slot.Type,
                            interfaceType: sourcePropertyOwner as InterfaceSymbol
                        )
                    )
                }
                bodies[setter] = AdapterMethodBody(assignment, TypeSymbol.Void)
            }
            return (property, bodies)
        }

        private func CreateUserTargetImportedSourceAdapterProperty(
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot PropertySymbol,
            slotOwner InterfaceSymbol,
            interfaceSlot PropertySymbol,
            sourceProperty PropertyInfo
        )(Property PropertySymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
            let indexParameters = slot
                .Parameters
                .Select((parameter ParameterSymbol) -> ParameterSymbol(parameter, parameter.Type))
                .ToImmutableArray()
            let property = PropertySymbol(
                slot.Name,
                slot.Type,
                Accessibility.Private,
                slot.HasGetter,
                slot.HasSetter,
                isAutoProperty: false,
                isVirtual: false,
                isOverride: false,
                setterParameterName: slot.SetterParameterName
            ){
                IsIndexer = slot.IsIndexer,
                Parameters = indexParameters,
                ReturnRefKind = slot.ReturnRefKind,
                ExplicitInterfaceMember = interfaceSlot,
                ExplicitInterfaceClauseTarget = slotOwner
            }
            let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
            if slot.HasGetter {
                let getter = FunctionSymbol(
                    "get_${slot.Name}",
                    indexParameters,
                    slot.Type,
                    declaration: nil,
                    slot.GetterSymbol?.Package,
                    Accessibility.Private,
                    adapter
                ){ReturnRefKind = slot.ReturnRefKind, IsSpecialName = true}
                if slot.GetterSymbol?.HasUnscopedRef == true {
                    getter.MarkUnscopedRef()
                }
                property.GetterSymbol = getter
                let receiver = AdapterSourceReceiver(adapter, getter, sourceField, sourceMemberType, handleMode)
                let access BoundExpression = if slot.IsIndexer {
                    cast[BoundExpression](
                        BoundClrIndexExpression(
                            nil,
                            receiver,
                            sourceProperty,
                            indexParameters
                                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                                .ToImmutableArray(),
                            slot.Type
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundClrPropertyAccessExpression(
                            nil,
                            receiver,
                            sourceProperty,
                            slot.Type,
                            staticContainerType: sourceMemberType
                        )
                    )
                }
                bodies[getter] = AdapterMethodBody(access, slot.Type, slot.ReturnRefKind)
            }
            if slot.HasSetter {
                let value = ParameterSymbol(slot.SetterParameterName, slot.Type)
                let setter = FunctionSymbol(
                    "set_${slot.Name}",
                    indexParameters.Add(value),
                    TypeSymbol.Void,
                    declaration: nil,
                    slot.SetterSymbol?.Package,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true, IsInitOnlySetter = slot.IsInitOnly}
                property.SetterSymbol = setter
                let receiver = AdapterSourceReceiver(adapter, setter, sourceField, sourceMemberType, handleMode)
                let assignment BoundExpression = if slot.IsIndexer {
                    cast[BoundExpression](
                        BoundClrIndexAssignmentExpression.WithExpressionTarget(
                            nil,
                            receiver,
                            sourceProperty,
                            indexParameters
                                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                                .ToImmutableArray(),
                            BoundVariableExpression(nil, value),
                            slot.Type
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundClrPropertyAssignmentExpression(
                            nil,
                            receiver,
                            sourceProperty,
                            BoundVariableExpression(nil, value),
                            slot.Type,
                            staticContainerType: sourceMemberType
                        )
                    )
                }
                bodies[setter] = AdapterMethodBody(assignment, TypeSymbol.Void)
            }
            return (property, bodies)
        }

        private func CreateImportedAdapterProperty(
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot PropertyInfo,
            slotOwner TypeSymbol,
            sourceProperty PropertyInfo
        )(Property PropertySymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
            let slotParameters = slot.GetIndexParameters()
            let indexParameters = slotParameters
                .Select(
                    (parameter ParameterInfo, index int32) -> RefCapabilities.CreateParameterSymbol(
                        parameter,
                        MemberLookup.GetIndexerParameterTypeSymbol(slotOwner, slot, index),
                        "arg${parameter.Position}"
                    )
                )
                .ToImmutableArray()
            var propertyType = MemberLookup.GetClrPropertyTypeSymbol(slotOwner, slot)
            if propertyType is ByRefTypeSymbol byRefType {
                propertyType = byRefType.PointeeType
            }
            let property = PropertySymbol(
                slot.Name,
                propertyType,
                Accessibility.Private,
                slot.CanRead,
                slot.CanWrite,
                isAutoProperty: false,
                isVirtual: false,
                isOverride: false,
                isInitOnly: slot.SetMethod != nil && IsAdapterInitOnly(slot.SetMethod!!)
            ){
                IsIndexer = slotParameters.Length > 0,
                Parameters = indexParameters,
                ReturnRefKind = if slot.GetMethod == nil {
                    RefKind.None
                } else {
                    RefCapabilities.GetReturnRefKind(slot.GetMethod)
                },
                ExplicitInterfaceGetterSlot = slot.GetMethod,
                ExplicitInterfaceSetterSlot = slot.SetMethod,
                ExplicitInterfaceSlotContainingType = slotOwner
            }
            let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
            if slot.GetMethod != nil {
                let getter = FunctionSymbol(
                    "get_${slot.Name}",
                    indexParameters,
                    propertyType,
                    declaration: nil,
                    $package: nil,
                    Accessibility.Private,
                    adapter
                ){ReturnRefKind = property.ReturnRefKind, IsSpecialName = true}
                if HasAdapterMethodUnscopedRef(slot.GetMethod!!) {
                    getter.MarkUnscopedRef()
                }
                property.GetterSymbol = getter
                let receiver = AdapterSourceReceiver(adapter, getter, sourceField, sourceMemberType, handleMode)
                let access BoundExpression = if property.IsIndexer {
                    cast[BoundExpression](
                        BoundClrIndexExpression(
                            nil,
                            receiver,
                            sourceProperty,
                            indexParameters
                                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                                .ToImmutableArray(),
                            propertyType
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundClrPropertyAccessExpression(
                            nil,
                            receiver,
                            sourceProperty,
                            propertyType,
                            staticContainerType: sourceMemberType
                        )
                    )
                }
                bodies[getter] = AdapterMethodBody(access, propertyType, property.ReturnRefKind)
            }
            if slot.SetMethod != nil {
                let value = ParameterSymbol("value", propertyType)
                let setter = FunctionSymbol(
                    "set_${slot.Name}",
                    indexParameters.Add(value),
                    TypeSymbol.Void,
                    declaration: nil,
                    $package: nil,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true, IsInitOnlySetter = property.IsInitOnly}
                property.SetterSymbol = setter
                let receiver = AdapterSourceReceiver(adapter, setter, sourceField, sourceMemberType, handleMode)
                let assignment BoundExpression = if property.IsIndexer {
                    cast[BoundExpression](
                        BoundClrIndexAssignmentExpression.WithExpressionTarget(
                            nil,
                            receiver,
                            sourceProperty,
                            indexParameters
                                .Select((parameter ParameterSymbol) -> Binder.ForwardAdapterParameter(parameter, nil))
                                .ToImmutableArray(),
                            BoundVariableExpression(nil, value),
                            propertyType
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundClrPropertyAssignmentExpression(
                            nil,
                            receiver,
                            sourceProperty,
                            BoundVariableExpression(nil, value),
                            propertyType,
                            staticContainerType: sourceMemberType
                        )
                    )
                }
                bodies[setter] = AdapterMethodBody(assignment, TypeSymbol.Void)
            }
            return (property, bodies)
        }

        private func CreateUserAdapterEvent(
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot EventSymbol,
            slotOwner InterfaceSymbol,
            interfaceSlot EventSymbol,
            sourceEvent EventSymbol,
            sourceEventOwner TypeSymbol
        )(Event EventSymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
            let eventSymbol = EventSymbol(
                slot.Name,
                slot.Type,
                Accessibility.Private,
                isFieldLike: false,
                isVirtual: false,
                isOverride: false
            ){ExplicitInterfaceMember = interfaceSlot, ExplicitInterfaceClauseTarget = slotOwner}
            let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
            if slot.AddMethodSymbol != nil && sourceEvent.AddMethodSymbol != nil {
                let parameter = ParameterSymbol("value", slot.Type)
                let add = FunctionSymbol(
                    "add_${slot.Name}",
                    ImmutableArray.Create(parameter),
                    TypeSymbol.Void,
                    declaration: nil,
                    slot.AddMethodSymbol!!.Package,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true}
                eventSymbol.AddMethodSymbol = add
                let receiver = AdapterSourceReceiver(adapter, add, sourceField, sourceMemberType, handleMode)
                let call = BoundEventSubscriptionExpression(
                    nil,
                    receiver,
                    sourceEventOwner,
                    sourceEvent,
                    BoundVariableExpression(nil, parameter),
                    isAdd: true,
                    slot.Type
                )
                bodies[add] = AdapterMethodBody(call, TypeSymbol.Void)
            }
            if slot.RemoveMethodSymbol != nil && sourceEvent.RemoveMethodSymbol != nil {
                let parameter = ParameterSymbol("value", slot.Type)
                let remove = FunctionSymbol(
                    "remove_${slot.Name}",
                    ImmutableArray.Create(parameter),
                    TypeSymbol.Void,
                    declaration: nil,
                    slot.RemoveMethodSymbol!!.Package,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true}
                eventSymbol.RemoveMethodSymbol = remove
                let receiver = AdapterSourceReceiver(adapter, remove, sourceField, sourceMemberType, handleMode)
                let call = BoundEventSubscriptionExpression(
                    nil,
                    receiver,
                    sourceEventOwner,
                    sourceEvent,
                    BoundVariableExpression(nil, parameter),
                    isAdd: false,
                    slot.Type
                )
                bodies[remove] = AdapterMethodBody(call, TypeSymbol.Void)
            }
            return (eventSymbol, bodies)
        }

        private func CreateUserTargetImportedSourceAdapterEvent(
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot EventSymbol,
            slotOwner InterfaceSymbol,
            interfaceSlot EventSymbol,
            sourceEvent EventInfo
        )(Event EventSymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
            let eventSymbol = EventSymbol(
                slot.Name,
                slot.Type,
                Accessibility.Private,
                isFieldLike: false,
                isVirtual: false,
                isOverride: false
            ){ExplicitInterfaceMember = interfaceSlot, ExplicitInterfaceClauseTarget = slotOwner}
            let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
            if slot.AddMethodSymbol != nil && sourceEvent.AddMethod != nil {
                let parameter = ParameterSymbol("value", slot.Type)
                let add = FunctionSymbol(
                    "add_${slot.Name}",
                    ImmutableArray.Create(parameter),
                    TypeSymbol.Void,
                    declaration: nil,
                    slot.AddMethodSymbol!!.Package,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true}
                eventSymbol.AddMethodSymbol = add
                let receiver = AdapterSourceReceiver(adapter, add, sourceField, sourceMemberType, handleMode)
                let call = BoundClrEventSubscriptionExpression(
                    nil,
                    receiver,
                    sourceEvent,
                    BoundVariableExpression(nil, parameter),
                    isAdd: true,
                    eventContainingType: sourceMemberType
                )
                bodies[add] = AdapterMethodBody(call, TypeSymbol.Void)
            }
            if slot.RemoveMethodSymbol != nil && sourceEvent.RemoveMethod != nil {
                let parameter = ParameterSymbol("value", slot.Type)
                let remove = FunctionSymbol(
                    "remove_${slot.Name}",
                    ImmutableArray.Create(parameter),
                    TypeSymbol.Void,
                    declaration: nil,
                    slot.RemoveMethodSymbol!!.Package,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true}
                eventSymbol.RemoveMethodSymbol = remove
                let receiver = AdapterSourceReceiver(adapter, remove, sourceField, sourceMemberType, handleMode)
                let call = BoundClrEventSubscriptionExpression(
                    nil,
                    receiver,
                    sourceEvent,
                    BoundVariableExpression(nil, parameter),
                    isAdd: false,
                    eventContainingType: sourceMemberType
                )
                bodies[remove] = AdapterMethodBody(call, TypeSymbol.Void)
            }
            return (eventSymbol, bodies)
        }

        private func CreateImportedAdapterEvent(
            adapter StructSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool,
            slot EventInfo,
            slotOwner TypeSymbol,
            sourceEvent EventInfo
        )(Event EventSymbol, Bodies Dictionary[FunctionSymbol, BoundBlockStatement]) {
            let eventType = MemberLookup.GetClrEventHandlerTypeSymbol(slotOwner, slot)
            let eventSymbol = EventSymbol(
                slot.Name,
                eventType,
                Accessibility.Private,
                isFieldLike: false,
                isVirtual: false,
                isOverride: false
            ){
                ExplicitInterfaceAddSlot = slot.AddMethod,
                ExplicitInterfaceRemoveSlot = slot.RemoveMethod,
                ExplicitInterfaceSlotContainingType = slotOwner
            }
            let bodies = Dictionary[FunctionSymbol, BoundBlockStatement]()
            if slot.AddMethod != nil && sourceEvent.AddMethod != nil {
                let parameter = ParameterSymbol("value", eventType)
                let add = FunctionSymbol(
                    "add_${slot.Name}",
                    ImmutableArray.Create(parameter),
                    TypeSymbol.Void,
                    declaration: nil,
                    $package: nil,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true}
                eventSymbol.AddMethodSymbol = add
                let receiver = AdapterSourceReceiver(adapter, add, sourceField, sourceMemberType, handleMode)
                let call = BoundClrEventSubscriptionExpression(
                    nil,
                    receiver,
                    sourceEvent,
                    BoundVariableExpression(nil, parameter),
                    isAdd: true,
                    eventContainingType: sourceMemberType
                )
                bodies[add] = AdapterMethodBody(call, TypeSymbol.Void)
            }
            if slot.RemoveMethod != nil && sourceEvent.RemoveMethod != nil {
                let parameter = ParameterSymbol("value", eventType)
                let remove = FunctionSymbol(
                    "remove_${slot.Name}",
                    ImmutableArray.Create(parameter),
                    TypeSymbol.Void,
                    declaration: nil,
                    $package: nil,
                    Accessibility.Private,
                    adapter
                ){IsSpecialName = true}
                eventSymbol.RemoveMethodSymbol = remove
                let receiver = AdapterSourceReceiver(adapter, remove, sourceField, sourceMemberType, handleMode)
                let call = BoundClrEventSubscriptionExpression(
                    nil,
                    receiver,
                    sourceEvent,
                    BoundVariableExpression(nil, parameter),
                    isAdd: false,
                    eventContainingType: sourceMemberType
                )
                bodies[remove] = AdapterMethodBody(call, TypeSymbol.Void)
            }
            return (eventSymbol, bodies)
        }

        private func ForwardAdapterParameter(parameter ParameterSymbol, syntax SyntaxNode?) BoundExpression {
            if !RefCapabilities.IsByRefKind(parameter.RefKind) {
                return BoundVariableExpression(syntax, parameter)
            }
            return BoundAddressOfExpression(
                syntax,
                BoundVariableExpression(syntax, parameter),
                unmanaged: false,
                isReadOnly: RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind)
            )
        }

        private func AdapterSourceReceiver(
            adapter StructSymbol,
            method FunctionSymbol,
            sourceField FieldSymbol,
            sourceMemberType TypeSymbol,
            handleMode bool
        ) BoundExpression {
            let field = BoundFieldAccessExpression(
                nil,
                BoundVariableExpression(
                    nil,
                    Invariant.Required(
                        method.ThisParameter,
                        "adapter methods have a receiver",
                        expression: "method.ThisParameter"
                    )
                ),
                adapter,
                sourceField
            )
            return if handleMode {
                cast[BoundExpression](BoundDereferenceExpression(nil, ManagedReferenceTypes.Borrow(field)))
            } else {
                cast[BoundExpression](field)
            }
        }

        private func AdapterMethodBody(
            call BoundExpression,
            returnType TypeSymbol,
            returnRefKind RefKind = RefKind.None
        ) BoundBlockStatement {
            if returnRefKind != RefKind.None {
                return BoundBlockStatement(
                    nil,
                    ImmutableArray.Create[BoundStatement](
                        BoundReturnStatement(
                            nil,
                            BoundAddressOfExpression(
                                nil,
                                call,
                                unmanaged: false,
                                isReadOnly: returnRefKind == RefKind.RefReadOnly
                            ),
                            isRef: true
                        )
                    )
                )
            }
            let statements = if returnType == TypeSymbol.Void {
                ImmutableArray.Create[BoundStatement](
                    BoundExpressionStatement(nil, call),
                    BoundReturnStatement(nil, nil)
                )
            } else {
                ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, call))
            }
            return BoundBlockStatement(nil, statements)
        }

        private func UserAdapterSlotsEquivalent(left FunctionSymbol, right FunctionSymbol) bool {
            if left.Name != right.Name ||
                left.TypeParameters.Length != right.TypeParameters.Length ||
                left.Parameters.Length != right.Parameters.Length ||
                left.ReturnRefKind != right.ReturnRefKind ||
                left.HasUnscopedRef != right.HasUnscopedRef ||
                !AdapterTypesMatch(left.Type, right.Type) {
                return false
            }
            for var i = 0; i < left.Parameters.Length; i++ {
                if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                    left.Parameters[i].RefKind,
                    right.Parameters[i].RefKind
                ) ||
                    !AdapterTypesMatch(left.Parameters[i].Type, right.Parameters[i].Type) {
                    return false
                }
            }
            return true
        }

        private func UserAdapterPropertySlotsEquivalent(
            left PropertySymbol,
            right PropertySymbol
        ) bool -> left.Name == right.Name &&
            AdapterTypesMatch(left.Type, right.Type) &&
            (
                (left.GetterSymbol == nil && right.GetterSymbol == nil) ||
                    (
                        left.GetterSymbol != nil &&
                            right.GetterSymbol != nil &&
                            UserAdapterSlotsEquivalent(left.GetterSymbol!!, right.GetterSymbol!!)
                    )
            ) &&
            (
                (left.SetterSymbol == nil && right.SetterSymbol == nil) ||
                    (
                        left.SetterSymbol != nil &&
                            right.SetterSymbol != nil &&
                            UserAdapterSlotsEquivalent(left.SetterSymbol!!, right.SetterSymbol!!)
                    )
            )

        private func ImportedMethodContractsMatch(target MethodInfo, source MethodInfo) bool {
            if target.IsGenericMethodDefinition != source.IsGenericMethodDefinition ||
                target.GetGenericArguments().Length != source.GetGenericArguments().Length ||
                RefCapabilities.GetReturnRefKind(target) != RefCapabilities.GetReturnRefKind(source) ||
                !AdapterParameterMetadataSupported(target.ReturnParameter) ||
                !AdapterParameterMetadataSupported(source.ReturnParameter) ||
                !AdapterParameterMetadataMatches(target.ReturnParameter, source.ReturnParameter) ||
                !ImportedAdapterTypesMatch(target.ReturnType, source.ReturnType) ||
                !ImportedMethodNullabilityMatches(target, source) ||
                !ImportedGenericConstraintsMatch(target, source) {
                return false
            }
            let targetParameters = target.GetParameters()
            let sourceParameters = source.GetParameters()
            if targetParameters.Length != sourceParameters.Length {
                return false
            }
            for var i = 0; i < targetParameters.Length; i++ {
                let targetType = ClrNullability.GetParameterTypeSymbol(targetParameters[i])
                let sourceType = ClrNullability.GetParameterTypeSymbol(sourceParameters[i])
                if !RefCapabilities.ImportedParameterContractsMatch(
                    targetParameters[i],
                    targetType,
                    sourceParameters[i],
                    sourceType
                ) ||
                    !AdapterParameterMetadataSupported(targetParameters[i]) ||
                    !AdapterParameterMetadataSupported(sourceParameters[i]) ||
                    !AdapterParameterMetadataMatches(targetParameters[i], sourceParameters[i]) ||
                    !ImportedAdapterTypesMatch(targetParameters[i].ParameterType, sourceParameters[i].ParameterType) {
                    return false
                }
            }
            return true
        }

        private func ImportedGenericConstraintsMatch(
            target MethodInfo,
            source MethodInfo,
            targetOwner TypeSymbol? = nil,
            sourceOwner TypeSymbol? = nil
        ) bool {
            let targetParameters = target.GetGenericArguments()
            let sourceParameters = source.GetGenericArguments()
            let targetMap = Dictionary[Type, TypeSymbol]()
            let sourceMap = Dictionary[Type, TypeSymbol]()
            for var i = 0; i < targetParameters.Length; i++ {
                let parameter = TypeParameterSymbol(
                    targetParameters[i].Name,
                    i,
                    TypeParameterConstraint.Any,
                    TypeParameterVariance.None
                ){IsMethodTypeParameter = true}
                targetMap[targetParameters[i]] = parameter
                sourceMap[sourceParameters[i]] = parameter
            }
            let receiverArity = Math.Max(
                target.DeclaringType?.GetGenericArguments().Length ?? 0,
                source.DeclaringType?.GetGenericArguments().Length ?? 0
            )
            let canonicalReceivers = ImmutableArray.CreateBuilder[TypeParameterSymbol](receiverArity)
            for var r = 0; r < receiverArity; r++ {
                canonicalReceivers.Add(
                    TypeParameterSymbol("TReceiver$r", r, TypeParameterConstraint.Any, TypeParameterVariance.None)
                )
            }
            let receiverParameters = canonicalReceivers.ToImmutable()
            PopulateImportedAdapterReceiverTypeParameterMap(
                target.DeclaringType,
                targetOwner,
                receiverParameters,
                targetMap
            )
            PopulateImportedAdapterReceiverTypeParameterMap(
                source.DeclaringType,
                sourceOwner,
                receiverParameters,
                sourceMap
            )
            for var i = 0; i < targetParameters.Length; i++ {
                const specialMask = GenericParameterAttributes.SpecialConstraintMask
                if (targetParameters[i].GenericParameterAttributes & specialMask) != (
                    sourceParameters[i].GenericParameterAttributes & specialMask
                ) {
                    return false
                }
                if HasAdapterUnmanagedConstraint(targetParameters[i]) != HasAdapterUnmanagedConstraint(
                    sourceParameters[i]
                ) {
                    return false
                }
                if ClrNullability.HasNotNullConstraint(targetParameters[i]) != ClrNullability.HasNotNullConstraint(
                    sourceParameters[i]
                ) {
                    return false
                }
                if (
                    targetParameters[i].GenericParameterAttributes & GenericParameterAttributes.ReferenceTypeConstraint
                ) != 0 &&
                    ClrNullability
                        .GetGenericParameterTypeSymbol(targetParameters[i])
                        .ReferenceNullability != ClrNullability
                        .GetGenericParameterTypeSymbol(sourceParameters[i])
                        .ReferenceNullability {
                    return false
                }
                let targetConstraints = targetParameters[i].GetGenericParameterConstraints()
                let sourceConstraints = sourceParameters[i].GetGenericParameterConstraints()
                if targetConstraints.Length != sourceConstraints.Length {
                    return false
                }
                for targetConstraint in targetConstraints {
                    if !sourceConstraints.Any(
                        (sourceConstraint Type) -> ImportedAdapterTypesMatch(targetConstraint, sourceConstraint)
                    ) {
                        return false
                    }
                }
                let targetConstraintSymbols = GetImportedAdapterConstraintTypeSymbols(
                    targetParameters[i],
                    targetOwner,
                    targetMap
                )
                let sourceConstraintSymbols = GetImportedAdapterConstraintTypeSymbols(
                    sourceParameters[i],
                    sourceOwner,
                    sourceMap
                )
                if targetConstraintSymbols.Length != sourceConstraintSymbols.Length {
                    return false
                }
                for targetConstraintSymbol in targetConstraintSymbols {
                    if !sourceConstraintSymbols.Any(
                        (sourceConstraintSymbol TypeSymbol) -> AdapterTypesMatch(
                            targetConstraintSymbol,
                            sourceConstraintSymbol
                        )
                    ) {
                        return false
                    }
                }
            }
            return true
        }

        private func TryDescribeUnsupportedImportedAdapterConstraints(
            method MethodInfo,
            @NotNullWhen(true) out reason string?
        ) bool {
            for parameter in method.GetGenericArguments() {
                let hasValueTypeConstraint = (
                    parameter.GenericParameterAttributes & GenericParameterAttributes.NotNullableValueTypeConstraint
                ) != 0
                let bounds = parameter
                    .GetGenericParameterConstraints()
                    .Where((constraint Type) -> !(hasValueTypeConstraint && constraint.IsSameAs(typeof(ValueType))))
                    .ToArray()
                let interfaceBounds = bounds.Count((constraint Type) -> constraint.IsInterface)
                if interfaceBounds > 1 {
                    reason = "generic method '${method.Name}' type parameter '${parameter.Name}' has $interfaceBounds interface bounds; exact adapter metadata currently supports at most one"
                    return true
                }
                if bounds.Length > 1 {
                    reason = "generic method '${method.Name}' type parameter '${parameter.Name}' has ${bounds.Length} type bounds; exact adapter metadata currently supports at most one"
                    return true
                }
            }
            reason = nil
            return false
        }

        private func ImportedMethodNullabilityMatches(target MethodInfo, source MethodInfo) bool {
            let targetGenericParameters = target.GetGenericArguments()
            let sourceGenericParameters = source.GetGenericArguments()
            let canonical = ImmutableArray.CreateBuilder[TypeParameterSymbol](targetGenericParameters.Length)
            let targetMap = Dictionary[Type, TypeSymbol]()
            let sourceMap = Dictionary[Type, TypeSymbol]()
            for var i = 0; i < targetGenericParameters.Length; i++ {
                let parameter = TypeParameterSymbol(
                    targetGenericParameters[i].Name,
                    i,
                    TypeParameterConstraint.Any,
                    TypeParameterVariance.None
                ){IsMethodTypeParameter = true}
                canonical.Add(parameter)
                targetMap[targetGenericParameters[i]] = parameter
                sourceMap[sourceGenericParameters[i]] = parameter
            }
            var targetReturn = ClrNullability.GetReturnTypeSymbol(target)
            var sourceReturn = ClrNullability.GetReturnTypeSymbol(source)
            let targetRawReturn = if target.ReturnType.IsByRef {
                RequiredAdapterElementType(target.ReturnType)
            } else {
                target.ReturnType
            }
            let sourceRawReturn = if source.ReturnType.IsByRef {
                RequiredAdapterElementType(source.ReturnType)
            } else {
                source.ReturnType
            }
            if targetReturn is ByRefTypeSymbol targetByRef {
                targetReturn = targetByRef.PointeeType
            }
            if sourceReturn is ByRefTypeSymbol sourceByRef {
                sourceReturn = sourceByRef.PointeeType
            }
            if !AdapterTypesMatch(
                MapAdapterMethodTypeWithNullability(targetRawReturn, targetReturn, targetMap),
                MapAdapterMethodTypeWithNullability(sourceRawReturn, sourceReturn, sourceMap)
            ) {
                return false
            }
            let targetParameters = target.GetParameters()
            let sourceParameters = source.GetParameters()
            for var i = 0; i < targetParameters.Length; i++ {
                let targetRaw = if targetParameters[i].ParameterType.IsByRef {
                    RequiredAdapterElementType(targetParameters[i].ParameterType)
                } else {
                    targetParameters[i].ParameterType
                }
                let sourceRaw = if sourceParameters[i].ParameterType.IsByRef {
                    RequiredAdapterElementType(sourceParameters[i].ParameterType)
                } else {
                    sourceParameters[i].ParameterType
                }
                var targetAnnotated = ClrNullability.GetParameterTypeSymbol(targetParameters[i])
                var sourceAnnotated = ClrNullability.GetParameterTypeSymbol(sourceParameters[i])
                if targetAnnotated is ByRefTypeSymbol targetParameterByRef {
                    targetAnnotated = targetParameterByRef.PointeeType
                }
                if sourceAnnotated is ByRefTypeSymbol sourceParameterByRef {
                    sourceAnnotated = sourceParameterByRef.PointeeType
                }
                if !AdapterTypesMatch(
                    MapAdapterMethodTypeWithNullability(targetRaw, targetAnnotated, targetMap),
                    MapAdapterMethodTypeWithNullability(sourceRaw, sourceAnnotated, sourceMap)
                ) {
                    return false
                }
            }
            return true
        }

        private func ImportedAdapterTypesMatch(target Type, source Type) bool {
            if target.IsByRef || source.IsByRef {
                return target.IsByRef == source.IsByRef &&
                    ImportedAdapterTypesMatch(RequiredAdapterElementType(target), RequiredAdapterElementType(source))
            }
            if target.IsGenericParameter || source.IsGenericParameter {
                return target.IsGenericParameter &&
                    source.IsGenericParameter &&
                    target.GenericParameterPosition == source.GenericParameterPosition &&
                    (target.DeclaringMethod != nil) == (source.DeclaringMethod != nil)
            }
            if target.IsArray || source.IsArray {
                return target.IsArray &&
                    source.IsArray &&
                    target.GetArrayRank() == source.GetArrayRank() &&
                    ImportedAdapterTypesMatch(RequiredAdapterElementType(target), RequiredAdapterElementType(source))
            }
            if target.IsGenericType || source.IsGenericType {
                if !target.IsGenericType ||
                    !source.IsGenericType ||
                    !ClrTypeUtilities.AreSame(target.GetGenericTypeDefinition(), source.GetGenericTypeDefinition()) {
                    return false
                }
                let targetArguments = target.GetGenericArguments()
                let sourceArguments = source.GetGenericArguments()
                return targetArguments.Length == sourceArguments.Length &&
                    targetArguments
                        .Zip(sourceArguments)
                        .All((pair(First Type, Second Type)) -> ImportedAdapterTypesMatch(pair.First, pair.Second))
            }
            return ClrTypeUtilities.AreSame(target, source)
        }

        private func MapAdapterMethodType(type Type, typeParameters IReadOnlyDictionary[Type, TypeSymbol]) TypeSymbol {
            if type.IsGenericParameter {
                if typeParameters.TryGetValue(type, out var parameter) {
                    return parameter
                }
                for pair in typeParameters {
                    if pair.Key.IsGenericParameter &&
                        (pair.Key.DeclaringMethod != nil) == (type.DeclaringMethod != nil) &&
                        pair.Key.GenericParameterPosition == type.GenericParameterPosition {
                        return pair.Value
                    }
                }
            }
            if type.IsByRef {
                return ByRefTypeSymbol.Get(MapAdapterMethodType(RequiredAdapterElementType(type), typeParameters))
            }
            if type.IsArray {
                let element = MapAdapterMethodType(RequiredAdapterElementType(type), typeParameters)
                return if type.GetArrayRank() == 1 {
                    if type.IsSZArray {
                        cast[TypeSymbol](SliceTypeSymbol.Get(element))
                    } else {
                        MemberLookup.ConstructRankOneNonSzArray(element, type)
                    }
                } else {
                    cast[TypeSymbol](RectangularArrayTypeSymbol.Get(element, type.GetArrayRank()))
                }
            }
            if NullableLifting.GetValueTypeNullableUnderlyingClr(type) is {} nullableUnderlying {
                return NullableTypeSymbol.Get(MapAdapterMethodType(nullableUnderlying, typeParameters))
            }
            if type.IsGenericType {
                let definition = type.GetGenericTypeDefinition()
                let arguments = type
                    .GetGenericArguments()
                    .Select((argument Type) -> MapAdapterMethodType(argument, typeParameters))
                    .ToImmutableArray()
                var closed = type
                if closed.ContainsGenericParameters && !arguments.Any(TypeSymbol.ContainsTypeParameter) {
                    let clrArguments = [arguments.Length]Type
                    var allClr = true
                    for var i = 0; i < arguments.Length; i++ {
                        let clr = NullableLifting.GetEffectiveClrType(arguments[i])
                        if clr == nil {
                            allClr = false
                            break
                        }
                        clrArguments[i] = if clr.FullName is string fullName &&
                            definition.Assembly.GetType(fullName, throwOnError: false) is Type projected {
                            projected
                        } else {
                            clr
                        }
                    }
                    if allClr {
                        try {
                            closed = definition.MakeGenericType(clrArguments)
                        } catch (ArgumentException) {
                            /* Use the symbolic type if reflection cannot construct the closed type. */
                        }
                    }
                }
                return ImportedTypeSymbol.GetConstructed(closed, definition, arguments)
            }
            return TypeSymbol.FromClrTypeWithoutNullability(type, NullabilityFreeReason.TypeStructure)
        }

        private func MapAdapterMethodTypeWithNullability(
            rawType Type,
            annotatedType TypeSymbol,
            typeParameters IReadOnlyDictionary[Type, TypeSymbol]
        ) TypeSymbol {
            let mapped = MapAdapterMethodType(rawType, typeParameters)
            let expectedFlags = NullableFlagsBuilder.Build(annotatedType)
            if mapped is TypeParameterSymbol {
                return if annotatedType.IsStatedNullable ||
                    (expectedFlags.Length > 0 && expectedFlags[0] == NullableFlagsBuilder.Annotated) {
                    cast[TypeSymbol](NullableTypeSymbol.Get(mapped))
                } else {
                    mapped
                }
            }
            let mappedFlags = NullableFlagsBuilder.Build(mapped)
            let withInnerFlags TypeSymbol = if expectedFlags.SequenceEqual(mappedFlags) {
                mapped
            } else {
                NullabilityAnnotatedTypeSymbol(mapped, expectedFlags)
            }
            return if annotatedType.IsStatedNullable && !withInnerFlags.IsStatedNullable {
                NullableTypeSymbol.Get(withInnerFlags)
            } else {
                withInnerFlags
            }
        }

        private func RequiredAdapterElementType(type Type) Type -> Invariant.Required(
            type.GetElementType(),
            "a byref or array reflection type has an element type",
            expression: "type.GetElementType()"
        )

        private func CreateImportedMethodTypeParameterMap(
            source []Type,
            target ImmutableArray[TypeParameterSymbol],
            declaringType Type? = nil,
            owner TypeSymbol? = nil
        ) Dictionary[Type, TypeSymbol] {
            let map_ = Dictionary[Type, TypeSymbol]()
            if owner != nil {
                var openDeclaring Type? = nil
                var declaringArguments = ImmutableArray[TypeSymbol].Empty
                let importedOwner = MemberLookup.GetProjectionReceiverImportedType(owner)
                if importedOwner != nil &&
                    declaringType != nil &&
                    MemberLookup.TryGetSymbolicDeclaringContext(
                        importedOwner,
                        declaringType,
                        out openDeclaring,
                        out declaringArguments
                    ) &&
                    openDeclaring != nil {
                    let openParameters = openDeclaring.GetGenericArguments()
                    for var i = 0; i < openParameters.Length && i < declaringArguments.Length; i++ {
                        map_[openParameters[i]] = declaringArguments[i]
                    }
                } else if importedOwner != nil &&
                    importedOwner.OpenDefinition != nil &&
                    !importedOwner.TypeArguments.IsDefaultOrEmpty {
                    let openParameters = importedOwner.OpenDefinition.GetGenericArguments()
                    for var i = 0; i < openParameters.Length && i < importedOwner.TypeArguments.Length; i++ {
                        map_[openParameters[i]] = importedOwner.TypeArguments[i]
                    }
                }
            }
            for var i = 0; i < source.Length && i < target.Length; i++ {
                map_[source[i]] = target[i]
            }
            PopulateImportedAdapterReceiverTypeParameterMap(
                declaringType,
                owner,
                ImmutableArray[TypeParameterSymbol].Empty,
                map_
            )
            return map_
        }

        private func PopulateImportedAdapterReceiverTypeParameterMap(
            declaringType Type?,
            owner TypeSymbol?,
            canonicalReceivers ImmutableArray[TypeParameterSymbol],
            $map Dictionary[Type, TypeSymbol]
        ) {
            if declaringType == nil {
                return
            }
            if owner != nil &&
                MemberLookup.GetProjectionReceiverImportedType(owner) is {} importedOwner &&
                MemberLookup.TryGetSymbolicDeclaringContext(
                    importedOwner,
                    declaringType,
                    out var contextDef,
                    out var declaringArgs
                ) &&
                contextDef != nil {
                let openParams = contextDef.GetGenericArguments()
                for var r = 0; r < Math.Min(openParams.Length, declaringArgs.Length); r++ {
                    $map[openParams[r]] = declaringArgs[r]
                }
                if declaringType.IsGenericType {
                    let closedArgs = declaringType.GetGenericArguments()
                    for var r = 0; r < Math.Min(closedArgs.Length, declaringArgs.Length); r++ {
                        if closedArgs[r].IsGenericParameter {
                            $map[closedArgs[r]] = declaringArgs[r]
                        }
                    }
                }
                return
            }
            if declaringType.IsGenericType {
                let openDef = if declaringType.IsGenericTypeDefinition {
                    declaringType
                } else {
                    declaringType.GetGenericTypeDefinition()
                }
                let openParams = openDef.GetGenericArguments()
                for var r = 0; r < Math.Min(openParams.Length, canonicalReceivers.Length); r++ {
                    $map[openParams[r]] = canonicalReceivers[r]
                }
                let closedArgs = declaringType.GetGenericArguments()
                for var r = 0; r < Math.Min(closedArgs.Length, canonicalReceivers.Length); r++ {
                    if closedArgs[r].IsGenericParameter {
                        $map[closedArgs[r]] = canonicalReceivers[r]
                    }
                }
            }
        }

        private func GetImportedAdapterConstraintTypeSymbols(
            parameter Type,
            owner TypeSymbol?,
            typeParameterMap IReadOnlyDictionary[Type, TypeSymbol]
        ) ImmutableArray[TypeSymbol] {
            var openParameter = parameter
            if parameter.DeclaringType is {IsGenericType: true, IsGenericTypeDefinition: false} closedDeclaring &&
                parameter.DeclaringMethod is MethodInfo declaringMethod &&
                MemberLookup.TryGetOpenMethodOnDeclaringType(
                    closedDeclaring.GetGenericTypeDefinition(),
                    declaringMethod
                ) is MethodInfo openMethod {
                let openArgs = openMethod.GetGenericArguments()
                if uint32(parameter.GenericParameterPosition) < uint32(openArgs.Length) {
                    openParameter = openArgs[parameter.GenericParameterPosition]
                }
            }
            let rawConstraints = openParameter.GetGenericParameterConstraints()
            if rawConstraints.Length == 0 {
                return ImmutableArray[TypeSymbol].Empty
            }
            var annotatedConstraints = ImmutableArray[TypeSymbol].Empty
            try {
                annotatedConstraints = if owner != nil {
                    MemberLookup.GetClrGenericParameterConstraintTypeSymbols(owner, parameter)
                } else {
                    ClrNullability.GetGenericParameterConstraintTypeSymbols(openParameter)
                }
            } catch (Exception) {
                /* Use the CLR constraints when their nullable annotations cannot be read. */
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](rawConstraints.Length)
            for var c = 0; c < rawConstraints.Length; c++ {
                let constraint = rawConstraints[c]
                builder.Add(
                    if c < annotatedConstraints.Length {
                        MapAdapterMethodTypeWithNullability(constraint, annotatedConstraints[c], typeParameterMap)
                    } else {
                        MapAdapterMethodType(constraint, typeParameterMap)
                    }
                )
            }
            return builder.ToImmutable()
        }

        private func AddAdapterOwnerSubstitutions(
            sourceContainingType TypeSymbol,
            substitutions Dictionary[TypeParameterSymbol, TypeSymbol]
        ) {
            if sourceContainingType is StructSymbol sourceConstruction {
                for ancestor in sourceConstruction.GetHierarchy() {
                    if ancestor.Definition is {} ancestorDefinition {
                        if !ancestor.EnclosingTypeArguments.IsDefaultOrEmpty {
                            let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(ancestorDefinition)
                            let enclosingCount = Math.Min(
                                enclosingParams.Length,
                                ancestor.EnclosingTypeArguments.Length
                            )
                            for var i = 0; i < enclosingCount; i++ {
                                substitutions.TryAdd(enclosingParams[i], ancestor.EnclosingTypeArguments[i])
                            }
                        }
                        if !ancestor.TypeArguments.IsDefaultOrEmpty {
                            for var i = 0;
                                i < ancestorDefinition.TypeParameters.Length && i < ancestor.TypeArguments.Length;
                                i++ {
                                substitutions.TryAdd(ancestorDefinition.TypeParameters[i], ancestor.TypeArguments[i])
                            }
                        }
                    }
                }
            } else if sourceContainingType is InterfaceSymbol sourceInterface {
                if sourceInterface.Definition is {} ifaceDefinition {
                    if !sourceInterface.EnclosingTypeArguments.IsDefaultOrEmpty {
                        let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(ifaceDefinition)
                        let enclosingCount = Math.Min(
                            enclosingParams.Length,
                            sourceInterface.EnclosingTypeArguments.Length
                        )
                        for var i = 0; i < enclosingCount; i++ {
                            substitutions.TryAdd(enclosingParams[i], sourceInterface.EnclosingTypeArguments[i])
                        }
                    }
                    if !sourceInterface.TypeArguments.IsDefaultOrEmpty {
                        for var i = 0;
                            i < ifaceDefinition.TypeParameters.Length && i < sourceInterface.TypeArguments.Length;
                            i++ {
                            substitutions.TryAdd(ifaceDefinition.TypeParameters[i], sourceInterface.TypeArguments[i])
                        }
                    }
                }
            }
        }

        private func GetUserAdapterMethodContract(owner InterfaceSymbol, slot FunctionSymbol) FunctionSymbol {
            if slot.TypeParameters.IsDefaultOrEmpty ||
                owner.Definition == nil ||
                object.ReferenceEquals(owner.Definition, owner) ||
                (owner.TypeArguments.IsDefaultOrEmpty && owner.EnclosingTypeArguments.IsDefaultOrEmpty) {
                return slot
            }
            var changed = false
            for parameter in slot.TypeParameters {
                let reference = if parameter.ConstraintReferenceType == nil {
                    default(TypeSymbol?)
                } else {
                    owner.SubstituteMemberType(parameter.ConstraintReferenceType!!)
                }
                let classBound = if parameter.ClassConstraint == nil {
                    default(TypeSymbol?)
                } else {
                    owner.SubstituteMemberType(parameter.ClassConstraint!!)
                }
                let clrInterfaceBound = if parameter.ClrInterfaceConstraint == nil {
                    default(TypeSymbol?)
                } else {
                    owner.SubstituteMemberType(parameter.ClrInterfaceConstraint!!)
                }
                if !object.ReferenceEquals(reference, parameter.ConstraintReferenceType) ||
                    !object.ReferenceEquals(classBound, parameter.ClassConstraint) ||
                    !object.ReferenceEquals(clrInterfaceBound, parameter.ClrInterfaceConstraint) {
                    changed = true
                    break
                }
            }
            if !changed {
                return slot
            }
            let clonedTypeParameters = ImmutableArray.CreateBuilder[TypeParameterSymbol](slot.TypeParameters.Length)
            let methodSubstitutions = Dictionary[TypeParameterSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
            for parameter in slot.TypeParameters {
                let clone = TypeParameterSymbol(
                    parameter.Name,
                    parameter.Ordinal,
                    parameter.Constraint,
                    parameter.Variance
                ){
                    IsMethodTypeParameter = parameter.IsMethodTypeParameter,
                    HasReferenceTypeConstraint = parameter.HasReferenceTypeConstraint,
                    HasNullableReferenceTypeConstraint = parameter.HasNullableReferenceTypeConstraint,
                    HasNotNullConstraint = parameter.HasNotNullConstraint,
                    HasNullableInterfaceConstraint = parameter.HasNullableInterfaceConstraint,
                    HasNullableClassBound = parameter.HasNullableClassBound,
                    HasValueTypeConstraint = parameter.HasValueTypeConstraint,
                    HasDefaultConstructorConstraint = parameter.HasDefaultConstructorConstraint,
                    HasUnmanagedConstraint = parameter.HasUnmanagedConstraint
                }
                clonedTypeParameters.Add(clone)
                methodSubstitutions[parameter] = clone
            }
            for var i = 0; i < slot.TypeParameters.Length; i++ {
                let parameter = slot.TypeParameters[i]
                let clone = clonedTypeParameters[i]
                if parameter.InterfaceConstraint is {} ifaceBound {
                    let substitutedIface = SubstituteType(owner.SubstituteMemberType(ifaceBound), methodSubstitutions)
                    clone.InterfaceConstraint = substitutedIface as InterfaceSymbol
                    if clone.InterfaceConstraint == nil {
                        clone.ClrInterfaceConstraint = substitutedIface
                    }
                }
                if parameter.ClrInterfaceConstraint is {} clrIfaceBound {
                    clone.ClrInterfaceConstraint = SubstituteType(
                        owner.SubstituteMemberType(clrIfaceBound),
                        methodSubstitutions
                    )
                }
                if parameter.ClassConstraint is {} classBound {
                    clone.ClassConstraint = SubstituteType(owner.SubstituteMemberType(classBound), methodSubstitutions)
                }
                if parameter.TypeParameterBound is {} dependentBound {
                    let substitutedDependent = SubstituteType(
                        owner.SubstituteMemberType(dependentBound),
                        methodSubstitutions
                    )
                    if substitutedDependent is TypeParameterSymbol mappedDependent {
                        clone.TypeParameterBound = mappedDependent
                    } else if substitutedDependent is InterfaceSymbol mappedIface {
                        clone.InterfaceConstraint = mappedIface
                    } else if MetadataTypeSymbolQueries.IsImportedInterface(substitutedDependent) {
                        clone.ClrInterfaceConstraint = substitutedDependent
                    } else {
                        clone.ClassConstraint = substitutedDependent
                    }
                }
            }
            let substitutedParameters = slot
                .Parameters
                .Select(
                    (parameter ParameterSymbol) -> ParameterSymbol(
                        parameter,
                        SubstituteType(parameter.Type, methodSubstitutions)
                    )
                )
                .ToImmutableArray()
            let substitutedReturn = SubstituteType(slot.Type, methodSubstitutions)
            let cloneMethod = FunctionSymbol(
                slot.Name,
                substitutedParameters,
                substitutedReturn,
                slot.Declaration,
                slot.Package,
                slot.Accessibility
            ){ReturnRefKind = slot.ReturnRefKind, TypeParameters = clonedTypeParameters.MoveToImmutable()}
            if slot.HasUnscopedRef {
                cloneMethod.MarkUnscopedRef()
            }
            return cloneMethod
        }

        private func GetUserSourceAdapterProperties(sourceMemberType TypeSymbol) ImmutableArray[
            (Owner TypeSymbol, Property PropertySymbol)
        ] {
            if sourceMemberType is InterfaceSymbol sourceInterface {
                let results = ImmutableArray.CreateBuilder[(Owner TypeSymbol, Property PropertySymbol)]()
                for iface in sourceInterface.SelfAndAllBaseInterfaces() {
                    let def = iface.Definition ?? iface
                    def.EnsureMembersResolved()
                    for prop in def.Properties {
                        if !prop.IsStatic {
                            results.Add((iface, prop))
                        }
                    }
                }
                return results.ToImmutable()
            }
            if sourceMemberType is StructSymbol sourceStruct {
                let results = ImmutableArray.CreateBuilder[(Owner TypeSymbol, Property PropertySymbol)]()
                for ancestor in sourceStruct.GetHierarchy() {
                    let def = ancestor.Definition ?? ancestor
                    for prop in def.Properties {
                        if !prop.IsStatic {
                            results.Add((ancestor, prop))
                        }
                    }
                }
                return results.ToImmutable()
            }
            return TypeMemberModel
                .EnumerateMembers(sourceMemberType, MemberQuery.Instance(MemberKinds.Property))
                .OfType[PropertySymbol]()
                .Select((prop PropertySymbol) -> (sourceMemberType, prop))
                .ToImmutableArray()
        }

        private func GetUserSourceAdapterEvents(sourceMemberType TypeSymbol) ImmutableArray[
            (Owner TypeSymbol, Event EventSymbol)
        ] {
            if sourceMemberType is InterfaceSymbol sourceInterface {
                let results = ImmutableArray.CreateBuilder[(Owner TypeSymbol, Event EventSymbol)]()
                for iface in sourceInterface.SelfAndAllBaseInterfaces() {
                    let def = iface.Definition ?? iface
                    def.EnsureMembersResolved()
                    for evt in def.Events {
                        if !evt.IsStatic {
                            results.Add((iface, evt))
                        }
                    }
                }
                return results.ToImmutable()
            }
            if sourceMemberType is StructSymbol sourceStruct {
                let results = ImmutableArray.CreateBuilder[(Owner TypeSymbol, Event EventSymbol)]()
                for ancestor in sourceStruct.GetHierarchy() {
                    let def = ancestor.Definition ?? ancestor
                    for evt in def.Events {
                        if !evt.IsStatic {
                            results.Add((ancestor, evt))
                        }
                    }
                }
                return results.ToImmutable()
            }
            return TypeMemberModel
                .EnumerateMembers(sourceMemberType, MemberQuery.Instance(MemberKinds.Event))
                .OfType[EventSymbol]()
                .Select((evt EventSymbol) -> (sourceMemberType, evt))
                .ToImmutableArray()
        }

        private func SubstituteAdapterOwnerMemberType(owner TypeSymbol?, type TypeSymbol) TypeSymbol {
            if owner is InterfaceSymbol iface {
                return iface.SubstituteMemberType(type)
            }
            if owner is StructSymbol structOwner {
                return structOwner.SubstituteMemberType(type) ?? type
            }
            return type
        }

        /// Creates the type parameters of an imported generic method with their constraints, or an empty array for a
        /// method that is not generic. `owner` gives the type arguments of the declaring class.
        internal func ImportMethodTypeParameters(method MethodInfo, owner TypeSymbol?) ImmutableArray[
            TypeParameterSymbol
        ] {
            let typeParameters = method
                .GetGenericArguments()
                .Select(
                    (parameter Type, index int32) -> TypeParameterSymbol(
                        parameter.Name,
                        index,
                        TypeParameterConstraint.Any,
                        TypeParameterVariance.None
                    ){IsMethodTypeParameter = true}
                )
                .ToImmutableArray()
            if !typeParameters.IsDefaultOrEmpty {
                ApplyImportedGenericConstraints(
                    method.GetGenericArguments(),
                    typeParameters,
                    CreateImportedMethodTypeParameterMap(
                        method.GetGenericArguments(),
                        typeParameters,
                        method.DeclaringType,
                        owner
                    ),
                    owner
                )
            }
            return typeParameters
        }

        private func ApplyImportedGenericConstraints(
            source []Type,
            target ImmutableArray[TypeParameterSymbol],
            $map IReadOnlyDictionary[Type, TypeSymbol],
            owner TypeSymbol? = nil
        ) {
            for var i = 0; i < source.Length; i++ {
                let attributes = source[i].GenericParameterAttributes
                target[i].HasReferenceTypeConstraint = (
                    attributes & GenericParameterAttributes.ReferenceTypeConstraint
                ) != 0
                target[i].HasValueTypeConstraint = (
                    attributes & GenericParameterAttributes.NotNullableValueTypeConstraint
                ) != 0
                target[i].HasDefaultConstructorConstraint = (
                    attributes & GenericParameterAttributes.DefaultConstructorConstraint
                ) != 0
                target[i].HasUnmanagedConstraint = HasAdapterUnmanagedConstraint(source[i])
                let rawConstraints = source[i].GetGenericParameterConstraints()
                let parameterNullability = ClrNullability.GetGenericParameterTypeSymbol(source[i]).ReferenceNullability
                if target[i].HasReferenceTypeConstraint && parameterNullability == ReferenceNullabilityKind.Nullable {
                    target[i].HasNullableReferenceTypeConstraint = true
                } else if ClrNullability.HasNotNullConstraint(source[i]) {
                    target[i].HasNotNullConstraint = true
                }
                let mappedConstraints = GetImportedAdapterConstraintTypeSymbols(source[i], owner, $map)
                for var c = 0; c < rawConstraints.Length && c < mappedConstraints.Length; c++ {
                    let constraint = rawConstraints[c]
                    if target[i].HasValueTypeConstraint && constraint.IsSameAs(typeof(ValueType)) {
                        continue
                    }
                    let mapped = mappedConstraints[c]
                    let mappedNullable = mapped.TryGetStatedNullableUnderlying(out var mappedNullableUnderlying)
                    if mapped is TypeParameterSymbol dependent {
                        target[i].TypeParameterBound = dependent
                    } else if mappedNullable && mappedNullableUnderlying is TypeParameterSymbol nullableDependent {
                        target[i].TypeParameterBound = nullableDependent
                        target[i].HasNullableClassBound = true
                    } else if mapped is InterfaceSymbol userInterface {
                        target[i].InterfaceConstraint = userInterface
                    } else if mappedNullable && mappedNullableUnderlying is InterfaceSymbol nullableUserInterface {
                        target[i].InterfaceConstraint = nullableUserInterface
                        target[i].HasNullableInterfaceConstraint = true
                    } else if constraint.IsInterface ||
                        MetadataTypeSymbolQueries.IsImportedInterface(mapped) ||
                        (mappedNullable && MetadataTypeSymbolQueries.IsImportedInterface(mappedNullableUnderlying)) {
                        target[i].ClrInterfaceConstraint = mapped
                    } else {
                        target[i].ClassConstraint = mapped
                    }
                }
            }
        }

        internal func PropertyContractsMatch(
            target PropertySymbol,
            source PropertySymbol,
            sourceOwner TypeSymbol? = nil
        ) bool {
            let sourceType = SubstituteAdapterOwnerMemberType(sourceOwner, source.Type)
            if target.IsIndexer != source.IsIndexer ||
                target.Parameters.Length != source.Parameters.Length ||
                target.ReturnRefKind != source.ReturnRefKind ||
                (target.HasSetter && target.IsInitOnly != source.IsInitOnly) ||
                (target.HasGetter && (!source.HasGetter || source.GetterAccessibility != Accessibility.Public)) ||
                (
                    target.HasGetter &&
                        (target.GetterSymbol?.HasUnscopedRef == true) != (source.GetterSymbol?.HasUnscopedRef == true)
                ) ||
                (target.HasSetter && (!source.HasSetter || source.SetterAccessibility != Accessibility.Public)) ||
                !AdapterTypesMatch(target.Type, sourceType) {
                return false
            }
            for var i = 0; i < target.Parameters.Length; i++ {
                let sourceParameterType = SubstituteAdapterOwnerMemberType(sourceOwner, source.Parameters[i].Type)
                if !target.Parameters[i].HasSameRefContract(source.Parameters[i]) ||
                    !AdapterTypesMatch(target.Parameters[i].Type, sourceParameterType) {
                    return false
                }
            }
            return true
        }

        private func GetUserAdapterPropertyContract(owner InterfaceSymbol, slot PropertySymbol) PropertySymbol {
            let propertyType = owner.SubstituteMemberType(slot.Type)
            let parameterBuilder = ImmutableArray.CreateBuilder[ParameterSymbol](slot.Parameters.Length)
            var parametersChanged = false
            for parameter in slot.Parameters {
                let parameterType = owner.SubstituteMemberType(parameter.Type)
                parametersChanged |= !object.ReferenceEquals(parameterType, parameter.Type)
                parameterBuilder.Add(ParameterSymbol(parameter, parameterType))
            }
            let parameters = parameterBuilder.MoveToImmutable()
            if object.ReferenceEquals(propertyType, slot.Type) && !parametersChanged {
                return slot
            }
            let contract = PropertySymbol(
                slot.Name,
                propertyType,
                slot.Accessibility,
                slot.HasGetter,
                slot.HasSetter,
                slot.IsAutoProperty,
                slot.IsVirtual,
                slot.IsOverride,
                slot.SetterParameterName,
                slot.IsStatic,
                slot.Declaration,
                slot.IsInitOnly,
                slot.GetterAccessibility,
                slot.SetterAccessibility,
                slot.MetadataIsAbstract
            ){IsIndexer = slot.IsIndexer, Parameters = parameters, ReturnRefKind = slot.ReturnRefKind}
            if slot.GetterSymbol != nil {
                contract.GetterSymbol = CloneUserAdapterAccessor(owner, slot.GetterSymbol!!)
            }
            if slot.SetterSymbol != nil {
                contract.SetterSymbol = CloneUserAdapterAccessor(owner, slot.SetterSymbol!!)
            }
            return contract
        }

        private func GetUserAdapterEventContract(owner InterfaceSymbol, slot EventSymbol) EventSymbol {
            let eventType = owner.SubstituteMemberType(slot.Type)
            if object.ReferenceEquals(eventType, slot.Type) {
                return slot
            }
            return EventSymbol(
                slot.Name,
                eventType,
                slot.Accessibility,
                slot.IsFieldLike,
                slot.IsVirtual,
                slot.IsOverride,
                slot.IsStatic,
                slot.Declaration
            ){
                AddMethodSymbol = slot.AddMethodSymbol,
                RemoveMethodSymbol = slot.RemoveMethodSymbol,
                RaiseMethodSymbol = slot.RaiseMethodSymbol
            }
        }

        private func CloneUserAdapterAccessor(owner InterfaceSymbol, accessor FunctionSymbol) FunctionSymbol {
            let parameters = accessor
                .Parameters
                .Select(
                    (parameter ParameterSymbol) -> ParameterSymbol(
                        parameter,
                        owner.SubstituteMemberType(parameter.Type)
                    )
                )
                .ToImmutableArray()
            let clone = FunctionSymbol(
                accessor.Name,
                parameters,
                owner.SubstituteMemberType(accessor.Type),
                declaration: nil,
                accessor.Package,
                accessor.Accessibility
            ){
                IsSpecialName = accessor.IsSpecialName,
                IsInitOnlySetter = accessor.IsInitOnlySetter,
                ReturnRefKind = accessor.ReturnRefKind
            }
            if accessor.HasUnscopedRef {
                clone.MarkUnscopedRef()
            }
            return clone
        }

        private func GetImportedSourceProperties(source Type) []PropertyInfo {
            let properties = List[PropertyInfo]()
            let containers = if source.IsInterface {
                source.GetInterfaces().Prepend(source)
            } else {
                cast[IEnumerable[Type]]([]Type{source})
            }
            for container in containers {
                for property in container.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
                    if !properties.Any((existing PropertyInfo) -> SameImportedMember(existing, property)) {
                        properties.Add(property)
                    }
                }
            }
            return properties.ToArray()
        }

        private func GetImportedSourceEvents(source Type) []EventInfo {
            let events = List[EventInfo]()
            let containers = if source.IsInterface {
                source.GetInterfaces().Prepend(source)
            } else {
                cast[IEnumerable[Type]]([]Type{source})
            }
            for container in containers {
                for eventInfo in container.GetEvents(BindingFlags.Public | BindingFlags.Instance) {
                    if !events.Any((existing EventInfo) -> SameImportedMember(existing, eventInfo)) {
                        events.Add(eventInfo)
                    }
                }
            }
            return events.ToArray()
        }

        private func SameImportedMember(
            left MemberInfo,
            right MemberInfo
        ) bool -> left.MetadataToken == right.MetadataToken &&
            left.Module.ModuleVersionId == right.Module.ModuleVersionId &&
            ClrTypeUtilities.AreSame(
                left.ReflectedType ?? left.DeclaringType,
                right.ReflectedType ?? right.DeclaringType
            )

        private func ImportedPropertyContractsMatch(
            target PropertyInfo,
            targetOwner TypeSymbol,
            source PropertyInfo,
            sourceOwner TypeSymbol
        ) bool {
            if (target.CanRead && source.GetMethod?.IsPublic != true) ||
                (target.CanWrite && source.SetMethod?.IsPublic != true) ||
                (
                    target.GetMethod != nil &&
                        source.GetMethod != nil &&
                        RefCapabilities.GetReturnRefKind(target.GetMethod) != RefCapabilities.GetReturnRefKind(
                            source.GetMethod
                        )
                ) ||
                (
                    target.GetMethod != nil &&
                        source.GetMethod != nil &&
                        !AdapterMethodMetadataMatches(target.GetMethod!!, source.GetMethod!!)
                ) ||
                (
                    target.SetMethod != nil &&
                        source.SetMethod != nil &&
                        !AdapterMethodMetadataMatches(target.SetMethod!!, source.SetMethod!!)
                ) ||
                !AdapterTypesMatch(
                    MemberLookup.GetClrPropertyTypeSymbol(targetOwner, target),
                    MemberLookup.GetClrPropertyTypeSymbol(sourceOwner, source)
                ) {
                return false
            }
            let targetParameters = target.GetIndexParameters()
            let sourceParameters = source.GetIndexParameters()
            if targetParameters.Length != sourceParameters.Length {
                return false
            }
            for var i = 0; i < targetParameters.Length; i++ {
                var targetType = MemberLookup.GetIndexerParameterTypeSymbol(targetOwner, target, i)
                if targetType is ByRefTypeSymbol targetByRef {
                    targetType = targetByRef.PointeeType
                }
                var sourceType = MemberLookup.GetIndexerParameterTypeSymbol(sourceOwner, source, i)
                if sourceType is ByRefTypeSymbol sourceByRef {
                    sourceType = sourceByRef.PointeeType
                }
                if !RefCapabilities.ImportedParameterContractsMatch(
                    targetParameters[i],
                    targetType,
                    sourceParameters[i],
                    sourceType
                ) ||
                    !AdapterTypesMatch(targetType, sourceType) {
                    return false
                }
            }
            return true
        }

        private func ImportedPropertyContractsMatch(target PropertyInfo, source PropertyInfo) bool {
            if (target.CanRead && source.GetMethod?.IsPublic != true) ||
                (target.CanWrite && source.SetMethod?.IsPublic != true) ||
                (
                    target.GetMethod != nil &&
                        source.GetMethod != nil &&
                        RefCapabilities.GetReturnRefKind(target.GetMethod) != RefCapabilities.GetReturnRefKind(
                            source.GetMethod
                        )
                ) ||
                (
                    target.GetMethod != nil &&
                        source.GetMethod != nil &&
                        !AdapterMethodMetadataMatches(target.GetMethod!!, source.GetMethod!!)
                ) ||
                (
                    target.SetMethod != nil &&
                        source.SetMethod != nil &&
                        !AdapterMethodMetadataMatches(target.SetMethod!!, source.SetMethod!!)
                ) ||
                !AdapterTypesMatch(
                    ClrNullability.GetPropertyTypeSymbol(target),
                    ClrNullability.GetPropertyTypeSymbol(source)
                ) {
                return false
            }
            let targetParameters = target.GetIndexParameters()
            let sourceParameters = source.GetIndexParameters()
            if targetParameters.Length != sourceParameters.Length {
                return false
            }
            for var i = 0; i < targetParameters.Length; i++ {
                let targetType = ClrNullability.GetParameterTypeSymbol(targetParameters[i])
                let sourceType = ClrNullability.GetParameterTypeSymbol(sourceParameters[i])
                if !RefCapabilities.ImportedParameterContractsMatch(
                    targetParameters[i],
                    targetType,
                    sourceParameters[i],
                    sourceType
                ) ||
                    !AdapterTypesMatch(targetType, sourceType) {
                    return false
                }
            }
            return true
        }

        private func EventContractsMatch(
            target EventSymbol,
            source EventSymbol,
            sourceOwner TypeSymbol? = nil
        ) bool -> source.AddMethodSymbol != nil &&
            source.RemoveMethodSymbol != nil &&
            AdapterTypesMatch(target.Type, SubstituteAdapterOwnerMemberType(sourceOwner, source.Type))

        private func ImportedEventContractsMatch(
            target EventInfo,
            targetOwner TypeSymbol,
            source EventInfo,
            sourceOwner TypeSymbol
        ) bool -> source
            .AddMethod
            ?.IsPublic == true &&
            source.RemoveMethod?.IsPublic == true &&
            target.AddMethod != nil &&
            target.RemoveMethod != nil &&
            AdapterMethodMetadataMatches(target.AddMethod!!, source.AddMethod!!) &&
            AdapterMethodMetadataMatches(target.RemoveMethod!!, source.RemoveMethod!!) &&
            AdapterTypesMatch(
                MemberLookup.GetClrEventHandlerTypeSymbol(targetOwner, target),
                MemberLookup.GetClrEventHandlerTypeSymbol(sourceOwner, source)
            )

        private func ImportedEventContractsMatch(target EventInfo, source EventInfo) bool -> source
            .AddMethod
            ?.IsPublic == true &&
            source.RemoveMethod?.IsPublic == true &&
            target.AddMethod != nil &&
            target.RemoveMethod != nil &&
            AdapterMethodMetadataMatches(target.AddMethod!!, source.AddMethod!!) &&
            AdapterMethodMetadataMatches(target.RemoveMethod!!, source.RemoveMethod!!) &&
            target.EventHandlerType != nil &&
            source.EventHandlerType != nil &&
            AdapterTypesMatch(
                MemberLookup.GetClrEventHandlerTypeSymbol(target),
                MemberLookup.GetClrEventHandlerTypeSymbol(source)
            )

        private func ImportedEventSlotsEquivalent(left EventInfo, right EventInfo) bool -> left.Name == right.Name &&
            left.EventHandlerType != nil &&
            right.EventHandlerType != nil &&
            ImportedAdapterTypesMatch(left.EventHandlerType!!, right.EventHandlerType!!) &&
            left.AddMethod != nil &&
            right.AddMethod != nil &&
            left.RemoveMethod != nil &&
            right.RemoveMethod != nil &&
            AdapterMethodMetadataMatches(left.AddMethod!!, right.AddMethod!!) &&
            AdapterMethodMetadataMatches(left.RemoveMethod!!, right.RemoveMethod!!)

        private func ImportedPropertySlotsEquivalent(
            left PropertyInfo,
            right PropertyInfo
        ) bool -> left.Name == right.Name &&
            ImportedPropertyContractsMatch(left, right) &&
            ImportedPropertyContractsMatch(right, left)

        private func AdapterTypesMatch(left TypeSymbol, right TypeSymbol) bool -> Conversion
            .ClassifyNonStructural(left, right)
            .IsIdentity &&
            NullableFlagsBuilder.Build(left).SequenceEqual(NullableFlagsBuilder.Build(right))

        private func IsAdapterScoped(parameter ParameterInfo) bool -> parameter
            .GetCustomAttributesData()
            .Any((attribute CustomAttributeData) -> KnownAttributes.IsScopedRef(attribute.AttributeType))

        private func AdapterMethodMetadataMatches(target MethodInfo, source MethodInfo) bool {
            if HasAdapterMethodUnscopedRef(target) != HasAdapterMethodUnscopedRef(source) ||
                !AdapterParameterMetadataMatches(target.ReturnParameter, source.ReturnParameter) {
                return false
            }
            let targetParameters = target.GetParameters()
            let sourceParameters = source.GetParameters()
            return targetParameters.Length == sourceParameters.Length &&
                targetParameters
                    .Zip(sourceParameters)
                    .All(
                        (pair(First ParameterInfo, Second ParameterInfo)) -> AdapterParameterMetadataMatches(
                            pair.First,
                            pair.Second
                        )
                    )
        }

        private func AdapterParameterMetadataMatches(
            target ParameterInfo,
            source ParameterInfo
        ) bool -> AdapterParameterMetadataSupported(target) &&
            AdapterParameterMetadataSupported(source) &&
            (
                // Parameter ref-safety defaults do not apply to return metadata.
                if target.Position < 0 {
                    HasAdapterUnscopedRef(target) == HasAdapterUnscopedRef(source) &&
                        IsAdapterScoped(target) == IsAdapterScoped(source)
                } else {
                    RefCapabilities.ImportedParameterContractsMatch(
                        target,
                        ClrNullability.GetParameterTypeSymbol(target),
                        source,
                        ClrNullability.GetParameterTypeSymbol(source)
                    )
                }
            ) &&
            AdapterRequiredParameterModifiersMatch(target, source) &&
            AdapterModifierSequenceMatches(target.GetOptionalCustomModifiers(), source.GetOptionalCustomModifiers())

        private func AdapterRequiredParameterModifiersMatch(target ParameterInfo, source ParameterInfo) bool {
            let targetModifiers = target.GetRequiredCustomModifiers()
            let sourceModifiers = source.GetRequiredCustomModifiers()
            if target.Position >= 0 &&
                source.Position >= 0 &&
                RefCapabilities.IsReadOnlyParameterKind(RefCapabilities.GetParameterRefKind(target)) &&
                RefCapabilities.IsReadOnlyParameterKind(RefCapabilities.GetParameterRefKind(source)) {
                return AdapterModifierSequenceMatches(
                    targetModifiers
                        .Where((modifier Type) -> modifier.FullName != "System.Runtime.InteropServices.InAttribute")
                        .ToArray(),
                    sourceModifiers
                        .Where((modifier Type) -> modifier.FullName != "System.Runtime.InteropServices.InAttribute")
                        .ToArray()
                )
            }
            return AdapterModifierSequenceMatches(targetModifiers, sourceModifiers)
        }

        private func ImportedMethodMetadataSupported(method MethodInfo) bool -> AdapterParameterMetadataSupported(
            method.ReturnParameter
        ) &&
            method.GetParameters().All(AdapterParameterMetadataSupported)

        private func ImportedPropertyMetadataSupported(property PropertyInfo) bool -> (
            property.GetMethod == nil ||
                (
                    ImportedMethodMetadataSupported(property.GetMethod!!) &&
                        !property.GetMethod!!.GetParameters().Any(IsAdapterScoped)
                )
        ) &&
            (
                property.SetMethod == nil ||
                    (
                        ImportedMethodMetadataSupported(property.SetMethod!!) &&
                            !property.SetMethod!!.GetParameters().Any(IsAdapterScoped)
                    )
            )

        private func ImportedEventMetadataSupported(eventInfo EventInfo) bool -> (
            eventInfo.AddMethod == nil ||
                (
                    ImportedMethodMetadataSupported(eventInfo.AddMethod!!) &&
                        !eventInfo.AddMethod!!.GetParameters().Any(IsAdapterScoped)
                )
        ) &&
            (
                eventInfo.RemoveMethod == nil ||
                    (
                        ImportedMethodMetadataSupported(eventInfo.RemoveMethod!!) &&
                            !eventInfo.RemoveMethod!!.GetParameters().Any(IsAdapterScoped)
                    )
            )

        private func AdapterParameterMetadataSupported(parameter ParameterInfo) bool -> parameter
            .GetOptionalCustomModifiers()
            .Length == 0 &&
            parameter
                .GetRequiredCustomModifiers()
                .All(
                    (modifier Type) -> (
                        modifier.FullName is "System.Runtime.InteropServices.InAttribute" or
                            "System.Runtime.CompilerServices.IsReadOnlyAttribute" or
                            "System.Runtime.CompilerServices.IsExternalInit"
                    )
                )

        private func AdapterModifierSequenceMatches(
            target []Type,
            source []Type
        ) bool -> target.Length == source.Length &&
            target.Zip(source).All((pair(First Type, Second Type)) -> ClrTypeUtilities.AreSame(pair.First, pair.Second))

        private func HasAdapterMethodUnscopedRef(method MethodInfo) bool -> RefCapabilities.HasUnscopedRef(method) ||
            HasAdapterUnscopedRef(method.ReturnParameter)

        private func HasAdapterUnscopedRef(parameter ParameterInfo) bool -> parameter
            .GetCustomAttributesData()
            .Any((attribute CustomAttributeData) -> KnownAttributes.IsUnscopedRef(attribute.AttributeType))

        private func HasAdapterUnmanagedConstraint(parameter Type) bool -> parameter
            .GetCustomAttributesData()
            .Any(
                (attribute CustomAttributeData) -> attribute
                    .AttributeType
                    .FullName == "System.Runtime.CompilerServices.IsUnmanagedAttribute"
            )

        private func IsAdapterInitOnly(setter MethodInfo) bool -> setter
            .ReturnParameter
            .GetRequiredCustomModifiers()
            .Any((modifier Type) -> modifier.FullName == "System.Runtime.CompilerServices.IsExternalInit")

        private func GetAdapterRefKind(parameter ParameterInfo) RefKind -> RefCapabilities.GetParameterRefKind(
            parameter
        )

        private func FormatAdapterSlot(
            slot FunctionSymbol
        ) string -> "${slot.Name}(${string.Join(", ", slot.Parameters.Select((parameter ParameterSymbol) -> parameter.Type.Name))}) ${slot.Type.Name}"

        private func CollectMergedUnsafeSpans(
            declarations IEnumerable[StructDeclarationSyntax],
            unsafeMergedSpans HashSet[(SourceText, TextSpan)]
        ) {
            for decl in declarations {
                if decl.IsUnsafe {
                    unsafeMergedSpans.Add((decl.SyntaxTree.Text, decl.Span))
                    for extent in decl.PartialPartExtents {
                        if extent.Text != nil {
                            unsafeMergedSpans.Add((extent.Text, extent.Span))
                        }
                    }
                }
                for method in decl.Methods {
                    if method.IsUnsafe && method.Body != nil {
                        unsafeMergedSpans.Add((method.Body.SyntaxTree.Text, method.Body.Span))
                    }
                }
                if decl.SharedBlock is {} sharedBlock {
                    for method in sharedBlock.Methods {
                        if method.IsUnsafe && method.Body != nil {
                            unsafeMergedSpans.Add((method.Body.SyntaxTree.Text, method.Body.Span))
                        }
                    }
                }
                if !decl.NestedTypes.IsDefaultOrEmpty {
                    CollectMergedUnsafeSpans(decl.NestedTypes.OfType[StructDeclarationSyntax](), unsafeMergedSpans)
                }
            }
        }

        /// ADR-0146 / issue #2243: recursively walks a syntax subtree and, for
        /// every "rich" anonymous-object literal (one carrying a base/interface
        /// clause, a method, or an event), synthesizes a top-level class
        /// declaration and records the (literal, declaration) pair.
        private func CollectRichAnonymousObjectDeclarations(
            node SyntaxNode,
            tree SyntaxTree,
            results List[(Node AnonymousClassExpressionSyntax, Declaration StructDeclarationSyntax)],
            diagnostics DiagnosticBag,
            ref counter int32,
            enclosingTypeParameters ImmutableArray[TypeParameterListSyntax],
            inUnsafeContext bool = false,
            unsafeMergedSpans HashSet[(SourceText, TextSpan)]? = nil,
            activeCode ConditionalCompilationMap? = nil
        ) {
            if activeCode?.IsActive(node) == false {
                return
            }
            var enclosingTypeParameters = enclosingTypeParameters
            var inUnsafeContext = inUnsafeContext
            let declaredTypeParameters TypeParameterListSyntax? = switch node {
                case FunctionDeclarationSyntax{TypeParameterList: {} functionParameters}: functionParameters
                case StructDeclarationSyntax{TypeParameterList: {} typeParameters}: typeParameters
                case InterfaceDeclarationSyntax{TypeParameterList: {} interfaceParameters}: interfaceParameters
                case VariableDeclarationSyntax{TypeParameterList: {} localFunctionParameters}: localFunctionParameters
                default: default(TypeParameterListSyntax?)
            }
            if declaredTypeParameters != nil {
                enclosingTypeParameters = enclosingTypeParameters.Add(declaredTypeParameters)
            }
            inUnsafeContext |= switch node {
                case structDecl is StructDeclarationSyntax: structDecl.IsUnsafe ||
                    unsafeMergedSpans?.Contains((structDecl.SyntaxTree.Text, structDecl.Span)) == true
                case funcDecl is FunctionDeclarationSyntax: funcDecl.IsUnsafe ||
                    (
                        funcDecl.Body != nil &&
                            unsafeMergedSpans?.Contains((funcDecl.Body.SyntaxTree.Text, funcDecl.Body.Span)) == true
                    )
                case BlockStatementSyntax{IsUnsafe: true}: true
                default: false
            }
            if node is AnonymousClassExpressionSyntax anon && IsRichAnonymousObject(anon) {
                let decl = SynthesizeAnonymousClassDeclaration(
                    anon,
                    tree,
                    counter++,
                    diagnostics,
                    enclosingTypeParameters,
                    inUnsafeContext
                )
                results.Add((anon, decl))
            }
            for child in node.GetChildren() {
                CollectRichAnonymousObjectDeclarations(
                    child,
                    tree,
                    results,
                    diagnostics,
                    &counter,
                    enclosingTypeParameters,
                    inUnsafeContext,
                    unsafeMergedSpans,
                    activeCode
                )
            }
        }

        /// Determines whether an anonymous-object literal is "rich" — carries a
        /// base/interface clause, a method, or an event — and therefore must be
        /// lowered through the synthesized-class pipeline (ADR-0146).
        private func IsRichAnonymousObject(syntax AnonymousClassExpressionSyntax) bool {
            if syntax.HasBaseType {
                return true
            }
            for member in syntax.Members {
                if member is FunctionDeclarationSyntax || member is EventDeclarationSyntax {
                    return true
                }
            }
            return false
        }

        /// ADR-0146 / issue #2243: synthesizes a top-level `class` declaration
        /// backing a rich anonymous-object literal. This declaration is a stable
        /// predeclared shell: fields use their explicit type or an `object`
        /// placeholder, methods/events and the base/interface type clauses retain
        /// syntax identity, and literal-site binding later installs inferred field
        /// types, constructor parameters, base arguments, captures, and bound
        /// method bodies without relocating executable expressions.
        private func SynthesizeAnonymousClassDeclaration(
            syntax AnonymousClassExpressionSyntax,
            tree SyntaxTree,
            index int32,
            diagnostics DiagnosticBag,
            enclosingTypeParameters ImmutableArray[TypeParameterListSyntax],
            inUnsafeContext bool = false
        ) StructDeclarationSyntax {
            let position = syntax.ObjectKeyword.Position
            let Tok = func(kind SyntaxKind, text string) SyntaxToken {
                return SyntaxToken(tree, kind, position, text, nil)
            }
            let identifier = Tok(SyntaxKind.IdentifierToken, "<>AnonClass$index")
            let classKeyword = Tok(SyntaxKind.ClassKeyword, "class")
            let fields = ImmutableArray.CreateBuilder[FieldDeclarationSyntax]()
            let methods = ImmutableArray.CreateBuilder[FunctionDeclarationSyntax]()
            let events = ImmutableArray.CreateBuilder[EventDeclarationSyntax]()
            for member in syntax.Members {
                switch member {
                    case field is AnonymousClassMemberInitializerSyntax {
                        fields.Add(
                            FieldDeclarationSyntax(
                                tree,
                                Tok(SyntaxKind.PublicKeyword, "public"),
                                field.LetOrVarKeyword,
                                field.Identifier,
                                field.TypeClause ?? TypeClauseSyntax(tree, Tok(SyntaxKind.IdentifierToken, "object"))
                            )
                        )
                    }
                    case method is FunctionDeclarationSyntax {
                        methods.Add(method)
                    }
                    case evt is EventDeclarationSyntax {
                        events.Add(evt)
                    }
                }
            }
            // Base/interface clause. Replicates ParseStructDeclaration's handling:
            // the first base type populates BaseTypeIdentifier, subsequent ones
            // AdditionalBaseTypeIdentifiers, and the full list is preserved on
            // BaseTypeClauses.
            var baseColon SyntaxToken? = nil
            var baseTypeIdentifier SyntaxToken? = nil
            var additionalBaseIdentifiers = ImmutableArray[SyntaxToken?].Empty
            var baseTypeClauses = GSharp
                .Core
                .CodeAnalysis
                .Syntax
                .SeparatedSyntaxList[TypeClauseSyntax](ImmutableArray[SyntaxNode].Empty)
            let syntaxBaseTypeClause TypeClauseSyntax? = syntax.BaseTypeClause
            if syntax.HasBaseType && syntaxBaseTypeClause != nil {
                baseColon = syntax.BaseColonToken
                baseTypeIdentifier = syntaxBaseTypeClause.ToNameToken()
                let nodesAndSeparators = ImmutableArray.CreateBuilder[SyntaxNode]()
                nodesAndSeparators.Add(syntaxBaseTypeClause)
                nodesAndSeparators.AddRange(syntax.AdditionalBaseTypeClauses.GetWithSeparators())
                let addlBuilder = ImmutableArray.CreateBuilder[SyntaxToken?]()
                for addl in syntax.AdditionalBaseTypeClauses {
                    addlBuilder.Add(addl.ToNameToken())
                }
                additionalBaseIdentifiers = addlBuilder.ToImmutable()
                baseTypeClauses = GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SeparatedSyntaxList[TypeClauseSyntax](nodesAndSeparators.ToImmutable())
            }
            let decl = StructDeclarationSyntax(
                tree,
                accessibilityModifier: nil,
                typeKeyword: nil,
                identifier,
                dataKeyword: nil,
                inlineKeyword: nil,
                openModifier: nil,
                classKeyword,
                Tok(SyntaxKind.OpenParenthesisToken, "("),
                GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ParameterSyntax](ImmutableArray[SyntaxNode].Empty),
                Tok(SyntaxKind.CloseParenthesisToken, ")"),
                baseColon,
                baseTypeIdentifier,
                additionalBaseIdentifiers,
                syntax.OpenBraceToken,
                fields.ToImmutable(),
                ImmutableArray[PropertyDeclarationSyntax].Empty,
                events.ToImmutable(),
                methods.ToImmutable(),
                syntax.CloseBraceToken
            )
            decl.IsSynthesizedRichAnonymousObject = true
            if inUnsafeContext {
                decl.UnsafeModifier = Tok(SyntaxKind.IdentifierToken, "unsafe")
            }
            let combinedTypeParameters = CombineRichTypeParameterLists(tree, position, enclosingTypeParameters)
            decl.TypeParameterList = combinedTypeParameters
            decl.RichAnonymousShellTypeParameterCount = combinedTypeParameters?.Parameters.Count ?? 0
            decl.BaseTypeClauses = baseTypeClauses
            return decl
        }

        private func CombineRichTypeParameterLists(
            tree SyntaxTree,
            position int32,
            lists ImmutableArray[TypeParameterListSyntax]
        ) TypeParameterListSyntax? {
            if lists.IsDefaultOrEmpty {
                return nil
            }
            if lists.Length == 1 {
                return lists[0]
            }
            let visible = HashSet[TypeParameterSyntax](ReferenceEqualityComparer.Instance)
            let names = HashSet[string](StringComparer.Ordinal)
            for var listIndex = lists.Length - 1; listIndex >= 0; listIndex-- {
                let parameters = lists[listIndex].Parameters
                for var parameterIndex = parameters.Count - 1; parameterIndex >= 0; parameterIndex-- {
                    let parameter = parameters[parameterIndex]
                    if names.Add(parameter.Identifier.ValueText) {
                        visible.Add(parameter)
                    }
                }
            }
            let nodes = ImmutableArray.CreateBuilder[SyntaxNode]()
            for list in lists {
                for parameter in list.Parameters {
                    if !visible.Contains(parameter) {
                        continue
                    }
                    if nodes.Count > 0 {
                        nodes.Add(SyntaxToken(tree, SyntaxKind.CommaToken, position, ",", nil))
                    }
                    nodes.Add(parameter)
                }
            }
            let Tok = func(kind SyntaxKind, text string) SyntaxToken {
                return SyntaxToken(tree, kind, position, text, nil)
            }
            return TypeParameterListSyntax(
                tree,
                Tok(SyntaxKind.OpenSquareBracketToken, "["),
                GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeParameterSyntax](nodes.ToImmutable()),
                Tok(SyntaxKind.CloseSquareBracketToken, "]")
            )
        }

        /// ADR-0066 D2/D3: pre-scans the top-level statements to determine the
        /// synthesized entry point's return type before binding. If any TLS
        /// `return` carries an expression, the entry point returns
        /// `int`; otherwise it returns `void`. Mixed bare and
        /// value-returning shapes report GS0287 at the first offending site,
        /// and recovery picks whichever shape appeared first. Awaits in TLS are
        /// reported via [`awaitFound`](paramref) for D3 async wiring.
        /// Returns and awaits inside nested function literals are deliberately
        /// ignored: they belong to the lambda, not the entry point.
        private func InferTopLevelEntryPointReturnType(
            globalStatements IReadOnlyList[GlobalStatementSyntax],
            diagnostics DiagnosticBag,
            out awaitFound bool,
            activeCode ConditionalCompilationMap
        ) TypeSymbol {
            var firstBare ReturnStatementSyntax? = nil
            var firstValue ReturnStatementSyntax? = nil
            var localAwaitFound = false
            for gs in globalStatements {
                CollectTopLevelReturnsAndAwaits(gs.Statement, &firstBare, &firstValue, &localAwaitFound, activeCode)
            }
            awaitFound = localAwaitFound
            if firstBare != nil && firstValue != nil {
                // Recovery: the first shape seen wins. The mismatch fires at the
                // *later* offender's location so the user sees which return
                // disagreed with the prevailing shape.
                let firstBareSpan = firstBare.ReturnKeyword.Span.Start
                let firstValueSpan = firstValue.ReturnKeyword.Span.Start
                if firstBareSpan < firstValueSpan {
                    diagnostics.ReportTopLevelReturnShapeMismatch(firstValue.ReturnKeyword.Location)
                    return TypeSymbol.Void
                } else {
                    diagnostics.ReportTopLevelReturnShapeMismatch(firstBare.ReturnKeyword.Location)
                    return TypeSymbol.Int32
                }
            }
            return if firstValue != nil { TypeSymbol.Int32 } else { TypeSymbol.Void }
        }

        /// Recursively walks [`node`](paramref), classifying every
        /// (cref:ReturnStatementSyntax) as either bare or value-returning,
        /// recording the first instance of each, and noting whether any
        /// (cref:AwaitExpressionSyntax) was encountered. Descent stops at
        /// (cref:FunctionLiteralExpressionSyntax) boundaries: returns
        /// and awaits inside lambdas belong to the lambda's own function body,
        /// not to the surrounding TLS entry point.
        private func CollectTopLevelReturnsAndAwaits(
            node SyntaxNode?,
            ref firstBare ReturnStatementSyntax?,
            ref firstValue ReturnStatementSyntax?,
            ref awaitFound bool,
            activeCode ConditionalCompilationMap
        ) {
            if node == nil || !activeCode.IsActive(node) {
                return
            }
            if node is FunctionLiteralExpressionSyntax || node is LambdaExpressionSyntax {
                // ADR-0066 D2/D3: lambda bodies host their own `return`s and
                // `await`s; skip them when inferring the TLS entry point shape.
                // ADR-0074 added arrow lambdas (LambdaExpressionSyntax); their
                // block-body `return` statements likewise belong to the lambda's
                // body, not the synthesized `<Main>$`.
                return
            }
            if node is AnonymousClassExpressionSyntax {
                // ADR-0146: a rich anonymous-object literal (`object { ... }`,
                // `object : Base { ... }`) carries its own method/accessor member
                // declarations. Their `return`s (and expression-bodied `->`
                // arrows lowered to returns) belong to those synthesized members,
                // not to the surrounding `<Main>$`. Stop descent so they don't
                // flip the entry point's inferred return type away from void.
                return
            }
            if node is AwaitExpressionSyntax {
                awaitFound = true
                // Await operands may themselves contain returns/awaits that
                // belong to the entry point — fall through to recurse.
            }
            if node is AwaitForRangeStatementSyntax || node is AwaitUsingStatementSyntax {
                // Issue #3214: the statement-level await forms (`await for … { }`
                // and `await using …`) carry their `await` as a keyword token on
                // the statement syntax — there is no AwaitExpressionSyntax child
                // to find. They make the synthesized entry point async exactly
                // like an expression-level `await`; the async state-machine
                // lowering handles the rest. Fall through to recurse: their
                // bodies may contain returns/awaits of their own.
                awaitFound = true
            }
            if node is ReturnStatementSyntax ret {
                if ret.Expression == nil {
                    if firstBare == nil {
                        firstBare = ret
                    }
                } else {
                    if firstValue == nil {
                        firstValue = ret
                    }
                }
                // The return expression itself may contain an `await` (e.g.
                // `return await Task.FromResult(0)`) — recurse so D3 sees it.
                if ret.Expression != nil {
                    CollectTopLevelReturnsAndAwaits(ret.Expression, &firstBare, &firstValue, &awaitFound, activeCode)
                }
                return
            }
            for child in node.GetChildren() {
                CollectTopLevelReturnsAndAwaits(child, &firstBare, &firstValue, &awaitFound, activeCode)
            }
        }

        private func CreateParentScope(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            preprocessorSymbols ImmutableHashSet[string]?,
            preserveLatestImportSyntaxTrees bool,
            includeVariables bool = true
        ) BoundScope {
            let parent = CreateRootScope(references ?? globalScope?.References, preprocessorSymbols)
            if globalScope?.ConditionalCompilation is {} conditionalCompilation {
                parent.ConditionalCompilation = conditionalCompilation
            }
            if globalScope?.HasExplicitConsumerAssemblyName == true {
                parent.SetConsumerAssemblyName(globalScope.ConsumerAssemblyName)
            }
            parent.GetBindingServices().SourceNullableAnnotationErrors = globalScope.SourceNullableAnnotationErrors
            parent.GetBindingServices().EntryPoint = globalScope.EntryPoint
            CopyPriorCellImports(globalScope, parent)
            let scope_ = BoundScope(parent)
            for package_ in globalScope.Packages {
                if package_.IsExplicitlyDeclared {
                    scope_.RegisterSourcePackage(package_.Name)
                }
            }
            for i in globalScope.Imports {
                scope_.TryImport(
                    if preserveLatestImportSyntaxTrees { i } else { ImportSymbol(i.Name, i.Target, declaration: nil) }
                )
            }
            for alias in globalScope.TypeAliases {
                var declaringPackage string? = nil
                globalScope?.AliasDeclaringPackages.TryGetValue(alias.Key, out declaringPackage)
                scope_.TryRedeclareTypeAlias(alias.Key, alias.Value, declaringPackage)
            }
            for f in globalScope.Functions {
                scope_.TryDeclareFunction(f)
                // Issue #1103: extension functions are flattened into
                // BoundGlobalScope.Functions (Binder.BindGlobalScope merges
                // GetDeclaredExtensionFunctions into Functions) so free-call
                // syntax resolves them as ordinary functions. The body-binding
                // pass binds member/function bodies against this rebuilt
                // scope, so the extension registry must be repopulated too —
                // otherwise member-syntax dispatch (`receiver.Ext()`) via
                // BoundScope.TryLookupExtensionFunction finds nothing and the
                // call reports GS0159 even though the free-call form binds.
                if f.IsExtension {
                    scope_.TryDeclareExtensionFunction(f)
                }
            }
            if includeVariables {
                for v in globalScope.Variables {
                    scope_.TryDeclareVariable(v)
                }
            }
            return scope_
        }

        private func CreateRootScope(
            references ReferenceResolver?,
            preprocessorSymbols ImmutableHashSet[string]?
        ) BoundScope {
            // Issues #3245/#3246: the legacy `print`/`input`/`rnd` builtins were
            // retired (clean cut) — the root scope declares no builtin functions.
            // Console interop (`System.Console`) is the supported story.
            return BoundScope(parent: nil, references: references, preprocessorSymbols: preprocessorSymbols)
        }

        private func ClrTypesEquivalent(a Type, b Type) bool -> ClrTypeUtilities.AreSame(a, b)

        private func IsPrimitiveTypeName(name string) bool {
            switch name {
                case "bool",
                "uint8",
                "int8",
                "int16",
                "uint16",
                "int32",
                "uint32",
                "int64",
                "uint64",
                "nint",
                "nuint",
                "float32",
                "float64",
                "decimal",
                "char",
                "string",
                "object",
                "byte",
                "sbyte",
                "short",
                "ushort",
                "int",
                "uint",
                "long",
                "ulong",
                "float",
                "double" {
                    return true
                }
                default {
                    return false
                }
            }
        }

        private func ResolveAccessibility(modifier SyntaxToken?) Accessibility {
            if modifier == nil {
                return Accessibility.Public
            }
            switch modifier.Kind {
                case SyntaxKind.PublicKeyword {
                    return Accessibility.Public
                }
                case SyntaxKind.InternalKeyword {
                    return Accessibility.Internal
                }
                case SyntaxKind.PrivateKeyword {
                    return Accessibility.Private
                }
                case SyntaxKind.ProtectedKeyword {
                    return Accessibility.Protected
                }
                default {
                    return Accessibility.Public
                }
            }
        }

        /// Issue #526 / #1506: resolves a dotted-qualifier type clause (`Outer.Inner`,
        /// `A.B.C`, `List[int32].Enumerator`) to a (cref:TypeSymbol)
        /// wrapping a (possibly nested, possibly constructed) CLR type.
        ///
        /// Strategy: enumerate "split points" between an outer prefix that is a
        /// fully-qualified type name and the remaining segments that name nested
        /// types of that outer. The longest viable outer prefix wins, which lets
        /// callers write both `Outer.Inner` (with `import Probe.CSharp`
        /// providing the namespace prefix) and the fully-qualified
        /// `Probe.CSharp.Outer.Inner`. A single trailing type-argument list
        /// attaches to the deepest (last) segment so a nested generic such as
        /// `Outer.Generic[int]` resolves to the constructed
        /// `Outer.Generic`1` closed type.
        ///
        /// Per-segment type-argument syntax (e.g. `Outer[T].Inner`,
        /// `List[int32].Enumerator`, `A[T].B[U].C`) is now fully expressible:
        /// the parser records a type-argument list per qualifier segment (see
        /// (cref:TypeClauseSyntax.GetSegmentTypeArguments)), and
        /// (cref:BindPerSegmentClrQualifiedTypeName) resolves the nested type against
        /// the <em>constructed</em> outer — the nested CLR type definition (which carries the
        /// outer's generic parameters) closed over the outer's type arguments plus each nested
        /// segment's own arguments — rather than the open definition.
        ///
        /// Issue #1069: returns the enclosing type of a (possibly nested) user type
        /// symbol — the value set via `SetContainingType` during declaration
        /// binding — or `null` for a top-level type or a non-aggregate symbol.
        private func SymbolContainingType(type TypeSymbol) TypeSymbol? -> switch type {
            case s is StructSymbol: s.ContainingType
            case e is EnumSymbol: e.ContainingType
            case i is InterfaceSymbol: i.ContainingType
            default: default(TypeSymbol?)
        }

        /// Issue #1521: gathers the flattened type arguments of the constructed
        /// generic enclosing segments (outermost-first) of a nested type-clause
        /// chain, aligned 1:1 with (cref:StructSymbol.CollectEnclosingTypeParameters).
        /// Returns `default` when no enclosing segment is a constructed
        /// generic, or when a generic enclosing segment was left open (its
        /// parameters could not be threaded), so the caller keeps the open nested
        /// definition unchanged.
        /// @param constructedSegments The per-segment constructed (or open) type symbols.
        /// @param deepestIndex The index of the deepest (nested) segment; enclosing segments are those before
        /// it.
        /// @returns The flattened enclosing type-argument vector, or `default`.
        private func CollectConstructedEnclosingArguments(
            constructedSegments []TypeSymbol,
            inheritedDeclaringContainers []StructSymbol?,
            startIndex int32,
            deepestIndex int32
        ) ImmutableArray[TypeSymbol] {
            var builder ImmutableArray[TypeSymbol].Builder? = nil
            var hasConstructedSegment = false
            for var i = startIndex; i < deepestIndex; i++ {
                let seg = constructedSegments[i]
                if seg is StructSymbol nestedConstruction &&
                    (
                        inheritedDeclaringContainers[i] != nil ||
                            !nestedConstruction.EnclosingTypeArguments.IsDefaultOrEmpty
                    ) {
                    builder?.Clear()
                    if !nestedConstruction.EnclosingTypeArguments.IsDefaultOrEmpty {
                        builder ??= ImmutableArray.CreateBuilder[TypeSymbol]()
                        builder.AddRange(nestedConstruction.EnclosingTypeArguments)
                        hasConstructedSegment = true
                    }
                } else if i == startIndex {
                    let headEnclosingParams = StructSymbol.CollectEnclosingTypeParameters(seg)
                    if !headEnclosingParams.IsDefaultOrEmpty {
                        builder ??= ImmutableArray.CreateBuilder[TypeSymbol]()
                        for tp in headEnclosingParams {
                            builder.Add(tp)
                        }
                    }
                }
                let ownParams = switch seg {
                    case s is StructSymbol: (s.Definition ?? s).DeclaredTypeParameters
                    case iface is InterfaceSymbol: (iface.Definition ?? iface).DeclaredTypeParameters
                    default: ImmutableArray[TypeParameterSymbol].Empty
                }
                if ownParams.IsDefaultOrEmpty {
                    // Non-generic enclosing segment contributes no own params.
                    continue
                }
                let ownArgs = switch seg {
                    case s is StructSymbol: s.TypeArguments
                    case iface is InterfaceSymbol: iface.TypeArguments
                    default: ImmutableArray[TypeSymbol].Empty
                }
                if ownArgs.IsDefaultOrEmpty || ownArgs.Length != ownParams.Length {
                    // A generic enclosing segment was left open — cannot thread a
                    // concrete enclosing-argument vector, so keep the nested type open.
                    return default(ImmutableArray[TypeSymbol])
                }
                builder ??= ImmutableArray.CreateBuilder[TypeSymbol]()
                builder.AddRange(ownArgs)
                hasConstructedSegment = true
            }
            return if hasConstructedSegment && builder != nil && builder.Count > 0 {
                builder.ToImmutable()
            } else {
                default(ImmutableArray[TypeSymbol])
            }
        }

        internal func ReportByRefLikeGenericTypeArgument(
            diagnostics DiagnosticBag,
            argument TypeSymbol,
            location TextLocation,
            openDefinition Type? = nil,
            index int32 = 0
        ) bool {
            if !TypeSymbol.IsByRefLike(argument) ||
                ClrTypeUtilities.GenericParameterAllowsByRefLike(openDefinition, index) {
                return false
            }
            let reason = "be used as a generic type argument"
            let message = string.Format(
                CultureInfo.CurrentCulture,
                DiagnosticDescriptors.ByRefLikeEscape.MessageFormat,
                argument,
                reason
            )
            if !AlreadyReportedHere(diagnostics, DiagnosticDescriptors.ByRefLikeEscape.Id, message, location) {
                diagnostics.ReportByRefLikeEscape(location, argument, reason)
            }
            return true
        }

        /// Issue #4032: reports `GS0152` when a closed generic TYPE clause
        /// (`class MyHandler : Handler[MyOptions]`, `var h Handler[Bad]`,
        /// …) violates a constraint the imported definition declares.
        /// @remarks `Type.MakeGenericType` checks constraints for a live runtime
        /// definition and does NOT for one loaded by a
        /// (cref:System.Reflection.MetadataLoadContext) — which is where
        /// every `/reference` assembly lives. So `Handler[string]` over
        /// `Handler<TOptions> where TOptions : SchemeOptions` closed
        /// silently, the emitted `extends` row named a type the CLR refuses,
        /// and the program threw `TypeLoadException: GenericArguments[0],
        /// 'System.String', … violates the constraint of type parameter
        /// 'TOptions'` the first time it touched the type. The imported generic
        /// METHOD path has checked this explicitly since #750/ADR-0088 for exactly
        /// the same reason; this is that check one type parameter over.
        ///
        /// <b>Only fully CLOSED instantiations are asked.</b> A type
        /// argument that still mentions a type parameter is erased to the
        /// `object` placeholder in [`clrArgs`](paramref), and asking a
        /// constraint of a placeholder is how a projection breaks constraint
        /// satisfaction for a SIBLING parameter (the #4016/#4031 lesson). An open
        /// instantiation has no closed answer to give, so it is left alone — the
        /// CLR only loads the type once it is closed anyway. The same-compilation
        /// class case is NOT skipped, because
        /// `ClrOverloadResolution.SatisfiesGenericTypeConstraints` is handed
        /// the SYMBOLIC vector and walks a user class's own base chain
        /// (`UserReferenceTypeErasedSymbolSatisfiesBaseConstraint`) rather
        /// than reading the erased `object`. That is the whole reason
        /// `class MyOptions : SchemeOptions` stays green.
        /// @param diagnostics The bag the diagnostic is reported into.
        /// @param openDefinition The open generic CLR definition.
        /// @param clrArgs The projected (possibly erased) CLR arguments.
        /// @param symbolicArgs The symbolic arguments, in the same order.
        /// @param location Where to anchor the diagnostic.
        /// @param typeArgumentLocation The source location of each explicit type argument, when available.
        /// @returns `true` when a diagnostic was reported.
        internal func ReportUnsatisfiedGenericTypeConstraint(
            diagnostics DiagnosticBag,
            openDefinition Type?,
            clrArgs []?Type,
            symbolicArgs ImmutableArray[TypeSymbol],
            location TextLocation,
            bindingScope BoundScope? = nil,
            typeArgumentLocation Func[int32, TextLocation]? = nil,
            references ReferenceResolver? = nil
        ) bool {
            if openDefinition == nil ||
                clrArgs == nil ||
                symbolicArgs.IsDefaultOrEmpty ||
                symbolicArgs.Length != clrArgs.Length {
                return false
            }
            let effectiveReferences = references ?? bindingScope?.References
            // Validate symbolic arguments before erasure or an open sibling can hide a ref struct.
            for var i = 0; i < symbolicArgs.Length; i++ {
                if !TypeSymbol.IsByRefLike(symbolicArgs[i]) {
                    continue
                }
                if ReportByRefLikeGenericTypeArgument(
                    diagnostics,
                    symbolicArgs[i],
                    typeArgumentLocation?.Invoke(i) ?? location,
                    openDefinition,
                    i
                ) {
                    return true
                }
            }
            if bindingScope is {} declaringScope && declaringScope.IsDeferringUserGenericConstraintChecks() {
                // Headers cannot validate incomplete source constructor or interface contracts.
                let capturedArgs = clrArgs.ToArray()
                let capturedReferences = declaringScope.References
                declaringScope
                    .GetPendingUserGenericConstraintChecks()
                    .Add(
                        PendingUserGenericConstraintCheck(
                            diagnostics,
                            ImmutableArray[TypeParameterSymbol].Empty,
                            symbolicArgs,
                            location,
                            () -> ReportUnsatisfiedGenericTypeConstraint(
                                diagnostics,
                                openDefinition,
                                capturedArgs,
                                symbolicArgs,
                                location,
                                references: capturedReferences
                            )
                        )
                    )
                return false
            }
            var anyOpen = false
            for symbolic in symbolicArgs {
                if symbolic == nil {
                    return false
                }
                anyOpen |= TypeSymbol.ContainsTypeParameter(symbolic)
            }
            if anyOpen {
                // Issue #4037: an OPEN instantiation. The closed check below cannot
                // answer here and must not be asked — a type argument that still
                // mentions a type parameter is erased to an `object` placeholder,
                // and asking a constraint of a placeholder is the #4016/#4031
                // defect. A DIFFERENT question does have an answer: when the
                // argument IS a type parameter, does its own constraint set imply
                // the bound the definition declares? That is the whole of
                // `class Unforwarded[T] : Handler[T]`, and it is what `csc` asks
                // (CS0314). Handled by its own reporter, which never falls through
                // to the closed path.
                if ReportUnforwardedGenericTypeParameterConstraint(
                    diagnostics,
                    openDefinition,
                    symbolicArgs,
                    location
                ) {
                    return true
                }
                if MissingAssemblyReferenceInspector.HasMissingGenericConstraint(
                    openDefinition,
                    effectiveReferences,
                    out var openMissingConstraintRef
                ) {
                    let missingMessage = string.Format(
                        CultureInfo.CurrentCulture,
                        DiagnosticDescriptors.MissingAssemblyReference.MessageFormat,
                        openMissingConstraintRef.TypeName,
                        openMissingConstraintRef.AssemblyName
                    )
                    if !AlreadyReportedHere(
                        diagnostics,
                        DiagnosticDescriptors.MissingAssemblyReference.Id,
                        missingMessage,
                        location
                    ) {
                        diagnostics.ReportMissingAssemblyReference(
                            location,
                            openMissingConstraintRef.TypeName,
                            openMissingConstraintRef.AssemblyName
                        )
                    }
                    return true
                }
                return false
            }
            let symbolicVector = ImmutableArray.CreateRange(symbolicArgs, (arg TypeSymbol) -> cast[TypeSymbol?](arg))
            if ClrOverloadResolution.SatisfiesGenericTypeConstraints(
                openDefinition,
                clrArgs,
                symbolicVector,
                out var failedIndex,
                out var failedConstraint
            ) ||
                failedIndex < 0 ||
                failedIndex >= symbolicArgs.Length {
                // Known special-flag constraints (class/struct/new()) and loadable bounds
                // passed; if the definition carries an unreadable type bound, report GS0647 (#6425, #6023).
                if MissingAssemblyReferenceInspector.HasMissingGenericConstraint(
                    openDefinition,
                    effectiveReferences,
                    out var missingConstraintRef
                ) {
                    let missingMessage = string.Format(
                        CultureInfo.CurrentCulture,
                        DiagnosticDescriptors.MissingAssemblyReference.MessageFormat,
                        missingConstraintRef.TypeName,
                        missingConstraintRef.AssemblyName
                    )
                    if !AlreadyReportedHere(
                        diagnostics,
                        DiagnosticDescriptors.MissingAssemblyReference.Id,
                        missingMessage,
                        location
                    ) {
                        diagnostics.ReportMissingAssemblyReference(
                            location,
                            missingConstraintRef.TypeName,
                            missingConstraintRef.AssemblyName
                        )
                    }
                    return true
                }
                return false
            }
            if MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                clrArgs[failedIndex],
                effectiveReferences,
                out var missingArgRef
            ) {
                let missingArgMessage = string.Format(
                    CultureInfo.CurrentCulture,
                    DiagnosticDescriptors.MissingAssemblyReference.MessageFormat,
                    missingArgRef.TypeName,
                    missingArgRef.AssemblyName
                )
                let argLocation = typeArgumentLocation?.Invoke(failedIndex) ?? location
                if !AlreadyReportedHere(
                    diagnostics,
                    DiagnosticDescriptors.MissingAssemblyReference.Id,
                    missingArgMessage,
                    argLocation
                ) {
                    diagnostics.ReportMissingAssemblyReference(
                        argLocation,
                        missingArgRef.TypeName,
                        missingArgRef.AssemblyName
                    )
                }
                return true
            }
            var failedParameter Type
            try {
                let typeParameters = openDefinition.GetGenericArguments()
                if failedIndex >= typeParameters.Length {
                    return false
                }
                failedParameter = typeParameters[failedIndex]
            } catch (Exception) {
                // A metadata load failure did not disprove the constraint.
                return false
            }
            if failedConstraint != nil &&
                object.ReferenceEquals(failedConstraint, failedParameter) &&
                MissingAssemblyReferenceInspector.HasMissingGenericConstraint(
                    openDefinition,
                    effectiveReferences,
                    out var missingBoundRef
                ) {
                let missingBoundMessage = string.Format(
                    CultureInfo.CurrentCulture,
                    DiagnosticDescriptors.MissingAssemblyReference.MessageFormat,
                    missingBoundRef.TypeName,
                    missingBoundRef.AssemblyName
                )
                if !AlreadyReportedHere(
                    diagnostics,
                    DiagnosticDescriptors.MissingAssemblyReference.Id,
                    missingBoundMessage,
                    location
                ) {
                    diagnostics.ReportMissingAssemblyReference(
                        location,
                        missingBoundRef.TypeName,
                        missingBoundRef.AssemblyName
                    )
                }
                return true
            }
            let typeArgument = symbolicArgs[failedIndex]
            let constraintDescription = DescribeClrConstraint(failedParameter, failedConstraint)
            // Issue #4032 (review follow-up): report ONCE PER EXPRESSION, not once
            // per call. `ExpressionBinder.TryCloseImportedGenericTypeReceiver` is a
            // BACKTRACKING PROBE — it is reached THREE times while binding
            // `System.Nullable[string].Value` and TWICE for
            // `Handler[string].Describe()`. Measured with a stack dump at the
            // probe's entry rather than read off the code, because the obvious
            // reading (three different resolvers) is wrong: it is `BindAccessorExpression`
            // re-attempting THE SAME qualified walk through three entry points,
            // all converging on `TryWalkQualifiedClrTypePath`:
            //
            //   1  BindAccessorExpression:~81  -> TryBindFullyQualifiedClrStaticAccess
            //                                     (the full out-param overload, tried first)
            //   2  BindAccessorExpression:~558 -> TryBindImportAccessor
            //   3  BindAccessorExpression:~630 -> TryBindFullyQualifiedClrStaticAccess
            //                                     (the 3-arg overload, which DISCARDS the out-params)
            //
            // The unqualified "two" is the same method attempting the other
            // resolver twice — `TryResolveConstructedGenericTypeReceiver`, from
            // `BindAccessorExpression` at ~221 and again at ~690. Every OTHER
            // construction site calls this checker exactly once (measured, by
            // tracing all seven), so this is not a general fan-out.
            //
            // A per-call report turned one violation into three identical errors,
            // and the COUNT was a function of how many internal paths the binder
            // happened to take — which is exactly the kind of detail that must not
            // reach an author. Suppressing a byte-identical diagnostic (same id,
            // same span, same message) loses nothing a reader could have
            // distinguished, and the repo already takes this position for exact
            // duplicates (`DiagnosticBag.SuppressDuplicateDiagnosticsIn`).
            //
            // The RETURN VALUE is unchanged when a duplicate is suppressed: callers
            // use it to mean "this construction is invalid, stop", and every probe
            // must still bail out even though only the first one printed.
            let message = string.Format(
                CultureInfo.CurrentCulture,
                DiagnosticDescriptors.TypeArgumentDoesNotSatisfyConstraint.MessageFormat,
                typeArgument,
                failedParameter.Name,
                constraintDescription
            )
            if AlreadyReportedHere(
                diagnostics,
                DiagnosticDescriptors.TypeArgumentDoesNotSatisfyConstraint.Id,
                message,
                location
            ) {
                return true
            }
            diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
                location,
                failedParameter.Name,
                typeArgument,
                constraintDescription
            )
            return true
        }

        /// Issue #4037: reports `GS0580` when an OPEN instantiation of a
        /// constrained generic writes the enclosing declaration's own type
        /// parameter at a position whose bound that parameter does not forward —
        /// `class Unforwarded[T] : Handler[T]` over
        /// `Handler<TOptions> where TOptions : SchemeOptions`.
        /// @remarks <b>The rule, and why it is not the #4032 check.</b> #4032 asks
        /// "does this ARGUMENT satisfy the bound", which only a CLOSED
        /// instantiation can answer. Here there is no argument: `T` stands
        /// for every type its own bounds admit, so the instantiation is valid
        /// exactly when `T`'s bounds are at least as strong as the
        /// definition's — C# §13.4.3, which `csc` reports as
        /// <b>CS0314</b>. Measured, not assumed: `csc` reports CS0314 (not
        /// CS0311, which is the CONCRETE-argument case G# already spells GS0152)
        /// at a base clause, a field type, a local type, an interface list entry
        /// and a return type alike, which is why this sits at the shared
        /// construction sites rather than in the base-clause binder.
        ///
        /// <b>What is still not asked.</b> Only a type argument that IS a
        /// type parameter. A composite open shape (`Handler[List[T]]`) has
        /// no forwarding question to ask and is skipped exactly as before, and so
        /// is a position whose declared bound MENTIONS another of the
        /// definition's own parameters (#4031's dependent-bound shape). The rule
        /// therefore only ever ADDS rejections it can prove.
        /// @param diagnostics The bag the diagnostic is reported into.
        /// @param openDefinition The open generic CLR definition.
        /// @param symbolicArgs The symbolic arguments, in declaration order.
        /// @param location Where to anchor the diagnostic.
        /// @returns `true` when a diagnostic was reported.
        private func ReportUnforwardedGenericTypeParameterConstraint(
            diagnostics DiagnosticBag,
            openDefinition Type,
            symbolicArgs ImmutableArray[TypeSymbol],
            location TextLocation
        ) bool {
            for var i = 0; i < symbolicArgs.Length; i++ {
                if symbolicArgs[i] is not TypeParameterSymbol argument {
                    continue
                }
                if ClrOverloadResolution.TypeParameterForwardsDeclaredConstraints(
                    openDefinition,
                    i,
                    argument,
                    out var failedConstraint,
                    out var declaredParameterName
                ) ||
                    declaredParameterName == nil {
                    continue
                }
                var declaredParameter Type
                try {
                    declaredParameter = openDefinition.GetGenericArguments()[i]
                } catch (Exception) {
                    // A metadata load failure did not disprove the constraint.
                    continue
                }
                if failedConstraint != nil && object.ReferenceEquals(failedConstraint, declaredParameter) {
                    // Unreadable type bound: defer to caller's GS0647 missing-assembly diagnostic (#5176, #6425).
                    return false
                }
                let constraintDescription = DescribeClrConstraint(declaredParameter, failedConstraint)
                // Issue #4037: the same once-per-expression rule #4032 established.
                // The receiver probes that made a single violation print three
                // times are the same probes here.
                let message = string.Format(
                    CultureInfo.CurrentCulture,
                    DiagnosticDescriptors.TypeParameterDoesNotForwardConstraint.MessageFormat,
                    argument.Name,
                    declaredParameterName,
                    constraintDescription
                )
                if !AlreadyReportedHere(
                    diagnostics,
                    DiagnosticDescriptors.TypeParameterDoesNotForwardConstraint.Id,
                    message,
                    location
                ) {
                    diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                        location,
                        argument.Name,
                        declaredParameterName,
                        constraintDescription
                    )
                }
                // One diagnostic per construction, even when two positions fail:
                // the author fixes the declaration, not the instantiation.
                return true
            }
            return false
        }

        /// Validates queued declaration type contracts after member binding and closes the queue.
        /// @remarks Called from `BindGlobalScope` after
        /// `ExpandStructInterfaceClosures`. The BINDING constraint is the
        /// interface-members loop just above it: that is where an interface's own
        /// type-parameter constraints are resolved (#2519), and nothing before it
        /// can answer #4089's question at all.
        ///
        /// <b>The later boundary is the conservative choice, and it was
        /// measured rather than argued.</b> The obvious worry is
        /// (cref:SatisfiesConstraint)'s interface arm: it answers through
        /// (cref:ImplementsInterface), which reads a class's own
        /// `Interfaces` list, so flushing before the closure expansion might
        /// reject a class that inherits its implementation. Traced by moving the
        /// call up to immediately after the interface-members loop, rebuilding, and
        /// compiling both shapes — an implementation inherited from a BASE CLASS
        /// and one reached through a BASE INTERFACE. Both stay green at either
        /// boundary, because (cref:ImplementsInterface) walks
        /// `BaseClass` itself and asks `SelfAndAllBaseInterfaces()`, and
        /// both of those are populated by the time the interface loop ends. The
        /// later point is kept anyway — it is the first place at which every
        /// declaration-phase structure this predicate can read is final — and both
        /// shapes are pinned as green rows so moving either boundary is caught.
        ///
        /// The queue is DRAINED before the first check is answered, not
        /// cleared after the last. The deferral only works while the queue is a
        /// faithful record of what has yet to be asked, so it must be left empty on
        /// every path: were a check to throw, a clear-afterwards would strand the
        /// remaining items in the root scope and they would be answered later
        /// against whatever declaration happened to trigger the next flush. This is
        /// the error-path counterpart of the two speculative rollback sites in
        /// `ResolvePartialTypeParameterConstraints`.
        /// @param scope Any scope in the compilation's chain.
        /// @param diagnostics The compilation diagnostic bag, including late reports from child binders.
        internal func FlushPendingUserGenericConstraintChecks($scope BoundScope, diagnostics DiagnosticBag? = nil) {
            let pending = $scope.GetPendingUserGenericConstraintChecks()
            // Clear the latch FIRST: anything the reports themselves bind is
            // answered in place rather than re-queued behind a flush that has
            // already begun.
            $scope.SetDeferUserGenericConstraintChecks(false)
            // Then DRAIN before answering anything. Emptying the queue up front
            // rather than after the loop is what makes the flush exception-safe:
            // if a check throws, the queue is already empty, so no stale work item
            // survives to be answered later against an unrelated declaration.
            let draining = pending.ToArray()
            pending.Clear()
            for check in draining {
                let diagnosticMark = check.Diagnostics.Count
                RunUserGenericTypeClauseConstraintCheck(check)
                if diagnostics != nil && !object.ReferenceEquals(diagnostics, check.Diagnostics) {
                    diagnostics.AddRange(check.Diagnostics.VisibleSince(diagnosticMark))
                }
            }
        }

        internal func CheckUserGenericTypeClauseConstraints(
            $scope BoundScope,
            diagnostics DiagnosticBag,
            declaredParameters ImmutableArray[TypeParameterSymbol],
            typeArgs ImmutableArray[TypeSymbol],
            location TextLocation
        ) bool {
            if declaredParameters.IsDefaultOrEmpty ||
                typeArgs.IsDefaultOrEmpty ||
                declaredParameters.Length != typeArgs.Length {
                return false
            }
            let pending = PendingUserGenericConstraintCheck(diagnostics, declaredParameters, typeArgs, location)
            if !$scope.IsDeferringUserGenericConstraintChecks() {
                return RunUserGenericTypeClauseConstraintCheck(pending)
            }
            $scope.GetPendingUserGenericConstraintChecks().Add(pending)
            return false
        }

        /// Issues #4089/#4090: asks the OPEN (forwarding) question first and, only
        /// when it reports nothing, the CLOSED (satisfaction) question. They are
        /// complementary per position — an argument is either a bare type
        /// parameter, fully closed, or a composite open shape neither asks — so the
        /// ordering only decides which of two positions in the SAME vector wins the
        /// one-diagnostic-per-construction budget.
        /// @param check The recorded construction.
        private func RunUserGenericTypeClauseConstraintCheck(check PendingUserGenericConstraintCheck) bool {
            if check.DeferredCheck is {} deferred {
                return deferred()
            }
            if ReportUnforwardedUserGenericConstraint(
                check.Diagnostics,
                check.DeclaredParameters,
                check.TypeArgs,
                check.Location
            ) {
                return true
            }
            return ReportUnsatisfiedUserGenericTypeArgument(
                check.Diagnostics,
                check.DeclaredParameters,
                check.TypeArgs,
                check.Location
            )
        }

        /// Issue #4067: reports `GS0580` when an instantiation of a
        /// <b>G#-declared</b> constrained generic writes the enclosing
        /// declaration's own type parameter at a position whose bound that
        /// parameter does not forward — `class Unf[T] : GsHandler[T]` over
        /// `open class GsHandler[TOptions SchemeOptions]`.
        /// @remarks <b>Why #4037's checker cannot reach this.</b> #4037 put the
        /// implication rule at
        /// (cref:ReportUnsatisfiedGenericTypeConstraint), the one entry
        /// point every user-facing `Type.MakeGenericType` construction funnels
        /// through. A G#-declared generic base is never closed that way: the
        /// declaration binder resolves it by symbol substitution over
        /// `StructSymbol` / `InterfaceSymbol` / `TypeParameterSymbol`
        /// and never touches a CLR open definition, so it reaches no CLR checker at
        /// all. The RULE is identical (C# §13.4.3, which `csc` spells
        /// `CS0314`); only the substrate differs, so this is the symbolic twin
        /// of `ClrOverloadResolution.TypeParameterForwardsDeclaredConstraints`
        /// and reports the same diagnostic.
        ///
        /// <b>Only a type argument that IS a type parameter.</b> A composite
        /// open shape (`GsHandler[List[T]]`) has no forwarding question. A
        /// CLOSED argument is a DIFFERENT question that this checker deliberately
        /// does not ask; since #4090 it is asked immediately afterwards by
        /// (cref:ReportUnsatisfiedUserGenericTypeArgument), which reports
        /// `GS0152`.
        ///
        /// <b>A declared bound that mentions another of the definition's own
        /// parameters is skipped</b>, exactly as #4037 skips it: that is the
        /// #4031/#4041 dependent shape, where answering on an unsubstituted
        /// parameter is precisely what goes wrong.
        ///
        /// <b>Never called at the construction site.</b> #4067 wired this
        /// inline at the STRUCT/CLASS type clause, which made the answer a function
        /// of DECLARATION ORDER: a declaration's type-parameter constraints are
        /// resolved when its own body/members are bound, so a reference that binds
        /// earlier reads `ClassConstraint == null` and is silently accepted.
        /// Measured three ways — a generic INTERFACE is always accepted (#4089,
        /// because interface members bind after every class body, #2519), and even
        /// the class case flips on source order (`class Unf[T] { var f
        /// GsHandler[T] }` is accepted when `GsHandler` is declared BELOW
        /// it and rejected when it is declared above). #4089/#4090 therefore route
        /// every type-clause construction through
        /// (cref:CheckUserGenericTypeClauseConstraints), which queues the
        /// question until (cref:FlushPendingUserGenericConstraintChecks)
        /// runs it with every same-compilation constraint resolved. The RULE is
        /// unchanged; only when it is asked moved.
        /// @param diagnostics The bag the diagnostic is reported into.
        /// @param declaredParameters The definition's own type parameters.
        /// @param typeArgs The symbolic arguments, in declaration order.
        /// @param location Where to anchor the diagnostic.
        /// @returns `true` when a diagnostic was reported.
        internal func ReportUnforwardedUserGenericConstraint(
            diagnostics DiagnosticBag,
            declaredParameters ImmutableArray[TypeParameterSymbol],
            typeArgs ImmutableArray[TypeSymbol],
            location TextLocation
        ) bool {
            if declaredParameters.IsDefaultOrEmpty ||
                typeArgs.IsDefaultOrEmpty ||
                declaredParameters.Length != typeArgs.Length {
                return false
            }
            for var i = 0; i < typeArgs.Length; i++ {
                if typeArgs[i] is not TypeParameterSymbol argument {
                    continue
                }
                let declared TypeParameterSymbol? = declaredParameters[i]
                if declared == nil || object.ReferenceEquals(declared, argument) {
                    continue
                }
                if TypeParameterForwardsUserDeclaredConstraints(argument, declared, out var constraintDescription) ||
                    constraintDescription == nil {
                    continue
                }
                // Issue #4032's once-per-expression rule, inherited through #4037.
                // A type clause is re-bound through several entry points, so a
                // per-call report would turn one violation into a count that is a
                // function of how many internal paths the binder happened to take.
                let message = string.Format(
                    CultureInfo.CurrentCulture,
                    DiagnosticDescriptors.TypeParameterDoesNotForwardConstraint.MessageFormat,
                    argument.Name,
                    declared.Name,
                    constraintDescription
                )
                if !AlreadyReportedHere(
                    diagnostics,
                    DiagnosticDescriptors.TypeParameterDoesNotForwardConstraint.Id,
                    message,
                    location
                ) {
                    diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                        location,
                        argument.Name,
                        declared.Name,
                        constraintDescription
                    )
                }
                // One diagnostic per construction, even when two positions fail:
                // the author fixes the declaration, not the instantiation.
                return true
            }
            return false
        }

        /// Issue #4090: reports `GS0152` when a CLOSED type argument at a
        /// <b>G#-declared</b> generic TYPE clause does not satisfy the bound the
        /// definition declares — `class Bad : GsHandler[Unrelated]` and
        /// `var f GsHandler[Unrelated]` over
        /// `open class GsHandler[TOptions SchemeOptions]`.
        /// @remarks <b>The rule already exists; only this site did not ask it.</b>
        /// The CONSTRUCTOR spelling `GsHandler[Unrelated]()` has always
        /// reported `GS0152` — `OverloadResolver.Constructors` runs
        /// (cref:SatisfiesConstraint) over the vector — and so has the
        /// struct-literal spelling (`ExpressionBinder.Literals`). The two
        /// TYPE-position construction sites
        /// (`BindNonNullableTypeClause` and
        /// `BindAndConstructUserGenericSegment`) called nothing, so the same
        /// violation written as a base clause or a field/variable type compiled and
        /// emitted IL that fails verification with
        /// `UnsatisfiedMethodParentInst`. This is C# §13.4.3's concrete half,
        /// which `csc` spells `CS0311`.
        ///
        /// <b>Only fully CLOSED arguments are asked</b>, which is the exact
        /// complement of (cref:ReportUnforwardedUserGenericConstraint): an
        /// argument that still mentions a type parameter stands for every type its
        /// own bounds admit and has no closed answer here, so it is the FORWARDING
        /// question (`GS0580`) or it is a composite open shape that neither
        /// checker asks. The two never both fire at one position.
        ///
        /// <b>The whole vector builds the substitution before any position is
        /// checked.</b> A dependent bound (`[TBase, TDerived TBase]`, #4043)
        /// is only answerable once the BOUNDING parameter's own argument is known,
        /// and (cref:SatisfiesConstraint) reads it out of that map. A
        /// per-position check without it would ACCEPT — the deliberate
        /// indeterminate direction — and silently lose the dependent shape.
        /// @param diagnostics The bag the diagnostic is reported into.
        /// @param declaredParameters The definition's own type parameters.
        /// @param typeArgs The symbolic arguments, in declaration order.
        /// @param location Where to anchor the diagnostic.
        /// @returns `true` when a diagnostic was reported.
        internal func ReportUnsatisfiedUserGenericTypeArgument(
            diagnostics DiagnosticBag,
            declaredParameters ImmutableArray[TypeParameterSymbol],
            typeArgs ImmutableArray[TypeSymbol],
            location TextLocation
        ) bool {
            if declaredParameters.IsDefaultOrEmpty ||
                typeArgs.IsDefaultOrEmpty ||
                declaredParameters.Length != typeArgs.Length {
                return false
            }
            // Issue #4043: the dependent bound needs the sibling's argument, so the
            // whole vector is mapped before any position is asked.
            let substitution = Dictionary[TypeParameterSymbol, TypeSymbol]()
            for var i = 0; i < typeArgs.Length; i++ {
                if declaredParameters[i] is {} parameter && typeArgs[i] is {} argument {
                    substitution[parameter] = argument
                }
            }
            for var i = 0; i < typeArgs.Length; i++ {
                let declared TypeParameterSymbol? = declaredParameters[i]
                let typeArgument TypeSymbol? = typeArgs[i]
                if declared == nil ||
                    typeArgument == nil ||
                    typeArgument == TypeSymbol.Error ||
                    object.ReferenceEquals(declared, typeArgument) {
                    continue
                }
                // The OPEN half of the question belongs to
                // ReportUnforwardedUserGenericConstraint, which has already run.
                if TypeSymbol.ContainsTypeParameter(typeArgument) {
                    continue
                }
                if SatisfiesConstraint(typeArgument, declared, substitution) {
                    continue
                }
                let constraintDescription = DescribeConstraint(declared)
                // Issue #4032's once-per-expression rule, inherited through #4067.
                // A type clause is re-bound through several entry points, so a
                // per-call report would turn one violation into a count that is a
                // function of how many internal paths the binder happened to take.
                let message = string.Format(
                    CultureInfo.CurrentCulture,
                    DiagnosticDescriptors.TypeArgumentDoesNotSatisfyConstraint.MessageFormat,
                    typeArgument,
                    declared.Name,
                    constraintDescription
                )
                if !AlreadyReportedHere(
                    diagnostics,
                    DiagnosticDescriptors.TypeArgumentDoesNotSatisfyConstraint.Id,
                    message,
                    location
                ) {
                    diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
                        location,
                        declared.Name,
                        typeArgument,
                        constraintDescription
                    )
                }
                // One diagnostic per construction, matching the forwarding twin.
                return true
            }
            return false
        }

        /// Issue #4067: whether [`argument`](paramref)'s own constraint set
        /// implies every constraint [`declared`](paramref) requires, so that
        /// writing it at that position is valid for EVERY type the argument admits.
        /// @remarks <b>Two different walks, and the difference is load-bearing.</b>
        /// A TYPE bound is implied by anything the argument is provably an instance
        /// of, so it is asked of the argument AND of every bound in its chain —
        /// that is what makes `[T DisposableOptions]` forward
        /// `[TOptions IDisposable]` when `DisposableOptions` implements
        /// it, the false rejection #4037's review caught in the imported twin. A
        /// SPECIAL constraint (`struct` / `class` / `new()` /
        /// `unmanaged`) is a property of the PARAMETER's own declaration and
        /// is asked only of the type parameters in the chain: a class bound with a
        /// public parameterless constructor does NOT give the parameter
        /// `new()`, and accepting it there would be a false accept the CLR
        /// then refuses.
        ///
        /// <b>Indeterminate accepts.</b> A bound that still mentions a type
        /// parameter has no closed answer here and is skipped, and so is a
        /// dependent bound (`TypeParameterBound`) — the #4031/#4041 shape. A
        /// wrong "no" is a GS0580 on a legal program, which is strictly worse than
        /// the defect being fixed.
        /// @param argument The type parameter written as the type argument.
        /// @param declared The definition's type parameter at that position.
        /// @param failedConstraint The unforwarded constraint's description, when the answer is no.
        /// @returns `true` when every constraint is forwarded.
        private func TypeParameterForwardsUserDeclaredConstraints(
            argument TypeParameterSymbol,
            declared TypeParameterSymbol,
            out failedConstraint string?
        ) bool {
            failedConstraint = nil
            let parameters = EnumerateForwardedParameterChain(argument)
            if declared.HasValueTypeConstraint &&
                !AnyParameter(
                    parameters,
                    (p TypeParameterSymbol) -> p.HasValueTypeConstraint || p.HasUnmanagedConstraint
                ) {
                failedConstraint = "struct"
                return false
            }
            if declared.HasUnmanagedConstraint &&
                !AnyParameter(parameters, (p TypeParameterSymbol) -> p.HasUnmanagedConstraint) {
                failedConstraint = "unmanaged"
                return false
            }
            if declared.HasReferenceTypeConstraint {
                if !IsReferenceTypeForConstraint(argument) {
                    failedConstraint = if declared.HasNullableReferenceTypeConstraint { "class?" } else { "class" }
                    return false
                }
                if !declared.HasNullableReferenceTypeConstraint && !SatisfiesNotNullConstraint(argument) {
                    failedConstraint = "class"
                    return false
                }
            }
            if declared.HasNotNullConstraint && !SatisfiesNotNullConstraint(argument) {
                failedConstraint = "notnull"
                return false
            }
            if declared.HasDefaultConstructorConstraint &&
                !(
                    argument.HasDefaultConstructorConstraint ||
                        AnyParameter(
                            parameters,
                            (p TypeParameterSymbol) -> p.HasValueTypeConstraint || p.HasUnmanagedConstraint
                        )
                ) {
                failedConstraint = "new()"
                return false
            }
            if declared.Constraint == TypeParameterConstraint.Comparable && !AnyBound(argument, IsComparable) {
                failedConstraint = "comparable"
                return false
            }
            if declared.EffectiveClassConstraint is {} classBound &&
                !TypeSymbol.ContainsTypeParameter(classBound) &&
                !AnyBound(argument, (candidate TypeSymbol) -> SatisfiesClassConstraint(candidate, classBound)) {
                failedConstraint = SymbolDisplay.ToTypeDisplayString(classBound)
                return false
            }
            if declared.InterfaceConstraint is {} userInterfaceBound &&
                !TypeSymbol.ContainsTypeParameter(userInterfaceBound) {
                let allowNullableInterface = declared.HasNullableInterfaceConstraint
                if !AnyBound(
                    argument,
                    (candidate TypeSymbol) -> ImplementsInterface(candidate, userInterfaceBound, allowNullableInterface)
                ) {
                    let displayType TypeSymbol = if allowNullableInterface {
                        NullableTypeSymbol.Get(userInterfaceBound)
                    } else {
                        userInterfaceBound
                    }
                    failedConstraint = SymbolDisplay.ToTypeDisplayString(displayType)
                    return false
                }
            }
            if declared.ClrInterfaceConstraint is {} clrInterfaceBound &&
                !TypeSymbol.ContainsTypeParameter(clrInterfaceBound) &&
                !AnyBound(
                    argument,
                    (candidate TypeSymbol) -> SatisfiesClrInterfaceConstraint(candidate, clrInterfaceBound, declared)
                ) {
                failedConstraint = SymbolDisplay.ToTypeDisplayString(clrInterfaceBound)
                return false
            }
            return true
        }

        /// Issue #4067: [`argument`](paramref) and every type parameter its
        /// own bounds prove it to be an instance of — through a dependent bound
        /// (`[U SchemeOptions, T U]`) or through a type-parameter-valued class
        /// constraint. Cycle-safe and TOTAL: a cycle is already rejected at
        /// declaration by `GS0581`, and the visited set terminates the walk on
        /// a malformed symbol graph anyway.
        /// @remarks Issue #4084 made this `internal`: the IMPORTED
        /// twin of #4067's rule,
        /// `ClrOverloadResolution.TypeParameterSatisfiesClrBound`, asks the
        /// same "which parameters does this one stand for" question and had a
        /// second, narrower walk that read only `ClassConstraint`. This is a
        /// pure symbol walk with no `Type` dependency, so both sides can
        /// share it — and a dependent bound now forwards on both.
        ///
        /// <b>Review finding (#4084): the 32-element cap is gone.</b> It was
        /// belt-and-braces on top of the visited set, and it was LOSSY: a chain of
        /// 40 dependent bounds ending in a class or interface bound was truncated
        /// and the bound reported unforwarded. Measured on this branch's parent
        /// `b4478875` and before this removal — a 40-link chain reported
        /// `GS0159` at an imported generic method and `GS0580` at an
        /// imported generic type, while the 5-link control bound. The cap was
        /// never needed: (cref:AddForwardedParameter) refuses a parameter
        /// already in the set, so the walk visits each DISTINCT parameter at most
        /// once and terminates on any graph, cyclic or not. The membership test is
        /// a (cref:HashSet{T}) on reference identity so removing the bound
        /// does not turn the walk quadratic.
        /// @param argument The type parameter to walk from.
        /// @returns The chain, argument first.
        internal func EnumerateForwardedParameterChain(argument TypeParameterSymbol) List[TypeParameterSymbol] {
            let chain = List[TypeParameterSymbol]{argument}
            let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance){argument}
            for var i = 0; i < chain.Count; i++ {
                let current = chain[i]
                AddForwardedParameter(chain, visited, current.TypeParameterBound)
                AddForwardedParameter(chain, visited, current.ClassConstraint as TypeParameterSymbol)
            }
            return chain
        }

        internal func EnumerateForwardedParameterChainWithNullability(argument TypeParameterSymbol) List[
            (Parameter TypeParameterSymbol, CrossedNullableLink bool)
        ] {
            let chain = List[(Parameter TypeParameterSymbol, CrossedNullableLink bool)]{(argument, false)}
            let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance){argument}
            for var i = 0; i < chain.Count; i++ {
                let (current, crossedNullable) = chain[i]
                let nextNullable = crossedNullable ||
                    (current.TypeParameterBound != nil && current.HasNullableClassBound)
                if current.TypeParameterBound is {} tpBound && visited.Add(tpBound) {
                    chain.Add((tpBound, nextNullable))
                }
                if current.ClassConstraint is TypeParameterSymbol classTp && visited.Add(classTp) {
                    chain.Add((classTp, crossedNullable || current.HasNullableClassBound))
                }
            }
            return chain
        }

        /// Issue #4067: appends [`candidate`](paramref) to
        /// [`chain`](paramref) when it is present and not already there.
        /// @remarks This deduplication is what makes
        /// (cref:EnumerateForwardedParameterChain) total, so it is the only
        /// termination guarantee the walk has and must not be weakened.
        /// @param chain The chain being built.
        /// @param visited The parameters already in the chain.
        /// @param candidate The parameter to append, if any.
        private func AddForwardedParameter(
            chain List[TypeParameterSymbol],
            visited HashSet[TypeParameterSymbol],
            candidate TypeParameterSymbol?
        ) {
            if candidate == nil || !visited.Add(candidate) {
                return
            }
            chain.Add(candidate)
        }

        /// Issue #4067: whether any type parameter in the chain answers
        /// [`predicate`](paramref).
        /// @param parameters The forwarded-bound chain.
        /// @param predicate The property asked of each parameter's own declaration.
        /// @returns `true` when one answers.
        private func AnyParameter(parameters List[TypeParameterSymbol], predicate(TypeParameterSymbol) -> bool) bool {
            for parameter in parameters {
                if predicate(parameter) {
                    return true
                }
            }
            return false
        }

        /// Issue #4067: whether any type parameter in the chain, OR any concrete
        /// bound those parameters carry, answers [`predicate`](paramref). A
        /// type bound is implied by the class or interface a parameter is bounded
        /// by, which is why the concrete bounds are asked too.
        /// @param argument The original type parameter argument.
        /// @param predicate The relation asked of each candidate.
        /// @returns `true` when one answers.
        private func AnyBound(argument TypeParameterSymbol, predicate(TypeSymbol) -> bool) bool {
            let argProvesNotNull = SatisfiesNotNullConstraint(argument)
            for (parameter, crossedNullable) in EnumerateForwardedParameterChainWithNullability(argument) {
                let candidateParam TypeSymbol = if crossedNullable && !argProvesNotNull {
                    NullableTypeSymbol.Get(parameter)
                } else {
                    parameter
                }
                if predicate(candidateParam) {
                    return true
                }
                if parameter.EffectiveClassConstraint is {} rawClassBound {
                    let classBound TypeSymbol = if crossedNullable && !argProvesNotNull {
                        NullableTypeSymbol.Get(rawClassBound)
                    } else {
                        UnwrapTopLevelBoundForNotNullParameter(rawClassBound, argProvesNotNull)
                    }
                    if predicate(classBound) {
                        return true
                    }
                }
                if parameter.InterfaceConstraint is {} userInterfaceBound {
                    let bound TypeSymbol = if (parameter.HasNullableInterfaceConstraint || crossedNullable) &&
                        !argProvesNotNull {
                        NullableTypeSymbol.Get(userInterfaceBound)
                    } else {
                        userInterfaceBound
                    }
                    if predicate(bound) {
                        return true
                    }
                }
                if parameter.ClrInterfaceConstraint is {} rawClrInterfaceBound {
                    let clrInterfaceBound TypeSymbol = if crossedNullable && !argProvesNotNull {
                        NullableTypeSymbol.Get(rawClrInterfaceBound)
                    } else {
                        UnwrapTopLevelBoundForNotNullParameter(rawClrInterfaceBound, argProvesNotNull)
                    }
                    if predicate(clrInterfaceBound) {
                        return true
                    }
                }
            }
            return false
        }

        /// Issue #4032 (review follow-up), reused by #4037: whether a
        /// byte-identical diagnostic (same id, same span, same message) already
        /// stands in [`diagnostics`](paramref).
        /// @remarks The generic-receiver resolvers are BACKTRACKING PROBES — measured with
        /// a stack dump at the probe's entry, `Handler[string].Describe()` reaches
        /// one twice and `System.Nullable[string].Value` three times, because
        /// `BindAccessorExpression` re-attempts THE SAME qualified walk
        /// through several entry points. A per-call report turned one violation
        /// into three identical errors, and the COUNT was a function of how many
        /// internal paths the binder happened to take. Suppressing an exact
        /// duplicate loses nothing a reader could have distinguished, and the repo
        /// already takes that position
        /// (`DiagnosticBag.SuppressDuplicateDiagnosticsIn`). Callers keep
        /// returning "invalid, stop" even when the print was suppressed.
        /// @param diagnostics The bag to search.
        /// @param id The diagnostic id.
        /// @param message The fully formatted message.
        /// @param location The anchor location.
        /// @returns `true` when the identical diagnostic is present.
        private func AlreadyReportedHere(
            diagnostics DiagnosticBag,
            id string,
            message string,
            location TextLocation
        ) bool {
            for existing in diagnostics {
                if string.Equals(existing.Id, id, StringComparison.Ordinal) &&
                    object.ReferenceEquals(existing.Location.Text, location.Text) &&
                    existing.Location.Span.Start == location.Span.Start &&
                    existing.Location.Span.Length == location.Span.Length &&
                    string.Equals(existing.Message, message, StringComparison.Ordinal) {
                    return true
                }
            }
            return false
        }

        /// Issue #4032: renders the constraint that a closed generic type clause
        /// failed, for the `GS0152` message.
        /// @param typeParameter The CLR generic parameter.
        /// @param failedConstraint The type-bound constraint that failed, or `null` when a
        /// special (`class`/`struct`/`new()`) constraint did.
        /// @returns A short human-readable constraint description.
        private func DescribeClrConstraint(typeParameter Type, failedConstraint Type?) string {
            if failedConstraint != nil {
                let name = failedConstraint.FullName ?? failedConstraint.Name
                let tick = name.IndexOf('`')
                return if tick >= 0 { name.Substring(0, tick) } else { name }
            }
            var attributes GenericParameterAttributes
            try {
                attributes = typeParameter.GenericParameterAttributes
            } catch (Exception) {
                return typeParameter.Name
            }
            let special = attributes & GenericParameterAttributes.SpecialConstraintMask
            var parameterNullability = ReferenceNullabilityKind.Platform
            try {
                parameterNullability = ClrNullability.GetGenericParameterTypeSymbol(typeParameter).ReferenceNullability
            } catch (Exception) {
                /* Keep platform nullability when the nullable metadata cannot be read. */
            }
            if (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                return "struct"
            }
            if (special & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
                return if parameterNullability == ReferenceNullabilityKind.Nullable { "class?" } else { "class" }
            }
            var hasNotNull = false
            try {
                hasNotNull = ClrNullability.HasNotNullConstraint(typeParameter)
            } catch (Exception) {
                /* Omit the notnull annotation when its metadata cannot be read. */
            }
            if hasNotNull {
                return "notnull"
            }
            if (special & GenericParameterAttributes.DefaultConstructorConstraint) != 0 {
                return "new()"
            }
            return typeParameter.Name
        }

        // Issue #4222: internal (not private) so RefStructAsyncLivenessAnalyzer can
        // gate its per-suspension-point liveness analysis on iterator functions too
        // (native ref-alias locals), without duplicating this return-type check.
        internal func IsIteratorReturnType(type TypeSymbol?) bool {
            var type = type
            if type == nil {
                return false
            }
            // ADR-0186 §9: see PlatformTypeSymbol.StripTopLevel.
            type = PlatformTypeSymbol.StripTopLevel(type)
            if type is SequenceTypeSymbol {
                return true
            }
            // Issue #798: `async sequence[T]` (AsyncSequenceTypeSymbol) is the
            // ADR-0041 alias for `IAsyncEnumerable[T]`. For an in-scope generic
            // T it cannot be keyed by the ClrType branch below because
            // `AsyncSequenceTypeSymbol.MakeClrType` returns null when the
            // element type carries no CLR projection. Recognize the symbolic
            // form so `yield` is accepted inside `async func ... sequence[T]`.
            if type is AsyncSequenceTypeSymbol {
                return true
            }
            return MemberLookupHandleQueries.IsIteratorReturnTypeImported(type)
        }

        /// Checks if the return type is IAsyncEnumerable[T] or IAsyncEnumerator[T].
        /// Functions with such return types are implicitly async iterators and allow
        /// both yield and await without requiring the 'async' keyword.
        private func IsAsyncIteratorReturnType(type TypeSymbol) bool {
            var type = type
            // ADR-0186 §9: see PlatformTypeSymbol.StripTopLevel.
            type = PlatformTypeSymbol.StripTopLevel(type)
            // Issue #798: an open-T `async sequence[T]` carries a null ClrType
            // because AsyncSequenceTypeSymbol erases its element type via the
            // CLR projection. Honor the symbolic form so `await` + `yield`
            // inside such a function are accepted without requiring the
            // explicit `async` modifier (per the existing implicit-async
            // contract for IAsyncEnumerable returns).
            if type is AsyncSequenceTypeSymbol {
                return true
            }
            return MemberLookupHandleQueries.IsAsyncIteratorReturnTypeImported(type)
        }

        /// Returns `true` when [`type`](paramref) denotes an
        /// `async sequence` — i.e. `IAsyncEnumerable<T>`. Used
        /// by the `@EnumeratorCancellation` binder check (ADR-0040 /
        /// issue #180): only sequences expose
        /// `GetAsyncEnumerator(CancellationToken)` so threading a token
        /// through a marked parameter is only meaningful here, not on a bare
        /// `IAsyncEnumerator<T>`.
        private func IsAsyncSequenceReturnType(type TypeSymbol) bool {
            // Issue #798: see IsAsyncIteratorReturnType — open-T
            // AsyncSequenceTypeSymbol has a null ClrType so honor it
            // symbolically too.
            if type is AsyncSequenceTypeSymbol {
                return true
            }
            return MemberLookupHandleQueries.IsAsyncSequenceReturnTypeImported(type)
        }

        /// Returns `true` when [`type`](paramref) already denotes a
        /// Task-shaped awaitable (Task, Task[T], ValueTask, or ValueTask[T]).
        /// Used by the `async func(...)` type-clause binder (ADR-0043) to
        /// reject explicit Task wrapping where the modifier already implies it.
        private func IsTaskShapedReturn(type TypeSymbol) bool -> MemberLookupHandleQueries.IsTaskShapedReturnImported(
            type
        )

        // Issue #522: bind `T(args) { Prop1 = v1, Prop2 = v2, … }` object
        // initializer. The construction is lowered to a synthetic local plus a
        // sequence of property assignments:
        //   { var $tmp = T(args); $tmp.Prop1 = v1; $tmp.Prop2 = v2; $tmp }
        // Init-only setters are emitted via the regular setter call path; the
        // emit-side modreq fix (EncodeReturnClr) makes the resulting IL valid.
        // Issue #522: bind a single `Prop = value` initializer against a known
        // receiver local. Mirrors the property/field write logic in
        // BindFieldAssignmentExpression so init-only setters, regular setters,
        // user-defined struct properties, and CLR-base inherited members all
        // route through the same lowering.
        /// ADR-0060: human-readable label for a (cref:RefKind).
        /// @param kind The ref-kind value.
        /// @returns "none", "ref", "out", or "in".
        internal func RefKindToString(kind RefKind) string -> switch kind {
            case RefKind.Ref: "ref"
            case RefKind.Out: "out"
            case RefKind.In: "in"
            case RefKind.RefReadOnly: "ref readonly"
            default: "none"
        }

        /// ADR-0063: render a function's signature in a human-readable form for diagnostics.
        /// @param function The function whose signature should be formatted.
        /// @returns A human-readable signature string (e.g. `F(in int, out string)`).
        internal func FormatOverloadSignature(function FunctionSymbol) string {
            let sb = StringBuilder()
            sb.Append(function.Name)
            sb.Append('(')
            for var i = 0; i < function.Parameters.Length; i++ {
                if i > 0 {
                    sb.Append(", ")
                }
                let p = function.Parameters[i]
                if p.RefKind != RefKind.None {
                    sb.Append(RefKindToString(p.RefKind))
                    sb.Append(' ')
                }
                sb.Append(p.Type?.Name ?? "?")
            }
            sb.Append(')')
            return sb.ToString()
        }

        /// ADR-0065 §2 Rule 3: ensures the body of a `convenience init`
        /// begins with a `init(args)` self-delegation. Reports
        /// `GS0278` when violated. Empty bodies and bodies whose first
        /// statement is anything other than a chaining expression-statement are
        /// rejected.
        private func VerifyConvenienceInitDelegatesFirst(
            ctor ConstructorSymbol,
            boundBody BoundStatement,
            diagnostics DiagnosticBag
        ) {
            if ctor.Declaration == nil {
                return
            }
            let location = ctor.Declaration!!.InitKeyword.Location
            let firstNonNoOp = FindFirstSignificantStatement(boundBody)
            if (
                firstNonNoOp is BoundExpressionStatement exprStmt &&
                    IsConstructorChainingExpression(exprStmt.Expression)
            ) ||
                StartsWithConstructorDelegationSyntax(ctor.Declaration!!.Body) {
                return
            }
            diagnostics.ReportConvenienceInitMustDelegate(location, ctor.DeclaringType?.Name ?? "?")
        }

        private func StartsWithConstructorDelegationSyntax(body BlockStatementSyntax) bool {
            return body.Statements.Length > 0 &&
                body.Statements[0] is ExpressionStatementSyntax{Expression: CallExpressionSyntax call} &&
                call.Identifier.ValueText == "init"
        }

        private func IsConstructorChainingExpression(
            expression BoundExpression
        ) bool -> expression is BoundConstructorChainingExpression ||
            (expression is BoundBlockExpression block && IsConstructorChainingExpression(block.Expression)) ||
            (
                expression is BoundConversionExpression conversion &&
                    IsConstructorChainingExpression(conversion.Expression)
            ) ||
            (expression is BoundSpillSequenceExpression spill && IsConstructorChainingExpression(spill.Value))

        /// ADR-0065 §2: recursively descends into a single-statement block to find
        /// the first effective top-level statement. Used by
        /// (cref:VerifyConvenienceInitDelegatesFirst) to allow trivial
        /// pre-pass wrapping (e.g. statements injected by lowering passes added
        /// at a later date) without giving up on the chaining check.
        private func FindFirstSignificantStatement(statement BoundStatement) BoundStatement? {
            if statement is BoundBlockStatement block {
                for var i = 0; i < block.Statements.Length; i++ {
                    let inner BoundStatement? = FindFirstSignificantStatement(block.Statements[i])
                    if inner != nil {
                        return inner
                    }
                }
                return nil
            }
            return statement
        }

        /// ADR-0060: maps a ref-kind modifier syntax token to a (cref:RefKind) value.
        /// @param modifier The `ref`/`out`/`in` contextual-keyword token (`null` for none).
        /// @returns The corresponding (cref:RefKind) value.
        internal func GetRefKindFromModifier(modifier SyntaxToken?) RefKind {
            if modifier == nil {
                return RefKind.None
            }
            return switch modifier.Text {
                case "ref": RefKind.Ref
                case "out": RefKind.Out
                case "in": RefKind.In
                default: RefKind.None
            }
        }

        /// Infers type arguments from one argument type against its parameter
        /// type, exactly as given. A method call's argument sites first pass the
        /// argument through (cref:RefCapabilities.GetInferenceType), which
        /// is where ADR-0186 §3's #4443 amendment (a by-value `T!` argument
        /// contributes `T`) is decided; the other consumers (generic struct
        /// literals, generic type construction, delegate-target inference) keep
        /// the argument's exact type, as the amendment's method-only scope says.
        /// @param parameterType The parameter type, which may mention type parameters.
        /// @param argumentType The argument's type.
        /// @param substitution The inferred bindings, updated in place.
        internal func InferTypeArguments(
            parameterType TypeSymbol,
            argumentType TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol]
        ) -> InferTypeArgumentsCore(parameterType, argumentType, substitution)

        private func InferTypeArgumentsCore(
            parameterType TypeSymbol,
            argumentType TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol],
            boundKind MemberLookup.SymbolicInferenceBoundKind = MemberLookup.SymbolicInferenceBoundKind.Lower
        ) {
            if parameterType is TypeParameterSymbol tp {
                // Issue #1531: `void` is never a valid type argument, so a type
                // parameter must not be inferred from a void source. This arises
                // when a void-returning delegate/method-group argument is matched
                // against a `(...)->TResult` (type-parameter-return) delegate
                // parameter: binding `TResult := void` would wrongly make that
                // value-returning overload applicable and tie it with the intended
                // `(...)->void` overload (spurious GS0160). Skipping the binding
                // leaves the type parameter un-inferred, so the candidate is
                // rejected and the `(...)->void` overload wins unambiguously.
                // A nested throw-only result supplies no emittable type argument (issue #5273).
                if argumentType == TypeSymbol.Void ||
                    TypeSymbol.ContainsNeverType(argumentType) ||
                    TypeSymbol.ContainsNullLiteralType(argumentType) {
                    return
                }
                MemberLookup.InferSourceTypeArgument(substitution, tp, argumentType, boundKind)
                return
            }
            let importedParameterType ImportedTypeSymbol? = parameterType as ImportedTypeSymbol
            if importedParameterType != nil && importedParameterType.HasTypeParameterArgument {
                InferImportedTypeArguments(importedParameterType, argumentType, substitution, boundKind)
                return
            }
            if parameterType.TryGetStatedNullableUnderlying(out var paramUnderlying) {
                InferTypeArgumentsCore(
                    paramUnderlying,
                    if argumentType.TryGetStatedNullableUnderlying(out var argUnderlying) {
                        argUnderlying
                    } else {
                        argumentType
                    },
                    substitution,
                    boundKind
                )
            } else if parameterType is SliceTypeSymbol ps && argumentType is SliceTypeSymbol asym {
                InferTypeArgumentsCore(
                    ps.ElementType,
                    asym.ElementType,
                    substitution,
                    MemberLookup.SymbolicInferenceBoundKind.Exact
                )
            } else if parameterType is ChannelTypeSymbol pc &&
                ChannelTypeSymbol.TryGetChannelShape(argumentType, out var argumentElement, out _, out _) {
                // ADR-0174 D2/D9: `T` in `chan[T]` — including a directional
                // parameter taking a bidirectional argument, since `chan[int32]`
                // converts to `in chan[int32]` and the element is what is being
                // inferred either way. Without this, `merge(a, b)` cannot infer its
                // element and every generic channel function has to be called with
                // an explicit type argument.
                InferTypeArgumentsCore(
                    pc.ElementType,
                    argumentElement,
                    substitution,
                    MemberLookup.SymbolicInferenceBoundKind.Exact
                )
            } else if parameterType is MapTypeSymbol pm {
                // Issue #6828: `map[K, V]` is `Dictionary<K, V>`, so infer through the
                // same hierarchy projection as a `Dictionary[K, V]` parameter. That
                // covers map, Dictionary and Dictionary-derived arguments.
                InferThroughGenericProjection(
                    typeof(Dictionary[_, _]),
                    ImmutableArray.Create(pm.KeyType, pm.ValueType),
                    argumentType,
                    substitution,
                    boundKind,
                    out _
                )
            } else if parameterType is ArrayTypeSymbol pa && argumentType is ArrayTypeSymbol aa {
                InferTypeArgumentsCore(
                    pa.ElementType,
                    aa.ElementType,
                    substitution,
                    MemberLookup.SymbolicInferenceBoundKind.Exact
                )
                // #611 intentional asymmetry: a fixed-array `[N]T` does NOT unify
                // against a slice parameter `[]T` (or vice versa). In Go, explicit
                // slicing is required to produce a slice from a fixed-length array.
                // The CLR-level inference path (ClrOverloadResolution.UnifyForInference)
                // handles this differently because both map to CLR T[], but at the
                // GSharp semantic level they are distinct types.
            } else if parameterType is RectangularArrayTypeSymbol pr &&
                argumentType is RectangularArrayTypeSymbol ar &&
                pr.Rank == ar.Rank {
                InferTypeArgumentsCore(
                    pr.ElementType,
                    ar.ElementType,
                    substitution,
                    MemberLookup.SymbolicInferenceBoundKind.Exact
                )
            } else if parameterType is TupleTypeSymbol parameterTuple &&
                argumentType is TupleTypeSymbol argumentTuple &&
                parameterTuple.Arity == argumentTuple.Arity {
                for var i = 0; i < parameterTuple.Arity; i++ {
                    InferTypeArgumentsCore(
                        parameterTuple.ElementTypes[i],
                        argumentTuple.ElementTypes[i],
                        substitution,
                        boundKind
                    )
                }
            } else if parameterType is SequenceTypeSymbol pseq {
                // Issue #773 / ADR-0084 §L2: an extension declared as
                // `func (self sequence[T]) ...` must infer T from any
                // call-site receiver whose static type is sequence-compatible —
                // another `sequence[U]`, a `[]U` slice, a fixed `[N]U` array,
                // or any CLR type that implements `IEnumerable<U>`.
                switch argumentType {
                    case aseq is SequenceTypeSymbol {
                        InferTypeArgumentsCore(pseq.ElementType, aseq.ElementType, substitution, boundKind)
                    }
                    case asl is SliceTypeSymbol {
                        InferTypeArgumentsCore(pseq.ElementType, asl.ElementType, substitution, boundKind)
                    }
                    case aarr is ArrayTypeSymbol {
                        InferTypeArgumentsCore(pseq.ElementType, aarr.ElementType, substitution, boundKind)
                    }
                    default {
                        let openIEnumerable = typeof(System.Collections.Generic.IEnumerable[_])
                        if TryFindUniqueGenericProjection(
                            argumentType,
                            openIEnumerable,
                            out var sequenceArguments,
                            out _
                        ) &&
                            sequenceArguments.Length == 1 {
                            InferTypeArgumentsCore(pseq.ElementType, sequenceArguments[0], substitution, boundKind)
                        }
                    }
                }
            } else if parameterType is AsyncSequenceTypeSymbol paseq {
                // Mirror of the synchronous-sequence inference for `async sequence[T]`.
                switch argumentType {
                    case aaseq is AsyncSequenceTypeSymbol {
                        InferTypeArgumentsCore(paseq.ElementType, aaseq.ElementType, substitution, boundKind)
                    }
                    default {
                        let openIAsyncEnumerable = typeof(System.Collections.Generic.IAsyncEnumerable[_])
                        if TryFindUniqueGenericProjection(
                            argumentType,
                            openIAsyncEnumerable,
                            out var asyncSequenceArguments,
                            out _
                        ) &&
                            asyncSequenceArguments.Length == 1 {
                            InferTypeArgumentsCore(
                                paseq.ElementType,
                                asyncSequenceArguments[0],
                                substitution,
                                boundKind
                            )
                        }
                    }
                }
            } else if parameterType is FunctionTypeSymbol pf &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(argumentType, out var af) &&
                pf.ParameterTypes.Length == af.ParameterTypes.Length {
                // Infer type parameters that appear inside a delegate parameter,
                // e.g. `f func(T) U` matched against `func(int32) bool` yields
                // T -> int32, U -> bool.
                for var i = 0; i < pf.ParameterTypes.Length; i++ {
                    InferTypeArgumentsCore(
                        pf.ParameterTypes[i],
                        af.ParameterTypes[i],
                        substitution,
                        MemberLookup.ReverseInferenceBoundKind(boundKind)
                    )
                }
                InferTypeArgumentsCore(pf.ReturnType, af.ReturnType, substitution, boundKind)
            } else if TryGetUserGenericArguments(parameterType, out var userParamDef, out var userParamArgs) &&
                userParamArgs.Any(TypeSymbol.ContainsTypeParameter) {
                // Issue #1932: mirror the ImportedTypeSymbol (`List[T]`) inference
                // below for USER-DEFINED generic types (struct/class `StructSymbol`,
                // `interface InterfaceSymbol`) — e.g. parameter `Pair[T]` matched
                // against argument `Pair[string]`, or parameter `IHolder[T]`
                // matched against an argument whose type implements `IHolder[string]`.
                // Unify positionally against whichever constructed instance (the
                // argument itself, or one of its implemented interfaces) shares the
                // parameter's generic definition.
                if TryFindUserGenericArguments(argumentType, userParamDef, out var userArgArgs) &&
                    userParamArgs.Length == userArgArgs.Length {
                    let parameters = switch userParamDef {
                        case structure is StructSymbol: StructSymbol
                            .CollectEnclosingTypeParameters(structure)
                            .AddRange(structure.DeclaredTypeParameters)
                        case enumSym is EnumSymbol: StructSymbol.CollectEnclosingTypeParameters(enumSym)
                        case iface is InterfaceSymbol: StructSymbol
                            .CollectEnclosingTypeParameters(iface)
                            .AddRange(iface.DeclaredTypeParameters)
                        case del is DelegateTypeSymbol: del.TypeParameters
                        default: ImmutableArray[TypeParameterSymbol].Empty
                    }
                    for var i = 0; i < userParamArgs.Length; i++ {
                        InferTypeArgumentsCore(
                            userParamArgs[i],
                            userArgArgs[i],
                            substitution,
                            MemberLookup.GetNestedInferenceBoundKind(parameters[i].Variance, boundKind)
                        )
                    }
                }
            }
        }

        private func InferImportedTypeArguments(
            parameterType ImportedTypeSymbol,
            argumentType TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol],
            boundKind MemberLookup.SymbolicInferenceBoundKind
        ) {
            // A lambda's CLR delegate can be unavailable across reflection contexts.
            // Infer from its symbolic signature instead of its CLR projection.
            if argumentType is FunctionTypeSymbol &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(parameterType, out var parameterFunction) {
                InferTypeArgumentsCore(parameterFunction, argumentType, substitution, boundKind)
                return
            }
            var foundProjection = false
            if parameterType.OpenDefinition is {} openDefinition &&
                InferThroughGenericProjection(
                    openDefinition,
                    parameterType.TypeArguments,
                    argumentType,
                    substitution,
                    boundKind,
                    out foundProjection
                ) {
                return
            }
            if !foundProjection &&
                (argumentType is SliceTypeSymbol || argumentType is ArrayTypeSymbol) &&
                parameterType.TypeArguments.Length == 1 &&
                IsArrayCompatibleOpenInterface(parameterType.OpenDefinition) {
                let elementType = if argumentType is SliceTypeSymbol slice {
                    slice.ElementType
                } else {
                    (cast[ArrayTypeSymbol](argumentType)).ElementType
                }
                InferTypeArgumentsCore(parameterType.TypeArguments[0], elementType, substitution, boundKind)
            }
        }

        /// Infers a constructed generic parameter's type arguments from the
        /// argument's unique projection onto the parameter's generic definition,
        /// searching the argument's base classes and interfaces.
        /// @param openDefinition The parameter's generic definition.
        /// @param parameterArguments The parameter's type arguments.
        /// @param argumentType The argument's type.
        /// @param substitution The inferred bindings, updated in place.
        /// @param boundKind The bound kind of the parameter position.
        /// @param foundProjection Whether any projection onto the definition was found.
        /// @returns True when the argument projects uniquely onto the definition.
        private func InferThroughGenericProjection(
            openDefinition Type,
            parameterArguments ImmutableArray[TypeSymbol],
            argumentType TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol],
            boundKind MemberLookup.SymbolicInferenceBoundKind,
            out foundProjection bool
        ) bool {
            if !TryFindUniqueGenericProjection(
                argumentType,
                openDefinition,
                out var mappedArguments,
                out foundProjection
            ) {
                return false
            }
            if mappedArguments.Length == parameterArguments.Length {
                for var i = 0; i < parameterArguments.Length; i++ {
                    InferTypeArgumentsCore(
                        parameterArguments[i],
                        mappedArguments[i],
                        substitution,
                        MemberLookup.GetNestedInferenceBoundKind(openDefinition, i, boundKind)
                    )
                }
            }
            return true
        }

        // Issue #3465: imported argument types can expose a generic parameter
        // shape through a non-generic concrete type's base class or interfaces.
        // Example: FieldDefinitionHandleCollection implements
        // IReadOnlyCollection<FieldDefinitionHandle>.
        private func TryFindUniqueClrGenericProjection(
            clrType Type,
            openDefinition Type,
            out projection ImmutableArray[TypeSymbol],
            out foundProjection bool
        ) bool {
            projection = ImmutableArray[TypeSymbol].Empty
            foundProjection = false
            if !openDefinition.IsGenericTypeDefinition {
                return false
            }
            try {
                let pending = Stack[Type]()
                let visited = HashSet[Type]()
                pending.Push(clrType)
                while pending.Count > 0 {
                    let current = pending.Pop()
                    if !visited.Add(current) {
                        continue
                    }
                    if current.IsGenericType && current.GetGenericTypeDefinition().IsSameAs(openDefinition) {
                        let arguments = current
                            .GetGenericArguments()
                            .Select(
                                (argument Type) -> TypeSymbol.FromClrTypeWithoutNullability(
                                    argument,
                                    NullabilityFreeReason.TypeStructure
                                )
                            )
                            .ToImmutableArray()
                        if !foundProjection {
                            projection = arguments
                            foundProjection = true
                        } else if !TypeArgumentVectorsEquivalent(projection, arguments) {
                            projection = ImmutableArray[TypeSymbol].Empty
                            return false
                        }
                    }
                    for iface in current.GetInterfaces() {
                        pending.Push(iface)
                    }
                    if current.BaseType != nil {
                        pending.Push(current.BaseType!!)
                    }
                }
                return foundProjection
            } catch (Exception) {
                // MLC cross-context or other reflection failure — treat as no match.
                projection = ImmutableArray[TypeSymbol].Empty
                foundProjection = false
                return false
            }
        }

        private func TryFindUniqueGenericProjection(
            type TypeSymbol,
            openDefinition Type,
            out projection ImmutableArray[TypeSymbol],
            out foundProjection bool
        ) bool {
            projection = ImmutableArray[TypeSymbol].Empty
            foundProjection = false
            let pending = Stack[TypeSymbol]()
            let visited = HashSet[TypeSymbol]()
            pending.Push(type)
            while pending.Count > 0 {
                let current = pending.Pop()
                if !visited.Add(current) {
                    continue
                }
                var currentProjection = default(ImmutableArray[TypeSymbol])
                var currentFound = false
                var currentAgrees = true
                if current is ImportedTypeSymbol || current.HasNullabilityAnnotation {
                    currentAgrees = MemberLookup.TryMapUniqueConstructedTypeArgumentsThroughHierarchy(
                        current,
                        openDefinition,
                        out currentProjection,
                        out currentFound
                    )
                } else if (current is SliceTypeSymbol or ArrayTypeSymbol) &&
                    IsArrayCompatibleOpenInterface(openDefinition) {
                    let element = if current is SliceTypeSymbol slice {
                        slice.ElementType
                    } else {
                        (cast[ArrayTypeSymbol](current)).ElementType
                    }
                    currentProjection = ImmutableArray.Create(element)
                    currentFound = true
                } else if current is SequenceTypeSymbol seq && openDefinition.IsSameAs(typeof(IEnumerable[_])) {
                    currentProjection = ImmutableArray.Create(seq.ElementType)
                    currentFound = true
                } else if current is AsyncSequenceTypeSymbol aseq &&
                    openDefinition.IsSameAs(typeof(IAsyncEnumerable[_])) {
                    currentProjection = ImmutableArray.Create(aseq.ElementType)
                    currentFound = true
                } else if current is MapTypeSymbol &&
                    MemberLookup.GetProjectionReceiverImportedType(current) is {} mapProjection {
                    currentAgrees = MemberLookup.TryMapUniqueConstructedTypeArgumentsThroughHierarchy(
                        mapProjection,
                        openDefinition,
                        out currentProjection,
                        out currentFound
                    )
                } else if MemberLookupHandleQueries.TryEnumerateMetadataHierarchyArguments(
                    current,
                    openDefinition,
                    out var metadataProjections
                ) {
                    if metadataProjections.Count == 0 {
                        currentFound = false
                        currentAgrees = true
                    } else {
                        currentFound = true
                        currentProjection = metadataProjections[0]
                        currentAgrees = true
                        for var k = 1; k < metadataProjections.Count; k++ {
                            if !TypeArgumentVectorsEquivalent(currentProjection, metadataProjections[k]) {
                                currentAgrees = false
                                currentProjection = ImmutableArray[TypeSymbol].Empty
                                break
                            }
                        }
                    }
                } else if MemberLookupHandleQueries.TryGetLegacyClrType(current, out var clrType) {
                    currentAgrees = TryFindUniqueClrGenericProjection(
                        clrType,
                        openDefinition,
                        out currentProjection,
                        out currentFound
                    )
                }
                if currentFound {
                    if !currentAgrees {
                        projection = ImmutableArray[TypeSymbol].Empty
                        foundProjection = true
                        return false
                    }
                    if !foundProjection {
                        projection = currentProjection
                        foundProjection = true
                    } else if !TypeArgumentVectorsEquivalent(projection, currentProjection) {
                        projection = ImmutableArray[TypeSymbol].Empty
                        return false
                    }
                }
                if current is StructSymbol currentStruct {
                    if currentStruct.BaseClass != nil {
                        pending.Push(currentStruct.BaseClass!!)
                    }
                    if currentStruct.ImportedBaseType != nil {
                        pending.Push(currentStruct.ImportedBaseType!!)
                    }
                    for iface in currentStruct.Interfaces {
                        pending.Push(iface)
                    }
                    for iface in currentStruct.ImplementedClrInterfaces {
                        pending.Push(iface)
                    }
                } else if current is InterfaceSymbol currentInterface {
                    for baseInterface in currentInterface.BaseInterfaces {
                        pending.Push(baseInterface)
                    }
                    for baseInterface in currentInterface.BaseClrInterfaces {
                        pending.Push(baseInterface)
                    }
                }
            }
            return foundProjection
        }

        // Issue #1932: extract the generic definition + constructed type arguments
        // of a USER-DEFINED generic type (`struct`/`class` -> StructSymbol,
        // `interface` -> InterfaceSymbol), so generic-method inference can unify
        // a parameter like `Pair[T]` against an argument like `Pair[string]` the
        // same way it already does for imported CLR generics (`List[T]`).
        internal func TryGetUserGenericArguments(
            type TypeSymbol,
            @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out definition TypeSymbol?,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            switch type {
                case s is StructSymbol when !s.EnclosingTypeArguments.IsDefaultOrEmpty ||
                    !s.TypeArguments.IsDefaultOrEmpty {
                    definition = s.Definition ?? s
                    typeArguments = Conversion.GetEffectiveStructTypeArguments(s)
                    return !typeArguments.IsDefaultOrEmpty
                }
                case e is EnumSymbol when !e.EnclosingTypeArguments.IsDefaultOrEmpty {
                    definition = e.Definition ?? e
                    typeArguments = e.EnclosingTypeArguments
                    return true
                }
                case i is InterfaceSymbol when !i.EnclosingTypeArguments.IsDefaultOrEmpty ||
                    !i.TypeArguments.IsDefaultOrEmpty {
                    definition = i.Definition ?? i
                    typeArguments = Conversion.GetEffectiveInterfaceTypeArguments(i)
                    return !typeArguments.IsDefaultOrEmpty
                }
                case d is DelegateTypeSymbol when !d.TypeArguments.IsDefaultOrEmpty {
                    definition = d.Definition ?? d
                    typeArguments = d.TypeArguments
                    return true
                }
                default {
                    definition = nil
                    typeArguments = ImmutableArray[TypeSymbol].Empty
                    return false
                }
            }
        }

        // Issue #1932 / #3465: find a unique constructed projection of `definition`
        // across the complete substituted source base/interface closure.
        private func TryFindUserGenericArguments(
            type TypeSymbol,
            definition TypeSymbol,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            typeArguments = ImmutableArray[TypeSymbol].Empty
            let pending = Stack[TypeSymbol]()
            let visited = HashSet[TypeSymbol]()
            var foundProjection = false
            pending.Push(type)
            while pending.Count > 0 {
                let current = pending.Pop()
                if !visited.Add(current) {
                    continue
                }
                if TryGetUserGenericArguments(current, out var currentDefinition, out var currentArguments) &&
                    object.ReferenceEquals(currentDefinition, definition) {
                    if !foundProjection {
                        typeArguments = currentArguments
                        foundProjection = true
                    } else if !TypeArgumentVectorsEquivalent(typeArguments, currentArguments) {
                        typeArguments = ImmutableArray[TypeSymbol].Empty
                        return false
                    }
                }
                if current is StructSymbol currentStruct {
                    if currentStruct.BaseClass != nil {
                        pending.Push(currentStruct.BaseClass!!)
                    }
                    for iface in currentStruct.Interfaces {
                        pending.Push(iface)
                    }
                } else if current is InterfaceSymbol currentInterface {
                    for baseInterface in currentInterface.BaseInterfaces {
                        pending.Push(baseInterface)
                    }
                }
            }
            return foundProjection
        }

        private func TypeArgumentVectorsEquivalent(
            left ImmutableArray[TypeSymbol],
            right ImmutableArray[TypeSymbol]
        ) bool {
            if left.Length != right.Length {
                return false
            }
            for var i = 0; i < left.Length; i++ {
                if !DeclarationBinder.TypeSignaturesEquivalent(left[i], right[i]) {
                    return false
                }
            }
            return true
        }

        // #313: surface the CLR generic arguments of an argument type (e.g. the
        // `int32` of a `List<int32>` argument) as GSharp type symbols, so they can
        // be unified positionally against the symbolic arguments of a `List[T]`
        // parameter during type-argument inference.
        internal func GetClrGenericArguments(type TypeSymbol) ImmutableArray[TypeSymbol] {
            if type is ImportedTypeSymbol it && !it.TypeArguments.IsDefaultOrEmpty {
                return it.TypeArguments
            }
            if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
                type
            ) is ConstructedMetadataTypeSymbol constructed &&
                !constructed.TypeArguments.IsDefaultOrEmpty {
                return constructed.TypeArguments
            }
            let clr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(type)
            if clr == nil || !clr.IsGenericType {
                return ImmutableArray[TypeSymbol].Empty
            }
            let args = clr.GetGenericArguments()
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](args.Length)
            for a in args {
                builder.Add(TypeSymbol.FromClrTypeWithoutNullability(a, NullabilityFreeReason.TypeStructure))
            }
            return builder.MoveToImmutable()
        }

        // Issue #2416: the fixed, closed set of single-type-parameter generic
        // interfaces that the CLR guarantees every single-dimensional array
        // (`T[]`) implements, regardless of whether `T` has been emitted yet.
        // Used to symbolically unify a slice/array argument against an
        // `IEnumerable[T]`-shaped (or equivalent) generic parameter when the
        // array's element type has no `ClrType` (still source-only), so
        // reflection-based generic-projection lookup
        // isn't available.
        private func IsArrayCompatibleOpenInterface(openDefinition Type?) bool {
            if openDefinition == nil || !openDefinition.IsGenericTypeDefinition {
                return false
            }
            return openDefinition.IsSameAs(typeof(System.Collections.Generic.IEnumerable[_])) ||
                openDefinition.IsSameAs(typeof(System.Collections.Generic.ICollection[_])) ||
                openDefinition.IsSameAs(typeof(System.Collections.Generic.IList[_])) ||
                openDefinition.IsSameAs(typeof(System.Collections.Generic.IReadOnlyCollection[_])) ||
                openDefinition.IsSameAs(typeof(System.Collections.Generic.IReadOnlyList[_]))
        }

        /// Substitutes type parameters in [`type`](paramref) using
        /// [`substitution`](paramref). Equivalent to calling the
        /// (cref:SubstituteType(TypeSymbol, Dictionary{TypeParameterSymbol, TypeSymbol}, Func{Type, Type}))
        /// overload with a `null` CLR-type mapper (safe for
        /// single-reflection-context callers, i.e. every compile that does not
        /// pass an explicit `/r:` reference set to `gsc`).
        /// @param type The type to substitute.
        /// @param substitution The type-parameter to type-argument map.
        /// @returns The substituted type.
        internal func SubstituteType(
            type TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol]
        ) TypeSymbol -> SubstituteType(type, substitution, nil)

        /// Issue #1926: [`mapClrType`](paramref) projects a substituted type
        /// argument's (cref:TypeSymbol.ClrType) into the SAME reflection
        /// context as the constructed generic's `OpenDefinition` before
        /// calling (cref:Type.MakeGenericType(Type[])). Well-known
        /// primitive (cref:TypeSymbol)s (e.g. (cref:TypeSymbol.Int32))
        /// always carry the host process's live `typeof(int)`, but a
        /// `gsc` compile that supplies an explicit `/r:` reference set
        /// resolves imported generics (e.g. `IReadOnlyList[T]`) through an
        /// isolated (cref:System.Reflection.MetadataLoadContext).
        /// `MakeGenericType` throws when its generic-definition and
        /// type-argument (cref:Type)s come from different reflection
        /// contexts, so closing a generic extension's receiver clause (or any
        /// other generic member) over a primitive silently fell back to the
        /// erased `object`-argument form — which then fails an interface
        /// conversion check that would otherwise succeed (GS0155: `List[T]`
        /// not convertible to a receiver-clause's `IReadOnlyList[T]`). Passing
        /// `null` (the default, single-context callers) skips the projection
        /// and keeps prior behaviour identical.
        /// @param type The type to substitute.
        /// @param substitution The type-parameter to type-argument map.
        /// @param mapClrType Projects a host CLR (cref:Type) into the reflection context that
        /// the type being substituted was resolved from (typically
        /// (cref:Symbols.ReferenceResolver.MapClrTypeToReferences)), or
        /// `null` to skip the projection.
        /// @returns The substituted type.
        internal func SubstituteType(
            type TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol],
            mapClrType((Type) -> Type)?
        ) TypeSymbol -> SubstituteTypeCore(type, substitution, mapClrType, releasedRanking: false)

        // The released backing representation is comparison-only.
        internal func SubstituteTypeForReleasedRanking(
            type TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol]
        ) TypeSymbol -> SubstituteTypeCore(type, substitution, nil, releasedRanking: true)

        private func SubstituteTypeCore(
            type TypeSymbol,
            substitution Dictionary[TypeParameterSymbol, TypeSymbol],
            mapClrType((Type) -> Type)?,
            releasedRanking bool
        ) TypeSymbol {
            if type is TypeParameterSymbol tp {
                return if substitution.TryGetValue(tp, out var concrete) { concrete } else { type }
            }
            let SubstituteNested = (nested TypeSymbol) -> SubstituteTypeCore(
                nested,
                substitution,
                mapClrType,
                releasedRanking
            )
            if TypeSymbol.TrySubstituteCompositeType(type, SubstituteNested, out var composite) {
                return composite
            }
            // Issue #1250: a member-signature type that is itself a constructed
            // generic G# user class (e.g. `Holder[T]` on `Box[T]`) must have its
            // own type arguments substituted with the receiver's type-argument map
            // so `Holder[T]` surfaces as `Holder[int32]` on `Box[int32]`. Without
            // this branch the constructed type's arguments stay parametric and the
            // bound member binds with `T` still open, failing argument/return/
            // assignment conversions (GS0155 "Cannot convert 'Holder' to 'Holder'").
            // Recurses so nested generics (`Holder[Holder[T]]`,
            // `Dictionary[K, List[V]]`) are substituted too.
            if type is StructSymbol ss &&
                ss.Definition != nil &&
                !object.ReferenceEquals(ss.Definition, ss) &&
                !ss.TypeArguments.IsDefaultOrEmpty {
                return StructSymbol.SubstituteConstructionArguments(ss, SubstituteNested, mapClrType)
            }
            // Issue #1521: a member-signature type that is a reference to a type
            // nested inside the generic being constructed (e.g. the return type
            // `Tag` of `Box[T].MakeTag()`, or a field/local typed `Tag`) must thread
            // the receiver's type-argument map through the enclosing construction so
            // it surfaces as `Box[int32].Tag`. `Tag` declares no own type arguments,
            // so the emitter parents its use-site references/slots at
            // `Box`1+Tag`1<int32>` rather than the open `Box`1+Tag`1<!0>`.
            let substituteEnclosingType = SubstituteNested
            if type is StructSymbol nestedRef && nestedRef.TypeArguments.IsDefaultOrEmpty {
                let newEnclosing = StructSymbol.SubstituteEnclosingArguments(nestedRef, substituteEnclosingType)
                if !newEnclosing.IsDefault {
                    return StructSymbol.ConstructNested(nestedRef.Definition ?? nestedRef, newEnclosing, mapClrType)!!
                }
            }
            if type is EnumSymbol nestedEnum {
                let newEnclosing = EnumSymbol.SubstituteEnclosingArguments(nestedEnum, substituteEnclosingType)
                if !newEnclosing.IsDefault {
                    return EnumSymbol.ConstructNested(nestedEnum.Definition ?? nestedEnum, newEnclosing)!!
                }
            }
            // Issue #1250: same recursion for a constructed generic user interface
            // type appearing in a member signature (`IBox[T]` → `IBox[int32]`).
            if type is InterfaceSymbol ifaceType &&
                ifaceType.Definition != nil &&
                !object.ReferenceEquals(ifaceType.Definition, ifaceType) &&
                !ifaceType.TypeArguments.IsDefaultOrEmpty {
                return InterfaceSymbol.SubstituteConstructionArguments(ifaceType, substituteEnclosingType, mapClrType)
            }
            if type is InterfaceSymbol nestedInterfaceRef && nestedInterfaceRef.TypeArguments.IsDefaultOrEmpty {
                let newEnclosing = InterfaceSymbol.SubstituteEnclosingArguments(
                    nestedInterfaceRef,
                    substituteEnclosingType
                )
                if !newEnclosing.IsDefault {
                    return InterfaceSymbol.ConstructNested(
                        nestedInterfaceRef.Definition ?? nestedInterfaceRef,
                        newEnclosing,
                        mapClrType
                    )!!
                }
            }
            // Issue #2340 follow-up (sibling to the #1503 branch already present
            // in StructSymbol.SubstituteTypeForConstruction): a constructed
            // generic named delegate appearing as a call's parameter or return
            // type (e.g. `func MakeGetter[T](item T) Getter[T]`) must have its own
            // type arguments substituted through the call's method-type-argument
            // map so the bound call surfaces `Getter[int32]` rather than the
            // still-open `Getter[T]`. Without this branch the binder's computed
            // call-expression type stayed open over the callee's own type
            // parameter even though the emitter correctly built a MethodSpec/
            // MemberRef closed over the concrete argument — the mismatch between
            // the (wrong, open) declared type of the receiving local/field and
            // the (correct, closed) value actually produced by the `call`
            // instruction failed ilverify with `StackUnexpected`.
            if type is DelegateTypeSymbol del &&
                del.Definition != nil &&
                !object.ReferenceEquals(del.Definition, del) &&
                !del.TypeArguments.IsDefaultOrEmpty {
                let newDelegateArgs = ImmutableArray.CreateBuilder[TypeSymbol](del.TypeArguments.Length)
                var delegateChanged = false
                for arg in del.TypeArguments {
                    let substituted = SubstituteNested(arg)
                    delegateChanged |= !object.ReferenceEquals(substituted, arg)
                    newDelegateArgs.Add(substituted)
                }
                return if delegateChanged {
                    cast[TypeSymbol](DelegateTypeSymbol.Construct(del.Definition, newDelegateArgs.MoveToImmutable())!!)
                } else {
                    type
                }
            }
            if type is ConstructedMetadataTypeSymbol constructedMeta &&
                !constructedMeta.TypeArguments.IsDefaultOrEmpty {
                let substitutedMetaArgs = ImmutableArray.CreateBuilder[TypeSymbol](constructedMeta.TypeArguments.Length)
                var metaChanged = false
                for arg in constructedMeta.TypeArguments {
                    let sub = SubstituteNested(arg)
                    metaChanged |= !object.ReferenceEquals(sub, arg)
                    substitutedMetaArgs.Add(sub)
                }
                if metaChanged {
                    let set = constructedMeta.OwnerImageSet ?? constructedMeta.Definition.Module.Set
                    let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(set, constructedMeta)
                    if MetadataTypeSubstitution.TryConstruct(
                        set,
                        constructedMeta.Definition,
                        substitutedMetaArgs.MoveToImmutable(),
                        out var rebuiltMeta,
                        ctx
                    ) &&
                        rebuiltMeta != nil {
                        return rebuiltMeta
                    }
                }
                return type
            }
            if type is MetadataArrayTypeSymbol metaArr {
                let subElem = SubstituteNested(metaArr.ElementType)
                if !object.ReferenceEquals(subElem, metaArr.ElementType) {
                    let set = metaArr.OwnerImageSet
                    if set != nil && set.IsConsumerIndependent(subElem) {
                        return if metaArr.IsVector { set.GetArray(subElem) } else { set.GetNonVectorArray(subElem) }
                    }
                    return MetadataArrayTypeSymbol(
                        subElem,
                        metaArr.IsVector,
                        ownerImageSet: nil,
                        isCompilationOwned: true
                    )
                }
                return type
            }
            if type is ImportedTypeSymbol it && it.HasTypeParameterArgument {
                // #313: substitute a generic type parameterized by an in-scope type
                // parameter (e.g. `List[T]` with {T: int32} → `List<int32>`). When
                // every argument becomes concrete, reconstruct the real closed CLR
                // type so downstream member/index/conversion resolution sees the
                // substituted form; otherwise keep an erased constructed symbol.
                let newArgs = ImmutableArray.CreateBuilder[TypeSymbol](it.TypeArguments.Length)
                var changed = false
                var anyFree = false
                for arg in it.TypeArguments {
                    let substituted = SubstituteNested(arg)
                    if !object.ReferenceEquals(substituted, arg) {
                        changed = true
                    }
                    if TypeSymbol.ContainsTypeParameter(substituted) {
                        anyFree = true
                    }
                    newArgs.Add(substituted)
                }
                if !changed {
                    return type
                }
                let substitutedArgs = newArgs.MoveToImmutable()
                // Issue #6801: primitive TypeSymbols carry the host runtime's
                // CLR type, but with explicit references `it.OpenDefinition`
                // comes from a MetadataLoadContext. Without a caller-supplied
                // projection, MakeGenericType rejected the mix and the nested
                // closure fell back to an `object`-erased CLR type, so
                // `List[List[T]]` over `T = int32` became `List[List[object]]`.
                let projectClr((Type) -> Type)? = mapClrType ??
                    (if releasedRanking { nil } else { DefaultClrProjection(it.OpenDefinition) })
                if !anyFree && it.OpenDefinition != nil {
                    let clrArgs = [substitutedArgs.Length]Type
                    var allClr = true
                    for var i = 0; i < substitutedArgs.Length; i++ {
                        if TypeSymbol.RequiresSymbolicProjection(substitutedArgs[i]) ||
                            TypeSymbol.ContainsSourceArrayShape(substitutedArgs[i]) {
                            allClr = false
                            break
                        }
                        // A concrete nullable value type carries the bare
                        // underlying CLR type on TypeSymbol.ClrType. Use its
                        // effective Nullable<T> shape when closing an imported
                        // generic. Preserve the erasure of `T?` for an originally
                        // unconstrained type parameter, however: unlike a
                        // struct-constrained `T?`, that annotation is represented
                        // by T itself even when this call later substitutes a
                        // value type (issue #1471).
                        let originalArg = it.TypeArguments[i]
                        let originalNullableTp = if originalArg.TryGetStatedNullableUnderlying(
                            out var originalArgUnderlying
                        ) &&
                            originalArgUnderlying is TypeParameterSymbol tp {
                            tp
                        } else {
                            default(TypeParameterSymbol?)
                        }
                        let preserveErasedNullableTypeParameter = originalNullableTp != nil &&
                            !originalNullableTp.HasValueTypeConstraint
                        let clr Type? = if preserveErasedNullableTypeParameter {
                            (
                                if originalNullableTp != nil &&
                                    substitution.TryGetValue(originalNullableTp, out var actualType) &&
                                    actualType.IsStatedNullable {
                                    NullableLifting.GetEffectiveClrType(substitutedArgs[i])
                                } else {
                                    MemberLookupHandleQueries.GetReflectionTypeOrNull(substitutedArgs[i])
                                }
                            )
                        } else {
                            NullableLifting.GetEffectiveClrType(substitutedArgs[i])
                        }
                        if clr == nil {
                            allClr = false
                            break
                        }
                        clrArgs[i] = if projectClr != nil { projectClr(clr) } else { clr }
                    }
                    if allClr &&
                        !(
                            releasedRanking &&
                                ClrTypeUtilities.MakeGenericTypeIsRejectedAcrossContexts(it.OpenDefinition, clrArgs)
                        ) {
                        try {
                            let closed = it.OpenDefinition!!.MakeGenericType(clrArgs)
                            // CLR reconstruction also loses unnamed tuple identity in reference slots (#6039).
                            if it
                                .OpenDefinition!!
                                .FullName
                                ?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true ||
                                substitutedArgs.Any(
                                    (a TypeSymbol) -> TypeSymbol.ContainsTupleType(a) ||
                                        TypeSymbol.ContainsSourceArrayShape(a)
                                ) {
                                return ImportedTypeSymbol.GetConstructed(closed, it.OpenDefinition, substitutedArgs)
                            }
                            return TypeSymbol.FromClrTypeWithoutNullability(
                                closed,
                                NullabilityFreeReason.CompilerProduced
                            )
                        } catch (ArgumentException) {
                            // MakeGenericType can legitimately throw ArgumentException for CLR
                            // generic constraint reasons (e.g. unmanaged/ref-struct constraints),
                            // not only cross-reflection-context mismatches, so this is NOT always
                            // a bug. Log for diagnosability and fall through to the erased
                            // constructed form so both debug and release builds degrade gracefully
                            // rather than crash.
                            let assertMessage = "Binder.SubstituteType: MakeGenericType failed for '${it.OpenDefinition}' with args [${FormatClrTypes(clrArgs)}] even after mapClrType projection."
                            Debug.WriteLine(assertMessage)
                            // Issue #6801: a load-context mismatch is not a constraint
                            // violation. The erased form below would silently stand
                            // `object` in for these concrete arguments, so fail closed.
                            if ClrTypeUtilities.MakeGenericTypeIsRejectedAcrossContexts(it.OpenDefinition, clrArgs) {
                                throw UnprojectableArgument(assertMessage, clrArgs)
                            }
                        }
                    }
                }
                if it.OpenDefinition != nil {
                    let erasedArgs = [substitutedArgs.Length]Type
                    var allErased = true
                    for var i = 0; i < substitutedArgs.Length; i++ {
                        if !MemberLookup.TryProjectErasedClrType(substitutedArgs[i], out var erased) || erased == nil {
                            allErased = false
                            break
                        }
                        erasedArgs[i] = if projectClr != nil { projectClr(erased) } else { erased }
                    }
                    if allErased &&
                        !(
                            releasedRanking &&
                                ClrTypeUtilities.MakeGenericTypeIsRejectedAcrossContexts(it.OpenDefinition, erasedArgs)
                        ) {
                        try {
                            let erasedClosed = it.OpenDefinition!!.MakeGenericType(erasedArgs)
                            return ImportedTypeSymbol.GetConstructed(erasedClosed, it.OpenDefinition, substitutedArgs)
                        } catch (ArgumentException) {
                            let assertMessage = "Binder.SubstituteType: erased MakeGenericType failed for '${it.OpenDefinition}' with args [${FormatClrTypes(erasedArgs)}] even after mapClrType projection."
                            Debug.WriteLine(assertMessage)
                        }
                    }
                }
                return ImportedTypeSymbol.GetConstructed(
                    Invariant.Required(
                        MemberLookupHandleQueries.GetReflectionTypeOrNull(it),
                        "a constructed imported type has a CLR representation",
                        expression: "it"
                    ),
                    it.OpenDefinition,
                    substitutedArgs
                )
            }
            return type
        }

        // Issue #6801: project through the reference set that loaded the open
        // definition (the #1926 projector), so host types outside CoreLib
        // (`map`'s `Dictionary<,>`, `chan`'s `Channel<T>`) and constructed
        // generics land in its context too. A type the set cannot name stays a
        // host type; SubstituteType then fails closed on the context mismatch.
        private func DefaultClrProjection(openDefinition Type?)((Type) -> Type)? {
            if openDefinition == nil || !ClrTypeUtilities.IsMetadataLoadContextMember(openDefinition) {
                return nil
            }
            let project = MapTypeSymbol.GetReferenceProjector(openDefinition.Assembly)
            let contextObject = TupleTypeSymbol.FindLoadContextObject(openDefinition)
            if project == nil && contextObject == nil {
                return nil
            }
            return (clr Type) -> project?(clr) ?? ClrTypeUtilities.RemapHostCoreTypeToContext(clr, contextObject) ?? clr
        }

        // Tagged like ReferenceResolver's own projection failure, so overload
        // resolution reports the missing reference instead of an internal error.
        private func UnprojectableArgument(message string, clrArgs []Type) InvalidOperationException {
            let ex = InvalidOperationException(message)
            for arg in clrArgs {
                if arg.IsRuntimeProvidedType() {
                    ex.Data[ReferenceResolver.UnprojectableTypeNameKey] = arg.FullName ?? arg.Name
                    ex.Data[ReferenceResolver.UnprojectableAssemblyNameKey] = arg.Assembly.GetName().FullName
                    break
                }
            }
            return ex
        }

        private func FormatClrTypes(types []Type) string {
            let text = [types.Length]string
            for var i = 0; i < types.Length; i++ {
                text[i] = types[i].ToString()
            }
            return string.Join(", ", text)
        }

        // Phase 4.2 / ADR-0020: returns true if `typeArgument` satisfies the constraint of a
        // type parameter. Both the enum constraint and the optional sealed-interface bound
        // must hold.
        //
        // Issue #4043: `substitution` carries the WHOLE type-argument vector, which
        // a DEPENDENT bound (`[TBase, TDerived TBase]`) needs and a per-position
        // check cannot supply — the question "does TDerived's argument satisfy
        // TBase's bound" is only answerable once TBase's own argument is known.
        // Every other constraint kind ignores it. It is optional and defaults to
        // `null`: a caller that has no vector (or a vector missing the bound
        // parameter) gets the pre-#4043 answer, which ACCEPTS. That direction is
        // deliberate — an indeterminate dependent bound must never manufacture a
        // GS0152 on a program that is legal.
        internal func SatisfiesConstraint(
            typeArgument TypeSymbol,
            tp TypeParameterSymbol,
            substitution IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            var typeArgument = typeArgument
            // ADR-0186: a constraint is a statement about the argument's TYPE, and
            // `T!` is `T` for every such question — whether a value of it may be
            // nil says nothing about what it derives from or implements. A
            // platform argument is routine inside an ADR-0186 §9 oblivious scope
            // (`F[Derived]()` there, or inference from a `Derived!` argument).
            typeArgument = PlatformTypeSymbol.StripTopLevel(typeArgument)
            // Issue #4043: the dependent bound, checked against the sibling's
            // resolved argument.
            if tp.TypeParameterBound is {} dependentBound &&
                substitution != nil &&
                substitution.TryGetValue(dependentBound, out var boundArgument) &&
                boundArgument != nil &&
                !object.ReferenceEquals(boundArgument, dependentBound) &&
                !SatisfiesDependentBound(typeArgument, boundArgument, tp) {
                return false
            }
            if tp.InterfaceConstraint != nil {
                // Issue #1052 / #4744: substitute self-referential and sibling
                // type arguments into the source-interface constraint before
                // checking implementation.
                let expectedIface = SubstituteConstraintType(
                    tp.InterfaceConstraint!!,
                    tp,
                    typeArgument,
                    substitution
                ) as InterfaceSymbol ??
                    tp.InterfaceConstraint!!
                if !ImplementsInterface(typeArgument, expectedIface, tp.HasNullableInterfaceConstraint) {
                    return false
                }
            }
            // Issue #943 / #4124 / #4744: substitute self-referential and sibling
            // type arguments into the CLR interface constraint before checking
            // implementation.
            if tp.ClrInterfaceConstraint != nil {
                let expectedClrIface = SubstituteConstraintType(
                    tp.ClrInterfaceConstraint!!,
                    tp,
                    typeArgument,
                    substitution
                )
                if !SatisfiesClrInterfaceConstraint(typeArgument, expectedClrIface, tp) {
                    return false
                }
            }
            // Issue #1056 / #4744: substitute self-referential and sibling type
            // arguments into the base-class constraint before checking derivation.
            if tp.EffectiveClassConstraint != nil {
                let expectedClass = SubstituteConstraintType(
                    tp.EffectiveClassConstraint!!,
                    tp,
                    typeArgument,
                    substitution
                )
                if !SatisfiesClassConstraint(typeArgument, expectedClass) {
                    return false
                }
            }
            if tp.Constraint == TypeParameterConstraint.Comparable && !IsComparable(typeArgument) {
                return false
            }
            // ADR-0097 / issue #775 / issue #4996: enforce the `class` / `class?` /
            // `notnull` / `struct` / `new()` flag-style constraints.
            if tp.HasReferenceTypeConstraint {
                let candidate = if tp.HasNullableReferenceTypeConstraint &&
                    typeArgument.TryGetReferenceNullableUnderlying(out var refNullableArg) {
                    refNullableArg
                } else {
                    typeArgument
                }
                if !IsReferenceTypeForConstraint(candidate) {
                    return false
                }
                if !tp.HasNullableReferenceTypeConstraint &&
                    typeArgument is TypeParameterSymbol argTp &&
                    !SatisfiesNotNullConstraint(argTp) {
                    return false
                }
            }
            if tp.HasNotNullConstraint && !SatisfiesNotNullConstraint(typeArgument) {
                return false
            }
            if tp.HasValueTypeConstraint && !IsNonNullableValueTypeForConstraint(typeArgument) {
                return false
            }
            // Issue #1336: enforce the `unmanaged` constraint — the type argument
            // must be an unmanaged type (a non-nullable value type whose fields are
            // recursively unmanaged).
            if tp.HasUnmanagedConstraint && !IsUnmanagedTypeForConstraint(typeArgument) {
                return false
            }
            if tp.HasDefaultConstructorConstraint && !HasDefaultConstructorForConstraint(typeArgument) {
                return false
            }
            return true
        }

        /// Issue #4043: returns `true` when the argument supplied for
        /// a DEPENDENTLY bounded type parameter satisfies the bound, given the
        /// argument the bounding parameter itself received. C#'s rule for
        /// `where TDerived : TBase` is that an implicit reference conversion
        /// (or boxing to `object`) must exist from the one to the other, so
        /// this composes the relations the binder already owns: identity, the
        /// universal `object` bound, interface implementation, base-class
        /// derivation, and propagation through a type parameter's own bound.
        /// @remarks Deliberately built from (cref:SatisfiesClassConstraint) /
        /// (cref:ImplementsInterface) / (cref:SatisfiesClrInterfaceConstraint)
        /// rather than from `Conversion.Classify(...).Exists`: the conversion
        /// classifier admits user-defined and boxing conversions that a CLR
        /// `GenericParamConstraint` does not, so a "yes" from it would let
        /// through instantiations the runtime refuses.
        ///
        /// <b>Indeterminate answers accept.</b> When either side still
        /// mentions an unsubstituted type parameter, the relation has no closed
        /// answer here and the pre-#4043 behaviour (accept) is kept — the CLR only
        /// loads the instantiation once it is closed, and a wrong "no" would be a
        /// GS0152 on a legal program.
        /// @param typeArgument The argument supplied for the bounded parameter.
        /// @param boundArgument The argument supplied for the bounding parameter.
        /// @param tp The bounded type parameter, used only to recognise a
        /// SELF-REFERENTIAL generic interface bound. Issue #4063: the IMPORTED
        /// spelling of this bound reaches the relation from a reflective
        /// `Type` vector and has no such symbol, so it passes
        /// `null` — and declines to ask at all unless both sides
        /// are closed, which is precisely when self-substitution cannot matter.
        /// @returns `true` when the bound holds or cannot be disproved.
        internal func SatisfiesDependentBound(
            typeArgument TypeSymbol?,
            boundArgument TypeSymbol?,
            tp TypeParameterSymbol?
        ) bool {
            var typeArgument = typeArgument
            if typeArgument == nil || boundArgument == nil {
                return true
            }
            if (
                ((tp == nil || !tp.HasNullableClassBound) && SatisfiesNotNullConstraint(boundArgument)) ||
                    (tp != nil && SatisfiesNotNullConstraint(tp))
            ) &&
                !SatisfiesNotNullConstraint(typeArgument) {
                return false
            }
            if tp != nil &&
                tp.HasNullableClassBound &&
                typeArgument.TryGetReferenceNullableUnderlying(out var refNullableArg) {
                typeArgument = refNullableArg
            }
            if typeArgument == nil {
                return true
            }
            if object.ReferenceEquals(typeArgument, boundArgument) ||
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(typeArgument, boundArgument) {
                return true
            }
            // `where TDerived : TBase` with TBase substituted by `object` is the
            // universal bound — every type argument, value types included, converts.
            if MetadataTypeSymbolQueries.IsObjectType(boundArgument) {
                return true
            }
            // Propagation: the supplied argument is itself a dependently bounded
            // type parameter whose chain reaches the bound. The chain is acyclic —
            // `ReportCircularConstraints` rejects cycles at declaration — but the
            // walk is bounded anyway so a malformed symbol cannot hang the binder.
            if typeArgument is TypeParameterSymbol argumentParameter {
                var current = argumentParameter
                for var steps = 0; steps < 64 && current.TypeParameterBound is {} next; steps++ {
                    if object.ReferenceEquals(next, boundArgument) {
                        return true
                    }
                    current = next
                }
            }
            if boundArgument is InterfaceSymbol userInterface {
                return ImplementsInterface(typeArgument, userInterface) ||
                    TypeSymbol.ContainsTypeParameter(typeArgument)
            }
            if MetadataTypeSymbolQueries.IsImportedInterface(boundArgument) {
                // Review finding (#4068): a SAME-COMPILATION class or struct that
                // implements the bound interface directly has no CLR type of its
                // own, so the reflective walk returned false without ever reading
                // the symbol's declared interfaces — rejecting
                // `Take[IDisposable, D]` for `class D : IDisposable`, which is a
                // GS0152 on a legal program. Issue #4124 moved that symbolic
                // fallback INTO `SatisfiesClrInterfaceConstraint`, so this arm no
                // longer carries its own copy.
                if SatisfiesClrInterfaceConstraint(typeArgument, boundArgument, tp) {
                    return true
                }
                return TypeSymbol.ContainsTypeParameter(typeArgument)
            }
            if SatisfiesClassConstraint(typeArgument, boundArgument) {
                return true
            }
            // Indeterminate: an open instantiation has no closed answer to give.
            return TypeSymbol.ContainsTypeParameter(typeArgument) || TypeSymbol.ContainsTypeParameter(boundArgument)
        }

        /// Review finding (#4068): returns `true` when a
        /// SAME-COMPILATION symbol implements the imported interface a dependent
        /// bound names. Such a symbol has no CLR type while binding, so the
        /// reflective path cannot see its interface list at all.
        /// @remarks A GENERIC bound is compared on the SYMBOLIC arguments, through the same
        /// walk `ClrOverloadResolution` uses for the imported-definition side
        /// of this repair — so `class Impl : IDep[Bee]` does NOT satisfy a
        /// bound of `IDep[A]`, even though both project to the identical
        /// erased `IDep<object>`. A NON-generic bound has no arguments
        /// to disagree about and is answered by the declared-interface walk.
        /// @param typeArgument The same-compilation type argument.
        /// @param boundArgument The bound, as a symbol.
        /// @param boundInterfaceClr The bound's CLR interface type.
        /// @param tp Issue #4124: the constrained parameter, for a
        /// SELF-REFERENTIAL bound. `[T IComparable[T]]` carries the
        /// constrained parameter as its own argument, so the expected vector is
        /// `[T]` and a `class Cmp : IComparable[Cmp]` would never match
        /// it symbolically. The reflective half already substitutes the argument
        /// for `tp` (`GenericConstraintArgumentsMatch`); this does the
        /// same so the two halves answer the same question. `null`
        /// from a caller that has no such symbol.
        /// @returns `true` when the symbol implements the bound.
        private func SourceSymbolImplementsImportedInterface(
            typeArgument TypeSymbol,
            boundArgument TypeSymbol,
            boundInterfaceClr Type,
            tp TypeParameterSymbol?
        ) bool {
            var openDefinition Type
            try {
                openDefinition = if boundInterfaceClr.IsGenericType {
                    boundInterfaceClr.GetGenericTypeDefinition()
                } else {
                    boundInterfaceClr
                }
            } catch (Exception) {
                return false
            }
            let expected = GetClrSlotAlignedArguments(boundArgument)
            // Issue #6388: same-compilation 1D SZ arrays (`[]T` / `[N]T` with null ClrType) implement
            // the standard array element interfaces (`IEnumerable<T>`, `IList<T>`, etc.) and non-generic
            // array interfaces (`IEnumerable`, `IList`, `ICollection`, `ICloneable`, ...).
            if typeArgument is SliceTypeSymbol or ArrayTypeSymbol {
                if boundInterfaceClr.IsGenericType &&
                    Conversion.IsArrayElementInterface(openDefinition) &&
                    expected.Length == 1 &&
                    ConversionMetadataHelpers.GetElementPositions(typeArgument) is {Length: 1} elemPositions {
                    let openParams = openDefinition.GetGenericArguments()
                    let variance = if openParams.Length == 1 {
                        openParams[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                    } else {
                        GenericParameterAttributes.None
                    }
                    if SameConstraintType(elemPositions[0], expected[0]) {
                        return true
                    }
                    if variance == GenericParameterAttributes.Covariant {
                        return Conversion.IsVarianceArgumentCompatible(
                            elemPositions[0],
                            expected[0],
                            allowPlatformNilCheck: false
                        )
                    }
                    return false
                }
                if !boundInterfaceClr.IsGenericType &&
                    ClrTypeUtilities.IsAssignableByName(boundInterfaceClr, typeof([]object)) {
                    return true
                }
            }
            for implemented in EnumerateDeclaredClrInterfaces(typeArgument) {
                // A NON-generic bound has no arguments to disagree about, so
                // reaching the interface at all is the whole answer — and reaching
                // it includes reaching it through a derived one (`IList` gives
                // `IEnumerable`). This is the `class D : IDisposable` case.
                if expected.IsDefaultOrEmpty {
                    if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                        implemented,
                        allowSymbolicErasure: true
                    ) is {} implementedClr &&
                        ClrTypeUtilities.IsAssignableByName(boundInterfaceClr, implementedClr) {
                        return true
                    }
                    continue
                }
                if TryFindMatchingClrRelationship(
                    implemented,
                    openDefinition,
                    requireBaseOnly: false,
                    expected,
                    tp,
                    typeArgument
                ) {
                    return true
                }
            }
            return false
        }

        /// Review finding (#4068): the imported CLR interfaces a same-compilation
        /// symbol declares — directly, through its base chain, and through the
        /// G#-declared interfaces it implements. Each is a CLOSED symbolic
        /// construction, so its type arguments still tell two same-compilation
        /// classes apart after the CLR projection has collapsed both to
        /// `object`.
        /// @param symbol The same-compilation symbol.
        /// @returns The CLR interface symbols it declares.
        private func EnumerateDeclaredClrInterfaces(symbol TypeSymbol) sequence[TypeSymbol] {
            if symbol is StructSymbol aggregate {
                for current in aggregate.GetHierarchy() {
                    for implemented in current.ImplementedClrInterfaces {
                        if implemented != nil {
                            yield implemented
                        }
                    }
                    for userInterface in current.Interfaces {
                        for projection in EnumerateInterfaceClrBases(userInterface) {
                            yield projection
                        }
                    }
                    // Issue #4067 (review): a source class INHERITS every interface
                    // its IMPORTED base carries, and that base is held in its own
                    // slot rather than in `BaseClass` — so `class Sub : ArrayList`
                    // reached this walk with an empty interface list and
                    // `class Fwd[T Sub] : GsEnumerable[T]` was rejected for not
                    // carrying `IEnumerable`, which `ArrayList` plainly does.
                    // Measured on the reviewed commit.
                    //
                    // The base itself is yielded rather than its interface list:
                    // the NON-GENERIC arm below answers with
                    // `IsAssignableByName(bound, ArrayList)`, which already walks
                    // the CLR closure. The GENERIC arm skips it, because an
                    // imported base is never a construction of the interface being
                    // sought and its arguments are CLR-level rather than symbolic —
                    // a same-compilation class reaching a GENERIC bound through an
                    // imported base is therefore still not answered here.
                    if current.ImportedBaseType is {} importedBase &&
                        MemberLookupHandleQueries.HasImportedClrMemberSurface(importedBase) {
                        yield importedBase
                    }
                }
            }
            if symbol is InterfaceSymbol declaredInterface {
                for projection in EnumerateInterfaceClrBases(declaredInterface) {
                    yield projection
                }
            }
        }

        /// Review finding (#4068): the imported interfaces a G#-declared interface
        /// and its base interfaces extend.
        /// @param userInterface The declared interface.
        /// @returns The imported constructions it carries.
        private func EnumerateInterfaceClrBases(userInterface InterfaceSymbol?) sequence[TypeSymbol] {
            if userInterface == nil {
                yield break
            }
            for candidate in userInterface.SelfAndAllBaseInterfaces() {
                for importedBase in candidate.BaseClrInterfaces {
                    if importedBase != nil {
                        yield importedBase
                    }
                }
            }
        }

        /// Issue #1056: returns `true` when [`typeArgument`](paramref)
        /// satisfies a base-class constraint [`classConstraint`](paramref) — it
        /// is the constraint class itself (by definition identity, so a constructed
        /// instantiation of the same generic class counts) or transitively derives
        /// from it. A constraining type parameter whose own class or dependent
        /// constraint already derives from the target is accepted (constraint
        /// propagation). For an imported reference class the CLR assignability
        /// relation is used.
        /// @param typeArgument The candidate type argument.
        /// @param classConstraint The required base class.
        /// @returns `true` when the argument is or derives from the constraint class.
        internal func SatisfiesClassConstraint(typeArgument TypeSymbol?, classConstraint TypeSymbol?) bool {
            var typeArgument = typeArgument
            if typeArgument == nil || classConstraint == nil {
                return false
            }
            let strippedArgument = PlatformTypeSymbol.StripTopLevel(typeArgument)
            if strippedArgument.IsStatedNullable &&
                classConstraint.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return false
            }
            let effectiveClassConstraint = if classConstraint.TryGetStatedNullableUnderlying(
                out var classConstraintUnderlying
            ) {
                classConstraintUnderlying
            } else {
                classConstraint
            }
            if strippedArgument.TryGetReferenceNullableUnderlying(out var refTypeArg) {
                typeArgument = refTypeArg
            }
            // Constraint propagation: follow both ordinary class constraints and
            // #4043's separate dependent-bound slot. Reference-identity tracking
            // protects against malformed cycles without limiting valid chain depth.
            if typeArgument is TypeParameterSymbol {
                let argProvesNotNull = SatisfiesNotNullConstraint(typeArgument)
                if MetadataTypeSymbolQueries.IsObjectType(effectiveClassConstraint) {
                    return classConstraint.ReferenceNullability != ReferenceNullabilityKind.NotNull || argProvesNotNull
                }
                var crossedNullable = false
                let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
                while typeArgument is TypeParameterSymbol tpArg {
                    if !visited.Add(tpArg) {
                        return false
                    }
                    crossedNullable |= tpArg.HasNullableClassBound
                    let next TypeSymbol? = tpArg.EffectiveClassConstraint ?? tpArg.TypeParameterBound
                    if next == nil {
                        return false
                    }
                    typeArgument = next
                }
                if (typeArgument?.IsStatedNullable == true || crossedNullable) &&
                    !argProvesNotNull &&
                    classConstraint.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                    return false
                }
                if typeArgument?.TryGetReferenceNullableUnderlying(out var refBound) == true {
                    typeArgument = refBound
                }
            }
            if effectiveClassConstraint is StructSymbol classDef {
                let constraintDef = classDef.Definition ?? classDef
                let constraintArgs = Conversion.GetEffectiveStructTypeArguments(classDef)
                let checkConstructedArguments = !constraintArgs.IsDefaultOrEmpty &&
                    !constraintArgs.Any(TypeSymbol.ContainsTypeParameter)
                if typeArgument is StructSymbol argClass {
                    for current in argClass.GetHierarchy() {
                        let currentDef = current.Definition ?? current
                        if object.ReferenceEquals(current, effectiveClassConstraint) {
                            return true
                        }
                        if !object.ReferenceEquals(currentDef, constraintDef) {
                            continue
                        }
                        if !checkConstructedArguments ||
                            Conversion.GetEffectiveStructTypeArguments(current).IsDefaultOrEmpty ||
                            SameConstructedStruct(current, classDef) {
                            return true
                        }
                    }
                }
                return false
            }
            // Handle-backed imported reference class constraint.
            if DeclarationBinderHandleQueries.TryGetMetadataDefinition(effectiveClassConstraint, out _) {
                if typeArgument != nil &&
                    MemberLookupHandleQueries.TryCheckMetadataConstraintAssignability(
                        typeArgument,
                        effectiveClassConstraint,
                        out var metaAssignable,
                        requireBaseOnly: true
                    ) {
                    return metaAssignable
                }
            }
            // Imported reference class: use CLR assignability and compare
            // symbolic generic arguments when both project to a CLR type.
            if MemberLookupHandleQueries.GetReflectionTypeOrNull(
                effectiveClassConstraint,
                allowSymbolicErasure: true
            ) is {} constraintClr {
                if MemberLookup.TryGetSymbolicOpenReceiverView(typeArgument, out var view) {
                    return SatisfiesImportedClassConstraint(view, effectiveClassConstraint, constraintClr)
                }
                if MemberLookupHandleQueries.HasImportedClrMemberSurface(typeArgument) {
                    return SatisfiesImportedClassConstraint(typeArgument!!, effectiveClassConstraint, constraintClr)
                }
                let constraintFullName = constraintClr.FullName
                if string.Equals(constraintFullName, "System.Object", StringComparison.Ordinal) {
                    return typeArgument is StructSymbol ||
                        typeArgument is EnumSymbol ||
                        typeArgument is InterfaceSymbol ||
                        typeArgument is DelegateTypeSymbol
                }
                if string.Equals(constraintFullName, "System.ValueType", StringComparison.Ordinal) {
                    return typeArgument is EnumSymbol ||
                        (typeArgument is StructSymbol valueStruct && !valueStruct.IsClass)
                }
                if string.Equals(constraintFullName, "System.Enum", StringComparison.Ordinal) {
                    return typeArgument is EnumSymbol
                }
                // Issue #3501: a SOURCE class deriving (possibly through source
                // bases) from an imported CLR base has no ClrType of its own —
                // walk the source base chain to the first ImportedBaseType and
                // check CLR assignability and generic arguments there.
                if typeArgument is StructSymbol sourceClass {
                    for current in sourceClass.GetHierarchy() {
                        if current.ImportedBaseType is {} importedBase &&
                            SatisfiesImportedClassConstraint(importedBase, effectiveClassConstraint, constraintClr) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func SatisfiesImportedClassConstraint(
            candidate TypeSymbol,
            classConstraint TypeSymbol,
            constraintClr Type
        ) bool {
            if MemberLookupHandleQueries.TryCheckMetadataConstraintAssignability(
                candidate,
                classConstraint,
                out var metaAssignable,
                requireBaseOnly: true
            ) {
                return metaAssignable
            }
            if !MemberLookupHandleQueries.TryGetReflectionType(
                candidate,
                references: nil,
                out var candidateClr,
                allowSymbolicErasure: true
            ) {
                return false
            }
            if !constraintClr.IsGenericType || constraintClr.IsGenericTypeDefinition {
                return ClrLoadContext.IsAssignable(constraintClr, candidateClr)
            }
            let constraintPositions = GetClrSlotAlignedArguments(classConstraint)
            if constraintPositions.IsDefaultOrEmpty {
                return ClrLoadContext.IsAssignable(constraintClr, candidateClr)
            }
            return TryFindMatchingClrRelationship(
                candidate,
                constraintClr.GetGenericTypeDefinition(),
                requireBaseOnly: true,
                constraintPositions,
                tp: nil,
                typeArgument: candidate
            )
        }

        private func TryFindMatchingClrRelationship(
            root TypeSymbol,
            openTargetDef Type,
            requireBaseOnly bool,
            expectedPositions ImmutableArray[TypeSymbol],
            tp TypeParameterSymbol?,
            typeArgument TypeSymbol?
        ) bool {
            let pending = Queue[(Signature TypeSymbol, Depth int32)]()
            let seen = HashSet[(Type, string)]()
            let seenMeta = HashSet[(MetadataTypeSymbol, string)]()
            pending.Enqueue((root, 0))
            while pending.Count > 0 {
                let (current, depth) = pending.Dequeue()
                if depth >= 256 {
                    break
                }
                if DeclarationBinderHandleQueries.TryGetMetadataDefinition(current, out var curMetaDef) {
                    let flags = Convert.ToBase64String(NullableFlagsBuilder.Build(current).ToArray())
                    if !seenMeta.Add((curMetaDef, flags)) {
                        continue
                    }
                } else if MemberLookupHandleQueries.TryGetLegacyClrType(current, out var currentClr) {
                    let flags = Convert.ToBase64String(NullableFlagsBuilder.Build(current).ToArray())
                    if !seen.Add((currentClr, flags)) {
                        continue
                    }
                }
                if TryGetImportedGenericDefinitionAndArguments(current, out var currentOpen, out _) &&
                    currentOpen != nil &&
                    ClrTypeUtilities.AreSameDefinition(currentOpen, openTargetDef) {
                    let alignedActual = GetClrSlotAlignedArguments(current)
                    if alignedActual.Length == expectedPositions.Length {
                        let openParameters = currentOpen.GetGenericArguments()
                        var allMatch = true
                        for var i = 0; i < expectedPositions.Length; i++ {
                            let expectedArg = SubstituteSelfReference(expectedPositions[i], tp, typeArgument)
                            let variance = if i < openParameters.Length {
                                openParameters[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                            } else {
                                GenericParameterAttributes.None
                            }
                            if !IsConstraintArgumentCompatible(alignedActual[i], expectedArg, variance) {
                                allMatch = false
                                break
                            }
                        }
                        if allMatch {
                            return true
                        }
                    }
                }
                for relationship in MemberLookup.GetClrRelationshipTypeSymbols(current) {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinition(relationship, out var relMetaDef) {
                        if requireBaseOnly && relMetaDef.IsInterface {
                            continue
                        }
                        pending.Enqueue((relationship, depth + 1))
                        continue
                    }
                    if !MemberLookupHandleQueries.TryGetLegacyClrType(relationship, out var relClr) {
                        continue
                    }
                    if requireBaseOnly && relClr.IsInterface {
                        continue
                    }
                    pending.Enqueue((relationship, depth + 1))
                }
            }
            return false
        }

        /// ADR-0097: returns `true` when [`type`](paramref)
        /// satisfies a `where T : class` constraint — i.e. it is a reference
        /// type at the CLR level. Includes G# interfaces and reference-shaped
        /// classes, plus the special case of another type parameter that itself
        /// carries the `class` bit (constraint propagation).
        /// @param type The candidate type argument.
        /// @returns `true` when the type satisfies `class`.
        internal func IsReferenceTypeForConstraint(type TypeSymbol?) bool {
            var type = type
            if type == nil {
                return false
            }
            if type.IsStatedNullable {
                // T? is the nullable-annotated form of an underlying reference
                // type; the constraint check fires on the *unannotated* T.
                return false
            }
            // ADR-0186: `T!` is a reference type exactly when `T` is.
            type = type.StripTopLevelPlatform()
            if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                return IsReferenceTypeForConstraint(annotatedBase)
            }
            if type is TypeParameterSymbol tp {
                // Direct `class` on `tp` itself, or a non-universal reference class
                // bound anywhere in `tp`'s forwarded chain, proves `tp` cannot be
                // instantiated with a value type. A bare `class` on a bounding
                // parameter (`[A class, B A]`) or `System.Object`/`System.Enum`
                // does not, because `A = object, B = int32` and `B = Color` are
                // valid instantiations.
                return tp.ProvesNonUniversalReferenceConstraint
            }
            if type is StructSymbol structSym {
                return structSym.IsClass
            }
            if type is InterfaceSymbol ||
                type is FunctionTypeSymbol ||
                type is DelegateTypeSymbol ||
                type is ArrayTypeSymbol ||
                type is SliceTypeSymbol ||
                type is RectangularArrayTypeSymbol ||
                type is MapTypeSymbol ||
                type is ChannelTypeSymbol ||
                type is SequenceTypeSymbol ||
                type is AsyncSequenceTypeSymbol {
                return true
            }
            if type == TypeSymbol.String || type == TypeSymbol.Object {
                return true
            }
            if MemberLookupHandleQueries.TryIsMetadataReferenceType(type, out var metaIsRef) {
                return metaIsRef
            }
            let importedType ImportedTypeSymbol? = type as ImportedTypeSymbol
            if importedType != nil && MemberLookupHandleQueries.TryGetLegacyClrType(importedType, out var clr) {
                return !ClrTypeUtilities.SafeIsValueType(clr)
            }
            return false
        }

        internal func SatisfiesNotNullConstraint(type TypeSymbol?) bool {
            if type == nil || object.ReferenceEquals(type, TypeSymbol.Null) {
                return false
            }
            let stripped = type.StripTopLevelPlatform()
            if stripped.IsStatedNullable {
                return false
            }
            if stripped is TypeParameterSymbol tp {
                return tp.ProvesNotNullConstraint
            }
            return true
        }

        internal func HasNullableConstraintWithoutNotNull(
            tp TypeParameterSymbol
        ) bool -> tp.HasNullableConstraintWithoutNotNull

        /// ADR-0097: returns `true` when [`type`](paramref)
        /// satisfies a `where T : struct` constraint — i.e. it is a
        /// non-nullable value type at the CLR level.
        /// @param type The candidate type argument.
        /// @returns `true` when the type satisfies `struct`.
        internal func IsNonNullableValueTypeForConstraint(type TypeSymbol?) bool {
            if type == nil || type.IsStatedNullable {
                return false
            }
            if type is TypeParameterSymbol tp {
                return AnyParameter(
                    EnumerateForwardedParameterChain(tp),
                    (p TypeParameterSymbol) -> p.HasValueTypeConstraint || p.HasUnmanagedConstraint
                )
            }
            if type is StructSymbol structSym {
                return !structSym.IsClass
            }
            // Issue #4139: a SAME-COMPILATION enum is a non-nullable value type and
            // always satisfies `struct` — ECMA-335 II.14.3, and `csc` agrees. It
            // has no CLR type while binding, so without this arm it fell through to
            // the reflective probe below and was reported as a violation on a legal
            // program (`interface ISource[T struct]` implemented over a source
            // `enum Color`). The IMPORTED spelling has always worked, through the
            // probe; this is the same answer one substrate over, and it is the same
            // shape as #4136 in the sibling interface arm.
            if type is EnumSymbol {
                return true
            }
            if MemberLookupHandleQueries.TryIsMetadataNonNullableValueType(type, out var metaIsValue) {
                return metaIsValue
            }
            if MemberLookupHandleQueries.TryGetLegacyClrType(type, out var primitiveClr) {
                return primitiveClr.IsValueType && !NullableLifting.IsValueTypeNullableClr(primitiveClr)
            }
            return false
        }

        /// Issue #1336: returns `true` when [`type`](paramref)
        /// satisfies a `where T : unmanaged` constraint — it is an unmanaged
        /// (blittable, GC-free) type. Blittable primitives, enums, pointers and
        /// non-nullable value structs whose fields are recursively unmanaged
        /// qualify, as does another type parameter constrained `unmanaged`.
        /// Managed reference types, nullable value types, and structs containing a
        /// managed field do not. Mirrors C#'s unmanaged-type rule (ECMA-335 /
        /// ADR-0093 blittability).
        /// @param type The candidate type argument.
        /// @returns `true` when the type is unmanaged.
        internal func IsUnmanagedTypeForConstraint(type TypeSymbol?) bool {
            if type == nil || type.IsStatedNullable {
                return false
            }
            if type is TypeParameterSymbol tp {
                return AnyParameter(
                    EnumerateForwardedParameterChain(tp),
                    (p TypeParameterSymbol) -> p.HasUnmanagedConstraint
                )
            }
            return BlittableDetector().IsUnmanaged(type)
        }

        /// ADR-0097: returns `true` when [`type`](paramref) satisfies a `where T : new()` (`init()`) constraint.
        /// Value types satisfy it implicitly; reference types must be concrete and expose a public parameterless
        /// constructor that needs no unsupported compiler feature, and no required member of the type or a base may
        /// stay unset (ADR-0236). This is the one `init()` predicate for source and imported type arguments, generic
        /// types and methods, and both metadata models (#6671, #6674).
        /// @param type The candidate type argument.
        /// @returns `true` when the type satisfies `new()`.
        internal func HasDefaultConstructorForConstraint(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                if type.IsValueTypeNullable {
                    return false
                }
                return HasDefaultConstructorForConstraint(nullableUnderlying)
            }
            if type is TypeParameterSymbol tp {
                return MetadataAssignability.TypeParameterHasDefaultConstructorConstraint(tp)
            }
            if MemberLookupHandleQueries.TryCheckMetadataDefaultConstructorConstraint(type, out var metaHasCtor) {
                return metaHasCtor
            }
            if (
                type is ImportedTypeSymbol ||
                    type is StructSymbol importedAggregate &&
                    MetadataTypeSymbolQueries.IsImportedAggregate(importedAggregate)
            ) &&
                MemberLookupHandleQueries.TryGetLegacyClrType(type, out var importedClr) {
                try {
                    return HasDefaultConstructorForConstraint(importedClr)
                } catch {
                    return false
                }
            }
            if IsNonNullableValueTypeForConstraint(type) {
                return true
            }
            if type is StructSymbol structSym {
                // G# classes expose a public parameterless constructor unless the user declares only constructors
                // with parameters or a primary constructor with parameters.
                if !structSym.IsClass {
                    return true
                }
                if structSym.IsAbstract {
                    return false
                }
                let constructors = structSym.EffectiveExplicitConstructors
                if constructors.IsDefaultOrEmpty {
                    return !structSym.HasPrimaryConstructor || structSym.PrimaryConstructorParameters.Length == 0
                }
                return constructors.Any(
                    (ctor ConstructorSymbol) -> ctor.Parameters.Length == 0 &&
                        ctor.Function.Accessibility == Accessibility.Public
                )
            }
            return false
        }

        /// Reflection-model overload of (cref:HasDefaultConstructorForConstraint) for a CLR type argument.
        /// @remarks Metadata-load failures propagate; each caller keeps its own load-failure policy.
        internal func HasDefaultConstructorForConstraint(type Type) bool {
            if type.IsInterface || type.IsAbstract {
                return false
            }
            let ctor ConstructorInfo? = type.GetConstructor(Type.EmptyTypes)
            if ctor == nil && !type.IsValueType {
                return false
            }
            if !RequiredMembersMetadata.TryGetMissing(
                type,
                ctor,
                default(ImmutableArray[MemberInfo]),
                out var missingRequired,
                out _
            ) ||
                !missingRequired.IsEmpty {
                return false
            }
            return ctor == nil ||
                !CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
                    ctor,
                    out _,
                    checkDeclaringType: false
                )
        }

        internal func ImplementsInterface(
            typeArgument TypeSymbol,
            iface InterfaceSymbol,
            allowNullableBound bool = false
        ) bool {
            var typeArgument = typeArgument.StripTopLevelPlatform()
            if typeArgument.TryGetStatedNullableUnderlying(out var nullableArgUnderlying) {
                if !allowNullableBound || typeArgument.IsValueTypeNullable {
                    return false
                }
                typeArgument = nullableArgUnderlying
            }
            // Issue #1113: an interface constraint is satisfied when the type
            // argument implements the interface ANYWHERE in its hierarchy — directly,
            // through a base class, or via a transitively-inherited base interface
            // (mirrors C#'s `where T : IFace`). Walk the full base-class chain and,
            // for every interface encountered, its transitive base-interface closure.
            if typeArgument is StructSymbol s {
                for current in s.GetHierarchy() {
                    for implemented in current.Interfaces {
                        if implemented == nil {
                            continue
                        }
                        for candidate in implemented.SelfAndAllBaseInterfaces() {
                            if candidate == iface || SameConstructedInterface(candidate, iface) {
                                return true
                            }
                        }
                    }
                }
            }
            if typeArgument is InterfaceSymbol i {
                // An interface type argument satisfies the constraint when it is the
                // constraint interface or transitively extends it.
                for candidate in i.SelfAndAllBaseInterfaces() {
                    if candidate == iface || SameConstructedInterface(candidate, iface) {
                        return true
                    }
                }
            }
            if typeArgument is TypeParameterSymbol tp {
                let effectiveAllowNullable = allowNullableBound || SatisfiesNotNullConstraint(tp)
                // Constraint propagation: follow the parameter's forwarded chain
                // and check both interface and class constraints.
                for (chainParam, crossedNullable) in EnumerateForwardedParameterChainWithNullability(tp) {
                    if crossedNullable && !effectiveAllowNullable {
                        continue
                    }
                    if chainParam.InterfaceConstraint is {} paramIface &&
                        (effectiveAllowNullable || !chainParam.HasNullableInterfaceConstraint) {
                        for candidate in paramIface.SelfAndAllBaseInterfaces() {
                            if candidate == iface || SameConstructedInterface(candidate, iface) {
                                return true
                            }
                        }
                    }
                    let classBound = if effectiveAllowNullable || !chainParam.HasNullableClassBound {
                        chainParam.UnwrappedClassConstraintStruct
                    } else {
                        nil
                    }
                    if classBound != nil && ImplementsInterface(classBound, iface, effectiveAllowNullable) {
                        return true
                    }
                }
            }
            return false
        }

        /// Issue #1052: structural equality for two constructed generic
        /// (cref:InterfaceSymbol) instances — same generic definition and
        /// element-wise equal type arguments. The constructed-interface cache
        /// usually makes reference equality sufficient, but symbols produced via
        /// independent construction paths (e.g. a struct's declared interface vs a
        /// self-substituted constraint) can differ by identity while denoting the
        /// same closed type.
        private func SameConstructedInterface(a InterfaceSymbol?, b InterfaceSymbol?) bool {
            if a == nil || b == nil {
                return false
            }
            let defA = a.Definition ?? a
            let defB = b.Definition ?? b
            if !object.ReferenceEquals(defA, defB) {
                return false
            }
            return SameConstraintTypeArguments(
                Conversion.GetEffectiveInterfaceTypeArguments(a),
                Conversion.GetEffectiveInterfaceTypeArguments(b)
            )
        }

        private func SameConstructedStruct(a StructSymbol?, b StructSymbol?) bool {
            if a == nil || b == nil {
                return false
            }
            let defA = a.Definition ?? a
            let defB = b.Definition ?? b
            if !object.ReferenceEquals(defA, defB) {
                return false
            }
            return SameConstraintTypeArguments(
                Conversion.GetEffectiveStructTypeArguments(a),
                Conversion.GetEffectiveStructTypeArguments(b)
            )
        }

        private func SameConstraintTypeArguments(a ImmutableArray[TypeSymbol], b ImmutableArray[TypeSymbol]) bool {
            if a.IsDefaultOrEmpty || b.IsDefaultOrEmpty || a.Length != b.Length {
                return false
            }
            for var k = 0; k < a.Length; k++ {
                if !SameConstraintType(a[k], b[k]) {
                    return false
                }
            }
            return true
        }

        internal func IsConstraintArgumentCompatible(
            actualArg TypeSymbol,
            expectedArg TypeSymbol,
            variance GenericParameterAttributes
        ) bool {
            if SameConstraintType(actualArg, expectedArg) {
                return true
            }
            return switch variance & GenericParameterAttributes.VarianceMask {
                case GenericParameterAttributes.Covariant: Conversion.IsVarianceArgumentCompatible(
                    actualArg,
                    expectedArg,
                    allowPlatformNilCheck: false
                )
                case GenericParameterAttributes.Contravariant: Conversion.IsVarianceArgumentCompatible(
                    expectedArg,
                    actualArg,
                    allowPlatformNilCheck: false
                )
                default: false
            }
        }

        // Issue #4744: compares constraint type arguments while preserving
        // reference, platform, and value nullability contracts (`T?` vs `T!` vs `T`).
        internal func SameConstraintType(left TypeSymbol?, right TypeSymbol?) bool {
            if left == right || object.ReferenceEquals(left, right) {
                return true
            }
            if left == nil || right == nil {
                return false
            }
            let leftIsPlatform = left.TryGetPlatformUnderlying(out var leftPlatform)
            let rightIsPlatform = right.TryGetPlatformUnderlying(out var rightPlatform)
            if leftIsPlatform || rightIsPlatform {
                return leftIsPlatform && rightIsPlatform && SameConstraintType(leftPlatform, rightPlatform)
            }
            let leftIsNullable = left.TryGetStatedNullableUnderlying(out var leftNullable)
            let rightIsNullable = right.TryGetStatedNullableUnderlying(out var rightNullable)
            if leftIsNullable || rightIsNullable {
                return leftIsNullable && rightIsNullable && SameConstraintType(leftNullable, rightNullable)
            }
            if left is InterfaceSymbol leftIface && right is InterfaceSymbol rightIface {
                return SameConstructedInterface(leftIface, rightIface)
            }
            if left is StructSymbol leftStruct && right is StructSymbol rightStruct {
                return SameConstructedStruct(leftStruct, rightStruct)
            }
            if left is DelegateTypeSymbol leftDel && right is DelegateTypeSymbol rightDel {
                let defLeft = leftDel.Definition ?? leftDel
                let defRight = rightDel.Definition ?? rightDel
                return object.ReferenceEquals(defLeft, defRight) &&
                    SameConstraintTypeArguments(leftDel.TypeArguments, rightDel.TypeArguments)
            }
            if left is SliceTypeSymbol leftSlice && right is SliceTypeSymbol rightSlice {
                return SameConstraintType(leftSlice.ElementType, rightSlice.ElementType)
            }
            if left is ArrayTypeSymbol leftArray && right is ArrayTypeSymbol rightArray {
                return leftArray.Length == rightArray.Length &&
                    SameConstraintType(leftArray.ElementType, rightArray.ElementType)
            }
            if left is RectangularArrayTypeSymbol leftRect && right is RectangularArrayTypeSymbol rightRect {
                return leftRect.Rank == rightRect.Rank &&
                    SameConstraintType(leftRect.ElementType, rightRect.ElementType)
            }
            if (left is SliceTypeSymbol || left is ArrayTypeSymbol || left is RectangularArrayTypeSymbol) &&
                (right is SliceTypeSymbol || right is ArrayTypeSymbol || right is RectangularArrayTypeSymbol) {
                return false
            }
            if left is TupleTypeSymbol leftTuple && right is TupleTypeSymbol rightTuple {
                return SameConstraintTypeArguments(leftTuple.ElementTypes, rightTuple.ElementTypes)
            }
            if IsValueTupleSymbol(left) && IsValueTupleSymbol(right) {
                let leftElems = MemberLookupHandleQueries.GetValueTupleElementTypes(left)
                let rightElems = MemberLookupHandleQueries.GetValueTupleElementTypes(right)
                if !leftElems.IsDefaultOrEmpty && !rightElems.IsDefaultOrEmpty {
                    return SameConstraintTypeArguments(leftElems, rightElems)
                }
            }
            if MemberLookupHandleQueries.TryGetImportedArrayShape(
                left,
                out var leftRank,
                out var leftSz,
                out var leftElem
            ) &&
                MemberLookupHandleQueries.TryGetImportedArrayShape(
                    right,
                    out var rightRank,
                    out var rightSz,
                    out var rightElem
                ) {
                return leftSz == rightSz &&
                    leftRank == rightRank &&
                    leftElem != nil &&
                    rightElem != nil &&
                    SameConstraintType(leftElem, rightElem)
            }
            if MemberLookupHandleQueries.TryMatchCrossRepresentationConstructedGenerics(
                left,
                right,
                out var crossLeftArgs,
                out var crossRightArgs
            ) {
                return SameConstraintTypeArguments(crossLeftArgs, crossRightArgs)
            }
            if TryGetImportedGenericDefinitionAndArguments(left, out var leftOpen, out var leftArgs) &&
                TryGetImportedGenericDefinitionAndArguments(right, out var rightOpen, out var rightArgs) {
                return ClrTypeUtilities.AreSame(leftOpen, rightOpen) && SameConstraintTypeArguments(leftArgs, rightArgs)
            }
            if ConversionMetadataHelpers.GetElementPositions(left).IsDefaultOrEmpty &&
                ConversionMetadataHelpers.GetElementPositions(right).IsDefaultOrEmpty {
                if ConversionMetadataHelpers.IsHandleBackedType(left) ||
                    ConversionMetadataHelpers.IsHandleBackedType(right) {
                    return DeclarationBinderHandleQueries.AreSameImportedType(left, right)
                }
                if MemberLookupHandleQueries.TryGetLegacyClrType(left, out var leftLeafClr) &&
                    !leftLeafClr.ContainsGenericParameters &&
                    MemberLookupHandleQueries.TryGetLegacyClrType(right, out var rightLeafClr) &&
                    !rightLeafClr.ContainsGenericParameters {
                    return ClrTypeUtilities.AreSame(leftLeafClr, rightLeafClr)
                }
            }
            return false
        }

        private func IsValueTupleSymbol(type TypeSymbol) bool -> MemberLookupHandleQueries.IsCoreLibValueTuple(type)

        internal func GetClrSlotAlignedArguments(type TypeSymbol) ImmutableArray[TypeSymbol] {
            let positions = ConversionMetadataHelpers.GetElementPositions(type)
            if positions.Length < 8 ||
                !MemberLookupHandleQueries.TryGetLegacyClrType(type, out var clr) ||
                !clr.IsGenericType ||
                clr.IsGenericTypeDefinition {
                return positions
            }
            let defName = clr.GetGenericTypeDefinition().FullName
            if defName != "System.ValueTuple`8" {
                return positions
            }
            return PackTupleClrSlotArguments(clr, positions, 0)
        }

        private func PackTupleClrSlotArguments(
            tupleClr Type,
            flatPositions ImmutableArray[TypeSymbol],
            startIndex int32
        ) ImmutableArray[TypeSymbol] {
            let remaining = flatPositions.Length - startIndex
            let clrArgs = tupleClr.GetGenericArguments()
            if remaining <= 7 || clrArgs.Length != 8 {
                let tail = ImmutableArray.CreateBuilder[TypeSymbol](Math.Max(0, remaining))
                for var i = startIndex; i < flatPositions.Length; i++ {
                    tail.Add(flatPositions[i])
                }
                return tail.MoveToImmutable()
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](8)
            for var i = 0; i < 7; i++ {
                builder.Add(flatPositions[startIndex + i])
            }
            let restClr = clrArgs[7]
            let restCount = remaining - 7
            let restSymbol TypeSymbol = if restCount >= 8 && restClr.IsGenericType {
                ImportedTypeSymbol.GetConstructed(
                    restClr,
                    restClr.GetGenericTypeDefinition(),
                    PackTupleClrSlotArguments(restClr, flatPositions, startIndex + 7)
                )
            } else if restCount >= 2 &&
                restClr.IsGenericType &&
                restClr.GetGenericTypeDefinition().FullName is {} restDefName &&
                restDefName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) {
                let restElements = ImmutableArray.CreateBuilder[TypeSymbol](restCount)
                for var i = startIndex + 7; i < flatPositions.Length; i++ {
                    restElements.Add(flatPositions[i])
                }
                TupleTypeSymbol.Get(restElements.MoveToImmutable())
            } else if restClr.IsGenericType {
                let restElements = ImmutableArray.CreateBuilder[TypeSymbol](restCount)
                for var i = startIndex + 7; i < flatPositions.Length; i++ {
                    restElements.Add(flatPositions[i])
                }
                ImportedTypeSymbol.GetConstructed(
                    restClr,
                    restClr.GetGenericTypeDefinition(),
                    restElements.MoveToImmutable()
                )
            } else {
                flatPositions[startIndex + 7]
            }
            builder.Add(restSymbol)
            return builder.MoveToImmutable()
        }

        internal func TryGetImportedGenericDefinitionAndArguments(
            type TypeSymbol,
            out openDefinition Type?,
            out arguments ImmutableArray[TypeSymbol]
        ) bool {
            openDefinition = nil
            arguments = ImmutableArray[TypeSymbol].Empty
            let bare = type.StripToBareShape()
            if MapTypeSymbol.TryGetMapShape(bare, out _, out _) {
                openDefinition = typeof(Dictionary[_, _])
            } else if SequenceTypeSymbol.TryGetEnumerableInterfaceShape(bare, out var seqDef, out _) {
                openDefinition = seqDef
            } else if bare is ChannelTypeSymbol channel {
                openDefinition = ChannelTypeSymbol.OpenClrDefinition(channel.Direction)
            } else if bare is FunctionTypeSymbol fn {
                let isVoid = FunctionTypeSymbol.IsVoidReturn(fn.ReturnType)
                if fn.Arity > 0 || !isVoid {
                    let erased = ImmutableArray.CreateBuilder[TypeSymbol](fn.Arity)
                    for var i = 0; i < fn.Arity; i++ {
                        erased.Add(TypeSymbol.Object)
                    }
                    let natural = MemberLookupHandleQueries.GetReflectionTypeOrNull(fn) ??
                        MemberLookupHandleQueries.GetReflectionTypeOrNull(
                            FunctionTypeSymbol.Get(
                                erased.MoveToImmutable(),
                                if isVoid { TypeSymbol.Void } else { TypeSymbol.Object }
                            )
                        )
                    if natural is {IsGenericType: true} generic {
                        openDefinition = generic.GetGenericTypeDefinition()
                    }
                }
            } else if bare is TupleTypeSymbol {
                return false
            } else if bare is ImportedTypeSymbol imported && imported.OpenDefinition != nil {
                openDefinition = imported.OpenDefinition
            } else if MemberLookupHandleQueries.GetReflectionTypeOrNull(bare, allowSymbolicErasure: true) is {
                IsGenericType: true
            } clr {
                openDefinition = if clr.IsGenericTypeDefinition { clr } else { clr.GetGenericTypeDefinition() }
            }
            if openDefinition == nil {
                return false
            }
            arguments = ConversionMetadataHelpers.GetElementPositions(type)
            return !arguments.IsDefaultOrEmpty
        }

        private func ProjectOpenClrTypeWithArguments(
            openClr Type,
            outerArguments ImmutableArray[TypeSymbol]
        ) TypeSymbol? {
            if openClr.IsGenericParameter {
                let pos = openClr.GenericParameterPosition
                return if uint32(pos) < uint32(outerArguments.Length) {
                    outerArguments[pos]
                } else {
                    default(TypeSymbol?)
                }
            }
            if openClr.IsArray {
                if openClr.GetElementType() is {} elemClr &&
                    ProjectOpenClrTypeWithArguments(elemClr, outerArguments) is {} elemSym {
                    let rank = openClr.GetArrayRank()
                    return if openClr.IsSZArray {
                        cast[TypeSymbol](SliceTypeSymbol.Get(elemSym))
                    } else if rank == 1 {
                        MemberLookup.ConstructRankOneNonSzArray(elemSym, openClr)
                    } else {
                        cast[TypeSymbol](RectangularArrayTypeSymbol.Get(elemSym, rank))
                    }
                }
                return nil
            }
            if openClr.IsGenericType {
                let openDef = openClr.GetGenericTypeDefinition()
                let openArgs = openClr.GetGenericArguments()
                if openArgs.Length == 1 &&
                    string.Equals(openDef.FullName, "System.Nullable`1", StringComparison.Ordinal) {
                    if ProjectOpenClrTypeWithArguments(openArgs[0], outerArguments) is {} innerSym {
                        return NullableLifting.WrapValueTypeNullable(innerSym)
                    }
                    return nil
                }
                let projected = ImmutableArray.CreateBuilder[TypeSymbol](openArgs.Length)
                for oa in openArgs {
                    if ProjectOpenClrTypeWithArguments(oa, outerArguments) is not{} p {
                        return nil
                    }
                    projected.Add(p)
                }
                return ImportedTypeSymbol.GetConstructed(openClr, openDef, projected.MoveToImmutable())
            }
            return TypeSymbol.FromClrTypeWithoutNullability(openClr, NullabilityFreeReason.TypeStructure)
        }

        /// Issue #943: returns `true` when [`typeArgument`](paramref)
        /// satisfies a CLR interface constraint [`constraint`](paramref) (e.g.
        /// `IComparable[T]`). For a self-referential generic constraint the
        /// constrained parameter [`tp`](paramref) is substituted by the type
        /// argument itself, so `[T IComparable[T]]` checks that the argument
        /// implements `IComparable<argument>`. Matching is performed by
        /// metadata full name to avoid mixing reflection load contexts.
        /// @param typeArgument The supplied type argument.
        /// @param constraint The CLR interface constraint type.
        /// @param tp The constrained type parameter (for self-substitution).
        /// @returns `true` when the constraint is satisfied.
        /// @remarks Issue #4124: the reflective answer below is the WHOLE answer only for a
        /// type argument that HAS a CLR type. A same-compilation class has none
        /// while binding, so `class D : IDisposable` was reported as failing
        /// `[T IDisposable]` — a false rejection of ordinary code. The symbol
        /// knows its own interface list, so the wrapper asks it when reflection
        /// cannot. See (cref:SourceSymbolImplementsImportedInterface) for
        /// the walk and the type-safety of its generic arm.
        internal func SatisfiesClrInterfaceConstraint(
            typeArgument TypeSymbol,
            constraint TypeSymbol,
            tp TypeParameterSymbol?
        ) bool {
            var typeArgument = typeArgument
            let strippedArgument = typeArgument.StripTopLevelPlatform()
            if strippedArgument.IsStatedNullable &&
                constraint.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return false
            }
            if strippedArgument is TypeParameterSymbol argTp {
                let argProvesNotNull = SatisfiesNotNullConstraint(argTp)
                for (chainParam, crossedNullable) in EnumerateForwardedParameterChainWithNullability(argTp) {
                    if chainParam.ClrInterfaceConstraint is {} paramClrIface &&
                        !object.ReferenceEquals(paramClrIface, typeArgument) {
                        let bound = if crossedNullable && !argProvesNotNull {
                            NullableTypeSymbol.Get(paramClrIface)
                        } else {
                            UnwrapTopLevelBoundForNotNullParameter(paramClrIface, argProvesNotNull)
                        }
                        if SatisfiesClrInterfaceConstraint(bound, constraint, tp) {
                            return true
                        }
                    }
                    if chainParam.InterfaceConstraint is {} paramIface &&
                        !object.ReferenceEquals(paramIface, typeArgument) {
                        let bound TypeSymbol = if (chainParam.HasNullableInterfaceConstraint || crossedNullable) &&
                            !argProvesNotNull {
                            NullableTypeSymbol.Get(paramIface)
                        } else {
                            paramIface
                        }
                        if SatisfiesClrInterfaceConstraint(bound, constraint, tp) {
                            return true
                        }
                    }
                    if chainParam.EffectiveClassConstraint is {} paramClass &&
                        !object.ReferenceEquals(paramClass, typeArgument) {
                        let bound = if crossedNullable && !argProvesNotNull {
                            NullableTypeSymbol.Get(paramClass)
                        } else {
                            UnwrapTopLevelBoundForNotNullParameter(paramClass, argProvesNotNull)
                        }
                        if SatisfiesClrInterfaceConstraint(bound, constraint, tp) {
                            return true
                        }
                    }
                }
                return false
            }
            let effectiveConstraint = if constraint.TryGetStatedNullableUnderlying(out var constraintUnderlying) {
                constraintUnderlying
            } else {
                constraint
            }
            if strippedArgument.TryGetReferenceNullableUnderlying(out var refTypeArg) {
                typeArgument = refTypeArg
            }
            if SatisfiesClrInterfaceConstraintReflectively(typeArgument, effectiveConstraint, tp) {
                return true
            }
            // Issue #4124: the SAME blindness #4061, #4068 and #4092 each repaired
            // at the site that happened to hit it. Consolidated here, at the leaf
            // all three of the symbolic askers bottom out in, so a fifth site
            // cannot appear. Only consulted when the argument has NO CLR type,
            // which is exactly the case the reflective walk cannot see, so nothing
            // that walk already answers changes.
            if typeArgument != nil &&
                DeclarationBinderHandleQueries.TryGetMetadataDefinition(effectiveConstraint, out _) &&
                MemberLookupHandleQueries.TryCheckMetadataConstraintAssignability(
                    typeArgument,
                    effectiveConstraint,
                    out var metaIfaceOk,
                    requireBaseOnly: false,
                    tp: tp,
                    originalTypeArgument: typeArgument
                ) &&
                metaIfaceOk {
                return true
            }
            return typeArgument != nil &&
                !MemberLookupHandleQueries.HasLegacyClrType(typeArgument) &&
                MemberLookupHandleQueries.GetReflectionTypeOrNull(effectiveConstraint, allowSymbolicErasure: true) is {
                    IsInterface: true
                } constraintInterfaceClr &&
                SourceSymbolImplementsImportedInterface(typeArgument, effectiveConstraint, constraintInterfaceClr, tp)
        }

        private func UnwrapTopLevelBoundForNotNullParameter(bound TypeSymbol, argProvesNotNull bool) TypeSymbol {
            return if argProvesNotNull && bound.TryGetReferenceNullableUnderlying(out var refBound) {
                refBound
            } else {
                bound
            }
        }

        /// The reflective half of (cref:SatisfiesClrInterfaceConstraint):
        /// the answer `typeArgument.ClrType.GetInterfaces()` gives. Split out
        /// by issue #4124 so the symbolic fallback wraps EVERY exit of it rather
        /// than being bolted onto one caller at a time.
        /// @param typeArgument The supplied type argument.
        /// @param constraint The CLR interface constraint type.
        /// @param tp The constrained type parameter (for self-substitution).
        /// @returns `true` when reflection proves the constraint.
        private func SatisfiesClrInterfaceConstraintReflectively(
            typeArgument TypeSymbol,
            constraint TypeSymbol,
            tp TypeParameterSymbol?
        ) bool {
            // Constraint propagation: another type parameter constrained to the same
            // interface trivially satisfies the constraint.
            if typeArgument is TypeParameterSymbol argTp {
                for chainParam in EnumerateForwardedParameterChain(argTp) {
                    if chainParam.ClrInterfaceConstraint is {} paramClrIface &&
                        !object.ReferenceEquals(paramClrIface, typeArgument) &&
                        SatisfiesClrInterfaceConstraint(paramClrIface, constraint, tp) {
                        return true
                    }
                    if chainParam.InterfaceConstraint is {} paramIface &&
                        !object.ReferenceEquals(paramIface, typeArgument) &&
                        SatisfiesClrInterfaceConstraint(paramIface, constraint, tp) {
                        return true
                    }
                    if chainParam.ClassConstraint is {} paramClass &&
                        !object.ReferenceEquals(paramClass, typeArgument) &&
                        SatisfiesClrInterfaceConstraint(paramClass, constraint, tp) {
                        return true
                    }
                }
                return false
            }
            if MemberLookupHandleQueries.TryCheckMetadataConstraintAssignability(
                typeArgument,
                constraint,
                out var metaConstraintOk,
                requireBaseOnly: false,
                tp: tp,
                originalTypeArgument: typeArgument
            ) {
                return metaConstraintOk
            }
            let typeArgClr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                if MemberLookup.TryGetSymbolicOpenReceiverView(typeArgument, out var view) {
                    view
                } else {
                    typeArgument
                },
                allowSymbolicErasure: true
            )
            let constraintClr Type? = MemberLookupHandleQueries.GetReflectionTypeOrNull(
                constraint,
                allowSymbolicErasure: true
            )
            if typeArgClr == nil || constraintClr == nil {
                return false
            }
            if !constraintClr.IsGenericType {
                // Non-generic interface constraint (e.g. `[T IDisposable]`).
                if ClrTypeUtilities.AreSame(typeArgClr, constraintClr) {
                    return true
                }
                for interfaceType in typeArgClr.GetInterfaces() {
                    if ClrTypeUtilities.AreSame(interfaceType, constraintClr) {
                        return true
                    }
                }
                return false
            }
            let openDef = constraintClr.GetGenericTypeDefinition()
            let constraintPositions = GetClrSlotAlignedArguments(constraint)
            if !constraintPositions.IsDefaultOrEmpty &&
                !typeArgClr.IsSZArray &&
                MemberLookup.GetProjectionReceiverImportedType(typeArgument) != nil {
                return TryFindMatchingClrRelationship(
                    typeArgument,
                    openDef,
                    requireBaseOnly: false,
                    constraintPositions,
                    tp,
                    typeArgument
                )
            }
            let typeArgPositions = GetClrSlotAlignedArguments(typeArgument)
            if !constraintPositions.IsDefaultOrEmpty && !typeArgPositions.IsDefaultOrEmpty {
                if typeArgClr.IsGenericType && !typeArgClr.IsGenericTypeDefinition {
                    let openTypeArgClr = typeArgClr.GetGenericTypeDefinition()
                    for openCandidate in EnumerateSelfAndInterfaces(openTypeArgClr) {
                        if !openCandidate.IsGenericType ||
                            !ClrTypeUtilities.AreSameDefinition(openCandidate.GetGenericTypeDefinition(), openDef) {
                            continue
                        }
                        let openCandidateArgs = openCandidate.GetGenericArguments()
                        if openCandidateArgs.Length != constraintPositions.Length {
                            continue
                        }
                        let openParameters = openCandidate.GetGenericTypeDefinition().GetGenericArguments()
                        var allMatch = true
                        for var i = 0; i < openCandidateArgs.Length; i++ {
                            let actualArg = ProjectOpenClrTypeWithArguments(openCandidateArgs[i], typeArgPositions)
                            let expectedArg = SubstituteSelfReference(constraintPositions[i], tp, typeArgument)
                            let variance = if i < openParameters.Length {
                                openParameters[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                            } else {
                                GenericParameterAttributes.None
                            }
                            if actualArg == nil || !IsConstraintArgumentCompatible(actualArg, expectedArg, variance) {
                                allMatch = false
                                break
                            }
                        }
                        if allMatch {
                            return true
                        }
                    }
                    return false
                }
                if typeArgClr.IsArray &&
                    typeArgClr.GetArrayRank() == 1 &&
                    typeArgPositions.Length == 1 &&
                    constraintPositions.Length == 1 {
                    for candidate in EnumerateSelfAndInterfaces(typeArgClr) {
                        if !candidate.IsGenericType ||
                            !ClrTypeUtilities.AreSameDefinition(candidate.GetGenericTypeDefinition(), openDef) {
                            continue
                        }
                        let openParameters = candidate.GetGenericTypeDefinition().GetGenericArguments()
                        let variance = if openParameters.Length == 1 {
                            openParameters[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                        } else {
                            GenericParameterAttributes.None
                        }
                        let expectedArg = SubstituteSelfReference(constraintPositions[0], tp, typeArgument)
                        if IsConstraintArgumentCompatible(typeArgPositions[0], expectedArg, variance) {
                            return true
                        }
                    }
                    return false
                }
            }
            // constraint is this method's own non-nullable parameter (the
            // `constraint?.ClrType` read above is a redundant null-conditional,
            // not a narrowing of constraint).
            let constraintArgs = if !constraintPositions.IsDefaultOrEmpty {
                constraintPositions
            } else {
                MemberLookup.GetImportedTypeSymbol(constraint)?.TypeArguments ?? ImmutableArray[TypeSymbol].Empty
            }
            let constraintClrArgs = constraintClr.GetGenericArguments()
            for candidate in EnumerateSelfAndInterfaces(typeArgClr) {
                if !candidate.IsGenericType ||
                    !ClrTypeUtilities.AreSameDefinition(candidate.GetGenericTypeDefinition(), openDef) {
                    continue
                }
                if GenericConstraintArgumentsMatch(
                    candidate.GetGenericArguments(),
                    constraintArgs,
                    constraintClrArgs,
                    tp,
                    typeArgument,
                    typeArgClr
                ) {
                    return true
                }
            }
            return false
        }

        private func EnumerateSelfAndInterfaces(type Type) sequence[Type] {
            if type.IsInterface {
                yield type
            }
            for interfaceType in type.GetInterfaces() {
                yield interfaceType
            }
        }

        private func GenericConstraintArgumentsMatch(
            candidateArgs []Type,
            constraintArgs ImmutableArray[TypeSymbol],
            constraintClrArgs []Type,
            tp TypeParameterSymbol?,
            typeArgument TypeSymbol?,
            typeArgClr Type
        ) bool {
            let expectedCount = if !constraintArgs.IsDefaultOrEmpty {
                constraintArgs.Length
            } else {
                constraintClrArgs.Length
            }
            if expectedCount == 0 || candidateArgs.Length != expectedCount {
                return false
            }
            for var i = 0; i < candidateArgs.Length; i++ {
                // A self-referential constraint argument (the constrained parameter
                // itself) is expected to be the type argument; any other argument is
                // matched against its own resolved CLR type.
                //
                // Review finding (#4124): the self-reference may be NESTED —
                // `[T IComparable[List[T]]]` — so the substitution is recursive
                // rather than a whole-argument identity test. Measured before this
                // change: `class C : IComparable[List[C]]` was refused with
                // `GS0152` on both halves of this predicate, while the flat
                // `[T IComparable[T]]` bound. `SubstituteSelfReference` is the SAME
                // helper the symbolic half calls, so the two halves keep answering
                // the same question.
                let expectedName string? = if !constraintArgs.IsDefaultOrEmpty {
                    (
                        if constraintArgs[i] is TypeParameterSymbol cArgTp && object.ReferenceEquals(cArgTp, tp) {
                            typeArgClr.FullName
                        } else {
                            if MetadataTypeSymbolQueries.TryGetFullName(
                                SubstituteSelfReference(constraintArgs[i], tp, typeArgument),
                                out var subFullName
                            ) {
                                subFullName
                            } else {
                                nil
                            }
                        }
                    )
                } else {
                    constraintClrArgs[i].FullName
                }
                if expectedName == nil ||
                    !string.Equals(candidateArgs[i].FullName, expectedName, StringComparison.Ordinal) {
                    return false
                }
            }
            return true
        }

        /// Review finding (#4124): replaces every occurrence of the constrained
        /// parameter [`tp`](paramref) inside [`expected`](paramref) with
        /// the type argument it stands for, at ANY depth.
        /// @remarks The flat shape `[T IComparable[T]]` was closed by comparing
        /// the whole argument against [`tp`](paramref). That misses the
        /// NESTED shape `[T IComparable[List[T]]]`, where the argument is
        /// `List[T]` and never equals [`tp`](paramref) — so
        /// `class C : IComparable[List[C]]` was refused with `GS0152`,
        /// the same false-rejection class #4124 is about, one level down.
        /// Measured red on this branch's parent `b4478875` AND on both halves
        /// of this predicate before this change.
        ///
        /// Both halves call this, deliberately: the reflective half compares
        /// CLR full names and the symbolic half compares symbols, but they must
        /// agree on WHAT the expected argument is, or a type answers one way with
        /// a CLR type and the other way without. On any failure to construct the
        /// substituted type — a cross-reflection-context
        /// `MakeGenericType` is the realistic one — the pre-existing
        /// unsubstituted argument is returned, which is exactly the behaviour
        /// before this change.
        /// @param expected The constraint's declared type argument.
        /// @param tp The constrained parameter, or `null`.
        /// @param typeArgument The argument it stands for, or `null`.
        /// @returns The argument with the self-reference substituted.
        internal func SubstituteSelfReference(
            expected TypeSymbol,
            tp TypeParameterSymbol?,
            typeArgument TypeSymbol?
        ) TypeSymbol {
            if tp == nil || typeArgument == nil || !TypeSymbol.ContainsTypeParameter(expected) {
                return expected
            }
            if object.ReferenceEquals(expected, tp) {
                return typeArgument
            }
            try {
                return SubstituteType(expected, Dictionary[TypeParameterSymbol, TypeSymbol]{[tp] = typeArgument})
            } catch (Exception) {
                return expected
            }
        }

        // Issue #4744: substitutes the constrained parameter and any resolved
        // sibling or owner type arguments into a declared constraint type.
        private func SubstituteConstraintType(
            constraint TypeSymbol,
            tp TypeParameterSymbol?,
            typeArgument TypeSymbol?,
            substitution IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) TypeSymbol {
            if !TypeSymbol.ContainsTypeParameter(constraint) &&
                !(
                    constraint is (StructSymbol or InterfaceSymbol) &&
                        !StructSymbol.CollectEnclosingTypeParameters(constraint).IsDefaultOrEmpty
                ) {
                return constraint
            }
            let subst = Dictionary[TypeParameterSymbol, TypeSymbol]()
            if substitution != nil {
                for pair in substitution {
                    if pair.Key != nil && pair.Value != nil {
                        subst[pair.Key] = pair.Value
                    }
                }
            }
            if tp != nil && typeArgument != nil && !subst.ContainsKey(tp) {
                subst[tp] = typeArgument
            }
            if subst.Count == 0 {
                return constraint
            }
            try {
                return SubstituteType(constraint, subst)
            } catch (Exception) {
                return constraint
            }
        }

        internal func IsComparable(type TypeSymbol) bool {
            if type == TypeSymbol.Int32 || type == TypeSymbol.String || type == TypeSymbol.Bool {
                return true
            }
            if type.TryGetStatedNullableUnderlying(out var underlying) {
                return IsComparable(underlying)
            }
            if type is StructSymbol s && s.IsData {
                return true
            }
            if type is TypeParameterSymbol tp {
                return tp.Constraint == TypeParameterConstraint.Comparable
            }
            return false
        }

        internal func DescribeConstraint(tp TypeParameterSymbol) string {
            // ADR-0097 / issue #775: include the flag-style constraints in the
            // human-readable description so diagnostics are unambiguous.
            let flags = List[string]()
            if tp.InterfaceConstraint != nil {
                let ifaceType TypeSymbol = if tp.HasNullableInterfaceConstraint {
                    NullableTypeSymbol.Get(tp.InterfaceConstraint!!)
                } else {
                    tp.InterfaceConstraint!!
                }
                flags.Add(SymbolDisplay.ToTypeDisplayString(ifaceType))
            }
            if tp.ClrInterfaceConstraint != nil {
                flags.Add(SymbolDisplay.ToTypeDisplayString(tp.ClrInterfaceConstraint!!))
            }
            if tp.EffectiveClassConstraint != nil {
                flags.Add(SymbolDisplay.ToTypeDisplayString(tp.EffectiveClassConstraint!!))
            }
            // Issue #4043: a dependent bound reads as the NAME of the bounding type
            // parameter — `TBase`, not whatever it happened to be substituted with
            // at this call. That is what the author wrote and what C# names in
            // CS0311, and it stays stable across call sites.
            if tp.TypeParameterBound != nil {
                flags.Add(tp.TypeParameterBound!!.Name)
            }
            if tp.Constraint == TypeParameterConstraint.Comparable {
                flags.Add("comparable")
            }
            if tp.HasReferenceTypeConstraint {
                flags.Add(if tp.HasNullableReferenceTypeConstraint { "class?" } else { "class" })
            }
            if tp.HasNotNullConstraint {
                flags.Add("notnull")
            }
            if tp.HasValueTypeConstraint && !tp.HasUnmanagedConstraint {
                flags.Add("struct")
            }
            if tp.HasUnmanagedConstraint {
                flags.Add("unmanaged")
            }
            if tp.HasDefaultConstructorConstraint && !tp.HasValueTypeConstraint {
                flags.Add("new()")
            }
            if flags.Count == 0 {
                return "any"
            }
            return string.Join(" ", flags)
        }

        /// Picks or synthesizes the entry-point function symbol for the compilation
        /// per the rules in design/Gsharp-design-v0.1.md (C#-9-style top-level
        /// statements). Reports diagnostics for ambiguity.
        private func ResolveEntryPoint(
            binder Binder,
            functions ImmutableArray[FunctionSymbol],
            structs ImmutableArray[StructSymbol],
            globalStatements []GlobalStatementSyntax,
            syntaxTrees ImmutableArray[SyntaxTree],
            entryPointPackage PackageSymbol,
            synthesizedEntryPoint FunctionSymbol?
        ) FunctionSymbol? {
            let explicitMain = GetEntryPointCandidates(functions, structs).FirstOrDefault(
                (function FunctionSymbol) -> function.Name == "Main"
            )
            let hasTopLevel = globalStatements.Length > 0
            if hasTopLevel {
                // Top-level statements must live in exactly one *package*. Multiple
                // files within the same package may collectively contribute top-level
                // statements (matching the C# "one Program type per assembly" rule
                // relaxed to packages).
                let packagesWithTopLevel = syntaxTrees
                    .Where((st SyntaxTree) -> st.Root.Members.OfType[GlobalStatementSyntax]().Any())
                    .Select(
                        (st SyntaxTree) -> {
                            let pkgSyntax PackageSyntax? = st.Root.Members.OfType[PackageSyntax]().FirstOrDefault()
                            return if pkgSyntax != nil {
                                string.Concat(pkgSyntax.IdentifiersWithDots.Select((t SyntaxToken) -> t.ValueText))
                            } else {
                                "Default"
                            }
                        }
                    )
                    .Distinct(StringComparer.Ordinal)
                    .ToArray()
                if packagesWithTopLevel.Length > 1 {
                    for tree in syntaxTrees.Where(
                        (st SyntaxTree) -> st.Root.Members.OfType[GlobalStatementSyntax]().Any()
                    ) {
                        let first = tree.Root.Members.OfType[GlobalStatementSyntax]().First()
                        binder.Diagnostics.ReportMultipleTopLevelFiles(first.Statement.Location)
                    }
                }
                if explicitMain != nil {
                    // An explicit entry point has a source declaration.
                    binder.Diagnostics.ReportTopLevelStatementsConflictWithMain(
                        Invariant
                            .Required(
                                explicitMain.Declaration,
                                "a user-declared Main function has a source declaration",
                                expression: "explicitMain.Declaration"
                            )
                            .Identifier
                            .Location
                    )
                }
                // ADR-0066 D1: the synthesized entry-point symbol (with its
                // `args string[]` parameter) is constructed up front in
                // BindGlobalScope so that TLS can be bound through a
                // function-scoped Binder; here we just return that symbol.
                return synthesizedEntryPoint
            }
            return explicitMain
        }

        /// Gets package functions followed by shared class methods, then shared struct methods.
        internal func GetEntryPointCandidates(
            functions ImmutableArray[FunctionSymbol],
            structs ImmutableArray[StructSymbol]
        ) IEnumerable[FunctionSymbol] -> if structs.IsDefaultOrEmpty {
            functions
        } else {
            functions.Concat(
                structs
                    .Where((symbol StructSymbol) -> !symbol.StaticMethods.IsDefaultOrEmpty)
                    .OrderByDescending((symbol StructSymbol) -> symbol.IsClass)
                    .SelectMany((symbol StructSymbol) -> symbol.StaticMethods.AsEnumerable())
            )
        }

        private func ResolveEntryPointPackage(
            packageByTree Dictionary[SyntaxTree, PackageSymbol],
            globalStatements []GlobalStatementSyntax,
            functions ImmutableArray[FunctionSymbol],
            packagesInOrder ImmutableArray[PackageSymbol].Builder
        ) PackageSymbol {
            if globalStatements.Length > 0 {
                return packageByTree[globalStatements[0].SyntaxTree]
            }
            let explicitMain = functions.FirstOrDefault((f FunctionSymbol) -> f.Name == "Main")
            if explicitMain?.Package != nil {
                return explicitMain.Package
            }
            return if packagesInOrder.Count > 0 {
                packagesInOrder[0]
            } else {
                PackageSymbol("Default", declaration: nil)
            }
        }

        /// Attaches authored documentation from a G# doc comment to a symbol (ADR-0057 §7/§8).
        /// Parses the block text from the syntax tree side-table and calls (cref:Symbol.SetDocumentation).
        /// @param symbol The symbol that should receive the parsed documentation.
        /// @param syntax The syntax node whose attached doc-comment text is being attached.
        internal func AttachDocumentation(symbol Symbol, syntax SyntaxNode?) {
            var syntax = syntax
            // ADR-0192: a type declaring a partial method binds through a copy of
            // its declaration, which the tree's doc table never indexed.
            if syntax is StructDeclarationSyntax{DocumentationSource: {} documentationSource} {
                syntax = documentationSource
            } else if syntax is InterfaceDeclarationSyntax{DocumentationSource: {} interfaceDocumentationSource} {
                syntax = interfaceDocumentationSource
            }
            // ADR-0192 / Copilot review round 7: a merged partial method's own
            // node is a NEW SyntaxNode PartialMethodMerger builds — never
            // present in either original part's tree at the point
            // DocumentationAttacher indexed it by reference. Looking it up
            // directly therefore always misses, silently dropping every `///`
            // comment on a cross-file partial method. Prefer the DECLARING
            // part — the public signature authors naturally write `///` on,
            // matching §C's annotation-union convention (declaring part first).
            if syntax is FunctionDeclarationSyntax{DeclaringPart: {} declaringPart} {
                let declaringDocText string? = declaringPart.SyntaxTree?.GetDocumentation(declaringPart)
                if declaringDocText != nil {
                    let declaringDoc DocumentationComment? = GSharpDocumentationParser.Parse(declaringDocText)
                    if declaringDoc != nil {
                        symbol.SetDocumentation(declaringDoc)
                        return
                    }
                }
                // Copilot review round 8: the declaring part carried none — the
                // round-7 fallback to the ordinary lookup below on `syntax`
                // itself could never have recovered a comment written ONLY on
                // the implementing part, because `syntax` (the merged node) is
                // ALSO never indexed by DocumentationAttacher, same as the
                // declaring part above. ImplementingPart is the one original
                // node the merged node doesn't already carry an identity link
                // to, so it needs its own explicit lookup here.
                if syntax is FunctionDeclarationSyntax{ImplementingPart: {} implementingPart} {
                    let implementingDocText string? = implementingPart.SyntaxTree?.GetDocumentation(implementingPart)
                    if implementingDocText != nil {
                        let implementingDoc DocumentationComment? = GSharpDocumentationParser.Parse(implementingDocText)
                        if implementingDoc != nil {
                            symbol.SetDocumentation(implementingDoc)
                            return
                        }
                    }
                }
                // Neither part carried a doc comment. The ordinary lookup below
                // on `syntax` itself is provably unreachable for a merged node
                // (it was never indexed either), but is left in place because
                // it is still the correct — and only — path for every NON-merged
                // declaration this same method is called for.
            }
            let docText string? = syntax?.SyntaxTree?.GetDocumentation(syntax!!)
            if docText == nil {
                return
            }
            let doc DocumentationComment? = GSharpDocumentationParser.Parse(docText)
            if doc != nil {
                symbol.SetDocumentation(doc)
            }
        }
    }
}
