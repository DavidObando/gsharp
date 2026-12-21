// <copyright file="SideEffectSpiller.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Lowering

import BindingBinder = GSharp.Core.CodeAnalysis.Binding.Binder
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection

/// Issue #452: a general lowering pass that spills side-effecting
/// sub-expressions into fresh temp locals at every bound-tree context
/// that would otherwise re-emit the sub-expression more than once.
/// @remarks Side-effect duplication has been a recurring class of emit bugs:
/// short-circuit operators (P0-1), array / map / CLR-indexer
/// assignments (P1-1), user and CLR property assignments (P1-2), and
/// ref-local hoisting across `await` boundaries (P1-12) all had
/// emit-site bugs where a sub-expression with observable side effects
/// (a counter increment, a `Console.Write`, a property getter that
/// mutates state) fired twice instead of once. Each was patched at the
/// emit site; this pass closes the door on the entire bug class by
/// guaranteeing that the bound tree the emitter sees never contains a
/// side-effecting expression in a position that the emit pipeline
/// duplicates.
///
/// The pass runs once, after binding / interpolated-string lowering and
/// before the async / iterator state-machine rewriters and IL emission.
/// For each "duplicating context" (currently: assignments through an
/// array index, a CLR indexer, a user property, or a CLR property), it
/// inspects each sub-expression that the emit pipeline historically
/// re-emitted. When a sub-expression has observable side effects per
/// (cref:SideEffectAnalyzer.HasObservableSideEffect(BoundExpression)),
/// the entire assignment is rewritten into a
/// (cref:BoundBlockExpression) of the form:
///
/// ```
/// {
/// var $tmp0 = <side-effecting receiver / index>
/// var $tmp1 = <side-effecting value>
/// ...
/// <original assignment with $tmpN substituted in>
/// }
/// ```
///
/// The emit pipeline sees only (cref:BoundVariableExpression)
/// reads in the substituted positions, so any subsequent emit-site
/// duplication is a no-op (loading a local twice has no observable
/// effect). The pre-existing emit-site spill code (which dups the
/// stored value into a slot to recover the assignment expression's
/// result) remains as defense in depth.
///
/// The pass is intentionally additive: it only inserts wrappers and
/// never alters the meaning of existing expressions. Expressions that
/// are already side-effect-free (literals, variable reads, pure
/// arithmetic on pure operands) are left untouched, so the lowered
/// tree size grows only where duplication risk was real.
internal class SideEffectSpiller : NestedFunctionBodyRewriter {
    private var counter int32
    private var inQuotedExpressionTreeLambda bool
    private let tempPrefix string

    internal init(tempPrefix string) {
        this.tempPrefix = tempPrefix
    }

    protected override func RewriteExpression(node BoundExpression) BoundExpression {
        // Elided calls suppress operand evaluation; leave the complete call untouched.
        if node is BoundCallOperationExpression{IsElidedConditionalCall: true} {
            return node
        }
        return base.RewriteExpression(node)
    }

