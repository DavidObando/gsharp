// <copyright file="BoundFunctionLiteralExpression.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System.Collections.Immutable
import System.Linq

/// A bound function literal (Phase 4.7). Holds a synthesized
/// (cref:FunctionSymbol) together with the bound body. The set of
/// captured outer variables is recorded so the evaluator can snapshot them
/// when the literal is evaluated to a runtime closure value.
class BoundFunctionLiteralExpression : BoundExpression {
    init(
        syntax SyntaxNode?,
        function FunctionSymbol,
        type FunctionTypeSymbol,
        body BoundBlockStatement,
        capturedVariables ImmutableArray[VariableSymbol]
    ) : base(syntax) {
        Function = function
        function.IsFunctionLiteral = true
        FunctionType = type
        Body = body
        CapturedVariables = capturedVariables
    }

    prop Function FunctionSymbol {
        get;
    }

    prop FunctionType FunctionTypeSymbol {
        get;
    }

    prop Body BoundBlockStatement {
        get;
    }

    /// Gets the set of outer variables this literal reads or writes. The
    /// setter is internal: issue #4221's transitive-capture reconciliation
    /// ((cref:LambdaBinder.ReconcileGenericLocalFunctionGroupCaptures))
    /// widens this set after initial binding when a generic local function
    /// calls a sibling that itself captures outer state, so the caller's
    /// synthesized environment ends up with a field for every variable any
    /// callee it directly invokes will need at the call site.
    prop CapturedVariables ImmutableArray[VariableSymbol] {
        get;
        internal set;
    }

    override prop Type TypeSymbol -> FunctionType
    override prop Kind BoundNodeKind -> BoundNodeKind.FunctionLiteralExpression

    /// Gets or sets the analysis body produced by (cref:BodyFacts.LowerLambdaBody).
    /// Rewritten literals have a new body and start with an empty slot.
    internal prop LoweredBody BoundBlockStatement?

    /// Gets or sets whether this literal was pre-bound under an expression-tree candidate exemption and must be
    /// revalidated if a runtime delegate overload is selected.
    internal prop DeferredExpressionTreeReturnValidation bool

    // Only the natural bind of this body can prove that its returns need no target.
    internal prop HasTargetIndependentNilReturns bool

    // Arrow lambdas bind their body with a provisional function symbol.
    internal prop BodyBindingFunction FunctionSymbol?

    /// Gets or sets the enclosing method/type type parameter this GENERIC
    /// local-function literal (`let Name[T, ...] = func ...`)
    /// referenced in its own signature, an own type-parameter constraint, or
    /// its body, cached at the literal's own bind time (see
    /// (cref:LambdaBinder.PrepareGenericLocalFunctionDeclaration)).
    /// Null for every literal outside that gate's scope. Issue #4223/#4221
    /// merge follow-up: the gate rejects this combination only when the
    /// literal ALSO captures outer state (issue #4221/#4252's capturing
    /// generic-local-function path has not been extended to carry an extra
    /// enclosing type parameter the way the zero-capture path has); but
    /// (cref:CapturedVariables) can be widened AFTER that initial
    /// check, by (cref:LambdaBinder.ReconcileGenericLocalFunctionGroupCaptures),
    /// for a forward reference to, or a call cycle with, a sibling that
    /// captures outer state. Caching the offender here lets that later
    /// widening re-evaluate the exclusion instead of silently letting an
    /// unsupported shape reach the emitter.
    internal prop EnclosingTypeParameterOffender TypeParameterSymbol?

    /// Gets or sets the site to report (cref:EnclosingTypeParameterOffender)
    /// against, valid whenever that property is non-null.
    internal prop EnclosingTypeParameterOffenderLocation TextLocation

    /// Gets or sets a value indicating whether this direct-call local function
    /// requires its lexical owner's access/generic domain (see
    /// (cref:LambdaBinder.PrepareGenericLocalFunctionDeclaration)).
    internal prop RequiresLexicalOwner bool

    /// Gets or sets a value indicating whether the "local function cannot
    /// reference enclosing type parameter" diagnostic has already been
    /// reported for this literal, so a later re-check (after
    /// (cref:CapturedVariables) widens) does not report it a second
    /// time.
    internal prop EnclosingTypeParameterDiagnosticReported bool

    /// Gets the reference-type receiver expression bound as argument 0 of a
    /// closed static method-group adapter, or `null` for an ordinary literal.
    internal prop ClosedFirstArgument BoundExpression? {
        get;
        init;
    }

    /// Gets a value indicating whether (cref:ClosedFirstArgument) is a raw
    /// inner CLR delegate that must be interned via the per-assembly
    /// weak-table delegate interner so equal runtime `(target, method)` pairs
    /// produce equal adapted delegates across class/interface/override views.
    internal prop InternClosedFirstArgument bool {
        get;
        init;
    }

    /// Gets a deterministic compilation-wide key for deduplicating identical
    /// zero-capture method-group adapters so repeated conversions of the same
    /// method preserve delegate equality and event unsubscription.
    internal prop CanonicalAdapterKey string? {
        get;
        init;
    }

