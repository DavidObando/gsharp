// <copyright file="ExpressionBinder.Access.cs" company="GSharp">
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
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis

internal partial class ExpressionBinder {
    /// Issue #503 follow-up: rotates a right-associative member-access chain
    /// into the canonical left-associative form so the rightmost identifier is
    /// the immediate (cref:AccessorExpressionSyntax.RightPart). The
    /// parser produces `A . (B . C)` for `A.B.C`; this helper
    /// rewrites it as `(A . B) . C` so the event-subscription binder can
    /// treat the LHS uniformly (receiver expression on the left, event name on
    /// the right) regardless of how many segments the receiver chain has.
    private func NormalizeAccessorLeftAssociative(accessor AccessorExpressionSyntax) AccessorExpressionSyntax {
        var accessor = accessor
        while accessor.RightPart is AccessorExpressionSyntax rightChain {
            let newLeft = AccessorExpressionSyntax(
                accessor.SyntaxTree,
                accessor.LeftPart,
                accessor.DotToken,
                rightChain.LeftPart
            )
            accessor = AccessorExpressionSyntax(accessor.SyntaxTree, newLeft, rightChain.DotToken, rightChain.RightPart)
        }
        return accessor
    }

    private func BuildInstanceMethodGroup(
        receiver BoundExpression?,
        methods ImmutableArray[FunctionSymbol],
        forceNonVirtualDispatch bool = false,
        staticOwnerType StructSymbol? = nil
    ) BoundMethodGroupExpression {
        if methods.Length == 1 && !methods[0].IsGeneric {
            let only = methods[0]
            // Issue #3248: the candidate comes from the receiver type's
            // DEFINITION (a constructed StructSymbol forwards `Methods` to
            // it), so its parameter/return types still reference the
            // declaring class's own type parameters. Substitute the
            // signature through the receiver's construction of the declaring
            // definition (resolved along the base chain) so the group's
            // FunctionType carries the receiver's instantiation. Without
            // this, a deferred method group like `holder.Count` inside
            // `GetCounter[T](holder Holder[T])` kept `Holder`'s class type
            // parameter in its function type and the emitter encoded the
            // delegate TypeSpec with a class `Var` slot in a context that
            // only has method generics (invalid metadata;
            // BadImageFormatException at runtime).
            let owner = if staticOwnerType != nil && only.StaticOwnerType is StructSymbol declaredOwner {
                TypeMemberModel.ResolveStaticMemberOwner(staticOwnerType, declaredOwner)
            } else if receiver?.Type is StructSymbol receiverStruct &&
                only.ReceiverType is StructSymbol declaredReceiver {
                TypeMemberModel.ResolveStaticMemberOwner(receiverStruct, declaredReceiver)
            } else {
                staticOwnerType
            }
            let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](only.Parameters.Length)
            for p in only.Parameters {
                paramTypes.Add(owner?.SubstituteMemberType(p.Type) ?? p.Type)
            }
            let returnType = this.GetMethodGroupObservableReturnType(
                only,
                owner?.SubstituteMemberType(only.Type) ?? only.Type
            )
            let fnType = FunctionTypeSymbol.Get(paramTypes.MoveToImmutable(), returnType)
            return BoundMethodGroupExpression(
                nil,
                receiver,
                only,
                fnType,
                if staticOwnerType == nil { nil } else { owner }
            ){ForceNonVirtualDispatch = forceNonVirtualDispatch}
        }
        return BoundMethodGroupExpression(nil, receiver, methods, staticOwnerType){
            ForceNonVirtualDispatch = forceNonVirtualDispatch
        }
    }

    // Issue #1467: a method group's natural delegate return type must match the
    // method's *observable* (emitted) return type. An async method symbol carries
    // a Void result for "async no-result" but the emitted state machine returns
    // Task, so the method-group natural delegate is Func&lt;Task&gt; (not Action).
    // Async iterators keep their IAsyncEnumerable return unchanged.
    private func MethodGroupObservableReturnType(function FunctionSymbol) TypeSymbol ->
    this.GetMethodGroupObservableReturnType(function, function.Type)

    private func GetMethodGroupObservableReturnType(
        function FunctionSymbol,
        declaredOrSubstituted TypeSymbol?
    ) TypeSymbol {
        let declared = declaredOrSubstituted ?? TypeSymbol.Void
        if function.IsAsyncOrSuspending && !function.IsAsyncVoid && !isAsyncIteratorReturnType(function.Type) {
            return lambdas.WrapAsTask(declared, function.AsyncReturnsValueTask)
        }
        return declared
    }

    /// ADR-0112 §"method-group semantics": builds a (cref:BoundMethodGroupExpression)
    /// for a user-defined type's method(s). A [`receiver`](paramref) of
    /// `null` yields a static (null-target) group; a non-null
    /// receiver yields an instance group captured against it. Contextual conversion selects candidates by their physical signatures.
    private func TryBuildUserMethodGroup(
        receiver BoundExpression?,
        methods ImmutableArray[FunctionSymbol],
        @NotNullWhen(true) out methodGroup BoundExpression?,
        staticOwnerType StructSymbol? = nil
    ) bool {
        methodGroup = nil
        if methods.IsDefaultOrEmpty {
            return false
        }
        methodGroup = BuildInstanceMethodGroup(receiver, methods, staticOwnerType: staticOwnerType)
        return true
    }

    /// Binds a fully-qualified imported-type constructor written in expression
    /// position, e.g. `System.Text.StringBuilder()` or
    /// `System.Collections.Generic.List[int]()`, including an object
    /// initializer suffix. Such an expression parses as an accessor chain whose
    /// constructor call is either terminal or followed by an instance-member
    /// suffix, so it never reaches (cref:TryBindClrConstructorCall) (which
    /// only sees simple-name calls). This walks the dotted name, resolves the
    /// closed CLR type via the active references/imports, and reuses the shared
    /// constructor-binding core (issues #293 and #4055).
    /// @param syntax The accessor expression to bind.
    /// @param result The bound constructor call on success.
    /// @returns Whether the accessor was a fully-qualified constructor call that bound successfully.
    private func TryBindQualifiedClrConstructorCall(
        syntax AccessorExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if !TrySplitQualifiedConstruction(syntax, out var namespacePrefix, out var construction, out var postfixes) {
            return false
        }
        // A bare trailing name (`System.Text.StringBuilder` with no call) is not a constructor invocation.
        if construction is not CallExpressionSyntax terminalCall || terminalCall.Identifier.IsMissing {
            return false
        }
        let typeSimpleName = terminalCall.Identifier.ValueText
        if !TryResolveQualifiedClrType(
            namespacePrefix,
            typeSimpleName,
            terminalCall.TypeArgumentList,
            out var clrType,
            out var openGenericDef,
            out var symbolicArgs,
            out var constraintFailed,
            out var typeArgumentsFailed,
            honorStaticMemberHiding: true
        ) {
            if constraintFailed || typeArgumentsFailed {
                BindCallArgumentsForErrorRecovery(terminalCall.Arguments)
                let error = BoundErrorExpression(syntax)
                binderCtx.CompleteCall(error, terminalCall.Arguments)
                CollectFailedPostfixes(postfixes, error)
                result = error
                return true
            }
            if terminalCall.TypeArgumentList is {} terminalTypeArguments {
                if TryFindQualifiedClrTypeExpectedArity(
                    namespacePrefix,
                    typeSimpleName,
                    terminalTypeArguments.Arguments.Count,
                    out var expectedArity,
                    honorStaticMemberHiding: true
                ) {
                    for arg in terminalTypeArguments.Arguments {
                        let _ = bindTypeClause(arg)
                    }
                    BindCallArgumentsForErrorRecovery(terminalCall.Arguments)
                    Diagnostics.ReportWrongTypeArgumentCount(
                        terminalTypeArguments.Location,
                        typeSimpleName,
                        expectedArity,
                        terminalTypeArguments.Arguments.Count
                    )
                    let error = BoundErrorExpression(syntax)
                    binderCtx.CompleteCall(error, terminalCall.Arguments)
                    CollectFailedPostfixes(postfixes, error)
                    result = error
                    return true
                }
            }
            return false
        }
        // Issue #3749: the sibling omission is the final argument below. Every
        // other caller of `FinishClrConstructorBindingFailure` supplies the
        // conversion target, which is what lets a one-argument `T(x)` that
        // matched no constructor fall back to the ADR-0047 §6 conversion-call
        // reading. This caller — the DOTTED form, and therefore the only route
        // a NESTED type can take — passed none, so
        // `DebuggableAttribute.DebuggingModes(2)` had no conversion arm to land
        // on and reported GS0159 instead.
        let constructedTarget = if openGenericDef != nil && !symbolicArgs.IsDefaultOrEmpty {
            cast[TypeSymbol](ImportedTypeSymbol.GetConstructed(clrType, openGenericDef, symbolicArgs))
        } else {
            TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
        }
        // `Ui.Refresh(x)` can name a member of a source type `Ui` beside the imported type `Lib.Ui.Refresh`. The fields
        // of the type of the first name can have the other names. The called name can be a source type itself.
        // The prefix can also name an imported type `A.Foo` beside a type `Bar` of a namespace `A.Foo`: then `Bar` is a
        // member of the type, such as a static method, an inherited one, an extension or a nested type.
        let memberMayFollow = $scope.TryResolveType(namespacePrefix, out _) ||
            []string{namespacePrefix.Split('.')[0], typeSimpleName}.Any(
                (name string) -> TryLookupSourceTypeWithImportPrecedence(
                    name,
                    preferredArity: -1,
                    declaration: nil,
                    out _
                )
            )
        let diagnosticMark = Diagnostics.Count
        let entryNarrowing = CaptureNarrowingBindSnapshot()
        let useSiteMark = binderCtx.PendingUseSites.Count
        let frame = CallCandidateRecorder.Begin(terminalCall, constructedTarget)
        binderCtx.ExpectCallArguments(terminalCall.Arguments)
        var handled = false
        try {
            var noApplicableOverload = false
            var boundArguments = default(ImmutableArray[BoundExpression])
            handled = TryBindClrNonConstructorCall(clrType, terminalCall, openGenericDef, symbolicArgs, out result) ||
                TryBindClrConstructorFromType(
                    clrType,
                    terminalCall,
                    out result,
                    out noApplicableOverload,
                    out boundArguments,
                    openGenericDef,
                    symbolicArgs
                ) ||
                FinishClrConstructorBindingFailure(
                    terminalCall,
                    typeSimpleName,
                    noApplicableOverload,
                    boundArguments,
                    &result,
                    constructedTarget,
                    memberMayFollow
                )
            // Issue #3821: the shared failure helper only commits to the
            // no-applicable-overload diagnostic when the call carries an explicit
            // type-argument list (issue #2633 fixed this cascade for the GENERIC
            // spelling only). Without that, a non-generic qualified construction
            // whose arguments match no constructor answered "not handled", the
            // whole accessor chain re-bound as a namespace walk, and the walk
            // failed at its HEAD — reporting GS0157 "Cannot find type System"
            // about a segment that resolves perfectly. cs2gs writes fully-qualified
            // type names whenever a simple name is ambiguous (issues #2258/#3805),
            // so on the self-migration corpus every argument error at such a call
            // site collapsed into that one misleading line.
            //
            // The error is the missing overload, or one that an argument has reported.
            if !handled && (noApplicableOverload || Diagnostics.HasErrorSince(diagnosticMark)) {
                if noApplicableOverload {
                    ReportNoApplicableClrConstructor(terminalCall, typeSimpleName, constructedTarget, boundArguments)
                }
                result = BoundErrorExpression(terminalCall)
                handled = true
            }
            if handled && result is {} resolvedResult {
                binderCtx.CompleteCall(resolvedResult, terminalCall.Arguments, call: terminalCall)
                CallCandidateRecorder.Stamp(frame, resolvedResult)
            } else {
                binderCtx.CompleteCall(BoundErrorExpression(nil), terminalCall.Arguments, call: terminalCall)
            }
        } finally {
            CallCandidateRecorder.End(frame)
        }
        // Each nested call that fails is bound twice, so there is a second try only when another member can follow.
        if Diagnostics.HasErrorSince(diagnosticMark) &&
            memberMayFollow &&
            TryBindProgramCallAfterImport(
                syntax,
                terminalCall,
                diagnosticMark,
                entryNarrowing,
                useSiteMark,
                out var programCall
            ) {
            result = programCall
            return true
        }
        if handled {
            for postfix in postfixes {
                result = BindPostfix(
                    Invariant.Required(
                        result,
                        "a successful qualified constructor binding produces a bound target",
                        expression: "result"
                    ),
                    postfix
                )
            }
        }
        return handled
    }

    /// Binds a call that the constructors of an imported type have rejected to another member of its name, such as the
    /// function of an own class `Environment` for `Environment.SpecialFolder("x")`. The later steps of
    /// (cref:BindAccessorExpressionCore) decide whether a member takes the call, so their rules are not repeated here. When
    /// they reject the call too, the errors of the import stay the only ones.
    /// @param syntax The accessor expression that holds the call.
    /// @param call The rejected call.
    /// @param mark The number of diagnostics before the import was tried.
    /// @param entryNarrowing The narrowing state before the import was tried.
    /// @param useSiteMark The number of queued uses before the import was tried.
    /// @param result The bound accessor expression, with what follows the call.
    /// @returns Whether the call was bound without an error.
    private func TryBindProgramCallAfterImport(
        syntax AccessorExpressionSyntax,
        call CallExpressionSyntax,
        mark int32,
        entryNarrowing StatementBinder.NarrowingBindSnapshot,
        useSiteMark int32,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let importErrors = Diagnostics.VisibleSince(mark)
        // An ambiguous name is reported once for each place, so a second try would not report it again.
        if importErrors.Any((error Diagnostic) -> error.Id == DiagnosticDescriptors.AmbiguousImportedTypeReference.Id) {
            return false
        }
        // The code behind a rejected call uses the variables and the narrowing that the import has left.
        let importVariables = $scope.GetDeclaredVariables()
        let importPatternNames = binderCtx.PatternVariableNames.ToArray()
        let importNarrowing = CaptureNarrowingBindSnapshot()
        let useSites = binderCtx.PendingUseSites
        let importUseSites = useSites.GetRange(useSiteMark, useSites.Count - useSiteMark)
        Diagnostics.TruncateTo(mark)
        useSites.RemoveRange(useSiteMark, importUseSites.Count)
        $scope.RemoveVariablesDeclaredInSpan(call.SyntaxTree, call.Span)
        RestoreNarrowingBindSnapshot(entryNarrowing)
        let bound = BindAccessorExpressionCore(syntax, importFailed: true)
        let callEnd = call.Location.Span.End
        // An error behind the call belongs to a call that is bound. An error expression without a diagnostic is a failure.
        let errors = Diagnostics.VisibleSince(mark).Where((diagnostic Diagnostic) -> diagnostic.IsError).ToArray()
        if errors.All((error Diagnostic) -> error.Location.Span.Start >= callEnd) &&
            (errors.Length > 0 || bound is not BoundErrorExpression) {
            result = bound
            return true
        }
        Diagnostics.TruncateTo(mark)
        Diagnostics.AddRange(importErrors)
        useSites.RemoveRange(useSiteMark, useSites.Count - useSiteMark)
        useSites.AddRange(importUseSites)
        // The code behind the call is bound again, but an ambiguous name is reported once for each place.
        Diagnostics.AddRange(
            errors.Where(
                (error Diagnostic) -> error.Location.Span.Start >= callEnd &&
                    error.Id == DiagnosticDescriptors.AmbiguousImportedTypeReference.Id
            )
        )
        $scope.RemoveVariablesDeclaredInSpan(syntax.SyntaxTree, syntax.Span)
        binderCtx.PatternVariableNames.IntersectWith(importPatternNames)
        for variable in importVariables {
            $scope.TryDeclareVariable(variable)
        }
        RestoreNarrowingBindSnapshot(importNarrowing)
        return false
    }

    /// Issue #2258: binds a fully-qualified imported-type object-initializer
    /// literal written in expression position, e.g.
    /// `System.Text.Json.JsonWriterOptions{ Indented: true }`. Such an
    /// expression parses as an accessor chain whose terminal segment is the
    /// struct literal ((cref:StructLiteralExpressionSyntax)), so it never
    /// reaches the simple-name literal path in
    /// (cref:BindStructLiteralExpression(StructLiteralExpressionSyntax)).
    /// This walks the dotted name the same way (cref:TryBindQualifiedClrConstructorCall)
    /// does, resolves the closed CLR type via the active references/imports, and
    /// binds the literal against it — generalizing to any referenced CLR type
    /// (class or struct) at any namespace depth.
    /// @param syntax The accessor expression to bind.
    /// @param result The bound struct-literal expression on success.
    /// @returns Whether the accessor was a fully-qualified struct literal that bound successfully.
    private func TryBindQualifiedClrStructLiteral(
        syntax AccessorExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if !TrySplitQualifiedConstruction(syntax, out var namespacePrefix, out var construction, out var postfixes) ||
            construction is not StructLiteralExpressionSyntax terminalLiteral ||
            terminalLiteral.TypeIdentifier.IsMissing {
            return false
        }
        let typeSimpleName = terminalLiteral.TypeIdentifier.ValueText
        if !TryResolveQualifiedClrType(
            namespacePrefix,
            typeSimpleName,
            terminalLiteral.TypeArgumentList,
            out var clrType,
            out var openDefinition,
            out var symbolicArguments,
            out var constraintFailed,
            out var typeArgumentsFailed
        ) {
            if constraintFailed || typeArgumentsFailed {
                let error = BoundErrorExpression(syntax)
                CollectFailedStructLiteralBody(terminalLiteral, error)
                CollectFailedPostfixes(postfixes, error)
                result = error
                return true
            }
            if terminalLiteral.TypeArgumentList is {} terminalTypeArguments &&
                TryFindQualifiedClrTypeExpectedArity(
                    namespacePrefix,
                    typeSimpleName,
                    terminalTypeArguments.Arguments.Count,
                    out var expectedArity
                ) {
                let error = RejectStructLiteralInvalidTypeArguments(
                    syntax,
                    terminalLiteral,
                    typeSimpleName,
                    expectedArity
                )
                if error is BoundErrorExpression errorNode {
                    CollectFailedPostfixes(postfixes, errorNode)
                }
                result = error
                return true
            }
            return false
        }
        var literal = BindImportedTypeLiteralExpression(
            terminalLiteral,
            clrType,
            if openDefinition != nil && !symbolicArguments.IsDefaultOrEmpty {
                ImportedTypeSymbol.GetConstructed(clrType, openDefinition, symbolicArguments)
            } else {
                nil
            }
        )
        for postfix in postfixes {
            literal = BindPostfix(literal, postfix)
        }
        result = literal
        return true
    }

    /// Splits a fully qualified construction, such as `System.Text.StringBuilder("ab")[1].ToString()`, into its
    /// namespace prefix, the construction, and what follows it. O(n) time in the number of parts.
    /// @param syntax The accessor expression to split.
    /// @param namespacePrefix The dotted name before the construction, `System.Text` in the example.
    /// @param construction The first part that is not a name of the prefix, without its postfixes.
    /// @param postfixes The expressions around the construction for (cref:BindPostfix), the innermost one first.
    /// @returns Whether the expression starts with a name that is not a value.
    private func TrySplitQualifiedConstruction(
        syntax AccessorExpressionSyntax,
        out namespacePrefix string,
        out construction ExpressionSyntax,
        out postfixes Stack[ExpressionSyntax]
    ) bool {
        let segments = List[string]()
        var current ExpressionSyntax = syntax
        while current is AccessorExpressionSyntax{IsNullConditional: false, LeftPart: NameExpressionSyntax name} step {
            segments.Add(name.IdentifierToken.ValueText)
            current = step.RightPart
        }
        namespacePrefix = string.Join(".", segments)
        postfixes = Stack[ExpressionSyntax]()
        while PostfixTarget(current) is {} target {
            postfixes.Push(current)
            current = target
        }
        construction = current
        return segments.Count > 0 && !QualifiedAccessStartsWithValue(syntax)
    }

    /// PostfixTarget returns the expression that a member access, an index, an initializer or a call of a value applies
    /// to, or nil when the expression is none of them. A call of a name, such as a constructor call, has no such target.
    private func PostfixTarget(syntax ExpressionSyntax) ExpressionSyntax? -> switch syntax {
        case accessor is AccessorExpressionSyntax: accessor.LeftPart
        case index is IndexExpressionSyntax: index.Target
        case call is CallExpressionSyntax: call.Callee
        case creation is ObjectCreationExpressionSyntax: creation.Target
        case collection is CollectionInitializerExpressionSyntax: collection.Target
        default: nil
    }

    /// Binds a member access, an index, an initializer or a call of a value whose target is already bound. A failed
    /// target stays the result, because its error is reported, and the operands report their own errors.
    /// @param target The bound target.
    /// @param postfix The expression around the target, one that (cref:PostfixTarget) accepts.
    /// @returns The bound expression.
    private func BindPostfix(target BoundExpression, postfix ExpressionSyntax) BoundExpression {
        // An initializer reports the errors of its own values also when its target has failed.
        if postfix is ObjectCreationExpressionSyntax creation {
            return BindObjectInitializerSuffix(creation, target)
        }
        if postfix is CollectionInitializerExpressionSyntax collection {
            return BindCollectionInitializerSuffix(collection, target)
        }
        if target is BoundErrorExpression error {
            CollectFailedOperands(postfix, error)
            return error
        }
        switch postfix {
            case CallExpressionSyntax{Callee: {} callee} call {
                let targetText = callee.SyntaxTree.Text.ToString(callee.Span)
                return if call.NullableQuestionToken != nil {
                    overloads.BindNullConditionalIndirectCallExpression(call, target, targetText, callee.Location)
                } else {
                    overloads.BindIndirectCallExpression(
                        call,
                        target,
                        targetText,
                        callee.Location,
                        nullSafeInvocation: "?(...)"
                    )
                }
            }
            case index is IndexExpressionSyntax {
                if index.IsNullConditional {
                    return BindNullConditionalIndexFromBoundTarget(target, index)
                }
                return if index.Indices.Count > 1 || IsRectangularArrayType(target.Type) {
                    BindRectangularIndexAgainstTarget(target, index.Indices, index.Target.Location)
                } else {
                    BindIndexAgainstTarget(target, index.Index, index.Target.Location, targetSyntax: index.Target)
                }
            }
            case accessor is AccessorExpressionSyntax {
                return if accessor.IsNullConditional {
                    BindPossiblySkippedOperand(
                        () -> BindNullConditionalAccessExpressionCore(
                            target,
                            accessor.RightPart,
                            accessor.DotToken.Location
                        )
                    )
                } else {
                    BindAccessorStep(target, classSymbol: nil, accessor.RightPart)
                }
            }
            default {
                return target
            }
        }
    }

    private func QualifiedAccessStartsWithValue(
        syntax AccessorExpressionSyntax
    ) bool -> syntax.LeftPart is NameExpressionSyntax name &&
        $scope.TryLookupSymbol(name.IdentifierToken.ValueText) is VariableSymbol

    /// Binds a same-compilation SOURCE type constructed or referenced through a
    /// package-qualified name — e.g. `Oahu.Decrypt.Mp4Operation(...)` or the
    /// generic `Oahu.Decrypt.Mp4Operation[TResult](...)`. cs2gs
    /// fully-qualifies type references, but source types have no CLR type while
    /// binding. Resolve the complete source identity before binding its construction
    /// or static members. Constructor arguments retain their ordinary lexical scope.
    /// @param syntax The accessor chain forming the qualified name.
    /// @param result The bound terminal construction on success.
    /// @returns Whether the qualified name bound to a source-type construction.
    private func TryBindQualifiedSourceTypeConstruction(
        syntax AccessorExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        if !TryResolveQualifiedSourceType(syntax, out var remainder, out var sourceType) {
            return false
        }
        result = BindQualifiedSourceTypeRemainder(remainder, sourceType)
        return true
    }

    private func TryResolveQualifiedSourceType(
        syntax AccessorExpressionSyntax,
        out remainder ExpressionSyntax,
        @NotNullWhen(true) out sourceType TypeSymbol?
    ) bool {
        remainder = syntax
        sourceType = nil
        if syntax.IsNullConditional {
            return false
        }
        // Peel namespace segments until a value or type receiver begins.
        // Namespace import aliases expand during exact source lookup. Only the FIRST segment is
        // required to fail the in-scope-value check: once a segment has been
        // accepted as a namespace-prefix component, the chain can no longer be a
        // value-access chain (there is no value at its head to access `.member`
        // on), so a later segment coincidentally sharing a name with an unrelated
        // in-scope value (e.g. a field on the enclosing type) is not a genuine
        // alternate interpretation and must not stop peeling (issue #2419).
        var current ExpressionSyntax = syntax
        while current is AccessorExpressionSyntax step &&
            !step.IsNullConditional &&
            step.LeftPart is AccessorExpressionSyntax left &&
            !left.IsNullConditional {
            let right = AccessorExpressionSyntax(step.SyntaxTree, left.RightPart, step.DotToken, step.RightPart)
            current = AccessorExpressionSyntax(step.SyntaxTree, left.LeftPart, left.DotToken, right)
        }
        var peeledAny = false
        let peeledSegments = List[string]()
        while current is AccessorExpressionSyntax accessor &&
            !accessor.IsNullConditional &&
            accessor.LeftPart is NameExpressionSyntax leftName {
            let segment = leftName.IdentifierToken.ValueText
            if IsQualifiedSourceTypeBoundary(peeledSegments, segment) ||
                !IsNamespacePrefixSegment(segment, isLeadingSegment: !peeledAny) {
                break
            }
            peeledSegments.Add(segment)
            current = accessor.RightPart
            peeledAny = true
        }
        // Only fire when at least one namespace segment was peeled (so ordinary
        // static-member access and simple-name construction are untouched) and
        // the remainder's head names a same-compilation user aggregate source
        // type — a constructor call `Type(...)`, a struct literal `Type{...}`, or
        // a static-member access `Type.Member` / `Type[Args].Member`.
        if !peeledAny {
            return false
        }
        remainder = current
        return TryResolveQualifiedSourceTypeHead(current, peeledSegments, out sourceType)
    }

    /// Resolves the qualified source identity of a construction or static receiver.
    /// @param remainder The expression after its namespace prefix.
    /// @param packageSegments The namespace prefix segments.
    /// @param sourceType The resolved aggregate type.
    /// @returns Whether the complete source name resolves.
    private func TryResolveQualifiedSourceTypeHead(
        remainder ExpressionSyntax,
        packageSegments List[string],
        @NotNullWhen(true) out sourceType TypeSymbol?
    ) bool {
        sourceType = nil
        var simpleName string
        var arity int32
        switch remainder {
            case CollectionInitializerExpressionSyntax{Target: {} target} {
                return TryResolveQualifiedSourceTypeHead(target, packageSegments, out sourceType)
            }
            case ObjectCreationExpressionSyntax{Target: {} target} {
                return TryResolveQualifiedSourceTypeHead(target, packageSegments, out sourceType)
            }
            case accessor is AccessorExpressionSyntax {
                return TryResolveQualifiedSourceTypeHead(accessor.LeftPart, packageSegments, out sourceType)
            }
            case call is CallExpressionSyntax when call.Callee == nil && !call.Identifier.IsMissing {
                simpleName = call.Identifier.ValueText
                arity = call.TypeArgumentList?.Arguments.Count ?? -1
            }
            case CallExpressionSyntax{Callee: {} callee} {
                return TryResolveQualifiedSourceTypeHead(callee, packageSegments, out sourceType)
            }
            case literal is StructLiteralExpressionSyntax when !literal.TypeIdentifier.IsMissing {
                simpleName = literal.TypeIdentifier.ValueText
                arity = literal.TypeArgumentList?.Arguments.Count ?? -1
            }
            case genericHead is GenericNameExpressionSyntax {
                simpleName = genericHead.Identifier.ValueText
                arity = genericHead.TypeArgumentList?.Arguments.Count ?? 0
            }
            case nameHead is NameExpressionSyntax {
                simpleName = nameHead.IdentifierToken.ValueText
                arity = 0
            }
            case index is IndexExpressionSyntax when index.Target is NameExpressionSyntax indexNameHead {
                simpleName = indexNameHead.IdentifierToken.ValueText
                arity = index.Indices.Count
            }
            case index is IndexExpressionSyntax {
                return TryResolveQualifiedSourceTypeHead(index.Target, packageSegments, out sourceType)
            }
            default {
                return false
            }
        }
        let segments = packageSegments.Append(simpleName).ToArray()
        let expandedName = $scope.ExpandQualifiedTypeName(segments, segments.Length)
        var resolved = $scope.TryLookupQualifiedSourceType(expandedName, arity, out sourceType)
        if !resolved && arity > 0 && !$scope.TryResolveType(expandedName + "`" + arity.ToString(), out _) {
            let expectedArity = $scope.GetQualifiedSourceGenericTypeArity(expandedName, arity)
            resolved = (
                expectedArity > 0 && $scope.TryLookupQualifiedSourceType(expandedName, expectedArity, out sourceType)
            ) ||
                $scope.TryLookupQualifiedSourceType(expandedName, preferredArity: -1, out sourceType)
        }
        if !resolved || sourceType == nil {
            return false
        }
        return (
            IsUserAggregateType(sourceType) || (sourceType is DelegateTypeSymbol && remainder is CallExpressionSyntax)
        ) &&
            !binderCtx.HasUnclosedEnclosingTypeParameters(sourceType, getCurrentFunction())
    }

    private func BindQualifiedSourceTypeRemainder(remainder ExpressionSyntax, sourceType TypeSymbol) BoundExpression {
        let receiverSyntax = if remainder is AccessorExpressionSyntax accessor { accessor.LeftPart } else { remainder }
        var structure StructSymbol? = sourceType as StructSymbol
        var interface_ InterfaceSymbol? = sourceType as InterfaceSymbol
        if (
            receiverSyntax is IndexExpressionSyntax{IsNullConditional: false, Target: NameExpressionSyntax} ||
                receiverSyntax is GenericNameExpressionSyntax
        ) &&
            !TryResolveConstructedGenericTypeReceiver(
                receiverSyntax,
                out structure,
                out interface_,
                out _,
                out _,
                sourceType
            ) {
            return if remainder is AccessorExpressionSyntax failedAccessor {
                BindFailedReceiverAccessRecovery(remainder, failedAccessor.RightPart)
            } else {
                BoundErrorExpression(remainder)
            }
        }
        switch remainder {
            case CallExpressionSyntax{Callee: {} callee} call {
                return BindPostfix(BindQualifiedSourceTypeRemainder(callee, sourceType), call)
            }
            case call is CallExpressionSyntax {
                return overloads.BindCallExpression(call, sourceType)
            }
            case literal is StructLiteralExpressionSyntax when sourceType is StructSymbol structure {
                return BindStructLiteralExpression(literal, structure)
            }
            case ObjectCreationExpressionSyntax{Target: {} target} creation {
                return BindObjectInitializerSuffix(creation, BindQualifiedSourceTypeRemainder(target, sourceType))
            }
            case CollectionInitializerExpressionSyntax{Target: {} target} collection {
                return BindCollectionInitializerSuffix(collection, BindQualifiedSourceTypeRemainder(target, sourceType))
            }
            case index is IndexExpressionSyntax when index.Target is not NameExpressionSyntax {
                return BindPostfix(BindQualifiedSourceTypeRemainder(index.Target, sourceType), index)
            }
            case accessor is AccessorExpressionSyntax when accessor.LeftPart is CallExpressionSyntax or
                StructLiteralExpressionSyntax or
                ObjectCreationExpressionSyntax or
                CollectionInitializerExpressionSyntax or
                IndexExpressionSyntax and
                {Target: not NameExpressionSyntax} {
                return BindPostfix(BindQualifiedSourceTypeRemainder(accessor.LeftPart, sourceType), accessor)
            }
            case accessor is AccessorExpressionSyntax when !accessor.IsNullConditional {
                if sourceType is EnumSymbol enumeration {
                    return BindEnumAccessorStep(enumeration, accessor.RightPart, accessor.LeftPart)
                }
                return BindConstructedGenericTypeAccessorStep(
                    structure,
                    interface_,
                    constructedImported: nil,
                    accessor.RightPart,
                    accessor.LeftPart
                )
            }
        }
        Diagnostics.ReportExpressionMustHaveValue(remainder.Location)
        return BoundErrorExpression(remainder)
    }

    /// Resolves a closed CLR type from a fully-qualified dotted name written in
    /// source. Tries the name as written, the name with the leading segment
    /// expanded from a matching import alias/path, and the name prefixed by each
    /// active import target. Generic type arguments on [`typeArgumentList`](paramref)
    /// are honoured by resolving the mangled open generic and closing it.
    /// @param namespacePrefix The dotted segments preceding the type name (may be empty).
    /// @param typeSimpleName The simple type name (the constructor call / struct literal identifier).
    /// @param typeArgumentList The terminal's explicit type-argument list (from a constructor call or a
    /// struct literal), used for generic arity/arguments; `null`
    /// for a non-generic reference.
    /// @param clrType The resolved closed CLR type on success.
    /// @param openGenericDefinition Issue #671: when one or more type arguments are G# user-defined types
    /// (no CLR type at bind time), the closed CLR shape is type-erased to
    /// (cref:object) placeholders and this is set to the open generic
    /// definition so the emitter can recover the symbolic form.
    /// `null` otherwise.
    /// @param symbolicTypeArgs Issue #671: the original symbolic type arguments in source order when
    /// any user-defined type substitution is in effect; default otherwise.
    /// @param constraintFailed Whether a resolved type failed a constraint and already reported its diagnostic.
    /// @returns Whether a type was resolved.
    private func TryResolveQualifiedClrType(
        namespacePrefix string,
        typeSimpleName string,
        typeArgumentList TypeArgumentListSyntax?,
        @NotNullWhen(true) out clrType Type?,
        out openGenericDefinition Type?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol],
        out constraintFailed bool
    ) bool -> TryResolveQualifiedClrType(
        namespacePrefix,
        typeSimpleName,
        typeArgumentList,
        out clrType,
        out openGenericDefinition,
        out symbolicTypeArgs,
        out constraintFailed,
        out _
    )

    private func TryResolveQualifiedClrType(
        namespacePrefix string,
        typeSimpleName string,
        typeArgumentList TypeArgumentListSyntax?,
        @NotNullWhen(true) out clrType Type?,
        out openGenericDefinition Type?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol],
        out constraintFailed bool,
        out typeArgumentsFailed bool,
        honorStaticMemberHiding bool = false
    ) bool {
        clrType = nil
        openGenericDefinition = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol])
        constraintFailed = false
        typeArgumentsFailed = false
        let arity = typeArgumentList?.Arguments.Count ?? 0
        // Build the candidate dotted prefixes (everything before the simple
        // type name), most specific first.
        let prefixCandidates = BuildQualifiedClrPrefixCandidates(namespacePrefix)
        let seenPrefixes = HashSet[string](StringComparer.Ordinal)
        for prefix in prefixCandidates {
            // Issue #854: the candidate list frequently contains duplicate
            // prefixes (e.g. the raw namespacePrefix also surfaces as an
            // import-relative candidate). Resolution is deterministic per name,
            // so probing the same prefix twice can never change the outcome —
            // skip repeats to avoid redundant resolver lookups and, in the
            // generic branch, redundant type-argument binding.
            if !seenPrefixes.Add(prefix) {
                continue
            }
            if arity > 0 {
                if typeArgumentList == nil {
                    return false
                }
                let mangled = prefix + "." + typeSimpleName + "`" + arity.ToString()
                if $scope.TryResolveType(mangled, out var openType) {
                    if !TryResolveClrConstructionTypeArgs(
                        typeArgumentList,
                        out var clrArgs,
                        out var symbolic,
                        out var hasSymbolicArg
                    ) {
                        typeArgumentsFailed = true
                        return false
                    }
                    // Issue #4032 (review finding 1): a static member reached
                    // through a closed imported generic — `Handler[string].Describe()`
                    // — closes the type here, and this site did not ask the
                    // constraints either. Measured: it emitted an instantiation the
                    // CLR refuses and threw TypeLoadException.
                    if Binder.ReportUnsatisfiedGenericTypeConstraint(
                        Diagnostics,
                        openType,
                        clrArgs,
                        symbolic,
                        typeArgumentList.Location,
                        bindingScope: $scope,
                        typeArgumentLocation: (i int32) -> typeArgumentList.Arguments[i].Location
                    ) {
                        constraintFailed = true
                        return false
                    }
                    try {
                        clrType = openType.MakeGenericType(clrArgs)
                        if hasSymbolicArg {
                            openGenericDefinition = openType
                            symbolicTypeArgs = symbolic
                        }
                        return true
                    } catch (ArgumentException) {
                        continue
                    }
                }
            } else {
                let fullName = prefix + "." + typeSimpleName
                if $scope.TryResolveType(fullName, out var resolved) && !resolved.IsGenericTypeDefinition {
                    clrType = resolved
                    return true
                }
            }
        }
        // Issue #569: the dotted prefix may name an outer type (not a namespace),
        // with the terminal identifier being a nested type. Try resolving the
        // prefix as a type and then walking the terminal name as a nested type.
        // This covers `Outer.Inner()`, `Ns.Outer.Inner()`, and deeply-nested
        // chains like `Outer.Middle.Inner()` where the prefix segments include
        // both namespace and outer-type components.
        if TryResolveAsNestedTypeChain(
            namespacePrefix,
            typeSimpleName,
            arity,
            typeArgumentList,
            out clrType,
            out openGenericDefinition,
            out symbolicTypeArgs,
            out constraintFailed,
            out typeArgumentsFailed,
            honorStaticMemberHiding
        ) {
            return true
        }
        return false
    }

    private func BuildQualifiedClrPrefixCandidates(namespacePrefix string) List[string] {
        let prefixCandidates = List[string]()
        if !string.IsNullOrEmpty(namespacePrefix) {
            prefixCandidates.Add(namespacePrefix)
        }
        let firstSegment = if namespacePrefix.Contains('.', StringComparison.Ordinal) {
            namespacePrefix.Substring(0, namespacePrefix.IndexOf('.', StringComparison.Ordinal))
        } else {
            namespacePrefix
        }
        if !string.IsNullOrEmpty(firstSegment) && $scope.TryLookupImport(firstSegment, out var matchedImport) {
            let rest = if namespacePrefix.Length > firstSegment.Length {
                namespacePrefix.Substring(firstSegment.Length + 1)
            } else {
                string.Empty
            }
            let expanded = if string.IsNullOrEmpty(rest) {
                matchedImport.Target
            } else {
                matchedImport.Target + "." + rest
            }
            prefixCandidates.Insert(0, expanded)
        }
        for import_ in $scope.GetDeclaredImports() {
            let prefixed = if string.IsNullOrEmpty(namespacePrefix) {
                import_.Target
            } else {
                import_.Target + "." + namespacePrefix
            }
            prefixCandidates.Add(prefixed)
        }
        return prefixCandidates
    }

    private func TryFindQualifiedClrTypeExpectedArity(
        namespacePrefix string,
        typeSimpleName string,
        excludedArity int32,
        out expectedArity int32,
        honorStaticMemberHiding bool = false
    ) bool {
        var foundNonGeneric = false
        let seenPrefixes = HashSet[string](StringComparer.Ordinal)
        for prefix in BuildQualifiedClrPrefixCandidates(namespacePrefix) {
            if !seenPrefixes.Add(prefix) {
                continue
            }
            let fullName = prefix + "." + typeSimpleName
            // A generic type of the same name gives its arity before the non-generic type gives 0
            // (#6203), so GS0148 names the generic type, as C# CS0305 does.
            for arity in $scope.GetClrGenericArities(fullName) {
                if arity != excludedArity && $scope.TryResolveType(fullName + "`" + arity.ToString(), out _) {
                    expectedArity = arity
                    return true
                }
            }
            if $scope.TryResolveType(fullName, out var resolved) && !resolved.IsGenericTypeDefinition {
                foundNonGeneric = true
            }
        }
        if !string.IsNullOrEmpty(namespacePrefix) {
            let prefixSegments = namespacePrefix.Split('.')
            for var outerLen = prefixSegments.Length; outerLen >= 1; outerLen-- {
                let outerName = string.Join(".", prefixSegments.Take(outerLen))
                var outerType Type? = nil
                if !$scope.TryResolveType(outerName, out outerType) {
                    for import_ in $scope.GetDeclaredImports() {
                        let qualified = import_.Target + "." + outerName
                        if $scope.TryResolveType(qualified, out outerType) {
                            break
                        }
                    }
                }
                if outerType == nil {
                    continue
                }
                var current = outerType
                var walkFailed = false
                for var i = outerLen; i < prefixSegments.Length; i++ {
                    if !TryResolveNestedClrTypeForUseSite(current, prefixSegments[i], out var next, out var declaring) {
                        walkFailed = true
                        break
                    }
                    if next.IsGenericTypeDefinition && declaring.IsConstructedGenericType {
                        let baseArgs = declaring.GetGenericArguments()
                        if next.GetGenericArguments().Length == baseArgs.Length {
                            try {
                                next = next.MakeGenericType(baseArgs)
                            } catch (ArgumentException) {
                                walkFailed = true
                                break
                            }
                        }
                    }
                    current = next
                }
                if walkFailed {
                    continue
                }
                for arity in $scope.GetNestedClrGenericArities(current, typeSimpleName) {
                    if arity != excludedArity &&
                        TryResolveNestedClrTypeForCall(
                            current,
                            typeSimpleName,
                            arity,
                            honorStaticMemberHiding,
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
                if TryResolveNestedClrTypeForCall(
                    current,
                    typeSimpleName,
                    0,
                    honorStaticMemberHiding,
                    out var plainNested,
                    out var plainDeclaring
                ) {
                    let enclosingArity = if plainDeclaring.IsGenericType {
                        plainDeclaring.GetGenericArguments().Length
                    } else {
                        0
                    }
                    let ownArity = if plainNested.IsGenericTypeDefinition {
                        plainNested.GetGenericArguments().Length - enclosingArity
                    } else {
                        0
                    }
                    if ownArity == 0 {
                        foundNonGeneric = true
                    }
                }
            }
        }
        expectedArity = 0
        return foundNonGeneric
    }

    /// Issue #569: resolves a dotted prefix + terminal name as an outer type
    /// containing a nested type. The prefix is split at each dot position to
    /// find the outer type, then remaining segments and the terminal name are
    /// walked as nested types via (cref:ReferenceResolver.TryResolveNestedType).
    private func TryResolveAsNestedTypeChain(
        namespacePrefix string,
        typeSimpleName string,
        arity int32,
        typeArgumentList TypeArgumentListSyntax?,
        @NotNullWhen(true) out clrType Type?,
        out openGenericDefinition Type?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol],
        out constraintFailed bool,
        out typeArgumentsFailed bool,
        honorStaticMemberHiding bool = false
    ) bool {
        constraintFailed = false
        typeArgumentsFailed = false
        clrType = nil
        openGenericDefinition = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol])
        if string.IsNullOrEmpty(namespacePrefix) {
            return false
        }
        let prefixSegments = namespacePrefix.Split('.')
        // Try each split point: first N segments are a type name, remaining
        // segments + terminal name are nested types. Start from the longest
        // outer prefix (most specific) first.
        for var outerLen = prefixSegments.Length; outerLen >= 1; outerLen-- {
            let outerName = string.Join(".", prefixSegments.Take(outerLen))
            var outerType Type? = nil
            // Try resolving the outer name directly.
            if !$scope.TryResolveType(outerName, out outerType) {
                // Try with each import prefix.
                for import_ in $scope.GetDeclaredImports() {
                    let qualified = import_.Target + "." + outerName
                    if $scope.TryResolveType(qualified, out outerType) {
                        break
                    }
                }
            }
            if outerType == nil {
                continue
            }
            // Walk remaining prefix segments as nested types, preserving symbolic/nullable
            // enclosing arguments across every intermediate step (#6289).
            var current = outerType
            var currentSymbolic ImportedTypeSymbol? = nil
            var walkFailed = false
            for var i = outerLen; i < prefixSegments.Length; i++ {
                if !TryResolveNestedClrTypeForUseSite(current, prefixSegments[i], out var next, out var declaring) {
                    walkFailed = true
                    break
                }
                if next.IsGenericTypeDefinition && declaring.IsConstructedGenericType {
                    GetEffectiveClrNestedEnclosingArguments(
                        current,
                        currentSymbolic,
                        declaring,
                        out var stepClrArgs,
                        out var stepSymbolicArgs,
                        out var stepHasSymbolic
                    )
                    if next.GetGenericArguments().Length == stepClrArgs.Length {
                        try {
                            let closedStep = next.MakeGenericType(stepClrArgs)
                            currentSymbolic = if stepHasSymbolic {
                                ImportedTypeSymbol.GetConstructed(closedStep, next, stepSymbolicArgs)
                            } else {
                                nil
                            }
                            next = closedStep
                        } catch (ArgumentException) {
                            walkFailed = true
                            break
                        }
                    } else {
                        currentSymbolic = nil
                    }
                } else {
                    currentSymbolic = nil
                }
                current = next
            }
            if walkFailed {
                continue
            }
            // Now resolve the terminal name as a nested type of `current`.
            var nestedType Type? = nil
            var declaringContainer Type? = nil
            if arity > 0 {
                if typeArgumentList == nil {
                    return false
                }
                let _ = TryResolveNestedClrTypeForCall(
                    current,
                    typeSimpleName,
                    arity,
                    honorStaticMemberHiding,
                    out nestedType,
                    out declaringContainer
                )
            } else {
                let _ = TryResolveNestedClrTypeForCall(
                    current,
                    typeSimpleName,
                    0,
                    honorStaticMemberHiding,
                    out nestedType,
                    out declaringContainer
                )
            }
            if nestedType == nil || declaringContainer == nil {
                continue
            }
            GetEffectiveClrNestedEnclosingArguments(
                current,
                outerReceiver: currentSymbolic,
                declaringContainer,
                out var enclosingClrArgs,
                out var enclosingSymbolicArgs,
                out var enclosingHasSymbolic
            )
            // Close the generic if type arguments or enclosing generic-base arguments apply.
            if arity > 0 {
                if !nestedType.IsGenericTypeDefinition {
                    continue
                }
                if typeArgumentList is not TypeArgumentListSyntax typeArguments {
                    return false
                }
                let totalArity = enclosingClrArgs.Length + arity
                if nestedType.GetGenericArguments().Length != totalArity {
                    continue
                }
                if !TryResolveClrConstructionTypeArgs(
                    typeArguments,
                    out var ownClrArgs,
                    out var ownSymbolic,
                    out var hasSymbolicArg
                ) {
                    typeArgumentsFailed = true
                    return false
                }
                let combinedClrArgs = [totalArity]Type
                let combinedSymbolicBuilder = ImmutableArray.CreateBuilder[TypeSymbol](totalArity)
                for var k = 0; k < enclosingClrArgs.Length; k++ {
                    combinedClrArgs[k] = enclosingClrArgs[k]
                    combinedSymbolicBuilder.Add(enclosingSymbolicArgs[k])
                }
                for var k = 0; k < arity; k++ {
                    combinedClrArgs[enclosingClrArgs.Length + k] = ownClrArgs[k]
                    combinedSymbolicBuilder.Add(ownSymbolic[k])
                }
                let combinedSymbolic = combinedSymbolicBuilder.MoveToImmutable()
                if Binder.ReportUnsatisfiedGenericTypeConstraint(
                    Diagnostics,
                    nestedType,
                    combinedClrArgs,
                    combinedSymbolic,
                    typeArguments.Location,
                    bindingScope: $scope,
                    typeArgumentLocation: (i int32) -> if i >= enclosingClrArgs.Length {
                        typeArguments.Arguments[i - enclosingClrArgs.Length].Location
                    } else {
                        typeArguments.Location
                    }
                ) {
                    constraintFailed = true
                    return false
                }
                try {
                    clrType = nestedType.MakeGenericType(combinedClrArgs)
                    if hasSymbolicArg || enclosingHasSymbolic {
                        openGenericDefinition = nestedType
                        symbolicTypeArgs = combinedSymbolic
                    }
                    return true
                } catch (ArgumentException) {
                    continue
                }
            } else if nestedType.IsGenericTypeDefinition {
                if enclosingClrArgs.Length == 0 || nestedType.GetGenericArguments().Length != enclosingClrArgs.Length {
                    continue
                }
                try {
                    clrType = nestedType.MakeGenericType(enclosingClrArgs)
                    if enclosingHasSymbolic {
                        openGenericDefinition = nestedType
                        symbolicTypeArgs = enclosingSymbolicArgs
                    }
                    return true
                } catch (ArgumentException) {
                    continue
                }
            }
            clrType = nestedType
            return true
        }
        return false
    }

    /// Issue #1323: binds a (cref:GenericNameExpressionSyntax) that
    /// appears in value position rather than as a member-access receiver. A
    /// constructed generic type reference is not itself a value, so this reports
    /// a diagnostic. (In practice the parser only emits this node immediately
    /// before a `.` member access, which (cref:BindAccessorExpression)
    /// handles via the accessor leftPart switch.)
    private func BindGenericNameExpression(syntax GenericNameExpressionSyntax) BoundExpression {
        // ADR-0225 D3 (#6452): a leading-dot member access can follow a constructed generic type
        // receiver that ends at the last source token before the cut.
        let pushed = Diagnostics.PushStandaloneTypeReceiverContinuationIf(
            CanContinueAsMemberAccessTypeOrNamespaceReceiver(syntax)
        )
        Diagnostics.ReportExpressionMustHaveValue(syntax.Location)
        Diagnostics.PopStandaloneTypeReceiverContinuationIf(pushed)
        return BoundErrorExpression(nil)
    }
}