    protected override func RewriteConversionExpression(node BoundConversionExpression) BoundExpression {
        var expression = node.Expression
        while expression is BoundConversionExpression conversion {
            expression = conversion.Expression
        }
        if expression is BoundFunctionLiteralExpression && MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(
            node.Type,
            out _
        ) {
            let wasInQuotedExpressionTreeLambda = this.inQuotedExpressionTreeLambda
            this.inQuotedExpressionTreeLambda = true
            try {
                return base.RewriteConversionExpression(node)
            } finally {
                this.inQuotedExpressionTreeLambda = wasInQuotedExpressionTreeLambda
            }
        }
        return base.RewriteConversionExpression(node)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteStructLiteralExpression(node BoundStructLiteralExpression) BoundExpression {
        let type = node.StructType
        if node.IsZeroInitialization ||
            node.CopySource != nil ||
            node.CallsPrimaryConstructor ||
            !type.HasDeclaredPrimaryConstructor ||
            !type.NeedsSynthesizedValueStructDefaultCtor {
            return base.RewriteStructLiteralExpression(node)
        }
        // Primary parameters belong to the owning constructor, not the literal
        // site. Capture supplied values in lexical order before mapping them to
        // parameters; constructor-owned declaration expressions run only there.
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let supplied = Dictionary[FieldSymbol, BoundExpression]()
        let remaining = ImmutableArray.CreateBuilder[BoundFieldInitializer]()
        let primaryArguments = node.GetPrimaryConstructorArguments()
        let primaryFields = HashSet[FieldSymbol]()
        for argument in primaryArguments {
            primaryFields.Add(argument.Field)
        }
        for initializer in node.Initializers {
            if initializer.IsDeclarationInitializer {
                continue
            }
            var value = this.RewriteExpression(initializer.Value)
            let target FieldSymbol? = initializer.Field ?? initializer.Property?.BackingField
            if target != nil && primaryFields.Contains(target) {
                value = this.MaybeSpill(value, true, "primary", statements)
                supplied[target] = value
                continue
            }
            remaining.Add(initializer with { Value = value })
        }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](type.PrimaryConstructorParameters.Length)
        for argument in primaryArguments {
            // Omitted primary fields retain the composite literal's CLR zero.
            arguments.Add(
                (
                    if supplied.TryGetValue(argument.Field, out var value) {
                        value
                    } else {
                        argument.Value
                    }
                )
            )
        }
        let construction = BoundConstructorCallExpression(node.Syntax, type, arguments.MoveToImmutable())
        let receiver = cast[BoundVariableExpression](this.MaybeSpill(construction, true, "constructed", statements))
        for initializer in remaining {
            let assignment BoundExpression = if initializer.Field != nil {
                cast[BoundExpression](
                    BoundFieldAssignmentExpression(
                        node.Syntax,
                        receiver.Variable,
                        initializer.FieldDeclaringType ?? type,
                        initializer.Field,
                        initializer.Value
                    )
                )
            } else {
                cast[BoundExpression](
                    BoundPropertyAssignmentExpression(
                        node.Syntax,
                        receiver,
                        type,
                        Invariant.Required(
                            initializer.Property,
                            "a literal initializer has a field or property",
                            expression: "initializer.Property"
                        ),
                        initializer.Value
                    )
                )
            }
            statements.Add(BoundExpressionStatement(node.Syntax, assignment))
        }
        return BoundBlockExpression(node.Syntax, statements.ToImmutable(), receiver)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteFunctionPointerInvocationExpression(
        node BoundFunctionPointerInvocationExpression
    ) BoundExpression {
        let rewritten = cast[BoundFunctionPointerInvocationExpression](
            base.RewriteFunctionPointerInvocationExpression(node)
        )
        if rewritten.Arguments.IsDefaultOrEmpty {
            return rewritten
        }
        // `calli` requires arguments below the pointer on the IL stack, while
        // source order evaluates the pointer first. Capture it before arguments
        // so a member owner is evaluated exactly once at the correct point.
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let pointer = this.MaybeSpill(rewritten.Pointer, true, "fnptr", statements)
        let invocation = BoundFunctionPointerInvocationExpression(
            rewritten.Syntax,
            pointer,
            rewritten.Arguments,
            rewritten.FunctionPointerType
        )
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), invocation)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteIndexAssignmentExpression(node BoundIndexAssignmentExpression) BoundExpression {
        // Rewrite children first so any nested duplicating contexts inside
        // the index or value are themselves spilled bottom-up.
        let rewritten = cast[BoundIndexAssignmentExpression](base.RewriteIndexAssignmentExpression(node))
        let spillIndex = rewritten.Indices.Any(SideEffectAnalyzer.HasObservableSideEffect)
        let spillValue = SideEffectAnalyzer.HasObservableSideEffect(rewritten.Value)
        if !spillIndex && !spillValue {
            return rewritten
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var target = rewritten.TargetExpression ??
            BoundVariableExpression(rewritten.Syntax, BoundNodeForm.VariableTarget(rewritten))
        target = this.MaybeSpill(target, true, "coll", statements)
        let indices = ImmutableArray.CreateBuilder[BoundExpression](rewritten.Indices.Length)
        for candidate in rewritten.Indices {
            indices.Add(this.MaybeSpill(candidate, true, "idx", statements))
        }
        let rewrittenIndices = indices.MoveToImmutable()
        let value = this.MaybeSpill(rewritten.Value, spillValue, "val", statements)
        // Target and every index must be captured before value evaluation.
        // A later call can mutate even a previously pure variable or field
        // read, so spilling only effectful operands breaks left-to-right order.
        let assignment = BoundIndexAssignmentExpression.WithExpressionTarget(
            rewritten.Syntax,
            target,
            rewrittenIndices,
            value,
            rewritten.Type
        )
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), assignment)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteImportedInstanceCallExpression(
        node BoundImportedInstanceCallExpression
    ) BoundExpression {
        let rewritten = cast[BoundImportedInstanceCallExpression](base.RewriteImportedInstanceCallExpression(node))
        if !rewritten.IsConstrainedTypeParameterCall ||
            !HasObservableSideEffectArgument(rewritten.Arguments) ||
            !ShouldCaptureConstrainedCallReceiver(rewritten.Receiver, this.inQuotedExpressionTreeLambda) {
            return rewritten
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let capturedReceiver = this.CapturePropertyStorageReceiver(
            rewritten.Receiver,
            statements,
            captureComponents: true
        )
        let call = BoundImportedInstanceCallExpression(
            rewritten.Syntax,
            capturedReceiver,
            rewritten.Method,
            rewritten.SignatureReturnType,
            rewritten.Arguments,
            rewritten.ArgumentRefKinds,
            rewritten.TypeArgumentSymbols,
            rewritten.ConstrainedReceiverTypeParameter,
            rewritten.ConstrainedInterfaceType,
            rewritten.IsNonVirtualBaseCall
        ){
            NonVirtualBaseTargetType = rewritten.NonVirtualBaseTargetType,
            AssociatedProperty = rewritten.AssociatedProperty
        }
        rewritten.CopySignatureReturnTypeTo(call)
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), call)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteUserInstanceCallExpression(node BoundUserInstanceCallExpression) BoundExpression {
        let rewritten = cast[BoundUserInstanceCallExpression](base.RewriteUserInstanceCallExpression(node))
        if !rewritten.IsConstrainedTypeParameterCall ||
            !HasObservableSideEffectArgument(rewritten.Arguments) ||
            !ShouldCaptureConstrainedCallReceiver(rewritten.Receiver, this.inQuotedExpressionTreeLambda) {
            return rewritten
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let capturedReceiver = this.CapturePropertyStorageReceiver(
            rewritten.Receiver,
            statements,
            captureComponents: true
        )
        let call = BoundUserInstanceCallExpression(
            rewritten.Syntax,
            capturedReceiver,
            rewritten.Method,
            rewritten.Arguments,
            rewritten.Type,
            rewritten.ConstrainedReceiverTypeParameter,
            rewritten.ConstrainedInterfaceType
        ){MethodTypeArguments = rewritten.MethodTypeArguments}
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), call)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteClrIndexExpression(node BoundClrIndexExpression) BoundExpression {
        let rewritten = cast[BoundClrIndexExpression](base.RewriteClrIndexExpression(node))
        if !rewritten.IsConstrainedTypeParameterAccess ||
            !HasObservableSideEffectArgument(rewritten.Arguments) ||
            !ShouldCaptureConstrainedCallReceiver(rewritten.Target, this.inQuotedExpressionTreeLambda) {
            return rewritten
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let capturedTarget = this.CapturePropertyStorageReceiver(rewritten.Target, statements, captureComponents: true)
        let index = BoundClrIndexExpression(
            rewritten.Syntax,
            capturedTarget,
            rewritten.Indexer,
            rewritten.Arguments,
            rewritten.Type,
            rewritten.ConstrainedReceiverTypeParameter,
            rewritten.ConstrainedInterfaceType
        )
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), index)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteClrIndexAssignmentExpression(
        node BoundClrIndexAssignmentExpression
    ) BoundExpression {
        let rewritten = cast[BoundClrIndexAssignmentExpression](base.RewriteClrIndexAssignmentExpression(node))
        var anyArgSideEffect = false
        for var i = 0; i < rewritten.Arguments.Length && !anyArgSideEffect; i++ {
            anyArgSideEffect = SideEffectAnalyzer.HasObservableSideEffect(rewritten.Arguments[i])
        }
        let spillValue = SideEffectAnalyzer.HasObservableSideEffect(rewritten.Value)
        if !anyArgSideEffect && !spillValue {
            return rewritten
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var targetExpression = rewritten.TargetExpression
        if rewritten.IsConstrainedTypeParameterAccess {
            let candidateTarget = targetExpression ??
                BoundVariableExpression(nil, BoundNodeForm.VariableTarget(rewritten))
            if ShouldCaptureConstrainedCallReceiver(candidateTarget, this.inQuotedExpressionTreeLambda) {
                targetExpression = this.CapturePropertyStorageReceiver(
                    candidateTarget,
                    statements,
                    captureComponents: true
                )
            }
        }
        let argsBuilder = ImmutableArray.CreateBuilder[BoundExpression](rewritten.Arguments.Length)
        for var i = 0; i < rewritten.Arguments.Length; i++ {
            let arg = rewritten.Arguments[i]
            let spilled = this.MaybeSpill(arg, SideEffectAnalyzer.HasObservableSideEffect(arg), "arg$i", statements)
            argsBuilder.Add(spilled)
        }
        let value = this.MaybeSpill(rewritten.Value, spillValue, "val", statements)
        // Same form preservation as the slice/array path above.
        let assignment = if targetExpression != nil {
            BoundClrIndexAssignmentExpression.WithExpressionTarget(
                rewritten.Syntax,
                targetExpression,
                rewritten.Indexer,
                argsBuilder.ToImmutable(),
                value,
                rewritten.Type,
                rewritten.ConstrainedReceiverTypeParameter,
                rewritten.ConstrainedInterfaceType
            )
        } else {
            BoundClrIndexAssignmentExpression(
                rewritten.Syntax,
                BoundNodeForm.VariableTarget(rewritten),
                rewritten.Indexer,
                argsBuilder.ToImmutable(),
                value,
                rewritten.Type,
                rewritten.ConstrainedReceiverTypeParameter,
                rewritten.ConstrainedInterfaceType
            )
        }
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), assignment)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewritePropertyAssignmentExpression(
        node BoundPropertyAssignmentExpression
    ) BoundExpression {
        let rewritten = cast[BoundPropertyAssignmentExpression](base.RewritePropertyAssignmentExpression(node))
        // ADR-0156 Phase 2 (issue #3185): a prior-cell submission global (or
        // a field chain rooted at one) is pure, re-evaluable, addressable
        // storage — spilling it to a temp would silently redirect the write
        // into the copy. Issue #3292: the same holds for a value-typed
        // array/slice element chain (`ps[0]`, `qs[0].B2`): the emitter roots
        // the write at the element address (`ldelema`), so only the
        // side-effecting collection/index sub-expressions are spilled (see
        // SpillStorageReceiverParts), never the element value itself.
        var receiver = rewritten.Receiver
        let spillReceiver = receiver != nil &&
            !IsInPlaceStorageWriteReceiver(receiver) &&
            (
                SideEffectAnalyzer.HasObservableSideEffect(receiver) || BindingBinder.IsReferenceTypeForConstraint(
                    receiver.Type
                ) &&
                    !IsStableLocalRead(receiver) &&
                    SideEffectAnalyzer.HasObservableSideEffect(rewritten.Value)
            )
        var value = rewritten.Value
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if spillReceiver {
            receiver = this.MaybeSpill(
                Invariant.Required(
                    rewritten.Receiver,
                    "a spilled property assignment has a receiver",
                    expression: "rewritten.Receiver"
                ),
                true,
                "recv",
                statements
            )
            // Issue #1688: a compound assignment (`getObj().P += x`) lowers
            // to `assign(receiver, get(receiver) OP rhs)` — the SAME
            // receiver node appears both as the assignment's own receiver
            // and nested inside `value` as the read side. Spilling only
            // the copy above and leaving the nested read pointing at the
            // original (still side-effecting) receiver expression would
            // evaluate it a second time. Substitute every occurrence of
            // the shared receiver inside `value` with the freshly spilled
            // temp so both sides observe exactly one evaluation.
            value = ReceiverSubstitutionRewriter.Replace(
                value,
                Invariant.Required(
                    rewritten.Receiver,
                    "a spilled property assignment has a receiver",
                    expression: "rewritten.Receiver"
                ),
                Invariant.Required(
                    receiver,
                    "a spilled property assignment produces a receiver",
                    expression: "receiver"
                )
            )
        } else if rewritten.Receiver != nil && IsInPlaceStorageWriteReceiver(rewritten.Receiver) {
            // Capture the chain's components, never its stored value, and
            // substitute the rebuilt receiver on both sides of a compound write.
            receiver = this.CapturePropertyStorageReceiver(
                Invariant.Required(
                    rewritten.Receiver,
                    "an element write has a receiver",
                    expression: "rewritten.Receiver"
                ),
                statements,
                captureComponents: SideEffectAnalyzer.HasObservableSideEffect(value)
            )
            if !object.ReferenceEquals(receiver, rewritten.Receiver) {
                value = ReceiverSubstitutionRewriter.Replace(value, rewritten.Receiver!!, receiver)
            }
        }
        let spillValue = SideEffectAnalyzer.HasObservableSideEffect(value)
        if spillValue && !spillReceiver {
            this.ProbeStorageReceiver(receiver, statements)
        }
        if !spillReceiver && !spillValue && object.ReferenceEquals(receiver, rewritten.Receiver) {
            return rewritten
        }
        value = this.MaybeSpill(value, spillValue, "val", statements)
        let assignment = BoundPropertyAssignmentExpression(
            rewritten.Syntax,
            receiver,
            rewritten.StructType,
            rewritten.Property,
            value,
            rewritten.SubstitutedType,
            rewritten.InterfaceType
        )
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), assignment)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    protected override func RewriteClrPropertyAssignmentExpression(
        node BoundClrPropertyAssignmentExpression
    ) BoundExpression {
        let rewritten = cast[BoundClrPropertyAssignmentExpression](base.RewriteClrPropertyAssignmentExpression(node))
        // ADR-0156 Phase 2 (issue #3185): see RewritePropertyAssignmentExpression —
        // an addressable submission-global receiver chain must not be spilled.
        // Issue #3292: an addressable array/slice element chain likewise —
        // only its side-effecting collection/index parts are hoisted.
        // A static member write has no receiver at all (see the remarks on
        // BoundClrPropertyAssignmentExpression), so both spill decisions are
        // nested under one null test rather than repeating it.
        let original BoundExpression? = rewritten.Receiver
        let spillReceiver = original != nil &&
            !IsInPlaceStorageWriteReceiver(original) &&
            (
                SideEffectAnalyzer.HasObservableSideEffect(original) || BindingBinder.IsReferenceTypeForConstraint(
                    original.Type
                ) &&
                    !IsStableLocalRead(original) &&
                    SideEffectAnalyzer.HasObservableSideEffect(rewritten.Value)
            )
        var value = rewritten.Value
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var receiver = original
        if original != nil && spillReceiver {
            receiver = this.MaybeSpill(original, true, "recv", statements)
            // Issue #1688: same double-eval hazard as the user-property
            // path above, for CLR properties (`obj.ClrProp += x`).
            value = ReceiverSubstitutionRewriter.Replace(value, original, receiver)
        } else if original != nil && IsInPlaceStorageWriteReceiver(original) {
            // Once-only evaluation for the storage chain (see
            // RewritePropertyAssignmentExpression).
            receiver = this.CapturePropertyStorageReceiver(
                original,
                statements,
                captureComponents: SideEffectAnalyzer.HasObservableSideEffect(value)
            )
            if !object.ReferenceEquals(receiver, original) {
                value = ReceiverSubstitutionRewriter.Replace(value, original, receiver)
            }
        }
        let spillValue = SideEffectAnalyzer.HasObservableSideEffect(value)
        if spillValue && !spillReceiver {
            this.ProbeStorageReceiver(receiver, statements)
        }
        if !spillReceiver && !spillValue && object.ReferenceEquals(receiver, rewritten.Receiver) {
            return rewritten
        }
        value = this.MaybeSpill(value, spillValue, "val", statements)
        let assignment = BoundClrPropertyAssignmentExpression(
            rewritten.Syntax,
            receiver,
            rewritten.Member,
            value,
            rewritten.Type,
            rewritten.StaticContainerType,
            rewritten.ConstrainedReceiverTypeParameter,
            rewritten.ConstrainedInterfaceType
        )
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), assignment)
    }

    // GSA0005: The rebuild is reached only after `rewritten.ReceiverExpression == null`
    // returns, so this is the expression-receiver form: Receiver and
    // InterfaceType are null on this path by construction.
    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    @SuppressDiagnostic("GSA0005")
    protected override func RewriteFieldAssignmentExpression(node BoundFieldAssignmentExpression) BoundExpression {
        let rewritten = cast[BoundFieldAssignmentExpression](base.RewriteFieldAssignmentExpression(node))
        // Issue #3292: a struct-field write whose expression receiver is an
        // addressable array/slice element chain (`ps[i].X = v`,
        // `qs[i].B2.C op= v`) is emitted through the element address
        // (`ldelema` + `ldflda`…), and a compound form re-emits that chain
        // on both the read and write sides. Hoist any side-effecting
        // collection/index sub-expression into a temp and substitute the
        // rebuilt (pure) chain into both sides so each part is evaluated
        // exactly once. Class receivers and plain variable receivers keep
        // their existing emit-side handling.
        if rewritten.ReceiverExpression == nil || !IsInPlaceStorageWriteReceiver(rewritten.ReceiverExpression) {
            return rewritten
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let receiver = this.SpillStorageReceiverParts(rewritten.ReceiverExpression!!, statements)
        if object.ReferenceEquals(receiver, rewritten.ReceiverExpression) {
            return rewritten
        }
        let value = ReceiverSubstitutionRewriter.Replace(rewritten.Value, rewritten.ReceiverExpression!!, receiver)
        let assignment = BoundFieldAssignmentExpression.WithExpressionReceiver(
            rewritten.Syntax,
            receiver,
            BoundNodeForm.DeclaringType(rewritten),
            rewritten.Field,
            value,
            rewritten.ResultType
        )
        return BoundBlockExpression(rewritten.Syntax, statements.ToImmutable(), assignment)
    }

    protected override func RewriteIndirectAssignmentExpression(
        node BoundIndirectAssignmentExpression
    ) BoundExpression {
        if !(
            node.Pointer is BoundAddressOfExpression{
                Operand: BoundTupleElementAccessExpression originalTuple,
                IsUnmanaged: false
            } address
        ) ||
            !IsInPlaceStorageWriteReceiver(originalTuple.Receiver) {
            return base.RewriteIndirectAssignmentExpression(node)
        }
        let rewrittenReceiver = this.RewriteExpression(originalTuple.Receiver)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let capturedReceiver = this.CapturePropertyStorageReceiver(
            rewrittenReceiver,
            statements,
            captureComponents: true
        )
        var value = if !object.ReferenceEquals(capturedReceiver, originalTuple.Receiver) {
            ReceiverSubstitutionRewriter.Replace(node.Value, originalTuple.Receiver, capturedReceiver)
        } else {
            node.Value
        }
        value = this.RewriteExpression(value)
        let spillValue = SideEffectAnalyzer.HasObservableSideEffect(value)
        if spillValue {
            this.ProbeStorageReceiver(capturedReceiver, statements)
            value = this.MaybeSpill(value, true, "val", statements)
        }
        let capturedTuple = if object.ReferenceEquals(capturedReceiver, originalTuple.Receiver) {
            originalTuple
        } else {
            BoundTupleElementAccessExpression(
                originalTuple.Syntax,
                capturedReceiver,
                originalTuple.TupleType,
                originalTuple.Index
            )
        }
        if !spillValue && statements.Count == 0 && object.ReferenceEquals(capturedTuple, originalTuple) &&
            object.ReferenceEquals(value, node.Value) {
            return node
        }
        let assignment = BoundIndirectAssignmentExpression(node.Syntax, address.Update(capturedTuple), value)
        return if statements.Count == 0 {
            assignment
        } else {
            BoundBlockExpression(node.Syntax, statements.ToImmutable(), assignment)
        }
    }

    internal func CapturePropertyStorageReceiver(
        receiver BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        captureComponents bool = false
    ) BoundExpression {
        if this.inQuotedExpressionTreeLambda {
            return receiver
        }
        if IsKnownReferenceTypeParameterReceiver(receiver) {
            return this.MaybeSpill(receiver, true, "recv", statements)
        }
        return CaptureRuntimeGenericStorageReceiver(
            this.SpillStorageReceiverParts(receiver, statements, captureComponents),
            receiver.Syntax,
            statements,
            (role string, isReadOnly bool, storageType TypeSymbol) ->
            LocalVariableSymbol("${this.tempPrefix}$role${this.counter++}", isReadOnly, storageType)
        )
    }

    internal func ProbeStorageReceiver(receiver BoundExpression?, statements ImmutableArray[BoundStatement].Builder) {
        if receiver != nil &&
            receiver is not BoundVariableExpression &&
            receiver is not BoundDereferenceExpression{Operand: BoundVariableExpression} &&
            IsInPlaceStorageWriteReceiver(receiver) {
            statements.Add(BoundExpressionStatement(nil, BoundAddressOfExpression(nil, receiver)))
        }
    }

    private func SpillNativeSliceElementOperand(
        operand BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        captureComponents bool
    ) BoundExpression {
        var current = operand
        while current is BoundBlockExpression block {
            for statement in block.Statements {
                statements.Add(statement)
            }
            current = block.Expression
        }
        let clrIndex = cast[BoundClrIndexExpression](current)
        let receiverLocation = if IsInPlaceStorageWriteReceiver(clrIndex.Target) {
            let captured = this.SpillStorageReceiverParts(clrIndex.Target, statements, captureComponents: true)
            this.ProbeStorageReceiver(captured, statements)
            captured
        } else {
            this.MaybeSpill(
                clrIndex.Target,
                !IsStableLocalRead(clrIndex.Target) &&
                    (captureComponents || SideEffectAnalyzer.HasObservableSideEffect(clrIndex.Target)),
                "coll",
                statements
            )
        }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](clrIndex.Arguments.Length)
        for argument in clrIndex.Arguments {
            let spilled = this.MaybeSpill(
                argument,
                captureComponents ||
                    (!IsStableLocalRead(argument) && argument is not BoundLiteralExpression) ||
                    SideEffectAnalyzer.HasObservableSideEffect(argument),
                "idx",
                statements
            )
            arguments.Add(spilled)
        }
        let target = this.MaybeSpill(receiverLocation, !IsStableLocalRead(receiverLocation), "coll", statements)
        return BoundClrIndexExpression(
            clrIndex.Syntax,
            target,
            clrIndex.Indexer,
            arguments.MoveToImmutable(),
            clrIndex.Type,
            clrIndex.ConstrainedReceiverTypeParameter,
            clrIndex.ConstrainedInterfaceType
        )
    }

    /// Rewrites an addressable receiver chain (see
    /// (cref:IsInPlaceStorageWriteReceiver)), hoisting each unstable reference
    /// owner or side-effecting collection/index sub-expression into a fresh temp
    /// local appended to [`statements`](paramref). The chain SHAPE is
    /// preserved so the emitter still
    /// recognises it as addressable; only the leaf value producers are
    /// replaced by pure variable reads. Returns the original instance when
    /// nothing needed spilling.
    /// @param receiver The element receiver chain to rewrite.
    /// @param statements The statement-list builder receiving temp declarations.
    /// @returns The rewritten (or original) receiver.
    private func SpillStorageReceiverParts(
        receiver BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        captureComponents bool = false
    ) BoundExpression {
        if IsOpaqueStorageReceiver(receiver) {
            let local = LocalVariableSymbol(
                "${this.tempPrefix}storage${this.counter++}",
                isReadOnly: false,
                receiver.Type,
                receiver.Syntax
            )
            return CaptureOpaqueStorageReceiver(receiver, receiver.Syntax, statements, local)
        }
        switch receiver {
            case {} wrapped when TryUnwrapPlatformOpenTypeParameterReceiver(
                wrapped,
                out var unwrapped,
                out _,
                out _,
                out _
            ) {
                let inner = this.SpillStorageReceiverParts(unwrapped, statements, captureComponents)
                if object.ReferenceEquals(inner, unwrapped) {
                    return wrapped
                }
                return if wrapped is BoundUnaryExpression unary {
                    cast[BoundExpression](
                        BoundUnaryExpression(unary.Syntax, unary.Op, inner, unary.IsChecked, unary.PlatformCheckMessage)
                    )
                } else {
                    let conv = cast[BoundConversionExpression](wrapped)
                    cast[BoundExpression](BoundConversionExpression(conv.Syntax, conv.Type, inner))
                }
            }
            case block is BoundBlockExpression {
                statements.AddRange(block.Statements)
                return this.SpillStorageReceiverParts(block.Expression, statements, captureComponents)
            }
            case conditional is BoundConditionalExpression {
                return this.SpillStorageReceiverParts(
                    BoundDereferenceExpression(
                        conditional.Syntax,
                        BoundConditionalAddressExpression(
                            conditional.Syntax,
                            conditional.Condition,
                            conditional.WhenTrue,
                            conditional.WhenFalse,
                            conditional.Type
                        )
                    ),
                    statements,
                    captureComponents
                )
            }
            case BoundDereferenceExpression{Operand: BoundAddressOfExpression address} {
                return this.SpillStorageReceiverParts(address.Operand, statements, captureComponents: true)
            }
            case BoundDereferenceExpression{Operand: BoundBlockExpression block} dereference {
                statements.AddRange(block.Statements)
                return this.SpillStorageReceiverParts(
                    BoundDereferenceExpression(dereference.Syntax, block.Expression),
                    statements,
                    captureComponents: true
                )
            }
            case BoundDereferenceExpression{Operand: BoundConditionalExpression conditional} dereference {
                return this.SpillStorageReceiverParts(
                    BoundDereferenceExpression(
                        dereference.Syntax,
                        BoundConditionalAddressExpression(
                            conditional.Syntax,
                            conditional.Condition,
                            BoundDereferenceExpression(conditional.WhenTrue.Syntax, conditional.WhenTrue),
                            BoundDereferenceExpression(conditional.WhenFalse.Syntax, conditional.WhenFalse),
                            dereference.Type
                        )
                    ),
                    statements,
                    captureComponents: true
                )
            }
            case dereference is BoundDereferenceExpression when IsNativeSliceElementOperand(dereference.Operand) {
                return BoundDereferenceExpression(
                    dereference.Syntax,
                    this.SpillNativeSliceElementOperand(dereference.Operand, statements, captureComponents)
                )
            }
            case tuple is BoundTupleElementAccessExpression {
                // Capture owners and indices before the RHS, without copying tuple storage.
                let owner = this.SpillStorageReceiverParts(tuple.Receiver, statements, captureComponents: true)
                return if object.ReferenceEquals(owner, tuple.Receiver) {
                    tuple
                } else {
                    BoundTupleElementAccessExpression(tuple.Syntax, owner, tuple.TupleType, tuple.Index)
                }
            }
            case dereference is BoundDereferenceExpression when dereference.Operand is BoundConditionalAddressExpression {
                let address = cast[BoundConditionalAddressExpression](dereference.Operand)
                let condition = this.MaybeSpill(
                    address.Condition,
                    !IsStableLocalRead(address.Condition),
                    "select",
                    statements
                )
                let trueStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                let whenTrue = this.SpillStorageReceiverParts(address.WhenTrueOperand, trueStatements, true)
                let falseStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                let whenFalse = this.SpillStorageReceiverParts(address.WhenFalseOperand, falseStatements, true)
                // Capture only the selected branch's components, never its address.
                if trueStatements.Count != 0 {
                    let skip = BoundLabel("${this.tempPrefix}skip${this.counter++}")
                    statements.Add(BoundConditionalGotoStatement(nil, skip, condition, jumpIfTrue: false))
                    statements.AddRange(trueStatements)
                    statements.Add(BoundLabelStatement(nil, skip))
                }
                if falseStatements.Count != 0 {
                    let skip = BoundLabel("${this.tempPrefix}skip${this.counter++}")
                    statements.Add(BoundConditionalGotoStatement(nil, skip, condition, jumpIfTrue: true))
                    statements.AddRange(falseStatements)
                    statements.Add(BoundLabelStatement(nil, skip))
                }
                if object.ReferenceEquals(condition, address.Condition) && object.ReferenceEquals(
                    whenTrue,
                    address.WhenTrueOperand
                ) &&
                    object.ReferenceEquals(whenFalse, address.WhenFalseOperand) &&
                    trueStatements.Count == 0 &&
                    falseStatements.Count == 0 {
                    return dereference
                }
                let captured = BoundConditionalAddressExpression(
                    address.Syntax,
                    condition,
                    whenTrue,
                    whenFalse,
                    address.PointeeType
                )
                return BoundDereferenceExpression(dereference.Syntax, captured)
            }
            case dereference is BoundDereferenceExpression when TypeSymbol.IsUnmanagedPointer(
                dereference.Operand.Type
            ) {
                let operand = this.MaybeSpill(
                    dereference.Operand,
                    !IsStableLocalRead(dereference.Operand) &&
                        (captureComponents || SideEffectAnalyzer.HasObservableSideEffect(dereference.Operand)),
                    "ptr",
                    statements
                )
                return if object.ReferenceEquals(operand, dereference.Operand) {
                    dereference
                } else {
                    BoundDereferenceExpression(dereference.Syntax, operand)
                }
            }
            case dereference is BoundDereferenceExpression when dereference.Operand.Type is ByRefTypeSymbol {
                if IsStableLocalRead(dereference.Operand) ||
                    !(captureComponents || SideEffectAnalyzer.HasObservableSideEffect(dereference.Operand)) {
                    return dereference
                }
                let local = LocalVariableSymbol(
                    "${this.tempPrefix}ptr${this.counter++}",
                    isReadOnly: true,
                    type: dereference.Operand.Type
                )
                statements.Add(
                    BoundVariableDeclaration(
                        dereference.Syntax,
                        local,
                        BoundAddressOfExpression(dereference.Syntax, dereference, unmanaged: false)
                    )
                )
                return BoundDereferenceExpression(
                    dereference.Syntax,
                    BoundVariableExpression(dereference.Syntax, local)
                )
            }
            case element is BoundIndexExpression {
                {
                    let target = this.MaybeSpill(
                        element.Target,
                        captureComponents || SideEffectAnalyzer.HasObservableSideEffect(element.Target),
                        "coll",
                        statements
                    )
                    let indices = ImmutableArray.CreateBuilder[BoundExpression](element.Indices.Length)
                    var changed = !object.ReferenceEquals(target, element.Target)
                    for candidate in element.Indices {
                        let index = this.MaybeSpill(
                            candidate,
                            captureComponents || SideEffectAnalyzer.HasObservableSideEffect(candidate),
                            "idx",
                            statements
                        )
                        indices.Add(index)
                        changed |= !object.ReferenceEquals(index, candidate)
                    }
                    if !changed {
                        return element
                    }
                    return BoundIndexExpression(element.Syntax, target, indices.MoveToImmutable(), element.Type)
                }
            }
            case fieldLink is BoundFieldAccessExpression when fieldLink.Receiver != nil {
                {
                    let owner = fieldLink.Receiver
                    let inner = if GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(owner.Type) {
                        this.MaybeSpill(owner, !IsStableLocalRead(owner), "owner", statements)
                    } else {
                        this.SpillStorageReceiverParts(owner, statements, captureComponents)
                    }
                    if object.ReferenceEquals(inner, fieldLink.Receiver) {
                        return fieldLink
                    }
                    return BoundFieldAccessExpression(
                        fieldLink.Syntax,
                        inner,
                        BoundNodeForm.DeclaringType(fieldLink),
                        fieldLink.Field,
                        fieldLink.SubstitutedType,
                        fieldLink.NarrowedType
                    )
                }
            }
            case clrLink is BoundClrPropertyAccessExpression when clrLink.Receiver != nil {
                {
                    let owner = clrLink.Receiver
                    let inner = if GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(owner.Type) {
                        this.MaybeSpill(owner, !IsStableLocalRead(owner), "owner", statements)
                    } else {
                        this.SpillStorageReceiverParts(owner, statements, captureComponents)
                    }
                    if object.ReferenceEquals(inner, clrLink.Receiver) {
                        return clrLink
                    }
                    return clrLink.WithReceiver(inner)
                }
            }
            default {
                return receiver
            }
        }
    }

    /// Optionally spills [`expression`](paramref) into a fresh local
    /// when [`shouldSpill`](paramref) is set, appending a
    /// (cref:BoundVariableDeclaration) to [`statements`](paramref)
    /// and returning a (cref:BoundVariableExpression) reading the
    /// new local. When [`shouldSpill`](paramref) is false the
    /// original expression is returned unchanged.
    /// @param expression The expression to potentially spill.
    /// @param shouldSpill Whether a spill is required.
    /// @param role A short identifier used in the temp name for readability.
    /// @param statements The statement-list builder to append the declaration to.
    /// @returns The expression to use in the rewritten position.
    private func MaybeSpill(
        expression BoundExpression,
        shouldSpill bool,
        role string,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundExpression {
        if !shouldSpill {
            return expression
        }
        if expression.Type == TypeSymbol.Never {
            statements.Add(BoundExpressionStatement(expression.Syntax, expression))
            return BoundThrowExpression(expression.Syntax, BoundLiteralExpression(expression.Syntax, value: nil))
        }
        let local = LocalVariableSymbol(
            "${this.tempPrefix}$role${this.counter++}",
            isReadOnly: true,
            type: expression.Type
        )
        statements.Add(BoundVariableDeclaration(expression.Syntax, local, expression))
        return BoundVariableExpression(expression.Syntax, local)
    }

    /// Issue #1688: rewrites a bound expression tree, replacing every
    /// reference-equal occurrence of a shared receiver node with a
    /// replacement expression (typically a read of the temp local it was
    /// just spilled into). Used to keep the nested read embedded in a
    /// compound assignment's `value` in sync with the receiver copy
    /// the assignment itself was rewritten to use.
    private class ReceiverSubstitutionRewriter : BoundTreeRewriter {
        private let target BoundExpression
        private let replacement BoundExpression

        private init(target BoundExpression, replacement BoundExpression) {
            this.target = target
            this.replacement = replacement
        }

        // Intercepting the single generic dispatch point (rather than each
        // Rewrite*AccessExpression override) means every parent-node
        // reconstruction still goes through the normal Rewrite* overrides,
        // which already know how to preserve NarrowedType / InterfaceType /
        // StaticContainerType — no risk of silently dropping a field here.
        protected override func RewriteExpression(node BoundExpression) BoundExpression {
            return if object.ReferenceEquals(node, this.target) {
                this.replacement
            } else {
                base.RewriteExpression(node)
            }
        }

        shared {
            func Replace(tree BoundExpression, target BoundExpression, replacement BoundExpression) BoundExpression {
                let rewriter = ReceiverSubstitutionRewriter(target, replacement)
                return rewriter.RewriteExpression(tree)
            }
        }
    }

    shared {
        internal func GetReceiverStorageView(receiver BoundExpression) BoundExpression -> switch receiver {
            case variable is BoundVariableExpression when variable.NarrowedType != nil:
            cast[BoundExpression](BoundVariableExpression(variable.Syntax, variable.Variable))
            case field is BoundFieldAccessExpression when field.NarrowedType != nil:
            if field.InterfaceType is {} owner {
                BoundFieldAccessExpression(field.Syntax, field.Field, owner, field.SubstitutedType, narrowedType: nil)
            } else {
                BoundFieldAccessExpression(
                    field.Syntax,
                    field.Receiver,
                    field.StructType,
                    field.Field,
                    field.SubstitutedType,
                    narrowedType: nil
                )
            }
            case property is BoundPropertyAccessExpression when property.NarrowedType != nil:
            BoundPropertyAccessExpression(
                property.Syntax,
                property.Receiver,
                property.StructType,
                property.Property,
                property.SubstitutedType,
                narrowedType: nil,
                property.InterfaceType
            )
            case clrAccess is BoundClrPropertyAccessExpression when clrAccess.NarrowedType != nil:
            BoundClrPropertyAccessExpression(
                clrAccess.Syntax,
                clrAccess.Receiver,
                clrAccess.Member,
                clrAccess.EffectiveDeclaredType,
                clrAccess.StaticContainerType,
                clrAccess.ConstrainedReceiverTypeParameter,
                clrAccess.ConstrainedInterfaceType,
                clrAccess.IsAddressableStaticField,
                clrAccess.IsReadOnlySubmissionGlobal
            )
            default: receiver
        }

        internal func IsBoxedTypeParameterReceiver(receiver BoundExpression) bool {
            if receiver.Type is not TypeParameterSymbol {
                return false
            }
            let storage = GetReceiverStorageView(receiver)
            return !object.ReferenceEquals(storage, receiver) && BindingBinder.IsReferenceTypeForConstraint(
                storage.Type.StripToBareShape()
            )
        }

        internal func SubstituteReceiver(
            tree BoundExpression,
            receiver BoundExpression,
            replacement BoundExpression
        ) BoundExpression -> ReceiverSubstitutionRewriter.Replace(tree, receiver, replacement)

        internal func CaptureOpaqueStorageReceiver(
            storage BoundExpression,
            anchor SyntaxNode?,
            statements ImmutableArray[BoundStatement].Builder,
            local LocalVariableSymbol
        ) BoundExpression {
            let isReadOnly = RefCapabilities.IsReadOnlyReference(storage)
            local.RefKind = if isReadOnly {
                RefKind.RefReadOnly
            } else {
                RefKind.Ref
            }
            local.ManagedReferenceOrigin = storage
            statements.Add(
                BoundVariableDeclaration(
                    anchor,
                    local,
                    BoundAddressOfExpression(anchor, storage, unmanaged: false, isReadOnly: isReadOnly)
                )
            )
            return BoundVariableExpression(storage.Syntax, local)
        }

        internal func IsCapturedRuntimeGenericStorageReceiver(
            expression BoundExpression
        ) bool -> expression is BoundDereferenceExpression{
            Operand: BoundConditionalAddressExpression{
                WhenFalseOperand: BoundVariableExpression{Variable: LocalVariableSymbol snapshot}
            }
        } &&
            (
                snapshot.Name.StartsWith("<>spillGeneric", StringComparison.Ordinal) || snapshot.Name.StartsWith(
                    "<ncaGeneric",
                    StringComparison.Ordinal
                ) ||
                    snapshot.Name.StartsWith("$$go$$Generic$$", StringComparison.Ordinal) || snapshot.Name.StartsWith(
                    "$$defer$$Generic$$",
                    StringComparison.Ordinal
                ) ||
                    snapshot.Name.StartsWith("$$postfix$$Generic$$", StringComparison.Ordinal)
            )

        internal func CaptureRuntimeGenericStorageReceiver(
            storage BoundExpression,
            anchor SyntaxNode?,
            statements ImmutableArray[BoundStatement].Builder,
            declareLocal(string, bool, TypeSymbol) -> LocalVariableSymbol
        ) BoundExpression {
            if IsBoxedTypeParameterReceiver(storage) ||
                storage.Type.StripTopLevelPlatform() is not TypeParameterSymbol parameter ||
                parameter.HasValueTypeConstraint ||
                IsCapturedRuntimeGenericStorageReceiver(storage) {
                return storage
            }
            // Snapshot known references; unknown parameters need runtime-kind capture.
            if IsKnownReferenceTypeParameterReceiver(storage) {
                let snapshot = declareLocal("Generic", false, storage.Type)
                statements.Add(BoundVariableDeclaration(anchor, snapshot, storage))
                return BoundVariableExpression(storage.Syntax, snapshot)
            }
            let storageType = storage.Type
            // Snapshot reference instantiations, but reconstruct value-type storage after the RHS.
            let systemType = ImportedTypeSymbol.GetWithoutNullability(typeof(Type), NullabilityFreeReason.TypeLiteral)
            let kind = declareLocal("Recv", true, TypeSymbol.Bool)
            statements.Add(
                BoundVariableDeclaration(
                    anchor,
                    kind,
                    BoundClrPropertyAccessExpression(
                        anchor,
                        BoundTypeOfExpression(anchor, parameter, systemType),
                        Invariant.Required(typeof(Type).GetProperty("IsValueType"), "System.Type exposes IsValueType"),
                        TypeSymbol.Bool
                    )
                )
            )
            let isValueType = BoundVariableExpression(anchor, kind)
            let snapshot = declareLocal("Generic", false, storageType)
            statements.Add(
                BoundVariableDeclaration(
                    anchor,
                    snapshot,
                    BoundConditionalExpression(
                        anchor,
                        isValueType,
                        BoundDefaultExpression(anchor, storageType),
                        storage,
                        storageType
                    )
                )
            )
            return BoundDereferenceExpression(
                storage.Syntax,
                BoundConditionalAddressExpression(
                    anchor,
                    isValueType,
                    storage,
                    BoundVariableExpression(anchor, snapshot),
                    storageType
                )
            )
        }

        private const TempPrefix string = "<>spill"

        /// Produces a copy of [`program`](paramref) with side-effecting
        /// sub-expressions in duplicating contexts spilled into temp locals.
        /// Returns the original instance unchanged when no spill was needed.
        /// @param program The bound program to lower.
        /// @returns The lowered program (or the original when nothing changed).
        func Lower(program BoundProgram) BoundProgram {
            let spiller = SideEffectSpiller(TempPrefix)
            var changed = false
            var functions ImmutableDictionary[FunctionSymbol, BoundBlockStatement].Builder? = nil
            // Issue #4663: deterministic order, never identity-hash order.
            for pair in BoundProgramOrder.Functions(program) {
                let newBody = cast[BoundBlockStatement](spiller.RewriteStatement(pair.Value))
                if !object.ReferenceEquals(newBody, pair.Value) {
                    functions ??= program.Functions.ToBuilder()
                    functions[pair.Key] = newBody
                    changed = true
                }
            }
            let statement = cast[BoundBlockStatement](spiller.RewriteStatement(program.Statement))
            changed |= !object.ReferenceEquals(statement, program.Statement)
            var initializers ImmutableDictionary[(Owner Symbol, Static bool), BoundInitializationPlan].Builder? = nil
            // Issue #4663: deterministic order, never identity-hash order.
            for pair in BoundProgramOrder.Initializers(program) {
                let rewritten = pair.Value.Rewrite(spiller.RewriteExpression, spiller.RewriteStatement)
                if !object.ReferenceEquals(rewritten, pair.Value) {
                    initializers ??= program.Initializers.ToBuilder()
                    initializers[pair.Key] = rewritten
                    changed = true
                }
            }
            if !changed {
                return program
            }
            return BoundProgram(
                program.EntryPointPackage,
                program.Packages,
                program.Diagnostics,
                functions?.ToImmutable() ?? program.Functions,
                program.EntryPoint,
                statement,
                program.Structs,
                program.Interfaces,
                program.Enums,
                program.Globals,
                program.Delegates
            ){
                Initializers = initializers?.ToImmutable() ?? program.Initializers,
                Imports = program.Imports,
                FriendAssemblies = program.FriendAssemblies,
                AssemblyAttributes = program.AssemblyAttributes,
                ModuleAttributes = program.ModuleAttributes,
                ConsumerAssemblyName = program.ConsumerAssemblyName,
                HasExplicitConsumerAssemblyName = program.HasExplicitConsumerAssemblyName,
                NativeProtocols = program.NativeProtocols
            }
        }

        private func IsStableLocalRead(expression BoundExpression) bool -> SideEffectAnalyzer.IsPure(
            expression,
            ExpressionPurityMode.StableLocalRead
        )

        internal func IsNativeSliceElementOperand(expression BoundExpression?) bool -> switch expression {
            case block is BoundBlockExpression: IsNativeSliceElementOperand(block.Expression)
            case index is BoundClrIndexExpression: NativeSliceTypes.TryGetElement(index.Target.Type, out _, out _)
            default: false
        }

        internal func IsOpaqueStorageReceiver(expression BoundExpression?) bool -> switch expression {
            case block is BoundBlockExpression: IsOpaqueStorageReceiver(block.Expression)
            case dereference is BoundDereferenceExpression: !IsNativeSliceElementOperand(dereference.Operand) &&
                IsOpaqueStorageReceiver(dereference.Operand)
            case index is BoundClrIndexExpression when NativeSliceTypes.TryGetElement(
                index.Target.Type,
                out _,
                out _
            ): false
            case {} expression: RefCapabilities.IsRefReturningAccess(expression)
            default: false
        }

        private func HasObservableSideEffectArgument(arguments ImmutableArray[BoundExpression]) bool {
            for argument in arguments {
                if SideEffectAnalyzer.HasObservableSideEffect(argument) {
                    return true
                }
            }
            return false
        }

        private func IsKnownReferenceTypeParameterReceiver(receiver BoundExpression) bool ->
        receiver.Type.StripTopLevelPlatform() is TypeParameterSymbol parameter &&
            !parameter.HasValueTypeConstraint &&
            BindingBinder.IsReferenceTypeForConstraint(parameter)

        private func ShouldCaptureConstrainedCallReceiver(
            receiver BoundExpression,
            inQuotedExpressionTreeLambda bool = false
        ) bool ->
        !inQuotedExpressionTreeLambda &&
            !IsBoxedTypeParameterReceiver(receiver) &&
            !IsCapturedRuntimeGenericStorageReceiver(receiver) &&
            receiver.Type.StripTopLevelPlatform() is TypeParameterSymbol parameter &&
            !parameter.HasValueTypeConstraint &&
            (BindingBinder.IsReferenceTypeForConstraint(parameter) || IsInPlaceStorageWriteReceiver(receiver))

        /// Issue #4385: peels a representation-preserving `U! -> U` receiver
        /// wrapper — either an inserted/explicit `!!` platform nil check
        /// (`requiresNilCheck = true`) or a `/platform-nil-checks:off`
        /// platform-erasing conversion (`requiresNilCheck = false`) — over an
        /// unknown-kind (neither struct-constrained nor reference-constrained)
        /// open type parameter.
        internal func TryUnwrapPlatformOpenTypeParameterReceiver(
            expression BoundExpression,
            @NotNullWhen(true) out operand BoundExpression?,
            @NotNullWhen(true) out typeParameter TypeParameterSymbol?,
            out requiresNilCheck bool,
            out platformCheckMessage string?
        ) bool {
            if expression is BoundUnaryExpression unary &&
                unary.Op.Kind == BoundUnaryOperatorKind.NullAssertion &&
                unary.Operand.Type.TryGetPlatformUnderlying(out var unaryUnderlying) &&
                unaryUnderlying is TypeParameterSymbol unaryTp &&
                !unaryTp.HasValueTypeConstraint &&
                !BindingBinder.IsReferenceTypeForConstraint(unaryTp) && object.ReferenceEquals(unary.Type, unaryTp) {
                operand = unary.Operand
                typeParameter = unaryTp
                requiresNilCheck = true
                platformCheckMessage = unary.PlatformCheckMessage
                return true
            }
            if expression is BoundConversionExpression conv &&
                conv.Expression.Type.TryGetPlatformUnderlying(out var convUnderlying) &&
                convUnderlying is TypeParameterSymbol convTp &&
                !convTp.HasValueTypeConstraint &&
                !BindingBinder.IsReferenceTypeForConstraint(convTp) && object.ReferenceEquals(conv.Type, convTp) {
                operand = conv.Expression
                typeParameter = convTp
                requiresNilCheck = false
                platformCheckMessage = nil
                return true
            }
            operand = nil
            typeParameter = nil
            requiresNilCheck = false
            platformCheckMessage = nil
            return false
        }

        /// Whether [`receiver`](paramref) denotes value storage rather than
        /// a copy: field/element chains and captured conditional addresses.
        /// Only reference owners and collection/index components may be spilled
        /// (see (cref:SpillStorageReceiverParts)).
        /// @param receiver The candidate receiver expression.
        /// @returns `true` for an addressable element chain.
        internal func IsInPlaceStorageWriteReceiver(receiver BoundExpression?) bool {
            var receiver = receiver
            while true {
                if receiver == nil ||
                    GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(receiver.Type) {
                    return false
                }
                switch receiver {
                    case {} wrapped when TryUnwrapPlatformOpenTypeParameterReceiver(
                        wrapped,
                        out var unwrapped,
                        out _,
                        out _,
                        out _
                    ) {
                        if RefCapabilities.IsReadOnlyReference(unwrapped) {
                            return false
                        }
                        receiver = unwrapped
                        continue
                    }
                    case BoundDereferenceExpression{Operand: BoundAddressOfExpression address} {
                        receiver = address.Operand
                        continue
                    }
                    case BoundDereferenceExpression{Operand: BoundBlockExpression block} dereference {
                        receiver = BoundDereferenceExpression(dereference.Syntax, block.Expression)
                        continue
                    }
                    case BoundDereferenceExpression{Operand: BoundConditionalExpression conditional} {
                        return IsInPlaceStorageWriteReceiver(
                            BoundDereferenceExpression(conditional.WhenTrue.Syntax, conditional.WhenTrue)
                        ) &&
                            IsInPlaceStorageWriteReceiver(
                                BoundDereferenceExpression(conditional.WhenFalse.Syntax, conditional.WhenFalse)
                            )
                    }
                    case dereference is BoundDereferenceExpression when IsNativeSliceElementOperand(
                        dereference.Operand
                    ) ||
                        TypeSymbol.IsUnmanagedPointer(dereference.Operand.Type) ||
                        dereference.Operand.Type is ByRefTypeSymbol {
                        return true
                    }
                    case block is BoundBlockExpression {
                        receiver = block.Expression
                        continue
                    }
                    case conditional is BoundConditionalExpression {
                        return IsInPlaceStorageWriteReceiver(conditional.WhenTrue) &&
                            IsInPlaceStorageWriteReceiver(conditional.WhenFalse)
                    }
                    case tuple is BoundTupleElementAccessExpression {
                        receiver = tuple.Receiver
                        continue
                    }
                    case element is BoundIndexExpression {
                        return element.IsArrayBackedElementAccess
                    }
                    case BoundVariableExpression {
                        return true
                    }
                    case BoundDereferenceExpression{
                        Operand: BoundVariableExpression{Variable: LocalVariableSymbol{IsReadOnly: true}}
                    } {
                        return true
                    }
                    case BoundDereferenceExpression{Operand: BoundConditionalAddressExpression} conditional {
                        let address = cast[BoundConditionalAddressExpression](conditional.Operand)
                        return IsInPlaceStorageWriteReceiver(address.WhenTrueOperand) &&
                            IsInPlaceStorageWriteReceiver(address.WhenFalseOperand)
                    }
                    case fieldLink is BoundFieldAccessExpression {
                        if fieldLink.Receiver == nil {
                            return !fieldLink.Field.IsConst
                        }
                        let owner = fieldLink.Receiver
                        if GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(owner.Type) {
                            return true
                        }
                        receiver = owner
                        continue
                    }
                    case BoundClrPropertyAccessExpression{Member: FieldInfo} clrLink {
                        if clrLink.Receiver == nil {
                            return true
                        }
                        let owner = clrLink.Receiver
                        if GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(owner.Type) {
                            return true
                        }
                        receiver = owner
                        continue
                    }
                    default {
                        return IsOpaqueStorageReceiver(receiver)
                    }
                }
            }
        }
    }
}