    /// Gets the ordered enclosing method type parameters referenced at this
    /// call site when (cref:CanonicalAdapterKey) deduplicates a promoted
    /// generic adapter across methods.
    internal prop CanonicalAdapterMethodTypeArguments ImmutableArray[TypeParameterSymbol] {
        get;
        init;
    }

    /// Gets the runtime adaptation contract key used by
    /// `<GSharp_DelegateInterner>::InternAdapted` so equivalent closed generic
    /// and concrete CLR method-group adapters share runtime delegate identity
    /// while adapters with distinct nil-check contracts stay separate.
    internal prop RuntimeInternContractKey string? {
        get;
        init;
    }

    /// Gets the resolved static CLR method whose runtime `MethodInfo` supplies
    /// the identity key for `<GSharp_DelegateInterner>::InternAdapted` when a
    /// static method-group adapter has a generic owner or generic method args.
    internal prop RuntimeInternStaticMethod System.Reflection.MethodInfo? {
        get;
        init;
    }

    /// Gets the symbolic declaring owner associated with
    /// (cref:RuntimeInternStaticMethod), or `null` when non-generic.
    internal prop RuntimeInternStaticOwner TypeSymbol? {
        get;
        init;
    }

    /// Gets the symbolic method type arguments associated with
    /// (cref:RuntimeInternStaticMethod).
    internal prop RuntimeInternStaticMethodTypeArguments ImmutableArray[TypeSymbol?] {
        get;
        init;
    }

    /// Rebuilds this literal with rewritten body, capture list, or closed
    /// first argument while preserving all adapter and binder metadata.
    internal func WithRewritten(
        body BoundBlockStatement,
        capturedVariables ImmutableArray[VariableSymbol],
        closedFirstArgument BoundExpression?
    ) BoundFunctionLiteralExpression {
        if object.ReferenceEquals(body, Body) &&
            capturedVariables.SequenceEqual(CapturedVariables) &&
            object.ReferenceEquals(closedFirstArgument, ClosedFirstArgument) {
            return this
        }
        return BoundFunctionLiteralExpression(Syntax, Function, FunctionType, body, capturedVariables){
            ClosedFirstArgument = closedFirstArgument,
            InternClosedFirstArgument = InternClosedFirstArgument,
            CanonicalAdapterKey = CanonicalAdapterKey,
            CanonicalAdapterMethodTypeArguments = CanonicalAdapterMethodTypeArguments,
            RuntimeInternContractKey = RuntimeInternContractKey,
            RuntimeInternStaticMethod = RuntimeInternStaticMethod,
            RuntimeInternStaticOwner = RuntimeInternStaticOwner,
            RuntimeInternStaticMethodTypeArguments = RuntimeInternStaticMethodTypeArguments,
            LoweredBody = if object.ReferenceEquals(body, Body) { LoweredBody } else { default(BoundBlockStatement?) },
            DeferredExpressionTreeReturnValidation = DeferredExpressionTreeReturnValidation,
            EnclosingTypeParameterOffender = EnclosingTypeParameterOffender,
            EnclosingTypeParameterOffenderLocation = EnclosingTypeParameterOffenderLocation,
            RequiresLexicalOwner = RequiresLexicalOwner,
            EnclosingTypeParameterDiagnosticReported = EnclosingTypeParameterDiagnosticReported
        }
    }

    /// Rebuilds this literal with materialized fork-view symbols, types, and body
    /// while preserving all adapter and binder metadata (#6442).
    internal func WithMaterialized(
        function FunctionSymbol,
        functionType FunctionTypeSymbol,
        body BoundBlockStatement,
        capturedVariables ImmutableArray[VariableSymbol],
        closedFirstArgument BoundExpression?,
        runtimeInternStaticOwner TypeSymbol?,
        runtimeInternStaticMethodTypeArguments ImmutableArray[TypeSymbol?]
    ) BoundFunctionLiteralExpression -> BoundFunctionLiteralExpression(
        Syntax,
        function,
        functionType,
        body,
        capturedVariables
    ){
        ClosedFirstArgument = closedFirstArgument,
        InternClosedFirstArgument = InternClosedFirstArgument,
        CanonicalAdapterKey = CanonicalAdapterKey,
        CanonicalAdapterMethodTypeArguments = CanonicalAdapterMethodTypeArguments,
        RuntimeInternContractKey = RuntimeInternContractKey,
        RuntimeInternStaticMethod = RuntimeInternStaticMethod,
        RuntimeInternStaticOwner = runtimeInternStaticOwner,
        RuntimeInternStaticMethodTypeArguments = runtimeInternStaticMethodTypeArguments,
        LoweredBody = if object.ReferenceEquals(body, Body) { LoweredBody } else { default(BoundBlockStatement?) },
        DeferredExpressionTreeReturnValidation = DeferredExpressionTreeReturnValidation,
        EnclosingTypeParameterOffender = EnclosingTypeParameterOffender,
        EnclosingTypeParameterOffenderLocation = EnclosingTypeParameterOffenderLocation,
        RequiresLexicalOwner = RequiresLexicalOwner,
        EnclosingTypeParameterDiagnosticReported = EnclosingTypeParameterDiagnosticReported
    }
}
